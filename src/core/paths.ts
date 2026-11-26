import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";

/** Folder this package is installed in (holds templates/ and runtimes/). */
export const PKG_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

/** The memory folder. Override with MEM_HOME. */
export const memHome = () => path.resolve(process.env.MEM_HOME ?? path.join(os.homedir(), ".agent-memory"));
export const inHome = (...parts: string[]) => path.join(memHome(), ...parts);

export const today = () => new Date().toISOString().slice(0, 10);
export const nowIso = () => new Date().toISOString();
export const DAY_MS = 86_400_000;

export const slug = (s: string, max = 60) =>
  s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, max).replace(/-+$/, "") || "note";

export const tokens = (s: string) => Math.ceil(s.length / 4);

/** Stable path to node for configs and schedulers (Homebrew's versioned Cellar path breaks on upgrade). */
export function nodePath(): string {
  const r = spawnSync("which", ["node"], { encoding: "utf8" });
  const p = r.stdout?.trim();
  return p && fs.existsSync(p) ? p : process.execPath;
}

/** Write via temp file + rename so readers never see a half-written file. */
export function writeAtomic(file: string, content: string) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, content);
  fs.renameSync(tmp, file);
}

const STOP = new Set(
  "the a an and or but with via for on in of to is are was be it this that from at by as use uses used user how what when why".split(" "),
);
export const words = (s: string) =>
  new Set((s.toLowerCase().match(/[a-z0-9]+/g) ?? []).filter((w) => w.length > 2 && !STOP.has(w)));

export function jaccard(a: Set<string>, b: Set<string>) {
  let i = 0;
  for (const x of a) if (b.has(x)) i++;
  return i / (a.size + b.size - i || 1);
}
