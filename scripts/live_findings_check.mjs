// Regressions for problems found by running prompts on the live site (December 2026).
// Offline; no API keys. The build checks at the end run only where .fsgen is installed.
// Run with: npm run test:live-findings
import { existsSync, readFileSync } from 'node:fs';
import { visibleStdNames } from './build_std_names.mjs';

const { fixArrayJoins, flipMissedCutters, gearSizesFromPrompt, looksLikeEditRequest, missingSlantFeedback, namesSeveralParts, parseLenientJson, statedHeightFeedback, plainCuratedExample, countStatedSizes, statedOverallFeedback, scaleStandardPartToPrompt, briefOverallInches, proportionsClash, isFlatSlab, unusedDialogParams } = await import('../ai.js');
const { autoFixCallKeys, autoFixRuntimeTypes, autoFixUnitAliases } = await import('../featureScriptGeometry.js');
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

// 7) A new part described in full is not an edit of the last part, even when it says "this duct".
const blower = 'Create a 3D CAD model of a centrifugal blower fan shroud with a tangential outlet. Main housing: A hollow cylindrical volute with an outer diameter of 80mm, height of 30mm, and wall thickness of 2.5mm. Leave the bottom open and cut a 40mm circular air intake hole centered on the top face. Outlet duct: Extrude a tangential rectangular outlet nozzle from the side of the cylinder (30mm tall x 20mm wide, 2.5mm wall thickness) extending 40mm outward. Loft the end of this rectangular duct smoothly over a 25mm distance into a circular hose barb with a 25mm outer diameter.';
for (const [prompt, want] of [
  [blower, false],
  ['Design a phone stand that holds the phone at 60 degrees, with a slot for the cable that is 10mm wide', false],
  ['make a vase that is taller than it is wide', false],
  ['make me a spur gear', false],
  ['give me a coffee mug', false],
  ['A mounting plate 100 x 60 x 5 mm with four 5 mm holes 8 mm in from each corner and a 30 mm hole in the middle. The middle hole has a 2 mm chamfer and this plate has rounded corners with a 6 mm radius so it is safer to handle.', false],
  ['make it taller', true],
  ['make the walls thicker', true],
  ['add a handle', true],
  ['make a hole in the top', true],
  ['create two slots in the base', true],
  ['give it a 2 mm fillet', true],
  ['make another one but twice as tall', true],
  ['bigger', true],
  ['same thing but with 6 holes instead', true],
  ['create a new part like the previous part but with a lid', true],
]) check(`${want ? 'edit' : 'new part'}: "${prompt.slice(0, 70)}"`, looksLikeEditRequest(prompt) === want);

// 8) Calls written with the wrong keys ("missing required parameter").
const keyFix = src => autoFixCallKeys(src).code;
const rectCenter = keyFix('skRectangle(sk, "duct", { "center" : vector(0, 0) * mm, "width" : 20 * mm, "height" : 30 * mm });');
check('skRectangle center/width/height -> corners', /"firstCorner" : \(vector\(0, 0\) \* mm\) - vector\(\(20 \* mm\) \/ 2, \(30 \* mm\) \/ 2\)/.test(rectCenter) && /"secondCorner"/.test(rectCenter), rectCenter);
const rectCorners = keyFix('skRectangle(sk, "r", { "corner1" : vector(0, 0) * mm, "corner2" : vector(5, 5) * mm });');
check('skRectangle corner1/corner2 -> firstCorner/secondCorner', rectCorners === 'skRectangle(sk, "r", { "firstCorner" : vector(0, 0) * mm, "secondCorner" : vector(5, 5) * mm });', rectCorners);
const rectSize = keyFix('skRectangle(sk, "r", { "width" : w, "height" : h });');
check('skRectangle width/height alone is centered', rectSize.includes('"firstCorner" : vector(-(w) / 2, -(h) / 2)'), rectSize);
const rectOk = 'skRectangle(sk, "r", { "firstCorner" : a, "secondCorner" : b });';
check('a correct skRectangle is left alone', keyFix(rectOk) === rectOk);
const cyl = keyFix('opCylinder(context, id + "boss", { "center" : vector(0, 0, 0) * mm, "height" : 30 * mm, "diameter" : 80 * mm });');
check('opCylinder center/height/diameter -> fCylinder', cyl === 'fCylinder(context, id + "boss", { "bottomCenter" : vector(0, 0, 0) * mm, "topCenter" : (vector(0, 0, 0) * mm) + (vector(0, 0, 1)) * (30 * mm), "radius" : (80 * mm) / 2 });', cyl);
const circ = keyFix('skCircle(sk, "c", { "centre" : vector(1, 2) * mm, "diameter" : 25 * mm });');
check('skCircle centre/diameter -> center/radius', circ === 'skCircle(sk, "c", { "center" : vector(1, 2) * mm, "radius" : (25 * mm) / 2 });', circ);
const cylOk = 'fCylinder(context, id + "c", { "bottomCenter" : a, "topCenter" : b, "radius" : r });';
check('a correct fCylinder is left alone', keyFix(cylOk) === cylOk);

const unitFix = src => autoFixUnitAliases(src).code;
check('(mm) in a bound spec -> (millimeter)', unitFix('isLength(definition.d, { (mm) : [20, 80, 200] } as LengthBoundSpec);') === 'isLength(definition.d, { (millimeter) : [20, 80, 200] } as LengthBoundSpec);');
check('(in) in a bound spec -> (inch)', unitFix('isLength(definition.d, { (in) : [1, 2, 3] } as LengthBoundSpec);').includes('{ (inch) :'));
check('5 * mm and 30 * deg -> real units', unitFix('var r = 5 * mm; var a = 30 * deg;') === 'var r = 5 * millimeter; var a = 30 * degree;');
check('a declared mm is left alone', unitFix('var mm = millimeter;\nvar r = 5 * mm;') === 'var mm = millimeter;\nvar r = 5 * mm;');
check('strings, comments and for-in loops are left alone', unitFix('// 5 mm wall\nvar s = "mm"; for (var p in pts) { }') === '// 5 mm wall\nvar s = "mm"; for (var p in pts) { }');

// 9) Build plans: a cutter extruded away from the part is turned around; arithmetic and cut-off
//    answers are still read.
const cutPlan = { steps: [
  { op: 'sketch', id: 'bodySk', plane: 'base' }, { op: 'extrude', id: 'body', sketch: 'bodySk', value: 'h' },
  { op: 'sketch', id: 'holeSk', plane: 'offset:h' }, { op: 'extrude', id: 'holeCut', sketch: 'holeSk', value: 'wall + 0.1' },
  { op: 'boolean_subtract', id: 'cutIntake', target: 'body', tools: ['holeCut'] }] };
const flippedPlan = flipMissedCutters(cutPlan, 'opBoolean "cutIntake" (SUBTRACTION) removed no material: its tool bodies do not overlap');
check('a missed cutter moves back by its depth', flippedPlan?.steps[2].plane === 'offset:(h) - (wall + 0.1)' && flippedPlan.steps[0].plane === 'base', JSON.stringify(flippedPlan?.steps));
check('no note, no change', flipMissedCutters(cutPlan, '') === null);
check('80 / 25.4 in a plan is read as a number', parseLenientJson('{"default": 80 / 25.4, "s": "1 / 2"}')?.default === 3.149606);
{
  const repeated = parseLenientJson('{"steps": [{"entities": [{"type": "rectangle", "corner1": ["-w/2", "-w/2"], "corner2": ["w/2", "w/2"], "radius": null, "corner1": null, "corner2": null, "note": "a, \\"b\\"", "points": null}]}], "x": {"corner1": null}}');
  const entity = repeated?.steps?.[0]?.entities?.[0];
  check('a key repeated as null after its value keeps the value (NEMA 17 plan, 2026-12-17)', JSON.stringify(entity?.corner1) === '["-w/2","-w/2"]' && JSON.stringify(entity?.corner2) === '["w/2","w/2"]' && entity?.radius === null && entity?.note === 'a, "b"' && repeated?.x?.corner1 === null, JSON.stringify(repeated));
}
{
  // Free-model candidates, 2026-12-17: arrays joined with +, an Id plus a number, a plane at plain numbers.
  check('arrays joined with + inside a call become concatenateArrays', fixArrayJoins('var all = qUnion(baseIds + [qCreatedBy(id + "pilot", EntityType.BODY)] + m3Ids);') === 'var all = qUnion(concatenateArrays([baseIds, [qCreatedBy(id + "pilot", EntityType.BODY)], m3Ids]));');
  check('a sum of names (maybe numbers) is left alone', fixArrayJoins('var n = a + b;\nvar s = [1, 2][0] + 3;') === 'var n = a + b;\nvar s = [1, 2][0] + 3;');
  const runtime = autoFixRuntimeTypes('kitCylinder(context, id + ("baseHole" ~ sx) + sy, p, 1, 2);\nopExtrude(context, id + ("rib" ~ i) + "cut", {});\nvar a = plane(vector(0, 0, 0), Z_DIRECTION);\nvar c = plane(vector(0, 0, 2.5), Z_DIRECTION);\nvar d = plane(vector(0, 0, 1) * inch, Z_DIRECTION);').code;
  check('id + ("name" ~ a) + b joins b into the name', runtime.includes('id + ("baseHole" ~ sx ~ sy)') && runtime.includes('id + ("rib" ~ i) + "cut"'), runtime);
  check('a plane at plain numbers gets a unit', runtime.includes('plane(WORLD_ORIGIN, Z_DIRECTION)') && runtime.includes('plane(vector(0, 0, 2.5) * inch, Z_DIRECTION)') && runtime.includes('plane(vector(0, 0, 1) * inch, Z_DIRECTION)'), runtime);
}
check('a plan cut off mid-step keeps its complete steps', parseLenientJson('{"steps": [{"op": "sketch", "id": "a"}, {"op": "extrude", "va')?.steps?.length === 1);

// 10) A stated height the part falls far short of: the NEMA 17 bracket's upright plate was laid
//     flat on the base (11.5 mm tall, hole "at Z = 30 mm").
{
  const tall = h => ({ metrics: { bbox_mm: [0, 0, 0, 50, 50, h] } });
  const nema = 'a 50 x 50 x 4 mm base plate, a 50 x 55 x 4 mm upright plate with a 22.5 mm pilot hole at Z = 30 mm';
  const volute = 'a hollow cylindrical volute with an outer diameter of 80mm, height of 30mm';
  for (const [prompt, height, flagged] of [[nema, 11.5, true], [nema, 55, false], ['a vase 20 cm tall', 60, true], ['a vase 20 cm tall', 200, false],
    [volute, 5, true], [volute, 35, false], ['a 3 inch tall pen holder', 30, true], ['a 3 inch tall pen holder', 70, false], ['a hex nut', 5, false], ['a gear 10 mm thick with 20 teeth', 10, false]]) {
    check(`stated height: "${prompt.slice(-34)}" at ${height} mm ${flagged ? 'is flagged' : 'is fine'}`, Boolean(statedHeightFeedback(prompt, tall(height))) === flagged);
  }
}

// 11) Build checks (need .fsgen).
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

// 2026-12-26: "headphones" returned the Headphone Stand; "120 x 80 x 6 mm" counted as one size and
// the plate came out at the worked example's 5 x 4 x 0.5 in.
check('"headphones" is not the Headphone Stand', plainCuratedExample('headphones') === null);
check('"a headphone stand" is still the Headphone Stand', plainCuratedExample('a headphone stand')?.title === 'Headphone Stand');
check('"a speaker" is still the Speaker', plainCuratedExample('a speaker')?.title === 'Speaker');
check('"120 x 80 x 6 mm" counts as three sizes', countStatedSizes('plate 120 x 80 x 6 mm, four 6 mm holes') === 4);
check('a plate built at the example size is sent back', /asks for 120 x 80 x 6 mm/.test(statedOverallFeedback('plate 120 x 80 x 6 mm', { metrics: { bbox_mm: [0, 0, 0, 127, 101.6, 12.7] } }) || ''));
check('a plate at the asked size passes', statedOverallFeedback('plate 120 x 80 x 6 mm', { metrics: { bbox_mm: [0, 0, 0, 120, 80, 6] } }) === null);

// 2026-12-26: "an L bracket with 50 mm arms, 5 mm thick" put the 5 mm on the leg HEIGHT (the
// example then refused to build) and ignored the 50 mm arms.
{
  const { applyPromptToExample } = await import('../promptDimensions.js');
  const bracket = `isLength(definition.legLength, { (inch) : [0.5, 2.0, 12.0] } as LengthBoundSpec);
isLength(definition.legHeight, { (inch) : [0.5, 2.0, 12.0] } as LengthBoundSpec);
isLength(definition.legThickness, { (inch) : [0.05, 0.25, 1.0] } as LengthBoundSpec);
isLength(definition.bracketWidth, { (inch) : [0.25, 1.5, 12.0] } as LengthBoundSpec);`;
  const applied = Object.fromEntries(applyPromptToExample(bracket, 'an L bracket with 50 mm arms, 5 mm thick, two 5 mm holes on each arm').applied.map(a => [a.name, a.value]));
  check('"5 mm thick" is the leg thickness', Math.abs(applied.legThickness - 0.1969) < 1e-3, JSON.stringify(applied));
  check('"50 mm arms" sets both legs', Math.abs(applied.legLength - 1.969) < 1e-3 && Math.abs(applied.legHeight - 1.969) < 1e-3, JSON.stringify(applied));
}

// 2026-12-26: "a pulley wheel 60 mm diameter" returned the BenchCAD pulley at its original 250 mm.
{
  const part = `FeatureScript 2931;
import(path : "onshape/std/geometry.fs", version : "2931.0");
annotation { "Feature Type Name" : "Disc" }
export const discPart = defineFeature(function(context is Context, id is Id, definition is map)
    precondition
    {
        annotation { "Name" : "Scale (%)" }
        isInteger(definition.scale, { (unitless) : [10, 100, 1000] } as IntegerBoundSpec);
    }
    {
        var u = definition.scale / 100 * millimeter;
        fCylinder(context, id + "disc", { "topCenter" : vector(0, 0, 10) * u, "bottomCenter" : vector(0, 0, 0) * u, "radius" : 125 * u });
    });`;
  const fakeBuild = { ok: true, metrics: { bbox_mm: [-125, -125, 0, 125, 125, 10] } };
  const scaled = await scaleStandardPartToPrompt(part, 'a pulley wheel 60 mm diameter with a 8 mm bore', fakeBuild);
  check('a 60 mm pulley scales the 250 mm part to 24 %', scaled?.scale === 24 && /\[10, 24, 1000\]/.test(scaled.code), JSON.stringify(scaled?.scale));
  check('no size in the prompt leaves the part alone', await scaleStandardPartToPrompt(part, 'a pulley', fakeBuild) === null);
}

// 2026-12-26: the brief said "overall: 0.30 in W × 0.30 in D × 7.00 in H" (labelled sizes the size
// check could not read), and a flat 0.9 mm hexagon came back as "a 6 sided pencil".
{
  const brief = 'overall: 0.30 in W × 0.30 in D × 7.00 in H\nhex body: hexagonal prism';
  check('a labelled brief size is read', JSON.stringify(briefOverallInches(brief)) === '[0.3,0.3,7]', JSON.stringify(briefOverallInches(brief)));
  check('a plain brief size is still read', JSON.stringify(briefOverallInches('overall: 4 x 3 x 2 in')) === '[2,3,4]');
  check('a flat hexagon is not a pencil', proportionsClash(brief, { metrics: { bbox_mm: [0, 0, 0, 50.8, 0.9, 45.2] } }) === true);
  check('a long thin part fits a pencil brief at any scale', proportionsClash(brief, { metrics: { bbox_mm: [0, 0, 0, 8, 8, 180] } }) === false);
}

// 2026-12-26: "a bottle with a screw cap" came back as a DeepCAD bottle outline 10 mm thick.
check('a 10 x 40 x 51 mm bottle outline is a flat slab', isFlatSlab({ ok: true, metrics: { bbox_mm: [0, 0, 0, 10.1, 40.5, 50.8] } }) === true);
check('a round bottle is not a flat slab', isFlatSlab({ ok: true, metrics: { bbox_mm: [0, 0, 0, 60, 60, 150] } }) === false);

// 2026-12-28 live report: 8 mm came out as 7.87 (0.31 in), a 100 mm / 10 mm flange kept the
// example's 4 in / 0.375 in, a phone stand's Width/Depth/Height boxes did nothing, and "80 mm
// wide" scaled the phone stand's largest size instead of its width.
{
  const { snapDefaultsToStatedSizes } = await import('../promptDimensions.js');
  const hole = snapDefaultsToStatedSizes('isLength(definition.holeDia, { (inch) : [0.05, 0.31, 2] } as LengthBoundSpec);', 'a plate with 8 mm holes');
  check('0.31 in snaps to exactly 8 mm', /\[0\.05, 0\.314961, 2\]/.test(hole.code), hole.code);
  const flange = snapDefaultsToStatedSizes(`isLength(definition.flangeRadius, { (inch) : [0.5, 2.0, 12.0] } as LengthBoundSpec);
isLength(definition.thickness, { (inch) : [0.05, 0.375, 3.0] } as LengthBoundSpec);
isLength(definition.lip, { (inch) : [0.01, 0.1, 1.0] } as LengthBoundSpec);`, 'a flange 100 mm diameter, 10 mm thick');
  const to = Object.fromEntries(flange.snapped.map(e => [e.name, e.to]));
  check('a 100 mm flange radius snaps to 50 mm', to.flangeRadius === 1.9685, JSON.stringify(to));
  check('10 mm thick snaps from 0.375 in', to.thickness === 0.393701, JSON.stringify(to));
  check('an unrelated size is left alone', !('lip' in to));
  const ramp = snapDefaultsToStatedSizes('isLength(definition.rampWidth, { (inch) : [1, 4, 12] } as LengthBoundSpec);\nisLength(definition.rampLength, { (inch) : [2, 8, 20] } as LengthBoundSpec);', 'a ramp 200 mm long inclined at 20 degrees');
  check('half a stated length does not snap a width', JSON.stringify(ramp.snapped.map(s => s.name)) === '["rampLength"]', JSON.stringify(ramp.snapped));
  check('no stated size, nothing snapped', snapDefaultsToStatedSizes('isLength(definition.a, { (inch) : [0.05, 0.31, 2] } as LengthBoundSpec);', 'a phone stand').snapped.length === 0);
  const stand = `export const s = defineFeature(function(context is Context, id is Id, definition is map)
    precondition
    {
        isLength(definition.width, { (inch) : [0.5, 3.0, 12.0] } as LengthBoundSpec);
        isLength(definition.depth, { (inch) : [0.5, 3.0, 12.0] } as LengthBoundSpec);
        isLength(definition.height, { (inch) : [0.5, 4.0, 12.0] } as LengthBoundSpec);
    }
    {
        var w = definition.width;
    });`;
  check('dialog sizes that do nothing are found', JSON.stringify(unusedDialogParams(stand)) === '["depth","height"]', JSON.stringify(unusedDialogParams(stand)));
  const part = 'isInteger(definition.scale, { (unitless) : [10, 100, 1000] } as IntegerBoundSpec);';
  const wide = await scaleStandardPartToPrompt(part, 'a phone stand 80 mm wide', { ok: true, metrics: { bbox_mm: [0, 0, 0, 77.9, 142.7, 126.8] } });
  check('"80 mm wide" scales the width, not the largest size', wide?.scale === 103, JSON.stringify(wide?.scale));
}

// 2026-12-28 regression run: "a cube 20 mm" came out 2 in, an M8 washer at 10 mm, and a bracket
// "for a 2 inch pipe" was scaled to 2 in across.
{
  const { parsePromptMeasurements } = await import('../promptDimensions.js');
  const { parseOverallSizeInches } = await import('../deepcadService.js');
  check('"a cube 20 mm" is every side', parsePromptMeasurements('a cube 20 mm').lengths[0]?.role === 'cube');
  check('"a 20 mm cube" still works', parsePromptMeasurements('a 20 mm cube').lengths[0]?.role === 'cube');
  const washer = await scaleStandardPartToPrompt('annotation { "Feature Type Name" : "Washer" }\nisInteger(definition.scale, { (unitless) : [10, 100, 1000] } as IntegerBoundSpec);', 'a flat washer for an M8 bolt', { ok: true, metrics: { bbox_mm: [0, 0, 0, 1, 10, 10] } });
  check('an M8 washer is 16 mm across', washer?.scale === 160, JSON.stringify(washer?.scale));
  check('"for a 2 inch pipe" is not the bracket size', parseOverallSizeInches('a mounting bracket for a 2 inch pipe') === null);
  check('the part size is still read next to a tube size', Math.abs(parseOverallSizeInches('a clamp for a 25 mm tube, 80 mm long') - 80 / 25.4) < 1e-6);
}

{
  const { applyPromptToExample } = await import('../promptDimensions.js');
  const washer = `annotation { "Feature Type Name" : "Flat Washer" }
isLength(definition.outerRadius, { (inch) : [0.3, 0.5, 12.0] } as LengthBoundSpec);
isLength(definition.holeRadius, { (inch) : [0.02, 0.25, 0.45] } as LengthBoundSpec);
isLength(definition.thickness, { (inch) : [0.005, 0.06, 1.0] } as LengthBoundSpec);`;
  const got = Object.fromEntries(applyPromptToExample(washer, 'a flat washer for an M8 bolt').applied.map(a => [a.name, Math.round(a.value * 25.4 * 10) / 10]));
  check('an M8 washer example is 16 mm across with an 8.4 mm hole', got.outerRadius === 8 && got.holeRadius === 4.2 && got.thickness === 1.6, JSON.stringify(got));
}

{
  // A small triangular rib's two sloped faces passed a phone stand whose back stood straight up.
  const { statedTiltFeedback, statedTiltAngle } = await import('../ai.js');
  const p = 'a phone stand 80 mm wide with the back tilted 15 degrees';
  check('the stated tilt angle is read', statedTiltAngle(p) === 15 && statedTiltAngle('a 12 degree tilted monitor riser') === 12 && statedTiltAngle('a ramp inclined at 20 degrees') === 20);
  check('a pressure angle, countersink or rotation is not a tilt', statedTiltAngle('a gear with a 20 degree pressure angle') === null && statedTiltAngle('a countersunk hole 90 degrees') === null && statedTiltAngle('a box rotated 45 degrees') === null);
  const upright = 'skRectangle(sk, "back", { "firstCorner" : vector(0, 0) * inch, "secondCorner" : vector(3, 4) * inch });\nskRegularPolygon(sk2, "rib", { "center" : vector(0, 0) * inch, "firstVertex" : vector(0, 0.2) * inch, "sides" : 3 });';
  check('an upright back is flagged even with a sloped rib', /not tilted/.test(statedTiltFeedback(p, upright) || ''));
  check('15 * degree passes', statedTiltFeedback(p, 'var a = 15 * degree;') === null);
  check('an angle box defaulting to 15 and used passes', statedTiltFeedback(p, 'isInteger(definition.tilt, { (unitless) : [0, 15, 45] } as IntegerBoundSpec);\nopTransform(context, id + "r", { "transform" : rotationAround(axis, definition.tilt * degree) });') === null);
  check('an angle box that is never used does not pass', /not tilted/.test(statedTiltFeedback(p, 'isInteger(definition.tilt, { (unitless) : [5, 15, 30] } as IntegerBoundSpec);\nvar tilt = definition.tilt;') || ''));
  check('a BenchCAD plane leaning 15.8 degrees passes', statedTiltFeedback(p, 'plane(vector(38.93, 55.1427, -0.8454) * u, vector(0, 0.2723, 0.9622), vector(-1, 0, 0))') === null);
  check('a sketch line at 15 degrees passes', statedTiltFeedback(p, 'skLineSegment(sk, "l", { "start" : vector(0, 0) * inch, "end" : vector(1.0718, 4) * inch });') === null);
}

{
  // December 31 test run: holes, sizes and edits.
  const { requestedHoleCount, statedOverallFeedback, looksLikeEditRequest } = await import('../ai.js');
  check('"four 6 mm holes" is 4 holes', requestedHoleCount('Plate 100 x 60 x 5 mm, four 6 mm holes') === 4);
  check('"4 countersunk holes" is 4 holes', requestedHoleCount('L bracket, 60 x 40 x 5 mm, 4 countersunk holes') === 4);
  check('"six 10 mm holes on a 90 mm circle" is 6 holes', requestedHoleCount('Pipe flange, 120 mm, 12 mm thick, six 10 mm holes on a 90 mm circle, 40 mm bore') === 6);
  check('"holes every 0.5 in" on a 12 in tube is 23 holes', requestedHoleCount('2 x 1 in box tube, 12 in long, holes every 0.5 in') === 23);
  check('a size is not a hole count', requestedHoleCount('a plate with 6 mm holes') === null && requestedHoleCount('a 2 x 1 in tube with holes') === null);
  const bbox = (x, y, z) => ({ metrics: { bbox_mm: [0, 0, 0, x, y, z] } });
  check('a correct 2 x 1 in box tube 12 in long passes the size check', statedOverallFeedback('2 x 1 in box tube, 12 in long, holes every 0.5 in', bbox(50.8, 25.4, 304.8)) === null);
  check('a box tube the wrong length is flagged', /overall/.test(statedOverallFeedback('2 x 1 in box tube, 12 in long', bbox(50.8, 25.4, 100)) || ''));
  check('an L bracket with 60 and 40 mm legs in 5 mm stock passes', statedOverallFeedback('L bracket, 60 x 40 x 5 mm, 4 countersunk holes', bbox(60, 30, 40)) === null);
  check('a plate 100 x 60 x 5 still needs all three sizes', /overall/.test(statedOverallFeedback('Plate 100 x 60 x 5 mm', bbox(100, 60, 10)) || '') && statedOverallFeedback('Plate 100 x 60 x 5 mm', bbox(100, 60, 5)) === null);
  check('"the holes are missing, add them" edits the open part', looksLikeEditRequest('the holes are missing, add them') && looksLikeEditRequest('you forgot the handle'));
  check('a new part is still a new part', !looksLikeEditRequest('a black water bottle with a hinge cap') && !looksLikeEditRequest('a box tube 2 x 1 in with holes'));
}

{
  const { holeRadiusFeedback, statedOverallFeedback } = await import('../ai.js');
  const { snapDefaultsToStatedSizes } = await import('../promptDimensions.js');
  const p = 'Plate 100 x 60 x 5 mm, four 6 mm holes';
  check('a 6 mm hole radius for 6 mm holes is flagged', /half the stated hole size/.test(holeRadiusFeedback(p, 'isLength(definition.holeRadius, { (inch) : [0.01, 0.23598, 1] } as LengthBoundSpec);') || ''));
  check('a 3 mm hole radius for 6 mm holes passes', holeRadiusFeedback(p, 'isLength(definition.holeRadius, { (inch) : [0.01, 0.11811, 1] } as LengthBoundSpec);') === null);
  check('a hole radius is not snapped to the hole diameter', snapDefaultsToStatedSizes('isLength(definition.holeRadius, { (inch) : [0.01, 0.23598, 1] } as LengthBoundSpec);', p).snapped.length === 0);
  check('a hole radius near half the hole size snaps to it', snapDefaultsToStatedSizes('isLength(definition.holeRadius, { (inch) : [0.01, 0.1175, 1] } as LengthBoundSpec);', p).snapped[0]?.to === 0.11811);
  const flat = statedOverallFeedback('L bracket, 60 x 40 x 5 mm, 4 countersunk holes', { metrics: { bbox_mm: [0, 0, 0, 60, 40, 5] } });
  check('a flat L bracket is flagged', /flat/.test(flat || ''));
}

{
  const { solidTubeFeedback } = await import('../ai.js');
  const p = '2 x 1 in box tube, 12 in long, holes every 0.5 in';
  check('a solid bar offered as a box tube is flagged', /solid/.test(solidTubeFeedback(p, { metrics: { bbox_mm: [0, 0, 0, 304.8, 50.8, 25.4], volume_mm3: 383838 } }) || ''));
  check('a hollow box tube passes', solidTubeFeedback(p, { metrics: { bbox_mm: [0, 0, 0, 304.8, 50.8, 25.4], volume_mm3: 135000 } }) === null);
}

if (failures) { console.log(`\n${failures} LIVE FINDINGS CHECK(S) FAILED`); process.exit(1); }
console.log('\nALL LIVE FINDINGS CHECKS PASSED');
process.exit(0);
