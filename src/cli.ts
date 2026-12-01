#!/usr/bin/env node
import { parseArgs } from "node:util";
import fs from "node:fs";
import * as mem from "./core/memory.js";
import { ask, type Mode } from "./core/router.js";
import { policyText } from "./core/policy.js";
import { reindex } from "./core/search-index.js";
import { compact } from "./core/stats.js";
import * as board from "./board.js";
import { applyDream, discardDream, dream, pendingDreams, scheduledRun } from "./dreamer.js";
import { describe, findRecipe, getRecipe, listRecipes, recipeId, recipeStats, recordResult, saveRecipe } from "./recipes/registry.js";
import path from "node:path";
import { instructionsText, setup, uninstall, type Scope, type Tool } from "./setup/install.js";
import { status } from "./setup/status.js";
import { sync } from "./setup/sync.js";
import { loadConfig } from "./core/config.js";
import { inHome } from "./core/paths.js";
import { chooseProject, findProject, SCOPE_NEEDED } from "./core/scope.js";

const HELP = `mem: portable long-term memory for AI agents

Setup (you):
  mem setup                      connect Claude Code / Cursor, as set in templates/memory.config.yaml (setup:)
  mem setup --from <git-url>     same, on another computer, with your memory backup
  mem setup --no-mcp             when your company blocks MCP: the AI uses the mem command instead
  mem status                     what is stored, connected, scheduled
  mem dream [show|apply|discard <id>]   run the cleanup now / review / apply / drop a proposal
  mem sync                       backup now (git)
  mem uninstall                  disconnect everything (notes are kept)

Used by agents and workflows:
  mem index                      overview of memory for this folder
  mem recall "<query>"           search (summaries only)
  mem open <id>                  full note
  mem save --scope global|project --summary "..." [--body ..] [--type fact|lesson|decision] [--name ..] [--tags a,b] [--field k=v] [--code <name>]
                                 (also: mem save --scope .. "summary" ["details"]); global = true in any repo, project = only this one
  mem feedback <id> success|fail
  mem forget <id>
  mem ask "<question>"           memory first, then documents (vector DB)
  mem recipe find|get|save|result|list   saved scripts for repeated tasks (stored here, run by you)
  mem team path --run <id>       the folder for a team run's working files, in this project (created if missing)
  mem team runs                  this project's team runs
  mem project                    which project memory this folder uses, and why
  mem project use <name>|--none  choose it for a folder without git or a project file (new or existing name; --none = global only)
  mem project kind system|workspace|mixed [--group a,b ..]   for a folder (not a git repo) holding several projects: one product, separate projects, or groups (ask the user)
  mem projects                   the projects memory knows, to look at another one: --scope projects/<id> or --dir <its folder>
  mem policy | mem instructions [--cli]   the rules agents follow

Code graph (codegraph: in the config; built in, parses code locally):
  mem graph [status]             this folder's graph: fresh or stale, size, parts, errors
  mem graph overview             the architecture in a few lines: parts, areas, how areas depend on each other
  mem graph api                  endpoints between parts: method + route, the client code calling it, the handler serving it
  mem graph feedback <id> useful|dead_end|wrong [--note ".."]   how a graph answer went (ids are under each answer); ranks future answers
  mem graph lessons              what feedback taught: good starting points, dead ends, corrections
  mem graph notes                notes linked to code, and which may be out of date because that code changed or is gone
  mem graph pr [base] [--pr N]   impact of this branch (vs base, uncommitted work included) or GitHub PR N: what changed, what depends on it, tests to run
  mem graph build [--force] [--all]   build or update it (only what changed); --all = every project of a workspace too
  mem graph query "<question>" [--budget N] [--depth N]   walk the graph for a question
  mem graph path A B [--open]    how A reaches B (a name with several matches: the shortest one); --open draws it
  mem graph explain X            X and its neighbours
  mem graph affected X [--depth N]   what depends on X    mem graph hubs [--top N] | cycles
  mem graph open [--print]       open the interactive graph (a workspace: its map)
  mem graph detect               a folder of several projects: the links found between them, and how to record the user's answer
  mem graph clear                remove this folder's graph (rebuilt on demand)
  --system: ask / open the joined graph of the system this project is a part of
`;

const listOpt = (v: unknown) => (v === undefined ? [] : Array.isArray(v) ? v.map(String) : [String(v)]);
const kv = (v: unknown) => Object.fromEntries(listOpt(v).map((s) => { const i = s.indexOf("="); if (i < 1) throw new Error(`expected key=value, got "${s}"`); return [s.slice(0, i), s.slice(i + 1)]; }));
const print = (x: unknown) => console.log(typeof x === "string" ? x : JSON.stringify(x, null, 2));

const SAVE_USAGE = `usage: mem save --scope global|project --summary "one line" [--body "details"] [--type fact|lesson|decision --reason "why"] [--name short-name] [--dir <project folder>]
  (also accepted: mem save global|project "one line" ["details"])
  ${SCOPE_NEEDED}`;

/** Accept the forms agents commonly guess, so a save works on the first try:
 *  --title = --summary; --text/--content/--value/--note = --body; --kind = --type;
 *  positional text: an optional short-name first (no spaces), then the summary (if missing), then the body. */
function saveArgs(v: Record<string, any>, positionals: string[]): Record<string, any> {
  const out = { ...v };
  out.summary ??= v.title;
  out.body ??= v.text ?? v.content ?? v.value ?? v.note;
  out.type ??= v.kind;
  out.scope ??= v.drawer;
  const pos = positionals.map((p) => p.trim()).filter(Boolean);
  if (!out.scope && /^(global|project)$/.test(pos[0] ?? "")) out.scope = pos.shift(); // mem save global "text"
  if (!out.name && pos.length > 1 && !/\s/.test(pos[0])) out.name = pos.shift()!.split("/").pop();
  const text = pos.join("\n\n");
  if (!text) return out;
  if (!out.summary) {
    const first = text.split(/(?<=[.!?])\s|\n/)[0].trim();
    out.summary = first.length <= 160 ? first : `${first.slice(0, 157)}...`;
    if (text !== out.summary) out.body ??= text;
  } else {
    out.body = out.body ? `${out.body}\n\n${text}` : text;
  }
  return out;
}

function opts(argv: string[], options: Record<string, { type: "string" | "boolean"; multiple?: boolean; short?: string }>): { values: Record<string, any>; positionals: string[] } {
  return parseArgs({ args: argv, options: { ...options, json: { type: "boolean" }, dir: { type: "string" } }, allowPositionals: true, strict: true }) as any;
}

async function main(argv: string[]) {
  const [cmd, ...rest] = argv;
  switch (cmd) {
    case undefined: case "help": case "--help": case "-h": return print(HELP);

    // ---------- setup ----------
    case "setup": {
      const { values: v } = opts(rest, { tools: { type: "string" }, scope: { type: "string" }, sync: { type: "string" }, "sync-mode": { type: "string" },
        from: { type: "string" }, "no-schedule": { type: "boolean" }, "no-mcp": { type: "boolean" }, yes: { type: "boolean", short: "y" } });
      // No questions: values come from templates/memory.config.yaml (setup: and sync:), flags override them.
      const cfg = loadConfig();
      const tools = (v.tools ? String(v.tools).split(",") : cfg.setup.tools).map((s) => String(s).trim()) as Tool[];
      const scope = (v.scope ?? cfg.setup.scope) as Scope;
      const syncOpt: { mode: "off" | "manual" | "auto"; remote?: string } | undefined =
        v.sync ? { mode: (v["sync-mode"] ?? "auto") as "auto" | "manual", remote: String(v.sync) } : undefined;
      for (const t of tools) if (t !== "claude" && t !== "cursor") throw new Error(`unknown tool "${t}" (claude, cursor)`);
      if (scope !== "user" && scope !== "project") throw new Error(`scope must be user or project (setup.scope or --scope)`);
      const log = setup({ tools, scope, dir: v.dir as string | undefined, from: v.from as string | undefined, sync: syncOpt,
        schedule: !v["no-schedule"] && cfg.setup.schedule !== false, mcp: !v["no-mcp"] && cfg.setup.mcp !== false });
      return print(log.map((l) => (l.startsWith("  ") ? l : `✔ ${l}`)).join("\n") + "\nDone. Your AI tools now have memory. Check anytime with: mem status");
    }
    case "status": return print(status());
    case "uninstall": {
      const { values: v } = opts(rest, { tools: { type: "string" }, scope: { type: "string" } });
      return print(uninstall({ tools: v.tools ? (String(v.tools).split(",") as Tool[]) : undefined, scope: v.scope as Scope | undefined }).join("\n"));
    }
    case "sync": return print(sync().message);
    case "policy": return print(policyText());
    case "instructions": { const { values: v } = opts(rest, { cli: { type: "boolean" } }); return print(instructionsText(!!v.cli)); }
    case "reindex": return print(reindex());
    case "compact": return print(compact());
    case "mcp": { const { startMcp } = await import("./mcp.js"); return startMcp(); }
    case "hook": { const { runHook } = await import("./hooks.js"); return runHook(); } // called by Claude Code hooks, reads JSON on stdin
    case "cron": {
      const job = rest[0];
      const stamp = new Date().toISOString();
      if (job === "dream") return print({ at: stamp, ...scheduledRun() });
      if (job === "sync") { if (loadConfig().sync.mode !== "auto") return print({ at: stamp, skipped: "sync mode is not auto" }); return print({ at: stamp, sync: sync().message }); }
      throw new Error("usage: mem cron dream|sync");
    }
    case "dream": {
      const [sub, id] = rest;
      if (!sub) { const d = dream(); return print(d.report ?? d.summary); }
      const pick = id ?? pendingDreams().pop();
      if (!pick) throw new Error("no cleanup proposal waiting");
      if (sub === "show") return print(fs.readFileSync(inHome(".dreams", pick, "report.md"), "utf8"));
      if (sub === "apply") return print(applyDream(pick));
      if (sub === "discard") return print(discardDream(pick));
      throw new Error("usage: mem dream [show|apply|discard <id>]");
    }

    // ---------- memory ----------
    case "index": { const { values: v } = opts(rest, {}); return print(mem.index(v.dir as string | undefined)); }
    case "project": {
      const { values: v, positionals: [sub, name] } = opts(rest, { none: { type: "boolean" }, group: { type: "string", multiple: true }, clear: { type: "boolean" } });
      const dir = (v.dir as string | undefined) ?? process.cwd();
      if (sub === "kind") {
        const { chooseKind } = await import("./graph/index.js");
        return print(chooseKind(dir, v.clear ? "clear" : (name as any), listOpt(v.group).map((g) => g.split(",").map((x) => x.trim()).filter(Boolean))));
      }
      if (sub === "use") {
        if (!name && !v.none) throw new Error("usage: mem project use <name> | mem project use --none");
        const id = chooseProject(dir, v.none ? null : String(name));
        // a folder of several projects: the next question (system / workspace / mixed) comes right away, in the same turn
        const next = id ? (await import("./graph/hook.js")).graphKindQuestion(dir, "now") : null;
        return print((id ? `this folder now uses project memory "${id}" (with global)` : "this folder now uses global memory only") + (next ? `\n\n${next}` : ""));
      }
      if (sub) throw new Error("usage: mem project [use <name>|--none] | mem project kind system|workspace|mixed [--group a,b]");
      const f = findProject(dir);
      const why = { env: "set by MEM_PROJECT", chosen: "chosen for this folder", folder: "found from git / project file" };
      return print(f?.id ? `project "${f.id}" (${why[f.how]} at ${f.root})` : f ? `global only (${why[f.how]} at ${f.root})` : "no project: global only (mem project use <name> to choose one)");
    }
    case "projects": {
      const { values: v } = opts(rest, {});
      const ps = mem.projects(v.dir as string | undefined);
      return print(v.json ? ps : ps.map((p) => `${p.id}${p.current ? "  (this folder)" : ""}   notes ${p.notes} · recipes ${p.recipes} · team runs ${p.runs}`).join("\n") ||
        "(no projects in memory yet)");
    }
    case "recall": {
      const { values: v, positionals } = opts(rest, { scope: { type: "string" }, type: { type: "string" }, k: { type: "string" } });
      const hits = mem.recall(positionals.join(" "), { cwd: v.dir as string | undefined, scope: v.scope as string | undefined, type: v.type as string | undefined, k: v.k ? Number(v.k) : undefined });
      return print(v.json ? hits : mem.formatHits(hits));
    }
    case "open": {
      const { values: v, positionals } = opts(rest, {});
      const r = mem.open(positionals[0] ?? "", v.dir as string | undefined);
      if (!r) throw new Error(`note not found: ${positionals[0]}`);
      return print(v.json ? r : (r.note ? `(${r.note})\n` : "") + r.text);
    }
    case "save": {
      if (rest.includes("--help") || rest.includes("-h")) return print(SAVE_USAGE);
      let parsed;
      try {
        parsed = opts(rest, { summary: { type: "string" }, body: { type: "string" }, name: { type: "string" }, type: { type: "string" },
          scope: { type: "string" }, tags: { type: "string" }, field: { type: "string", multiple: true }, force: { type: "boolean" }, expires: { type: "string" },
          // names agents often guess
          reason: { type: "string" }, code: { type: "string", multiple: true }, title: { type: "string" }, text: { type: "string" }, content: { type: "string" }, value: { type: "string" }, note: { type: "string" }, kind: { type: "string" }, drawer: { type: "string" } });
      } catch (e) { throw new Error(`${(e as Error).message}\n${SAVE_USAGE}`); }
      const v = saveArgs(parsed.values, parsed.positionals);
      if (!v.summary) throw new Error(`nothing to save\n${SAVE_USAGE}`);
      if (!v.scope) throw new Error(`${SCOPE_NEEDED}\n${SAVE_USAGE}`);
      return print(mem.save({ summary: String(v.summary), body: v.body as string | undefined, name: v.name as string | undefined, type: v.type as string | undefined,
        scope: v.scope as string | undefined, tags: v.tags ? String(v.tags).split(",").map((s) => s.trim()).filter(Boolean) : undefined,
        fields: { ...kv(v.field), ...(v.reason ? { reason: String(v.reason) } : {}) }, code: listOpt(v.code), force: !!v.force, expires: v.expires as string | undefined, cwd: v.dir as string | undefined }));
    }
    case "feedback": {
      const { values: v, positionals: [id, outcome] } = opts(rest, {});
      if (outcome !== "success" && outcome !== "fail") throw new Error("usage: mem feedback <id> success|fail");
      return print(mem.feedback(id, outcome, v.dir as string | undefined));
    }
    case "forget": { const { values: v, positionals } = opts(rest, {}); return print(mem.forget(positionals[0], v.dir as string | undefined)); }
    case "ask": {
      const { values: v, positionals } = opts(rest, { mode: { type: "string" } });
      return print(await ask(positionals.join(" "), (v.mode ?? "auto") as Mode, v.dir as string | undefined));
    }

    // ---------- recipes ----------
    case "recipe": {
      const [sub, ...r] = rest;
      const { values: v, positionals } = opts(r, { goal: { type: "string" }, url: { type: "string" }, script: { type: "string" }, runtime: { type: "string" },
        name: { type: "string" }, scope: { type: "string" }, input: { type: "string", multiple: true }, secret: { type: "string", multiple: true },
        check: { type: "string", multiple: true }, "side-effects": { type: "boolean" }, reason: { type: "string" }, note: { type: "string" } });
      const dir = v.dir as string | undefined;
      if (sub === "find") {
        if (!v.goal) throw new Error("--goal is required");
        const f = findRecipe(String(v.goal), v.url as string | undefined, dir);
        return print(f ? { found: true, ...describe(f.recipe), match: Math.round(f.score * 100) / 100 } : { found: false });
      }
      if (sub === "get") {
        const rec = getRecipe(positionals[0] ?? "", dir);
        if (!rec) throw new Error(`recipe not found: ${positionals[0]}`);
        return print(describe(rec));
      }
      if (sub === "result") {
        const [id, outcome] = positionals;
        if (outcome !== "success" && outcome !== "fail") throw new Error("usage: mem recipe result <id> success|fail [--note \"...\"]");
        return print(recordResult(id, outcome === "success", dir, v.note as string | undefined));
      }
      if (sub === "save") {
        if (!v.goal || !v.script) throw new Error("--goal and --script are required");
        const s = saveRecipe({ goal: String(v.goal), code: fs.readFileSync(String(v.script), "utf8"), ext: path.extname(String(v.script)),
          runtime: v.runtime as string | undefined, name: v.name as string | undefined, scope: v.scope as string | undefined, url: v.url as string | undefined,
          inputs: kv(v.input), secrets: kv(v.secret), success_check: listOpt(v.check),
          side_effects: v["side-effects"] ? true : undefined, reason: v.reason as string | undefined, cwd: dir });
        return print({ id: recipeId(s.recipe), version: s.version, created: s.created, script: describe(s.recipe).script });
      }
      if (sub === "list") return print(listRecipes().map((x) => ({ id: recipeId(x), goal: x.goal, version: x.current_version, runtime: x.runtime, ...recipeStats(x) })));
      throw new Error("usage: mem recipe find|get|save|result|list");
    }

    // ---------- code graph ----------
    case "graph": {
      const g = await import("./graph/index.js");
      const [sub = "status", ...r] = rest;
      const { values: v, positionals: p } = opts(r, { force: { type: "boolean" }, all: { type: "boolean" }, system: { type: "boolean" }, print: { type: "boolean" },
        quiet: { type: "boolean" }, directed: { type: "boolean" }, open: { type: "boolean" }, pr: { type: "string" }, note: { type: "string" }, budget: { type: "string" }, depth: { type: "string" }, top: { type: "string" }, relation: { type: "string", multiple: true } });
      const dir = (v.dir as string | undefined) ?? process.cwd();
      const sys = !!v.system;
      const answer = (r: { text: string; code: number }) => { if (r.code) process.exitCode = r.code; return print(r.text); };
      switch (sub) {
        case "status": return print(g.status(dir));
        case "build": return print(await g.build(dir, { force: !!v.force, all: !!v.all }));
        case "detect": {
          const t = g.resolve(dir);
          if (t.kind !== "container") return v.quiet ? undefined : print(`${t.root} is one project (git repo or project file): one graph, nothing to decide`);
          const { describeDetection, kindOptions } = await import("./graph/detect.js");
          const d = g.runDetect(t.root, t.store);
          return v.quiet ? undefined : print(v.json ? d : `${describeDetection(d)}${t.choice ? `
Decided: ${t.choice.kind}` : ""}
Record the user's answer:
${kindOptions(d)}`);
        }
        case "query": if (!p.length) throw new Error('usage: mem graph query "<question>"');
          return answer(g.askGraph(dir, "query", [p.join(" ")], { budget: v.budget, depth: v.depth }, sys));
        case "path": if (p.length !== 2) throw new Error("usage: mem graph path A B [--open] [--directed]");
          return answer(g.askGraph(dir, "path", p, { directed: !!v.directed, open: !!v.open, print: !!v.print }, sys));
        case "explain": if (!p.length) throw new Error("usage: mem graph explain X");
          return answer(g.askGraph(dir, "explain", [p.join(" ")], { all: !!v.all }, sys));
        case "affected": if (!p.length) throw new Error("usage: mem graph affected X [--depth N]");
          return answer(g.askGraph(dir, "affected", [p.join(" ")], { depth: v.depth, relation: v.relation }, sys));
        case "hubs": return answer(g.askGraph(dir, "god-nodes", [], { top: v.top }, sys));
        case "overview": return answer(g.askGraph(dir, "overview", [], { top: v.top }, sys));
        case "pr": case "impact": {
          const { prImpact } = await import("./graph/impact.js");
          return answer(await prImpact(dir, { base: p[0], pr: v.pr ? Number(v.pr) : undefined, depth: v.depth ? Number(v.depth) : undefined }));
        }
        case "api": return answer(g.askGraph(dir, "api", [], {}, sys));
        case "notes": return print((await import("./graph/notelinks.js")).notesReport(dir));
        case "feedback": case "lessons": {
          const fb = await import("./graph/feedback.js");
          const file = g.graphFor(dir, sys).file;
          if (sub === "lessons") return print(fb.lessons(file));
          if (p.length < 2) throw new Error('usage: mem graph feedback <answer id> useful|dead_end|wrong [--note "what was right"]');
          return print(fb.recordFeedback(file, p[0], p[1] as any, v.note as string | undefined));
        }
        case "cycles": return answer(g.askGraph(dir, "cycles", [], { top: v.top }, sys));
        case "open": return print(g.openGraph(dir, sys, !!v.print));
        case "clear": return print(g.clear(dir));
        default: throw new Error("usage: mem graph [status|overview|api|pr|notes|feedback|lessons|build|query|path|explain|affected|hubs|cycles|open|detect|clear]");
      }
    }

    // ---------- team runs ----------
    case "team": case "board": {
      const [sub, ...r] = rest;
      const { values: v } = opts(r, { run: { type: "string" } });
      const cwd = (v.dir as string | undefined) ?? process.cwd(); // runs live inside this folder's project
      if (sub === "runs") {
        const rs = board.runs(cwd);
        return print(v.json ? rs : rs.map((r) => `${r.run}  ${r.done ? "done" : "in progress"}  changed ${r.changed}\n  ${r.path}`).join("\n") || "(no team runs in this project)");
      }
      if (sub === "path") {
        if (!v.run) throw new Error("--run <team run id> is required");
        return print(board.runPath(String(v.run), cwd));
      }
      throw new Error("usage: mem team path --run <id> | mem team runs");
    }
    default: throw new Error(`unknown command "${cmd}". Run: mem help`);
  }
}

main(process.argv.slice(2)).catch((e) => { console.error(`error: ${e.message}`); process.exit(2); });
