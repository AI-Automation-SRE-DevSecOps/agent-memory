import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { DAY_MS } from "../core/paths.js";
import { loadGraph } from "./digest.js";

/**
 * Feedback on graph answers. Every answer to query / path / explain / affected is logged with the code it named and an id;
 * the agent (or the user) says how it went: useful, dead_end, or wrong (+ what was right). Memory then:
 *   - ranks code that keeps giving useful answers higher as a starting point, and dead ends lower (fading over 30 days);
 *   - lists the lessons (mem graph lessons) and shows the top starting points at session start;
 *   - asks for a correction to be saved as a note linked to that code, so the right answer comes up next time.
 * Logs live next to the graph (answers.jsonl, feedback.jsonl): per project, per computer, rebuildable.
 */
export type Outcome = "useful" | "dead_end" | "wrong";
interface AnswerLog { id: string; at: string; kind: string; args: string[]; nodes: string[] }
interface FeedbackLog { id: string; at: string; outcome: Outcome; note?: string }

const HALF_LIFE_DAYS = 30;
const files = (graph: string) => ({ answers: path.join(path.dirname(graph), "answers.jsonl"), feedback: path.join(path.dirname(graph), "feedback.jsonl") });
const readLines = <T>(f: string): T[] => { try { return fs.readFileSync(f, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; } };

export function recordAnswer(graph: string, kind: string, args: string[], nodes: string[]): string {
  const id = crypto.randomBytes(3).toString("hex");
  try { fs.appendFileSync(files(graph).answers, JSON.stringify({ id, at: new Date().toISOString(), kind, args, nodes: nodes.slice(0, 40) } satisfies AnswerLog) + "\n"); } catch { /* never fail an answer */ }
  return id;
}

export function recordFeedback(graph: string, id: string, outcome: Outcome, note?: string): string {
  if (!["useful", "dead_end", "wrong"].includes(outcome)) throw new Error("usage: mem graph feedback <answer id> useful|dead_end|wrong [--note \"what was right\"]");
  const a = readLines<AnswerLog>(files(graph).answers).find((x) => x.id === id);
  if (!a) throw new Error(`no graph answer ${id} for this folder (ids are printed under each answer)`);
  fs.appendFileSync(files(graph).feedback, JSON.stringify({ id, at: new Date().toISOString(), outcome, ...(note ? { note } : {}) } satisfies FeedbackLog) + "\n");
  const g = loadGraph(graph);
  const label = (n: string) => String(g?.nodes.find((x) => x.id === n)?.label ?? n.split("#").pop());
  const main = `${label(a.nodes[0])}${a.nodes.length > 1 ? ` and ${a.nodes.length - 1} related` : ""}`;
  if (outcome === "useful") return `noted: ${a.kind} "${a.args.join(" ")}" was useful (${main} will rank higher as a starting point)`;
  if (outcome === "dead_end") return `noted: ${a.kind} "${a.args.join(" ")}" was a dead end (${main} will rank lower for this kind of question)`;
  return `noted: ${a.kind} "${a.args.join(" ")}" was wrong.` +
    (note ? ` Keep the correction: mem save --scope project --summary "${note.replace(/"/g, "'").slice(0, 120)}"${a.nodes[0] ? ` --code "${label(a.nodes[0]).replace(/\(\)$/, "")}"` : ""}` : " Say what was right with --note, and save it as a project note linked to that code (--code).");
}

/** Per node: + for useful answers it was in, - for dead ends and wrong ones, fading with age. */
export function nodeWeights(graph: string): Map<string, number> {
  const answers = new Map(readLines<AnswerLog>(files(graph).answers).map((a) => [a.id, a]));
  const w = new Map<string, number>();
  const now = Date.now();
  for (const f of readLines<FeedbackLog>(files(graph).feedback)) {
    const a = answers.get(f.id);
    if (!a) continue;
    const fade = Math.pow(0.5, (now - Date.parse(f.at)) / (HALF_LIFE_DAYS * DAY_MS));
    const v = (f.outcome === "useful" ? 1 : -1) * fade;
    a.nodes.forEach((n, i) => w.set(n, (w.get(n) ?? 0) + v / (1 + i * 0.25))); // the first nodes of an answer were its point
  }
  return w;
}

export function lessons(graph: string, top = 8): string {
  const fb = readLines<FeedbackLog>(files(graph).feedback);
  if (!fb.length) return "No feedback on graph answers yet. After using an answer: mem graph feedback <id> useful|dead_end|wrong.";
  const g = loadGraph(graph);
  const label = (n: string) => { const x = g?.nodes.find((y) => y.id === n); return x ? `${x.label} (${x.source_file ?? "-"}${x.line ? ":" + x.line : ""})` : `${n.split("#").pop()} (no longer in the code)`; };
  const w = [...nodeWeights(graph)].sort((a, b) => b[1] - a[1]);
  const answers = new Map(readLines<AnswerLog>(files(graph).answers).map((a) => [a.id, a]));
  const count = (o: Outcome) => fb.filter((f) => f.outcome === o).length;
  const lines = [`Feedback on ${fb.length} graph answer(s): ${count("useful")} useful, ${count("dead_end")} dead end(s), ${count("wrong")} wrong.`];
  const good = w.filter(([, v]) => v > 0.3).slice(0, top);
  if (good.length) lines.push("", "Good starting points (often in useful answers):", ...good.map(([n, v]) => `  ${label(n)}  +${v.toFixed(1)}`));
  const bad = w.filter(([, v]) => v < -0.3).reverse().slice(0, top);
  if (bad.length) lines.push("", "Dead ends (often in answers that didn't help):", ...bad.map(([n, v]) => `  ${label(n)}  ${v.toFixed(1)}`));
  const fixes = fb.filter((f) => f.outcome === "wrong" && f.note).slice(-top);
  if (fixes.length) lines.push("", "Corrections:", ...fixes.map((f) => { const a = answers.get(f.id); return `  ${a?.kind} "${a?.args.join(" ")}": ${f.note}`; }));
  return lines.join("\n");
}

/** One line for the session summary: where useful answers usually start. */
export function startingPoints(graph: string, n = 5): string | null {
  try {
    const g = loadGraph(graph);
    const good = [...nodeWeights(graph)].filter(([, v]) => v > 0.5).sort((a, b) => b[1] - a[1]).slice(0, n)
      .map(([id]) => g?.nodes.find((x) => x.id === id)?.label).filter(Boolean);
    return good.length ? `Good starting points (from feedback on past answers): ${good.join(", ")}` : null;
  } catch { return null; }
}
