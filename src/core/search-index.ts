import fs from "node:fs";
import Database from "better-sqlite3";
import { listNotes, notesSignature } from "./notes.js";
import { currentCounts, eventsSignature } from "./stats.js";
import { inHome } from "./paths.js";

/**
 * SQLite FTS5 index. It is only a cache: delete .index/ and it is rebuilt from the files.
 * It refreshes itself whenever note files or the usage log change.
 */
const dbFile = () => inHome(".index", "index.db");

function open() {
  fs.mkdirSync(inHome(".index"), { recursive: true });
  const db = new Database(dbFile());
  db.pragma("journal_mode = WAL");
  db.pragma("busy_timeout = 3000");
  db.exec(`CREATE TABLE IF NOT EXISTS meta(k TEXT PRIMARY KEY, v TEXT);`);
  return db;
}

function rebuildNotes(db: Database.Database) {
  db.exec(`DROP TABLE IF EXISTS notes; DROP TABLE IF EXISTS fts;
    CREATE TABLE notes(rowid INTEGER PRIMARY KEY, id TEXT UNIQUE, scope TEXT, name TEXT, type TEXT, summary TEXT,
      tags TEXT, confidence REAL, updated TEXT, file TEXT);
    CREATE VIRTUAL TABLE fts USING fts5(name, summary, tags, body, tokenize='porter unicode61');`);
  const insN = db.prepare("INSERT INTO notes VALUES(?,?,?,?,?,?,?,?,?,?)");
  const insF = db.prepare("INSERT INTO fts(rowid,name,summary,tags,body) VALUES(?,?,?,?,?)");
  const notes = listNotes();
  db.transaction(() => {
    notes.forEach((n, i) => {
      insN.run(i + 1, n.id, n.scope, n.name, n.type, n.summary, n.tags.join(" "), n.confidence ?? null, n.updated, n.file);
      insF.run(i + 1, n.name.replace(/-/g, " "), n.summary, n.tags.join(" "), n.body);
    });
  })();
  return notes.length;
}

function rebuildStats(db: Database.Database) {
  db.exec(`DROP TABLE IF EXISTS stats; CREATE TABLE stats(id TEXT PRIMARY KEY, s REAL, f REAL, u REAL, last TEXT);`);
  const ins = db.prepare("INSERT INTO stats VALUES(?,?,?,?,?)");
  db.transaction(() => { for (const [id, c] of currentCounts()) ins.run(id, c.s, c.f, c.u, c.last); })();
}

/** Open the index, refreshing whatever is out of date. Caller must close(). */
export function freshIndex(): Database.Database {
  const db = open();
  const get = (k: string) => (db.prepare("SELECT v FROM meta WHERE k=?").get(k) as any)?.v;
  const set = (k: string, v: string) => db.prepare("INSERT OR REPLACE INTO meta VALUES(?,?)").run(k, v);
  const nSig = notesSignature(), eSig = eventsSignature();
  if (get("notes") !== nSig) { rebuildNotes(db); set("notes", nSig); }
  if (get("events") !== eSig || !db.prepare("SELECT name FROM sqlite_master WHERE name='stats'").get()) { rebuildStats(db); set("events", eSig); }
  return db;
}

export function reindex() {
  fs.rmSync(inHome(".index"), { recursive: true, force: true });
  const t0 = performance.now();
  const db = freshIndex();
  const n = (db.prepare("SELECT count(*) c FROM notes").get() as any).c;
  db.close();
  return { notes: n, ms: Math.round(performance.now() - t0) };
}
