# Memory policy

## Save (when it will still matter next week)
- The user's preferences: tools, style, how they like explanations
- Project facts that are not in the code: why a decision was made, constraints, deadlines
- Lessons from mistakes: "X broke because Y, do Z instead"
- Corrections the user gave you
- Rules and constraints the user sets for how work must be done, even if today's code follows them: code shows what is, not the rule behind it
- Working scripts for repeated tasks (as recipes)

## Don't save
- Anything already in the code, git history or docs
- One-off details of the current task
- Guesses. Only facts the user stated or you verified
- A command or setup step you didn't run. Save the exact command that actually ran and worked here (e.g. `python3 -m unittest discover`, not `python -m ...` from habit)

## Sensitive: never store
- Passwords, API keys, tokens, private keys
- Personal data of customers or other people (names, emails, phone numbers, IDs)
- URLs that contain credentials

## How to save
- One fact per note, short, with a clear name
- Describe the project, not where your copy of it sits: no folder paths of your working copy (the project can be copied or moved). Paths inside the project are fine
- Search first. If a similar note exists, update it (same name) instead of creating a new one
- If a note turns out wrong, fix it or forget it, and report `fail` feedback
- Scope: every save picks one, there is no default. `global` = true in any repo (how a library, tool or practice works), `project` = only this project (its rules, design, names, values). Ask "would this still be true in a different repo?"
- Global notes have no project names, paths, namespaces or values. A note that mixes both is saved as two: the general part in global, the details in the project
- A folder that is not in a git repo and has no project file has no project until the user chooses one: ask them, don't fall back to global
