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

annotation { "Feature Type Name" : "WiFi Router" }
export const routerExample = defineFeature(function(context is Context, id is Id, definition is map)
    precondition
    {
        annotation { "Name" : "Plane", "Filter" : GeometryType.PLANE, "MaxNumberOfPicks" : 1 }
        definition.location is Query;

        annotation { "Name" : "Width" }
        isLength(definition.width, { (inch) : [5, 8, 14] } as LengthBoundSpec);
        annotation { "Name" : "Depth" }
        isLength(definition.depth, { (inch) : [3, 5.5, 10] } as LengthBoundSpec);
        annotation { "Name" : "Height" }
        isLength(definition.height, { (inch) : [0.8, 1.3, 3] } as LengthBoundSpec);
        annotation { "Name" : "Antennas" }
        isInteger(definition.antennaCount, { (unitless) : [1, 3, 6] } as IntegerBoundSpec);
    }
    {
        var skPlane = isQueryEmpty(context, definition.location)
            ? plane(WORLD_ORIGIN, Z_DIRECTION)
            : evPlane(context, { "face" : definition.location });
        var w = definition.width;
        var d = definition.depth;
        var h = definition.height;
        kitBox(context, id + "body", skPlane, 0, 0, 0, w, d, h);
        for (var i = 0; i < 5; i += 1)
        {
            kitBox(context, id + ("port" ~ i), skPlane, (i - 2) * w * 0.13, d / 2, h * 0.25, w * 0.08, d * 0.14, h * 0.42);
            kitBox(context, id + ("vent" ~ i), skPlane, 0, (i - 2) * d * 0.1, h - 0.1 * inch, w * 0.6, d * 0.04, h);
            kitCut(context, id + ("cut" ~ i), id + "body", [id + ("port" ~ i), id + ("vent" ~ i)]);
        }
        var pieces = [id + "body"];
        for (var i = 0; i < definition.antennaCount; i += 1)
        {
            var x = w * 0.84 * (definition.antennaCount == 1 ? 0 : i / (definition.antennaCount - 1) - 0.5);
            kitRod(context, id + ("hinge" ~ i), skPlane, x, d / 2 - 0.1 * inch, h * 0.7, x, d / 2 + 0.35 * inch, h * 0.7, 0.2 * inch);
            kitRod(context, id + ("ant" ~ i), skPlane, x, d / 2 + 0.2 * inch, h * 0.7, x, d / 2 + 0.45 * inch, h * 0.7 + d, 0.14 * inch);
            pieces = concatenateArrays([pieces, [id + ("hinge" ~ i), id + ("ant" ~ i)]]);
        }
        for (var i = 0; i < 4; i += 1)
        {
            kitCylinder(context, id + ("light" ~ i), skPlane, (i - 1.5) * w * 0.06, -d * 0.4, h - 0.05 * inch, w * 0.012, 0.09 * inch);
            kitCylinder(context, id + ("foot" ~ i), skPlane, (i < 2 ? -1 : 1) * w * 0.42, (i % 2 == 0 ? -1 : 1) * d * 0.4, -0.12 * inch, 0.2 * inch, 0.2 * inch);
            pieces = concatenateArrays([pieces, [id + ("light" ~ i), id + ("foot" ~ i)]]);
        }
        kitMerge(context, id + "join", pieces);
    });
