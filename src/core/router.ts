import { loadConfig } from "./config.js";
import { recall } from "./memory.js";
import { words } from "./paths.js";
import { loadProviders } from "../knowledge/provider.js";

export type Mode = "auto" | "memory" | "knowledge" | "both";
export interface Answer {
  route: "memory" | "knowledge" | "memory+knowledge";
  reason: string;
  results: { source: string; id: string; text: string; score: number }[];
  errors: string[];
}

const DOC_TERMS = ["document", "documents", "doc", "docs", "spec", "specs", "manual", "runbook", "handbook", "according to",
  "section", "chapter", "policy says", "policy", "pdf", "readme", "guide", "clause", "page"];

function docIntent(q: string, terms: string[]): string | null {
  const l = ` ${q.toLowerCase()} `;
  const t = terms.find((t) => new RegExp(`\\b${t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}s?\\b`).test(l));
  if (t) return `document question ("${t}")`;
  if (/["“][^"”]{3,}["”]/.test(q)) return "quoted phrase";
  if (/\b[\w-]+\.(md|pdf|docx|txt|yaml|html)\b/i.test(q)) return "file name";
  return null;
}

/** Memory first (cheap); the vector DB only for document questions or when memory has no good match. */
export async function ask(query: string, mode: Mode = "auto", cwd = process.cwd()): Promise<Answer> {
  const cfg = loadConfig().routing;
  const k = cfg.top_k;
  const errors: string[] = [];
  const mem = mode === "knowledge" ? [] : recall(query, { cwd, k });
  const q = words(query);
  const top = mem[0] ? [...q].filter((w) => words(`${mem[0].id} ${mem[0].summary}`).has(w)).length / (q.size || 1) : 0;

  let useKb = false, reason: string;
  if (mode === "memory") reason = "memory only (asked)";
  else if (mode === "knowledge") { useKb = true; reason = "documents only (asked)"; }
  else if (mode === "both") { useKb = true; reason = "both (asked)"; }
  else {
    const intent = docIntent(query, cfg.doc_intent_terms ?? DOC_TERMS);
    if (intent) { useKb = true; reason = intent; }
    else if (top < cfg.memory_min_coverage) { useKb = true; reason = `weak memory match (${top.toFixed(2)})`; }
    else reason = `good memory match (${top.toFixed(2)})`;
  }

  const providers = useKb ? await loadProviders() : [];
  if (useKb && !providers.length) { useKb = false; reason += "; no vector_db configured, memory only"; }

  const results: Answer["results"] = mode === "knowledge" ? [] : mem.map((h) => ({ source: "memory", id: h.id, text: h.summary, score: h.score }));
  if (useKb) {
    const settled = await Promise.allSettled(providers.map((p) => p.search(query, k)));
    settled.forEach((s, i) => {
      if (s.status === "rejected") errors.push(`${providers[i].name}: ${String(s.reason?.message ?? s.reason)}`);
      else for (const c of s.value) results.push({ source: `knowledge:${providers[i].name}`, id: c.source, text: c.text.slice(0, 200), score: c.score });
    });
  }
  const kb = results.some((r) => r.source !== "memory");
  const memUsed = results.some((r) => r.source === "memory");
  return { route: kb && memUsed ? "memory+knowledge" : kb ? "knowledge" : "memory", reason, results, errors };
}
