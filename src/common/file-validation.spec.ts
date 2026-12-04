import { BadRequestException } from "@nestjs/common";
import {
  detectFontFormat,
  detectImageFormat,
  parseDataUrlImage,
  sanitizeIdentifier,
  validateFileScopedS3Key,
  validatePdfBytes,
  validateSignatureS3Key,
} from "./file-validation";
import {
  buildDirectExportPayload,
  buildExportJobPayload,
} from "../editor/export-payload.helper";

const TINY_PNG = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
]);
const TINY_JPG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46]);
const TINY_TTF = Buffer.from([
  0x00, 0x01, 0x00, 0x00, 0x00, 0x0f, 0x00, 0x80, 0x00, 0x03, 0x00, 0x70,
]);
const TINY_OTF = Buffer.from([
  0x4f, 0x54, 0x54, 0x4f, 0x00, 0x0c, 0x00, 0x80, 0x00, 0x03, 0x00, 0x40,
]);

describe("file-validation & export-payload security", () => {
  it("sanitizes identifiers and rejects traversal", () => {
    expect(sanitizeIdentifier("abc_123-xyz")).toBe("abc_123-xyz");
    expect(() => sanitizeIdentifier("../etc/passwd")).toThrow(
      BadRequestException,
    );
    expect(() => sanitizeIdentifier("a/b")).toThrow(BadRequestException);
    expect(() => sanitizeIdentifier("")).toThrow(BadRequestException);
  });

  it("validates PDF header bytes", () => {
    expect(() => validatePdfBytes(Buffer.from("%PDF-1.7\n..."))).not.toThrow();
    expect(() => validatePdfBytes(Buffer.from("<html>xss</html>"))).toThrow(
      BadRequestException,
    );
  });

  it("validates real PNG/JPEG magic bytes and blocks SVG/HTML spoofing", () => {
    expect(detectImageFormat(TINY_PNG)).toBe("png");
    expect(detectImageFormat(TINY_JPG)).toBe("jpg");
    expect(() =>
      detectImageFormat(Buffer.from("<svg onload=alert(1)></svg>")),
    ).toThrow(BadRequestException);
  });

  it("validates data URL images and rejects invalid formats", () => {
    const dataUrl = `data:image/png;base64,${TINY_PNG.toString("base64")}`;
    const parsed = parseDataUrlImage(dataUrl);
    expect(parsed.ext).toBe("png");
    expect(parsed.buffer.equals(TINY_PNG)).toBe(true);

    expect(() =>
      parseDataUrlImage(
        `data:image/svg+xml;base64,${Buffer.from("<svg/>").toString("base64")}`,
      ),
    ).toThrow(BadRequestException);
  });

  it("blocks cross-session IDOR and path traversal in signature S3 keys", () => {
    expect(
      validateSignatureS3Key(
        "signatures/sess-1/550e8400-e29b-41d4.png",
        "sess-1",
      ),
    ).toBe("png");
    expect(() =>
      validateSignatureS3Key(
        "signatures/sess-2/550e8400-e29b-41d4.png",
        "sess-1",
      ),
    ).toThrow(BadRequestException);
    expect(() =>
      validateSignatureS3Key("signatures/../originals/secret.pdf", "sess-1"),
    ).toThrow(BadRequestException);
  });

  it("builds isolated export payload assets from S3 and data URLs", async () => {
    const mockS3 = {
      send: jest.fn().mockResolvedValue({
        Body: {
          transformToByteArray: async () => new Uint8Array(TINY_PNG),
        },
      }),
    } as any;

    const payload = await buildExportJobPayload({
      sessionId: "sess-1",
      records: [
        {
          page: 0,
          annotations: [
            {
              kind: "text-edit",
              newText: "Updated",
              originalBbox: [10, 10, 80, 25],
            },
            {
              type: "signature",
              x: 20,
              y: 40,
              w: 100,
              h: 40,
              imageData: "signatures/sess-1/abc-123.png",
            },
            {
              type: "image",
              x: 150,
              y: 40,
              w: 60,
              h: 60,
              imageData: `data:image/jpeg;base64,${TINY_JPG.toString("base64")}`,
            },
          ],
        },
      ],
      s3: mockS3,
      bucket: "test-bucket",
    });

    expect(payload.edits).toHaveLength(1);
    expect(payload.overlays[0].annotations).toHaveLength(2);
    expect(payload.overlays[0].annotations[0].imageFile).toBe("asset_0.png");
    expect(payload.overlays[0].annotations[0].imageData).toBeUndefined();
    expect(payload.overlays[0].annotations[1].imageFile).toBe("asset_1.jpg");
    expect(Object.keys(payload.assets)).toEqual(["asset_0.png", "asset_1.jpg"]);
  });

  it("validates TTF/OTF fonts and blocks cross-file asset IDOR", () => {
    expect(detectFontFormat(TINY_TTF)).toBe("ttf");
    expect(detectFontFormat(TINY_OTF)).toBe("otf");
    expect(() =>
      detectFontFormat(Buffer.from("<html>not a font</html>")),
    ).toThrow(BadRequestException);

    expect(
      validateFileScopedS3Key("fonts/file-1/abc-123.ttf", "file-1", "fonts"),
    ).toBe("ttf");
    expect(() =>
      validateFileScopedS3Key("fonts/file-2/abc-123.ttf", "file-1", "fonts"),
    ).toThrow(BadRequestException);
    expect(() =>
      validateFileScopedS3Key("assets/file-1/../other.png", "file-1", "assets"),
    ).toThrow(BadRequestException);
  });

  it("builds direct export payloads with bottom-left annotations, custom fonts, and inline base64", async () => {
    const mockS3 = {
      send: jest.fn().mockImplementation(async (cmd: any) => {
        const key: string = cmd.input.Key;
        const body = key.endsWith(".ttf") ? TINY_TTF : TINY_PNG;
        return {
          Body: { transformToByteArray: async () => new Uint8Array(body) },
        };
      }),
    } as any;

    const inlinePng = `data:image/png;base64,${TINY_PNG.toString("base64")}`;
    const payload = await buildDirectExportPayload({
      fileId: "file-1",
      pdfBuffer: Buffer.from("%PDF-1.7\n"),
      modifications: [
        {
          page: 0,
          left: 50,
          top: 80,
          width: 120,
          height: 18,
          originalLeft: 48,
          originalTop: 78,
          originalWidth: 110,
          originalHeight: 16,
          originalId: "s-0-0",
          newText: "Updated Line",
          fontId: "xref_5",
          fontWeight: "bold",
          fontStyle: "italic",
          fontSize: 14,
          color: "#112233",
          letterSpacing: 1.5,
          rotation: 0,
        },
      ],
      annotations: [
        {
          page: 0,
          annotations: [
            {
              type: "signature",
              x: 100,
              y: 40,
              w: 80,
              h: 30,
              imageData: inlinePng,
            },
          ],
        },
      ],
      fontMappings: {
        xref_5: "fonts/file-1/custom_1.ttf",
        xref_6: "Liberation Sans",
      },
      password: "secret",
      s3: mockS3,
      bucket: "test-bucket",
    });

    expect(payload.edits).toHaveLength(1);
    expect(payload.edits[0].originalBbox).toEqual([48, 78, 158, 94]);
    expect(payload.edits[0].targetBbox).toEqual([50, 80, 170, 98]);
    expect(payload.edits[0].letterSpacing).toBe(1.5);
    expect(payload.overlays[0].annotations[0].coordSystem).toBe("bottom-left");
    expect(payload.overlays[0].annotations[0].imageData).toBe(inlinePng);
    expect(payload.customFontFiles).toEqual({ xref_5: "font_0.ttf" });
    expect(payload.fontMappings).toEqual({ xref_6: "Liberation Sans" });
    expect(payload.password).toBe("secret");
  });
});
