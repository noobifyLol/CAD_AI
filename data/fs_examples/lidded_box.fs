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

annotation { "Feature Type Name" : "Enclosure" }
export const liddedBoxExample = defineFeature(function(context is Context, id is Id, definition is map)
    precondition
    {
        annotation { "Name" : "Plane", "Filter" : GeometryType.PLANE, "MaxNumberOfPicks" : 1 }
        definition.location is Query;

        annotation { "Name" : "Width" }
        isLength(definition.width, { (inch) : [2, 5, 12] } as LengthBoundSpec);
        annotation { "Name" : "Depth" }
        isLength(definition.depth, { (inch) : [2, 3.5, 10] } as LengthBoundSpec);
        annotation { "Name" : "Height" }
        isLength(definition.height, { (inch) : [0.8, 1.8, 6] } as LengthBoundSpec);
        annotation { "Name" : "Wall Thickness" }
        isLength(definition.wallThickness, { (inch) : [0.06, 0.14, 0.2] } as LengthBoundSpec);
    }
    {
        var skPlane = isQueryEmpty(context, definition.location)
            ? plane(WORLD_ORIGIN, Z_DIRECTION)
            : evPlane(context, { "face" : definition.location });
        var w = definition.width;
        var d = definition.depth;
        var h = definition.height;
        var t = definition.wallThickness;
        kitBox(context, id + "base", skPlane, 0, 0, 0, w, d, h);
        kitBox(context, id + "room", skPlane, 0, 0, t, w - 2 * t, d - 2 * t, h);
        kitCut(context, id + "hollow", id + "base", [id + "room"]);
        var pieces = [id + "base"];
        for (var i = 0; i < 4; i += 1)
        {
            kitCylinder(context, id + ("post" ~ i), skPlane, (i < 2 ? -1 : 1) * (w / 2 - 2 * t), (i % 2 == 0 ? -1 : 1) * (d / 2 - 2 * t), t * 0.5, t * 1.3, h - t * 1.5);
            pieces = append(pieces, id + ("post" ~ i));
        }
        kitBox(context, id + "lid", skPlane, 0, d / 2 + t * 0.9, h, w, t, d);
        kitBox(context, id + "lidRim", skPlane, 0, d / 2 + t * 0.1, h + t * 1.2, w - 2.4 * t, t, d - 2.4 * t);
        kitBox(context, id + "lidHollow", skPlane, 0, d / 2 - t * 0.4, h + t * 2.2, w - 4.4 * t, t * 1.4, d - 4.4 * t);
        kitCut(context, id + "rim", id + "lidRim", [id + "lidHollow"]);
        pieces = concatenateArrays([pieces, [id + "lid", id + "lidRim"]]);
        for (var i = -1; i <= 1; i += 2)
        {
            kitRod(context, id + ("hinge" ~ i), skPlane, i * w * 0.2, d / 2 + t * 0.4, h, i * w * 0.36, d / 2 + t * 0.4, h, t * 0.9);
            pieces = append(pieces, id + ("hinge" ~ i));
        }
        kitMerge(context, id + "join", pieces);
        for (var i = 0; i < 4; i += 1)
        {
            kitCylinder(context, id + ("pilot" ~ i), skPlane, (i < 2 ? -1 : 1) * (w / 2 - 2 * t), (i % 2 == 0 ? -1 : 1) * (d / 2 - 2 * t), h * 0.4, t * 0.5, h);
            kitCut(context, id + ("drill" ~ i), id + "base", [id + ("pilot" ~ i)]);
        }
    });
