// Holes that stop partway: the volume check against the live flange and plate results (Dec 27 and Dec 31).
import { throughHoleVolumeFeedback, expectedThroughHolePart } from "../holeVolumeCheck.js";
const IN3 = 16387.064, IN = 25.4;
const box = (x, y, z) => [0, 0, 0, x * IN, y * IN, z * IN];
const cases = [
  ["flange from the live test (blind bolt holes)", "a round flange 50 mm across and 8 mm thick, with a 20 mm center hole and four 6 mm bolt holes on a 36 mm circle", box(1.968, 1.968, 0.315), 0.7965 * IN3, true],
  ["same flange with through holes", "a round flange 50 mm across and 8 mm thick, with a 20 mm center hole and four 6 mm bolt holes on a 36 mm circle", box(1.9685, 1.9685, 0.315), 12291, false],
  ["plate from the live test (correct)", "a 60 x 40 x 6 mm mounting plate with four 5 mm holes, each 6 mm in from the corners", box(2.362, 1.575, 0.236), 0.85 * IN3, false],
  ["plate with holes missing depth", "a 60 x 40 x 6 mm mounting plate with four 5 mm holes, each 6 mm in from the corners", box(2.362, 1.575, 0.236), 14400 - 40, true],
  ["plate from the Dec 31 test (holes 1.3 mm deep)", "A mounting plate 100x60x5 mm with four 6 mm holes 8 mm in from each corner", box(3.937, 2.362, 0.1969), 1.8218 * IN3, true],
  ["same plate with through holes", "A mounting plate 100x60x5 mm with four 6 mm holes 8 mm in from each corner", box(3.937, 2.362, 0.1969), 29435, false],
  ["phone stand (no sizes): skipped", "a stand to hold my phone on a desk", box(3.5, 4, 6), 13000, false],
  ["countersunk plate: skipped", "a 60 x 40 x 6 mm plate with four 5 mm countersunk holes", box(2.362, 1.575, 0.236), 14400, false],
];
let fail = 0;
for (const [name, prompt, bbox, vol, expectFlag] of cases) {
  const fb = throughHoleVolumeFeedback(prompt, { metrics: { bbox_mm: bbox, volume_mm3: vol } });
  const ok = Boolean(fb) === expectFlag;
  if (!ok) fail++;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}: ${fb ? "flagged" : "not flagged"} (expected ${Math.round(expectedThroughHolePart(prompt)?.volume || 0)} mm3, got ${Math.round(vol)})`);
}
process.exit(fail ? 1 : 0);
