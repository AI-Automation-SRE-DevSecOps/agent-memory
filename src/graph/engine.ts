import fs from "node:fs";
import path from "node:path";
import { writeAtomic } from "../core/paths.js";
import { graphSettings } from "./settings.js";
import { buildGraph, ENGINE_VERSION, TooBig, type BuildStats } from "./native/build.js";
import { writeHtml } from "./native/html.js";
import { affected, cycles, explain, hubs, query, shortestPath, type Answer, type PathResult } from "./native/query.js";
import { loadGraph, type GLink, type GNode, type GraphJson } from "./digest.js";
import { apiList, overview } from "./native/levels.js";
import { nodeWeights } from "./feedback.js";

/**
 * The code-graph engine, built into memory: parsing (tree-sitter, local), linking, areas, questions and the HTML view.
 * No outside tool to install. Every engine writes only into the store folder in memory, never into the user's project.
 */
export type AskKind = "query" | "path" | "explain" | "affected" | "god-nodes" | "cycles" | "overview" | "api";
export interface AskResult { ok: boolean; code: number; text: string; nodes?: string[]; path?: PathResult }
export interface BuildOutcome { ok: boolean; log: string; graph?: GraphJson; stats?: BuildStats; tooBig?: boolean }

export const engine = () => Native;

export const Native = {
  name: "agent-memory",
  version: String(ENGINE_VERSION),
  graphFile: (store: string) => path.join(store, "graph.json"),
  htmlFile: (graph: string) => path.join(path.dirname(graph), "graph.html"),

  async build(root: string, store: string): Promise<BuildOutcome> {
    const s = graphSettings();
    try {
      const { graph, stats } = await buildGraph(root, store, { ignore: s.ignore, maxFiles: s.max_files, maxFileKb: s.max_file_kb, timeoutSec: s.timeout_sec, languages: s.languages });
      const file = Native.graphFile(store);
      writeAtomic(file, JSON.stringify(graph));
      writeHtml(graph, Native.htmlFile(file), path.basename(root), s.viz_node_limit);
      const langs = Object.entries(stats.languages).sort((a, b) => b[1] - a[1]).map(([l, n]) => `${l} ${n}`).join(", ");
      return { ok: true, graph, stats, log: `${stats.files} code files (${langs || "none"}): ${stats.parsed} parsed, ${stats.cached} unchanged, ${stats.skipped} skipped` +
        (stats.errors.length ? `; ${stats.errors.length} parse error(s): ${stats.errors.slice(0, 3).join("; ")}` : "") };
    } catch (e) {
      return { ok: false, tooBig: e instanceof TooBig, log: (e as Error).message };
    }
  },

  /** Join several projects' graphs: ids become "<part>::<id>" (with repo = part); external packages are shared between parts. */
  merge(parts: { tag: string; graph: string }[], out: string): { ok: boolean; log: string } {
    const nodes: GNode[] = [], links: GLink[] = [];
    const seen = new Set<string>();
    let offset = 0;
    for (const p of parts) {
      const g = loadGraph(p.graph);
      if (!g) return { ok: false, log: `cannot read ${p.graph}` };
      const id = (x: string) => (x.startsWith("ext:") ? x : `${p.tag}::${x}`);
      let maxC = -1;
      for (const n of g.nodes) {
        const nid = id(n.id);
        if (seen.has(nid)) continue;
        seen.add(nid);
        const c = typeof n.community === "number" ? n.community + offset : undefined;
        if (typeof n.community === "number") maxC = Math.max(maxC, n.community);
        nodes.push({ ...n, id: nid, ...(n.kind === "external" ? {} : { repo: p.tag, local_id: n.id }), ...(c !== undefined ? { community: c, community_name: `${p.tag}:${n.community_name ?? n.community}` } : {}) });
      }
      for (const l of g.links) links.push({ ...l, source: id(String(l.source)), target: id(String(l.target)) });
      offset += maxC + 1;
    }
    writeAtomic(out, JSON.stringify({ directed: true, engine: "agent-memory", engine_version: ENGINE_VERSION, merged: parts.map((p) => p.tag), nodes, links }));
    return { ok: true, log: `${parts.length} graphs joined: ${nodes.length} nodes, ${links.length} links` };
  },

  exportHtml(graph: string, title = path.basename(path.dirname(graph))): { ok: boolean; log: string; file: string } {
    const g = loadGraph(graph);
    const file = Native.htmlFile(graph);
    if (!g) return { ok: false, log: `cannot read ${graph}`, file };
    writeHtml(g, file, title, graphSettings().viz_node_limit);
    return { ok: true, log: "", file };
  },

  ask(kind: AskKind, args: string[], graph: string, opts: Record<string, string | number | boolean | undefined> = {}): AskResult {
    const g = loadGraph(graph);
    if (!g) return { ok: false, code: 1, text: `cannot read the graph at ${graph}: run mem graph build` };
    const num = (v: unknown) => (v === undefined || v === "" ? undefined : Number(v));
    let a: Answer & { path?: PathResult };
    switch (kind) {
      case "query": a = query(g, args.join(" "), { budget: num(opts.budget), depth: num(opts.depth), weights: nodeWeights(graph) }); break;
      case "path": a = shortestPath(g, args[0], args[1], { directed: !!opts.directed }); break;
      case "explain": a = explain(g, args.join(" "), { all: !!opts.all }); break;
      case "affected": a = affected(g, args.join(" "), { depth: num(opts.depth), relations: Array.isArray(opts.relation) ? opts.relation as string[] : undefined }); break;
      case "god-nodes": a = hubs(g, { top: num(opts.top) }); break;
      case "cycles": a = cycles(g, { top: num(opts.top), maxLength: num(opts["max-length"]) }); break;
      case "overview": a = { code: 0, text: overview(g, { top: num(opts.top) }) }; break;
      case "api": a = { code: 0, text: apiList(g) }; break;
    }
    return { ok: a.code === 0, code: a.code, text: a.text, nodes: a.nodes, path: a.path };
  },
};

/** Remove what an older engine left in a store (graphify-out/), so one store never holds two kinds of graph. */
export function tidyStore(store: string) {
  try { fs.rmSync(path.join(store, "graphify-out"), { recursive: true, force: true }); } catch { /* none */ }
}
