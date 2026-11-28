# agent-memory

Long-term memory for your AI tools. Tell it something once, and Claude Code, Cursor, your CLI workflows and your multi-agent skills all remember it.

- **One memory, every tool**: plain Markdown notes in one folder (`~/.agent-memory`), reachable through an MCP server and a `mem` command.
- **Cheap**: searching happens locally (SQLite) and costs no tokens; the AI only reads the few notes it needs.
- **Learns**: notes that help rank higher, wrong ones sink, unused ones fade.
- **Cleans itself**: a weekly "dreamer" merges duplicates, fixes contradictions and drops stale notes. You approve the changes, and every cleanup can be undone.
- **Saves LLM calls**: working scripts for repeated browser/automation tasks are stored as "recipes". Your workflow replays them instead of asking the AI again. This tool stores them; your workflow runs them.
- **Team runs**: multi-agent skills get a place for each run's working files, inside the project's memory.
- **Portable**: copy the folder or sync it with a private git repo, and your memory moves with you.

---

## 1. Install

Requirements: macOS or Linux, Node.js 20+, git. For the weekly cleanup, one AI command-line tool, logged in: the Claude Code CLI (`claude`) or the Cursor CLI (`cursor-agent`, log in once with `agent login`). Pick it with `llm.provider` in `templates/memory.config.yaml`.

```bash
git clone git@github.com:AI-Automation-SRE-DevSecOps/agent-memory.git
cd agent-memory
cp templates/memory.config.example.yaml templates/memory.config.yaml   # your config: edit it, it is never pushed
npm install
```

`templates/memory.config.yaml` is **your** config and the only one mem reads. It is in `.gitignore`, so your values (for example your private backup repo) never reach git. `templates/memory.config.example.yaml` is only the example in git; copy it once, then change what you need. Without your config, mem stops and tells you to create it.

That's it, and `mem` now works from any folder. `npm install` builds the tool and installs a **copy** of it globally (in npm's global folder, e.g. `/opt/homebrew/lib/node_modules/agent-memory`). So `mem`, Claude Code, Cursor and the scheduled job keep working even if you move or delete this repo folder.

- Remove the command: `npm uninstall -g agent-memory` (run `mem uninstall` first to disconnect your tools).
- If npm can't write to its global folder (permissions), fix that ([npm guide](https://docs.npmjs.com/resolving-eacces-permissions-errors-when-installing-packages-globally)), or use `AGENT_MEMORY_NO_GLOBAL=1 npm install` followed by `npm link`. With `npm link`, the repo must stay in place.

## 2. Set up (one command)

```bash
mem setup
```

It asks nothing. What it installs comes from your `templates/memory.config.yaml` (made from [the example](templates/memory.config.example.yaml)): `setup:` (which tools, all projects or one folder, MCP, scheduling) and `sync:` (backup repo). Change those first if the defaults don't fit you, then run `mem setup`.

```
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
| Claude Code | adds a memory block to `~/.claude/CLAUDE.md`, registers the MCP server for your user, adds memory hooks to `~/.claude/settings.json` | adds the block to `./CLAUDE.md`, writes `./.mcp.json`, adds memory hooks to `./.claude/settings.json` |
| Cursor | registers the MCP server in `~/.cursor/mcp.json` (rules: paste `mem instructions` into Cursor's User Rules) | writes `./.cursor/rules/agent-memory.mdc` and `./.cursor/mcp.json` |

Your existing files are never overwritten. The tool adds one marked block (`<!-- agent-memory:start --> ... <!-- agent-memory:end -->`), and `mem uninstall` removes exactly that block. If a project has both `CLAUDE.md` and `AGENTS.md`, setup adds `@AGENTS.md` to `CLAUDE.md`, because otherwise Claude Code ignores `AGENTS.md`.

**Memory hooks (Claude Code only).** Rules in `CLAUDE.md` are suggestions, and an AI busy with a long skill or task often skips them. So setup also adds hooks, which Claude Code runs itself:

| When | What happens |
|---|---|
| A session or a sub-agent starts | The memory index for the current folder is added to its context, so it always sees what is known, with the global-or-project rule. In a folder that is not in a git repo and has no project file, the session is told to ask you which project memory to use first |
| A folder has no project memory yet (no git, no project file, not chosen) | Enforced, not only asked: the question is added next to each of your messages, every memory call is refused until you answer, and choosing the project is refused unless it comes from your answer (to the AI's question, or you named it yourself). The AI can't pick one for you |
| You send a message in an open session | Only changes that matter to what the session was shown: notes in its overview that were edited, deleted or reported wrong, and new notes that score high enough to be in it. Other changes are left out (a search always reads the current notes). Usually nothing is added, 0 tokens; it can never be more than the overview itself |
| A session is about to finish real work (edits, commands or sub-agents) without having saved anything | It is asked once: "save any lasting rule, fact, lesson or decision now, or finish if there is nothing" |
| A team run is closed (its `report.md` written in memory's team-run folder) | The lead is asked once to save what isn't saved yet: the rules you gave and the team's decisions as project notes, lessons about libraries and tools as global notes |

The save check runs at most once per session. It is skipped while a team run the session works on has no `report.md` yet (it is paused at a checkpoint or still going; the check comes at its end), and when the AI is only pausing to ask you something (its last message ends with a question, or asks you to approve, confirm or choose), and for sub-agents, because the lead saves the team's lessons when the work ends (set `save_check_subagents: true` to check them too). The hooks never break a session if something goes wrong. Your own hooks in the same file are kept, and `mem uninstall` removes only ours. Turn them off in `templates/memory.config.yaml` (`hooks:`), then run `mem setup` again.

Flags override the config for one run:

```bash
mem setup --tools claude --scope project                     # only Claude Code, only the current folder
mem setup --no-mcp                                           # company blocks MCP
mem setup --sync git@github.com:you/my-memory.git --sync-mode auto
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
- **Recipes belong to the workflow's project** (`projects/<project>/recipes/`; see "How the project is found" below). With no project, a recipe save is refused, never put in global by accident.
- **Secrets** are stored as env variable **names** only. A script containing a secret value is refused.
- **Goals that pay, delete or submit** are marked `side_effects`. Agents are told never to retry or repair them without asking.
- **A workflow step without an AI agent** can use the same commands from its own code: `mem recipe find` → run → `mem recipe result`.

### A skill that spawns sub-agents (BA, Dev, QC, SRE, ...)
The skill needs **nothing about memory** in it. Memory works on its own:
- **Reading:** every session and sub-agent gets the memory overview at start (hooks), and the rules in `CLAUDE.md` / Cursor rules.
- **Saving:** each agent saves what lasts as it learns it, choosing global or project per note. When the work is done, the stop hook asks once for anything not saved yet.
- **A run's working files** (if the skill keeps any: brief, board, reports): memory's instructions say they go in the folder from `mem team path --run <id>`, inside **this project's** memory, so a Python app's team never sees a Node app's runs. A skill can follow that with one generic line: *"if the session's instructions describe a long-term memory with a place for team runs, keep the run's files there; otherwise in a local folder."* When the run's `report.md` is written there, the stop hook asks the lead once to save the run's lasting lessons and decisions.

```
projects/<project>/teams/<run-id>/       ← the run's files; what goes in it is the skill's business
mem team path --run story-login-20261127  # the folder (created if missing)
mem team runs                             # this project's runs: done (has report.md) or in progress
```

Run folders are short-term: never searched as notes, not backed up except `report.md`, and emptied after `teams.keep_days` (30) without changes. The run folder is outside your project, so allow it once in `~/.claude/settings.json` to avoid a permission prompt per file: `"permissions": { "additionalDirectories": ["~/.agent-memory"] }`.

Sub-agents defined with their own `tools:` list must include the memory tools (`mcp__agent-memory__*`) or Bash.

### Global or project, and other projects
Only two drawers: `global` (true in any repo) and `project` (the project you work in).
- **Every save picks one; there is no default.** The AI decides from what the note says: *"Python's BaseHTTPRequestHandler turns // into / in self.path"* → global; *"this app reads its port from PORT, default 8000"* → project. A save without a scope is refused with that rule. Every session and sub-agent gets the rule at start.
- **Teach once, use everywhere:** the general part goes to global, the project's names and values to the project. `mem save --scope global` **refuses** text that names this project's things (names from its config files, namespaces, folder paths, IPs other than local ones like `127.0.0.1`) and says how to split it; `--force` saves it anyway.
- **Another project as a reference:** `mem projects` lists them; `mem recall "canary" --scope projects/<id>` looks at one.
- **Nothing found here:** `mem recall` then shows matches from other projects, labeled, so the agent uses the idea and not their names.
- **How the project is found** (nothing to set up), first match wins:
  1. `MEM_PROJECT`, if set
  2. your answer for this folder or a folder above it (`mem project use <name>`), if that folder is inside the repo found in 3, or there is no repo
  3. the git remote of the repo you're in (`git remote -v`, origin first), **from any sub-folder**: `github.com/you/payments` → `projects/you-payments`. Nested repos: the nearest one wins (`vibingo/fe` with its own remote is its own project)
  4. a git repo without a remote: the repo folder's name
  5. the nearest folder with a manifest file: `package.json`, `pyproject.toml`, `requirements.txt`, `go.mod`, `Cargo.toml`, `pom.xml`, `build.gradle`, `*.csproj`, `Gemfile`, `composer.json`, `pubspec.yaml`, `*.tf`, `Chart.yaml`, `Dockerfile`, `Makefile`, … Named by `package.json` / `pyproject.toml` / `Cargo.toml` / `go.mod`, else the folder name
  6. none of these: the AI must ask you once, before other work (in Claude Code a hook refuses memory calls until you answer, and refuses a choice you didn't make): a new project memory for this folder, an existing one, or global only. The answer is kept for that folder and its sub-folders (`folders.json`, on this computer only; an answer for your home folder or a home-level folder such as `~/workspace` covers only that folder). `mem project` shows what a folder uses and why
  - Inside a repo, git comes before manifest files: a sub-folder with its own `package.json` is still the repo's project, unless you choose otherwise for it with `mem project use`. Your home folder is never a git project, even if it is a repo.
  - The question and the memory block are about the folder a session **started** in: a session started in a repo that later works in a sub-folder (e.g. `design/`) is never asked, and its project notes go to the repo's project
- **Weekly cleanup** also proposes moving general project notes to global, and blocks global notes that name a project.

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
3. `mem setup` again with the same options as before (for example `mem setup --tools cursor --scope project --no-mcp`), or the same values in `setup:`

| Edit in this repo | `mem setup` copies it to | |
|---|---|---|
| `templates/memory.config.yaml` (yours, not in git) | `~/.agent-memory/memory.config.yaml` | settings |
| `templates/policy.md` | `~/.agent-memory/policy.md` | what to save / not save / sensitive |
| `templates/instructions.md` (`instructions-cli.md` with `--no-mcp`) | the memory block in `CLAUDE.md` and `.cursor/rules/agent-memory.mdc` | how the AI uses memory |

- **Don't edit the copies.** Each setup overwrites them, and the copies are marked "Managed by `mem setup`".
- **Your data is never touched by setup:** notes, recipes, team runs, scores and history stay as they are.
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
  global/                         ← true in every project (about you, general how-to)
  projects/<project>/             ← per project (git remote, or the project's own files)
     <note>.md
     recipes/<task>/recipe.yaml + v1.mjs, v2.mjs ...
     teams/<run>/                 ← team runs: a run's working files (short-term, not notes)
  stats/events.jsonl              ← usage log: helped / wrong / used (append-only)
  stats/summary.json              ← old usage folded into one line per note
  folders.json                    ← your answers for folders without git or a project file (not synced)
  .index/  .dreams/  runs/        ← cache, cleanup proposals, run outputs (not synced)
```

- **Notes** are small Markdown files with a header (`name`, `type`, `summary`, `tags`...). You can open and edit them; changes are picked up automatically.
- **Search** uses a local SQLite full-text index (`.index/`, a cache: delete it and it is rebuilt). Agents get an overview (`mem index`, about 500 tokens), then the top 5 summaries (`mem recall`, about 300 tokens), and open full notes only when needed.
- **It stays fast with millions of notes** (about 0.1 s per command measured with 200,000 notes; only the very first build reads every file):
  - a command only checks and reads the drawers it needs (global + this project), never all of memory;
  - notes mem writes itself update just their own row; a folder whose time didn't change is skipped;
  - notes added or deleted by hand are seen at once; edited by hand, at once in drawers up to 5,000 notes, and by the weekly job or `mem reindex` in bigger ones;
  - usage counts are read from where the log was last read, and each note's score is stored, so ranking reads a few hundred rows, not all.
- **Ranking** = text match × note score × freshness. Note score starts at the note's confidence and moves with every "helped" or "wrong" report. Freshness halves every 30 days without use, but never reaches zero.
- **Wrong notes get fixed, not repeated:** agents are told to report a note that turned out wrong (`fail`) and save the corrected version under the same name, and to save commands only as they actually ran (e.g. `python3 -m unittest`, not `python -m …` from habit). The stop hook repeats this at the end of the work.
- **Lessons are applied when planning:** the start text tells the session to go through the notes it was shown and apply the ones that fit its plan (sub-agents: their step).
- **Saving** needs a scope (global or project), and refuses duplicates ("a similar note exists, update it instead"), missing required fields and secrets.
- **Memory is the source of truth.** New notes are saved only during work, by the agent (`memory_save` / `mem save`; the stop hook asks once if it forgot, and once when a team run is closed). Nothing reads your chat history.
- **Dreamer** (weekly) works only on what is in memory: folds old usage lines into the summary, groups look-alike notes, flags problems, and makes one AI call to propose merge/update/delete (an update can also move a note between global and its project). It never creates notes. The call is isolated and read-only: `claude -p` with no tools, no MCP and no CLAUDE.md, or `cursor-agent -p --mode ask` in an empty temporary folder. Code then checks the proposal:
  - no secrets
  - required fields present
  - no new content: a merge or update may only rework what the notes already say
  - global notes don't name one project's things
  - no mass deletion

  Nothing changes until you apply. Applying moves the scores of merged notes to the new note, rewrites `[[links]]`, and commits to git.
- **Recipes** live in the usage log too, so `mem status` shows which ones work and which are failing.

## 7. Command reference

```
mem setup [--tools claude,cursor] [--scope user|project] [--no-mcp] [--sync <url>] [--from <url>]     (defaults: setup: and sync: in templates/memory.config.yaml)
mem status | uninstall | sync | dream [show|apply|discard] | policy | instructions [--cli]
mem index                                   overview for this folder
mem recall "<query>" [--scope s] [--type t] [--k n] [--json]
mem open <id>
mem save --scope global|project --summary ".." [--body ..] [--type ..] [--name ..] [--tags a,b] [--field k=v] [--force]
                                            (also: mem save global|project "summary" ["details"])
mem projects                                the projects memory knows (use --scope projects/<id> to look at one)
mem project [use <name>|--none]             which project memory this folder uses / choose it for a folder without git or a project file
mem feedback <id> success|fail
mem forget <id>
mem ask "<question>" [--mode auto|memory|knowledge|both]
mem recipe find --goal ".." [--url ..]       saved script for this task? (path, inputs, env secrets, success check)
mem recipe get <id>                         details of one recipe
mem recipe save --goal ".." --script <file> [--runtime playwright|bash|python] [--url ..] [--check ".."] [--input k=v] [--secret k=ENV] [--side-effects]
mem recipe result <id> success|fail [--note ".."]   report how running it went
mem recipe list
mem team path --run <id> | runs              a team run's folder (created if missing) / this project's runs
mem reindex | compact | mcp | cron dream|sync      (maintenance; normally automatic)
```

`--check` is free text telling the runner how to verify success (e.g. "report.csv exists with a month,total header"). Every command takes `--dir <folder>` to act for that folder's project. Environment: `MEM_HOME` (memory folder), `MEM_PROJECT` (override the project id, e.g. two apps in one repo).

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
src/board.ts    team run folders         src/dreamer.ts   cleanup
src/setup/      install/uninstall, scheduler, git sync, status
src/mcp.ts      MCP server          src/cli.ts       the `mem` command
templates/      default config, policy, the memory block for CLAUDE.md / Cursor rules
src/llm.ts      the AI call used by the weekly cleanup (claude or cursor)
```
