// Regression test for the part-kit repairs in partKit.js and the translation() rewrite:
//   node scripts/kit_fix_check.mjs
import { appendAutoMerge, appendKeepLargest, autoCutOrphanCutters, autoFixCenterZ, autoFixKitTargets, guardFinishingOps, rewriteFSphere, ensurePartKit } from "../partKit.js";
import { autoFixBoundTriples, autoFixRuntimeTypes } from "../featureScriptGeometry.js";

let failures = 0;
function check(name, actual, expected) {
  if (actual === expected) console.log(`PASS ${name}`);
  else { failures += 1; console.log(`FAIL ${name}\n     got  ${JSON.stringify(actual)}\n     want ${JSON.stringify(expected)}`); }
}

const lines = (...rows) => rows.join("\n");

// 1) cutting from a piece that was merged into another one
check("cut target absorbed by a merge",
  autoFixKitTargets(lines(
    'kitMerge(context, id + "join", [id + "main", id + "lid"]);',
    'kitCut(context, id + "holes", id + "lid", [id + "h1"]);',
  )).code,
  lines(
    'kitMerge(context, id + "join", [id + "main", id + "lid"]);',
    'kitCut(context, id + "holes", id + "main", [id + "h1"]);',
  ));

// 2) cutting from the merge operation's own id
check("cut target is the merge id",
  autoFixKitTargets(lines(
    'kitMerge(context, id + "join", [id + "main", id + "lid"]);',
    'kitCut(context, id + "grille", id + "join", [id + "slot1", id + "slot2"]);',
  )).code,
  lines(
    'kitMerge(context, id + "join", [id + "main", id + "lid"]);',
    'kitCut(context, id + "grille", id + "main", [id + "slot1", id + "slot2"]);',
  ));

// 3) merges of merges
check("chained merges",
  autoFixKitTargets(lines(
    'kitMerge(context, id + "m1", [id + "a", id + "b"]);',
    'kitMerge(context, id + "m2", [id + "c", id + "b"]);',
    'kitCut(context, id + "cut", id + "a", [id + "h"]);',
  )).code,
  lines(
    'kitMerge(context, id + "m1", [id + "a", id + "b"]);',
    'kitMerge(context, id + "m2", [id + "c", id + "a"]);',
    'kitCut(context, id + "cut", id + "c", [id + "h"]);',
  ));

// 4) a piece merged twice is listed once
check("duplicate after merge",
  autoFixKitTargets(lines(
    'kitMerge(context, id + "m1", [id + "main", id + "lid"]);',
    'kitMerge(context, id + "m2", [id + "main", id + "lid", id + "foot"]);',
  )).code,
  lines(
    'kitMerge(context, id + "m1", [id + "main", id + "lid"]);',
    'kitMerge(context, id + "m2", [id + "main", id + "foot"]);',
  ));

// 5) correct code is untouched (cut before merge, loop ids left alone)
const good = lines(
  'kitCut(context, id + "hollow", id + "main", [id + "pocket"]);',
  'kitMerge(context, id + "join", [id + "main", id + "divider", id + ("rib" ~ i)]);',
  'kitCut(context, id + "holes", id + "main", [id + "h1"]);',
);
check("correct code unchanged", autoFixKitTargets(good).code, good);
check("correct code: nothing fixed", autoFixKitTargets(good).fixed, 0);

// 6) fillets / chamfers are wrapped once
const fillet = lines(
  "        opFillet(context, id + \"round\", {",
  "            \"entities\" : qCreatedBy(id + \"main\", EntityType.EDGE),",
  "            \"radius\" : 0.1 * inch",
  "        });",
);
const wrapped = guardFinishingOps(fillet);
check("fillet wrapped in try silent", wrapped.startsWith("        try silent\n        {\n            opFillet("), true);
check("wrapped fillet keeps its arguments", wrapped.includes("\"radius\" : 0.1 * inch"), true);
check("not wrapped twice", guardFinishingOps(wrapped), wrapped);
check("other statements untouched", guardFinishingOps("    opExtrude(context, id + \"e\", {});"), "    opExtrude(context, id + \"e\", {});");

// 7) translation() does not exist
check("translation(x, y, z) -> transform(vector(...))",
  autoFixRuntimeTypes('opTransform(context, id + "move", { "bodies" : q, "transform" : translation(0 * inch, 0 * inch, 1 * inch) });').code,
  'opTransform(context, id + "move", { "bodies" : q, "transform" : transform(vector(0 * inch, 0 * inch, 1 * inch)) });');
check("translation(v) -> transform(v)",
  autoFixRuntimeTypes('var t = translation(offset);').code,
  "var t = transform(offset);");

// 7b) vector fields and name joins
check("loop vector .x/.y -> [0]/[1]",
  autoFixRuntimeTypes(lines(
    "for (var off in [vector(1, 0), vector(-1, 0)])",
    "{",
    '    kitCylinder(context, id + ("rib" ~ off.x), skPlane, off.x, off.y, 0, 0.1, 1);',
    "}",
  )).code,
  lines(
    "for (var off in [vector(1, 0), vector(-1, 0)])",
    "{",
    '    kitCylinder(context, id + ("rib" ~ off[0]), skPlane, off[0], off[1], 0, 0.1, 1);',
    "}",
  ));
check("plane .x and map .x untouched",
  autoFixRuntimeTypes('var dims = { "x" : 1 };\nvar a = dims.x + 1;\nvar p = plane(WORLD_ORIGIN, Z_DIRECTION);\nvar d = p.x;').code,
  'var dims = { "x" : 1 };\nvar a = dims.x + 1;\nvar p = plane(WORLD_ORIGIN, Z_DIRECTION);\nvar d = p.x;');
check("vector from a built list: pos.x / positions[i].y",
  autoFixRuntimeTypes('var pos = positions[i];\nkitCylinder(context, id + "h", skPlane, pos.x, positions[i].y, 0, 0.1, 1);').code,
  'var pos = positions[i];\nkitCylinder(context, id + "h", skPlane, pos[0], positions[i][1], 0, 0.1, 1);');
check("map read with other fields untouched",
  autoFixRuntimeTypes("var spot = slots[i];\nvar a = spot.x + spot.width;").code,
  "var spot = slots[i];\nvar a = spot.x + spot.width;");
check("skPlane.origin.z -> skPlane.origin[2]",
  autoFixRuntimeTypes("var h = skPlane.origin.z;").code,
  "var h = skPlane.origin[2];");
check('id + "rib" ~ i -> id + ("rib" ~ i)',
  autoFixRuntimeTypes('kitBox(context, id + "rib" ~ i, skPlane, 0, 0, 0, 1, 1, 1);').code,
  'kitBox(context, id + ("rib" ~ i), skPlane, 0, 0, 0, 1, 1, 1);');
check("id + (\"rib\" ~ i) untouched",
  autoFixRuntimeTypes('kitBox(context, id + ("rib" ~ i), skPlane, 0, 0, 0, 1, 1, 1);').code,
  'kitBox(context, id + ("rib" ~ i), skPlane, 0, 0, 0, 1, 1, 1);');

// 7c) sketch faces as profiles -> qSketchRegion
check("loft profile qCreatedBy(sketch, FACE) -> qSketchRegion",
  autoFixRuntimeTypes(lines(
    'var s1 = newSketchOnPlane(context, id + "base", { "sketchPlane" : skPlane });',
    'opLoft(context, id + "loft", { "profileSubqueries" : [qCreatedBy(id + "base", EntityType.FACE), qCreatedBy(id + "top", EntityType.FACE)] });',
  )).code,
  lines(
    'var s1 = newSketchOnPlane(context, id + "base", { "sketchPlane" : skPlane });',
    'opLoft(context, id + "loft", { "profileSubqueries" : [qSketchRegion(id + "base"), qCreatedBy(id + "top", EntityType.FACE)] });',
  ));

// 7d) unitless line origin, positional fCylinder
check("line(vector(0, 0, 0), dir) -> origin in inches",
  autoFixRuntimeTypes("var axis = line(vector(0, 0, 0), vector(0, 0, 1));").code,
  "var axis = line(vector(0, 0, 0) * inch, vector(0, 0, 1));");
check("line with a unit origin untouched",
  autoFixRuntimeTypes("var axis = line(skPlane.origin, skPlane.normal);").code,
  "var axis = line(skPlane.origin, skPlane.normal);");
check("positional fCylinder -> map",
  autoFixRuntimeTypes('fCylinder(context, id + "post", bottom, top, 0.25 * inch);').code,
  'fCylinder(context, id + "post", { "bottomCenter" : bottom, "topCenter" : top, "radius" : 0.25 * inch });');
check("fCylinder with a map untouched",
  autoFixRuntimeTypes('fCylinder(context, id + "post", { "bottomCenter" : b, "topCenter" : t, "radius" : r });').code,
  'fCylinder(context, id + "post", { "bottomCenter" : b, "topCenter" : t, "radius" : r });');

// 7e) concatenate -> concatenateArrays
check("concatenate(a, b) -> concatenateArrays([a, b])",
  autoFixRuntimeTypes("var all = concatenate(left, right);").code,
  "var all = concatenateArrays([left, right]);");

// 7f) repeated var, bare numbers in a vector with lengths
check("second var in the same block -> assignment",
  autoFixRuntimeTypes("    var topFace = a;\n    var topFace = b;").code,
  "    var topFace = a;\n    topFace = b;");
check("var in separate blocks and loop counters untouched",
  autoFixRuntimeTypes("for (var i = 0; i < 2; i += 1)\n{\n    var w = 1;\n}\nfor (var i = 0; i < 3; i += 1)\n{\n    var w = 2;\n}").code,
  "for (var i = 0; i < 2; i += 1)\n{\n    var w = 1;\n}\nfor (var i = 0; i < 3; i += 1)\n{\n    var w = 2;\n}");
check("vector(-2*inch, 0, t + 0.3*inch) -> 0 * inch",
  autoFixRuntimeTypes('var p = vector(-2*inch, 0, t + 0.3*inch);').code,
  "var p = vector(-2*inch, 0 * inch, t + 0.3*inch);");
check("vector(... / inch, 0) * inch untouched",
  autoFixRuntimeTypes('var p = vector(definition.width / inch, 0) * inch;\nvar q = vector(w / inch * 2, 0);').code,
  'var p = vector(definition.width / inch, 0) * inch;\nvar q = vector(w / inch * 2, 0);');
check("unitless direction vector untouched",
  autoFixRuntimeTypes("var d = vector(0, 0, 1);").code,
  "var d = vector(0, 0, 1);");

// 7g) dialog ranges: default outside min..max, arithmetic, integer rounding
check("default below min widens the range",
  autoFixBoundTriples("isLength(definition.tabYPos, { (inch) : [0, -0.75, 3] } as LengthBoundSpec);").code,
  "isLength(definition.tabYPos, { (inch) : [-0.75, -0.75, 3] } as LengthBoundSpec);");
check("arithmetic worked out",
  autoFixBoundTriples("isLength(definition.holeXPos, { (inch) : [0.1, 1/2, 3*2] } as LengthBoundSpec);").code,
  "isLength(definition.holeXPos, { (inch) : [0.1, 0.5, 6] } as LengthBoundSpec);");
check("integer range rounded and widened",
  autoFixBoundTriples("isInteger(definition.count, { (unitless) : [2, 12, 10] } as IntegerBoundSpec);").code,
  "isInteger(definition.count, { (unitless) : [2, 12, 12] } as IntegerBoundSpec);");
check("a correct range is untouched",
  autoFixBoundTriples("isLength(definition.w, { (inch) : [0.5, 2, 10] } as LengthBoundSpec);").code,
  "isLength(definition.w, { (inch) : [0.5, 2, 10] } as LengthBoundSpec);");
check("a range with a parameter is left for the validator",
  autoFixBoundTriples("isLength(definition.w, { (inch) : [0.5, definition.h, 10] } as LengthBoundSpec);").code,
  "isLength(definition.w, { (inch) : [0.5, definition.h, 10] } as LengthBoundSpec);");

// 7h) center heights passed as the bottom z
check("H/2 as bottom -> 0",
  autoFixCenterZ('kitBox(context, id + "outerWall", skPlane, 0, 0, outerHeight/2, definition.width, definition.depth, outerHeight);').code,
  'kitBox(context, id + "outerWall", skPlane, 0, 0, 0, definition.width, definition.depth, outerHeight);');
check("A + H/2 as bottom -> A",
  autoFixCenterZ('kitBox(context, id + "innerCavity", skPlane, 0, 0, definition.wallThickness + innerH/2, innerW, innerD, innerH);').code,
  'kitBox(context, id + "innerCavity", skPlane, 0, 0, definition.wallThickness, innerW, innerD, innerH);');
check("A - H/2 is left alone (often a correct bottom from a center)",
  autoFixCenterZ('kitCylinder(context, id + "handle", skPlane, 1, 0, handleCenterZ - handleLength / 2, r, handleLength);').code,
  'kitCylinder(context, id + "handle", skPlane, 1, 0, handleCenterZ - handleLength / 2, r, handleLength);');
check("cylinder height is the 8th argument",
  autoFixCenterZ('kitCylinder(context, id + "post", skPlane, 0, 0, postH * 0.5, r, postH);').code,
  'kitCylinder(context, id + "post", skPlane, 0, 0, 0, r, postH);');
check("a real bottom z is untouched",
  autoFixCenterZ('kitBox(context, id + "lid", skPlane, 0, 0, h - 0.02, w, d, t);').code,
  'kitBox(context, id + "lid", skPlane, 0, 0, h - 0.02, w, d, t);');

// 8) one join of everything at the end of the feature body
const feature = lines(
  "export const thing = defineFeature(function(context is Context, id is Id, definition is map)",
  "    precondition",
  "    {",
  "        isLength(definition.size, { (inch) : [1, 2, 3] } as LengthBoundSpec);",
  "    }",
  "    {",
  "        kitBox(context, id + \"main\", skPlane, 0, 0, 0, 1, 1, 1);",
  "    });",
  "",
  "function helper(x)",
  "{",
  "    return x;",
  "}",
);
const merged = appendAutoMerge(feature);
check("merge inserted inside the feature body", merged.indexOf("autoMerge") > merged.indexOf("kitBox") && merged.indexOf("autoMerge") < merged.indexOf("    });"), true);
check("helper after the feature untouched", merged.endsWith(lines("function helper(x)", "{", "    return x;", "}")), true);
check("merge added once", appendAutoMerge(merged), merged);

// 9) dropping loose fragments keeps the largest solid, inserted once inside the feature body
const dropped = appendKeepLargest(feature);
check("fragment removal inside the feature body", dropped.indexOf("dropLoose") > dropped.indexOf("kitBox") && dropped.indexOf("dropLoose") < dropped.indexOf("    });"), true);
check("fragment removal keeps the largest", dropped.includes("qLargest(qBodyType(qCreatedBy(id, EntityType.BODY), BodyType.SOLID))"), true);
check("fragment removal added once", appendKeepLargest(dropped), dropped);

// 10) comments with brackets do not move the end of the feature; unused cutters get cut
const commented = feature.replace('        kitBox(context, id + "main"', '        // 1) Base plate (front\n        kitBox(context, id + "main"');
const joined = appendAutoMerge(commented);
check("comment brackets ignored when finding the feature end", joined.indexOf("autoMerge") > joined.indexOf("kitBox") && joined.indexOf("autoMerge") < joined.indexOf("    });"), true);
const withCutter = commented.replace('        kitBox(context, id + "main", skPlane, 0, 0, 0, 1, 1, 1);', '        kitBox(context, id + "main", skPlane, 0, 0, 0, 1, 1, 1);\n        kitBox(context, id + "backSlotRaw", skPlane, 0, 0, 0.5, 0.2, 2, 0.3);\n        kitCylinder(context, id + "holeBoss", skPlane, 0, 0, 1, 0.2, 0.3);');
const orphan = autoCutOrphanCutters(withCutter);
check("an unused cutter is cut from the part", orphan.cutters.join(",") === "backSlotRaw" && orphan.code.includes('qCreatedBy(id + "backSlotRaw", EntityType.BODY)'), true);
check("a boss named after a hole is not a cutter", !orphan.cutters.includes("holeBoss"), true);
check("a cutter that is used is left alone", autoCutOrphanCutters(withCutter + '\nkitCut(context, id + "c", id + "main", [id + "backSlotRaw"]);').cutters.length === 0, true);

// 11) fSphere (fails in Onshape: its center must be a vertex) becomes the kit's revolved ball
const sphereCall = '        var skPlane = plane(WORLD_ORIGIN, Z_DIRECTION);\n        fSphere(context, id + "head", { "center" : vector(0, 0, 2) * inch, "radius" : 0.5 * inch });';
const rewritten = rewriteFSphere(sphereCall);
check("fSphere becomes kitBallAt", rewritten.includes('kitBallAt(context, id + "head", skPlane, vector(0, 0, 2) * inch, 0.5 * inch)') && !rewritten.includes("fSphere"), true);
check("the ball helper is added", ensurePartKit("import(path : \"onshape/std/geometry.fs\", version : \"2931.0\");\n" + rewritten).includes("function kitBallAt("), true);
check("fSphere without skPlane in scope is left alone", rewriteFSphere('fSphere(context, id + "b", { "center" : c, "radius" : r });').includes("fSphere"), true);

// 12) a center height kept in a variable first is moved to the bottom (a statue's torso floated)
const viaVar = '        var torsoZ = definition.baseThickness + definition.pedestalHeight + definition.torsoHeight / 2;\n        kitCylinder(context, id + "torso", skPlane, 0, 0, torsoZ, definition.torsoRadius, definition.torsoHeight);';
check("a center height in a variable becomes the bottom", autoFixCenterZ(viaVar).code.includes('kitCylinder(context, id + "torso", skPlane, 0, 0, (definition.baseThickness + definition.pedestalHeight), definition.torsoRadius, definition.torsoHeight)'), true);

console.log(failures === 0 ? "\nALL KIT FIX CHECKS PASSED" : `\n${failures} CHECK(S) FAILED`);
process.exit(failures === 0 ? 0 : 1);
