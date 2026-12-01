import fs from "node:fs";
import { linkCode } from "../graph/notelinks.js";
import path from "node:path";
import { loadConfig } from "./config.js";
import { noteFile, parseNote, removeNote, writeNote } from "./notes.js";
import { checkFields, findSecret } from "./policy.js";
import { detectProject, resolveScope, searchChain } from "./scope.js";
import { projectMarkers } from "./specific.js";
import { freshIndex, recencyAt, scopeToken } from "./search-index.js";
import { appendEvent, recordOutcome, type Outcome } from "./stats.js";
import { DAY_MS, inHome, jaccard, slug, today, tokens, words } from "./paths.js";

export interface Hit { id: string; type: string; summary: string; score: number; other?: boolean }

// ---------- ranking: text match x note score x recency ----------
export function noteScore(conf: number, s = 0, f = 0) {
  return (conf * 2 + s) / (2 + s + f); // the starting confidence counts like 2 earlier votes
}
export function recency(updated: string, last?: string | null) {
  return recencyAt(Math.max(Date.parse(updated) || 0, last ? Date.parse(last) || 0 : 0));
}

function ftsQuery(q: string) {
  const w = [...words(q)];
  return w.length ? w.map((x) => `"${x}"`).join(" OR ") : null;
}

const inList = (n: number) => Array(n).fill("?").join(",");

// ---------- L0: overview of the active scopes ----------
const CANDIDATES = 200; // per drawer: the most useful and the most recently used notes; the overview is picked from these

export const index = (cwd = process.cwd(), budget = loadConfig().retrieval.l0_budget_tokens): string => overview(cwd, budget).text;

/** The overview text, plus which notes it shows and the lowest score shown (to tell an open session later what matters to it).
 *  `chain` = the drawers to show (default: global + this folder's project). */
export function overview(cwd = process.cwd(), budget = loadConfig().retrieval.l0_budget_tokens, chain = searchChain(cwd)): { text: string; shown: string[]; minRank: number } {
  const db = freshIndex(chain); // only these drawers are checked and read
  const total = (db.prepare(`SELECT count(*) c FROM notes WHERE scope IN (${inList(chain.length)})`).get(...chain) as any).c;
  // Each query walks an index (scope, base) or (scope, fresh) and stops after CANDIDATES rows: a few hundred rows, not millions.
  const byBase = db.prepare("SELECT id, type, summary, base, fresh FROM notes WHERE scope=? ORDER BY base DESC LIMIT ?");
  const byFresh = db.prepare("SELECT id, type, summary, base, fresh FROM notes WHERE scope=? ORDER BY fresh DESC LIMIT ?");
  const cand = new Map<string, any>();
  for (const s of chain) for (const r of [...byBase.all(s, CANDIDATES), ...byFresh.all(s, CANDIDATES)] as any[]) cand.set(r.id, r);
  db.close();
  const noProject = chain.length > 1 ? "" : "\n(no project memory for this folder: only global is shown)";
  if (!total) return { text: `(memory is empty for: ${chain.join(", ")})${noProject}`, shown: [], minRank: 0 };
  const rows = [...cand.values()].map((r) => ({ ...r, rank: r.base * recencyAt(r.fresh) })).sort((a, b) => b.rank - a.rank);
  const lines = [`scopes: ${chain.join(", ")}`];
  const shown: string[] = [];
  let used = tokens(lines[0]), minRank = Infinity;
  for (const r of rows) {
    const line = `- ${r.id} [${r.type}]: ${r.summary.slice(0, 90)}`;
    if (used + tokens(line) > budget - 12) continue;
    lines.push(line); used += tokens(line); shown.push(r.id); minRank = Math.min(minRank, r.rank);
  }
  const omitted = total - shown.length;
  if (omitted) lines.push(`(+${omitted} more: use recall)`);
  // Everything fit: any new note would have been shown too.
  return { text: lines.join("\n") + noProject, shown, minRank: omitted ? minRank : 0 };
}

/** Current score (usefulness x freshness) of some notes, for deciding whether a change matters to an open session. */
export function ranks(ids: string[], cwd = process.cwd()): Map<string, number> {
  if (!ids.length) return new Map();
  const db = freshIndex(searchChain(cwd));
  const rows = db.prepare(`SELECT id, base, fresh FROM notes WHERE id IN (${inList(ids.length)})`).all(...ids) as any[];
  db.close();
  return new Map(rows.map((r) => [r.id, r.base * recencyAt(r.fresh)]));
}

// ---------- L1: search ----------
/**
 * Search. Looks in global + this project (or one named scope). When that finds nothing and no scope was named,
 * it looks in the other projects too and marks those hits as `other` (from another project: check it fits here).
 */
export function recall(query: string, opts: { cwd?: string; scope?: string; k?: number; type?: string; dedupe?: boolean; fallback?: boolean } = {}): Hit[] {
  const q = ftsQuery(query);
  if (!q) return [];
  const chain = opts.scope ? [resolveScope(opts.scope, opts.cwd)] : searchChain(opts.cwd);
  const hits = search(q, chain, false, opts);
  if (hits.length || opts.scope || opts.fallback === false) return hits;
  return search(q, chain, true, opts).map((h) => ({ ...h, other: true }));
}

function search(q: string, chain: string[], others: boolean, opts: { k?: number; type?: string; dedupe?: boolean }): Hit[] {
  const cfg = loadConfig().retrieval;
  // The drawer is part of the full-text match, so only notes in these drawers are scored, not all of memory.
  const text = `{name summary tags body} : (${q})`;
  const match = others ? text : `scope : (${chain.map((s) => `"${scopeToken(s)}"`).join(" OR ")}) AND ${text}`;
  const where = others ? `AND n.scope LIKE 'projects/%' AND n.scope NOT IN (${inList(chain.length)})` : "";
  const db = freshIndex(others ? undefined : chain);
  const rows = db.prepare(`SELECT n.id, n.type, n.summary, n.base, n.fresh, bm25(fts, 5.0, 3.0, 2.0, 1.0, 0.0) AS bm
      FROM fts JOIN notes n ON n.rowid=fts.rowid
      WHERE fts MATCH ? ${where} ${opts.type ? "AND n.type=?" : ""}
      ORDER BY bm LIMIT 50`).all(match, ...(others ? chain : []), ...(opts.type ? [opts.type] : [])) as any[];
  db.close();
  const best = Math.max(...rows.map((r) => -r.bm), 1e-9);
  const hits = rows.map((r) => ({
    id: r.id, type: r.type, summary: r.summary,
    score: (-r.bm / best) * r.base * recencyAt(r.fresh),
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
  if (hits.some((h) => h.other)) lines.push("(nothing in this project or global; these are from other projects: use the general idea, not their names or values)");
  for (const h of hits) {
    const line = `${h.score.toFixed(2)} ${h.id} [${h.type}] ${h.summary}`;
    if (tokens([...lines, line].join("\n")) > budget) break;
    lines.push(line);
  }
  return lines.length ? lines.join("\n") : "(no matching notes)";
}

// ---------- L2: open one note ----------
/** Find a note by full id ("projects/x/name") or by name (this folder's drawers first). Reads the index, not the files. */
function resolveNote(ref: string, cwd = process.cwd()): { id: string; file: string } | null {
  const chain = searchChain(cwd);
  const idScope = ref.includes("/") ? ref.slice(0, ref.lastIndexOf("/")) : null;
  const db = freshIndex(idScope ? [...new Set([...chain, idScope])] : chain);
  try {
    const exact = db.prepare("SELECT id, file FROM notes WHERE id=?").get(ref) as any;
    if (exact) return exact;
    const name = ref.split("/").pop()!;
    const byName = db.prepare("SELECT id, file, scope FROM notes WHERE name=?").all(name) as any[];
    byName.sort((a, b) => chain.indexOf(b.scope) - chain.indexOf(a.scope)); // prefer the most specific active drawer
    return byName[0] ? { id: byName[0].id, file: byName[0].file } : null;
  } finally { db.close(); }
}

export const resolveId = (ref: string, cwd = process.cwd()) => resolveNote(ref, cwd)?.id ?? null;

export function open(ref: string, cwd = process.cwd()): { id: string; text: string; note?: string } | null {
  let n = resolveNote(ref, cwd);
  let note: string | undefined;
  if (!n) {
    const near = recall(ref.replace(/[-/]/g, " "), { cwd, k: 1, fallback: false })[0];
    if (!near) return null;
    n = resolveNote(near.id, cwd);
    if (!n) return null;
    note = `"${ref}" not found; closest match: ${n.id}`;
  }
  recordOutcome(n.id, "used");
  return { id: n.id, text: fs.readFileSync(n.file, "utf8"), note };
}

// ---------- save ----------
export interface SaveInput {
  summary: string; body?: string; name?: string; type?: string; scope?: string;
  tags?: string[]; fields?: Record<string, unknown>; force?: boolean; cwd?: string; expires?: string;
  code?: string[]; // code this note is about (names: Class.method, file.ts, /api/route); code named in the text is linked too
}
export type SaveResult =
  | { action: "created" | "updated"; id: string; file: string; code?: string[]; code_unresolved?: string[] }
  | { action: "similar_exists"; similar: Hit[]; hint: string };

export function save(input: SaveInput): SaveResult {
  const type = input.type ?? "fact";
  const fields = { ...(input.fields ?? {}), summary: input.summary };
  const err = checkFields(type, fields);
  if (err) throw new Error(`rejected: ${err}`);
  const secret = findSecret([input.summary, input.body ?? "", JSON.stringify(input.fields ?? {}), (input.tags ?? []).join(" ")].join("\n"));
  if (secret) throw new Error("rejected: looks like a secret or credential (never stored)");
  const scope = resolveScope(input.scope, input.cwd);
  if (scope === "global" && !input.force) {
    const marks = projectMarkers([input.summary, input.body ?? "", JSON.stringify(input.fields ?? {})].join("\n"), input.cwd);
    if (marks.length)
      throw new Error(`refused: looks specific to one project (${marks.slice(0, 6).map((m) => `"${m}"`).join(", ")}). ` +
        "Save the general part with scope global, and these details with scope project. If it really is true for every project, save again with force.");
  }
  const name = slug(input.name ?? [...words(input.summary)].slice(0, 6).join("-"));
  const file = noteFile(scope, name);
  const existing = fs.existsSync(file) ? parseNote(fs.readFileSync(file, "utf8"), file) : null;

  if (!existing && !input.force) {
    const sim = loadConfig().dedupe.similarity;
    const near = recall(input.summary, { cwd: input.cwd, scope: input.scope, k: 3, dedupe: false, fallback: false })
      .filter((h) => jaccard(words(h.summary), words(input.summary)) >= sim);
    if (near.length)
      return { action: "similar_exists", similar: near, hint: `update it instead: save again with name "${near[0].id.split("/").pop()}" (or force to keep both)` };
  }
  // project notes about code are linked to it (code graph), so they come up with that code and are flagged when it changes
  const links = scope.startsWith("projects/") ? linkCode(input.cwd ?? process.cwd(), `${input.summary}\n${input.body ?? ""}`, input.code ?? []) : null;
  const codeFields = links?.ids.length ? { code: links.ids, code_at: new Date().toISOString() } : {};
  const path = writeNote({
    name, type, scope, summary: input.summary,
    tags: input.tags ?? existing?.tags ?? [],
    body: input.body ?? existing?.body ?? "",
    confidence: existing?.confidence ?? loadConfig().scoring.start_confidence,
    updated: today(),
    expires: input.expires ?? existing?.expires,
    fields: { ...(existing?.fields ?? {}), ...(input.fields ?? {}), ...codeFields },
  });
  return { action: existing ? "updated" : "created", id: `${scope}/${name}`, file: path,
    ...(links?.labels.length ? { code: links.labels } : {}), ...(links?.unresolved.length ? { code_unresolved: links.unresolved } : {}) };
}

// ---------- projects ----------
/** The projects memory knows, so an agent can look at another one (scope projects/<id>). */
export function projects(cwd = process.cwd()) {
  const root = inHome("projects");
  if (!fs.existsSync(root)) return [];
  const here = detectProject(cwd);
  const db = freshIndex();
  const counts = new Map((db.prepare("SELECT scope, count(*) c FROM notes WHERE scope LIKE 'projects/%' GROUP BY scope").all() as any[]).map((r) => [r.scope, r.c]));
  db.close();
  const count = (dir: string) => (fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => !f.startsWith(".")).length : 0);
  return fs.readdirSync(root, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => ({
    id: `projects/${e.name}`, current: e.name === here,
    notes: counts.get(`projects/${e.name}`) ?? 0,
    recipes: count(path.join(root, e.name, "recipes")), runs: count(path.join(root, e.name, "teams")),
  }));
}

// ---------- feedback / forget ----------
export function feedback(ref: string, outcome: Outcome, cwd = process.cwd()) {
  const id = resolveId(ref, cwd);
  if (!id) throw new Error(`note not found: ${ref}`);
  recordOutcome(id, outcome);
  return { id, outcome };
}

export function forget(ref: string, cwd = process.cwd()) {
  const n = resolveNote(ref, cwd);
  if (!n) throw new Error(`note not found: ${ref}`);
  removeNote(n.file);
  appendEvent({ event: "deleted", id: n.id });
  return { id: n.id, action: "deleted" };
}
