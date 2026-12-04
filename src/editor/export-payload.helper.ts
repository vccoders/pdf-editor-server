import { BadRequestException } from "@nestjs/common";
import { GetObjectCommand, S3Client } from "@aws-sdk/client-s3";
import {
  detectImageFormat,
  MAX_IMAGE_BYTES,
  parseDataUrlImage,
  validateSignatureS3Key,
} from "../common/file-validation";

export interface AnnotationRecordLike {
  page: number;
  annotations: unknown;
}

export interface PreparedExportPayload {
  edits: any[];
  overlays: { page: number; annotations: any[] }[];
  formValues?: Record<string, any>;
  assets: Record<string, Buffer>;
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
