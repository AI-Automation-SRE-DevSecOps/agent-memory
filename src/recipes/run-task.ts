import fs from "node:fs";
import path from "node:path";
import { loadConfig } from "../core/config.js";
import { nowIso, words } from "../core/paths.js";
import { callLlm, extractCode } from "../llm.js";
import { recordOutcome } from "../core/stats.js";
import { type Check, type InputSpec, findRecipe, recipeId, runsDir, saveRecipe, scriptPath } from "./registry.js";
import { hideSecrets, resolveInputs, runRecipe, runScript } from "./runner.js";

/**
 * One command for a workflow node that is not itself an AI agent:
 * saved recipe? replay it (0 LLM calls) -> check -> done.
 * Failed? one small LLM call repairs it (old script + error + failing page) -> new version.
 * No recipe? the LLM writes the first script, it is checked, then saved.
 */
export interface TaskInput {
  goal: string; url: string; runtime?: string; name?: string;
  inputs: Record<string, string>; secrets: Record<string, string>; checks: Check[]; side_effects?: boolean; cwd?: string;
}
export interface TaskResult {
  ok: boolean; path: "replay" | "repaired" | "authored" | "needs-human" | "repair-failed" | "author-failed";
  recipe?: string; recipe_version?: number; previous_version?: number; used_llm: boolean; llm_calls: number;
  artifacts: string[]; result?: unknown; error?: string; replay_error?: string; total_ms: number;
}

const CONTRACT = (keys: string[]) => `Write ONE ES module (plain JavaScript) for Playwright:
export default async ({ page, inputs, url, artifactsDir }) => { ... }
- 'page' is an open Playwright Page; go to 'url' first. inputs has keys: ${keys.join(", ") || "(none)"}. Read values from inputs, never hard-code them.
- Downloads: const [d] = await Promise.all([page.waitForEvent('download'), <click>]); await d.saveAs(artifactsDir + '/' + d.suggestedFilename());
- Prefer stable selectors (#id, data-testid, role + name). Each step times out after a few seconds.
- Return a small JSON-able summary of what you did.
Reply with only the code in one \`\`\`js block.`;
const SYSTEM = "You write and repair small, reliable browser automation scripts. Output only code.";

async function pageHtml(url: string) {
  try { return (await (await fetch(url, { signal: AbortSignal.timeout(10_000) })).text()).slice(0, 8000); } catch { return "(page could not be fetched; infer from the goal)"; }
}

export async function runTask(t: TaskInput): Promise<TaskResult> {
  const t0 = Date.now();
  let calls = 0;
  const done = (r: Omit<TaskResult, "used_llm" | "llm_calls" | "total_ms">): TaskResult =>
    ({ ...r, used_llm: calls > 0, llm_calls: calls, total_ms: Date.now() - t0 });
  const cfg = loadConfig().recipes;
  const found = findRecipe(t.goal, t.url, t.cwd);

  if (found) {
    const r = found.recipe;
    const rep = runRecipe(r, t.url, t.inputs);
    if (rep.ok) return done({ ok: true, path: "replay", recipe: rep.recipe, recipe_version: r.current_version, artifacts: rep.artifacts, result: rep.result });
    if (r.side_effects || cfg.never_auto_repair.some((w) => words(r.goal).has(w)))
      return done({ ok: false, path: "needs-human", recipe: rep.recipe, recipe_version: r.current_version, artifacts: rep.artifacts, error: "recipe failed and has side effects; not repaired automatically", replay_error: rep.error });
    const { values, secrets } = resolveInputs(r.inputs, t.inputs);
    const html = rep.failure_html ? fs.readFileSync(rep.failure_html, "utf8").slice(0, 8000) : await pageHtml(t.url);
    const prompt = hideSecrets(`A saved browser automation script stopped working (the site probably changed). Fix it.
GOAL: ${r.goal}
${CONTRACT(Object.keys(r.inputs))}
FAILING SCRIPT:
\`\`\`js
${fs.readFileSync(scriptPath(r), "utf8")}\`\`\`
ERROR:
${rep.error}
HTML OF THE PAGE WHERE IT FAILED (${rep.failure_url ?? "unknown url"}):
${html}`, secrets);
    calls++;
    const code = extractCode(callLlm(prompt, { system: SYSTEM }));
    const tryRun = tryCandidate(code, r.runtime, t.url, values, r.success_check, secrets);
    if (!tryRun.ok) return done({ ok: false, path: "repair-failed", recipe: rep.recipe, recipe_version: r.current_version, artifacts: tryRun.artifacts, error: tryRun.error, replay_error: rep.error });
    const saved = saveRecipe({ goal: r.goal, code, name: r.name, scope: r.scope, cwd: t.cwd, reason: `repaired: ${String(rep.error).split("\n")[0].slice(0, 160)}` });
    recordOutcome(recipeId(saved.recipe), "success", { v: saved.version, ms: tryRun.ms });
    return done({ ok: true, path: "repaired", recipe: rep.recipe, previous_version: r.current_version, recipe_version: saved.version, artifacts: tryRun.artifacts, result: tryRun.result, replay_error: String(rep.error).split("\n")[0] });
  }

  // First time: the LLM writes the script.
  const spec: Record<string, InputSpec> = {
    ...Object.fromEntries(Object.entries(t.inputs).map(([k, v]) => [k, { from: "arg", default: v } as InputSpec])),
    ...Object.fromEntries(Object.entries(t.secrets).map(([k, env]) => [k, { from: "env", env, secret: true } as InputSpec])),
  };
  const { values, secrets } = resolveInputs(spec, t.inputs);
  const runtime = t.runtime ?? "playwright";
  const prompt = hideSecrets(`Write a browser automation script.
GOAL: ${t.goal}
START URL: ${t.url}
${CONTRACT(Object.keys(spec))}
HTML OF THE START PAGE:
${await pageHtml(t.url)}`, secrets);
  calls++;
  const code = extractCode(callLlm(prompt, { system: SYSTEM }));
  const res = tryCandidate(code, runtime, t.url, values, t.checks, secrets);
  if (!res.ok) return done({ ok: false, path: "author-failed", artifacts: res.artifacts, error: res.error });
  const saved = saveRecipe({ goal: t.goal, code, runtime, name: t.name, url: t.url, inputs: spec, success_check: t.checks, side_effects: t.side_effects, cwd: t.cwd, reason: "written by the LLM on first run" });
  recordOutcome(recipeId(saved.recipe), "success", { v: saved.version, ms: res.ms });
  return done({ ok: true, path: "authored", recipe: `${saved.recipe.scope}/recipes/${saved.recipe.name}`, recipe_version: saved.version, artifacts: res.artifacts, result: res.result });
}

function tryCandidate(code: string, runtime: string, url: string, inputs: Record<string, string>, checks: Check[], secrets: string[]) {
  const ext = loadConfig().recipes.runtimes[runtime].ext;
  const f = path.join(runsDir(), `candidate-${nowIso().replace(/[:.]/g, "-")}.${ext}`);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, code);
  return runScript(runtime, f, url, inputs, checks.length ? checks : [{ type: "exit_zero" }], undefined, secrets);
}
