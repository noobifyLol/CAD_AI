FeatureScript 2931;
import(path : "onshape/std/geometry.fs", version : "2931.0");

// An open 3-ring binder (letter size, 11.5 x 10 in covers, 1 inch rings), seen from the end as a V: a 38 mm spine with
// a cover on each side tilted up 25 degrees, a ring mechanism plate down the middle of the spine
// and three round rings on the standard 108 mm (4.25 in) spacing that hold hole-punched paper.
// The covers are one folded profile, so the spine and covers are one piece; the mechanism plate
// sits 1 mm into the spine and each ring sinks one wire thickness into the plate, so the whole
// binder is a single solid.
annotation { "Feature Type Name" : "Open Ring Binder" }
export const openRingBinder = defineFeature(function(context is Context, id is Id, definition is map)
    precondition
    {
        annotation { "Name" : "Binder length (along the spine)" }
        isLength(definition.length, { (inch) : [3.15, 11.5, 23.6] } as LengthBoundSpec);
        annotation { "Name" : "Cover width" }
        isLength(definition.coverWidth, { (inch) : [1.6, 10, 20] } as LengthBoundSpec);
        annotation { "Name" : "Spine width" }
        isLength(definition.spineWidth, { (inch) : [0.6, 1.5, 4.7] } as LengthBoundSpec);
        annotation { "Name" : "Board thickness" }
        isLength(definition.thickness, { (inch) : [0.04, 0.118, 0.4] } as LengthBoundSpec);
        annotation { "Name" : "Cover angle (from flat)" }
        isAngle(definition.openAngle, { (degree) : [0, 25, 80] } as AngleBoundSpec);
        annotation { "Name" : "Ring inside diameter" }
        isLength(definition.ringDiameter, { (inch) : [0.4, 1, 3.15] } as LengthBoundSpec);
        annotation { "Name" : "Ring wire diameter" }
        isLength(definition.wireDiameter, { (inch) : [0.06, 0.118, 0.3] } as LengthBoundSpec);
        annotation { "Name" : "Number of rings" }
        isInteger(definition.ringCount, { (unitless) : [0, 3, 7] } as IntegerBoundSpec);
        annotation { "Name" : "Ring spacing" }
        isLength(definition.ringSpacing, { (inch) : [0.8, 4.25, 10] } as LengthBoundSpec);
        annotation { "Name" : "Mechanism width" }
        isLength(definition.mechWidth, { (inch) : [0.3, 0.866, 4] } as LengthBoundSpec);
        annotation { "Name" : "Mechanism height" }
        isLength(definition.mechHeight, { (inch) : [0.12, 0.236, 0.8] } as LengthBoundSpec);
    }
    {
        var mm = millimeter;
        var L = definition.length;
        var W = definition.coverWidth;
        var S = definition.spineWidth;
        var t = definition.thickness;
        var a = definition.openAngle;
        var w = definition.wireDiameter;
        var n = definition.ringCount;

        // Keep only as many rings as fit along the spine (a short binder with the standard
        // 4.25 in spacing gets one ring; one too short for even a single ring becomes a plain
        // folder), and keep the mechanism no wider than the spine.
        var ringSpan = definition.ringDiameter + 2 * w;
        if (ringSpan > L)
            n = 0;
        else
            n = min(n, floor((L - ringSpan) / definition.ringSpacing + 1e-9) + 1);
        var mechWidth = min(definition.mechWidth, S);

        // 1) Spine and both covers: one folded profile in the YZ plane (across the binder),
        // extruded along X (the spine's length). Bottom edge: cover, spine, cover; the top edge is
        // the same path one board thickness in, meeting at the two folds.
        var c = cos(a);
        var s = sin(a);
        var side = plane(vector(-L / 2, 0 * mm, 0 * mm), X_DIRECTION, Y_DIRECTION);
        var profile = newSketchOnPlane(context, id + "profile", { "sketchPlane" : side });
        skPolyline(profile, "v", { "points" : [
            vector(-S / 2 - W * c, W * s),
            vector(-S / 2, 0 * mm),
            vector(S / 2, 0 * mm),
            vector(S / 2 + W * c, W * s),
            vector(S / 2 + W * c - t * s, W * s + t * c),
            vector(S / 2 + foldInner(t, a), t),
            vector(-(S / 2 + foldInner(t, a) - t * s), t),
            vector(-S / 2 - W * c + t * s, W * s + t * c),
            vector(-S / 2 - W * c, W * s)
        ] });
        skSolve(profile);
        opExtrude(context, id + "covers", {
            "entities" : qSketchRegion(id + "profile"),
            "direction" : X_DIRECTION,
            "endBound" : BoundingType.BLIND,
            "endDepth" : L
        });

        // 2) The ring mechanism: a plate down the middle of the spine, 1 mm into it (none for a
        // plain open folder with no rings).
        var parts = [qCreatedBy(id + "covers", EntityType.BODY)];
        if (n > 0)
        {
        fCuboid(context, id + "mech", {
            "corner1" : vector(-((n - 1) * definition.ringSpacing + definition.ringDiameter + 4 * w) / 2, -mechWidth / 2, t - 1 * mm),
            "corner2" : vector(((n - 1) * definition.ringSpacing + definition.ringDiameter + 4 * w) / 2, mechWidth / 2, t + definition.mechHeight)
        });
        parts = append(parts, qCreatedBy(id + "mech", EntityType.BODY));
        }

        // 3) The rings: each a torus standing across the spine (in a YZ plane), its lowest point
        // one wire thickness inside the mechanism plate. Paper slides over them through its holes.
        var R = definition.ringDiameter / 2 + w / 2; // wire center radius
        var centerZ = t + definition.mechHeight + definition.ringDiameter / 2;
        for (var i = 0; i < n; i += 1)
        {
            var x = (i - (n - 1) / 2) * definition.ringSpacing;
            var center = vector(x, 0 * mm, centerZ);
            // A plane through the ring's axis (X): sketch x = X, sketch y = -Z.
            var ringSketch = newSketchOnPlane(context, id + ("ringSketch" ~ i), { "sketchPlane" : plane(center, Y_DIRECTION, X_DIRECTION) });
            skCircle(ringSketch, "wire", { "center" : vector(0 * mm, R), "radius" : w / 2 });
            skSolve(ringSketch);
            opRevolve(context, id + ("ring" ~ i), {
                "entities" : qSketchRegion(id + ("ringSketch" ~ i)),
                "axis" : line(center, X_DIRECTION),
                "angleForward" : 2 * PI * radian
            });
            parts = append(parts, qCreatedBy(id + ("ring" ~ i), EntityType.BODY));
        }

        if (size(parts) > 1)
            opBoolean(context, id + "join", { "tools" : qUnion(parts), "operationType" : BooleanOperationType.UNION });
        var sketches = [qCreatedBy(id + "profile", EntityType.BODY)];
        for (var i = 0; i < n; i += 1)
            sketches = append(sketches, qCreatedBy(id + ("ringSketch" ~ i), EntityType.BODY));
        opDeleteBodies(context, id + "tidy", { "entities" : qUnion(sketches) });
    });

// How far the inner fold sits outside the spine edge (y), for a board of thickness t and covers
// tilted a from flat: the inner faces of the spine (z = t) and the cover meet there.
function foldInner(t is ValueWithUnits, a is ValueWithUnits) returns ValueWithUnits
{
    var s = sin(a);
    var c = cos(a);
    if (s < 1e-6)
        return 0 * millimeter;
    // Cover's inner line: (S/2, 0) + t * (-s, c) + k * (c, s); it reaches z = t at k = t(1 - c)/s.
    return -t * s + (t * (1 - c) / s) * c;
}
