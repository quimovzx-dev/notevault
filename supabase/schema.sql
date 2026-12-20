-- ============================================================
-- NOTE VAULT — Supabase schema
-- Run once in Supabase → SQL Editor → New query → Run.
-- Safe to run again: every statement is guarded.
-- ============================================================

-- ---------- profiles ----------
create table if not exists public.profiles (
  id          uuid primary key references auth.users (id) on delete cascade,
  email       text,
  display_name text,
  birth_year  int,
  city        text,
  created_at  timestamptz not null default now()
);

-- ---------- owner allowlist ----------
-- One row, one email. Nobody is an admin unless their signed-in email
-- matches this exactly. Empty means nobody is the owner yet.
create table if not exists public.app_config (
  id          int primary key default 1,
  owner_email text not null default '',
  constraint app_config_single_row check (id = 1)
);
insert into public.app_config (id, owner_email) values (1, '') on conflict (id) do nothing;
alter table public.app_config enable row level security;
revoke all on public.app_config from anon, authenticated;

-- Set the owner in one line, after the account exists:
--   update public.app_config set owner_email = 'owner@example.com' where id = 1;

-- ---------- notes ----------
create table if not exists public.notes (
  id               text primary key,
  user_id          uuid not null references auth.users (id) on delete cascade,
  serial           text not null,
  prefix           text default '',
  number           text default '',
  denomination     int not null,
  direction        text not null,
  tag              text default '',
  grade            text not null,
  reason           text default '',
  seen_count       int not null default 1,
  client_logged_at timestamptz not null default now(),
  created_at       timestamptz not null default now()
);

create index if not exists notes_user_time_idx on public.notes (user_id, client_logged_at desc);

-- ---------- owner check ----------
-- security definer so a profiles policy can ask "is this the owner" without
-- recursing into the policies, and so the allowlist stays unreadable over the API.
create or replace function public.is_owner()
returns boolean
language sql
security definer
stable
set search_path = public
as $$
  select coalesce((
    select lower(c.owner_email) = lower(coalesce(auth.jwt() ->> 'email', ''))
    from public.app_config c
    where c.id = 1 and c.owner_email <> ''
  ), false);
$$;

revoke all on function public.is_owner() from public;
grant execute on function public.is_owner() to anon, authenticated;

-- ---------- row level security ----------
alter table public.profiles enable row level security;
alter table public.notes    enable row level security;

-- profiles: own row only, admins read all
drop policy if exists profiles_select_own on public.profiles;
create policy profiles_select_own on public.profiles
  for select to authenticated
  using (id = auth.uid() or public.is_owner());

drop policy if exists profiles_insert_own on public.profiles;
create policy profiles_insert_own on public.profiles
  for insert to authenticated
  with check (id = auth.uid());

drop policy if exists profiles_update_own on public.profiles;
create policy profiles_update_own on public.profiles
  for update to authenticated
  using (id = auth.uid())
  with check (id = auth.uid());

-- notes: own rows only, admins read all
drop policy if exists notes_select_own on public.notes;
create policy notes_select_own on public.notes
  for select to authenticated
  using (user_id = auth.uid() or public.is_owner());

drop policy if exists notes_insert_own on public.notes;
create policy notes_insert_own on public.notes
  for insert to authenticated
  with check (user_id = auth.uid());

drop policy if exists notes_update_own on public.notes;
create policy notes_update_own on public.notes
  for update to authenticated
  using (user_id = auth.uid())
  with check (user_id = auth.uid());

-- no delete policy on purpose: a signed-in user cannot remove rows,
-- and nobody can delete another user's rows.

-- ---------- privileges ----------
grant usage on schema public to anon, authenticated;
grant select, insert, update on public.profiles to authenticated;
grant select, insert, update on public.notes    to authenticated;
revoke delete on public.profiles, public.notes from anon, authenticated;

-- ---------- first sign-in creates the profile ----------
-- Profile rows only. No role is granted here: ownership comes from the
-- allowlist above and nowhere else, so signing up first grants nothing.
create or replace function public.handle_new_user()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  insert into public.profiles (id, email) values (new.id, new.email)
  on conflict (id) do nothing;
  return new;
end;
$$;

drop trigger if exists on_auth_user_created on auth.users;
create trigger on_auth_user_created
  after insert on auth.users
  for each row execute function public.handle_new_user();

-- ---------- one-time: name the owner ----------
-- Run once, with the owner's address. Anyone else stays an ordinary user:
--
--   update public.app_config set owner_email = 'owner@example.com' where id = 1;
