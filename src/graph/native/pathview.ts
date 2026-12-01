import type { GLink, GNode, GraphJson } from "../digest.js";
import type { PathResult } from "./query.js";

/**
 * path.html: one path drawn on its own (mem graph path A B --open). The path's nodes run left to right in rows (winding back
 * on the next row when long), each with a few of its other neighbours faded around it for context; links carry their relation,
 * INFERRED ones dashed; API nodes between parts stand out. Self-contained SVG, offline, light and dark.
 */
const PALETTE = ["#4e79a7", "#f28e2b", "#59a14f", "#b07aa1", "#76b7b2", "#edc948", "#9c755f", "#3fa7d6"];
const esc = (s: unknown) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]!));
const NON_CODE = new Set(["file", "external", "api", "part"]);

function name(n: GNode | undefined, id: string): string {
  if (!n) return id;
  const q = /#([^#]+)$/.exec(id)?.[1];
  if (q && q.includes(".") && !NON_CODE.has(String(n.kind))) return /function|method/.test(String(n.kind)) ? `${q}()` : q;
  return String(n.label ?? id);
}
const where = (n?: GNode) => (n?.source_file ? `${n.repo ? n.repo + ": " : ""}${n.source_file}${n.line ? `:${n.line}` : ""}` : n?.kind === "api" ? `served by ${n.served_by ?? "-"}` : "");
const short = (s: string, max = 30) => (s.length > max ? s.slice(0, max - 1) + "…" : s);

export function pathHtml(g: GraphJson, p: PathResult, title: string, notes: string[] = []): string {
  const nodes = new Map(g.nodes.map((n) => [n.id, n]));
  const onPath = new Set(p.nodes);
  const deg = new Map<string, number>();
  const nbs = new Map<string, { id: string; l: GLink }[]>();
  for (const l of g.links) {
    const s = String(l.source), t = String(l.target);
    deg.set(s, (deg.get(s) ?? 0) + 1); deg.set(t, (deg.get(t) ?? 0) + 1);
    if (onPath.has(s) && !onPath.has(t)) (nbs.get(s) ?? nbs.set(s, []).get(s)!).push({ id: t, l });
    if (onPath.has(t) && !onPath.has(s)) (nbs.get(t) ?? nbs.set(t, []).get(t)!).push({ id: s, l });
  }
  const repos = [...new Set(p.nodes.filter((id) => nodes.get(id)?.kind !== "api").map((id) => String(nodes.get(id)?.repo ?? "")))];
  const color = (id: string) => nodes.get(id)?.kind === "api" ? "var(--api)" : PALETTE[Math.max(0, repos.indexOf(String(nodes.get(id)?.repo ?? ""))) % PALETTE.length];

  // layout: rows of up to 5, winding (row 2 runs right to left), a slight zigzag inside a row
  const per = Math.min(5, p.nodes.length), DX = 290, DY = 270, PAD = 160;
  const pos = new Map<string, { x: number; y: number }>();
  p.nodes.forEach((id, i) => {
    const row = Math.floor(i / per), col = i % per;
    const c = row % 2 ? per - 1 - col : col;
    pos.set(id, { x: PAD + c * DX, y: PAD + row * DY + (i % 2 ? 60 : 0) });
  });
  const rows = Math.ceil(p.nodes.length / per);
  const W = PAD * 2 + (per - 1) * DX, H = PAD * 2 + (rows - 1) * DY + 120; // room for the last row's lower context

  // context: up to 3 other neighbours per path node, fanned out above (even) or below (odd)
  const ctx: { id: string; x: number; y: number; from: string; l: GLink }[] = [];
  const placed = new Set<string>();
  p.nodes.forEach((id, i) => {
    const list = (nbs.get(id) ?? []).filter((e) => nodes.get(e.id)?.kind !== "external" && !placed.has(e.id))
      .sort((a, b) => (deg.get(b.id) ?? 0) - (deg.get(a.id) ?? 0)).slice(0, 3);
    const o = pos.get(id)!, up = i % 2 ? 1 : -1;
    list.forEach((e, k) => {
      const ang = (Math.PI / 2) * up + (k - (list.length - 1) / 2) * 0.95;
      const r = (k === 1 ? 118 : 84) + (up > 0 ? 40 : 0); // middle one further out; below, clear of the name and file lines
      placed.add(e.id);
      ctx.push({ id: e.id, from: id, l: e.l, x: o.x + Math.cos(ang) * r, y: o.y + Math.sin(ang) * r });
    });
  });

  const R = 9;
  const seg = (a: { x: number; y: number }, b: { x: number; y: number }, r1: number, r2: number) => {
    const dx = b.x - a.x, dy = b.y - a.y, d = Math.hypot(dx, dy) || 1;
    return { x1: a.x + (dx / d) * r1, y1: a.y + (dy / d) * r1, x2: b.x - (dx / d) * r2, y2: b.y - (dy / d) * r2 };
  };
  const svg: string[] = [];
  for (const c of ctx) {
    const s = seg(pos.get(c.from)!, c, R, 4);
    svg.push(`<line class="ctx" x1="${s.x1}" y1="${s.y1}" x2="${s.x2}" y2="${s.y2}"/>`);
    svg.push(`<g class="cn"><circle cx="${c.x}" cy="${c.y}" r="4"/><text x="${c.x}" y="${c.y + (c.y < pos.get(c.from)!.y ? -9 : 16)}">${esc(short(name(nodes.get(c.id), c.id).split(".").pop()!, 20))}</text>` +
      `<title>${esc(name(nodes.get(c.id), c.id))}  (${esc(c.l.relation)})\n${esc(where(nodes.get(c.id)))}</title></g>`);
  }
  for (const h of p.hops) {
    const [a, b] = h.fwd ? [pos.get(h.from)!, pos.get(h.to)!] : [pos.get(h.to)!, pos.get(h.from)!];
    const s = seg(a, b, R + 2, R + 6);
    const dx = b.x - a.x, dy = b.y - a.y, d = Math.hypot(dx, dy) || 1;
    const mx = (a.x + b.x) / 2 + (dy / d) * 14 * (dx >= 0 ? -1 : 1), my = (a.y + b.y) / 2 - (Math.abs(dx / d)) * 14 + 4; // beside the line, not on a name
    svg.push(`<line class="hop${/INFERRED/.test(h.confidence) ? " inf" : ""}" x1="${s.x1}" y1="${s.y1}" x2="${s.x2}" y2="${s.y2}" marker-end="url(#arr)"/>`);
    svg.push(`<text class="rel" x="${mx}" y="${my}">${esc(h.relation)}</text>`);
  }
  p.nodes.forEach((id, i) => {
    const o = pos.get(id)!, n = nodes.get(id);
    const tag = i === 0 ? "start" : i === p.nodes.length - 1 ? "end" : `${i}`;
    svg.push(`<g class="pn${i === 0 || i === p.nodes.length - 1 ? " ends" : ""}"><circle cx="${o.x}" cy="${o.y}" r="${R}" fill="${color(id)}"/>` +
      `<text class="nm" x="${o.x}" y="${o.y + 30}">${esc(short(name(n, id), 36))}</text>` +
      `<text class="wh" x="${o.x}" y="${o.y + 46}">${esc(short(where(n).replace(/^[^:]*: /, ""), 40))}</text>` +
      `<text class="no" x="${o.x}" y="${o.y - 16}">${tag}</text>` +
      `<title>${esc(name(n, id))}\n${esc(where(n))}\n${esc(id)}</title></g>`);
  });

  const a = name(nodes.get(p.nodes[0]), p.nodes[0]), b = name(nodes.get(p.nodes.at(-1)!), p.nodes.at(-1)!);
  const steps = p.nodes.map((id, i) => {
    const h = p.hops[i - 1];
    const via = h ? `<span class="via">${h.fwd ? "→" : "←"} ${esc(h.relation)}${/INFERRED/.test(h.confidence) ? " (inferred)" : ""}</span>` : `<span class="via">start</span>`;
    return `<li>${via}<b>${esc(name(nodes.get(id), id))}</b><span class="loc">${esc(where(nodes.get(id)))}</span></li>`;
  }).join("");
  const legend = repos.filter(Boolean).map((r, i) => `<span><i style="background:${PALETTE[i % PALETTE.length]}"></i>${esc(r)}</span>`).join("") +
    (p.nodes.some((id) => nodes.get(id)?.kind === "api") ? `<span><i style="background:var(--api)"></i>API between parts</span>` : "");

  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(short(`${a} → ${b}`, 60))}</title>
<style>
:root{--bg:#fafafa;--fg:#1d1d1f;--muted:#6e6e73;--faint:#b8b8bf;--line:#d2d2d7;--hop:#2f8f6f;--api:#d70015;--card:#fff}
@media (prefers-color-scheme:dark){:root{--bg:#121315;--fg:#f2f2f7;--muted:#9a9aa0;--faint:#4a4a50;--line:#34343a;--hop:#5fd3a8;--api:#ff6961;--card:#1b1c1f}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--fg);font:14px/1.45 -apple-system,system-ui,Segoe UI,Roboto,sans-serif}
header{padding:20px 24px 6px}h1{font-size:18px;margin:0 0 4px;font-weight:600}h1 small{color:var(--muted);font-weight:400;font-size:13px;margin-left:8px}
.note{color:var(--muted);margin:2px 0;font-size:13px}.legend{display:flex;flex-wrap:wrap;gap:14px;margin-top:8px;color:var(--muted);font-size:12px}
.legend i{display:inline-block;width:10px;height:10px;border-radius:50%;margin-right:6px;vertical-align:-1px}
.wrap{overflow:auto;padding:0 8px}svg{display:block;margin:0 auto;max-width:100%;height:auto}
.ctx{stroke:var(--faint);stroke-width:1}.cn circle{fill:var(--faint)}.cn text{fill:var(--muted);font-size:10.5px;text-anchor:middle;opacity:.8}
.hop{stroke:var(--hop);stroke-width:2.4}.hop.inf{stroke-dasharray:6 5}#arr path{fill:var(--hop)}
.rel{fill:var(--hop);font-size:11px;font-style:italic;text-anchor:middle;paint-order:stroke;stroke:var(--bg);stroke-width:4px}
.pn circle{stroke:var(--bg);stroke-width:3}.pn.ends circle{stroke:var(--hop);stroke-width:3}
.nm{fill:var(--fg);font:600 12.5px ui-monospace,SFMono-Regular,Menlo,monospace;text-anchor:middle;paint-order:stroke;stroke:var(--bg);stroke-width:4px}
.wh{fill:var(--muted);font-size:10.5px;text-anchor:middle;paint-order:stroke;stroke:var(--bg);stroke-width:4px}.no{fill:var(--muted);font-size:10px;text-anchor:middle}
ol{list-style:none;margin:8px 24px 28px;padding:0;max-width:980px}li{display:grid;grid-template-columns:150px 1fr;gap:2px 12px;padding:8px 12px;border-bottom:1px solid var(--line)}
li b{font:600 13px ui-monospace,SFMono-Regular,Menlo,monospace;word-break:break-all}.via{color:var(--hop);font-size:12px;grid-row:span 2}.loc{color:var(--muted);font-size:12px;word-break:break-all}
@media (max-width:640px){header{padding:16px 16px 4px}ol{margin:8px 16px 24px}li{grid-template-columns:1fr}.via{grid-row:auto}}
</style></head><body>
<header><h1>${esc(a)} → ${esc(b)}<small>${p.hops.length} hop${p.hops.length === 1 ? "" : "s"} · ${esc(title)}</small></h1>
${notes.map((n) => `<p class="note">${esc(n)}</p>`).join("")}
<p class="note">Solid = stated in the code (EXTRACTED) · dashed = resolved by name (INFERRED) · faded = other links of each step, for context. Hover a node for its file.</p>
<div class="legend">${legend}</div></header>
<div class="wrap"><svg viewBox="0 0 ${W} ${H}" width="${W}" xmlns="http://www.w3.org/2000/svg">
<defs><marker id="arr" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0,0 L10,5 L0,10 z"/></marker></defs>
${svg.join("\n")}
</svg></div>
<ol>${steps}</ol>
</body></html>`;
}
