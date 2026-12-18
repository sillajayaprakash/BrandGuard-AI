'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

function createRulesManager({ apiFetch, errors = [] }) {
  const storage = new Map();
  const root = {
    window: {
      PRESETS: { apexTech: { name: 'Default', forbiddenPhrases: [], unsupportedClaims: [], preferredPhrases: [] } },
      BrandGuardAuth: { apiFetch }
    },
    localStorage: {
      getItem: key => storage.get(key) || null,
      setItem: (key, value) => storage.set(key, value)
    },
    console: { warn() {}, error: (...args) => errors.push(args) },
    Date,
    JSON,
    Promise,
    Map,
    Set,
    encodeURIComponent
  };
  vm.runInNewContext(fs.readFileSync(require.resolve('../public/js/rulesManager.js'), 'utf8'), root);
  return { manager: root.window.BrandRulesManager, storage };
}

async function runRulesManagerTests() {
  console.log('Running BrandGuard AI Brand Rules Manager Tests...\n');

  {
    let getCount = 0;
    let postCount = 0;
    const { manager } = createRulesManager({ apiFetch: async (url, options = {}) => {
      if (options.method === 'POST') postCount++;
      else getCount++;
      return { ok: true, status: 200, json: async () => ({ rules: null }) };
    } });
    await manager.init('apexTech', 'same-user');
    await manager.init('apexTech', 'same-user');
    assert.equal(getCount, 1, 'same user and preset should initialize only once');
    assert.equal(postCount, 0, 'initialization must not persist rules');
    console.log('  [PASS] Initialization is read-only and deduplicated for the same user and preset');
  }

  {
    const errors = [];
    const { manager } = createRulesManager({ errors, apiFetch: async (url, options = {}) => {
      if (options.method === 'POST') {
        return { ok: false, status: 503, json: async () => ({ error: 'Brand rules storage is temporarily unavailable.' }) };
      }
      return { ok: true, status: 200, json: async () => ({ rules: null }) };
    } });
    await manager.init('apexTech', 'same-user');
    manager.addForbiddenPhrase('never claim', 'warning');
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(errors.length, 1);
    assert.match(errors[0][0], /server persistence failed \(HTTP 503\)/);
    assert.match(errors[0][0], /storage is temporarily unavailable/i);
    console.log('  [PASS] Failed persistence responses produce a meaningful error log');
  }

  console.log('\nBrand Rules Manager Test Results: 2 passed, 0 failed.\n');
}

if (require.main === module) runRulesManagerTests().catch(error => {
  console.error(error.stack || error.message);
  process.exitCode = 1;
});

module.exports = { runRulesManagerTests };
