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

annotation { "Feature Type Name" : "Wrench" }
export const wrenchExample = defineFeature(function(context is Context, id is Id, definition is map)
    precondition
    {
        annotation { "Name" : "Plane", "Filter" : GeometryType.PLANE, "MaxNumberOfPicks" : 1 }
        definition.location is Query;

        annotation { "Name" : "Length" }
        isLength(definition.length, { (inch) : [3, 8, 16] } as LengthBoundSpec);
        annotation { "Name" : "Jaw Opening" }
        isLength(definition.jawWidth, { (inch) : [0.2, 0.6, 0.7] } as LengthBoundSpec);
        annotation { "Name" : "Thickness" }
        isLength(definition.thickness, { (inch) : [0.1, 0.28, 0.6] } as LengthBoundSpec);
    }
    {
        var skPlane = isQueryEmpty(context, definition.location)
            ? plane(WORLD_ORIGIN, Z_DIRECTION)
            : evPlane(context, { "face" : definition.location });
        var L = definition.length;
        var j = min(definition.jawWidth, L * 0.14);
        var t = definition.thickness;
        kitCylinder(context, id + "open", skPlane, 0, L / 2, 0, j * 1.15, t);
        kitCylinder(context, id + "ring", skPlane, 0, -L / 2, 0, j * 0.95, t * 1.15);
        slab(context, id + "bar", skPlane, [[-j * 0.34, -L / 2 + j * 0.5], [j * 0.34, -L / 2 + j * 0.5], [j * 0.46, L / 2 - j * 0.6], [-j * 0.46, L / 2 - j * 0.6]], 0 * inch, t);
        kitMerge(context, id + "join", [id + "bar", id + "open", id + "ring"]);
        var hex = [];
        for (var i = 0; i < 6; i += 1)
        {
            hex = append(hex, [j * 0.577 * cos(i * 60 * degree), -L / 2 + j * 0.577 * sin(i * 60 * degree)]);
        }
        slab(context, id + "socket", skPlane, hex, -t, 4 * t);
        slab(context, id + "jaw", skPlane, [[-j / 2, L / 2 + j * 0.1], [0 * inch, L / 2 - j * 0.25], [j / 2, L / 2 + j * 0.1], [j / 2, L], [-j / 2, L]], -t, 4 * t);
        kitBox(context, id + "panel", skPlane, 0, 0, t * 0.8, j * 0.32, L * 0.5, t);
        kitBox(context, id + "panelBack", skPlane, 0, 0, -t * 0.8, j * 0.32, L * 0.5, t);
        kitCut(context, id + "shape", id + "bar", [id + "socket", id + "jaw", id + "panel", id + "panelBack"]);
    });
