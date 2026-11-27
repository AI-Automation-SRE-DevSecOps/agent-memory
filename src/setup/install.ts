import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import YAML from "yaml";
import { loadConfig, setConfigValue, TEMPLATE_CONFIG } from "../core/config.js";
import { PKG_DIR, inHome, memHome, nodePath, writeAtomic } from "../core/paths.js";
import { reindex } from "../core/search-index.js";
import { installJob, removeJob } from "./schedule.js";
import { cloneInto, commitAll, ensureRepo, setRemote } from "./sync.js";
import { DEFAULT_COMMAND } from "../llm.js";

export type Tool = "claude" | "cursor";
export type Scope = "user" | "project";
interface Entry { tool: Tool; scope: Scope; dir: string; blocks: string[]; created: string[]; mcp: string; agentsImport?: string; cliOnly?: boolean; hooks?: string }
interface State { installs: Entry[]; jobs: string[]; sync?: { mode: "off" | "manual" | "auto"; remote?: string } }

const MANAGED_YAML = "# Managed by `mem setup`: do not edit here.\n# Edit templates/memory.config.yaml in the agent-memory repo, then run `mem setup` again.\n\n";
const MANAGED_MD = "<!-- Managed by `mem setup`: do not edit here. Edit templates/policy.md in the agent-memory repo, then run `mem setup` again. -->\n\n";

const START = "<!-- agent-memory:start -->", END = "<!-- agent-memory:end -->";
const SERVER = "agent-memory";
const stateFile = () => inHome(".install.json");
const readState = (): State => (fs.existsSync(stateFile()) ? JSON.parse(fs.readFileSync(stateFile(), "utf8")) : { installs: [], jobs: [] });
const writeState = (s: State) => fs.writeFileSync(stateFile(), JSON.stringify(s, null, 2));

/** CLI-only mode (--no-mcp): no MCP entries, and rules that use the `mem` command only. */
let cliOnly = false;
const instructions = (cli = cliOnly) =>
  fs.readFileSync(path.join(PKG_DIR, "templates", cli ? "instructions-cli.md" : "instructions.md"), "utf8").trim();
const block = () => `${START}\n${instructions()}\n${END}`;
const customHome = () => (path.resolve(memHome()) === path.join(os.homedir(), ".agent-memory") ? undefined : memHome());
const serverCmd = () => ({ command: nodePath(), args: [path.join(PKG_DIR, "dist", "cli.js"), "mcp"], env: customHome() ? { MEM_HOME: customHome()! } : ({} as Record<string, string>) });

// ---------- Claude Code hooks: run by Claude Code itself, so memory is used even when the AI forgets the rules ----------
const HOOK_TAG = "# agent-memory";
const HOOK_EVENTS: [string, string | undefined][] = [["SessionStart", "startup|clear|compact"], ["SubagentStart", undefined], ["UserPromptSubmit", undefined], ["PreToolUse", "mcp__agent-memory__.*|Bash"], ["Stop", undefined], ["SubagentStop", undefined]];
const q = (s: string) => `"${s.replace(/(["\\$`])/g, "\\$1")}"`;
const hookCmd = () => {
  const home = customHome();
  return `${home ? `MEM_HOME="\${MEM_HOME:-${home}}" ` : ""}${q(nodePath())} ${q(path.join(PKG_DIR, "dist", "cli.js"))} hook ${HOOK_TAG}`;
};
const isOurs = (h: any) => typeof h?.command === "string" && h.command.endsWith(HOOK_TAG);
function stripHooks(j: any) {
  for (const ev of Object.keys(j.hooks ?? {})) {
    j.hooks[ev] = (j.hooks[ev] as any[]).map((g) => ({ ...g, hooks: (g.hooks ?? []).filter((h: any) => !isOurs(h)) })).filter((g) => g.hooks.length);
    if (!j.hooks[ev].length) delete j.hooks[ev];
  }
  if (j.hooks && !Object.keys(j.hooks).length) delete j.hooks;
}
function addHooks(file: string) {
  return mergeJson(file, (j) => {
    stripHooks(j);
    j.hooks ??= {};
    for (const [ev, matcher] of HOOK_EVENTS)
      (j.hooks[ev] ??= []).push({ ...(matcher ? { matcher } : {}), hooks: [{ type: "command", command: hookCmd(), timeout: 15 }] });
  });
}
function removeHooks(file: string, created: boolean) {
  if (!fs.existsSync(file)) return;
  mergeJson(file, stripHooks);
  if (created && fs.readFileSync(file, "utf8").trim() === "{}") fs.rmSync(file);
}

// ---------- marked blocks: add or replace, never overwrite the rest of the file ----------
function upsertBlock(file: string, prefix = ""): boolean {
  const existed = fs.existsSync(file);
  const text = existed ? fs.readFileSync(file, "utf8") : prefix;
  const re = new RegExp(`${START}[\\s\\S]*?${END}`);
  const next = re.test(text) ? text.replace(re, block()) : `${text.trimEnd()}${text.trim() ? "\n\n" : ""}${block()}\n`;
  writeAtomic(file, next);
  return !existed;
}
function removeBlock(file: string, deleteIfEmpty: boolean) {
  if (!fs.existsSync(file)) return;
  const next = fs.readFileSync(file, "utf8").replace(new RegExp(`\\n*${START}[\\s\\S]*?${END}\\n?`), "\n").trimEnd();
  if (deleteIfEmpty && (!next.trim() || next.trim() === "@AGENTS.md")) fs.rmSync(file);
  else fs.writeFileSync(file, next ? next + "\n" : "");
}
function mergeJson(file: string, edit: (j: any) => void): boolean {
  const existed = fs.existsSync(file);
  const j = existed ? JSON.parse(fs.readFileSync(file, "utf8") || "{}") : {};
  edit(j);
  writeAtomic(file, JSON.stringify(j, null, 2) + "\n");
  return !existed;
}
const addServer = (file: string) => mergeJson(file, (j) => { j.mcpServers = { ...(j.mcpServers ?? {}), [SERVER]: serverCmd() }; });
const dropServer = (file: string) => { if (fs.existsSync(file)) mergeJson(file, (j) => { if (j.mcpServers) delete j.mcpServers[SERVER]; }); };

// ---------- per tool ----------
function installClaude(scope: Scope, dir: string): { entry: Entry; notes: string[] } {
  const notes: string[] = [];
  const e: Entry = { tool: "claude", scope, dir, blocks: [], created: [], mcp: "" };
  if (scope === "user") {
    const f = path.join(os.homedir(), ".claude", "CLAUDE.md");
    if (upsertBlock(f)) e.created.push(f);
    e.blocks.push(f);
    if (cliOnly) notes.push(CLAUDE_ALLOW);
    else {
      spawnSync("claude", ["mcp", "remove", "--scope", "user", SERVER], { stdio: "ignore" });
      const s = serverCmd();
      const envArgs = s.env.MEM_HOME ? ["-e", `MEM_HOME=${s.env.MEM_HOME}`] : [];
      const r = spawnSync("claude", ["mcp", "add", "--scope", "user", SERVER, ...envArgs, "--", s.command, ...s.args], { encoding: "utf8" });
      if (r.error || r.status !== 0) notes.push(`Claude Code CLI not found or failed; add the MCP server yourself: claude mcp add --scope user ${SERVER} ${envArgs.join(" ")} -- ${s.command} ${s.args.join(" ")}`);
      else e.mcp = "claude-user";
    }
  } else {
    const f = path.join(dir, "CLAUDE.md"), agents = path.join(dir, "AGENTS.md");
    // Claude Code ignores AGENTS.md once a CLAUDE.md exists, so import it explicitly.
    const hasAgents = fs.existsSync(agents);
    if (upsertBlock(f, hasAgents ? "@AGENTS.md\n" : "")) e.created.push(f);
    else if (hasAgents && !/^@AGENTS\.md\s*$/m.test(fs.readFileSync(f, "utf8"))) {
      fs.writeFileSync(f, `@AGENTS.md\n\n${fs.readFileSync(f, "utf8")}`);
      e.agentsImport = f;
      notes.push("added @AGENTS.md to CLAUDE.md so Claude Code keeps reading your AGENTS.md");
    }
    e.blocks.push(f);
    if (cliOnly) notes.push(CLAUDE_ALLOW);
    else {
      const mcp = path.join(dir, ".mcp.json");
      if (addServer(mcp)) e.created.push(mcp);
      e.mcp = mcp;
      notes.push("Claude Code asks once to approve the project MCP server the first time you open this folder");
    }
  }
  const settings = scope === "user" ? path.join(os.homedir(), ".claude", "settings.json") : path.join(dir, ".claude", "settings.json");
  fs.mkdirSync(path.dirname(settings), { recursive: true });
  if (addHooks(settings)) e.created.push(settings);
  e.hooks = settings;
  return { entry: e, notes };
}

const CLAUDE_ALLOW = 'no MCP: the AI uses the `mem` command. To skip a permission prompt each time, allow it in ~/.claude/settings.json: { "permissions": { "allow": ["Bash(mem:*)"] } }';
const CURSOR_ALLOW = "no MCP: the AI uses the `mem` command in the terminal. To skip the approval each time, add `mem` to Cursor Settings > Agent > auto-run command allowlist (if your company allows it)";

function installCursor(scope: Scope, dir: string): { entry: Entry; notes: string[] } {
  const notes: string[] = [];
  const e: Entry = { tool: "cursor", scope, dir, blocks: [], created: [], mcp: "" };
  if (scope === "user") {
    if (!cliOnly) {
      const mcp = path.join(os.homedir(), ".cursor", "mcp.json");
      if (addServer(mcp)) e.created.push(mcp);
      e.mcp = mcp;
    }
    notes.push(`Cursor keeps user-wide rules in its settings: paste the output of \`mem instructions${cliOnly ? " --cli" : ""}\` into Cursor Settings > Rules > User Rules`);
  } else {
    const rule = path.join(dir, ".cursor", "rules", "agent-memory.mdc");
    writeAtomic(rule, `---\ndescription: Long-term memory (agent-memory)\nalwaysApply: true\n---\n${block()}\n`);
    e.created.push(rule);
    if (!cliOnly) {
      const mcp = path.join(dir, ".cursor", "mcp.json");
      if (addServer(mcp)) e.created.push(mcp);
      e.mcp = mcp;
    }
  }
  if (cliOnly) notes.push(CURSOR_ALLOW);
  return { entry: e, notes };
}

// ---------- setup / uninstall ----------
export interface SetupOptions {
  tools: Tool[]; scope: Scope; dir?: string; from?: string;
  sync?: { mode: "off" | "manual" | "auto"; remote?: string }; schedule?: boolean;
  mcp?: boolean; // false = CLI only (company blocks MCP)
}

export function setup(o: SetupOptions): string[] {
  const log: string[] = [];
  cliOnly = o.mcp === false;
  if (o.from) { cloneInto(o.from); log.push(`memory downloaded from ${o.from}`); }
  fs.mkdirSync(memHome(), { recursive: true });
  const state = readState();

  // Settings come from the repo's templates/ (source of truth): overwritten on every setup.
  // Notes, recipes, boards and stats are data and are never touched.
  writeAtomic(inHome("memory.config.yaml"), MANAGED_YAML + fs.readFileSync(TEMPLATE_CONFIG, "utf8"));
  writeAtomic(inHome("policy.md"), MANAGED_MD + fs.readFileSync(path.join(PKG_DIR, "templates", "policy.md"), "utf8"));
  for (const d of ["global", "projects", "stats"]) fs.mkdirSync(inHome(d), { recursive: true });
  ensureRepo();
  log.push(`memory folder ready (${memHome()}), settings copied from ${path.join(PKG_DIR, "templates")}`);

  // Backup: the --sync flag wins, then sync: in the template, then what an earlier setup on this machine chose.
  const tplSync = (YAML.parse(fs.readFileSync(TEMPLATE_CONFIG, "utf8"))?.sync ?? {}) as { mode?: string; remote?: string };
  const fromTemplate = tplSync.remote ? { mode: (String(tplSync.mode) === "off" ? "manual" : tplSync.mode) as "manual" | "auto", remote: tplSync.remote } : undefined;
  const syncChoice = o.sync ?? fromTemplate ?? state.sync;
  if (syncChoice) {
    setConfigValue("sync.mode", syncChoice.mode);
    if (syncChoice.remote) { setConfigValue("sync.remote", syncChoice.remote); setRemote(syncChoice.remote); }
    if (syncChoice.mode !== "off") log.push(`backup: ${syncChoice.remote || loadConfig().sync.remote} (${syncChoice.mode})`);
    state.sync = syncChoice;
  }
  // Save the full path of the AI command: the scheduler runs with a short PATH.
  const llm = loadConfig().llm;
  const provider = llm.provider === "cursor" ? "cursor" : "claude";
  const wanted = llm.command || DEFAULT_COMMAND[provider];
  const found = spawnSync("which", [wanted], { encoding: "utf8" }).stdout?.trim();
  if (found) { setConfigValue("llm.command", found); log.push(`cleanup AI: ${provider} (${found})`); }
  else log.push(`  note: "${wanted}" not found, so the weekly cleanup can't call the AI. Install it, or set llm.provider in templates/memory.config.yaml (claude or cursor) and run mem setup again`);

  const dir = path.resolve(o.dir ?? process.cwd());
  for (const tool of o.tools) {
    const { entry, notes } = tool === "claude" ? installClaude(o.scope, dir) : installCursor(o.scope, dir);
    entry.cliOnly = cliOnly;
    const prev = state.installs.find((x) => x.tool === tool && x.scope === o.scope && x.dir === entry.dir);
    if (prev) { // re-running setup must not forget what the first run created
      entry.created = [...new Set([...prev.created, ...entry.created])];
      entry.agentsImport ??= prev.agentsImport;
      entry.hooks ??= prev.hooks;
      if (cliOnly && prev.mcp) { // switched to --no-mcp: remove the old MCP entry
        if (prev.mcp === "claude-user") spawnSync("claude", ["mcp", "remove", "--scope", "user", SERVER], { stdio: "ignore" });
        else dropServer(prev.mcp);
      }
    }
    state.installs = state.installs.filter((x) => x !== prev);
    state.installs.push(entry);
    log.push(`${tool === "claude" ? "Claude Code" : "Cursor"} connected (${o.scope === "user" ? "all projects" : dir}${cliOnly ? ", mem command, no MCP" : ""})`, ...notes.map((n) => `  note: ${n}`));
  }
  if (o.schedule !== false) {
    const cfg = loadConfig();
    try {
      installJob("com.agent-memory.dream", cfg.dreamer.schedule, ["cron", "dream"]);
      state.jobs = [...new Set([...state.jobs, "com.agent-memory.dream"])];
      log.push(`cleanup scheduled (${cfg.dreamer.schedule})`);
      if (cfg.sync.mode === "auto") {
        installJob("com.agent-memory.sync", cfg.sync.schedule, ["cron", "sync"]);
        state.jobs = [...new Set([...state.jobs, "com.agent-memory.sync"])];
        log.push(`sync scheduled (${cfg.sync.schedule})`);
      }
    } catch (e: any) { log.push(`  note: could not schedule: ${e.message}`); }
  }
  writeState(state);
  reindex();
  commitAll("memory: setup");
  return log;
}

export function uninstall(filter: { tools?: Tool[]; scope?: Scope } = {}): string[] {
  const state = readState(), log: string[] = [];
  const match = (e: Entry) => (!filter.tools || filter.tools.includes(e.tool)) && (!filter.scope || filter.scope === e.scope);
  for (const e of state.installs.filter(match)) {
    for (const f of e.blocks) removeBlock(f, e.created.includes(f));
    if (e.agentsImport && fs.existsSync(e.agentsImport))
      fs.writeFileSync(e.agentsImport, fs.readFileSync(e.agentsImport, "utf8").replace(/^@AGENTS\.md\n\n?/, ""));
    if (e.mcp === "claude-user") spawnSync("claude", ["mcp", "remove", "--scope", "user", SERVER], { stdio: "ignore" });
    else if (e.mcp) dropServer(e.mcp);
    if (e.hooks) removeHooks(e.hooks, e.created.includes(e.hooks));
    for (const f of e.created) {
      if (!fs.existsSync(f)) continue;
      if (f.endsWith(".mdc")) fs.rmSync(f);
      else if (f === e.hooks) continue; // handled by removeHooks
      else if (f.endsWith(".json") && Object.keys(JSON.parse(fs.readFileSync(f, "utf8")).mcpServers ?? {}).length === 0) fs.rmSync(f);
    }
    log.push(`${e.tool === "claude" ? "Claude Code" : "Cursor"} disconnected (${e.scope === "user" ? "all projects" : e.dir})`);
  }
  state.installs = state.installs.filter((e) => !match(e));
  if (!filter.tools && !filter.scope) { for (const j of state.jobs) removeJob(j); if (state.jobs.length) log.push("scheduled jobs removed"); state.jobs = []; }
  writeState(state);
  log.push(`your notes are kept in ${memHome()}`);
  return log;
}

export const installState = readState;
export const instructionsText = instructions;
