# Schema appendix: DDL and RLS for the cloud tier

Status: draft (belongs to [P1.3](../PHASE1_P1.3_DATA_MODEL_AND_WORKER_API.md))

Gabriel's design rule is that design documents contain no code. This appendix is the one exception, because the brief explicitly asks for exact DDL. It holds only SQL for Supabase Postgres, and nothing else in the design is code. Part A is the six tables as briefed. Part B is the additions the design needs, each pending an open question in [OPEN_QUESTIONS.md](../../OPEN_QUESTIONS.md). Do not apply Part B before those questions are answered.

Conventions:
- ids are UUIDs, except `events`, which is an identity bigint so it ascends;
- timestamps are `timestamptz`;
- provider, size and toolkit names are validated by the edge against config, not by CHECK constraints, so adding one is a config change.

## Part A — the six tables

```sql
create table public.users (
  id          uuid primary key references auth.users (id) on delete cascade,
  email       text not null,
  created_at  timestamptz not null default now()
);

create table public.machines (
  id                  uuid primary key default gen_random_uuid(),
  user_id             uuid not null references public.users (id) on delete cascade,
  provider            text not null,
  provider_machine_id text,
  status              text not null default 'requested'
                      check (status in ('requested','provisioning','configuring','ready','pausing',
                                        'paused','resuming','deleting','deleted','failed')),
  size                text not null,
  mcp_url             text,
  mcp_expires_at      timestamptz,
  created_at          timestamptz not null default now(),
  paused_at           timestamptz,
  deleted_at          timestamptz,
  check ((status = 'deleted') = (deleted_at is not null))
);
create index machines_by_user on public.machines (user_id, created_at desc) where deleted_at is null;
create unique index machines_provider_id on public.machines (provider, provider_machine_id)
  where provider_machine_id is not null;
create index machines_in_transition on public.machines (status, created_at)
  where status in ('requested','provisioning','configuring','pausing','resuming','deleting');
create index machines_mcp_horizon on public.machines (mcp_expires_at) where status = 'ready';
create index machines_paused on public.machines (paused_at) where status = 'paused';

create table public.git_connections (
  id               uuid primary key default gen_random_uuid(),
  user_id          uuid not null references public.users (id) on delete cascade,
  provider         text not null,
  external_account text not null,
  credential_ref   text not null,
  created_at       timestamptz not null default now(),
  revoked_at       timestamptz
);
create unique index git_connections_live on public.git_connections (user_id, provider, external_account)
  where revoked_at is null;
create index git_connections_revoked on public.git_connections (revoked_at) where revoked_at is not null;

create table public.tool_grants (
  user_id      uuid not null references public.users (id) on delete cascade,
  toolkit_slug text not null,
  enabled      boolean not null default true,
  primary key (user_id, toolkit_slug)
);

create table public.machine_tools (
  machine_id   uuid not null references public.machines (id) on delete cascade,
  toolkit_slug text not null,
  primary key (machine_id, toolkit_slug)
);

create table public.events (
  id          bigint generated always as identity primary key,
  machine_id  uuid not null references public.machines (id) on delete cascade,
  kind        text not null,
  payload     jsonb not null default '{}'::jsonb,
  created_at  timestamptz not null default now()
);
create index events_by_machine on public.events (machine_id, id);
create index events_by_age on public.events (created_at);

alter table public.users           enable row level security;
alter table public.machines        enable row level security;
alter table public.git_connections enable row level security;
alter table public.tool_grants     enable row level security;
alter table public.machine_tools   enable row level security;
alter table public.events          enable row level security;
```

## One RLS policy per table

```sql
create policy users_self        on public.users           for select to authenticated using (id = (select auth.uid()));
create policy machines_owner    on public.machines        for select to authenticated using (user_id = (select auth.uid()));
create policy git_conn_owner    on public.git_connections for select to authenticated using (user_id = (select auth.uid()));
create policy tool_grants_owner on public.tool_grants     for select to authenticated using (user_id = (select auth.uid()));
create policy machine_tools_own on public.machine_tools   for select to authenticated using (exists (select 1 from public.machines m where m.id = machine_id and m.user_id = (select auth.uid())));
create policy events_owner      on public.events          for select to authenticated using (exists (select 1 from public.machines m where m.id = machine_id and m.user_id = (select auth.uid())));
```

The edge writes with the service role, which bypasses RLS (P1.3 D1). The publishable (anon) role gets no policy, so it reads nothing. Whether `tool_grants` should also accept owner writes is Q14; as written, it does not.

## Part B — additions pending open questions (do not apply yet)

```sql
-- Q3: lease and attempt bookkeeping on the machine row.
alter table public.machines
  add column status_at   timestamptz not null default now(),
  add column intent      text check (intent in ('create','pause','resume','delete','reconfigure')),  -- Q1 option A
  add column lease_until timestamptz,
  add column attempts    integer not null default 0;
create index machines_claimable on public.machines (lease_until) where intent is not null;

-- Q2: sealed bootstrap ciphertext, short-lived, service role only. Opened only with the provisioner's private key.
create table public.machine_bootstraps (
  machine_id  uuid primary key references public.machines (id) on delete cascade,
  sealed      bytea not null,
  expires_at  timestamptz not null,
  created_at  timestamptz not null default now()
);
create index machine_bootstraps_expiry on public.machine_bootstraps (expires_at);
alter table public.machine_bootstraps enable row level security;  -- no policy: service role only

-- Q7: our user id to Composio user id. The Composio id is unique and never a foreign key.
create table public.composio_identities (
  user_id          uuid primary key references public.users (id) on delete cascade,
  composio_user_id text not null unique,
  created_at       timestamptz not null default now()
);
alter table public.composio_identities enable row level security; -- no policy: service role only
```
