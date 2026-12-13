import json
import os
import re
from io import BytesIO
from pathlib import Path
from typing import Optional, Tuple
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


def load_font_map() -> dict:
    global _FONT_MAP_CACHE
    if _FONT_MAP_CACHE is not None:
        return _FONT_MAP_CACHE
    map_path = FONTS_DIR / "font-map.json"
    if map_path.exists():
        _FONT_MAP_CACHE = json.loads(map_path.read_text(encoding="utf-8"))
    else:
        _FONT_MAP_CACHE = {"aliases": {}, "fallback": ["Arial", "Liberation Sans"]}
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
    base_name, _ = strip_subset_prefix(font_name)
    cleaned = re.sub(
        r"[-_, ]*(BoldItalic|BoldOblique|Bold|Italic|Oblique|Regular|Medium|Light|Semibold|Demibold|Heavy|Black|MT|PSMT|PS|Std|Pro)+$",
        "",
        base_name,
        flags=re.IGNORECASE,
    ).strip(" -_,")
    return cleaned or base_name


def is_standard_pdf_font(font_name: str) -> bool:
    base_name, _ = strip_subset_prefix(font_name)
    norm = normalize_key(base_name)
    standard_prefixes = ("helvetica", "times", "courier", "symbol", "zapfdingbats")
    return any(norm.startswith(p) for p in standard_prefixes)


def parse_style_flags(font_name: str, flags: int = 0) -> Tuple[bool, bool, bool, bool]:
    """Return (bold, italic, serif, mono) from font name and PyMuPDF flags."""
    lower = font_name.lower()
    bold = bool(flags & getattr(pymupdf, "TEXT_FONT_BOLD", 16)) or any(
        k in lower for k in ("bold", "heavy", "black", "semibold", "demibold", "-bd")
    )
    italic = bool(flags & getattr(pymupdf, "TEXT_FONT_ITALIC", 2)) or any(
        k in lower for k in ("italic", "oblique", "-it", "slant")
    )
    explicit_sans = "sans" in lower or "arial" in lower or "helvetica" in lower or "calibri" in lower
    serif = (not explicit_sans) and (
        bool(flags & getattr(pymupdf, "TEXT_FONT_SERIFED", 4))
        or any(
            k in lower for k in ("times", "serif", "georgia", "cambria", "caladea", "garamond", "palatino")
        )
    )
    mono = bool(flags & getattr(pymupdf, "TEXT_FONT_MONOSPACED", 8)) or any(
        k in lower for k in ("courier", "mono", "consolas", "menlo", "code")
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
    """
    Build an index of all TTC files mapping to their face list.
    Returns: { ttc_path_str -> [(ps_name_norm, full_name_norm, face_index), ...] }
    """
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
    ttc_paths: set[str] = set()
    for p in index.values():
        if p.suffix.lower() == ".ttc":
            ttc_paths.add(str(p))

    for ttc_path in ttc_paths:
        try:
            ttc = TTCollection(ttc_path)
            faces: list[tuple[str, str, int]] = []
            for i, face in enumerate(ttc.fonts):
                name_table = face["name"]
                # PostScript name (ID 6)
                ps_rec = name_table.getName(6, 3, 1, 0x0409) or name_table.getName(6, 1, 0, 0)
                # Full name (ID 4)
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
    """Extract a single face from a TTC file as TTF bytes."""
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


def _find_ttc_face(ttc_path: str, bold: bool, italic: bool) -> Optional[int]:
    """
    Find the best matching face index inside a TTC file for the requested style.
    Matches by PostScript/full name containing bold/italic keywords.
    Falls back to face 0 if no better match.
    """
    ttc_index = _build_ttc_index()
    faces = ttc_index.get(str(ttc_path))
    if not faces:
        return 0

    def _face_matches(ps: str, full: str) -> bool:
        name = ps or full
        has_bold = any(k in name for k in ("bold", "heavy", "black", "semibold", "demibold"))
        has_italic = any(k in name for k in ("italic", "oblique"))
        # Exclude condensed/ultra/light/thin variants unless no choice
        is_variant = any(k in name for k in ("condensed", "ultralight", "light", "thin", "medium"))
        if is_variant:
            return False
        return has_bold == bold and has_italic == italic

    for ps_norm, full_norm, idx in faces:
        if _face_matches(ps_norm, full_norm):
            return idx

    # Relaxed: allow variants if strict match not found
    for ps_norm, full_norm, idx in faces:
        name = ps_norm or full_norm
        has_bold = any(k in name for k in ("bold", "heavy", "black", "semibold", "demibold"))
        has_italic = any(k in name for k in ("italic", "oblique"))
        if has_bold == bold and has_italic == italic:
            return idx

    return 0


def _style_suffixes(bold: bool, italic: bool) -> list[str]:
    if bold and italic:
        return ["bolditalic", "boldoblique", "bi", "z", ""]
    if bold:
        return ["bold", "bd", "b", ""]
    if italic:
        return ["italic", "oblique", "it", "i", ""]
    return ["regular", ""]


def find_font_file(family_candidates: list[str], bold: bool, italic: bool) -> Optional[Path]:
    index = _scan_font_files()
    suffixes = _style_suffixes(bold, italic)

    for fam in family_candidates:
        fam_key = normalize_key(fam)
        for suf in suffixes:
            cand = f"{fam_key}{suf}"
            if cand in index:
                return index[cand]
        # Partial match fallback within same family
        for key, path in index.items():
            if fam_key in key:
                if bold and "bold" not in key:
                    continue
                if italic and ("italic" not in key and "oblique" not in key):
                    continue
                if not bold and "bold" in key:
                    continue
                if not italic and ("italic" in key or "oblique" in key):
                    continue
                return path
    return None


def load_font_from_path(path: Path, bold: bool = False, italic: bool = False) -> Optional[pymupdf.Font]:
    """
    Load a pymupdf.Font from a file path.
    For TTC files, extracts the correct face for the requested bold/italic style
    instead of always loading face 0.
    """
    if path.suffix.lower() == ".ttc":
        face_index = _find_ttc_face(str(path), bold, italic)
        face_bytes = _extract_ttc_face_bytes(str(path), face_index or 0)
        if face_bytes:
            return pymupdf.Font(fontbuffer=face_bytes)
        # Fallback: load file directly (gets face 0)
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
) -> Tuple[pymupdf.Font, str]:
    """
    Resolve best pymupdf.Font for replacement text.
    1. Use explicitly uploaded custom TTF/OTF font if provided and covers glyphs.
    2. Use explicitly mapped system font name if provided.
    3. Try embedded PDF font if it matches requested style and covers all glyphs.
    4. Strip subset prefix and match metric-compatible / system TTF/OTF font.
    5. Fall back to PyMuPDF built-in Base-14.
    """
    base_name, _is_subset = strip_subset_prefix(original_font_name)
    orig_bold, orig_italic, serif, mono = parse_style_flags(base_name, flags)
    bold = orig_bold if bold_override is None else bold_override
    italic = orig_italic if italic_override is None else italic_override
    style_changed = (bold != orig_bold) or (italic != orig_italic)

    # 1. Uploaded custom font file (.ttf / .otf)
    if custom_font_path is not None and custom_font_path.is_file():
        try:
            custom_font = pymupdf.Font(fontfile=str(custom_font_path))
            if font_covers_text(custom_font, text):
                return custom_font, f"uploaded:{custom_font_path.name}"
        except Exception:
            pass

    font_map = load_font_map()
    aliases = font_map.get("aliases", {})

    def try_candidates(cand_names: list[str], tag_prefix: str) -> Optional[Tuple[pymupdf.Font, str]]:
        for cand in cand_names:
            path = find_font_file([cand], bold, italic)
            if path:
                try:
                    loaded = load_font_from_path(path, bold, italic)
                    if font_covers_text(loaded, text):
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
        # Update serif/mono hint from mapped font if system TTF isn't present
        _mb, _mi, serif, mono = parse_style_flags(mapped_font_name, 0)

    # 3. Try embedded font directly when style wasn't overridden away from it
    xref = page_font_xrefs.get(original_font_name) or page_font_xrefs.get(base_name)
    if xref and not style_changed and not mapped_font_name:
        try:
            _bname, ext, _ftype, buf = doc.extract_font(xref)
            if buf and ext in ("ttf", "otf", "cff"):
                embedded = pymupdf.Font(fontbuffer=buf)
                if font_covers_text(embedded, text):
                    return embedded, f"embedded:{base_name}"
        except Exception:
            pass

    # 4. Match metric-compatible / system font file
    clean_fam = re.sub(
        r"[-_, ]*(Bold|Italic|Oblique|Regular|Medium|Light|MT|PSMT|PS|Std|Pro)+",
        "",
        base_name,
        flags=re.IGNORECASE,
    ).strip()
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
        candidates.extend(["Courier New", "Andale Mono", "Menlo", "Liberation Mono"])
    elif serif:
        candidates.extend(["Times New Roman", "Georgia", "Palatino", "Liberation Serif"])
    else:
        candidates.extend(["Arial", "Helvetica Neue", "Helvetica", "Liberation Sans"])

    candidates.extend(font_map.get("fallback", []))

    hit = try_candidates(candidates, "matched")
    if hit:
        return hit

    # 5. Built-in PyMuPDF Base-14 fallback
    if mono:
        builtin = "cobi" if (bold and italic) else ("cobo" if bold else ("coit" if italic else "cour"))
    elif serif:
        builtin = "tibi" if (bold and italic) else ("tibo" if bold else ("tiit" if italic else "times"))
    else:
        builtin = "hebi" if (bold and italic) else ("hebo" if bold else ("heit" if italic else "helv"))

    return pymupdf.Font(builtin), f"builtin:{builtin}"
