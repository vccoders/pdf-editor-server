import { S3Client } from '@aws-sdk/client-s3';
import { createPresignedPost } from '@aws-sdk/s3-presigned-post';
import { GetObjectCommand, PutObjectCommand } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import * as dotenv from 'dotenv';

dotenv.config();

const region = process.env.STORAGE_REGION || 'ap-south-1';
const endpoint = process.env.STORAGE_ENDPOINT;
const accessKeyId = process.env.STORAGE_ACCESS_KEY;
const secretAccessKey = process.env.STORAGE_SECRET_KEY;

if (!endpoint || !accessKeyId || !secretAccessKey) {
    throw new Error('Missing S3 Storage credentials');
}

export const s3Client = new S3Client({
    region,
    endpoint,
    credentials: {
        accessKeyId,
        secretAccessKey,
    },
    forcePathStyle: true, // Required for Supabase Storage S3 compatibility
});

export const bucketName = process.env.SUPABASE_BUCKET || 'pdf-compressor-bucket';
