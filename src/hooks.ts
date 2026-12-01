import fs from "node:fs";
import path from "node:path";
import { loadConfig } from "./core/config.js";
import { overview, ranks } from "./core/memory.js";
import { changesSince, freshIndex } from "./core/search-index.js";
import { searchChain, startProject, startQuestion } from "./core/scope.js";
import { DAY_MS, inHome, memHome } from "./core/paths.js";
import { graphHints, graphKindQuestion, graphUpdate, graphStart } from "./graph/hook.js";

/**
 * Claude Code hooks: Claude Code runs these itself, so memory use doesn't depend on the AI remembering a rule.
 *   SessionStart / SubagentStart -> put the memory index into the agent's context (reading is guaranteed)
 *   UserPromptSubmit             -> only changes that matter to what the session was shown (0 tokens otherwise);
 *                                   in a folder with no project memory yet: the question for the user, next to each message
 *   PreToolUse (memory calls)    -> in a folder with no project memory yet: refuse memory calls until the user has chosen,
 *                                   and let only the user's answer choose (the AI can't pick a project by itself)
 *   Stop                         -> once per session, when real work is finished with no save, or a team run was closed,
 *                                   ask the agent to save what it learned
 *                                   (not when it only paused to ask the user; sub-agents only if save_check_subagents)
 * A hook must never break the session: every error ends in "no output".
 */
export interface HookInput {
  hook_event_name?: string; cwd?: string; transcript_path?: string; agent_transcript_path?: string;
  tool_name?: string; tool_input?: Record<string, unknown>;
  stop_hook_active?: boolean; agent_type?: string; last_assistant_message?: string; session_id?: string; prompt?: string;
}

const WORK_TOOLS = new Set(["Write", "Edit", "NotebookEdit", "Bash", "Agent", "Task"]);
const SAVE_CMD = /\bmem\s+(save|recipe\s+save)\b/;

const CHECK_TAG = "Memory check (agent-memory)";

/** Reads a transcript:
 *  work / saved: tool calls after the last real user prompt (whole transcript when not `sinceLastPrompt`);
 *  asked: the memory check already ran in this transcript;
 *  lastText: the agent's last words, to tell "finished" from "paused to ask the user";
 *  teamReport: a team run's report.md (in this memory's teams/ folders) was written, i.e. a team run was closed;
 *  runs: the team run folders (in this memory) the session worked in. */
export function scanTranscript(file: string | undefined, sinceLastPrompt: boolean) {
  let work = 0, saved = false, asked = false, lastText = "", teamReport = false;
  const runs = new Set<string>();
  if (!file || !fs.existsSync(file)) return { work, saved, asked, lastText, teamReport, runs };
  const home = memHome();
  const runDir = new RegExp(`${home.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}/projects/[^/"\\s]+/teams/[^/"\\s]+`, "g");
  for (const line of fs.readFileSync(file, "utf8").split("\n")) {
    if (!line.trim()) continue;
    if (line.includes(CHECK_TAG)) asked = true;
    let m: any;
    try { m = JSON.parse(line); } catch { continue; }
    const content = m.message?.content;
    if (m.type === "user") {
      const isToolResult = Array.isArray(content) && content.some((b: any) => b?.type === "tool_result");
      const isHookFeedback = typeof content === "string" && content.includes(CHECK_TAG);
      if (sinceLastPrompt && !isToolResult && !m.isMeta && !isHookFeedback) { work = 0; saved = false; }
      continue;
    }
    if (m.type !== "assistant" || !Array.isArray(content)) continue;
    for (const b of content) {
      if (b?.type === "text" && String(b.text ?? "").trim()) lastText = String(b.text);
      if (b?.type !== "tool_use") continue;
      const name = String(b.name ?? "");
      const input = JSON.stringify(b.input ?? {});
      if (input.includes(home)) {
        for (const d of input.match(runDir) ?? []) runs.add(d);
        if (/\/teams\/[^/"]+\/report\.md/.test(input)) teamReport = true;
      }
      if (/(^|__)(memory_save|recipe_save)$/.test(name) || (name === "Bash" && SAVE_CMD.test(String(b.input?.command ?? "")))) saved = true;
      else if (WORK_TOOLS.has(name)) work++;
    }
  }
  return { work, saved, asked, lastText, teamReport, runs };
}

/** Phrases that hand the turn back to the user for a decision, even without a "?" (e.g. "Approve this plan to start"). */
const ASKS = /\b(?:approve (?:this|the|it|to)|your approval|please confirm|confirm (?:to|whether|if|that you)|let me know (?:what|which|whether|if (?:you(?:'d| would)? (?:like|want) me|i should|this|the plan))|would you like|do you want|shall i|should i|want me to|waiting for (?:your|you)|your (?:go[- ]ahead|decision|answer|call)\b|reply with|which (?:option|one) )/i;

/** The agent stopped to ask the user something (a checkpoint), so the work isn't finished yet. */
export function asksUser(text: string): boolean {
  const end = text.replace(/[\s*_`>)\]]+$/g, "");
  if (end.endsWith("?")) return true;
  const paras = end.split(/\n\s*\n/);
  return ASKS.test(paras[paras.length - 1] ?? "");
}

/** The one rule for where a note goes, given to every session and sub-agent. Whoever saves decides, from what the note says. */
export const SCOPE_RULE =
  "Every save picks a drawer, from what the note says: global = true in any repo (e.g. \"Python's BaseHTTPRequestHandler turns // into / in self.path\"), " +
  "project = only this project (e.g. \"this app reads its port from PORT, default 8000\"). A note that mixes both is saved as two notes.";

const SAVE_REASON = (subagent: boolean, team: boolean) =>
  (team
    ? `${CHECK_TAG}: a team run was closed. Save what isn't saved yet, one note each (not run status such as "approved" or "done"): ` +
      "the rules and constraints the user gave for this work (e.g. \"standard library only\", \"port from PORT, default 8000\") as project notes, even if the code already follows them; " +
      "the team's decisions about this project, with their reason, as project notes; " +
      "lessons about libraries, tools or practice that hold in any repo as global notes. Check memory first, so nothing is saved twice. "
    : `${CHECK_TAG}, before you finish: if this work taught you something lasting that isn't saved yet ` +
      "(a rule, constraint or preference the user stated, a project fact that isn't in the code, a lesson from a failure, or a decision with its reason), ") +
  "save it now with memory_save or `mem save --scope global|project --summary \"...\" --body \"...\"` (pass project_dir / --dir with the project folder if you worked outside the current folder). " +
  SCOPE_RULE + " " +
  "Use only agent-memory for this: writing memory or notes files yourself (for example a MEMORY.md or memory/ folder) doesn't count, and if you already did that, save the same items with `mem save` too. " +
  "Describe the project, not where your copy of it sits: no folder paths of your working copy in notes. " +
  "If a note turned out wrong (for example a command from memory failed), report it with memory_feedback / `mem feedback <id> fail` and save the corrected version under the same name. " +
  "Save a command or setup fact only as the exact command that actually ran and worked here. " +
  "Don't save one-off task details. If there is nothing worth saving, don't save anything." +
  (subagent ? " Then end with the same final report you were going to give, so the caller still gets it." : " Then finish.");

// ---------- memory updates for an open session ----------
const seenDir = () => inHome(".index", "sessions");
const seenFile = (session: string) => path.join(seenDir(), `${session.replace(/[^\w-]/g, "_")}.json`);

/** What this session has seen: when it last got memory (ms), the notes in its overview, the lowest score shown there,
 *  its drawers, and the folder it started in (the rules about "which project" are about that folder, not where it is now). */
interface Seen { at: number; shown: string[]; minRank: number; chain?: string[]; start?: string; kindAsked?: boolean }
function seenBy(session: string): Seen | null {
  try {
    const j = JSON.parse(fs.readFileSync(seenFile(session), "utf8"));
    return Number(j.at) ? { at: Number(j.at), shown: Array.isArray(j.shown) ? j.shown : [], minRank: j.minRank ?? Infinity, chain: Array.isArray(j.chain) ? j.chain : undefined, start: typeof j.start === "string" ? j.start : undefined, kindAsked: j.kindAsked === true } : null;
  } catch { return null; }
}
function markSeen(session: string | undefined, seen: Seen) {
  if (!session) return;
  try {
    fs.mkdirSync(seenDir(), { recursive: true });
    fs.writeFileSync(seenFile(session), JSON.stringify(seen));
    // forget sessions untouched for a week
    for (const f of fs.readdirSync(seenDir())) {
      const p = path.join(seenDir(), f);
      if (Date.now() - fs.statSync(p).mtimeMs > 7 * DAY_MS) fs.rmSync(p, { force: true });
    }
  } catch { /* never break the session */ }
}

const MARK: Record<string, string> = { new: "+ new    ", updated: "~ updated", deleted: "- deleted", wrong: "✗ wrong  " };

/**
 * What changed since the session last saw memory, but only what matters to it:
 *   - notes in its overview that were edited, deleted or reported wrong (it may rely on the old version);
 *   - new notes that score high enough to have been in its overview.
 * Everything else is left out: a search always reads the current notes anyway. So this is never bigger than the overview,
 * and usually empty.
 */
export function updates(cwd: string, seen: Seen): { text: string | null; shown: string[] } {
  const scopes = searchChain(cwd);
  const db = freshIndex(scopes);
  const rows = changesSince(db, scopes, seen.at);
  db.close();
  const shown = new Set(seen.shown);
  if (!rows.length) return { text: null, shown: [...shown] };
  const last = new Map<string, { kind: string; summary: string; firstKind: string }>();
  for (const r of rows) {
    const prev = last.get(r.id);
    last.set(r.id, { kind: r.kind, summary: r.summary, firstKind: prev?.firstKind ?? r.kind });
  }
  const score = ranks([...last.keys()].filter((id) => !shown.has(id)), cwd);
  const items: string[] = [], extra: { id: string; line: string; score: number }[] = [];
  for (const [id, c] of last) {
    if (c.firstKind === "new" && c.kind === "deleted") continue; // came and went: nothing to tell
    if (shown.has(id)) {                                    // in the overview: every change matters
      items.push(`${MARK[c.kind] ?? c.kind} ${id}: ${c.summary.slice(0, 90)}`);
      if (c.kind === "deleted") shown.delete(id);
    } else if (c.kind !== "deleted" && c.kind !== "wrong" && (score.get(id) ?? 0) >= seen.minRank) {
      extra.push({ id, line: `${c.firstKind === "new" ? MARK.new : MARK.updated} ${id}: ${c.summary.slice(0, 90)}`, score: score.get(id) ?? 0 });
    }
  }
  // Notes that would now be in the overview: best first, never more lines than an overview has.
  const room = Math.max(seen.shown.length, 10);
  extra.sort((a, b) => b.score - a.score);
  for (const e of extra.slice(0, room)) { items.push(e.line); shown.add(e.id); } // from here on it counts as shown
  if (extra.length > room) items.push(`(+${extra.length - room} more new or changed notes: use recall)`);
  if (!items.length) return { text: null, shown: [...shown] };
  return { text: ["Memory changed since you last saw it (other notes are as before):", ...items].join("\n"), shown: [...shown] };
}

/** The folder the session started in. Claude Code reports the *current* folder, which moves when the agent runs `cd`,
 *  so the start folder is kept from SessionStart; without a record (e.g. a resumed old session) the current one is used. */
function startDir(input: HookInput, cwd: string): string {
  return (input.session_id && seenBy(input.session_id)?.start) || cwd;
}

/** Returns the JSON to print, or null for "no output". */
export function handleHook(input: HookInput): object | null {
  const cfg = loadConfig().hooks;
  const event = input.hook_event_name ?? "";
  const here = input.cwd || process.cwd();
  // SessionStart: here is the start folder. Later events: the folder the session started in.
  const cwd = event === "SessionStart" ? here : startDir(input, here);

  if (event === "SessionStart" || event === "SubagentStart") {
    if (!cfg.context_on_start) return null;
    const who = event === "SubagentStart"
      ? "You are a sub-agent. Apply the notes above that fit your step, check memory for your step (memory_recall / `mem recall`), and save lasting lessons at the end of your step."
      : "Before you plan, go through the notes above and apply the ones that fit this task (for example as a task or an acceptance criterion); " +
        "check memory before you work (memory_recall / `mem recall`), and save lasting rules, facts, lessons and decisions as you learn them.";
    const how = "Save to this memory only through memory_save or the `mem save` command, never by writing memory files yourself. " + SCOPE_RULE;
    // The folder a session starts in is a project only if it has git or a project file itself, or the user chose one for it.
    const start = startProject(cwd);
    const chain = start === "ask" ? ["global"] : searchChain(cwd);
    const o = overview(cwd, undefined, chain);
    const ask = start === "ask"
      ? "\n" + (event === "SessionStart" ? startQuestion(cwd, projectIds()) : "No project memory is chosen for this folder yet: save only global notes, report project lessons to the lead.")
      : "";
    if (event === "SessionStart") markSeen(input.session_id, { at: Date.now(), shown: o.shown, minRank: o.minRank, chain, start: cwd }); // later prompts: only changes to these
    // The code graph only once the folder's project is known (the project question comes first).
    const graph = start === "ask" ? null : graphStart(cwd, event === "SubagentStart");
    return { hookSpecificOutput: { hookEventName: event, additionalContext: `Long-term memory (agent-memory), notes for ${cwd}:\n${o.text}\n${who} ${how}${ask}${graph ? `\n\n${graph}` : ""}` } };
  }

  if (event === "UserPromptSubmit") {
    // Not answered yet which project memory this folder uses: put the question right next to the user's message.
    if (startProject(cwd) === "ask")
      return { hookSpecificOutput: { hookEventName: event, additionalContext: `Long-term memory (agent-memory): before you act on this message, ${startQuestion(cwd, projectIds())}` } };
    if (!cfg.updates_on_prompt || !input.session_id) return null;
    const seen = seenBy(input.session_id);
    if (!seen) { markSeen(input.session_id, { at: Date.now(), shown: [], minRank: Infinity, chain: searchChain(cwd), start: cwd }); return null; } // a session we didn't start: start now
    const chain = searchChain(cwd);
    if (seen.chain && seen.chain.join() !== chain.join()) {
      // The project changed since the session started (e.g. the user just chose one for this folder): show its overview once.
      const o = overview(cwd, undefined, chain);
      const kind = seen.kindAsked ? null : graphKindQuestion(cwd);
      markSeen(input.session_id, { at: Date.now(), shown: o.shown, minRank: o.minRank, chain, start: cwd, kindAsked: seen.kindAsked || !!kind });
      return { hookSpecificOutput: { hookEventName: event, additionalContext: [kind, `Long-term memory (agent-memory), project memory for this folder is now ${chain.join(" + ")}:\n${o.text}`].filter(Boolean).join("\n\n") } };
    }
    const { text, shown } = updates(cwd, seen);
    // A folder of several projects not decided yet: the question goes next to the first message of the session (once per session,
    // so a user who doesn't want to decide now isn't asked on every message).
    const kind = seen.kindAsked ? null : graphKindQuestion(cwd);
    markSeen(input.session_id, { at: Date.now(), shown, minRank: seen.minRank, chain, start: cwd, kindAsked: seen.kindAsked || !!kind }); // after reading: what the index noticed meanwhile is told
    const graph = graphUpdate(cwd, seen.at);
    const hints = graphHints(cwd, input.prompt);
    const all = [kind, text, graph, hints].filter(Boolean).join("\n\n");
    return all ? { hookSpecificOutput: { hookEventName: event, additionalContext: all } } : null; // nothing that matters changed: 0 tokens
  }

  if (event === "PreToolUse") {
    const reason = projectGate(input, cwd);
    return reason ? { hookSpecificOutput: { hookEventName: event, permissionDecision: "deny", permissionDecisionReason: reason } } : null;
  }

  if (event === "Stop" || event === "SubagentStop") {
    if (!cfg.save_check_on_stop || input.stop_hook_active) return null;
    const subagent = event === "SubagentStop";
    // sub-agents report to a lead, which saves the team's lessons at the end; checking each one only adds interruptions
    if (subagent && !cfg.save_check_subagents) return null;
    const { work, saved, asked, lastText, teamReport, runs } = scanTranscript(subagent ? input.agent_transcript_path : input.transcript_path, !subagent);
    if (asked) return null; // at most once per session
    // A team run the session works on that has no report.md yet isn't finished (e.g. paused at a checkpoint): ask at its end.
    if ([...runs].some((d) => fs.existsSync(d) && !fs.existsSync(path.join(d, "report.md")))) return null;
    // A closed team run is asked about even if something was saved during it: its report holds the run's lessons.
    if (!teamReport && (saved || work < cfg.min_work_calls)) return null;
    const last = typeof input.last_assistant_message === "string" ? input.last_assistant_message : lastText;
    if (asksUser(last)) return null; // paused at a checkpoint, not finished
    return { decision: "block", reason: SAVE_REASON(subagent, teamReport) };
  }
  return null;
}

// ---------- the project question: enforced, not only asked ----------
/** Memory calls that need no project and change nothing: allowed before the user has chosen. */
const FREE_OPS = new Set(["projects", "project", "policy", "instructions", "help", "status"]);

/** Which memory operation a tool call is, or null if it isn't one. "project use" = choosing the project. */
export function memoryOp(tool: string, toolInput: Record<string, unknown> = {}): { op: string; choice?: string } | null {
  const mcp = /^mcp__agent-memory__(\w+)$/.exec(tool);
  if (mcp) {
    if (mcp[1] === "memory_project_use") return { op: "project use", choice: String(toolInput.name ?? "none") };
    return { op: mcp[1].replace(/^memory_/, "") === "projects" ? "projects" : mcp[1] };
  }
  if (tool !== "Bash") return null;
  // `mem` only as the command itself: at the start, or after && || ; | $( or a new line (env settings like MEM_HOME=.. may come first).
  // Not a word inside another command, e.g. `for d in test mem no-mem` or `cp -R test mem`.
  const m = /(?:^|&&|\|\||[;|\n]|\$\()\s*(?:[A-Za-z_][A-Za-z0-9_]*=\S*\s+)*mem\s+([a-z]+)(?:\s+([a-z-]+))?(?:\s+([^\s;&|]+))?/.exec(String(toolInput.command ?? ""));
  if (!m) return null;
  if (m[1] === "project" && m[2] === "use") return { op: "project use", choice: m[3] === "--none" || !m[3] ? "none" : m[3] };
  return { op: m[1] };
}

/** Did the user just answer a question (AskUserQuestion, or a reply to a message ending in "?"), or name the choice themselves? */
export function userChose(file: string | undefined, choice: string): boolean {
  if (!file || !fs.existsSync(file)) return false;
  let asked = false, answered = false, lastPrompt = "";
  const askIds = new Set<string>();
  for (const line of fs.readFileSync(file, "utf8").split("\n")) {
    let m: any;
    try { m = JSON.parse(line); } catch { continue; }
    const content = m.message?.content;
    if (m.type === "assistant" && Array.isArray(content)) {
      for (const b of content) {
        if (b?.type === "tool_use" && String(b.name) === "AskUserQuestion") askIds.add(String(b.id));
        if (b?.type === "text" && String(b.text ?? "").trim()) asked = asksUser(String(b.text));
      }
    } else if (m.type === "user") {
      const results = Array.isArray(content) ? content.filter((b: any) => b?.type === "tool_result") : [];
      if (results.length) {
        if (results.some((r: any) => askIds.has(String(r.tool_use_id)) && !r.is_error)) answered = true; // the user answered the question tool
        continue;
      }
      if (m.isMeta) continue;
      const text = typeof content === "string" ? content : Array.isArray(content) ? content.map((b: any) => b?.text ?? "").join(" ") : "";
      lastPrompt = text;
      answered = asked; // the user's latest message is a reply to a question
      asked = false;
    }
  }
  const named = choice !== "none" ? lastPrompt.toLowerCase().includes(choice.toLowerCase()) : /global only|no project|--none/i.test(lastPrompt);
  return answered || named;
}

/** Why a memory call is refused right now, or null to let it run. */
export function projectGate(input: HookInput, cwd: string): string | null {
  const call = memoryOp(input.tool_name ?? "", input.tool_input ?? {});
  if (!call) return null;
  let start: ReturnType<typeof startProject>;
  try { start = startProject(cwd); } catch { return null; }
  if (call.op === "project use") {
    if (start !== "ask") return null; // already decided (or a project folder): changing it is the user's call, made on purpose
    if (userChose(input.transcript_path ?? input.agent_transcript_path, call.choice ?? "none")) return null;
    return "Refused by agent-memory: only the user chooses which project memory this folder uses. " +
      "Ask them first (AskUserQuestion) with these choices, then record their answer:\n" + startQuestion(cwd, projectIds());
  }
  if (start !== "ask" || FREE_OPS.has(call.op)) return null;
  return "Refused by agent-memory: this folder has no project memory yet, so memory can't be used until the user chooses one. " + startQuestion(cwd, projectIds());
}

/** Project ids memory already has (offered when the user is asked which project a folder belongs to). */
function projectIds(): string[] {
  try { return fs.readdirSync(inHome("projects"), { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name); } catch { return []; }
}

export async function runHook(): Promise<void> {
  try {
    let raw = "";
    for await (const chunk of process.stdin) raw += chunk;
    const out = handleHook(raw.trim() ? JSON.parse(raw) : {});
    if (out) process.stdout.write(JSON.stringify(out));
  } catch {
    // never block or break the user's session because of a memory problem
  }
}
