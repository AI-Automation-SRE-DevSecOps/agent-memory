import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { PKG_DIR, inHome, memHome, nodePath } from "../core/paths.js";

/** Runs `mem <args>` on a cron schedule: launchd on macOS, crontab on Linux. */
const CLI = () => path.join(PKG_DIR, "dist", "cli.js");
const plist = (label: string) => path.join(os.homedir(), "Library", "LaunchAgents", `${label}.plist`);

/** "m h dom mon dow" (numbers, *, comma lists) -> launchd StartCalendarInterval entries. */
export function cronToLaunchd(cron: string): Record<string, number>[] {
  const f = cron.trim().split(/\s+/);
  if (f.length !== 5) throw new Error(`bad cron "${cron}" (need 5 fields: minute hour day month weekday)`);
  const keys = ["Minute", "Hour", "Day", "Month", "Weekday"];
  let out: Record<string, number>[] = [{}];
  f.forEach((field, i) => {
    if (field === "*") return;
    if (!/^\d+(,\d+)*$/.test(field)) throw new Error(`cron field "${field}" not supported on macOS (use numbers, * or lists like 1,15)`);
    const vals = field.split(",").map(Number);
    out = out.flatMap((o) => vals.map((v) => ({ ...o, [keys[i]]: v })));
  });
  return out;
}

const xml = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;");

/** The launchd job file (also used by tests to check it is valid). */
export function launchdPlist(label: string, cron: string, args: string[]) {
  const log = inHome(".logs", `${label}.log`);
  const prog = [nodePath(), CLI(), ...args];
  const cal = cronToLaunchd(cron).map((d) => `<dict>${Object.entries(d).map(([k, v]) => `<key>${k}</key><integer>${v}</integer>`).join("")}</dict>`).join("");
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>Label</key><string>${label}</string>
<key>ProgramArguments</key><array>${prog.map((a) => `<string>${xml(a)}</string>`).join("")}</array>
<key>EnvironmentVariables</key><dict><key>MEM_HOME</key><string>${xml(memHome())}</string><key>PATH</key><string>${xml(process.env.PATH ?? "")}</string></dict>
<key>StartCalendarInterval</key><array>${cal}</array>
<key>StandardOutPath</key><string>${xml(log)}</string><key>StandardErrorPath</key><string>${xml(log)}</string>
</dict></plist>
`;
}

export function installJob(label: string, cron: string, args: string[]) {
  fs.mkdirSync(inHome(".logs"), { recursive: true });
  const log = inHome(".logs", `${label}.log`);
  const prog = [nodePath(), CLI(), ...args];
  if (process.platform === "darwin") {
    fs.mkdirSync(path.dirname(plist(label)), { recursive: true });
    fs.writeFileSync(plist(label), launchdPlist(label, cron, args));
    const uid = String(process.getuid?.() ?? "");
    spawnSync("launchctl", ["bootout", `gui/${uid}/${label}`], { stdio: "ignore" });
    const r = spawnSync("launchctl", ["bootstrap", `gui/${uid}`, plist(label)], { encoding: "utf8" });
    if (r.status !== 0) throw new Error(`launchctl bootstrap failed: ${r.stderr}`);
    return `launchd ${label} (${cron})`;
  }
  if (process.platform === "linux") {
    const q = (s: string) => `'${s.replace(/'/g, "'\\''")}'`;
    const line = `${cron} MEM_HOME=${q(memHome())} ${prog.map(q).join(" ")} >> ${q(log)} 2>&1 # agent-memory:${label}`;
    const cur = (spawnSync("crontab", ["-l"], { encoding: "utf8" }).stdout ?? "").split("\n").filter((l) => l && !l.endsWith(`# agent-memory:${label}`));
    execFileSync("crontab", ["-"], { input: [...cur, line, ""].join("\n") });
    return `crontab ${label} (${cron})`;
  }
  throw new Error(`scheduling is not supported on ${process.platform}; run "mem cron" yourself on a schedule`);
}

export function removeJob(label: string) {
  if (process.platform === "darwin") {
    spawnSync("launchctl", ["bootout", `gui/${process.getuid?.()}/${label}`], { stdio: "ignore" });
    fs.rmSync(plist(label), { force: true });
  } else if (process.platform === "linux") {
    const cur = (spawnSync("crontab", ["-l"], { encoding: "utf8" }).stdout ?? "").split("\n").filter((l) => l && !l.endsWith(`# agent-memory:${label}`));
    execFileSync("crontab", ["-"], { input: cur.join("\n") + "\n" });
  }
}
