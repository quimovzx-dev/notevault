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
  is_admin    boolean not null default false,
  created_at  timestamptz not null default now()
);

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

-- ---------- admin check ----------
-- security definer so a profiles policy can ask "is this user an admin"
-- without recursing into the profiles policies.
create or replace function public.is_admin()
returns boolean
language sql
security definer
stable
set search_path = public
as $$
  select coalesce((select p.is_admin from public.profiles p where p.id = auth.uid()), false);
$$;

revoke all on function public.is_admin() from public;
grant execute on function public.is_admin() to authenticated;

-- ---------- row level security ----------
alter table public.profiles enable row level security;
alter table public.notes    enable row level security;

-- profiles: own row only, admins read all
drop policy if exists profiles_select_own on public.profiles;
create policy profiles_select_own on public.profiles
  for select to authenticated
  using (id = auth.uid() or public.is_admin());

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
  using (user_id = auth.uid() or public.is_admin());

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
-- The first profile ever created becomes the admin (the vault owner).
-- Everyone after that is a normal user. No email is hardcoded anywhere.
create or replace function public.handle_new_user()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  insert into public.profiles (id, email, is_admin)
  values (new.id, new.email, not exists (select 1 from public.profiles))
  on conflict (id) do nothing;
  return new;
end;
$$;

drop trigger if exists on_auth_user_created on auth.users;
create trigger on_auth_user_created
  after insert on auth.users
  for each row execute function public.handle_new_user();

-- ---------- one-time: make an existing account the admin ----------
-- Only needed if profiles already existed before the trigger was added,
-- or if a second account signed up before the owner did.
-- Replace the email and run:
--
--   update public.profiles set is_admin = true
--   where email = 'owner@example.com';
