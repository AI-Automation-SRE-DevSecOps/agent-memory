import fs from "node:fs";
import path from "node:path";
import { detectProject, projectRoot } from "./scope.js";

/**
 * Check for global saves: does this text name things that belong to one project only?
 * A fixed check (no AI): folder paths, IP addresses, Kubernetes namespaces, and the names
 * this repo gives itself in its config files (package.json, pyproject.toml, go.mod, Chart.yaml, k8s yaml).
 */
const COMMON = new Set(["app", "apps", "api", "web", "www", "server", "service", "frontend", "backend", "worker", "main", "test", "tests",
  "demo", "default", "example", "sample", "nginx", "redis", "postgres", "mysql", "mongo", "kafka", "config", "deployment", "ingress",
  "canary", "stable", "prod", "production", "staging", "dev", "local", "my-app", "myapp", "hello-world", "helloworld"]);

const repoRoot = (cwd: string) => projectRoot(cwd); // git top level, or the project folder found by its files

/** Names this repo uses for itself, read from a few config files near the top of the repo. */
export function repoNames(cwd: string): Set<string> {
  const out = new Set<string>();
  const root = repoRoot(cwd);
  if (!root) return out;
  const add = (n: unknown) => { const s = String(n ?? "").trim().replace(/^@[^/]+\//, "").split("/").pop()!; if (s.length >= 4 && !COMMON.has(s.toLowerCase())) out.add(s); };
  add(path.basename(root));
  const p = detectProject(cwd); if (p) add(p);
  const files: string[] = [];
  const walk = (dir: string, depth: number) => {
    if (depth > 3 || files.length > 60) return;
    let entries: fs.Dirent[] = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (e.name.startsWith(".") || e.name === "node_modules" || e.name === "vendor" || e.name === "dist") continue;
      const f = path.join(dir, e.name);
      if (e.isDirectory()) walk(f, depth + 1);
      else if (/^(package\.json|pyproject\.toml|go\.mod|Chart\.ya?ml)$|\.ya?ml$/.test(e.name)) files.push(f);
    }
  };
  walk(root, 0);
  for (const f of files.slice(0, 60)) {
    let t = "";
    try { t = fs.readFileSync(f, "utf8").slice(0, 20000); } catch { continue; }
    const base = path.basename(f);
    if (base === "package.json") { try { add(JSON.parse(t).name); } catch { /* not json */ } }
    else if (base === "pyproject.toml") add(/^\s*name\s*=\s*["']([^"']+)/m.exec(t)?.[1]);
    else if (base === "go.mod") add(/^module\s+(\S+)/m.exec(t)?.[1]);
    else {
      for (const m of t.matchAll(/^metadata:\s*\n(?:[ \t]+.*\n)*?[ \t]+name:\s*["']?([\w.-]+)/gm)) add(m[1]);
      for (const m of t.matchAll(/^\s*namespace:\s*["']?([\w.-]+)/gm)) add(m[1]);
      if (/^Chart\.ya?ml$/.test(base)) add(/^name:\s*["']?([\w.-]+)/m.exec(t)?.[1]);
    }
  }
  return out;
}

/** What in this text looks specific to one project. Empty = fine for global. */
export function projectMarkers(text: string, cwd = process.cwd(), withRepoNames = true): string[] {
  const found = new Set<string>();
  for (const m of text.matchAll(/(?:^|[\s"'`(])((?:\/Users|\/home|\/opt|\/var|\/srv|~)\/[^\s"'`)]+|[A-Za-z]:\\[^\s"'`)]+)/g)) found.add(m[1]);
  for (const m of text.matchAll(/\b(?:\d{1,3}\.){3}\d{1,3}\b/g))
    if (!/^(127\.\d+\.\d+\.\d+|0\.0\.0\.0|255\.255\.255\.\d+)$/.test(m[0])) found.add(m[0]); // loopback / any-address: the same everywhere
  for (const m of text.matchAll(/(?:\bnamespace[:=\s]+|\s-n\s+|--namespace[=\s]+)["'`]?([a-z0-9][\w-]{2,})/gi))
    if (!COMMON.has(m[1].toLowerCase()) && !/^(x|name|ns|the|your|its|each|per)$/i.test(m[1])) found.add(m[1]);
  const lower = text.toLowerCase();
  if (withRepoNames) for (const n of repoNames(cwd)) {
    const re = new RegExp(`(^|[^\\w-])${n.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}($|[^\\w-])`);
    if (re.test(lower)) found.add(n);
  }
  return [...found];
}
