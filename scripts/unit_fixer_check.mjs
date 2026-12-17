// Regression test for unitFixer.js: mixed number/length sums are repaired, everything else
// is left exactly as written.   node scripts/unit_fixer_check.mjs
import { readdirSync, readFileSync } from "node:fs";
import { autoFixMixedUnits } from "../unitFixer.js";

const header = `isLength(definition.width, x);
isLength(definition.pinR, x);
isInteger(definition.count, x);
var halfW = definition.width / 2;
var capR = definition.width / inch;
var n = 3;
var origin = vector(0, 0, 0) * inch;
var normal = vector(0, 0, 1);
`;
const cases = [
  // [input line, expected line]
  ['"firstCorner" : vector((-halfW + 0.05) / inch, 0) * inch,', '"firstCorner" : vector((-halfW + 0.05 * inch) / inch, 0) * inch,'],
  ["var c = origin + normal * (capR - definition.pinR) * inch;", "var c = origin + normal * (capR - definition.pinR / inch) * inch;"],
  ["var x = capR + definition.pinR;", "var x = capR * inch + definition.pinR;"],
  ["var y = halfW - 0.25;", "var y = halfW - 0.25 * inch;"],
  ["var z = halfW + n * definition.pinR - 1.5e-2;", "var z = halfW + n * definition.pinR - 1.5e-2 * inch;"],
  ["var shaftCenter = vector(0, halfW, 1.5);", "var shaftCenter = vector(0 * inch, halfW, 1.5 * inch);"],
  ["var up = vector(0, 0, 1);", null],
  // points plus directions: the direction term needs the unit
  ["var bottomCenter = origin + normal * 1.5;", "var bottomCenter = origin + normal * 1.5 * inch;"],
  ["var top = skPlane.origin + Z_DIRECTION * 2;", "var top = skPlane.origin + Z_DIRECTION * 2 * inch;"],
  ['"center" : WORLD_ORIGIN - normalize(normal) * n,', '"center" : WORLD_ORIGIN - normalize(normal) * n * inch,'],
  ["var tip = origin + normal * halfW;", null],
  // a comment that looks like an assignment does not make a variable unknown
  ["var frontY = -halfW / 2 + 3; // about -12 for halfW=30", "var frontY = -halfW / 2 + 3 * inch; // about -12 for halfW=30"],
  // part-kit call arguments (bare statements)
  ['kitBox(context, id + "foot", skPlane, 0, 0, -0.25, halfW - 0.5, 2, 0.3);', 'kitBox(context, id + "foot", skPlane, 0, 0, -0.25, halfW - 0.5 * inch, 2, 0.3);'],
  ['kitCylinder(context, id + "boss", skPlane, capR - 0.5, 0, 0, 0.25, halfW);', null],
  ['kitRod(context, id + "bar", skPlane, -halfW, 0, 1, halfW, 0, 1, 0.1);', null],
  ["var dir = normal + X_DIRECTION;", null],
  ["var odd = origin + normal * halfW + 0.5;", null],
  // unchanged: consistent, unknown, vectors, strings, angles, loops
  ["var a = halfW + definition.pinR * 2;", null],
  ["var b = capR * 2 + n;", null],
  ["var p = skPlane.origin + skPlane.normal * halfW;", null],
  ['var s = id + "hole" + i;', null],
  ["var ang = 30 * degree + offsetAngle;", null],
  ["for (var i = 0; i < definition.count; i += 1)", null],
  ["var q = vector(halfW, -halfW);", null],
  ['"radius" : definition.width / 2 - definition.pinR,', null],
  // Found in free-model candidates, 2026-12-17: a ternary length, a kit plane's point, a
  // plane's x axis, arrays of points, sketch points made unitless, a loop over numbers.
  ["var tx = (n < 2) ? -halfW : halfW; var hb = vector(tx, 0, 0);", "var tx = (n < 2) ? -halfW : halfW; var hb = vector(tx, 0 * inch, 0 * inch);"],
  ['kitBox(context, id + "up", plane(vector(0, halfW, 0), Z_DIRECTION), 0, 0, 0, 1, 1, 1);', 'kitBox(context, id + "up", plane(vector(0 * inch, halfW, 0 * inch), Z_DIRECTION), 0, 0, 0, 1, 1, 1);'],
  ["var piv = skPlane.origin + skPlane.x * 0 + skPlane.normal * halfW;", "var piv = skPlane.origin + skPlane.x * 0 * inch + skPlane.normal * halfW;"],
  ["var holes = [vector(halfW, 0), vector(0, -halfW)];", "var holes = [vector(halfW, 0 * inch), vector(0 * inch, -halfW)];"],
  ['skPolyline(sk, "t", { "points" : [vector(0, 0), vector(halfW / inch, 0)] });', 'skPolyline(sk, "t", { "points" : [vector(0, 0) * inch, vector(halfW / inch, 0) * inch] });'],
  ["for (var sx in [-1, 1]) { var cx = sx * halfW; var hc = vector(cx, 0, 0); }", "for (var sx in [-1, 1]) { var cx = sx * halfW; var hc = vector(cx, 0 * inch, 0 * inch); }"],
  ["var dirs = [vector(1, 0, 0), vector(0, 1, 0)];", null],
  ["var t3 = (n > 1) ? 2 : 3;", null],
  ['skPolyline(sk, "u", { "points" : [vector(0, 0) * inch, vector(halfW, 0 * inch)] });', null],
];
let failures = 0;
for (const [input, expected] of cases) {
  const out = autoFixMixedUnits(header + input).code.slice(header.length);
  const want = expected ?? input;
  if (out === want) console.log(`PASS ${input}`);
  else { failures += 1; console.log(`FAIL ${input}\n     got  ${out}\n     want ${want}`); }
}
// The verified example library must come through untouched.
const dir = new URL("../data/fs_examples/", import.meta.url);
for (const file of readdirSync(dir).filter(name => name.endsWith(".fs"))) {
  const code = readFileSync(new URL(file, dir), "utf8");
  const result = autoFixMixedUnits(code);
  if (result.code !== code) { failures += 1; console.log(`FAIL example changed: ${file} (${result.fixed} edits)`); }
}
console.log(failures === 0 ? "\nALL UNIT FIXER CHECKS PASSED" : `\n${failures} CHECK(S) FAILED`);
process.exit(failures === 0 ? 0 : 1);
