import path from "node:path";
import { createRequire } from "node:module";
import { LANG_BY_EXT, field, findDeep, kids, strArg, type LangSpec, type N } from "./languages.js";
import { shellFallback, textLangOf } from "./textlangs.js";

/** What one file declares and uses. Plain data: cached per file, so unchanged files are never parsed again. */
export interface Def { name: string; kind: string; line: number; parent: number; container?: string }
export interface Call { name: string; line: number; from: number; self?: boolean; rel?: "calls" | "uses"; recv?: string; rtype?: string; tref?: boolean }
export interface Imp { spec: string; line: number }
export interface Facts { lang: string; defs: Def[]; calls: Call[]; imports: Imp[]; heritage: { def: number; names: string[] }[]; pkg?: string; error?: string;
  /** name a file binds an import to (Go package name, Python module, JS default / namespace import, Java class) -> the import */
  binds?: Record<string, string>;
  k8s?: { workloads: { def: number; labels: string[] }[]; services: { def: number; selector: string[] }[] } }

const require = createRequire(import.meta.url);
let ts: any = null;
const loaded = new Map<string, any>();

async function parserFor(spec: LangSpec): Promise<any> {
  if (!ts) {
    ts = await import("web-tree-sitter");
    await ts.Parser.init();
  }
  if (!loaded.has(spec.id)) {
    const dir = path.join(path.dirname(require.resolve("tree-sitter-wasms/package.json")), "out");
    loaded.set(spec.id, await ts.Language.load(path.join(dir, `tree-sitter-${spec.id}.wasm`)));
  }
  const p = new ts.Parser();
  p.setLanguage(loaded.get(spec.id));
  return p;
}

const COMPONENT = /\.(vue|svelte)$/i;
/** The language a file is read as: a tree-sitter grammar, a single-file component (Vue / Svelte: its <script> with the JS/TS grammar),
 *  or a pattern reader (Terraform, Kubernetes, SQL, ...). */
export const langOf = (file: string): { id: string } | null =>
  LANG_BY_EXT.get(path.extname(file).toLowerCase()) ?? (COMPONENT.test(file) ? { id: path.extname(file).slice(1).toLowerCase() } : null) ?? textLangOf(file);
const grammarOf = (file: string): LangSpec | null => LANG_BY_EXT.get(path.extname(file).toLowerCase()) ?? null;

const IDENT = /^(identifier|type_identifier|property_identifier|field_identifier|simple_identifier|constant|name|word|package_identifier|namespace_identifier)$/;

function defaultName(n: N): string | null {
  const f = field(n, "name");
  if (f) return lastName(f);
  const c = kids(n).find((k: N) => IDENT.test(k.type));
  return c ? c.text : null;
}

/** foo / x.foo / X::foo / this.foo() / pkg.Foo[T] -> "foo". */
function lastName(n: N | string | null): string | null {
  if (!n) return null;
  if (typeof n !== "string") {
    for (const f of ["property", "field", "attribute", "name", "suffix", "method"]) {
      const c = field(n, f);
      if (c && c !== n) return lastName(c);
    }
    if (n.type === "navigation_expression") return lastName(kids(n).at(-1));
    if (n.type === "navigation_suffix") return lastName(kids(n).at(-1));
  }
  const text = (typeof n === "string" ? n : n.text).replace(/<[^<>]*>|\[[^\]]*\]|\([\s\S]*$/g, "");
  const m = text.match(/[A-Za-z_$][\w$]*/g);
  return m ? m[m.length - 1] : null;
}

const SELF = /^(this|self|super|Self|@)\b/;
/** Nodes that name a type where it is used (not where it is declared). */
const TYPE_REF = new Set(["type_identifier", "user_type"]);
const SELF_ONLY = /^(this|self|super|Self|@|\$this|static|parent)$/;

/** Code text without spaces, except the one after `new` (new Repo().load() must not become newRepo()). */
const squash = (t: string) => t.replace(/\bnew\s+/g, "new\u0001").replace(/\s+/g, "").replace(/new\u0001/g, "new ");

/** What a call is made on: "strings" in strings.ToLower(x), "h.authService" in h.authService.Login(), "Foo" in Foo::bar(). */
export function receiver(callee: string, name: string): string | undefined {
  const t = squash(callee).replace(/(<[^<>]*>|\[[^\]]*\])+$/, "");
  for (const sep of ["?.", "!.", "::", "->", "."]) {
    if (t.endsWith(sep + name)) { const r = t.slice(0, -(sep.length + name.length)).replace(/[?!]$/, ""); return r || undefined; }
  }
  return undefined;
}

const reEsc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const BUILTIN = /^(string|int\d*|uint\d*|float\d*|bool|byte|rune|error|any|interface|func|map|chan|struct|void|var|val|let|const|final|dynamic|Object|object|number|boolean|String|Integer|Long|Double|Boolean|List|Map|Set|Future|Stream|Optional|return|new|await|if|for|case|else)$/;

/** The declared type of a name, from the text it is declared in (a function, or the whole file for fields). "pkg.Type" when qualified. */
function declType(name: string, text: string, lang: string): string | undefined {
  const n = reEsc(name);
  const T = "((?:[A-Za-z_]\\w*\\.)?[A-Za-z_]\\w*)";
  const pats: RegExp[] = lang === "go" ? [
    new RegExp(`(?:^|[(,]|\\bvar)\\s*${n}\\s+(?:\\[\\])?\\*?${T}`, "m"),                 // param, receiver, var, struct field
    new RegExp(`\\b${n}(?:\\s*,\\s*\\w+)*\\s*:?=\\s*&?${T}\\s*\\{`),               // h := &pkg.Type{...}
    new RegExp(`\\b${n}(?:\\s*,\\s*\\w+)*\\s*:?=\\s*(?:([A-Za-z_]\\w*)\\.)?New([A-Z]\\w*)\\(`), // h, err := pkg.NewType(...)
  ] : lang === "python" ? [
    new RegExp(`\\b${n}\\s*:\\s*${T}`), new RegExp(`\\b${n}\\s*=\\s*${T}\\(`),
  ] : [
    new RegExp(`\\b${T}(?:<[^;=(){}]*>)?\\??\\s+${n}\\s*[;=,)]`),                              // Type name = / ; / , / )  (Java, C#, Dart, C++)
    new RegExp(`\\b${n}\\??\\s*:\\s*${T}`),                                                 // name: Type  (TS, Kotlin, Swift)
    new RegExp(`\\b${n}\\s*=\\s*(?:new\\s+)?${T}\\s*[(<]`),                                  // name = new Type( / Type(
  ];
  for (const p of pats) {
    const m = p.exec(text);
    if (!m) continue;
    if (lang === "go" && p.source.includes("New(")) { const t = m[2]; return m[1] ? `${m[1]}.${t}` : t; }
    const t = m[1];
    if (t && !BUILTIN.test(t.split(".").pop()!) && /^[A-Za-z_]/.test(t)) return t;
  }
  return undefined;
}

/** Calls on a variable or field: the type it was declared with, so the call can go to that type's method (h.Build() with var h *HugoSites). */
function typeCalls(facts: Facts, source: string) {
  if (!facts.calls.some((c) => c.recv)) return;
  const lines = source.split("\n");
  const fnText = new Map<number, string>();
  const textOf = (from: number, upTo: number) => {
    const start = from >= 0 ? facts.defs[from].line - 1 : 0;
    const key = from * 1e7 + upTo;
    if (!fnText.has(key)) fnText.set(key, lines.slice(start, upTo).join("\n"));
    return fnText.get(key)!;
  };
  for (const c of facts.calls) {
    if (!c.recv) continue;
    // new Repo().load(), (new Mailer())->send(): a fresh value of that type
    const nw = /^\(?new ([A-Za-z_\\][\w.\\]*)\s*(?:<[^>]*>)?\(.*\)\)?$/.exec(c.recv);
    if (nw) { c.rtype = nw[1].split(/[.\\]/).pop()!; continue; }
    if (/[()[\]]/.test(c.recv)) continue;
    const parts = c.recv.split(/\?\.|->|::|\./).filter(Boolean);
    if (parts.length > 2 || (facts.binds && Object.hasOwn(facts.binds, parts[0]))) continue; // pkg.F(): an import, not a value
    let t: string | undefined;
    if (parts.length === 1) t = declType(parts[0], textOf(c.from, c.line), facts.lang) ?? declType(parts[0], source, facts.lang);
    else t = declType(parts[1], source, facts.lang); // a.field.m(): the field's declared type (this file)
    if (t) c.rtype = t;
  }
}

/** Import names per file, read from the source: the name code uses to call into an import. */
function bindingsOf(lang: string, src: string): Record<string, string> {
  const b: Record<string, string> = {};
  const set = (name: string | undefined, spec: string) => { if (name && /^[A-Za-z_$][\w$]*$/.test(name) && !Object.hasOwn(b, name)) b[name] = spec; };
  const strip = src.replace(/\/\*[\s\S]*?\*\//g, "");
  if (lang === "go") {
    const goName = (p: string) => { const seg = p.split("/").filter((x) => !/^v\d+$/.test(x)); return seg.at(-1)!.replace(/\.v\d+$/, "").replace(/^go-/, "").replace(/[-.]/g, "_"); };
    const specs = [...strip.matchAll(/import\s*\(([\s\S]*?)\)/g)].map((m) => m[1]).concat([...strip.matchAll(/^import\s+((?:[\w.]+\s+)?"[^"]+")/gm)].map((m) => m[1]));
    for (const blk of specs) for (const m of blk.matchAll(/^\s*([\w.]+)?\s*"([^"]+)"/gm)) if (m[1] !== "_" && m[1] !== ".") set(m[1] ?? goName(m[2]), m[2]);
  } else if (lang === "python") {
    for (const m of strip.matchAll(/^\s*import\s+([\w.]+)(?:\s+as\s+(\w+))?/gm)) set(m[2] ?? m[1].split(".")[0], m[2] ? m[1] : m[1].split(".")[0]);
    for (const m of strip.matchAll(/^\s*from\s+([\w.]+)\s+import\s+\(?([\w\s,]+?)\)?\s*$/gm))
      for (const part of m[2].split(",")) { const [n, a] = part.trim().split(/\s+as\s+/); if (n) set(a ?? n, `${m[1]}.${n}`.replace(/^\.+\./, (x) => x.slice(0, -1))); }
  } else if (/^(typescript|tsx|javascript)$/.test(lang)) {
    for (const m of strip.matchAll(/import\s+(?:type\s+)?(?:\*\s+as\s+(\w+)|(\w+))(?:\s*,\s*\{[^}]*\})?\s+from\s+['"]([^'"]+)['"]/g)) set(m[1] ?? m[2], m[3]);
    for (const m of strip.matchAll(/(?:const|let|var)\s+(\w+)\s*=\s*require\(\s*['"]([^'"]+)['"]\s*\)/g)) set(m[1], m[2]);
  } else if (lang === "dart") {
    for (const m of strip.matchAll(/import\s+['"]([^'"]+)['"]\s+as\s+(\w+)/g)) set(m[2], m[1]);
  } else if (/^(java|kotlin|scala)$/.test(lang)) {
    for (const m of strip.matchAll(/^\s*import\s+(?:static\s+)?([\w.]+?)(?:\s+as\s+(\w+))?;?\s*$/gm)) if (!m[1].endsWith("*")) set(m[2] ?? m[1].split(".").pop(), m[1]);
  } else if (lang === "php") {
    for (const m of strip.matchAll(/^\s*use\s+([\w\\]+)(?:\s+as\s+(\w+))?;/gm)) set(m[2] ?? m[1].split("\\").pop(), m[1]);
  } else if (lang === "zig") {
    for (const m of strip.matchAll(/const\s+(\w+)\s*=\s*@import\(\s*"([^"]+)"\s*\)/g)) set(m[1], m[2]);
  } else if (lang === "lua") {
    for (const m of strip.matchAll(/local\s+(\w+)\s*=\s*require\s*\(?\s*['"]([^'"]+)['"]/g)) set(m[1], m[2]);
  } else if (lang === "rust") {
    for (const m of strip.matchAll(/^\s*(?:pub\s+)?use\s+([\w:]+?)(?:\s+as\s+(\w+))?;/gm)) set(m[2] ?? m[1].split("::").pop(), m[1]);
  }
  return b;
}

/** Parse one file and collect its definitions, calls, imports and base classes. */
export async function extract(file: string, source: string): Promise<Facts | null> {
  if (COMPONENT.test(file)) return component(file, source);
  const text = grammarOf(file) ? null : textLangOf(file);
  if (text) { try { return text.extract(source, file); } catch (e) { return { lang: text.id, defs: [], calls: [], imports: [], heritage: [], error: (e as Error).message }; } }
  const spec = grammarOf(file);
  if (!spec) return null;
  const facts: Facts = { lang: spec.id, defs: [], calls: [], imports: [], heritage: [] };
  let tree: any;
  try { tree = (await parserFor(spec)).parse(source); }
  catch (e) {
    // a grammar that crashes on this file: read it with patterns when there is a reader for the language
    if (spec.id === "bash") { try { return shellFallback.extract(source, file); } catch { /* fall through */ } }
    return { ...facts, error: (e as Error).message };
  }
  try {
    const importCalls = new Set(spec.importCalls ?? []);
    const typeRefs = new Set<string>();
    const containers = spec.containers ?? {};
    const visit = (n: N, parent: number, container: string | undefined) => {
      const type = n.type;
      const line = n.startPosition.row + 1;
      // imports
      const imp = spec.imports[type];
      if (imp) for (const s of imp(n)) if (s) facts.imports.push({ spec: s, line });
      if (spec.pkg?.[type]) { const p = spec.pkg[type](n); if (p) facts.pkg = p; }
      // calls (and calls that import: require('x'))
      if (spec.calls.includes(type)) {
        const callee = spec.callee ? spec.callee(n) : field(n, "function") ?? field(n, "name") ?? kids(n)[0];
        const name = lastName(callee);
        if (name) {
          if (importCalls.has(name)) { const s = strArg(n); if (s) facts.imports.push({ spec: s, line }); }
          else {
            const text = typeof callee === "string" ? callee : callee?.text ?? "";
            // Java / PHP / Ruby keep the object in its own field (method_invocation.object); others have it in the callee text
            const inText = receiver(text, name);
            const obj = inText ? null : field(n, "object") ?? field(n, "receiver");
            const recv = obj ? squash(obj.text) || undefined : inText;
            // this.foo() / self.foo(): a call on the own object; this.repo.find(): a call on a field (a value), not on itself
            const self = recv ? SELF_ONLY.test(recv) : SELF.test(text);
            facts.calls.push({ name, line, from: parent, ...(self ? { self: true } : {}), ...(recv && !self ? { recv } : {}) });
          }
        }
      }
      // a type named inside a definition (a field, a parameter, Foo.class, List<Foo>, a return type): that definition uses the type
      if (TYPE_REF.has(type) && parent >= 0) {
        const nm = n.text;
        const key = `${parent}\0${nm}`;
        if (/^[A-Z]\w{2,}$/.test(nm) && !typeRefs.has(key)) { typeRefs.add(key); facts.calls.push({ name: nm, line, from: parent, rel: "uses", tref: true }); }
      }
      // definitions
      const k = spec.defs[type];
      const kind = typeof k === "function" ? k(n) : k;
      let me = parent;
      let cont = container;
      if (kind) {
        const name = spec.name?.(n) ?? defaultName(n);
        if (name) {
          const pk = parent >= 0 ? facts.defs[parent].kind : "";
          const own = containers[type]?.(n) ?? undefined;
          const realKind = kind === "function" && (/class|struct|interface|enum|module/.test(pk) || own || container) ? "method" : kind;
          facts.defs.push({ name, kind: realKind, line, parent, ...(own ?? container ? { container: own ?? container } : {}) });
          me = facts.defs.length - 1;
          cont = undefined;
          if (/class|struct|interface|enum/.test(realKind)) {
            const names = heritage(n);
            if (names.length) facts.heritage.push({ def: me, names });
          }
        }
      } else if (containers[type]) {
        cont = containers[type](n) ?? container;
        // impl Trait for Type: Type implements Trait
        const tr = field(n, "trait");
        if (tr && cont) facts.heritage.push({ def: -1, names: [`${cont}:${lastName(tr)}`] });
      }
      const ch = n.namedChildren as N[];
      let pending = -1;
      for (const c of ch) {
        if (spec.bodySibling && c.type === "function_body" && pending >= 0) { visit(c, pending, cont); pending = -1; continue; }
        const before = facts.defs.length;
        visit(c, me, cont);
        pending = spec.bodySibling && facts.defs.length > before && /method_signature|function_signature/.test(c.type) ? before : -1;
      }
    };
    visit(tree.rootNode, -1, undefined);
  } finally { tree.delete?.(); }
  const binds = bindingsOf(spec.id, source);
  if (Object.keys(binds).length) facts.binds = binds;
  typeCalls(facts, source);
  return facts;
}

/** Vue / Svelte: the <script> blocks parsed as TS / JS (line numbers kept), the component itself as a definition,
 *  and <OtherComponent> tags in the template as uses of those components. */
async function component(file: string, source: string): Promise<Facts> {
  const lang = path.extname(file).slice(1).toLowerCase();
  const name = path.basename(file).replace(/\.[^.]+$/, "");
  const out: Facts = { lang, defs: [{ name, kind: "component", line: 1, parent: -1 }], calls: [], imports: [], heritage: [] };
  for (const m of source.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/g)) {
    const ts = /lang=["']ts["']/.test(m[1]);
    const before = source.slice(0, m.index! + m[0].indexOf(">") + 1).split("\n").length - 1;
    const f = await extract(`x.${ts ? "ts" : "js"}`, "\n".repeat(before) + m[2]);
    if (!f) continue;
    const base = out.defs.length;
    out.defs.push(...f.defs.map((d) => ({ ...d, parent: d.parent >= 0 ? d.parent + base : 0 })));
    out.calls.push(...f.calls.map((c) => ({ ...c, from: c.from >= 0 ? c.from + base : 0 })));
    out.imports.push(...f.imports);
    out.heritage.push(...f.heritage.map((h) => ({ ...h, def: h.def >= 0 ? h.def + base : h.def })));
  }
  const template = source.replace(/<script\b[\s\S]*?<\/script>|<style\b[\s\S]*?<\/style>/g, (x) => x.replace(/[^\n]/g, " "));
  for (const m of template.matchAll(/<([A-Z][\w]*)[\s/>]/g)) out.calls.push({ name: m[1], line: template.slice(0, m.index!).split("\n").length, from: 0 });
  return out;
}

/** Base classes / interfaces named in a class header (not its body). */
const HERITAGE = /superclass|super_interfaces|class_heritage|extends|implements|base_list|base_clause|base_class_clause|delegation_specifier|inheritance_specifier|interfaces|class_interface_clause|superclasses|mixins/;
function heritage(n: N): string[] {
  const out: string[] = [];
  // Go: interfaces embedded in an interface (type Page interface { FileProvider; ... }), types embedded in a struct
  if (n.type === "type_spec") {
    const body = field(n, "type");
    for (const c of kids(body)) {
      if (c.type === "constraint_elem" || c.type === "type_elem") { const t = lastName(findDeep(c, ["type_identifier"])); if (t) out.push(t); }
      if (c.type === "field_declaration_list") for (const fd of kids(c)) if (fd.type === "field_declaration" && !field(fd, "name")) { const t = lastName(findDeep(fd, ["type_identifier"])); if (t) out.push(t); }
    }
    return [...new Set(out)];
  }
  const body = field(n, "body");
  const collect = (x: N) => {
    if (/^(type_identifier|identifier|constant|name|simple_identifier|scoped_type_identifier|qualified_name)$/.test(x.type)) { const t = lastName(x); if (t) out.push(t); return; }
    if (x.type === "keyword_argument" || x.type === "access_specifier" || x.type === "type_arguments") return;
    for (const c of kids(x)) collect(c);
  };
  for (const c of kids(n)) if (c !== body && HERITAGE.test(c.type)) collect(c);
  const sc = field(n, "superclasses") ?? field(n, "superclass");
  if (sc && !out.length) collect(sc);
  return [...new Set(out)];
}
