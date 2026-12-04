const request = require('supertest');
const { createTestApp } = require('../api/apiTestApp');
const { pollHelpers } = require('../api/pollHelpers');
let ctx;
beforeAll(async () => {
  ctx = await createTestApp();
  // Exercise the REAL migration trigger with a capture transport. This proves
  // topic routing, not Supabase's websocket or policy engine (staging check).
  await ctx.t.db.exec(`reset role;
    create schema realtime;
    create table public.captured_events(payload jsonb, topic text);
    create function realtime.send(jsonb,text,text,boolean) returns void language sql as
    $$ insert into public.captured_events values ($1,$3) $$;
    grant select on public.captured_events to service_role;
    set role service_role;`);
});
afterAll(() => ctx.close());
const api = () => request(ctx.app);
const { setUpPoll, vote } = pollHelpers(api);

it('routes all post-removal payloads away from the already-connected old channel', async () => {
  const { tripId, as, rome } = await setUpPoll();
  await vote(as.organizer, [rome]);
  await as.organizer.post('/close');
  const epochBefore = (await ctx.db.query('select realtime_epoch from trips where trip_id=$1',[tripId])).rows[0].realtime_epoch;
  await as.blake.post('/itinerary').send({ title:'Before removal', startsAt:'2027-01-01T12:00:00Z' });
  const alex = (await as.organizer.get('/members')).body.members.find((m)=>m.displayName==='Alex');
  expect((await as.organizer.delete('/members/'+alex.memberId)).status).toBe(204);
  await as.blake.post('/itinerary').send({ title:'Private future item', startsAt:'2027-01-01T13:00:00Z' });
  const epochAfter = (await ctx.db.query('select realtime_epoch from trips where trip_id=$1',[tripId])).rows[0].realtime_epoch;
  const events = (await ctx.db.query('select * from captured_events')).rows;
  expect(epochAfter).not.toBe(epochBefore);
  expect(events.filter((e)=>e.topic===`trip:${tripId}:${epochBefore}`).map((e)=>e.payload.item.title)).toEqual(['Before removal']);
  expect(events.filter((e)=>e.topic===`trip:${tripId}:${epochAfter}`).map((e)=>e.payload.item.title)).toEqual(['Private future item']);
  const count = events.length;
  expect((await as.organizer.delete('')).status).toBe(204);
  // Cascades must not leak delete payloads on the abandoned channel either.
  expect((await ctx.db.query('select * from captured_events')).rows).toHaveLength(count);
});

it('issues new-epoch credentials only to remaining members', async () => {
  process.env.SUPABASE_URL='https://example.supabase.co';
  process.env.SUPABASE_ANON_KEY='fake-public';
  process.env.SUPABASE_JWT_SECRET='synthetic-test-secret';
  try {
    const { as } = await setUpPoll();
    const before = (await as.alex.get('/realtime')).body;
    const alex = (await as.organizer.get('/members')).body.members.find((m)=>m.displayName==='Alex');
    await as.organizer.delete('/members/'+alex.memberId);
    expect((await as.alex.get('/realtime')).status).toBe(401);
    const after = (await as.blake.get('/realtime')).body;
    expect(after.topic).not.toBe(before.topic);
    const claims = JSON.parse(Buffer.from(after.token.split('.')[1], 'base64url').toString());
    expect(after.topic).toBe(`trip:${claims.trip_id}:${claims.epoch}`);
  } finally {
    delete process.env.SUPABASE_URL;
    delete process.env.SUPABASE_ANON_KEY;
    delete process.env.SUPABASE_JWT_SECRET;
  }
});
