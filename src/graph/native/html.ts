import fs from "node:fs";
import type { GNode, GraphJson } from "../digest.js";
import { aggregate, moduleOf } from "./levels.js";

/**
 * graph.html: one self-contained page (no CDN, works offline from file://). The layout is computed here at build time
 * (force-directed, grid-accelerated), so the page only draws: pan, zoom, search, click a node to see its links, filter by link type.
 */
const PALETTE = ["#4e79a7", "#f28e2b", "#59a14f", "#e15759", "#76b7b2", "#edc948", "#b07aa1", "#ff9da7", "#9c755f", "#3fa7d6", "#a0cbe8", "#8cd17d"];

function rng(seed: number) { return () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296; }; }

export function layout(n: number, edges: [number, number][], group: number[], iterations?: number, spread = 900): { x: Float64Array; y: Float64Array } {
  const x = new Float64Array(n), y = new Float64Array(n);
  const r = rng(42);
  const groups = Math.max(1, ...group.map((g) => g + 1));
  const area = Math.max(1, n) * spread, k = Math.sqrt(area / Math.max(1, n));
  const R = Math.sqrt(area) / 2;
  for (let i = 0; i < n; i++) { // start each area around its own point on a spiral: areas end up as clusters
    const g = group[i] >= 0 ? group[i] : groups;
    const a = g * 2.4, d = R * 0.7 * Math.sqrt((g + 0.5) / (groups + 1));
    x[i] = Math.cos(a) * d + (r() - 0.5) * k * 4; y[i] = Math.sin(a) * d + (r() - 0.5) * k * 4;
  }
  const iters = iterations ?? (n > 3000 ? 120 : n > 1000 ? 200 : 300);
  let t = R / 4;
  const dx = new Float64Array(n), dy = new Float64Array(n);
  const cell = k * 2;
  for (let it = 0; it < iters; it++) {
    dx.fill(0); dy.fill(0);
    const grid = new Map<string, number[]>();
    for (let i = 0; i < n; i++) { const key = `${Math.floor(x[i] / cell)},${Math.floor(y[i] / cell)}`; (grid.get(key) ?? grid.set(key, []).get(key)!).push(i); }
    for (const [key, members] of grid) {
      const [cx, cy] = key.split(",").map(Number);
      for (let ox = -1; ox <= 1; ox++) for (let oy = -1; oy <= 1; oy++) {
        const other = grid.get(`${cx + ox},${cy + oy}`);
        if (!other) continue;
        for (const i of members) for (const j of other) {
          if (j <= i && other === members) continue;
          if (other !== members && j < i) continue;
          let ddx = x[i] - x[j], ddy = y[i] - y[j];
          let d2 = ddx * ddx + ddy * ddy;
          if (d2 < 0.01) { ddx = r() - 0.5; ddy = r() - 0.5; d2 = 0.5; }
          if (d2 > cell * cell) continue;
          const f = (k * k) / d2;
          dx[i] += ddx * f; dy[i] += ddy * f; dx[j] -= ddx * f; dy[j] -= ddy * f;
        }
      }
    }
    for (const [a, b] of edges) {
      const ddx = x[a] - x[b], ddy = y[a] - y[b];
      const d = Math.sqrt(ddx * ddx + ddy * ddy) || 0.01;
      const f = d / k;
      dx[a] -= ddx * f; dy[a] -= ddy * f; dx[b] += ddx * f; dy[b] += ddy * f;
    }
    for (let i = 0; i < n; i++) {
      dx[i] -= x[i] * 0.01; dy[i] -= y[i] * 0.01; // gravity: keep islands on screen
      const d = Math.sqrt(dx[i] * dx[i] + dy[i] * dy[i]) || 1;
      const m = Math.min(d, t);
      x[i] += (dx[i] / d) * m; y[i] += (dy[i] / d) * m;
    }
    t *= 0.985;
  }
  return { x, y };
}

export function writeHtml(g: GraphJson, file: string, title: string, nodeLimit = 4000) {
  const deg = new Map<string, number>();
  for (const l of g.links) { deg.set(String(l.source), (deg.get(String(l.source)) ?? 0) + 1); deg.set(String(l.target), (deg.get(String(l.target)) ?? 0) + 1); }
  // colours follow the module (folder) in every view, so a module is the same colour at every level
  const mod = moduleOf(g);
  const modAgg = aggregate(g, "module");
  const modIds = modAgg.nodes.sort((a, b) => b.count - a.count).map((n) => n.id);
  const modIndex = new Map(modIds.map((id, i) => [id, i]));
  const groupOf = (n: GNode) => { const m = mod(n); return m ? modIndex.get(`module:${m}`) ?? -1 : -1; };

  // code level: big graphs keep the most connected nodes (external packages last)
  let nodes = g.nodes;
  let note = "";
  if (nodes.length > nodeLimit) {
    nodes = [...nodes].sort((a, b) => (a.kind === "external" ? 1 : 0) - (b.kind === "external" ? 1 : 0) || (deg.get(b.id) ?? 0) - (deg.get(a.id) ?? 0)).slice(0, nodeLimit);
    note = `code view: the ${nodeLimit} most connected of ${g.nodes.length} nodes (codegraph.viz_node_limit)`;
  }
  const code = level(nodes.map((nd) => ({ id: nd.id, label: String(nd.label), kind: String(nd.kind), group: groupOf(nd), size: deg.get(nd.id) ?? 0,
    where: nd.source_file ? `${nd.repo ? nd.repo + ":" : ""}${nd.source_file}${nd.line ? ":" + nd.line : ""}` : "", module: mod(nd) ?? "" })),
    g.links.map((l) => ({ s: String(l.source), t: String(l.target), rel: String(l.relation), inferred: l.confidence === "INFERRED", w: 1 })));
  const files = aggregate(g, "file");
  const fileNode = new Map(g.nodes.filter((n) => n.kind === "file").map((n) => [`file:${n.repo ? n.repo + ":" : ""}${n.source_file}`, n]));
  const fileLevel = level(files.nodes.map((n) => { const fn = fileNode.get(n.id); return { id: n.id, label: n.label.split("/").pop()!, kind: n.kind, group: fn ? groupOf(fn) : -1, size: n.count, where: n.label, module: fn ? mod(fn) ?? "" : "" }; }),
    files.links.map((l) => ({ s: l.s, t: l.t, rel: top(l.rels), inferred: false, w: l.w })), 6000);
  const multi = new Set(modAgg.nodes.map((n) => n.repo ?? "")).size > 1;
  const modLevel = level(modAgg.nodes.map((n) => ({ id: n.id, label: shortModule(n.label, multi), kind: n.kind, group: modIndex.get(n.id) ?? -1, size: n.count, where: n.label, module: n.label })),
    modAgg.links.map((l) => ({ s: l.s, t: l.t, rel: l.rels.api ? "api" : top(l.rels), inferred: false, w: l.w })), 70000);
  const data = { title, note, p: PALETTE, levels: { modules: modLevel, files: fileLevel, code }, start: "modules",
    legend: modIds.map((id, i) => [i, id.replace(/^module:/, ""), modAgg.nodes.find((n) => n.id === id)!.count]) };
  const json = JSON.stringify(data).replace(/</g, "\\u003c");
  fs.writeFileSync(file, PAGE.replace("__TITLE__", esc(title)).replace("__DATA__", json));
}

/** "vibingo-app:lib/features/auth" -> "app · features/auth": the part's last word and the last two folders. */
const shortModule = (label: string, multi: boolean) => {
  const [repo, p] = label.includes(":") ? [label.slice(0, label.indexOf(":")), label.slice(label.indexOf(":") + 1)] : ["", label];
  const tail = p.split("/").filter((x) => !/^(lib|src|internal|app|pkg|main)$/.test(x)).slice(-2).join("/") || p;
  return multi && repo ? `${repo.split(/[-_]/).pop()} · ${tail}` : tail;
};
const top = (r: Record<string, number>) => Object.entries(r).sort((a, b) => b[1] - a[1])[0]?.[0] ?? "uses";

interface LNode { id: string; label: string; kind: string; group: number; size: number; where: string; module: string }
interface LLink { s: string; t: string; rel: string; inferred: boolean; w: number }
function level(ns: LNode[], ls: LLink[], spread = 900) {
  const index = new Map(ns.map((n, i) => [n.id, i]));
  const links = ls.map((l) => [index.get(l.s), index.get(l.t), l.rel, l.inferred ? 1 : 0, Math.round(l.w)] as const).filter(([a, b]) => a !== undefined && b !== undefined) as [number, number, string, number, number][];
  const { x, y } = layout(ns.length, links.map(([a, b]) => [a, b]), ns.map((n) => n.group), undefined, spread);
  return { n: ns.map((n, i) => [n.label, n.kind, n.group, Math.round(x[i]), Math.round(y[i]), n.where, n.size, n.id, n.module]), l: links };
}
const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]!));

const PAGE = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>__TITLE__</title>
<style>
:root{--bg:#fafafa;--fg:#1d1d1f;--muted:#6e6e73;--panel:#ffffffee;--line:#d2d2d7;--edge:rgba(60,60,67,.18);--hl:#d70015;--on:#1d1d1f;--onfg:#fff}
@media (prefers-color-scheme:dark){:root{--bg:#141416;--fg:#f2f2f7;--muted:#9a9aa0;--panel:#1f1f23ee;--line:#38383d;--edge:rgba(235,235,245,.14);--hl:#ff6961;--on:#f2f2f7;--onfg:#141416}}
*{box-sizing:border-box}html,body{margin:0;height:100%;background:var(--bg);color:var(--fg);font:13px/1.4 -apple-system,system-ui,Segoe UI,Roboto,sans-serif;overflow:hidden}
canvas{display:block;width:100vw;height:100vh;cursor:grab}canvas.drag{cursor:grabbing}
.bar{position:fixed;top:12px;left:12px;right:12px;display:flex;gap:8px;align-items:center;flex-wrap:wrap;pointer-events:none}
.bar>*{pointer-events:auto}.title{font-weight:600;background:var(--panel);padding:6px 10px;border-radius:8px;border:1px solid var(--line)}
input{font:inherit;color:var(--fg);background:var(--panel);border:1px solid var(--line);border-radius:8px;padding:6px 10px;width:min(260px,60vw)}
.chips{display:flex;gap:4px;flex-wrap:wrap}.chip{background:var(--panel);border:1px solid var(--line);border-radius:999px;padding:3px 9px;cursor:pointer;user-select:none}
.chip.off{opacity:.4}.seg{display:flex;border:1px solid var(--line);border-radius:8px;overflow:hidden;background:var(--panel)}
.seg span{padding:5px 11px;cursor:pointer;user-select:none}.seg span.on{background:var(--on);color:var(--onfg)}
.side{position:fixed;right:12px;top:60px;bottom:12px;width:min(360px,calc(100vw - 24px));background:var(--panel);border:1px solid var(--line);border-radius:10px;padding:12px;overflow:auto;display:none}
.side.on{display:block}.side h2{font-size:15px;margin:0 0 4px;word-break:break-word}.muted{color:var(--muted)}.side ul{list-style:none;padding:0;margin:8px 0}
.side li{padding:3px 0;cursor:pointer;border-bottom:1px solid var(--line)}.side li:hover{color:var(--hl)}
button{font:inherit;color:var(--fg);background:transparent;border:1px solid var(--line);border-radius:6px;padding:4px 9px;cursor:pointer;margin-top:8px}
.legend{position:fixed;left:12px;bottom:12px;max-height:40vh;overflow:auto;background:var(--panel);border:1px solid var(--line);border-radius:10px;padding:8px 10px;max-width:min(340px,calc(100vw - 24px))}
.legend div{cursor:pointer;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}.dot{display:inline-block;width:9px;height:9px;border-radius:50%;margin-right:6px}
.tip{position:fixed;pointer-events:none;background:var(--panel);border:1px solid var(--line);border-radius:6px;padding:4px 8px;display:none;max-width:60vw}
.x{float:right;cursor:pointer;color:var(--muted)}.empty{position:fixed;inset:0;display:flex;align-items:center;justify-content:center;text-align:center;padding:24px;color:var(--muted);font-size:15px;pointer-events:none}
</style></head><body>
<canvas id="c"></canvas>
<div class="bar"><span class="title" id="t"></span><span class="seg" id="lv"></span><input id="q" placeholder="Search a module, file, function or class" list="names" autocomplete="off"><datalist id="names"></datalist>
<span class="chips" id="rels"></span><span class="muted" id="note"></span></div>
<div class="legend" id="legend"></div><div class="side" id="side"></div><div class="tip" id="tip"></div>
<script>
const D=__DATA__;
const LV={modules:'Modules',files:'Files',code:'Code'};
let lvl=D.start,N=[],L=[],nb=[];
const cv=document.getElementById('c'),ctx=cv.getContext('2d');let W,H,dpr;
const css=n=>getComputedStyle(document.documentElement).getPropertyValue(n).trim();
const color=g=>g<0?'#8e8e93':D.p[g%D.p.length];
let relsOn={},hidden=new Set(),sel=-1,hover=-1,sc=1,ox=0,oy=0,maxW=1;
function load(level,keep){lvl=level;const d=D.levels[level];
 N=d.n.map(a=>({label:a[0],kind:a[1],g:a[2],x:a[3],y:a[4],file:a[5],deg:a[6],id:a[7],mod:a[8]}));L=d.l;nb=N.map(()=>[]);L.forEach((l,i)=>{nb[l[0]].push(i);nb[l[1]].push(i)});
 maxW=Math.max(1,...L.map(l=>l[4]||1));const rels={};L.forEach(l=>rels[l[2]]=true);relsOn={};Object.keys(rels).forEach(r=>relsOn[r]=!(level==='code'&&r==='contains'));
 sel=-1;hover=-1;if(!keep)hidden=new Set();document.getElementById('side').className='side';
 document.querySelectorAll('#lv span').forEach(s=>s.className=s.dataset.l===level?'on':'');
 const rc=document.getElementById('rels');rc.innerHTML='';Object.keys(rels).sort().forEach(r=>{const c=document.createElement('span');c.className='chip'+(relsOn[r]?'':' off');c.textContent=r;
  c.onclick=()=>{relsOn[r]=!relsOn[r];c.className='chip'+(relsOn[r]?'':' off');draw()};rc.appendChild(c)});
 const dl=document.getElementById('names');dl.innerHTML='';N.slice().sort((a,b)=>b.deg-a.deg).slice(0,3000).forEach(n=>{const o=document.createElement('option');o.value=n.label;dl.appendChild(o)});
 document.getElementById('t').textContent=D.title+' · '+N.length+' '+(level==='modules'?'modules':level==='files'?'files':'nodes')+' · '+L.length+' links';
 document.getElementById('note').textContent=level==='code'?D.note:'';
 const e=document.getElementById('empty');if(e)e.remove();
 if(!N.length){const x=document.createElement('div');x.id='empty';x.className='empty';x.textContent='No code to show yet: '+D.title+' has no source files in a language the graph reads (only docs, config or data so far). The graph fills in once code is added.';document.body.appendChild(x)}
 fit();draw()}
function fit(){const v=N.filter((n,i)=>vis(i));let a=1e9,b=1e9,c=-1e9,d=-1e9;v.forEach(n=>{a=Math.min(a,n.x);b=Math.min(b,n.y);c=Math.max(c,n.x);d=Math.max(d,n.y)});
 if(!v.length){a=b=0;c=d=1}sc=Math.min((W-(innerWidth>900?380:40))/(c-a+120),(H-140)/(d-b+80),lvl==='modules'?4:3);ox=W/2-(a+c)/2*sc;oy=H/2-(b+d)/2*sc+20}
function size(){dpr=devicePixelRatio||1;W=innerWidth;H=innerHeight;cv.width=W*dpr;cv.height=H*dpr;ctx.setTransform(dpr,0,0,dpr,0,0)}
const rad=n=>lvl==='code'?Math.max(2,Math.min(14,2+Math.sqrt(n.deg)*1.3)):Math.max(4,Math.min(lvl==='modules'?34:16,3+Math.sqrt(n.deg)*(lvl==='modules'?1.4:1.1)));
const vis=i=>!hidden.has(N[i].g);
function draw(){ctx.clearRect(0,0,W,H);ctx.fillStyle=css('--bg');ctx.fillRect(0,0,W,H);
 const near=new Set();if(sel>=0){near.add(sel);nb[sel].forEach(k=>{near.add(L[k][0]);near.add(L[k][1])})}
 for(const l of L){if(!relsOn[l[2]]||!vis(l[0])||!vis(l[1]))continue;const a=N[l[0]],b=N[l[1]];
  const on=sel>=0&&(l[0]===sel||l[1]===sel);ctx.globalAlpha=sel>=0&&!on?.06:1;
  ctx.lineWidth=lvl==='code'?1:Math.max(.7,Math.min(7,(l[4]||1)/maxW*7))+(l[2]==='api'?1:0);ctx.strokeStyle=on||l[2]==='api'?css('--hl'):css('--edge');ctx.setLineDash(l[3]?[3,3]:[]);
  const x1=a.x*sc+ox,y1=a.y*sc+oy,x2=b.x*sc+ox,y2=b.y*sc+oy;ctx.beginPath();ctx.moveTo(x1,y1);ctx.lineTo(x2,y2);ctx.stroke();
  if(lvl!=='code'||on){const ang=Math.atan2(y2-y1,x2-x1),r=rad(b)+3,hx=x2-Math.cos(ang)*r,hy=y2-Math.sin(ang)*r;ctx.setLineDash([]);ctx.fillStyle=ctx.strokeStyle;ctx.beginPath();
   ctx.moveTo(hx,hy);ctx.lineTo(hx-Math.cos(ang-.4)*8,hy-Math.sin(ang-.4)*8);ctx.lineTo(hx-Math.cos(ang+.4)*8,hy-Math.sin(ang+.4)*8);ctx.fill()}}
 ctx.setLineDash([]);ctx.globalAlpha=1;
 N.forEach((n,i)=>{if(!vis(i))return;const dim=sel>=0&&!near.has(i);ctx.globalAlpha=dim?.15:1;ctx.fillStyle=n.kind==='external'?'#8e8e93':n.kind==='api'?css('--hl'):color(n.g);
  ctx.beginPath();const r=rad(n)*(lvl==='code'?Math.max(.6,Math.min(1.6,sc)):1);
  if(n.kind==='file'||n.kind==='module'){ctx.roundRect?ctx.roundRect(n.x*sc+ox-r,n.y*sc+oy-r,2*r,2*r,4):ctx.rect(n.x*sc+ox-r,n.y*sc+oy-r,2*r,2*r)}else ctx.arc(n.x*sc+ox,n.y*sc+oy,r,0,7);ctx.fill();
  if(i===sel||i===hover){ctx.strokeStyle=css('--hl');ctx.lineWidth=2;ctx.stroke()}});
 ctx.globalAlpha=1;ctx.fillStyle=css('--fg');ctx.font=(lvl==='modules'?'12px':'11px')+' system-ui';
 N.forEach((n,i)=>{if(!vis(i))return;const show=lvl==='modules'||i===sel||i===hover||(sel>=0&&near.has(i))||(sel<0&&(n.deg*sc>(lvl==='files'?10:18)||sc>2.2));
  if(show){ctx.globalAlpha=sel>=0&&!near.has(i)?.25:1;ctx.fillText(n.label,n.x*sc+ox+rad(n)+4,n.y*sc+oy+4)}});ctx.globalAlpha=1}
function at(px,py){let best=-1,bd=1e9;N.forEach((n,i)=>{if(!vis(i))return;const dx=n.x*sc+ox-px,dy=n.y*sc+oy-py,d=dx*dx+dy*dy,r=rad(n)+5;if(d<r*r&&d<bd){bd=d;best=i}});return best}
function pick(i,center){sel=i;const s=document.getElementById('side');if(i<0){s.className='side';draw();return}
 const n=N[i];const items=nb[i].map(k=>{const l=L[k],o=l[0]===i?l[1]:l[0];return{o,w:l[4]||1,txt:(l[0]===i?'→ ':'← ')+l[2]+(lvl!=='code'&&l[4]>1?' ×'+l[4]:'')+' '+N[o].label+(l[3]?' (inferred)':'')}})
  .sort((a,b)=>b.w-a.w||N[b.o].deg-N[a.o].deg);
 s.innerHTML='<span class="x" id="x">✕</span><h2></h2><div class="muted" id="m"></div><div id="b"></div><ul id="u"></ul>';
 s.querySelector('h2').textContent=n.label;s.querySelector('#m').textContent=n.kind+(n.file?' · '+n.file:'')+' · '+(lvl==='code'?n.deg+' links':n.deg+(lvl==='modules'?' nodes':' nodes inside'));
 const bx=s.querySelector('#b');
 if(lvl!=='code'&&n.g>=0){const b=document.createElement('button');b.textContent='Show this '+(lvl==='modules'?'module':'file\\'s module')+"'s code";
  b.onclick=()=>{const g=n.g;load('code');hidden=new Set(D.legend.map(x=>x[0]).filter(x=>x!==g));syncLegend();fit();draw()};bx.appendChild(b)}
 const u=s.querySelector('#u');items.slice(0,300).forEach(it=>{const li=document.createElement('li');li.textContent=it.txt;li.onclick=()=>pick(it.o,true);u.appendChild(li)});
 s.querySelector('#x').onclick=()=>pick(-1);s.className='side on';
 if(center){ox=W/2-n.x*sc;oy=H/2-n.y*sc}draw()}
let drag=null;cv.onmousedown=e=>{drag={x:e.clientX,y:e.clientY,ox,oy,moved:false};cv.classList.add('drag')};
onmouseup=e=>{if(drag&&!drag.moved&&e.target===cv)pick(at(e.clientX,e.clientY));drag=null;cv.classList.remove('drag')};
onmousemove=e=>{if(drag){const dx=e.clientX-drag.x,dy=e.clientY-drag.y;if(Math.abs(dx)+Math.abs(dy)>3)drag.moved=true;ox=drag.ox+dx;oy=drag.oy+dy;draw();return}
 if(e.target!==cv)return;const h=at(e.clientX,e.clientY),tip=document.getElementById('tip');if(h!==hover){hover=h;draw()}
 if(h>=0){tip.style.display='block';tip.style.left=(e.clientX+12)+'px';tip.style.top=(e.clientY+12)+'px';tip.textContent=N[h].label+' · '+N[h].kind+(N[h].file?' · '+N[h].file:'')}else tip.style.display='none'};
cv.onwheel=e=>{e.preventDefault();const f=Math.exp(-e.deltaY*.0015);ox=e.clientX-(e.clientX-ox)*f;oy=e.clientY-(e.clientY-oy)*f;sc*=f;draw()};
let touch=null;cv.ontouchstart=e=>{if(e.touches.length===1)touch={x:e.touches[0].clientX,y:e.touches[0].clientY,ox,oy,moved:false};else if(e.touches.length===2){const[a,b]=e.touches;touch={d:Math.hypot(a.clientX-b.clientX,a.clientY-b.clientY),sc,ox,oy,cx:(a.clientX+b.clientX)/2,cy:(a.clientY+b.clientY)/2}}};
cv.ontouchmove=e=>{e.preventDefault();if(!touch)return;if(e.touches.length===1&&touch.x!==undefined){ox=touch.ox+e.touches[0].clientX-touch.x;oy=touch.oy+e.touches[0].clientY-touch.y;touch.moved=true}
 else if(e.touches.length===2&&touch.d){const[a,b]=e.touches;const f=Math.hypot(a.clientX-b.clientX,a.clientY-b.clientY)/touch.d;sc=touch.sc*f;ox=touch.cx-(touch.cx-touch.ox)*f;oy=touch.cy-(touch.cy-touch.oy)*f}draw()};
cv.ontouchend=e=>{if(touch&&touch.x!==undefined&&!touch.moved)pick(at(touch.x,touch.y));touch=null};
document.getElementById('q').onchange=e=>{const v=e.target.value.trim().toLowerCase();if(!v)return;let i=N.findIndex(n=>n.label.toLowerCase()===v);
 if(i<0)i=N.findIndex(n=>n.label.toLowerCase().includes(v)||n.file.toLowerCase().includes(v));if(i>=0){if(lvl==='code')sc=Math.max(sc,1.5);pick(i,true)}};
const lv=document.getElementById('lv');Object.keys(LV).forEach(k=>{const s=document.createElement('span');s.dataset.l=k;s.textContent=LV[k];s.onclick=()=>load(k);lv.appendChild(s)});
const lg=document.getElementById('legend');
function syncLegend(){[...lg.children].forEach(d=>d.style.opacity=hidden.has(+d.dataset.g)?.4:1)}
D.legend.forEach(([g,name,count])=>{const d=document.createElement('div');d.dataset.g=g;d.innerHTML='<span class="dot"></span>';d.firstChild.style.background=color(g);
 d.appendChild(document.createTextNode(name+' ('+count+')'));d.title='click: hide or show · double-click: only this one';d.onclick=()=>{hidden.has(g)?hidden.delete(g):hidden.add(g);syncLegend();draw()};
 d.ondblclick=()=>{hidden=new Set(D.legend.map(x=>x[0]).filter(x=>x!==g));syncLegend();fit();draw()};lg.appendChild(d)});
onresize=()=>{size();draw()};size();load(D.start);
</script></body></html>`;
