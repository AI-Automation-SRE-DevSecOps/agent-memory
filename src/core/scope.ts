import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { slug } from "./paths.js";

const git = (cwd: string, ...args: string[]) => {
  try {
    return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    return "";
  }
};

/** Files that mark the root of a project that has no git (checked nearest first). Not .claude/ or .cursor/:
 *  tools create those by themselves in any folder you work in (e.g. .claude/settings.local.json). */
const ROOT_MARKERS = ["package.json", "pyproject.toml", "requirements.txt", "go.mod", "Cargo.toml", "pom.xml", "build.gradle", "build.gradle.kts",
  "Dockerfile", "Makefile", "Chart.yaml", "CLAUDE.md", "AGENTS.md"];
const MAX_UP = 4; // how many parent folders to look at

/** Real path, so /var and /private/var (macOS links) compare equal. */
const real = (p: string) => { try { return fs.realpathSync(p); } catch { return path.resolve(p); } };

/** Folders that are never a project, even if one of the markers is in them. */
function neverProject(dir: string): boolean {
  const home = os.homedir();
  const plain = ["/", home, os.tmpdir(), "/tmp", "/private/tmp", "/var", "/Users", "/home",
    ...["Desktop", "Downloads", "Documents", "Library", "workspace", "projects", "src", "code", "dev", "repos", "git"].map((d) => path.join(home, d))];
  return plain.some((p) => real(p) === dir);
}

/** The project root of a folder without git: the nearest parent (up to MAX_UP) that has a project marker. */
export function markerRoot(cwd = process.cwd()): string | null {
  const home = real(os.homedir());
  let dir = real(cwd);
  for (let i = 0; i <= MAX_UP; i++) {
    if (dir === home || neverProject(dir)) return null; // never look above home, never use home-level folders
    if (ROOT_MARKERS.some((m) => fs.existsSync(path.join(dir, m)))) return dir;
    const up = path.dirname(dir);
    if (up === dir) return null;
    dir = up;
  }
  return null;
}

/** Name of a marker-root project: the name in package.json / pyproject.toml, else the folder name. */
function markerName(root: string): string {
  try {
    const n = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8")).name;
    if (typeof n === "string" && n.trim()) return n.replace(/^@[^/]+\//, "");
  } catch { /* none */ }
  try {
    const m = /^\s*name\s*=\s*["']([^"']+)/m.exec(fs.readFileSync(path.join(root, "pyproject.toml"), "utf8"));
    if (m) return m[1];
  } catch { /* none */ }
  return path.basename(root);
}

/**
 * Project id for a folder. Same project on two computers gives the same id:
 * MEM_PROJECT > git remote "origin" (owner-repo) > git top-level folder name
 * > (no git) the nearest folder with a project file (package.json, pyproject.toml, Dockerfile, ...): its declared name or folder name.
 * Nothing found = no project (only global memory).
 */
export function detectProject(cwd = process.cwd()): string | null {
  if (process.env.MEM_PROJECT) return slug(process.env.MEM_PROJECT);
  const remote = git(cwd, "remote", "get-url", "origin");
  if (remote) {
    const m = remote.replace(/\.git$/, "").match(/[:/]([^/:]+)\/([^/]+)$/);
    if (m) return slug(`${m[1]}-${m[2]}`);
  }
  const top = git(cwd, "rev-parse", "--show-toplevel");
  if (top) return slug(path.basename(top));
  const root = markerRoot(cwd);
  return root ? slug(markerName(root)) || null : null;
}

/** The folder a project lives in: the git top level, or the marker root. */
export function projectRoot(cwd = process.cwd()): string | null {
  return git(cwd, "rev-parse", "--show-toplevel") || markerRoot(cwd);
}

export const NO_PROJECT =
  "no project here (not in a git repo, and no project file such as package.json, pyproject.toml or Dockerfile in this folder or the ones above). " +
  "If this is about one project, pass its folder with --dir / project_dir. " +
  'Use scope "global" only if it is true for every project. If unsure, ask the user which project it is for.';

/** Project id for a folder, or an error that says what to do instead. */
export function requireProject(cwd = process.cwd()): string {
  const p = detectProject(cwd);
  if (!p) throw new Error(NO_PROJECT);
  return p;
}

/** Only two drawers: "global" (true everywhere) and "project" (this repo). "projects/<id>" names another project's drawer. */
export function resolveScope(spec: string | undefined, cwd = process.cwd()): string {
  const s = (spec ?? "project").trim();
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
