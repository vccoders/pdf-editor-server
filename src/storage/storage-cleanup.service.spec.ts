import { UnauthorizedException } from "@nestjs/common";
import { DeleteObjectsCommand, ListObjectsV2Command } from "@aws-sdk/client-s3";
import { StorageCleanupService } from "./storage-cleanup.service";

describe("StorageCleanupService", () => {
  const originalEnv = process.env;

  beforeEach(() => {
    process.env = { ...originalEnv };
  });

  afterAll(() => {
    process.env = originalEnv;
  });

  it("enforces timing-safe cleanup secret authentication", () => {
    const prisma = {} as any;
    const service = new StorageCleanupService(prisma);

    delete process.env.CLEANUP_SECRET;
    expect(() => service.assertCleanupSecret("anything")).toThrow(
      UnauthorizedException,
    );

    process.env.CLEANUP_SECRET = "super-secret-token-123";
    expect(() => service.assertCleanupSecret(undefined)).toThrow(
      UnauthorizedException,
    );
    expect(() => service.assertCleanupSecret("short")).toThrow(
      UnauthorizedException,
    );
    expect(() => service.assertCleanupSecret("super-secret-token-999")).toThrow(
      UnauthorizedException,
    );
    expect(() =>
      service.assertCleanupSecret("super-secret-token-123"),
    ).not.toThrow();
  });

  it("purges only expired objects in editor prefixes and stale DB records", async () => {
    process.env.STORAGE_RETENTION_HOURS = "24";
    const now = new Date("2026-12-03T12:00:00.000Z");
    const oldDate = new Date("2026-12-01T10:00:00.000Z");
    const freshDate = new Date("2026-12-03T10:00:00.000Z");

    const listedPrefixes: string[] = [];
    const deletedBatches: string[][] = [];

    const mockS3 = {
      send: jest.fn().mockImplementation(async (cmd) => {
        if (cmd instanceof ListObjectsV2Command) {
          const prefix = cmd.input.Prefix!;
          listedPrefixes.push(prefix);
          if (prefix === "originals/" && !cmd.input.ContinuationToken) {
            return {
              IsTruncated: true,
              NextContinuationToken: "page-2",
              Contents: [
                { Key: "originals/old-1.pdf", LastModified: oldDate },
                { Key: "originals/fresh-1.pdf", LastModified: freshDate },
              ],
            };
          }
          if (
            prefix === "originals/" &&
            cmd.input.ContinuationToken === "page-2"
          ) {
            return {
              IsTruncated: false,
              Contents: [{ Key: "originals/old-2.pdf", LastModified: oldDate }],
            };
          }
          if (prefix === "exports/") {
            return {
              IsTruncated: false,
              Contents: [{ Key: "exports/old-exp.pdf", LastModified: oldDate }],
            };
          }
          return { IsTruncated: false, Contents: [] };
        }
        if (cmd instanceof DeleteObjectsCommand) {
          deletedBatches.push(
            (cmd.input.Delete?.Objects || []).map((o) => o.Key!),
          );
          return {};
        }
        return {};
      }),
    } as any;

    const mockPrisma = {
      editorExport: { deleteMany: jest.fn().mockResolvedValue({ count: 3 }) },
      editorSession: { deleteMany: jest.fn().mockResolvedValue({ count: 2 }) },
    } as any;

    const service = new StorageCleanupService(mockPrisma);
    const summary = await service.runCleanup(mockS3, "test-bucket", now);

    expect(listedPrefixes).toEqual([
      "originals/",
      "originals/",
      "signatures/",
      "assets/",
      "fonts/",
      "exports/",
    ]);
    expect(deletedBatches).toEqual([
      ["originals/old-1.pdf"],
      ["originals/old-2.pdf"],
      ["exports/old-exp.pdf"],
    ]);
    expect(summary).toEqual({
      deletedObjects: 3,
      deletedSessions: 2,
      deletedExports: 3,
      cutoffIso: "2026-12-02T12:00:00.000Z",
    });
    expect(mockPrisma.editorExport.deleteMany).toHaveBeenCalledWith({
      where: { createdAt: { lt: new Date("2026-12-02T12:00:00.000Z") } },
    });
    expect(mockPrisma.editorSession.deleteMany).toHaveBeenCalledWith({
      where: { createdAt: { lt: new Date("2026-12-02T12:00:00.000Z") } },
    });
  });
});
