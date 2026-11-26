# Memory policy

## Save (when it will still matter next week)
- The user's preferences: tools, style, how they like explanations
- Project facts that are not in the code: why a decision was made, constraints, deadlines
- Lessons from mistakes: "X broke because Y, do Z instead"
- Corrections the user gave you
- Working scripts for repeated tasks (as recipes)

## Don't save
- Anything already in the code, git history or docs
- One-off details of the current task
- Guesses. Only facts the user stated or you verified

## Sensitive: never store
- Passwords, API keys, tokens, private keys
- Personal data of customers or other people (names, emails, phone numbers, IDs)
- URLs that contain credentials

## How to save
- One fact per note, short, with a clear name
- Search first. If a similar note exists, update it (same name) instead of creating a new one
- If a note turns out wrong, fix it or forget it, and report `fail` feedback
- Scope: `global` = true everywhere, `project` = this repo, `app` = this workflow
