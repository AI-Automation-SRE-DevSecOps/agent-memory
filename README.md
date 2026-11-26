# agent-memory

Long-term memory for your AI tools. Tell it something once, and Claude Code, Cursor, your CLI workflows and your multi-agent skills all remember it.

- **One memory, every tool**: plain Markdown notes in one folder (`~/.agent-memory`), reachable through an MCP server and a `mem` command.
- **Cheap**: searching happens locally (SQLite) and costs no tokens; the AI only reads the few notes it needs.
- **Learns**: notes that help rank higher, wrong ones sink, unused ones fade.
- **Cleans itself**: a weekly "dreamer" merges duplicates, fixes contradictions and drops stale notes. You approve the changes, and every cleanup can be undone.
- **Saves LLM calls**: repeated browser/automation tasks are saved as scripts ("recipes") and replayed without the LLM.
- **Team board**: sub-agents (BA, Dev, QC, ...) share decisions and questions while they work.
- **Portable**: copy the folder or sync it with a private git repo, and your memory moves with you.

---

## 1. Install

Requirements: macOS or Linux, Node.js 20+, git. Claude Code CLI (`claude`) for the cleanup job and for `mem run-task`.

```bash
git clone git@github.com:AI-Automation-SRE-DevSecOps/agent-memory.git
cd agent-memory
npm install
npm link                          # puts the `mem` command on your PATH
npx playwright install chromium   # only if you will use browser recipes
```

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

### A workflow node that calls `claude -p`
Works out of the box when setup was done with `--scope user`, or with `--scope project` in the folder the node runs in. `claude -p` reads `CLAUDE.md`, so the agent checks memory and saved recipes by itself. Two things to know:
- don't run it with `--bare` or `--safe-mode`, because those skip `CLAUDE.md`
- optional: set `MEM_APP=<workflow-name>` in the node's environment so its notes and recipes go to their own drawer (`apps/<name>`)

### A workflow node that is not an AI agent
Replace its browser step with one command:

```bash
mem run-task --goal "export the monthly report" --url https://x.example.com \
  --input month=2026-11 --secret password=SITE_X_PASSWORD \
  --check "file_exists:report.csv:month,total"
```

- **First run:** one LLM call writes a Playwright script, which is checked and saved.
- **Later runs:** the script is replayed with **no LLM call**.
- **After the site changes:** one small LLM call repairs the script and saves it as version 2 (version 1 is kept).
- Output is JSON: `ok`, `path` (`replay` / `repaired` / `authored` / `needs-human`), `artifacts`, `llm_calls`, `recipe_version`.
- Secrets are passed as env variable **names**, never stored in scripts or prompts.
- Tasks with side effects (pay, delete, submit...) are never repaired automatically; they return `needs-human`.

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

Two files in `~/.agent-memory/`, both created by setup with working defaults:

**`memory.config.yaml`**: everything adjustable, with comments. The parts people change most:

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
```

After changing `dreamer.schedule` or `sync`, run `mem setup` again to update the scheduler.

**`policy.md`**: plain-English rules for what to save, what not to save and what is sensitive. Agents see this text in the save tool, and `mem policy` prints it. Edit it freely. The sensitive part is also **enforced by code**: secret-looking text (API keys, tokens, passwords, private keys, credentials in URLs, plus your `block_patterns`) is refused no matter what the agent does.

---

## 6. How it works

```
~/.agent-memory/                  ← the memory (copy it anywhere)
  memory.config.yaml  policy.md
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
- **Dreamer** (weekly): folds old usage lines into the summary, groups look-alike notes, and makes one LLM call (`claude -p`, isolated: no tools, no MCP, no CLAUDE.md) to propose merge/update/delete/create. Code then checks the proposal:
  - no secrets
  - required fields present
  - new facts must quote something you actually typed
  - no mass deletion

  Nothing changes until you apply. Applying moves the scores of merged notes to the new note, rewrites `[[links]]`, and commits to git. It reads only the text you typed in recent Claude Code chats, never tool output, which is where injected instructions come from.
- **Recipes** live in the usage log too, so `mem status` shows which ones work and which are failing.

## 7. Command reference

```
mem setup | status | uninstall | sync | dream [show|apply|discard] | policy | instructions
mem index                                   overview for this folder
mem recall "<query>" [--scope s] [--type t] [--k n] [--json]
mem open <id>
mem save --summary ".." [--body ..] [--type ..] [--scope global|project|app|team] [--name ..] [--tags a,b] [--field k=v] [--force]
mem feedback <id> success|fail
mem forget <id>
mem ask "<question>" [--mode auto|memory|knowledge|both]
mem recipe find --goal ".." [--url ..]
mem recipe run <id> [--url ..] [--input k=v]
mem recipe save --goal ".." --script <file> [--runtime playwright|bash|python] [--url ..] [--check ..] [--input k=v] [--secret k=ENV] [--side-effects]
mem recipe list
mem run-task --goal ".." --url .. [--input k=v] [--secret k=ENV] [--check ..] [--runtime ..]
mem board post|reply|read|close|thread|promote|archive --run <id> [--role r] [--kind k] [--to r] [--title ..] [--body ..] [--for r] [--status open] [--since <id>]
mem reindex | compact | mcp | cron dream|sync      (maintenance; normally automatic)
```

Checks: `file_exists:<file>[:<text>]`, `stdout:<text>`, `exit_zero`. Environment: `MEM_HOME` (memory folder), `MEM_PROJECT`, `MEM_APP`, `MEM_TEAM`, `MEM_ROLE`.

## 8. Troubleshooting

- **Agent doesn't use memory**: run `mem status` to check the tool is connected. In Claude Code, `/mcp` should list `agent-memory`. A project `.mcp.json` must be approved once when you open the folder.
- **Moved this repo folder**: run `mem setup` again, because configs point to the folder's absolute path.
- **Cleanup never runs**: `mem status` shows the schedule. Logs are in `~/.agent-memory/.logs/`. The job uses the `claude` path saved in `llm.command`.
- **Sync stopped**: the same note was edited on two computers. Fix it with git in `~/.agent-memory`, then run `mem sync`.
- **Browser recipe says Chromium is missing**: run `npx playwright install chromium`.

## 9. Develop

```bash
npm run build     # TypeScript -> dist/
npm test          # end-to-end tests in temporary folders (no real config touched)
```

```
src/core/       config, notes, scope, policy, usage log, search index, memory actions, router
src/recipes/    recipe registry, runner, run-task
src/knowledge/  vector DB provider slot (elasticsearch built in)
src/board.ts    team board          src/dreamer.ts   cleanup
src/setup/      install/uninstall, scheduler, git sync, status
src/mcp.ts      MCP server          src/cli.ts       the `mem` command
templates/      default config, policy, the memory block for CLAUDE.md / Cursor rules
runtimes/       playwright runner for recipes
```
