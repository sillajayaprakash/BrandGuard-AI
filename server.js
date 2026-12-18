/**
 * BrandGuard AI - Web Server & Governance API
 * Lightweight Node.js server using built-in standard modules (node:http, node:fs, node:path).
 * Zero external dependencies required.
 */

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const url = require('node:url');
const { randomUUID } = require('node:crypto');

// Load .env without overriding values supplied by the host environment.
(function loadEnvFile() {
  const envPath = path.join(__dirname, '.env');
  if (fs.existsSync(envPath)) {
    try {
      const content = fs.readFileSync(envPath, 'utf8');
      const lines = content.split('\n');
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith('#')) continue;
        const eqIdx = trimmed.indexOf('=');
        if (eqIdx !== -1) {
          const key = trimmed.slice(0, eqIdx).trim();
          let val = trimmed.slice(eqIdx + 1).trim();
          if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
            val = val.slice(1, -1);
          }
          if (!process.env[key]) {
            process.env[key] = val;
          }
        }
      }
    } catch {
      // Ignore read errors
    }
  }
})();

const checker = require('./lib/checker.js');
const geminiChecker = require('./lib/geminiChecker.js');
const claimVerifier = require('./lib/claimVerifier.js');
const visualChecker = require('./lib/visualChecker.js');
const { PRESETS, SAMPLE_CONTENTS } = require('./lib/presets.js');
const { createSupabaseAuth } = require('./lib/auth.js');
const { createSupabaseRoleStore } = require('./lib/roles.js');
const { createSupabaseRevisionStore } = require('./lib/revisions.js');
const { createSupabaseBrandRulesStore } = require('./lib/brandRules.js');
const { requireMinimumRole, ROLE_NAMES } = require('./lib/authorization.js');
const { createRateLimiter } = require('./lib/rateLimiter.js');

const configuredPort = Number.parseInt(process.env.PORT, 10);
const PORT = Number.isNaN(configuredPort) ? 3000 : configuredPort;
const PUBLIC_DIR = path.join(__dirname, 'public');
const supabaseAuth = createSupabaseAuth();
const roleStore = createSupabaseRoleStore();
const revisionStore = createSupabaseRevisionStore();
const brandRulesStore = createSupabaseBrandRulesStore();

function positiveIntegerSetting(name, fallback, maximum) {
  const configured = Number(process.env[name]);
  return Number.isSafeInteger(configured) && configured > 0
    ? Math.min(configured, maximum)
    : fallback;
}
const API_MUTATION_LIMIT = positiveIntegerSetting('API_MUTATION_LIMIT', 60, 1000);
const API_MUTATION_WINDOW_MS = positiveIntegerSetting('API_MUTATION_WINDOW_MS', 60_000, 24 * 60 * 60 * 1000);
const GEMINI_USER_REQUEST_LIMIT = positiveIntegerSetting('GEMINI_USER_REQUEST_LIMIT', 10, 100);
const GEMINI_USER_WINDOW_MS = positiveIntegerSetting('GEMINI_USER_WINDOW_MS', 15 * 60 * 1000, 24 * 60 * 60 * 1000);
const rateLimiter = createRateLimiter();
const MAX_JSON_REQUEST_BYTES = 5 * 1024 * 1024;
const VISUAL_MULTIPART_OVERHEAD_BYTES = 16 * 1024;
const MAX_VISUAL_REQUEST_BYTES = visualChecker.MAX_HTML_CHARS * 4 + VISUAL_MULTIPART_OVERHEAD_BYTES;

function applySecurityHeaders(res) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self' https://cdnjs.cloudflare.com; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self' https://*.supabase.co https://generativelanguage.googleapis.com; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
}

async function mutationRateAllowed(req) {
  if (!['POST', 'DELETE'].includes(req.method)) return { available: true, allowed: true };
  const identity = req.authUser?.id
    ? `user:${req.authUser.id}`
    : `ip:${(req.headers['x-forwarded-for'] || req.socket.remoteAddress || 'unknown').split(',')[0].trim()}`;
  return rateLimiter.consume('api-mutation', identity, {
    limit: API_MUTATION_LIMIT,
    windowMs: API_MUTATION_WINDOW_MS
  });
}

function consumeGeminiUsage(userId) {
  return rateLimiter.consume('gemini', `user:${userId}`, {
    limit: GEMINI_USER_REQUEST_LIMIT,
    windowMs: GEMINI_USER_WINDOW_MS
  });
}

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.png': 'image/png',
  '.txt': 'text/plain; charset=utf-8'
};

function sendJson(res, statusCode, data) {
  applySecurityHeaders(res);
  const body = JSON.stringify(data);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store'
  });
  res.end(body);
}

function parsePageParams(parsedUrl) {
  const read = (name, fallback, max) => {
    const raw = parsedUrl.searchParams.get(name);
    if (raw === null) return fallback;
    if (!/^\d+$/.test(raw)) return null;
    const value = Number(raw);
    return Number.isSafeInteger(value) && value >= 1 && value <= max ? value : null;
  };
  const page = read('page', 1, 1000000);
  const pageSize = read('pageSize', 25, 100);
  return page === null || pageSize === null ? null : { page, pageSize };
}

function getAllowedOrigins() {
  const origins = new Set();
  const configured = (process.env.APP_ORIGIN || '').split(',').map(value => value.trim()).filter(Boolean);
  configured.forEach(value => {
    try {
      origins.add(new URL(value).origin);
    } catch {
      // Ignore invalid origin configuration; requests will fail the origin check.
    }
  });
  if (process.env.RENDER_EXTERNAL_HOSTNAME) {
    origins.add(`https://${process.env.RENDER_EXTERNAL_HOSTNAME}`);
  }
  if (process.env.NODE_ENV !== 'production') {
    origins.add(`http://localhost:${PORT}`);
    origins.add(`http://127.0.0.1:${PORT}`);
  }
  return origins;
}

function applyCorsHeaders(req, res) {
  const origin = req.headers.origin;
  if (!origin) return true;
  if (!getAllowedOrigins().has(origin)) return false;
  res.setHeader('Access-Control-Allow-Origin', origin);
  res.setHeader('Vary', 'Origin');
  res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
  return true;
}

const PUBLIC_API_ROUTES = new Set([
  'GET /api/health',
  'GET /api/auth/config',
  'GET /api/presets'
]);

const SAFE_API_ERROR_CODES = new Set([
  'PAYLOAD_TOO_LARGE', 'MALFORMED_MULTIPART', 'AUTH_SERVICE_UNAVAILABLE', 'AUTH_NOT_CONFIGURED',
  'ROLE_STORE_NOT_CONFIGURED', 'ROLE_STORE_UNAVAILABLE', 'REVISION_STORE_NOT_CONFIGURED',
  'BRAND_RULES_STORE_NOT_CONFIGURED', 'BRAND_RULES_STORE_UNAVAILABLE', 'REVISION_STORE_UNAVAILABLE',
  'REVISION_DELETE_NOT_CONFIRMED', 'FORBIDDEN', 'LAST_ADMIN', 'USER_NOT_FOUND', 'REVISION_NOT_FOUND',
  'REVISION_NOT_DRAFT', 'REVISION_CONFLICT', 'RATE_LIMIT_UNAVAILABLE', 'MISSING_API_KEY', 'TIMEOUT',
  'RATE_LIMIT', 'SERVICE_UNAVAILABLE', 'AUTH_ERROR', 'MODEL_NOT_FOUND', 'PARSE_ERROR', 'EMPTY_RESPONSE'
]);

function logApiFailure(req, statusCode, error) {
  const suppliedCode = error && typeof error.code === 'string' ? error.code : '';
  const errorCode = SAFE_API_ERROR_CODES.has(suppliedCode) ? suppliedCode : 'UNCLASSIFIED';
  const errorType = error && ['Error', 'TypeError', 'SyntaxError', 'AbortError'].includes(error.name)
    ? error.name
    : 'Error';
  console.error(JSON.stringify({
    event: 'api_error',
    requestId: req.requestId,
    method: req.method,
    route: req.apiRoute,
    statusCode,
    errorCode,
    errorType
  }));
}

function parseBody(req) {
  return new Promise((resolve, reject) => {
    let body = '';
    let rejected = false;
    req.on('data', chunk => {
      body += chunk;
      if (body.length > 5 * 1024 * 1024) { // 5MB cap
        if (rejected) return;
        rejected = true;
        reject(new Error('Payload too large'));
        req.destroy();
      }

    });
    req.on('end', () => {
      try {
        const parsed = body ? JSON.parse(body) : {};
        resolve(parsed);
      } catch (err) {
        reject(err);
      }
    });
    req.on('error', reject);
  });
}

function readBoundedRequest(req, maxBytes) {
  const contentLength = Number(req.headers['content-length']);
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    const error = new Error('Request payload is too large.');
    error.code = 'PAYLOAD_TOO_LARGE';
    return Promise.reject(error);
  }

  return new Promise((resolve, reject) => {
    const chunks = [];
    let receivedBytes = 0;
    let settled = false;
    req.on('data', chunk => {
      if (settled) return;
      receivedBytes += chunk.length;
      if (receivedBytes > maxBytes) {
        settled = true;
        const error = new Error('Request payload is too large.');
        error.code = 'PAYLOAD_TOO_LARGE';
        reject(error);
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks, receivedBytes));
    });
    req.on('error', error => {
      if (settled) return;
      settled = true;
      reject(error);
    });
    req.on('aborted', () => {
      if (settled) return;
      settled = true;
      reject(new Error('Request was interrupted.'));
    });
  });
}

function parseMultipartFields(buffer, boundary) {
  const body = buffer.toString('utf8');
  const delimiter = `--${boundary}`;
  const parts = body.split(delimiter);
  if (parts.length < 3 || parts[0] !== '' || !/^--\r?\n?$/.test(parts[parts.length - 1])) {
    const error = new Error('Malformed multipart request.');
    error.code = 'MALFORMED_MULTIPART';
    throw error;
  }

  const fields = Object.create(null);
  for (const part of parts.slice(1, -1)) {
    if (!part.startsWith('\r\n') || !part.endsWith('\r\n')) {
      const error = new Error('Malformed multipart request.');
      error.code = 'MALFORMED_MULTIPART';
      throw error;
    }
    const section = part.slice(2, -2);
    const separator = section.indexOf('\r\n\r\n');
    if (separator < 0) {
      const error = new Error('Malformed multipart request.');
      error.code = 'MALFORMED_MULTIPART';
      throw error;
    }
    const headers = section.slice(0, separator).split('\r\n');
    const disposition = headers.find(header => /^content-disposition:/i.test(header));
    const match = disposition && disposition.match(/^content-disposition:\s*form-data\s*;\s*name="([^"]+)"(?:\s*;.*)?$/i);
    if (!match) {
      const error = new Error('Malformed multipart request.');
      error.code = 'MALFORMED_MULTIPART';
      throw error;
    }
    const name = match[1];
    if (name !== 'html' && name !== 'preset') continue;
    if (Object.hasOwn(fields, name)) {
      const error = new Error('Malformed multipart request.');
      error.code = 'MALFORMED_MULTIPART';
      throw error;
    }
    fields[name] = section.slice(separator + 4);
  }
  return fields;
}

function validateBrandRules(rules) {
  if (!rules || typeof rules !== 'object' || Array.isArray(rules)) return false;
  const stringFields = ['name', 'description'];
  for (const field of stringFields) {
    if (rules[field] !== undefined && (typeof rules[field] !== 'string' || rules[field].length > 1000)) return false;
  }
  for (const key of ['forbiddenPhrases', 'unsupportedClaims', 'preferredPhrases']) {
    if (rules[key] !== undefined && (!Array.isArray(rules[key]) || rules[key].length > 500)) return false;
  }
  for (const rule of [...(rules.forbiddenPhrases || []), ...(rules.unsupportedClaims || [])]) {
    if (!rule || typeof rule !== 'object') return false;
    if (rule.id !== undefined && (typeof rule.id !== 'string' || rule.id.length > 200)) return false;
    if (rule.disabled !== undefined && typeof rule.disabled !== 'boolean') return false;
    for (const field of ['phrase', 'pattern', 'explanation', 'suggested']) {
      if (rule[field] !== undefined && (typeof rule[field] !== 'string' || rule[field].length > 5000)) return false;
    }
    if (rule.severity !== undefined && !['critical', 'warning', 'advisory'].includes(rule.severity)) return false;
  }
  for (const rule of rules.preferredPhrases || []) {
    if (!rule || typeof rule !== 'object') return false;
    if (rule.id !== undefined && (typeof rule.id !== 'string' || rule.id.length > 200)) return false;
    if (rule.disabled !== undefined && typeof rule.disabled !== 'boolean') return false;
    for (const field of ['phrase', 'preferred']) {
      if (rule[field] !== undefined && (typeof rule[field] !== 'string' || rule[field].length > 5000)) return false;
    }
  }
  if (rules.toneRules !== undefined) {
    if (!rules.toneRules || typeof rules.toneRules !== 'object' || Array.isArray(rules.toneRules)) return false;
    for (const value of Object.values(rules.toneRules)) {
      if (typeof value !== 'boolean' && typeof value !== 'number') return false;
    }
  }
  return true;
}

const server = http.createServer(async (req, res) => {
  applySecurityHeaders(res);
  const host = req.headers.host || 'localhost';
  const parsedUrl = new URL(req.url, `http://${host}`);
  const pathname = parsedUrl.pathname;
  const method = req.method;
  if (pathname.startsWith('/api/')) {
    req.requestId = randomUUID();
    req.apiRoute = pathname;
    res.setHeader('X-Request-Id', req.requestId);
  }

  if (!applyCorsHeaders(req, res)) {
    if (pathname.startsWith('/api/')) return sendJson(res, 403, { error: 'Origin is not allowed.' });
    res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
    return res.end('Origin is not allowed.');
  }

  // Handle CORS preflight
  if (method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Headers': 'Authorization, Content-Type',
      'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS'
    });
    return res.end();
  }

  // --- REST API ROUTES ---
  if (pathname.startsWith('/api/')) {
    try {
      if (!PUBLIC_API_ROUTES.has(`${method} ${pathname}`)) {
        req.authUser = await supabaseAuth.authenticateRequest(req);
        if (!req.authUser) {
          return sendJson(res, 401, { error: 'A valid bearer access token is required.' });
        }
        req.authRole = await roleStore.getRoleForUser(req.authUser.id);
      }
      const mutationUsage = await mutationRateAllowed(req);
      if (!mutationUsage.available) {
        logApiFailure(req, 503, { code: 'RATE_LIMIT_UNAVAILABLE' });
        return sendJson(res, 503, { error: 'Rate limiting is temporarily unavailable.' });
      }
      if (!mutationUsage.allowed) {
        res.setHeader('Retry-After', String(mutationUsage.retryAfterSeconds));
        return sendJson(res, 429, { error: 'Too many requests. Please wait and try again.' });
      }

      // 1. Health check
      if (pathname === '/api/health' && method === 'GET') {
        return sendJson(res, 200, {
          status: 'ok',
          service: 'BrandGuard AI',
          engine: 'Rule-Based Deterministic Checker v1.0',
          geminiConfigured: geminiChecker.isGeminiConfigured(),
          geminiModel: geminiChecker.DEFAULT_MODEL || 'gemini-3.5-flash',
          requiresApiKey: false,
          serverTime: new Date().toISOString()
        });
      }

      if (pathname === '/api/auth/config' && method === 'GET') {
        const config = supabaseAuth.getPublicConfig();
        if (!config) {
          logApiFailure(req, 503, { code: 'AUTH_NOT_CONFIGURED' });
          return sendJson(res, 503, { error: 'Authentication is not configured.' });
        }
        return sendJson(res, 200, config);
      }

      if (pathname === '/api/auth/me' && method === 'GET') {
        return sendJson(res, 200, { user: req.authUser, role: req.authRole });
      }

      if (pathname === '/api/admin/users' && method === 'GET') {
        requireMinimumRole(req.authRole, 'admin');
        const pagination = parsePageParams(parsedUrl);
        if (!pagination) return sendJson(res, 400, { error: 'Page must be 1–1000000 and pageSize must be 1–100.' });
        return sendJson(res, 200, await roleStore.listUsers(pagination.page, pagination.pageSize));
      }

      if (pathname === '/api/admin/users/role' && method === 'POST') {
        requireMinimumRole(req.authRole, 'admin');
        const body = await parseBody(req);
        const userId = typeof body.userId === 'string' ? body.userId : '';
        if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(userId)) {
          return sendJson(res, 400, { error: 'A valid target account ID is required.' });
        }
        if (!ROLE_NAMES.includes(body.role)) {
          return sendJson(res, 400, { error: 'Role must be user, reviewer, or admin.' });
        }
        const roleRecord = await roleStore.assignRole({
          userId,
          role: body.role,
          assignedBy: req.authUser.id
        });
        return sendJson(res, 200, { success: true, role: roleRecord.role });
      }

      if (pathname === '/api/brand-rules' && method === 'GET') {
        const presetId = typeof parsedUrl.searchParams.get('presetId') === 'string'
          ? parsedUrl.searchParams.get('presetId').trim()
          : '';
        if (!presetId || presetId.length > 100) {
          return sendJson(res, 400, { error: 'A valid preset ID is required.' });
        }
        if (!Object.hasOwn(PRESETS, presetId)) {
          return sendJson(res, 400, { error: 'Unknown preset ID.' });
        }
        const stored = await brandRulesStore.get(req.authUser.id, presetId);
        return sendJson(res, 200, { presetId, rules: stored ? stored.rules : null, updatedAt: stored ? stored.updatedAt : null });
      }

      if (pathname === '/api/brand-rules' && method === 'POST') {
        const body = await parseBody(req);
        const presetId = typeof body.presetId === 'string' ? body.presetId.trim() : '';
        if (!presetId || presetId.length > 100) {
          return sendJson(res, 400, { error: 'A valid preset ID is required.' });
        }
        if (!Object.hasOwn(PRESETS, presetId)) {
          return sendJson(res, 400, { error: 'Unknown preset ID.' });
        }
        if (!body.rules || typeof body.rules !== 'object' || Array.isArray(body.rules)) {
          return sendJson(res, 400, { error: 'Brand rules must be a JSON object.' });
        }
        if (!validateBrandRules(body.rules)) {
          return sendJson(res, 400, { error: 'Brand rules contain invalid fields.' });
        }
        const serialized = JSON.stringify(body.rules);
        if (serialized.length > 500000) {
          return sendJson(res, 400, { error: 'Brand rules exceed the 500,000 character limit.' });
        }
        const saved = await brandRulesStore.save(req.authUser.id, presetId, body.rules);
        return sendJson(res, 200, { success: true, presetId, rules: saved.rules, updatedAt: saved.updatedAt });
      }

      if (pathname === '/api/brand-rules' && method === 'DELETE') {
        const presetId = typeof parsedUrl.searchParams.get('presetId') === 'string'
          ? parsedUrl.searchParams.get('presetId').trim()
          : '';
        if (!presetId || presetId.length > 100) {
          return sendJson(res, 400, { error: 'A valid preset ID is required.' });
        }
        if (!Object.hasOwn(PRESETS, presetId)) {
          return sendJson(res, 400, { error: 'Unknown preset ID.' });
        }
        await brandRulesStore.remove(req.authUser.id, presetId);
        return sendJson(res, 200, { success: true, presetId });
      }

      // 2. Presets & Sample Content
      if (pathname === '/api/presets' && method === 'GET') {
        return sendJson(res, 200, {
          presets: PRESETS,
          sampleContents: SAMPLE_CONTENTS
        });
      }

      // 3. Rule-Based Deterministic Content Check
      if (pathname === '/api/check' && method === 'POST') {
        const { text, rules } = await parseBody(req);
        if (typeof text !== 'string') {
          return sendJson(res, 400, { error: 'Text must be a string.' });
        }
        if (text.length > 1000000) {
          return sendJson(res, 400, { error: 'Text exceeds the 1,000,000 character limit.' });
        }
        const activeRules = rules || PRESETS.apexTech;
        const report = checker.analyzeContent(text || '', activeRules);
        return sendJson(res, 200, report);
      }

      // 3b. Gemini AI Content Check
      if (pathname === '/api/ai-check' && method === 'POST') {
        const rawBody = await readBoundedRequest(req, MAX_JSON_REQUEST_BYTES);
        let parsedBody;
        try {
          parsedBody = JSON.parse(rawBody.toString('utf8') || '{}');
        } catch {
          return sendJson(res, 400, { success: false, code: 'INVALID_INPUT', error: 'Request body must be valid JSON.' });
        }
        if (!parsedBody || typeof parsedBody !== 'object' || Array.isArray(parsedBody)) {
          return sendJson(res, 400, { success: false, code: 'INVALID_INPUT', error: 'Request body must be a JSON object.' });
        }
        const { text, rules, presetId } = parsedBody;
        const activeRules = rules || (presetId && PRESETS[presetId]) || PRESETS.apexTech;
        const validation = geminiChecker.validateGeminiInput(text, activeRules);
        if (!validation.ok) {
          const statusCode = validation.code === 'INPUT_TOO_LARGE' ? 413 : 400;
          return sendJson(res, statusCode, {
            success: false,
            code: validation.code,
            error: validation.error,
            ...(validation.maxInputChars ? { maxInputChars: validation.maxInputChars } : {})
          });
        }

        const usage = consumeGeminiUsage(req.authUser.id);
        const usageResult = await usage;
        if (!usageResult.available) {
          logApiFailure(req, 503, { code: 'RATE_LIMIT_UNAVAILABLE' });
          return sendJson(res, 503, {
            success: false,
            code: 'RATE_LIMIT_UNAVAILABLE',
            error: 'Rate limiting is temporarily unavailable.'
          });
        }
        if (!usageResult.allowed) {
          res.setHeader('Retry-After', String(usageResult.retryAfterSeconds));
          return sendJson(res, 429, {
            success: false,
            code: 'GEMINI_USAGE_LIMIT',
            error: 'Gemini request limit reached. Please wait before trying again.'
          });
        }

        const result = await geminiChecker.analyzeWithGemini({
          text: text || '',
          rules: activeRules,
          presetId: presetId || 'apexTech'
        });

        const statusCode = result.success
          ? 200
          : (result.code === 'INPUT_TOO_LARGE' ? 413 : (result.code === 'MISSING_API_KEY' || result.code === 'INVALID_INPUT' ? 400 : (result.code === 'TIMEOUT' ? 504 : 502)));

        if (statusCode >= 500) logApiFailure(req, statusCode, { code: result.code });

        return sendJson(res, statusCode, result);
      }

      // 3c. Factual Claim Verification (separate from compliance scoring)
      if (pathname === '/api/verify-claims' && method === 'POST') {
        const body = await parseBody(req);
        const result = await claimVerifier.verifyClaims({
          content: body.content || body.text || '',
          evidenceSources: body.evidenceSources || body.sources || []
        });

        const statusCode = result.success
          ? 200
          : (result.code === 'MISSING_API_KEY' || result.code === 'INVALID_INPUT' ? 400 : (result.code === 'TIMEOUT' ? 504 : 502));

        if (statusCode >= 500) logApiFailure(req, statusCode, { code: result.code });

        return sendJson(res, statusCode, result);
      }

      // 3d. Visual Brand & Accessibility Check
      if (pathname === '/api/visual-check' && method === 'POST') {
        const contentType = req.headers['content-type'] || '';
        const contentTypeParts = contentType.split(';');
        if (contentTypeParts.shift()?.trim().toLowerCase() !== 'multipart/form-data') {
          return sendJson(res, 400, { success: false, code: 'INVALID_CONTENT_TYPE', error: 'Expected multipart/form-data' });
        }

        const boundaryParam = contentTypeParts
          .map(part => part.match(/^\s*boundary\s*=\s*(?:"([^"]+)"|([^;\s]+))\s*$/i))
          .find(Boolean);
        const boundary = boundaryParam && (boundaryParam[1] || boundaryParam[2]);
        if (!boundary || boundary.length > 70 || !/^[0-9A-Za-z'()+_,\-./:=?]+$/.test(boundary)) {
          return sendJson(res, 400, { success: false, code: 'MISSING_BOUNDARY', error: 'Missing multipart boundary' });
        }

        const buffer = await readBoundedRequest(req, MAX_VISUAL_REQUEST_BYTES);
        const fields = parseMultipartFields(buffer, boundary);
        const htmlContent = fields.html || '';
        const presetId = fields.preset || 'apexTech';

        if (!htmlContent.trim()) {
          return sendJson(res, 400, { success: false, code: 'MISSING_HTML', error: 'HTML content is required' });
        }

        if (htmlContent.length > visualChecker.MAX_HTML_CHARS) {
          return sendJson(res, 400, { success: false, code: 'HTML_TOO_LARGE', error: `HTML exceeds ${visualChecker.MAX_HTML_CHARS} character limit` });
        }

        const preset = PRESETS[presetId] || PRESETS.apexTech;

        const result = await visualChecker.analyzeVisual({
          html: htmlContent,
          preset
        });

        if (!result.success) {
          const statusMap = {
            'MISSING_API_KEY': 503,
            'TIMEOUT': 504,
            'RATE_LIMIT': 429,
            'SERVICE_UNAVAILABLE': 503,
            'AUTH_ERROR': 401,
            'MODEL_NOT_FOUND': 500,
            'PARSE_ERROR': 500,
            'EMPTY_RESPONSE': 500
          };
          const statusCode = statusMap[result.code] || 500;
          if (statusCode >= 500) logApiFailure(req, statusCode, { code: result.code });
          return sendJson(res, statusCode, result);
        }

        return sendJson(res, 200, {
          success: true,
          ...result
        });
      }

      // 4. Batch Auto-fix
      if (pathname === '/api/fix-all' && method === 'POST') {
        const { text, issues } = await parseBody(req);
        const fixedText = checker.applyAllCorrections(text || '', issues || []);
        return sendJson(res, 200, { fixedText });
      }

      // 5. Single Auto-fix
      if (pathname === '/api/fix-single' && method === 'POST') {
        const { text, issue } = await parseBody(req);
        const fixedText = checker.applySingleCorrection(text || '', issue);
        return sendJson(res, 200, { fixedText });
      }

      // 6. Get Revisions
      if (pathname === '/api/revisions' && method === 'GET') {
        const pagination = parsePageParams(parsedUrl);
        if (!pagination) return sendJson(res, 400, { error: 'Page must be 1–1000000 and pageSize must be 1–100.' });
        return sendJson(res, 200, await revisionStore.list(req.authUser.id, req.authRole, pagination));
      }

      if (pathname === '/api/revisions' && method === 'DELETE') {
        const deleted = await revisionStore.clearOwn(req.authUser.id);
        return sendJson(res, 200, { success: true, revisions: deleted });
      }

      // 7. Save a user's draft or apply a reviewer decision to an existing draft.
      if (pathname === '/api/revisions' && method === 'POST') {
        const rev = await parseBody(req);
        if (rev.status !== undefined && rev.status !== 'draft') requireMinimumRole(req.authRole, 'reviewer');
        if (rev.revisionId !== undefined) {
          requireMinimumRole(req.authRole, 'reviewer');
          if (!['approved', 'changes_requested'].includes(rev.status)) {
            return sendJson(res, 400, { error: 'Review status must be approved or changes_requested.' });
          }
          if (typeof rev.revisionId !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(rev.revisionId)) {
            return sendJson(res, 400, { error: 'A valid revision ID is required.' });
          }
          if (typeof rev.notes === 'string' && rev.notes.length > 10000) {
            return sendJson(res, 400, { error: 'Review notes exceed the 10,000 character limit.' });
          }
          const reviewed = await revisionStore.review(rev.revisionId, rev.status, rev.notes, req.authUser);
          return sendJson(res, 200, { success: true, revision: reviewed });
        }
        if (rev.status !== undefined && rev.status !== 'draft') {
          return sendJson(res, 400, { error: 'New revisions must be saved as drafts.' });
        }
        if (typeof rev.presetId === 'string' && rev.presetId.length > 100) {
          return sendJson(res, 400, { error: 'Preset ID is too long.' });
        }
        if (typeof rev.notes === 'string' && rev.notes.length > 10000) {
          return sendJson(res, 400, { error: 'Revision notes exceed the 10,000 character limit.' });
        }
        if (typeof rev.content !== 'string' || !rev.content.trim()) {
          return sendJson(res, 400, { error: 'Revision content is required.' });
        }
        if (rev.content.length > 1000000) {
          return sendJson(res, 400, { error: 'Revision content exceeds the 1,000,000 character limit.' });
        }
        const snapshot = {
          presetId: typeof rev.presetId === 'string' ? rev.presetId : 'apexTech',
          content: rev.content,
          score: Number.isFinite(rev.score) ? Math.max(0, Math.min(100, rev.score)) : 100,
          issuesCount: Number.isInteger(rev.issuesCount) && rev.issuesCount >= 0 ? rev.issuesCount : 0,
          criticalCount: Number.isInteger(rev.criticalCount) && rev.criticalCount >= 0 ? rev.criticalCount : 0,
          warningCount: Number.isInteger(rev.warningCount) && rev.warningCount >= 0 ? rev.warningCount : 0,
          advisoryCount: Number.isInteger(rev.advisoryCount) && rev.advisoryCount >= 0 ? rev.advisoryCount : 0,
          notes: typeof rev.notes === 'string' ? rev.notes : ''
        };
        const created = await revisionStore.create(snapshot, req.authUser);
        return sendJson(res, 201, { success: true, revision: created });
      }

      return sendJson(res, 404, { error: 'API route not found' });
    } catch (err) {
      if (err && err.code === 'PAYLOAD_TOO_LARGE') {
        res.setHeader('Connection', 'close');
        res.once('finish', () => {
          if (!req.destroyed) req.destroy();
        });
        return sendJson(res, 413, { error: 'Request payload is too large.' });
      }
      if (err && err.code === 'MALFORMED_MULTIPART') {
        return sendJson(res, 400, { success: false, code: 'MALFORMED_MULTIPART', error: 'Malformed multipart request.' });
      }
      if (err && err.code === 'AUTH_SERVICE_UNAVAILABLE') {
        logApiFailure(req, 503, err);
        return sendJson(res, 503, { error: 'Authentication service is temporarily unavailable.' });
      }
      if (err && err.code === 'AUTH_NOT_CONFIGURED') {
        logApiFailure(req, 503, err);
        return sendJson(res, 503, { error: 'Authentication is not configured.' });
      }
      if (err && ['ROLE_STORE_NOT_CONFIGURED', 'ROLE_STORE_UNAVAILABLE'].includes(err.code)) {
        logApiFailure(req, 503, err);
        return sendJson(res, 503, { error: 'Role authorization is temporarily unavailable.' });
      }
      if (err && err.code === 'REVISION_STORE_NOT_CONFIGURED') {
        logApiFailure(req, 503, err);
        return sendJson(res, 503, { error: 'Revision storage is not configured. Apply the revision migration and set the server-only service-role key.' });
      }
      if (err && err.code === 'BRAND_RULES_STORE_NOT_CONFIGURED') {
        logApiFailure(req, 503, err);
        return sendJson(res, 503, { error: 'Brand rules storage is not configured. Apply the brand rules migration and set the server-only service-role key.' });
      }
      if (err && err.code === 'BRAND_RULES_STORE_UNAVAILABLE') {
        logApiFailure(req, 503, err);
        return sendJson(res, 503, { error: 'Brand rules storage is temporarily unavailable.' });
      }
      if (err && err.code === 'REVISION_STORE_UNAVAILABLE') {
        logApiFailure(req, 503, err);
        return sendJson(res, 503, { error: 'Revision storage is temporarily unavailable.' });
      }
      if (err && err.code === 'REVISION_DELETE_NOT_CONFIRMED') {
        logApiFailure(req, 503, err);
        return sendJson(res, 503, { error: 'Revision deletion could not be confirmed. Reload history and try again.' });
      }
      if (err && err.code === 'FORBIDDEN') {
        return sendJson(res, 403, { error: err.message });
      }
      if (err && err.code === 'LAST_ADMIN') {
        return sendJson(res, 409, { error: err.message });
      }
      if (err && err.code === 'USER_NOT_FOUND') {
        return sendJson(res, 404, { error: err.message });
      }
      if (err && err.code === 'REVISION_NOT_FOUND') return sendJson(res, 404, { error: err.message });
      if (err && err.code === 'REVISION_NOT_DRAFT') return sendJson(res, 409, { error: err.message });
      if (err && err.code === 'REVISION_CONFLICT') return sendJson(res, 409, { error: err.message });
      logApiFailure(req, 500, err);
      return sendJson(res, 500, { error: 'Internal server error.' });
    }
  }

  // --- STATIC FILE SERVING ---
  let safePath = pathname === '/' ? '/index.html' : pathname;
  let decodedPath;
  try {
    decodedPath = decodeURIComponent(safePath);
  } catch {
    res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
    return res.end('Invalid path');
  }
  if (decodedPath.includes('\0') || decodedPath.split(/[\\/]/).includes('..')) {
    res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
    return res.end('Forbidden');
  }
  const normalizedPath = path.normalize(decodedPath).replace(/^[/\\]+/, '');
  let filePath = path.resolve(PUBLIC_DIR, normalizedPath);
  if (filePath !== PUBLIC_DIR && !filePath.startsWith(`${PUBLIC_DIR}${path.sep}`)) {
    res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
    return res.end('Forbidden');
  }

  // If serving library file directly to browser (e.g. checker.js or presets.js)
  if (pathname === '/lib/checker.js') {
    filePath = path.join(__dirname, 'lib', 'checker.js');
  } else if (pathname === '/lib/presets.js') {
    filePath = path.join(__dirname, 'lib', 'presets.js');
  } else if (pathname === '/vendor/supabase-2.110.0.js') {
    filePath = path.join(__dirname, 'node_modules', '@supabase', 'supabase-js', 'dist', 'umd', 'supabase.js');
  }

  if (path.basename(filePath).startsWith('.')) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    return res.end('404 Not Found');
  }

  fs.stat(filePath, (err, stats) => {
    if (err || !stats.isFile()) {
      // Fallback: If not found, try index.html (SPA fallback) or 404
      const indexFallback = path.join(PUBLIC_DIR, 'index.html');
      fs.readFile(indexFallback, (fallbackErr, data) => {
        if (fallbackErr) {
          res.writeHead(404, { 'Content-Type': 'text/plain' });
          return res.end('404 Not Found');
        }
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(data);
      });
      return;
    }

    const ext = path.extname(filePath).toLowerCase();
    const contentType = MIME_TYPES[ext] || 'application/octet-stream';

    fs.readFile(filePath, (readErr, content) => {
      if (readErr) {
        res.writeHead(500, { 'Content-Type': 'text/plain' });
        return res.end('Error loading file');
      }
      res.writeHead(200, { 'Content-Type': contentType });
      res.end(content);
    });
  });
});

server.listen(PORT, () => {
  const isGeminiReady = geminiChecker.isGeminiConfigured();
  console.log(`======================================================`);
  console.log(`🛡️  BrandGuard AI Server Running`);
  console.log(`   URL: http://localhost:${PORT}`);
  console.log(`   Rule Engine: Active (Deterministic, zero API keys required)`);
  console.log(`   Gemini Copilot: ${isGeminiReady ? 'Active (API Key detected)' : 'Inactive (Set GEMINI_API_KEY in .env)'}`);
  console.log(`======================================================`);
});

module.exports = server;
