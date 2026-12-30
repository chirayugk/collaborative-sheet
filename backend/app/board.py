"""Read-only views of a sheet's CRDT document, used by the AI features and change recaps.

Nothing here writes to the shared document. AI results reach a sheet only when a person
presses Keep in the browser, which goes through the normal collaborative update path.
"""
import zlib

from pycrdt import Array, Doc, Map, Text

MAX_ELEMENTS = 1000
DIGEST_TEXT = 200


def _number(value) -> float:
    return float(value) if isinstance(value, (int, float)) and value == value and abs(value) < 1e6 else 0.0


def _string(value) -> str:
    return value if isinstance(value, str) else ""


def read_elements(doc: Doc) -> dict[str, dict]:
    """Plain summary of every element, tolerating malformed client data."""
    root = doc.get("elements", type=Map)
    result: dict[str, dict] = {}
    for element_id in sorted(root.keys())[:MAX_ELEMENTS]:
        element = root[element_id]
        if not isinstance(element, Map):
            continue
        frame = element.get("frame")
        frame = frame if isinstance(frame, dict) else {}
        text = element.get("text")
        points = element.get("points")
        result[element_id] = {
            "kind": _string(element.get("kind")),
            "role": _string(element.get("role")),
            "text": str(text)[:20000] if isinstance(text, Text) else "",
            "frame": [round(_number(frame.get(key))) for key in ("x", "y", "w", "h")],
            "color": _string(element.get("color")),
            "image": _string(element.get("imageId")),
            "points": len(points) if isinstance(points, Array) else 0,
        }
    return result


def digest(elements: dict[str, dict]) -> dict[str, list]:
    """Compact per-element fingerprint stored as "what this person last saw"."""
    return {
        element_id: [
            item["kind"],
            item["text"][:DIGEST_TEXT],
            zlib.crc32(repr((item["text"], item["color"], item["image"], item["points"])).encode()),
            item["frame"],
        ]
        for element_id, item in elements.items()
    }


def compare(before: dict[str, list], after: dict[str, list], limit: int = 40) -> dict:
    """Describe the difference between two digests. An element counts once, by its biggest change."""
    counts = {"added": 0, "edited": 0, "moved": 0, "removed": 0}
    items: list[dict] = []

    def note(change: str, kind: str, old: str = "", new: str = ""):
        counts[change] += 1
        items.append({"change": change, "kind": kind[:20], "before": old, "after": new})

    for element_id, (kind, text, checksum, frame) in after.items():
        previous = before.get(element_id)
        if previous is None:
            note("added", kind, new=text)
        elif previous[2] != checksum:
            note("edited", kind, previous[1], text)
        elif list(previous[3]) != list(frame):
            note("moved", kind, new=text)
    for element_id, previous in before.items():
        if element_id not in after:
            note("removed", previous[0], old=previous[1])
    # Text says more than anonymous shapes, and moves matter least.
    items.sort(key=lambda item: (item["change"] == "moved", not (item["before"] or item["after"])))
    return {"counts": counts, "items": items[:limit]}
