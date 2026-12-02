// Regressions for problems found by running prompts on the live site (December 2026).
// Offline; no API keys. The build checks at the end run only where .fsgen is installed.
// Run with: npm run test:live-findings
import { existsSync, readFileSync } from 'node:fs';
import { visibleStdNames } from './build_std_names.mjs';

const { fixArrayJoins, gearSizesFromPrompt, missingSlantFeedback, namesSeveralParts } = await import('../ai.js');
const { interpret, isLocalBuildAvailable, localBuildFeatureScript } = await import('../localBuild.js');
const { resolveKitIds } = await import('../partKit.js');

let failures = 0;
const check = (name, ok, detail = '') => {
  if (!ok) failures += 1;
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${ok ? '' : `  ${detail}`}`);
};

// 1) A function FS-Lite lacks is a checker gap, not a broken part, with or without fs_sim/std.
const verdict = name => interpret({ ok: false, error: `line 1:1: Variable ${name} not found.` });
check('evEdgeCurvatures is a checker gap', verdict('evEdgeCurvatures').ok === null && verdict('evEdgeCurvatures').unsupported === 'evEdgeCurvatures');
check('rotate (not visible through geometry.fs) is a real error', verdict('rotate').ok === false);
check('an invented function is a real error', verdict('parallelPlane').ok === false);
const shipped = JSON.parse(readFileSync(new URL('../data/onshape_std_names.json', import.meta.url), 'utf8')).names;
const current = visibleStdNames();
check('shipped name list matches the installed library', !current || JSON.stringify(current) === JSON.stringify(shipped), 'run: node scripts/build_std_names.mjs');

// 2) "with a hub and an axle hole" describes one object.
for (const [prompt, want] of [
  ['A wheel with 6 spokes, with a hub and an axle hole', false],
  ['A birdhouse with a sloped roof, a round entrance hole and a perch under the hole', false],
  ['a table and a chair', true],
  ['a nut and a bolt', true],
  ['two gears meshing', true],
]) check(`${want ? 'several parts' : 'one part'}: "${prompt}"`, namesSeveralParts(prompt) === want);

// 3) Names that stand for no body.
const moved = resolveKitIds('opTransform(context, id + "armPos", { "bodies" : qCreatedBy(id + "arm", EntityType.BODY), "transform" : t });\nkitMerge(context, id + "L", [id + "base", id + "armPos"]);').code;
check('a moved body is merged under its own id', moved.includes('[id + "base", id + "arm"]'), moved);
const seeded = resolveKitIds('opPattern(context, id + "spokes", { "entities" : qCreatedBy(id + "spoke", EntityType.BODY), "transforms" : t, "instanceNames" : n });\nopBoolean(context, id + "u", { "tools" : qUnion([qCreatedBy(id + "rim", EntityType.BODY), qCreatedBy(id + "spokes", EntityType.BODY)]), "operationType" : BooleanOperationType.UNION });').code;
check('a union of a pattern includes the body it copied', seeded.includes('qCreatedBy(id + "spoke", EntityType.BODY)]'), seeded);

// 4) Array joins.
for (const [from, to] of [
  ['ribs = ribs + [id + "a"];', 'ribs = concatenateArrays([ribs, [id + "a"]]);'],
  ['ribs += [x[0], y];', 'ribs = concatenateArrays([ribs, [x[0], y]]);'],
  ['var all = concatenateArrays(a, [b, c]);', 'var all = concatenateArrays([a, [b, c]]);'],
  ['var all = concatenateArrays([a, b]);', 'var all = concatenateArrays([a, b]);'],
  ['total = total + sizes[0];', 'total = total + sizes[0];'],
]) check(`array join: ${from}`, fixArrayJoins(from) === to, fixArrayJoins(from));

// 5) Gear sizes the prompt states.
const gear = gearSizesFromPrompt('Spur gear with 24 teeth, module 2, 10 mm thick, with an 8 mm bore', { radiusInches: 1 });
check('module 2 x 24 teeth = 24 mm pitch radius', Math.abs(gear.pitchRadius * 25.4 - 24) < 1e-9 && Math.abs(gear.depthInches * 25.4 - 10) < 1e-9, JSON.stringify(gear));
check('no module stated: pitch radius is left to the prompt reader', gearSizesFromPrompt('a 2 inch diameter gear with 30 teeth').pitchRadius === undefined);

// 6) Something asked for as sloped has to slope.
const flat = { metrics: { slanted_faces: 0 } };
check('flat "sloped roof" is flagged', Boolean(missingSlantFeedback('a birdhouse with a sloped roof', flat)));
check('a slanted part is not flagged', missingSlantFeedback('a birdhouse with a sloped roof', { metrics: { slanted_faces: 2 } }) === null);
check('a checker that does not report slant is not held against the part', missingSlantFeedback('a sloped roof', { metrics: {} }) === null);
check('"right-angled bracket" does not ask for a slant', missingSlantFeedback('a right-angled bracket', flat) === null);

// 7) Build checks (need .fsgen).
if (isLocalBuildAvailable() && existsSync(new URL('../.fsgen', import.meta.url))) {
  const bracket = await localBuildFeatureScript(readFileSync(new URL('../data/fs_examples/l_bracket_fillet_chamfer.fs', import.meta.url), 'utf8'));
  check('FS-Lite builds a part that uses qEdgeTopologyFilter', bracket.ok === true && bracket.metrics?.bodies === 1, bracket.error || bracket.skippedReason);
  const box = (lip) => `FeatureScript 2931;
import(path : "onshape/std/geometry.fs", version : "2931.0");
annotation { "Feature Type Name" : "Box" }
export const box = defineFeature(function(context is Context, id is Id, definition is map)
    precondition { }
    {
        fCuboid(context, id + "outer", { "corner1" : vector(-2, -2, 0) * inch, "corner2" : vector(2, 2, 2) * inch });
        fCuboid(context, id + "inner", { "corner1" : vector(-1.8, -1.8, 0.2) * inch, "corner2" : vector(1.8, 1.8, ${lip ? '1.8' : '3'}) * inch });
        opBoolean(context, id + "cut", { "tools" : qCreatedBy(id + "inner", EntityType.BODY), "targets" : qCreatedBy(id + "outer", EntityType.BODY), "operationType" : BooleanOperationType.SUBTRACTION });
    });
`;
  const sealed = await localBuildFeatureScript(box(true));
  const open = await localBuildFeatureScript(box(false));
  check('a sealed box is flagged', (sealed.notes || []).some(note => /sealed on every side/.test(note)), JSON.stringify(sealed));
  check('an open box is not flagged', open.ok === true && !(open.notes || []).some(note => /sealed/.test(note)), JSON.stringify(open));
  // A piece floating above the base: the note says which piece and how far to lower it.
  const floating = await localBuildFeatureScript(`FeatureScript 2931;
import(path : "onshape/std/geometry.fs", version : "2931.0");
annotation { "Feature Type Name" : "Gap" }
export const gap = defineFeature(function(context is Context, id is Id, definition is map)
    precondition { }
    {
        fCuboid(context, id + "base", { "corner1" : vector(-2, -2, 0) * inch, "corner2" : vector(2, 2, 0.2) * inch });
        fCuboid(context, id + "cradle", { "corner1" : vector(-1, -1, 0.5) * inch, "corner2" : vector(1, 1, 2) * inch });
        opBoolean(context, id + "join", { "tools" : qUnion([qCreatedBy(id + "base", EntityType.BODY), qCreatedBy(id + "cradle", EntityType.BODY)]), "operationType" : BooleanOperationType.UNION });
    });
`);
  check('a floating piece is named with how far to lower it', (floating.notes || []).some(note => /"cradle" touches nothing: its bottom is 0\.3 in above the top of "base": lower it by 0\.32 in/.test(note)), JSON.stringify(floating.notes));
} else {
  console.log('SKIP build checks (.fsgen not installed: npm run setup)');
}

if (failures) { console.log(`\n${failures} LIVE FINDINGS CHECK(S) FAILED`); process.exit(1); }
console.log('\nALL LIVE FINDINGS CHECKS PASSED');
process.exit(0);
