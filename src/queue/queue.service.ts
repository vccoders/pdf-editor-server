import { Injectable } from '@nestjs/common';
import Queue = require('bull');

@Injectable()
export class QueueService {
    private queue: Queue.Queue;

    constructor() {
        this.queue = new Queue('pdf-editor', process.env.REDIS_URL || 'redis://localhost:6379');
    }

    async addJob(name: string, data: any) {
        return this.queue.add(name, data);
    }

    async getJob(jobId: string) {
        return this.queue.getJob(jobId);
    }
}
