import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { findSecret } from "./core/policy.js";
import { DAY_MS, inHome, slug, today } from "./core/paths.js";
import { noteFile, writeNote } from "./core/notes.js";
import { requireProject, resolveScope } from "./core/scope.js";

/**
 * Team runs for sub-agents (BA, Dev, QC ... any role names), kept inside the project they work on:
 *   projects/<project>/teams/<run>/          the run folder: the team's working files (brief, backlog, reports)
 *   projects/<project>/teams/<run>/board/    the board: one immutable file per post, so parallel agents never overwrite each other
 * Run folders are short-term: never indexed as notes, not backed up (except report.md), removed after teams.keep_days.
 * Closing an item is a new "status" post; open/answered/closed is worked out from the posts.
 */
export const teamsDir = (cwd = process.cwd()) => inHome("projects", requireProject(cwd), "teams");
export const teamDir = (run: string, cwd = process.cwd()) => path.join(teamsDir(cwd), slug(run));
const boardDir = (run: string, cwd?: string) => path.join(teamDir(run, cwd), "board");

/** The run folder for this project's run (created if missing). Roles write the run's files here. */
export function runPath(run: string, cwd = process.cwd()): string {
  const dir = teamDir(run, cwd);
  fs.mkdirSync(path.join(dir, "board"), { recursive: true });
  return dir;
}

/** This project's runs, newest first, with open board items and whether the run has a report. */
export function runs(cwd = process.cwd()) {
  const base = teamsDir(cwd);
  if (!fs.existsSync(base)) return [];
  return fs.readdirSync(base, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => {
    const dir = path.join(base, e.name);
    const open = read(e.name, { status: "open" }, cwd).length;
    const report = path.join(dir, "report.md");
    return { run: e.name, path: dir, open, done: fs.existsSync(report), changed: new Date(newest(dir)).toISOString().slice(0, 16) };
  }).sort((a, b) => b.changed.localeCompare(a.changed));
}

function newest(dir: string): number {
  let t = fs.statSync(dir).mtimeMs;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    t = Math.max(t, e.isDirectory() ? newest(p) : fs.statSync(p).mtimeMs);
  }
  return t;
}

/** Team runs in progress (no report.md yet) in every project, as "projects/<p>/teams/<run>". */
export function activeRuns(): string[] {
  const root = inHome("projects"), out: string[] = [];
  if (!fs.existsSync(root)) return out;
  for (const p of fs.readdirSync(root)) {
    const base = path.join(root, p, "teams");
    if (!fs.existsSync(base)) continue;
    for (const r of fs.readdirSync(base))
      if (fs.statSync(path.join(base, r)).isDirectory() && !fs.existsSync(path.join(base, r, "report.md"))) out.push(`${p}/${r}`);
  }
  return out;
}

/** Remove run folders untouched for keepDays, in every project. report.md is kept as the record. */
export function pruneRuns(keepDays: number): string[] {
  const root = inHome("projects"), removed: string[] = [];
  if (!fs.existsSync(root) || keepDays <= 0) return removed;
  for (const p of fs.readdirSync(root)) {
    const base = path.join(root, p, "teams");
    if (!fs.existsSync(base)) continue;
    for (const r of fs.readdirSync(base)) {
      const dir = path.join(base, r);
      if (!fs.statSync(dir).isDirectory() || Date.now() - newest(dir) < keepDays * DAY_MS) continue;
      for (const e of fs.readdirSync(dir)) if (e !== "report.md") fs.rmSync(path.join(dir, e), { recursive: true, force: true });
      removed.push(`projects/${p}/teams/${r}`);
    }
  }
  return removed;
}
export interface Post {
  id: string; run: string; role: string; kind: string; title: string; body: string;
  to?: string; reply_to?: string; ref?: string; status?: string; tags?: string[]; file?: string;
}
export type View = Post & { state?: string };

const FIELDS = ["id", "run", "role", "kind", "to", "reply_to", "ref", "status", "title", "tags"] as const;
const OPENABLE = new Set(["question", "issue", "task"]);

const newId = () => `${new Date().toISOString().replace(/[-:.]/g, "")}-${crypto.randomBytes(4).toString("hex")}`;

function serialize(p: Post) {
  const head = FIELDS.filter((k) => p[k] !== undefined).map((k) => `${k}: ${JSON.stringify(p[k])}`);
  return `---\n${head.join("\n")}\n---\n${p.body}\n`;
}
function parse(text: string, file: string): Post | null {
  const m = /^---\n([\s\S]*?)\n---\n([\s\S]*)$/.exec(text);
  if (!m) return null;
  const o: any = {};
  for (const line of m[1].split("\n")) { const i = line.indexOf(": "); if (i > 0) o[line.slice(0, i)] = JSON.parse(line.slice(i + 2)); }
  return { ...o, body: m[2].replace(/\n$/, ""), file };
}

/** Publish atomically: write a private temp file, then hard-link it into the board (fails if the name exists). */
export function post(input: Omit<Post, "id" | "file">, cwd = process.cwd()): Post {
  if (findSecret(`${input.title}\n${input.body}`)) throw new Error("rejected: post looks like it contains a secret");
  const dir = boardDir(input.run, cwd), tmpDir = path.join(teamDir(input.run, cwd), ".tmp");
  fs.mkdirSync(dir, { recursive: true });
  fs.mkdirSync(tmpDir, { recursive: true });
  for (let attempt = 0; attempt < 5; attempt++) {
    const p: Post = { ...input, run: slug(input.run), id: newId() };
    const name = `${p.id}-${slug(p.role, 20)}-${slug(p.title, 40)}.md`;
    const tmp = path.join(tmpDir, `${name}.${process.pid}`);
    fs.writeFileSync(tmp, serialize(p), { flag: "wx" });
    try { fs.linkSync(tmp, path.join(dir, name)); return { ...p, file: name }; }
    catch (e: any) { if (e.code !== "EEXIST") throw e; }
    finally { fs.unlinkSync(tmp); }
  }
  throw new Error("could not create a unique post id");
}

export function all(run: string, cwd = process.cwd()): Post[] {
  const dir = boardDir(run, cwd);
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter((f) => f.endsWith(".md")).sort()
    .map((f) => parse(fs.readFileSync(path.join(dir, f), "utf8"), f)).filter((p): p is Post => !!p);
}

function states(posts: Post[]) {
  const st = new Map<string, string>();
  for (const p of posts) if (OPENABLE.has(p.kind)) st.set(p.id, "open");
  for (const p of posts) {
    if (p.kind === "answer" && p.reply_to && st.get(p.reply_to) === "open") st.set(p.reply_to, "answered");
    if (p.kind === "status" && p.ref && st.has(p.ref)) st.set(p.ref, p.status ?? "closed");
  }
  return st;
}

export interface Filter { for?: string; kind?: string; status?: string; since?: string; thread?: string; role?: string; limit?: number }

export function read(run: string, f: Filter = {}, cwd = process.cwd()): View[] {
  const posts = all(run, cwd), st = states(posts);
  let out: View[] = posts.map((p) => ({ ...p, state: st.get(p.id) }));
  if (f.for) out = out.filter((p) => p.to === f.for || p.to === "all" || !p.to);
  if (f.role) out = out.filter((p) => p.role === f.role);
  if (f.kind) { const ks = f.kind.split(","); out = out.filter((p) => ks.includes(p.kind)); }
  if (f.status) out = out.filter((p) => p.state === f.status);
  if (f.since) out = out.filter((p) => p.id > f.since!);
  if (f.thread) {
    const ids = new Set([f.thread]);
    for (let grew = true; grew;) {
      grew = false;
      for (const p of posts) { const parent = p.reply_to ?? p.ref; if (parent && ids.has(parent) && !ids.has(p.id)) { ids.add(p.id); grew = true; } }
    }
    out = out.filter((p) => ids.has(p.id));
  }
  return f.limit ? out.slice(-f.limit) : out;
}

export const formatPost = (p: View) =>
  `${p.id} [${p.kind}${p.state ? "/" + p.state : ""}] ${p.role}${p.to ? " -> " + p.to : ""}${p.reply_to ? " re:" + p.reply_to : ""}${p.ref ? " ref:" + p.ref : ""} | ${p.title}`;

export const close = (run: string, target: string, role: string, why = "", cwd = process.cwd()) =>
  post({ run, role, kind: "status", ref: target, status: "closed", title: `close ${target}`, body: why }, cwd);

/** Copy lasting decisions and lessons into project memory as normal notes (safe to run twice). */
export function promote(run: string, scope = "project", cwd = process.cwd()) {
  const target = resolveScope(scope, cwd);
  const written: string[] = [];
  for (const p of read(run, { kind: "decision,lesson" }, cwd)) {
    const name = `${slug(p.title, 45)}-${p.id.slice(-6)}`;
    if (fs.existsSync(noteFile(target, name))) continue;
    const reason = p.body.split("\n")[0] || `decided on team board ${run}`;
    writeNote({
      name, type: p.kind === "lesson" ? "lesson" : "decision", scope: target, summary: p.title,
      tags: ["team-board", p.role, ...(p.tags ?? [])], body: p.body, updated: today(), confidence: 0.7,
      fields: { ...(p.kind === "decision" ? { reason } : {}), source: `teams/${p.run}/board/${p.file}` },
    });
    written.push(`${target}/${name}`);
  }
  return written;
}

/** Move the board to <run>/archive/ and write a one-file digest. */
export function archive(run: string, cwd = process.cwd()) {
  const posts = all(run, cwd);
  const base = path.join(teamDir(run, cwd), "archive");
  fs.mkdirSync(base, { recursive: true });
  const stamp = new Date().toISOString().replace(/[-:.]/g, "");
  fs.writeFileSync(path.join(base, `board-${stamp}.jsonl`), posts.map((p) => JSON.stringify(p)).join("\n") + "\n");
  if (fs.existsSync(boardDir(run, cwd))) fs.renameSync(boardDir(run, cwd), path.join(base, `board-${stamp}`));
  fs.rmSync(path.join(teamDir(run, cwd), ".tmp"), { recursive: true, force: true });
  return { archived: posts.length };
}
