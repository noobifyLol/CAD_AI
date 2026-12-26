// Offline checks for datasetChooser.js (the AI picking a part from the datasets): candidates
// come from every dataset, the question stays small, and only a listed id with a real fit is used.
import assert from "node:assert/strict";
import { choiceMessages, gatherCandidates, readChoice } from "../datasetChooser.js";
import { standardPartCandidates } from "../benchcadParts.js";

let passed = 0;
const check = (name, fn) => { fn(); passed += 1; console.log(`ok - ${name}`); };

const example = { title: "NEMA 17 L-Bracket", lesson: "Motor face with pilot bore and four M3 holes", keywords: ["nema", "bracket"], content: "export const x = defineFeature(function(context, id, definition) {});" };

check("standard parts are found by loose words", () => {
  assert.equal(standardPartCandidates("a stand to hold my phone")[0]?.label, "Phone Stand");
  assert.ok(standardPartCandidates("NEMA 17 L-bracket with gussets").some(c => c.label === "Gusseted Bracket"));
  assert.deepEqual(standardPartCandidates("please make me one"), []);
});

check("candidates come from all three datasets with ids", () => {
  const candidates = gatherCandidates("an L-shaped bracket with two holes", { examples: [example] });
  assert.equal(candidates[0].id, "E1");
  assert.ok(candidates.some(c => c.source === "standard" && /^S\d+$/.test(c.id)));
  assert.ok(candidates.some(c => c.source === "deepcad" && /^D\d+$/.test(c.id)), "DeepCAD library present");
  assert.equal(new Set(candidates.map(c => c.id)).size, candidates.length);
  assert.equal(new Set(candidates.filter(c => c.source === "deepcad").map(c => c.name.slice(0, 60).toLowerCase())).size, candidates.filter(c => c.source === "deepcad").length, "no repeated descriptions");
});

check("the question fits the free tier", () => {
  const prompt = "NEMA 17 stepper motor mounting bracket, L-shaped with two gussets ".repeat(30);
  const messages = choiceMessages(prompt, gatherCandidates(prompt, { examples: [example, example, example, example, example, example] }));
  assert.ok(JSON.stringify(messages).length < 6000, `${JSON.stringify(messages).length} chars`);
});

check("only listed ids with a fit are used", () => {
  const candidates = gatherCandidates("a phone stand", { examples: [example] });
  assert.equal(readChoice({ choice: "e1", fit: "exact", reason: "r" }, candidates)?.candidate.id, "E1");
  assert.equal(readChoice({ choice: "S1", fit: "close", reason: "r" }, candidates)?.fit, "close");
  assert.equal(readChoice({ choice: "none", fit: "none", reason: "r" }, candidates), null);
  assert.equal(readChoice({ choice: "S1", fit: "none", reason: "r" }, candidates), null);
  assert.equal(readChoice({ choice: "Z9", fit: "exact", reason: "r" }, candidates), null);
  assert.equal(readChoice(null, candidates), null);
});

console.log(`\nALL DATASET CHOICE CHECKS PASSED (${passed})`);
