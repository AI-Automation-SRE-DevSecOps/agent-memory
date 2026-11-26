import fs from "node:fs";
import { spawnSync } from "node:child_process";
import { loadConfig } from "./core/config.js";

/**
 * Calls the Claude Code CLI (`claude -p`) in an isolated way: no tools, no MCP, no CLAUDE.md, no session saved.
 * Uses your normal Claude Code login, so no API key is needed.
 * For tests: MEM_LLM_STUB=<file> returns that file's content instead of calling the LLM.
 */
export function callLlm(prompt: string, opts: { system: string; jsonSchema?: object; timeoutMs?: number }): string {
  if (process.env.MEM_LLM_STUB) return fs.readFileSync(process.env.MEM_LLM_STUB, "utf8");
  const cfg = loadConfig().llm;
  const args = ["-p", "--model", cfg.model, "--tools", "", "--strict-mcp-config", "--setting-sources", "",
    "--no-session-persistence", "--max-budget-usd", String(cfg.max_budget_usd), "--system-prompt", opts.system];
  if (opts.jsonSchema) args.push("--output-format", "json", "--json-schema", JSON.stringify(opts.jsonSchema));
  else args.push("--output-format", "text");
  const r = spawnSync(cfg.command, args, { input: prompt, encoding: "utf8", maxBuffer: 1 << 25, timeout: opts.timeoutMs ?? 300_000 });
  if (r.error) throw new Error(`could not run "${cfg.command}": ${r.error.message} (set llm.command in memory.config.yaml)`);
  if (r.status !== 0) throw new Error(`LLM call failed: ${(r.stderr || r.stdout).slice(0, 500)}`);
  if (!opts.jsonSchema) return r.stdout;
  const res = JSON.parse(r.stdout);
  const out = res.structured_output ?? res.result;
  return typeof out === "string" ? out : JSON.stringify(out);
}

export const extractCode = (s: string) => (s.match(/```(?:[a-z]+)?\s*\n([\s\S]*?)```/)?.[1] ?? s).trim() + "\n";
