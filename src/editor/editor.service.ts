import { Injectable, NotFoundException } from '@nestjs/common';
import { QueueService } from '../queue/queue.service';
import { s3Client, bucketName } from '../storage/s3-client';
import { PutObjectCommand, GetObjectCommand } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { v4 as uuidv4 } from 'uuid';
import { PrismaService } from '../prisma/prisma.service';

@Injectable()
export class EditorService {
    constructor(
        private readonly queueService: QueueService,
        private readonly prisma: PrismaService
    ) { }

    async createSession(fileId: string, userId?: string) {
        const session = await this.prisma.editorSession.create({
            data: {
                fileId,
                userId,
            }
        });
        return { sessionId: session.id, fileId };
    }

    async getSignedUrl(fileId: string) {
        const key = `originals/${fileId}.pdf`;
        const command = new GetObjectCommand({
            Bucket: bucketName,
            Key: key,
        });

        const url = await getSignedUrl(s3Client, command, { expiresIn: 3600 });
        return { url };
    }

    async saveAnnotations(sessionId: string, page: number, annotations: any[]) {
        // Check if session exists
        const session = await this.prisma.editorSession.findUnique({ where: { id: sessionId } });
        if (!session) throw new NotFoundException('Session not found');

        const existing = await this.prisma.editorAnnotation.findFirst({
            where: { sessionId, page }
        });

        if (existing) {
            await this.prisma.editorAnnotation.update({
                where: { id: existing.id },
                data: { annotations: annotations as any }
            });
        } else {
            await this.prisma.editorAnnotation.create({
                data: {
                    sessionId,
                    page,
                    annotations: annotations as any
                }
            });
        }

        return { ok: true };
    }

    async getAnnotations(sessionId: string) {
        const annotations = await this.prisma.editorAnnotation.findMany({
            where: { sessionId },
            orderBy: { page: 'asc' }
        });

        return {
            annotations: annotations.map(a => ({
                page: a.page,
                annotations: a.annotations
            }))
        };
    }

    async enqueueExport(sessionId: string, type: 'flatten' | 'annotations-only' = 'flatten', formValues?: any) {
        const job = await this.queueService.addJob('export-pdf', {
            sessionId,
            type,
            formValues,
        });

        return { jobId: job.id };
    }

    async getJobStatus(jobId: string) {
        const job = await this.queueService.getJob(jobId);
        if (!job) throw new NotFoundException('Job not found');

        const state = await job.getState();
        return {
            id: job.id,
            state,
            progress: await job.progress(),
            returnvalue: job.returnvalue,
        };
    }

    async uploadSignature(sessionId: string, file: Express.Multer.File) {
        const key = `signatures/${sessionId}/${uuidv4()}.png`;

        await s3Client.send(new PutObjectCommand({
            Bucket: bucketName,
            Key: key,
            Body: file.buffer,
            ContentType: file.mimetype,
        }));

        return { key };
    }

    async uploadOriginal(file: Express.Multer.File) {
        console.log('Uploading original file:', file.originalname, file.mimetype, file.size);
        const fileId = uuidv4();
        const key = `originals/${fileId}.pdf`;

        try {
            await s3Client.send(new PutObjectCommand({
                Bucket: bucketName,
                Key: key,
                Body: file.buffer,
                ContentType: 'application/pdf',
            }));

            console.log('File uploaded successfully, fileId:', fileId);
            return { fileId };
        } catch (err) {
            console.error('Upload failed:', err);
            throw err;
        }
    }
}
