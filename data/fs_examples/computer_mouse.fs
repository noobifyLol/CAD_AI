FeatureScript 2931;
import(path : "onshape/std/geometry.fs", version : "2931.0");

// ── Part kit ────────────────────────────────────────────────────────────────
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

// Outline of [x, z] points (seen from the front) extruded toward the back, from startY by depth.
function prism(context is Context, id is Id, skPlane is Plane, points is array, startY, depth)
{
    var back = cross(skPlane.normal, skPlane.x);
    var outline = newSketchOnPlane(context, id + "sk", { "sketchPlane" : plane(kitPoint(skPlane, 0, startY, 0), back * -1, skPlane.x) });
    for (var i = 0; i < size(points); i += 1)
    {
        var next = i + 1 == size(points) ? 0 : i + 1;
        skLineSegment(outline, "edge" ~ i, { "start" : vector(points[i][0], points[i][1]), "end" : vector(points[next][0], points[next][1]) });
    }
    skSolve(outline);
    opExtrude(context, id + "body", { "entities" : qSketchRegion(id + "sk"), "direction" : back, "endBound" : BoundingType.BLIND, "endDepth" : depth });
    opDeleteBodies(context, id + "tidy", { "entities" : qCreatedBy(id + "sk", EntityType.BODY) });
}

// Outline of [x, y] points (seen from above) extruded up, from bottomZ by height.
function slab(context is Context, id is Id, skPlane is Plane, points is array, bottomZ, height)
{
    var outline = newSketchOnPlane(context, id + "sk", { "sketchPlane" : plane(kitPoint(skPlane, 0, 0, bottomZ), skPlane.normal, skPlane.x) });
    for (var i = 0; i < size(points); i += 1)
    {
        var next = i + 1 == size(points) ? 0 : i + 1;
        skLineSegment(outline, "edge" ~ i, { "start" : vector(points[i][0], points[i][1]), "end" : vector(points[next][0], points[next][1]) });
    }
    skSolve(outline);
    opExtrude(context, id + "body", { "entities" : qSketchRegion(id + "sk"), "direction" : skPlane.normal, "endBound" : BoundingType.BLIND, "endDepth" : height });
    opDeleteBodies(context, id + "tidy", { "entities" : qCreatedBy(id + "sk", EntityType.BODY) });
}

annotation { "Feature Type Name" : "Computer Mouse" }
export const computerMouseExample = defineFeature(function(context is Context, id is Id, definition is map)
    precondition
    {
        annotation { "Name" : "Plane", "Filter" : GeometryType.PLANE, "MaxNumberOfPicks" : 1 }
        definition.location is Query;

        annotation { "Name" : "Width" }
        isLength(definition.width, { (inch) : [1.5, 2.4, 4] } as LengthBoundSpec);
        annotation { "Name" : "Length" }
        isLength(definition.length, { (inch) : [2.5, 4.4, 7] } as LengthBoundSpec);
        annotation { "Name" : "Height" }
        isLength(definition.height, { (inch) : [0.8, 1.5, 2.5] } as LengthBoundSpec);
    }
    {
        var skPlane = isQueryEmpty(context, definition.location)
            ? plane(WORLD_ORIGIN, Z_DIRECTION)
            : evPlane(context, { "face" : definition.location });
        var w = definition.width;
        var L = definition.length;
        var h = definition.height;
        var outline = [];
        for (var i = 0; i < 24; i += 1)
        {
            var a = i * 15 * degree;
            outline = append(outline, [w / 2 * cos(a) * (1 - 0.06 * sin(a)), L / 2 * sin(a)]);
        }
        slab(context, id + "plan", skPlane, outline, 0 * inch, h * 2);
        var side = plane(skPlane.origin, skPlane.normal, cross(skPlane.normal, skPlane.x));
        var arch = [[-L, 0 * inch], [L, 0 * inch], [L, h * 0.1]];
        for (var i = 0; i <= 12; i += 1)
        {
            var y = L / 2 - L * i / 12;
            arch = append(arch, [y, h * (0.35 + 0.65 * sin((10 + 160 * i / 12) * degree))]);
        }
        arch = append(arch, [-L, h * 0.1]);
        prism(context, id + "arch", side, arch, -w, 2 * w);
        opBoolean(context, id + "shape", { "tools" : qUnion([qCreatedBy(id + "plan", EntityType.BODY), qCreatedBy(id + "arch", EntityType.BODY)]), "operationType" : BooleanOperationType.INTERSECTION });
        kitBox(context, id + "split", skPlane, 0, L * 0.3, h * 0.55, w * 0.02, L * 0.5, h);
        kitBox(context, id + "across", skPlane, 0, L * 0.04, h * 0.8, w * 1.2, L * 0.012, h);
        kitBox(context, id + "wheelSlot", skPlane, 0, L * 0.24, h * 0.52, w * 0.12, L * 0.17, h);
        opBoolean(context, id + "buttons", { "tools" : qUnion([qCreatedBy(id + "split", EntityType.BODY), qCreatedBy(id + "across", EntityType.BODY), qCreatedBy(id + "wheelSlot", EntityType.BODY)]), "targets" : qUnion([qCreatedBy(id + "plan", EntityType.BODY), qCreatedBy(id + "arch", EntityType.BODY), qCreatedBy(id + "shape", EntityType.BODY)]), "operationType" : BooleanOperationType.SUBTRACTION });
        kitRod(context, id + "wheel", skPlane, -w * 0.09, L * 0.24, h * 0.62, w * 0.09, L * 0.24, h * 0.62, L * 0.065);
        kitRod(context, id + "cable", skPlane, 0, L * 0.42, h * 0.22, 0, L * 0.75, h * 0.22, w * 0.04);
        opBoolean(context, id + "join", { "tools" : qUnion([qCreatedBy(id + "plan", EntityType.BODY), qCreatedBy(id + "arch", EntityType.BODY), qCreatedBy(id + "shape", EntityType.BODY), qCreatedBy(id + "wheel", EntityType.BODY), qCreatedBy(id + "cable", EntityType.BODY)]), "operationType" : BooleanOperationType.UNION });
    });
