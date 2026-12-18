# Persistent revision history setup

## Disposable-project safety

All database setup and verification described here must use a separate, empty Supabase project created for testing. Before any database write, independently verify the project name and reference in the Supabase Dashboard. Never apply these migrations or run these database tests against production or a project containing real users or data. Stop if the target is uncertain.

## Migration order

The prerequisites are a separate, empty disposable Supabase project with its standard `auth.users` table and the Supabase roles `anon`, `authenticated`, and `service_role`, plus a trusted project administrator to use its SQL Editor. Before any write, independently confirm the selected project name and reference in the Dashboard. Apply each current repository migration file verbatim as a separate operation, in this order:

1. `supabase/brandguard_user_roles.sql`
2. `supabase/brandguard_revisions.sql`
3. `supabase/brandguard_rules.sql`

Do not copy the SQL into a second maintained migration source. The first migration creates the per-user role table, its role-assignment function, and protections against removing the last administrator. RLS is enabled without browser policies; only `service_role` receives table `SELECT`, `INSERT`, and `UPDATE`.

The second migration creates persistent revision storage, its owner/version indexes, and a `BEFORE INSERT` trigger that serializes version assignment per owner. RLS is enabled without browser policies; only `service_role` receives table CRUD privileges.

The third migration creates per-owner, per-preset brand-rule storage with JSON-object and preset-ID constraints, plus an `updated_at` trigger. RLS is enabled without browser policies; only `service_role` receives table CRUD privileges. It references `auth.users`; its placement after the role and revision migrations follows the repository's documented setup order.

After each file, run the matching read-only schema checks in `supabase/disposable_role_tests.md` and do not continue if any result differs from the documented expectation. That guide also contains the role authorization and fixture tests; those are separate from schema verification. The first-admin bootstrap is a separate write, not a prerequisite for applying the remaining migrations, and must only be performed for a verified Auth user UUID in this disposable project. Neither migrations nor bootstrap instructions are executed by the application or this document.

## Server configuration

Configure these variables in the server environment:

- `SUPABASE_URL` — URL of the same Supabase project.
- `SUPABASE_ANON_KEY` — that project's anon/publishable key, used for access-token verification and browser sign-in.
- `SUPABASE_SERVICE_ROLE_KEY` — that project's service-role key, used by the server to access role, revision, and brand-rule tables.

`SUPABASE_SERVICE_ROLE_KEY` is a privileged secret. Keep it server-side; never put it in browser code, serve it through an API, commit it, or include it in client configuration. `/api/auth/config` is intended to return only the Supabase URL and publishable key.

Set `APP_ORIGIN` only when the application is served from a custom origin that the server does not already allow. `GEMINI_API_KEY` is optional for AI checks and unrelated to revision persistence.

The database-backed APIs return a storage configuration/unavailable error until their required migrations and server variables are in place. Do not treat a successful build or mocked test as proof that the disposable database has been configured.

## Revision access behavior

- A normal user can list and delete only revisions owned by their verified account. Saving a draft sets its owner from the verified access token; identity or owner fields in the request body are ignored.
- A reviewer or admin can list shared revisions and review an existing draft.
- A review is an update to the existing draft. It does not create a new revision. Send `POST /api/revisions` with `revisionId`, `status` (`approved` or `changes_requested`), and optional `notes`. The server checks the reviewer's verified role and updates the existing row's review status and reviewer metadata.
- Clearing history deletes only the authenticated user's own revisions, including when the caller is a reviewer or admin.

See `supabase/disposable_role_tests.md` for the disposable-project schema and end-to-end verification steps. These setup steps do not connect to or modify any database by themselves.
