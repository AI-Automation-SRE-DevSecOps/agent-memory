import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { findProject, NO_PROJECT, real } from "../core/scope.js";
import { writeAtomic } from "../core/paths.js";
import { graphSettings, type GraphSettings } from "./settings.js";
import { engine, tidyStore, type AskKind } from "./engine.js";
import { building, fingerprint, folderKind, graphDir, isGitTop, lock, readDigest, readMeta, setFolderKind, writeDigest, writeMeta,
  type FolderKind, type KindChoice, type Meta } from "./store.js";
import { describeDetection, detect, findParts, kindOptions, type Detection, type Part } from "./detect.js";
import { notesFor, staleLine, graphFileFor } from "./notelinks.js";
import { recordAnswer, startingPoints } from "./feedback.js";
import { pathHtml } from "./native/pathview.js";
import { areas, degrees, fit, HOW_TO_ASK, loadGraph, projectDigest, type GLink, type GNode, type GraphJson } from "./digest.js";

/**
 * Code graph of the folder a session works in, kept in memory next to the project's notes.
 * Which graph: the same project lookup memory uses (findProject), so a graph always belongs to one project memory.
 *   - a git repo (monorepo included) or a folder with a project file: one graph of the whole project
 *   - a folder that is not a git repo but holds several projects: what the user said it is (mem project kind):
 *       system    = one product: each part's graph, joined, plus the links between parts
 *       workspace = separate projects: a map only; each project is graphed where you work in it (or --all)
 *       mixed     = some groups of related parts (joined) + separate projects
 * Each part's graph is stored once, in that part's own project memory, so a session in the part reuses it.
 */
export interface SystemRef { root: string; project: string; store: string; part: string; others: string[] }
export type Target =
  | { kind: "project"; project: string; root: string; store: string; system: SystemRef | null }
  | { kind: "container"; project: string; root: string; store: string; choice: KindChoice | null; parts: Part[] };

export function resolve(cwd: string, s = graphSettings()): Target {
  const f = findProject(cwd);
  if (!f?.id) throw new Error(NO_PROJECT);
  const root = f.root, store = graphDir(f.id);
  if (!isGitTop(root)) {
    const parts = findParts(root, s.container.max_depth);
    if (parts.length >= 2) return { kind: "container", project: f.id, root, store, choice: folderKind(root), parts };
  }
  return { kind: "project", project: f.id, root, store, system: systemOf(root) };
}

/** Is this project a part of a folder the user called a system (or a group in a mixed folder)? */
function systemOf(root: string): SystemRef | null {
  const home = real(os.homedir());
  for (let dir = path.dirname(root); dir !== path.dirname(dir) && dir !== home; dir = path.dirname(dir)) {
    const c = folderKind(dir);
    if (!c || c.kind === "workspace") continue;
    const rel = path.relative(dir, root);
    const parts = findParts(dir, graphSettings().container.max_depth).map((p) => p.name);
    const group = c.kind === "system" ? parts : (c.groups ?? []).find((g) => g.includes(rel));
    if (!group?.includes(rel)) return null;
    const f = findProject(dir);
    if (!f?.id) return null;
    return { root: dir, project: f.id, store: graphDir(f.id), part: rel, others: group.filter((x) => x !== rel) };
  }
  return null;
}

/** Where a part's graph lives: in its own project memory when it is a project by itself (git repo / project file),
 *  otherwise inside the system folder's store. */
function partStore(containerStore: string, p: Part): { store: string; project: string | null } {
  const f = findProject(p.dir);
  if (f?.id && real(f.root) === real(p.dir)) return { store: graphDir(f.id), project: f.id };
  return { store: path.join(containerStore, "parts", p.tag), project: null };
}

const expand = (p: string) => path.resolve(p.replace(/^~(?=$|\/)/, os.homedir()));
export function excluded(project: string, root: string, s = graphSettings()): string | null {
  if (s.include.length && !s.include.includes(project)) return `not in codegraph.include`;
  for (const e of s.exclude) {
    if (e === project) return `excluded by codegraph.exclude (${e})`;
    if (e.includes("/") || e.startsWith("~")) { const x = real(expand(e)); if (real(root) === x || real(root).startsWith(x + path.sep)) return `excluded by codegraph.exclude (${e})`; }
  }
  return null;
}

// ---------- building ----------
export interface BuildResult { name: string; status: "built" | "fresh" | "busy" | "failed" | "skipped"; detail: string; store: string }

/** Build (or reuse) the graph of one project folder into `store`. One build per store at a time; a failed build keeps the last good graph. */
export async function buildProject(root: string, store: string, name: string, o: { force?: boolean } = {}, s = graphSettings()): Promise<BuildResult> {
  const eng = engine();
  const release = lock(store);
  if (!release) return { name, status: "busy", detail: "another build of this graph is running", store };
  const started = Date.now();
  try {
    const fp = fingerprint(root, s.max_files);
    const old = readMeta(store);
    const base: Omit<Meta, "status"> = { kind: "project", root, fingerprint: fp, built_at: new Date().toISOString(), engine: eng.name, engine_version: eng.version };
    tidyStore(store);
    if (fp === "too-big") {
      writeMeta(store, { ...base, status: "skipped", error: `more than ${s.max_files} files (codegraph.max_files)` });
      void s;
      return { name, status: "skipped", detail: `more than ${s.max_files} files: raise codegraph.max_files to graph it`, store };
    }
    if (!o.force && old?.status === "ok" && old.fingerprint === fp && old.engine === eng.name && old.engine_version === eng.version && fs.existsSync(eng.graphFile(store)))
      return { name, status: "fresh", detail: `up to date (${old.nodes} nodes)`, store };
    const r = await eng.build(root, store);
    fs.appendFileSync(path.join(store, "build.log"), `\n=== ${new Date().toISOString()} ${root}\n${r.log.slice(-20000)}\n`);
    if (r.tooBig) {
      writeMeta(store, { ...base, status: "skipped", error: `${r.log}: raise codegraph.max_files to graph it` });
      return { name, status: "skipped", detail: `${r.log}: raise codegraph.max_files to graph it`, store };
    }
    const g = r.ok ? r.graph ?? loadGraph(eng.graphFile(store)) : null;
    if (!g) {
      const error = r.log.trim().split("\n").slice(-3).join(" ").slice(0, 400) || "build failed";
      // keep the last good graph and digest; record the error
      writeMeta(store, { ...(old ?? base), status: old?.status === "ok" ? "ok" : "failed", error: `last build failed: ${error}` } as Meta);
      return { name, status: "failed", detail: error, store };
    }
    writeDigest(store, projectDigest(name, g, s.digest_tokens));
    writeMeta(store, { ...base, nodes: g.nodes.length, edges: g.links.length, status: "ok", took_ms: Date.now() - started, summary: r.log });
    return { name, status: "built", detail: `${g.nodes.length} nodes, ${g.links.length} links in ${((Date.now() - started) / 1000).toFixed(1)}s; ${r.log}`, store };
  } finally { release(); }
}

const detectFile = (store: string) => path.join(store, "detect.json");
export function runDetect(root: string, store: string, s = graphSettings()): Detection {
  const d = detect(root, { maxDepth: s.container.max_depth, threshold: s.container.link_threshold, scanFiles: s.container.scan_files });
  writeAtomic(detectFile(store), JSON.stringify(d, null, 2) + "\n");
  return d;
}
export function cachedDetect(store: string): Detection | null {
  try { return JSON.parse(fs.readFileSync(detectFile(store), "utf8")); } catch { return null; }
}

/** Grouped parts of a container, from the user's choice. */
function groupsOf(choice: KindChoice, parts: Part[]): string[][] {
  if (choice.kind === "system") return [parts.map((p) => p.name)];
  // a "group" of one part is not a group: that part is separate
  if (choice.kind === "mixed") return (choice.groups ?? []).map((g) => g.filter((x) => parts.some((p) => p.name === x))).filter((g) => g.length > 1);
  return [];
}

export async function buildContainer(t: Extract<Target, { kind: "container" }>, o: { force?: boolean; all?: boolean } = {}, s = graphSettings()): Promise<{ results: BuildResult[]; summary: string }> {
  if (!t.choice) {
    const d = runDetect(t.root, t.store, s);
    throw new Error(`${describeDetection(d)}\nAsk the user which one it is (don't choose for them), then record the answer:\n${kindOptions(d)}`);
  }
  const d = runDetect(t.root, t.store, s);
  const groups = groupsOf(t.choice, t.parts);
  const grouped = new Set(groups.flat());
  const results: BuildResult[] = [];
  for (const p of t.parts) {
    if (!grouped.has(p.name) && !o.all) continue;
    const ps = partStore(t.store, p);
    const why = excluded(ps.project ?? t.project, p.dir, s);
    if (why) { results.push({ name: p.name, status: "skipped", detail: why, store: ps.store }); continue; }
    results.push(await buildProject(p.dir, ps.store, p.name, o, s));
  }
  let systemLine = "";
  if (groups.length) {
    const eng = engine();
    const inputs = t.parts.filter((p) => grouped.has(p.name)).map((p) => ({ part: p, graph: eng.graphFile(partStore(t.store, p).store) })).filter((x) => fs.existsSync(x.graph));
    const out = path.join(t.store, "system", "merged.json");
    if (inputs.length) {
      const m = eng.merge(inputs.map((x) => ({ tag: x.part.tag, graph: x.graph })), out);
      const g = m.ok ? loadGraph(out) : null;
      if (g) {
        const cross = addCrossLinks(g, d, inputs.map((x) => x.part), groups);
        writeAtomic(out, JSON.stringify(g));
        eng.exportHtml(out, path.basename(t.root));
        systemLine = `system graph: ${inputs.length} part(s) joined, ${g.nodes.length} nodes, ${cross} links between parts`;
      } else systemLine = `joining the parts failed: ${m.log.trim().split("\n").pop()}`;
    }
  }
  const digest = containerDigest(t, d, groups, s);
  const prev = readMeta(t.store);
  const changed = !prev || prev.status !== "ok" || readDigest(t.store) !== digest.trim() || results.some((r) => r.status === "built");
  writeDigest(t.store, digest);
  writeAtomic(path.join(t.store, "map.json"), JSON.stringify(mapOf(t, groups), null, 2) + "\n");
  writeMapHtml(t, groups);
  const allFp = t.parts.map((p) => fingerprint(p.dir, s.max_files)).join(",");
  const now = new Date().toISOString();
  writeMeta(t.store, { kind: t.choice.kind, root: t.root, fingerprint: allFp, built_at: changed ? now : prev!.built_at, checked_at: now, engine: engine().name, engine_version: engine().version,
    parts: t.parts.map((p) => ({ name: p.name, project: partStore(t.store, p).project ?? "", dir: p.dir })), status: "ok" });
  return { results, summary: systemLine };
}

/** Put the links between parts into the joined graph, so path / affected / query cross from one part into another:
 *  caller file -calls-> "API <route>" -calls-> file that serves it; and part-level links (depends, contract, compose, config). */
export function addCrossLinks(g: GraphJson, d: Detection, parts: Part[], groups: string[][]): number {
  const sameGroup = (a: string, b: string) => groups.some((x) => x.includes(a) && x.includes(b));
  const tagOf = new Map(parts.map((p) => [p.name, p.tag]));
  const fileNode = new Map<string, string>(); // "<tag>|<source_file>" -> node id (the file's own node when there is one)
  for (const n of g.nodes) {
    if (!n.repo || !n.source_file) continue;
    const k = `${n.repo}|${n.source_file}`;
    if (!fileNode.has(k) || n.label === path.basename(String(n.source_file))) fileNode.set(k, n.id);
  }
  const community = Math.max(-1, ...g.nodes.map((n) => (typeof n.community === "number" ? n.community : -1))) + 1;
  const ids = new Set(g.nodes.map((n) => n.id));
  const node = (id: string, label: string, file_type: string, extra: Record<string, unknown> = {}) => {
    if (!ids.has(id)) { g.nodes.push({ id, label, kind: file_type, file_type, community, _origin: "agent-memory", ...extra } as GNode); ids.add(id); }
    return id;
  };
  const partNode = (name: string) => node(`xlink::part::${tagOf.get(name)}`, `${name} (part)`, "part", { repo: tagOf.get(name) });
  let n = 0;
  const link = (source: string, target: string, relation: string, context: string) => {
    g.links.push({ source, target, relation, confidence: "INFERRED", confidence_score: 0.6, context, _origin: "agent-memory" } as GLink); n++;
  };
  // the code at a line: the innermost function / method around it in that part's file (else the file)
  const byFile = new Map<string, GNode[]>();
  for (const n of g.nodes) if (n.repo && n.source_file && /function|method/.test(String(n.kind))) {
    const k = `${n.repo}|${n.source_file}`;
    byFile.set(k, [...(byFile.get(k) ?? []), n]);
  }
  const around = (tag: string, file: string, line?: number) => {
    if (line) {
      const fns = (byFile.get(`${tag}|${file}`) ?? []).filter((n) => Number(n.line) <= line).sort((a, b) => Number(b.line) - Number(a.line));
      if (fns[0]) return fns[0].id;
    }
    return fileNode.get(`${tag}|${file}`);
  };
  const handlerNode = (tag: string, name: string | undefined, file: string) => {
    if (!name) return undefined;
    const kindOf = new Map(g.nodes.map((n) => [n.id, String(n.kind)]));
    // a handler has a body: not a method declared in an interface (handlers.AuthService.Login vs AuthHandler.Login)
    const all = g.nodes.filter((n) => n.repo === tag && n.name === name && /function|method/.test(String(n.kind)) &&
      !/interface|protocol|trait/.test(kindOf.get(n.id.replace(/~\d+$/, "").replace(/\.[^.#]+$/, "")) ?? ""));
    const handlerLike = all.filter((n) => /handler|controller|resource|endpoint|route|api|view/i.test(`${n.id}`));
    const pool = handlerLike.length ? handlerLike : all;
    return (pool.length === 1 ? pool[0] : pool.find((n) => String(n.source_file) === file) ?? pool[0])?.id;
  };
  for (const e of d.endpoints) {
    if (!sameGroup(e.caller, e.server) || !tagOf.has(e.caller) || !tagOf.has(e.server)) continue;
    const ct = tagOf.get(e.caller)!, st = tagOf.get(e.server)!;
    const key = `${e.method ? e.method + " " : ""}${e.route}`;
    const api = node(`xlink::api::${key}`, `API ${key}`, "api", { method: e.method, route: e.route, served_by: e.server });
    link(around(ct, e.callerFile, e.callerLine) ?? partNode(e.caller), api, "calls", `${e.caller} ${e.callerFile}:${e.callerLine ?? ""} calls ${key}`);
    link(api, handlerNode(st, e.handler, e.serverFile) ?? around(st, e.serverFile, e.serverLine) ?? partNode(e.server), "calls",
      `served by ${e.server} ${e.handler ?? e.serverFile}`);
  }
  for (const l of d.links) {
    if (l.kind === "api" || l.kind === "owner" || !sameGroup(l.a, l.b) || !tagOf.has(l.a) || !tagOf.has(l.b)) continue;
    link(partNode(l.a), partNode(l.b), l.kind === "depends" ? "imports" : "uses", l.detail);
  }
  return n;
}

function partStatus(t: Extract<Target, { kind: "container" }>, p: Part): string {
  const m = readMeta(partStore(t.store, p).store);
  if (!m) return "no graph yet";
  if (m.status !== "ok") return m.status === "skipped" ? `skipped (${m.error})` : "last build failed";
  return m.nodes ? `graph ready, ${m.nodes} nodes` : "no code yet (nothing to graph)";
}

function mapOf(t: Extract<Target, { kind: "container" }>, groups: string[][]) {
  return { root: t.root, kind: t.choice?.kind, groups, parts: t.parts.map((p) => ({ name: p.name, stack: p.stack, store: partStore(t.store, p).store, status: partStatus(t, p) })) };
}

function containerDigest(t: Extract<Target, { kind: "container" }>, d: Detection, groups: string[][], s: GraphSettings): string {
  const name = path.basename(t.root);
  const grouped = new Set(groups.flat());
  const lines: string[] = [];
  const merged = loadGraph(path.join(t.store, "system", "merged.json"));
  if (groups.length) {
    lines.push(`System ${name}: ${groups.map((g) => g.join(" + ")).join("; ")}${merged ? (merged.nodes.length ? ` (joined graph: ${merged.nodes.length} nodes, ${merged.links.length} links)` : " (no code in these parts yet: the joined graph fills in once code is added)") : ""}.`);
    const between = d.links.filter((l) => l.kind !== "owner" && groups.some((g) => g.includes(l.a) && g.includes(l.b)));
    if (between.length) { lines.push("Between parts:"); for (const l of between.slice(0, 10)) lines.push(`- ${l.detail}`); }
    if (merged) {
      const deg = degrees(merged, "in");
      lines.push("Parts:");
      for (const p of t.parts.filter((x) => grouped.has(x.name))) {
        const ns = merged.nodes.filter((n) => n.repo === p.tag);
        const a = areas({ ...merged, nodes: ns }, deg).slice(0, 2).map((x) => x.hubs[0]).filter(Boolean);
        lines.push(`- ${p.name} (${p.stack.join(", ") || "?"}): ${ns.length} nodes${a.length ? `; hubs ${a.join(", ")}` : ""}`);
      }
    }
  } else lines.push(`Workspace ${name}: ${t.parts.length} separate projects (no joined graph). Each project's graph is built where you work in it, or all at once with: mem graph build --all`);
  const alone = t.parts.filter((p) => !grouped.has(p.name));
  if (alone.length) {
    lines.push(groups.length ? "Separate projects here:" : "Projects:");
    for (const p of alone) lines.push(`- ${p.name} (${p.stack.join(", ") || "?"}): ${partStatus(t, p)}`);
  }
  return fit(lines, s.digest_tokens * 1.5) + (groups.length ? "\n" + HOW_TO_ASK : "\nAsk structure questions inside one project's folder (or pass --dir <project>).");
}

function writeMapHtml(t: Extract<Target, { kind: "container" }>, groups: string[][]) {
  const esc = (x: string) => x.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]!));
  const sys = path.join(t.store, "system", "graph.html");
  const rows = t.parts.map((p) => {
    const html = path.join(partStore(t.store, p).store, "graph.html");
    const g = groups.findIndex((x) => x.includes(p.name));
    return `<tr><td>${fs.existsSync(html) ? `<a href="file://${esc(html)}">${esc(p.name)}</a>` : esc(p.name)}</td><td>${esc(p.stack.join(", "))}</td><td>${g >= 0 ? `group ${g + 1}` : "separate"}</td><td>${esc(partStatus(t, p))}</td></tr>`;
  }).join("\n");
  writeAtomic(path.join(t.store, "map.html"), `<!doctype html><meta charset="utf-8"><title>${esc(path.basename(t.root))} map</title>
<style>body{font:14px system-ui;margin:24px;background:#fff;color:#222}td,th{padding:4px 12px;text-align:left;border-bottom:1px solid #ddd}
@media(prefers-color-scheme:dark){body{background:#161616;color:#ddd}a{color:#8ab4f8}td,th{border-color:#333}}</style>
<h1>${esc(path.basename(t.root))}</h1><p>${esc(t.root)} · ${esc(t.choice?.kind ?? "not decided")}${fs.existsSync(sys) ? ` · <a href="file://${esc(sys)}">joined system graph</a>` : ""}</p>
<table><tr><th>Project</th><th>Stack</th><th>Group</th><th>Graph</th></tr>
${rows}</table>`);
}

/** Build whatever the folder needs (project, or container per the user's choice). */
export async function build(cwd: string, o: { force?: boolean; all?: boolean } = {}): Promise<string> {
  const s = graphSettings();
  const t = resolve(cwd, s);
  const why = excluded(t.project, t.root, s);
  if (why) return `skipped ${t.root}: ${why}`;
  if (t.kind === "project") {
    const r = await buildProject(t.root, t.store, path.basename(t.root), o, s);
    if (r.status === "failed") throw new Error(`graph build failed for ${t.root}: ${r.detail} (log: ${path.join(t.store, "build.log")})`);
    return `${t.root}: ${r.status} (${r.detail})`;
  }
  const { results, summary } = await buildContainer(t, o, s);
  return [`${t.root} (${t.choice?.kind}):`, ...results.map((r) => `  ${r.name}: ${r.status} (${r.detail})`), summary && `  ${summary}`,
    t.choice?.kind === "workspace" && !o.all ? "  map updated (each project is graphed where you work in it; --all builds them all now)" : ""].filter(Boolean).join("\n");
}

const CLI = fileURLToPath(new URL("../cli.js", import.meta.url));

/** Start a build in the background (detached; output in the store's build.log). No-op while one runs. */
export function buildInBackground(dir: string, store: string): boolean {
  if (building(store) || process.env.MEM_GRAPH_NO_BACKGROUND) return false;
  try {
    fs.mkdirSync(store, { recursive: true });
    const fd = fs.openSync(path.join(store, "build.log"), "a");
    const child = spawn(process.execPath, [CLI, "graph", "build", "--dir", dir], { detached: true, stdio: ["ignore", fd, fd], env: process.env });
    child.unref();
    fs.closeSync(fd);
    return true;
  } catch { return false; }
}
function detectInBackground(dir: string, store: string): void {
  if (process.env.MEM_GRAPH_NO_BACKGROUND) return;
  try {
    fs.mkdirSync(store, { recursive: true });
    spawn(process.execPath, [CLI, "graph", "detect", "--dir", dir, "--quiet"], { detached: true, stdio: "ignore", env: process.env }).unref();
  } catch { /* never break a session */ }
}

const CONTAINER_RECHECK_MS = 10 * 60_000;

/** What a session (or sub-agent) is told about the code graph at start, and a background build when it's missing or stale. */
export function sessionContext(cwd: string, subagent = false): string | null {
  const s = graphSettings();
  if (!s.enabled) return null;
  let t: Target;
  try { t = resolve(cwd, s); } catch { return null; }
  if (excluded(t.project, t.root, s)) return null;
  const startBuild = !subagent && s.on_session_start !== "off";

  if (t.kind === "container" && !t.choice) {
    if (subagent) return null;
    const d = cachedDetect(t.store);
    if (!d) detectInBackground(t.root, t.store);
    return `Code graph (agent-memory): ${t.root} is not a git repo and holds ${t.parts.length} projects (${t.parts.slice(0, 12).map((p) => p.name).join(", ")}${t.parts.length > 12 ? ", ..." : ""}). ` +
      "Before its code graph is built, ask the user (AskUserQuestion) whether they are one system (related parts: one joined graph) or a workspace of separate projects (a map only), " +
      "or some groups of related parts (mixed). Don't choose for them. Run `mem graph detect` to see the links found between the parts and the exact commands to record each answer" +
      (d ? `.\n${describeDetection(d)}\n${kindOptions(d)}` : " (it is being prepared in the background).");
  }

  const meta = readMeta(t.store);
  const digest = readDigest(t.store);
  let stale = !meta || meta.status !== "ok";
  if (meta && !stale) {
    if (t.kind === "project") stale = fingerprint(t.root, s.max_files) !== meta.fingerprint;
    else stale = Date.now() - Date.parse(meta.checked_at ?? meta.built_at) > CONTAINER_RECHECK_MS; // the build itself checks each part cheaply
  }
  const started = startBuild && (s.on_session_start === "always" || stale) ? buildInBackground(t.root, t.store) : false;
  const busy = started || building(t.store);
  const lines: string[] = [];
  if (digest) lines.push(digest);
  else lines.push(`No code graph yet for ${t.root}${busy ? ": it is being built in the background (mem graph status)" : ": build it with mem graph build"}.`);
  if (digest && stale) lines.push(busy ? "(code changed since this graph was built: rebuilding in the background)" : "(code changed since this graph was built: mem graph build)");
  const staleNotes = subagent ? null : staleLine(cwd);
  if (staleNotes) lines.push(staleNotes);
  const gf = (() => { try { return graphFileFor(cwd); } catch { return null; } })();
  const starts = gf ? startingPoints(gf) : null;
  if (starts) lines.push(starts);
  if (t.kind === "project" && t.system) {
    const d = cachedDetect(t.system.store);
    const mine = (d?.links ?? []).filter((l) => l.kind !== "owner" && (l.a === t.system!.part || l.b === t.system!.part));
    lines.push(`Part of system ${path.basename(t.system.root)} with ${t.system.others.join(", ") || "no other parts"}.` +
      (mine.length ? ` Links of this part: ${mine.slice(0, 6).map((l) => l.detail).join("; ")}.` : "") +
      " Whole system: add --system (mem graph query --system ..., mem graph open --system).");
  }
  return `Code graph (agent-memory):\n${lines.join("\n")}`;
}

/** The graph file questions about this folder go to. */
export function graphFor(cwd: string, system = false): { file: string; target: Target } {
  const t = resolve(cwd);
  const eng = engine();
  let file: string;
  if (t.kind === "project") {
    if (system && !t.system) throw new Error(`${t.root} is not a part of a system folder (mem project kind system --dir <parent folder>)`);
    file = system ? path.join(t.system!.store, "system", "merged.json") : eng.graphFile(t.store);
  } else {
    if (!t.choice) throw new Error(`${t.root} holds several projects and it isn't decided yet whether they are one system: run mem graph detect, ask the user, then mem project kind ...`);
    if (t.choice.kind === "workspace") throw new Error(`${t.root} is a workspace of separate projects (no joined graph): ask inside one project's folder, or pass --dir <project folder>`);
    file = path.join(t.store, "system", "merged.json");
  }
  if (!fs.existsSync(file)) throw new Error(`no code graph yet for ${t.kind === "project" && system ? t.system!.root : t.root}: run mem graph build${system ? " in the system folder" : ""}`);
  return { file, target: t };
}

/** A question to the graph. code: 0 answer, 3 the name matches several nodes (candidates listed), 4 nothing matches. */
export function askGraph(cwd: string, kind: AskKind, args: string[], opts: Record<string, unknown> = {}, system = false): { text: string; code: number } {
  const { file, target } = graphFor(cwd, system);
  const r = engine().ask(kind, args, file, opts as any);
  if (!r.ok && r.code !== 3 && r.code !== 4) throw new Error(r.text || `graph ${kind} failed (exit ${r.code})`);
  let text = r.text || "(no answer)";
  // log the answer so the asker can say how it went; feedback ranks future answers
  if (r.code === 0 && r.nodes?.length && ["query", "path", "explain", "affected"].includes(kind)) {
    const aid = recordAnswer(file, kind, args, r.nodes);
    text += `\n(answer ${aid}: once used, say how it went: mem graph feedback ${aid} useful|dead_end|wrong)`;
  }
  // path --open: draw the path on its own page and open it
  if (kind === "path" && opts.open && r.code === 0 && r.path) {
    const page = path.join(path.dirname(file), "path.html");
    const notes = text.split("\nShortest path")[0];
    writeAtomic(page, pathHtml(loadGraph(file)!, r.path, path.basename(target.root), notes.includes("Shortest path") ? [] : notes.split("\n").filter(Boolean)));
    if (!opts.print) spawnSync(process.platform === "darwin" ? "open" : process.platform === "win32" ? "explorer" : "xdg-open", [page], { stdio: "ignore" });
    text += `\n${opts.print ? "Path view" : "Opened"}: ${page}`;
  }
  // explain: what memory knows about this code
  const id = kind === "explain" && r.code === 0 ? /^\s*id:\s+(\S.*)$/m.exec(text)?.[1] : undefined;
  if (id) {
    const notes = notesFor(cwd, id.trim());
    if (notes.length) text += `\n\nNotes about this code:\n${notes.map((n) => `  ${n.id} [${n.type}]: ${n.summary}`).join("\n")}`;
  }
  return { text, code: r.code };
}

export function openGraph(cwd: string, system = false, printOnly = false): string {
  const t = resolve(cwd);
  let file: string;
  if (t.kind === "container") {
    const sys = path.join(t.store, "system", "graph.html");
    file = t.choice && t.choice.kind !== "workspace" && fs.existsSync(sys) && !printOnly ? sys : path.join(t.store, "map.html");
    if (printOnly && t.choice?.kind !== "workspace" && fs.existsSync(sys)) return `${sys}\n${file}`;
  }
  else if (system) { if (!t.system) throw new Error(`${t.root} is not a part of a system folder`); file = path.join(t.system.store, "system", "graph.html"); }
  else file = path.join(t.store, "graph.html");
  if (!fs.existsSync(file)) throw new Error(`nothing to open yet (${file}): run mem graph build`);
  if (!printOnly) spawnSync(process.platform === "darwin" ? "open" : process.platform === "win32" ? "explorer" : "xdg-open", [file], { stdio: "ignore" });
  return file;
}

export function status(cwd: string): string {
  const s = graphSettings();
  const head = [`Code graph: ${s.enabled ? "on" : "off (codegraph.enabled: false)"} · built into agent-memory (local parsing, no LLM)`];
  let t: Target;
  try { t = resolve(cwd, s); } catch (e) { return [...head, `This folder: ${(e as Error).message}`].join("\n"); }
  const why = excluded(t.project, t.root, s);
  const show = (store: string, label: string, root: string) => {
    const m = readMeta(store);
    if (!m) return `${label}: no graph yet${building(store) ? " (building now)" : ""}`;
    const fresh = m.kind === "project" && m.status === "ok" ? (fingerprint(root, s.max_files) === m.fingerprint ? "fresh" : "stale (code changed)") : "";
    return `${label}: ${m.status}${m.nodes !== undefined ? `, ${m.nodes} nodes, ${m.edges} links` : ""}, built ${m.built_at}${fresh ? `, ${fresh}` : ""}${building(store) ? ", building now" : ""}${m.error ? `\n  ${m.error}` : ""}`;
  };
  const lines = [...head, `Project: ${t.project} · root ${t.root}${why ? ` · ${why}` : ""}`, `Stored in: ${t.store}`];
  if (t.kind === "project") {
    lines.push(show(t.store, "Graph", t.root));
    if (t.system) lines.push(`Part of system ${t.system.root} (${t.system.others.join(", ")}): ${fs.existsSync(path.join(t.system.store, "system", "merged.json")) ? "joined graph ready (--system)" : "joined graph not built yet"}`);
  } else {
    lines.push(`Folder of ${t.parts.length} projects · kind: ${t.choice ? t.choice.kind : "NOT DECIDED (mem graph detect, then mem project kind ...)"}`);
    if (t.choice) {
      const groups = groupsOf(t.choice, t.parts);
      groups.forEach((g, i) => lines.push(`Group ${i + 1}: ${g.join(", ")}`));
      if (groups.length) lines.push(fs.existsSync(path.join(t.store, "system", "merged.json")) ? "Joined graph: ready" : "Joined graph: not built yet (mem graph build)");
    }
    for (const p of t.parts) lines.push(`  ${p.name}: ${partStatus(t, p)}`);
  }
  return lines.join("\n");
}

export function clear(cwd: string): string {
  const t = resolve(cwd);
  if (building(t.store)) throw new Error("a build is running: try again when it ends");
  fs.rmSync(t.store, { recursive: true, force: true });
  return `removed the code graph of ${t.root} (${t.store})${t.kind === "container" ? "; the parts' own graphs are kept" : ""}`;
}

export function chooseKind(dir: string, kind: FolderKind | "clear", groups: string[][]): string {
  const f = findProject(dir);
  if (!f?.id) throw new Error(NO_PROJECT);
  const root = f.root;
  if (kind === "clear") { setFolderKind(root, null); return `forgot what ${root} is`; }
  if (!["system", "workspace", "mixed"].includes(kind)) throw new Error("usage: mem project kind system|workspace|mixed [--group a,b --group c,d] | --clear");
  if (isGitTop(root)) throw new Error(`${root} is a git repo: it is one project with one graph, nothing to choose`);
  const parts = findParts(root, graphSettings().container.max_depth).map((p) => p.name);
  if (parts.length < 2) throw new Error(`${root} holds ${parts.length} project(s): nothing to choose`);
  if (kind === "mixed") {
    if (!groups.length) {
      const d = cachedDetect(graphDir(f.id));
      groups = d?.groups ?? [];
      if (!groups.length) throw new Error("mixed needs the related groups: --group a,b --group c,d (names as shown by mem graph detect)");
    }
    const unknown = groups.flat().filter((x) => !parts.includes(x));
    if (unknown.length) throw new Error(`not projects in ${root}: ${unknown.join(", ")} (known: ${parts.join(", ")})`);
    // one part alone is not a group: it stays separate (agents often pass the separate ones as a group of their own)
    groups = groups.map((g) => [...new Set(g)]).filter((g) => g.length > 1);
    if (!groups.length) throw new Error("mixed needs at least one group of 2 or more related projects (--group a,b); projects in no group stay separate");
  }
  setFolderKind(root, { kind, ...(kind === "mixed" ? { groups } : {}), at: new Date().toISOString() });
  // build right away (in the background) instead of waiting for the next session start
  const started = graphSettings().enabled && graphSettings().on_session_start !== "off" && buildInBackground(root, graphDir(f.id));
  const what = kind === "workspace" ? "the map of its projects" : "each part's graph and the joined graph";
  const separate = kind === "mixed" ? parts.filter((p) => !groups.flat().includes(p)) : [];
  return `${root} is now a ${kind}${kind === "mixed" ? ` (joined: ${groups.map((g) => g.join(" + ")).join("; ")}${separate.length ? `; separate: ${separate.join(", ")}` : ""})` : ""}. ` +
    (started ? `Building ${what} now in the background (mem graph status to follow it).` : `Build ${what} with: mem graph build.`) +
    (kind === "workspace" ? " Each project gets its own graph when you work in it, or all at once with: mem graph build --all" : "");
}
