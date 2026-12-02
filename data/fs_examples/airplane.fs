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

annotation { "Feature Type Name" : "Airplane" }
export const airplaneExample = defineFeature(function(context is Context, id is Id, definition is map)
    precondition
    {
        annotation { "Name" : "Plane", "Filter" : GeometryType.PLANE, "MaxNumberOfPicks" : 1 }
        definition.location is Query;

        annotation { "Name" : "Length" }
        isLength(definition.length, { (inch) : [4, 10, 30] } as LengthBoundSpec);
        annotation { "Name" : "Wingspan" }
        isLength(definition.width, { (inch) : [4, 11, 32] } as LengthBoundSpec);
    }
    {
        var skPlane = isQueryEmpty(context, definition.location)
            ? plane(WORLD_ORIGIN, Z_DIRECTION)
            : evPlane(context, { "face" : definition.location });
        var L = definition.length;
        var S = definition.width;
        var r = L * 0.055;
        var nose = plane(kitPoint(skPlane, 0, L / 2, 0), cross(skPlane.normal, skPlane.x) * -1, skPlane.x);
        turned(context, id + "body", nose, 0, 0, [[0 * inch, 0 * inch], [r * 0.5, L * 0.012], [r * 0.85, L * 0.045], [r, L * 0.1], [r, L * 0.68], [r * 0.7, L * 0.86], [r * 0.25, L], [0 * inch, L]]);
        var pieces = [id + "body"];
        for (var i = -1; i <= 1; i += 2)
        {
            slab(context, id + ("wing" ~ i), skPlane, [[0 * inch, L * 0.14], [i * S / 2, -L * 0.1], [i * S / 2, -L * 0.15], [0 * inch, -L * 0.07]], -r * 0.5, r * 0.28);
            slab(context, id + ("tail" ~ i), skPlane, [[0 * inch, -L * 0.36], [i * S * 0.17, -L * 0.45], [i * S * 0.17, -L * 0.49], [0 * inch, -L * 0.48]], r * 0.05, r * 0.2);
            kitRod(context, id + ("engine" ~ i), skPlane, i * S * 0.18, L * 0.09, -r * 0.62, i * S * 0.18, -L * 0.04, -r * 0.62, r * 0.42);
            pieces = concatenateArrays([pieces, [id + ("wing" ~ i), id + ("tail" ~ i), id + ("engine" ~ i)]]);
        }
        var side = plane(skPlane.origin, skPlane.normal, cross(skPlane.normal, skPlane.x));
        prism(context, id + "fin", side, [[-L * 0.34, 0 * inch], [-L * 0.45, r * 3.4], [-L * 0.5, r * 3.4], [-L * 0.48, 0 * inch]], -r * 0.12, r * 0.24);
        pieces = append(pieces, id + "fin");
        kitMerge(context, id + "join", pieces);
    });
