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

// Solid of revolution about the vertical axis at (centerX, centerY); profile points are [radius, z].
function turned(context is Context, id is Id, skPlane is Plane, centerX, centerY, profile is array)
{
    var foot = kitPoint(skPlane, centerX, centerY, 0);
    var outline = newSketchOnPlane(context, id + "sk", { "sketchPlane" : plane(foot, cross(skPlane.x, skPlane.normal), skPlane.x) });
    for (var i = 0; i < size(profile); i += 1)
    {
        var next = i + 1 == size(profile) ? 0 : i + 1;
        skLineSegment(outline, "edge" ~ i, { "start" : vector(profile[i][0], profile[i][1]), "end" : vector(profile[next][0], profile[next][1]) });
    }
    skSolve(outline);
    opRevolve(context, id + "body", { "entities" : qSketchRegion(id + "sk"), "axis" : line(foot, skPlane.normal), "angleForward" : 360 * degree });
    opDeleteBodies(context, id + "tidy", { "entities" : qCreatedBy(id + "sk", EntityType.BODY) });
}

annotation { "Feature Type Name" : "Desk Lamp" }
export const deskLampExample = defineFeature(function(context is Context, id is Id, definition is map)
    precondition
    {
        annotation { "Name" : "Plane", "Filter" : GeometryType.PLANE, "MaxNumberOfPicks" : 1 }
        definition.location is Query;

        annotation { "Name" : "Base Radius" }
        isLength(definition.baseRadius, { (inch) : [2, 3, 6] } as LengthBoundSpec);
        annotation { "Name" : "Post Height" }
        isLength(definition.height, { (inch) : [5, 10, 24] } as LengthBoundSpec);
        annotation { "Name" : "Arm Reach" }
        isLength(definition.armLength, { (inch) : [3, 6, 14] } as LengthBoundSpec);
        annotation { "Name" : "Shade Radius" }
        isLength(definition.shadeRadius, { (inch) : [1, 2.2, 5] } as LengthBoundSpec);
    }
    {
        var skPlane = isQueryEmpty(context, definition.location)
            ? plane(WORLD_ORIGIN, Z_DIRECTION)
            : evPlane(context, { "face" : definition.location });
        var R = definition.baseRadius;
        var h = definition.height;
        var a = definition.armLength;
        var s = definition.shadeRadius;
        var rod = 0.22 * inch;
        turned(context, id + "base", skPlane, 0, 0, [[0 * inch, 0 * inch], [R, 0 * inch], [R, 0.35 * inch], [R * 0.85, 0.6 * inch], [rod * 2, 0.75 * inch], [rod * 2, 1 * inch], [0 * inch, 1 * inch]]);
        kitCylinder(context, id + "post", skPlane, 0, 0, 0.5 * inch, rod, h);
        kitRod(context, id + "knuckle", skPlane, 0, -rod * 2, h + 0.4 * inch, 0, rod * 2, h + 0.4 * inch, rod * 1.8);
        kitRod(context, id + "arm", skPlane, 0, 0, h + 0.4 * inch, a, 0, h + 0.4 * inch + a * 0.5, rod);
        var top = h + 0.4 * inch + a * 0.5 + rod;
        turned(context, id + "shade", skPlane, a, 0, [[0 * inch, top], [s * 0.35, top], [s, top - s * 1.5], [s - 0.1 * inch, top - s * 1.5], [s * 0.35 - 0.06 * inch, top - 0.3 * inch], [0 * inch, top - 0.3 * inch]]);
        turned(context, id + "bulb", skPlane, a, 0, [[0 * inch, top - 0.2 * inch], [s * 0.15, top - 0.2 * inch], [s * 0.15, top - s * 0.6], [s * 0.35, top - s * 0.9], [s * 0.3, top - s * 1.15], [0 * inch, top - s * 1.25]]);
        kitMerge(context, id + "join", [id + "base", id + "post", id + "knuckle", id + "arm", id + "shade", id + "bulb"]);
    });
