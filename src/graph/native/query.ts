import nodePath from "node:path";
import { tokens } from "../../core/paths.js";
import { degrees, type GLink, type GNode, type GraphJson } from "../digest.js";

/** Questions to a code graph. Exit-style codes: 0 = answer, 3 = the name matches several nodes (candidates listed), 4 = no match. */
export interface Answer { code: 0 | 3 | 4; text: string; nodes?: string[] }

const NON_CODE = new Set(["file", "external", "api", "part"]);
const where = (n: GNode) => (n.source_file ? `${n.repo ? n.repo + ":" : ""}${n.source_file}${n.line ? `:L${n.line}` : ""}` : n.kind === "external" ? "external package" : n.kind === "api" ? `endpoint served by ${n.served_by ?? "-"}` : "-");

class G {
  nodes = new Map<string, GNode>();
  out = new Map<string, GLink[]>();
  inn = new Map<string, GLink[]>();
  deg = new Map<string, number>();
  constructor(public g: GraphJson) {
    for (const n of g.nodes) this.nodes.set(n.id, n);
    for (const l of g.links) {
      const s = String(l.source), t = String(l.target);
      (this.out.get(s) ?? this.out.set(s, []).get(s)!).push(l);
      (this.inn.get(t) ?? this.inn.set(t, []).get(t)!).push(l);
      this.deg.set(s, (this.deg.get(s) ?? 0) + 1);
      this.deg.set(t, (this.deg.get(t) ?? 0) + 1);
    }
  }
  d(id: string) { return this.deg.get(id) ?? 0; }
  label(id: string) { return String(this.nodes.get(id)?.label ?? id); }
  /** Neighbours both ways: [neighbour, link, outgoing?] */
  around(id: string): [string, GLink, boolean][] {
    return [...(this.out.get(id) ?? []).map((l) => [String(l.target), l, true] as [string, GLink, boolean]),
      ...(this.inn.get(id) ?? []).map((l) => [String(l.source), l, false] as [string, GLink, boolean])];
  }

  /** A name the user typed -> nodes. Most exact first: id, Class.method, file path, name, any case. "file.ts:name" narrows to a file. */
  find(term: string): GNode[] {
    let t = term.trim().replace(/\(\)$/, "");
    let inFile: string | null = null;
    const fm = /^(.+\.[A-Za-z0-9]+):([^/]+)$/.exec(t);
    if (fm) { inFile = fm[1]; t = fm[2].replace(/\(\)$/, ""); }
    // main.go:main means the main.go at the root when there is one, not every */main.go
    const exact = inFile ? [...this.nodes.values()].filter((n) => String(n.source_file ?? "") === inFile) : [];
    const all = exact.length ? exact : [...this.nodes.values()].filter((n) => !inFile || String(n.source_file ?? "").endsWith("/" + inFile) || n.source_file === inFile);
    const tiers: ((n: GNode) => boolean)[] = [
      (n) => n.id === term || n.id === t,
      (n) => t.includes(".") && (n.id.endsWith(`#${t}`) || n.id.endsWith(`.${t}`)),
      (n) => n.kind === "file" && (n.source_file === t || String(n.source_file).endsWith("/" + t)),
      (n) => n.name === t || n.label === t || n.label === `${t}()`,
      (n) => String(n.name ?? n.label).toLowerCase() === t.toLowerCase() || String(n.label).toLowerCase() === `${t.toLowerCase()}()`,
    ];
    for (const tier of tiers) {
      const hit = all.filter(tier);
      if (hit.length) {
        // a class and its file of the same name, or a definition and an external package: prefer the code definition
        const code = hit.filter((n) => !NON_CODE.has(String(n.kind)));
        return code.length ? code : hit;
      }
    }
    return [];
  }
  one(term: string): GNode | Answer {
    const hit = this.find(term);
    if (!hit.length) return { code: 4, text: `No node matches "${term}". Try: mem graph query "<words>" to find the right name.` };
    if (hit.length > 1) return { code: 3, text: `"${term}" matches ${hit.length} nodes; ask again with one of these (an id, Class.method or file:name):\n` +
      hit.slice(0, 15).map((n) => `  ${n.id}  [${n.kind}] ${where(n)}`).join("\n") + (hit.length > 15 ? `\n  (+${hit.length - 15} more)` : "") };
    return hit[0];
  }
}
const isAnswer = (x: unknown): x is Answer => !!x && typeof (x as Answer).code === "number" && typeof (x as Answer).text === "string";
const conf = (l: GLink) => `${l.confidence ?? "EXTRACTED"}${l.confidence === "INFERRED" ? ` ${Number(l.confidence_score ?? 0.6).toFixed(2)}` : ""}`;

const STOP = new Set("the a an and or but with via for on in of to is are was be it this that from at by as how what when why where which who does do did can could should would into about between there their them then than have has had get gets".split(" "));
/** Words of a name or question, lower case, with simple endings removed (saved/saves/saving -> save). */
const stem = (w: string) => (w.length > 4 ? w.replace(/(ies)$/, "y").replace(/(ing|ed|es|s)$/, "") : w);
const split = (s: string) => s.replace(/([a-z0-9])([A-Z])/g, "$1 $2").replace(/[_\-./:#()]+/g, " ").toLowerCase().split(/\s+/).filter(Boolean).map(stem);

export function query(g: GraphJson, question: string, o: { budget?: number; depth?: number; weights?: Map<string, number> } = {}): Answer {
  const x = new G(g);
  const budget = o.budget ?? 2000, depth = Math.max(1, Math.min(6, o.depth ?? 2));
  const words = [...new Set(split(question).filter((w) => w.length >= 3 && !STOP.has(w)))];
  if (!words.length) return { code: 4, text: "No words to look for in the question." };
  const score = (n: GNode) => {
    const name = split(String(n.name ?? n.label));
    const file = split(String(n.source_file ?? ""));
    let s = 0;
    for (const w of words) {
      if (name.includes(w)) s += 3;
      else if (name.some((p) => p.startsWith(w) || w.startsWith(p) && p.length >= 4)) s += 1.5;
      else if (file.includes(w)) s += 0.5;
    }
    return s;
  };
  // feedback on past answers: code that kept helping ranks higher, dead ends lower (only among nodes the words match)
  const fb = (n: GNode) => Math.max(-2, Math.min(3, o.weights?.get(n.id) ?? 0));
  const seeds = g.nodes.filter((n) => n.kind !== "external").map((n) => { const s = score(n); return { n, s: s > 0 ? s + 1.5 * fb(n) : 0 }; }).filter((e) => e.s > 0)
    .sort((a, b) => b.s - a.s || x.d(b.n.id) - x.d(a.n.id)).slice(0, 6);
  if (!seeds.length) return { code: 4, text: `Nothing in the graph matches: ${words.join(", ")}.` };
  const dist = new Map<string, number>(seeds.map((e) => [e.n.id, 0]));
  let frontier = seeds.map((e) => e.n.id);
  for (let k = 1; k <= depth; k++) {
    const next: string[] = [];
    for (const id of frontier) for (const [nb] of x.around(id)) if (!dist.has(nb) && x.nodes.get(nb)?.kind !== "external") { dist.set(nb, k); next.push(nb); }
    frontier = next;
  }
  const order = [...dist].sort((a, b) => a[1] - b[1] || x.d(b[0]) - x.d(a[0])).map(([id]) => id);
  const lines = [`Matched: ${seeds.map((e) => x.label(e.n.id)).join(", ")} · depth ${depth} · ${order.length} nodes`];
  let used = tokens(lines[0]);
  const shown = new Set<string>();
  for (const id of order) {
    const n = x.nodes.get(id)!;
    const line = `NODE ${x.label(id)} [${n.kind}] ${where(n)}${n.community_name ? ` · ${n.community_name}` : ""}`;
    if (used + tokens(line) > budget * 0.6) break;
    lines.push(line); used += tokens(line); shown.add(id);
  }
  for (const id of shown) for (const l of x.out.get(id) ?? []) {
    if (!shown.has(String(l.target)) || l.relation === "contains") continue;
    const line = `EDGE ${x.label(id)} --${l.relation} [${conf(l)}]--> ${x.label(String(l.target))}`;
    if (used + tokens(line) > budget) { lines.push(`(truncated at ${budget} tokens: raise --budget or ask a narrower question)`); return { code: 0, text: lines.join("\n"), nodes: [...seeds.map((e) => e.n.id), ...shown] }; }
    lines.push(line); used += tokens(line);
  }
  if (shown.size < order.length) lines.push(`(${order.length - shown.size} more nodes cut by the ${budget}-token budget)`);
  return { code: 0, text: lines.join("\n"), nodes: [...seeds.map((e) => e.n.id), ...[...shown].filter((id) => !seeds.some((e) => e.n.id === id))] };
}

/** One step of a path: from -> to over a link, `fwd` = the link points that way (else it is followed backwards). */
export interface Hop { from: string; to: string; relation: string; confidence: string; fwd: boolean }
export interface PathResult { nodes: string[]; hops: Hop[]; mode: "forward" | "backward" | "loose" }

const TEST_FILE = /(^|\/)(tests?|__tests__|spec|testdata|\w*test(util)?s?)\/|[._-](test|spec)\.\w+$|_test\.go$|preview/i;
const MAX_CANDIDATES = 40;

/** Readable name: Class.method() rather than method(), so two login() in one path can be told apart. */
function qual(x: G, id: string): string {
  const n = x.nodes.get(id);
  if (!n) return id;
  const q = /#([^#]+)$/.exec(id)?.[1];
  if (q && q.includes(".") && !NON_CODE.has(String(n.kind))) return /function|method/.test(String(n.kind)) ? `${q}()` : q;
  return x.label(id);
}

/** Shortest path from one node to any of `targets`, following links forward, backward, or both ways. */
function bfs(x: G, from: string, targets: Set<string>, mode: "forward" | "backward" | "loose"): [string, GLink, boolean][] | null {
  const prev = new Map<string, [string, GLink, boolean]>();
  const seen = new Set([from]);
  let q = [from];
  let end: string | null = targets.has(from) ? from : null;
  while (q.length && !end) {
    const next: string[] = [];
    for (const id of q) {
      const nb: [string, GLink, boolean][] = mode === "forward" ? (x.out.get(id) ?? []).map((l) => [String(l.target), l, true])
        : mode === "backward" ? (x.inn.get(id) ?? []).map((l) => [String(l.source), l, false]) : x.around(id);
      for (const [n, l, fwd] of nb) {
        if (seen.has(n) || x.nodes.get(n)?.kind === "external") continue;
        seen.add(n); prev.set(n, [id, l, fwd]); next.push(n);
        if (targets.has(n)) { end = n; break; }
      }
      if (end) break;
    }
    q = next;
  }
  if (!end) return null;
  const hops: [string, GLink, boolean][] = [];
  for (let cur = end; cur !== from; cur = prev.get(cur)![0]) hops.unshift([cur, prev.get(cur)![1], prev.get(cur)![2]]);
  return hops;
}

/**
 * How A reaches B. A name that matches several nodes is not an error here: every candidate is tried and the shortest path wins
 * (code outside tests first; following links forward first: calls, imports, API; then B reaching A; then ignoring directions).
 */
export function shortestPath(g: GraphJson, a: string, b: string, o: { directed?: boolean } = {}): Answer & { path?: PathResult } {
  const x = new G(g);
  const total = new Map<string, number>();
  const cands = (term: string): GNode[] | Answer => {
    const hit = x.find(term);
    if (!hit.length) return { code: 4, text: `No node matches "${term}". Try: mem graph query "<words>" to find the right name.` };
    if (hit.length > MAX_CANDIDATES) return x.one(term) as Answer;
    const real = hit.filter((n) => !TEST_FILE.test(String(n.source_file ?? "")));
    total.set(term, hit.length);
    // an interface method and its implementation both match: the implementation is the code that runs
    const pool = real.length ? real : hit;
    const concrete = pool.filter((n) => !/interface|protocol|trait/.test(String(x.nodes.get(n.id.replace(/~\d+$/, "").replace(/\.[^.#]+$/, ""))?.kind ?? "")));
    return concrete.length ? concrete : pool;
  };
  const As = cands(a); if (isAnswer(As)) return As;
  const Bs = cands(b); if (isAnswer(Bs)) return Bs;
  const bIds = new Set(Bs.map((n) => n.id));
  const inferred = (h: [string, GLink, boolean][]) => h.filter(([, l]) => l.confidence === "INFERRED").length;
  const modes = (o.directed ? ["forward"] : ["forward", "backward", "loose"]) as PathResult["mode"][];
  let found: { mode: PathResult["mode"]; from: string; hops: [string, GLink, boolean][]; others: { from: string; n: number }[] } | null = null;
  for (const mode of modes) {
    // backward = B's code reaches A: walk A's incoming links
    const tries = As.map((A) => ({ from: A.id, hops: bfs(x, A.id, bIds, mode) })).filter((t) => t.hops) as { from: string; hops: [string, GLink, boolean][] }[];
    if (!tries.length) continue;
    tries.sort((p, q) => p.hops.length - q.hops.length || inferred(p.hops) - inferred(q.hops) || x.d(q.from) - x.d(p.from));
    found = { mode, from: tries[0].from, hops: tries[0].hops, others: tries.slice(1).map((t) => ({ from: t.from, n: t.hops.length })) };
    break;
  }
  const count = (list: GNode[], term: string) => `${total.get(term)}${total.get(term)! > list.length ? ` (${list.length} outside tests and previews)` : ""}`;
  const many = (list: GNode[], term: string) => list.length > 1 ? `"${term}" (${list.length} matches)` : qual(x, list[0].id);
  if (!found) return { code: 0, text: `No path between ${many(As, a)} and ${many(Bs, b)}${o.directed ? " following link directions (try without --directed)" : ""}.` };

  const { mode, from, hops } = found;
  const to = hops.length ? hops[hops.length - 1][0] : from;
  const notes: string[] = [];
  if (As.length > 1) notes.push(`"${a}" matches ${count(As, a)}: using ${qual(x, from)}, the shortest way in.` +
    (found.others.length ? ` Also reaching it: ${found.others.slice(0, 5).map((t) => `${qual(x, t.from)} (${t.n} hops)`).join(", ")}.` : ""));
  if (Bs.length > 1) notes.push(`"${b}" matches ${count(Bs, b)}: reached ${qual(x, to)}.`);
  if (mode === "backward") notes.push(`${qual(x, from)} does not reach ${qual(x, to)} by calls or imports; it is the other way round (arrows show the real direction).`);
  if (mode === "loose") notes.push(`Neither reaches the other by calls or imports; this path links them loosely, ignoring link directions (arrows show the real direction).`);

  // the same name twice in one path (handlers.AuthService and service.AuthService): add the folder
  const ids = [from, ...hops.map(([n]) => n)];
  const twice = new Set(ids.map((id) => qual(x, id)).filter((q, i, a) => a.indexOf(q) !== i));
  const nm = (id: string) => { const q = qual(x, id); if (!twice.has(q)) return q; const dir = nodePath.dirname(String(x.nodes.get(id)?.source_file ?? "")).split("/").pop(); return dir && dir !== "." ? `${dir}.${q}` : q; };
  let text = nm(from);
  let weakest: GLink | null = null;
  for (const [n, l, fwd] of hops) {
    text += fwd ? ` --${l.relation} [${conf(l)}]--> ${nm(n)}` : ` <--${l.relation} [${conf(l)}]-- ${nm(n)}`;
    if (!weakest || Number(l.confidence_score ?? 1) < Number(weakest.confidence_score ?? 1)) weakest = l;
  }
  const nodes = [from, ...hops.map(([n]) => n)];
  const path: PathResult = { nodes, mode, hops: hops.map(([n, l, fwd], i) => ({ from: nodes[i], to: n, relation: String(l.relation), confidence: conf(l), fwd })) };
  return { code: 0, path, nodes,
    text: `${notes.length ? notes.join("\n") + "\n" : ""}Shortest path (${hops.length} hops):\n  ${text}\nWeakest link: ${weakest ? `${weakest.relation} [${conf(weakest)}]` : "-"}\n` +
      nodes.map((n) => `  ${nm(n)}: ${where(x.nodes.get(n)!)}`).join("\n") };
}

const DEPENDS = new Set(["calls", "imports", "inherits", "uses", "dispatches"]); // dispatches: interface method -> implementation

/** Everything that depends on X: callers, importers, subclasses, at any depth up to `depth`. A class or file counts its members too. */
export function affected(g: GraphJson, name: string, o: { depth?: number; relations?: string[] } = {}): Answer {
  const x = new G(g);
  const X = x.one(name); if (isAnswer(X)) return X;
  const rel = o.relations?.length ? new Set(o.relations) : DEPENDS;
  const depth = Math.max(1, o.depth ?? 2);
  const start = [X.id, ...(x.out.get(X.id) ?? []).filter((l) => l.relation === "contains").map((l) => String(l.target))];
  const dist = new Map<string, [number, string]>(start.map((s) => [s, [0, ""]]));
  let q = start;
  for (let k = 1; k <= depth; k++) {
    const next: string[] = [];
    for (const id of q) for (const l of x.inn.get(id) ?? []) {
      const s = String(l.source);
      if (!rel.has(String(l.relation)) || dist.has(s)) continue;
      dist.set(s, [k, String(l.relation)]); next.push(s);
    }
    q = next;
  }
  const hits = [...dist].filter(([id, [k]]) => k > 0 && x.nodes.get(id)?.kind !== "external").sort((a, b) => a[1][0] - b[1][0] || String(x.nodes.get(a[0])?.source_file).localeCompare(String(x.nodes.get(b[0])?.source_file)));
  if (!hits.length) return { code: 0, text: `Nothing in the graph depends on ${x.label(X.id)} (depth ${depth}).` };
  const files = new Set(hits.map(([id]) => String(x.nodes.get(id)?.source_file)));
  return { code: 0, text: `Affected by changing ${x.label(X.id)} (${where(X)}): ${hits.length} nodes in ${files.size} files, depth ${depth}\n` +
    hits.map(([id, [k, r]]) => `${"  ".repeat(k)}- ${x.label(id)} [${r}] ${where(x.nodes.get(id)!)}`).join("\n"), nodes: [X.id, ...hits.map(([id]) => id)] };
}

export function explain(g: GraphJson, name: string, o: { all?: boolean } = {}): Answer {
  const x = new G(g);
  const X = x.one(name); if (isAnswer(X)) return X;
  const nb = x.around(X.id).sort((a, b) => x.d(b[0]) - x.d(a[0]));
  const shown = o.all ? nb : nb.slice(0, 20);
  return { code: 0, text: [`${x.label(X.id)}  [${X.kind}]`, `  id:    ${X.id}`, `  where: ${where(X)}`, `  area:  ${X.community_name ?? "-"}`,
    `  links: ${nb.length} (in ${x.inn.get(X.id)?.length ?? 0}, out ${x.out.get(X.id)?.length ?? 0})`, "",
    ...shown.map(([n, l, fwd]) => `  ${fwd ? `--${l.relation}-->` : `<--${l.relation}--`} ${x.label(n)}  [${x.nodes.get(n)?.kind}] ${where(x.nodes.get(n)!)}${l.confidence === "INFERRED" ? " (inferred)" : ""}`),
    ...(nb.length > shown.length ? [`  (+${nb.length - shown.length} more: --all)`] : [])].join("\n"), nodes: [X.id, ...shown.slice(0, 10).map(([n]) => n)] };
}

export function hubs(g: GraphJson, o: { top?: number } = {}): Answer {
  const x = new G(g);
  // links from test code don't count (a helper every test calls is not a product hub); owning methods is not being depended on
  const fin = degrees(g, "in"), fout = degrees(g, "out");
  const list = (d: Map<string, number>, unit: string) => [...x.nodes.values()].filter((n) => !NON_CODE.has(String(n.kind)) && (d.get(n.id) ?? 0) > 0)
    .sort((a, b) => (d.get(b.id) ?? 0) - (d.get(a.id) ?? 0)).slice(0, o.top ?? 10)
    .map((n, i) => `${String(i + 1).padStart(3)}. ${qual(x, n.id)}  ${d.get(n.id)} ${unit}  (in ${fin.get(n.id) ?? 0} · out ${fout.get(n.id) ?? 0})  ${where(n)}`);
  return { code: 0, text: ["Most depended on (callers, importers, subclasses: riskiest to change):", ...list(fin, "in"),
    "", "Busiest (call or use the most: complex code, where flows meet; a bottleneck candidate):", ...list(fout, "out"),
    "", "Links from tests are not counted."].join("\n") };
}

/** File-level import cycles: strongly connected parts, then the short cycles inside them. */
export function cycles(g: GraphJson, o: { top?: number; maxLength?: number } = {}): Answer {
  const adj = new Map<string, string[]>();
  for (const l of g.links) if (l.relation === "imports" && !String(l.target).startsWith("ext:")) {
    const s = String(l.source), t = String(l.target);
    adj.set(s, [...(adj.get(s) ?? []), t]);
  }
  // Tarjan
  let i = 0;
  const idx = new Map<string, number>(), low = new Map<string, number>(), on = new Set<string>(), st: string[] = [], sccs: string[][] = [];
  const strong = (v: string) => {
    idx.set(v, i); low.set(v, i); i++; st.push(v); on.add(v);
    for (const w of adj.get(v) ?? []) {
      if (!idx.has(w)) { strong(w); low.set(v, Math.min(low.get(v)!, low.get(w)!)); }
      else if (on.has(w)) low.set(v, Math.min(low.get(v)!, idx.get(w)!));
    }
    if (low.get(v) === idx.get(v)) { const c: string[] = []; let w: string; do { w = st.pop()!; on.delete(w); c.push(w); } while (w !== v); if (c.length > 1) sccs.push(c); }
  };
  for (const v of adj.keys()) if (!idx.has(v)) strong(v);
  const maxLen = o.maxLength ?? 5, top = o.top ?? 20;
  const found = new Map<string, string[]>();
  for (const comp of sccs) {
    const inC = new Set(comp);
    for (const s of comp) {
      const walk = (v: string, p: string[]) => {
        if (found.size >= top * 5) return;
        for (const w of adj.get(v) ?? []) {
          if (!inC.has(w)) continue;
          if (w === s && p.length >= 2) { const k = [...p].sort().join("|"); if (!found.has(k)) found.set(k, [...p]); }
          else if (!p.includes(w) && p.length < maxLen && w > s) walk(w, [...p, w]);
        }
      };
      walk(s, [s]);
    }
  }
  const list = [...found.values()].sort((a, b) => a.length - b.length).slice(0, top);
  if (!list.length) return { code: 0, text: "No import cycles between files." };
  return { code: 0, text: `${list.length} import cycle(s)${found.size > list.length ? ` (of ${found.size}+)` : ""}:\n` + list.map((c) => `  ${[...c, c[0]].join(" -> ")}`).join("\n") };
}
