// Every plan operation and sketch entity built on Top, Front and Right in both local checkers
// (FS-Lite and the Onshape-library simulator): volumes against hand-worked math, placement relative
// to the chosen plane identical on all three, and the two checkers in agreement.
// Run: npm run test:ops [name regex]. Needs the local test build; takes a few minutes.
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
const ROOT = fileURLToPath(new URL("..", import.meta.url));
const OUT = `${tmpdir()}/cad-ai-plan-ops`;
mkdirSync(OUT, { recursive: true });
const { compilePlanToFeatureScript } = await import("../planCompiler.js");
const { CASES } = await import("./lib/planOpsCases.mjs");
const PLANES = {
  Top: { decl: null, x: [1, 0, 0], y: [0, 1, 0], n: [0, 0, 1] },
  Front: { decl: "plane(WORLD_ORIGIN, vector(0, -1, 0), vector(1, 0, 0))", x: [1, 0, 0], y: [0, 0, 1], n: [0, -1, 0] },
  Right: { decl: "plane(WORLD_ORIGIN, vector(1, 0, 0), vector(0, 1, 0))", x: [0, 1, 0], y: [0, 0, 1], n: [1, 0, 0] },
};
const only = process.argv[2] ? new RegExp(process.argv[2]) : null;
const files = [];
for (const c of CASES) {
  if (only && !only.test(c.name)) continue;
  const compiled = compilePlanToFeatureScript(c.plan);
  if (!compiled.code) { console.log(`COMPILE FAIL ${c.name}: ${JSON.stringify(compiled.errors).slice(0, 300)}`); continue; }
  for (const [p, def] of Object.entries(PLANES)) {
    const code = def.decl ? compiled.code.replace("plane(WORLD_ORIGIN, Z_DIRECTION)", def.decl) : compiled.code;
    const f = `${OUT}/${c.name}__${p}.fs`;
    writeFileSync(f, code);
    files.push({ f, c, p });
  }
}
const py = process.env.FS_SIM_PYTHON || [`${ROOT}/.fsgen/venv/Scripts/python.exe`, `${ROOT}/.fsgen/venv/bin/python`].find(existsSync);
if (!py) { console.log("SKIP plan ops check: needs the local test build (.fsgen/venv, see README)"); process.exit(0); }
const run = args => spawnSync(py, args, { cwd: ROOT, encoding: "utf8", maxBuffer: 1 << 26, env: { ...process.env, PYTHONIOENCODING: "utf-8" } });
const lite = run(["scripts/local_build.py", ...files.map(x => x.f)]).stdout.trim().split("\n").filter(Boolean).map(l => JSON.parse(l));
const simOut = run(["-I", "-c", "import sys,runpy; sys.path.insert(0, '.'); sys.argv=['x']+sys.argv[1:]; runpy.run_path('scripts/sim_batch.py', run_name='__main__')", ...files.map(x => x.f)]);
const sim = simOut.stdout.trim().split("\n").filter(Boolean).map(l => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
if (!sim.length) console.log("SIM ERR", simOut.stderr.slice(-800));
const localBox = (box, def) => { // world bbox (min xyz, max xyz) -> ranges along the plane's x, y, normal
  if (!box) return null;
  return [def.x, def.y, def.n].map(v => { const k = v.findIndex(a => a !== 0), s = v[k]; return s > 0 ? [box[k], box[k + 3]] : [-box[k + 3], -box[k]]; }).map(r => r.map(t => +t.toFixed(3)));
};
const byCase = new Map();
files.forEach((x, i) => {
  const l = lite[i] || {}, s = sim.find(r => r.file === x.f) || {};
  const def = PLANES[x.p];
  const liteBox = l.metrics?.bbox_mm ? l.metrics.bbox_mm.map(v => v / 25.4) : null;
  const row = { p: x.p, liteOk: l.ok, liteErr: l.error ? String(l.error).split("\n")[0].slice(0, 160) : "", liteVol: l.metrics?.volume_mm3 != null ? l.metrics.volume_mm3 / 16387.064 : null, liteNotes: (l.notes || []).map(t => String(t).slice(0, 120)),
    simOk: s.ok, simErr: [...(s.errors || []), ...(s.gaps || [])].join(" | ").slice(0, 160), simWarn: s.warnings || [], simVol: s.volume, parts: s.parts, faces: s.faces, liteLocal: localBox(liteBox, def), simLocal: localBox(s.bbox, def) };
  if (!byCase.has(x.c.name)) byCase.set(x.c.name, { c: x.c, rows: [] });
  byCase.get(x.c.name).rows.push(row);
});
const rel = (a, b) => Math.abs(a - b) / Math.max(1e-9, Math.abs(b));
let bad = 0;
for (const { c, rows } of byCase.values()) {
  const problems = [];
  for (const r of rows) {
    if (r.liteOk === false) problems.push(`${r.p} FS-Lite: ${r.liteErr}`);
    if (!r.simOk) problems.push(`${r.p} simulator: ${r.simErr}`);
    if (r.liteNotes.length) problems.push(`${r.p} FS-Lite note: ${r.liteNotes.join(" / ")}`);
    if (r.simWarn.filter(w => !(c.info && c.info.test(w))).length) problems.push(`${r.p} simulator warning: ${r.simWarn.join(" / ")}`);
    if (c.expect != null && r.simVol != null && rel(r.simVol, c.expect) > 0.003) problems.push(`${r.p} simulator volume ${r.simVol.toFixed(4)} vs math ${c.expect.toFixed(4)}`);
    if (c.expect != null && r.liteVol != null && rel(r.liteVol, c.expect) > 0.003) problems.push(`${r.p} FS-Lite volume ${r.liteVol.toFixed(4)} vs math ${c.expect.toFixed(4)}`);
    if (r.liteVol != null && r.simVol != null && rel(r.liteVol, r.simVol) > 0.003) problems.push(`${r.p} checkers disagree: FS-Lite ${r.liteVol.toFixed(4)} simulator ${r.simVol.toFixed(4)}`);
  }
  const top = rows.find(r => r.p === "Top");
  for (const r of rows) {
    if (r === top) continue;
    for (const key of ["simLocal", "liteLocal"]) if (top[key] && r[key] && JSON.stringify(top[key]) !== JSON.stringify(r[key])) problems.push(`${r.p} ${key === "simLocal" ? "simulator" : "FS-Lite"} placement differs from Top: ${JSON.stringify(r[key])} vs ${JSON.stringify(top[key])}`);
    if (top.simVol != null && r.simVol != null && rel(r.simVol, top.simVol) > 0.001) problems.push(`${r.p} volume differs from Top: ${r.simVol} vs ${top.simVol}`);
  }
  if (problems.length) bad += 1;
  console.log(`${problems.length ? "PROBLEM" : "ok     "} ${c.name.padEnd(32)} vol ${top?.simVol ?? top?.liteVol ?? "?"}${c.expect != null ? ` (math ${c.expect.toFixed(4)})` : ""} parts ${top?.parts} faces ${JSON.stringify(top?.faces)} local ${JSON.stringify(top?.simLocal || top?.liteLocal)}`);
  for (const p of [...new Set(problems)].slice(0, 6)) console.log(`        - ${p}`);
}
console.log(bad ? `\n${bad} of ${byCase.size} PLAN OP CASES FAILED` : `\nALL PLAN OP CHECKS PASSED (${byCase.size} cases x 3 planes, FS-Lite and the simulator)`);
process.exitCode = bad ? 1 : 0;
