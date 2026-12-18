'use strict';

// Creates only the synthetic Auth fixtures in supabase/disposable_role_tests.md.

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const {
  FIXTURES,
  FIXTURE_EMAILS,
  parseApprovalFile,
  parseFixtureRegistry,
  projectRefFromUrl,
  registryWithFixture
} = require('./fixture-safety.js');

const LOCAL_DIR = path.join(__dirname, '..', '.local');
const APPROVAL_PATH = path.join(LOCAL_DIR, 'disposable-project-approval.json');
const REGISTRY_PATH = path.join(LOCAL_DIR, 'disposable-auth-fixtures.json');
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const AUTH_USERS_PAGE_SIZE = 1000;
const MAX_AUTH_USER_PAGES = 100;
const SAFE_DIAGNOSTIC_CATEGORIES = new Set([
  'preflight',
  'client-init',
  'reconciliation',
  'auth-create',
  'registry-write',
  'password-generation'
]);
const SAFE_DIAGNOSTIC_CODES = new Set([
  'MISSING_SERVER_CONFIGURATION',
  'APPROVAL_NOT_REGULAR_FILE',
  'APPROVAL_IS_WRITABLE',
  'INVALID_APPROVAL',
  'INVALID_PROJECT_URL',
  'PROJECT_REFERENCE_NOT_APPROVED',
  'REGISTRY_PROJECT_MISMATCH',
  'INVALID_REGISTRY',
  'INVALID_REGISTRY_STATE',
  'AUTH_USER_LIST_FAILED',
  'AUTH_USER_PAGINATION_NO_PROGRESS',
  'AUTH_USER_PAGINATION_LIMIT',
  'INVALID_RECONCILIATION_INPUT',
  'INVALID_FIXTURE_REGISTRY',
  'INVALID_FIXTURE_LABEL',
  'UNEXPECTED_ALLOWLIST_ACCOUNT',
  'DUPLICATE_ALLOWLIST_EMAIL',
  'DUPLICATE_FIXTURE_UUID',
  'FIXTURE_REGISTRY_MISMATCH',
  'REQUIRED_EXISTING_FIXTURE_MISSING',
  'REQUIRED_ACCOUNT_VERIFIED',
  'REQUIRED_ACCOUNT_MISSING',
  'ADMIN_A_PRESENT',
  'ADMIN_A_MISSING',
  'PREFLIGHT_COMPLETE',
  'PREFLIGHT_FAILED',
  'INVALID_COMMAND_LINE',
  'SUPABASE_CLIENT_UNAVAILABLE',
  'SUPABASE_CLIENT_INITIALIZATION_FAILED',
  'PASSWORD_GENERATION_FAILED',
  'AUTH_CREATE_REQUEST_FAILED',
  'AUTH_CREATE_API_ERROR',
  'AUTH_CREATE_INVALID_RESPONSE',
  'REGISTRY_PERSIST_FAILED',
  'LOCAL_PREFLIGHT_FAILED',
  'RECONCILIATION_FAILED',
  'UNCLASSIFIED'
]);
const DIAGNOSTIC_CODE_BY_MESSAGE = Object.freeze({
  'missing-server-configuration': 'MISSING_SERVER_CONFIGURATION',
  'approval-not-regular-file': 'APPROVAL_NOT_REGULAR_FILE',
  'approval-is-writable': 'APPROVAL_IS_WRITABLE',
  'invalid-approval': 'INVALID_APPROVAL',
  'invalid-project-url': 'INVALID_PROJECT_URL',
  'project-reference-not-approved': 'PROJECT_REFERENCE_NOT_APPROVED',
  'registry-project-mismatch': 'REGISTRY_PROJECT_MISMATCH',
  'invalid-registry': 'INVALID_REGISTRY',
  'invalid-registry-state': 'INVALID_REGISTRY_STATE',
  'auth-user-list-failed': 'AUTH_USER_LIST_FAILED',
  'auth-user-pagination-no-progress': 'AUTH_USER_PAGINATION_NO_PROGRESS',
  'auth-user-pagination-limit': 'AUTH_USER_PAGINATION_LIMIT',
  'invalid-fixture-reconciliation-input': 'INVALID_RECONCILIATION_INPUT',
  'invalid-fixture-registry': 'INVALID_FIXTURE_REGISTRY',
  'invalid-fixture-label': 'INVALID_FIXTURE_LABEL',
  'unexpected-fixture-account': 'UNEXPECTED_ALLOWLIST_ACCOUNT',
  'ambiguous-fixture-account': 'DUPLICATE_ALLOWLIST_EMAIL',
  'duplicate-fixture-user-id': 'DUPLICATE_FIXTURE_UUID',
  'fixture-registry-mismatch': 'FIXTURE_REGISTRY_MISMATCH',
  'required-fixture-missing': 'REQUIRED_EXISTING_FIXTURE_MISSING',
  'invalid-command-line': 'INVALID_COMMAND_LINE'
});

function emit(results) {
  for (const label of FIXTURES) {
    const result = results.get(label) || { status: 'FAILED' };
    console.log(`${label} ${result.status}`);
  }
}

function formatDiagnostic(category, code, fixture = 'ALL') {
  const safeCategory = SAFE_DIAGNOSTIC_CATEGORIES.has(category) ? category : 'reconciliation';
  const safeCode = SAFE_DIAGNOSTIC_CODES.has(code) ? code : 'UNCLASSIFIED';
  const safeFixture = FIXTURES.includes(fixture) ? fixture : 'ALL';
  return `DIAGNOSTIC category=${safeCategory} code=${safeCode} fixture=${safeFixture}`;
}

function emitDiagnostic(category, code, fixture = 'ALL') {
  console.error(formatDiagnostic(category, code, fixture));
}

function diagnosticCode(error, fallback) {
  const message = typeof error?.message === 'string' ? error.message : '';
  return DIAGNOSTIC_CODE_BY_MESSAGE[message] || fallback;
}

function readApproval(expectedConfirmation, projectUrl) {
  const stat = fs.lstatSync(APPROVAL_PATH);
  if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('approval-not-regular-file');
  // The operator ACL must deny write access to the account running this script.
  try {
    fs.accessSync(APPROVAL_PATH, fs.constants.W_OK);
    throw new Error('approval-is-writable');
  } catch (error) {
    if (error.message === 'approval-is-writable') throw error;
    if (error.code !== 'EACCES' && error.code !== 'EPERM') throw error;
  }
  const approval = parseApprovalFile(fs.readFileSync(APPROVAL_PATH, 'utf8'));
  const urlRef = projectRefFromUrl(projectUrl);
  if (!expectedConfirmation || expectedConfirmation !== approval.projectRef || urlRef !== approval.projectRef) {
    throw new Error('project-reference-not-approved');
  }
  return approval;
}

function readRegistry(projectRef) {
  let contents;
  try {
    contents = fs.readFileSync(REGISTRY_PATH, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return { version: 1, projectRef, fixtures: {} };
    throw error;
  }
  const registry = parseFixtureRegistry(contents);
  if (registry.projectRef !== projectRef) throw new Error('registry-project-mismatch');
  return registry;
}

function writeRegistry(registry) {
  const temporaryPath = `${REGISTRY_PATH}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(temporaryPath, `${JSON.stringify(registry, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
    fs.renameSync(temporaryPath, REGISTRY_PATH);
  } finally {
    try { fs.unlinkSync(temporaryPath); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
}

function expectedFixtureEmail(label) {
  if (!FIXTURES.includes(label)) throw new Error('invalid-fixture-label');
  return FIXTURE_EMAILS[label];
}

function validateFixtureRegistry(approval, registry) {
  if (!approval || !registry || registry.projectRef !== approval.projectRef) {
    throw new Error('invalid-fixture-reconciliation-input');
  }
  let validatedRegistry;
  try {
    validatedRegistry = parseFixtureRegistry(JSON.stringify(registry));
  } catch {
    throw new Error('invalid-fixture-registry');
  }
  if (new Set(Object.values(validatedRegistry.fixtures)).size !==
      Object.values(validatedRegistry.fixtures).length) {
    throw new Error('invalid-fixture-registry');
  }
  return validatedRegistry;
}

async function listAllUsers(admin) {
  const users = [];
  const seenUserIds = new Set();
  for (let page = 1; page <= MAX_AUTH_USER_PAGES; page += 1) {
    let response;
    try {
      response = await admin.listUsers({ page, perPage: AUTH_USERS_PAGE_SIZE });
    } catch {
      throw new Error('auth-user-list-failed');
    }
    const { data, error } = response || {};
    if (error || !Array.isArray(data?.users)) throw new Error('auth-user-list-failed');
    if (data.users.length < AUTH_USERS_PAGE_SIZE) {
      for (const user of data.users) {
        if (typeof user?.id !== 'string' || !user.id || seenUserIds.has(user.id)) {
          throw new Error('auth-user-pagination-no-progress');
        }
        seenUserIds.add(user.id);
      }
      users.push(...data.users);
      return users;
    }
    for (const user of data.users) {
      if (typeof user?.id !== 'string' || !user.id || seenUserIds.has(user.id)) {
        throw new Error('auth-user-pagination-no-progress');
      }
      seenUserIds.add(user.id);
    }
    users.push(...data.users);
  }
  throw new Error('auth-user-pagination-limit');
}

function findExistingFixtures(users) {
  const expectedByEmail = new Map(
    FIXTURES.map(label => [expectedFixtureEmail(label), label])
  );
  const existing = new Map();

  for (const user of users) {
    if (typeof user?.email !== 'string') continue;
    const normalizedEmail = user.email.toLowerCase();
    const label = expectedByEmail.get(normalizedEmail);
    if (!label) continue;
    if (user.email !== normalizedEmail ||
        typeof user.id !== 'string' || !UUID_PATTERN.test(user.id)) {
      throw new Error('unexpected-fixture-account');
    }
    if (existing.has(label)) throw new Error('ambiguous-fixture-account');
    existing.set(label, { id: user.id, email: normalizedEmail });
  }

  const existingIds = [...existing.values()].map(user => user.id);
  if (new Set(existingIds).size !== existingIds.length) {
    throw new Error('duplicate-fixture-user-id');
  }
  return existing;
}

async function preflightFixtures({ admin, approval, registry }) {
  if (!admin || typeof admin.listUsers !== 'function') {
    throw new Error('invalid-fixture-reconciliation-input');
  }
  const validatedRegistry = validateFixtureRegistry(approval, registry);
  const users = await listAllUsers(admin);
  const existing = findExistingFixtures(users);
  const diagnostics = [];
  let ok = true;

  for (const label of FIXTURES) {
    const registeredId = validatedRegistry.fixtures[label];
    const matchingUser = existing.get(label);
    if (registeredId && (!matchingUser || matchingUser.id !== registeredId)) {
      diagnostics.push({
        category: 'preflight',
        code: 'FIXTURE_REGISTRY_MISMATCH',
        fixture: label
      });
      ok = false;
    }

    if (label === 'ADMIN_A') {
      diagnostics.push({
        category: 'preflight',
        code: matchingUser ? 'ADMIN_A_PRESENT' : 'ADMIN_A_MISSING',
        fixture: label
      });
    } else {
      diagnostics.push({
        category: 'preflight',
        code: matchingUser ? 'REQUIRED_ACCOUNT_VERIFIED' : 'REQUIRED_ACCOUNT_MISSING',
        fixture: label
      });
      if (!matchingUser) ok = false;
    }
  }

  diagnostics.push({
    category: 'preflight',
    code: ok ? 'PREFLIGHT_COMPLETE' : 'PREFLIGHT_FAILED',
    fixture: 'ALL'
  });
  return { ok, diagnostics };
}

function stopReconciliation(results, registry, index, status, category, code) {
  results.set(FIXTURES[index], { id: '-', status });
  for (const pendingLabel of FIXTURES.slice(index + 1)) {
    if (!results.has(pendingLabel)) {
      results.set(pendingLabel, { id: '-', status: 'NOT_ATTEMPTED' });
    }
  }
  return {
    results,
    registry,
    diagnostics: [{ category, code, fixture: FIXTURES[index] }]
  };
}

function parseCommandLine(args) {
  const parsed = { preflightOnly: false, expectedConfirmation: '' };
  for (let index = 0; index < args.length; index += 1) {
    if (args[index] === '--preflight-only' && !parsed.preflightOnly) {
      parsed.preflightOnly = true;
      continue;
    }
    if (args[index] === '--confirm-project-ref' && !parsed.expectedConfirmation) {
      const confirmation = args[index + 1];
      if (!confirmation || confirmation.startsWith('--')) throw new Error('invalid-command-line');
      parsed.expectedConfirmation = confirmation;
      index += 1;
      continue;
    }
    throw new Error('invalid-command-line');
  }
  if (!parsed.expectedConfirmation) throw new Error('invalid-command-line');
  return parsed;
}

async function reconcileFixtures({ admin, approval, registry, persistRegistry }) {
  if (!admin || typeof admin.listUsers !== 'function' ||
      typeof admin.createUser !== 'function' || typeof persistRegistry !== 'function') {
    throw new Error('invalid-fixture-reconciliation-input');
  }
  const validatedRegistry = validateFixtureRegistry(approval, registry);

  const users = await listAllUsers(admin);
  const existing = findExistingFixtures(users);
  const nextRegistry = { ...validatedRegistry, fixtures: { ...validatedRegistry.fixtures } };
  const results = new Map();

  for (const label of FIXTURES) {
    const registeredId = validatedRegistry.fixtures[label];
    const matchingUser = existing.get(label);
    if (registeredId && (!matchingUser || matchingUser.id !== registeredId)) {
      throw new Error('fixture-registry-mismatch');
    }
    if (label !== 'ADMIN_A' && !matchingUser) {
      throw new Error('required-fixture-missing');
    }
    if (matchingUser) {
      if (!registeredId) nextRegistry.fixtures[label] = matchingUser.id;
      results.set(label, {
        id: matchingUser.id,
        status: registeredId ? 'ALREADY_EXISTS' : 'ADOPTED'
      });
    }
  }

  if (new Set(Object.values(nextRegistry.fixtures)).size !==
      Object.values(nextRegistry.fixtures).length) {
    throw new Error('duplicate-fixture-user-id');
  }

  const adopted = [...results.values()].some(result => result.status === 'ADOPTED');
  if (adopted) {
    try {
      await persistRegistry(nextRegistry);
    } catch {
      const diagnostics = [];
      for (const result of results.values()) {
        if (result.status === 'ADOPTED') result.status = 'ADOPTED_UNRECORDED';
      }
      for (const label of FIXTURES) {
        if (results.get(label)?.status === 'ADOPTED_UNRECORDED') {
          diagnostics.push({
            category: 'registry-write',
            code: 'REGISTRY_PERSIST_FAILED',
            fixture: label
          });
        } else if (!results.has(label)) {
          results.set(label, { id: '-', status: 'NOT_ATTEMPTED' });
        }
      }
      return { results, registry: validatedRegistry, diagnostics };
    }
  }

  if (!results.has('ADMIN_A')) {
    const index = FIXTURES.indexOf('ADMIN_A');
    const label = 'ADMIN_A';
    const email = expectedFixtureEmail(label);
    let password;
    try {
      password = crypto.randomBytes(32).toString('base64url');
    } catch {
      return stopReconciliation(
        results, nextRegistry, index, 'FAILED', 'password-generation', 'PASSWORD_GENERATION_FAILED'
      );
    }

    let response;
    try {
      response = await admin.createUser({ email, password, email_confirm: true });
    } catch {
      return stopReconciliation(
        results, nextRegistry, index, 'OUTCOME_UNKNOWN', 'auth-create', 'AUTH_CREATE_REQUEST_FAILED'
      );
    }
    const { data, error } = response || {};
    const id = data?.user?.id;
    if (error) {
      return stopReconciliation(
        results, nextRegistry, index, 'OUTCOME_UNKNOWN', 'auth-create', 'AUTH_CREATE_API_ERROR'
      );
    }
    if (typeof id !== 'string' || !UUID_PATTERN.test(id) ||
        data?.user?.email !== email || Object.values(nextRegistry.fixtures).includes(id)) {
      return stopReconciliation(
        results, nextRegistry, index, 'OUTCOME_UNKNOWN', 'auth-create', 'AUTH_CREATE_INVALID_RESPONSE'
      );
    }

    const updated = registryWithFixture(nextRegistry, label, id);
    updated.projectRef = approval.projectRef;
    try {
      await persistRegistry(updated);
    } catch {
      return stopReconciliation(
        results, nextRegistry, index, 'CREATED_UNRECORDED', 'registry-write', 'REGISTRY_PERSIST_FAILED'
      );
    }
    Object.assign(nextRegistry, updated);
    results.set(label, { id, status: 'CREATED' });
  }

  return { results, registry: nextRegistry, diagnostics: [] };
}

async function main() {
  const results = new Map();
  let options = {
    preflightOnly: process.argv.includes('--preflight-only'),
    expectedConfirmation: ''
  };
  let approval;
  let registry;
  try {
    options = parseCommandLine(process.argv.slice(2));
    const projectUrl = process.env.SUPABASE_URL || '';
    const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY || '';
    if (!projectUrl || !serviceRoleKey) throw new Error('missing-server-configuration');
    // All local approval, confirmation, URL, and registry checks precede Auth calls.
    approval = readApproval(options.expectedConfirmation, projectUrl);
    registry = readRegistry(approval.projectRef);
    if (Object.values(registry.fixtures).some(id => !UUID_PATTERN.test(id)) ||
        new Set(Object.values(registry.fixtures)).size !== Object.values(registry.fixtures).length) {
      throw new Error('invalid-registry-state');
    }
  } catch (error) {
    if (options.preflightOnly) {
      emitDiagnostic('preflight', diagnosticCode(error, 'LOCAL_PREFLIGHT_FAILED'));
    } else {
      for (const label of FIXTURES) results.set(label, { id: '-', status: 'FAILED' });
      emit(results);
      emitDiagnostic('preflight', diagnosticCode(error, 'LOCAL_PREFLIGHT_FAILED'));
    }
    process.exitCode = 1;
    return;
  }

  let createClient;
  try {
    ({ createClient } = require('@supabase/supabase-js'));
  } catch {
    if (options.preflightOnly) {
      emitDiagnostic('client-init', 'SUPABASE_CLIENT_UNAVAILABLE');
    } else {
      for (const label of FIXTURES) results.set(label, { id: '-', status: 'FAILED' });
      emit(results);
      emitDiagnostic('client-init', 'SUPABASE_CLIENT_UNAVAILABLE');
    }
    process.exitCode = 1;
    return;
  }

  let supabase;
  try {
    supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY, {
      auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false }
    });
  } catch {
    if (options.preflightOnly) {
      emitDiagnostic('client-init', 'SUPABASE_CLIENT_INITIALIZATION_FAILED');
    } else {
      for (const label of FIXTURES) results.set(label, { id: '-', status: 'FAILED' });
      emit(results);
      emitDiagnostic('client-init', 'SUPABASE_CLIENT_INITIALIZATION_FAILED');
    }
    process.exitCode = 1;
    return;
  }

  if (options.preflightOnly) {
    try {
      const preflight = await preflightFixtures({
        admin: supabase.auth.admin,
        approval,
        registry
      });
      for (const diagnostic of preflight.diagnostics) {
        emitDiagnostic(diagnostic.category, diagnostic.code, diagnostic.fixture);
      }
      if (!preflight.ok) process.exitCode = 1;
    } catch (error) {
      emitDiagnostic('preflight', diagnosticCode(error, 'PREFLIGHT_FAILED'));
      process.exitCode = 1;
    }
    return;
  }

  try {
    const reconciled = await reconcileFixtures({
      admin: supabase.auth.admin,
      approval,
      registry,
      persistRegistry: writeRegistry
    });
    emit(reconciled.results);
    for (const diagnostic of reconciled.diagnostics) {
      emitDiagnostic(diagnostic.category, diagnostic.code, diagnostic.fixture);
    }
    if ([...reconciled.results.values()].some(result =>
      result.status === 'FAILED' || result.status === 'NOT_ATTEMPTED' ||
      result.status === 'OUTCOME_UNKNOWN' || result.status === 'ADOPTED_UNRECORDED' ||
      result.status === 'CREATED_UNRECORDED')) {
      process.exitCode = 1;
    }
  } catch (error) {
    for (const label of FIXTURES) results.set(label, { id: '-', status: 'FAILED' });
    emit(results);
    emitDiagnostic('reconciliation', diagnosticCode(error, 'RECONCILIATION_FAILED'));
    process.exitCode = 1;
  }
}

if (require.main === module) {
  main().catch(error => {
    if (process.argv.includes('--preflight-only')) {
      emitDiagnostic('preflight', diagnosticCode(error, 'PREFLIGHT_FAILED'));
    } else {
      const results = new Map(FIXTURES.map(label => [label, { id: '-', status: 'FAILED' }]));
      emit(results);
      emitDiagnostic('reconciliation', diagnosticCode(error, 'UNCLASSIFIED'));
    }
    process.exitCode = 1;
  });
}

module.exports = {
  expectedFixtureEmail,
  findExistingFixtures,
  formatDiagnostic,
  listAllUsers,
  parseCommandLine,
  preflightFixtures,
  reconcileFixtures
};
