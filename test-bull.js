const Queue = require('bull');
console.log('Bull loaded:', Queue);
const q = new Queue('test');
console.log('Queue created');
q.close();
