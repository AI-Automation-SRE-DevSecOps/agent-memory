import fs from "node:fs";
import path from "node:path";
import YAML from "yaml";
import { PKG_DIR, inHome } from "./paths.js";

export interface TypeSpec { required: string[]; optional?: string[] }

export interface Config {
  setup: { tools: string[]; scope: string; mcp: boolean; schedule: boolean };
  scopes: string[];
  teams: { keep_days: number };
  types: Record<string, TypeSpec>;
  retrieval: { l0_budget_tokens: number; l1_budget_tokens: number; top_k: number };
  scoring: { start_confidence: number; recency_half_life_days: number; recency_floor: number };
  stats: { keep_raw_days: number; old_count_half_life_days: number };
  dedupe: { similarity: number };
  dreamer: {
    schedule: string; auto_apply: boolean; max_delete_percent: number; instructions: string;
  };
  recipes: { min_match_score: number; side_effect_words: string[] };
  llm: { provider: "claude" | "cursor"; command: string; model: string; max_budget_usd: number };
  routing: { memory_min_coverage: number; top_k: number; doc_intent_terms?: string[] };
  vector_db: Record<string, unknown>[];
  policy: { file: string; block_patterns: string[] };
  sync: { mode: "off" | "manual" | "auto"; remote: string; schedule: string };
  hooks: { context_on_start: boolean; updates_on_prompt: boolean; save_check_on_stop: boolean; save_check_subagents: boolean; min_work_calls: number };
}

/** Your config: templates/memory.config.yaml in the repo (not in git; start from templates/memory.config.example.yaml).
 *  It is the only config mem reads; setup copies it into the memory folder. MEM_CONFIG_TEMPLATE points elsewhere (tests). */
export const TEMPLATE_CONFIG = process.env.MEM_CONFIG_TEMPLATE || path.join(PKG_DIR, "templates", "memory.config.yaml");

/** The config file's text, or an error that says how to create it. */
export function templateText(): string {
  if (!fs.existsSync(TEMPLATE_CONFIG))
    throw new Error(`no config at ${TEMPLATE_CONFIG}. Create it from the example: ` +
      `cp templates/memory.config.example.yaml templates/memory.config.yaml (in the agent-memory repo), set your values, then npm install && mem setup`);
  return fs.readFileSync(TEMPLATE_CONFIG, "utf8");
}
export const configFile = () => inHome("memory.config.yaml");

function merge(base: any, over: any): any {
  if (Array.isArray(base) || Array.isArray(over) || typeof base !== "object" || typeof over !== "object" || !base || !over)
    return over === undefined || over === null ? base : over;
  const out: any = { ...base };
  for (const k of Object.keys(over)) out[k] = merge(base[k], over[k]);
  return out;
}

let cache: { key: string; cfg: Config } | null = null;

/** Defaults from the packaged template, overridden by the user's memory.config.yaml. */
export function loadConfig(): Config {
  const file = configFile();
  const mtime = fs.existsSync(file) ? fs.statSync(file).mtimeMs : 0;
  const key = `${file}:${mtime}`;
  if (cache?.key === key) return cache.cfg;
  const defaults = YAML.parse(templateText());
  const user = mtime ? YAML.parse(fs.readFileSync(file, "utf8")) ?? {} : {};
  const cfg = merge(defaults, user) as Config;
  cfg.sync.mode = String(cfg.sync.mode) as Config["sync"]["mode"];
  cache = { key, cfg };
  return cfg;
}

/** Change one dotted key in the user's config file, keeping its comments. */
export function setConfigValue(dotted: string, value: unknown) {
  const file = configFile();
  const doc = YAML.parseDocument(fs.existsSync(file) ? fs.readFileSync(file, "utf8") : templateText());
  doc.setIn(dotted.split("."), value);
  fs.writeFileSync(file, doc.toString());
  cache = null;
}
