-- Ask-to-join requests, link invites and persistent group chat.
-- Additive only. All new tables are reachable by the service role only (the app is API-only),
-- and room membership is still written through private.guard_room_member_write().
begin;
alter table public.rooms add column if not exists join_mode text not null default 'open';
do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'rooms_join_mode_check' and conrelid = 'public.rooms'::regclass) then
    alter table public.rooms add constraint rooms_join_mode_check check (join_mode in ('open','approval'));
  end if;
  if not exists (select 1 from pg_constraint where conname = 'rooms_join_mode_public_check' and conrelid = 'public.rooms'::regclass) then
    alter table public.rooms add constraint rooms_join_mode_public_check check (join_mode = 'open' or is_public);
  end if;
end $$;
create schema if not exists private;
create or replace function private.mz_blocked(a uuid, b uuid)
returns boolean language sql stable security definer set search_path = public, pg_temp as $$
  select exists (select 1 from public.user_blocks u where (u.blocker_id = a and u.blocked_id = b) or (u.blocker_id = b and u.blocked_id = a));
$$;
create table if not exists public.room_join_requests (
  id uuid primary key default gen_random_uuid(),
  room_id uuid not null references public.rooms(id) on delete cascade,
  user_id uuid not null references public.profiles(id) on delete cascade,
  message text null check (char_length(btrim(message)) between 1 and 200),
  status text not null default 'pending' check (status in ('pending','approved','declined','cancelled')),
  created_at timestamptz not null default now(),
  decided_at timestamptz null,
  decided_by uuid null references public.profiles(id) on delete set null
);
create unique index if not exists room_join_requests_pending_uidx on public.room_join_requests (room_id, user_id) where status = 'pending';
create index if not exists room_join_requests_room_idx on public.room_join_requests (room_id, status, created_at);
create index if not exists room_join_requests_user_idx on public.room_join_requests (user_id, status);
create or replace function private.guard_room_join_request()
returns trigger language plpgsql security definer set search_path = public, pg_temp as $$
declare creator uuid;
begin
  if new.status <> 'pending' then return new; end if;
  perform pg_advisory_xact_lock(hashtextextended('mz_join_request:' || new.user_id::text, 0));
  select r.created_by into creator from public.rooms r where r.id = new.room_id;
  if not found then raise exception 'room_not_found'; end if;
  if exists (select 1 from public.room_members m where m.room_id = new.room_id and m.user_id = new.user_id) then raise exception 'already_member'; end if;
  if exists (select 1 from public.room_bans b where b.room_id = new.room_id and b.user_id = new.user_id) then raise exception 'banned'; end if;
  if private.mz_blocked(new.user_id, creator) then raise exception 'room_not_found'; end if;
  if (select count(*) from public.room_join_requests q where q.user_id = new.user_id and q.status = 'pending') >= 10 then raise exception 'too_many_requests'; end if;
  return new;
end;
$$;
drop trigger if exists room_join_request_guard on public.room_join_requests;
create trigger room_join_request_guard before insert on public.room_join_requests for each row execute function private.guard_room_join_request();
create or replace function private.close_join_requests()
returns trigger language plpgsql security definer set search_path = public, pg_temp as $$
begin
  update public.room_join_requests set status = 'cancelled', decided_at = now()
   where room_id = new.room_id and user_id = new.user_id and status = 'pending';
  return null;
end;
$$;
drop trigger if exists room_member_close_requests on public.room_members;
create trigger room_member_close_requests after insert on public.room_members for each row execute function private.close_join_requests();
create or replace function public.mz_decide_join_request(p_request uuid, p_actor uuid, p_approve boolean)
returns text language plpgsql security definer set search_path = public, pg_temp as $$
declare q public.room_join_requests%rowtype; outcome text;
begin
  if p_approve is null then raise exception 'bad_action'; end if;
  select * into q from public.room_join_requests where id = p_request;
  if not found then raise exception 'request_not_found'; end if;
  perform 1 from public.rooms where id = q.room_id for no key update;
  if not exists (select 1 from public.room_members m where m.room_id = q.room_id and m.user_id = p_actor and m.role = 'owner') then raise exception 'not_owner'; end if;
  select * into q from public.room_join_requests where id = p_request for update;
  if q.status <> 'pending' or private.mz_blocked(p_actor, q.user_id) then raise exception 'request_not_found'; end if;
  outcome := case when p_approve then 'approved' else 'declined' end;
  update public.room_join_requests set status = outcome, decided_at = now(), decided_by = p_actor where id = p_request;
  if p_approve and not exists (select 1 from public.room_members m where m.room_id = q.room_id and m.user_id = q.user_id) then
    insert into public.room_members (room_id, user_id, role) values (q.room_id, q.user_id, 'member');
  end if;
  return outcome;
end;
$$;
create table if not exists public.room_invites (
  id uuid primary key default gen_random_uuid(),
  room_id uuid not null references public.rooms(id) on delete cascade,
  created_by uuid not null references public.profiles(id) on delete cascade,
  token_hash text not null unique check (token_hash ~ '^[0-9a-f]{64}$'),
  expires_at timestamptz not null,
  max_uses int null check (max_uses between 1 and 30),
  uses int not null default 0,
  revoked_at timestamptz null,
  created_at timestamptz not null default now(),
  constraint room_invites_lifetime_check check (expires_at > created_at and expires_at <= created_at + interval '7 days')
);
create index if not exists room_invites_room_idx on public.room_invites (room_id, created_at);
create index if not exists room_invites_creator_idx on public.room_invites (created_by);
create or replace function private.guard_room_invite()
returns trigger language plpgsql security definer set search_path = public, pg_temp as $$
begin
  perform pg_advisory_xact_lock(hashtextextended('mz_invite:' || new.room_id::text, 0));
  if not exists (select 1 from public.room_members m where m.room_id = new.room_id and m.user_id = new.created_by and m.role = 'owner') then raise exception 'not_owner'; end if;
  if (select count(*) from public.room_invites i where i.room_id = new.room_id and i.revoked_at is null and i.expires_at > now() and (i.max_uses is null or i.uses < i.max_uses)) >= 10 then raise exception 'too_many_invites'; end if;
  return new;
end;
$$;
drop trigger if exists room_invite_guard on public.room_invites;
create trigger room_invite_guard before insert on public.room_invites for each row execute function private.guard_room_invite();
create or replace function public.mz_redeem_room_invite(p_token_hash text, p_user uuid)
returns uuid language plpgsql security definer set search_path = public, pg_temp as $$
declare i public.room_invites%rowtype; owner_id uuid;
begin
  select * into i from public.room_invites where token_hash = p_token_hash for update;
  if not found or i.revoked_at is not null or i.expires_at <= now() or (i.max_uses is not null and i.uses >= i.max_uses) then raise exception 'invite_invalid'; end if;
  select r.created_by into owner_id from public.rooms r where r.id = i.room_id for no key update;
  if exists (select 1 from public.room_members m where m.room_id = i.room_id and m.user_id = p_user) then return i.room_id; end if;
  if private.mz_blocked(p_user, i.created_by) or private.mz_blocked(p_user, owner_id) then raise exception 'invite_invalid'; end if;
  insert into public.room_members (room_id, user_id, role) values (i.room_id, p_user, 'member');
  update public.room_invites set uses = uses + 1 where id = i.id;
  return i.room_id;
end;
$$;
create table if not exists public.room_messages (
  id bigint generated always as identity primary key,
  room_id uuid not null references public.rooms(id) on delete cascade,
  user_id uuid not null references public.profiles(id) on delete cascade,
  body text not null check (char_length(btrim(body)) between 1 and 500),
  created_at timestamptz not null default now(),
  deleted_at timestamptz null,
  deleted_by uuid null references public.profiles(id) on delete set null
);
create index if not exists room_messages_room_idx on public.room_messages (room_id, id desc);
create index if not exists room_messages_rate_idx on public.room_messages (room_id, user_id, created_at);
create index if not exists room_messages_user_idx on public.room_messages (user_id);
create index if not exists room_messages_age_idx on public.room_messages (created_at);
create or replace function private.mz_clean_chat_text(p_text text)
returns text language sql immutable set search_path = public, pg_temp as $$
  select btrim(regexp_replace(regexp_replace(normalize(coalesce(p_text, ''), NFC),
    '[\u0001-\u001f\u007f-\u009f\u00ad\u061c\u180e\u200b-\u200f\u2028-\u202e\u2060-\u206f\u3164\ufeff\ufff9-\ufffb]', ' ', 'g'),
    '[ \u00a0\u1680\u2000-\u200a\u202f\u205f\u3000]+', ' ', 'g'), ' ');
$$;
create or replace function public.mz_post_room_message(p_room uuid, p_user uuid, p_body text)
returns bigint language plpgsql security definer set search_path = public, pg_temp as $$
declare cleaned text; new_id bigint;
begin
  if not exists (select 1 from public.room_members m where m.room_id = p_room and m.user_id = p_user) then raise exception 'not_member'; end if;
  cleaned := private.mz_clean_chat_text(p_body);
  if cleaned = '' then raise exception 'bad_message'; end if;
  if char_length(cleaned) > 500 then raise exception 'message_too_long'; end if;
  perform pg_advisory_xact_lock(hashtextextended('mz_message:' || p_room::text, 0));
  if (select count(*) from public.room_messages x where x.room_id = p_room and x.user_id = p_user and x.created_at > clock_timestamp() - interval '60 seconds') >= 20 then raise exception 'slow_down'; end if;
  insert into public.room_messages (room_id, user_id, body, created_at) values (p_room, p_user, cleaned, clock_timestamp()) returning id into new_id;
  return new_id;
end;
$$;
create or replace function public.mz_room_messages_for(p_room uuid, p_viewer uuid, p_after bigint, p_limit int default 50)
returns table (id bigint, user_legacy_id bigint, author_name text, body text, created_at timestamptz)
language sql stable security definer set search_path = public, pg_temp as $$
  select page.id, page.user_legacy_id, page.author_name, page.body, page.created_at
    from (
      select m.id, p.legacy_id::bigint as user_legacy_id, coalesce(nullif(p.display_name, ''), p.username)::text as author_name, m.body, m.created_at
        from public.room_messages m join public.profiles p on p.id = m.user_id
       where m.room_id = p_room and m.deleted_at is null and m.id > coalesce(p_after, 0)
         and exists (select 1 from public.room_members v where v.room_id = p_room and v.user_id = p_viewer)
         and not private.mz_blocked(p_viewer, m.user_id)
       order by case when coalesce(p_after, 0) > 0 then m.id end asc, m.id desc
       limit least(greatest(coalesce(p_limit, 50), 1), 100)
    ) page
   order by page.id;
$$;
create or replace function public.mz_prune_room_messages()
returns integer language plpgsql security definer set search_path = public, pg_temp as $$
declare removed integer;
begin
  delete from public.room_messages m
   where m.created_at < now() - interval '30 days'
      or m.id in (select x.id from (select y.id, row_number() over (partition by y.room_id order by y.id desc) as n from public.room_messages y) x where x.n > 1000);
  get diagnostics removed = row_count;
  return removed;
end;
$$;
alter table public.room_join_requests enable row level security;
alter table public.room_invites enable row level security;
alter table public.room_messages enable row level security;
revoke all on public.room_join_requests, public.room_invites, public.room_messages from public, anon, authenticated;
grant all on public.room_join_requests, public.room_invites, public.room_messages to service_role;
revoke all on function private.mz_blocked(uuid, uuid), private.guard_room_join_request(), private.close_join_requests(),
  private.guard_room_invite(), private.mz_clean_chat_text(text) from public, anon, authenticated;
revoke all on function public.mz_decide_join_request(uuid, uuid, boolean), public.mz_redeem_room_invite(text, uuid),
  public.mz_post_room_message(uuid, uuid, text), public.mz_room_messages_for(uuid, uuid, bigint, int),
  public.mz_prune_room_messages() from public, anon, authenticated;
grant execute on function public.mz_decide_join_request(uuid, uuid, boolean), public.mz_redeem_room_invite(text, uuid),
  public.mz_post_room_message(uuid, uuid, text), public.mz_room_messages_for(uuid, uuid, bigint, int),
  public.mz_prune_room_messages() to service_role;
do $$
begin
  if exists (select 1 from pg_extension where extname = 'pg_cron') then
    perform cron.schedule('mz_prune_room_messages', '17 3 * * *', 'select public.mz_prune_room_messages();');
  else
    raise notice 'pg_cron is not enabled: schedule public.mz_prune_room_messages() yourself';
  end if;
end $$;
commit;