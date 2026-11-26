// Runs after `npm install` in the repo (via "prepare"): installs a COPY of the tool globally,
// so the `mem` command works from anywhere and keeps working if the repo is moved or deleted.
//   repo -> npm pack (agent-memory-<version>.tgz) -> npm install -g <tgz> -> remove tgz
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

// Skip when: we are the inner `npm pack` (avoids a loop), npm is itself doing a global install
// (e.g. `npm install -g git+ssh://...`), CI, or the user opts out.
if (process.env.AGENT_MEMORY_PACKING || process.env.npm_config_global === "true" || process.env.CI || process.env.AGENT_MEMORY_NO_GLOBAL) process.exit(0);

const npm = process.platform === "win32" ? "npm.cmd" : "npm";
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agent-memory-pack-"));
try {
  const out = execFileSync(npm, ["pack", "--silent", "--pack-destination", tmp], {
    cwd: repo, encoding: "utf8", env: { ...process.env, AGENT_MEMORY_PACKING: "1" }, stdio: ["ignore", "pipe", "inherit"],
  });
  const tgz = path.join(tmp, out.trim().split("\n").pop());
  execFileSync(npm, ["install", "-g", tgz, "--no-audit", "--no-fund", "--loglevel=error"], {
    env: { ...process.env, AGENT_MEMORY_PACKING: "1" }, stdio: ["ignore", "inherit", "inherit"],
  });
  const prefix = execFileSync(npm, ["prefix", "-g"], { encoding: "utf8" }).trim();
  console.log(`\n✔ mem installed: ${path.join(prefix, "bin", "mem")} (a copy; the repo can be moved or deleted)`);
  console.log("  Next: mem setup\n");
} catch (e) {
  console.error(`\n✘ could not install the mem command globally: ${e.message}`);
  console.error("  If it is a permissions problem, fix npm's global folder (https://docs.npmjs.com/resolving-eacces-permissions-errors-when-installing-packages-globally),");
  console.error("  or skip this step with AGENT_MEMORY_NO_GLOBAL=1 npm install and run: npm link\n");
  process.exitCode = 0; // never fail the local install because of this step
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
