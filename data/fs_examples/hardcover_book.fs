FeatureScript 2931;
import(path : "onshape/std/geometry.fs", version : "2931.0");

// A closed hardcover book (a 6 x 9 in trade book, 1.18 in thick, about 300 pages): front cover, back cover and
// the spine are one U-shaped board wrapped around the page block, so the book has a real back
// side. The covers overhang the pages by 3 mm at the top, bottom and fore edge, the way a real
// hardcover does, and the two outer spine edges are rounded. The page block touches the covers
// and the spine, so everything is one solid.
annotation { "Feature Type Name" : "Hardcover Book" }
export const hardcoverBook = defineFeature(function(context is Context, id is Id, definition is map)
    precondition
    {
        annotation { "Name" : "Book height" }
        isLength(definition.height, { (inch) : [1.6, 9, 24] } as LengthBoundSpec);
        annotation { "Name" : "Book width (spine to fore edge)" }
        isLength(definition.width, { (inch) : [1.2, 6, 20] } as LengthBoundSpec);
        annotation { "Name" : "Thickness (closed)" }
        isLength(definition.thickness, { (inch) : [0.2, 1.18, 6] } as LengthBoundSpec);
        annotation { "Name" : "Cover board thickness" }
        isLength(definition.board, { (inch) : [0.02, 0.1, 0.3] } as LengthBoundSpec);
        annotation { "Name" : "Cover overhang" }
        isLength(definition.overhang, { (inch) : [0, 0.12, 0.4] } as LengthBoundSpec);
        annotation { "Name" : "Spine edge radius" }
        isLength(definition.spineRadius, { (inch) : [0, 0.08, 0.8] } as LengthBoundSpec);
    }
    {
        var mm = millimeter;
        var H = definition.height;
        var W = definition.width;
        var T = definition.thickness;
        var o = definition.overhang;
        // Each cover board takes at most a quarter of the closed thickness, so a thin book with
        // the default boards (0.2 in thick, 0.1 in boards) still keeps a page block between them.
        var b = min(definition.board, T / 4);

        // 1) Covers and spine: a U profile across the book (Y = spine to fore edge, Z = up),
        // spine on the left, opening toward the fore edge, extruded along X (the book's height).
        // The two outer spine corners are drawn as arcs (rounded spine).
        var r = min(definition.spineRadius, T / 2 - 0.01 * mm);
        var side = plane(vector(-H / 2, 0 * mm, 0 * mm), X_DIRECTION, Y_DIRECTION);
        var profile = newSketchOnPlane(context, id + "profile", { "sketchPlane" : side });
        var k = 1 - sqrt(0.5);
        skLineSegment(profile, "bottom", { "start" : vector(r, 0 * mm), "end" : vector(W, 0 * mm) });
        skLineSegment(profile, "foreBottom", { "start" : vector(W, 0 * mm), "end" : vector(W, b) });
        skLineSegment(profile, "innerBottom", { "start" : vector(W, b), "end" : vector(b, b) });
        skLineSegment(profile, "innerSpine", { "start" : vector(b, b), "end" : vector(b, T - b) });
        skLineSegment(profile, "innerTop", { "start" : vector(b, T - b), "end" : vector(W, T - b) });
        skLineSegment(profile, "foreTop", { "start" : vector(W, T - b), "end" : vector(W, T) });
        skLineSegment(profile, "top", { "start" : vector(W, T), "end" : vector(r, T) });
        if (r > 0.01 * mm)
        {
            skArc(profile, "roundTop", { "start" : vector(r, T), "mid" : vector(r * k, T - r * k), "end" : vector(0 * mm, T - r) });
            skLineSegment(profile, "spine", { "start" : vector(0 * mm, T - r), "end" : vector(0 * mm, r) });
            skArc(profile, "roundBottom", { "start" : vector(0 * mm, r), "mid" : vector(r * k, r * k), "end" : vector(r, 0 * mm) });
        }
        else
        {
            skLineSegment(profile, "spine", { "start" : vector(0 * mm, T), "end" : vector(0 * mm, 0 * mm) });
        }
        skSolve(profile);
        opExtrude(context, id + "case", {
            "entities" : qSketchRegion(id + "profile"),
            "direction" : X_DIRECTION,
            "endBound" : BoundingType.BLIND,
            "endDepth" : H
        });

        // 3) The page block: fills the space between the covers, against the spine, set in from
        // the top, bottom and fore edge by the overhang.
        fCuboid(context, id + "pages", {
            "corner1" : vector(-H / 2 + o, b, b),
            "corner2" : vector(H / 2 - o, W - o, T - b)
        });

        opBoolean(context, id + "join", {
            "tools" : qUnion([qCreatedBy(id + "case", EntityType.BODY), qCreatedBy(id + "pages", EntityType.BODY)]),
            "operationType" : BooleanOperationType.UNION
        });
        opDeleteBodies(context, id + "tidy", { "entities" : qCreatedBy(id + "profile", EntityType.BODY) });
    });
