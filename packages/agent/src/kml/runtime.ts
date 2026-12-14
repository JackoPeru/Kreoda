import { createHash } from "node:crypto";
import { resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { WorkspacePathError, resolveWorkspacePath } from "../api/workspace-path.js";
import type { CoreSession, FeatureSummary, Snapshot } from "../core/session.js";
import { COMMAND } from "../core/session.js";
import type { Expr, KmlProgram, Statement } from "./syntax.js";
import { KmlDiagnostic } from "./syntax.js";
import {
  compactEntity,
  faceFrameExtents,
  isDirectionalSelectorTerm,
  makeSelector,
  resolveSelector,
  SelectorError,
  type EntitySummary,
  type HoleEntity,
  type ResolvedEntity,
  type Selector,
} from "../geometry/selectors.js";
import { paramSlotForAlias, paramsRecord, sanitizeFeatureId, uniqueId, PARAM_SLOTS } from "../geometry/features.js";

export type Units = "mm" | "cm" | "m" | "in";

export interface AxisValue {
  kind: "axis";
  name: string;
  vector: [number, number, number];
}

export interface FeatureRef {
  kind: "feature";
  featureId: string;
  type: string;
  params: Record<string, number>;
}

export interface ShapeValue {
  kind: "shape";
  symbol: string;
  baseFeatureId: string;
  baseType: string;
  tip: string;
  sketchId?: string;
  /** True while the object is an open surface, false for solids. */
  surface?: boolean;
  labels: Record<string, FeatureRef>;
  features: string[];
}

export interface PlainObject {
  [key: string]: Value;
}
export type Value = number | string | boolean | null | Value[] | ShapeValue | FeatureRef | Selector | AxisValue | PlainObject;

export type AssertComparison =
  | { operator: "near"; actual: number; expected: number; tolerance?: number }
  | { operator: "==" | "!="; left: number; right: number; tolerance: number }
  | { operator: "<" | "<=" | ">" | ">="; left: number; right: number };

export interface AssertResult {
  ok: boolean;
  text: string;
  value?: unknown;
  comparison?: AssertComparison;
  message?: string;
  line: number;
  column: number;
}

export interface ExportRequest {
  path: string;
  format: string;
  shape: ShapeValue;
  verify: boolean;
  line: number;
}

export interface RenderRequest {
  path: string;
  options: Record<string, unknown>;
  shape: ShapeValue;
  line: number;
}

export interface KmlState {
  version: 1;
  scriptHash: string;
  symbols: Record<string, { featureId: string; type: string }>;
  ops: Record<string, { featureId: string; type: string; signature: string }>;
  /** Persisted labels/feature refs so an edit-only script can resolve
   * `set h1.diameter = 8` without replaying the whole model. */
  labels?: Record<string, FeatureRef>;
  /** Consumed tool/instance features hidden from display and export. */
  hidden?: string[];
  revision?: number;
}

export interface EvalOptions {
  session: CoreSession;
  snapshot: Snapshot;
  state?: KmlState | null;
  incremental?: boolean;
  live?: boolean;
  strict?: boolean;
  units?: Units;
  scriptPath?: string;
  outDir?: string;
  allowOutside?: boolean;
  maxStatements?: number;
  transactionOwner?: string;
}

export interface EvalResult {
  committed: boolean;
  staged?: boolean;
  revision?: number;
  asserts: AssertResult[];
  exports: ExportRequest[];
  renders: RenderRequest[];
  logs: unknown[];
  symbols: Record<string, { featureId: string; type: string }>;
  labels: Record<string, FeatureRef>;
  state: KmlState;
  warnings: string[];
}

export class KmlRuntimeError extends KmlDiagnostic {
  constructor(code: string, message: string, line = 1, column = 1, readonly detail?: unknown) {
    super(code, message, line, column);
    this.name = "KmlRuntimeError";
  }
}

export class AssertFailure extends Error {
  constructor(readonly results: AssertResult[]) {
    super(`${results.filter((r) => !r.ok).length} assertion(s) failed`);
    this.name = "AssertFailure";
  }
}

interface Scope {
  values: Map<string, Value>;
  parent?: Scope;
  fnDepth: number;
}

interface ComparisonCapture {
  comparison?: AssertComparison;
}

const UNIT_SCALE: Record<Units, number> = { mm: 1, cm: 10, m: 1000, in: 25.4 };
const PRESET_FACE_TERMS = new Set(["top", "bottom", "side", "planar", "cylindrical", "spherical", "conical", "toric", "all"]);
const PRESET_EDGE_TERMS = new Set(["vertical", "horizontal", "outer", "inner", "circular", "linear", "top", "bottom", "all"]);

export class KmlRuntime {
  private scope: Scope = { values: new Map(), fnDepth: 0 };
  private usedIds = new Set<string>();
  private createdThisRun = new Set<string>();
  private existing: Map<string, FeatureSummary>;
  private units: Units;
  private logs: unknown[] = [];
  private asserts: AssertResult[] = [];
  private exports: ExportRequest[] = [];
  private renders: RenderRequest[] = [];
  private warnings: string[] = [];
  private symbols: Record<string, { featureId: string; type: string }> = {};
  private labels: Record<string, FeatureRef> = {};
  private hiddenFeatures: string[] = [];
  private ops: KmlState["ops"] = {};
  private opCounter = 0;
  private fnCounter = 0;
  private statementCount = 0;
  private existingSketches: Map<string, Snapshot["sketches"][number]>;
  private existingDatums = new Map<string, Record<string, unknown>>();

  constructor(private readonly opts: EvalOptions, private readonly program: KmlProgram) {
    this.units = opts.units ?? "mm";
    this.existing = new Map(opts.snapshot.features.map((f) => [f.featureId, f]));
    for (const id of this.existing.keys()) this.usedIds.add(id);
    this.existingSketches = new Map((Array.isArray(opts.snapshot.sketches) ? opts.snapshot.sketches : []).map((sketch) => [sketch.featureId, sketch]));
    for (const id of this.existingSketches.keys()) this.usedIds.add(id);
    for (const datum of Array.isArray(opts.snapshot.datums) ? opts.snapshot.datums : []) {
      const record = asRecord(datum);
      if (typeof record?.["featureId"] !== "string") continue;
      this.existingDatums.set(record["featureId"], record);
      this.usedIds.add(record["featureId"]);
    }
    for (const [name, ref] of Object.entries(opts.state?.labels ?? {})) {
      this.scope.values.set(name, ref);
      this.labels[name] = ref;
    }
  }

  get session(): CoreSession {
    return this.opts.session;
  }

  get isIncremental(): boolean {
    return Boolean(this.opts.incremental && (this.opts.state || this.opts.live));
  }

  async run(program: KmlProgram): Promise<EvalResult> {
    const strict = this.opts.strict !== false;
    let snap: Snapshot | undefined;
    await this.session.transaction("kml", async () => {
      for (const stmt of program.statements) {
        this.statementCount++;
        if (this.statementCount > (this.opts.maxStatements ?? 500)) {
          throw new KmlRuntimeError("KML_LIMIT", "too many statements", stmt.line, stmt.column);
        }
        await this.executeStatement(stmt, this.scope);
      }
      const failed = this.asserts.filter((a) => !a.ok);
      if (failed.length > 0 && strict) throw new AssertFailure(this.asserts);
      snap = await this.session.snapshot();
    }, this.opts.transactionOwner);
    if (!this.opts.transactionOwner) snap = await this.session.snapshot();
    const staged = Boolean(this.opts.transactionOwner);
    const committed = !staged;
    const state: KmlState = {
      version: 1,
      scriptHash: createHash("sha256").update(program.source).digest("hex"),
      symbols: { ...this.opts.state?.symbols, ...this.symbols },
      ops: { ...this.opts.state?.ops, ...this.ops },
      labels: this.labels,
      hidden: this.hiddenFeatures,
      revision: snap!.revision,
    };
    return {
      committed,
      ...(staged ? { staged: true } : {}),
      revision: snap!.revision,
      asserts: this.asserts,
      exports: this.exports,
      renders: this.renders,
      logs: this.logs,
      symbols: this.symbols,
      labels: this.labels,
      state,
      warnings: this.warnings,
    };
  }

  getAssertions(): AssertResult[] {
    return this.asserts;
  }

  private async executeStatement(stmt: Statement, scope: Scope): Promise<void> {
    switch (stmt.kind) {
      case "header":
        if (stmt.version !== 1) throw new KmlRuntimeError("KML_VERSION", `unsupported KML version ${stmt.version}`, stmt.line, stmt.column);
        return;
      case "units":
        this.units = stmt.units;
        return;
      case "assign": {
        scope.values.set("__pending_symbol", stmt.name);
        let value: Value;
        try {
          value = await this.eval(stmt.value, scope);
        } finally {
          scope.values.delete("__pending_symbol");
        }
        scope.values.set(stmt.name, value);
        if (isShape(value)) {
          const tipType = this.existing.get(value.tip)?.type ?? value.baseType;
          this.symbols[stmt.name] = { featureId: value.tip, type: tipType };
          const tipFeature = this.existing.get(value.tip);
          const baseRef: FeatureRef = {
            kind: "feature",
            featureId: value.tip,
            type: tipFeature?.type ?? value.baseType,
            params: tipFeature ? paramsRecord(tipFeature) : {},
          };
          this.labels = { ...this.labels, [stmt.name]: baseRef, ...value.labels };
        } else if (isFeatureRef(value)) {
          this.symbols[stmt.name] = { featureId: value.featureId, type: value.type };
          this.labels[stmt.name] = value;
        }
        return;
      }
      case "set":
        await this.applySet(stmt.path, stmt.value, scope, stmt);
        return;
      case "assert": {
        let ok = false;
        let value: Value = null;
        const comparison: ComparisonCapture = {};
        try {
          value = await this.eval(stmt.condition, scope, comparison);
          ok = truthy(value);
        } catch (error) {
          if (!(error instanceof AssertFailure)) {
            this.asserts.push({
              ok: false,
              text: sourceExprText(stmt.condition),
              message: this.messageOf(error),
              line: stmt.line,
              column: stmt.column,
            });
            return;
          }
          throw error;
        }
        this.asserts.push({
          ok,
          text: sourceExprText(stmt.condition),
          value: compactValue(value),
          ...(!ok && comparison.comparison ? { comparison: comparison.comparison } : {}),
          ...(stmt.message ? { message: stmt.message } : {}),
          line: stmt.line,
          column: stmt.column,
        });
        return;
      }
      case "export": {
        if (this.opts.transactionOwner) throw new KmlRuntimeError("KML_OUTPUT_IN_TRANSACTION", "export is unavailable inside an open transaction", stmt.line, stmt.column);
        if (this.opts.live) throw new KmlRuntimeError("KML_EXPORT", "export the live project from Desktop", stmt.line, stmt.column);
        const value = await this.eval(stmt.value, scope);
        if (!isShape(value)) throw new KmlRuntimeError("KML_EXPORT", "export needs a shape", stmt.line, stmt.column);
        const path = this.safePath(stmt.path, stmt.line, stmt.column);
        const ext = path.toLowerCase().match(/\.([a-z0-9]+)$/)?.[1] ?? "";
        const verify = stmt.options["verify"] ? truthy(await this.eval(stmt.options["verify"], scope)) : true;
        this.exports.push({ path, format: normalizeFormat(ext), shape: value, verify, line: stmt.line });
        return;
      }
      case "render": {
        if (this.opts.transactionOwner) throw new KmlRuntimeError("KML_OUTPUT_IN_TRANSACTION", "render is unavailable inside an open transaction", stmt.line, stmt.column);
        const value = await this.eval(stmt.value, scope);
        if (!isShape(value)) throw new KmlRuntimeError("KML_RENDER", "render needs a shape", stmt.line, stmt.column);
        const options: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(stmt.options)) options[k] = plainValue(await this.eval(v, scope));
        const path = typeof options["path"] === "string"
          ? this.safePath(options["path"], stmt.line, stmt.column)
          : this.safePath(this.defaultArtifactPath("render.png"), stmt.line, stmt.column);
        this.renders.push({ path, options, shape: value, line: stmt.line });
        return;
      }
      case "print": {
        const value = await this.eval(stmt.value, scope);
        this.logs.push(plainValue(value));
        return;
      }
      case "return":
        throw new KmlRuntimeError("KML_RETURN", "return is only valid inside fn", stmt.line, stmt.column);
      case "fn": {
        scope.values.set(`fn:${stmt.name}`, { kind: "shape", symbol: "", baseFeatureId: "", baseType: "", tip: "", labels: {}, features: [] });
        // Functions are stored structurally, not as a value; see evalCall.
        this.functions.set(stmt.name, { stmt, closure: scope });
        return;
      }
      case "for": {
        const from = await this.eval(stmt.from, scope);
        const to = await this.eval(stmt.to, scope);
        if (typeof from !== "number" || typeof to !== "number") throw new KmlRuntimeError("KML_FOR", "for range must be numeric", stmt.line, stmt.column);
        if (to - from > 64) throw new KmlRuntimeError("KML_LIMIT", "for range exceeds 64 iterations", stmt.line, stmt.column);
        for (let i = Math.trunc(from); i <= Math.trunc(to); i++) {
          const inner: Scope = { values: new Map([[stmt.variable, i]]), parent: scope, fnDepth: scope.fnDepth };
          for (const s of stmt.body) await this.executeStatement(s, inner);
        }
        return;
      }
      case "if": {
        const cond = await this.eval(stmt.condition, scope);
        const branch = truthy(cond) ? stmt.then : stmt.otherwise;
        if (branch) for (const s of branch) await this.executeStatement(s, scope);
        return;
      }
      default: {
        const s = stmt as unknown as { kind: string; line: number; column: number };
        throw new KmlRuntimeError("KML_STATEMENT", `unsupported statement ${s.kind}`, s.line, s.column);
      }
    }
  }

  private functions = new Map<string, { stmt: Extract<Statement, { kind: "fn" }>; closure: Scope }>();

  private async eval(expr: Expr, scope: Scope, comparisonCapture?: ComparisonCapture): Promise<Value> {
    switch (expr.kind) {
      case "number": {
        let v = expr.value;
        if (expr.unit === "cm") v *= 10;
        else if (expr.unit === "m") v *= 1000;
        else if (expr.unit === "in") v *= 25.4;
        else if (expr.unit === "rad") v = (v * 180) / Math.PI;
        else if (!expr.unit) v *= UNIT_SCALE[this.units];
        return v;
      }
      case "string":
        return expr.value;
      case "bool":
        return expr.value;
      case "ident": {
        const found = lookup(scope, expr.name);
        if (found !== undefined) return found;
        if (expr.name === "pi") return Math.PI;
        if (expr.name === "faces" || expr.name === "edges" || expr.name === "holes") {
          return makeSelector(expr.name, [], expr.name);
        }
        if (["xy", "xz", "yz", "XY", "XZ", "YZ"].includes(expr.name)) return expr.name.toUpperCase();
        throw new KmlRuntimeError("KML_UNDEFINED", `undefined name ${expr.name}`, expr.line, expr.column);
      }
      case "array":
        return Promise.all(expr.items.map((i) => this.eval(i, scope)));
      case "object": {
        const out: Record<string, Value> = {};
        for (const e of expr.entries) out[e.key] = await this.eval(e.value, scope);
        return out;
      }
      case "member":
        return this.evalMember(expr, scope);
      case "index": {
        const obj = await this.eval(expr.object, scope);
        const idx = await this.eval(expr.index, scope);
        if (typeof idx !== "number" || !Array.isArray(obj)) throw new KmlRuntimeError("KML_INDEX", "index requires an array and a number", expr.line, expr.column);
        const v = obj[Math.trunc(idx)];
        if (v === undefined) throw new KmlRuntimeError("KML_INDEX", `index ${idx} is out of range`, expr.line, expr.column);
        return v;
      }
      case "unary": {
        const v = await this.eval(expr.operand, scope);
        if (expr.op === "not") return !truthy(v);
        if (typeof v !== "number") throw new KmlRuntimeError("KML_TYPE", `unary ${expr.op} needs a number`, expr.line, expr.column);
        return expr.op === "-" ? -v : v;
      }
      case "binary": {
        const left = await this.eval(expr.left, scope);
        const right = await this.eval(expr.right, scope);
        const result = this.evalBinary(expr.op, left, right, expr);
        if (comparisonCapture && result === false && typeof left === "number" && Number.isFinite(left) && typeof right === "number" && Number.isFinite(right)) {
          const operator = (["==", "!=", "<", "<=", ">", ">="] as const).find((candidate) => candidate === expr.op);
          if (operator) {
            comparisonCapture.comparison = operator === "==" || operator === "!="
              ? { operator, left, right, tolerance: numericTolerance(left, right) }
              : { operator, left, right };
          }
        }
        return result;
      }
      case "pipe": {
        const input = await this.eval(expr.input, scope);
        const op = expr.op;
        if (op.kind !== "call") throw new KmlRuntimeError("KML_PIPE", "pipe target must be an operation call", expr.line, expr.column);
        if (!isShape(input)) throw new KmlRuntimeError("KML_PIPE", "pipe input must be a shape", expr.line, expr.column);
        return this.callOperation(op, scope, input);
      }
      case "call":
        return this.evalCall(expr, scope, comparisonCapture);
      default: {
        const e = expr as unknown as { kind: string; line: number; column: number };
        throw new KmlRuntimeError("KML_EXPR", `unsupported expression ${e.kind}`, e.line, e.column);
      }
    }
  }

  private evalBinary(op: string, left: Value, right: Value, at: Expr): Value {
    if (op === "and") return truthy(left) && truthy(right);
    if (op === "or") return truthy(left) || truthy(right);
    if (typeof left === "string" || typeof right === "string") {
      if (op === "+") return String(left) + String(right);
      if (op === "==") return left === right;
      if (op === "!=") return left !== right;
      throw new KmlRuntimeError("KML_TYPE", `operator ${op} does not accept strings`, at.line, at.column);
    }
    if (typeof left !== "number" || typeof right !== "number") {
      if (op === "==") return JSON.stringify(left) === JSON.stringify(right);
      if (op === "!=") return JSON.stringify(left) !== JSON.stringify(right);
      throw new KmlRuntimeError("KML_TYPE", `operator ${op} needs numbers`, at.line, at.column);
    }
    switch (op) {
      case "+": return left + right;
      case "-": return left - right;
      case "*": return left * right;
      case "/":
        if (right === 0) throw new KmlRuntimeError("KML_DIV_ZERO", "division by zero", at.line, at.column);
        return left / right;
      case "%":
        if (right === 0) throw new KmlRuntimeError("KML_DIV_ZERO", "modulo by zero", at.line, at.column);
        return left % right;
      case "==": return Math.abs(left - right) <= numericTolerance(left, right);
      case "!=": return Math.abs(left - right) > numericTolerance(left, right);
      case "<": return left < right;
      case "<=": return left <= right;
      case ">": return left > right;
      case ">=": return left >= right;
      default: throw new KmlRuntimeError("KML_TYPE", `unknown operator ${op}`, at.line, at.column);
    }
  }

  private async evalMember(expr: Extract<Expr, { kind: "member" }>, scope: Scope): Promise<Value> {
    const chain = memberChain(expr);
    if (chain) {
      const root = chain[0]!;
      if (root === "axis" && chain.length === 2) {
        const name = chain[1]!;
        const v: Record<string, [number, number, number]> = { x: [1, 0, 0], y: [0, 1, 0], z: [0, 0, 1] };
        if (!v[name]) throw new KmlRuntimeError("KML_AXIS", `unknown axis ${name}`, expr.line, expr.column);
        return { kind: "axis", name, vector: v[name]! };
      }
      if (root === "faces" || root === "edges" || root === "holes") {
        const family = root;
        const rest = chain.slice(1);
        const terms: (string | { name: string; args: unknown[]; kwargs: Record<string, unknown> })[] = [];
        for (const term of rest) {
          if (family === "faces" && PRESET_FACE_TERMS.has(term)) terms.push(term);
          else if (family === "edges" && PRESET_EDGE_TERMS.has(term)) terms.push(term);
          else if (family === "holes" && ["through", "blind", "all"].includes(term)) terms.push(term);
          else throw new KmlRuntimeError("KML_SELECTOR", `unknown ${family} selector .${term}`, expr.line, expr.column);
        }
        const bound = lookup(scope, root);
        if (bound && isSelector(bound)) return appendSelector(bound, terms);
        return makeSelector(family, terms, chain.join("."));
      }
      const bound = lookup(scope, root);
      if (bound && isSelector(bound)) return appendSelector(bound, [chain.slice(1).join(".")]);
    }
    const obj = await this.eval(expr.object, scope);
    if (isShape(obj)) {
      const label = obj.labels[expr.property];
      if (label) return label;
      if (expr.property === "tip") return obj.tip;
      if (expr.property === "volume") return this.metric("volume", [obj], expr);
    }
    if (isFeatureRef(obj) && obj.params[expr.property] !== undefined) return obj.params[expr.property]!;
    throw new KmlRuntimeError("KML_MEMBER", `cannot read .${expr.property}`, expr.line, expr.column);
  }

  private async evalCall(expr: Extract<Expr, { kind: "call" }>, scope: Scope, comparisonCapture?: ComparisonCapture): Promise<Value> {
    const callee = expr.callee;
    if (callee === "feature") {
      const args = await this.evalArgs(expr, scope);
      if (args.length !== 1 || typeof args[0] !== "string" || expr.kwargs.length) {
        throw new KmlRuntimeError("KML_FEATURE", "feature needs one persistent feature ID", expr.line, expr.column);
      }
      const feature = this.existing.get(args[0]);
      if (!feature) throw new KmlRuntimeError("KML_FEATURE", `feature ${args[0]} does not exist`, expr.line, expr.column);
      return { kind: "feature", featureId: feature.featureId, type: feature.type, params: paramsRecord(feature) };
    }
    if (callee === "faces" || callee === "edges" || callee === "holes" || /^(faces|edges|holes)\./.test(callee)) {
      return this.selectorFromCall(expr, scope);
    }
    const fn = this.functions.get(callee);
    if (fn) return this.callUserFunction(fn, expr, scope);
    if (SCALAR_FUNCTIONS[callee]) {
      const args = await this.evalArgs(expr, scope);
      return SCALAR_FUNCTIONS[callee]!(args, expr);
    }
    if (ASSERT_FUNCTIONS.has(callee)) {
      const args = await this.evalArgs(expr, scope);
      const result = await this.metric(callee, args, expr);
      if (comparisonCapture && callee === "near" && result === false && expr.kwargs.length === 0) {
        const actual = args[0];
        const expected = args[1];
        if (typeof actual === "number" && Number.isFinite(actual) && typeof expected === "number" && Number.isFinite(expected)) {
          const tolerance = typeof args[2] === "number" ? args[2] : 0.01;
          comparisonCapture.comparison = {
            operator: "near",
            actual,
            expected,
            ...(Number.isFinite(tolerance) ? { tolerance } : {}),
          };
        }
      }
      return result;
    }
    if (GENERATORS.has(callee)) return this.generator(callee, expr, scope);
    if (SHAPE_OPERATIONS.has(callee)) {
      throw new KmlRuntimeError("KML_OP", `${callee} must be used in a pipeline, e.g. shape |> ${callee}(...)`, expr.line, expr.column);
    }
    if (SHAPE_CONSTRUCTORS.has(callee)) {
      // A constructor used as a bare call needs a symbol from the enclosing assignment.
      return this.callConstructor(callee, expr, scope, this.pendingSymbol(scope));
    }
    throw new KmlRuntimeError("KML_UNKNOWN_FUNCTION", `unknown function ${callee}`, expr.line, expr.column);
  }

  private async selectorFromCall(expr: Extract<Expr, { kind: "call" }>, scope: Scope): Promise<Selector> {
    const [root, ...presets] = expr.callee.split(".") as ["faces" | "edges" | "holes", ...string[]];
    const preset = presets.at(-1);
    const directional = isDirectionalSelectorTerm(root, preset);
    const terms: (string | { name: string; args: unknown[]; kwargs: Record<string, unknown> })[] = [];
    for (const term of directional ? presets.slice(0, -1) : presets) {
      const valid =
        (root === "faces" && PRESET_FACE_TERMS.has(term)) ||
        (root === "edges" && PRESET_EDGE_TERMS.has(term)) ||
        (root === "holes" && ["through", "blind", "all"].includes(term));
      if (!valid) throw new KmlRuntimeError("KML_SELECTOR", `unknown selector ${expr.callee}`, expr.line, expr.column);
      terms.push(term);
    }
    const rawArgs = await this.evalArgs(expr, scope);
    const args = rawArgs.map((a) => (isAxis(a) ? a.vector : plainValue(a)));
    const kwargs: Record<string, unknown> = {};
    for (const { name: k, value: rawValue } of expr.kwargs) {
      const value = await this.eval(rawValue, scope);
      kwargs[k] = isAxis(value) ? value.vector : plainValue(value);
    }
    if (directional || args.length || Object.keys(kwargs).length) {
      const name = preset ?? "filter";
      terms.push({ name, args, kwargs });
    }
    return makeSelector(root, terms, expr.callee);
  }

  private async evalArgs(expr: Extract<Expr, { kind: "call" }>, scope: Scope): Promise<Value[]> {
    const args: Value[] = [];
    for (const a of expr.args) args.push(await this.eval(a, scope));
    return args;
  }

  private async evalKwargs(expr: Extract<Expr, { kind: "call" }>, scope: Scope): Promise<Record<string, Value>> {
    const out: Record<string, Value> = {};
    for (const { name: k, value } of expr.kwargs) out[k] = await this.eval(value, scope);
    for (let i = 0; i < expr.args.length; i++) out[`$${i}`] = await this.eval(expr.args[i]!, scope);
    return out;
  }

  private async callUserFunction(
    fn: { stmt: Extract<Statement, { kind: "fn" }>; closure: Scope },
    call: Extract<Expr, { kind: "call" }>,
    scope: Scope,
  ): Promise<Value> {
    const kwargs = await this.evalKwargs(call, scope);
    const inner: Scope = { values: new Map(), parent: fn.closure, fnDepth: scope.fnDepth + 1 };
    if (inner.fnDepth > 16) throw new KmlRuntimeError("KML_LIMIT", "function recursion exceeds 16", call.line, call.column);
    for (let i = 0; i < fn.stmt.params.length; i++) {
      const p = fn.stmt.params[i]!;
      const v = kwargs[p.name] ?? kwargs[`$${i}`];
      if (v !== undefined) inner.values.set(p.name, v);
      else if (p.default) inner.values.set(p.name, await this.eval(p.default, inner));
      else throw new KmlRuntimeError("KML_ARGS", `${fn.stmt.name} is missing argument ${p.name}`, call.line, call.column);
    }
    let result: Value = null;
    const ret = findReturn(fn.stmt.body);
    if (!ret) throw new KmlRuntimeError("KML_FN", `function ${fn.stmt.name} has no return`, call.line, call.column);
    // Execute only assignments up to the return; KML functions are pure builders.
    for (const s of fn.stmt.body) {
      if (s.kind === "assign") {
        const v = await this.eval(s.value, inner);
        inner.values.set(s.name, v);
      } else if (s.kind === "return") {
        result = await this.eval(s.value, inner);
        break;
      }
    }
    return result;
  }

  private async createRawSketch(symbol: string, points: [number, number][], plane: "XY" | "XZ" | "YZ", at: Expr): Promise<string> {
    const sketchId = uniqueId(symbol, "sk", this.usedIds);
    const existing = this.existing.get(sketchId);
    if (existing) {
      if (!this.isIncremental) throw new KmlRuntimeError("KML_ID_CONFLICT", `feature ${sketchId} already exists`, at.line, at.column);
      if (existing.type !== "Sketch") throw new KmlRuntimeError("KML_ID_CONFLICT", `${sketchId} is not a sketch`, at.line, at.column);
      return sketchId;
    }
    const model = {
      points: points.map(([x, y], i) => ({ id: `p${i}`, x, y })),
      lines: points.map((_, i) => ({ id: `l${i}`, p1: `p${i}`, p2: `p${(i + 1) % points.length}` })),
      constraints: [],
    };
    await this.session.command(COMMAND.CreateSketch, { featureId: sketchId, planeKind: plane, model });
    this.usedIds.add(sketchId);
    this.remember(sketchId, "Sketch", {});
    return sketchId;
  }

  private async extrudeSketch(sketchId: string, distance: number, symbol: string, at: Expr): Promise<string> {
    const id = uniqueId(symbol, "solid", this.usedIds);
    if (!this.existing.has(id)) {
      await this.session.command(COMMAND.CreateExtrude, { featureId: id, sketchId, distanceMm: distance });
      this.usedIds.add(id);
      this.remember(id, "Extrude", { distanceMm: distance });
    }
    return id;
  }

  /** Parametric technical-component generators, composed from the same
   * typed commands as manual modelling (no private geometry path). */
  private async generator(name: string, expr: Extract<Expr, { kind: "call" }>, scope: Scope): Promise<Value> {
    const kw = await this.evalKwargs(expr, scope);
    const symbol = this.pendingSymbol(scope);
    const at = expr;
    if (this.isIncremental) {
      throw new KmlRuntimeError(
        "KML_REBUILD_REQUIRED",
        `${name} composes several features; incremental generation is not supported. Use a fresh evaluation/checkpoint.`,
        at.line,
        at.column,
      );
    }
    if (name === "gear") {
      const module = num(kw["module"] ?? kw["m"] ?? kw["$0"], "gear module", at);
      const teeth = Math.trunc(num(kw["teeth"] ?? kw["z"] ?? kw["$1"], "gear teeth", at));
      const thickness = num(kw["thickness"] ?? kw["t"] ?? kw["$2"], "gear thickness", at);
      const bore = kw["bore"] !== undefined ? num(kw["bore"], "gear bore", at) : 0;
      const pressureAngle = kw["pressureAngle"] !== undefined ? num(kw["pressureAngle"], "pressure angle", at) : 20;
      if (module <= 0 || teeth < 6 || teeth > 400 || thickness <= 0) throw new KmlRuntimeError("KML_GEAR", "gear needs module>0, 6<=teeth<=400, thickness>0", at.line, at.column);
      if (pressureAngle <= 0 || pressureAngle >= 90) {
        throw new KmlRuntimeError("KML_GEAR", "pressureAngle must be between 0 and 90 degrees, exclusive", at.line, at.column);
      }
      const points = gearOutline(module, teeth, pressureAngle, at);
      const sketchId = await this.createRawSketch(symbol, points, "XY", at);
      const solidId = await this.extrudeSketch(sketchId, thickness, symbol, at);
      let tip = solidId;
      if (bore > 0) {
        const faces = await this.session.query<{ faces: EntitySummary[] }>("findFaces", { featureId: solidId, surfaceType: "plane" });
        const top = faces.faces.sort((a, b) => (b.centroidMm?.[2] ?? 0) - (a.centroidMm?.[2] ?? 0))[0];
        if (!top) throw new KmlRuntimeError("KML_GEAR", "gear top face not found for the bore", at.line, at.column);
        const frame = await this.session.faceInfo(solidId, top.role);
        const [originX, originY] = frame.originMm;
        const boreId = uniqueId(symbol, "bore", this.usedIds);
        await this.session.command(COMMAND.CreateHole, {
          featureId: boreId, targetId: solidId, faceRole: top.role,
          xMm: -(originX * frame.xAxis[0] + originY * frame.xAxis[1]),
          yMm: -(originX * frame.yAxis[0] + originY * frame.yAxis[1]), diameterMm: bore,
          depthMode: "throughAll", depthMm: 0,
        });
        this.remember(boreId, "Hole", { diameterMm: bore, depthMm: 0 });
        tip = boreId;
      }
      this.warnings.push("gear: straight segments approximate the tooth profile at the nominal root, pitch and tip radii");
      return this.finishGenerated(symbol, tip, tip === solidId ? "Extrude" : "Hole", [sketchId, solidId, ...(tip !== solidId ? [tip] : [])]);
    }
    if (name === "dovetail") {
      const width = num(kw["width"] ?? kw["w"] ?? kw["$0"], "dovetail width", at);
      const height = num(kw["height"] ?? kw["h"] ?? kw["$1"], "dovetail height", at);
      const depth = num(kw["depth"] ?? kw["d"] ?? kw["$2"], "dovetail depth", at);
      const neck = kw["neck"] !== undefined ? num(kw["neck"], "dovetail neck", at) : width * 0.65;
      const blockId = await this.createBase(symbol, "Box", { widthMm: width, heightMm: height, depthMm: depth }, at);
      const toolPoints: [number, number][] = [
        [width / 2 - neck / 2, height * 0.45],
        [width / 2 + neck / 2, height * 0.45],
        [width * 0.95, height + 0.1],
        [width * 0.05, height + 0.1],
      ];
      const sk = await this.createRawSketch(uniqueId(symbol, "dovetailToolSk", this.usedIds), toolPoints, "XY", at);
      const toolId = await this.extrudeSketch(sk, depth + 0.2, uniqueId(symbol, "dovetailTool", this.usedIds), at);
      const tip = uniqueId(symbol, "dovetail", this.usedIds);
      await this.session.command(COMMAND.CreateBoolean, { featureId: tip, op: "cut", targetId: blockId.tip, toolId });
      await this.hideConsumed(toolId);
      this.warnings.push("dovetail: cut prism uses a planar trapezoid; assembly clearance is the caller's tolerance");
      return this.finishGenerated(symbol, tip, "Boolean", [blockId.tip, sk, toolId, tip]);
    }
    if (name === "bearing_seat") {
      const od = num(kw["od"] ?? kw["outer"] ?? kw["$0"], "bearing outer diameter", at);
      const id = num(kw["id"] ?? kw["inner"] ?? kw["bore"] ?? kw["$1"], "bearing bore", at);
      const width = kw["width"] !== undefined ? num(kw["width"], "bearing width", at) : 7;
      const plate = kw["plate"] !== undefined ? num(kw["plate"], "seat plate", at) : od * 1.8;
      const thickness = kw["thickness"] !== undefined ? num(kw["thickness"], "seat thickness", at) : width + 6;
      if (!(od > id && id > 0 && width > 0)) throw new KmlRuntimeError("KML_SEAT", "bearing_seat needs od > id > 0 and width > 0", at.line, at.column);
      const body = await this.createBase(symbol, "Box", { widthMm: plate, heightMm: plate, depthMm: thickness }, at);
      const pocketTool = uniqueId(symbol, "pocketTool", this.usedIds);
      await this.session.command(COMMAND.CreateCylinder, { featureId: pocketTool, radiusMm: od / 2, heightMm: width });
      const pocketPlaced = uniqueId(symbol, "pocketPlaced", this.usedIds);
      await this.session.command(COMMAND.CreateInstance, { featureId: pocketPlaced, targetId: pocketTool, txMm: plate / 2, tyMm: plate / 2, tzMm: thickness - width });
      const pocket = uniqueId(symbol, "pocket", this.usedIds);
      await this.session.command(COMMAND.CreateBoolean, { featureId: pocket, op: "cut", targetId: body.tip, toolId: pocketPlaced });
      const boreTool = uniqueId(symbol, "boreTool", this.usedIds);
      await this.session.command(COMMAND.CreateCylinder, { featureId: boreTool, radiusMm: id / 2, heightMm: thickness + 2 });
      const borePlaced = uniqueId(symbol, "borePlaced", this.usedIds);
      await this.session.command(COMMAND.CreateInstance, { featureId: borePlaced, targetId: boreTool, txMm: plate / 2, tyMm: plate / 2, tzMm: -1 });
      const boreTip = uniqueId(symbol, "bore", this.usedIds);
      await this.session.command(COMMAND.CreateBoolean, { featureId: boreTip, op: "cut", targetId: pocket, toolId: borePlaced });
      await this.hideConsumed(pocketPlaced);
      await this.hideConsumed(borePlaced);
      this.warnings.push("bearing_seat: cylindrical pocket and through-bore are exact; bearing fit is a nominal clearance");
      return this.finishGenerated(symbol, boreTip, "Boolean", [body.tip, pocket, boreTip]);
    }
    if (name === "snap_hook") {
      const length = num(kw["length"] ?? kw["l"] ?? kw["$0"], "hook length", at);
      const base = num(kw["base"] ?? kw["b"] ?? kw["$1"] ?? 3, "hook base", at);
      const height = num(kw["height"] ?? kw["h"] ?? kw["$2"] ?? 20, "hook height", at);
      const hook = kw["hook"] !== undefined ? num(kw["hook"], "hook overhang", at) : 4;
      const thickness = kw["thickness"] !== undefined ? num(kw["thickness"], "hook thickness", at) : 8;
      const body = await this.createBase(symbol, "Box", { widthMm: length, heightMm: thickness, depthMm: base }, at);
      const beam = uniqueId(symbol, "beam", this.usedIds);
      await this.session.command(COMMAND.CreateBox, { featureId: beam, widthMm: base, heightMm: thickness, depthMm: height - base });
      const beamAt = uniqueId(symbol, "beamAt", this.usedIds);
      await this.session.command(COMMAND.CreateInstance, { featureId: beamAt, targetId: beam, txMm: length - base, tyMm: 0, tzMm: base });
      const hookBox = uniqueId(symbol, "hook", this.usedIds);
      await this.session.command(COMMAND.CreateBox, { featureId: hookBox, widthMm: hook + base, heightMm: thickness, depthMm: base });
      const hookAt = uniqueId(symbol, "hookAt", this.usedIds);
      await this.session.command(COMMAND.CreateInstance, { featureId: hookAt, targetId: hookBox, txMm: length - hook - base, tyMm: 0, tzMm: height - base });
      const fused1 = uniqueId(symbol, "bodyBeam", this.usedIds);
      await this.session.command(COMMAND.CreateBoolean, { featureId: fused1, op: "fuse", targetId: body.tip, toolId: beamAt });
      await this.hideConsumed(beamAt);
      const tip = uniqueId(symbol, "bodyHook", this.usedIds);
      await this.session.command(COMMAND.CreateBoolean, { featureId: tip, op: "fuse", targetId: fused1, toolId: hookAt });
      await this.hideConsumed(hookAt);
      this.warnings.push("snap_hook: box-built cantilever; insertion force and strain are not simulated");
      return this.finishGenerated(symbol, tip, "Boolean", [body.tip, fused1, tip]);
    }
    if (name === "hinge") {
      const length = num(kw["length"] ?? kw["l"] ?? kw["$0"] ?? 40, "hinge length", at);
      const width = num(kw["width"] ?? kw["w"] ?? kw["$1"] ?? 30, "hinge width", at);
      const plate = num(kw["plate"] ?? kw["p"] ?? kw["$2"] ?? 3, "hinge plate", at);
      const barrel = kw["barrel"] !== undefined ? num(kw["barrel"], "hinge barrel", at) : 5;
      const pin = kw["pin"] !== undefined ? num(kw["pin"], "hinge pin", at) : 2;
      // Leaf lies in the XZ plane (thin in Y); the barrel axis is Z.
      const body = await this.createBase(symbol, "Box", { widthMm: length, heightMm: plate, depthMm: width }, at);
      const barrelId = uniqueId(symbol, "barrel", this.usedIds);
      await this.session.command(COMMAND.CreateCylinder, { featureId: barrelId, radiusMm: barrel, heightMm: width });
      const placed = uniqueId(symbol, "barrelPlaced", this.usedIds);
      await this.session.command(COMMAND.CreateInstance, { featureId: placed, targetId: barrelId, txMm: length, tyMm: 0, tzMm: 0 });
      const fused = uniqueId(symbol, "leaf", this.usedIds);
      await this.session.command(COMMAND.CreateBoolean, { featureId: fused, op: "fuse", targetId: body.tip, toolId: placed });
      const pinTool = uniqueId(symbol, "pinTool", this.usedIds);
      await this.session.command(COMMAND.CreateCylinder, { featureId: pinTool, radiusMm: pin, heightMm: width + 2 });
      const pinPlaced = uniqueId(symbol, "pinPlaced", this.usedIds);
      await this.session.command(COMMAND.CreateInstance, { featureId: pinPlaced, targetId: pinTool, txMm: length, tyMm: 0, tzMm: -1 });
      const pinHole = uniqueId(symbol, "pin", this.usedIds);
      await this.session.command(COMMAND.CreateBoolean, { featureId: pinHole, op: "cut", targetId: fused, toolId: pinPlaced });
      await this.hideConsumed(placed);
      await this.hideConsumed(pinPlaced);
      this.warnings.push("hinge: single knuckle leaf; pair with a mirrored leaf and a separate pin for a moving joint");
      return this.finishGenerated(symbol, pinHole, "Boolean", [body.tip, barrelId, placed, fused, pinHole]);
    }
    if (name === "threaded_rod") {
      // Square-thread approximation built from B-Rep boxes fused around a
      // minor-diameter cylinder. Declared approximation: flanks are stepped
      // per segment, not an analytic involute/ISO thread surface.
      const major = num(kw["diameter"] ?? kw["d"] ?? kw["major"] ?? kw["$0"], "thread major diameter", at);
      const pitch = num(kw["pitch"] ?? kw["p"] ?? kw["$1"], "thread pitch", at);
      const length = num(kw["length"] ?? kw["l"] ?? kw["$2"], "thread length", at);
      const segmentsPerTurn = Math.max(6, Math.min(16, Math.trunc(num(kw["segments"] ?? 8, "thread segments", at))));
      const minor = kw["minor"] !== undefined ? num(kw["minor"], "thread minor diameter", at) : Math.max(0.5, major - 1.08 * pitch);
      if (!(major > minor && minor > 0 && pitch > 0 && length > 0)) throw new KmlRuntimeError("KML_THREAD", "thread needs major > minor > 0, pitch > 0, length > 0", at.line, at.column);
      const turns = Math.min(12, Math.floor(length / pitch));
      if (turns < 1) throw new KmlRuntimeError("KML_THREAD", "thread length must cover at least one pitch", at.line, at.column);
      const body = await this.createBase(symbol, "Cylinder", { radiusMm: minor / 2, heightMm: length }, at);
      const width = (major - minor) / 2 + 0.05;
      // The stepped rib reaches the major radius at its radial face. Its
      // tangential corners protrude slightly; that is part of the declared
      // polyhedral approximation.
      const chord = (2 * Math.PI * (minor / 2 + (major - minor) / 4) * 1.15) / segmentsPerTurn;
      const radiusMid = major / 2 - width / 2;
      const segmentCount = turns * segmentsPerTurn;
      let tip = body.tip;
      const features = [body.tip];
      for (let i = 0; i < segmentCount; i++) {
        const angle = (2 * Math.PI * i) / segmentsPerTurn;
        const z = (pitch * i) / segmentsPerTurn;
        if (z > length - pitch / 2) break;
        const tooth = uniqueId(symbol, `tooth${i}`, this.usedIds);
        await this.session.command(COMMAND.CreateBox, { featureId: tooth, widthMm: chord, heightMm: width, depthMm: pitch / 2 });
        const placed = uniqueId(symbol, `toothAt${i}`, this.usedIds);
        const phi = angle + Math.PI / 2;
        const halfX = chord / 2;
        const halfY = width / 2;
        const rotatedHalfX = Math.cos(phi) * halfX - Math.sin(phi) * halfY;
        const rotatedHalfY = Math.sin(phi) * halfX + Math.cos(phi) * halfY;
        await this.session.command(COMMAND.CreateInstance, {
          featureId: placed,
          targetId: tooth,
          // Native boxes start at their corner; subtract the rotated half
          // extents so the rib is centred on the helix radius.
          txMm: radiusMid * Math.cos(angle) - rotatedHalfX,
          tyMm: radiusMid * Math.sin(angle) - rotatedHalfY,
          tzMm: z,
          // Local +X must be tangential at the helix point (radial at angle 0
          // is +X, tangent is +Y): rotate by angle + 90°.
          rzDeg: (phi * 180) / Math.PI,
        });
        const fused = uniqueId(symbol, `thread${i}`, this.usedIds);
        await this.session.command(COMMAND.CreateBoolean, { featureId: fused, op: "fuse", targetId: tip, toolId: placed });
        await this.hideConsumed(placed);
        tip = fused;
        features.push(fused);
      }
      this.warnings.push("threaded_rod: square-thread approximation built from B-Rep boxes; flanks are stepped, not an ISO thread surface");
      return this.finishGenerated(symbol, tip, "Boolean", features);
    }
    if (name === "threaded_hole" || name === "threaded_nut") {
      // Approximate internal square thread in a nut: bore the major diameter,
      // then fuse a stepped helical rib into the bore wall. The rib reaches
      // from the minor radius into the wall; flanks remain stepped.
      const major = num(kw["diameter"] ?? kw["d"] ?? kw["major"] ?? kw["$0"], "thread major diameter", at);
      const pitch = num(kw["pitch"] ?? kw["p"] ?? kw["$1"], "thread pitch", at);
      const depth = num(kw["depth"] ?? kw["t"] ?? kw["$2"], "thread depth", at);
      const block = kw["block"] !== undefined ? num(kw["block"], "thread nut block", at) : major * 2;
      const segmentsPerTurn = Math.max(6, Math.min(16, Math.trunc(num(kw["segments"] ?? 8, "thread segments", at))));
      const minor = kw["minor"] !== undefined ? num(kw["minor"], "thread minor diameter", at) : Math.max(0.5, major - 1.08 * pitch);
      if (!(major > minor && minor > 0 && pitch > 0 && depth > 0 && block > major)) throw new KmlRuntimeError("KML_THREAD", "threaded_hole needs block > major > minor > 0", at.line, at.column);
      const turns = Math.min(12, Math.floor(depth / pitch));
      if (turns < 1) throw new KmlRuntimeError("KML_THREAD", "threaded_hole depth must cover one pitch", at.line, at.column);
      const body = await this.createBase(symbol, "Box", { widthMm: block, heightMm: block, depthMm: depth }, at);
      const faces = await this.session.query<{ faces: EntitySummary[] }>("findFaces", { featureId: body.tip, surfaceType: "plane" });
      const top = faces.faces.filter((f) => isParallelArray(f.normal, [0, 0, 1])).sort((a, b) => (b.centroidMm?.[2] ?? 0) - (a.centroidMm?.[2] ?? 0))[0];
      if (!top) throw new KmlRuntimeError("KML_THREAD", "threaded_hole top face not found", at.line, at.column);
      const frame = await faceFrameExtents(this.session, body.tip, top.persistentId);
      const bore = uniqueId(symbol, "bore", this.usedIds);
      await this.session.command(COMMAND.CreateHole, {
        featureId: bore, targetId: body.tip, faceRole: top.role,
        xMm: frame.centerX, yMm: frame.centerY, diameterMm: major,
        depthMode: "throughAll", depthMm: 0,
      });
      const width = (major - minor) / 2 + 0.1;
      const radiusMid = major / 2 - width / 2;
      const chord = (2 * Math.PI * (minor / 2 + (major - minor) / 4) * 1.15) / segmentsPerTurn;
      let tip = bore;
      const features = [body.tip, bore];
      for (let i = 0; i < turns * segmentsPerTurn; i++) {
        const angle = (2 * Math.PI * i) / segmentsPerTurn;
        const z = (pitch * i) / segmentsPerTurn;
        if (z > depth - pitch / 2) break;
        const tooth = uniqueId(symbol, `tooth${i}`, this.usedIds);
        await this.session.command(COMMAND.CreateBox, { featureId: tooth, widthMm: chord, heightMm: width, depthMm: pitch / 2 });
        const phi = angle + Math.PI / 2;
        const rotatedHalfX = Math.cos(phi) * (chord / 2) - Math.sin(phi) * (width / 2);
        const rotatedHalfY = Math.sin(phi) * (chord / 2) + Math.cos(phi) * (width / 2);
        const placed = uniqueId(symbol, `toothAt${i}`, this.usedIds);
        await this.session.command(COMMAND.CreateInstance, {
          featureId: placed, targetId: tooth,
          txMm: frame.centerX + radiusMid * Math.cos(angle) - rotatedHalfX,
          tyMm: frame.centerY + radiusMid * Math.sin(angle) - rotatedHalfY,
          tzMm: z,
          rzDeg: (phi * 180) / Math.PI,
        });
        const fused = uniqueId(symbol, `thread${i}`, this.usedIds);
        await this.session.command(COMMAND.CreateBoolean, { featureId: fused, op: "fuse", targetId: tip, toolId: placed });
        await this.hideConsumed(placed);
        tip = fused;
        features.push(fused);
      }
      this.warnings.push("threaded_hole: internal square-thread approximation; stepped flanks, not an ISO V-thread");
      return this.finishGenerated(symbol, tip, "Boolean", features);
    }
    throw new KmlRuntimeError("KML_GENERATOR", `unknown generator ${name}`, at.line, at.column);
  }

  private finishGenerated(symbol: string, tip: string, baseType: string, features: string[]): ShapeValue {
    const ref: FeatureRef = { kind: "feature", featureId: tip, type: baseType, params: {} };
    this.symbols[symbol] = { featureId: tip, type: baseType };
    this.labels[symbol] = ref;
    this.scope.values.set(symbol, ref);
    return { kind: "shape", symbol, baseFeatureId: tip, baseType, tip, labels: { [symbol]: ref }, features };
  }

  private async callConstructor(callee: string, expr: Extract<Expr, { kind: "call" }>, scope: Scope, symbol: string): Promise<ShapeValue> {
    if (callee === "box") {
      // KML is Z-up: box(width, depth, height). The native Box slots are
      // widthMm=X, heightMm=Y (depth), depthMm=Z (height).
      const kw = await this.evalKwargs(expr, scope);
      const w = num(kw["width"] ?? kw["w"] ?? kw["$0"], "box width", expr);
      const d = num(kw["depth"] ?? kw["d"] ?? kw["$1"], "box depth", expr);
      const h = num(kw["height"] ?? kw["h"] ?? kw["$2"], "box height", expr);
      return this.createBase(symbol, "Box", { widthMm: w, heightMm: d, depthMm: h }, expr);
    }
    if (callee === "cylinder") {
      const kw = await this.evalKwargs(expr, scope);
      const r = num(kw["radius"] ?? kw["r"] ?? kw["$0"], "cylinder radius", expr);
      const h = num(kw["height"] ?? kw["h"] ?? kw["$1"], "cylinder height", expr);
      return this.createBase(symbol, "Cylinder", { radiusMm: r, heightMm: h }, expr);
    }
    if (callee === "sphere") {
      const kw = await this.evalKwargs(expr, scope);
      const r = num(kw["radius"] ?? kw["r"] ?? kw["$0"], "sphere radius", expr);
      return this.createBase(symbol, "Sphere", { radiusMm: r }, expr);
    }
    if (callee === "polygon" || callee === "profile") {
      return this.createPolygon(symbol, expr, scope);
    }
    if (callee === "polyline") {
      return this.createPolyline(symbol, expr, scope);
    }
    throw new KmlRuntimeError("KML_CONSTRUCTOR", `unknown shape constructor ${callee}`, expr.line, expr.column);
  }

  private async createBase(symbol: string, type: string, params: Record<string, number>, expr: Expr): Promise<ShapeValue> {
    let id = sanitizeFeatureId(symbol || `part_${this.opCounter}`);
    // Nested constructors inside one expression (`a |> union(cylinder(...))`)
    // must not collide with the outer assignment's feature id. Only ids
    // created in this run force a suffix; ids loaded from the project are
    // legitimate incremental reuse targets.
    if (this.createdThisRun.has(id)) id = uniqueId(symbol, `part${++this.opCounter}`, this.usedIds);
    this.ensureIdAvailable(id, expr);
    const existing = this.existing.get(id);
    if (existing) {
      if (!this.isIncremental) throw new KmlRuntimeError("KML_ID_CONFLICT", `feature id ${id} already exists; use --incremental or a new project`, expr.line, expr.column);
      if (existing.type !== type) throw new KmlRuntimeError("KML_ID_CONFLICT", `${id} exists as ${existing.type}, script wants ${type}`, expr.line, expr.column);
      await this.updateParams(id, existing, params, expr);
    } else {
      const body: Record<string, unknown> = { featureId: id };
      for (const [k, v] of Object.entries(params)) if (v !== undefined) body[k] = v;
      const typeId = type === "Box" ? COMMAND.CreateBox : type === "Cylinder" ? COMMAND.CreateCylinder : COMMAND.CreateSphere;
      await this.session.command(typeId, body);
      this.usedIds.add(id);
      this.createdThisRun.add(id);
      this.remember(id, type, params);
    }
    return {
      kind: "shape", symbol, baseFeatureId: id, baseType: type, tip: id,
      labels: {}, features: [id],
    };
  }

  private async createPlanarSketch(
    symbol: string,
    expr: Extract<Expr, { kind: "call" }>,
    scope: Scope,
    closed: boolean,
  ): Promise<ShapeValue> {
    const kw = await this.evalKwargs(expr, scope);
    const rawPoints = (kw["points"] ?? kw["$0"]) as Value;
    const minimum = closed ? 3 : 2;
    if (!Array.isArray(rawPoints) || rawPoints.length < minimum) {
      throw new KmlRuntimeError("KML_POLYGON", `${closed ? "polygon" : "polyline"} needs at least ${minimum} [x,y] points`, expr.line, expr.column);
    }
    const points: [number, number][] = [];
    for (const p of rawPoints) {
      if (!Array.isArray(p) || p.length < 2 || typeof p[0] !== "number" || typeof p[1] !== "number") {
        throw new KmlRuntimeError("KML_POLYGON", "points must be [x,y] numbers", expr.line, expr.column);
      }
      points.push([p[0], p[1]]);
    }
    if (points.length > 512) throw new KmlRuntimeError("KML_LIMIT", "sketch exceeds 512 points", expr.line, expr.column);
    if (closed && Math.abs(points[0]![0] - points[points.length - 1]![0]) < 1e-9 && Math.abs(points[0]![1] - points[points.length - 1]![1]) < 1e-9) points.pop();
    const plane = String(kw["plane"] ?? kw["$1"] ?? "xy").toUpperCase();
    if (!["XY", "XZ", "YZ"].includes(plane)) throw new KmlRuntimeError("KML_POLYGON", "plane must be xy, xz or yz", expr.line, expr.column);
    const offset = kw["offset"] !== undefined ? num(kw["offset"], "sketch plane offset", expr) : 0;
    const sketchId = sanitizeFeatureId(`${symbol || "part"}__sk`);
    this.ensureIdAvailable(sketchId, expr);
    const existingFeature = this.existing.get(sketchId);
    const existingSketch = this.existingSketches.get(sketchId);
    if (existingFeature && existingFeature.type !== "Sketch") {
      throw new KmlRuntimeError("KML_ID_CONFLICT", `${sketchId} exists as ${existingFeature.type}`, expr.line, expr.column);
    }
    if (this.existingDatums.has(sketchId)) {
      throw new KmlRuntimeError("KML_ID_CONFLICT", `${sketchId} already belongs to a datum`, expr.line, expr.column);
    }
    const lineCount = closed ? points.length : points.length - 1;
    const model = {
      points: points.map(([x, y], i) => ({ id: `p${i}`, x, y })),
      lines: Array.from({ length: lineCount }, (_, i) => ({ id: `l${i}`, p1: `p${i}`, p2: `p${(i + 1) % points.length}` })),
      constraints: [],
    };
    if (existingSketch || existingFeature) {
      if (!this.isIncremental) throw new KmlRuntimeError("KML_ID_CONFLICT", `sketch ${sketchId} already exists; use --incremental`, expr.line, expr.column);
      if (!existingSketch) throw new KmlRuntimeError("KML_ID_CONFLICT", `snapshot has no sketch record for ${sketchId}`, expr.line, expr.column);
      const request = await this.session.command(COMMAND.RequestSketch, { featureId: sketchId });
      const saved = asRecord(request["sketch"]);
      const supportRef = typeof saved?.["supportRef"] === "string" ? saved["supportRef"] : "";
      const expectedModel = {
        points: model.points.map((point) => ({
          ...point,
          x: Object.is(point.x, -0) ? 0 : point.x,
          y: Object.is(point.y, -0) ? 0 : point.y,
          fixed: false,
        })),
        lines: model.lines,
        circles: [],
        arcs: [],
        ellipses: [],
        splines: [],
        constructionIds: [],
        constraints: [],
      };
      const expectedPlaneKind = offset === 0 ? plane : "Datum";
      const expectedPlane = planarPlaneFrame(plane, offset);
      const datumMatches = offset === 0
        ? supportRef === "" && existingSketch.supportRef === ""
        : existingSketch.supportRef === supportRef &&
          offsetDatumMatches(this.existingDatums.get(supportRef), plane, offset, expectedPlane);
      const projectionGroups = saved?.["projectionGroups"];
      const matches = request["featureId"] === sketchId && request["type"] === "Sketch" &&
        saved?.["id"] === sketchId && saved["planeKind"] === expectedPlaneKind &&
        existingSketch.planeKind === expectedPlaneKind && datumMatches &&
        isDeepStrictEqual(saved["model"], expectedModel) &&
        (projectionGroups === undefined || (Array.isArray(projectionGroups) && projectionGroups.length === 0)) &&
        samePlaneFrame(saved["plane"], expectedPlane) && samePlaneFrame(existingSketch.plane, expectedPlane);
      if (!matches) {
        throw new KmlRuntimeError(
          "KML_REBUILD_REQUIRED",
          `structural change in ${closed ? "polygon" : "polyline"} sketch ${sketchId}; use a fresh evaluation`,
          expr.line,
          expr.column,
          { featureId: sketchId },
        );
      }
    } else {
      let supportRef: string | undefined;
      if (offset !== 0) {
        // Native datum planes are offset along their normal; this is the only
        // placement KML exposes for sketches (no free 3D sketch origin yet).
        supportRef = uniqueId(sketchId, "plane", this.usedIds);
        await this.session.command(COMMAND.CreateDatumPlane, {
          featureId: supportRef,
          definition: { type: "offset", base: { type: "principal", planeKind: plane }, offsetMm: offset },
        });
        this.usedIds.add(supportRef);
      }
      await this.session.command(COMMAND.CreateSketch, {
        featureId: sketchId, planeKind: supportRef ? "Datum" : plane, ...(supportRef ? { supportRef } : {}), model,
      });
      this.usedIds.add(sketchId);
    }
    return {
      kind: "shape", symbol, baseFeatureId: sketchId, baseType: "Sketch", tip: sketchId,
      sketchId, labels: {}, features: [sketchId],
    };
  }

  private async createPolygon(symbol: string, expr: Extract<Expr, { kind: "call" }>, scope: Scope): Promise<ShapeValue> {
    return this.createPlanarSketch(symbol, expr, scope, true);
  }

  private async createPolyline(symbol: string, expr: Extract<Expr, { kind: "call" }>, scope: Scope): Promise<ShapeValue> {
    return this.createPlanarSketch(symbol, expr, scope, false);
  }

  private pendingSymbol(scope: Scope): string {
    return String(scope.values.get("__pending_symbol") ?? `part_${this.opCounter + 1}`);
  }

  private async callOperation(call: Extract<Expr, { kind: "call" }>, scope: Scope, input: ShapeValue): Promise<ShapeValue> {
    const name = call.callee;
    const kwargs = await this.evalKwargs(call, scope);
    const opIndex = ++this.opCounter;
    const label = call.label ?? name;
    const opBase = input.symbol || input.baseFeatureId;
    const opSuffix = call.label ?? `op${opIndex}`;
    const stableFeatureId = `${sanitizeFeatureId(opBase)}__${sanitizeFeatureId(opSuffix)}`.slice(0, 128);
    const priorOp = this.opts.state?.ops[stableFeatureId];
    const priorFeature = this.existing.get(stableFeatureId);
    const dependencies = Array.isArray(priorFeature?.dependsOn) ? priorFeature.dependsOn : [];
    const savedExtrudeLabel = input.baseType === "Sketch" && priorFeature?.type === "Extrude" &&
      this.existingSketches.has(input.tip) && Object.values(this.opts.state?.labels ?? {}).some((ref) =>
        ref.featureId === stableFeatureId && ref.type === "Extrude");
    const savedOperation = priorOp?.featureId === stableFeatureId && priorOp.type === priorFeature?.type;
    const hasSavedOwner = savedOperation || savedExtrudeLabel;
    const matchesInput = dependencies.includes(input.tip);
    const mayBePriorExtrude = input.baseType === "Sketch" && name === "extrude" && priorFeature?.type === "Extrude";
    const reusePriorOp = this.isIncremental && matchesInput && hasSavedOwner;
    if (this.isIncremental && priorFeature && (hasSavedOwner || matchesInput || mayBePriorExtrude) && !reusePriorOp) {
      throw new KmlRuntimeError(
        "KML_REBUILD_REQUIRED",
        `cannot verify ownership and input of existing feature ${stableFeatureId}; use a fresh evaluation`,
        call.line,
        call.column,
        { featureId: stableFeatureId },
      );
    }
    const featureId = reusePriorOp ? stableFeatureId : uniqueId(opBase, opSuffix, this.usedIds);
    const sig = signatureOf(call);
    const existing = this.existing.get(featureId);

    const finish = (
      tip: string,
      type: string,
      labels: Record<string, FeatureRef> = {},
      patch: Partial<ShapeValue> = {},
    ): ShapeValue => {
      const rec = this.existing.get(tip);
      const params = rec ? paramsRecord(rec) : {};
      const ref: FeatureRef = { kind: "feature", featureId: tip, type, params };
      const merged = { ...input.labels, ...labels, [label]: ref };
      for (const [k, v] of Object.entries(merged)) {
        scope.values.set(k, v);
        this.labels[k] = v;
      }
      return { ...input, tip, labels: merged, features: [...input.features, tip], ...patch };
    };

    const ensure = async (expectedType: string, create: () => Promise<string>, update: () => Promise<void>, signature = sig): Promise<string> => {
      if (existing) {
        if (!this.isIncremental) throw new KmlRuntimeError("KML_ID_CONFLICT", `feature id ${featureId} already exists`, call.line, call.column);
        if (existing.type !== expectedType) throw new KmlRuntimeError("KML_ID_CONFLICT", `${featureId} is ${existing.type}, script wants ${expectedType}`, call.line, call.column);
        const prev = this.opts.state?.ops[featureId];
        if (prev && prev.signature !== signature) {
          throw new KmlRuntimeError(
            "KML_REBUILD_REQUIRED",
            `structural change in ${label}; topology-affecting edits need a fresh evaluation (create a new project or run eval --rebuild)`,
            call.line, call.column,
            { operation: label },
          );
        }
        await update();
      } else {
        await create();
        this.usedIds.add(featureId);
      }
      this.ops[featureId] = { featureId, type: expectedType, signature };
      return featureId;
    };

    switch (name) {
      case "extrude": {
        if (!input.sketchId) throw new KmlRuntimeError("KML_OP", "extrude needs a polygon/profile", call.line, call.column);
        const d = num(kwargs["distance"] ?? kwargs["d"] ?? kwargs["h"] ?? kwargs["$0"], "extrude distance", call);
        return this.numOp(input, label, "Extrude", featureId, { distanceMm: d }, call, () => this.session.command(COMMAND.CreateExtrude, { featureId, sketchId: input.sketchId, distanceMm: d }), finish);
      }
      case "revolve": {
        if (!input.sketchId) throw new KmlRuntimeError("KML_OP", "revolve needs a polygon/profile", call.line, call.column);
        const a = num(kwargs["angle"] ?? kwargs["a"] ?? kwargs["$0"] ?? 360, "revolve angle", call);
        return this.numOp(input, label, "Revolve", featureId, { angleDeg: a }, call, () => this.session.command(COMMAND.CreateRevolve, { featureId, sketchId: input.sketchId, angleDeg: a }), finish);
      }
      case "union":
      case "subtract":
      case "intersect": {
        const other = kwargs["$0"] ?? kwargs["with"] ?? kwargs["tool"];
        if (!isShape(other)) throw new KmlRuntimeError("KML_OP", `${name} needs another shape`, call.line, call.column);
        const op = name === "union" ? "fuse" : name === "subtract" ? "cut" : "common";
        const result = await this.createOp(input, label, "Boolean", featureId, call, () =>
          this.session.command(COMMAND.CreateBoolean, { featureId, op, targetId: input.tip, toolId: other.tip }), finish, `Boolean:${op}`);
        await this.hideConsumed(other.tip);
        return result;
      }
      case "fillet":
      case "chamfer": {
        const selector = selectorArg(kwargs, call);
        const value = num(kwargs[name === "fillet" ? "radius" : "distance"] ?? kwargs["r"] ?? kwargs["d"] ?? kwargs["$0"], `${name} size`, call);
        const selected = await this.resolve(call, input, selector, false);
        const edges = selected.items.filter((e): e is EntitySummary => e.kind === "edge");
        if (edges.length !== selected.items.length) throw new KmlRuntimeError("KML_SELECTOR", `${name} needs edges`, call.line, call.column);
        const edgeIds = edges.map((e) => e.persistentId);
        const type = name === "fillet" ? "Fillet" : "Chamfer";
        return this.createOp(input, label, type, featureId, call, () =>
          this.session.command(name === "fillet" ? COMMAND.CreateFillet : COMMAND.CreateChamfer, {
            featureId, targetId: input.tip, edgeIds,
            ...(name === "fillet" ? { radiusMm: value } : { distanceMm: value }),
          }), finish, `${type}:${edgeIds.length}`, name === "fillet" ? { radiusMm: value } : { distanceMm: value });
      }
      case "shell": {
        const t = num(kwargs["thickness"] ?? kwargs["t"] ?? kwargs["wall"] ?? kwargs["$0"], "shell thickness", call);
        const shellFace = kwargs["open"] ?? kwargs["face"];
        const selector = shellFace !== undefined ? selectorFromUnknown(shellFace, call)! : makeSelector("faces", ["top"], "faces.top");
        const selected = await this.resolve(call, input, selector, false);
        const faces = selected.items.filter((e): e is EntitySummary => e.kind === "face" && e.surfaceType === "plane");
        if (faces.length === 0) throw new KmlRuntimeError("KML_SELECTOR", "shell open faces must be planar", call.line, call.column);
        const faceIds = faces.map((f) => f.persistentId);
        return this.createOp(input, label, "Shell", featureId, call, () =>
          this.session.command(COMMAND.CreateShell, { featureId, targetId: input.tip, faceIds, thicknessMm: t }), finish, `Shell:${faceIds.join(",")}`, { thicknessMm: t });
      }
      case "hole":
      case "holes": {
        const d = num(kwargs["diameter"] ?? kwargs["d"] ?? kwargs["$0"], "hole diameter", call);
        const through = kwargs["through"] === undefined ? true : truthy(kwargs["through"]);
        const depth = kwargs["depth"] !== undefined ? num(kwargs["depth"], "hole depth", call) : undefined;
        if (!through && (!depth || depth <= 0)) throw new KmlRuntimeError("KML_OP", "blind holes need depth", call.line, call.column);
        const rawFace = kwargs["face"];
        const faceSel = rawFace !== undefined ? selectorFromUnknown(rawFace, call)! : makeSelector("faces", ["top"], "faces.top");
        const selected = await this.resolve(call, input, faceSel, true);
        const face = selected.items[0] as EntitySummary;
        if (!face || face.kind !== "face") throw new KmlRuntimeError("KML_SELECTOR", "hole face must resolve to one planar face", call.line, call.column);
        let points: [number, number][] = [[0, 0]];
            const rawAt = kwargs["at"];
        if (rawAt !== undefined) {
          if (!Array.isArray(rawAt)) throw new KmlRuntimeError("KML_OP", "at must be [x,y] or [[x,y],...]", call.line, call.column);
          if (rawAt.length === 0) throw new KmlRuntimeError("KML_OP", "at cannot be empty", call.line, call.column);
          if (typeof rawAt[0] === "number") points = [[num(rawAt[0], "hole x", call), num(rawAt[1], "hole y", call)]];
          else points = rawAt.map((p) => {
            if (!Array.isArray(p)) throw new KmlRuntimeError("KML_OP", "at entries must be [x,y]", call.line, call.column);
            return [num(p[0], "hole x", call), num(p[1], "hole y", call)] as [number, number];
          });
        }
        if (points.length > 64) throw new KmlRuntimeError("KML_LIMIT", "hole count exceeds 64", call.line, call.column);
        const frame = await faceFrameExtents(this.session, input.tip, face.persistentId);
        const local = points.map(([x, y]) => [x + frame.centerX, y + frame.centerY] as [number, number]);
        const mode = through ? "throughAll" : "blind";
        if (points.length === 1) {
          const [x, y] = local[0]!;
          return this.createOp(input, label, "Hole", featureId, call, () =>
            this.session.command(COMMAND.CreateHole, { featureId, targetId: input.tip, faceRole: face.role, xMm: x, yMm: y, diameterMm: d, depthMode: mode, depthMm: depth ?? 0 }), finish, `Hole:${d}:${x.toFixed(4)},${y.toFixed(4)}`, { diameterMm: d, depthMm: depth ?? 0 });
        }
        if (this.existing.has(featureId)) {
          if (!this.isIncremental) throw new KmlRuntimeError("KML_ID_CONFLICT", `feature id ${featureId} already exists`, call.line, call.column);
          const prev = this.opts.state?.ops[featureId];
          if (prev && prev.signature !== sig) throw new KmlRuntimeError("KML_REBUILD_REQUIRED", `hole pattern changed structurally; use a fresh evaluation`, call.line, call.column);
          const ex = this.existing.get(featureId)!;
          await this.updateParams(featureId, ex, { diameterMm: d, depthMm: depth ?? 0 }, call);
          this.ops[featureId] = { featureId, type: "HolePattern", signature: sig };
          return finish(await this.tipOfBody(featureId), "HolePattern");
        }
        // Native pattern command is bounded to 4 points; split larger sets
        // into consecutive patterns inside the same transaction.
        const chunks: [number, number][][] = [];
        for (let i = 0; i < local.length; i += 4) chunks.push(local.slice(i, i + 4));
        const created: string[] = [];
        for (const [ci, chunk] of chunks.entries()) {
          const ids = chunk.map((_, i) => sanitizeFeatureId(ci === 0 && i === 0 ? featureId : `${featureId}_${ci}_${i}`));
          for (const id of ids) this.ensureOwned(id, call);
          await this.session.command(COMMAND.CreateHolePattern, {
            targetId: input.tip,
            faceRole: face.role,
            featureIds: ids,
            points: chunk.flat(),
            diameterMm: d,
            depthMode: mode,
            depthMm: depth ?? 0,
          });
          created.push(ids[0]!);
        }
        this.ops[featureId] = { featureId, type: "HolePattern", signature: sig };
        this.remember(featureId, "HolePattern", { diameterMm: d, depthMm: depth ?? 0, count: points.length });
        const tip = await this.tipOfBody(created[created.length - 1]!);
        return finish(tip, "HolePattern");
      }
      case "mirror": {
        const axis = kwargs["axis"] ?? kwargs["$0"] ?? { kind: "axis", name: "x", vector: [1, 0, 0] } as Value;
        if (!isAxis(axis)) throw new KmlRuntimeError("KML_OP", "mirror needs axis.x|y|z", call.line, call.column);
        const planeKind = axis.name === "x" ? "YZ" : axis.name === "y" ? "XZ" : "XY";
        return this.createOp(input, label, "Mirror", featureId, call, () =>
          this.session.command(COMMAND.CreateMirror, { featureId, targetId: input.tip, planeKind }), finish, `Mirror:${planeKind}`);
      }
      case "linear": {
        const count = Math.trunc(num(kwargs["count"] ?? kwargs["n"] ?? kwargs["$0"], "pattern count", call));
        const spacing = num(kwargs["spacing"] ?? kwargs["s"] ?? kwargs["$1"], "pattern spacing", call);
        const axis = kwargs["axis"] ?? kwargs["$2"] ?? { kind: "axis", name: "x", vector: [1, 0, 0] } as Value;
        if (!isAxis(axis)) throw new KmlRuntimeError("KML_OP", "linear pattern needs axis.x|y|z", call.line, call.column);
        const result = await this.createOp(input, label, "BodyPattern", featureId, call, () =>
          this.session.command(COMMAND.CreateBodyPattern, { featureId, targetId: input.tip, axis: axis.name.toUpperCase(), count, spacingMm: spacing }), finish, `BodyPattern:${axis.name}:${count}:${spacing}`, { count, spacingMm: spacing });
        await this.hideConsumed(input.tip);
        return result;
      }
      case "circular": {
        const count = Math.trunc(num(kwargs["count"] ?? kwargs["n"] ?? kwargs["$0"], "pattern count", call));
        const angle = num(kwargs["angle"] ?? kwargs["a"] ?? kwargs["$1"] ?? 360, "pattern angle", call);
        const axis = kwargs["axis"] ?? kwargs["$2"] ?? { kind: "axis", name: "z", vector: [0, 0, 1] } as Value;
        if (!isAxis(axis)) throw new KmlRuntimeError("KML_OP", "circular pattern needs axis.x|y|z", call.line, call.column);
        const result = await this.createOp(input, label, "CircularBodyPattern", featureId, call, () =>
          this.session.command(COMMAND.CreateCircularBodyPattern, { featureId, targetId: input.tip, axis: axis.name.toUpperCase(), count, angleDeg: angle }), finish, `Circular:${axis.name}:${count}:${angle}`, { count, angleDeg: angle });
        await this.hideConsumed(input.tip);
        return result;
      }
      case "translate":
      case "rotate":
      case "place": {
        const x = name === "translate" ? num(kwargs["x"] ?? kwargs["$0"] ?? 0, "tx", call) : num(kwargs["x"] ?? 0, "rx", call);
        const y = name === "translate" ? num(kwargs["y"] ?? kwargs["$1"] ?? 0, "ty", call) : num(kwargs["y"] ?? 0, "ry", call);
        const z = name === "translate" ? num(kwargs["z"] ?? kwargs["$2"] ?? 0, "tz", call) : num(kwargs["z"] ?? 0, "rz", call);
        const body = name === "translate"
          ? { txMm: x, tyMm: y, tzMm: z }
          : { rxDeg: x, ryDeg: y, rzDeg: z };
        const result = await this.createOp(input, label, "Instance", featureId, call, () =>
          this.session.command(COMMAND.CreateInstance, { featureId, targetId: input.tip, ...body }), finish, `Instance:${name}`, body as unknown as Record<string, number>);
        // translate/rotate/place move the object; keep exactly one displayed
        // solid instead of leaving the un-transformed source behind.
        await this.hideConsumed(input.tip);
        return result;
      }
      case "thread": {
        const major = num(kwargs["major"] ?? kwargs["diameter"] ?? kwargs["d"] ?? kwargs["$0"], "thread major diameter", call);
        const pitch = num(kwargs["pitch"] ?? kwargs["p"] ?? kwargs["$1"], "thread pitch", call);
        const length = num(kwargs["length"] ?? kwargs["l"] ?? kwargs["$2"], "thread length", call);
        const internal = truthy(kwargs["internal"] ?? false);
        const center = kwargs["center"];
        const cx = Array.isArray(center) ? num(center[0], "thread center x", call) : 0;
        const cy = Array.isArray(center) ? num(center[1], "thread center y", call) : 0;
        const result = await this.createOp(input, label, "Thread", featureId, call, () =>
          this.session.command(COMMAND.CreateThread, {
            featureId, targetId: input.tip, majorDiameterMm: major, pitchMm: pitch,
            lengthMm: length, internal, centerXMm: cx, centerYMm: cy,
          }), finish, `Thread:${major}:${pitch}:${length}:${internal}`, { majorDiameterMm: major, pitchMm: pitch, lengthMm: length }, { surface: false, sketchId: undefined });
        await this.hideConsumed(input.tip);
        return result;
      }
      case "surface_extrude": {
        if (!input.sketchId) throw new KmlRuntimeError("KML_OP", "surface_extrude needs a polygon/profile", call.line, call.column);
        const d = num(kwargs["distance"] ?? kwargs["d"] ?? kwargs["$0"], "surface extrude distance", call);
        const result = await this.createOp(input, label, "SurfaceExtrude", featureId, call, () =>
          this.session.command(COMMAND.CreateSurfaceExtrude, { featureId, sketchId: input.sketchId, distanceMm: d }),
          finish, `SurfaceExtrude:${d}`, { distanceMm: d }, { surface: true, sketchId: undefined });
        await this.hideConsumed(input.sketchId);
        return result;
      }
      case "surface_revolve": {
        if (!input.sketchId) throw new KmlRuntimeError("KML_OP", "surface_revolve needs a polygon/profile", call.line, call.column);
        const angle = num(kwargs["angle"] ?? kwargs["a"] ?? kwargs["$0"] ?? 360, "surface revolve angle", call);
        const axis = kwargs["axis"] ?? kwargs["$1"];
        const vector = isAxis(axis) ? axis.vector : [1, 0, 0] as [number, number, number];
        const result = await this.createOp(input, label, "SurfaceRevolve", featureId, call, () =>
          this.session.command(COMMAND.CreateSurfaceRevolve, {
            featureId, sketchId: input.sketchId, angleDeg: angle,
            axisOriginXMm: 0, axisOriginYMm: 0, axisOriginZMm: 0,
            axisX: vector[0], axisY: vector[1], axisZ: vector[2],
          }), finish, `SurfaceRevolve:${angle}`, { angleDeg: angle }, { surface: true, sketchId: undefined });
        await this.hideConsumed(input.sketchId);
        return result;
      }
      case "surface_loft": {
        const profiles = [input.sketchId, ...Object.entries(kwargs).filter(([k]) => k.startsWith("$")).map(([, v]) => isShape(v) ? v.sketchId : undefined)].filter((v): v is string => Boolean(v));
        const unique = [...new Set(profiles)];
        if (unique.length < 2) throw new KmlRuntimeError("KML_OP", "surface_loft needs at least two profile sketches", call.line, call.column);
        const result = await this.createOp(input, label, "SurfaceLoft", featureId, call, () =>
          this.session.command(COMMAND.CreateSurfaceLoft, { featureId, sketchIds: unique }), finish, `SurfaceLoft:${unique.length}`, {}, { surface: true, sketchId: undefined });
        for (const id of unique) await this.hideConsumed(id);
        return result;
      }
      case "surface_sweep": {
        if (!input.sketchId) throw new KmlRuntimeError("KML_OP", "surface_sweep needs a profile sketch", call.line, call.column);
        const path = kwargs["path"] ?? kwargs["$0"];
        if (!isShape(path) || !path.sketchId) throw new KmlRuntimeError("KML_OP", "surface_sweep needs a path sketch", call.line, call.column);
        const result = await this.createOp(input, label, "SurfaceSweep", featureId, call, () =>
          this.session.command(COMMAND.CreateSurfaceSweep, { featureId, profileSketchId: input.sketchId, pathSketchId: path.sketchId }),
          finish, `SurfaceSweep:${path.sketchId}`, {}, { surface: true, sketchId: undefined });
        await this.hideConsumed(input.sketchId);
        await this.hideConsumed(path.sketchId);
        return result;
      }
      case "surface_offset": {
        const d = num(kwargs["distance"] ?? kwargs["d"] ?? kwargs["$0"], "surface offset distance", call);
        const result = await this.createOp(input, label, "SurfaceOffset", featureId, call, () =>
          this.session.command(COMMAND.CreateSurfaceOffset, { featureId, targetId: input.tip, distanceMm: d }),
          finish, `SurfaceOffset:${d}`, { distanceMm: d }, { surface: true });
        await this.hideConsumed(input.tip);
        return result;
      }
      case "surface_thicken": {
        const t = num(kwargs["thickness"] ?? kwargs["t"] ?? kwargs["$0"], "surface thickness", call);
        const result = await this.createOp(input, label, "SurfaceThicken", featureId, call, () =>
          this.session.command(COMMAND.CreateSurfaceThicken, { featureId, targetId: input.tip, thicknessMm: t }),
          finish, `SurfaceThicken:${t}`, { thicknessMm: t }, { surface: false, sketchId: undefined });
        await this.hideConsumed(input.tip);
        return result;
      }
      case "surface_sew": {
        const others = Object.entries(kwargs).filter(([k]) => k.startsWith("$")).map(([, v]) => v).filter(isShape);
        const ids = [input.tip, ...others.map((s) => s.tip)];
        if (ids.length < 2) throw new KmlRuntimeError("KML_OP", "surface_sew needs at least two surfaces", call.line, call.column);
        const makeSolid = truthy(kwargs["makeSolid"] ?? kwargs["solid"] ?? false);
        const result = await this.createOp(input, label, makeSolid ? "SurfaceSewnSolid" : "SurfaceSew", featureId, call, () =>
          this.session.command(COMMAND.CreateSurfaceSew, { featureId, featureIds: ids, toleranceMm: 0.01, makeSolid }),
          finish, `SurfaceSew:${ids.length}`, {}, { surface: !makeSolid, sketchId: undefined });
        for (const id of ids) await this.hideConsumed(id);
        return result;
      }
      case "surface_trim": {
        const tool = kwargs["tool"] ?? kwargs["with"] ?? kwargs["$0"];
        if (!isShape(tool)) throw new KmlRuntimeError("KML_OP", "surface_trim needs a tool surface", call.line, call.column);
        const keepSel = kwargs["keep"] ?? kwargs["face"];
        const selector = keepSel !== undefined ? selectorFromUnknown(keepSel, call)! : makeSelector("faces", ["top"], "faces.top");
        const selected = await this.resolve(call, input, selector, true);
        const face = selected.items[0] as EntitySummary;
        const uv = Array.isArray(kwargs["uv"]) ? kwargs["uv"] : [0.5, 0.5];
        const result = await this.createOp(input, label, "SurfaceTrim", featureId, call, () =>
          this.session.command(COMMAND.CreateSurfaceTrim, {
            featureId, targetId: input.tip, toolId: tool.tip,
            keepFace: { type: "face", featureId: input.tip, persistentFaceId: face.persistentId },
            keepUv: [num(uv[0], "trim u", call), num(uv[1], "trim v", call)],
          }), finish, `SurfaceTrim:${face.persistentId}`, {}, { surface: true });
        await this.hideConsumed(input.tip);
        await this.hideConsumed(tool.tip);
        return result;
      }
      case "surface_extend": {
        const edgeSel = kwargs["edge"] ?? kwargs["boundary"] ?? kwargs["$0"];
        const selector = edgeSel !== undefined ? selectorFromUnknown(edgeSel, call)! : makeSelector("edges", ["outer"], "edges.outer");
        const selected = await this.resolve(call, input, selector, true);
        const edge = selected.items[0] as EntitySummary;
        const d = num(kwargs["distance"] ?? kwargs["d"] ?? kwargs["$1"], "surface extend distance", call);
        return this.createOp(input, label, "SurfaceExtend", featureId, call, () =>
          this.session.command(COMMAND.CreateSurfaceExtend, {
            featureId, targetId: input.tip,
            boundaryEdge: { type: "edge", featureId: input.tip, persistentEdgeId: edge.persistentId },
            distanceMm: d,
          }), finish, `SurfaceExtend:${d}`, { distanceMm: d }, { surface: true });
      }
      case "offset":
        throw new KmlRuntimeError("KML_NOT_IMPLEMENTED", "generic solid offset is not exposed; use surface_offset/surface_thicken or shell", call.line, call.column);
      default:
        throw new KmlRuntimeError("KML_UNKNOWN_OP", `unknown operation ${name}`, call.line, call.column);
    }
  }

  private async createOp(
    input: ShapeValue,
    label: string,
    type: string,
    featureId: string,
    call: Expr,
    create: () => Promise<unknown>,
    finish: (tip: string, type: string, labels?: Record<string, FeatureRef>, patch?: Partial<ShapeValue>) => ShapeValue,
    signature = signatureOf(call as never),
    params: Record<string, number> = {},
    patch: Partial<ShapeValue> = {},
  ): Promise<ShapeValue> {
    const existing = this.existing.get(featureId);
    if (existing) {
      if (!this.isIncremental) throw new KmlRuntimeError("KML_ID_CONFLICT", `feature id ${featureId} already exists`, call.line, call.column);
      if (existing.type !== type) throw new KmlRuntimeError("KML_ID_CONFLICT", `${featureId} is ${existing.type}, script wants ${type}`, call.line, call.column);
      const prev = this.opts.state?.ops[featureId];
      if (prev && prev.signature !== signature) {
        throw new KmlRuntimeError("KML_REBUILD_REQUIRED", `structural change in ${label}; use a fresh evaluation`, call.line, call.column, { operation: label });
      }
      await this.updateParams(featureId, existing, params, call);
      this.ops[featureId] = { featureId, type, signature };
      return finish(featureId, type, {}, { ...patch, surface: patch.surface ?? type.startsWith("Surface") });
    }
    await create();
    this.usedIds.add(featureId);
    this.createdThisRun.add(featureId);
    this.remember(featureId, type, params);
    this.ops[featureId] = { featureId, type, signature };
    return finish(featureId, type, {}, { ...patch, surface: patch.surface ?? type.startsWith("Surface") });
  }

  private async numOp(
    input: ShapeValue,
    label: string,
    type: string,
    featureId: string,
    param: Record<string, number>,
    call: Expr,
    create: () => Promise<unknown>,
    finish: (tip: string, type: string) => ShapeValue,
  ): Promise<ShapeValue> {
    const existing = this.existing.get(featureId);
    if (existing) {
      if (!this.isIncremental) throw new KmlRuntimeError("KML_ID_CONFLICT", `feature id ${featureId} already exists`, call.line, call.column);
      if (existing.type !== type) throw new KmlRuntimeError("KML_ID_CONFLICT", `${featureId} is ${existing.type}`, call.line, call.column);
      await this.updateParams(featureId, existing, param, call);
      this.ops[featureId] = { featureId, type, signature: signatureOf(call as never) };
      return finish(featureId, type);
    }
    await create();
    this.usedIds.add(featureId);
    this.remember(featureId, type, param);
    this.ops[featureId] = { featureId, type, signature: signatureOf(call as never) };
    return finish(featureId, type);
  }

  private remember(featureId: string, type: string, params: Record<string, number>): void {
    const slots = PARAM_SLOTS[type] ?? Object.keys(params);
    this.existing.set(featureId, {
      featureId,
      type,
      paramsMm: slots.map((s) => params[s] ?? 0),
      dependsOn: [],
      expressions: {},
      refExtra: "",
      geometryCurrent: true,
      status: "ok",
    });
  }

  private async updateParams(featureId: string, existing: FeatureSummary, params: Record<string, number>, at: Expr): Promise<void> {
    const current = paramsRecord(existing);
    for (const [k, v] of Object.entries(params)) {
      if (!Number.isFinite(v)) throw new KmlRuntimeError("KML_PARAM", `${k} must be finite`, at.line, at.column);
      if (current[k] === undefined) continue;
      if (Math.abs(current[k]! - v) > 1e-9) {
        await this.session.command(COMMAND.SetFeatureParameter, { featureId, paramName: k, valueMm: v });
        current[k] = v;
      }
    }
    this.remember(featureId, existing.type, current);
  }

  private async applySet(path: string[], valueExpr: Expr, scope: Scope, stmt: Extract<Statement, { kind: "set" }>): Promise<void> {
    const [root, param] = path as [string, string];
    const target = lookup(scope, root);
    const v = await this.eval(valueExpr, scope);
    const value = num(v, "set value", stmt);
    let featureId: string | undefined;
    let type: string | undefined;
    if (isShape(target)) {
      const base = this.existing.get(target.baseFeatureId);
      const tip = this.existing.get(target.tip);
      const seenFeatures = new Set<string>();
      const candidates = [base, tip].filter((f): f is FeatureSummary => {
        if (!f || seenFeatures.has(f.featureId)) return false;
        seenFeatures.add(f.featureId);
        return true;
      });
      const matches = candidates.filter((f) => paramSlotForAlias(f.type, param) !== undefined);
      if (matches.length === 1) {
        featureId = matches[0]!.featureId;
        type = matches[0]!.type;
      } else if (matches.length > 1) {
        throw new KmlRuntimeError("KML_SET_AMBIGUOUS", `${root}.${param} exists on multiple features; use an explicit @label`, stmt.line, stmt.column);
      }
    } else if (isFeatureRef(target)) {
      // A shape label points at its current tip. Walk the parameter history
      // so `set part.width` still reaches the base box under a hole/shell.
      const seen = new Set<string>();
      let current: FeatureSummary | undefined = this.existing.get(target.featureId);
      while (current && !seen.has(current.featureId)) {
        seen.add(current.featureId);
        if (paramSlotForAlias(current.type, param)) {
          featureId = current.featureId;
          type = current.type;
          break;
        }
        const dep = current.dependsOn[0];
        current = dep ? this.existing.get(dep) : undefined;
      }
    }
    if (!featureId || !type) {
      throw new KmlRuntimeError("KML_SET", `${root} has no ${param} parameter`, stmt.line, stmt.column);
    }
    const slot = paramSlotForAlias(type, param);
    if (!slot) throw new KmlRuntimeError("KML_SET", `${type} has no ${param} parameter`, stmt.line, stmt.column);
    await this.session.command(COMMAND.SetFeatureParameter, { featureId, paramName: slot, valueMm: value });
    // Refresh the symbolic label so a following assert sees the new value.
    const refreshed = (await this.session.snapshot()).features.find((f) => f.featureId === featureId);
    if (refreshed) {
      const params = paramsRecord(refreshed);
      if (isFeatureRef(target)) {
        target.params = params;
        target.type = refreshed.type;
      }
      const label = this.labels[root];
      if (label) {
        label.params = params;
        label.type = refreshed.type;
      }
    }
    this.logs.push({ set: `${root}.${param}`, featureId, value });
  }

  private async resolve(call: Expr, input: ShapeValue, selector: Selector, requireSingle: boolean): Promise<{ items: ResolvedEntity[]; compact: unknown[] }> {
    try {
      const items = await resolveSelector({ session: this.session, featureId: input.tip, snapshot: () => this.session.snapshot() }, selector);
      if (requireSingle && items.length > 1) {
        throw new KmlRuntimeError(
          "KML_SELECTOR_AMBIGUOUS",
          `${selector.raw} matched ${items.length} entities; refine the selector`,
          call.line, call.column,
          { candidates: items.slice(0, 8).map(compactEntity) },
        );
      }
      return { items, compact: items.map(compactEntity) };
    } catch (error) {
      if (error instanceof SelectorError) {
        throw new KmlRuntimeError(error.code, error.message, call.line, call.column, error.detail);
      }
      throw error;
    }
  }

  private async metric(name: string, args: Value[], at: Expr): Promise<Value> {
    const first = args[0];
    switch (name) {
      case "valid": {
        const id = this.featureIdOf(first, at);
        const r = await this.session.query<{ valid: boolean }>("validateFeature", { featureId: id });
        return r.valid;
      }
      case "volume": {
        const r = await this.session.query<{ volumeMm3: number }>("measureVolume", { featureId: this.featureIdOf(first, at) });
        return r.volumeMm3;
      }
      case "area": {
        const r = await this.session.query<{ areaMm2: number }>("measureArea", { featureId: this.featureIdOf(first, at) });
        return r.areaMm2;
      }
      case "mass": {
        const r = await this.session.query<{ massKg: number }>("measureMassProperties", {
          featureId: this.featureIdOf(first, at),
          ...(typeof args[1] === "number" ? { densityKgPerM3: args[1] } : {}),
        });
        return r.massKg;
      }
      case "bbox": {
        const r = await this.session.query<{ bboxMm: number[] }>("getBoundingBox", { featureId: this.featureIdOf(first, at) });
        return r.bboxMm;
      }
      case "width":
      case "height":
      case "depth":
      case "dx":
      case "dy":
      case "dz": {
        const id = this.featureIdOf(first, at);
        const r = await this.session.query<{ bboxMm: number[] }>("getBoundingBox", { featureId: id });
        const b = r.bboxMm;
        // KML is Z-up: width=X, depth=Y, height=Z.
        const i = name === "depth" || name === "dy" ? 1 : name === "height" || name === "dz" ? 2 : 0;
        return (b[i + 3] ?? 0) - (b[i] ?? 0);
      }
      case "thickness":
      case "wall_thickness": {
        const r = await this.session.query<{ minimumThicknessMm: number | null }>("measureMinimumThickness", { featureId: this.featureIdOf(first, at) });
        if (r.minimumThicknessMm === null) throw new KmlRuntimeError("KML_THICKNESS", "minimum thickness could not be sampled", at.line, at.column);
        return r.minimumThicknessMm;
      }
      case "distance":
      case "clearance": {
        const a = await this.refId(first, at);
        const b = await this.refId(args[1], at);
        const r = await this.session.query<{ distanceMm: number }>("measureDistance", { a, b });
        return r.distanceMm;
      }
      case "no_interference":
      case "noInterference": {
        const a = this.featureIdOf(first, at);
        const b = this.featureIdOf(args[1], at);
        const r = await this.session.query<{ interferences: unknown[] }>("measureInterferences", { featureIds: [a, b] });
        return r.interferences.length === 0;
      }
      case "diameter": {
        if (isSelector(first)) {
          const sel = await resolveSelector({ session: this.session, featureId: this.currentTip(), snapshot: () => this.session.snapshot() }, first);
          if (sel.length === 0) throw new KmlRuntimeError("KML_SELECTOR_EMPTY", `${first.raw} matched nothing`, at.line, at.column);
          const diameters: number[] = [];
          for (const e of sel) {
            if (e.kind === "hole") diameters.push(e.diameterMm);
            else if (e.radiusMm !== undefined) diameters.push(e.radiusMm * 2);
          }
          if (diameters.length === sel.length) {
            const firstD = diameters[0]!;
            if (diameters.every((d) => Math.abs(d - firstD) <= 1e-6)) return firstD;
            throw new KmlRuntimeError("KML_SELECTOR_AMBIGUOUS", `${first.raw} matched multiple diameters`, at.line, at.column, { diameters });
          }
          if (sel.length !== 1) throw new KmlRuntimeError("KML_SELECTOR_AMBIGUOUS", `${first.raw} must match exactly one entity for diameter`, at.line, at.column, { candidates: sel.slice(0, 8).map(compactEntity) });
          const e = sel[0]!;
          const r = await this.session.query<{ diameterMm: number }>("measureDiameter", { referenceId: e.persistentId });
          return r.diameterMm;
        }
        if (isFeatureRef(first)) {
          if (first.type === "Hole" || first.type === "HolePattern") return first.params["diameterMm"] ?? 0;
          const r = await this.session.query<{ diameterMm: number }>("measureDiameter", { featureId: first.featureId });
          return r.diameterMm;
        }
        if (isShape(first)) {
          const r = await this.session.query<{ diameterMm: number }>("measureDiameter", { featureId: first.tip });
          return r.diameterMm;
        }
        throw new KmlRuntimeError("KML_METRIC", "diameter needs a shape, feature or selector", at.line, at.column);
      }
      case "hole_count":
      case "holes_count": {
        const shape = isShape(first) ? first : undefined;
        const id = shape ? shape.tip : this.featureIdOf(first, at);
        const snap = await this.session.snapshot();
        const owner = snap.features.find((f) => f.featureId === id);
        let count = 0;
        const want = typeof args[1] === "number" ? args[1] : undefined;
        for (const f of snap.features) {
          if (f.type !== "Hole" && f.type !== "HolePattern") continue;
          if (owner?.bodyId && f.bodyId !== owner.bodyId) continue;
          if (want !== undefined && Math.abs((f.paramsMm[0] ?? 0) - want) > 1e-6) continue;
          count += f.type === "HolePattern" ? Math.max(1, Math.round(f.paramsMm[2] ?? 1)) : 1;
        }
        return count;
      }
      case "symmetry": {
        if (!isShape(first)) throw new KmlRuntimeError("KML_METRIC", "symmetry needs a shape", at.line, at.column);
        const axis = args[1];
        if (!isAxis(axis)) throw new KmlRuntimeError("KML_METRIC", "symmetry needs axis.x|y|z", at.line, at.column);
        return this.symmetry(first, axis);
      }
      case "count": {
        if (!isSelector(first)) throw new KmlRuntimeError("KML_METRIC", "count needs a selector", at.line, at.column);
        const sel = await resolveSelector({ session: this.session, featureId: this.currentTip(), snapshot: () => this.session.snapshot() }, first);
        return sel.length;
      }
      case "near": {
        const a = num(args[0], "near a", at);
        const b = num(args[1], "near b", at);
        const tol = typeof args[2] === "number" ? args[2] : 0.01;
        return Math.abs(a - b) <= tol;
      }
      case "greater":
        return num(args[0], "greater a", at) > num(args[1], "greater b", at);
      case "less":
        return num(args[0], "less a", at) < num(args[1], "less b", at);
      default:
        throw new KmlRuntimeError("KML_METRIC", `unknown metric ${name}`, at.line, at.column);
    }
  }

  private currentTip(): string {
    for (const v of this.scope.values.values()) if (isShape(v)) return v.tip;
    const first = Object.values(this.symbols)[0];
    return first?.featureId ?? "";
  }

  private featureIdOf(v: Value | undefined, at: Expr): string {
    if (isShape(v)) return v.tip;
    if (isFeatureRef(v)) return v.featureId;
    if (typeof v === "string" && v.length > 0) return v;
    throw new KmlRuntimeError("KML_METRIC", "expected a shape or feature", at.line, at.column);
  }

  private async refId(v: Value | undefined, at: Expr): Promise<string> {
    if (isSelector(v)) {
      const sel = await resolveSelector({ session: this.session, featureId: this.currentTip(), snapshot: () => this.session.snapshot() }, v);
      if (sel.length !== 1) throw new KmlRuntimeError("KML_SELECTOR_AMBIGUOUS", `${v.raw} must match one entity`, at.line, at.column);
      return sel[0]!.persistentId;
    }
    return this.featureIdOf(v, at);
  }

  private async symmetry(shape: ShapeValue, axis: AxisValue): Promise<boolean> {
    const mesh = await this.session.mesh(shape.tip, 1);
    const n = mesh.positions.length / 3;
    if (n === 0) return false;
    const index = axis.vector[0] !== 0 ? 0 : axis.vector[1] !== 0 ? 1 : 2;
    // Symmetry is evaluated about the shape's own bounding-box centre plane,
    // not the world origin: a part spanning 0..80 is symmetric about X=40.
    const min = [Infinity, Infinity, Infinity];
    const max = [-Infinity, -Infinity, -Infinity];
    for (let i = 0; i < n; i++) {
      for (let k = 0; k < 3; k++) {
        const v = mesh.positions[i * 3 + k]!;
        min[k] = Math.min(min[k]!, v);
        max[k] = Math.max(max[k]!, v);
      }
    }
    const center = [(min[0]! + max[0]!) / 2, (min[1]! + max[1]!) / 2, (min[2]! + max[2]!) / 2];
    // Bounded mesh symmetry check, not a proof over analytic surfaces.
    const step = Math.max(1, Math.floor(n / 2000));
    const cell = 0.75;
    const key = (x: number, y: number, z: number): string => `${Math.round(x / cell)},${Math.round(y / cell)},${Math.round(z / cell)}`;
    const set = new Set<string>();
    for (let i = 0; i < n; i++) set.add(key(mesh.positions[i * 3]!, mesh.positions[i * 3 + 1]!, mesh.positions[i * 3 + 2]!));
    let misses = 0;
    let checked = 0;
    for (let i = 0; i < n; i += step) {
      const p = [mesh.positions[i * 3]!, mesh.positions[i * 3 + 1]!, mesh.positions[i * 3 + 2]!];
      p[index] = 2 * center[index]! - p[index]!;
      checked++;
      let hit = false;
      for (let dx = -1; dx <= 1 && !hit; dx++) {
        for (let dy = -1; dy <= 1 && !hit; dy++) {
          for (let dz = -1; dz <= 1 && !hit; dz++) {
            if (set.has(key(p[0]! + dx * cell, p[1]! + dy * cell, p[2]! + dz * cell))) hit = true;
          }
        }
      }
      if (!hit) misses++;
    }
    return checked > 0 && misses / checked <= 0.03;
  }

  /** Hide a body consumed by a boolean/pattern/move. Instance features are
   * NonBody in the core body store, so follow their source dependency. */
  private async hideConsumed(featureId: string): Promise<void> {
    const snap = await this.session.snapshot();
    try {
      await this.session.command(COMMAND.SetFeatureVisibility, { featureId, visible: false });
      if (!this.hiddenFeatures.includes(featureId)) this.hiddenFeatures.push(featureId);
    } catch {
      /* hide is best-effort; the geometry remains authoritative */
    }
    let current = snap.features.find((f) => f.featureId === featureId);
    const seen = new Set<string>();
    for (let depth = 0; current && depth < 8; depth++) {
      if (current.bodyId) {
        try {
          await this.session.command(COMMAND.SetBodyVisibility, { bodyId: current.bodyId, visible: false });
        } catch {
          /* a body that cannot be hidden must not break the model */
        }
        return;
      }
      const dep = current.dependsOn[0];
      if (!dep || seen.has(dep)) return;
      seen.add(dep);
      current = snap.features.find((f) => f.featureId === dep);
    }
  }

  private async tipOfBody(featureId: string): Promise<string> {
    const snap = await this.session.snapshot();
    const f = snap.features.find((x) => x.featureId === featureId);
    if (!f?.bodyId) return featureId;
    const tip = snap.features.find((x) => x.bodyId === f.bodyId && x.bodyTip);
    return tip?.featureId ?? featureId;
  }

  private ensureIdAvailable(id: string, at: Expr): void {
    if (this.existing.has(id) && !this.isIncremental) {
      throw new KmlRuntimeError("KML_ID_CONFLICT", `feature ${id} already exists; use --incremental`, at.line, at.column);
    }
  }

  private ensureOwned(id: string, at: Expr): void {
    if (this.existing.has(id)) throw new KmlRuntimeError("KML_ID_CONFLICT", `feature ${id} already exists`, at.line, at.column);
  }

  private safePath(raw: string, line: number, column: number): string {
    const baseDir = this.opts.outDir ?? (this.opts.scriptPath ? resolve(this.opts.scriptPath, "..") : process.cwd());
    try {
      return resolveWorkspacePath(baseDir, raw, this.opts.allowOutside);
    } catch (error) {
      if (!(error instanceof WorkspacePathError)) throw error;
      const message = error.code === "PATH_OUTSIDE_WORKSPACE"
        ? `output path escapes the working directory: ${raw}`
        : error.message;
      throw new KmlRuntimeError("KML_PATH", message, line, column, { code: error.code });
    }
  }

  private defaultArtifactPath(name: string): string {
    const baseDir = this.opts.outDir ?? (this.opts.scriptPath ? resolve(this.opts.scriptPath, "..") : process.cwd());
    return resolve(baseDir, name);
  }

  private messageOf(error: unknown): string {
    if (error instanceof Error) return error.message;
    return String(error);
  }
}

const SHAPE_CONSTRUCTORS = new Set(["box", "cylinder", "sphere", "polygon", "profile", "polyline"]);
const SHAPE_OPERATIONS = new Set([
  "extrude", "revolve", "union", "subtract", "intersect", "fillet", "chamfer", "shell",
  "hole", "holes", "mirror", "linear", "circular", "translate", "rotate", "place", "offset",
  "surface_extrude", "surface_revolve", "surface_loft", "surface_sweep", "surface_offset",
  "surface_thicken", "surface_sew", "surface_trim", "surface_extend", "thread",
]);
const ASSERT_FUNCTIONS = new Set([
  "valid", "volume", "area", "mass", "bbox", "width", "height", "depth", "dx", "dy", "dz",
  "thickness", "wall_thickness", "distance", "clearance", "no_interference", "noInterference",
  "diameter", "hole_count", "holes_count", "symmetry", "count", "near", "greater", "less",
]);
const GENERATORS = new Set([
  "gear", "dovetail", "snap_fit", "snap_hook", "hinge", "bearing_seat", "threaded_hole", "threaded_rod",
  "threaded_nut",
]);

const SCALAR_FUNCTIONS: Record<string, (args: Value[], at: Expr) => Value> = {
  min: (args) => Math.min(...args.map((a) => num(a, "min", { line: 1, column: 1 } as Expr))),
  max: (args) => Math.max(...args.map((a) => num(a, "max", { line: 1, column: 1 } as Expr))),
  abs: (args) => Math.abs(num(args[0], "abs", { line: 1, column: 1 } as Expr)),
  round: (args) => Math.round(num(args[0], "round", { line: 1, column: 1 } as Expr)),
  floor: (args) => Math.floor(num(args[0], "floor", { line: 1, column: 1 } as Expr)),
  ceil: (args) => Math.ceil(num(args[0], "ceil", { line: 1, column: 1 } as Expr)),
  sqrt: (args) => Math.sqrt(num(args[0], "sqrt", { line: 1, column: 1 } as Expr)),
  sin: (args) => Math.sin((num(args[0], "sin", { line: 1, column: 1 } as Expr) * Math.PI) / 180),
  cos: (args) => Math.cos((num(args[0], "cos", { line: 1, column: 1 } as Expr) * Math.PI) / 180),
  tan: (args) => Math.tan((num(args[0], "tan", { line: 1, column: 1 } as Expr) * Math.PI) / 180),
  rad: (args) => (num(args[0], "rad", { line: 1, column: 1 } as Expr) * Math.PI) / 180,
  deg: (args) => (num(args[0], "deg", { line: 1, column: 1 } as Expr) * 180) / Math.PI,
  pow: (args) => Math.pow(num(args[0], "pow", { line: 1, column: 1 } as Expr), num(args[1], "pow", { line: 1, column: 1 } as Expr)),
  str: (args) => String(args[0] ?? ""),
  len: (args) => (Array.isArray(args[0]) ? args[0].length : typeof args[0] === "string" ? args[0].length : 0),
};

/** KML equality is a measurement comparison, not IEEE bit equality.
 * 1e-9 relative (0.001 um on a metre) absorbs kernel round-off while still
 * failing a real dimensional error. Use near(a,b,tol) for explicit limits. */
function numericTolerance(a: number, b: number): number {
  return Math.max(1e-9, 1e-9 * Math.max(Math.abs(a), Math.abs(b)));
}

function isParallelArray(a: readonly number[] | undefined, b: readonly number[], tol = 1e-3): boolean {
  if (!a) return false;
  const ma = Math.hypot(a[0] ?? 0, a[1] ?? 0, a[2] ?? 0);
  const mb = Math.hypot(b[0] ?? 0, b[1] ?? 0, b[2] ?? 0);
  if (ma === 0 || mb === 0) return false;
  return Math.abs((a[0]! * b[0]! + a[1]! * b[1]! + a[2]! * b[2]!) / (ma * mb)) >= 1 - tol;
}

function num(v: Value | undefined, what: string, at: { line: number; column: number }): number {
  if (typeof v !== "number" || !Number.isFinite(v)) throw new KmlRuntimeError("KML_TYPE", `${what} must be a finite number`, at.line, at.column);
  return v;
}

function truthy(v: Value): boolean {
  if (typeof v === "boolean") return v;
  if (typeof v === "number") return Number.isFinite(v) && v !== 0;
  if (typeof v === "string") return v.length > 0;
  if (v === null) return false;
  if (Array.isArray(v)) return v.length > 0;
  return true;
}

function isShape(v: unknown): v is ShapeValue {
  return Boolean(v && typeof v === "object" && (v as { kind?: string }).kind === "shape");
}
function isFeatureRef(v: unknown): v is FeatureRef {
  return Boolean(v && typeof v === "object" && (v as { kind?: string }).kind === "feature");
}
function isSelector(v: unknown): v is Selector {
  return Boolean(v && typeof v === "object" && (v as { kind?: string }).kind === "selector");
}
function isAxis(v: unknown): v is AxisValue {
  return Boolean(v && typeof v === "object" && (v as { kind?: string }).kind === "axis");
}

function appendSelector(sel: Selector, terms: (string | { name: string; args: unknown[]; kwargs: Record<string, unknown> })[]): Selector {
  return { ...sel, terms: [...sel.terms, ...terms], raw: `${sel.raw}.${terms.map((t) => (typeof t === "string" ? t : t.name)).join(".")}` };
}

function selectorArg(kwargs: Record<string, Value>, at: Expr): Selector {
  const candidates = [kwargs["edges"], kwargs["selector"], kwargs["$1"], kwargs["$0"]];
  for (const c of candidates) if (isSelector(c)) return c;
  throw new KmlRuntimeError("KML_SELECTOR", "operation needs a selector such as edges.vertical", at.line, at.column);
}

function selectorFromUnknown(v: Value | undefined, at: Expr): Selector | undefined {
  if (v === undefined) return undefined;
  if (isSelector(v)) return v;
  throw new KmlRuntimeError("KML_SELECTOR", "expected a selector", at.line, at.column);
}

function lookup(scope: Scope, name: string): Value | undefined {
  for (let s: Scope | undefined = scope; s; s = s.parent) {
    if (s.values.has(name)) return s.values.get(name);
  }
  return undefined;
}

function memberChain(expr: Expr): string[] | null {
  if (expr.kind === "ident") return [expr.name];
  if (expr.kind === "member") {
    const base = memberChain(expr.object);
    return base ? [...base, expr.property] : null;
  }
  return null;
}

function findReturn(body: Statement[]): Extract<Statement, { kind: "return" }> | undefined {
  for (const s of body) if ((s as { kind: string }).kind === "return") return s as never;
  return undefined;
}

/** Straight tooth segments between the nominal root, pitch and tip radii. */
function gearOutline(moduleMm: number, teeth: number, pressureAngleDeg: number, at: Expr): [number, number][] {
  const pitch = (moduleMm * teeth) / 2;
  const tip = pitch + moduleMm;
  const root = pitch - 1.25 * moduleMm;
  const pressureAngle = (pressureAngleDeg * Math.PI) / 180;
  const base = pitch * Math.cos(pressureAngle);
  const step = (2 * Math.PI) / teeth;
  const pitchHalfAngle = step / 4;
  const involute = (angle: number) => Math.tan(angle) - angle;
  const baseHalfAngle = pitchHalfAngle + involute(pressureAngle);
  // The portion below the base circle continues at the base circle's angle.
  const halfAngleAt = (radius: number) => baseHalfAngle - involute(Math.acos(base / Math.max(radius, base)));
  const tipHalfAngle = halfAngleAt(tip);
  const rootHalfAngle = halfAngleAt(root);
  if (!(tipHalfAngle > 0 && rootHalfAngle < step / 2)) {
    throw new KmlRuntimeError("KML_GEAR", "this pressure angle and tooth count need a positive tip width and a gap at the root", at.line, at.column);
  }
  const points: [number, number][] = [];
  for (let i = 0; i < teeth; i++) {
    const c = i * step;
    const pairs: [number, number][] = [
      [c - rootHalfAngle, root],
      [c - pitchHalfAngle, pitch],
      [c - tipHalfAngle, tip],
      [c + tipHalfAngle, tip],
      [c + pitchHalfAngle, pitch],
      [c + rootHalfAngle, root],
    ];
    for (const [a, radius] of pairs) points.push([radius * Math.cos(a), radius * Math.sin(a)]);
  }
  return points;
}

function normalizeFormat(ext: string): string {
  if (ext === "stp") return "step";
  if (ext === "gltf" || ext === "glb") return ext;
  return ext;
}

type PlaneFrame = {
  origin: [number, number, number];
  xAxis: [number, number, number];
  yAxis: [number, number, number];
  normal: [number, number, number];
};

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function planarPlaneFrame(plane: string, offset: number): PlaneFrame {
  if (plane === "XZ") return {
    origin: [0, -offset, 0], xAxis: [1, 0, 0], yAxis: [0, 0, 1], normal: [0, -1, 0],
  };
  if (plane === "YZ") return {
    origin: [offset, 0, 0], xAxis: [0, 1, 0], yAxis: [0, 0, 1], normal: [1, 0, 0],
  };
  return {
    origin: [0, 0, offset], xAxis: [1, 0, 0], yAxis: [0, 1, 0], normal: [0, 0, 1],
  };
}

function samePlaneFrame(actual: unknown, expected: PlaneFrame, originKey = "origin"): boolean {
  const frame = asRecord(actual);
  const sameVector = (value: unknown, target: number[]) => Array.isArray(value) && value.length === 3 &&
    target.every((n, i) => typeof value[i] === "number" && Number.isFinite(value[i]) && Math.abs(value[i] - n) <= 1e-9);
  return Boolean(frame && sameVector(frame[originKey], expected.origin) &&
    sameVector(frame["xAxis"], expected.xAxis) && sameVector(frame["yAxis"], expected.yAxis) &&
    sameVector(frame["normal"], expected.normal));
}

function offsetDatumMatches(datum: Record<string, unknown> | undefined, plane: string, offset: number, expected: PlaneFrame): boolean {
  const definition = asRecord(datum?.["definition"]);
  const base = asRecord(definition?.["base"]);
  const actualOffset = definition?.["offsetMm"];
  return definition?.["type"] === "offset" && base?.["type"] === "principal" &&
    base["planeKind"] === plane && typeof actualOffset === "number" &&
    Math.abs(actualOffset - offset) <= 1e-9 && samePlaneFrame(datum?.["resolved"], expected, "originMm");
}

function signatureOf(call: Extract<Expr, { kind: "call" }>): string {
  return createHash("sha256").update(JSON.stringify(signatureAst(call))).digest("hex").slice(0, 16);
}

/** Structural signature: numeric scalar parameters are excluded so an
 * incremental edit can lower to SetFeatureParameter without rebuilding. */
function signatureAst(call: Extract<Expr, { kind: "call" }>): unknown {
  const updatable = new Set([
    "r", "radius", "d", "diameter", "t", "thickness", "wall", "depth", "count", "n", "spacing", "s", "angle", "a",
    "distance",
  ]);
  const exprSig = (e: Expr, preserveNumbers = false): unknown => {
    if (e.kind === "number") return preserveNumbers ? e.value : "#";
    if (e.kind === "member" || e.kind === "ident") return memberChain(e)?.join(".") ?? e.kind;
    if (e.kind === "call") return { c: e.callee, a: e.args.map((x) => exprSig(x, true)), k: e.kwargs.map((k) => [k.name, updatable.has(k.name) ? "#" : exprSig(k.value, true)]) };
    if (e.kind === "array") return e.items.map((x) => exprSig(x, preserveNumbers));
    if (e.kind === "object") return e.entries.map((x) => [x.key, exprSig(x.value, preserveNumbers)]);
    if (e.kind === "binary") return [e.op, exprSig(e.left, preserveNumbers), exprSig(e.right, preserveNumbers)];
    if (e.kind === "unary") {
      const u = e as Extract<Expr, { kind: "unary" }>;
      return [u.op, exprSig(u.operand, preserveNumbers)];
    }
    if (e.kind === "string") return e.value;
    if (e.kind === "bool") return e.value;
    if (e.kind === "pipe") return [exprSig(e.input, preserveNumbers), exprSig(e.op, preserveNumbers)];
    if (e.kind === "index") return [exprSig(e.object, preserveNumbers), exprSig(e.index, preserveNumbers)];
    return (e as unknown as { kind: string }).kind;
  };
  return {
    c: call.callee,
    // Positional arguments (hole positions, pattern spacing, placements) are
    // structural: changing them must rebuild, not silently skip the feature.
    a: call.args.map((a) => exprSig(a, true)),
    k: call.kwargs.map((k) => [k.name, updatable.has(k.name) ? "#" : exprSig(k.value, true)]),
    l: call.label ?? null,
  };
}

function sourceExprText(expr: Expr): string {
  switch (expr.kind) {
    case "number": return `${expr.raw}${expr.unit ? expr.unit : ""}`;
    case "string": return JSON.stringify(expr.value);
    case "bool": return String(expr.value);
    case "ident": return expr.name;
    case "member": return `${sourceExprText(expr.object)}.${expr.property}`;
    case "index": return `${sourceExprText(expr.object)}[${sourceExprText(expr.index)}]`;
    case "array": return `[${expr.items.map(sourceExprText).join(",")}]`;
    case "object": return `{${expr.entries.map((e) => `${e.key}:${sourceExprText(e.value)}`).join(",")}}`;
    case "call": return `${expr.callee}(${[...expr.args.map(sourceExprText), ...expr.kwargs.map((k) => `${k.name}=${sourceExprText(k.value)}`)].join(",")})`;
    case "pipe": return `${sourceExprText(expr.input)} |> ${sourceExprText(expr.op)}`;
    case "binary": return `${sourceExprText(expr.left)} ${expr.op} ${sourceExprText(expr.right)}`;
    case "unary": return `${expr.op}${sourceExprText(expr.operand)}`;
    default: return "?";
  }
}

function compactValue(v: unknown): unknown {
  if (typeof v === "number") return Math.round(v * 1e6) / 1e6;
  if (Array.isArray(v)) return v.length > 16 ? v.slice(0, 16) : v;
  if (isShape(v)) return { shape: v.symbol, tip: v.tip, features: v.features.length };
  if (isFeatureRef(v)) return { feature: v.featureId, type: v.type };
  if (isSelector(v)) return { selector: v.raw };
  if (isAxis(v)) return v.name;
  if (v && typeof v === "object") return String(v);
  return v;
}

function plainValue(v: Value): unknown {
  if (isShape(v)) return { kind: "shape", symbol: v.symbol, tip: v.tip, features: v.features };
  if (isFeatureRef(v)) return { kind: "feature", id: v.featureId, type: v.type, params: v.params };
  if (isSelector(v)) return { kind: "selector", raw: v.raw };
  if (isAxis(v)) return { kind: "axis", name: v.name, vector: v.vector };
  if (Array.isArray(v)) return v.map((x) => plainValue(x));
  if (v && typeof v === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, val] of Object.entries(v)) out[k] = plainValue(val as Value);
    return out;
  }
  return v;
}

export { plainValue, compactValue, sourceExprText };
