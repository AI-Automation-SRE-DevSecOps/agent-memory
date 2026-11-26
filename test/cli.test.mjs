// End-to-end tests. Everything runs in temporary folders: HOME and MEM_HOME are fake, no real config is touched.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const CLI = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "dist", "cli.js");

function sandbox() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agent-memory-test-"));
  const home = path.join(root, "home"), mem = path.join(root, "mem"), repo = path.join(root, "repo");
  fs.mkdirSync(home); fs.mkdirSync(repo);
  execFileSync("git", ["init", "-q", repo]);
  execFileSync("git", ["-C", repo, "remote", "add", "origin", "git@github.com:you/demo-app.git"]);
  const env = { ...process.env, HOME: home, MEM_HOME: mem, MEM_PROJECT: "", MEM_APP: "", MEM_TEAM: "", MEM_LLM_STUB: "" };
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
  assert.match(fs.readFileSync(path.join(s.repo, "CLAUDE.md"), "utf8"), /mem save --summary/);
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
  const p = s.json(["save", "--summary", "This repo uses Postgres 16 for storage"]);
  assert.equal(p.id.split("/").slice(0, 2).join("/"), "projects/you-demo-app");
  // required field
  assert.match(s.run(["save", "--summary", "Use OIDC first", "--type", "decision"], { allowFail: true }).err, /needs a "reason"/);
  s.json(["save", "--summary", "Use OIDC login first", "--type", "decision", "--field", "reason=client needs SSO now"]);
  // secret
  assert.match(s.run(["save", "--summary", "staging api_key: sk-live-ABCDEFGHIJKLMNOPQRSTUV"], { allowFail: true }).err, /secret/);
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

test("feedback changes ranking; index is a rebuildable cache", () => {
  const s = sandbox();
  s.run(["setup", "--tools", "cursor", "--scope", "project", "--no-schedule", "--yes"]);
  s.json(["save", "--summary", "Migration lock: raise lock timeout to 30s", "--name", "migration-raise-timeout", "--type", "lesson"]);
  s.json(["save", "--summary", "Migration lock: create index concurrently instead", "--name", "migration-concurrently", "--type", "lesson", "--force"]);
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
  s.json(["save", "--summary", "Site X asks for a 2FA code after login", "--name", "site-x-2fa", "--tags", "site-x,login"]);
  s.json(["save", "--summary", "On site X wait for the 2FA code field after login", "--name", "site-x-login", "--tags", "site-x,login", "--force"]);
  s.json(["save", "--summary", "Recipe notes: see [[site-x-login]] before running", "--name", "export-tips", "--force"]);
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
  assert.match(rep, /BLOCKED: new note without an exact quote/);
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
  const a = s.json(["save", "--summary", "Deploy runs every Friday morning", "--name", "deploy-friday"]).id;
  const b = s.json(["save", "--summary", "Deploys happen on Friday mornings", "--name", "deploy-day", "--force"]).id;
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

test("dreamer: mass-deletion brake stops a plan that removes too much", () => {
  const s = sandbox();
  s.run(["setup", "--tools", "cursor", "--scope", "project", "--no-schedule", "--yes"]);
  const ids = [];
  for (const t of ["alpha deploy steps", "beta deploy steps", "gamma deploy steps", "delta release notes", "epsilon release notes"])
    ids.push(s.json(["save", "--summary", `${t} for the service`, "--force"]).id);
  const stub = path.join(s.root, "plan.json");
  fs.writeFileSync(stub, JSON.stringify({ operations: ids.slice(0, 3).map((id) => ({ op: "delete", targets: [id], reason: "old" })) }));
  assert.match(s.run(["dream"], { env: { MEM_LLM_STUB: stub } }).out, /stopped: would remove 3 of 5/);
});

test("team board: parallel writers, filters, close, promote", async () => {
  const s = sandbox();
  s.run(["setup", "--tools", "cursor", "--scope", "project", "--no-schedule", "--yes"]);
  const writers = Array.from({ length: 6 }, (_, w) => new Promise((resolve, reject) => {
    const script = `for i in $(seq 1 15); do node ${JSON.stringify(CLI)} board post --run r1 --role dev${w} --kind note --title "n$i" >/dev/null || exit 1; done`;
    const p = spawn("bash", ["-c", script], { env: s.env, cwd: s.repo });
    p.on("exit", (c) => (c === 0 ? resolve() : reject(new Error(`writer ${w} failed`))));
  }));
  await Promise.all(writers);
  assert.equal(s.run(["board", "read", "--run", "r1", "--json"]).out ? JSON.parse(s.run(["board", "read", "--run", "r1", "--json"]).out).length : 0, 90);
  const q = s.run(["board", "post", "--run", "r1", "--role", "dev", "--kind", "question", "--to", "ba", "--title", "Which IdP?"]).out.split(" ")[0];
  assert.match(s.run(["board", "read", "--run", "r1", "--for", "ba", "--status", "open"]).out, /Which IdP/);
  s.run(["board", "reply", q, "--run", "r1", "--role", "ba", "--to", "dev", "--title", "Okta sandbox"]);
  assert.match(s.run(["board", "read", "--run", "r1", "--for", "ba", "--status", "open"]).out, /no posts/);
  const issue = s.run(["board", "post", "--run", "r1", "--role", "qc", "--kind", "issue", "--to", "dev", "--title", "Logout loops"]).out.split(" ")[0];
  s.run(["board", "close", issue, "--run", "r1", "--role", "dev"]);
  assert.match(s.run(["board", "thread", issue, "--run", "r1"]).out, /issue\/closed/);
  s.run(["board", "post", "--run", "r1", "--role", "ba", "--kind", "decision", "--to", "all", "--title", "Use OIDC first", "--body", "client needs SSO now"]);
  const promoted = s.json(["board", "promote", "--run", "r1"]);
  assert.equal(promoted.length, 1);
  assert.match(s.run(["recall", "OIDC"]).out, /decision/);
  assert.equal(s.json(["board", "promote", "--run", "r1"]).length, 0, "promote is safe to repeat");
  s.json(["board", "archive", "--run", "r1"]);
  assert.match(s.run(["board", "read", "--run", "r1"]).out, /no posts/);
});

test("recipes: stored here, run by the workflow: save, find, get, report results, new versions", () => {
  const s = sandbox();
  s.run(["setup", "--tools", "cursor", "--scope", "project", "--no-schedule", "--yes"]);
  const env = { MEM_APP: "report-bot" };
  const v1 = path.join(s.root, "export.mjs"); fs.writeFileSync(v1, "export default async ({ page }) => { await page.click('#export'); };\n");
  const saved = s.json(["recipe", "save", "--goal", "export monthly report", "--script", v1, "--url", "https://site-x.example.com/app",
    "--check", "report.csv exists with a month,total header", "--input", "month=2026-11", "--secret", "password=SITE_X_PASSWORD"], { env });
  assert.equal(saved.id, "apps/report-bot/recipes/export-monthly-report"); assert.equal(saved.version, 1);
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
  s.json(["save", "--summary", "Deploys run every Friday at 10am", "--force"]);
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
  for (const n of ["memory_index", "memory_recall", "memory_open", "memory_save", "memory_feedback", "recipe_find", "recipe_get", "recipe_result", "recipe_save", "board_read", "board_post"])
    assert.ok(names.includes(n), n);
  const saved = await client.callTool({ name: "memory_save", arguments: { summary: "Tests run with vitest in watch mode", project_dir: s.repo } });
  assert.match(saved.content[0].text, /created/);
  const leak = await client.callTool({ name: "memory_save", arguments: { summary: "password: hunter22222", scope: "global" } });
  assert.equal(leak.isError, true);
  await client.close();
  assert.match(s.run(["recall", "vitest"]).out, /vitest/);
});
