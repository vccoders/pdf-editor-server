# pdf-editor-server

NestJS API and PyMuPDF surgical PDF editing backend supporting real content-stream text replacement via redaction, font matching/subsetting, image/signature overlays, vector highlights, and form flattening.

## Architecture

- **API**: NestJS (`src/`) with Prisma (PostgreSQL) and S3-compatible object storage (Supabase Storage).
- **PDF Engine**: Python 3 subprocess (`python/extract_spans.py`, `python/apply_edits.py`, `python/font_resolver.py`) running PyMuPDF with a single-worker concurrency mutex and bounded temporary assets directory for 512 MB containers.
- **Storage Lifecycle**: Automated in-process retention cleanup for `originals/`, `signatures/`, and `exports/` (`STORAGE_RETENTION_HOURS`), plus manual trigger via `POST /editor/cleanup`.

## Requirements

- Node.js 20+
- Python 3.10+
- PostgreSQL (e.g. Supabase Postgres)
- S3-compatible bucket (e.g. Supabase Storage)

## Local Setup

```bash
npm install
python3 -m venv .venv
.venv/bin/pip install -r python/requirements.txt
cp .env.example .env
# Fill DATABASE_URL, DIRECT_URL, SUPABASE_*, and STORAGE_* in .env
npx prisma db push
npm run start:dev
```

## API Endpoints

- `GET /editor/health` - Verify service and PyMuPDF runtime health (`503` if `pymupdf` cannot import)
- `POST /editor/upload` - Upload original PDF (`multipart/form-data` field `file`)
- `GET /editor/structure/:fileId` - Extract document structure (`metadata`, `fonts`, 1-based `pages` with `textElements`, `paragraphElements`, and `imageElements` using relative `src` asset IDs)
- `GET /editor/:fileId/spans` - Extract low-level spans, paragraphs, and image metadata
- `GET /editor/original/:fileId` - Get signed URL for original PDF
- `POST /editor/upload-font` - Upload custom `.ttf` / `.otf` font (`file`, `fileId`) -> `{ key }`
- `POST /editor/upload-image` - Upload image asset (`file`, `fileId`) -> `{ key, url }`
- `GET /editor/asset/:fileId/*` - Serve extracted PDF images or uploaded file-scoped assets
- `POST /editor/export` - Direct surgical PDF export returning `application/pdf` binary (`{ fileId, annotations, modifications, formValues, fontMappings, password }`)
- `POST /editor/sessions` - Create editing session
- `POST /editor/:sessionId/annotations` - Save page edits/annotations
- `GET /editor/:sessionId/annotations` - Fetch saved session annotations
- `POST /editor/:sessionId/signature` - Upload signature/image asset (`file`)
- `POST /editor/:sessionId/export` - Session export returning signed URL & audit metadata
- `GET /editor/jobs/:jobId/status` - Check export status/download URL
- `POST /editor/cleanup` - Purge expired storage objects (`x-cleanup-secret` header)

## Deployment (Render Docker + Supabase)

Configured via `Dockerfile` and `render.yaml` for a single free Docker web service (`IN_PROCESS_EXPORT=true`). Set the secret environment variables (`DATABASE_URL`, `DIRECT_URL`, `SUPABASE_URL`, `SUPABASE_KEY`, `STORAGE_ACCESS_KEY`, `STORAGE_SECRET_KEY`, `STORAGE_ENDPOINT`) in Render after syncing the Blueprint.

## License

GNU Affero General Public License v3.0 or later (`AGPL-3.0-or-later`). See [LICENSE](./LICENSE).
