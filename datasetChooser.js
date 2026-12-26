/**
 * datasetChooser.js: lets the AI pick the part from the datasets instead of keyword rules.
 *
 * The keyword matchers (benchcadPart, plainCuratedExample, matchLibraryParts) are strict so they
 * never hand back the wrong object, which also means they miss most prompts ("a stand for my
 * phone", "NEMA 17 motor bracket"). Here every dataset contributes its closest candidates:
 *   E: hand-checked examples (data/fs_examples, verified in Onshape, parametric)
 *   S: standard parts (BenchCAD and ai-cad, converted from CadQuery, exact)
 *   D: DeepCAD / Text2CAD parts (30,000 real designs, scaled to the requested size)
 * and the model reads the short list and says which one is the object asked for, and how well
 * it fits: "exact" (that object, nothing important missing), "close" (the right kind of object
 * but missing or different details) or "none". ai.js test-builds the pick before using it.
 */
import { standardPartCandidates } from "./benchcadParts.js";
import { searchLibrary } from "./deepcadLibrary.js";

export const CHOICE_JSON_SCHEMA = {
  name: "dataset_choice",
  schema: {
    type: "object",
    additionalProperties: false,
    properties: {
      choice: { type: "string", description: "The candidate id (E1, S2, D3, ...) or \"none\"." },
      fit: { type: "string", enum: ["exact", "close", "none"] },
      reason: { type: "string" },
    },
    required: ["choice", "fit", "reason"],
  },
};

const clip = (text, length) => {
  const value = String(text || "").replace(/\s+/g, " ").trim();
  return value.length > length ? `${value.slice(0, length - 3)}...` : value;
};

/**
 * Candidates from every dataset for the prompt. `examples` are hand-checked examples already
 * ranked by the caller (ai.js selectFsExamplesForPrompt). Returns [{ id, source, name, detail, ref }].
 */
export function gatherCandidates(prompt, { examples = [], standardLimit = 6, deepcadLimit = 10 } = {}) {
  const candidates = [];
  examples.slice(0, 6).forEach((example, index) => {
    candidates.push({ id: `E${index + 1}`, source: "example", name: example.title, detail: clip(example.lesson || example.keywords?.join(", "), 110), ref: example });
  });
  standardPartCandidates(prompt, standardLimit).forEach((part, index) => {
    candidates.push({ id: `S${index + 1}`, source: "standard", name: part.label, detail: clip(part.what, 110), ref: part });
  });
  const seen = new Set();
  let index = 0;
  for (const hit of searchLibrary(prompt, deepcadLimit * 3, { requireHead: false })) {
    const key = clip(hit.part.name, 60).toLowerCase();
    if (seen.has(key)) continue; // the dataset repeats near-identical descriptions
    seen.add(key);
    index += 1;
    candidates.push({ id: `D${index}`, source: "deepcad", name: clip(hit.part.name, 150), detail: "", ref: hit });
    if (index >= deepcadLimit) break;
  }
  return candidates;
}

const SOURCE_TEXT = {
  example: "hand-checked example, parametric",
  standard: "standard part, exact",
  deepcad: "real DeepCAD design, scaled to size",
};

/** The messages asking the model to choose. Short on purpose (one call, about 1.5k tokens). */
export function choiceMessages(prompt, candidates) {
  const lines = candidates.map(c => `${c.id} [${SOURCE_TEXT[c.source]}] ${c.name}${c.detail ? ` (${c.detail})` : ""}`);
  return [
    {
      role: "system",
      content: "You pick the CAD part a user asked for from a list of existing designs. Answer JSON only. "
        + "fit \"exact\": the candidate IS the object asked for, with every feature the request names (holes, slots, gussets, handles, counts) "
        + "and the same overall form; sizes may differ, they can be changed. "
        + "fit \"close\": the same kind of object but a named feature is missing or different. "
        + "fit \"none\": no candidate is that kind of object (a plate is not a bracket, a block is not a housing). "
        + "Prefer hand-checked examples and standard parts over DeepCAD designs when they fit equally well. Never pick by shared words alone.",
    },
    { role: "user", content: `Request: ${clip(prompt, 900)}\n\nCandidates:\n${lines.join("\n")}\n\nWhich candidate is the requested object?` },
  ];
}

/** { candidate, fit, reason } from the model's answer, or null. */
export function readChoice(answer, candidates) {
  if (!answer || typeof answer !== "object") return null;
  const fit = ["exact", "close"].includes(answer.fit) ? answer.fit : null;
  const id = String(answer.choice || "").trim().toUpperCase();
  const candidate = candidates.find(c => c.id === id);
  if (!fit || !candidate) return null;
  return { candidate, fit, reason: clip(answer.reason, 240) };
}
