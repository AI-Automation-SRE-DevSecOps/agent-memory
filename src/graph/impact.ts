import path from "node:path";
import { execFileSync } from "node:child_process";
import { engine } from "./engine.js";
import { buildContainer, buildProject, resolve } from "./index.js";
import { degrees, loadGraph, type GLink, type GNode, type GraphJson } from "./digest.js";
import { moduleOf } from "./native/levels.js";

/**
 * PR impact: which code a change touches, and everything that depends on it.
 *   changed lines (git diff against the base, uncommitted work included; or a GitHub PR via `gh`)
 *   -> the function / class around each changed line
 *   -> reverse walk over calls, imports, inheritance (and API links into other parts of a system)
 *   -> grouped by module, with the hubs touched and the tests to run.
 */
export interface Hunk { file: string; lines: number[]; status: "modified" | "added" | "deleted" }

const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", maxBuffer: 256 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] });
const tryGit = (cwd: string, ...args: string[]) => { try { return git(cwd, ...args).trim(); } catch { return null; } };

/** The branch to compare with: the remote's default branch, else main / master / develop. */
export function defaultBase(root: string): string | null {
  const head = tryGit(root, "symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD");
  if (head) return head;
  for (const b of ["origin/main", "origin/master", "main", "master", "origin/develop", "develop"]) if (tryGit(root, "rev-parse", "--verify", "--quiet", b)) return b;
  return null;
}

/** Unified diff (-U0) -> changed line numbers per file, on the new side. */
export function parseDiff(diff: string): Hunk[] {
  const out = new Map<string, Hunk>();
  let cur: Hunk | null = null;
  let oldPath = "";
  for (const line of diff.split("\n")) {
    if (line.startsWith("--- ")) { oldPath = line.slice(4).replace(/^a\//, ""); continue; }
    if (line.startsWith("+++ ")) {
      const p = line.slice(4).replace(/^b\//, "");
      const file = p === "/dev/null" ? oldPath : p;
      cur = out.get(file) ?? { file, lines: [], status: p === "/dev/null" ? "deleted" : oldPath === "/dev/null" ? "added" : "modified" };
      out.set(file, cur);
      continue;
    }
    const h = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (h && cur) {
      const start = Number(h[1]), n = h[2] === undefined ? 1 : Number(h[2]);
      if (n === 0) cur.lines.push(Math.max(1, start)); // only removed lines: the code around them changed
      for (let i = 0; i < n; i++) cur.lines.push(start + i);
    }
  }
  return [...out.values()];
}

export function changedLines(root: string, o: { base?: string; pr?: number }): { label: string; hunks: Hunk[] } {
  if (o.pr) {
    let diff: string;
    try { diff = execFileSync("gh", ["pr", "diff", String(o.pr), "--patch"], { cwd: root, encoding: "utf8", maxBuffer: 256 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] }); }
    catch (e) { throw new Error(`cannot read PR #${o.pr} with the GitHub CLI (gh): ${(e as any).stderr?.toString().trim() || (e as Error).message}. Or compare a branch: mem graph pr <base>`); }
    // gh gives full-context patches: turn them into changed lines by walking the hunks
    return { label: `PR #${o.pr}`, hunks: patchToHunks(diff) };
  }
  const base = o.base ?? defaultBase(root);
  if (!base) throw new Error("no base branch found (origin/HEAD, main, master, develop): name one, e.g. mem graph pr main");
  const mb = tryGit(root, "merge-base", base, "HEAD");
  if (!mb) throw new Error(`cannot compare with ${base} (no common commit)`);
  // working tree vs the merge base: committed and uncommitted changes of this branch
  const diff = git(root, "diff", "-U0", "--no-color", "--no-ext-diff", mb);
  const untracked = (tryGit(root, "ls-files", "--others", "--exclude-standard") ?? "").split("\n").filter(Boolean)
    .map((f) => ({ file: f, lines: [1], status: "added" as const }));
  return { label: `${base}...working tree`, hunks: [...parseDiff(diff), ...untracked] };
}

function patchToHunks(patch: string): Hunk[] {
  const out = new Map<string, Hunk>();
  let cur: Hunk | null = null, oldPath = "", n = 0;
  for (const line of patch.split("\n")) {
    if (line.startsWith("--- ")) { oldPath = line.slice(4).replace(/^a\//, ""); continue; }
    if (line.startsWith("+++ ")) { const p = line.slice(4).replace(/^b\//, ""); const file = p === "/dev/null" ? oldPath : p; cur = out.get(file) ?? { file, lines: [], status: p === "/dev/null" ? "deleted" : oldPath === "/dev/null" ? "added" : "modified" }; out.set(file, cur); continue; }
    const h = /^@@ -\d+(?:,\d+)? \+(\d+)/.exec(line);
    if (h) { n = Number(h[1]); continue; }
    if (!cur) continue;
    if (line.startsWith("+")) cur.lines.push(n++);
    else if (line.startsWith("-")) cur.lines.push(Math.max(1, n));
    else n++;
  }
  return [...out.values()];
}

const DEPENDS = new Set(["calls", "imports", "inherits", "uses", "dispatches"]); // dispatches: interface method -> implementation
const TEST = /(^|\/)(tests?|__tests__|spec|e2e)\/|[._-](test|spec)\.[a-z]+$|_test\.go$|Test[A-Z]\w*\.java$|Tests?\.(cs|kt|swift)$/;

export async function prImpact(cwd: string, o: { base?: string; pr?: number; depth?: number } = {}): Promise<{ text: string; code: number }> {
  const t = resolve(cwd);
  if (t.kind !== "project") throw new Error(`${t.root} holds several projects: run this inside the project whose change you want to check (or --dir <project>)`);
  const { label, hunks } = changedLines(t.root, o);
  if (!hunks.length) return { text: `No changes between ${label}.`, code: 0 };
  // the graph must match the code being compared: bring it up to date first (only changed files are parsed)
  await buildProject(t.root, t.store, path.basename(t.root));
  let g: GraphJson | null = loadGraph(engine().graphFile(t.store));
  let prefix = "";
  if (t.system) {
    const sys = resolve(t.system.root);
    if (sys.kind === "container" && sys.choice) {
      await buildContainer(sys);
      const merged = loadGraph(path.join(t.system.store, "system", "merged.json"));
      const tag = sys.parts.find((p) => p.name === t.system!.part)?.tag;
      if (merged && tag) { g = merged; prefix = `${tag}::`; }
    }
  }
  if (!g) throw new Error("no code graph for this project: mem graph build");
  return { text: report(g, hunks, label, prefix, o.depth ?? 3), code: 0 };
}

export function report(g: GraphJson, hunks: Hunk[], label: string, prefix: string, depth: number): string {
  const by = new Map(g.nodes.map((n) => [n.id, n]));
  const repoOf = prefix ? prefix.slice(0, -2) : undefined;
  const inFile = new Map<string, GNode[]>();
  for (const n of g.nodes) if (n.source_file && (!repoOf || n.repo === repoOf)) {
    const k = String(n.source_file);
    inFile.set(k, [...(inFile.get(k) ?? []), n]);
  }
  // changed code: the innermost definition around each changed line; a new or deleted file counts whole
  const changed = new Set<string>();
  const changedFiles: string[] = [];
  let unknownFiles = 0;
  for (const h of hunks) {
    const ns = inFile.get(h.file);
    if (!ns) { if (h.status !== "deleted") unknownFiles++; continue; }
    changedFiles.push(h.file);
    const defs = ns.filter((n) => n.kind !== "file").sort((a, b) => Number(a.line) - Number(b.line));
    if (h.status !== "modified") { for (const n of defs) changed.add(n.id); continue; }
    for (const line of h.lines) {
      const around = defs.filter((n) => Number(n.line) <= line).pop();
      if (around) changed.add(around.id);
      else { const f = ns.find((n) => n.kind === "file"); if (f) changed.add(f.id); }
    }
  }
  if (!changed.size) return `${hunks.length} file(s) changed (${label}), none of them code the graph reads.`;
  // reverse walk: who depends on the changed code (a class or file counts its members)
  const inn = new Map<string, GLink[]>();
  for (const l of g.links) (inn.get(String(l.target)) ?? inn.set(String(l.target), []).get(String(l.target))!).push(l);
  const contains = new Map<string, string[]>();
  for (const l of g.links) if (l.relation === "contains") (contains.get(String(l.source)) ?? contains.set(String(l.source), []).get(String(l.source))!).push(String(l.target));
  const start = new Set(changed);
  for (const c of changed) for (const m of contains.get(c) ?? []) start.add(m);
  const dist = new Map<string, number>([...start].map((s) => [s, 0]));
  let q = [...start];
  for (let k = 1; k <= depth; k++) {
    const next: string[] = [];
    for (const id of q) for (const l of inn.get(id) ?? []) {
      const s = String(l.source);
      if (!DEPENDS.has(String(l.relation)) || dist.has(s)) continue;
      dist.set(s, k); next.push(s);
    }
    q = next;
  }
  const impacted = [...dist].filter(([id, k]) => k > 0 && by.get(id)?.kind !== "external").map(([id]) => by.get(id)!).filter(Boolean);
  const deg = degrees(g, "in"); // what depends on it: the risk of changing it
  const mod = moduleOf(g);
  const name = (n: GNode) => String(n.label);
  const where = (n: GNode) => `${n.repo && n.repo !== repoOf ? n.repo + ":" : ""}${n.source_file}${n.line ? ":" + n.line : ""}`;
  const changedNodes = [...changed].map((id) => by.get(id)!).filter((n) => n && n.kind !== "file");
  const lines = [`Impact of ${label}: ${changedFiles.length} code file(s), ${changedNodes.length} definition(s) changed${unknownFiles ? ` (+${unknownFiles} file(s) the graph doesn't read)` : ""}.`, "", "Changed:"];
  for (const n of changedNodes.sort((a, b) => (deg.get(b.id) ?? 0) - (deg.get(a.id) ?? 0)).slice(0, 25)) lines.push(`  - ${name(n)} [${n.kind}] ${where(n)}${(deg.get(n.id) ?? 0) >= 10 ? `  ⚠ hub: ${deg.get(n.id)} dependents` : ""}`);
  if (changedNodes.length > 25) lines.push(`  (+${changedNodes.length - 25} more)`);
  // impacted, by module; another part of the system (reached through an API) is called out
  const groups = new Map<string, GNode[]>();
  for (const n of impacted) { if (n.kind === "api") continue; const m = mod(n) ?? "?"; groups.set(m, [...(groups.get(m) ?? []), n]); }
  const files = new Set(impacted.filter((n) => n.source_file).map((n) => `${n.repo ?? ""}:${n.source_file}`));
  lines.push("", impacted.length ? `Depends on the changed code (up to ${depth} steps): ${impacted.filter((n) => n.kind !== "api").length} definition(s) in ${files.size} file(s):` : "Nothing else in the graph depends on the changed code.");
  for (const [m, ns] of [...groups].sort((a, b) => b[1].length - a[1].length)) {
    const other = repoOf && ns[0].repo && ns[0].repo !== repoOf;
    lines.push(`  ${m}${other ? "  ← another part of the system" : ""}: ${ns.slice(0, 6).map(name).join(", ")}${ns.length > 6 ? ` (+${ns.length - 6})` : ""}`);
  }
  const apis = impacted.filter((n) => n.kind === "api");
  if (apis.length) lines.push("", `Endpoints affected: ${apis.map((n) => String(n.label).replace(/^API /, "")).join(", ")}`);
  const tests = new Set<string>();
  for (const n of [...changedNodes, ...impacted]) if (n.source_file && TEST.test(String(n.source_file))) tests.add(where({ ...n, line: undefined } as GNode));
  if (tests.size) lines.push("", `Tests that cover this code (run them): ${[...tests].slice(0, 15).join(", ")}${tests.size > 15 ? ` (+${tests.size - 15})` : ""}`);
  const hubs = changedNodes.filter((n) => (deg.get(n.id) ?? 0) >= 10);
  lines.push("", `Risk: ${impacted.length > 50 || hubs.length ? "high" : impacted.length > 10 ? "medium" : "low"}` +
    `${hubs.length ? `; changes ${hubs.length} hub(s)` : ""}${apis.length ? `; crosses into another part through ${apis.length} endpoint(s)` : ""}.`);
  lines.push("Details: mem graph affected <name> · mem graph explain <name>");
  return lines.join("\n");
}
