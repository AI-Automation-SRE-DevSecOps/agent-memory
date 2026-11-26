import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { loadConfig } from "./core/config.js";

/**
 * The tool's own way to ask an AI something. Used only by the weekly cleanup (dreamer).
 *
 * llm.provider in the settings picks the AI:
 *   claude  -> Claude Code CLI (`claude -p`)
 *   cursor  -> Cursor CLI (`cursor-agent -p`)
 * Both use your normal login, so no API key is needed. Both run isolated and read-only.
 * For tests: MEM_LLM_STUB=<file> returns that file's content instead of calling any AI.
 */
export const DEFAULT_COMMAND = { claude: "claude", cursor: "cursor-agent" } as const;

export function callLlm(prompt: string, opts: { system: string; jsonSchema?: object; timeoutMs?: number }): string {
  if (process.env.MEM_LLM_STUB) return fs.readFileSync(process.env.MEM_LLM_STUB, "utf8");
  const cfg = loadConfig().llm;
  const provider = cfg.provider === "cursor" ? "cursor" : "claude";
  const command = cfg.command || DEFAULT_COMMAND[provider];
  return provider === "cursor" ? cursor(command, cfg.model, prompt, opts) : claude(command, cfg.model || "sonnet", cfg.max_budget_usd, prompt, opts);
}

function run(command: string, args: string[], input: string | undefined, timeoutMs: number, cwd?: string) {
  const r = spawnSync(command, args, { input, encoding: "utf8", maxBuffer: 1 << 25, timeout: timeoutMs, cwd });
  if (r.error) throw new Error(`could not run "${command}": ${r.error.message} (check llm.provider / llm.command in the settings)`);
  if (r.status !== 0) {
    const msg = (r.stderr || r.stdout || "").slice(0, 500);
    if (/Authentication required|not logged in|login/i.test(msg)) throw new Error(`${command} is not logged in: run "${command === "claude" ? "claude" : "agent"} login" once. (${msg.trim()})`);
    throw new Error(`AI call failed (${command}): ${msg}`);
  }
  return r.stdout;
}

/** Claude Code: no tools, no MCP, no CLAUDE.md, no saved session, cost cap, JSON shape enforced by the CLI. */
function claude(command: string, model: string, budget: number, prompt: string, o: { system: string; jsonSchema?: object; timeoutMs?: number }) {
  const args = ["-p", "--model", model, "--tools", "", "--strict-mcp-config", "--setting-sources", "",
    "--no-session-persistence", "--max-budget-usd", String(budget), "--system-prompt", o.system];
  if (o.jsonSchema) args.push("--output-format", "json", "--json-schema", JSON.stringify(o.jsonSchema));
  else args.push("--output-format", "text");
  const out = run(command, args, prompt, o.timeoutMs ?? 300_000);
  if (!o.jsonSchema) return out;
  const res = JSON.parse(out);
  const v = res.structured_output ?? res.result;
  return typeof v === "string" ? v : JSON.stringify(v);
}

/**
 * Cursor: read-only "ask" mode, run in an empty temporary folder so it sees no project files or project rules.
 * The Cursor CLI has no system-prompt or JSON-schema option, so both go into the prompt and the JSON is cut out of the reply.
 */
function cursor(command: string, model: string, prompt: string, o: { system: string; jsonSchema?: object; timeoutMs?: number }) {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), "agent-memory-llm-"));
  try {
    const full = [
      `ROLE: ${o.system}`,
      "Ignore any other rules or memory instructions you may have; do not use tools. Answer only from the text below.",
      "",
      prompt,
      ...(o.jsonSchema ? ["", "Reply with ONLY one JSON object that matches this JSON schema. No explanation, no code fence:", JSON.stringify(o.jsonSchema)] : []),
    ].join("\n");
    const args = ["-p", "--mode", "ask", "--output-format", "text", "--trust", "--workspace", ws, ...(model ? ["--model", model] : []), full];
    const out = run(command, args, undefined, o.timeoutMs ?? 300_000, ws);
    return o.jsonSchema ? extractJson(out) : out;
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
}

/** First complete {...} object in a reply (tolerates text or ``` fences around it). */
export function extractJson(s: string): string {
  const fenced = s.match(/```(?:json)?\s*\n([\s\S]*?)```/)?.[1];
  const text = fenced ?? s;
  const start = text.indexOf("{");
  if (start < 0) throw new Error(`AI reply had no JSON: ${s.slice(0, 200)}`);
  let depth = 0, inStr = false, esc = false;
  for (let i = start; i < text.length; i++) {
    const c = text[i];
    if (inStr) { if (esc) esc = false; else if (c === "\\") esc = true; else if (c === '"') inStr = false; continue; }
    if (c === '"') inStr = true;
    else if (c === "{") depth++;
    else if (c === "}" && --depth === 0) { const j = text.slice(start, i + 1); JSON.parse(j); return j; }
  }
  throw new Error(`AI reply had incomplete JSON: ${s.slice(0, 200)}`);
}
