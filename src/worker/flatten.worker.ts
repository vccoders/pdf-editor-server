import Queue = require('bull');
import { PDFDocument, rgb, PDFTextField, PDFCheckBox } from 'pdf-lib';
import { s3Client, bucketName } from '../storage/s3-client';
import { GetObjectCommand, PutObjectCommand } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import * as dotenv from 'dotenv';
import { PrismaClient } from '@prisma/client';

dotenv.config();

const prisma = new PrismaClient();

function hexToRgb(hex: string) {
    const result = /^#?([a-f\d]{2})([a-f\d]{2})([a-f\d]{2})$/i.exec(hex);
    return result ? rgb(
        parseInt(result[1], 16) / 255,
        parseInt(result[2], 16) / 255,
        parseInt(result[3], 16) / 255
    ) : rgb(0, 0, 0);
}

export const queue = new Queue('pdf-editor', process.env.REDIS_URL || 'redis://localhost:6379');

queue.process('export-pdf', async (job) => {
    const { sessionId, type, formValues } = job.data;
    console.log(`Processing job ${job.id} for session ${sessionId}`);

    try {
        // 1. Get session metadata to find fileId
        const session = await prisma.editorSession.findUnique({ where: { id: sessionId } });

        if (!session) {
            throw new Error(`Session not found: ${sessionId}`);
        }

        const fileId = session.fileId;

        if (!fileId) {
            throw new Error(`File ID not found in session: ${sessionId}`);
        }

        // 2. Download Original PDF
        const getCommand = new GetObjectCommand({
            Bucket: bucketName,
            Key: `originals/${fileId}.pdf`,
        });
        const pdfResponse = await s3Client.send(getCommand);

        if (!pdfResponse.Body) {
            throw new Error(`Original PDF not found: ${fileId}`);
        }

        const pdfBuffer = await pdfResponse.Body.transformToByteArray();
        const pdfDoc = await PDFDocument.load(pdfBuffer);

        // 3. Download Annotations
        const annotationsRecords = await prisma.editorAnnotation.findMany({
            where: { sessionId },
            orderBy: { page: 'asc' }
        });

        const annotations = annotationsRecords.map(r => ({ page: r.page, annotations: r.annotations as any }));

        // 4. Apply Annotations
        const pages = pdfDoc.getPages();

        // Group annotations by page
        for (const pageAnn of annotations) {
            const pageIndex = pageAnn.page;
            if (pageIndex >= pages.length) continue;

            const page = pages[pageIndex];
            const { width, height } = page.getSize();

            for (const ann of pageAnn.annotations) {
                if (ann.type === 'text' && ann.text) {
                    page.drawText(ann.text, {
                        x: ann.x,
                        y: ann.y,
                        size: ann.fontSize || 12,
                        color: rgb(0, 0, 0),
                    });
                } else if (ann.type === 'rect') {
                    page.drawRectangle({
                        x: ann.x,
                        y: ann.y,
                        width: ann.w,
                        height: ann.h,
                        color: ann.color ? hexToRgb(ann.color) : rgb(1, 1, 0),
                        opacity: ann.opacity !== undefined ? ann.opacity : 0.5,
                    });
                } else if (ann.type === 'image' && ann.imageData) {
                    let imageBytes;
                    if (ann.imageData.startsWith('signatures/')) {
                        const getImgCommand = new GetObjectCommand({
                            Bucket: bucketName,
                            Key: ann.imageData,
                        });
                        const imgResponse = await s3Client.send(getImgCommand);
                        if (imgResponse.Body) {
                            imageBytes = await imgResponse.Body.transformToByteArray();
                        }
                    } else if (ann.imageData.startsWith('data:image/png;base64,')) {
                        imageBytes = Buffer.from(ann.imageData.split(',')[1], 'base64');
                    }

                    if (imageBytes) {
                        const embeddedImage = await pdfDoc.embedPng(imageBytes);
                        page.drawImage(embeddedImage, {
                            x: ann.x,
                            y: ann.y,
                            width: ann.w,
                            height: ann.h,
                        });
                    }
                }
            }
        }

        // 4.5 Apply Form Values
        if (formValues) {
            const form = pdfDoc.getForm();
            for (const [key, value] of Object.entries(formValues)) {
                try {
                    const field = form.getField(key);
                    if (field instanceof PDFTextField && typeof value === 'string') {
                        field.setText(value);
                    } else if (field instanceof PDFCheckBox && typeof value === 'boolean') {
                        if (value) field.check();
                        else field.uncheck();
                    }
                } catch (e) {
                    // console.warn(`Could not fill field ${key}`, e);
                }
            }
            try {
                form.flatten();
            } catch (e) {
                console.warn('Failed to flatten form', e);
            }
        }

        // 5. Save and Upload
        const pdfBytes = await pdfDoc.save();
        const exportKey = `exports/${sessionId}_${Date.now()}.pdf`;

        await s3Client.send(new PutObjectCommand({
            Bucket: bucketName,
            Key: exportKey,
            Body: pdfBytes,
            ContentType: 'application/pdf',
        }));

        // Get signed URL
        const getUrlCommand = new GetObjectCommand({
            Bucket: bucketName,
            Key: exportKey,
        });
        const signedUrl = await getSignedUrl(s3Client, getUrlCommand, { expiresIn: 3600 });

        return { status: 'completed', url: signedUrl, key: exportKey };

    } catch (err) {
        console.error(`Job failed: ${err.message}`);
        throw err;
    }
});
