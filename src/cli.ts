#!/usr/bin/env node
import { parseArgs } from "node:util";
import readline from "node:readline/promises";
import fs from "node:fs";
import * as mem from "./core/memory.js";
import { ask, type Mode } from "./core/router.js";
import { policyText } from "./core/policy.js";
import { reindex } from "./core/search-index.js";
import { compact } from "./core/stats.js";
import * as board from "./board.js";
import { applyDream, discardDream, dream, pendingDreams, scheduledRun } from "./dreamer.js";
import { findRecipe, getRecipe, listRecipes, recipeId, recipeStats, saveRecipe, type InputSpec } from "./recipes/registry.js";
import { parseCheck, runRecipe } from "./recipes/runner.js";
import { runTask } from "./recipes/run-task.js";
import { instructionsText, setup, uninstall, type Scope, type Tool } from "./setup/install.js";
import { status } from "./setup/status.js";
import { sync } from "./setup/sync.js";
import { loadConfig } from "./core/config.js";
import { inHome } from "./core/paths.js";

const HELP = `mem: portable long-term memory for AI agents

Setup (you):
  mem setup                      connect Claude Code / Cursor (asks a few questions)
  mem setup --from <git-url>     same, on another computer, with your memory backup
  mem status                     what is stored, connected, scheduled
  mem dream [show|apply|discard <id>]   run the cleanup now / review / apply / drop a proposal
  mem sync                       backup now (git)
  mem uninstall                  disconnect everything (notes are kept)

Used by agents and workflows:
  mem index                      overview of memory for this folder
  mem recall "<query>"           search (summaries only)
  mem open <id>                  full note
  mem save --summary "..." [--body ..] [--type fact|lesson|decision] [--scope global|project|app] [--name ..] [--tags a,b] [--field k=v]
  mem feedback <id> success|fail
  mem forget <id>
  mem ask "<question>"           memory first, then documents (vector DB)
  mem recipe find|run|save|list  saved scripts for repeated tasks
  mem run-task --goal ".." --url ..   replay a recipe, or let the LLM write/repair it
  mem board post|read|reply|close|thread|promote|archive --run <id>
  mem policy | mem instructions  the rules agents follow
`;

const listOpt = (v: unknown) => (v === undefined ? [] : Array.isArray(v) ? v.map(String) : [String(v)]);
const kv = (v: unknown) => Object.fromEntries(listOpt(v).map((s) => { const i = s.indexOf("="); if (i < 1) throw new Error(`expected key=value, got "${s}"`); return [s.slice(0, i), s.slice(i + 1)]; }));
const print = (x: unknown) => console.log(typeof x === "string" ? x : JSON.stringify(x, null, 2));

function opts(argv: string[], options: Record<string, { type: "string" | "boolean"; multiple?: boolean; short?: string }>): { values: Record<string, any>; positionals: string[] } {
  return parseArgs({ args: argv, options: { ...options, json: { type: "boolean" }, dir: { type: "string" } }, allowPositionals: true, strict: true }) as any;
}

async function askSetup(): Promise<{ tools: Tool[]; scope: Scope; sync?: { mode: "off" | "manual" | "auto"; remote?: string } }> {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const q = async (text: string, def: string) => ((await rl.question(`? ${text} [${def}] `)).trim() || def);
  const tools = (await q("Which tools do you use? (claude, cursor, or both: claude,cursor)", "claude,cursor")).split(",").map((s) => s.trim()) as Tool[];
  const scope = ((await q("Apply to all your projects (user) or only this folder (project)?", "user")) === "project" ? "project" : "user") as Scope;
  const remote = await q("Back up memory to a private git repo? Paste its URL, or leave empty for no backup", "");
  let sync: { mode: "off" | "manual" | "auto"; remote?: string } | undefined;
  if (remote) sync = { mode: (await q("Sync automatically every day (auto) or only when you run mem sync (manual)?", "auto")) === "manual" ? "manual" : "auto", remote };
  rl.close();
  return { tools, scope, sync };
}

async function main(argv: string[]) {
  const [cmd, ...rest] = argv;
  switch (cmd) {
    case undefined: case "help": case "--help": case "-h": return print(HELP);

    // ---------- setup ----------
    case "setup": {
      const { values: v } = opts(rest, { tools: { type: "string" }, scope: { type: "string" }, sync: { type: "string" }, "sync-mode": { type: "string" },
        from: { type: "string" }, "no-schedule": { type: "boolean" }, yes: { type: "boolean", short: "y" } });
      let tools = v.tools ? (String(v.tools).split(",").map((s) => s.trim()) as Tool[]) : undefined;
      let scope = v.scope as Scope | undefined;
      let syncOpt: { mode: "off" | "manual" | "auto"; remote?: string } | undefined =
        v.sync ? { mode: (v["sync-mode"] ?? "auto") as "auto" | "manual", remote: String(v.sync) } : undefined;
      if ((!tools || !scope) && process.stdin.isTTY && !v.yes) {
        const a = await askSetup();
        tools ??= a.tools; scope ??= a.scope; syncOpt ??= a.sync;
      }
      tools ??= ["claude", "cursor"]; scope ??= "user";
      for (const t of tools) if (t !== "claude" && t !== "cursor") throw new Error(`unknown tool "${t}" (claude, cursor)`);
      if (scope !== "user" && scope !== "project") throw new Error(`--scope must be user or project`);
      const log = setup({ tools, scope, dir: v.dir as string | undefined, from: v.from as string | undefined, sync: syncOpt, schedule: !v["no-schedule"] });
      return print(log.map((l) => (l.startsWith("  ") ? l : `✔ ${l}`)).join("\n") + "\nDone. Your AI tools now have memory. Check anytime with: mem status");
    }
    case "status": return print(status());
    case "uninstall": {
      const { values: v } = opts(rest, { tools: { type: "string" }, scope: { type: "string" } });
      return print(uninstall({ tools: v.tools ? (String(v.tools).split(",") as Tool[]) : undefined, scope: v.scope as Scope | undefined }).join("\n"));
    }
    case "sync": return print(sync().message);
    case "policy": return print(policyText());
    case "instructions": return print(instructionsText());
    case "reindex": return print(reindex());
    case "compact": return print(compact());
    case "mcp": { const { startMcp } = await import("./mcp.js"); return startMcp(); }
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
      const { values: v } = opts(rest, { summary: { type: "string" }, body: { type: "string" }, name: { type: "string" }, type: { type: "string" },
        scope: { type: "string" }, tags: { type: "string" }, field: { type: "string", multiple: true }, force: { type: "boolean" }, expires: { type: "string" } });
      if (!v.summary) throw new Error("--summary is required");
      return print(mem.save({ summary: String(v.summary), body: v.body as string | undefined, name: v.name as string | undefined, type: v.type as string | undefined,
        scope: v.scope as string | undefined, tags: v.tags ? String(v.tags).split(",").map((s) => s.trim()).filter(Boolean) : undefined,
        fields: kv(v.field), force: !!v.force, expires: v.expires as string | undefined, cwd: v.dir as string | undefined }));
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
        check: { type: "string", multiple: true }, "side-effects": { type: "boolean" }, reason: { type: "string" }, out: { type: "string" } });
      const dir = v.dir as string | undefined;
      if (sub === "find") {
        if (!v.goal) throw new Error("--goal is required");
        const f = findRecipe(String(v.goal), v.url as string | undefined, dir);
        return print(f ? { found: true, id: recipeId(f.recipe), version: f.recipe.current_version, goal: f.recipe.goal, match: Math.round(f.score * 100) / 100 } : { found: false });
      }
      if (sub === "run") {
        const rec = getRecipe(positionals[0] ?? "", dir);
        if (!rec) throw new Error(`recipe not found: ${positionals[0]}`);
        const res = runRecipe(rec, v.url as string | undefined, kv(v.input), v.out as string | undefined);
        print(res); process.exitCode = res.ok ? 0 : 1; return;
      }
      if (sub === "save") {
        if (!v.goal || !v.script) throw new Error("--goal and --script are required");
        const inputs: Record<string, InputSpec> = {
          ...Object.fromEntries(Object.entries(kv(v.input)).map(([k, d]) => [k, { from: "arg", default: d } as InputSpec])),
          ...Object.fromEntries(Object.entries(kv(v.secret)).map(([k, env]) => [k, { from: "env", env, secret: true } as InputSpec])),
        };
        const s = saveRecipe({ goal: String(v.goal), code: fs.readFileSync(String(v.script), "utf8"), runtime: v.runtime as string | undefined, name: v.name as string | undefined,
          scope: v.scope as string | undefined, url: v.url as string | undefined, inputs, success_check: listOpt(v.check).map(parseCheck),
          side_effects: v["side-effects"] ? true : undefined, reason: v.reason as string | undefined, cwd: dir });
        return print({ id: recipeId(s.recipe), version: s.version, created: s.created });
      }
      if (sub === "list") return print(listRecipes().map((x) => ({ id: recipeId(x), goal: x.goal, version: x.current_version, runtime: x.runtime, ...recipeStats(x) })));
      throw new Error("usage: mem recipe find|run|save|list");
    }
    case "run-task": {
      const { values: v } = opts(rest, { goal: { type: "string" }, url: { type: "string" }, runtime: { type: "string" }, name: { type: "string" },
        input: { type: "string", multiple: true }, secret: { type: "string", multiple: true }, check: { type: "string", multiple: true }, "side-effects": { type: "boolean" } });
      if (!v.goal || !v.url) throw new Error("--goal and --url are required");
      const res = await runTask({ goal: String(v.goal), url: String(v.url), runtime: v.runtime as string | undefined, name: v.name as string | undefined,
        inputs: kv(v.input), secrets: kv(v.secret), checks: listOpt(v.check).map(parseCheck), side_effects: v["side-effects"] ? true : undefined, cwd: v.dir as string | undefined });
      print(res); process.exitCode = res.ok ? 0 : 1; return;
    }

    // ---------- team board ----------
    case "board": {
      const [sub, ...r] = rest;
      const { values: v, positionals } = opts(r, { run: { type: "string" }, role: { type: "string" }, kind: { type: "string" }, to: { type: "string" },
        title: { type: "string" }, body: { type: "string" }, "reply-to": { type: "string" }, for: { type: "string" }, status: { type: "string" },
        since: { type: "string" }, limit: { type: "string" }, scope: { type: "string" } });
      const run = String(v.run ?? process.env.MEM_TEAM ?? "");
      if (!run) throw new Error("--run <team run id> is required (or set MEM_TEAM)");
      const role = String(v.role ?? process.env.MEM_ROLE ?? "");
      const fmt = (ps: board.View[]) => (v.json ? ps : ps.map(board.formatPost).join("\n") || "(no posts)");
      const needRole = () => { if (!role) throw new Error("--role is required (or set MEM_ROLE)"); return role; };
      if (sub === "post") return print(board.formatPost(board.post({ run, role: needRole(), kind: String(v.kind ?? "note"), title: String(v.title ?? ""), body: String(v.body ?? ""),
        to: v.to as string | undefined, reply_to: v["reply-to"] as string | undefined })));
      if (sub === "reply") return print(board.formatPost(board.post({ run, role: needRole(), kind: String(v.kind ?? "answer"), title: String(v.title ?? ""), body: String(v.body ?? ""),
        to: v.to as string | undefined, reply_to: positionals[0] })));
      if (sub === "close") return print(board.formatPost(board.close(run, positionals[0], needRole(), String(v.body ?? ""))));
      if (sub === "read") return print(fmt(board.read(run, { for: v.for as string | undefined, kind: v.kind as string | undefined, status: v.status as string | undefined,
        since: v.since as string | undefined, limit: v.limit ? Number(v.limit) : undefined })));
      if (sub === "thread") return print(fmt(board.read(run, { thread: positionals[0] })));
      if (sub === "promote") return print(board.promote(run, String(v.scope ?? "project"), v.dir as string | undefined));
      if (sub === "archive") return print(board.archive(run));
      throw new Error("usage: mem board post|read|reply|close|thread|promote|archive");
    }
    default: throw new Error(`unknown command "${cmd}". Run: mem help`);
  }
}

main(process.argv.slice(2)).catch((e) => { console.error(`error: ${e.message}`); process.exit(2); });
