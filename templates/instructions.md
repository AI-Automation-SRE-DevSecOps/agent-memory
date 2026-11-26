## Long-term memory (agent-memory)
You have a long-term memory shared across tools and sessions: MCP tools named `memory_*`, `recipe_*`, `board_*`, or the same actions through the `mem` CLI.
- Start of a task: get the overview (`memory_index` / `mem index`), then search (`memory_recall` / `mem recall "<task>"`). Open a full note (`memory_open`) only when a summary looks relevant.
- Repeated browser or automation tasks: first look for a saved script (`recipe_find` / `mem recipe find --goal "..." --url "..."`). If one exists, run its script yourself with the given inputs, check success as described, and report the result (`recipe_result`); stop when it succeeds. If none exists or it fails, do the task by writing a script file, run it until it works, then save it (`recipe_save`); a fixed script becomes a new version. Never retry or repair a recipe marked side_effects without asking the user.
- When a note helped, report it (`memory_feedback <id> success`). When it was wrong, report `fail` and fix the note.
- End of a task: save lasting facts, lessons and decisions (with the reason) via `memory_save`. Update an existing note (same name) instead of creating a duplicate. Scope: `global` = about the user everywhere, `project` = this repo, `app` = this workflow.
- Never save secrets, passwords, tokens, personal data, anything already in code or git, one-off task details, or guesses.
- Team work: if you were given a team run id and a role, read the board before each step (`mem board read --run <id> --for <role> --status open`) and post questions, decisions and issues there (`mem board post`). Never edit board files directly.
- Full rules: `mem policy`.
