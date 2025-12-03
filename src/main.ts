import { NestFactory } from "@nestjs/core";
import { AppModule } from "./app.module";

import { ValidationPipe } from "@nestjs/common";
import * as compression from "compression";
import helmet from "helmet";

async function bootstrap() {
  const app = await NestFactory.create(AppModule);
  
  // CORS configuration for production and development
  app.enableCors({
    origin: [
      'https://pdf.tools.visionarycoders.com',
      'http://localhost:3000',
      'http://localhost:3001',
    ],
    credentials: true,
  });
  
  app.use(compression());
  app.use(helmet());
  app.useGlobalPipes(new ValidationPipe());
  await app.listen(process.env.PORT || 4001);
  console.log(`Application is running on: ${await app.getUrl()}`);
}
bootstrap();
