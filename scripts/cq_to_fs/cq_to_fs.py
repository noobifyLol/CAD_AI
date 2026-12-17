"""CadQuery written by a model -> Onshape FeatureScript.

Reads JSON {"code": "...", "title": "..."} on stdin and prints one JSON line:
  {"ok": true, "featurescript": "...", "cq": {"volume_mm3", "bbox", "solids"}}
  {"ok": false, "stage": "unsafe" | "cadquery" | "unsupported" | "convert", "error": "..."}

The code is checked by guard.py and run with a restricted set of builtins; the caller adds a
time limit. The geometry is traced by scripts/benchcad_fs/convert.py (the converter verified on
the BenchCAD parts), so every operation comes out in world coordinates as the matching
FeatureScript call.
"""
import json
import pathlib
import re
import sys
import traceback

HERE = pathlib.Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
sys.path.insert(0, str(HERE.parent / "benchcad_fs"))

import guard  # noqa: E402
import convert as converter  # noqa: E402
import cadquery as cq  # noqa: E402

HEADER = """FeatureScript 2931;
import(path : "onshape/std/geometry.fs", version : "2931.0");

// {title}: modeled in CadQuery and converted to FeatureScript operation by operation.
// Sizes are millimeters at Scale 100 %.
annotation {{ "Feature Type Name" : "{label}" }}
export const {name} = defineFeature(function(context is Context, id is Id, definition is map)
    precondition
    {{
        annotation {{ "Name" : "Scale (%)" }}
        isInteger(definition.scale, {{ (unitless) : [10, 100, 1000] }} as IntegerBoundSpec);
    }}
    {{
        var u = definition.scale / 100 * millimeter;
"""


def feature_name(title):
    words = re.findall(r"[A-Za-z0-9]+", title)[:6] or ["part"]
    name = words[0].lower() + "".join(w.capitalize() for w in words[1:])
    return ("p" + name) if name[0].isdigit() else name


def line_of(err):
    frames = [f for f in traceback.extract_tb(err.__traceback__) if f.filename == "<model code>"]
    return f" (line {frames[-1].lineno})" if frames else ""


def main():
    request = json.loads(sys.stdin.read())
    code, title = request["code"], (request.get("title") or "AI part").strip()[:60]
    label = re.sub(r'["\\]', "", title)
    try:
        guard.check(code)
    except guard.UnsafeCode as err:
        print(json.dumps({"ok": False, "stage": "unsafe", "error": str(err)}))
        return
    scope = {}

    def run(source):
        scope.update(guard.run(source))
        return scope

    try:
        lines = converter.convert(code, run=run)
    except converter.Unsupported as err:
        print(json.dumps({"ok": False, "stage": "unsupported", "error": str(err)}))
        return
    except Exception as err:  # noqa: BLE001  (the model's code failed in CadQuery)
        stage = "cadquery" if "result" not in scope else "convert"
        print(json.dumps({"ok": False, "stage": stage, "error": f"{type(err).__name__}: {err}{line_of(err)}"[:400]}))
        return
    result = scope["result"]
    solids = result.solids().vals()
    measured = {"solids": len(solids), "volume_mm3": round(sum(s.Volume() for s in solids), 3)}
    if solids:
        box = cq.Compound.makeCompound(solids).BoundingBox()
        measured["bbox"] = [round(v, 3) for v in (box.xmin, box.ymin, box.zmin, box.xmax, box.ymax, box.zmax)]
    text = HEADER.format(title=label, label=label, name=feature_name(title)) + "\n".join(lines) + "\n    });\n"
    print(json.dumps({"ok": True, "featurescript": text, "cq": measured}))


if __name__ == "__main__":
    main()
