-- Punchboard, initial schema.
--
-- The load-bearing idea in this file is that tenant isolation is a database
-- rule, not an application habit. Every org-scoped table has RLS switched on
-- and FORCED, and every policy compares org_id against a per-transaction
-- setting. The application connects as punchboard_app, which owns nothing, so
-- a missing WHERE clause returns zero rows instead of somebody else's job.
--
-- Auth is the deliberate exception. Looking a user up by email has to happen
-- before an org is known, so those few queries run on the owner connection.
-- They are confined to src/auth.ts and there are tests that prove the tenant
-- queries cannot do the same.

create table org (
  id          bigint generated always as identity primary key,
  name        text not null check (length(trim(name)) > 0),
  created_at  timestamptz not null default now()
);

-- 'owner' runs the company: jobs, punch items, people, share links.
-- 'crew'  works the list: sees the board, adds and closes items, cannot
--          delete a job or touch who has an account.
create table app_user (
  id             bigint generated always as identity primary key,
  org_id         bigint not null references org(id) on delete cascade,
  email          text not null check (position('@' in email) > 1),
  name           text not null,
  role           text not null check (role in ('owner', 'crew')),
  password_hash  text not null,
  created_at     timestamptz not null default now(),
  disabled_at    timestamptz
);
create unique index app_user_email_key on app_user (lower(email));
create index app_user_org_idx on app_user (org_id);

-- Sessions store a hash, never the token itself. A stolen database backup
-- cannot be replayed as a login.
create table session (
  id          bigint generated always as identity primary key,
  user_id     bigint not null references app_user(id) on delete cascade,
  token_hash  text not null unique,
  created_at  timestamptz not null default now(),
  expires_at  timestamptz not null,
  revoked_at  timestamptz
);
create index session_user_idx on session (user_id);

create table password_reset (
  id          bigint generated always as identity primary key,
  user_id     bigint not null references app_user(id) on delete cascade,
  token_hash  text not null unique,
  created_at  timestamptz not null default now(),
  expires_at  timestamptz not null,
  used_at     timestamptz
);

create table job (
  id          bigint generated always as identity primary key,
  org_id      bigint not null references org(id) on delete cascade,
  num         text not null,
  name        text not null check (length(trim(name)) > 0),
  client      text not null default '',
  address     text not null default '',
  crew        text not null default '',
  notes       text not null default '',
  phase       text not null default 'active'
              check (phase in ('bidding','scheduled','active','punchout','hold','done')),
  target      date,
  created_at  timestamptz not null default now()
);
create index job_org_phase_idx on job (org_id, phase);

create table punch_item (
  id          bigint generated always as identity primary key,
  org_id      bigint not null references org(id) on delete cascade,
  job_id      bigint not null references job(id) on delete cascade,
  body        text not null check (length(trim(body)) > 0),
  done        boolean not null default false,
  done_at     timestamptz,
  due         date,
  assignee    text not null default '',
  blocked_on  text not null default '',
  position    integer not null default 0,
  created_at  timestamptz not null default now()
);
create index punch_item_job_idx on punch_item (job_id, position);
create index punch_item_org_open_idx on punch_item (org_id, done, due);

-- A client never gets an account. They get a capability: one signed-off link,
-- read only, revocable, optionally scoped to a single job and to a date.
create table share_link (
  id          bigint generated always as identity primary key,
  org_id      bigint not null references org(id) on delete cascade,
  job_id      bigint references job(id) on delete cascade,
  token_hash  text not null unique,
  label       text not null default '',
  created_at  timestamptz not null default now(),
  expires_at  timestamptz,
  revoked_at  timestamptz
);
create index share_link_org_idx on share_link (org_id);

-- ---------------------------------------------------------------------------
-- The application role. It logs in, it owns nothing, and it cannot turn a
-- policy off, because only a table's owner can.
-- ---------------------------------------------------------------------------
create role punchboard_app nologin;

grant select, insert, update, delete on job, punch_item, share_link to punchboard_app;
-- an owner adds and disables crew, so insert and update, but never delete:
-- a person who worked a job stays attached to the punch items they closed.
grant select, insert, update on app_user to punchboard_app;
grant select, update on org to punchboard_app;

-- ---------------------------------------------------------------------------
-- Row level security. FORCE matters: without it the owner of the table skips
-- every policy, and in a small deployment the owner is who runs the migration
-- and is one config mistake away from being who serves the requests.
-- ---------------------------------------------------------------------------
create or replace function current_org() returns bigint
language sql stable as $$
  select nullif(current_setting('app.org_id', true), '')::bigint
$$;

alter table org        enable row level security;
alter table app_user   enable row level security;
alter table job        enable row level security;
alter table punch_item enable row level security;
alter table share_link enable row level security;

alter table org        force row level security;
alter table app_user   force row level security;
alter table job        force row level security;
alter table punch_item force row level security;
alter table share_link force row level security;

create policy org_self on org
  using (id = current_org());

create policy app_user_tenant on app_user
  using (org_id = current_org())
  with check (org_id = current_org());

create policy job_tenant on job
  using (org_id = current_org())
  with check (org_id = current_org());

create policy punch_item_tenant on punch_item
  using (org_id = current_org())
  with check (org_id = current_org());

create policy share_link_tenant on share_link
  using (org_id = current_org())
  with check (org_id = current_org());
