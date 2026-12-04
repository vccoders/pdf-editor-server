import {
  CanActivate,
  ExecutionContext,
  HttpException,
  HttpStatus,
  Injectable,
  OnModuleDestroy,
} from "@nestjs/common";
import { Reflector } from "@nestjs/core";
import {
  RATE_LIMIT_KEY,
  RateLimitOptions,
  SKIP_RATE_LIMIT_KEY,
} from "./rate-limit.decorator";

interface WindowEntry {
  count: number;
  resetAt: number;
}

const DEFAULT_LIMIT = Number(process.env.RATE_LIMIT_DEFAULT || 120);
const DEFAULT_WINDOW_SEC = Number(process.env.RATE_LIMIT_WINDOW_SEC || 60);
const MAX_TRACKED_KEYS = 10_000;

@Injectable()
export class RateLimitGuard implements CanActivate, OnModuleDestroy {
  private readonly store = new Map<string, WindowEntry>();
  private readonly sweepTimer: NodeJS.Timeout;

  constructor(private readonly reflector: Reflector) {
    this.sweepTimer = setInterval(() => this.sweepExpired(), 60_000);
    this.sweepTimer.unref();
  }

  onModuleDestroy(): void {
    clearInterval(this.sweepTimer);
    this.store.clear();
  }

  canActivate(context: ExecutionContext): boolean {
    const skip = this.reflector.getAllAndOverride<boolean>(
      SKIP_RATE_LIMIT_KEY,
      [context.getHandler(), context.getClass()],
    );
    if (skip) return true;

    const opts = this.reflector.getAllAndOverride<RateLimitOptions>(
      RATE_LIMIT_KEY,
      [context.getHandler(), context.getClass()],
    ) || {
      limit: DEFAULT_LIMIT,
      windowSec: DEFAULT_WINDOW_SEC,
    };

    const req = context.switchToHttp().getRequest();
    const res = context.switchToHttp().getResponse();

    const ip = this.extractClientIp(req);
    const routeKey = `${req.method}:${req.route?.path || req.path || "global"}`;
    const key = `${ip}|${routeKey}`;

    const now = Date.now();
    const windowMs = Math.max(1000, opts.windowSec * 1000);

    let entry = this.store.get(key);
    if (!entry || entry.resetAt <= now) {
      this.evictIfFull();
      entry = { count: 0, resetAt: now + windowMs };
      this.store.set(key, entry);
    }

    entry.count += 1;
    const remaining = Math.max(0, opts.limit - entry.count);
    const retryAfterSec = Math.max(1, Math.ceil((entry.resetAt - now) / 1000));

    if (typeof res?.setHeader === "function") {
      res.setHeader("X-RateLimit-Limit", String(opts.limit));
      res.setHeader("X-RateLimit-Remaining", String(remaining));
      res.setHeader(
        "X-RateLimit-Reset",
        String(Math.ceil(entry.resetAt / 1000)),
      );
    }

    if (entry.count > opts.limit) {
      if (typeof res?.setHeader === "function") {
        res.setHeader("Retry-After", String(retryAfterSec));
      }
      throw new HttpException(
        {
          statusCode: HttpStatus.TOO_MANY_REQUESTS,
          message: "Rate limit exceeded. Please try again shortly.",
          retryAfter: retryAfterSec,
        },
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }

    return true;
  }

  private extractClientIp(req: any): string {
    // Relies on Express `trust proxy` setting so attackers cannot spoof arbitrary IPs
    const ip = req?.ip || req?.socket?.remoteAddress || "unknown";
    return String(ip).slice(0, 64);
  }

  private evictIfFull(): void {
    if (this.store.size < MAX_TRACKED_KEYS) return;
    this.sweepExpired();
    if (this.store.size >= MAX_TRACKED_KEYS) {
      // Drop oldest inserted entries to bound memory strictly on 512 MB hosts
      const toDrop = Math.ceil(MAX_TRACKED_KEYS * 0.2);
      const iter = this.store.keys();
      for (let i = 0; i < toDrop; i++) {
        const next = iter.next();
        if (next.done) break;
        this.store.delete(next.value);
      }
    }
  }

  private sweepExpired(): void {
    const now = Date.now();
    for (const [k, v] of this.store.entries()) {
      if (v.resetAt <= now) this.store.delete(k);
    }
  }
}
