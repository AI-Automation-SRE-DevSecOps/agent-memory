/**
 * Louvain community detection (Blondel et al. 2008) on an undirected weighted graph.
 * Deterministic: nodes are visited in a fixed order, so the same graph gives the same areas every build.
 * Returns a community number per node, numbered by size (0 = biggest).
 */
export function louvain(n: number, edges: [number, number, number][], maxLevels = 10): number[] {
  let comm = Array.from({ length: n }, (_, i) => i);   // community of each original node
  let size = n;
  let es = edges;
  for (let level = 0; level < maxLevels; level++) {
    const { part, moved } = onePass(size, es);
    if (!moved) break;
    // renumber
    const ids = new Map<number, number>();
    for (const c of part) if (!ids.has(c)) ids.set(c, ids.size);
    comm = comm.map((c) => ids.get(part[c])!);
    // aggregate: one node per community
    const agg = new Map<string, number>();
    for (const [a, b, w] of es) {
      const x = ids.get(part[a])!, y = ids.get(part[b])!;
      const k = x < y ? `${x},${y}` : `${y},${x}`;
      agg.set(k, (agg.get(k) ?? 0) + w);
    }
    es = [...agg].map(([k, w]) => { const [x, y] = k.split(",").map(Number); return [x, y, w] as [number, number, number]; });
    size = ids.size;
  }
  // number communities by size, biggest first
  const count = new Map<number, number>();
  for (const c of comm) count.set(c, (count.get(c) ?? 0) + 1);
  const order = [...count].sort((a, b) => b[1] - a[1] || a[0] - b[0]).map(([c]) => c);
  const rank = new Map(order.map((c, i) => [c, i]));
  return comm.map((c) => rank.get(c)!);
}

function onePass(n: number, edges: [number, number, number][]): { part: number[]; moved: boolean } {
  const adj: Map<number, number>[] = Array.from({ length: n }, () => new Map());
  const deg = new Float64Array(n);
  let m2 = 0;
  for (const [a, b, w] of edges) {
    if (a === b) { adj[a].set(a, (adj[a].get(a) ?? 0) + 2 * w); deg[a] += 2 * w; m2 += 2 * w; continue; }
    adj[a].set(b, (adj[a].get(b) ?? 0) + w);
    adj[b].set(a, (adj[b].get(a) ?? 0) + w);
    deg[a] += w; deg[b] += w; m2 += 2 * w;
  }
  const part = Array.from({ length: n }, (_, i) => i);
  if (m2 === 0) return { part, moved: false };
  const tot = Float64Array.from(deg);  // total degree per community
  let movedAny = false;
  for (let iter = 0; iter < 20; iter++) {
    let moved = 0;
    for (let i = 0; i < n; i++) {
      const ci = part[i];
      const links = new Map<number, number>();
      for (const [j, w] of adj[i]) if (j !== i) links.set(part[j], (links.get(part[j]) ?? 0) + w);
      tot[ci] -= deg[i];
      let best = ci, bestGain = (links.get(ci) ?? 0) - (tot[ci] * deg[i]) / m2;
      for (const [c, w] of links) {
        const gain = w - (tot[c] * deg[i]) / m2;
        if (gain > bestGain + 1e-12 || (Math.abs(gain - bestGain) <= 1e-12 && c < best && c !== ci && gain > 0)) { best = c; bestGain = gain; }
      }
      tot[best] += deg[i];
      if (best !== ci) { part[i] = best; moved++; }
    }
    if (!moved) break;
    movedAny = true;
  }
  return { part, moved: movedAny };
}
