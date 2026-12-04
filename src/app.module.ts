import { Module } from "@nestjs/common";
import { ConfigModule } from "@nestjs/config";
import { APP_GUARD } from "@nestjs/core";
import { EditorController } from "./editor/editor.controller";
import { EditorService } from "./editor/editor.service";
import { EngineService } from "./engine/engine.service";
import { QueueService } from "./queue/queue.service";
import { PrismaService } from "./prisma/prisma.service";
import { StorageCleanupService } from "./storage/storage-cleanup.service";
import { RateLimitGuard } from "./common/rate-limit.guard";
import { ApiKeyGuard } from "./common/api-key.guard";
import { SeoModule } from "./seo/seo.module";

@Module({
  imports: [ConfigModule.forRoot(), SeoModule],
  controllers: [EditorController],
  providers: [
    EditorService,
    EngineService,
    QueueService,
    PrismaService,
    StorageCleanupService,
    { provide: APP_GUARD, useClass: RateLimitGuard },
    { provide: APP_GUARD, useClass: ApiKeyGuard },
  ],
  exports: [PrismaService, EngineService],
})
export class AppModule {}
