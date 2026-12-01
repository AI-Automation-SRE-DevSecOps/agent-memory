import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import { hasManifest } from "../core/scope.js";
import { slug } from "../core/paths.js";
import { codeFiles } from "./store.js";

/**
 * A folder that is not itself a git repo but holds several projects ("parts"): which parts belong together?
 * Nothing here is certain, so the result is a suggestion shown to the user, who decides (mem project kind ...).
 * A git repo (monorepo included) is never asked about: it is one project with one graph.
 */
export interface Part { name: string; tag: string; dir: string; git: boolean; stack: string[]; names: string[] }
export interface Link { a: string; b: string; kind: string; weight: number; detail: string }
export interface Endpoint { caller: string; callerFile: string; callerLine?: number; server: string; serverFile: string; serverLine?: number; route: string; method?: string; handler?: string }
export interface Detection { root: string; parts: Part[]; links: Link[]; endpoints: Endpoint[]; groups: string[][]; suggest: "system" | "workspace" | "mixed"; at: string }

const SKIP = new Set(["node_modules", "dist", "build", "out", "target", "vendor", "venv", ".venv", "__pycache__", "coverage"]);

/** Parts: sub-folders (up to maxDepth deep) that are a git repo or have a project file. A part's own sub-folders are not looked at. */
export function findParts(root: string, maxDepth = 2): Part[] {
  const out: Part[] = [];
  const visit = (dir: string, depth: number) => {
    let ents: fs.Dirent[];
    try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of ents.sort((a, b) => (a.name < b.name ? -1 : 1))) {
      if (!e.isDirectory() || e.name.startsWith(".") || SKIP.has(e.name)) continue;
      const p = path.join(dir, e.name);
      const git = fs.existsSync(path.join(p, ".git"));
      if (git || hasManifest(p)) {
        const rel = path.relative(root, p);
        out.push({ name: rel, tag: slug(rel), dir: p, git, stack: stackOf(p), names: namesOf(p) });
      } else if (depth < maxDepth) visit(p, depth + 1);
    }
  };
  visit(root, 1);
  return out;
}

const read = (f: string, max = 512 * 1024) => { try { const s = fs.statSync(f); return s.size > max ? "" : fs.readFileSync(f, "utf8"); } catch { return ""; } };

function stackOf(dir: string): string[] {
  const has = (f: string) => fs.existsSync(path.join(dir, f));
  let files: string[] = [];
  try { files = fs.readdirSync(dir); } catch { /* none */ }
  const s: string[] = [];
  if (has("package.json")) s.push("node");
  if (has("pyproject.toml") || has("requirements.txt") || has("setup.py")) s.push("python");
  if (has("go.mod")) s.push("go");
  if (has("pom.xml") || has("build.gradle") || has("build.gradle.kts")) s.push("jvm");
  if (has("Cargo.toml")) s.push("rust");
  if (has("pubspec.yaml")) s.push("flutter");
  if (has("Podfile") || has("Package.swift")) s.push("ios");
  if (has("Chart.yaml")) s.push("helm");
  if (files.some((f) => f.endsWith(".tf"))) s.push("terraform");
  if (has("Dockerfile")) s.push("docker");
  if (s.length) return s;
  // no project file: guess from the most common code file types
  const LANG: Record<string, string> = { py: "python", go: "go", java: "jvm", kt: "jvm", ts: "node", tsx: "node", js: "node", jsx: "node", rs: "rust", rb: "ruby",
    php: "php", cs: "dotnet", swift: "ios", dart: "flutter", tf: "terraform", sh: "shell", yaml: "yaml", yml: "yaml" };
  const count = new Map<string, number>();
  for (const f of codeFiles(dir, 300, /\.[a-z]+$/i)) { const l = LANG[path.extname(f).slice(1).toLowerCase()]; if (l) count.set(l, (count.get(l) ?? 0) + 1); }
  return [...count].sort((a, b) => b[1] - a[1]).slice(0, 2).map((x) => x[0]);
}

/** Names other parts could use to refer to this one: its folder name, package name, Go module path. */
function namesOf(dir: string): string[] {
  const n = new Set<string>([path.basename(dir)]);
  try { const j = JSON.parse(read(path.join(dir, "package.json")) || "{}"); if (typeof j.name === "string") n.add(j.name); } catch { /* not json */ }
  const py = /^\s*name\s*=\s*["']([^"']+)/m.exec(read(path.join(dir, "pyproject.toml")));
  if (py) n.add(py[1]);
  const mod = /^module\s+(\S+)/m.exec(read(path.join(dir, "go.mod")));
  if (mod) n.add(mod[1]);
  return [...n].filter((x) => x.length >= 3 && !GENERIC.has(x.toLowerCase()));
}
const GENERIC = new Set(["app", "api", "web", "src", "lib", "core", "common", "shared", "utils", "server", "client", "main", "test", "tests", "docs", "service", "frontend", "backend"]);
/** Infrastructure that config files name as hosts (kafka:9092, redis:6379): a folder named like one is not what the config points at. */
const INFRA = new Set(["kafka", "zookeeper", "redis", "postgres", "postgresql", "mysql", "mariadb", "mongo", "mongodb", "elasticsearch", "opensearch", "kibana",
  "rabbitmq", "nats", "nginx", "traefik", "envoy", "prometheus", "grafana", "loki", "tempo", "jaeger", "otel", "localstack", "minio", "vault", "consul", "etcd", "memcached", "cassandra", "keycloak"]);

// ---------- API routes (served) and HTTP calls (made) ----------
/** "/api/users/:id?x=1" -> ["api","users","*"]; null if nothing literal is left. */
export function normPath(p: string): string[] | null {
  // drop what comes before the path: scheme + host, or a base-URL variable (${API}, $base, {{base}}, + BASE + )
  let s = p.trim().replace(/^https?:\/\/[^/]*/, "").replace(/^(\$\{[^}]*\}|\$\w+|\{\{[^}]*\}\}|[A-Za-z_][\w.]*\s*\+\s*)/, "").split(/[?#]/)[0];
  s = s.replace(/\$\{[^}]*\}|\$\w+|\{[^}]*\}|<[^>]*>|\[[^\]]*\]|:[A-Za-z_]\w*|%[sd]/g, "*");
  const segs = s.split("/").filter(Boolean).map((x) => x.toLowerCase());
  return segs.some((x) => x !== "*" && /[a-z]/.test(x)) ? segs : null;
}
/** A call matches a route when the route's segments equal the end of the call's (a router may be mounted under a prefix). */
const COMMON = new Set(["api", "v1", "v2", "v3", "health", "healthz", "ready", "readyz", "live", "livez", "metrics", "ping", "status", "version", "info", "index", "login", "logout", "static", "assets", "graphql", "docs", "swagger"]);
function matches(call: string[], route: string[]): boolean {
  // a route made only of common words (/health, /api/v1, /metrics) is served by many unrelated apps: never a link by itself
  if (route.length > call.length || !route.some((x) => x !== "*" && !COMMON.has(x))) return false;
  const tail = call.slice(call.length - route.length);
  if (!route.every((r, i) => r === "*" || tail[i] === "*" || r === tail[i])) return false;
  // at least one real word must match as written (a parameter like {id} stands for anything, so it can't be the only evidence)
  return route.some((r, i) => r !== "*" && !COMMON.has(r) && r === tail[i]);
}

/** Tests, fixtures, mocks, docs and examples mention URLs without calling them. */
const TESTY = /(^|\/)(tests?|__tests__|__mocks__|spec|specs|e2e|fixtures?|mocks?|examples?|docs?|samples?|\w*(test|testing|testutil|testdata|mock|fake)s?)\/|[._-](test|spec)\.[a-z]+$/i;
const CODE_EXT = /\.(m?[jt]sx?|cjs|py|go|java|kt|kts|swift|dart|rb|php|cs|rs|scala|vue|svelte)$/i;
const CONF_EXT = /(^\.env(\..+)?$|\.(ya?ml|json|properties|toml|ini|conf|tf|tfvars)$|^Dockerfile$)/i;
const CONTRACT = /(\.proto$|\.graphqls?$|\.gql$|^(openapi|swagger)[^/]*\.(ya?ml|json)$)/i;

export interface Route { segs: string[]; raw: string; file: string; line: number; method?: string; handler?: string }
export interface HttpCall { segs: string[]; raw: string; file: string; line: number; method?: string }
interface Scan { routes: Route[]; calls: HttpCall[]; conf: string; contracts: Map<string, string>; deps: string; remoteOwner: string | null }

const VERBS = /^(get|post|put|patch|delete|head|options|all|any|handle|handlefunc)$/i;
const HTTP_VERB = (v: string) => (/^(get|post|put|patch|delete|head|options)$/i.test(v) ? v.toUpperCase() : undefined);
/** Receivers that are HTTP clients, not routers. */
const CLIENTS = /^(_?dio|_?http|_?client|_?httpClient|axios|api[A-Z]\w*|_?apiClient|requests|httpx|session|ky|got|superagent|\$http|fetcher|_?rest|restClient|request)$/;
const ROUTERS = /^(app|router|server|r|e|g|routes?|fastify|hono|mux|engine|v\d|[a-z]*[Rr]outer|[a-z]*[Gg]roup)$/;

function lineIndex(text: string): (i: number) => number {
  const starts = [0];
  for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === 10) starts.push(i + 1);
  return (i) => { let lo = 0, hi = starts.length - 1; while (lo < hi) { const m = (lo + hi + 1) >> 1; if (starts[m] <= i) lo = m; else hi = m - 1; } return lo + 1; };
}
const joinPath = (a: string, b: string) => ("/" + [a, b].map((x) => x.replace(/^\/+|\/+$/g, "")).filter(Boolean).join("/")).replace(/\/+/g, "/");
/** The handler named last in a route registration: authHandler.Login -> Login; realtime.Handler(hub, opts) -> Handler. */
const lastIdent = (s: string) => {
  let t = s;
  for (let i = 0; i < 5 && /\([^()]*\)/.test(t); i++) t = t.replace(/\([^()]*\)/g, "");
  return /([A-Za-z_$][\w$]*)\s*$/.exec(t.trim())?.[1];
};

/** URL path constants of a client project: const login = '$apiV1/auth/login'; static String room(id) => '$apiV1/rooms/$id'. */
const CONST_RES = [
  /(?:static\s+)?(?:const|final|val|var|let)\s+(?:String\s+|string\s+)?(\w+)\s*(?::\s*\w+\s*)?=\s*(['"`])([^'"`\n]*)\2/g,
  /static\s+final\s+String\s+(\w+)\s*=\s*(")([^"\n]*)"/g,
  /(?:static\s+)?String\s+(\w+)\s*\([^)]*\)\s*=>\s*(['"])([^'"\n]*)\2/g,
  /(\w+)\s*[:=]\s*\([^)]*\)\s*=>\s*(`)([^`\n]*)`/g,
  /fun\s+(\w+)\s*\([^)]*\)\s*(?::\s*String\s*)?=\s*(")([^"\n]*)"/g,
  /(\w+)\s*:\s*(['"`])(\/[^'"`\n]*)\2/g,
];

function scanPart(p: Part, maxFiles: number): Scan {
  const sc: Scan = { routes: [], calls: [], conf: "", contracts: new Map(), deps: "", remoteOwner: null };
  const sources: { rel: string; text: string }[] = [];
  for (const f of codeFiles(p.dir, maxFiles, /./)) {
    const base = path.basename(f);
    const rel = path.relative(p.dir, f);
    if (CONTRACT.test(base)) sc.contracts.set(base, crypto.createHash("sha1").update(read(f)).digest("hex"));
    if (CONF_EXT.test(base)) { sc.conf += read(f, 128 * 1024) + "\n"; continue; }
    if (!CODE_EXT.test(base) || TESTY.test(rel)) continue;
    // comment lines are blanked (not removed, so line numbers stay right): examples in comments are not calls
    const text = read(f).split("\n").map((l) => (/^\s*(\/\/|#|\*|\/\*|<!--|--)/.test(l) ? "" : l)).join("\n");
    if (text.trim()) sources.push({ rel, text });
  }
  // client URL constants, resolved through each other ($apiV1 -> /api/v1)
  const raw = new Map<string, string>();
  for (const { text } of sources) for (const re of CONST_RES) for (const m of text.matchAll(re)) if (!raw.has(m[1]) && m[3].length < 300) raw.set(m[1], m[3]);
  const resolve = (v: string, depth = 0): string =>
    depth > 5 ? v : v.replace(/\$\{(?:[\w.]*\.)?(\w+)\}|\$(\w+)/g, (all, a, b) => { const k = a ?? b; return raw.has(k) ? resolve(raw.get(k)!, depth + 1) : "{x}"; });
  const consts = new Map<string, string>();
  for (const [k, v] of raw) { const r = resolve(v); if (/\//.test(r) && /[a-z]/i.test(r) && !/^\w+:\/\/[^/]*$/.test(r)) consts.set(k, r); }

  for (const { rel, text } of sources) {
    const lineOf = lineIndex(text);
    const routes: Route[] = [];
    const addRoute = (rawPath: string, i: number, method?: string, handler?: string) => {
      const segs = normPath(rawPath); if (segs) routes.push({ segs, raw: rawPath, file: rel, line: lineOf(i), method, handler });
    };
    // router prefixes in this file: api := r.Group("/api/v1"); auth := api.Group("/auth"); router = APIRouter(prefix="/x"); app.use('/api', sub)
    const pre = new Map<string, string>();
    for (const m of text.matchAll(/(\w+)\s*:?=\s*(\w+)\s*\.\s*Group\s*\(\s*["'`]([^"'`]*)["'`]/g)) pre.set(m[1], joinPath(pre.get(m[2]) ?? "", m[3]));
    for (const m of text.matchAll(/(\w+)\s*=\s*APIRouter\s*\([^)]*prefix\s*=\s*["']([^"']*)["']/g)) pre.set(m[1], joinPath("", m[2]));
    for (const m of text.matchAll(/(\w+)\s*\.\s*use\s*\(\s*['"`](\/[^'"`]*)['"`]\s*,\s*(\w+)\s*\)/g)) pre.set(m[3], joinPath(pre.get(m[1]) ?? "", m[2]));
    // Nest: @Controller('users') + @Get(':id') handler()
    const ctl = /@Controller\s*\(\s*['"]([^'"]*)['"]/.exec(text)?.[1];
    if (ctl !== undefined) for (const m of text.matchAll(/@(Get|Post|Put|Patch|Delete)\s*\(\s*(?:['"]([^'"]*)['"])?\s*\)\s*(?:@\w+\([^)]*\)\s*)*(?:async\s+)?(\w+)\s*\(/g))
      addRoute(joinPath(ctl, m[2] ?? ""), m.index!, m[1].toUpperCase(), m[3]);
    // Spring: class-level @RequestMapping prefix + @GetMapping("/x") public X name(
    const cls = /@RequestMapping\s*\(\s*(?:value\s*=\s*|path\s*=\s*)?\{?\s*"([^"]*)"[^)]*\)\s*(?:@\w+(?:\([^)]*\))?\s*)*(?:public\s+)?(?:abstract\s+)?class\b/.exec(text);
    for (const m of text.matchAll(/@(Get|Post|Put|Patch|Delete|Request)Mapping\s*\(\s*(?:value\s*=\s*|path\s*=\s*)?\{?\s*"(\/?[^"\s]*)"[^)]*\)\s*(?:@\w+(?:\([^)]*\))?\s*)*[\w<>\[\],.?\s]*?\s(\w+)\s*\(/g)) {
      if (cls && m.index === cls.index) continue;
      addRoute(joinPath(cls?.[1] ?? "", m[2]), m.index!, m[1] === "Request" ? undefined : m[1].toUpperCase(), m[3]);
    }
    // Flask / FastAPI: @router.get("/x") def handler(
    for (const m of text.matchAll(/@\s*(\w+)\s*\.\s*(get|post|put|patch|delete|route|api_route)\s*\(\s*f?['"](\/[^'"\s]*)['"][^\n]*\n(?:\s*@[^\n]*\n)*\s*(?:async\s+)?def\s+(\w+)/g))
      addRoute(joinPath(pre.get(m[1]) ?? "", m[3]), m.index!, HTTP_VERB(m[2]), m[4]);
    // Django: path('users/<int:id>/', views.user_detail)
    for (const m of text.matchAll(/\bpath\s*\(\s*['"]([^'"\s]+\/)['"]\s*,\s*([\w.]+)/g)) addRoute(m[1], m.index!, undefined, m[2].split(".").pop());
    // receiver.VERB("/path", ...): gin, echo, fiber, chi, express, koa, hono, net/http; a router (with its prefix) or an HTTP client
    for (const m of text.matchAll(/(\w+)\s*\.\s*(\w+)\s*(?:<(?:[^<>\n]|<(?:[^<>\n]|<[^<>\n]*>)*>)*>)?\s*\(\s*(['"`])(\/[^'"`\s]*)\3\s*(,[^\n]*)?/g)) {
      const [, recv, verb, , pth, rest = ""] = m;
      if (!VERBS.test(verb)) continue;
      const server = !CLIENTS.test(recv) && (pre.has(recv) || ROUTERS.test(recv) || /^[A-Z]+$/.test(verb) || /^Handle/.test(verb) || /\b(req|res|ctx|reply|next|c \*gin)\b|=>|function/.test(rest));
      if (server) {
        const h = rest ? lastIdent(rest.replace(/[);\s]+$/, "")) : undefined;
        addRoute(joinPath(pre.get(recv) ?? "", pth), m.index!, HTTP_VERB(verb), h && !/^(req|res|ctx|next|c)$/.test(h) ? h : undefined);
      } else { const segs = normPath(pth); if (segs) sc.calls.push({ segs, raw: pth, file: rel, line: lineOf(m.index!), method: HTTP_VERB(verb) }); }
    }
    sc.routes.push(...routes);
    const served = new Set(routes.map((r) => r.raw));
    const addCall = (rawPath: string, i: number, method?: string) => {
      if (served.has(rawPath)) return;
      const segs = normPath(rawPath); if (segs) sc.calls.push({ segs, raw: rawPath, file: rel, line: lineOf(i), method });
    };
    // client.verb(CONSTANT) / client.verb(Api.route(id)) / client.verb(Uri.parse('$base/x')) / fetch(`${API}/x`)
    for (const m of text.matchAll(/(\w+)\s*\.\s*(get|post|put|patch|delete|head|request|fetch)\s*(?:<(?:[^<>\n]|<(?:[^<>\n]|<[^<>\n]*>)*>)*>)?\s*\(\s*([^,\n]+?)\s*(?:[,)]|$)/g)) {
      const arg = m[3];
      if (/^['"`]/.test(arg)) continue; // a literal: handled above
      const lit = /^Uri\.parse\s*\(\s*(['"`])([^'"`]*)\1/.exec(arg)?.[2] ?? /^(?:Uri\.parse\s*\(\s*)?([\w.$]+)/.exec(arg)?.[1];
      if (!lit) continue;
      const k = lit.includes("/") ? null : lit.replace(/\(.*$/, "").split(".").pop()!;
      const pth = k ? consts.get(k) : resolve(lit);
      if (pth) addCall(pth, m.index!, HTTP_VERB(m[2]));
    }
    for (const m of text.matchAll(/\b(?:fetch|axios(?:\.(get|post|put|patch|delete|request))?|useSWR|useFetch|\$fetch)\s*\(\s*([`'"])([^`'"]*)\2/g)) addCall(resolve(m[3]), m.index!, m[1] ? HTTP_VERB(m[1]) : undefined);
    for (const m of text.matchAll(/@(GET|POST|PUT|PATCH|DELETE)\s*\(\s*"([^"]+)"/g)) addCall(m[2], m.index!, m[1]); // Retrofit
    for (const m of text.matchAll(/([`'"])([^`'"\s]*\/api\/[^`'"\s]*)\1/g)) { const r = resolve(m[2]); if (!sc.calls.some((c) => c.file === rel && c.raw === r)) addCall(r, m.index!); }
  }
  for (const f of ["package.json", "go.mod", "requirements.txt", "pyproject.toml", "Cargo.toml", "pom.xml", "build.gradle", "build.gradle.kts", "pubspec.yaml"])
    sc.deps += read(path.join(p.dir, f)) + "\n";
  if (p.git) {
    try {
      const url = execFileSync("git", ["-C", p.dir, "remote", "get-url", "origin"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 3000 }).trim();
      sc.remoteOwner = /[:/]([^/:]+)\/[^/]+?(\.git)?$/.exec(url)?.[1]?.toLowerCase() ?? null;
    } catch { /* no remote */ }
  }
  return sc;
}

const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Look at the parts and the folder itself, and find links between parts. Reads at most `scanFiles` files per part. */
export function detect(root: string, o: { maxDepth: number; threshold: number; scanFiles: number }): Detection {
  const parts = findParts(root, o.maxDepth);
  const scans = new Map(parts.map((p) => [p.name, scanPart(p, o.scanFiles)]));
  const links: Link[] = [];
  const endpoints: Endpoint[] = [];
  const add = (a: string, b: string, kind: string, weight: number, detail: string) => { if (a !== b) links.push({ a, b, kind, weight, detail }); };

  // 1. The folder itself wires parts together: docker compose, JS/Go/Rust workspaces.
  let rootFiles: string[] = [];
  try { rootFiles = fs.readdirSync(root); } catch { /* none */ }
  const compose = rootFiles.filter((f) => /^(docker-)?compose[\w.-]*\.ya?ml$/i.test(f)).map((f) => read(path.join(root, f))).join("\n");
  if (compose) {
    const used = parts.filter((p) => new RegExp(`(?:context|build)\\s*:\\s*['"]?\\.?/?${esc(p.name)}\\b`).test(compose) || new RegExp(`\\./${esc(p.name)}[/'"\\s:]`).test(compose));
    for (let i = 0; i < used.length; i++) for (let j = i + 1; j < used.length; j++) add(used[i].name, used[j].name, "compose", 3, `${used[i].name} and ${used[j].name} are started together by the folder's compose file`);
  }
  const rootPkg = (() => { try { return JSON.parse(read(path.join(root, "package.json")) || "{}"); } catch { return {}; } })();
  const jsWorkspace = rootFiles.some((f) => ["pnpm-workspace.yaml", "turbo.json", "nx.json", "lerna.json"].includes(f)) || !!rootPkg.workspaces;
  const listed = (text: string) => parts.filter((p) => new RegExp(`(^|[\\s"'/])\\.?/?${esc(p.name)}([\\s"'/]|$)`, "m").test(text));
  const ws = [
    ...(jsWorkspace ? parts.filter((p) => p.stack.includes("node")) : []),
    ...listed(read(path.join(root, "go.work"))),
    ...(/\[workspace\]/.test(read(path.join(root, "Cargo.toml"))) ? listed(read(path.join(root, "Cargo.toml"))) : []),
  ];
  const wsSet = [...new Set(ws)];
  for (let i = 0; i < wsSet.length; i++) for (let j = i + 1; j < wsSet.length; j++) add(wsSet[i].name, wsSet[j].name, "workspace", 3, `${wsSet[i].name} and ${wsSet[j].name} are in the folder's workspace file`);

  for (const a of parts) for (const b of parts) {
    if (a === b) continue;
    const sa = scans.get(a.name)!, sb = scans.get(b.name)!;
    // 2. a calls b's API
    const hits = new Map<string, Endpoint>();
    for (const c of sa.calls) for (const r of sb.routes) {
      if (!matches(c.segs, r.segs) || (c.method && r.method && c.method !== r.method)) continue;
      const route = "/" + r.segs.join("/");
      const method = r.method ?? c.method;
      hits.set(`${c.file}:${c.line}|${method}|${route}`, { caller: a.name, callerFile: c.file, callerLine: c.line, server: b.name, serverFile: r.file, serverLine: r.line, route, method, handler: r.handler });
    }
    if (hits.size) {
      endpoints.push(...hits.values());
      const routes = [...new Set([...hits.values()].map((e) => `${e.method ? e.method + " " : ""}${e.route}`))];
      // A specific route (2+ literal segments: /api/users, /orders/*/items) is good evidence; a one-word route (/hello, /work)
      // is served by many unrelated demo apps, so it only adds a little and never links two parts alone.
      const w = routes.reduce((n, r) => n + (r.replace(/^[A-Z]+ /, "").split("/").filter((x) => x && x !== "*").length >= 2 ? 1 : 0.25), 0);
      add(a.name, b.name, "api", Math.min(3, w), `${a.name} calls ${routes.length} route(s) of ${b.name}: ${routes.slice(0, 4).join(", ")}${routes.length > 4 ? ", ..." : ""}`);
    }
    // 3. a depends on b's package / module
    const dep = b.names.find((n) => n !== path.basename(b.dir) && new RegExp(`["'\\s/]${esc(n)}["'\\s@=<>~^]`).test(sa.deps));
    if (dep) add(a.name, b.name, "depends", 3, `${a.name} depends on ${dep}`);
    // 4. a's config points at b (http://b:8080, b:5432, b.svc)
    const host = b.names.map((n) => path.basename(n)).find((n) => n.length >= 3 && !GENERIC.has(n.toLowerCase()) && !INFRA.has(n.toLowerCase().replace(/\d+$/, "")) && new RegExp(`(https?://|grpc://|\\b)${esc(n)}(:\\d{2,5}\\b|\\.svc\\b|\\.[a-z-]+\\.svc)`, "i").test(sa.conf));
    if (host) add(a.name, b.name, "config", 1.5, `${a.name}'s config points at ${host}`);
  }
  // 5. the same API contract file (same name and content, or the same .proto / .graphql name)
  for (let i = 0; i < parts.length; i++) for (let j = i + 1; j < parts.length; j++) {
    const ci = scans.get(parts[i].name)!.contracts, cj = scans.get(parts[j].name)!.contracts;
    const same = [...ci.keys()].filter((k) => cj.has(k) && (ci.get(k) === cj.get(k) || /\.(proto|graphqls?|gql)$/i.test(k)));
    if (same.length) add(parts[i].name, parts[j].name, "contract", 2, `share ${same.slice(0, 3).join(", ")}`);
    // 6. the same git owner: a hint only, never enough alone
    const oi = scans.get(parts[i].name)!.remoteOwner, oj = scans.get(parts[j].name)!.remoteOwner;
    if (oi && oi === oj) add(parts[i].name, parts[j].name, "owner", 0.5, `same git owner (${oi})`);
  }

  // Pairs whose links add up to the threshold are related; related parts form groups (union-find).
  const weight = new Map<string, number>();
  for (const l of links) { const k = [l.a, l.b].sort().join("\0"); weight.set(k, (weight.get(k) ?? 0) + l.weight); }
  const parent = new Map(parts.map((p) => [p.name, p.name]));
  const find = (x: string): string => (parent.get(x) === x ? x : find(parent.get(x)!));
  for (const [k, w] of weight) if (w >= o.threshold) { const [a, b] = k.split("\0"); parent.set(find(a), find(b)); }
  const byRoot = new Map<string, string[]>();
  for (const p of parts) { const r = find(p.name); byRoot.set(r, [...(byRoot.get(r) ?? []), p.name]); }
  const groups = [...byRoot.values()].filter((g) => g.length > 1);
  const suggest = !groups.length ? "workspace" : groups.length === 1 && groups[0].length === parts.length ? "system" : "mixed";
  return { root, parts, links, endpoints, groups, suggest, at: new Date().toISOString() };
}

/** The question for the user, with what was found. */
export function describeDetection(d: Detection): string {
  const lines = [`${d.root} is not a git repo but holds ${d.parts.length} projects: ${d.parts.map((p) => p.name).join(", ")}.`];
  const strong = d.links.filter((l) => l.kind !== "owner");
  if (strong.length) {
    lines.push("Links found between them:");
    for (const l of strong.slice(0, 12)) lines.push(`- ${l.detail}${l.weight < 1 ? " (weak: a common route, not enough alone)" : ""}`);
    if (strong.length > 12) lines.push(`- (+${strong.length - 12} more)`);
  } else lines.push("No links found between them.");
  if (d.groups.length) d.groups.forEach((g, i) => lines.push(`Group ${i + 1} (related): ${g.join(", ")}`));
  const alone = d.parts.filter((p) => !d.groups.some((g) => g.includes(p.name))).map((p) => p.name);
  if (d.groups.length && alone.length) lines.push(`No links: ${alone.join(", ")}`);
  lines.push(`Suggestion: ${d.suggest}.`);
  return lines.join("\n");
}

/** How to record each answer. */
export function kindOptions(d: Detection): string {
  const g = d.groups.map((x) => `--group ${x.join(",")}`).join(" ");
  return [
    d.groups.length && d.suggest === "mixed" ? `1. mixed: the related group(s) get one joined graph, the rest are separate projects -> mem project kind mixed ${g} --dir ${d.root}` : null,
    `${d.suggest === "mixed" ? 2 : 1}. system: one product, all parts joined into one graph -> mem project kind system --dir ${d.root}`,
    `${d.suggest === "mixed" ? 3 : 2}. workspace: separate projects, a map only -> mem project kind workspace --dir ${d.root}`,
    `${d.suggest === "mixed" ? 4 : 3}. choose the groups yourself -> mem project kind mixed --group a,b [--group c,d] --dir ${d.root} (a group = 2+ related projects; projects in no group stay separate, don't list them)`,
  ].filter(Boolean).join("\n");
}
