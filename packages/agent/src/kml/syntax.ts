// KML 1 — Kreoda Modeling Language: lexer, parser and AST.
// Original declarative language for LLM-generated parametric CAD. The
// compiler lowers KML to typed Kreoda core commands; KML never owns geometry.

export class KmlDiagnostic extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly line: number,
    readonly column: number,
  ) {
    super(`${code} at ${line}:${column}: ${message}`);
    this.name = "KmlDiagnostic";
  }
}

export interface Positioned {
  line: number;
  column: number;
}

export type Unit = "mm" | "cm" | "m" | "in" | "deg" | "rad";

export type Expr =
  | ({ kind: "number"; value: number; raw: string; unit?: Unit } & Positioned)
  | ({ kind: "string"; value: string } & Positioned)
  | ({ kind: "bool"; value: boolean } & Positioned)
  | ({ kind: "ident"; name: string } & Positioned)
  | ({ kind: "array"; items: Expr[] } & Positioned)
  | ({ kind: "object"; entries: { key: string; value: Expr }[] } & Positioned)
  | ({ kind: "member"; object: Expr; property: string } & Positioned)
  | ({ kind: "index"; object: Expr; index: Expr } & Positioned)
  | ({ kind: "unary"; op: "-" | "+" | "not"; operand: Expr } & Positioned)
  | ({ kind: "binary"; op: BinaryOp; left: Expr; right: Expr } & Positioned)
  | ({ kind: "call"; callee: string; args: Expr[]; kwargs: { name: string; value: Expr }[]; label?: string } & Positioned)
  | ({ kind: "pipe"; input: Expr; op: Expr } & Positioned);

export type BinaryOp = "+" | "-" | "*" | "/" | "%" | "==" | "!=" | "<" | "<=" | ">" | ">=" | "and" | "or";

export type Statement =
  | ({ kind: "header"; version: number } & Positioned)
  | ({ kind: "units"; units: "mm" | "cm" | "m" | "in" } & Positioned)
  | ({ kind: "assign"; name: string; value: Expr } & Positioned)
  | ({ kind: "set"; path: string[]; value: Expr } & Positioned)
  | ({ kind: "assert"; condition: Expr; message?: string } & Positioned)
  | ({ kind: "export"; value: Expr; path: string; options: Record<string, Expr> } & Positioned)
  | ({ kind: "render"; value: Expr; options: Record<string, Expr> } & Positioned)
  | ({ kind: "print"; value: Expr } & Positioned)
  | ({ kind: "return"; value: Expr } & Positioned)
  | ({ kind: "fn"; name: string; params: { name: string; default?: Expr }[]; body: Statement[] } & Positioned)
  | ({ kind: "for"; variable: string; from: Expr; to: Expr; body: Statement[] } & Positioned)
  | ({ kind: "if"; condition: Expr; then: Statement[]; otherwise?: Statement[] } & Positioned);

export interface KmlProgram {
  statements: Statement[];
  source: string;
}

interface Token extends Positioned {
  type: string;
  value?: string | number;
}

const KEYWORDS = new Set([
  "kml", "units", "assert", "export", "render", "print", "set", "fn", "return",
  "for", "in", "if", "else", "true", "false", "and", "or", "not",
]);

const UNITS = new Set(["mm", "cm", "m", "in", "deg", "rad"]);

export class Lexer {
  private i = 0;
  private line = 1;
  private column = 1;
  private tokens: Token[] = [];

  constructor(private readonly source: string) {}

  lex(): Token[] {
    while (this.i < this.source.length) {
      const c = this.source[this.i]!;
      if (c === "\n") {
        this.tokens.push({ type: "newline", line: this.line, column: this.column });
        this.advance();
        continue;
      }
      if (c === "\r") {
        this.advance();
        continue;
      }
      if (c === " " || c === "\t") {
        this.advance();
        continue;
      }
      if (c === "#" || (c === "/" && this.source[this.i + 1] === "/")) {
        while (this.i < this.source.length && this.source[this.i] !== "\n") this.advance();
        continue;
      }
      if (c === '"' || c === "'") {
        this.tokens.push(this.string(c));
        continue;
      }
      if (c >= "0" && c <= "9") {
        this.tokens.push(this.number());
        continue;
      }
      if (/[A-Za-z_]/.test(c)) {
        this.tokens.push(this.ident());
        continue;
      }
      const start = this.pos();
      const two = this.source.slice(this.i, this.i + 2);
      if (two === "|>" || two === ">=" || two === "<=" || two === "==" || two === "!=" || two === "..") {
        this.tokens.push({ type: two, ...start });
        this.advance(2);
        continue;
      }
      if ("=+-*/%()[]{},.:@<>;".includes(c)) {
        this.tokens.push({ type: c, ...start });
        this.advance();
        continue;
      }
      throw new KmlDiagnostic("KML_LEX", `unexpected character ${JSON.stringify(c)}`, this.line, this.column);
    }
    this.tokens.push({ type: "eof", line: this.line, column: this.column });
    return this.tokens;
  }

  private string(quote: string): Token {
    const start = this.pos();
    this.advance();
    let out = "";
    while (this.i < this.source.length) {
      const c = this.source[this.i]!;
      if (c === quote) {
        this.advance();
        return { type: "string", value: out, ...start };
      }
      if (c === "\\") {
        this.advance();
        const esc = this.source[this.i];
        if (esc === undefined) break;
        const map: Record<string, string> = { n: "\n", t: "\t", r: "\r", "\\": "\\", '"': '"', "'": "'" };
        out += map[esc] ?? esc;
        this.advance();
        continue;
      }
      if (c === "\n") throw new KmlDiagnostic("KML_LEX", "unterminated string", start.line, start.column);
      out += c;
      this.advance();
    }
    throw new KmlDiagnostic("KML_LEX", "unterminated string", start.line, start.column);
  }

  private number(): Token {
    const start = this.pos();
    let raw = "";
    while (this.i < this.source.length && /[0-9]/.test(this.source[this.i]!)) {
      raw += this.source[this.i];
      this.advance();
    }
    if (this.source[this.i] === "." && this.source[this.i + 1] !== ".") {
      raw += ".";
      this.advance();
      while (this.i < this.source.length && /[0-9]/.test(this.source[this.i]!)) {
        raw += this.source[this.i];
        this.advance();
      }
    }
    if (/^[eE]$/.test(this.source[this.i] ?? "")) {
      raw += this.source[this.i];
      this.advance();
      if (this.source[this.i] === "+" || this.source[this.i] === "-") {
        raw += this.source[this.i];
        this.advance();
      }
      if (!/[0-9]/.test(this.source[this.i] ?? "")) {
        throw new KmlDiagnostic("KML_LEX", "incomplete exponent", start.line, start.column);
      }
      while (/[0-9]/.test(this.source[this.i] ?? "")) {
        raw += this.source[this.i];
        this.advance();
      }
    }
    const value = Number(raw);
    if (!Number.isFinite(value)) {
      throw new KmlDiagnostic("KML_LEX", "numeric literal is not finite", start.line, start.column);
    }
    let unit: string | undefined;
    if (/[A-Za-z]/.test(this.source[this.i] ?? "")) {
      unit = "";
      while (this.i < this.source.length && /[A-Za-z]/.test(this.source[this.i]!)) {
        unit += this.source[this.i];
        this.advance();
      }
      if (!UNITS.has(unit)) {
        throw new KmlDiagnostic("KML_UNIT", `unknown unit ${JSON.stringify(unit)}`, this.line, this.column);
      }
    }
    return { type: "number", value, ...(unit ? { unit } : {}), ...start } as Token;
  }

  private ident(): Token {
    const start = this.pos();
    let name = "";
    while (this.i < this.source.length && /[A-Za-z0-9_]/.test(this.source[this.i]!)) {
      name += this.source[this.i];
      this.advance();
    }
    return { type: KEYWORDS.has(name) ? name : "ident", value: name, ...start };
  }

  private pos(): Positioned {
    return { line: this.line, column: this.column };
  }

  private advance(n = 1): void {
    for (let k = 0; k < n; k++) {
      if (this.source[this.i] === "\n") {
        this.line++;
        this.column = 1;
      } else {
        this.column++;
      }
      this.i++;
    }
  }
}

export class Parser {
  private i = 0;
  constructor(
    private readonly tokens: Token[],
    private readonly source: string,
  ) {}

  parseProgram(): KmlProgram {
    const statements: Statement[] = [];
    this.skipSeparators();
    while (!this.at("eof")) {
      statements.push(this.statement());
      this.skipSeparators();
    }
    return { statements, source: this.source };
  }

  private statement(): Statement {
    const t = this.peek();
    if (t.type === "kml") {
      this.take();
      const v = this.take("number");
      return { kind: "header", version: Number(v.value), line: t.line, column: t.column };
    }
    if (t.type === "units") {
      this.take();
      this.take("(");
      const u = this.take("ident");
      this.take(")");
      if (!["mm", "cm", "m", "in"].includes(String(u.value))) {
        throw new KmlDiagnostic("KML_UNITS", `unsupported document unit ${u.value}`, u.line, u.column);
      }
      return { kind: "units", units: u.value as "mm" | "cm" | "m" | "in", line: t.line, column: t.column };
    }
    if (t.type === "assert") {
      this.take();
      const condition = this.expression();
      let message: string | undefined;
      if (this.at(",")) {
        this.take();
        const m = this.take("string");
        message = String(m.value);
      }
      return { kind: "assert", condition, ...(message ? { message } : {}), line: t.line, column: t.column };
    }
    if (t.type === "return") {
      this.take();
      return { kind: "return", value: this.expression(), line: t.line, column: t.column };
    }
    if (t.type === "export" || t.type === "render" || t.type === "print") {
      this.take();
      this.take("(");
      const value = this.expression();
      let path = "";
      const options: Record<string, Expr> = {};
      while (this.at(",")) {
        this.take();
        if (this.at("string") && t.type === "export" && !path) {
          path = String(this.take("string").value);
          continue;
        }
        const key = this.take("ident");
        this.take("=");
        options[String(key.value)] = this.expression();
      }
      this.take(")");
      if (t.type === "export") {
        if (!path) throw new KmlDiagnostic("KML_EXPORT", "export requires a file path string", t.line, t.column);
        return { kind: "export", value, path, options, line: t.line, column: t.column };
      }
      if (t.type === "render") return { kind: "render", value, options, line: t.line, column: t.column };
      return { kind: "print", value, line: t.line, column: t.column };
    }
    if (t.type === "set") {
      this.take();
      const path: string[] = [];
      const first = this.take("ident");
      path.push(String(first.value));
      while (this.at(".")) {
        this.take();
        path.push(String(this.take("ident").value));
      }
      this.take("=");
      const value = this.expression();
      if (path.length !== 2) {
        throw new KmlDiagnostic("KML_SET", "set requires object.parameter = value", t.line, t.column);
      }
      return { kind: "set", path, value, line: t.line, column: t.column };
    }
    if (t.type === "fn") {
      this.take();
      const name = String(this.take("ident").value);
      this.take("(");
      const params: { name: string; default?: Expr }[] = [];
      while (!this.at(")")) {
        const p = String(this.take("ident").value);
        let def: Expr | undefined;
        if (this.at("=")) {
          this.take();
          def = this.expression();
        }
        params.push({ name: p, ...(def ? { default: def } : {}) });
        if (!this.at(",")) break;
        this.take();
      }
      this.take(")");
      const body = this.block();
      return { kind: "fn", name, params, body, line: t.line, column: t.column };
    }
    if (t.type === "for") {
      this.take();
      const variable = String(this.take("ident").value);
      this.take("in");
      const from = this.expression();
      this.take("..");
      const to = this.expression();
      const body = this.block();
      return { kind: "for", variable, from, to, body, line: t.line, column: t.column };
    }
    if (t.type === "if") {
      this.take();
      const condition = this.expression();
      const then = this.block();
      let otherwise: Statement[] | undefined;
      if (this.at("else")) {
        this.take();
        otherwise = this.block();
      }
      return { kind: "if", condition, then, ...(otherwise ? { otherwise } : {}), line: t.line, column: t.column };
    }
    if (t.type === "ident" && this.tokens[this.i + 1]?.type === "=") {
      const name = String(this.take().value);
      this.take("=");
      this.skipNewlines();
      const value = this.expression();
      return { kind: "assign", name, value, line: t.line, column: t.column };
    }
    if (t.type === "ident" && this.tokens[this.i + 1]?.type === "(") {
      // Allow bare calls as statements (render shortcuts, assertions).
      const expr = this.expression();
      return { kind: "print", value: expr, line: t.line, column: t.column };
    }
    throw new KmlDiagnostic("KML_PARSE", `unexpected token ${t.type}${t.value !== undefined ? ` ${JSON.stringify(t.value)}` : ""}`, t.line, t.column);
  }

  private block(): Statement[] {
    this.take("{");
    const out: Statement[] = [];
    this.skipSeparators();
    while (!this.at("}")) {
      out.push(this.statement());
      this.skipSeparators();
    }
    this.take("}");
    return out;
  }

  private expression(minPrec = 0): Expr {
    let left = this.unary();
    for (;;) {
      // A pipeline may continue on the next line: "body = box(...)\n |> fillet(...)".
      if (this.at("newline") && this.tokens[this.i + 1]?.type === "|>") this.skipNewlines();
      const t = this.peek();
      if (t.type === "|>") {
        if (minPrec > 1) break;
        this.take();
        this.skipNewlines();
        const op = this.callAfterPipe(t);
        left = { kind: "pipe", input: left, op, line: t.line, column: t.column };
        continue;
      }
      const prec = PRECEDENCE[t.type];
      if (prec === undefined || prec < minPrec) break;
      this.take();
      this.skipNewlines();
      const right = this.expression(prec + 1);
      left = { kind: "binary", op: t.type as BinaryOp, left, right, line: t.line, column: t.column };
    }
    return left;
  }

  private unary(): Expr {
    const t = this.peek();
    if (t.type === "-" || t.type === "+" || t.type === "not") {
      this.take();
      return { kind: "unary", op: t.type as "-" | "+" | "not", operand: this.unary(), line: t.line, column: t.column };
    }
    let expr = this.postfix(this.primary());
    return expr;
  }

  private postfix(expr: Expr): Expr {
    for (;;) {
      const t = this.peek();
      if (t.type === ".") {
        this.take();
        const prop = this.take("ident");
        expr = { kind: "member", object: expr, property: String(prop.value), line: t.line, column: t.column };
        continue;
      }
      if (t.type === "[") {
        this.take();
        const index = this.expression();
        this.take("]");
        expr = { kind: "index", object: expr, index, line: t.line, column: t.column };
        continue;
      }
      if (t.type === "(" && expr.kind === "member") {
        // Selector call: faces.cylindrical(radius=3), faces.parallel_to(axis.z).
        const dotted = memberName(expr);
        if (!dotted) break;
        this.take();
        const args: Expr[] = [];
        const kwargs: { name: string; value: Expr }[] = [];
        this.skipNewlines();
        while (!this.at(")")) {
          if (this.at("ident") && this.tokens[this.i + 1]?.type === "=") {
            const key = String(this.take().value);
            this.take("=");
            kwargs.push({ name: key, value: this.expression() });
          } else {
            args.push(this.expression());
          }
          this.skipNewlines();
          if (!this.at(",")) break;
          this.take();
          this.skipNewlines();
        }
        this.take(")");
        expr = { kind: "call", callee: dotted, args, kwargs, line: t.line, column: t.column };
        continue;
      }
      break;
    }
    return expr;
  }

  private primary(): Expr {
    const t = this.take();
    if (t.type === "number") {
      const unit = (t as Token & { unit?: Unit }).unit;
      return { kind: "number", value: Number(t.value), raw: String(t.value), ...(unit ? { unit } : {}), line: t.line, column: t.column };
    }
    if (t.type === "string") return { kind: "string", value: String(t.value), line: t.line, column: t.column };
    if (t.type === "true" || t.type === "false") return { kind: "bool", value: t.type === "true", line: t.line, column: t.column };
    if (t.type === "ident") {
      if (this.at("(")) return this.callAfterPipe(t, String(t.value));
      return { kind: "ident", name: String(t.value), line: t.line, column: t.column };
    }
    if (t.type === "(") {
      const first = this.expression();
      if (this.at(",")) {
        // Tuple shorthand: (x,y) and (x,y,z) are compact point/vector literals.
        const items: Expr[] = [first];
        while (this.at(",")) {
          this.take();
          items.push(this.expression());
        }
        this.take(")");
        return { kind: "array", items, line: t.line, column: t.column };
      }
      this.take(")");
      return first;
    }
    if (t.type === "[") {
      const items: Expr[] = [];
      this.skipNewlines();
      while (!this.at("]")) {
        items.push(this.expression());
        this.skipNewlines();
        if (!this.at(",")) break;
        this.take();
        this.skipNewlines();
      }
      this.take("]");
      return { kind: "array", items, line: t.line, column: t.column };
    }
    if (t.type === "{") {
      const entries: { key: string; value: Expr }[] = [];
      this.skipNewlines();
      while (!this.at("}")) {
        const key = this.take();
        if (key.type !== "ident" && key.type !== "string") {
          throw new KmlDiagnostic("KML_PARSE", "object keys must be identifiers or strings", key.line, key.column);
        }
        this.take(":");
        entries.push({ key: String(key.value), value: this.expression() });
        this.skipNewlines();
        if (!this.at(",")) break;
        this.take();
        this.skipNewlines();
      }
      this.take("}");
      return { kind: "object", entries, line: t.line, column: t.column };
    }
    throw new KmlDiagnostic("KML_PARSE", `expected expression, got ${t.type}`, t.line, t.column);
  }

  private callAfterPipe(start: Token, knownName?: string): Expr {
    const name = knownName ?? String(this.take("ident").value);
    this.take("(");
    const args: Expr[] = [];
    const kwargs: { name: string; value: Expr }[] = [];
    this.skipNewlines();
    while (!this.at(")")) {
      if (this.at("ident") && this.tokens[this.i + 1]?.type === "=") {
        const key = String(this.take().value);
        this.take("=");
        kwargs.push({ name: key, value: this.expression() });
      } else {
        args.push(this.expression());
      }
      this.skipNewlines();
      if (!this.at(",")) break;
      this.take();
      this.skipNewlines();
    }
    this.take(")");
    let label: string | undefined;
    if (this.at("@")) {
      this.take();
      label = String(this.take("ident").value);
    }
    return { kind: "call", callee: name, args, kwargs, ...(label ? { label } : {}), line: start.line, column: start.column };
  }

  private skipSeparators(): void {
    while (this.at("newline") || this.at(";")) this.take();
  }

  private skipNewlines(): void {
    while (this.at("newline")) this.take();
  }

  private peek(): Token {
    return this.tokens[this.i] ?? this.tokens[this.tokens.length - 1]!;
  }

  private at(type: string): boolean {
    return this.peek().type === type;
  }

  private take(type?: string): Token {
    const t = this.tokens[this.i];
    if (!t) throw new Error("unexpected end of token stream");
    if (type && t.type !== type) {
      throw new KmlDiagnostic("KML_PARSE", `expected ${type}, got ${t.type}${t.value !== undefined ? ` ${JSON.stringify(t.value)}` : ""}`, t.line, t.column);
    }
    this.i++;
    return t;
  }
}

const PRECEDENCE: Record<string, number> = {
  or: 1,
  and: 2,
  "==": 3,
  "!=": 3,
  "<": 4,
  "<=": 4,
  ">": 4,
  ">=": 4,
  "+": 5,
  "-": 5,
  "*": 6,
  "/": 6,
  "%": 6,
};

function memberName(expr: Expr): string | null {
  if (expr.kind === "ident") return expr.name;
  if (expr.kind === "member") {
    const base = memberName(expr.object);
    return base ? `${base}.${expr.property}` : null;
  }
  return null;
}

export function parseKml(source: string): KmlProgram {
  if (source.length > 256 * 1024) throw new KmlDiagnostic("KML_LIMIT", "script exceeds 256 KiB", 1, 1);
  const tokens = new Lexer(source).lex();
  return new Parser(tokens, source).parseProgram();
}
