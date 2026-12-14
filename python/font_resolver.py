import hashlib
import json
import os
import re
import struct
from io import BytesIO
from pathlib import Path
from typing import Any, Optional, Tuple
import pymupdf

ROOT_DIR = Path(__file__).resolve().parent.parent
FONTS_DIR = Path(os.environ.get("PDF_FONTS_DIR", str(ROOT_DIR / "fonts")))

SYSTEM_FONT_DIRS = [
    FONTS_DIR,
    Path("/System/Library/Fonts/Supplemental"),
    Path("/System/Library/Fonts"),
    Path("/Library/Fonts"),
    Path("/usr/share/fonts"),
    Path("/usr/local/share/fonts"),
]

_FONT_FILE_CACHE: Optional[dict[str, Path]] = None
_FONT_MAP_CACHE: Optional[dict] = None

# Cache for extracted TTC face bytes: (ttc_path, face_index) -> bytes
_TTC_FACE_CACHE: dict[tuple[str, int], bytes] = {}

# Index of TTC files and their faces: ttc_path -> list of (ps_name_normalized, full_name_normalized, face_index)
_TTC_INDEX_CACHE: Optional[dict[str, list[tuple[str, str, int]]]] = None

# Bounded cache for reconstructed embedded fonts: cache_key -> (bytes, ext)
_RECONSTRUCTED_FONT_CACHE: dict[str, Tuple[bytes, str]] = {}
_MAX_RECONSTRUCTED_CACHE = 64

WHITESPACE_CODEPOINTS = (0x0020, 0x00A0, 0x2002, 0x2003, 0x2009)

# Standard single-byte WinAnsi positions 0x80-0x9F that differ from Latin-1
_WINANSI_EXTRA = {
    0x80: 0x20AC, 0x82: 0x201A, 0x83: 0x0192, 0x84: 0x201E,
    0x85: 0x2026, 0x86: 0x2020, 0x87: 0x2021, 0x88: 0x02C6,
    0x89: 0x2030, 0x8A: 0x0160, 0x8B: 0x2039, 0x8C: 0x0152,
    0x8E: 0x017D, 0x91: 0x2018, 0x92: 0x2019, 0x93: 0x201C,
    0x94: 0x201D, 0x95: 0x2022, 0x96: 0x2013, 0x97: 0x2014,
    0x98: 0x02DC, 0x99: 0x2122, 0x9A: 0x0161, 0x9B: 0x203A,
    0x9C: 0x0153, 0x9E: 0x017E, 0x9F: 0x0178,
}

_STYLE_SUFFIX_RE = re.compile(
    r"(?:[-_, ]+|(?<=[a-z])(?=[A-Z]))"
    r"(BoldItalic|BoldOblique|SemiBoldItalic|DemiBoldItalic|ExtraBoldItalic|"
    r"MediumItalic|LightItalic|ThinItalic|BlackItalic|"
    r"Bold|Italic|Oblique|Regular|Medium|Light|Thin|"
    r"ExtraLight|UltraLight|Semibold|SemiBold|Demibold|DemiBold|"
    r"ExtraBold|UltraBold|Heavy|Black|Condensed|Narrow|Extended|"
    r"MT|PSMT|PS|Std|Pro|W\d+)+$"
    r"|[-_, ]+(Roman|Book|Normal)+$",
    re.IGNORECASE,
)


def load_font_map() -> dict:
    global _FONT_MAP_CACHE
    if _FONT_MAP_CACHE is not None:
        return _FONT_MAP_CACHE
    map_path = FONTS_DIR / "font-map.json"
    if map_path.exists():
        _FONT_MAP_CACHE = json.loads(map_path.read_text(encoding="utf-8"))
    else:
        _FONT_MAP_CACHE = {"aliases": {}, "fallback": ["Liberation Sans", "Arial"]}
    return _FONT_MAP_CACHE


def strip_subset_prefix(font_name: str) -> Tuple[str, bool]:
    """Strip 6-char PDF subset tag like ABCDEF+Arial-BoldMT."""
    if not font_name:
        return "Helvetica", False
    m = re.match(r"^([A-Z]{6})\+(.+)$", font_name)
    if m:
        return m.group(2), True
    return font_name, False


def normalize_key(name: str) -> str:
    return re.sub(r"[^a-z0-9]", "", name.lower())


def clean_font_family(font_name: str) -> str:
    """Return a clean CSS-friendly font family name stripped of subset tags and style suffixes."""
    base_name, _ = strip_subset_prefix(font_name)
    # Handle comma-separated style suffixes like "Calibri,Bold" or "Arial,BoldItalic"
    if "," in base_name:
        base_name = base_name.split(",", 1)[0].strip()
    cleaned = base_name
    for _ in range(4):
        nxt = _STYLE_SUFFIX_RE.sub("", cleaned).strip(" -_,")
        if not nxt or nxt == cleaned:
            break
        cleaned = nxt
    # Normalize standard PostScript names to common CSS family names
    norm = normalize_key(cleaned)
    ps_friendly = {
        "timesnewromanps": "Times New Roman",
        "timesnewroman": "Times New Roman",
        "nimbusroman": "Times New Roman",
        "nimbussans": "Helvetica",
        "nimbusmono": "Courier New",
        "helveticaneue": "Helvetica Neue",
        "arialmt": "Arial",
        "couriernewps": "Courier New",
        "myriadpro": "Myriad Pro",
        "sourcesanspro": "Source Sans Pro",
        "opensans": "Open Sans",
        "notosans": "Noto Sans",
        "notoserif": "Noto Serif",
        "dejavusans": "DejaVu Sans",
        "dejavuserif": "DejaVu Serif",
        "liberationsans": "Liberation Sans",
        "liberationserif": "Liberation Serif",
        "liberationmono": "Liberation Mono",
    }
    if norm in ps_friendly:
        return ps_friendly[norm]
    # Insert spaces in PascalCase families like "TimesNewRoman" -> "Times New Roman"
    if " " not in cleaned and re.search(r"[a-z][A-Z]", cleaned):
        cleaned = re.sub(r"([a-z0-9])([A-Z])", r"\1 \2", cleaned)
    return cleaned or base_name


def is_standard_pdf_font(font_name: str) -> bool:
    base_name, _ = strip_subset_prefix(font_name)
    norm = normalize_key(base_name)
    standard_prefixes = ("helvetica", "times", "courier", "symbol", "zapfdingbats")
    return any(norm.startswith(p) for p in standard_prefixes)


def parse_font_weight(font_name: str, flags: int = 0) -> int:
    """Extract numeric CSS weight (100-900) from font name and PyMuPDF flags."""
    lower = font_name.lower()
    if any(k in lower for k in ("black", "ultrablack", "extrablack")):
        return 900
    if any(k in lower for k in ("heavy", "extrabold", "ultrabold")):
        return 800
    if any(k in lower for k in ("semibold", "demibold", "semi-bold", "demi-bold")):
        return 600
    if bool(flags & getattr(pymupdf, "TEXT_FONT_BOLD", 16)) or any(
        k in lower for k in ("bold", "-bd", ",bold")
    ):
        return 700
    if "medium" in lower or "-md" in lower:
        return 500
    if any(k in lower for k in ("extralight", "ultralight", "extra-light", "ultra-light")):
        return 200
    if "thin" in lower or "hairline" in lower:
        return 100
    if "light" in lower or "-lt" in lower:
        return 300
    return 400


def parse_style_flags(font_name: str, flags: int = 0) -> Tuple[bool, bool, bool, bool]:
    """Return (bold, italic, serif, mono) from font name and PyMuPDF flags."""
    lower = font_name.lower()
    weight = parse_font_weight(font_name, flags)
    bold = weight >= 600
    italic = bool(flags & getattr(pymupdf, "TEXT_FONT_ITALIC", 2)) or any(
        k in lower for k in ("italic", "oblique", "-it", "slant")
    )
    explicit_sans = any(
        k in lower
        for k in (
            "sans",
            "arial",
            "helvetica",
            "calibri",
            "carlito",
            "roboto",
            "inter",
            "lato",
            "poppins",
            "montserrat",
            "nunito",
            "segoe",
            "verdana",
            "tahoma",
            "ubuntu",
            "futura",
            "optima",
            "gill",
            "trebuchet",
            "myriad",
            "dejavusans",
        )
    )
    serif = (not explicit_sans) and (
        bool(flags & getattr(pymupdf, "TEXT_FONT_SERIFED", 4))
        or any(
            k in lower
            for k in (
                "times",
                "serif",
                "georgia",
                "cambria",
                "caladea",
                "garamond",
                "palatino",
                "baskerville",
                "merriweather",
                "charis",
            )
        )
    )
    mono = bool(flags & getattr(pymupdf, "TEXT_FONT_MONOSPACED", 8)) or any(
        k in lower for k in ("courier", "mono", "consolas", "menlo", "monaco", "code")
    )
    return bold, italic, serif, mono


def _scan_font_files() -> dict[str, Path]:
    global _FONT_FILE_CACHE
    if _FONT_FILE_CACHE is not None:
        return _FONT_FILE_CACHE
    index: dict[str, Path] = {}
    for base_dir in SYSTEM_FONT_DIRS:
        if not base_dir.exists():
            continue
        for ext in ("*.ttf", "*.otf", "*.ttc"):
            for p in base_dir.rglob(ext):
                stem_key = normalize_key(p.stem)
                index.setdefault(stem_key, p)
    _FONT_FILE_CACHE = index
    return index


def _build_ttc_index() -> dict[str, list[tuple[str, str, int]]]:
    """Build an index of all TTC files mapping to their face list."""
    global _TTC_INDEX_CACHE
    if _TTC_INDEX_CACHE is not None:
        return _TTC_INDEX_CACHE

    result: dict[str, list[tuple[str, str, int]]] = {}
    try:
        from fontTools.ttLib.ttCollection import TTCollection
    except ImportError:
        _TTC_INDEX_CACHE = result
        return result

    index = _scan_font_files()
    ttc_paths: set[str] = {str(p) for p in index.values() if p.suffix.lower() == ".ttc"}

    for ttc_path in ttc_paths:
        try:
            ttc = TTCollection(ttc_path)
            faces: list[tuple[str, str, int]] = []
            for i, face in enumerate(ttc.fonts):
                name_table = face["name"]
                ps_rec = name_table.getName(6, 3, 1, 0x0409) or name_table.getName(6, 1, 0, 0)
                full_rec = name_table.getName(4, 3, 1, 0x0409) or name_table.getName(4, 1, 0, 0)
                ps_norm = normalize_key(str(ps_rec)) if ps_rec else ""
                full_norm = normalize_key(str(full_rec)) if full_rec else ""
                faces.append((ps_norm, full_norm, i))
            result[ttc_path] = faces
        except Exception:
            continue

    _TTC_INDEX_CACHE = result
    return result


def _extract_ttc_face_bytes(ttc_path: str, face_index: int) -> Optional[bytes]:
    """Extract a single face from a TTC file as standalone TTF/OTF bytes."""
    cache_key = (ttc_path, face_index)
    if cache_key in _TTC_FACE_CACHE:
        return _TTC_FACE_CACHE[cache_key]
    try:
        from fontTools.ttLib.ttCollection import TTCollection

        ttc = TTCollection(ttc_path)
        if face_index < 0 or face_index >= len(ttc.fonts):
            return None
        buf = BytesIO()
        ttc.fonts[face_index].save(buf)
        face_bytes = buf.getvalue()
        _TTC_FACE_CACHE[cache_key] = face_bytes
        return face_bytes
    except Exception:
        return None


def _weight_keywords(weight: int) -> tuple[str, ...]:
    if weight >= 900:
        return ("black", "ultrablack", "extrablack")
    if weight >= 800:
        return ("heavy", "extrabold", "ultrabold", "bold")
    if weight >= 700:
        return ("bold",)
    if weight >= 600:
        return ("semibold", "demibold", "bold")
    if weight == 500:
        return ("medium",)
    if weight <= 100:
        return ("thin", "hairline", "ultralight")
    if weight <= 200:
        return ("extralight", "ultralight", "light")
    if weight <= 300:
        return ("light",)
    return ()


def _find_ttc_face(
    ttc_path: str, bold: bool, italic: bool, target_weight: int = 400
) -> Optional[int]:
    """Find the best matching face index inside a TTC file for requested style and weight."""
    ttc_index = _build_ttc_index()
    faces = ttc_index.get(str(ttc_path))
    if not faces:
        return 0

    want_kws = _weight_keywords(target_weight)
    is_nonstandard_weight = target_weight not in (400, 700)

    def _face_matches(ps: str, full: str, allow_variants: bool) -> bool:
        name = ps or full
        if not allow_variants and any(k in name for k in ("condensed", "narrow", "extended")):
            return False
        has_italic = any(k in name for k in ("italic", "oblique"))
        if has_italic != italic:
            return False
        if is_nonstandard_weight and want_kws:
            return any(k in name for k in want_kws)
        if not allow_variants and any(
            k in name for k in ("ultralight", "extralight", "light", "thin", "medium")
        ):
            return False
        has_bold = any(k in name for k in ("bold", "heavy", "black", "semibold", "demibold"))
        return has_bold == bold

    for allow_var in (False, True):
        for ps_norm, full_norm, idx in faces:
            if _face_matches(ps_norm, full_norm, allow_var):
                return idx

    # Fallback: match bold/italic ignoring intermediate weight
    for ps_norm, full_norm, idx in faces:
        name = ps_norm or full_norm
        has_bold = any(k in name for k in ("bold", "heavy", "black", "semibold", "demibold"))
        has_italic = any(k in name for k in ("italic", "oblique"))
        if has_bold == bold and has_italic == italic:
            return idx

    return 0


def _style_suffixes(bold: bool, italic: bool, target_weight: int = 400) -> list[str]:
    extra: list[str] = []
    for kw in _weight_keywords(target_weight):
        if italic:
            extra.extend([f"{kw}italic", f"{kw}oblique", kw])
        else:
            extra.append(kw)
    if bold and italic:
        base = ["bolditalic", "boldoblique", "bi", "z", ""]
    elif bold:
        base = ["bold", "bd", "b", ""]
    elif italic:
        base = ["italic", "oblique", "it", "i", ""]
    else:
        base = ["regular", ""]
    seen: set[str] = set()
    ordered: list[str] = []
    for item in [*extra, *base]:
        if item not in seen:
            seen.add(item)
            ordered.append(item)
    return ordered


def find_font_file(
    family_candidates: list[str],
    bold: bool,
    italic: bool,
    target_weight: int = 400,
) -> Optional[Path]:
    index = _scan_font_files()
    suffixes = _style_suffixes(bold, italic, target_weight)

    for fam in family_candidates:
        fam_key = normalize_key(fam)
        if not fam_key:
            continue
        for suf in suffixes:
            cand = f"{fam_key}{suf}"
            if cand in index:
                return index[cand]
        # Partial match fallback within same family
        for key, path in index.items():
            if fam_key in key:
                if any(v in key for v in ("condensed", "narrow")) and "narrow" not in fam_key and "condensed" not in fam_key:
                    continue
                if bold and not any(b in key for b in ("bold", "semibold", "heavy", "black")):
                    continue
                if italic and ("italic" not in key and "oblique" not in key):
                    continue
                if not bold and any(b in key for b in ("bold", "heavy", "black")):
                    continue
                if not italic and ("italic" in key or "oblique" in key):
                    continue
                return path
    return None


def load_font_from_path(
    path: Path, bold: bool = False, italic: bool = False, target_weight: int = 400
) -> Optional[pymupdf.Font]:
    """Load a pymupdf.Font from a file path, extracting the matching TTC face if needed."""
    if path.suffix.lower() == ".ttc":
        face_index = _find_ttc_face(str(path), bold, italic, target_weight)
        face_bytes = _extract_ttc_face_bytes(str(path), face_index or 0)
        if face_bytes:
            return pymupdf.Font(fontbuffer=face_bytes)
    return pymupdf.Font(fontfile=str(path))


def font_covers_text(font: pymupdf.Font, text: str) -> bool:
    for ch in text:
        if ch in ("\n", "\r", "\t"):
            continue
        if not font.has_glyph(ord(ch)):
            return False
    return True


def build_page_font_xref_map(page: pymupdf.Page) -> dict[str, int]:
    """Map font base/resource names on a page to their PDF xref."""
    mapping: dict[str, int] = {}
    for entry in page.get_fonts(full=True):
        xref, _ext, _ftype, basefont, name = entry[:5]
        if basefont:
            mapping[basefont] = xref
            stripped, _ = strip_subset_prefix(basefont)
            mapping.setdefault(stripped, xref)
        if name:
            mapping[name] = xref
    return mapping


def build_page_xref_name_map(page: pymupdf.Page) -> dict[int, str]:
    """Map PDF font xref on a page to its untruncated BaseFont (without subset prefix)."""
    mapping: dict[int, str] = {}
    for entry in page.get_fonts(full=True):
        xref = int(entry[0])
        basefont = entry[3] or ""
        if xref and basefont:
            stripped, _ = strip_subset_prefix(basefont)
            mapping.setdefault(xref, stripped or basefont)
    return mapping


def lookup_page_font_xref(page_font_xrefs: dict[str, int], font_name: str) -> Optional[int]:
    """
    Look up PDF font xref by exact name or prefix fallback.
    MuPDF get_text('dict'/'rawdict') truncates font names at ~31 chars (e.g.
    'AAAAAA+AnthropicSerifPrint-Regu' for 'AAAAAA+AnthropicSerifPrint-Regular').
    """
    if not font_name or not page_font_xrefs:
        return None
    stripped, _ = strip_subset_prefix(font_name)
    hit = page_font_xrefs.get(font_name) or page_font_xrefs.get(stripped)
    if hit:
        return hit

    norm_target = normalize_key(stripped)
    if not norm_target:
        return None

    for k, xref in page_font_xrefs.items():
        k_stripped, _ = strip_subset_prefix(k)
        if normalize_key(k_stripped) == norm_target:
            return xref

    # Prefix match for truncated MuPDF font names (e.g. >= 16 chars or full raw >= 28 chars)
    if len(stripped) >= 16 or len(font_name) >= 28:
        for k, xref in page_font_xrefs.items():
            k_stripped, _ = strip_subset_prefix(k)
            k_norm = normalize_key(k_stripped)
            if k_norm.startswith(norm_target) or k_stripped.lower().startswith(stripped.lower()):
                return xref

    if len(norm_target) >= 10:
        matches = []
        for k, xref in page_font_xrefs.items():
            k_stripped, _ = strip_subset_prefix(k)
            if normalize_key(k_stripped).startswith(norm_target):
                matches.append(xref)
        unique_matches = list(dict.fromkeys(matches))
        if len(unique_matches) == 1:
            return unique_matches[0]

    return None


def parse_tounicode_cmap(cmap_bytes: bytes) -> dict[int, int]:
    """Parse PDF /ToUnicode CMap stream into {source_code_or_cid: unicode_codepoint}."""
    text = cmap_bytes.decode("latin1", errors="ignore")
    mapping: dict[int, int] = {}

    for blk in re.findall(r"beginbfchar\s*(.*?)\s*endbfchar", text, re.S):
        for src, dst in re.findall(r"<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]+)>", blk):
            cid = int(src, 16)
            if len(dst) <= 8:
                raw = bytes.fromhex(dst.zfill(4 if len(dst) <= 4 else 8))
                try:
                    uni = raw.decode("utf-16-be")
                    if len(uni) == 1:
                        mapping[cid] = ord(uni)
                except Exception:
                    pass

    for blk in re.findall(r"beginbfrange\s*(.*?)\s*endbfrange", text, re.S):
        for s1, s2, d1 in re.findall(
            r"<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]+)>", blk
        ):
            c1, c2 = int(s1, 16), int(s2, 16)
            raw = bytes.fromhex(d1.zfill(4 if len(d1) <= 4 else 8))
            try:
                u0 = ord(raw.decode("utf-16-be"))
                for offset, cid in enumerate(range(c1, min(c2, c1 + 4096) + 1)):
                    mapping[cid] = u0 + offset
            except Exception:
                pass
        for s1, s2, arr in re.findall(
            r"<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]+)>\s*\[(.*?)\]", blk, re.S
        ):
            c1, c2 = int(s1, 16), int(s2, 16)
            dsts = re.findall(r"<([0-9a-fA-F]+)>", arr)
            for idx, d in enumerate(dsts):
                if c1 + idx > c2:
                    break
                raw = bytes.fromhex(d.zfill(4 if len(d) <= 4 else 8))
                try:
                    uni = raw.decode("utf-16-be")
                    if len(uni) == 1:
                        mapping[c1 + idx] = ord(uni)
                except Exception:
                    pass

    return mapping


def _parse_cid_to_gid_map(doc: pymupdf.Document, font_xref: int) -> dict[int, int]:
    """Read /DescendantFonts[0] /CIDToGIDMap stream if non-Identity."""
    result: dict[int, int] = {}
    try:
        df_type, df_val = doc.xref_get_key(font_xref, "DescendantFonts")
        if df_type != "array":
            return result
        m = re.search(r"(\d+)\s+0\s+R", df_val)
        if not m:
            return result
        desc_xref = int(m.group(1))
        ctog_type, ctog_val = doc.xref_get_key(desc_xref, "CIDToGIDMap")
        if ctog_type != "xref":
            return result
        stream_xref = int(ctog_val.split()[0])
        raw = doc.xref_stream(stream_xref)
        if not raw:
            return result
        for cid in range(len(raw) // 2):
            gid = struct.unpack(">H", raw[cid * 2 : cid * 2 + 2])[0]
            if gid > 0:
                result[cid] = gid
    except Exception:
        pass
    return result


def _parse_simple_encoding(doc: pymupdf.Document, font_xref: int) -> tuple[dict[int, int], dict[int, str]]:
    """Parse /Encoding (/WinAnsiEncoding, /MacRomanEncoding, /Differences) -> (code->cp, code->gname)."""
    code_to_cp: dict[int, int] = {}
    code_to_gname: dict[int, str] = {}
    try:
        from fontTools.agl import toUnicode
    except ImportError:
        toUnicode = None  # type: ignore[assignment]

    try:
        enc_type, enc_val = doc.xref_get_key(font_xref, "Encoding")
        base_enc = ""
        diff_str = ""
        if enc_type == "name":
            base_enc = enc_val.lstrip("/")
        elif enc_type in ("dict", "xref"):
            enc_obj = enc_val
            if enc_type == "xref":
                enc_xref = int(enc_val.split()[0])
                enc_obj = doc.xref_object(enc_xref)
            m_base = re.search(r"/BaseEncoding\s+/([A-Za-z0-9]+)", enc_obj)
            if m_base:
                base_enc = m_base.group(1)
            m_diff = re.search(r"/Differences\s*\[(.*?)\]", enc_obj, re.S)
            if m_diff:
                diff_str = m_diff.group(1)

        if base_enc == "MacRomanEncoding":
            for code in range(32, 256):
                try:
                    ch = bytes([code]).decode("mac_roman")
                    if len(ch) == 1:
                        code_to_cp[code] = ord(ch)
                except Exception:
                    pass
        elif base_enc in ("WinAnsiEncoding", "StandardEncoding", ""):
            for code in range(32, 256):
                if code in _WINANSI_EXTRA:
                    code_to_cp[code] = _WINANSI_EXTRA[code]
                elif code >= 0xA0 or 0x20 <= code <= 0x7E:
                    code_to_cp[code] = code

        if diff_str:
            cur_code = 0
            for tok in re.findall(r"\d+|/[A-Za-z0-9._-]+", diff_str):
                if tok.startswith("/"):
                    gname = tok[1:]
                    code_to_gname[cur_code] = gname
                    if toUnicode is not None:
                        uni = toUnicode(gname)
                        if len(uni) == 1:
                            code_to_cp[cur_code] = ord(uni)
                    cur_code += 1
                else:
                    cur_code = int(tok)
    except Exception:
        pass
    return code_to_cp, code_to_gname


def _has_real_glyph(tt: Any, gname: str, cp: int) -> bool:
    """Return True if glyph has visible outlines or is an intentional whitespace codepoint."""
    if cp in WHITESPACE_CODEPOINTS:
        return True
    try:
        if "glyf" in tt:
            glyf = tt["glyf"]
            return gname in glyf and glyf[gname].numberOfContours != 0
        if "CFF " in tt:
            cff_top = tt["CFF "].cff.topDictIndex[0]
            cs = cff_top.CharStrings[gname]
            cs.decompile()
            return len(getattr(cs, "program", [])) > 1
    except Exception:
        return True
    return True


def _build_unicode_cmap_table(unicode_map: dict[int, str]) -> Any:
    """Build a valid Windows + Unicode SFNT cmap table covering BMP and supplementary planes."""
    from fontTools.ttLib import newTable
    from fontTools.ttLib.tables._c_m_a_p import CmapSubtable

    bmp = {cp: gn for cp, gn in unicode_map.items() if 0 < cp <= 0xFFFF}
    # Ensure standard ASCII space is always mapped if NBSP (0xA0) was used by TextWriter
    if 0x00A0 in bmp and 0x0020 not in bmp:
        bmp[0x0020] = bmp[0x00A0]
    elif 0x0020 in bmp and 0x00A0 not in bmp:
        bmp[0x00A0] = bmp[0x0020]

    cmap_table = newTable("cmap")
    cmap_table.tableVersion = 0
    tables = []

    for plat, enc in ((3, 1), (0, 3)):
        sub4 = CmapSubtable.newSubtable(4)
        sub4.platformID = plat
        sub4.platEncID = enc
        sub4.language = 0
        sub4.cmap = dict(bmp)
        tables.append(sub4)

    if any(cp > 0xFFFF for cp in unicode_map):
        full = {cp: gn for cp, gn in unicode_map.items() if cp > 0}
        if 0x00A0 in full and 0x0020 not in full:
            full[0x0020] = full[0x00A0]
        sub12 = CmapSubtable.newSubtable(12)
        sub12.platformID = 3
        sub12.platEncID = 10
        sub12.language = 0
        sub12.cmap = full
        tables.append(sub12)

    cmap_table.tables = tables
    return cmap_table


def _ensure_browser_sfnt_tables(
    tt: Any, family_name: str, style_name: str, weight: int = 400
) -> None:
    """Ensure minimal OS/2, name, and post tables exist and embedding is unrestricted for browser OTS."""
    from fontTools.ttLib import newTable

    if "name" not in tt or len(tt["name"].names) == 0:
        name_tbl = newTable("name")
        name_tbl.names = []
        name_tbl.setName(family_name or "PDF Font", 1, 3, 1, 0x0409)
        name_tbl.setName(style_name or "Regular", 2, 3, 1, 0x0409)
        name_tbl.setName(f"{family_name}-{style_name}", 4, 3, 1, 0x0409)
        name_tbl.setName(re.sub(r"\s+", "", f"{family_name}-{style_name}"), 6, 3, 1, 0x0409)
        tt["name"] = name_tbl

    if "post" not in tt:
        post_tbl = newTable("post")
        post_tbl.formatType = 3.0
        post_tbl.italicAngle = 0
        post_tbl.underlinePosition = -100
        post_tbl.underlineThickness = 50
        post_tbl.isFixedPitch = 0
        post_tbl.minMemType42 = 0
        post_tbl.maxMemType42 = 0
        post_tbl.minMemType1 = 0
        post_tbl.maxMemType1 = 0
        tt["post"] = post_tbl

    if "OS/2" not in tt:
        os2 = newTable("OS/2")
        hhea = tt["hhea"] if "hhea" in tt else None
        head = tt["head"] if "head" in tt else None
        ascent = int(getattr(hhea, "ascent", 800) or 800)
        descent = int(getattr(hhea, "descent", -200) or -200)
        upm = int(getattr(head, "unitsPerEm", 1000) or 1000)
        os2.version = 4
        os2.xAvgCharWidth = upm // 2
        os2.usWeightClass = weight
        os2.usWidthClass = 5
        os2.fsType = 0
        os2.ySubscriptXSize = upm // 2
        os2.ySubscriptYSize = upm // 2
        os2.ySubscriptXOffset = 0
        os2.ySubscriptYOffset = upm // 5
        os2.ySuperscriptXSize = upm // 2
        os2.ySuperscriptYSize = upm // 2
        os2.ySuperscriptXOffset = 0
        os2.ySuperscriptYOffset = upm // 3
        os2.yStrikeoutSize = max(20, upm // 20)
        os2.yStrikeoutPosition = upm // 4
        os2.sFamilyClass = 0
        from fontTools.ttLib.tables.O_S_2f_2 import Panose

        os2.panose = Panose()
        os2.ulUnicodeRange1 = 1
        os2.ulUnicodeRange2 = 0
        os2.ulUnicodeRange3 = 0
        os2.ulUnicodeRange4 = 0
        os2.achVendID = "PYMP"
        os2.fsSelection = 0x40
        os2.usFirstCharIndex = 0x20
        os2.usLastCharIndex = 0xFFFF
        os2.sTypoAscender = ascent
        os2.sTypoDescender = descent
        os2.sTypoLineGap = 0
        os2.usWinAscent = max(0, ascent)
        os2.usWinDescent = max(0, -descent)
        os2.ulCodePageRange1 = 1
        os2.ulCodePageRange2 = 0
        os2.sxHeight = upm // 2
        os2.sCapHeight = int(ascent * 0.85)
        os2.usDefaultChar = 0
        os2.usBreakChar = 0x20
        os2.usMaxContext = 0
        tt["OS/2"] = os2
    else:
        # Unlock restricted fsType bits so browsers never reject @font-face
        tt["OS/2"].fsType = 0


def get_pdf_font_weight(doc: pymupdf.Document, xref: Optional[int]) -> Optional[int]:
    """Inspect PDF FontDescriptor /FontWeight when font name lacks explicit weight suffix."""
    if not xref or xref <= 0:
        return None
    try:
        fd_type, fd_val = doc.xref_get_key(xref, "FontDescriptor")
        if fd_type != "xref":
            df_type, df_val = doc.xref_get_key(xref, "DescendantFonts")
            if df_type == "array":
                m = re.search(r"(\d+)\s+0\s+R", df_val)
                if m:
                    fd_type, fd_val = doc.xref_get_key(int(m.group(1)), "FontDescriptor")
        if fd_type == "xref":
            fd_xref = int(fd_val.split()[0])
            fw_type, fw_val = doc.xref_get_key(fd_xref, "FontWeight")
            if fw_type in ("int", "real"):
                w = int(round(float(fw_val)))
                if 100 <= w <= 950:
                    return w
    except Exception:
        pass
    return None


def _parse_pdf_cid_widths(doc: pymupdf.Document, font_xref: int) -> dict[int, int]:
    """Read /DescendantFonts[0] /W array into {cid: width_in_1000_units}."""
    widths: dict[int, int] = {}
    try:
        df_type, df_val = doc.xref_get_key(font_xref, "DescendantFonts")
        if df_type != "array":
            return widths
        m = re.search(r"(\d+)\s+0\s+R", df_val)
        if not m:
            return widths
        desc_xref = int(m.group(1))
        w_type, w_val = doc.xref_get_key(desc_xref, "W")
        if w_type == "xref":
            w_val = doc.xref_object(int(w_val.split()[0]))
        elif w_type != "array":
            return widths

        # Tokenize numbers and sub-arrays in /W: [c [w1 w2 ...] c1 c2 w ...]
        inner = w_val.strip()
        if inner.startswith("[") and inner.endswith("]"):
            inner = inner[1:-1]
        tokens = re.findall(r"\[[^\]]*\]|-?\d+(?:\.\d+)?", inner)
        i = 0
        while i < len(tokens):
            tok = tokens[i]
            if tok.startswith("["):
                i += 1
                continue
            c_start = int(float(tok))
            if i + 1 >= len(tokens):
                break
            nxt = tokens[i + 1]
            if nxt.startswith("["):
                arr_nums = [int(round(float(x))) for x in re.findall(r"-?\d+(?:\.\d+)?", nxt)]
                for off, w in enumerate(arr_nums):
                    widths[c_start + off] = w
                i += 2
            elif i + 2 < len(tokens):
                c_end = int(float(nxt))
                w_val_num = int(round(float(tokens[i + 2])))
                for cid in range(c_start, min(c_end, c_start + 4096) + 1):
                    widths[cid] = w_val_num
                i += 3
            else:
                break
    except Exception:
        pass
    return widths


def _convert_cff_to_ttf(
    cff: Any,
    unicode_map: dict[int, str],
    clean_fam: str,
    style_name: str,
    weight: int,
    pdf_cid_widths: Optional[dict[int, int]] = None,
    cid_to_gid: Optional[dict[int, int]] = None,
) -> Optional[bytes]:
    """
    Convert a CFF FontSet (including CID-keyed CFF with /ROS) into a standard
    TrueType .ttf with accurate FontMatrix UPM so browser OTS always accepts it.
    """
    try:
        from fontTools.fontBuilder import FontBuilder
        from fontTools.pens.cu2quPen import Cu2QuPen
        from fontTools.pens.ttGlyphPen import TTGlyphPen
    except ImportError:
        return None

    top = cff.topDictIndex[0]
    fm = getattr(top, "FontMatrix", None) or [0.001, 0, 0, 0.001, 0, 0]
    scale_x = abs(float(fm[0])) if fm and fm[0] else 0.001
    upm = max(16, int(round(1.0 / scale_x)))

    gorder = list(top.CharStrings.keys())
    is_cid = hasattr(top, "ROS")
    fd_select = getattr(top, "FDSelect", None)
    fd_array = getattr(top, "FDArray", None)
    top_priv = getattr(top, "Private", None)
    top_default_w = int(getattr(top_priv, "defaultWidthX", 0) or 0) if top_priv else 0

    gid_to_cid_w: dict[int, int] = {}
    if pdf_cid_widths:
        for cid, w_1000 in pdf_cid_widths.items():
            gid = cid_to_gid.get(cid, cid) if cid_to_gid else cid
            gid_to_cid_w[gid] = int(round(w_1000 * upm / 1000.0))

    glyphs: dict[str, Any] = {}
    metrics: dict[str, tuple[int, int]] = {}

    for gid, gn in enumerate(gorder):
        cs = top.CharStrings[gn]
        if is_cid and fd_select is not None and fd_array is not None:
            try:
                fd_idx = fd_select[gid]
                fd_priv = getattr(fd_array[fd_idx], "Private", None)
                if fd_priv is not None:
                    cs.private = fd_priv
            except Exception:
                pass
        cs.decompile()
        tt_pen = TTGlyphPen(None)
        cu_pen = Cu2QuPen(tt_pen, max_err=1.0, reverse_direction=True)
        cs.draw(cu_pen)
        glyphs[gn] = tt_pen.glyph()

        w = getattr(cs, "width", None)
        if w is None and gid in gid_to_cid_w:
            w = gid_to_cid_w[gid]
        elif w is None:
            priv = getattr(cs, "private", top_priv)
            w = int(getattr(priv, "defaultWidthX", top_default_w) or top_default_w) if priv else top_default_w
        metrics[gn] = (max(0, int(round(w))), 0)

    bmp = {cp: gn for cp, gn in unicode_map.items() if 0 < cp <= 0xFFFF and gn in glyphs}
    if 0x00A0 in bmp and 0x0020 not in bmp:
        bmp[0x0020] = bmp[0x00A0]
    elif 0x0020 in bmp and 0x00A0 not in bmp:
        bmp[0x00A0] = bmp[0x0020]
    if not bmp:
        return None

    bbox = getattr(top, "FontBBox", None) or [0, -int(upm * 0.25), upm, int(upm * 0.9)]
    fb = FontBuilder(upm, isTTF=True)
    fb.setupGlyphOrder(gorder)
    fb.setupCharacterMap(bmp)
    fb.setupGlyf(glyphs)
    fb.setupHorizontalMetrics(metrics)
    fb.setupHorizontalHeader(ascent=int(bbox[3]), descent=int(bbox[1]))
    fb.setupNameTable({"familyName": clean_fam, "styleName": style_name})
    fb.setupOS2(usWeightClass=weight, fsType=0)
    fb.setupPost()
    tt = fb.font
    if any(cp > 0xFFFF for cp in unicode_map):
        tt["cmap"] = _build_unicode_cmap_table(unicode_map)
    out = BytesIO()
    tt.save(out)
    return out.getvalue()


def _extract_tounicode_for_xref(doc: pymupdf.Document, xref: int) -> dict[int, int]:
    try:
        tu_type, tu_val = doc.xref_get_key(xref, "ToUnicode")
        if tu_type == "xref":
            tu_xref = int(tu_val.split()[0])
            raw = doc.xref_stream(tu_xref)
            if raw:
                return parse_tounicode_cmap(raw)
    except Exception:
        pass
    return {}


def reconstruct_embedded_font(
    doc: pymupdf.Document, xref: int, base_font_name: str = ""
) -> Optional[Tuple[bytes, str]]:
    """
    Extract an embedded PDF font and repair/rebuild its Unicode cmap using
    /ToUnicode, /CIDToGIDMap, /Encoding, and Adobe Glyph List so both browser
    @font-face and PyMuPDF Font(fontbuffer=...) handle subsetted fonts cleanly.
    """
    if not xref or xref <= 0:
        return None
    try:
        bname, ext, ftype, buf = doc.extract_font(xref)
    except Exception:
        return None
    if not buf:
        return None

    tu_map = _extract_tounicode_for_xref(doc, xref)
    cache_raw = buf[:512] + str(len(buf)).encode() + str(len(tu_map)).encode() + str(xref).encode()
    cache_key = hashlib.md5(cache_raw).hexdigest()
    if cache_key in _RECONSTRUCTED_FONT_CACHE:
        return _RECONSTRUCTED_FONT_CACHE[cache_key]

    try:
        from fontTools.agl import toUnicode
        from fontTools.cffLib import CFFFontSet
        from fontTools.fontBuilder import FontBuilder
        from fontTools.ttLib import TTFont, newTable
    except ImportError:
        return None

    clean_fam = clean_font_family(base_font_name or bname or "PDFFont")
    bold, italic, _, _ = parse_style_flags(base_font_name or bname or "")
    pdf_w = get_pdf_font_weight(doc, xref)
    weight = pdf_w if pdf_w is not None else parse_font_weight(base_font_name or bname or "")
    if weight >= 600:
        bold = True
    style_name = "Bold Italic" if (bold and italic) else ("Bold" if bold else ("Italic" if italic else "Regular"))
    cid_to_gid = _parse_cid_to_gid_map(doc, xref)
    enc_cp, enc_gname = _parse_simple_encoding(doc, xref)
    pdf_cid_widths = _parse_pdf_cid_widths(doc, xref) if ftype == "Type0" else {}
    is_type0 = ftype == "Type0"

    is_sfnt = buf[:4] in (b"\x00\x01\x00\x00", b"true", b"OTTO")
    result: Optional[Tuple[bytes, str]] = None

    if is_sfnt:
        try:
            tt = TTFont(BytesIO(buf))
            gorder = tt.getGlyphOrder()
            gset = set(gorder)
            unicode_map: dict[int, str] = {}

            # 1. Preserve valid existing cmap entries pointing to real non-empty glyphs
            if "cmap" in tt:
                existing_uni = tt.getBestCmap() or {}
                for cp, gn in existing_uni.items():
                    if gn in gset and _has_real_glyph(tt, gn, cp):
                        unicode_map[cp] = gn

            # 2. Apply /ToUnicode mapping (essential when subsetting stripped cmap)
            for code, cp in tu_map.items():
                if cp <= 0:
                    continue
                if is_type0:
                    gid = cid_to_gid.get(code, code)
                    if 0 <= gid < len(gorder):
                        gn = gorder[gid]
                        if _has_real_glyph(tt, gn, cp):
                            unicode_map[cp] = gn
                else:
                    # Simple font: resolve via /Differences glyph name or existing Mac/Symbol cmap
                    gn = enc_gname.get(code)
                    if gn and gn in gset and _has_real_glyph(tt, gn, cp):
                        unicode_map[cp] = gn
                    elif "cmap" in tt:
                        for sub in tt["cmap"].tables:
                            if code in sub.cmap:
                                cand_gn = sub.cmap[code]
                                if cand_gn in gset and _has_real_glyph(tt, cand_gn, cp):
                                    unicode_map[cp] = cand_gn
                                    break

            # 3. Simple font encoding + AGL fallback if ToUnicode didn't cover everything
            if not is_type0:
                for code, gn in enc_gname.items():
                    if gn in gset:
                        uni = toUnicode(gn)
                        if len(uni) == 1 and _has_real_glyph(tt, gn, ord(uni)):
                            unicode_map.setdefault(ord(uni), gn)
                for gn in gorder:
                    uni = toUnicode(gn)
                    if len(uni) == 1 and _has_real_glyph(tt, gn, ord(uni)):
                        unicode_map.setdefault(ord(uni), gn)
                if "cmap" in tt:
                    for sub in tt["cmap"].tables:
                        if sub.platformID == 1 and sub.platEncID == 0:
                            for mac_code, gn in sub.cmap.items():
                                cp = enc_cp.get(mac_code, mac_code)
                                if gn in gset and _has_real_glyph(tt, gn, cp):
                                    unicode_map.setdefault(cp, gn)
                        elif sub.platformID == 3 and sub.platEncID == 0:
                            for sym_code, gn in sub.cmap.items():
                                cp = enc_cp.get(sym_code & 0xFF, sym_code & 0xFF)
                                if gn in gset and _has_real_glyph(tt, gn, cp):
                                    unicode_map.setdefault(cp, gn)

            if unicode_map:
                # If SFNT contains a CID-keyed CFF table (ROS), convert to TrueType so browser OTS accepts it
                if "CFF " in tt and hasattr(tt["CFF "].cff.topDictIndex[0], "ROS"):
                    ttf_bytes = _convert_cff_to_ttf(
                        tt["CFF "].cff,
                        unicode_map,
                        clean_fam,
                        style_name,
                        weight,
                        pdf_cid_widths=pdf_cid_widths,
                        cid_to_gid=cid_to_gid,
                    )
                    if ttf_bytes:
                        result = (ttf_bytes, "ttf")
                if result is None:
                    tt["cmap"] = _build_unicode_cmap_table(unicode_map)
                    _ensure_browser_sfnt_tables(tt, clean_fam, style_name, weight)
                    out = BytesIO()
                    tt.save(out)
                    out_ext = "otf" if tt.sfntVersion == "OTTO" else "ttf"
                    result = (out.getvalue(), out_ext)
        except Exception:
            result = None

    elif ext in ("cid", "cff") or (len(buf) >= 2 and buf[0] == 1 and buf[1] == 0):
        # Raw CFF stream: convert to standard TrueType .ttf (handles FontMatrix UPM & CID-keyed CFF for browser OTS)
        try:
            cff = CFFFontSet()
            cff.decompile(BytesIO(buf), None)
            top = cff.topDictIndex[0]
            gorder = list(top.CharStrings.keys())
            is_cid_cff = hasattr(top, "ROS")
            fd_select = getattr(top, "FDSelect", None)
            fd_array = getattr(top, "FDArray", None)
            unicode_map = {}

            for gid, gn in enumerate(gorder):
                cs = top.CharStrings[gn]
                if is_cid_cff and fd_select is not None and fd_array is not None:
                    try:
                        cs.private = fd_array[fd_select[gid]].Private
                    except Exception:
                        pass
                cs.decompile()
                if not is_cid_cff and (len(getattr(cs, "program", [])) > 1 or gn == "space"):
                    uni = toUnicode(gn)
                    if len(uni) == 1:
                        unicode_map[ord(uni)] = gn

            if tu_map:
                for code, cp in tu_map.items():
                    if cp <= 0:
                        continue
                    gid = cid_to_gid.get(code, code)
                    if 0 <= gid < len(gorder):
                        gn = gorder[gid]
                        cs = top.CharStrings[gn]
                        if cp in WHITESPACE_CODEPOINTS or len(getattr(cs, "program", [])) > 1:
                            unicode_map[cp] = gn

            if unicode_map:
                ttf_bytes = _convert_cff_to_ttf(
                    cff,
                    unicode_map,
                    clean_fam,
                    style_name,
                    weight,
                    pdf_cid_widths=pdf_cid_widths,
                    cid_to_gid=cid_to_gid,
                )
                if ttf_bytes:
                    result = (ttf_bytes, "ttf")
        except Exception:
            result = None

    if result is not None:
        if len(_RECONSTRUCTED_FONT_CACHE) >= _MAX_RECONSTRUCTED_CACHE:
            _RECONSTRUCTED_FONT_CACHE.clear()
        _RECONSTRUCTED_FONT_CACHE[cache_key] = result
    return result


def extract_font_bytes_for_web(
    doc: pymupdf.Document,
    font_id: str,
) -> Tuple[bytes, str, str]:
    """
    Resolve a document font_id (e.g. 'xref_5' or 'font_helvetica') into standalone
    TTF/OTF bytes suitable for browser @font-face.
    Returns (bytes, ext, content_type).
    """
    target_xref: Optional[int] = None
    target_name = ""

    m_xref = re.fullmatch(r"xref_(\d+)", font_id.strip())
    if m_xref:
        target_xref = int(m_xref.group(1))
        for page in doc:
            for entry in page.get_fonts(full=True):
                if int(entry[0]) == target_xref:
                    target_name = entry[3] or ""
                    break
            if target_name:
                break
    else:
        norm_target = font_id.replace("font_", "", 1)
        for page in doc:
            for entry in page.get_fonts(full=True):
                xref = int(entry[0])
                bfont = entry[3] or ""
                stripped, _ = strip_subset_prefix(bfont)
                n_stripped = normalize_key(stripped)
                n_fam = normalize_key(clean_font_family(stripped))
                if (
                    n_stripped == norm_target
                    or n_fam == norm_target
                    or (len(norm_target) >= 16 and n_stripped.startswith(norm_target))
                ):
                    target_xref = xref
                    target_name = bfont
                    break
            if target_name:
                break
        if not target_name:
            target_name = norm_target

    if target_xref:
        repaired = reconstruct_embedded_font(doc, target_xref, target_name)
        if repaired:
            raw_bytes, ext = repaired
            ctype = "font/otf" if ext == "otf" else "font/ttf"
            return raw_bytes, ext, ctype

    # Unembedded / Base-14 / non-extractable font -> serve metric-compatible system TTF
    base_name, _ = strip_subset_prefix(target_name or "Helvetica")
    bold, italic, serif, mono = parse_style_flags(base_name)
    weight = parse_font_weight(base_name)
    clean_fam = clean_font_family(base_name)
    font_map = load_font_map()
    aliases = font_map.get("aliases", {})

    cands = [clean_fam]
    fam_key = normalize_key(clean_fam)
    if fam_key in aliases:
        cands.extend(aliases[fam_key])
    if mono:
        cands.extend(["Liberation Mono", "Courier New", "DejaVu Sans Mono"])
    elif serif:
        cands.extend(["Caladea", "Liberation Serif", "Times New Roman", "Noto Serif"])
    else:
        cands.extend(["Liberation Sans", "Carlito", "Arial", "Noto Sans"])
    cands.extend(font_map.get("fallback", []))

    path = find_font_file(cands, bold, italic, weight)
    if path:
        if path.suffix.lower() == ".ttc":
            face_idx = _find_ttc_face(str(path), bold, italic, weight)
            face_bytes = _extract_ttc_face_bytes(str(path), face_idx or 0)
            if face_bytes:
                ext = "otf" if face_bytes[:4] == b"OTTO" else "ttf"
                return face_bytes, ext, ("font/otf" if ext == "otf" else "font/ttf")
        raw = path.read_bytes()
        ext = "otf" if path.suffix.lower() == ".otf" or raw[:4] == b"OTTO" else "ttf"
        return raw, ext, ("font/otf" if ext == "otf" else "font/ttf")

    raise ValueError(f"Font not found: {font_id}")


def resolve_font(
    doc: pymupdf.Document,
    page_font_xrefs: dict[str, int],
    original_font_name: str,
    text: str,
    flags: int = 0,
    custom_font_path: Optional[Path] = None,
    mapped_font_name: Optional[str] = None,
    bold_override: Optional[bool] = None,
    italic_override: Optional[bool] = None,
    prefer_embedded: bool = True,
    weight_override: Optional[int] = None,
) -> Tuple[pymupdf.Font, str]:
    """
    Resolve best pymupdf.Font for replacement text.
    1. Explicitly uploaded custom TTF/OTF font if provided and covers glyphs.
    2. Explicitly mapped system font name if provided.
    3. Embedded PDF font (repaired via ToUnicode/Encoding cmap) when style unchanged.
    4. Metric-compatible / system TTF/OTF font matching family + weight + style.
    5. PyMuPDF built-in Base-14 fallback.
    """
    base_name, _is_subset = strip_subset_prefix(original_font_name)
    # Resolve xref early (handles MuPDF-truncated font names) and recover untruncated base_name
    xref = lookup_page_font_xref(page_font_xrefs, original_font_name)
    if xref:
        for k, k_xref in page_font_xrefs.items():
            if k_xref == xref and len(k) > len(base_name) and not re.fullmatch(r"F\d+", k):
                k_stripped, _ = strip_subset_prefix(k)
                if len(k_stripped) >= len(base_name):
                    base_name = k_stripped
                    break

    orig_bold, orig_italic, serif, mono = parse_style_flags(base_name, flags)
    orig_weight = parse_font_weight(base_name, flags)
    if orig_weight == 400 and xref:
        pdf_w = get_pdf_font_weight(doc, xref)
        if pdf_w is not None:
            orig_weight = pdf_w
            if orig_weight >= 600:
                orig_bold = True
    bold = orig_bold if bold_override is None else bold_override
    italic = orig_italic if italic_override is None else italic_override
    target_weight = weight_override if weight_override is not None else (
        700 if (bold and not orig_bold) else (400 if (not bold and orig_bold) else orig_weight)
    )
    style_changed = (bold != orig_bold) or (italic != orig_italic)

    # 1. Uploaded custom font file (.ttf / .otf)
    if custom_font_path is not None and custom_font_path.is_file():
        try:
            custom_font = pymupdf.Font(fontfile=str(custom_font_path))
            if not text or font_covers_text(custom_font, text):
                return custom_font, f"uploaded:{custom_font_path.name}"
        except Exception:
            pass

    font_map = load_font_map()
    aliases = font_map.get("aliases", {})

    def try_candidates(cand_names: list[str], tag_prefix: str) -> Optional[Tuple[pymupdf.Font, str]]:
        for cand in cand_names:
            path = find_font_file([cand], bold, italic, target_weight)
            if path:
                try:
                    loaded = load_font_from_path(path, bold, italic, target_weight)
                    if loaded and (not text or font_covers_text(loaded, text)):
                        return loaded, f"{tag_prefix}:{path.name}"
                except Exception:
                    continue
        return None

    # 2. Explicit fontMapping name -> match system/alias font first
    if mapped_font_name:
        mapped_clean = clean_font_family(mapped_font_name)
        mapped_key = normalize_key(mapped_clean)
        mapped_cands = [mapped_font_name, mapped_clean]
        if mapped_key in aliases:
            mapped_cands.extend(aliases[mapped_key])
        hit = try_candidates(mapped_cands, "mapped")
        if hit:
            return hit
        _mb, _mi, serif, mono = parse_style_flags(mapped_font_name, 0)

    # 3. Try embedded font (reconstructing ToUnicode cmap for subsets)
    if prefer_embedded and xref and not style_changed and not mapped_font_name:
        repaired = reconstruct_embedded_font(doc, xref, base_name)
        if repaired:
            try:
                embedded = pymupdf.Font(fontbuffer=repaired[0])
                if not text or font_covers_text(embedded, text):
                    return embedded, f"embedded:{base_name}"
            except Exception:
                pass
        else:
            try:
                _bname, ext, _ftype, buf = doc.extract_font(xref)
                if buf and ext in ("ttf", "otf"):
                    embedded = pymupdf.Font(fontbuffer=buf)
                    if not text or font_covers_text(embedded, text):
                        return embedded, f"embedded:{base_name}"
            except Exception:
                pass

    # 4. Match metric-compatible / system font file
    clean_fam = clean_font_family(base_name)
    fam_key = normalize_key(clean_fam)

    candidates: list[str] = []
    if clean_fam:
        candidates.append(clean_fam)
    if fam_key in aliases:
        candidates.extend(aliases[fam_key])
    else:
        for alias_k, alias_list in aliases.items():
            if alias_k and alias_k in fam_key:
                candidates.extend(alias_list)
                break

    if mono:
        candidates.extend(["Liberation Mono", "Courier New", "Andale Mono", "Menlo", "DejaVu Sans Mono"])
    elif serif:
        candidates.extend(["Caladea", "Liberation Serif", "Times New Roman", "Georgia", "Noto Serif"])
    else:
        candidates.extend(["Liberation Sans", "Carlito", "Arial", "Helvetica Neue", "Noto Sans"])

    candidates.extend(font_map.get("fallback", []))

    hit = try_candidates(candidates, "matched")
    if hit:
        return hit

    # 5. Built-in PyMuPDF Base-14 fallback (note: PyMuPDF regular serif code is "tiro", not "times")
    if mono:
        builtin = "cobi" if (bold and italic) else ("cobo" if bold else ("coit" if italic else "cour"))
    elif serif:
        builtin = "tibi" if (bold and italic) else ("tibo" if bold else ("tiit" if italic else "tiro"))
    else:
        builtin = "hebi" if (bold and italic) else ("hebo" if bold else ("heit" if italic else "helv"))

    return pymupdf.Font(builtin), f"builtin:{builtin}"


def resolve_text_runs(
    doc: pymupdf.Document,
    page_font_xrefs: dict[str, int],
    original_font_name: str,
    text: str,
    flags: int = 0,
    custom_font_path: Optional[Path] = None,
    mapped_font_name: Optional[str] = None,
    bold_override: Optional[bool] = None,
    italic_override: Optional[bool] = None,
    weight_override: Optional[int] = None,
) -> list[Tuple[str, pymupdf.Font, str]]:
    """
    Resolve fonts per contiguous character run so subsetted embedded/custom fonts
    are preserved for all supported characters and fallback only applies to missing glyphs.
    """
    if not text:
        return []

    # First obtain the ideal primary font regardless of full-string glyph coverage
    primary_font, primary_src = resolve_font(
        doc,
        page_font_xrefs,
        original_font_name,
        "",
        flags,
        custom_font_path=custom_font_path,
        mapped_font_name=mapped_font_name,
        bold_override=bold_override,
        italic_override=italic_override,
        prefer_embedded=True,
        weight_override=weight_override,
    )

    if font_covers_text(primary_font, text):
        return [(text, primary_font, primary_src)]

    # Split into runs: covered by primary_font vs per-missing-char fallback
    runs: list[Tuple[str, pymupdf.Font, str]] = []
    cur_chars: list[str] = []
    cur_font: Optional[pymupdf.Font] = None
    cur_src = ""

    for ch in text:
        if ch in ("\n", "\r", "\t") or primary_font.has_glyph(ord(ch)):
            fobj, fsrc = primary_font, primary_src
        else:
            fobj, fsrc = resolve_font(
                doc,
                page_font_xrefs,
                original_font_name,
                ch,
                flags,
                custom_font_path=custom_font_path,
                mapped_font_name=mapped_font_name,
                bold_override=bold_override,
                italic_override=italic_override,
                prefer_embedded=False,
                weight_override=weight_override,
            )

        if cur_font is None or (fsrc == cur_src and fobj is cur_font):
            cur_font = fobj
            cur_src = fsrc
            cur_chars.append(ch)
        else:
            runs.append(("".join(cur_chars), cur_font, cur_src))
            cur_font = fobj
            cur_src = fsrc
            cur_chars = [ch]

    if cur_chars and cur_font is not None:
        runs.append(("".join(cur_chars), cur_font, cur_src))
    return runs
