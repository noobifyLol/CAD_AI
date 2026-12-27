// Test cases for scripts/plan_ops_check.mjs: Every plan operation and sketch entity, with the volume worked out by hand (inches).
const PI = Math.PI;
const n = { plane: null, entities: null, sketch: null, sketches: null, profileSketch: null, pathSketch: null, target: null, tools: null, value: null, count: null, direction: null, filterInnerLoops: null };
const e = { center: null, radius: null, corner1: null, corner2: null, firstVertex: null, sides: null, start: null, mid: null, end: null, points: null };
const P = (name, def) => ({ name, label: name, kind: "length", min: 0.001, default: def, max: 50 });
const I = (name, def) => ({ name, label: name, kind: "integer", min: 1, default: def, max: 50 });
const sk = (id, plane, ...entities) => ({ ...n, op: "sketch", id, plane, entities });
const rect = (id, c1, c2) => ({ ...e, type: "rectangle", id, corner1: c1, corner2: c2 });
const circ = (id, c, r) => ({ ...e, type: "circle", id, center: c, radius: r });
const line = (id, a, b) => ({ ...e, type: "line", id, start: a, end: b });
const arc = (id, a, m, b) => ({ ...e, type: "arc", id, start: a, mid: m, end: b });
const ext = (id, sketch, value, extra = {}) => ({ ...n, op: "extrude", id, sketch, value, ...extra });
const op = (o, id, fields) => ({ ...n, op: o, id, ...fields });
const plan = (name, parameters, steps) => ({ featureName: name, featureLabel: name, reasoning: "ops test", parameters, steps });

// Rounded box (all edges filleted r): Minkowski sum of the inner box with a ball.
const roundedBox = (a, b, c, r) => { const [x, y, z] = [a - 2 * r, b - 2 * r, c - 2 * r]; return x * y * z + 2 * r * (x * y + y * z + x * z) + PI * r * r * (x + y + z) + 4 / 3 * PI * r ** 3; };
const chamferBox = (a, b, c, d) => a * b * c - 2 * d * d * (a + b + c) + 8 * (2 / 3) * d ** 3 * 1.5 / 1.5 * 1; // refined below

export const CASES = [
  { name: "extrudeRect", expect: 2 * 1 * 0.5, plan: plan("extrudeRect", [P("w", 2)], [sk("s", "base", rect("r", ["-w / 2", -0.5], ["w / 2", 0.5])), ext("b", "s", 0.5)]) },
  { name: "extrudeCircleOffCenter", expect: PI * 0.25 * 1, plan: plan("extrudeCircle", [P("r", 0.5)], [sk("s", "base", circ("c", [1, 0.5], "r")), ext("b", "s", 1)]) },
  { name: "extrudeHexagon", expect: 3 * Math.sqrt(3) / 2 * 1, plan: plan("extrudeHex", [P("h", 1)], [sk("s", "base", { ...e, type: "polygon", id: "p", center: [0, 0], firstVertex: [1, 0], sides: 6 }), ext("b", "s", "h")]) },
  { name: "extrudeLineArcD", expect: PI / 2 * 1, plan: plan("extrudeD", [P("h", 1)], [sk("s", "base", line("l", [-1, 0], [1, 0]), arc("a", [1, 0], [0, 1], [-1, 0])), ext("b", "s", "h")]) },
  { name: "extrudeTriangleLines", expect: 0.5 * 2 * 1 * 0.25, plan: plan("extrudeTri", [P("t", 0.25)], [sk("s", "base", line("l1", [0, 0], [2, 0]), line("l2", [2, 0], [0, 1]), line("l3", [0, 1], [0, 0])), ext("b", "s", "t")]) },
  { name: "extrudeRingInnerLoop", expect: PI * (1 - 0.25) * 1, plan: plan("extrudeRing", [P("h", 1)], [sk("s", "base", circ("o", [0, 0], 1), circ("i", [0, 0], 0.5)), ext("b", "s", "h", { filterInnerLoops: true })]) },
  { name: "extrudeOffsetPlane", expect: PI * 0.25 * 0.5, plan: plan("extrudeOffset", [P("z", 1)], [sk("s", "offset:z", circ("c", [0.5, 0], 0.5)), ext("b", "s", 0.5)]) },
  { name: "revolveCylinder", expect: PI * 1 * 2, plan: plan("revolveCyl", [P("h", 2)], [sk("s", "base", rect("r", [0, 0], [1, "h"])), op("revolve", "b", { sketch: "s" })]) },
  { name: "revolveTube", expect: PI * (1 - 0.25) * 2, plan: plan("revolveTube", [P("h", 2)], [sk("s", "base", rect("r", [0.5, 0], [1, "h"])), op("revolve", "b", { sketch: "s" })]) },
  { name: "revolveCone", expect: PI * 1 * 2 / 3, plan: plan("revolveCone", [P("h", 2)], [sk("s", "base", line("a", [0, 0], [1, 0]), line("b2", [1, 0], [0, "h"]), line("c", [0, "h"], [0, 0])), op("revolve", "b", { sketch: "s" })]) },
  { name: "loftSquares", expect: 2 / 3 * (4 + 1 + 2), plan: plan("loftSq", [P("h", 2)], [sk("s1", "base", rect("a", [-1, -1], [1, 1])), sk("s2", "offset:h", rect("b2", [-0.5, -0.5], [0.5, 0.5])), op("loft", "b", { sketches: ["s1", "s2"] })]) },
  { name: "loftCircles", expect: PI * 2 / 3 * (1 + 0.25 + 0.5), plan: plan("loftCirc", [P("h", 2)], [sk("s1", "base", circ("a", [0, 0], 1)), sk("s2", "offset:h", circ("b2", [0, 0], 0.5)), op("loft", "b", { sketches: ["s1", "s2"] })]) },
  { name: "sweepStraight", expect: PI * 0.0625 * 3, plan: plan("sweepLine", [P("len", 3)], [sk("path", "base", line("p", [0, 0], ["len", 0])), sk("prof", "vertical:0", circ("c", [0, 0], 0.25)), op("sweep", "b", { profileSketch: "prof", pathSketch: "path" })]) },
  { name: "sidePlateUpright", expect: 2 * 1.5 * 0.25, plan: plan("sidePlate", [P("t", 0.25)], [sk("s", "side:1", rect("r", [-1, 0], [1, 1.5])), ext("b", "s", "t")]) },
  { name: "frontPlateUpright", expect: 2 * 1.5 * 0.25, plan: plan("frontPlate", [P("t", 0.25)], [sk("s", "front:1", rect("r", [-1, 0], [1, 1.5])), ext("b", "s", "t")]) },
  { name: "frontPlateCornerFillet", expect: 2 * 1.5 * 0.25 - 4 * (1 - PI / 4) * 0.01 * 0.25, plan: plan("frontCorner", [P("t", 0.25), P("cornerRadius", 0.1)], [sk("s", "front:1", rect("r", [-1, 0], [1, 1.5])), ext("b", "s", "t"), op("fillet", "cornerFillet", { target: "b", value: "cornerRadius" })]) },
  { name: "sidePlateCornerChamfer", expect: 2 * 1.5 * 0.25 - 4 * 0.5 * 0.01 * 0.25, plan: plan("sideCorner", [P("t", 0.25), P("c", 0.1)], [sk("s", "side:1", rect("r", [-1, 0], [1, 1.5])), ext("b", "s", "t"), op("chamfer", "cornerChamfer", { target: "b", value: "c" })]) },
  { name: "frontPlateFilletTooBig", info: /only the corners were rounded/, expect: 2 * 1.5 * 0.25 - 4 * (1 - PI / 4) * 0.04 * 0.25, plan: plan("frontBig", [P("t", 0.25), P("r", 0.2)], [sk("s", "front:1", rect("r", [-1, 0], [1, 1.5])), ext("b", "s", "t"), op("fillet", "soften", { target: "b", value: "r" })]) },
  { name: "shellOpenTop", expect: 8 - 1.8 * 1.8 * 1.9, plan: plan("shellTop", [P("wall", 0.1)], [sk("s", "base", rect("r", [-1, -1], [1, 1])), ext("b", "s", 2), op("shell", "sh", { target: "b", value: "wall", direction: "top" })]) },
  { name: "shellOpenBottom", expect: 8 - 1.8 * 1.8 * 1.9, plan: plan("shellBottom", [P("wall", 0.1)], [sk("s", "base", rect("r", [-1, -1], [1, 1])), ext("b", "s", 2), op("shell", "sh", { target: "b", value: "wall", direction: "bottom" })]) },
  { name: "filletAllEdges", expect: roundedBox(2, 2, 1, 0.1), plan: plan("filletAll", [P("r", 0.1)], [sk("s", "base", rect("q", [-1, -1], [1, 1])), ext("b", "s", 1), op("fillet", "round", { target: "b", value: "r" })]) },
  { name: "filletCornerRadius", expect: 2 * 1 * 0.2 - 4 * (1 - PI / 4) * 0.15 ** 2 * 0.2, plan: plan("filletCorner", [P("cornerRadius", 0.15)], [sk("s", "base", rect("q", [-1, -0.5], [1, 0.5])), ext("b", "s", 0.2), op("fillet", "cornerFillet", { target: "b", value: "cornerRadius" })]) },
  { name: "filletTooBigFallsBackToCorners", info: /only the corners were rounded/, expect: 2 * 1 * 0.2 - 4 * (1 - PI / 4) * 0.15 ** 2 * 0.2, plan: plan("filletBig", [P("r", 0.15)], [sk("s", "base", rect("q", [-1, -0.5], [1, 0.5])), ext("b", "s", 0.2), op("fillet", "soften", { target: "b", value: "r" })]) },
  { name: "chamferAllEdges", expect: 2 * 2 * 1 - 2 * 0.01 * 5 + 16 / 3 * 0.001, plan: plan("chamferAll", [P("d", 0.1)], [sk("s", "base", rect("q", [-1, -1], [1, 1])), ext("b", "s", 1), op("chamfer", "bevel", { target: "b", value: "d" })]) },
  { name: "chamferCorners", expect: 2 * 1 * 0.2 - 4 * 0.5 * 0.15 ** 2 * 0.2, plan: plan("chamferCorner", [P("c", 0.15)], [sk("s", "base", rect("q", [-1, -0.5], [1, 0.5])), ext("b", "s", 0.2), op("chamfer", "cornerChamfer", { target: "b", value: "c" })]) },
  { name: "unionOverlap", expect: 2 * 1 * 1 + 1 * 1 * 1 - 0.5 * 1 * 1, plan: plan("unionBoxes", [P("h", 1)], [sk("s1", "base", rect("a", [0, 0], [2, 1])), ext("b1", "s1", "h"), sk("s2", "base", rect("b2", [1.5, 0], [2.5, 1])), ext("b2b", "s2", "h"), op("boolean_union", "join", { target: "b1", tools: ["b2b"] })]) },
  { name: "subtractThroughHole", expect: 2 * 2 * 0.5 - PI * 0.25 * 0.5, plan: plan("subtractHole", [P("t", 0.5)], [sk("s1", "base", rect("a", [-1, -1], [1, 1])), ext("plate", "s1", "t"), sk("s2", "offset:0 - 0.05", circ("h", [0.3, 0.2], 0.5)), ext("cut", "s2", "t + 0.1"), op("boolean_subtract", "drill", { target: "plate", tools: ["cut"] })]) },
  { name: "circularPatternPegs", expect: PI * 2.25 * 0.5 + 6 * PI * 0.04 * 0.5, plan: plan("circPegs", [P("discT", 0.5), I("count", 6)], [sk("s1", "base", circ("d", [0, 0], 1.5)), ext("disc", "s1", 0.5), sk("s2", "offset:0.4", circ("p", [1, 0], 0.2)), ext("peg", "s2", 0.6), op("circular_pattern", "ring", { target: "peg", count: "count" }), op("boolean_union", "join", { target: "disc", tools: ["ring"] })]) },
  { name: "circularPatternHoles", expect: PI * 2.25 * 0.5 - 5 * PI * 0.04 * 0.5, plan: plan("circHoles", [P("discT", 0.5), I("count", 5)], [sk("s1", "base", circ("d", [0, 0], 1.5)), ext("disc", "s1", 0.5), sk("s2", "offset:0 - 0.05", circ("p", [1, 0], 0.2)), ext("bolt", "s2", 0.6), op("circular_pattern", "boltRing", { target: "bolt", count: "count" }), op("boolean_subtract", "drill", { target: "disc", tools: ["boltRing"] })]) },
  { name: "linearPatternFinsX", expect: 3 * 1 * 0.25 + 4 * 0.1 * 1 * 0.5, plan: plan("linFins", [P("finT", 0.1), I("count", 4)], [sk("s1", "base", rect("b0", [0, 0], [3, 1])), ext("base", "s1", 0.25), sk("s2", "offset:0.2", rect("f", [0.2, 0], [0.3, 1])), ext("fin", "s2", 0.55), op("linear_pattern", "fins", { target: "fin", count: "count", value: 0.7, direction: "x" }), op("boolean_union", "join", { target: "base", tools: ["fins"] })]) },
  { name: "linearPatternY", expect: 3 * PI * 0.01 * 1, plan: plan("linY", [P("pinR", 0.1), I("count", 3)], [sk("s1", "base", circ("c", [0, 0], 0.1)), ext("pin", "s1", 1), op("linear_pattern", "pins", { target: "pin", count: "count", value: 0.5, direction: "y" })]) },
  { name: "splineProfile", expect: null, plan: plan("splineProfile", [P("h", 0.5)], [sk("s", "base", { ...e, type: "spline", id: "sp", points: [[0, 0], [1, 0.6], [2, 0]] }, line("l", [2, 0], [0, 0])), ext("b", "s", "h")]) },
  { name: "revolveSplineVase", expect: null, plan: plan("vase", [P("h", 3)], [sk("s", "base", line("ax", [0, 0], [0, "h"]), line("top", [0, "h"], [0.6, "h"]), { ...e, type: "spline", id: "wall", points: [[0.6, "h"], [1.1, 1.5], [0.8, 0]] }, line("bot", [0.8, 0], [0, 0])), op("revolve", "b", { sketch: "s" })]) },
];
