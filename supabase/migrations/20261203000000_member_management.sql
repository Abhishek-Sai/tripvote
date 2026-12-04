-- Apply before deploying the member-management build.
alter table public.trips add column realtime_epoch uuid not null default gen_random_uuid();

-- Shared sliding window: survives serverless restarts and spans API instances.
create table public.member_write_limits (
  member_id uuid primary key references public.members(member_id) on delete cascade,
  attempts timestamptz[] not null default '{}'
);
alter table public.member_write_limits enable row level security;
revoke all on public.member_write_limits from anon, authenticated;
grant select, insert, update, delete on public.member_write_limits to service_role;

-- Zero means accepted. Otherwise return seconds until the oldest write expires.
create function public.consume_member_write(p_member uuid)
returns integer language plpgsql set search_path = '' as $$
declare
  recent timestamptz[];
  checked_at timestamptz;
begin
  insert into public.member_write_limits(member_id) values(p_member) on conflict do nothing;
  select attempts into recent from public.member_write_limits where member_id=p_member for update;
  checked_at := clock_timestamp();
  select coalesce(array_agg(t order by t), '{}'::timestamptz[]) into recent
    from unnest(recent) t where t > checked_at - interval '60 seconds';
  if cardinality(recent) >= 10 then
    return greatest(1, ceil(extract(epoch from (recent[1] + interval '60 seconds' - checked_at)))::integer);
  end if;
  update public.member_write_limits set attempts=array_append(recent, checked_at) where member_id=p_member;
  return 0;
end;
$$;
revoke execute on function public.consume_member_write(uuid) from public, anon, authenticated;
grant execute on function public.consume_member_write(uuid) to service_role;

-- Rotate the private channel when membership changes. Already connected revoked
-- clients remain on an abandoned channel: no future itinerary payload goes there.
create or replace function public.broadcast_itinerary_change()
returns trigger language plpgsql security definer set search_path = '' as $$
declare
  item public.itinerary_items;
  epoch uuid;
begin
  if tg_op = 'DELETE' then item := old; else item := new; end if;
  select realtime_epoch into epoch from public.trips where trip_id=item.trip_id for share;
  -- Cascading trip deletion must not publish deleted data to the old channel.
  if epoch is null or to_regprocedure('realtime.send(jsonb, text, text, boolean)') is null then
    return null;
  end if;
  execute 'select realtime.send($1, $2, $3, true)' using
    jsonb_build_object('action',lower(tg_op),'itemId',item.item_id,
      'item',case when tg_op='DELETE' then null else jsonb_build_object(
        'itemId',item.item_id,'title',item.title,'startsAt',item.starts_at,
        'description',item.description,'version',item.version,'updatedAt',item.updated_at) end),
    'itinerary', 'trip:' || item.trip_id || ':' || epoch;
  return null;
end;
$$;

do $$ begin
  if to_regclass('realtime.messages') is not null then
    execute 'drop policy if exists "Members receive their own trip''s itinerary changes" on realtime.messages';
    execute $policy$
      create policy "Members receive their own trip's itinerary changes"
      on realtime.messages for select to authenticated using (
        realtime.messages.extension='broadcast'
        and realtime.topic()='trip:' || (auth.jwt()->>'trip_id') || ':' || (auth.jwt()->>'epoch')
      )
    $policy$;
  end if;
end $$;
