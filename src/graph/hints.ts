import { tokens } from "../core/paths.js";
import { graphSettings } from "./settings.js";
import { loadGraph, type GNode } from "./digest.js";
import { codeTerms, findCode as find, graphFileFor as graphFile, notesFor } from "./notelinks.js";

/**
 * Code hints for one message: when the user names code (AuthService.Login, auth_handler.go, /api/v1/auth/login, loadConfig()),
 * the graph answers where it is, what calls it, what it calls and which endpoint it serves or calls, in a few lines.
 * The AI then starts from the right file and knows the blast radius before it reads anything. Nothing named: nothing added.
 */
export function promptHints(cwd: string, prompt: string): string | null {
  const s = graphSettings();
  if (!s.enabled || !s.prompt_hints || !prompt?.trim()) return null;
  const file = graphFile(cwd);
  if (!file) return null;
  const g = loadGraph(file);
  if (!g) return null;
  const terms = new Set(codeTerms(prompt));
  if (!terms.size) return null;
  const hits = new Map<string, GNode>();
  const notes: string[] = [];
  for (const t of terms) {
    const found = find(g, t);
    if (!found.length) continue;
    if (found.length > 3) { notes.push(`"${t}" matches ${found.length} places (ask: mem graph explain "${t}")`); continue; }
    for (const n of found) hits.set(n.id, n);
    if (hits.size >= 6) break;
  }
  if (!hits.size && !notes.length) return null;
  const by = new Map(g.nodes.map((n) => [n.id, n]));
  const where = (n: GNode) => `${n.repo ? n.repo + ":" : ""}${n.source_file ?? "-"}${n.line ? ":" + n.line : ""}`;
  const name = (id: string) => String(by.get(id)?.label ?? id);
  const lines = ["Code graph hints for this message (from agent-memory; check the code before relying on them):"];
  let used = tokens(lines[0]);
  for (const n of hits.values()) {
    const callers = g.links.filter((l) => l.target === n.id && l.relation !== "contains").map((l) => String(l.source));
    const callees = g.links.filter((l) => l.source === n.id && l.relation !== "contains").map((l) => String(l.target));
    const api = [...callers, ...callees].filter((id) => by.get(id)?.kind === "api").map(name);
    const list = (ids: string[]) => [...new Set(ids.filter((id) => by.get(id)?.kind !== "api").map(name))].slice(0, 4).join(", ") + (new Set(ids).size > 4 ? ` (+${new Set(ids).size - 4})` : "");
    const line = n.kind === "api"
      ? `- ${n.label}: called by ${list(callers) || "-"}; served by ${list(callees) || "-"}`
      : `- ${n.label} [${n.kind}] ${where(n)}` + (callers.length ? ` · used by: ${list(callers)}` : "") + (callees.length ? ` · uses: ${list(callees)}` : "") + (api.length ? ` · endpoint: ${[...new Set(api)].join(", ")}` : "");
    if (used + tokens(line) > s.prompt_hint_tokens) { lines.push("(more: mem graph explain <name>)"); break; }
    lines.push(line); used += tokens(line);
    // what memory knows about this code: rules, decisions, lessons saved about it
    for (const note of notesFor(cwd, n.id).slice(0, 3)) {
      const nl = `    note ${note.id}: ${note.summary.slice(0, 110)}`;
      if (used + tokens(nl) > s.prompt_hint_tokens) break;
      lines.push(nl); used += tokens(nl);
    }
  }
  for (const x of notes.slice(0, 2)) lines.push(`- ${x}`);
  lines.push("Before changing one of these: mem graph affected <name> (what breaks).");
  return lines.join("\n");
}

