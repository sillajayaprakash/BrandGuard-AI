'use strict';

const assert = require('node:assert/strict');
const { createRateLimiter } = require('../lib/rateLimiter.js');

function createRedisRestMock(clock) {
  const entriesByKey = new Map();
  let operations = Promise.resolve();
  const fetchImpl = async (_url, init) => {
    const command = JSON.parse(init.body);
    assert.equal(command[0], 'EVAL');
    assert.match(init.headers.Authorization, /^Bearer\s+.+/);
    assert.equal(command[2], 1);
    const [, , , key, nowValue, windowValue, limitValue, member] = command;
    let result;
    const operation = operations.then(() => {
      const now = Number(nowValue);
      assert.equal(now, clock());
      const windowMs = Number(windowValue);
      const limit = Number(limitValue);
      const recent = (entriesByKey.get(key) || []).filter(entry => entry.score > now - windowMs);
      if (recent.length >= limit) {
        result = [0, Math.max(1, recent[0].score + windowMs - now)];
      } else {
        recent.push({ score: now, member });
        entriesByKey.set(key, recent);
        result = [1, 0];
      }
    });
    operations = operation.catch(() => {});
    await operation;
    return { ok: true, json: async () => ({ result }) };
  };
  return { fetchImpl, entriesByKey };
}

async function runRateLimiterTests() {
  console.log('Running BrandGuard AI Shared Rate Limiter Tests...\n');

  {
    let clock = 0;
    const limiter = createRateLimiter({ now: () => clock, requireShared: false });
    const limits = { limit: 2, windowMs: 1000 };
    assert.equal((await limiter.consume('api', 'user:verified-id', limits)).allowed, true);
    clock = 500;
    assert.equal((await limiter.consume('api', 'user:verified-id', limits)).allowed, true);
    const blocked = await limiter.consume('api', 'user:verified-id', limits);
    assert.equal(blocked.allowed, false);
    assert.equal(blocked.retryAfterSeconds, 1);
    clock = 1000;
    assert.equal((await limiter.consume('api', 'user:verified-id', limits)).allowed, true, 'oldest call expires at the rolling-window boundary');
    assert.equal((await limiter.consume('api', 'user:verified-id', limits)).allowed, false);
    console.log('  [PASS] Local development limits enforce rolling windows and retry time');
  }

  {
    let clock = 100;
    const redis = createRedisRestMock(() => clock);
    const options = {
      storeUrl: 'https://rate-limit-store.example.test',
      storeToken: 'test-only-credential',
      requireShared: true,
      fetchImpl: redis.fetchImpl,
      now: () => clock,
      createRequestId: (() => { let id = 0; return () => `request-${++id}`; })()
    };
    const firstInstance = createRateLimiter(options);
    const limits = { limit: 3, windowMs: 5000 };
    const concurrent = await Promise.all(Array.from({ length: 12 }, () =>
      firstInstance.consume('gemini', 'user:verified-id', limits)));
    assert.equal(concurrent.filter(result => result.allowed).length, 3);
    assert.equal(concurrent.filter(result => !result.allowed).length, 9);
    console.log('  [PASS] Atomic shared-store checks enforce limits under concurrent requests');

    const restartedInstance = createRateLimiter(options);
    const afterRestart = await restartedInstance.consume('gemini', 'user:verified-id', limits);
    assert.equal(afterRestart.allowed, false, 'new application instance observes the existing shared quota');
    const differentAccount = await restartedInstance.consume('gemini', 'user:another-verified-id', limits);
    assert.equal(differentAccount.allowed, true);
    const separateNamespace = await restartedInstance.consume('api-mutation', 'user:verified-id', limits);
    assert.equal(separateNamespace.allowed, true);
    clock = 5100;
    assert.equal((await restartedInstance.consume('gemini', 'user:verified-id', limits)).allowed, true);
    console.log('  [PASS] Shared limits survive limiter recreation and isolate account and namespace keys');
  }

  {
    const limits = { limit: 1, windowMs: 1000 };
    const noStore = createRateLimiter({ requireShared: true, now: () => 0 });
    assert.deepEqual(await noStore.consume('api', 'user:id', limits), { available: false });

    const partialConfig = createRateLimiter({
      storeUrl: 'https://rate-limit-store.example.test',
      requireShared: false,
      now: () => 0
    });
    assert.deepEqual(await partialConfig.consume('api', 'user:id', limits), { available: false });

    const failedStore = createRateLimiter({
      storeUrl: 'https://rate-limit-store.example.test',
      storeToken: 'test-only-credential',
      requireShared: true,
      fetchImpl: async () => ({ ok: false }),
      now: () => 0
    });
    assert.deepEqual(await failedStore.consume('api', 'user:id', limits), { available: false });

    const throwingStore = createRateLimiter({
      storeUrl: 'https://rate-limit-store.example.test',
      storeToken: 'test-only-credential',
      requireShared: true,
      fetchImpl: async () => { throw new Error('private network failure'); },
      now: () => 0
    });
    assert.deepEqual(await throwingStore.consume('api', 'user:id', limits), { available: false });
    console.log('  [PASS] Missing or failed shared storage fails closed without exposing details');
  }

  console.log('\nShared Rate Limiter Test Results: 3 passed, 0 failed.\n');
}

if (require.main === module) runRateLimiterTests().catch(error => {
  console.error(error.stack || error.message);
  process.exitCode = 1;
});

module.exports = { runRateLimiterTests };
