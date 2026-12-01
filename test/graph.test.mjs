// Code graph tests. The engine is built in (tree-sitter parsing in memory itself), so these parse real code.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.join(HERE, "..", "dist", "cli.js");
const EXAMPLE = path.join(HERE, "..", "templates", "memory.config.example.yaml");

function sandbox({ enabled = true, extra = "" } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-memory-graph-"));
  const home = path.join(root, "home"), mem = path.join(root, "mem");
  for (const d of [home, mem]) fs.mkdirSync(d);
  const cfg = path.join(root, "config.yaml");
  fs.writeFileSync(cfg, fs.readFileSync(EXAMPLE, "utf8").replace(/^codegraph:\n  enabled: false.*$/m, `codegraph:\n  enabled: ${enabled}`) + extra);
  // PATH without any outside graph tool: everything must work with memory alone
  const env = { ...process.env, PATH: `${path.dirname(process.execPath)}:/usr/bin:/bin`, MEM_CONFIG_TEMPLATE: cfg, HOME: home, MEM_HOME: mem, MEM_PROJECT: "", MEM_GRAPH_NO_BACKGROUND: "1" };
  const run = (args, o = {}) => {
    const r = spawnSync(process.execPath, [CLI, ...args], { cwd: o.cwd ?? root, env: { ...env, ...(o.env ?? {}) }, encoding: "utf8" });
    if (!o.allowFail && r.status !== 0) throw new Error(`mem ${args.join(" ")} failed (${r.status}):\n${r.stderr}\n${r.stdout}`);
    return { out: r.stdout.trim(), err: r.stderr.trim(), code: r.status };
  };
  const hook = (input) => {
    const r = spawnSync(process.execPath, [CLI, "hook"], { input: JSON.stringify(input), env, encoding: "utf8" });
    return r.stdout ? JSON.parse(r.stdout).hookSpecificOutput?.additionalContext ?? "" : "";
  };
  const graph = (id, ...p) => JSON.parse(fs.readFileSync(path.join(mem, "projects", id, "codegraph", ...p, "graph.json"), "utf8"));
  return { root, mem, env, run, hook, cfg, graph };
}

function repo(dir, files, remote) {
  fs.mkdirSync(dir, { recursive: true });
  for (const [f, text] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true }); fs.writeFileSync(path.join(dir, f), text); }
  execFileSync("git", ["init", "-q", dir]);
  if (remote) execFileSync("git", ["-C", dir, "remote", "add", "origin", remote]);
  execFileSync("git", ["-C", dir, "add", "-A"]);
  execFileSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "init"]);
  return dir;
}

/** be + fe + mobile that call each other, and one unrelated tool. */
function product(s) {
  const app = path.join(s.root, "myapp");
  fs.mkdirSync(app);
  fs.writeFileSync(path.join(app, "docker-compose.yml"), "services:\n  be: { build: ./be }\n  fe: { build: ./fe }\n");
  repo(path.join(app, "be"), { "package.json": '{"name":"myapp-be"}', "src/users.js": 'router.get("/api/users/:id", h);\nrouter.post("/api/orders", h);\n' }, "git@github.com:acme/myapp-be.git");
  repo(path.join(app, "fe"), { "package.json": '{"name":"myapp-fe"}', "src/api.ts": "export const u = (id) => fetch(`${API}/api/users/${id}`);\n" }, "git@github.com:acme/myapp-fe.git");
  repo(path.join(app, "mobile"), { "pubspec.yaml": "name: m\n", "lib/orders.dart": "http.post(Uri.parse('$base/api/orders'));\nhttp.get(Uri.parse('$base/api/users/7'));\n" }, "git@github.com:acme/myapp-mobile.git");
  repo(path.join(app, "notes"), { "pyproject.toml": '[project]\nname = "notes"\n', "main.py": "def main():\n    pass\n" }, "git@github.com:someone/notes.git");
  return app;
}

test("off by default: no graph in sessions, status says how to turn it on", () => {
  const s = sandbox({ enabled: false });
  const r = repo(path.join(s.root, "svc"), { "a.js": "x" }, "git@github.com:you/svc.git");
  assert.match(s.run(["graph", "status"], { cwd: r }).out, /off \(codegraph\.enabled: false\)/);
  assert.doesNotMatch(s.hook({ hook_event_name: "SessionStart", cwd: r, session_id: "a" }), /Code graph/);
  assert.ok(!fs.existsSync(path.join(s.mem, "projects", "you-svc", "codegraph")));
});

const SVC = {
  "src/db.py": "def query(sql):\n    return []\n\ndef find_user(uid):\n    return query('select')\n",
  "src/service.py": "from .db import find_user\n\nclass UserService:\n    def get_profile(self, uid):\n        return find_user(uid)\n",
  "src/api.py": "from .service import UserService\n\ndef profile_handler(req):\n    return UserService().get_profile(req.id)\n",
  "web/client.ts": "import { show } from './view';\nexport function loadProfile() { return show(); }\n",
  "web/view.ts": "export function show() { return 1; }\n",
};

test("a repo: parsed by memory itself (no outside tool), stored in memory, linked across files, reused while fresh", () => {
  const s = sandbox();
  const r = repo(path.join(s.root, "svc"), SVC, "git@github.com:you/svc.git");
  const out = s.run(["graph", "build"], { cwd: r }).out;
  assert.match(out, /built \(\d+ nodes, \d+ links .*5 code files \(python 3, typescript 2\): 5 parsed, 0 unchanged/);
  assert.ok(!fs.existsSync(path.join(r, "graphify-out")), "nothing written into the repo");
  assert.equal(execFileSync("git", ["-C", r, "status", "--porcelain"], { encoding: "utf8" }), "");
  const g = s.graph("you-svc");
  const has = (src, rel, dst) => g.links.some((l) => l.source === src && l.relation === rel && l.target === dst);
  assert.ok(has("src/service.py#UserService.get_profile", "calls", "src/db.py#find_user"), "a call across files, through the import");
  assert.ok(has("src/api.py#profile_handler", "calls", "src/service.py#UserService"), "a constructor call");
  assert.ok(has("src/api.py", "imports", "src/service.py"), "a relative import resolved to its file");
  assert.ok(has("web/client.ts#loadProfile", "calls", "web/view.ts#show"));
  // the path from the API handler down to the database, and what breaks if query() changes
  assert.match(s.run(["graph", "path", "profile_handler", "query"], { cwd: r }).out, /profile_handler\(\).*get_profile\(\).*find_user\(\).*query\(\)/s);
  const aff = s.run(["graph", "affected", "query", "--depth", "3"], { cwd: r }).out;
  assert.match(aff, /find_user\(\)/); assert.match(aff, /get_profile\(\)/);
  assert.match(s.run(["graph", "query", "user profile"], { cwd: r }).out, /Matched: .*get_profile/);
  const hubs = s.run(["graph", "hubs"], { cwd: r }).out;
  assert.match(hubs, /Most depended on[\s\S]*1\. query\(\)  1 in/);
  assert.match(hubs, /Busiest[\s\S]*1\. profile_handler\(\)  2 out/);
  // the readable level: modules and how they depend on each other
  const ov = s.run(["graph", "overview"], { cwd: r }).out;
  assert.match(ov, /modules \(folders\)/); assert.match(ov, /src: \d+ files/); assert.match(ov, /web: \d+ files/);
  // a message that names code gets hints: where it is, who uses it, what it uses; a message without code gets nothing
  s.hook({ hook_event_name: "SessionStart", cwd: r, session_id: "h1" });
  const hint = s.hook({ hook_event_name: "UserPromptSubmit", cwd: r, session_id: "h1", prompt: "why does UserService.get_profile return None?" });
  assert.match(hint, /Code graph hints for this message/);
  assert.match(hint, /get_profile\(\) \[method\] src\/service\.py:4 · used by: profile_handler\(\) · uses: find_user\(\)/);
  assert.doesNotMatch(s.hook({ hook_event_name: "UserPromptSubmit", cwd: r, session_id: "h1", prompt: "write a short README please" }), /hints/);
  const miss = s.run(["graph", "explain", "nomatch"], { cwd: r, allowFail: true });
  assert.equal(miss.code, 4); assert.match(miss.out, /No node matches/);
  assert.ok(fs.readFileSync(path.join(s.mem, "projects", "you-svc", "codegraph", "graph.html"), "utf8").includes("const D="), "self-contained viewer");
  // same code: not parsed again
  assert.match(s.run(["graph", "build"], { cwd: r }).out, /fresh/);
  // the session gets the digest, from a sub-folder too
  const ctx = s.hook({ hook_event_name: "SessionStart", cwd: path.join(r, "src"), session_id: "s1" });
  assert.match(ctx, /Code graph of svc/);
  assert.doesNotMatch(ctx, /rebuilding/);
  // a change: only the changed file is parsed
  fs.writeFileSync(path.join(r, "src", "extra.py"), "from .db import query\n\ndef report():\n    return query('x')\n");
  assert.match(s.hook({ hook_event_name: "SessionStart", cwd: r, session_id: "s2" }), /code changed since this graph was built/);
  assert.match(s.run(["graph", "status"], { cwd: r }).out, /stale/);
  assert.match(s.run(["graph", "build"], { cwd: r }).out, /6 code files .*1 parsed, 5 unchanged/);
  // a later message hears once that the graph was rebuilt
  s.hook({ hook_event_name: "SessionStart", cwd: r, session_id: "s3" });
  fs.writeFileSync(path.join(r, "web", "more.ts"), "export const k = 1;\n");
  s.run(["graph", "build"], { cwd: r });
  assert.match(s.hook({ hook_event_name: "UserPromptSubmit", cwd: r, session_id: "s3" }), /Code graph \(agent-memory\) was rebuilt/);
  assert.doesNotMatch(s.hook({ hook_event_name: "UserPromptSubmit", cwd: r, session_id: "s3" }), /rebuilt/);
});

test("names: Class.method and file:name pick one of several; an ambiguous name lists the candidates", () => {
  const s = sandbox();
  const r = repo(path.join(s.root, "amb"), { "a.py": "class A:\n    def run_job(self):\n        pass\n", "b.py": "class B:\n    def run_job(self):\n        pass\n" }, "git@github.com:you/amb.git");
  s.run(["graph", "build"], { cwd: r });
  const amb = s.run(["graph", "explain", "run_job"], { cwd: r, allowFail: true });
  assert.equal(amb.code, 3);
  assert.match(amb.out, /matches 2 nodes/);
  assert.match(s.run(["graph", "explain", "B.run_job"], { cwd: r }).out, /b\.py:L2/);
  assert.match(s.run(["graph", "explain", "a.py:run_job"], { cwd: r }).out, /a\.py:L2/);
});

test("path: an ambiguous name tries every match and takes the shortest way (tests last); --open draws it", () => {
  const s = sandbox();
  const r = repo(path.join(s.root, "pth"), {
    "db.py": "def find_by_email(e):\n    return e\n",
    "service.py": "from .db import find_by_email\n\nclass AuthService:\n    def login(self, e):\n        return find_by_email(e)\n",
    "ui.py": "from .service import AuthService\n\nclass Screen:\n    def login(self, e):\n        return AuthService().login(e)\n",
    "other.py": "class Menu:\n    def login(self):\n        return 1\n",
    "tests/test_auth.py": "from ..db import find_by_email\n\nclass Fake:\n    def login(self):\n        return find_by_email('x')\n",
  }, "git@github.com:you/pth.git");
  s.run(["graph", "build"], { cwd: r });
  const p = s.run(["graph", "path", "login", "find_by_email"], { cwd: r });
  assert.equal(p.code, 0, "several matches is not an error for path");
  assert.match(p.out, /"login" matches 4 \(3 outside tests and previews\): using AuthService\.login\(\)/);
  assert.match(p.out, /Also reaching it: Screen\.login\(\) \(2 hops\)/);
  assert.match(p.out, /AuthService\.login\(\) --calls \[EXTRACTED\]--> find_by_email\(\)/);
  const back = s.run(["graph", "path", "find_by_email", "Screen.login"], { cwd: r }).out;
  assert.match(back, /it is the other way round/);
  assert.match(back, /find_by_email\(\) <--calls .*AuthService\.login\(\) <--calls .*Screen\.login\(\)/);
  assert.equal(s.run(["graph", "path", "nosuch", "find_by_email"], { cwd: r, allowFail: true }).code, 4, "no match at all is still an error");
  const page = /Path view: (.+)$/m.exec(s.run(["graph", "path", "Screen.login", "find_by_email", "--open", "--print"], { cwd: r }).out)?.[1];
  assert.ok(page && fs.existsSync(page), "the page is written next to the graph");
  const html = fs.readFileSync(page, "utf8");
  assert.match(html, /<title>Screen\.login\(\) → find_by_email\(\)<\/title>/);
  assert.match(html, /2 hops/);
  assert.match(html, /prefers-color-scheme:dark/);
});

test("a failed build keeps the last good graph and reports the error", { skip: process.getuid?.() === 0 }, () => {
  const s = sandbox();
  const r = repo(path.join(s.root, "svc"), { "a.py": "def a():\n    pass\n" }, "git@github.com:you/svc.git");
  s.run(["graph", "build"], { cwd: r });
  fs.writeFileSync(path.join(r, "b.py"), "def b():\n    pass\n");
  fs.chmodSync(path.join(r, "b.py"), 0o000);
  try {
    const f = s.run(["graph", "build"], { cwd: r, allowFail: true });
    assert.equal(f.code, 2);
    assert.match(f.err, /graph build failed.*(EACCES|permission)/i);
    const st = s.run(["graph", "status"], { cwd: r }).out;
    assert.match(st, /Graph: ok/);
    assert.match(st, /last build failed/);
    assert.match(s.run(["graph", "explain", "a"], { cwd: r }).out, /a\.py:L1/);
  } finally { fs.chmodSync(path.join(r, "b.py"), 0o644); }
});

test("a folder of related services: asked first, then each part stored in its own memory and joined with links between parts", () => {
  const s = sandbox();
  const app = product(s);
  const ctx = s.hook({ hook_event_name: "SessionStart", cwd: app, session_id: "c1" });
  assert.match(ctx, /holds 4 projects/);
  assert.match(ctx, /ask the user/i);
  // the question also goes next to the first message (a session start alone shows the user nothing), once per session
  const first = s.hook({ hook_event_name: "UserPromptSubmit", cwd: app, session_id: "c1" });
  assert.match(first, /before you act on this message, ask the user one question/);
  assert.match(first, /mem project kind mixed --group be,fe,mobile/);
  assert.doesNotMatch(s.hook({ hook_event_name: "UserPromptSubmit", cwd: app, session_id: "c1" }), /ask the user one question/);
  const b = s.run(["graph", "build"], { cwd: app, allowFail: true });
  assert.equal(b.code, 2);
  assert.match(b.err, /fe calls 1 route\(s\) of be: GET \/api\/users\/\*/);
  assert.match(b.err, /mobile calls 2 route\(s\) of be/);
  assert.match(b.err, /Group 1 \(related\): be, fe, mobile/);
  assert.match(b.err, /No links: notes/);
  assert.match(b.err, /Suggestion: mixed/);
  assert.match(s.run(["project", "kind", "mixed", "--group", "be,fe,mobile"], { cwd: app }).out, /is now a mixed/);
  s.hook({ hook_event_name: "SessionStart", cwd: app, session_id: "c9" });
  assert.doesNotMatch(s.hook({ hook_event_name: "UserPromptSubmit", cwd: app, session_id: "c9" }), /ask the user one question/, "decided: not asked again");
  const out = s.run(["graph", "build"], { cwd: app }).out;
  assert.match(out, /be: built/);
  assert.match(out, /system graph: 3 part\(s\) joined/);
  assert.doesNotMatch(out, /notes:/, "a separate project is not built with the system");
  for (const id of ["acme-myapp-be", "acme-myapp-fe", "acme-myapp-mobile"]) assert.ok(fs.existsSync(path.join(s.mem, "projects", id, "codegraph", "graph.json")), id);
  const merged = JSON.parse(fs.readFileSync(path.join(s.mem, "projects", "myapp", "codegraph", "system", "merged.json"), "utf8"));
  const api = merged.nodes.find((n) => n.id === "xlink::api::POST /api/orders");
  assert.ok(api, "API node between parts");
  assert.ok(merged.links.some((l) => l.source === "mobile::lib/orders.dart" && l.target === api.id), "mobile's file calls the route");
  assert.ok(merged.links.some((l) => l.source === api.id && l.target === "be::src/users.js"), "the route is served by be");
  assert.match(s.run(["graph", "build"], { cwd: app }).out, /be: fresh/);
  const be = s.hook({ hook_event_name: "SessionStart", cwd: path.join(app, "be"), session_id: "c2" });
  assert.match(be, /Code graph of be/);
  assert.match(be, /Part of system myapp with fe, mobile/);
  // from inside be: its own graph, or the whole system with --system (fe's function reaches be through the API)
  assert.match(s.run(["graph", "path", "u", "users.js", "--system"], { cwd: path.join(app, "be") }).out, /API GET \/api\/users\/\*/);
  assert.equal(s.run(["graph", "explain", "u"], { cwd: path.join(app, "be"), allowFail: true }).code, 4);
  // the API between parts: listed, in the overview, and as hints when a message names a route
  const apis = s.run(["graph", "api"], { cwd: app }).out;
  assert.match(apis, /POST \/api\/orders\n  served by .*be:src\/users\.js/);
  assert.match(apis, /called by .*mobile:lib\/orders\.dart/);
  assert.match(s.run(["graph", "overview"], { cwd: app }).out, /mobile → be: 2 endpoint\(s\)/);
  s.hook({ hook_event_name: "SessionStart", cwd: app, session_id: "c4" });
  assert.match(s.hook({ hook_event_name: "UserPromptSubmit", cwd: app, session_id: "c4", prompt: "the POST /api/orders call fails" }), /API POST \/api\/orders: called by orders\.dart; served by users\.js/);
  const top = s.hook({ hook_event_name: "SessionStart", cwd: app, session_id: "c3" });
  assert.match(top, /System myapp: be \+ fe \+ mobile/);
  assert.match(top, /Separate projects here:\n- notes/);
  assert.ok(fs.existsSync(path.join(s.mem, "projects", "myapp", "codegraph", "system", "graph.html")));
});

test("a workspace of separate projects: a map only, projects graphed where you work (or --all); no question for a git repo", () => {
  const s = sandbox();
  const ws = path.join(s.root, "learning");
  repo(path.join(ws, "course-a"), { "main.py": "def a():\n  pass\n" }, "git@github.com:x/course-a.git");
  repo(path.join(ws, "course-b"), { "main.go": "package main\nfunc main() {}\n" }, "git@github.com:y/course-b.git");
  // choosing the project memory hands over the next question in the same turn
  const used = s.run(["project", "use", "learning"], { cwd: ws }).out;
  assert.match(used, /now uses project memory "learning"/);
  assert.match(used, /next, before other work, ask the user one question/);
  assert.match(used, /Suggestion: workspace/);
  assert.match(used, /mem project kind workspace --dir/);
  const d = s.run(["graph", "detect"], { cwd: ws }).out;
  assert.match(d, /No links found/);
  assert.match(d, /Suggestion: workspace/);
  s.run(["project", "kind", "workspace"], { cwd: ws });
  assert.match(s.run(["graph", "build"], { cwd: ws }).out, /map updated/);
  assert.ok(!fs.existsSync(path.join(s.mem, "projects", "x-course-a", "codegraph")), "a workspace parses no project by itself");
  assert.match(fs.readFileSync(path.join(s.mem, "projects", "learning", "codegraph", "map.html"), "utf8"), /course-a/);
  assert.match(s.run(["graph", "query", "x"], { cwd: ws, allowFail: true }).err, /workspace of separate projects/);
  assert.match(s.hook({ hook_event_name: "SessionStart", cwd: ws, session_id: "w1" }), /Workspace learning: 2 separate projects/);
  s.run(["graph", "build"], { cwd: path.join(ws, "course-a") });
  assert.ok(fs.existsSync(path.join(s.mem, "projects", "x-course-a", "codegraph", "graph.json")));
  s.run(["graph", "build"], { cwd: ws });
  assert.match(fs.readFileSync(path.join(s.mem, "projects", "learning", "codegraph", "digest.md"), "utf8"), /course-a \(python\): graph ready/);
  const all = s.run(["graph", "build", "--all"], { cwd: ws }).out;
  assert.match(all, /course-a: fresh/, "course-a was not built twice");
  assert.match(all, /course-b: built/);
  assert.match(s.run(["project", "kind", "system"], { cwd: path.join(ws, "course-a"), allowFail: true }).err, /is a git repo: it is one project/);
});

test("common one-word routes are not enough to call two projects related", () => {
  const s = sandbox();
  const ws = path.join(s.root, "labs");
  repo(path.join(ws, "demo-java"), { "src/Hello.java": '@GetMapping("/hello")\nString hello() { return "hi"; }\n' }, "git@github.com:a/demo-java.git");
  repo(path.join(ws, "demo-ui"), { "src/App.jsx": 'fetch("/hello");\n// fetch("/api/users/1") in a comment\n', "test/app.test.js": 'fetch("/api/orders/1");\n' }, "git@github.com:b/demo-ui.git");
  repo(path.join(ws, "kafka-course"), { "app.properties": "bootstrap.servers=kafka:9092\n", "Main.java": "class Main {}\n" }, "git@github.com:c/kafka-course.git");
  repo(path.join(ws, "Kafka"), { "notes.py": "x = 1\n" }, "git@github.com:d/kafka.git");
  s.run(["project", "use", "labs"], { cwd: ws });
  const d = s.run(["graph", "detect"], { cwd: ws }).out;
  assert.match(d, /demo-ui calls 1 route\(s\) of demo-java: GET \/hello \(weak/);
  assert.doesNotMatch(d, /points at Kafka/);
  assert.match(d, /Suggestion: workspace/);
});

test("excluded projects are never graphed; save --reason stores a decision", () => {
  const s = sandbox({ extra: "" });
  fs.writeFileSync(s.cfg, fs.readFileSync(s.cfg, "utf8").replace(/^  exclude: \[\].*$/m, "  exclude: [you-secret]"));
  const r = repo(path.join(s.root, "secret"), { "a.js": "x" }, "git@github.com:you/secret.git");
  assert.match(s.run(["graph", "build"], { cwd: r }).out, /skipped .*excluded/);
  assert.equal(s.hook({ hook_event_name: "SessionStart", cwd: r, session_id: "e1" }).includes("Code graph"), false);
  const saved = JSON.parse(s.run(["save", "--scope", "project", "--type", "decision", "--summary", "Code graphs are parsed locally", "--reason", "local AST, no LLM"], { cwd: r }).out);
  assert.ok(saved.id);
  assert.match(s.run(["open", saved.id], { cwd: r }).out, /local AST, no LLM/);
});

test("languages: imports and calls are linked across files in Go, Java, Rust, C#, Ruby, Dart, C, Kotlin and PHP", () => {
  const s = sandbox();
  const r = repo(path.join(s.root, "poly"), {
    "go.mod": "module example.com/app\n",
    "db/db.go": "package db\nfunc Query() int { return 1 }\n",
    "main.go": 'package main\nimport "example.com/app/db"\nfunc main() { db.Query() }\n',
    "src/main/java/com/app/Repo.java": "package com.app;\npublic class Repo { public void load() {} }\n",
    "src/main/java/com/app/web/Ctl.java": "package com.app.web;\nimport com.app.Repo;\npublic class Ctl extends Base { void get() { new Repo().load(); } }\n",
    "src/main/java/com/app/web/Base.java": "package com.app.web;\npublic class Base {}\n",
    "src/lib.rs": "pub mod store;\nuse crate::store::save_all;\npub fn run() { save_all(); }\n",
    "src/store.rs": "pub fn save_all() {}\npub struct Store;\nimpl Store { pub fn open() -> Store { Store } }\n",
    "cs/Orders.cs": "namespace Shop.Orders { public class OrderService { public void Place() {} } }\n",
    "cs/Api.cs": "using Shop.Orders;\nnamespace Shop.Api { class Api { void Post() { new OrderService().Place(); } } }\n",
    "rb/helper.rb": "def shout(x)\n  x.upcase\nend\n",
    "rb/app.rb": "require_relative 'helper'\nclass App\n  def go\n    shout('hi')\n  end\nend\n",
    "pubspec.yaml": "name: shop\n",
    "lib/cart.dart": "class Cart { void add() {} }\n",
    "lib/page.dart": "import 'package:shop/cart.dart';\nclass Page { void tap() { Cart().add(); } }\n",
    "c/util.h": "int twice(int x);\n",
    "c/util.c": '#include "util.h"\nint twice(int x) { return x * 2; }\n',
    "c/main.c": '#include "util.h"\nint main() { return twice(2); }\n',
    "kt/Greeter.kt": "package kt.app\nclass Greeter { fun hello() = 1 }\n",
    "kt/Main.kt": "package kt.app\nimport kt.app.Greeter\nfun start() { Greeter().hello() }\n",
    "php/Mailer.php": "<?php namespace App\\Mail;\nclass Mailer { function send() {} }\n",
    "php/Signup.php": "<?php namespace App\\Http;\nuse App\\Mail\\Mailer;\nclass Signup { function post() { (new Mailer())->send(); } }\n",
  }, "git@github.com:you/poly.git");
  s.run(["graph", "build"], { cwd: r });
  const g = s.graph("you-poly");
  const has = (src, rel, dst) => g.links.some((l) => l.source === src && l.relation === rel && l.target === dst);
  const expect = [
    ["main.go", "imports", "db/db.go"], ["main.go#main", "calls", "db/db.go#Query"],
    ["src/main/java/com/app/web/Ctl.java", "imports", "src/main/java/com/app/Repo.java"],
    ["src/main/java/com/app/web/Ctl.java#Ctl.get", "calls", "src/main/java/com/app/Repo.java#Repo.load"],
    ["src/main/java/com/app/web/Ctl.java#Ctl", "inherits", "src/main/java/com/app/web/Base.java#Base"],
    ["src/lib.rs", "imports", "src/store.rs"], ["src/lib.rs#run", "calls", "src/store.rs#save_all"], ["src/store.rs#Store", "contains", "src/store.rs#Store.open"],
    ["cs/Api.cs", "imports", "cs/Orders.cs"], ["cs/Api.cs#Api.Post", "calls", "cs/Orders.cs#OrderService.Place"],
    ["rb/app.rb", "imports", "rb/helper.rb"], ["rb/app.rb#App.go", "calls", "rb/helper.rb#shout"],
    ["lib/page.dart", "imports", "lib/cart.dart"], ["lib/page.dart#Page.tap", "calls", "lib/cart.dart#Cart.add"],
    ["c/main.c", "imports", "c/util.h"], ["c/main.c#main", "calls", "c/util.c#twice"],
    ["kt/Main.kt#start", "calls", "kt/Greeter.kt#Greeter.hello"],
    ["php/Signup.php", "imports", "php/Mailer.php"], ["php/Signup.php#Signup.post", "calls", "php/Mailer.php#Mailer.send"],
  ];
  const missing = expect.filter(([a, rel, b]) => !has(a, rel, b));
  assert.deepEqual(missing, [], "links missing:\n" + missing.map((m) => m.join(" ")).join("\n"));
});

test("mixed: a one-project group means separate; a system with no code yet says so", () => {
  const s = sandbox();
  const app = path.join(s.root, "prod");
  fs.mkdirSync(app);
  repo(path.join(app, "api"), { "README.md": "# api\n", "package.json": "{}" }, "git@github.com:p/api.git");
  repo(path.join(app, "app"), { "README.md": "# app\n", "package.json": "{}" }, "git@github.com:p/app.git");
  repo(path.join(app, "docs"), { "README.md": "# docs\n", "Makefile": "all:\n" }, "git@github.com:p/docs.git");
  s.run(["project", "use", "prod"], { cwd: app });
  const out = s.run(["project", "kind", "mixed", "--group", "api,app", "--group", "docs"], { cwd: app }).out;
  assert.match(out, /joined: api \+ app; separate: docs/);
  assert.match(s.run(["project", "kind", "mixed", "--group", "docs"], { cwd: app, allowFail: true }).err, /at least one group of 2 or more/);
  const b = s.run(["graph", "build"], { cwd: app }).out;
  assert.doesNotMatch(b, /docs:/, "the separate project is not built with the group");
  assert.match(fs.readFileSync(path.join(s.mem, "projects", "prod", "codegraph", "digest.md"), "utf8"), /no code in these parts yet/);
  assert.match(fs.readFileSync(path.join(s.mem, "projects", "prod", "codegraph", "system", "graph.html"), "utf8"), /No code to show yet/);
});

test("PR impact: changed lines -> the functions around them -> everything that depends on them, and the tests to run", () => {
  const s = sandbox();
  const r = repo(path.join(s.root, "svc"), { ...SVC, "tests/test_service.py": "from src.service import UserService\n\ndef test_profile():\n    assert UserService().get_profile(1) == []\n" }, "git@github.com:you/svc.git");
  execFileSync("git", ["-C", r, "branch", "-M", "main"]);
  execFileSync("git", ["-C", r, "checkout", "-qb", "feature"]);
  fs.writeFileSync(path.join(r, "src", "db.py"), "def query(sql):\n    return []\n\ndef find_user(uid):\n    # now cached\n    return query('select one')\n");
  execFileSync("git", ["-C", r, "commit", "-qam", "change find_user"]);
  fs.writeFileSync(path.join(r, "web", "view.ts"), "export function show() { return 2; }\n"); // uncommitted counts too
  const out = s.run(["graph", "pr", "main"], { cwd: r }).out;
  assert.match(out, /Impact of main\.\.\.working tree: 2 code file\(s\), 2 definition\(s\) changed/);
  assert.match(out, /- find_user\(\) \[function\] src\/db\.py:4/);
  assert.match(out, /- show\(\) \[function\] web\/view\.ts:1/);
  assert.match(out, /get_profile\(\)/); assert.match(out, /profile_handler\(\)/); assert.match(out, /loadProfile\(\)/);
  assert.doesNotMatch(out, /- query\(\) \[function\]/, "query() itself was not changed");
  assert.match(out, /Tests that cover this code \(run them\): tests\/test_service\.py/);
  assert.match(s.run(["graph", "pr", "main"], { cwd: r }).out, /Risk: (low|medium)/);
  assert.match(s.run(["graph", "pr", "nope"], { cwd: r, allowFail: true }).err, /cannot compare with nope/);
});

test("notes <-> code: a note naming code is linked to it, comes up with that code, and is flagged when the code changes or goes", () => {
  const s = sandbox();
  const r = repo(path.join(s.root, "svc"), SVC, "git@github.com:you/svc.git");
  s.run(["graph", "build"], { cwd: r });
  const saved = JSON.parse(s.run(["save", "--scope", "project", "--summary", "UserService.get_profile must never call the DB directly; go through find_user", "--name", "profile-rule"], { cwd: r }).out);
  assert.deepEqual(saved.code.sort(), ["find_user()", "get_profile()"]);
  const explicit = JSON.parse(s.run(["save", "--scope", "project", "--summary", "Views are rendered client side", "--name", "views", "--code", "web/view.ts", "--code", "nosuchthing"], { cwd: r }).out);
  assert.deepEqual(explicit.code, ["view.ts"]);
  assert.deepEqual(explicit.code_unresolved, ["nosuchthing"]);
  // the note comes up with its code: in a message's hints and in explain
  s.hook({ hook_event_name: "SessionStart", cwd: r, session_id: "n1" });
  assert.match(s.hook({ hook_event_name: "UserPromptSubmit", cwd: r, session_id: "n1", prompt: "refactor UserService.get_profile" }), /note projects\/you-svc\/profile-rule: UserService\.get_profile must never/);
  assert.match(s.run(["graph", "explain", "find_user"], { cwd: r }).out, /Notes about this code:\n  projects\/you-svc\/profile-rule \[fact\]/);
  assert.match(s.run(["graph", "notes"], { cwd: r }).out, /profile-rule \[ok\]/);
  // the code changes after the note was written: flagged, at session start too
  const later = new Date(Date.now() + 60_000);
  fs.writeFileSync(path.join(r, "src", "service.py"), "from .db import find_user, query\n\nclass UserService:\n    def get_profile(self, uid):\n        return query('x')\n");
  fs.utimesSync(path.join(r, "src", "service.py"), later, later);
  s.run(["graph", "build"], { cwd: r });
  assert.match(s.run(["graph", "notes"], { cwd: r }).out, /profile-rule \[⚠ code changed since\][\s\S]*get_profile\(\) \(changed\)/);
  assert.match(s.hook({ hook_event_name: "SessionStart", cwd: r, session_id: "n2" }), /1 note\(s\) are about code that changed or is gone since they were written: profile-rule/);
  // the code disappears: flagged as gone
  fs.rmSync(path.join(r, "web", "view.ts"));
  s.run(["graph", "build"], { cwd: r });
  assert.match(s.run(["graph", "notes"], { cwd: r }).out, /views \[⚠ code gone\]/);
  // saving the note again relinks it and clears the flag (the code is older than the new note)
  const past = new Date(Date.now() - 60_000);
  fs.utimesSync(path.join(r, "src", "service.py"), past, past);
  s.run(["save", "--scope", "project", "--summary", "UserService.get_profile now queries directly (approved)", "--name", "profile-rule"], { cwd: r });
  assert.match(s.run(["graph", "notes"], { cwd: r }).out, /profile-rule \[ok\]/);
});

test("answer feedback: useful code ranks higher next time, dead ends lower; lessons and corrections", () => {
  const s = sandbox();
  const r = repo(path.join(s.root, "fb"), {
    "a.py": "def user_report():\n    return 1\n",
    "b.py": "def user_profile():\n    return 2\n\ndef caller():\n    return user_profile()\n",
  }, "git@github.com:you/fb.git");
  s.run(["graph", "build"], { cwd: r });
  const first = s.run(["graph", "query", "user"], { cwd: r }).out;
  assert.match(first, /^Matched: user_profile\(\), user_report\(\)/, "more connected first");
  const id = /answer ([0-9a-f]{6}): once used/.exec(s.run(["graph", "explain", "user_report"], { cwd: r }).out)[1];
  assert.match(s.run(["graph", "feedback", id, "useful"], { cwd: r }).out, /was useful \(user_report\(\) and 1 related will rank higher/);
  assert.match(s.run(["graph", "query", "user"], { cwd: r }).out, /^Matched: user_report\(\), user_profile\(\)/, "feedback moved it up");
  const id2 = /answer ([0-9a-f]{6})/.exec(s.run(["graph", "explain", "user_profile"], { cwd: r }).out)[1];
  s.run(["graph", "feedback", id2, "dead_end"], { cwd: r });
  const wrong = s.run(["graph", "feedback", id2, "wrong", "--note", "profiles are built in caller(), not user_profile()"], { cwd: r }).out;
  assert.match(wrong, /mem save --scope project --summary "profiles are built in caller\(\), not user_profile\(\)" --code "user_profile"/);
  const lessons = s.run(["graph", "lessons"], { cwd: r }).out;
  assert.match(lessons, /3 graph answer\(s\): 1 useful, 1 dead end\(s\), 1 wrong/);
  assert.match(lessons, /Good starting points[\s\S]*user_report\(\) \(a\.py:1\)/);
  assert.match(lessons, /Dead ends[\s\S]*user_profile\(\)/);
  assert.match(lessons, /Corrections:\n  explain "user_profile": profiles are built in caller/);
  assert.match(s.hook({ hook_event_name: "SessionStart", cwd: r, session_id: "f1" }), /Good starting points \(from feedback on past answers\): user_report\(\)/);
  assert.match(s.run(["graph", "feedback", "abcdef", "useful"], { cwd: r, allowFail: true }).err, /no graph answer abcdef/);
});

test("more languages: infra, data and schema formats plus Vue, Solidity, Zig, OCaml, ... are linked too", () => {
  const s = sandbox();
  const r = repo(path.join(s.root, "infra"), {
    "tf/main.tf": 'variable "region" {}\nmodule "vpc" {\n  source = "./modules/vpc"\n}\nresource "aws_instance" "web" {\n  ami    = var.region\n  subnet = module.vpc.subnet_id\n}\n',
    "tf/modules/vpc/main.tf": 'resource "aws_vpc" "main" {\n  cidr_block = "10.0.0.0/16"\n}\noutput "subnet_id" {\n  value = aws_vpc.main.id\n}\n',
    "k8s/deploy.yaml": "apiVersion: apps/v1\nkind: Deployment\nmetadata:\n  name: web\nspec:\n  template:\n    metadata:\n      labels:\n        app: web\n    spec:\n      containers:\n        - name: web\n          image: nginx:1.27\n          envFrom:\n            - configMapRef:\n                name: app-config\n",
    "k8s/svc.yaml": "apiVersion: v1\nkind: Service\nmetadata:\n  name: web\nspec:\n  selector:\n    app: web\n---\napiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: app-config\ndata:\n  A: b\n",
    "docker-compose.yml": "services:\n  api:\n    build: .\n    depends_on:\n      - db\n  db:\n    image: postgres:16\nvolumes:\n  data: {}\n",
    "Dockerfile": "FROM node:20 AS build\nRUN npm ci\nFROM nginx:1.27\nCOPY --from=build /app /usr/share/nginx/html\n",
    "db/schema.sql": "CREATE TABLE users (id int primary key);\nCREATE TABLE orders (id int, user_id int REFERENCES users(id));\nCREATE VIEW user_orders AS SELECT * FROM users JOIN orders ON orders.user_id = users.id;\n",
    "api/users.proto": 'syntax = "proto3";\nimport "api/common.proto";\nservice Users {\n  rpc Get(GetReq) returns (User);\n}\nmessage GetReq { string id = 1; }\nmessage User { Meta meta = 1; }\n',
    "api/common.proto": "syntax = \"proto3\";\nmessage Meta { string at = 1; }\n",
    "api/schema.graphql": "interface Node { id: ID! }\ntype User implements Node { id: ID!\n  orders: [Order!]! }\ntype Order { id: ID! }\n",
    "Makefile": "build: deps\n\tgo build\ndeps:\n\tgo mod download\ntest: build\n\tgo test\n",
    "Jenkinsfile": "def deploy(env) {\n  sh 'make'\n}\npipeline { stages { stage('Ship') { steps { script { deploy('prod') } } } } }\n",
    "ops/tools.ps1": "function Get-Config { 'x' }\nfunction Invoke-Deploy {\n  $c = Get-Config\n}\n",
    "r/stats.R": "clean <- function(x) x\nsummarise_all <- function(d) {\n  clean(d)\n}\n",
    "perl/Util.pm": "package Util;\nsub helper { 1 }\n1;\n",
    "perl/run.pl": "use Util;\nsub main { Util::helper(); }\n",
    "web/Card.vue": '<template><div><Badge /></div></template>\n<script setup lang="ts">\nimport Badge from "./Badge.vue";\nfunction open() { track(); }\nfunction track() {}\n</script>\n',
    "web/Badge.vue": "<template><span/></template>\n<script>\nexport default {}\n</script>\n",
    "sol/Token.sol": 'import "./Base.sol";\ncontract Token is Base { function mint() public { _check(); } }\n',
    "sol/Base.sol": "contract Base { function _check() internal {} }\n",
    "zig/main.zig": 'const db = @import("db.zig");\nfn run() void { db.query(); }\n',
    "zig/db.zig": "pub fn query() void {}\n",
    "ml/db.ml": "let query x = x\n",
    "ml/app.ml": "open Db\nlet run y = query y\n",
  }, "git@github.com:you/infra.git");
  const out = s.run(["graph", "build"], { cwd: r }).out;
  for (const l of ["terraform", "kubernetes", "compose", "dockerfile", "sql", "protobuf", "graphql", "makefile", "groovy", "powershell", "r ", "perl", "vue", "solidity", "zig", "ocaml"]) assert.match(out, new RegExp(l), `reads ${l}`);
  const g = s.graph("you-infra");
  const has = (src, rel, dst) => g.links.some((l) => l.source === src && l.relation === rel && l.target === dst);
  const expect = [
    ["tf/main.tf", "imports", "tf/modules/vpc/main.tf"], ["tf/main.tf#aws_instance.web", "uses", "tf/main.tf#var.region"], ["tf/main.tf#aws_instance.web", "uses", "tf/main.tf#module.vpc"],
    ["tf/modules/vpc/main.tf#output.subnet_id", "uses", "tf/modules/vpc/main.tf#aws_vpc.main"],
    ["k8s/deploy.yaml#Deployment/web", "uses", "k8s/svc.yaml#ConfigMap/app-config"], ["k8s/svc.yaml#Service/web", "uses", "k8s/deploy.yaml#Deployment/web"],
    ["docker-compose.yml#service/api", "uses", "docker-compose.yml#service/db"],
    ["Dockerfile#stage/stage1", "uses", "Dockerfile#stage/build"],
    ["db/schema.sql#orders", "uses", "db/schema.sql#users"], ["db/schema.sql#user_orders", "uses", "db/schema.sql#orders"],
    ["api/users.proto", "imports", "api/common.proto"], ["api/users.proto#Users.Get", "uses", "api/users.proto#User"], ["api/users.proto#User", "uses", "api/common.proto#Meta"],
    ["api/schema.graphql#User", "inherits", "api/schema.graphql#Node"], ["api/schema.graphql#User", "uses", "api/schema.graphql#Order"],
    ["Makefile#test", "uses", "Makefile#build"], ["Makefile#build", "uses", "Makefile#deps"],
    ["Jenkinsfile#Ship", "calls", "Jenkinsfile#deploy"],
    ["ops/tools.ps1#Invoke-Deploy", "calls", "ops/tools.ps1#Get-Config"],
    ["r/stats.R#summarise_all", "calls", "r/stats.R#clean"],
    ["perl/run.pl", "imports", "perl/Util.pm"], ["perl/run.pl#main", "calls", "perl/Util.pm#helper"],
    ["web/Card.vue", "imports", "web/Badge.vue"], ["web/Card.vue#Card", "calls", "web/Badge.vue#Badge"], ["web/Card.vue#Card.open", "calls", "web/Card.vue#Card.track"],
    ["sol/Token.sol", "imports", "sol/Base.sol"], ["sol/Token.sol#Token", "inherits", "sol/Base.sol#Base"], ["sol/Token.sol#Token.mint", "calls", "sol/Base.sol#Base._check"],
    ["zig/main.zig", "imports", "zig/db.zig"], ["zig/main.zig#run", "calls", "zig/db.zig#query"],
    ["ml/app.ml#run", "calls", "ml/db.ml#query"],
  ];
  const ids = new Set(g.nodes.map((n) => n.id));
  const missing = expect.filter(([a, rel, b]) => !has(a, rel, b)).map((m) => `${m.join(" ")}${ids.has(m[0]) ? "" : " [no source node]"}${ids.has(m[2]) ? "" : " [no target node]"}`);
  assert.deepEqual(missing, [], "links missing:\n" + missing.join("\n"));
  assert.ok(g.nodes.some((n) => n.id === "ext:nginx"), "container images are external dependencies");
});
