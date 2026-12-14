import base64
import binascii
import html
import json
import math
import re
import sys
from pathlib import Path
from typing import Any, Callable
import pymupdf

from font_resolver import (
    build_page_font_xref_map,
    clean_font_family,
    normalize_key,
    parse_font_weight,
    resolve_font,
    resolve_text_runs,
    strip_subset_prefix,
)

MAX_EDITS = 500
MAX_OVERLAYS = 1000
MAX_TEXT_LEN = 50000
MAX_INLINE_IMAGE_BYTES = 5 * 1024 * 1024
ASSET_NAME_RE = re.compile(r"^[a-zA-Z0-9_.-]+$")
INLINE_DATA_URL_RE = re.compile(
    r"^data:image/(png|jpeg|jpg);base64,([A-Za-z0-9+/=\s]+)$",
    re.IGNORECASE,
)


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


def _rect_overlap_ratio(a: pymupdf.Rect, b: pymupdf.Rect) -> float:
    inter = a & b
    if inter.is_empty:
        return 0.0
    area_a = max(1e-6, a.width * a.height)
    area_b = max(1e-6, b.width * b.height)
    return (inter.width * inter.height) / min(area_a, area_b)


def _collect_unedited_spans(
    page: pymupdf.Page,
    edit_rects: list[pymupdf.Rect],
) -> list[dict[str, Any]]:
    """Snapshot all text spans on the page that are NOT covered by any edit rect."""
    unedited: list[dict[str, Any]] = []
    raw_dict = page.get_text("rawdict")
    for block in raw_dict.get("blocks", []):
        if block.get("type") != 0:
            continue
        for line in block.get("lines", []):
            line_dir = [float(line["dir"][0]), float(line["dir"][1])]
            for sp in line.get("spans", []):
                chars = sp.get("chars", [])
                txt = "".join(c.get("c", "") for c in chars).replace("\u00a0", " ") if chars else sp.get("text", "")
                if not txt or not txt.strip():
                    continue
                sb = pymupdf.Rect(sp["bbox"])
                if any(_rect_overlap_ratio(sb, er) > 0.35 for er in edit_rects):
                    continue
                unedited.append(
                    {
                        "text": txt,
                        "bbox": sb,
                        "origin": [float(sp["origin"][0]), float(sp["origin"][1])],
                        "dir": line_dir,
                        "size": float(sp.get("size", 12.0)),
                        "font": sp.get("font", "Helvetica"),
                        "color": int(sp.get("color", 0)),
                        "alpha": int(sp.get("alpha", 255)),
                        "flags": int(sp.get("flags", 0)),
                    }
                )
    return unedited


def _safe_redact_rect(
    rect: pymupdf.Rect,
    dir_vec: list[float] | tuple[float, float],
    unedited_spans: list[dict[str, Any]],
    font_size: float,
) -> pymupdf.Rect:
    """
    Clamp a redaction rectangle strictly away from neighboring unedited spans.
    Because MuPDF redaction deletes any glyph whose font line-box touches the redact rect,
    clamping into the non-overlapping core prevents tight adjacent lines from being deleted.
    """
    r = pymupdf.Rect(rect)
    is_horizontal = abs(float(dir_vec[0])) >= abs(float(dir_vec[1]))

    if is_horizontal:
        h_pad = min(0.35, r.width * 0.04)
        rx0 = r.x0 + h_pad
        rx1 = r.x1 - h_pad
        if rx1 <= rx0:
            rx0, rx1 = r.x0, r.x1

        above_y1: float | None = None
        below_y0: float | None = None
        for u in unedited_spans:
            ub = u["bbox"]
            # Check horizontal overlap
            if ub.x1 <= rx0 + 0.1 or ub.x0 >= rx1 - 0.1:
                continue
            if ub.y0 < r.y0 and ub.y1 > r.y0:
                above_y1 = ub.y1 if above_y1 is None else max(above_y1, ub.y1)
            elif ub.y1 > r.y1 and ub.y0 < r.y1:
                below_y0 = ub.y0 if below_y0 is None else min(below_y0, ub.y0)

        pad_v = min(0.7, max(0.25, font_size * 0.05))
        safe_y0 = max(r.y0 + pad_v, above_y1 + 0.15) if above_y1 is not None else r.y0 + pad_v
        safe_y1 = min(r.y1 - pad_v, below_y0 - 0.15) if below_y0 is not None else r.y1 - pad_v

        if safe_y0 < safe_y1:
            return pymupdf.Rect(rx0, safe_y0, rx1, safe_y1)

        # Heavy overlap above and below: shrink to a thin strip centered away from neighbors
        mid_y = (
            ((above_y1 + below_y0) / 2.0)
            if (above_y1 is not None and below_y0 is not None)
            else ((above_y1 + r.y1) / 2.0 if above_y1 is not None else ((r.y0 + below_y0) / 2.0 if below_y0 is not None else (r.y0 + r.y1) / 2.0))
        )
        mid_y = max(r.y0 + 0.4, min(r.y1 - 0.4, mid_y))
        return pymupdf.Rect(rx0, mid_y - 0.25, rx1, mid_y + 0.25)

    # Vertical / rotated text: clamp along X axis
    v_pad = min(0.35, r.height * 0.04)
    ry0 = r.y0 + v_pad
    ry1 = r.y1 - v_pad
    if ry1 <= ry0:
        ry0, ry1 = r.y0, r.y1

    left_x1: float | None = None
    right_x0: float | None = None
    for u in unedited_spans:
        ub = u["bbox"]
        if ub.y1 <= ry0 + 0.1 or ub.y0 >= ry1 - 0.1:
            continue
        if ub.x0 < r.x0 and ub.x1 > r.x0:
            left_x1 = ub.x1 if left_x1 is None else max(left_x1, ub.x1)
        elif ub.x1 > r.x1 and ub.x0 < r.x1:
            right_x0 = ub.x0 if right_x0 is None else min(right_x0, ub.x0)

    pad_h = min(0.7, max(0.25, font_size * 0.05))
    safe_x0 = max(r.x0 + pad_h, left_x1 + 0.15) if left_x1 is not None else r.x0 + pad_h
    safe_x1 = min(r.x1 - pad_h, right_x0 - 0.15) if right_x0 is not None else r.x1 - pad_h
    if safe_x0 < safe_x1:
        return pymupdf.Rect(safe_x0, ry0, safe_x1, ry1)
    mid_x = (r.x0 + r.x1) / 2.0
    return pymupdf.Rect(mid_x - 0.25, ry0, mid_x + 0.25, ry1)


def _restore_lost_links(
    page: pymupdf.Page,
    saved_links: list[dict[str, Any]],
    deleted_rects: list[pymupdf.Rect],
) -> None:
    """Restore PDF hyperlinks inadvertently removed by area redaction unless explicitly deleted."""
    if not saved_links:
        return
    current_links = page.get_links()
    for lnk in saved_links:
        lrect = pymupdf.Rect(lnk["from"])
        if any(_rect_overlap_ratio(lrect, dr) > 0.75 for dr in deleted_rects):
            continue
        already_there = any(
            _rect_overlap_ratio(lrect, pymupdf.Rect(cur["from"])) > 0.8
            and cur.get("uri") == lnk.get("uri")
            and cur.get("page") == lnk.get("page")
            for cur in current_links
        )
        if not already_there:
            try:
                page.insert_link(lnk)
            except Exception:
                pass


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


def decode_inline_image(data_url: str) -> bytes:
    match = INLINE_DATA_URL_RE.fullmatch(data_url.strip())
    if not match:
        raise ValueError("Unsupported inline image data URL format")
    b64_str = re.sub(r"\s+", "", match.group(2))
    if (len(b64_str) * 3) // 4 > MAX_INLINE_IMAGE_BYTES + 1024:
        raise ValueError("Inline image exceeds max size limit")
    try:
        raw = base64.b64decode(b64_str, validate=True)
    except (binascii.Error, ValueError) as exc:
        raise ValueError("Invalid base64 image payload") from exc
    if len(raw) < 8 or len(raw) > MAX_INLINE_IMAGE_BYTES:
        raise ValueError("Inline image size out of bounds")
    is_png = raw.startswith(b"\x89PNG\r\n\x1a\n")
    is_jpg = raw.startswith(b"\xff\xd8\xff")
    if not (is_png or is_jpg):
        raise ValueError("Only valid PNG or JPEG inline images are supported")
    return raw


def load_image_source(
    item: dict[str, Any], assets_dir: Path | None
) -> tuple[str | None, bytes | None]:
    if item.get("imageFile"):
        return str(resolve_asset_path(assets_dir, item["imageFile"])), None

    for key in ("imageData", "imageSrc"):
        val = item.get(key)
        if not isinstance(val, str) or not val.strip():
            continue
        trimmed = val.strip()
        if trimmed.startswith("data:image/"):
            return None, decode_inline_image(trimmed)
        if ASSET_NAME_RE.fullmatch(trimmed):
            return str(resolve_asset_path(assets_dir, trimmed)), None

    raise ValueError("Missing or invalid image source")


def insert_resolved_image(
    page: pymupdf.Page,
    rect: pymupdf.Rect,
    img_path: str | None,
    img_bytes: bytes | None,
    keep_proportion: bool,
    rotate: int,
) -> None:
    if img_path is not None:
        page.insert_image(
            rect,
            filename=img_path,
            keep_proportion=keep_proportion,
            rotate=rotate,
        )
    elif img_bytes is not None:
        page.insert_image(
            rect,
            stream=img_bytes,
            keep_proportion=keep_proportion,
            rotate=rotate,
        )


def _parse_style_overrides(item: dict[str, Any]) -> tuple[bool | None, bool | None, int | None]:
    fw_val = item.get("fontWeightValue")
    fw = item.get("fontWeight")
    fs = item.get("fontStyle")
    bold_override = None
    italic_override = None
    weight_override: int | None = None

    if isinstance(fw_val, (int, float)) and not isinstance(fw_val, bool):
        w_int = int(fw_val)
        if 100 <= w_int <= 950:
            weight_override = w_int
            bold_override = w_int >= 600

    if isinstance(fw, (int, float)) and not isinstance(fw, bool):
        w_int = int(fw)
        if 100 <= w_int <= 950:
            weight_override = w_int
            bold_override = w_int >= 600
    elif isinstance(fw, str) and fw.strip():
        w = fw.strip().lower()
        if w.isdigit():
            w_int = int(w)
            weight_override = w_int
            bold_override = w_int >= 600
        else:
            bold_override = w in ("bold", "700", "800", "900", "600", "heavy", "semibold", "black")
            if weight_override is None and w != "normal":
                weight_override = parse_font_weight(w)

    if isinstance(fs, str) and fs.strip():
        st = fs.strip().lower()
        italic_override = st in ("italic", "oblique")

    return bold_override, italic_override, weight_override


def _build_doc_font_id_map(doc: pymupdf.Document) -> dict[str, str]:
    id_map: dict[str, str] = {}
    for page in doc:
        for entry in page.get_fonts(full=True):
            xref = int(entry[0])
            basefont = entry[3] or ""
            stripped, _ = strip_subset_prefix(basefont)
            if xref:
                id_map.setdefault(f"xref_{xref}", basefont or stripped)
            norm = normalize_key(stripped)
            if norm:
                id_map.setdefault(f"font_{norm}", basefont or stripped)
    return id_map


def _resolve_custom_font_and_mapping(
    item: dict[str, Any],
    font_mappings: dict[str, Any],
    custom_font_files: dict[str, Any],
    assets_dir: Path | None,
) -> tuple[Path | None, str | None]:
    font_id = item.get("fontId")
    if not isinstance(font_id, str) or not font_id:
        return None, None

    custom_fname = custom_font_files.get(font_id)
    if isinstance(custom_fname, str) and custom_fname:
        return resolve_asset_path(assets_dir, custom_fname), None

    mapped = font_mappings.get(font_id)
    if isinstance(mapped, str) and mapped.strip():
        trimmed = mapped.strip()
        if ASSET_NAME_RE.fullmatch(trimmed) and assets_dir is not None:
            candidate = (assets_dir.resolve() / trimmed).resolve()
            if candidate.parent == assets_dir.resolve() and candidate.is_file():
                return candidate, None
        return None, trimmed

    return None, None


ALIGN_MAP = {
    "left": pymupdf.TEXT_ALIGN_LEFT,
    "center": pymupdf.TEXT_ALIGN_CENTER,
    "right": pymupdf.TEXT_ALIGN_RIGHT,
    "justify": pymupdf.TEXT_ALIGN_JUSTIFY,
}


def _measure_runs_text(
    text: str,
    runs_resolver: Callable[[str], list[tuple[str, pymupdf.Font, str]]],
    fsize: float,
    letter_spacing: float,
) -> float:
    if not text:
        return 0.0
    runs = runs_resolver(text)
    total = 0.0
    char_count = 0
    for seg_txt, seg_font, _src in runs:
        char_count += len(seg_txt)
        try:
            total += seg_font.text_length(seg_txt, fontsize=fsize)
        except Exception:
            total += len(seg_txt) * fsize * 0.5
    if abs(letter_spacing) > 0.01 and char_count > 1:
        total += letter_spacing * (char_count - 1)
    return total


def _append_runs_at(
    tw: pymupdf.TextWriter,
    x: float,
    y: float,
    runs: list[tuple[str, pymupdf.Font, str]],
    fsize: float,
    letter_spacing: float,
    extra_word_space: float = 0.0,
) -> float:
    """Append segmented font runs onto TextWriter at baseline (x, y) and return ending x."""
    cur_x = x
    if abs(letter_spacing) > 0.01 or abs(extra_word_space) > 0.01:
        for seg_txt, seg_font, _src in runs:
            for ch in seg_txt:
                tw.append(pymupdf.Point(cur_x, y), ch, font=seg_font, fontsize=fsize)
                try:
                    adv = seg_font.text_length(ch, fontsize=fsize)
                except Exception:
                    adv = fsize * 0.5
                cur_x += adv + letter_spacing + (extra_word_space if ch == " " else 0.0)
    else:
        for seg_txt, seg_font, _src in runs:
            tw.append(pymupdf.Point(cur_x, y), seg_txt, font=seg_font, fontsize=fsize)
            try:
                cur_x += seg_font.text_length(seg_txt, fontsize=fsize)
            except Exception:
                cur_x += len(seg_txt) * fsize * 0.5
    return cur_x


def _wrap_paragraph_lines(
    text: str,
    max_width: float,
    measure_fn: Callable[[str], float],
) -> list[tuple[str, bool]]:
    """
    Wrap text explicitly against max_width.
    Returns list of (line_str, is_hard_break_or_last) tuples so justify alignment
    skips hard-terminated / final lines.
    """
    wrapped: list[tuple[str, bool]] = []
    paras = text.split("\n")
    safe_width = max(10.0, max_width)

    for p_idx, para in enumerate(paras):
        words = para.split(" ")
        if not para:
            wrapped.append(("", True))
            continue
        cur = ""
        for w in words:
            cand = f"{cur} {w}" if cur else w
            if cur and measure_fn(cand) > safe_width + 0.5:
                wrapped.append((cur, False))
                cur = w
            elif not cur and measure_fn(w) > safe_width + 0.5:
                # Word itself wider than box: split by chars so nothing overflows horizontally
                part = ""
                for ch in w:
                    if part and measure_fn(part + ch) > safe_width + 0.5:
                        wrapped.append((part, False))
                        part = ch
                    else:
                        part += ch
                cur = part
            else:
                cur = cand
        wrapped.append((cur, True))

    return wrapped


def _resolve_edit_origin(
    ed: dict[str, Any],
    page_height: float,
    primary_font: pymupdf.Font,
    fsize: float,
) -> tuple[float, float]:
    """
    Compute exact PDF baseline origin (ox, oy) preserving originalOrigin across
    targetBbox resizes and compensating only for deliberate box movement.
    """
    coord_sys = ed.get("coordSystem", "top-left")
    origin = ed.get("originalOrigin")
    orig_box_raw = ed.get("originalBbox")
    target_box_raw = ed.get("targetBbox")

    if origin and len(origin) >= 2:
        ox = finite_float(origin[0], "origin.x")
        oy = finite_float(origin[1], "origin.y")
        if coord_sys == "bottom-left":
            oy = page_height - oy
        if orig_box_raw and target_box_raw:
            ob = validate_bbox(orig_box_raw, page_height, coord_sys)
            tb = validate_bbox(target_box_raw, page_height, coord_sys)
            dx = tb.x0 - ob.x0
            dy = tb.y0 - ob.y0
            if abs(dx) >= 0.05:
                ox += dx
            if abs(dy) >= 0.05:
                oy += dy
        return ox, oy

    bx_raw = target_box_raw or orig_box_raw
    if bx_raw:
        bx = validate_bbox(bx_raw, page_height, coord_sys)
        ascender = getattr(primary_font, "ascender", 0.9) or 0.9
        return bx.x0, bx.y0 + ascender * fsize

    raise ValueError("Text edit requires originalOrigin, targetBbox, or originalBbox")


def write_text_span(
    page: pymupdf.Page,
    ed: dict[str, Any],
    runs: list[tuple[str, pymupdf.Font, str]],
    runs_resolver: Callable[[str], list[tuple[str, pymupdf.Font, str]]],
    new_text: str,
    fsize: float,
    rgb: tuple[float, float, float],
    opacity: float,
) -> tuple[float, float, float]:
    """
    Draw replacement text onto page and return (ox, oy, end_x) for optional inline reflow.
    """
    mode = ed.get("mode", "span")
    coord_sys = ed.get("coordSystem", "top-left")
    target_box = ed.get("targetBbox") or ed.get("originalBbox")
    primary_font = runs[0][1]
    letter_spacing = finite_float(ed.get("letterSpacing", 0.0), "letterSpacing", -20.0, 100.0)

    if mode == "paragraph" and target_box:
        rect = validate_bbox(target_box, page.rect.height, coord_sys)
        line_height = finite_float(ed.get("lineHeight", 1.2), "lineHeight", 0.7, 4.0)
        align_name = str(ed.get("textAlign") or ed.get("align") or "left").lower()
        if align_name not in ALIGN_MAP:
            align_name = "left"

        wrapped = _wrap_paragraph_lines(
            new_text,
            rect.width,
            lambda s: _measure_runs_text(s, runs_resolver, fsize, letter_spacing),
        )
        line_step = fsize * line_height
        needed_height = max(1, len(wrapped)) * line_step
        if needed_height > rect.height:
            rect.y1 = min(page.rect.height - 2, rect.y0 + needed_height + fsize * 0.35)

        if has_complex_script(new_text):
            css_color = color_to_hex(rgb)
            fw = "bold" if primary_font.is_bold else "normal"
            fs = "italic" if primary_font.is_italic else "normal"
            fam_hint = clean_font_family(str(ed.get("fontName") or ed.get("fontFamily") or "sans-serif"))
            safe_html = (
                f'<div style="font-family:\'{html.escape(fam_hint)}\',sans-serif;'
                f'font-size:{fsize}pt;color:{css_color};opacity:{opacity};'
                f'font-weight:{fw};font-style:{fs};text-align:{align_name};line-height:{line_height};">'
                f"{html.escape(new_text).replace(chr(10), '<br/>')}</div>"
            )
            page.insert_htmlbox(rect, safe_html)
            return rect.x0, rect.y0 + fsize, rect.x1

        ascender = getattr(primary_font, "ascender", 0.9) or 0.9
        start_y = rect.y0 + ascender * fsize
        if ed.get("originalOrigin") and len(ed["originalOrigin"]) >= 2:
            _ox, oy0 = _resolve_edit_origin(ed, page.rect.height, primary_font, fsize)
            start_y = oy0

        tw = pymupdf.TextWriter(page.rect)
        max_end_x = rect.x0
        for idx, (line_str, is_hard_end) in enumerate(wrapped):
            if not line_str:
                continue
            ly = start_y + idx * line_step
            line_runs = runs_resolver(line_str)
            line_w = _measure_runs_text(line_str, runs_resolver, fsize, letter_spacing)
            lx = rect.x0
            extra_ws = 0.0
            if align_name == "center":
                lx = rect.x0 + max(0.0, (rect.width - line_w) / 2.0)
            elif align_name == "right":
                lx = rect.x0 + max(0.0, rect.width - line_w)
            elif align_name == "justify" and not is_hard_end:
                spaces = line_str.count(" ")
                if spaces > 0 and line_w < rect.width:
                    extra_ws = (rect.width - line_w) / spaces
            end_x = _append_runs_at(tw, lx, ly, line_runs, fsize, letter_spacing, extra_ws)
            max_end_x = max(max_end_x, end_x)

        tw.write_text(page, color=rgb, opacity=opacity)
        return rect.x0, start_y, max_end_x

    ox, oy = _resolve_edit_origin(ed, page.rect.height, primary_font, fsize)

    if ed.get("rotation") is not None:
        rot_deg = finite_float(ed["rotation"], "rotation", -360.0, 360.0)
        rad = math.radians(rot_deg)
        cos_a, sin_a = math.cos(rad), math.sin(rad)
    else:
        line_dir = ed.get("dir", [1.0, 0.0])
        cos_a = finite_float(line_dir[0], "dir.x", -1.0, 1.0)
        sin_a = finite_float(line_dir[1], "dir.y", -1.0, 1.0)

    scale_x = finite_float(ed.get("scaleX", 1.0), "scaleX", 0.2, 4.0)
    pt = pymupdf.Point(ox, oy)
    tw = pymupdf.TextWriter(page.rect)
    line_height_mult = finite_float(ed.get("lineHeight", 1.2), "lineHeight", 0.7, 4.0)
    lines = new_text.split("\n")
    line_step = fsize * line_height_mult

    end_x = ox
    for idx, line_txt in enumerate(lines):
        if not line_txt:
            continue
        line_y = oy + idx * line_step
        line_runs = runs if len(lines) == 1 else runs_resolver(line_txt)
        ex = _append_runs_at(tw, ox, line_y, line_runs, fsize, letter_spacing)
        if idx == 0:
            end_x = ex

    needs_morph = abs(sin_a) > 1e-3 or cos_a < 0.999 or abs(scale_x - 1.0) > 1e-3
    if needs_morph:
        # Screen-space direction (cos_a, sin_a) maps to PDF bottom-up rotation matrix (cos, -sin, sin, cos)
        rot_mat = pymupdf.Matrix(cos_a, -sin_a, sin_a, cos_a, 0, 0)
        if abs(scale_x - 1.0) > 1e-3:
            mat = pymupdf.Matrix(scale_x, 0, 0, 1, 0, 0) * rot_mat
        else:
            mat = rot_mat
        tw.write_text(page, color=rgb, opacity=opacity, morph=(pt, mat))
    else:
        tw.write_text(page, color=rgb, opacity=opacity)

    return ox, oy, ox + (end_x - ox) * scale_x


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
    font_mappings = payload.get("fontMappings") or {}
    custom_font_files = payload.get("customFontFiles") or {}
    assets_dir = Path(assets_dir_str) if assets_dir_str else None

    if len(edits) > MAX_EDITS:
        raise ValueError(f"Exceeded max edits limit ({MAX_EDITS})")
    total_overlays = sum(len(g.get("annotations", [])) for g in overlays)
    if total_overlays > MAX_OVERLAYS:
        raise ValueError(f"Exceeded max overlays limit ({MAX_OVERLAYS})")

    doc = pymupdf.open(input_pdf)
    audit: list[dict[str, Any]] = []

    try:
        out_pw = payload.get("password")
        if doc.needs_pass:
            if not out_pw or not doc.authenticate(str(out_pw)):
                raise ValueError("PDF is password-protected")

        doc_font_id_map = _build_doc_font_id_map(doc)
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
                if mode in ("image-delete", "image-replace") or ed.get("type") == "image":
                    image_edits.append(ed)
                else:
                    text_edits.append(ed)

            # Snapshot links and unedited spans BEFORE redaction so tight neighbor lines & links stay safe
            saved_links = page.get_links()
            deleted_rects: list[pymupdf.Rect] = []
            all_edit_rects: list[pymupdf.Rect] = []
            for ed in text_edits:
                coord_sys = ed.get("coordSystem", "top-left")
                if ed.get("originalLines"):
                    for lb in ed["originalLines"]:
                        all_edit_rects.append(validate_bbox(lb, page.rect.height, coord_sys))
                elif ed.get("originalBbox"):
                    all_edit_rects.append(validate_bbox(ed["originalBbox"], page.rect.height, coord_sys))

            unedited_spans = _collect_unedited_spans(page, all_edit_rects) if text_edits else []
            reflow_shifts: list[dict[str, Any]] = []

            # Pass 1: Resolve fonts (per-glyph runs) & safely remove original text glyphs
            resolved_texts = []
            if text_edits:
                for ed in text_edits:
                    new_text = str(ed.get("newText", ""))
                    if len(new_text) > MAX_TEXT_LEN:
                        raise ValueError("Text exceeds max allowed length")
                    fsize = finite_float(ed.get("fontSize", 12.0), "fontSize", 1.0, 500.0)
                    font_id = ed.get("fontId")
                    font_name = str(
                        ed.get("fontName")
                        or ed.get("fontFamily")
                        or (doc_font_id_map.get(font_id) if isinstance(font_id, str) else None)
                        or "Helvetica"
                    )
                    flags = int(ed.get("flags", 0))
                    bold_ov, italic_ov, weight_ov = _parse_style_overrides(ed)
                    custom_font_path, mapped_name = _resolve_custom_font_and_mapping(
                        ed, font_mappings, custom_font_files, assets_dir
                    )

                    def _make_runs_resolver(
                        _fn: str = font_name,
                        _fl: int = flags,
                        _cfp: Path | None = custom_font_path,
                        _mn: str | None = mapped_name,
                        _bo: bool | None = bold_ov,
                        _io: bool | None = italic_ov,
                        _wo: int | None = weight_ov,
                    ) -> Callable[[str], list[tuple[str, pymupdf.Font, str]]]:
                        return lambda s: resolve_text_runs(
                            doc,
                            xref_map,
                            _fn,
                            s,
                            _fl,
                            custom_font_path=_cfp,
                            mapped_font_name=_mn,
                            bold_override=_bo,
                            italic_override=_io,
                            weight_override=_wo,
                        )

                    runs_resolver = _make_runs_resolver()
                    runs = runs_resolver(new_text) if new_text else []
                    font_source = runs[0][2] if runs else "deleted"
                    resolved_texts.append((ed, runs, runs_resolver, font_source, new_text, fsize))

                    # Check if expanding single-line text collides with an inline sibling span on the same baseline
                    coord_sys = ed.get("coordSystem", "top-left")
                    if (
                        new_text
                        and ed.get("mode", "span") != "paragraph"
                        and "\n" not in new_text
                        and ed.get("originalBbox")
                        and abs(float(ed.get("dir", [1.0, 0.0])[0])) > 0.9
                    ):
                        ob = validate_bbox(ed["originalBbox"], page.rect.height, coord_sys)
                        ls = finite_float(ed.get("letterSpacing", 0.0), "letterSpacing", -20.0, 100.0)
                        sx = finite_float(ed.get("scaleX", 1.0), "scaleX", 0.2, 4.0)
                        ox_est = (
                            finite_float(ed["originalOrigin"][0], "origin.x")
                            if ed.get("originalOrigin")
                            else ob.x0
                        )
                        oy_est = (
                            (
                                page.rect.height - finite_float(ed["originalOrigin"][1], "origin.y")
                                if coord_sys == "bottom-left"
                                else finite_float(ed["originalOrigin"][1], "origin.y")
                            )
                            if ed.get("originalOrigin")
                            else ob.y1
                        )
                        new_w = _measure_runs_text(new_text, runs_resolver, fsize, ls) * sx
                        new_x1 = ox_est + new_w

                        inline_sibs = sorted(
                            [
                                u
                                for u in unedited_spans
                                if u["dir"][0] > 0.9
                                and abs(u["origin"][1] - oy_est) <= max(2.0, fsize * 0.2)
                                and u["bbox"].x0 >= ob.x1 - 1.5
                            ],
                            key=lambda u: u["bbox"].x0,
                        )
                        if inline_sibs:
                            first_gap = inline_sibs[0]["bbox"].x0 - ob.x1
                            if -1.5 <= first_gap <= fsize * 1.5 and new_x1 > inline_sibs[0]["bbox"].x0 - 0.5:
                                shift = (new_x1 + max(2.0, first_gap)) - inline_sibs[0]["bbox"].x0
                                prev_end = inline_sibs[0]["bbox"].x1
                                for sib in inline_sibs:
                                    gap_to_prev = sib["bbox"].x0 - prev_end
                                    if sib is not inline_sibs[0] and gap_to_prev > fsize * 1.5:
                                        break
                                    reflow_shifts.append({"span": sib, "shift_x": shift})
                                    prev_end = sib["bbox"].x1

                    line_dir = ed.get("dir", [1.0, 0.0])
                    lines = ed.get("originalLines")
                    if lines:
                        for lb in lines:
                            r = validate_bbox(lb, page.rect.height, coord_sys)
                            if not new_text.strip():
                                deleted_rects.append(r)
                            page.add_redact_annot(
                                _safe_redact_rect(r, line_dir, unedited_spans, fsize),
                                fill=False,
                                cross_out=False,
                            )
                    elif ed.get("originalBbox"):
                        r = validate_bbox(ed["originalBbox"], page.rect.height, coord_sys)
                        if not new_text.strip():
                            deleted_rects.append(r)
                        page.add_redact_annot(
                            _safe_redact_rect(r, line_dir, unedited_spans, fsize),
                            fill=False,
                            cross_out=False,
                        )

                # Also redact inline siblings that need shifting
                if reflow_shifts:
                    moved_ids = {id(rs["span"]) for rs in reflow_shifts}
                    remaining_unedited = [u for u in unedited_spans if id(u) not in moved_ids]
                    for rs in reflow_shifts:
                        sib = rs["span"]
                        page.add_redact_annot(
                            _safe_redact_rect(sib["bbox"], sib["dir"], remaining_unedited, sib["size"]),
                            fill=False,
                            cross_out=False,
                        )

                page.apply_redactions(
                    images=pymupdf.PDF_REDACT_IMAGE_NONE,
                    graphics=pymupdf.PDF_REDACT_LINE_ART_NONE,
                    text=pymupdf.PDF_REDACT_TEXT_REMOVE,
                )
                _restore_lost_links(page, saved_links, deleted_rects)

            # Pass 2: Surgically remove targeted existing images (leaving text & lines untouched)
            if image_edits:
                img_saved_links = page.get_links()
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
                _restore_lost_links(page, img_saved_links, [])

            # Pass 3: Write replacement text (+ reflowed inline siblings)
            for ed, runs, runs_resolver, font_source, new_text, fsize in resolved_texts:
                if not new_text:
                    audit.append({"page": page_idx, "action": "deleted", "fontSource": font_source})
                    continue
                rgb = parse_color(ed.get("color", [0.0, 0.0, 0.0]))
                opacity = finite_float(ed.get("opacity", 1.0), "opacity", 0.0, 1.0)
                write_text_span(page, ed, runs, runs_resolver, new_text, fsize, rgb, opacity)
                audit.append({"page": page_idx, "action": "replaced", "fontSource": font_source})

            for rs in reflow_shifts:
                sib = rs["span"]
                shift_x = rs["shift_x"]
                sib_runs = resolve_text_runs(
                    doc,
                    xref_map,
                    sib["font"],
                    sib["text"],
                    sib["flags"],
                )
                tw_sib = pymupdf.TextWriter(page.rect)
                _append_runs_at(
                    tw_sib,
                    sib["origin"][0] + shift_x,
                    sib["origin"][1],
                    sib_runs,
                    sib["size"],
                    0.0,
                )
                sib_rgb = pymupdf.sRGB_to_pdf(sib["color"])
                sib_op = max(0.0, min(1.0, sib["alpha"] / 255.0))
                tw_sib.write_text(page, color=sib_rgb, opacity=sib_op)

            # Pass 4: Insert replacement images
            for ed in image_edits:
                mode = ed.get("mode")
                has_img = bool(ed.get("imageFile") or ed.get("imageSrc") or ed.get("imageData"))
                if mode == "image-delete" or not has_img:
                    audit.append({"page": page_idx, "action": "image-deleted"})
                    continue
                img_path, img_bytes = load_image_source(ed, assets_dir)
                coord_sys = ed.get("coordSystem", "top-left")
                target_box = ed.get("targetBbox") or ed.get("originalBbox")
                rect = validate_bbox(target_box, page.rect.height, coord_sys)
                insert_resolved_image(
                    page,
                    rect,
                    img_path,
                    img_bytes,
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
                    opacity = finite_float(ann.get("opacity", 1.0), "opacity", 0.0, 1.0)
                    fsize = finite_float(ann.get("fontSize", 12.0), "fontSize", 1.0, 500.0)
                    bold_ov, italic_ov, weight_ov = _parse_style_overrides(ann)
                    font_id = ann.get("fontId")
                    font_name = str(
                        ann.get("fontFamily")
                        or ann.get("fontName")
                        or (doc_font_id_map.get(font_id) if isinstance(font_id, str) else None)
                        or "Helvetica"
                    )
                    custom_font_path, mapped_name = _resolve_custom_font_and_mapping(
                        ann, font_mappings, custom_font_files, assets_dir
                    )
                    runs = resolve_text_runs(
                        doc,
                        xref_map,
                        font_name,
                        txt,
                        int(ann.get("flags", 0)),
                        custom_font_path=custom_font_path,
                        mapped_font_name=mapped_name,
                        bold_override=bold_ov,
                        italic_override=italic_ov,
                        weight_override=weight_ov,
                    )
                    primary_f = runs[0][1]
                    tw = pymupdf.TextWriter(page.rect)
                    has_box_h = ann.get("h") is not None and finite_float(ann.get("h", 0), "h", 0.0) > 0.5
                    if ann.get("coordSystem") == "bottom-left" and has_box_h:
                        r = xywh_to_rect(ann, page.rect.height)
                        if "\n" in txt or (r.width > fsize * 2 and primary_f.text_length(txt, fontsize=fsize) > r.width):
                            wrapped = _wrap_paragraph_lines(
                                txt,
                                r.width,
                                lambda s: _measure_runs_text(s, lambda seg: resolve_text_runs(
                                    doc, xref_map, font_name, seg, int(ann.get("flags", 0)),
                                    custom_font_path=custom_font_path, mapped_font_name=mapped_name,
                                    bold_override=bold_ov, italic_override=italic_ov, weight_override=weight_ov
                                ), fsize, 0.0),
                            )
                            asc = getattr(primary_f, "ascender", 0.9) or 0.9
                            for li, (ltxt, _hard) in enumerate(wrapped):
                                if not ltxt:
                                    continue
                                lruns = resolve_text_runs(
                                    doc, xref_map, font_name, ltxt, int(ann.get("flags", 0)),
                                    custom_font_path=custom_font_path, mapped_font_name=mapped_name,
                                    bold_override=bold_ov, italic_override=italic_ov, weight_override=weight_ov,
                                )
                                _append_runs_at(tw, r.x0, r.y0 + asc * fsize + li * fsize * 1.2, lruns, fsize, 0.0)
                        else:
                            asc = getattr(primary_f, "ascender", 0.9) or 0.9
                            _append_runs_at(tw, r.x0, r.y0 + asc * fsize, runs, fsize, 0.0)
                    else:
                        x = finite_float(ann["x"], "x")
                        y = finite_float(ann["y"], "y")
                        if ann.get("coordSystem") == "bottom-left":
                            y = page.rect.height - y
                        _append_runs_at(tw, x, y, runs, fsize, 0.0)
                    tw.write_text(page, color=rgb, opacity=opacity)

                elif atype in ("image", "signature") and (
                    ann.get("imageFile") or ann.get("imageData") or ann.get("imageSrc")
                ):
                    img_path, img_bytes = load_image_source(ann, assets_dir)
                    r = xywh_to_rect(ann, page.rect.height)
                    insert_resolved_image(
                        page,
                        r,
                        img_path,
                        img_bytes,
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

        save_kwargs: dict[str, Any] = {"garbage": 4, "deflate": True}
        if isinstance(out_pw, str) and len(out_pw) > 0:
            save_kwargs.update(
                {
                    "encryption": pymupdf.PDF_ENCRYPT_AES_256,
                    "user_pw": out_pw,
                    "owner_pw": out_pw,
                    "permissions": (
                        pymupdf.PDF_PERM_PRINT
                        | pymupdf.PDF_PERM_COPY
                        | pymupdf.PDF_PERM_ANNOTATE
                        | pymupdf.PDF_PERM_MODIFY
                    ),
                }
            )
        doc.save(output_pdf, **save_kwargs)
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
