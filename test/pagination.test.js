'use strict';

const assert = require('node:assert/strict');
const { createSupabaseRoleStore } = require('../lib/roles.js');
const { createSupabaseRevisionStore } = require('../lib/revisions.js');

class MockQuery {
  constructor(rows) {
    this.rows = rows;
    this.filters = [];
    this.start = 0;
    this.end = Infinity;
    this.sorts = [];
  }
  select() { return this; }
  eq(field, value) { this.filters.push(row => row[field] === value); return this; }
  in(field, values) { this.filters.push(row => values.includes(row[field])); return this; }
  order(field, { ascending }) {
    this.sorts.push({ field, ascending });
    return this;
  }
  range(start, end) { this.start = start; this.end = end; return this; }
  then(resolve, reject) {
    let rows = this.rows.filter(row => this.filters.every(filter => filter(row)));
    if (this.sorts.length) rows.sort((a, b) => {
      for (const { field, ascending } of this.sorts) {
        const result = String(a[field]).localeCompare(String(b[field]));
        if (result) return ascending ? result : -result;
      }
      return 0;
    });
    const count = rows.length;
    rows = rows.slice(this.start, this.end + 1);
    return Promise.resolve({ data: rows, count, error: null }).then(resolve, reject);
  }
}

function revision(id, owner, timestamp) {
  return {
    id,
    owner_id: owner,
    created_at: timestamp,
    version_number: 1,
    title: 'Revision',
    preset_id: 'apexTech',
    content: 'content',
    score: 90,
    status: 'draft',
    issues_count: 0,
    critical_count: 0,
    warning_count: 0,
    advisory_count: 0,
    author: 'author'
  };
}

async function run() {
  const authUsers = Array.from({ length: 61 }, (_, index) => ({
    id: `user-${String(index + 1).padStart(3, '0')}`,
    email: `user${index + 1}@example.test`,
    created_at: `2026-01-${String(Math.floor(index / 2) + 1).padStart(2, '0')}T00:00:00.000Z`
  })).sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)) || b.id.localeCompare(a.id));
  const roleRows = authUsers.map((user, index) => ({ user_id: user.id, role: index % 2 ? 'user' : 'reviewer' }));
  const roleClient = {
    auth: { admin: { listUsers: async ({ page, perPage }) => ({
      data: { users: authUsers.slice((page - 1) * perPage, page * perPage) }, error: null
    }) } },
    from: () => new MockQuery(roleRows)
  };
  const roles = createSupabaseRoleStore({
    supabaseUrl: 'https://test.example.invalid', serviceRoleKey: 'test-only', clientFactory: () => roleClient
  });

  const firstUsers = await roles.listUsers(1, 25);
  const lastUsers = await roles.listUsers(3, 25);
  assert.equal(firstUsers.users.length, 25);
  assert.equal(firstUsers.pagination.hasMore, true);
  assert.equal(firstUsers.pagination.total, null);
  assert.equal(lastUsers.users.length, 11);
  assert.equal(lastUsers.pagination.hasMore, false);
  assert.equal(new Set([...firstUsers.users, ...lastUsers.users].map(user => user.id)).size, 36);
  assert.equal(firstUsers.users[0].id, authUsers[0].id, 'account ordering should be deterministic');
  console.log('✔ Auth user pages honor boundaries, stable order, lookahead and unknown totals');

  const emptyRoleClient = {
    auth: { admin: { listUsers: async () => ({ data: { users: [] }, error: null }) } },
    from: () => new MockQuery([])
  };
  const emptyRoles = createSupabaseRoleStore({
    supabaseUrl: 'https://test.example.invalid', serviceRoleKey: 'test-only', clientFactory: () => emptyRoleClient
  });
  const noUsers = await emptyRoles.listUsers(1, 25);
  assert.deepEqual(noUsers.users, []);
  assert.equal(noUsers.pagination.hasMore, false);
  console.log('✔ Empty Auth result returns an empty page');

  const allRevisions = Array.from({ length: 1205 }, (_, index) => revision(
    `revision-${String(index + 1).padStart(4, '0')}`,
    index % 2 ? 'account-a' : 'account-b',
    new Date(Date.UTC(2026, 0, 1 + Math.floor(index / 2))).toISOString()
  ));
  const revisionClient = { from: () => new MockQuery(allRevisions) };
  const revisions = createSupabaseRevisionStore({
    supabaseUrl: 'https://test.example.invalid', serviceRoleKey: 'test-only', clientFactory: () => revisionClient
  });
  const reviewerPage = await revisions.list('account-a', 'reviewer', { page: 3, pageSize: 50 });
  assert.equal(reviewerPage.revisions.length, 50);
  assert.equal(reviewerPage.pagination.total, 1205);
  assert.equal(reviewerPage.pagination.hasMore, true);
  const finalPage = await revisions.list('account-a', 'reviewer', { page: 25, pageSize: 50 });
  assert.equal(finalPage.revisions.length, 5);
  assert.equal(finalPage.pagination.hasMore, false);
  assert.notEqual(reviewerPage.revisions[0].id, reviewerPage.revisions[1].id);
  console.log('✔ Large revision datasets expose exact totals and complete page boundaries');

  const ownerPage = await revisions.list('account-a', 'user', { page: 1, pageSize: 100 });
  assert.equal(ownerPage.pagination.total, 602);
  assert.ok(ownerPage.revisions.length > 0);
  assert.ok(ownerPage.revisions.every(item => item.ownerId === 'account-a'));
  const emptyOwner = await revisions.list('unknown-account', 'user', { page: 1, pageSize: 25 });
  assert.deepEqual(emptyOwner.revisions, []);
  assert.equal(emptyOwner.pagination.total, 0);
  console.log('✔ Owner scope is applied before counting and fetching; empty owner is isolated');

  console.log('\nPagination Test Results: 4 passed, 0 failed.');
}

if (require.main === module) run().catch(error => {
  console.error(error.stack || error.message);
  process.exitCode = 1;
});

module.exports = { run };
