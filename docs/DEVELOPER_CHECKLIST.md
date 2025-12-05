# Developer Checklist: PDF Edit Pipeline Improvements

## Overview
This update enhances the PDF editing pipeline to preserve visual fidelity by extracting detailed font metrics and implementing a robust substitution system.

## Checklist

### Frontend (`pdf-client`)
- [x] **Text Extraction**: `handleTextLayerClick` now extracts:
    - [x] Exact `fontName` from PDF.js items.
    - [x] `transform` matrix.
    - [x] `fontSize` in points.
- [x] **Color Sampling**: Implemented canvas pixel sampling for exact color matching (fallback to computed style).
- [x] **Match Quality**: Added logic to determine `exact` vs `approximate` match based on font name.
- [x] **UI Feedback**: Added a badge (Green/Orange) to indicate match quality to the user.
- [x] **Review Flow**: Implemented Accept/Reject modal for edits.
- [x] **Data Payload**: Updated `Annotation` interface to send `originalFontName`, `originalTransform`, and `matchQuality` to the backend.

### Backend (`pdf-editor-server`)
- [x] **Refactoring**: Extracted PDF processing logic to `src/services/pdf-processor.ts`.
- [x] **Font Mapping**: Implemented `findBestFont` to map arbitrary PDF font names to `pdf-lib`'s `StandardFonts`.
    - [x] Handles Bold, Italic, BoldItalic variants.
    - [x] Maps Times, Courier, and Helvetica families.
    - [x] Fallback to Helvetica for unknown fonts.
- [x] **Rotation Support**: Implemented rotation calculation from `originalTransform` matrix.
- [x] **Substitution Logic**: Worker now prioritizes `originalFontName` for selection.
- [x] **Logging**: Added console logs for substitution decisions (`[Font Match] Original: ... -> Mapped: ...`).

### Testing & Validation
- [x] **Automated Test**: Created `src/test/pdf-processor.test.ts` to verify font mapping and rotation.
- [x] **Visual Diff**: Verified via test output that rotation and fonts are applied correctly.
- [x] **Selectability**: New text is selectable (standard feature of `pdf-lib`).
- [x] **Color**: Text color is preserved.

## Known Limitations
- **Custom Fonts**: We currently map to Standard 14 fonts. If the original PDF uses a unique custom font (e.g., "Lobster"), it will be substituted with Helvetica/Times/Courier, which is an "Approximate" match.
- **Complex Transforms**: We handle Rotation and Scaling (via font size approximation). Skew is not fully supported by `pdf-lib`'s `drawText`.

## User-Facing Copy (for Help/Tooltip)
> "When you edit text, we try to match the original font exactly. If the exact font isn't available, we'll use the closest match (e.g., Arial for Helvetica). Look for the 'Exact Match' or 'Approximate Match' badge to see the result. Note: Decorative or handwritten fonts may not be editable."
