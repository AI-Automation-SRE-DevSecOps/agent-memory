import type { Facts } from "./extract.js";

/**
 * Formats with no tree-sitter grammar in the shipped set, read with patterns instead. Less exact than a parser, but they carry
 * the structure people ask about in infra and data code: Terraform, Kubernetes manifests, docker-compose, Dockerfile, SQL,
 * Protobuf, GraphQL, Makefile, Jenkinsfile/Groovy, PowerShell, R, Perl.
 * Same output as the parsers: definitions, uses (relation "uses" or "calls"), imports, all with line numbers.
 */
export interface TextLang { id: string; match: (file: string) => boolean; extract: (src: string, file: string) => Facts | null }

const lineIndex = (text: string) => {
  const starts = [0];
  for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === 10) starts.push(i + 1);
  return (i: number) => { let lo = 0, hi = starts.length - 1; while (lo < hi) { const m = (lo + hi + 1) >> 1; if (starts[m] <= i) lo = m; else hi = m - 1; } return lo + 1; };
};
const facts = (lang: string): Facts => ({ lang, defs: [], calls: [], imports: [], heritage: [] });
/** The definition a line belongs to: the last one starting at or before it (blocks without an end marker). */
const owner = (f: Facts, line: number) => { let o = -1; f.defs.forEach((d, i) => { if (d.line <= line && (o < 0 || d.line >= f.defs[o].line)) o = i; }); return o; };
const use = (f: Facts, name: string, line: number, from = owner(f, line), rel: "uses" | "calls" = "uses") => { if (name) f.calls.push({ name, line, from, rel } as any); };
const blank = (src: string, re: RegExp) => src.replace(re, (m) => m.replace(/[^\n]/g, " ")); // keep line numbers

/** { ... } block end for a block opening at `start` (index of the "{"). */
function blockEnd(src: string, start: number): number {
  let depth = 0;
  for (let i = start; i < src.length; i++) { const c = src[i]; if (c === "{") depth++; else if (c === "}") { depth--; if (!depth) return i; } else if (c === '"') { const j = src.indexOf('"', i + 1); if (j > 0 && !src.slice(i, j).includes("\n")) i = j; } }
  return src.length;
}

// ---------- Terraform / HCL ----------
const terraform: TextLang = {
  id: "terraform",
  match: (f) => /\.(tf|tfvars|hcl)$/.test(f) && !/\.terraform\//.test(f),
  extract(raw) {
    const src = blank(raw, /#[^\n]*|\/\/[^\n]*|\/\*[\s\S]*?\*\//g);
    const L = lineIndex(src), f = facts("terraform");
    const blocks: { def: number; from: number; to: number }[] = [];
    for (const m of src.matchAll(/^(resource|data|module|variable|output|provider)\s+"([^"]+)"(?:\s+"([^"]+)")?\s*\{/gm)) {
      const [, kind, a, b] = m;
      const name = kind === "resource" ? `${a}.${b}` : kind === "data" ? `data.${a}.${b}` : kind === "module" ? `module.${a}` : kind === "variable" ? `var.${a}` : kind === "output" ? `output.${a}` : `provider.${a}`;
      f.defs.push({ name, kind, line: L(m.index!), parent: -1 });
      const open = m.index! + m[0].length - 1;
      blocks.push({ def: f.defs.length - 1, from: open, to: blockEnd(src, open) });
      if (kind === "module") { const s = /\bsource\s*=\s*"([^"]+)"/.exec(src.slice(open, blockEnd(src, open)))?.[1]; if (s) f.imports.push({ spec: s, line: L(m.index!) }); }
    }
    for (const m of src.matchAll(/^locals\s*\{/gm)) {
      const open = m.index! + m[0].length - 1, end = blockEnd(src, open);
      for (const k of src.slice(open, end).matchAll(/^\s{1,4}([A-Za-z_][\w-]*)\s*=/gm)) {
        f.defs.push({ name: `local.${k[1]}`, kind: "local", line: L(open + k.index!), parent: -1 });
        blocks.push({ def: f.defs.length - 1, from: open + k.index!, to: open + k.index! + k[0].length + 200 });
      }
    }
    for (const m of src.matchAll(/\b(?:(var|local|module|output)\.([\w-]+)|data\.([\w-]+)\.([\w-]+)|([a-z][a-z0-9]*_[\w-]+)\.([\w-]+))/g)) {
      if (m[5] && /^(each|count|path|self|terraform)$/.test(m[5])) continue;
      const name = m[1] ? `${m[1]}.${m[2]}` : m[3] ? `data.${m[3]}.${m[4]}` : `${m[5]}.${m[6]}`;
      const b = blocks.filter((x) => m.index! > x.from && m.index! < x.to).pop();
      if (b && f.defs[b.def].name === name) continue;
      use(f, name, L(m.index!), b?.def ?? -1);
    }
    return f;
  },
};

// ---------- Kubernetes manifests ----------
const k8s: TextLang = {
  id: "kubernetes",
  match: (f) => /\.ya?ml$/.test(f) && !/(^|\/)(docker-)?compose[\w.-]*\.ya?ml$/.test(f),
  extract(raw) {
    if (!/^apiVersion:/m.test(raw) || !/^kind:/m.test(raw)) return null;
    const f = facts("kubernetes");
    const L = lineIndex(raw);
    let offset = 0;
    const workloads: { def: number; labels: string[] }[] = [];
    const services: { def: number; selector: string[] }[] = [];
    for (const doc of raw.split(/^---[^\n]*$/m)) {
      const at = offset; offset += doc.length + 3;
      const kind = /^kind:\s*([\w]+)/m.exec(doc)?.[1];
      const name = /^metadata:\s*\n(?:[ \t]+[^\n]*\n)*?[ \t]+name:\s*["']?([^\s"'#]+)/m.exec(doc)?.[1];
      if (!kind || !name || name.includes("{{")) continue;
      f.defs.push({ name: `${kind}/${name}`, kind: "k8s", line: L(at + doc.indexOf("kind:")), parent: -1 });
      const me = f.defs.length - 1;
      const ref = (re: RegExp, k: string) => { for (const m of doc.matchAll(re)) if (!m[1].includes("{{")) use(f, `${k}/${m[1]}`, L(at + m.index!), me); };
      ref(/(?:configMapRef|configMapKeyRef|configMap):\s*\n\s+(?:[\w]+:[^\n]*\n\s+)*?name:\s*["']?([\w.-]+)/g, "ConfigMap");
      ref(/(?:secretRef|secretKeyRef):\s*\n\s+(?:[\w]+:[^\n]*\n\s+)*?name:\s*["']?([\w.-]+)/g, "Secret");
      ref(/secretName:\s*["']?([\w.-]+)/g, "Secret");
      ref(/claimName:\s*["']?([\w.-]+)/g, "PersistentVolumeClaim");
      ref(/serviceAccountName:\s*["']?([\w.-]+)/g, "ServiceAccount");
      ref(/serviceName:\s*["']?([\w.-]+)/g, "Service");
      ref(/service:\s*\n\s+name:\s*["']?([\w.-]+)/g, "Service");
      const target = /scaleTargetRef:\s*\n(?:\s+[^\n]*\n)*?\s+kind:\s*(\w+)\s*\n(?:\s+[^\n]*\n)*?\s+name:\s*([\w.-]+)/.exec(doc) ?? /scaleTargetRef:\s*\n(?:\s+[^\n]*\n)*?\s+name:\s*([\w.-]+)\s*\n(?:\s+[^\n]*\n)*?\s+kind:\s*(\w+)/.exec(doc);
      if (target) use(f, /^[A-Z]/.test(target[1]) ? `${target[1]}/${target[2]}` : `${target[2]}/${target[1]}`, L(at + target.index!), me);
      for (const m of doc.matchAll(/image:\s*["']?([^\s"'#]+)/g)) if (!m[1].includes("{{")) f.imports.push({ spec: `image:${m[1].split(/[:@]/)[0]}`, line: L(at + m.index!) });
      const labels = [...doc.matchAll(/^\s+((?:app|app\.kubernetes\.io\/name|component|k8s-app)):\s*["']?([\w.-]+)/gm)].map((m) => `${m[1]}=${m[2]}`);
      if (/^(Deployment|StatefulSet|DaemonSet|Job|CronJob|ReplicaSet|Pod)$/.test(kind)) workloads.push({ def: me, labels });
      if (kind === "Service") {
        const sel = /selector:\s*\n((?:\s{2,}[^\n]+\n?)+)/.exec(doc)?.[1] ?? "";
        services.push({ def: me, selector: [...sel.matchAll(/^\s+([\w./-]+):\s*["']?([\w.-]+)/gm)].map((m) => `${m[1]}=${m[2]}`) });
      }
    }
    // a Service selects the workloads whose labels match its selector: matched across the project's files when linking
    if (workloads.length || services.length) f.k8s = { workloads, services };
    return f;
  },
};

// ---------- docker-compose ----------
const compose: TextLang = {
  id: "compose",
  match: (f) => /(^|\/)(docker-)?compose[\w.-]*\.ya?ml$/.test(f),
  extract(raw) {
    const f = facts("compose"), L = lineIndex(raw);
    const svc = /^services:\s*\n/m.exec(raw);
    if (!svc) return null;
    const body = raw.slice(svc.index + svc[0].length);
    const base = svc.index + svc[0].length;
    const items = [...body.matchAll(/^ {2}([\w.-]+):\s*(?:\n|$)/gm)];
    items.forEach((m, i) => {
      f.defs.push({ name: `service/${m[1]}`, kind: "service", line: L(base + m.index!), parent: -1 });
      const rest = body.slice(m.index! + m[0].length);
      const top = rest.search(/^\S/m); // the next top-level key (volumes:, networks:) ends the services
      const next = items[i + 1] ? items[i + 1].index! - m.index! - m[0].length : rest.length;
      const block = rest.slice(0, Math.min(next, top < 0 ? rest.length : top));
      const me = f.defs.length - 1;
      const deps = /depends_on:\s*((?:\n\s{6,}[^\n]+)+|\[[^\]]*\])/.exec(block)?.[1] ?? "";
      for (const d of deps.matchAll(/-?\s*["']?([\w.-]+)["']?\s*:?/g)) if (d[1] && !/^(condition|service_started|service_healthy|service_completed_successfully|required|restart)$/.test(d[1])) use(f, `service/${d[1]}`, L(base + m.index!), me);
      for (const d of block.matchAll(/links:\s*\n((?:\s+-[^\n]+\n?)+)/g)) for (const x of d[1].matchAll(/-\s*["']?([\w.-]+)/g)) use(f, `service/${x[1]}`, L(base + m.index!), me);
      const img = /image:\s*["']?([^\s"'#]+)/.exec(block)?.[1];
      if (img) f.imports.push({ spec: `image:${img.split(/[:@]/)[0]}`, line: L(base + m.index!) });
    });
    return f;
  },
};

// ---------- Dockerfile ----------
const dockerfile: TextLang = {
  id: "dockerfile",
  match: (f) => /(^|\/)(Dockerfile|Containerfile)([.-][\w.-]+)?$|\.dockerfile$/i.test(f),
  extract(raw) {
    const f = facts("dockerfile"), L = lineIndex(raw);
    const stages: string[] = [];
    for (const m of raw.matchAll(/^FROM\s+(?:--platform=\S+\s+)?(\S+)(?:\s+AS\s+(\S+))?/gim)) {
      const name = m[2] ?? `stage${stages.length}`;
      if (stages.includes(m[1])) use(f, `stage/${m[1]}`, L(m.index!), f.defs.length); else f.imports.push({ spec: `image:${m[1].split(/[:@]/)[0]}`, line: L(m.index!) });
      stages.push(name);
      f.defs.push({ name: `stage/${name}`, kind: "stage", line: L(m.index!), parent: -1 });
    }
    for (const m of raw.matchAll(/--from=(\S+)/g)) use(f, `stage/${m[1]}`, L(m.index!));
    return f;
  },
};

// ---------- SQL ----------
const sql: TextLang = {
  id: "sql",
  match: (f) => /\.(sql|ddl|psql|pgsql)$/i.test(f),
  extract(raw) {
    const src = blank(raw, /--[^\n]*|\/\*[\s\S]*?\*\//g);
    const f = facts("sql"), L = lineIndex(src);
    const nm = (s: string) => s.replace(/["`\[\]]/g, "").split(".").pop()!.toLowerCase();
    for (const m of src.matchAll(/\bCREATE\s+(?:OR\s+REPLACE\s+)?(?:TEMP(?:ORARY)?\s+|MATERIALIZED\s+|UNLOGGED\s+)?(TABLE|VIEW|FUNCTION|PROCEDURE|TRIGGER|TYPE|SEQUENCE)\s+(?:IF\s+NOT\s+EXISTS\s+)?([\w."`\[\]]+)/gi)) {
      f.defs.push({ name: nm(m[2]), kind: m[1].toLowerCase(), line: L(m.index!), parent: -1 });
    }
    for (const m of src.matchAll(/\b(?:REFERENCES|FROM|JOIN|INTO|UPDATE|ON)\s+([\w."`\[\]]+)/gi)) {
      const n = nm(m[1]);
      if (/^(select|lateral|unnest|only|conflict|delete|update|insert|table)$/i.test(n)) continue;
      const o = owner(f, L(m.index!));
      if (o >= 0 && f.defs[o].name === n) continue;
      use(f, n, L(m.index!), o);
    }
    return f;
  },
};

// ---------- Protobuf ----------
const SCALARS = new Set("double float int32 int64 uint32 uint64 sint32 sint64 fixed32 fixed64 sfixed32 sfixed64 bool string bytes map optional repeated stream".split(" "));
const proto: TextLang = {
  id: "protobuf",
  match: (f) => /\.proto$/.test(f),
  extract(raw) {
    const src = blank(raw, /\/\/[^\n]*|\/\*[\s\S]*?\*\//g);
    const f = facts("protobuf"), L = lineIndex(src);
    f.pkg = /^\s*package\s+([\w.]+)/m.exec(src)?.[1];
    for (const m of src.matchAll(/^\s*import\s+(?:public\s+|weak\s+)?"([^"]+)"/gm)) f.imports.push({ spec: m[1], line: L(m.index!) });
    for (const m of src.matchAll(/\b(message|enum|service)\s+(\w+)\s*\{/g)) f.defs.push({ name: m[2], kind: m[1] === "service" ? "interface" : m[1] === "enum" ? "enum" : "struct", line: L(m.index!), parent: -1 });
    for (const m of src.matchAll(/\brpc\s+(\w+)\s*\(\s*(?:stream\s+)?([\w.]+)\s*\)\s*returns\s*\(\s*(?:stream\s+)?([\w.]+)\s*\)/g)) {
      const svc = owner(f, L(m.index!));
      f.defs.push({ name: m[1], kind: "method", line: L(m.index!), parent: svc });
      const me = f.defs.length - 1;
      use(f, m[2].split(".").pop()!, L(m.index!), me); use(f, m[3].split(".").pop()!, L(m.index!), me);
    }
    for (const m of src.matchAll(/(?:^|[{;])\s*(?:repeated\s+|optional\s+)?(?:map<\s*\w+\s*,\s*([\w.]+)\s*>|([A-Z][\w.]*))\s+\w+\s*=\s*\d+/gm)) {
      const t = (m[1] ?? m[2]).split(".").pop()!;
      if (!SCALARS.has(t)) use(f, t, L(m.index!));
    }
    return f;
  },
};

// ---------- GraphQL schema ----------
const graphql: TextLang = {
  id: "graphql",
  match: (f) => /\.(graphqls?|gql)$/.test(f),
  extract(raw) {
    const src = blank(raw, /#[^\n]*/g);
    const f = facts("graphql"), L = lineIndex(src);
    for (const m of src.matchAll(/^\s*(?:extend\s+)?(type|interface|input|enum|union|scalar)\s+(\w+)(?:\s+implements\s+([\w&\s,]+?))?\s*(?=[{=@\n]|$)/gm)) {
      f.defs.push({ name: m[2], kind: m[1] === "interface" ? "interface" : m[1] === "enum" ? "enum" : "class", line: L(m.index!), parent: -1 });
      if (m[3]) f.heritage.push({ def: f.defs.length - 1, names: m[3].split(/[&,\s]+/).filter(Boolean) });
    }
    for (const m of src.matchAll(/^\s*union\s+\w+\s*=\s*([\w|\s]+)/gm)) for (const t of m[1].split("|")) use(f, t.trim(), L(m.index!));
    for (const m of src.matchAll(/^\s+(\w+)\s*(?:\([^)]*\))?\s*:\s*\[?\s*([A-Z]\w*)/gm)) if (!/^(String|Int|Float|Boolean|ID)$/.test(m[2])) use(f, m[2], L(m.index!));
    return f;
  },
};

// ---------- Makefile ----------
const makefile: TextLang = {
  id: "makefile",
  match: (f) => /(^|\/)(GNUmakefile|[Mm]akefile)$|\.mk$/.test(f),
  extract(raw) {
    const src = blank(raw, /#[^\n]*/g);
    const f = facts("makefile"), L = lineIndex(src);
    const pre: { def: number; deps: string; line: number }[] = [];
    for (const m of src.matchAll(/^([\w./%-]+(?:[ \t]+[\w./%-]+)*)[ \t]*:(?![=:])[ \t]*([^\n;]*)/gm)) {
      for (const t of m[1].split(/\s+/)) {
        if (t.startsWith(".")) continue;
        f.defs.push({ name: t, kind: "target", line: L(m.index!), parent: -1 });
        pre.push({ def: f.defs.length - 1, deps: m[2], line: L(m.index!) });
      }
    }
    for (const p of pre) for (const d of p.deps.split(/\s+/).filter((x) => x && !x.includes("$") && x !== "|")) use(f, d, p.line, p.def);
    for (const m of src.matchAll(/\$\(MAKE\)\s+(?:-\S+\s+)*([\w./-]+)|\bmake\s+(?:-\S+\s+)*([\w./-]+)/g)) use(f, m[1] ?? m[2], L(m.index!));
    for (const m of src.matchAll(/^-?include\s+([^\n]+)/gm)) for (const x of m[1].split(/\s+/).filter((y) => y && !y.includes("$"))) f.imports.push({ spec: x, line: L(m.index!) });
    return f;
  },
};

// ---------- Groovy / Jenkinsfile, PowerShell, R, Perl: definitions + calls by name ----------
const KEYWORDS = new Set("if for while switch return function def sub catch foreach elsif unless elseif else try new print println echo local my our and or not in is do".split(" "));
function scripted(id: string, re: { defs: [RegExp, string][]; imports: RegExp[]; call: RegExp; pkg?: RegExp; comment: RegExp }): Omit<TextLang, "match"> {
  return {
    id,
    extract(raw) {
      const src = blank(raw, re.comment);
      const f = facts(id), L = lineIndex(src);
      if (re.pkg) f.pkg = re.pkg.exec(src)?.[1];
      const defs: { i: number; name: string; kind: string }[] = [];
      for (const [r, kind] of re.defs) for (const m of src.matchAll(r)) defs.push({ i: m.index!, name: m[1], kind });
      defs.sort((a, b) => a.i - b.i).forEach((d) => f.defs.push({ name: d.name, kind: d.kind, line: L(d.i), parent: -1 }));
      for (const r of re.imports) for (const m of src.matchAll(r)) f.imports.push({ spec: m[1], line: L(m.index!) });
      for (const m of src.matchAll(re.call)) {
        const n = m[1];
        if (KEYWORDS.has(n.toLowerCase())) continue;
        const line = L(m.index!);
        const o = owner(f, line);
        if (o >= 0 && f.defs[o].name === n && f.defs[o].line === line) continue; // the definition itself
        use(f, n, line, o, "calls");
      }
      return f;
    },
  };
}
const groovy: TextLang = { match: (f) => /(^|\/)Jenkinsfile([.-][\w.-]+)?$|\.(groovy|gvy|jenkinsfile)$/i.test(f),
  ...scripted("groovy", { defs: [[/^\s*(?:def|void|static\s+\w+|public\s+\w+|private\s+\w+)\s+(\w+)\s*\(/gm, "function"], [/\bclass\s+(\w+)/g, "class"], [/\bstage\s*\(\s*['"]([^'"]+)['"]/g, "stage"]],
    imports: [/^\s*import\s+(?:static\s+)?([\w.]+)/gm, /@Library\s*\(\s*['"]([^'"@]+)/g], call: /\b([A-Za-z_]\w*)\s*\(/g, comment: /\/\/[^\n]*|\/\*[\s\S]*?\*\//g }) };
const powershell: TextLang = { match: (f) => /\.(ps1|psm1)$/i.test(f),
  ...scripted("powershell", { defs: [[/^\s*function\s+([\w-]+)/gim, "function"], [/^\s*class\s+(\w+)/gim, "class"]],
    imports: [/^\s*\.\s+["']?([^\s"']+\.ps1)/gm, /\bImport-Module\s+["']?([\w./\\-]+)/gi], call: /(?:^|[\s(|;{=])([A-Z][a-z]+-[A-Z][\w]+)\b/gm, comment: /#[^\n]*|<#[\s\S]*?#>/g }) };
const rlang: TextLang = { match: (f) => /\.R$/i.test(f) && !/\.Rproj$/.test(f),
  ...scripted("r", { defs: [[/^\s*([\w.]+)\s*(?:<-|=)\s*function\s*\(/gm, "function"]],
    imports: [/\bsource\s*\(\s*["']([^"']+)["']/g, /\b(?:library|require)\s*\(\s*["']?([\w.]+)/g], call: /\b([A-Za-z_.][\w.]*)\s*\(/g, comment: /#[^\n]*/g }) };
const perl: TextLang = { match: (f) => /\.(pl|pm|t)$/.test(f),
  ...scripted("perl", { defs: [[/^\s*sub\s+(\w+)/gm, "function"]],
    imports: [/^\s*(?:use|require)\s+([\w:]+)/gm], call: /(?:\b|->|::)([A-Za-z_]\w*)\s*\(/g, pkg: /^\s*package\s+([\w:]+)\s*;/m, comment: /^\s*#[^\n]*|^=\w+[\s\S]*?^=cut/gm }) };

/** Shell, read with patterns: used when the bash grammar can't parse a script (some heredocs crash it). */
export const shellFallback: Omit<TextLang, "match"> = {
  id: "bash",
  extract(raw) {
    const src = blank(raw, /(^|\s)#[^\n]*/g);
    const f = facts("bash"), L = lineIndex(src);
    for (const m of src.matchAll(/^\s*(?:function\s+([\w.:-]+)\s*(?:\(\s*\))?|([\w.:-]+)\s*\(\s*\))\s*\{?/gm)) f.defs.push({ name: m[1] ?? m[2], kind: "function", line: L(m.index!), parent: -1 });
    for (const m of src.matchAll(/^\s*(?:source|\.)\s+["']?([^\s"';]+)/gm)) f.imports.push({ spec: m[1], line: L(m.index!) });
    const names = new Set(f.defs.map((d) => d.name));
    for (const m of src.matchAll(/(?:^|[;&|({`]|\$\(|then|do|else)\s*([\w.:-]+)/gm)) {
      if (!names.has(m[1])) continue;
      const line = L(m.index!);
      const o = owner(f, line);
      if (o >= 0 && f.defs[o].line === line && f.defs[o].name === m[1]) continue;
      use(f, m[1], line, o, "calls");
    }
    return f;
  },
};

export const TEXT_LANGS: TextLang[] = [terraform, compose, k8s, dockerfile, sql, proto, graphql, makefile, groovy, powershell, rlang, perl];
export const textLangOf = (file: string) => TEXT_LANGS.find((l) => l.match(file.replace(/\\/g, "/"))) ?? null;
export const isTextLang = (id: string) => TEXT_LANGS.some((l) => l.id === id);
