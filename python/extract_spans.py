import json
import math
import re
import sys
from pathlib import Path
from typing import Any
import pymupdf

from font_resolver import (
    build_page_font_xref_map,
    build_page_xref_name_map,
    clean_font_family,
    extract_font_bytes_for_web,
    get_pdf_font_weight,
    is_standard_pdf_font,
    lookup_page_font_xref,
    normalize_key,
    parse_font_weight,
    parse_style_flags,
    reconstruct_embedded_font,
    resolve_font,
    strip_subset_prefix,
)


def srgb_int_to_hex(color_int: int) -> str:
    return f"#{(color_int & 0xFFFFFF):06x}"


def _estimate_letter_spacing(
    chars: list[dict[str, Any]],
    line_dir: list[float],
    fobj: pymupdf.Font | None,
    fsize: float,
    is_embedded_font: bool = False,
) -> float:
    """
    Estimate genuine uniform character tracking (Tc) in PDF points.
    Only runs against the exact reconstructed embedded font and checks pair-wise
    consistency so fallback font width differences never produce fake tracking.
    """
    if not is_embedded_font or fobj is None or len(chars) < 4 or fsize <= 0 or line_dir[0] <= 0.9:
        return 0.0
    try:
        gaps: list[float] = []
        for idx in range(len(chars) - 1):
            c_cur = chars[idx]
            c_nxt = chars[idx + 1]
            ch = c_cur.get("c", "")
            if not ch or ch == " " or not fobj.has_glyph(ord(ch)):
                continue
            dx = float(c_nxt["origin"][0]) - float(c_cur["origin"][0])
            nat = fobj.text_length(ch, fontsize=fsize)
            if nat <= 0 or dx <= 0:
                continue
            gaps.append(dx - nat)

        if len(gaps) < 3:
            return 0.0
        sorted_gaps = sorted(gaps)
        med = sorted_gaps[len(sorted_gaps) // 2]
        if abs(med) < 0.25 or abs(med) > fsize * 0.6:
            return 0.0
        consistent = sum(1 for g in gaps if abs(g - med) <= 0.25)
        if consistent / len(gaps) < 0.6:
            return 0.0
        return round(med, 3)
    except Exception:
        return 0.0


def merge_line_spans(spans: list[dict[str, Any]], line_dir: list[float]) -> list[dict[str, Any]]:
    """Merge fragmented kerning spans on the same line sharing font/size/color/opacity."""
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
            and abs(cur.get("opacity", 1.0) - nxt.get("opacity", 1.0)) < 0.05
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


def _detect_paragraph_alignment(line_spans: list[dict[str, Any]]) -> str:
    if len(line_spans) < 2:
        return "left"
    lefts = [sp["bbox"][0] for sp in line_spans]
    rights = [sp["bbox"][2] for sp in line_spans]
    centers = [(sp["bbox"][0] + sp["bbox"][2]) / 2.0 for sp in line_spans]

    left_spread = max(lefts) - min(lefts)
    right_spread = max(rights) - min(rights)
    center_spread = max(centers) - min(centers)

    # Multi-line paragraphs where all non-final lines align on both left & right edges
    if len(line_spans) >= 3:
        body_rights = rights[:-1]
        if left_spread <= 6.0 and (max(body_rights) - min(body_rights)) <= 6.0 and (max(rights) - min(lefts)) > 80:
            return "justify"
    if center_spread <= 5.0 and left_spread > 6.0:
        return "center"
    if right_spread <= 5.0 and left_spread > 6.0:
        return "right"
    return "left"


def _compute_paragraph_line_height(line_spans: list[dict[str, Any]], font_size: float) -> float:
    if len(line_spans) < 2 or font_size <= 0:
        return 1.2
    deltas = []
    for i in range(len(line_spans) - 1):
        y0 = line_spans[i]["origin"][1] if line_spans[i].get("origin") else line_spans[i]["bbox"][3]
        y1 = line_spans[i + 1]["origin"][1] if line_spans[i + 1].get("origin") else line_spans[i + 1]["bbox"][3]
        dy = y1 - y0
        if 0.5 * font_size <= dy <= 3.5 * font_size:
            deltas.append(dy / font_size)
    if not deltas:
        return 1.2
    deltas.sort()
    mid = deltas[len(deltas) // 2]
    return round(max(0.85, min(3.0, mid)), 3)


def cluster_paragraphs(spans: list[dict[str, Any]], page_idx: int) -> list[dict[str, Any]]:
    """Group consecutive horizontal spans with matching style into editable paragraphs."""
    horizontal = [s for s in spans if s["dir"][0] > 0.9 and s["text"].strip()]
    if not horizontal:
        return []

    horizontal.sort(key=lambda s: (round(s["bbox"][1], 1), s["bbox"][0]))
    paragraphs: list[dict[str, Any]] = []

    def _new_para(first: dict[str, Any]) -> dict[str, Any]:
        return {
            "spans": [first],
            "bbox": list(first["bbox"]),
            "font": first["font"],
            "baseFont": first["baseFont"],
            "cleanFamily": first["cleanFamily"],
            "fontId": first["fontId"],
            "isSubset": first["isSubset"],
            "size": first["size"],
            "colorHex": first["colorHex"],
            "rgb": first["rgb"],
            "opacity": first.get("opacity", 1.0),
            "flags": first["flags"],
            "bold": first["bold"],
            "italic": first["italic"],
            "weight": first["weight"],
            "letterSpacing": first.get("letterSpacing", 0.0),
            "rotation": first["rotation"],
        }

    cur = _new_para(horizontal[0])

    for s in horizontal[1:]:
        last = cur["spans"][-1]
        v_gap = s["bbox"][1] - last["bbox"][3]
        cur_center = (cur["bbox"][0] + cur["bbox"][2]) / 2.0
        s_center = (s["bbox"][0] + s["bbox"][2]) / 2.0
        h_offset = abs(s["bbox"][0] - cur["bbox"][0])
        c_offset = abs(s_center - cur_center)
        r_offset = abs(s["bbox"][2] - last["bbox"][2])
        aligned = (h_offset <= 24.0) or (c_offset <= 12.0) or (r_offset <= 12.0)

        same_style = (
            cur["font"] == s["font"]
            and abs(cur["size"] - s["size"]) < 0.25
            and cur["colorHex"] == s["colorHex"]
            and abs(cur.get("opacity", 1.0) - s.get("opacity", 1.0)) < 0.05
        )
        if same_style and -s["size"] * 0.35 <= v_gap <= s["size"] * 1.45 and aligned:
            cur["spans"].append(s)
            cur["bbox"] = [
                min(cur["bbox"][0], s["bbox"][0]),
                min(cur["bbox"][1], s["bbox"][1]),
                max(cur["bbox"][2], s["bbox"][2]),
                max(cur["bbox"][3], s["bbox"][3]),
            ]
        else:
            paragraphs.append(cur)
            cur = _new_para(s)
    paragraphs.append(cur)

    result = []
    for idx, p in enumerate(paragraphs):
        if len(p["spans"]) < 2:
            continue
        lh = _compute_paragraph_line_height(p["spans"], p["size"])
        align = _detect_paragraph_alignment(p["spans"])
        result.append(
            {
                "id": f"p-{page_idx}-{idx}",
                "text": " ".join(sp["text"].strip() for sp in p["spans"]),
                "bbox": [round(v, 3) for v in p["bbox"]],
                "lines": [sp["bbox"] for sp in p["spans"]],
                "_lineSpans": p["spans"],
                "font": p["font"],
                "baseFont": p["baseFont"],
                "cleanFamily": p["cleanFamily"],
                "fontId": p["fontId"],
                "isSubset": p["isSubset"],
                "size": p["size"],
                "colorHex": p["colorHex"],
                "rgb": p["rgb"],
                "opacity": p["opacity"],
                "flags": p["flags"],
                "bold": p["bold"],
                "italic": p["italic"],
                "weight": p["weight"],
                "letterSpacing": p["letterSpacing"],
                "lineHeight": lh,
                "textAlign": align,
                "rotation": p["rotation"],
            }
        )
    return result


def resolve_image_ext(doc: pymupdf.Document, xref: int) -> str:
    if xref <= 0:
        return "png"
    try:
        info = doc.extract_image(xref)
        if not info:
            return "png"
        if int(info.get("smask", 0) or 0) > 0:
            return "png"
        ext = str(info.get("ext", "png")).lower()
        return "jpg" if ext in ("jpeg", "jpg") else "png"
    except Exception:
        return "png"


def extract_images(doc: pymupdf.Document, page: pymupdf.Page, page_idx: int) -> list[dict[str, Any]]:
    images_out: list[dict[str, Any]] = []
    for idx, info in enumerate(page.get_image_info(xrefs=True)):
        bbox = info.get("bbox")
        if not bbox or len(bbox) < 4:
            continue
        x0, y0, x1, y1 = [round(float(v), 3) for v in bbox[:4]]
        xref = int(info.get("xref", 0) or 0)
        ext = resolve_image_ext(doc, xref)
        src = f"xref_{xref}.{ext}" if xref > 0 else f"page{page_idx + 1}_img{idx}.png"
        images_out.append(
            {
                "id": f"img-{page_idx}-{idx}",
                "xref": xref,
                "bbox": [x0, y0, x1, y1],
                "width": int(info.get("width", 0)),
                "height": int(info.get("height", 0)),
                "rectWidth": round(max(0.1, x1 - x0), 3),
                "rectHeight": round(max(0.1, y1 - y0), 3),
                "src": src,
            }
        )
    return images_out


def span_to_text_element(sp: dict[str, Any]) -> dict[str, Any]:
    x0, y0, x1, y1 = sp["bbox"]
    return {
        "id": sp["id"],
        "text": sp["text"],
        "top": round(float(y0), 3),
        "left": round(float(x0), 3),
        "width": round(max(0.1, float(x1) - float(x0)), 3),
        "height": round(max(0.1, float(y1) - float(y0)), 3),
        "fontId": sp["fontId"],
        "fontFamily": sp.get("cleanFamily") or clean_font_family(sp.get("baseFont", "")),
        "fontName": sp.get("font", sp.get("baseFont", "")),
        "fontSize": sp["size"],
        "color": sp["colorHex"],
        "opacity": sp.get("opacity", 1.0),
        "fontWeight": "bold" if sp.get("bold") else "normal",
        "fontWeightValue": sp.get("weight", 700 if sp.get("bold") else 400),
        "fontStyle": "italic" if sp.get("italic") else "normal",
        "letterSpacing": sp.get("letterSpacing", 0),
        "rotation": sp.get("rotation", 0),
        "flags": sp.get("flags", 0),
        "dir": sp.get("dir", [1.0, 0.0]),
        "origin": [round(float(v), 3) for v in sp["origin"]] if sp.get("origin") else None,
        "ascender": sp.get("ascender"),
        "descender": sp.get("descender"),
    }


def make_font_entry(
    doc: pymupdf.Document,
    font_name: str,
    base_font: str,
    flags: int,
    xref: int | None,
    catalog: dict[str, dict[str, Any]],
) -> str:
    font_id = f"xref_{xref}" if xref else f"font_{normalize_key(base_font) or 'default'}"
    if font_id in catalog:
        return font_id

    is_embedded = False
    if xref:
        try:
            _bname, ext, _ftype, buf = doc.extract_font(xref)
            is_embedded = bool(buf and ext)
        except Exception:
            is_embedded = False

    bold, italic, _serif, _mono = parse_style_flags(base_font or font_name, flags)
    weight = parse_font_weight(base_font or font_name, flags)
    if weight == 400 and xref:
        pdf_w = get_pdf_font_weight(doc, xref)
        if pdf_w is not None:
            weight = pdf_w
            if weight >= 600:
                bold = True
    family = clean_font_family(base_font or font_name)

    catalog[font_id] = {
        "id": font_id,
        "name": base_font or font_name,
        "family": family,
        "cssFamily": f"pdf_{font_id}",
        "weight": weight,
        "bold": bold,
        "italic": italic,
        "isStandard": is_standard_pdf_font(base_font or font_name),
        "isEmbedded": is_embedded,
    }
    return font_id


def extract_document_data(
    pdf_path: str, page_filter: int | None = None, password: str | None = None
) -> dict[str, Any]:
    doc = pymupdf.open(pdf_path)
    pages_out: list[dict[str, Any]] = []
    font_catalog: dict[str, dict[str, Any]] = {}
    font_obj_cache: dict[str, tuple[pymupdf.Font | None, bool]] = {}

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
            xref_name_map = build_page_xref_name_map(page)
            raw_dict = page.get_text("rawdict")
            page_spans: list[dict[str, Any]] = []
            span_counter = 0

            for block in raw_dict.get("blocks", []):
                if block.get("type") != 0:
                    continue
                for line in block.get("lines", []):
                    line_dir = [float(line["dir"][0]), float(line["dir"][1])]
                    rot_deg = round(math.degrees(math.atan2(line_dir[1], line_dir[0])), 2)
                    if rot_deg == 0:
                        rot_deg = 0.0
                    raw_line_spans = []
                    for sp in line.get("spans", []):
                        chars = sp.get("chars", [])
                        if chars:
                            txt = "".join(c.get("c", "") for c in chars).replace("\u00a0", " ")
                        else:
                            txt = sp.get("text", "").replace("\u00a0", " ")
                        if not txt or not txt.strip():
                            continue
                        raw_font_name = sp.get("font", "Helvetica")
                        raw_base_font, is_subset = strip_subset_prefix(raw_font_name)
                        flags = int(sp.get("flags", 0))
                        font_xref = lookup_page_font_xref(xref_map, raw_font_name)
                        base_font = xref_name_map.get(font_xref, raw_base_font) if font_xref else raw_base_font
                        font_name = base_font if font_xref else raw_font_name
                        clean_fam = clean_font_family(base_font)
                        bold, italic, _serif, _mono = parse_style_flags(base_font, flags)
                        weight = parse_font_weight(base_font, flags)
                        color_int = int(sp.get("color", 0))
                        rgb = [round(c, 4) for c in pymupdf.sRGB_to_pdf(color_int)]
                        alpha_int = int(sp.get("alpha", 255))
                        opacity = round(max(0.0, min(1.0, alpha_int / 255.0)), 3)
                        font_id = make_font_entry(doc, font_name, base_font, flags, font_xref, font_catalog)
                        if font_id in font_catalog:
                            weight = font_catalog[font_id]["weight"]
                            bold = font_catalog[font_id]["bold"]
                        fsize = round(float(sp.get("size", 12.0)), 3)

                        if font_id not in font_obj_cache:
                            fobj: pymupdf.Font | None = None
                            is_emb_obj = False
                            if font_xref:
                                repaired = reconstruct_embedded_font(doc, font_xref, base_font)
                                if repaired:
                                    try:
                                        fobj = pymupdf.Font(fontbuffer=repaired[0])
                                        is_emb_obj = True
                                    except Exception:
                                        fobj = None
                            font_obj_cache[font_id] = (fobj, is_emb_obj)

                        cached_fobj, is_emb_obj = font_obj_cache[font_id]
                        letter_spacing = _estimate_letter_spacing(
                            chars, line_dir, cached_fobj, fsize, is_embedded_font=is_emb_obj
                        )

                        raw_line_spans.append(
                            {
                                "text": txt,
                                "font": font_name,
                                "baseFont": base_font,
                                "cleanFamily": clean_fam,
                                "fontId": font_id,
                                "isSubset": is_subset,
                                "fontXref": font_xref,
                                "size": fsize,
                                "colorInt": color_int,
                                "colorHex": srgb_int_to_hex(color_int),
                                "rgb": rgb,
                                "opacity": opacity,
                                "bbox": [round(float(v), 3) for v in sp["bbox"]],
                                "origin": [round(float(v), 3) for v in sp["origin"]],
                                "ascender": round(float(sp["ascender"]), 4) if sp.get("ascender") is not None else None,
                                "descender": round(float(sp["descender"]), 4) if sp.get("descender") is not None else None,
                                "dir": line_dir,
                                "rotation": rot_deg,
                                "flags": flags,
                                "bold": bold,
                                "italic": italic,
                                "weight": weight,
                                "letterSpacing": letter_spacing,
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
                    "images": extract_images(doc, page, page_idx),
                }
            )

        return {"pageCount": len(doc), "fonts": list(font_catalog.values()), "pages": pages_out}
    finally:
        doc.close()


def extract(pdf_path: str, page_filter: int | None = None, password: str | None = None) -> dict[str, Any]:
    data = extract_document_data(pdf_path, page_filter, password)
    for pg in data["pages"]:
        for p in pg["paragraphs"]:
            p.pop("_lineSpans", None)
    return {"pageCount": data["pageCount"], "pages": data["pages"]}


def extract_structure(
    pdf_path: str, page_filter: int | None = None, password: str | None = None
) -> dict[str, Any]:
    data = extract_document_data(pdf_path, page_filter, password)
    pages_struct = []
    for pg in data["pages"]:
        text_elements = [span_to_text_element(sp) for sp in pg["spans"]]
        paragraph_elements = []
        for p in pg["paragraphs"]:
            x0, y0, x1, y1 = p["bbox"]
            line_spans = p.pop("_lineSpans", [])
            paragraph_elements.append(
                {
                    "id": p["id"],
                    "text": p["text"],
                    "top": round(float(y0), 3),
                    "left": round(float(x0), 3),
                    "width": round(max(0.1, float(x1) - float(x0)), 3),
                    "height": round(max(0.1, float(y1) - float(y0)), 3),
                    "fontId": p["fontId"],
                    "fontFamily": p.get("cleanFamily") or clean_font_family(p.get("baseFont", "")),
                    "fontName": p.get("font", p.get("baseFont", "")),
                    "fontSize": p["size"],
                    "color": p["colorHex"],
                    "opacity": p.get("opacity", 1.0),
                    "fontWeight": "bold" if p.get("bold") else "normal",
                    "fontWeightValue": p.get("weight", 700 if p.get("bold") else 400),
                    "fontStyle": "italic" if p.get("italic") else "normal",
                    "letterSpacing": p.get("letterSpacing", 0),
                    "lineHeight": p.get("lineHeight", 1.2),
                    "textAlign": p.get("textAlign", "left"),
                    "rotation": p.get("rotation", 0),
                    "flags": p.get("flags", 0),
                    "lines": [span_to_text_element(ls) for ls in line_spans],
                }
            )
        image_elements = []
        for img in pg["images"]:
            x0, y0, _x1, _y1 = img["bbox"]
            image_elements.append(
                {
                    "id": img["id"],
                    "top": round(float(y0), 3),
                    "left": round(float(x0), 3),
                    "width": img["rectWidth"],
                    "height": img["rectHeight"],
                    "src": img["src"],
                }
            )
        pages_struct.append(
            {
                "pageNumber": pg["page"] + 1,
                "width": pg["width"],
                "height": pg["height"],
                "textElements": text_elements,
                "paragraphElements": paragraph_elements,
                "imageElements": image_elements,
            }
        )

    return {
        "metadata": {"number_of_pages": data["pageCount"]},
        "fonts": data["fonts"],
        "pages": pages_struct,
    }


def _extract_image_bytes(doc: pymupdf.Document, xref: int) -> tuple[bytes, str]:
    info = doc.extract_image(xref)
    if not info or not info.get("image"):
        raise ValueError("Referenced xref is not an image")
    smask = int(info.get("smask", 0) or 0)
    if smask > 0:
        pix = pymupdf.Pixmap(doc, xref)
        if pix.colorspace and pix.colorspace.n > 3:
            pix = pymupdf.Pixmap(pymupdf.csRGB, pix)
        mask = pymupdf.Pixmap(doc, smask)
        merged = pymupdf.Pixmap(pix, mask)
        return merged.tobytes("png"), "image/png"
    ext = str(info.get("ext", "png")).lower()
    ctype = "image/jpeg" if ext in ("jpeg", "jpg") else "image/png"
    return info["image"], ctype


def extract_single_image(pdf_path: str, asset_name: str, out_path: str) -> dict[str, str]:
    base_name = Path(asset_name).name
    doc = pymupdf.open(pdf_path)
    try:
        m_xref = re.fullmatch(r"xref_(\d+)\.(png|jpg|jpeg)", base_name, re.IGNORECASE)
        if m_xref:
            xref = int(m_xref.group(1))
            if xref <= 0 or xref >= doc.xref_length():
                raise ValueError("Image xref not found")
            img_bytes, ctype = _extract_image_bytes(doc, xref)
            Path(out_path).write_bytes(img_bytes)
            return {"contentType": ctype}

        m_page = re.fullmatch(r"page(\d+)_img(\d+)\.(png|jpg|jpeg)", base_name, re.IGNORECASE)
        if m_page:
            page_idx = int(m_page.group(1)) - 1
            img_idx = int(m_page.group(2))
            if page_idx < 0 or page_idx >= len(doc):
                raise ValueError("Image page index out of bounds")
            page = doc[page_idx]
            infos = page.get_image_info(xrefs=True)
            if img_idx < 0 or img_idx >= len(infos):
                raise ValueError("Image index out of bounds on page")
            info = infos[img_idx]
            xref = int(info.get("xref", 0) or 0)
            if xref > 0:
                img_bytes, ctype = _extract_image_bytes(doc, xref)
                Path(out_path).write_bytes(img_bytes)
                return {"contentType": ctype}
            bbox = info.get("bbox")
            if not bbox or len(bbox) < 4:
                raise ValueError("Image bbox missing")
            pix = page.get_pixmap(clip=pymupdf.Rect(bbox[:4]), alpha=True)
            Path(out_path).write_bytes(pix.tobytes("png"))
            return {"contentType": "image/png"}

        raise ValueError("Unsupported embedded image identifier")
    finally:
        doc.close()


def extract_single_font(pdf_path: str, font_id: str, out_path: str) -> dict[str, str]:
    doc = pymupdf.open(pdf_path)
    try:
        raw_bytes, ext, ctype = extract_font_bytes_for_web(doc, font_id)
        Path(out_path).write_bytes(raw_bytes)
        return {"contentType": ctype, "ext": ext}
    finally:
        doc.close()


if __name__ == "__main__":
    args = sys.argv[1:]
    if not args:
        print(
            json.dumps(
                {
                    "error": (
                        "Usage: extract_spans.py <pdf_path> "
                        "[page_index | --mode structure | --extract-image <name> <out_path> | --extract-font <font_id> <out_path>]"
                    )
                }
            )
        )
        sys.exit(1)

    pdf = args[0]
    if len(args) >= 4 and args[1] == "--extract-image":
        print(json.dumps(extract_single_image(pdf, args[2], args[3])))
    elif len(args) >= 4 and args[1] == "--extract-font":
        print(json.dumps(extract_single_font(pdf, args[2], args[3])))
    elif len(args) >= 3 and args[1] == "--mode" and args[2] == "structure":
        pg = int(args[3]) if len(args) > 3 else None
        print(json.dumps(extract_structure(pdf, pg)))
    else:
        pg = int(args[1]) if len(args) > 1 and not args[1].startswith("--") else None
        print(json.dumps(extract(pdf, pg)))
