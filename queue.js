// queue.js
const { Queue } = require('bullmq');
const IORedis = require('ioredis');

const redisConnection = {
  host: process.env.REDIS_HOST || '127.0.0.1',
  port: parseInt(process.env.REDIS_PORT || '6379', 10),
  password: process.env.REDIS_PASSWORD || undefined
};

const connection = new IORedis(redisConnection);

const gifQueue = new Queue('gifJobs', { connection });

module.exports = { gifQueue, connection };
