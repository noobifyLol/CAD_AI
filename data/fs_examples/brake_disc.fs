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

annotation { "Feature Type Name" : "Brake Disc" }
export const brakeDiscExample = defineFeature(function(context is Context, id is Id, definition is map)
    precondition
    {
        annotation { "Name" : "Plane", "Filter" : GeometryType.PLANE, "MaxNumberOfPicks" : 1 }
        definition.location is Query;

        annotation { "Name" : "Radius" }
        isLength(definition.radius, { (inch) : [2, 5.5, 9] } as LengthBoundSpec);
        annotation { "Name" : "Ring Thickness" }
        isLength(definition.thickness, { (inch) : [0.2, 0.8, 1.5] } as LengthBoundSpec);
        annotation { "Name" : "Bolt Holes" }
        isInteger(definition.holeCount, { (unitless) : [3, 5, 8] } as IntegerBoundSpec);
    }
    {
        var skPlane = isQueryEmpty(context, definition.location)
            ? plane(WORLD_ORIGIN, Z_DIRECTION)
            : evPlane(context, { "face" : definition.location });
        var R = definition.radius;
        var t = definition.thickness;
        turned(context, id + "disc", skPlane, 0, 0, [[R * 0.2, t * 2], [R * 0.2, t * 2.4], [R * 0.46, t * 2.4], [R * 0.5, t * 2.2], [R * 0.5, t], [R, t], [R, t * 0.62], [R * 0.56, t * 0.62], [R * 0.56, t * 0.38], [R, t * 0.38], [R, 0 * inch], [R * 0.46, 0 * inch], [R * 0.46, t * 1.95], [R * 0.44, t * 2]]);
        for (var i = 0; i < definition.holeCount; i += 1)
        {
            var a = i * 360 / definition.holeCount * degree;
            kitCylinder(context, id + ("bolt" ~ i), skPlane, R * 0.33 * cos(a), R * 0.33 * sin(a), t, R * 0.045, 2 * t);
            kitCut(context, id + ("drill" ~ i), id + "disc", [id + ("bolt" ~ i)]);
        }
        for (var i = 0; i < 12; i += 1)
        {
            kitCylinder(context, id + ("ventA" ~ i), skPlane, R * 0.66 * cos(i * 30 * degree), R * 0.66 * sin(i * 30 * degree), -t, R * 0.025, 3 * t);
            kitCylinder(context, id + ("ventB" ~ i), skPlane, R * 0.85 * cos((i * 30 + 15) * degree), R * 0.85 * sin((i * 30 + 15) * degree), -t, R * 0.025, 3 * t);
            kitCut(context, id + ("vent" ~ i), id + "disc", [id + ("ventA" ~ i), id + ("ventB" ~ i)]);
        }
    });
