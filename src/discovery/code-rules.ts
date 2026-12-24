/**
 * The rules an app's code already states: "if (amount > paid) throw new ApiError(400, "Can't refund
 * more than was paid")", a schema's refine(), a form field's message. Read from the syntax tree, with
 * file and line, so the Test Designer works from what the code says instead of guessing. For a route:
 * its handler and what that calls. For a page: its component and what that imports.
 * Nothing is started or imported, and secrets in the text are taken out.
 */
import fs from "node:fs";
import path from "node:path";
import ts from "typescript";
import { aiRedactor, CODE_RULE_LIMITS as LIMITS, type CodeRule } from "@qa/shared";
import type { RouteInfo } from "../core/types.js";

const EXTENSIONS = ["", ".ts", ".tsx", ".js", ".jsx", "/index.ts", "/index.tsx", "/index.js", "/index.jsx"];
type Fn = ts.FunctionLikeDeclaration;
interface Binding { file: string; name: string }
interface Source { sf: ts.SourceFile; imports: Map<string, Binding>; /** export { a } from, module.exports.a = require() */ passes: Map<string, Binding>; /** export * from */ stars: string[] }
/** What a name stands for: a declaration, or a whole file (import * as x, a module as default) */
interface Target { file: string; node?: ts.Node }

/** Files of one repository, parsed once */
class Code {
  private files = new Map<string, Source | null>();
  constructor(readonly root: string) {}

  resolve(from: string, spec: string): string | undefined {
    // "@/x", "~/x" and "src/x" are how bundlers and tsconfig usually name the source folder
    const alias = /^(?:@|~|src)\/(.+)$/.exec(spec);
    if (!spec.startsWith(".") && !alias) return undefined;
    const bases = alias ? [path.join(this.root, "src", alias[1]), path.join(this.root, alias[1])] : [path.resolve(path.dirname(from), spec)];
    for (const b of bases) for (const base of [b, b.replace(/\.(m|c)?js$/, "")]) for (const e of EXTENSIONS) {
      const f = base + e;
      if (/\.[mc]?[jt]sx?$/.test(f) && fs.existsSync(f) && fs.statSync(f).isFile() && !path.relative(this.root, f).startsWith("..")) return f;
    }
    return undefined;
  }

  read(file: string): Source | null {
    const known = this.files.get(file);
    if (known !== undefined) return known;
    let out: Source | null = null;
    // A bundle or generated file is no place where people write rules
    if (fs.existsSync(file) && fs.statSync(file).size < 500_000) {
      const sf = ts.createSourceFile(file, fs.readFileSync(file, "utf8"), ts.ScriptTarget.ES2022, true, /x$/.test(file) ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
      const imports: Source["imports"] = new Map(), passes: Source["passes"] = new Map(), stars: string[] = [];
      const add = (local: string, spec: string, name: string) => { const f = this.resolve(file, spec); if (f) imports.set(local, { file: f, name }); };
      const visit = (n: ts.Node) => {
        // An index file that passes on what other files export
        if (ts.isExportDeclaration(n) && n.moduleSpecifier && ts.isStringLiteral(n.moduleSpecifier)) {
          const f = this.resolve(file, n.moduleSpecifier.text), e = n.exportClause;
          if (f && !e) stars.push(f);
          if (f && e && ts.isNamespaceExport(e)) passes.set(e.name.text, { file: f, name: "*" });
          if (f && e && ts.isNamedExports(e)) for (const el of e.elements) passes.set(el.name.text, { file: f, name: (el.propertyName ?? el.name).text });
        }
        if (ts.isBinaryExpression(n) && ts.isPropertyAccessExpression(n.left) && /^(?:module\.)?exports\.\w+$/.test(n.left.getText(sf))) {
          const spec = /^require\(\s*["'`]([^"'`]+)["'`]\s*\)$/.exec(n.right.getText(sf))?.[1], f = spec && this.resolve(file, spec);
          if (f) passes.set(n.left.name.text, { file: f, name: "default" });
        }
        if (ts.isImportDeclaration(n) && ts.isStringLiteral(n.moduleSpecifier)) {
          const spec = n.moduleSpecifier.text, c = n.importClause;
          if (c?.name) add(c.name.text, spec, "default");
          if (c?.namedBindings && ts.isNamespaceImport(c.namedBindings)) add(c.namedBindings.name.text, spec, "*");
          if (c?.namedBindings && ts.isNamedImports(c.namedBindings)) for (const el of c.namedBindings.elements) add(el.name.text, spec, (el.propertyName ?? el.name).text);
        }
        // const X = require("./x"), const { A } = require("./x"), const X = lazy(() => import("./x"))
        if (ts.isVariableDeclaration(n) && n.initializer) {
          const spec = /(?:\brequire|\bimport)\(\s*["'`]([^"'`]+)["'`]\s*\)/.exec(n.initializer.getText(sf).slice(0, 300))?.[1];
          if (spec && ts.isIdentifier(n.name)) add(n.name.text, spec, "default");
          if (spec && ts.isObjectBindingPattern(n.name)) for (const el of n.name.elements) if (ts.isIdentifier(el.name)) add(el.name.text, spec, el.propertyName?.getText(sf) ?? el.name.text);
        }
        ts.forEachChild(n, visit);
      };
      visit(sf);
      out = { sf, imports, passes, stars };
    }
    this.files.set(file, out);
    return out;
  }

  /** Follows a name through index files to where it is declared */
  find(file: string, name: string, depth = 0): Target | undefined {
    const src = depth < 6 ? this.read(file) : null;
    if (!src) return undefined;
    if (name === "*") return { file };
    const via = (b: Binding | undefined) => b && this.find(b.file, b.name, depth + 1);
    const passed = via(src.passes.get(name)) ?? via(src.imports.get(name));
    if (passed) return passed;
    const node = declared(src.sf, name);
    if (node) return { file, node };
    for (const s of src.stars) { const t = this.find(s, name, depth + 1); if (t?.node) return t; }
    // module.exports = { … }, or an import * of a file: its names are looked up in the file
    return name === "default" ? { file } : undefined;
  }
  /** What "x.member" stands for, x being a name in the file */
  member(file: string, name: string, member: string): Target | undefined {
    const owner = this.find(file, name);
    return owner && this.find(owner.file, member);
  }

  /** The text of a literal, also behind a constant: paths.app.users.path */
  text(e: ts.Node | undefined, file: string): string | undefined {
    if (!e) return undefined;
    if (ts.isStringLiteralLike(e)) return e.text;
    const v = this.value(e, file);
    return v && ts.isStringLiteralLike(v) ? v.text : undefined;
  }
  private value(e: ts.Node, file: string): ts.Node | undefined {
    if (ts.isAsExpression(e) || ts.isParenthesizedExpression(e) || ts.isSatisfiesExpression(e)) return this.value(e.expression, file);
    if (ts.isIdentifier(e)) { const t = this.find(file, e.text); return t?.node && ts.isVariableDeclaration(t.node) && t.node.initializer ? this.value(t.node.initializer, t.file) : undefined; }
    if (ts.isPropertyAccessExpression(e)) {
      const owner = this.value(e.expression, file);
      return owner && ts.isObjectLiteralExpression(owner) ? owner.properties.filter(ts.isPropertyAssignment).find((p) => p.name.getText().replace(/["']/g, "") === e.name.text)?.initializer : undefined;
    }
    return e;
  }
}

const oneLine = (s: string) => s.replace(/\/\*[\s\S]*?\*\/|(?<![:"'`])\/\/[^\n]*/g, " ").replace(/\s+/g, " ").trim();
const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

/** The function a name stands for, through wrappers such as catchAsync(async (req, res) => …) */
function functionIn(e: ts.Node | undefined): Fn | undefined {
  if (!e) return undefined;
  if (ts.isFunctionLike(e) && "body" in e && e.body) return e as Fn;
  if (ts.isVariableDeclaration(e) || ts.isPropertyAssignment(e) || ts.isPropertyDeclaration(e)) return functionIn(e.initializer);
  if (ts.isCallExpression(e)) for (const a of e.arguments) { const f = functionIn(a); if (f) return f; }
  if (ts.isAsExpression(e) || ts.isParenthesizedExpression(e)) return functionIn(e.expression);
  return undefined;
}
/** A function, method or constant by name, anywhere in a file. A default export by its own name. */
function declared(sf: ts.SourceFile, name: string): ts.Node | undefined {
  if (name === "default") {
    for (const st of sf.statements) {
      if (ts.isExportAssignment(st)) return ts.isIdentifier(st.expression) ? declared(sf, st.expression.text) : st.expression;
      if (ts.isFunctionDeclaration(st) && st.modifiers?.some((m) => m.kind === ts.SyntaxKind.DefaultKeyword)) return st;
    }
    return undefined;
  }
  let found: ts.Node | undefined;
  const visit = (n: ts.Node) => {
    if (found) return;
    if ((ts.isFunctionDeclaration(n) || ts.isVariableDeclaration(n) || ts.isMethodDeclaration(n) || ts.isPropertyAssignment(n) || ts.isPropertyDeclaration(n)) && n.name && ts.isIdentifier(n.name) && n.name.text === name) {
      // { create: createPromotion } names another declaration
      if (ts.isPropertyAssignment(n) && ts.isIdentifier(n.initializer) && n.initializer.text !== name) { found = declared(sf, n.initializer.text); if (found) return; }
      else { found = n; return; }
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return found;
}

/** What a call says to the user: its first text, with the changing parts left open */
function textIn(e: ts.Node | undefined, depth = 0): string | undefined {
  if (!e || depth > 3) return undefined;
  if (ts.isStringLiteralLike(e)) return /[A-Za-z]{2}.*[\s.]|\s/.test(e.text) ? e.text : undefined;
  if (ts.isTemplateExpression(e)) return e.head.text + e.templateSpans.map((s) => `…${s.literal.text}`).join("");
  if (ts.isObjectLiteralExpression(e)) {
    const p = e.properties.filter(ts.isPropertyAssignment);
    const by = (re: RegExp) => p.find((x) => re.test(x.name.getText()));
    const m = by(/^["']?(?:message|error|msg|description|content|title)["']?$/);
    return m && (textIn(m.initializer, depth + 1) ?? (ts.isStringLiteralLike(m.initializer) ? m.initializer.text : undefined));
  }
  if (ts.isCallExpression(e) || ts.isNewExpression(e)) for (const a of e.arguments ?? []) { const t = textIn(a, depth + 1); if (t) return t; }
  return undefined;
}
const NAMED_STATUS: Record<string, number> = { BAD_REQUEST: 400, UNAUTHORIZED: 401, PAYMENT_REQUIRED: 402, FORBIDDEN: 403, NOT_FOUND: 404, NOT_ACCEPTABLE: 406, CONFLICT: 409, GONE: 410, UNPROCESSABLE_ENTITY: 422, LOCKED: 423, TOO_MANY_REQUESTS: 429,
  badrequest: 400, unauthorized: 401, forbidden: 403, notfound: 404, conflict: 409, unprocessableentity: 422 };
function statusIn(text: string): number | undefined {
  const n = /\b(4\d\d)\b/.exec(text)?.[1];
  if (n) return Number(n);
  const named = /\.([A-Z_]{4,})\b/.exec(text)?.[1];
  if (named && NAMED_STATUS[named]) return NAMED_STATUS[named];
  // new NotFoundError("…"), new ConflictException("…")
  return NAMED_STATUS[(/\bnew\s+(\w+?)(?:Error|Exception)\b/.exec(text)?.[1] ?? "").toLowerCase()];
}

/** The refusal a branch ends in: throw, next(new Error), res.status(4xx), and in a page a message to the user */
function refusal(branch: ts.Statement, page: boolean): { says?: string; status?: number } | undefined {
  const list = ts.isBlock(branch) ? branch.statements : [branch];
  for (const st of list) {
    const e = ts.isThrowStatement(st) || ts.isReturnStatement(st) || ts.isExpressionStatement(st) ? st.expression : undefined;
    if (!e) continue;
    const code = oneLine(e.getText()), call = ts.isAwaitExpression(e) ? e.expression : e;
    // "useUser must be used within a UserProvider" is for whoever writes the app, not for who uses it
    if (page && ts.isThrowStatement(st) && /\bmust be (?:used|called|wrapped|rendered|inside|within)\b|\b(?:within|inside|outside)(?: of)? (?:an? |the )?<?\w*Provider\b/i.test(textIn(call) ?? "")) return undefined;
    if (ts.isThrowStatement(st) || /^next\(\s*(?:new|create|http)/i.test(code)) return { says: textIn(call), status: statusIn(code) };
    if (/\.(?:status|sendStatus|code)\(/.test(code) && statusIn(code)) return { says: textIn(call), status: statusIn(code) };
    // errors.name = "Name is required", setErrors({ name: "Name is required" })
    if (page && ts.isBinaryExpression(call) && call.operatorToken.kind === ts.SyntaxKind.EqualsToken && /err/i.test(call.left.getText())) { const says = textIn(call.right); if (says) return { says }; }
    if (page && ts.isCallExpression(call) && /(?:^|\.)setErr\w*$/.test(call.expression.getText()) && call.arguments[0] && ts.isObjectLiteralExpression(call.arguments[0])) {
      const says = call.arguments[0].properties.filter(ts.isPropertyAssignment).map((p) => textIn(p.initializer)).find(Boolean);
      if (says) return { says };
    }
    if (page && ts.isCallExpression(call) && /(?:^|\.)(?:toast|message|notification|swal|alert|notify|enqueueSnackbar|setError|setErr\w*|error|warning|warn|fire)$/i.test(call.expression.getText()) && !/^console\./.test(code)) {
      const says = textIn(call);
      if (says) return { says };
    }
  }
  return undefined;
}

/** Checks of a field in a schema or form that carry their own message */
const FIELD_CHECKS = /^(?:min|max|length|regex|matches|refine|superRefine|email|url|nonempty|gt|gte|lt|lte|positive|negative|int|multipleOf|required|oneOf|test|moreThan|lessThan)$/;
const FORM_RULE = /^(?:required|min|max|len|pattern|validator|validate|type|minLength|maxLength)$/;

class Collector {
  readonly rules: CodeRule[] = [];
  private seen = new Set<ts.Node>();
  private clean = aiRedactor([]);
  constructor(private code: Code, private max: number, private page: boolean) {}

  private add(n: ts.Node, when: string, r: { says?: string; status?: number }) {
    // "throw e" passes an error on: that states no rule
    if (this.rules.length >= this.max || (!r.says && !r.status)) return;
    const sf = n.getSourceFile();
    const rule: CodeRule = {
      when: clip(this.clean.redact(when), LIMITS.when), ...(r.says ? { says: clip(this.clean.redact(oneLine(r.says)), LIMITS.says) } : {}), ...(r.status ? { status: r.status } : {}),
      at: `${path.relative(this.code.root, sf.fileName).replace(/\\/g, "/")}:${sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1}`.slice(-LIMITS.at),
    };
    if (rule.when && !this.rules.some((x) => x.when === rule.when && x.says === rule.says)) this.rules.push(rule);
  }

  /** "!coupon" says little: with it goes where coupon comes from */
  private condition(e: ts.Expression, scope: ts.Node): string {
    const text = oneLine(e.getText()), from: string[] = [];
    for (const name of new Set(text.replace(/(["'`]).*?\1/g, "").match(/(?<![.\w$])[A-Za-z_$][\w$]*/g) ?? [])) {
      let init: string | undefined;
      const visit = (n: ts.Node) => {
        if (n.pos >= e.pos) return;
        if (ts.isVariableDeclaration(n) && n.initializer && ts.isIdentifier(n.name) && n.name.text === name) init = oneLine(n.initializer.getText());
        ts.forEachChild(n, visit);
      };
      visit(scope);
      if (init && !functionLike(init)) from.push(`${name} = ${clip(init, 110)}`);
    }
    return from.length ? `${clip(text, 160)}, where ${from.slice(0, 2).join(", ")}` : text;
  }

  /** The refusals in a function, then those in the functions of this repository that it calls */
  walk(fn: Fn, depth: number) {
    if (this.seen.has(fn) || !fn.body) return;
    this.seen.add(fn);
    const src = this.code.read(fn.getSourceFile().fileName)!, calls: Array<Target | undefined> = [], file = src.sf.fileName;
    const visit = (n: ts.Node) => {
      if (ts.isIfStatement(n)) {
        const yes = refusal(n.thenStatement, this.page), no = n.elseStatement && !ts.isIfStatement(n.elseStatement) ? refusal(n.elseStatement, this.page) : undefined;
        if (yes) this.add(n, this.condition(n.expression, fn), yes);
        else if (no) this.add(n, `not (${this.condition(n.expression, fn)})`, no);
      }
      if (ts.isCallExpression(n)) {
        const e = n.expression;
        if (ts.isIdentifier(e)) calls.push(this.code.find(file, e.text));
        else if (ts.isPropertyAccessExpression(e) && ts.isIdentifier(e.expression) && src.imports.has(e.expression.text)) calls.push(this.code.member(file, e.expression.text, e.name.text));
        else if (ts.isPropertyAccessExpression(e) && e.expression.kind === ts.SyntaxKind.ThisKeyword) calls.push(this.code.find(file, e.name.text));
      }
      ts.forEachChild(n, visit);
    };
    visit(fn.body);
    if (depth > 0) for (const c of calls) {
      const f = functionIn(c?.node);
      if (f) this.walk(f, depth - 1);
    }
  }

  /** Messages of schema and form checks: "title: min(3)" says "Title is too short" */
  messages(root: ts.Node, only?: RegExp) {
    const nameOf = (n: ts.Node): string => {
      for (let p: ts.Node | undefined = n; p; p = p.parent) {
        if (ts.isPropertyAssignment(p)) { const k = p.name.getText().replace(/["']/g, ""); if (!FORM_RULE.test(k) && k !== "rules") return k; }
        if (ts.isJsxOpeningElement(p) || ts.isJsxSelfClosingElement(p)) {
          const a = p.attributes.properties.find((x): x is ts.JsxAttribute => ts.isJsxAttribute(x) && /^(?:name|label)$/.test(x.name.getText()));
          return a?.initializer ? a.initializer.getText().replace(/[{}"']/g, "") : "";
        }
        // register("title", { required: "…" })
        if (ts.isCallExpression(p) && /register$/.test(p.expression.getText()) && p.arguments[0] && ts.isStringLiteralLike(p.arguments[0])) return p.arguments[0].text;
      }
      return "";
    };
    const say = (n: ts.Node, check: string, says: string | undefined) => { if (says) { const f = nameOf(n); this.add(n, `${f || "a field"} fails ${check}`, { says }); } };
    const visit = (n: ts.Node) => {
      if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression) && FIELD_CHECKS.test(n.expression.name.text) && (!only || only.test(n.expression.name.text))) {
        const last = n.arguments.at(-1), args = n.arguments.slice(0, -1).map((a) => oneLine(a.getText())).join(", ");
        say(n, `${n.expression.name.text}(${args})`, textIn(last));
      }
      if (!only && ts.isObjectLiteralExpression(n)) {
        const p = n.properties.filter(ts.isPropertyAssignment), checks = p.filter((x) => FORM_RULE.test(x.name.getText()));
        const message = p.find((x) => x.name.getText() === "message");
        if (message && checks.length) say(n, checks.map((c) => oneLine(c.getText())).join(", "), textIn(message.initializer));
        else for (const c of checks) {
          const says = textIn(c.initializer) ?? undefined;
          // { required: "Title is required" }, { min: { value: 3, message: "…" } }
          if (says && !functionLike(c.initializer.getText())) say(c, ts.isObjectLiteralExpression(c.initializer) ? `${c.name.getText()} ${oneLine(c.initializer.properties.find((x) => x.name?.getText() === "value")?.getText() ?? "")}`.trim() : c.name.getText(), says);
        }
      }
      ts.forEachChild(n, visit);
    };
    visit(root);
  }
}
const functionLike = (s: string) => /^(?:async\s*)?(?:function\b|\([^)]*\)\s*=>|\w+\s*=>)/.test(s);

/** What each route refuses, by "METHOD /path" */
export function routeRules(routes: RouteInfo[], backendDir: string): Map<string, CodeRule[]> {
  const code = new Code(backendDir), out = new Map<string, CodeRule[]>();
  for (const r of routes) {
    const src = r.routerFile ? code.read(r.routerFile) : null;
    if (!src) continue;
    const c = new Collector(code, LIMITS.perRoute, false);
    const call = callAt(src.sf, r);
    // The handler is what comes last; the ones before it (login, roles, upload) are on the map already
    const handler = call?.arguments.at(-1);
    if (handler) {
      const inline = functionIn(handler);
      if (inline) c.walk(inline, 3);
      else {
        const e = ts.isPropertyAccessExpression(handler) && ts.isIdentifier(handler.expression) ? { from: handler.expression.text, name: handler.name.text } : ts.isIdentifier(handler) ? { from: handler.text, name: undefined } : undefined;
        const f = e && functionIn((e.name ? code.member(src.sf.fileName, e.from, e.name) : code.find(src.sf.fileName, e.from))?.node);
        if (f) c.walk(f, 3);
      }
    }
    if (r.validation) {
      const v = code.read(r.validation.file), schema = v && declared(v.sf, r.validation.key);
      // Limits of single fields are on the map as fields; what the schema checks across them isn't
      if (schema) c.messages(schema, /^(?:refine|test)$/);
    }
    if (c.rules.length) out.set(`${r.method} ${r.path}`, c.rules);
  }
  return out;
}
/** The router call on a route's line; a chain such as route("/x").get(…).post(…) has one per method */
function callAt(sf: ts.SourceFile, r: RouteInfo): ts.CallExpression | undefined {
  let found: ts.CallExpression | undefined;
  const visit = (n: ts.Node) => {
    if (found) return;
    if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression) && n.expression.name.text === r.method.toLowerCase() && sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1 === r.source.line
      && !(n.arguments[0] && ts.isStringLiteralLike(n.arguments[0]) && !r.path.endsWith(n.arguments[0].text.replace(/\/$/, "")))) { found = n; return; }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return found;
}

/** The dashboard's folder: as set, or the one folder with a package.json that can only be it */
export function dashboardDir(app: { name: string; sourceDir?: string }, configDir: string, apps: number): string | undefined {
  if (app.sourceDir) return fs.existsSync(app.sourceDir) ? app.sourceDir : undefined;
  const has = (d: string) => { try { return /"(?:react|vue|next|@angular\/core|svelte)"\s*:/.test(fs.readFileSync(path.join(d, "package.json"), "utf8")); } catch { return false; } };
  const below = (d: string) => { try { return fs.readdirSync(d, { withFileTypes: true }).filter((e) => e.isDirectory() && !/^(?:\.|node_modules$|dist$|build$)/.test(e.name)).map((e) => path.join(d, e.name)); } catch { return []; } };
  const first = below(configDir), found = [...first, ...first.filter((d) => /^(?:apps|packages|clients?|frontends?|dashboards?)$/.test(path.basename(d))).flatMap(below)].filter(has);
  const named = found.filter((d) => path.basename(d).toLowerCase().includes(app.name.toLowerCase()));
  if (named.length === 1) return named[0];
  if (apps === 1) return found.length === 1 ? found[0] : has(configDir) ? configDir : undefined;
  return undefined;
}

/** What each page of a React app refuses or asks for, by its route's path with every parameter as ":id" */
export function pageRules(sourceDir: string): Map<string, CodeRule[]> {
  const code = new Code(sourceDir), out = new Map<string, CodeRule[]>(), pages = new Map<string, { file: string }>();
  const root = fs.existsSync(path.join(sourceDir, "src")) ? path.join(sourceDir, "src") : sourceDir;
  for (const file of sourceFiles(root)) {
    if (!/<Route\b|createBrowserRouter|useRoutes|\belement\s*:/.test(fs.readFileSync(file, "utf8"))) continue;
    const src = code.read(file);
    if (!src) continue;
    const component = (e: ts.Node | undefined) => {
      // <Guard><Page /></Guard>: the innermost component that is a file of its own
      let last: string | undefined;
      const visit = (n: ts.Node) => {
        if ((ts.isJsxOpeningElement(n) || ts.isJsxSelfClosingElement(n)) && ts.isIdentifier(n.tagName) && src.imports.has(n.tagName.text)) last = src.imports.get(n.tagName.text)!.file;
        ts.forEachChild(n, visit);
      };
      // lazy: () => import("./pages/Users")
      const spec = e && !ts.isIdentifier(e) && functionLike(oneLine(e.getText())) ? /\bimport\(\s*["'`]([^"'`]+)["'`]/.exec(e.getText())?.[1] : undefined;
      if (spec) return code.resolve(file, spec);
      if (e) { if (ts.isIdentifier(e) && src.imports.has(e.text)) return src.imports.get(e.text)!.file; visit(e); }
      return last;
    };
    const join = (parent: string, p: string) => `/${(p.startsWith("/") ? p : `${parent}/${p}`).replace(/\/\*$/, "")}`.replace(/\/{2,}/g, "/").replace(/(.)\/$/, "$1");
    const visit = (n: ts.Node, parent: string) => {
      let here = parent;
      if (ts.isJsxElement(n) || ts.isJsxSelfClosingElement(n)) {
        const tag = ts.isJsxElement(n) ? n.openingElement : n;
        if (tag.tagName.getText() === "Route") {
          const attr = (name: string) => { const a = tag.attributes.properties.find((x): x is ts.JsxAttribute => ts.isJsxAttribute(x) && x.name.getText() === name)?.initializer; return a && ts.isJsxExpression(a) ? a.expression : a; };
          const p = code.text(attr("path"), file), f = component(attr("element") ?? attr("component"));
          here = p !== undefined ? join(parent, p) : parent;
          if (f && (attr("path") ? p !== undefined : tag.attributes.properties.some((x) => x.name?.getText() === "index"))) pages.set(here, { file: f });
        }
      }
      if (ts.isObjectLiteralExpression(n)) {
        const get = (name: string) => n.properties.find((x): x is ts.PropertyAssignment => ts.isPropertyAssignment(x) && x.name.getText() === name)?.initializer;
        const p = code.text(get("path"), file), e = get("element") ?? get("Component") ?? get("component") ?? get("lazy"), index = get("index");
        if (p !== undefined || index) {
          here = p !== undefined ? join(parent, p) : parent;
          const f = component(e);
          if (f) pages.set(here, { file: f });
        }
      }
      ts.forEachChild(n, (c) => visit(c, here));
    };
    visit(src.sf, "");
  }
  for (const [p, { file }] of pages) {
    const c = new Collector(code, LIMITS.perPage, true), seen = new Set<string>();
    let next = [file];
    // The page, what it imports, and what that imports: its forms and dialogs
    for (let depth = 0; depth < 3 && next.length; depth++) {
      const now = next.filter((f) => !seen.has(f)).slice(0, 30);
      next = [];
      for (const f of now) {
        seen.add(f);
        const s = code.read(f);
        if (!s) continue;
        const visit = (n: ts.Node) => { if (ts.isFunctionLike(n) && "body" in n && n.body) c.walk(n as Fn, 0); ts.forEachChild(n, visit); };
        visit(s.sf);
        c.messages(s.sf);
        for (const i of s.imports.values()) next.push(i.file);
      }
    }
    if (c.rules.length) out.set(p.replace(/:\w+\??/g, ":id"), c.rules);
  }
  return out;
}
function sourceFiles(dir: string, out: string[] = []): string[] {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (/^(?:\.|node_modules$|dist$|build$|coverage$)/.test(e.name) || out.length > 5000) continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) sourceFiles(p, out);
    else if (/\.[jt]sx?$/.test(e.name) && !/\.(?:test|spec|stories|d)\./.test(e.name)) out.push(p);
  }
  return out;
}
