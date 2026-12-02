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

annotation { "Feature Type Name" : "Laptop Stand" }
export const laptopStandExample = defineFeature(function(context is Context, id is Id, definition is map)
    precondition
    {
        annotation { "Name" : "Plane", "Filter" : GeometryType.PLANE, "MaxNumberOfPicks" : 1 }
        definition.location is Query;

        annotation { "Name" : "Width" }
        isLength(definition.width, { (inch) : [8, 11, 18] } as LengthBoundSpec);
        annotation { "Name" : "Depth" }
        isLength(definition.depth, { (inch) : [7, 10, 16] } as LengthBoundSpec);
        annotation { "Name" : "Back Height" }
        isLength(definition.height, { (inch) : [3, 6, 12] } as LengthBoundSpec);
        annotation { "Name" : "Frame Thickness" }
        isLength(definition.thickness, { (inch) : [0.25, 0.6, 1] } as LengthBoundSpec);
    }
    {
        var skPlane = isQueryEmpty(context, definition.location)
            ? plane(WORLD_ORIGIN, Z_DIRECTION)
            : evPlane(context, { "face" : definition.location });
        var w = definition.width;
        var d = definition.depth;
        var h = definition.height;
        var t = definition.thickness;
        var low = h * 0.35;
        var side = plane(skPlane.origin, skPlane.normal, cross(skPlane.normal, skPlane.x));
        var pieces = [];
        for (var i = -1; i <= 1; i += 2)
        {
            prism(context, id + ("frame" ~ i), side, [[-d / 2, 0 * inch], [d / 2, 0 * inch], [d / 2, h], [-d / 2 + t, low], [-d / 2 + t, low + t], [-d / 2, low + t]], i * (w / 2 - t / 2) - t / 2, t);
            prism(context, id + ("window" ~ i), side, [[-d / 2 + t, t], [d / 2 - t, t], [d / 2 - t, h - 1.6 * t], [-d / 2 + t, low - t * 0.9]], i * (w / 2 - t / 2) - t, 2 * t);
            kitCut(context, id + ("open" ~ i), id + ("frame" ~ i), [id + ("window" ~ i)]);
            pieces = append(pieces, id + ("frame" ~ i));
        }
        kitBox(context, id + "barBack", skPlane, 0, d / 2 - t / 2, h * 0.5, w - t, t * 0.8, t);
        kitBox(context, id + "barFront", skPlane, 0, -d / 2 + t / 2, 0.05 * inch, w - t, t * 0.8, t * 0.8);
        kitBox(context, id + "barBase", skPlane, 0, d / 2 - t / 2, 0.05 * inch, w - t, t * 0.8, t * 0.8);
        pieces = concatenateArrays([pieces, [id + "barBack", id + "barFront", id + "barBase"]]);
        kitMerge(context, id + "join", pieces);
    });
