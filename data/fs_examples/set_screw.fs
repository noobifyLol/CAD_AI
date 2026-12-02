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

annotation { "Feature Type Name" : "Set Screw" }
export const setScrewExample = defineFeature(function(context is Context, id is Id, definition is map)
    precondition
    {
        annotation { "Name" : "Plane", "Filter" : GeometryType.PLANE, "MaxNumberOfPicks" : 1 }
        definition.location is Query;

        annotation { "Name" : "Length" }
        isLength(definition.length, { (inch) : [0.2, 0.5, 2] } as LengthBoundSpec);
        annotation { "Name" : "Radius" }
        isLength(definition.radius, { (inch) : [0.05, 0.12, 0.4] } as LengthBoundSpec);
        annotation { "Name" : "Thread Rings" }
        isInteger(definition.threadCount, { (unitless) : [4, 10, 20] } as IntegerBoundSpec);
    }
    {
        var skPlane = isQueryEmpty(context, definition.location)
            ? plane(WORLD_ORIGIN, Z_DIRECTION)
            : evPlane(context, { "face" : definition.location });
        var L = definition.length;
        var R = min(definition.radius, L * 0.6);
        var n = definition.threadCount;
        var profile = [[0 * inch, L], [0 * inch, R * 0.18], [R * 0.4, 0 * inch], [R * 0.7, L * 0.06]];
        for (var i = 0; i < n; i += 1)
        {
            var step = L * 0.86 / n;
            profile = append(profile, [R * 0.86, L * 0.08 + step * i]);
            profile = append(profile, [R, L * 0.08 + step * (i + 0.5)]);
        }
        profile = concatenateArrays([profile, [[R * 0.86, L * 0.95], [R * 0.75, L]]]);
        turned(context, id + "screw", skPlane, 0, 0, profile);
        var hex = [];
        for (var i = 0; i < 6; i += 1)
        {
            hex = append(hex, [R * 0.5 * cos(i * 60 * degree), R * 0.5 * sin(i * 60 * degree)]);
        }
        slab(context, id + "socket", skPlane, hex, L * 0.55, L);
        kitCut(context, id + "drive", id + "screw", [id + "socket"]);
    });
