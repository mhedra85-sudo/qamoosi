-- قاموسي — shared dictionary sync (Supabase)
-- One group = one shared dictionary. Every member can add, edit and delete.
-- A silent follower ("watch") reads everything, writes nothing, and the other members don't see it.
-- Devices sign in anonymously and join a group with its 6-letter code.
-- Run once in the Supabase SQL editor. Safe to re-run.

create extension if not exists pgcrypto;

-- ---------- groups & members ----------
create table if not exists public.groups (
  id          uuid primary key default gen_random_uuid(),
  code        text not null unique,
  name        text not null default 'قاموسي',
  created_by  uuid not null default auth.uid(),
  created_at  timestamptz not null default now()
);

create table if not exists public.group_members (
  group_id   uuid not null references public.groups(id) on delete cascade,
  user_id    uuid not null,
  device     text,
  joined_at  timestamptz not null default now(),
  primary key (group_id, user_id)
);
alter table public.group_members add column if not exists watch boolean not null default false;

create or replace function public.is_member(g uuid)
returns boolean language sql stable security definer set search_path = public as $$
  select exists (select 1 from public.group_members where group_id = g and user_id = auth.uid());
$$;

-- members that may change the shared dictionary (everyone except silent followers)
create or replace function public.can_write(g uuid)
returns boolean language sql stable security definer set search_path = public as $$
  select exists (select 1 from public.group_members where group_id = g and user_id = auth.uid() and not watch);
$$;

-- ---------- synced records ----------
-- kind: 'word' | 'lesson' | 'grammar' | 'quiz'. id is created on the device. data is the record as the app stores it.
-- updated_at = the device clock of the last edit (newest edit wins); server_at = when the server stored it (pull cursor).
create table if not exists public.items (
  group_id    uuid not null references public.groups(id) on delete cascade,
  kind        text not null,
  id          text not null,
  data        jsonb not null default '{}'::jsonb,
  deleted     boolean not null default false,
  updated_at  bigint not null,
  server_at   timestamptz not null default clock_timestamp(),
  updated_by  uuid default auth.uid(),
  primary key (group_id, kind, id)
);
create index if not exists items_pull on public.items (group_id, server_at);
-- quiz: a quiz result, shared so the person following the group can see each learner's progress
alter table public.items drop constraint if exists items_kind_check;
alter table public.items add constraint items_kind_check check (kind in ('word', 'lesson', 'grammar', 'quiz'));

-- newest edit wins (a deletion is an edit too); times more than 10 minutes ahead of the server are brought back
-- to its time (a fast device clock can't freeze a record); a quiz result can only be changed by the device that
-- made it. (Since 1.2.)
create or replace function public.items_touch()
returns trigger language plpgsql as $$
declare
  now_ms bigint := (extract(epoch from clock_timestamp()) * 1000)::bigint;
begin
  if new.updated_at > now_ms + 600000 then
    new.updated_at := now_ms;
  end if;
  if tg_op = 'UPDATE' then
    if new.updated_at < old.updated_at then
      return old;
    end if;
    if old.kind = 'quiz' and old.updated_by is distinct from auth.uid() then
      return old;
    end if;
  end if;
  new.server_at := clock_timestamp();
  new.updated_by := auth.uid();
  return new;
end $$;

drop trigger if exists items_touch on public.items;
create trigger items_touch before insert or update on public.items
  for each row execute function public.items_touch();

-- ---------- table access (the rules below decide which rows) ----------
grant usage on schema public to anon, authenticated;
grant select on public.groups to authenticated;
grant select, delete on public.group_members to authenticated;
grant select, insert, update on public.items to authenticated;

-- ---------- row level security ----------
alter table public.groups enable row level security;
alter table public.group_members enable row level security;
alter table public.items enable row level security;

drop policy if exists "members read group" on public.groups;
create policy "members read group" on public.groups for select to authenticated using (public.is_member(id));

drop policy if exists "members see members" on public.group_members;
create policy "members see members" on public.group_members for select to authenticated
  using (public.is_member(group_id) and (not watch or user_id = auth.uid()));   -- silent followers stay hidden

drop policy if exists "leave group" on public.group_members;
create policy "leave group" on public.group_members for delete to authenticated using (user_id = auth.uid());

drop policy if exists "members read items" on public.items;
create policy "members read items" on public.items for select to authenticated using (public.is_member(group_id));

drop policy if exists "members add items" on public.items;
create policy "members add items" on public.items for insert to authenticated with check (public.can_write(group_id));

drop policy if exists "members edit items" on public.items;
create policy "members edit items" on public.items for update to authenticated
  using (public.can_write(group_id)) with check (public.can_write(group_id));
-- no delete policy: deletions are kept as "deleted" records so every device learns about them

-- ---------- create / join ----------
-- p_watch = join as a silent follower
drop function if exists public.create_group(text, text);
drop function if exists public.join_group(text, text);

-- (on Supabase pgcrypto lives in the "extensions" schema)
create or replace function public.create_group(p_name text, p_device text default null, p_watch boolean default false)
returns public.groups language plpgsql security definer set search_path = public, extensions as $$
declare
  g public.groups;
  c text;
  alphabet constant text := 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';   -- no 0/O/1/I to avoid typos
  i int;
begin
  if auth.uid() is null then raise exception 'not signed in'; end if;
  loop
    c := '';
    for i in 1..6 loop
      c := c || substr(alphabet, 1 + (get_byte(gen_random_bytes(1), 0) % length(alphabet)), 1);
    end loop;
    exit when not exists (select 1 from public.groups where code = c);
  end loop;
  insert into public.groups (code, name, created_by)
  values (c, coalesce(nullif(trim(p_name), ''), 'قاموسي'), auth.uid())
  returning * into g;
  insert into public.group_members (group_id, user_id, device, watch) values (g.id, auth.uid(), p_device, coalesce(p_watch, false));
  return g;
end $$;

create or replace function public.join_group(p_code text, p_device text default null, p_watch boolean default false)
returns public.groups language plpgsql security definer set search_path = public as $$
declare g public.groups;
begin
  if auth.uid() is null then raise exception 'not signed in'; end if;
  select * into g from public.groups where code = upper(trim(p_code));
  if not found then raise exception 'code not found' using errcode = 'P0002'; end if;
  insert into public.group_members (group_id, user_id, device, watch) values (g.id, auth.uid(), p_device, coalesce(p_watch, false))
  on conflict (group_id, user_id) do update set device = excluded.device, watch = excluded.watch;
  return g;
end $$;

revoke all on function public.create_group(text, text, boolean) from public, anon;
revoke all on function public.join_group(text, text, boolean) from public, anon;
grant execute on function public.create_group(text, text, boolean) to authenticated;
grant execute on function public.join_group(text, text, boolean) to authenticated;
grant execute on function public.is_member(uuid) to authenticated;
grant execute on function public.can_write(uuid) to authenticated;

-- ---------- live updates ----------
do $$ begin
  alter publication supabase_realtime add table public.items;
exception when duplicate_object then null; end $$;

-- ---------- grammar attachments ----------
insert into storage.buckets (id, name, public) values ('files', 'files', false)
on conflict (id) do nothing;

drop policy if exists "members read files" on storage.objects;
create policy "members read files" on storage.objects for select to authenticated
  using (bucket_id = 'files' and public.is_member(((storage.foldername(name))[1])::uuid));

drop policy if exists "members upload files" on storage.objects;
create policy "members upload files" on storage.objects for insert to authenticated
  with check (bucket_id = 'files' and public.can_write(((storage.foldername(name))[1])::uuid));
