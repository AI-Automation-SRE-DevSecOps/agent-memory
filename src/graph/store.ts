import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import { inHome, writeAtomic } from "../core/paths.js";
import { real } from "../core/scope.js";

/**
 * Where a project's graph lives: projects/<id>/codegraph/ in memory (never in the user's repo).
 *   graph.json      this project's graph (nodes, links, areas)       graph.html   the interactive view
 *   cache.json      what each file declares, by size + time: unchanged files are not parsed again
 *   system/         a system folder only: merged.json + graph.html (all parts joined, plus links between them)
 *   links.json      a system folder only: the links found between its parts
 *   map.json        a folder of several projects: its parts and their graph status
 *   meta.json       what was built, from which code state, when, and the last error
 *   digest.md       the short summary sessions get at start
 * Graphs are caches (rebuilt from code), so they are not backed up; digest.md is small and is.
 */
export const graphDir = (project: string) => inHome("projects", project, "codegraph");

export interface Meta {
  kind: "project" | "system" | "workspace" | "mixed";
  root: string;
  fingerprint: string;
  built_at: string;      // when the graph last changed
  checked_at?: string;   // when it was last checked (a check that finds nothing new doesn't move built_at)
  engine: string;
  engine_version?: string | null;
  summary?: string;
  nodes?: number;
  edges?: number;
  parts?: { name: string; project: string; dir: string }[];
  status: "ok" | "failed" | "skipped";
  error?: string;
  took_ms?: number;
}

/** All functions below take a store folder: graphDir(project), or a part's folder inside a system's store. */
export function readMeta(store: string): Meta | null {
  try { return JSON.parse(fs.readFileSync(path.join(store, "meta.json"), "utf8")); } catch { return null; }
}
export function writeMeta(store: string, m: Meta) { writeAtomic(path.join(store, "meta.json"), JSON.stringify(m, null, 2) + "\n"); }
export function readDigest(store: string): string | null {
  try { return fs.readFileSync(path.join(store, "digest.md"), "utf8").trim() || null; } catch { return null; }
}
export function writeDigest(store: string, text: string) { writeAtomic(path.join(store, "digest.md"), text.trim() + "\n"); }

// ---------- one build per project at a time ----------
const lockFile = (store: string) => path.join(store, ".lock");
const STALE_LOCK_MS = 30 * 60_000;

/** Take the build lock, or null if another live build holds it. A lock from a dead process or older than 30 min is taken over. */
export function lock(store: string): (() => void) | null {
  const f = lockFile(store);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  for (let i = 0; i < 2; i++) {
    try {
      fs.writeFileSync(f, JSON.stringify({ pid: process.pid, at: Date.now() }), { flag: "wx" });
      return () => { try { fs.rmSync(f, { force: true }); } catch { /* gone */ } };
    } catch {
      if (!lockIsStale(f)) return null;
      fs.rmSync(f, { force: true });
    }
  }
  return null;
}
function lockIsStale(f: string): boolean {
  try {
    const j = JSON.parse(fs.readFileSync(f, "utf8"));
    if (Date.now() - Number(j.at) > STALE_LOCK_MS) return true;
    try { process.kill(Number(j.pid), 0); return false; } catch { return true; }
  } catch { return true; }
}
export function building(store: string): boolean {
  const f = lockFile(store);
  return fs.existsSync(f) && !lockIsStale(f);
}

// ---------- code state: is the graph fresh? ----------
const SKIP_DIRS = new Set([".git", "node_modules", "dist", "build", "out", "target", ".venv", "venv", "__pycache__", ".next", ".nuxt", ".cache",
  "vendor", "coverage", ".idea", ".vscode", ".terraform", ".gradle", "Pods", "graphify-out", ".DS_Store"]);

const git = (cwd: string, ...args: string[]) => {
  try { return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 5000 }).trim(); }
  catch { return null; }
};
export const isGitTop = (dir: string) => { const t = git(dir, "rev-parse", "--show-toplevel"); return !!t && real(t) === real(dir); };

/** A short hash of the code state of a folder. Same hash = same code = graph is fresh.
 *  Git repo: HEAD + uncommitted changes (names and modification times). Other folders: file names, sizes and times
 *  (stops after maxFiles and returns "too-big"). */
export function fingerprint(root: string, maxFiles: number): string {
  const h = crypto.createHash("sha1");
  if (isGitTop(root)) {
    h.update(git(root, "rev-parse", "HEAD") || "no-commits");
    const st = git(root, "status", "--porcelain", "--untracked-files=all") ?? "";
    for (const line of st.split("\n").filter(Boolean)) {
      const f = line.slice(3).split(" -> ").pop()!.replace(/^"|"$/g, "");
      let m = "gone";
      try { const s = fs.statSync(path.join(root, f)); m = `${s.size}:${s.mtimeMs}`; } catch { /* deleted */ }
      h.update(`${line}|${m}\n`);
    }
    return "git:" + h.digest("hex").slice(0, 16);
  }
  let n = 0;
  const walk = (dir: string): boolean => {
    let ents: fs.Dirent[];
    try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return true; }
    ents.sort((a, b) => (a.name < b.name ? -1 : 1));
    for (const e of ents) {
      if (SKIP_DIRS.has(e.name)) continue;
      const p = path.join(dir, e.name);
      if (e.isDirectory()) { if (!walk(p)) return false; continue; }
      if (!e.isFile()) continue;
      if (++n > maxFiles) return false;
      try { const s = fs.statSync(p); h.update(`${p}|${s.size}|${s.mtimeMs}\n`); } catch { /* raced */ }
    }
    return true;
  };
  if (!walk(root)) return "too-big";
  return "fs:" + h.digest("hex").slice(0, 16);
}

/** Walk code files below a folder (used to scan for links between parts). Skips build output and dependencies. */
export function* codeFiles(root: string, max: number, exts: RegExp): Generator<string> {
  let n = 0;
  const stack = [root];
  while (stack.length) {
    const dir = stack.pop()!;
    let ents: fs.Dirent[];
    try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { continue; }
    for (const e of ents) {
      if (SKIP_DIRS.has(e.name) || (e.name.startsWith(".") && e.name !== ".env" && !e.name.startsWith(".env."))) continue;
      const p = path.join(dir, e.name);
      if (e.isDirectory()) stack.push(p);
      else if (e.isFile() && exts.test(e.name)) { yield p; if (++n >= max) return; }
    }
  }
}

// ---------- what the user said a folder of several projects is ----------
export type FolderKind = "system" | "workspace" | "mixed";
export interface KindChoice { kind: FolderKind; groups?: string[][]; at: string }
const kindsFile = () => inHome("folder-kinds.json"); // per computer, like folders.json (paths differ per computer)

function kinds(): Record<string, KindChoice> {
  try { return JSON.parse(fs.readFileSync(kindsFile(), "utf8")); } catch { return {}; }
}
export function folderKind(dir: string): KindChoice | null { return kinds()[real(dir)] ?? null; }
export function setFolderKind(dir: string, c: KindChoice | null) {
  const all = kinds();
  if (c) all[real(dir)] = c; else delete all[real(dir)];
  writeAtomic(kindsFile(), JSON.stringify(all, null, 2) + "\n");
}
