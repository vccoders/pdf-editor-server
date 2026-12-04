import { BadRequestException } from "@nestjs/common";

export const MAX_PDF_BYTES_DEFAULT = 20 * 1024 * 1024;
export const MAX_IMAGE_BYTES = 5 * 1024 * 1024;

const ID_RE = /^[a-zA-Z0-9_-]{1,64}$/;
const SIGNATURE_KEY_RE =
  /^signatures\/([a-zA-Z0-9_-]{1,64})\/[a-zA-Z0-9-]{1,64}\.(png|jpg)$/;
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
