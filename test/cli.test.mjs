// End-to-end tests. Everything runs in temporary folders: HOME and MEM_HOME are fake, no real config is touched.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);

const CLI = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "dist", "cli.js");
// Tests use the example config, never your own templates/memory.config.yaml.
const EXAMPLE = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "templates", "memory.config.example.yaml");

function sandbox() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-memory-test-"));
  const home = path.join(root, "home"), mem = path.join(root, "mem"), repo = path.join(root, "repo");
  fs.mkdirSync(home); fs.mkdirSync(repo);
  execFileSync("git", ["init", "-q", repo]);
  execFileSync("git", ["-C", repo, "remote", "add", "origin", "git@github.com:you/demo-app.git"]);
  const env = { ...process.env, MEM_CONFIG_TEMPLATE: EXAMPLE, HOME: home, MEM_HOME: mem, MEM_PROJECT: "", MEM_APP: "", MEM_TEAM: "", MEM_LLM_STUB: "" };
  const run = (args, extra = {}) => {
    const r = spawnSync(process.execPath, [CLI, ...args], { cwd: extra.cwd ?? repo, env: { ...env, ...(extra.env ?? {}) }, encoding: "utf8" });
    if (!extra.allowFail && r.status !== 0) throw new Error(`mem ${args.join(" ")} failed (${r.status}):\n${r.stderr}\n${r.stdout}`);
    return { out: r.stdout.trim(), err: r.stderr.trim(), code: r.status };
  };
  const json = (args, extra) => JSON.parse(run(args, extra).out);
  return { root, home, mem, repo, env, run, json };
}

test("setup (project scope) writes marked blocks, keeps AGENTS.md readable, uninstall restores files", () => {
  const s = sandbox();
  fs.writeFileSync(path.join(s.repo, "AGENTS.md"), "# Team rules\nUse pnpm.\n");
  fs.writeFileSync(path.join(s.repo, "CLAUDE.md"), "# Project\nRun tests with vitest.\n");
  const out = s.run(["setup", "--tools", "claude,cursor", "--scope", "project", "--no-schedule", "--yes"]).out;
  assert.match(out, /Claude Code connected/);
  assert.match(out, /Cursor connected/);
  const claude = fs.readFileSync(path.join(s.repo, "CLAUDE.md"), "utf8");
  assert.match(claude, /^@AGENTS\.md/);
  assert.match(claude, /Run tests with vitest/);
  assert.match(claude, /agent-memory:start[\s\S]*Long-term memory[\s\S]*agent-memory:end/);
  assert.ok(JSON.parse(fs.readFileSync(path.join(s.repo, ".mcp.json"), "utf8")).mcpServers["agent-memory"]);
  assert.ok(fs.existsSync(path.join(s.repo, ".cursor", "rules", "agent-memory.mdc")));
  assert.ok(fs.existsSync(path.join(s.mem, "memory.config.yaml")) && fs.existsSync(path.join(s.mem, ".git")));
  // running setup twice does not duplicate the block
  s.run(["setup", "--tools", "claude", "--scope", "project", "--no-schedule", "--yes"]);
  assert.equal(fs.readFileSync(path.join(s.repo, "CLAUDE.md"), "utf8").split("agent-memory:start").length, 2);
  assert.match(s.run(["status"]).out, /Claude Code\s+\(/);
  s.run(["uninstall"]);
  assert.equal(fs.readFileSync(path.join(s.repo, "CLAUDE.md"), "utf8"), "# Project\nRun tests with vitest.\n");
  assert.ok(!fs.existsSync(path.join(s.repo, ".mcp.json")));
  assert.ok(!fs.existsSync(path.join(s.repo, ".cursor", "rules", "agent-memory.mdc")));
  assert.equal(fs.readFileSync(path.join(s.repo, "AGENTS.md"), "utf8"), "# Team rules\nUse pnpm.\n");
});

test("setup --no-mcp (company blocks MCP): rules use the mem command, no MCP config written", () => {
  const s = sandbox();
  const out = s.run(["setup", "--tools", "cursor,claude", "--scope", "project", "--no-mcp", "--no-schedule", "--yes"]).out;
  assert.match(out, /no MCP/);
  const rule = fs.readFileSync(path.join(s.repo, ".cursor", "rules", "agent-memory.mdc"), "utf8");
  assert.match(rule, /mem recall/);
  assert.doesNotMatch(rule, /memory_recall/);
  assert.ok(!fs.existsSync(path.join(s.repo, ".cursor", "mcp.json")));
  assert.ok(!fs.existsSync(path.join(s.repo, ".mcp.json")));
  assert.match(fs.readFileSync(path.join(s.repo, "CLAUDE.md"), "utf8"), /mem save --scope global\|project --summary/);
  assert.match(s.run(["instructions", "--cli"]).out, /mem index/);
  // switching an MCP install to --no-mcp removes the old MCP entry
  const t = sandbox();
  t.run(["setup", "--tools", "cursor", "--scope", "project", "--no-schedule", "--yes"]);
  assert.ok(JSON.parse(fs.readFileSync(path.join(t.repo, ".cursor", "mcp.json"), "utf8")).mcpServers["agent-memory"]);
  t.run(["setup", "--tools", "cursor", "--scope", "project", "--no-mcp", "--no-schedule", "--yes"]);
  assert.equal(JSON.parse(fs.readFileSync(path.join(t.repo, ".cursor", "mcp.json"), "utf8")).mcpServers["agent-memory"], undefined);
});

test("re-running setup: repo templates overwrite settings and rules, notes and setup choices are kept", () => {
  const s = sandbox();
  s.run(["setup", "--tools", "cursor", "--scope", "project", "--sync", "git@example.com:you/mem.git", "--sync-mode", "manual", "--no-schedule", "--yes"]);
  s.json(["save", "--summary", "User prefers short answers", "--scope", "global", "--name", "short-answers"]);
  s.run(["feedback", "short-answers", "success"]);
  const cfg = path.join(s.mem, "memory.config.yaml"), rule = path.join(s.repo, ".cursor", "rules", "agent-memory.mdc");
  assert.match(fs.readFileSync(cfg, "utf8"), /^# Managed by `mem setup`/);
  // edits made directly in the copies are overwritten by the next setup
  fs.writeFileSync(cfg, fs.readFileSync(cfg, "utf8").replace("top_k: 5", "top_k: 99"));
  fs.writeFileSync(path.join(s.mem, "policy.md"), "hand edited\n");
  fs.writeFileSync(rule, fs.readFileSync(rule, "utf8").replace("Long-term memory", "HAND EDIT"));
  s.run(["setup", "--tools", "cursor", "--scope", "project", "--no-schedule", "--yes"]);
  assert.match(fs.readFileSync(cfg, "utf8"), /top_k: 5/);
  assert.doesNotMatch(fs.readFileSync(path.join(s.mem, "policy.md"), "utf8"), /hand edited/);
  assert.doesNotMatch(fs.readFileSync(rule, "utf8"), /HAND EDIT/);
  // setup choices (backup repo) survive a re-run without flags
  assert.match(fs.readFileSync(cfg, "utf8"), /mode: manual/);
  assert.match(fs.readFileSync(cfg, "utf8"), /remote: "?git@example.com:you\/mem.git"?/);
  // data is untouched
  assert.match(s.run(["open", "short-answers"]).out, /short answers/);
  assert.match(fs.readFileSync(path.join(s.mem, "stats", "events.jsonl"), "utf8"), /success/);
  assert.doesNotMatch(s.run(["policy"]).out, /Managed by/);
});

test("save: scopes, required fields, secrets, duplicates, update in place", () => {
  const s = sandbox();
  s.run(["setup", "--tools", "cursor", "--scope", "project", "--no-schedule", "--yes"]);
  const a = s.json(["save", "--summary", "User prefers pnpm over npm for every project", "--scope", "global", "--name", "user-uses-pnpm"]);
  assert.equal(a.action, "created");
  assert.equal(a.id, "global/user-uses-pnpm");
  const p = s.json(["save", "--scope", "project", "--summary", "This repo uses Postgres 16 for storage"]);
  assert.equal(p.id.split("/").slice(0, 2).join("/"), "projects/you-demo-app");
  // required field
  assert.match(s.run(["save", "--scope", "project", "--summary", "Use OIDC first", "--type", "decision"], { allowFail: true }).err, /needs a "reason"/);
  s.json(["save", "--scope", "project", "--summary", "Use OIDC login first", "--type", "decision", "--field", "reason=client needs SSO now"]);
  // secret
  assert.match(s.run(["save", "--scope", "project", "--summary", "staging api_key: sk-live-ABCDEFGHIJKLMNOPQRSTUV"], { allowFail: true }).err, /secret/);
  // duplicate -> asked to update instead
  const dup = s.json(["save", "--summary", "User prefers pnpm over npm for all projects", "--scope", "global"]);
  assert.equal(dup.action, "similar_exists");
  assert.equal(dup.similar[0].id, "global/user-uses-pnpm");
  // update in place keeps one note
  const up = s.json(["save", "--summary", "User switched from pnpm to bun", "--scope", "global", "--name", "user-uses-pnpm"]);
  assert.equal(up.action, "updated");
  assert.match(s.run(["open", "user-uses-pnpm"]).out, /bun/);
  assert.equal(fs.readdirSync(path.join(s.mem, "global")).length, 1);
  // index shows global + project notes, recall finds by words
  const idx = s.run(["index"]).out;
  assert.match(idx, /global\/user-uses-pnpm/);
  assert.match(idx, /projects\/you-demo-app\/.*postgres/i);
  assert.match(s.run(["recall", "which database"]).out + s.run(["recall", "postgres storage"]).out, /postgres/i);
  // another project does not see this project's notes
  const other = path.join(s.root, "other"); fs.mkdirSync(other); execFileSync("git", ["init", "-q", other]);
  assert.doesNotMatch(s.run(["index"], { cwd: other }).out, /postgres/i);
});

test("index: only this folder's drawers are read; big drawers stay correct after saves and hand changes", () => {
  const s = sandbox();
  s.run(["setup", "--tools", "cursor", "--scope", "project", "--no-mcp", "--no-schedule", "--yes"]);
  const note = (dir, i, summary) => fs.writeFileSync(path.join(dir, `n-${i}.md`), `---\nname: n-${i}\ntype: fact\nsummary: ${summary}\ntags: []\nupdated: 2026-11-01\n---\n`);
  const big = path.join(s.mem, "projects", "you-demo-app"), other = path.join(s.mem, "projects", "you-other");
  fs.mkdirSync(big, { recursive: true }); fs.mkdirSync(other, { recursive: true });
  for (let i = 0; i < 5200; i++) note(big, i, `filler item ${i}`);       // above the "check every file" size
  for (let i = 0; i < 50; i++) note(other, i, `other project item ${i}`);
  assert.match(s.run(["index"]).out, /\+\d+ more/);
  const db = path.join(s.mem, ".index", "index.db");
  const scopes = () => execFileSync("node", ["-e", `const D=require(${JSON.stringify(require.resolve("better-sqlite3"))});const d=new D(${JSON.stringify(db)});console.log(d.prepare("select scope from scopes order by scope").all().map(r=>r.scope).join(","))`], { encoding: "utf8" }).trim();
  assert.equal(scopes(), "global,projects/you-demo-app", "the other project's drawer is not read");
  // saves by mem: found at once
  s.json(["save", "--scope", "project", "--summary", "Refunds go through the ledger service first"]);
  assert.match(s.run(["recall", "refunds ledger"]).out, /refunds-through-ledger/);
  // a file added by hand: found at once; deleted by hand: gone at once
  note(big, "hand", "Webhooks retry five times with backoff");
  assert.match(s.run(["recall", "webhooks backoff"]).out, /n-hand/);
  fs.rmSync(path.join(big, "n-hand.md"));
  assert.doesNotMatch(s.run(["recall", "webhooks backoff"]).out, /n-hand/);
  // edited by hand in a big drawer: picked up by the full check (weekly job / reindex)
  note(big, 7, "filler item seven now says use gzip");
  s.run(["reindex"]);
  assert.match(s.run(["recall", "gzip"]).out, /n-7/);
  // feedback still moves ranking
  s.run(["feedback", "refunds-through-ledger-service-first", "success"]);
  assert.match(s.run(["index"]).out.split("\n")[1], /refunds-through-ledger/);
});

test("feedback changes ranking; index is a rebuildable cache", () => {
  const s = sandbox();
  s.run(["setup", "--tools", "cursor", "--scope", "project", "--no-schedule", "--yes"]);
  s.json(["save", "--scope", "project", "--summary", "Migration lock: raise lock timeout to 30s", "--name", "migration-raise-timeout", "--type", "lesson"]);
  s.json(["save", "--scope", "project", "--summary", "Migration lock: create index concurrently instead", "--name", "migration-concurrently", "--type", "lesson", "--force"]);
  const order = () => s.json(["recall", "migration lock", "--json"]).map((h) => h.id.split("/").pop());
  for (let i = 0; i < 4; i++) s.run(["feedback", "migration-concurrently", "success"]);
  for (let i = 0; i < 3; i++) s.run(["feedback", "migration-raise-timeout", "fail"]);
  assert.deepEqual(order(), ["migration-concurrently", "migration-raise-timeout"]);
  const before = s.run(["recall", "migration lock"]).out;
  fs.rmSync(path.join(s.mem, ".index"), { recursive: true });
  assert.equal(s.run(["recall", "migration lock"]).out, before);
  // a note edited by hand is picked up without reindex
  const f = path.join(s.mem, "projects", "you-demo-app", "migration-concurrently.md");
  fs.writeFileSync(f, fs.readFileSync(f, "utf8").replace("concurrently instead", "concurrently, never in a transaction"));
  assert.match(s.run(["recall", "transaction"]).out, /migration-concurrently/);
});

test("dreamer: proposal, safety checks, apply merges scores, links rewritten, compaction drops old lines", () => {
  const s = sandbox();
  s.run(["setup", "--tools", "cursor", "--scope", "project", "--no-schedule", "--yes"]);
  s.json(["save", "--scope", "project", "--summary", "Site X asks for a 2FA code after login", "--name", "site-x-2fa", "--tags", "site-x,login"]);
  s.json(["save", "--scope", "project", "--summary", "On site X wait for the 2FA code field after login", "--name", "site-x-login", "--tags", "site-x,login", "--force"]);
  s.json(["save", "--scope", "project", "--summary", "Recipe notes: see [[site-x-login]] before running", "--name", "export-tips", "--force"]);
  s.run(["feedback", "site-x-2fa", "success"]); s.run(["feedback", "site-x-2fa", "success"]); s.run(["feedback", "site-x-login", "success"]);
  const P = "projects/you-demo-app";
  const plan = { operations: [
    { op: "merge", targets: [`${P}/site-x-2fa`, `${P}/site-x-login`], reason: "same fact",
      note: { name: "site-x-2fa", type: "fact", scope: P, summary: "Site X asks for a 2FA code after login; wait for the code field", tags: ["site-x", "login"], body: "" } },
    { op: "create", targets: [], reason: "made up", evidence: "never said this",
      note: { name: "invented", type: "fact", scope: P, summary: "User loves Java", tags: [], body: "" } },
    { op: "update", targets: [`${P}/export-tips`], reason: "leak",
      note: { name: "export-tips", type: "fact", scope: P, summary: "token: abcdef123456 see [[site-x-login]]", tags: [], body: "" } },
  ] };
  const stub = path.join(s.root, "plan.json"); fs.writeFileSync(stub, JSON.stringify(plan));
  const rep = s.run(["dream"], { env: { MEM_LLM_STUB: stub } }).out;
  assert.match(rep, /MERGE .*site-x-2fa \+ .*site-x-login/);
  assert.match(rep, /BLOCKED: unknown operation "create"/, "the cleanup never makes new notes");
  assert.match(rep, /BLOCKED: result contains a secret/);
  assert.ok(fs.existsSync(path.join(s.mem, P, "site-x-login.md")), "nothing changes before apply");
  assert.match(s.run(["status"]).out, /waiting for your approval/);
  const applied = s.json(["dream", "apply"]);
  assert.equal(applied.applied, 1);
  assert.ok(!fs.existsSync(path.join(s.mem, P, "site-x-login.md")));
  assert.match(fs.readFileSync(path.join(s.mem, P, "export-tips.md"), "utf8"), /\[\[site-x-2fa\]\]/);
  // old name still opens the merged note
  assert.match(s.run(["open", "site-x-login"]).out, /closest match: .*site-x-2fa/);
  // compaction: age every line by 100 days, then fold
  const ev = path.join(s.mem, "stats", "events.jsonl");
  const old = new Date(Date.now() - 100 * 86400e3).toISOString();
  fs.writeFileSync(ev, fs.readFileSync(ev, "utf8").split("\n").filter(Boolean).map((l) => JSON.stringify({ ...JSON.parse(l), ts: old })).join("\n") + "\n");
  s.json(["compact"]);
  assert.equal(fs.readFileSync(ev, "utf8").trim(), "", "old lines removed, merge record dropped");
  const sum = JSON.parse(fs.readFileSync(path.join(s.mem, "stats", "summary.json"), "utf8")).notes;
  assert.equal(sum[`${P}/site-x-2fa`].s, 3, "scores of both merged notes kept");
  assert.equal(sum[`${P}/site-x-login`], undefined);
  // git history has the cleanup commit
  assert.match(execFileSync("git", ["-C", s.mem, "log", "--oneline"], { encoding: "utf8" }), /memory cleanup/);
});

test("dreamer with llm.provider: cursor calls the Cursor CLI read-only and reads JSON out of a chatty reply", () => {
  const s = sandbox();
  s.run(["setup", "--tools", "cursor", "--scope", "project", "--no-schedule", "--yes"]);
  const a = s.json(["save", "--scope", "project", "--summary", "Deploy runs every Friday morning", "--name", "deploy-friday"]).id;
  const b = s.json(["save", "--scope", "project", "--summary", "Deploys happen on Friday mornings", "--name", "deploy-day", "--force"]).id;
  // stand-in for cursor-agent: records its arguments, answers with text around a JSON plan
  const argsLog = path.join(s.root, "args.txt"), fake = path.join(s.root, "cursor-agent");
  const plan = { operations: [{ op: "merge", targets: [a, b], reason: "same fact",
    note: { name: "deploy-friday", type: "fact", scope: a.split("/").slice(0, 2).join("/"), summary: "Deploys run every Friday morning", tags: [], body: "" } }] };
  fs.writeFileSync(fake, `#!/bin/bash\nprintf '%s\\n' "$@" > ${JSON.stringify(argsLog)}\necho "Sure! Here is the plan:"\necho '\`\`\`json'\necho '${JSON.stringify(plan)}'\necho '\`\`\`'\n`);
  fs.chmodSync(fake, 0o755);
  const cfg = path.join(s.mem, "memory.config.yaml");
  fs.writeFileSync(cfg, fs.readFileSync(cfg, "utf8").replace(/provider: claude/, "provider: cursor").replace(/command: .*$/m, `command: ${fake}`));
  const rep = s.run(["dream"]).out;
  assert.match(rep, /MERGE .*deploy-friday \+ .*deploy-day/);
  const args = fs.readFileSync(argsLog, "utf8");
  assert.match(args, /^-p$/m); assert.match(args, /^--mode\nask$/m); assert.match(args, /^--trust$/m);
  assert.match(args, /Reply with ONLY one JSON object/);
  s.json(["dream", "apply"]);
  assert.ok(!fs.existsSync(path.join(s.mem, ...b.split("/")) + ".md"));
});

test("dreamer: moves general project notes to global, blocks global notes with project details", () => {
  const s = sandbox();
  s.run(["setup", "--tools", "cursor", "--scope", "project", "--no-schedule", "--yes"]);
  const gen = s.json(["save", "--scope", "project", "--summary", "Canary: 5% traffic, watch errors 30 min, then promote", "--name", "canary-steps"]).id;
  const det = s.json(["save", "--scope", "project", "--summary", "Logs for this service are written under the app data folder", "--name", "log-folder", "--force"]).id;
  const stub = path.join(s.root, "plan.json");
  fs.writeFileSync(stub, JSON.stringify({ operations: [
    { op: "update", targets: [gen], reason: "true for every project",
      note: { name: "canary-steps", type: "fact", scope: "global", summary: "Canary: 5% traffic, watch errors 30 min, then promote", tags: [], body: "" } },
    { op: "update", targets: [det], reason: "general",
      note: { name: "log-folder", type: "fact", scope: "global", summary: "Logs for this service are written under /Users/me/app/data", tags: [], body: "" } },
  ] }));
  const rep = s.run(["dream"], { env: { MEM_LLM_STUB: stub } }).out;
  assert.match(rep, /UPDATE .*canary-steps -> global\/canary-steps/);
  assert.match(rep, /BLOCKED: global note would name project-specific things/);
  s.json(["dream", "apply"]);
  assert.ok(fs.existsSync(path.join(s.mem, "global", "canary-steps.md")));
  assert.ok(!fs.existsSync(path.join(s.mem, ...gen.split("/")) + ".md"), "moved, not copied");
});

test("dreamer: mass-deletion brake stops a plan that removes too much", () => {
  const s = sandbox();
  s.run(["setup", "--tools", "cursor", "--scope", "project", "--no-schedule", "--yes"]);
  const ids = [];
  for (const t of ["alpha deploy steps", "beta deploy steps", "gamma deploy steps", "delta release notes", "epsilon release notes"])
    ids.push(s.json(["save", "--scope", "project", "--summary", `${t} for the service`, "--force"]).id);
  const stub = path.join(s.root, "plan.json");
  fs.writeFileSync(stub, JSON.stringify({ operations: ids.slice(0, 3).map((id) => ({ op: "delete", targets: [id], reason: "old" })) }));
  assert.match(s.run(["dream"], { env: { MEM_LLM_STUB: stub } }).out, /stopped: would remove 3 of 5/);
});

test("team runs live inside their project, are not notes, and other projects can't see them", () => {
  const s = sandbox();
  s.run(["setup", "--tools", "cursor", "--scope", "project", "--no-mcp", "--no-schedule", "--yes"]);
  // run folder: under this project; what goes in it is the workflow's business
  const dir = s.run(["team", "path", "--run", "story-login"]).out;
  assert.equal(dir, path.join(s.mem, "projects", "you-demo-app", "teams", "story-login"));
  assert.equal(s.run(["board", "path", "--run", "story-login"]).out, dir, "old name still works");
  fs.writeFileSync(path.join(dir, "backlog.md"), "---\nsummary: ITEM-1 login form\n---\nAC: user can log in\n");
  assert.match(s.run(["team", "runs"]).out, /story-login {2}in progress/);
  assert.doesNotMatch(s.run(["recall", "login form"]).out, /ITEM-1/, "run files are never searched as notes");
  fs.writeFileSync(path.join(dir, "report.md"), "# done\n");
  assert.match(s.run(["team", "runs"]).out, /story-login {2}done/);
  // the board / promote commands are gone: memory doesn't run the team's workflow
  assert.match(s.run(["team", "post", "--run", "story-login"], { allowFail: true }).err, /usage: mem team path/);
  // another repo has its own runs
  const other = path.join(s.root, "other"); fs.mkdirSync(other);
  execFileSync("git", ["init", "-q", other]); execFileSync("git", ["-C", other, "remote", "add", "origin", "git@github.com:you/orders.git"]);
  assert.match(s.run(["team", "runs"], { cwd: other }).out, /no team runs/);
  // a folder with no project: refused with what to do
  const loose = path.join(s.root, "loose"); fs.mkdirSync(loose);
  assert.match(s.run(["team", "path", "--run", "x"], { cwd: loose, allowFail: true }).err, /no project memory[\s\S]*mem project use/);
  assert.match(s.run(["team", "path", "--run", "x", "--dir", s.repo], { cwd: loose }).out, /you-demo-app/);
  // backup: run files are ignored, the report is kept; folder choices stay on this computer
  const ignore = fs.readFileSync(path.join(s.mem, ".gitignore"), "utf8");
  assert.match(ignore, /projects\/\*\/teams\/\*\/\*/); assert.match(ignore, /!projects\/\*\/teams\/\*\/report\.md/); assert.match(ignore, /folders\.json/);
});

test("which project: MEM_PROJECT, your answer, git remote (from any sub-folder), git repo, manifest file; otherwise asked once", () => {
  const s = sandbox();
  s.run(["setup", "--tools", "claude", "--scope", "project", "--no-mcp", "--no-schedule", "--yes"]);
  const hook = (input) => {
    const r = spawnSync(process.execPath, [CLI, "hook"], { cwd: input.cwd, env: s.env, input: JSON.stringify(input), encoding: "utf8" });
    return r.stdout.trim() ? JSON.parse(r.stdout).hookSpecificOutput.additionalContext : null;
  };
  s.json(["save", "--scope", "project", "--summary", "Demo app deploys on Fridays"]);
  // the repo folder itself: its project, no question
  const atRepo = hook({ hook_event_name: "SessionStart", session_id: "r", cwd: s.repo });
  assert.match(atRepo, /Fridays/); assert.doesNotMatch(atRepo, /ask the user/);
  // a sub-folder of the repo, even empty and without .git or a manifest: git knows the repo from any sub-folder -> the repo's project
  const inside = path.join(s.repo, "design", "icons"); fs.mkdirSync(inside, { recursive: true });
  const atInside = hook({ hook_event_name: "SessionStart", session_id: "i", cwd: inside });
  assert.match(atInside, /Fridays/); assert.doesNotMatch(atInside, /ask the user/);
  assert.match(s.run(["project"], { cwd: inside }).out, /project "you-demo-app" \(found from git/);
  // a git repo without a remote: the repo folder's name
  const local = path.join(s.root, "local-tool"); fs.mkdirSync(path.join(local, "lib"), { recursive: true }); execFileSync("git", ["init", "-q", local]);
  assert.match(s.run(["project"], { cwd: path.join(local, "lib") }).out, /project "local-tool"/);
  // a folder outside any repo, with no manifest: asked, its notes are not loaded
  const app = path.join(s.root, "test"); fs.mkdirSync(app);
  const asked = hook({ hook_event_name: "SessionStart", session_id: "a", cwd: app });
  assert.match(asked, /no project memory yet[\s\S]*ask the user[\s\S]*New memory for this folder \(name "test"[\s\S]*existing: you-demo-app[\s\S]*global memory only[\s\S]*mem project use/);
  assert.doesNotMatch(asked, /Fridays/);
  assert.match(hook({ hook_event_name: "SubagentStart", cwd: app }), /No project memory is chosen[\s\S]*save only global/);
  // enforced, not only asked: the question sits next to each message, memory calls are refused, and the AI can't choose by itself
  const raw = (input) => { const r = spawnSync(process.execPath, [CLI, "hook"], { cwd: input.cwd, env: s.env, input: JSON.stringify(input), encoding: "utf8" }); return r.stdout.trim() ? JSON.parse(r.stdout).hookSpecificOutput : null; };
  assert.match(hook({ hook_event_name: "UserPromptSubmit", session_id: "a", cwd: app }), /before you act on this message[\s\S]*AskUserQuestion/);
  const pre = (tool_name, tool_input, transcript_path) => raw({ hook_event_name: "PreToolUse", cwd: app, tool_name, tool_input, transcript_path });
  assert.equal(pre("mcp__agent-memory__team_path", { run: "r1" }).permissionDecision, "deny");
  assert.match(pre("Bash", { command: 'mem save --scope project "x"' }).permissionDecisionReason, /no project memory yet/);
  assert.equal(pre("mcp__agent-memory__memory_projects", {}), null, "listing projects is allowed");
  assert.equal(pre("Bash", { command: "ls -la" }), null, "other commands are not memory's business");
  // "mem" only counts as the command itself, not as a word inside another command
  assert.equal(pre("Bash", { command: "for d in test mem no-mem; do ls $d; done" }), null);
  assert.equal(pre("Bash", { command: "cp -R test mem" }), null);
  assert.equal(pre("Bash", { command: 'cd app && mem recall "port"' }).permissionDecision, "deny");
  assert.equal(pre("Bash", { command: 'MEM_HOME=~/x mem save --scope project "y"' }).permissionDecision, "deny");
  const tx = (name, lines) => { const f = path.join(s.root, name); fs.writeFileSync(f, lines.map((l) => JSON.stringify(l)).join("\n")); return f; };
  const user = (content) => ({ type: "user", message: { role: "user", content } });
  const ai = (content) => ({ type: "assistant", message: { role: "assistant", content } });
  const self = tx("self.jsonl", [user("/sdlc-team:deliver build it"), ai([{ type: "text", text: "Setting up the run." }])]);
  const picked = pre("mcp__agent-memory__memory_project_use", { name: "you-demo-app" }, self);
  assert.equal(picked.permissionDecision, "deny", "the AI picking by itself is refused");
  assert.match(picked.permissionDecisionReason, /only the user chooses/);
  const viaTool = tx("asked.jsonl", [user("build it"), ai([{ type: "tool_use", id: "q1", name: "AskUserQuestion", input: {} }]),
    user([{ type: "tool_result", tool_use_id: "q1", content: "User answered: New memory, name hello-app" }])]);
  assert.equal(pre("mcp__agent-memory__memory_project_use", { name: "hello-app" }, viaTool), null, "answer through the question tool");
  const viaText = tx("text.jsonl", [user("build it"), ai([{ type: "text", text: "Which project memory should I use here?" }]), user("a new one")]);
  assert.equal(pre("Bash", { command: "mem project use hello-app" }, viaText), null, "reply to a question in chat");
  const named = tx("named.jsonl", [user("use project memory hello-app for this folder, then build it")]);
  assert.equal(pre("mcp__agent-memory__memory_project_use", { name: "hello-app" }, named), null, "the user named it themselves");
  // started at the repo, then the agent cd's into a sub-folder with no git (e.g. design/): the session's start folder decides,
  // so nothing is refused or asked, and project notes go to the repo's project
  const design = path.join(s.repo, "design"); fs.mkdirSync(design, { recursive: true });
  hook({ hook_event_name: "SessionStart", session_id: "root", cwd: s.repo });
  assert.equal(raw({ hook_event_name: "PreToolUse", session_id: "root", cwd: design, tool_name: "mcp__agent-memory__memory_save", tool_input: { summary: "x", scope: "project" } }), null);
  assert.equal(raw({ hook_event_name: "PreToolUse", session_id: "root", cwd: design, tool_name: "Bash", tool_input: { command: 'mem save project "Brand colour is #4F46E5"' } }), null);
  assert.equal(hook({ hook_event_name: "UserPromptSubmit", session_id: "root", cwd: design }), null, "no question for a session that started in a project");
  assert.match(s.json(["save", "project", "Brand colour is #4F46E5"], { cwd: design }).id, /^projects\/you-demo-app\//);
  // a session that started in the unanswered folder is still stopped, wherever it moves
  hook({ hook_event_name: "SessionStart", session_id: "loose", cwd: app });
  assert.equal(raw({ hook_event_name: "PreToolUse", session_id: "loose", cwd: s.repo, tool_name: "mcp__agent-memory__memory_save", tool_input: {} }).permissionDecision, "deny");
  // the user chooses a new one: remembered for the folder and its sub-folders, no question next time
  assert.match(s.run(["project", "use", "hello-app"], { cwd: app }).out, /"hello-app"/);
  assert.equal(pre("mcp__agent-memory__team_path", { run: "r1" }), null, "chosen: memory works");
  const told = hook({ hook_event_name: "UserPromptSubmit", session_id: "a", cwd: app });
  assert.match(told, /project memory for this folder is now global \+ projects\/hello-app/, "the open session learns the choice");
  assert.doesNotMatch(hook({ hook_event_name: "SessionStart", session_id: "b", cwd: app }), /ask the user/);
  fs.mkdirSync(path.join(app, "src"));
  assert.match(s.json(["save", "--scope", "project", "--summary", "Hello app returns 404 for unknown routes"], { cwd: path.join(app, "src") }).id, /^projects\/hello-app\//);
  assert.match(s.run(["project"], { cwd: app }).out, /project "hello-app" \(chosen for this folder/);
  // or an existing one, or global only
  const two = path.join(s.root, "scratch"); fs.mkdirSync(two);
  s.run(["project", "use", "you-demo-app"], { cwd: two });
  assert.match(hook({ hook_event_name: "SessionStart", session_id: "c", cwd: two }), /Fridays/);
  s.run(["project", "use", "--none"], { cwd: two });
  assert.match(s.run(["save", "--scope", "project", "--summary", "x y z"], { cwd: two, allowFail: true }).err, /no project memory/);
  assert.doesNotMatch(hook({ hook_event_name: "SessionStart", session_id: "d", cwd: two }), /ask the user/, "global only was the answer: not asked again");
  // a choice made for home (or a home-level folder) covers only that folder, not everything under it
  s.run(["project", "use", "home-stuff"], { cwd: s.home });
  assert.match(s.run(["project"], { cwd: s.home }).out, /"home-stuff"/);
  const under = path.join(s.home, "notes-dir"); fs.mkdirSync(under);
  assert.match(hook({ hook_event_name: "SessionStart", session_id: "h", cwd: under }), /ask the user/, "a folder under home is still asked");
  assert.match(s.run(["project"], { cwd: under }).out, /no project/);
  // inside a repo, git comes before manifest files: a sub-folder with its own pyproject.toml is still the repo's project
  const py = path.join(s.repo, "svc"); fs.mkdirSync(py); fs.writeFileSync(path.join(py, "pyproject.toml"), '[project]\nname = "hello-world-python"\n');
  assert.match(s.run(["project"], { cwd: py }).out, /project "you-demo-app" \(found from git/);
  // ... unless you choose otherwise for it: your answer for a folder inside the repo beats the repo
  s.run(["project", "use", "hello-world-python"], { cwd: py });
  assert.match(s.run(["project"], { cwd: py }).out, /project "hello-world-python" \(chosen/);
  // a nested repo with its own remote is its own project (the nearest repo wins)
  const fe = path.join(s.repo, "fe"); fs.mkdirSync(fe); execFileSync("git", ["init", "-q", fe]); execFileSync("git", ["-C", fe, "remote", "add", "origin", "git@github.com:you/demo-fe.git"]);
  assert.match(s.run(["project"], { cwd: fe }).out, /project "you-demo-fe"/);
  // an answer for a folder around a repo doesn't override the repo
  s.run(["project", "use", "whole-org"], { cwd: s.root });
  assert.match(s.run(["project"], { cwd: s.repo }).out, /project "you-demo-app"/);
});

test("project without git: found from its project files, by declared name; home-level folders never count", () => {
  const s = sandbox();
  s.run(["setup", "--tools", "cursor", "--scope", "project", "--no-mcp", "--no-schedule", "--yes"]);
  // a Node folder with no git, working from a subfolder: the package.json name is the project
  const bot = path.join(s.root, "scripts", "report-bot"); fs.mkdirSync(path.join(bot, "src", "steps"), { recursive: true });
  fs.writeFileSync(path.join(bot, "package.json"), JSON.stringify({ name: "@me/report-bot" }));
  const saved = s.json(["save", "--scope", "project", "--summary", "Portal login needs the SSO button first"], { cwd: path.join(bot, "src", "steps") });
  assert.match(saved.id, /^projects\/report-bot\//);
  const v1 = path.join(s.root, "export.mjs"); fs.writeFileSync(v1, "export default async () => {};\n");
  assert.match(s.json(["recipe", "save", "--goal", "download report", "--script", v1], { cwd: bot }).id, /^projects\/report-bot\/recipes\//);
  // a Python folder: pyproject name; a folder with only a Dockerfile: its folder name
  const py = path.join(s.root, "canary-check"); fs.mkdirSync(py);
  fs.writeFileSync(path.join(py, "pyproject.toml"), '[project]\nname = "canary-checker"\n');
  assert.match(s.json(["save", "--scope", "project", "--summary", "Checks run every 5 minutes"], { cwd: py }).id, /^projects\/canary-checker\//);
  const dk = path.join(s.root, "edge-proxy"); fs.mkdirSync(dk); fs.writeFileSync(path.join(dk, "Dockerfile"), "FROM nginx\n");
  assert.match(s.json(["save", "--scope", "project", "--summary", "Proxy listens on 8443"], { cwd: dk }).id, /^projects\/edge-proxy\//);
  // projects stay apart
  assert.doesNotMatch(s.run(["index"], { cwd: py }).out, /SSO button/);
  // home and home-level folders are never a project, even with a CLAUDE.md in them
  fs.writeFileSync(path.join(s.home, "CLAUDE.md"), "# me\n");
  assert.match(s.run(["save", "--scope", "project", "--summary", "x y z"], { cwd: s.home, allowFail: true }).err, /no project memory/);
  const dl = path.join(s.home, "Downloads"); fs.mkdirSync(dl); fs.writeFileSync(path.join(dl, "package.json"), "{}");
  assert.match(s.run(["save", "--scope", "project", "--summary", "x y z"], { cwd: dl, allowFail: true }).err, /no project memory/);
});

test("global vs project: no-project saves are refused, global saves with project names are refused, other projects are a fallback", () => {
  const s = sandbox();
  s.run(["setup", "--tools", "cursor", "--scope", "project", "--no-mcp", "--no-schedule", "--yes"]);
  fs.mkdirSync(path.join(s.repo, "deploy"));
  fs.writeFileSync(path.join(s.repo, "deploy", "rollout.yaml"), "apiVersion: argoproj.io/v1alpha1\nkind: Rollout\nmetadata:\n  name: payments-api\n  namespace: prod-a\n");
  // a global note that names this project's things is refused, with how to split it
  const bad = s.run(["save", "--scope", "global", "--summary", "Canary for payments-api: 5% traffic, promote after 30 min"], { allowFail: true });
  assert.match(bad.err, /refused: looks specific to one project \("payments-api"\)/);
  assert.match(s.run(["save", "--scope", "global", "--summary", "Canary in namespace prod-a at 5%"], { allowFail: true }).err, /"prod-a"/);
  assert.match(s.run(["save", "--scope", "global", "--summary", "Logs are in /Users/me/work/logs"], { allowFail: true }).err, /\/Users\/me\/work\/logs/);
  // local addresses are the same everywhere: not project-specific; real ones are
  assert.match(s.run(["save", "--scope", "global", "--summary", "Dev servers: bind 127.0.0.1, not 0.0.0.0, unless they must be reachable"]).out, /created/);
  assert.match(s.run(["save", "--scope", "global", "--summary", "The DB is at 10.2.3.4"], { allowFail: true }).err, /"10\.2\.3\.4"/);
  s.json(["save", "--scope", "global", "--summary", "Canary onboarding: 5% traffic, watch errors 30 min, then promote; rollback = scale canary to 0"]);
  s.json(["save", "--scope", "project", "--summary", "Canary here: service payments-api in namespace prod-a"]);
  assert.match(s.run(["save", "--scope", "global", "--summary", "Docs examples may use namespace prod-a", "--force"]).out, /created/, "force keeps it");
  // outside a git repo: only global, project saves refused, the overview says so
  const loose = path.join(s.root, "loose"); fs.mkdirSync(loose);
  assert.match(s.run(["save", "--scope", "project", "--summary", "Tests run on port 4000"], { cwd: loose, allowFail: true }).err, /no project memory[\s\S]*Ask the user/);
  assert.match(s.run(["index"], { cwd: loose }).out, /no project memory for this folder/);
  // project B: finds the global how-to, not A's names
  const b = path.join(s.root, "orders"); fs.mkdirSync(b);
  execFileSync("git", ["init", "-q", b]); execFileSync("git", ["-C", b, "remote", "add", "origin", "git@github.com:you/orders.git"]);
  const hits = s.run(["recall", "canary onboarding"], { cwd: b }).out;
  assert.match(hits, /global\/canary-onboarding/); assert.doesNotMatch(hits, /prod-a/);
  // asked for A on purpose: mem projects + scope projects/<id>
  assert.match(s.run(["projects"], { cwd: b }).out, /projects\/you-demo-app {3}notes 1/);
  assert.match(s.run(["recall", "canary", "--scope", "projects/you-demo-app"], { cwd: b }).out, /payments-api/);
  // nothing here or in global: other projects are shown, labeled
  const fb = s.run(["recall", "payments-api service"], { cwd: b }).out;
  assert.match(fb, /from other projects[\s\S]*projects\/you-demo-app\/canary-here/);
});

test("recipes: stored here, run by the workflow: save, find, get, report results, new versions", () => {
  const s = sandbox();
  s.run(["setup", "--tools", "cursor", "--scope", "project", "--no-schedule", "--yes"]);
  const env = {};
  const v1 = path.join(s.root, "export.mjs"); fs.writeFileSync(v1, "export default async ({ page }) => { await page.click('#export'); };\n");
  const saved = s.json(["recipe", "save", "--goal", "export monthly report", "--script", v1, "--url", "https://site-x.example.com/app",
    "--check", "report.csv exists with a month,total header", "--input", "month=2026-11", "--secret", "password=SITE_X_PASSWORD"], { env });
  assert.equal(saved.id, "projects/you-demo-app/recipes/export-monthly-report"); assert.equal(saved.version, 1);
  // outside a git repo a recipe is refused, never silently global
  const loose = path.join(s.root, "loose"); fs.mkdirSync(loose);
  assert.match(s.run(["recipe", "save", "--goal", "x", "--script", v1], { cwd: loose, allowFail: true }).err, /no project memory/);
  assert.ok(saved.script.endsWith("v1.mjs") && fs.existsSync(saved.script));
  // the workflow looks it up and gets everything it needs to run it itself
  const f = s.json(["recipe", "find", "--goal", "export the monthly report", "--url", "https://site-x.example.com/other"], { env });
  assert.equal(f.found, true); assert.equal(f.runtime, "playwright"); assert.equal(f.script, saved.script);
  assert.deepEqual(f.inputs, { month: "2026-11" }); assert.deepEqual(f.secrets_from_env, { password: "SITE_X_PASSWORD" });
  assert.deepEqual(f.success_check, ["report.csv exists with a month,total header"]);
  assert.equal(s.json(["recipe", "find", "--goal", "export monthly report", "--url", "https://other.example.com/"], { env }).found, false);
  // the workflow reports results; failures and fixes become a new version, the old one is kept
  s.json(["recipe", "result", saved.id, "success"], { env });
  const fail = s.json(["recipe", "result", "export-monthly-report", "fail", "--note", "button #export not found"], { env });
  assert.equal(fail.runs, 2); assert.equal(fail.fail, 1); assert.equal(fail.last_ok, false);
  const v2 = path.join(s.root, "export-fixed.mjs"); fs.writeFileSync(v2, "export default async ({ page }) => { await page.click('#export-v2'); };\n");
  const saved2 = s.json(["recipe", "save", "--goal", "export monthly report", "--script", v2], { env });
  assert.equal(saved2.version, 2); assert.equal(saved2.created, false);
  assert.ok(fs.existsSync(saved.script), "version 1 kept");
  const g = s.json(["recipe", "get", saved.id], { env });
  assert.equal(g.version, 2); assert.ok(g.script.endsWith("v2.mjs")); assert.deepEqual(g.inputs, { month: "2026-11" });
  assert.match(s.run(["status"], { env }).out, /1 failing/);
  // risky goals are marked side_effects; secrets in scripts are refused
  const pay = path.join(s.root, "pay.sh"); fs.writeFileSync(pay, "echo pay\n");
  assert.equal(s.json(["recipe", "get", s.json(["recipe", "save", "--goal", "pay supplier invoice", "--script", pay, "--runtime", "bash"], { env }).id], { env }).side_effects, true);
  const leak = path.join(s.root, "leak.sh"); fs.writeFileSync(leak, "curl -H 'Authorization: Bearer abcdefghijklmnopqrstuvwxyz123456'\n");
  assert.match(s.run(["recipe", "save", "--goal", "call api", "--script", leak, "--runtime", "bash"], { env, allowFail: true }).err, /secret/);
});

test("ask: memory only when no vector DB is configured", () => {
  const s = sandbox();
  s.run(["setup", "--tools", "cursor", "--scope", "project", "--no-schedule", "--yes"]);
  s.json(["save", "--scope", "project", "--summary", "Deploys run every Friday at 10am", "--force"]);
  const a = s.json(["ask", "when do deploys run"]);
  assert.equal(a.route, "memory");
  const b = s.json(["ask", "what does the security policy document say about key rotation"]);
  assert.match(b.reason, /no vector_db configured/);
});

test("MCP server: tools listed, save and recall through MCP, same notes as the CLI", async () => {
  const s = sandbox();
  s.run(["setup", "--tools", "cursor", "--scope", "project", "--no-schedule", "--yes"]);
  const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
  const { StdioClientTransport } = await import("@modelcontextprotocol/sdk/client/stdio.js");
  const client = new Client({ name: "test", version: "1" });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [CLI, "mcp"], env: s.env, cwd: s.repo }));
  const names = (await client.listTools()).tools.map((t) => t.name);
  for (const n of ["memory_index", "memory_recall", "memory_open", "memory_save", "memory_feedback", "recipe_find", "recipe_get", "recipe_result", "recipe_save", "memory_project_use", "team_path", "team_runs"])
    assert.ok(names.includes(n), n);
  const saved = await client.callTool({ name: "memory_save", arguments: { summary: "Tests run with vitest in watch mode", scope: "project", project_dir: s.repo } });
  assert.match(saved.content[0].text, /created/);
  // a note can be named as id, name or query (agents mix them up)
  const savedId = JSON.parse(saved.content[0].text).id;
  for (const key of ["id", "name", "query"]) {
    const o = await client.callTool({ name: "memory_open", arguments: { [key]: savedId, project_dir: s.repo } });
    assert.ok(!o.isError, key); assert.match(o.content[0].text, /vitest/);
  }
  assert.ok(!(await client.callTool({ name: "memory_feedback", arguments: { query: savedId, outcome: "success", project_dir: s.repo } })).isError);
  assert.equal((await client.callTool({ name: "memory_open", arguments: { project_dir: s.repo } })).isError, true, "no note named: a clear error");
  const noScope = await client.callTool({ name: "memory_save", arguments: { summary: "Tests run with vitest", project_dir: s.repo } });
  assert.equal(noScope.isError, true, "scope is required");
  for (const gone of ["board_post", "board_read", "board_promote"]) assert.ok(!names.includes(gone), gone);
  const leak = await client.callTool({ name: "memory_save", arguments: { summary: "password: hunter22222", scope: "global" } });
  assert.equal(leak.isError, true);
  await client.close();
  assert.match(s.run(["recall", "vitest"]).out, /vitest/);
});

test("mem save accepts the forms agents guess, and a wrong one shows the usage", () => {
  const s = sandbox();
  const note = (r) => fs.readFileSync(JSON.parse(r.out).file, "utf8");
  // plain text: short name first, then the text; first sentence becomes the summary, all of it the body
  const a = s.run(["save", "--scope", "project", "health-endpoint-rules", "GET /health returns JSON. POST /health returns 404."]);
  assert.match(JSON.parse(a.out).id, /health-endpoint-rules$/);
  assert.match(note(a), /summary: GET \/health returns JSON\./);
  assert.match(note(a), /POST \/health returns 404/);
  // guessed option names
  const b = s.run(["save", "--title", "Tests use node:test", "--text", "Run with node --test", "--kind", "lesson", "--scope", "global"]);
  assert.match(note(b), /type: lesson[\s\S]*Run with node --test/);
  // text after --summary is kept as the body (it used to be dropped)
  const c = s.run(["save", "--summary", "Port comes from PORT env", "--scope", "global", "--", "Default 3000 when unset"]);
  assert.match(note(c), /Default 3000 when unset/);
  // help and errors show how to call it
  assert.match(s.run(["save", "--help"]).out, /usage: mem save --scope global\|project --summary/);
  // the scope as the first word, or --drawer: accepted on the first try
  assert.match(JSON.parse(s.run(["save", "global", "Python's http.server returns 501 for methods without a do_ handler"]).out).id, /^global\//);
  assert.match(JSON.parse(s.run(["save", "--drawer", "project", "--summary", "Unknown methods return 404 here"]).out).id, /^projects\/you-demo-app\//);
  // no drawer chosen: refused with how to choose (whoever saves decides, from what the note says)
  assert.match(s.run(["save", "--summary", "Port comes from PORT env"], { allowFail: true }).err, /choose where this note belongs[\s\S]*true in any repo/);
  const bad = s.run(["save", "--frobnicate", "x"], { allowFail: true });
  assert.notEqual(bad.code, 0);
  assert.match(bad.err, /usage: mem save --scope/);
});

test("Claude Code hooks: setup installs them next to the user's own hooks, they add memory context and ask once to save, uninstall removes only ours", () => {
  const s = sandbox();
  const settings = path.join(s.repo, ".claude", "settings.json");
  fs.mkdirSync(path.dirname(settings), { recursive: true });
  const mine = { permissions: { allow: ["Bash(ls:*)"] }, hooks: { Stop: [{ hooks: [{ type: "command", command: "echo mine" }] }] } };
  fs.writeFileSync(settings, JSON.stringify(mine));
  s.run(["setup", "--tools", "claude", "--scope", "project", "--no-mcp", "--no-schedule", "--yes"]);
  s.run(["setup", "--tools", "claude", "--scope", "project", "--no-mcp", "--no-schedule", "--yes"]); // re-run: no duplicates
  const j = JSON.parse(fs.readFileSync(settings, "utf8"));
  for (const ev of ["SessionStart", "SubagentStart", "UserPromptSubmit", "PreToolUse", "Stop", "SubagentStop"])
    assert.equal(j.hooks[ev].flatMap((g) => g.hooks).filter((h) => h.command.endsWith("# agent-memory")).length, 1, ev);
  assert.ok(j.hooks.Stop.some((g) => g.hooks.some((h) => h.command === "echo mine")));
  assert.deepEqual(j.permissions, mine.permissions);

  const hook = (input) => {
    const r = spawnSync(process.execPath, [CLI, "hook"], { cwd: s.repo, env: s.env, input: JSON.stringify(input), encoding: "utf8" });
    assert.equal(r.status, 0);
    return r.stdout.trim() ? JSON.parse(r.stdout) : null;
  };
  // start: the memory index goes into the context
  assert.match(hook({ hook_event_name: "SessionStart", cwd: s.repo }).hookSpecificOutput.additionalContext, /memory is empty/);
  s.run(["save", "--scope", "project", "--summary", "Use port 4000 for local servers", "--type", "fact"]);
  const sub = hook({ hook_event_name: "SubagentStart", cwd: s.repo, agent_type: "x" }).hookSpecificOutput;
  assert.equal(sub.hookEventName, "SubagentStart");
  assert.match(sub.additionalContext, /port 4000[\s\S]*sub-agent\. Apply the notes above that fit your step[\s\S]*Every save picks a drawer/);
  assert.match(hook({ hook_event_name: "SessionStart", cwd: s.repo }).hookSpecificOutput.additionalContext, /Before you plan, go through the notes above and apply the ones that fit/);

  // stop: real work without a save -> asked once; otherwise no output
  const tx = (name, lines) => { const f = path.join(s.root, name); fs.writeFileSync(f, lines.map((l) => JSON.stringify(l)).join("\n")); return f; };
  const user = (text) => ({ type: "user", message: { role: "user", content: text } });
  const tool = (name, input = {}) => ({ type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", name, input }] } });
  const worked = tx("worked.jsonl", [user("build it"), tool("Write"), tool("Edit"), tool("Bash", { command: "node --test" })]);
  const stop = hook({ hook_event_name: "Stop", cwd: s.repo, transcript_path: worked, stop_hook_active: false });
  assert.equal(stop.decision, "block");
  assert.match(stop.reason, /save it now[\s\S]*If a note turned out wrong[\s\S]*fail[\s\S]*same name[\s\S]*exact command that actually ran/);
  assert.equal(hook({ hook_event_name: "Stop", cwd: s.repo, transcript_path: worked, stop_hook_active: true }), null);
  const savedCli = tx("saved.jsonl", [user("build it"), tool("Write"), tool("Edit"), tool("Bash", { command: 'mem save --summary "x"' })]);
  assert.equal(hook({ hook_event_name: "Stop", transcript_path: savedCli }), null);
  const savedMcp = tx("saved-mcp.jsonl", [user("build it"), tool("Write"), tool("Edit"), tool("mcp__agent-memory__memory_save")]);
  assert.equal(hook({ hook_event_name: "Stop", transcript_path: savedMcp }), null);
  const chatOnly = tx("chat.jsonl", [user("build it"), tool("Write"), tool("Edit"), user("thanks, what time is it?"), tool("Read")]);
  assert.equal(hook({ hook_event_name: "Stop", transcript_path: chatOnly }), null); // earlier turns don't count
  // paused to ask the user at a checkpoint: not finished, no check
  const say = (text) => ({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text }] } });
  const paused = tx("paused.jsonl", [user("build it"), tool("Write"), tool("Edit"), say("Plan ready.\n\n**Approve to proceed?**")]);
  assert.equal(hook({ hook_event_name: "Stop", transcript_path: paused }), null);
  assert.equal(hook({ hook_event_name: "Stop", transcript_path: worked, last_assistant_message: "Shall I continue?" }), null);
  // once per session: after the check ran, later stops are quiet even with new work
  const feedback = { type: "user", isMeta: true, message: { role: "user", content: `Stop hook feedback:\n${stop.reason}` } };
  const again = tx("again.jsonl", [user("build it"), tool("Write"), tool("Edit"), say("Done."), feedback, say("Nothing to save."),
    user("now add tests"), tool("Write"), tool("Bash", { command: "node --test" }), say("Tests added.")]);
  assert.equal(hook({ hook_event_name: "Stop", transcript_path: again }), null);
  // sub-agents: the lead saves for the team, so no check by default
  assert.equal(hook({ hook_event_name: "SubagentStop", agent_transcript_path: worked, stop_hook_active: false }), null);
  fs.writeFileSync(path.join(s.mem, "memory.config.yaml"), "hooks:\n  save_check_subagents: true\n");
  const subStop = hook({ hook_event_name: "SubagentStop", agent_transcript_path: worked, stop_hook_active: false });
  assert.match(subStop.reason, /same final report/);
  assert.equal(hook({ hook_event_name: "Stop", transcript_path: path.join(s.root, "missing.jsonl") }), null);
  // a team run was closed (its report.md written in memory's teams/ folder): asked once, even if something was saved
  const runDir = path.join(s.mem, "projects", "you-demo-app", "teams", "story-x");
  const closed = tx("closed.jsonl", [user("deliver it"), tool("mcp__agent-memory__memory_save"), tool("Agent"), tool("Write", { file_path: path.join(runDir, "report.md"), content: "# report" })]);
  const team = hook({ hook_event_name: "Stop", transcript_path: closed });
  assert.match(team.reason, /a team run was closed[\s\S]*rules and constraints the user gave[\s\S]*as project notes[\s\S]*decisions about this project[\s\S]*as global notes[\s\S]*global = true in any repo/);
  // the same run paused at a checkpoint (no report.md yet): no check, even without a "?"
  fs.mkdirSync(runDir, { recursive: true });
  const midRun = tx("midrun.jsonl", [user("deliver it"), tool("Agent"), tool("Write", { file_path: path.join(runDir, "backlog.md"), content: "x" }), tool("Edit"),
    say("## Checkpoint\n\n**Approve this plan to start implementation, or let me know what to change.**")]);
  assert.equal(hook({ hook_event_name: "Stop", transcript_path: midRun }), null, "a team run without report.md isn't finished");
  const midRunQuiet = tx("midrun2.jsonl", [user("deliver it"), tool("Agent"), tool("Write", { file_path: path.join(runDir, "status.md"), content: "x" }), tool("Edit"), say("Step 2 done.")]);
  assert.equal(hook({ hook_event_name: "Stop", transcript_path: midRunQuiet }), null);
  fs.writeFileSync(path.join(runDir, "report.md"), "# report\n");
  // a normal session asking for approval without a "?" is a checkpoint too
  assert.equal(hook({ hook_event_name: "Stop", transcript_path: worked, last_assistant_message: "Plan is ready.\n\nApprove this plan to start, or let me know what to change." }), null);
  const localRun = tx("local.jsonl", [user("deliver it"), tool("mcp__agent-memory__memory_save"), tool("Write", { file_path: path.join(s.repo, ".sdlc-team", "r", "report.md") })]);
  assert.equal(hook({ hook_event_name: "Stop", transcript_path: localRun }), null, "a run kept outside memory is not memory's business");
  // an open session is told only what changed since it last saw memory, and nothing when nothing changed
  const prompt = (sid) => hook({ hook_event_name: "UserPromptSubmit", session_id: sid, cwd: s.repo });
  hook({ hook_event_name: "SessionStart", session_id: "s1", cwd: s.repo });
  assert.equal(prompt("s1"), null, "nothing changed: no output, 0 tokens");
  s.run(["save", "--scope", "project", "--summary", "Prod deploy uses port 8443", "--name", "prod-port"]);
  const up = prompt("s1").hookSpecificOutput;
  assert.equal(up.hookEventName, "UserPromptSubmit");
  assert.match(up.additionalContext, /^Memory changed[\s\S]*\+ new {5}projects\/you-demo-app\/prod-port: Prod deploy uses port 8443/);
  assert.doesNotMatch(up.additionalContext, /port 4000/, "unchanged notes are not repeated");
  assert.equal(prompt("s1"), null, "each change is told once");
  s.run(["save", "--scope", "project", "--summary", "Prod deploy uses port 9443 now", "--name", "prod-port"]);
  s.run(["feedback", "prod-port", "fail"]);
  const up2 = prompt("s1").hookSpecificOutput.additionalContext;
  assert.match(up2, /✗ wrong {3}projects\/you-demo-app\/prod-port/, "latest change of a note wins");
  s.run(["forget", "prod-port"]);
  assert.match(prompt("s1").hookSpecificOutput.additionalContext, /- deleted projects\/you-demo-app\/prod-port/);
  assert.equal(prompt("resumed-session"), null, "a session mem didn't start begins counting now");
  // a note made and deleted between two messages is not news
  s.run(["save", "--scope", "project", "--summary", "Temporary thing to try", "--name", "tmp-try"]); s.run(["forget", "tmp-try"]);
  assert.equal(prompt("s1"), null);
  // only what matters to what the session was shown: a small overview, then a change to a note that isn't in it
  fs.writeFileSync(path.join(s.mem, "memory.config.yaml"), "retrieval:\n  l0_budget_tokens: 40\n");
  for (const [n, sum] of [["a-one", "Alpha service uses gRPC"], ["b-two", "Beta jobs run nightly"], ["c-three", "Gamma cache is Redis"]])
    s.run(["save", "--scope", "project", "--summary", sum, "--name", n, "--force"]);
  for (let i = 0; i < 3; i++) s.run(["feedback", "a-one", "success"]);
  for (let i = 0; i < 3; i++) s.run(["feedback", "c-three", "fail"]);
  const start = hook({ hook_event_name: "SessionStart", session_id: "s2", cwd: s.repo }).hookSpecificOutput.additionalContext;
  assert.match(start, /a-one/); assert.doesNotMatch(start, /c-three/, "low score: not in the small overview");
  s.run(["save", "--scope", "project", "--summary", "Gamma cache is Redis 7", "--name", "c-three"]);   // edit a note the session wasn't shown, still low score
  assert.equal(prompt("s2"), null, "a change to a note the session wasn't shown: nothing, search has it");
  s.run(["save", "--scope", "project", "--summary", "Alpha service uses gRPC with TLS", "--name", "a-one"]); // edit a shown note
  assert.match(prompt("s2").hookSpecificOutput.additionalContext, /~ updated projects\/you-demo-app\/a-one: Alpha service uses gRPC with TLS/);
  assert.equal(spawnSync(process.execPath, [CLI, "hook"], { env: s.env, input: "not json", encoding: "utf8" }).status, 0); // never breaks the session

  s.run(["uninstall"]);
  const after = JSON.parse(fs.readFileSync(settings, "utf8"));
  assert.deepEqual(after, mine);
});
