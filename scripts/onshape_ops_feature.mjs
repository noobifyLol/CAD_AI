// One FeatureScript feature that builds every plan-operation case (scripts/lib/planOpsCases.mjs)
// on Top, Front and Right, side by side, measures each with evVolume and compares it with the
// hand-worked volume. Pasted into a Feature Studio (or sent with Send to Onshape), the real Onshape
// is the judge: the feature reports "All N builds match" or lists every case that failed or is off.
// Run: node scripts/onshape_ops_feature.mjs [out.fs]
import { writeFileSync } from "node:fs";
import { compilePlanToFeatureScript } from "../planCompiler.js";
import { CASES } from "./lib/planOpsCases.mjs";

const PLANES = [
  ["Top", "vector(0, 0, 1)", "vector(1, 0, 0)"],
  ["Front", "vector(0, -1, 0)", "vector(1, 0, 0)"],
  ["Right", "vector(1, 0, 0)", "vector(0, 1, 0)"],
];
const functions = [];
const calls = [];
CASES.forEach((testCase, index) => {
  const compiled = compilePlanToFeatureScript(testCase.plan);
  if (!compiled.code) throw new Error(`${testCase.name}: ${JSON.stringify(compiled.errors)}`);
  const lines = compiled.code.split("\n");
  const start = lines.findIndex(line => /^\s*: evPlane\(context, \{ "face" : definition.location \}\);/.test(line)) + 1;
  const end = lines.lastIndexOf("    });");
  const defaults = Object.fromEntries(testCase.plan.parameters.map(p => [p.name, p.default]));
  const body = lines.slice(start, end)
    .map(line => line.replace(/^(\s*var (\w+) = )definition\.\w+( \/ inch)?;$/, (_, head, name) => `${head}${defaults[name]};`))
    .join("\n");
  const fn = `case${index}`;
  functions.push(`function ${fn}(context is Context, id is Id, skPlane is Plane)\n{\n${body}\n}`);
  PLANES.forEach(([planeName, normal, x], row) => {
    const sub = `c${index}${planeName}`;
    const origin = `vector(${index % 10 * 7}, ${Math.floor(index / 10) * 7 + row * 25}, 0) * inch`;
    const check = testCase.expect == null ? "" : `
        const v = evVolume(context, { "entities" : qBodyType(qCreatedBy(id + "${sub}", EntityType.BODY), BodyType.SOLID) }) / (inch ^ 3);
        if (abs(v - ${testCase.expect}) > 0.003 * ${testCase.expect})
            failed = failed ~ "${testCase.name}/${planeName} volume " ~ roundToPrecision(v, 4) ~ " (math ${Number(testCase.expect.toFixed(4))}); ";`;
    calls.push(`    try
    {
        ${fn}(context, id + "${sub}", plane(${origin}, ${normal}, ${x}));${check}
    }
    catch (error)
    {
        failed = failed ~ "${testCase.name}/${planeName} failed; ";
    }`);
  });
});
const total = CASES.length * PLANES.length;
const code = `FeatureScript 2931;
import(path : "onshape/std/geometry.fs", version : "2931.0");

// Every CAD AI plan operation on Top (front row), Front and Right (back rows); see scripts/onshape_ops_feature.mjs.
${functions.join("\n\n")}

annotation { "Feature Type Name" : "CAD AI operations test" }
export const cadAiOperationsTest = defineFeature(function(context is Context, id is Id, definition is map)
    precondition
    {
    }
    {
    var failed = "";
${calls.join("\n")}
    if (failed == "")
        reportFeatureInfo(context, id, "All ${total} builds match the expected volumes.");
    else
        reportFeatureWarning(context, id, failed);
    });
`;
const out = process.argv[2] || "outputs/cad_ai_operations_test.fs";
writeFileSync(out, code);
console.log(`${out}: ${CASES.length} cases x ${PLANES.length} planes, ${code.length} characters`);
