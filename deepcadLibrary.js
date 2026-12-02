/**
 * deepcadLibrary.js: prompt -> closest real DeepCAD part -> FeatureScript.
 *
 * data/deepcad_library_index.json.gz (names, keywords, offsets) and deepcad_library_shapes.bin
 * (the sequences) hold real parts from the DeepCAD dataset with their Text2CAD descriptions,
 * built by scripts/deepcad_library/build.mjs. How many depends on that build; libraryInfo()
 * reports the count once the index is loaded. Every part already
 * compiled with deepcadCompiler.js. Matching is BM25 over the part's name + keywords; a
 * candidate is only used when it covers the prompt's important words AND passes the same
 * "did it leave something out?" check as the DeepCAD model (hole counts, slots, L/T/U
 * profiles, stacked features). No model, no credits: instant and free.
 *
 * Data license: Text2CAD / DeepCAD, CC BY-NC-SA 4.0 (non-commercial).
 */
import { closeSync, existsSync, openSync, readFileSync, readSync } from "node:fs";
import { gunzipSync, inflateRawSync } from "node:zlib";
import { fileURLToPath } from "node:url";

// Index (names, keywords, byte offsets) is loaded on the first lookup; shapes stay on disk
// and only the chosen part's compressed sequence is read. Keeps the server small enough for
// Render's free tier (512 MB), where loading everything at once crashed it.
const INDEX_FILE = fileURLToPath(new URL("./data/deepcad_library_index.json.gz", import.meta.url));
const SHAPES_FILE = fileURLToPath(new URL("./data/deepcad_library_shapes.bin", import.meta.url));
const MIN_COVERAGE = Number(process.env.DEEPCAD_LIBRARY_MIN_COVERAGE || 0.75);

const STOPWORDS = new Set(("a an the and or of with without to for in on at by from into onto is are be it its this that "
  + "object shape part model cad design make create build generate me please can you i want need some one "
  + "has have having which where while each other also very slightly small large big simple basic "
  // dimension words describe sizes, not the shape ("80 mm wide" must not block a match)
  + "wide long tall thick high deep diameter radius width length height thickness depth size dimension dimensions").split(" "));

const stem = word => word.length > 4 && word.endsWith("es") && /(ch|sh|x|ss)es$/.test(word) ? word.slice(0, -2)
  : word.length > 3 && word.endsWith("s") && !word.endsWith("ss") ? word.slice(0, -1) : word;

export function tokenize(text) {
  return String(text || "").toLowerCase().replace(/[-_]/g, " ").replace(/[^a-z0-9 ]+/g, " ").split(/\s+/)
    .filter(word => word && !STOPWORDS.has(word) && !/^\d+(\.\d+)?$/.test(word) && !/^(mm|cm|in|inch|inches|ft)$/.test(word))
    .map(stem);
}

let index = null;

function load() {
  if (index) return index;
  if (!existsSync(INDEX_FILE) || !existsSync(SHAPES_FILE)) {
    index = { parts: [], df: new Map(), avgLength: 1 };
    return index;
  }
  const { parts: raw } = JSON.parse(gunzipSync(readFileSync(INDEX_FILE)).toString("utf8"));
  const df = new Map();
  let totalLength = 0;
  // Keep only what search needs (Render's free tier has 512 MB): name, counts, sequence string.
  const parts = raw.map(part => {
    const nameTokens = tokenize(part.name);
    const tokens = [...nameTokens, ...nameTokens, ...tokenize(part.keywords)]; // name counts twice
    const termCounts = {};
    for (const token of tokens) termCounts[token] = (termCounts[token] || 0) + 1;
    totalLength += tokens.length;
    for (const token of Object.keys(termCounts)) df.set(token, (df.get(token) || 0) + 1);
    return {
      uid: part.uid, name: part.name, count: part.count, kinds: part.kinds, ops: part.ops,
      at: part.at, len: part.len, // where the compressed sequence lives in the shapes file
      termCounts, length: tokens.length, nameTokens: [...new Set(nameTokens)], head: headNoun(part.name),
    };
  });
  index = { parts, df, avgLength: totalLength / Math.max(1, parts.length) };
  return index;
}

/** Cheap status for /health: never loads the index (health checks run constantly). */
export function libraryInfo() {
  return { available: existsSync(INDEX_FILE) && existsSync(SHAPES_FILE), parts: index ? index.parts.length : null };
}

export function readSequence(part) {
  const buffer = Buffer.alloc(part.len);
  const fd = openSync(SHAPES_FILE, "r");
  try {
    readSync(fd, buffer, 0, part.len, part.at);
  } finally {
    closeSync(fd);
  }
  return JSON.parse(inflateRawSync(buffer).toString("utf8"));
}

const COUNT_WORDS = { one: 1, single: 1, two: 2, pair: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, twelve: 12 };

/** "four bolt holes" -> Map { "hole" => 4 } (count before a noun, up to two words apart). */
// Words that sit between a count and its noun ("three radial spokes", "four evenly spaced holes").
const COUNT_ADJECTIVES = new Set(["evenly", "spaced", "equally", "small", "large", "circular", "round", "bolt", "screw",
  "mounting", "radial", "straight", "curved", "thin", "thick", "short", "long", "flat", "raised", "rectangular", "square",
  "triangular", "cylindrical", "hexagonal", "identical", "parallel", "vertical", "horizontal", "symmetrical", "outer",
  "inner", "protruding", "rounded", "smaller", "larger", "equal", "similar", "distinct", "separate", "additional", "lug"]);

function countedNouns(text) {
  const counts = new Map();
  const words = String(text || "").toLowerCase().replace(/[^a-z0-9 ]+/g, " ").split(/\s+/);
  words.forEach((word, i) => {
    const value = COUNT_WORDS[word] ?? (/^\d+$/.test(word) ? Number(word) : null);
    if (value === null) return;
    // Every noun of the short phrase after the number: "6 bolt holes" counts bolts AND holes,
    // so it is compared with "three peripheral holes".
    for (const next of words.slice(i + 1, i + 4)) {
      if (/^(mm|cm|in|inch|inches|ft)$/.test(next)) return; // a size, not a count
      if (STOPWORDS.has(next) || COUNT_WORDS[next] !== undefined || /^\d+$/.test(next)) return;
      if (/^[a-z]{3,}$/.test(next) && !COUNT_ADJECTIVES.has(next)) counts.set(stem(next), value);
    }
  });
  return counts;
}

/**
 * The phrase's head noun: last content word before "with/for/that/..." in the first
 * sentence ("A wall shelf bracket with ..." -> bracket; "The object is a curved, L-shaped
 * bracket with two holes" -> bracket). Shape adjectives at the end are skipped.
 */
// Words in front of a noun that describe its shape or size, not what kind of thing it is.
const SHAPE_WORDS = new Set(("rectangular cylindrical circular square round flat curved shaped mounted wall small large big tiny simple "
  + "hollow solid triangular hexagonal hex octagonal metal wooden plastic thin thick long short tall low angled rounded cubic oval "
  + "standard basic plain double single compact open closed u l t v z cross straight bent tapered stepped slotted perforated "
  + "decorative modern rectangle circle cylinder cube box shape object part component piece one two three four five six eight").split(" "));

function headPhraseTokens(text) {
  const firstSentence = String(text || "").toLowerCase().split(/[.;]/)[0];
  const first = firstSentence.split(/\b(?:with|for|that|which|having|where|made|in|on|at|of|and|featuring|consisting)\b/)[0];
  return tokenize(first).filter(token => !/^(shaped|like|style|type)$/.test(token));
}

/** The word naming what kind of `head` it is ("phone" in "phone stand"), or null (none, or only shape words). */
function kindWord(tokens, head) {
  const at = tokens.lastIndexOf(head);
  const before = at > 0 ? tokens[at - 1] : null;
  return before && !SHAPE_WORDS.has(before) && !/^\d/.test(before) ? before : null;
}

export function headNoun(text) {
  const firstSentence = String(text || "").toLowerCase().split(/[.;]/)[0];
  const first = firstSentence.split(/\b(?:with|for|that|which|having|where|made|in|on|at|of|and|featuring|consisting)\b/)[0];
  const tokens = tokenize(first).filter(token => !/^(shaped|like|style|type)$/.test(token));
  return tokens[tokens.length - 1] || null;
}

/** Top-k parts for a prompt: [{ part, score, coverage }], best first. */
export function searchLibrary(prompt, k = 12, { requireHead = true } = {}) {
  const { parts, df, avgLength } = load();
  const query = [...new Set(tokenize(prompt))];
  if (!parts.length || !query.length) return [];
  // requireHead: false (reference designs for the AI) ranks by shared words only.
  const head = requireHead ? headNoun(prompt) : null;
  const kind = head ? kindWord(headPhraseTokens(prompt), head) : null;
  const promptCounts = countedNouns(prompt);
  const N = parts.length;
  const idf = token => Math.log(1 + (N - (df.get(token) || 0) + 0.5) / ((df.get(token) || 0) + 0.5));
  const queryWeight = query.reduce((sum, token) => sum + idf(token), 0);
  const scored = [];
  for (const part of parts) {
    // The thing asked for must be the part's own main noun, not something it merely has:
    // "a handle" must not match "a bag with a handle"; "shelf bracket" is a bracket.
    if (head && part.head !== head) continue;
    // A different kind of the same thing: "phone stand" must not become "a TV stand".
    if (kind) {
      const partKind = kindWord(tokenize(String(part.name).toLowerCase().split(/[.;]/)[0]), head);
      if (partKind && partKind !== kind) continue;
    }
    let score = 0;
    let covered = 0;
    for (const token of query) {
      const tf = part.termCounts[token];
      if (!tf) continue;
      covered += idf(token);
      score += idf(token) * (tf * 2.2) / (tf + 1.2 * (0.25 + 0.75 * part.length / avgLength));
    }
    if (score <= 0) continue;
    // Counts must agree: "four bolt holes" must not match "three bolt holes".
    const partCounts = countedNouns(part.name);
    if ([...promptCounts].some(([noun, value]) => partCounts.has(noun) && partCounts.get(noun) !== value)) continue;
    // A stated count needs evidence: "6 bolt holes" needs a part described with six holes or
    // six bolts, not one that never says how many.
    if (head && [...new Set(promptCounts.values())].some(value => ![...promptCounts].some(([noun, v]) => v === value && partCounts.get(noun) === value))) continue;
    // Precision: share of the part's name the prompt accounts for ("a washer" should prefer
    // "a flat washer" over "a series of washers arranged in a sequence").
    let named = 0;
    for (const token of part.nameTokens) if (query.includes(token)) named += 1;
    const precision = named / Math.max(1, part.nameTokens.length);
    scored.push({ part, score: score * (0.4 + 0.6 * precision), coverage: covered / queryWeight, precision });
  }
  // Coverage first (does it mention what was asked?), then precision-weighted BM25, then popularity.
  scored.sort((a, b) => (b.coverage - a.coverage) || (b.score - a.score) || (b.part.count - a.part.count));
  return scored.slice(0, k);
}

/**
 * Best library part that covers the prompt and passes `accept(sequence)` (the caller's
 * missing-feature check). Returns { part, sequence, score, coverage } or null.
 */
// Geometry words: if the prompt asks for one, the part's description must have it too.
// (Use-context words such as "coat", "cable", "pipe" or "desk" never appear in the
// dataset's geometric descriptions, so they are not required.)
const FEATURE_WORDS = new Set(["hole", "teeth", "tooth", "slot", "compartment", "spoke", "prong", "groove", "boss", "rib",
  "fin", "notch", "keyway", "thread", "tab", "leg", "step", "channel", "cutout", "recess", "pocket", "flange", "hub",
  "arm", "post", "peg", "lip", "rim", "dome", "taper", "chamfer", "fillet", "hexagonal", "hex", "square", "round", "circular",
  "triangular", "curved", "l", "u", "t", "s", "z"]);
const FEATURE_ALIASES = { hex: "hexagonal", round: "circular" };
const MIN_HEAD_COVERAGE = Number(process.env.DEEPCAD_LIBRARY_MIN_HEAD_COVERAGE || 0.25);

function featureWordsCovered(prompt, part) {
  const words = tokenize(String(prompt).replace(/\b([lutsz])-shaped\b/gi, "$1shaped")).filter(token => FEATURE_WORDS.has(token));
  const have = new Set([...Object.keys(part.termCounts), ...tokenize(String(part.name).replace(/\b([lutsz])-shaped\b/gi, "$1shaped"))]);
  return words.every(word => have.has(word) || have.has(FEATURE_ALIASES[word]) || (word === "teeth" && have.has("tooth")) || (word === "tooth" && have.has("teeth")));
}

export function matchLibraryPart(prompt, accept = () => true) {
  return matchLibraryParts(prompt, accept, 1)[0] || null;
}

/** Up to `limit` parts that cover the prompt, best first (the caller test-builds them in turn). */
export function matchLibraryParts(prompt, accept = () => true, limit = 6) {
  const head = headNoun(prompt);
  const headMatched = Boolean(head);
  // "a candle holder" needs a part described as holding candles: any other holder (a flat plate
  // with a hole) built fine and was returned for candles, pencils and toothbrushes alike.
  const kind = head ? kindWord(headPhraseTokens(prompt), head) : null;
  const found = [];
  for (const candidate of searchLibrary(prompt, Math.max(12, limit * 4))) {
    if (kind && !candidate.part.termCounts[kind]) continue;
    // With the object noun already matched (searchLibrary requires it), only the requested
    // geometry features must be described; without it, most of the prompt must be covered.
    if (candidate.coverage < (headMatched ? MIN_HEAD_COVERAGE : MIN_COVERAGE)) break; // sorted by coverage
    if (headMatched && !featureWordsCovered(prompt, candidate.part)) continue;
    const sequence = readSequence(candidate.part);
    if (!accept(sequence)) continue;
    found.push({ part: candidate.part, sequence, score: candidate.score, coverage: candidate.coverage });
    if (found.length >= limit) break;
  }
  return found;
}
