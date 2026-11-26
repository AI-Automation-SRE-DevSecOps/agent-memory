import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { loadConfig, setConfigValue, TEMPLATE_CONFIG } from "../core/config.js";
import { PKG_DIR, inHome, memHome, nodePath, writeAtomic } from "../core/paths.js";
import { reindex } from "../core/search-index.js";
import { installJob, removeJob } from "./schedule.js";
import { cloneInto, commitAll, ensureRepo, setRemote } from "./sync.js";

export type Tool = "claude" | "cursor";
export type Scope = "user" | "project";
interface Entry { tool: Tool; scope: Scope; dir: string; blocks: string[]; created: string[]; mcp: string; agentsImport?: string }
interface State { installs: Entry[]; jobs: string[] }

const START = "<!-- agent-memory:start -->", END = "<!-- agent-memory:end -->";
const SERVER = "agent-memory";
const stateFile = () => inHome(".install.json");
const readState = (): State => (fs.existsSync(stateFile()) ? JSON.parse(fs.readFileSync(stateFile(), "utf8")) : { installs: [], jobs: [] });
const writeState = (s: State) => fs.writeFileSync(stateFile(), JSON.stringify(s, null, 2));

const instructions = () => fs.readFileSync(path.join(PKG_DIR, "templates", "instructions.md"), "utf8").trim();
const block = () => `${START}\n${instructions()}\n${END}`;
const serverCmd = () => ({ command: nodePath(), args: [path.join(PKG_DIR, "dist", "cli.js"), "mcp"], env: { MEM_HOME: memHome() } });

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
    spawnSync("claude", ["mcp", "remove", "--scope", "user", SERVER], { stdio: "ignore" });
    const s = serverCmd();
    const r = spawnSync("claude", ["mcp", "add", "--scope", "user", SERVER, "-e", `MEM_HOME=${s.env.MEM_HOME}`, "--", s.command, ...s.args], { encoding: "utf8" });
    if (r.error || r.status !== 0) notes.push(`Claude Code CLI not found or failed; add the MCP server yourself: claude mcp add --scope user ${SERVER} -e MEM_HOME=${s.env.MEM_HOME} -- ${s.command} ${s.args.join(" ")}`);
    else e.mcp = "claude-user";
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
    const mcp = path.join(dir, ".mcp.json");
    if (addServer(mcp)) e.created.push(mcp);
    e.mcp = mcp;
    notes.push("Claude Code asks once to approve the project MCP server the first time you open this folder");
  }
  return { entry: e, notes };
}

function installCursor(scope: Scope, dir: string): { entry: Entry; notes: string[] } {
  const notes: string[] = [];
  const e: Entry = { tool: "cursor", scope, dir, blocks: [], created: [], mcp: "" };
  if (scope === "user") {
    const mcp = path.join(os.homedir(), ".cursor", "mcp.json");
    if (addServer(mcp)) e.created.push(mcp);
    e.mcp = mcp;
    notes.push("Cursor keeps user-wide rules in its settings: paste the output of `mem instructions` into Cursor Settings > Rules > User Rules");
  } else {
    const rule = path.join(dir, ".cursor", "rules", "agent-memory.mdc");
    writeAtomic(rule, `---\ndescription: Long-term memory (agent-memory)\nalwaysApply: true\n---\n${block()}\n`);
    e.created.push(rule);
    const mcp = path.join(dir, ".cursor", "mcp.json");
    if (addServer(mcp)) e.created.push(mcp);
    e.mcp = mcp;
  }
  return { entry: e, notes };
}

// ---------- setup / uninstall ----------
export interface SetupOptions {
  tools: Tool[]; scope: Scope; dir?: string; from?: string;
  sync?: { mode: "off" | "manual" | "auto"; remote?: string }; schedule?: boolean;
}

export function setup(o: SetupOptions): string[] {
  const log: string[] = [];
  if (o.from) { cloneInto(o.from); log.push(`memory downloaded from ${o.from}`); }
  fs.mkdirSync(memHome(), { recursive: true });
  for (const [file, tpl] of [["memory.config.yaml", TEMPLATE_CONFIG], ["policy.md", path.join(PKG_DIR, "templates", "policy.md")]] as const)
    if (!fs.existsSync(inHome(file))) fs.copyFileSync(tpl, inHome(file));
  for (const d of ["global", "projects", "apps", "stats"]) fs.mkdirSync(inHome(d), { recursive: true });
  ensureRepo();
  log.push(`memory folder ready (${memHome()})`);

  if (o.sync) {
    setConfigValue("sync.mode", o.sync.mode);
    if (o.sync.remote) { setConfigValue("sync.remote", o.sync.remote); setRemote(o.sync.remote); }
    if (o.sync.mode !== "off") log.push(`backup: ${o.sync.remote || loadConfig().sync.remote} (${o.sync.mode})`);
  }
  const claudePath = spawnSync("which", ["claude"], { encoding: "utf8" }).stdout?.trim();
  if (claudePath && loadConfig().llm.command === "claude") setConfigValue("llm.command", claudePath); // scheduler has a short PATH

  const state = readState();
  const dir = path.resolve(o.dir ?? process.cwd());
  for (const tool of o.tools) {
    const { entry, notes } = tool === "claude" ? installClaude(o.scope, dir) : installCursor(o.scope, dir);
    const prev = state.installs.find((x) => x.tool === tool && x.scope === o.scope && x.dir === entry.dir);
    if (prev) { // re-running setup must not forget what the first run created
      entry.created = [...new Set([...prev.created, ...entry.created])];
      entry.agentsImport ??= prev.agentsImport;
    }
    state.installs = state.installs.filter((x) => x !== prev);
    state.installs.push(entry);
    log.push(`${tool === "claude" ? "Claude Code" : "Cursor"} connected (${o.scope === "user" ? "all projects" : dir})`, ...notes.map((n) => `  note: ${n}`));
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
    for (const f of e.created) {
      if (!fs.existsSync(f)) continue;
      if (f.endsWith(".mdc")) fs.rmSync(f);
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
