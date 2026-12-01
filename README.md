# agent-memory

Long-term memory for your AI tools. Tell it something once, and Claude Code, Cursor, your CLI workflows and your multi-agent skills all remember it.

- **One memory, every tool**: plain Markdown notes in one folder (`~/.agent-memory`), reachable through an MCP server and a `mem` command.
- **Cheap**: searching happens locally (SQLite) and costs no tokens; the AI only reads the few notes it needs.
- **Learns**: notes that help rank higher, wrong ones sink, unused ones fade.
- **Cleans itself**: a weekly "dreamer" merges duplicates, fixes contradictions and drops stale notes. You approve the changes, and every cleanup can be undone.
- **Knows the code**: an optional code graph gives every session the project's architecture, and answers "what calls X", "what breaks if I change X", "how does the app reach this API".
- **Saves LLM calls**: working scripts for repeated browser/automation tasks are stored as "recipes", replayed instead of asking the AI again.
- **Team runs**: multi-agent skills get a place for each run's working files, inside the project's memory.
- **Portable**: copy the folder or sync it with a private git repo, and your memory moves with you.

**Contents**

1. [Setup](#1-setup)
2. [Using it: every feature](#2-using-it-every-feature)
3. [How memory is stored and fetched (with the formulas)](#3-how-memory-is-stored-and-fetched)
4. [How the code graph works](#4-how-the-code-graph-works)
5. [Upcoming: a vector table](#5-upcoming-a-vector-table)
6. [Command reference](#6-command-reference) · [Troubleshooting](#7-troubleshooting) · [Develop](#8-develop)

---

## 1. Setup

### 1.1 Install

Requirements: macOS or Linux, Node.js 20+, git. For the weekly cleanup, one AI command-line tool, logged in: the Claude Code CLI (`claude`) or the Cursor CLI (`cursor-agent`, log in once with `agent login`). Nothing else: the code graph's parsers ship inside the package (no Python, no extra tools).

```bash
git clone git@github.com:AI-Automation-SRE-DevSecOps/agent-memory.git
cd agent-memory
cp templates/memory.config.example.yaml templates/memory.config.yaml   # your config: edit it, it is never pushed
npm install
```

- `templates/memory.config.yaml` is **your** config and the only one mem reads. It is in `.gitignore`, so your values (for example your private backup repo) never reach git. Without it, mem stops and tells you to create it.
- `npm install` builds the tool and installs a **copy** of it globally (e.g. `/opt/homebrew/lib/node_modules/agent-memory`). `mem`, Claude Code, Cursor and the scheduled job keep working even if you move or delete this repo folder.
- Remove it: `mem uninstall` (disconnects your tools), then `npm uninstall -g agent-memory`.
- If npm can't write to its global folder, fix that ([npm guide](https://docs.npmjs.com/resolving-eacces-permissions-errors-when-installing-packages-globally)), or use `AGENT_MEMORY_NO_GLOBAL=1 npm install` followed by `npm link` (then the repo must stay in place).

### 1.2 Connect your tools (one command)

```bash
mem setup
```

It asks nothing. What it installs comes from `setup:` and `sync:` in your config; change those first if the defaults don't fit.

```
✔ memory folder ready (/Users/you/.agent-memory)
✔ Claude Code connected (all projects)
✔ Cursor connected (all projects)
  note: Cursor keeps user-wide rules in its settings: paste the output of `mem instructions` into Cursor Settings > Rules > User Rules
✔ cleanup scheduled (0 3 * * 0)
Done. Your AI tools now have memory. Check anytime with: mem status
```

| Tool | "all projects" (`scope: user`) | "only this folder" (`scope: project`) |
|---|---|---|
| Claude Code | a memory block in `~/.claude/CLAUDE.md`, the MCP server for your user, memory hooks in `~/.claude/settings.json` | the block in `./CLAUDE.md`, `./.mcp.json`, hooks in `./.claude/settings.json` |
| Cursor | the MCP server in `~/.cursor/mcp.json` (rules: paste `mem instructions` into Cursor's User Rules) | `./.cursor/rules/agent-memory.mdc` and `./.cursor/mcp.json` |

Your files are never overwritten: setup adds one marked block (`<!-- agent-memory:start --> ... <!-- agent-memory:end -->`) and `mem uninstall` removes exactly that block. If a project has both `CLAUDE.md` and `AGENTS.md`, setup adds `@AGENTS.md` to `CLAUDE.md` (otherwise Claude Code ignores `AGENTS.md`).

Flags override the config for one run:

```bash
mem setup --tools claude --scope project                     # only Claude Code, only the current folder
mem setup --no-mcp                                           # company blocks MCP
mem setup --sync git@github.com:you/my-memory.git --sync-mode auto
```

**If your company blocks MCP.** The memory works without it: the AI runs the `mem` command in its terminal instead. Same memory, same features.

```bash
mem setup --tools cursor --scope project --no-mcp     # this folder: writes .cursor/rules/agent-memory.mdc, no mcp.json
mem setup --tools cursor --scope user --no-mcp        # all projects, then paste: mem instructions --cli
```

- The agent must be allowed to run terminal commands. Add `mem` to Cursor's auto-run allowlist, or allow `Bash(mem:*)` in `~/.claude/settings.json`, to skip a prompt per command.
- To keep the rule file out of git for teammates: add `.cursor/rules/agent-memory.mdc` to `.git/info/exclude`.
- Check it works: ask *"what do you remember about this project?"*. It should run `mem index`.
- Switching back: run `mem setup` without `--no-mcp`.

**On another computer.** Install as in 1.1, then:

```bash
mem setup --from git@github.com:you/my-memory.git
```

This downloads your memory, connects your tools and rebuilds the search index. Projects are recognised by their git remote, so the same repo in another folder gets the same memory. Use a **private** repo; secrets are blocked from being saved, so they never reach it.

### 1.3 Turn on the code graph (optional)

```yaml
codegraph:
  enabled: true                  # in templates/memory.config.yaml
```

Then `npm install` and `mem setup` (see 1.4). The next session in a project builds its graph in the background. Details: [section 4](#4-how-the-code-graph-works).

### 1.4 Settings

**This repo is the source of truth.** To change anything:

1. edit the file in `templates/`
2. `npm install`: updates the installed copy
3. `mem setup` again with the same options as before

| Edit in this repo | `mem setup` copies it to | What it controls |
|---|---|---|
| `templates/memory.config.yaml` (yours, not in git) | `~/.agent-memory/memory.config.yaml` | everything adjustable, with comments |
| `templates/policy.md` | `~/.agent-memory/policy.md` | what to save / not save / what is sensitive |
| `templates/instructions.md` (`instructions-cli.md` with `--no-mcp`) | the memory block in `CLAUDE.md` and `.cursor/rules/agent-memory.mdc` | how the AI uses memory |

Don't edit the copies (each setup overwrites them). Your data (notes, recipes, team runs, scores, history) is never touched by setup. Start a new chat after setup so the AI picks up new rules.

The parts of the config people change most:

```yaml
types:                         # kinds of notes and their required fields; add your own
  fact:     { required: [summary] }
  lesson:   { required: [summary], optional: [avoid] }
  decision: { required: [summary, reason] }
  api-endpoint: { required: [summary, url, method] }    # example of your own type

retrieval: { l0_budget_tokens: 500, l1_budget_tokens: 300, top_k: 5 }    # how much the AI reads per lookup
scoring:   { start_confidence: 0.6, recency_half_life_days: 30, recency_floor: 0.3 }   # see section 3
stats:     { keep_raw_days: 90, old_count_half_life_days: 365 }
dedupe:    { similarity: 0.5 }  # a new note this close to an existing one is refused as a duplicate

hooks:
  context_on_start: true        # memory index into every new session and sub-agent
  updates_on_prompt: true       # changes that matter to the open session, on each message
  save_check_on_stop: true      # ask once to save before finishing real work

dreamer:
  schedule: "0 3 * * 0"        # cron: every Sunday 03:00
  auto_apply: false            # true = apply cleanups without asking
  max_delete_percent: 20       # refuse a cleanup that deletes more than this

policy:
  block_patterns: ["\\bINV-[0-9]{6}\\b"]   # extra things that must never be stored

llm:
  provider: claude             # AI for the weekly cleanup: claude or cursor

sync: { mode: off, remote: "" } # off | manual | auto, with your private git repo
```

`templates/policy.md` holds plain-English rules for what to save. Agents see it in the save tool and `mem policy` prints it. The sensitive part is also **enforced by code**: secret-looking text (API keys, tokens, passwords, private keys, credentials in URLs, your `block_patterns`) is refused whatever the agent does.

---

## 2. Using it: every feature

There is nothing to do day to day. Chat with Claude or Cursor and run your workflows as usual: the memory block tells the AI to check memory before a task, save lasting facts after, and report which notes helped. You can also say *"remember that I prefer bun"*, *"forget the note about Node 20"*, *"what do you remember about this project?"*

### 2.1 Notes: save, search, open, feedback, forget

| Command (MCP tool) | What it does |
|---|---|
| `mem index` (`memory_index`) | the overview for this folder: the best notes of global + this project, about 500 tokens |
| `mem recall "<query>"` (`memory_recall`) | search: the top 5 summaries with scores, about 300 tokens |
| `mem open <id>` (`memory_open`) | one full note |
| `mem save --scope global\|project --summary ".." [--body ..] [--type fact\|lesson\|decision] [--reason ..] [--code <name>]` (`memory_save`) | save or update (same name = update) |
| `mem feedback <id> success\|fail` (`memory_feedback`) | the note helped / was wrong: moves its score |
| `mem forget <id>` (`memory_forget`) | delete a note |
| `mem ask "<question>"` (`memory_ask`) | memory first, then your document index if one is configured |

**Global or project.** There are two drawers: `global` (true in any repo) and `project` (the project you work in).

- **Every save picks one; there is no default.** *"Python's BaseHTTPRequestHandler turns // into / in self.path"* → global; *"this app reads its port from PORT, default 8000"* → project.
- **Teach once, use everywhere:** the general part goes to global, the project's names and values to the project. A global save that names this project's things (names from its config files, namespaces, folder paths, non-local IPs) is **refused** with how to split it; `--force` saves it anyway.
- **Another project as a reference:** `mem projects` lists them; `mem recall "canary" --scope projects/<id>` looks at one. When nothing matches here, `mem recall` shows other projects' matches, labeled, so the agent uses the idea and not their names.
- **Saving is checked:** a scope is required; required fields per type; no secrets; no near-duplicates ("a similar note exists, update it instead").

**How the project is found** (nothing to set up), first match wins:

1. `MEM_PROJECT`, if set
2. your answer for this folder or one above it (`mem project use <name>`), if that folder is inside the repo found in 3, or there is no repo
3. the git remote of the repo you're in, **from any sub-folder**: `github.com/you/payments` → `projects/you-payments`. Nested repos: the nearest wins
4. a git repo without a remote: the repo folder's name
5. the nearest folder with a manifest file (`package.json`, `pyproject.toml`, `go.mod`, `Cargo.toml`, `pom.xml`, `*.csproj`, `pubspec.yaml`, `*.tf`, `Chart.yaml`, `Dockerfile`, `Makefile`, …)
6. none of these: the AI must ask you once, before other work: a new project memory, an existing one, or global only. The answer is kept for that folder and its sub-folders (`folders.json`, this computer only). `mem project` shows what a folder uses and why.

Inside a repo, git comes before manifest files. Your home folder is never a project. The question and the memory block are about the folder a session **started** in.

### 2.2 Hooks: what happens on its own (Claude Code)

Rules in `CLAUDE.md` are suggestions, and an AI busy with a long task often skips them, so setup also adds hooks that Claude Code runs itself:

| When | What happens |
|---|---|
| A session or sub-agent starts | the memory overview for the folder is added to its context, with the global-or-project rule; with the code graph on, the project's architecture summary too |
| A folder has no project memory (no git, no project file, not chosen) | enforced: the question comes with each message, memory calls are refused until you answer, and the AI can't pick for you |
| A folder holds several projects and is not a git repo | asked once: one product (`system`), separate projects (`workspace`) or some related groups (`mixed`); see 4.6 |
| You send a message | only changes that matter to what the session was shown: notes in its overview that were edited, deleted or reported wrong, new notes that score high enough to be in it. With the code graph: where the code your message names lives, and notes about it. Usually nothing, 0 tokens |
| A session is about to finish real work without saving | asked once: "save any lasting rule, fact, lesson or decision now, or finish if there is nothing" |
| A team run is closed (`report.md` written) | the lead is asked once to save the run's rules, decisions and lessons |

The save check is skipped when the AI is only pausing to ask you something, while a team run has no `report.md` yet, and for sub-agents (`save_check_subagents: true` to include them). The hooks never break a session. Turn them off under `hooks:`.

### 2.3 Weekly cleanup (dreamer)

| Command | What it does |
|---|---|
| `mem dream` | run the cleanup now and show the proposal |
| `mem dream apply` | apply it (undo: `git -C ~/.agent-memory revert HEAD`) |
| `mem dream discard` | drop it |

It folds old usage lines, groups look-alike notes, flags problems, and makes one isolated, read-only AI call (`claude -p` with no tools/MCP/CLAUDE.md, or `cursor-agent -p --mode ask` in an empty folder) to propose merges, updates (including moving a note between global and its project) and deletions. It never creates notes. Code then checks the proposal: no secrets, required fields present, no new content, global notes don't name a project, no mass deletion. Nothing changes until you apply; applying moves scores of merged notes to the new note, rewrites `[[links]]` and commits to git.

### 2.4 Recipes: replay instead of asking the AI again

This tool only **stores** scripts; your workflow runs them.

```
agent gets a browser task
  -> mem recipe find --goal ".." --url ..     (recipe_find)
     found:      run the saved script (path, inputs, env secrets, success check are returned)
                 -> mem recipe result <id> success|fail
     not found / failed: do the task, write a script, run it until it works
                 -> mem recipe save --goal ".." --script <file> --url ..   (same name = new version)
```

- Recipes belong to the workflow's project (`projects/<project>/recipes/`); with no project, a save is refused.
- Secrets are stored as env variable **names** only; a script containing a secret value is refused.
- Goals that pay, delete or submit are marked `side_effects`: agents never retry or repair them without asking.
- `mem status` shows which recipes work and which are failing.

### 2.5 Team runs (skills that spawn sub-agents)

The skill needs **nothing about memory** in it: every agent gets the overview at start and saves what lasts. A run's working files (brief, board, reports) go in the project's memory:

```
mem team path --run story-login-20261127   # projects/<project>/teams/<run>/ (created if missing)
mem team runs                              # this project's runs: done (has report.md) or in progress
```

Run folders are short-term: never searched as notes, not backed up except `report.md`, removed after `teams.keep_days` (30) without changes. Allow the folder once to avoid permission prompts: `"permissions": { "additionalDirectories": ["~/.agent-memory"] }`. Sub-agents with their own `tools:` list must include `mcp__agent-memory__*` or Bash.

### 2.6 Code graph

Turn it on in 1.3. Then:

| `mem graph …` | Answers |
|---|---|
| `status` | fresh or stale, size, parts, last error |
| `overview` | the architecture in a few lines: modules (folders), how they depend on each other, the API between parts |
| `api` | endpoints between parts: method + route, the client code that calls it, the handler that serves it |
| `query "<question>"` | the part of the graph about these words |
| `path A B [--open]` | how A reaches B (e.g. the mobile app's `login()` → `POST /api/v1/auth/login` → `AuthHandler.Login` → `AuthService.Login`). A name with several matches is fine: the shortest way wins. `--open` draws the path on its own page |
| `affected X [--depth N]` | callers, importers and subclasses of X: what breaks if X changes |
| `explain X` | X, its links, and the notes about it |
| `hubs` · `cycles` | most depended on (risk to change) and busiest (bottleneck candidates) · import cycles between files |
| `pr [base] [--pr N]` | impact of this branch (vs base, uncommitted work included) or GitHub PR N: what changed, what depends on it across parts, endpoints, tests to run, risk |
| `notes` | notes linked to code, flagged when that code changed or is gone |
| `feedback <id> useful\|dead_end\|wrong [--note ..]` · `lessons` | how an answer went (ids are printed under each answer); ranks later answers, corrections become notes |
| `open [--print] [--system]` | the interactive view (offline): **Modules**, **Files**, **Code** levels |
| `build [--force] [--all]` · `detect` · `clear` | build now · links found in a folder of several projects · remove the graph |

`mem project kind system|workspace|mixed [--group be,fe]` records what a folder of several projects is. `--system` asks the joined graph of the system a project belongs to. A name can be `Class.method` or `file.py:name`; an ambiguous name lists candidates (exit 3), no match exits 4. MCP: `graph_status`, `graph_overview`, `graph_api`, `graph_query`, `graph_path`, `graph_affected`, `graph_explain`, `graph_pr_impact`, `graph_notes`, `graph_feedback`, `graph_build`.

### 2.7 Big documents (vector DB of your own)

```yaml
vector_db:
  - provider: elasticsearch
    url: https://localhost:9200
    index: product-docs
    user_env: ES_USER
    pass_env: ES_PASS
    inference_id: my-e5-endpoint   # optional: ES makes the embeddings (hybrid search); without it, text search only
```

Agents then use `mem ask` / `memory_ask`, which still checks memory first (routing rule in 3.5). You own the document index (chunking, loading). For a self-signed ECK certificate, set `NODE_EXTRA_CA_CERTS=/path/ca.crt`. Your own backend: `module: ./my.js` exporting `create(cfg)` that returns `{ name, search(query, k) }`.

### 2.8 Everyday maintenance

| Command | What it does |
|---|---|
| `mem status` | what is stored, connected, scheduled, the code graph, any warnings |
| `mem sync` | back up now (git commit, pull, push) |
| `mem reindex` · `mem compact` | rebuild the search index · fold old usage lines (both normally automatic) |
| `mem uninstall` | disconnect everything; your notes are kept |

---

## 3. How memory is stored and fetched

### 3.1 Where things live

```
~/.agent-memory/                  ← the memory (copy it anywhere)
  memory.config.yaml  policy.md   ← copies of this repo's templates/ (overwritten by mem setup)
  global/<note>.md                ← true in every project
  projects/<project>/
     <note>.md
     recipes/<task>/recipe.yaml + v1.mjs, v2.mjs ...
     teams/<run>/                 ← team runs (short-term, not notes)
     codegraph/                   ← the code graph (cache; only digest.md is backed up)
  stats/events.jsonl              ← usage log: success / fail / used / deleted / merged (append-only)
  stats/summary.json              ← old usage folded into one line per note
  folders.json  folder-kinds.json ← your answers for folders (this computer only)
  .index/  .dreams/  runs/        ← search index (cache), cleanup proposals, run outputs (not synced)
```

A **note** is a small Markdown file with a YAML header: `name`, `type`, `summary`, `tags`, `confidence`, `updated`, optional `expires`, your type's fields (`reason`, `avoid`, …), and, for notes about code, `code` and `code_at` (4.9). You can open and edit notes; changes are picked up automatically. **Memory is the source of truth**: notes come only from saves during work, never from reading your chat history.

### 3.2 The index

A local SQLite database (`.index/`, a cache: delete it and it is rebuilt):

- `fts`: a full-text table (FTS5, Porter stemming) over `name`, `summary`, `tags`, `body`, plus a hidden drawer token, so a search only touches the drawers it asks for.
- `notes`: one row per note, with its **usefulness** (`base`) and **last-fresh time** (`fresh`) stored, so ranking reads a few hundred rows, not all of memory.

It stays fast at scale (about 0.1 s per command with 200,000 notes):

- a command only checks the drawers it needs (global + this project);
- notes mem writes update just their own row; a folder whose time didn't change is skipped;
- hand-added or deleted notes are seen at once; hand edits at once in drawers up to 5,000 notes, otherwise by the weekly job or `mem reindex`;
- usage is read from where the log was last read.

### 3.3 Saving

1. Required fields for the type are present; no secret-looking text (policy + `block_patterns`).
2. The scope is resolved (2.1). A **global** note that names this project's things is refused unless `--force`.
3. **Duplicate check** (new names only): the 3 best matches for the summary are compared by word overlap,

   ```
   Jaccard(A, B) = |words(A) ∩ words(B)| / |words(A) ∪ words(B)|
   ```

   A match with `Jaccard ≥ dedupe.similarity` (0.5) refuses the save: "update it instead: save again with name X".
4. For a project note, code it names is linked (4.9).
5. The file is written (`confidence` = `scoring.start_confidence`, 0.6, for a new note; kept on update; `updated` = today) and its index row updated.

### 3.4 Fetching: three levels

| Level | Call | Size | Picks by |
|---|---|---|---|
| L0 overview | `mem index`, session start | ≤ `l0_budget_tokens` (500) | `rank` |
| L1 search | `mem recall "<query>"` | top `top_k` (5), ≤ `l1_budget_tokens` (300) | `score` |
| L2 open | `mem open <id>` | one full note | the id or name (closest match if not found) |

The AI reads the overview, searches, and opens only what it needs. Opening a note is logged as `used`.

### 3.5 Scoring formulas

All numbers are the config defaults (`scoring:`, `stats:`, `retrieval:`, `routing:`).

**Usefulness.** Every report counts: `success` (helped), `fail` (wrong). The note's starting confidence counts like 2 earlier votes:

```
usefulness = (2 × confidence + s) / (2 + s + f)          confidence = 0.6 for a new note
```

| History | usefulness |
|---|---|
| new | (1.2 + 0) / 2 = **0.60** |
| helped 3× | (1.2 + 3) / 5 = **0.84** |
| helped 10× | 11.2 / 12 = **0.93** |
| wrong 1× | 1.2 / 3 = **0.40** |
| helped 3×, wrong 2× | 4.2 / 7 = **0.60** |

A wrong note is not just down-ranked: agents are told to save the corrected version under the same name.

**Freshness.** A note is fresh when it was updated or last helped/used; a `fail` never makes it fresh:

```
fresh_at  = max(updated, last success or use)
age_days  = (now − fresh_at) / 1 day
freshness = floor + (1 − floor) × 0.5 ^ (age_days / half_life)       floor = 0.3, half_life = 30
```

| Age | 0 d | 30 d | 60 d | 90 d | 1 year |
|---|---|---|---|---|---|
| freshness | 1.00 | 0.65 | 0.48 | 0.39 | 0.30 |

Old notes fade but never vanish: an old note that matches well still beats a new note that barely matches.

**Overview rank (L0).** No query, so per drawer the 200 most useful and the 200 freshest notes are candidates, and:

```
rank = usefulness × freshness
```

Notes are listed by rank until the 500-token budget is used. The lowest rank shown is remembered, so the message hook adds a new note to an open session only when it would have made the overview.

**Search score (L1).**

```
text  = BM25 over name ×5, summary ×3, tags ×2, body ×1   (stemmed; drawer must match)
score = (text / best text in this search) × usefulness × freshness
```

The 50 best text matches are scored; results are sorted by score, a result whose summary overlaps a better one by Jaccard > 0.6 is dropped as a near-duplicate, and the list stops at `top_k` or 300 tokens. Example: a note matching half as well as the best one, helped 3×, 30 days old: 0.5 × 0.84 × 0.65 = **0.27**.

**Old usage.** Usage lines older than `keep_raw_days` (90) are folded into `summary.json`. At each fold, the counts already in the summary are multiplied by

```
0.5 ^ (days since the last fold / old_count_half_life_days)        half-life 365 days
```

so successes from years ago slowly count less. Deleting a note wipes its counts (a re-created note starts fresh); merged notes pass their counts to the note they were merged into.

**`mem ask` routing.**

```
coverage = (question words found in the best memory hit's id + summary) / (question words)
documents are searched too when: the question asks about documents (doc, spec, runbook, manual, policy, readme, ...)
                                 or coverage < memory_min_coverage (0.6)
```

**Recipe match.** The URL must match the recipe's `url_match`; then the goal with the highest `Jaccard(goal words)` wins, if it is ≥ `recipes.min_match_score` (0.3).

---

## 4. How the code graph works

### 4.1 What it is

For each project, memory parses the code **locally** (no LLM, nothing leaves your machine) and builds a graph:

- **nodes:** files, classes, functions, methods, resources (a Terraform module, a Kubernetes Service), external packages, and API endpoints between parts;
- **links:** `contains`, `imports`, `calls`, `uses`, `inherits`, `api`. Each link is either **EXTRACTED** (the code states it: the same file, or a file it imports) or **INFERRED** (resolved by a unique name elsewhere).

It is stored in memory (`projects/<id>/codegraph/`), never in your repo.

### 4.2 Reading the code (37 languages and formats)

- **Parsed with tree-sitter** (the grammars ship as WebAssembly in the package): TypeScript/JavaScript, Python, Go, Java, Kotlin, Scala, C#, Rust, Ruby, PHP, Swift, Dart, C, C++, Objective-C, Lua, Bash, Elixir, OCaml, ReScript, Solidity, Zig, Emacs Lisp, plus Vue and Svelte (their `<script>` blocks, and `<Component>` tags as uses). One generic walker reads every grammar from a small per-language spec: what is a definition, a call, an import, a container, a base class.
- **Read by pattern:** Terraform/HCL (resources, modules, variables, references), Kubernetes (Services select Deployments by labels; ConfigMaps, Secrets), docker-compose, Dockerfile stages, SQL (tables, views, foreign keys), Protobuf, GraphQL, Makefile, Jenkinsfile/Groovy, PowerShell, R, Perl.
- If a grammar crashes on a file, the file is read by pattern when there is a reader (shell scripts), else reported in `mem graph status`; the rest of the build goes on.

### 4.3 Linking names to code

A link is only as good as the name resolution behind it, so calls are resolved by **what they are made on**, not by name alone.

**A plain call** `findUser()`, first match wins:

1. the same file → EXTRACTED
2. files this file imports (each language's import rules: relative paths, packages, modules, Terraform module dirs, …) → EXTRACTED
3. the same folder (Go packages, Terraform modules: EXTRACTED; other languages: INFERRED)
4. one unique definition with that name anywhere in the project → INFERRED

**A call on something** `x.m()`:

| `x` is | Example | Linked to |
|---|---|---|
| an import of an outside package | `strings.ToLower(s)`, `json.Unmarshal(b)` | nothing (never to a local `ToLower`) |
| an import of a package of the project | `helpers.Clean(p)` | `Clean` in that package only → EXTRACTED |
| a type | `UserService.create()`, `Foo::bar()`, `new Repo().load()` | that type's method → EXTRACTED |
| a value whose declared type is read from the code (parameters, receivers, `var`, `:=` with `&T{}` / `NewT()`, fields, `Type name =`, `name: Type`) | `var h *HugoSites` … `h.Build()`; `private IMovieJpaRepository repository` … `repository.save()` | that type's method, or one it embeds / extends → INFERRED 0.9; a method a library base provides (`save` from Spring's `CrudRepository`) → the project's type, 0.8; a library type (`bytes.Buffer`) → nothing |
| a value of unknown type | `item.render()` | only one unambiguous method, or one whose type is named like the variable (`authService` → `AuthService`) → INFERRED 0.5–0.7; names every library has (`Lock`, `Write`, `Close`, `IsDir`, …) are never guessed |

**Interfaces.** A call to an interface or base method links to it (that is what the code calls), and the interface method links to each implementation with `dispatches`: declared `implements` / `extends` → EXTRACTED; Go types that have every method of an interface → INFERRED 0.8. So a path runs caller → interface → implementation, and `affected` of an implementation reaches the interface's callers.

**Type uses.** A type named inside a definition (a field, a parameter, a return type, `Foo.class`, `List<Foo>`) is a `uses` link, to this project's types only. This is what makes "what breaks if I change `CategoryEntity`" find the repositories, services and controllers.

A function is never linked to itself, a name with several candidates is left unlinked rather than guessed, and every link says EXTRACTED or INFERRED with a score.

Measured on real repos (random samples checked against the source): Go (Hugo, 916 files) about 90% of call links right, with outside-package calls wrongly linked to local code down from 12% to 0.04%; Java (Spring microservices) and Dart (Flutter) 14 of 15.

### 4.4 Levels for humans: modules, files, code

- **Modules** are folders, split adaptively: a folder holding more than ¼ of its part's code is split into its sub-folders (`=dir` means that folder's own files only), so a big `lib/features` becomes its features.
- **Areas** are communities found by Louvain clustering (code that links mostly to itself), named after their main folder.
- The viewer (`mem graph open`) opens on **Modules** with links aggregated between them (red `api` links between parts), with **Files** and **Code** one click away. The full detail stays in the graph for queries.

### 4.5 Building: incremental, safe, in the background

- **Freshness fingerprint:** a git repo → `sha1(HEAD + every uncommitted file's status, size and time)`; another folder → its file names, sizes and times. The graph is stale when the fingerprint, or the engine version, differs.
- **Session start** (`on_session_start: build-if-stale`): a stale or missing graph is rebuilt in a background process; the session never waits, and a later message hears once when it finishes.
- **Only changed files are parsed:** facts per file are cached by `size:mtime`; a failed parse is not cached.
- **Safe:** respects `.gitignore` plus `ignore:`; skips generated, minified and files over `max_file_kb`; a project over `max_files` is skipped; one build per project at a time (a lock from a dead process or older than 30 min is taken over); a failed build keeps the last good graph; `exclude:` keeps folders or projects out.

### 4.6 Which graph: repo, system, workspace

| Folder | What gets built |
|---|---|
| A git repo (a monorepo included) | one graph of the whole repo, wherever in it you start |
| Several projects, not a git repo: answered **`system`** (one product, e.g. `be/ fe/ mobile/`) | each part's graph, joined into one, plus links between parts |
| answered **`workspace`** (separate projects) | a map only; each project is graphed where you work in it, or all with `mem graph build --all` |
| answered **`mixed`** (some related groups) | joined graphs for each group of 2+ parts, the rest separate |

Each part's graph lives in **that part's own memory** when it is its own project, so it is never built twice: a session inside `be/` reuses it and also sees where `be` sits in the system.

**How related parts are suggested.** Memory scans each part (up to `scan_files` files) and adds up evidence per pair:

| Evidence | Weight |
|---|---|
| started together by the folder's compose file | 3 |
| in the same workspace file (npm/pnpm/go/cargo workspaces) | 3 |
| one depends on the other's package | 3 |
| client calls matching the other's routes | 1 per specific route (2+ literal segments), 0.25 per one-word route; at most 3 |
| shared contracts (OpenAPI, proto, GraphQL schema) | 2 |
| config pointing at the other's host name (not infra names like kafka, redis) | 1.5 |
| same git owner | 0.5 |

Pairs with a total ≥ `link_threshold` (2) are joined (union-find) into suggested groups. You decide; `mem graph detect` shows the evidence.

### 4.7 API links between parts

Routes are found with their router group prefixes (gin `Group()`, FastAPI `APIRouter(prefix=)`, Express `use('/p', router)`, Nest, Spring, Flask, Django). Client calls are found through URL constants (resolved recursively), `fetch`, Retrofit, `Uri.parse`, `/api/` literals. A call matches a route when every segment matches (parameters like `{id}`, `:id`, `$id` match anything), the HTTP methods agree, and at least one real, non-generic word matches exactly. Each match becomes an `api` node linking **the method that makes the call** to **the handler that serves it**, so `path` and `affected` cross from the app into the API.

### 4.8 How sessions use it

- **Session start** (≤ `digest_tokens`, 400): the modules and their dependencies, the hubs (the code most depended on: riskiest to change), the busiest code (calls the most: complex code, where flows meet), good starting points learned from feedback, notes whose code changed, and the system the project belongs to. Hubs count dependency links only (not `contains`) and ignore links from test code, so a helper every test calls is not a hub.
- **Each message that names code** (`AuthService.Login`, `auth_handler.go`, `/api/v1/auth/login`; ≤ `prompt_hint_tokens`, 250): where it is, what uses it, what it uses, its endpoint, and up to 3 notes about it. Nothing is added otherwise.

**Query scoring** (`mem graph query`). Question words (stemmed, camelCase and snake_case split, stop words dropped) score each node:

```
per word: +3 a word of the node's name, +1.5 a prefix of one, +0.5 a word of its file path
seed score = words score + 1.5 × clamp(feedback weight, −2, +3)        (only for nodes the words matched)
```

The 6 best seeds are expanded breadth-first to `--depth` (2) and listed by distance, then by connectedness, up to `--budget` (2000) tokens.

**Path** (`mem graph path A B`). Every match of A and of B is a candidate (code in tests and previews only when nothing else matches). From each A candidate, a breadth-first search looks for the nearest B candidate, in this order, stopping at the first that finds one:

1. **forward**: following links the way they point (calls, imports, API): A really reaches B
2. **backward**: B reaches A (said in the answer; the arrows keep the real direction)
3. **loose**: ignoring directions (said in the answer: they are only related)

The shortest path wins; ties go to the one with fewer INFERRED links. The answer names the match it used and the other matches that also reach B, with their hop counts. `--directed` allows only step 1. `--open` writes `path.html` next to the graph and opens it: the path's steps in a winding row (colored by part, API steps in red, INFERRED links dashed), a few other links of each step faded around it, and the steps listed with file and line.

### 4.9 Notes ↔ code

When a project note is saved, the code it names (identifiers that look like code, file names, API routes) is looked up in the graph. Names matching 1–2 nodes are linked; `--code <name>` links explicitly (it must resolve to ≤ 3 nodes). The note gets `code: [node ids]` and `code_at: <time>`. Then:

```
gone    = the linked node is no longer in the graph
changed = the node's file was modified after the note:  file mtime > code_at + 1 s
```

A flagged note shows in `mem graph notes` and at session start ("check before relying on it"). Saving the note again (same name) clears the flag.

### 4.10 Answer feedback

Every `query` / `path` / `explain` / `affected` answer is logged (`answers.jsonl`) with the nodes it named and an id. `mem graph feedback <id> useful|dead_end|wrong` adds:

```
weight(node) = Σ over feedback  (+1 useful | −1 dead_end or wrong) × 0.5 ^ (age_days / 30) / (1 + 0.25 × position of the node in that answer)
```

The first nodes of an answer were its point, so they count most. Weights feed query ranking (4.8); nodes above +0.5 are shown at session start as good starting points, and `mem graph lessons` lists starting points (> +0.3), dead ends (< −0.3) and corrections. A `wrong` answer prints the command to save the correction as a note linked to that code.

### 4.11 PR impact

`mem graph pr` rebuilds the graph, reads the diff (`git diff -U0` against the merge-base with the remote's default branch, else `main`/`master`/`develop`; or `gh pr diff N`), and maps changed lines to the functions around them. It then walks callers, importers and subclasses (crossing `api` links into other parts of a system) and reports: changed code (hubs marked ⚠), what depends on it by module, affected endpoints, tests that cover it, and

```
risk = high    if > 50 dependents or a hub is changed
       medium  if > 10 dependents
       low     otherwise
```

### 4.12 Storage

```
projects/<id>/codegraph/
  graph.json  graph.html          ← the graph and its viewer (or system/merged.json + map.json for a folder of parts)
  meta.json   digest.md           ← fingerprint, build times, errors · the session summary (the only file backed up)
  cache.json  build.log           ← parsed facts per file · the last build's log
  path.html                       ← the last path drawn (mem graph path A B --open)
  answers.jsonl  feedback.jsonl   ← answer log and feedback
```

Graphs are caches: `mem graph clear` removes one, and it is rebuilt on demand.

---

## 5. Upcoming: a vector table

> **Planned, not built yet.** The design below may change.

Today memory finds notes by words (BM25). A note about "rolling out to 5% of pods first" is missed by a search for "canary deploy", because they share no word. The plan is to add meaning-based search **inside the same local index**, with no server and no cost per query.

- **A vector table next to the full-text table:** each note's `summary + tags + body` is embedded once by a small local model (e.g. a 384-dimension sentence model) and stored in `.index/` (e.g. with `sqlite-vec`). It is a cache like the rest of the index: rebuilt from the notes, never synced.
- **Hybrid search:** the candidates are the union of the best full-text matches and the nearest vectors, and the existing usefulness and freshness factors stay as they are:

  ```
  match = α × (BM25 / best BM25) + (1 − α) × cosine similarity        α ≈ 0.5
  score = match × usefulness × freshness
  ```

- **Better duplicate detection:** the save check and the weekly cleanup can catch notes that say the same thing in other words, not only by word overlap.
- **Code graph too:** node names and doc comments embedded, so `mem graph query "where do we charge the card"` finds `PaymentService.capture` without the exact word.
- **Optional and incremental:** off by default (`semantic.enabled`); only new or edited notes are embedded; without it, everything works exactly as today.
- **Not a replacement for `vector_db:`:** that stays for your large document sets; the vector table is for memory's own notes and code.

---

## 6. Command reference

```
mem setup [--tools claude,cursor] [--scope user|project] [--no-mcp] [--sync <url>] [--from <url>]
mem status | uninstall | sync | dream [show|apply|discard] | policy | instructions [--cli]
mem index                                   overview for this folder
mem recall "<query>" [--scope s] [--type t] [--k n] [--json]
mem open <id>
mem save --scope global|project --summary ".." [--body ..] [--type ..] [--reason ".."] [--name ..] [--tags a,b] [--field k=v] [--code <name>]... [--force]
                                            (also: mem save global|project "summary" ["details"])
mem feedback <id> success|fail
mem forget <id>
mem ask "<question>" [--mode auto|memory|knowledge|both]
mem projects                                the projects memory knows (--scope projects/<id> to look at one)
mem project [use <name>|--none]             which project memory this folder uses / choose it
mem project kind system|workspace|mixed [--group a,b] [--clear]   what a folder of several projects is (you decide)
mem recipe find --goal ".." [--url ..] | get <id> | list
mem recipe save --goal ".." --script <file> [--runtime playwright|bash|python] [--url ..] [--check ".."] [--input k=v] [--secret k=ENV] [--side-effects]
mem recipe result <id> success|fail [--note ".."]
mem team path --run <id> | runs
mem graph [status] | overview | api | notes | lessons | hubs [--top N] | cycles | detect | clear
mem graph build [--force] [--all]
mem graph query "<q>" [--budget N] [--depth N] | path A B [--open] [--directed] | affected X [--depth N] | explain X [--all]
mem graph pr [base] [--pr N]
mem graph feedback <answer id> useful|dead_end|wrong [--note ".."]
mem graph open [--print]                    (add --system to any graph command for the joined graph)
mem reindex | compact | mcp | cron dream|sync      (maintenance; normally automatic)
```

Every command takes `--dir <folder>` to act for that folder's project. Environment: `MEM_HOME` (memory folder), `MEM_PROJECT` (override the project id, e.g. two apps in one repo).

## 7. Troubleshooting

- **Agent doesn't use memory**: `mem status` shows what is connected. In Claude Code, `/mcp` should list `agent-memory`; a project `.mcp.json` must be approved once.
- **Changed something in `templates/` but nothing happened**: `npm install` first (updates the installed copy), then `mem setup`.
- **`mem: command not found`**: run `npm install` in the repo and check npm's global bin folder (`npm prefix -g`/bin) is on your PATH.
- **No code graph**: `mem graph status` says why (off in the config, excluded, too many files, last error). `mem graph build --force` rebuilds now.
- **Folder-kind question never answered**: `mem graph detect`, then `mem project kind system|workspace|mixed`.
- **Cleanup never runs**: `mem status` shows the schedule; logs are in `~/.agent-memory/.logs/`. "not logged in" means run `claude login` or `agent login` once.
- **Sync stopped**: the same note was edited on two computers. Fix it with git in `~/.agent-memory`, then `mem sync`.

## 8. Develop

```bash
npm run build     # TypeScript -> dist/
npm test          # end-to-end tests in temporary folders (no real config touched)
npm install --ignore-scripts   # after adding a dependency, without replacing the installed global mem
```

```
src/core/       config, notes, scope, policy, usage log, search index, memory actions, router
src/graph/      code graph: settings, store, folder detection, orchestration, hooks, hints, notes<->code, feedback, PR impact
src/graph/native/  parser (tree-sitter specs + pattern readers), linker, Louvain, levels, queries, viewer
src/recipes/    recipe store (save / find / get / results); running is done by your workflow
src/knowledge/  vector DB provider slot (elasticsearch built in)
src/board.ts    team run folders         src/dreamer.ts   cleanup
src/setup/      install/uninstall, scheduler, git sync, status
src/mcp.ts      MCP server               src/cli.ts       the `mem` command
src/llm.ts      the AI call used by the weekly cleanup (claude or cursor)
templates/      default config, policy, the memory block for CLAUDE.md / Cursor rules
```
