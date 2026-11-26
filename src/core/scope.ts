import { execFileSync } from "node:child_process";
import path from "node:path";
import { slug } from "./paths.js";

const git = (cwd: string, ...args: string[]) => {
  try {
    return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    return "";
  }
};

/**
 * Project id for a folder. Same repo on two computers gives the same id:
 * MEM_PROJECT > git remote "origin" (owner-repo) > git top-level folder name. Not a git repo = no project.
 */
export function detectProject(cwd = process.cwd()): string | null {
  if (process.env.MEM_PROJECT) return slug(process.env.MEM_PROJECT);
  const remote = git(cwd, "remote", "get-url", "origin");
  if (remote) {
    const m = remote.replace(/\.git$/, "").match(/[:/]([^/:]+)\/([^/]+)$/);
    if (m) return slug(`${m[1]}-${m[2]}`);
  }
  const top = git(cwd, "rev-parse", "--show-toplevel");
  return top ? slug(path.basename(top)) : null;
}

export const detectApp = () => (process.env.MEM_APP ? slug(process.env.MEM_APP) : null);
export const detectTeam = () => (process.env.MEM_TEAM ? slug(process.env.MEM_TEAM) : null);

/** Turn "global" | "project" | "app" | "team" | "projects/x" into a folder path inside memory. */
export function resolveScope(spec: string | undefined, cwd = process.cwd()): string {
  const s = (spec ?? "project").trim();
  if (s === "global") return "global";
  if (s === "project") {
    const p = detectProject(cwd);
    if (!p) throw new Error('not inside a git project: use scope "global", or set MEM_PROJECT');
    return `projects/${p}`;
  }
  if (s === "app") {
    const a = detectApp();
    if (!a) throw new Error('scope "app" needs MEM_APP (e.g. MEM_APP=report-bot)');
    return `apps/${a}`;
  }
  if (s === "team") {
    const t = detectTeam();
    if (!t) throw new Error('scope "team" needs MEM_TEAM (the team run id)');
    return `teams/${t}/notes`;
  }
  if (/^(projects|apps)\/[a-z0-9-]+$/.test(s) || /^teams\/[a-z0-9-]+\/notes$/.test(s)) return s;
  throw new Error(`unknown scope "${s}" (use global, project, app, team, projects/<id> or apps/<id>)`);
}

/** Scopes searched from here: global plus whatever project/app/team is active. */
export function searchChain(cwd = process.cwd()): string[] {
  const chain = ["global"];
  const p = detectProject(cwd);
  if (p) chain.push(`projects/${p}`);
  const a = detectApp();
  if (a) chain.push(`apps/${a}`);
  const t = detectTeam();
  if (t) chain.push(`teams/${t}/notes`);
  return chain;
}
