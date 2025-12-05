# PDF Editor Server - Render Deployment Guide

## Prerequisites

Before deploying, ensure you have:
1. A GitHub repository with this code
2. A Render account (https://render.com)
3. A Supabase project with:
   - PostgreSQL database
   - Storage bucket (`pdf-compressor-bucket`)
   - S3-compatible storage credentials
4. A Redis instance (can be created on Render)

## Deployment Steps

### 1. Create Redis Instance on Render

1. Go to Render Dashboard → New → Redis
2. Name: `pdf-editor-redis`
3. Plan: Free (or your preferred plan)
4. Click "Create Redis"
5. Copy the **Internal Redis URL** (starts with `redis://`)

### 2. Deploy Using render.yaml (Blueprint)

1. Go to Render Dashboard → New → Blueprint
2. Connect your GitHub repository: `vccoders/pdf-editor-server`
3. Render will automatically detect `render.yaml`
4. Click "Apply"

This will create **two services**:
- `pdf-editor-api` (Web Service)
- `pdf-editor-worker` (Background Worker)

### 3. Configure Environment Variables

For **both services** (API and Worker), set these environment variables:

#### Database (Supabase PostgreSQL)
```
DATABASE_URL=postgresql://postgres.PROJECT_ID:PASSWORD@aws-1-ap-south-1.pooler.supabase.com:6543/postgres?pgbouncer=true
DIRECT_URL=postgresql://postgres.PROJECT_ID:PASSWORD@aws-1-ap-south-1.pooler.supabase.com:5432/postgres
```

#### Redis
```
REDIS_URL=redis://red-xxxxx:6379
```
(Use the Internal Redis URL from Step 1)

#### Supabase Storage
```
SUPABASE_URL=https://PROJECT_ID.supabase.co
SUPABASE_KEY=your-supabase-service-role-key
SUPABASE_BUCKET=pdf-compressor-bucket
```

#### S3-Compatible Storage (Supabase Storage)
```
STORAGE_ACCESS_KEY=your-access-key-id
STORAGE_SECRET_KEY=your-secret-access-key
STORAGE_ENDPOINT=https://PROJECT_ID.storage.supabase.co/storage/v1/s3
STORAGE_REGION=ap-south-1
```

### 4. Get Supabase S3 Credentials

1. Go to Supabase Dashboard → Settings → API
2. Copy your **service_role** key for `SUPABASE_KEY`
3. For S3 credentials:
   - Go to Settings → Storage
   - Generate S3 access keys
   - Copy Access Key ID and Secret Access Key

### 5. Verify Deployment

Once deployed, you should see:
- **API Service**: Running on `https://pdf-editor-api.onrender.com`
- **Worker Service**: Running (no public URL)

Test the API:
```bash
curl https://pdf-editor-api.onrender.com/editor/health
```

## Environment Variables Reference

| Variable | Description | Example |
|----------|-------------|---------|
| `NODE_ENV` | Environment | `production` |
| `PORT` | API port | `8001` |
| `DATABASE_URL` | Postgres connection (pooled) | See above |
| `DIRECT_URL` | Postgres connection (direct) | See above |
| `REDIS_URL` | Redis connection | `redis://red-xxx:6379` |
| `SUPABASE_URL` | Supabase project URL | `https://xxx.supabase.co` |
| `SUPABASE_KEY` | Service role key | `eyJhbGc...` |
| `SUPABASE_BUCKET` | Storage bucket name | `pdf-compressor-bucket` |
| `STORAGE_ACCESS_KEY` | S3 access key | From Supabase |
| `STORAGE_SECRET_KEY` | S3 secret key | From Supabase |
| `STORAGE_ENDPOINT` | S3 endpoint | `https://xxx.storage.supabase.co/storage/v1/s3` |
| `STORAGE_REGION` | Storage region | `ap-south-1` |
| `TEMP_DIR` | Temporary directory | `/tmp` |

## Updating the Frontend

After deployment, update your frontend `.env`:

```env
NEXT_PUBLIC_EDITOR_API_URL=https://pdf-editor-api.onrender.com/editor
```

## Troubleshooting

### Build Fails
- Check that all dependencies are in `package.json`
- Ensure `prisma generate` runs in postinstall

### Worker Not Processing Jobs
- Verify Redis URL is correct in both services
- Check worker logs in Render dashboard
- Ensure both services use the **same** Redis instance

### Database Connection Issues
- Use `DATABASE_URL` for Prisma (pooled connection)
- Use `DIRECT_URL` for migrations
- Ensure IP allowlist includes Render IPs (or allow all)

### Storage Upload Fails
- Verify S3 credentials are correct
- Check bucket exists and is public
- Ensure CORS is configured on Supabase Storage

## Manual Deployment (Alternative)

If you prefer manual setup:

1. Create Web Service:
   - Name: `pdf-editor-api`
   - Build Command: `npm install && npm run build`
   - Start Command: `npm run start:prod`

2. Create Background Worker:
   - Name: `pdf-editor-worker`
   - Build Command: `npm install && npm run build`
   - Start Command: `npm run worker:prod`

3. Add environment variables to both services

## Cost Optimization

- **Free Tier**: Use Render Free plan + Supabase Free tier
- **Paid**: Upgrade to Starter ($7/month) for better performance
- **Redis**: Free tier includes 25MB (sufficient for job queue)

## Support

For issues, check:
- Render logs: Dashboard → Service → Logs
- GitHub Issues: https://github.com/vccoders/pdf-editor-server/issues
