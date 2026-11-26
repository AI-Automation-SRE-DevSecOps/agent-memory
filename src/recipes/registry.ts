import fs from "node:fs";
import path from "node:path";
import YAML from "yaml";
import { loadConfig } from "../core/config.js";
import { findSecret } from "../core/policy.js";
import { resolveScope, searchChain } from "../core/scope.js";
import { eventsSince, recordOutcome } from "../core/stats.js";
import { jaccard, memHome, nowIso, slug, words } from "../core/paths.js";

/**
 * A recipe = a saved, working script for a repeated task, so the next run can replay it without the AI.
 * This tool only STORES recipes. Running them is the job of your workflow / agent:
 *   find -> get (script path + how to check success) -> run it yourself -> report the result.
 * Stored at <scope>/recipes/<name>/recipe.yaml with versioned scripts v1.<ext>, v2.<ext> ...
 * Results go to the usage log (not into recipe.yaml), so the file only changes when a new version is saved.
 */
export interface Version { version: number; script: string; created_at: string; reason: string }
export interface Recipe {
  name: string; scope: string; goal: string; url_match: string;
  runtime: string;                     // label for whoever runs it, e.g. "playwright", "bash"
  inputs: Record<string, string>;      // input name -> default value
  secrets: Record<string, string>;     // input name -> ENV variable name (values are never stored)
  success_check: string[];             // how the runner should verify success, e.g. "file report.csv has rows"
  side_effects: boolean;               // pays, deletes, submits...: never retry or repair automatically
  current_version: number; versions: Version[];
}

export const recipeId = (r: Pick<Recipe, "scope" | "name">) => `${r.scope}/recipes/${r.name}`;
const dirOf = (scope: string, name: string) => path.join(memHome(), ...scope.split("/"), "recipes", name);

export function listRecipes(scopes?: string[]): Recipe[] {
  const out: Recipe[] = [];
  const walk = (dir: string) => {
    if (!fs.existsSync(dir)) return;
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!e.isDirectory() || e.name.startsWith(".") || e.name === "stats") continue;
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

/** Everything a runner needs to replay the recipe. */
export function describe(r: Recipe) {
  return {
    id: recipeId(r), goal: r.goal, runtime: r.runtime, version: r.current_version, script: scriptPath(r),
    inputs: r.inputs, secrets_from_env: r.secrets, success_check: r.success_check, side_effects: r.side_effects,
    ...recipeStats(r),
  };
}

export interface SaveRecipe {
  goal: string; code: string; ext?: string; runtime?: string; name?: string; scope?: string; url?: string; url_match?: string;
  inputs?: Record<string, string>; secrets?: Record<string, string>; success_check?: string[]; side_effects?: boolean; reason?: string; cwd?: string;
}

/** New recipe, or a new version of an existing one (old versions are kept). */
export function saveRecipe(s: SaveRecipe): { recipe: Recipe; version: number; created: boolean } {
  if (findSecret(s.code)) throw new Error("rejected: script contains a secret; read it from an env variable and pass --secret NAME=ENV_VAR instead");
  const scope = s.scope ? resolveScope(s.scope, s.cwd) : defaultScope(s.cwd);
  const name = slug(s.name ?? s.goal, 50);
  const existing = listRecipes([scope]).find((r) => r.name === name);
  const urlMatch = s.url_match ?? (s.url ? "^" + new URL(s.url).origin.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "/" : existing?.url_match ?? ".*");
  const sideWords = loadConfig().recipes.side_effect_words ?? [];
  const r: Recipe = existing ?? {
    name, scope, goal: s.goal, url_match: urlMatch, runtime: s.runtime ?? "playwright",
    inputs: {}, secrets: {}, success_check: [], side_effects: false, current_version: 0, versions: [],
  };
  if (s.runtime) r.runtime = s.runtime;
  if (s.inputs) r.inputs = { ...r.inputs, ...s.inputs };
  if (s.secrets) r.secrets = { ...r.secrets, ...s.secrets };
  if (s.success_check?.length) r.success_check = s.success_check;
  r.side_effects = s.side_effects ?? (existing ? r.side_effects : sideWords.some((w) => words(s.goal).has(w)));
  const version = Math.max(0, ...r.versions.map((v) => v.version)) + 1;
  const script = `v${version}.${(s.ext ?? "txt").replace(/^\./, "")}`;
  fs.mkdirSync(dirOf(scope, name), { recursive: true });
  fs.writeFileSync(path.join(dirOf(scope, name), script), s.code);
  r.versions.push({ version, script, created_at: nowIso(), reason: s.reason ?? (existing ? "new version" : "first version") });
  r.current_version = version;
  fs.writeFileSync(path.join(dirOf(scope, name), "recipe.yaml"), YAML.stringify(r));
  return { recipe: r, version, created: !existing };
}

/** Recipes go to the app if MEM_APP is set, else the project, else global. */
function defaultScope(cwd?: string) {
  for (const s of ["app", "project"]) { try { return resolveScope(s, cwd); } catch { /* not active */ } }
  return "global";
}

/** The runner reports how a replay went; this feeds `mem status` and the recipe's track record. */
export function recordResult(ref: string, ok: boolean, cwd = process.cwd(), note?: string) {
  const r = getRecipe(ref, cwd);
  if (!r) throw new Error(`recipe not found: ${ref}`);
  recordOutcome(recipeId(r), ok ? "success" : "fail", { v: r.current_version, ...(note ? { note: note.slice(0, 200) } : {}) });
  return { id: recipeId(r), version: r.current_version, result: ok ? "success" : "fail", ...recipeStats(r) };
}

/** Run counts per recipe (from the usage log). */
export function recipeStats(r: Recipe) {
  const id = recipeId(r);
  const ev = eventsSince("").filter((e) => e.id === id && e.outcome !== "used");
  const ok = ev.filter((e) => e.outcome === "success").length, fail = ev.filter((e) => e.outcome === "fail").length;
  const last = ev.pop();
  return { runs: ok + fail, ok, fail, last_ok: last ? last.outcome === "success" : null };
}
