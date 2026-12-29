'use strict';

const Redis = require('ioredis');

const MAX_RETRY_ATTEMPTS = 5;
const CONNECT_TIMEOUT_MS = 5000;
const COMMAND_TIMEOUT_MS = 3000;

let lastErrorLogAt = 0;
const ERROR_LOG_INTERVAL_MS = 15000;

/**
 * Create a single reusable ioredis client for Upstash Redis.
 * Never logs REDIS_URL or credentials.
 */
function createRedisClient() {
  const redisUrl = process.env.REDIS_URL;

  if (!redisUrl) {
    console.warn('[Redis] REDIS_URL is not configured. OTP operations will fail safely until configured.');
    return null;
  }

  const isTls = redisUrl.startsWith('rediss://');

  const client = new Redis(redisUrl, {
    ...(isTls ? { tls: { rejectUnauthorized: true } } : {}),
    connectTimeout: CONNECT_TIMEOUT_MS,
    commandTimeout: COMMAND_TIMEOUT_MS,
    maxRetriesPerRequest: 2,
    enableOfflineQueue: false, // Fail fast when disconnected instead of hanging requests
    enableReadyCheck: true,
    lazyConnect: false,
    retryStrategy(times) {
      if (times > MAX_RETRY_ATTEMPTS) {
        return null; // Stop automatic retries after cap; reconnect happens on manual/restart or next healthy cycle
      }
      return Math.min(times * 500, 3000);
    },
  });

  client.on('connect', () => {
    console.log('[Redis] TCP connection established.');
  });

  client.on('ready', () => {
    console.log('[Redis] Client ready.');
  });

  client.on('error', (err) => {
    const now = Date.now();
    if (now - lastErrorLogAt >= ERROR_LOG_INTERVAL_MS) {
      lastErrorLogAt = now;
      console.error(`[Redis] Connection error: ${err.code || err.name || 'UNKNOWN'}`);
    }
  });

  client.on('close', () => {
    console.warn('[Redis] Connection closed.');
  });

  return client;
}

const globalForRedis = global;
const redis = globalForRedis.__furzoRedis !== undefined
  ? globalForRedis.__furzoRedis
  : createRedisClient();

if (process.env.NODE_ENV !== 'production') {
  globalForRedis.__furzoRedis = redis;
}

/**
 * Returns true if the Redis client exists and is currently ready to accept commands.
 */
function isRedisReady() {
  return Boolean(redis && redis.status === 'ready');
}

/**
 * Gracefully close the Redis connection on shutdown.
 */
async function closeRedis() {
  if (!redis) return;
  try {
    if (redis.status !== 'end') {
      await redis.quit();
    }
  } catch {
    redis.disconnect();
  }
}

module.exports = {
  redis,
  isRedisReady,
  closeRedis,
};
