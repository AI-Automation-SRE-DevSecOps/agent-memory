import fs from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";
import { loadConfig } from "./config.js";
import { allScopes, dirtyFile, noteFilesIn, parseNote, type Note } from "./notes.js";
import { currentCounts, eventsFrom, eventsSignature } from "./stats.js";
import { DAY_MS, inHome } from "./paths.js";

/**
 * SQLite FTS5 index. It is only a cache: delete .index/ and it is rebuilt from the files.
 * It is kept up to date in small pieces, so it stays fast with millions of notes:
 *   - only the drawers a command asks for are checked (global + this project), never all of memory;
 *   - files mem writes itself are listed in .index/dirty and only those rows are updated;
 *   - other changes (a note edited by hand) are found per drawer: a folder whose time didn't change is skipped,
 *     and the files in it are re-checked every time for small drawers, at most hourly for big ones;
 *   - usage counts are read from where the log was last read, not from the start;
 *   - each note's score (usefulness) and last-use time are stored, so ranking reads a few rows, not all.
 */
const SCHEMA = "4";
const CHANGES_KEEP_MS = 7 * DAY_MS; // the change log only has to cover open sessions
const FULL_CHECK_MAX_NOTES = 5000;   // drawers up to this size: check every file each time (catches hand edits at once)
                                     // bigger drawers: every file is checked by the weekly job and by `mem reindex`

const dbFile = () => inHome(".index", "index.db");

function open() {
  fs.mkdirSync(inHome(".index"), { recursive: true });
  const db = new Database(dbFile());
  db.pragma("journal_mode = WAL");
  db.pragma("busy_timeout = 3000");
  db.exec(`CREATE TABLE IF NOT EXISTS meta(k TEXT PRIMARY KEY, v TEXT);`);
  if ((db.prepare("SELECT v FROM meta WHERE k='schema'").get() as any)?.v !== SCHEMA) create(db);
  db.prepare("DELETE FROM changes WHERE at < ?").run(Date.now() - CHANGES_KEEP_MS);
  return db;
}

function create(db: Database.Database) {
  db.exec(`DROP TABLE IF EXISTS notes; DROP TABLE IF EXISTS fts; DROP TABLE IF EXISTS stats; DROP TABLE IF EXISTS scopes; DELETE FROM meta;
    CREATE TABLE notes(rowid INTEGER PRIMARY KEY, id TEXT UNIQUE, scope TEXT, name TEXT, type TEXT, summary TEXT,
      tags TEXT, confidence REAL, updated TEXT, file TEXT UNIQUE, mtime REAL, size INTEGER,
      base REAL, fresh REAL);                       -- base = usefulness, fresh = time of last update or use (ms)
    CREATE INDEX notes_scope_base ON notes(scope, base DESC);
    CREATE INDEX notes_scope_fresh ON notes(scope, fresh DESC);
    CREATE INDEX notes_name ON notes(name);
    CREATE VIRTUAL TABLE fts USING fts5(name, summary, tags, body, scope, tokenize='porter unicode61');
    CREATE TABLE stats(id TEXT PRIMARY KEY, s REAL, f REAL, u REAL, last TEXT);
    CREATE TABLE scopes(scope TEXT PRIMARY KEY, dir_mtime REAL, full_at REAL);
    -- What changed and when the index saw it, so an open session can be told only the differences.
    CREATE TABLE changes(at REAL, id TEXT, scope TEXT, kind TEXT, summary TEXT);  -- kind: new | updated | deleted | wrong
    CREATE INDEX changes_scope_at ON changes(scope, at);
    INSERT INTO meta VALUES('schema', '${SCHEMA}');`);
  try { fs.rmSync(dirtyFile(), { force: true }); } catch { /* fresh start */ }
}

/** The FTS token for a drawer, so a search only looks inside the drawers it asks for. */
export const scopeToken = (scope: string) => `zs${scope.toLowerCase().replace(/[^a-z0-9]/g, "x")}`;

export const usefulness = (conf: number | null, s = 0, f = 0) =>
  ((conf ?? loadConfig().scoring.start_confidence) * 2 + s) / (2 + s + f); // the starting confidence counts like 2 earlier votes
const freshAt = (updated: string, last?: string | null) => Math.max(Date.parse(updated) || 0, last ? Date.parse(last) || 0 : 0);

// ---------- change log ----------
let logging = true; // off while a drawer is filled for the first time (that's not news to anyone)
function logChange(db: Database.Database, id: string, scope: string, kind: string, summary: string) {
  if (logging) db.prepare("INSERT INTO changes VALUES(?,?,?,?,?)").run(Date.now(), id, scope, kind, summary);
}

/** Changes in these drawers seen after `since` (ms), oldest first. */
export function changesSince(db: Database.Database, scopes: string[], since: number): { at: number; id: string; kind: string; summary: string }[] {
  return db.prepare(`SELECT at, id, kind, summary FROM changes WHERE scope IN (${scopes.map(() => "?").join(",")}) AND at > ? ORDER BY at`)
    .all(...scopes, since) as any[];
}

// ---------- notes ----------
function upsert(db: Database.Database, n: Note, st: fs.Stats) {
  const old = db.prepare("SELECT rowid FROM notes WHERE file=? OR id=?").get(n.file, n.id) as any;
  const s = db.prepare("SELECT s, f, last FROM stats WHERE id=?").get(n.id) as any;
  const vals = [n.id, n.scope, n.name, n.type, n.summary, n.tags.join(" "), n.confidence ?? null, n.updated, n.file, st.mtimeMs, st.size,
    usefulness(n.confidence ?? null, s?.s, s?.f), freshAt(n.updated, s?.last)];
  let rowid: number;
  if (old) {
    rowid = old.rowid;
    db.prepare(`UPDATE notes SET id=?, scope=?, name=?, type=?, summary=?, tags=?, confidence=?, updated=?, file=?, mtime=?, size=?, base=?, fresh=?
      WHERE rowid=?`).run(...vals, rowid);
    db.prepare("DELETE FROM fts WHERE rowid=?").run(rowid);
  } else {
    rowid = Number(db.prepare(`INSERT INTO notes(id, scope, name, type, summary, tags, confidence, updated, file, mtime, size, base, fresh)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(...vals).lastInsertRowid);
  }
  db.prepare("INSERT INTO fts(rowid, name, summary, tags, body, scope) VALUES(?,?,?,?,?,?)")
    .run(rowid, n.name.replace(/-/g, " "), n.summary, n.tags.join(" "), n.body, scopeToken(n.scope));
  logChange(db, n.id, n.scope, old ? "updated" : "new", n.summary);
}

function drop(db: Database.Database, rowid: number) {
  const r = db.prepare("SELECT id, scope, summary FROM notes WHERE rowid=?").get(rowid) as any;
  db.prepare("DELETE FROM notes WHERE rowid=?").run(rowid);
  db.prepare("DELETE FROM fts WHERE rowid=?").run(rowid);
  if (r) logChange(db, r.id, r.scope, "deleted", r.summary);
}

/** Re-read one file into the index (or remove it if it's gone or no longer a note). */
function refreshFile(db: Database.Database, file: string) {
  const old = db.prepare("SELECT rowid FROM notes WHERE file=?").get(file) as any;
  let st: fs.Stats | null = null;
  try { st = fs.statSync(file); } catch { /* deleted */ }
  const n = st ? parseNote(fs.readFileSync(file, "utf8"), file) : null;
  if (n && st) upsert(db, n, st);
  else if (old) drop(db, old.rowid);
}

/** Apply the files mem changed itself (listed in .index/dirty). */
function applyDirty(db: Database.Database) {
  const f = dirtyFile();
  if (!fs.existsSync(f)) return;
  const taken = `${f}.${process.pid}`;
  try { fs.renameSync(f, taken); } catch { return; } // another process took it
  const entries = fs.readFileSync(taken, "utf8").split("\n").filter(Boolean).map((l) => {
    const [file, before, after] = l.split("\t");
    return { file, before: Number(before || 0), after: Number(after || 0) };
  });
  const getScope = db.prepare("SELECT dir_mtime FROM scopes WHERE scope=?");
  const setTime = db.prepare("UPDATE scopes SET dir_mtime=? WHERE scope=?");
  db.transaction(() => {
    for (const e of entries) {
      refreshFile(db, e.file);
      // If the folder's time was what we last saw right before mem's own write, the change is fully explained:
      // move our "last seen" time forward, so the folder isn't re-listed. Otherwise someone else wrote there too.
      const scope = path.relative(inHome(), path.dirname(e.file)).split(path.sep).join("/");
      const known = getScope.get(scope) as any;
      if (known && e.before && known.dir_mtime === e.before) setTime.run(e.after, scope);
    }
  })();
  fs.rmSync(taken, { force: true });
}

/** Bring one drawer up to date, doing as little as possible. `force` = check every file (the weekly job, reindex). */
function syncScope(db: Database.Database, scope: string, force = false) {
  const dir = path.join(inHome(), ...scope.split("/"));
  if (!fs.existsSync(dir)) {
    db.transaction(() => {
      for (const r of db.prepare("SELECT rowid FROM notes WHERE scope=?").all(scope) as any[]) drop(db, r.rowid);
      db.prepare("DELETE FROM scopes WHERE scope=?").run(scope);
    })();
    return;
  }
  const dirMtime = fs.statSync(dir).mtimeMs, now = Date.now();
  const known = db.prepare("SELECT dir_mtime, full_at FROM scopes WHERE scope=?").get(scope) as any;
  const count = (db.prepare("SELECT count(*) c FROM notes WHERE scope=?").get(scope) as any).c;
  // Small drawers: check every file each time (a hand edit shows up at once). Big drawers: only when forced,
  // so a session start never waits on millions of file checks; added or removed files are still seen at once.
  const full = force || !known || count <= FULL_CHECK_MAX_NOTES;
  if (known && known.dir_mtime === dirMtime && !full) return; // nothing added or removed, and not time for a file check

  const files = noteFilesIn(scope);
  logging = !!known; // the first fill of a drawer is not a change
  const indexed = new Map((db.prepare("SELECT rowid, file, mtime, size FROM notes WHERE scope=?").all(scope) as any[]).map((r) => [r.file, r]));
  db.transaction(() => {
    for (const file of files) {
      const r = indexed.get(file);
      indexed.delete(file);
      if (!r) { refreshFile(db, file); continue; }                  // new file
      if (!full) continue;                                           // folder changed: only adds/removes are checked now
      const st = fs.statSync(file);
      if (st.mtimeMs !== r.mtime || st.size !== r.size) refreshFile(db, file); // edited
    }
    for (const r of indexed.values()) drop(db, r.rowid);             // removed
    db.prepare("INSERT OR REPLACE INTO scopes VALUES(?,?,?)").run(scope, dirMtime, full ? now : known.full_at);
  })();
  logging = true;
}

// ---------- usage counts ----------
function setStats(db: Database.Database, id: string, c: { s: number; f: number; u: number; last: string }) {
  db.prepare("INSERT OR REPLACE INTO stats VALUES(?,?,?,?,?)").run(id, c.s, c.f, c.u, c.last);
  const n = db.prepare("SELECT rowid, confidence, updated FROM notes WHERE id=?").get(id) as any;
  if (n) db.prepare("UPDATE notes SET base=?, fresh=? WHERE rowid=?").run(usefulness(n.confidence, c.s, c.f), freshAt(n.updated, c.last), n.rowid);
}

function rebuildStats(db: Database.Database) {
  db.transaction(() => {
    db.exec("DELETE FROM stats");
    const counts = currentCounts();
    for (const [id, c] of counts) db.prepare("INSERT INTO stats VALUES(?,?,?,?,?)").run(id, c.s, c.f, c.u, c.last);
    for (const n of db.prepare("SELECT rowid, id, confidence, updated FROM notes").all() as any[]) {
      const c = counts.get(n.id);
      db.prepare("UPDATE notes SET base=?, fresh=? WHERE rowid=?").run(usefulness(n.confidence, c?.s, c?.f), freshAt(n.updated, c?.last), n.rowid);
    }
  })();
}

/** Fold in usage lines appended since last time. Merges, deletions or a cleanup of the log mean a full recount (rare). */
function syncStats(db: Database.Database) {
  const get = (k: string) => (db.prepare("SELECT v FROM meta WHERE k=?").get(k) as any)?.v;
  const set = (k: string, v: string | number) => db.prepare("INSERT OR REPLACE INTO meta VALUES(?,?)").run(k, String(v));
  const summarySig = eventsSignature().split("|")[1];
  const from = Number(get("events_offset") ?? 0), ino = Number(get("events_ino") ?? 0);
  const next = eventsFrom(from);
  const restart = get("summary_sig") !== summarySig || (next.ino && ino && next.ino !== ino) || next.end < from;
  if (restart || next.events.some((e) => e.event)) {
    rebuildStats(db);
    const all = eventsFrom(0);
    set("events_offset", all.end); set("events_ino", all.ino); set("summary_sig", summarySig);
    return;
  }
  if (!next.events.length) return;
  db.transaction(() => {
    for (const e of next.events) {
      if (!e.outcome || !e.id) continue;
      const c = (db.prepare("SELECT s, f, u, last FROM stats WHERE id=?").get(e.id) as any) ?? { s: 0, f: 0, u: 0, last: "" };
      const last = e.outcome === "fail" ? c.last : [c.last, e.ts].sort().pop(); // a failure does not make a note "fresh"
      if (e.outcome === "fail") {
        const n = db.prepare("SELECT scope, summary FROM notes WHERE id=?").get(e.id) as any;
        if (n) logChange(db, e.id, n.scope, "wrong", n.summary);
      }
      setStats(db, e.id, { s: c.s + (e.outcome === "success" ? 1 : 0), f: c.f + (e.outcome === "fail" ? 1 : 0), u: c.u + (e.outcome === "used" ? 1 : 0), last });
    }
  })();
  set("events_offset", next.end); set("events_ino", next.ino);
}

/**
 * Open the index with the given drawers up to date (default: all drawers). Caller must close().
 * Pass only the drawers you will read, e.g. ["global", "projects/you-payments"]: the others are not touched.
 */
export function freshIndex(scopes?: string[], opts: { force?: boolean } = {}): Database.Database {
  const db = open();
  applyDirty(db);
  for (const s of scopes ?? allScopes()) syncScope(db, s, opts.force);
  syncStats(db);
  return db;
}

/** Freshness of a note, 0.3 .. 1 (see scoring in memory.config.yaml). */
export function recencyAt(freshMs: number) {
  const { recency_half_life_days: hl, recency_floor: floor } = loadConfig().scoring;
  const age = Math.max(0, (Date.now() - freshMs) / DAY_MS);
  return floor + (1 - floor) * Math.pow(0.5, age / hl);
}

export function reindex() {
  fs.rmSync(inHome(".index"), { recursive: true, force: true });
  const t0 = performance.now();
  const db = freshIndex(undefined, { force: true });
  const n = (db.prepare("SELECT count(*) c FROM notes").get() as any).c;
  db.close();
  return { notes: n, ms: Math.round(performance.now() - t0) };
}
