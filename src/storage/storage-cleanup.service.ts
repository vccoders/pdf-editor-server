import {
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
  UnauthorizedException,
} from "@nestjs/common";
import { timingSafeEqual } from "crypto";
import {
  DeleteObjectsCommand,
  ListObjectsV2Command,
  S3Client,
} from "@aws-sdk/client-s3";
import { PrismaService } from "../prisma/prisma.service";
import { bucketName, s3Client } from "./s3-client";

const EDITOR_S3_PREFIXES = [
  "originals/",
  "signatures/",
  "assets/",
  "fonts/",
  "exports/",
] as const;
const S3_DELETE_BATCH_SIZE = 1000;

export interface CleanupSummary {
  deletedObjects: number;
  deletedSessions: number;
  deletedExports: number;
  cutoffIso: string;
}

@Injectable()
export class StorageCleanupService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(StorageCleanupService.name);
  private timer: NodeJS.Timeout | null = null;
  private running = false;

  constructor(private readonly prisma: PrismaService) {}

  get retentionHours(): number {
    const raw = Number(process.env.STORAGE_RETENTION_HOURS || 24);
    return Number.isFinite(raw) && raw >= 1 ? raw : 24;
  }

  onModuleInit(): void {
    if (process.env.ENABLE_AUTO_CLEANUP === "false") return;
    const intervalMs = Math.max(
      60_000,
      Number(process.env.CLEANUP_INTERVAL_MS || 60 * 60 * 1000),
    );
    this.timer = setInterval(() => {
      this.runCleanup().catch((err) =>
        this.logger.error(`Scheduled cleanup failed: ${err.message}`),
      );
    }, intervalMs);
    // Allow process exit cleanly without waiting for interval
    this.timer.unref();
  }

  onModuleDestroy(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  assertCleanupSecret(providedSecret: string | undefined): void {
    const expected = process.env.CLEANUP_SECRET;
    if (!expected || !providedSecret) {
      throw new UnauthorizedException("Invalid cleanup secret");
    }
    const a = Buffer.from(providedSecret, "utf-8");
    const b = Buffer.from(expected, "utf-8");
    if (a.length !== b.length || !timingSafeEqual(a, b)) {
      throw new UnauthorizedException("Invalid cleanup secret");
    }
  }

  async runCleanup(
    s3: S3Client = s3Client,
    bucket: string = bucketName,
    now: Date = new Date(),
  ): Promise<CleanupSummary> {
    if (this.running) {
      return {
        deletedObjects: 0,
        deletedSessions: 0,
        deletedExports: 0,
        cutoffIso: now.toISOString(),
      };
    }

    this.running = true;
    const cutoff = new Date(now.getTime() - this.retentionHours * 3600 * 1000);
    let deletedObjects = 0;

    try {
      for (const prefix of EDITOR_S3_PREFIXES) {
        deletedObjects += await this.purgePrefix(s3, bucket, prefix, cutoff);
      }

      const [exportsRes, sessionsRes] = await Promise.all([
        this.prisma.editorExport.deleteMany({
          where: { createdAt: { lt: cutoff } },
        }),
        this.prisma.editorSession.deleteMany({
          where: { createdAt: { lt: cutoff } },
        }),
      ]);

      const summary: CleanupSummary = {
        deletedObjects,
        deletedSessions: sessionsRes.count,
        deletedExports: exportsRes.count,
        cutoffIso: cutoff.toISOString(),
      };

      if (
        summary.deletedObjects > 0 ||
        summary.deletedSessions > 0 ||
        summary.deletedExports > 0
      ) {
        this.logger.log(
          `Cleanup purged ${summary.deletedObjects} S3 objects, ${summary.deletedSessions} sessions, ${summary.deletedExports} exports`,
        );
      }

      return summary;
    } finally {
      this.running = false;
    }
  }

  private async purgePrefix(
    s3: S3Client,
    bucket: string,
    prefix: string,
    cutoff: Date,
  ): Promise<number> {
    let deleted = 0;
    let continuationToken: string | undefined;

    do {
      const listRes = await s3.send(
        new ListObjectsV2Command({
          Bucket: bucket,
          Prefix: prefix,
          ContinuationToken: continuationToken,
        }),
      );

      const expiredKeys = (listRes.Contents || [])
        .filter(
          (obj) =>
            obj.Key &&
            obj.Key.startsWith(prefix) &&
            obj.LastModified &&
            obj.LastModified < cutoff,
        )
        .map((obj) => ({ Key: obj.Key! }));

      for (let i = 0; i < expiredKeys.length; i += S3_DELETE_BATCH_SIZE) {
        const batch = expiredKeys.slice(i, i + S3_DELETE_BATCH_SIZE);
        await s3.send(
          new DeleteObjectsCommand({
            Bucket: bucket,
            Delete: { Objects: batch, Quiet: true },
          }),
        );
        deleted += batch.length;
      }

      continuationToken = listRes.IsTruncated
        ? listRes.NextContinuationToken
        : undefined;
    } while (continuationToken);

    return deleted;
  }
}
