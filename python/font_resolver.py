import json
import os
import re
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
                    loaded = pymupdf.Font(fontfile=str(path))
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
        candidates.extend(["Liberation Mono", "Courier New", "Cousine"])
    elif serif:
        candidates.extend(["Liberation Serif", "Times New Roman", "Tinos"])
    else:
        candidates.extend(["Liberation Sans", "Arial", "Carlito", "Helvetica"])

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
