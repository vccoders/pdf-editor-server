import json
import sys
from typing import Any
import pymupdf

from font_resolver import (
    build_page_font_xref_map,
    parse_style_flags,
    strip_subset_prefix,
)


def srgb_int_to_hex(color_int: int) -> str:
    return f"#{(color_int & 0xFFFFFF):06x}"


def merge_line_spans(spans: list[dict[str, Any]], line_dir: list[float]) -> list[dict[str, Any]]:
    """Merge fragmented kerning spans on the same line sharing font/size/color."""
    if not spans:
        return []

    merged: list[dict[str, Any]] = []
    cur = dict(spans[0])

    for nxt in spans[1:]:
        same_style = (
            cur["font"] == nxt["font"]
            and abs(cur["size"] - nxt["size"]) < 0.15
            and cur["colorInt"] == nxt["colorInt"]
            and cur["flags"] == nxt["flags"]
        )
        if line_dir[0] > 0.9:
            gap = nxt["bbox"][0] - cur["bbox"][2]
            same_baseline = abs(cur["origin"][1] - nxt["origin"][1]) <= max(1.5, cur["size"] * 0.15)
            close_enough = -cur["size"] * 0.25 <= gap <= cur["size"] * 0.45
        else:
            gap = 0.0
            same_baseline = False
            close_enough = False

        if same_style and same_baseline and close_enough:
            needs_space = (
                gap > cur["size"] * 0.14
                and not cur["text"].endswith(" ")
                and not nxt["text"].startswith(" ")
            )
            cur["text"] += (" " if needs_space else "") + nxt["text"]
            cur["bbox"] = [
                min(cur["bbox"][0], nxt["bbox"][0]),
                min(cur["bbox"][1], nxt["bbox"][1]),
                max(cur["bbox"][2], nxt["bbox"][2]),
                max(cur["bbox"][3], nxt["bbox"][3]),
            ]
        else:
            merged.append(cur)
            cur = dict(nxt)

    merged.append(cur)
    return merged


def cluster_paragraphs(spans: list[dict[str, Any]], page_idx: int) -> list[dict[str, Any]]:
    """Group consecutive horizontal spans with matching style into editable paragraphs."""
    horizontal = [s for s in spans if s["dir"][0] > 0.9 and s["text"].strip()]
    if not horizontal:
        return []

    horizontal.sort(key=lambda s: (round(s["bbox"][1], 1), s["bbox"][0]))
    paragraphs: list[dict[str, Any]] = []
    cur: dict[str, Any] = {
        "spans": [horizontal[0]],
        "bbox": list(horizontal[0]["bbox"]),
        "font": horizontal[0]["font"],
        "baseFont": horizontal[0]["baseFont"],
        "isSubset": horizontal[0]["isSubset"],
        "size": horizontal[0]["size"],
        "colorHex": horizontal[0]["colorHex"],
        "rgb": horizontal[0]["rgb"],
        "flags": horizontal[0]["flags"],
        "bold": horizontal[0]["bold"],
        "italic": horizontal[0]["italic"],
    }

    for s in horizontal[1:]:
        last = cur["spans"][-1]
        v_gap = s["bbox"][1] - last["bbox"][3]
        h_offset = abs(s["bbox"][0] - cur["bbox"][0])
        same_style = (
            cur["font"] == s["font"]
            and abs(cur["size"] - s["size"]) < 0.25
            and cur["colorHex"] == s["colorHex"]
        )
        if same_style and -s["size"] * 0.3 <= v_gap <= s["size"] * 1.4 and h_offset <= 24.0:
            cur["spans"].append(s)
            cur["bbox"] = [
                min(cur["bbox"][0], s["bbox"][0]),
                min(cur["bbox"][1], s["bbox"][1]),
                max(cur["bbox"][2], s["bbox"][2]),
                max(cur["bbox"][3], s["bbox"][3]),
            ]
        else:
            paragraphs.append(cur)
            cur = {
                "spans": [s],
                "bbox": list(s["bbox"]),
                "font": s["font"],
                "baseFont": s["baseFont"],
                "isSubset": s["isSubset"],
                "size": s["size"],
                "colorHex": s["colorHex"],
                "rgb": s["rgb"],
                "flags": s["flags"],
                "bold": s["bold"],
                "italic": s["italic"],
            }
    paragraphs.append(cur)

    result = []
    for idx, p in enumerate(paragraphs):
        if len(p["spans"]) < 2:
            continue
        result.append(
            {
                "id": f"p-{page_idx}-{idx}",
                "text": " ".join(sp["text"].strip() for sp in p["spans"]),
                "bbox": [round(v, 3) for v in p["bbox"]],
                "lines": [sp["bbox"] for sp in p["spans"]],
                "font": p["font"],
                "baseFont": p["baseFont"],
                "isSubset": p["isSubset"],
                "size": p["size"],
                "colorHex": p["colorHex"],
                "rgb": p["rgb"],
                "flags": p["flags"],
                "bold": p["bold"],
                "italic": p["italic"],
            }
        )
    return result


def extract_images(page: pymupdf.Page, page_idx: int) -> list[dict[str, Any]]:
    images_out: list[dict[str, Any]] = []
    for idx, info in enumerate(page.get_image_info(xrefs=True)):
        bbox = info.get("bbox")
        if not bbox or len(bbox) < 4:
            continue
        images_out.append(
            {
                "id": f"img-{page_idx}-{idx}",
                "xref": int(info.get("xref", 0)),
                "bbox": [round(float(v), 3) for v in bbox[:4]],
                "width": int(info.get("width", 0)),
                "height": int(info.get("height", 0)),
            }
        )
    return images_out


def extract(pdf_path: str, page_filter: int | None = None, password: str | None = None) -> dict[str, Any]:
    doc = pymupdf.open(pdf_path)
    pages_out: list[dict[str, Any]] = []

    try:
        if doc.needs_pass:
            if not password or not doc.authenticate(password):
                raise ValueError("PDF is password-protected")
        indices = [page_filter] if page_filter is not None else range(len(doc))
        for page_idx in indices:
            if page_idx < 0 or page_idx >= len(doc):
                continue
            page = doc[page_idx]
            xref_map = build_page_font_xref_map(page)
            raw_dict = page.get_text("dict")
            page_spans: list[dict[str, Any]] = []
            span_counter = 0

            for block in raw_dict.get("blocks", []):
                if block.get("type") != 0:
                    continue
                for line in block.get("lines", []):
                    line_dir = [float(line["dir"][0]), float(line["dir"][1])]
                    raw_line_spans = []
                    for sp in line.get("spans", []):
                        txt = sp.get("text", "").replace("\u00a0", " ")
                        if not txt or not txt.strip():
                            continue
                        font_name = sp.get("font", "Helvetica")
                        base_font, is_subset = strip_subset_prefix(font_name)
                        flags = int(sp.get("flags", 0))
                        bold, italic, _serif, _mono = parse_style_flags(base_font, flags)
                        color_int = int(sp.get("color", 0))
                        rgb = [round(c, 4) for c in pymupdf.sRGB_to_pdf(color_int)]
                        raw_line_spans.append(
                            {
                                "text": txt,
                                "font": font_name,
                                "baseFont": base_font,
                                "isSubset": is_subset,
                                "fontXref": xref_map.get(font_name) or xref_map.get(base_font),
                                "size": round(float(sp.get("size", 12.0)), 3),
                                "colorInt": color_int,
                                "colorHex": srgb_int_to_hex(color_int),
                                "rgb": rgb,
                                "bbox": [round(float(v), 3) for v in sp["bbox"]],
                                "origin": [round(float(v), 3) for v in sp["origin"]],
                                "dir": line_dir,
                                "flags": flags,
                                "bold": bold,
                                "italic": italic,
                            }
                        )

                    for msp in merge_line_spans(raw_line_spans, line_dir):
                        msp.pop("colorInt", None)
                        msp["id"] = f"s-{page_idx}-{span_counter}"
                        span_counter += 1
                        page_spans.append(msp)

            pages_out.append(
                {
                    "page": page_idx,
                    "width": round(float(page.rect.width), 3),
                    "height": round(float(page.rect.height), 3),
                    "rotation": int(page.rotation),
                    "spans": page_spans,
                    "paragraphs": cluster_paragraphs(page_spans, page_idx),
                    "images": extract_images(page, page_idx),
                }
            )

        return {"pageCount": len(doc), "pages": pages_out}
    finally:
        doc.close()


if __name__ == "__main__":
    if len(sys.argv) < 2:
        print(json.dumps({"error": "Usage: extract_spans.py <pdf_path> [page_index]"}))
        sys.exit(1)
    pdf = sys.argv[1]
    pg = int(sys.argv[2]) if len(sys.argv) > 2 else None
    print(json.dumps(extract(pdf, pg)))
