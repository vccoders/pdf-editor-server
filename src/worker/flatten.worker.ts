import Queue = require("bull");
import { s3Client, bucketName } from "../storage/s3-client";
import { GetObjectCommand, PutObjectCommand } from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import * as dotenv from "dotenv";
import { PrismaClient } from "@prisma/client";
import { EngineService } from "../engine/engine.service";
import { sanitizeIdentifier } from "../common/file-validation";
import { buildExportJobPayload } from "../editor/export-payload.helper";

dotenv.config();

const prisma = new PrismaClient();
const engineService = new EngineService();

export const queue = new Queue(
  "pdf-editor",
  process.env.REDIS_URL || "redis://localhost:6379",
);

queue.process("export-pdf", async (job) => {
  const { sessionId, formValues, edits: explicitEdits } = job.data;
  const safeSessionId = sanitizeIdentifier(sessionId, "sessionId");

  const session = await prisma.editorSession.findUnique({
    where: { id: safeSessionId },
  });
  if (!session) throw new Error(`Session not found: ${safeSessionId}`);
  const safeFileId = sanitizeIdentifier(session.fileId, "fileId");

  const pdfResponse = await s3Client.send(
    new GetObjectCommand({
      Bucket: bucketName,
      Key: `originals/${safeFileId}.pdf`,
    }),
  );
  if (!pdfResponse.Body) {
    throw new Error(`Original PDF not found: ${safeFileId}`);
  }

  const pdfBuffer = Buffer.from(await pdfResponse.Body.transformToByteArray());
  const records = await prisma.editorAnnotation.findMany({
    where: { sessionId: safeSessionId },
    orderBy: { page: "asc" },
  });

  const payload = await buildExportJobPayload({
    sessionId: safeSessionId,
    records,
    explicitEdits,
    formValues,
    s3: s3Client,
    bucket: bucketName,
  });

  const { pdfBytes, audit } = await engineService.applyEdits(
    pdfBuffer,
    payload,
  );

  const exportKey = `exports/${safeSessionId}_${Date.now()}.pdf`;
  await s3Client.send(
    new PutObjectCommand({
      Bucket: bucketName,
      Key: exportKey,
      Body: pdfBytes,
      ContentType: "application/pdf",
    }),
  );

  const signedUrl = await getSignedUrl(
    s3Client,
    new GetObjectCommand({ Bucket: bucketName, Key: exportKey }),
    { expiresIn: 3600 },
  );

  await prisma.editorExport.create({
    data: {
      sessionId: safeSessionId,
      fileKey: exportKey,
      jobId: String(job.id),
      status: "completed",
    },
  });

  return { status: "completed", url: signedUrl, key: exportKey, audit };
});
