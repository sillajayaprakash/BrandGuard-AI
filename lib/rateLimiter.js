'use strict';

const { createHash, randomUUID } = require('node:crypto');

const SLIDING_WINDOW_SCRIPT = [
  "local key = KEYS[1]",
  'local now = tonumber(ARGV[1])',
  'local window = tonumber(ARGV[2])',
  'local limit = tonumber(ARGV[3])',
  "redis.call('ZREMRANGEBYSCORE', key, '-inf', now - window)",
  "local count = redis.call('ZCARD', key)",
  'if count >= limit then',
  "  local oldest = redis.call('ZRANGE', key, 0, 0, 'WITHSCORES')",
  '  return {0, math.max(1, tonumber(oldest[2]) + window - now)}',
  'end',
  "redis.call('ZADD', key, now, ARGV[4])",
  "redis.call('PEXPIRE', key, window)",
  'return {1, 0}'
].join('\n');

function createRateLimiter(options = {}) {
  const storeUrl = options.storeUrl ?? process.env.RATE_LIMIT_REDIS_REST_URL ?? '';
  const storeToken = options.storeToken ?? process.env.RATE_LIMIT_REDIS_REST_TOKEN ?? '';
  const requireShared = options.requireShared ?? (
    process.env.NODE_ENV === 'production' || Boolean(process.env.RENDER_EXTERNAL_HOSTNAME)
  );
  const fetchImpl = options.fetchImpl || globalThis.fetch;
  const now = options.now || Date.now;
  const createRequestId = options.createRequestId || randomUUID;
  const localUsage = options.localUsage || new Map();
  const hasPartialSharedConfig = Boolean(storeUrl) !== Boolean(storeToken);
  const hasSharedStore = Boolean(storeUrl && storeToken);
  const validSharedUrl = (() => {
    if (!hasSharedStore) return false;
    try {
      const parsed = new URL(storeUrl);
      return parsed.protocol === 'https:';
    } catch {
      return false;
    }
  })();

  function keyFor(namespace, identity) {
    const digest = createHash('sha256').update(`${namespace}\0${identity}`).digest('hex');
    return `brandguard:rate-limit:${namespace}:${digest}`;
  }

  async function consume(namespace, identity, { limit, windowMs }) {
    if (!namespace || typeof identity !== 'string' || !identity
      || !Number.isSafeInteger(limit) || limit < 1
      || !Number.isSafeInteger(windowMs) || windowMs < 1) {
      return { available: false };
    }

    if (hasPartialSharedConfig || (hasSharedStore && !validSharedUrl)) {
      return { available: false };
    }

    if (hasSharedStore) {
      if (typeof fetchImpl !== 'function') return { available: false };
      try {
        const response = await fetchImpl(storeUrl, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${storeToken}`,
            'Content-Type': 'application/json'
          },
          body: JSON.stringify([
            'EVAL',
            SLIDING_WINDOW_SCRIPT,
            1,
            keyFor(namespace, identity),
            now(),
            windowMs,
            limit,
            createRequestId()
          ]),
          signal: AbortSignal.timeout(options.timeoutMs || 2000),
          redirect: 'error'
        });
        if (!response.ok) return { available: false };
        const payload = await response.json();
        const result = payload && payload.result;
        if (!Array.isArray(result) || result.length !== 2) return { available: false };
        const allowed = Number(result[0]);
        const retryAfterMs = Number(result[1]);
        if (![0, 1].includes(allowed) || !Number.isFinite(retryAfterMs) || retryAfterMs < 0) {
          return { available: false };
        }
        return allowed === 1
          ? { available: true, allowed: true }
          : { available: true, allowed: false, retryAfterSeconds: Math.max(1, Math.ceil(retryAfterMs / 1000)) };
      } catch {
        return { available: false };
      }
    }

    if (requireShared) return { available: false };

    const timestamp = now();
    const localKey = keyFor(namespace, identity);
    const recent = (localUsage.get(localKey) || []).filter(entry => timestamp - entry < windowMs);
    if (recent.length >= limit) {
      localUsage.set(localKey, recent);
      return {
        available: true,
        allowed: false,
        retryAfterSeconds: Math.max(1, Math.ceil((recent[0] + windowMs - timestamp) / 1000))
      };
    }
    recent.push(timestamp);
    localUsage.set(localKey, recent);
    return { available: true, allowed: true };
  }

  return { consume };
}

module.exports = { createRateLimiter };
