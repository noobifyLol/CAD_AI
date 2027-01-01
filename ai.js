import { existsSync, readFileSync, readdirSync, writeFileSync, mkdirSync } from "node:fs";
import { applyPromptToExample, parsePromptMeasurements, promptDimsFallback, promptFeatureNames, snapDefaultsToStatedSizes, statedHoleDiameters } from "./promptDimensions.js";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import Groq from "groq-sdk";
import { isOnshapeConfigured, testCompileFeatureScript } from "./onshapeClient.js";
import { simulateFeatureScript } from "./simulatorClient.js";
import { FEATURESCRIPT_PLAN_JSON_SCHEMA, buildPlanSystemPrompt, normalizePlan, validatePlan, compilePlanToFeatureScript, missingNamedParts } from "./planCompiler.js";
import { autoAlignSweepProfiles, autoFixBoundTriples, autoFixCallKeys, autoFixUnitAliases, autoCloseOpenProfiles, autoDeclareMissingParams, autoFilterInnerLoops, autoFixQueryFilters, autoFixRevolveAxisAlongNormal, autoFixRuntimeTypes, checkFeatureScriptGeometry } from "./featureScriptGeometry.js";
import { localBuildFeatureScript } from "./localBuild.js";
import { autoFixMixedUnits } from "./unitFixer.js";
import { PART_KIT_PROMPT, appendAutoMerge, appendKeepLargest, autoCutOrphanCutters, autoFixCenterZ, autoFixKitTargets, ensurePartKit, guardFinishingOps, rewriteFSphere, resolveKitIds, stripPartKit } from "./partKit.js";
import { datasetReferenceBlock } from "./datasetReferences.js";
import { benchcadPart } from "./benchcadParts.js";
import { headNoun, libraryInfo } from "./deepcadLibrary.js";
import { AsyncLocalStorage } from "node:async_hooks";
import { throughHoleVolumeFeedback } from "./holeVolumeCheck.js";

// Live progress for the page: server.js runs a request inside progressContext with a
// callback, and reportProgress() calls it from anywhere in the pipeline.
export const progressContext = new AsyncLocalStorage();
function reportProgress(message) {
  try { progressContext.getStore()?.(String(message).slice(0, 1200)); } catch { /* progress is best effort */ }
}

const DEFAULT_CODE_GENERATION_MODEL = "openai/gpt-oss-120b";
// llama-3.1-8b-instant and llama-3.3-70b-versatile are gone from Groq entirely as of
// 2026-08-31 (confirmed via GET /openai/v1/models), same fate as llama-4-scout below.
const DEFAULT_STRONG_TEXT_MODEL = "qwen/qwen3.8-27b";
const DEFAULT_FAST_MODEL = "openai/gpt-oss-20b";
// The AI choosing a part from the datasets (datasetChooser.js); DATASET_CHOICE=false turns it off.
const ENABLE_DATASET_CHOICE = process.env.DATASET_CHOICE !== "false";

const CODE_GENERATION_MODEL = process.env.GROQ_GENERATION_MODEL
  || process.env.GROQ_CODE_MODEL
  || DEFAULT_CODE_GENERATION_MODEL;
const TEXT_MODEL = process.env.GROQ_MODEL || DEFAULT_STRONG_TEXT_MODEL;
const FAST_MODEL = process.env.GROQ_FAST_MODEL || DEFAULT_FAST_MODEL;
const COMPLEX_MODEL = process.env.GROQ_COMPLEX_MODEL || CODE_GENERATION_MODEL;
const DIM_MODEL = process.env.GROQ_DIM_MODEL || COMPLEX_MODEL;
const FALLBACK_MODEL = process.env.GROQ_FALLBACK_MODEL || DEFAULT_STRONG_TEXT_MODEL;
// llama-4-scout was decommissioned by Groq and no vision-capable replacement exists
// on this account (verified against GET /openai/v1/models on 2026-07-23). Kept as the
// default only so an explicit GROQ_VISION_MODEL override still works; callGroqVisionLLM
// refuses the dead default with a clear message instead of a cryptic 404.
const DEAD_VISION_MODEL = "meta-llama/llama-4-scout-17b-16e-instruct";
const VISION_MODEL = process.env.GROQ_VISION_MODEL || DEAD_VISION_MODEL;
// Extra last-resort code model: separate per-model TPM bucket from llama/gpt-oss.
// qwen3.6-27b was retired by Groq (404 model_not_found, 2026-10); its successor is live.
const EXTRA_CODE_FALLBACK_MODEL = process.env.GROQ_EXTRA_FALLBACK_MODEL || "qwen/qwen3.8-27b";
const GENERATION_STRATEGY = String(process.env.CAD_GENERATION_MODE || "ai_first").toLowerCase();
// The live generation path uses a strict validated FeatureScript skeleton by default.
// Set USE_VALIDATED_TEMPLATES=false only when intentionally testing free-form prompting.
const USE_VALIDATED_TEMPLATES = String(process.env.USE_VALIDATED_TEMPLATES || "true").toLowerCase() !== "false";
const ALLOW_TEMPLATE_FALLBACK = String(process.env.ALLOW_TEMPLATE_FALLBACK || "false").toLowerCase() === "true";
const GUARANTEED_BOX_FALLBACK = String(process.env.CAD_GUARANTEED_BOX_FALLBACK || "false").toLowerCase() === "true";
const GUARANTEED_OPERATION_COMPILER =String(process.env.CAD_GUARANTEED_OPERATION_COMPILER || "false").toLowerCase() === "true";
const ENABLE_OPERATION_COMPILER_FALLBACK =String(process.env.CAD_ENABLE_OPERATION_COMPILER_FALLBACK || "false").toLowerCase() === "true";
// Tier 2: for prompts with no strong curated-example match, ask the model for a typed
// JSON build plan and compile it deterministically instead of asking for raw code.
const ENABLE_PLAN_COMPILER = String(process.env.CAD_ENABLE_PLAN_COMPILER || "true").toLowerCase() !== "false";

// ------------------------------
// Model configuration
// ------------------------------
const GROQ_TIMEOUT_MS = Number(process.env.GROQ_TIMEOUT_MS || 120000);
const RAW_GROQ_MAX_COMPLETION_TOKENS = Number(process.env.GROQ_MAX_COMPLETION_TOKENS || 8192);
const GROQ_MAX_COMPLETION_TOKENS = Number.isFinite(RAW_GROQ_MAX_COMPLETION_TOKENS) ? RAW_GROQ_MAX_COMPLETION_TOKENS : 8192;
const RAW_GROQ_CODE_MAX_COMPLETION_TOKENS = Number(process.env.GROQ_CODE_MAX_COMPLETION_TOKENS || process.env.GROQ_GENERATION_MAX_COMPLETION_TOKENS || GROQ_MAX_COMPLETION_TOKENS || 8192);
// Floor lowered from 4096: on this account's 8000 TPM (tokens/minute) free tier, a 4096-token
// completion floor alone reserved over half the whole budget before a single prompt token was
// counted, so nearly every generation call 413'd on the first attempt and had to shrink-retry.
// 1200 still leaves room for a real FeatureScript file; chat()'s automatic shrink-on-413 logic
// still raises or lowers this per request based on the actual reported TPM limit.
const GROQ_CODE_MAX_COMPLETION_TOKENS = Math.max(
  1200,
  Number.isFinite(RAW_GROQ_CODE_MAX_COMPLETION_TOKENS) ? RAW_GROQ_CODE_MAX_COMPLETION_TOKENS : GROQ_MAX_COMPLETION_TOKENS
);
const GROQ_MAX_PROMPT_CHARS = Number(process.env.GROQ_MAX_PROMPT_CHARS || 160000);
const GROQ_TEMPERATURE = Number(process.env.GROQ_TEMPERATURE || 0.2);
const VISION_TIMEOUT_MS = Number(process.env.VISION_TIMEOUT_MS || 12000);
const VISION_MAX_TOKENS = Number(process.env.GROQ_VISION_MAX_TOKENS || 800);
const CAD_CANDIDATE_COUNT = Math.max(1, Math.min(9, Number(process.env.CAD_CANDIDATE_COUNT || 3)));
const CAD_REPAIR_ATTEMPTS = Math.max(1, Math.min(3, Number(process.env.CAD_REPAIR_ATTEMPTS || 1)));
const CAD_RETRIEVAL_WORKERS = Math.max(1, Math.min(6, Number(process.env.CAD_RETRIEVAL_WORKERS || 3)));
const MULTI_KEY_ENABLED = String(process.env.GROQ_MULTI_KEY_ENABLED || "true").toLowerCase() !== "false";
const MAX_RETRIEVED_SNIPPETS = Math.max(1, Math.min(6, Number(process.env.CAD_MAX_RETRIEVED_SNIPPETS || 6)));
const MAX_RETRIEVED_SNIPPET_CHARS = Math.max(400, Math.min(4000, Number(process.env.CAD_MAX_RETRIEVED_SNIPPET_CHARS || 2200)));
const MAX_OMNI_SUMMARY_CHARS = Math.max(400, Math.min(2400, Number(process.env.CAD_MAX_OMNI_SUMMARY_CHARS || 1100)));
export const STRICT_FEATURESCRIPT_TEMPLATE = `FeatureScript 2931;
import(path : "onshape/std/geometry.fs", version : "2931.0");

annotation { "Feature Type Name" : "Template Driven Part" }
export const templateDrivenPart = defineFeature(function(context is Context, id is Id, definition is map)
    precondition
    {
        annotation { "Name" : "Plane", "Filter" : GeometryType.PLANE, "MaxNumberOfPicks" : 1 }
        definition.location is Query;

        annotation { "Name" : "Width" }
        isLength(definition.width, { (inch) : [0.1, 2.0, 24.0] } as LengthBoundSpec);

        annotation { "Name" : "Height" }
        isLength(definition.height, { (inch) : [0.1, 1.5, 24.0] } as LengthBoundSpec);

        annotation { "Name" : "Depth" }
        isLength(definition.depth, { (inch) : [0.05, 0.5, 12.0] } as LengthBoundSpec);
    }
    {
        var skPlane = isQueryEmpty(context, definition.location)
            ? plane(WORLD_ORIGIN, Z_DIRECTION)
            : evPlane(context, { "face" : definition.location });

        var halfWidth = definition.width / 2;
        var halfHeight = definition.height / 2;
        var profileSketch = newSketchOnPlane(context, id + "profileSketch", { "sketchPlane" : skPlane });
        skRectangle(profileSketch, "profile", {
            "firstCorner" : vector((-halfWidth) / inch, (-halfHeight) / inch) * inch,
            "secondCorner" : vector(halfWidth / inch, halfHeight / inch) * inch
        });
        skSolve(profileSketch);

        opExtrude(context, id + "body", {
            "entities"  : qSketchRegion(id + "profileSketch"),
            "direction" : skPlane.normal,
            "endBound"  : BoundingType.BLIND,
            "endDepth"  : definition.depth
        });
    });`;

export const FS_COMPILER_AGENT_CONTRACT = `FEATURESCRIPT 2931 COMPILER-AGENT CONTRACT
Output policy:
- Return JSON only with featureName, featureLabel, reasoning, and code.
- The code field must be one complete FeatureScript 2931 file with exactly one exported defineFeature.
- Preserve the app response contract outside the model, but candidates themselves use only the strict JSON schema.
- Do not truncate the code. Output the COMPLETE FeatureScript from start to finish.
- Never use placeholders or comments like "// rest of code here", "// TODO", "...", or omitted sections.

Required structural template:
You MUST follow this template's exact module structure: FeatureScript version, geometry import, annotation block, one export const defineFeature, precondition block, and feature body block.
You may rename the feature, labels, parameters, and internal operation logic to match the user request, but do not invent a different top-level structure.

${STRICT_FEATURESCRIPT_TEMPLATE}

Template discipline:
- Keep the annotation { "Feature Type Name" : "..." } block directly above the exported feature.
- Keep all user parameters in precondition. Put executable code only in the second body block.
- Keep exactly one exported defineFeature.
- Before responding, self-check that the file begins with FeatureScript 2931; and ends with the closing "});".

Hard FeatureScript syntax rules:
1. const is allowed only at module top level, or for helper lambda assignments at the direct top level of the feature body. Inside if/else/for/while blocks, use var.
2. Helper lambdas inside the feature body must be untyped and must end with a semicolon: const helper = function(x, y) { ... };
3. FeatureScript has no ++ or -- operators. Use += 1 or -= 1.
4. FeatureScript arrays do not have .length. Use size(array) or track a counter.
5. Numeric preconditions never use a "Default" annotation key. Defaults belong in the bounds triple.
6. Length bounds use explicit LengthBoundSpec, for example isLength(definition.width, { (inch) : [0.1, 1.0, 10.0] } as LengthBoundSpec);
7. Integer and degree-like bounds use IntegerBoundSpec, for example isInteger(definition.numTeeth, { (unitless) : [6, 20, 200] } as IntegerBoundSpec);
8. The precondition block contains declarations only. No var declarations, sketches, loops, conditionals, operation calls, or plane evaluation.
9. Every sketch with entities must call skSolve(sketchVar) before opExtrude, opRevolve, opLoft, or opSweep consumes it.
10. qSketchRegion must receive the sketch id expression, such as qSketchRegion(id + "sk1"), never the sketch variable.
11. isLength parameters already carry Length units. Do not multiply definition.lengthParam by * inch in the body; divide by inch only when a unitless vector coordinate is needed.`;
const PROJECT_ROOT = fileURLToPath(new URL(".", import.meta.url));
const FS_EXAMPLES_DIR = join(PROJECT_ROOT, "data", "fs_examples");
const SOURCE_KNOWLEDGE_PATH = join(PROJECT_ROOT, "data", "sourceKnowledge.new.json");
const DATASET_SUMMARY_PATH = join(PROJECT_ROOT, "data", "cadDatasetSummaries.json");
const CAPTION_PAIRS_PATH = join(PROJECT_ROOT, "data", "captionGeometryPairs.json");
const LOCAL_OMNI_SUMMARY_PATHS = [
  join(PROJECT_ROOT, "docs", "research_summaries", "cad_mllm_and_omni_cad.md"),
  join(PROJECT_ROOT, "docs", "research_summaries", "local_omni_cad_dataset.md"),
  join(PROJECT_ROOT, "docs", "research_summaries", "deepcad.md"),
  join(PROJECT_ROOT, "docs", "research_summaries", "cambridge_text_to_design.md"),
];
const NUMBERED_SHARED_GROQ_KEYS = [
  "GROQ_API_KEY",
  "GROQ_API_KEY2",
  "GROQ_API_KEY3",
  "GROQ_API_KEY4",
  "GROQ_API_KEY5",
  "GROQ_API_KEY6",
  "GROQ_API_KEY7",
  "GROQ_API_KEY8",
  "GROQ_API_KEY9",
];
const FIXED_KEY_SLOT_SEQUENCE = ["k1", "k2", "k3", "k4", "k5", "k6", "k7", "k8", "k9"];
const STAGE_API_KEY_ENV = {
  shared: ["GROQ_API_KEYS", ...NUMBERED_SHARED_GROQ_KEYS],
  dimensions: ["GROQ_DIM_API_KEYS", "GROQ_DIM_API_KEY"],
  planning: ["GROQ_PLAN_API_KEYS", "GROQ_PLAN_API_KEY"],
  retrieval: ["GROQ_RETRIEVAL_API_KEYS", "GROQ_RETRIEVAL_API_KEY"],
  generation: ["GROQ_GENERATION_API_KEYS", "GROQ_GENERATION_API_KEY"],
  repair: ["GROQ_REPAIR_API_KEYS", "GROQ_REPAIR_API_KEY"],
  validation: ["GROQ_VALIDATION_API_KEYS", "GROQ_VALIDATION_API_KEY"],
  vision: ["GROQ_VISION_API_KEYS", "GROQ_VISION_API_KEY"],
};
const groqClientCache = new Map();
const stageCursor = new Map();
// Keys Groq rejected as invalid or expired (401). Their slots hand requests to the next live key,
// so the slot labels (and the org each slot belongs to) stay the same for the others.
const deadGroqKeys = new Set();

function isDeadKeyError(err) {
  const text = `${err?.status || ""} ${err?.message || ""} ${err?.error?.error?.code || ""}`;
  return Number(err?.status) === 401 || /401.*(invalid_api_key|expired_api_key|Invalid API Key)|invalid_api_key|expired_api_key/i.test(text);
}

function markKeyDead(credential, err) {
  if (!credential?.apiKey || deadGroqKeys.has(credential.apiKey) || !isDeadKeyError(err)) return false;
  deadGroqKeys.add(credential.apiKey);
  console.warn(`[Groq] Key slot ${credential.slotLabel} was rejected as invalid or expired; its requests go to the next working key from now on. Replace that key in the environment.`);
  return true;
}

export function deadGroqKeySlots() {
  try {
    return getStageKeyPool("generation").map((key, index) => deadGroqKeys.has(key) ? `k${index + 1}` : null).filter(Boolean);
  } catch {
    return [];
  }
}
let cachedFsExampleLibrary = null;
let cachedOmniSummaryText = null;
let cachedSourceKnowledgeRows = null;
let cachedDatasetSummaryRows = null;
let cachedCaptionPairRows = null;

function splitEnvList(rawValue) {
  return String(rawValue || "")
    .split(/[\r\n,;]+/)
    .map(value => value.trim())
    .filter(Boolean);
}

function uniqueStrings(values) {
  return [...new Set(values.filter(Boolean))];
}

function selectCodeGenerationModel() {
  return CODE_GENERATION_MODEL;
}

function codeGenerationFallbackModels(primaryModel = CODE_GENERATION_MODEL) {
  return uniqueStrings([
    COMPLEX_MODEL,
    DEFAULT_CODE_GENERATION_MODEL,
    // Its own 8000 tokens a minute per org; qwen's 1000 output tokens a minute cannot hold a file.
    DEFAULT_FAST_MODEL,
    FALLBACK_MODEL,
    TEXT_MODEL,
    EXTRA_CODE_FALLBACK_MODEL,
  ]).filter(candidate => candidate && candidate !== primaryModel);
}

function loadStageKeys(stage) {
  const sharedKeys = uniqueStrings(
    (STAGE_API_KEY_ENV.shared || []).flatMap(name => splitEnvList(process.env[name]))
  );
  const stageKeys = uniqueStrings(
    (STAGE_API_KEY_ENV[stage] || []).flatMap(name => splitEnvList(process.env[name]))
  );
  return uniqueStrings(stageKeys.length ? stageKeys : sharedKeys);
}

function getStageKeyPool(stage = "generation") {
  const requestedStage = Object.prototype.hasOwnProperty.call(STAGE_API_KEY_ENV, stage) ? stage : "generation";
  const pool = loadStageKeys(requestedStage);
  if (!pool.length) {
    throw new Error("Missing Groq API key configuration. Set GROQ_API_KEY or GROQ_API_KEYS.");
  }
  return MULTI_KEY_ENABLED ? pool : [pool[0]];
}

function stableHash(input) {
  let hash = 0;
  const text = String(input || "");
  for (let index = 0; index < text.length; index += 1) {
    hash = ((hash << 5) - hash) + text.charCodeAt(index);
    hash |= 0;
  }
  return Math.abs(hash);
}

function pickStageCredential(stage = "generation", affinity = "", keySlot = null) {
  const pool = getStageKeyPool(stage);
  let slotIndex = 0;
  const requestedSlot = keySlot;

  if (requestedSlot && /^k\d+$/i.test(String(requestedSlot))) {
    const explicitIndex = Math.max(0, Number(String(requestedSlot).slice(1)) - 1);
    slotIndex = explicitIndex % pool.length;
  } else if (affinity) {
    slotIndex = stableHash(`${stage}:${affinity}`) % pool.length;
  } else {
    const current = stageCursor.get(stage) || 0;
    slotIndex = current % pool.length;
    stageCursor.set(stage, current + 1);
  }

  const chosen = slotIndex;
  for (let step = 0; step < pool.length && deadGroqKeys.has(pool[slotIndex]); step += 1) {
    slotIndex = (slotIndex + 1) % pool.length;
  }
  const redirected = slotIndex !== chosen;
  return {
    apiKey: pool[slotIndex],
    slotIndex,
    slotLabel: redirected
      ? `k${slotIndex + 1}`
      : requestedSlot && /^k\d+$/i.test(String(requestedSlot))
        ? String(requestedSlot).toLowerCase()
        : `${stage}-slot-${slotIndex + 1}`,
    poolSize: pool.length,
  };
}

function getGroqClient(apiKey, timeout) {
  const cacheKey = `${timeout}:${apiKey}`;
  if (!groqClientCache.has(cacheKey)) {
    groqClientCache.set(cacheKey, new Groq({
      apiKey,
      timeout,
      maxRetries: 0,
    }));
  }
  return groqClientCache.get(cacheKey);
}

function loadFsExampleLibrary() {
  if (cachedFsExampleLibrary) return cachedFsExampleLibrary;
  if (!existsSync(FS_EXAMPLES_DIR)) {
    cachedFsExampleLibrary = [];
    return cachedFsExampleLibrary;
  }

  const manifest = {};
  const manifestPath = join(FS_EXAMPLES_DIR, "manifest.json");
  if (existsSync(manifestPath)) {
    try {
      for (const entry of JSON.parse(readFileSync(manifestPath, "utf8")).examples || []) {
        if (entry?.file) manifest[entry.file] = entry;
      }
    } catch (err) {
      console.warn(`[AI] Could not parse fs_examples manifest: ${err.message}`);
    }
  }

  // Only manifest-listed files are vetted examples. Other .fs files in the folder
  // (e.g. drafts) must never be injected into prompts or returned as a fallback.
  const listed = Object.keys(manifest).length > 0;
  cachedFsExampleLibrary = readdirSync(FS_EXAMPLES_DIR)
    .filter(fileName => fileName.endsWith(".fs") && (!listed || manifest[fileName]))
    .map(fileName => {
      const fullPath = join(FS_EXAMPLES_DIR, fileName);
      const meta = manifest[fileName] || {};
      return {
        id: basename(fileName, ".fs"),
        fileName,
        title: meta.title || basename(fileName, ".fs"),
        keywords: Array.isArray(meta.keywords) && meta.keywords.length
          ? meta.keywords.map(keyword => String(keyword).toLowerCase())
          : basename(fileName, ".fs").split(/[_-]+/),
        lesson: meta.lesson || "",
        content: readFileSync(fullPath, "utf8"),
      };
    });

  return cachedFsExampleLibrary;
}

// A prompt that simply names a hand-checked example ("a vase", "a coffee mug", "a pen", "a
// picture frame") gets that example, like the standard parts: verified, parametric, instant.
// Use words that do not change the shape are allowed; sizes, counts or features go to the AI.
// Bare primitives are left out ("a cube" must not become the block with a through hole).
const EXAMPLE_FILLER = new Set(("a an the one some me my please make create design model draw generate build give need want i can you "
  + "could would like part cad onshape featurescript simple basic standard small large big little typical normal plain regular metal steel "
  + "aluminum plastic wooden wood glass ceramic 3d printed printable flower coffee tea water beer wine kitchen desk office with and").split(" "));
const EXAMPLE_PRIMITIVES = new Set("box cube block cuboid cylinder plate disc disk tube pipe rod bar ring".split(" "));

export function plainCuratedExample(prompt) {
  // A motor size like "NEMA 17" is part of the name, not a dimension.
  // "3 ring binder" is a name too.
  const text = String(prompt || "").toLowerCase().replace(/\bnema\s*-?\s*\d+\b/g, "nema")
    .replace(/\b3\s*-?\s*ring\b/g, "three ring").replace(/\b2\s*-?\s*ring\b/g, "two ring");
  if (/\d/.test(text)) return null;
  const asked = text.replace(/[^a-z\s-]/g, " ").split(/[\s-]+/).filter(Boolean).filter(w => !EXAMPLE_FILLER.has(w));
  if (!asked.length || asked.length > 4) return null;
  const singular = w => (w.length > 3 && w.endsWith("s") && !w.endsWith("ss") ? w.slice(0, -1) : w);
  const last = asked[asked.length - 1];
  if (EXAMPLE_PRIMITIVES.has(last) || EXAMPLE_PRIMITIVES.has(singular(last))) return null;
  // The whole request is one of an example's keywords ("a bedside table", "a rowboat", "a sedan").
  // Tried first with filler words kept, so "a wood screw" is the wood screw, not any screw.
  const bare = text.replace(/[^a-z\s-]/g, " ").split(/\s+/)
    .filter(w => w && !/^(a|an|the|one|some|me|my|please|make|create|design|model|draw|generate|build|give|need|want|i|can|you|could|would|like)$/.test(w));
  // Only examples whose keywords name what they are (first keyword = the title's object); others
  // list how they are built ("assembly, union, robot, table").
  const namedExamples = loadFsExampleLibrary().filter(example => example.title.toLowerCase().includes(String(example.keywords[0] || "").toLowerCase()));
  for (const phrase of [bare.join(" "), asked.join(" "), asked.map(singular).join(" ")]) {
    const hits = namedExamples.filter(example => example.keywords.some(k => k.toLowerCase() === phrase));
    // "a screw": the example called a screw before one that only lists screw as a keyword.
    const named = hits.find(example => example.title.toLowerCase().includes(phrase)) || hits[0];
    if (named) return named;
  }
  let best = null;
  for (const example of loadFsExampleLibrary()) {
    const titleWords = example.title.toLowerCase().split(/[\s-]+/);
    const keywords = example.keywords.map(k => k.toLowerCase());
    const vocab = new Set([...titleWords, ...keywords, ...keywords.flatMap(k => k.split(/[\s-]+/))]);
    // The object asked for must be what the example IS: in its title or its first keywords.
    const head = [last, singular(last)].find(w => titleWords.includes(w) || keywords.slice(0, 3).includes(w));
    if (!head) continue;
    // "headphones" is not a Headphone Stand: a word that only describes the example's object
    // (not its last title word, not its first keyword) does not make it the thing asked for.
    const objectWord = titleWords[titleWords.length - 1];
    if (head !== objectWord && keywords[0] !== head && !asked.some(w => w === objectWord || singular(w) === objectWord)) continue;
    if (!asked.every(w => vocab.has(singular(w)) || vocab.has(w))) continue;
    const score = (titleWords.includes(head) ? 10 : 0) - Math.max(0, keywords.indexOf(head));
    if (!best || score > best.score) best = { example, score };
  }
  return best ? best.example : null;
}

// ── Plain primitives: built by the tested templates, never by the AI ─────────
// "a cube", "a 2 inch cube", "a cylinder 3 inches tall with a 1 inch radius", "a hexagonal prism",
// "a tube", "a ring", "a plate with 4 holes". The AI sometimes laid a cylinder on its side, gave
// "a tube" a square section or made a triangular prism a wall on a slab.
const PRIMITIVE_WORDS = new Set(("a an the one of with and by x in inch inches mm millimeter millimeters cm centimeter centimeters m meter meters ft foot feet "
  + "tall high height wide width long length thick thickness deep depth diameter dia radius across outer inner od id wall walls side sides sided "
  + "hole holes center centre centered through simple basic plain solid round regular small large big make create model draw design give me please "
  + "cube box block cuboid cylinder cylindrical rod disc disk puck cone tube pipe ring prism plate slab sheet rectangular square "
  + "triangle triangular pentagon pentagonal hexagon hexagonal hex heptagonal octagon octagonal").split(" "));
const POLYGON_SIDES = { triangle: 3, triangular: 3, square: 4, pentagon: 5, pentagonal: 5, hexagon: 6, hexagonal: 6, hex: 6, heptagonal: 7, octagon: 8, octagonal: 8 };

/** Template dims for a plain primitive prompt, or null when it asks for anything else. */
export function plainPrimitiveDims(prompt) {
  const text = String(prompt || "").toLowerCase();
  const words = text.replace(/(\d)\s*(mm|cm|in|"|ft)\b/g, "$1 $2").replace(/[^a-z0-9.\s-]/g, " ").split(/[\s-]+/).filter(Boolean);
  const contentWords = words.filter(w => !/^\d*\.?\d+$/.test(w) && !COUNT_WORDS[w]);
  if (!contentWords.length || contentWords.some(w => !PRIMITIVE_WORDS.has(w))) return null;
  const has = re => re.test(text);
  const m = promptDimsFallback(prompt);
  const hole = has(/\bholes?\b/);
  const height = m.heightInches ?? m.depthInches ?? m.shaftLengthInches;
  let dims = null;
  if (has(/\bplate|slab|sheet\b/)) {
    const count = m.numHoles ?? (hole ? 1 : 0);
    const width = m.widthInches ?? 4;
    // "6 x 4 x 0.25" gives all three; otherwise the plate is 3/4 as deep as it is wide, 1/4 in thick.
    const both = m.heightInches && m.depthInches;
    const plate = { widthInches: width, heightInches: both ? m.heightInches : width * 0.75, depthInches: both ? m.depthInches : (m.depthInches ?? 0.25) };
    dims = count > 0
      ? { shape: "PLATE_HOLES", ...plate, numHoles: count, holeRadiusInches: m.holeRadiusInches ?? Math.min(0.25, width / (count + 1) / 4) }
      : { shape: "PLATE", ...plate };
  } else if (has(/\bprism\b/) || Object.keys(POLYGON_SIDES).some(w => words.includes(w)) && !has(/\b(cube|box|block|cuboid|plate|tube|pipe|ring)\b/)) {
    const sides = m.sides ?? POLYGON_SIDES[words.find(w => POLYGON_SIDES[w])] ?? null;
    if (!sides) return null;
    if (sides === 4) dims = { shape: "BOX", widthInches: m.widthInches ?? 2, heightInches: m.widthInches ?? 2, depthInches: height ?? 2 };
    else dims = { shape: "POLYGON", sides, radiusInches: m.radiusInches ?? 1, depthInches: height ?? 2 };
  } else if (has(/\b(cube|box|block|cuboid)\b/)) {
    // The template's x is width, y is "height" and z (the extrude) is "depth". "4 x 3 x 2" fills
    // all three (z = 2, the usual height); a lone "3 inches tall" or "1 inch thick" is z.
    const side = m.widthInches ?? 2;
    if (has(/\bcube\b/)) dims = { shape: "BOX", widthInches: side, heightInches: side, depthInches: side };
    else {
      const both = m.heightInches && m.depthInches;
      dims = { shape: "BOX", widthInches: side, heightInches: both ? m.heightInches : side * 0.75, depthInches: both ? m.depthInches : (m.heightInches ?? m.depthInches ?? side * 0.5) };
    }
    if (hole) dims.holeRadiusInches = m.holeRadiusInches ?? Math.min(dims.widthInches, dims.heightInches) * 0.15;
  } else if (has(/\b(tube|pipe)\b/)) {
    const radius = m.radiusInches ?? 0.75;
    dims = { shape: "PIPE", radiusInches: radius, wallThicknessInches: m.wallThicknessInches ?? (m.holeRadiusInches ? radius - m.holeRadiusInches : radius * 0.2), shaftLengthInches: height ?? 4, depthInches: height ?? 4 };
  } else if (has(/\bring\b/)) {
    const radius = m.radiusInches ?? 1;
    dims = { shape: "WASHER", radiusInches: radius, holeRadiusInches: m.holeRadiusInches ?? radius * 0.6, depthInches: m.depthInches ?? m.heightInches ?? 0.25 };
  } else if (has(/\bcone\b/)) {
    const radius = m.radiusInches ?? 1;
    dims = { shape: "CONE", radiusInches: radius, widthInches: radius * 2, heightInches: height ?? 2, depthInches: height ?? 2 };
  } else if (has(/\b(cylinder|cylindrical|rod|disc|disk|puck)\b/)) {
    const flat = has(/\b(disc|disk|puck)\b/);
    dims = { shape: "CYLINDER", radiusInches: m.radiusInches ?? (has(/\brod\b/) ? 0.25 : 1), depthInches: height ?? (flat ? 0.25 : has(/\brod\b/) ? 4 : 2) };
    if (hole) dims.holeRadiusInches = m.holeRadiusInches ?? dims.radiusInches * 0.3;
  }
  if (!dims) return null;
  const label = text.replace(/^(a|an|the)\s+/, "").replace(/\s+/g, " ").trim().slice(0, 40);
  return { ...dims, featureName: "simpleShape", featureLabel: label ? label[0].toUpperCase() + label.slice(1) : "Simple Shape", confidence: "HIGH" };
}

// Pick the compile-verified example(s) whose keywords best match the prompt.
// These are injected as few-shot grounding so the model sees real, validated
// FeatureScript for the requested kind of geometry, not just prose rules.
function selectFsExamplesForPrompt(prompt = "", dims = {}, limit = 1, minScore = 1) {
  // Words the user actually typed outweigh words derived from the inferred
  // shape, so "create a pen" picks the pen example over a generic cylinder.
  const promptText = String(prompt || "").toLowerCase();
  const shapeText = String(dims.shape || "").toLowerCase().replace(/_/g, " ");
  const library = loadFsExampleLibrary();
  // How many examples share a keyword: a keyword unique to one example ("torus")
  // breaks a tie against a common one ("ring") without outweighing a real match.
  const keywordSpread = new Map();
  for (const example of library) {
    for (const keyword of new Set(example.keywords)) keywordSpread.set(keyword, (keywordSpread.get(keyword) || 0) + 1);
  }
  const scored = library
    .map(example => {
      let score = 0;
      let earliest = Infinity;
      const countedWords = new Set(); // "hole" and "holes" must not both score "holes"
      for (const keyword of example.keywords) {
        if (!keyword) continue;
        const rarity = 0.5 / (keywordSpread.get(keyword) || 1);
        if (keyword.includes(" ")) {
          const at = promptText.indexOf(keyword);
          if (at >= 0) {
            score += 4 + rarity;
            earliest = Math.min(earliest, at);
          } else if (shapeText.includes(keyword)) score += 1;
          continue;
        }
        // Allow simple inflections: knurl → knurling/knurled, spoke → spokes.
        const wordPattern = new RegExp(`\\b${keyword.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?:s|es|ed|ing|ling)?\\b`);
        const match = promptText.match(wordPattern);
        if (match) {
          if (countedWords.has(`${match.index}:${match[0]}`)) continue;
          countedWords.add(`${match.index}:${match[0]}`);
          score += 2 + rarity;
          earliest = Math.min(earliest, match.index);
        } else if (wordPattern.test(shapeText)) score += 1;
      }
      // People name the object first ("a flange with bolt holes"): an earlier
      // match breaks ties, but is worth less than one more matching word.
      if (Number.isFinite(earliest)) score += 0.3 * (1 - earliest / Math.max(promptText.length, 1));
      return { example, score };
    })
    .filter(entry => entry.score >= Math.max(1, minScore))
    .sort((a, b) => b.score - a.score);
  return scored.slice(0, Math.max(1, limit)).map(entry => entry.example);
}

function buildFsExamplePromptBlock(prompt, dims, { limit = 1, maxChars = 3600 } = {}) {
  if (dims?.shape === "GEAR_SPUR") return ""; // gears carry their own validated template
  const examples = selectFsExamplesForPrompt(prompt, dims, limit);
  if (!examples.length) return "";
  return examples.map(example => [
    `COMPILE_VERIFIED_EXAMPLE (${example.title})${example.lesson ? ` — ${example.lesson}` : ""}:`,
    compactFeaturePattern(compactExampleForPrompt(example.content, maxChars), maxChars),
    "Adapt this example's structure, API usage, and operation order to the user request. Do not copy it verbatim — rename the feature, adjust parameters, and build the geometry the user asked for.",
  ].join("\n")).join("\n\n");
}

function loadLocalOmniSummaryText() {
  if (cachedOmniSummaryText !== null) return cachedOmniSummaryText;
  cachedOmniSummaryText = LOCAL_OMNI_SUMMARY_PATHS
    .filter(filePath => existsSync(filePath))
    .map(filePath => readFileSync(filePath, "utf8"))
    .join("\n");
  return cachedOmniSummaryText;
}

function loadJsonRows(filePath, cacheKey) {
  if (cacheKey === "source" && cachedSourceKnowledgeRows) return cachedSourceKnowledgeRows;
  if (cacheKey === "dataset" && cachedDatasetSummaryRows) return cachedDatasetSummaryRows;
  if (cacheKey === "captionPairs" && cachedCaptionPairRows) return cachedCaptionPairRows;
  const setCache = rows => {
    if (cacheKey === "source") cachedSourceKnowledgeRows = rows;
    if (cacheKey === "dataset") cachedDatasetSummaryRows = rows;
    if (cacheKey === "captionPairs") cachedCaptionPairRows = rows;
    return rows;
  };
  if (!existsSync(filePath)) return setCache([]);

  try {
    const parsed = JSON.parse(readFileSync(filePath, "utf8"));
    const rows = Array.isArray(parsed)
      ? parsed
      : Array.isArray(parsed?.rows)
        ? parsed.rows
        : [];
    return setCache(rows);
  } catch (err) {
    console.warn(`[AI] Could not read ${cacheKey} rows from ${filePath}: ${err.message}`);
    return setCache([]);
  }
}

function loadSourceKnowledgeRows() {
  return loadJsonRows(SOURCE_KNOWLEDGE_PATH, "source");
}

function loadDatasetSummaryRows() {
  return loadJsonRows(DATASET_SUMMARY_PATH, "dataset");
}

function loadCaptionPairRows() {
  return loadJsonRows(CAPTION_PAIRS_PATH, "captionPairs");
}

export function getModelConfig() {
  const sharedKeyCount = loadStageKeys("shared").length;
  return {
    provider: "groq",
    text: TEXT_MODEL,
    fast: FAST_MODEL,
    generation: CODE_GENERATION_MODEL,
    complex: COMPLEX_MODEL,
    dimensions: DIM_MODEL,
    fallback: FALLBACK_MODEL,
    validatedTemplates: USE_VALIDATED_TEMPLATES,
    allowTemplateFallback: ALLOW_TEMPLATE_FALLBACK,
    vision: VISION_MODEL,
    maxCompletionTokens: GROQ_MAX_COMPLETION_TOKENS,
    codeMaxCompletionTokens: GROQ_CODE_MAX_COMPLETION_TOKENS,
    multiKeyEnabled: MULTI_KEY_ENABLED,
    extraProviders: ALT_PROVIDERS.map(provider => provider.name),
    extraProviderStages: [...ALT_STAGES],
    extraProviderStatus: altProviderStatus(),
    candidateCount: CAD_CANDIDATE_COUNT,
    retrievalWorkers: CAD_RETRIEVAL_WORKERS,
    sharedKeyCount,
    // Slots whose key Groq rejected as invalid or expired since the server started.
    deadKeySlots: deadGroqKeySlots(),
    stageKeyCounts: {
      dimensions: safeStageKeyCount("dimensions"),
      planning: safeStageKeyCount("planning"),
      retrieval: safeStageKeyCount("retrieval"),
      generation: safeStageKeyCount("generation"),
      repair: safeStageKeyCount("repair"),
      validation: safeStageKeyCount("validation"),
      vision: safeStageKeyCount("vision"),
    },
  };
}

function truncateForLog(text, max = 800) {
  const normalized = typeof text === "string" ? text : JSON.stringify(text);
  return normalized.length > max ? `${normalized.slice(0, max)}...<truncated>` : normalized;
}

async function parseJsonResponse(response, label) {
  const rawText = await response.text();
  let data;
  try {
    data = rawText ? JSON.parse(rawText) : {};
  } catch (err) {
    const error = new Error(`${label} returned invalid JSON (status ${response.status})`);
    error.cause = err;
    error.details = {
      status: response.status,
      statusText: response.statusText,
      body: truncateForLog(rawText),
    };
    throw error;
  }

  if (!response.ok) {
    const error = new Error(`${label} request failed with status ${response.status}`);
    error.details = {
      status: response.status,
      statusText: response.statusText,
      body: truncateForLog(rawText),
      data,
    };
    throw error;
  }

  return data;
}

function logFetchError(label, err, extra = {}) {
  console.error(`[${label}] request failed`, {
    message: err?.message || String(err),
    name: err?.name,
    cause: err?.cause?.message,
    stack: err?.stack,
    details: err?.details || null,
    ...extra,
  });
}

function normalizeMessageContent(content) {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map(part => {
        if (typeof part === "string") return part;
        if (part?.type === "text") return part.text || "";
        return "";
      })
      .filter(Boolean)
      .join("\n")
      .trim();
  }
  return "";
}

async function callGroqVisionLLM(messages, model = VISION_MODEL, options = {}) {
  if (model === DEAD_VISION_MODEL) {
    throw new Error(
      "Image analysis is unavailable: this Groq account has no vision-capable model "
      + "(meta-llama/llama-4-scout was decommissioned and nothing replaced it). "
      + "Set GROQ_VISION_MODEL in .env when a vision model becomes available. Text prompts still work."
    );
  }
  const credential = pickStageCredential("vision", options.affinity, options.keySlot);
  const client = getGroqClient(credential.apiKey, VISION_TIMEOUT_MS);

  try {
    const completion = await client.chat.completions.create({
      model,
      messages,
      max_completion_tokens: VISION_MAX_TOKENS,
    });

    const content = normalizeMessageContent(completion?.choices?.[0]?.message?.content);
    if (!content) {
      const error = new Error("Invalid Groq response");
      error.details = { body: truncateForLog(completion) };
      throw error;
    }

    return content;
  } catch (err) {
    markKeyDead(credential, err);
    console.error("[Groq Vision] request failed", {
      message: err?.message || String(err),
      name: err?.name,
      status: err?.status,
      cause: err?.cause?.message,
      stack: err?.stack,
      model,
      slot: credential.slotLabel,
      poolSize: credential.poolSize,
    });
    throw err;
  }
}

// ------------------------------
// 1. Text LLM via Groq
// ------------------------------
// GPT-OSS-only capabilities: constrained-decoding "strict" JSON-schema mode (100%
// schema adherence, never returns invalid JSON or wraps output in prose/code-fences)
// and reasoning_effort. Every other model (llama-3.3-70b-versatile, llama-3.1-8b-instant,
// qwen, etc.) still relies on the parseFeatureScriptJson/tryParseJson recovery logic
// below — this is purely additive for gpt-oss calls.
function isGptOssModel(model) {
  return /^openai\/gpt-oss-(120b|20b)$/.test(String(model || ""));
}
// GPT-OSS spends hidden chain-of-thought tokens out of max_completion_tokens BEFORE
// writing the actual answer (measured: ~99 reasoning tokens at the "medium" default vs
// ~9 at "low" for an equivalent response) — on an already TPM-starved budget, that's
// tokens stolen from the FeatureScript "code" field itself. "low" is deliberate, not a
// quality shortcut: the strict system-prompt template already does the hard thinking,
// gpt-oss just needs to follow it.
const GPT_OSS_REASONING_EFFORT = process.env.GROQ_GPT_OSS_REASONING_EFFORT || "low";

const FEATURESCRIPT_GENERATION_JSON_SCHEMA = {
  name: "featurescript_candidate",
  schema: {
    type: "object",
    properties: {
      featureName: { type: "string" },
      featureLabel: { type: "string" },
      reasoning: { type: "string" },
      code: { type: "string" },
    },
    required: ["featureName", "featureLabel", "reasoning", "code"],
    additionalProperties: false,
  },
};

const FEATURESCRIPT_REPAIR_JSON_SCHEMA = {
  name: "featurescript_repair",
  schema: {
    type: "object",
    properties: {
      fixed: { type: "string" },
      explanation: { type: "string" },
    },
    required: ["fixed", "explanation"],
    additionalProperties: false,
  },
};

/** The model's text carried by a Groq "json_validate_failed" error, or "". */
function failedGenerationText(err) {
  const direct = err?.error?.failed_generation || err?.error?.error?.failed_generation;
  if (typeof direct === "string") return direct;
  const message = String(err?.message || "");
  if (!/json_validate_failed/.test(message)) return "";
  try {
    const body = JSON.parse(message.slice(message.indexOf("{")));
    return String(body?.error?.failed_generation || body?.failed_generation || "");
  } catch {
    return "";
  }
}

async function callGroqTextLLM(messagesOrPrompt, model = TEXT_MODEL, options = {}) {
  const stage = options.stage || "generation";
  const credential = pickStageCredential(stage, options.affinity, options.keySlot);
  const defaultCompletionTokens = options.fullCode ? GROQ_CODE_MAX_COMPLETION_TOKENS : GROQ_MAX_COMPLETION_TOKENS;
  const requestedCompletionTokens = Number(options.maxCompletionTokens || defaultCompletionTokens);
  const hardCompletionCeiling = Math.max(GROQ_MAX_COMPLETION_TOKENS, defaultCompletionTokens, Number(options.groqMaxCompletionTokens || 0));
  // Respect an explicitly smaller request (used when shrinking to fit a TPM limit),
  // but never go below 1024 for full-code calls.
  const completionFloor = options.fullCode
    ? Math.max(1024, Math.min(4096, Number.isFinite(requestedCompletionTokens) ? requestedCompletionTokens : 4096))
    : 256;
  const maxCompletionTokens = Math.max(
    completionFloor,
    Math.min(
      Number.isFinite(requestedCompletionTokens) ? requestedCompletionTokens : defaultCompletionTokens,
      hardCompletionCeiling
    )
  );
  const messages = Array.isArray(messagesOrPrompt)
    ? messagesOrPrompt
    : [{ role: "user", content: String(messagesOrPrompt) }];

  const requestBody = {
    model,
    messages,
    // Groq's current chat-completions field is max_completion_tokens.
    // max_tokens is still accepted but deprecated in groq-sdk.
    max_completion_tokens: maxCompletionTokens,
    temperature: GROQ_TEMPERATURE,
  };

  if (isGptOssModel(model)) {
    requestBody.reasoning_effort = options.reasoningEffort || GPT_OSS_REASONING_EFFORT;
    if (options.jsonSchema) {
      requestBody.response_format = {
        type: "json_schema",
        json_schema: {
          name: options.jsonSchema.name,
          strict: true,
          schema: options.jsonSchema.schema,
        },
      };
    }
  }

  const client = getGroqClient(credential.apiKey, options.timeoutMs || GROQ_TIMEOUT_MS);
  const startedAt = Date.now();

  try {
    console.log(`[Groq Text] stage=${stage} model=${model} timeoutMs=${options.timeoutMs || GROQ_TIMEOUT_MS} slot=${credential.slotLabel}/${credential.poolSize}`);
    console.log(`[Groq Text] outgoing=${truncateForLog(requestBody, 800)}`);
    const completion = await client.chat.completions.create(requestBody);

    const content = normalizeMessageContent(completion?.choices?.[0]?.message?.content);
    if (!content) {
      const error = new Error("Invalid Groq text response");
      error.details = { body: truncateForLog(completion, 1200) };
      throw error;
    }

    console.log(`[Groq Text] success stage=${stage} model=${model} durationMs=${Date.now() - startedAt} slot=${credential.slotLabel}`);
    return content;
  } catch (err) {
    // Strict JSON mode refuses an answer that is not perfect JSON ("json_validate_failed") but
    // sends the model's text along: the code inside is usually fine (a stray character or a
    // cut-off end), and the JSON reader recovers it. Use it instead of losing the attempt.
    const failedGeneration = failedGenerationText(err);
    if (failedGeneration && failedGeneration.length > 200) {
      console.warn(`[Groq Text] strict JSON check failed on stage=${stage}; recovering the ${failedGeneration.length}-character answer it carried.`);
      return failedGeneration;
    }
    markKeyDead(credential, err);
    logFetchError("Groq Text", err, {
      model,
      stage,
      slot: credential.slotLabel,
      poolSize: credential.poolSize,
      durationMs: Date.now() - startedAt,
      timeoutMs: options.timeoutMs || GROQ_TIMEOUT_MS,
    });
    throw err;
  }
}
// ------------------------------
// 2. Universal LLM router
// ------------------------------
/**
 * callLLM accepts either a plain string or a messages array and always routes
 * text generation through Groq.
 */
export async function callLLM(promptOrMessages, model = TEXT_MODEL, options = {}) {
  console.log(`[LLM Router] stage=${options.stage || "generation"} model=${model} render=${Boolean(process.env.RENDER)}`);
  return await callGroqTextLLM(promptOrMessages, model, options);
}




export const CAD_MLLM_PLAN_PROMPT = `CAD-MLLM planning pass:
1. Classify the requested shape and extract editable parameters.
2. Decompose the model into revolve, loft, sweep, extrude, shell, boolean, fillet, chamfer, or pattern subtasks.
3. Retrieve matching cad_knowledge, cad_pruning_table, cad_memory, dataset examples, and FeatureScript snippets for each subtask.
4. Prefer command-sequence style construction: solved sketch/profile first, then a downstream solid operation.
5. Emit a short ordered plan with operation, parameters, validation rules, and fallback template for each subtask.`;

export const CAD_MLLM_EXECUTE_PROMPT = `CAD-MLLM execution pass:
Use retrieved examples and pruning rules to write one complete FeatureScript 2931 file.
Expose all user-editable dimensions in precondition, call skSolve before downstream operations, use real Line axes for revolves, use profileSubqueries for opLoft, use connected edge paths for opSweep, validate the static rules, repair once if needed, then return compile-safe FeatureScript only.`;

function extractFirstJsonObject(text = "") {
  const source = String(text || "");
  let start = -1;
  let depth = 0;
  let inString = false;
  let escaped = false;

  for (let index = 0; index < source.length; index += 1) {
    const ch = source[index];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === "\\") {
      escaped = inString;
      continue;
    }
    if (ch === '"') {
      inString = !inString;
      continue;
    }
    if (inString) continue;
    if (ch === "{") {
      if (depth === 0) start = index;
      depth += 1;
    } else if (ch === "}") {
      depth -= 1;
      if (depth === 0 && start !== -1) return source.slice(start, index + 1);
    }
  }

  return "";
}

function stripJson(text) {
  const raw = String(text || "");
  const m = raw.match(/```(?:json|javascript)?\s*([\s\S]*?)```/i);
  const candidate = (m ? m[1] : raw).trim();
  return extractFirstJsonObject(candidate) || candidate || "{}";
}

function promptRequestsAxialHole(prompt = "") {
  return /\b(bore|through hole|center hole|centre hole|axial hole|hole down the center|hole down the centre|hollow|inner diameter|\bid\b|hole on (the )?top|hole in the top|top hole)\b/i.test(prompt);
}

function promptRequestsBlindTopHole(prompt = "") {
  const mentionsTopHole = /\b(hole on (the )?top|hole in the top|top hole|blind hole|blind bore|counterbore)\b/i.test(prompt);
  const mentionsThroughHole = /\b(through hole|bore through|pass through|through bore|hollow|inner diameter)\b/i.test(prompt);
  return mentionsTopHole && !mentionsThroughHole;
}

function inferShapeFromPrompt(prompt = "") {
  const text = normalizeText(prompt).toLowerCase();
  const shapeHints = [
    ["ROBOT_MECH", /\b(robot|robotic|mech|mecha|android|humanoid)\b/],
    ["GEAR_SPUR", /\b(gear|spur|pinion|sprocket|cog|teeth|tooth|diametral pitch|pressure angle|involute)\b/],
    ["FLANGE", /\b(flange|bolt circle|bolt hole|hub|mount|coupling flange)\b/],
    ["LINKAGE", /\b(linkage|linkage arm|connecting rod|coupler|arm|lever|clevis|tie rod|rod end)\b/],
    ["WASHER", /\b(washer|ring magnet|ring|shim|spacer disk)\b/],
    ["CYLINDER", /\b(wheel|roller|cylinder|rod|shaft|pipe|tube|dowel|pin|post|standoff|magnet|pen|pencil|marker|stylus)\b/],
    ["BOX", /\b(box|block|cube|rectangular|bar magnet)\b/],
    ["CONE", /\b(carrot|cone|frustum|tapered|nozzle|funnel)\b/],
    ["POLYGON", /\b(hex|hexagon|triangle|polygon|octagon|pentagon|n-sided)\b/],
  ];
  return shapeHints.find(([, pattern]) => pattern.test(text))?.[0] || null;
}

function promptNeedsHighFidelityModel(prompt = "") {
  return /\b(organic|realistic|carrot|freeform|smooth|curved|spline|loft|sweep|sculpt|detailed|gear|involute|helical|complex)\b/i.test(prompt);
}

function contentPartToText(part) {
  if (typeof part === "string") return part;
  if (!part || typeof part !== "object") return String(part ?? "");
  if (part.type === "text") return part.text || "";
  if (part.type === "image_url") return `[image: ${part.image_url?.url ? "attached" : "missing"}]`;
  return JSON.stringify(part);
}

function messagesToPrompt(messages = []) {
  return messages.map(message => {
    const role = String(message?.role || "user").toUpperCase();
    const content = Array.isArray(message?.content)
      ? message.content.map(contentPartToText).join("\n")
      : contentPartToText(message?.content);
    return `${role}:\n${content}`;
  }).join("\n\n");
}

// The 9 configured GROQ_API_KEY* slots are NOT all one org — probing confirmed they
// span 3 distinct Groq orgs in ~3-key groups (org membership can shift if keys are
// regenerated, so this is learned live from error text rather than hardcoded). That
// matters a lot: Groq scopes both 413 (too-large) and 429 (rate-limit) errors "in
// organization org_...", so rotating to a key in the SAME org as the one that just
// failed is pure theater — it shares the exhausted bucket. Rotating to a key in a
// DIFFERENT org gets a genuinely independent TPM/TPD budget and is worth trying
// immediately (no backoff wait needed, since that bucket was never touched).
const keySlotOrgCache = new Map(); // slot label ("k3") -> last observed org id
const modelTpmLimitCache = new Map(); // model id -> TPM limit observed from 413/429 error text
const orgDailyExhaustedUntil = new Map(); // `${model}:${orgId}` -> epoch ms when the daily (TPD) bucket relieves

// Parses Groq's "try again in 1h8m2.4s" / "43m21.5s" / "42.42s" / "251.66ms" hints.
function parseRetryAfterMs(message) {
  const match = String(message || "").match(/try again in\s+([0-9hms.]+)/i);
  if (!match) return 0;
  let totalMs = 0;
  for (const part of match[1].matchAll(/(\d+(?:\.\d+)?)(ms|h|m|s)/g)) {
    const value = Number(part[1]);
    if (part[2] === "h") totalMs += value * 3600000;
    else if (part[2] === "m") totalMs += value * 60000;
    else if (part[2] === "ms") totalMs += value;
    else totalMs += value * 1000;
  }
  return Math.ceil(totalMs);
}

function extractOrgId(message) {
  const match = /organization `([^`]+)`/.exec(String(message || ""));
  return match ? match[1] : null;
}

function computeInitialKeySlot(stage, affinity, poolSize) {
  if (affinity) {
    const slotIndex = stableHash(`${stage}:${affinity}`) % poolSize;
    return FIXED_KEY_SLOT_SEQUENCE[slotIndex];
  }
  return FIXED_KEY_SLOT_SEQUENCE[Math.floor(Math.random() * poolSize)];
}

// Finds an untried slot whose org is confirmed different from every org already tried
// for this model. Prefers a slot with a known-different org; falls back to a slot with
// an unprobed (unknown) org, since that might turn out to be a fresh one too. Returns
// null once nothing untried remains — that's the signal to give up on this model.
function pickUntriedOrgSlot(poolSize, triedSlots, triedOrgs) {
  const dead = new Set(deadGroqKeySlots());
  const candidates = FIXED_KEY_SLOT_SEQUENCE.slice(0, poolSize).filter(slot => !triedSlots.has(slot) && !dead.has(slot));
  const knownFreshOrg = candidates.find(slot => {
    const org = keySlotOrgCache.get(slot);
    return org && !triedOrgs.has(org);
  });
  if (knownFreshOrg) return knownFreshOrg;
  return candidates.find(slot => !keySlotOrgCache.has(slot)) || null;
}

// ── Extra AI providers (tried before Groq) ──────────────────────────────────
// Any OpenAI-compatible chat API: Google Gemini (free key from aistudio.google.com),
// Cerebras (free tier, cloud.cerebras.ai), OpenRouter, Mistral, ... Set in .env / Render:
//   ALT_LLM_BASE_URL  e.g. https://generativelanguage.googleapis.com/v1beta/openai
//                          https://api.cerebras.ai/v1
//   ALT_LLM_API_KEY   the provider's key
//   ALT_LLM_MODEL     e.g. gemini-3.8-flash  or  gpt-oss-120b (a retired model is replaced automatically)
// Several providers: ALT_LLM_BASE_URL_2 / ALT_LLM_API_KEY_2 / ALT_LLM_MODEL_2, ... (up to 5).
// When a provider is rate-limited or down it is skipped for a minute and Groq is used.
const ALT_PROVIDERS = [1, 2, 3, 4, 5].map(n => {
  const suffix = n === 1 ? "" : `_${n}`;
  const baseUrl = String(process.env[`ALT_LLM_BASE_URL${suffix}`] || "").replace(/\/+$/, "");
  const apiKey = process.env[`ALT_LLM_API_KEY${suffix}`];
  const model = process.env[`ALT_LLM_MODEL${suffix}`];
  return baseUrl && apiKey && model ? { name: `${new URL(baseUrl).hostname}/${model}`, baseUrl, apiKey, model } : null;
}).filter(Boolean);
const altProviderPausedUntil = new Map();
const altProviderStats = new Map(ALT_PROVIDERS.map(provider => [provider.name, { calls: 0, ok: 0, failed: 0, truncated: 0, failedInARow: 0, lastStatus: null, lastError: null, lastOkAt: null, lastFailAt: null }]));

// Thinking models (Gemini 2.5, gpt-oss) spend hidden reasoning tokens out of max_tokens before
// the answer; with no cap a detailed part was cut off mid-file. "medium" = up to 8192 thinking
// tokens for writing code (spatial arithmetic benefits), "low" = 1024 for the small stages.
// ALT_LLM_REASONING_EFFORT / ALT_LLM_CODE_REASONING_EFFORT override ("off" sends nothing).
const ALT_THINKING_MODEL = /gemini-(2\.5|[3-9])|gpt-oss/i;
const GEMINI_DEFAULT_TEMPERATURE = /gemini-[3-9]/i;
const ALT_CODE_MAX_TOKENS = Number(process.env.ALT_LLM_CODE_MAX_TOKENS || 24000);
const ALT_MAX_TOKENS = Number(process.env.ALT_LLM_MAX_TOKENS || 4096);
// The free Gemini tier allows few requests per day: spend them where they matter (writing and
// repairing code, planning the design) and leave the small stages to Groq.
const ALT_STAGES = new Set(String(process.env.ALT_LLM_STAGES || "generation,repair,planning").split(",").map(stage => stage.trim()).filter(Boolean));

function altReasoningEffort(provider, options) {
  const configured = options.fullCode ? process.env.ALT_LLM_CODE_REASONING_EFFORT || process.env.ALT_LLM_REASONING_EFFORT : process.env.ALT_LLM_REASONING_EFFORT;
  if (configured) return configured === "off" ? null : configured;
  if (!ALT_THINKING_MODEL.test(provider.model)) return null;
  // "low" (1024 thinking tokens) for code too: "medium" made each attempt take a minute or more.
  return "low";
}

/** Gemini/other provider health for /health (no keys; long numbers such as project ids masked). */
export function altProviderStatus() {
  return ALT_PROVIDERS.map(provider => ({
    name: provider.name,
    model: provider.model,
    triedModels: [...(provider.triedModels || [])],
    pausedForMs: Math.max(0, (altProviderPausedUntil.get(provider.name) || 0) - Date.now()),
    ...altProviderStats.get(provider.name),
  }));
}

async function callAltProvider(provider, messages, options, effortOverride) {
  const effort = effortOverride === undefined ? altReasoningEffort(provider, options) : effortOverride;
  const body = {
    model: provider.model,
    messages,
    temperature: GROQ_TEMPERATURE,
    max_tokens: options.fullCode ? Math.max(ALT_CODE_MAX_TOKENS, Number(options.maxCompletionTokens || 0)) : Math.max(ALT_MAX_TOKENS, Number(options.maxCompletionTokens || 0)),
  };
  if (effort) body.reasoning_effort = effort;
  if (options.jsonSchema) body.response_format = { type: "json_object" };
  // Gemini 3 is tuned for its default temperature (1.0); Google warns that lower values can make
  // it loop, which showed up as every call running into the timeout.
  if (GEMINI_DEFAULT_TEMPERATURE.test(body.model)) delete body.temperature;
  const send = () => fetch(`${provider.baseUrl}/chat/completions`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${provider.apiKey}` },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(Math.max(options.timeoutMs || 0, options.fullCode ? 120000 : 90000)),
  });
  let response = await send();
  if (!response.ok && response.status === 404) {
    // A retired model ("models/gemini-2.5-flash is no longer available to new users. Please
    // update your code to use models/gemini-3.8-flash"): switch to the model the provider names
    // and keep using it, so a stale ALT_LLM_MODEL setting does not silently turn Gemini off.
    const text = await response.text().catch(() => "");
    const replacement = text.match(/\buse\s+(?:models\/)?([A-Za-z0-9][\w.-]*\d[\w.-]*)/i)?.[1];
    if (!replacement || replacement === provider.model) {
      const error = new Error(`${provider.name} HTTP 404: ${text.slice(0, 300)}`);
      error.status = 404;
      throw error;
    }
    console.warn(`[AI] ${provider.model} is retired; switching to ${replacement} as the provider suggests.`);
    provider.model = replacement;
    body.model = replacement;
    if (GEMINI_DEFAULT_TEMPERATURE.test(replacement)) delete body.temperature;
    if (body.reasoning_effort && !ALT_THINKING_MODEL.test(replacement)) delete body.reasoning_effort;
    response = await send();
  }
  if (!response.ok && response.status === 400) {
    // A provider that does not know an optional setting (thinking level, JSON mode) answers
    // 400: ask once more without it instead of giving the call to Groq.
    const text = await response.text().catch(() => "");
    const dropped = [];
    if (body.reasoning_effort && /reasoning|thinking/i.test(text)) { delete body.reasoning_effort; dropped.push("reasoning_effort"); }
    if (body.response_format && /response_format|json|mime/i.test(text)) { delete body.response_format; dropped.push("response_format"); }
    if (!dropped.length) {
      const error = new Error(`${provider.name} HTTP 400: ${text.slice(0, 300)}`);
      error.status = 400;
      throw error;
    }
    console.warn(`[AI] ${provider.name} refused ${dropped.join(" and ")}; asking again without.`);
    response = await send();
  }
  if (!response.ok) {
    const text = await response.text().catch(() => "");
    const error = new Error(`${provider.name} HTTP ${response.status}: ${text.slice(0, 300)}`);
    error.status = response.status;
    throw error;
  }
  const data = await response.json();
  const choice = data?.choices?.[0];
  const content = normalizeMessageContent(choice?.message?.content);
  const usage = data?.usage || {};
  const thinking = usage.completion_tokens_details?.reasoning_tokens;
  console.log(`[AI] ${provider.name} usage prompt=${usage.prompt_tokens ?? "?"} completion=${usage.completion_tokens ?? "?"}${thinking ? ` thinking=${thinking}` : ""} finish=${choice?.finish_reason || "?"} effort=${effort || "default"}`);
  if (choice?.finish_reason === "length") {
    const error = new Error(`${provider.name} answer was cut off at max_tokens (${body.max_tokens})`);
    error.truncated = true;
    error.partial = content;
    throw error;
  }
  if (!content) throw new Error(`${provider.name} returned no content`);
  return content;
}

const maskIds = text => String(text || "").replace(/\d{7,}/g, "#").slice(0, 240);

/**
 * The next model of the same provider to try after the current one keeps failing: from the
 * provider's own model list (GET /models), same family (gemini...), a "flash" text model not
 * tried yet; full flash models before lite ones, newest first. null when none is left.
 */
async function nextAltModel(provider) {
  provider.triedModels = provider.triedModels || new Set();
  provider.triedModels.add(provider.model);
  if (!provider.modelList) {
    const response = await fetch(`${provider.baseUrl}/models`, { headers: { Authorization: `Bearer ${provider.apiKey}` }, signal: AbortSignal.timeout(15000) });
    if (!response.ok) return null;
    const data = await response.json();
    provider.modelList = (data?.data || []).map(model => String(model?.id || "").replace(/^models\//, "")).filter(Boolean);
  }
  const family = /gemini/i.test(provider.model) ? /gemini/i : null;
  if (!family) return null;
  const version = id => Number((id.match(/(\d+(?:\.\d+)?)/) || [])[1] || 0);
  const usable = provider.modelList
    .filter(id => family.test(id) && /flash/i.test(id) && !/image|tts|audio|live|embed|vision|exp/i.test(id) && !provider.triedModels.has(id))
    .sort((a, b) => (Number(/lite/i.test(a)) - Number(/lite/i.test(b))) || (version(b) - version(a)));
  return usable[0] || null;
}

async function chat(messages, model = TEXT_MODEL, fallbackModels = null, options = {}) {
  const altStage = options.stage || "generation";
  for (const provider of ALT_STAGES.has(altStage) ? ALT_PROVIDERS : []) {
    if ((altProviderPausedUntil.get(provider.name) || 0) > Date.now()) continue;
    const startedAt = Date.now();
    const stats = altProviderStats.get(provider.name);
    stats.calls += 1;
    try {
      let content;
      try {
        // "This model is currently experiencing high demand" (503) usually passes in seconds:
        // two short waits before the call goes to Groq.
        for (let retry = 0; ; retry += 1) {
          try {
            content = await callAltProvider(provider, messages, options);
            break;
          } catch (err) {
            if (![500, 502, 503, 504].includes(err.status) || retry >= 2) throw err;
            console.warn(`[AI] ${provider.name} busy (HTTP ${err.status}); trying again in ${retry ? 8 : 3} s.`);
            await new Promise(resolve => setTimeout(resolve, retry ? 8000 : 3000));
          }
        }
      } catch (err) {
        if (!err.truncated) throw err;
        // Cut off: the thinking used the budget. Once more with thinking off.
        stats.truncated += 1;
        console.warn(`[AI] ${err.message}; retrying once with thinking off.`);
        content = await callAltProvider(provider, messages, options, ALT_THINKING_MODEL.test(provider.model) ? "none" : null);
      }
      stats.ok += 1;
      stats.failedInARow = 0;
      stats.lastOkAt = new Date().toISOString();
      console.log(`[AI] ${provider.name} answered stage=${altStage} in ${Date.now() - startedAt}ms`);
      return content;
    } catch (err) {
      stats.failed += 1;
      stats.lastStatus = err.status || (err.truncated ? "cut off" : err.name);
      stats.lastError = maskIds(err.message);
      stats.lastFailAt = new Date().toISOString();
      // A used-up daily quota ("PerDay") will not come back in a minute: stop asking for an hour.
      const dailyQuota = err.status === 429 && /per ?day|PerDay|daily|exceeded your current quota|plan and billing/i.test(String(err.message));
      // Several failures in a row (a provider that only times out made every request wait
      // minutes for it): leave it alone for 15 minutes and let Groq answer quickly.
      stats.failedInARow += 1;
      const brokenRun = stats.failedInARow >= 3;
      // Before giving up on the provider, try another of its models (a free model that only
      // times out or is always "high demand" while a sibling answers).
      const nextModel = brokenRun && !dailyQuota ? await nextAltModel(provider).catch(() => null) : null;
      if (nextModel) {
        console.warn(`[AI] ${provider.name}: ${provider.model} failed ${stats.failedInARow} times in a row; switching to ${nextModel}.`);
        provider.model = nextModel;
        stats.failedInARow = 0;
        altProviderPausedUntil.set(provider.name, Date.now() + 5000);
        continue;
      }
      const pause = dailyQuota ? 3600000 : brokenRun ? 900000 : err.status === 429 ? 60000 : err.status >= 500 || err.name === "TimeoutError" ? 30000 : 10000;
      altProviderPausedUntil.set(provider.name, Date.now() + pause);
      console.warn(`[AI] ${provider.name} failed (${String(err.message).slice(0, 300)}); ${dailyQuota ? "daily quota used up, pausing it for an hour" : brokenRun ? `${stats.failedInARow} failures in a row, pausing it for 15 minutes` : "using the next provider"}.`);
    }
  }
  // Groq (the backup) gets the trimmed prompt when the caller made one, and the answer room
  // that prompt leaves (groqCompletionBudget).
  if (Array.isArray(options.groqMessages)) messages = options.groqMessages;
  if (options.groqMaxCompletionTokens) options = { ...options, maxCompletionTokens: options.groqMaxCompletionTokens };
  const fallbackList = Array.isArray(fallbackModels)
    ? fallbackModels
    : (model === TEXT_MODEL ? [FALLBACK_MODEL] : []);
  const modelsToTry = [model, ...fallbackList.filter(candidate => candidate && candidate !== model)];
  const stage = options.stage || "generation";
  const poolSize = Math.max(1, Math.min(FIXED_KEY_SLOT_SEQUENCE.length, getStageKeyPool(stage).length));
  // Headroom beyond poolSize so a couple of completion-shrink retries (which don't
  // change org) don't eat into the budget meant for trying each distinct org.
  const MAX_ATTEMPTS_PER_MODEL = poolSize + 2;

  let lastError = null;
  let knownPromptTokens = null; // learned from 413 error text; same prompt across all candidate models
  for (const candidate of modelsToTry) {
    // A 413 "Request too large" is a static comparison against the model's TPM limit —
    // identical in every org. If we already know the prompt alone can't fit this model,
    // skip it without spending a single request.
    const cachedLimit = modelTpmLimitCache.get(candidate);
    if (knownPromptTokens && cachedLimit && knownPromptTokens + 1024 + 256 > cachedLimit) {
      console.warn(`[AI] Skipping ${candidate}: prompt (~${knownPromptTokens} tokens) cannot fit its ${cachedLimit} TPM limit on any org.`);
      continue;
    }

    let attemptOptions = {
      ...options,
      keySlot: options.keySlot || computeInitialKeySlot(stage, options.affinity, poolSize),
    };
    const triedSlots = new Set();
    const triedOrgs = new Set();
    let waitedForModel = false;
    let loweredEffort = false;

    for (let attempt = 0; attempt < MAX_ATTEMPTS_PER_MODEL + 2; attempt += 1) {
      // Skip slots whose org is known to be daily-exhausted (TPD) for this model —
      // that bucket won't relieve for minutes to hours, so probing it is pure waste.
      const slotOrg = keySlotOrgCache.get(attemptOptions.keySlot);
      if (slotOrg && (orgDailyExhaustedUntil.get(`${candidate}:${slotOrg}`) || 0) > Date.now()) {
        triedSlots.add(attemptOptions.keySlot);
        triedOrgs.add(slotOrg);
        const freshSlot = pickUntriedOrgSlot(poolSize, triedSlots, triedOrgs);
        if (!freshSlot) {
          console.warn(`[AI] ${candidate}: every known org is daily-exhausted (TPD); trying next fallback model.`);
          break;
        }
        attemptOptions = { ...attemptOptions, keySlot: freshSlot };
        continue;
      }

      triedSlots.add(attemptOptions.keySlot);
      try {
        const text = await callLLM(messages, candidate, attemptOptions);
        if (candidate !== model) console.warn(`[AI] Used fallback model ${candidate} for stage=${stage}`);
        return text;
      } catch (err) {
        lastError = err;
        const message = String(err?.message || "");
        const tooLarge = /request too large|reduce your message size/i.test(message);
        const rateLimited = /rate limit|tokens per minute|tpm|429|rate_limit_exceeded/i.test(message);
        const orgId = extractOrgId(message);
        if (orgId) {
          keySlotOrgCache.set(attemptOptions.keySlot, orgId);
          triedOrgs.add(orgId);
        }
        const reportedLimit = Number(message.match(/Limit\s+(\d+)/i)?.[1] || 0);
        const isDailyLimit = /tokens per day|\(TPD\)/i.test(message);
        if (reportedLimit && !isDailyLimit) modelTpmLimitCache.set(candidate, reportedLimit);
        if (isDailyLimit && orgId) {
          const reliefMs = parseRetryAfterMs(message) || 3600000;
          orgDailyExhaustedUntil.set(`${candidate}:${orgId}`, Date.now() + reliefMs);
          console.warn(`[AI] ${candidate} daily budget exhausted for org ${orgId} (relief in ~${Math.round(reliefMs / 60000)} min).`);
        }

        if (tooLarge) {
          // Groq counts prompt + max_completion_tokens against the TPM limit.
          // Shrink the completion budget so the request fits instead of abandoning the model.
          const requested = Number(message.match(/Requested\s+(\d+)/i)?.[1] || 0);
          const currentCompletion = Number(attemptOptions.maxCompletionTokens
            || (attemptOptions.fullCode ? GROQ_CODE_MAX_COMPLETION_TOKENS : GROQ_MAX_COMPLETION_TOKENS));
          const promptTokens = Math.max(0, requested - currentCompletion);
          if (promptTokens) knownPromptTokens = promptTokens;
          const shrunkCompletion = reportedLimit - promptTokens - 256;
          if (reportedLimit && requested && shrunkCompletion >= 1024 && shrunkCompletion < currentCompletion) {
            console.warn(`[AI] Request too large for ${candidate}; shrinking completion tokens ${currentCompletion} -> ${shrunkCompletion} and retrying.`);
            attemptOptions = { ...attemptOptions, maxCompletionTokens: shrunkCompletion };
            continue;
          }
          // 413 is deterministic per model (limit is org-independent) — rotating orgs
          // is pure waste. Move straight to the next fallback model.
          console.warn(`[AI] Request cannot fit ${candidate} (prompt ~${promptTokens} tokens vs ${reportedLimit} TPM limit); trying next fallback model.`);
          break;
        }

        // A strict-JSON answer that came back empty or broken at medium/high reasoning: the
        // reasoning used up the budget. The same model at "low" usually writes it in full;
        // the next fallback (qwen, 1000 output tokens a minute) cannot.
        if (/json_validate_failed/.test(message) && ["medium", "high"].includes(attemptOptions.reasoningEffort) && !loweredEffort) {
          loweredEffort = true;
          console.warn(`[AI] ${candidate} at ${attemptOptions.reasoningEffort} reasoning gave no valid JSON; retrying at low.`);
          attemptOptions = { ...attemptOptions, reasoningEffort: "low", keySlot: pickUntriedOrgSlot(poolSize, triedSlots, triedOrgs) || attemptOptions.keySlot };
          continue;
        }

        // A key Groq no longer accepts (401): use another live key before giving up the model.
        if (isDeadKeyError(err)) {
          const nextSlot = pickUntriedOrgSlot(poolSize, triedSlots, triedOrgs);
          if (nextSlot) {
            console.warn(`[AI] Key ${attemptOptions.keySlot} is invalid or expired; trying key ${nextSlot}.`);
            attemptOptions = { ...attemptOptions, keySlot: nextSlot };
            continue;
          }
        }

        if (rateLimited) {
          const rotatedSlot = pickUntriedOrgSlot(poolSize, triedSlots, triedOrgs);
          if (rotatedSlot) {
            console.warn(`[AI] Rate limit on stage=${stage} model=${candidate} (key ${attemptOptions.keySlot}'s org); trying a different org via key ${rotatedSlot}.`);
            attemptOptions = { ...attemptOptions, keySlot: rotatedSlot };
            continue;
          }
          // Every org's bucket is drained. If Groq says relief is close, wait it out
          // once (bounded) instead of abandoning the model — per-minute buckets refill
          // fast. Daily (TPD) limits relieve in minutes-to-hours, so never wait on those.
          const retryAfterMs = parseRetryAfterMs(message);
          const maxWaitMs = Number(process.env.GROQ_RATE_LIMIT_MAX_WAIT_MS || 20000);
          if (!waitedForModel && !isDailyLimit && retryAfterMs > 0 && retryAfterMs <= maxWaitMs) {
            waitedForModel = true;
            const waitMs = retryAfterMs + 500;
            console.warn(`[AI] All orgs rate-limited for ${candidate}; waiting ${waitMs}ms once for the bucket to refill.`);
            await new Promise(resolve => setTimeout(resolve, waitMs));
            continue;
          }
          console.warn(`[AI] Rate limit on stage=${stage} model=${candidate}; every known org already tried, trying next fallback model.`);
          break;
        }

        break;
      }
    }
  }
  throw lastError || new Error("All Groq model calls failed.");
}

// ─── FeatureScript building blocks ───────────────────────────────────────────
//
// Key FeatureScript rules baked in here, not left to the AI:
//   - isLength(definition.foo, { (inch) : [min, default, max] } as LengthBoundSpec)
//     in precondition gives the user an editable slider without numeric Default annotations
//   - definition.foo in body already has Length type — do NOT multiply by * inch
//   - sketch circles + extrude are the most reliable path for cylinders with bores
//   - fCylinder takes: context, id, { bottomCenter, topCenter, radius }
//   - newSketchOnPlane for user-selected planes, not newSketch
//   - skSolve() after all sketch entities, before any opExtrude

function n(x) { return parseFloat(Number(x).toFixed(6)).toString(); }

function preconditionPlane() {
  return `        annotation { "Name" : "Plane", "Filter" : GeometryType.PLANE, "MaxNumberOfPicks" : 1 }
        definition.location is Query;`;
}

function preconditionLength(paramName, label, min, def, max) {
  const safeMin = Number.isFinite(Number(min)) ? Number(min) : 0.01;
  const safeMax = Math.max(safeMin, Number.isFinite(Number(max)) ? Number(max) : safeMin * 10);
  const rawDefault = Number.isFinite(Number(def)) ? Number(def) : safeMin;
  const defaultValue = Math.min(Math.max(rawDefault, safeMin), safeMax);
  return `        annotation { "Name" : "${label}" }
        isLength(definition.${paramName}, { (inch) : [${n(safeMin)}, ${n(defaultValue)}, ${n(safeMax)}] } as LengthBoundSpec);`;
}

function preconditionInteger(paramName, label, min, def, max) {
  const defaultValue = Math.min(Math.max(Math.round(def || min), min), max);
  return `        annotation { "Name" : "${label}" }
        isInteger(definition.${paramName}, { (unitless) : [${min}, ${defaultValue}, ${max}] } as IntegerBoundSpec);`;
}

function preconditionDegrees(paramName, label, min, def, max) {
  return preconditionInteger(paramName, label, min, Math.round(Number(def) || min), max);
}

function planeVar() {
  return `        var skPlane = isQueryEmpty(context, definition.location)
            ? plane(WORLD_ORIGIN, Z_DIRECTION)
            : evPlane(context, { "face" : definition.location });`;
}

function fsPoint(xExpr, yExpr, zExpr = null) {
  if (zExpr === null) {
    return `vector((${xExpr}) / inch, (${yExpr}) / inch) * inch`;
  }
  return `vector((${xExpr}) / inch, (${yExpr}) / inch, (${zExpr}) / inch) * inch`;
}


/*

This part is all the pre made template that is soon to be removed or jnust added to the database


_____________________________________________________________________________________________________________________

*/

function tRobotMech(d) {
  return {
    precondition: [
      preconditionPlane(),
      preconditionLength("width",  "Overall Width",  1, d.widthInches || 12, 96),
      preconditionLength("height", "Overall Height", 1, d.heightInches || 12, 96),
      preconditionLength("depth",  "Block Depth",    0.1, d.depthInches || 6, 48),
      d.filletRadiusInches > 0
        ? preconditionLength("fillet", "Fillet Radius", 0, d.filletRadiusInches, 4)
        : "",
    ].filter(Boolean).join("\n"),
    body: `${planeVar()}
        var sketch1 = newSketchOnPlane(context, id + "sketch1", { "sketchPlane" : skPlane });
        // Blocky mech silhouette: head, torso, arms, legs, and feet as separate cuboid regions.
        skRectangle(sketch1, "head", {
            "firstCorner"  : ${fsPoint("-definition.width * 0.14", "definition.height * 0.30")},
            "secondCorner" : ${fsPoint(" definition.width * 0.14", "definition.height * 0.50")}
        });
        skRectangle(sketch1, "torso", {
            "firstCorner"  : ${fsPoint("-definition.width * 0.22", "-definition.height * 0.08")},
            "secondCorner" : ${fsPoint(" definition.width * 0.22", " definition.height * 0.28")}
        });
        skRectangle(sketch1, "leftUpperArm", {
            "firstCorner"  : ${fsPoint("-definition.width * 0.44", " definition.height * 0.04")},
            "secondCorner" : ${fsPoint("-definition.width * 0.26", " definition.height * 0.24")}
        });
        skRectangle(sketch1, "rightUpperArm", {
            "firstCorner"  : ${fsPoint("definition.width * 0.26", " definition.height * 0.04")},
            "secondCorner" : ${fsPoint("definition.width * 0.44", " definition.height * 0.24")}
        });
        skRectangle(sketch1, "leftForearm", {
            "firstCorner"  : ${fsPoint("-definition.width * 0.50", "-definition.height * 0.18")},
            "secondCorner" : ${fsPoint("-definition.width * 0.32", " definition.height * 0.02")}
        });
        skRectangle(sketch1, "rightForearm", {
            "firstCorner"  : ${fsPoint("definition.width * 0.32", "-definition.height * 0.18")},
            "secondCorner" : ${fsPoint("definition.width * 0.50", " definition.height * 0.02")}
        });
        skRectangle(sketch1, "leftLeg", {
            "firstCorner"  : ${fsPoint("-definition.width * 0.18", "-definition.height * 0.44")},
            "secondCorner" : ${fsPoint("-definition.width * 0.04", "-definition.height * 0.10")}
        });
        skRectangle(sketch1, "rightLeg", {
            "firstCorner"  : ${fsPoint("definition.width * 0.04", "-definition.height * 0.44")},
            "secondCorner" : ${fsPoint("definition.width * 0.18", "-definition.height * 0.10")}
        });
        skRectangle(sketch1, "leftFoot", {
            "firstCorner"  : ${fsPoint("-definition.width * 0.28", "-definition.height * 0.50")},
            "secondCorner" : ${fsPoint("-definition.width * 0.02", "-definition.height * 0.42")}
        });
        skRectangle(sketch1, "rightFoot", {
            "firstCorner"  : ${fsPoint("definition.width * 0.02", "-definition.height * 0.50")},
            "secondCorner" : ${fsPoint("definition.width * 0.28", "-definition.height * 0.42")}
        });
        skSolve(sketch1);
        opExtrude(context, id + "extrudeBlocks", {
            "entities"  : qSketchRegion(id + "sketch1"),
            "direction" : skPlane.normal,
            "endBound"  : BoundingType.BLIND,
            "endDepth"  : definition.depth
        });${d.filletRadiusInches > 0 ? `
        opFillet(context, id + "filletBlocks", {
            "entities" : qEdgeTopologyFilter(qOwnedByBody(qCreatedBy(id + "extrudeBlocks", EntityType.BODY), EntityType.EDGE), EdgeTopology.TWO_SIDED),
            "radius"   : definition.fillet
        });` : ""}`,
  };
}

function tBox(d) {
  return {
    precondition: [
      preconditionPlane(),
      preconditionLength("width",  "Width",    0.01, d.widthInches,   48),
      preconditionLength("height", "Height",   0.01, d.heightInches,  48),
      preconditionLength("depth",  "Depth",    0.01, d.depthInches,   48),
      d.filletRadiusInches > 0
        ? preconditionLength("fillet", "Fillet Radius", 0, d.filletRadiusInches, 4)
        : "",
    ].filter(Boolean).join("\n"),
    body: `${planeVar()}
        var sketch1 = newSketchOnPlane(context, id + "sketch1", { "sketchPlane" : skPlane });
        skRectangle(sketch1, "rect1", {
            "firstCorner"  : vector(-definition.width / (2 * inch), -definition.height / (2 * inch)) * inch,
            "secondCorner" : vector( definition.width / (2 * inch),  definition.height / (2 * inch)) * inch
        });
        skSolve(sketch1);
        opExtrude(context, id + "extrude1", {
            "entities"  : qSketchRegion(id + "sketch1"),
            "direction" : skPlane.normal,
            "endBound"  : BoundingType.BLIND,
            "endDepth"  : definition.depth
        });${d.filletRadiusInches > 0 ? `
        opFillet(context, id + "fillet1", {
            "entities" : qEdgeTopologyFilter(qOwnedByBody(qCreatedBy(id + "extrude1", EntityType.BODY), EntityType.EDGE), EdgeTopology.TWO_SIDED),
            "radius"   : definition.fillet
        });` : ""}`,
  };
}

function tCylinder(d) {
  const boreDefault = d.holeRadiusInches > 0
    ? Math.min(d.holeRadiusInches, Math.max(0.01, d.radiusInches * 0.45))
    : 0;
  const blindTopHole = d.topHoleMode === "blind_top";
  const holeDepthDefault = Math.max(0.05, Math.min(d.holeDepthInches || d.depthInches * 0.6 || 0.5, d.depthInches || 1));
  return {
    precondition: [
      preconditionPlane(),
      preconditionLength("radius", "Radius",  0.01, d.radiusInches, 24),
      preconditionLength("height", "Height",  0.01, d.depthInches,  48),
      preconditionLength("holeRadius", "Hole Radius", 0, Math.max(0, boreDefault), 24),
      blindTopHole
        ? preconditionLength("holeDepth", "Top Hole Depth", 0.01, holeDepthDefault, Math.max(1, d.depthInches || 1))
        : "",
    ].join("\n"),
    body: `${planeVar()}
        var hasBore = definition.holeRadius > 0 * inch && definition.holeRadius < definition.radius;
        var sketch1 = newSketchOnPlane(context, id + "sketch1", { "sketchPlane" : skPlane });
        skCircle(sketch1, "outer", { "center" : vector(0, 0) * inch, "radius" : definition.radius });
        if (hasBore && ${blindTopHole ? "false" : "true"})
        {
            skCircle(sketch1, "inner", { "center" : vector(0, 0) * inch, "radius" : definition.holeRadius });
        }
        skSolve(sketch1);
        var cylEntities = hasBore && ${blindTopHole ? "false" : "true"} ? qSketchRegion(id + "sketch1", true) : qSketchRegion(id + "sketch1");
        opExtrude(context, id + "extrude1", {
            "entities"  : cylEntities,
            "direction" : skPlane.normal,
            "endBound"  : BoundingType.BLIND,
            "endDepth"  : definition.height
        });${blindTopHole ? `
        if (hasBore)
        {
            var topHolePlane = plane(skPlane.origin + skPlane.normal * definition.height, skPlane.normal, skPlane.x);
            var holeSketch = newSketchOnPlane(context, id + "holeSketch", { "sketchPlane" : topHolePlane });
            skCircle(holeSketch, "topHole", { "center" : vector(0, 0) * inch, "radius" : definition.holeRadius });
            skSolve(holeSketch);
            opExtrude(context, id + "topHoleCut", {
                "entities"      : qSketchRegion(id + "holeSketch"),
                "direction"     : -skPlane.normal,
                "endBound"      : BoundingType.BLIND,
                "endDepth"      : definition.holeDepth,
                "operationType" : NewBodyOperationType.REMOVE
            });
        }` : ""}`,
  };
}

function tPolygon(d) {
  const sides = Math.max(3, Math.round(d.sides || 6));
  return {
    precondition: [
      preconditionPlane(),
      preconditionLength("circumradius", "Circumradius", 0.01, d.radiusInches, 24),
      preconditionLength("depth", "Depth", 0.01, d.depthInches, 48),
    ].join("\n"),
    body: `${planeVar()}
        var sketch1 = newSketchOnPlane(context, id + "sketch1", { "sketchPlane" : skPlane });
        skRegularPolygon(sketch1, "poly1", {
            "center"      : vector(0, 0) * inch,
            "firstVertex" : vector(1, 0) * definition.circumradius,
            "sides"       : ${sides}
        });
        skSolve(sketch1);
        opExtrude(context, id + "extrude1", {
            "entities"  : qSketchRegion(id + "sketch1"),
            "direction" : skPlane.normal,
            "endBound"  : BoundingType.BLIND,
            "endDepth"  : definition.depth
        });`,
  };
}

function tLinkage(d) {
  const holeR = d.holeRadiusInches > 0 ? d.holeRadiusInches : d.widthInches * 0.18;
  return {
    precondition: [
      preconditionPlane(),
      preconditionLength("length",    "Total Length",     0.1, d.shaftLengthInches || d.widthInches * 3, 48),
      preconditionLength("width",     "Bar Width",        0.05, d.widthInches, 12),
      preconditionLength("thickness", "Thickness",        0.01, d.depthInches, 4),
      preconditionLength("holeRadius","Pin Hole Radius",  0.01, holeR, 4),
    ].join("\n"),
    body: `${planeVar()}
        var holeOffset = definition.length * 0.5 - definition.holeRadius * 2.5;
        var sketch1 = newSketchOnPlane(context, id + "sketch1", { "sketchPlane" : skPlane });
        skRectangle(sketch1, "body", {
            "firstCorner"  : vector(-definition.length / (2 * inch), -definition.width / (2 * inch)) * inch,
            "secondCorner" : vector( definition.length / (2 * inch),  definition.width / (2 * inch)) * inch
        });
        skCircle(sketch1, "holeL", { "center" : vector(-1, 0) * holeOffset, "radius" : definition.holeRadius });
        skCircle(sketch1, "holeR", { "center" : vector( 1, 0) * holeOffset, "radius" : definition.holeRadius });
        skSolve(sketch1);
        opExtrude(context, id + "extrude1", {
            "entities"  : qSketchRegion(id + "sketch1", true),
            "direction" : skPlane.normal,
            "endBound"  : BoundingType.BLIND,
            "endDepth"  : definition.thickness
        });`,
  };
}

function tPlateHoles(d) {
  const num = Math.max(1, Math.round(d.numHoles || 4)); // 1: a box with one center hole
  const holeR = d.holeRadiusInches || 0.2;
  const sp    = d.holeSpacingInches || d.widthInches / (num + 1);
  let circles = "";
  for (let i = 0; i < num; i++) {
    const x = n(-((num - 1) * sp) / 2 + i * sp);
    circles += `\n        skCircle(sketch1, "hole${i+1}", { "center" : vector(${x}, 0) * inch, "radius" : definition.holeRadius });`;
  }
  return {
    precondition: [
      preconditionPlane(),
      preconditionLength("width",      "Width",       0.1, d.widthInches,      48),
      preconditionLength("height",     "Height",      0.1, d.heightInches,     48),
      preconditionLength("depth",      "Thickness",   0.01, d.depthInches,     4),
      preconditionLength("holeRadius", "Hole Radius", 0.01, holeR,             4),
    ].join("\n"),
    body: `${planeVar()}
        var sketch1 = newSketchOnPlane(context, id + "sketch1", { "sketchPlane" : skPlane });
        skRectangle(sketch1, "plate", {
            "firstCorner"  : vector(-definition.width  / (2 * inch), -definition.height / (2 * inch)) * inch,
            "secondCorner" : vector( definition.width  / (2 * inch),  definition.height / (2 * inch)) * inch
        });${circles}
        skSolve(sketch1);
        opExtrude(context, id + "extrude1", {
            "entities"  : qSketchRegion(id + "sketch1", true),
            "direction" : skPlane.normal,
            "endBound"  : BoundingType.BLIND,
            "endDepth"  : definition.depth
        });`,
  };
}

function tLBracket(d) {
  return {
    precondition: [
      preconditionPlane(),
      preconditionLength("armWidth",   "Arm Width",  0.1, d.widthInches,      24),
      preconditionLength("armHeight",  "Arm Height", 0.1, d.heightInches,     24),
      preconditionLength("length",     "Length",     0.1, d.depthInches,      48),
      preconditionLength("wall",       "Wall Thickness", 0.01, d.wallThicknessInches, 2),
    ].join("\n"),
    body: `${planeVar()}
        // Divide lengths by inch to get unitless scalars for vector coordinates.
        // vector(a, b) * inch re-attaches the unit — this is the correct FS pattern.
        var awv = definition.armWidth  / inch;
        var ahv = definition.armHeight / inch;
        var wtv = definition.wall      / inch;
        var sketch1 = newSketchOnPlane(context, id + "sketch1", { "sketchPlane" : skPlane });
        // Closed 6-segment L-profile (clockwise from origin):
        // (0,0)→(aw,0)→(aw,wt)→(wt,wt)→(wt,ah)→(0,ah)→(0,0)
        skLineSegment(sketch1, "s1", { "start" : vector(0,   0  ) * inch, "end" : vector(awv, 0  ) * inch });
        skLineSegment(sketch1, "s2", { "start" : vector(awv, 0  ) * inch, "end" : vector(awv, wtv) * inch });
        skLineSegment(sketch1, "s3", { "start" : vector(awv, wtv) * inch, "end" : vector(wtv, wtv) * inch });
        skLineSegment(sketch1, "s4", { "start" : vector(wtv, wtv) * inch, "end" : vector(wtv, ahv) * inch });
        skLineSegment(sketch1, "s5", { "start" : vector(wtv, ahv) * inch, "end" : vector(0,   ahv) * inch });
        skLineSegment(sketch1, "s6", { "start" : vector(0,   ahv) * inch, "end" : vector(0,   0  ) * inch });
        skSolve(sketch1);
        opExtrude(context, id + "extrude1", {
            "entities"  : qSketchRegion(id + "sketch1"),
            "direction" : skPlane.normal,
            "endBound"  : BoundingType.BLIND,
            "endDepth"  : definition.length
        });`,
  };
}

function tFlange(d) {
  const num  = Math.max(2, Math.round(d.numHoles || 4));
  const bR   = d.holeRadiusInches || 0.25;
  const boltR = d.radiusInches * 0.75;
  let holes = `\n        skCircle(sketch1, "bore", { "center" : vector(0, 0) * inch, "radius" : definition.boreRadius });`;
  for (let i = 0; i < num; i++) {
    const ang = (2 * Math.PI * i) / num;
    holes += `\n        skCircle(sketch1, "bh${i+1}", { "center" : vector(${n(boltR * Math.cos(ang))}, ${n(boltR * Math.sin(ang))}) * inch, "radius" : definition.holeRadius });`;
  }
  return {
    precondition: [
      preconditionPlane(),
      preconditionLength("outerRadius", "Outer Radius", 0.1, d.radiusInches, 24),
      preconditionLength("boreRadius",  "Bore Radius",  0.01, bR * 2, 12),
      preconditionLength("holeRadius",  "Bolt Hole Radius", 0.01, bR, 4),
      preconditionLength("thickness",   "Thickness",    0.01, d.depthInches, 4),
    ].join("\n"),
    body: `${planeVar()}
        var sketch1 = newSketchOnPlane(context, id + "sketch1", { "sketchPlane" : skPlane });
        skCircle(sketch1, "disk", { "center" : vector(0, 0) * inch, "radius" : definition.outerRadius });${holes}
        skSolve(sketch1);
        opExtrude(context, id + "extrude1", {
            "entities"  : qSketchRegion(id + "sketch1", true),
            "direction" : skPlane.normal,
            "endBound"  : BoundingType.BLIND,
            "endDepth"  : definition.thickness
        });`,
  };
}

function tHexNut(d) {
  const circumR = d.widthInches / Math.sqrt(3);
  const holeR   = d.holeRadiusInches || d.widthInches * 0.22;
  return {
    precondition: [
      preconditionPlane(),
      preconditionLength("acrossFlats", "Across Flats", 0.05, d.widthInches, 8),
      preconditionLength("thickness",   "Thickness",    0.01, d.depthInches, 4),
      preconditionLength("boreRadius",  "Bore Radius",  0.01, holeR, 4),
    ].join("\n"),
    body: `${planeVar()}
        var circumR = definition.acrossFlats / sqrt(3);
        var sketch1 = newSketchOnPlane(context, id + "sketch1", { "sketchPlane" : skPlane });
        skRegularPolygon(sketch1, "hex", { "center" : vector(0, 0) * inch, "firstVertex" : vector(1, 0) * circumR, "sides" : 6 });
        skCircle(sketch1, "bore", { "center" : vector(0, 0) * inch, "radius" : definition.boreRadius });
        skSolve(sketch1);
        opExtrude(context, id + "extrude1", {
            "entities"  : qSketchRegion(id + "sketch1", true),
            "direction" : skPlane.normal,
            "endBound"  : BoundingType.BLIND,
            "endDepth"  : definition.thickness
        });`,
  };
}

function tWasher(d) {
  return {
    precondition: [
      preconditionPlane(),
      preconditionLength("outerRadius", "Outer Radius", 0.01, d.radiusInches, 12),
      preconditionLength("innerRadius", "Inner Radius", 0.01, d.holeRadiusInches || d.radiusInches * 0.4, 12),
      preconditionLength("thickness",   "Thickness",    0.001, d.depthInches || 0.1, 2),
    ].join("\n"),
    body: `${planeVar()}
        var sketch1 = newSketchOnPlane(context, id + "sketch1", { "sketchPlane" : skPlane });
        skCircle(sketch1, "outer", { "center" : vector(0, 0) * inch, "radius" : definition.outerRadius });
        skCircle(sketch1, "inner", { "center" : vector(0, 0) * inch, "radius" : definition.innerRadius });
        skSolve(sketch1);
        opExtrude(context, id + "extrude1", {
            "entities"  : qSketchRegion(id + "sketch1", true),
            "direction" : skPlane.normal,
            "endBound"  : BoundingType.BLIND,
            "endDepth"  : definition.thickness
        });`,
  };
}

function tBushing(d) {
  const innerR = d.holeRadiusInches || d.radiusInches * 0.6;
  return {
    precondition: [
      preconditionPlane(),
      preconditionLength("outerRadius", "Outer Radius", 0.01, d.radiusInches, 12),
      preconditionLength("innerRadius", "Inner Radius", 0.01, innerR, 12),
      preconditionLength("length",      "Length",       0.01, d.depthInches, 24),
    ].join("\n"),
    body: `${planeVar()}
        var sketch1 = newSketchOnPlane(context, id + "sketch1", { "sketchPlane" : skPlane });
        skCircle(sketch1, "outer", { "center" : vector(0, 0) * inch, "radius" : definition.outerRadius });
        skCircle(sketch1, "inner", { "center" : vector(0, 0) * inch, "radius" : definition.innerRadius });
        skSolve(sketch1);
        opExtrude(context, id + "extrude1", {
            "entities"  : qSketchRegion(id + "sketch1", true),
            "direction" : skPlane.normal,
            "endBound"  : BoundingType.BLIND,
            "endDepth"  : definition.length
        });`,
  };
}

// Hitch Peg: cylindrical shaft + hemispherical dome on top
// Uses opSphere approximated via a revolved semicircle on a construction plane --------------- CHange this should not be a template
function tHitchPeg(d) {
  const shaftR = d.widthInches / 2 || 0.125;   // shaft radius
  const headR  = d.radiusInches   || 0.208;    // dome radius
  const shaftH = d.depthInches    || 0.5;      // shaft height
  return {
    precondition: [
      preconditionPlane(),
      preconditionLength("shaftRadius", "Shaft Radius",  0.01, shaftR, 4),
      preconditionLength("shaftHeight", "Shaft Height",  0.01, shaftH, 12),
      preconditionLength("headRadius",  "Head Radius",   0.01, headR,  4),
    ].join("\n"),
    body: `${planeVar()}
        // Shaft
        fCylinder(context, id + "shaft", {
            "bottomCenter"  : skPlane.origin,
            "topCenter"     : skPlane.origin + skPlane.normal * definition.shaftHeight,
            "radius"        : definition.shaftRadius
        });
        // Dome head — revolved semicircle centred at top of shaft
        var domePlane = plane(skPlane.origin + skPlane.normal * definition.shaftHeight, skPlane.normal, skPlane.x);
        var domeSketch = newSketchOnPlane(context, id + "domeSketch", { "sketchPlane" : domePlane });
        skLineSegment(domeSketch, "axis",  { "start" : vector(0, 0) * inch, "end" : vector(0, 1) * definition.headRadius });
        skArc(domeSketch, "dome", {
            "start" : vector(0, 1) * definition.headRadius,
            "mid"   : vector(1, 0) * definition.headRadius,
            "end"   : vector(0, -1) * definition.headRadius
        });
        skLineSegment(domeSketch, "base", { "start" : vector(0, -1) * definition.headRadius, "end" : vector(0, 0) * inch });
        skSolve(domeSketch);
        opRevolve(context, id + "dome", {
            "entities"  : qSketchRegion(id + "domeSketch"),
            "axis"      : line(skPlane.origin + skPlane.normal * definition.shaftHeight, skPlane.normal),
            "angleForward" : 2 * PI * radian
        });
        opBoolean(context, id + "merge", {
            "tools" : qUnion([
                qCreatedBy(id + "dome", EntityType.BODY),
                qCreatedBy(id + "shaft", EntityType.BODY)
            ]),
            "operationType" : BooleanOperationType.UNION
        });`,
  };
}

// ── CONE / FRUSTUM / TAPERED ─────────────────────────────────────────────────
// Covers: cone, funnel, nozzle, tapered shaft tip, carrot-approximation (frustum).
function tCone(d) {
  const botR = Math.max(0.05, d.radiusInches || d.widthInches / 2 || 0.5);
  const topR = Math.max(0, d.holeRadiusInches || 0);
  const ht   = Math.max(0.05, d.heightInches || d.depthInches || 2.0);
  return {
    precondition: [
      preconditionPlane(),
      preconditionLength("bottomRadius", "Base Radius",          0.01, botR, 24),
      preconditionLength("topRadius",    "Top Radius (0 = tip)", 0,    topR, 24),
      preconditionLength("height",       "Height",               0.01, ht,   48),
    ].join("\n"),
    body: `${planeVar()}
        var bRv = definition.bottomRadius / inch;
        var tRv = definition.topRadius    / inch;
        var htv = definition.height       / inch;
        // Profile on an upright plane through the axis (sketch x = radius, sketch y = up), so the
        // cone stands on the chosen plane instead of lying in it.
        var profilePlane = plane(skPlane.origin, cross(skPlane.x, skPlane.normal), skPlane.x);
        var profileSketch = newSketchOnPlane(context, id + "profile", { "sketchPlane" : profilePlane });
        skLineSegment(profileSketch, "axis", { "start" : vector(0,   0  ) * inch, "end" : vector(0,   htv) * inch });
        skLineSegment(profileSketch, "base", { "start" : vector(0,   0  ) * inch, "end" : vector(bRv, 0  ) * inch });
        skLineSegment(profileSketch, "side", { "start" : vector(bRv, 0  ) * inch, "end" : vector(tRv, htv) * inch });
        if (tRv > 1e-6)
        {
            // A pointed cone (top radius 0) has no top edge: a zero-length line fails.
            skLineSegment(profileSketch, "top",  { "start" : vector(tRv, htv) * inch, "end" : vector(0,   htv) * inch });
        }
        skSolve(profileSketch);
        var revolveAxis = line(skPlane.origin, skPlane.normal);
        opRevolve(context, id + "cone", {
            "entities"     : qSketchRegion(id + "profile"),
            "axis"         : revolveAxis,
            "angleForward" : 2 * PI * radian
        });`,
  };
}

// ── STEPPED SHAFT ─────────────────────────────────────────────────────────────
function tSteppedShaft(d) {
  const r1 = Math.max(0.05, d.radiusInches || 0.5);
  const r2 = Math.max(0.02, r1 * 0.6);
  const h1 = Math.max(0.05, d.depthInches || 1.0);
  const h2 = Math.max(0.05, h1 * 0.6);
  return {
    precondition: [
      preconditionPlane(),
      preconditionLength("radius1", "Large Radius",       0.01, r1, 12),
      preconditionLength("radius2", "Small Radius",       0.01, r2, 12),
      preconditionLength("length1", "Large Section",      0.01, h1, 48),
      preconditionLength("length2", "Small Section",      0.01, h2, 48),
    ].join("\n"),
    body: `${planeVar()}
        fCylinder(context, id + "seg1", {
            "bottomCenter"  : skPlane.origin,
            "topCenter"     : skPlane.origin + skPlane.normal * definition.length1,
            "radius"        : definition.radius1
        });
        fCylinder(context, id + "seg2", {
            "bottomCenter"  : skPlane.origin + skPlane.normal * definition.length1,
            "topCenter"     : skPlane.origin + skPlane.normal * (definition.length1 + definition.length2),
            "radius"        : definition.radius2
        });
        opBoolean(context, id + "join", {
            "tools" : qUnion([
                qCreatedBy(id + "seg2", EntityType.BODY),
                qCreatedBy(id + "seg1", EntityType.BODY)
            ]),
            "operationType" : BooleanOperationType.UNION
        });`,
  };
}

// ── PIPE ─────────────────────────────────────────────────────────────────────
function tPipe(d) {
  const outerR = Math.max(0.1, d.radiusInches || 0.5);
  const wallT  = Math.max(0.01, d.wallThicknessInches || outerR * 0.2);
  const len    = Math.max(0.1, d.shaftLengthInches || d.depthInches || 4.0);
  return {
    precondition: [
      preconditionPlane(),
      preconditionLength("outerRadius",   "Outer Radius",   0.01,  outerR, 24),
      preconditionLength("wallThickness", "Wall Thickness", 0.005, wallT,   4),
      preconditionLength("length",        "Length",         0.01,  len,   120),
    ].join("\n"),
    body: `${planeVar()}
        var innerR = definition.outerRadius - definition.wallThickness;
        var sketch1 = newSketchOnPlane(context, id + "sketch1", { "sketchPlane" : skPlane });
        skCircle(sketch1, "outer", { "center" : vector(0, 0) * inch, "radius" : definition.outerRadius });
        skCircle(sketch1, "inner", { "center" : vector(0, 0) * inch, "radius" : innerR });
        skSolve(sketch1);
        opExtrude(context, id + "extrude1", {
            "entities"  : qSketchRegion(id + "sketch1", true),
            "direction" : skPlane.normal,
            "endBound"  : BoundingType.BLIND,
            "endDepth"  : definition.length
        });`,
  };
}


// Spur gear with involute tooth profile

function templateSpurGearFixed(d) {
  const teeth  = Math.max(8, Math.round(d.numTeeth || 20));
  // moduleInches: standard mechanical module converted to inches (2mm ≈ 0.0787")
  const mod    = d.moduleInches > 0 ? d.moduleInches : 0.0787402;
  const pitchR = mod * teeth / 2;
  const addR   = pitchR + mod;                           // addendum (tip) radius
  const dedR   = Math.max(mod * 0.5, pitchR - 1.25 * mod); // dedendum (root) radius
  const faceW  = d.depthInches > 0 ? d.depthInches : mod * 8;
  const boreR  = d.holeRadiusInches || 0;

  const TAU  = 2 * Math.PI;
  const ta   = TAU / teeth;   // angular pitch (radians per tooth)
  const frac = 0.38;          // tooth half-angle as fraction of angular pitch

  // Returns a FeatureScript vector literal for point (r, angle)
  const vStr = (r, a) =>
    `vector(${n(Math.cos(a) * r)}, ${n(Math.sin(a) * r)}) * inch`;

  let segs = [];
  for (let i = 0; i < teeth; i++) {
    const center = i * ta;
    // Root-land: from previous tooth's right flank to this tooth's left flank
    const aGapStart   = center - ta * (1 - frac);   // = (i-1)*ta + frac*ta  (periodic)
    const aGapEnd     = center - ta * frac;
    // Tooth flanks and tip
    const aTipLeft    = center - ta * frac * 0.5;
    const aTipRight   = center + ta * frac * 0.5;
    const aFlankRight = center + ta * frac;

    const si = i * 4;
    segs.push(`skLineSegment(sketch1, "g${si+0}", { "start" : ${vStr(dedR, aGapStart)},   "end" : ${vStr(dedR, aGapEnd)}   });`);
    segs.push(`skLineSegment(sketch1, "g${si+1}", { "start" : ${vStr(dedR, aGapEnd)},     "end" : ${vStr(addR, aTipLeft)}  });`);
    segs.push(`skLineSegment(sketch1, "g${si+2}", { "start" : ${vStr(addR, aTipLeft)},    "end" : ${vStr(addR, aTipRight)} });`);
    segs.push(`skLineSegment(sketch1, "g${si+3}", { "start" : ${vStr(addR, aTipRight)},   "end" : ${vStr(dedR, aFlankRight)} });`);
    // Note: tooth[i] aFlankRight == tooth[i+1] aGapStart  (mod 2π) → sketch closes ✓
  }

  const indent  = '        ';
  const segStr  = segs.map(s => indent + s).join('\n');
  const boreStr = boreR > 0
    ? `\n${indent}skCircle(sketch1, "bore", { "center" : vector(0, 0) * inch, "radius" : ${n(boreR)} * inch });`
    : '';

  return `${planeVar()}
        var sketch1 = newSketchOnPlane(context, id + "sketch1", { "sketchPlane" : skPlane });
${segStr}${boreStr}
        skSolve(sketch1);
        opExtrude(context, id + "extrude1", {
            "entities"  : qSketchRegion(id + "sketch1"${boreR > 0 ? ', true' : ''}),
            "direction" : skPlane.normal,
            "endBound"  : BoundingType.BLIND,
            "endDepth"  : ${n(faceW)} * inch
        });`;
}

// Shared procedural spur-gear body: the tooth outline is computed AT REGENERATION
// TIME inside FeatureScript, so every dialog parameter (teeth count, pitch radius,
// bore, face width) actually drives the geometry. The old template baked tooth
// coordinates into the file at build time, which made Number of Teeth and Pitch
// Radius dead controls in the Onshape dialog.
function proceduralGearBody() {
  return `${planeVar()}
        var teeth = definition.numTeeth;
        var pitchR = definition.pitchRadius / inch;
        var toothModule = 2 * pitchR / teeth;
        var tipR = pitchR + toothModule;
        var rootR = max(toothModule * 0.5, pitchR - 1.25 * toothModule);
        // Involute flanks, 20 degree pressure angle. At radius r the tooth's half angle is
        // PI / (2 * teeth) + inv(20 deg) - inv(a), with cos(a) = baseR / r and inv(a) = tan(a) - a.
        var baseR = pitchR * cos(20 * degree);
        var invPitch = tan(20 * degree) - 20 * PI / 180;
        var startR = max(baseR, rootR);
        var steps = 5;
        var flank = [];
        for (var s = 0; s <= steps; s += 1)
        {
            var r = startR + (tipR - startR) * s / steps;
            var a = acos(min(1, baseR / r));
            flank = append(flank, [r, max(0.004, PI / (2 * teeth) + invPitch - (tan(a) - a / radian))]);
        }
        // Below the base circle there is no involute: the flank runs straight in to the root.
        if (rootR < baseR)
        {
            flank = concatenateArrays([[[rootR, flank[0][1]]], flank]);
        }

        var sketch1 = newSketchOnPlane(context, id + "sketch1", { "sketchPlane" : skPlane });

        // One closed outline: up the left flank and down the right flank of every tooth.
        var outline = [];
        var last = size(flank) - 1;
        for (var i = 0; i < teeth; i += 1)
        {
            var center = i * 2 * PI / teeth;
            for (var k = 0; k <= last; k += 1)
            {
                var left = (center - flank[k][1]) * radian;
                outline = append(outline, vector(cos(left) * flank[k][0], sin(left) * flank[k][0]));
            }
            for (var m = last; m >= 0; m -= 1)
            {
                var right = (center + flank[m][1]) * radian;
                outline = append(outline, vector(cos(right) * flank[m][0], sin(right) * flank[m][0]));
            }
        }
        var pointCount = size(outline);
        for (var j = 0; j < pointCount; j += 1)
        {
            var nextIndex = j + 1 == pointCount ? 0 : j + 1;
            skLineSegment(sketch1, "g" ~ j, {
                "start" : outline[j] * inch,
                "end" : outline[nextIndex] * inch
            });
        }

        if (definition.boreRadius > 0 * inch)
        {
            skCircle(sketch1, "bore", { "center" : vector(0, 0) * inch, "radius" : definition.boreRadius });
        }
        skSolve(sketch1);

        opExtrude(context, id + "extrude1", {
            "entities"  : qSketchRegion(id + "sketch1", true),
            "direction" : skPlane.normal,
            "endBound"  : BoundingType.BLIND,
            "endDepth"  : definition.faceWidth
        });

        // Optional keyway: a slot from the bore outward, through the whole face width.
        // Keyway Width 0 means no keyway.
        if (definition.keyWidth > 0 * inch && definition.boreRadius > 0 * inch)
        {
            var keySketch = newSketchOnPlane(context, id + "keySketch", { "sketchPlane" : skPlane });
            skRectangle(keySketch, "key", {
                "firstCorner" : vector(0 * inch, -definition.keyWidth / 2),
                "secondCorner" : vector(definition.boreRadius + definition.keyDepth, definition.keyWidth / 2)
            });
            skSolve(keySketch);
            opExtrude(context, id + "keyCutter", {
                "entities"  : qSketchRegion(id + "keySketch"),
                "direction" : skPlane.normal,
                "endBound"  : BoundingType.BLIND,
                "endDepth"  : definition.faceWidth
            });
            opBoolean(context, id + "keyway", {
                "tools" : qCreatedBy(id + "keyCutter", EntityType.BODY),
                "targets" : qCreatedBy(id + "extrude1", EntityType.BODY),
                "operationType" : BooleanOperationType.SUBTRACTION
            });
        }`;
}

function gearPrecondition(defaultTeeth, defaultPitchRadius, defaultBoreRadius, defaultFaceWidth, defaultKeyWidth = 0, defaultKeyDepth = 0.04) {
  return [
    preconditionPlane(),
    preconditionInteger("numTeeth", "Number of Teeth", 6, defaultTeeth, 200),
    preconditionLength("pitchRadius", "Pitch Radius", 0.1, defaultPitchRadius, 24),
    preconditionLength("boreRadius", "Bore Radius", 0, defaultBoreRadius, 12),
    preconditionLength("faceWidth", "Face Width", 0.05, defaultFaceWidth, 24),
    preconditionLength("keyWidth", "Keyway Width (0 = none)", 0, defaultKeyWidth, 1),
    preconditionLength("keyDepth", "Keyway Depth", 0.01, defaultKeyDepth, 1),
  ].join("\n");
}

function tGear(d) {
  const defaultTeeth = Math.max(8, Math.round(d.numTeeth || 20));
  const defaultPitchRadius = d.pitchRadius || d.radiusInches || ((d.moduleInches || 0.0787402) * defaultTeeth / 2);
  const defaultBoreRadius = d.boreRadius || d.holeRadiusInches || 0.2;
  const defaultFaceWidth = d.faceWidth || d.depthInches || 0.5;
  // A keyway about a quarter of the bore diameter wide and half as deep (DIN 6885 ballpark),
  // only when the prompt asked for one.
  const keyWidth = d.keyway ? Math.max(0.04, Math.round(defaultBoreRadius * 2 / 4 * 1000) / 1000) : 0;
  const keyDepth = Math.max(0.01, Math.round(Math.max(keyWidth, 0.08) / 2 * 1000) / 1000);
  return {
    precondition: gearPrecondition(defaultTeeth, defaultPitchRadius, defaultBoreRadius, defaultFaceWidth, keyWidth, keyDepth),
    body: proceduralGearBody(),
  };
}

// ─── Assemble full FeatureScript file ───────────────────────────────────────── CHANGE THIS, THIS CAN BE USED AS A EXAMPLE NOT THE FINAL RESULT

export function buildFeatureScript(d) {
  let template;
  switch (d.shape) {
    case "ROBOT_MECH":  template = tRobotMech(d);  break;
    case "CYLINDER":    template = tCylinder(d);    break;
    case "PLATE":       template = tBox(d);         break;
    case "POLYGON":     template = tPolygon(d);     break;
    case "LINKAGE":     template = tLinkage(d);     break;
    case "PLATE_HOLES": template = tPlateHoles(d);  break;
    case "L_BRACKET":
    case "T_BRACKET":   template = tLBracket(d);    break;
    case "FLANGE":      template = tFlange(d);      break;
    case "HEX_NUT":       template = tHexNut(d);       break;
    case "WASHER":        template = tWasher(d);       break;
    case "BUSHING":       template = tBushing(d);      break;
    case "HITCH_PEG":     template = tHitchPeg(d);    break;
    case "CONE":          template = tCone(d);         break;
    case "STEPPED_SHAFT": template = tSteppedShaft(d); break;
    case "PIPE":          template = tPipe(d);         break;
    case "GEAR_SPUR":   template = tGear(d);        break;
    case "BOX":
    default:
      if (d.holeRadiusInches > 0) {
        // box with a center hole — use plate with a single hole in sketch
        const modified = { ...d, numHoles: 1, holeSpacingInches: 0 };
        template = tPlateHoles(modified);
      } else {
        template = tBox(d);
      }
  }

  const name  = (d.featureName  || "aiShape").replace(/[^a-zA-Z0-9_]/g, "");
  const label = (d.featureLabel || "AI Shape").replace(/"/g, "'");

  return `FeatureScript 2931;
import(path : "onshape/std/geometry.fs", version : "2931.0");

annotation { "Feature Type Name" : "${label}" }
export const ${name} = defineFeature(function(context is Context, id is Id, definition is map)
    precondition
    {
${template.precondition}
    }
    {
${template.body}
    });
`;
}
// dleete this later this 
const STOP_WORDS = new Set([
  "the", "and", "for", "with", "that", "this", "into", "from", "make", "build",
  "create", "using", "inch", "inches", "mm", "part", "feature", "featurescript",
  "model", "needs", "need", "have", "has", "like", "able", "user", "adjust",
  "dimension", "dimensions", "change", "changes", "thing", "shape"
]);

function normalizeText(value) {
  return String(value || "").replace(/\s+/g, " ").trim();
}

function normalizeLearningContext(learningContext = {}) {
  return {
    ...learningContext,
    prompt: String(learningContext.prompt || ""),
    notes: Array.isArray(learningContext.notes) ? [...learningContext.notes] : [],
    examples: Array.isArray(learningContext.examples) ? [...learningContext.examples] : [],
    knowledge: Array.isArray(learningContext.knowledge) ? [...learningContext.knowledge] : [],
    featureScriptDocs: Array.isArray(learningContext.featureScriptDocs) ? [...learningContext.featureScriptDocs] : [],
  };
}


// delete this later, the model can already do this
function extractPromptKeywords(prompt, limit = 6) {
  const words = normalizeText(prompt)
    .toLowerCase()
    .match(/[a-z0-9_]+/g) || [];
  return [...new Set(words.filter(word => word.length > 2 && !STOP_WORDS.has(word)))].slice(0, limit);
}

function summarizeDimsForPrompt(dims) {
  return JSON.stringify({
    shape: dims.shape,
    confidence: dims.confidence,
    widthInches: dims.widthInches,
    heightInches: dims.heightInches,
    depthInches: dims.depthInches,
    radiusInches: dims.radiusInches,
    holeRadiusInches: dims.holeRadiusInches,
    filletRadiusInches: dims.filletRadiusInches,
    pressureAngleDegrees: dims.pressureAngleDegrees,
    sides: dims.sides,
    wallThicknessInches: dims.wallThicknessInches,
    shaftLengthInches: dims.shaftLengthInches,
    holeSpacingInches: dims.holeSpacingInches,
    numHoles: dims.numHoles,
    numTeeth: dims.numTeeth,
    topHoleMode: dims.topHoleMode,
    holeDepthInches: dims.holeDepthInches,
  });
}
// delete this later, the model can do this later
function summarizeFeatureScript(code, maxLines = 12) {
  return normalizeText(
    String(code || "")
      .split(/\r?\n/)
      .map(line => line.trim())
      .filter(Boolean)
      .slice(0, maxLines)
      .join(" ")
  );
}

// What the AI is shown of a library example. Most examples are longer than the prompt budget
// and used to be cut off mid-file, so the AI saw the dialog but not the construction (the TV
// example showed nothing but the part-kit helpers). The kit is already described in the
// instructions and a long dialog is repetitive, so drop the kit and keep only the first few
// parameters: the feature body, which carries the lesson, then fits.
function compactExampleForPrompt(code, maxChars = 3600, keepParams = 3) {
  let text = stripPartKit(String(code || "")).replace(/\r/g, "").replace(/\n{3,}/g, "\n\n").trim();
  if (text.length <= maxChars) return text;
  // The file's header comment repeats the lesson that is printed above the example.
  const featureStart = text.search(/^annotation\s*\{\s*"Feature Type Name"/m);
  if (featureStart > 0) {
    const head = text.slice(0, featureStart).split("\n").filter(line => !/^\s*\/\//.test(line)).join("\n").replace(/\n{3,}/g, "\n\n");
    text = head + text.slice(featureStart);
  }
  const head = text.match(/\bprecondition\s*\{/);
  if (!head) return text;
  const open = head.index + head[0].length - 1;
  const close = findMatchingBrace(text, open);
  if (close < 0) return text;
  const lines = text.slice(open + 1, close).split("\n");
  const kept = [];
  let params = 0;
  let cut = -1;
  for (let i = 0; i < lines.length; i += 1) {
    if (/\bdefinition\.\w+/.test(lines[i])) {
      params += 1;
      if (params > keepParams) { cut = i; break; }
    }
    kept.push(lines[i]);
  }
  if (cut < 0) return text;
  // The annotation line belonging to the first dropped parameter goes too.
  while (kept.length && /^\s*annotation\b/.test(kept[kept.length - 1])) kept.pop();
  const remaining = lines.slice(cut).filter(line => /\bdefinition\.\w+/.test(line)).length;
  const indent = (lines[cut].match(/^\s*/) || ["        "])[0];
  kept.push(`${indent}// ... ${remaining} more parameter${remaining === 1 ? "" : "s"}, declared the same way`);
  const closeIndent = lines[lines.length - 1].match(/^\s*$/) ? lines[lines.length - 1] : "";
  return `${text.slice(0, open + 1)}${kept.join("\n")}\n${closeIndent}${text.slice(close)}`;
}

function compactFeaturePattern(code, maxChars = 1600) {
  const normalized = String(code || "").replace(/\r/g, "").trim();
  if (!normalized) return "";
  return normalized.length > maxChars ? `${normalized.slice(0, maxChars)}\n...` : normalized;
}
// Thinking 
function buildLearningContextText(learningContext = {}) {
  const lines = [];
  const notes = Array.isArray(learningContext.notes) ? learningContext.notes : [];
  const knowledge = Array.isArray(learningContext.knowledge) ? learningContext.knowledge : [];
  const featureScriptDocs = Array.isArray(learningContext.featureScriptDocs) ? learningContext.featureScriptDocs : [];
  // Note: raw fs_example rows from the legacy CSV are excluded below — their code
  // uses patterns the validator forbids (Default annotations, LENGTH_BOUNDS).
  // Compile-verified grounding now comes from data/fs_examples via
  // buildFsExamplePromptBlock, and gears use the validated gear template.

  if (notes.length) {
    lines.push("Project-specific guidance from prior runs:");
    notes.forEach((note, index) => lines.push(`${index + 1}. ${normalizeText(note)}`));
  }

  if (featureScriptDocs.length) {
    lines.push("FeatureScript documentation to apply first:");
    featureScriptDocs.slice(0, 4).forEach((entry, index) => {
      const title = normalizeText(entry.title || `Doc ${index + 1}`);
      const source = normalizeText(entry.source || "local FS docs");
      const text = normalizeText(entry.text || "").slice(0, 520);
      lines.push(`${index + 1}. ${title} (${source})`);
      if (text) lines.push(`   ${text}`);
    });
    lines.push("Use these docs as the source of truth for syntax, API usage, and operation ordering.");
  } else {
    // No indexed FS docs on disk — inject core FeatureScript syntax reference inline.
    lines.push("FeatureScript core syntax reference (use these rules as ground truth):");
    lines.push(`1. Feature structure: export const name = defineFeature(function(context is Context, id is Id, definition is map) precondition { ... } { ... });`);
    lines.push(`2. Length params: annotation { "Name": "Label" } isLength(definition.param, { (inch) : [0.1, 1.0, 10.0] } as LengthBoundSpec); — in the body, definition.param already carries Length; never multiply by * inch again.`);
    lines.push(`3. Integer params in FS 2931 require a bounds map: annotation { "Name": "Count" } isInteger(definition.count, { (unitless) : [1, 20, 200] } as IntegerBoundSpec);`);
    lines.push(`4. Degrees and other dimensionless dialog values should also use isInteger bounds. Do not write definition.x is number; or separate >= / <= lines in the precondition.`);
    lines.push(`5. Plane selection: annotation { "Name": "Plane", "Filter": GeometryType.PLANE, "MaxNumberOfPicks": 1 } definition.location is Query;`);
    lines.push(`   In body: var skPlane = isQueryEmpty(context, definition.location) ? plane(WORLD_ORIGIN, Z_DIRECTION) : evPlane(context, { "face": definition.location });`);
    lines.push(`6. Sketches: var sk = newSketchOnPlane(context, id + "sk1", { "sketchPlane": skPlane }); — then add entities — then ALWAYS call skSolve(sk); before any opExtrude/opRevolve.`);
    lines.push(`7. Vector coords: vector(x, y) * inch where x and y are unitless numbers (divide a Length by inch to get a number: definition.width / inch).`);
    lines.push(`8. opExtrude: opExtrude(context, id + "ext1", { "entities": qSketchRegion(id + "sk1"), "direction": skPlane.normal, "endBound": BoundingType.BLIND, "endDepth": definition.depth });`);
    lines.push(`9. fCylinder(context, id + "cyl1", { "bottomCenter": skPlane.origin, "topCenter": skPlane.origin + skPlane.normal * definition.height, "radius": r });`);
    lines.push(`10. opBoolean: opBoolean(context, id + "bool1", {
            "tools" : qUnion([
                qCreatedBy(id+"body1", EntityType.BODY),
                qCreatedBy(id+"body2", EntityType.BODY)
            ]),
            "operationType" : BooleanOperationType.UNION
        });`);
    lines.push(`11. Remove helper variables that are computed but never used if they do not affect the final geometry.`);
    lines.push(`12. Lambdas inside feature body MUST use untyped const assignments: const fn = function(x) { return x * 2; }; — named typed functions (function foo(...) { }) are ONLY legal at module top-level.`);
  }

  if (knowledge.length) {
    lines.push("CAD modeling knowledge to apply:");
    const visibleKnowledge = knowledge
      .filter(entry => !normalizeText(entry.memory_type || entry.memoryType || "").toLowerCase().includes("fs_example"))
      .slice(0, 6);
    visibleKnowledge.forEach((entry, index) => {
      const title = normalizeText(entry.title || `Knowledge ${index + 1}`);
      const summary = normalizeText(entry.summary || "").slice(0, 150);
      const hints = Array.isArray(entry.parameter_hints || entry.parameterHints) ? (entry.parameter_hints || entry.parameterHints) : [];
      const notesList = Array.isArray(entry.modeling_notes || entry.modelingNotes) ? (entry.modeling_notes || entry.modelingNotes) : [];
      const keywords = Array.isArray(entry.keywords) ? entry.keywords : [];
      const failureModes = Array.isArray(entry.failure_modes || entry.failureModes) ? (entry.failure_modes || entry.failureModes) : [];
      const validationRules = Array.isArray(entry.validation_rules || entry.validationRules) ? (entry.validation_rules || entry.validationRules) : [];
      const memoryType = normalizeText(entry.memory_type || entry.memoryType || "");
      const quality = Number.isFinite(Number(entry.quality_score)) ? Number(entry.quality_score).toFixed(2) : "";
      const featurePattern = normalizeText(entry.feature_pattern || entry.featurePattern || "").slice(0, 420);

      lines.push(`${index + 1}. ${title}${summary ? ` — ${summary}` : ""}${memoryType || quality ? ` (${[memoryType, quality && `q=${quality}`].filter(Boolean).join(", ")})` : ""}`);
      if (keywords.length) lines.push(`   keywords=${keywords.slice(0, 6).join(", ")}`);
      if (hints.length) lines.push(`   parameters=${hints.slice(0, 4).map(normalizeText).join(" | ")}`);
      if (notesList.length) lines.push(`   modeling=${notesList.slice(0, 3).map(normalizeText).join(" | ")}`);
      if (featurePattern) lines.push(`   confirmed_pattern=${featurePattern}`);
      if (failureModes.length) lines.push(`   avoid=${failureModes.slice(0, 2).map(normalizeText).join(" | ")}`);
      if (validationRules.length) lines.push(`   validate=${validationRules.slice(0, 2).map(normalizeText).join(" | ")}`);
    });
  }

  return lines.join("\n").trim();
}
/* This can be delted later */
function clampNumber(value, fallback, min, max) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(Math.max(parsed, min), max);
}

function truncateText(text, maxChars) {
  const normalized = String(text || "");
  if (normalized.length <= maxChars) return normalized;
  return `${normalized.slice(0, maxChars - 3)}...`;
}

function estimateContextSize(text) {
  return String(text || "").length;
}

function prioritizeLearningContext(context = {}) {
  if (!context || typeof context !== "object") return {};

  const trimmed = {
    ...context,
    featureScriptDocs: Array.isArray(context.featureScriptDocs) ? [...context.featureScriptDocs] : [],
    notes: Array.isArray(context.notes) ? [...context.notes] : [],
    examples: Array.isArray(context.examples) ? [...context.examples] : [],
    knowledge: Array.isArray(context.knowledge) ? [...context.knowledge] : [],
  };

  while (true) {
    const text = buildLearningContextText(trimmed);
    if (estimateContextSize(text) <= GROQ_MAX_PROMPT_CHARS) return trimmed;

    if (trimmed.knowledge.length > 2) {
      trimmed.knowledge = trimmed.knowledge.slice(0, Math.max(1, trimmed.knowledge.length - 1));
      continue;
    }

    if (trimmed.examples.length > 1) {
      trimmed.examples = trimmed.examples.slice(0, 1);
      continue;
    }

    if (trimmed.notes.length > 2) {
      trimmed.notes = trimmed.notes.slice(0, 2);
      continue;
    }

    if (trimmed.featureScriptDocs.length > 3) {
      trimmed.featureScriptDocs = trimmed.featureScriptDocs.slice(0, 3).map(doc => ({
        ...doc,
        text: truncateText(doc.text, 900),
      }));
      continue;
    }

    if (trimmed.featureScriptDocs.length > 1) {
      trimmed.featureScriptDocs = trimmed.featureScriptDocs.slice(0, 2).map(doc => ({
        ...doc,
        text: truncateText(doc.text, 550),
      }));
      continue;
    }

    if (trimmed.notes.length > 0) {
      trimmed.notes = [];
      continue;
    }

    if (trimmed.examples.length > 0) {
      trimmed.examples = [];
      continue;
    }

    if (trimmed.knowledge.length > 0) {
      trimmed.knowledge = [];
      continue;
    }

    return trimmed;
  }
}

function withLearningContext(basePrompt, learningContext) {
  const safeContext = prioritizeLearningContext(learningContext);
  const learningText = buildLearningContextText(safeContext);
  if (!learningText) return basePrompt;
  return `${basePrompt}\n\nDATABASE CONTEXT\n${learningText}`;
}

function makeRequestId(prompt = "") {
  return `${Date.now()}-${stableHash(prompt).toString(36)}`;
}

function safeStageKeyCount(stage) {
  try {
    return getStageKeyPool(stage).length;
  } catch {
    return 0;
  }
}




function buildContextMeta(dims, learningContext = {}) {
  return {
    project: "CAD_AI",
    units: "inch",
    targetPlatform: "Onshape",
    generatorVersion: "nine_key_four_pass_pipeline_v1",
    shape: dims.shape,
    confidence: dims.confidence,
    generationStrategy: GENERATION_STRATEGY,
    validatedTemplates: USE_VALIDATED_TEMPLATES,
    allowTemplateFallback: ALLOW_TEMPLATE_FALLBACK,
    operationCompilerFallback: ENABLE_OPERATION_COMPILER_FALLBACK,
    adaptiveExamples: Array.isArray(learningContext.examples) ? learningContext.examples.length : 0,
    adaptiveKnowledge: Array.isArray(learningContext.knowledge) ? learningContext.knowledge.length : 0,
  };
}

function buildKeySlotUsage() {
  const configuredKeyCount = Math.max(
    safeStageKeyCount("generation"),
    safeStageKeyCount("shared"),
    1
  );
  return FIXED_KEY_SLOT_SEQUENCE.slice(0, configuredKeyCount).map((slotLabel, index) => ({
    slotLabel,
    configured: index < configuredKeyCount,
    stage: [
      "dimensions",
      "planning",
      "retrieval_db_source",
      "retrieval_dataset",
      "block_synth_candidate_a",
      "block_synth_candidate_b",
      "block_synth_candidate_c",
      "topology_weaver",
      "validation_repair",
    ][index],
  }));
}

function isComplexAssemblyPrompt(prompt = "") {
  return /\b(swerve|module|gearbox|cab|drivetrain|bearing block|fork|motor mount|mounting plate|pulley|belt|chain|wheel fork|cots|assembly|subassembly)\b/i.test(prompt);
}

function traceableRow(row = {}, kind = "knowledge") {
  return {
    kind,
    title: row.title || row.id || "untitled",
    summary: normalizeText(row.summary || row.text || "").slice(0, 240),
    keywords: Array.isArray(row.keywords) ? row.keywords.slice(0, 10) : [],
    source_table: row.source_table || row.sourceTable || kind,
    source_url: row.source_url || row.sourceUrl || null,
    source_type: row.source_type || row.sourceType || null,
    component_tags: row.component_tags || row.componentTags || [],
    operation_tags: row.operation_tags || row.operationTags || [],
    sample_ids: row.sample_ids || row.sampleIds || [],
    score: Number(row._score ?? row.score ?? 0),
  };
}

function scoreTraceableRow(row, keywords = [], stepKeywords = []) {
  const haystack = normalizeText([
    row.title,
    row.summary,
    ...(row.keywords || []),
    ...(row.component_tags || row.componentTags || []),
    ...(row.operation_tags || row.operationTags || []),
    ...(row.tags || []),
  ].join(" ")).toLowerCase();
  const combinedKeywords = uniqueStrings([...(keywords || []), ...(stepKeywords || [])]).map(keyword => keyword.toLowerCase());
  return combinedKeywords.reduce((score, keyword) => score + (haystack.includes(keyword) ? 1 : 0), 0);
}

function selectTraceableRows(rows = [], keywords = [], stepKeywords = [], limit = 6, kind = "knowledge") {
  return rows
    .map(row => ({ ...traceableRow(row, kind), score: scoreTraceableRow(row, keywords, stepKeywords) }))
    .filter(row => row.score > 0)
    .sort((left, right) => right.score - left.score || left.title.localeCompare(right.title))
    .slice(0, limit);
}

function selectOperationRows(rows = [], requestedOperations = [], limit = 8) {
  const ops = uniqueStrings((requestedOperations || []).map(operation => normalizeText(operation).toLowerCase()));
  if (!ops.length) return [];
  return rows
    .map(row => {
      const opTags = uniqueStrings([...(row.operation_tags || []), ...(row.operationTags || [])]).map(tag => normalizeText(tag).toLowerCase());
      const summaryText = normalizeText(`${row.title || ""} ${row.summary || ""} ${(row.keywords || []).join(" ")}`).toLowerCase();
      const score = ops.reduce((value, op) => value + (opTags.includes(op) || summaryText.includes(op) ? 1 : 0), 0);
      return { ...traceableRow(row, row.kind || "operation"), score };
    })
    .filter(row => row.score > 0)
    .sort((left, right) => right.score - left.score || left.title.localeCompare(right.title))
    .slice(0, limit);
}

function summarizeTraceableRows(rows = []) {
  if (!rows.length) return "none";
  return rows
    .map(row => `${row.title} [${row.source_table}]${row.source_url ? ` <${row.source_url}>` : ""}`)
    .join("; ");
}

function compactPromptRows(rows = [], limit = 5) {
  return rows.slice(0, limit).map(row => ({
    title: row.title,
    source_table: row.source_table,
    source_type: row.source_type || null,
    summary: normalizeText(row.summary || "").slice(0, 140),
    keywords: Array.isArray(row.keywords) ? row.keywords.slice(0, 5) : [],
    component_tags: Array.isArray(row.component_tags) ? row.component_tags.slice(0, 4) : [],
    operation_tags: Array.isArray(row.operation_tags) ? row.operation_tags.slice(0, 4) : [],
    sample_ids: Array.isArray(row.sample_ids) ? row.sample_ids.slice(0, 3) : [],
  }));
}

function compactStepMatches(stepMatches = []) {
  return stepMatches.map(step => ({
    stepId: step.stepId,
    dbRows: (step.dbRows || []).slice(0, 3).map(row => row.title),
    datasetRows: (step.datasetRows || []).slice(0, 2).map(row => row.title),
    sourceRows: (step.sourceRows || []).slice(0, 3).map(row => row.title),
  }));
}

function compactBlockCandidateForPrompt(candidate) {
  return {
    candidateId: candidate?.candidateId || null,
    coverage: candidate?.coverage || null,
    missingRequirements: candidate?.missingRequirements || [],
    operationPlan: candidate?.operationPlan
      ? {
          family: candidate.operationPlan.family,
          featureName: candidate.operationPlan.featureName,
          featureLabel: candidate.operationPlan.featureLabel,
          plannedComponents: candidate.operationPlan.plannedComponents || [],
          operationKinds: candidate.operationPlan.operationKinds || [],
          coveredSteps: candidate.operationPlan.coveredSteps || [],
          finishingRequests: candidate.operationPlan.finishingRequests || [],
          warnings: candidate.operationPlan.warnings || [],
          omissions: candidate.operationPlan.omissions || [],
          compilerOptions: candidate.operationPlan.compilerOptions || {},
        }
      : null,
    blocks: Array.isArray(candidate?.blocks)
      ? candidate.blocks.map(block => ({
          stepId: block.stepId,
          name: block.name,
          operation: block.operation,
          dependsOn: block.dependsOn || [],
          bodyPolicy: block.bodyPolicy,
          parametersUsed: block.parametersUsed || [],
          createdQueries: block.createdQueries || [],
          consumedQueries: block.consumedQueries || [],
          validationChecks: block.validationChecks || [],
          fsBlock: String(block.fsBlock || "").slice(0, 1400),
        }))
      : [],
  };
}

function selectedOperationPlanSummary(operationPlan = null) {
  if (!operationPlan) return null;
  return {
    family: operationPlan.family,
    featureName: operationPlan.featureName,
    featureLabel: operationPlan.featureLabel,
    plannedComponents: operationPlan.plannedComponents || [],
    operationKinds: operationPlan.operationKinds || [],
    coveredSteps: operationPlan.coveredSteps || [],
    finishingRequests: operationPlan.finishingRequests || [],
  };
}


function buildCandidateStrategy(candidateId, dims) {
  const strategies = {
    c1: "Prioritize compile-safe, conservative geometry with the simplest valid operation chain.",
    c2: "Lean on retrieved dataset patterns and local FeatureScript references for a closer structural match.",
    c3: "Favor higher-fidelity geometry while staying within FeatureScript 2931 constraints and validator rules.",
  };
  return strategies[candidateId] || `Generate an independent ${dims.shape.toLowerCase()} candidate with diverse modeling choices and full parameter exposure.`;
}


function stripCodeFences(text = "") {
  return String(text || "").replace(/```(?:json|javascript|featurescript)?/gi, "").replace(/```/g, "").trim();
}

function tryParseJson(text, fallback = null) {
  try {
    return JSON.parse(stripJson(stripCodeFences(text)));
  } catch {
    return fallback;
  }
}

function hasBalancedTokens(code = "") {
  const pairs = { "{": "}", "(": ")", "[": "]" };
  const stack = [];
  for (const char of String(code || "")) {
    if (pairs[char]) stack.push(pairs[char]);
    else if (Object.values(pairs).includes(char)) {
      const expected = stack.pop();
      if (char !== expected) return false;
    }
  }
  return stack.length === 0;
}

function hasCompileSanity(code = "") {
  const text = String(code || "");
  return hasBalancedTokens(text)
    && /FeatureScript 2931;/.test(text)
    && /defineFeature\s*\(/.test(text)
    && /export const\s+[A-Za-z_]\w*\s*=/.test(text);
}

function stripStringsAndLineComments(text = "") {
  return String(text || "")
    .replace(/"(?:[^"\\]|\\.)*"/g, '""')
    .replace(/\/\/[^\n]*/g, "");
}

// ── Truncation recovery ──────────────────────────────────────────────────────
// Free-tier completions get shrunk to fit TPM limits, so the model sometimes
// stops mid-file ("half generation"). Instead of discarding those candidates,
// recover them: pull the code string out of the unterminated JSON, drop the
// incomplete trailing statement(s), and close every open brace/paren so the
// file parses. The strict validator still decides whether the result is usable.

function extractCodeFieldFromPartialJson(raw = "") {
  const source = String(raw || "");
  const keyMatch = source.match(/"code"\s*:\s*"/);
  if (!keyMatch) return "";
  let out = "";
  let index = keyMatch.index + keyMatch[0].length;
  while (index < source.length) {
    const ch = source[index];
    if (ch === "\\") {
      const next = source[index + 1];
      if (next === "n") out += "\n";
      else if (next === "t") out += "\t";
      else if (next === "r") out += "";
      else if (next === '"') out += '"';
      else if (next === "\\") out += "\\";
      else if (next === "u") {
        const hex = source.slice(index + 2, index + 6);
        if (/^[0-9a-fA-F]{4}$/.test(hex)) {
          out += String.fromCharCode(parseInt(hex, 16));
          index += 4;
        }
      } else if (next !== undefined) {
        out += next;
      }
      index += 2;
      continue;
    }
    if (ch === '"') break; // string closed properly — not truncated after all
    out += ch;
    index += 1;
  }
  return out.trim();
}

function autoCloseTruncatedFeatureScript(code = "") {
  let text = String(code || "").replace(/\r/g, "").trim();
  if (!/FeatureScript\s+\d+\s*;/.test(text) || !/defineFeature\s*\(/.test(text)) return "";
  if (hasClosedDefineFeature(text) && hasBalancedTokens(stripStringsAndLineComments(text))) return text;

  // Drop trailing lines until the file ends on a complete statement or block
  // boundary, so a half-written operation call is removed instead of closed
  // into a nonsense empty call.
  const lines = text.split("\n");
  let dropped = 0;
  while (lines.length > 5 && dropped < 40) {
    const last = lines[lines.length - 1].trim();
    if (last !== "" && /[;}]$/.test(last)) break;
    lines.pop();
    dropped += 1;
  }
  text = lines.join("\n");

  // Close whatever is still open, innermost first.
  const stack = [];
  for (const ch of stripStringsAndLineComments(text)) {
    if (ch === "{" || ch === "(" || ch === "[") stack.push(ch);
    else if (ch === "}" && stack[stack.length - 1] === "{") stack.pop();
    else if (ch === ")" && stack[stack.length - 1] === "(") stack.pop();
    else if (ch === "]" && stack[stack.length - 1] === "[") stack.pop();
  }
  const closers = { "{": "}", "(": ")", "[": "]" };
  let suffix = "";
  while (stack.length) suffix += closers[stack.pop()];

  let completed = suffix ? `${text}\n${suffix}` : text;
  if (!/;\s*$/.test(completed)) completed += ";";
  return hasClosedDefineFeature(completed) ? completed : "";
}

function hasPreconditionExposure(code = "") {
  return /precondition/.test(code) && /(isLength|isInteger|\sboolean;|\sis Query;)/.test(code);
}

function hasSkSolveBeforeDownstreamOps(code = "") {
  const downstreamMatch = String(code || "").match(/\b(opExtrude|opRevolve|opLoft|opSweep)\b/);
  if (!downstreamMatch) return true;
  const downstreamIndex = downstreamMatch.index ?? -1;
  const skSolveIndex = String(code || "").search(/\bskSolve\s*\(/);
  return skSolveIndex >= 0 && skSolveIndex < downstreamIndex;
}
// delete this later
function humanizeSanitizationRule(rule = "") {
  const labels = {
    remove_typed_lambda_annotations: "removed typed lambda annotations for FeatureScript compatibility",
    replace_length_index: "replaced forbidden array length indexing with a deterministic fixed index",
    normalize_opCylinder_to_fCylinder: "renamed unsupported opCylinder calls to fCylinder",
    insert_skSolve_after_sketch: "inserted skSolve before downstream modeling operations",
    sanitize_qSketchRegion_variable: "normalized qSketchRegion usage to an explicit sketch id",
    repair_pass: "applied an automated repair pass to satisfy validator checks",
  };
  return labels[rule] || `applied automated rule ${rule}`;
}



function normalizeDims(dims) {
  const normalized = {
    featureName: String(dims.featureName || "aiShape").replace(/[^a-zA-Z0-9_]/g, "") || "aiShape",
    featureLabel: String(dims.featureLabel || "AI Shape"),
    shape: String(dims.shape || "CUSTOM"),
    confidence: String(dims.confidence || "MEDIUM").toUpperCase(),
    widthInches: clampNumber(dims.widthInches, 2, 0.01, 240),
    heightInches: clampNumber(dims.heightInches, 2, 0.01, 240),
    depthInches: clampNumber(dims.depthInches, 0.25, 0.01, 240),
    radiusInches: clampNumber(dims.radiusInches, 1, 0.01, 120),
    holeRadiusInches: clampNumber(dims.holeRadiusInches, 0, 0, 120),
    filletRadiusInches: clampNumber(dims.filletRadiusInches, 0, 0, 24),
    pressureAngleDegrees: clampNumber(dims.pressureAngleDegrees, 20, 10, 30),
    sides: Math.max(3, Math.min(16, Math.round(Number(dims.sides) || 6))),
    wallThicknessInches: clampNumber(dims.wallThicknessInches, 0.25, 0.01, 24),
    shaftLengthInches: clampNumber(dims.shaftLengthInches, 4, 0.05, 240),
    holeSpacingInches: clampNumber(dims.holeSpacingInches, 1.5, 0.01, 120),
    numHoles: Math.max(1, Math.min(24, Math.round(Number(dims.numHoles) || 4))),
    numTeeth: Math.max(6, Math.min(200, Math.round(Number(dims.numTeeth) || 20))),
    holeDepthInches: clampNumber(dims.holeDepthInches, 0.5, 0.01, 120),
    topHoleMode: String(dims.topHoleMode || "through"),
    parseFailed: Boolean(dims.parseFailed),
  };

  if (!normalized.featureLabel.trim()) normalized.featureLabel = "AI Shape";
  if (normalized.holeRadiusInches > 0 && ["WASHER", "BUSHING", "CYLINDER"].includes(normalized.shape)) {
    const defaultRatio = normalized.shape === "CYLINDER" ? 0.45 : 0.6;
    if (normalized.holeRadiusInches >= normalized.radiusInches) {
      normalized.holeRadiusInches = Math.max(0.01, normalized.radiusInches * defaultRatio);
    }
  }
  return normalized;
}

function applyPromptHeuristics(prompt, dims) {
  const normalized = { ...dims };
  const inferredShape = inferShapeFromPrompt(prompt);
  const shouldOverrideShape = !normalized.shape || normalized.shape === "CUSTOM" || normalized.confidence === "LOW" || normalized.parseFailed;
  if (shouldOverrideShape && inferredShape) {
    normalized.shape = inferredShape;
  }

  if (isComplexAssemblyPrompt(prompt)) {
    normalized.shape = "CUSTOM";
  }

  if (/\bcarrot\b/i.test(prompt)) {
    normalized.shape = "CONE";
    normalized.radiusInches = Math.max(normalized.radiusInches, 0.75);
    normalized.heightInches = Math.max(normalized.heightInches, 4);
    normalized.depthInches = Math.max(normalized.depthInches, normalized.heightInches);
    normalized.holeRadiusInches = Math.min(normalized.holeRadiusInches, 0.08);
  }

  if (/\b(gear|spur|pinion|sprocket|cog)\b/i.test(prompt) && !/\bgearbox\b/i.test(prompt)) {
    normalized.shape = "GEAR_SPUR";
    normalized.radiusInches = Math.max(normalized.radiusInches, 1);
    normalized.depthInches = Math.max(normalized.depthInches, 0.4);
    normalized.holeRadiusInches = normalized.holeRadiusInches > 0 ? normalized.holeRadiusInches : Math.max(0.08, normalized.radiusInches * 0.12);
  }

  if (/\b(linkage|linkage arm|connecting rod|coupler|tie rod|rod end)\b/i.test(prompt)) {
    normalized.shape = "LINKAGE";
    normalized.widthInches = Math.max(normalized.widthInches, 0.75);
    normalized.depthInches = Math.max(normalized.depthInches, 0.25);
    normalized.shaftLengthInches = Math.max(normalized.shaftLengthInches, normalized.widthInches * 4, 4);
    normalized.holeRadiusInches = normalized.holeRadiusInches > 0 ? normalized.holeRadiusInches : Math.max(0.12, normalized.widthInches * 0.18);
  }

  if (/\b(robot|robotic|mech|mecha|android|humanoid)\b/i.test(prompt)) {
    normalized.shape = "ROBOT_MECH";
    normalized.widthInches = Math.max(normalized.widthInches, 8);
    normalized.heightInches = Math.max(normalized.heightInches, 8);
    normalized.depthInches = Math.max(normalized.depthInches, 3);
  }

  if (/\bwheel\b/i.test(prompt)) {
    normalized.shape = "CYLINDER";
    normalized.radiusInches = Math.max(normalized.radiusInches, 1.25);
    normalized.depthInches = Math.max(normalized.depthInches, 0.6);
    normalized.holeRadiusInches = normalized.holeRadiusInches > 0 ? normalized.holeRadiusInches : Math.max(0.12, normalized.radiusInches * 0.18);
  }

  if (/\bmagnet\b/i.test(prompt)) {
    if (/\b(bar magnet)\b/i.test(prompt)) {
      normalized.shape = "BOX";
      normalized.widthInches = Math.max(normalized.widthInches, 2);
      normalized.heightInches = Math.max(normalized.heightInches, 0.75);
      normalized.depthInches = Math.max(normalized.depthInches, 0.5);
    } else if (/\b(ring magnet|ring)\b/i.test(prompt)) {
      normalized.shape = "WASHER";
      normalized.radiusInches = Math.max(normalized.radiusInches, 1);
      normalized.holeRadiusInches = normalized.holeRadiusInches > 0 ? normalized.holeRadiusInches : Math.max(0.2, normalized.radiusInches * 0.45);
      normalized.depthInches = Math.max(normalized.depthInches, 0.25);
    } else {
      normalized.shape = "CYLINDER";
      normalized.radiusInches = Math.max(normalized.radiusInches, 0.5);
      normalized.depthInches = Math.max(normalized.depthInches, 0.25);
    }
  }

  if (promptRequestsBlindTopHole(prompt)) {
    normalized.shape = "CYLINDER";
    normalized.topHoleMode = "blind_top";
    normalized.radiusInches = Math.max(normalized.radiusInches, 0.75);
    normalized.depthInches = Math.max(normalized.depthInches, 0.5);
    normalized.holeRadiusInches = normalized.holeRadiusInches > 0 ? normalized.holeRadiusInches : Math.max(0.1, normalized.radiusInches * 0.3);
    normalized.holeDepthInches = Math.min(normalized.depthInches * 0.7, Math.max(0.15, normalized.holeDepthInches || normalized.depthInches * 0.6));
  } else if (promptRequestsAxialHole(prompt)) {
    normalized.holeRadiusInches = normalized.holeRadiusInches > 0 ? normalized.holeRadiusInches : Math.max(0.1, normalized.radiusInches * 0.3);
  }

  return normalizeDims(normalized);
}

/**
 * Geometric Reasoning — linear algebra + engineering heuristics on extracted dims.
 * The output is added to DATABASE CONTEXT so the model understands spatial
 * properties without having to guess from raw numbers alone.
 */

// This should be used as a example for the AI instead of a template, we need to change from AI indefinitying the shape to actually generating the script
function performGeometricReasoning(dims) {
  const hints = [];
  const w = dims.widthInches  || 2;
  const h = dims.heightInches || 2;
  const d = dims.depthInches  || 0.25;
  const r = dims.radiusInches || 0;
  const maxDim = Math.max(w, h, d);
  const minDim = Math.min(w, h, d);

  // ── 1. Bounding-box diagonal (3D Euclidean magnitude) ──────────────────────
  const diag = Math.sqrt(w * w + h * h + d * d);
  hints.push(`bbox_diag=${diag.toFixed(3)}in`);

  // Check for potential Aspect Ratio extremes (Slenderness)
  if (maxDim > 0 && minDim > 0 && (maxDim / minDim) > 20) {
    hints.push("GEOM_WARNING: Extreme aspect ratio detected. Consider reinforcing with ribs or increasing wall thickness.");
  }

  // ── 2. Dominant axis + aspect classification ──────────────────────────────
  const slenderness = maxDim / Math.max(minDim, 0.001);
  const profile =
    slenderness > 8  ? "highly_slender_rod" :
    slenderness > 4  ? "slender_extrusion" :
    slenderness > 2  ? "moderate_extrusion" :
    d < 0.5 && slenderness > 1.5 ? "thin_plate" :
                       "equi_block";
  hints.push(`profile=${profile} slenderness=${slenderness.toFixed(2)}`);

  // ── 3. Volume and surface-area estimates for wall-thickness guidance ───────
  let volume = w * h * d;
  let surfaceArea = 2 * (w * h + w * d + h * d);

  if (["CYLINDER", "BUSHING", "WASHER", "HITCH_PEG"].includes(dims.shape) && r > 0) {
    volume = Math.PI * r * r * d;
    surfaceArea = 2 * Math.PI * r * (r + d);
  }
  const compactness = volume / Math.max(surfaceArea, 0.001); // lower = thinner walls
  hints.push(`vol=${volume.toFixed(3)}in³ sa=${surfaceArea.toFixed(3)}in² compact=${compactness.toFixed(3)}`);

  // ── 4. Topological genus (hole count → number of through-loops) ───────────
  const genus = dims.numHoles > 0 ? dims.numHoles : (dims.holeRadiusInches > 0 ? 1 : 0);
  if (genus > 0) hints.push(`genus=${genus}_through_holes`);

  // ── 5. Wall-thickness safety ratio ────────────────────────────────────────
  const wt = dims.wallThicknessInches || 0;
  if (wt > 0) {
    const minSpan = Math.min(w, h);
    const wtRatio = wt / Math.max(minSpan, 0.001);
    const wtClass =
      wtRatio < 0.05  ? "dangerously_thin" :
      wtRatio < 0.10  ? "thin_walled_check_3d_print_feasibility" :
      wtRatio < 0.25  ? "standard_shell" :
                        "solid_section";
    hints.push(`wall_ratio=${wtRatio.toFixed(3)} class=${wtClass}`);
    
    // Add manufacturing guardrails
    if (wt < 0.04) { // Roughly 1mm
        hints.push("MFG_CONSTRAINT: Wall thickness is below 1mm; recommend increasing for structural integrity.");
    }
  }

  // ── 6. Gear-specific derived geometry ─────────────────────────────────────
  if (dims.shape === "GEAR_SPUR" && dims.numTeeth > 0 && r > 0) {
    const m = (2 * r) / dims.numTeeth;            // module in inches
    const pa = (dims.pressureAngleDegrees || 20) * Math.PI / 180;
    const ra = r + m;
    const rd = Math.max(r - 1.35 * m, r * 0.5);
    const rb = r * Math.cos(pa);
    const faceWidth = dims.depthInches || 0.5;
    const contactRatio = Math.sqrt(ra * ra - rb * rb) / (r * Math.sin(pa));
    hints.push(`gear: module=${(m * 25.4).toFixed(2)}mm tipR=${ra.toFixed(3)}in rootR=${rd.toFixed(3)}in baseR=${rb.toFixed(3)}in contact_ratio~${contactRatio.toFixed(2)} faceW=${faceWidth}in`);
  }

  // ── 7. Structural guidance tag ────────────────────────────────────────────
  const structural =
    profile === "thin_plate"     ? "use_plate_or_sheet_profile" :
    profile.includes("slender")  ? "axial_load_dominant_consider_fCylinder_or_opExtrude" :
    genus > 0                    ? "sketch_holes_before_extrude_not_opBoolean_subtract" :
    wt > 0 && wt < 0.1           ? "keep_wall_thickness_editable_parameter" :
                                   "standard_solid_body";
  hints.push(`structural_hint=${structural}`);

  return hints.join(" | ");
}


// All known shapes that have a shape-specific validated template.
// The strict generic template is always available; these are extra operation baselines.
const TEMPLATE_SHAPES = new Set(["GEAR_SPUR"]);

function canUseTemplateFallback(dims) {
  // Template fallback is a last resort only — never the primary generation path.
  return TEMPLATE_SHAPES.has(dims.shape);
}

/**
 * Build a reference example from the validated template for a given shape.
 * This is injected into the AI's context as a structural example, NOT returned as output.
 * The AI reads it to understand the expected FeatureScript structure and parameter conventions,
 * then generates its own fresh code that implements the user's specific request.
 */
function buildTemplateExampleForDims(dims) {
  if (!TEMPLATE_SHAPES.has(dims.shape)) return null;
  try {
    return buildFeatureScript(dims);
  } catch {
    return null;
  }
}

function buildValidatedTemplateDirective(prompt = "", dims = {}) {
  if (!USE_VALIDATED_TEMPLATES) {
    return [
      "VALIDATED_TEMPLATE_ENFORCEMENT: disabled by USE_VALIDATED_TEMPLATES=false.",
      "Even with template enforcement disabled, the system FeatureScript skeleton remains mandatory.",
    ].join("\n");
  }

  const lines = [
    "VALIDATED_TEMPLATE_ENFORCEMENT: enabled and mandatory.",
    "Use the validated structural template from the system contract as the rigid baseline for this generation.",
    "The final code must preserve the same outer file shape: FeatureScript version, geometry import, annotation block, exactly one export const defineFeature, precondition block, and feature body block.",
    "Only change feature names, parameter names, bounds, and the internal feature-body operations needed to satisfy the user request.",
    "Do not output a shortened snippet, alternate syntax, diagnostics, markdown, ellipses, or placeholder comments.",
  ];

  const shapeTemplate = buildTemplateExampleForDims(dims);
  if (shapeTemplate) {
    lines.push(
      `SHAPE_SPECIFIC_VALIDATED_TEMPLATE_FOR_${dims.shape}:`,
      compactFeaturePattern(shapeTemplate, 5200),
      "Use this shape-specific template only as a verified operation baseline. Adapt parameters and geometry to the user prompt without breaking the standard outer skeleton."
    );
  }

  if (prompt) {
    lines.push(`USER_REQUEST_TO_IMPLEMENT_INSIDE_TEMPLATE: ${normalizeText(prompt).slice(0, 600)}`);
  }

  return lines.join("\n");
}

function findMatchingBrace(text, openIndex) {
  if (openIndex < 0 || text[openIndex] !== "{") return -1;
  let depth = 0;
  for (let index = openIndex; index < text.length; index += 1) {
    const ch = text[index];
    if (ch === "{") depth += 1;
    if (ch === "}") {
      depth -= 1;
      if (depth === 0) return index;
    }
  }
  return -1;
}

function findDefineFeatureEndIndex(text) {
  const defineFeatureIndex = String(text || "").indexOf("defineFeature(");
  if (defineFeatureIndex === -1) return -1;

  let parenDepth = 0;
  let seenOpen = false;
  for (let index = defineFeatureIndex; index < text.length; index += 1) {
    const ch = text[index];
    // Parentheses inside comments ("// 1) Stand") and strings do not count.
    if (ch === "/" && text[index + 1] === "/") {
      const lineEnd = text.indexOf("\n", index);
      if (lineEnd === -1) return -1;
      index = lineEnd;
      continue;
    }
    if (ch === "/" && text[index + 1] === "*") {
      const blockEnd = text.indexOf("*/", index + 2);
      if (blockEnd === -1) return -1;
      index = blockEnd + 1;
      continue;
    }
    if (ch === '"') {
      let end = index + 1;
      while (end < text.length && text[end] !== '"') end += text[end] === "\\" ? 2 : 1;
      index = end;
      continue;
    }
    if (ch === "(") {
      parenDepth += 1;
      seenOpen = true;
    } else if (ch === ")") {
      parenDepth -= 1;
      if (seenOpen && parenDepth === 0) {
        let endIndex = index + 1;
        while (endIndex < text.length && /\s/.test(text[endIndex])) endIndex += 1;
        return text[endIndex] === ";" ? endIndex : -1;
      }
    }
  }
  return -1;
}

function hasClosedDefineFeature(text) {
  return findDefineFeatureEndIndex(String(text || "")) !== -1;
}

function looksLikeTopLevelFeatureScriptConstruct(text) {
  return /^(?:\/\/|\/\*|annotation\b|export\s+(?:const|function|enum|predicate|type)\b|function\b|enum\b|type\b|predicate\b|operator\b|const\b|var\b|import\s*\()/i.test(String(text || "").trim());
}

function lineNumberAt(text, index) {
  if (index <= 0) return 1;
  return String(text || "").slice(0, index).split(/\r?\n/).length;
}

function getFeatureBlockRanges(text) {
  const source = String(text || "");
  const featureStart = source.search(/\bdefineFeature\s*\(/);
  const preconditionIndex = featureStart === -1 ? -1 : source.indexOf("precondition", featureStart);
  const preconditionOpen = preconditionIndex === -1 ? -1 : source.indexOf("{", preconditionIndex);
  const preconditionClose = preconditionOpen === -1 ? -1 : findMatchingBrace(source, preconditionOpen);
  const bodyOpen = preconditionClose === -1 ? -1 : source.indexOf("{", preconditionClose + 1);
  const bodyClose = bodyOpen === -1 ? -1 : findMatchingBrace(source, bodyOpen);
  return {
    featureStart,
    preconditionIndex,
    preconditionOpen,
    preconditionClose,
    bodyOpen,
    bodyClose,
    preconditionText: preconditionOpen !== -1 && preconditionClose !== -1 ? source.slice(preconditionOpen + 1, preconditionClose) : "",
    bodyText: bodyOpen !== -1 && bodyClose !== -1 ? source.slice(bodyOpen + 1, bodyClose) : "",
  };
}

// Clean and trim the featureScript to prevent errors
//
// FeatureScript spec (toplevel.md): named typed functions like
//   function foo(x is number) returns vector { ... }
// are ONLY legal at module top-level. Inside a feature body (which is a lambda
// passed to defineFeature) only const lambda assignments are allowed:
//   const foo = function(x is number) { ... };
// This function detects rogue named functions inside the feature body and
// converts them to const lambda form so Onshape can parse the file.
function _coreFeatureScriptSanitize(code) {
  let cleaned = String(code || "")
    .replace(/^```[\w-]*\s*/gm, "")
    .replace(/```$/gm, "")
    .replace(/\r/g, "")
    .trim();

  const fsStart = cleaned.indexOf("FeatureScript");
  if (fsStart > 0) {
    cleaned = cleaned.slice(fsStart);
  }

  // ── Basic token repairs ───────────────────────────────────────────────────
  // A feature body cannot return a value, so value-returning returns are removed there, but
  // never inside top-level helper functions (kitLen, autoAngle, the model's own helpers):
  // stripping those broke the helpers whenever code went through the sanitizer a second time.
  {
    const helperRanges = [];
    for (const match of cleaned.matchAll(/^function\s+\w+\s*\([^)]*\)[^{;]*\{/gm)) {
      let depth = 0;
      let end = match.index + match[0].length - 1;
      for (; end < cleaned.length; end += 1) {
        if (cleaned[end] === "{") depth += 1;
        else if (cleaned[end] === "}" && (depth -= 1) === 0) break;
      }
      helperRanges.push([match.index, end]);
    }
    cleaned = cleaned.replace(/^\s*return\s+[^;{][^;]*;\s*$/gm, (line, offset) =>
      (helperRanges.some(([from, to]) => offset >= from && offset <= to) ? line : ""));
  }
  cleaned = cleaned
  // Remove invalid angle keys that models incorrectly add to cylinder/revolve calls.
    .replace(/^\s*"startAngle"\s*:\s*[^,\n]+,?\s*$/gm, "")
    .replace(/^\s*"endAngle"\s*:\s*[^,\n]+,?\s*$/gm, "")
    // operationType may be valid on extrude/revolve-style body creators — do NOT strip it
    .replace(/\bskSpline\s*\(/g, "skFitSpline(")
    .replace(/\bskPolygon\s*\(/g, "skRegularPolygon(")
    .replace(/\bdefinition\.(\w+)\s+is\s+Length\s*;/g, 'isLength(definition.$1, { (inch) : [0.01, 1.0, 100.0] } as LengthBoundSpec);')
    // Add the LengthBoundSpec cast only to a single-line bounds map that lacks it.
    // The map must not contain nested braces or newlines — a multiline wildcard here
    // previously sprawled across the file and stamped "as LengthBoundSpec" onto
    // unrelated evPlane/newSketchOnPlane/sketch calls, breaking compilation.
    .replace(/isLength\((definition\.\w+),\s*(\{[^{}\n]*\})\s*\);/g, 'isLength($1, $2 as LengthBoundSpec);')
    // Quantity defaults belong in the bound spec for numeric quantity parameters.
    .replace(/(annotation\s*\{\s*"Name"\s*:\s*"[^"]+"\s*),\s*"Default"\s*:\s*"[-0-9.]+"\s*\}(\s*\n\s*isInteger\()/g, '$1 }$2')
    .replace(/isInteger\((definition\.\w+),\s*\{\s*\(unitless\)\s*:\s*\[([^\]]+)\]\s*\}\s*\);/g, 'isInteger($1, { (unitless) : [$2] } as IntegerBoundSpec);')
    // Remove "* inch" multiplied onto a parameter already declared with isLength —
    // those params already carry Length type; multiplying by inch doubles the units.
    .replace(/\b(definition\.\w+)\s*\*\s*inch\b/g, '$1')
    // Strip type annotations from lambda parameters inside feature bodies.
    // "const f = function(x is number, y is map)" → "const f = function(x, y)"
    // This covers `is number`, `is vector`, `is map`, `is array`, `is boolean`, `is string`
    // but must NOT touch `definition.x is Query` or precondition lines.
    .replace(/(\bfunction\s*\([^)]*?)\s+is\s+(number|vector|map|array|boolean|string)\b([^)]*?\))/g,
      (match, before, _type, after) => `${before}${after}`)
    // Repeat up to 3 times for multiple typed params in one lambda
    .replace(/(\bfunction\s*\([^)]*?)\s+is\s+(number|vector|map|array|boolean|string)\b([^)]*?\))/g,
      (match, before, _type, after) => `${before}${after}`)
    .replace(/(\bfunction\s*\([^)]*?)\s+is\s+(number|vector|map|array|boolean|string)\b([^)]*?\))/g,
      (match, before, _type, after) => `${before}${after}`)
    // Repair legacy integer/number preconditions into FS 2931-safe isInteger bounds.
    .replace(
      /isInteger\((definition\.\w+)\)\s*;\s*\n(\s*)\1\s*>=\s*(\d+)\s*;\s*\n\s*\1\s*<=\s*(\d+)\s*;/g,
      (_, param, indent, min, max) => {
        const defaultValue = Math.round((Number(min) + Number(max)) / 2);
        return `${indent}isInteger(${param}, { (unitless) : [${min}, ${defaultValue}, ${max}] } as IntegerBoundSpec);`;
      }
    )
    .replace(
      /definition\.(\w+)\s+is\s+number\s*;\s*\n(\s*)definition\.\1\s*>=\s*(\d+)\s*;\s*\n\s*definition\.\1\s*<=\s*(\d+)\s*;/g,
      (_, name, indent, min, max) => {
        const defaultValue = Math.round((Number(min) + Number(max)) / 2);
        return `${indent}isInteger(definition.${name}, { (unitless) : [${min}, ${defaultValue}, ${max}] } as IntegerBoundSpec);`;
      }
    )
    .replace(/\bisInteger\((definition\.\w+)\)\s*;/g, 'isInteger($1, { (unitless) : [1, 10, 200] } as IntegerBoundSpec);')
    .replace(/\bfunction\s*\(([^)]*?)\bis\s+vector\b([^)]*)\)/g, (_, before, after) => {
      const normalizedBefore = before.replace(/,\s*$/, "").trim();
      const normalizedAfter = after.replace(/^\s*,\s*/, "").trim();
      return `function(${[normalizedBefore, normalizedAfter].filter(Boolean).join(", ")})`;
    })
    .replace(/\bvar\s+([A-Za-z_]\w*)\s*=\s*function\s*\(/g, 'const $1 = function(')
    // ── Restore 'definition is map' in defineFeature signature ────────────────
    // The lambda type-strip replacements above inadvertently remove 'is map' from
    // 'definition is map' because 'map' is in the stripped-types list.
    // 'definition is map' is MANDATORY in the defineFeature signature and must always be present.
    .replace(
      /\bdefineFeature\s*\(\s*function\s*\(\s*context\s+is\s+Context\s*,\s*id\s+is\s+Id\s*,\s*definition\s*\)/g,
      'defineFeature(function(context is Context, id is Id, definition is map)'
    );

  // ── Structural fix: named typed functions inside feature body → const lambdas ──
  // Matches: function name(args) returns type { ... }
  //   or:    function name(args) { ... }
  // when they appear after the opening brace of the feature body (i.e. after
  // the second { in defineFeature(function(...) precondition { } { <HERE> })).
  // Strategy: find the feature body start, then within that region rewrite
  // any top-level named function declarations to const lambda form.
  const featureBodyStart = cleaned.search(/\bdefineFeature\s*\(/);
  if (featureBodyStart !== -1) {
    const preconditionIndex = cleaned.indexOf("precondition", featureBodyStart);
    const preconditionOpen = preconditionIndex === -1 ? -1 : cleaned.indexOf("{", preconditionIndex);
    const preconditionClose = findMatchingBrace(cleaned, preconditionOpen);
    const bodyOpen = preconditionClose === -1 ? -1 : cleaned.indexOf("{", preconditionClose + 1);

    if (bodyOpen !== -1) {
      // Within the feature body only, convert named function declarations to const lambdas.
      // Module-level helpers after the feature are intentionally preserved.
      const bodyClose = findMatchingBrace(cleaned, bodyOpen);
      if (bodyClose !== -1) {
        // Pattern: function <name>(<args>) returns <type> { or function <name>(<args>) {
        const bodyRegion = cleaned.slice(bodyOpen, bodyClose + 1);
        const fixedBody = bodyRegion.replace(
          /\bfunction\s+([a-zA-Z_]\w*)\s*(\([^)]*\))\s*(?:returns\s+\w+\s*)?\{/g,
          (match, name, args) => `const ${name} = function${args}\n        {`
        );
        // Also fix the closing — named functions end with just `}` but lambdas need `};`
        // We do a targeted fix: replace `}\n` that closes a `const X = function` with `};\n`
        const withSemicolons = fixedBody.replace(
          /(const\s+\w+\s*=\s*function[^{]*\{[\s\S]*?)\n(\s*\})\n/g,
          (match, body, closing) => `${body}\n${closing};\n`
        );
        cleaned = cleaned.slice(0, bodyOpen) + withSemicolons + cleaned.slice(bodyClose + 1);
      }
    }
  }

  // ── Duplicate feature annotation deduplication ────────────────────────────
  const featureAnnotations = [...cleaned.matchAll(/annotation\s*\{\s*"Feature Type Name"\s*:/g)];
  if (featureAnnotations.length > 1) {
    const lastIndex = featureAnnotations[featureAnnotations.length - 1].index;
    cleaned = cleaned.slice(lastIndex);
    if (!cleaned.startsWith("FeatureScript")) {
      cleaned = `FeatureScript 2931;\nimport(path : "onshape/std/geometry.fs", version : "2931.0");\n\n${cleaned}`;
    }
  }

  if (cleaned.startsWith("FeatureScript") && !/import\s*\(\s*path\s*:\s*"onshape\/std\//.test(cleaned)) {
    cleaned = cleaned.replace(
      /^FeatureScript\s+\d+\s*;/,
      'FeatureScript 2931;\nimport(path : "onshape/std/geometry.fs", version : "2931.0");'
    );
  }

  if (!cleaned.startsWith("FeatureScript") && /annotation\s*\{\s*"Feature Type Name"\s*:/.test(cleaned)) {
    cleaned = `FeatureScript 2931;\nimport(path : "onshape/std/geometry.fs", version : "2931.0");\n\n${cleaned}`;
  }

  const defineFeatureEndIndex = findDefineFeatureEndIndex(cleaned);
  if (defineFeatureEndIndex !== -1) {
    const trimAt = defineFeatureEndIndex + 1;
    const trailing = cleaned.slice(trimAt).trim();
    if (trailing && !looksLikeTopLevelFeatureScriptConstruct(trailing)) {
      cleaned = cleaned.slice(0, trimAt).trim();
    }
  }

  return cleaned.trim();
}

/**
 * sanitizeFeatureScript
 * - Applies the core FS sanitization, then deterministic logged transformations.
 * - Returns { code: string, changes: Array<{rule, beforeSnippet, afterSnippet}> }
 *
 * Note: keep transformations conservative and log every change for traceability.
 */
// Apply a text transform only to code, never to // or /* */ comments or "string" literals
// (a comment like "// Neck -------" is not a decrement operator). With dropOther, comments
// and strings are replaced by a space instead of kept.
function mapCodeOutsideCommentsAndStrings(code, transform, dropOther = false) {
  const other = /\/\/[^\n]*|\/\*[\s\S]*?\*\/|"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'/g;
  const text = String(code);
  let out = "";
  let last = 0;
  for (const match of text.matchAll(other)) {
    out += transform(text.slice(last, match.index)) + (dropOther ? " " : match[0]);
    last = match.index + match[0].length;
  }
  return out + transform(text.slice(last));
}

// End index (exclusive) of the expression starting at `start`: stops at a top-level , or }.
function mapValueEnd(text, start) {
  let depth = 0;
  for (let i = start; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === '"') {
      i = text.indexOf('"', i + 1);
      if (i < 0) return text.length;
    } else if ("([{".includes(ch)) depth += 1;
    else if (")]}".includes(ch)) {
      if (depth === 0) return i;
      depth -= 1;
    } else if (ch === "," && depth === 0) return i;
  }
  return text.length;
}

function mergeUnionTargetsIntoTools(code) {
  return code.replace(/\bopBoolean\s*\(\s*context\s*,[^{]*\{([^;]*?)\}\s*\)\s*;/g, (call, body) => {
    if (!/BooleanOperationType\.UNION\b/.test(body) || /"targetsAndToolsNeedGrouping"/.test(body)) return call;
    const targetsKey = body.match(/"targets"\s*:\s*/);
    if (!targetsKey) return call;
    const targetsStart = targetsKey.index + targetsKey[0].length;
    const targetsEnd = mapValueEnd(body, targetsStart);
    const targets = body.slice(targetsStart, targetsEnd).trim();
    // Remove the whole "targets" entry with one neighbouring comma.
    let cutStart = targetsKey.index;
    let cutEnd = targetsEnd;
    if (body[cutEnd] === ",") cutEnd += 1;
    else {
      const comma = body.slice(0, cutStart).search(/,\s*$/);
      if (comma >= 0) cutStart = comma;
    }
    let rest = body.slice(0, cutStart) + body.slice(cutEnd);
    const toolsKey = rest.match(/"tools"\s*:\s*/);
    if (!toolsKey) {
      rest = rest.replace(/^(\s*)/, `$1"tools" : ${targets},\n`);
    } else {
      const toolsStart = toolsKey.index + toolsKey[0].length;
      const toolsEnd = mapValueEnd(rest, toolsStart);
      const tools = rest.slice(toolsStart, toolsEnd).trim();
      const inner = value => (value.match(/^qUnion\s*\(\s*\[([\s\S]*)\]\s*\)$/) || [null, value])[1].trim();
      rest = `${rest.slice(0, toolsStart)}qUnion([${inner(tools)}, ${inner(targets)}])${rest.slice(toolsEnd)}`;
    }
    return call.replace(body, rest);
  });
}

// Index of the ")" that closes the "(" at `open`, skipping strings; -1 when unbalanced.
function matchingParen(text, open) {
  let depth = 0;
  for (let i = open; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === '"') {
      i = text.indexOf('"', i + 1);
      if (i < 0) return -1;
    } else if (ch === "(") depth += 1;
    else if (ch === ")" && --depth === 0) return i;
  }
  return -1;
}

// Splits at top-level commas (not inside (), [] or {}).
function splitTopLevelArgs(text) {
  const parts = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if ("([{".includes(ch)) depth += 1;
    else if (")]}".includes(ch)) depth -= 1;
    else if (ch === "," && depth === 0) {
      parts.push(text.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(text.slice(start));
  return parts;
}

// vector(definition.width, 2) * inch multiplies a length by inch. Divide each length
// parameter by inch first: vector((definition.width / inch), 2) * inch.
function stripLengthUnitsInsideVectors(code, record = () => {}) {
  const lengthParams = new Set([...code.matchAll(/\bisLength\s*\(\s*definition\.(\w+)/g)].map(m => m[1]));
  if (!lengthParams.size) return code;
  const finder = /\bvector\s*\(/g;
  let out = "";
  let last = 0;
  let match;
  while ((match = finder.exec(code))) {
    const open = match.index + match[0].length - 1;
    const close = matchingParen(code, open);
    if (close < 0) continue;
    const unit = code.slice(close + 1).match(/^\s*\*\s*inch\b/);
    if (!unit) continue;
    const args = code.slice(open + 1, close);
    // Already a vector of lengths, or a mix the unit fixer handles: not this rule's case.
    if (splitTopLevelArgs(args).some(part => /\b(inch|millimeter|centimeter|meter|foot)\b/.test(part))) continue;
    const fixedArgs = args.replace(/\bdefinition\.(\w+)\b(?!\s*\/\s*inch)/g, (ref, name) => (lengthParams.has(name) ? `(definition.${name} / inch)` : ref));
    if (fixedArgs === args) continue;
    const before = code.slice(match.index, close + 1);
    const after = `vector(${fixedArgs})`;
    record("convert_length_params_inside_vector", before, after);
    out += code.slice(last, match.index) + after;
    last = close + 1;
    finder.lastIndex = close + 1;
  }
  return last ? out + code.slice(last) : code;
}

// FeatureScript joins arrays only with concatenateArrays([a, b]). Models write list + [item],
// list += [item], or concatenateArrays(a, b), and a TV request lost three attempts to it.
/** [start, end] of each top-level `+` term in expr, or null when brackets do not balance. */
function plusTerms(expr) {
  const terms = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < expr.length; i += 1) {
    const ch = expr[i];
    if (ch === '"') {
      i += 1;
      while (i < expr.length && expr[i] !== '"') i += expr[i] === "\\" ? 2 : 1;
    } else if ("([{".includes(ch)) depth += 1;
    else if (")]}".includes(ch)) depth -= 1;
    else if (ch === "+" && depth === 0) {
      terms.push(expr.slice(start, i));
      start = i + 1;
    }
  }
  if (depth !== 0) return null;
  terms.push(expr.slice(start));
  return terms;
}

/**
 * qUnion(cutIds + [qCreatedBy(id + "pilot", EntityType.BODY)] + m3Ids): "+" does not join
 * arrays ("use concatenateArrays([a, b]) to join arrays"). A sum whose terms are all array
 * literals or plain names, at least one of them a literal, becomes concatenateArrays([...]).
 */
function joinArraySums(code) {
  let text = code;
  const isArrayLiteral = term => term.startsWith("[") && matchingBracket(term, 0) === term.length - 1;
  const rewrite = expr => {
    const terms = plusTerms(expr);
    if (!terms || terms.length < 2) return null;
    const trimmed = terms.map(term => term.trim());
    if (!trimmed.some(isArrayLiteral) || !trimmed.every(term => isArrayLiteral(term) || /^[A-Za-z_][\w.]*$/.test(term))) return null;
    return `concatenateArrays([${trimmed.join(", ")}])`;
  };
  // Call arguments: name(a + [b], ...).
  for (let guard = 0; guard < 40; guard += 1) {
    let changed = false;
    const head = /\b[A-Za-z_]\w*\s*\(/g;
    let match;
    while ((match = head.exec(text))) {
      const open = match.index + match[0].length - 1;
      const close = matchingParen(text, open);
      if (close < 0) continue;
      const args = splitTopLevelArgs(text.slice(open + 1, close));
      const fixed = args.map(arg => {
        const lead = arg.match(/^\s*/)[0];
        const trail = arg.match(/\s*$/)[0];
        const joined = rewrite(arg.trim());
        return joined ? lead + joined + trail : arg;
      });
      if (fixed.some((arg, k) => arg !== args[k])) {
        text = text.slice(0, open + 1) + fixed.join(",") + text.slice(close);
        changed = true;
        break;
      }
    }
    if (!changed) break;
  }
  // Assignments: var all = a + [b];
  return text.replace(/(\b(?:var\s+)?[A-Za-z_]\w*\s*=(?!=)\s*)([^;{}]+?)(\s*;)/g, (whole, lead, expr, end) => {
    if (!/\[/.test(expr)) return whole;
    const joined = rewrite(expr.trim());
    return joined ? `${lead}${joined}${end}` : whole;
  });
}

/** Index of the "]" that closes the "[" at `open`, or -1. Skips strings. */
function matchingBracket(text, open) {
  let depth = 0;
  for (let i = open; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === '"') {
      i += 1;
      while (i < text.length && text[i] !== '"') i += text[i] === "\\" ? 2 : 1;
    } else if ("([{".includes(ch)) depth += 1;
    else if (")]}".includes(ch)) {
      depth -= 1;
      if (depth === 0) return ch === "]" ? i : -1;
    }
  }
  return -1;
}

export function fixArrayJoins(code) {
  let text = String(code || "");
  const join = /\b([A-Za-z_]\w*)\s*(?:=\s*\1\s*\+|\+=)\s*\[/g;
  let match;
  while ((match = join.exec(text))) {
    const open = match.index + match[0].length - 1;
    let depth = 0;
    let close = -1;
    for (let i = open; i < text.length; i += 1) {
      if (text[i] === '"') { i = text.indexOf('"', i + 1); if (i < 0) break; continue; }
      if (text[i] === "[") depth += 1;
      else if (text[i] === "]" && --depth === 0) { close = i; break; }
    }
    if (close < 0 || !/^\s*;/.test(text.slice(close + 1))) continue;
    text = `${text.slice(0, match.index)}${match[1]} = concatenateArrays([${match[1]}, ${text.slice(open, close + 1)}])${text.slice(close + 1)}`;
  }
  text = joinArraySums(text);
  const call = /\bconcatenateArrays\s*\(/g;
  while ((match = call.exec(text))) {
    const open = match.index + match[0].length - 1;
    const close = matchingParen(text, open);
    if (close < 0) break;
    const args = text.slice(open + 1, close);
    if (splitTopLevelArgs(args).length > 1) text = `${text.slice(0, open + 1)}[${args.trim()}]${text.slice(close)}`;
  }
  return text;
}

// FeatureScript has no ++ or -- operators: i++ / ++i / i-- / --i become i += 1 / i -= 1.
function fixIncrementOperators(code) {
  return mapCodeOutsideCommentsAndStrings(code, part => part
    .replace(/\b([A-Za-z_][\w.]*)\s*\+\+/g, "$1 += 1")
    .replace(/\b([A-Za-z_][\w.]*)\s*--(?!-)/g, "$1 -= 1")
    .replace(/(^|[^\w+])\+\+\s*([A-Za-z_][\w.]*)/g, "$1$2 += 1")
    .replace(/(^|[^\w-])--\s*([A-Za-z_][\w.]*)/g, "$1$2 -= 1"));
}

function sanitizeFeatureScript(rawCode, opts = {}) {
  const arrFixedIndexMap = opts.arrFixedIndexMap || {}; // optional mapping for known arrays
  const changes = [];

  // Code that calls the part kit (kitBox, kitCut, ...) gets the tested helper functions.
  let code = ensurePartKit(rewriteFSphere(_coreFeatureScriptSanitize(rawCode)));

  function record(rule, before, after) {
    if (typeof before !== "string" || typeof after !== "string") return;
    changes.push({ rule, beforeSnippet: before.slice(0, 300), afterSnippet: after.slice(0, 300) });
  }

  // A kitCut/kitMerge result referred to by the operation's own id names no body: use the
  // id the solid really lives under (see resolveKitIds in partKit.js).
  try {
    const before = code;
    const kit = resolveKitIds(code);
    if (kit.renamed) {
      code = kit.code;
      record("kit_result_ids_resolved", before, code);
    }
  } catch {
    // keep the code as it was
  }

  // ========= Fatal catchers: loop/operator/array fixes =========

  // list + [item] and concatenateArrays(a, b)
  {
    const before = code;
    code = fixArrayJoins(code);
    if (code !== before) record("array_join_fixed", before, code);
  }

  // Operator fixes: i++ / i-- (avoid FeatureScript parse errors)
  {
    const before = code;
    code = fixIncrementOperators(code);
    if (code !== before) record("op_inc_dec_fix", before, code);
  }

  // opBoolean UNION ignores "targets" (Onshape merges only "tools"), so bodies listed there
  // stay separate parts or the union has too few tools: merge targets into tools.
  {
    const before = code;
    code = mergeUnionTargetsIntoTools(code);
    if (code !== before) record("union_targets_into_tools", before, code);
  }

  // Hallucinated op-level "operationType": ExtrudeOperationType.CUT (and Revolve/Loft/...)
  // does not exist; op functions only create bodies, so drop the key. A following
  // opBoolean does the actual cut/join. Handles the key being last (drop the comma
  // before it) or in the middle (drop the comma after it).
  {
    const before = code;
    const fakeEnum = String.raw`"operationType"\s*:\s*(?:Extrude|Revolve|Loft|Sweep|Shell|Fillet|Chamfer)OperationType\.\w+`;
    code = code.replace(new RegExp(String.raw`,\s*\n[ \t]*${fakeEnum}[ \t]*(?=\r?\n\s*\})`, "g"), "");
    code = code.replace(new RegExp(String.raw`\n[ \t]*${fakeEnum}[ \t]*,[ \t]*(?=\r?\n)`, "g"), "");
    if (code !== before) record("drop_nonexistent_op_operation_type", before, code);
  }

  // opShell / opFillet / opChamfer MODIFY an existing body; they do not create one, so
  // qCreatedBy(<that op id>, EntityType.BODY) is empty and later booleans/fillets act on
  // nothing. Point those queries at the operation that created the body instead (the
  // compile-verified cup example references the extrude, not the shell).
  {
    const before = code;
    // The modified body's creator is the id inside "entities": a body query, a face/edge
    // owned by it, or a cap face of it (qCapEntity(id + "cupBody", CapType.END, ...)).
    const modifierOp = /\bop(?:Shell|Fillet|Chamfer)\s*\(\s*context\s*,\s*id\s*\+\s*"(\w+)"\s*,\s*\{[^}]*?"entities"\s*:\s*(?:qOwnedByBody\s*\(\s*|qEdgeTopologyFilter\s*\(\s*qOwnedByBody\s*\(\s*)?(?:qCreatedBy|qCapEntity)\s*\(\s*id\s*\+\s*"(\w+)"/g;
    const creatorOf = {};
    for (const match of code.matchAll(modifierOp)) creatorOf[match[1]] = match[2];
    // Follow chains (shell of a fillet of an extrude) back to the creating operation.
    const resolve = name => { let seen = 0; while (creatorOf[name] && seen++ < 10) name = creatorOf[name]; return name; };
    for (const modified of Object.keys(creatorOf)) {
      code = code.replace(
        new RegExp(String.raw`qCreatedBy\(\s*id\s*\+\s*"${modified}"\s*,\s*EntityType\.BODY\s*\)`, "g"),
        `qCreatedBy(id + "${resolve(modified)}", EntityType.BODY)`,
      );
    }
    if (code !== before) record("query_body_from_creating_op_not_modifier", before, code);
  }

  // line(point, direction): models often write line(P, P + D) with a second POINT, which
  // passes a length vector where a unitless direction is required. Rewrite to line(P, D).
  try {
    const before = code;
    let out = "";
    let index = 0;
    for (const match of code.matchAll(/\bline\s*\(/g)) {
      if (match.index < index) continue;
      const open = match.index + match[0].length - 1;
      let depth = 0;
      let close = open;
      for (; close < code.length; close += 1) {
        if (code[close] === "(") depth += 1;
        else if (code[close] === ")" && --depth === 0) break;
      }
      const inner = code.slice(open + 1, close);
      // split at the top-level comma
      let d = 0;
      let comma = -1;
      for (let i = 0; i < inner.length; i += 1) {
        if ("([{".includes(inner[i])) d += 1;
        else if (")]}".includes(inner[i])) d -= 1;
        else if (inner[i] === "," && d === 0) { comma = i; break; }
      }
      if (comma < 0) continue;
      const point = inner.slice(0, comma).trim();
      const second = inner.slice(comma + 1).trim();
      const prefix = new RegExp(`^${point.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*\\+\\s*`);
      if (point && prefix.test(second)) {
        out += code.slice(index, open + 1) + `${point}, ${second.replace(prefix, "")}`;
        index = close;
      }
    }
    if (index) code = out + code.slice(index);
    if (code !== before) record("line_point_plus_direction_to_direction", before, code);
  } catch {
    // leave as is
  }

  // qEdgeTopologyFilter / qGeometry filters need EDGES; given bodies they return nothing
  // and the following fillet/chamfer fails. Wrap the body query in qOwnedByBody(..., EDGE).
  {
    const before = code;
    code = code.replace(
      /\bqEdgeTopologyFilter\s*\(\s*(qCreatedBy\s*\(\s*id\s*\+\s*"\w+"\s*,\s*EntityType\.BODY\s*\)|qUnion\s*\(\s*\[[^\]]*EntityType\.BODY[^\]]*\]\s*\))\s*,/g,
      "qEdgeTopologyFilter(qOwnedByBody($1, EntityType.EDGE),",
    );
    if (code !== before) record("edge_filter_on_body_wrapped_in_qOwnedByBody", before, code);
  }

  // opExtrude / opRevolve / opSweep / opLoft only CREATE bodies; an "operationType"
  // (BooleanOperationType.SUBTRACTION/UNION) plus "targets" inside them is ignored, so the
  // intended hole becomes an extra solid. Move it into a real opBoolean after the call.
  try {
    const before = code;
    const pattern = /\b(opExtrude|opRevolve|opSweep|opLoft)\s*\(\s*context\s*,\s*id\s*\+\s*"(\w+)"\s*,\s*\{/g;
    let out = "";
    let index = 0;
    for (const match of code.matchAll(pattern)) {
      if (match.index < index) continue;
      const open = match.index + match[0].length - 1;
      let depth = 0;
      let close = open;
      for (; close < code.length; close += 1) {
        if (code[close] === "{") depth += 1;
        else if (code[close] === "}" && --depth === 0) break;
      }
      const map = code.slice(open, close + 1);
      const operation = (map.match(/"operationType"\s*:\s*BooleanOperationType\.(SUBTRACTION|UNION|INTERSECTION)/) || [])[1];
      if (!operation) continue;
      const targets = (map.match(/"targets"\s*:\s*((?:q\w+\([^;]*?\)\s*)+?)\s*(?:,\s*"\w+"\s*:|\s*\}$)/) || [])[1];
      if (operation !== "UNION" && !targets) continue;
      const end = code.indexOf(");", close);
      if (end < 0) continue;
      const cleaned = map
        .replace(/,\s*"operationType"\s*:\s*BooleanOperationType\.\w+/, "")
        .replace(/"operationType"\s*:\s*BooleanOperationType\.\w+\s*,\s*/, "")
        .replace(/,\s*"targets"\s*:\s*(?:q\w+\([^;]*?\)\s*)+?(?=\s*(?:,\s*"\w+"\s*:|\}$))/, "")
        .replace(/"targets"\s*:\s*(?:q\w+\([^;]*?\)\s*)+?,\s*/, "");
      const indent = (code.slice(code.lastIndexOf("\n", match.index) + 1, match.index).match(/^\s*/) || [""])[0];
      const tool = `qCreatedBy(id + "${match[2]}", EntityType.BODY)`;
      const booleanCall = operation === "UNION"
        ? `\n${indent}opBoolean(context, id + "${match[2]}Join", {\n${indent}    "tools" : qUnion([${targets ? `${targets.trim()}, ` : ""}${tool}]),\n${indent}    "operationType" : BooleanOperationType.UNION\n${indent}});`
        : `\n${indent}opBoolean(context, id + "${match[2]}Boolean", {\n${indent}    "tools" : ${tool},\n${indent}    "targets" : ${targets.trim()},\n${indent}    "operationType" : BooleanOperationType.${operation}\n${indent}});`;
      out += code.slice(index, open) + cleaned + code.slice(close + 1, end + 2) + booleanCall;
      index = end + 2;
    }
    if (index) code = out + code.slice(index);
    if (code !== before) record("op_level_boolean_moved_to_opBoolean", before, code);
  } catch {
    // leave as is
  }

  // A body referenced by an opBoolean's id (qCreatedBy(id + "cut1", BODY) after a cut)
  // may be tracked by Onshape under the boolean id or under the surviving input's id.
  // Query both, as the compile-verified plan compiler does: an empty member of a qUnion
  // contributes nothing, so this is safe either way. (Live failure: a phone stand whose
  // second cut and fillet targeted the first cut's id: "Cannot resolve entities".)
  try {
    const before = code;
    const booleans = {};
    for (const match of code.matchAll(/\bopBoolean\s*\(\s*context\s*,\s*id\s*\+\s*"(\w+)"\s*,\s*\{/g)) {
      const open = match.index + match[0].length - 1;
      let depth = 0;
      let close = open;
      for (; close < code.length; close += 1) {
        if (code[close] === "{") depth += 1;
        else if (code[close] === "}" && --depth === 0) break;
      }
      const map = code.slice(open, close + 1);
      const subtract = /SUBTRACTION|INTERSECTION/.test(map) && /"targets"/.test(map);
      const source = subtract ? (map.match(/"targets"\s*:\s*([\s\S]*?)(?:,\s*"\w+"\s*:|\}\s*$)/) || [])[1] : (map.match(/"tools"\s*:\s*([\s\S]*?)(?:,\s*"\w+"\s*:|\}\s*$)/) || [])[1];
      const inputs = [...String(source || "").matchAll(/qCreatedBy\s*\(\s*id\s*\+\s*"(\w+)"\s*,\s*EntityType\.BODY\s*\)/g)].map(m => m[1]);
      if (inputs.length) booleans[match[1]] = { inputs, at: close };
    }
    // Expand chains: a cut of a cut resolves to every id the body may live under.
    const expand = (name, seen = new Set()) => {
      if (seen.has(name)) return [];
      seen.add(name);
      const entry = booleans[name];
      if (!entry) return [name];
      return [name, ...entry.inputs.flatMap(input => expand(input, seen))];
    };
    for (const [name, entry] of Object.entries(booleans)) {
      const aliases = [...new Set(expand(name))].filter(alias => alias !== name);
      if (!aliases.length) continue;
      const union = `qUnion([${aliases.map(alias => `qCreatedBy(id + "${alias}", EntityType.BODY)`).join(", ")}, qCreatedBy(id + "${name}", EntityType.BODY)])`;
      // Only references after the boolean, and not ones already rewritten (idempotent).
      const head = code.slice(0, entry.at);
      const tail = code.slice(entry.at).replace(
        new RegExp(String.raw`(?<!qUnion\(\[\s*)(?<!EntityType\.BODY\),\s*)qCreatedBy\(\s*id\s*\+\s*"${name}"\s*,\s*EntityType\.BODY\s*\)`, "g"),
        union,
      );
      code = head + tail;
    }
    if (code !== before) record("query_boolean_result_by_all_ids", before, code);
  } catch {
    // leave as is
  }

  // A region sketch missing exactly one segment (e.g. a revolve profile with no bottom
  // line) gets that segment added, so qSketchRegion finds the region.
  // A revolve axis along the sketch normal ("Revolved face is perpendicular to axis"):
  // turn it into the sketch's in-plane y axis.
  // Selection parameters need a filter.
  try {
    const before = code;
    const filters = autoFixQueryFilters(code);
    if (filters.fixed) {
      code = filters.code;
      record("query_filter_added", before, code);
    }
  } catch {
    // keep the code as it was
  }
  // Parameters used in the body but missing from the dialog get declared.
  try {
    const before = code;
    const params = autoDeclareMissingParams(code);
    if (params.declared.length) {
      code = params.code;
      record("missing_params_declared", before, code);
    }
  } catch {
    // keep the code as it was
  }
  // Calls with the wrong keys ("missing required parameter"): skRectangle center/width/height,
  // opCylinder, fCylinder with a diameter. Before the unit fixer, which reads fCylinder's keys.
  try {
    const before = code;
    const units = autoFixUnitAliases(code);
    if (units.fixed.length) {
      code = units.code;
      record("unit_aliases_fixed", before, code);
    }
  } catch {
    // keep the code as it was
  }
  try {
    const before = code;
    const keys = autoFixCallKeys(code);
    if (keys.fixed.length) {
      code = keys.code;
      record("call_keys_fixed", before, code);
    }
  } catch {
    // keep the code as it was
  }
  // Sums that mix plain numbers with lengths ("units differ"): see unitFixer.js.
  try {
    const before = code;
    const units = autoFixMixedUnits(code);
    if (units.fixed) {
      code = units.code;
      record("mixed_units_fixed", before, code);
    }
  } catch {
    // keep the code as it was
  }
  // Runtime type mistakes that compile but fail in Onshape (plane.y, unitless angles, length*inch).
  try {
    const before = code;
    const fixed = autoFixRuntimeTypes(code);
    if (fixed.code !== before) {
      code = fixed.code;
      record("runtime_type_fixes", before, code);
    }
  } catch {
    // keep the code as it was
  }
  // Holes drawn in the outline's own sketch must stay open when it is extruded.
  try {
    const before = code;
    const holes = autoFilterInnerLoops(code);
    if (holes.fixed.length) {
      code = holes.code;
      record("filter_inner_loops", before, code);
    }
  } catch {
    // keep the code as it was
  }
  try {
    const before = code;
    code = autoFixRevolveAxisAlongNormal(code);
    if (code !== before) record("revolve_axis_in_sketch_plane", before, code);
  } catch {
    // keep the code; the geometry check still reports it
  }
  try {
    const before = code;
    const result = autoCloseOpenProfiles(code);
    if (result.closed.length) {
      code = result.code;
      record("auto_close_open_profile", before, code);
    }
  } catch {
    // leave the code as it was; the validator still reports the open profile
  }

  // A sweep profile must face along the path's start direction (door hook whose
  // circle faced sideways while the path started upward).
  try {
    const before = code;
    const result = autoAlignSweepProfiles(code);
    if (result.fixed.length) {
      code = result.code;
      record("align_sweep_profile_to_path", before, code);
    }
  } catch {
    // leave as is; the validator still reports it
  }

  // kitCut / kitMerge on a piece an earlier kitMerge already absorbed ("targets resolved to no
  // solid bodies", the most common failure): point it at the body that absorbed the piece.
  try {
    const before = code;
    const result = autoFixKitTargets(code);
    if (result.fixed) {
      code = result.code;
      record("kit_targets_after_merge", before, code);
    }
  } catch {
    // leave as is; the build check reports it
  }

  // kitBox/kitCylinder given the piece's center height ("h / 2") instead of its bottom.
  try {
    const before = code;
    const result = autoFixCenterZ(code);
    if (result.fixed) {
      code = result.code;
      record("kit_center_z_to_bottom", before, code);
    }
  } catch {
    // leave as is
  }

  // Dialog ranges with the default outside min..max, or written as arithmetic ("1/2").
  try {
    const before = code;
    const result = autoFixBoundTriples(code);
    if (result.fixed) {
      code = result.code;
      record("bound_triples_fixed", before, code);
    }
  } catch {
    // leave as is; the validator reports it
  }

  // Cutters made but never used (a cut-off answer, or a forgotten cut): subtract them.
  try {
    const before = code;
    const result = autoCutOrphanCutters(code);
    if (result.cutters.length) {
      code = result.code;
      record("cut_orphan_cutters", before, code);
    }
  } catch {
    // leave as is
  }

  // Fillets and chamfers are finishing touches: one that cannot be made is skipped (try silent)
  // instead of failing the whole part.
  try {
    const before = code;
    code = guardFinishingOps(code);
    if (code !== before) record("finishing_ops_try_silent", before, code);
  } catch {
    // leave as is
  }

  // Array length fix: replace arr.length with size(arr)
  {
    const before = code;
    // Not definition.length: that is a dialog parameter, and size(definition) broke the part.
    code = code.replace(/\b(?!definition\.)([A-Za-z_]\w*)\.length\b/g, "size($1)");
    if (code !== before) record("array_length_to_size", before, code);
  }

  // Loop fix: const inside for/while blocks -> var (FeatureScript restriction)
  try {
    const loopStart = /\b(for|while)\s*\(/;
    if (loopStart.test(code)) {
      code = code.replace(/(\bfor\s*\([^)]*\)\s*\{|\bwhile\s*\([^)]*\)\s*\{)([\s\S]*?)(\n\s*\})/g, (m, open, inner, closing) => {
        const fixedInner = inner.replace(/^([\t ]*)const\s+([A-Za-z_]\w*)\s*=\s*/gm, "$1var $2 = ");
        if (fixedInner !== inner) record("loop_const_to_var", inner, fixedInner);
        return open + fixedInner + closing;
      });
    }
  } catch {
    // ignore
  }

  // ========= Constraint normalization: bounds specs & unit stripping =========

  // Legacy numeric Default in isLength bounds: enforce LengthBoundSpec
  {
    const before = code;
    code = code.replace(
      /(annotation\s*\{\s*"Name"\s*:\s*"[^"]+"\s*),\s*"Default"\s*:\s*"([0-9.]+)"\s*\*\s*inch\s*\}\s*\n\s*isLength\(\s*definition\.(\w+)\s*,\s*(?:LENGTH_BOUNDS|NONNEGATIVE_ZERO_INCLUSIVE_LENGTH_BOUNDS)\s*\)\s*;/g,
      (match, annotationStart, defaultInches, paramName) => {
        const def = Number(defaultInches);
        const min = def <= 0 ? 0 : Math.min(0.01, Math.max(0, def * 0.1));
        const max = Math.max(def * 10, min + 1);
        const after = annotationStart + " }\n        isLength(definition." + paramName + ", { (inch) : [" + n(min) + ", " + n(def) + ", " + n(max) + "] } as LengthBoundSpec);";
        record("normalize_length_default_bounds", match, after);
        return after;
      }
    );
    if (code !== before) {}
  }

  // Normalize bounds-only isLength calls
  {
    code = code.replace(
      /\bisLength\(\s*definition\.(\w+)\s*,\s*(?:LENGTH_BOUNDS|NONNEGATIVE_ZERO_INCLUSIVE_LENGTH_BOUNDS)\s*\)\s*;/g,
      (match, paramName) => {
        const after = "isLength(definition." + paramName + ", { (inch) : [0.01, 1.0, 100.0] } as LengthBoundSpec);";
        record("normalize_length_bounds_constant", match, after);
        return after;
      }
    );
  }

  // Ensure isLength(..., { (inch): [...] }) has as LengthBoundSpec
  {
    code = code.replace(
      /\bisLength\(\s*definition\.(\w+)\s*,\s*(\{\s*\(inch\)\s*:\s*\[[^\]]+\]\s*\})\s*\)\s*;/g,
      (match, paramName, spec) => {
        const after = "isLength(definition." + paramName + ", " + spec + " as LengthBoundSpec);";
        record("add_length_bounds_spec_type", match, after);
        return after;
      }
    );
  }

  // Unit stripping inside vector(...) * inch: a length parameter becomes (definition.len / inch).
  // The arguments are matched with balanced parentheses, and a vector whose parts already
  // carry units is left alone: the old "[^)]*" pattern stopped at the ")" of "(0) * inch" and
  // turned the unit fixer's correct vector(definition.r, (0) * inch) back into mixed units.
  code = stripLengthUnitsInsideVectors(code, record);

  // ========= Skeleton enforcement: ensure sketches are solved & file ends properly =========

  try {
    const sketchCreateRegex = /(\bvar\s+([a-zA-Z0-9_$]+)\s*=\s*newSketch(?:OnPlane)?\s*\([^;]*\);?)/g;
    let sketchMatches = [];
    let m;
    while ((m = sketchCreateRegex.exec(code)) !== null) {
      sketchMatches.push({ full: m[1], varName: m[2], index: m.index });
    }
    if (sketchMatches.length) {
      sketchMatches.reverse();
      for (const s of sketchMatches) {
        const varName = s.varName;
        const afterSketch = code.slice(s.index + s.full.length);
        const hasSkSolve = new RegExp("skSolve\\s*\\(\\s*" + varName + "\\s*\\)").test(afterSketch);
        const hasDownstreamOp = /(opExtrude|opRevolve|opLoft|opSweep)/.test(afterSketch);
        if (hasDownstreamOp && !hasSkSolve) {
          const insertion = "\nskSolve(" + varName + ");\n";
          const insertPos = s.index + s.full.length;
          code = code.slice(0, insertPos) + insertion + code.slice(insertPos);
          record("insert_skSolve_after_sketch", s.full, insertion);
        }
      }
    }
  } catch {
    // ignore
  }

  const trimmedCode = code.trimEnd();
  if (/\bdefineFeature\s*\(/.test(trimmedCode) && !trimmedCode.endsWith(";")) {
    // Ensure defineFeature terminates with });
    // (Best-effort: if missing, reconstruct minimal suffix by counting braces/parens)
    let braceDepth = 0;
    let parenDepth = 0;
    for (let i = 0; i < trimmedCode.length; i++) {
      const ch = trimmedCode[i];
      if (ch === "{") braceDepth++;
      else if (ch === "}") braceDepth--;
      else if (ch === "(") parenDepth++;
      else if (ch === ")") parenDepth--;
    }
    let suffix = "";
    while (braceDepth > 0) { suffix += "\n    }"; braceDepth--; }
    while (parenDepth > 0) { suffix += ")"; parenDepth--; }
    if (!suffix.endsWith(";")) suffix += ";";
    if (suffix.length > 0) {
      code = trimmedCode + suffix + "\n";
      record("fix_truncated_file_ending", "(truncated file)", suffix);
    }
  }

  return { code, changes };
}

// ─── Option 2 deterministic sanitizer (expanded + stricter ordering) ───────
function sanitizeFeatureScriptOption2(rawCode, opts = {}) {
  // Start with core + baseline deterministic rules
  const base = sanitizeFeatureScript(rawCode, opts);
  let code = base.code;
  const changes = [...(base.changes || [])];

  function record(rule, before, after) {
    if (before === after) return;
    changes.push({ rule, beforeSnippet: before.slice(0, 300), afterSnippet: after.slice(0, 300) });
  }

  // Normalize any remaining ++/-- and .length in a stricter pass
  {
    const before = code;
    code = mapCodeOutsideCommentsAndStrings(fixIncrementOperators(code), part => part
      .replace(/\b(?!definition\.)([A-Za-z_]\w*)\.length\b/g, "size($1)"));
    record("option2_incdec_and_length_normalize", before, code);
  }

  // Strongly enforce unit math inside vector(...) for definition.*
  // (LLMs often emit vector(def.len * inch, 0, 0) which fails type/unit expectations.)
  {
    const before = code;
    code = code.replace(
      /vector\s*\(\s*([^,)]*\bdefinition\.(\w+)\b[^,)]*)\s*\)\s*\*\s*inch/g,
      (match, innerArgs /*, defKey */) => {
        // Convert any `definition.x` followed by `* inch` inside vector args into `(definition.x / inch)`.
        const fixedInner = String(innerArgs)
          .replace(/\bdefinition\.(\w+)\b\s*\*\s*inch\b/g, "(definition.$1 / inch)")
          .replace(/\bdefinition\.(\w+)\b(?!\s*\/\s*inch)\b/g, "(definition.$1 / inch)");
        return `vector(${fixedInner}) * inch`;
      }
    );
    record("option2_vector_unit_math_repair", before, code);
  }

  // Ensure sketch solve before downstream ops (extra conservative): if we detect opExtrude etc
  // but there is no skSolve in the next ~4000 chars, inject after last sketch creation.
  {
    const before = code;
    try {
      const sketchCreateRegex = /(\bvar\s+([a-zA-Z0-9_$]+)\s*=\s*newSketch(?:OnPlane)?\s*\([^;]*\);?)/g;
      const downstreamRegex = /(opExtrude|opRevolve|opLoft|opSweep)\s*\(/g;
      if (downstreamRegex.test(code)) {
        const sketches = [];
        let m;
        while ((m = sketchCreateRegex.exec(code)) !== null) {
          sketches.push({ full: m[1], varName: m[2], index: m.index });
        }
        if (sketches.length) {
          sketches.reverse();
          for (const s of sketches) {
            const afterSketch = code.slice(s.index + s.full.length);
            const hasSkSolve = new RegExp("skSolve\\s*\\(\\s*" + s.varName + "\\s*\\)").test(afterSketch);
            const hasDownstream = /(opExtrude|opRevolve|opLoft|opSweep)\s*\(/.test(afterSketch);
            if (hasDownstream && !hasSkSolve) {
              const insertion = "\nskSolve(" + s.varName + ");\n";
              const insertPos = s.index + s.full.length;
              code = code.slice(0, insertPos) + insertion + code.slice(insertPos);
            }
          }
        }
      }
    } catch {
      // ignore
    }
    record("option2_sketch_solve_enforcement", before, code);
  }

  // If file ending appears truncated, delegate to baseline fix by re-sanitizing once.
  // This keeps deterministic behavior without heavy parsing.
  {
    const before = code;
    const re = _coreFeatureScriptSanitize(code);
    code = re.trim();
    record("option2_core_recheck", before, code);
  }

  return { code: code.trim(), changes };
}

// ─── Dimension extractor ────────────────────────────────────────────────────── CHANGE THIS

const DIM_SYSTEM = `You are a mechanical CAD dimension extractor with engineering knowledge.
Output ONLY a valid JSON object — no markdown, no explanation.

Schema (ALL fields required, use sensible defaults for anything not stated):
{
  "featureName":          "camelCase identifier — no spaces",
  "featureLabel":         "Human readable name",
  "shape":                "see SHAPE LIST, CUSTOM allowed",
  "confidence":           "HIGH | MEDIUM | LOW",
  "widthInches":          2,
  "heightInches":         2,
  "depthInches":          0.25,
  "radiusInches":         1,
  "holeRadiusInches":     0,
  "filletRadiusInches":   0,
  "pressureAngleDegrees": 20,
  "sides":                6,
  "wallThicknessInches":  0.25,
  "shaftLengthInches":    4,
  "holeSpacingInches":    1.5,
  "numHoles":             4,
  "numTeeth":             20
}

SHAPE LIST (choose the closest match — never output "UNKNOWN"):
BOX, ROBOT_MECH, CYLINDER, PLATE, POLYGON, LINKAGE, PLATE_HOLES, L_BRACKET, T_BRACKET,
FLANGE, HEX_NUT, WASHER, BUSHING, HITCH_PEG, GEAR_SPUR,
CONE, STEPPED_SHAFT, PIPE,
CUSTOM

Shape classification:
ROBOT_MECH    — robotic mech, mecha, blocky robot, android, humanoid robot,
                robot made with cubes or cuboids; choose this over BOX if robot/mech appears
BOX           — cube, block, rectangular solid, billet, slab (no holes)
CYLINDER      — solid cylinder, rod, shaft, dowel, pin, post, standoff, peg, boss (no bore unless requested)
                wheel or roller defaults should also map here when no richer wheel-specific template exists
PLATE         — flat plate, sheet, panel (no holes; use PLATE_HOLES if holes present)
POLYGON       — triangle, pentagon, hexagon, N-sided prism; set sides field
LINKAGE       — connecting rod, link bar, rocker arm, crank arm, pitman arm, tie rod,
                coupler, push rod, clevis rod, train link, drive rod, lever arm;
                elongated bar with pin hole at each end
PLATE_HOLES   — mounting plate, bracket face; flat rectangle with multiple holes
L_BRACKET     — L-bracket, angle bracket, shelf bracket, corner bracket
T_BRACKET     — T-bracket, T-plate
FLANGE        — pipe flange, weld flange, bolt flange, circular plate with bolt circle
HEX_NUT       — hex nut, jam nut, lock nut, castle nut
WASHER        — washer, spacer disk, shim, flat ring
                ring magnets should map here as well
BUSHING       — bushing, sleeve, journal bearing, short hollow cylinder (length ≈ diameter)
HITCH_PEG     — hitch peg, mushroom head pin, thumb peg, lollipop pin,
                any pin with a domed or spherical head on a cylindrical shaft
GEAR_SPUR     — spur gear, gear wheel, pinion, drive gear, driven gear, sprocket, cog,
                any gear described by tooth count or gear ratio
CONE          — cone, frustum, funnel, nozzle, tapered tip, hopper, carrot-shape (approximate),
                any shape that is wide at one end and narrows to a point or smaller circle.
                Use radiusInches for base radius, holeRadiusInches for top radius (0 = sharp tip),
                heightInches for total height.
STEPPED_SHAFT — stepped shaft, shoulder bolt, counter-shaft, transmission shaft, drive shaft,
                any shaft with two or more distinct diameter sections along its axis.
                Use radiusInches for the larger diameter, holeRadiusInches for the smaller,
                depthInches for the larger section length, shaftLengthInches for the smaller.
PIPE          — pipe, tube, hollow tube, conduit, duct, barrel, sleeve — thin-walled cylinder
                where the length is significantly greater than the diameter. Use wallThicknessInches.
CUSTOM        — organic, sculpted, multi-lofted, or geometry that genuinely cannot be approximated
                by any shape above. Use for things like nuts and bolts together, propellers,
                complex bracket assemblies, springs, threads, or true freeform surfaces.

Mechanical engineering defaults:
GEARS — pressure angle 20deg standard; "8:1 ratio" → numTeeth=40, radiusInches=2.5 (8 DP);
        "diametral pitch P, N teeth" → radiusInches = N/(2P);
        default face width = 0.5 * pitch_diameter; bore = 0.3 * pitch_radius
BOLTS — M3=0.118in, M4=0.157in, M5=0.197in, M6=0.236in, M8=0.315in, M10=0.394in;
        #6=0.138in, #8=0.164in, #10=0.190in, 1/4=0.25in, 3/8=0.375in
GEARS — pressure angle is normally 20°, use 14.5° for older gears and 25° for stronger teeth; expose pressure angle when user requests specific tooth form.
HITCH PEG — shaft diameter from widthInches, head radius from radiusInches, shaft height from depthInches
ROBOT MECH — default widthInches=12, heightInches=12, depthInches=6; expose all as editable parameters
CYLINDER WITH HOLE — keep shape as CYLINDER; if no bore is specified, set holeRadiusInches to roughly 30% to 45% of outer radius; never let holeRadiusInches >= radiusInches
CONE/CARROT — use CONE shape (not CUSTOM); set holeRadiusInches=0 for a sharp tip; carrot = tall narrow cone
PIPE vs BUSHING — PIPE when length > 2× outer diameter; BUSHING when length ≤ 2× outer diameter
MAGNETS — bar magnet → BOX, ring magnet → WASHER, otherwise default to CYLINDER unless the prompt clearly asks for a block

Unit rules:
- All output in INCHES. Divide mm by 25.4.
- "diameter X" → radiusInches = X/2
- "across flats X" (hex) → widthInches = X
- "OD X ID Y" → radiusInches = X/2, holeRadiusInches = Y/2
- LINKAGE: shaftLengthInches = total length, widthInches = bar width, depthInches = thickness
- If a prompt says "hole on top", "top hole", "bore", "center hole", or "hollow cylinder", treat that as an axial hole or bore, not a decorative surface mark
- Missing dims: use sensible mechanical defaults, never 0 for main dimensions
- confidence: HIGH if all dims explicit, MEDIUM if some inferred, LOW if mostly guessed`;

async function extractDims(prompt, learningContext = {}, history = [], options = {}) {
  const context = normalizeLearningContext(learningContext);
  const messages = [{ role: "system", content: withLearningContext(DIM_SYSTEM, context) }];

  // Add history to help LLM understand relative changes (e.g. "wider", "taller")
  for (const turn of history.slice(-3)) {
    messages.push({ role: "user", content: turn.prompt });
    messages.push({ role: "assistant", content: JSON.stringify(turn.dims || {}) });
  }

  messages.push({ role: "user", content: prompt.trim() });

  const extractorModel = promptNeedsHighFidelityModel(prompt) ? DIM_MODEL : FAST_MODEL;
  try {
    const raw = await chat(messages, extractorModel, [DIM_MODEL, TEXT_MODEL, FALLBACK_MODEL], {
      stage: "dimensions",
      affinity: options.affinity || options.requestId || makeRequestId(prompt),
      // Dims extraction returns a ~300-token JSON — a small completion budget keeps
      // the request well under every model's TPM limit (requested = prompt + budget).
      maxCompletionTokens: 1024,
    });
    const parsed = JSON.parse(stripJson(raw));
    const d = normalizeDims({
      featureName:         String(parsed.featureName         ?? "aiShape").replace(/[^a-zA-Z0-9_]/g,""),
      featureLabel:        String(parsed.featureLabel        ?? "AI Shape"),
      shape:               String(parsed.shape               ?? "CUSTOM"),
      confidence:          String(parsed.confidence          ?? "MEDIUM"),
      widthInches:         Number(parsed.widthInches)        || 2,
      heightInches:        Number(parsed.heightInches)       || 2,
      depthInches:         Number(parsed.depthInches)        || 0.25,
      radiusInches:        Number(parsed.radiusInches)       || 1,
      holeRadiusInches:    Number(parsed.holeRadiusInches)   || 0,
      filletRadiusInches:  Number(parsed.filletRadiusInches) || 0,
      sides:               Number(parsed.sides)              || 6,
      wallThicknessInches: Number(parsed.wallThicknessInches)|| 0.25,
      shaftLengthInches:   Number(parsed.shaftLengthInches)  || 4,
      holeSpacingInches:   Number(parsed.holeSpacingInches)  || 1.5,
      numHoles:            Number(parsed.numHoles)           || 4,
      numTeeth:            Number(parsed.numTeeth)           || 20,
      pressureAngleDegrees: Number(parsed.pressureAngleDegrees) || 20,
      parseFailed: false,
    });
    return d;
  } catch (err) {
    console.warn(`[AI] Dimension extraction fallback used: ${err.message}`);
    // No LLM: read explicit sizes/counts from the prompt deterministically.
    return normalizeDims({
      ...promptFeatureNames(prompt), shape:"CUSTOM", confidence:"LOW",
      widthInches:2, heightInches:2, depthInches:0.25, radiusInches:1,
      holeRadiusInches:0, filletRadiusInches:0, sides:6,
      wallThicknessInches:0.25, shaftLengthInches:4, holeSpacingInches:1.5, numHoles:4, numTeeth:20,
      ...promptDimsFallback(prompt),
      parseFailed: true,
    });
  }
}

// ─── Thinking trace ───────────────────────────────────────────────────────────

function buildThinkingTrace(prompt, d, meta = {}) {
  const lines = [`Prompt analyzed: "${prompt}"`];
  lines.push(`Shape: ${d.shape}  |  Confidence: ${d.confidence}`);
  const generationLabel =
    meta.generationMode === "multi_key_simplified"
      ? "AI-authored simplified recovery — compile-safe fallback"
      : meta.generationMode === "multi_key_repaired"
      ? "AI-authored repaired result — validator and repair loop applied"
      : meta.generationMode === "gear_template_fallback"
      ? "Gear-specific template fallback — kept only for spur gears"
      : meta.generationMode === "recovery_failed"
      ? "AI-authored partial result — best available code with warnings"
      : meta.generationMode === "four_pass_operation_compiler_partial"
      ? "Hybrid operation compiler — partial result with source-backed omissions"
      : meta.generationMode === "four_pass_operation_compiler"
      ? "Hybrid operation compiler — compile-safe deterministic assembly"
      : meta.generationMode === "template"
        ? "Template output (CI/test override — template_only env)"
      : /^(curated_example|guaranteed_curated_example)/.test(meta.generationMode || "")
        ? "Hand-checked example from the library (not written by the AI for this request)"
      : meta.generationMode === "benchcad_part" || meta.generationMode === "dataset_library"
        ? "Real part from the dataset (not written by the AI for this request)"
      : meta.generationMode === "gear_generator"
        ? "Built-in gear generator (not written by the AI for this request)"
        : "AI-authored parametric feature";
  lines.push(`Generation mode: ${generationLabel}`);

  if (meta.templateInjected) {
    lines.push(`Template reference: A validated ${d.shape} template was injected into context as a structural guide.`);
  }

  if (meta.learningExamples) {
    lines.push(`Database context: used ${meta.learningExamples} similar prior generation(s) as guidance.`);
  }

  if (d.shape === "GEAR_SPUR") {
  const m = (2 * d.radiusInches) / d.numTeeth;
  lines.push(`Gear math:`);
  lines.push(`  Teeth: ${d.numTeeth}  Pitch radius: ${d.radiusInches.toFixed(4)} in  Module: ${m.toFixed(4)} in`);
  lines.push(`  Tip radius: ${(d.radiusInches + m).toFixed(4)} in  Root radius: ${Math.max(d.radiusInches - 1.35*m, d.radiusInches*0.5).toFixed(4)} in`);
  lines.push(`  Pressure angle: 20deg standard  |  ${d.numTeeth * 4} sketch entities`);
  lines.push(`  MANDATORY GEAR BUILD: Use involute flank sampling (skFitSpline with involute points computed from base circle), root arc (skArc), tip arc (skArc), circular pattern for all teeth via opPattern with rotationAround transforms (opPatternCircular does NOT exist), boolean union of tooth + hub bodies, and bore cut.`);
  lines.push(`  NEVER use simple concentric circles for gear teeth — that produces a placeholder, not a valid gear.`);
  } else if (d.shape === "HITCH_PEG") {
    lines.push(`Compound shape: cylindrical shaft + hemispherical dome`);
    lines.push(`  Shaft: radius ${d.widthInches/2} in, height ${d.depthInches} in`);
    lines.push(`  Dome:  radius ${d.radiusInches} in`);
  lines.push(`  Build: fCylinder (shaft) + opRevolve (dome) + opBoolean union`);
  } else if (d.shape === "LINKAGE") {
    const hR = d.holeRadiusInches > 0 ? d.holeRadiusInches : d.widthInches * 0.18;
    lines.push(`  Length: ${d.shaftLengthInches} in  Width: ${d.widthInches} in  Thickness: ${d.depthInches} in`);
    lines.push(`  Pin hole radius: ${hR.toFixed(3)} in (offset ${(d.shaftLengthInches/2 - hR*2.5).toFixed(3)} in from centre)`);
  } else if (d.shape === "ROBOT_MECH") {
    lines.push(`Blocky mech template: separate cuboid head, torso, arms, legs, and feet`);
    lines.push(`  Overall: ${d.widthInches} x ${d.heightInches} x ${d.depthInches} in`);
  } else {
    const parts = [];
    if (["BOX","PLATE"].includes(d.shape)) parts.push(`${d.widthInches} x ${d.heightInches} x ${d.depthInches} in`);
    if (["CYLINDER","BUSHING","WASHER"].includes(d.shape)) parts.push(`radius ${d.radiusInches} in, length ${d.depthInches} in`);
    if (d.holeRadiusInches > 0) parts.push(`hole radius ${d.holeRadiusInches} in`);
    if (d.filletRadiusInches > 0) parts.push(`fillet ${d.filletRadiusInches} in`);
    if (d.shape === "POLYGON") parts.push(`${d.sides} sides, circumradius ${d.radiusInches} in`);
    if (["PLATE_HOLES","FLANGE"].includes(d.shape)) parts.push(`${d.numHoles} holes`);
    if (parts.length) lines.push(`  ${parts.join("  |  ")}`);
    if (d.shape === "CYLINDER" && d.holeRadiusInches > 0) {
      lines.push(`  Strategy: concentric vector-based sketch circles extruded into a tube-style body for a stable center bore.`);
    }
  }

  lines.push(`Output target: parametric FeatureScript with editable dimensions in the Onshape dialog`);
  if (d.confidence === "LOW") {
    lines.push(`Note: Low confidence — dimensions were not stated explicitly and are estimated.`);
  }
  if (meta.customReasoning) {
    lines.push(`Custom model notes: ${normalizeText(meta.customReasoning)}`);
  }
  if (meta.orchestration?.status) {
    lines.push(`Pipeline status: ${meta.orchestration.status}`);
    if (meta.orchestration.failedPass) {
      lines.push(`Failed pass: ${meta.orchestration.failedPass}`);
    }
    if (Array.isArray(meta.orchestration.blockers) && meta.orchestration.blockers.length) {
      lines.push(`Blockers: ${meta.orchestration.blockers.join(" | ")}`);
    }
  }
  return lines.join("\n");
}
// -----------------------------------MAIN PROMPT FOR THE AI--------------------------------------------------------------
export const CAD_MLLM_PLAN_PROMPT_TEMPLATE = `You are the planner in a CAD-MLLM-style CAD generation loop.
Given a user prompt plus optional multimodal descriptors, return a concise JSON plan:
{
  "shapeClass": "organic | loft | sweep | enclosure | flange | hybrid | prismatic | custom",
  "parameters": [{"name":"param","value":"default or parsed value","unit":"inch|degree|unitless|boolean"}],
  "subtasks": [
    {
      "id": "short-id",
      "operation": "revolve | loft | sweep | extrude | shell | fillet | chamfer | boolean | pattern",
      "goal": "what this step creates",
      "retrievalKeywords": ["keywords for cad_knowledge/cad_pruning_table/cad_memory"],
      "validationFocus": ["skSolve", "closed profile", "axis is Line"]
    }
  ],
  "fallbackStrategy": "operation-family compiler or source-backed omission"
}
Prefer explicit decomposition, editable parameters, and robust primitive choices over brittle single-shot geometry.`;

export const CAD_MLLM_EXECUTE_PROMPT_TEMPLATE = `You are the executor in a CAD-MLLM-style FeatureScript generation loop.
Use the plan, retrieved cad_knowledge rows, pruning rules, cad_memory examples, and any multimodal descriptors.
Return only compile-safe FeatureScript 2931 with this invariant set:
- import onshape/std/geometry.fs version 2931.0
- every user-editable value is exposed in precondition using isLength, isInteger, boolean, or Query selection
- every sketch is solved with skSolve before opExtrude/opRevolve/opLoft/opSweep
- opRevolve axis is a Line value, not a Query
- opLoft uses profileSubqueries in ordered profile sketches
- opSweep uses profiles and a connected path query
- no unused helper variables
- if validation fails, repair from pruning rules; if repair still fails, return structured diagnostics or a source-backed omission plan rather than template code.`;

export const FOUR_PASS_DECOMPOSITION_SYSTEM = `You are MODEL KEY [DECOMPOSITION_PLANNER].
Return JSON only.
Break the user's mechanical prompt into a chronological CAD build plan with these fields:
{
  "shapeClass": "prismatic|axisymmetric|assembly|hybrid|custom",
  "assemblyComponents": ["component names"],
  "baseSkeleton": ["planes, axes, offsets, datums"],
  "primaryProfiles": ["major sketches or silhouettes"],
  "materialAddition": ["extrudes, revolves, sweeps, lofts"],
  "materialRemoval": ["cuts, bores, pockets, hollows"],
  "finishing": ["fillets, chamfers, patterns, tolerances"],
  "forbiddenSimplifications": ["things not allowed"],
  "steps": [
    {
      "id": "step_id",
      "name": "step name",
      "operation": "extrude|revolve|loft|sweep|shell|boolean|pattern|fillet|chamfer|cut",
      "goal": "what the step creates",
      "dependsOn": ["prior step ids"],
      "retrievalKeywords": ["keywords"],
      "validationFocus": ["safety checks"],
      "bodyPolicy": "separate|union|subtract"
    }
  ]
}
Rules:
- Complex prompts like swerve modules, cabs, drivetrains, bearing blocks, forked modules, and motor mounts must stay multi-component.
- Do not simplify a complex assembly to one wheel, one block, one cylinder, or one fallback body.
- If dimensions are missing, keep them as retrievable/defaultable parameters rather than inventing hard numbers silently.`;

export const FOUR_PASS_BLOCK_SYNTH_SYSTEM = `You are MODEL KEY [BLOCK_SYNTHESIZER].
Return JSON only.
Generate a compact operation plan, not a full FeatureScript file.
Schema:
{
  "candidateId": "c1",
  "coverageNotes": ["short notes"],
  "missingRequirements": ["missing items"],
  "operationPlan": {
    "family": "simple_box|filleted_box|fillet_chamfer_block|open_top_shell_box|imprinted_box|carrot|mushroom|spur_gear|swerve_module|frc_tube|belt_side_plate|train_cab|custom",
    "featureName": "camelCaseName",
    "featureLabel": "Readable Name",
    "plannedComponents": ["major components"],
    "operationKinds": ["sketch_profile","extrude_add","extrude_remove","revolve_add","sweep_add","loft_add","shell","fillet","chamfer","boolean","pattern"],
    "coveredSteps": ["step ids"],
    "finishingRequests": ["fillet","chamfer","shell"],
    "warnings": ["soft risks"],
    "omissions": ["what may be intentionally omitted"],
    "compilerOptions": { "variant": "short label", "notes": ["source-backed hints"] }
  }
}
Rules:
- Return an operation-family plan the deterministic compiler can assemble.
- Do not output raw FeatureScript statements in this pass.
- Sketches must be solved before downstream operations.
- Revolve axes must be explicit Line values.
- For complex prompts, missing a major subsystem is worse than returning fewer cosmetic details.`;

export const FOUR_PASS_WEAVER_SYSTEM = `You are MODEL KEY [TOPOLOGY_WEAVER].
Return JSON only.
Input contains a decomposition plan, retrieved sources, and a deterministic operation plan candidate.
Review the plan for omissions, finishing safety, and assembly completeness. Do not emit FeatureScript code.
Schema:
{
  "status": "completed|blocked|partial",
  "reasoning": "short explanation",
  "warnings": ["soft risks"],
  "omissions": ["intentionally skipped features"],
  "blockers": ["if blocked"],
  "finishingPlan": {
    "applyShell": true,
    "applyFillet": false,
    "applyChamfer": false,
    "reason": "short explanation"
  }
}
Rules:
- Strongly prefer best-effort completion with omissions over blocking.
- Shell, fillet, and chamfer should only be approved when the supporting solid and stable query strategy are present.
- Only return status "blocked" (with empty code) if the prompt requires a complex multi-body
  assembly AND the operation plan provides no meaningful geometry scaffold whatsoever.`;

export const FOUR_PASS_VALIDATOR_SYSTEM = `You are MODEL KEY [VALIDATION_REPAIR].
Return JSON only.
Review the final weaved FeatureScript and the orchestration trace.
Schema:
{
  "status": "pass|blocked|repair",
  "blockers": ["issues that should block the result"],
  "notes": ["short validation notes"]
}

IMPORTANT: The code has already been sanitized. Strongly prefer "pass" or "repair" over "blocked".
Return "blocked" ONLY when ALL of the following are true simultaneously:
- A complex multi-component assembly COMPLETELY collapsed into a single primitive body
- AND key requested components are entirely absent (not just imperfect)
- AND no repair path exists

Do NOT return "blocked" for ANY of the following — these are auto-fixed by sanitization:
- Missing "as IntegerBoundSpec" on isInteger bounds
- Missing skSolve() calls — the sanitizer inserts them automatically
- Invalid function names (opBooleanSub, qEdgeAll, qEdges, opBore, opCut, etc.)
- Fillet/chamfer edge selection style (qEdgeAll, qBodyFaces, etc.)
- Code truncation or missing closing brackets
- Syntax details that will be repaired in a subsequent pass
- Length values used directly inside vector(...) without / inch conversion
- opExtrude shortcut keys like "profile", "sketch", or "distance"

When in doubt, return "pass" with notes rather than "blocked".`;

export const FEATURESCRIPT_STRICT_SYSTEM_PROMPT = `SYSTEM: You are a deterministic FeatureScript compiler agent.
${FS_COMPILER_AGENT_CONTRACT}

Follow these additional modeling rules exactly:
- Output only valid FeatureScript 2931 code and nothing else unless asked for explanation.
- The exported feature signature must accept a single map parameter named "definition" declared in the precondition. Use isLength/isInteger/boolean/Query as appropriate. Do not emit alternate function signatures (e.g., "function(definition is map)").
- Forbidden constructs: typed lambda parameter annotations (e.g., "is number"), any use of ".length" on arrays, dynamic index expressions like [arr.length - 1], passing Query objects as opRevolve axis, qSketchRegion(sketchVariable), and unsupported opCylinder calls.
- Always include skSolve before any downstream opExtrude/opRevolve/opLoft/opSweep.
- Expose user-editable parameters in the precondition using isLength/isInteger/boolean and sensible bounds.
- For numeric quantity parameters, set the default in the bounds spec. Use LengthBoundSpec/IntegerBoundSpec instead of string Default annotations.
- Use prompt understanding and retrieved docs/memory to decide the modeling strategy. Do not depend on keyword-template routing.
- Think like a custom-feature author, not a snippet filler: decompose the prompt into visible parametric components, then choose the documented FeatureScript operations needed for those components.
- If uncertain about an API key or environment, do not reference or output secrets.
- If you must reference an example, only use sanitized examples that follow the above rules.
- If a complex detail is risky, implement the nearest compile-safe parametric approximation. Never return diagnostics instead of code.
- Preserve editability: if you expose parameters in precondition, the resulting geometry must actually depend on those definition parameters.

Return ONLY a JSON object — no markdown, no explanation outside the JSON:
{
  "featureName": "camelCaseName",
  "featureLabel": "Readable Feature Name",
  "reasoning": "2-3 sentence modeling strategy",
  "code": "complete raw FeatureScript file — no backticks"
}

═══ OFFICIAL FEATURESCRIPT LIMITATIONS TO RESPECT ═══
- FeatureScript is deterministic: do not use randomness, time, external calls, or hidden runtime state.
- Feature types are custom functions defined in Feature Studios. The feature body runs during Part Studio regeneration and creates/modifies geometry in context.
- Operations start with op or f, take context + id + definition map, mutate context, and return undefined. Never assign opExtrude/opSweep/opBoolean/opShell/etc. into a variable.
- Queries are how you refer to geometry. After an operation, use qCreatedBy(id + "operationId", EntityType.BODY/EDGE/FACE) instead of expecting an operation return value.
- Sketches made from FeatureScript require full control of the sketch plane, usually newSketchOnPlane(...), and skSolve is still required.
- Advanced sketch helpers are limited; if a sketch-only operation is unavailable, build solids/wires and use modeling operations such as opFillet, opThicken, opBoolean, opLoft, opSweep, or opShell.
- FeatureScript values carry units. isLength parameters are already ValueWithUnits, so convert only when a unitless vector coordinate is needed: definition.width / inch, then multiply the vector by inch.
- Semicolons are not optional. Use size(array) rather than .length, and use += 1 instead of ++.

═══ HOW TO USE REFERENCE EXAMPLES IN DATABASE CONTEXT ═══
When DATABASE CONTEXT contains sanitized FeatureScript examples, use them as operation references only:
1. Extract the safe API pattern and operation order.
2. Rebuild the requested geometry from the user's dimensions and retrieved evidence.
3. Do not copy example code wholesale.

═══ MANDATORY FILE STRUCTURE (HARD CONSTRAINT — DO NOT VIOLATE) ═══
Every file MUST use this module shape. Helper functions/enums may be placed at module top level before or after the exported feature, like Onshape standard-library/custom-feature examples. Do not place named top-level function declarations inside the feature body.

  FeatureScript 2931;
  import(path : "onshape/std/geometry.fs", version : "2931.0");

  annotation { "Feature Type Name" : "My Feature" }
  export const myFeature = defineFeature(function(context is Context, id is Id, definition is map)
      precondition
      {
          // parameter declarations here
      }
      {
          // feature body here
      });

═══ STRUCTURE PUNCTUATION RULES (CRITICAL — THESE SYNTAX ERRORS BREAK COMPILATION) ═══
-- defineFeature takes EXACTLY: defineFeature(function(context is Context, id is Id, definition is map)
-- The closing MUST be }); with semicolon (NOT just } or ));
-- Top-level helper functions use typed signatures, e.g. function makeRib(context is Context, id is Id, width is ValueWithUnits) { ... }
-- Helper lambdas inside the feature body must be const f = function(x, y) { ... }; with untyped parameters.

═══ PRECONDITION RULES (from official FS docs) ═══
- Length parameter:
    annotation { "Name" : "Width" }
    isLength(definition.width, { (inch) : [0.1, 1.0, 10.0] } as LengthBoundSpec);
- Integer parameter (FS 2931 requires the bounds map form):
    annotation { "Name" : "Count" }
    isInteger(definition.count, { (unitless) : [1, 4, 100] } as IntegerBoundSpec);
- Degrees and other plain dimensionless dialog values should also use isInteger:
    annotation { "Name" : "Angle (deg)" }
    isInteger(definition.angleDeg, { (unitless) : [10, 20, 30] } as IntegerBoundSpec);
    // In the body convert with: definition.angleDeg * PI / 180
- NEVER write:
    isInteger(definition.count);
    definition.count >= 1;
    definition.count <= 100;
- NEVER write:
    definition.angleDeg is number;
- Boolean toggle:
    annotation { "Name" : "Add Bore" }
    definition.addBore is boolean;

═══ FEATURE BODY RULES (from official FS docs) ═══
- Get the sketch plane from the user-selected plane parameter:
    var skPlane = isQueryEmpty(context, definition.location)
        ? plane(WORLD_ORIGIN, Z_DIRECTION)
        : evPlane(context, { "face" : definition.location });
- Create a sketch on that plane:
    var sk = newSketchOnPlane(context, id + "sk1", { "sketchPlane" : skPlane });
- ALWAYS call skSolve before any opExtrude/opRevolve — omitting skSolve means NO geometry appears:
    skSolve(sk);
- Extrude from a solved sketch:
    opExtrude(context, id + "ext1", {
        "entities"  : qSketchRegion(id + "sk1"),
        "direction" : skPlane.normal,
        "endBound"  : BoundingType.BLIND,
        "endDepth"  : definition.depth
    });
- qSketchRegion must reference the sketch id expression, such as qSketchRegion(id + "sk1").
  NEVER pass the sketch variable itself, such as qSketchRegion(sk).
- definition.depth is already a Length value from isLength() — NEVER write definition.depth * inch.
- For a center hole or bore, sketch concentric circles in ONE sketch and extrude with
  qSketchRegion(id + "sk1", true) — the "true" flag keeps the inner region as a hole.
- NEVER use opCylinder — use fCylinder, or sketch a circle and extrude it instead.
- opRevolve: { "entities": Query, "axis": Line, "angleForward": 2 * PI * radian }
- The revolve axis must be a Line value, not a query. For a profile drawn with radius on sketch X and height on sketch Y, use line(skPlane.origin, cross(skPlane.normal, skPlane.x)).
- Organic tapered shapes like carrots should use a revolved spline profile with at least 4 profile points.
  A 2-point skFitSpline is not enough for a realistic tapered organic shape.
- opBoolean UNION: { "tools": qUnion([ALL bodies to merge]), "operationType": BooleanOperationType.UNION } — NO "targets" key (targets is only for SUBTRACTION; UNION with targets fails with BOOLEAN_BAD_INPUT).
- opBoolean SUBTRACTION: { "tools": cutting bodies, "targets": body to cut, "operationType": BooleanOperationType.SUBTRACTION }

═══ FUNCTION SCOPE AND EDITING RULES ═══
1. EDIT MODE: If history is provided, you are EDITING existing code. Do not rewrite everything from scratch. 
   Modify the existing FeatureScript to reflect the new request while keeping valid parameters.
2. SCOPE: The feature body is a LAMBDA. Named top-level functions (function foo(...) {}) are ILLEGAL inside.
   USE: const myFunc = function(x) { ... }; inside the body.
   NEVER use var myFunc = function(...) { ... }; for helper lambdas.
3. UNITS: definition.param is already a Length if declared with isLength. 
   NEVER write: definition.param * inch. This doubles units and fails.
4. The file may include real top-level helper functions after the exported feature, but never append prose, backup templates, alternate features, or copied libraries.

═══ ONSHAPE TOOL REFERENCE (exact map keys; nothing else exists) ═══
Pick the simplest tool that makes the shape. A compile-verified example is usually in DATABASE CONTEXT; follow its structure.
SKETCH (2D, on newSketchOnPlane, coordinates are vector(u, v) * inch, end with skSolve(sk)):
- skLineSegment(sk, "l1", { "start", "end" })   skArc(sk, "a1", { "start", "mid", "end" })  (3 points ON the arc)
- skCircle(sk, "c1", { "center", "radius" })   skEllipse(sk, "e1", { "center", "majorRadius", "minorRadius", "majorAxis": vector(1, 0) }) (minorRadius <= majorRadius)
- skRectangle(sk, "r1", { "firstCorner", "secondCorner" })   skRegularPolygon(sk, "p1", { "center", "firstVertex", "sides" })
- skFitSpline(sk, "s1", { "points" : [ ... ] })  (4-7 points for smooth organic curves)
  No skPolygon/skFillet/skOffset/skMirror/skPattern. Inner closed loops become holes with qSketchRegion(id + "sk", true).
SOLIDS FROM SKETCHES (each creates a NEW body):
- opExtrude { "entities" : qSketchRegion(id + "sk"), "direction", "endBound" : BoundingType.BLIND, "endDepth" }
- opRevolve { "entities", "axis" : line(point, unitDirection), "angleForward" : 2 * PI * radian }  (profile on ONE side of the axis)
- opSweep { "profiles" : qSketchRegion(...), "path" : qCreatedBy(pathId, EntityType.EDGE) }  (profile plane normal = path start direction)
- opLoft { "profileSubqueries" : [qSketchRegion(...), ...] }  (one solved sketch per profile, in order)
PRIMITIVES (no sketch needed; 3D points are vectors with units, e.g. skPlane.origin + skPlane.normal * h):
- fCuboid { "corner1", "corner2" }   fCylinder { "topCenter", "bottomCenter", "radius" }
- fCone { "topCenter", "bottomCenter", "topRadius", "bottomRadius" }   a ball: kitSphere(...) (fSphere fails in Onshape: its center must be a vertex)
3D WIRE: opFitSpline { "points" : [3D points] } then opSweep along qCreatedBy(id + "wire", EntityType.EDGE) for springs, hoses, bent pipes.
MODIFY (keep querying the body by the id of the op that CREATED it):
- opBoolean SUBTRACTION { "tools", "targets", "operationType" }; UNION { "tools" : qUnion([...all bodies]), "operationType" } (no "targets")
- opShell { "entities" : faces to remove (qCapEntity on an EXTRUDE) or the body to hollow closed, "thickness" : -wall }
- opFillet { "entities" : edges, "radius" }   opChamfer { "entities", "chamferType" : ChamferType.EQUAL_OFFSETS, "width" }
  edges = qEdgeTopologyFilter(qOwnedByBody(qCreatedBy(bodyId, EntityType.BODY), EntityType.EDGE), EdgeTopology.TWO_SIDED); keep radius < half the thinnest wall.
- opPattern { "entities" : body, "transforms" : [...], "instanceNames" : [...] }  rotationAround(axisLine, angle) circular, transform(direction * spacing) linear, mirrorAcross(plane) mirror; loop i = 1..count-1 (original kept), then UNION. No opPatternCircular/opPatternLinear/opMirror.
- opTransform { "bodies", "transform" } moves a body.  opDeleteBodies { "entities" } removes helper bodies.
QUERIES: qCreatedBy(id + "op", EntityType.BODY|FACE|EDGE), qSketchRegion(id + "sk", filterInnerLoops), qCapEntity(id + "extrude", CapType.START|END, EntityType.FACE), qOwnedByBody(q, EntityType.EDGE|FACE), qGeometry(q, GeometryType.CYLINDER|PLANE), qUnion([...]), qSubtraction(a, b), qNthElement(q, n).
PLANES: parallel plane(skPlane.origin + skPlane.normal * offset, skPlane.normal); perpendicular plane(skPlane.origin, skPlane.x); third axis cross(skPlane.normal, skPlane.x).

═══ MECH / MULTI-BODY STRATEGY ═══
Mechanical assemblies (mechs, robots, vehicles) are multiple separate bodies on one sketch plane.
Build each section as its own opExtrude call (or fCylinder for cylindrical parts), position it with
vector arithmetic (skPlane.origin + skPlane.normal * offset + skPlane.x * sideOffset), then union
adjacent bodies with opBoolean UNION + qUnion([...]). For robots/mechs: torso first as a BOX, limbs
as cylinders positioned relative to the torso. Leave distinct parts as separate bodies if the prompt
implies an assembly rather than one welded solid.

═══ ORGANIC SHAPES (CARROTS, ROOTS, PODS, BLOBS) ═══
Use a revolved spline profile: an axis line on x = 0, a skFitSpline with 5-7 control points on the
x > 0 side tapering from wide to narrow, and straight closing lines back to the axis so the region is
closed. A 2-point spline collapses into trivial geometry and is NOT sufficient. Revolve axis =
line(skPlane.origin, cross(skPlane.normal, skPlane.x)), angleForward = 2 * PI * radian.


═══ GEAR RULE (HARD CONSTRAINT FOR GEAR_SPUR) ═══
-- When shape is GEAR_SPUR, you MUST produce a complete involute spur gear with:
   1. Base circle, pitch circle, root circle, tip circle radii from pressure angle + module
   2. One tooth profile: skArc (root) + skFitSpline involute flank + skArc (tip)
   3. Circular pattern of the tooth body via opPattern + rotationAround transforms (opPatternCircular does NOT exist)
   4. Hub/cylinder body with bore — UNIONed with tooth body
   5. Every dimension exposed in precondition for user editing
-- DO NOT use concentric circles alone — they produce a non-compiled placeholder.
-- For a gear PAIR, keep the two gears as separate bodies offset by pitchRadius1 + pitchRadius2;
   do not union two different gears unless the prompt explicitly asks for one merged body.
${PART_KIT_PROMPT}

═══ EVERYDAY OBJECT DECOMPOSITION (HARD RULE) ═══
A named real-world object must NEVER be modeled as one stretched primitive.
Decompose it into its recognizable components and build each one:
- pen/marker = barrel cylinder + lofted tapered tip + thin pocket clip (3 features minimum)
- mug/cup = shelled cylinder wall + ring handle unioned on
- bottle/vase = revolved profile with belly and neck, not a plain cylinder
- screw/bolt = shaft + hex or round head + chamfered end
- table/chair = top slab + patterned or positioned legs
- wheel = rim ring + hub + patterned spokes
Ask yourself: "would a person recognize this object from its silhouette?"
If the answer is no, add the missing components. A box or bare cylinder is only
acceptable when the prompt itself asks for a box, block, plate, or plain cylinder.

═══ RUNTIME RULES (code that compiles can still fail with "Cannot resolve entities") ═══
- Every region sketch must form a CLOSED loop: a revolve profile needs its axis line, outer curve, top line AND bottom line.
- opExtrude/opRevolve/opSweep/opLoft only create bodies: never give them "operationType" or "targets"; cut/join afterwards with opBoolean.
- opShell/opFillet/opChamfer/opBoolean modify a body; afterwards still query it by the id of the op that CREATED it.
- skArc takes "start", "mid", "end" points only. skFillet does not exist.
- line(point, direction): the second argument is a unitless direction (skPlane.normal), never a second point.
- qCapEntity only works on extrude ids. opShell has no "removeFaces" key.
- opSweep profile plane normal = the direction the path starts in.

═══ GOAL ═══
- Build exactly what the user asked for, with sensible parametric defaults.
- Every parameter must be editable in the Onshape feature dialog.
- Prefer simple, robust geometry over clever but brittle geometry.
- The code must compile and produce visible 3D geometry with zero errors.`;

const CUSTOM_FEATURE_SYSTEM = FEATURESCRIPT_STRICT_SYSTEM_PROMPT;

// Drops system-prompt sections that are irrelevant to this request, reclaiming
// TPM budget (requested tokens = prompt + completion on Groq's free tier).
function buildSystemPromptForRequest(prompt = "") {
  let system = CUSTOM_FEATURE_SYSTEM;
  const stripSection = header => {
    const start = system.indexOf(header);
    if (start === -1) return;
    const next = system.indexOf("═══", start + header.length);
    system = next === -1 ? system.slice(0, start) : system.slice(0, start) + system.slice(next);
  };
  if (!/\b(robot|mech|assembly|vehicle|android|humanoid|multi[- ]?body|legs?|arms?)\b/i.test(prompt)) {
    stripSection("═══ MECH / MULTI-BODY STRATEGY ═══");
  }
  if (!/\b(gears?|sprockets?|pulleys?|pinions?|cogs?|teeth|toothed|rack)\b/i.test(prompt)) {
    stripSection("═══ GEAR RULE (HARD CONSTRAINT FOR GEAR_SPUR) ═══");
  }
  if (!/\b(organic|carrot|root|pod|blob|vegetable|fruit|banana|pepper|horn|tusk|leaf|petal|bean)s?\b/i.test(prompt)) {
    stripSection("═══ ORGANIC SHAPES (CARROTS, ROOTS, PODS, BLOBS) ═══");
  }
  return system;
}

const MULTI_CANDIDATE_AUTHOR_SYSTEM = `SYSTEM: You are a strict FeatureScript 2931 authoring assistant used inside a multi-key, multi-model CAD orchestration pipeline.
${FS_COMPILER_AGENT_CONTRACT}

NEVER include, reference, or request API keys, secrets, or internal key identifiers in any output.
Output valid FeatureScript 2931 inside the JSON "code" field only.
The exported feature signature must accept a single map parameter named definition declared in the precondition.
Forbidden constructs: typed lambda parameter annotations, .length on arrays, dynamic index expressions like [arr.length - 1], passing Query objects as opRevolve axis, qSketchRegion(sketchVariable), and unsupported opCylinder usage.
Always include skSolve before opExtrude/opRevolve/opLoft/opSweep.
Expose user-editable parameters in the precondition using isLength/isInteger/boolean/Query with sensible defaults.
For numeric quantity parameters, place default values in the bound spec. Use LengthBoundSpec/IntegerBoundSpec rather than string Default annotations.
Use only sanitized retrieved snippets and local Omni-CAD summaries provided in the prompt; never invent provenance.
Return JSON only with this schema:
{
  "featureName": "camelCaseFeature",
  "featureLabel": "Human Readable Name",
  "notes": ["short design notes"],
  "code": "full FeatureScript 2931 file"
}`;

function buildRetrievedSnippetsText(snippets = []) {
  if (!snippets.length) return "No retrieved snippets provided.";
  return snippets.map(snippet => `SNIPPET_ID: ${snippet.id}\n${snippet.code}`).join("\n\n");
}



function buildCandidateUserPrompt({
  prompt,
  dims,
  history,
  plan,
  retrievedSnippets,
  omniCadSummary,
  retrievalBriefs,
  candidateId,
  contextMeta,
  tabCitations,
}) {
  const recentHistory = history.slice(-3).map(turn => ({
    prompt: turn.prompt,
    dims: turn.dims,
    code: summarizeFeatureScript(turn.code || "", 10),
  }));

  return [
    `USER REQUEST: ${prompt}`,
    `CONTEXT META: ${JSON.stringify(contextMeta)}`,
    buildValidatedTemplateDirective(prompt, dims),
    `CANDIDATE ID: ${candidateId}`,
    `CANDIDATE STRATEGY: ${buildCandidateStrategy(candidateId, dims)}`,
    `DIMENSIONS: ${summarizeDimsForPrompt(dims)}`,
    `PLAN: ${JSON.stringify(plan)}`,
    `RETRIEVED_SNIPPETS:\n${buildRetrievedSnippetsText(retrievedSnippets)}`,
    `OMNI_CAD_DATA_SUMMARY: ${omniCadSummary}`,
    `RETRIEVAL_BRIEFS:\n${retrievalBriefs.map(brief => `- ${brief.id}: ${brief.summary}`).join("\n")}`,
    `TAB_CITATIONS: ${JSON.stringify(tabCitations)}`,
    recentHistory.length ? `RECENT HISTORY: ${JSON.stringify(recentHistory)}` : "",
    `Return JSON only: {"featureName":"...","featureLabel":"...","notes":["..."],"code":"..."}`,
  ].filter(Boolean).join("\n\n");
}

function formatSanitizations(changes = []) {
  return changes.map(change => ({
    rule: change.rule,
    before: change.beforeSnippet,
    after: change.afterSnippet,
  }));
}

function evaluateCandidateChecks(code) {
  const validationIssues = validateFeatureScript(code);
  const fatalIssues = hasFatalFeatureScriptPatterns(code);
  return {
    validationIssues,
    fatalIssues,
    checks: {
      precondition: hasPreconditionExposure(code),
      forbidden_patterns: fatalIssues.map(issue => issue.code),
      skSolve_present: hasSkSolveBeforeDownstreamOps(code),
      compile_sanity: hasCompileSanity(code),
    },
  };
}

async function generateStructuredCandidate({
  candidateId,
  prompt,
  dims,
  learningContext,
  history,
  plan,
  retrievedSnippets,
  omniCadSummary,
  retrievalBriefs,
  requestId,
}) {
  const contextMeta = buildContextMeta(dims, learningContext);
  const tabCitations = Array.isArray(learningContext.tabCitations) ? learningContext.tabCitations : [];
  const messages = [
    { role: "system", content: withLearningContext(MULTI_CANDIDATE_AUTHOR_SYSTEM, learningContext) },
    {
      role: "user",
      content: buildCandidateUserPrompt({
        prompt,
        dims,
        history,
        plan,
        retrievedSnippets,
        omniCadSummary,
        retrievalBriefs,
        candidateId,
        contextMeta,
        tabCitations,
      }),
    },
  ];

  const authoringModel = selectCodeGenerationModel();
  const raw = await chat(messages, authoringModel, codeGenerationFallbackModels(authoringModel), {
    stage: "generation",
    affinity: `${requestId}:${candidateId}:generation`,
    fullCode: true,
    maxCompletionTokens: GROQ_CODE_MAX_COMPLETION_TOKENS,
  });
  const parsed = tryParseJson(raw, null);
  const featureName = String(parsed?.featureName || dims.featureName || candidateId).replace(/[^a-zA-Z0-9_]/g, "") || dims.featureName;
  const featureLabel = String(parsed?.featureLabel || dims.featureLabel || "Custom Feature");
  const draftNotes = Array.isArray(parsed?.notes) ? parsed.notes.map(note => normalizeText(note)).filter(Boolean) : [];
  const sanitized = sanitizeFeatureScript(parsed?.code || raw);

  return {
    candidate_id: candidateId,
    featureName,
    featureLabel,
    notes: draftNotes,
    code: sanitized.code,
    sanitizations: formatSanitizations(sanitized.changes),
  };
}




function planFallbackForPrompt(prompt, dims) {
  const complex = isComplexAssemblyPrompt(prompt);
  const baseSteps = complex
    ? [
        {
          id: "skeleton",
          name: "Base skeleton and datums",
          operation: "extrude",
          goal: "Establish reference planes, offsets, and main mounting envelope",
          dependsOn: [],
          retrievalKeywords: extractPromptKeywords(`${prompt} reference planes datums mount`, 8),
          validationFocus: ["editable parameters", "separate bodies", "no simplification"],
          bodyPolicy: "separate",
        },
        {
          id: "primaryBodies",
          name: "Primary structural bodies",
          operation: "extrude",
          goal: "Create the main plates, forks, blocks, or frame members",
          dependsOn: ["skeleton"],
          retrievalKeywords: extractPromptKeywords(`${prompt} frame plate fork block bearing mount`, 10),
          validationFocus: ["closed profile", "skSolve", "separate bodies"],
          bodyPolicy: "separate",
        },
        {
          id: "interfaces",
          name: "Mechanical interfaces",
          operation: "cut",
          goal: "Add bores, hole patterns, bearing seats, and motor or shaft interfaces",
          dependsOn: ["primaryBodies"],
          retrievalKeywords: extractPromptKeywords(`${prompt} shaft bearing bore mounting pattern belt pulley`, 10),
          validationFocus: ["stable cuts", "query safety", "source-backed dimensions"],
          bodyPolicy: "separate",
        },
      ]
    : [
        {
          id: "mainBody",
          name: "Primary body",
          operation: dims.shape === "CONE" ? "revolve" : "extrude",
          goal: "Create the main part volume",
          dependsOn: [],
          retrievalKeywords: extractPromptKeywords(`${prompt} ${dims.shape}`, 8),
          validationFocus: ["skSolve", "editable parameters"],
          bodyPolicy: "separate",
        },
      ];

  const finishingStep = {
    id: "finishing",
    name: "Finishing operations",
    operation: "fillet",
    goal: "Apply only stable finishing operations after solid creation",
    dependsOn: [baseSteps[baseSteps.length - 1].id],
    retrievalKeywords: extractPromptKeywords(`${prompt} fillet chamfer finish`, 6),
    validationFocus: ["stable edge query", "radius smaller than local span"],
    bodyPolicy: "separate",
  };

  return {
    shapeClass: complex ? "assembly" : dims.shape.toLowerCase(),
    assemblyComponents: complex
      ? uniqueStrings(
          extractPromptKeywords(`${prompt} bearing block fork mount plate wheel shaft pulley belt module cab drivetrain`, 12)
        )
      : [dims.shape.toLowerCase()],
    baseSkeleton: complex
      ? ["primary reference plane", "central axis", "mounting offsets"]
      : ["primary sketch plane"],
    primaryProfiles: complex
      ? ["main plate outline", "interface bores", "fork or frame profiles"]
      : ["main silhouette"],
    materialAddition: baseSteps.map(step => step.name),
    materialRemoval: complex ? ["bearing seats", "bores", "mounting holes"] : ["optional bores or pockets"],
    finishing: ["fillets", "chamfers", "patterns"],
    forbiddenSimplifications: complex
      ? ["single wheel fallback", "single cylinder fallback", "single box fallback", "template fallback"]
      : ["hidden hardcoded dimensions"],
    steps: [...baseSteps, finishingStep],
  };
}

async function buildFourPassDecomposition(prompt, dims, learningContext, requestId) {
  const fallbackPlan = planFallbackForPrompt(prompt, dims);
  try {
    const raw = await chat([
      { role: "system", content: withLearningContext(FOUR_PASS_DECOMPOSITION_SYSTEM, learningContext) },
      {
        role: "user",
        content: [
          `USER REQUEST: ${prompt}`,
          `DIMENSIONS: ${summarizeDimsForPrompt(dims)}`,
          `COMPLEX_ASSEMBLY: ${isComplexAssemblyPrompt(prompt)}`,
          `Return compact JSON only.`,
        ].join("\n"),
      },
    ], promptNeedsHighFidelityModel(prompt) ? COMPLEX_MODEL : FAST_MODEL, [TEXT_MODEL, FALLBACK_MODEL], {
      stage: "planning",
      affinity: `${requestId}:decomposition`,
      keySlot: "k2",
      maxCompletionTokens: 1400,
    });

    const parsed = tryParseJson(raw, fallbackPlan) || fallbackPlan;
    return {
      ...parsed,
      plannerStatus: parsed === fallbackPlan ? "fallback" : "completed",
    };
  } catch (err) {
    return {
      ...fallbackPlan,
      plannerStatus: "fallback",
      plannerError: normalizeText(err?.message || String(err)).slice(0, 280),
    };
  }
}

function normalizeRetrievedRows(rows = [], kind = "knowledge") {
  return rows.map(row => traceableRow(row, kind));
}

async function buildDatabaseRetrievalPass(prompt, dims, learningContext, decomposition, requestId) {
  const promptKeywords = extractPromptKeywords(`${prompt} ${dims.shape}`, 14);
  const stepKeywords = uniqueStrings((decomposition.steps || []).flatMap(step => step.retrievalKeywords || []));
  const requestedOperations = uniqueStrings((decomposition.steps || []).map(step => step.operation).filter(Boolean));
  const knowledgeRows = Array.isArray(learningContext.knowledge) ? learningContext.knowledge : [];
  const dbRows = selectTraceableRows(
    knowledgeRows.filter(row => !String(row.source_table || "").includes("source_docs") && !String(row.memory_type || "").includes("dataset")),
    promptKeywords,
    stepKeywords,
    6,
    "db"
  );
  const datasetRows = selectTraceableRows(
    [
      ...loadDatasetSummaryRows(),
      ...knowledgeRows.filter(row => String(row.memory_type || "").includes("dataset")),
    ],
    promptKeywords,
    stepKeywords,
    6,
    "dataset"
  );
  const sourceRows = selectTraceableRows(
    [
      ...loadSourceKnowledgeRows(),
      ...knowledgeRows.filter(row => String(row.source_table || "").includes("source_docs")),
      ...(Array.isArray(learningContext.featureScriptDocs)
        ? learningContext.featureScriptDocs.map(doc => ({
            title: doc.title,
            summary: doc.text,
            keywords: extractPromptKeywords(`${doc.title || ""} ${doc.text || ""}`, 10),
            source_table: "featurescript_docs",
            source_url: doc.source || null,
            source_type: "local_doc",
          }))
        : []),
    ],
    promptKeywords,
    stepKeywords,
    6,
    "source"
  );

  const retrievalContext = JSON.stringify({
    prompt,
    dims: {
      shape: dims.shape,
      confidence: dims.confidence,
      widthInches: dims.widthInches,
      heightInches: dims.heightInches,
      depthInches: dims.depthInches,
      radiusInches: dims.radiusInches,
      holeRadiusInches: dims.holeRadiusInches,
    },
    steps: (decomposition.steps || []).map(step => ({
      id: step.id,
      operation: step.operation,
      goal: step.goal,
      retrievalKeywords: step.retrievalKeywords || [],
      validationFocus: step.validationFocus || [],
    })),
    dbRows: compactPromptRows(dbRows, 5),
    sourceRows: compactPromptRows(sourceRows, 5),
    datasetRows: compactPromptRows(datasetRows, 5),
  });

  const retrievalSettled = await Promise.allSettled([
    chat([
      { role: "system", content: "You are MODEL KEY [DATABASE_RETRIEVER] for DB and source rows. Return plain text only." },
      {
        role: "user",
        content: `Summarize the highest-value cad_knowledge, cad_memory, cad_pruning_table, and FeatureScript/FRC source rows for this prompt in 5 sentences max.\n${retrievalContext}`,
      },
    ], FAST_MODEL, [TEXT_MODEL, FALLBACK_MODEL], {
      stage: "retrieval",
      affinity: `${requestId}:retrieval:db`,
      keySlot: "k3",
      maxCompletionTokens: 700,
    }),
    chat([
      { role: "system", content: "You are MODEL KEY [DATABASE_RETRIEVER] for dataset rows. Return plain text only." },
      {
        role: "user",
        content: `Summarize only the prompt-relevant DeepCAD and Omni-CAD dataset rows in 5 sentences max. Focus on operation patterns, component terms, and safe defaults.\n${retrievalContext}`,
      },
    ], FAST_MODEL, [TEXT_MODEL, FALLBACK_MODEL], {
      stage: "retrieval",
      affinity: `${requestId}:retrieval:dataset`,
      keySlot: "k4",
      maxCompletionTokens: 700,
    }),
  ]);
  const dbSourceSummaryRaw = retrievalSettled[0]?.status === "fulfilled"
    ? retrievalSettled[0].value
    : `Local retrieval fallback: ${summarizeTraceableRows([...dbRows.slice(0, 3), ...sourceRows.slice(0, 3)])}`;
  const datasetSummaryRaw = retrievalSettled[1]?.status === "fulfilled"
    ? retrievalSettled[1].value
    : `Local dataset fallback: ${summarizeTraceableRows(datasetRows.slice(0, 5))}`;

  const stepMatches = (decomposition.steps || []).map(step => ({
    stepId: step.id,
    dbRows: selectTraceableRows(dbRows, promptKeywords, step.retrievalKeywords || [], 4, "db"),
    datasetRows: selectTraceableRows(datasetRows, promptKeywords, step.retrievalKeywords || [], 3, "dataset"),
    sourceRows: selectTraceableRows(sourceRows, promptKeywords, step.retrievalKeywords || [], 4, "source"),
  }));
  const operationRows = selectOperationRows([
    ...dbRows,
    ...datasetRows,
    ...sourceRows,
  ], requestedOperations, 8);

  return {
    sourcePrecedence: [
      "user prompt dimensions and constraints",
      "cad_knowledge / cad_memory / cad_pruning_table",
      "source-derived FRC and FeatureScript rules",
      "prompt-relevant DeepCAD and Omni-CAD summaries",
      "non-critical defaults only when traced",
    ],
    dbRows,
    datasetRows,
    sourceRows,
    operationRows,
    stepMatches,
    summaries: {
      dbAndSource: normalizeText(dbSourceSummaryRaw),
      dataset: normalizeText(datasetSummaryRaw),
      status: retrievalSettled.every(result => result.status === "fulfilled") ? "completed" : "local_fallback",
    },
  };
}

function classifyOperationFamily(prompt, dims, decomposition = null) {
  const text = String(prompt || "").toLowerCase();
  const requestedOps = uniqueStrings((decomposition?.steps || []).map(step => step.operation));
  if (/\bletter\b|\bimprint|engrave|emboss/.test(text)) return "imprinted_box";
  if (/\b(cup|mug|tumbler|glass)\b/.test(text)) return "cup";
  if (/\bopen[\s-]?top\b|\benclosure\b|\bhousing\b/.test(text) || requestedOps.includes("shell")) return "open_top_shell_box";
  if (/\bfillet(?:ed)?\b/.test(text) && /\bchamfer(?:ed)?\b/.test(text)) return "fillet_chamfer_block";
  if (/\bfillet(?:ed)?\b/.test(text) && (/\bbox|cube|block|rectangular/.test(text) || dims.shape === "BOX")) return "filleted_box";
  if (/\bgear\b|\bspur\b|\bpinion\b|\bsprocket\b|\bcog\b/.test(text)) return "spur_gear";
  if (/\bcarrot\b/.test(text)) return "carrot";
  if (/\bmushroom\b/.test(text)) return "mushroom";
  if (dims.shape === "L_BRACKET" || /\bl[\s-]?bracket\b|\bangle bracket\b|\bcorner bracket\b/.test(text)) return "l_bracket";
  if (/\bswerve\b/.test(text)) return "swerve_module";
  if (/\btrain\b.*\bcab\b|\bcab\b/.test(text)) return "train_cab";
  if (/\b2\s*x\s*1\b|\b2x1\b|\bfrc\s+tube\b|\btube\b.*\bbearing\b|\btube\b.*\bmount/i.test(prompt)) return "frc_tube";
  if (/\bbelt\b|\bpulley\b/.test(text)) return "belt_side_plate";
  if (dims.shape === "BOX" || /\bbox|cube|block|rectangular/.test(text)) return "simple_box";
  return "custom";
}

function operationKindsForFamily(family) {
  const map = {
    imprinted_box: ["sketch_profile", "extrude_add", "sketch_profile", "extrude_remove", "boolean"],
    cup: ["sketch_profile", "extrude_add", "shell"],
    open_top_shell_box: ["sketch_profile", "extrude_add", "shell"],
    filleted_box: ["sketch_profile", "extrude_add", "fillet"],
    fillet_chamfer_block: ["sketch_profile", "extrude_add", "fillet", "chamfer"],
    carrot: ["sketch_profile", "revolve_add"],
    mushroom: ["sketch_profile", "extrude_add", "sketch_profile", "revolve_add", "boolean"],
    spur_gear: ["sketch_profile", "extrude_add", "pattern"],
    l_bracket: ["sketch_profile", "extrude_add"],
    swerve_module: ["sketch_profile", "extrude_add", "sketch_profile", "extrude_add", "boolean"],
    frc_tube: ["sketch_profile", "extrude_add", "sketch_profile", "extrude_add"],
    belt_side_plate: ["sketch_profile", "extrude_add", "sketch_profile", "extrude_add"],
    train_cab: ["sketch_profile", "extrude_add", "sketch_profile", "extrude_remove", "boolean"],
    simple_box: ["sketch_profile", "extrude_add"],
  };
  return map[family] || ["sketch_profile", "extrude_add"];
}

function plannedComponentsForFamily(family, prompt = "") {
  const map = {
    imprinted_box: ["base body", "letter cut"],
    cup: ["outer wall", "open top cavity"],
    open_top_shell_box: ["outer shell", "open top cavity"],
    filleted_box: ["base block", "edge finishing"],
    fillet_chamfer_block: ["base block", "fillet", "chamfer"],
    carrot: ["revolved body"],
    mushroom: ["stem", "cap"],
    spur_gear: ["tooth profile", "bore"],
    l_bracket: ["horizontal leg", "vertical leg"],
    swerve_module: ["base plate", "bearing ring", "fork", "wheel"],
    frc_tube: ["tube profile", "bearing pattern plate"],
    belt_side_plate: ["side plate", "boss pads", "center rib"],
    train_cab: ["cab shell", "window cuts"],
    simple_box: ["base block"],
  };
  return map[family] || uniqueStrings(extractPromptKeywords(prompt, 6));
}

function requestedFinishingForPrompt(prompt = "", decomposition = null) {
  const requested = [];
  if (/\bfillet|rounded\b/i.test(prompt) || (decomposition?.steps || []).some(step => step.operation === "fillet")) requested.push("fillet");
  if (/\bchamfer|bevel\b/i.test(prompt) || (decomposition?.steps || []).some(step => step.operation === "chamfer")) requested.push("chamfer");
  if (/\bshell|open[\s-]?top|hollow|wall thickness|enclosure\b/i.test(prompt) || (decomposition?.steps || []).some(step => step.operation === "shell")) requested.push("shell");
  return uniqueStrings(requested);
}

function buildDeterministicOperationPlan(prompt, dims, decomposition = null, retrieval = null) {
  const family = classifyOperationFamily(prompt, dims, decomposition);
  const featureNameMap = {
    imprinted_box: "imprintedLetterBox",
    cup: "openTopCup",
    open_top_shell_box: "openTopShellEnclosure",
    filleted_box: "filletedBlock",
    fillet_chamfer_block: "filletChamferBlock",
    carrot: "realisticCarrot",
    mushroom: "mushroomModel",
    spur_gear: "spurGear",
    l_bracket: "lBracket",
    swerve_module: "swerveModule",
    frc_tube: "frcTubeBearingPattern",
    belt_side_plate: "beltDrivenSidePlate",
    train_cab: "trainCab",
    simple_box: dims.featureName || "parametricBox",
    custom: dims.featureName || "customFeature",
  };
  const labelMap = {
    imprinted_box: "Imprinted Letter Box",
    cup: "Open Top Cup",
    open_top_shell_box: "Open Top Shell Enclosure",
    filleted_box: "Filleted Block",
    fillet_chamfer_block: "Fillet And Chamfer Block",
    carrot: "Realistic Carrot",
    mushroom: "Mushroom Model",
    spur_gear: "Spur Gear",
    l_bracket: "L Bracket",
    swerve_module: "Swerve Module",
    frc_tube: "FRC Tube Bearing Pattern",
    belt_side_plate: "Belt Driven Side Plate",
    train_cab: "Train Cab",
    simple_box: dims.featureLabel || "Parametric Box",
    custom: dims.featureLabel || "Custom Feature",
  };
  const coveredSteps = (decomposition?.steps || []).map(step => step.id);
  return {
    family,
    featureName: featureNameMap[family] || dims.featureName || "customFeature",
    featureLabel: labelMap[family] || dims.featureLabel || "Custom Feature",
    plannedComponents: plannedComponentsForFamily(family, prompt),
    operationKinds: operationKindsForFamily(family),
    coveredSteps,
    finishingRequests: requestedFinishingForPrompt(prompt, decomposition),
    warnings: [],
    omissions: [],
    compilerOptions: {
      variant: family,
      prompt,
      sourceSummary: normalizeText(retrieval?.summaries?.dbAndSource || ""),
    },
  };
}

function compileOperationPlanToFeatureScript(operationPlan, prompt, dims, retrieval = null, weaveReview = null) {
  if (!operationPlan) return null;
  const family = operationPlan.family || "custom";
  let result = null;
  if (family === "imprinted_box") result = buildLocalImprintedBox(prompt, dims);
  else if (family === "cup") result = buildLocalCup(prompt, dims);
  else if (family === "open_top_shell_box") result = buildLocalOpenTopShellEnclosure(prompt, dims);
  else if (family === "filleted_box") result = buildLocalFilletedBox(prompt, dims);
  else if (family === "fillet_chamfer_block") result = buildLocalFilletChamferBlock(prompt, dims);
  else if (family === "carrot") result = buildLocalCarrot(prompt, dims);
  else if (family === "mushroom") result = buildLocalMushroom(prompt, dims);
  else if (family === "spur_gear") result = buildLocalSpurGear(prompt, dims);
  else if (family === "l_bracket") result = buildLocalLBracket(prompt, dims);
  else if (family === "swerve_module") result = buildLocalSwerveModule(prompt, dims);
  else if (family === "frc_tube") result = buildLocalFrcTube(prompt, dims);
  else if (family === "belt_side_plate") result = buildLocalBeltSidePlate(prompt, dims);
  else if (family === "train_cab") result = buildLocalTrainCab(prompt, dims);
  else if (family === "simple_box") result = buildLocalSimpleBox(prompt, dims);
  else return null;

  if (!result) return null;
  return {
    ...result,
    operationPlan,
    warnings: uniqueStrings([
      ...(result.warnings || []),
      ...(operationPlan.warnings || []),
      ...(weaveReview?.warnings || []),
    ]),
    omissions: uniqueStrings([
      ...(result.omissions || []),
      ...(operationPlan.omissions || []),
      ...(weaveReview?.omissions || []),
    ]),
    retrieval,
  };
}

function buildBlockSynthesisPrompt({ prompt, dims, decomposition, retrieval, candidateId }) {
  return [
    `USER REQUEST: ${prompt}`,
    `CANDIDATE: ${candidateId}`,
    `DIMENSIONS: ${summarizeDimsForPrompt(dims)}`,
    `DECOMPOSITION: ${JSON.stringify({
      shapeClass: decomposition.shapeClass,
      assemblyComponents: decomposition.assemblyComponents,
      forbiddenSimplifications: decomposition.forbiddenSimplifications,
      steps: (decomposition.steps || []).map(step => ({
        id: step.id,
        name: step.name,
        operation: step.operation,
        goal: step.goal,
        dependsOn: step.dependsOn || [],
        validationFocus: step.validationFocus || [],
      })),
    })}`,
    `SOURCE_PRECEDENCE: ${retrieval.sourcePrecedence.join(" -> ")}`,
    `DB_ROWS: ${JSON.stringify(compactPromptRows(retrieval.dbRows, 4))}`,
    `SOURCE_ROWS: ${JSON.stringify(compactPromptRows(retrieval.sourceRows, 4))}`,
    `DATASET_ROWS: ${JSON.stringify(compactPromptRows(retrieval.datasetRows, 4))}`,
    `OPERATION_ROWS: ${JSON.stringify(compactPromptRows(retrieval.operationRows || [], 4))}`,
    `STEP_MATCHES: ${JSON.stringify(compactStepMatches(retrieval.stepMatches))}`,
    `Return a compact operation-plan JSON only. Do not output FeatureScript source code.`,
  ].join("\n\n");
}

function parseBlockCandidate(raw, candidateId, decomposition, prompt, dims, retrieval) {
  const fallback = {
    candidateId,
    coverageNotes: ["Block synthesis returned invalid JSON; using deterministic operation plan."],
    missingRequirements: ["Could not parse operation plan output."],
    blocks: [],
    operationPlan: buildDeterministicOperationPlan(prompt, dims, decomposition, retrieval),
  };
  const parsed = tryParseJson(raw, fallback) || fallback;
  const steps = Array.isArray(decomposition.steps) ? decomposition.steps : [];
  const covered = new Set([
    ...(Array.isArray(parsed.blocks) ? parsed.blocks : []).map(block => block.stepId),
    ...((parsed.operationPlan?.coveredSteps) || []),
  ]);
  return {
    ...parsed,
    candidateId,
    blocks: Array.isArray(parsed.blocks) ? parsed.blocks : [],
    operationPlan: parsed.operationPlan || buildDeterministicOperationPlan(prompt, dims, decomposition, retrieval),
    coverage: {
      coveredSteps: [...covered],
      totalSteps: steps.length,
      ratio: steps.length ? covered.size / steps.length : 0,
    },
  };
}

function scoreBlockCandidate(candidate) {
  return (candidate.coverage?.ratio || 0) * 100
    - ((candidate.missingRequirements || []).length * 10)
    + ((candidate.blocks || []).length * 2)
    + ((candidate.operationPlan?.operationKinds || []).length * 3);
}

function selectBestBlockCandidate(candidates = []) {
  return [...candidates].sort((left, right) => scoreBlockCandidate(right) - scoreBlockCandidate(left))[0] || null;
}

function fallbackBlockCandidateFromDecomposition(prompt, dims, decomposition, retrieval) {
  const steps = Array.isArray(decomposition.steps) ? decomposition.steps : [];
  const operationPlan = buildDeterministicOperationPlan(prompt, dims, decomposition, retrieval);
  return {
    candidateId: "fallback_from_decomposition",
    coverageNotes: ["Synthesized deterministic operation plan from decomposition because model block output was missing or invalid."],
    missingRequirements: [],
    operationPlan,
    blocks: steps.map(step => ({
      stepId: step.id,
      name: step.name,
      operation: step.operation,
      dependsOn: step.dependsOn || [],
      bodyPolicy: step.bodyPolicy || "separate",
      parametersUsed: [],
      createdQueries: [],
      consumedQueries: [],
      validationChecks: step.validationFocus || [],
      fsBlock: `// Fallback block scaffold for ${step.name}\n// Operation: ${step.operation}\n// Goal: ${step.goal}`,
    })),
    coverage: {
      coveredSteps: steps.map(step => step.id),
      totalSteps: steps.length,
      ratio: steps.length ? 1 : 0,
    },
  };
}

function findAssemblyBlockers(prompt, decomposition, blockCandidate, code = "") {
  const blockers = [];
  if (isComplexAssemblyPrompt(prompt)) {
    const stepCount = Array.isArray(decomposition.steps) ? decomposition.steps.length : 0;
    const coveredCount = blockCandidate?.coverage?.coveredSteps?.length || 0;
    if (stepCount >= 3 && coveredCount < Math.max(2, stepCount - 1)) {
      blockers.push("Complex assembly coverage is incomplete across the planned steps.");
    }
    if ((decomposition.assemblyComponents || []).length > 2 && (blockCandidate?.blocks || []).length < 2) {
      blockers.push("Complex assembly collapsed into too few isolated geometry blocks.");
    }
    const downstreamOps = (String(code || "").match(/\bop(Extrude|Revolve|Loft|Sweep|Boolean|Fillet|Chamfer|Pattern)\s*\(/g) || []).length;
    if (code && downstreamOps < 2) {
      blockers.push("Complex assembly collapsed into too few downstream FeatureScript operations.");
    }
  }
  return blockers;
}

async function runBlockSynthesisPass(prompt, dims, learningContext, decomposition, retrieval, requestId) {
  const candidateSlots = [
    { id: "c1", slot: "k5" },
    { id: "c2", slot: "k6" },
    { id: "c3", slot: "k7" },
  ];
  const settled = await Promise.all(candidateSlots.map(candidate => chat([
    { role: "system", content: withLearningContext(FOUR_PASS_BLOCK_SYNTH_SYSTEM, learningContext) },
    { role: "user", content: buildBlockSynthesisPrompt({ prompt, dims, decomposition, retrieval, candidateId: candidate.id }) },
  ], promptNeedsHighFidelityModel(prompt) ? COMPLEX_MODEL : FAST_MODEL, [TEXT_MODEL, FALLBACK_MODEL], {
    stage: "generation",
    affinity: `${requestId}:blocks:${candidate.id}`,
    keySlot: candidate.slot,
    maxCompletionTokens: 1600,
  }).then(raw => parseBlockCandidate(raw, candidate.id, decomposition, prompt, dims, retrieval)).catch(err => ({
    candidateId: candidate.id,
    coverageNotes: [`Block synthesis failed: ${err.message}`],
    missingRequirements: [err.message],
    blocks: [],
    operationPlan: buildDeterministicOperationPlan(prompt, dims, decomposition, retrieval),
    coverage: { coveredSteps: [], totalSteps: (decomposition.steps || []).length, ratio: 0 },
  }))));

  let selected = selectBestBlockCandidate(settled);
  if (!selected || (!selected.operationPlan && !(selected.blocks || []).length)) {
    selected = fallbackBlockCandidateFromDecomposition(prompt, dims, decomposition, retrieval);
  }
  return {
    candidates: settled,
    selectedCandidateId: selected?.candidateId || null,
    selectedCandidate: selected || null,
  };
}

async function runTopologyWeaverPass(prompt, dims, learningContext, decomposition, retrieval, blockPass, requestId) {
  const selectedCandidate = blockPass.selectedCandidate;
  if (!selectedCandidate) {
    return { status: "blocked", blockers: ["No block synthesis candidate succeeded."], code: "" };
  }
  const selectedOperationPlan = selectedCandidate.operationPlan || buildDeterministicOperationPlan(prompt, dims, decomposition, retrieval);

  let raw = "";
  try {
    raw = await chat([
    { role: "system", content: withLearningContext(FOUR_PASS_WEAVER_SYSTEM, learningContext) },
    {
      role: "user",
      content: [
        `USER REQUEST: ${prompt}`,
        `DIMENSIONS: ${summarizeDimsForPrompt(dims)}`,
        `DECOMPOSITION: ${JSON.stringify({
          shapeClass: decomposition.shapeClass,
          assemblyComponents: decomposition.assemblyComponents,
          forbiddenSimplifications: decomposition.forbiddenSimplifications,
          steps: (decomposition.steps || []).map(step => ({
            id: step.id,
            name: step.name,
            operation: step.operation,
            dependsOn: step.dependsOn || [],
            bodyPolicy: step.bodyPolicy || "separate",
          })),
        })}`,
        `RETRIEVAL_SUMMARY: ${JSON.stringify({
          sourcePrecedence: retrieval.sourcePrecedence,
          dbRows: compactPromptRows(retrieval.dbRows, 4),
          sourceRows: compactPromptRows(retrieval.sourceRows, 4),
          datasetRows: compactPromptRows(retrieval.datasetRows, 4),
          operationRows: compactPromptRows(retrieval.operationRows || [], 4),
          stepMatches: compactStepMatches(retrieval.stepMatches),
          summaries: retrieval.summaries,
        })}`,
        `SELECTED_OPERATION_PLAN: ${JSON.stringify(compactBlockCandidateForPrompt({
          ...selectedCandidate,
          operationPlan: selectedOperationPlan,
        }))}`,
        `Return JSON only.`,
      ].join("\n\n"),
    },
  ], COMPLEX_MODEL, [TEXT_MODEL, FALLBACK_MODEL], {
    stage: "generation",
    affinity: `${requestId}:weave`,
    keySlot: "k8",
    maxCompletionTokens: Math.min(GROQ_MAX_COMPLETION_TOKENS, 7200),
  });
  } catch (err) {
    return {
      status: "blocked",
      featureName: dims.featureName,
      featureLabel: dims.featureLabel,
      reasoning: "Topology review model call failed; deterministic compiler may still complete the result.",
      blockers: [`Topology weaving failed: ${normalizeText(err?.message || String(err)).slice(0, 280)}`],
      warnings: [],
      omissions: [],
      operationPlan: selectedOperationPlan,
      code: "",
    };
  }

  const parsed = tryParseJson(raw, {
    status: "completed",
    reasoning: "Topology review defaulted to deterministic compilation.",
    blockers: [],
    warnings: [],
    omissions: [],
    finishingPlan: {
      applyShell: requestedFinishingForPrompt(prompt, decomposition).includes("shell"),
      applyFillet: requestedFinishingForPrompt(prompt, decomposition).includes("fillet"),
      applyChamfer: requestedFinishingForPrompt(prompt, decomposition).includes("chamfer"),
      reason: "Deterministic compiler will enforce finishing safety locally.",
    },
  });
  const compiled = compileOperationPlanToFeatureScript(selectedOperationPlan, prompt, dims, retrieval, parsed);
  if (compiled?.code) {
    return {
      status: parsed.status === "blocked" ? "partial" : (compiled.omissions?.length ? "partial" : "completed"),
      featureName: compiled.featureName || dims.featureName,
      featureLabel: compiled.featureLabel || dims.featureLabel,
      reasoning: parsed.reasoning || compiled.strategy || "Deterministic operation compiler assembled the final FeatureScript.",
      blockers: Array.isArray(parsed.blockers) ? parsed.blockers : [],
      warnings: uniqueStrings([...(parsed.warnings || []), ...(compiled.warnings || [])]),
      omissions: uniqueStrings([...(parsed.omissions || []), ...(compiled.omissions || [])]),
      finishingPlan: parsed.finishingPlan || null,
      operationPlan: selectedOperationPlan,
      code: sanitizeFeatureScript(compiled.code).code,
    };
  }

  return {
    status: "blocked",
    featureName: dims.featureName,
    featureLabel: dims.featureLabel,
    reasoning: parsed.reasoning || "Deterministic operation compiler could not assemble this operation plan.",
    blockers: uniqueStrings([...(parsed.blockers || []), "Operation compiler did not produce compile-safe code."]),
    warnings: parsed.warnings || [],
    omissions: parsed.omissions || [],
    finishingPlan: parsed.finishingPlan || null,
    operationPlan: selectedOperationPlan,
    code: "",
  };
}

async function runValidationRepairPass(prompt, dims, learningContext, decomposition, blockPass, weavePass, requestId) {
  const candidate = blockPass.selectedCandidate;
  const preBlockers = [
    ...(Array.isArray(weavePass.blockers) ? weavePass.blockers : []),
    ...findAssemblyBlockers(prompt, decomposition, candidate, weavePass.code || ""),
  ];

  // Sanitize the code BEFORE the validator AI call so the validator sees already-cleaned code.
  // This prevents it from blocking on auto-fixable issues (missing skSolve, IntegerBoundSpec, etc.)
  let workingCode = sanitizeFeatureScript(String(weavePass.code || "")).code;

  let validatorRaw = "";
  try {
    validatorRaw = await chat([
      { role: "system", content: FOUR_PASS_VALIDATOR_SYSTEM },
      {
        role: "user",
        content: JSON.stringify({
          prompt,
          dims: {
            shape: dims.shape,
            featureName: dims.featureName,
            featureLabel: dims.featureLabel,
            widthInches: dims.widthInches,
            heightInches: dims.heightInches,
            depthInches: dims.depthInches,
            radiusInches: dims.radiusInches,
          },
          decomposition: {
            shapeClass: decomposition.shapeClass,
            assemblyComponents: decomposition.assemblyComponents,
            forbiddenSimplifications: decomposition.forbiddenSimplifications,
            steps: (decomposition.steps || []).map(step => ({
              id: step.id,
              operation: step.operation,
              goal: step.goal,
            })),
          },
          selectedBlockCandidate: compactBlockCandidateForPrompt(candidate),
          weavePass: {
            status: weavePass.status,
            featureName: weavePass.featureName,
            featureLabel: weavePass.featureLabel,
            reasoning: weavePass.reasoning,
            blockers: weavePass.blockers,
            codePreview: workingCode.slice(0, 4000),
          },
          localValidationPreview: {
            issues: validateFeatureScript(workingCode),
            fatalIssues: hasFatalFeatureScriptPatterns(workingCode),
          },
        }),
      },
    ], FAST_MODEL, [TEXT_MODEL, FALLBACK_MODEL], {
      stage: "validation",
      affinity: `${requestId}:validation`,
      keySlot: "k9",
      maxCompletionTokens: 900,
    });
  } catch (err) {
    validatorRaw = JSON.stringify({
      status: "repair",
      blockers: [`Validator model failed: ${normalizeText(err?.message || String(err)).slice(0, 280)}`],
      notes: ["Local validation and robust FeatureScript fallback will decide final output."],
    });
  }

  const validatorPass = tryParseJson(validatorRaw, { status: "repair", blockers: [], notes: [] }) || { status: "repair", blockers: [], notes: [] };
  // workingCode already sanitized above before the validator call
  let localIssues = validateFeatureScript(workingCode);
  let fatalIssues = hasFatalFeatureScriptPatterns(workingCode);
  let repaired = false;

  if (workingCode && (localIssues.length || fatalIssues.length)) {
    try {
      const repair = await debugFeatureScript(workingCode, JSON.stringify({ localIssues, fatalIssues }), {
        learningContext,
        stage: "repair",
        affinity: `${requestId}:repair`,
        keySlot: "k9",
      });
      workingCode = sanitizeFeatureScript(repair.fixed || workingCode).code;
      repaired = true;
      localIssues = validateFeatureScript(workingCode);
      fatalIssues = hasFatalFeatureScriptPatterns(workingCode);
    } catch (err) {
      // Repair model failed — do NOT add this as a fatal issue that blocks the result.
      // The code may still be usable after sanitization. Only log it.
      console.warn(`[AI] Repair model failed during validation pass: ${err.message}`);
    }
  }

  // Only truly fatal issues should block the result.
  // Non-fatal localIssues are warnings — the code may still compile and produce geometry.
  // Fatal issues are structural problems that guarantee compilation failure.
  const fatalBlockers = uniqueStrings([
    ...preBlockers,
    ...(validatorPass.status === "blocked" ? (validatorPass.blockers || []) : []),
    ...fatalIssues.map(issue => issue.message),
  ]);

  // Non-fatal issues become warnings, not blockers
  const warnings = uniqueStrings(localIssues.map(issue => issue.message));
  const weaveWarnings = Array.isArray(weavePass.warnings) ? weavePass.warnings : [];
  const omissions = uniqueStrings(Array.isArray(weavePass.omissions) ? weavePass.omissions : []);

  return {
    validatorPass,
    repaired,
    finalCode: fatalBlockers.length ? "" : workingCode,
    blockers: fatalBlockers,
    warnings: uniqueStrings([...weaveWarnings, ...warnings]),
    omissions,
    localIssues,
    fatalIssues,
  };
}


// ─── Deterministic operation compiler ────────────────────────────────────────
//
// This is not a generic fallback template path. It is a deterministic
// FeatureScript compiler used after the four-pass chain when the model layer
// rate-limits or emits invalid JSON/code. Complex prompts still need multi-body
// coverage and traceable retrieval; otherwise we return a blocked trace.

function safeFeatureExportName(name = "customFeature") {
  const cleaned = String(name || "customFeature").replace(/[^a-zA-Z0-9_]/g, "") || "customFeature";
  return /^[A-Za-z_]/.test(cleaned) ? cleaned : `ai${cleaned}`;
}

function fsLabel(label = "Custom Feature") {
  return String(label || "Custom Feature").replace(/"/g, "'");
}

function buildLocalFeatureScriptFile({ featureName, featureLabel, precondition, body }) {
  const code = `FeatureScript 2931;
import(path : "onshape/std/geometry.fs", version : "2931.0");

annotation { "Feature Type Name" : "${fsLabel(featureLabel)}" }
export const ${safeFeatureExportName(featureName)} = defineFeature(function(context is Context, id is Id, definition is map)
    precondition
    {
${precondition}
    }
    {
${body}
    });
`;
  return sanitizeFeatureScript(code).code;
}

function fsRect(sketchVar, entityId, x1, y1, x2, y2, indent = "        ") {
  return `${indent}skRectangle(${sketchVar}, "${entityId}", {
${indent}    "firstCorner"  : ${fsPoint(x1, y1)},
${indent}    "secondCorner" : ${fsPoint(x2, y2)}
${indent}});`;
}

function fsCircle(sketchVar, entityId, x, y, radius, indent = "        ") {
  return `${indent}skCircle(${sketchVar}, "${entityId}", { "center" : ${fsPoint(x, y)}, "radius" : ${radius} });`;
}

function fsLine(sketchVar, entityId, x1, y1, x2, y2, indent = "        ") {
  return `${indent}skLineSegment(${sketchVar}, "${entityId}", {
${indent}    "start" : ${fsPoint(x1, y1)},
${indent}    "end"   : ${fsPoint(x2, y2)}
${indent}});`;
}

function sourcePrecedenceList() {
  return [
    "user prompt dimensions and constraints",
    "cad_knowledge / cad_memory / cad_pruning_table",
    "source-derived FRC and FeatureScript rules",
    "prompt-relevant DeepCAD and Omni-CAD summaries",
    "non-critical defaults only when traced",
  ];
}

function buildLocalRetrievalFallback(prompt, dims, learningContext = {}, decomposition = null) {
  const plan = decomposition || planFallbackForPrompt(prompt, dims);
  const promptKeywords = extractPromptKeywords(`${prompt} ${dims.shape}`, 14);
  const stepKeywords = uniqueStrings((plan.steps || []).flatMap(step => step.retrievalKeywords || []));
  const knowledgeRows = Array.isArray(learningContext.knowledge) ? learningContext.knowledge : [];
  const dbRows = selectTraceableRows(
    knowledgeRows.filter(row => !String(row.source_table || "").includes("source_docs") && !String(row.memory_type || "").includes("dataset")),
    promptKeywords,
    stepKeywords,
    6,
    "db"
  );
  const datasetRows = selectTraceableRows(
    [
      ...loadDatasetSummaryRows(),
      ...knowledgeRows.filter(row => String(row.memory_type || "").includes("dataset")),
    ],
    promptKeywords,
    stepKeywords,
    6,
    "dataset"
  );
  const sourceRows = selectTraceableRows(
    [
      ...loadSourceKnowledgeRows(),
      ...knowledgeRows.filter(row => String(row.source_table || "").includes("source_docs")),
    ],
    promptKeywords,
    stepKeywords,
    6,
    "source"
  );
  const stepMatches = (plan.steps || []).map(step => ({
    stepId: step.id,
    dbRows: selectTraceableRows(dbRows, promptKeywords, step.retrievalKeywords || [], 4, "db"),
    datasetRows: selectTraceableRows(datasetRows, promptKeywords, step.retrievalKeywords || [], 3, "dataset"),
    sourceRows: selectTraceableRows(sourceRows, promptKeywords, step.retrievalKeywords || [], 4, "source"),
  }));
  const operationRows = selectOperationRows([
    ...dbRows,
    ...datasetRows,
    ...sourceRows,
  ], uniqueStrings((plan.steps || []).map(step => step.operation).filter(Boolean)), 8);
  return {
    sourcePrecedence: sourcePrecedenceList(),
    dbRows,
    datasetRows,
    sourceRows,
    operationRows,
    stepMatches,
    summaries: {
      status: "local_fallback",
      dbAndSource: normalizeText(summarizeTraceableRows([...dbRows.slice(0, 3), ...sourceRows.slice(0, 3)])),
      dataset: normalizeText(summarizeTraceableRows(datasetRows.slice(0, 5))),
    },
  };
}
// Onshape tools with FeatureScript
function buildLocalFilletedBox(prompt, dims) {
  const precondition = [
    preconditionPlane(),
    preconditionLength("width", "Width", 0.25, dims.widthInches || 2, 96),
    preconditionLength("height", "Height", 0.25, dims.heightInches || 2, 96),
    preconditionLength("depth", "Depth", 0.25, dims.depthInches || 2, 96),
    preconditionLength("filletRadius", "Fillet Radius", 0.01, dims.filletRadiusInches || 0.12, 12),
  ].join("\n");
  const body = `${planeVar()}
        var halfW = definition.width / 2;
        var halfH = definition.height / 2;
        var safeFilletRadius = min(definition.filletRadius, min(definition.width, min(definition.height, definition.depth)) * 0.18);
        var baseSketch = newSketchOnPlane(context, id + "baseSketch", { "sketchPlane" : skPlane });
${fsRect("baseSketch", "blockProfile", "-halfW", "-halfH", "halfW", "halfH")}
        skSolve(baseSketch);
        opExtrude(context, id + "blockBody", {
            "entities"  : qSketchRegion(id + "baseSketch"),
            "direction" : skPlane.normal,
            "endBound"  : BoundingType.BLIND,
            "endDepth"  : definition.depth
        });
        opFillet(context, id + "edgeFillet", {
            "entities" : qEdgeTopologyFilter(qOwnedByBody(qCreatedBy(id + "blockBody", EntityType.BODY), EntityType.EDGE), EdgeTopology.TWO_SIDED),
            "radius" : safeFilletRadius
        });`;
  return {
    featureName: "filletedBlock",
    featureLabel: "Filleted Block",
    code: buildLocalFeatureScriptFile({ featureName: "filletedBlock", featureLabel: "Filleted Block", precondition, body }),
    strategy: "Deterministic operation compiler generated a prismatic block with a clamped edge fillet applied after solid creation.",
  };
}

function buildLocalFilletChamferBlock(prompt, dims) {
  const precondition = [
    preconditionPlane(),
    preconditionLength("width", "Width", 0.25, dims.widthInches || 2, 96),
    preconditionLength("depth", "Depth", 0.25, dims.depthInches || 1.25, 96),
    preconditionLength("height", "Height", 0.25, dims.heightInches || 0.5, 96),
    preconditionLength("filletRadius", "Fillet Radius", 0.01, dims.filletRadiusInches || 0.08, 12),
    preconditionLength("chamferWidth", "Chamfer Width", 0.005, 0.04, 12),
  ].join("\n");
  const body = `${planeVar()}
        var halfW = definition.width / 2;
        var halfD = definition.depth / 2;
        var safeFilletRadius = min(definition.filletRadius, min(definition.width, min(definition.depth, definition.height)) * 0.14);
        var safeChamferWidth = min(definition.chamferWidth, min(definition.width, min(definition.depth, definition.height)) * 0.1);
        var profileSketch = newSketchOnPlane(context, id + "profileSketch", { "sketchPlane" : skPlane });
${fsRect("profileSketch", "blockProfile", "-halfW", "-halfD", "halfW", "halfD")}
        skSolve(profileSketch);
        opExtrude(context, id + "blockBody", {
            "entities" : qSketchRegion(id + "profileSketch"),
            "direction" : skPlane.normal,
            "endBound" : BoundingType.BLIND,
            "endDepth" : definition.height
        });
        opFillet(context, id + "edgeFillet", {
            "entities" : qEdgeTopologyFilter(qOwnedByBody(qCreatedBy(id + "blockBody", EntityType.BODY), EntityType.EDGE), EdgeTopology.TWO_SIDED),
            "radius" : safeFilletRadius
        });
        opChamfer(context, id + "edgeChamfer", {
            "entities" : qEdgeTopologyFilter(qOwnedByBody(qCreatedBy(id + "blockBody", EntityType.BODY), EntityType.EDGE), EdgeTopology.TWO_SIDED),
            "chamferType" : ChamferType.EQUAL_OFFSETS,
            "width" : safeChamferWidth
        });`;
  return {
    featureName: "filletChamferBlock",
    featureLabel: "Fillet And Chamfer Block",
    code: buildLocalFeatureScriptFile({ featureName: "filletChamferBlock", featureLabel: "Fillet And Chamfer Block", precondition, body }),
    strategy: "Deterministic operation compiler generated a block and applied clamped fillet and chamfer operations after the base solid.",
  };
}

function buildLocalOpenTopShellEnclosure(prompt, dims) {
  const defaultWidth = dims.widthInches || 4;
  const defaultDepth = dims.depthInches || 3;
  const defaultHeight = dims.heightInches || 1.5;
  const precondition = [
    preconditionPlane(),
    preconditionLength("width", "Width", 0.5, defaultWidth, 120),
    preconditionLength("depth", "Depth", 0.5, defaultDepth, 120),
    preconditionLength("height", "Height", 0.25, defaultHeight, 120),
    preconditionLength("wallThickness", "Wall Thickness", 0.01, dims.wallThicknessInches || 0.1, 12),
  ].join("\n");
  const body = `${planeVar()}
        var halfW = definition.width / 2;
        var halfD = definition.depth / 2;
        var safeWallThickness = min(definition.wallThickness, min(definition.width, min(definition.depth, definition.height)) * 0.45);
        var enclosureSketch = newSketchOnPlane(context, id + "enclosureSketch", { "sketchPlane" : skPlane });
${fsRect("enclosureSketch", "outerProfile", "-halfW", "-halfD", "halfW", "halfD")}
        skSolve(enclosureSketch);
        opExtrude(context, id + "outerBody", {
            "entities" : qSketchRegion(id + "enclosureSketch"),
            "direction" : skPlane.normal,
            "endBound" : BoundingType.BLIND,
            "endDepth" : definition.height
        });
        opShell(context, id + "shellBody", {
            "entities" : qCapEntity(id + "outerBody", CapType.END, EntityType.FACE),
            "thickness" : -safeWallThickness
        });`;
  return {
    featureName: "openTopShellEnclosure",
    featureLabel: "Open Top Shell Enclosure",
    code: buildLocalFeatureScriptFile({ featureName: "openTopShellEnclosure", featureLabel: "Open Top Shell Enclosure", precondition, body }),
    strategy: "Deterministic operation compiler generated an extruded enclosure body and shelled it from the top cap with a clamped inward wall thickness.",
  };
}

function buildLocalCup(prompt, dims) {
  const defaultRadius = dims.radiusInches || Math.max(0.75, (dims.widthInches || 1.8) / 2);
  const defaultHeight = dims.heightInches || Math.max(2.5, dims.depthInches || 3.5);
  const defaultWall = dims.wallThicknessInches || 0.12;
  const precondition = [
    preconditionPlane(),
    preconditionLength("outerRadius", "Outer Radius", 0.2, defaultRadius, 24),
    preconditionLength("height", "Height", 0.5, defaultHeight, 120),
    preconditionLength("wallThickness", "Wall Thickness", 0.02, defaultWall, 4),
  ].join("\n");
  const body = `${planeVar()}
        var safeWallThickness = min(definition.wallThickness, min(definition.outerRadius * 0.45, definition.height * 0.3));
        var cupSketch = newSketchOnPlane(context, id + "cupSketch", { "sketchPlane" : skPlane });
${fsCircle("cupSketch", "outerWall", "0 * inch", "0 * inch", "definition.outerRadius")}
        skSolve(cupSketch);
        opExtrude(context, id + "cupBody", {
            "entities" : qSketchRegion(id + "cupSketch"),
            "direction" : skPlane.normal,
            "endBound" : BoundingType.BLIND,
            "endDepth" : definition.height
        });
        opShell(context, id + "cupShell", {
            "entities" : qCapEntity(id + "cupBody", CapType.END, EntityType.FACE),
            "thickness" : -safeWallThickness
        });`;
  return {
    featureName: "openTopCup",
    featureLabel: "Open Top Cup",
    code: buildLocalFeatureScriptFile({ featureName: "openTopCup", featureLabel: "Open Top Cup", precondition, body }),
    strategy: "Deterministic operation compiler generated a circular vessel, extruded it, and shelled the top cap so the result can actually hold liquid.",
    omissions: /\bhandle\b|\bmug\b/i.test(prompt) ? ["Handle generation was omitted in the deterministic fallback to preserve compile safety; the body remains a usable liquid-holding cup."] : [],
  };
}

function buildLocalLBracket(prompt, dims) {
  const defaultWidth = dims.widthInches || 3;
  const defaultHeight = dims.heightInches || 3;
  const defaultDepth = dims.depthInches || 0.25;
  const defaultThickness = dims.wallThicknessInches || Math.min(defaultWidth, defaultHeight) * 0.2;
  const precondition = [
    preconditionPlane(),
    preconditionLength("width", "Horizontal Leg Length", 0.5, defaultWidth, 120),
    preconditionLength("height", "Vertical Leg Length", 0.5, defaultHeight, 120),
    preconditionLength("depth", "Thickness", 0.05, defaultDepth, 12),
    preconditionLength("wallThickness", "Leg Width", 0.05, defaultThickness, 24),
  ].join("\n");
  const body = `${planeVar()}
        var halfW = definition.width / 2;
        var halfH = definition.height / 2;
        var safeWall = min(definition.wallThickness, min(definition.width, definition.height) * 0.45);
        var lSketch = newSketchOnPlane(context, id + "lSketch", { "sketchPlane" : skPlane });
${fsLine("lSketch", "bottom", "-halfW", "-halfH", "halfW", "-halfH")}
${fsLine("lSketch", "innerRight", "halfW", "-halfH", "halfW", "-halfH + safeWall")}
${fsLine("lSketch", "innerBottom", "halfW", "-halfH + safeWall", "-halfW + safeWall", "-halfH + safeWall")}
${fsLine("lSketch", "uprightInner", "-halfW + safeWall", "-halfH + safeWall", "-halfW + safeWall", "halfH")}
${fsLine("lSketch", "leftOuter", "-halfW + safeWall", "halfH", "-halfW", "halfH")}
${fsLine("lSketch", "closeOuter", "-halfW", "halfH", "-halfW", "-halfH")}
        skSolve(lSketch);
        opExtrude(context, id + "lBracketBody", {
            "entities" : qSketchRegion(id + "lSketch"),
            "direction" : skPlane.normal,
            "endBound" : BoundingType.BLIND,
            "endDepth" : definition.depth
        });`;
  return {
    featureName: "lBracket",
    featureLabel: "L Bracket",
    code: buildLocalFeatureScriptFile({ featureName: "lBracket", featureLabel: "L Bracket", precondition, body }),
    strategy: "Deterministic operation compiler generated a closed L-profile sketch and extruded it as a true bracket instead of collapsing to a generic block.",
  };
}

function buildLocalCarrot(prompt, dims) {
  const precondition = [
    preconditionPlane(),
    preconditionLength("bottomRadius", "Base Radius", 0.1, dims.radiusInches || 0.75, 24),
    preconditionLength("topRadius", "Top Radius", 0, dims.holeRadiusInches || 0.03, 24),
    preconditionLength("height", "Height", 0.5, dims.heightInches || dims.depthInches || 6, 120),
  ].join("\n");
  const body = `${planeVar()}
        var bottomRadius = definition.bottomRadius;
        var topRadius = min(definition.topRadius, definition.bottomRadius * 0.3);
        var profileSketch = newSketchOnPlane(context, id + "profileSketch", { "sketchPlane" : skPlane });
        skLineSegment(profileSketch, "axis", {
            "start" : vector(0, 0) * inch,
            "end" : vector(0, definition.height / inch) * inch
        });
        skLineSegment(profileSketch, "bottomEdge", {
            "start" : vector(0, 0) * inch,
            "end" : vector(definition.bottomRadius / inch, 0) * inch
        });
        skFitSpline(profileSketch, "outerProfile", {
            "points" : [
                vector(definition.bottomRadius / inch, 0) * inch,
                vector((definition.bottomRadius * 0.95) / inch, (definition.height * 0.18) / inch) * inch,
                vector((definition.bottomRadius * 0.62) / inch, (definition.height * 0.55) / inch) * inch,
                vector((max(topRadius, definition.bottomRadius * 0.04)) / inch, definition.height / inch) * inch
            ]
        });
        skLineSegment(profileSketch, "topEdge", {
            "start" : vector((max(topRadius, definition.bottomRadius * 0.04)) / inch, definition.height / inch) * inch,
            "end" : vector(0, definition.height / inch) * inch
        });
        skSolve(profileSketch);
        opRevolve(context, id + "carrotBody", {
            "entities" : qSketchRegion(id + "profileSketch"),
            "axis" : line(skPlane.origin, skPlane.normal),
            "angleForward" : 2 * PI * radian
        });`;
  return {
    featureName: "realisticCarrot",
    featureLabel: "Realistic Carrot",
    code: buildLocalFeatureScriptFile({ featureName: "realisticCarrot", featureLabel: "Realistic Carrot", precondition, body }),
    strategy: "Deterministic operation compiler generated a revolved carrot profile from a solved spline-and-line silhouette.",
  };
}

function buildLocalMushroom(prompt, dims) {
  const precondition = [
    preconditionPlane(),
    preconditionLength("stemRadius", "Stem Radius", 0.05, dims.radiusInches * 0.25 || 0.25, 12),
    preconditionLength("stemHeight", "Stem Height", 0.2, dims.heightInches || 1.2, 48),
    preconditionLength("capRadius", "Cap Radius", 0.1, dims.radiusInches || 0.8, 24),
    preconditionLength("capHeight", "Cap Height", 0.1, dims.depthInches || 0.45, 24),
  ].join("\n");
  const body = `${planeVar()}
        var stemSketch = newSketchOnPlane(context, id + "stemSketch", { "sketchPlane" : skPlane });
        skCircle(stemSketch, "stemProfile", { "center" : vector(0, 0) * inch, "radius" : definition.stemRadius });
        skSolve(stemSketch);
        opExtrude(context, id + "stemBody", {
            "entities" : qSketchRegion(id + "stemSketch"),
            "direction" : skPlane.normal,
            "endBound" : BoundingType.BLIND,
            "endDepth" : definition.stemHeight
        });

        var capPlane = plane(skPlane.origin + skPlane.normal * definition.stemHeight, skPlane.x);
        var capSketch = newSketchOnPlane(context, id + "capSketch", { "sketchPlane" : capPlane });
        skLineSegment(capSketch, "capBase", {
            "start" : vector(0, 0) * inch,
            "end" : vector(definition.capRadius / inch, 0) * inch
        });
        skArc(capSketch, "capArc", {
            "start" : vector(definition.capRadius / inch, 0) * inch,
            "mid" : vector((definition.capRadius * 0.65) / inch, definition.capHeight / inch) * inch,
            "end" : vector(0, definition.capHeight / inch) * inch
        });
        skLineSegment(capSketch, "capAxisClose", {
            "start" : vector(0, definition.capHeight / inch) * inch,
            "end" : vector(0, 0) * inch
        });
        skSolve(capSketch);
        opRevolve(context, id + "capBody", {
            "entities" : qSketchRegion(id + "capSketch"),
            "axis" : line(skPlane.origin + skPlane.normal * definition.stemHeight, skPlane.normal),
            "angleForward" : 2 * PI * radian
        });
        opBoolean(context, id + "joinCapToStem", {
            "tools" : qUnion([
                qCreatedBy(id + "capBody", EntityType.BODY),
                qCreatedBy(id + "stemBody", EntityType.BODY)
            ]),
            "operationType" : BooleanOperationType.UNION
        });`;
  return {
    featureName: "mushroomModel",
    featureLabel: "Mushroom Model",
    code: buildLocalFeatureScriptFile({ featureName: "mushroomModel", featureLabel: "Mushroom Model", precondition, body }),
    strategy: "Deterministic operation compiler generated a mushroom from an extruded stem and a revolved cap joined afterward.",
  };
}

function buildLocalSpurGear(prompt, dims) {
  const teeth = Math.max(8, Math.round(dims.numTeeth || 20));
  const ratioMatch = String(prompt || "").match(/(\d+)\s*:\s*(\d+)/);
  const defaultTeeth = ratioMatch ? Math.max(8, Number(ratioMatch[1]) * 10) : teeth;
  const precondition = gearPrecondition(defaultTeeth, dims.radiusInches || 1, dims.holeRadiusInches || 0.2, dims.depthInches || 0.5);
  return {
    featureName: "spurGear",
    featureLabel: "Spur Gear",
    code: buildLocalFeatureScriptFile({ featureName: "spurGear", featureLabel: "Spur Gear", precondition, body: proceduralGearBody() }),
    strategy: "Deterministic operation compiler generated a fully parametric spur gear whose tooth outline is computed at regeneration time, so teeth count and pitch radius edits change the geometry.",
  };
}

function requestedLetter(prompt = "") {
  const text = String(prompt || "");
  const direct = text.match(/\bletter\s+["']?([a-z0-9])["']?/i);
  if (direct) return direct[1].toUpperCase();
  const quoted = text.match(/["']([a-z0-9])["']/i);
  if (quoted) return quoted[1].toUpperCase();
  return "A";
}

function buildLetterStrokeSketch(letter) {
  const upper = String(letter || "A").toUpperCase();
  const strokes = {
    A: [
      ["left", "-letterW / 2", "-letterH / 2", "-letterW / 2 + stroke", "letterH / 2"],
      ["right", "letterW / 2 - stroke", "-letterH / 2", "letterW / 2", "letterH / 2"],
      ["top", "-letterW / 2", "letterH / 2 - stroke", "letterW / 2", "letterH / 2"],
      ["mid", "-letterW / 2", "-stroke / 2", "letterW / 2", "stroke / 2"],
    ],
    H: [
      ["left", "-letterW / 2", "-letterH / 2", "-letterW / 2 + stroke", "letterH / 2"],
      ["right", "letterW / 2 - stroke", "-letterH / 2", "letterW / 2", "letterH / 2"],
      ["mid", "-letterW / 2", "-stroke / 2", "letterW / 2", "stroke / 2"],
    ],
    I: [
      ["top", "-letterW / 2", "letterH / 2 - stroke", "letterW / 2", "letterH / 2"],
      ["mid", "-stroke / 2", "-letterH / 2", "stroke / 2", "letterH / 2"],
      ["bottom", "-letterW / 2", "-letterH / 2", "letterW / 2", "-letterH / 2 + stroke"],
    ],
    T: [
      ["top", "-letterW / 2", "letterH / 2 - stroke", "letterW / 2", "letterH / 2"],
      ["mid", "-stroke / 2", "-letterH / 2", "stroke / 2", "letterH / 2"],
    ],
    E: [
      ["left", "-letterW / 2", "-letterH / 2", "-letterW / 2 + stroke", "letterH / 2"],
      ["top", "-letterW / 2", "letterH / 2 - stroke", "letterW / 2", "letterH / 2"],
      ["mid", "-letterW / 2", "-stroke / 2", "letterW * 0.35", "stroke / 2"],
      ["bottom", "-letterW / 2", "-letterH / 2", "letterW / 2", "-letterH / 2 + stroke"],
    ],
    L: [
      ["left", "-letterW / 2", "-letterH / 2", "-letterW / 2 + stroke", "letterH / 2"],
      ["bottom", "-letterW / 2", "-letterH / 2", "letterW / 2", "-letterH / 2 + stroke"],
    ],
    O: [
      ["left", "-letterW / 2", "-letterH / 2", "-letterW / 2 + stroke", "letterH / 2"],
      ["right", "letterW / 2 - stroke", "-letterH / 2", "letterW / 2", "letterH / 2"],
      ["top", "-letterW / 2", "letterH / 2 - stroke", "letterW / 2", "letterH / 2"],
      ["bottom", "-letterW / 2", "-letterH / 2", "letterW / 2", "-letterH / 2 + stroke"],
    ],
  };
  const selected = strokes[upper] || strokes.A;
  return selected.map(([idSuffix, x1, y1, x2, y2]) => fsRect("letterSketch", `stroke_${idSuffix}`, x1, y1, x2, y2)).join("\n");
}

function buildLocalImprintedBox(prompt, dims) {
  const letter = requestedLetter(prompt);
  const precondition = [
    preconditionPlane(),
    preconditionLength("width", "Width", 0.25, dims.widthInches || 2, 96),
    preconditionLength("height", "Height", 0.25, dims.heightInches || 2, 96),
    preconditionLength("depth", "Depth", 0.25, dims.depthInches || 1, 96),
    preconditionLength("letterStroke", "Letter Stroke Width", 0.02, 0.12, 2),
    preconditionLength("imprintDepth", "Imprint Depth", 0.01, 0.08, 2),
  ].join("\n");
  const body = `${planeVar()}
        var halfW = definition.width / 2;
        var halfH = definition.height / 2;
        var safeImprintDepth = min(definition.imprintDepth, definition.depth * 0.4);

        var baseSketch = newSketchOnPlane(context, id + "baseSketch", { "sketchPlane" : skPlane });
${fsRect("baseSketch", "boxProfile", "-halfW", "-halfH", "halfW", "halfH")}
        skSolve(baseSketch);
        opExtrude(context, id + "baseBody", {
            "entities"  : qSketchRegion(id + "baseSketch"),
            "direction" : skPlane.normal,
            "endBound"  : BoundingType.BLIND,
            "endDepth"  : definition.depth
        });

        var letterPlane = plane(skPlane.origin + skPlane.normal * (definition.depth + safeImprintDepth * 0.05), skPlane.normal);
        var letterW = min(definition.width * 0.55, definition.height * 0.75);
        var letterH = min(definition.height * 0.7, definition.width * 0.8);
        var stroke = min(definition.letterStroke, letterW * 0.25);
        var letterSketch = newSketchOnPlane(context, id + "letterSketch", { "sketchPlane" : letterPlane });
${buildLetterStrokeSketch(letter)}
        skSolve(letterSketch);
        opExtrude(context, id + "letterCutBodies", {
            "entities"  : qSketchRegion(id + "letterSketch"),
            "direction" : letterPlane.normal * -1,
            "endBound"  : BoundingType.BLIND,
            "endDepth"  : safeImprintDepth * 1.1
        });
        opBoolean(context, id + "subtractLetter", {
            "tools" : qCreatedBy(id + "letterCutBodies", EntityType.BODY),
            "targets" : qCreatedBy(id + "baseBody", EntityType.BODY),
            "operationType" : BooleanOperationType.SUBTRACTION
        });`;
  return {
    featureName: "imprintedLetterBox",
    featureLabel: `Imprinted Letter ${letter} Box`,
    code: buildLocalFeatureScriptFile({
      featureName: "imprintedLetterBox",
      featureLabel: `Imprinted Letter ${letter} Box`,
      precondition,
      body,
    }),
    strategy: `Deterministic operation compiler generated a box with a block-stroke ${letter} cut into the front face using scoped boolean tool bodies.`,
  };
}

function buildLocalTrainCab(prompt, dims) {
  const precondition = [
    preconditionPlane(),
    preconditionLength("width", "Cab Width", 2, dims.widthInches || 8, 96),
    preconditionLength("height", "Cab Wall Height", 2, dims.heightInches || 5, 96),
    preconditionLength("depth", "Cab Depth", 1, dims.depthInches || 4, 96),
    preconditionLength("roofHeight", "Roof Peak Height", 0.2, 1, 24),
    preconditionLength("windowWidth", "Window Width", 0.2, 1.2, 24),
    preconditionLength("windowHeight", "Window Height", 0.2, 1, 24),
    preconditionLength("windowDepth", "Window Cut Depth", 0.02, 0.1, 4),
  ].join("\n");
  const body = `${planeVar()}
        var halfW = definition.width / 2;
        var halfH = definition.height / 2;
        var roofPeak = halfH + definition.roofHeight;
        var safeWindowDepth = min(definition.windowDepth, definition.depth * 0.25);

        var shellSketch = newSketchOnPlane(context, id + "shellSketch", { "sketchPlane" : skPlane });
${fsLine("shellSketch", "bottom", "-halfW", "-halfH", "halfW", "-halfH")}
${fsLine("shellSketch", "rightWall", "halfW", "-halfH", "halfW", "halfH")}
${fsLine("shellSketch", "rightRoof", "halfW", "halfH", "0 * inch", "roofPeak")}
${fsLine("shellSketch", "leftRoof", "0 * inch", "roofPeak", "-halfW", "halfH")}
${fsLine("shellSketch", "leftWall", "-halfW", "halfH", "-halfW", "-halfH")}
        skSolve(shellSketch);
        opExtrude(context, id + "cabShell", {
            "entities"  : qSketchRegion(id + "shellSketch"),
            "direction" : skPlane.normal,
            "endBound"  : BoundingType.BLIND,
            "endDepth"  : definition.depth
        });

        var frontPlane = plane(skPlane.origin + skPlane.normal * (definition.depth + safeWindowDepth * 0.05), skPlane.normal);
        var windowSketch = newSketchOnPlane(context, id + "frontWindowSketch", { "sketchPlane" : frontPlane });
        var wx = definition.windowWidth / 2;
        var wy = definition.windowHeight / 2;
        var windowY = definition.height * 0.12;
${fsRect("windowSketch", "leftWindow", "-definition.width * 0.28 - wx", "windowY - wy", "-definition.width * 0.28 + wx", "windowY + wy")}
${fsRect("windowSketch", "rightWindow", "definition.width * 0.28 - wx", "windowY - wy", "definition.width * 0.28 + wx", "windowY + wy")}
${fsRect("windowSketch", "doorPanel", "-definition.width * 0.12", "-definition.height * 0.48", "definition.width * 0.12", "-definition.height * 0.05")}
        skSolve(windowSketch);
        opExtrude(context, id + "frontWindowCuts", {
            "entities"  : qSketchRegion(id + "frontWindowSketch"),
            "direction" : frontPlane.normal * -1,
            "endBound"  : BoundingType.BLIND,
            "endDepth"  : safeWindowDepth * 1.1
        });
        opBoolean(context, id + "subtractFrontWindows", {
            "tools" : qCreatedBy(id + "frontWindowCuts", EntityType.BODY),
            "targets" : qCreatedBy(id + "cabShell", EntityType.BODY),
            "operationType" : BooleanOperationType.SUBTRACTION
        });`;
  return {
    featureName: "trainCab",
    featureLabel: "Train Cab",
    code: buildLocalFeatureScriptFile({ featureName: "trainCab", featureLabel: "Train Cab", precondition, body }),
    strategy: "Deterministic operation compiler generated a peaked cab shell with scoped front window and door-panel subtraction bodies.",
  };
}

function buildLocalFrcTube(prompt, dims) {
  const precondition = [
    preconditionPlane(),
    preconditionLength("tubeWidth", "Tube Width", 0.5, 2, 6),
    preconditionLength("tubeHeight", "Tube Height", 0.5, 1, 6),
    preconditionLength("tubeLength", "Tube Length", 1, dims.depthInches || 12, 120),
    preconditionLength("wallThickness", "Wall Thickness", 0.03, 0.125, 1),
    preconditionLength("bearingOuterRadius", "Bearing OD Radius", 0.1, 0.5625, 2),
    preconditionLength("boltHoleRadius", "Bolt Hole Radius", 0.03, 0.1, 0.5),
    preconditionLength("boltSpacing", "Bolt Spacing", 0.5, 1.5, 6),
    preconditionLength("endPlateThickness", "End Plate Thickness", 0.03, 0.125, 1),
  ].join("\n");
  const body = `${planeVar()}
        var outerHalfW = definition.tubeWidth / 2;
        var outerHalfH = definition.tubeHeight / 2;
        var innerHalfW = max(definition.tubeWidth / 2 - definition.wallThickness, definition.tubeWidth * 0.2);
        var innerHalfH = max(definition.tubeHeight / 2 - definition.wallThickness, definition.tubeHeight * 0.2);

        var tubeSketch = newSketchOnPlane(context, id + "tubeSketch", { "sketchPlane" : skPlane });
${fsRect("tubeSketch", "outerTube", "-outerHalfW", "-outerHalfH", "outerHalfW", "outerHalfH")}
${fsRect("tubeSketch", "innerTube", "-innerHalfW", "-innerHalfH", "innerHalfW", "innerHalfH")}
        skSolve(tubeSketch);
        opExtrude(context, id + "tubeBody", {
            "entities"  : qSketchRegion(id + "tubeSketch", true),
            "direction" : skPlane.normal,
            "endBound"  : BoundingType.BLIND,
            "endDepth"  : definition.tubeLength
        });

        var endPlane = plane(skPlane.origin + skPlane.normal * definition.tubeLength, skPlane.normal);
        var patternSketch = newSketchOnPlane(context, id + "bearingPatternSketch", { "sketchPlane" : endPlane });
${fsRect("patternSketch", "endPlate", "-outerHalfW", "-outerHalfH", "outerHalfW", "outerHalfH")}
${fsCircle("patternSketch", "bearingBore", "0 * inch", "0 * inch", "definition.bearingOuterRadius")}
${fsCircle("patternSketch", "bolt1", "-definition.boltSpacing / 2", "-definition.boltSpacing / 2", "definition.boltHoleRadius")}
${fsCircle("patternSketch", "bolt2", "definition.boltSpacing / 2", "-definition.boltSpacing / 2", "definition.boltHoleRadius")}
${fsCircle("patternSketch", "bolt3", "-definition.boltSpacing / 2", "definition.boltSpacing / 2", "definition.boltHoleRadius")}
${fsCircle("patternSketch", "bolt4", "definition.boltSpacing / 2", "definition.boltSpacing / 2", "definition.boltHoleRadius")}
        skSolve(patternSketch);
        opExtrude(context, id + "bearingEndPlate", {
            "entities"  : qSketchRegion(id + "bearingPatternSketch", true),
            "direction" : endPlane.normal,
            "endBound"  : BoundingType.BLIND,
            "endDepth"  : definition.endPlateThickness
        });`;
  return {
    featureName: "frcTubeBearingPattern",
    featureLabel: "FRC Tube Bearing Pattern",
    code: buildLocalFeatureScriptFile({ featureName: "frcTubeBearingPattern", featureLabel: "FRC Tube Bearing Pattern", precondition, body }),
    strategy: "Deterministic operation compiler generated a 2x1 FRC tube with a hollow profile and separate bearing-pattern end plate using standard 1.125 in bearing OD default.",
  };
}

function buildLocalBeltSidePlate(prompt, dims) {
  const precondition = [
    preconditionPlane(),
    preconditionLength("plateLength", "Plate Length", 3, dims.widthInches || 8, 120),
    preconditionLength("plateHeight", "Plate Height", 1, dims.heightInches || 3, 48),
    preconditionLength("plateThickness", "Plate Thickness", 0.03, dims.depthInches || 0.25, 4),
    preconditionLength("centerDistance", "Pulley Center Distance", 1, 5, 60),
    preconditionLength("pulleyClearanceRadius", "Pulley Clearance Radius", 0.1, 0.75, 6),
    preconditionLength("boltHoleRadius", "Bolt Hole Radius", 0.03, 0.1, 0.5),
    preconditionLength("boltOffset", "Bolt Offset", 0.2, 0.45, 3),
    preconditionLength("bossHeight", "Bearing Boss Height", 0.02, 0.125, 2),
  ].join("\n");
  const body = `${planeVar()}
        var halfL = definition.plateLength / 2;
        var halfH = definition.plateHeight / 2;
        var pulleyX = definition.centerDistance / 2;

        var plateSketch = newSketchOnPlane(context, id + "beltPlateSketch", { "sketchPlane" : skPlane });
${fsRect("plateSketch", "plateProfile", "-halfL", "-halfH", "halfL", "halfH")}
${fsCircle("plateSketch", "leftPulleyClearance", "-pulleyX", "0 * inch", "definition.pulleyClearanceRadius")}
${fsCircle("plateSketch", "rightPulleyClearance", "pulleyX", "0 * inch", "definition.pulleyClearanceRadius")}
${fsCircle("plateSketch", "leftTopBolt", "-pulleyX", "definition.pulleyClearanceRadius + definition.boltOffset", "definition.boltHoleRadius")}
${fsCircle("plateSketch", "leftBottomBolt", "-pulleyX", "-definition.pulleyClearanceRadius - definition.boltOffset", "definition.boltHoleRadius")}
${fsCircle("plateSketch", "rightTopBolt", "pulleyX", "definition.pulleyClearanceRadius + definition.boltOffset", "definition.boltHoleRadius")}
${fsCircle("plateSketch", "rightBottomBolt", "pulleyX", "-definition.pulleyClearanceRadius - definition.boltOffset", "definition.boltHoleRadius")}
        skSolve(plateSketch);
        opExtrude(context, id + "beltSidePlate", {
            "entities"  : qSketchRegion(id + "beltPlateSketch", true),
            "direction" : skPlane.normal,
            "endBound"  : BoundingType.BLIND,
            "endDepth"  : definition.plateThickness
        });

        var topPlane = plane(skPlane.origin + skPlane.normal * definition.plateThickness, skPlane.normal);
        var bossSketch = newSketchOnPlane(context, id + "bearingBossSketch", { "sketchPlane" : topPlane });
${fsCircle("bossSketch", "leftBossOuter", "-pulleyX", "0 * inch", "definition.pulleyClearanceRadius * 0.58")}
${fsCircle("bossSketch", "leftBossInner", "-pulleyX", "0 * inch", "definition.boltHoleRadius * 1.8")}
${fsCircle("bossSketch", "rightBossOuter", "pulleyX", "0 * inch", "definition.pulleyClearanceRadius * 0.58")}
${fsCircle("bossSketch", "rightBossInner", "pulleyX", "0 * inch", "definition.boltHoleRadius * 1.8")}
        skSolve(bossSketch);
        opExtrude(context, id + "bearingBossPads", {
            "entities"  : qSketchRegion(id + "bearingBossSketch", true),
            "direction" : topPlane.normal,
            "endBound"  : BoundingType.BLIND,
            "endDepth"  : definition.bossHeight
        });

        var beltRibSketch = newSketchOnPlane(context, id + "beltRibSketch", { "sketchPlane" : topPlane });
${fsRect("beltRibSketch", "beltCenterRib", "-pulleyX", "-definition.boltHoleRadius", "pulleyX", "definition.boltHoleRadius")}
        skSolve(beltRibSketch);
        opExtrude(context, id + "beltCenterRib", {
            "entities"  : qSketchRegion(id + "beltRibSketch"),
            "direction" : topPlane.normal,
            "endBound"  : BoundingType.BLIND,
            "endDepth"  : definition.bossHeight * 0.65
        });`;
  return {
    featureName: "beltDrivenSidePlate",
    featureLabel: "Belt Driven Side Plate",
    code: buildLocalFeatureScriptFile({ featureName: "beltDrivenSidePlate", featureLabel: "Belt Driven Side Plate", precondition, body }),
    strategy: "Deterministic operation compiler generated a belt side plate with exposed center-to-center pulley spacing and symmetric clearance/bolt patterns.",
  };
}

function buildLocalSwerveModule(prompt, dims) {
  const precondition = [
    preconditionPlane(),
    preconditionLength("plateWidth", "Base Plate Width", 2, dims.widthInches || 5, 48),
    preconditionLength("plateLength", "Base Plate Length", 2, dims.heightInches || 5, 48),
    preconditionLength("plateThickness", "Base Plate Thickness", 0.05, 0.25, 4),
    preconditionLength("wheelDiameter", "Wheel Diameter", 1, 4, 12),
    preconditionLength("wheelWidth", "Wheel Width", 0.25, 1.5, 6),
    preconditionLength("wheelOffset", "Wheel Offset", 0, 0.8, 12),
    preconditionLength("forkThickness", "Fork Plate Thickness", 0.05, 0.25, 2),
    preconditionLength("forkHeight", "Fork Height", 0.5, 2.75, 12),
    preconditionLength("bearingOuterRadius", "Steering Bearing OD Radius", 0.2, 1.125, 6),
    preconditionLength("shaftBoreRadius", "Wheel Shaft Bore Radius", 0.05, 0.25, 2),
    preconditionLength("boltHoleRadius", "Bolt Hole Radius", 0.03, 0.1, 0.5),
  ].join("\n");
  const body = `${planeVar()}
        var halfW = definition.plateWidth / 2;
        var halfL = definition.plateLength / 2;
        var wheelR = definition.wheelDiameter / 2;
        var wheelHalfW = definition.wheelWidth / 2;
        var forkOffsetX = wheelHalfW + definition.forkThickness / 2;
        var forkYMin = definition.wheelOffset - wheelR * 0.7;
        var forkYMax = definition.wheelOffset + wheelR * 0.7;

        var baseSketch = newSketchOnPlane(context, id + "basePlateSketch", { "sketchPlane" : skPlane });
${fsRect("baseSketch", "basePlate", "-halfW", "-halfL", "halfW", "halfL")}
${fsCircle("baseSketch", "steeringBore", "0 * inch", "0 * inch", "definition.bearingOuterRadius * 0.45")}
${fsCircle("baseSketch", "mountBolt1", "-halfW * 0.65", "-halfL * 0.65", "definition.boltHoleRadius")}
${fsCircle("baseSketch", "mountBolt2", "halfW * 0.65", "-halfL * 0.65", "definition.boltHoleRadius")}
${fsCircle("baseSketch", "mountBolt3", "-halfW * 0.65", "halfL * 0.65", "definition.boltHoleRadius")}
${fsCircle("baseSketch", "mountBolt4", "halfW * 0.65", "halfL * 0.65", "definition.boltHoleRadius")}
        skSolve(baseSketch);
        opExtrude(context, id + "basePlate", {
            "entities"  : qSketchRegion(id + "basePlateSketch", true),
            "direction" : skPlane.normal,
            "endBound"  : BoundingType.BLIND,
            "endDepth"  : definition.plateThickness
        });

        var topPlane = plane(skPlane.origin + skPlane.normal * definition.plateThickness, skPlane.normal);
        var bearingSketch = newSketchOnPlane(context, id + "bearingRingSketch", { "sketchPlane" : topPlane });
${fsCircle("bearingSketch", "bearingOuter", "0 * inch", "0 * inch", "definition.bearingOuterRadius")}
${fsCircle("bearingSketch", "bearingInner", "0 * inch", "0 * inch", "definition.bearingOuterRadius * 0.58")}
        skSolve(bearingSketch);
        opExtrude(context, id + "steeringBearingRing", {
            "entities"  : qSketchRegion(id + "bearingRingSketch", true),
            "direction" : topPlane.normal,
            "endBound"  : BoundingType.BLIND,
            "endDepth"  : definition.plateThickness
        });

        var forkSketch = newSketchOnPlane(context, id + "forkFootprintSketch", { "sketchPlane" : topPlane });
${fsRect("forkSketch", "leftForkPlate", "-forkOffsetX - definition.forkThickness / 2", "forkYMin", "-forkOffsetX + definition.forkThickness / 2", "forkYMax")}
${fsRect("forkSketch", "rightForkPlate", "forkOffsetX - definition.forkThickness / 2", "forkYMin", "forkOffsetX + definition.forkThickness / 2", "forkYMax")}
${fsRect("forkSketch", "driveMotorBlock", "-definition.wheelWidth", "-halfL * 0.75", "definition.wheelWidth", "-halfL * 0.25")}
        skSolve(forkSketch);
        opExtrude(context, id + "forkAndMotorBodies", {
            "entities"  : qSketchRegion(id + "forkFootprintSketch"),
            "direction" : topPlane.normal,
            "endBound"  : BoundingType.BLIND,
            "endDepth"  : definition.forkHeight
        });

        var wheelPlane = plane(skPlane.origin + skPlane.normal * (definition.plateThickness + wheelR) + skPlane.y * definition.wheelOffset + skPlane.x * (-wheelHalfW), skPlane.x);
        var wheelSketch = newSketchOnPlane(context, id + "wheelSketch", { "sketchPlane" : wheelPlane });
${fsCircle("wheelSketch", "wheelOuter", "0 * inch", "0 * inch", "wheelR")}
${fsCircle("wheelSketch", "wheelBore", "0 * inch", "0 * inch", "definition.shaftBoreRadius")}
        skSolve(wheelSketch);
        opExtrude(context, id + "wheelBody", {
            "entities"  : qSketchRegion(id + "wheelSketch", true),
            "direction" : wheelPlane.normal,
            "endBound"  : BoundingType.BLIND,
            "endDepth"  : definition.wheelWidth
        });`;
  return {
    featureName: "swerveModule",
    featureLabel: "Swerve Module",
    code: buildLocalFeatureScriptFile({ featureName: "swerveModule", featureLabel: "Swerve Module", precondition, body }),
    strategy: "Deterministic operation compiler generated a multi-body swerve module with base plate, steering bearing ring, fork/motor blocks, and wheel/shaft interface; no single-cylinder fallback.",
  };
}

function buildLocalSimpleBox(prompt, dims) {
  const precondition = [
    preconditionPlane(),
    preconditionLength("width", "Width", 0.25, dims.widthInches || 2, 96),
    preconditionLength("height", "Height", 0.25, dims.heightInches || 2, 96),
    preconditionLength("depth", "Depth", 0.25, dims.depthInches || 1, 96),
  ].join("\n");
  const body = `${planeVar()}
        var halfW = definition.width / 2;
        var halfH = definition.height / 2;
        var baseSketch = newSketchOnPlane(context, id + "baseSketch", { "sketchPlane" : skPlane });
${fsRect("baseSketch", "boxProfile", "-halfW", "-halfH", "halfW", "halfH")}
        skSolve(baseSketch);
        opExtrude(context, id + "boxBody", {
            "entities"  : qSketchRegion(id + "baseSketch"),
            "direction" : skPlane.normal,
            "endBound"  : BoundingType.BLIND,
            "endDepth"  : definition.depth
        });`;
  return {
    featureName: dims.featureName || "parametricBox",
    featureLabel: dims.featureLabel || "Parametric Box",
    code: buildLocalFeatureScriptFile({ featureName: dims.featureName || "parametricBox", featureLabel: dims.featureLabel || "Parametric Box", precondition, body }),
    strategy: "Deterministic operation compiler generated a direct solved-sketch extrusion with exposed dimensions.",
  };
}

const OBJECT_SYNONYMS = [["mug", "cup"], ["bracket", "mount"], ["disc", "disk", "rotor"], ["rim", "wheel"], ["plate", "panel"], ["housing", "enclosure", "case"], ["nut", "lugnut"], ["cube", "block"], ["torus", "toru", "ring", "donut", "doughnut"], ["box", "container", "tray"]];
// The thing asked for, ignoring sizes: "a box 50mm x 30mm x 20mm" -> box, "hex nut 1 inch across flats" -> nut.
function promptObjectNoun(prompt) {
  const cleaned = String(prompt || "")
    .replace(/\d+(\.\d+)?\s*(inches|inch|mm|cm|ft|in|m|")?/gi, " ")
    .replace(/\b(x|by|mm|cm|inch|inches|in|wide|tall|long|thick|high|deep|diameter|dia|across|flats|od|id|size|sized|big|small|large|create|make|design|model|build)\b/gi, " ");
  return headNoun(cleaned);
}
function sameObjectKind(prompt, title) {
  const a = promptObjectNoun(prompt);
  const b = headNoun(title);
  if (!a || !b) return false;
  return a === b || OBJECT_SYNONYMS.some(group => group.includes(a) && group.includes(b));
}

// ── Follow-up edits ("make it taller", "add two holes") ─────────────────────
// The AI edits the user's current part instead of starting over, and nothing here is a
// template: every edit is test-built like a new part, errors go back to the AI, and if no
// edit builds the user keeps their working part with an explanation.
function strictPromptSection(header) {
  const start = FEATURESCRIPT_STRICT_SYSTEM_PROMPT.indexOf(header);
  if (start < 0) return "";
  const next = FEATURESCRIPT_STRICT_SYSTEM_PROMPT.indexOf("═══", start + header.length);
  return FEATURESCRIPT_STRICT_SYSTEM_PROMPT.slice(start, next < 0 ? undefined : next).trim();
}

function buildEditSystemPrompt() {
  return [
    "You edit an existing Onshape FeatureScript 2931 custom feature to apply the user's change request.",
    "Rules: keep the file structure (FeatureScript 2931; import; annotation; export const ... = defineFeature(...)); keep every part the request does not mention exactly as it is; expose new sizes as precondition parameters (isLength with LengthBoundSpec, isInteger with IntegerBoundSpec) whose defaults make the requested change; keep the feature name; every length carries units; a Plane has only origin, normal and x (its y direction is cross(plane.normal, plane.x)); angles need radian or degree; join text with ~; merge touching bodies with one opBoolean UNION.",
    strictPromptSection("═══ ONSHAPE TOOL REFERENCE"),
    strictPromptSection("═══ PART KIT"),
    strictPromptSection("═══ RUNTIME RULES"),
    'Return JSON only: {"featureName", "featureLabel", "reasoning", "code"} where code is the COMPLETE edited file.',
  ].filter(Boolean).join("\n\n");
}

// "make it taller", "add two holes", "can you make the cap bigger" are edits; "a black water
// bottle with a hinge cap" is a new part even when a part is open (it was being edited into
// the previous "Desktop Speaker").
export function looksLikeEditRequest(prompt) {
  const text = String(prompt || "").trim().toLowerCase().replace(/^(please|pls|now|ok|okay|and|also|then|can you|could you|i want you to|i want to|let'?s)[\s,]+/g, "").replace(/^(please|can you|could you)\s+/, "");
  const editVerb = /^(make|add|remove|delete|take|change|increase|decrease|reduce|raise|lower|move|shift|rotate|turn|flip|mirror|scale|resize|set|put|double|halve|extend|shorten|lengthen|widen|narrow|thicken|thin|round|fillet|chamfer|cut|drill|hollow|shell|give|replace|swap|use|attach|connect|merge|split|bend|taper|smooth|sharpen|center|align|offset|space|keep|undo|fix|enlarge|shrink)\b/;
  const refersToPart = /\b(it|its|it's|this|that|the part|same part|the same|current|existing|instead)\b/;
  const comparative = /\b(bigger|smaller|taller|shorter|wider|narrower|thicker|thinner|longer|deeper|larger|more|less|fewer)\b/;
  const words = text.split(/\s+/).filter(Boolean);
  // Names the earlier part outright, not just "this duct" inside a new description.
  const namesOldPart = /\b(the (previous|existing|current|last|old) (part|model|design|one|shape)|same part|my part|you (just )?(made|built|generated)|from before)\b/;
  // "Create a 3D model of a blower...", "make me a gear", "give me a vase": a new part, unless the
  // thing being made is a feature such as "make a hole in the top" or "create two slots".
  const creation = text.match(/^(create|generate|design|model|build|draw|produce|construct|sketch|write|make|give)\s+(me\s+)?(a|an|one|two|three|four|five|six|eight|ten|some|another|new|the following)\b\s*(.*)$/);
  if (creation) {
    if (namesOldPart.test(text)) return true;
    if (creation[1] === "give" && !creation[2]) return true;
    const head = creation[4].split(/\b(with|of|that|which|for|using|having|featuring)\b|[,.;:]/)[0];
    const featureNoun = /\b(holes?|slots?|fillets?|chamfers?|cuts?|cutouts?|pockets?|grooves?|notch(es)?|recess(es)?|counterbores?|countersinks?|openings?|bevels?|ribs?|bosses|boss|threads?|engravings?|lettering)\b/;
    if (words.length <= 20 && featureNoun.test(head)) return true;
    // "make another one but taller", "make a bigger one": a variation of the last part.
    if (/\b(one|copy|version|variant)\b/.test(head) && (comparative.test(text) || /\bbut\b/.test(text))) return true;
    return false;
  }
  if (editVerb.test(text)) return true;
  // Feedback on the part that is open: "the holes are missing, add them", "you forgot the handle",
  // "it didn't cut the slots". It started a new part before (a box tube came back as a plain box).
  if (words.length <= 20) {
    const complaint = /\b(?:is|are)\s+(?:missing|gone|wrong|not there|not cut|too \w+)\b|\b(?:forgot|missed|didn'?t|did not|doesn'?t|does not|don'?t see|there (?:is|are) no|has no|have no|no longer)\b/;
    const laterEditVerb = new RegExp(String.raw`(?:[,.;]|\band\b|\bso\b|\bplease\b)\s*(?:please\s+)?` + editVerb.source.replace("^", ""));
    if (complaint.test(text) || laterEditVerb.test(text) || /\b(them|they|these|those)\b/.test(text) && comparative.test(text)) return true;
  }
  // A long, dimensioned description is a new part even if it says "this" or "more" inside it.
  if (words.length > 30) return namesOldPart.test(text);
  if (/^(a|an|one|two|three|four|five|six|some|another|new)\b/.test(text)) return false;
  return refersToPart.test(text) || comparative.test(text);
}

function lastPartInHistory(history) {
  return [...(Array.isArray(history) ? history : [])].reverse()
    .find(turn => turn && typeof turn.code === "string" && /defineFeature\s*\(/.test(turn.code)) || null;
}

async function editFeatureScript(prompt, history, requestId) {
  const last = lastPartInHistory(history);
  const previousCode = last.code;
  const featureName = last.featureName || (previousCode.match(/export\s+const\s+(\w+)/) || [])[1] || "editedPart";
  const featureLabel = last.featureLabel || (previousCode.match(/"Feature Type Name"\s*:\s*"([^"]+)"/) || [])[1] || "Edited Part";
  const steps = history.slice(-5).map(turn => String(turn?.prompt || "").slice(0, 160)).filter(Boolean);
  const slots = keySlotsForStage("generation", 4, `${requestId}:edit`);
  const dims = { featureName, featureLabel, shape: "EDIT", confidence: "HIGH" };
  const done = (code, generationMode, reasoning, warnings = []) => ({
    code, featureName, featureLabel, dims, generationMode,
    completionLevel: generationMode === "edit_not_applied" ? "partial" : "full",
    thinking: reasoning, warnings, omissions: [],
    orchestration: { status: "completed", passes: { generation: { selectedCandidateId: generationMode } } },
  });
  // How many pieces the part had before the edit: an edit must not leave new loose pieces.
  const baseline = await localBuildFeatureScript(previousCode);
  const baseBodies = Math.max(1, baseline.metrics?.bodies || 1);
  let builtWithProblem = null;
  let feedback = null;
  for (let attempt = 0; attempt < 4; attempt += 1) {
    reportProgress(attempt === 0 ? "Writing the edit" : `Fixing the edit (attempt ${attempt + 1}): ${String(feedback?.[0] || "").replace(/\s+/g, " ").slice(0, 900)}`);
    const user = [
      `PART SO FAR (requests, oldest first): ${steps.join(" -> ") || "(unknown)"}`,
      `CHANGE REQUEST: ${prompt}`,
      "CURRENT CODE (it builds in Onshape):",
      stripPartKit(previousCode), // the kit helpers are added back automatically
      ...(feedback ? ["YOUR LAST EDIT FAILED THESE CHECKS. Fix every one:", ...feedback.map(message => `- ${message}`)] : []),
    ].join("\n");
    try {
      const fitted = fitGenerationMessages(buildEditSystemPrompt(), user);
      const raw = await chat([
        { role: "system", content: fitted.system },
        { role: "user", content: fitted.user },
      ], selectCodeGenerationModel(), codeGenerationFallbackModels(selectCodeGenerationModel()), {
        stage: "generation",
        affinity: `${requestId}:edit:${attempt}`,
        keySlot: slots[attempt % slots.length],
        fullCode: true,
        maxCompletionTokens: GROQ_CODE_MAX_COMPLETION_TOKENS,
        jsonSchema: FEATURESCRIPT_GENERATION_JSON_SCHEMA,
      });
      const parsed = parseFeatureScriptJson(raw, dims);
      if (!parsed?.code) {
        feedback = ["Return only the JSON object, with the complete edited file in code."];
        continue;
      }
      const strict = await applyOnshapeCompileCheck(validateFeatureScriptStrict(parsed.code));
      if (strict.ok) {
        const bodies = strict.localBuild?.metrics?.bodies || 0;
        const notes = (strict.localBuild?.notes || []).join(" ");
        // An "edit" that leaves the part exactly as it was ("the holes are missing, add them"
        // came back as the same tube with no holes, shown as done).
        const before = baseline.metrics || {};
        const after = strict.localBuild?.metrics || {};
        const same = (a, b) => Number.isFinite(a) && Number.isFinite(b) && Math.abs(a - b) <= 1e-4 * Math.max(Math.abs(a), Math.abs(b), 1);
        const unchanged = same(before.volume_mm3, after.volume_mm3) && same(before.area_mm2, after.area_mm2);
        // Holes the original request (or this one) asked for that are still not there.
        const holesWanted = requestedHoleCount([...steps, prompt].join(". "));
        const holesShort = holesWanted && Number.isFinite(after.cylinder_faces) && after.cylinder_faces < holesWanted;
        const problem = bodies > baseBodies
          ? `the part now has ${bodies} separate pieces (it had ${baseBodies}). New geometry must attach to the existing body: overlap it and merge (opBoolean UNION or kitMerge), or subtract it if it is a cavity, drawer opening or hole (opBoolean SUBTRACTION or kitCut).`
          : unchanged
            ? `the part is exactly the same as before (same volume and surface area), so "${prompt}" was not applied. Change the geometry itself: add, cut or resize what the request asks for, and check that each cutter actually overlaps the part.${holePlacementHint(steps.join(" "))}`
            : holesShort
              ? `the request asks for ${holesWanted} holes, but the part has only ${after.cylinder_faces} round faces, so holes are still missing. Place every hole cutter so it passes through the wall (centered on the wall, longer than it is thick), and remove them all in one kitCut.${holePlacementHint(steps.join(" "))}`
              : notes;
        if (problem) {
          builtWithProblem = { code: strict.code, reasoning: parsed.reasoning, problem };
          feedback = [`The edit built, but ${problem} Keep everything else the same.`];
          console.log(`[AI] Edit attempt ${attempt + 1} builds, but ${problem.slice(0, 140)}`);
          continue;
        }
        console.log(`[AI] Edit applied on attempt ${attempt + 1}${describeBuildChecks(strict)}.`);
        return done(strict.code, "edit_applied", parsed.reasoning || `Applied: ${prompt}`);
      }
      const built = await firstCandidateThatBuilds([strict.code]);
      if (built) return done(built.code, "edit_applied", parsed.reasoning || `Applied: ${prompt}`, ["The rules check flagged this edit, but it built in both local test builds."]);
      feedback = [...strict.fatalIssues, ...strict.blockingIssues].slice(0, 8).map(issue => issue.message);
      console.log(`[AI] Edit attempt ${attempt + 1} failed: ${String(feedback[0] || "").slice(0, 160)}`);
    } catch (err) {
      feedback = [`The previous attempt failed: ${String(err.message || err).slice(0, 200)}`];
    }
  }
  if (builtWithProblem) {
    return done(builtWithProblem.code, "edit_applied", builtWithProblem.reasoning || `Applied: ${prompt}`,
      [`Check this part before using it: ${builtWithProblem.problem.slice(0, 260)}`]);
  }
  return done(previousCode, "edit_not_applied", "The change could not be made in a way that builds, so the part is unchanged.",
    [`Could not apply "${prompt}" in a way that builds, so your previous part is returned unchanged. Try describing the change differently.`]);
}

async function firstCandidateThatBuilds(codes) {
  for (const code of [...new Set(codes.filter(Boolean))]) {
    const build = await localBuildFeatureScript(code);
    if (build.ok !== true && !build.unsupported) continue;
    let sim = null;
    try { sim = await simulateFeatureScript(code, { render: false }); } catch { sim = null; }
    if (sim?.available && sim.errors?.length && !sim.gaps?.length) continue;
    // FS-Lite could not judge it (a function it lacks): only a clean simulator build counts.
    if (build.ok !== true && !(sim?.available && sim.builds && !sim.gaps?.length)) continue;
    return { code, bodies: build.metrics?.bodies || 0 };
  }
  return null;
}

// A short reason when the test builds show the code definitely fails (not a checker gap),
// otherwise null (builds, or the checkers are not available).
async function knownBuildFailure(code) {
  const build = await localBuildFeatureScript(code);
  if (build.ok === false) return String(build.error || "the test build failed").split("\n")[0].slice(0, 160);
  let sim = null;
  try { sim = await simulateFeatureScript(code, { render: false }); } catch { sim = null; }
  if (sim?.available && sim.errors?.length && !sim.gaps?.length) return String(sim.errors[0]).slice(0, 160);
  return null;
}

/**
 * Why a recovery result must not be returned, or "" when it may be. Only a definite failure
 * counts: when the checkers cannot run (ok:null), the rules check stays the only gate.
 */
async function recoveryBuildFailure(code) {
  if (!code) return "";
  const failure = await knownBuildFailure(code);
  return failure ? `it did not build: ${failure}` : "";
}

// "the <N>-part dataset" once the part library is loaded, so the number follows whatever
// data is installed; plain wording before that (or with no library at all).
function datasetLabel() {
  const parts = libraryInfo().parts;
  return parts ? `the ${parts.toLocaleString("en-US")}-part dataset` : "the CAD part dataset";
}

// "a bevel gear" must not come back as a spur gear labelled Bevel Gear.
const NOT_A_PLAIN_SPUR_GEAR = /\b(racks?|worms?|bevel|helical|herringbone|planetary|internal|ring gear|pairs?|two gears|gear ?(box|train|set)|ratchet|sprocket)\b/i;

// Same word give or take one typo ("candel" / "candle").
function closeSpelling(a, b) {
  if (a === b) return true;
  if (Math.min(a.length, b.length) < 4 || Math.abs(a.length - b.length) > 1) return false;
  let i = 0;
  while (i < a.length && a[i] === b[i]) i += 1;
  const rest = (x, y) => a.slice(x) === b.slice(y);
  return rest(i + 1, i + 1) || rest(i + 1, i) || rest(i, i + 1) || (a[i] === b[i + 1] && a[i + 1] === b[i] && rest(i + 2, i + 2));
}

// The word in front of the object must fit the example too: a U bracket is not the L bracket,
// a bed frame is not the picture frame, a key shaft is not the stepped shaft. Sizes, units and
// filler words ("a", "coffee", "small") do not count.
function kindWordClash(prompt, title) {
  const example = loadFsExampleLibrary().find(entry => entry.title === title);
  const head = promptObjectNoun(prompt);
  if (!example || !head) return false;
  const words = String(prompt || "").toLowerCase()
    .split(/\b(?:with|for|that|which|having|where|made|in|on|at|of|and|featuring|consisting)\b/)[0]
    .split(/[^a-z0-9]+/).filter(Boolean);
  const singular = w => (w.length > 3 && w.endsWith("s") && !w.endsWith("ss") ? w.slice(0, -1) : w);
  const at = words.findLastIndex(w => w === head || singular(w) === head);
  const before = at > 0 ? words[at - 1] : null;
  if (!before || /\d/.test(before) || EXAMPLE_FILLER.has(before)) return false;
  if (/^(x|by|mm|cm|inch|inches|in|ft|wide|tall|long|thick|high|deep|diameter|dia|across|flats|od|id|size|sized|big|small|large|tiny|huge)$/.test(before)) return false;
  const keywords = example.keywords.map(k => k.toLowerCase());
  const vocab = [...new Set([...title.toLowerCase().split(/[\s-]+/), ...keywords, ...keywords.flatMap(k => k.split(/[\s-]+/))])];
  return !vocab.some(word => closeSpelling(word, before) || closeSpelling(word, singular(before)));
}

// The hand-checked example for the same kind of object, ahead of the dataset: the dataset's
// closest match is often a different thing. Not when the prompt counts something (4 holes) that
// the example has no setting for; a dataset part with that many may fit better.
function curatedFallback(prompt, dims) {
  const result = buildGuaranteedFeatureScript(prompt, dims);
  if (result?.generationMode !== "guaranteed_curated_example") return null;
  if (kindWordClash(prompt, result.featureLabel)) return null;
  const counted = parsePromptMeasurements(prompt).counts.length > 0;
  return counted && !/\bisInteger\s*\(/.test(result.code) ? null : result;
}

const DATASET_NAMES = {
  example: "hand-checked examples",
  standard: "standard parts (BenchCAD and ai-cad)",
  deepcad: "DeepCAD/Text2CAD dataset",
};

/**
 * The AI picks the part from the datasets (datasetChooser.js): candidates from the hand-checked
 * examples, the standard parts and the DeepCAD library, one short model call, then the pick is
 * test-built. Returns { fit: "exact" | "close", candidate, reason, result } or null.
 */
// Objects that really are one extruded outline, where a flat DeepCAD part is right (a pipe
// bracket with a circular opening was swapped for an L bracket).
const NATURALLY_FLAT_OBJECTS = /\b(brackets?|plates?|clips?|gaskets?|washers?|shims?|spacers?|panels?|signs?|tags?|keys?|hooks?|levers?|cards?|rulers?|combs?|coasters?|stencils?|templates?|labels?|badges?|bookmarks?|wrench(?:es)?|spatulas?|blades?|links?|straps?|clamps?|lids?|covers?|flanges?|gears?|sprockets?|cams?|cranks?)\b/i;

/** A part whose thinnest size is under 30 % of its middle size: one extruded outline (the DeepCAD bottle was exactly 25 %). */
export function isFlatSlab(build) {
  const box = build?.metrics?.bbox_mm;
  if (!build?.ok || !Array.isArray(box) || box.length !== 6) return false;
  const [thin, middle] = [box[3] - box[0], box[4] - box[1], box[5] - box[2]].sort((a, b) => a - b);
  return middle > 0 && thin / middle < 0.3;
}

async function aiDatasetChoice(prompt, dims, requestId) {
  let chooser;
  let candidates;
  try {
    chooser = await import("./datasetChooser.js");
    candidates = chooser.gatherCandidates(prompt, { examples: selectFsExamplesForPrompt(prompt, dims, 6, 1) });
  } catch (err) {
    console.warn(`[AI] Dataset candidates failed: ${err.message}`);
    return null;
  }
  if (!candidates.length) return null;
  reportProgress(`Letting the AI choose from ${candidates.length} dataset parts`);
  let choice = null;
  try {
    const raw = await chat(chooser.choiceMessages(prompt, candidates), "openai/gpt-oss-120b", ["openai/gpt-oss-20b"], {
      stage: "generation",
      affinity: `${requestId}:choose`,
      maxCompletionTokens: 900,
      reasoningEffort: "low",
      jsonSchema: chooser.CHOICE_JSON_SCHEMA,
    });
    choice = chooser.readChoice(parseLenientJson(raw), candidates);
  } catch (err) {
    console.warn(`[AI] Dataset choice failed: ${String(err?.message || err).slice(0, 160)}`);
    return null;
  }
  console.log(`[AI] Dataset choice: ${choice ? `${choice.candidate.id} ${choice.fit} "${choice.candidate.name.slice(0, 90)}"` : "none"}`);
  if (!choice) return null;
  // A standard part has one dialog size, "Scale (%)": it cannot be "exact" for a prompt that asks
  // for an angle or for several separate sizes (the chooser said a phone stand's back "can be set
  // to a 15° tilt").
  if (choice.fit === "exact" && choice.candidate.source === "standard"
    && (/\d\s*(?:°|deg(?:rees?)?\b)/i.test(prompt) || countStatedSizes(prompt) >= 2)) {
    console.log("[AI] A standard part only scales; the prompt asks for an angle or several sizes, so it is a close fit.");
    choice = { ...choice, fit: "close", reason: `${choice.reason} It only scales as a whole, so the angle or separate sizes asked for are not set.` };
  }
  let result = await buildDatasetChoice(prompt, choice, dims);
  // Many DeepCAD "objects" are one extruded outline: "a bottle with a screw cap" came back as a
  // 10 mm-thick bottle silhouette while the hand-checked revolved Bottle With Neck was on the list.
  // A flat slab loses to a hand-checked example of the same object.
  if (result && choice.candidate.source === "deepcad" && !NATURALLY_FLAT_OBJECTS.test(prompt)) {
    const example = candidates.find(c => c.source === "example" && sameObjectKind(prompt, c.name));
    const build = example ? await localBuildFeatureScript(result.code).catch(() => null) : null;
    if (example && isFlatSlab(build)) {
      const swapped = await buildDatasetChoice(prompt, { candidate: example, fit: choice.fit, reason: `The DeepCAD pick was a flat outline, so the hand-checked "${example.name}" is used instead.` }, dims);
      if (swapped) {
        console.log(`[AI] The DeepCAD pick is a flat outline; using the hand-checked "${example.name}" instead.`);
        choice = { ...choice, candidate: example };
        result = swapped;
      }
    }
  }
  if (!result) console.log(`[AI] The chosen dataset part ${choice.candidate.id} did not build as one piece; not used.`);
  // Any pick (an example too) is only close when the prompt states a tilt the part has no way to
  // take: "a laptop stand angled 12 degrees" got the hand-checked Laptop Stand, whose slope comes
  // from its height and depth, returned as exact. Kept as the backup if the AI does no better.
  if (result && choice.fit === "exact" && statedTiltFeedback(prompt, result.code)) {
    console.log("[AI] The dataset pick has no setting for the tilt asked; it is a close fit.");
    choice = { ...choice, fit: "close", reason: `${choice.reason} (It has no setting for the ${statedTiltAngle(prompt)} degree tilt asked.)` };
    result = (await buildDatasetChoice(prompt, choice, dims)) || result;
  }
  return result ? { ...choice, result } : null;
}

/**
 * A standard part's only dialog size is "Scale (%)". When the prompt states the part's main size
 * ("a pulley wheel 60 mm diameter"), set the scale so the part's largest size matches it (a 60 mm
 * pulley came back at the BenchCAD original's 250 mm). Proportions stay the original's.
 * Returns { code, scale, note } or null when the prompt gives no main size.
 */
export async function scaleStandardPartToPrompt(code, prompt, build = null) {
  if (!/isInteger\(definition\.scale,\s*\{\s*\(unitless\)\s*:\s*\[\s*10\s*,\s*100\s*,\s*1000\s*\]/.test(code)) return null;
  const parsed = parsePromptMeasurements(prompt);
  const main = [
    ...(parsed.triple || []),
    ...parsed.lengths.filter(l => /^(diameter|radius|length|cube|acrossFlats)$/.test(l.role))
      .map(l => (l.role === "radius" ? 2 * l.inches : l.inches)),
  ];
  // "80 mm wide" is the part's width, not its largest size (a phone stand came out 44 mm wide).
  // The converted parts keep CadQuery's layout: X is the width, Y the depth, Z the height.
  const axisOf = { width: 0, depth: 1, height: 2 };
  const along = parsed.lengths.filter(l => l.role in axisOf);
  // "a flat washer for an M8 bolt" came back at the BenchCAD washer's 10 mm (an M5 size). A thread
  // size gives a washer's outside diameter (about 2 d, ISO 7089) and a nut's width across corners
  // (about 1.6 d across flats, so 1.85 d across corners).
  const label = (code.match(/"Feature Type Name"\s*:\s*"([^"]+)"/) || [])[1] || "";
  if (!main.length && !along.length && parsed.threadDiameter) {
    if (/washer/i.test(label)) main.push(parsed.threadDiameter * 2);
    else if (/\bnut\b/i.test(label)) main.push(parsed.threadDiameter * 1.85);
  }
  if (!main.length && !along.length) return null;
  const built = build || await localBuildFeatureScript(code);
  const box = built?.metrics?.bbox_mm;
  if (!built?.ok || !box) return null;
  const extents = [box[3] - box[0], box[4] - box[1], box[5] - box[2]];
  const largestMm = Math.max(...extents);
  if (!(largestMm > 0)) return null;
  let askedMm;
  let currentMm;
  if (main.length) {
    askedMm = Math.max(...main) * 25.4;
    currentMm = largestMm;
  } else {
    askedMm = along[0].inches * 25.4;
    currentMm = extents[axisOf[along[0].role]];
    if (!(currentMm > 0)) return null;
  }
  const scale = Math.max(10, Math.min(1000, Math.round(100 * askedMm / currentMm)));
  if (scale === 100) return null;
  const scaled = code.replace(/(isInteger\(definition\.scale,\s*\{\s*\(unitless\)\s*:\s*\[\s*10\s*,\s*)100(\s*,\s*1000\s*\])/, `$1${scale}$2`);
  const sizeText = Number((askedMm).toPrecision(3));
  const which = main.length ? "largest size" : along[0].role;
  return { code: scaled, scale, note: `Scaled to ${scale} % so its ${which} is about ${sizeText} mm as asked; the other sizes keep the original's proportions. Change "Scale (%)" in the feature dialog.` };
}

async function buildDatasetChoice(prompt, { candidate, fit, reason }, dims = {}) {
  const { source, ref } = candidate;
  let code;
  let featureLabel;
  let note = "";
  if (source === "deepcad") {
    const { buildChosenLibraryPart } = await import("./deepcadService.js");
    const label = dims.featureLabel && !/\s(with|for|to|that)\s/i.test(dims.featureLabel) ? dims.featureLabel : null;
    const built = await buildChosenLibraryPart(prompt, ref, { featureLabel: label }).catch(() => null);
    if (!built?.code) return null;
    code = built.code;
    featureLabel = built.featureLabel;
    note = built.warnings?.find(w => /^No size in the prompt/.test(w)) || "";
    // Some DeepCAD parts are near sheets (a pipe bracket 0.5 mm thick and 50 mm long): not a part.
    const sheet = await localBuildFeatureScript(code).catch(() => null);
    const box = sheet?.metrics?.bbox_mm;
    if (sheet?.ok && Array.isArray(box) && box.length === 6) {
      const [thin, , large] = [box[3] - box[0], box[4] - box[1], box[5] - box[2]].sort((a, b) => a - b);
      if (large > 0 && thin / large < 0.02) {
        console.log(`[AI] The chosen DeepCAD part is a sheet (${thin.toFixed(2)} mm thick, ${large.toFixed(0)} mm long); not used.`);
        return null;
      }
    }
  } else {
    if (source === "example") {
      const customized = applyPromptToExample(ref.content, prompt);
      code = customized.applied.length > 0 && validateFeatureScriptStrict(customized.code).ok ? customized.code : ref.content;
      featureLabel = ref.title;
    } else {
      code = ref.code;
      featureLabel = ref.label;
      note = 'Sizes are millimeters; change "Scale (%)" in the feature dialog.';
      const scaled = await scaleStandardPartToPrompt(code, prompt);
      if (scaled) ({ code, note } = scaled);
    }
    const build = await localBuildFeatureScript(code);
    if (build.ok === false) return null;
    if ((build.metrics?.bodies || 1) > 1 && !namesSeveralParts(prompt)) return null;
  }
  const featureName = code.match(/export const (\w+)/)?.[1] || "datasetPart";
  const from = DATASET_NAMES[source];
  const warnings = [fit === "exact"
    ? `Picked by the AI from the ${from}: "${candidate.name.slice(0, 120)}". ${reason}`
    : `Closest design the AI found in the ${from}: "${candidate.name.slice(0, 120)}". It is the same kind of object but not everything you asked for: ${reason}`];
  if (note) warnings.push(note);
  return {
    code,
    featureName,
    featureLabel,
    thinking: `The AI compared ${from} candidates with the request and chose "${candidate.name.slice(0, 120)}" (${fit} fit): ${reason} It was test-built before being returned.`,
    reasoning: `Chosen by the AI from the ${from}: "${candidate.name.slice(0, 120)}".`,
    dims: { shape: "DATASET_PART", featureName, featureLabel, confidence: fit === "exact" ? "HIGH" : "MEDIUM" },
    generationMode: fit === "exact" ? "dataset_choice" : "dataset_choice_close",
    completionLevel: "full",
    warnings,
    omissions: [],
    orchestration: { status: "completed", completionLevel: "full", failedPass: null, passes: { fallback: { used: `dataset_choice:${source}` } }, warnings: [], omissions: [] },
  };
}

async function datasetLibraryFallback(prompt) {
  reportProgress(`Looking for the closest real part in ${datasetLabel()}`);
  try {
    const { generateFromLibrary } = await import("./deepcadService.js");
    const result = await generateFromLibrary(prompt);
    if (!result?.code) return null;
    console.log(`[AI] Dataset fallback: "${result.model?.match?.slice(0, 80)}" (${result.verification?.verdict})`);
    return {
      code: result.code,
      featureName: result.featureName,
      featureLabel: result.featureLabel,
      reasoning: `AI generation did not produce a part that builds, so the closest real part from the DeepCAD/Text2CAD dataset was used: "${result.model?.match}".`,
      generationMode: "dataset_library",
      completionLevel: "full",
      warnings: result.warnings || [],
      omissions: [],
    };
  } catch (err) {
    console.warn(`[AI] Dataset fallback failed: ${err.message}`);
    return null;
  }
}

// A hand-checked example that clearly matches the prompt: at least two words the user typed
// (score 4; one word scores under 3) and the same kind of object, with the prompt's sizes put
// into its dialog when that still validates. null when nothing matches that well.
export function strongCuratedExample(prompt, dims, { minScore = 4 } = {}) {
  if (dims?.shape === "GEAR_SPUR" && !NOT_A_PLAIN_SPUR_GEAR.test(prompt)) return null;
  const [example] = selectFsExamplesForPrompt(prompt, dims, 8, minScore).filter(candidate => sameObjectKind(prompt, candidate.title));
  if (!example) return null;
  const customized = applyPromptToExample(example.content, prompt);
  const useCustomized = customized.applied.length > 0 && validateFeatureScriptStrict(customized.code).ok;
  const code = useCustomized ? customized.code : example.content;
  if (!validateFeatureScriptStrict(code).ok) return null;
  const fromPrompt = useCustomized ? customized.applied.filter(entry => entry.source === "prompt") : [];
  return { example, code, sizes: fromPrompt.map(entry => `${entry.name} = ${entry.value}`).join(", ") };
}

export function buildGuaranteedFeatureScript(prompt, dims, learningContext = {}, retrieval = null, decomposition = null) {
  // Best worst-case first: if a compile-verified curated example matches the prompt,
  // return THAT instead of a generic primitive. A quota-starved "create a pen" then
  // still yields the detailed pen (barrel + lofted tip + clip), never a bar named
  // "Pen" — every example in data/fs_examples has passed the real Onshape compiler.
  // minScore 2 = at least one word the user actually typed must match the example;
  // an inferred-shape-only match (score 1) is too weak to substitute a whole design.
  // The example must be the same kind of object (2026-10-22 batch: "cable clip" returned the
  // pen-with-clip example, "soap dish" a mounting plate, "bottle cap" a bottle).
  const matchedExamples = dims?.shape === "GEAR_SPUR" && !NOT_A_PLAIN_SPUR_GEAR.test(prompt) ? [] : selectFsExamplesForPrompt(prompt, dims, 8, 2)
    .filter(example => sameObjectKind(prompt, example.title));
  if (matchedExamples.length) {
    const example = matchedExamples[0];
    // Put the sizes and counts the prompt asked for into the example's dialog
    // defaults; keep the stock example if that would not validate.
    const customized = applyPromptToExample(example.content, prompt);
    const useCustomized = customized.applied.length > 0 && validateFeatureScriptStrict(customized.code).ok;
    const exampleCode = useCustomized ? customized.code : example.content;
    const strictExample = validateFeatureScriptStrict(exampleCode);
    if (strictExample.ok) {
      const fromPrompt = useCustomized ? customized.applied.filter(entry => entry.source === "prompt") : [];
      const warning = fromPrompt.length
        ? `AI generation was unavailable, so the compile-verified "${example.title}" example was returned with your sizes applied (${fromPrompt.map(entry => `${entry.name} = ${entry.value}`).join(", ")}${useCustomized && customized.applied.length > fromPrompt.length ? "; other sizes scaled to match" : ""}). Check the dialog parameters.`
        : `AI generation was unavailable, so the compile-verified "${example.title}" example was returned; edit its dialog parameters to fit your dimensions.`;
      return {
        code: exampleCode,
        featureName: example.id.replace(/[^a-zA-Z0-9_]/g, ""),
        featureLabel: example.title,
        reasoning: `Returned the curated ${example.title} example as the guaranteed result. ${example.lesson || ""}`.trim(),
        dims,
        generationMode: "guaranteed_curated_example",
        completionLevel: "full",
        warnings: [warning],
        omissions: [],
        orchestration: {
          status: "completed",
          completionLevel: "full",
          failedPass: null,
          passes: {
            generation: {
              selectedCandidateId: "guaranteed_curated_example",
              fallbackUsed: `curated_example:${example.id}`,
            },
          },
          warnings: [warning],
          omissions: [],
        },
      };
    }
  }

  // The hand-written operation compiler made unrelated shapes in batch tests (a "Belt Driven
  // Side Plate" for a timing pulley), so it is off unless CAD_GUARANTEED_OPERATION_COMPILER=true.
  const robustResult = GUARANTEED_OPERATION_COMPILER ? buildLocalRobustFeatureScript(prompt, dims, decomposition, retrieval, learningContext) : null;
  if (robustResult?.code) {
    const strict = validateFeatureScriptStrict(robustResult.code);
    return {
      code: robustResult.code,
      featureName: robustResult.featureName || dims.featureName || "guaranteedFeature",
      featureLabel: robustResult.featureLabel || dims.featureLabel || "Guaranteed Feature",
      reasoning: robustResult.strategy || "Generated a deterministic FeatureScript because the AI path was uncertain.",
      dims,
      generationMode: "guaranteed_operation_compiler",
      completionLevel: strict.ok ? "full" : "partial",
      warnings: ["Generated a deterministic FeatureScript so the pipeline never returns an empty or omitted result."],
      omissions: [],
      orchestration: {
        status: "completed",
        completionLevel: strict.ok ? "full" : "partial",
        failedPass: null,
        passes: {
          generation: {
            selectedCandidateId: "guaranteed_fallback",
            fallbackUsed: "deterministic",
          },
        },
        warnings: ["Generated a deterministic FeatureScript so the pipeline never returns an empty or omitted result."],
        omissions: [],
      },
    };
  }

  // A plain box labelled "Brake Disc" is worse than an honest message (batch tests: a 305 mm
  // stick for a brake disc). Without CAD_GUARANTEED_BOX_FALLBACK=true the user is told to retry.
  // A gear has a real, validated parametric template (involute teeth), so use it.
  if (dims?.shape === "GEAR_SPUR") {
    const emptyRetrieval = { summaries: [], docRows: [], dbRows: [], datasetRows: [], sourceRows: [] };
    const context = { examples: [], memoryMatches: [], featureScriptDocs: [], notes: [], ...(learningContext || {}) };
    const gearDims = {
      numTeeth: 20, heightInches: dims.faceWidthInches || 0.5, ...dims,
      radiusInches: Number.isFinite(dims.radiusInches) ? dims.radiusInches : (dims.pitchRadiusInches || 1),
    };
    const gear = buildGearTemplateResult(prompt, gearDims, context, retrieval || emptyRetrieval, ["Used the validated spur gear template."]);
    if (gear?.code) return gear;
  }
  if (!GUARANTEED_BOX_FALLBACK) {
    const message ="The AI could not make a part that builds this time (the free AI service may be busy). Please try again in a minute, or describe the part a little differently.";
    return {
      code: "",
      featureName: dims.featureName || "part",
      featureLabel: dims.featureLabel || "Part",
      reasoning: message,
      dims,
      generationMode: "no_buildable_result",
      completionLevel: "failed",
      warnings: [message],
      omissions: [],
      orchestration: { status: "failed", completionLevel: "failed", failedPass: "generation", passes: {}, warnings: [message], omissions: [] },
    };
  }
  const fallback = buildLocalSimpleBox(prompt, dims);
  const strict = validateFeatureScriptStrict(fallback.code || "");
  return {
    code: fallback.code || "",
    featureName: fallback.featureName || dims.featureName || "guaranteedFeature",
    featureLabel: fallback.featureLabel || dims.featureLabel || "Guaranteed Feature",
    reasoning: fallback.strategy || "Generated a minimal guaranteed FeatureScript fallback because no richer candidate could be validated.",
    dims,
    generationMode: "guaranteed_fallback",
    completionLevel: strict.ok ? "full" : "partial",
    warnings: ["Generated a deterministic FeatureScript so the pipeline never returns an empty or omitted result."],
    omissions: ["The guaranteed fallback uses a conservative parametric box structure when the prompt is uncertain or the AI path fails."],
    orchestration: {
      status: "completed",
      completionLevel: strict.ok ? "full" : "partial",
      failedPass: null,
      passes: {
        generation: {
          selectedCandidateId: "guaranteed_fallback",
          fallbackUsed: "deterministic",
        },
      },
      warnings: ["Generated a deterministic FeatureScript so the pipeline never returns an empty or omitted result."],
      omissions: ["The guaranteed fallback uses a conservative parametric box structure when the prompt is uncertain or the AI path fails."],
    },
  };
}

function buildLocalRobustFeatureScript(prompt, dims, decomposition = null, retrieval = null, learningContext = {}) {
  const operationPlan = buildDeterministicOperationPlan(prompt, dims, decomposition, retrieval);
  const result = compileOperationPlanToFeatureScript(operationPlan, prompt, dims, retrieval);
  if (!result?.code) return null;
  const code = sanitizeFeatureScript(result.code).code;
  const validationIssues = validateFeatureScript(code);
  const fatalIssues = hasFatalFeatureScriptPatterns(code);
  const downstreamOps = (code.match(/\bop(Extrude|Revolve|Loft|Sweep|Boolean|Fillet|Chamfer|Pattern)\s*\(/g) || []).length;
  const complex = isComplexAssemblyPrompt(prompt);
  const localRetrieval = retrieval || buildLocalRetrievalFallback(prompt, dims, learningContext, decomposition);

  if (complex && downstreamOps < 3) {
    return {
      ...result,
      code: "",
      blockers: ["Deterministic operation compiler refused to collapse a complex assembly into too few operations."],
      retrieval: localRetrieval,
    };
  }
  // Only block on truly fatal issues — non-fatal validation warnings should not prevent delivery.
  if (fatalIssues.length) {
    return {
      ...result,
      code: "",
      blockers: [
        ...fatalIssues.map(issue => issue.message),
        ...validationIssues.slice(0, 2).map(issue => `Warning: ${issue.message}`),
      ],
      retrieval: localRetrieval,
    };
  }
  return {
    ...result,
    code,
    operationPlan,
    retrieval: localRetrieval,
    validationIssues,
    fatalIssues,
    strategy: `${result.strategy} Source precedence: ${sourcePrecedenceList().join(" -> ")}.`,
  };
}

function buildCompletedLocalResult(prompt, dims, learningContext, orchestration, localResult, reason = "") {
  const retrieval = localResult.retrieval || buildLocalRetrievalFallback(prompt, dims, learningContext);
  const warnings = uniqueStrings(localResult.warnings || []);
  const omissions = uniqueStrings(localResult.omissions || []);
  const strict = validateFeatureScriptStrict((localResult.code || ""));
  const blockingIssueCount = (strict?.blockingIssueCount ?? 0);
  const fatalIssueCount = (strict?.fatalIssueCount ?? 0);
  const strictGateStatus = strict.ok ? "pass" : "fail";

  const completedOrchestration = {
    ...(orchestration || {}),
    status: "completed",
    completionLevel: omissions.length || fatalIssueCount || blockingIssueCount ? "partial" : "full",
    failedPass: null,
    orchestration: {
      ...(orchestration || {}),
    },
    localRepair: {
      status: "completed",
      reason,
      strategy: localResult.strategy,
    },
    keySlotsUsed: buildKeySlotUsage(),
    provenance: {
      dbRows: normalizeRetrievedRows(retrieval.dbRows || [], "db"),
      datasetRows: normalizeRetrievedRows(retrieval.datasetRows || [], "dataset"),
      sourceRows: normalizeRetrievedRows(retrieval.sourceRows || [], "source"),
      operationRows: normalizeRetrievedRows(retrieval.operationRows || [], "operation"),
      tab_citations: Array.isArray(learningContext.tabCitations) ? learningContext.tabCitations : [],
    },
    blockers: [],
    warnings,
    omissions,
  };
  if (!completedOrchestration.passes) completedOrchestration.passes = {};
  completedOrchestration.passes.operationCompiler = {
    status: "completed",
    strategy: localResult.strategy,
  };
  const thinking = buildThinkingTrace(prompt, dims, {
    generationMode: omissions.length ? "four_pass_operation_compiler_partial" : "four_pass_operation_compiler",
    learningExamples: learningContext.examples.length,
    customReasoning: localResult.strategy,
    orchestration: completedOrchestration,
  });
  return {
    code: localResult.code,
    featureName: localResult.featureName || dims.featureName,
    featureLabel: localResult.featureLabel || dims.featureLabel,
    thinking,
    dims,
    generationMode: omissions.length ? "four_pass_operation_compiler_partial" : "four_pass_operation_compiler",
    completionLevel: omissions.length ? "partial" : "full",
    warnings,
    omissions,
    orchestration: completedOrchestration,
  };
}

// Helper: Generate FeatureScript using AI deep thinking (no templates)
async function generateWithAiThinking(prompt, dims, learningContext, requestId) {
  try {
    console.warn(`[AI] Generating FeatureScript with deep thinking (recovery path) for request=${requestId}`);
    // The design brief and dataset references from the main attempts, so the recovery part
    // still has the object's real components (without them it came back as one plain block).
    const planLines = [
      ...(dims.designBrief ? ["DESIGN BRIEF (model every component, with the PART KIT where a box, bar or cylinder fits; attached pieces overlap so one UNION merges them):", dims.designBrief] : []),
      ...(dims.datasetRefs ? [dims.datasetRefs, "END_DATASET_REFS"] : []),
    ].join("\n");
    const recoveryPrompt = `USER REQUEST: ${prompt}
${planLines ? `\n${planLines}\n` : ""}
DIMENSIONS:
${JSON.stringify({
  featureName: dims.featureName,
  shape: dims.shape,
  widthInches: dims.widthInches,
  heightInches: dims.heightInches,
  depthInches: dims.depthInches,
  radiusInches: dims.radiusInches,
  holeRadiusInches: dims.holeRadiusInches,
  filletRadiusInches: dims.filletRadiusInches,
}, null, 2)}

${buildValidatedTemplateDirective(prompt, dims)}

${buildFsExamplePromptBlock(prompt, dims)}

INSTRUCTIONS:
- Generate complete, compile-safe FeatureScript 2931 code for the requested shape
- Use deep thinking to analyze the request and determine the best approach
- Expose user-editable parameters in the precondition
- Follow all FeatureScript naming conventions and syntax rules
- Return only JSON with featureName, featureLabel, reasoning, and code fields
- Never block — always produce valid, working code even if simplified`;

    // Same prompt budget as the GTF loop (unbudgeted, this 413'd at ~7500 tokens).
    const fitted = fitGenerationMessages(withLearningContext(buildSystemPromptForRequest(prompt), learningContext), recoveryPrompt);
    const raw = await chat(
      [
        { role: "system", content: fitted.system },
        { role: "user", content: fitted.user }
      ],
      selectCodeGenerationModel(),
      codeGenerationFallbackModels(selectCodeGenerationModel()),
      {
        stage: "generation",
        affinity: `${requestId}:ai_thinking_recovery`,
        keySlot: "k7",
        fullCode: true,
        maxCompletionTokens: GROQ_CODE_MAX_COMPLETION_TOKENS,
        groqMaxCompletionTokens: groqCompletionBudget(fitted.after),
      }
    );

    const parsed = parseFeatureScriptJson(raw, dims);
    if (!parsed || !parsed.code) {
      console.warn(`[AI] AI thinking recovery produced invalid JSON or raw FeatureScript; falling back to operation compiler`);
      return null;
    }

    const { code, featureName, featureLabel, reasoning } = parsed;
    const sanitized = sanitizeFeatureScript(code);
    return {
      code: sanitized.code,
      featureName: featureName || dims.featureName,
      featureLabel: featureLabel || dims.featureLabel,
      reasoning: reasoning || "Generated with AI deep thinking during recovery.",
      warnings: sanitized.warnings || [],
    };
  } catch (err) {
    console.warn(`[AI] AI thinking recovery failed: ${err?.message || String(err).slice(0, 100)}`);
    return null;
  }
}

function buildChatbotRetrievalBundle(prompt, dims, learningContext = {}) {
  const promptKeywords = extractPromptKeywords(prompt, 14);
  const knowledgeRows = Array.isArray(learningContext.knowledge) ? learningContext.knowledge : [];
  const featureScriptDocs = Array.isArray(learningContext.featureScriptDocs) ? learningContext.featureScriptDocs : [];
  const dbRows = selectTraceableRows(
    knowledgeRows.filter(row => !String(row.memory_type || "").includes("dataset") && !String(row.source_table || "").includes("source_docs")),
    promptKeywords,
    promptKeywords,
    8,
    "db"
  );
  const datasetRows = selectTraceableRows(
    [
      ...knowledgeRows.filter(row => String(row.memory_type || "").includes("dataset")),
      ...loadDatasetSummaryRows(),
      ...loadCaptionPairRows(),
    ],
    promptKeywords,
    promptKeywords,
    8,
    "dataset"
  );
  const sourceRows = selectTraceableRows(
    [
      ...knowledgeRows.filter(row => String(row.source_table || "").includes("source_docs")),
      ...loadSourceKnowledgeRows(),
    ],
    promptKeywords,
    promptKeywords,
    8,
    "source"
  );
  const docRows = featureScriptDocs.slice(0, 4).map((doc, index) => ({
    title: doc.title || `FeatureScript Doc ${index + 1}`,
    summary: normalizeText(doc.text || "").slice(0, 420),
    source_table: "fs_docs",
    source_type: "local_fs_doc",
    operation_tags: [],
    component_tags: [],
    kind: "doc",
  }));

  return {
    dbRows,
    datasetRows,
    sourceRows,
    docRows,
    summaries: {
      db: summarizeTraceableRows(dbRows),
      dataset: summarizeTraceableRows(datasetRows),
      source: summarizeTraceableRows(sourceRows),
      docs: docRows.map(row => row.title).join(" | "),
    },
  };
}

function buildChatbotCandidatePrompt({ prompt, dims, retrieval, candidateId, preferSimple = false, priorIssues = null }) {
  const styleHints = {
    c1: "Prioritize rich geometry, editable parameters, and strong operation sequencing.",
    c2: "Prioritize compile-safe FeatureScript API usage and conservative query construction.",
    c3: "Prioritize 3D-printable geometry, smooth but stable finishing, and no thin unsupported details.",
    c4: "Prioritize clean parameterization so user edits actually change the resulting geometry.",
    c5: "Prioritize multi-body decomposition and visible secondary details without using placeholder primitives.",
    c6: "Prioritize Onshape spotlight-style structure: clear feature, helpers, robust ids, attributes/properties when useful.",
    c7: "Prioritize organic/mechanical realism with sweeps, lofts, shells, and fillets only where the docs support them.",
    c8: "Prioritize manufacturable proportions and robust fallbacks inside the same authored design, not separate template code.",
    c9: "Prioritize final self-review: every definition parameter is used, every sketch is solved, every op is queried by id.",
    repair: "Rewrite the model more conservatively while preserving intent and editable dimensions.",
    simplify: "Return a simplified but compile-safe version of the requested part that still respects the main prompt.",
    i1: "Prioritize rich geometry, editable parameters, and strong operation sequencing.",
    i2: "Previous attempt had validation errors — prioritize compile-safe FeatureScript API usage and conservative query construction. Fix ALL errors listed below.",
    i3: "Two previous attempts had errors — simplify the geometry but keep it compile-safe and editable. Every sketch must be solved, every param must be used.",
    i4: "Final attempt — return the most conservative compile-safe version you can. Prefer simple geometry over complex geometry that fails validation.",
  };
  const priorIssuesLines = (Array.isArray(priorIssues) && priorIssues.length > 0)
    ? [
        "PRIOR ATTEMPT ERRORS — you MUST fix ALL of these in this new generation:",
        ...priorIssues.map(issue => `  - ${issue.message}`),
        "CRITICAL: Do NOT repeat any of the above errors. Study each one and avoid the exact same mistake.",
      ]
    : [];


  const fsExampleBlock = buildFsExamplePromptBlock(prompt, dims);

  return [
    `USER REQUEST: ${prompt}`,
    ...(dims.designBrief ? [
      "DESIGN BRIEF (model EVERY component below, with the PART KIT wherever a box, bar or cylinder fits, and a parameter for each main size; "
      + "every attached component must overlap its neighbour so one opBoolean UNION merges them; cut every opening through):",
      dims.designBrief,
    ] : []),
    ...(dims.datasetRefs ? [dims.datasetRefs, "END_DATASET_REFS"] : []),
    `DIMENSIONS: ${summarizeDimsForPrompt(dims)}`,
    buildValidatedTemplateDirective(prompt, dims),
    ...(fsExampleBlock ? [fsExampleBlock] : []),
    `CANDIDATE MODE: ${candidateId}`,
    `STYLE HINT: ${styleHints[candidateId] || styleHints.c1}`,
    ...priorIssuesLines,
    `DOC_ROWS: ${JSON.stringify(retrieval.docRows.slice(0, 2))}`,
    `DB_ROWS: ${JSON.stringify(compactPromptRows(retrieval.dbRows, 2))}`,
    `DATASET_ROWS: ${JSON.stringify(compactPromptRows(retrieval.datasetRows, 2))}`,
    `SOURCE_ROWS: ${JSON.stringify(compactPromptRows(retrieval.sourceRows, 2))}`,
    preferSimple
      ? "OUTPUT POLICY: simplify the geometry if needed, but always keep the result editable, compile-oriented, and structurally faithful to the user intent."
      : "OUTPUT POLICY: aim for the most detailed compile-safe FeatureScript you can produce while keeping all major requested geometry editable.",
    "AUTHORING POLICY: use the validated structural template as the rigid baseline, then design the operation sequence from the user request, docs, and retrieved evidence.",
    "QUALITY TARGET: code should be substantial enough to create recognizable geometry, not a single placeholder primitive unless the prompt itself asks for a primitive.",
    "HARD RULES:",
    "- Return JSON only with featureName, featureLabel, reasoning, and code.",
    "- In reasoning, name the main components you will create and the documented FeatureScript operations used for each.",
    "- Do not truncate. The code field must contain the complete FeatureScript file from FeatureScript 2931; through the final });.",
    "- Never use placeholders, TODO comments, ellipses, or comments saying the rest of the code continues elsewhere.",
    "- Always expose editable parameters in precondition.",
    "- Use FeatureScript docs and retrieved rows as ground truth for API names and operation order.",
    "- Never return an empty code field.",
    "- Never return diagnostics instead of code; if a detail is uncertain, build a conservative visible approximation.",
    "- Never store op* calls in variables; query created geometry with qCreatedBy.",
    "- Top-level helper functions are allowed; named functions inside the feature body are not.",
    "- If the request is complex, preserve the main components first and safely omit secondary details rather than inventing unsafe API calls.",
  ].join("\n");
}

function parseFeatureScriptJson(raw, dims) {
  // Qwen-style models may prepend a <think>...</think> reasoning block whose text
  // can contain braces that confuse first-JSON-object extraction — strip it first.
  raw = String(raw || "").replace(/<think>[\s\S]*?<\/think>/gi, "").trim();
  const parsed = tryParseJson(raw, null);
  if (parsed?.code) {
    // Even valid JSON can carry a truncated code string — auto-close it too.
    const code = hasClosedDefineFeature(parsed.code) ? parsed.code : (autoCloseTruncatedFeatureScript(parsed.code) || parsed.code);
    return {
      featureName: parsed.featureName || dims.featureName,
      featureLabel: parsed.featureLabel || dims.featureLabel,
      reasoning: parsed.reasoning || "",
      code,
      recoveredFromTruncation: code !== parsed.code,
    };
  }

  // JSON parse failed — often invalid JSON (e.g. raw newlines in the code string)
  // rather than true truncation. Pull the code field out and only report truncation
  // when auto-close actually had to modify the code.
  const partialCode = extractCodeFieldFromPartialJson(raw);
  if (partialCode) {
    const completed = autoCloseTruncatedFeatureScript(partialCode);
    if (completed) {
      const wasModified = completed !== partialCode.replace(/\r/g, "").trim();
      const nameMatch = String(raw || "").match(/"featureName"\s*:\s*"([^"]+)"/);
      const labelMatch = String(raw || "").match(/"featureLabel"\s*:\s*"([^"]+)"/);
      return {
        featureName: nameMatch?.[1] || dims.featureName,
        featureLabel: labelMatch?.[1] || dims.featureLabel,
        reasoning: wasModified
          ? "Recovered from a truncated model response: incomplete trailing statements were dropped and the file was auto-closed."
          : "The model returned malformed JSON; the complete code field was recovered directly.",
        code: completed,
        recoveredFromTruncation: wasModified,
      };
    }
  }

  const stripped = String(raw || "")
    .replace(/```(?:featurescript|fs|json|javascript)?\s*/gi, "")
    .replace(/```/g, "")
    .trim();
  if (/FeatureScript\s+2931\s*;/.test(stripped)) {
    const code = hasClosedDefineFeature(stripped) ? stripped : autoCloseTruncatedFeatureScript(stripped);
    if (code) {
      return {
        featureName: dims.featureName,
        featureLabel: dims.featureLabel,
        reasoning: "The model returned raw FeatureScript instead of JSON, so it was recovered directly.",
        code,
        recoveredFromTruncation: code !== stripped,
      };
    }
  }

  return null;
}

function scoreFeatureScriptCandidate(code) {
  const strict = validateFeatureScriptStrict(code);
  const sanitized = strict.code;
  const localIssues = strict.validationIssues;
  const fatalIssues = strict.fatalIssues;
  const exportCount = (sanitized.match(/\bexport const\b/g) || []).length;
  const hasPrecondition = /precondition[\s\S]*definition\./.test(sanitized);
  const blockingIssueCount = strict.blockingIssueCount;
  const score =
    (sanitized.length > 80 ? 100 : 0)
    + (strict.ok ? 60 : 0)
    + (exportCount === 1 ? 15 : -20)
    + (hasPrecondition ? 10 : -20)
    - blockingIssueCount * 18
    - (localIssues.length - blockingIssueCount) * 2
    - fatalIssues.length * 24;

  return { sanitized, localIssues, fatalIssues, score, strict };
}

function isNonBlockingValidationIssue(issue) {
  const message = String(issue?.message || "");
  return /declared but never used/i.test(message);
}

function countBlockingValidationIssues(issues = []) {
  return (Array.isArray(issues) ? issues : []).filter(issue => !isNonBlockingValidationIssue(issue)).length;
}

export function validateFeatureScriptStrict(code, opts = {}) {
  const sanitized = sanitizeFeatureScript(code, opts);
  const validationIssues = validateFeatureScript(sanitized.code);
  const fatalIssues = hasFatalFeatureScriptPatterns(sanitized.code);
  const blockingIssues = validationIssues.filter(issue => !isNonBlockingValidationIssue(issue));
  return {
    ok: blockingIssues.length === 0 && fatalIssues.length === 0 && Boolean(sanitized.code),
    code: sanitized.code,
    sanitizerChanges: sanitized.changes || [],
    validationIssues,
    blockingIssues,
    fatalIssues,
    localIssueCount: validationIssues.length,
    blockingIssueCount: blockingIssues.length,
    fatalIssueCount: fatalIssues.length,
  };
}

// Extends a validateFeatureScriptStrict() result with a real Onshape compile check.
// Only runs when the local regex validator already thinks the code is clean — it exists
// to catch what regex CAN'T (unresolved functions, wrong-typed calls, missing skSolve,
// etc.), not to duplicate it. Folds any real compiler errors into fatalIssues/ok so every
// existing downstream consumer (repair gating, scoring, orchestration diagnostics) picks
// them up automatically without needing its own awareness of Onshape. Fails open: a
// misconfigured or unreachable Onshape check never blocks generation.
// A single object (mug, stand, bracket) that the test build shows as several separate
// solids has pieces floating apart or never merged. Requests for several parts are exempt.
// A named object (speaker, phone stand, bottle) that builds as one bare cylinder, ring or box
// (6 faces or fewer, from the simulator) does not look like the object. Requests for basic
// shapes (washer, spacer, plate, ...) or "simple" ones are exempt.
const BASIC_SHAPE_WORDS = /\b(cylinders?|discs?|disks?|rings?|washers?|spacers?|tubes?|pipes?|rods?|shafts?|plates?|blocks?|cubes?|boxe?s?|spheres?|balls?|cones?|bushings?|sleeves?|pins?|dowels?|coins?|pucks?|slabs?|bars?|beams?|torus|donuts?|coasters?|tiles?|primitive|simple|basic|plain|blank)\b/i;
/**
 * How much a part is made of: solids it creates and the sketch entities that shape them (part
 * kit helpers count as solids; their own sketches are not counted).
 */
export function partStructure(code) {
  const text = stripPartKit(String(code || "")).replace(/\/\/[^\n]*/g, "");
  const solids = (text.match(/\b(?:opExtrude|opRevolve|opLoft|opSweep|opThicken|fCylinder|fCuboid|fCone|fSphere|kitBox|kitCylinder|kitRod|kitSphere|kitBallAt)\s*\(/g) || []).length;
  const entities = (text.match(/\bsk(?:Circle|Rectangle|LineSegment|Arc|FitSpline|RegularPolygon|Ellipse|EllipticalArc)\s*\(/g) || []).length;
  // Holes, inner outlines, shells, patterns, repeated features, lofts and sweeps are detail too.
  // (An inner outline needs a second entity: the plan compiler asks for inner loops on every sketch.)
  const innerLoops = entities >= 2 ? (text.match(/qSketchRegion\s*\([^;]*,\s*true\s*\)/g) || []).length : 0;
  const details = innerLoops + (text.match(/BooleanOperationType\.SUBTRACTION|\bkitCut\s*\(|\bopShell\s*\(|\bopPattern\s*\(|\bfor\s*\(|\bopLoft\s*\(|\bopSweep\s*\(/g) || []).length;
  return { solids, entities, details };
}

function tooSimpleFeedback(prompt, strict) {
  // A named object made of one solid from a plain outline (a "statue" that was a box with
  // rounded edges: its fillets gave it 26 faces, so the face count below let it through).
  if (!BASIC_SHAPE_WORDS.test(prompt) && strict.localBuild?.ok === true) {
    const { solids, entities, details } = partStructure(strict.code);
    if (solids <= 1 && entities <= 2 && details === 0) {
      const object = String(prompt).trim().slice(0, 80);
      return `The part built, but it is one plain extruded or revolved outline, which does not look like "${object}". `
        + "Model what a real one looks like: decide its 3 to 6 recognizable components with realistic proportions "
        + "(for a figure or statue: pedestal, body, head, arms; for a product: body, openings, buttons, feet, handles), "
        + "build each one as its own solid, place each overlapping what it attaches to, and join them with one boolean union.";
    }
  }
  const parts = strict.simulatorCheck?.parts;
  if (!Array.isArray(parts) || !parts.length) return null;
  const faces = parts.reduce((sum, part) => sum + (Number(part.faces) || 0), 0);
  // "Detailed"/"complex" requests are held to a higher bar than a bare shape.
  const detailed = WANTS_DETAIL.test(prompt);
  // 9: a box with one recess or a block with a couple of holes is still a plain shape (a
  // "speaker" that came back as a 7-face block passed the old limit of 6).
  if (!faces || faces > (detailed ? 14 : 9) || (!detailed && BASIC_SHAPE_WORDS.test(prompt))) return null;
  const object = String(prompt).trim().slice(0, 80);
  return `The part built, but it is a single plain shape with only ${faces} faces, which does not look like "${object}". `
    + "Model what a real one looks like: decide its 3 to 6 recognizable components (body, openings, recesses, holes, "
    + "handles, caps, feet, grilles, bosses, ribs) with realistic proportions, build each one, cut the openings with "
    + "opBoolean SUBTRACTION, and merge the attached pieces with one opBoolean UNION. Expose the main sizes as parameters.";
}

// Things the test build can see that make a part wrong although it builds: a cut that
// removed nothing, a union of pieces that do not touch, a container that is solid.
const CONTAINER_WORDS = /\b(mugs?|cups?|bottles?|vases?|bowls?|buckets?|jars?|tumblers?|planters?|flower ?pots?|trash cans?|bins?|lamp ?shades?|glass|pitchers?|jugs?)\b/i;
const OPENING_WORDS = /\b(holes?|bores?|grilles?|grills?|vents?|perforat\w*|cut-?outs?|openings?|through-holes?)\b/i;

// Holes that belong to something else, not to the part: "rings that hold hole punched paper",
// "a three-hole punch", "fits a 3-hole binder". These asked for cuts that made no sense.
function partWordsOnly(prompt) {
  return String(prompt || "").replace(/\b(?:\d|two|three|four)?[- ]?holes?[- ]punch(?:ed|er)?\b|\bhole[- ]punch(?:ed)?\s+(?:paper|sheets?|pages?)\b|\b(?:\d|two|three)[- ]hole\s+(?:paper|binder|punch)\b/gi, " ");
}

const COUNT_WORDS = { two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, twelve: 12 };
/** "a flange with 6 bolt holes" -> 6; null when the prompt gives no count of round holes. */
// Between the count and "holes" there can be a size and a few describing words: "four 6 mm holes",
// "4 countersunk holes", "six 10 mm bolt holes" (all read as no count before, so a plate with one
// hole and an L bracket with none went out unchecked). A count is never a size itself ("6 mm holes").
const HOLE_COUNT_RE = new RegExp(String.raw`\b(\d{1,2}|two|three|four|five|six|seven|eight|nine|ten|twelve)\b(?!\s*(?:mm|cm|in\b|inch|"|x\b|×|°|deg))\s+`
  + String.raw`(?:(?:\d+(?:\.\d+)?\s*(?:mm|cm|in(?:ch(?:es)?)?\b|")\s*(?:diameter\s+|dia\.?\s+|wide\s+)?)|(?:[a-z][a-z-]*\s+)){0,3}(?:holes|bores)\b`, "i");
// Holes "along" a tube, pipe, channel or rail go across it, through its walls. The AI kept
// running every cutter down the middle of the tube, inside the hollow, where it cuts nothing.
function holePlacementHint(prompt) {
  if (!/\b(tub(?:e|ing)|pipes?|channels?|rails?|extrusions?|beams?|profiles?)\b/i.test(prompt)) return "";
  return " Holes along a tube or channel go ACROSS it, through its walls: for each hole, a kitRod from one outside face to the opposite one (perpendicular to the length, longer than the tube is wide) at that distance along the length, not a cylinder running down the length inside the hollow.";
}

export function requestedHoleCount(prompt) {
  const text = String(prompt || "");
  const m = text.match(HOLE_COUNT_RE);
  if (m) {
    const value = COUNT_WORDS[m[1].toLowerCase()] || Number(m[1]);
    return value >= 2 && value <= 64 ? value : null;
  }
  // "12 in long, holes every 0.5 in": one hole per spacing along the length, not counting the ends.
  const unit = String.raw`(mm|cm|in(?:ch(?:es)?)?\b|")`;
  const every = text.match(new RegExp(String.raw`\bholes?\s+(?:every|each|spaced(?:\s+at)?|at)\s+(\d+(?:\.\d+)?)\s*${unit}`, "i"));
  const long = text.match(new RegExp(String.raw`(\d+(?:\.\d+)?)\s*${unit}\s*(?:long|in length)\b`, "i"));
  if (every && long) {
    const value = Math.floor(toMillimeters(long[1], long[2]) / toMillimeters(every[1], every[2]) + 1e-6) - 1;
    return value >= 2 ? Math.min(value, 64) : null;
  }
  return null;
}

/**
 * The design brief's "overall: W x D x H in", sorted, in inches. Also reads the labelled form the
 * planner often writes ("overall: 0.30 in W × 0.30 in D × 7.00 in H"), which the size check used
 * to miss entirely.
 */
export function briefOverallInches(brief) {
  const size = String.raw`([\d.]+)\s*(?:in(?:ch(?:es)?)?\b)?\s*(?:\(?[WDHL]\)?(?![a-z]))?\s*`;
  const m = String(brief || "").match(new RegExp(String.raw`overall\s*:?\s*` + size + "[x×]\\s*" + size + "[x×]\\s*" + size, "i"));
  if (!m) return null;
  const want = [m[1], m[2], m[3]].map(Number).sort((a, b) => a - b);
  return want.every(value => value > 0) ? want : null;
}

/**
 * True when a built part's proportions plainly differ from the brief's (a flat 0.9 mm hexagon
 * offered as a 7 in pencil). Scale is ignored: only the shape of the bounding box counts.
 */
export function proportionsClash(brief, build) {
  const want = briefOverallInches(brief);
  const box = build?.metrics?.bbox_mm;
  if (!want || !Array.isArray(box) || box.length !== 6) return false;
  const got = [box[3] - box[0], box[4] - box[1], box[5] - box[2]].sort((a, b) => a - b);
  if (!(got[2] > 0)) return false;
  return [0, 1].some(k => {
    const ratio = (got[k] / got[2]) / (want[k] / want[2]);
    return ratio > 4 || ratio < 0.25;
  });
}

/** The built size against the design brief's "overall: W x D x H in" (sorted, so orientation does not matter). */
function sizeMismatchFeedback(brief, build) {
  const want = briefOverallInches(brief);
  const box = build?.metrics?.bbox_mm;
  if (!want || !Array.isArray(box) || box.length !== 6) return null;
  const got = [box[3] - box[0], box[4] - box[1], box[5] - box[2]].map(value => value / 25.4).sort((a, b) => a - b);
  if (!want.some((value, k) => got[k] < value * 0.45 || got[k] > value * 2.2)) return null;
  const fmt = value => String(Math.round(value * 10) / 10);
  return `The part is ${got.map(fmt).join(" x ")} in overall, but a real one is about ${want.map(fmt).join(" x ")} in (the design brief): `
    + "scale the parameter defaults and positions so the part has the real size and proportions.";
}

/**
 * Heights the prompt states outright ("55 mm tall", "height of 30mm", "at Z = 30 mm") against
 * the part's height. A part far shorter than a stated height has its vertical piece laid flat:
 * an upright plate sketched on a plane parallel to the base stacks on it instead of standing.
 */
export function statedHeightFeedback(prompt, build) {
  const box = build?.metrics?.bbox_mm;
  if (!Array.isArray(box) || box.length !== 6) return null;
  const toMm = (value, unit) => Number(value) * (/^c/i.test(unit) ? 10 : /^(in|")/i.test(unit) ? 25.4 : 1);
  const unit = String.raw`(mm|millimet(?:er|re)s?|cm|centimet(?:er|re)s?|in(?:ch(?:es)?)?\b|")`;
  const heights = [];
  const text = String(prompt || "");
  for (const m of text.matchAll(new RegExp(String.raw`(\d+(?:\.\d+)?)\s*-?\s*${unit}\s*(?:tall|high)\b`, "gi"))) heights.push([toMm(m[1], m[2]), m[0]]);
  for (const m of text.matchAll(new RegExp(String.raw`\b(?:height|tall)\s*(?:of|:|=|is)?\s*(\d+(?:\.\d+)?)\s*${unit}`, "gi"))) heights.push([toMm(m[1], m[2]), m[0]]);
  for (const m of text.matchAll(new RegExp(String.raw`\bz\s*(?:=|of)\s*(\d+(?:\.\d+)?)\s*${unit}`, "gi"))) heights.push([toMm(m[1], m[2]), m[0]]);
  if (!heights.length) return null;
  const [want, phrase] = heights.sort((a, b) => b[0] - a[0])[0];
  const got = box[5] - box[2];
  if (!(want > 0) || got >= 0.7 * want) return null;
  return `The request says "${phrase.trim()}", but the whole part is only ${Math.round(got * 10) / 10} mm tall, so something that should stand up `
    + "was laid flat. An upright, vertical or side plate, wall or rib must be sketched on a vertical plane (in a plan: a side: or front: "
    + "plane) or extruded upward from the base, not on a plane parallel to the base, where it just stacks on top.";
}

const SIZE_UNIT = String.raw`(mm|millimet(?:er|re)s?|cm|centimet(?:er|re)s?|in(?:ch(?:es)?)?\b|")`;
const toMillimeters = (value, unit) => Number(value) * (/^c/i.test(unit) ? 10 : /^(in|")/i.test(unit) ? 25.4 : 1);

/** "120 x 80 x 6 mm" -> [120, 80, 6] in mm (also "120mm x 80mm"); null when the prompt gives no such size. */
export function statedOverallSize(prompt) {
  const num = String.raw`(\d+(?:\.\d+)?)\s*(?:${SIZE_UNIT})?`;
  const m = String(prompt || "").match(new RegExp(String.raw`\b${num}\s*[x×]\s*${num}(?:\s*[x×]\s*${num})?`, "i"));
  if (!m) return null;
  const pairs = [[m[1], m[2]], [m[3], m[4]], [m[5], m[6]]].filter(([value]) => value !== undefined);
  const unit = pairs.map(([, u]) => u).filter(Boolean).pop();
  if (!unit) return null;
  const sizes = pairs.map(([value, u]) => toMillimeters(value, u || unit));
  return sizes.every(value => value > 0) ? sizes : null;
}

/** Every size the prompt states; "120 x 80 x 6 mm" counts as three. */
export function countStatedSizes(prompt) {
  const text = String(prompt || "");
  const unit = String.raw`\s*(?:mm|cm|in(?:ch(?:es)?)?\b|"|millimet)`;
  const withUnit = (text.match(new RegExp(String.raw`\d+(?:\.\d+)?${unit}`, "gi")) || []).length;
  // The bare numbers of "120 x 80 x 6 mm" (the 120 and the 80) share the last one's unit.
  const bareInCross = (text.match(new RegExp(String.raw`\d+(?:\.\d+)?(?!\d|\.\d|${unit})(?=\s*[x×]\s*\d)`, "gi")) || []).length;
  return withUnit + bareInCross;
}

// Parts whose "A x B x C" is a profile or legs and a wall, not the overall box: "L bracket,
// 60 x 40 x 5 mm" is legs of 60 and 40 in 5 mm stock, "2 x 1 in box tube" is the tube's cross-section.
const PROFILE_PART = /\b(l[- ]?brackets?|angle(?:\s+(?:brackets?|iron|stock))?|corner brackets?|[luz][- ]?(?:channels?|brackets?|profiles?)|channels?|(?:box|square|rectangular|round)\s+tub(?:e|ing)s?|tub(?:e|ing)s?|pipes?|extrusions?|[it][- ]?beams?|beams?)\b/i;

const BENT_PART = /\b(l[- ]?brackets?|angle brackets?|corner brackets?|angle iron|angle stock|[luz][- ]?(?:channels?|brackets?|profiles?)|channels?)\b/i;

/**
 * A hole radius box set to the hole's stated diameter: "four 6 mm holes" came out 12 mm across.
 */
export function holeRadiusFeedback(prompt, code) {
  const diameters = statedHoleDiameters(prompt);
  if (!diameters.length) return null;
  const re = /isLength\s*\(\s*definition\.(\w*(?:hole|bore|bolt|screw|pin)\w*(?:radius|Radius|_r|R)\w*|\w*(?:radius|Radius)\w*(?:hole|Hole|bore|Bore)\w*)\s*,\s*\{\s*\((inch|millimeter|centimeter)\)\s*:\s*\[\s*[-\d.]+\s*,\s*([-\d.]+)/g;
  const perInch = { inch: 1, millimeter: 1 / 25.4, centimeter: 1 / 2.54 };
  for (const m of String(code || "").matchAll(re)) {
    const value = Number(m[3]) * perInch[m[2]];
    const d = diameters.find(dia => Math.abs(value - dia) / dia < 0.04);
    if (d) {
      const mm = Math.round(d * 25.4 * 100) / 100;
      return `The request asks for ${mm} mm holes, which means ${mm} mm across, but ${m[1]} (a radius) defaults to ${mm} mm, so the holes come out ${mm * 2} mm across. Set ${m[1]} to ${mm / 2} mm (half the stated hole size).`;
    }
  }
  return null;
}

/**
 * A tube, pipe or tubing that came out solid: a "2 x 1 in box tube" was a solid bar with holes
 * (97 % of its bounding box). A real tube fills well under 70 %; a solid round rod fills 78 %.
 */
export function solidTubeFeedback(prompt, build) {
  const m = String(prompt || "").match(/\b((?:box|square|rectangular|round)\s+tub(?:e|ing)|tub(?:e|ing)|pipes?)\b/i);
  if (!m || /\b(test tube|toothpaste|tube of|solid)\b/i.test(prompt)) return null;
  const box = build?.metrics?.bbox_mm;
  const volume = build?.metrics?.volume_mm3;
  if (!Array.isArray(box) || box.length !== 6 || !(volume > 0)) return null;
  const boxVolume = (box[3] - box[0]) * (box[4] - box[1]) * (box[5] - box[2]);
  const fill = volume / boxVolume;
  if (!(boxVolume > 0) || fill < 0.7) return null;
  return `The request asks for a ${m[1].toLowerCase()}, but the part is solid (it fills ${Math.round(fill * 100)} % of its bounding box), so it is a bar, not a tube. `
    + "Hollow it through its whole length: cut an inner box (or cylinder) that is the outside size minus two wall thicknesses and runs the full length, open at both ends.";
}

/** The stated sizes the overall box must show. */
function sizesToCheck(prompt, want) {
  let sizes = [...want];
  // The stock thickness of an L bracket or channel is not one of the overall sizes.
  if (sizes.length === 3 && PROFILE_PART.test(prompt)) sizes = [...sizes].sort((a, b) => b - a).slice(0, 2);
  // "2 x 1 in box tube, 12 in long": the length is the third size.
  const long = String(prompt || "").match(new RegExp(String.raw`(\d+(?:\.\d+)?)\s*${SIZE_UNIT}\s*(?:long|in length)\b`, "i"));
  if (sizes.length === 2 && long) sizes.push(toMillimeters(long[1], long[2]));
  return sizes;
}

/** True when each wanted size matches a different one of the part's three sizes (in any order). */
function sizesFit(wanted, got) {
  const near = (value, size) => size >= value * 0.85 && size <= value * 1.18;
  const tryFrom = (k, used) => k === wanted.length
    || got.some((size, j) => !used.includes(j) && near(wanted[k], size) && tryFrom(k + 1, [...used, j]));
  return tryFrom(0, []);
}

/**
 * The prompt's "W x D x H" against the built part (sorted, so the orientation does not matter).
 * A part built with the worked example's default sizes instead of the asked ones is caught here.
 */
export function statedOverallFeedback(prompt, build) {
  const want = statedOverallSize(prompt);
  const box = build?.metrics?.bbox_mm;
  if (!want || !Array.isArray(box) || box.length !== 6) return null;
  const got = [box[3] - box[0], box[4] - box[1], box[5] - box[2]].sort((a, b) => b - a);
  // "L bracket, 60 x 40 x 5 mm": the smallest size is the stock. A part no thicker than that is a
  // flat plate, not an L (the second leg was left lying inside the first).
  if (want.length === 3 && BENT_PART.test(prompt)) {
    const stock = Math.min(...want);
    if (got[2] < 2 * stock) {
      return `The request asks for a ${String(prompt).match(BENT_PART)[0]} in ${Math.round(stock * 10) / 10} mm stock, but the whole part is only ${Math.round(got[2] * 10) / 10} mm thick, so it is flat: the second leg does not stand up. `
        + "Build the legs at right angles: one flat leg on the base plane and the other standing up from its edge (sketched on a side or front plane, or a kitBox whose height is the leg length), joined along the bend.";
    }
  }
  const check = sizesToCheck(prompt, want);
  if (sizesFit(check, got)) return null;
  const fmt = value => String(Math.round(value * 10) / 10);
  return `The request asks for ${check.map(fmt).join(" x ")} mm overall, but the part is ${got.map(fmt).join(" x ")} mm. `
    + "Set the parameter defaults to the requested sizes (convert mm to the dialog's units) instead of the worked example's sizes.";
}

/**
 * Dialog parameters declared in the precondition but never read in the feature body: boxes in
 * Onshape's dialog that do nothing (a phone stand's Width, Depth and Height changed nothing).
 */
export function unusedDialogParams(code) {
  const text = stripPartKit(String(code || ""));
  const pre = text.match(/\bprecondition\s*\{/);
  if (!pre) return [];
  let depth = 0;
  let end = -1;
  for (let i = pre.index + pre[0].length - 1; i < text.length; i += 1) {
    if (text[i] === "{") depth += 1;
    else if (text[i] === "}" && --depth === 0) { end = i; break; }
  }
  if (end < 0) return [];
  const declared = [...new Set([...text.slice(pre.index, end).matchAll(/\bis(?:Length|Integer|Real|Angle)\s*\(\s*definition\.(\w+)/g)].map(m => m[1]))];
  const body = text.slice(end + 1);
  return declared.filter(name => !new RegExp(`definition\\.${name}\\b|definition\\[\\s*"${name}"\\s*\\]`).test(body));
}

function designIssueFeedback(prompt, strict, brief = "") {
  const build = strict.localBuild;
  if (!build || build.ok !== true) return null;
  const issues = [...(build.notes || [])];
  const unused = unusedDialogParams(strict.code);
  if (unused.length) {
    issues.push(`The dialog sizes ${unused.join(", ")} do nothing: they are declared in the precondition but never used, so changing them in Onshape changes nothing. `
      + "Use each one in the geometry (sketch sizes, extrude depths, positions), or remove it.");
  }
  const overallIssue = statedOverallFeedback(prompt, build);
  if (overallIssue) issues.unshift(overallIssue);
  const holeSizeIssue = holeRadiusFeedback(prompt, strict.code);
  if (holeSizeIssue) issues.unshift(holeSizeIssue);
  const solidTube = solidTubeFeedback(prompt, build);
  if (solidTube) issues.unshift(solidTube);
  const sizeIssue = overallIssue ? null : sizeMismatchFeedback(brief, build);
  if (sizeIssue) issues.push(sizeIssue);
  const heightIssue = statedHeightFeedback(prompt, build);
  if (heightIssue) issues.unshift(heightIssue);
  const slantIssue = missingSlantFeedback(prompt, build) || statedTiltFeedback(prompt, strict.code);
  if (slantIssue) issues.unshift(slantIssue);
  const box = build.metrics?.bbox_mm;
  if (CONTAINER_WORDS.test(prompt) && Array.isArray(box) && box.length === 6 && build.metrics.volume_mm3 > 0) {
    const boxVolume = Math.max(1e-9, (box[3] - box[0]) * (box[4] - box[1]) * (box[5] - box[2]));
    const fill = build.metrics.volume_mm3 / boxVolume;
    if (fill > 0.4) {
      issues.push(`The part is solid (it fills ${Math.round(fill * 100)}% of its bounding box), but this object is a hollow container. `
        + "Hollow it: opShell with \"entities\" : qCapEntity(id + \"<body extrude id>\", CapType.END, EntityType.FACE) and a negative "
        + "\"thickness\" (wall), or subtract a slightly smaller inner body that stops one wall thickness above the bottom.");
    }
  }
  // Holes, a grille, vents: asked for, but nothing is removed anywhere (cylinders were added as
  // pegs instead of cut, or left out).
  if (OPENING_WORDS.test(partWordsOnly(prompt)) && !/SUBTRACTION|\bkitCut\s*\(|qSketchRegion\s*\([^;]*,\s*true\s*\)|\bopHole\s*\(|\bopShell\s*\(/.test(stripPartKit(strict.code))) {
    issues.push("The request asks for holes or openings, but the code never cuts anything out (no kitCut, opBoolean SUBTRACTION or sketch with inner loops), "
      + "so they are missing or were added as solid pegs. Make each hole a cutter body (kitCylinder / kitBox) longer than the wall it goes through, "
      + "then remove the cutters from the main body: kitCut(context, id + \"holes\", id + \"main\", [id + \"hole1\", ...]).");
  }
  // "6 holes" asked for, fewer round faces built (each round hole has at least one; posts and
  // fillets only add more, so a shortfall is certain).
  const holeCount = requestedHoleCount(prompt);
  const roundFaces = build.metrics?.cylinder_faces;
  // Round faces are there, but the holes stop partway (the Dec 31 plate's holes were cut 1.3 mm
  // into a 5 mm plate, so the count check passed).
  const throughIssue = throughHoleVolumeFeedback(prompt, build);
  if (throughIssue) issues.unshift(throughIssue);
  if (holeCount && Number.isFinite(roundFaces) && roundFaces < holeCount) {
    issues.push(`The request asks for ${holeCount} holes, but the part has only ${roundFaces} round faces, so some holes are missing. `
      + `Make all ${holeCount} cutters (a for loop of kitCylinder cutters, each longer than the wall) and remove them in one kitCut.${holePlacementHint(prompt)}`);
  }
  // The usual cause with the part kit: a center height passed where kitBox/kitCylinder expect
  // the BOTTOM z (a TV's bezel and screen ended up inside its body, the port hole below it).
  // It goes after the problems: the start of this text is also what the user is shown.
  const shown = issues.slice(0, 3);
  if (/\bkit(Box|Cylinder)\s*\(/.test(strict.code || "") && issues.some(issue => /lies completely inside|removed no material/.test(issue))) {
    shown.push("In kitBox and kitCylinder the 6th argument is the BOTTOM z, not the center: the piece spans bottomZ to bottomZ + its height. "
      + "Recompute every bottomZ from the bottom of the piece it attaches to (no \"centerZ\" values), and make each cutter start inside the body and end outside it.");
  } else if (issues[3]) shown.push(issues[3]);
  return shown.length ? `The part built, but it is not right yet. ${shown.join(" ")} Keep everything else the same.` : null;
}

/** The candidate with one final UNION of every solid it made, when that leaves fewer pieces. */
async function tryAutoMerge(strict) {
  const mergedCode = appendAutoMerge(strict.code);
  if (mergedCode === strict.code) return null;
  const merged = await applyOnshapeCompileCheck(validateFeatureScriptStrict(mergedCode));
  const before = strict.localBuild?.metrics?.bodies || 0;
  const after = merged.localBuild?.metrics?.bodies || 0;
  if (!merged.ok || !after || after >= before) return null;
  console.log(`[AI] Joined the touching pieces automatically: ${before} -> ${after} bodies`);
  reportProgress(`Joined the touching pieces into one part (${before} pieces -> ${after})`);
  return merged;
}

/** The candidate without its tiny loose fragments, when the largest body holds 95 % of the volume. */
async function tryDropFragments(strict) {
  const parts = strict.simulatorCheck?.parts;
  if (!Array.isArray(parts) || parts.length < 2) return null;
  const volumes = parts.map(part => Number(part.volume_in3) || 0);
  const total = volumes.reduce((sum, v) => sum + v, 0);
  if (!(total > 0) || Math.max(...volumes) / total < 0.95) return null;
  const cleanedCode = appendKeepLargest(strict.code);
  if (cleanedCode === strict.code) return null;
  const cleaned = await applyOnshapeCompileCheck(validateFeatureScriptStrict(cleanedCode));
  if (!cleaned.ok || cleaned.localBuild?.metrics?.bodies !== 1) return null;
  console.log(`[AI] Removed ${parts.length - 1} loose fragment(s) (${((1 - Math.max(...volumes) / total) * 100).toFixed(1)} % of the volume)`);
  reportProgress(`Removed ${parts.length - 1} small loose fragment${parts.length === 2 ? "" : "s"}`);
  return cleaned;
}

// The prompt asks for something sloped, but every face of the built part is square to the axes
// (a birdhouse "with a sloped roof" got a flat plate). Needs the test build's slanted_faces
// count; an older checker that does not report it is not held against the part.
export function missingSlantFeedback(prompt, build) {
  const slanted = build?.metrics?.slanted_faces;
  if (typeof slanted !== "number" || slanted > 0) return null;
  const asked = String(prompt || "").replace(/\bright[- ]angled?\b/gi, " ").match(/\b(slop(?:ed|ing)|slanted|tilted|inclined|angled|gabled?|pitched)\b(?:\s+\w+)?/i);
  return asked
    ? `The request asks for "${asked[0]}", but nothing in the part is slanted: every face is square to the axes. Build that piece from a sketched `
      + "profile with a slanted line (extrude a triangle or a tilted rectangle), or with kitRod between two points at different heights."
    : null;
}

// "the back tilted 15 degrees": the part must use that angle somewhere. The slanted-face count
// alone passed a phone stand whose back stood straight up, because a small triangular rib had two
// sloped faces. Accepted: "15 * degree", an angle parameter defaulting to 15, the sine, cosine
// or tangent of 15 degrees written out, or a sketch line with literal coordinates at 15 degrees
// from either axis.
export function statedTiltAngle(prompt) {
  const text = String(prompt || "");
  const tiltWord = "(?:tilt(?:ed|s|ing)?|inclin(?:ed|es|ing)|slop(?:ed|es|ing)|lean(?:ed|s|ing)?|reclin(?:ed|es|ing)|angled|slanted)";
  const after = text.match(new RegExp(`\\b${tiltWord}\\b(?:\\s+(?:back|backward|backwards|forward|forwards|up|upward|by|at|to|of|an|angle))*\\s+(\\d+(?:\\.\\d+)?)\\s*(?:°|deg(?:rees?)?\\b)`, "i"));
  const before = text.match(new RegExp(`(\\d+(?:\\.\\d+)?)\\s*(?:°|-?\\s*deg(?:ree)?s?\\b)\\s*(?:\\w+\\s+)?(?:${tiltWord}|tilt|incline|slope|lean|recline|angle)\\b`, "i"));
  const angle = Number((after || before)?.[1]);
  if (!Number.isFinite(angle) || angle <= 0 || angle >= 90) return null;
  if (before && !after && /\b(pressure|helix|chamfer|countersink|draft|dovetail|thread|cone|taper)\s+angle\b/i.test(text)) return null;
  return angle;
}

export function statedTiltFeedback(prompt, code) {
  const angle = statedTiltAngle(prompt);
  if (angle === null) return null;
  const src = stripPartKit(String(code || ""));
  const num = `0*${String(angle).replace(".", "\\.")}(?:\\.0+)?`;
  if (new RegExp(`(?<![\\d.])${num}\\s*\\*\\s*degree\\b|\\bdegree\\s*\\*\\s*${num}(?![\\d.])|\\(\\s*degree\\s*\\)\\s*:\\s*\\[[^\\]]*?,\\s*${num}\\s*,`).test(src)) return null;
  // A dialog box (any kind) that defaults to the angle and is turned into an angle or used in a
  // rotation: isInteger(definition.backTiltDeg, { (unitless) : [0, 15, 45] }) then
  // "definition.backTiltDeg * degree". A box that is declared and never used does not count.
  for (const m of src.matchAll(new RegExp(String.raw`is[A-Z]\w*\(\s*definition\.(\w+)\s*,\s*\{[^}]*\[\s*-?[\d.]+\s*,\s*${num}\s*,`, "g"))) {
    const names = [m[1]];
    for (const alias of src.matchAll(new RegExp(String.raw`\bvar\s+(\w+)\s*=\s*definition\.${m[1]}\b[^;]*;`, "g"))) names.push(alias[1]);
    const lines = src.split("\n").filter(line => !/\bis[A-Z]\w*\(\s*definition\./.test(line));
    if (lines.some(line => names.some(n => new RegExp(String.raw`(?<![\w.])(?:definition\.)?${n}\b`).test(line)) && /\bdegree\b|rotationAround|\b(?:sin|cos|tan)\s*\(/.test(line))) return null;
  }
  const rad = angle * Math.PI / 180;
  const literals = [Math.sin(rad), Math.cos(rad), Math.tan(rad), 1 / Math.tan(rad)];
  const numbers = (src.match(/(?<![\w.])\d*\.\d{3,}/g) || []).map(Number);
  if (numbers.some(n => literals.some(v => Math.abs(n - v) < 0.002))) return null;
  // A unit direction leaning that far (a converted BenchCAD stand sketches its back on a plane
  // with normal vector(0, 0.2723, 0.9622), 15.8 degrees from the vertical).
  for (const m of src.matchAll(/vector\(\s*(-?[\d.]+)\s*,\s*(-?[\d.]+)\s*,\s*(-?[\d.]+)\s*\)/g)) {
    const parts = [m[1], m[2], m[3]].map(Number).filter(v => Math.abs(v) > 1e-6).map(Math.abs);
    if (parts.length !== 2 || Math.abs(Math.hypot(...parts) - 1) > 0.01) continue;
    const fromAxis = Math.atan2(Math.min(...parts), Math.max(...parts)) * 180 / Math.PI;
    if (Math.abs(fromAxis - angle) <= 2) return null;
  }
  const vec = String.raw`vector\(\s*(-?[\d.]+)\s*,\s*(-?[\d.]+)\s*\)`;
  for (const m of src.matchAll(new RegExp(String.raw`skLineSegment\([^;]*?"start"\s*:\s*\(?\s*${vec}[^;]*?"end"\s*:\s*\(?\s*${vec}`, "g"))) {
    const dx = Math.abs(Number(m[3]) - Number(m[1]));
    const dy = Math.abs(Number(m[4]) - Number(m[2]));
    if (!(dx > 1e-6 && dy > 1e-6)) continue;
    const fromAxis = Math.atan2(Math.min(dx, dy), Math.max(dx, dy)) * 180 / Math.PI;
    if (Math.abs(fromAxis - angle) <= 2 || Math.abs(90 - fromAxis - angle) <= 2) return null;
  }
  return `The request asks for a ${angle} degree tilt, but the part is not tilted: nothing in the code uses a ${angle} degree angle `
    + `(no ${angle} * degree, angle parameter, rotation or sketch line at ${angle} degrees). Tilt that piece: sketch its side profile as a polygon `
    + `of lines whose slanted edge leans ${angle} degrees, and extrude it across the width, or rotate the piece with opTransform and rotationAround.`;
}

// "a table and a chair" is two objects; "a wheel with a hub and an axle hole" is one object and
// its features. The "and a ..." wording only counts when nothing before it ("with", "having",
// "that has", ...) started a list of features; otherwise almost every prompt skipped this check.
export function namesSeveralParts(prompt) {
  const text = String(prompt || "");
  if (/\b(sets?|pairs?|kits?|assembl(y|ies)|parts|pieces|bodies|separate|mechs?|humanoid|android)\b/i.test(text)) return true;
  if (/\b(two|three|four|five|six|\d+) (gears|wheels|blocks|cubes|plates)\b/i.test(text)) return true;
  const and = text.match(/\band (a|an|two|three|four|its)\b/i);
  return Boolean(and) && !/\b(with|having|has|have|including|includes|featuring|containing|on|under|through)\b/i.test(text.slice(0, and.index));
}

function looseBodiesFeedback(prompt, strict) {
  const bodies = strict.localBuild?.metrics?.bodies;
  if (!bodies || bodies <= 1) return null;
  if (namesSeveralParts(prompt)) return null;
  return `The test build made ${bodies} separate solid bodies, but a "${String(prompt).slice(0, 80)}" is one object. `
    + "Pieces that should be attached are floating apart or were never merged: make each attached piece overlap the main body "
    + "(e.g. a handle's ends sink into the wall, a base touches the upright), then merge everything with one opBoolean UNION whose "
    + "\"tools\" is qUnion([...every body id...]). Keep everything else the same.";
}

// An error inside a part-kit helper (the AI did not write it) points at a line it cannot
// fix. Name the helper, list the AI's own calls to it, and give the usual cause.
export function partKitErrorHint(code, line, error) {
  if (!line) return "";
  const lines = String(code || "").split("\n");
  let helper = null;
  for (let i = Math.min(line, lines.length) - 1; i >= 0; i -= 1) {
    const match = lines[i].match(/^function\s+(kit\w+)\s*\(/);
    if (match) { helper = match[1]; break; }
    if (/^(export\s+const|annotation\s*\{)/.test(lines[i])) return "";
  }
  if (!helper) return "";
  const calls = lines.map((text, i) => ({ text: text.trim(), n: i + 1 }))
    .filter(({ text }) => new RegExp(`^${helper}\\s*\\(`).test(text)).slice(0, 4)
    .map(({ text, n }) => `line ${n}: ${text.slice(0, 120)}`);
  const cause = helper === "kitCut" && /no solid bodies|resolved to no/i.test(error)
    ? " The target id no longer names a body, usually because an earlier kitMerge joined it into another piece: after kitMerge the solid is known only by the FIRST id in its list, so cut from that id (or do the cut before the merge). Every cutter id must also be a body that exists."
    : helper === "kitMerge" && /no solid bodies|resolved to no|fewer than|at least/i.test(error)
      ? " One of the ids in the list does not name a body any more (it was merged or cut already) or was never created. List only ids of pieces that still exist."
      : " Check the arguments of these calls: positions and sizes must be lengths (definition.x or 0.5 * inch) or plain numbers meaning inches, and ids must name pieces that exist.";
  return ` The error is inside the part-kit helper ${helper}, which you did not write and must not change; it comes from one of your calls: ${calls.join("; ") || "(none found)"}.${cause}`;
}

// Short fix-it hints for the test-build errors models make most often.
// Functions models expect from other CAD/JS libraries that FeatureScript does not have, and
// what to use instead (the build only says "Variable rotation not found").
const ROTATE_HINT = "FeatureScript has no rotation()/rotate(): turn a body with opTransform(context, id + \"turn\", { \"bodies\" : body, \"transform\" : rotationAround(line(pivotPoint, axisDirection), 30 * degree) }), or build the piece on a tilted plane: plane(origin, normalDirection, xDirection). Turn a direction with cos/sin: vector(cos(a), sin(a), 0).";
const MISSING_NAME_HINTS = {
  rotation: ROTATE_HINT, rotate: ROTATE_HINT, rotateVector: ROTATE_HINT, rotationMatrix: ROTATE_HINT, rotateAround: ROTATE_HINT, rotateAboutAxis: ROTATE_HINT,
  translation: "Move a body with opTransform(context, id + \"move\", { \"bodies\" : body, \"transform\" : transform(vector(x, y, z) * inch) }).",
  translate: "Move a body with opTransform(context, id + \"move\", { \"bodies\" : body, \"transform\" : transform(vector(x, y, z) * inch) }).",
  opMirror: "There is no opMirror: copy a body across a plane with opPattern(context, id + \"mirror\", { \"entities\" : body, \"transforms\" : [mirrorAcross(plane)], \"instanceNames\" : [\"m\"] }), then UNION.",
  mirror: "Mirror with opPattern and mirrorAcross(plane), then UNION.",
  opPatternCircular: "Circular copies: opPattern with \"transforms\" : [rotationAround(axisLine, i * angle), ...] (loop i = 1..count-1), then UNION.",
  opPatternLinear: "Linear copies: opPattern with \"transforms\" : [transform(direction * spacing * i), ...] (loop i = 1..count-1), then UNION.",
  opCylinder: "Use kitCylinder(...) or fCylinder(context, id + \"c\", { \"bottomCenter\", \"topCenter\", \"radius\" }).",
  opBox: "Use kitBox(...) or fCuboid(context, id + \"b\", { \"corner1\", \"corner2\" }).",
  opCube: "Use kitBox(...) or fCuboid(context, id + \"b\", { \"corner1\", \"corner2\" }).",
  opSphere: "Use kitSphere(context, id + \"ball\", skPlane, x, y, z, radius) (fSphere fails in Onshape).",
  fSphere: "Use kitSphere(context, id + \"ball\", skPlane, x, y, z, radius): Onshape's fSphere needs a vertex Query as its center.",
  skPolygon: "Draw an outline with one skLineSegment per edge (or skRegularPolygon for a regular one).",
  skPolyline: "Draw an outline with one skLineSegment per edge.",
  skFillet: "Sketch fillets do not exist: round the solid's edges with opFillet after extruding.",
  parallel: "There is no parallel(): an offset plane is plane(skPlane.origin + skPlane.normal * offset, skPlane.normal, skPlane.x).",
  offsetPlane: "An offset plane is plane(skPlane.origin + skPlane.normal * offset, skPlane.normal, skPlane.x).",
  planeOffset: "An offset plane is plane(skPlane.origin + skPlane.normal * offset, skPlane.normal, skPlane.x).",
  Math: "There is no Math object: call sin, cos, tan, sqrt, abs, min, max, floor, ceil, round directly and use PI.",
  length: "Arrays have no length: use size(array).",
  len: "Use size(array) for the number of items.",
  radians: "Angles carry units: write 30 * degree or (PI / 6) * radian.",
  toRadians: "Angles carry units: write 30 * degree or (PI / 6) * radian.",
  deg2rad: "Angles carry units: write 30 * degree or (PI / 6) * radian.",
};

function localBuildHint(error) {
  const missingName = String(error || "").match(/Variable (\w+) not found|Cannot resolve identifier (\w+)/i)?.slice(1).find(Boolean);
  if (missingName && MISSING_NAME_HINTS[missingName]) return `. ${MISSING_NAME_HINTS[missingName]}`;
  if (/units differ|cannot (add|subtract|compare)[^:]*\b(mm|inch|meter)/i.test(error)) {
    return ". Every length must carry units: write plain numbers as lengths (2 * inch, 5 * millimeter) or use definition.* parameters; never add a bare number to a length.";
  }
  if (/string and number|number and string/i.test(error)) {
    return '. Join text with ~ not +: id + ("tooth" ~ i), never id + "tooth" + i.';
  }
  if (/undefined (variable|name|function)|is not defined|unknown (function|name)/i.test(error)) {
    return ". Use only functions from the ONSHAPE TOOL REFERENCE and declare every variable before use.";
  }
  if (/resolve|empty query|no entities/i.test(error)) {
    return ". The query selected nothing: query bodies by the id of the operation that created them, and make sure each sketch region is closed.";
  }
  return "";
}

function describeBuildChecks(strict) {
  const parts = [];
  if (strict.localBuild?.ok === true) {
    const bodies = strict.localBuild.metrics?.bodies;
    parts.push(`test-built locally${bodies ? `, ${bodies} part${bodies === 1 ? "" : "s"}` : ""}`);
  }
  if (strict.onshapeCheck?.ok === true) parts.push("Onshape-verified");
  else if (strict.onshapeCheck?.attempted) parts.push("Onshape check unavailable");
  return parts.length ? `, ${parts.join(", ")}` : "";
}

// The rule list is a guess about what Onshape rejects; the two test builds actually run the
// code. When only rules object and BOTH builders make a solid, the code is accepted (rules
// have had false alarms that cost whole AI attempts).
async function rescueByBuild(strict) {
  if (!strict.code || !/defineFeature\s*\(/.test(strict.code)) return null;
  const localBuild = await localBuildFeatureScript(strict.code);
  if (localBuild.ok !== true && !localBuild.unsupported) return null;
  let sim = null;
  try { sim = await simulateFeatureScript(strict.code); } catch { sim = null; }
  if (!sim?.available || !sim.builds || (localBuild.ok !== true && sim.gaps?.length)) return null;
  const overridden = [...strict.fatalIssues, ...strict.blockingIssues].map(issue => issue.message);
  console.log(`[AI] Rules flagged ${overridden.length} issue(s) but both test builds succeeded; accepting. First: ${String(overridden[0] || "").slice(0, 120)}`);
  return {
    ...strict, ok: true, fatalIssues: [], blockingIssues: [], validationIssues: [],
    localIssueCount: 0, blockingIssueCount: 0, fatalIssueCount: 0,
    localBuild, simulatorCheck: sim, staticOverridden: overridden,
  };
}

async function applyOnshapeCompileCheck(strict) {
  if (!strict.ok) return (await rescueByBuild(strict)) || strict;

  // Free local test build first (same verdicts as Onshape on every calibration part); only
  // candidates that build locally spend an Onshape API call (education plans: 2,500/year).
  reportProgress("Test-building the part");
  const localBuild = await localBuildFeatureScript(strict.code);
  if (localBuild.ok === false) {
    const error = String(localBuild.error || "").split("\n")[0].slice(0, 300);
    const sourceLine = localBuild.line ? String(strict.code.split("\n")[localBuild.line - 1] || "").trim().slice(0, 200) : "";
    const kitHint = partKitErrorHint(strict.code, localBuild.line, error);
    const where = kitHint ? "" : sourceLine ? ` in this line: ${sourceLine}` : "";
    const extraFatal = [{ message: `Test build failed, as it would in Onshape: ${error}${where}${kitHint || localBuildHint(error)}`, source: "local_build" }];
    return {
      ...strict,
      ok: false,
      fatalIssues: [...strict.fatalIssues, ...extraFatal],
      fatalIssueCount: strict.fatalIssueCount + extraFatal.length,
      localBuild,
    };
  }
  strict = { ...strict, localBuild };
  // Then the fs_sim simulator (Onshape's real std library on OpenCascade) when installed.
  reportProgress("Running it with Onshape's standard library");
  strict = await applySimulatorCheck(strict);
  if (!strict.ok || !isOnshapeConfigured()) return strict;

  const onshapeCheck = await testCompileFeatureScript(strict.code);
  if (onshapeCheck.ok !== false) {
    return { ...strict, onshapeCheck };
  }

  const extraFatal = onshapeCheck.errors.map(e => ({ message: `Onshape compiler: ${e.message}`, source: "onshape" }));

  // Diagnostic dump: set ONSHAPE_DEBUG_DUMP=1 to capture every candidate the real
  // compiler rejects, together with the exact harness script that was executed.
  if (process.env.ONSHAPE_DEBUG_DUMP === "1") {
    try {
      mkdirSync("logs/onshape_failures", { recursive: true });
      writeFileSync(
        `logs/onshape_failures/fail_${Date.now()}.txt`,
        `ERRORS:\n${onshapeCheck.errors.map(e => e.message).join("\n")}\n\nCANDIDATE CODE:\n${strict.code}\n\nHARNESS SCRIPT:\n${onshapeCheck.script || "(none)"}`
      );
    } catch { /* diagnostics only — never block generation */ }
  }

  return {
    ...strict,
    ok: false,
    fatalIssues: [...strict.fatalIssues, ...extraFatal],
    fatalIssueCount: strict.fatalIssueCount + extraFatal.length,
    onshapeCheck,
  };
}

// Without Onshape keys, execute the candidate in fs_sim (the real Onshape std library on
// an OpenCascade kernel). Runtime errors — unit mismatches, failed preconditions, empty
// region queries, booleans or fillets that fail — become fatal issues so the repair pass
// sees them. Fails open: no simulator, a timeout or a simulator gap never blocks generation.
async function applySimulatorCheck(strict) {
  let sim;
  try {
    sim = await simulateFeatureScript(strict.code);
  } catch {
    return strict;
  }
  if (!sim.available || !sim.errors?.length || sim.gaps?.length) {
    return sim.available ? { ...strict, simulatorCheck: sim } : strict;
  }
  const extraFatal = sim.errors.map(message => ({ message: `Onshape std simulator: ${message}${localBuildHint(String(message))}`, source: "simulator" }));
  return {
    ...strict,
    ok: false,
    fatalIssues: [...strict.fatalIssues, ...extraFatal],
    fatalIssueCount: strict.fatalIssueCount + extraFatal.length,
    simulatorCheck: sim,
  };
}

function keySlotsForStage(stage, count, affinity = "") {
  const configuredCount = Math.max(1, Math.min(
    FIXED_KEY_SLOT_SEQUENCE.length,
    safeStageKeyCount(stage) || safeStageKeyCount("shared") || FIXED_KEY_SLOT_SEQUENCE.length
  ));
  const availableSlots = FIXED_KEY_SLOT_SEQUENCE.slice(0, configuredCount);
  const startIndex = stableHash(`${stage}:${affinity}`) % availableSlots.length;
  return Array.from({ length: Math.max(1, Math.min(count, availableSlots.length)) }, (_, index) =>
    availableSlots[(startIndex + index) % availableSlots.length]
  );
}

// ─── Tier 2: plan-based generation ───────────────────────────────────────────
// The model outputs a typed JSON build plan; planCompiler.js validates it at the
// plan level and deterministically emits FeatureScript. The model never writes
// FS syntax, so syntax errors are structurally impossible, prompts are ~5x
// smaller (gpt-oss-120b fits its TPM limit again), and plan-level errors are
// precise enough for a single feedback retry to usually converge.
// A JSON object that was cut off (the answer hit its token limit) or carries a stray character:
// keeps everything up to the last complete value and closes the open brackets.
/**
 * Removes `"key": null` where the same object already gave that key a value. The plan model
 * fills in the fields an entity needs and then repeats the whole null template after them
 * ("corner1": [...], ..., "corner1": null); JSON keeps the last copy, which threw the values away.
 */
export function dropShadowedNulls(text) {
  const frames = [];
  const cuts = [];
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    const top = frames[frames.length - 1];
    if (ch === '"') {
      let j = i + 1;
      while (j < text.length && text[j] !== '"') j += text[j] === "\\" ? 2 : 1;
      if (top?.type === "{" && top.expectKey) {
        top.expectKey = false;
        const key = text.slice(i + 1, j);
        let k = j + 1;
        while (/\s/.test(text[k] || "")) k += 1;
        if (text[k] === ":") {
          k += 1;
          while (/\s/.test(text[k] || "")) k += 1;
          if (text.startsWith("null", k) && !/\w/.test(text[k + 4] || "")) {
            if (top.keys.has(key) && top.lastComma >= 0) cuts.push([top.lastComma, k + 4]);
          } else {
            top.keys.add(key);
          }
        }
      }
      i = j;
      continue;
    }
    if (ch === "{") frames.push({ type: "{", keys: new Set(), expectKey: true, lastComma: -1 });
    else if (ch === "[") frames.push({ type: "[" });
    else if (ch === "}" || ch === "]") frames.pop();
    else if (ch === "," && top?.type === "{") { top.expectKey = true; top.lastComma = i; }
  }
  if (!cuts.length) return text;
  let out = "";
  let pos = 0;
  for (const [start, end] of cuts) { out += text.slice(pos, start); pos = end; }
  return out + text.slice(pos);
}

export function parseLenientJson(raw) {
  // Plain arithmetic where JSON wants a number ("default": 80 / 25.4, a mm size in inches) is
  // worked out; only digits, dots, spaces and + - * / are touched, so nothing else is evaluated.
  const text = dropShadowedNulls(String(raw || "").replace(/<think>[\s\S]*?<\/think>/gi, ""))
    .replace(/([:\[,]\s*)(-?\d+(?:\.\d+)?(?:\s*[-+*/]\s*-?\(?\d+(?:\.\d+)?\)?)+)(?=\s*[,}\]])/g, (whole, lead, expr) => {
      try {
        const value = Function(`"use strict"; return (${expr});`)();
        return Number.isFinite(value) ? `${lead}${Number(value.toFixed(6))}` : whole;
      } catch {
        return whole;
      }
    });
  const direct = tryParseJson(text, null);
  if (direct && typeof direct === "object") return direct;
  const start = text.indexOf("{");
  if (start < 0) return null;
  const source = text.slice(start);
  const stack = [];
  const safeEnds = []; // [index after a complete value, closers needed there]
  let inString = false;
  for (let i = 0; i < source.length; i += 1) {
    const ch = source[i];
    if (inString) {
      if (ch === "\\") i += 1;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === "{" || ch === "[") stack.push(ch === "{" ? "}" : "]");
    else if (ch === "}" || ch === "]") {
      stack.pop();
      if (!stack.length) {
        try { return JSON.parse(source.slice(0, i + 1)); } catch { break; }
      }
      safeEnds.push([i + 1, stack.slice().reverse().join("")]);
    }
  }
  for (const [end, closers] of safeEnds.reverse().slice(0, 600)) {
    try {
      const parsed = JSON.parse(source.slice(0, end).replace(/,\s*$/, "") + closers);
      if (parsed && typeof parsed === "object") return parsed;
    } catch { /* try an earlier cut */ }
  }
  return null;
}

// A subtraction that removed nothing in a plan: its cutter was usually extruded away from the
// part (a hole sketched on the top face and extruded upward). The cutter's sketch moves back by
// the cutter's depth, so the same extrusion now runs into the part. Returns a new plan or null.
export function flipMissedCutters(plan, notes) {
  const missed = new Set([...String(notes || "").matchAll(/opBoolean "(\w+)" \(SUBTRACTION\) removed no material/g)].map(m => m[1]));
  if (!missed.size || !Array.isArray(plan?.steps)) return null;
  const cutters = new Set(plan.steps.filter(step => step?.op === "boolean_subtract" && missed.has(String(step.id))).flatMap(step => step.tools || []).map(String));
  const moves = new Map(); // sketch id -> depth expression
  for (const step of plan.steps) {
    if (step?.op === "extrude" && cutters.has(String(step.id)) && step.sketch != null && step.value != null) moves.set(String(step.sketch), String(step.value));
  }
  if (!moves.size) return null;
  let changed = false;
  const steps = plan.steps.map(step => {
    if (step?.op !== "sketch" || !moves.has(String(step.id))) return step;
    const depth = moves.get(String(step.id));
    const plane = String(step.plane || "base");
    const match = plane.match(/^(offset|side|front):(.+)$/);
    if (plane !== "base" && !match) return step;
    changed = true;
    return { ...step, plane: plane === "base" ? `offset:-(${depth})` : `${match[1]}:(${match[2]}) - (${depth})` };
  });
  return changed ? { ...plan, steps } : null;
}

async function generateViaPlanCompiler(prompt, dims, learningContext, requestId) {
  const MAX_PLAN_ATTEMPTS = 2;
  let feedback = null;
  let setAside = null; // a built plan with a problem, kept in case nothing better comes
  let incomplete = null; // a verified plan that leaves out parts the request names
  // A short request names an object, not its parts ("a statue" was planned as a box with four
  // holes): the design brief lists what a real one is made of. A detailed spec already does.
  if (!dims.designBrief && wantsDesignBrief(prompt) && countStatedSizes(prompt) < 3) {
    if (dims.datasetRefs === undefined) {
      try { dims.datasetRefs = datasetReferenceBlock(prompt); } catch { dims.datasetRefs = ""; }
    }
    reportProgress("Planning the design: components, sizes and how they attach");
    dims.designBrief = await buildDesignBrief(prompt, requestId, dims.datasetRefs);
  }
  for (let attempt = 0; attempt < MAX_PLAN_ATTEMPTS; attempt += 1) {
    try {
      const userLines = [
        `USER REQUEST: ${prompt}`,
        `DIMENSIONS (use as parameter defaults where relevant): ${summarizeDimsForPrompt(dims)}`,
      ];
      if (dims.designBrief) {
        userLines.push("DESIGN BRIEF (what a real one is made of; build EVERY component as its own steps, at these sizes and positions, joined into one part):");
        userLines.push(dims.designBrief);
      }
      if (feedback?.length) {
        userLines.push("PREVIOUS PLAN ERRORS — fix ALL of these in the new plan:");
        for (const issue of feedback.slice(0, 10)) userLines.push(`- ${issue.message}`);
      }
      // gpt-oss FIRST here (not the usual code-model order): only gpt-oss supports
      // strict JSON-schema decoding, which guarantees a structurally valid plan.
      // Measured: gpt-oss plans need ~1 semantic fix; llama plans (no strict mode)
      // arrive with ~11 structural errors. The plan prompt is ~1.2k tokens, so it
      // fits gpt-oss's 8k TPM ceiling that raw-code generation never could.
      const raw = await chat([
        { role: "system", content: buildPlanSystemPrompt() },
        { role: "user", content: userLines.join("\n") },
      ], "openai/gpt-oss-120b", ["openai/gpt-oss-20b", COMPLEX_MODEL, FALLBACK_MODEL], {
        stage: "generation",
        affinity: `${requestId}:plan:${attempt}`,
        // A detailed part needs 20+ steps of ~400 characters each (every field is written out,
        // null or not): 2560 tokens cut such plans off mid-step.
        maxCompletionTokens: 5000,
        // "medium" (tried for detailed specs) failed Groq's strict JSON check on 3 of 3 tries for
        // the NEMA 17 bracket (2026-12-17): the reasoning ate the budget and the plan came back
        // empty or cut off, each failure costing most of an org's 8000 tokens per minute. "low"
        // wrote the whole plan in 7 s. The plan rules carry what medium was meant to add.
        reasoningEffort: process.env.PLAN_REASONING_EFFORT || "low",
        jsonSchema: FEATURESCRIPT_PLAN_JSON_SCHEMA,
      });

      const plan = normalizePlan(parseLenientJson(raw));
      if (process.env.GTF_DUMP_DIR && (!plan || validatePlan(plan).length)) {
        try { mkdirSync(process.env.GTF_DUMP_DIR, { recursive: true }); writeFileSync(join(process.env.GTF_DUMP_DIR, `plan_${Date.now()}_${attempt + 1}.txt`), String(raw || "")); } catch { /* diagnostics only */ }
      }
      if (!plan) console.warn(`[AI] Plan attempt ${attempt + 1}: unreadable answer (${String(raw || "").length} chars): ${String(raw || "").slice(0, 160).replace(/\s+/g, " ")} ... ${String(raw || "").slice(-160).replace(/\s+/g, " ")}`);
      const planErrors = validatePlan(plan);
      if (planErrors.length) {
        console.warn(`[AI] Plan attempt ${attempt + 1}: ${planErrors.length} plan-level error(s); feeding back.`);
        for (const issue of planErrors.slice(0, 3)) console.warn(`[AI]   plan issue: ${issue.message.slice(0, 160)}`);
        feedback = planErrors;
        continue;
      }
      const compiled = compilePlanToFeatureScript(plan);
      if (!compiled.ok) {
        feedback = compiled.errors;
        continue;
      }
      let strict = await applyOnshapeCompileCheck(validateFeatureScriptStrict(compiled.code));
      // A cut that removed nothing: try the cutter running the other way into the part.
      if (strict.ok && /removed no material/.test((strict.localBuild?.notes || []).join(" "))) {
        const flippedPlan = flipMissedCutters(plan, (strict.localBuild?.notes || []).join(" "));
        const flippedCode = flippedPlan && compilePlanToFeatureScript(flippedPlan);
        if (flippedCode?.ok) {
          const flipped = await applyOnshapeCompileCheck(validateFeatureScriptStrict(flippedCode.code));
          const before = (strict.localBuild?.notes || []).filter(note => /removed no material/.test(note)).length;
          const after = (flipped.localBuild?.notes || []).filter(note => /removed no material/.test(note)).length;
          if (flipped.ok && after < before) {
            console.log(`[AI] Plan: turned ${before - after} cutter(s) that missed the part around`);
            strict = flipped;
          }
        }
      }
      // Pieces that touch are joined, tiny loose fragments dropped, as in the main loop.
      if (strict.ok && looseBodiesFeedback(prompt, strict)) {
        strict = (await tryAutoMerge(strict)) || strict;
        if (looseBodiesFeedback(prompt, strict)) strict = (await tryDropFragments(strict)) || strict;
      }
      // Same quality bar as the main loop: loose pieces, missed cuts, solid containers or a
      // bare shape send the request on to the detailed generator. The built plan is kept as a
      // fallback (shown with a "check this part" note) in case that does no better.
      const loose = strict.ok ? looseBodiesFeedback(prompt, strict) : null;
      const planProblem = strict.ok && (loose || designIssueFeedback(prompt, strict, dims.designBrief || "") || tooSimpleFeedback(prompt, strict));
      if (planProblem) {
        console.log(`[AI] Plan compiler result set aside: ${String(planProblem).slice(0, 120)}`);
        setAside = {
          candidateId: "plan_compiler",
          setAside: true,
          ok: true,
          looseBodies: loose || null,
          designIssue: loose ? null : planProblem,
          featureName: compiled.featureName,
          featureLabel: compiled.featureLabel,
          reasoning: compiled.reasoning || "Compiled deterministically from a typed build plan.",
          code: strict.code,
          score: scoreFeatureScriptCandidate(strict.code).score,
          localIssues: strict.validationIssues,
          fatalIssues: strict.fatalIssues,
          strict,
          iteration: attempt,
        };
        feedback = [{ message: String(planProblem) }];
        continue;
      }
      if (strict.ok) {
        const verified = {
          candidateId: "plan_compiler",
          ok: true,
          featureName: compiled.featureName,
          featureLabel: compiled.featureLabel,
          reasoning: compiled.reasoning || "Compiled deterministically from a typed build plan.",
          code: strict.code,
          score: scoreFeatureScriptCandidate(strict.code).score,
          localIssues: strict.validationIssues,
          fatalIssues: strict.fatalIssues,
          strict,
          iteration: attempt,
        };
        // Parts the request names but the plan has no step for (the NEMA 17 bracket came back
        // without its gussets, fillets and counterbores): one more round with the list. The
        // plan is kept, since the free-form generator does worse on such specs than a plan
        // that is merely missing a detail.
        const missing = missingNamedParts(prompt, plan);
        if (missing.length && (!incomplete || missing.length < incomplete.missing.length)) incomplete = { result: verified, missing };
        if (missing.length && attempt + 1 < MAX_PLAN_ATTEMPTS) {
          console.log(`[AI] Plan built but leaves out the ${missing.join(", ")} the request names; asking once more.`);
          feedback = [{ message: `The plan built, but it leaves out the ${missing.join(", ")} the request names. Add a step for each `
            + `(put the word in the step id, for example "gussetLeft", and use a "fillet" or "chamfer" op for those), and keep every other step the same.` }];
          continue;
        }
        const chosen = missing.length && incomplete && incomplete.missing.length < missing.length ? incomplete : (missing.length ? { result: verified, missing } : null);
        const result = chosen ? { ...chosen.result, missingParts: chosen.missing } : verified;
        console.log(`[AI] Plan compiler: verified candidate on attempt ${result.iteration + 1} (${plan.steps.length} steps${describeBuildChecks(result.strict)}${chosen ? `; still without ${chosen.missing.join(", ")}` : ""}).`);
        return result;
      }
      feedback = [...strict.blockingIssues, ...strict.fatalIssues].map(issue => ({ message: issue.message }));
      console.warn(`[AI] Plan attempt ${attempt + 1}: compiled code failed validation (${feedback.length} issue(s)): ${String(feedback[0]?.message || "").slice(0, 200)}`);
    } catch (err) {
      console.warn(`[AI] Plan attempt ${attempt + 1} threw: ${String(err?.message || err).slice(0, 160)}`);
    }
  }
  if (incomplete) {
    console.log(`[AI] Plan compiler: keeping the attempt ${incomplete.result.iteration + 1} plan, which builds but leaves out the ${incomplete.missing.join(", ")}.`);
    return { ...incomplete.result, missingParts: incomplete.missing };
  }
  return setAside;
}

// ─── Generate → Test → Fix loop ──────────────────────────────────────────────
//
// Each iteration generates one candidate, immediately validates it, and if it
// has blocking issues feeds those exact errors back into the NEXT generation
// prompt so the model can fix them rather than repeating them. The loop exits
// early as soon as a clean candidate is found, or returns the best-scoring
// candidate seen after all iterations.
//
// Groq's free tier counts prompt + max_completion_tokens against a 7000-8000 TPM limit
// per request. The full generation prompt (rules + template + example + retrieval rows
// + database context) measured ~7000-8200 tokens, so every attempt 413'd and requests
// fell back to the nearest library example (an L bracket came back as a flat plate).
// Keep the prompt under a budget by dropping the least valuable context first; the
// worked example, template directive and rules always stay.
// Calibrated against Groq's own counts in 413 errors: these prompts run ~4.6 chars per
// token (4.4 keeps a little margin). 5000 prompt + 2600 completion fits the 8000 limit.
const GENERATION_PROMPT_TOKEN_BUDGET = Number(process.env.GROQ_PROMPT_TOKEN_BUDGET || 4400);
const estimatePromptTokens = text => Math.ceil(String(text || "").length / 4.4);

// The answer gets whatever the prompt leaves of Groq's per-request limit, not a fixed cap: a
// fixed 2600 cut detailed parts off mid-file, and 8192 was always refused first (413).
const GROQ_TPM_LIMIT = Number(process.env.GROQ_TPM_LIMIT || 8000);
function groqCompletionBudget(promptTokens) {
  return Math.max(1200, Math.min(8192, GROQ_TPM_LIMIT - Math.ceil(Number(promptTokens || 0) * 1.05) - 300));
}

// With a bigger provider configured (ALT_LLM_*), send it the full instructions and examples
// (ALT_PROMPT_TOKEN_BUDGET); Groq, the backup, still gets the trimmed version (groqMessages).
const ALT_PROMPT_TOKEN_BUDGET = Number(process.env.ALT_PROMPT_TOKEN_BUDGET || 20000);
function messagesForProviders(fullSystem, fullUser, groqFitted) {
  const fitted = ALT_PROVIDERS.length ? fitGenerationMessages(fullSystem, fullUser, ALT_PROMPT_TOKEN_BUDGET) : groqFitted;
  return [{ role: "system", content: fitted.system }, { role: "user", content: fitted.user }];
}

const REPEATED_SYSTEM_SECTIONS = [
  "═══ OFFICIAL FEATURESCRIPT LIMITATIONS TO RESPECT ═══",
  "═══ HOW TO USE REFERENCE EXAMPLES IN DATABASE CONTEXT ═══",
  "═══ MANDATORY FILE STRUCTURE",
  "═══ STRUCTURE PUNCTUATION RULES",
  "═══ FUNCTION SCOPE AND EDITING RULES ═══",
  "═══ GOAL ═══",
];

// Second stage for very small budgets: worked examples the tool reference, the template and
// the auto-fixes (qSketchRegion id, skSolve, bound specs) already cover.
const SECONDARY_SYSTEM_SECTIONS = [
  "═══ PRECONDITION RULES",
  "═══ FEATURE BODY RULES",
];

// Lines of the per-request prompt that repeat the system contract.
const REPEATED_USER_LINES = [
  "AUTHORING POLICY:",
  "QUALITY TARGET:",
  "CANDIDATE MODE:",
  "- Return JSON only with featureName",
  "- Do not truncate.",
  "- Never use placeholders",
  "- Always expose editable parameters",
  "- Use FeatureScript docs and retrieved rows",
  "- Never return an empty code field",
  "- Never return diagnostics",
  "- Never store op* calls",
  "- Top-level helper functions are allowed",
];

/** The system prompt without sections that only repeat the contract (for small budgets). */
export function compactSystemPrompt(system, level = 1) {
  let text = String(system || "");
  for (const header of level >= 2 ? [...REPEATED_SYSTEM_SECTIONS, ...SECONDARY_SYSTEM_SECTIONS] : REPEATED_SYSTEM_SECTIONS) {
    const start = text.indexOf(header);
    if (start < 0) continue;
    const next = text.indexOf("═══", text.indexOf("═══", start + 3) + 3);
    const stop = next < 0 ? text.indexOf("\n\nDATABASE CONTEXT\n", start) : next;
    text = text.slice(0, start) + (stop < 0 ? "" : text.slice(stop));
  }
  // The "additional modeling rules" bullets restate the contract's hard rules.
  const rulesStart = text.indexOf("Follow these additional modeling rules exactly:");
  const rulesEnd = text.indexOf("Return ONLY a JSON object", rulesStart);
  if (rulesStart >= 0 && rulesEnd > rulesStart) text = text.slice(0, rulesStart) + text.slice(rulesEnd);
  return text;
}

function fitGenerationMessages(system, user, budget = GENERATION_PROMPT_TOKEN_BUDGET) {
  const total = () => estimatePromptTokens(system) + estimatePromptTokens(user);
  const before = total();
  const dropped = [];
  const dropUserLine = prefix => {
    const lines = user.split("\n");
    const kept = lines.filter(line => !line.startsWith(prefix));
    if (kept.length !== lines.length) {
      user = kept.join("\n");
      dropped.push(prefix.replace(/[:\s]+$/, ""));
    }
  };
  const steps = [
    () => dropUserLine("SOURCE_ROWS:"),
    () => dropUserLine("DATASET_ROWS:"),
    () => {
      const at = system.indexOf("\n\nDATABASE CONTEXT\n");
      if (at >= 0) {
        system = system.slice(0, at);
        dropped.push("DATABASE CONTEXT");
      }
    },
    () => dropUserLine("DB_ROWS:"),
    () => dropUserLine("DOC_ROWS:"),
    () => dropUserLine("STYLE HINT:"),
    () => {
      // Sections that repeat the contract or are enforced by the sanitizer/auto-fixes anyway:
      // worth less than real reference parts, so they go first (Groq only; ALT gets all).
      const before = system.length + user.length;
      system = compactSystemPrompt(system);
      user = user.split("\n").filter(line => !REPEATED_USER_LINES.some(prefix => line.startsWith(prefix))).join("\n");
      if (system.length + user.length < before) dropped.push("REPEATED RULES");
    },
    () => {
      // Keep the closest reference part (the first one) and drop the others.
      const start = user.indexOf("DATASET_REFS:");
      const end = user.indexOf("END_DATASET_REFS");
      if (start < 0 || end <= start) return;
      const block = user.slice(start, end);
      const items = [...block.matchAll(/\n(?=REAL |REFERENCE \d)/g)].map(m => m.index);
      if (items.length < 2) return;
      while (items.length > 1 && total() > budget) {
        const cutAt = start + items.pop();
        user = user.slice(0, cutAt) + "\n" + user.slice(user.indexOf("END_DATASET_REFS"));
      }
      dropped.push("EXTRA DATASET_REFS");
    },
    () => {
      const before = system.length;
      system = compactSystemPrompt(system, 2);
      if (system.length < before) dropped.push("WORKED EXAMPLES");
    },
    () => {
      const start = user.indexOf("DATASET_REFS:");
      const end = user.indexOf("END_DATASET_REFS");
      if (start >= 0 && end > start) {
        user = user.slice(0, start) + user.slice(end + "END_DATASET_REFS".length);
        dropped.push("DATASET_REFS");
      }
    },
  ];
  for (const step of steps) {
    if (total() <= budget) break;
    step();
  }
  return { system, user, before, after: total(), dropped };
}

// ── Design brief ─────────────────────────────────────────────────────────────
// One short AI call that turns "a storage holder" into the components a real one has, with
// sizes and attachment points. Skipped for basic shapes ("a washer", "a 2 inch cube").
const DESIGN_BRIEF_ENABLED = String(process.env.CAD_DESIGN_BRIEF || "true").toLowerCase() !== "false";
const WANTS_DETAIL = /\b(detailed|complex|realistic|advanced|intricate|full|complete|professional)\b/i;

function wantsDesignBrief(prompt) {
  if (!DESIGN_BRIEF_ENABLED) return false;
  return WANTS_DETAIL.test(prompt) || !BASIC_SHAPE_WORDS.test(prompt);
}

async function buildDesignBrief(prompt, requestId, references = "") {
  const detailed = WANTS_DETAIL.test(prompt);
  const system = [
    "You are a mechanical product designer preparing a build list for a CAD programmer who will model ONE solid part in Onshape.",
    "First line:  overall: W x D x H in  = the real-world size of this product as sold (for example a pen holder is about 3 x 3 x 4 in with 0.5 in holes 3 in deep, a phone stand about 3 x 4 x 5 in, a coffee mug about 3.3 in across and 3.8 in tall, a wall shelf bracket an L of two 5 in arms with a diagonal gusset).",
    `Then list the ${detailed ? "6 to 9" : "5 to 7"} components a real one has, most important first, including the small details that make it recognizable (grilles, ribs, lips, feet, holes, gussets, chamfered edges).`,
    "One line per component, in this form:  name: shape, size in inches (L x W x H or diameter x height), position, how it attaches.",
    "Rules: keep the overall size; use shapes that are easy to model (plates, boxes, cylinders, tubes, ribs, bosses, holes, slots, pockets, fillets);",
    "say for each component whether it is ADDED (must overlap what it attaches to) or CUT (must pass through or sink into the body);",
    "give positions as x, y, z from the center of the bottom of the main body; every hole, slot and pocket must lie fully inside the body it is cut from;",
    "walls 0.1 to 0.25 in thick; hollow containers state wall thickness and which side is open; holes are deep enough to be useful.",
    `Plain text only, no code, no markdown, at most ${detailed ? 200 : 170} words.`,
  ].join("\n");
  try {
    const raw = await chat(
      [{ role: "system", content: system }, { role: "user", content: `Object: ${prompt}${references ? `\n\nReal parts from a CAD dataset that are similar (use their structure and proportions as a guide, but plan the object asked for):\n${references}` : ""}` }],
      // The bigger model plans: the small one placed holes outside the body and made a pen
      // holder half an inch tall.
      COMPLEX_MODEL, [TEXT_MODEL, FALLBACK_MODEL],
      { stage: "planning", affinity: `${requestId}:brief`, maxCompletionTokens: detailed ? 1000 : 800, timeoutMs: 45000 },
    );
    const brief = String(raw || "").replace(/<think>[\s\S]*?<\/think>/gi, "").replace(/```[\s\S]*?```/g, "").trim()
      .split("\n").map(line => line.trim()).filter(Boolean).slice(0, 12).join("\n").slice(0, 1600);
    if (brief.length < 40) return "";
    console.log(`[AI] Design brief:\n${brief}`);
    return brief;
  } catch (err) {
    console.warn(`[AI] Design brief skipped: ${String(err.message || err).slice(0, 120)}`);
    return "";
  }
}

const GTF_SOFT_BUDGET_MS = Number(process.env.GTF_SOFT_BUDGET_MS || 150000); // no new attempt once a building part exists
const GTF_HARD_BUDGET_MS = Number(process.env.GTF_HARD_BUDGET_MS || 210000); // no new attempt at all

async function runGenerateTestFixLoop(prompt, dims, learningContext, retrieval, requestId) {
  // A bigger, faster provider (ALT_LLM_*) can afford more fix-and-retry rounds than Groq's free tier.
  const MAX_ITERATIONS = ALT_PROVIDERS.length ? 6 : Math.max(2, Math.min(4, CAD_CANDIDATE_COUNT));
  const slots = keySlotsForStage("generation", MAX_ITERATIONS, `${requestId}:gtf`);

  // Plan the object before coding it, so the result has the real thing's components instead
  // of one plain block.
  // Real designs from the dataset part library, for both the plan and the code.
  if (dims.datasetRefs === undefined) {
    try { dims.datasetRefs = datasetReferenceBlock(prompt); } catch { dims.datasetRefs = ""; }
    if (dims.datasetRefs) reportProgress(`Found similar real parts in ${datasetLabel()}`);
  }
  if (!dims.designBrief && wantsDesignBrief(prompt)) {
    reportProgress("Planning the design: components, sizes and how they attach");
    dims.designBrief = await buildDesignBrief(prompt, requestId, dims.datasetRefs);
  }

  let bestCandidate = null;
  let priorIssues = null; // errors from the previous iteration, injected into next prompt

  // People wait for this: once something builds, stop starting new attempts after the time
  // budget (a request with slow AI answers ran past five minutes).
  const loopStarted = Date.now();
  for (let iteration = 0; iteration < MAX_ITERATIONS; iteration += 1) {
    const elapsed = Date.now() - loopStarted;
    if (iteration > 0 && (elapsed > GTF_HARD_BUDGET_MS || (bestCandidate?.ok && elapsed > GTF_SOFT_BUDGET_MS))) {
      console.log(`[AI] GTF loop: stopping after ${Math.round(elapsed / 1000)} s (time budget), ${iteration} attempt(s) made`);
      break;
    }
    const candidateId = `i${iteration + 1}`;
    const keySlot = slots[iteration % slots.length];
    const preferSimple = iteration >= MAX_ITERATIONS - 1; // last pass: simplify to ensure cleanliness

    try {
      const fullSystem = withLearningContext(buildSystemPromptForRequest(prompt), learningContext);
      const fullUser = buildChatbotCandidatePrompt({ prompt, dims, retrieval, candidateId, preferSimple, priorIssues });
      const fitted = fitGenerationMessages(fullSystem, fullUser);
      reportProgress(iteration === 0 ? "Writing FeatureScript" : `Writing FeatureScript again (attempt ${iteration + 1}) with the fixes`);
      console.log(`[AI] GTF iteration ${iteration + 1}: prompt ~${fitted.before} -> ~${fitted.after} tokens (budget ${GENERATION_PROMPT_TOKEN_BUDGET})${fitted.dropped.length ? `, dropped ${fitted.dropped.join(", ")}` : ""}; system ${fitted.system.length} chars, user ${fitted.user.length} chars`);
      const raw = await chat(messagesForProviders(fullSystem, fullUser, fitted), selectCodeGenerationModel(), codeGenerationFallbackModels(selectCodeGenerationModel()), {
        stage: "generation",
        affinity: `${requestId}:gtf:${candidateId}`,
        keySlot,
        fullCode: true,
        maxCompletionTokens: GROQ_CODE_MAX_COMPLETION_TOKENS,
        jsonSchema: FEATURESCRIPT_GENERATION_JSON_SCHEMA,
        groqMessages: [{ role: "system", content: fitted.system }, { role: "user", content: fitted.user }],
        groqMaxCompletionTokens: groqCompletionBudget(fitted.after),
      });

      const parsed = parseFeatureScriptJson(raw, dims);
      if (!parsed?.code) {
        const rawText = String(raw || "").trim();
        const cutOffJson = rawText.length > 3000 && !rawText.endsWith("}");
        priorIssues = [{ message: cutOffJson
          ? "Your previous answer was TOO LONG and was cut off before the end. Write a much SHORTER file: reasoning in one sentence, no comments, at most 6 parameters, the PART KIT helpers and for loops for repeated features. Return only the JSON object."
          : "Previous attempt returned invalid JSON or an empty code field. You MUST return only a JSON object with featureName, featureLabel, reasoning, and code." }];
        console.warn(`[AI] GTF iteration ${iteration + 1}: invalid JSON, retrying with feedback`);
        if (iteration < MAX_ITERATIONS - 1) await new Promise(resolve => setTimeout(resolve, 300));
        continue;
      }

      // ── TEST ─────────────────────────────────────────────────────────────
      let strict = await applyOnshapeCompileCheck(validateFeatureScriptStrict(parsed.code));
      // Several pieces where one object was asked for: join everything that touches before
      // spending another AI attempt on it (handles, ribs and feet that were never merged).
      if (strict.ok && looseBodiesFeedback(prompt, strict)) {
        const merged = await tryAutoMerge(strict);
        if (merged) strict = merged;
      }
      // Still loose, but the extra pieces are tiny fragments (under 5 % of the volume, e.g.
      // ribs of a union that never touched the bowl): remove them instead of returning them.
      if (strict.ok && looseBodiesFeedback(prompt, strict)) {
        const cleaned = await tryDropFragments(strict);
        if (cleaned) strict = cleaned;
      }
      const scored = scoreFeatureScriptCandidate(strict.code);
      const candidate = {
        candidateId,
        ok: strict.ok,
        featureName: parsed.featureName,
        featureLabel: parsed.featureLabel,
        reasoning: parsed.reasoning,
        code: strict.code,
        score: scored.score,
        localIssues: strict.validationIssues,
        fatalIssues: strict.fatalIssues,
        strict,
        iteration,
        looseBodies: strict.ok ? looseBodiesFeedback(prompt, strict) : null,
        tooSimple: strict.ok ? tooSimpleFeedback(prompt, strict) : null,
        designIssue: strict.ok ? designIssueFeedback(prompt, strict, dims.designBrief) : null,
      };

      // Track the best candidate seen across all iterations: clean first, then one
      // connected solid over loose pieces, then a real design over a bare shape, then score.
      const rank = c => [c.ok ? 1 : 0, c.looseBodies ? 0 : 1, c.designIssue ? 0 : 1, c.tooSimple ? 0 : 1, c.score];
      const better = (a, b) => { const ra = rank(a), rb = rank(b); for (let k = 0; k < ra.length; k += 1) if (ra[k] !== rb[k]) return ra[k] > rb[k]; return false; };
      if (!bestCandidate || better(candidate, bestCandidate)) {
        bestCandidate = candidate;
      }

      // Builds, but as several loose pieces: one more attempt to connect them (the
      // working version stays as the fallback).
      if (strict.ok && candidate.looseBodies && iteration < MAX_ITERATIONS - 1) {
        priorIssues = [{ message: candidate.looseBodies }];
        console.log(`[AI] GTF iteration ${iteration + 1}/${MAX_ITERATIONS}: builds but as ${strict.localBuild.metrics.bodies} separate pieces; asking to connect them`);
        reportProgress(`Found a problem: the part came out as ${strict.localBuild.metrics.bodies} separate pieces, connecting them`);
        await new Promise(resolve => setTimeout(resolve, 300));
        continue;
      }
      if (strict.ok && candidate.designIssue && iteration < MAX_ITERATIONS - 1) {
        priorIssues = [{ message: candidate.designIssue }];
        console.log(`[AI] GTF iteration ${iteration + 1}/${MAX_ITERATIONS}: builds, but ${candidate.designIssue.slice(0, 120)}`);
        reportProgress(`Found a problem: ${candidate.designIssue.slice(0, 900)}`);
        await new Promise(resolve => setTimeout(resolve, 300));
        continue;
      }
      if (strict.ok && candidate.tooSimple && iteration < MAX_ITERATIONS - 1) {
        priorIssues = [{ message: candidate.tooSimple }];
        console.log(`[AI] GTF iteration ${iteration + 1}/${MAX_ITERATIONS}: builds but is one bare shape; asking for the object's real features`);
        reportProgress("Found a problem: the part is one plain shape, adding the object's real features");
        await new Promise(resolve => setTimeout(resolve, 300));
        continue;
      }

      // Early exit: this candidate is fully clean
      if (strict.ok) {
        console.log(`[AI] GTF loop: clean candidate on iteration ${iteration + 1}/${MAX_ITERATIONS}${describeBuildChecks(strict) ? ` (${describeBuildChecks(strict).slice(2)})` : ""}`);
        break;
      }

      // ── FIX (build feedback for next iteration) ───────────────────────────
      const blockingMessages = strict.blockingIssues.slice(0, 8).map(i => ({ message: i.message }));
      const fatalMessages = strict.fatalIssues.slice(0, 4).map(i => ({ message: i.message }));
      priorIssues = [...blockingMessages, ...fatalMessages];
      const cutOff = strict.blockingIssues.some(issue => /truncated|Unbalanced braces/i.test(String(issue.message || "")));
      if (parsed.recoveredFromTruncation || cutOff) {
        console.warn(`[AI] GTF iteration ${iteration + 1}: response was truncated; auto-closed the file before validation.`);
        priorIssues.unshift({ message: "Your previous answer was TOO LONG and was cut off before the end, so it could not run. Write a much SHORTER file: reasoning in one sentence, no comments, at most 6 parameters, the PART KIT helpers (kitBox/kitCylinder/kitRod/kitCut/kitMerge) instead of hand-written sketches, and for loops for repeated features (holes, slots, ribs) instead of writing each one out. Still build every main component." });
      }
      console.log(`[AI] GTF iteration ${iteration + 1}/${MAX_ITERATIONS}: ${priorIssues.length} issue(s) fed back → next prompt`);
      // Diagnostics: GTF_DUMP_DIR=some/folder keeps each failing candidate with its issues.
      if (process.env.GTF_DUMP_DIR) {
        try {
          mkdirSync(process.env.GTF_DUMP_DIR, { recursive: true });
          writeFileSync(join(process.env.GTF_DUMP_DIR, `gtf_${Date.now()}_${iteration + 1}.fs`),
            `// ISSUES:\n${priorIssues.map(issue => `//   ${String(issue.message || "").replace(/\s+/g, " ")}`).join("\n")}\n\n${strict.code || ""}`);
        } catch { /* diagnostics only */ }
      }
      reportProgress(`Found a problem: ${String(priorIssues[0]?.message || "").replace(/\s+/g, " ").slice(0, 900)}`);
      for (const issue of priorIssues.slice(0, 3)) {
        console.log(`[AI]   issue: ${String(issue.message || "").slice(0, 180)}`);
      }
    } catch (reason) {
      const msg = reason?.message || String(reason);
      console.warn(`[AI] GTF iteration ${iteration + 1} threw: ${msg}`);
      priorIssues = [{ message: `Previous attempt threw an error: ${msg.slice(0, 200)}` }];
    }

    if (iteration < MAX_ITERATIONS - 1) {
      await new Promise(resolve => setTimeout(resolve, 300));
    }
  }

  return bestCandidate;
}

async function runRepairCycle(code, learningContext, maxAttempts = CAD_REPAIR_ATTEMPTS) {
  let strict = await applyOnshapeCompileCheck(validateFeatureScriptStrict(code));
  let workingCode = strict.code;
  let localIssues = strict.validationIssues;
  let fatalIssues = strict.fatalIssues;
  const explanations = [];
  let repaired = false;

  for (let attempt = 0; attempt < maxAttempts && (!strict.ok); attempt += 1) {
    const issueText = [
      ...strict.blockingIssues.map(issue => `Line ${issue.line || "?"}: ${issue.message}`),
      ...fatalIssues.map(issue => `Fatal: ${issue.message}`),
    ].slice(0, 16).join("\n");

    const repair = await debugFeatureScript(workingCode, issueText, {
      learningContext,
      stage: "repair",
      affinity: `repair:${stableHash(workingCode)}:${attempt}`,
    });
    if (!repair?.fixed) break;
    strict = await applyOnshapeCompileCheck(validateFeatureScriptStrict(repair.fixed));
    workingCode = strict.code;
    explanations.push(repair.explanation || `Repair pass ${attempt + 1} applied.`);
    repaired = true;
    localIssues = strict.validationIssues;
    fatalIssues = strict.fatalIssues;
  }

  return { code: workingCode, localIssues, fatalIssues, repaired, explanations, strict };
}

async function generateSimplifiedCandidate(prompt, dims, learningContext, retrieval, requestId) {
  const [slot] = keySlotsForStage("generation", 1, `${requestId}:chatbot:simplify`);
  const raw = await chat([
    { role: "system", content: withLearningContext(buildSystemPromptForRequest(prompt), learningContext) },
    { role: "user", content: buildChatbotCandidatePrompt({ prompt, dims, retrieval, candidateId: "simplify", preferSimple: true }) },
  ], selectCodeGenerationModel(), codeGenerationFallbackModels(selectCodeGenerationModel()), {
    stage: "generation",
    affinity: `${requestId}:chatbot:simplify`,
    keySlot: slot,
    fullCode: true,
    maxCompletionTokens: GROQ_CODE_MAX_COMPLETION_TOKENS,
    jsonSchema: FEATURESCRIPT_GENERATION_JSON_SCHEMA,
  });
  return parseFeatureScriptJson(raw, dims);
}

// Gear sizes the prompt states outright, in inches. They win over the AI's reading, which fills
// in a default 1 inch radius: "module 2, 24 teeth" came out 55 mm across instead of 52.
export function gearSizesFromPrompt(prompt, dims = {}) {
  const text = String(prompt || "");
  const stated = promptDimsFallback(text) || {};
  const sizes = {};
  for (const key of ["numTeeth", "holeRadiusInches", "depthInches"]) if (stated[key] > 0) sizes[key] = stated[key];
  const teeth = sizes.numTeeth || dims.numTeeth;
  const module = text.match(/\bmodule\s*(?:of|=|:)?\s*(\d+(?:\.\d+)?)/i) || text.match(/\b(\d+(?:\.\d+)?)\s*(?:mm\s*)?module\b/i);
  const pitch = text.match(/\b(\d+(?:\.\d+)?)\s*(?:dp|diametral pitch)\b/i);
  if (module && teeth > 0) sizes.pitchRadius = Number(module[1]) * teeth / 2 / 25.4;
  else if (pitch && teeth > 0) sizes.pitchRadius = teeth / Number(pitch[1]) / 2;
  return sizes;
}

function buildGearTemplateResult(prompt, dims, learningContext, retrieval, warnings = []) {
  const code = buildFeatureScript({ ...dims, ...gearSizesFromPrompt(prompt, dims), shape: "GEAR_SPUR", keyway: dims.keyway ?? /\bkey ?ways?\b|\bkeyed\b/i.test(prompt) });
  const orchestration = {
    status: "completed",
    completionLevel: "simplified",
    failedPass: null,
    keySlotsUsed: buildKeySlotUsage(),
    passes: {
      intent: { shape: dims.shape, confidence: dims.confidence },
      retrieval: { summaries: retrieval.summaries },
      generation: { selectedCandidateId: "gear_template_fallback" },
      repair: { repaired: false, explanation: [] },
      fallback: { used: "gear_template" },
    },
    provenance: {
      dbRows: normalizeRetrievedRows(retrieval.dbRows, "db"),
      datasetRows: normalizeRetrievedRows(retrieval.datasetRows, "dataset"),
      sourceRows: normalizeRetrievedRows(retrieval.sourceRows, "source"),
      docRows: retrieval.docRows || [],
    },
    warnings,
    omissions: ["Returned the dedicated spur gear fallback because AI candidates were not compile-safe."],
  };

  return {
    code,
    featureName: dims.featureName,
    featureLabel: dims.featureLabel,
    thinking: buildThinkingTrace(prompt, dims, {
      generationMode: "gear_template_fallback",
      learningExamples: learningContext.examples.length,
      orchestration,
    }),
    dims,
    generationMode: "gear_template_fallback",
    completionLevel: "simplified",
    warnings,
    omissions: orchestration.omissions,
    orchestration,
  };
}

// ─── Public: Generate ─────────────────────────────────────────────────────────

/**
 * Every result's dialog sizes that are within 6 % of a size the prompt states are set to exactly
 * that size (8 mm came out as 0.31 in = 7.87 mm; a 100 mm, 10 mm thick flange as 101.6 x 9.5 mm).
 * The snapped part is test-built again and kept only if it still builds the same way.
 */
export async function generateFeatureScript(prompt, options = {}) {
  const result = await generateFeatureScriptCore(prompt, options);
  if (!result?.code || looksLikeEditRequest(prompt)) return result;
  try {
    const { code, snapped } = snapDefaultsToStatedSizes(result.code, prompt);
    if (!snapped.length) return result;
    const [before, after] = await Promise.all([localBuildFeatureScript(result.code), localBuildFeatureScript(code)]);
    if (after.ok === false || (before.ok && after.metrics?.bodies !== before.metrics?.bodies)) {
      console.log(`[AI] Exact stated sizes would break the part (${after.error || "piece count changed"}); kept the AI's values.`);
      return result;
    }
    const fmt = value => `${Number((value * 25.4).toPrecision(4))} mm`;
    console.log(`[AI] Set to the exact stated sizes: ${snapped.map(s => `${s.name} ${s.from} -> ${s.to} in`).join(", ")}`);
    return {
      ...result,
      code,
      warnings: [...(result.warnings || []), `Set to the exact sizes you asked for: ${snapped.map(s => `${s.name} ${fmt(s.from)} -> ${fmt(s.to)}`).join(", ")}.`],
    };
  } catch (err) {
    console.warn(`[AI] Stated-size snap skipped: ${String(err?.message || err).slice(0, 120)}`);
    return result;
  }
}

async function generateFeatureScriptCore(prompt, options = {}) {
  console.log(`[AI] Generating: "${prompt}"`);

  const learningContext = normalizeLearningContext(options.learningContext);
  const history = Array.isArray(options.history) ? options.history : [];
  const requestId = options.requestId || makeRequestId(prompt);
  // A follow-up on the user's current part edits that part (no templates, no new design).
  if (lastPartInHistory(history) && looksLikeEditRequest(prompt)) {
    console.log(`[AI] Editing the previous part: "${prompt}"`);
    reportProgress("Editing your current part");
    return editFeatureScript(prompt, history, requestId);
  }

  // A plain primitive (cube, cylinder, cone, tube, ring, prism, plate with holes): the tested
  // template with the prompt's sizes, standing on the Top plane. Checked by the test build
  // before it is returned; anything else falls through to the normal path.
  const primitive = plainPrimitiveDims(prompt);
  if (primitive) {
    const code = buildFeatureScript(primitive);
    const build = await localBuildFeatureScript(code);
    // The plate template has one hole: "four 6 mm holes" went out with one (shown as a success).
    const holesWanted = requestedHoleCount(prompt);
    const holesShort = holesWanted && Number.isFinite(build.metrics?.cylinder_faces) && build.metrics.cylinder_faces < holesWanted;
    if (holesShort) console.log(`[AI] Shape template has ${build.metrics.cylinder_faces} round faces for ${holesWanted} holes; using the normal path`);
    if (build.ok !== false && !holesShort) {
      console.log(`[AI] Plain ${primitive.shape.toLowerCase()} from the template`);
      reportProgress(`Building a ${primitive.featureLabel.toLowerCase()} from the shape template`);
      return {
        code,
        featureName: primitive.featureName,
        featureLabel: primitive.featureLabel,
        thinking: `"${prompt}" is a plain ${primitive.shape.toLowerCase().replace(/_/g, " ")}, so the tested template was used with the sizes you gave (defaults for the rest), standing on the Top plane. Every size is editable in the feature dialog.`,
        dims: primitive,
        generationMode: "shape_template",
        completionLevel: "full",
        warnings: ["Built from the tested shape template: every size is editable in the feature dialog."],
        omissions: [],
        orchestration: { status: "completed", completionLevel: "full", failedPass: null, passes: { fallback: { used: `shape_template:${primitive.shape}` } }, warnings: [], omissions: [] },
      };
    }
    if (!holesShort) console.warn(`[AI] Shape template for ${primitive.shape} did not build (${build.error}); using the normal path`);
  }

  // A prompt that simply names a standard part (hex nut, pipe flange, pillow block, chair, ...)
  // gets the verified BenchCAD part: converted from its CadQuery program and checked against
  // CadQuery's own volume. Exact geometry, no AI call.
  // An example called exactly what was asked ("a piston", "a key", "a plate") comes before a
  // standard part that merely shares the word (a parallel key, a keyhole plate).
  const namesake = plainCuratedExample(prompt);
  const exactNamesake = namesake && namesake.title.toLowerCase().split(/[\s-]+/).every(word => new RegExp("\\b" + word + "s?\\b", "i").test(prompt));
  const standardPart = exactNamesake ? null : benchcadPart(prompt);
  if (standardPart) {
    console.log(`[AI] Standard part: ${standardPart.family} (${standardPart.variant})`);
    reportProgress(`Found the exact standard part: ${standardPart.label}`);
    const featureName = standardPart.code.match(/export const (\w+)/)?.[1] || "standardPart";
    const scaledPart = await scaleStandardPartToPrompt(standardPart.code, prompt).catch(() => null);
    return {
      code: scaledPart?.code || standardPart.code,
      featureName,
      featureLabel: standardPart.label,
      thinking: `"${prompt}" names a standard ${standardPart.label.toLowerCase()}, so the verified ${standardPart.label} from the ${standardPart.source === "ai-cad" ? "ai-cad example projects" : "BenchCAD part set"} was returned${standardPart.what ? ` (${standardPart.what})` : ""}: converted from its CadQuery program and checked against the original's volume and size. Describe sizes or features (for example "with 6 bolt holes" or "80 mm wide") to have the AI build a custom one instead.`,
      dims: { shape: "STANDARD_PART", featureName, featureLabel: standardPart.label, confidence: "HIGH" },
      generationMode: "benchcad_part",
      completionLevel: "full",
      warnings: [`Exact standard part: ${standardPart.label}${standardPart.standard ? ` (${standardPart.standard})` : ""} from the ${standardPart.source === "ai-cad" ? "ai-cad example projects (Apache-2.0)" : "BenchCAD set"}, checked against its original. Sizes are millimeters; change "Scale (%)" in the feature dialog, or describe the sizes you need and ask again for a custom one.`, ...(scaledPart ? [scaledPart.note] : [])],
      omissions: [],
      orchestration: { status: "completed", completionLevel: "full", failedPass: null, passes: { fallback: { used: `benchcad:${standardPart.family}` } }, warnings: [], omissions: [] },
    };
  }

  // Same for the hand-checked examples ("a vase", "a coffee mug", "a pen", "a picture frame").
  const plainExample = plainCuratedExample(prompt);
  if (plainExample) {
    console.log(`[AI] Hand-checked example: ${plainExample.title}`);
    reportProgress(`Found the hand-checked ${plainExample.title}`);
    const featureName = plainExample.content.match(/export const (\w+)/)?.[1] || plainExample.id.replace(/[^a-zA-Z0-9_]/g, "");
    return {
      code: plainExample.content,
      featureName,
      featureLabel: plainExample.title,
      thinking: `"${prompt}" names a ${plainExample.title.toLowerCase()}, so the hand-checked ${plainExample.title} feature was returned. ${plainExample.lesson || ""} Describe sizes or features to have the AI build a custom one instead.`.trim(),
      dims: { shape: "CURATED_EXAMPLE", featureName, featureLabel: plainExample.title, confidence: "HIGH" },
      generationMode: "curated_example",
      completionLevel: "full",
      warnings: [`Hand-checked ${plainExample.title}: every size is editable in the feature dialog. Describe the sizes or features you need and ask again for a custom design.`],
      omissions: [],
      orchestration: { status: "completed", completionLevel: "full", failedPass: null, passes: { fallback: { used: `curated_example:${plainExample.id}` } }, warnings: [], omissions: [] },
    };
  }

  reportProgress("Working out the part's shape and sizes");
  const dims = applyPromptHeuristics(prompt, await extractDims(prompt, learningContext, history, { requestId }));
  console.log(`[AI] shape=${dims.shape} confidence=${dims.confidence}`);

  // A plain spur gear: the involute gear generator is exact (teeth count, pitch radius, bore,
  // face width, keyway all editable) and verified in the simulator sweep; the AI only ever
  // produced worse gears, slowly (a 24-tooth gear request ran past five minutes).
  if (dims.shape === "GEAR_SPUR" && !NOT_A_PLAIN_SPUR_GEAR.test(prompt)) {
    console.log("[AI] Spur gear: using the involute gear generator");
    reportProgress("Building an involute spur gear");
    const gear = buildGearTemplateResult(prompt, dims, learningContext, buildChatbotRetrievalBundle(prompt, dims, learningContext), []);
    return {
      ...gear,
      generationMode: "gear_generator",
      completionLevel: "full",
      warnings: ["Involute spur gear from the built-in gear generator: change Number of Teeth, Pitch Radius, Bore Radius, Face Width and Keyway in the feature dialog."],
    };
  }

  const mathAnalysis = performGeometricReasoning(dims);
  learningContext.notes.push(`Geometric Reasoning: ${mathAnalysis}`);

  try {
    const retrieval = buildChatbotRetrievalBundle(prompt, dims, learningContext);

    // ── Tier routing ─────────────────────────────────────────────────────
    // Strong curated-example match → the example-grounded GTF loop (Tier 1).
    // No strong match (novel/complex shape) → typed-plan generation first
    // (Tier 2), with the GTF loop as fallback.
    let bestCandidate = null;
    // The AI picks from the datasets first. A short request ("a phone stand", "a coat hook")
    // that a dataset part fully matches gets it directly; otherwise the pick is kept as the
    // backup in place of keyword-matched fallbacks (a NEMA 17 bracket became a flat plate).
    const statedSizeCount = countStatedSizes(prompt);
    const datasetChoice = ENABLE_DATASET_CHOICE ? await aiDatasetChoice(prompt, dims, requestId) : null;
    if (datasetChoice?.fit === "exact" && statedSizeCount <= 2 && String(prompt).split(/\s+/).length <= 30) {
      console.log(`[AI] Using the AI's dataset pick: ${datasetChoice.candidate.name.slice(0, 80)}`);
      return datasetChoice.result;
    }
    const strongExampleMatch = selectFsExamplesForPrompt(prompt, dims, 1, 2);
    // A long, fully dimensioned spec ("80mm housing, 2.5mm wall, six 3mm holes on a 50mm circle")
    // also goes to the plan first: at that prompt size the loop drops the worked example anyway
    // to fit the free-tier token limit, and the plan cannot have syntax errors.
    const statedSizes = statedSizeCount;
    const detailedSpec = statedSizes >= 5 || String(prompt).split(/\s+/).length > 60;
    let planFallback = null;
    const planFirst = ENABLE_PLAN_COMPILER && dims.shape !== "GEAR_SPUR" && (strongExampleMatch.length === 0 || detailedSpec);
    if (planFirst) {
      const planResult = await generateViaPlanCompiler(prompt, dims, learningContext, requestId);
      if (planResult?.setAside) planFallback = planResult;
      else bestCandidate = planResult;
    }
    if (!bestCandidate) {
      bestCandidate = await runGenerateTestFixLoop(prompt, dims, learningContext, retrieval, requestId);
      // An example that only shares a word ("a pencil" matched the Pencil Holder) sends the request
      // to the detailed generator first. When nothing it wrote builds, the plan compiler gets a
      // turn before the closest dataset shape (a flat 0.9 mm hexagon came back as the pencil).
      // Also when its part falls apart into loose pieces (a statue came back as 3 pieces with the
      // plan never tried; the plan had built a statue in one piece before).
      if ((!bestCandidate?.ok || bestCandidate.looseBodies) && !planFirst && ENABLE_PLAN_COMPILER && dims.shape !== "GEAR_SPUR") {
        console.log(bestCandidate?.ok ? "[AI] The detailed generator's part is in loose pieces; trying the plan compiler." : "[AI] The detailed generator found nothing that builds; trying the plan compiler.");
        reportProgress("Trying a step-by-step plan instead");
        const planResult = await generateViaPlanCompiler(prompt, dims, learningContext, requestId).catch(() => null);
        if (planResult?.setAside) planFallback = planResult;
        else if (planResult?.ok && !planResult.looseBodies) bestCandidate = planResult;
      }
      // Also when the detailed generator's part falls apart and the plan's is one piece (a statue
      // came back in 4 loose pieces while the plan had built it whole with one buried detail).
      // A plan result that was set aside has a known problem; the AI's close dataset pick is a real,
      // test-built design of the same kind of object, so it comes first (a tilted phone stand came
      // back as an 80 x 6 x 6 mm bar while the BenchCAD phone stand was the backup).
      if (planFallback && !bestCandidate?.ok && datasetChoice?.result) {
        const backupBuild = dims.designBrief ? await localBuildFeatureScript(datasetChoice.result.code).catch(() => null) : null;
        if (!proportionsClash(dims.designBrief, backupBuild)) {
          console.log(`[AI] Nothing the AI wrote is right; using the close dataset part "${datasetChoice.candidate.name.slice(0, 60)}" over the flawed plan result.`);
          return {
            ...datasetChoice.result,
            warnings: [...(datasetChoice.result.warnings || []), "The AI's own designs for this request had problems, so the closest real design was used. Generate again for a new AI design."],
          };
        }
      }
      if (planFallback && (!bestCandidate?.ok || (bestCandidate.looseBodies && !planFallback.looseBodies))) {
        console.log(bestCandidate?.ok ? "[AI] The detailed generator's part is in loose pieces; using the one-piece plan result with a note." : "[AI] The detailed generator found nothing that builds; using the built plan result with a note.");
        bestCandidate = planFallback;
      }
    }

    let selectedCode = bestCandidate?.code || "";
    let selectedFeatureName = bestCandidate?.featureName || dims.featureName;
    let selectedFeatureLabel = bestCandidate?.featureLabel || dims.featureLabel;
    let selectedReasoning = bestCandidate?.reasoning || "The generate-test-fix loop assembled a FeatureScript candidate from retrieved docs, memory rows, and dataset hints.";
    let generationModeLabel = bestCandidate?.ok ? "gtf_clean" : "gtf_best_effort";
    let completionLevel = bestCandidate?.ok ? "full" : "repaired";
    let warnings = [];
    // Never present a part with a known problem as a clean success.
    if (bestCandidate?.ok && (bestCandidate.looseBodies || bestCandidate.designIssue)) {
      const pieces = bestCandidate.strict?.localBuild?.metrics?.bodies;
      warnings.push(bestCandidate.looseBodies
        ? `Check this part before using it: it still comes out as ${pieces} separate pieces instead of one. Try generating again or describe how the pieces attach.`
        : `Check this part before using it: ${String(bestCandidate.designIssue).replace(/^The part built, but it is not right yet\.\s*/, "").replace(/\s*Keep everything else the same\.$/, "").slice(0, 260)}`);
    }
    let omissions = [];
    if (bestCandidate?.ok && bestCandidate.missingParts?.length) {
      omissions.push(`This part leaves out the ${bestCandidate.missingParts.join(", ")} named in the request; add them in Onshape or try generating again.`);
      warnings.push(omissions[omissions.length - 1]);
    }
    const recoveryCaution = strict => {
      if (!strict?.ok) return null;
      const loose = looseBodiesFeedback(prompt, strict);
      const design = designIssueFeedback(prompt, strict, dims.designBrief);
      if (loose) return `Check this part before using it: it comes out as ${strict.localBuild?.metrics?.bodies} separate pieces instead of one. Try generating again or describe how the pieces attach.`;
      if (design) return `Check this part before using it: ${String(design).replace(/^The part built, but it is not right yet\.\s*/, "").replace(/\s*Keep everything else the same\.$/, "").slice(0, 260)}`;
      return null;
    };
    // Normalise repairSummary shape so the rest of the function can read it unchanged
    let repairSummary = {
      repaired: Boolean(bestCandidate && !bestCandidate.ok && selectedCode),
      explanation: bestCandidate?.ok ? [] : [`GTF loop exhausted ${Math.max(2, Math.min(4, CAD_CANDIDATE_COUNT))} iteration(s); returning best-scoring candidate.`],
      localIssues: bestCandidate?.localIssues || [],
      fatalIssues: bestCandidate?.fatalIssues || [],
      strict: bestCandidate?.strict || null,
    };
    let fallbackUsed = "none";
    let localFallbackReason = "";

    // The AI's best attempt builds but still has a known design problem after every retry.
    // When a hand-checked example clearly matches the prompt, a verified part beats a flawed
    // one (a "TV with an ethernet cable" kept coming back as a slab with the screen buried
    // inside it while the library has a working TV).
    if (bestCandidate?.ok && (bestCandidate.looseBodies || bestCandidate.designIssue)) {
      // A part in separate pieces is not usable at all, so one typed word naming the same kind of
      // object is enough ("a bottle with a screw cap" came back in 2 to 4 pieces while the
      // hand-checked Bottle With Neck matched only on "bottle").
      const curated = strongCuratedExample(prompt, dims, { minScore: bestCandidate.looseBodies ? 2 : 4 });
      if (curated) {
        console.log(`[AI] Best AI attempt still has a design problem; returning the "${curated.example.title}" example instead.`);
        selectedCode = curated.code;
        selectedFeatureName = curated.example.id.replace(/[^a-zA-Z0-9_]/g, "");
        selectedFeatureLabel = curated.example.title;
        selectedReasoning = `The AI's attempts kept a design problem, so the hand-checked ${curated.example.title} example was used. ${curated.example.lesson || ""}`.trim();
        generationModeLabel = "curated_example_over_flawed_ai";
        completionLevel = "full";
        fallbackUsed = `curated_example:${curated.example.id}`;
        const problem = bestCandidate.looseBodies
          ? `it came out as ${bestCandidate.strict?.localBuild?.metrics?.bodies} separate pieces`
          : String(bestCandidate.designIssue).replace(/^The part built, but it is not right yet\.\s*/, "").split(/(?<=\.)\s/)[0].slice(0, 160);
        warnings = [`The AI's attempts kept a design problem (${problem}), so the hand-checked "${curated.example.title}" example was returned${curated.sizes ? ` with your sizes applied (${curated.sizes})` : ""}. Generate again for a new AI design.`];
        repairSummary = { repaired: false, explanation: [], localIssues: [], fatalIssues: [], strict: validateFeatureScriptStrict(curated.code) };
      } else if (datasetChoice?.result && (bestCandidate.looseBodies || /nothing in the part is slanted|the part is not tilted|too simple|plain outline/i.test(String(bestCandidate.designIssue || "")))) {
        // The AI's part misses the main thing asked (the tilt, any real detail, or holding together)
        // and the AI's close dataset pick is a real design of that object: use it (a phone stand
        // "with the back tilted 15 degrees" came back flat while the BenchCAD stand's back is tilted).
        const backupBuild = dims.designBrief ? await localBuildFeatureScript(datasetChoice.result.code).catch(() => null) : null;
        if (!proportionsClash(dims.designBrief, backupBuild)) {
          console.log(`[AI] Best AI attempt misses what was asked; returning the close dataset part "${datasetChoice.candidate.name.slice(0, 60)}" instead.`);
          const problem = bestCandidate.looseBodies
            ? `it came out as ${bestCandidate.strict?.localBuild?.metrics?.bodies} separate pieces`
            : String(bestCandidate.designIssue).replace(/^The part built, but it is not right yet\.\s*/, "").split(/(?<=\.)\s/)[0].slice(0, 160);
          return {
            ...datasetChoice.result,
            warnings: [`The AI's own design had a problem (${problem}), so the closest real design was used.`, ...(datasetChoice.result.warnings || [])],
          };
        }
      }
    }

    if (selectedCode && (!repairSummary.strict?.ok || repairSummary.fatalIssues.length || countBlockingValidationIssues(repairSummary.localIssues) > 0)) {
      const repairedCandidate = await runRepairCycle(selectedCode, learningContext, CAD_REPAIR_ATTEMPTS);
      const repairedScore = scoreFeatureScriptCandidate(repairedCandidate.code || "").score;
      const originalScore = bestCandidate?.score ?? -Infinity;
      if (repairedCandidate?.code && (repairedCandidate.strict?.ok || repairedScore >= originalScore)) {
        selectedCode = repairedCandidate.code;
        repairSummary = {
          ...repairedCandidate,
          explanation: repairedCandidate.explanations || [],
        };
        if (repairedCandidate.strict?.ok) {
          generationModeLabel = "gtf_repaired_clean";
          completionLevel = "full";
        }
        if (repairedCandidate.repaired) {
          warnings.push("Automatic repair was applied after local FeatureScript validation.");
        }
        // A repair makes the code build; it says nothing about the shape. Repaired parts get the
        // same checks as the AI's own attempts (an L bracket came back as two loose bars with no
        // holes, labelled clean and full).
        const repairedCaution = recoveryCaution(repairedCandidate.strict);
        if (repairedCaution) {
          generationModeLabel = "gtf_repaired";
          completionLevel = "repaired";
          warnings.push(repairedCaution);
          const curated = strongCuratedExample(prompt, dims);
          if (curated) {
            selectedCode = curated.code;
            selectedFeatureName = curated.example.id.replace(/[^a-zA-Z0-9_]/g, "");
            selectedFeatureLabel = curated.example.title;
            generationModeLabel = "curated_example_over_flawed_ai";
            completionLevel = "full";
            fallbackUsed = `curated_example:${curated.example.id}`;
            warnings = [`The AI's attempts kept a design problem, so the hand-checked "${curated.example.title}" example was returned${curated.sizes ? ` with your sizes applied (${curated.sizes})` : ""}. Generate again for a new AI design.`];
            repairSummary = { repaired: false, explanation: [], localIssues: [], fatalIssues: [], strict: validateFeatureScriptStrict(curated.code) };
          }
        }
      }
    }

    const hasBlockingSelectedIssues = () =>
      !selectedCode
      || !repairSummary.strict?.ok
      || repairSummary.fatalIssues.length > 0
      || countBlockingValidationIssues(repairSummary.localIssues) > 0;

    if (hasBlockingSelectedIssues() && ENABLE_OPERATION_COMPILER_FALLBACK) {
      const localResult = buildLocalRobustFeatureScript(prompt, dims, null, retrieval, learningContext);
      if (localResult?.code) {
        return buildCompletedLocalResult(
          prompt,
          dims,
          learningContext,
          {
            status: "completed",
            completionLevel,
            failedPass: "ai_generation",
            passes: {
              generation: {
                selectedCandidateId: bestCandidate?.candidateId || "none",
                fallbackUsed: fallbackUsed || "operation_compiler",
              },
              validation: {
                localIssueCount: repairSummary.localIssues.length,
                fatalIssueCount: repairSummary.fatalIssues.length,
                repaired: repairSummary.repaired,
              },
            },
          },
          localResult,
          "Deterministic operation compiler replaced the AI candidate because validator checks still showed blocking FeatureScript issues after repair."
        );
      }
      localFallbackReason = "No deterministic local fallback matched this prompt, so AI recovery continued.";
      selectedCode = "";
    } else if (hasBlockingSelectedIssues()) {
      localFallbackReason = "Operation-compiler fallback is disabled; continuing with AI repair/recovery only.";
      selectedCode = "";
    }

    if ((!selectedCode || repairSummary.fatalIssues.length) && dims.shape === "GEAR_SPUR" && !NOT_A_PLAIN_SPUR_GEAR.test(prompt) && canUseTemplateFallback(dims)) {
      return buildGearTemplateResult(prompt, dims, learningContext, retrieval, [
        "Used the retained spur gear fallback because AI-generated gear candidates were not compile-safe.",
      ]);
    }

    if (!selectedCode && bestCandidate?.code) {
      warnings.push("The best AI candidate was withheld because validator checks still found blocking issues after repair and simplification.");
      omissions.push("Automatic repair and simplification did not fully resolve all blocking validator issues.");
    }

    if (!selectedCode) {
      const aiRecovery = await generateWithAiThinking(prompt, dims, learningContext, requestId);
      const recovered = aiRecovery?.code ? await runRepairCycle(aiRecovery.code, learningContext, 1) : null;
      const recoveryFailure = recovered ? await recoveryBuildFailure(recovered.code || aiRecovery.code) : "";
      if (recoveryFailure) {
        console.warn(`[AI] Recovery candidate rejected because ${recoveryFailure}`);
        omissions.push(`The recovery attempt was not used because ${recoveryFailure}`);
      } else if (recovered) {
        selectedCode = recovered.code || aiRecovery.code;
        selectedFeatureName = aiRecovery.featureName || selectedFeatureName;
        selectedFeatureLabel = aiRecovery.featureLabel || selectedFeatureLabel;
        selectedReasoning = aiRecovery.reasoning || selectedReasoning;
        repairSummary = recovered;
        generationModeLabel = "multi_key_simplified";
        completionLevel = "simplified";
        fallbackUsed = "ai_recovery";
        omissions.push("Returned the recovery candidate after the main candidate set failed.");
        const caution = recoveryCaution(recovered.strict);
        if (caution) warnings.push(caution);
      }
    }

    if (selectedCode && (!repairSummary.strict?.ok || repairSummary.fatalIssues.length || countBlockingValidationIssues(repairSummary.localIssues))) {
      warnings.push("Recovery candidate still has blocking validator issues; returning it as a partial result.");
      // Keep the selected code so the user receives AI output even when local
      // validation reports blocking or fatal issues. Mark the completion level
      // as partial so the UI indicates limited confidence.
      completionLevel = "partial";
      generationModeLabel = generationModeLabel || "partial_recovery";
      // Note: we intentionally do NOT clear `selectedCode` here.
    }

    if (!selectedCode) {
      warnings.push("No compile-safe FeatureScript could be produced after AI generation, repair, simplification, and AI recovery.");
      if (localFallbackReason) warnings.push(localFallbackReason);
      completionLevel = "partial";
      generationModeLabel = "recovery_failed";
    }

    if (repairSummary.localIssues.length) {
      warnings.push(`Validator still reports ${repairSummary.localIssues.length} issue(s).`);
    }
    if (repairSummary.fatalIssues.length) {
      warnings.push(`Fatal validator checks still report ${repairSummary.fatalIssues.length} issue(s).`);
    }
    if (repairSummary.repaired) {
      warnings.push("Automatic repair was applied to improve FeatureScript correctness.");
    }

    let shouldForceGuaranteedResult = !selectedCode || !repairSummary.strict?.ok || repairSummary.fatalIssues.length > 0 || countBlockingValidationIssues(repairSummary.localIssues) > 0;
    if (shouldForceGuaranteedResult) {
      // The rule-based validator has had false alarms; what matters is whether the part builds.
      // If the AI's own attempt builds in the local test build and the Onshape-library
      // simulator, return it rather than a template of some other object.
      const builtCandidate = await firstCandidateThatBuilds([selectedCode, repairSummary.strict?.code, bestCandidate?.code]);
      if (builtCandidate) {
        selectedCode = builtCandidate.code;
        generationModeLabel = "ai_test_built";
        completionLevel = "full";
        warnings = uniqueStrings([...warnings, "The strict rules check flagged this AI result, but it built in both local test builds (FS-Lite and the Onshape-library simulator)."]);
        repairSummary = { ...repairSummary, localIssues: [], fatalIssues: [], strict: { ...validateFeatureScriptStrict(selectedCode), ok: true } };
        shouldForceGuaranteedResult = false;
        console.log(`[AI] Using the AI result that test-built (${builtCandidate.bodies} part${builtCandidate.bodies === 1 ? "" : "s"}) instead of a fallback.`);
      }
    }
    if (shouldForceGuaranteedResult) {
      // Real CAD data before hand-written templates: the closest part from the downloaded
      // DeepCAD/Text2CAD dataset, already test-built by the local checkers.
      // A "close" dataset pick whose proportions clash with the design brief is not offered (a
      // flat 0.9 mm hexagon came back as "a 6 sided pencil" while the brief said 0.3 x 0.3 x 7 in).
      let datasetBackup = datasetChoice?.result || null;
      if (datasetBackup && datasetChoice.fit !== "exact" && dims.designBrief) {
        const backupBuild = await localBuildFeatureScript(datasetBackup.code).catch(() => null);
        if (proportionsClash(dims.designBrief, backupBuild)) {
          console.log(`[AI] The closest dataset part "${datasetChoice.candidate.name.slice(0, 60)}" has the wrong proportions for this object; not using it.`);
          datasetBackup = null;
        }
      }
      const guaranteedResult = datasetBackup || curatedFallback(prompt, dims) || (await datasetLibraryFallback(prompt)) || buildGuaranteedFeatureScript(prompt, dims, learningContext, retrieval);
      if (guaranteedResult?.code) {
        selectedCode = guaranteedResult.code;
        selectedFeatureName = guaranteedResult.featureName || selectedFeatureName;
        selectedFeatureLabel = guaranteedResult.featureLabel || selectedFeatureLabel;
        selectedReasoning = guaranteedResult.reasoning || selectedReasoning;
        generationModeLabel = guaranteedResult.generationMode || "guaranteed_fallback";
        completionLevel = guaranteedResult.completionLevel || "full";
        warnings = uniqueStrings([...warnings, ...(guaranteedResult.warnings || [])]);
        omissions = uniqueStrings([...omissions, ...(guaranteedResult.omissions || [])]);
        fallbackUsed = "guaranteed_fallback";
        repairSummary = {
          repaired: false,
          explanation: guaranteedResult.warnings || [],
          localIssues: [],
          fatalIssues: [],
          strict: validateFeatureScriptStrict(selectedCode),
        };
      }
    }

    // Never hand back a part that is known not to build: in Onshape it is a red feature with
    // no geometry (a phone stand that called a function FeatureScript does not have was
    // returned as "partial"). Without it the user is told plainly to try again.
    if (selectedCode && shouldForceGuaranteedResult && fallbackUsed !== "guaranteed_fallback") {
      const failure = await knownBuildFailure(selectedCode);
      if (failure) {
        console.log(`[AI] Not returning the best attempt, it does not build: ${failure}`);
        warnings.push(`The best attempt did not build (${failure}), so it was not returned.`);
        selectedCode = "";
      }
    }

    const orchestration = {
      status: "completed",
      completionLevel,
      failedPass: null,
      keySlotsUsed: buildKeySlotUsage(),
      passes: {
        intent: {
          shape: dims.shape,
          confidence: dims.confidence,
          dimensions: summarizeDimsForPrompt(dims),
        },
        retrieval: {
          summaries: retrieval.summaries,
          docRows: retrieval.docRows.map(row => row.title),
        },
        generation: {
          selectedCandidateId: bestCandidate?.candidateId || "none",
          gtfIteration: bestCandidate?.iteration ?? null,
gtfClean: Boolean(bestCandidate?.ok),
candidateScores: bestCandidate ? [{
  candidateId: bestCandidate.candidateId, 
            score: bestCandidate.score,
            ok: bestCandidate.ok,
            issueCount: bestCandidate.localIssues?.length || 0,
            fatalCount: bestCandidate.fatalIssues?.length || 0,
            issues: (bestCandidate.localIssues || []).map(issue => issue.message).slice(0, 4),
             fatal: (bestCandidate.fatalIssues || []).map(issue => issue.message).slice(0, 4),
            strictOk: Boolean(bestCandidate.strict?.ok),
            sanitizerChanges: (bestCandidate.strict?.sanitizerChanges || []).map(change => change.rule).slice(0, 6),
            error: bestCandidate.error || null,
          }] : [],
        },
        repair: {
          repaired: repairSummary.repaired,
          explanation: repairSummary.explanation || [],
        },
        fallback: {
          used: fallbackUsed,
        },
      },
      provenance: {
        dbRows: normalizeRetrievedRows(retrieval.dbRows, "db"),
        datasetRows: normalizeRetrievedRows(retrieval.datasetRows, "dataset"),
        sourceRows: normalizeRetrievedRows(retrieval.sourceRows, "source"),
        docRows: retrieval.docRows,
      },
      warnings,
      omissions,
      validation: {
        strictGate: Boolean(repairSummary.strict?.ok && selectedCode),
        localIssueCount: repairSummary.localIssues.length,
        blockingIssueCount: repairSummary.strict?.blockingIssueCount ?? countBlockingValidationIssues(repairSummary.localIssues),
        fatalIssueCount: repairSummary.fatalIssues.length,
        repaired: repairSummary.repaired,
        sanitizerChanges: (repairSummary.strict?.sanitizerChanges || []).map(change => change.rule),
        weakDataQuarantined: Boolean(learningContext.dataTrust?.weakRowsQuarantined || retrieval.dataTrust?.weakRowsQuarantined),
      },
    };

    const thinking = buildThinkingTrace(prompt, dims, {
      generationMode: generationModeLabel,
      learningExamples: learningContext.examples.length,
      customReasoning: selectedReasoning,
      orchestration,
    });

    // Final defensive guard: buildGuaranteedFeatureScript above should never leave
    // selectedCode empty, but if some edge case did slip through, never send the
    // caller an empty response — fall back to the static base template.
    if (!selectedCode && !GUARANTEED_BOX_FALLBACK) {
      // Nothing that builds: no stand-in template (the server tells the user to retry).
      const message = "The AI could not make a part that builds this time (the free AI service may be busy). Please try again in a minute, or describe the part a little differently.";
      return { code: "", featureName: dims.featureName, featureLabel: dims.featureLabel, thinking, dims, generationMode: "no_buildable_result", completionLevel: "failed", warnings: [message, ...warnings], omissions, orchestration };
    }
    if (!selectedCode) {
      warnings.push("Every generation and fallback path produced no code; returned the static base template.");
      return {
        code: STRICT_FEATURESCRIPT_TEMPLATE,
        featureName: "templateDrivenPart",
        featureLabel: "Template Driven Part",
        thinking,
        dims,
        generationMode: "static_template_fallback",
        completionLevel: "partial",
        warnings,
        omissions,
        orchestration,
      };
    }

    return {
      code: selectedCode,
      featureName: selectedFeatureName,
      featureLabel: selectedFeatureLabel,
      thinking,
      dims,
      generationMode: generationModeLabel,
      completionLevel,
      warnings,
      omissions,
      orchestration,
    };
  } catch (err) {
    console.error("[AI] Chatbot generation failed.", err?.message || String(err));
    const retrieval = buildChatbotRetrievalBundle(prompt, dims, learningContext);
    if (dims.shape === "GEAR_SPUR" && !NOT_A_PLAIN_SPUR_GEAR.test(prompt) && canUseTemplateFallback(dims)) {
      return buildGearTemplateResult(prompt, dims, learningContext, retrieval, [
        `Main chatbot generation failed: ${String(err?.message || "unknown").slice(0, 100)}`,
      ]);
    }

    // AI recovery is itself a Groq call and can throw (e.g. total quota exhaustion) —
    // never let that escape uncaught, or the endpoint returns a bare error with no code.
    let aiRecovery = null;
    let repaired = null;
    try {
      aiRecovery = await generateWithAiThinking(prompt, dims, learningContext, requestId);
      repaired = aiRecovery?.code ? await runRepairCycle(aiRecovery.code, learningContext, 1) : null;
    } catch (recoveryErr) {
      console.error("[AI] AI recovery path also failed.", recoveryErr?.message || String(recoveryErr));
    }
    let recoveryCode = repaired?.strict?.ok ? repaired.code : "";
    const recoveryFailure = await recoveryBuildFailure(recoveryCode);
    if (recoveryFailure) {
      console.warn(`[AI] Recovery candidate rejected because ${recoveryFailure}`);
      recoveryCode = "";
    }

    // Absolute guarantee: the caller must always get a FeatureScript file back, never
    // an empty/omitted result. If both the main path and AI recovery failed (e.g. every
    // Groq model is quota-exhausted), fall back to the network-free deterministic
    // builder, and if even THAT somehow throws, fall back to the static base template
    // (a plain string constant — it cannot throw).
    if (!recoveryCode) {
      console.warn("[AI] AI recovery produced no compile-safe code; using the guaranteed deterministic fallback.");
      try {
        const guaranteed = curatedFallback(prompt, dims) || (await datasetLibraryFallback(prompt)) || buildGuaranteedFeatureScript(prompt, dims, learningContext, retrieval);
        return {
          ...guaranteed,
          warnings: [
            `Main chatbot generation failed: ${String(err?.message || "unknown").slice(0, 100)}`,
            "AI recovery also failed or produced no compile-safe code.",
            ...(guaranteed.warnings || []),
          ],
        };
      } catch (guaranteedErr) {
        console.error("[AI] Guaranteed deterministic fallback itself failed; returning the static strict template.", guaranteedErr?.message || String(guaranteedErr));
        return {
          code: STRICT_FEATURESCRIPT_TEMPLATE,
          featureName: "templateDrivenPart",
          featureLabel: "Template Driven Part",
          thinking: "Every generation, recovery, and deterministic-fallback path failed; returned the static base template so a response is never empty.",
          dims,
          generationMode: "static_template_fallback",
          completionLevel: "partial",
          warnings: [
            `Main chatbot generation failed: ${String(err?.message || "unknown").slice(0, 100)}`,
            "Every generation and fallback path failed; returned the static base template.",
          ],
          omissions: ["No shape-specific geometry could be generated; this is the generic parametric block template."],
          orchestration: {
            status: "completed",
            completionLevel: "partial",
            failedPass: "generation",
            passes: {},
            warnings: [],
            omissions: [],
          },
        };
      }
    }

    const warnings = [`Main chatbot generation failed: ${String(err?.message || "unknown").slice(0, 100)}`];
    if (repaired?.repaired) warnings.push("Recovery code was automatically repaired.");
    if (repaired && !repaired.strict?.ok) warnings.push("Recovery code was withheld because local FeatureScript validation still found blocking issues.");
    if (!recoveryCode) warnings.push("All AI recovery paths failed.");
    const omissions = recoveryCode
      ? ["Returned the best available recovery candidate after a generation failure."]
      : ["No FeatureScript could be produced by the main or recovery paths."];
    const orchestration = {
      status: "completed",
      completionLevel: recoveryCode ? "simplified" : "partial",
      failedPass: "generation",
      keySlotsUsed: buildKeySlotUsage(),
      passes: {
        intent: {
          shape: dims.shape,
          confidence: dims.confidence,
          dimensions: summarizeDimsForPrompt(dims),
        },
        retrieval: {
          summaries: retrieval.summaries,
          docRows: retrieval.docRows.map(row => row.title),
        },
        generation: {
          selectedCandidateId: "recovery",
          candidateScores: [],
        },
        repair: {
          repaired: Boolean(repaired?.repaired),
          explanation: repaired?.explanations || [],
        },
        fallback: {
          used: recoveryCode ? "ai_recovery" : "none",
        },
      },
      provenance: {
        dbRows: normalizeRetrievedRows(retrieval.dbRows, "db"),
        datasetRows: normalizeRetrievedRows(retrieval.datasetRows, "dataset"),
        sourceRows: normalizeRetrievedRows(retrieval.sourceRows, "source"),
        docRows: retrieval.docRows,
      },
      warnings,
      omissions,
      validation: {
        localIssueCount: repaired?.localIssues?.length || 0,
        fatalIssueCount: repaired?.fatalIssues?.length || 0,
        repaired: Boolean(repaired?.repaired),
      },
    };

    return {
      code: recoveryCode,
      featureName: aiRecovery?.featureName || dims.featureName,
      featureLabel: aiRecovery?.featureLabel || dims.featureLabel,
      thinking: buildThinkingTrace(prompt, dims, {
        generationMode: recoveryCode ? "multi_key_simplified" : "recovery_failed",
        customReasoning: aiRecovery?.reasoning || `Main chatbot generation failed: ${String(err?.message || "unknown").slice(0, 100)}`,
        orchestration,
      }),
      dims,
      generationMode: recoveryCode ? "multi_key_simplified" : "recovery_failed",
      completionLevel: recoveryCode ? "simplified" : "partial",
      warnings,
      omissions,
      orchestration,
    };
  }
}

// ─── Public: Debug ────────────────────────────────────────────────────────────
// The debug function must know correct FeatureScript syntax precisely.
// Common wrong fixes the AI tries that we must prevent:
//   - "definition.radius is Length" → WRONG, Length is not a type
//   - Adding startAngle/endAngle to cylinder creation calls → those params don't exist
//   - Changing hardcoded * inch values to definition.param * inch → wrong if param isn't isLength

const DEBUG_SYSTEM = `DEBUG SYSTEM: You are a FeatureScript repair assistant.
${FS_COMPILER_AGENT_CONTRACT}

Input: { code, issues }.
For each issue:
- typed_lambda_or_typed_param: remove all "is <type>" annotations from function parameter lists and typed lambdas.
- array_length_indexing: replace dynamic length-based indexing with safe fixed-index logic or rewrite to use slice/pop semantics; prefer explicit indices when array length is known. If array length is unknown, add a defensive guard and a comment explaining the assumption.
- opCylinder_positional_args: replace unsupported opCylinder usage with fCylinder(...) or sketch + extrude.
- qSketchRegion_variable: replace with qSketchRegion("<sketchId>") where <sketchId> matches the created sketch id; if sketch id cannot be inferred, add a TODO comment and return diagnostics.
- missing_skSolve: insert skSolve(sketchVar) immediately after the sketch creation block.
- missing_precondition: add or restore the precondition block with isLength/isInteger/boolean declarations for all definition.* parameters used in the body.
- placeholder_or_truncated_code: rebuild the missing section and return a complete FeatureScript file from FeatureScript 2931; through the final });
Always:
- Preserve precondition parameter exposure; do not remove isLength/isInteger/boolean declarations.
- Add a short comment above each automated fix explaining the change and why it was safe.
- Return JSON: { fixed: "<full_fixed_code>", explanation: ["<step1>", "<step2>", ...], warnings: ["..."] }.
If you cannot deterministically fix an issue, return { fixed: null, explanation: [], warnings: ["cannot fix: reason"] }.

FEATURESCRIPT API FACTS (use these exactly, do not invent):

PRECONDITION EXACT SYNTAX:
  Length:   isLength(definition.width, { (inch) : [0.1, 1.0, 10.0] } as LengthBoundSpec);
  Integer:  isInteger(definition.count, { (unitless) : [1, 10, 200] } as IntegerBoundSpec);
  Degrees:  isInteger(definition.angleDeg, { (unitless) : [10, 20, 30] } as IntegerBoundSpec); then use definition.angleDeg * PI / 180 in the body
  Boolean:  definition.addBore is boolean;
  Query:    definition.location is Query;
  NEVER:    isInteger(definition.x);
  NEVER:    definition.x is number;
  NEVER:    definition.x >= N;

Cylinders — use one of these valid patterns:
  fCylinder(context, id + "cyl1", {
      "bottomCenter" : skPlane.origin,
      "topCenter"    : skPlane.origin + skPlane.normal * definition.height,
      "radius"       : definition.radius
  });
  Or use sketch + extrude:
  var cylSk = newSketchOnPlane(context, id + "cylSk", { "sketchPlane" : skPlane });
  skCircle(cylSk, "cyl", { "center" : vector(0, 0) * inch, "radius" : definition.radius });
  skSolve(cylSk);
  opExtrude(context, id + "cyl1", {
      "entities"  : qSketchRegion(id + "cylSk"),
      "direction" : skPlane.normal,
      "endBound"  : BoundingType.BLIND,
      "endDepth"  : definition.height
  });

isLength in precondition:
  annotation { "Name" : "My Param" }
  isLength(definition.myParam, { (inch) : [0.1, 1.0, 10.0] } as LengthBoundSpec);
  "definition.myParam is Length" is WRONG — Length is not a type specifier.

newSketchOnPlane (for user-selected planes, not newSketch):
  var sk = newSketchOnPlane(context, id + "sketch1", { "sketchPlane" : skPlane });

Plane from user selection:
  var skPlane = isQueryEmpty(context, definition.location)
      ? plane(WORLD_ORIGIN, Z_DIRECTION)
      : evPlane(context, { "face" : definition.location });

When definition.param is declared with isLength() in precondition, it already has Length type.
  DO NOT multiply by * inch in the body. Use definition.param directly as a Length value.
  WRONG: "endDepth" : definition.depth * inch
  RIGHT: "endDepth" : definition.depth

opExtrude direction: use skPlane.normal (a Vector) or a constant like Z_DIRECTION, X_DIRECTION, Y_DIRECTION.
  Never use evPlane(...).normal inline — assign evPlane to a variable first.

opRevolve: { "entities": Query, "axis": Line, "angleForward": Angle (use 2 * PI * radian for full) }
  The axis must be a Line value, not qSketchEntity(...) or qCreatedBy(...).

qSketchRegion:
  qSketchRegion(id + "sketch1")
  qSketchRegion(id + "sketch1", true)
  NEVER: qSketchRegion(sketch1)
  NEVER: qSketchRegion(sk)

opBoolean: { "tools": Query, "targets": Query, "operationType": BooleanOperationType.UNION|SUBTRACTION }

skRegularPolygon: { "center": Vector, "firstVertex": Vector, "sides": integer }
  (not skPolygon — that function does not exist)

skFitSpline: valid sketch spline API
  skFitSpline(sketch, "spline1", { "points": [...] })
  "skSpline" is not a valid sketch API name.
  For organic profiles such as carrots, use at least 4 control points on the spline side.

UNUSED VARIABLES:
  If the compiler says "Variable X set but not used", delete that variable and any dead calculations feeding it.

LAMBDA PARAMETER RULES (causes "Error in initializer function arguments"):
  Lambda parameters inside a feature body MUST be untyped — no "is type" annotations.
  WRONG: const f = function(t is number, rb is number) { ... }
  WRONG: const f = function(p, a is number) { ... }   ← even one typed param breaks it
  RIGHT: const f = function(t, rb) { ... }
  RIGHT: const f = function(p, a) { ... }
  The "is type" syntax is only valid in top-level named functions, not lambdas.

FOR LOOP VARIABLES:
  Inside a for/while/if block body, use var, not const.
  WRONG: for (var k = 0; ...) { const x = ...; }
  RIGHT: for (var k = 0; ...) { var x = ...; }
  FeatureScript const is only valid at the top level of the feature body.

INCREMENT/DECREMENT:
  FeatureScript has NO ++ or -- operators. They cause "no viable alternative" parse errors.
  WRONG: k++   WRONG: i--
  RIGHT: k += 1   RIGHT: i -= 1

ARRAY LENGTH:
  FeatureScript arrays have NO .length property.
  WRONG: arr[arr.length - 1]
  RIGHT: use a hardcoded index like arr[5] when the size is known, or track it with a counter.

FUNCTION SCOPE RULE (causes "missing TOP_SEMI" and "no viable alternative" parse errors):
  Named typed top-level functions are ONLY legal at MODULE TOP LEVEL.
  Inside a feature body (the lambda passed to defineFeature) they are ILLEGAL.
  WRONG — causes parse errors:
    function invPoint(t is number, rb is number) returns vector { ... }
  RIGHT — const lambda is legal inside a feature body (with UNTYPED params):
    const invPoint = function(t, rb) { ... };
  If the broken code has named functions inside the feature body, move them to module
  top level (before the annotation block) OR convert them to const lambda form with untyped params.

FIX RULES:
1. "definition.param is Length" → change to "isLength(definition.param, { (inch) : [0.1, 1.0, 10.0] } as LengthBoundSpec);" in precondition
2. opCylinder → replace with fCylinder or with skCircle + skSolve + opExtrude
3. definition.param * inch in body when param is isLength → remove the * inch
4. Raw number without units in geometry (e.g. "endDepth" : 2) → add * inch or use a definition param
5. newSketch used with evPlane result → change to newSketchOnPlane
6. skPolygon → skRegularPolygon
7. skSpline → skFitSpline
8. Multiple export const → keep only the last block
9. return statement with a value in feature body → delete it (features return undefined)
10. Named typed function inside feature body (function foo(...) returns T { }) →
    convert to const lambda: const foo = function(...) { }; at the top of the body,
    OR move to module top level before the annotation block
11. skSolve missing after sketch entities → add skSolve(sketch1); before opExtrude/opRevolve
12. qSketchRegion(sketchVariable) → replace with qSketchRegion(id + "sketch1", optionalTrueForInnerLoops)
13. qSketchEntity(...) or qCreatedBy(...) used as an opRevolve axis → replace with a Line value
14. variable set but not used → remove the variable and any dead helper math
15. gear generated with only concentric circles and no tooth flanks/arcs → replace with a closed tooth-profile strategy using splines/arcs or a robust spur gear example
16. two gears boolean-unioned into one body by default → keep them as separate bodies unless the prompt explicitly asks for a merged solid
17. k++ or i++ or k-- inside FeatureScript → replace with k += 1 or k -= 1; FS has no ++ or -- operators
18. typed lambda parameters like function(t is number, rb is number) → remove type annotations: function(t, rb); FS lambdas inside feature bodies require untyped params
19. const inside a for/while loop body → change to var; const is only valid at the direct top-level of the feature body, not inside nested blocks
20. arr[arr.length - 1] → FS arrays have no .length; use a hardcoded index (e.g. arr[5]) or track the count with a separate variable`;

function validateFeatureScript(code) {
  const text = String(code || "");
  const lines = text.split(/\r?\n/);
  const issues = [];
  const featureSignatureRegex = /\bdefineFeature\s*\(\s*function\s*\(\s*context\s+is\s+Context\s*,\s*id\s+is\s+Id\s*,\s*definition\s+is\s+map\s*\)/;
  const integerBoundRegex = /\bisInteger\(\s*definition\.(\w+)\s*,\s*\{\s*\(unitless\)\s*:\s*\[([^\]]+)\]\s*\}\s+as\s+IntegerBoundSpec\s*\)\s*;/;
  const lengthBoundRegex = /\bisLength\(\s*definition\.(\w+)\s*,\s*\{\s*\(inch\)\s*:\s*\[([^\]]+)\]\s*\}\s+as\s+LengthBoundSpec\s*\)\s*;/;
  const addIssue = (line, message, snippet) => {
    issues.push({ line, message, text: String(snippet || "").trim() });
  };

  lines.forEach((line, index) => {
    const lineNo = index + 1;
    // A "Default" key is how Onshape sets a boolean, enum or string default; only numeric
    // parameters (isLength/isInteger/isReal/isAngle) take theirs from the bounds triple.
    const nextLine = lines.slice(index + 1).find(next => next.trim()) || "";
    if (/annotation\s*\{[^}]*"Default"\s*:/.test(line) && /\bis(Length|Integer|Real|Angle)\s*\(/.test(`${line}\n${nextLine}`)) {
      addIssue(lineNo, "Numeric parameter defaults must be expressed in the bounds triple, not an annotation Default key.", line);
    }
    if (/\bisLength\s*\(\s*definition\.\w+\s*,\s*(?:LENGTH_BOUNDS|NONNEGATIVE_ZERO_INCLUSIVE_LENGTH_BOUNDS)\s*\)\s*;/.test(line)) {
      addIssue(lineNo, "Use explicit LengthBoundSpec bounds instead of LENGTH_BOUNDS constants.", line);
    }
    if (/\bisLength\s*\(\s*definition\.\w+\s*,\s*\{[^}]+\}\s*\)\s*;/.test(line)) {
      addIssue(lineNo, "Custom isLength bounds should be typed as LengthBoundSpec.", line);
    }
    const lengthBoundsMatch = line.match(lengthBoundRegex);
    if (lengthBoundsMatch) {
      const rawBounds = lengthBoundsMatch[2].split(",").map(value => Number(value.trim()));
      if (rawBounds.length !== 3 || rawBounds.some(value => !Number.isFinite(value))) {
        addIssue(lineNo, `definition.${lengthBoundsMatch[1]}: Length bounds must be a numeric [min, default, max] triple.`, line);
      } else if (!(rawBounds[0] <= rawBounds[1] && rawBounds[1] <= rawBounds[2])) {
        addIssue(lineNo, `definition.${lengthBoundsMatch[1]}: Length bounds must satisfy min <= default <= max.`, line);
      }
    }
    if (/\bisInteger\s*\(\s*definition\.\w+\s*\)\s*;/.test(line)) {
      addIssue(lineNo, "isInteger() is missing the required FS 2931 bounds map.", line);
    }
    if (/\bisInteger\s*\(\s*definition\.\w+\s*,\s*\{\s*\(unitless\)\s*:\s*\[[^\]]+\]\s*\}\s*\)\s*;/.test(line)) {
      addIssue(lineNo, "Custom isInteger bounds should be typed as IntegerBoundSpec.", line);
    }
    const integerBoundsMatch = line.match(integerBoundRegex);
    if (integerBoundsMatch) {
      const rawBounds = integerBoundsMatch[2].split(",").map(value => Number(value.trim()));
      if (rawBounds.length !== 3 || rawBounds.some(value => !Number.isFinite(value))) {
        addIssue(lineNo, `definition.${integerBoundsMatch[1]}: Integer bounds must be a numeric [min, default, max] triple.`, line);
      } else if (!(rawBounds[0] <= rawBounds[1] && rawBounds[1] <= rawBounds[2])) {
        addIssue(lineNo, `definition.${integerBoundsMatch[1]}: Integer bounds must satisfy min <= default <= max.`, line);
      }
    }
    if (/"startAngle"\s*:|"endAngle"\s*:/.test(line)) {
      addIssue(lineNo, "opCylinder startAngle/endAngle keys do not exist — remove them.", line);
    }
    if (/\bopLoft\s*\(/.test(text) && /"(edges|sections|vertices)"\s*:/.test(line)) {
      addIssue(lineNo, "Use opLoft profileSubqueries; old edges/sections/vertices keys are invalid here.", line);
    }
    if (/^\s*definition\.\w+\s+is\s+number\s*;/.test(line)) {
      addIssue(lineNo, "Use isInteger(..., {(unitless) : [...]}) instead of definition.x is number.", line);
    }
    if (/^\s*definition\.\w+\s*(>=|<=)\s*\d/.test(line)) {
      addIssue(lineNo, "Do not use bare >= or <= lines in preconditions; use an isInteger bounds map.", line);
    }
    if (/\bfunction\s*\([^)]*\bis\s+vector\b/i.test(line)) {
      addIssue(lineNo, "Lowercase vector is not a valid lambda type declaration.", line);
    }
    if (/\bfunction\s*\([^)]*\)\s+returns\s+(vector|array|map)\b/i.test(line)) {
      addIssue(lineNo, "Avoid lambda return-type annotations here; use an untyped const lambda.", line);
    }
    // FS has no ++ or -- operators — causes "no viable alternative" parse error
    if (/\+\+|--/.test(mapCodeOutsideCommentsAndStrings(line, part => part, true))) {
      addIssue(lineNo, "FeatureScript has no ++ or -- operators. Use += 1 or -= 1.", line);
    }
    // Lambda parameters inside feature body CANNOT be typed — strips silently in sanitize
    // but flag here so the debug pass can also catch them before sanitize runs.
    if (/\bfunction\s*\([^)]*\s+is\s+(number|map|array|boolean|string)\b/.test(line) &&
        !/^\s*\/\//.test(line) &&
        !featureSignatureRegex.test(line)) {
      addIssue(lineNo, "Lambda parameters cannot have type annotations (e.g. 'x is number'). Use untyped params: function(x, y).", line);
    }
    // .length on FeatureScript arrays is invalid — FS has no .length property
    // (definition.length is a dialog parameter that happens to be called length).
    if (/(?<!\bdefinition)\.\s*length\b/.test(line)) {
      addIssue(lineNo, "FeatureScript arrays have no .length property. Use a hardcoded index or size() if available.", line);
    }
    if (/\bqSketchRegion\s*\(\s*(sk|sketch\w*)\s*[),]/.test(line)) {
      addIssue(lineNo, "qSketchRegion expects the sketch id expression like id + \"sketch1\", not the sketch variable.", line);
    }
    if (/"axis"\s*:\s*(qCreatedBy|qSketchEntity|qSketchRegion)\s*\(/.test(line)) {
      addIssue(lineNo, "Queries are not valid opRevolve axes; construct a Line value such as line(skPlane.origin, cross(skPlane.normal, skPlane.x)).", line);
    }
    if (/\bas\s+(LengthBoundSpec|IntegerBoundSpec|AngleBoundSpec|RealBoundSpec)\b/.test(line)
        && !/\b(isLength|isInteger|isAngle|isReal)\s*\(/.test(line)) {
      addIssue(lineNo, "BoundSpec casts belong only on isLength/isInteger precondition bounds; remove this 'as ...BoundSpec' cast.", line);
    }
    if (/"(radius|endDepth|depth|thickness|width|height|distance|offset|wallThickness)"\s*:\s*[^,\n]*\/\s*(inch|millimeter|centimeter|meter)\b/.test(line)
        && !/\bvector\s*\(/.test(line)) {
      addIssue(lineNo, "Dividing by inch strips units, but this map key expects a Length value — pass the definition parameter directly.", line);
    }
    if (/"(center|start|end|firstCorner|secondCorner)"\s*:\s*vector\s*\(\s*[-\d.,\s]+\)\s*[,}]/.test(line)) {
      addIssue(lineNo, "Numeric sketch point vectors need units: write vector(x, y) * inch.", line);
    }
    if (/\bopCylinder\s*\(/.test(line)) {
      addIssue(lineNo, "Unsupported opCylinder call — replace with fCylinder(...) or sketch + opExtrude.", line);
    }
    if (/\b(opCut|opBore|opPlateHoles)\s*\(/.test(line)) {
      addIssue(lineNo, "Unsupported helper operation detected. Use standard FeatureScript sketch, extrude, boolean, or query APIs instead.", line);
    }
    if (/\bop(PatternCircular|PatternLinear|CircularPattern|LinearPattern|Mirror)\s*\(/.test(line)) {
      addIssue(lineNo, "This pattern function does not exist in FeatureScript. Use opPattern with parallel transforms (rotationAround for circular, transform(vector) for linear) and instanceNames arrays.", line);
    }
    if (/\b(qEdges|qEdgeAll|qBodyFaces|qAllEdges)\s*\(/.test(line)) {
      addIssue(lineNo, "Unsupported edge/body helper detected. Use qOwnedByBody(...) and qEdgeTopologyFilter(...) patterns instead.", line);
    }
    // Hallucinated enums: Onshape fails with "Variable ExtrudeOperationType not found".
    if (/\b(?:Extrude|Revolve|Loft|Sweep|Shell|Fillet|Chamfer)OperationType\s*\./.test(line)) {
      addIssue(lineNo, "This enum does not exist in FeatureScript. opExtrude/opRevolve/opLoft/opSweep only create bodies: cut or join with opBoolean (BooleanOperationType.SUBTRACTION / UNION).", line);
    }
    if (/\bnewSketch\s*\([^)]*evPlane\s*\(\s*context\s*,\s*definition\.\w+/.test(line)) {
      addIssue(lineNo, "newSketch with raw definition face/plane selection is fragile here. Prefer newSketchOnPlane with a resolved skPlane variable.", line);
    }
    if (/evPlane\s*\(\s*context\s*,\s*definition\.\w+\s*\)/.test(line)) {
      addIssue(lineNo, "evPlane must receive a map such as { \"face\" : definition.location }.", line);
    }
    if (/\bopExtrude\s*\(/.test(line) && /"(profile|sketch|distance)"\s*:/.test(text)) {
      addIssue(lineNo, "opExtrude should use entities/direction/endBound/endDepth, not sketch/profile/distance shortcut keys.", line);
    }
    if (/\bvector\s*\(\s*definition\.\w+\s*(?:,|\))/.test(line) && !/\/\s*inch/.test(line) && /\*\s*inch/.test(line)) {
      addIssue(lineNo, "Length values used inside vector(...) must be converted to unitless numbers with / inch before multiplying the vector by * inch.", line);
    }
    if (/^\s*(?:const|var)\s+\w+\s*=\s*op(Extrude|Revolve|Boolean|Shell|Fillet|Chamfer|Pattern|Loft|Sweep)\s*\(/.test(line)) {
      addIssue(lineNo, "Do not store op* calls in variables; query the created body with qCreatedBy(id + \"featureId\", EntityType.BODY) instead.", line);
    }
  });

  const geometryImportMatches = text.match(/^\s*import\s*\(\s*path\s*:\s*"onshape\/std\/geometry\.fs"\s*,\s*version\s*:\s*"2931\.0"\s*\)\s*;/gm) || [];
  if (geometryImportMatches.length > 1) {
    addIssue(0, "Duplicate geometry.fs imports detected. Keep exactly one top-level import.", "(global)");
  }

  const strippedForBalance = text.replace(/"(?:[^"\\]|\\.)*"/g, '""').replace(/\/\/[^\n]*/g, "");
  if (!hasBalancedTokens(strippedForBalance)) {
    addIssue(0, "Unbalanced braces, parentheses, or brackets detected — the file will not parse in Onshape.", "(global)");
  }

  const holeExtrudeIds = [...text.matchAll(/opExtrude\s*\(\s*context\s*,\s*id\s*\+\s*"([^"]*(?:hole|bore|slot|pocket|cutout)[^"]*)"/gi)].map(match => match[1]);
  if (holeExtrudeIds.length && !/BooleanOperationType\.SUBTRACTION/.test(text)) {
    addIssue(0, `Extrude id(s) ${holeExtrudeIds.join(", ")} look like holes/cuts, but there is no opBoolean SUBTRACTION. Extruding a hole profile creates a new solid — subtract it from the body with opBoolean, or put the hole circle in the same sketch as the outer profile.`, "(global)");
  }

  if (/\bopPattern\s*\(/.test(text)) {
    if (!/"transforms"\s*:/.test(text)) {
      addIssue(0, "opPattern requires a \"transforms\" array (use rotationAround(axisLine, angle) for circular patterns or transform(directionVector) for linear patterns).", "(global)");
    }
    if (!/"instanceNames"\s*:/.test(text)) {
      addIssue(0, "opPattern requires an \"instanceNames\" array of distinct strings the same length as transforms (build with \"inst\" ~ i).", "(global)");
    }
  }

  // opBoolean UNION must not carry a "targets" key — verified against the real
  // Onshape compiler (BOOLEAN_BAD_INPUT): targets is only for SUBTRACTION/grouping.
  for (const booleanMatch of text.matchAll(/\bopBoolean\s*\(([\s\S]*?)\}\s*\)\s*;/g)) {
    const block = booleanMatch[1];
    if (/BooleanOperationType\.UNION/.test(block) && /"targets"\s*:/.test(block)) {
      addIssue(lineNumberAt(text, booleanMatch.index), "opBoolean UNION must not have a \"targets\" key — put ALL bodies to merge in \"tools\" via qUnion([...]). targets is only valid for SUBTRACTION.", "(opBoolean UNION)");
    }
  }

  // Id consistency: a query that references an id nothing created resolves to nothing
  // at regeneration time — the real compiler fails with CANNOT_RESOLVE_ENTITIES.
  const createdSketchIds = new Set([...text.matchAll(/newSketch(?:OnPlane)?\s*\(\s*context\s*,\s*id\s*\+\s*"([^"]+)"/g)].map(match => match[1]));
  // op* operations, f* primitives (fCuboid, fCylinder, fCone, fSphere, ...), std features
  // (extrude, fillet, ...) and helper functions all create geometry under (context, id + "x").
  const createdOpIds = new Set([...text.matchAll(/\b(?!newSketch)\w+\s*\(\s*context\s*,\s*id\s*\+\s*"([^"]+)"/g)].map(match => match[1]));
  for (const match of text.matchAll(/qSketchRegion\s*\(\s*id\s*\+\s*"([^"]+)"/g)) {
    if (!createdSketchIds.has(match[1])) {
      addIssue(lineNumberAt(text, match.index), `qSketchRegion references sketch id "${match[1]}" but no sketch was created with that exact id. Created sketch ids: ${[...createdSketchIds].join(", ") || "(none)"}. The id strings must match exactly.`, match[0]);
    }
  }
  for (const match of text.matchAll(/qCreatedBy\s*\(\s*id\s*\+\s*"([^"]+)"/g)) {
    if (!createdOpIds.has(match[1]) && !createdSketchIds.has(match[1])) {
      addIssue(lineNumberAt(text, match.index), `qCreatedBy references id "${match[1]}" but no operation or sketch created that exact id. Created ids: ${[...createdOpIds, ...createdSketchIds].join(", ") || "(none)"}.`, match[0]);
    }
  }

  if (/\bopFillet\s*\([\s\S]*?"entities"\s*:\s*qSketchRegion\s*\(/.test(text)) {
    addIssue(0, "Fillet targets should come from body edge queries, not sketch region queries.", "(global)");
  }

  // Check that defineFeature has 'definition is map'
  if (/\bdefineFeature\s*\(\s*function\s*\(/.test(text) && !/\bdefinition\s+is\s+map\b/.test(text)) {
    addIssue(0, "defineFeature third parameter must be typed as 'definition is map' — the 'is map' annotation is missing or was stripped.", "(global)");
  }
  if (/\bdefineFeature\s*\(/.test(text) && !hasClosedDefineFeature(text)) {
    addIssue(0, "FeatureScript file appears truncated or missing a closed defineFeature(...); block with semicolon.", "(global)");
  }
  if (!/^FeatureScript\s+2931\s*;/m.test(text)) {
    addIssue(0, "FeatureScript file must start with 'FeatureScript 2931;'.", "(global)");
  }
  if (geometryImportMatches.length === 0) {
    addIssue(0, "Missing required geometry.fs import for FeatureScript 2931.", "(global)");
  }
  const exportCount = (text.match(/\bexport\s+const\b/g) || []).length;
  if (exportCount !== 1) {
    addIssue(0, "FeatureScript file must contain exactly one exported feature.", "(global)");
  }

  const isLengthParams = new Set();
  lines.forEach(line => {
    const match = line.match(/\bisLength\(\s*definition\.(\w+)/);
    if (match) isLengthParams.add(match[1]);
  });
  lines.forEach((line, index) => {
    for (const param of isLengthParams) {
      if (new RegExp(`\\bdefinition\\.${param}\\s*\\*\\s*inch\\b`).test(line)) {
        addIssue(index + 1, `definition.${param} already has Length type; remove * inch.`, line);
      }
    }
  });

  const hasSketch = /\bnewSketchOnPlane\s*\(|\bnewSketch\s*\(/.test(text);
  const hasSolve = /\bskSolve\s*\(/.test(text);
  if (hasSketch && !hasSolve) {
    addIssue(0, "Sketch created without any skSolve() call.", "(global)");
  }

  const usesRevolveRegion = /\bopRevolve\s*\([\s\S]*?\bqSketchRegion\s*\(\s*id\s*\+\s*"[^"]+"\s*\)/.test(text);
  const hasSplineProfile = /\bskFitSpline\s*\(/.test(text);
  const lineSegmentCount = (text.match(/\bskLineSegment\s*\(/g) || []).length;
  if (usesRevolveRegion && hasSplineProfile && lineSegmentCount < 3) {
    addIssue(0, "Revolve profile likely open. Add explicit closing lines from the spline endpoints back to the axis so qSketchRegion(id + \"profile\") is non-empty.", "(global)");
  }

  const looksLikeGear = /\bgear\b/i.test(text) || /\bnumTeeth\w*\b/.test(text) || /\bpressureAngle\w*\b/.test(text);
  const circleCount = (text.match(/\bskCircle\s*\(/g) || []).length;
  const arcCount = (text.match(/\bskArc\s*\(/g) || []).length;
  if (looksLikeGear && circleCount >= 3 && !hasSplineProfile && arcCount === 0) {
    addIssue(0, "Gear geometry is over-simplified: concentric circles alone are not a valid finished spur gear tooth profile. Use involute-style flank splines with tip/root arcs or a robust gear example.", "(global)");
  }
  if (looksLikeGear && /\bopBoolean\s*\([\s\S]*?BooleanOperationType\.UNION/.test(text) && /\bid\s+\+\s*"ext1"/.test(text) && /\bid\s+\+\s*"ext2"/.test(text)) {
    addIssue(0, "Two generated gears were unioned into one body. Gear pairs should stay as separate bodies unless the prompt explicitly asks for a merged solid.", "(global)");
  }
  if (looksLikeGear && /\bsk(LineSegment|Arc)\s*\(/.test(text) && /\b(isInteger|isLength)\(\s*definition\./.test(text)) {
    const parameterNames = [...isLengthParams];
    // Used anywhere after the dialog: the sketch may live in a helper function above the feature.
    const bodyStart = text.search(/\bprecondition\s*\{/);
    const bodyText = bodyStart < 0 ? text : text.slice(Math.max(bodyStart, findMatchingBrace(text, text.indexOf("{", bodyStart))));
    const hardcodedSketch = parameterNames.length > 0 && !parameterNames.some(name => new RegExp(`\\bdefinition\\.${name}\\b`).test(bodyText));
    if (hardcodedSketch) {
      addIssue(0, "Editable result preservation: gear geometry exposes parameters but the tooth sketch is still mostly hardcoded. Tie tooth/body geometry back to definition parameters.", "(global)");
    }
  }

  const declarationRegex = /^\s*(?:const|var)\s+([A-Za-z_]\w*)\s*=/;
  lines.forEach((line, index) => {
    const match = line.match(declarationRegex);
    if (!match) return;
    const name = match[1];
    const totalMentions = text.match(new RegExp(`\\b${name}\\b`, "g"))?.length || 0;
    if (totalMentions <= 1) {
      addIssue(index + 1, `Variable ${name} is declared but never used. Remove dead helper math.`, line);
    }
  });

  const blocks = getFeatureBlockRanges(text);
  if (blocks.featureStart !== -1) {
    if (!blocks.preconditionText || blocks.bodyOpen === -1 || blocks.bodyClose === -1) {
      addIssue(0, "FeatureScript defineFeature must have both precondition and feature body blocks.", "(global)");
    }
    if (blocks.preconditionText && blocks.bodyText) {
      const declaredParams = new Set([...blocks.preconditionText.matchAll(/definition\.(\w+)/g)].map(match => match[1]));
      const usedParams = new Set([...blocks.bodyText.matchAll(/definition\.(\w+)/g)].map(match => match[1]));
      for (const param of usedParams) {
        if (!declaredParams.has(param)) {
          addIssue(0, `definition.${param} is used in the feature body but never declared in the precondition — declare it with isLength/isInteger/boolean/Query.`, "(global)");
        }
      }
    }
    // Words inside labels and comments ("Radius for hub") are not code, and Onshape allows
    // `if (definition.flag) { ... }` in a precondition to show parameters conditionally.
    const preconditionCode = mapCodeOutsideCommentsAndStrings(blocks.preconditionText, part => part, true);
    const preconditionExecutable = preconditionCode.match(/\b(var|const|for|while|newSketch(?:OnPlane)?|sk[A-Z]\w*|op[A-Z]\w*|fCylinder|evPlane|qSketchRegion)\b/);
    if (preconditionExecutable) {
      const absoluteIndex = blocks.preconditionOpen + 1 + preconditionExecutable.index;
      addIssue(lineNumberAt(text, absoluteIndex), "Precondition block may contain parameter declarations only; move execution logic into the feature body.", preconditionExecutable[0]);
    }
    const nestedFunction = blocks.bodyText.match(/\bfunction\s+[a-zA-Z_]\w*\s*\(/);
    if (nestedFunction) {
      const before = text.slice(0, blocks.bodyOpen + 1 + nestedFunction.index);
      addIssue(before.split(/\r?\n/).length, "Named function detected inside feature body; use a const lambda instead.", nestedFunction[0]);
    }
    const bodyLines = blocks.bodyText.split(/\n/);
    let nestedDepth = 0;
    for (const rawLine of bodyLines) {
      const codeOnly = rawLine.replace(/\/\/.*$/, "");
      const nestedConst = (nestedDepth > 0 && /^\s*const\s+[A-Za-z_]\w*\s*=/.test(codeOnly)) || /\{\s*const\s+[A-Za-z_]\w*\s*=/.test(codeOnly);
      if (nestedConst) {
        const absoluteIndex = text.indexOf(rawLine, blocks.bodyOpen);
        addIssue(lineNumberAt(text, absoluteIndex), "const is only allowed at module top level or direct feature-body lambda assignments; use var inside nested blocks.", rawLine);
      }
      nestedDepth = Math.max(0, nestedDepth + (codeOnly.match(/\{/g) || []).length - (codeOnly.match(/\}/g) || []).length);
    }
  }

  // Runtime geometry failures ("Cannot resolve entities"): open sketch profiles and
  // queries naming ids nothing creates. Checked offline with default parameter values.
  try {
    for (const issue of checkFeatureScriptGeometry(text)) addIssue(issue.line, issue.message, issue.text);
  } catch {
    // a checker bug must never break validation
  }

  return issues;
}

/**
 * hasFatalFeatureScriptPatterns
 * - Returns an array of { code: string, message: string, snippet?: string }
 * - Use this to decide whether to trigger the repair loop.
 */
export function hasFatalFeatureScriptPatterns(code) {
  const issues = [];
  const withoutFeatureSignature = String(code || "").replace(
    /\bdefineFeature\s*\(\s*function\s*\(\s*context\s+is\s+Context\s*,\s*id\s+is\s+Id\s*,\s*definition\s+is\s+map\s*\)/g,
    "defineFeature(function(ALLOWED_FEATURE_SIGNATURE)"
  );

  // 1) Missing precondition with isLength/isInteger/boolean
  if (!/precondition[\s\S]*?(isLength|isInteger|boolean)/.test(code)) {
    issues.push({ code: 'missing_precondition', message: 'Missing precondition block exposing parameters with isLength/isInteger/boolean.' });
  }
  const blocks = getFeatureBlockRanges(code);
  if (blocks.featureStart !== -1) {
    if (!blocks.preconditionText || blocks.bodyOpen === -1 || blocks.bodyClose === -1) {
      issues.push({ code: 'invalid_feature_skeleton', message: 'defineFeature must include separate precondition and feature body blocks.' });
    }
    // Labels/comments are not code ("Radius for hub"); `if (definition.flag) { ... }` is valid there.
    if (/\b(var|const|for|while|newSketch(?:OnPlane)?|sk[A-Z]\w*|op[A-Z]\w*|fCylinder|evPlane|qSketchRegion)\b/.test(mapCodeOutsideCommentsAndStrings(blocks.preconditionText, part => part, true))) {
      issues.push({ code: 'execution_in_precondition', message: 'Execution logic was found inside the precondition block.' });
    }
    let nestedDepth = 0;
    for (const rawLine of blocks.bodyText.split(/\n/)) {
      const codeOnly = rawLine.replace(/\/\/.*$/, "");
      if ((nestedDepth > 0 && /^\s*const\s+[A-Za-z_]\w*\s*=/.test(codeOnly)) || /\{\s*const\s+[A-Za-z_]\w*\s*=/.test(codeOnly)) {
        issues.push({ code: 'nested_const', message: 'const declarations inside loops or conditionals are invalid in FeatureScript.' });
        break;
      }
      nestedDepth = Math.max(0, nestedDepth + (codeOnly.match(/\{/g) || []).length - (codeOnly.match(/\}/g) || []).length);
    }
  }
  // Only numeric parameters: a "Default" key is the right way to default a boolean or enum.
  if (/annotation\s*\{[^}]*"Default"\s*:[^}]*\}\s*\n?\s*is(Length|Integer|Real|Angle)\s*\(/.test(code)) {
    issues.push({ code: 'numeric_default_annotation', message: 'Numeric precondition defaults must be in bounds triples, not annotation Default keys.' });
  }
  if (/\bisLength\s*\(\s*definition\.\w+\s*,\s*(?:LENGTH_BOUNDS|NONNEGATIVE_ZERO_INCLUSIVE_LENGTH_BOUNDS)\s*\)\s*;/.test(code)) {
    issues.push({ code: 'legacy_length_bounds', message: 'Use explicit LengthBoundSpec bounds instead of LENGTH_BOUNDS constants.' });
  }
  if (/\bisLength\s*\(\s*definition\.\w+\s*,\s*\{[^}]+\}\s*\)\s*;/.test(code)) {
    issues.push({ code: 'missing_length_bound_spec', message: 'Custom isLength bounds must be typed as LengthBoundSpec.' });
  }

  // 2) Typed lambda or typed param annotations
  if (/\bfunction\s*\([^)]*\bis\s+/.test(withoutFeatureSignature)) {
    issues.push({ code: 'typed_lambda_or_typed_param', message: 'Typed parameter annotations detected (forbidden).' });
  }

  // 3) .length dynamic indexing
  if (/(?<!\bdefinition)\.\s*length\b/.test(code)) {
    issues.push({ code: 'array_length_indexing', message: 'Dynamic array length indexing detected (forbidden).' });
  }

  // 4) legacy cylinder creator usage that still needs normalization
  // (third argument not a map; [^\s({] so "\s*" can't backtrack onto the space before "{")
  if (/(?:opCylinder|fCylinder)\s*\(\s*[^,()]+,\s*[^,()]+,\s*[^\s({][^)]*\)/.test(code)) {
    issues.push({ code: 'opCylinder_positional_args', message: 'Cylinder primitive used with positional args; convert to a definition map.' });
  }

  if (/\bopCylinder\s*\(/.test(code)) {
    issues.push({ code: 'legacy_opCylinder_usage', message: 'Legacy opCylinder usage detected; replace it with fCylinder or a sketch/extrude workflow.' });
  }

  if (/\b(opCut|opBore|opPlateHoles)\s*\(/.test(code)) {
    issues.push({ code: 'unsupported_helper_operation', message: 'Unsupported helper operation detected; rewrite it using standard FeatureScript operations.' });
  }

  if (/\bop(PatternCircular|PatternLinear|CircularPattern|LinearPattern|Mirror)\s*\(/.test(code)) {
    issues.push({ code: 'nonexistent_pattern_function', message: 'opPatternCircular/opPatternLinear/opMirror do not exist. Use opPattern with rotationAround or transform(vector) transforms plus instanceNames.' });
  }

  if (/\b(qEdges|qEdgeAll|qBodyFaces|qAllEdges)\s*\(/.test(code)) {
    issues.push({ code: 'unsupported_query_helper', message: 'Unsupported body/edge helper query detected; use qOwnedByBody and qEdgeTopologyFilter patterns.' });
  }

  if (/evPlane\s*\(\s*context\s*,\s*definition\.\w+\s*\)/.test(code)) {
    issues.push({ code: 'invalid_evPlane_usage', message: 'evPlane called with a raw definition property instead of a face map.' });
  }

  if (/\bdefineFeature\s*\(/.test(code) && !hasClosedDefineFeature(code)) {
    issues.push({ code: 'truncated_file', message: 'FeatureScript appears truncated or is missing a closed defineFeature(...); block.' });
  }
  if (/\/\/\s*(rest of|remaining|continue|todo)|\/\*\s*(rest of|remaining|continue|todo)|\.\.\./i.test(code)) {
    issues.push({ code: 'placeholder_or_truncated_code', message: 'FeatureScript contains placeholder/truncation text instead of complete code.' });
  }

  // 5) qSketchRegion called with variable
  if (/qSketchRegion\s*\(\s*[a-zA-Z_$][a-zA-Z0-9_$]*\s*\)/.test(code)) {
    issues.push({ code: 'qSketchRegion_variable', message: 'qSketchRegion called with a variable; must use explicit sketch id string.' });
  }

  // 6) Missing skSolve before downstream ops
  if (/(opExtrude|opRevolve|opLoft|opSweep)/.test(code) && !/skSolve\s*\(/.test(code)) {
    issues.push({ code: 'missing_skSolve', message: 'Downstream op found without skSolve present.' });
  }

  if (/\bvector\s*\(\s*definition\.\w+\s*(?:,|\))/.test(code) && /\*\s*inch/.test(code) && !/\/\s*inch/.test(code)) {
    issues.push({ code: 'length_inside_vector', message: 'Length values were inserted into vector(...) without conversion to unitless numbers.' });
  }

  if (/\bopExtrude\s*\([\s\S]*?"(profile|sketch|distance)"\s*:/.test(code)) {
    issues.push({ code: 'invalid_opExtrude_map', message: 'opExtrude uses unsupported shortcut keys like profile/sketch/distance.' });
  }

  return issues;
}

export async function debugFeatureScript(code, errors, options = {}) {
  const sanitizedInput = sanitizeFeatureScript(code).code;
  const learningContext = normalizeLearningContext(options.learningContext);
  console.log(`[AI] Debugging (${sanitizedInput.length} chars)`);

  try {
    // The part-kit helpers are re-added by the sanitizer, so they need not be sent; the
    // database context is dropped for Groq when the request would exceed its TPM limit.
    const fullSystem = withLearningContext(DEBUG_SYSTEM, learningContext);
    const fullUser = `FEATURESCRIPT:\n${stripPartKit(sanitizedInput)}\n\nONSHAPE ERRORS:\n${errors || "(none provided)"}`;
    const fitted = fitGenerationMessages(fullSystem, fullUser);
    const raw = await chat(messagesForProviders(fullSystem, fullUser, fitted), selectCodeGenerationModel(), codeGenerationFallbackModels(selectCodeGenerationModel()), {
      stage: options.stage || "repair",
      affinity: options.affinity || `repair:${stableHash(sanitizedInput)}`,
      fullCode: true,
      maxCompletionTokens: GROQ_CODE_MAX_COMPLETION_TOKENS,
      jsonSchema: FEATURESCRIPT_REPAIR_JSON_SCHEMA,
      groqMessages: [{ role: "system", content: fitted.system }, { role: "user", content: fitted.user }],
      groqMaxCompletionTokens: groqCompletionBudget(fitted.after),
    });
    const parsed = tryParseJson(raw, null);
    const rawFeatureScript = /FeatureScript\s+\d+\s*;/.test(raw) ? raw : "";
    if (!parsed?.fixed && !rawFeatureScript) {
      throw new Error("Debug assistant returned neither JSON.fixed nor raw FeatureScript.");
    }
    const fixed = sanitizeFeatureScript(parsed?.fixed || rawFeatureScript || sanitizedInput).code;
    return { fixed, explanation: parsed?.explanation || "Fixed." };
  } catch (err) {
    console.warn(`[AI] Debug fallback used: ${err.message}`);
    return { fixed: sanitizedInput, explanation: `Debug assistant unavailable. Returned sanitized original code unchanged. Reason: ${err.message}`, assistantUnavailable: true };
  }
}

// ─── Public: Learning analysis ───────────────────────────────────────────────

const LEARNING_OUTCOME_SYSTEM = `You are the learning auditor for a CAD FeatureScript generator.
Return ONLY valid JSON with this schema:
{
  "summary": "one sentence about what happened",
  "whatWentWrong": "specific issue, or 'No issue reported'",
  "weightAdvice": "how the feedback should affect future retrieval weights",
  "nextPromptGuidance": "short guidance the generator should use next time",
  "memoryCandidate": {
    "title": "short unique CAD lesson title",
    "summary": "compact reusable lesson",
    "shapeType": "BOX | CYLINDER | PLATE | POLYGON | LINKAGE | PLATE_HOLES | L_BRACKET | T_BRACKET | FLANGE | HEX_NUT | WASHER | BUSHING | HITCH_PEG | GEAR_SPUR | CUSTOM",
    "tags": ["feedback"],
    "keywords": ["cad"],
    "parameterHints": [],
    "modelingNotes": [],
    "failureModes": [],
    "validationRules": [],
    "qualityScore": 0.55
  }
}

Judge the database snapshot, user feedback, compile/debug outcome, and prior memory matches.
Do not claim the base LLM weights changed. The app learns by saving memory rows and updating quality scores used for retrieval.
For bad outcomes, create a memoryCandidate that helps avoid the failure. For good outcomes, create a memoryCandidate that reinforces the successful modeling pattern.`;

function compactLearningSnapshot(snapshot = {}) {
  const diagnostics = snapshot.diagnostics || {};
  const tables = Array.isArray(diagnostics.tables)
    ? diagnostics.tables.map(table => ({
        table: table.table,
        available: table.available,
        count: table.count,
        error: table.error,
      }))
    : [];

  const generation = snapshot.generation
    ? {
        id: snapshot.generation.id,
        created_at: snapshot.generation.created_at,
        prompt: snapshot.generation.prompt,
        shape_type: snapshot.generation.shape_type,
        confidence: snapshot.generation.confidence,
        dims: snapshot.generation.dims,
        user_rating: snapshot.generation.user_rating,
        user_feedback: snapshot.generation.user_feedback,
        thinking: normalizeText(snapshot.generation.thinking || "").slice(0, 500),
      }
    : null;

  const memoryMatches = Array.isArray(snapshot.memoryMatches)
    ? snapshot.memoryMatches.slice(0, 5).map(match => ({
        score_rank: match.score_rank,
        score_snapshot: match.score_snapshot,
        memory: match.cad_memory
          ? {
              title: match.cad_memory.title,
              shape_type: match.cad_memory.shape_type,
              quality_score: match.cad_memory.quality_score,
              usage_count: match.cad_memory.usage_count,
              success_count: match.cad_memory.success_count,
              failure_count: match.cad_memory.failure_count,
            }
          : null,
      }))
    : [];

  return {
    generation,
    memoryMatches,
    feedbackEvents: Array.isArray(snapshot.feedbackEvents) ? snapshot.feedbackEvents.slice(0, 8) : [],
    tables,
  };
}

export async function analyzeLearningOutcome({ prompt, signal, rating, feedback, errorMessages, snapshot } = {}) {
  const userPayload = {
    prompt,
    signal,
    rating,
    feedback,
    errorMessages,
    databaseSnapshot: compactLearningSnapshot(snapshot),
  };

  try {
    const raw = await chat([
      { role: "system", content: LEARNING_OUTCOME_SYSTEM },
      { role: "user", content: JSON.stringify(userPayload).slice(0, 12000) },
    ]);
    return JSON.parse(stripJson(raw));
  } catch (err) {
    console.warn(`[AI] Learning analysis fallback used: ${err.message}`);
    return {
      summary: "The learning auditor was unavailable, so a fallback lesson was created locally.",
      whatWentWrong: errorMessages || feedback || "No issue reported",
      weightAdvice: Number(rating) >= 4 || signal === "good"
        ? "Positive feedback should slightly increase matching memory quality scores."
        : "Negative feedback should decrease matching memory quality scores and save the failure as a lesson.",
      nextPromptGuidance: "Prefer compile-safe parametric FeatureScript with editable dimensions, conservative operations, and a provider fallback when the primary LLM is unavailable.",
      memoryCandidate: {
        title: `Feedback lesson ${Date.now()}`,
        summary: normalizeText(feedback || errorMessages || prompt || "CAD generation feedback"),
        shapeType: snapshot?.generation?.shape_type || "CUSTOM",
        tags: ["feedback", signal || "learning"],
        keywords: extractPromptKeywords(prompt || "", 6),
        parameterHints: [],
        modelingNotes: ["Keep generated dimensions editable and validate FeatureScript syntax before returning code."],
        failureModes: [normalizeText(errorMessages || err.message || "Learning analysis provider unavailable").slice(0, 240)],
        validationRules: ["Use exactly one exported feature and compile-safe FeatureScript API calls."],
        qualityScore: Number(rating) >= 4 || signal === "good" ? 0.68 : 0.45,
      },
    };
  }
}

// ─── Public: Analyze images ───────────────────────────────────────────────────

export async function analyzeImage(imageBase64, mimeType, extraPrompt, options = {}) {
  return analyzeImages([{ imageBase64, mimeType, context: "Reference" }], extraPrompt, options);
}

export async function analyzeImages(images, extraPrompt, options = {}) {
  console.log(`[AI] Analyzing ${images.length} image(s)`);

  const content = [];
  images.forEach((img, i) => {
    content.push({ type: "image_url", image_url: { url: `data:${img.mimeType};base64,${img.imageBase64}` } });
    content.push({ type: "text", text: `Image ${i + 1}${img.context ? ` — ${img.context}` : ""}:` });
  });
  content.push({
    type: "text",
    text: `You are a mechanical CAD engineer. Analyze these images together.
${extraPrompt ? `User instructions: "${extraPrompt}"` : ""}
Describe: part name and function, shape type, all visible dimensions in inches, holes, fillets, chamfers, material if visible, and how the images relate (e.g. drawing + 3D view). Plain text, no bullet points.`
  });

  let descRaw = "";
  let visionUnavailable = false;
  try {
    descRaw = await callGroqVisionLLM([{ role: "user", content }], VISION_MODEL);
  } catch (err) {
    visionUnavailable = true;
    console.warn(`[AI] Vision analysis fallback used: ${err.message}`);
    if (!String(extraPrompt || "").trim()) {
      descRaw = "Vision analysis unavailable. Falling back to a conservative placeholder interpretation of the uploaded reference images.";
    } else {
      descRaw = `Vision analysis unavailable. Using the user's text prompt only. Reason: ${err.message}`;
    }
  }

  // Cap the description so the downstream generateFeatureScript calls stay within TPM limits.
  // Vision descriptions can be very long; 600 chars is plenty for dimension extraction.
  const descForGen = descRaw.length > 600 ? descRaw.slice(0, 600) + "…" : descRaw;
  // When vision failed, the description is only an error note: generate from the
  // user's own words, so the error text cannot steer example or size selection.
  const combinedPrompt = visionUnavailable
    ? (String(extraPrompt || "").trim() || "a simple placeholder part")
    : extraPrompt ? `${extraPrompt}. From images: ${descForGen}` : descForGen;

  const generated = await generateFeatureScript(combinedPrompt, options);
  return { description: descRaw, visionUnavailable, ...generated };
}

// For regression scripts: the full deterministic repair chain applied to every candidate.
export { sanitizeFeatureScriptOption2 };
