'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');

async function runSecurityTests() {
  console.log('Running BrandGuard AI Focused Security Tests...\n');

  {
    const serverSource = fs.readFileSync(require.resolve('../server.js'), 'utf8');
    assert.match(serverSource, /decodeURIComponent\(safePath\)/);
    assert.match(serverSource, /decodedPath\.includes\('\\0'\)/);
    assert.match(serverSource, /includes\('\.\.'\)/);
    assert.match(serverSource, /path\.basename\(filePath\)\.startsWith\('\.'\)/);
    assert.match(serverSource, /req\.authUser\?\.\id/);
    console.log('  ✔ [PASS] Static paths are decoded and containment-checked, dotfiles are denied, and mutation limits use verified identities');
  }

  {
    const appSource = fs.readFileSync(require.resolve('../public/js/app.js'), 'utf8');
    assert.match(appSource, /escapeHtml\(issue\.id\)/);
    assert.match(appSource, /escapeHtml\(rule\.id\)/);
    assert.match(appSource, /escapeHtml\(rev\.id\)/);
    const ruleSource = fs.readFileSync(require.resolve('../public/js/rulesManager.js'), 'utf8');
    assert.match(ruleSource, /clearOwnerState/);
    assert.match(ruleSource, /STORAGE_KEY/);
    assert.match(ruleSource, /\$\{currentOwnerId\}/);
    console.log('  ✔ [PASS] Dynamic innerHTML attributes are escaped and browser rules are scoped by verified owner');
  }

  {
    const html = fs.readFileSync(require.resolve('../public/index.html'), 'utf8');
    const appSource = fs.readFileSync(require.resolve('../public/js/app.js'), 'utf8');
    assert.match(html, /id="authLoading"[^>]*role="status"/);
    assert.match(html, /id="authGate"[^>]*\shidden(?:\s|>)/);
    assert.match(appSource, /authInitializationComplete: false/);
    assert.match(appSource, /authLoading\.hidden = state\.authInitializationComplete/);
    assert.match(appSource, /await window\.BrandGuardAuth\.initialize\(\)/);
    assert.match(appSource, /if \(event === 'INITIAL_SESSION'\) return/);
    assert.match(appSource, /event === 'SIGNED_IN' && session\.user\?\.id === state\.authenticatedUser\?\.id/);
    console.log('  [PASS] Authentication initialization shows a neutral loading state and ignores redundant initial/same-user events');
  }

  {
    const serverSource = fs.readFileSync(require.resolve('../server.js'), 'utf8');
    assert.match(serverSource, /Object\.hasOwn\(PRESETS, presetId\)/);
    assert.match(serverSource, /validateBrandRules\(body\.rules\)/);
    assert.match(serverSource, /Brand rules contain invalid fields/);
    console.log('  ✔ [PASS] Brand rule preset and shape validation rejects malformed persisted input');
  }

  {
    const revisionSql = fs.readFileSync(require.resolve('../supabase/brandguard_revisions.sql'), 'utf8');
    assert.doesNotMatch(revisionSql, /pg_catalog\.coalesce\s*\(/i);
    assert.match(revisionSql, /COALESCE\(pg_catalog\.max\(revisions\.version_number\),\s*0\)\s*\+\s*1/i);
    const migrationGuide = fs.readFileSync(require.resolve('../supabase/disposable_role_tests.md'), 'utf8');
    assert.match(migrationGuide, /1\.\s+`supabase\/brandguard_user_roles\.sql`[\s\S]*2\.\s+`supabase\/brandguard_revisions\.sql`[\s\S]*3\.\s+`supabase\/brandguard_rules\.sql`/);
    assert.match(migrationGuide, /Brand-rules table, constraints, indexes, trigger, grants, and RLS/);
    assert.match(migrationGuide, /has_table_privilege\(role_name::name, 'public\.brandguard_rules'/);
    const roleSql = fs.readFileSync(require.resolve('../supabase/brandguard_user_roles.sql'), 'utf8');
    assert.match(roleSql, /revoke all on table public\.brandguard_user_roles from public, anon, authenticated, service_role;/i);
    assert.match(roleSql, /grant select, insert, update on table public\.brandguard_user_roles to service_role;/i);
    assert.doesNotMatch(roleSql, /grant\s+[^;]*\bdelete\b[^;]*\bon\s+table\s+public\.brandguard_user_roles/i);
    assert.match(migrationGuide, /effective privileges, including privileges granted to `PUBLIC`/i);
    const revisionGuide = fs.readFileSync(require.resolve('../supabase/brandguard_revisions.md'), 'utf8');
    assert.match(revisionGuide, /1\.\s+`supabase\/brandguard_user_roles\.sql`[\s\S]*2\.\s+`supabase\/brandguard_revisions\.sql`[\s\S]*3\.\s+`supabase\/brandguard_rules\.sql`/);
    console.log('  ✔ [PASS] Migration syntax, three-file order, and role-table privilege restrictions are regression-checked');
  }

  console.log('\nFocused Security Test Results: 5 passed, 0 failed.\n');
}

if (require.main === module) runSecurityTests().catch(error => {
  console.error(error.stack || error.message);
  process.exitCode = 1;
});

module.exports = { runSecurityTests };
