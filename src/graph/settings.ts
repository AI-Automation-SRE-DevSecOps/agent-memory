import { loadConfig } from "../core/config.js";

/** `codegraph:` in memory.config.yaml. Every key has a default here, so an older config without the section still works (feature off). */
export interface GraphSettings {
  enabled: boolean;
  on_session_start: "off" | "build-if-stale" | "always";
  max_files: number;
  max_file_kb: number;
  timeout_sec: number;
  digest_tokens: number;
  prompt_hints: boolean;
  prompt_hint_tokens: number;
  viz_node_limit: number;
  languages: string[];
  ignore: string[];
  include: string[];
  exclude: string[];
  container: { max_depth: number; link_threshold: number; scan_files: number };
}

export const GRAPH_DEFAULTS: GraphSettings = {
  enabled: false,
  on_session_start: "build-if-stale",
  max_files: 20000,
  max_file_kb: 512,
  timeout_sec: 600,
  digest_tokens: 400,
  prompt_hints: true,
  prompt_hint_tokens: 250,
  viz_node_limit: 4000,
  languages: [],
  ignore: [],
  include: [],
  exclude: [],
  container: { max_depth: 2, link_threshold: 2, scan_files: 400 },
};

const list = (v: unknown) => (Array.isArray(v) ? v.map(String) : []);

export function graphSettings(): GraphSettings {
  let raw: any = {};
  try { raw = (loadConfig() as any).codegraph ?? {}; } catch { raw = {}; }
  const s = { ...GRAPH_DEFAULTS, ...raw, container: { ...GRAPH_DEFAULTS.container, ...(raw.container ?? {}) } } as GraphSettings;
  s.include = list(s.include); s.exclude = list(s.exclude); s.ignore = list(s.ignore); s.languages = list(s.languages);
  if (!["off", "build-if-stale", "always"].includes(s.on_session_start)) s.on_session_start = "build-if-stale";
  for (const k of ["max_files", "max_file_kb", "timeout_sec", "digest_tokens", "viz_node_limit", "prompt_hint_tokens"] as const) if (!(Number(s[k]) > 0)) (s as any)[k] = GRAPH_DEFAULTS[k];
  return s;
}
