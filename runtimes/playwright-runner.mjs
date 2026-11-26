// Playwright runtime for recipes. A recipe script is an ES module:
//   export default async ({ page, inputs, url, artifactsDir }) => anything
// On failure it saves artifacts/failure.html, prints FAILURE_URL and the error, and exits 1.
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

let chromium;
try {
  ({ chromium } = await import("playwright"));
} catch {
  console.error("ERROR: playwright is not installed. Run: npm install -g playwright && npx playwright install chromium");
  process.exit(2);
}

const script = process.argv[2];
const url = process.env.RECIPE_URL;
const artifactsDir = process.env.RECIPE_ARTIFACTS;
const inputs = JSON.parse(process.env.RECIPE_INPUTS || "{}");
fs.mkdirSync(artifactsDir, { recursive: true });

let browser;
try {
  browser = await chromium.launch();
} catch (e) {
  const missing = /Executable doesn't exist/.test(String(e?.message));
  console.error(missing ? "ERROR: the Chromium browser is not downloaded. Run once: npx playwright install chromium" : "ERROR: " + String(e?.message ?? e).split("\n")[0]);
  process.exit(2);
}
const page = await (await browser.newContext({ acceptDownloads: true })).newPage();
page.setDefaultTimeout(Number(process.env.RECIPE_STEP_TIMEOUT_MS || 5000));
let code = 0;
try {
  const mod = await import(pathToFileURL(path.resolve(script)).href + "?t=" + Date.now());
  const r = await mod.default({ page, inputs, url, artifactsDir });
  if (r !== undefined) console.log("RESULT:" + JSON.stringify(r));
} catch (e) {
  code = 1;
  console.error("ERROR: " + String(e?.message ?? e).split("\n").slice(0, 6).join("\n"));
  try {
    console.error("FAILURE_URL:" + page.url());
    fs.writeFileSync(path.join(artifactsDir, "failure.html"), await page.content());
  } catch {}
}
await browser.close();
process.exit(code);
