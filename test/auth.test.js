const assert = require('node:assert/strict');
const http = require('node:http');
const { createSupabaseAuth } = require('../lib/auth.js');
const browserAuthApi = require('../public/js/auth.js');
const checker = require('../lib/checker.js');
const visualChecker = require('../lib/visualChecker.js');
const geminiChecker = require('../lib/geminiChecker.js');

function run(name, test) {
  return Promise.resolve().then(test).then(() => {
    console.log(`  ✔ [PASS] ${name}`);
  }, error => {
    console.error(`  ✖ [FAIL] ${name}`);
    console.error(`     ${error.stack || error.message}`);
    process.exitCode = 1;
  });
}

class MockResponse {
  constructor(status, value) {
    this.status = status;
    this.ok = status >= 200 && status < 300;
    this.value = value;
  }

  async json() {
    return this.value;
  }
}

async function requestJson(url, options = {}) {
  const body = options.body;
  return new Promise((resolve, reject) => {
    const request = http.request(url, {
      method: options.method || 'GET',
      headers: options.headers || {}
    }, response => {
      let result = '';
      response.setEncoding('utf8');
      response.on('data', chunk => { result += chunk; });
      response.on('end', () => {
        let data = null;
        try { data = result ? JSON.parse(result) : null; } catch {}
        resolve({ status: response.statusCode, headers: response.headers, data });
      });
    });
    request.on('error', reject);
    if (body) request.write(body);
    request.end();
  });
}

function requestChunks(url, chunks, headers = {}) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const request = http.request(url, { method: 'POST', headers }, response => {
      let result = '';
      response.setEncoding('utf8');
      response.on('data', chunk => { result += chunk; });
      response.on('end', () => {
        settled = true;
        let data = null;
        try { data = result ? JSON.parse(result) : null; } catch {}
        resolve({ status: response.statusCode, headers: response.headers, data });
      });
    });
    request.on('error', error => {
      if (!settled) reject(error);
    });
    for (const chunk of chunks) request.write(chunk);
    request.end();
  });
}

async function runBrowserAuthTests() {
  const calls = [];
  const authStateCallbacks = [];
  const currentSession = { access_token: 'test-access-token', user: { email: 'browser@example.test' } };
  const authClient = {
    auth: {
      getSession: async () => ({ data: { session: currentSession }, error: null }),
      getUser: async () => ({ data: { user: currentSession.user }, error: null }),
      signUp: async credentials => {
        calls.push(['signUp', credentials]);
        return { data: { user: { email: credentials.email }, session: null }, error: null };
      },
      signInWithPassword: async credentials => {
        calls.push(['signInWithPassword', credentials]);
        return { data: { user: currentSession.user, session: currentSession }, error: null };
      },
      signOut: async options => {
        calls.push(['signOut', options]);
        return { error: null };
      },
      onAuthStateChange: callback => {
        authStateCallbacks.push(callback);
        return { data: { subscription: { unsubscribe() {} } } };
      }
    }
  };
  const sessionStorage = {};
  let clientOptions;
  const sdk = { createClient: (url, key, options) => {
    calls.push(['createClient', url, key]);
    clientOptions = options;
    return authClient;
  } };
  const fetchCalls = [];
  const root = {
    location: { origin: 'http://localhost:3000' },
    sessionStorage,
    Headers,
    fetch: async (path, options = {}) => {
      fetchCalls.push({ path, options });
      if (path === '/api/auth/config') {
        return new MockResponse(200, { supabaseUrl: 'https://project.example.test', publishableKey: 'sb_publishable_test' });
      }
      if (path === '/api/auth/me') {
        return new MockResponse(200, { user: { id: 'verified-browser-user', email: 'browser@example.test' } });
      }
      return new MockResponse(200, { success: true });
    }
  };
  const controller = browserAuthApi.createController({ root, sdk, fetchImpl: root.fetch });
  const restored = await controller.initialize();
  assert.equal(restored.user.id, 'verified-browser-user');
  assert.equal(clientOptions.auth.autoRefreshToken, true);
  assert.equal(clientOptions.auth.flowType, 'pkce');
  assert.equal(clientOptions.auth.storage, sessionStorage);

  const registration = await controller.signUp('new@example.test', 'not-a-real-password');
  assert.equal(registration.session, null);
  const signupCall = calls.find(call => call[0] === 'signUp')[1];
  assert.equal(signupCall.email, 'new@example.test');
  assert.equal(signupCall.options.emailRedirectTo, root.location.origin);
  assert.equal(Object.hasOwn(signupCall, 'role'), false);
  assert.equal(Object.hasOwn(signupCall, 'user_metadata'), false);

  await controller.signIn('browser@example.test', 'not-a-real-password');
  const response = await controller.apiFetch('/api/private');
  assert.equal(response.ok, true);
  assert.equal(fetchCalls.at(-1).options.headers.get('Authorization'), 'Bearer test-access-token');
  await controller.signOut();
  assert.deepEqual(calls.find(call => call[0] === 'signOut')[1], { scope: 'local' });
  controller.onAuthStateChange(() => {});
  assert.equal(authStateCallbacks.length, 1);
}

async function runServerRouteTests() {
  const savedEnv = {
    PORT: process.env.PORT,
    NODE_ENV: process.env.NODE_ENV,
    APP_ORIGIN: process.env.APP_ORIGIN,
    SUPABASE_URL: process.env.SUPABASE_URL,
    SUPABASE_ANON_KEY: process.env.SUPABASE_ANON_KEY,
    SUPABASE_SERVICE_ROLE_KEY: process.env.SUPABASE_SERVICE_ROLE_KEY,
    GEMINI_API_KEY: process.env.GEMINI_API_KEY,
    GEMINI_MAX_INPUT_CHARS: process.env.GEMINI_MAX_INPUT_CHARS,
    GEMINI_USER_REQUEST_LIMIT: process.env.GEMINI_USER_REQUEST_LIMIT,
    GEMINI_USER_WINDOW_MS: process.env.GEMINI_USER_WINDOW_MS,
    RATE_LIMIT_REDIS_REST_URL: process.env.RATE_LIMIT_REDIS_REST_URL,
    RATE_LIMIT_REDIS_REST_TOKEN: process.env.RATE_LIMIT_REDIS_REST_TOKEN,
    RENDER_EXTERNAL_HOSTNAME: process.env.RENDER_EXTERNAL_HOSTNAME
  };
  const originalFetch = global.fetch;
  const originalConsoleError = console.error;
  const originalAnalyzeContent = checker.analyzeContent;
  const originalVisualAnalyzer = visualChecker.analyzeVisual;
  const originalGeminiAnalyzer = geminiChecker.analyzeWithGemini;
  const apiErrorLogs = [];
  console.error = (...args) => apiErrorLogs.push(args.map(value => String(value)).join(' '));
  let visualProcessorCalls = 0;
  let processedVisualHtml = null;
  let geminiProcessorCalls = 0;
  visualChecker.analyzeVisual = async ({ html }) => {
    visualProcessorCalls++;
    processedVisualHtml = html;
    return { success: true, visualFindings: [], a11yFindings: [], score: 100, status: 'compliant' };
  };
  geminiChecker.analyzeWithGemini = async () => {
    geminiProcessorCalls++;
    return { success: true, score: 95, findings: [] };
  };
  process.env.PORT = '0';
  process.env.NODE_ENV = 'test';
  process.env.APP_ORIGIN = '';
  process.env.SUPABASE_URL = 'https://auth-project.example.test';
  process.env.SUPABASE_ANON_KEY = 'sb_publishable_test_only';
  process.env.SUPABASE_SERVICE_ROLE_KEY = 'server-only-test-credential';
  process.env.GEMINI_API_KEY = 'gemini-test-credential';
  process.env.GEMINI_MAX_INPUT_CHARS = '20000';
  process.env.GEMINI_USER_REQUEST_LIMIT = '2';
  process.env.GEMINI_USER_WINDOW_MS = '60000';
  delete process.env.RATE_LIMIT_REDIS_REST_URL;
  delete process.env.RATE_LIMIT_REDIS_REST_TOKEN;
  delete process.env.RENDER_EXTERNAL_HOSTNAME;
  const roleRows = new Map([
    ['verified-user-1', 'user'],
    ['verified-user-2', 'reviewer'],
    ['verified-admin-1', 'admin'],
    ['88888888-8888-4888-8888-888888888888', 'reviewer']
  ]);
  const revisionRows = [];
  const brandRuleRows = new Map();
  let databaseWriteCount = 0;
  let failRevisionQueries = false;
  let ignoreRevisionDeletes = false;
  let failRoleLookup = false;

  global.fetch = async (input, init = {}) => {
    const requestUrl = String(input);
    if (requestUrl.startsWith(`${process.env.SUPABASE_URL}/rest/v1/brandguard_rules`)) {
      const request = new URL(requestUrl);
      const ownerId = (request.searchParams.get('owner_id') || '').replace(/^eq\./, '');
      const presetId = (request.searchParams.get('preset_id') || '').replace(/^eq\./, '');
      const key = `${ownerId}:${presetId}`;
      if ((init.method || 'GET') === 'GET') {
        const row = brandRuleRows.get(key);
        return new Response(JSON.stringify(row ? [{ rules: row.rules, updated_at: row.updated_at }] : []), { status: 200 });
      }
      if ((init.method || 'GET') === 'POST') {
        databaseWriteCount++;
        const inputRow = JSON.parse(init.body);
        const row = { ...inputRow, updated_at: new Date().toISOString() };
        brandRuleRows.set(`${row.owner_id}:${row.preset_id}`, row);
        return new Response(JSON.stringify({ rules: row.rules, updated_at: row.updated_at }), { status: 200 });
      }
    }
    if (requestUrl.startsWith(`${process.env.SUPABASE_URL}/rest/v1/brandguard_revisions`)) {
      if (failRevisionQueries) return new Response(JSON.stringify({
        message: 'mock revision failure Bearer bearer-canary password=password-canary api_key=api-key-canary submitted-content-canary'
      }), { status: 500 });
      const request = new URL(requestUrl);
      const method = init.method || 'GET';
      const ownerFilter = request.searchParams.get('owner_id');
      const idFilter = request.searchParams.get('id');
      let matching = revisionRows.filter(row => (!ownerFilter || ownerFilter === `eq.${row.owner_id}`) && (!idFilter || idFilter === `eq.${row.id}`));
      if (method === 'HEAD') return new Response(null, { status: 200, headers: { 'Content-Range': `0-${matching.length - 1}/${matching.length}` } });
      if (method === 'GET') return new Response(JSON.stringify(matching), { status: 200, headers: { 'Content-Type': 'application/json' } });
      if (method === 'POST') {
        databaseWriteCount++;
        const now = new Date().toISOString();
        const row = { id: `aaaaaaaa-aaaa-4aaa-8aaa-${String(revisionRows.length + 1).padStart(12, '0')}`, created_at: now, reviewed_by: null, reviewed_at: null, ...JSON.parse(init.body) };
        revisionRows.unshift(row);
        return new Response(JSON.stringify(row), { status: 201, headers: { 'Content-Type': 'application/json' } });
      }
      if (method === 'PATCH') {
        databaseWriteCount++;
        const row = matching.find(item => !request.searchParams.get('status') || item.status === 'draft');
        if (!row) return new Response('[]', { status: 200, headers: { 'Content-Type': 'application/json' } });
        Object.assign(row, JSON.parse(init.body));
        return new Response(JSON.stringify(row), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (method === 'DELETE') {
        databaseWriteCount++;
        const deletedRows = [];
        if (!ignoreRevisionDeletes) {
          for (let i = revisionRows.length - 1; i >= 0; i--) {
            if (revisionRows[i].owner_id === ownerFilter.replace(/^eq\./, '')) deletedRows.push(...revisionRows.splice(i, 1));
          }
        }
        return new Response(JSON.stringify(deletedRows.map(row => ({ id: row.id }))), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
    }
    if (requestUrl.startsWith(`${process.env.SUPABASE_URL}/auth/v1/user`)) {
      const headers = new Headers(init.headers || {});
      const token = (headers.get('Authorization') || '').replace(/^Bearer\s+/i, '');
      if (token === 'verified-user-token') {
        return new Response(JSON.stringify({ id: 'verified-user-1', email: 'verified@example.test' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' }
        });
      }
      if (token === 'other-user-token') {
        return new Response(JSON.stringify({ id: 'verified-user-2', email: 'other@example.test' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' }
        });
      }
      if (token === 'reviewer-token') {
        return new Response(JSON.stringify({ id: 'verified-user-2', email: 'reviewer@example.test' }), { status: 200 });
      }
      if (token === 'admin-token') {
        return new Response(JSON.stringify({ id: 'verified-admin-1', email: 'admin@example.test' }), { status: 200 });
      }
      if (token === 'second-reviewer-token') {
        return new Response(JSON.stringify({ id: '88888888-8888-4888-8888-888888888888', email: 'reviewer2@example.test' }), { status: 200 });
      }
      if (token === 'missing-role-token') {
        return new Response(JSON.stringify({ id: 'verified-no-role', email: 'new-user@example.test' }), { status: 200 });
      }
      return new Response(JSON.stringify({ message: 'invalid token' }), {
        status: 401,
        headers: { 'Content-Type': 'application/json' }
      });
    }
    if (requestUrl.startsWith(`${process.env.SUPABASE_URL}/rest/v1/brandguard_user_roles`)) {
      const request = new URL(requestUrl);
      const method = init.method || 'GET';
      if (failRoleLookup) return new Response(JSON.stringify({ message: 'mock role lookup failure' }), { status: 500 });
      if (method === 'GET' && request.searchParams.get('select') === 'user_id,role') {
        const filter = request.searchParams.get('user_id') || '';
        const ids = filter.startsWith('in.(') ? filter.slice(4, -1).split(',') : null;
        return new Response(JSON.stringify([...roleRows]
          .filter(([user_id]) => !ids || ids.includes(user_id))
          .map(([user_id, role]) => ({ user_id, role }))), { status: 200 });
      }
      if (method === 'GET' && request.searchParams.get('select') === 'user_id') {
        return new Response(JSON.stringify([...roleRows].filter(([, role]) => role === 'admin').map(([user_id]) => ({ user_id }))), { status: 200 });
      }
      if (method === 'GET') {
        const userId = (request.searchParams.get('user_id') || '').replace(/^eq\./, '');
        const role = roleRows.get(userId);
        if (!role) return new Response(JSON.stringify([]), { status: 200 });
        return new Response(JSON.stringify({ role }), { status: 200 });
      }
      if (method === 'POST') {
        databaseWriteCount++;
        const row = JSON.parse(init.body);
        roleRows.set(row.user_id, row.role);
        return new Response(JSON.stringify({ ...row, created_at: new Date().toISOString(), updated_at: new Date().toISOString() }), { status: 201 });
      }
    }
    if (requestUrl.startsWith(`${process.env.SUPABASE_URL}/rest/v1/rpc/brandguard_assign_user_role`)) {
      databaseWriteCount++;
      const args = JSON.parse(init.body);
      const currentRole = roleRows.get(args.p_user_id);
      const admins = [...roleRows].filter(([, role]) => role === 'admin');
      if (currentRole === 'admin' && args.p_role !== 'admin' && admins.length <= 1) {
        return new Response(JSON.stringify({ code: 'P0001', message: 'LAST_ADMIN' }), { status: 400 });
      }
      roleRows.set(args.p_user_id, args.p_role);
      return new Response(JSON.stringify({
        user_id: args.p_user_id,
        role: args.p_role,
        assigned_by: args.p_assigned_by,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString()
      }), { status: 200 });
    }
    if (requestUrl.startsWith(`${process.env.SUPABASE_URL}/auth/v1/admin/users`)) {
      const request = new URL(requestUrl);
      if (request.searchParams.has('page')) {
        const page = Number(request.searchParams.get('page') || 1);
        const perPage = Number(request.searchParams.get('per_page') || 50);
        const users = [
          { id: 'verified-user-1', email: 'verified@example.test' },
          { id: 'verified-user-2', email: 'reviewer@example.test' },
          { id: 'verified-admin-1', email: 'admin@example.test' },
          { id: '88888888-8888-4888-8888-888888888888', email: 'reviewer2@example.test' }
        ];
        return new Response(JSON.stringify({ users: users.slice((page - 1) * perPage, page * perPage) }), { status: 200 });
      }
      const targetId = request.pathname.split('/').at(-1);
      return new Response(JSON.stringify({ user: { id: targetId, email: `${targetId}@example.test` } }), { status: 200 });
    }
    return originalFetch(input, init);
  };

  let server;
  try {
    server = require('../server.js');
    if (!server.listening) await new Promise(resolve => server.once('listening', resolve));
    const address = server.address();
    const baseUrl = `http://127.0.0.1:${address.port}`;
    process.env.APP_ORIGIN = baseUrl;

    const geminiUrl = `${baseUrl}/api/ai-check`;
    const geminiBody = text => JSON.stringify({ text, userId: 'client-selected-account' });
    const unauthenticatedGemini = await requestJson(geminiUrl, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: geminiBody('Valid marketing content.')
    });
    assert.equal(unauthenticatedGemini.status, 401);
    assert.equal(geminiProcessorCalls, 0, 'unauthenticated request must not invoke Gemini');

    const oversizedGemini = await requestJson(geminiUrl, {
      method: 'POST',
      headers: { Authorization: 'Bearer verified-user-token', 'Content-Type': 'application/json' },
      body: geminiBody('x'.repeat(20_001))
    });
    assert.equal(oversizedGemini.status, 413);
    assert.equal(geminiProcessorCalls, 0, 'oversized request must not invoke Gemini');

    const chunkedOversizedBody = JSON.stringify({ text: 'z'.repeat(5 * 1024 * 1024) });
    const chunkedOversizedGemini = await requestChunks(geminiUrl, [
      chunkedOversizedBody.slice(0, 2 * 1024 * 1024),
      chunkedOversizedBody.slice(2 * 1024 * 1024, 4 * 1024 * 1024),
      chunkedOversizedBody.slice(4 * 1024 * 1024)
    ], {
      Authorization: 'Bearer verified-user-token',
      'Content-Type': 'application/json',
      'Transfer-Encoding': 'chunked'
    });
    assert.equal(chunkedOversizedGemini.status, 413);
    assert.equal(geminiProcessorCalls, 0, 'chunked oversized request must not invoke Gemini');

    const malformedGemini = await requestJson(geminiUrl, {
      method: 'POST',
      headers: { Authorization: 'Bearer verified-user-token', 'Content-Type': 'application/json' },
      body: '{'
    });
    assert.equal(malformedGemini.status, 400);
    assert.equal(geminiProcessorCalls, 0);

    const validGeminiRequest = () => requestJson(geminiUrl, {
      method: 'POST',
      headers: { Authorization: 'Bearer verified-user-token', 'Content-Type': 'application/json' },
      body: geminiBody('A reasonable amount of marketing content.')
    });
    const validGeminiOne = await validGeminiRequest();
    const validGeminiTwo = await validGeminiRequest();
    assert.equal(validGeminiOne.status, 200);
    assert.equal(validGeminiTwo.status, 200);
    assert.equal(geminiProcessorCalls, 2);

    const limitedGemini = await validGeminiRequest();
    assert.equal(limitedGemini.status, 429);
    assert.equal(limitedGemini.data.code, 'GEMINI_USAGE_LIMIT');
    assert.ok(Number(limitedGemini.headers['retry-after']) > 0);
    assert.equal(geminiProcessorCalls, 2, 'limited request must not invoke Gemini');

    const otherAccountGemini = await requestJson(geminiUrl, {
      method: 'POST',
      headers: { Authorization: 'Bearer other-user-token', 'Content-Type': 'application/json' },
      body: geminiBody('A separate verified account request.')
    });
    assert.equal(otherAccountGemini.status, 200, 'usage bucket must be keyed to verified identity, not body userId');
    assert.equal(geminiProcessorCalls, 3);

    const visualBoundary = 'brandguard-test-boundary';
    const makeVisualBody = (html, close = true) => [
      `--${visualBoundary}\r\nContent-Disposition: form-data; name="html"\r\nContent-Type: text/plain; charset=utf-8\r\n\r\n${html}\r\n`,
      `--${visualBoundary}\r\nContent-Disposition: form-data; name="preset"\r\n\r\napexTech\r\n`,
      close ? `--${visualBoundary}--\r\n` : ''
    ].join('');
    const visualHeaders = {
      Authorization: 'Bearer verified-user-token',
      'Content-Type': `multipart/form-data; boundary=${visualBoundary}`
    };
    const validVisualHtml = `<main>${'v'.repeat(visualChecker.MAX_HTML_CHARS - 13)}</main>`;
    const validVisualBody = makeVisualBody(validVisualHtml);
    const validVisual = await requestJson(`${baseUrl}/api/visual-check`, {
      method: 'POST', headers: visualHeaders, body: validVisualBody
    });
    assert.equal(validVisual.status, 200);
    assert.equal(visualProcessorCalls, 1);
    assert.equal(processedVisualHtml, validVisualHtml);

    const overLimitVisualBody = makeVisualBody('x'.repeat(220_000));
    const overLimitVisual = await requestJson(`${baseUrl}/api/visual-check`, {
      method: 'POST', headers: visualHeaders, body: overLimitVisualBody
    });
    assert.equal(overLimitVisual.status, 413);
    assert.equal(visualProcessorCalls, 1, 'oversized request must not reach the visual processor');

    const chunkedVisualBody = makeVisualBody('y'.repeat(220_000));
    const chunkedVisual = await requestChunks(`${baseUrl}/api/visual-check`, [
      chunkedVisualBody.slice(0, 80_000),
      chunkedVisualBody.slice(80_000, 160_000),
      chunkedVisualBody.slice(160_000)
    ], { ...visualHeaders, 'Transfer-Encoding': 'chunked' });
    assert.equal(chunkedVisual.status, 413);
    assert.equal(visualProcessorCalls, 1, 'chunked oversized request must not reach the visual processor');

    const malformedVisual = await requestJson(`${baseUrl}/api/visual-check`, {
      method: 'POST', headers: visualHeaders,
      body: makeVisualBody('<main>missing closing multipart delimiter', false)
    });
    assert.equal(malformedVisual.status, 400);
    assert.equal(malformedVisual.data.code, 'MALFORMED_MULTIPART');
    assert.equal(visualProcessorCalls, 1, 'malformed multipart request must not reach the visual processor');

    const health = await requestJson(`${baseUrl}/api/health`);
    assert.equal(health.status, 200);
    assert.match(health.headers['x-request-id'], /^[0-9a-f-]{36}$/i);

    const config = await requestJson(`${baseUrl}/api/auth/config`);
    assert.equal(config.status, 200);
    assert.match(config.headers['x-request-id'], /^[0-9a-f-]{36}$/i);
    assert.notEqual(config.headers['x-request-id'], health.headers['x-request-id']);
    assert.deepEqual(Object.keys(config.data).sort(), ['publishableKey', 'supabaseUrl']);

    const sdkBundle = await requestJson(`${baseUrl}/vendor/supabase-2.110.0.js`);
    assert.equal(sdkBundle.status, 200);

    const traversalAttempts = [
      '/%2e%2e/.env',
      '/%2e%2e%2f.env',
      '/..%2f.env',
      '/.env'
    ];
    for (const attemptedPath of traversalAttempts) {
      const traversal = await requestJson(`${baseUrl}${attemptedPath}`);
      assert.notEqual(traversal.status, 200);
      assert.doesNotMatch(traversal.data?.error || '', /SUPABASE|SECRET|KEY/i);
    }

    const missingCheck = await requestJson(`${baseUrl}/api/check`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}'
    });
    assert.equal(missingCheck.status, 401);
    assert.match(missingCheck.headers['x-request-id'], /^[0-9a-f-]{36}$/i);
    const missingRevisions = await requestJson(`${baseUrl}/api/revisions`);
    assert.equal(missingRevisions.status, 401);
    const missingAdmin = await requestJson(`${baseUrl}/api/admin/users`);
    assert.equal(missingAdmin.status, 401);

    const invalidUser = await requestJson(`${baseUrl}/api/auth/me`, {
      headers: { Authorization: 'Bearer invalid-token' }
    });
    assert.equal(invalidUser.status, 401);

    const me = await requestJson(`${baseUrl}/api/auth/me`, {
      headers: { Authorization: 'Bearer verified-user-token' }
    });
    assert.equal(me.status, 200);
    assert.deepEqual(me.data.user, { id: 'verified-user-1', email: 'verified@example.test' });
    assert.equal(me.data.role, 'user');

    const noRole = await requestJson(`${baseUrl}/api/auth/me`, {
      headers: { Authorization: 'Bearer missing-role-token' }
    });
    assert.equal(noRole.status, 200);
    assert.equal(noRole.data.role, 'user');

    const userAudit = await requestJson(`${baseUrl}/api/check`, {
      method: 'POST',
      headers: { Authorization: 'Bearer verified-user-token', 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'A normal draft for audit.' })
    });
    assert.equal(userAudit.status, 200);

    const validBrandRules = {
      name: 'Test brand',
      forbiddenPhrases: [{ id: 'rule-1', phrase: 'guaranteed', severity: 'warning' }],
      preferredPhrases: [{ id: 'rule-2', phrase: 'fast', preferred: 'quick' }]
    };
    const savedBrandRules = await requestJson(`${baseUrl}/api/brand-rules`, {
      method: 'POST',
      headers: { Authorization: 'Bearer verified-user-token', 'Content-Type': 'application/json' },
      body: JSON.stringify({ presetId: 'apexTech', rules: validBrandRules })
    });
    assert.equal(savedBrandRules.status, 200);
    assert.deepEqual(savedBrandRules.data.rules, validBrandRules);
    assert.equal(brandRuleRows.has('verified-user-1:apexTech'), true);

    const invalidBrandRules = await requestJson(`${baseUrl}/api/brand-rules`, {
      method: 'POST',
      headers: { Authorization: 'Bearer verified-user-token', 'Content-Type': 'application/json' },
      body: JSON.stringify({ presetId: 'apexTech', rules: { forbiddenPhrases: 'must be an array' } })
    });
    assert.equal(invalidBrandRules.status, 400);
    assert.match(invalidBrandRules.data.error, /invalid fields/i);

    const userApproval = await requestJson(`${baseUrl}/api/revisions`, {
      method: 'POST',
      headers: { Authorization: 'Bearer verified-user-token', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        userId: 'attacker-user',
        author: 'Impersonator',
        role: 'admin',
        title: 'Approved by Impersonator',
        status: 'approved',
        content: 'Reviewed text',
        notes: 'Looks good'
      })
    });
    assert.equal(userApproval.status, 403);

    const draftRevision = await requestJson(`${baseUrl}/api/revisions`, {
      method: 'POST',
      headers: { Authorization: 'Bearer verified-user-token', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        author: 'Impersonator', email: 'attacker@example.test', ownerId: 'attacker-id', role: 'admin',
        status: 'draft', content: 'Draft text'
      })
    });
    assert.equal(draftRevision.status, 201);
    assert.equal(draftRevision.data.revision.author, 'verified@example.test');
    assert.equal(draftRevision.data.revision.ownerId, 'verified-user-1');
    assert.equal(Object.hasOwn(draftRevision.data.revision, 'role'), false);

    const ownDrafts = await requestJson(`${baseUrl}/api/revisions`, { headers: { Authorization: 'Bearer verified-user-token' } });
    assert.equal(ownDrafts.data.revisions.some(item => item.id === draftRevision.data.revision.id), true);
    failRevisionQueries = true;
    const revisionStorageFailure = await requestJson(`${baseUrl}/api/revisions`, { headers: { Authorization: 'Bearer verified-user-token' } });
    failRevisionQueries = false;
    assert.equal(revisionStorageFailure.status, 503);
    const storageLog = JSON.parse(apiErrorLogs.at(-1));
    assert.deepEqual(storageLog, {
      event: 'api_error',
      requestId: revisionStorageFailure.headers['x-request-id'],
      method: 'GET',
      route: '/api/revisions',
      statusCode: 503,
      errorCode: 'REVISION_STORE_UNAVAILABLE',
      errorType: 'Error'
    });
    assert.doesNotMatch(apiErrorLogs.join('\n'), /bearer-canary|password-canary|api-key-canary|submitted-content-canary/i);
    const deniedReview = await requestJson(`${baseUrl}/api/revisions`, {
      method: 'POST', headers: { Authorization: 'Bearer verified-user-token', 'Content-Type': 'application/json' },
      body: JSON.stringify({ revisionId: draftRevision.data.revision.id, status: 'approved' })
    });
    assert.equal(deniedReview.status, 403);

    const anotherUsersDraft = await requestJson(`${baseUrl}/api/revisions`, {
      method: 'POST',
      headers: { Authorization: 'Bearer other-user-token', 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: 'draft', content: 'Another user\'s draft' })
    });
    assert.equal(anotherUsersDraft.status, 201);
    const targetRevision = revisionRows.find(row => row.id === anotherUsersDraft.data.revision.id);
    const targetBeforeDeniedReview = { ownerId: targetRevision.owner_id, status: targetRevision.status };
    const writesBeforeDeniedReview = databaseWriteCount;
    const deniedChangesRequested = await requestJson(`${baseUrl}/api/revisions`, {
      method: 'POST',
      headers: { Authorization: 'Bearer verified-user-token', 'Content-Type': 'application/json' },
      body: JSON.stringify({ revisionId: targetRevision.id, status: 'changes_requested', notes: 'Please revise.' })
    });
    assert.equal(deniedChangesRequested.status, 403);
    assert.equal(targetRevision.status, targetBeforeDeniedReview.status);
    assert.equal(targetRevision.owner_id, targetBeforeDeniedReview.ownerId);
    assert.equal(databaseWriteCount, writesBeforeDeniedReview);
    console.log('  ✔ [PASS] Normal users cannot request changes on another user\'s revision or write to the database');

    const deniedDraftWrite = await requestJson(`${baseUrl}/api/revisions`, {
      method: 'POST', headers: { Authorization: 'Bearer verified-user-token', 'Content-Type': 'application/json' },
      body: JSON.stringify({ revisionId: draftRevision.data.revision.id, status: 'draft', content: 'Attacker edit' })
    });
    assert.equal(deniedDraftWrite.status, 403);
    const otherOwnerDraft = await requestJson(`${baseUrl}/api/revisions`, {
      method: 'POST', headers: { Authorization: 'Bearer missing-role-token', 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: 'Private other user draft' })
    });
    assert.equal(otherOwnerDraft.status, 201);

    const invalidStatus = await requestJson(`${baseUrl}/api/revisions`, {
      method: 'POST',
      headers: { Authorization: 'Bearer verified-user-token', 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: 'super-admin-approved' })
    });
    assert.equal(invalidStatus.status, 403);

    const reviewerMe = await requestJson(`${baseUrl}/api/auth/me`, { headers: { Authorization: 'Bearer reviewer-token' } });
    assert.equal(reviewerMe.data.role, 'reviewer');
    const reviewerApproval = await requestJson(`${baseUrl}/api/revisions`, {
      method: 'POST',
      headers: { Authorization: 'Bearer reviewer-token', 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: 'approved', author: 'Spoofed Name', email: 'spoofed@example.test', role: 'admin' })
    });
    assert.equal(reviewerApproval.status, 400, 'review decisions must target an existing revision');

    const reviewerDrafts = await requestJson(`${baseUrl}/api/revisions`, { headers: { Authorization: 'Bearer reviewer-token' } });
    assert.equal(reviewerDrafts.data.revisions.some(item => item.id === draftRevision.data.revision.id), true);
    const reviewedDraft = await requestJson(`${baseUrl}/api/revisions`, {
      method: 'POST', headers: { Authorization: 'Bearer reviewer-token', 'Content-Type': 'application/json' },
      body: JSON.stringify({ revisionId: draftRevision.data.revision.id, status: 'changes_requested', notes: 'Please revise.' })
    });
    assert.equal(reviewedDraft.status, 200);
    assert.equal(reviewedDraft.data.revision.ownerId, 'verified-user-1');
    assert.equal(reviewedDraft.data.revision.reviewedBy, 'verified-user-2');
    assert.equal(reviewedDraft.data.revision.status, 'changes_requested');
    const adminSharedDrafts = await requestJson(`${baseUrl}/api/revisions`, { headers: { Authorization: 'Bearer admin-token' } });
    assert.equal(adminSharedDrafts.data.revisions.some(item => item.id === reviewedDraft.data.revision.id), true);
    const ownHistoryDelete = await requestJson(`${baseUrl}/api/revisions`, {
      method: 'DELETE', headers: { Authorization: 'Bearer verified-user-token' }
    });
    assert.equal(ownHistoryDelete.status, 200);
    assert.equal(revisionRows.some(item => item.owner_id === 'verified-user-1'), false);
    assert.equal(revisionRows.some(item => item.id === otherOwnerDraft.data.revision.id), true);
    const ownerHistoryAfterDelete = await requestJson(`${baseUrl}/api/revisions`, { headers: { Authorization: 'Bearer verified-user-token' } });
    const otherHistoryAfterDelete = await requestJson(`${baseUrl}/api/revisions`, { headers: { Authorization: 'Bearer missing-role-token' } });
    assert.equal(ownerHistoryAfterDelete.data.revisions.length, 0);
    assert.equal(otherHistoryAfterDelete.data.revisions.some(item => item.id === otherOwnerDraft.data.revision.id), true);
    ignoreRevisionDeletes = true;
    const unconfirmedDelete = await requestJson(`${baseUrl}/api/revisions`, {
      method: 'DELETE', headers: { Authorization: 'Bearer missing-role-token' }
    });
    ignoreRevisionDeletes = false;
    assert.equal(unconfirmedDelete.status, 503);
    assert.equal(revisionRows.some(item => item.id === otherOwnerDraft.data.revision.id), true);

    const reviewerAdminList = await requestJson(`${baseUrl}/api/admin/users`, { headers: { Authorization: 'Bearer reviewer-token' } });
    assert.equal(reviewerAdminList.status, 403);
    const userRoleEscalation = await requestJson(`${baseUrl}/api/admin/users/role`, {
      method: 'POST',
      headers: { Authorization: 'Bearer verified-user-token', 'Content-Type': 'application/json' },
      body: JSON.stringify({ userId: '88888888-8888-4888-8888-888888888888', role: 'admin' })
    });
    assert.equal(userRoleEscalation.status, 403);
    const adminList = await requestJson(`${baseUrl}/api/admin/users`, { headers: { Authorization: 'Bearer admin-token' } });
    assert.equal(adminList.status, 200);
    assert.equal(adminList.data.users.find(user => user.id === 'verified-user-1').role, 'user');
    assert.equal(adminList.data.pagination.page, 1);
    assert.equal(adminList.data.pagination.total, null);
    const adminListPageTwo = await requestJson(`${baseUrl}/api/admin/users?page=2&pageSize=2`, { headers: { Authorization: 'Bearer admin-token' } });
    assert.equal(adminListPageTwo.status, 200);
    assert.equal(adminListPageTwo.data.users.length, 2);
    assert.equal(adminListPageTwo.data.pagination.hasMore, false);
    const invalidAdminPage = await requestJson(`${baseUrl}/api/admin/users?page=0`, { headers: { Authorization: 'Bearer admin-token' } });
    assert.equal(invalidAdminPage.status, 400);

    const denialLogCount = apiErrorLogs.length;
    const directForbidden = await requestJson(`${baseUrl}/api/admin/users`, { headers: { Authorization: 'Bearer verified-user-token' } });
    assert.equal(directForbidden.status, 403);
    const directInvalid = await requestJson(`${baseUrl}/api/revisions?page=0`, { headers: { Authorization: 'Bearer verified-user-token' } });
    assert.equal(directInvalid.status, 400);
    assert.equal(apiErrorLogs.length, denialLogCount, 'expected 4xx outcomes must not be logged as internal failures');

    checker.analyzeContent = () => {
      throw new Error('Bearer bearer-canary password=password-canary api_key=api-key-canary submitted-content-canary');
    };
    const internalFailure = await requestJson(`${baseUrl}/api/check`, {
      method: 'POST',
      headers: { Authorization: 'Bearer verified-user-token', 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'submitted-content-canary' })
    });
    checker.analyzeContent = originalAnalyzeContent;
    assert.equal(internalFailure.status, 500);
    assert.deepEqual(internalFailure.data, { error: 'Internal server error.' });
    const internalLog = JSON.parse(apiErrorLogs.at(-1));
    assert.equal(internalLog.requestId, internalFailure.headers['x-request-id']);
    assert.equal(internalLog.method, 'POST');
    assert.equal(internalLog.route, '/api/check');
    assert.equal(internalLog.statusCode, 500);
    assert.equal(internalLog.errorCode, 'UNCLASSIFIED');
    assert.doesNotMatch(apiErrorLogs.join('\n'), /bearer-canary|password-canary|api-key-canary|submitted-content-canary/i);
    const adminApproval = await requestJson(`${baseUrl}/api/revisions`, {
      method: 'POST',
      headers: { Authorization: 'Bearer admin-token', 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: 'approved', identity: 'Forged Admin Name' })
    });
    assert.equal(adminApproval.status, 400, 'admin review decisions must target an existing revision');

    const roleAssignment = await requestJson(`${baseUrl}/api/admin/users/role`, {
      method: 'POST',
      headers: { Authorization: 'Bearer admin-token', 'Content-Type': 'application/json' },
      body: JSON.stringify({ userId: '88888888-8888-4888-8888-888888888888', role: 'reviewer' })
    });
    assert.equal(roleAssignment.status, 200);
    assert.equal(roleAssignment.data.role, 'reviewer');

    const adminDemotion = await requestJson(`${baseUrl}/api/admin/users/role`, {
      method: 'POST',
      headers: { Authorization: 'Bearer admin-token', 'Content-Type': 'application/json' },
      body: JSON.stringify({ userId: '88888888-8888-4888-8888-888888888888', role: 'user', roleClaim: 'admin' })
    });
    assert.equal(adminDemotion.status, 200);
    const demotedApproval = await requestJson(`${baseUrl}/api/revisions`, {
      method: 'POST',
      headers: { Authorization: 'Bearer second-reviewer-token', 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: 'changes_requested' })
    });
    assert.equal(demotedApproval.status, 403);

    const invalidRole = await requestJson(`${baseUrl}/api/admin/users/role`, {
      method: 'POST',
      headers: { Authorization: 'Bearer admin-token', 'Content-Type': 'application/json' },
      body: JSON.stringify({ userId: 'verified-user-1', role: 'superadmin' })
    });
    assert.equal(invalidRole.status, 400);

    failRoleLookup = true;
    const roleLookupFailure = await requestJson(`${baseUrl}/api/check`, {
      method: 'POST', headers: { Authorization: 'Bearer verified-user-token', 'Content-Type': 'application/json' }, body: '{}'
    });
    failRoleLookup = false;
    assert.equal(roleLookupFailure.status, 503);

    roleRows.set('verified-user-1', 'superadmin');
    const malformedRole = await requestJson(`${baseUrl}/api/revisions`, {
      method: 'POST',
      headers: { Authorization: 'Bearer verified-user-token', 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: 'draft' })
    });
    roleRows.set('verified-user-1', 'user');
    assert.equal(malformedRole.status, 503);

    const otherUsersRevisions = await requestJson(`${baseUrl}/api/revisions`, {
      headers: { Authorization: 'Bearer missing-role-token' }
    });
    assert.equal(otherUsersRevisions.status, 200);
    assert.equal(otherUsersRevisions.data.revisions.some(item => item.id === draftRevision.data.revision.id), false);

    await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    delete require.cache[require.resolve('../server.js')];
    server = require('../server.js');
    if (!server.listening) await new Promise(resolve => server.once('listening', resolve));
    const restartedUrl = `http://127.0.0.1:${server.address().port}`;
    process.env.APP_ORIGIN = restartedUrl;
    const afterRestart = await requestJson(`${restartedUrl}/api/revisions`, { headers: { Authorization: 'Bearer reviewer-token' } });
    assert.equal(afterRestart.status, 200);
    assert.equal(afterRestart.data.revisions.some(item => item.id === otherOwnerDraft.data.revision.id), true);

    const forbiddenOrigin = await requestJson(`${restartedUrl}/api/check`, {
      method: 'POST',
      headers: { Origin: 'https://untrusted.example', 'Content-Type': 'application/json' },
      body: '{}'
    });
    assert.equal(forbiddenOrigin.status, 403);
    const allowedOrigin = await requestJson(`${restartedUrl}/api/check`, {
      method: 'OPTIONS',
      headers: { Origin: restartedUrl, 'Access-Control-Request-Headers': 'authorization,content-type' }
    });
    assert.equal(allowedOrigin.status, 204);
    assert.equal(allowedOrigin.headers['access-control-allow-origin'], restartedUrl);

    await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    delete require.cache[require.resolve('../server.js')];
    process.env.NODE_ENV = 'production';
    server = require('../server.js');
    if (!server.listening) await new Promise(resolve => server.once('listening', resolve));
    const productionUrl = `http://127.0.0.1:${server.address().port}`;
    process.env.APP_ORIGIN = productionUrl;
    const noSharedLimiter = await requestJson(`${productionUrl}/api/check`, {
      method: 'POST',
      headers: { Authorization: 'Bearer verified-user-token', 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'Should fail closed without a shared rate-limit store.' })
    });
    assert.equal(noSharedLimiter.status, 503);
    assert.match(noSharedLimiter.data.error, /rate limiting is temporarily unavailable/i);
  } finally {
    global.fetch = originalFetch;
    console.error = originalConsoleError;
    checker.analyzeContent = originalAnalyzeContent;
    visualChecker.analyzeVisual = originalVisualAnalyzer;
    geminiChecker.analyzeWithGemini = originalGeminiAnalyzer;
    if (server && server.listening) await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    Object.entries(savedEnv).forEach(([key, value]) => {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    });
  }
}

async function runAuthTests() {
  console.log('Running BrandGuard AI Supabase Authentication Tests...\n');
  await run('Rejects missing bearer tokens without calling Supabase', async () => {
    let calls = 0;
    const auth = createSupabaseAuth({
      supabaseUrl: 'https://project.example.test', anonKey: 'publishable-test',
      clientFactory: () => { calls++; throw new Error('should not be called'); }
    });
    assert.equal(await auth.authenticateRequest({ headers: {} }), null);
    assert.equal(calls, 0);
  });

  await run('Rejects invalid access tokens', async () => {
    const auth = createSupabaseAuth({
      supabaseUrl: 'https://project.example.test', anonKey: 'publishable-test',
      clientFactory: () => ({ auth: { getUser: async () => ({ data: { user: null }, error: { status: 401 } }) } })
    });
    assert.equal(await auth.verifyAccessToken('invalid-token'), null);
  });

  await run('Uses only the verified Supabase user identity, not body-supplied identity', async () => {
    const auth = createSupabaseAuth({
      supabaseUrl: 'https://project.example.test', anonKey: 'publishable-test',
      clientFactory: () => ({ auth: { getUser: async token => ({
        data: { user: { id: token === 'valid-token' ? 'verified-id' : 'different-id', email: 'verified@example.test' } },
        error: null
      }) } })
    });
    const request = {
      headers: { authorization: 'Bearer valid-token' },
      body: { userId: 'attacker-id', email: 'attacker@example.test', role: 'admin' }
    };
    assert.deepEqual(await auth.authenticateRequest(request), { id: 'verified-id', email: 'verified@example.test' });
  });

  await run('Reports only the Supabase URL and publishable key as public configuration', async () => {
    const auth = createSupabaseAuth({
      supabaseUrl: 'https://project.example.test', anonKey: 'sb_publishable_public_test',
      clientFactory: () => null
    });
    assert.deepEqual(auth.getPublicConfig(), {
      supabaseUrl: 'https://project.example.test', publishableKey: 'sb_publishable_public_test'
    });
  });

  await run('Browser controller handles registration, login, bearer requests, refresh options, and local logout', runBrowserAuthTests);
  await run('HTTP routes protect private APIs, allow public routes, and reject identity impersonation', runServerRouteTests);

  if (process.exitCode) process.exit(1);
  console.log('\nSupabase Authentication Test Results: 6 passed, 0 failed.\n');
}

if (require.main === module) runAuthTests();

module.exports = { runAuthTests };
