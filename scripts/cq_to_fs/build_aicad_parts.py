"""ai-cad example parts (data/aicad_examples, Apache-2.0) -> FeatureScript.

    .cq-venv/Scripts/python -I scripts/cq_to_fs/build_aicad_parts.py <out_dir>
    node scripts/cq_to_fs/pack_aicad_parts.mjs <out_dir>

Each CadQuery part runs through guard.py (third-party code) with its `if __name__ ==
"__main__":` self-check printout removed, and is traced by the BenchCAD converter. Writes
<out_dir>/<family>.fs and <out_dir>/index.json with CadQuery's own volume and size, which
pack_aicad_parts.mjs compares with the FS-Lite build before a part goes into the library.
"""
import ast
import json
import pathlib
import sys

HERE = pathlib.Path(__file__).resolve().parent
ROOT = HERE.parents[1]
sys.path.insert(0, str(HERE))
sys.path.insert(0, str(HERE.parent / "benchcad_fs"))

import guard  # noqa: E402
import convert as converter  # noqa: E402
import cadquery as cq  # noqa: E402

SOURCE = ROOT / "data" / "aicad_examples"

# file stem -> (family, label, what it is)
PARTS = {
    "conveyor_shaft_unit__cover": ("bearing_cover", "Bearing Cover", "bolted bearing end cover: turned disc with a seal pocket, a spigot and 4 bolt holes on a 104 mm circle"),
    "conveyor_shaft_unit__housing": ("bearing_pedestal", "Bearing Pedestal", "cast shaft support housing with two in-line 80 mm bearing bores, a mounting foot with 4 bolt holes, a cover boss and grease bosses"),
    "conveyor_shaft_unit__shaft": ("conveyor_shaft", "Conveyor Shaft", "40 mm stepped drive shaft with bearing journals and shoulders, one turned profile"),
    "impeller_assembly__bearing_housing": ("bearing_housing", "Bearing Housing", "upright bearing housing plate with a bore and an integral base foot"),
    "impeller_assembly__pulley_shaft": ("pulley_shaft", "Pulley Shaft", "stepped shaft with an integral grooved pulley, one turned part"),
    "piston_crank__connecting_rod": ("connecting_rod", "Connecting Rod", "one-piece connecting rod with an I-beam shank, big end and small end bores"),
    "piston_crank__crankshaft": ("crankshaft", "Crankshaft", "single-throw crankshaft: two main journals, two webs and a crank pin"),
    "piston_crank__gudgeon_pin": ("gudgeon_pin", "Gudgeon Pin", "hollow piston (wrist) pin"),
    "piston_crank__piston": ("piston", "Piston", "piston with ring grooves, a gudgeon pin bore and a hollow skirt"),
    "piston_crank__piston_ring": ("piston_ring", "Piston Ring", "split piston ring"),
    "treasure_chest__base": ("treasure_chest", "Treasure Chest", "open treasure chest box with a floor and walls"),
    "treasure_chest__lid": ("treasure_chest_lid", "Treasure Chest Lid", "barrel-top treasure chest lid"),
    "treasure_chest__hasp_plate": ("hasp_plate", "Hasp Plate", "hasp plate 40 x 50 x 4 mm with a 6 mm latch hole"),
    "treasure_chest__hinge_block": ("hinge_block", "Hinge Block", "hinge block 30 x 25 x 30 mm with a 4 mm pin bore"),
    "table_lamp__base": ("lamp_base", "Lamp Base", "round table lamp base 150 mm across with a central hole for the lamp rod and a cable channel"),
    "table_lamp__shade": ("lamp_shade", "Lamp Shade", "conical lamp shade 120 mm at the bottom, 60 mm at the top, 3 mm wall, with a seating counterbore"),
    "wheel_assembly__wheel_hub": ("wheel_hub", "Wheel Hub", "wheel hub: a flange with a bolt circle, an 80 mm raised hub and a center bore"),
}

HEADER = """FeatureScript 2931;
import(path : "onshape/std/geometry.fs", version : "2931.0");

// {label}: {what}.
// From the ai-cad example projects (Apache-2.0, github.com/ai-cad-labs/ai-cad-example-projects,
// see data/aicad_examples/NOTICE), converted from CadQuery. Sizes are millimeters at Scale 100 %.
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


def without_main_block(code):
    """The program without its top-level `if __name__ == "__main__":` block."""
    tree = ast.parse(code)
    keep = []
    for node in tree.body:
        test = getattr(node, "test", None)
        if isinstance(node, ast.If) and isinstance(test, ast.Compare) and isinstance(test.left, ast.Name) and test.left.id == "__name__":
            continue
        keep.append(node)
    tree.body = keep
    return ast.unparse(tree)


def main():
    out = pathlib.Path(sys.argv[1])
    out.mkdir(parents=True, exist_ok=True)
    index = {}
    for stem, (family, label, what) in PARTS.items():
        code = without_main_block((SOURCE / f"{stem}.py").read_text(encoding="utf-8"))
        scope = {}

        def run(source):
            scope.update(guard.run(source))
            return scope

        try:
            lines = converter.convert(code, run=run)
        except Exception as err:  # noqa: BLE001
            index[family] = {"source": stem, "error": f"{type(err).__name__}: {err}"[:200]}
            print(f"{family}: {index[family]['error']}")
            continue
        solids = scope["result"].solids().vals()
        box = cq.Compound.makeCompound(solids).BoundingBox()
        name = "".join(w.capitalize() if i else w for i, w in enumerate(family.split("_")))
        (out / f"{family}.fs").write_text(HEADER.format(label=label, what=what, name=name) + "\n".join(lines) + "\n    });\n", encoding="utf-8")
        index[family] = {
            "source": stem, "label": label, "what": what, "file": f"{family}.fs", "ops": len(lines),
            "solids": len(solids), "volume_mm3": round(sum(s.Volume() for s in solids), 3),
            "size_mm": [round(box.xlen, 3), round(box.ylen, 3), round(box.zlen, 3)],
        }
        print(f"{family}: {len(lines)} lines, volume {index[family]['volume_mm3']}")
    (out / "index.json").write_text(json.dumps(index, indent=1), encoding="utf-8")


if __name__ == "__main__":
    main()
