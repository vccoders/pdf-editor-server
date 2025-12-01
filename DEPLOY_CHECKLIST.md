# Quick Deployment Checklist

## ✅ Pre-Deployment Checklist

- [ ] GitHub repository created and pushed
- [ ] Supabase project set up
- [ ] Storage bucket created (`pdf-compressor-bucket`)
- [ ] S3 credentials generated from Supabase
- [ ] Render account created

## 🚀 Deployment Steps

### 1. Create Redis on Render
```
Dashboard → New → Redis
Name: pdf-editor-redis
Plan: Free
Copy Internal Redis URL
```

### 2. Deploy via Blueprint
```
Dashboard → New → Blueprint
Repository: vccoders/pdf-editor-server
Apply
```

### 3. Set Environment Variables

**For BOTH services (API + Worker):**

```bash
# Database
DATABASE_URL=postgresql://postgres.PROJECT_ID:PASSWORD@aws-1-ap-south-1.pooler.supabase.com:6543/postgres?pgbouncer=true
DIRECT_URL=postgresql://postgres.PROJECT_ID:PASSWORD@aws-1-ap-south-1.pooler.supabase.com:5432/postgres

# Redis (from Step 1)
REDIS_URL=redis://red-xxxxx:6379

# Supabase
SUPABASE_URL=https://PROJECT_ID.supabase.co
SUPABASE_KEY=your-service-role-key
SUPABASE_BUCKET=pdf-compressor-bucket

# S3 Storage
STORAGE_ACCESS_KEY=your-access-key
STORAGE_SECRET_KEY=your-secret-key
STORAGE_ENDPOINT=https://PROJECT_ID.storage.supabase.co/storage/v1/s3
STORAGE_REGION=ap-south-1
```

### 4. Update Frontend

In `pdf-client/.env`:
```bash
NEXT_PUBLIC_EDITOR_API_URL=https://pdf-editor-api.onrender.com/editor
```

## 📋 Services Created

1. **pdf-editor-api** (Web Service)
   - Port: 8001
   - URL: `https://pdf-editor-api.onrender.com`
   - Handles: API requests, uploads, sessions

2. **pdf-editor-worker** (Background Worker)
   - No public URL
   - Handles: PDF processing, exports, form filling

## 🔍 Verification

```bash
# Test API
curl https://pdf-editor-api.onrender.com/editor/health

# Check logs
Render Dashboard → Service → Logs
```

## ⚠️ Important Notes

- Both services MUST use the **same Redis URL**
- Use **Internal Redis URL** (not External)
- Ensure Supabase allows connections from Render IPs
- Free tier services sleep after 15 min inactivity

## 🆘 Troubleshooting

| Issue | Solution |
|-------|----------|
| Build fails | Check `npm run build` locally |
| Worker not processing | Verify Redis URL matches in both services |
| Database errors | Check DATABASE_URL and DIRECT_URL |
| Upload fails | Verify S3 credentials and bucket name |

## 📚 Full Documentation

See `DEPLOYMENT.md` for detailed instructions.
