import { BadRequestException } from "@nestjs/common";
import { GetObjectCommand, S3Client } from "@aws-sdk/client-s3";
import {
  detectFontFormat,
  detectImageFormat,
  isSafeAssetFilename,
  MAX_FONT_BYTES,
  MAX_IMAGE_BYTES,
  normalizeAssetRelativePath,
  parseDataUrlImage,
  validateFileScopedS3Key,
  validateSignatureS3Key,
} from "../common/file-validation";

export interface EmbeddedImageExtractor {
  extractEmbeddedImage(
    pdfBuffer: Buffer | Uint8Array,
    assetName: string,
  ): Promise<{ buffer: Buffer; contentType: string }>;
}

export interface StructureExtractor {
  extractStructure(pdfBuffer: Buffer | Uint8Array, page?: number): Promise<any>;
}

export interface AnnotationRecordLike {
  page: number;
  annotations: unknown;
}

export interface PreparedExportPayload {
  edits: any[];
  overlays: { page: number; annotations: any[] }[];
  formValues?: Record<string, any>;
  fontMappings?: Record<string, string>;
  customFontFiles?: Record<string, string>;
  password?: string;
  assets: Record<string, Buffer>;
}

const EMBEDDED_IMG_NAME_RE = /^(xref_\d+|page\d+_img\d+)\.(png|jpg|jpeg)$/i;

function isImageModification(mod: any): boolean {
  return (
    mod.type === "image" ||
    Boolean(mod.imageSrc || mod.imageData) ||
    mod.mode === "image-replace" ||
    mod.mode === "image-delete"
  );
}

/**
 * Returns true when at least one text modification is missing a styling field
 * that could be recovered from the original PDF structure via originalId.
 * We only attempt extraction when at least one entry has an originalId to look up.
 */
function needsOriginalLookup(modifications: any[]): boolean {
  return modifications.some(
    (m) =>
      m &&
      typeof m === "object" &&
      !isImageModification(m) &&
      typeof m.originalId === "string" &&
      m.originalId.length > 0 &&
      (!m.fontId ||
        !m.fontName ||
        m.color === undefined ||
        m.color === null ||
        m.fontSize === undefined ||
        m.origin === undefined ||
        m.opacity === undefined ||
        (m.mode === "paragraph" &&
          (m.lineHeight === undefined ||
            m.textAlign === undefined ||
            !m.lines))),
  );
}

/**
 * Extracts the document structure once and builds a Map keyed by element id,
 * covering textElements and paragraphElements from every page.
 */
async function buildElementMap(
  pdfBuffer: Buffer,
  engineService: StructureExtractor,
): Promise<Map<string, any>> {
  const structure = await engineService.extractStructure(pdfBuffer);
  const map = new Map<string, any>();
  for (const page of structure.pages ?? []) {
    for (const el of [
      ...(page.textElements ?? []),
      ...(page.paragraphElements ?? []),
    ]) {
      if (el.id) map.set(el.id, el);
    }
  }
  return map;
}

async function fetchS3Buffer(
  s3: S3Client,
  bucket: string,
  key: string,
): Promise<Buffer> {
  const res = await s3.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
  if (!res.Body) {
    throw new BadRequestException(`Referenced storage asset not found: ${key}`);
  }
  const raw = await res.Body.transformToByteArray();
  return Buffer.from(raw);
}

function stripAssetUrlPrefix(raw: string, fileId: string): string {
  const trimmed = raw.trim();
  const escapedId = fileId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const prefixRe = new RegExp(
    `^(?:https?:\\/\\/[^/]+)?\\/(?:editor\\/)?asset\\/${escapedId}\\/`,
  );
  return trimmed.replace(prefixRe, "");
}

function buildBboxFromTopLeft(
  left: unknown,
  top: unknown,
  width: unknown,
  height: unknown,
): [number, number, number, number] {
  const x = Number(left);
  const y = Number(top);
  const w = Number(width);
  const h = Number(height);
  if (
    !Number.isFinite(x) ||
    !Number.isFinite(y) ||
    !Number.isFinite(w) ||
    !Number.isFinite(h) ||
    w <= 0 ||
    h <= 0
  ) {
    throw new BadRequestException(
      "Modification requires positive finite left, top, width, and height",
    );
  }
  return [x, y, x + w, y + h];
}

async function resolveFileScopedImage(params: {
  rawRef: string;
  fileId: string;
  pdfBuffer: Buffer;
  s3: S3Client;
  bucket: string;
  cache: Map<string, { filename?: string; inlineDataUrl?: string }>;
  assets: Record<string, Buffer>;
  engineService?: EmbeddedImageExtractor;
}): Promise<{ imageFile?: string; inlineDataUrl?: string }> {
  const {
    rawRef,
    fileId,
    pdfBuffer,
    s3,
    bucket,
    cache,
    assets,
    engineService,
  } = params;
  if (typeof rawRef !== "string" || !rawRef.trim()) {
    throw new BadRequestException("Missing image source");
  }
  const cleaned = stripAssetUrlPrefix(rawRef, fileId);
  const cached = cache.get(cleaned);
  if (cached) {
    return {
      imageFile: cached.filename,
      inlineDataUrl: cached.inlineDataUrl,
    };
  }

  if (cleaned.startsWith("data:image/")) {
    // Validate MIME & bounds early, then keep data URL intact so Python decodes natively too
    parseDataUrlImage(cleaned, MAX_IMAGE_BYTES);
    cache.set(cleaned, { inlineDataUrl: cleaned });
    return { inlineDataUrl: cleaned };
  }

  const normalized = normalizeAssetRelativePath(cleaned);
  let buffer: Buffer;
  let ext: "png" | "jpg";

  if (normalized.startsWith("assets/")) {
    validateFileScopedS3Key(normalized, fileId, "assets");
    buffer = await fetchS3Buffer(s3, bucket, normalized);
    ext = detectImageFormat(buffer, MAX_IMAGE_BYTES);
  } else if (EMBEDDED_IMG_NAME_RE.test(normalized)) {
    if (!engineService) {
      throw new BadRequestException(
        "Engine unavailable for embedded image resolution",
      );
    }
    const extracted = await engineService.extractEmbeddedImage(
      pdfBuffer,
      normalized,
    );
    buffer = extracted.buffer;
    ext = detectImageFormat(buffer, MAX_IMAGE_BYTES);
  } else if (isSafeAssetFilename(normalized)) {
    const key = `assets/${fileId}/${normalized}`;
    validateFileScopedS3Key(key, fileId, "assets");
    buffer = await fetchS3Buffer(s3, bucket, key);
    ext = detectImageFormat(buffer, MAX_IMAGE_BYTES);
  } else {
    throw new BadRequestException("Unsupported image source");
  }

  const filename = `asset_${Object.keys(assets).length}.${ext}`;
  assets[filename] = buffer;
  cache.set(cleaned, { filename });
  return { imageFile: filename };
}

async function resolveFontMappingsForExport(params: {
  fileId?: string;
  fontMappings?: Record<string, string>;
  s3: S3Client;
  bucket: string;
  assets: Record<string, Buffer>;
}): Promise<{
  fontMappings: Record<string, string>;
  customFontFiles: Record<string, string>;
}> {
  const { fileId, fontMappings, s3, bucket, assets } = params;
  const safeMappings: Record<string, string> = {};
  const customFontFiles: Record<string, string> = {};
  if (!fontMappings || typeof fontMappings !== "object") {
    return { fontMappings: safeMappings, customFontFiles };
  }

  for (const [fontId, rawTarget] of Object.entries(fontMappings)) {
    if (
      typeof fontId !== "string" ||
      !fontId.trim() ||
      typeof rawTarget !== "string" ||
      !rawTarget.trim() ||
      rawTarget.length > 200
    ) {
      continue;
    }
    const target = rawTarget.trim();
    if (target.startsWith("fonts/") || /\.(ttf|otf)$/i.test(target)) {
      if (!fileId) {
        throw new BadRequestException(
          "Custom font key requires fileId scoping",
        );
      }
      const key = target.startsWith("fonts/")
        ? target
        : `fonts/${fileId}/${normalizeAssetRelativePath(target)}`;
      validateFileScopedS3Key(key, fileId, "fonts");
      const fontBuf = await fetchS3Buffer(s3, bucket, key);
      const ext = detectFontFormat(fontBuf, MAX_FONT_BYTES);
      const fname = `font_${Object.keys(assets).length}.${ext}`;
      assets[fname] = fontBuf;
      customFontFiles[fontId] = fname;
    } else {
      safeMappings[fontId] = target;
    }
  }

  return { fontMappings: safeMappings, customFontFiles };
}

async function resolveImageAsset(
  imageData: string,
  sessionId: string,
  s3: S3Client,
  bucket: string,
  cache: Map<string, { filename: string }>,
  assets: Record<string, Buffer>,
): Promise<string> {
  if (typeof imageData !== "string" || !imageData) {
    throw new BadRequestException("Missing image data");
  }

  const cached = cache.get(imageData);
  if (cached) return cached.filename;

  let buffer: Buffer;
  let ext: "png" | "jpg";

  if (imageData.startsWith("signatures/")) {
    validateSignatureS3Key(imageData, sessionId);
    const res = await s3.send(
      new GetObjectCommand({ Bucket: bucket, Key: imageData }),
    );
    if (!res.Body) {
      throw new BadRequestException("Referenced signature image not found");
    }
    const raw = await res.Body.transformToByteArray();
    buffer = Buffer.from(raw);
    ext = detectImageFormat(buffer, MAX_IMAGE_BYTES);
  } else if (imageData.startsWith("data:image/")) {
    const parsed = parseDataUrlImage(imageData, MAX_IMAGE_BYTES);
    buffer = parsed.buffer;
    ext = parsed.ext;
  } else {
    throw new BadRequestException("Unsupported image source");
  }

  const filename = `asset_${Object.keys(assets).length}.${ext}`;
  assets[filename] = buffer;
  cache.set(imageData, { filename });
  return filename;
}

/**
 * Split session annotation rows into edits/overlays and resolve all external
 * signature/image references into validated binary assets inside an isolated map.
 */
export async function buildExportJobPayload(params: {
  sessionId: string;
  records: AnnotationRecordLike[];
  explicitEdits?: any[];
  formValues?: Record<string, any>;
  s3: S3Client;
  bucket: string;
}): Promise<PreparedExportPayload> {
  const { sessionId, records, explicitEdits, formValues, s3, bucket } = params;
  const edits: any[] = [];
  const overlays: { page: number; annotations: any[] }[] = [];
  const assets: Record<string, Buffer> = {};
  const cache = new Map<string, { filename: string }>();

  const pushEdit = async (rawEdit: any, fallbackPage?: number) => {
    const edit = { ...rawEdit, page: rawEdit.page ?? fallbackPage ?? 0 };
    if (edit.mode === "image-replace" && edit.imageData) {
      edit.imageFile = await resolveImageAsset(
        edit.imageData,
        sessionId,
        s3,
        bucket,
        cache,
        assets,
      );
      delete edit.imageData;
    }
    edits.push(edit);
  };

  for (const raw of explicitEdits || []) {
    await pushEdit(raw);
  }

  for (const rec of records) {
    const items = Array.isArray(rec.annotations)
      ? (rec.annotations as any[])
      : [];
    const pageOverlays: any[] = [];

    for (const item of items) {
      if (!item || typeof item !== "object") continue;

      if (item.kind === "text-edit" || item.kind === "image-edit") {
        await pushEdit(item, rec.page);
        continue;
      }

      if (
        (item.type === "image" || item.type === "signature") &&
        item.imageData
      ) {
        const imageFile = await resolveImageAsset(
          item.imageData,
          sessionId,
          s3,
          bucket,
          cache,
          assets,
        );
        const clone = { ...item, imageFile };
        delete clone.imageData;
        pageOverlays.push(clone);
      } else {
        pageOverlays.push(item);
      }
    }

    if (pageOverlays.length > 0) {
      overlays.push({ page: rec.page, annotations: pageOverlays });
    }
  }

  return { edits, overlays, formValues, assets };
}

/**
 * Normalize pdf-client's direct /editor/export payload (`modifications`,
 * bottom-left `annotations`, `fontMappings`, `formValues`, `password`).
 */
export async function buildDirectExportPayload(params: {
  fileId: string;
  pdfBuffer: Buffer;
  annotations?: any[];
  modifications?: any[];
  formValues?: Record<string, any>;
  fontMappings?: Record<string, string>;
  password?: string;
  s3: S3Client;
  bucket: string;
  engineService?: EmbeddedImageExtractor & StructureExtractor;
}): Promise<PreparedExportPayload> {
  const {
    fileId,
    pdfBuffer,
    annotations = [],
    modifications = [],
    formValues,
    fontMappings,
    password,
    s3,
    bucket,
    engineService,
  } = params;

  const edits: any[] = [];
  const overlays: { page: number; annotations: any[] }[] = [];
  const assets: Record<string, Buffer> = {};
  const cache = new Map<
    string,
    { filename?: string; inlineDataUrl?: string }
  >();

  // Lazily extract document structure once if any text modification is missing
  // styling fields that can be recovered from the original PDF via originalId.
  const elementMap: Map<string, any> =
    engineService && needsOriginalLookup(modifications)
      ? await buildElementMap(pdfBuffer as Buffer, engineService)
      : new Map();

  for (const mod of modifications) {
    if (!mod || typeof mod !== "object") continue;
    const page = Number(mod.page ?? 0);
    if (!Number.isInteger(page) || page < 0) {
      throw new BadRequestException("Invalid modification page index");
    }

    const origBbox =
      mod.originalLeft !== undefined &&
      mod.originalTop !== undefined &&
      mod.originalWidth !== undefined &&
      mod.originalHeight !== undefined
        ? buildBboxFromTopLeft(
            mod.originalLeft,
            mod.originalTop,
            mod.originalWidth,
            mod.originalHeight,
          )
        : mod.originalBbox
          ? mod.originalBbox
          : buildBboxFromTopLeft(mod.left, mod.top, mod.width, mod.height);

    const hasTargetBox =
      mod.left !== undefined &&
      mod.top !== undefined &&
      mod.width !== undefined &&
      mod.height !== undefined;
    const targetBbox = hasTargetBox
      ? buildBboxFromTopLeft(mod.left, mod.top, mod.width, mod.height)
      : undefined;

    const isImageMod =
      mod.type === "image" ||
      Boolean(mod.imageSrc || mod.imageData) ||
      mod.mode === "image-replace" ||
      mod.mode === "image-delete";

    if (isImageMod) {
      const rawImg = mod.imageSrc || mod.imageData;
      if (!rawImg || mod.mode === "image-delete") {
        edits.push({
          page,
          mode: "image-delete",
          originalBbox: origBbox,
          coordSystem: "top-left",
        });
        continue;
      }

      const resolved = await resolveFileScopedImage({
        rawRef: rawImg,
        fileId,
        pdfBuffer,
        s3,
        bucket,
        cache,
        assets,
        engineService,
      });

      edits.push({
        page,
        mode: "image-replace",
        type: "image",
        originalBbox: origBbox,
        targetBbox: targetBbox || origBbox,
        imageFile: resolved.imageFile,
        imageSrc: resolved.inlineDataUrl,
        coordSystem: "top-left",
      });
      continue;
    }

    // Look up the original element's styling when this modification omits fields.
    // `orig` is only populated when originalId is present and was found in the
    // extracted structure — explicit values in `mod` always take precedence.
    const orig = mod.originalId ? elementMap.get(mod.originalId) : undefined;
    const rawLines = mod.lines ?? orig?.lines;
    const firstLineOrigin =
      Array.isArray(orig?.lines) && orig.lines.length > 0
        ? orig.lines[0]?.origin
        : undefined;

    edits.push({
      page,
      mode: mod.mode === "paragraph" ? "paragraph" : "line",
      originalId: mod.originalId,
      originalBbox: origBbox,
      targetBbox: targetBbox || origBbox,
      newText: mod.newText !== undefined ? String(mod.newText) : "",
      fontId: mod.fontId ?? orig?.fontId,
      fontName:
        mod.fontName ?? mod.fontFamily ?? orig?.fontName ?? orig?.fontFamily,
      fontWeight: mod.fontWeight ?? orig?.fontWeight,
      fontWeightValue: mod.fontWeightValue ?? orig?.fontWeightValue,
      fontStyle: mod.fontStyle ?? orig?.fontStyle,
      fontSize: mod.fontSize ?? orig?.fontSize ?? 12,
      color: mod.color ?? orig?.color ?? "#000000",
      opacity: mod.opacity ?? orig?.opacity ?? 1.0,
      flags: mod.flags ?? orig?.flags ?? 0,
      letterSpacing: mod.letterSpacing ?? orig?.letterSpacing ?? 0,
      lineHeight: mod.lineHeight ?? orig?.lineHeight,
      textAlign: mod.textAlign ?? mod.align ?? orig?.textAlign,
      scaleX: mod.scaleX,
      rotation: mod.rotation ?? orig?.rotation,
      dir: mod.dir ?? orig?.dir,
      originalOrigin: mod.origin ?? orig?.origin ?? firstLineOrigin,
      originalLines: Array.isArray(rawLines)
        ? rawLines.map((l: any) =>
            buildBboxFromTopLeft(l.left, l.top, l.width, l.height),
          )
        : undefined,
      coordSystem: "top-left",
    });
  }

  const pageGroupMap = new Map<number, any[]>();
  const pushOverlayItem = (fallbackPage: number, rawItem: any) => {
    const pg = Number(rawItem.page ?? fallbackPage ?? 0);
    if (!Number.isInteger(pg) || pg < 0) {
      throw new BadRequestException("Invalid annotation page index");
    }
    const list = pageGroupMap.get(pg) || [];
    list.push(rawItem);
    pageGroupMap.set(pg, list);
  };

  for (const entry of annotations) {
    if (!entry || typeof entry !== "object") continue;
    const rawItems = Array.isArray(entry.annotations)
      ? entry.annotations
      : [entry];
    const groupPage = Number(entry.page ?? 0);

    for (const item of rawItems) {
      if (!item || typeof item !== "object") continue;
      const normalized = {
        ...item,
        coordSystem: item.coordSystem || "bottom-left",
      };

      if (
        (normalized.type === "image" || normalized.type === "signature") &&
        (normalized.imageData || normalized.imageSrc || normalized.src)
      ) {
        const rawRef =
          normalized.imageData || normalized.imageSrc || normalized.src;
        const resolved = await resolveFileScopedImage({
          rawRef,
          fileId,
          pdfBuffer,
          s3,
          bucket,
          cache,
          assets,
          engineService,
        });
        if (resolved.imageFile) {
          normalized.imageFile = resolved.imageFile;
          delete normalized.imageData;
          delete normalized.imageSrc;
        } else if (resolved.inlineDataUrl) {
          normalized.imageData = resolved.inlineDataUrl;
        }
      }

      pushOverlayItem(groupPage, normalized);
    }
  }

  for (const [pg, items] of pageGroupMap.entries()) {
    overlays.push({ page: pg, annotations: items });
  }

  const resolvedFonts = await resolveFontMappingsForExport({
    fileId,
    fontMappings,
    s3,
    bucket,
    assets,
  });

  return {
    edits,
    overlays,
    formValues,
    fontMappings: resolvedFonts.fontMappings,
    customFontFiles: resolvedFonts.customFontFiles,
    password: typeof password === "string" && password ? password : undefined,
    assets,
  };
}
