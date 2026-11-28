-- TripVote: live itinerary updates through Supabase Realtime (FR-17, FR-24, SEC-11).
--
-- Every committed itinerary change is broadcast on a private channel named
-- 'trip:<trip_id>'. Only a browser holding a short-lived token issued by the
-- API for that trip may listen (see server/src/lib/realtimeToken.js), so a
-- trip ID alone is not enough to subscribe.

-- Sends the change from inside the same transaction, so a message goes out
-- only for changes that commit. The payload carries the item, which members
-- of the trip can already read through the API.
create function public.broadcast_itinerary_change()
  returns trigger
  language plpgsql
  security definer
  set search_path = ''
as $$
declare
  item public.itinerary_items;
begin
  if tg_op = 'DELETE' then item := old; else item := new; end if;

  -- Local test databases have no Realtime: skip there.
  if to_regprocedure('realtime.send(jsonb, text, text, boolean)') is null then
    return null;
  end if;

  execute 'select realtime.send($1, $2, $3, true)'
    using
      jsonb_build_object(
        'action', lower(tg_op),
        'item', case when tg_op = 'DELETE' then null else jsonb_build_object(
          'itemId', item.item_id,
          'title', item.title,
          'startsAt', item.starts_at,
          'description', item.description,
          'version', item.version,
          'updatedAt', item.updated_at
        ) end,
        'itemId', item.item_id
      ),
      'itinerary',
      'trip:' || item.trip_id;
  return null;
end;
$$;

revoke execute on function public.broadcast_itinerary_change() from public, anon, authenticated;

create trigger itinerary_items_broadcast
  after insert or update or delete on public.itinerary_items
  for each row execute function public.broadcast_itinerary_change();

-- SEC-11: a token may receive messages only on its own trip's channel, and
-- nobody may send through Realtime directly (no insert policy).
do $$
begin
  if to_regclass('realtime.messages') is not null then
    execute $policy$
      create policy "Members receive their own trip's itinerary changes"
        on realtime.messages
        for select
        to authenticated
        using (
          realtime.messages.extension = 'broadcast'
          and realtime.topic() = 'trip:' || (auth.jwt() ->> 'trip_id')
        )
    $policy$;
  end if;
end;
$$;
