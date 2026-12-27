/**
 * partKit.js: a small set of FeatureScript helper functions ("part kit") that generated code
 * can call instead of hand-writing sketches and planes for every box, cylinder and hole.
 * Most generation failures on complex objects are placement mistakes (wrong plane, mixed
 * units, pieces that never touch); with the kit a design is a list of blocks at x, y, z.
 *
 * The helper source is appended to any file that calls kitBox / kitCylinder / kitRod /
 * kitSphere / kitMerge / kitCut (ensurePartKit), right after the import line, so the file stays a
 * normal self-contained Feature Studio script.
 */
export const PART_KIT_SOURCE = `// ── Part kit ────────────────────────────────────────────────────────────────
// Positions are x, y, z in the sketch plane's frame: x along the plane's x axis, y across
// it, z up along the normal. Plain numbers are taken as inches.
function kitLen(value)
{
    return value is number ? value * inch : value;
}

function kitPoint(skPlane is Plane, x, y, z) returns Vector
{
    return skPlane.origin + skPlane.x * kitLen(x) + cross(skPlane.normal, skPlane.x) * kitLen(y) + skPlane.normal * kitLen(z);
}

// Box centered at (centerX, centerY), standing from bottomZ up to bottomZ + sizeZ.
function kitBox(context is Context, id is Id, skPlane is Plane, centerX, centerY, bottomZ, sizeX, sizeY, sizeZ)
{
    var base = plane(kitPoint(skPlane, centerX, centerY, bottomZ), skPlane.normal, skPlane.x);
    var boxSketch = newSketchOnPlane(context, id + "sk", { "sketchPlane" : base });
    skRectangle(boxSketch, "outline", {
        "firstCorner" : vector(-kitLen(sizeX) / 2, -kitLen(sizeY) / 2),
        "secondCorner" : vector(kitLen(sizeX) / 2, kitLen(sizeY) / 2)
    });
    skSolve(boxSketch);
    opExtrude(context, id + "body", {
        "entities" : qSketchRegion(id + "sk"),
        "direction" : skPlane.normal,
        "endBound" : BoundingType.BLIND,
        "endDepth" : kitLen(sizeZ)
    });
    opDeleteBodies(context, id + "tidy", { "entities" : qCreatedBy(id + "sk", EntityType.BODY) });
}

// Upright cylinder centered at (centerX, centerY), from bottomZ up to bottomZ + height.
function kitCylinder(context is Context, id is Id, skPlane is Plane, centerX, centerY, bottomZ, radius, height)
{
    fCylinder(context, id + "body", {
        "bottomCenter" : kitPoint(skPlane, centerX, centerY, bottomZ),
        "topCenter" : kitPoint(skPlane, centerX, centerY, kitLen(bottomZ) + kitLen(height)),
        "radius" : kitLen(radius)
    });
}

// Round bar between two points, in any direction (axles, handles, tubes, pins, cross holes).
function kitRod(context is Context, id is Id, skPlane is Plane, x1, y1, z1, x2, y2, z2, radius)
{
    fCylinder(context, id + "body", {
        "bottomCenter" : kitPoint(skPlane, x1, y1, z1),
        "topCenter" : kitPoint(skPlane, x2, y2, z2),
        "radius" : kitLen(radius)
    });
}

// Ball centered at (centerX, centerY, centerZ): heads, knobs, finials, feet, joints. Onshape's
// fSphere needs a vertex for its center, so the ball is a half-disc revolved about the up axis.
function kitSphere(context is Context, id is Id, skPlane is Plane, centerX, centerY, centerZ, radius)
{
    kitBallAt(context, id, skPlane, kitPoint(skPlane, centerX, centerY, centerZ), radius);
}

// The same ball around a 3D point (fSphere calls are rewritten to this).
function kitBallAt(context is Context, id is Id, skPlane is Plane, center is Vector, radius)
{
    var r = kitLen(radius);
    var upright = plane(center, cross(skPlane.x, skPlane.normal), skPlane.x);
    var ballSketch = newSketchOnPlane(context, id + "sk", { "sketchPlane" : upright });
    skArc(ballSketch, "rim", { "start" : vector(0 * inch, -r), "mid" : vector(r, 0 * inch), "end" : vector(0 * inch, r) });
    skLineSegment(ballSketch, "axis", { "start" : vector(0 * inch, r), "end" : vector(0 * inch, -r) });
    skSolve(ballSketch);
    opRevolve(context, id + "body", {
        "entities" : qSketchRegion(id + "sk"),
        "axis" : line(center, skPlane.normal),
        "angleForward" : 2 * PI * radian
    });
    opDeleteBodies(context, id + "tidy", { "entities" : qCreatedBy(id + "sk", EntityType.BODY) });
}

// Joins pieces into one solid. Afterwards the solid is known by the FIRST id in the list.
function kitMerge(context is Context, id is Id, partIds is array)
{
    var pieces = [];
    for (var partId in partIds)
    {
        pieces = append(pieces, qCreatedBy(partId, EntityType.BODY));
    }
    opBoolean(context, id, { "tools" : qUnion(pieces), "operationType" : BooleanOperationType.UNION });
}

// Removes every cutter from the target (holes, slots, pockets). The target keeps its id.
function kitCut(context is Context, id is Id, targetId is Id, cutterIds is array)
{
    var cutters = [];
    for (var cutterId in cutterIds)
    {
        cutters = append(cutters, qCreatedBy(cutterId, EntityType.BODY));
    }
    opBoolean(context, id, {
        "tools" : qUnion(cutters),
        "targets" : qCreatedBy(targetId, EntityType.BODY),
        "operationType" : BooleanOperationType.SUBTRACTION
    });
}
`;

/** What the AI is told about the kit (goes into the system prompt). */
export const PART_KIT_PROMPT = `═══ PART KIT (PREFERRED for anything made of boxes, plates, walls, bars, tubes, posts, cylinders, holes, slots, pockets) ═══
These helpers are already defined for you (never define them yourself). Arguments are lengths (definition.x, 0.5 * inch) or plain numbers meaning inches.
Positions are x, y, z in the sketch plane frame: x along skPlane.x, y across it, z up along the normal. z = 0 is the plane.
bottomZ is the BOTTOM of the piece, never its center: a piece spans bottomZ to bottomZ + its height. To sit a piece on top of a body that
starts at z = 0 with height h, use bottomZ = h minus a small sink. Objects that stand (a TV, monitor, sign, shelf, lamp) stand up along z:
their height is sizeZ, their depth is sizeY, the front faces -y and the back faces +y.
- kitBox(context, id + "name", skPlane, centerX, centerY, bottomZ, sizeX, sizeY, sizeZ);
- kitCylinder(context, id + "name", skPlane, centerX, centerY, bottomZ, radius, height);      (upright)
- kitRod(context, id + "name", skPlane, x1, y1, z1, x2, y2, z2, radius);      (round bar between two points, any direction)
- kitSphere(context, id + "name", skPlane, centerX, centerY, centerZ, radius);      (ball: a head, knob, foot, joint; never fSphere)
- kitMerge(context, id + "join", [id + "main", id + "other", ...]);      one solid, known afterwards as the FIRST id
- kitCut(context, id + "cut", id + "main", [id + "holeA", id + "pocket", ...]);      removes the cutters from the target
Method, like a machinist: 1) main body; 2) hollow it with kitCut if it is a container; 3) add pieces, each sunk at least 0.02 in into what it
attaches to (never just touching, never floating); 4) kitMerge everything onto the main body; 5) make cutters longer than the wall they pierce so
they stick out both sides, then kitCut. Use one distinct id name per piece. Sketch/extrude/revolve code is still fine for round or curved shapes.
Example body (open tray with a center divider and a carry handle on two posts):
        var w = definition.width; var d = definition.depth; var h = definition.height; var t = definition.wall;
        kitBox(context, id + "main", skPlane, 0, 0, 0, w, d, h);
        kitBox(context, id + "pocket", skPlane, 0, 0, t, w - 2 * t, d - 2 * t, h);
        kitCut(context, id + "hollow", id + "main", [id + "pocket"]);
        kitBox(context, id + "divider", skPlane, 0, 0, t / 2, t, d - t, h - t / 2);
        kitBox(context, id + "postL", skPlane, -w / 2 + t / 2, 0, h - 0.1 * inch, t, t * 2, definition.handleHeight);
        kitBox(context, id + "postR", skPlane, w / 2 - t / 2, 0, h - 0.1 * inch, t, t * 2, definition.handleHeight);
        kitRod(context, id + "grip", skPlane, -w / 2, 0, h + definition.handleHeight - t, w / 2, 0, h + definition.handleHeight - t, t / 2);
        kitMerge(context, id + "join", [id + "main", id + "divider", id + "postL", id + "postR", id + "grip"]);`;

/** Removes the kit source again (to keep AI edit prompts short; ensurePartKit re-adds it). */
export function stripPartKit(code) {
  const text = String(code || "");
  const normalized = text.replace(/\r\n/g, "\n");
  const at = normalized.indexOf(PART_KIT_SOURCE);
  if (at < 0) return text;
  return (normalized.slice(0, at).replace(/\n+$/, "\n") + normalized.slice(at + PART_KIT_SOURCE.length).replace(/^\n+/, "\n"));
}

/** Splits the arguments of the call whose "(" is at `open`; returns { args, end } or null. */
function callArguments(text, open) {
  let depth = 0;
  let start = open + 1;
  const args = [];
  for (let i = open; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === '"') {
      i += 1;
      while (i < text.length && text[i] !== '"') i += text[i] === "\\" ? 2 : 1;
      continue;
    }
    // Comments are not code: "// 1) Base plate" must not close a bracket.
    if (ch === "/" && text[i + 1] === "/") {
      const end = text.indexOf("\n", i);
      if (end < 0) return null;
      i = end;
      continue;
    }
    if (ch === "/" && text[i + 1] === "*") {
      const end = text.indexOf("*/", i + 2);
      if (end < 0) return null;
      i = end + 1;
      continue;
    }
    if ("([{".includes(ch)) depth += 1;
    else if (")]}".includes(ch)) {
      depth -= 1;
      if (depth === 0) {
        args.push(text.slice(start, i));
        return { args, end: i };
      }
    } else if (ch === "," && depth === 1) {
      args.push(text.slice(start, i));
      start = i + 1;
    }
  }
  return null;
}

const PLAIN_ID = /^\s*id\s*\+\s*"([^"]+)"\s*$/;

/**
 * kitCut / kitMerge on a piece that an earlier kitMerge already joined into another one fails
 * with "targets resolved to no solid bodies" (after kitMerge the solid is known only by the
 * FIRST id of its list): the most common failure of generated code. Follows the merges in
 * the order they are written and points such targets at the body that absorbed the piece.
 * Returns { code, fixed } (number of arguments rewritten).
 */
export function autoFixKitTargets(source) {
  const text = String(source || "");
  const absorbed = new Map(); // piece name -> the name of the body it was merged into
  const resolve = name => {
    let current = name;
    for (let hops = 0; absorbed.has(current) && hops < 20; hops += 1) current = absorbed.get(current);
    return current;
  };
  let out = "";
  let last = 0;
  let fixed = 0;
  const calls = /\bkit(Merge|Cut)\s*\(\s*context\s*,/g;
  let match;
  while ((match = calls.exec(text))) {
    const open = match.index + match[0].indexOf("(");
    const parsed = callArguments(text, open);
    if (!parsed) continue;
    const { args, end } = parsed;
    const opName = args[1]?.match(PLAIN_ID)?.[1];
    if (!opName) continue;
    let newArgs = null;
    if (match[1] === "Merge" && args.length === 3) {
      const listText = args[2].trim();
      if (!listText.startsWith("[") || !listText.endsWith("]")) continue;
      const inner = callArguments(`(${listText.slice(1, -1)})`, 0)?.args || [];
      const names = inner.map(item => item.match(PLAIN_ID)?.[1] || null);
      if (!names[0]) continue;
      const survivor = resolve(names[0]);
      const items = [];
      const seen = new Set();
      inner.forEach((item, k) => {
        if (!names[k]) { items.push(item.trim()); return; }
        const name = resolve(names[k]);
        if (seen.has(name)) return;
        seen.add(name);
        items.push(`id + "${name}"`);
        if (name !== survivor) absorbed.set(name, survivor);
      });
      absorbed.set(opName, survivor);
      const changed = items.length >= 2 && items.join("|") !== inner.map(item => item.trim()).join("|");
      if (changed) newArgs = [args[0], args[1], ` [${items.join(", ")}]`];
    } else if (match[1] === "Cut" && args.length === 4) {
      const target = args[2].match(PLAIN_ID)?.[1];
      if (!target) continue;
      const resolved = resolve(target);
      absorbed.set(opName, resolved); // the cut keeps the target's id
      if (resolved !== target) newArgs = [args[0], args[1], ` id + "${resolved}"`, args[3]];
    }
    if (newArgs) {
      fixed += 1;
      out += text.slice(last, open) + `(${newArgs.join(",")})`;
      last = end + 1;
    }
    calls.lastIndex = end + 1;
  }
  return { code: out + text.slice(last), fixed };
}

/**
 * Fillets and chamfers are finishing touches: one that cannot be made (radius too big for
 * the edge, edge query empty) is skipped instead of failing the whole part. Wraps every
 * opFillet / opChamfer statement in `try silent { }` (FeatureScript; both test builders run it).
 */
export function guardFinishingOps(source) {
  const text = String(source || "");
  let out = "";
  let last = 0;
  const statements = /^([ \t]*)(opFillet|opChamfer)\s*\(/gm;
  let match;
  while ((match = statements.exec(text))) {
    const start = match.index;
    if (/\btry(\s+silent)?\s*\{\s*$/.test(text.slice(Math.max(0, start - 60), start))) continue;
    const open = start + match[0].length - 1;
    const parsed = callArguments(text, open);
    if (!parsed) continue;
    let end = parsed.end + 1;
    while (end < text.length && (text[end] === " " || text[end] === "\t")) end += 1;
    if (text[end] !== ";") continue;
    end += 1;
    const indent = match[1];
    const statement = text.slice(start + indent.length, end).replace(/\r?\n/g, "\n    ");
    out += `${text.slice(last, start)}${indent}try silent\n${indent}{\n${indent}    ${statement}\n${indent}}`;
    last = end;
    statements.lastIndex = end;
  }
  return out + text.slice(last);
}

/**
 * Joins every solid the feature made into one at the very end (pieces that overlap or touch
 * merge; pieces that float apart stay separate and are still reported). For parts that came
 * out as a body plus unmerged handles, ribs or feet. Returns the code unchanged when there is
 * no defineFeature or it already ends with this merge.
 */
export function appendAutoMerge(source) {
  const text = String(source || "");
  if (/id \+ "autoMerge"/.test(text)) return text;
  const head = /\bdefineFeature\s*\(/.exec(text);
  if (!head) return text;
  const parsed = callArguments(text, head.index + head[0].length - 1);
  if (!parsed) return text;
  const bodyEnd = text.lastIndexOf("}", parsed.end);
  if (bodyEnd < 0) return text;
  const merge = [
    "        // Join every solid this feature made into one part (pieces that do not touch stay separate).",
    "        try silent",
    "        {",
    "            opBoolean(context, id + \"autoMerge\", { \"tools\" : qBodyType(qCreatedBy(id, EntityType.BODY), BodyType.SOLID), \"operationType\" : BooleanOperationType.UNION });",
    "        }",
    "    ",
  ].join("\n");
  const before = text.slice(0, bodyEnd).replace(/[ \t]*$/, "");
  return `${before}${before.endsWith("\n") ? "" : "\n"}${merge}${text.slice(bodyEnd)}`;
}

/**
 * Deletes every solid except the largest at the end of the feature: for parts whose only
 * problem is a few tiny fragments floating loose (pieces of a union that never touched). The
 * caller decides when that is safe (the fragments are a small share of the volume).
 */
export function appendKeepLargest(source) {
  const text = String(source || "");
  if (/id \+ "dropLoose"/.test(text)) return text;
  const head = /\bdefineFeature\s*\(/.exec(text);
  if (!head) return text;
  const parsed = callArguments(text, head.index + head[0].length - 1);
  if (!parsed) return text;
  const bodyEnd = text.lastIndexOf("}", parsed.end);
  if (bodyEnd < 0) return text;
  const solids = "qBodyType(qCreatedBy(id, EntityType.BODY), BodyType.SOLID)";
  const drop = [
    "        // Remove small loose fragments that never touched the main body.",
    "        try silent",
    "        {",
    `            opDeleteBodies(context, id + "dropLoose", { "entities" : qSubtraction(${solids}, qLargest(${solids})) });`,
    "        }",
    "    ",
  ].join("\n");
  const before = text.slice(0, bodyEnd).replace(/[ \t]*$/, "");
  return `${before}${before.endsWith("\n") ? "" : "\n"}${drop}${text.slice(bodyEnd)}`;
}

/**
 * kitBox/kitCylinder take the BOTTOM z, but models often pass the piece's center height,
 * writing it from the piece's own height: "outerHeight / 2", "wall + innerH / 2". Those forms can
 * only mean the center, so they become the bottom: H/2 -> 0, A + H/2 -> A (a toothbrush holder's
 * wall and tabs floated half their height up). "A - H/2" is left alone: it is just as often a
 * correct bottom worked out from a center ("handleCenterZ - handleLength / 2").
 * Returns { code, fixed }.
 */
export function autoFixCenterZ(source) {
  const text = String(source || "");
  let out = "";
  let last = 0;
  let fixed = 0;
  const calls = /\bkit(Box|Cylinder)\s*\(\s*context\s*,/g;
  let match;
  while ((match = calls.exec(text))) {
    const open = match.index + match[0].indexOf("(");
    const parsed = callArguments(text, open);
    if (!parsed) continue;
    const { args, end } = parsed;
    calls.lastIndex = end + 1;
    const heightIndex = match[1] === "Box" ? 8 : 7;
    if (args.length !== heightIndex + 1) continue;
    const squash = s => s.replace(/\s+/g, "");
    const height = squash(args[heightIndex]);
    const z = squash(args[5]);
    if (!height || !/^[\w.()*]+$/.test(height)) continue;
    const half = [`${height}/2`, `(${height})/2`, `${height}*0.5`, `0.5*${height}`, `${height}/2.0`];
    const withoutHalf = (squashed, raw) => {
      if (half.includes(squashed)) return "0";
      for (const h of half) {
        if (squashed.endsWith(`+${h}`) && squashed.length > h.length + 1) return raw.trim().replace(new RegExp(`\\s*\\+\\s*${h.split("").map(ch => ch.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("\\s*")}\\s*$`), "");
      }
      return null;
    };
    let bottom = withoutHalf(z, args[5]);
    // The center kept in a variable first: var torsoZ = top + torsoHeight / 2; kitCylinder(..., torsoZ, r, torsoHeight)
    // (a statue's torso floated half its height above the pedestal and swallowed the head).
    if (bottom === null && /^\w+$/.test(z)) {
      const defs = [...text.slice(0, match.index).matchAll(new RegExp(`\\bvar\\s+${z}\\s*=\\s*([^;]+);`, "g"))];
      const def = defs[defs.length - 1];
      const fromVar = def && withoutHalf(squash(def[1]), def[1]);
      if (fromVar !== null && fromVar !== undefined) bottom = fromVar === "0" ? "0" : `(${fromVar})`;
    }
    if (bottom === null || squash(bottom) === z) continue;
    const next = [...args];
    next[5] = ` ${bottom}`;
    out += text.slice(last, open) + `(${next.join(",")})`;
    last = end + 1;
    fixed += 1;
  }
  return { code: out + text.slice(last), fixed };
}

// A body named as a cutter: the name ENDS in a cutter word ("backSlotRaw", "hole3", "ventCut"),
// so "holeBoss" (a boss around a hole) is not one.
const CUTTER_NAME = /(?:^|[a-z0-9])(?:cut|cutter|tool|hole|slot|pocket|vent|groove|notch|bore|opening|recess|window|keyway)(?:raw)?\d*$|^(?:cut|hole|slot|pocket|vent|groove|notch|bore|opening|recess)(?:raw)?\d*$/i;

/**
 * Cutters the code makes but never uses: subtract them from the rest of the part. Happens when
 * the AI's answer is cut off right after it made a cutter (a phone stand's cable slot was left
 * standing as a second solid) or when it simply forgets the cut. Only bodies whose names end in
 * a cutter word and that are never mentioned again count. Returns { code, cutters }.
 */
export function autoCutOrphanCutters(source) {
  const text = String(source || "");
  const made = [...text.matchAll(/\b(?:kitBox|kitCylinder|kitRod|kitSphere|kitBallAt|fCylinder|fCuboid|opExtrude|opRevolve)\s*\(\s*context\s*,\s*id\s*\+\s*"(\w+)"/g)];
  const orphans = [];
  for (const m of made) {
    const name = m[1];
    if (!CUTTER_NAME.test(name) || orphans.includes(name)) continue;
    const mentions = text.split(new RegExp(`id\\s*\\+\\s*"${name}"`)).length - 1;
    if (mentions === 1) orphans.push(name);
  }
  if (!orphans.length) return { code: text, cutters: [] };
  const head = /\bdefineFeature\s*\(/.exec(text);
  if (!head) return { code: text, cutters: [] };
  const parsed = callArguments(text, head.index + head[0].length - 1);
  if (!parsed) return { code: text, cutters: [] };
  const bodyEnd = text.lastIndexOf("}", parsed.end);
  if (bodyEnd < 0) return { code: text, cutters: [] };
  const tools = `qUnion([${orphans.map(name => `qCreatedBy(id + "${name}", EntityType.BODY)`).join(", ")}])`;
  const cut = [
    `        // Cutters made but never used (${orphans.join(", ")}): remove them from the part.`,
    "        try silent",
    "        {",
    `            opBoolean(context, id + "orphanCut", { "tools" : ${tools}, "targets" : qSubtraction(qBodyType(qCreatedBy(id, EntityType.BODY), BodyType.SOLID), ${tools}), "operationType" : BooleanOperationType.SUBTRACTION });`,
    "        }",
    "    ",
  ].join("\n");
  const before = text.slice(0, bodyEnd).replace(/[ \t]*$/, "");
  return { code: `${before}${before.endsWith("\n") ? "" : "\n"}${cut}${text.slice(bodyEnd)}`, cutters: orphans };
}

const KIT_CALL =/\bkit(?:Box|Cylinder|Rod|Sphere|BallAt|Merge|Cut|Point|Len)\s*\(/;

function closingParen(text, open) {
  let depth = 0;
  for (let i = open; i < text.length; i += 1) {
    if (text[i] === '"') {
      i = text.indexOf('"', i + 1);
      if (i < 0) return -1;
    } else if (text[i] === "(") depth += 1;
    else if (text[i] === ")" && --depth === 0) return i;
  }
  return -1;
}

// opPattern copies a seed body; the seed itself stays a separate solid. A kitMerge that lists
// the pattern (id + "spokePattern") but not its seed (id + "spoke0") leaves the seed loose,
// so the seed is added to the list.
function addPatternSeeds(text, mergeArgs) {
  const listed = new Set([...mergeArgs.matchAll(/\bid\s*\+\s*"(\w+)"/g)].map(m => m[1]));
  const seeds = [];
  for (const name of listed) {
    const pattern = text.match(new RegExp(`\\bopPattern\\s*\\(\\s*context\\s*,\\s*id\\s*\\+\\s*"${name}"\\s*,\\s*\\{[^;]*?"entities"\\s*:\\s*qCreatedBy\\s*\\(\\s*id\\s*\\+\\s*"(\\w+)"\\s*,\\s*EntityType\\.BODY\\s*\\)`));
    if (pattern && !listed.has(pattern[1]) && !seeds.includes(pattern[1])) seeds.push(pattern[1]);
  }
  if (!seeds.length) return mergeArgs;
  return mergeArgs.replace(/\]\s*$/, match => `, ${seeds.map(seed => `id + "${seed}"`).join(", ")}${match}`);
}

/**
 * kitCut leaves the cut body under the TARGET's id and kitMerge leaves the solid under the
 * FIRST id, but models often refer to the operation's own id afterwards:
 *     kitCut(context, id + "rim", id + "rimOuter", [id + "rimInner"]);
 *     kitMerge(context, id + "wheel", [id + "rim", ...]);     // id + "rim" names no body
 * The piece then silently drops out of the merge (a spoked wheel came out as 9 loose pieces).
 * This points every later kit argument and qCreatedBy(..., EntityType.BODY) at the real id.
 */
// opTransform moves an existing body: the body keeps the id it was made under, and the
// transform's own id names nothing. A later kitMerge([..., id + "armMoved"]) silently dropped
// the arm (an L bracket came out as two separate bars). Later references to the transform's id
// are pointed at the body it moved; no other operation can share that id.
function resolveTransformIds(source) {
  const call = /\bopTransform\s*\(\s*context\s*,\s*id\s*\+\s*"(\w+)"\s*,\s*\{[^;]*?"bodies"\s*:\s*qCreatedBy\s*\(\s*id\s*\+\s*"(\w+)"\s*,\s*EntityType\.BODY\s*\)/g;
  let text = source;
  let renamed = 0;
  let match;
  while ((match = call.exec(text))) {
    const [, moved, body] = match;
    if (moved === body) continue;
    const end = match.index + match[0].length;
    const tail = text.slice(end);
    const fixed = tail.replace(new RegExp(`\\bid\\s*\\+\\s*"${moved}"`, "g"), `id + "${body}"`);
    if (fixed !== tail) renamed += 1;
    text = text.slice(0, end) + fixed;
  }
  return { text, renamed };
}

// The same forgotten pattern seed as in addPatternSeeds, reached through a raw opBoolean: the
// "tools" list names the pattern's copies but not the body they were copied from, which then
// stays behind as a loose piece (a wheel's first spoke, or a hole cutter left in the part).
function addPatternSeedsToBooleans(source) {
  let renamed = 0;
  const text = source.replace(/\bopBoolean\s*\(\s*context\s*,[^{]*\{[^;]*?\}\s*\)\s*;/g, call => {
    let fixed = call;
    for (const [entry, name] of call.matchAll(/\bqCreatedBy\s*\(\s*id\s*\+\s*"(\w+)"\s*,\s*EntityType\.BODY\s*\)/g)) {
      const pattern = source.match(new RegExp(`\\bopPattern\\s*\\(\\s*context\\s*,\\s*id\\s*\\+\\s*"${name}"\\s*,\\s*\\{[^;]*?"entities"\\s*:\\s*qCreatedBy\\s*\\(\\s*id\\s*\\+\\s*"(\\w+)"\\s*,\\s*EntityType\\.BODY\\s*\\)`));
      if (!pattern || new RegExp(`id\\s*\\+\\s*"${pattern[1]}"`).test(fixed)) continue;
      // Only inside a list, where an extra entry is valid.
      if (!/qUnion\s*\(\s*\[/.test(call)) continue;
      fixed = fixed.replace(entry, `${entry}, qCreatedBy(id + "${pattern[1]}", EntityType.BODY)`);
      renamed += 1;
    }
    return fixed;
  });
  return { text, renamed };
}

export function resolveKitIds(code) {
  const moved = resolveTransformIds(String(code || ""));
  const seeded = addPatternSeedsToBooleans(moved.text);
  const result = resolveKitNames(seeded.text);
  return { code: result.code, renamed: result.renamed + moved.renamed + seeded.renamed };
}

function resolveKitNames(code) {
  const text = String(code || "");
  const header = /\bkit(Cut|Merge)\s*\(\s*context\s*,\s*id\s*\+\s*"(\w+)"\s*,/g;
  const alias = {};
  const resolve = name => {
    const seen = new Set();
    while (alias[name] && !seen.has(name)) {
      seen.add(name);
      name = alias[name];
    }
    return name;
  };
  const renameIds = segment => segment.replace(/\bid\s*\+\s*"(\w+)"/g, (ref, name) => (resolve(name) !== name ? `id + "${resolve(name)}"` : ref));
  const renameBodyQueries = segment => segment.replace(
    /\bqCreatedBy\s*\(\s*id\s*\+\s*"(\w+)"\s*,\s*EntityType\.BODY\s*\)/g,
    (ref, name) => (resolve(name) !== name ? `qCreatedBy(id + "${resolve(name)}", EntityType.BODY)` : ref),
  );
  let out = "";
  let last = 0;
  let renamed = 0;
  let match;
  while ((match = header.exec(text))) {
    const close = closingParen(text, text.indexOf("(", match.index));
    if (close < 0) break;
    const argsStart = match.index + match[0].length;
    const args = text.slice(argsStart, close);
    let fixedArgs = renameIds(args);
    if (match[1] === "Merge") fixedArgs = addPatternSeeds(text, fixedArgs);
    if (fixedArgs !== args) renamed += 1;
    out += renameBodyQueries(text.slice(last, argsStart)) + fixedArgs;
    last = close;
    header.lastIndex = close;
    // What the operation's own id should mean from here on.
    const ids = [...fixedArgs.matchAll(/\bid\s*\+\s*"(\w+)"/g)].map(m => m[1]);
    if (ids.length && ids[0] !== match[2]) alias[match[2]] = ids[0];
  }
  if (!last) return { code: text, renamed: 0 };
  const tail = text.slice(last);
  const fixedTail = renameBodyQueries(tail);
  if (fixedTail !== tail) renamed += 1;
  return { code: out + fixedTail, renamed };
}

/** Appends the kit source (after the import line) to code that calls it; idempotent. */
/** Splits "a, f(b, c), [d, e]" at its top-level commas. */
function splitTopLevel(text) {
  const parts = [];
  let depth = 0, start = 0, quote = null;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quote) { if (ch === quote && text[i - 1] !== "\\") quote = null; continue; }
    if (ch === '"' || ch === "'") quote = ch;
    else if ("([{".includes(ch)) depth++;
    else if (")]}".includes(ch)) depth--;
    else if (ch === "," && depth === 0) { parts.push(text.slice(start, i)); start = i + 1; }
  }
  parts.push(text.slice(start));
  return parts.map(part => part.trim()).filter(Boolean);
}

/**
 * fSphere(context, id + "head", { "center" : p, "radius" : r }) fails in Onshape (its center must
 * be a vertex Query, and the AI always passes a point): rewritten to the kit's revolved ball.
 */
export function rewriteFSphere(code) {
  const text = String(code || "");
  if (!/\bfSphere\s*\(/.test(text) || !/\bskPlane\b/.test(text)) return text;
  return text.replace(/\bfSphere\s*\(\s*context\s*,\s*([^,{}]+?)\s*,\s*\{([^{}]*(?:\([^()]*(?:\([^()]*\)[^()]*)*\)[^{}]*)*)\}\s*\)/g, (whole, idExpr, body) => {
    const fields = {};
    for (const entry of splitTopLevel(body)) {
      const m = entry.match(/^"(\w+)"\s*:\s*([\s\S]+)$/);
      if (m) fields[m[1]] = m[2].trim();
    }
    if (!fields.center || !fields.radius) return whole;
    return `kitBallAt(context, ${idExpr}, skPlane, ${fields.center}, ${fields.radius})`;
  });
}

export function ensurePartKit(code) {
  const text = String(code || "");
  if (!KIT_CALL.test(text) || /\bfunction\s+kitLen\s*\(/.test(text)) return text;
  // Drop any helper the model wrote itself under a kit name, then add the tested ones.
  const importLine = text.match(/^import\s*\([^)]*\)\s*;[ \t]*\r?\n/m);
  if (!importLine) return `${text.trimEnd()}\n\n${PART_KIT_SOURCE}`;
  const at = importLine.index + importLine[0].length;
  return `${text.slice(0, at)}\n${PART_KIT_SOURCE}\n${text.slice(at)}`;
}
