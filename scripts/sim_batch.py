"""Runs several FeatureScript files through the Onshape-library simulator (fs_sim) and prints one JSON
line per file: ok, errors, warnings, total volume (in^3), part count, faces and the bounding box (in).
Used by scripts/plan_ops_check.mjs."""
import json, sys
from fs_sim.run import run_feature
from fs_sim.geom import bbox
INCH = 0.0254
for path in sys.argv[1:]:
    r = run_feature(open(path, encoding="utf8").read())
    shapes = r.pop("_shapes", [])
    boxes = [bbox(s) for s in shapes]
    box = None
    if boxes and all(boxes):
        box = [round(min(b[i] for b in boxes) / INCH, 4) for i in range(3)] + [round(max(b[i + 3] for b in boxes) / INCH, 4) for i in range(3)]
    print(json.dumps({"file": path, "ok": r["ok"], "errors": r["errors"][:2], "gaps": r["gaps"][:2], "warnings": [str(w)[:160] for w in r["warnings"]][:3],
                      "volume": round(sum(p["volume_in3"] for p in r["parts"]), 5), "parts": len(r["parts"]), "faces": [p["faces"] for p in r["parts"]], "bbox": box}), flush=True)
