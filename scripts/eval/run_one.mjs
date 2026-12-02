// One prompt through the full generator, without the web server, printing the log:
//   node scripts/eval/run_one.mjs "a phone stand" [out.fs] > log.txt
import { writeFileSync } from "node:fs";
import dotenv from "dotenv";
dotenv.config();
const { generateFeatureScript } = await import("../../ai.js");
const [prompt, out] = process.argv.slice(2);
const started = Date.now();
const result = await generateFeatureScript(prompt, {});
if (out && result.code) writeFileSync(out, result.code);
console.log(`\nRESULT mode=${result.generationMode} level=${result.completionLevel} seconds=${Math.round((Date.now() - started) / 1000)} code=${result.code ? result.code.length : 0}`);
for (const warning of result.warnings || []) console.log(`WARNING ${String(warning).slice(0, 300)}`);
process.exit(0);
