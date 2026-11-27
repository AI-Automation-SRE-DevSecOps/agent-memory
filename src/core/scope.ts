import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { inHome, slug, writeAtomic } from "./paths.js";

const git = (cwd: string, ...args: string[]) => {
  try {
    return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    return "";
  }
};

/** Files that make a folder a project (any language). Not .claude/ or .cursor/:
 *  tools create those by themselves in any folder you work in (e.g. .claude/settings.local.json). */
const ROOT_MARKERS = [".git", "package.json", "pyproject.toml", "requirements.txt", "setup.py", "go.mod", "Cargo.toml", "pom.xml",
  "build.gradle", "build.gradle.kts", "Gemfile", "composer.json", "mix.exs", "Package.swift", "pubspec.yaml", "Dockerfile", "Makefile",
  "Chart.yaml", "CLAUDE.md", "AGENTS.md"];

/** Real path, so /var and /private/var (macOS links) compare equal. */
export const real = (p: string) => { try { return fs.realpathSync(p); } catch { return path.resolve(p); } };

/** Folders that are never a project by themselves, even if a project file is in them (you can still choose one for them). */
function neverProject(dir: string): boolean {
  const home = os.homedir();
  const plain = ["/", home, os.tmpdir(), "/tmp", "/private/tmp", "/var", "/Users", "/home",
    ...["Desktop", "Downloads", "Documents", "Library", "workspace", "projects", "src", "code", "dev", "repos", "git"].map((d) => path.join(home, d))];
  return plain.some((p) => real(p) === dir);
}

/** Does this folder itself (not a parent) have git or a project file? */
const isProjectFolder = (dir: string) => !neverProject(dir) && ROOT_MARKERS.some((m) => fs.existsSync(path.join(dir, m)));

/** Project id of a folder that has git or a project file: owner-repo from its git remote, else the name in
 *  package.json / pyproject.toml, else the folder name. Same project on two computers gives the same id. */
function idOf(dir: string): string {
  if (fs.existsSync(path.join(dir, ".git"))) {
    const remote = git(dir, "remote", "get-url", "origin");
    const m = remote.replace(/\.git$/, "").match(/[:/]([^/:]+)\/([^/]+)$/);
    if (m) return slug(`${m[1]}-${m[2]}`);
  }
  try {
    const n = JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8")).name;
    if (typeof n === "string" && n.trim()) return slug(n.replace(/^@[^/]+\//, ""));
  } catch { /* none */ }
  try {
    const m = /^\s*name\s*=\s*["']([^"']+)/m.exec(fs.readFileSync(path.join(dir, "pyproject.toml"), "utf8"));
    if (m) return slug(m[1]);
  } catch { /* none */ }
  return slug(path.basename(dir));
}

// ---- Folders the user chose a project for (asked when a session starts in a folder that is not a project) ----

const foldersFile = () => inHome("folders.json");
/** folder (real path) -> project id, or "" = global only. Kept on this computer only (paths differ per computer). */
function chosen(): Record<string, string> {
  try { return JSON.parse(fs.readFileSync(foldersFile(), "utf8")); } catch { return {}; }
}

/** Remember the user's choice for a folder: a project id (new or existing), or null = global only. */
export function chooseProject(dir: string, project: string | null): string | null {
  const id = project === null ? "" : slug(project);
  if (project !== null && !id) throw new Error("give a project name");
  const all = chosen();
  all[real(dir)] = id;
  writeAtomic(foldersFile(), JSON.stringify(all, null, 2) + "\n");
  return id || null;
}

export interface Found { id: string | null; root: string; how: "env" | "chosen" | "folder" }

/**
 * Which project a folder belongs to. Looks at the folder, then its parents (commands are often run from a sub-folder):
 * the first folder that the user chose a project for, or that has git or a project file itself, decides.
 * MEM_PROJECT overrides everything. null = no project (global only).
 */
export function findProject(cwd = process.cwd()): Found | null {
  if (process.env.MEM_PROJECT) return { id: slug(process.env.MEM_PROJECT), root: real(cwd), how: "env" };
  const picks = chosen();
  const home = real(os.homedir());
  let dir = real(cwd);
  const start = dir;
  for (;;) {
    // A choice covers its sub-folders, except one made for home or a home-level folder (~/workspace, ~/Desktop ...): that covers only itself.
    if (dir in picks && (dir === start || !neverProject(dir))) return { id: picks[dir] || null, root: dir, how: "chosen" };
    if (dir === home) return null; // never look above home
    if (isProjectFolder(dir)) return { id: idOf(dir), root: dir, how: "folder" };
    const up = path.dirname(dir);
    if (up === dir) return null;
    dir = up;
  }
}

/**
 * The folder a session starts in decides by itself: it is a project if it has git or a project file, or the user chose one for it.
 * Otherwise the user is asked (see `startQuestion`). Returns null when the user has to be asked.
 */
export function startProject(cwd: string): Found | null | "ask" {
  if (process.env.MEM_PROJECT) return findProject(cwd);
  const dir = real(cwd);
  const picks = chosen();
  if (dir in picks) return { id: picks[dir] || null, root: dir, how: "chosen" };
  if (isProjectFolder(dir)) return { id: idOf(dir), root: dir, how: "folder" };
  // A parent the user already chose for (e.g. "global only" for a whole folder tree) also counts; home-level choices don't (see findProject).
  const f = findProject(cwd);
  if (f?.how === "chosen") return f;
  return "ask";
}

/** What the session is told when it starts in a folder that is not a project yet. */
export function startQuestion(cwd: string, existing: string[]): string {
  const dir = real(cwd);
  const above = findProject(path.dirname(dir));
  const suggest = slug(path.basename(dir));
  const options = [
    `1. New memory for this folder (name "${suggest}", or one the user types)`,
    `2. Use an existing project${above?.id ? ` (the one above this folder: "${above.id}")` : ""}${existing.length ? `; existing: ${existing.slice(0, 8).join(", ")}` : ""}`,
    "3. None: global memory only",
  ];
  return `This folder (${dir}) has no git and no project file, so it has no project memory yet. ` +
    "Before any other work, ask the user (AskUserQuestion) which project memory to use here; don't choose for them:\n" + options.join("\n") +
    "\nThen record their answer once: `mem project use <name>` (new or existing) or `mem project use --none` " +
    "(MCP: memory_project_use). It is remembered for this folder, so the user is not asked again. " +
    "Until the user has answered, memory refuses every other call.";
}

/** Project id for a folder, or null. */
export function detectProject(cwd = process.cwd()): string | null {
  return findProject(cwd)?.id ?? null;
}

/** The folder the project was found at (its git or project-file folder, or the folder the user chose for). */
export function projectRoot(cwd = process.cwd()): string | null {
  const f = findProject(cwd);
  return f?.id ? f.root : null;
}

export const NO_PROJECT =
  "no project memory for this folder (no git or project file here, and none chosen). " +
  "Ask the user which project memory to use, then run `mem project use <name>` (or --none for global only), " +
  "or pass the project's folder with --dir / project_dir.";

/** Project id for a folder, or an error that says what to do instead. */
export function requireProject(cwd = process.cwd()): string {
  const p = detectProject(cwd);
  if (!p) throw new Error(NO_PROJECT);
  return p;
}

export const SCOPE_NEEDED =
  'choose where this note belongs: scope "global" = true in any repo (e.g. how a library or tool behaves), ' +
  'scope "project" = only this project (its rules, design, names, values).';

/** Only two drawers: "global" (true everywhere) and "project" (this project). "projects/<id>" names another project's drawer.
 *  There is no default: whoever saves decides, from what the note says. */
export function resolveScope(spec: string | undefined, cwd = process.cwd()): string {
  const s = (spec ?? "").trim();
  if (!s) throw new Error(SCOPE_NEEDED);
  if (s === "global") return "global";
  if (s === "project") return `projects/${requireProject(cwd)}`;
  if (/^projects\/[a-z0-9-]+$/.test(s)) return s;
  throw new Error(`unknown scope "${s}" (use global, project, or projects/<id> for another project; see mem projects)`);
}

/** Drawers searched from here: global plus this project, if any. */
export function searchChain(cwd = process.cwd()): string[] {
  const p = detectProject(cwd);
  return p ? ["global", `projects/${p}`] : ["global"];
}
