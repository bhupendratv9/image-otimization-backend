/**
 * Utils: Image optimizer helpers
 * Cache, concurrency limit, in-flight coalescing, and fetch agent for on-the-fly optimization
 */
import crypto from 'node:crypto';
import dotenv from 'dotenv';
import { Agent } from 'undici';

dotenv.config();

// In-memory cache for optimized images (reduces refetch + reprocess on repeat requests)
const IMAGE_CACHE = new Map();
const CACHE_MAX_ENTRIES = Number(process.env.CACHE_MAX_ENTRIES) || 800; // 15 sites: more unique URL+size combos
const CACHE_TTL_MS = 60 * 60 * 1000; // 1 hour
export const FETCH_TIMEOUT_MS = Number(process.env.FETCH_TIMEOUT_MS) || 15000; // 15s - avoid hanging on slow source

// Limit concurrent fetch+optimize (avoids CPU/memory spike when 15 sites hit at once)
const OPTIMIZE_CONCURRENCY = Math.max(1, Number(process.env.OPTIMIZE_CONCURRENCY) || 15);

// Reuse TCP connections for fetch (more origins = 15 sites × many image hosts)
export const fetchAgent = new Agent({ keepAliveTimeout: 60000, maxSockets: 50 });

export function cacheKey(imageUrl, size) {
  return crypto.createHash('md5').update(`${imageUrl}|${size}`).digest('hex');
}

export function getCached(key) {
  const entry = IMAGE_CACHE.get(key);
  if (!entry || Date.now() > entry.expiresAt) {
    if (entry) IMAGE_CACHE.delete(key);
    return null;
  }
  return { buffer: entry.buffer, contentType: entry.contentType };
}

export function setCache(key, buffer, contentType) {
  while (IMAGE_CACHE.size >= CACHE_MAX_ENTRIES && IMAGE_CACHE.size > 0) {
    const firstKey = IMAGE_CACHE.keys().next().value;
    if (firstKey !== undefined) IMAGE_CACHE.delete(firstKey);
  }
  IMAGE_CACHE.set(key, {
    buffer,
    contentType,
    expiresAt: Date.now() + CACHE_TTL_MS,
  });
}

// Concurrency limit: at most OPTIMIZE_CONCURRENCY fetch+optimize at once (safe for 15 sites)
let runningOptimizations = 0;
const waitingQueue = [];

export function acquireSlot() {
  return new Promise((resolve) => {
    if (runningOptimizations < OPTIMIZE_CONCURRENCY) {
      runningOptimizations += 1;
      return resolve();
    }
    waitingQueue.push(resolve);
  });
}

export function releaseSlot() {
  runningOptimizations -= 1;
  if (waitingQueue.length > 0) {
    runningOptimizations += 1;
    const next = waitingQueue.shift();
    next();
  }
}

// In-flight coalescing: same url+size requested by multiple sites → single fetch+optimize
const inFlightByKey = new Map();

export function getInFlight(key) {
  return inFlightByKey.get(key) ?? null;
}

export function setInFlight(key, promise) {
  inFlightByKey.set(key, promise);
}

export function deleteInFlight(key) {
  inFlightByKey.delete(key);
}
