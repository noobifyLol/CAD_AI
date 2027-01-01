/**
 * holeVolumeCheck.js: catches holes that do not go all the way through.
 *
 * The hole-count check only counts round faces, so a "bolt hole" cut 1.3 mm deep into an
 * 8 mm flange still passes (a 50 mm flange came back with four shallow pockets). For the two
 * plain shapes people ask for most, the volume a part with real through holes would have can
 * be worked out from the prompt alone:
 *   round:  "a round flange 50 mm across and 8 mm thick, with a 20 mm center hole and four 6 mm bolt holes"
 *   plate:  "a 60 x 40 x 6 mm mounting plate with four 5 mm holes"
 * When every size is stated, the outline matches, and the built part holds clearly more
 * material than that, the holes are blind. Anything the prompt does not fully state is skipped.
 */

const COUNT_WORDS = { one: 1, a: 1, an: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, twelve: 12 };
const NUM = "(\\d+(?:\\.\\d+)?)";
const UNIT = "(mm|millimet(?:er|re)s?|cm|in(?:ch(?:es)?)?\\b|\")";

function toMm(value, unit) {
  const u = String(unit || "").toLowerCase();
  if (u.startsWith("cm")) return value * 10;
  if (u.startsWith("in") || u === "\"") return value * 25.4;
  return value;
}

function sized(text, pattern) {
  const m = String(text).match(new RegExp(`${NUM}\\s*${UNIT}\\s*${pattern}`, "i"));
  return m ? toMm(Number(m[1]), m[2]) : null;
}

/** Every "N d-mm ... holes" group in the text, as [{ count, diameter }]. */
function holeGroups(text) {
  const groups = [];
  const re = new RegExp(`\\b(\\d{1,2}|one|an?|two|three|four|five|six|seven|eight|nine|ten|twelve)\\s+${NUM}\\s*${UNIT}\\s*(?:diameter\\s+|dia\\.?\\s+|wide\\s+)?(?:round\\s+|bolt\\s+|mounting\\s+|screw\\s+|through\\s+)?(holes?|bores?)\\b`, "gi");
  for (const m of String(text).matchAll(re)) {
    const count = COUNT_WORDS[m[1].toLowerCase()] ?? Number(m[1]);
    const diameter = toMm(Number(m[2]), m[3]);
    if (count >= 1 && count <= 64 && diameter > 0) groups.push({ count, diameter });
  }
  return groups;
}

const circle = d => Math.PI * (d / 2) ** 2;

/** The volume (mm³) and outline [sorted sizes, mm] of the part the prompt describes, or null. */
export function expectedThroughHolePart(prompt) {
  const text = String(prompt || "");
  if (!/\bholes?\b|\bbores?\b/i.test(text)) return null;
  if (/\b(blind|counter ?sunk|counter ?bored?|tapped|threaded|pocket|recess|chamfer|fillet|rounded|slot|boss|rib|gusset|lip|step|shoulder|hub)\b/i.test(text)) return null;
  // Round: flange, disc, washer, ring.
  if (/\b(flange|disc|disk|washer|ring|round plate|circular plate)\b/i.test(text)) {
    const thickness = sized(text, "(?:thick|thickness)\\b");
    if (!(thickness > 0)) return null;
    const outer = sized(text, "(?:across|diameter|dia\\.?|wide|od|outer diameter)\\b");
    if (!(outer > 0)) return null;
    let removed = 0;
    let smallest = Infinity;
    const center = text.match(new RegExp(`${NUM}\\s*${UNIT}\\s*(?:diameter\\s+)?(?:center|centre|central|middle)\\s+(?:hole|bore)`, "i"));
    let rest = text;
    if (center) {
      removed += circle(toMm(Number(center[1]), center[2]));
      smallest = circle(toMm(Number(center[1]), center[2]));
      rest = text.replace(center[0], " ");
    }
    const groups = holeGroups(rest);
    if (!groups.length && !center) return null;
    for (const group of groups) {
      removed += group.count * circle(group.diameter);
      smallest = Math.min(smallest, circle(group.diameter));
    }
    const volume = (circle(outer) - removed) * thickness;
    if (!(volume > 0)) return null;
    return { volume, outline: [thickness, outer, outer].sort((a, b) => a - b), shape: "round", smallestHole: smallest * thickness };
  }

  // Rectangular plate: "A x B x C mm".
  if (/\bplate\b/i.test(text)) {
    const dims = text.match(new RegExp(`${NUM}\\s*(?:mm|cm|in(?:ch(?:es)?)?)?\\s*[x×]\\s*${NUM}\\s*(?:mm|cm|in(?:ch(?:es)?)?)?\\s*[x×]\\s*${NUM}\\s*${UNIT}`, "i"));
    if (!dims) return null;
    const sizes = [dims[1], dims[2], dims[3]].map(v => toMm(Number(v), dims[4]));
    const groups = holeGroups(text);
    if (!groups.length) return null;
    const sorted = [...sizes].sort((a, b) => a - b);
    let removed = 0;
    let smallest = Infinity;
    for (const group of groups) {
      removed += group.count * circle(group.diameter);
      smallest = Math.min(smallest, circle(group.diameter));
    }
    const volume = (sorted[1] * sorted[2] - removed) * sorted[0];
    if (!(volume > 0)) return null;
    return { volume, outline: sorted, shape: "plate", smallestHole: smallest * sorted[0] };
  }
  return null;
}

/** Feedback when the holes in a fully stated flange or plate do not go through, or null. */
export function throughHoleVolumeFeedback(prompt, build) {
  const want = expectedThroughHolePart(prompt);
  const box = build?.metrics?.bbox_mm;
  const got = Number(build?.metrics?.volume_mm3);
  if (!want || !Array.isArray(box) || box.length !== 6 || !(got > 0)) return null;
  const outline = [box[3] - box[0], box[4] - box[1], box[5] - box[2]].sort((a, b) => a - b);
  // Only judge holes when the outline is the one asked for (otherwise the size check speaks).
  if (outline.some((value, k) => Math.abs(value - want.outline[k]) > Math.max(0.3, want.outline[k] * 0.03))) return null;
  const solid = want.shape === "round"
    ? circle(want.outline[2]) * want.outline[0]
    : want.outline[0] * want.outline[1] * want.outline[2];
  const holes = solid - want.volume;
  // Extra material worth at least half of the smallest hole and 0.4 % of the part: one hole
  // left half solid is caught, rounding and simulator noise are not. (2 % missed the Dec 31
  // plate: four 6 mm holes cut only 1.3 mm into a 5 mm plate added 1.4 % of its volume.)
  const extra = got - want.volume;
  if (!(holes > 0) || extra < Math.max(want.smallestHole * 0.5, want.volume * 0.004)) return null;
  const fmt = value => String(Math.round(value));
  return `The holes do not go all the way through: with through holes the part would be about ${fmt(want.volume)} mm³, `
    + `but it is ${fmt(got)} mm³, so some holes stop partway (blind pockets). Make every hole cutter start below the bottom face `
    + "and end above the top face (for example a cylinder from z = -1 mm to the thickness + 1 mm, or an extrude with "
    + "BoundingType.THROUGH_ALL), then subtract it.";
}
