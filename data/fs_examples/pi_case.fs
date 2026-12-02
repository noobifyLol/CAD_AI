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

annotation { "Feature Type Name" : "Raspberry Pi Case" }
export const piCaseExample = defineFeature(function(context is Context, id is Id, definition is map)
    precondition
    {
        annotation { "Name" : "Plane", "Filter" : GeometryType.PLANE, "MaxNumberOfPicks" : 1 }
        definition.location is Query;

        annotation { "Name" : "Width" }
        isLength(definition.width, { (inch) : [3, 3.6, 8] } as LengthBoundSpec);
        annotation { "Name" : "Depth" }
        isLength(definition.depth, { (inch) : [2, 2.5, 6] } as LengthBoundSpec);
        annotation { "Name" : "Height" }
        isLength(definition.height, { (inch) : [0.7, 1.1, 3] } as LengthBoundSpec);
        annotation { "Name" : "Wall Thickness" }
        isLength(definition.wallThickness, { (inch) : [0.05, 0.09, 0.15] } as LengthBoundSpec);
    }
    {
        var skPlane = isQueryEmpty(context, definition.location)
            ? plane(WORLD_ORIGIN, Z_DIRECTION)
            : evPlane(context, { "face" : definition.location });
        var w = definition.width;
        var d = definition.depth;
        var h = definition.height;
        var t = definition.wallThickness;
        kitBox(context, id + "tray", skPlane, 0, 0, 0, w, d, h);
        kitBox(context, id + "room", skPlane, 0, 0, t, w - 2 * t, d - 2 * t, h);
        kitBox(context, id + "usbA", skPlane, w / 2, -d * 0.24, t + h * 0.2, 4 * t, d * 0.24, h * 0.5);
        kitBox(context, id + "usbB", skPlane, w / 2, d * 0.04, t + h * 0.2, 4 * t, d * 0.24, h * 0.5);
        kitBox(context, id + "lan", skPlane, w / 2, d * 0.31, t + h * 0.2, 4 * t, d * 0.24, h * 0.45);
        kitBox(context, id + "power", skPlane, -w * 0.36, -d / 2, t + h * 0.2, w * 0.11, 4 * t, h * 0.14);
        kitBox(context, id + "hdmiA", skPlane, -w * 0.18, -d / 2, t + h * 0.2, w * 0.09, 4 * t, h * 0.14);
        kitBox(context, id + "hdmiB", skPlane, -w * 0.03, -d / 2, t + h * 0.2, w * 0.09, 4 * t, h * 0.14);
        kitRod(context, id + "audio", skPlane, w * 0.13, -d, t + h * 0.3, w * 0.13, 0, t + h * 0.3, h * 0.1);
        kitCut(context, id + "open", id + "tray", [id + "room", id + "usbA", id + "usbB", id + "lan", id + "power", id + "hdmiA", id + "hdmiB", id + "audio"]);
        for (var i = 0; i < 5; i += 1)
        {
            kitBox(context, id + ("vent" ~ i), skPlane, (i - 2) * w * 0.07, 0, -t, w * 0.03, d * 0.45, 3 * t);
            kitCut(context, id + ("slot" ~ i), id + "tray", [id + ("vent" ~ i)]);
        }
        var pieces = [id + "tray"];
        for (var i = 0; i < 4; i += 1)
        {
            kitCylinder(context, id + ("post" ~ i), skPlane, (i < 2 ? -0.42 : 0.25) * w, (i % 2 == 0 ? -0.36 : 0.36) * d, t * 0.5, w * 0.03, h * 0.18 + t * 0.5);
            pieces = append(pieces, id + ("post" ~ i));
        }
        kitMerge(context, id + "join", pieces);
        for (var i = 0; i < 4; i += 1)
        {
            kitCylinder(context, id + ("pilot" ~ i), skPlane, (i < 2 ? -0.42 : 0.25) * w, (i % 2 == 0 ? -0.36 : 0.36) * d, t * 1.5, w * 0.014, h);
            kitCut(context, id + ("drill" ~ i), id + "tray", [id + ("pilot" ~ i)]);
        }
    });
