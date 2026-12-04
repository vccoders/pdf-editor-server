import { Injectable, OnModuleDestroy } from "@nestjs/common";
import Queue = require("bull");

@Injectable()
export class QueueService implements OnModuleDestroy {
  private queue: Queue.Queue | null = null;

  private getOrCreateQueue(): Queue.Queue | null {
    const redisUrl = process.env.REDIS_URL?.trim();
    const inProcess = process.env.IN_PROCESS_EXPORT !== "false";
    if (!redisUrl || inProcess) {
      return null;
    }
    if (!this.queue) {
      this.queue = new Queue("pdf-editor", redisUrl);
    }
    return this.queue;
  }

  async addJob(name: string, data: any) {
    const queue = this.getOrCreateQueue();
    if (!queue) {
      throw new Error(
        "Redis queue is disabled (requires REDIS_URL and IN_PROCESS_EXPORT=false)",
      );
    }
    return queue.add(name, data);
  }

  async getJob(jobId: string) {
    const queue = this.getOrCreateQueue();
    if (!queue) return null;
    return queue.getJob(jobId);
  }

  async onModuleDestroy(): Promise<void> {
    if (this.queue) {
      await this.queue.close();
      this.queue = null;
    }
  }
}
