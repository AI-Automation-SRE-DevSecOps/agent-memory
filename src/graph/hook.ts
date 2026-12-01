import { graphSettings } from "./settings.js";
import { readDigest, readMeta } from "./store.js";
import { cachedDetect, resolve, runDetect, sessionContext } from "./index.js";
import { describeDetection, kindOptions } from "./detect.js";
import { promptHints } from "./hints.js";

/** Code hints for the user's message (never throws). */
export function graphHints(cwd: string, prompt: string | undefined): string | null {
  try { return prompt ? promptHints(cwd, prompt) : null; } catch { return null; }
}

/** Code graph parts of the memory hooks. Never throw: a hook must not break the session. */
export function graphStart(cwd: string, subagent: boolean): string | null {
  try { return sessionContext(cwd, subagent); } catch { return null; }
}

/** On a later message: tell the session once when its folder's graph was rebuilt since it last heard from memory. */
export function graphUpdate(cwd: string, since: number): string | null {
  try {
    if (!graphSettings().enabled) return null;
    const t = resolve(cwd);
    const m = readMeta(t.store);
    if (!m || m.status !== "ok" || Date.parse(m.built_at) <= since) return null;
    const d = readDigest(t.store);
    return d ? `Code graph (agent-memory) was rebuilt:\n${d}` : null;
  } catch { return null; }
}

/** A folder of several projects not decided yet (system / workspace / mixed): the question to put next to the user's message,
 *  or null. Kept short; the full list of links comes from `mem graph detect`. */
export function graphKindQuestion(cwd: string, when: "message" | "now" = "message"): string | null {
  try {
    if (!graphSettings().enabled) return null;
    const t = resolve(cwd);
    if (t.kind !== "container" || t.choice) return null;
    // not scanned yet: scan now (reads at most container.scan_files files per part: well under a second for most folders)
    let d = cachedDetect(t.store);
    if (!d) { try { d = runDetect(t.root, t.store); } catch { d = null; } }
    return `Code graph (agent-memory): ${when === "now" ? "next, before other work" : "before you act on this message"}, ask the user one question with AskUserQuestion (don't choose for them): ` +
      `${t.root} is not a git repo and holds ${t.parts.length} projects. Are they one system (related parts, one joined graph), ` +
      "a workspace of separate projects (a map only; each project is graphed where you work in it), or some groups of related parts (mixed)? " +
      (d ? `Put the suggestion first. What memory found:\n${describeDetection(d)}\nRecord the answer with:\n${kindOptions(d)}` :
        "Run `mem graph detect` first: it lists the links found between the parts, a suggestion, and the command for each answer.") +
      "\nThen continue with the user's message.";
  } catch { return null; }
}
