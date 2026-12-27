"""Fill in 'expected' in tests/fixtures/plane_bezier_vectors.json from planes.py (run on purpose, then review the diff).

    PYTHONPATH=src python scripts/plane_bezier_vectors.py
"""

import json
from pathlib import Path

from lightd.planes import expand_item, flatten

PATH = Path(__file__).resolve().parent.parent / "tests" / "fixtures" / "plane_bezier_vectors.json"

doc = json.loads(PATH.read_text())
for case in doc["cases"]:
    item = case["item"]
    leds, overflow = expand_item(item)
    case["expected"] = {"leds": [[i, round(x, 3), round(y, 3)] for i, x, y in leds], "overflow": overflow,
                        "path_points": len(flatten(item["points"], item.get("handles")))}
PATH.write_text(json.dumps(doc, indent=1) + "\n")
print(f"wrote {len(doc['cases'])} cases to {PATH}")
