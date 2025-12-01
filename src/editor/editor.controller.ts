import { Controller, Post, Body, Get, Param, UseInterceptors, UploadedFile } from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { EditorService } from './editor.service';
import { CreateSessionDto } from './dto/create-session.dto';
import { SaveAnnotationsDto } from './dto/save-annotations.dto';
import { ExportPdfDto } from './dto/export-pdf.dto';

@Controller('editor')
export class EditorController {
    constructor(private readonly editorService: EditorService) { }

    @Post('sessions')
    async createSession(@Body() body: CreateSessionDto) {
        return this.editorService.createSession(body.fileId, body.userId);
    }

    @Get('original/:fileId')
    async getOriginalUrl(@Param('fileId') fileId: string) {
        return this.editorService.getSignedUrl(fileId);
    }

    @Post(':sessionId/annotations')
    async saveAnnotations(
        @Param('sessionId') sessionId: string,
        @Body() body: SaveAnnotationsDto,
    ) {
        return this.editorService.saveAnnotations(sessionId, body.page, body.annotations);
    }

    @Get(':sessionId/annotations')
    async getAnnotations(@Param('sessionId') sessionId: string) {
        return this.editorService.getAnnotations(sessionId);
    }

    @Post(':sessionId/export')
    async exportPdf(
        @Param('sessionId') sessionId: string,
        @Body() body: ExportPdfDto,
    ) {
        return this.editorService.enqueueExport(sessionId, body.type, body.formValues);
    }

    @Get('jobs/:jobId/status')
    async getJobStatus(@Param('jobId') jobId: string) {
        return this.editorService.getJobStatus(jobId);
    }

    @Post(':sessionId/signature')
    @UseInterceptors(FileInterceptor('file'))
    async uploadSignature(
        @Param('sessionId') sessionId: string,
        @UploadedFile() file: Express.Multer.File,
    ) {
        return this.editorService.uploadSignature(sessionId, file);
    }

    @Post('upload')
    @UseInterceptors(FileInterceptor('file'))
    async uploadOriginal(@UploadedFile() file: Express.Multer.File) {
        return this.editorService.uploadOriginal(file);
    }
}
