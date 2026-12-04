import { Controller, Get, Header } from "@nestjs/common";
import { PublicRoute, SkipRateLimit } from "../common/rate-limit.decorator";
import { SeoService } from "./seo.service";

@PublicRoute()
@SkipRateLimit()
@Controller()
export class SeoController {
  constructor(private readonly seoService: SeoService) {}

  @Get("robots.txt")
  @Header("Content-Type", "text/plain")
  getRobotsTxt(): string {
    return this.seoService.getRobotsTxt();
  }

  @Get("sitemap.xml")
  @Header("Content-Type", "application/xml")
  getSitemapXml(): string {
    return this.seoService.getSitemapXml();
  }
}
