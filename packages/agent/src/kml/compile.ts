import { isDirectionalSelectorTerm } from "../geometry/selectors.js";
import { KmlDiagnostic, parseKml, type Expr, type KmlProgram, type Statement } from "./syntax.js";

export interface Diagnostic {
  code: string;
  severity: "error" | "warning" | "info";
  message: string;
  line: number;
  column: number;
}

export interface PlanStep {
  statement: string;
  symbol?: string;
  operation?: string;
  label?: string;
  selectors?: string[];
  line: number;
}

export interface CompileResult {
  ok: boolean;
  program?: KmlProgram;
  diagnostics: Diagnostic[];
  plan: PlanStep[];
  symbols: string[];
  exports: string[];
}

const CONSTRUCTORS = new Set(["box", "cylinder", "sphere", "polygon", "profile", "polyline"]);
const OPERATIONS = new Set([
  "extrude", "revolve", "union", "subtract", "intersect", "fillet", "chamfer", "shell",
  "hole", "holes", "mirror", "linear", "circular", "translate", "rotate", "place",
  "surface_extrude", "surface_revolve", "surface_loft", "surface_sweep", "surface_offset",
  "surface_thicken", "surface_sew", "surface_trim", "surface_extend", "thread",
]);
const METRICS = new Set([
  "valid", "volume", "area", "mass", "bbox", "width", "height", "depth", "dx", "dy", "dz",
  "thickness", "wall_thickness", "distance", "clearance", "no_interference", "noInterference",
  "diameter", "hole_count", "holes_count", "symmetry", "count", "near", "greater", "less",
]);
const SCALARS = new Set(["min", "max", "abs", "round", "floor", "ceil", "sqrt", "sin", "cos", "tan", "rad", "deg", "pow", "str", "len"]);
const GENERATORS = new Set(["gear", "dovetail", "snap_fit", "snap_hook", "hinge", "bearing_seat", "threaded_hole", "threaded_rod", "threaded_nut"]);
const FACE_TERMS = new Set(["top", "bottom", "side", "planar", "cylindrical", "spherical", "conical", "toric", "all"]);
const EDGE_TERMS = new Set(["vertical", "horizontal", "outer", "inner", "circular", "linear", "top", "bottom", "all"]);
const EXPORT_FORMATS = new Set(["icad", "step", "stp", "stl", "3mf", "obj", "gltf", "glb"]);

/**
 * Static semantic validation before any core mutation. Type inference is
 * intentionally conservative: it catches unknown names/operations and
 * obviously wrong arities, while geometric validity stays in the kernel.
 */
export function compileKml(source: string): CompileResult {
  const diagnostics: Diagnostic[] = [];
  const plan: PlanStep[] = [];
  const exports: string[] = [];
  let program: KmlProgram | undefined;
  try {
    program = parseKml(source);
  } catch (error) {
    const d = error as KmlDiagnostic;
    diagnostics.push({
      code: d.code ?? "KML_ERROR",
      severity: "error",
      message: d.message.replace(/^[^:]+:\s*/, ""),
      line: d.line ?? 1,
      column: d.column ?? 1,
    });
    return { ok: false, diagnostics, plan, symbols: [], exports };
  }

  const known = new Set<string>(["pi", "faces", "edges", "holes", "axis", "true", "false", "xy", "xz", "yz", "XY", "XZ", "YZ"]);
  const functions = new Map<string, { params: Set<string>; node: Extract<Statement, { kind: "fn" }> }>();
  let sawHeader = false;

  const warn = (code: string, message: string, at: { line: number; column: number }, severity: "error" | "warning" = "warning") => {
    diagnostics.push({ code, severity, message, line: at.line, column: at.column });
  };

  const checkExpr = (expr: Expr, scope: Set<string>, depth = 0): void => {
    if (depth > 64) {
      warn("KML_DEPTH", "expression nesting exceeds 64", expr, "error");
      return;
    }
    switch (expr.kind) {
      case "ident":
        if (!scope.has(expr.name) && !known.has(expr.name) && !expr.name.startsWith("fn:")) {
          warn("KML_UNDEFINED", `undefined name ${expr.name}`, expr, "error");
        }
        return;
      case "array":
        for (const i of expr.items) checkExpr(i, scope, depth + 1);
        return;
      case "object":
        for (const e of expr.entries) checkExpr(e.value, scope, depth + 1);
        return;
      case "member":
        if (expr.property === "unknown") warn("KML_SELECTOR", `unknown selector term .${expr.property}`, expr, "error");
        checkExpr(expr.object, scope, depth + 1);
        return;
      case "index":
        checkExpr(expr.object, scope, depth + 1);
        checkExpr(expr.index, scope, depth + 1);
        return;
      case "unary":
        checkExpr(expr.operand, scope, depth + 1);
        return;
      case "binary":
        checkExpr(expr.left, scope, depth + 1);
        checkExpr(expr.right, scope, depth + 1);
        return;
      case "pipe": {
        checkExpr(expr.input, scope, depth + 1);
        if (expr.op.kind === "call" && !OPERATIONS.has(expr.op.callee)) {
          warn("KML_OP", `unknown pipeline operation ${expr.op.callee}`, expr.op, "error");
        }
        if (expr.op.kind === "call") {
          for (const a of expr.op.args) checkExpr(a, scope, depth + 1);
          for (const k of expr.op.kwargs) checkExpr(k.value, scope, depth + 1);
          plan.push({
            statement: `${sourceText(expr.input)} |> ${expr.op.callee}(...)`,
            operation: expr.op.callee,
            ...(expr.op.label ? { label: expr.op.label } : {}),
            selectors: selectorsOf(expr.op),
            line: expr.op.line,
          });
        }
        return;
      }
      case "call": {
        const name = expr.callee;
        const [root, ...presets] = name.split(".");
        if (root === "faces" || root === "edges" || root === "holes") {
          const directional = isDirectionalSelectorTerm(root, presets.at(-1));
          for (const preset of directional ? presets.slice(0, -1) : presets) {
            if (root === "faces" && !FACE_TERMS.has(preset)) warn("KML_SELECTOR", `unknown face selector .${preset}`, expr, "error");
            if (root === "edges" && !EDGE_TERMS.has(preset)) warn("KML_SELECTOR", `unknown edge selector .${preset}`, expr, "error");
          }
          if (directional && (expr.args.length + expr.kwargs.length !== 1 || expr.kwargs.some((arg) => arg.name !== "axis"))) {
            warn("KML_SELECTOR", `${name} requires exactly one axis, e.g. axis.z`, expr, "error");
          }
          for (const a of expr.args) checkExpr(a, scope, depth + 1);
          for (const k of expr.kwargs) checkExpr(k.value, scope, depth + 1);
          return;
        }
        const fn = functions.get(name);
        if (fn) {
          if (expr.args.length > fn.node.params.length) warn("KML_ARGS", `${name} takes ${fn.node.params.length} arguments`, expr, "error");
          for (const a of expr.args) checkExpr(a, scope, depth + 1);
          const names = new Set(fn.node.params.map((p) => p.name));
          for (const k of expr.kwargs) {
            if (!names.has(k.name)) warn("KML_ARGS", `${name} has no parameter ${k.name}`, expr, "error");
            checkExpr(k.value, scope, depth + 1);
          }
          return;
        }
        if (name === "feature" || CONSTRUCTORS.has(name) || OPERATIONS.has(name) || METRICS.has(name) || SCALARS.has(name) || GENERATORS.has(name)) {
          for (const a of expr.args) checkExpr(a, scope, depth + 1);
          for (const k of expr.kwargs) checkExpr(k.value, scope, depth + 1);
          if (OPERATIONS.has(name)) warn("KML_PIPE", `${name} is an operation; use it in a pipeline`, expr, "error");
          return;
        }
        warn("KML_UNKNOWN_FUNCTION", `unknown function ${name}`, expr, "error");
        return;
      }
      default:
        return;
    }
  };

  const execBlock = (body: Statement[], outer: Set<string>, inFn: boolean): void => {
    const scope = new Set(outer);
    for (const stmt of body) {
      switch (stmt.kind) {
        case "header":
          sawHeader = true;
          if (stmt.version !== 1) warn("KML_VERSION", `unsupported KML version ${stmt.version}`, stmt, "error");
          break;
        case "units":
          break;
        case "assign":
          checkExpr(stmt.value, scope);
          scope.add(stmt.name);
          for (const label of labelsOf(stmt.value)) scope.add(label);
          plan.push({ statement: `let ${stmt.name}`, symbol: stmt.name, line: stmt.line });
          break;
        case "set":
          if (stmt.path.length !== 2) warn("KML_SET", "set requires object.parameter", stmt, "error");
          if (!scope.has(stmt.path[0]!)) {
            // Edit-only scripts resolve the target from the persisted KML
            // state; it may legitimately be absent from this source.
            diagnostics.push({ code: "KML_SET_STATE", severity: "info", message: `${stmt.path[0]} is resolved from the saved project state`, line: stmt.line, column: stmt.column });
            scope.add(stmt.path[0]!);
          }
          checkExpr(stmt.value, scope);
          plan.push({ statement: `set ${stmt.path.join(".")}`, line: stmt.line });
          break;
        case "assert":
          checkExpr(stmt.condition, scope);
          plan.push({ statement: `assert ${sourceText(stmt.condition)}`, line: stmt.line });
          break;
        case "export":
          checkExpr(stmt.value, scope);
          if (!EXPORT_FORMATS.has(extOf(stmt.path))) warn("KML_EXPORT", `unsupported export extension in ${stmt.path}`, stmt, "error");
          for (const o of Object.values(stmt.options)) checkExpr(o, scope);
          exports.push(stmt.path);
          plan.push({ statement: `export -> ${stmt.path}`, line: stmt.line });
          break;
        case "render":
          checkExpr(stmt.value, scope);
          for (const o of Object.values(stmt.options)) checkExpr(o, scope);
          plan.push({ statement: "render", line: stmt.line });
          break;
        case "print":
          checkExpr(stmt.value, scope);
          break;
        case "return":
          if (!inFn) warn("KML_RETURN", "return outside fn", stmt, "error");
          checkExpr(stmt.value, scope);
          break;
        case "fn": {
          const paramNames = stmt.params.map((p) => p.name);
          if (new Set(paramNames).size !== paramNames.length) warn("KML_FN", `${stmt.name} has duplicate parameters`, stmt, "error");
          const local = new Set(paramNames);
          functions.set(stmt.name, { params: new Set(paramNames), node: stmt });
          execBlock(stmt.body, local, true);
          break;
        }
        case "for": {
          checkExpr(stmt.from, scope);
          checkExpr(stmt.to, scope);
          const inner = new Set(scope);
          inner.add(stmt.variable);
          execBlock(stmt.body, inner, inFn);
          break;
        }
        case "if":
          checkExpr(stmt.condition, scope);
          execBlock(stmt.then, scope, inFn);
          if (stmt.otherwise) execBlock(stmt.otherwise, scope, inFn);
          break;
      }
    }
  };

  execBlock(program.statements, new Set(), false);
  if (!sawHeader) {
    diagnostics.push({ code: "KML_HEADER", severity: "info", message: "no `kml 1` header; defaults apply", line: 1, column: 1 });
  }
  const symbols = [...new Set(plan.filter((p) => p.symbol).map((p) => p.symbol!))];
  return {
    ok: !diagnostics.some((d) => d.severity === "error"),
    program,
    diagnostics,
    plan,
    symbols,
    exports,
  };
}

function labelsOf(expr: Expr): string[] {
  const out: string[] = [];
  const visit = (e: Expr): void => {
    if (e.kind === "call") {
      if (e.label) out.push(e.label);
      for (const a of e.args) visit(a);
      for (const k of e.kwargs) visit(k.value);
    } else if (e.kind === "pipe") {
      visit(e.input);
      visit(e.op);
    } else if (e.kind === "array") {
      for (const i of e.items) visit(i);
    } else if (e.kind === "object") {
      for (const x of e.entries) visit(x.value);
    } else if (e.kind === "binary") {
      visit(e.left);
      visit(e.right);
    } else if (e.kind === "unary") {
      visit(e.operand);
    } else if (e.kind === "member") {
      visit(e.object);
    } else if (e.kind === "index") {
      visit(e.object);
      visit(e.index);
    }
  };
  visit(expr);
  return out;
}

function selectorsOf(call: Extract<Expr, { kind: "call" }>): string[] {
  const out: string[] = [];
  const visit = (e: Expr): void => {
    if (e.kind === "member") {
      const name = dotted(e);
      if (name && /^(faces|edges|holes)\./.test(name)) out.push(name);
      else visit(e.object);
    } else if (e.kind === "call" && /^(faces|edges|holes)\./.test(e.callee)) {
      out.push(e.callee);
    } else if (e.kind === "array") {
      for (const i of e.items) visit(i);
    } else if (e.kind === "object") {
      for (const x of e.entries) visit(x.value);
    }
  };
  visit(call);
  return [...new Set(out)];
}

function dotted(expr: Expr): string | null {
  if (expr.kind === "ident") return expr.name;
  if (expr.kind === "member") {
    const base = dotted(expr.object);
    return base ? `${base}.${expr.property}` : null;
  }
  return null;
}

function sourceText(expr: Expr): string {
  if (expr.kind === "ident") return expr.name;
  if (expr.kind === "member") return `${sourceText(expr.object)}.${expr.property}`;
  if (expr.kind === "call") return `${expr.callee}(…)`;
  if (expr.kind === "number") return `${expr.raw}${expr.unit ?? ""}`;
  return expr.kind;
}

function extOf(path: string): string {
  const m = path.toLowerCase().match(/\.([a-z0-9]+)$/);
  return m ? m[1]! : "";
}
