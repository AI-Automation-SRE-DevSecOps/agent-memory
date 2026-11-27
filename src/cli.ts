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
  mem save --summary "..." [--body ..] [--type fact|lesson|decision] [--scope global|project] [--name ..] [--tags a,b] [--field k=v]
                                 (also: mem save "summary" ["details"])
  mem feedback <id> success|fail
  mem forget <id>
  mem ask "<question>"           memory first, then documents (vector DB)
  mem recipe find|get|save|result|list   saved scripts for repeated tasks (stored here, run by you)
  mem board path --run <id>      the run folder for a team run of this project (created if missing)
  mem board runs                 this project's team runs
  mem board post|read|reply|close|thread|promote|archive --run <id>
  mem projects                   the projects memory knows, to look at another one: --scope projects/<id> or --dir <its folder>
  mem policy | mem instructions [--cli]   the rules agents follow
`;

const listOpt = (v: unknown) => (v === undefined ? [] : Array.isArray(v) ? v.map(String) : [String(v)]);
const kv = (v: unknown) => Object.fromEntries(listOpt(v).map((s) => { const i = s.indexOf("="); if (i < 1) throw new Error(`expected key=value, got "${s}"`); return [s.slice(0, i), s.slice(i + 1)]; }));
const print = (x: unknown) => console.log(typeof x === "string" ? x : JSON.stringify(x, null, 2));

const SAVE_USAGE = `usage: mem save --summary "one line" [--body "details"] [--type fact|lesson|decision] [--scope global|project] [--name short-name] [--dir <project folder>]
  (also accepted: mem save "one line" ["details"])`;

/** Accept the forms agents commonly guess, so a save works on the first try:
 *  --title = --summary; --text/--content/--value/--note = --body; --kind = --type;
 *  positional text: an optional short-name first (no spaces), then the summary (if missing), then the body. */
function saveArgs(v: Record<string, any>, positionals: string[]): Record<string, any> {
  const out = { ...v };
  out.summary ??= v.title;
  out.body ??= v.text ?? v.content ?? v.value ?? v.note;
  out.type ??= v.kind;
  const pos = positionals.map((p) => p.trim()).filter(Boolean);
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
          title: { type: "string" }, text: { type: "string" }, content: { type: "string" }, value: { type: "string" }, note: { type: "string" }, kind: { type: "string" } });
      } catch (e) { throw new Error(`${(e as Error).message}\n${SAVE_USAGE}`); }
      const v = saveArgs(parsed.values, parsed.positionals);
      if (!v.summary) throw new Error(`nothing to save\n${SAVE_USAGE}`);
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

    // ---------- team board ----------
    case "board": {
      const [sub, ...r] = rest;
      const { values: v, positionals } = opts(r, { run: { type: "string" }, role: { type: "string" }, kind: { type: "string" }, to: { type: "string" },
        title: { type: "string" }, body: { type: "string" }, "reply-to": { type: "string" }, for: { type: "string" }, status: { type: "string" },
        since: { type: "string" }, limit: { type: "string" }, scope: { type: "string" } });
      const cwd = (v.dir as string | undefined) ?? process.cwd(); // runs live inside this folder's project
      if (sub === "runs") {
        const rs = board.runs(cwd);
        return print(v.json ? rs : rs.map((r) => `${r.run}  ${r.done ? "done" : "in progress"}  open items: ${r.open}  changed ${r.changed}\n  ${r.path}`).join("\n") || "(no team runs in this project)");
      }
      const run = String(v.run ?? "");
      if (!run) throw new Error("--run <team run id> is required");
      if (sub === "path") return print(board.runPath(run, cwd));
      const role = String(v.role ?? "");
      const fmt = (ps: board.View[]) => (v.json ? ps : ps.map(board.formatPost).join("\n") || "(no posts)");
      const needRole = () => { if (!role) throw new Error("--role is required"); return role; };
      if (sub === "post") return print(board.formatPost(board.post({ run, role: needRole(), kind: String(v.kind ?? "note"), title: String(v.title ?? ""), body: String(v.body ?? ""),
        to: v.to as string | undefined, reply_to: v["reply-to"] as string | undefined }, cwd)));
      if (sub === "reply") return print(board.formatPost(board.post({ run, role: needRole(), kind: String(v.kind ?? "answer"), title: String(v.title ?? ""), body: String(v.body ?? ""),
        to: v.to as string | undefined, reply_to: positionals[0] }, cwd)));
      if (sub === "close") return print(board.formatPost(board.close(run, positionals[0], needRole(), String(v.body ?? ""), cwd)));
      if (sub === "read") return print(fmt(board.read(run, { for: v.for as string | undefined, kind: v.kind as string | undefined, status: v.status as string | undefined,
        since: v.since as string | undefined, limit: v.limit ? Number(v.limit) : undefined }, cwd)));
      if (sub === "thread") return print(fmt(board.read(run, { thread: positionals[0] }, cwd)));
      if (sub === "promote") return print(board.promote(run, String(v.scope ?? "project"), cwd));
      if (sub === "archive") return print(board.archive(run, cwd));
      throw new Error("usage: mem board path|runs|post|read|reply|close|thread|promote|archive");
    }
    default: throw new Error(`unknown command "${cmd}". Run: mem help`);
  }
}

main(process.argv.slice(2)).catch((e) => { console.error(`error: ${e.message}`); process.exit(2); });
