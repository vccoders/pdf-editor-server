import { buildDirectExportPayload } from "./export-payload.helper";

describe("export-payload.helper", () => {
  describe("buildDirectExportPayload", () => {
    describe("font and color preservation", () => {
      it("should use original font and color when modification omits styling fields", async () => {
        // Mock PDF buffer (minimal valid PDF)
        const pdfBuffer = Buffer.from(
          "%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj 2 0 obj<</Type/Pages/Count 1/Kids[3 0 R]>>endobj 3 0 obj<</Type/Page/MediaBox[0 0 612 792]/Parent 2 0 R>>endobj\nxref\n0 4\n0000000000 65535 f\n0000000009 00000 n\n0000000058 00000 n\n0000000115 00000 n\ntrailer<</Size 4/Root 1 0 R>>\nstartxref\n190\n%%EOF",
        );

        // Mock S3 client
        const mockS3 = {} as any;
        const mockBucket = "test-bucket";

        // Mock engine service with extractStructure
        const mockEngineService = {
          extractEmbeddedImage: jest.fn(),
          extractStructure: jest.fn().mockResolvedValue({
            metadata: { number_of_pages: 1 },
            fonts: [],
            pages: [
              {
                pageNumber: 1,
                width: 612,
                height: 792,
                textElements: [
                  {
                    id: "s-0-3",
                    text: "Original Text",
                    fontId: "xref_42",
                    fontFamily: "Arial-Bold",
                    fontSize: 16,
                    color: "#cc0000",
                    fontWeight: "bold",
                    fontStyle: "normal",
                    top: 100,
                    left: 50,
                    width: 150,
                    height: 20,
                  },
                ],
                paragraphElements: [],
                imageElements: [],
              },
            ],
          }),
        };

        // Build payload with modification that omits styling
        const result = await buildDirectExportPayload({
          fileId: "test-file-id",
          pdfBuffer,
          modifications: [
            {
              page: 0,
              originalId: "s-0-3",
              newText: "Edited Text",
              originalLeft: 50,
              originalTop: 100,
              originalWidth: 150,
              originalHeight: 20,
              left: 50,
              top: 100,
              width: 150,
              height: 20,
              // ❌ fontId MISSING
              // ❌ fontName MISSING
              // ❌ color MISSING
              // ❌ fontSize MISSING
            },
          ],
          s3: mockS3,
          bucket: mockBucket,
          engineService: mockEngineService as any,
        });

        // Verify extractStructure was called once
        expect(mockEngineService.extractStructure).toHaveBeenCalledTimes(1);
        expect(mockEngineService.extractStructure).toHaveBeenCalledWith(
          pdfBuffer,
        );

        // Verify the edit carries original properties
        expect(result.edits).toHaveLength(1);
        expect(result.edits[0]).toMatchObject({
          page: 0,
          newText: "Edited Text",
          fontId: "xref_42", // ✅ From original
          color: "#cc0000", // ✅ From original
          fontSize: 16, // ✅ From original
          fontWeight: "bold", // ✅ From original
          fontStyle: "normal", // ✅ From original
        });
      });

      it("should not override explicit styling values from modification", async () => {
        const pdfBuffer = Buffer.from(
          "%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj 2 0 obj<</Type/Pages/Count 1/Kids[3 0 R]>>endobj 3 0 obj<</Type/Page/MediaBox[0 0 612 792]/Parent 2 0 R>>endobj\nxref\n0 4\n0000000000 65535 f\n0000000009 00000 n\n0000000058 00000 n\n0000000115 00000 n\ntrailer<</Size 4/Root 1 0 R>>\nstartxref\n190\n%%EOF",
        );

        const mockS3 = {} as any;
        const mockBucket = "test-bucket";

        const mockEngineService = {
          extractEmbeddedImage: jest.fn(),
          extractStructure: jest.fn().mockResolvedValue({
            pages: [
              {
                pageNumber: 1,
                textElements: [
                  {
                    id: "s-0-5",
                    fontId: "xref_99",
                    color: "#ff0000",
                    fontSize: 20,
                  },
                ],
                paragraphElements: [],
                imageElements: [],
              },
            ],
          }),
        };

        const result = await buildDirectExportPayload({
          fileId: "test-file-id",
          pdfBuffer,
          modifications: [
            {
              page: 0,
              originalId: "s-0-5",
              newText: "New Text",
              originalLeft: 50,
              originalTop: 100,
              originalWidth: 150,
              originalHeight: 20,
              fontId: "xref_123", // ✅ Explicit
              color: "#0000ff", // ✅ Explicit
              fontSize: 14, // ✅ Explicit
            },
          ],
          s3: mockS3,
          bucket: mockBucket,
          engineService: mockEngineService as any,
        });

        // Verify explicit values were NOT overridden
        expect(result.edits[0]).toMatchObject({
          fontId: "xref_123", // Not xref_99
          color: "#0000ff", // Not #ff0000
          fontSize: 14, // Not 20
        });
      });

      it("should use hardcoded defaults when originalId is absent", async () => {
        const pdfBuffer = Buffer.from(
          "%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj 2 0 obj<</Type/Pages/Count 1/Kids[3 0 R]>>endobj 3 0 obj<</Type/Page/MediaBox[0 0 612 792]/Parent 2 0 R>>endobj\nxref\n0 4\n0000000000 65535 f\n0000000009 00000 n\n0000000058 00000 n\n0000000115 00000 n\ntrailer<</Size 4/Root 1 0 R>>\nstartxref\n190\n%%EOF",
        );

        const mockS3 = {} as any;
        const mockBucket = "test-bucket";

        const mockEngineService = {
          extractEmbeddedImage: jest.fn(),
          extractStructure: jest.fn(),
        };

        const result = await buildDirectExportPayload({
          fileId: "test-file-id",
          pdfBuffer,
          modifications: [
            {
              page: 0,
              // ❌ originalId MISSING
              newText: "New Text",
              originalLeft: 50,
              originalTop: 100,
              originalWidth: 150,
              originalHeight: 20,
            },
          ],
          s3: mockS3,
          bucket: mockBucket,
          engineService: mockEngineService as any,
        });

        // extractStructure should NOT be called when originalId is absent
        expect(mockEngineService.extractStructure).not.toHaveBeenCalled();

        // Verify hardcoded defaults were applied
        expect(result.edits[0]).toMatchObject({
          color: "#000000", // Default black
          fontSize: 12, // Default size
        });
      });

      it("should not call extractStructure for empty modifications", async () => {
        const pdfBuffer = Buffer.from(
          "%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj 2 0 obj<</Type/Pages/Count 1/Kids[3 0 R]>>endobj 3 0 obj<</Type/Page/MediaBox[0 0 612 792]/Parent 2 0 R>>endobj\nxref\n0 4\n0000000000 65535 f\n0000000009 00000 n\n0000000058 00000 n\n0000000115 00000 n\ntrailer<</Size 4/Root 1 0 R>>\nstartxref\n190\n%%EOF",
        );

        const mockS3 = {} as any;
        const mockBucket = "test-bucket";

        const mockEngineService = {
          extractEmbeddedImage: jest.fn(),
          extractStructure: jest.fn(),
        };

        await buildDirectExportPayload({
          fileId: "test-file-id",
          pdfBuffer,
          modifications: [], // Empty
          s3: mockS3,
          bucket: mockBucket,
          engineService: mockEngineService as any,
        });

        // extractStructure should NOT be called
        expect(mockEngineService.extractStructure).not.toHaveBeenCalled();
      });

      it("should not affect image modifications", async () => {
        const pdfBuffer = Buffer.from(
          "%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj 2 0 obj<</Type/Pages/Count 1/Kids[3 0 R]>>endobj 3 0 obj<</Type/Page/MediaBox[0 0 612 792]/Parent 2 0 R>>endobj\nxref\n0 4\n0000000000 65535 f\n0000000009 00000 n\n0000000058 00000 n\n0000000115 00000 n\ntrailer<</Size 4/Root 1 0 R>>\nstartxref\n190\n%%EOF",
        );

        const mockS3 = {} as any;
        const mockBucket = "test-bucket";

        const mockEngineService = {
          extractEmbeddedImage: jest.fn(),
          extractStructure: jest.fn(),
        };

        const result = await buildDirectExportPayload({
          fileId: "test-file-id",
          pdfBuffer,
          modifications: [
            {
              page: 0,
              mode: "image-delete",
              originalLeft: 50,
              originalTop: 100,
              originalWidth: 150,
              originalHeight: 20,
            },
          ],
          s3: mockS3,
          bucket: mockBucket,
          engineService: mockEngineService as any,
        });

        // extractStructure should NOT be called for image-only modifications
        expect(mockEngineService.extractStructure).not.toHaveBeenCalled();

        // Verify image edit was processed
        expect(result.edits).toHaveLength(1);
        expect(result.edits[0]).toMatchObject({
          mode: "image-delete",
        });
      });

      it("should recover origin, opacity, lineHeight, textAlign, and lines for paragraph edits", async () => {
        const pdfBuffer = Buffer.from("%PDF-1.4\n%%EOF");
        const mockEngineService = {
          extractEmbeddedImage: jest.fn(),
          extractStructure: jest.fn().mockResolvedValue({
            pages: [
              {
                pageNumber: 1,
                textElements: [],
                paragraphElements: [
                  {
                    id: "p-0-1",
                    fontId: "xref_8",
                    fontFamily: "Calibri",
                    fontName: "Calibri-Bold",
                    fontSize: 11,
                    color: "#223344",
                    opacity: 0.65,
                    fontWeight: "bold",
                    fontWeightValue: 700,
                    fontStyle: "normal",
                    letterSpacing: 0.2,
                    lineHeight: 1.5,
                    textAlign: "center",
                    lines: [
                      {
                        left: 40,
                        top: 60,
                        width: 120,
                        height: 14,
                        origin: [40, 70],
                      },
                      {
                        left: 45,
                        top: 76.5,
                        width: 110,
                        height: 14,
                        origin: [45, 86.5],
                      },
                    ],
                  },
                ],
              },
            ],
          }),
        };

        const result = await buildDirectExportPayload({
          fileId: "test-file-id",
          pdfBuffer,
          modifications: [
            {
              page: 0,
              mode: "paragraph",
              originalId: "p-0-1",
              newText: "Updated paragraph",
              originalLeft: 40,
              originalTop: 60,
              originalWidth: 120,
              originalHeight: 30.5,
              left: 40,
              top: 60,
              width: 120,
              height: 30.5,
            },
          ],
          s3: {} as any,
          bucket: "test-bucket",
          engineService: mockEngineService as any,
        });

        expect(result.edits[0]).toMatchObject({
          mode: "paragraph",
          fontId: "xref_8",
          fontName: "Calibri-Bold",
          opacity: 0.65,
          lineHeight: 1.5,
          textAlign: "center",
          letterSpacing: 0.2,
          originalOrigin: [40, 70],
        });
        expect(result.edits[0].originalLines).toHaveLength(2);
      });
    });
  });
});
