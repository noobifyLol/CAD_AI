FeatureScript 2931;
import(path : "onshape/std/geometry.fs", version : "2931.0");

// NEMA 17 stepper motor L-bracket: 50 x 50 x 4 mm base with four counterbored M4 holes 6 mm in
// from the corners, a 50 x 55 x 4 mm upright with a 22.5 mm pilot hole at Z = 30 mm and four M3
// holes on a 31 mm square, two 15 x 15 x 3 mm gussets and 1.5 mm fillets on the outer edges.
annotation { "Feature Type Name" : "NEMA 17 L-Bracket" }
export const nema17LBracket = defineFeature(function(context is Context, id is Id, definition is map)
    precondition
    {
        annotation { "Name" : "Width" }
        isLength(definition.width, { (millimeter) : [30, 50, 150] } as LengthBoundSpec);
        annotation { "Name" : "Base length" }
        isLength(definition.baseLength, { (millimeter) : [30, 50, 150] } as LengthBoundSpec);
        annotation { "Name" : "Upright height" }
        isLength(definition.height, { (millimeter) : [40, 55, 150] } as LengthBoundSpec);
        annotation { "Name" : "Plate thickness" }
        isLength(definition.thickness, { (millimeter) : [2, 4, 10] } as LengthBoundSpec);
        annotation { "Name" : "Pilot hole diameter" }
        isLength(definition.pilotDiameter, { (millimeter) : [5, 22.5, 40] } as LengthBoundSpec);
        annotation { "Name" : "Pilot hole height (Z)" }
        isLength(definition.pilotZ, { (millimeter) : [20, 30, 100] } as LengthBoundSpec);
        annotation { "Name" : "Motor hole spacing" }
        isLength(definition.motorSpacing, { (millimeter) : [10, 31, 80] } as LengthBoundSpec);
        annotation { "Name" : "Gusset size" }
        isLength(definition.gusset, { (millimeter) : [5, 15, 40] } as LengthBoundSpec);
        annotation { "Name" : "Edge fillet" }
        isLength(definition.fillet, { (millimeter) : [0, 1.5, 3] } as LengthBoundSpec);
    }
    {
        var w = definition.width;
        var l = definition.baseLength;
        var h = definition.height;
        var t = definition.thickness;
        var mm = millimeter;

        // 1) L body: profile in the YZ plane (base along +Y, upright at the back edge), extruded along X.
        var side = plane(vector(-w / 2, 0 * mm, 0 * mm), X_DIRECTION, Y_DIRECTION);
        var profile = newSketchOnPlane(context, id + "profile", { "sketchPlane" : side });
        skPolyline(profile, "l", { "points" : [
            vector(0 * mm, 0 * mm), vector(l, 0 * mm), vector(l, h), vector(l - t, h),
            vector(l - t, t), vector(0 * mm, t), vector(0 * mm, 0 * mm)
        ] });
        skSolve(profile);
        opExtrude(context, id + "body", {
            "entities" : qSketchRegion(id + "profile"),
            "direction" : X_DIRECTION,
            "endBound" : BoundingType.BLIND,
            "endDepth" : w
        });

        // 2) 1.5 mm fillets on the L's straight edges (skipped if a size makes them impossible).
        if (definition.fillet > 0.01 * mm)
        {
            try silent
            {
                opFillet(context, id + "edges", {
                    "entities" : qGeometry(qOwnedByBody(qCreatedBy(id + "body", EntityType.BODY), EntityType.EDGE), GeometryType.LINE),
                    "radius" : definition.fillet
                });
            }
        }

        // 3) Two triangular gussets, 3 mm thick, sunk 0.2 mm into both plates so they fuse.
        var g = definition.gusset;
        var gussetX = w / 2 - 13 * mm;
        for (var s in [-1, 1])
        {
            var gPlane = plane(vector(s * gussetX - 1.5 * mm, 0 * mm, 0 * mm), X_DIRECTION, Y_DIRECTION);
            var gName = s < 0 ? "gussetA" : "gussetB";
            var gSketch = newSketchOnPlane(context, id + (gName ~ "Sketch"), { "sketchPlane" : gPlane });
            skPolyline(gSketch, "tri", { "points" : [
                vector(l - t + 0.2 * mm, t - 0.2 * mm), vector(l - t - g, t - 0.2 * mm),
                vector(l - t + 0.2 * mm, t + g), vector(l - t + 0.2 * mm, t - 0.2 * mm)
            ] });
            skSolve(gSketch);
            opExtrude(context, id + gName, {
                "entities" : qSketchRegion(id + (gName ~ "Sketch")),
                "direction" : X_DIRECTION,
                "endBound" : BoundingType.BLIND,
                "endDepth" : 3 * mm
            });
        }
        opBoolean(context, id + "join", {
            "tools" : qUnion([qCreatedBy(id + "body", EntityType.BODY), qCreatedBy(id + "gussetA", EntityType.BODY), qCreatedBy(id + "gussetB", EntityType.BODY)]),
            "operationType" : BooleanOperationType.UNION
        });

        // 4) Holes: four M4 (4.2 mm) with 8 mm x 2 mm counterbores in the base, the pilot hole and
        //    four M3 (3.2 mm) on a square around it in the upright.
        var inset = 6 * mm;
        var i = 0;
        for (var hx in [-w / 2 + inset, w / 2 - inset])
        {
            for (var hy in [inset, l - inset])
            {
                fCylinder(context, id + ("m4_" ~ i), { "bottomCenter" : vector(hx, hy, -1 * mm), "topCenter" : vector(hx, hy, t + 1 * mm), "radius" : 2.1 * mm });
                fCylinder(context, id + ("cbore_" ~ i), { "bottomCenter" : vector(hx, hy, t - 2 * mm), "topCenter" : vector(hx, hy, t + 1 * mm), "radius" : 4 * mm });
                i += 1;
            }
        }
        var yIn = l - t - 0.5 * mm;
        var yOut = l + 1 * mm;
        fCylinder(context, id + "pilot", { "bottomCenter" : vector(0 * mm, yIn, definition.pilotZ), "topCenter" : vector(0 * mm, yOut, definition.pilotZ), "radius" : definition.pilotDiameter / 2 });
        var half = definition.motorSpacing / 2;
        var j = 0;
        for (var mx in [-half, half])
        {
            for (var mz in [-half, half])
            {
                fCylinder(context, id + ("m3_" ~ j), { "bottomCenter" : vector(mx, yIn, definition.pilotZ + mz), "topCenter" : vector(mx, yOut, definition.pilotZ + mz), "radius" : 1.6 * mm });
                j += 1;
            }
        }
        var cutters = qUnion([qCreatedBy(id + "pilot", EntityType.BODY),
            qCreatedBy(id + "m4_0", EntityType.BODY), qCreatedBy(id + "m4_1", EntityType.BODY), qCreatedBy(id + "m4_2", EntityType.BODY), qCreatedBy(id + "m4_3", EntityType.BODY),
            qCreatedBy(id + "cbore_0", EntityType.BODY), qCreatedBy(id + "cbore_1", EntityType.BODY), qCreatedBy(id + "cbore_2", EntityType.BODY), qCreatedBy(id + "cbore_3", EntityType.BODY),
            qCreatedBy(id + "m3_0", EntityType.BODY), qCreatedBy(id + "m3_1", EntityType.BODY), qCreatedBy(id + "m3_2", EntityType.BODY), qCreatedBy(id + "m3_3", EntityType.BODY)]);
        opBoolean(context, id + "holes", {
            "tools" : cutters,
            "targets" : qCreatedBy(id + "body", EntityType.BODY),
            "operationType" : BooleanOperationType.SUBTRACTION
        });
    });
