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

annotation { "Feature Type Name" : "Car" }
export const carExample = defineFeature(function(context is Context, id is Id, definition is map)
    precondition
    {
        annotation { "Name" : "Plane", "Filter" : GeometryType.PLANE, "MaxNumberOfPicks" : 1 }
        definition.location is Query;

        annotation { "Name" : "Length" }
        isLength(definition.length, { (inch) : [3, 8, 20] } as LengthBoundSpec);
        annotation { "Name" : "Width" }
        isLength(definition.width, { (inch) : [1.4, 3.4, 8] } as LengthBoundSpec);
        annotation { "Name" : "Height" }
        isLength(definition.height, { (inch) : [1, 2.4, 6] } as LengthBoundSpec);
    }
    {
        var skPlane = isQueryEmpty(context, definition.location)
            ? plane(WORLD_ORIGIN, Z_DIRECTION)
            : evPlane(context, { "face" : definition.location });
        var L = definition.length;
        var w = definition.width;
        var h = definition.height;
        var r = min(h * 0.22, L * 0.09);
        prism(context, id + "body", skPlane, [[-L / 2, r * 0.8], [L / 2, r * 0.8], [L / 2, h * 0.5], [L * 0.27, h * 0.6], [L * 0.13, h], [-L * 0.2, h], [-L * 0.36, h * 0.64], [-L / 2, h * 0.58]], -w / 2, w);
        for (var i = -1; i <= 1; i += 2)
        {
            prism(context, id + ("glassF" ~ i), skPlane, [[L * 0.23, h * 0.63], [L * 0.12, h * 0.93], [L * 0.01, h * 0.93], [L * 0.01, h * 0.63]], i * w / 2 - w * 0.02, w * 0.04);
            prism(context, id + ("glassR" ~ i), skPlane, [[-L * 0.01, h * 0.63], [-L * 0.01, h * 0.93], [-L * 0.18, h * 0.93], [-L * 0.3, h * 0.66]], i * w / 2 - w * 0.02, w * 0.04);
            kitCut(context, id + ("glass" ~ i), id + "body", [id + ("glassF" ~ i), id + ("glassR" ~ i)]);
        }
        var pieces = [id + "body"];
        for (var i = 0; i < 4; i += 1)
        {
            var x = (i < 2 ? -0.3 : 0.3) * L;
            var s = i % 2 == 0 ? -1 : 1;
            kitRod(context, id + ("wheel" ~ i), skPlane, x, s * w * 0.4, r, x, s * w * 0.53, r, r);
            kitRod(context, id + ("hub" ~ i), skPlane, x, s * w * 0.5, r, x, s * w * 0.56, r, r * 0.4);
            kitRod(context, id + ("light" ~ i), skPlane, (i < 2 ? -1 : 1) * L * 0.49, s * w * 0.36, h * 0.44, (i < 2 ? -1 : 1) * L * 0.515, s * w * 0.36, h * 0.44, h * 0.06);
            pieces = concatenateArrays([pieces, [id + ("wheel" ~ i), id + ("hub" ~ i), id + ("light" ~ i)]]);
        }
        kitBox(context, id + "bumperF", skPlane, L / 2, 0, r * 0.75, L * 0.04, w * 0.96, h * 0.12);
        kitBox(context, id + "bumperR", skPlane, -L / 2, 0, r * 0.75, L * 0.04, w * 0.96, h * 0.12);
        pieces = concatenateArrays([pieces, [id + "bumperF", id + "bumperR"]]);
        kitMerge(context, id + "join", pieces);
    });
