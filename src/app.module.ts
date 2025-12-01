import { Module } from "@nestjs/common";
import { ConfigModule } from "@nestjs/config";
import { EditorController } from "./editor/editor.controller";
import { EditorService } from "./editor/editor.service";
import { QueueService } from "./queue/queue.service";
import { PrismaService } from "./prisma/prisma.service";
import { SeoModule } from "./seo/seo.module";

@Module({
  imports: [ConfigModule.forRoot(), SeoModule],
  controllers: [EditorController],
  providers: [EditorService, QueueService, PrismaService],
  exports: [PrismaService],
})
export class AppModule {}
