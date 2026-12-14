import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from "@nestjs/common";
import { QueueService } from "../queue/queue.service";
import { s3Client, bucketName } from "../storage/s3-client";
import {
  PutObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
} from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { v4 as uuidv4 } from "uuid";
import { PrismaService } from "../prisma/prisma.service";
import { EngineService } from "../engine/engine.service";
import {
  detectFontFormat,
  detectImageFormat,
  isSafeAssetFilename,
  isSafeFontId,
  MAX_FONT_BYTES,
  MAX_IMAGE_BYTES,
  normalizeAssetRelativePath,
  sanitizeIdentifier,
  validateFileScopedS3Key,
} from "../common/file-validation";
import {
  buildDirectExportPayload,
  buildExportJobPayload,
} from "./export-payload.helper";
import { ExportDirectDto } from "./dto/export-pdf.dto";

@Injectable()
export class EditorService {
  constructor(
    private readonly queueService: QueueService,
    private readonly prisma: PrismaService,
    private readonly engineService: EngineService,
  ) {}

  private isS3NotFound(err: any): boolean {
    const status = err?.$metadata?.httpStatusCode;
    return (
      status === 404 || err?.name === "NotFound" || err?.name === "NoSuchKey"
    );
  }

  private async ensureOriginalExists(fileId: string): Promise<string> {
    const safeId = sanitizeIdentifier(fileId, "fileId");
    try {
      await s3Client.send(
        new HeadObjectCommand({
          Bucket: bucketName,
          Key: `originals/${safeId}.pdf`,
        }),
      );
      return safeId;
    } catch (err: any) {
      if (this.isS3NotFound(err)) {
        throw new NotFoundException(`Original PDF not found: ${safeId}`);
      }
      throw err;
    }
  }

  private async downloadOriginalPdf(fileId: string): Promise<Buffer> {
    const safeId = sanitizeIdentifier(fileId, "fileId");
    const key = `originals/${safeId}.pdf`;
    try {
      const res = await s3Client.send(
        new GetObjectCommand({ Bucket: bucketName, Key: key }),
      );
      if (!res.Body) {
        throw new NotFoundException(`Original PDF not found: ${safeId}`);
      }
      const bytes = await res.Body.transformToByteArray();
      return Buffer.from(bytes);
    } catch (err: any) {
      if (this.isS3NotFound(err)) {
        throw new NotFoundException(`Original PDF not found: ${safeId}`);
      }
      throw err;
    }
  }

  async createSession(fileId: string, userId?: string) {
    const safeId = await this.ensureOriginalExists(fileId);
    const session = await this.prisma.editorSession.create({
      data: {
        fileId: safeId,
        userId,
      },
    });
    return { sessionId: session.id, fileId: safeId };
  }

  async getSignedUrl(fileId: string) {
    const safeId = await this.ensureOriginalExists(fileId);
    const key = `originals/${safeId}.pdf`;
    const command = new GetObjectCommand({
      Bucket: bucketName,
      Key: key,
    });

    const url = await getSignedUrl(s3Client, command, { expiresIn: 3600 });
    return { url };
  }

  async extractSpans(fileId: string, page?: number) {
    const pdfBuffer = await this.downloadOriginalPdf(fileId);
    return this.engineService.extractSpans(pdfBuffer, page);
  }

  async extractStructure(fileId: string, page?: number) {
    const safeId = sanitizeIdentifier(fileId, "fileId");
    const pdfBuffer = await this.downloadOriginalPdf(safeId);
    const structure = await this.engineService.extractStructure(
      pdfBuffer,
      page,
    );
    if (Array.isArray(structure?.fonts)) {
      structure.fonts = structure.fonts.map((font: any) => ({
        ...font,
        url: `/editor/font/${safeId}/${font.id}`,
      }));
    }
    return structure;
  }

  async getFontAsset(
    fileId: string,
    fontId: string,
  ): Promise<{ buffer: Buffer; contentType: string; ext: string }> {
    const safeId = sanitizeIdentifier(fileId, "fileId");
    if (!isSafeFontId(fontId)) {
      throw new BadRequestException("Invalid font identifier");
    }
    const pdfBuffer = await this.downloadOriginalPdf(safeId);
    return this.engineService.extractEmbeddedFont(pdfBuffer, fontId);
  }

  async getAsset(
    fileId: string,
    rawAssetPath: string,
  ): Promise<{ buffer: Buffer; contentType: string }> {
    const safeId = sanitizeIdentifier(fileId, "fileId");
    const rel = normalizeAssetRelativePath(rawAssetPath);

    if (/^(xref_\d+|page\d+_img\d+)\.(png|jpg|jpeg)$/i.test(rel)) {
      const pdfBuffer = await this.downloadOriginalPdf(safeId);
      return this.engineService.extractEmbeddedImage(pdfBuffer, rel);
    }

    let key: string;
    let contentType: string;

    if (rel.startsWith("assets/")) {
      const ext = validateFileScopedS3Key(rel, safeId, "assets");
      key = rel;
      contentType = ext === "png" ? "image/png" : "image/jpeg";
    } else if (rel.startsWith("fonts/")) {
      const ext = validateFileScopedS3Key(rel, safeId, "fonts");
      key = rel;
      contentType = ext === "otf" ? "font/otf" : "font/ttf";
    } else if (isSafeAssetFilename(rel)) {
      if (/\.(ttf|otf)$/i.test(rel)) {
        key = `fonts/${safeId}/${rel}`;
        const ext = validateFileScopedS3Key(key, safeId, "fonts");
        contentType = ext === "otf" ? "font/otf" : "font/ttf";
      } else {
        key = `assets/${safeId}/${rel}`;
        const ext = validateFileScopedS3Key(key, safeId, "assets");
        contentType = ext === "png" ? "image/png" : "image/jpeg";
      }
    } else {
      throw new BadRequestException("Unsupported asset path");
    }

    try {
      const res = await s3Client.send(
        new GetObjectCommand({ Bucket: bucketName, Key: key }),
      );
      if (!res.Body) {
        throw new NotFoundException(`Asset not found: ${rel}`);
      }
      const bytes = await res.Body.transformToByteArray();
      return { buffer: Buffer.from(bytes), contentType };
    } catch (err: any) {
      if (this.isS3NotFound(err)) {
        throw new NotFoundException(`Asset not found: ${rel}`);
      }
      throw err;
    }
  }

  async uploadFont(fileId: string, file: Express.Multer.File) {
    if (!file) throw new BadRequestException("Font file missing");
    const safeId = await this.ensureOriginalExists(fileId);
    const ext = detectFontFormat(file.buffer, MAX_FONT_BYTES);
    const contentType = ext === "otf" ? "font/otf" : "font/ttf";
    const key = `fonts/${safeId}/${uuidv4()}.${ext}`;

    await s3Client.send(
      new PutObjectCommand({
        Bucket: bucketName,
        Key: key,
        Body: file.buffer,
        ContentType: contentType,
      }),
    );

    return { key };
  }

  async uploadImage(fileId: string, file: Express.Multer.File) {
    if (!file) throw new BadRequestException("Image file missing");
    const safeId = await this.ensureOriginalExists(fileId);
    const ext = detectImageFormat(file.buffer, MAX_IMAGE_BYTES);
    const contentType = ext === "png" ? "image/png" : "image/jpeg";
    const key = `assets/${safeId}/${uuidv4()}.${ext}`;

    await s3Client.send(
      new PutObjectCommand({
        Bucket: bucketName,
        Key: key,
        Body: file.buffer,
        ContentType: contentType,
      }),
    );

    const url = await getSignedUrl(
      s3Client,
      new GetObjectCommand({ Bucket: bucketName, Key: key }),
      { expiresIn: 3600 },
    );

    return { key, url };
  }

  async exportDirect(dto: ExportDirectDto): Promise<{
    pdfBytes: Buffer;
    fileId: string;
    audit: any[];
  }> {
    const safeId = sanitizeIdentifier(dto.fileId, "fileId");
    const pdfBuffer = await this.downloadOriginalPdf(safeId);
    const payload = await buildDirectExportPayload({
      fileId: safeId,
      pdfBuffer,
      annotations: dto.annotations,
      modifications: dto.modifications,
      formValues: dto.formValues,
      fontMappings: dto.fontMappings,
      password: dto.password,
      s3: s3Client,
      bucket: bucketName,
      engineService: this.engineService,
    });

    const { pdfBytes, audit } = await this.engineService.applyEdits(
      pdfBuffer,
      payload,
    );

    return { pdfBytes, fileId: safeId, audit };
  }

  async saveAnnotations(sessionId: string, page: number, annotations: any[]) {
    const safeSessionId = sanitizeIdentifier(sessionId, "sessionId");
    const session = await this.prisma.editorSession.findUnique({
      where: { id: safeSessionId },
    });
    if (!session) throw new NotFoundException("Session not found");

    const existing = await this.prisma.editorAnnotation.findFirst({
      where: { sessionId: safeSessionId, page },
    });

    if (existing) {
      await this.prisma.editorAnnotation.update({
        where: { id: existing.id },
        data: { annotations: annotations as any },
      });
    } else {
      await this.prisma.editorAnnotation.create({
        data: {
          sessionId: safeSessionId,
          page,
          annotations: annotations as any,
        },
      });
    }

    return { ok: true };
  }

  async getAnnotations(sessionId: string) {
    const safeSessionId = sanitizeIdentifier(sessionId, "sessionId");
    const annotations = await this.prisma.editorAnnotation.findMany({
      where: { sessionId: safeSessionId },
      orderBy: { page: "asc" },
    });

    return {
      annotations: annotations.map((a) => ({
        page: a.page,
        annotations: a.annotations,
      })),
    };
  }

  async enqueueExport(
    sessionId: string,
    type: "flatten" | "annotations-only" = "flatten",
    formValues?: any,
    explicitEdits?: any[],
    sync?: boolean,
  ) {
    const safeSessionId = sanitizeIdentifier(sessionId, "sessionId");
    const session = await this.prisma.editorSession.findUnique({
      where: { id: safeSessionId },
    });
    if (!session) throw new NotFoundException("Session not found");

    const runInProcess =
      sync === true ||
      !process.env.REDIS_URL ||
      process.env.IN_PROCESS_EXPORT !== "false";

    if (runInProcess) {
      return this.processExportInProcess(
        session.id,
        session.fileId,
        formValues,
        explicitEdits,
      );
    }

    const job = await this.queueService.addJob("export-pdf", {
      sessionId: safeSessionId,
      type,
      formValues,
      edits: explicitEdits,
    });

    return { jobId: job.id };
  }

  private async processExportInProcess(
    sessionId: string,
    fileId: string,
    formValues?: any,
    explicitEdits?: any[],
  ) {
    const pdfBuffer = await this.downloadOriginalPdf(fileId);
    const records = await this.prisma.editorAnnotation.findMany({
      where: { sessionId },
      orderBy: { page: "asc" },
    });

    const payload = await buildExportJobPayload({
      sessionId,
      records,
      explicitEdits,
      formValues,
      s3: s3Client,
      bucket: bucketName,
    });

    const { pdfBytes, audit } = await this.engineService.applyEdits(
      pdfBuffer,
      payload,
    );

    const exportKey = `exports/${sessionId}_${Date.now()}.pdf`;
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

    const exportRow = await this.prisma.editorExport.create({
      data: {
        sessionId,
        fileKey: exportKey,
        status: "completed",
      },
    });

    return {
      jobId: exportRow.id,
      status: "completed",
      url: signedUrl,
      key: exportKey,
      audit,
    };
  }

  async getJobStatus(jobId: string) {
    const safeJobId = sanitizeIdentifier(jobId, "jobId");
    const exportRow = await this.prisma.editorExport.findUnique({
      where: { id: safeJobId },
    });
    if (exportRow) {
      const url =
        exportRow.status === "completed"
          ? await getSignedUrl(
              s3Client,
              new GetObjectCommand({
                Bucket: bucketName,
                Key: exportRow.fileKey,
              }),
              { expiresIn: 3600 },
            )
          : undefined;
      return {
        id: exportRow.id,
        state: exportRow.status,
        progress: exportRow.status === "completed" ? 100 : 0,
        returnvalue: url
          ? { status: exportRow.status, url, key: exportRow.fileKey }
          : null,
      };
    }

    const job = await this.queueService.getJob(safeJobId);
    if (!job) throw new NotFoundException("Job not found");

    const state = await job.getState();
    return {
      id: job.id,
      state,
      progress: await job.progress(),
      returnvalue: job.returnvalue,
    };
  }

  async uploadSignature(sessionId: string, file: Express.Multer.File) {
    const safeSessionId = sanitizeIdentifier(sessionId, "sessionId");
    if (!file) throw new BadRequestException("Signature file missing");

    const ext = detectImageFormat(file.buffer, MAX_IMAGE_BYTES);
    const contentType = ext === "png" ? "image/png" : "image/jpeg";

    const session = await this.prisma.editorSession.findUnique({
      where: { id: safeSessionId },
    });
    if (!session) throw new NotFoundException("Session not found");

    const key = `signatures/${safeSessionId}/${uuidv4()}.${ext}`;

    await s3Client.send(
      new PutObjectCommand({
        Bucket: bucketName,
        Key: key,
        Body: file.buffer,
        ContentType: contentType,
      }),
    );

    return { key };
  }

  async uploadOriginal(file: Express.Multer.File) {
    if (!file) throw new BadRequestException("PDF file missing");
    this.engineService.validatePdfBuffer(file.buffer);

    const fileId = uuidv4();
    const key = `originals/${fileId}.pdf`;

    await s3Client.send(
      new PutObjectCommand({
        Bucket: bucketName,
        Key: key,
        Body: file.buffer,
        ContentType: "application/pdf",
      }),
    );

    return { fileId };
  }
}
