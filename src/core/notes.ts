import fs from "node:fs";
import path from "node:path";
import YAML from "yaml";
import { memHome, writeAtomic } from "./paths.js";

/** One note = one Markdown file with a YAML header. Scope = its folder. */
export interface Note {
  id: string;            // "<scope>/<name>", e.g. "global/user-uses-pnpm"
  name: string;
  scope: string;
  type: string;
  summary: string;
  tags: string[];
  updated: string;
  confidence?: number;
  expires?: string;
  fields: Record<string, unknown>; // every header field, including custom ones
  body: string;
  file: string;          // absolute path
}

const CORE = ["name", "type", "scope", "summary", "tags", "confidence", "updated", "expires"];
const SKIP_DIRS = new Set(["stats", "runs", "recipes", "board", "archive", "teams"]); // teams = short-term run folders, never notes
const SKIP_FILES = new Set(["policy.md", "README.md"]);

export function parseNote(text: string, file: string): Note | null {
  const m = text.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
  if (!m) return null;
  let data: any;
  try { data = YAML.parse(m[1]) ?? {}; } catch { return null; }
  if (!data.name) return null;
  const scope = path.relative(memHome(), path.dirname(file)).split(path.sep).join("/");
  const name = String(data.name);
  return {
    id: `${scope}/${name}`, name, scope,
    type: String(data.type ?? "fact"),
    summary: String(data.summary ?? ""),
    tags: Array.isArray(data.tags) ? data.tags.map(String) : [],
    updated: String(data.updated ?? fs.statSync(file).mtime.toISOString().slice(0, 10)),
    confidence: data.confidence === undefined ? undefined : Number(data.confidence),
    expires: data.expires ? String(data.expires) : undefined,
    fields: data, body: m[2].trim(), file,
  };
}

export function renderNote(n: Pick<Note, "name" | "type" | "scope" | "summary" | "tags" | "updated" | "confidence" | "expires" | "body"> & { fields?: Record<string, unknown> }) {
  const head: Record<string, unknown> = { name: n.name, type: n.type, summary: n.summary };
  for (const [k, v] of Object.entries(n.fields ?? {})) if (!CORE.includes(k) && v !== undefined && v !== "") head[k] = v;
  head.tags = n.tags ?? [];
  if (n.confidence !== undefined) head.confidence = n.confidence;
  head.updated = n.updated;
  if (n.expires) head.expires = n.expires;
  return `---\n${YAML.stringify(head).trimEnd()}\n---\n${(n.body ?? "").trim()}\n`;
}

export const noteFile = (scope: string, name: string) => path.join(memHome(), ...scope.split("/"), `${name}.md`);

const dirTime = (file: string) => { try { return fs.statSync(path.dirname(file)).mtimeMs; } catch { return 0; } };

export function writeNote(n: Parameters<typeof renderNote>[0]) {
  const file = noteFile(n.scope, n.name);
  const before = dirTime(file);
  writeAtomic(file, renderNote(n));
  markDirty(file, before, dirTime(file));
  return file;
}

/** Delete a note file and tell the index. */
export function removeNote(file: string) {
  const before = dirTime(file);
  fs.rmSync(file, { force: true });
  markDirty(file, before, dirTime(file));
}

/**
 * Files mem itself changed; the index updates just these rows next time (one short append per change).
 * The folder's time before and after the change lets the index tell "only mem wrote here" from "someone else added a file".
 */
export const dirtyFile = () => path.join(memHome(), ".index", "dirty");
export function markDirty(file: string, dirBefore = 0, dirAfter = 0) {
  try { fs.mkdirSync(path.dirname(dirtyFile()), { recursive: true }); fs.appendFileSync(dirtyFile(), `${file}\t${dirBefore}\t${dirAfter}\n`); }
  catch { /* the folder scan catches it later */ }
}

/** Note files directly in one drawer's folder (one readdir, no reads). */
export function noteFilesIn(scope: string): string[] {
  const dir = path.join(memHome(), ...scope.split("/"));
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true })
    .filter((e) => e.isFile() && e.name.endsWith(".md") && !e.name.startsWith(".") && !SKIP_FILES.has(e.name))
    .map((e) => path.join(dir, e.name));
}

/** The drawers that exist: global plus every projects/<id>. */
export function allScopes(): string[] {
  const p = path.join(memHome(), "projects");
  const projects = fs.existsSync(p) ? fs.readdirSync(p, { withFileTypes: true }).filter((e) => e.isDirectory() && !e.name.startsWith(".")).map((e) => `projects/${e.name}`) : [];
  return ["global", ...projects];
}

/** All notes in memory (team boards, recipes, stats and hidden folders are skipped). */
export function listNotes(): Note[] {
  const out: Note[] = [];
  const root = memHome();
  if (!fs.existsSync(root)) return out;
  const walk = (dir: string) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (e.name.startsWith(".")) continue;
      const p = path.join(dir, e.name);
      if (e.isDirectory()) { if (!SKIP_DIRS.has(e.name)) walk(p); }
      else if (e.name.endsWith(".md") && !SKIP_FILES.has(e.name)) {
        const n = parseNote(fs.readFileSync(p, "utf8"), p);
        if (n) out.push(n);
      }
    }
  };
  walk(root);
  return out.sort((a, b) => a.id.localeCompare(b.id));
}

/** Fingerprint of all note files; changes when any note is added, edited or removed. */
export function notesSignature(): string {
  const root = memHome();
  const parts: string[] = [];
  const walk = (dir: string) => {
    if (!fs.existsSync(dir)) return;
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (e.name.startsWith(".")) continue;
      const p = path.join(dir, e.name);
      if (e.isDirectory()) { if (!SKIP_DIRS.has(e.name)) walk(p); }
      else if (e.name.endsWith(".md")) { const s = fs.statSync(p); parts.push(`${p}:${s.mtimeMs}:${s.size}`); }
    }
  };
  walk(root);
  return parts.sort().join("|");
}
