// Regression test for benchcadParts.js: prompts that simply name a standard part get it; prompts
// that ask for anything specific (sizes, counts, features) are left to the AI.
//   node scripts/benchcad_parts_check.mjs
import { benchcadInfo, benchcadPart } from "../benchcadParts.js";

const cases = [
  ["a hex nut", "hex_nut"],
  ["a nut", "hex_nut"],
  ["a washer", "washer"],
  ["an L bracket", "l_bracket"],
  ["a bracket", "l_bracket"],
  ["a pipe flange", "pipe_flange"],
  ["a stepped shaft", "stepped_shaft"],
  ["a pillow block", "pillow_block"],
  ["a phone stand", "phone_stand"],
  ["a coat hook", "j_hook"],
  ["a chair", "chair"],
  ["a small table", "table"],
  ["an electronics enclosure", "enclosure"],
  ["a gridfinity bin", "gridfinity_bin"],
  // ai-cad example parts (data/aicad_fs.json.gz)
  ["a crankshaft", "crankshaft"],
  ["a crank shaft", "crankshaft"],
  ["a connecting rod", "connecting_rod"],
  ["a con rod", "connecting_rod"],
  ["a gudgeon pin", "gudgeon_pin"],
  ["a wrist pin", "gudgeon_pin"],
  ["a piston ring", "piston_ring"],
  ["a bearing housing", "bearing_housing"],
  ["a bearing cover", "bearing_cover"],
  ["a wheel hub", "wheel_hub"],
  ["a lampshade", "lamp_shade"],
  ["a treasure chest", "treasure_chest"],
  ["a treasure chest lid", "treasure_chest_lid"],
  ["a hinge block", "hinge_block"],
  ["a hinge", "hinge"],
  ["a shaft", "stepped_shaft"],
  ["a pin", "dowel_pin"],
  ["a crankshaft with two throws", null],
  // specific requests go to the AI
  ["a pipe flange with 4 bolt holes", null],
  ["a phone stand with a cable hole", null],
  ["a 20 mm washer", null],
  ["a coffee mug", null],
  ["a spur gear", null],
  ["a box with a lid", null],
];
let failures = 0;
const info = benchcadInfo();
if (info.parts < 200) { failures += 1; console.log(`FAIL library has only ${info.parts} parts`); }
for (const [prompt, want] of cases) {
  const got = benchcadPart(prompt)?.family || null;
  if (got === want) console.log(`PASS ${prompt} -> ${got || "AI"}`);
  else { failures += 1; console.log(`FAIL ${prompt}: got ${got || "AI"}, want ${want || "AI"}`); }
}
// Hand-checked examples named plainly
const { plainCuratedExample } = await import("../ai.js");
for (const [prompt, want] of [
  ["a vase", "Revolved Vase"], ["a flower vase", "Revolved Vase"], ["a coffee mug", "Cup With Handle"], ["a water bottle", "Bottle With Neck"],
  ["a pen", "Pen With Tip And Clip"], ["a torus", "Torus"], ["a wheel with spokes", "Wheel With Spokes"], ["a d-shaft", "D-Shaft"],
  ["a robot", null], ["a cube", null], ["a box", null], ["a vase with a handle", null], ["a tall vase 20 cm high", null],
]) {
  const got = plainCuratedExample(prompt)?.title || null;
  if (got === want) console.log(`PASS ${prompt} -> ${got || "AI"}`);
  else { failures += 1; console.log(`FAIL ${prompt}: got ${got || "AI"}, want ${want || "AI"}`); }
}
// Plain primitives go to the tested templates with the prompt's sizes
const { plainPrimitiveDims } = await import("../ai.js");
for (const [prompt, want] of [
  ["a cube", { shape: "BOX", widthInches: 2, depthInches: 2 }],
  ["a 3 inch cube", { shape: "BOX", widthInches: 3, heightInches: 3, depthInches: 3 }],
  ["a box 4 x 3 x 2 inches", { shape: "BOX", widthInches: 4, heightInches: 3, depthInches: 2 }],
  ["a cylinder 3 inches tall with a 1 inch radius", { shape: "CYLINDER", radiusInches: 1, depthInches: 3 }],
  ["a cone", { shape: "CONE" }],
  ["a tube", { shape: "PIPE" }],
  ["a ring", { shape: "WASHER" }],
  ["a triangular prism", { shape: "POLYGON", sides: 3 }],
  ["a hexagonal prism", { shape: "POLYGON", sides: 6 }],
  ["a rectangular plate with 4 holes", { shape: "PLATE_HOLES", numHoles: 4, depthInches: 0.25 }],
  ["a cylinder with a handle", null], ["a hex nut", null], ["a sphere", null], ["a phone stand", null],
]) {
  const got = plainPrimitiveDims(prompt);
  const ok = want === null ? got === null : got && Object.entries(want).every(([k, v]) => got[k] === v);
  if (ok) console.log(`PASS ${prompt} -> ${got ? got.shape : "not a primitive"}`);
  else { failures += 1; console.log(`FAIL ${prompt}: got ${JSON.stringify(got)}, want ${JSON.stringify(want)}`); }
}
const nut = benchcadPart("a hex nut");
if (!nut || !/defineFeature/.test(nut.code) || !/definition\.scale/.test(nut.code)) { failures += 1; console.log("FAIL standard part code is not a scalable feature"); }
console.log(failures === 0 ? `\nALL STANDARD PART CHECKS PASSED (${info.parts} parts, ${info.families} families)` : `\n${failures} CHECK(S) FAILED`);
process.exit(failures === 0 ? 0 : 1);
