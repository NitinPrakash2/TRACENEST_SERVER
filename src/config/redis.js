import Redis from 'ioredis';
import { env } from './env.js';
import { logger } from '../utils/logger.js';

let redisClient = null;
let redisConnected = false;
let warnedOnce = false;

export function getRedisClient() {
  if (!env.redis.url) return null;
  if (redisClient) return redisClient;

  redisClient = new Redis(env.redis.url, {
    lazyConnect: true,
    maxRetriesPerRequest: 1,
    connectTimeout: 4000,
    enableReadyCheck: true,
    retryStrategy(times) {
      if (times > 5) return null; // stop reconnecting aggressively; fallback cache handles traffic
      return Math.min(times * 500, 3000);
    },
  });

  redisClient.on('ready', () => {
    redisConnected = true;
    warnedOnce = false;
    logger.info('Redis cache connected.');
  });

  redisClient.on('close', () => {
    redisConnected = false;
  });

  redisClient.on('end', () => {
    redisConnected = false;
  });

  redisClient.on('error', (err) => {
    redisConnected = false;
    if (!warnedOnce) {
      warnedOnce = true;
      logger.warn(`Redis unavailable (${err.message}). Falling back to in-memory TTL cache.`);
    }
  });

  // Trigger non-blocking initial connection
  redisClient.connect().catch(() => {});

  return redisClient;
}

export function isRedisReady() {
  return Boolean(redisClient && redisConnected && redisClient.status === 'ready');
}

export function getCacheStatus() {
  return {
    backend: isRedisReady() ? 'redis' : 'memory',
    redisConfigured: Boolean(env.redis.url),
    redisConnected: isRedisReady(),
    defaultTtlSeconds: env.redis.defaultTtlSeconds,
  };
}
