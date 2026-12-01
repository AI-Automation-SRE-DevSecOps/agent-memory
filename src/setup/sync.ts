import fs from "node:fs";
import { execFileSync } from "node:child_process";
import { inHome, memHome } from "../core/paths.js";

const git = (...args: string[]) =>
  execFileSync("git", ["-C", memHome(), ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const tryGit = (...args: string[]) => { try { return git(...args); } catch { return null; } };

export const isRepo = () => fs.existsSync(inHome(".git"));

const IGNORE = [".index/", ".dreams/", ".logs/", "runs/", "folders.json", "projects/*/teams/*/*", "!projects/*/teams/*/report.md", ".install.json", "stats/.compact.lock", "folder-kinds.json", "projects/*/codegraph/*", "!projects/*/codegraph/digest.md", ""].join("\n");

/** Make the memory folder a git repo: local history and undo for every cleanup. */
export function ensureRepo() {
  fs.mkdirSync(memHome(), { recursive: true });
  if (!isRepo()) git("init", "-q");
  fs.writeFileSync(inHome(".gitignore"), IGNORE);
  // The usage log is append-only, so two computers' lines can simply be combined.
  fs.writeFileSync(inHome(".gitattributes"), "stats/events.jsonl merge=union\n");
}

const identity = () => (tryGit("config", "user.email") ? [] : ["-c", "user.name=agent-memory", "-c", "user.email=agent-memory@localhost"]);

/** Commit everything that changed (no-op when nothing changed or the folder is not a repo). */
export function commitAll(message: string): boolean {
  if (!isRepo()) return false;
  tryGit("add", "-A");
  if (!tryGit("status", "--porcelain")) return false;
  return tryGit(...identity(), "commit", "-q", "-m", message) !== null;
}

export function setRemote(url: string) {
  if (tryGit("remote", "get-url", "origin") !== null) git("remote", "set-url", "origin", url);
  else git("remote", "add", "origin", url);
}

export const remoteUrl = () => tryGit("remote", "get-url", "origin");

/** Commit, pull (merge), push. Conflicting edits of the same note stop the sync instead of guessing. */
export function sync(): { pulled: boolean; pushed: boolean; message: string } {
  if (!isRepo()) throw new Error("memory folder is not a git repo; run mem setup");
  commitAll("memory: sync");
  if (!remoteUrl()) return { pulled: false, pushed: false, message: "no remote configured (mem setup --sync <url>)" };
  const branch = git("rev-parse", "--abbrev-ref", "HEAD");
  let pulled = false;
  if (tryGit("ls-remote", "--exit-code", "--heads", "origin", branch) !== null) {
    try { git(...identity(), "pull", "--no-rebase", "--no-edit", "-q", "origin", branch); pulled = true; }
    catch (e: any) {
      tryGit("merge", "--abort");
      throw new Error(`sync stopped: the same note was changed on two computers. Resolve it in ${memHome()} with git, then run mem sync.\n${e.stderr ?? e.message}`);
    }
  }
  git("push", "-q", "-u", "origin", branch);
  return { pulled, pushed: true, message: `synced with ${remoteUrl()}` };
}

export function cloneInto(url: string) {
  if (fs.existsSync(memHome()) && fs.readdirSync(memHome()).length) throw new Error(`${memHome()} already exists and is not empty`);
  execFileSync("git", ["clone", "-q", url, memHome()], { stdio: ["ignore", "pipe", "pipe"] });
}

export const lastCommitDate = () => tryGit("log", "-1", "--format=%cI");
