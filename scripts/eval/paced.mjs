// Batch test against a site that rate-limits (the live site allows 12 requests per 10 minutes):
// one request at a time, at least <gapSeconds> apart. Saves each part (.fs) and a summary (.json).
//   node scripts/eval/paced.mjs <outDir> <siteUrl> <gapSeconds> "prompt one | prompt two | ..."
// Then: node scripts/eval/check.mjs <outDir>, and scripts/eval/contact_sheet.py for pictures.
import { mkdirSync, writeFileSync } from "node:fs";

const [outDir, base, gap, ...rest] = process.argv.slice(2);
const prompts = rest.join(" ").split("|").map(s => s.trim()).filter(Boolean);
const gapMs = Math.max(0, Number(gap) || 55) * 1000;
mkdirSync(outDir, { recursive: true });
let lastStart = 0;
for (let i = 0; i < prompts.length; i += 1) {
  const wait = lastStart + gapMs - Date.now();
  if (wait > 0) await new Promise(resolve => setTimeout(resolve, wait));
  lastStart = Date.now();
  const prompt = prompts[i];
  const stem = `${outDir}/${String(i).padStart(2, "0")}_${prompt.replace(/[^A-Za-z0-9]+/g, "_").slice(0, 28)}`;
  let line;
  try {
    const response = await fetch(`${base}/generate`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ prompt }), signal: AbortSignal.timeout(420000) });
    const data = await response.json();
    const code = data.featureScript || data.code || "";
    if (code) writeFileSync(`${stem}.fs`, code);
    writeFileSync(`${stem}.json`, JSON.stringify({ prompt, status: response.status, mode: data.generationMode, warnings: data.warnings, error: data.error }, null, 1));
    line = `${response.status} ${data.generationMode || String(data.error || "").slice(0, 60)}`;
  } catch (err) {
    line = `error ${err.message}`;
  }
  console.log(`${String(i).padStart(2)} ${Math.round((Date.now() - lastStart) / 1000)}s ${line}  ${prompt}`);
}
