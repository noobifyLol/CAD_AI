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

annotation { "Feature Type Name" : "Crankshaft" }
export const crankshaftExample = defineFeature(function(context is Context, id is Id, definition is map)
    precondition
    {
        annotation { "Name" : "Plane", "Filter" : GeometryType.PLANE, "MaxNumberOfPicks" : 1 }
        definition.location is Query;

        annotation { "Name" : "Throw" }
        isLength(definition.throwRadius, { (inch) : [0.4, 1, 3] } as LengthBoundSpec);
        annotation { "Name" : "Journal Radius" }
        isLength(definition.journalRadius, { (inch) : [0.2, 0.45, 0.8] } as LengthBoundSpec);
        annotation { "Name" : "Web Thickness" }
        isLength(definition.webThickness, { (inch) : [0.15, 0.35, 1] } as LengthBoundSpec);
        annotation { "Name" : "Throws" }
        isInteger(definition.throwCount, { (unitless) : [1, 2, 6] } as IntegerBoundSpec);
    }
    {
        var skPlane = isQueryEmpty(context, definition.location)
            ? plane(WORLD_ORIGIN, Z_DIRECTION)
            : evPlane(context, { "face" : definition.location });
        var e = definition.throwRadius;
        var r = definition.journalRadius;
        var t = definition.webThickness;
        var pinL = t * 2.2;
        var pitch = 2 * t + pinL + t * 2;
        var s = t * 0.15;
        var pieces = [id + "start"];
        kitCylinder(context, id + "start", skPlane, 0, 0, 0, r, t * 2.4);
        kitCylinder(context, id + "nose", skPlane, 0, 0, 0, r * 1.5, t * 0.8);
        pieces = append(pieces, id + "nose");
        for (var i = 0; i < definition.throwCount; i += 1)
        {
            var z = t * 2 + i * pitch;
            var y = i % 2 == 0 ? e : -e;
            for (var k = 0; k < 2; k += 1)
            {
                var zw = z + k * (t + pinL);
                kitBox(context, id + ("web" ~ i ~ "x" ~ k), skPlane, 0, y * 0.5, zw, r * 2, e + r * 2.2, t);
                kitCylinder(context, id + ("cw" ~ i ~ "x" ~ k), skPlane, 0, -y * 0.45, zw, e * 0.75 + r * 0.5, t);
                pieces = concatenateArrays([pieces, [id + ("web" ~ i ~ "x" ~ k), id + ("cw" ~ i ~ "x" ~ k)]]);
            }
            kitCylinder(context, id + ("pin" ~ i), skPlane, 0, y, z + t - s, r * 0.85, pinL + 2 * s);
            kitCylinder(context, id + ("main" ~ i), skPlane, 0, 0, z + 2 * t + pinL - s, r, t * 2 + 2 * s);
            pieces = concatenateArrays([pieces, [id + ("pin" ~ i), id + ("main" ~ i)]]);
        }
        kitMerge(context, id + "join", pieces);
    });
