import {
  Controller,
  Post,
  Body,
  Get,
  Headers,
  Param,
  Query,
  UseInterceptors,
  UploadedFile,
} from "@nestjs/common";
import { FileInterceptor } from "@nestjs/platform-express";
import { EditorService } from "./editor.service";
import { StorageCleanupService } from "../storage/storage-cleanup.service";
import { CreateSessionDto } from "./dto/create-session.dto";
import { SaveAnnotationsDto } from "./dto/save-annotations.dto";
import { ExportPdfDto } from "./dto/export-pdf.dto";
import {
  MAX_IMAGE_BYTES,
  MAX_PDF_BYTES_DEFAULT,
} from "../common/file-validation";
import {
  PublicRoute,
  RateLimit,
  SkipRateLimit,
} from "../common/rate-limit.decorator";

@Controller("editor")
export class EditorController {
  constructor(
    private readonly editorService: EditorService,
    private readonly cleanupService: StorageCleanupService,
  ) {}

  @PublicRoute()
  @SkipRateLimit()
  @Get("health")
  health() {
    return { ok: true, engine: "pymupdf" };
  }

  @PublicRoute()
  @RateLimit(10, 60)
  @Post("cleanup")
  async triggerCleanup(@Headers("x-cleanup-secret") secret?: string) {
    this.cleanupService.assertCleanupSecret(secret);
    return this.cleanupService.runCleanup();
  }

  @RateLimit(20, 60)
  @Get(":fileId/spans")
  async getSpans(
    @Param("fileId") fileId: string,
    @Query("page") page?: string,
  ) {
    const pageNum = page !== undefined ? Number(page) : undefined;
    return this.editorService.extractSpans(
      fileId,
      Number.isInteger(pageNum) && pageNum >= 0 ? pageNum : undefined,
    );
  }

  @Post("sessions")
  async createSession(@Body() body: CreateSessionDto) {
    return this.editorService.createSession(body.fileId, body.userId);
  }

  @Get("original/:fileId")
  async getOriginalUrl(@Param("fileId") fileId: string) {
    return this.editorService.getSignedUrl(fileId);
  }

  @Post(":sessionId/annotations")
  async saveAnnotations(
    @Param("sessionId") sessionId: string,
    @Body() body: SaveAnnotationsDto,
  ) {
    return this.editorService.saveAnnotations(
      sessionId,
      body.page,
      body.annotations,
    );
  }

  @Get(":sessionId/annotations")
  async getAnnotations(@Param("sessionId") sessionId: string) {
    return this.editorService.getAnnotations(sessionId);
  }

  @RateLimit(20, 60)
  @Post(":sessionId/export")
  async exportPdf(
    @Param("sessionId") sessionId: string,
    @Body() body: ExportPdfDto,
  ) {
    return this.editorService.enqueueExport(
      sessionId,
      body.type,
      body.formValues,
      body.edits,
      body.sync,
    );
  }

  @Get("jobs/:jobId/status")
  async getJobStatus(@Param("jobId") jobId: string) {
    return this.editorService.getJobStatus(jobId);
  }

  @RateLimit(20, 60)
  @Post(":sessionId/signature")
  @UseInterceptors(
    FileInterceptor("file", { limits: { fileSize: MAX_IMAGE_BYTES } }),
  )
  async uploadSignature(
    @Param("sessionId") sessionId: string,
    @UploadedFile() file: Express.Multer.File,
  ) {
    return this.editorService.uploadSignature(sessionId, file);
  }

  @RateLimit(20, 60)
  @Post("upload")
  @UseInterceptors(
    FileInterceptor("file", { limits: { fileSize: MAX_PDF_BYTES_DEFAULT } }),
  )
  async uploadOriginal(@UploadedFile() file: Express.Multer.File) {
    return this.editorService.uploadOriginal(file);
  }
}
