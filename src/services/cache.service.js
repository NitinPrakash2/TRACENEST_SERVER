import { env } from '../config/env.js';
import { getRedisClient, isRedisReady } from '../config/redis.js';

// Bounded in-memory TTL fallback so caching stays instant even when Redis isn't running
const MAX_MEM_ENTRIES = 250;
const memoryCache = new Map();

function memGet(key) {
  const entry = memoryCache.get(key);
  if (!entry) return null;
  if (Date.now() > entry.expiresAt) {
    memoryCache.delete(key);
    return null;
  }
  return entry.value;
}

function memSet(key, value, ttlSeconds) {
  if (memoryCache.size >= MAX_MEM_ENTRIES) {
    const oldestKey = memoryCache.keys().next().value;
    if (oldestKey !== undefined) memoryCache.delete(oldestKey);
  }
  memoryCache.set(key, {
    value,
    expiresAt: Date.now() + ttlSeconds * 1000,
  });
}

function memDeletePrefix(prefix) {
  for (const key of memoryCache.keys()) {
    if (key.startsWith(prefix)) memoryCache.delete(key);
  }
}

export async function cacheGet(key) {
  const client = getRedisClient();
  if (client && isRedisReady()) {
    try {
      const raw = await client.get(key);
      if (raw !== null) {
        return { value: JSON.parse(raw), source: 'redis' };
      }
      return null;
    } catch {
      // fall through to memory cache
    }
  }
  const hit = memGet(key);
  return hit !== null ? { value: hit, source: 'memory' } : null;
}

export async function cacheSet(key, value, ttlSeconds = env.redis.defaultTtlSeconds) {
  const ttl = Math.max(5, Math.floor(ttlSeconds || 120));
  memSet(key, value, ttl);

  const client = getRedisClient();
  if (client && isRedisReady()) {
    try {
      await client.set(key, JSON.stringify(value), 'EX', ttl);
    } catch {
      // ignore transient redis write errors
    }
  }
}

export async function cacheDel(key) {
  memoryCache.delete(key);
  const client = getRedisClient();
  if (client && isRedisReady()) {
    try {
      await client.del(key);
    } catch {
      // ignore
    }
  }
}

export async function cacheInvalidatePrefix(prefix) {
  memDeletePrefix(prefix);
  const client = getRedisClient();
  if (!client || !isRedisReady()) return;

  try {
    let cursor = '0';
    do {
      const [nextCursor, keys] = await client.scan(cursor, 'MATCH', `${prefix}*`, 'COUNT', 100);
      cursor = nextCursor;
      if (keys.length > 0) {
        await client.del(...keys);
      }
    } while (cursor !== '0');
  } catch {
    // ignore transient redis scan errors
  }
}

export async function invalidateRepoCache(repoId) {
  if (!repoId) return;
  await Promise.all([
    cacheInvalidatePrefix(`tn:repo:${repoId}:`),
    cacheDel('tn:health:stats'),
  ]);
}

/**
 * Helper to fetch-through cache inside route handlers (after ownership checks!).
 */
export async function getOrSetCache(res, key, ttlSeconds, fetcher) {
  const cached = await cacheGet(key);
  if (cached) {
    res.set('X-Cache', cached.source === 'redis' ? 'HIT-REDIS' : 'HIT-MEM');
    return cached.value;
  }

  res.set('X-Cache', 'MISS');
  const fresh = await fetcher();
  await cacheSet(key, fresh, ttlSeconds);
  return fresh;
}
