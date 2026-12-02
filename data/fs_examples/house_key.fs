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

annotation { "Feature Type Name" : "Key" }
export const houseKeyExample = defineFeature(function(context is Context, id is Id, definition is map)
    precondition
    {
        annotation { "Name" : "Plane", "Filter" : GeometryType.PLANE, "MaxNumberOfPicks" : 1 }
        definition.location is Query;

        annotation { "Name" : "Length" }
        isLength(definition.length, { (inch) : [1.5, 2.3, 4] } as LengthBoundSpec);
        annotation { "Name" : "Thickness" }
        isLength(definition.thickness, { (inch) : [0.05, 0.09, 0.2] } as LengthBoundSpec);
        annotation { "Name" : "Cuts" }
        isInteger(definition.cutCount, { (unitless) : [3, 5, 8] } as IntegerBoundSpec);
    }
    {
        var skPlane = isQueryEmpty(context, definition.location)
            ? plane(WORLD_ORIGIN, Z_DIRECTION)
            : evPlane(context, { "face" : definition.location });
        var L = definition.length;
        var t = definition.thickness;
        var b = L * 0.14;
        var n = definition.cutCount;
        kitCylinder(context, id + "bow", skPlane, -L * 0.3, 0, 0, L * 0.2, t);
        slab(context, id + "blade", skPlane, [[-L * 0.14, -b / 2], [L * 0.44, -b / 2], [L * 0.5, 0 * inch], [L * 0.46, b / 2], [-L * 0.14, b / 2]], 0 * inch, t);
        kitBox(context, id + "shoulder", skPlane, -L * 0.1, 0, 0, L * 0.06, b * 1.5, t);
        kitMerge(context, id + "join", [id + "blade", id + "bow", id + "shoulder"]);
        kitCylinder(context, id + "ring", skPlane, -L * 0.42, 0, -t, L * 0.05, 3 * t);
        kitBox(context, id + "groove", skPlane, L * 0.18, -b * 0.12, t * 0.65, L * 0.8, b * 0.16, t);
        kitCut(context, id + "open", id + "blade", [id + "ring", id + "groove"]);
        for (var i = 0; i < n; i += 1)
        {
            var x = L * (0.0 + 0.4 * (i + 0.5) / n);
            var deep = b * (0.18 + 0.14 * (i * 2 % 3));
            var half = L * 0.4 / n * 0.46;
            slab(context, id + ("v" ~ i), skPlane, [[x - half, b], [x - half * 0.3, b / 2 - deep], [x + half * 0.3, b / 2 - deep], [x + half, b]], -t, 3 * t);
            kitCut(context, id + ("bit" ~ i), id + "blade", [id + ("v" ~ i)]);
        }
    });
