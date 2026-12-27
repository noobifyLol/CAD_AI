// Regression harness for the Tier-2 plan compiler.
import { dumpFs } from './lib/dumpFs.mjs';
// Run with: npm run test:plan
// Offline part: hand-written plans must compile into validator-clean FeatureScript
// with zero sanitizer changes, and bad plans must produce precise plan-level errors.
// Onshape part (skipped if unconfigured): compiled plans must pass the real compiler.
import dotenv from "dotenv";
dotenv.config();
const { validatePlan, compilePlanToFeatureScript } = await import("../planCompiler.js");
const { validateFeatureScriptStrict } = await import("../ai.js");
const { isOnshapeConfigured, testCompileFeatureScript } = await import("../onshapeClient.js");

let failures = 0;
const nullStep = { plane: null, entities: null, sketch: null, sketches: null, profileSketch: null, pathSketch: null, target: null, tools: null, value: null, count: null, direction: null, filterInnerLoops: null };

const mugPlan = {
  featureName: "plannedMug",
  featureLabel: "Planned Mug",
  reasoning: "Cup body shelled open plus a vertical-plane ring handle unioned on.",
  parameters: [
    { name: "cupRadius", label: "Cup Radius", kind: "length", min: 0.5, default: 1.5, max: 6 },
    { name: "cupHeight", label: "Cup Height", kind: "length", min: 1, default: 3.5, max: 10 },
    { name: "wallThickness", label: "Wall Thickness", kind: "length", min: 0.04, default: 0.12, max: 0.5 },
    { name: "handleRadius", label: "Handle Radius", kind: "length", min: 0.2, default: 0.8, max: 3 },
  ],
  steps: [
    { ...nullStep, op: "sketch", id: "cupSk", plane: "base", entities: [
      { type: "circle", id: "outer", center: [0, 0], radius: "cupRadius", corner1: null, corner2: null, firstVertex: null, sides: null, start: null, mid: null, end: null, points: null },
    ] },
    { ...nullStep, op: "extrude", id: "cupBody", sketch: "cupSk", value: "cupHeight" },
    { ...nullStep, op: "shell", id: "cupShell", target: "cupBody", value: "wallThickness" },
    { ...nullStep, op: "sketch", id: "handleSk", plane: "vertical:cupHeight / 2", entities: [
      { type: "circle", id: "hOuter", center: ["cupRadius", 0], radius: "handleRadius", corner1: null, corner2: null, firstVertex: null, sides: null, start: null, mid: null, end: null, points: null },
      { type: "circle", id: "hInner", center: ["cupRadius", 0], radius: "handleRadius - wallThickness * 1.5", corner1: null, corner2: null, firstVertex: null, sides: null, start: null, mid: null, end: null, points: null },
    ] },
    { ...nullStep, op: "extrude", id: "handleBody", sketch: "handleSk", value: "wallThickness * 1.5", filterInnerLoops: true },
    { ...nullStep, op: "boolean_union", id: "joinHandle", target: "cupBody", tools: ["handleBody"] },
  ],
};

const platePlan = {
  featureName: "plannedPlate",
  featureLabel: "Planned Plate",
  reasoning: "Plate with two subtracted mounting holes and a fillet.",
  parameters: [
    { name: "plateWidth", label: "Plate Width", kind: "length", min: 1, default: 3, max: 12 },
    { name: "plateHeight", label: "Plate Height", kind: "length", min: 1, default: 2, max: 12 },
    { name: "plateThickness", label: "Thickness", kind: "length", min: 0.05, default: 0.25, max: 1 },
    { name: "holeRadius", label: "Hole Radius", kind: "length", min: 0.05, default: 0.125, max: 0.5 },
  ],
  steps: [
    { ...nullStep, op: "sketch", id: "plateSk", plane: "base", entities: [
      { type: "rectangle", id: "plate", corner1: ["-plateWidth / 2", "-plateHeight / 2"], corner2: ["plateWidth / 2", "plateHeight / 2"], center: null, radius: null, firstVertex: null, sides: null, start: null, mid: null, end: null, points: null },
    ] },
    { ...nullStep, op: "extrude", id: "plateBody", sketch: "plateSk", value: "plateThickness" },
    { ...nullStep, op: "sketch", id: "holeSk", plane: "base", entities: [
      { type: "circle", id: "left", center: ["-plateWidth / 2 + holeRadius * 3", 0], radius: "holeRadius", corner1: null, corner2: null, firstVertex: null, sides: null, start: null, mid: null, end: null, points: null },
      { type: "circle", id: "right", center: ["plateWidth / 2 - holeRadius * 3", 0], radius: "holeRadius", corner1: null, corner2: null, firstVertex: null, sides: null, start: null, mid: null, end: null, points: null },
    ] },
    { ...nullStep, op: "extrude", id: "holeTools", sketch: "holeSk", value: "plateThickness" },
    { ...nullStep, op: "boolean_subtract", id: "cutHoles", target: "plateBody", tools: ["holeTools"] },
    { ...nullStep, op: "fillet", id: "soften", target: "plateBody", value: "plateThickness * 0.2" },
  ],
};

const patternPlan = {
  featureName: "plannedHub",
  featureLabel: "Planned Hub",
  reasoning: "Disc with circular-patterned pegs and linear-patterned fins.",
  parameters: [
    { name: "discRadius", label: "Disc Radius", kind: "length", min: 0.5, default: 2, max: 8 },
    { name: "discThickness", label: "Disc Thickness", kind: "length", min: 0.05, default: 0.25, max: 1 },
    { name: "pegRadius", label: "Peg Radius", kind: "length", min: 0.05, default: 0.2, max: 1 },
    { name: "pegCount", label: "Peg Count", kind: "integer", min: 2, default: 6, max: 16 },
  ],
  steps: [
    { ...nullStep, op: "sketch", id: "discSk", plane: "base", entities: [
      { type: "circle", id: "disc", center: [0, 0], radius: "discRadius", corner1: null, corner2: null, firstVertex: null, sides: null, start: null, mid: null, end: null, points: null },
    ] },
    { ...nullStep, op: "extrude", id: "discBody", sketch: "discSk", value: "discThickness" },
    { ...nullStep, op: "sketch", id: "pegSk", plane: "offset:discThickness", entities: [
      { type: "circle", id: "peg", center: ["discRadius * 0.7", 0], radius: "pegRadius", corner1: null, corner2: null, firstVertex: null, sides: null, start: null, mid: null, end: null, points: null },
    ] },
    { ...nullStep, op: "extrude", id: "pegBody", sketch: "pegSk", value: "pegRadius * 2" },
    { ...nullStep, op: "circular_pattern", id: "pegRing", target: "pegBody", count: "pegCount" },
    { ...nullStep, op: "boolean_union", id: "unionAll", target: "discBody", tools: ["pegBody", "pegRing"] },
  ],
};

// Exercises referencing a boolean RESULT downstream (shell + fillet after union) —
// the case a real gpt-oss plan produced and the validator initially rejected.
const postBooleanPlan = {
  featureName: "plannedBin",
  featureLabel: "Planned Bin",
  reasoning: "Two merged blocks, then hollow and soften the combined body.",
  parameters: [
    { name: "binWidth", label: "Bin Width", kind: "length", min: 1, default: 3, max: 12 },
    { name: "binDepth", label: "Bin Depth", kind: "length", min: 1, default: 2, max: 12 },
    { name: "binHeight", label: "Bin Height", kind: "length", min: 0.5, default: 2, max: 12 },
    { name: "wallThickness", label: "Wall", kind: "length", min: 0.04, default: 0.12, max: 0.5 },
  ],
  steps: [
    { ...nullStep, op: "sketch", id: "mainSk", plane: "base", entities: [
      { type: "rectangle", id: "main", corner1: ["-binWidth / 2", "-binDepth / 2"], corner2: ["binWidth / 2", "binDepth / 2"], center: null, radius: null, firstVertex: null, sides: null, start: null, mid: null, end: null, points: null },
    ] },
    { ...nullStep, op: "extrude", id: "mainBody", sketch: "mainSk", value: "binHeight" },
    { ...nullStep, op: "sketch", id: "lipSk", plane: "base", entities: [
      { type: "rectangle", id: "lip", corner1: ["binWidth / 2 - wallThickness", "-binDepth / 2"], corner2: ["binWidth / 2 + binWidth / 4", "binDepth / 2"], center: null, radius: null, firstVertex: null, sides: null, start: null, mid: null, end: null, points: null },
    ] },
    { ...nullStep, op: "extrude", id: "lipBody", sketch: "lipSk", value: "binHeight" },
    { ...nullStep, op: "boolean_union", id: "merged", target: "mainBody", tools: ["lipBody"] },
    { ...nullStep, op: "shell", id: "hollow", target: "merged", value: "wallThickness" },
    { ...nullStep, op: "fillet", id: "soften", target: "merged", value: "wallThickness * 0.4" },
  ],
};

const plans = [["mug", mugPlan], ["plate", platePlan], ["patternHub", patternPlan], ["postBoolean", postBooleanPlan]];
const compiledById = {};
for (const [name, plan] of plans) {
  const planErrors = validatePlan(plan);
  if (planErrors.length) {
    failures += 1;
    console.log(`FAIL plan-valid ${name}:`, planErrors.slice(0, 4).map(e => e.message));
    continue;
  }
  const compiled = compilePlanToFeatureScript(plan);
  dumpFs(`plan_${name}`, compiled.code);
  if (!compiled.ok) { failures += 1; console.log(`FAIL compile ${name}:`, compiled.errors.slice(0, 4)); continue; }
  const strict = validateFeatureScriptStrict(compiled.code);
  const changes = (strict.sanitizerChanges || []).map(change => change.rule);
  if (strict.ok && changes.length === 0) {
    console.log(`PASS offline ${name} (${compiled.code.length} chars)`);
    compiledById[name] = compiled.code;
  } else {
    failures += 1;
    console.log(`FAIL strict ${name} — ok=${strict.ok} changes=${JSON.stringify(changes)}`);
    for (const issue of [...strict.blockingIssues, ...strict.fatalIssues].slice(0, 6)) console.log("   ISSUE:", issue.message, "|", (issue.text || "").slice(0, 80));
  }
}

// Negative tests: plan-level errors must be precise
const badPlan = { ...platePlan, steps: platePlan.steps.map(step => step.id === "cutHoles" ? { ...step, tools: ["doesNotExist"] } : step) };
const badErrors = validatePlan(badPlan);
console.log(badErrors.some(e => /doesNotExist.*not the id of an earlier body/i.test(e.message) || /not the id of an earlier body-producing/.test(e.message))
  ? "PASS negative (dangling body ref caught)"
  : (failures += 1, `FAIL negative: ${JSON.stringify(badErrors.slice(0, 3))}`));

const badExprPlan = { ...mugPlan, steps: mugPlan.steps.map(step => step.id === "cupBody" ? { ...step, value: "cupHeight + hackerFunc()" } : step) };
const exprErrors = validatePlan(badExprPlan);
console.log(exprErrors.some(e => /not a declared parameter|unsupported characters/.test(e.message))
  ? "PASS negative (bad expression caught)"
  : (failures += 1, `FAIL negative expr: ${JSON.stringify(exprErrors.slice(0, 3))}`));

// A blower: a duct and a loft out the side on "side:" planes, joined to the shelled housing by
// the shell step's id. Must be one solid that reaches outerR + ductLen + loftLen along +x.
const ent = e => ({ center: null, radius: null, corner1: null, corner2: null, firstVertex: null, sides: null, start: null, mid: null, end: null, points: null, ...e });
const blowerPlan = { featureName: "blower", featureLabel: "Blower", reasoning: "", parameters: [
  { name: "outerR", label: "R", kind: "length", min: 0.5, default: 1.5, max: 5 }, { name: "h", label: "H", kind: "length", min: 0.5, default: 1.2, max: 6 },
  { name: "wall", label: "W", kind: "length", min: 0.02, default: 0.1, max: 1 }, { name: "ductW", label: "DW", kind: "length", min: 0.2, default: 0.8, max: 3 },
  { name: "ductLen", label: "DL", kind: "length", min: 0.2, default: 1.5, max: 3 }, { name: "loftLen", label: "LL", kind: "length", min: 0.2, default: 1, max: 3 }],
  steps: [
    { ...nullStep, op: "sketch", id: "housingSk", plane: "base", entities: [ent({ type: "circle", id: "c", center: [0, 0], radius: "outerR" })] },
    { ...nullStep, op: "extrude", id: "housing", sketch: "housingSk", value: "h" },
    { ...nullStep, op: "shell", id: "hollow", target: "housing", value: "wall" },
    { ...nullStep, op: "sketch", id: "ductSk", plane: "side:outerR - wall", entities: [ent({ type: "rectangle", id: "r", corner1: ["-ductW / 2", 0], corner2: ["ductW / 2", "h"] })] },
    { ...nullStep, op: "extrude", id: "duct", sketch: "ductSk", value: "ductLen + wall" },
    { ...nullStep, op: "sketch", id: "endSk", plane: "side:outerR + ductLen", entities: [ent({ type: "rectangle", id: "r2", corner1: ["-ductW / 2", 0], corner2: ["ductW / 2", "h"] })] },
    { ...nullStep, op: "sketch", id: "barbSk", plane: "side:outerR + ductLen + loftLen", entities: [ent({ type: "circle", id: "c2", center: [0, "h / 2"], radius: 0.5 })] },
    { ...nullStep, op: "loft", id: "transition", sketches: ["endSk", "barbSk"] },
    { ...nullStep, op: "boolean_union", id: "join", target: "hollow", tools: ["duct", "transition"] },
  ] };
const blowerErrors = validatePlan(blowerPlan);
console.log(blowerErrors.length === 0 ? "PASS side planes and a shell id as a body are accepted" : (failures += 1, `FAIL blower plan: ${JSON.stringify(blowerErrors.slice(0, 3))}`));
const blower = compilePlanToFeatureScript(blowerPlan);
console.log(blower.ok && /plane\(skPlane\.origin \+ skPlane\.x \* \(/.test(blower.code) ? "PASS side plane compiles" : (failures += 1, "FAIL side plane did not compile"));
const { isLocalBuildAvailable, localBuildFeatureScript } = await import("../localBuild.js");
if (blower.ok && isLocalBuildAvailable()) {
  const build = await localBuildFeatureScript(blower.code);
  const reach = build.metrics?.bbox_mm?.[3];
  console.log(build.ok === true && build.metrics?.bodies === 1 && Math.abs(reach - 4 * 25.4) < 0.5
    ? "PASS blower builds as one solid reaching 4 in along +x"
    : (failures += 1, `FAIL blower build: ${JSON.stringify(build.metrics || build.error)}`));
}

// A detailed spec's plan: 17 parameters (3 become numbers), a bound written as "30 / 25.4",
// corners written as [x, y, 0] and [[x, y]]. normalizePlan repairs all of it.
{
  const { normalizePlan } = await import("../planCompiler.js");
  const params = Array.from({ length: 17 }, (_, i) => ({ name: "p" + i, label: "P" + i, kind: "length", min: 0.1, default: i === 3 ? "30 / 25.4" : 1 + i / 10, max: 5 }));
  const manyPlan = normalizePlan({ featureName: "manyParams", featureLabel: "Many Params", parameters: params, steps: [
    { ...nullStep, op: "sketch", id: "sk", plane: "base", entities: [{ type: "rectangle", id: "r", corner1: [0, 0, 0], corner2: [["p0 + p1", "p2"]] }] },
    { ...nullStep, op: "extrude", id: "body", sketch: "sk", value: "p3 + p4 + p5 + p6 + p7 + p8 + p9 + p10 + p11 + p12 + p13 + p14 + p15 + p16 - p16" },
  ] });
  const manyErrors = validatePlan(manyPlan);
  const many = manyErrors.length ? { ok: false } : compilePlanToFeatureScript(manyPlan);
  const manyBuild = many.ok && isLocalBuildAvailable() ? await localBuildFeatureScript(many.code) : null;
  const box = manyBuild?.metrics?.bbox_mm || [];
  console.log(manyPlan.parameters.length === 14 && !manyErrors.length && many.ok && (!manyBuild || (Math.abs(box[3] - 53.34) < 0.01 && Math.abs(box[5] - 624.36) < 0.05))
    ? "PASS a plan with 17 parameters, an arithmetic bound and 3D corners is repaired and builds at the same size"
    : (failures += 1, `FAIL plan repair: ${JSON.stringify(manyErrors.slice(0, 2))} ${JSON.stringify(box)}`));
}

// Parts a request names that the plan has no step for (the NEMA 17 bracket lost its gussets,
// fillets and counterbores); "without a handle" / "no fillets" are not asked for.
{
  const { missingNamedParts } = await import("../planCompiler.js");
  const nema = "NEMA 17 stepper motor L-bracket: 50 x 50 x 4 mm base plate with four counterbored M4 holes, a 50 x 55 x 4 mm upright plate, two triangular gussets between base and upright, 1.5 mm fillets on the outer edges.";
  const stepsOf = ids => ({ steps: ids.map(([op, id]) => ({ op, id })) });
  for (const [prompt, plan, want] of [
    [nema, stepsOf([["sketch", "baseSk"], ["extrude", "base"], ["extrude", "upright"], ["boolean_union", "join"]]), "gussets,fillets,counterbores"],
    [nema, stepsOf([["extrude", "gussetL"], ["fillet", "round"], ["extrude", "cboreCut"]]), ""],
    ["a mug without a handle", stepsOf([["revolve", "body"]]), ""],
    ["a mug with a handle, no fillets", stepsOf([["revolve", "body"]]), "handle"],
    ["a plate with chamfered edges and 4 holes", stepsOf([["extrude", "plate"], ["chamfer", "edges"]]), ""],
  ]) {
    const got = missingNamedParts(prompt, plan).join(",");
    console.log(got === want ? `PASS named parts: "${prompt.slice(0, 40)}" -> [${got}]` : (failures += 1, `FAIL named parts: "${prompt.slice(0, 40)}" gave [${got}], want [${want}]`));
  }
}

// Placed on Front or Right: sketches on raised planes keep the base sketch's x direction (a
// mounting plate's corner holes, sketched on its top face, were turned 90 degrees off the plate),
// and a "corner radius" rounds only the upright corners (rounding every edge of a 5 mm plate with
// a 4 mm radius threw the fillet out whole).
{
  const e = { center: null, radius: null, corner1: null, corner2: null, firstVertex: null, sides: null, start: null, mid: null, end: null, points: null };
  const plan = {
    featureName: "cornerPlate", featureLabel: "Corner Plate", reasoning: "regression",
    parameters: [
      { name: "plateThickness", label: "Plate Thickness", kind: "length", min: 0.05, default: 0.197, max: 1 },
      { name: "cornerRadius", label: "Corner Radius", kind: "length", min: 0.01, default: 0.158, max: 1 },
    ],
    steps: [
      { ...nullStep, op: "sketch", id: "plateSk", plane: "base", entities: [{ ...e, type: "rectangle", id: "plate", corner1: [-2, -1], corner2: [2, 1] }] },
      { ...nullStep, op: "extrude", id: "plateBody", sketch: "plateSk", value: "plateThickness" },
      { ...nullStep, op: "sketch", id: "holeSk", plane: "offset:0 - 0.05", entities: [{ ...e, type: "circle", id: "h1", center: [1.6, 0.6], radius: 0.1 }] },
      { ...nullStep, op: "sketch", id: "earSk", plane: "vertical:0", entities: [{ ...e, type: "circle", id: "ear", center: [0, 0.1], radius: 0.05 }] },
      { ...nullStep, op: "extrude", id: "holeTools", sketch: "holeSk", value: "plateThickness + 0.1" },
      { ...nullStep, op: "boolean_subtract", id: "cutHoles", target: "plateBody", tools: ["holeTools"] },
      { ...nullStep, op: "fillet", id: "plateFillet", target: "plateBody", value: "cornerRadius" },
    ],
  };
  const code = compilePlanToFeatureScript(plan).code || "";
  const twoArgPlanes = (code.match(/= plane\([^;]*\);/g) || []).filter(line => !/WORLD_ORIGIN/.test(line) && line.split(",").length < 3);
  const checks = [
    ["raised and vertical planes give an x direction", twoArgPlanes.length === 0 && /var pl_holeSk = plane\([^;]*, skPlane\.normal, skPlane\.x\);/.test(code) && /var pl_earSk = plane\([^;]*, skPlane\.x, cross\(skPlane\.normal, skPlane\.x\)\);/.test(code)],
    ["a corner radius rounds the upright corners", /opFillet\([^;]*qParallelEdges\([^;]*skPlane\.normal\)/.test(code)],
  ];
  for (const [name, ok] of checks) console.log(ok ? `PASS ${name}` : (failures += 1, `FAIL ${name}`));
}

// Real Onshape compile check
if (isOnshapeConfigured()) {
  for (const [name, code] of Object.entries(compiledById)) {
    const result = await testCompileFeatureScript(code);
    if (result.ok === true) console.log(`PASS onshape ${name}`);
    else if (result.ok === null) console.log(`SKIP onshape ${name} — ${result.skippedReason}`);
    else { failures += 1; console.log(`FAIL onshape ${name}:`, result.errors.slice(0, 4).map(e => e.message)); }
  }
} else {
  console.log("SKIP onshape checks (not configured)");
}

console.log(failures === 0 ? "\nALL PLAN COMPILER CHECKS PASSED" : `\n${failures} CHECK(S) FAILED`);
process.exit(failures === 0 ? 0 : 1);
