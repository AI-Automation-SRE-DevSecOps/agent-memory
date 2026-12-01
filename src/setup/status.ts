import fs from "node:fs";
import { loadConfig } from "../core/config.js";
import { freshIndex } from "../core/search-index.js";
import { DAY_MS, inHome, memHome } from "../core/paths.js";
import { eventsSince } from "../core/stats.js";
import { activeRuns } from "../board.js";
import { lastDream, pendingDreams } from "../dreamer.js";
import { listRecipes, recipeStats } from "../recipes/registry.js";
import { installState } from "./install.js";
import { isRepo, lastCommitDate, remoteUrl } from "./sync.js";
import { graphSettings } from "../graph/settings.js";

export function status(): string {
  if (!fs.existsSync(memHome())) return `No memory yet at ${memHome()}. Run: mem setup`;
  const cfg = loadConfig();
  const db = freshIndex();
  const total = (db.prepare("SELECT count(*) c FROM notes").get() as any).c;
  const byScope = (db.prepare("SELECT scope, count(*) c FROM notes GROUP BY scope").all() as any[]);
  const stale = (db.prepare("SELECT count(*) c FROM notes WHERE fresh < ?").get(Date.now() - 90 * DAY_MS) as any).c; // not used or updated in 90 days
  db.close();
  const notes = { length: total };
  const by = (prefix: string) => byScope.filter((r) => r.scope === prefix || r.scope.startsWith(prefix + "/")).reduce((n, r) => n + r.c, 0);
  const recipes = listRecipes();
  const failing = recipes.filter((r) => recipeStats(r).last_ok === false);
  const week = eventsSince(new Date(Date.now() - 7 * DAY_MS).toISOString());
  const out = (o: string) => week.filter((e) => e.outcome === o && !String(e.id).includes("/recipes/")).length;
  const replays = week.filter((e) => String(e.id).includes("/recipes/") && e.outcome === "success").length;
  const st = installState();
  const dream = lastDream(), pending = pendingDreams();

  const lines = [
    `Memory: ${memHome()}`,
    `  Notes        ${notes.length}   (global ${by("global")} · projects ${by("projects")})`,
    `  Recipes      ${recipes.length}   (${recipes.length - failing.length} working · ${failing.length} failing)`,
    `  Team runs    ${activeRuns().length} in progress${activeRuns().length ? " (" + activeRuns().join(", ") + ")" : ""}`,
    "",
    "Connected tools",
    ...(st.installs.length ? st.installs.map((e) => `  ✔ ${e.tool === "claude" ? "Claude Code" : "Cursor"}  (${e.scope === "user" ? "all projects" : e.dir})`) : ["  none (run mem setup)"]),
    "",
    "Last 7 days",
    `  Notes used      ${out("used")}   (helped ${out("success")} · wrong ${out("fail")})`,
    `  Recipe replays  ${replays}   (LLM runs avoided)`,
    "",
    "Cleanup (dreamer)",
    `  Schedule    ${st.jobs.includes("com.agent-memory.dream") ? cfg.dreamer.schedule : "not scheduled"}  (auto apply: ${cfg.dreamer.auto_apply ? "on" : "off"})`,
    `  Last run    ${dream ? `${dream.id}${dream.applied ? " (applied)" : ""}` : "never"}`,
    `  Waiting     ${pending.length ? pending.map((p) => `${p}  -> mem dream show ${p}`).join(", ") : "none"}`,
    "",
    "Backup / sync",
    `  Mode        ${cfg.sync.mode}${remoteUrl() ? `  (${remoteUrl()})` : ""}`,
    `  Last commit ${isRepo() ? lastCommitDate() ?? "none" : "not a git repo"}`,
  ];
  try {
    const gs = graphSettings();
    let graphs = 0;
    try { for (const p of fs.readdirSync(inHome("projects"))) if (fs.existsSync(inHome("projects", p, "codegraph", "meta.json"))) graphs++; } catch { /* none */ }
    lines.push("", "Code graph", `  ${gs.enabled ? `on · ${graphs} project graph(s) · mem graph status for this folder` : "off (codegraph.enabled in the config)"}`);
  } catch { /* status never fails because of the graph */ }
  const warn: string[] = [];
  if (failing.length) warn.push(`  ⚠ ${failing.length} recipe(s) failing: ${failing.map((r) => r.name).join(", ")}`);
  if (stale) warn.push(`  ⚠ ${stale} note(s) unused for 90+ days (the cleanup will review them)`);
  if (pending.length) warn.push("  ⚠ cleanup proposal waiting for your approval");
  if (warn.length) lines.push("", "Warnings", ...warn);
  return lines.join("\n");
}
