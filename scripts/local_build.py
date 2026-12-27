"""Test-build FeatureScript custom features locally, with no Onshape API calls.

Uses the FS-Lite interpreter and OpenCascade builder from onshape-fsgen
(https://github.com/Lucasfrit/onshape-fsgen, MIT), checked out in .fsgen/onshape-fsgen with
its own virtualenv in .fsgen/venv (see README "Local test build").

  .fsgen/venv/Scripts/python scripts/local_build.py part.fs [more.fs ...]
  .fsgen/venv/Scripts/python scripts/local_build.py --stdin        (one file's source on stdin)
  .fsgen/venv/Scripts/python scripts/local_build.py --png out/ part.fs   (also save a 4-view picture)

Prints one JSON object per file: {"file", "ok", "error", "line", "metrics", "seconds"}.
The feature is built with its dialog defaults, like inserting it in a Part Studio.
"""
import json
import pathlib
import sys

ROOT = pathlib.Path(__file__).resolve().parents[1]
import os  # noqa: E402
sys.path.insert(0, os.environ.get("FSGEN_DIR") or str(ROOT / ".fsgen" / "onshape-fsgen"))

from fsgen.fslite import interp as _interp  # noqa: E402
from fsgen.fslite.runner import render_png, run_source  # noqa: E402
from fsgen.fslite.stdlib import QList  # noqa: E402

# FS-Lite fills numeric/boolean/string dialog parameters with their defaults but leaves
# selection parameters (`definition.location is Query;`) undefined. In Onshape an
# unpicked selection is an empty query, so `isQueryEmpty(context, definition.location)`
# is true and the feature uses its default plane. Give query parameters that default.
_original_collect = _interp.Interpreter.collect_parameters


def _collect_with_query_defaults(self, ff, overrides=None):
    definition, params = _original_collect(self, ff, overrides)
    stack = [ff.fn.node.precondition] if ff.fn.node.precondition is not None else []
    while stack:
        node = stack.pop()
        kind = getattr(node, "kind", None)
        if kind == "block":
            stack.extend(node.stmts)
        elif kind == "if":
            stack.extend(x for x in (node.then, node.other) if x is not None)
        elif kind == "exprstmt" and node.expr.kind == "istype" and node.expr.type == "Query":
            target = node.expr.expr
            if target.kind == "member" and target.obj.kind == "name" and target.obj.name == "definition":
                definition.setdefault(target.name, QList([]))
    return definition, params


_interp.Interpreter.collect_parameters = _collect_with_query_defaults

# Onshape's units.fs allows comparing a value with units to the number 0
# (`if (definition.holeRadius > 0)`); only nonzero numbers are an error. FS-Lite rejected it.
_original_compare = _interp.compare


def _compare_with_zero(op, a, b, node):
    plain = lambda v: isinstance(v, (int, float)) and not isinstance(v, bool)
    if plain(b) and b == 0 and isinstance(a, _interp.Q):
        a, b = _interp.mag(a), 0
    elif plain(a) and a == 0 and isinstance(b, _interp.Q):
        a, b = 0, _interp.mag(b)
    return _original_compare(op, a, b, node)


_interp.compare = _compare_with_zero


# Two Onshape behaviours FS-Lite does not cover yet, added here without editing its code:
#   skFitSpline  - smooth curve through points (revolved bottles, vases, organic profiles)
#   opShell      - given a whole BODY (no faces to remove) Onshape hollows it into a closed shell
from fsgen.fslite import stdlib as _std  # noqa: E402
from fsgen.fslite import geom as _G  # noqa: E402
from build123d import Edge as _B3dEdge  # noqa: E402
from OCP.BRepAlgoAPI import BRepAlgoAPI_Cut  # noqa: E402
from OCP.BRepOffsetAPI import BRepOffsetAPI_MakeOffsetShape  # noqa: E402
from OCP.BRepOffset import BRepOffset_Skin  # noqa: E402
from OCP.GeomAbs import GeomAbs_Intersection  # noqa: E402

DIAGNOSTICS = []  # design notes from the current build (see op_boolean below)
FEATURE_MESSAGES = []  # reportFeatureWarning / reportFeatureInfo texts from the current build


def _label(oid, fallback):
    try:
        return str(list(oid)[-1])
    except Exception:
        return fallback


def _piece_name(body):
    """The operation that made a body, as the model wrote it: hubBody, spoke0, rimOuter."""
    try:
        parts = [str(p) for p in list(body.creator)][1:]
    except Exception:
        return "a piece"
    parts = [p for p in parts if p not in ("body", "extrude", "sk", "tidy")] or parts[-1:]
    return ".".join(parts) or "a piece"


def _buried_pieces(tools):
    """(inner, outer) names for union tools that sit completely inside a bigger tool."""
    boxes = [_G.bbox([t.shape]) for t in tools]
    volumes = [_G.props(t.shape, "volume").Mass() for t in tools]
    found = []
    for i, piece in enumerate(tools):
        for j, other in enumerate(tools):
            # Equal volumes are pattern copies lying on their seed: not a design mistake.
            if i == j or volumes[i] <= 0 or volumes[j] <= volumes[i] * (1 + 1e-6):
                continue
            (lo_i, hi_i), (lo_j, hi_j) = boxes[i], boxes[j]
            slack = 1e-7 + 1e-6 * float(max(hi_j - lo_j))
            if (lo_i < lo_j - slack).any() or (hi_i > hi_j + slack).any():
                continue
            cut = BRepAlgoAPI_Cut(piece.shape, other.shape)
            cut.Build()
            if cut.IsDone() and _G.props(cut.Shape(), "volume").Mass() < 1e-6 * volumes[i]:
                found.append((_piece_name(piece), _piece_name(other)))
                break
    return found[:3]


def _floating_pieces(tools):
    """For union tools that touch none of the others: (piece, nearest, gap text). The gap says how
    far off the piece is and, when it floats above or below its neighbour, by how much to move it."""
    from OCP.BRepExtrema import BRepExtrema_DistShapeShape

    boxes = [_G.bbox([t.shape]) for t in tools]
    found = []
    for i, piece in enumerate(tools):
        best = None
        for j, other in enumerate(tools):
            if i == j:
                continue
            dist = BRepExtrema_DistShapeShape(piece.shape, other.shape)
            if not dist.IsDone():
                continue
            gap = dist.Value()
            if best is None or gap < best[0]:
                best = (gap, j)
        if best is None or best[0] <= 1e-7:
            continue  # touches something
        gap, j = best
        (lo_i, hi_i), (lo_j, hi_j) = boxes[i], boxes[j]
        inch = 0.0254
        if lo_i[2] > hi_j[2] - 1e-9:
            move = f'its bottom is {(lo_i[2] - hi_j[2]) / inch:.3g} in above the top of "{_piece_name(tools[j])}": lower it by {(lo_i[2] - hi_j[2]) / inch + 0.02:.3g} in so it sinks 0.02 in'
        elif hi_i[2] < lo_j[2] + 1e-9:
            move = f'its top is {(lo_j[2] - hi_i[2]) / inch:.3g} in below the bottom of "{_piece_name(tools[j])}": raise it by {(lo_j[2] - hi_i[2]) / inch + 0.02:.3g} in so it sinks 0.02 in'
        else:
            move = f'it is {gap / inch:.3g} in away from "{_piece_name(tools[j])}" sideways: move it that far toward it (plus 0.02 in of overlap)'
        found.append((_piece_name(piece), move))
    return found[:3]



def _missing_cutters(tools, targets):
    """Names of subtraction tools that overlap no target at all (a patterned hole that landed off
    the plate). Only for a handful of tools, where checking each one is cheap."""
    from OCP.BRepAlgoAPI import BRepAlgoAPI_Common

    boxes = [_G.bbox([t.shape]) for t in targets]
    missing = []
    for tool in tools:
        lo, hi = _G.bbox([tool.shape])
        hit = False
        for target, (tlo, thi) in zip(targets, boxes):
            if (hi < tlo).any() or (lo > thi).any():
                continue
            common = BRepAlgoAPI_Common(tool.shape, target.shape)
            common.Build()
            if common.IsDone() and _G.props(common.Shape(), "volume").Mass() > 1e-6 * max(_G.props(tool.shape, "volume").Mass(), 1e-15):
                hit = True
                break
        if not hit:
            missing.append(_piece_name(tool))
    return missing


# qEdgeTopologyFilter (the usual way to pick a solid's edges for opFillet/opChamfer). Onshape's
# EdgeTopology values; every edge of a solid is TWO_SIDED (it lies between two faces).
_std.ENUMS.setdefault("EdgeTopology", ["WIRE", "ONE_SIDED", "TWO_SIDED", "LAMINAR"])


def _edge_topology_filter(query, topology):
    wanted = _std.enum_name(topology, "EdgeTopology", "qEdgeTopologyFilter", "edgeTopologyType")

    def keep(_ctx, entity):
        if entity.kind != "EDGE" or entity.body is None:
            return False
        return wanted == ("TWO_SIDED" if entity.body.kind == "solid" else "WIRE")

    return _std.QFilter(_std.need_query(query, "qEdgeTopologyFilter", "queryToFilter"), keep)


# qParallelEdges(query, direction): the straight edges along a direction (a plate's corner edges
# for a corner fillet). Edges are compared with the direction, either way round.
def _parallel_edges(query, direction):
    from fsgen.fslite.values import as_dir3
    want = as_dir3(direction, "qParallelEdges direction")

    def keep(_ctx, entity):
        if entity.kind != "EDGE":
            return False
        d = _G.edge_direction(entity.shape)
        if d is None or abs(abs(float(d @ want)) - 1.0) >= 1e-6:
            return False
        # A cylinder's seam (OCC has one, Onshape's kernel does not) touches a single face.
        if entity.body is None:
            return False
        from OCP.TopAbs import TopAbs_EDGE, TopAbs_FACE
        from OCP.TopExp import TopExp
        from OCP.collections import IndexedDataMap_TopoDS_Shape_List_TopoDS_Shape_TopTools_ShapeMapHasher as TopTools_IndexedDataMapOfShapeListOfShape
        faces_of = TopTools_IndexedDataMapOfShapeListOfShape()
        TopExp.MapShapesAndAncestors_s(entity.body.shape, TopAbs_EDGE, TopAbs_FACE, faces_of)
        index = faces_of.FindIndex(entity.shape)
        if not index:
            return False
        unique = []
        for face in faces_of.FindFromIndex(index):
            if not any(face.IsSame(u) for u in unique):
                unique.append(face)
        return len(unique) == 2

    return _std.QFilter(_std.need_query(query, "qParallelEdges", "queryToFilter"), keep)


# OCCT can report a fillet or chamfer as done and hand back a broken solid when the size is too big
# for the edges (a 0.15 in radius on every edge of a 0.2 in plate came out with MORE volume than
# the plate); Onshape fails that operation, so FS-Lite must too.
_original_blend = _G._blend


def _checked_blend(make, body_shape, edges, size, what):
    from OCP.BRepCheck import BRepCheck_Analyzer
    shape, mk = _original_blend(make, body_shape, edges, size, what)
    if not BRepCheck_Analyzer(shape).IsValid():
        raise _std.FSError(f"{what} failed (size too large for these edges: the result is not a valid solid)")
    return shape, mk


_G._blend = _checked_blend


_original_register = _std.StdLib._register


def _register_with_extras(self):
    _original_register(self)
    FSError = _std.FSError

    def sk_fit_spline(sk, name, m):
        if not isinstance(sk, _G.Sketch) or sk.solved:
            raise FSError("skFitSpline: first argument must be an unsolved sketch from newSketchOnPlane")
        m = _std.need_map(m, "skFitSpline")
        points = _std.req(m, "points", "skFitSpline")
        if not isinstance(points, list) or len(points) < 2:
            raise FSError('skFitSpline: "points" must be an array of at least 2 points')
        world = [sk.plane.to_world(_std.as_point2(p, "skFitSpline point")) for p in points]
        closed = len(world) > 2 and sum((a - b) ** 2 for a, b in zip(world[0], world[-1])) ** 0.5 < 1e-9
        if closed:
            world = world[:-1]
        try:
            edge = _B3dEdge.make_spline([tuple(float(v) for v in p) for p in world], periodic=closed).wrapped
        except Exception as err:
            raise FSError(f"skFitSpline: could not fit a spline through the points ({err})")
        sk.entities.append((name, [edge], bool(m.get("construction", False))))

    self.b["skFitSpline"] = _std.Builtin("skFitSpline", sk_fit_spline)
    self.b["qEdgeTopologyFilter"] = _std.Builtin("qEdgeTopologyFilter", _edge_topology_filter)
    self.b["qParallelEdges"] = _std.Builtin("qParallelEdges", _parallel_edges)

    original_shell = self.b["opShell"]

    def op_shell(ctx, oid, m):
        ctx = _std.need_ctx(ctx)
        m = _std.need_map(m, "opShell")
        ents = _std.need_query(_std.req(m, "entities", "opShell"), "opShell", "entities").eval(ctx)
        if any(e.kind == "FACE" for e in ents):
            return original_shell.fn(ctx, oid, m)
        bodies = [e.body for e in ents if e.kind == "BODY" and e.body is not None and e.body.kind == "solid"]
        if not bodies:
            raise FSError('opShell: "entities" must resolve to faces to remove or solid bodies to hollow')
        t = _std.as_length(_std.req(m, "thickness", "opShell"), "opShell thickness")
        DIAGNOSTICS.append(f'opShell "{_label(oid, "shell")}" hollowed the whole body into a closed shell with no opening, so the '
                           "inside is sealed and cannot be seen. For a cup, mug, bowl, box or any other container, give the face to "
                           'remove instead: "entities" : qCapEntity(id + "<body extrude id>", CapType.END, EntityType.FACE) (the top face).')
        hists, new = [], []
        for body in bodies:
            offset = BRepOffsetAPI_MakeOffsetShape()
            offset.PerformByJoin(body.shape, -abs(t), 1e-6, BRepOffset_Skin, False, False, GeomAbs_Intersection)
            if not offset.IsDone():
                raise FSError("opShell: hollowing failed (wall too thick for the body?)")
            cut = BRepAlgoAPI_Cut(body.shape, offset.Shape())
            cut.Build()
            if not cut.IsDone():
                raise FSError("opShell: hollowing failed")
            hists.append(cut)
            new += [_G.Body(s, body.creator) for s in _G.solids_of(cut.Shape())]
        ctx.commit(oid, _std._MultiHistory(hists), new_bodies=new, removed_bodies=bodies)

    self.b["opShell"] = _std.Builtin("opShell", op_shell)

    # Design diagnostics: booleans that "work" but do nothing are the usual reason a part
    # builds and still looks wrong (holes that miss the body, pieces that never touch).
    original_boolean = self.b["opBoolean"]

    def op_boolean(ctx, oid, m):
        c = _std.need_ctx(ctx)
        solids = lambda: [b for b in c.bodies if b.kind == "solid"]
        volume = lambda bodies: sum(_G.props(b.shape, "volume").Mass() for b in bodies)
        kind = getattr(m.get("operationType"), "name", None) if hasattr(m, "get") else None
        try:
            tools = [e.body for e in _std.need_query(m.get("tools"), "opBoolean", "tools").eval(c)
                     if e.kind == "BODY" and e.body is not None and e.body.kind == "solid"]
        except Exception:
            tools = []
        before_count, before_volume, tools_volume = len(solids()), volume(solids()), volume(tools)
        missing = []
        if kind == "SUBTRACTION" and 2 <= len(tools) <= 24:
            try:
                targets = [e.body for e in _std.need_query(m.get("targets"), "opBoolean", "targets").eval(c)
                           if e.kind == "BODY" and e.body is not None and e.body.kind == "solid" and e.body not in tools]
                missing = _missing_cutters(tools, targets) if targets else []
            except Exception:
                missing = []
        buried = []
        floating = []
        if kind == "UNION" and 2 <= len(tools) <= 12:
            try:
                buried = _buried_pieces(tools)
            except Exception:
                buried = []
            try:
                floating = _floating_pieces(tools)
            except Exception:
                floating = []
        result = original_boolean.fn(ctx, oid, m)
        label = _label(oid, "boolean")
        for inner, outer in buried:
            DIAGNOSTICS.append(f'opBoolean "{label}" (UNION): the piece made by "{inner}" lies completely inside "{outer}", so it '
                               "adds nothing and cannot be seen. A raised hub, boss, rib, post or lip must stand on the face it "
                               "attaches to (start it at that face, for example at z = the body's thickness) and stick out of it.")
        after_count, after_volume = len(solids()), volume(solids())
        if kind == "SUBTRACTION" and tools:
            kept_tools = bool(m.get("keepTools", False))
            removed = before_volume - (0 if kept_tools else tools_volume) - after_volume
            if removed < 1e-6 * max(tools_volume, 1e-12):
                DIAGNOSTICS.append(f'opBoolean "{label}" (SUBTRACTION) removed no material: its tool bodies do not overlap '
                                   "the target, so the requested hole/cut is missing. Position the tool inside the target and "
                                   "extrude it through the full thickness.")
            elif missing:
                names = ", ".join(dict.fromkeys(missing))
                DIAGNOSTICS.append(f'opBoolean "{label}" (SUBTRACTION): {len(missing)} of its {len(tools)} cutter pieces ({names}) miss '
                                   "the part, so those holes/cuts are missing. Every cutter must sit inside the part. A circular "
                                   "pattern turns copies around the sketch origin, which only suits holes on a circle around the "
                                   "origin; holes near the corners of a plate are a 2 x 2 linear pattern (or four separate circles).")
        elif kind == "UNION" and len(tools) >= 2:
            pieces = after_count - (before_count - len(tools))
            if pieces >= 2:
                where = " ".join(f'"{name}" touches nothing: {move}.' for name, move in floating)
                DIAGNOSTICS.append(f'opBoolean "{label}" (UNION) left {pieces} separate pieces: those bodies do not touch. '
                                   + (where + " " if where else "")
                                   + "Move each piece so it overlaps its neighbour (shared volume, not just a gap or an edge).")
        return result

    self.b["opBoolean"] = _std.Builtin("opBoolean", op_boolean)

    # Onshape's feature warnings (a fillet skipped inside try/catch reports one): FS-Lite has no
    # feature panel, so the message is kept as a build note instead of failing as unknown.
    def report_feature_message(ctx, oid, message, *rest):
        FEATURE_MESSAGES.append(str(message))

    for name in ("reportFeatureWarning", "reportFeatureInfo"):
        self.b[name] = _std.Builtin(name, report_feature_message)


_std.StdLib._register = _register_with_extras


def count_manifold_pieces(result):
    """Pieces as Onshape counts them: solids that touch only along an edge or at a point stay
    separate parts in Onshape (Parasolid), while OCC fuses them into one solid. Faces are joined
    only across edges that exactly two faces share."""
    from OCP.TopAbs import TopAbs_EDGE, TopAbs_FACE
    from OCP.TopExp import TopExp
    from OCP.collections import IndexedMap_TopoDS_Shape_TopTools_ShapeMapHasher as TopTools_IndexedMapOfShape
    from OCP.collections import IndexedDataMap_TopoDS_Shape_List_TopoDS_Shape_TopTools_ShapeMapHasher as TopTools_IndexedDataMapOfShapeListOfShape

    total = 0
    for body in result.solids:
        face_index = TopTools_IndexedMapOfShape()
        TopExp.MapShapes_s(body.shape, TopAbs_FACE, face_index)
        parent = list(range(face_index.Extent() + 1))

        def find(i):
            while parent[i] != i:
                parent[i] = parent[parent[i]]
                i = parent[i]
            return i

        faces_of = TopTools_IndexedDataMapOfShapeListOfShape()
        TopExp.MapShapesAndAncestors_s(body.shape, TopAbs_EDGE, TopAbs_FACE, faces_of)
        for k in range(1, faces_of.Extent() + 1):
            ids = sorted({face_index.FindIndex(face) for face in faces_of.FindFromIndex(k)})
            if len(ids) == 2:
                parent[find(ids[0])] = find(ids[1])
        total += len({find(i) for i in range(1, face_index.Extent() + 1)})
    return total


def count_cylinder_faces(result):
    from OCP.BRepAdaptor import BRepAdaptor_Surface
    from OCP.GeomAbs import GeomAbs_Cylinder
    from fsgen.fslite import geom as G

    count = 0
    for body in result.solids:
        for face in G.subshapes(body.shape, G.TopAbs_FACE):
            if BRepAdaptor_Surface(G.TopoDS.Face(face)).GetType() == GeomAbs_Cylinder:
                count += 1
    return count


def count_slanted_faces(result):
    """Faces that are not square to the axes: tilted planes, cones, tilted cylinders, free-form.
    Lets the site check that a "sloped roof" or an "angled arm" really slopes."""
    from OCP.BRepAdaptor import BRepAdaptor_Surface
    from OCP.GeomAbs import GeomAbs_Cylinder, GeomAbs_Plane
    from fsgen.fslite import geom as G

    count = 0
    for body in result.solids:
        for face in G.subshapes(body.shape, G.TopAbs_FACE):
            surface = BRepAdaptor_Surface(G.TopoDS.Face(face))
            kind = surface.GetType()
            if kind == GeomAbs_Plane:
                direction = surface.Plane().Axis().Direction()
            elif kind == GeomAbs_Cylinder:
                direction = surface.Cylinder().Axis().Direction()
            else:
                count += 1
                continue
            if max(abs(direction.X()), abs(direction.Y()), abs(direction.Z())) < 0.999:
                count += 1
    return count


def has_sealed_cavity(result):
    """A solid with more than one shell has a void no opening reaches (an open top box whose
    lip was a full plate came out sealed shut, and nothing noticed)."""
    from OCP.TopAbs import TopAbs_SHELL
    from fsgen.fslite import geom as G

    return any(len(G.subshapes(body.shape, TopAbs_SHELL)) > 1 for body in result.solids)


def build(source, name, png_dir=None):
    DIAGNOSTICS.clear()
    FEATURE_MESSAGES.clear()
    try:
        result = run_source(source)
    except Exception as err:  # interpreter bugs must not look like part failures
        return {"file": name, "ok": None, "error": f"local engine error: {type(err).__name__}: {err}", "line": 0}
    out = {"file": name, "ok": bool(result.ok), "error": result.error, "line": result.error_line, "seconds": round(result.seconds, 2)}
    if result.ok:
        out["notes"] = list(dict.fromkeys(DIAGNOSTICS))[:6]
        if FEATURE_MESSAGES:
            out["featureWarnings"] = list(dict.fromkeys(FEATURE_MESSAGES))[:6]
        try:
            out["metrics"] = result.metrics()
        except Exception as err:
            out["metrics"] = {"error": str(err)}
        try:
            # Round faces (hole bores, posts, fillets): lets the site check "6 holes" really has 6.
            out["metrics"]["cylinder_faces"] = count_cylinder_faces(result)
        except Exception:
            pass
        try:
            out["metrics"]["slanted_faces"] = count_slanted_faces(result)
        except Exception:
            pass
        try:
            pieces = count_manifold_pieces(result)
            if pieces > (out["metrics"].get("bodies") or 0):
                out["notes"].append(f"The part touches itself only along an edge or at a point, so Onshape keeps it as {pieces} separate "
                                    "parts (pieces must share a face or overlap to join).")
                out["metrics"]["bodies"] = pieces
        except Exception as err:
            out["metrics"]["pieces_error"] = str(err)
        try:
            # First, because it decides whether the part is usable at all.
            if has_sealed_cavity(result) and not any("closed shell with no opening" in note for note in out["notes"]):
                out["notes"].insert(0, "The finished part has a hollow inside that is sealed on every side, so it cannot be seen or used. "
                                       "Something covers the opening: a lid, top lip or cap must be a ring around the opening (cut its middle "
                                       "out), or the cavity cutter must be taller so it breaks through the top.")
        except Exception:
            pass
        if not out["metrics"].get("bodies"):
            out["ok"] = False
            out["error"] = "the feature ran but produced no solid body"
        elif (out["metrics"].get("volume_mm3") or 0) < 1e-3:
            # FS-Lite can return a flat, zero-volume body where Onshape fails, e.g. a revolve
            # about the sketch normal ("Revolved face is perpendicular to axis").
            out["ok"] = False
            out["error"] = "the feature produced a flat body with no volume (a revolve axis perpendicular to its sketch, or a zero-depth extrude); Onshape fails on this"
        elif png_dir:
            try:
                out["png"] = str(render_png(result, pathlib.Path(png_dir) / (pathlib.Path(name).stem + ".png"), name))
            except Exception as err:
                out["png_error"] = str(err)
    return out


def main():
    args = sys.argv[1:]
    png_dir = None
    if args[:1] == ["--png"]:
        png_dir, args = args[1], args[2:]
    if args == ["--stdin"]:
        print(json.dumps(build(sys.stdin.read(), "stdin", png_dir)), flush=True)
        return
    for name in args:
        print(json.dumps(build(pathlib.Path(name).read_text(encoding="utf-8"), pathlib.Path(name).name, png_dir)), flush=True)


if __name__ == "__main__":
    main()
