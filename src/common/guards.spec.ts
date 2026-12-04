import { HttpException, UnauthorizedException } from "@nestjs/common";
import { Reflector } from "@nestjs/core";
import { ApiKeyGuard } from "./api-key.guard";
import { RateLimitGuard } from "./rate-limit.guard";

function makeContext(opts: {
  ip?: string;
  method?: string;
  path?: string;
  headers?: Record<string, string>;
}) {
  const headersSent: Record<string, string> = {};
  const req: any = {
    ip: opts.ip || "203.0.113.10",
    method: opts.method || "POST",
    path: opts.path || "/editor/upload",
    route: { path: opts.path || "/editor/upload" },
    headers: opts.headers || {},
    socket: { remoteAddress: opts.ip || "203.0.113.10" },
  };
  const res: any = {
    setHeader: (k: string, v: string) => {
      headersSent[k] = v;
    },
  };
  const ctx: any = {
    getHandler: () => ({}),
    getClass: () => ({}),
    switchToHttp: () => ({
      getRequest: () => req,
      getResponse: () => res,
    }),
  };
  return { ctx, req, headersSent };
}

describe("RateLimitGuard & ApiKeyGuard", () => {
  const originalEnv = process.env;

  beforeEach(() => {
    process.env = { ...originalEnv };
  });

  afterAll(() => {
    process.env = originalEnv;
  });

  it("enforces per-IP rate limits and sets rate-limit headers", () => {
    const reflector = new Reflector();
    jest
      .spyOn(reflector, "getAllAndOverride")
      .mockImplementation((key: string) => {
        if (key === "rate_limit_opts") return { limit: 2, windowSec: 60 };
        return false;
      });

    const guard = new RateLimitGuard(reflector);
    try {
      const c1 = makeContext({ ip: "198.51.100.5" });
      expect(guard.canActivate(c1.ctx)).toBe(true);
      expect(c1.headersSent["X-RateLimit-Remaining"]).toBe("1");

      const c2 = makeContext({ ip: "198.51.100.5" });
      expect(guard.canActivate(c2.ctx)).toBe(true);
      expect(c2.headersSent["X-RateLimit-Remaining"]).toBe("0");

      const c3 = makeContext({ ip: "198.51.100.5" });
      expect(() => guard.canActivate(c3.ctx)).toThrow(HttpException);

      // Different IP still allowed
      const other = makeContext({ ip: "198.51.100.99" });
      expect(guard.canActivate(other.ctx)).toBe(true);
    } finally {
      guard.onModuleDestroy();
    }
  });

  it("skips rate limiting when SkipRateLimit metadata is set", () => {
    const reflector = new Reflector();
    jest
      .spyOn(reflector, "getAllAndOverride")
      .mockImplementation((key: string) => key === "skip_rate_limit");

    const guard = new RateLimitGuard(reflector);
    try {
      const c = makeContext({ ip: "198.51.100.5" });
      expect(guard.canActivate(c.ctx)).toBe(true);
    } finally {
      guard.onModuleDestroy();
    }
  });

  it("allows anonymous access when REQUIRE_API_KEY is false unless invalid key sent", async () => {
    process.env.REQUIRE_API_KEY = "false";
    const reflector = new Reflector();
    jest.spyOn(reflector, "getAllAndOverride").mockReturnValue(false);

    const mockPrisma = {
      apiKey: {
        findUnique: jest.fn().mockResolvedValue(null),
        update: jest.fn().mockResolvedValue({}),
      },
    } as any;

    const guard = new ApiKeyGuard(mockPrisma, reflector);
    const anon = makeContext({});
    await expect(guard.canActivate(anon.ctx)).resolves.toBe(true);

    const badKey = makeContext({ headers: { "x-api-key": "bad-key" } });
    await expect(guard.canActivate(badKey.ctx)).rejects.toThrow(
      UnauthorizedException,
    );
  });

  it("validates active API keys and enforces key-level rate limits", async () => {
    process.env.REQUIRE_API_KEY = "true";
    const reflector = new Reflector();
    jest.spyOn(reflector, "getAllAndOverride").mockReturnValue(false);

    const mockPrisma = {
      apiKey: {
        findUnique: jest.fn().mockResolvedValue({
          id: "key-1",
          key: "valid-key",
          userId: "user-42",
          isActive: true,
          rateLimit: 1,
          rateLimitWindow: 60,
          expiresAt: null,
        }),
        update: jest.fn().mockResolvedValue({}),
      },
    } as any;

    const guard = new ApiKeyGuard(mockPrisma, reflector);

    const missing = makeContext({});
    await expect(guard.canActivate(missing.ctx)).rejects.toThrow(
      UnauthorizedException,
    );

    const ok = makeContext({ headers: { "x-api-key": "valid-key" } });
    await expect(guard.canActivate(ok.ctx)).resolves.toBe(true);
    expect(ok.req.apiKeyUserId).toBe("user-42");

    const throttled = makeContext({ headers: { "x-api-key": "valid-key" } });
    await expect(guard.canActivate(throttled.ctx)).rejects.toThrow(
      HttpException,
    );
  });
});
