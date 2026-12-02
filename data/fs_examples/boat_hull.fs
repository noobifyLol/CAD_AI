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

annotation { "Feature Type Name" : "Boat Hull" }
export const boatHullExample = defineFeature(function(context is Context, id is Id, definition is map)
    precondition
    {
        annotation { "Name" : "Plane", "Filter" : GeometryType.PLANE, "MaxNumberOfPicks" : 1 }
        definition.location is Query;

        annotation { "Name" : "Length" }
        isLength(definition.length, { (inch) : [4, 12, 60] } as LengthBoundSpec);
        annotation { "Name" : "Width" }
        isLength(definition.width, { (inch) : [1.5, 4, 16] } as LengthBoundSpec);
        annotation { "Name" : "Height" }
        isLength(definition.height, { (inch) : [0.6, 1.6, 6] } as LengthBoundSpec);
    }
    {
        var skPlane = isQueryEmpty(context, definition.location)
            ? plane(WORLD_ORIGIN, Z_DIRECTION)
            : evPlane(context, { "face" : definition.location });
        var L = definition.length;
        var w = definition.width;
        var h = definition.height;
        var plan = [[0 * inch, L / 2]];
        var inside = [[0 * inch, L * 0.43]];
        for (var i = 1; i <= 8; i += 1)
        {
            plan = append(plan, [w / 2 * sin(i * 11.25 * degree), L / 2 - L * 0.6 * (1 - cos(i * 11.25 * degree))]);
            inside = append(inside, [w * 0.45 * sin(i * 11.25 * degree), L * 0.43 - L * 0.53 * (1 - cos(i * 11.25 * degree))]);
        }
        plan = concatenateArrays([plan, [[w * 0.42, -L / 2], [-w * 0.42, -L / 2]]]);
        inside = concatenateArrays([inside, [[w * 0.37, -L * 0.46], [-w * 0.37, -L * 0.46]]]);
        for (var i = 8; i >= 1; i -= 1)
        {
            plan = append(plan, [-w / 2 * sin(i * 11.25 * degree), L / 2 - L * 0.6 * (1 - cos(i * 11.25 * degree))]);
            inside = append(inside, [-w * 0.45 * sin(i * 11.25 * degree), L * 0.43 - L * 0.53 * (1 - cos(i * 11.25 * degree))]);
        }
        slab(context, id + "plan", skPlane, plan, 0 * inch, h);
        prism(context, id + "section", skPlane, [[0 * inch, 0 * inch], [w * 0.36, h * 0.3], [w * 0.51, h], [w * 0.51, 2 * h], [-w * 0.51, 2 * h], [-w * 0.51, h], [-w * 0.36, h * 0.3]], -L, 2 * L);
        opBoolean(context, id + "shape", { "tools" : qUnion([qCreatedBy(id + "plan", EntityType.BODY), qCreatedBy(id + "section", EntityType.BODY)]), "operationType" : BooleanOperationType.INTERSECTION });
        slab(context, id + "room", skPlane, inside, h * 0.38, 2 * h);
        opBoolean(context, id + "hollow", { "tools" : qCreatedBy(id + "room", EntityType.BODY), "targets" : qUnion([qCreatedBy(id + "plan", EntityType.BODY), qCreatedBy(id + "section", EntityType.BODY), qCreatedBy(id + "shape", EntityType.BODY)]), "operationType" : BooleanOperationType.SUBTRACTION });
        kitBox(context, id + "seatA", skPlane, 0, -L * 0.2, h * 0.7, w * 0.88, L * 0.07, h * 0.1);
        kitBox(context, id + "seatB", skPlane, 0, L * 0.08, h * 0.7, w * 0.88, L * 0.07, h * 0.1);
        opBoolean(context, id + "join", { "tools" : qUnion([qCreatedBy(id + "plan", EntityType.BODY), qCreatedBy(id + "section", EntityType.BODY), qCreatedBy(id + "shape", EntityType.BODY), qCreatedBy(id + "seatA", EntityType.BODY), qCreatedBy(id + "seatB", EntityType.BODY)]), "operationType" : BooleanOperationType.UNION });
    });
