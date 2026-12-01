import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import * as mem from "./core/memory.js";
import { ask } from "./core/router.js";
import { policyText } from "./core/policy.js";
import * as board from "./board.js";
import { chooseProject } from "./core/scope.js";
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

  // A note can be named as id, name or query: agents mix these up (recall takes "query"), so all three are accepted.
  const noteRef = { id: z.string().optional().describe("note id or name, from memory_recall"), name: z.string().optional(), query: z.string().optional() };
  const refOf = (a: { id?: string; name?: string; query?: string }) => {
    const r = (a.id ?? a.name ?? a.query ?? "").trim();
    if (!r) throw new Error("give the note's id (or name), as shown by memory_recall");
    return r;
  };

  s.registerTool("memory_open", {
    description: "Full text of one note by id or name (from memory_recall).",
    inputSchema: { ...noteRef, project_dir: dirArg },
  }, (a) => run(() => { const r = mem.open(refOf(a), cwd(a.project_dir)); if (!r) throw new Error("not found"); return (r.note ? r.note + "\n\n" : "") + r.text; }));

  s.registerTool("memory_save", {
    description: `Save one lasting fact, lesson or decision. If a similar note exists you get "similar_exists": save again with that note's name to update it, instead of creating a duplicate.
scope (required, you decide from what the note says): "global" = true in any repo (e.g. how a library or tool behaves; no project names, paths or values), "project" = only this project (its rules, design, names, values). A mixed note is saved as two.
type: fact | lesson | decision (decision needs fields.reason) | any type from memory.config.yaml.
POLICY:\n${policyText()}`,
    inputSchema: {
      summary: z.string().describe("one line"), body: z.string().optional(), name: z.string().optional().describe("reuse an existing name to update"),
      type: z.string().optional(), scope: z.enum(["global", "project"]).describe("global = true in any repo; project = only this project"), tags: z.array(z.string()).optional(),
      fields: z.record(z.string(), z.any()).optional().describe("extra fields for the type, e.g. {reason: '...'}"),
      force: z.boolean().optional().describe("keep both even if a similar note exists"),
      code: z.array(z.string()).optional().describe("code this note is about (Class.method, file.ts, /api/route): it comes up with that code and is flagged when the code changes. Code named in the text is linked automatically."),
      project_dir: dirArg,
    },
  }, (a) => run(() => mem.save({ ...a, cwd: cwd(a.project_dir) })));

  s.registerTool("memory_project_use", {
    description: "Choose the project memory for a folder that is not in a git repo and has no project file (ask the user first): a new or existing project name, or none = global only. Remembered for that folder.",
    inputSchema: { name: z.string().optional().describe("project name, new or existing; omit for global only"), project_dir: dirArg },
  }, (a) => run(async () => {
    const id = chooseProject(cwd(a.project_dir), a.name ?? null);
    const next = id ? (await import("./graph/hook.js")).graphKindQuestion(cwd(a.project_dir), "now") : null;
    return (id ? `this folder now uses project memory "${id}" (with global)` : "this folder now uses global memory only") + (next ? `\n\n${next}` : "");
  }));

  s.registerTool("memory_projects", {
    description: "The projects memory knows (id, notes, recipes, team runs). Use an id as scope projects/<id> to look at another project's memory.",
    inputSchema: { project_dir: dirArg },
  }, (a) => run(() => mem.projects(cwd(a.project_dir))));

  s.registerTool("memory_feedback", {
    description: "Report whether a note helped (success) or was wrong (fail). This is how memory learns which notes to trust.",
    inputSchema: { ...noteRef, outcome: z.enum(["success", "fail"]), project_dir: dirArg },
  }, (a) => run(() => mem.feedback(refOf(a), a.outcome, cwd(a.project_dir))));

  s.registerTool("memory_forget", {
    description: "Delete a note that is wrong or obsolete.",
    inputSchema: { ...noteRef, project_dir: dirArg },
  }, (a) => run(() => mem.forget(refOf(a), cwd(a.project_dir))));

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

  s.registerTool("team_path", {
    description: "The folder for a team run's working files (multi-agent work), in this project (created if missing).",
    inputSchema: { run: z.string(), project_dir: dirArg },
  }, (a) => run(() => board.runPath(a.run, cwd(a.project_dir))));

  s.registerTool("team_runs", {
    description: "This project's team runs: id, done or in progress, run folder.",
    inputSchema: { project_dir: dirArg },
  }, (a) => run(() => board.runs(cwd(a.project_dir))));

  // ---------- code graph ----------
  const g = () => import("./graph/index.js");
  const sys = z.boolean().optional().describe("ask the joined graph of the whole system this project is a part of");
  s.registerTool("graph_status", {
    description: "Code graph of this folder: built or not, fresh or stale, size, the parts of a folder of several projects, errors.",
    inputSchema: { project_dir: dirArg },
  }, (a) => run(async () => (await g()).status(cwd(a.project_dir))));
  s.registerTool("graph_overview", {
    description: "The architecture of this project (or system) in a few lines: parts, areas of the code, how areas depend on each other, the API between parts. Read it before planning a change that spans several areas.",
    inputSchema: { system: sys, project_dir: dirArg },
  }, (a) => run(async () => (await g()).askGraph(cwd(a.project_dir), "overview", [], {}, !!a.system).text));
  s.registerTool("graph_api", {
    description: "Endpoints between the parts of a system: method + route, the client code (e.g. mobile/web) that calls it, and the server handler that serves it. Use to trace a request from the app to the backend.",
    inputSchema: { system: sys, project_dir: dirArg },
  }, (a) => run(async () => (await g()).askGraph(cwd(a.project_dir), "api", [], {}, !!a.system).text));
  s.registerTool("graph_pr_impact", {
    description: "Impact of a change before it is merged: the code this branch (vs base, uncommitted work included) or GitHub PR changes, everything that depends on it (across parts of a system), hubs touched, tests to run. Use when reviewing a PR or before committing a risky change.",
    inputSchema: { base: z.string().optional().describe("branch to compare with (default: the remote's default branch)"), pr: z.number().int().optional().describe("GitHub PR number (needs gh)"), depth: z.number().int().optional(), project_dir: dirArg },
  }, (a) => run(async () => (await (await import("./graph/impact.js")).prImpact(cwd(a.project_dir), { base: a.base, pr: a.pr, depth: a.depth })).text));
  s.registerTool("graph_notes", {
    description: "Notes linked to code, and which may be out of date because that code changed or disappeared since the note was written.",
    inputSchema: { project_dir: dirArg },
  }, (a) => run(async () => (await import("./graph/notelinks.js")).notesReport(cwd(a.project_dir))));
  s.registerTool("graph_feedback", {
    description: "Say how a graph answer went (its id is under each answer of graph_query, graph_path, graph_explain, graph_affected): useful, dead_end, or wrong with what was right. Useful code ranks higher in later answers; a correction should be saved as a note linked to that code.",
    inputSchema: { answer_id: z.string(), outcome: z.enum(["useful", "dead_end", "wrong"]), note: z.string().optional().describe("for wrong: what was right"), system: sys, project_dir: dirArg },
  }, (a) => run(async () => { const m = await g(); const fb = await import("./graph/feedback.js"); return fb.recordFeedback(m.graphFor(cwd(a.project_dir), !!a.system).file, a.answer_id, a.outcome, a.note); }));
  s.registerTool("graph_query", {
    description: "Ask the code graph a structure question (how components connect, how a request flows, where X is handled). Use before grepping or reading many files.",
    inputSchema: { question: z.string(), budget: z.number().int().optional().describe("answer size in tokens (default 2000)"), depth: z.number().int().optional(), system: sys, project_dir: dirArg },
  }, (a) => run(async () => (await g()).askGraph(cwd(a.project_dir), "query", [a.question], { budget: a.budget, depth: a.depth }, !!a.system).text));
  s.registerTool("graph_path", {
    description: "Shortest path between two code elements (functions, classes, files, API routes) in the code graph: how A reaches B, following calls first. A name with several matches (login) is fine: every match is tried and the shortest path wins; the answer says which one was used.",
    inputSchema: { from: z.string(), to: z.string(), system: sys, project_dir: dirArg },
  }, (a) => run(async () => (await g()).askGraph(cwd(a.project_dir), "path", [a.from, a.to], {}, !!a.system).text));
  s.registerTool("graph_affected", {
    description: "What depends on a code element (callers, importers, across parts in a system): the blast radius of changing it.",
    inputSchema: { name: z.string(), depth: z.number().int().optional(), system: sys, project_dir: dirArg },
  }, (a) => run(async () => (await g()).askGraph(cwd(a.project_dir), "affected", [a.name], { depth: a.depth }, !!a.system).text));
  s.registerTool("graph_explain", {
    description: "One code element and its most connected neighbours, from the code graph.",
    inputSchema: { name: z.string(), system: sys, project_dir: dirArg },
  }, (a) => run(async () => (await g()).askGraph(cwd(a.project_dir), "explain", [a.name], {}, !!a.system).text));
  s.registerTool("graph_build", {
    description: "Build or update this folder's code graph now (only what changed). A folder of several projects needs the user's answer first (mem graph detect).",
    inputSchema: { all: z.boolean().optional().describe("also every project of a workspace"), project_dir: dirArg },
  }, (a) => run(async () => (await g()).build(cwd(a.project_dir), { all: !!a.all })));

  await s.connect(new StdioServerTransport());
}
