import { queue } from './flatten.worker';

console.log('Worker started...');

queue.on('completed', (job) => {
    console.log(`Job ${job.id} has completed!`);
});

queue.on('failed', (job, err) => {
    console.log(`Job ${job.id} has failed with ${err.message}`);
});
