import fs from "node:fs";
import { loadConfig } from "../core/config.js";
import { listNotes } from "../core/notes.js";
import { DAY_MS, memHome } from "../core/paths.js";
import { currentCounts, eventsSince } from "../core/stats.js";
import { activeBoards } from "../board.js";
import { lastDream, pendingDreams } from "../dreamer.js";
import { listRecipes, recipeStats } from "../recipes/registry.js";
import { installState } from "./install.js";
import { isRepo, lastCommitDate, remoteUrl } from "./sync.js";

export function status(): string {
  if (!fs.existsSync(memHome())) return `No memory yet at ${memHome()}. Run: mem setup`;
  const cfg = loadConfig();
  const notes = listNotes();
  const by = (prefix: string) => notes.filter((n) => n.scope === prefix || n.scope.startsWith(prefix + "/")).length;
  const recipes = listRecipes();
  const failing = recipes.filter((r) => recipeStats(r).last_ok === false);
  const week = eventsSince(new Date(Date.now() - 7 * DAY_MS).toISOString());
  const out = (o: string) => week.filter((e) => e.outcome === o && !String(e.id).includes("/recipes/")).length;
  const replays = week.filter((e) => String(e.id).includes("/recipes/") && e.outcome === "success").length;
  const counts = currentCounts();
  const stale = notes.filter((n) => { const last = counts.get(n.id)?.last || n.updated; return Date.now() - Date.parse(last) > 90 * DAY_MS; }).length;
  const st = installState();
  const dream = lastDream(), pending = pendingDreams();

  const lines = [
    `Memory: ${memHome()}`,
    `  Notes        ${notes.length}   (global ${by("global")} · projects ${by("projects")} · apps ${by("apps")} · teams ${by("teams")})`,
    `  Recipes      ${recipes.length}   (${recipes.length - failing.length} working · ${failing.length} failing)`,
    `  Team boards  ${activeBoards().length} active${activeBoards().length ? " (" + activeBoards().join(", ") + ")" : ""}`,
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
  const warn: string[] = [];
  if (failing.length) warn.push(`  ⚠ ${failing.length} recipe(s) failing: ${failing.map((r) => r.name).join(", ")}`);
  if (stale) warn.push(`  ⚠ ${stale} note(s) unused for 90+ days (the cleanup will review them)`);
  if (pending.length) warn.push("  ⚠ cleanup proposal waiting for your approval");
  if (warn.length) lines.push("", "Warnings", ...warn);
  return lines.join("\n");
}
