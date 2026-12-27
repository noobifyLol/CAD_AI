/**
 * planCompiler.js — Tier 2 of the generation pipeline.
 *
 * The LLM never writes FeatureScript here. It emits a typed JSON *build plan*
 * (parameters + a sequence of operations); this module validates the plan at the
 * plan level (unknown ops, dangling references, bad expressions → precise,
 * feedable-back errors) and then deterministically compiles it into a complete
 * FeatureScript 2931 file in the house style. Syntax errors are structurally
 * impossible because no model-written text ever reaches the emitted code except
 * validated arithmetic expressions over declared parameter names.
 */

// ─── Plan JSON schema (Groq gpt-oss strict mode compatible) ──────────────────
// Strict mode: every property required, additionalProperties false; optionality
// is expressed with nullable types.

const COORD = { type: "array", items: { type: ["string", "number"] }, minItems: 2, maxItems: 2 };
const NULLABLE_COORD = { ...COORD, type: "array" };

export const FEATURESCRIPT_PLAN_JSON_SCHEMA = {
  name: "featurescript_build_plan",
  schema: {
    type: "object",
    properties: {
      featureName: { type: "string" },
      featureLabel: { type: "string" },
      reasoning: { type: "string" },
      parameters: {
        type: "array",
        items: {
          type: "object",
          properties: {
            name: { type: "string" },
            label: { type: "string" },
            kind: { type: "string", enum: ["length", "integer"] },
            min: { type: "number" },
            default: { type: "number" },
            max: { type: "number" },
          },
          required: ["name", "label", "kind", "min", "default", "max"],
          additionalProperties: false,
        },
      },
      steps: {
        type: "array",
        items: {
          type: "object",
          properties: {
            op: {
              type: "string",
              enum: [
                "sketch", "extrude", "revolve", "loft", "sweep", "shell",
                "fillet", "chamfer", "boolean_union", "boolean_subtract",
                "circular_pattern", "linear_pattern",
              ],
            },
            id: { type: "string" },
            plane: { type: ["string", "null"] },
            entities: {
              type: ["array", "null"],
              items: {
                type: "object",
                properties: {
                  type: { type: "string", enum: ["circle", "rectangle", "polygon", "line", "arc", "spline"] },
                  id: { type: "string" },
                  center: { ...NULLABLE_COORD, type: ["array", "null"] },
                  radius: { type: ["string", "number", "null"] },
                  corner1: { ...NULLABLE_COORD, type: ["array", "null"] },
                  corner2: { ...NULLABLE_COORD, type: ["array", "null"] },
                  firstVertex: { ...NULLABLE_COORD, type: ["array", "null"] },
                  sides: { type: ["number", "null"] },
                  start: { ...NULLABLE_COORD, type: ["array", "null"] },
                  mid: { ...NULLABLE_COORD, type: ["array", "null"] },
                  end: { ...NULLABLE_COORD, type: ["array", "null"] },
                  points: { type: ["array", "null"], items: COORD },
                },
                required: ["type", "id", "center", "radius", "corner1", "corner2", "firstVertex", "sides", "start", "mid", "end", "points"],
                additionalProperties: false,
              },
            },
            sketch: { type: ["string", "null"] },
            sketches: { type: ["array", "null"], items: { type: "string" } },
            profileSketch: { type: ["string", "null"] },
            pathSketch: { type: ["string", "null"] },
            target: { type: ["string", "null"] },
            tools: { type: ["array", "null"], items: { type: "string" } },
            value: { type: ["string", "number", "null"] },
            count: { type: ["string", "number", "null"] },
            direction: { type: ["string", "null"] },
            filterInnerLoops: { type: ["boolean", "null"] },
          },
          required: ["op", "id", "plane", "entities", "sketch", "sketches", "profileSketch", "pathSketch", "target", "tools", "value", "count", "direction", "filterInnerLoops"],
          additionalProperties: false,
        },
      },
    },
    required: ["featureName", "featureLabel", "reasoning", "parameters", "steps"],
    additionalProperties: false,
  },
};

// ─── System prompt (compact — this replaces the 6.5k-token rulebook here) ────

export function buildPlanSystemPrompt() {
  return `You are a CAD build planner. Output ONLY a JSON build plan — never FeatureScript code.

A separate deterministic compiler turns your plan into FeatureScript, so your only job is good geometry decisions.

PLAN SHAPE:
{ "featureName": "camelCase", "featureLabel": "Readable Name", "reasoning": "1-2 sentences",
  "parameters": [ { "name": "bodyRadius", "label": "Body Radius", "kind": "length"|"integer", "min": 0.1, "default": 1.5, "max": 12 } ],
  "steps": [ ...operations in build order... ] }

Unused fields in a step must be null. All coordinates/sizes are in INCHES: a number, or an arithmetic expression string over parameter names, e.g. "bodyRadius * 0.5", "-legSpacing / 2".

OPERATIONS:
- {"op":"sketch","id":"torsoSk","plane":"base","entities":[...]} — plane is "base", "offset:<expr>" (parallel plane raised by expr inches), "side:<expr>" (upright plane expr inches out to the +x side, facing +x: sketch x = base y, sketch y = height above the base; extrudes/lofts go further out along +x), "front:<expr>" (upright plane expr inches out to the front, facing -y: sketch x = base x, sketch y = height; extrudes go further out the front), or "vertical:<expr>" (upright plane through the center facing +x, for handles and profiles: sketch x = base y, sketch y = height above expr). Every extrude goes one way only, out along the sketch plane's facing direction (up for base/offset).
  An upright, vertical or back plate, wall or rib (the standing leg of an L bracket, a back rest, a mounting wall) is sketched on a "side:" or "front:" plane as its outline (width x height) and extruded by its thickness: "offset:" only stacks a flat layer on top, so a 55 mm tall upright drawn there comes out 4 mm tall. Holes in that plate are circles in a sketch on the same plane.
  Anything that sticks out sideways (spouts, ducts, nozzles, outlets, arms, bosses on a wall) is sketched on a "side:" or "front:" plane and extruded/lofted outward; start it slightly inside the body it grows from (e.g. "side:outerRadius - wallThickness") so the pieces overlap and join. A loft sideways uses two "side:" sketches at different distances.
  Entities: {"type":"circle","id":"c1","center":[x,y],"radius":r} | {"type":"rectangle","id":"r1","corner1":[x1,y1],"corner2":[x2,y2]} | {"type":"polygon","id":"p1","center":[x,y],"firstVertex":[x,y],"sides":6} | {"type":"line","id":"l1","start":[x,y],"end":[x,y]} | {"type":"arc","id":"a1","start":..,"mid":..,"end":..} | {"type":"spline","id":"s1","points":[[x,y],...]}
- {"op":"extrude","id":"torsoBody","sketch":"torsoSk","value":"torsoHeight","filterInnerLoops":true|null} — value is the depth. Inner circles in the same sketch become holes when filterInnerLoops is true.
- {"op":"revolve","id":"vaseBody","sketch":"profileSk"} — revolves the sketch region 360° so the part stands upright on the base plane. In a revolve profile sketch, x is the radius and y is the height above the base plane; the axis is x=0. The profile MUST be closed: an axis line on x=0, the outer profile (spline/lines with all x >= 0), and closing lines back to the axis at top and bottom.
- {"op":"loft","id":"tipBody","sketches":["baseSk","topSk"]} — each profile is its own sketch on its own plane, in order.
- {"op":"sweep","id":"tubeBody","profileSketch":"profSk","pathSketch":"pathSk"} — path is an open wire on "base"; profile sketch should use a "vertical:0" plane.
- {"op":"shell","id":"hollow1","target":"cupBody","value":"wallThickness","direction":"top"|"bottom"} — hollows the body, opening its top face ("top" or null: a cup, a bin) or its bottom face ("bottom": a cover, a housing or shroud open underneath, whose top can then take holes).
- {"op":"fillet","id":"round1","target":"bracketBody","value":"filletRadius"} | {"op":"chamfer",...} — value is radius/width. Rounds every edge, so it must be under half the thinnest wall or plate. A fillet/chamfer with "corner" in its id or value ("cornerFillet", "cornerRadius") rounds only the upright corner edges of a plate or box.
- {"op":"boolean_union","id":"join1","target":"torsoBody","tools":["armBody","headBody"]} — merge tools into target.
- {"op":"boolean_subtract","id":"cut1","target":"plateBody","tools":["holeBody"]} — holes/pockets: extrude the cutting solid, then subtract it.
- {"op":"circular_pattern","id":"spokes","target":"spokeBody","count":"spokeCount"} — rotates copies of target around the base plane's origin (0, 0) about its normal. count may be an integer parameter name. Only for features on a circle centered on that origin.
- {"op":"linear_pattern","id":"fins","target":"finBody","count":"finCount","value":"finSpacing","direction":"x"|"y"} — value is the spacing; count includes the original (count 4 = 4 in a row along +x or +y).

DESIGN RULES:
1. Named real-world objects must be decomposed into recognizable components (pen = barrel + tapered tip + clip; wheel = rim + hub + patterned spokes; table = top + legs), each as its own sketch+extrude/revolve/loft, unioned at the end. Never one stretched primitive.
2. Every major dimension must be a parameter (min <= default <= max, defaults matching the user's request).
3. Position components with coordinate arithmetic; stack vertical sections using "offset:" planes.
4. 3 to 25 steps. Keep ids short, camelCase, unique.
5. Prefer few sketches with multiple entities over many single-entity sketches when parts share a plane.
6. A cutter (hole, opening, slot, bore) must pass right through the material it removes: start its sketch inside or below the solid and make its depth longer than the wall. A hole through the top of a body of height h with wall w: sketch on "offset:h - w - 0.05", depth "w + 0.1". A cutter that only touches the surface removes nothing.
7. Every piece of one part must overlap the piece it attaches to (sink it 0.02 in or more), and all pieces are joined with boolean_union so the result is a single solid.
8. Expressions use only parameter names, numbers and + - * / ( ): there are no loop variables (no "i") and no sin/cos of a counter. For N equally spaced holes or spokes on a circle around the base plane's origin, sketch and extrude ONE at its position, circular_pattern it, then subtract (or union) the pattern, which stands for every copy including the first: "tools":["boltRing"]. Holes anywhere else (the corners of a plate, a square around an off-center hole, holes in a side or front plane) are NOT a circular pattern: draw every circle in ONE sketch, extrude it once and subtract it.
9. A JSON number is a plain number (3.15), never arithmetic like 80 / 25.4: convert mm to inches yourself, or write the arithmetic as a string expression.
10. Build every part the request names, with the word in its step id: gussets/ribs are thin triangles or plates (a polygon of lines on a "side:" or "front:" plane, extruded by the thickness) joined into the corner they brace; a counterbored hole is two cutters subtracted together, the through hole and a wider shallow one ("cboreCut", sketched on the face the screw head sits on, depth = counterbore depth + 0.05); a countersink is a chamfer or a cone-shaped cutter; fillets and chamfers are a "fillet"/"chamfer" step on the finished body, last.`;
}

// ─── Expression handling ─────────────────────────────────────────────────────

const EXPR_CHARS = /^[0-9a-zA-Z_+\-*/(). ]+$/;
const RESERVED_NAMES = new Set([
  "id", "context", "definition", "skPlane", "inch", "radian", "degree", "vector",
  "PI", "true", "false", "line", "plane", "cross", "size", "append",
]);

function numberLiteral(value) {
  return parseFloat(Number(value).toFixed(6)).toString();
}

// Returns { code } or { error }
function compileExpr(expr, paramNames, context) {
  if (typeof expr === "number" && Number.isFinite(expr)) return { code: numberLiteral(expr) };
  if (typeof expr !== "string" || !expr.trim()) return { error: `${context}: missing numeric value or expression.` };
  const text = expr.trim();
  if (!EXPR_CHARS.test(text)) return { error: `${context}: expression "${text}" contains unsupported characters (only numbers, parameter names, + - * / parentheses).` };
  const identifiers = text.match(/[A-Za-z_][A-Za-z0-9_]*/g) || [];
  for (const identifier of identifiers) {
    if (identifier === "PI") continue;
    if (!paramNames.has(identifier)) {
      return { error: `${context}: expression "${text}" references "${identifier}", which is not a declared parameter. Declared: ${[...paramNames].join(", ") || "(none)"}.` };
    }
  }
  return { code: `(${text})` };
}

function compileCoord(coord, paramNames, context) {
  if (!Array.isArray(coord) || coord.length !== 2) return { error: `${context}: expected [x, y] coordinates.` };
  const x = compileExpr(coord[0], paramNames, `${context} x`);
  if (x.error) return x;
  const y = compileExpr(coord[1], paramNames, `${context} y`);
  if (y.error) return y;
  return { code: `vector(${x.code}, ${y.code}) * inch` };
}

// ─── Plan normalisation ──────────────────────────────────────────────────────
// Mechanical slips the model makes in otherwise good plans, fixed before validation instead of
// costing a retry: a default outside its own range, coordinates written as "x, y" or {x, y},
// and a sketch placed after the step that uses it (a sketch depends only on parameters, so it
// can always move earlier). Returns a new plan; anything it does not recognise is left as is.
const COORD_KEYS = ["center", "corner1", "corner2", "firstVertex", "start", "mid", "end"];

function splitCoordText(text) {
  const inner = String(text).trim().replace(/^[[(]\s*/, "").replace(/\s*[\])]$/, "");
  const parts = [];
  let depth = 0, start = 0;
  for (let i = 0; i < inner.length; i += 1) {
    if (inner[i] === "(") depth += 1;
    else if (inner[i] === ")") depth -= 1;
    else if (inner[i] === "," && depth === 0) { parts.push(inner.slice(start, i).trim()); start = i + 1; }
  }
  parts.push(inner.slice(start).trim());
  return parts.length === 2 && parts.every(Boolean) ? parts.map(part => (/^-?\d+(\.\d+)?$/.test(part) ? Number(part) : part)) : null;
}

function normalizeCoord(value) {
  if (Array.isArray(value)) {
    if (value.length === 1 && typeof value[0] === "string") return splitCoordText(value[0]) || value;
    if (value.length === 1 && Array.isArray(value[0])) return normalizeCoord(value[0]); // [[x, y]]
    if (value.length === 3 && (value[2] === 0 || value[2] === "0")) return value.slice(0, 2); // [x, y, 0]
    return value;
  }
  if (typeof value === "string") return splitCoordText(value) || value;
  if (value && typeof value === "object" && "x" in value && "y" in value) return [value.x, value.y];
  return value;
}

/** "30 / 25.4" -> 1.181...: plain arithmetic written as a string where a number belongs. */
function arithmeticValue(value) {
  if (typeof value !== "string" || !/^[\d.\s+\-*/()eE]+$/.test(value) || !/\d/.test(value)) return value;
  try {
    const result = Function(`"use strict"; return (${value});`)();
    return Number.isFinite(result) ? Number(result.toFixed(6)) : value;
  } catch {
    return value;
  }
}

// Keys whose strings name steps or sketches, never parameters.
const REFERENCE_KEYS = new Set(["id", "op", "type", "target", "tools", "sketch", "profileSketch", "pathSketch", "sketches", "direction"]);

/** Every expression string in `value` with the given parameter names replaced by their numbers. */
function inlineParameters(value, numbers, key = "") {
  if (REFERENCE_KEYS.has(key)) return value;
  if (typeof value === "string") {
    return value.replace(/[A-Za-z_][A-Za-z0-9_]*/g, word => (numbers.has(word) ? `(${numbers.get(word)})` : word));
  }
  if (Array.isArray(value)) return value.map(item => inlineParameters(item, numbers, key));
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, inlineParameters(v, numbers, k)]));
  }
  return value;
}

export const MAX_PLAN_PARAMETERS = 14;

export function normalizePlan(plan) {
  if (!plan || typeof plan !== "object" || !Array.isArray(plan.steps)) return plan;
  let parameters = (Array.isArray(plan.parameters) ? plan.parameters : []).map(parameter => {
    if (!parameter || typeof parameter !== "object") return parameter;
    const fixed = { ...parameter };
    for (const key of ["min", "default", "max"]) fixed[key] = arithmeticValue(fixed[key]);
    const [min, def, max] = [Number(fixed.min), Number(fixed.default), Number(fixed.max)];
    if ([min, def, max].every(Number.isFinite)) {
      // A length's lower bound of 0 (an offset or a fillet that may be "none") is not allowed
      // by Onshape; a small positive bound keeps the same default.
      if (fixed.kind === "length" && min <= 0 && def > 0) fixed.min = Math.min(0.001, def);
      // A length defaulting to 0 ("no hole", "no fillet") cannot build a sketch or a fillet and
      // failed every plan round (a statue's holeRadius and filletRadius): a small real size.
      if (fixed.kind === "length" && def <= 0 && max > 0) {
        fixed.default = Number((max / 10).toPrecision(3));
        fixed.min = Number((fixed.default / 10).toPrecision(3));
      }
      if (def < min && (fixed.kind !== "length" || def > 0)) fixed.min = fixed.kind === "integer" ? Math.floor(def) : def;
      if (def > max) fixed.max = fixed.kind === "integer" ? Math.ceil(def) : def;
    }
    return fixed;
  });
  let planSteps = plan.steps;
  // A detailed spec names more sizes than the dialog takes: the least used ones become fixed
  // numbers in the steps instead of failing the plan (each failed round costs a model call).
  if (parameters.length > MAX_PLAN_PARAMETERS) {
    const text = JSON.stringify(planSteps);
    const uses = parameter => (text.match(new RegExp(`\\b${String(parameter?.name || "").replace(/[^A-Za-z0-9_]/g, "")}\\b`, "g")) || []).length;
    const ranked = parameters.map((parameter, index) => ({ parameter, index, uses: uses(parameter) }))
      .sort((a, b) => b.uses - a.uses || a.index - b.index);
    const keep = new Set(ranked.slice(0, MAX_PLAN_PARAMETERS).map(entry => entry.index));
    const numbers = new Map(parameters.filter((_, index) => !keep.has(index))
      .filter(parameter => Number.isFinite(Number(parameter?.default)))
      .map(parameter => [String(parameter.name), Number(parameter.default)]));
    if (numbers.size === parameters.length - keep.size) {
      planSteps = inlineParameters(planSteps, numbers);
      parameters = parameters.filter((_, index) => keep.has(index));
    }
  }
  const steps = planSteps.map(step => {
    if (!step || typeof step !== "object" || !Array.isArray(step.entities)) return step;
    return {
      ...step,
      entities: step.entities.map(entity => {
        if (!entity || typeof entity !== "object") return entity;
        const fixed = { ...entity };
        for (const key of COORD_KEYS) if (fixed[key] != null) fixed[key] = normalizeCoord(fixed[key]);
        if (Array.isArray(fixed.points)) fixed.points = fixed.points.map(normalizeCoord);
        return fixed;
      }),
    };
  });
  // Sketches move to just before the first step that uses them.
  const sketchById = new Map();
  for (const step of steps) if (step?.op === "sketch" && !sketchById.has(String(step.id))) sketchById.set(String(step.id), step);
  const ordered = [];
  const placed = new Set(); // step objects, so a repeated id still reaches the validator
  const usesOf = step => [step?.sketch, step?.profileSketch, step?.pathSketch, ...(Array.isArray(step?.sketches) ? step.sketches : [])].filter(Boolean).map(String);
  for (const step of steps) {
    if (step?.op === "sketch") {
      if (!placed.has(step)) { ordered.push(step); placed.add(step); }
      continue;
    }
    for (const ref of usesOf(step)) {
      const sketch = sketchById.get(ref);
      if (sketch && !placed.has(sketch)) { ordered.push(sketch); placed.add(sketch); }
    }
    ordered.push(step);
  }
  return { ...plan, parameters, steps: ordered };
}

// ─── Plan validation ─────────────────────────────────────────────────────────

const SKETCH_PRODUCING = new Set(["sketch"]);
const BODY_PRODUCING = new Set(["extrude", "revolve", "loft", "sweep"]);
const NAME_PATTERN = /^[a-zA-Z][a-zA-Z0-9_]{0,40}$/;

export function validatePlan(plan) {
  const errors = [];
  const fail = message => errors.push({ message });

  if (!plan || typeof plan !== "object") return [{ message: "Plan must be a JSON object with featureName, featureLabel, parameters, and steps." }];
  if (!NAME_PATTERN.test(String(plan.featureName || ""))) fail("featureName must be a short camelCase identifier.");
  const parameters = Array.isArray(plan.parameters) ? plan.parameters : [];
  const steps = Array.isArray(plan.steps) ? plan.steps : [];
  if (!parameters.length) fail("At least one length parameter is required so the part is editable.");
  if (parameters.length > 14) fail("Too many parameters (max 14).");
  if (!steps.length) fail("The plan has no steps.");
  if (steps.length > 30) fail("Too many steps (max 30).");

  const paramNames = new Set();
  for (const parameter of parameters) {
    const name = String(parameter?.name || "");
    if (!NAME_PATTERN.test(name)) { fail(`Parameter name "${name}" is invalid.`); continue; }
    if (RESERVED_NAMES.has(name) || /^(sk|pl|tr|nm|cnt)_/.test(name)) { fail(`Parameter name "${name}" is reserved.`); continue; }
    if (paramNames.has(name)) { fail(`Duplicate parameter name "${name}".`); continue; }
    if (!["length", "integer"].includes(parameter.kind)) fail(`Parameter "${name}": kind must be "length" or "integer".`);
    const { min, max } = parameter;
    const def = parameter.default;
    if (![min, def, max].every(Number.isFinite) || !(min <= def && def <= max)) {
      fail(`Parameter "${name}": bounds must satisfy min <= default <= max (got ${min}, ${def}, ${max}).`);
    }
    if (parameter.kind === "length" && min <= 0) fail(`Parameter "${name}": length min must be > 0.`);
    paramNames.add(name);
  }
  if (!parameters.some(parameter => parameter?.kind === "length")) fail("At least one parameter must be kind \"length\".");

  const sketchIds = new Set();
  const bodyIds = new Set();
  const allIds = new Set();
  const expectExpr = (value, context) => { const r = compileExpr(value, paramNames, context); if (r.error) fail(r.error); };
  const expectCoord = (value, context) => { const r = compileCoord(value, paramNames, context); if (r.error) fail(r.error); };
  const expectSketchRef = (ref, context) => { if (!sketchIds.has(String(ref || ""))) fail(`${context}: "${ref}" is not the id of an earlier sketch step. Known sketches: ${[...sketchIds].join(", ") || "(none)"}.`); };
  const expectBodyRef = (ref, context) => { if (!bodyIds.has(String(ref || ""))) fail(`${context}: "${ref}" is not the id of an earlier body-producing step (extrude/revolve/loft/sweep). Known bodies: ${[...bodyIds].join(", ") || "(none)"}.`); };

  for (const step of steps) {
    const stepId = String(step?.id || "");
    const op = String(step?.op || "");
    const where = `Step "${stepId || op}"`;
    if (!NAME_PATTERN.test(stepId)) { fail(`${where}: id must be a short camelCase identifier.`); continue; }
    if (allIds.has(stepId) || paramNames.has(stepId)) { fail(`${where}: id "${stepId}" is already used.`); continue; }
    allIds.add(stepId);

    if (op === "sketch") {
      const plane = String(step.plane || "base");
      if (plane !== "base") {
        const planeMatch = plane.match(/^(offset|vertical|side|front):(.+)$/);
        if (!planeMatch) fail(`${where}: plane must be "base", "offset:<expr>", "side:<expr>", "front:<expr>" or "vertical:<expr>" (got "${plane}").`);
        else expectExpr(planeMatch[2], `${where} plane offset`);
      }
      const entities = Array.isArray(step.entities) ? step.entities : [];
      if (!entities.length) fail(`${where}: sketch has no entities.`);
      if (entities.length > 60) fail(`${where}: too many entities (max 60).`);
      const entityIds = new Set();
      for (const entity of entities) {
        const entityId = String(entity?.id || "");
        const entityWhere = `${where} entity "${entityId || entity?.type}"`;
        if (!NAME_PATTERN.test(entityId)) { fail(`${entityWhere}: entity id is invalid.`); continue; }
        if (entityIds.has(entityId)) { fail(`${entityWhere}: duplicate entity id.`); continue; }
        entityIds.add(entityId);
        switch (entity.type) {
          case "circle":
            expectCoord(entity.center, `${entityWhere} center`);
            expectExpr(entity.radius, `${entityWhere} radius`);
            break;
          case "rectangle":
            expectCoord(entity.corner1, `${entityWhere} corner1`);
            expectCoord(entity.corner2, `${entityWhere} corner2`);
            break;
          case "polygon":
            expectCoord(entity.center, `${entityWhere} center`);
            expectCoord(entity.firstVertex, `${entityWhere} firstVertex`);
            if (!Number.isInteger(entity.sides) || entity.sides < 3 || entity.sides > 24) fail(`${entityWhere}: sides must be an integer 3-24.`);
            break;
          case "line":
            expectCoord(entity.start, `${entityWhere} start`);
            expectCoord(entity.end, `${entityWhere} end`);
            break;
          case "arc":
            expectCoord(entity.start, `${entityWhere} start`);
            expectCoord(entity.mid, `${entityWhere} mid`);
            expectCoord(entity.end, `${entityWhere} end`);
            break;
          case "spline": {
            const points = Array.isArray(entity.points) ? entity.points : [];
            if (points.length < 3) fail(`${entityWhere}: spline needs at least 3 points.`);
            points.forEach((point, index) => expectCoord(point, `${entityWhere} point ${index}`));
            break;
          }
          default:
            fail(`${entityWhere}: unknown entity type "${entity?.type}".`);
        }
      }
      sketchIds.add(stepId);
    } else if (op === "extrude") {
      expectSketchRef(step.sketch, `${where} sketch`);
      expectExpr(step.value, `${where} depth (value)`);
      bodyIds.add(stepId);
    } else if (op === "revolve") {
      expectSketchRef(step.sketch, `${where} sketch`);
      bodyIds.add(stepId);
    } else if (op === "loft") {
      const sketches = Array.isArray(step.sketches) ? step.sketches : [];
      if (sketches.length < 2) fail(`${where}: loft needs at least 2 sketches.`);
      sketches.forEach(ref => expectSketchRef(ref, `${where} sketches`));
      bodyIds.add(stepId);
    } else if (op === "sweep") {
      expectSketchRef(step.profileSketch, `${where} profileSketch`);
      expectSketchRef(step.pathSketch, `${where} pathSketch`);
      bodyIds.add(stepId);
    } else if (op === "shell" || op === "fillet" || op === "chamfer") {
      expectBodyRef(step.target, `${where} target`);
      expectExpr(step.value, `${where} value`);
      if (op === "shell" && step.direction != null && !["top", "bottom"].includes(step.direction)) fail(`${where}: shell direction must be "top", "bottom" or null.`);
      // Later steps may name the hollowed/rounded body by this step's id ("volShell"): it is
      // the same body as the target.
      bodyIds.add(stepId);
    } else if (op === "boolean_union" || op === "boolean_subtract") {
      expectBodyRef(step.target, `${where} target`);
      const tools = Array.isArray(step.tools) ? step.tools : [];
      if (!tools.length) fail(`${where}: tools list is empty.`);
      tools.forEach(ref => expectBodyRef(ref, `${where} tools`));
      // The merged/cut result is itself referenceable, so later steps can shell,
      // fillet, or pattern the combined body (a plan that couldn't do this had to
      // duplicate work — gpt-oss correctly tried to and was wrongly rejected).
      bodyIds.add(stepId);
    } else if (op === "circular_pattern") {
      expectBodyRef(step.target, `${where} target`);
      expectExpr(step.count, `${where} count`);
      bodyIds.add(stepId); // patterned copies are new bodies queryable via this id
    } else if (op === "linear_pattern") {
      expectBodyRef(step.target, `${where} target`);
      expectExpr(step.count, `${where} count`);
      expectExpr(step.value, `${where} spacing (value)`);
      if (!["x", "y"].includes(step.direction)) fail(`${where}: direction must be "x" or "y".`);
      bodyIds.add(stepId);
    } else {
      fail(`${where}: unknown op "${op}".`);
    }
  }

  if (![...BODY_PRODUCING].some(op => steps.some(step => step?.op === op))) {
    fail("The plan never creates a solid body (needs at least one extrude/revolve/loft/sweep).");
  }
  return errors;
}

// ─── Compilation ─────────────────────────────────────────────────────────────

function planeExprFor(step, paramNames, revolveProfile = false) {
  const plane = String(step.plane || "base");
  if (revolveProfile && (plane === "base" || /^offset:/.test(plane))) {
    // Revolve profiles are drawn on the vertical plane through the base x axis
    // (sketch y = base normal) so the revolved part stands upright on the base.
    const offset = plane === "base" ? null : compileExpr(plane.slice("offset:".length), paramNames, "plane offset").code;
    const origin = offset ? `skPlane.origin + skPlane.normal * (${offset} * inch)` : "skPlane.origin";
    const varName = `pl_${step.id}`;
    return {
      varName,
      declaration: `        var ${varName} = plane(${origin}, cross(skPlane.x, skPlane.normal), skPlane.x);\n`,
    };
  }
  if (plane === "base") return { varName: "skPlane", declaration: "" };
  const planeMatch = plane.match(/^(offset|vertical|side|front):(.+)$/);
  const offset = compileExpr(planeMatch[2], paramNames, "plane offset").code;
  const varName = `pl_${step.id}`;
  // side:<d> stands d inches to the +x side of the center, facing +x; sketch x = base y,
  // sketch y = up. front:<d> stands d inches in front (-y), facing -y; sketch x = base x,
  // sketch y = up. Extrusions from either go outward, away from the center.
  if (planeMatch[1] === "side") {
    return {
      varName,
      declaration: `        var ${varName} = plane(skPlane.origin + skPlane.x * (${offset} * inch), skPlane.x, cross(skPlane.normal, skPlane.x));\n`,
    };
  }
  if (planeMatch[1] === "front") {
    return {
      varName,
      declaration: `        var ${varName} = plane(skPlane.origin + cross(skPlane.x, skPlane.normal) * (${offset} * inch), cross(skPlane.x, skPlane.normal), skPlane.x);\n`,
    };
  }
  // The x direction is always given: plane(origin, normal) picks its own, which matches the
  // base sketch on Top but is turned 90 degrees on Front or Right (a plate's corner holes,
  // sketched on its top face, landed off the plate when it was placed on Front).
  const [normal, xDirection] = planeMatch[1] === "vertical"
    ? ["skPlane.x", "cross(skPlane.normal, skPlane.x)"]
    : ["skPlane.normal", "skPlane.x"];
  return {
    varName,
    declaration: `        var ${varName} = plane(skPlane.origin + skPlane.normal * (${offset} * inch), ${normal}, ${xDirection});\n`,
  };
}

export function compilePlanToFeatureScript(plan) {
  const errors = validatePlan(plan);
  if (errors.length) return { ok: false, errors };

  const paramNames = new Set(plan.parameters.map(parameter => parameter.name));
  const expr = value => compileExpr(value, paramNames, "expr").code;
  const coord = value => compileCoord(value, paramNames, "coord").code;
  const featureName = String(plan.featureName).replace(/[^a-zA-Z0-9_]/g, "") || "plannedPart";
  const featureLabel = String(plan.featureLabel || "Planned Part").replace(/["\\]/g, "");

  const preconditionLines = [
    `        annotation { "Name" : "Plane", "Filter" : GeometryType.PLANE, "MaxNumberOfPicks" : 1 }`,
    `        definition.location is Query;`,
  ];
  for (const parameter of plan.parameters) {
    const label = String(parameter.label || parameter.name).replace(/["\\]/g, "");
    preconditionLines.push("");
    preconditionLines.push(`        annotation { "Name" : "${label}" }`);
    if (parameter.kind === "length") {
      preconditionLines.push(`        isLength(definition.${parameter.name}, { (inch) : [${numberLiteral(parameter.min)}, ${numberLiteral(parameter.default)}, ${numberLiteral(parameter.max)}] } as LengthBoundSpec);`);
    } else {
      preconditionLines.push(`        isInteger(definition.${parameter.name}, { (unitless) : [${numberLiteral(parameter.min)}, ${numberLiteral(parameter.default)}, ${numberLiteral(parameter.max)}] } as IntegerBoundSpec);`);
    }
  }

  const body = [];
  body.push(`        var skPlane = isQueryEmpty(context, definition.location)`);
  body.push(`            ? plane(WORLD_ORIGIN, Z_DIRECTION)`);
  body.push(`            : evPlane(context, { "face" : definition.location });`);
  for (const parameter of plan.parameters) {
    body.push(parameter.kind === "length"
      ? `        var ${parameter.name} = definition.${parameter.name} / inch;`
      : `        var ${parameter.name} = definition.${parameter.name};`);
  }
  body.push("");

  const sketchPlaneVars = new Map(); // sketch step id -> plane var name
  // body step id -> the direction it grew along: an extruded plate's corners run along it.
  const bodyNormals = new Map();
  // Which ids a boolean result may be attributed to. Onshape may track a merged
  // body under the boolean's own id or under the surviving input's id depending on
  // the operation, so a reference to a boolean step resolves through both — a
  // union of an empty sub-query contributes nothing, so this is safe either way.
  const booleanResultAliases = new Map(); // boolean step id -> [ids to query]
  // Every input id a reference stands for: a shell/fillet/chamfer id is its target's body, a
  // boolean id its target's and its own.
  const aliasesOf = ref => booleanResultAliases.get(ref) || [ref];
  const bodyQuery = ref => {
    const aliases = booleanResultAliases.get(ref);
    if (!aliases) return `qCreatedBy(id + "${ref}", EntityType.BODY)`;
    return `qUnion([${aliases.map(alias => `qCreatedBy(id + "${alias}", EntityType.BODY)`).join(", ")}])`;
  };

  const revolveProfiles = new Set(plan.steps.filter(step => step.op === "revolve").map(step => step.sketch));
  for (const step of plan.steps) {
    if (step.op === "sketch") {
      const { varName, declaration } = planeExprFor(step, paramNames, revolveProfiles.has(step.id));
      if (declaration) body.push(declaration.trimEnd());
      sketchPlaneVars.set(step.id, varName);
      const sketchVar = `sk_${step.id}`;
      body.push(`        var ${sketchVar} = newSketchOnPlane(context, id + "${step.id}", { "sketchPlane" : ${varName} });`);
      for (const entity of step.entities) {
        if (entity.type === "circle") {
          body.push(`        skCircle(${sketchVar}, "${entity.id}", { "center" : ${coord(entity.center)}, "radius" : ${expr(entity.radius)} * inch });`);
        } else if (entity.type === "rectangle") {
          body.push(`        skRectangle(${sketchVar}, "${entity.id}", { "firstCorner" : ${coord(entity.corner1)}, "secondCorner" : ${coord(entity.corner2)} });`);
        } else if (entity.type === "polygon") {
          body.push(`        skRegularPolygon(${sketchVar}, "${entity.id}", { "center" : ${coord(entity.center)}, "firstVertex" : ${coord(entity.firstVertex)}, "sides" : ${entity.sides} });`);
        } else if (entity.type === "line") {
          body.push(`        skLineSegment(${sketchVar}, "${entity.id}", { "start" : ${coord(entity.start)}, "end" : ${coord(entity.end)} });`);
        } else if (entity.type === "arc") {
          body.push(`        skArc(${sketchVar}, "${entity.id}", { "start" : ${coord(entity.start)}, "mid" : ${coord(entity.mid)}, "end" : ${coord(entity.end)} });`);
        } else if (entity.type === "spline") {
          const points = entity.points.map(point => coord(point)).join(",\n            ");
          body.push(`        skFitSpline(${sketchVar}, "${entity.id}", { "points" : [\n            ${points}\n        ] });`);
        }
      }
      body.push(`        skSolve(${sketchVar});`);
      body.push("");
    } else if (step.op === "extrude") {
      const planeVar = sketchPlaneVars.get(step.sketch) || "skPlane";
      const inner = step.filterInnerLoops === true ? ", true" : "";
      body.push(`        opExtrude(context, id + "${step.id}", {`);
      body.push(`            "entities"  : qSketchRegion(id + "${step.sketch}"${inner}),`);
      body.push(`            "direction" : ${planeVar}.normal,`);
      body.push(`            "endBound"  : BoundingType.BLIND,`);
      body.push(`            "endDepth"  : ${expr(step.value)} * inch`);
      body.push(`        });`);
      bodyNormals.set(step.id, `${planeVar}.normal`);
      body.push("");
    } else if (step.op === "revolve") {
      body.push(`        opRevolve(context, id + "${step.id}", {`);
      body.push(`            "entities"     : qSketchRegion(id + "${step.sketch}"),`);
      body.push(`            "axis"         : line(skPlane.origin, skPlane.normal),`);
      body.push(`            "angleForward" : 2 * PI * radian`);
      body.push(`        });`);
      body.push("");
    } else if (step.op === "loft") {
      bodyNormals.set(step.id, `${sketchPlaneVars.get(step.sketches[0]) || "skPlane"}.normal`);
      const profiles = step.sketches.map(ref => `qSketchRegion(id + "${ref}")`).join(", ");
      body.push(`        opLoft(context, id + "${step.id}", {`);
      body.push(`            "profileSubqueries" : [${profiles}]`);
      body.push(`        });`);
      body.push("");
    } else if (step.op === "sweep") {
      body.push(`        opSweep(context, id + "${step.id}", {`);
      body.push(`            "profiles" : qSketchRegion(id + "${step.profileSketch}"),`);
      body.push(`            "path"     : qCreatedBy(id + "${step.pathSketch}", EntityType.EDGE)`);
      body.push(`        });`);
      body.push("");
    } else if (step.op === "shell") {
      // qCapEntity needs the id of the operation that actually created the cap face
      // (an extrude), never a boolean id — resolve through the alias chain.
      const capSourceId = (booleanResultAliases.get(step.target) || [step.target])
        .find(alias => !booleanResultAliases.has(alias)) || step.target;
      body.push(`        opShell(context, id + "${step.id}", {`);
      // direction "bottom" opens the face the body grew from (a housing open underneath).
      const cap = step.direction === "bottom" ? "CapType.START" : "CapType.END";
      body.push(`            "entities"  : qCapEntity(id + "${capSourceId}", ${cap}, EntityType.FACE),`);
      body.push(`            "thickness" : -(${expr(step.value)} * inch)`);
      body.push(`        });`);
      booleanResultAliases.set(step.id, aliasesOf(step.target));
      body.push("");
    } else if (step.op === "fillet" || step.op === "chamfer") {
      booleanResultAliases.set(step.id, aliasesOf(step.target));
      // Edge rounding is cosmetic: if the radius is too big for some edges at the
      // user's dimensions, keep the part and show a warning instead of failing.
      const edges = `qEdgeTopologyFilter(qOwnedByBody(${bodyQuery(step.target)}, EntityType.EDGE), EdgeTopology.TWO_SIDED)`;
      // The upright edges (along the base normal): a plate's or box's corners. A "corner radius"
      // rounds only those; rounding every edge also needs radius < half the thickness (a
      // 4 mm corner radius on a 5 mm plate was thrown out whole).
      // On a plate standing on a side: or front: plane that is the plate's own normal, not the
      // base normal (there the base normal picked the long side edges, and a 5 mm corner radius
      // on a 6 mm plate was skipped).
      const grownAlong = aliasesOf(step.target).map(alias => bodyNormals.get(alias)).find(Boolean) || "skPlane.normal";
      const corners = `qParallelEdges(${edges}, ${grownAlong})`;
      const cornerOnly = /corner/i.test(`${step.id} ${step.value}`);
      // Each attempt has its own id: Onshape refuses an id that a failed attempt already used.
      const blend = (query, indent, suffix = "") => step.op === "fillet"
        ? [
          `${indent}opFillet(context, id + "${step.id}${suffix}", {`,
          `${indent}    "entities" : ${query},`,
          `${indent}    "radius"   : ${expr(step.value)} * inch`,
          `${indent}});`,
        ]
        : [
          `${indent}opChamfer(context, id + "${step.id}${suffix}", {`,
          `${indent}    "entities"    : ${query},`,
          `${indent}    "chamferType" : ChamferType.EQUAL_OFFSETS,`,
          `${indent}    "width"       : ${expr(step.value)} * inch`,
          `${indent}});`,
        ];
      const skipped = `reportFeatureWarning(context, id, "The ${step.op} \\"${step.id}\\" was skipped: it is too large for this part's edges at these dimensions.");`;
      body.push(`        try`);
      body.push(`        {`);
      body.push(...blend(cornerOnly ? corners : edges, "            "));
      body.push(`        }`);
      body.push(`        catch (error)`);
      body.push(`        {`);
      if (cornerOnly) {
        body.push(`            ${skipped}`);
      } else {
        // Too big for every edge: round the corners alone before giving up.
        body.push(`            try`);
        body.push(`            {`);
        body.push(...blend(corners, "                ", "Corners"));
        body.push(`                reportFeatureInfo(context, id, "The ${step.op} \\"${step.id}\\" is too large for every edge at these dimensions, so only the corners were rounded.");`);
        body.push(`            }`);
        body.push(`            catch (error2)`);
        body.push(`            {`);
        body.push(`                ${skipped}`);
        body.push(`            }`);
      }
      body.push(`        }`);
      body.push("");
    } else if (step.op === "boolean_union") {
      // Onshape-verified semantics: UNION takes ALL bodies in "tools" and must NOT
      // have a "targets" key (targets is only for SUBTRACTION/grouping) — passing
      // targets with UNION fails with BOOLEAN_BAD_INPUT in the real compiler.
      const unionBodies = [step.target, ...step.tools].map(ref => bodyQuery(ref));
      body.push(`        opBoolean(context, id + "${step.id}", {`);
      body.push(`            "tools" : qUnion([\n                ${unionBodies.join(",\n                ")}\n            ]),`);
      body.push(`            "operationType" : BooleanOperationType.UNION`);
      body.push(`        });`);
      body.push("");
      booleanResultAliases.set(step.id, [...new Set([...aliasesOf(step.target), step.id])]);
    } else if (step.op === "boolean_subtract") {
      const tools = step.tools.map(ref => bodyQuery(ref));
      const toolsExpr = tools.length === 1 ? tools[0] : `qUnion([\n                ${tools.join(",\n                ")}\n            ])`;
      body.push(`        opBoolean(context, id + "${step.id}", {`);
      body.push(`            "tools" : ${toolsExpr},`);
      body.push(`            "targets" : ${bodyQuery(step.target)},`);
      body.push(`            "operationType" : BooleanOperationType.SUBTRACTION`);
      body.push(`        });`);
      body.push("");
      booleanResultAliases.set(step.id, [...new Set([...aliasesOf(step.target), step.id])]);
    } else if (step.op === "circular_pattern" || step.op === "linear_pattern") {
      const countVar = `cnt_${step.id}`;
      const trVar = `tr_${step.id}`;
      const nmVar = `nm_${step.id}`;
      body.push(`        var ${countVar} = ${expr(step.count)};`);
      body.push(`        var ${trVar} = [];`);
      body.push(`        var ${nmVar} = [];`);
      body.push(`        for (var i = 1; i < ${countVar}; i += 1)`);
      body.push(`        {`);
      if (step.op === "circular_pattern") {
        body.push(`            ${trVar} = append(${trVar}, rotationAround(line(skPlane.origin, skPlane.normal), (i * 2 * PI / ${countVar}) * radian));`);
      } else {
        const direction = step.direction === "y" ? "cross(skPlane.normal, skPlane.x)" : "skPlane.x";
        body.push(`            ${trVar} = append(${trVar}, transform(${direction} * ((${expr(step.value)} * i) * inch)));`);
      }
      body.push(`            ${nmVar} = append(${nmVar}, "${step.id}" ~ i);`);
      body.push(`        }`);
      body.push(`        opPattern(context, id + "${step.id}", {`);
      body.push(`            "entities" : ${bodyQuery(step.target)},`);
      body.push(`            "transforms" : ${trVar},`);
      body.push(`            "instanceNames" : ${nmVar}`);
      body.push(`        });`);
      body.push("");
      // The copies leave out the original: a pattern's id stands for every instance.
      booleanResultAliases.set(step.id, [...new Set([...aliasesOf(step.target), step.id])]);
    }
  }

  const code = `FeatureScript 2931;
import(path : "onshape/std/geometry.fs", version : "2931.0");

annotation { "Feature Type Name" : "${featureLabel}" }
export const ${featureName} = defineFeature(function(context is Context, id is Id, definition is map)
    precondition
    {
${preconditionLines.join("\n")}
    }
    {
${body.join("\n").replace(/\n{3,}/g, "\n\n").trimEnd()}
    });
`;

  return { ok: true, code, featureName, featureLabel, reasoning: String(plan.reasoning || "") };
}

// ─── Parts the request names that the plan leaves out ────────────────────────
// [word in the request, what to call it, does a step build it?]. Checked by step id and op, so
// "gussetL" or a fillet step count; "no fillets" / "without a handle" in the request do not.
const NAMED_PARTS = [
  [/\bgussets?\b/i, "gussets", step => /gusset|rib|brace|web|strut|support|triang/i.test(step.id)],
  [/\bribs?\b/i, "ribs", step => /rib|web|gusset|fin|brace|strut/i.test(step.id)],
  [/\bfillet(?:s|ed)?\b|\brounded edges?\b/i, "fillets", step => step.op === "fillet"],
  [/\bchamfer(?:s|ed)?\b/i, "chamfers", step => step.op === "chamfer"],
  [/\bcounter-?bor(?:e|es|ed)\b/i, "counterbores", step => /c(?:ounter)?_?bore|cbore|\bcb|spotface|recess|seat/i.test(step.id)],
  [/\bcounter-?sunk\b|\bcounter-?sinks?\b/i, "countersinks", step => /c(?:ounter)?_?sink|csk|countersunk/i.test(step.id) || step.op === "chamfer"],
  [/\bbosse?s?\b/i, "bosses", step => /boss/i.test(step.id)],
  [/\bhandles?\b/i, "handle", step => /handle|grip/i.test(step.id)],
  [/\bspouts?\b/i, "spout", step => /spout|nozzle/i.test(step.id)],
  [/\bkeyways?\b/i, "keyway", step => /key/i.test(step.id)],
  [/\bgrooves?\b/i, "grooves", step => /groove|channel|slot/i.test(step.id)],
  [/\bfeet\b|\bfoot\b/i, "feet", step => /feet|foot|leg|pad/i.test(step.id)],
];

/** The named parts ("gussets", "fillets", ...) a plan has no step for. */
export function missingNamedParts(prompt, plan) {
  const text = String(prompt || "");
  const steps = Array.isArray(plan?.steps) ? plan.steps.filter(step => step && typeof step === "object") : [];
  if (!steps.length) return [];
  const missing = [];
  for (const [word, name, builds] of NAMED_PARTS) {
    const match = text.match(word);
    if (!match) continue;
    const before = text.slice(Math.max(0, match.index - 24), match.index);
    if (/\b(?:no|without|not|zero|skip|omit)\b[^.,;]*$/i.test(before)) continue;
    if (!steps.some(step => builds({ ...step, id: String(step.id || "") }))) missing.push(name);
  }
  return missing;
}
