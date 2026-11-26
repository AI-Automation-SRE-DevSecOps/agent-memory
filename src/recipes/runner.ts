import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { loadConfig } from "../core/config.js";
import { PKG_DIR, nowIso } from "../core/paths.js";
import { redact } from "../core/policy.js";
import { recordOutcome } from "../core/stats.js";
import { type Check, type InputSpec, type Recipe, recipeId, runsDir, scriptPath } from "./registry.js";

export interface RunResult {
  ok: boolean; ms: number; recipe?: string; version?: number;
  error?: string; failure_html?: string; failure_url?: string; artifacts: string[]; result?: unknown; out_dir: string;
}

/** Fill inputs from --input k=v and from env vars (secrets are only ever read from env). */
export function resolveInputs(spec: Record<string, InputSpec>, args: Record<string, string>) {
  const values: Record<string, string> = {}, secrets: string[] = [];
  for (const [k, s] of Object.entries(spec)) {
    values[k] = s.from === "env" ? (process.env[s.env ?? ""] ?? "") : (args[k] ?? s.default ?? "");
    if (s.secret && values[k]) secrets.push(values[k]);
  }
  for (const [k, v] of Object.entries(args)) if (!(k in values)) values[k] = v;
  return { values, secrets };
}

export const hideSecrets = (text: string, secrets: string[]) =>
  redact(secrets.reduce((acc, v) => (v ? acc.split(v).join("***").split(encodeURIComponent(v)).join("***") : acc), text));

/** Run a script with a runtime from the config, then check success independently of the script. */
export function runScript(runtime: string, script: string, url: string, inputs: Record<string, string>, checks: Check[], outDir?: string, secrets: string[] = []): RunResult {
  const cfg = loadConfig().recipes;
  const rt = cfg.runtimes[runtime];
  if (!rt) throw new Error(`unknown runtime "${runtime}"`);
  const out = outDir ?? path.join(runsDir(), nowIso().replace(/[:.]/g, "-"));
  fs.rmSync(out, { recursive: true, force: true });
  fs.mkdirSync(out, { recursive: true });
  const q = (s: string) => `'${s.replace(/'/g, "'\\''")}'`;
  const cmd = rt.cmd.replaceAll("{pkg}", q(PKG_DIR)).replaceAll("{script}", q(script)).replaceAll("{url}", q(url)).replaceAll("{artifacts}", q(out));
  const t0 = Date.now();
  const p = spawnSync(cmd, {
    shell: true, encoding: "utf8", timeout: 10 * 60_000, cwd: out,
    env: { ...process.env, RECIPE_URL: url, RECIPE_ARTIFACTS: out, RECIPE_INPUTS: JSON.stringify(inputs), RECIPE_STEP_TIMEOUT_MS: String(cfg.step_timeout_ms) },
  });
  const ms = Date.now() - t0;
  const stdout = p.stdout ?? "", stderr = p.stderr ?? "";
  const failed = checks.filter((c) => !verify(c, out, stdout, p.status));
  const ok = p.status === 0 && failed.length === 0;
  const fh = path.join(out, "failure.html");
  const res = stdout.match(/^RESULT:(.*)$/m);
  return {
    ok, ms, out_dir: out,
    result: res ? safeJson(res[1]) : undefined,
    error: ok ? undefined : hideSecrets((stderr.trim() || stdout.trim()).slice(-2000) || `success check failed: ${JSON.stringify(failed)}`, secrets)
      + (p.status === 0 && failed.length ? `\nsuccess check failed: ${JSON.stringify(failed)}` : ""),
    failure_url: stderr.match(/^FAILURE_URL:(.*)$/m)?.[1],
    failure_html: fs.existsSync(fh) ? fh : undefined,
    artifacts: fs.readdirSync(out).filter((f) => f !== "failure.html").map((f) => path.join(out, f)),
  };
}

function verify(c: Check, dir: string, stdout: string, status: number | null) {
  if (c.type === "exit_zero") return status === 0;
  if (c.type === "stdout_contains") return stdout.includes(c.text);
  if (c.type === "file_exists") {
    const f = path.join(dir, c.path);
    return fs.existsSync(f) && (!c.contains || fs.readFileSync(f, "utf8").includes(c.contains));
  }
  return false;
}
const safeJson = (s: string) => { try { return JSON.parse(s); } catch { return s; } };

/** Replay a saved recipe (no LLM) and record the outcome in the usage log. */
export function runRecipe(r: Recipe, url: string | undefined, args: Record<string, string>, outDir?: string): RunResult {
  const { values, secrets } = resolveInputs(r.inputs, args);
  const res = runScript(r.runtime, scriptPath(r), url ?? "", values, r.success_check, outDir, secrets);
  recordOutcome(recipeId(r), res.ok ? "success" : "fail", { v: r.current_version, ms: res.ms });
  return { ...res, recipe: recipeId(r), version: r.current_version };
}

/** "file_exists:report.csv:month,total" | "stdout:done" | "exit_zero" */
export function parseCheck(s: string): Check {
  const [type, a, ...rest] = s.split(":");
  if (type === "file_exists") return { type, path: a, ...(rest.length ? { contains: rest.join(":") } : {}) };
  if (type === "stdout" || type === "stdout_contains") return { type: "stdout_contains", text: [a, ...rest].join(":") };
  if (type === "exit_zero") return { type };
  throw new Error(`bad check "${s}" (use file_exists:<file>[:<text>], stdout:<text>, exit_zero)`);
}
