import { NestFactory } from "@nestjs/core";
import { AppModule } from "./app.module";
import { ValidationPipe } from "@nestjs/common";
import { json, urlencoded } from "express";
import * as compression from "compression";
import helmet from "helmet";

async function bootstrap() {
  const app = await NestFactory.create(AppModule);
  const trustProxyHops = Number(process.env.TRUST_PROXY_HOPS ?? 1);
  if (Number.isFinite(trustProxyHops) && trustProxyHops > 0) {
    app.getHttpAdapter().getInstance().set("trust proxy", trustProxyHops);
  }

  const defaultOrigins = [
    "https://pdf.tools.visionarycoders.com",
    "http://localhost:3000",
    "http://localhost:3001",
  ];
  const extraOrigins = (process.env.CORS_ORIGINS || "")
    .split(",")
    .map((origin) => origin.trim())
    .filter(Boolean);

  app.enableCors({
    origin: Array.from(new Set([...defaultOrigins, ...extraOrigins])),
    credentials: true,
    exposedHeaders: ["Content-Disposition"],
  });

  app.use(json({ limit: "6mb" }));
  app.use(urlencoded({ extended: true, limit: "6mb" }));
  app.use(compression());
  app.use(
    helmet({
      crossOriginResourcePolicy: { policy: "cross-origin" },
    }),
  );
  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      transform: true,
    }),
  );

  await app.listen(process.env.PORT || 4001);
  console.log(`Application is running on: ${await app.getUrl()}`);
}
bootstrap();
