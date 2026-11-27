import fs from "node:fs";
import path from "node:path";
import { DAY_MS, inHome, slug } from "./core/paths.js";
import { requireProject } from "./core/scope.js";

/**
 * Team runs: a place for any multi-agent workflow (e.g. a team of role sub-agents) to keep a run's working files,
 * inside the project they work on:
 *   projects/<project>/teams/<run>/
 * What goes in the folder is the workflow's business (brief, board, reports ...); memory only gives the place and cleans it up.
 * Run folders are short-term: never indexed as notes, not backed up (except report.md), emptied after teams.keep_days.
 * Lasting lessons from a run are saved as normal notes (the stop hook asks for them when the run's report.md is written).
 */
export const teamsDir = (cwd = process.cwd()) => inHome("projects", requireProject(cwd), "teams");
export const teamDir = (run: string, cwd = process.cwd()) => path.join(teamsDir(cwd), slug(run));

/** The run folder for this project's run (created if missing). */
export function runPath(run: string, cwd = process.cwd()): string {
  const dir = teamDir(run, cwd);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

/** This project's runs, newest first: done = the run has a report.md. */
export function runs(cwd = process.cwd()) {
  const base = teamsDir(cwd);
  if (!fs.existsSync(base)) return [];
  return fs.readdirSync(base, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => {
    const dir = path.join(base, e.name);
    return { run: e.name, path: dir, done: fs.existsSync(path.join(dir, "report.md")), changed: new Date(newest(dir)).toISOString().slice(0, 16) };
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

/** Empty run folders untouched for keepDays, in every project. report.md is kept as the record. */
export function pruneRuns(keepDays: number): string[] {
  const root = inHome("projects"), removed: string[] = [];
  if (!fs.existsSync(root) || keepDays <= 0) return removed;
  for (const p of fs.readdirSync(root)) {
    const base = path.join(root, p, "teams");
    if (!fs.existsSync(base)) continue;
    for (const r of fs.readdirSync(base)) {
      const dir = path.join(base, r);
      if (!fs.statSync(dir).isDirectory() || Date.now() - newest(dir) < keepDays * DAY_MS) continue;
      const left = fs.readdirSync(dir).filter((e) => e !== "report.md");
      if (!left.length) continue;
      for (const e of left) fs.rmSync(path.join(dir, e), { recursive: true, force: true });
      removed.push(`projects/${p}/teams/${r}`);
    }
  }
  return removed;
}
