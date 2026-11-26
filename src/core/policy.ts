import fs from "node:fs";
import path from "node:path";
import { loadConfig } from "./config.js";
import { PKG_DIR, inHome } from "./paths.js";

const BUILT_IN = [
  /\bsk-(?:ant-|live-|test-|proj-)?[A-Za-z0-9_-]{20,}/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /\bgh[pousr]_[A-Za-z0-9]{30,}\b/,
  /\bxox[abpr]-[A-Za-z0-9-]{10,}/,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/, // JWT
  /Bearer\s+[A-Za-z0-9._~+/-]{16,}/,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /\b[a-z][a-z0-9+.-]*:\/\/[^\s:/@]+:[^\s@]+@/i,                      // user:pass@host
  /\b(?:api[_-]?key|secret|token|passwd|password|pwd)\b\s*(?:is|:|=)\s*['"]?[^\s'"]{6,}/i,
];

function patterns(): RegExp[] {
  const extra = (loadConfig().policy.block_patterns ?? []).map((p) => new RegExp(p));
  return [...BUILT_IN, ...extra];
}

/** First secret-looking string in the text, or undefined. */
export const findSecret = (text: string) => patterns().map((r) => text.match(r)?.[0]).find(Boolean);

export const redact = (text: string) =>
  patterns().reduce((acc, r) => acc.replace(new RegExp(r.source, r.flags.includes("g") ? r.flags : r.flags + "g"), "[REDACTED]"), text);

/** Error message if a note of this type is missing a required field. */
export function checkFields(type: string, data: Record<string, unknown>): string | undefined {
  const spec = loadConfig().types[type];
  if (!spec) return `unknown type "${type}" (known: ${Object.keys(loadConfig().types).join(", ")})`;
  for (const f of spec.required) if (!String(data[f] ?? "").trim()) return `type "${type}" needs a "${f}"`;
  return undefined;
}

/** The plain-English policy every agent follows (user's copy, or the packaged default). */
export function policyText(): string {
  const file = inHome(loadConfig().policy.file ?? "policy.md");
  return fs.readFileSync(fs.existsSync(file) ? file : path.join(PKG_DIR, "templates", "policy.md"), "utf8").replace(/^<!--[\s\S]*?-->\s*/, "");
}
