# agent-memory

Long-term memory for your AI tools. Tell it something once, and Claude Code, Cursor, your CLI workflows and your multi-agent skills all remember it.

- **One memory, every tool**: plain Markdown notes in one folder (`~/.agent-memory`), reachable through an MCP server and a `mem` command.
- **Cheap**: searching happens locally (SQLite) and costs no tokens; the AI only reads the few notes it needs.
- **Learns**: notes that help rank higher, wrong ones sink, unused ones fade.
- **Cleans itself**: a weekly "dreamer" merges duplicates, fixes contradictions and drops stale notes. You approve the changes, and every cleanup can be undone.
- **Saves LLM calls**: working scripts for repeated browser/automation tasks are stored as "recipes". Your workflow replays them instead of asking the AI again. This tool stores them; your workflow runs them.
- **Team board**: sub-agents (BA, Dev, QC, ...) share decisions and questions while they work.
- **Portable**: copy the folder or sync it with a private git repo, and your memory moves with you.

---

## 1. Install

Requirements: macOS or Linux, Node.js 20+, git. For the weekly cleanup, one AI command-line tool, logged in: the Claude Code CLI (`claude`) or the Cursor CLI (`cursor-agent`, log in once with `agent login`). Pick it with `llm.provider` in `templates/memory.config.yaml`.

```bash
git clone git@github.com:AI-Automation-SRE-DevSecOps/agent-memory.git
cd agent-memory
npm install
```

That's it, and `mem` now works from any folder. `npm install` builds the tool and installs a **copy** of it globally (in npm's global folder, e.g. `/opt/homebrew/lib/node_modules/agent-memory`). So `mem`, Claude Code, Cursor and the scheduled job keep working even if you move or delete this repo folder.

- Remove the command: `npm uninstall -g agent-memory` (run `mem uninstall` first to disconnect your tools).
- If npm can't write to its global folder (permissions), fix that ([npm guide](https://docs.npmjs.com/resolving-eacces-permissions-errors-when-installing-packages-globally)), or use `AGENT_MEMORY_NO_GLOBAL=1 npm install` followed by `npm link`. With `npm link`, the repo must stay in place.
- Without cloning: `npm install -g git+ssh://git@github.com/AI-Automation-SRE-DevSecOps/agent-memory.git`

## 2. Set up (one command)

```bash
mem setup
```

It asks three questions:

```
? Which tools do you use? (claude, cursor, or both: claude,cursor) [claude,cursor]
? Apply to all your projects (user) or only this folder (project)? [user]
? Back up memory to a private git repo? Paste its URL, or leave empty for no backup []

✔ memory folder ready (/Users/you/.agent-memory)
✔ Claude Code connected (all projects)
✔ Cursor connected (all projects)
  note: Cursor keeps user-wide rules in its settings: paste the output of `mem instructions` into Cursor Settings > Rules > User Rules
✔ cleanup scheduled (0 3 * * 0)
Done. Your AI tools now have memory. Check anytime with: mem status
```

What it did:

| Tool | "all projects" (user) | "only this folder" (project) |
|---|---|---|
| Claude Code | adds a memory block to `~/.claude/CLAUDE.md`, registers the MCP server for your user | adds the block to `./CLAUDE.md`, writes `./.mcp.json` |
| Cursor | registers the MCP server in `~/.cursor/mcp.json` (rules: paste `mem instructions` into Cursor's User Rules) | writes `./.cursor/rules/agent-memory.mdc` and `./.cursor/mcp.json` |

Your existing files are never overwritten. The tool adds one marked block (`<!-- agent-memory:start --> ... <!-- agent-memory:end -->`), and `mem uninstall` removes exactly that block. If a project has both `CLAUDE.md` and `AGENTS.md`, setup adds `@AGENTS.md` to `CLAUDE.md`, because otherwise Claude Code ignores `AGENTS.md`.

Without questions (scripts, CI):

```bash
mem setup --tools claude,cursor --scope user --yes
mem setup --tools claude --scope project --yes               # only the current folder
mem setup --sync git@github.com:you/my-memory.git --sync-mode auto --yes
```

### If your company blocks MCP (e.g. Cursor at work)

The memory works without MCP. The AI runs the `mem` command in its terminal instead of calling MCP tools. It's the same memory and the same features.

```bash
# this folder only: writes .cursor/rules/agent-memory.mdc, no mcp.json
cd your-repo
mem setup --tools cursor --scope project --no-mcp

# or all projects: then paste the printed rules into Cursor Settings > Rules > User Rules
mem setup --tools cursor --scope user --no-mcp
mem instructions --cli
```

- **Requirement:** the Cursor agent must be allowed to run terminal commands. If your company blocks that too, the agent can't reach the memory.
- **Approvals:** Cursor asks before each command. If your policy allows it, add `mem` to the agent's auto-run command allowlist in Cursor's settings so it runs without asking.
- **Keeping it private:** if you don't want to commit the rule file for your teammates, add `.cursor/rules/agent-memory.mdc` to `.git/info/exclude`.
- **Check it works:** ask Cursor *"what do you remember about this project?"*. It should run `mem index`.
- **Claude Code works the same way:** `mem setup --tools claude --no-mcp`. Allow `Bash(mem:*)` in `~/.claude/settings.json` to skip prompts.
- **Switching back:** run `mem setup` without `--no-mcp`. Switching to `--no-mcp` later removes the old MCP entry.

### On another computer

```bash
# install as in step 1, then:
mem setup --from git@github.com:you/my-memory.git
```

This downloads your memory, connects your tools and rebuilds the search index. Projects are recognised by their git remote, so the same repo in a different folder gets the same memory.

> Use a **private** repo. Memory holds your preferences and project details. Secrets are blocked from being saved, so they never reach the repo.

## 3. Everyday use

There is nothing to do. Chat with Claude or Cursor and run your workflows as usual. The memory block tells the AI to check memory before a task, save lasting facts after, and report which notes helped.

Things you can say: *"remember that I prefer bun"*, *"forget the note about Node 20"*, *"what do you remember about this project?"*

| Command | What it does |
|---|---|
| `mem status` | what is stored, what is connected, when the next cleanup runs, any warnings |
| `mem dream` | run the cleanup now and show the proposal |
| `mem dream apply` | apply the waiting proposal (undo: `git -C ~/.agent-memory revert HEAD`) |
| `mem dream discard` | drop the waiting proposal |
| `mem sync` | back up now (git commit, pull, push) |
| `mem uninstall` | disconnect everything; your notes are kept |

---

## 4. Use cases

### Normal chats (Claude Code, Cursor)
Works right after `mem setup`.

### A workflow (in its own project) whose agent calls `claude -p` or `cursor-agent -p`
This tool only **stores** memory and recipes. Your workflow project runs things. It inherits the rules from `CLAUDE.md` / Cursor rules, so its agent checks memory and saved recipes by itself:

```
agent gets a browser task
  -> recipe_find / mem recipe find --goal ".." --url ..
     found:     run the saved script yourself (path, inputs, env secrets, success check are returned)
                -> mem recipe result <id> success|fail
     not found, or it failed: do the task, write a script, run it until it works
                -> mem recipe save --goal ".." --script <file> --url ..   (same name = new version)
```

- **Repeat runs** replay the saved script, so the AI doesn't redo every step.
- **Setup:** `--scope user`, or `--scope project` in the folder the workflow runs in. Don't use `--bare` or `--safe-mode`, because those skip `CLAUDE.md`.
- **Optional:** set `MEM_APP=<workflow-name>` in the workflow's environment so its notes and recipes get their own drawer (`apps/<name>`).
- **Secrets** are stored as env variable **names** only. A script containing a secret value is refused.
- **Goals that pay, delete or submit** are marked `side_effects`. Agents are told never to retry or repair them without asking.
- **A workflow step without an AI agent** can use the same commands from its own code: `mem recipe find` → run → `mem recipe result`.

### A skill that spawns sub-agents (BA, Dev, QC, SRE, ...)
Sub-agents read the same `CLAUDE.md` and memory tools, so notes and recipes work without changes. For the shared team board, the skill passes one line to each sub-agent:

```
Team run: run-2026-11-26-a. Your role: qc.
```

When the team is done, the orchestrator runs:

```bash
mem board promote --run run-2026-11-26-a   # lasting decisions/lessons -> project memory
mem board archive --run run-2026-11-26-a
```

Sub-agents defined with their own `tools:` list must include the memory tools (`mcp__agent-memory__*`) or Bash.

### Big documents (vector DB), later
Add a provider to the config. Nothing else changes; memory is still checked first.

```yaml
vector_db:
  - provider: elasticsearch
    url: https://localhost:9200
    index: product-docs
    user_env: ES_USER
    pass_env: ES_PASS
    inference_id: my-e5-endpoint   # optional: ES makes the embeddings (hybrid search); without it, text search only
```

Agents then use `memory_ask` / `mem ask "<question>"`. For a self-signed ECK certificate, set `NODE_EXTRA_CA_CERTS=/path/ca.crt`. You own the document index (chunking and loading your docs).

---

## 5. Settings

**This repo is the source of truth.** To change anything:

1. edit the file here in `templates/`
2. `npm install`: updates the installed copy
3. `mem setup` again with the same options as before (for example `mem setup --tools cursor --scope project --no-mcp --yes`)

| Edit in this repo | `mem setup` copies it to | |
|---|---|---|
| `templates/memory.config.yaml` | `~/.agent-memory/memory.config.yaml` | settings |
| `templates/policy.md` | `~/.agent-memory/policy.md` | what to save / not save / sensitive |
| `templates/instructions.md` (`instructions-cli.md` with `--no-mcp`) | the memory block in `CLAUDE.md` and `.cursor/rules/agent-memory.mdc` | how the AI uses memory |

- **Don't edit the copies.** Each setup overwrites them, and the copies are marked "Managed by `mem setup`".
- **Your data is never touched by setup:** notes, recipes, team boards, scores and history stay as they are.
- **Your setup answers are kept:** a backup repo given once (`--sync`) is remembered on this machine.
- **Cursor "all projects" rules** live in Cursor's settings, so paste `mem instructions` (or `--cli`) there again after changing the instructions.
- **Start a new chat** after setup so the AI picks up the new rules.

**`templates/memory.config.yaml`**: everything adjustable, with comments. The parts people change most:

```yaml
types:                         # add your own kinds of notes
  fact:     { required: [summary] }
  lesson:   { required: [summary], optional: [avoid] }
  decision: { required: [summary, reason] }
  api-endpoint: { required: [summary, url, method] }    # example of your own type

dreamer:
  schedule: "0 3 * * 0"        # cron: every Sunday 03:00
  auto_apply: false            # true = apply cleanups without asking
  max_delete_percent: 20       # refuse a cleanup that deletes more than this

stats:
  keep_raw_days: 90            # older usage lines are folded into one summary per note

policy:
  block_patterns: ["\\bINV-[0-9]{6}\\b"]   # extra things that must never be stored

llm:
  provider: cursor             # AI for the weekly cleanup: claude (default) or cursor
```

**`templates/policy.md`**: plain-English rules for what to save, what not to save and what is sensitive. Agents see this text in the save tool, and `mem policy` prints it. The sensitive part is also **enforced by code**: secret-looking text (API keys, tokens, passwords, private keys, credentials in URLs, plus your `block_patterns`) is refused no matter what the agent does.

---

## 6. How it works

```
~/.agent-memory/                  ← the memory (copy it anywhere)
  memory.config.yaml  policy.md   ← copies of this repo's templates/ (overwritten by mem setup)
  global/                         ← about you, true everywhere
  projects/<owner-repo>/          ← per git project (detected automatically)
  apps/<name>/                    ← per workflow (MEM_APP)
     recipes/<task>/recipe.yaml + v1.mjs, v2.mjs ...
  teams/<run>/board/              ← team boards (one file per post)
  stats/events.jsonl              ← usage log: helped / wrong / used (append-only)
  stats/summary.json              ← old usage folded into one line per note
  .index/  .dreams/  runs/        ← cache, cleanup proposals, run outputs (not synced)
```

- **Notes** are small Markdown files with a header (`name`, `type`, `summary`, `tags`...). You can open and edit them; changes are picked up automatically.
- **Search** uses a local SQLite full-text index that rebuilds itself when files change. Agents get an overview (`mem index`, about 500 tokens), then the top 5 summaries (`mem recall`, about 300 tokens), and open full notes only when needed.
- **Ranking** = text match × note score × freshness. Note score starts at the note's confidence and moves with every "helped" or "wrong" report. Freshness halves every 30 days without use, but never reaches zero.
- **Saving** refuses duplicates ("a similar note exists, update it instead"), missing required fields and secrets.
- **Dreamer** (weekly): folds old usage lines into the summary, groups look-alike notes, and makes one AI call to propose merge/update/delete/create. The call is isolated and read-only: `claude -p` with no tools, no MCP and no CLAUDE.md, or `cursor-agent -p --mode ask` in an empty temporary folder. Code then checks the proposal:
  - no secrets
  - required fields present
  - new facts must quote something you actually typed
  - no mass deletion

  Nothing changes until you apply. Applying moves the scores of merged notes to the new note, rewrites `[[links]]`, and commits to git. It reads only the text you typed in recent Claude Code chats, never tool output, which is where injected instructions come from.
- **Recipes** live in the usage log too, so `mem status` shows which ones work and which are failing.

## 7. Command reference

```
mem setup [--tools claude,cursor] [--scope user|project] [--no-mcp] [--sync <url>] [--from <url>] [--yes]
mem status | uninstall | sync | dream [show|apply|discard] | policy | instructions [--cli]
mem index                                   overview for this folder
mem recall "<query>" [--scope s] [--type t] [--k n] [--json]
mem open <id>
mem save --summary ".." [--body ..] [--type ..] [--scope global|project|app|team] [--name ..] [--tags a,b] [--field k=v] [--force]
mem feedback <id> success|fail
mem forget <id>
mem ask "<question>" [--mode auto|memory|knowledge|both]
mem recipe find --goal ".." [--url ..]       saved script for this task? (path, inputs, env secrets, success check)
mem recipe get <id>                         details of one recipe
mem recipe save --goal ".." --script <file> [--runtime playwright|bash|python] [--url ..] [--check ".."] [--input k=v] [--secret k=ENV] [--side-effects]
mem recipe result <id> success|fail [--note ".."]   report how running it went
mem recipe list
mem board post|reply|read|close|thread|promote|archive --run <id> [--role r] [--kind k] [--to r] [--title ..] [--body ..] [--for r] [--status open] [--since <id>]
mem reindex | compact | mcp | cron dream|sync      (maintenance; normally automatic)
```

`--check` is free text telling the runner how to verify success (e.g. "report.csv exists with a month,total header"). Environment: `MEM_HOME` (memory folder), `MEM_PROJECT`, `MEM_APP`, `MEM_TEAM`, `MEM_ROLE`.

## 8. Troubleshooting

- **Agent doesn't use memory**: run `mem status` to check the tool is connected. In Claude Code, `/mcp` should list `agent-memory`. A project `.mcp.json` must be approved once when you open the folder.
- **Changed something in `templates/` but nothing happened**: run `npm install` first (it updates the installed copy), then `mem setup`.
- **`mem: command not found`**: run `npm install` in the repo and check that npm's global bin folder (`npm prefix -g`/bin) is on your PATH.
- **Cleanup never runs**: `mem status` shows the schedule. Logs are in `~/.agent-memory/.logs/`. The job uses the AI command path saved in `llm.command` (found by `mem setup`). "not logged in" means run `claude login` or `agent login` once.
- **Sync stopped**: the same note was edited on two computers. Fix it with git in `~/.agent-memory`, then run `mem sync`.

## 9. Develop

```bash
npm run build     # TypeScript -> dist/
npm test          # end-to-end tests in temporary folders (no real config touched)
```

```
src/core/       config, notes, scope, policy, usage log, search index, memory actions, router
src/recipes/    recipe store (save / find / get / results); running is done by your workflow
src/knowledge/  vector DB provider slot (elasticsearch built in)
src/board.ts    team board          src/dreamer.ts   cleanup
src/setup/      install/uninstall, scheduler, git sync, status
src/mcp.ts      MCP server          src/cli.ts       the `mem` command
templates/      default config, policy, the memory block for CLAUDE.md / Cursor rules
src/llm.ts      the AI call used by the weekly cleanup (claude or cursor)
```
