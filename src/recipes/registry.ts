import fs from "node:fs";
import path from "node:path";
import YAML from "yaml";
import { loadConfig } from "../core/config.js";
import { findSecret } from "../core/policy.js";
import { resolveScope, searchChain } from "../core/scope.js";
import { eventsSince } from "../core/stats.js";
import { inHome, jaccard, memHome, nowIso, slug, words } from "../core/paths.js";

/**
 * A recipe = a saved script for a repeated task, replayed without the LLM.
 * Stored at <scope>/recipes/<name>/recipe.yaml with versioned scripts v1.<ext>, v2.<ext> ...
 * Run results go to the usage log (not into recipe.yaml), so the file only changes when a new version is saved.
 */
export type Check =
  | { type: "file_exists"; path: string; contains?: string }
  | { type: "stdout_contains"; text: string }
  | { type: "exit_zero" };
export type InputSpec = { from: "arg" | "env"; env?: string; default?: string; secret?: boolean };
export interface Version { version: number; script: string; created_at: string; reason: string }
export interface Recipe {
  name: string; scope: string; goal: string; url_match: string; runtime: string;
  inputs: Record<string, InputSpec>; success_check: Check[]; side_effects: boolean;
  current_version: number; versions: Version[];
}

export const recipeId = (r: Pick<Recipe, "scope" | "name">) => `${r.scope}/recipes/${r.name}`;
const dirOf = (scope: string, name: string) => path.join(memHome(), ...scope.split("/"), "recipes", name);

export function listRecipes(scopes?: string[]): Recipe[] {
  const out: Recipe[] = [];
  const walk = (dir: string) => {
    if (!fs.existsSync(dir)) return;
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!e.isDirectory() || e.name.startsWith(".") || e.name === "stats" || e.name === "runs") continue;
      const p = path.join(dir, e.name);
      if (e.name === "recipes") {
        for (const r of fs.readdirSync(p)) {
          const f = path.join(p, r, "recipe.yaml");
          if (fs.existsSync(f)) out.push(YAML.parse(fs.readFileSync(f, "utf8")));
        }
      } else walk(p);
    }
  };
  walk(memHome());
  return scopes ? out.filter((r) => scopes.includes(r.scope)) : out;
}

export function getRecipe(ref: string, cwd = process.cwd()): Recipe | null {
  const chain = searchChain(cwd);
  const all = listRecipes();
  return all.find((r) => recipeId(r) === ref)
    ?? all.filter((r) => r.name === ref).sort((a, b) => chain.indexOf(b.scope) - chain.indexOf(a.scope))[0]
    ?? null;
}

/** URL must match; then rank by how close the goal wording is. */
export function findRecipe(goal: string, url: string | undefined, cwd = process.cwd()) {
  const min = loadConfig().recipes.min_match_score;
  let best: { recipe: Recipe; score: number } | null = null;
  for (const r of listRecipes(searchChain(cwd))) {
    if (url && !new RegExp(r.url_match).test(url)) continue;
    const score = jaccard(words(goal), words(r.goal));
    if (score >= min && (!best || score > best.score)) best = { recipe: r, score };
  }
  return best;
}

export const scriptPath = (r: Recipe, v = r.current_version) =>
  path.join(dirOf(r.scope, r.name), r.versions.find((x) => x.version === v)!.script);

function write(r: Recipe) {
  fs.mkdirSync(dirOf(r.scope, r.name), { recursive: true });
  fs.writeFileSync(path.join(dirOf(r.scope, r.name), "recipe.yaml"), YAML.stringify(r));
}

export interface SaveRecipe {
  goal: string; code: string; runtime?: string; name?: string; scope?: string; url?: string; url_match?: string;
  inputs?: Record<string, InputSpec>; success_check?: Check[]; side_effects?: boolean; reason?: string; cwd?: string;
}

/** New recipe, or a new version of an existing one (old versions are kept). */
export function saveRecipe(s: SaveRecipe): { recipe: Recipe; version: number; created: boolean } {
  const cfg = loadConfig().recipes;
  if (findSecret(s.code)) throw new Error("rejected: script contains a secret; read it from an input with --secret NAME=ENV_VAR instead");
  const scope = s.scope ? resolveScope(s.scope, s.cwd) : defaultScope(s.cwd);
  const name = slug(s.name ?? s.goal, 50);
  const existing = listRecipes([scope]).find((r) => r.name === name);
  const runtime = s.runtime ?? existing?.runtime ?? "playwright";
  const rt = cfg.runtimes[runtime];
  if (!rt) throw new Error(`unknown runtime "${runtime}" (configured: ${Object.keys(cfg.runtimes).join(", ")})`);
  const urlMatch = s.url_match ?? (s.url ? "^" + new URL(s.url).origin.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "/" : existing?.url_match ?? ".*");
  const r: Recipe = existing ?? {
    name, scope, goal: s.goal, url_match: urlMatch, runtime, inputs: s.inputs ?? {},
    success_check: s.success_check?.length ? s.success_check : [{ type: "exit_zero" }],
    side_effects: s.side_effects ?? cfg.never_auto_repair.some((w) => words(s.goal).has(w)),
    current_version: 0, versions: [],
  };
  if (existing) {
    if (s.inputs) r.inputs = { ...r.inputs, ...s.inputs };
    if (s.success_check?.length) r.success_check = s.success_check;
    if (s.side_effects !== undefined) r.side_effects = s.side_effects;
  }
  const version = Math.max(0, ...r.versions.map((v) => v.version)) + 1;
  const script = `v${version}.${rt.ext}`;
  fs.mkdirSync(dirOf(scope, name), { recursive: true });
  fs.writeFileSync(path.join(dirOf(scope, name), script), s.code);
  r.versions.push({ version, script, created_at: nowIso(), reason: s.reason ?? (existing ? "new version" : "first version") });
  r.current_version = version;
  write(r);
  return { recipe: r, version, created: !existing };
}

/** Recipes go to the app if MEM_APP is set, else the project, else global. */
function defaultScope(cwd?: string) {
  for (const s of ["app", "project"]) { try { return resolveScope(s, cwd); } catch { /* not active */ } }
  return "global";
}

/** Run counts per recipe (from the usage log). */
export function recipeStats(r: Recipe) {
  const id = recipeId(r);
  const ev = eventsSince("").filter((e) => e.id === id);
  const ok = ev.filter((e) => e.outcome === "success").length, fail = ev.filter((e) => e.outcome === "fail").length;
  const last = ev.filter((e) => e.outcome !== "used").pop();
  return { runs: ok + fail, ok, fail, last_ok: last ? last.outcome === "success" : null };
}

export const runsDir = () => inHome("runs");
