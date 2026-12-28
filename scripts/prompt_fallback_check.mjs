// Regression harness for the no-AI fallback: the library example chosen for a prompt
// must be the right one, and the sizes/counts the prompt gives must land in the
// example's dialog defaults (promptDimensions.js). Offline; no API keys needed.
// Run with: npm run test:fallback
import { parsePromptMeasurements, promptDimsFallback, promptFeatureNames } from '../promptDimensions.js';
import { dumpFs } from './lib/dumpFs.mjs';

const { buildGuaranteedFeatureScript, validateFeatureScriptStrict } = await import('../ai.js');

let failures = 0;
const near = (a, b) => Math.abs(Number(a) - Number(b)) <= Math.max(1e-3, Math.abs(b) * 2e-3);
const defaults = code => Object.fromEntries(
  [...code.matchAll(/(?:isLength|isInteger)\(definition\.(\w+),\s*\{\s*\((?:inch|unitless)\)\s*:\s*\[[^,]+,\s*([^,]+),/g)].map(m => [m[1], Number(m[2])]),
);

function expectExample(prompt, title, expected = {}) {
  const dims = { featureName: 'part', featureLabel: 'Part', shape: 'CUSTOM', confidence: 'LOW', ...promptDimsFallback(prompt) };
  const result = buildGuaranteedFeatureScript(prompt, dims, {}, null, {});
  dumpFs(`fallback_${prompt}`, result.code);
  const values = defaults(result.code || '');
  const problems = [];
  if (result.featureLabel !== title) problems.push(`example "${result.featureLabel}" (want "${title}")`);
  if (!validateFeatureScriptStrict(result.code || '').ok) problems.push('does not validate');
  for (const [name, want] of Object.entries(expected)) {
    if (typeof want === 'function' ? !want(values[name], values) : !near(values[name], want)) {
      problems.push(`${name}=${values[name]} (want ${typeof want === 'function' ? 'check' : want})`);
    }
  }
  if (problems.length) { failures += 1; console.log(`FAIL ${prompt} — ${problems.join('; ')}`); }
  else console.log(`PASS ${prompt} → ${title}`);
}

expectExample('Create a hex nut 1 inch across flats', 'Hex Nut', { acrossFlats: 1 });
expectExample('a wheel with 8 spokes, 6 inch diameter', 'Wheel With Spokes', { spokeCount: 8, rimRadius: 3, hubRadius: 0.6 });
expectExample('a 4 x 2 inch plate with 4 mounting holes, 0.25 thick', 'Plate With Mounting Holes', { width: 4, height: 2, thickness: 0.25 });
expectExample('M10 hex bolt 40 mm long', 'Hex Bolt', { shaftRadius: 0.19685, shaftLength: 1.5748 });
// A plain cylinder now has its own example (no bore); a cylinder with a hole still gets Cylinder With Bore.
expectExample('a cylinder with a hole', 'Cylinder With Bore');
expectExample('a cylinder 2 inch diameter 3 inch tall', 'Cylinder', { radius: 1, height: 3 });
expectExample('a box 50mm x 30mm x 20mm', 'Open Top Box', { width: 1.9685, depth: 1.1811, height: 0.7874 });
expectExample('an L bracket 3 inch tall', 'L Bracket With Fillet', { legHeight: 3 });
expectExample('a washer with 1 inch outer diameter and 0.5 inch hole', 'Flat Washer', { outerRadius: 0.5, holeRadius: 0.25, thickness: (t) => t < 0.2 });
expectExample('a cube with a 1 inch hole', 'Block With Through Hole', { holeRadius: 0.5, width: (w, v) => w >= 2 && v.depth >= 2 && v.height >= 2 });
expectExample('a plate with 0.75 inch holes', 'Plate With Mounting Holes', {
  holeRadius: (r, v) => r > 0 && v.holeInset >= r * 1.5 && v.holeInset * 2 < Math.min(v.width, v.height),
});
expectExample('a picture frame 8x10 inch', 'Picture Frame', { outerWidth: 8, outerHeight: 10 });
expectExample('a heatsink with 20 fins', 'Heatsink With Linear Patterned Fins', {
  finCount: 20,
  finSpacing: (spacing, v) => spacing * 19 + v.finThickness <= v.baseWidth + 1e-6,
});
expectExample('a flange with six bolt holes, 100 mm diameter', 'Bolt Circle Flange', { boltCount: 6, flangeRadius: 1.9685 });
expectExample('a sphere 2 inch diameter', 'Sphere', { radius: 1 });
expectExample('a torus ring', 'Torus');
expectExample('a knob with knurling', 'Knurled Knob');
expectExample('a pen', 'Pen With Tip And Clip', { barrelRadius: 0.22, barrelLength: 4.5 });
expectExample('a cup 0.5 inch wide with a 3 inch bore', 'Cup With Handle', {
  // a hole larger than the part must be shrunk to fit, never emitted as-is
  cupRadius: (r) => r > 0,
});

// Dimension fallback used when the LLM dimension step is unavailable.
const gear = promptDimsFallback('a 2 inch diameter gear with 30 teeth, 0.5 inch thick');
if (gear.numTeeth === 30 && near(gear.radiusInches, 1) && near(gear.depthInches, 0.5)) console.log('PASS gear dims from prompt');
else { failures += 1; console.log(`FAIL gear dims from prompt — ${JSON.stringify(gear)}`); }
const cube = promptDimsFallback('a 10mm cube');
if (near(cube.widthInches, 0.3937) && near(cube.heightInches, 0.3937) && near(cube.depthInches, 0.3937)) console.log('PASS cube dims from prompt');
else { failures += 1; console.log(`FAIL cube dims from prompt — ${JSON.stringify(cube)}`); }
const none = parsePromptMeasurements('a pen');
if (!none.lengths.length && !none.counts.length && !none.triple) console.log('PASS no numbers → nothing applied');
else { failures += 1; console.log('FAIL no numbers → nothing applied'); }
const label = promptFeatureNames('create a 4 x 2 inch spur gear with 24 teeth');
if (label.featureLabel === 'Spur Gear' && label.featureName === 'spurGear') console.log('PASS feature name from prompt');
else { failures += 1; console.log(`FAIL feature name from prompt — ${JSON.stringify(label)}`); }

// When the AI's best attempt still has a design problem, a hand-checked example is used instead,
// but only for a clear match (two typed words, same kind of object). Typos must not stop it.
const { strongCuratedExample } = await import('../ai.js');
for (const [prompt, title] of [
  ['CReate me a TV with a enternet cable', 'TV With Stand And Ethernet Port'],
  ['A wheel with 6 spokes, 200 mm diameter, with a hub and an axle hole', 'Wheel With Spokes'],
  ['Create a coffee mug with a handle, 80 mm diameter', 'Cup With Handle'],
  ['a bracket', null],
  ['Phone stand with an angled back rest and a front lip', null],
]) {
  const found = strongCuratedExample(prompt, promptDimsFallback(prompt) || {});
  const got = found ? found.example.title : null;
  if (got === title && (!found || validateFeatureScriptStrict(found.code).ok)) console.log(`PASS strong example for "${prompt}" → ${title || 'none'}`);
  else { failures += 1; console.log(`FAIL strong example for "${prompt}" — got ${got || 'none'}, want ${title || 'none'}`); }
}

// A part in loose pieces lowers the bar to one typed word of the same kind of object.
{
  const prompt = 'a bottle with a screw cap';
  const strict = strongCuratedExample(prompt, promptDimsFallback(prompt) || {});
  const loose = strongCuratedExample(prompt, promptDimsFallback(prompt) || {}, { minScore: 2 });
  if (!strict && loose?.example.title === 'Bottle With Neck') console.log('PASS loose pieces: "a bottle with a screw cap" → Bottle With Neck');
  else { failures += 1; console.log(`FAIL loose pieces bottle — strict ${strict?.example.title}, loose ${loose?.example.title}`); }
}

if (failures) { console.log(`\n${failures} FALLBACK CHECK(S) FAILED`); process.exit(1); }
console.log('\nALL FALLBACK CHECKS PASSED');
