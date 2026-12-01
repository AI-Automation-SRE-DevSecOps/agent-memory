import fs from "node:fs";
import path from "node:path";
import { inHome } from "../core/paths.js";
import { parseNote, type Note } from "../core/notes.js";
import { searchChain } from "../core/scope.js";
import { graphSettings } from "./settings.js";
import { engine } from "./engine.js";
import { resolve } from "./index.js";
import { loadGraph, type GNode, type GraphJson } from "./digest.js";

/**
 * Notes <-> code. A project note that names code (AuthService.Login, auth_handler.go, /api/v1/auth/login) is linked to those
 * graph nodes: `code: [ids]` and `code_at` (when) in its header. Then:
 *   - when a message or a question names that code, the notes about it come with the answer;
 *   - when the code changes after the note was written, or disappears, the note is flagged: it may be out of date.
 */
const IDENT = /(?:[A-Za-z_$][\w$]*\.)*[A-Za-z_$][\w$]*(?:\(\))?/g;
const FILE = /[\w./-]+\.(?:m?[jt]sx?|py|go|java|kt|swift|dart|rb|php|cs|rs|scala|c|cc|cpp|h|hpp|lua|sh|ex|exs|tf|sql|proto|graphql|vue|svelte)\b/g;
const ROUTE = /(?:GET|POST|PUT|PATCH|DELETE)?\s*\/[A-Za-z0-9_{}:.*-]+(?:\/[A-Za-z0-9_{}:.*$-]+)+/g;
export const codeLike = (w: string) => /\(\)$/.test(w) || w.includes(".") || /_/.test(w) || /[a-z][A-Z]/.test(w) || /^[A-Z][a-z]+[A-Z]/.test(w);

/** Code names in free text: identifiers that look like code, file names, API routes. */
export function codeTerms(text: string): string[] {
  const terms = new Set<string>();
  for (const m of text.matchAll(FILE)) terms.add(m[0]);
  for (const m of text.matchAll(ROUTE)) terms.add(m[0].trim());
  const isFile = new RegExp(`^${FILE.source}$`);
  for (const m of text.matchAll(IDENT)) if (codeLike(m[0]) && m[0].length >= 4 && !/^(e\.g|i\.e|etc\.)/i.test(m[0]) && !isFile.test(m[0])) terms.add(m[0].replace(/\(\)$/, ""));
  return [...terms];
}

/** Nodes a name points to (most exact first; same rules as the hints). */
export function findCode(g: GraphJson, t: string): GNode[] {
  if (t.startsWith("/") || /^[A-Z]+\s+\//.test(t)) {
    const [m, p] = /^[A-Z]+\s+/.test(t) ? [t.split(/\s+/)[0], t.split(/\s+/)[1]] : [null, t];
    const want = p.replace(/\{[^}]*\}|:\w+|\$\w+/g, "*").toLowerCase().replace(/\/$/, "");
    return g.nodes.filter((n) => n.kind === "api" && (!m || n.method === m) && String(n.route ?? "").toLowerCase() === want);
  }
  if (/\.[a-z]{1,5}$/.test(t) && !/[A-Z]/.test(t.split(".").pop()!)) return g.nodes.filter((n) => n.kind === "file" && (String(n.source_file) === t || String(n.source_file).endsWith("/" + t)));
  if (t.includes(".")) return g.nodes.filter((n) => n.id.endsWith(`#${t}`) || n.id.endsWith(`.${t}`));
  return g.nodes.filter((n) => n.kind !== "external" && n.kind !== "file" && (n.name === t || n.label === t || n.label === `${t}()`));
}

/** The graph questions about this folder go to: a system's joined graph when there is one (it knows the API), else the project's. */
export function graphFileFor(cwd: string): string | null {
  const t = resolve(cwd);
  const sys = t.kind === "container" ? path.join(t.store, "system", "merged.json") : t.system ? path.join(t.system.store, "system", "merged.json") : null;
  if (sys && fs.existsSync(sys)) return sys;
  const own = t.kind === "project" ? engine().graphFile(t.store) : null;
  return own && fs.existsSync(own) ? own : null;
}

/** Same code, whichever graph it came from ("be::src/a.ts#f" in a joined graph is "src/a.ts#f" in be's own). */
export const sameCode = (a: string, b: string) => a === b || a.endsWith("::" + b) || b.endsWith("::" + a);

/** Links for a note about to be saved: explicit names (must resolve) and code named in its text (only unambiguous ones). */
export function linkCode(cwd: string, text: string, explicit: string[] = []): { ids: string[]; labels: string[]; unresolved: string[] } | null {
  if (!graphSettings().enabled) return null;
  let file: string | null;
  try { file = graphFileFor(cwd); } catch { return null; }
  const g = file ? loadGraph(file) : null;
  if (!g) return explicit.length ? { ids: [], labels: [], unresolved: explicit } : null;
  const ids = new Map<string, string>();
  const unresolved: string[] = [];
  for (const t of explicit) {
    const hit = findCode(g, t.trim().replace(/\(\)$/, ""));
    if (!hit.length || hit.length > 3) unresolved.push(hit.length ? `${t} (matches ${hit.length}: use Class.method or file:name)` : t);
    else for (const n of hit) ids.set(n.id, String(n.label));
  }
  for (const t of codeTerms(text)) {
    const hit = findCode(g, t);
    if (hit.length >= 1 && hit.length <= 2) for (const n of hit) ids.set(n.id, String(n.label));
    if (ids.size >= 8) break;
  }
  return { ids: [...ids.keys()], labels: [...ids.values()], unresolved };
}

/** Notes (in the drawers this folder reads) that carry code links. */
export function linkedNotes(cwd: string): Note[] {
  const out: Note[] = [];
  for (const scope of searchChain(cwd)) {
    const dir = inHome(...scope.split("/"));
    let files: string[] = [];
    try { files = fs.readdirSync(dir).filter((f) => f.endsWith(".md")); } catch { continue; }
    for (const f of files) {
      try {
        const n = parseNote(fs.readFileSync(path.join(dir, f), "utf8"), path.join(dir, f));
        if (n && Array.isArray(n.fields.code) && n.fields.code.length) out.push(n);
      } catch { /* skip */ }
    }
  }
  return out;
}

export interface LinkState { note: Note; ok: string[]; changed: string[]; missing: string[] }

/** For each linked note: which of its code still exists, which changed after the note was written, which is gone. */
export function linkStates(cwd: string, g: GraphJson, roots: Map<string, string>): LinkState[] {
  const nodes = g.nodes;
  return linkedNotes(cwd).map((note) => {
    const at = Date.parse(String(note.fields.code_at ?? note.updated));
    const st: LinkState = { note, ok: [], changed: [], missing: [] };
    for (const id of (note.fields.code as unknown[]).map(String)) {
      const n = nodes.find((x) => sameCode(x.id, id));
      if (!n) { st.missing.push(id); continue; }
      const root = roots.get(String(n.repo ?? "")) ?? roots.get("");
      let mtime = 0;
      try { if (root && n.source_file) mtime = fs.statSync(path.join(root, String(n.source_file))).mtimeMs; } catch { /* gone */ }
      (mtime > at + 1000 ? st.changed : st.ok).push(String(n.label));
    }
    return st;
  });
}

/** Folder each graph part's files live in: "" = the project itself; a joined graph maps each part tag to its folder. */
export function rootsFor(cwd: string): Map<string, string> {
  const t = resolve(cwd);
  const roots = new Map<string, string>([["", t.root]]);
  const sysRoot = t.kind === "container" ? t.root : t.system?.root;
  if (sysRoot) {
    const c = resolve(sysRoot);
    if (c.kind === "container") for (const p of c.parts) roots.set(p.tag, p.dir);
  }
  return roots;
}

/** Notes linked to one node (for hints and explain). */
export function notesFor(cwd: string, nodeId: string): Note[] {
  return linkedNotes(cwd).filter((n) => (n.fields.code as unknown[]).some((id) => sameCode(String(id), nodeId)));
}

/** `mem graph notes`: every note with code links and whether that code still looks the same. */
export function notesReport(cwd: string): string {
  const file = graphFileFor(cwd);
  const g = file ? loadGraph(file) : null;
  if (!g) return "No code graph for this folder yet: mem graph build";
  const states = linkStates(cwd, g, rootsFor(cwd));
  if (!states.length) return "No notes are linked to code yet. A project note that names code (Class.method, a file, an API route) is linked when saved; or save with --code <name>.";
  const lines = [`${states.length} note(s) linked to code:`];
  for (const s of states.sort((a, b) => b.missing.length + b.changed.length - (a.missing.length + a.changed.length))) {
    const flag = s.missing.length ? "⚠ code gone" : s.changed.length ? "⚠ code changed since" : "ok";
    lines.push(`- ${s.note.id} [${flag}]: ${s.note.summary.slice(0, 90)}`,
      `    code: ${[...s.ok, ...s.changed.map((x) => `${x} (changed)`), ...s.missing.map((x) => `${x.split("#").pop()} (gone)`)].join(", ")}`);
  }
  lines.push("", "A flagged note may be out of date: check it against the code, then update it (save with the same name) or forget it.");
  return lines.join("\n");
}

/** One line for the session start: notes whose code changed or disappeared. */
export function staleLine(cwd: string): string | null {
  try {
    const file = graphFileFor(cwd);
    const g = file ? loadGraph(file) : null;
    if (!g) return null;
    const bad = linkStates(cwd, g, rootsFor(cwd)).filter((s) => s.missing.length || s.changed.length);
    if (!bad.length) return null;
    return `${bad.length} note(s) are about code that changed or is gone since they were written: ${bad.slice(0, 5).map((s) => s.note.id.split("/").pop()).join(", ")}${bad.length > 5 ? ", ..." : ""}. Check before relying on them (mem graph notes).`;
  } catch { return null; }
}
