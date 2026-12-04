import { SetMetadata } from "@nestjs/common";

export const RATE_LIMIT_KEY = "rate_limit_opts";
export const SKIP_RATE_LIMIT_KEY = "skip_rate_limit";
export const PUBLIC_ROUTE_KEY = "public_route";

export interface RateLimitOptions {
  limit: number;
  windowSec: number;
}

export const RateLimit = (limit: number, windowSec = 60) =>
  SetMetadata(RATE_LIMIT_KEY, { limit, windowSec } as RateLimitOptions);

export const SkipRateLimit = () => SetMetadata(SKIP_RATE_LIMIT_KEY, true);

export const PublicRoute = () => SetMetadata(PUBLIC_ROUTE_KEY, true);
