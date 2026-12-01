// Writes data/onshape_std_names.json: every name a feature that imports onshape/std/geometry.fs
// can use. localBuild.js needs it to tell "FS-Lite does not implement this yet" from "this does
// not exist". Render has no copy of the library, so without the list every valid part that used
// a function FS-Lite lacks (qEdgeTopologyFilter, evEdgeCurvatures, ...) was rejected there.
//
//   node scripts/build_std_names.mjs          after `npm run setup` (reads fs_sim/std)
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const STD = path.join(ROOT, "fs_sim", "std");
export const NAMES_FILE = path.join(ROOT, "data", "onshape_std_names.json");

/** Names visible through geometry.fs (follows "export import"); null without fs_sim/std. */
export function visibleStdNames() {
  if (!existsSync(path.join(STD, "geometry.fs"))) return null;
  const seen = new Set();
  const names = new Set();
  const walk = file => {
    const full = path.join(STD, file);
    if (seen.has(file) || !existsSync(full)) return;
    seen.add(file);
    const text = readFileSync(full, "utf8");
    for (const m of text.matchAll(/export\s+(?:function|const|enum|type|predicate|operator)\s+(\w+)/g)) names.add(m[1]);
    for (const m of text.matchAll(/export\s+import\s*\(\s*path\s*:\s*"onshape\/std\/([\w.]+)"/g)) walk(m[1]);
  };
  walk("geometry.fs");
  return [...names].sort();
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const names = visibleStdNames();
  if (!names) { console.error('fs_sim/std is missing: run "npm run setup" first.'); process.exit(1); }
  writeFileSync(NAMES_FILE, `${JSON.stringify({ source: "onshape/std/geometry.fs (MIT, PTC Inc.)", names })}\n`);
  console.log(`wrote ${names.length} names to data/onshape_std_names.json`);
}
