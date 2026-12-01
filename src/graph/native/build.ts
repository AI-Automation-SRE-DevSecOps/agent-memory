import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { extract, langOf, type Facts } from "./extract.js";
import { louvain } from "./louvain.js";
import { TEST_PATH, type GLink, type GNode, type GraphJson } from "../digest.js";

/**
 * The code graph, built by memory itself (no outside tool): tree-sitter parses each file locally (no LLM, nothing leaves the
 * machine), then definitions, imports, calls and base classes are linked across files, and Louvain groups the result into areas.
 *   nodes: files, definitions (class, function, method, interface, struct, ...), external packages
 *   links: contains, imports, calls, inherits; EXTRACTED = stated in the code, INFERRED = resolved by name (a guess, scored)
 * Incremental: what each file declares is cached by size + modification time, so only changed files are parsed again.
 */
export const ENGINE_VERSION = 12;

export interface BuildOpts { ignore: string[]; maxFiles: number; maxFileKb: number; timeoutSec: number; languages: string[] }
export interface BuildStats { files: number; parsed: number; cached: number; skipped: number; languages: Record<string, number>; ms: number; errors: string[] }

const SKIP_DIRS = new Set([".git", "node_modules", "dist", "build", "out", "target", "vendor", ".venv", "venv", "env", "__pycache__", ".next", ".nuxt",
  ".cache", "coverage", ".idea", ".vscode", ".terraform", ".gradle", "Pods", "bin", "obj", ".dart_tool", "site-packages", "bower_components", ".svelte-kit"]);

export class TooBig extends Error {}

const globRe = (g: string) => new RegExp("^" + g.split("**").map((p) => p.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, "[^/]*").replace(/\?/g, "[^/]")).join(".*") + "(/.*)?$");

/** Code files of a project: `git ls-files` (respects .gitignore) in a repo, otherwise a walk that skips build output and dependencies. */
export function listFiles(root: string, o: BuildOpts): { files: string[]; skipped: number } {
  let all: string[] = [];
  try {
    const top = execFileSync("git", ["-C", root, "rev-parse", "--show-toplevel"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    if (fs.realpathSync(top) !== fs.realpathSync(root)) throw new Error("not the top");
    all = execFileSync("git", ["-C", root, "ls-files", "-co", "--exclude-standard", "-z"], { encoding: "utf8", maxBuffer: 256 * 1024 * 1024, stdio: ["ignore", "pipe", "ignore"] })
      .split("\0").filter(Boolean).filter((f) => !f.split("/").some((p) => SKIP_DIRS.has(p)));
  } catch {
    const walk = (dir: string, rel: string) => {
      let ents: fs.Dirent[];
      try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
      for (const e of ents) {
        if (SKIP_DIRS.has(e.name) || e.name.startsWith(".")) continue;
        const r = rel ? `${rel}/${e.name}` : e.name;
        if (e.isDirectory()) walk(path.join(dir, e.name), r);
        else if (e.isFile()) all.push(r);
        if (all.length > o.maxFiles * 20) return;
      }
    };
    walk(root, "");
  }
  const ignore = o.ignore.map(globRe);
  const langs = new Set(o.languages);
  let skipped = 0;
  const files = all.filter((f) => {
    const l = langOf(f);
    if (!l || (langs.size && !langs.has(l.id))) return false;
    if (/\.min\.[a-z]+$|\.d\.ts$|\.pb\.go$|_pb2\.py$|\.generated\./.test(f) || ignore.some((re) => re.test(f))) { skipped++; return false; }
    return true;
  }).sort();
  if (files.length > o.maxFiles) throw new TooBig(`${files.length} code files (codegraph.max_files is ${o.maxFiles})`);
  return { files, skipped };
}

interface Cache { version: number; files: Record<string, { key: string; facts: Facts | null }> }

export async function buildGraph(root: string, store: string, o: BuildOpts): Promise<{ graph: GraphJson; stats: BuildStats }> {
  const started = Date.now();
  const { files, skipped } = listFiles(root, o);
  const cacheFile = path.join(store, "cache.json");
  let cache: Cache = { version: ENGINE_VERSION, files: {} };
  try { const c = JSON.parse(fs.readFileSync(cacheFile, "utf8")); if (c.version === ENGINE_VERSION) cache = c; } catch { /* fresh */ }
  const next: Cache = { version: ENGINE_VERSION, files: {} };
  const stats: BuildStats = { files: files.length, parsed: 0, cached: 0, skipped, languages: {}, ms: 0, errors: [] };
  const facts = new Map<string, Facts>();
  for (const f of files) {
    if (Date.now() - started > o.timeoutSec * 1000) throw new Error(`timed out after ${o.timeoutSec}s (codegraph.timeout_sec); ${stats.parsed} files parsed so far are cached for the next build`);
    let st: fs.Stats;
    try { st = fs.statSync(path.join(root, f)); } catch { stats.files--; continue; } // listed by git but deleted
    if (st.size > o.maxFileKb * 1024) { stats.skipped++; continue; }
    const key = `${st.size}:${Math.floor(st.mtimeMs)}`;
    let fx = cache.files[f]?.key === key ? cache.files[f].facts : undefined;
    if (fx === undefined) {
      const src = fs.readFileSync(path.join(root, f), "utf8");
      if (src.length > 2000 && src.split("\n").length < src.length / 1000) { stats.skipped++; next.files[f] = { key, facts: null }; continue; } // minified
      fx = await extract(f, src);
      stats.parsed++;
      if (fx?.error) stats.errors.push(`${f}: ${fx.error}`);
      // keep the cache current during a long build: a timeout doesn't lose the work done
      if (stats.parsed % 500 === 0) { next.files = { ...cache.files, ...next.files }; fs.mkdirSync(store, { recursive: true }); fs.writeFileSync(cacheFile, JSON.stringify(next)); }
    } else stats.cached++;
    if (!fx?.error) next.files[f] = { key, facts: fx ?? null }; // a failed parse is tried again next build
    if (fx) { facts.set(f, fx); stats.languages[fx.lang] = (stats.languages[fx.lang] ?? 0) + 1; }
  }
  fs.mkdirSync(store, { recursive: true });
  fs.writeFileSync(cacheFile, JSON.stringify(next));
  const graph = link(root, facts);
  let commit: string | undefined;
  try { commit = execFileSync("git", ["-C", root, "rev-parse", "HEAD"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim(); } catch { /* not git */ }
  graph.built_at_commit = commit;
  stats.ms = Date.now() - started;
  graph.stats = stats;
  return { graph, stats };
}

// ---------- linking ----------
/** Names too common to link by name alone across files (they would connect everything to everything). */
const TYPEY = /class|struct|interface|enum|object|trait|type|protocol|mixin|extension|record|module/;
/** Method names every library has (bytes.Buffer.WriteString, sync.Mutex.Lock, logger.Log): a call on a value with these names is never guessed. */
const VALUE_COMMON = new Set(("lock unlock rlock runlock writestring writebyte writerune write read readall readstring close flush string error errorf " +
  "len cap log logf printf println print sprintf name path type kind value key bytes unwrap is as with wait done del ok err " +
  "store loadorstore range seek stat sub fprintf tostring equals compareto hashcode clone copy iterator stream foreach getvalue setvalue " +
  "isempty isnotempty orelse orelsethrow ifpresent ispresent subscribe listen notify trigger on off once isdir modtime mode sys readdir readdirnames sync truncate").split(/\s+/));
const words = (s: string) => s.replace(/^[_$]+/, "").replace(/([a-z0-9])([A-Z])/g, "$1 $2").replace(/([A-Z])([A-Z][a-z])/g, "$1 $2").toLowerCase()
  .split(/[\s_$]+/).filter((w) => w.length >= 3 && !/^(impl|the|get|new|default|mock|fake|base|abstract|my)$/.test(w));
const COMMON = new Set(("get set put post run init main start stop map filter reduce forEach push pop shift log print println printf len append add " +
  "update delete remove format toString equals hashCode hash close open read write send emit then catch finally join split keys values items " +
  "parse stringify call apply bind next done resolve reject test describe it expect assert error warn info debug size length exists contains " +
  "load save create new build make handle handler render setup teardown clear reset value text json data result process execute invoke dispatch " +
  "find findAll first last sort trim replace match includes indexOf slice splice concat toArray toList collect sum min max abs floor ceil round " +
  "require import export use is has can should wait sleep sync async fetch request response next super constructor default Object String " +
  "Number Boolean Array Promise Error Date Math JSON Map Set List Dict").split(/\s+/));

function link(root: string, facts: Map<string, Facts>): GraphJson {
  const nodes: GNode[] = [];
  const links: GLink[] = [];
  const ids = new Set<string>();
  const defId = new Map<string, string[]>();  // file -> node id per def index
  const byName = new Map<string, string[]>();
  const fileDefs = new Map<string, Map<string, string[]>>();
  const nodeOf = new Map<string, GNode>();
  const add = (n: GNode) => { nodes.push(n); ids.add(n.id); nodeOf.set(n.id, n); };

  for (const [f, fx] of facts) {
    add({ id: f, label: path.basename(f), kind: "file", file_type: "file", source_file: f, line: 1, lang: fx.lang });
    const local = new Map<string, string[]>();
    const idsHere: string[] = [];
    fx.defs.forEach((d, i) => {
      const chain: string[] = [];
      for (let p = d.parent; p >= 0; p = fx.defs[p].parent) chain.unshift(fx.defs[p].name);
      if (d.container && !chain.length) chain.push(d.container);
      let id = `${f}#${[...chain, d.name].join(".")}`;
      if (ids.has(id)) id += `~${d.line}`;
      const callable = /function|method/.test(d.kind);
      add({ id, label: callable ? `${d.name}()` : d.name, name: d.name, kind: d.kind, file_type: "code", source_file: f, line: d.line, ...(d.container ? { container: d.container } : {}) });
      idsHere[i] = id;
      local.set(d.name, [...(local.get(d.name) ?? []), id]);
      byName.set(d.name, [...(byName.get(d.name) ?? []), id]);
    });
    defId.set(f, idsHere);
    fileDefs.set(f, local);
  }

  const seen = new Map<string, GLink>();
  const edge = (source: string, target: string, relation: string, confidence: "EXTRACTED" | "INFERRED", line?: number, score = confidence === "EXTRACTED" ? 1 : 0.6) => {
    if (source === target) return;
    const k = `${source}\0${target}\0${relation}`;
    const old = seen.get(k);
    if (old) { old.weight = Number(old.weight ?? 1) + 1; return; }
    const l: GLink = { source, target, relation, confidence, confidence_score: score, weight: 1, ...(line ? { source_location: `L${line}` } : {}) };
    seen.set(k, l); links.push(l);
  };

  // contains: file -> top-level definitions, definition -> nested ones; methods declared outside their type (Go receivers, Rust impl, C++ A::m)
  for (const [f, fx] of facts) {
    const here = defId.get(f)!;
    fx.defs.forEach((d, i) => {
      if (d.parent >= 0) edge(here[d.parent], here[i], "contains", "EXTRACTED", d.line);
      else if (d.container) {
        const owner = (fileDefs.get(f)!.get(d.container) ?? sameDir(f, d.container)).find((x) => /class|struct|interface|enum|type/.test(String(nodeOf.get(x)?.kind)));
        edge(owner ?? f, here[i], "contains", "EXTRACTED", d.line);
      } else edge(f, here[i], "contains", "EXTRACTED", d.line);
    });
  }
  function sameDir(f: string, name: string): string[] {
    const dir = path.dirname(f);
    return (byName.get(name) ?? []).filter((x) => path.dirname(String(nodeOf.get(x)?.source_file)) === dir);
  }

  // imports
  const R = resolver(root, facts, byName, nodeOf);
  const imported = new Map<string, Set<string>>();
  for (const [f, fx] of facts) {
    const set = new Set<string>();
    for (const im of fx.imports) {
      const r = R(f, fx, im.spec);
      if (r.files.length) for (const t of r.files) { if (t !== f) { edge(f, t, "imports", "EXTRACTED", im.line); set.add(t); } }
      else if (r.external) {
        const id = `ext:${r.external}`;
        if (!ids.has(id)) add({ id, label: r.external, kind: "external", file_type: "external" });
        edge(f, id, "imports", "EXTRACTED", im.line);
      }
      for (const d of r.defs) set.add(String(nodeOf.get(d)?.source_file));
    }
    imported.set(f, set);
  }

  // calls and base classes, resolved by name: this file, then imported files, then the same folder (Go package), then one unique match anywhere
  const resolveName = (f: string, fx: Facts, name: string, from: number, self: boolean): { ids: string[]; conf: "EXTRACTED" | "INFERRED" } => {
    // h.service.Login() inside Handler.Login is not a call to itself: the caller is never its own target
    const me = from >= 0 ? defId.get(f)![from] : null;
    const local = (fileDefs.get(f)!.get(name) ?? []).filter((x) => x !== me);
    if (self && from >= 0) {
      let cls = from;
      while (cls >= 0 && !/class|struct|interface|module/.test(fx.defs[cls].kind)) cls = fx.defs[cls].parent;
      const owner = cls >= 0 ? defId.get(f)![cls] : null;
      const mine = local.filter((x) => owner && x.startsWith(owner.replace(/~\d+$/, "") + "."));
      if (mine.length) return { ids: mine, conf: "EXTRACTED" };
      const cont = fx.defs[from].container;
      if (cont) { const m = local.filter((x) => nodeOf.get(x)?.container === cont); if (m.length) return { ids: m, conf: "EXTRACTED" }; }
    }
    if (local.length) return { ids: local.slice(0, 1), conf: "EXTRACTED" };
    const all = (byName.get(name) ?? []).filter((x) => x !== me);
    if (!all.length) return { ids: [], conf: "INFERRED" };
    const imp = imported.get(f)!;
    const viaImport = all.filter((x) => imp.has(String(nodeOf.get(x)?.source_file)));
    if (viaImport.length) return { ids: viaImport.slice(0, 2), conf: "EXTRACTED" };
    // the same folder: a Go package, a Terraform module, a Kubernetes overlay share names without importing them
    const here = all.filter((x) => path.dirname(String(nodeOf.get(x)?.source_file)) === path.dirname(f));
    if (here.length === 1 || (here.length && /^(go|terraform|kubernetes|compose|sql)$/.test(fx.lang))) return { ids: here.slice(0, 1), conf: /^(go|terraform)$/.test(fx.lang) ? "EXTRACTED" : "INFERRED" };
    if ((COMMON.has(name) && !/[/.]/.test(name)) || name.length < 3) return { ids: [], conf: "INFERRED" };
    const sameLang = all.filter((x) => facts.get(String(nodeOf.get(x)?.source_file))?.lang === fx.lang || sameFamily(fx.lang, facts.get(String(nodeOf.get(x)?.source_file))?.lang));
    return sameLang.length === 1 ? { ids: sameLang, conf: "INFERRED" } : { ids: [], conf: "INFERRED" };
  };
  // a call made ON something (pkg.F(), Type.m(), value.m()): resolved by what it is made on, never by the name alone
  const typesByName = new Set(nodes.filter((n) => TYPEY.test(String(n.kind))).map((n) => String(n.name)));
  // base type -> the types that extend / implement it (from class headers; Go interfaces are implicit and not listed)
  const implementers = new Map<string, Set<string>>();
  const basesOf = new Map<string, Set<string>>();
  for (const [, fx] of facts) for (const h of fx.heritage) for (const raw of h.names) {
    const [own, base] = raw.includes(":") ? raw.split(":") : [h.def >= 0 ? fx.defs[h.def]?.name : null, raw];
    if (own && base) {
      (implementers.get(base) ?? implementers.set(base, new Set()).get(base)!).add(own);
      (basesOf.get(own) ?? basesOf.set(own, new Set()).get(own)!).add(base);
    }
  }
  const tail = (id: string) => id.replace(/~\d+$/, "").split("#").pop() ?? "";
  const containerOf = (id: string) => String(nodeOf.get(id)?.container ?? tail(id).split(".").slice(-2, -1)[0] ?? "");
  const isMember = (id: string) => !!nodeOf.get(id)?.container || tail(id).includes(".");
  const notTest = (ids: string[]) => { const real = ids.filter((x) => !TEST_PATH.test(String(nodeOf.get(x)?.source_file ?? ""))); return real.length ? real : ids; };
  const near = (f: string, ids: string[]) => {
    const tiers = [(x: string) => nodeOf.get(x)?.source_file === f, (x: string) => imported.get(f)!.has(String(nodeOf.get(x)?.source_file)),
      (x: string) => path.dirname(String(nodeOf.get(x)?.source_file)) === path.dirname(f)];
    for (const t of tiers) { const h = ids.filter(t); if (h.length) return h; }
    return ids;
  };
  type Res = { ids: string[]; conf: "EXTRACTED" | "INFERRED"; score?: number };
  const none: Res = { ids: [], conf: "INFERRED" };
  const resolveCall = (f: string, fx: Facts, c: Facts["calls"][number]): Res => {
    if (c.tref) { // a type used here: only this project's types, the nearest one when several share the name
      const me = c.from >= 0 ? defId.get(f)![c.from] : null;
      const ts = (byName.get(c.name) ?? []).filter((x) => x !== me && TYPEY.test(String(nodeOf.get(x)?.kind)) && !(me ?? "").startsWith(x + "."));
      if (!ts.length) return none;
      const n = near(f, ts);
      return n.length <= 2 ? { ids: n, conf: n === ts || ts.length === 1 ? "EXTRACTED" : "INFERRED", score: 0.9 } : none;
    }
    if (!c.recv) return resolveName(f, fx, c.name, c.from, !!c.self);
    const me = c.from >= 0 ? defId.get(f)![c.from] : null;
    const all = (byName.get(c.name) ?? []).filter((x) => x !== me);
    if (!all.length) return none;
    const recv = c.recv;
    const simple = /^[A-Za-z_$][\w$]*$/.test(recv);
    // 1. an import: strings.ToLower (outside package: no link), helpers.Clean (only into that package)
    const spec = simple && fx.binds && Object.hasOwn(fx.binds, recv) ? String(fx.binds[recv]) : undefined; // own keys only: a variable named "constructor" is not an import
    if (spec) {
      const r = R(f, fx, spec);
      const files = new Set([...r.files, ...r.defs.map((d) => String(nodeOf.get(d)?.source_file))]);
      if (!files.size) return none;
      const dirs = fx.lang === "go" ? new Set([...files].map((x) => path.dirname(x))) : null;
      const hit = all.filter((x) => { const sf = String(nodeOf.get(x)?.source_file); return files.has(sf) || !!dirs?.has(path.dirname(sf)); });
      return hit.length ? { ids: notTest(hit).slice(0, 2), conf: "EXTRACTED" } : none;
    }
    // 2. a type: UserService.create(), Foo::bar(), Config().load()
    const last = recv.split(/\.|::|->/).pop()!.replace(/\(.*$/, "");
    const typeName = simple ? recv : /^[A-Za-z_$][\w$]*\(.*\)$/.test(recv) ? last : null;
    if (typeName && typesByName.has(typeName)) {
      const hit = all.filter((x) => containerOf(x) === typeName);
      if (hit.length) return { ids: notTest(near(f, hit)).slice(0, 2), conf: "EXTRACTED" };
      if (simple) return none; // a method of that type we don't have (inherited, or a type from a library)
    }
    // 3. a value whose declared type we read (var h *HugoSites; final AuthRemoteDataSource _remote): that type's method,
    //    or the method of a class implementing it; a type from a library: no link
    if (c.rtype) {
      const [q, T] = c.rtype.includes(".") ? c.rtype.split(".") : [null, c.rtype];
      if (q && fx.binds && Object.hasOwn(fx.binds, q)) {
        const r = R(f, fx, String(fx.binds[q]));
        if (!r.files.length && !r.defs.length) return none; // bytes.Buffer, *sql.DB: outside the project
      }
      if (!typesByName.has(T)) return q || /^[A-Z]/.test(T) ? none : resolveValue(f, c, all, last);
      // the type itself, then what it embeds / extends (Go: Page embeds FileProvider, which declares File())
      const seenT = new Set<string>();
      let level = [T];
      for (let d = 0; d < 5 && level.length; d++) {
        const own = all.filter((x) => level.includes(containerOf(x)));
        if (own.length) return { ids: notTest(near(f, own)).slice(0, 2), conf: "INFERRED", score: 0.9 };
        level.forEach((t) => seenT.add(t));
        level = level.flatMap((t) => [...(basesOf.get(t) ?? [])]).filter((t) => !seenT.has(t));
      }
      const impl = implementers.get(T);
      const sub = impl ? all.filter((x) => impl.has(containerOf(x))) : [];
      if (sub.length) return { ids: notTest(near(f, sub)).slice(0, 3), conf: "INFERRED", score: 0.8 };
      return resolveValue(f, c, all, T);
    }
    return resolveValue(f, c, all, last);
  };
  /** repository.save(x) where repository is this project's IMovieJpaRepository but save() comes from a library base (CrudRepository):
   *  the call still goes into that type, so link the caller to the type. */
  const libraryMethodOf = (f: string, c: Facts["calls"][number]): Res => {
    if (!c.rtype) return none;
    const T = c.rtype.split(".").pop()!;
    if (!typesByName.has(T) || (byName.get(c.name) ?? []).some((x) => containerOf(x) === T)) return none;
    const ts = (byName.get(T) ?? []).filter((x) => TYPEY.test(String(nodeOf.get(x)?.kind)));
    const n = near(f, ts);
    return n.length === 1 ? { ids: n, conf: "INFERRED", score: 0.8 } : none;
  };
  const resolveCall2 = (f: string, fx: Facts, c: Facts["calls"][number]): Res => {
    const r = resolveCall(f, fx, c);
    return r.ids.length || c.tref ? r : libraryMethodOf(f, c);
  };
  // a call on a value of unknown type: only an unambiguous method (or one named like the variable), marked INFERRED
  const resolveValue = (f: string, c: Facts["calls"][number], all: string[], last: string): Res => {
    if (c.name.length < 3 || COMMON.has(c.name) || VALUE_COMMON.has(c.name.toLowerCase())) return none;
    const methods = all.filter(isMember);
    if (!methods.length) return none;
    const want = words(last);
    const named = want.length ? methods.filter((x) => { const cw = words(containerOf(x)); return want.every((w) => cw.some((c2) => c2.startsWith(w))); }) : [];
    if (named.length) return { ids: notTest(near(f, named)).slice(0, 3), conf: "INFERRED", score: 0.7 };
    if (methods.length === 1) return { ids: methods, conf: "INFERRED" };
    const here = methods.filter((x) => nodeOf.get(x)?.source_file === f);
    return here.length === 1 ? { ids: here, conf: "INFERRED", score: 0.5 } : none;
  };
  for (const [f, fx] of facts) {
    const here = defId.get(f)!;
    for (const c of fx.calls) {
      const r = resolveCall2(f, fx, c);
      const from = c.from >= 0 ? here[c.from] : f;
      for (const t of r.ids) edge(from, t, c.rel ?? "calls", r.conf, c.line, r.score ?? (r.conf === "INFERRED" ? 0.6 : 1));
    }
    for (const h of fx.heritage) {
      for (const raw of h.names) {
        // Rust "Type:Trait" from `impl Trait for Type`
        const [own, base] = raw.includes(":") ? raw.split(":") : [null, raw];
        const src = own ? (fileDefs.get(f)!.get(own) ?? sameDir(f, own))[0] : here[h.def];
        if (!src) continue;
        const r = resolveName(f, fx, base, -1, false);
        for (const t of r.ids.filter((x) => x !== src)) edge(src, t, "inherits", r.conf, undefined, r.conf === "INFERRED" ? 0.6 : 1);
      }
    }
  }

  // dispatch: a call to an interface / base method may run any implementation. Link the interface method to each implementing
  // method, so a path goes caller -> interface -> implementation, and `affected` of an implementation reaches the interface's callers.
  // Declared (implements / extends) is EXTRACTED; Go's implicit interfaces (the type has every method of the interface) INFERRED.
  // methods per type NODE (two packages may both have an AuthService: an interface in one, a struct in the other)
  const typeNodes = new Map<string, GNode[]>();
  for (const n of nodes) if (TYPEY.test(String(n.kind))) (typeNodes.get(String(n.name)) ?? typeNodes.set(String(n.name), []).get(String(n.name))!).push(n);
  const ownerType = (m: GNode): string | null => {
    const ts = typeNodes.get(containerOf(m.id)) ?? [];
    const f = String(m.source_file);
    const t = ts.find((x) => x.source_file === f) ?? ts.find((x) => path.dirname(String(x.source_file)) === path.dirname(f)) ?? (ts.length === 1 ? ts[0] : null);
    return t?.id ?? null;
  };
  const methodsOf = new Map<string, Map<string, string>>();
  for (const n of nodes) if (/method/.test(String(n.kind))) {
    const t = ownerType(n);
    if (t) (methodsOf.get(t) ?? methodsOf.set(t, new Map()).get(t)!).set(String(n.name), n.id);
  }
  const pairs: [string, string, "EXTRACTED" | "INFERRED"][] = [];
  for (const [base, subs] of implementers) for (const sub of subs)
    for (const b of typeNodes.get(base) ?? []) for (const s2 of typeNodes.get(sub) ?? []) pairs.push([b.id, s2.id, "EXTRACTED"]);
  const typesWith = new Map<string, Set<string>>();
  for (const [t, ms] of methodsOf) for (const m of ms.keys()) (typesWith.get(m) ?? typesWith.set(m, new Set()).get(m)!).add(t);
  for (const I of nodes) {
    if (I.kind !== "interface" || facts.get(String(I.source_file))?.lang !== "go") continue;
    const need = [...(methodsOf.get(I.id)?.keys() ?? [])];
    if (!need.length) continue;
    const rare = [...need].sort((a, b) => (typesWith.get(a)?.size ?? 0) - (typesWith.get(b)?.size ?? 0))[0];
    const impl = [...(typesWith.get(rare) ?? [])].filter((t) => t !== I.id && nodeOf.get(t)?.kind !== "interface" && need.every((m) => methodsOf.get(t)!.has(m)));
    if (impl.length > 25) continue; // a one-method interface everything has (Name(), String()): says nothing
    for (const t of impl) pairs.push([I.id, t, "INFERRED"]);
  }
  for (const [b, sub, conf] of pairs) for (const [m, id] of methodsOf.get(b) ?? []) {
    const impl = methodsOf.get(sub)?.get(m);
    if (impl) edge(id, impl, "dispatches", conf, undefined, conf === "EXTRACTED" ? 1 : 0.8);
  }

  // Kubernetes: a Service selects the workloads whose labels match its selector (any file; the same folder first)
  const workloads = [...facts].flatMap(([f, fx]) => (fx.k8s?.workloads ?? []).map((w) => ({ id: defId.get(f)![w.def], dir: path.dirname(f), labels: w.labels })));
  for (const [f, fx] of facts) for (const s of fx.k8s?.services ?? []) {
    if (!s.selector.length) continue;
    const hits = workloads.filter((w) => s.selector.every((x) => w.labels.includes(x)));
    const near = hits.filter((w) => w.dir === path.dirname(f));
    for (const w of (near.length ? near : hits).slice(0, 5)) edge(defId.get(f)![s.def], w.id, "uses", "INFERRED", fx.defs[s.def].line, 0.8);
  }

  // areas: Louvain over the project's own nodes (external packages left out)
  const inner = nodes.filter((n) => n.kind !== "external");
  const index = new Map(inner.map((n, i) => [n.id, i]));
  const es: [number, number, number][] = [];
  for (const l of links) { const a = index.get(String(l.source)), b = index.get(String(l.target)); if (a !== undefined && b !== undefined) es.push([a, b, l.relation === "contains" ? 1 : Number(l.weight ?? 1)]); }
  const comm = louvain(inner.length, es);
  inner.forEach((n, i) => { n.community = comm[i]; });
  nameAreas(nodes);
  return { directed: true, engine: "agent-memory", engine_version: ENGINE_VERSION, nodes, links };
}

const FAMILY: Record<string, string> = { typescript: "js", tsx: "js", javascript: "js", vue: "js", svelte: "js", c: "c", cpp: "c", objc: "c",
  kotlin: "jvm", java: "jvm", scala: "jvm", groovy: "jvm", ocaml: "ml", rescript: "ml", kubernetes: "deploy", compose: "deploy", dockerfile: "deploy" };
const sameFamily = (a?: string, b?: string) => !!a && !!b && FAMILY[a] !== undefined && FAMILY[a] === FAMILY[b];

/** Name each area after the folder most of its nodes are in (and its biggest file when one folder has several areas). */
export function nameAreas(nodes: GNode[]) {
  const by = new Map<number, GNode[]>();
  for (const n of nodes) if (typeof n.community === "number") by.set(n.community, [...(by.get(n.community) ?? []), n]);
  const used = new Map<string, number>();
  for (const [c, ns] of [...by].sort((a, b) => b[1].length - a[1].length)) {
    const top = (f: (n: GNode) => string) => { const m = new Map<string, number>(); for (const n of ns) { const k = f(n); m.set(k, (m.get(k) ?? 0) + 1); } return [...m].sort((a, b) => b[1] - a[1])[0]?.[0] ?? "."; };
    const dir = top((n) => (n.repo ? `${n.repo}:` : "") + shortDir(path.dirname(String(n.source_file ?? ".")) || "."));
    // the same folder name twice (e.g. a copy of the code under BACKUP/): add where the paths start
    const head = top((n) => String(n.source_file ?? "").split("/").slice(0, 2).join("/"));
    let name = dir;
    if (used.has(name)) name = `${head}: ${dir}`;
    if (used.has(name)) name = `${dir} #${(used.get(dir) ?? 0) + 1}`;
    used.set(dir, (used.get(dir) ?? 0) + 1);
    used.set(name, 1);
    for (const n of ns) n.community_name = name;
    void c;
  }
}

/** src/main/java/com/acme/users/entities -> .../users/entities: the end of a deep path is the part that names it. */
export const shortDir = (d: string) => { const p = d.split("/"); return p.length > 3 ? `.../${p.slice(-2).join("/")}` : d; };

// ---------- import resolution ----------
type Resolved = { files: string[]; defs: string[]; external?: string };

function resolver(root: string, facts: Map<string, Facts>, byName: Map<string, string[]>, nodeOf: Map<string, GNode>) {
  const files = [...facts.keys()];
  const fileSet = new Set(files);
  const byDir = new Map<string, string[]>();
  for (const f of files) byDir.set(path.dirname(f), [...(byDir.get(path.dirname(f)) ?? []), f]);
  // fully qualified names: package.Class (Java, Kotlin, Scala, C#, PHP namespaces), Elixir modules
  const fqn = new Map<string, string>();
  for (const [f, fx] of facts) for (const d of fx.defs) {
    if (d.parent >= 0 || !/class|interface|struct|enum|module/.test(d.kind)) continue;
    if (fx.pkg) fqn.set(`${fx.pkg}.${d.name}`.replace(/\\/g, "."), f);
    if (d.kind === "module") fqn.set(d.name, f);
  }
  const read = (f: string) => { try { return fs.readFileSync(path.join(root, f), "utf8"); } catch { return ""; } };
  const goModule = /^module\s+(\S+)/m.exec(read("go.mod"))?.[1];
  const pkgFile = new Map<string, string>(); // Perl packages (A::B) -> file
  for (const [f, fx] of facts) if (fx.pkg && fx.lang === "perl") pkgFile.set(fx.pkg, f);
  const dartName = /^name:\s*(\S+)/m.exec(read("pubspec.yaml"))?.[1];
  const tryPaths = (base: string, exts: string[]) => {
    const b = path.posix.normalize(base).replace(/^\.\//, "");
    for (const e of exts) if (fileSet.has(b + e)) return [b + e];
    return [];
  };
  const suffix = (p: string, exts: string[]) => {
    const want = p.replace(/^\/+/, "");
    for (const e of exts) {
      const hits = files.filter((f) => f === want + e || f.endsWith("/" + want + e));
      if (hits.length) return hits.slice(0, 3);
    }
    return [];
  };
  const JS_EXT = ["", ".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", "/index.ts", "/index.tsx", "/index.js", "/index.jsx"];

  return (from: string, fx: Facts, spec: string): Resolved => {
    const dir = path.posix.dirname(from);
    const none = (external: string | undefined): Resolved => ({ files: [], defs: [], external });
    switch (fx.lang) {
      case "typescript": case "tsx": case "javascript": case "vue": case "svelte": {
        if (spec.startsWith(".") || spec.startsWith("/")) {
          const base = spec.startsWith("/") ? spec.slice(1) : path.posix.join(dir, spec);
          const hit = tryPaths(base, JS_EXT).concat(tryPaths(base.replace(/\.(m?js|cjs|jsx)$/, ""), JS_EXT));
          return hit.length ? { files: [hit[0]], defs: [] } : none(undefined);
        }
        const alias = /^(@|~|#)\/(.*)$/.exec(spec);
        if (alias) { const hit = tryPaths(`src/${alias[2]}`, JS_EXT).concat(tryPaths(alias[2], JS_EXT)); if (hit.length) return { files: [hit[0]], defs: [] }; }
        const pkg = spec.startsWith("@") ? spec.split("/").slice(0, 2).join("/") : spec.split("/")[0];
        return none(pkg);
      }
      case "python": {
        const m = /^(\.*)(.*)$/.exec(spec)!;
        const rel = m[2].replace(/\./g, "/");
        if (m[1]) {
          let base = dir;
          for (let i = 1; i < m[1].length; i++) base = path.posix.dirname(base);
          const hit = tryPaths(path.posix.join(base, rel), [".py", "/__init__.py"]);
          return hit.length ? { files: hit, defs: [] } : none(undefined);
        }
        const hit = tryPaths(rel, [".py", "/__init__.py"]).concat(suffix(rel, [".py", "/__init__.py"]));
        return hit.length ? { files: [hit[0]], defs: [] } : none(spec.split(".")[0]);
      }
      case "go": {
        if (goModule && (spec === goModule || spec.startsWith(goModule + "/"))) {
          const d = spec.slice(goModule.length).replace(/^\//, "") || ".";
          return { files: (byDir.get(d) ?? []).filter((f) => f.endsWith(".go")).slice(0, 30), defs: [] };
        }
        return none(spec);
      }
      case "java": case "kotlin": case "scala": case "c_sharp": case "php": case "elixir": case "groovy": {
        const s = spec.replace(/\\/g, ".").replace(/^\./, "");
        if (s.endsWith(".*")) {
          const pkg = s.slice(0, -2);
          const hit = [...facts].filter(([, x]) => x.pkg?.replace(/\\/g, ".") === pkg).map(([f]) => f);
          return hit.length ? { files: hit.slice(0, 30), defs: [] } : none(pkg.split(".").slice(0, 2).join("."));
        }
        const f = fqn.get(s);
        if (f) return { files: [f], defs: [] };
        if (fx.lang === "c_sharp") { // using a namespace: every file in it
          const hit = [...facts].filter(([, x]) => x.pkg === s).map(([p]) => p);
          if (hit.length) return { files: hit.slice(0, 30), defs: [] };
        }
        const last = s.split(".").pop()!;
        const classes = (byName.get(last) ?? []).filter((x) => /class|interface|struct|enum|module/.test(String(nodeOf.get(x)?.kind)));
        if (classes.length === 1) return { files: [String(nodeOf.get(classes[0])?.source_file)], defs: classes };
        if (fx.lang === "php") { const hit = suffix(s.replace(/\./g, "/"), [".php"]); if (hit.length) return { files: [hit[0]], defs: [] }; }
        return none(s.split(".").slice(0, fx.lang === "elixir" ? 1 : 2).join("."));
      }
      case "rust": {
        if (spec.startsWith("mod:")) { const n = spec.slice(4); const hit = tryPaths(path.posix.join(dir, n), [".rs", "/mod.rs"]); return hit.length ? { files: hit, defs: [] } : none(undefined); }
        const parts = spec.split("::");
        let base: string | null = null;
        if (parts[0] === "crate") base = files.some((f) => f.startsWith("src/")) ? "src" : ".";
        else if (parts[0] === "self") base = dir;
        else if (parts[0] === "super") base = path.posix.dirname(dir);
        if (base === null) return none(parts[0]);
        const rest = parts.slice(1);
        for (let k = rest.length; k > 0; k--) {
          const hit = tryPaths(path.posix.join(base, ...rest.slice(0, k)), [".rs", "/mod.rs"]);
          if (hit.length) return { files: hit, defs: [] };
        }
        return none(undefined);
      }
      case "c": case "cpp": case "objc": {
        const hit = tryPaths(path.posix.join(dir, spec), [""]).concat(tryPaths(spec, [""]), suffix(spec, [""]));
        return hit.length ? { files: [hit[0]], defs: [] } : none(spec);
      }
      case "ruby": {
        const hit = tryPaths(path.posix.join(dir, spec), [".rb", ""]).concat(tryPaths(`lib/${spec}`, [".rb"]), suffix(spec, [".rb"]));
        return hit.length ? { files: [hit[0]], defs: [] } : none(spec.split("/")[0]);
      }
      case "dart": {
        const pk = /^package:([^/]+)\/(.*)$/.exec(spec);
        if (pk) { if (pk[1] === dartName) { const hit = tryPaths(`lib/${pk[2]}`, [""]); if (hit.length) return { files: hit, defs: [] }; } return none(pk[1]); }
        if (spec.startsWith("dart:")) return none(spec);
        const hit = tryPaths(path.posix.join(dir, spec), [""]);
        return hit.length ? { files: hit, defs: [] } : none(undefined);
      }
      case "bash": case "lua": {
        const p = spec.replace(/\./g, fx.lang === "lua" ? "/" : ".");
        const hit = tryPaths(path.posix.join(dir, spec), [""]).concat(tryPaths(p, [".lua", ".sh", ""]), suffix(p, [".lua", ".sh"]));
        return hit.length ? { files: [hit[0]], defs: [] } : none(fx.lang === "lua" ? spec : undefined);
      }
      case "terraform": {
        if (/^\.\.?\//.test(spec)) {
          const d = path.posix.normalize(path.posix.join(dir, spec)).replace(/\/$/, "");
          const hit = (byDir.get(d) ?? []).filter((x) => x.endsWith(".tf"));
          return hit.length ? { files: hit.slice(0, 30), defs: [] } : none(undefined);
        }
        return none(spec.replace(/^(git::|github\.com\/|registry\.terraform\.io\/)/, "").split("?")[0].split("//")[0]);
      }
      case "kubernetes": case "compose": case "dockerfile":
        return none(spec.replace(/^image:/, ""));
      case "protobuf": case "graphql": case "makefile": case "solidity": case "zig": case "r": case "powershell": {
        const p = spec.replace(/\\/g, "/");
        const hit = tryPaths(path.posix.join(dir, p), ["", ".R", ".r", ".ps1", ".psm1"]).concat(tryPaths(p, [""]), suffix(p, [""]));
        return hit.length ? { files: [hit[0]], defs: [] } : none(/[/.]/.test(p) && !/^[\w-]+$/.test(p) ? undefined : p);
      }
      case "ocaml": case "rescript": case "elisp": {
        const base = fx.lang === "elisp" ? spec : spec.replace(/^./, (c) => c.toLowerCase());
        const hit = suffix(base, [".ml", ".res", ".el"]).concat(suffix(spec, [".ml", ".res"]));
        return hit.length ? { files: [hit[0]], defs: [] } : none(spec);
      }
      case "perl": {
        const f = pkgFile.get(spec);
        return f ? { files: [f], defs: [] } : none(spec.split("::")[0]);
      }
      default: return none(spec);
    }
  };
}
