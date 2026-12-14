import { BadRequestException } from "@nestjs/common";

export const MAX_PDF_BYTES_DEFAULT = 20 * 1024 * 1024;
export const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
export const MAX_FONT_BYTES = 10 * 1024 * 1024;

const ID_RE = /^[a-zA-Z0-9_-]{1,64}$/;
const SIGNATURE_KEY_RE =
  /^signatures\/([a-zA-Z0-9_-]{1,64})\/[a-zA-Z0-9-]{1,64}\.(png|jpg)$/;
const ASSET_IMAGE_KEY_RE =
  /^assets\/([a-zA-Z0-9_-]{1,64})\/[a-zA-Z0-9_-]{1,64}\.(png|jpg)$/;
const FONT_ASSET_KEY_RE =
  /^fonts\/([a-zA-Z0-9_-]{1,64})\/[a-zA-Z0-9_-]{1,64}\.(ttf|otf)$/;
const SAFE_ASSET_FILENAME_RE = /^[a-zA-Z0-9_.-]{1,128}$/;
const SAFE_FONT_ID_RE = /^(?:xref_\d+|font_[a-z0-9_]{1,64})$/;
const DATA_URL_RE = /^data:image\/(png|jpeg|jpg);base64,([A-Za-z0-9+/=]+)$/;

export function sanitizeIdentifier(
  value: string,
  label = "identifier",
): string {
  if (!value || !ID_RE.test(value)) {
    throw new BadRequestException(`Invalid ${label}`);
  }
  return value;
}

export function validatePdfBytes(
  buf: Buffer | Uint8Array | undefined,
  maxBytes = MAX_PDF_BYTES_DEFAULT,
): void {
  if (!buf || buf.length < 5) {
    throw new BadRequestException("Invalid or empty PDF file");
  }
  if (buf.length > maxBytes) {
    throw new BadRequestException(
      `PDF exceeds max size of ${Math.round(maxBytes / 1024 / 1024)} MB`,
    );
  }
  const header = Buffer.from(buf.subarray(0, 5)).toString("ascii");
  if (!header.startsWith("%PDF-")) {
    throw new BadRequestException("File is not a valid PDF");
  }
}

export function detectImageFormat(
  buf: Buffer | Uint8Array | undefined,
  maxBytes = MAX_IMAGE_BYTES,
): "png" | "jpg" {
  if (!buf || buf.length < 8) {
    throw new BadRequestException("Invalid or empty image file");
  }
  if (buf.length > maxBytes) {
    throw new BadRequestException(
      `Image exceeds max size of ${Math.round(maxBytes / 1024 / 1024)} MB`,
    );
  }
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a
  ) {
    return "png";
  }
  // JPEG: FF D8 FF
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return "jpg";
  }
  throw new BadRequestException("Only valid PNG or JPEG images are supported");
}

export function parseDataUrlImage(
  dataUrl: string,
  maxBytes = MAX_IMAGE_BYTES,
): { buffer: Buffer; ext: "png" | "jpg" } {
  if (typeof dataUrl !== "string") {
    throw new BadRequestException("Invalid image data");
  }
  const match = DATA_URL_RE.exec(dataUrl.trim());
  if (!match) {
    throw new BadRequestException("Unsupported image data URL format");
  }
  const b64 = match[2];
  // Quick pre-decode upper bound check to avoid allocating huge buffers
  const estimatedBytes = Math.ceil((b64.length * 3) / 4);
  if (estimatedBytes > maxBytes + 1024) {
    throw new BadRequestException(
      `Image exceeds max size of ${Math.round(maxBytes / 1024 / 1024)} MB`,
    );
  }
  const buffer = Buffer.from(b64, "base64");
  const ext = detectImageFormat(buffer, maxBytes);
  return { buffer, ext };
}

export function validateSignatureS3Key(
  key: string,
  expectedSessionId: string,
): "png" | "jpg" {
  const match = SIGNATURE_KEY_RE.exec(key);
  if (!match) {
    throw new BadRequestException("Invalid signature storage key");
  }
  if (match[1] !== expectedSessionId) {
    throw new BadRequestException("Signature key does not belong to session");
  }
  return match[2] as "png" | "jpg";
}

export function detectFontFormat(
  buf: Buffer | Uint8Array | undefined,
  maxBytes = MAX_FONT_BYTES,
): "ttf" | "otf" {
  if (!buf || buf.length < 12) {
    throw new BadRequestException("Invalid or empty font file");
  }
  if (buf.length > maxBytes) {
    throw new BadRequestException(
      `Font exceeds max size of ${Math.round(maxBytes / 1024 / 1024)} MB`,
    );
  }
  const isTtfVersion =
    buf[0] === 0x00 && buf[1] === 0x01 && buf[2] === 0x00 && buf[3] === 0x00;
  const tag = Buffer.from(buf.subarray(0, 4)).toString("ascii");
  if (isTtfVersion || tag === "true") {
    return "ttf";
  }
  if (tag === "OTTO") {
    return "otf";
  }
  throw new BadRequestException(
    "Only valid TTF or OTF font files are supported",
  );
}

export function validateFileScopedS3Key(
  key: string,
  expectedFileId: string,
  prefix: "assets" | "fonts",
): string {
  const re = prefix === "assets" ? ASSET_IMAGE_KEY_RE : FONT_ASSET_KEY_RE;
  const match = re.exec(key);
  if (!match) {
    throw new BadRequestException(`Invalid ${prefix} storage key`);
  }
  if (match[1] !== expectedFileId) {
    throw new BadRequestException(
      `Storage key does not belong to file: ${expectedFileId}`,
    );
  }
  return match[2];
}

export function normalizeAssetRelativePath(raw: string): string {
  const cleaned = String(raw || "")
    .replace(/^\/+/, "")
    .trim();
  if (
    !cleaned ||
    cleaned.includes("\\") ||
    cleaned.includes("\0") ||
    cleaned.includes("..")
  ) {
    throw new BadRequestException("Invalid asset path");
  }
  return cleaned;
}

export function isSafeAssetFilename(filename: string): boolean {
  return SAFE_ASSET_FILENAME_RE.test(filename) && !filename.includes("..");
}

export function isSafeFontId(fontId: string): boolean {
  return SAFE_FONT_ID_RE.test(fontId);
}
