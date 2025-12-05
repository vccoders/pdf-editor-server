# PDF Editor — Tech Stack, Install Guide, File Structure & DB Schema

> Detailed single-file reference for adding `pdf-editor-server` to your existing repo and connecting it with your deployed client at `https://pdf.tools.visionarycoders.com`.

---

## Summary (one-liner)

Keep the **Next.js client monolithic** (already deployed). Add a **separate editor microservice** (`pdf-editor-server`) in the same repo (monorepo) which handles sessions, annotations, and heavy jobs (flatten, OCR) via a Redis queue (BullMQ). Use Supabase Storage (S3-compatible) for files and Postgres for metadata.

---

## Goals this doc covers

* Exact tech stack (client + server + worker + infra)
* Every package & service to install
* Environment variables
* File structure (client + pdf-compressor-server + pdf-editor-server)
* API endpoints and request/response shapes
* Database schema (Postgres) for sessions, annotations, exports
* Storage layout in Supabase bucket
* Example commands to run locally, build, and Dockerize
* Security, scaling, and hints (coordinate transforms, fonts)

---

# 1 — Tech stack (recommended)

### Client (already: Next.js)

* Next.js (React) — your existing app at `pdf-client`
* pdf.js (pdfjs-dist) — render PDFs in browser
* Tailwind CSS — UI (if used) — keep existing
* Optional: react-use-gesture / interactjs for drag/resize tools

Packages client needs (install only if not present):

```
npm i pdfjs-dist @types/pdfjs-dist
npm i interactjs
```

---

### Editor Server (pdf-editor-server) — core microservice

* Node.js 18+ (or 20)
* NestJS (recommended) or Express (lighter). Example uses NestJS.
* pdf-lib — manipulate & flatten PDFs
* bullmq + ioredis — job queue and worker
* @supabase/supabase-js — Supabase storage access
* multer (for any direct upload endpoints)

Packages server needs (example package.json already provided):

```
@nestjs/core @nestjs/common @nestjs/platform-express reflect-metadata rxjs
pdf-lib bullmq ioredis @supabase/supabase-js node-fetch multer
```

---

### Worker (same codebase as pdf-editor-server)

* BullMQ worker process (can run as separate process/replica)
* Uses pdf-lib to flatten and embed images/fonts
* Uploads output to Supabase storage

---

### Database & Storage & Cache

* Postgres (use existing DB used by your compressor or separate schema)
* Supabase Storage (S3-compatible) — keep bucket `pdf-files` (or `pdf-editor`) for originals, annotations, exports
* Redis — used for BullMQ queue and pub/sub (you already have Redis)

---

### Optional (later, for advanced use)

* PDFTron / PSPDFKit — commercial, high-fidelity PDF manipulation (if fidelity issues)
* Tesseract / Google Vision — for OCR
* Prometheus + Grafana / Sentry — monitoring & error tracking

---

# 2 — ENV variables (all services)

Create `.env` in `pdf-editor-server` and set these values (example provided in starter):

```
# service
PORT=8001
TEMP_DIR=./tmp

# supabase
SUPABASE_URL=https://your-supabase-url
SUPABASE_KEY=your-supabase-service-key
SUPABASE_BUCKET=pdf-files

# redis
REDIS_URL=redis://:password@host:6379/0

# postgres (optional if using DB)
DATABASE_URL=postgresql://user:pass@host:5432/dbname
```

> Keep `SUPABASE_KEY` as service role key (server-side only). Do NOT expose to client.

---

# 3 — File system & repo layout (monorepo)

```
D:/VC/Tools/Pdf
├─ pdf-client/               # existing Next.js app (deployed)
│  └─ src/pages/editor/[fileId].tsx  # new editor route
│
├─ pdf-compressor-server/               # existing compressor backend
│
└─ pdf-editor-server/      # NEW microservice (this doc's code)
   ├─ src/
   │  ├─ main.ts
   │  ├─ app.module.ts
   │  ├─ editor/
   │  │  ├─ editor.controller.ts
   │  │  ├─ editor.service.ts
   │  │  └─ dto/
   │  ├─ queue/
   │  │  └─ queue.service.ts
   │  ├─ worker/
   │  │  ├─ flatten.worker.ts
   │  │  └─ start-worker.ts
   │  ├─ storage/
   │  │  └─ supabase.ts
   │  └─ utils/
   │     └─ coords.ts   # px <-> pdf points helpers
   ├─ package.json
   ├─ tsconfig.json
   ├─ Dockerfile
   └─ .env.example
```

Notes:

* Keep `pdf-editor-server` separate from `pdf-compressor-server` so you can deploy/scale independently.
* `utils/coords.ts` is important to convert client pixel coordinates to PDF points.

---

# 4 — Storage layout (Supabase bucket)

Bucket name: `pdf-files` (or `pdf-editor`) — key structure:

```
originals/<fileId>.pdf          # immutable original uploads
annotations/<sessionId>.json    # annotations saved per session
exports/<exportId>.pdf          # flattened exports
signatures/<userId>/sig.png     # signature images
versions/<fileId>/<ts>.pdf      # optional versions
```

---

# 5 — API surface (pdf-editor-server)

Base path: `/editor`

### Create session

`POST /editor/sessions`
**body**: `{ fileId: string, userId?: string }`
**resp**: `{ sessionId, fileId }`

### Get signed original URL

`GET /editor/original/:fileId`
**resp**: `{ url: string }` (signed URL 1h)

### Save annotations (per page)

`POST /editor/:sessionId/annotations`
**body**: `{ page: number, annotations: Annotation[] }`
**resp**: `{ ok: true }`

### Load annotations

`GET /editor/:sessionId/annotations`
**resp**: `{ annotations: Annotation[] }

### Enqueue export (flatten)

`POST /editor/:sessionId/export`
**body**: `{ type?: 'flatten'|'annotations-only' }`
**resp**: `{ jobId }`

### Job status

`GET /editor/jobs/:jobId/status`
**resp**: `{ id, state, progress, returnvalue }`

### Upload signature image

`POST /editor/:sessionId/signature` (multipart)
**resp**: `{ key }`

---

# 6 — Annotation JSON schema (recommended)

```ts
type Annotation = {
  id: string;            // uuid
  type: 'text'|'highlight'|'rect'|'image'|'draw'|'signature';
  page: number;          // 0-indexed page number
  x: number;             // client px (top-left) OR pdf points (if pre-converted)
  y: number;             // client px (top-left)
  w?: number;
  h?: number;
  text?: string;
  fontSize?: number;     // px or points depending on coord system
  color?: string;        // hex or rgba
  opacity?: number;
  imageData?: string;    // dataURL (base64) or storage key
  createdAt: string;
}
```

Store annotations per session as an array grouped by page:

```json
[
  { "page": 0, "annotations": [ {...}, {...} ] },
  { "page": 1, "annotations": [ ... ] }
]
```

---

# 7 — Postgres schema (optional but recommended)

If you want durable metadata & multi-user features, add these tables.

```sql
-- users: reuse existing users table from compressor if available

CREATE TABLE editor_sessions (
  id TEXT PRIMARY KEY,
  file_id TEXT NOT NULL,
  user_id TEXT,
  status TEXT DEFAULT 'editing',
  created_at TIMESTAMP WITH TIME ZONE DEFAULT now()
);

CREATE TABLE editor_annotations (
  id SERIAL PRIMARY KEY,
  session_id TEXT REFERENCES editor_sessions(id) ON DELETE CASCADE,
  page INTEGER NOT NULL,
  annotations JSONB NOT NULL,
  updated_at TIMESTAMP WITH TIME ZONE DEFAULT now()
);

CREATE TABLE editor_exports (
  id TEXT PRIMARY KEY,
  session_id TEXT REFERENCES editor_sessions(id) ON DELETE SET NULL,
  file_key TEXT NOT NULL,
  job_id TEXT,
  status TEXT,
  created_at TIMESTAMP WITH TIME ZONE DEFAULT now()
);
```

---

# 8 — Coordinate conversion (client ↔ server)

**Important:** Canvas/SVG in browser uses top-left origin (0,0). PDF (pdf-lib) uses bottom-left origin. Also client may render PDF at a `viewport.scale` with canvas pixel size different from PDF point size. Convert carefully.

Helper function (client-side) to convert px → pdf points before sending to server:

```ts
// coords.ts (client)
// client: canvasWidth, canvasHeight are px at current viewport
// pdfPageWidth, pdfPageHeight are PDF points from pdf-lib or PDF page size

export function pxToPdf({ x, y, w = 0, h = 0 }, canvasWidth, canvasHeight, pdfPageWidth, pdfPageHeight) {
  const pxToPdfX = (x / canvasWidth) * pdfPageWidth;
  const pxToPdfW = (w / canvasWidth) * pdfPageWidth;
  // Y: flip
  const topPx = y; // y from top
  const pdfY = pdfPageHeight - (topPx / canvasHeight) * pdfPageHeight - (h / canvasHeight) * pdfPageHeight;
  const pdfH = (h / canvasHeight) * pdfPageHeight;
  return { x: pxToPdfX, y: pdfY, w: pxToPdfW, h: pdfH };
}
```

**Recommendation:** Convert on client and send PDF-point coords to server. This keeps worker simple.

---

# 9 — Worker flattening details (pdf-lib tips)

* Use `pdfDoc.getPages()` to iterate pages and `page.drawText`, `page.drawImage`, `page.drawRectangle` to add annotations.
* For text fidelity embed TTF: `const font = await pdfDoc.embedFont(fs.readFileSync('./fonts/Inter-Regular.ttf'))` and use `font` when drawing.
* For highlights use semi-transparent rectangle: `opacity: 0.3`.
* For images, send base64 or upload signature to storage and worker downloads and embeds.
* Save output with `pdfDoc.save()` then upload to Supabase.

---

# 10 — Security & Validation

* Validate that the `fileId` exists before allowing session/annotate/export.
* Don't expose `SUPABASE_KEY` to client; only server uses it.
* Set file-size and page limits.
* Scan uploads for malware if you allow arbitrary file uploads.

---

# 11 — Deployment (quick)

**Local dev**

1. `cd pdf-editor-server`
2. copy `.env.example` → `.env` and fill values
3. `npm ci`
4. `npm run start:dev`  (server)
5. `npm run worker` (worker)

**Docker / Render**

* Dockerfile included in starter. Build and push image. On Render/Heroku/Cloud Run create a web service and a background worker service (one for web, one for worker).

**Kubernetes**

* Create two deployments: `pdf-editor` (1 replica), `pdf-editor-worker` (1..N replicas). Use Jobs for one-off exports if required.

---

# 12 — Monitoring & Ops

* Put job failure alerts for BullMQ (use Sentry + Redis events)
* Track `job duration` and `queue length` (Redis/BullMQ metrics)
* Keep temp dir size monitored and configure auto cleanup

---

# 13 — Master Task List

1. [x] Create `pdf-editor-server` folder in repo (use starter code I provided earlier).
2. [x] Implement `coords.ts` helper in client and convert coordinates before saving annotations.
3. [x] Wire basic validation middleware in `pdf-editor-server`.
4. [x] Add endpoints in client to call new service (create session, save annotations, export).
5. [x] Run worker and test with 1–3 page PDFs.
6. [x] Move in-memory session store → Postgres `editor_sessions` + `editor_annotations` as soon as stable.
7. [x] Upload sample PDF and open editor route (Testing)
8. [x] Add text annotation at top-left, export, check alignment (Testing)
9. [x] Add highlight and shape, export, check opacity & position (Testing)
10. [x] Add signature image and export (Testing)
11. [x] Test with scanned PDF (image-based page) (Testing)
12. [x] Test large PDFs (50+ pages) — measure memory and time (Testing)
