'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {
  FIXTURES,
  FIXTURE_EMAILS,
  parseApprovalFile,
  parseFixtureRegistry,
  projectRefFromUrl,
  registryWithFixture
} = require('../scripts/fixture-safety.js');
const {
  expectedFixtureEmail,
  formatDiagnostic,
  listAllUsers,
  parseCommandLine,
  preflightFixtures,
  reconcileFixtures
} = require('../scripts/create_disposable_auth_fixtures.js');

const REF = 'abcdefghijklmnopqrst';
const UUID_A = '11111111-1111-4111-8111-111111111111';
const UUID_B = '22222222-2222-4222-8222-222222222222';
const APPROVAL = { projectName: 'BrandGuard-AI-Test', projectRef: REF };

function uuidFor(index) {
  return `${String(index).padStart(8, '0')}-1111-4111-8111-000000000001`;
}

function fixtureUser(label, index) {
  return {
    id: uuidFor(index),
    email: expectedFixtureEmail(label)
  };
}

function existingUsersExceptAdminA() {
  return FIXTURES.slice(1).map((label, index) => fixtureUser(label, index + 2));
}

function emptyRegistry() {
  return { version: 1, projectRef: REF, fixtures: {} };
}

function createMockAdmin(initialUsers = [], events = []) {
  const users = [...initialUsers];
  let nextId = 100;
  const admin = {
    users,
    events,
    failCreateEmail: null,
    errorAfterCreateEmail: null,
    throwAfterCreateEmail: null,
    async listUsers({ page, perPage }) {
      events.push(`list:${page}`);
      const start = (page - 1) * perPage;
      return { data: { users: users.slice(start, start + perPage) }, error: null };
    },
    async createUser(attributes) {
      events.push(`create:${attributes.email}`);
      if (attributes.email === admin.failCreateEmail) {
        return { data: { user: null }, error: new Error('mock create failure') };
      }
      if (users.some(user => user.email === attributes.email)) {
        return { data: { user: null }, error: new Error('already registered') };
      }
      while (users.some(user => user.id === uuidFor(nextId))) nextId += 1;
      const user = { id: uuidFor(nextId), email: attributes.email };
      nextId += 1;
      users.push(user);
      if (attributes.email === admin.throwAfterCreateEmail) {
        throw new Error('mock timeout after create');
      }
      if (attributes.email === admin.errorAfterCreateEmail) {
        return { data: { user: null }, error: new Error('mock error after create') };
      }
      return { data: { user }, error: null };
    }
  };
  return admin;
}

function createRegistryWriter(events = []) {
  const saved = [];
  const writer = {
    saved,
    calls: 0,
    fail: false,
    failOnCall: null,
    async persist(registry) {
      writer.calls += 1;
      events.push('persist');
      if (writer.fail || writer.calls === writer.failOnCall) {
        throw new Error('mock registry write failure');
      }
      saved.push(JSON.parse(JSON.stringify(registry)));
    }
  };
  return writer;
}

test('approval parser accepts only the exact disposable project schema', () => {
  assert.deepEqual(parseApprovalFile(JSON.stringify({
    projectName: 'BrandGuard-AI-Test', projectRef: REF
  })), { projectName: 'BrandGuard-AI-Test', projectRef: REF });
  assert.throws(() => parseApprovalFile(JSON.stringify({ projectName: 'production', projectRef: REF })));
  assert.throws(() => parseApprovalFile(JSON.stringify({
    projectName: 'BrandGuard-AI-Test', projectRef: REF, extra: true
  })));
  assert.throws(() => parseApprovalFile('{'));
});

test('URL reference parser accepts only a Supabase project URL with a valid host reference', () => {
  assert.equal(projectRefFromUrl(`https://${REF}.supabase.co`), REF);
  assert.throws(() => projectRefFromUrl('https://example.com'));
  assert.throws(() => projectRefFromUrl(`http://${REF}.supabase.co`));
  assert.throws(() => projectRefFromUrl(`https://${REF}.supabase.co.evil.example`));
});

test('registry accepts only known labels and valid unique UUIDs', () => {
  const valid = parseFixtureRegistry(JSON.stringify({
    version: 1, projectRef: REF, fixtures: { ADMIN_A: UUID_A }
  }));
  assert.deepEqual(valid.fixtures, { ADMIN_A: UUID_A });
  assert.throws(() => parseFixtureRegistry(JSON.stringify({
    version: 1, projectRef: REF, fixtures: { OTHER: UUID_A }
  })));
  assert.throws(() => parseFixtureRegistry(JSON.stringify({
    version: 1, projectRef: REF, fixtures: { ADMIN_A: UUID_A, ADMIN_B: UUID_A }
  })));
  assert.throws(() => registryWithFixture(valid, 'ADMIN_B', UUID_A));
  assert.deepEqual(FIXTURES, ['ADMIN_A', 'ADMIN_B', 'USER_C', 'USER_D', 'USER_E', 'USER_F']);
});

test('fixture labels map to the exact approved test-account allowlist', () => {
  assert.deepEqual(FIXTURE_EMAILS, {
    ADMIN_A: 'admin-a@brandguard-test.invalid',
    ADMIN_B: 'admin-b@brandguard-test.invalid',
    USER_C: 'user-c@brandguard-test.invalid',
    USER_D: 'user-d@brandguard-test.invalid',
    USER_E: 'user-e@brandguard-test.invalid',
    USER_F: 'user-f@brandguard-test.invalid'
  });
  assert.deepEqual(FIXTURES, Object.keys(FIXTURE_EMAILS));
  assert.throws(() => expectedFixtureEmail('PERSONAL_GMAIL'));
});

test('diagnostics expose only allowlisted category, code, and fixture values', () => {
  assert.equal(
    formatDiagnostic('auth-create', 'AUTH_CREATE_API_ERROR', 'ADMIN_A'),
    'DIAGNOSTIC category=auth-create code=AUTH_CREATE_API_ERROR fixture=ADMIN_A'
  );
  const sanitized = formatDiagnostic('secret-value', 'password-token', 'personal@example.test');
  assert.equal(
    sanitized,
    'DIAGNOSTIC category=reconciliation code=UNCLASSIFIED fixture=ALL'
  );
  assert.doesNotMatch(sanitized, /secret-value|password-token|personal@gmail\.com/);
});

test('preflight command parsing requires explicit project confirmation', () => {
  assert.deepEqual(parseCommandLine([
    '--preflight-only', '--confirm-project-ref', REF
  ]), { preflightOnly: true, expectedConfirmation: REF });
  assert.deepEqual(parseCommandLine([
    '--confirm-project-ref', REF
  ]), { preflightOnly: false, expectedConfirmation: REF });
  assert.throws(() => parseCommandLine(['--preflight-only']));
  assert.throws(() => parseCommandLine(['--preflight-only', '--preflight-only']));
});

test('duplicate registry UUIDs stop before Auth listing or writes', async () => {
  const admin = createMockAdmin();
  const writer = createRegistryWriter();
  const registry = {
    ...emptyRegistry(),
    fixtures: { ADMIN_A: UUID_A, ADMIN_B: UUID_A }
  };

  await assert.rejects(reconcileFixtures({
    admin, approval: APPROVAL, registry, persistRegistry: writer.persist
  }), /invalid-fixture-registry/);

  assert.deepEqual(admin.events, []);
  assert.equal(writer.saved.length, 0);
});

test('creator validates local safety inputs before client initialization and lists users before creating', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'create_disposable_auth_fixtures.js'), 'utf8');
  const mainSource = source.slice(source.indexOf('async function main()'));
  const approvalCheck = mainSource.indexOf('approval = readApproval(');
  const registryCheck = mainSource.indexOf('registry = readRegistry(');
  const clientLoad = mainSource.indexOf("require('@supabase/supabase-js')");
  const clientCreate = mainSource.indexOf('createClient(');
  const preflightCall = mainSource.indexOf('await preflightFixtures(');
  const preflightBranch = mainSource.lastIndexOf('if (options.preflightOnly) {', preflightCall);
  const preflightReturn = mainSource.indexOf('    return;\n  }\n\n  try {', preflightBranch);
  const reconcileCall = mainSource.indexOf('await reconcileFixtures(');
  const reconcileSource = source.slice(source.indexOf('async function reconcileFixtures('));
  const listUsers = reconcileSource.indexOf('await listAllUsers(admin)');
  const createUser = reconcileSource.indexOf('await admin.createUser(');
  assert.ok(approvalCheck >= 0 && registryCheck > approvalCheck);
  assert.ok(approvalCheck < clientLoad);
  assert.ok(registryCheck < clientLoad);
  assert.ok(clientCreate >= 0 && reconcileCall > clientCreate);
  assert.ok(preflightCall >= 0 && reconcileCall > preflightCall);
  assert.ok(preflightBranch >= 0 && preflightBranch < preflightCall && preflightReturn > preflightCall);
  assert.ok(preflightReturn < reconcileCall);
  assert.ok(listUsers >= 0 && createUser > listUsers);
  assert.doesNotMatch(source, /\.eq\(['"]email['"]|console\.(log|error)\([^\n]*(password|serviceRoleKey|token)/i);
  assert.match(source, /console\.log\(`\$\{label\} \$\{result\.status\}`\)/);
  assert.match(source, /status: 'CREATED'/);
  assert.match(source, /status: registeredId \? 'ALREADY_EXISTS' : 'ADOPTED'/);
  assert.match(source, /status: 'FAILED'/);
  assert.match(source, /OUTCOME_UNKNOWN/);
  const preflightSource = source.slice(
    source.indexOf('async function preflightFixtures('),
    source.indexOf('function stopReconciliation(')
  );
  assert.doesNotMatch(preflightSource, /createUser|persistRegistry|writeRegistry/);
});

test('adopts all existing exact fixture addresses without creating users', async () => {
  const users = FIXTURES.map((label, index) => fixtureUser(label, index + 1));
  const admin = createMockAdmin(users);
  const writer = createRegistryWriter();
  const result = await reconcileFixtures({
    admin, approval: APPROVAL, registry: emptyRegistry(), persistRegistry: writer.persist
  });

  assert.equal(admin.events.some(event => event.startsWith('create:')), false);
  assert.equal(writer.saved.length, 1);
  assert.deepEqual(Object.keys(result.registry.fixtures), [...FIXTURES]);
  assert.ok([...result.results.values()].every(item => item.status === 'ADOPTED'));
});

test('creates only missing ADMIN_A after all five required accounts are listed', async () => {
  const admin = createMockAdmin(existingUsersExceptAdminA());
  const writer = createRegistryWriter();
  const result = await reconcileFixtures({
    admin, approval: APPROVAL, registry: emptyRegistry(), persistRegistry: writer.persist
  });

  assert.deepEqual(admin.events.slice(0, 1), ['list:1']);
  assert.deepEqual(
    admin.events.filter(event => event.startsWith('create:')),
    [`create:${expectedFixtureEmail('ADMIN_A')}`]
  );
  assert.equal(Object.keys(result.registry.fixtures).length, FIXTURES.length);
  assert.equal(result.results.get('ADMIN_A').status, 'CREATED');
  assert.ok(FIXTURES.slice(1).every(label => result.results.get(label).status === 'ADOPTED'));
});

test('preflight verifies required accounts and ADMIN_A without writes or creates', async () => {
  const admin = createMockAdmin(existingUsersExceptAdminA());
  const writer = createRegistryWriter();
  const result = await preflightFixtures({
    admin,
    approval: APPROVAL,
    registry: emptyRegistry(),
    persistRegistry: writer.persist
  });

  assert.equal(result.ok, true);
  assert.deepEqual(
    result.diagnostics.map(item => [item.code, item.fixture]),
    [
      ['ADMIN_A_MISSING', 'ADMIN_A'],
      ...FIXTURES.slice(1).map(label => ['REQUIRED_ACCOUNT_VERIFIED', label]),
      ['PREFLIGHT_COMPLETE', 'ALL']
    ]
  );
  assert.deepEqual(admin.events, ['list:1']);
  assert.equal(writer.calls, 0);
});

test('preflight reports ADMIN_A present and missing required accounts without writes', async () => {
  const existing = [
    fixtureUser('ADMIN_A', 1),
    ...existingUsersExceptAdminA().filter(user => user.email !== expectedFixtureEmail('USER_F'))
  ];
  const admin = createMockAdmin(existing);
  const writer = createRegistryWriter();
  const result = await preflightFixtures({
    admin, approval: APPROVAL, registry: emptyRegistry(), persistRegistry: writer.persist
  });

  assert.equal(result.ok, false);
  assert.ok(result.diagnostics.some(item =>
    item.code === 'ADMIN_A_PRESENT' && item.fixture === 'ADMIN_A'
  ));
  assert.ok(result.diagnostics.some(item =>
    item.code === 'REQUIRED_ACCOUNT_MISSING' && item.fixture === 'USER_F'
  ));
  assert.ok(result.diagnostics.some(item => item.code === 'PREFLIGHT_FAILED'));
  assert.deepEqual(admin.events, ['list:1']);
  assert.equal(writer.calls, 0);
});

test('missing required existing accounts stop before registry or Auth writes', async () => {
  const admin = createMockAdmin([fixtureUser('USER_C', 3)]);
  const writer = createRegistryWriter();

  await assert.rejects(reconcileFixtures({
    admin, approval: APPROVAL, registry: emptyRegistry(), persistRegistry: writer.persist
  }), /required-fixture-missing/);

  assert.equal(admin.events.some(event => event.startsWith('create:')), false);
  assert.equal(writer.saved.length, 0);
});

test('paginates through the complete Auth user list before reconciliation', async () => {
  const firstPage = Array.from({ length: 1000 }, (_, index) => ({ id: `other-${index}` }));
  const pages = [];
  const admin = {
    async listUsers({ page, perPage }) {
      pages.push(page);
      return {
        data: { users: page === 1 ? firstPage : [{ id: UUID_A, email: expectedFixtureEmail('ADMIN_A') }] },
        error: null
      };
    }
  };
  const users = await listAllUsers(admin);

  assert.deepEqual(pages, [1, 2]);
  assert.equal(users.length, 1001);
  assert.equal(users[1000].email, expectedFixtureEmail('ADMIN_A'));
});

test('requests another page after an exactly full final page', async () => {
  const finalPage = Array.from({ length: 1000 }, (_, index) => ({
    id: `final-page-${index}`,
    email: `user-${index}@example.com`
  }));
  const pages = [];
  const admin = {
    async listUsers({ page }) {
      pages.push(page);
      return { data: { users: page === 1 ? finalPage : [] }, error: null };
    }
  };

  const users = await listAllUsers(admin);

  assert.deepEqual(pages, [1, 2]);
  assert.equal(users.length, 1000);
});

test('completes all Auth pages before persisting adopted fixtures', async () => {
  const events = [];
  const initialUsers = Array.from({ length: 1000 }, (_, index) => ({
    id: `unrelated-${index}`,
    email: `user-${index}@example.com`
  }));
  for (let index = 0; index < FIXTURES.length - 1; index += 1) {
    initialUsers.push(fixtureUser(FIXTURES[index + 1], 1001 + index));
  }
  const admin = createMockAdmin(initialUsers, events);
  const writer = createRegistryWriter(events);

  await reconcileFixtures({
    admin, approval: APPROVAL, registry: emptyRegistry(), persistRegistry: writer.persist
  });

  assert.ok(events.indexOf('list:2') < events.indexOf('persist'));
  assert.ok(events.indexOf('persist') < events.findIndex(event => event.startsWith('create:')));
});

test('stops when Auth pagination repeats user IDs', async () => {
  const repeatedPage = Array.from({ length: 1000 }, (_, index) => ({ id: `repeated-${index}` }));
  const pages = [];
  const admin = {
    async listUsers({ page }) {
      pages.push(page);
      return { data: { users: repeatedPage }, error: null };
    }
  };

  await assert.rejects(listAllUsers(admin), /auth-user-pagination-no-progress/);
  assert.deepEqual(pages, [1, 2]);
});

test('stops at the configured Auth pagination page limit', async () => {
  const pages = [];
  const admin = {
    async listUsers({ page, perPage }) {
      pages.push(page);
      return {
        data: {
          users: Array.from({ length: perPage }, (_, index) => ({ id: `${page}-${index}` }))
        },
        error: null
      };
    }
  };

  await assert.rejects(listAllUsers(admin), /auth-user-pagination-limit/);
  assert.equal(pages.length, 100);
  assert.equal(pages[pages.length - 1], 100);
});

test('Auth listing API errors stop before registry or user writes', async () => {
  const events = [];
  const writer = createRegistryWriter();
  const admin = {
    async listUsers() {
      events.push('list');
      return { data: null, error: new Error('mock list failure') };
    },
    async createUser() {
      events.push('create');
      return { data: { user: null }, error: null };
    }
  };

  await assert.rejects(reconcileFixtures({
    admin, approval: APPROVAL, registry: emptyRegistry(), persistRegistry: writer.persist
  }), /auth-user-list-failed/);

  assert.deepEqual(events, ['list']);
  assert.equal(writer.saved.length, 0);
});

test('duplicate Auth user IDs stop reconciliation before writes', async () => {
  const duplicateId = uuidFor(1);
  const admin = createMockAdmin([
    { id: duplicateId, email: expectedFixtureEmail('ADMIN_A') },
    { id: duplicateId, email: expectedFixtureEmail('ADMIN_B') }
  ]);
  const writer = createRegistryWriter();

  await assert.rejects(reconcileFixtures({
    admin, approval: APPROVAL, registry: emptyRegistry(), persistRegistry: writer.persist
  }), /auth-user-pagination-no-progress/);

  assert.equal(admin.events.some(event => event.startsWith('create:')), false);
  assert.equal(writer.saved.length, 0);
});

test('registry UUID must match the Auth user at its expected fixture email', async () => {
  const admin = createMockAdmin(existingUsersExceptAdminA());
  const writer = createRegistryWriter();
  const registry = { ...emptyRegistry(), fixtures: { USER_E: UUID_A } };

  await assert.rejects(reconcileFixtures({
    admin, approval: APPROVAL, registry, persistRegistry: writer.persist
  }), /fixture-registry-mismatch/);

  assert.equal(admin.events.some(event => event.startsWith('create:')), false);
  assert.equal(writer.saved.length, 0);
});

test('adopts the five required accounts and creates only ADMIN_A', async () => {
  const existing = existingUsersExceptAdminA();
  const admin = createMockAdmin(existing);
  const writer = createRegistryWriter();
  const result = await reconcileFixtures({
    admin, approval: APPROVAL, registry: emptyRegistry(), persistRegistry: writer.persist
  });
  const createEvents = admin.events.filter(event => event.startsWith('create:'));

  assert.deepEqual(createEvents, [`create:${expectedFixtureEmail('ADMIN_A')}`]);
  assert.ok(FIXTURES.slice(1).every(label => result.results.get(label).status === 'ADOPTED'));
  assert.equal(result.results.get('ADMIN_A').status, 'CREATED');
  assert.equal(Object.keys(result.registry.fixtures).length, FIXTURES.length);
  assert.ok(admin.events.indexOf('list:1') < admin.events.findIndex(event => event.startsWith('create:')));
});

test('ignores unrelated accounts and never creates or adopts them', async () => {
  const writer = createRegistryWriter();
  const personalGmail = { id: 'personal-account', email: 'unrelated.personal@example.test' };
  const unrelatedAdmin = createMockAdmin([
    ...existingUsersExceptAdminA(),
    personalGmail,
    {
      id: UUID_A,
      email: `brandguard-ai-${REF}-unknown@example.com`
    }
  ]);

  const result = await reconcileFixtures({
    admin: unrelatedAdmin,
    approval: APPROVAL,
    registry: emptyRegistry(),
    persistRegistry: writer.persist
  });

  assert.equal(result.results.get('ADMIN_A').status, 'CREATED');
  assert.ok(unrelatedAdmin.users.includes(personalGmail));
  assert.equal(unrelatedAdmin.users.filter(user => user.email === personalGmail.email).length, 1);
  assert.equal(
    unrelatedAdmin.events.filter(event => event === `create:${personalGmail.email}`).length,
    0
  );
  assert.equal(
    unrelatedAdmin.events.filter(event => event === `create:${expectedFixtureEmail('ADMIN_A')}`).length,
    1
  );
  assert.equal(writer.saved.length, 2);
});

test('duplicate allowlisted accounts stop before registry or Auth writes', async () => {
  const writer = createRegistryWriter();
  const ambiguousAdmin = createMockAdmin([
    ...existingUsersExceptAdminA(),
    fixtureUser('ADMIN_A', 1),
    { ...fixtureUser('ADMIN_A', 2), id: UUID_B }
  ]);
  await assert.rejects(reconcileFixtures({
    admin: ambiguousAdmin,
    approval: APPROVAL,
    registry: emptyRegistry(),
    persistRegistry: writer.persist
  }));
  assert.equal(ambiguousAdmin.events.some(event => event.startsWith('create:')), false);
  assert.equal(writer.saved.length, 0);
});

test('createUser failure reports partial completion by fixture status', async () => {
  const admin = createMockAdmin(existingUsersExceptAdminA());
  admin.failCreateEmail = expectedFixtureEmail('ADMIN_A');
  const writer = createRegistryWriter();

  const result = await reconcileFixtures({
    admin, approval: APPROVAL, registry: emptyRegistry(), persistRegistry: writer.persist
  });

  assert.equal(result.results.get('ADMIN_A').status, 'OUTCOME_UNKNOWN');
  assert.ok(FIXTURES.slice(1).every(label => result.results.get(label).status === 'ADOPTED'));
  assert.deepEqual(result.diagnostics, [{
    category: 'auth-create',
    code: 'AUTH_CREATE_API_ERROR',
    fixture: 'ADMIN_A'
  }]);
  assert.deepEqual(Object.keys(writer.saved[0].fixtures), FIXTURES.slice(1));
  assert.equal(admin.users.length, FIXTURES.length - 1);
  assert.deepEqual(
    admin.events.filter(event => event.startsWith('create:')),
    [`create:${expectedFixtureEmail('ADMIN_A')}`]
  );
});

test('ambiguous create results report unknown and a rerun adopts the account', async () => {
  for (const outcome of ['error', 'timeout']) {
    const admin = createMockAdmin(existingUsersExceptAdminA());
    const email = expectedFixtureEmail('ADMIN_A');
    admin.errorAfterCreateEmail = outcome === 'error' ? email : null;
    admin.throwAfterCreateEmail = outcome === 'timeout' ? email : null;
    const writer = createRegistryWriter();

    const partial = await reconcileFixtures({
      admin, approval: APPROVAL, registry: emptyRegistry(), persistRegistry: writer.persist
    });

    assert.equal(partial.results.get('ADMIN_A').status, 'OUTCOME_UNKNOWN');
    assert.ok(admin.users.some(user => user.email === email));
    assert.ok(FIXTURES.slice(1).every(label => partial.results.get(label).status === 'ADOPTED'));
    assert.deepEqual(partial.diagnostics, [{
      category: 'auth-create',
      code: outcome === 'error' ? 'AUTH_CREATE_API_ERROR' : 'AUTH_CREATE_REQUEST_FAILED',
      fixture: 'ADMIN_A'
    }]);

    admin.errorAfterCreateEmail = null;
    admin.throwAfterCreateEmail = null;
    const rerun = await reconcileFixtures({
      admin,
      approval: APPROVAL,
      registry: writer.saved[writer.saved.length - 1],
      persistRegistry: writer.persist
    });

    assert.equal(rerun.results.get('ADMIN_A').status, 'ADOPTED');
    assert.equal(admin.users.filter(user => user.email === email).length, 1);
    assert.equal(
      admin.events.filter(event => event === `create:${email}`).length,
      1
    );
  }
});

test('adoption persistence failure is reported without attempting creates', async () => {
  const admin = createMockAdmin(existingUsersExceptAdminA());
  const writer = createRegistryWriter();
  writer.fail = true;

  const partial = await reconcileFixtures({
    admin, approval: APPROVAL, registry: emptyRegistry(), persistRegistry: writer.persist
  });

  assert.equal(partial.results.get('ADMIN_A').status, 'NOT_ATTEMPTED');
  assert.ok(FIXTURES.slice(1).every(label => partial.results.get(label).status === 'ADOPTED_UNRECORDED'));
  assert.deepEqual(
    partial.diagnostics.map(item => item.fixture),
    FIXTURES.slice(1)
  );
  assert.ok(partial.diagnostics.every(item =>
    item.category === 'registry-write' && item.code === 'REGISTRY_PERSIST_FAILED'
  ));
  assert.equal(admin.events.some(event => event.startsWith('create:')), false);
  assert.equal(writer.saved.length, 0);

  writer.fail = false;
  const rerun = await reconcileFixtures({
    admin, approval: APPROVAL, registry: emptyRegistry(), persistRegistry: writer.persist
  });

  assert.equal(rerun.results.get('ADMIN_A').status, 'CREATED');
  assert.equal(admin.users.filter(user => user.email === expectedFixtureEmail('ADMIN_A')).length, 1);
});

test('create persistence failure is reported and rerun adopts without duplication', async () => {
  const admin = createMockAdmin(existingUsersExceptAdminA());
  const writer = createRegistryWriter();
  writer.failOnCall = 2;

  const partial = await reconcileFixtures({
    admin, approval: APPROVAL, registry: emptyRegistry(), persistRegistry: writer.persist
  });

  assert.equal(partial.results.get('ADMIN_A').status, 'CREATED_UNRECORDED');
  assert.ok(FIXTURES.slice(1).every(label => partial.results.get(label).status === 'ADOPTED'));
  assert.deepEqual(partial.diagnostics, [{
    category: 'registry-write',
    code: 'REGISTRY_PERSIST_FAILED',
    fixture: 'ADMIN_A'
  }]);
  assert.equal(admin.users.length, FIXTURES.length);
  assert.deepEqual(Object.keys(writer.saved[0].fixtures), FIXTURES.slice(1));

  writer.fail = false;
  writer.failOnCall = null;
  const rerun = await reconcileFixtures({
    admin, approval: APPROVAL, registry: writer.saved[0], persistRegistry: writer.persist
  });

  assert.equal(rerun.results.get('ADMIN_A').status, 'ADOPTED');
  assert.equal(admin.users.filter(user => user.email === expectedFixtureEmail('ADMIN_A')).length, 1);
  assert.equal(admin.users.length, FIXTURES.length);
});

test('rerun after partial creation recognizes saved fixtures without duplicates', async () => {
  const admin = createMockAdmin(existingUsersExceptAdminA());
  admin.failCreateEmail = expectedFixtureEmail('ADMIN_A');
  const writer = createRegistryWriter();
  const partial = await reconcileFixtures({
    admin, approval: APPROVAL, registry: emptyRegistry(), persistRegistry: writer.persist
  });
  const firstUserId = admin.users.find(user => user.email === expectedFixtureEmail('ADMIN_B')).id;
  const firstCreateCount = admin.events.filter(event => event.startsWith('create:')).length;

  admin.failCreateEmail = null;
  const rerun = await reconcileFixtures({
    admin,
    approval: APPROVAL,
    registry: writer.saved[writer.saved.length - 1],
    persistRegistry: writer.persist
  });

  assert.equal(partial.results.get('ADMIN_A').status, 'OUTCOME_UNKNOWN');
  assert.equal(partial.results.get('ADMIN_B').status, 'ADOPTED');
  assert.equal(rerun.results.get('ADMIN_B').status, 'ALREADY_EXISTS');
  assert.equal(rerun.results.get('ADMIN_B').id, firstUserId);
  assert.equal(admin.users.length, FIXTURES.length);
  assert.equal(
    admin.events.filter(event => event === `create:${expectedFixtureEmail('ADMIN_A')}`).length,
    2
  );
  assert.equal(
    admin.events.filter(event => event.startsWith('create:')).length,
    firstCreateCount + 1
  );
});

test('reruns verify recorded fixtures and create no duplicate users', async () => {
  const admin = createMockAdmin(existingUsersExceptAdminA());
  const writer = createRegistryWriter();
  const firstRun = await reconcileFixtures({
    admin, approval: APPROVAL, registry: emptyRegistry(), persistRegistry: writer.persist
  });
  const createdCount = admin.users.length;
  const createCount = admin.events.filter(event => event.startsWith('create:')).length;
  const secondRun = await reconcileFixtures({
    admin, approval: APPROVAL, registry: firstRun.registry, persistRegistry: writer.persist
  });

  assert.equal(createdCount, FIXTURES.length);
  assert.equal(admin.events.filter(event => event.startsWith('create:')).length, createCount);
  assert.ok([...secondRun.results.values()].every(item => item.status === 'ALREADY_EXISTS'));
});
