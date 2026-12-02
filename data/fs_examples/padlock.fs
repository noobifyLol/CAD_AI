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

annotation { "Feature Type Name" : "Padlock" }
export const padlockExample = defineFeature(function(context is Context, id is Id, definition is map)
    precondition
    {
        annotation { "Name" : "Plane", "Filter" : GeometryType.PLANE, "MaxNumberOfPicks" : 1 }
        definition.location is Query;

        annotation { "Name" : "Width" }
        isLength(definition.width, { (inch) : [0.8, 1.6, 4] } as LengthBoundSpec);
        annotation { "Name" : "Body Height" }
        isLength(definition.height, { (inch) : [0.7, 1.4, 4] } as LengthBoundSpec);
        annotation { "Name" : "Thickness" }
        isLength(definition.thickness, { (inch) : [0.4, 0.75, 1.5] } as LengthBoundSpec);
        annotation { "Name" : "Shackle Thickness" }
        isLength(definition.shackleRadius, { (inch) : [0.06, 0.14, 0.2] } as LengthBoundSpec);
    }
    {
        var skPlane = isQueryEmpty(context, definition.location)
            ? plane(WORLD_ORIGIN, Z_DIRECTION)
            : evPlane(context, { "face" : definition.location });
        var w = definition.width;
        var h = definition.height;
        var t = definition.thickness;
        var r = min(definition.shackleRadius, min(w * 0.13, t * 0.4));
        var c = min(w, h) * 0.12;
        prism(context, id + "body", skPlane, [[-w / 2 + c, 0 * inch], [w / 2 - c, 0 * inch], [w / 2, c], [w / 2, h - c], [w / 2 - c, h], [-w / 2 + c, h], [-w / 2, h - c], [-w / 2, c]], -t / 2, t);
        var s = w * 0.28;
        kitRod(context, id + "arch", skPlane, 0, -r, h + s, 0, r, h + s, s + r);
        kitRod(context, id + "archHole", skPlane, 0, -2 * r, h + s, 0, 2 * r, h + s, s - r);
        kitBox(context, id + "below", skPlane, 0, 0, h + s - 3 * w - r * 0.3, 4 * w, 4 * r, 3 * w);
        kitCut(context, id + "bend", id + "arch", [id + "archHole", id + "below"]);
        kitBox(context, id + "legL", skPlane, -s, 0, h - c, 2 * r, 2 * r, s + c + 0.02 * inch);
        kitBox(context, id + "legR", skPlane, s, 0, h - c, 2 * r, 2 * r, s + c + 0.02 * inch);
        kitMerge(context, id + "join", [id + "body", id + "legL", id + "legR", id + "arch"]);
        kitRod(context, id + "keyRound", skPlane, 0, -t, h * 0.5, 0, 0, h * 0.5, w * 0.08);
        kitBox(context, id + "keySlot", skPlane, 0, -t * 0.5, h * 0.24, w * 0.06, t, h * 0.26);
        kitCut(context, id + "keyhole", id + "body", [id + "keyRound"]);
        kitCut(context, id + "keyway", id + "body", [id + "keySlot"]);
    });
