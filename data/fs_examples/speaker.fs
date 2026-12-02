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

annotation { "Feature Type Name" : "Speaker" }
export const speakerExample = defineFeature(function(context is Context, id is Id, definition is map)
    precondition
    {
        annotation { "Name" : "Plane", "Filter" : GeometryType.PLANE, "MaxNumberOfPicks" : 1 }
        definition.location is Query;

        annotation { "Name" : "Width" }
        isLength(definition.width, { (inch) : [4, 7, 16] } as LengthBoundSpec);
        annotation { "Name" : "Depth" }
        isLength(definition.depth, { (inch) : [4, 8, 16] } as LengthBoundSpec);
        annotation { "Name" : "Height" }
        isLength(definition.height, { (inch) : [8, 13, 36] } as LengthBoundSpec);
    }
    {
        var skPlane = isQueryEmpty(context, definition.location)
            ? plane(WORLD_ORIGIN, Z_DIRECTION)
            : evPlane(context, { "face" : definition.location });
        var w = definition.width;
        var d = definition.depth;
        var h = definition.height;
        var r = min(w, h * 0.55) * 0.38;
        kitBox(context, id + "cabinet", skPlane, 0, 0, 0.3 * inch, w, d, h - 0.3 * inch);
        var front = plane(kitPoint(skPlane, 0, -d / 2, h * 0.36), cross(skPlane.normal, skPlane.x) * -1, skPlane.x);
        var high = plane(kitPoint(skPlane, 0, -d / 2, h * 0.36 + r * 1.75), cross(skPlane.normal, skPlane.x) * -1, skPlane.x);
        var t = r * 0.5;
        kitRod(context, id + "wooferHole", skPlane, 0, -d, h * 0.36, 0, -d / 2 + r * 0.5, h * 0.36, r);
        kitRod(context, id + "tweeterHole", skPlane, 0, -d, h * 0.36 + r * 1.75, 0, -d / 2 + t * 0.4, h * 0.36 + r * 1.75, t);
        kitRod(context, id + "port", skPlane, -w * 0.32, -d, h * 0.9, -w * 0.32, -d * 0.1, h * 0.9, w * 0.07);
        kitCut(context, id + "holes", id + "cabinet", [id + "wooferHole", id + "tweeterHole", id + "port"]);
        turned(context, id + "woofer", front, 0, 0, [[0 * inch, -r * 0.55], [r * 1.0, -r * 0.55], [r * 1.02, r * 0.06], [r * 0.92, r * 0.06], [r * 0.82, -r * 0.03], [r * 0.3, -r * 0.35], [r * 0.2, -r * 0.2], [0 * inch, -r * 0.14]]);
        turned(context, id + "tweeter", high, 0, 0, [[0 * inch, -t * 0.45], [t, -t * 0.45], [t * 1.03, t * 0.06], [t * 0.85, t * 0.06], [t * 0.5, -t * 0.15], [t * 0.35, t * 0.02], [0 * inch, t * 0.12]]);
        var pieces = [id + "cabinet", id + "woofer", id + "tweeter"];
        for (var i = 0; i < 4; i += 1)
        {
            kitCylinder(context, id + ("foot" ~ i), skPlane, (i < 2 ? -1 : 1) * w * 0.4, (i % 2 == 0 ? -1 : 1) * d * 0.4, 0, w * 0.06, 0.4 * inch);
            pieces = append(pieces, id + ("foot" ~ i));
        }
        kitMerge(context, id + "join", pieces);
    });
