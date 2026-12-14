import {
  Controller,
  Post,
  Body,
  Get,
  Headers,
  Param,
  Query,
  Req,
  Res,
  ServiceUnavailableException,
  UseInterceptors,
  UploadedFile,
} from "@nestjs/common";
import { FileInterceptor } from "@nestjs/platform-express";
import { Request, Response } from "express";
import { EditorService } from "./editor.service";
import { EngineService } from "../engine/engine.service";
import { StorageCleanupService } from "../storage/storage-cleanup.service";
import { CreateSessionDto } from "./dto/create-session.dto";
import { SaveAnnotationsDto } from "./dto/save-annotations.dto";
import { ExportDirectDto, ExportPdfDto } from "./dto/export-pdf.dto";
import {
  MAX_FONT_BYTES,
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
    private readonly engineService: EngineService,
    private readonly cleanupService: StorageCleanupService,
  ) {}

  @PublicRoute()
  @SkipRateLimit()
  @Get("health")
  async health() {
    const status = await this.engineService.checkHealth();
    if (!status.ok) {
      throw new ServiceUnavailableException(status);
    }
    return status;
  }

  @PublicRoute()
  @RateLimit(10, 60)
  @Post("cleanup")
  async triggerCleanup(@Headers("x-cleanup-secret") secret?: string) {
    this.cleanupService.assertCleanupSecret(secret);
    return this.cleanupService.runCleanup();
  }

  @RateLimit(20, 60)
  @Get("structure/:fileId")
  async getStructure(
    @Param("fileId") fileId: string,
    @Query("page") page?: string,
  ) {
    const pageNum = page !== undefined ? Number(page) : undefined;
    return this.editorService.extractStructure(
      fileId,
      Number.isInteger(pageNum) && pageNum >= 0 ? pageNum : undefined,
    );
  }

  @Get("asset/:fileId/*")
  async getAsset(
    @Param("fileId") fileId: string,
    @Req() req: Request,
    @Res() res: Response,
  ) {
    const wildcard = (req.params as Record<string, string>)["0"] || "";
    const { buffer, contentType } = await this.editorService.getAsset(
      fileId,
      wildcard,
    );
    res.setHeader("Content-Type", contentType);
    res.setHeader("Cache-Control", "private, max-age=3600");
    return res.send(buffer);
  }

  @Get("font/:fileId/:fontId")
  async getFontAsset(
    @Param("fileId") fileId: string,
    @Param("fontId") fontId: string,
    @Res() res: Response,
  ) {
    const { buffer, contentType } = await this.editorService.getFontAsset(
      fileId,
      fontId,
    );
    res.setHeader("Content-Type", contentType);
    res.setHeader("Cache-Control", "private, max-age=3600");
    return res.send(buffer);
  }

  @RateLimit(20, 60)
  @Post("upload-font")
  @UseInterceptors(
    FileInterceptor("file", { limits: { fileSize: MAX_FONT_BYTES } }),
  )
  async uploadFont(
    @Body("fileId") fileId: string,
    @UploadedFile() file: Express.Multer.File,
  ) {
    return this.editorService.uploadFont(fileId, file);
  }

  @RateLimit(20, 60)
  @Post("upload-image")
  @UseInterceptors(
    FileInterceptor("file", { limits: { fileSize: MAX_IMAGE_BYTES } }),
  )
  async uploadImage(
    @Body("fileId") fileId: string,
    @UploadedFile() file: Express.Multer.File,
  ) {
    return this.editorService.uploadImage(fileId, file);
  }

  @RateLimit(20, 60)
  @Post("export")
  async exportDirect(@Body() body: ExportDirectDto, @Res() res: Response) {
    const { pdfBytes, fileId } = await this.editorService.exportDirect(body);
    res.setHeader("Content-Type", "application/pdf");
    res.setHeader(
      "Content-Disposition",
      `attachment; filename="edited-${fileId}.pdf"`,
    );
    res.setHeader("Content-Length", String(pdfBytes.length));
    return res.send(pdfBytes);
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
