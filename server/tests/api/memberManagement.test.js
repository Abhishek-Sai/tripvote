const request = require('supertest');
const { createTestApp } = require('./apiTestApp');
const { createApp } = require('../../src/app');
const { pollHelpers } = require('./pollHelpers');

let ctx;
beforeAll(async () => { ctx = await createTestApp(); });
afterAll(() => ctx.close());
const api = () => request(ctx.app);
const { setUpPoll, setUpTrip, vote } = pollHelpers(api);
const findMember = async (person, name) => (await person.get('/members')).body.members.find((m) => m.displayName === name);

it('lists only names, IDs and roles, and only for the organizer', async () => {
  const { as } = await setUpTrip();
  const res = await as.organizer.get('/members');
  expect(res.status).toBe(200);
  expect(res.body.members).toHaveLength(3);
  expect(Object.keys(res.body.members[0]).sort()).toEqual(['displayName', 'isOrganizer', 'memberId']);
  expect((await as.alex.get('/members')).status).toBe(403);
});

it('removes the member and ballot, retains authored content, updates progress and rejects their token', async () => {
  const { tripId, as, rome } = await setUpPoll();
  const member = await findMember(as.organizer, 'Alex');
  await vote(as.alex, [rome]);
  const epoch = (await ctx.db.query('select realtime_epoch from trips where trip_id=$1', [tripId])).rows[0].realtime_epoch;
  expect((await as.organizer.delete('/members/' + member.memberId)).status).toBe(204);
  expect((await as.organizer.get('')).body.trip).toMatchObject({ memberCount: 2, votedCount: 0 });
  expect((await as.organizer.get('/destinations')).body.destinations).toHaveLength(3);
  expect((await ctx.db.query('select created_by from destinations where destination_id=$1', [rome])).rows[0].created_by).toBeNull();
  expect((await ctx.db.query('select realtime_epoch from trips where trip_id=$1', [tripId])).rows[0].realtime_epoch).not.toBe(epoch);
  for (const p of ['', '/ballot', '/destinations', '/itinerary', '/realtime']) expect((await as.alex.get(p)).status).toBe(401);
  expect((await vote(as.alex, [rome])).status).toBe(401);
  expect((await as.alex.post('/itinerary').send({})).status).toBe(401);
});

it('recounts closed results after discarding the removed member ballot', async () => {
  const { as, rome, paris } = await setUpPoll();
  const member = await findMember(as.organizer, 'Alex');
  await vote(as.alex, [rome]);
  await vote(as.blake, [paris]);
  await as.organizer.post('/close');
  expect((await as.organizer.delete('/members/' + member.memberId)).status).toBe(204);
  expect((await as.organizer.get('/results')).body).toMatchObject({ outcome: 'winner', winnerId: paris, ballotCount: 1 });
});

it('rejects ordinary members, a foreign member ID and removal of the organizer', async () => {
  const { as } = await setUpTrip();
  const alex = await findMember(as.organizer, 'Alex');
  expect((await as.blake.delete('/members/' + alex.memberId)).status).toBe(403);
  const other = await setUpTrip();
  const foreign = await findMember(other.as.organizer, 'Alex');
  expect((await as.organizer.delete('/members/' + foreign.memberId)).status).toBe(404);
  expect((await as.organizer.delete('/members/not-a-uuid')).status).toBe(404);
  const organizer = await findMember(as.organizer, 'Organizer');
  expect((await as.organizer.delete('/members/' + organizer.memberId)).status).toBe(409);
  expect((await as.organizer.get('/members')).body.members).toHaveLength(3);
});

it('deletes a populated trip and every child without affecting another trip', async () => {
  const { tripId, as, rome } = await setUpPoll();
  const other = await setUpTrip();
  await vote(as.alex, [rome]);
  await as.organizer.post('/close');
  await as.blake.post('/itinerary').send({ title: 'Museum', startsAt: '2027-01-01T12:00:00Z' });
  expect((await as.alex.delete('')).status).toBe(403);
  expect((await as.organizer.delete('')).status).toBe(204);
  for (const table of ['trips', 'members', 'destinations', 'ballots', 'itinerary_items']) {
    expect((await ctx.db.query(`select count(*)::int as n from ${table} where trip_id=$1`, [tripId])).rows[0].n).toBe(0);
  }
  expect((await as.organizer.get('')).status).toBe(401);
  expect((await as.blake.get('/itinerary')).status).toBe(401);
  expect((await api().get(`/api/trips/${tripId}/preview`)).status).toBe(404);
  expect((await as.organizer.delete('')).status).toBe(401);
  expect((await other.as.organizer.get('')).status).toBe(200);
});

it('does not accept a different trip organizer credential or a missing organizer header', async () => {
  const trip = await setUpTrip();
  const other = await setUpTrip();
  const path = `/api/trips/${trip.tripId}`;
  expect((await api().delete(path).set('X-Member-Token', other.tokens.organizer).set('X-Organizer-Token', other.tokens.organizer)).status).toBe(401);
  expect((await api().delete(path).set('X-Member-Token', trip.tokens.organizer)).status).toBe(403);
  expect((await trip.as.organizer.get('')).status).toBe(200);
});

it('enforces ten writes across two app instances, permits reads and isolates members', async () => {
  const { as, tripId, tokens } = await setUpTrip();
  const secondApp = createApp({ db: ctx.db });
  for (let i = 0; i < 10; i += 1) {
    const app = i % 2 ? secondApp : ctx.app;
    const res = await request(app).post(`/api/trips/${tripId}/destinations`)
      .set('X-Member-Token', tokens.alex).send({ name: `Place ${i}` });
    expect(res.status).toBe(201);
  }
  const blocked = await as.alex.post('/destinations').send({ name: 'Eleventh' });
  expect(blocked.status).toBe(429);
  expect(Number(blocked.headers['retry-after'])).toBeGreaterThan(0);
  expect((await as.alex.get('/destinations')).body.destinations).toHaveLength(10);
  expect((await as.blake.post('/destinations').send({ name: 'Other member' })).status).toBe(201);
  // Expire persisted timestamps without waiting a minute.
  await ctx.db.query(`update member_write_limits set attempts=array[clock_timestamp()-interval '61 seconds']
    where member_id=(select member_id from members where trip_id=$1 and display_name='Alex')`, [tripId]);
  expect((await as.alex.post('/destinations').send({ name: 'After reset' })).status).toBe(201);
});

it('does not reset the rolling window merely because the first timestamp expired', async () => {
  const { as, tripId } = await setUpTrip();
  await as.alex.post('/destinations').send({ name: 'Initial' });
  await ctx.db.query(`update member_write_limits set attempts=
    array[clock_timestamp()-interval '61 seconds'] || array_fill(clock_timestamp(), array[9])
    where member_id=(select member_id from members where trip_id=$1 and display_name='Alex')`, [tripId]);
  expect((await as.alex.post('/destinations').send({ name: 'Tenth' })).status).toBe(201);
  expect((await as.alex.post('/destinations').send({ name: 'Still blocked' })).status).toBe(429);
});

it('allows exactly ten of twelve concurrent writes and keeps rejected writes out of the database', async () => {
  const { as } = await setUpTrip();
  const responses = await Promise.all(Array.from({ length: 12 }, (_, i) => as.alex.post('/destinations').send({ name: `Concurrent ${i}` })));
  expect(responses.filter((r) => r.status === 201)).toHaveLength(10);
  expect(responses.filter((r) => r.status === 429)).toHaveLength(2);
  expect((await as.alex.get('/destinations')).body.destinations).toHaveLength(10);
});
