import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import * as mem from "./core/memory.js";
import { ask } from "./core/router.js";
import { policyText } from "./core/policy.js";
import * as board from "./board.js";
import { describe, findRecipe, getRecipe, recordResult, saveRecipe } from "./recipes/registry.js";

/** MCP server: the same memory actions as the CLI, for Claude Code, Cursor and any MCP client. */
export async function startMcp() {
  const s = new McpServer({ name: "agent-memory", version: "0.1.0" });
  const text = (x: unknown) => ({ content: [{ type: "text" as const, text: typeof x === "string" ? x : JSON.stringify(x, null, 2) }] });
  const run = async (f: () => unknown) => { try { return text(await f()); } catch (e: any) { return { ...text(`error: ${e.message}`), isError: true }; } };
  const cwd = (dir?: string) => dir ?? process.cwd();
  const dirArg = z.string().optional().describe("Project folder you are working in (decides the project scope). Default: server's folder.");

  s.registerTool("memory_index", {
    description: "Overview of long-term memory for the current scopes: one line per note, best first. Call at the start of a task.",
    inputSchema: { project_dir: dirArg },
  }, (a) => run(() => mem.index(cwd(a.project_dir))));

  s.registerTool("memory_recall", {
    description: "Search long-term memory (global + this project; if nothing is found, other projects, marked as such). Returns note summaries. Open a note only if a summary looks relevant. To look at one other project on purpose: scope projects/<id> (see memory_projects).",
    inputSchema: { query: z.string(), scope: z.string().optional(), type: z.string().optional(), k: z.number().int().optional(), project_dir: dirArg },
  }, (a) => run(() => mem.formatHits(mem.recall(a.query, { cwd: cwd(a.project_dir), scope: a.scope, type: a.type, k: a.k }))));

  s.registerTool("memory_open", {
    description: "Full text of one note by id or name (from memory_recall).",
    inputSchema: { id: z.string(), project_dir: dirArg },
  }, (a) => run(() => { const r = mem.open(a.id, cwd(a.project_dir)); if (!r) throw new Error("not found"); return (r.note ? r.note + "\n\n" : "") + r.text; }));

  s.registerTool("memory_save", {
    description: `Save one lasting fact, lesson or decision. If a similar note exists you get "similar_exists": save again with that note's name to update it, instead of creating a duplicate.
scope: "project" (this repo, default) or "global" (true in every project, with no project names, paths or values; a mixed note is saved as two). Outside a git repo pass project_dir, or ask the user which project.
type: fact | lesson | decision (decision needs fields.reason) | any type from memory.config.yaml.
POLICY:\n${policyText()}`,
    inputSchema: {
      summary: z.string().describe("one line"), body: z.string().optional(), name: z.string().optional().describe("reuse an existing name to update"),
      type: z.string().optional(), scope: z.string().optional(), tags: z.array(z.string()).optional(),
      fields: z.record(z.string(), z.any()).optional().describe("extra fields for the type, e.g. {reason: '...'}"),
      force: z.boolean().optional().describe("keep both even if a similar note exists"), project_dir: dirArg,
    },
  }, (a) => run(() => mem.save({ ...a, cwd: cwd(a.project_dir) })));

  s.registerTool("memory_projects", {
    description: "The projects memory knows (id, notes, recipes, team runs). Use an id as scope projects/<id> to look at another project's memory.",
    inputSchema: { project_dir: dirArg },
  }, (a) => run(() => mem.projects(cwd(a.project_dir))));

  s.registerTool("memory_feedback", {
    description: "Report whether a note helped (success) or was wrong (fail). This is how memory learns which notes to trust.",
    inputSchema: { id: z.string(), outcome: z.enum(["success", "fail"]), project_dir: dirArg },
  }, (a) => run(() => mem.feedback(a.id, a.outcome, cwd(a.project_dir))));

  s.registerTool("memory_forget", {
    description: "Delete a note that is wrong or obsolete.",
    inputSchema: { id: z.string(), project_dir: dirArg },
  }, (a) => run(() => mem.forget(a.id, cwd(a.project_dir))));

  s.registerTool("memory_ask", {
    description: "Search memory first, and large documents (vector DB) when the question is about document content or memory has no good match.",
    inputSchema: { question: z.string(), mode: z.enum(["auto", "memory", "knowledge", "both"]).optional(), project_dir: dirArg },
  }, (a) => run(() => ask(a.question, a.mode ?? "auto", cwd(a.project_dir))));

  s.registerTool("recipe_find", {
    description: "Look for a saved working script for a repeated task (by goal and URL). Use before doing a browser/automation task step by step. Returns the script path, inputs, secrets (env names) and how to check success; run it yourself, then report with recipe_result.",
    inputSchema: { goal: z.string(), url: z.string().optional(), project_dir: dirArg },
  }, (a) => run(() => { const f = findRecipe(a.goal, a.url, cwd(a.project_dir)); return f ? { found: true, ...describe(f.recipe), match: Math.round(f.score * 100) / 100 } : { found: false }; }));

  s.registerTool("recipe_get", {
    description: "Details of one saved recipe: script path, runtime, inputs, secrets (env names), success check, side effects, track record.",
    inputSchema: { id: z.string(), project_dir: dirArg },
  }, (a) => run(() => { const r = getRecipe(a.id, cwd(a.project_dir)); if (!r) throw new Error("recipe not found"); return describe(r); }));

  s.registerTool("recipe_result", {
    description: "Report how running a saved recipe went (success or fail). If it failed, fix the script and save it again with recipe_save (new version). Never retry or repair a recipe with side_effects without asking the user.",
    inputSchema: { id: z.string(), outcome: z.enum(["success", "fail"]), note: z.string().optional().describe("short reason, e.g. the error"), project_dir: dirArg },
  }, (a) => run(() => recordResult(a.id, a.outcome === "success", cwd(a.project_dir), a.note)));

  s.registerTool("recipe_save", {
    description: "Save a WORKING script as a recipe (same name = new version, old versions kept). Read secrets from env variables in the script and list them in secrets; never put secret values in the script. Set side_effects for payments, deletes, submits.",
    inputSchema: {
      goal: z.string(), script_file: z.string().describe("path of the working script"), runtime: z.string().optional().describe("what runs it, e.g. playwright (default), bash, python"),
      name: z.string().optional().describe("reuse the name to save a new version"), url: z.string().optional(),
      checks: z.array(z.string()).optional().describe('how to verify success, e.g. "file report.csv exists with a month,total header"'),
      inputs: z.record(z.string(), z.string()).optional().describe("input name -> default value"), secrets: z.record(z.string(), z.string()).optional().describe("input name -> ENV variable name"),
      side_effects: z.boolean().optional(), scope: z.string().optional(), project_dir: dirArg,
    },
  }, (a) => run(async () => {
    const fs = await import("node:fs");
    const path = await import("node:path");
    const r = saveRecipe({ goal: a.goal, code: fs.readFileSync(a.script_file, "utf8"), ext: path.extname(a.script_file), runtime: a.runtime, name: a.name, url: a.url,
      scope: a.scope, inputs: a.inputs, secrets: a.secrets, success_check: a.checks, side_effects: a.side_effects, cwd: cwd(a.project_dir) });
    return { id: `${r.recipe.scope}/recipes/${r.recipe.name}`, version: r.version, created: r.created, script: describe(r.recipe).script };
  }));

  s.registerTool("board_path", {
    description: "The run folder of a team run in this project (created if missing): the team keeps the run's files (brief, backlog, reports) there.",
    inputSchema: { run: z.string(), project_dir: dirArg },
  }, (a) => run(() => board.runPath(a.run, cwd(a.project_dir))));

  s.registerTool("board_runs", {
    description: "This project's team runs: id, done or in progress, open board items, run folder.",
    inputSchema: { project_dir: dirArg },
  }, (a) => run(() => board.runs(cwd(a.project_dir))));

  s.registerTool("board_read", {
    description: "Read the team board (multi-agent work). Use for=<your role> and status=open before each step; since=<last id seen> to get only new posts.",
    inputSchema: { run: z.string(), for: z.string().optional(), kind: z.string().optional(), status: z.string().optional(), since: z.string().optional(), thread: z.string().optional(), limit: z.number().int().optional(), project_dir: dirArg },
  }, (a) => run(() => board.read(a.run, a, cwd(a.project_dir)).map(board.formatPost).join("\n") || "(no posts)"));

  s.registerTool("board_post", {
    description: "Post to the team board. kind: question | answer | issue | decision | lesson | task | note. to: a role or 'all'. reply_to: id of the post you answer.",
    inputSchema: { run: z.string(), role: z.string(), kind: z.string(), title: z.string(), body: z.string().optional(), to: z.string().optional(), reply_to: z.string().optional(), project_dir: dirArg },
  }, (a) => run(() => { const { project_dir, ...p } = a; return board.formatPost(board.post({ ...p, body: p.body ?? "" }, cwd(project_dir))); }));

  s.registerTool("board_close", {
    description: "Close a question, issue or task on the team board.",
    inputSchema: { run: z.string(), id: z.string(), role: z.string(), why: z.string().optional(), project_dir: dirArg },
  }, (a) => run(() => board.formatPost(board.close(a.run, a.id, a.role, a.why, cwd(a.project_dir)))));

  s.registerTool("board_promote", {
    description: "At the end of a team run: copy its decision and lesson posts into this project's memory as notes (safe to repeat).",
    inputSchema: { run: z.string(), project_dir: dirArg },
  }, (a) => run(() => board.promote(a.run, "project", cwd(a.project_dir))));

  await s.connect(new StdioServerTransport());
}
