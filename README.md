# Punchboard

[![CI](https://github.com/workflo17/punchboard/actions/workflows/ci.yml/badge.svg)](https://github.com/workflo17/punchboard/actions/workflows/ci.yml)

Active jobs and punch lists for a contractor. An owner runs the board, crew work the list from
a phone on site, and the homeowner watches progress through a link that is not an account.

The demo this grew out of kept everything in `localStorage`, which meant one browser, one
person, and nothing to lose but also nothing to share. This version has accounts, roles and a
real database, and the interesting part is where the tenant boundary lives.

## The one idea worth reading the code for

Isolation is a database rule here, not an application habit.

Every org-scoped table has row level security enabled **and forced**, and every policy compares
`org_id` against a setting pinned for the length of one transaction. The application connects
as `punchboard_app`, a role that owns no tables, so it cannot disable a policy or write a new
one. Look at `src/store.ts` and notice what the queries do not contain:

```sql
select id, name from job where id = $1
```

No `and org_id = $2`. The policy adds it, on every table, for every statement. A forgotten
`WHERE` clause returns zero rows instead of another company's punch list, and a job id typed
into the address bar is simply not found.

That claim is only worth as much as its tests, so `test/rls.test.ts` writes the queries the way
a tired developer writes them and asserts they come back empty:

| The attempt | What happens |
| --- | --- |
| `select id from job` with no filter | only this org's jobs |
| `select * from job where id = <their id>` | zero rows |
| `update job set name = 'STOLEN' where id = <their id>` | nothing changes |
| `delete from punch_item where id = <their id>` | still there |
| `insert into job (org_id, ...) values (<their org>, ...)` | refused by the policy |
| forgetting to set the org at all | zero rows, not every row |
| `app.org_id` set to `1' or '1'='1` | zero rows |
| `alter table job disable row level security` | permission denied |
| `create policy sneaky on job using (true)` | permission denied |

Auth is the deliberate exception. Finding a user by email has to happen before an org is known,
so those queries run on the owner connection. They are confined to `src/auth.ts`, and that is
the whole list.

## Roles

| | Owner | Crew | Client |
| --- | --- | --- | --- |
| See the board and day sheet | yes | yes | scoped to their link |
| Add and close punch items | yes | yes | no |
| Create and delete jobs | yes | no | no |
| Move a job's phase | yes | yes | no |
| Add or disable an account | yes | no | no |
| Mint or revoke a client link | yes | no | no |

A client never gets an account. They get a capability: one link, read only, scoped to a single
job or the whole board, revocable, and optionally dated. `src/rbac.ts` is the whole permission
model as pure data with no database anywhere near it, which is why `test/rbac.test.ts` can walk
every role against every action.

## Running it

```bash
npm install
npm run seed     # a contractor, two accounts, seven jobs
npm run dev      # http://localhost:4851
```

Sign in as `don@lamont.test` / `punchboard-demo` for the owner, or `ray@lamont.test` with the
same password to see the same board as crew, with the controls a crew member does not get
simply absent rather than present and refused.

## No database to install

With `DATABASE_URL` unset the app runs [PGlite](https://pglite.dev), which is Postgres 18
compiled to WebAssembly and living inside the node process. It is not a mock: roles, policies,
`FORCE ROW LEVEL SECURITY` and `set_config` behave the way they do on a server, which is the
only reason the isolation tests above prove anything.

Set `DATABASE_URL` and the same code talks to a real Postgres through `pg`. `src/db.ts` is the
seam, about thirty lines of it. `GET /healthz` reports which one is live.

The practical effect is that `npm test` needs no container, no service and no account, and CI
is a checkout, an install and two commands.

```bash
npm test         # 75 tests
npm run typecheck
```

## What is in the box

```
migrations/001_init.sql   schema, roles, policies. The load-bearing file.
src/db.ts                 one query interface over PGlite and pg, plus withOrg
src/migrate.ts            ordered migrations, checksummed so an edited one is an error
src/auth.ts               scrypt passwords, hashed session and share tokens, resets
src/rbac.ts               the permission matrix, pure data
src/store.ts              every read and write, all of it through withOrg
src/server.ts             Fastify routes, cookies, error handling
src/views.ts              server-rendered HTML, no client framework
test/                     75 tests: rbac, auth, isolation, and the HTTP surface
```

Some deliberate choices. Passwords are scrypt from node's own crypto, so there is no native
module to compile in CI. Sessions, resets and share links store a SHA-256 of the token and
never the token, so a leaked backup cannot be replayed as a login. Resetting a password revokes
every other session, which is the point of resetting it. A wrong password and an unknown
account take the same path and return the same message, so the login form cannot be used to
find out who has an account. Every mutation is a POST from a plain form with a `SameSite=Lax`
cookie, which is what stops another site posting them on a signed-in visitor's behalf, and it
also means the whole app works with JavaScript off and one bar of signal in a basement, which
is where punch lists actually get written.

## Not built yet

Photo attachments on punch items, which needs object storage and is the obvious next thing.
Email delivery: password reset issues a real single-use token, but with no mailer configured
the link is written to the log and shown on screen in development only. Realtime push, so a
client watching the link sees an item close without reloading.
