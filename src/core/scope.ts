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

/** Manifest files that make a folder a project (any language). Not .claude/ or .cursor/:
 *  tools create those by themselves in any folder you work in (e.g. .claude/settings.local.json). */
const MANIFESTS = new Set(["package.json", "deno.json", "pyproject.toml", "requirements.txt", "setup.py", "setup.cfg", "Pipfile", "go.mod",
  "Cargo.toml", "pom.xml", "build.gradle", "build.gradle.kts", "settings.gradle", "build.sbt", "Gemfile", "composer.json", "mix.exs",
  "Package.swift", "Podfile", "pubspec.yaml", "CMakeLists.txt", "Makefile", "stack.yaml", "project.clj", "deps.edn", "DESCRIPTION",
  "Dockerfile", "docker-compose.yml", "compose.yaml", "Chart.yaml", "serverless.yml", "CLAUDE.md", "AGENTS.md"]);
const MANIFEST_EXT = /\.(csproj|fsproj|vbproj|sln|tf|cabal|gemspec|nimble)$/;

/** Real path, so /var and /private/var (macOS links) compare equal. */
export const real = (p: string) => { try { return fs.realpathSync(p); } catch { return path.resolve(p); } };

/** Folders that are never a project by themselves, even if a project file is in them (you can still choose one for them). */
export function neverProject(dir: string): boolean {
  const home = os.homedir();
  const plain = ["/", home, os.tmpdir(), "/tmp", "/private/tmp", "/var", "/Users", "/home",
    ...["Desktop", "Downloads", "Documents", "Library", "workspace", "projects", "src", "code", "dev", "repos", "git"].map((d) => path.join(home, d))];
  return plain.some((p) => real(p) === dir);
}

/** Owner-repo from a git remote URL (git@github.com:owner/repo.git, https://host/owner/repo). */
const remoteId = (url: string) => {
  const m = url.trim().replace(/\.git$/, "").match(/[:/]([^/:]+)\/([^/]+)$/);
  return m ? slug(`${m[1]}-${m[2]}`) : null;
};

/** Steps 1-2: the git repo this folder is in (git finds it from any sub-folder; the nearest repo wins for nested repos).
 *  1. `git remote -v` (origin first) -> owner-repo.  2. a git repo without a remote -> the repo folder's name.
 *  If the git command can't run, a .git entry in this folder or above is used instead. Home and home-level folders never count. */
function gitProject(dir: string): Found | null {
  let top = git(dir, "rev-parse", "--show-toplevel");
  if (!top) { // git missing or not a repo: look for a .git entry ourselves
    for (let d = dir; ; d = path.dirname(d)) {
      if (fs.existsSync(path.join(d, ".git"))) { top = d; break; }
      if (d === path.dirname(d) || d === real(os.homedir())) break;
    }
  }
  if (!top || neverProject(real(top))) return null;
  const remotes = git(dir, "remote", "-v").split("\n").filter(Boolean);
  const pick = remotes.find((r) => r.startsWith("origin\t")) ?? remotes[0];
  const id = (pick && remoteId(pick.split(/\s+/)[1] ?? "")) || slug(path.basename(top));
  return { id, root: real(top), how: "folder" };
}

/** Step 3: a manifest file in this exact folder? */
export function hasManifest(dir: string): boolean {
  if (neverProject(dir)) return false;
  try { return fs.readdirSync(dir).some((f) => MANIFESTS.has(f) || MANIFEST_EXT.test(f)); } catch { return false; }
}

/** Name of a manifest project: its declared name (package.json, pyproject.toml, Cargo.toml, go.mod), else the folder name. */
function manifestId(dir: string): string {
  const read = (f: string) => { try { return fs.readFileSync(path.join(dir, f), "utf8"); } catch { return ""; } };
  try {
    const n = JSON.parse(read("package.json") || "{}").name;
    if (typeof n === "string" && n.trim()) return slug(n.replace(/^@[^/]+\//, ""));
  } catch { /* not json */ }
  const toml = /^\s*name\s*=\s*["']([^"']+)/m.exec(read("pyproject.toml")) ?? /^\s*name\s*=\s*["']([^"']+)/m.exec(read("Cargo.toml"));
  if (toml) return slug(toml[1]);
  const mod = /^module\s+(\S+)/m.exec(read("go.mod"));
  if (mod) return slug(mod[1].split("/").pop()!);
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
 * Which project a folder belongs to, in this order:
 *   0. MEM_PROJECT (always wins), then a project the user chose for this folder or a folder above it (`mem project use`)
 *   1. the git remote of the repo the folder is in (`git remote -v`), from any sub-folder
 *   2. a git repo without a remote: the repo folder's name
 *   3. the nearest folder (this one or above) with a manifest file: package.json, pyproject.toml, go.mod, *.csproj, ...
 *   null = none of these (the user is asked when a session starts here).
 */
export function findProject(cwd = process.cwd()): Found | null {
  if (process.env.MEM_PROJECT) return { id: slug(process.env.MEM_PROJECT), root: real(cwd), how: "env" };
  const picks = chosen();
  const home = real(os.homedir());
  const start = real(cwd);
  // 0. the user's own answer for this folder or the nearest folder above (a home-level folder's answer covers only itself)
  let pick: Found | null = null;
  for (let dir = start; ; dir = path.dirname(dir)) {
    if (dir in picks && (dir === start || !neverProject(dir))) { pick = { id: picks[dir] || null, root: dir, how: "chosen" }; break; }
    if (dir === home || dir === path.dirname(dir)) break;
  }
  // 1-2. git. The closer one wins: an answer given for a folder inside the repo (e.g. a new app in an empty folder of it)
  // beats the repo; an answer for a folder around the repo (e.g. ~/workspace/org) doesn't.
  const g = gitProject(start);
  if (pick && (!g || pick.root.length >= g.root.length)) return pick;
  if (g) return g;
  if (pick) return pick;
  // 3. manifest files
  for (let dir = start; ; dir = path.dirname(dir)) {
    if (dir === home || dir === path.dirname(dir)) return null;
    if (hasManifest(dir)) return { id: manifestId(dir), root: dir, how: "folder" };
  }
}

/** 4. A session that starts where none of the steps find a project asks the user (see `startQuestion`). */
export function startProject(cwd: string): Found | null | "ask" {
  return findProject(cwd) ?? "ask";
}

/** What the session is told when it starts in a folder that is not a project yet. */
export function startQuestion(cwd: string, existing: string[]): string {
  const dir = real(cwd);
  const suggest = slug(path.basename(dir));
  const options = [
    `1. New memory for this folder (name "${suggest}", or one the user types)`,
    `2. Use an existing project${existing.length ? `; existing: ${existing.slice(0, 8).join(", ")}` : ""}`,
    "3. None: global memory only",
  ];
  return `This folder (${dir}) is not in a git repo and has no project file (package.json, pyproject.toml, ...), so it has no project memory yet. ` +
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
