import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { EditorController } from './editor/editor.controller';
import { EditorService } from './editor/editor.service';
import { QueueService } from './queue/queue.service';
import { PrismaService } from './prisma/prisma.service';

@Module({
    imports: [ConfigModule.forRoot()],
    controllers: [EditorController],
    providers: [EditorService, QueueService, PrismaService],
    exports: [PrismaService],
})
export class AppModule { }
