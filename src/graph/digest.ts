import fs from "node:fs";
import path from "node:path";
import { tokens } from "../core/paths.js";
import { aggregate, moduleOf } from "./native/levels.js";

/** graph.json: nodes and links (node-link format). Only the fields memory reads are typed. */
export interface GNode { id: string; label?: string; source_file?: string; community?: number; file_type?: string; repo?: string; [k: string]: unknown }
export interface GLink { source: string; target: string; relation?: string; [k: string]: unknown }
export interface GraphJson { nodes: GNode[]; links: GLink[]; built_at_commit?: string; [k: string]: unknown }

export function loadGraph(file: string): GraphJson | null {
  try {
    const g = JSON.parse(fs.readFileSync(file, "utf8"));
    if (!Array.isArray(g.nodes)) return null;
    g.links = Array.isArray(g.links) ? g.links : Array.isArray(g.edges) ? g.edges : [];
    return g;
  } catch { return null; }
}

/** External references (imported packages) and file nodes are not "hubs" a human means by the word. */
const CONFIG_FILE = /\.(json|ya?ml|toml|lock|ini|cfg|xml|properties)$/i;
const isSymbol = (n: GNode) => !["file", "external", "api", "part"].includes(String(n.kind ?? n.file_type)) && !String(n.id).includes("ref_") &&
  !/\.[a-z0-9]{1,5}$/i.test(String(n.label ?? "")) && !CONFIG_FILE.test(String(n.source_file ?? "")); // keys of config files are not code hubs

/** Test code: its own folders and files, and helpers made for tests (Go *test.go / *testing.go, testutil, mocks, fakes). */
export const TEST_PATH = /(^|\/)(tests?|__tests__|spec|testdata|testutils?|mocks?|fakes?|\w*test)\/|[._-](test|spec)\.\w+$|_test\.go$|(^|\/)\w*(test|testing)\.go$|(^|\/)integrationtest\w*\.go$/i;

/** Dependency links per node (calls, imports, uses, inherits; not contains), counting only code outside tests: a helper every test calls is not a hub of the product. */
export function degrees(g: GraphJson, dir: "both" | "in" | "out" = "both"): Map<string, number> {
  const d = new Map<string, number>();
  const file = new Map(g.nodes.map((n) => [n.id, String(n.source_file ?? "")]));
  const test = (id: string) => TEST_PATH.test(file.get(id) ?? "");
  for (const l of g.links) {
    const s = String(l.source), t = String(l.target);
    if (test(s) || test(t) || l.relation === "contains") continue; // owning many methods is not being depended on
    if (dir !== "in") d.set(s, (d.get(s) ?? 0) + 1);
    if (dir !== "out") d.set(t, (d.get(t) ?? 0) + 1);
  }
  return d;
}

/** Readable name: Class.method() rather than method(). */
export function qualName(n: GNode): string {
  const q = /#([^#]+)$/.exec(n.id.replace(/~\d+$/, ""))?.[1];
  if (q && q.includes(".") && !/^(file|external|api|part)$/.test(String(n.kind))) return /function|method/.test(String(n.kind)) ? `${q}()` : q;
  return String(n.label);
}

/** Areas of the code: graph communities, named by the engine (community_name), else after the folder most of their nodes are in. */
export function areas(g: GraphJson, deg: Map<string, number>) {
  const by = new Map<number, GNode[]>();
  for (const n of g.nodes) if (typeof n.community === "number" && n.source_file && !CONFIG_FILE.test(String(n.source_file))) by.set(n.community, [...(by.get(n.community) ?? []), n]);
  // the engine named the areas already (community_name); fall back to the folder most nodes are in
  return [...by.values()].map((ns) => {
    const count = (f: (n: GNode) => string) => { const m = new Map<string, number>(); for (const n of ns) m.set(f(n), (m.get(f(n)) ?? 0) + 1); return [...m].sort((a, b) => b[1] - a[1]); };
    const prefix = (n: GNode) => (n.repo ? `${n.repo}:` : "");
    const dirs = count((n) => prefix(n) + (path.dirname(String(n.source_file)) || "."));
    const files = count((n) => path.basename(String(n.source_file)));
    const hubs = ns.filter(isSymbol).sort((a, b) => (deg.get(b.id) ?? 0) - (deg.get(a.id) ?? 0)).slice(0, 3).map((n) => n.label);
    return { name: String(ns.find((n) => n.community_name)?.community_name ?? dirs[0][0]), files: files.slice(0, 3).map((x) => x[0]), size: ns.length, hubs };
  }).sort((a, b) => b.size - a.size);
}

const fit = (lines: string[], budget: number) => {
  const out: string[] = [];
  let used = 0;
  for (const l of lines) { if (used + tokens(l) > budget) { out.push("(more: mem graph query / explain)"); break; } out.push(l); used += tokens(l); }
  return out.join("\n");
};

export const HOW_TO_ASK =
  "For structure questions ask the graph before grepping or reading many files: mem graph query \"<question>\" | path A B | affected X | explain X | hubs " +
  "(MCP: graph_query, graph_path, graph_affected, graph_explain).";

/** The summary a session gets at start for one project. */
export function projectDigest(name: string, g: GraphJson, budget: number): string {
  const fanIn = degrees(g, "in"), fanOut = degrees(g, "out");
  if (!g.nodes.some((n) => n.kind !== "external")) return `Code graph of ${name}: no code files in a language the graph reads (only config, docs or data here).`;
  const top = (d: Map<string, number>, k: number) => g.nodes.filter(isSymbol).filter((n) => (d.get(n.id) ?? 0) > 1).sort((a, b) => (d.get(b.id) ?? 0) - (d.get(a.id) ?? 0)).slice(0, k);
  const hubs = top(fanIn, 8), busy = top(fanOut, 5);
  // the same name twice (copies, overloads): say where each one is
  const all = [...hubs, ...busy];
  const dup = new Set(all.map(qualName).filter((l, i, a) => a.indexOf(l) !== i && all[i].id !== all[a.indexOf(l)].id));
  const hubName = (n: GNode) => { const q = qualName(n); if (!dup.has(q)) return q; const p = String(n.source_file).split("/"); return `${q} [${p.length > 3 ? `${p.slice(0, 2).join("/")}/.../${p.at(-1)}` : p.join("/")}]`; };
  const lines = [
    `Code graph of ${name}${g.built_at_commit ? ` @ ${String(g.built_at_commit).slice(0, 8)}` : ""}: ${g.nodes.length} nodes, ${g.links.length} links.`,
    `Hubs, most depended on (riskiest to change): ${hubs.map((n) => `${hubName(n)} (${fanIn.get(n.id)})`).join(", ")}`,
    ...(busy.length ? [`Busiest (call the most: complex, where flows meet): ${busy.map((n) => `${hubName(n)} (${fanOut.get(n.id)})`).join(", ")}`] : []),
    "Modules (folders; A → B = A uses B):",
    ...modulesSummary(g, fanIn),
  ];
  return fit(lines, budget) + "\n" + HOW_TO_ASK;
}

export { fit };

/** Modules with their size and hubs, plus the strongest dependencies between them: the architecture at a glance. */
function modulesSummary(g: GraphJson, deg: Map<string, number>): string[] {
  const mod = moduleOf(g);
  const agg = aggregate(g, "module");
  const name = (id: string) => id.replace(/^module:/, "");
  const members = new Map<string, GNode[]>();
  for (const n of g.nodes) if (isSymbol(n)) { const m = mod(n); if (m) members.set(`module:${m}`, [...(members.get(`module:${m}`) ?? []), n]); }
  const out = agg.nodes.filter((n) => n.kind === "module").sort((a, b) => b.count - a.count).slice(0, 8).map((n) => {
    const hubs = (members.get(n.id) ?? []).sort((a, b) => (deg.get(b.id) ?? 0) - (deg.get(a.id) ?? 0)).slice(0, 3).map(qualName);
    return `- ${name(n.id)}: ${n.count} nodes${hubs.length ? `; hubs ${hubs.join(", ")}` : ""}`;
  });
  const deps = agg.links.filter((l) => l.s.startsWith("module:") && l.t.startsWith("module:")).sort((a, b) => b.w - a.w).slice(0, 5);
  if (deps.length) out.push(`- depends: ${deps.map((l) => `${name(l.s)} → ${name(l.t)}`).join("; ")}`);
  return out;
}
