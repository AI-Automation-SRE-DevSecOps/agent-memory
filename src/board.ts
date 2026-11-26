import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { findSecret } from "./core/policy.js";
import { inHome, slug, today } from "./core/paths.js";
import { noteFile, writeNote } from "./core/notes.js";
import { resolveScope } from "./core/scope.js";

/**
 * Team board for sub-agents (BA, Dev, QC ... any role names).
 * One immutable file per post in teams/<run>/board/, so parallel agents never overwrite each other.
 * Closing an item is a new "status" post; open/answered/closed is worked out from the posts.
 */
export interface Post {
  id: string; run: string; role: string; kind: string; title: string; body: string;
  to?: string; reply_to?: string; ref?: string; status?: string; tags?: string[]; file?: string;
}
export type View = Post & { state?: string };

const boardDir = (run: string) => inHome("teams", slug(run), "board");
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
export function post(input: Omit<Post, "id" | "file">): Post {
  if (findSecret(`${input.title}\n${input.body}`)) throw new Error("rejected: post looks like it contains a secret");
  const dir = boardDir(input.run), tmpDir = inHome("teams", slug(input.run), ".tmp");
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

export function all(run: string): Post[] {
  const dir = boardDir(run);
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

export function read(run: string, f: Filter = {}): View[] {
  const posts = all(run), st = states(posts);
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

export const close = (run: string, target: string, role: string, why = "") =>
  post({ run, role, kind: "status", ref: target, status: "closed", title: `close ${target}`, body: why });

/** Copy lasting decisions and lessons into project memory as normal notes (safe to run twice). */
export function promote(run: string, scope = "project", cwd = process.cwd()) {
  const target = resolveScope(scope, cwd);
  const written: string[] = [];
  for (const p of read(run, { kind: "decision,lesson" })) {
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

/** Move the board to teams/<run>/archive/ and write a one-file digest. */
export function archive(run: string) {
  const posts = all(run);
  const base = inHome("teams", slug(run), "archive");
  fs.mkdirSync(base, { recursive: true });
  const stamp = new Date().toISOString().replace(/[-:.]/g, "");
  fs.writeFileSync(path.join(base, `board-${stamp}.jsonl`), posts.map((p) => JSON.stringify(p)).join("\n") + "\n");
  if (fs.existsSync(boardDir(run))) fs.renameSync(boardDir(run), path.join(base, `board-${stamp}`));
  fs.rmSync(inHome("teams", slug(run), ".tmp"), { recursive: true, force: true });
  return { archived: posts.length };
}

export const activeBoards = () =>
  fs.existsSync(inHome("teams")) ? fs.readdirSync(inHome("teams")).filter((r) => fs.existsSync(boardDir(r))) : [];
