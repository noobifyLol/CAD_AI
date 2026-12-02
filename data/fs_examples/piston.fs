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

annotation { "Feature Type Name" : "Piston" }
export const pistonExample = defineFeature(function(context is Context, id is Id, definition is map)
    precondition
    {
        annotation { "Name" : "Plane", "Filter" : GeometryType.PLANE, "MaxNumberOfPicks" : 1 }
        definition.location is Query;

        annotation { "Name" : "Radius" }
        isLength(definition.radius, { (inch) : [0.6, 1.6, 4] } as LengthBoundSpec);
        annotation { "Name" : "Height" }
        isLength(definition.height, { (inch) : [1, 2.6, 6] } as LengthBoundSpec);
        annotation { "Name" : "Pin Radius" }
        isLength(definition.pinRadius, { (inch) : [0.15, 0.35, 0.5] } as LengthBoundSpec);
    }
    {
        var skPlane = isQueryEmpty(context, definition.location)
            ? plane(WORLD_ORIGIN, Z_DIRECTION)
            : evPlane(context, { "face" : definition.location });
        var R = definition.radius;
        var h = definition.height;
        var p = min(definition.pinRadius, min(R, h) * 0.22);
        var g = h * 0.035;
        var d = R * 0.06;
        var profile = [[0 * inch, h * 0.82], [R * 0.72, h * 0.76], [R * 0.8, h * 0.6], [R * 0.82, 0 * inch], [R, 0 * inch]];
        for (var i = 0; i < 3; i += 1)
        {
            var z = h * (0.7 + 0.08 * i);
            profile = concatenateArrays([profile, [[R, z], [R - d, z], [R - d, z + g], [R, z + g]]]);
        }
        profile = concatenateArrays([profile, [[R, h * 0.98], [R * 0.97, h], [R * 0.6, h], [R * 0.5, h * 0.95], [0 * inch, h * 0.95]]]);
        turned(context, id + "skirt", skPlane, 0, 0, profile);
        kitRod(context, id + "bossL", skPlane, -R * 0.9, 0, h * 0.4, -R * 0.4, 0, h * 0.4, p * 1.6);
        kitRod(context, id + "bossR", skPlane, R * 0.4, 0, h * 0.4, R * 0.9, 0, h * 0.4, p * 1.6);
        kitMerge(context, id + "join", [id + "skirt", id + "bossL", id + "bossR"]);
        kitRod(context, id + "pin", skPlane, -2 * R, 0, h * 0.4, 2 * R, 0, h * 0.4, p);
        kitCylinder(context, id + "valveL", skPlane, -R * 0.45, R * 0.4, h * 0.97, R * 0.3, h);
        kitCylinder(context, id + "valveR", skPlane, R * 0.45, R * 0.4, h * 0.97, R * 0.3, h);
        kitCut(context, id + "holes", id + "skirt", [id + "pin", id + "valveL", id + "valveR"]);
    });
