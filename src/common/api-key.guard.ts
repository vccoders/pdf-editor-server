import {
  CanActivate,
  ExecutionContext,
  HttpException,
  HttpStatus,
  Injectable,
  OnModuleDestroy,
  UnauthorizedException,
} from "@nestjs/common";
import { Reflector } from "@nestjs/core";
import { PrismaService } from "../prisma/prisma.service";
import { PUBLIC_ROUTE_KEY } from "./rate-limit.decorator";

interface KeyWindow {
  count: number;
  resetAt: number;
}

const MAX_KEY_BUCKETS = 5_000;

@Injectable()
export class ApiKeyGuard implements CanActivate, OnModuleDestroy {
  private readonly buckets = new Map<string, KeyWindow>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly reflector: Reflector,
  ) {}

  onModuleDestroy(): void {
    this.buckets.clear();
  }

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const isPublic = this.reflector.getAllAndOverride<boolean>(
      PUBLIC_ROUTE_KEY,
      [context.getHandler(), context.getClass()],
    );
    if (isPublic) return true;

    const req = context.switchToHttp().getRequest();
    const rawKey = req?.headers?.["x-api-key"];
    const providedKey = Array.isArray(rawKey) ? rawKey[0] : rawKey;
    const requireKey = process.env.REQUIRE_API_KEY === "true";

    if (!providedKey) {
      if (requireKey) {
        throw new UnauthorizedException("Missing x-api-key header");
      }
      return true;
    }

    if (typeof providedKey !== "string" || providedKey.length > 128) {
      throw new UnauthorizedException("Invalid API key");
    }

    const record = await this.prisma.apiKey.findUnique({
      where: { key: providedKey },
    });

    if (!record || !record.isActive) {
      throw new UnauthorizedException("Invalid or inactive API key");
    }

    if (record.expiresAt && record.expiresAt <= new Date()) {
      throw new UnauthorizedException("API key has expired");
    }

    const now = Date.now();
    const windowMs = Math.max(1000, (record.rateLimitWindow || 60) * 1000);
    let bucket = this.buckets.get(record.id);
    if (!bucket || bucket.resetAt <= now) {
      if (this.buckets.size >= MAX_KEY_BUCKETS) {
        this.buckets.clear();
      }
      bucket = { count: 0, resetAt: now + windowMs };
      this.buckets.set(record.id, bucket);
    }

    bucket.count += 1;
    if (bucket.count > record.rateLimit) {
      throw new HttpException(
        {
          statusCode: HttpStatus.TOO_MANY_REQUESTS,
          message: "API key rate limit exceeded",
        },
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }

    req.apiKeyUserId = record.userId;

    // Non-blocking usage accounting
    this.prisma.apiKey
      .update({
        where: { id: record.id },
        data: {
          totalRequests: { increment: 1 },
          lastUsedAt: new Date(),
        },
      })
      .catch(() => {});

    return true;
  }
}
