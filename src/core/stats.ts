import fs from "node:fs";
import { loadConfig } from "./config.js";
import { DAY_MS, inHome, nowIso, writeAtomic } from "./paths.js";

/**
 * Usage log. Notes are never rewritten when they are used; instead one line is appended here.
 *   {"ts","id","outcome":"success"|"fail"|"used"}          a note helped / was wrong / was read
 *   {"ts","event":"merged","from":[ids],"into":id}           dreamer merged notes; their history moves
 *   {"ts","event":"deleted","id"}                            note removed; its history stops counting
 * Old lines are folded into stats/summary.json by compact().
 */
export type Outcome = "success" | "fail" | "used";
export interface Counts { s: number; f: number; u: number; last: string }
interface Summary { compacted_at: string; notes: Record<string, Counts> }

const eventsFile = () => inHome("stats", "events.jsonl");
const summaryFile = () => inHome("stats", "summary.json");

export function appendEvent(e: Record<string, unknown>) {
  const file = eventsFile();
  fs.mkdirSync(inHome("stats"), { recursive: true });
  // One small O_APPEND write per line: safe with many writers on a local disk.
  fs.appendFileSync(file, JSON.stringify({ ts: nowIso(), ...e }) + "\n");
}

export const recordOutcome = (id: string, outcome: Outcome, extra: Record<string, unknown> = {}) =>
  appendEvent({ id, outcome, ...extra });

function readEvents(): any[] {
  const file = eventsFile();
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, "utf8").split("\n").filter(Boolean).flatMap((l) => {
    try { return [JSON.parse(l)]; } catch { return []; }
  });
}

function readSummary(): Summary {
  const file = summaryFile();
  return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : { compacted_at: "", notes: {} };
}

/** Old id -> current id, following merge chains (A->B, B->C gives A->C). */
function aliases(events: any[]) {
  const map = new Map<string, string>();
  for (const e of events) if (e.event === "merged") for (const f of e.from ?? []) if (f !== e.into) map.set(f, e.into);
  const resolve = (id: string) => { let cur = id, hops = 0; while (map.has(cur) && hops++ < 50) cur = map.get(cur)!; return cur; };
  return resolve;
}

const add = (c: Counts | undefined, d: Partial<Counts>): Counts => {
  const base = c ?? { s: 0, f: 0, u: 0, last: "" };
  return { s: base.s + (d.s ?? 0), f: base.f + (d.f ?? 0), u: base.u + (d.u ?? 0), last: [base.last, d.last ?? ""].sort().pop()! };
};

/** Apply lines in time order. A deletion wipes what came before it, so a re-created note starts fresh. */
function foldInto(counts: Map<string, Counts>, events: any[], resolve: (id: string) => string) {
  for (const e of events) {
    if (e.event === "deleted" && e.id) { counts.delete(resolve(e.id)); continue; }
    if (!e.outcome || !e.id) continue;
    const id = resolve(e.id);
    counts.set(id, add(counts.get(id), {
      s: e.outcome === "success" ? 1 : 0, f: e.outcome === "fail" ? 1 : 0, u: e.outcome === "used" ? 1 : 0,
      last: e.outcome === "fail" ? "" : e.ts, // a failure does not make a note "fresh"
    }));
  }
}

/** Current counts per note id: summary + recent raw lines, with merges and deletions applied. */
export function currentCounts(): Map<string, Counts> {
  const events = readEvents();
  const resolve = aliases(events);
  const counts = new Map<string, Counts>();
  for (const [id, c] of Object.entries(readSummary().notes)) counts.set(resolve(id), add(counts.get(resolve(id)), c));
  foldInto(counts, events, resolve);
  return counts;
}

/**
 * Fold lines older than keep_raw_days into summary.json, then delete them.
 * Merge/delete records are applied once and dropped, so nothing old is kept forever.
 */
export function compact(): { folded: number; kept: number } {
  const cfg = loadConfig().stats;
  const file = eventsFile();
  if (!fs.existsSync(file)) return { folded: 0, kept: 0 };
  const lock = inHome("stats", ".compact.lock");
  try { fs.writeFileSync(lock, String(process.pid), { flag: "wx" }); } catch { return { folded: 0, kept: -1 }; }
  try {
    const raw = fs.readFileSync(file, "utf8");
    const events = raw.split("\n").filter(Boolean).flatMap((l) => { try { return [JSON.parse(l)]; } catch { return []; } });
    const cutoff = new Date(Date.now() - cfg.keep_raw_days * DAY_MS).toISOString();
    const old = events.filter((e) => e.ts < cutoff), recent = events.filter((e) => e.ts >= cutoff);
    const summary = readSummary();
    const since = summary.compacted_at ? (Date.now() - Date.parse(summary.compacted_at)) / DAY_MS : 0;
    const decay = Math.pow(0.5, since / cfg.old_count_half_life_days);
    const counts = new Map<string, Counts>();
    const oldResolve = aliases(old); // merges old enough to drop are applied now, once
    for (const [id, c] of Object.entries(summary.notes)) {
      const to = oldResolve(id);
      counts.set(to, add(counts.get(to), { s: c.s * decay, f: c.f * decay, u: c.u * decay, last: c.last }));
    }
    foldInto(counts, old, oldResolve);
    const round = (x: number) => Math.round(x * 100) / 100;
    const notes = Object.fromEntries([...counts].map(([id, c]) => [id, { s: round(c.s), f: round(c.f), u: round(c.u), last: c.last }]));
    writeAtomic(summaryFile(), JSON.stringify({ compacted_at: nowIso(), notes }, null, 1) + "\n");

    // Keep recent lines; also keep any line appended while we were working.
    const now = fs.readFileSync(file, "utf8");
    const appended = now.slice(raw.length);
    writeAtomic(file, recent.map((e) => JSON.stringify(e)).join("\n") + (recent.length ? "\n" : "") + appended);
    return { folded: old.length, kept: recent.length };
  } finally {
    fs.rmSync(lock, { force: true });
  }
}

/** Lines appended to the usage log since byte `from` (for the index to fold in without re-reading everything). */
export function eventsFrom(from: number): { events: any[]; end: number; ino: number } {
  const file = eventsFile();
  if (!fs.existsSync(file)) return { events: [], end: 0, ino: 0 };
  const st = fs.statSync(file);
  if (st.size <= from) return { events: [], end: st.size, ino: st.ino };
  const fd = fs.openSync(file, "r");
  try {
    const buf = Buffer.alloc(st.size - from);
    fs.readSync(fd, buf, 0, buf.length, from);
    const text = buf.toString("utf8");
    const cut = text.lastIndexOf("\n") + 1; // only whole lines; a half-written last line waits for next time
    const events = text.slice(0, cut).split("\n").filter(Boolean).flatMap((l) => { try { return [JSON.parse(l)]; } catch { return []; } });
    return { events, end: from + Buffer.byteLength(text.slice(0, cut)), ino: st.ino };
  } finally { fs.closeSync(fd); }
}

export function eventsSignature() {
  const f = eventsFile(), s = summaryFile();
  const sig = (p: string) => (fs.existsSync(p) ? `${fs.statSync(p).mtimeMs}:${fs.statSync(p).size}` : "-");
  return `${sig(f)}|${sig(s)}`;
}

/** Raw lines since a date (for status). */
export const eventsSince = (iso: string) => readEvents().filter((e) => e.ts >= iso);
