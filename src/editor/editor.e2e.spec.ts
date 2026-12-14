// Set safe dummy S3/cleanup env before importing modules that initialize s3Client
process.env.STORAGE_ENDPOINT =
  process.env.STORAGE_ENDPOINT || "https://example.invalid/s3";
process.env.STORAGE_ACCESS_KEY = process.env.STORAGE_ACCESS_KEY || "test-key";
process.env.STORAGE_SECRET_KEY =
  process.env.STORAGE_SECRET_KEY || "test-secret";
process.env.CLEANUP_SECRET = "e2e-cleanup-secret-123";
process.env.ENABLE_AUTO_CLEANUP = "false";
process.env.IN_PROCESS_EXPORT = "true";
process.env.REQUIRE_API_KEY = "false";

import { INestApplication, ValidationPipe } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import * as request from "supertest";
import helmet from "helmet";
import { execFileSync } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import {
  DeleteObjectsCommand,
  GetObjectCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
} from "@aws-sdk/client-s3";
import { AppModule } from "../app.module";
import { EngineService } from "../engine/engine.service";
import { PrismaService } from "../prisma/prisma.service";
import { QueueService } from "../queue/queue.service";
import { s3Client } from "../storage/s3-client";

describe("Editor HTTP E2E Pipeline", () => {
  let app: INestApplication;
  const s3Store = new Map<string, { body: Buffer; lastModified: Date }>();
  const sessions = new Map<string, any>();
  const annotations: any[] = [];
  const exportsMap = new Map<string, any>();

  const rootDir = path.resolve(__dirname, "..", "..");
  const venvPy = path.join(rootDir, ".venv", "bin", "python3");
  const pyBin = fs.existsSync(venvPy) ? venvPy : "python3";

  let samplePdf: Buffer;
  let samplePng: Buffer;

  beforeAll(async () => {
    const tmpPdf = path.join(os.tmpdir(), `e2e_pdf_${Date.now()}.pdf`);
    const tmpPng = path.join(os.tmpdir(), `e2e_sig_${Date.now()}.png`);

    const script = `
import pymupdf, sys
pm = pymupdf.Pixmap(pymupdf.csRGB, pymupdf.IRect(0, 0, 60, 24), 0)
pm.set_rect(pm.irect, (15, 90, 180))
pm.save(sys.argv[2])

doc = pymupdf.open()
page = doc.new_page(width=420, height=260)
page.draw_rect(pymupdf.Rect(25, 25, 360, 90), color=(0.1, 0.2, 0.4), fill=(0.88, 0.94, 0.99), width=1.2)
tw = pymupdf.TextWriter(page.rect)
tw.append(pymupdf.Point(40, 62), "Draft Contract", font=pymupdf.Font("hebo"), fontsize=15)
tw.write_text(page, color=(192/255, 32/255, 32/255))
doc.save(sys.argv[1], garbage=4, deflate=True)
`;
    execFileSync(pyBin, ["-c", script, tmpPdf, tmpPng]);
    samplePdf = fs.readFileSync(tmpPdf);
    samplePng = fs.readFileSync(tmpPng);
    fs.unlinkSync(tmpPdf);
    fs.unlinkSync(tmpPng);

    jest.spyOn(s3Client, "send").mockImplementation(async (cmd: any) => {
      if (cmd instanceof PutObjectCommand) {
        const key = cmd.input.Key!;
        s3Store.set(key, {
          body: Buffer.from(cmd.input.Body as Uint8Array),
          lastModified: new Date(),
        });
        return {};
      }
      if (cmd instanceof HeadObjectCommand) {
        const key = cmd.input.Key!;
        if (!s3Store.has(key)) {
          const err: any = new Error("NotFound");
          err.$metadata = { httpStatusCode: 404 };
          throw err;
        }
        return {};
      }
      if (cmd instanceof GetObjectCommand) {
        const item = s3Store.get(cmd.input.Key!);
        if (!item) {
          const err: any = new Error("NoSuchKey");
          err.$metadata = { httpStatusCode: 404 };
          throw err;
        }
        return {
          Body: {
            transformToByteArray: async () => new Uint8Array(item.body),
          },
        };
      }
      if (cmd instanceof ListObjectsV2Command) {
        const prefix = cmd.input.Prefix || "";
        const contents = Array.from(s3Store.entries())
          .filter(([k]) => k.startsWith(prefix))
          .map(([Key, v]) => ({ Key, LastModified: v.lastModified }));
        return { IsTruncated: false, Contents: contents };
      }
      if (cmd instanceof DeleteObjectsCommand) {
        for (const obj of cmd.input.Delete?.Objects || []) {
          if (obj.Key) s3Store.delete(obj.Key);
        }
        return {};
      }
      return {};
    });

    const mockPrisma = {
      $connect: jest.fn(),
      $disconnect: jest.fn(),
      editorSession: {
        create: jest.fn(async ({ data }: any) => {
          const id = `sess-${sessions.size + 1}`;
          const row = { id, ...data, status: "editing", createdAt: new Date() };
          sessions.set(id, row);
          return row;
        }),
        findUnique: jest.fn(
          async ({ where }: any) => sessions.get(where.id) || null,
        ),
        deleteMany: jest.fn(async () => ({ count: 0 })),
      },
      editorAnnotation: {
        findFirst: jest.fn(
          async ({ where }: any) =>
            annotations.find(
              (a) => a.sessionId === where.sessionId && a.page === where.page,
            ) || null,
        ),
        create: jest.fn(async ({ data }: any) => {
          const row = { id: annotations.length + 1, ...data };
          annotations.push(row);
          return row;
        }),
        update: jest.fn(async ({ where, data }: any) => {
          const row = annotations.find((a) => a.id === where.id);
          if (row) row.annotations = data.annotations;
          return row;
        }),
        findMany: jest.fn(async ({ where }: any) =>
          annotations.filter((a) => a.sessionId === where.sessionId),
        ),
      },
      editorExport: {
        create: jest.fn(async ({ data }: any) => {
          const id = `exp-${exportsMap.size + 1}`;
          const row = { id, ...data, createdAt: new Date() };
          exportsMap.set(id, row);
          return row;
        }),
        findUnique: jest.fn(
          async ({ where }: any) => exportsMap.get(where.id) || null,
        ),
        deleteMany: jest.fn(async () => ({ count: 0 })),
      },
      apiKey: {
        findUnique: jest.fn(async () => null),
      },
    };

    const mockQueue = {
      addJob: jest.fn(),
      getJob: jest.fn(),
    };

    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    })
      .overrideProvider(PrismaService)
      .useValue(mockPrisma)
      .overrideProvider(QueueService)
      .useValue(mockQueue)
      .compile();

    app = moduleRef.createNestApplication();
    app.use(helmet({ crossOriginResourcePolicy: { policy: "cross-origin" } }));
    app.useGlobalPipes(
      new ValidationPipe({ whitelist: true, transform: true }),
    );
    await app.init();
  });

  afterAll(async () => {
    jest.restoreAllMocks();
    if (app) await app.close();
  });

  it("handles full upload -> spans -> session -> signature -> annotations -> surgical export -> cleanup", async () => {
    const server = app.getHttpServer();

    // 1. Health check verifies real pymupdf import
    const healthRes = await request(server).get("/editor/health").expect(200);
    expect(healthRes.body.ok).toBe(true);
    expect(healthRes.body.engine).toBe("pymupdf");
    expect(healthRes.body.version).toBeTruthy();

    // 2. Reject spoofed non-PDF upload
    await request(server)
      .post("/editor/upload")
      .attach("file", Buffer.from("<html>not pdf</html>"), "evil.pdf")
      .expect(400);

    // 3. Upload valid PDF
    const upRes = await request(server)
      .post("/editor/upload")
      .attach("file", samplePdf, "contract.pdf")
      .expect(201);
    const { fileId } = upRes.body;
    expect(fileId).toBeTruthy();

    // 4. Extract spans (and verify 404 on missing fileId)
    await request(server).get("/editor/nonexistent-file-id/spans").expect(404);
    const spansRes = await request(server)
      .get(`/editor/${fileId}/spans`)
      .expect(200);
    const span = spansRes.body.pages[0].spans.find((s: any) =>
      s.text.includes("Draft Contract"),
    );
    expect(span).toBeDefined();
    expect(span.colorHex).toBe("#c02020");

    // 5. Create session
    const sessRes = await request(server)
      .post("/editor/sessions")
      .send({ fileId })
      .expect(201);
    const { sessionId } = sessRes.body;
    expect(sessionId).toBeTruthy();

    // 6. Reject spoofed SVG signature, then upload valid PNG
    await request(server)
      .post(`/editor/${sessionId}/signature`)
      .attach("file", Buffer.from("<svg onload=alert(1)></svg>"), "sig.png")
      .expect(400);

    const sigRes = await request(server)
      .post(`/editor/${sessionId}/signature`)
      .attach("file", samplePng, "sig.png")
      .expect(201);
    expect(sigRes.body.key).toMatch(/^signatures\/sess-/);

    // 7. Save text-edit + signature annotation
    await request(server)
      .post(`/editor/${sessionId}/annotations`)
      .send({
        page: 0,
        annotations: [
          {
            kind: "text-edit",
            originalBbox: span.bbox,
            originalOrigin: span.origin,
            newText: "Final Agreement",
            fontName: span.font,
            fontSize: span.size,
            color: span.colorHex,
            flags: span.flags,
            dir: span.dir,
            mode: "span",
          },
          {
            type: "signature",
            x: 40,
            y: 130,
            w: 100,
            h: 40,
            imageData: sigRes.body.key,
          },
        ],
      })
      .expect(201);

    // 8. Export surgically edited PDF
    const expRes = await request(server)
      .post(`/editor/${sessionId}/export`)
      .send({ sync: true })
      .expect(201);
    expect(expRes.body.status).toBe("completed");
    expect(expRes.body.key).toMatch(/^exports\//);
    expect(expRes.body.audit[0].fontSource).not.toMatch(/times/i);

    // 9. Verify exported PDF stored in S3 has edited text, zero old text, and signature image
    const exportedBuf = s3Store.get(expRes.body.key)?.body;
    expect(exportedBuf).toBeDefined();

    const verifyOut = execFileSync(
      pyBin,
      [
        "-c",
        `
import pymupdf, sys
doc = pymupdf.open(stream=sys.stdin.buffer.read(), filetype="pdf")
p = doc[0]
txt = p.get_text().replace("\\u00a0", " ")
pm = p.get_pixmap()
px = pm.pixel(30, 35)[:3]
print(f"{'Draft' in txt}|{'Final Agreement' in txt}|{len(p.get_image_info())}|{px[0]}|{px[2]}")
`,
      ],
      { input: exportedBuf },
    )
      .toString()
      .trim()
      .split("|");

    expect(verifyOut[0]).toBe("False"); // old text gone
    expect(verifyOut[1]).toBe("True"); // new text present
    expect(Number(verifyOut[2])).toBe(1); // signature embedded
    expect(Number(verifyOut[4])).toBeGreaterThan(Number(verifyOut[3]) + 10); // light-blue background intact

    // 10. Cleanup endpoint auth check
    await request(server).post("/editor/cleanup").expect(401);
    await request(server)
      .post("/editor/cleanup")
      .set("x-cleanup-secret", "e2e-cleanup-secret-123")
      .expect(201);
  });

  it("supports pdf-client contract: /structure/:fileId, /asset/:fileId/*, /upload-font, /upload-image, binary /export, and 503 health failure", async () => {
    const server = app.getHttpServer();

    // Build a PDF containing both text and an embedded PNG image
    const tmpRichPdf = path.join(os.tmpdir(), `e2e_rich_${Date.now()}.pdf`);
    const tmpPngPath = path.join(os.tmpdir(), `e2e_rich_img_${Date.now()}.png`);
    fs.writeFileSync(tmpPngPath, samplePng);
    execFileSync(pyBin, [
      "-c",
      `
import pymupdf, sys
doc = pymupdf.open()
page = doc.new_page(width=420, height=300)
tw = pymupdf.TextWriter(page.rect)
tw.append(pymupdf.Point(40, 60), "Client Contract", font=pymupdf.Font("helv"), fontsize=14)
tw.write_text(page, color=(0.1, 0.2, 0.3))
page.insert_image(pymupdf.Rect(50, 90, 110, 114), filename=sys.argv[2])
doc.save(sys.argv[1], garbage=4, deflate=True)
`,
      tmpRichPdf,
      tmpPngPath,
    ]);
    const richPdf = fs.readFileSync(tmpRichPdf);
    fs.unlinkSync(tmpRichPdf);
    fs.unlinkSync(tmpPngPath);

    const upRes = await request(server)
      .post("/editor/upload")
      .attach("file", richPdf, "rich.pdf")
      .expect(201);
    const { fileId } = upRes.body;

    // 1. Structure endpoint matches frontend shape and relative image src
    const structRes = await request(server)
      .get(`/editor/structure/${fileId}`)
      .expect(200);
    expect(structRes.body.metadata).toEqual({ number_of_pages: 1 });
    expect(Array.isArray(structRes.body.fonts)).toBe(true);
    expect(structRes.body.fonts[0].url).toBe(
      `/editor/font/${fileId}/${structRes.body.fonts[0].id}`,
    );
    expect(structRes.body.pages[0].pageNumber).toBe(1);
    const textEl = structRes.body.pages[0].textElements[0];
    expect(textEl.text).toContain("Client Contract");
    expect(textEl.fontId).toBeTruthy();

    const fontRes = await request(server)
      .get(structRes.body.fonts[0].url)
      .expect(200);
    expect(["font/ttf", "font/otf"]).toContain(fontRes.headers["content-type"]);
    expect(Buffer.from(fontRes.body).length).toBeGreaterThan(200);
    await request(server)
      .get(`/editor/font/${fileId}/invalid!font`)
      .expect(400);

    const imgEl = structRes.body.pages[0].imageElements[0];
    expect(imgEl.src).toMatch(/^(xref_\d+|page1_img0)\.(png|jpg)$/);
    expect(imgEl.src).not.toContain("/editor/asset/");

    // 2. Serve extracted PDF image with cross-origin CORP header
    const assetRes = await request(server)
      .get(`/editor/asset/${fileId}/${imgEl.src}`)
      .expect(200);
    expect(assetRes.headers["cross-origin-resource-policy"]).toBe(
      "cross-origin",
    );
    expect(assetRes.headers["content-type"]).toBe("image/png");
    expect(Buffer.from(assetRes.body).subarray(0, 4).toString("hex")).toBe(
      "89504e47",
    );

    // 3. Upload image asset & serve it via /editor/asset/:fileId/*
    const upImgRes = await request(server)
      .post("/editor/upload-image")
      .field("fileId", fileId)
      .attach("file", samplePng, "stamp.png")
      .expect(201);
    expect(upImgRes.body.key).toMatch(new RegExp(`^assets/${fileId}/`));
    expect(upImgRes.body.url).toBeTruthy();

    const uploadedAssetRes = await request(server)
      .get(`/editor/asset/${fileId}/${upImgRes.body.key}`)
      .expect(200);
    expect(uploadedAssetRes.headers["content-type"]).toBe("image/png");

    // 4. Upload font validation & TTF storage
    await request(server)
      .post("/editor/upload-font")
      .field("fileId", fileId)
      .attach("file", Buffer.from("not-a-ttf"), "bad.ttf")
      .expect(400);

    const fontPath = [
      "/System/Library/Fonts/Supplemental/Arial.ttf",
      "/usr/share/fonts/truetype/liberation/LiberationSans-Regular.ttf",
    ].find((p) => fs.existsSync(p));
    let fontKey: string | undefined;
    if (fontPath) {
      const upFontRes = await request(server)
        .post("/editor/upload-font")
        .field("fileId", fileId)
        .attach("file", fs.readFileSync(fontPath), "custom.ttf")
        .expect(201);
      expect(upFontRes.body.key).toMatch(new RegExp(`^fonts/${fileId}/`));
      fontKey = upFontRes.body.key;
    }

    // 5. Direct binary PDF export with top-left modifications + bottom-left inline base64 annotation
    const inlineSig = `data:image/png;base64,${samplePng.toString("base64")}`;
    const exportRes = await request(server)
      .post("/editor/export")
      .send({
        fileId,
        modifications: [
          {
            page: 0,
            top: textEl.top,
            left: textEl.left,
            width: textEl.width + 40,
            height: textEl.height,
            originalTop: textEl.top,
            originalLeft: textEl.left,
            originalWidth: textEl.width,
            originalHeight: textEl.height,
            originalId: textEl.id,
            newText: "Updated Directly",
            mode: "line",
            fontId: textEl.fontId,
            fontSize: textEl.fontSize,
            color: textEl.color,
            letterSpacing: 0.5,
            rotation: 0,
          },
        ],
        annotations: [
          {
            page: 0,
            annotations: [
              {
                id: "sig-1",
                type: "signature",
                page: 0,
                x: 180,
                y: 30,
                w: 80,
                h: 32,
                imageData: inlineSig,
              },
            ],
          },
        ],
        fontMappings: fontKey ? { [textEl.fontId]: fontKey } : undefined,
      })
      .buffer(true)
      .parse((res, cb) => {
        const chunks: Buffer[] = [];
        res.on("data", (d) => chunks.push(Buffer.from(d)));
        res.on("end", () => cb(null, Buffer.concat(chunks)));
      })
      .expect(201);

    expect(exportRes.headers["content-type"]).toContain("application/pdf");
    expect(exportRes.headers["content-disposition"]).toContain("attachment");

    const outCheck = execFileSync(
      pyBin,
      [
        "-c",
        `
import pymupdf, sys
doc = pymupdf.open(stream=sys.stdin.buffer.read(), filetype="pdf")
p = doc[0]
txt = p.get_text().replace("\\u00a0", " ")
print(f"{'Client Contract' in txt}|{'Updated Directly' in txt}|{len(p.get_image_info())}")
`,
      ],
      { input: exportRes.body },
    )
      .toString()
      .trim()
      .split("|");

    expect(outCheck[0]).toBe("False");
    expect(outCheck[1]).toBe("True");
    expect(Number(outCheck[2])).toBe(2);

    // 6. Health check fails with 503 when pymupdf is unavailable
    const engine = app.get(EngineService);
    const spy = jest.spyOn(engine, "checkHealth").mockResolvedValueOnce({
      ok: false,
      engine: "pymupdf",
      error: "No module named 'pymupdf'",
    });
    await request(server).get("/editor/health").expect(503);
    spy.mockRestore();
  });
});
