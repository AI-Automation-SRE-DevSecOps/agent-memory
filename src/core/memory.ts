import fs from "node:fs";
import { loadConfig } from "./config.js";
import { listNotes, noteFile, parseNote, writeNote } from "./notes.js";
import { checkFields, findSecret } from "./policy.js";
import { resolveScope, searchChain } from "./scope.js";
import { freshIndex } from "./search-index.js";
import { appendEvent, recordOutcome, type Outcome } from "./stats.js";
import { DAY_MS, jaccard, slug, today, tokens, words } from "./paths.js";

export interface Hit { id: string; type: string; summary: string; score: number }

// ---------- ranking: text match x note score x recency ----------
export function noteScore(conf: number, s = 0, f = 0) {
  return (conf * 2 + s) / (2 + s + f); // the starting confidence counts like 2 earlier votes
}
export function recency(updated: string, last?: string | null) {
  const { recency_half_life_days: hl, recency_floor: floor } = loadConfig().scoring;
  const t = Math.max(Date.parse(updated) || 0, last ? Date.parse(last) || 0 : 0);
  const age = Math.max(0, (Date.now() - t) / DAY_MS);
  return floor + (1 - floor) * Math.pow(0.5, age / hl);
}
const conf = (c: number | null) => c ?? loadConfig().scoring.start_confidence;

function ftsQuery(q: string) {
  const w = [...words(q)];
  return w.length ? w.map((x) => `"${x}"`).join(" OR ") : null;
}

const inList = (n: number) => Array(n).fill("?").join(",");

// ---------- L0: overview of the active scopes ----------
export function index(cwd = process.cwd(), budget = loadConfig().retrieval.l0_budget_tokens): string {
  const chain = searchChain(cwd);
  const db = freshIndex();
  const rows = db.prepare(`SELECT n.*, s.s, s.f, s.last FROM notes n LEFT JOIN stats s ON s.id=n.id WHERE n.scope IN (${inList(chain.length)})`).all(...chain) as any[];
  db.close();
  if (!rows.length) return `(memory is empty for: ${chain.join(", ")})`;
  rows.forEach((r) => (r.rank = noteScore(conf(r.confidence), r.s ?? 0, r.f ?? 0) * recency(r.updated, r.last)));
  rows.sort((a, b) => b.rank - a.rank);
  const lines = [`scopes: ${chain.join(", ")}`];
  let used = tokens(lines[0]), omitted = 0;
  for (const r of rows) {
    const line = `- ${r.id} [${r.type}]: ${r.summary.slice(0, 90)}`;
    if (used + tokens(line) > budget - 12) { omitted++; continue; }
    lines.push(line); used += tokens(line);
  }
  if (omitted) lines.push(`(+${omitted} more: use recall)`);
  return lines.join("\n");
}

// ---------- L1: search ----------
export function recall(query: string, opts: { cwd?: string; scope?: string; k?: number; type?: string; dedupe?: boolean } = {}): Hit[] {
  const cfg = loadConfig().retrieval;
  const q = ftsQuery(query);
  if (!q) return [];
  const chain = opts.scope ? [resolveScope(opts.scope, opts.cwd)] : searchChain(opts.cwd);
  const db = freshIndex();
  const rows = db.prepare(`SELECT n.id, n.type, n.summary, n.confidence, n.updated, s.s, s.f, s.last,
      bm25(fts, 5.0, 3.0, 2.0, 1.0) AS bm FROM fts JOIN notes n ON n.rowid=fts.rowid LEFT JOIN stats s ON s.id=n.id
      WHERE fts MATCH ? AND n.scope IN (${inList(chain.length)}) ${opts.type ? "AND n.type=?" : ""}
      ORDER BY bm LIMIT 50`).all(q, ...chain, ...(opts.type ? [opts.type] : [])) as any[];
  db.close();
  const best = Math.max(...rows.map((r) => -r.bm), 1e-9);
  const hits = rows.map((r) => ({
    id: r.id, type: r.type, summary: r.summary,
    score: (-r.bm / best) * noteScore(conf(r.confidence), r.s ?? 0, r.f ?? 0) * recency(r.updated, r.last),
  })).sort((a, b) => b.score - a.score);
  const out: Hit[] = [];
  for (const h of hits) {
    if (out.length >= (opts.k ?? cfg.top_k)) break;
    if (opts.dedupe === false || !out.some((o) => jaccard(words(o.summary), words(h.summary)) > 0.6)) out.push(h);
  }
  return out.map((h) => ({ ...h, score: Math.round(h.score * 100) / 100 }));
}

export function formatHits(hits: Hit[], budget = loadConfig().retrieval.l1_budget_tokens) {
  const lines: string[] = [];
  for (const h of hits) {
    const line = `${h.score.toFixed(2)} ${h.id} [${h.type}] ${h.summary}`;
    if (tokens([...lines, line].join("\n")) > budget) break;
    lines.push(line);
  }
  return lines.length ? lines.join("\n") : "(no matching notes)";
}

// ---------- L2: open one note ----------
export function resolveId(ref: string, cwd = process.cwd()): string | null {
  const all = listNotes();
  if (all.some((n) => n.id === ref)) return ref;
  const chain = searchChain(cwd);
  const byName = all.filter((n) => n.name === ref || n.id.endsWith(`/${ref}`));
  byName.sort((a, b) => chain.indexOf(b.scope) - chain.indexOf(a.scope)); // prefer the most specific active scope
  return byName[0]?.id ?? null;
}

export function open(ref: string, cwd = process.cwd()): { id: string; text: string; note?: string } | null {
  let id = resolveId(ref, cwd);
  let note: string | undefined;
  if (!id) {
    const near = recall(ref.replace(/[-/]/g, " "), { cwd, k: 1 })[0];
    if (!near) return null;
    id = near.id;
    note = `"${ref}" not found; closest match: ${id}`;
  }
  const n = listNotes().find((x) => x.id === id)!;
  recordOutcome(id, "used");
  return { id, text: fs.readFileSync(n.file, "utf8"), note };
}

// ---------- save ----------
export interface SaveInput {
  summary: string; body?: string; name?: string; type?: string; scope?: string;
  tags?: string[]; fields?: Record<string, unknown>; force?: boolean; cwd?: string; expires?: string;
}
export type SaveResult =
  | { action: "created" | "updated"; id: string; file: string }
  | { action: "similar_exists"; similar: Hit[]; hint: string };

export function save(input: SaveInput): SaveResult {
  const type = input.type ?? "fact";
  const fields = { ...(input.fields ?? {}), summary: input.summary };
  const err = checkFields(type, fields);
  if (err) throw new Error(`rejected: ${err}`);
  const secret = findSecret([input.summary, input.body ?? "", JSON.stringify(input.fields ?? {}), (input.tags ?? []).join(" ")].join("\n"));
  if (secret) throw new Error("rejected: looks like a secret or credential (never stored)");
  const scope = resolveScope(input.scope, input.cwd);
  const name = slug(input.name ?? [...words(input.summary)].slice(0, 6).join("-"));
  const file = noteFile(scope, name);
  const existing = fs.existsSync(file) ? parseNote(fs.readFileSync(file, "utf8"), file) : null;

  if (!existing && !input.force) {
    const sim = loadConfig().dedupe.similarity;
    const near = recall(input.summary, { cwd: input.cwd, scope: input.scope, k: 3, dedupe: false })
      .filter((h) => jaccard(words(h.summary), words(input.summary)) >= sim);
    if (near.length)
      return { action: "similar_exists", similar: near, hint: `update it instead: save again with name "${near[0].id.split("/").pop()}" (or force to keep both)` };
  }
  const path = writeNote({
    name, type, scope, summary: input.summary,
    tags: input.tags ?? existing?.tags ?? [],
    body: input.body ?? existing?.body ?? "",
    confidence: existing?.confidence ?? loadConfig().scoring.start_confidence,
    updated: today(),
    expires: input.expires ?? existing?.expires,
    fields: { ...(existing?.fields ?? {}), ...(input.fields ?? {}) },
  });
  return { action: existing ? "updated" : "created", id: `${scope}/${name}`, file: path };
}

// ---------- feedback / forget ----------
export function feedback(ref: string, outcome: Outcome, cwd = process.cwd()) {
  const id = resolveId(ref, cwd);
  if (!id) throw new Error(`note not found: ${ref}`);
  recordOutcome(id, outcome);
  return { id, outcome };
}

export function forget(ref: string, cwd = process.cwd()) {
  const id = resolveId(ref, cwd);
  if (!id) throw new Error(`note not found: ${ref}`);
  const n = listNotes().find((x) => x.id === id)!;
  fs.rmSync(n.file);
  appendEvent({ event: "deleted", id });
  return { id, action: "deleted" };
}
