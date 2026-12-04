import html
import json
import math
import re
import sys
from pathlib import Path
from typing import Any
import pymupdf

from font_resolver import build_page_font_xref_map, resolve_font

MAX_EDITS = 500
MAX_OVERLAYS = 1000
MAX_TEXT_LEN = 50000
ASSET_NAME_RE = re.compile(r"^[a-zA-Z0-9_.-]+$")


def finite_float(val: Any, name: str, lo: float | None = None, hi: float | None = None) -> float:
    num = float(val)
    if not math.isfinite(num):
        raise ValueError(f"Non-finite value for {name}")
    if lo is not None:
        num = max(lo, num)
    if hi is not None:
        num = min(hi, num)
    return num


def parse_color(val: Any) -> tuple[float, float, float]:
    if isinstance(val, (list, tuple)) and len(val) >= 3:
        return (
            finite_float(val[0], "color.r", 0.0, 1.0),
            finite_float(val[1], "color.g", 0.0, 1.0),
            finite_float(val[2], "color.b", 0.0, 1.0),
        )
    if isinstance(val, int):
        return pymupdf.sRGB_to_pdf(val)
    if isinstance(val, str):
        s = val.lstrip("#")
        if re.fullmatch(r"[0-9a-fA-F]{6}", s):
            return (
                int(s[0:2], 16) / 255.0,
                int(s[2:4], 16) / 255.0,
                int(s[4:6], 16) / 255.0,
            )
    return (0.0, 0.0, 0.0)


def color_to_hex(rgb: tuple[float, float, float]) -> str:
    r = max(0, min(255, int(round(rgb[0] * 255))))
    g = max(0, min(255, int(round(rgb[1] * 255))))
    b = max(0, min(255, int(round(rgb[2] * 255))))
    return f"#{r:02x}{g:02x}{b:02x}"


def has_complex_script(text: str) -> bool:
    return any(0x0590 <= ord(ch) <= 0x1FFF or 0x2E80 <= ord(ch) <= 0x9FFF for ch in text)


def validate_bbox(raw: Any, page_height: float, coord_system: str = "top-left") -> pymupdf.Rect:
    if not isinstance(raw, (list, tuple)) or len(raw) < 4:
        raise ValueError("Invalid bbox coordinates")
    x0 = finite_float(raw[0], "bbox.x0")
    y0 = finite_float(raw[1], "bbox.y0")
    x1 = finite_float(raw[2], "bbox.x1")
    y1 = finite_float(raw[3], "bbox.y1")
    if coord_system == "bottom-left":
        y0, y1 = page_height - y1, page_height - y0
    if x1 <= x0 or y1 <= y0:
        raise ValueError("Empty or inverted bbox")
    return pymupdf.Rect(x0, y0, x1, y1)


def xywh_to_rect(item: dict[str, Any], page_height: float) -> pymupdf.Rect:
    x = finite_float(item["x"], "x")
    y = finite_float(item["y"], "y")
    w = finite_float(item.get("w", 0), "w", lo=0.1)
    h = finite_float(item.get("h", 0), "h", lo=0.1)
    if item.get("coordSystem") == "bottom-left":
        y = page_height - y - h
    return pymupdf.Rect(x, y, x + w, y + h)


def inset_rect(rect: pymupdf.Rect, font_size: float) -> pymupdf.Rect:
    """Inset vertically by a fraction of a point to protect neighboring tight lines."""
    pad = min(0.7, max(0.25, font_size * 0.05))
    r = pymupdf.Rect(rect)
    if r.height > pad * 3:
        r.y0 += pad
        r.y1 -= pad
    return r


def resolve_asset_path(assets_dir: Path | None, filename: Any) -> Path:
    if assets_dir is None:
        raise ValueError("Asset directory not provided")
    if not isinstance(filename, str) or not ASSET_NAME_RE.fullmatch(filename):
        raise ValueError("Invalid image asset filename")
    root = assets_dir.resolve()
    target = (root / filename).resolve()
    if target.parent != root or not target.is_file():
        raise ValueError("Referenced image asset missing or out of bounds")
    return target


ALIGN_MAP = {
    "left": pymupdf.TEXT_ALIGN_LEFT,
    "center": pymupdf.TEXT_ALIGN_CENTER,
    "right": pymupdf.TEXT_ALIGN_RIGHT,
    "justify": pymupdf.TEXT_ALIGN_JUSTIFY,
}


def write_text_span(
    page: pymupdf.Page,
    ed: dict[str, Any],
    font_obj: pymupdf.Font,
    new_text: str,
    fsize: float,
    rgb: tuple[float, float, float],
) -> None:
    mode = ed.get("mode", "span")
    coord_sys = ed.get("coordSystem", "top-left")

    if mode == "paragraph" and ed.get("originalBbox"):
        rect = validate_bbox(ed["originalBbox"], page.rect.height, coord_sys)
        rect.y1 = max(rect.y1 + fsize * 3, min(page.rect.height - 10, rect.y1 + rect.height))
        align_name = str(ed.get("align", "left")).lower()
        align_val = ALIGN_MAP.get(align_name, pymupdf.TEXT_ALIGN_LEFT)
        if has_complex_script(new_text):
            css_color = color_to_hex(rgb)
            fw = "bold" if font_obj.is_bold else "normal"
            fs = "italic" if font_obj.is_italic else "normal"
            safe_align = align_name if align_name in ALIGN_MAP else "left"
            safe_html = (
                f'<div style="font-size:{fsize}pt;color:{css_color};'
                f'font-weight:{fw};font-style:{fs};text-align:{safe_align};line-height:1.25;">'
                f"{html.escape(new_text)}</div>"
            )
            page.insert_htmlbox(rect, safe_html)
        else:
            tw = pymupdf.TextWriter(page.rect)
            tw.fill_textbox(rect, new_text, font=font_obj, fontsize=fsize, align=align_val)
            tw.write_text(page, color=rgb)
        return

    origin = ed.get("originalOrigin")
    if origin and len(origin) >= 2:
        ox = finite_float(origin[0], "origin.x")
        oy = finite_float(origin[1], "origin.y")
        if coord_sys == "bottom-left":
            oy = page.rect.height - oy
    elif ed.get("originalBbox"):
        bx = validate_bbox(ed["originalBbox"], page.rect.height, coord_sys)
        ox = bx.x0
        oy = bx.y1 - fsize * 0.2
    else:
        raise ValueError("Text edit requires originalOrigin or originalBbox")

    pt = pymupdf.Point(ox, oy)
    line_dir = ed.get("dir", [1.0, 0.0])
    cos_a = finite_float(line_dir[0], "dir.x", -1.0, 1.0)
    sin_a = finite_float(line_dir[1], "dir.y", -1.0, 1.0)

    tw = pymupdf.TextWriter(page.rect)
    tw.append(pt, new_text, font=font_obj, fontsize=fsize)

    if abs(sin_a) > 1e-3 or cos_a < 0.999:
        morph = (pt, pymupdf.Matrix(cos_a, sin_a, -sin_a, cos_a, 0, 0))
        tw.write_text(page, color=rgb, morph=morph)
    else:
        tw.write_text(page, color=rgb)


def apply_edits(
    input_pdf: str,
    payload_path: str,
    output_pdf: str,
    assets_dir_str: str | None = None,
) -> dict[str, Any]:
    with open(payload_path, "r", encoding="utf-8") as f:
        payload = json.load(f)

    edits = payload.get("edits", [])
    overlays = payload.get("overlays", [])
    form_values = payload.get("formValues")
    assets_dir = Path(assets_dir_str) if assets_dir_str else None

    if len(edits) > MAX_EDITS:
        raise ValueError(f"Exceeded max edits limit ({MAX_EDITS})")
    total_overlays = sum(len(g.get("annotations", [])) for g in overlays)
    if total_overlays > MAX_OVERLAYS:
        raise ValueError(f"Exceeded max overlays limit ({MAX_OVERLAYS})")

    doc = pymupdf.open(input_pdf)
    audit: list[dict[str, Any]] = []

    try:
        if doc.needs_pass:
            pw = payload.get("password")
            if not pw or not doc.authenticate(str(pw)):
                raise ValueError("PDF is password-protected")
        edits_by_page: dict[int, list[dict[str, Any]]] = {}
        for ed in edits:
            pg = int(ed.get("page", 0))
            if pg < 0 or pg >= len(doc):
                raise ValueError(f"Edit page index out of bounds: {pg}")
            edits_by_page.setdefault(pg, []).append(ed)

        for page_idx, page_edits in edits_by_page.items():
            page = doc[page_idx]
            xref_map = build_page_font_xref_map(page)

            text_edits = []
            image_edits = []
            for ed in page_edits:
                mode = ed.get("mode", "span")
                if mode in ("image-delete", "image-replace"):
                    image_edits.append(ed)
                else:
                    text_edits.append(ed)

            # Pass 1: Resolve fonts & surgically remove original text glyphs
            resolved_texts = []
            if text_edits:
                for ed in text_edits:
                    new_text = str(ed.get("newText", ""))
                    if len(new_text) > MAX_TEXT_LEN:
                        raise ValueError("Text exceeds max allowed length")
                    fsize = finite_float(ed.get("fontSize", 12.0), "fontSize", 1.0, 500.0)
                    font_name = str(ed.get("fontName", "Helvetica"))
                    flags = int(ed.get("flags", 0))
                    font_obj, source = (
                        resolve_font(doc, xref_map, font_name, new_text, flags)
                        if new_text
                        else (None, "deleted")
                    )
                    resolved_texts.append((ed, font_obj, source, new_text, fsize))

                    coord_sys = ed.get("coordSystem", "top-left")
                    lines = ed.get("originalLines")
                    if lines:
                        for lb in lines:
                            r = validate_bbox(lb, page.rect.height, coord_sys)
                            page.add_redact_annot(inset_rect(r, fsize), fill=False, cross_out=False)
                    elif ed.get("originalBbox"):
                        r = validate_bbox(ed["originalBbox"], page.rect.height, coord_sys)
                        page.add_redact_annot(inset_rect(r, fsize), fill=False, cross_out=False)

                page.apply_redactions(
                    images=pymupdf.PDF_REDACT_IMAGE_NONE,
                    graphics=pymupdf.PDF_REDACT_LINE_ART_NONE,
                    text=pymupdf.PDF_REDACT_TEXT_REMOVE,
                )

            # Pass 2: Surgically remove targeted existing images (leaving text & lines untouched)
            if image_edits:
                for ed in image_edits:
                    coord_sys = ed.get("coordSystem", "top-left")
                    if ed.get("originalBbox"):
                        r = validate_bbox(ed["originalBbox"], page.rect.height, coord_sys)
                        page.add_redact_annot(r, fill=False, cross_out=False)

                page.apply_redactions(
                    images=pymupdf.PDF_REDACT_IMAGE_REMOVE,
                    graphics=pymupdf.PDF_REDACT_LINE_ART_NONE,
                    text=pymupdf.PDF_REDACT_TEXT_NONE,
                )

            # Pass 3: Write replacement text
            for ed, font_obj, font_source, new_text, fsize in resolved_texts:
                if not new_text:
                    audit.append({"page": page_idx, "action": "deleted", "fontSource": font_source})
                    continue
                rgb = parse_color(ed.get("color", [0.0, 0.0, 0.0]))
                write_text_span(page, ed, font_obj, new_text, fsize, rgb)
                audit.append({"page": page_idx, "action": "replaced", "fontSource": font_source})

            # Pass 4: Insert replacement images
            for ed in image_edits:
                mode = ed.get("mode")
                if mode == "image-delete":
                    audit.append({"page": page_idx, "action": "image-deleted"})
                    continue
                img_path = resolve_asset_path(assets_dir, ed.get("imageFile"))
                coord_sys = ed.get("coordSystem", "top-left")
                target_box = ed.get("targetBbox") or ed.get("originalBbox")
                rect = validate_bbox(target_box, page.rect.height, coord_sys)
                page.insert_image(
                    rect,
                    filename=str(img_path),
                    keep_proportion=bool(ed.get("keepProportion", True)),
                    rotate=int(ed.get("rotate", 0)),
                )
                audit.append({"page": page_idx, "action": "image-replaced"})

        # Pass 5: Overlay annotations (text, rect, highlight, draw, image, signature)
        for group in overlays:
            pg = int(group.get("page", 0))
            if pg < 0 or pg >= len(doc):
                raise ValueError(f"Overlay page index out of bounds: {pg}")
            page = doc[pg]
            xref_map = build_page_font_xref_map(page)

            for ann in group.get("annotations", []):
                atype = ann.get("type")
                if atype in ("rect", "highlight"):
                    r = xywh_to_rect(ann, page.rect.height)
                    default_col = "#ffff00" if atype == "highlight" else "#ffffff"
                    default_op = 0.35 if atype == "highlight" else 1.0
                    rgb = parse_color(ann.get("color", default_col))
                    opacity = finite_float(ann.get("opacity", default_op), "opacity", 0.0, 1.0)
                    stroke = parse_color(ann["strokeColor"]) if ann.get("strokeColor") else None
                    stroke_w = finite_float(ann.get("strokeWidth", 1.0), "strokeWidth", 0.0, 50.0)
                    page.draw_rect(r, color=stroke, fill=rgb, fill_opacity=opacity, width=stroke_w)

                elif atype == "text" and ann.get("text"):
                    txt = str(ann["text"])
                    if len(txt) > MAX_TEXT_LEN:
                        raise ValueError("Overlay text exceeds max allowed length")
                    rgb = parse_color(ann.get("color", "#000000"))
                    fsize = finite_float(ann.get("fontSize", 12.0), "fontSize", 1.0, 500.0)
                    x = finite_float(ann["x"], "x")
                    y = finite_float(ann["y"], "y")
                    if ann.get("coordSystem") == "bottom-left":
                        y = page.rect.height - y
                    font_name = str(ann.get("fontFamily") or ann.get("fontName") or "Helvetica")
                    font_obj, _src = resolve_font(doc, xref_map, font_name, txt, int(ann.get("flags", 0)))
                    tw = pymupdf.TextWriter(page.rect)
                    tw.append(pymupdf.Point(x, y), txt, font=font_obj, fontsize=fsize)
                    tw.write_text(page, color=rgb)

                elif atype in ("image", "signature") and ann.get("imageFile"):
                    img_path = resolve_asset_path(assets_dir, ann["imageFile"])
                    r = xywh_to_rect(ann, page.rect.height)
                    page.insert_image(
                        r,
                        filename=str(img_path),
                        keep_proportion=bool(ann.get("keepProportion", True)),
                        rotate=int(ann.get("rotate", 0)),
                    )

                elif atype == "draw" and isinstance(ann.get("points"), list):
                    raw_pts = ann["points"]
                    if len(raw_pts) >= 2:
                        pts = []
                        for p in raw_pts:
                            px = finite_float(p["x"], "point.x")
                            py = finite_float(p["y"], "point.y")
                            if ann.get("coordSystem") == "bottom-left":
                                py = page.rect.height - py
                            pts.append(pymupdf.Point(px, py))
                        rgb = parse_color(ann.get("color", "#000000"))
                        sw = finite_float(ann.get("strokeWidth", 2.0), "strokeWidth", 0.2, 50.0)
                        op = finite_float(ann.get("opacity", 1.0), "opacity", 0.0, 1.0)
                        page.draw_polyline(
                            pts,
                            color=rgb,
                            width=sw,
                            stroke_opacity=op,
                            lineCap=1,
                            lineJoin=1,
                        )

        # Pass 6: Form widget values
        if isinstance(form_values, dict):
            for page in doc:
                for widget in page.widgets():
                    fname = widget.field_name
                    if fname in form_values:
                        widget.field_value = form_values[fname]
                        widget.update()

        try:
            doc.subset_fonts()
        except Exception:
            pass

        doc.save(output_pdf, garbage=4, deflate=True)
        return {"ok": True, "audit": audit, "pageCount": len(doc)}
    finally:
        doc.close()


if __name__ == "__main__":
    if len(sys.argv) < 4:
        print(json.dumps({"error": "Usage: apply_edits.py <input_pdf> <edits_json> <output_pdf> [assets_dir]"}))
        sys.exit(1)
    assets = sys.argv[4] if len(sys.argv) > 4 else None
    res = apply_edits(sys.argv[1], sys.argv[2], sys.argv[3], assets)
    print(json.dumps(res))
