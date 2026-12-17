// Builds every converted ai-cad part (scripts/cq_to_fs/build_aicad_parts.py output) in the
// local FS-Lite build and packs the ones that match CadQuery into data/aicad_fs.json.gz, which
// benchcadParts.js serves next to the BenchCAD parts.
//   node scripts/cq_to_fs/pack_aicad_parts.mjs <dir>
// A part passes when it is one body, its volume is within 1.5 % and its size within 0.5 mm.
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { localBuildFeatureScript } from "../../localBuild.js";

const dir = process.argv[2];
const index = JSON.parse(readFileSync(join(dir, "index.json"), "utf8"));
const parts = [];
for (const [family, entry] of Object.entries(index)) {
  if (!entry.file) {
    console.log(`${family}: not converted (${entry.error})`);
    continue;
  }
  const code = readFileSync(join(dir, entry.file), "utf8").replace(/\r\n/g, "\n");
  const built = await localBuildFeatureScript(code);
  const m = built.metrics || {};
  const b = m.bbox_mm || [];
  const size = [b[3] - b[0], b[4] - b[1], b[5] - b[2]].sort((x, y) => x - y);
  const want = [...entry.size_mm].sort((x, y) => x - y);
  const volErr = built.ok ? Math.abs(m.volume_mm3 - entry.volume_mm3) / entry.volume_mm3 : 1;
  const sizeErr = built.ok ? Math.max(...size.map((s, k) => Math.abs(s - want[k]))) : Infinity;
  const pass = built.ok && m.bodies === 1 && entry.solids === 1 && volErr <= 0.015 && sizeErr <= 0.5;
  console.log(`${family.padEnd(20)} ${pass ? "pass" : "FAIL"}  volume ${(volErr * 100).toFixed(2)}% off, size ${sizeErr.toFixed(2)} mm off, bodies ${m.bodies}${built.ok ? "" : `, ${String(built.error).slice(0, 120)}`}`);
  if (pass) parts.push({ family, variant: "ai-cad", label: entry.label, what: entry.what, source: entry.source, ops: entry.ops, code });
}
const out = new URL("../../data/aicad_fs.json.gz", import.meta.url);
writeFileSync(out, gzipSync(JSON.stringify({
  source: "ai-cad example projects (Apache-2.0, https://github.com/ai-cad-labs/ai-cad-example-projects, see data/aicad_examples/NOTICE), converted from CadQuery by scripts/cq_to_fs; every part matches CadQuery's volume within 1.5 % in the FS-Lite build",
  parts,
})));
console.log(`${parts.length} parts packed into data/aicad_fs.json.gz`);
process.exit(0);
