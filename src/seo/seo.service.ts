import { Injectable } from "@nestjs/common";

@Injectable()
export class SeoService {
  getRobotsTxt(): string {
    return `User-agent: *
Allow: /
Disallow: /api/
Disallow: /pdf-editor/*
Allow: /pdf-editor$
Sitemap: https://pdf.tools.visionarycoders.com/sitemap.xml
`;
  }

  getSitemapXml(): string {
    const baseUrl = "https://pdf.tools.visionarycoders.com";
    const lastMod = new Date().toISOString();

    return `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
  <url>
    <loc>${baseUrl}/</loc>
    <lastmod>${lastMod}</lastmod>
    <changefreq>daily</changefreq>
    <priority>1.0</priority>
  </url>
  <url>
    <loc>${baseUrl}/pdf-compressor</loc>
    <lastmod>${lastMod}</lastmod>
    <changefreq>weekly</changefreq>
    <priority>1.0</priority>
  </url>
   <url>
    <loc>${baseUrl}/pdf-editor</loc>
    <lastmod>${lastMod}</lastmod>
    <changefreq>weekly</changefreq>
    <priority>1.0</priority>
  </url>
</urlset>`;
  }
}
