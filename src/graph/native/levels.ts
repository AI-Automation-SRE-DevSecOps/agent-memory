import type { GNode, GraphJson } from "../digest.js";

/**
 * Higher levels of the same graph, for people (and for short summaries): every code node rolled up to its area or its file,
 * links counted between them. Nothing is thrown away: the code level stays the precise index underneath.
 */
export interface Agg { nodes: { id: string; label: string; count: number; group: number; repo?: string; kind: string }[]; links: { s: string; t: string; w: number; rels: Record<string, number> }[] }

const skip = (n: GNode) => n.kind === "external";

/** Modules: folders, split until none holds more than a quarter of its part (lib -> lib/features -> lib/features/auth, ...),
 *  so each part reads as about 5-25 meaningful pieces whatever its layout. */
export function moduleOf(g: GraphJson): (n: GNode) => string | null {
  const dirCount = new Map<string, Map<string, number>>(); // repo -> dir -> nodes
  for (const n of g.nodes) if (n.source_file) {
    const r = String(n.repo ?? "");
    const m = dirCount.get(r) ?? dirCount.set(r, new Map()).get(r)!;
    const dir = String(n.source_file).split("/").slice(0, -1).join("/") || ".";
    m.set(dir, (m.get(dir) ?? 0) + 1);
  }
  const mods = new Map<string, string[]>(); // repo -> module prefixes
  for (const [r, dirs] of dirCount) {
    const total = [...dirs.values()].reduce((a, b) => a + b, 0);
    // "=dir" = only the files directly in dir (what is left of a folder after its sub-folders became modules)
    const under = (p: string) => (p.startsWith("=") ? [...dirs].filter(([d]) => d === p.slice(1)) : [...dirs].filter(([d]) => d === p || d.startsWith(p + "/") || p === "."));
    const size = (p: string) => under(p).reduce((a, [, c]) => a + c, 0);
    let set = [...new Set([...dirs.keys()].map((d) => d.split("/")[0]))];
    for (let i = 0; i < 60 && set.length < 25; i++) {
      const big = set.filter((p) => !p.startsWith("=") && size(p) > total / 4).sort((x, y) => size(y) - size(x));
      let split = false;
      for (const p of big) {
        const depth = p.split("/").length;
        const kids = [...new Set(under(p).filter(([d]) => d !== p).map(([d]) => d.split("/").slice(0, depth + 1).join("/")))];
        if (kids.length < 2 && !(kids.length === 1 && !dirs.has(p))) continue;
        set = set.filter((x) => x !== p).concat(kids, dirs.has(p) ? [`=${p}`] : []);
        split = true;
        break;
      }
      if (!split) break;
    }
    mods.set(r, [...new Set(set)].sort((x, y) => y.replace(/^=/, "").length - x.replace(/^=/, "").length)); // longest first: the most specific module wins
  }
  return (n) => {
    if (!n.source_file) return null;
    const r = String(n.repo ?? "");
    const dir = String(n.source_file).split("/").slice(0, -1).join("/") || ".";
    const list = mods.get(r) ?? [];
    const m = list.find((p) => p === `=${dir}`)?.slice(1) ?? list.find((p) => !p.startsWith("=") && (dir === p || dir.startsWith(p + "/"))) ?? dir.split("/")[0];
    return `${r ? r + ":" : ""}${m}`;
  };
}

export function aggregate(g: GraphJson, level: "module" | "area" | "file"): Agg {
  const mod = level === "module" ? moduleOf(g) : null;
  const key = new Map<string, string>(); // node id -> area / file key
  const meta = new Map<string, Agg["nodes"][number]>();
  for (const n of g.nodes) {
    if (skip(n)) continue;
    let k: string, label: string, kind: string;
    if (n.kind === "api" || n.kind === "part") continue; // endpoints become direct links between modules / files (below)
    else if (level === "module") { const m = mod!(n); if (!m) continue; k = `module:${m}`; label = m; kind = "module"; }
    else if (level === "area") { k = `area:${n.community ?? "-"}`; label = String(n.community_name ?? `area ${n.community}`); kind = "area"; }
    else { if (!n.source_file) continue; k = `file:${n.repo ? n.repo + ":" : ""}${n.source_file}`; label = `${n.repo ? n.repo + ":" : ""}${n.source_file}`; kind = "file"; }
    key.set(n.id, k);
    const m = meta.get(k) ?? { id: k, label, count: 0, group: typeof n.community === "number" ? n.community : -1, repo: n.repo as string | undefined, kind };
    m.count++;
    meta.set(k, m);
  }
  const links = new Map<string, Agg["links"][number]>();
  for (const l of g.links) {
    const a = key.get(String(l.source)), b = key.get(String(l.target));
    if (!a || !b || a === b || l.relation === "contains") continue;
    const k = `${a}\0${b}`;
    const e = links.get(k) ?? { s: a, t: b, w: 0, rels: {} };
    const w = Number(l.weight ?? 1);
    e.w += w; e.rels[String(l.relation)] = (e.rels[String(l.relation)] ?? 0) + w;
    links.set(k, e);
  }
  // an endpoint between parts: each caller's module/file -> each handler's module/file, as one "api" link
  for (const api of g.nodes.filter((n) => n.kind === "api")) {
    const from = g.links.filter((l) => l.target === api.id).map((l) => key.get(String(l.source))).filter(Boolean) as string[];
    const to = g.links.filter((l) => l.source === api.id).map((l) => key.get(String(l.target))).filter(Boolean) as string[];
    for (const a of new Set(from)) for (const b of new Set(to)) {
      if (a === b) continue;
      const k = `${a}\0${b}`;
      const e = links.get(k) ?? { s: a, t: b, w: 0, rels: {} };
      e.w += 1; e.rels.api = (e.rels.api ?? 0) + 1;
      links.set(k, e);
    }
  }
  return { nodes: [...meta.values()], links: [...links.values()] };
}

const rels = (r: Record<string, number>) => Object.entries(r).sort((a, b) => b[1] - a[1]).map(([k, v]) => `${v} ${k}`).join(", ");

/** The architecture in a few lines: parts, areas, how the areas depend on each other, the API between parts. */
export function overview(g: GraphJson, o: { top?: number } = {}): string {
  const top = o.top ?? 12;
  const a = aggregate(g, "module");
  const areas = a.nodes.filter((n) => n.kind === "module").sort((x, y) => y.count - x.count);
  const name = new Map(a.nodes.map((n) => [n.id, n.label]));
  const files = new Set(g.nodes.filter((n) => n.kind === "file").map((n) => `${n.repo ?? ""}:${n.source_file}`));
  const lines: string[] = [];
  const repos = [...new Set(g.nodes.map((n) => n.repo).filter(Boolean))] as string[];
  lines.push(`${g.nodes.filter((n) => n.kind !== "external").length} nodes in ${files.size} files, ${areas.length} modules (folders)${repos.length ? `, ${repos.length} parts (${repos.join(", ")})` : ""}.`);
  if (repos.length) {
    const apis = g.nodes.filter((n) => n.kind === "api");
    const pairs = new Map<string, number>();
    for (const api of apis) {
      const from = g.links.filter((l) => l.target === api.id).map((l) => String(g.nodes.find((n) => n.id === l.source)?.repo ?? "?"));
      for (const f of new Set(from)) { const k = `${f} → ${api.served_by ?? "?"}`; pairs.set(k, (pairs.get(k) ?? 0) + 1); }
    }
    if (pairs.size) { lines.push("", "Between parts (API):"); for (const [k, v] of pairs) lines.push(`  ${k}: ${v} endpoint(s)  (mem graph api)`); }
  }
  const fileCount = new Map<string, number>();
  const mod = moduleOf(g);
  for (const n of g.nodes) if (n.kind === "file") { const m = mod(n); if (m) fileCount.set(`module:${m}`, (fileCount.get(`module:${m}`) ?? 0) + 1); }
  lines.push("", `Modules (largest first${areas.length > top * 2 ? `, ${top * 2} of ${areas.length}` : ""}):`);
  for (const n of areas.slice(0, top * 2)) lines.push(`  ${n.label}: ${fileCount.get(n.id) ?? 0} files, ${n.count} nodes`);
  const between = a.links.filter((l) => name.get(l.s) && name.get(l.t) && a.nodes.find((n) => n.id === l.s)?.kind === "module" && a.nodes.find((n) => n.id === l.t)?.kind === "module")
    .sort((x, y) => y.w - x.w).slice(0, top);
  if (between.length) {
    lines.push("", "Strongest dependencies between modules (A uses B):");
    for (const l of between) lines.push(`  ${name.get(l.s)} → ${name.get(l.t)}: ${rels(l.rels)}`);
  }
  lines.push("", "Zoom in: mem graph explain <name> · path A B · affected X · query \"<words>\" · open (Areas / Files / Code views)");
  return lines.join("\n");
}

/** Every endpoint between parts: method + route, the client code that calls it, the handler that serves it. */
export function apiList(g: GraphJson): string {
  const byId = new Map(g.nodes.map((n) => [n.id, n]));
  const where = (n?: GNode) => (n ? `${n.label} (${n.repo ? n.repo + ":" : ""}${n.source_file ?? "-"}${n.line ? `:${n.line}` : ""})` : "?");
  const apis = g.nodes.filter((n) => n.kind === "api").sort((a, b) => String(a.route ?? a.label).localeCompare(String(b.route ?? b.label)));
  if (!apis.length) return "No API links between parts in this graph (only a system or mixed folder's joined graph has them: mem graph api --system).";
  const lines = [`${apis.length} endpoint(s) called between parts:`];
  for (const api of apis) {
    const callers = g.links.filter((l) => l.target === api.id).map((l) => byId.get(String(l.source)));
    const handlers = g.links.filter((l) => l.source === api.id).map((l) => byId.get(String(l.target)));
    lines.push(`\n${String(api.label).replace(/^API /, "")}`, ...handlers.map((h) => `  served by  ${where(h)}`), ...callers.map((c) => `  called by  ${where(c)}`));
  }
  return lines.join("\n");
}
