const request = require('supertest');
const { createTestApp } = require('./apiTestApp');
const { pollHelpers } = require('./pollHelpers');

let ctx;
beforeAll(async () => {
  ctx = await createTestApp();
});
afterAll(() => ctx.close());

const api = () => request(ctx.app);
const { setUpPoll, vote } = pollHelpers(api);

// A poll closed with Rome as the winner, so the itinerary is open for editing.
async function setUpItinerary() {
  const trip = await setUpPoll();
  await vote(trip.as.alex, [trip.rome]);
  await trip.as.organizer.post('/close');
  return trip;
}

const item = (overrides = {}) => ({
  title: 'Colosseum tour',
  startsAt: '2026-12-12T09:00:00+01:00',
  description: 'Meet at the metro exit',
  ...overrides,
});

const addItem = async (person, fields) => (await person.post('/itinerary').send(item(fields))).body.item;

describe('reading the itinerary (FR-16)', () => {
  it('is empty and editable once a winner is decided', async () => {
    const { as, rome } = await setUpItinerary();

    const res = await as.blake.get('/itinerary');

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      editable: true,
      reason: null,
      destination: { destinationId: rome, name: 'Rome' },
      items: [],
    });
  });

  it('is locked while the poll is open', async () => {
    const { as } = await setUpPoll();

    const res = await as.alex.get('/itinerary');

    expect(res.body).toMatchObject({ editable: false, reason: 'poll_open', destination: null });
  });

  it('is locked after a tie until the organizer chooses (FR-30)', async () => {
    const { as, rome, paris } = await setUpPoll();
    await vote(as.alex, [rome]);
    await vote(as.blake, [paris]);
    await as.organizer.post('/close');

    expect((await as.alex.get('/itinerary')).body).toMatchObject({ editable: false, reason: 'tie' });

    await as.organizer.post('/resolve-tie').send({ destinationId: paris });
    expect((await as.alex.get('/itinerary')).body).toMatchObject({
      editable: true,
      destination: { destinationId: paris, name: 'Paris' },
    });
  });

  it('FR-29: is locked when there is no winner', async () => {
    const { as } = await setUpPoll();
    await as.organizer.post('/close');

    expect((await as.alex.get('/itinerary')).body).toMatchObject({ editable: false, reason: 'no_winner' });
  });

  it('lists items earliest first', async () => {
    const { as } = await setUpItinerary();
    await addItem(as.alex, { title: 'Dinner', startsAt: '2026-12-12T19:00:00Z' });
    await addItem(as.blake, { title: 'Breakfast', startsAt: '2026-12-12T07:30:00Z' });

    const { items } = (await as.alex.get('/itinerary')).body;

    expect(items.map((i) => i.title)).toEqual(['Breakfast', 'Dinner']);
  });

  it('SEC-01 / SEC-10: needs a member token for this trip', async () => {
    const { tripId } = await setUpItinerary();
    const other = await setUpPoll();

    expect((await api().get(`/api/trips/${tripId}/itinerary`)).status).toBe(401);
    const crossTrip = await api()
      .get(`/api/trips/${tripId}/itinerary`)
      .set('X-Member-Token', other.tokens.alex);
    expect(crossTrip.status).toBe(401);
  });
});

describe('adding items (FR-22)', () => {
  it('saves an item at version 1, stored in UTC', async () => {
    const { as } = await setUpItinerary();

    const res = await as.alex.post('/itinerary').send(item());

    expect(res.status).toBe(201);
    expect(res.body.item).toMatchObject({
      title: 'Colosseum tour',
      startsAt: '2026-12-12T08:00:00.000Z',
      description: 'Meet at the metro exit',
      version: 1,
    });
  });

  it('trims text and stores a blank description as none', async () => {
    const { as } = await setUpItinerary();

    const saved = await addItem(as.alex, { title: '  Museum  ', description: '   ' });

    expect(saved).toMatchObject({ title: 'Museum', description: null });
  });

  it.each([
    ['an empty title', { title: '  ' }],
    ['a title over 100 characters', { title: 'x'.repeat(101) }],
    ['a description over 500 characters', { description: 'x'.repeat(501) }],
    ['a time without a time zone', { startsAt: '2026-12-12T09:00:00' }],
    ['a date with no time', { startsAt: '2026-12-12' }],
    ['an impossible date', { startsAt: '2026-02-31T09:00:00Z' }],
  ])('rejects %s', async (_, fields) => {
    const { as } = await setUpItinerary();

    const res = await as.alex.post('/itinerary').send(item(fields));

    expect(res.status).toBe(400);
  });

  it('is rejected while the itinerary is locked', async () => {
    const { as } = await setUpPoll();

    const res = await as.alex.post('/itinerary').send(item());

    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('itinerary_locked');
  });
});

describe('editing items (FR-23, FR-25, NFR-03)', () => {
  it('saves the change and increments the version', async () => {
    const { as } = await setUpItinerary();
    const saved = await addItem(as.alex);

    const res = await as.blake.patch(`/itinerary/${saved.itemId}`).send({ version: 1, title: 'Colosseum and Forum' });

    expect(res.status).toBe(200);
    expect(res.body.item).toMatchObject({
      title: 'Colosseum and Forum',
      description: 'Meet at the metro exit',
      version: 2,
    });
  });

  it('can clear the description', async () => {
    const { as } = await setUpItinerary();
    const saved = await addItem(as.alex);

    const res = await as.alex.patch(`/itinerary/${saved.itemId}`).send({ version: 1, description: '' });

    expect(res.body.item.description).toBeNull();
  });

  it('rejects an outdated version with 409 and keeps the stored item', async () => {
    const { as } = await setUpItinerary();
    const saved = await addItem(as.alex);
    await as.alex.patch(`/itinerary/${saved.itemId}`).send({ version: 1, title: 'First edit' });

    const res = await as.blake.patch(`/itinerary/${saved.itemId}`).send({ version: 1, title: 'Second edit' });

    expect(res.status).toBe(409);
    expect(res.body.error).toMatchObject({
      code: 'version_conflict',
      current: { title: 'First edit', version: 2 },
    });
    const { items } = (await as.alex.get('/itinerary')).body;
    expect(items[0]).toMatchObject({ title: 'First edit', version: 2 });
  });

  it('lets only one of two simultaneous edits of the same version win', async () => {
    const { as } = await setUpItinerary();
    const saved = await addItem(as.alex);

    const results = await Promise.all([
      as.alex.patch(`/itinerary/${saved.itemId}`).send({ version: 1, title: 'Alex' }),
      as.blake.patch(`/itinerary/${saved.itemId}`).send({ version: 1, title: 'Blake' }),
    ]);

    expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
    const { items } = (await as.alex.get('/itinerary')).body;
    expect(items[0].version).toBe(2);
  });

  it('needs a version and at least one field', async () => {
    const { as } = await setUpItinerary();
    const saved = await addItem(as.alex);

    expect((await as.alex.patch(`/itinerary/${saved.itemId}`).send({ title: 'No version' })).status).toBe(400);
    expect((await as.alex.patch(`/itinerary/${saved.itemId}`).send({ version: 1 })).status).toBe(400);
  });

  it('returns 404 for an item that was deleted', async () => {
    const { as } = await setUpItinerary();
    const saved = await addItem(as.alex);
    await as.alex.delete(`/itinerary/${saved.itemId}`).send({ version: 1 });

    const res = await as.blake.patch(`/itinerary/${saved.itemId}`).send({ version: 1, title: 'Too late' });

    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe('item_not_found');
  });

  it("SEC-10: cannot edit another trip's item", async () => {
    const { as } = await setUpItinerary();
    const other = await setUpItinerary();
    const saved = await addItem(other.as.alex);

    const res = await as.alex.patch(`/itinerary/${saved.itemId}`).send({ version: 1, title: 'Hijack' });

    expect(res.status).toBe(404);
    expect((await other.as.alex.get('/itinerary')).body.items[0].title).toBe('Colosseum tour');
  });
});

describe('deleting items (FR-24, FR-25)', () => {
  it('deletes with the current version', async () => {
    const { as } = await setUpItinerary();
    const saved = await addItem(as.alex);

    const res = await as.blake.delete(`/itinerary/${saved.itemId}`).send({ version: 1 });

    expect(res.status).toBe(204);
    expect((await as.alex.get('/itinerary')).body.items).toEqual([]);
  });

  it('rejects an outdated version with 409 and keeps the item', async () => {
    const { as } = await setUpItinerary();
    const saved = await addItem(as.alex);
    await as.alex.patch(`/itinerary/${saved.itemId}`).send({ version: 1, title: 'Edited' });

    const res = await as.blake.delete(`/itinerary/${saved.itemId}`).send({ version: 1 });

    expect(res.status).toBe(409);
    expect(res.body.error.current.version).toBe(2);
    expect((await as.alex.get('/itinerary')).body.items).toHaveLength(1);
  });
});

describe('reopening the poll (FR-27)', () => {
  it('keeps the itinerary but stops edits until the poll closes again', async () => {
    const { as } = await setUpItinerary();
    const saved = await addItem(as.alex);

    await as.organizer.post('/reopen');

    const view = (await as.alex.get('/itinerary')).body;
    expect(view).toMatchObject({ editable: false, reason: 'poll_open' });
    expect(view.items).toHaveLength(1);
    expect((await as.alex.patch(`/itinerary/${saved.itemId}`).send({ version: 1, title: 'x' })).status).toBe(409);
    expect((await as.alex.delete(`/itinerary/${saved.itemId}`).send({ version: 1 })).status).toBe(409);

    await as.organizer.post('/close');
    expect((await as.alex.get('/itinerary')).body.editable).toBe(true);
  });
});

describe('Realtime token (SEC-11)', () => {
  const VARS = ['SUPABASE_URL', 'SUPABASE_ANON_KEY', 'SUPABASE_JWT_SECRET'];
  const saved = {};
  beforeEach(() => {
    for (const name of VARS) saved[name] = process.env[name];
  });
  afterEach(() => {
    for (const name of VARS) {
      if (saved[name] === undefined) delete process.env[name];
      else process.env[name] = saved[name];
    }
  });

  it("gives a member a token for their own trip's channel", async () => {
    Object.assign(process.env, {
      SUPABASE_URL: 'https://example.supabase.co',
      SUPABASE_ANON_KEY: 'public-anon-key',
      SUPABASE_JWT_SECRET: 'test-secret',
    });
    const { tripId, as } = await setUpItinerary();

    const res = await as.alex.get('/realtime');

    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.body).toMatchObject({
      url: 'https://example.supabase.co',
      apiKey: 'public-anon-key',
      topic: expect.stringMatching(new RegExp(`^trip:${tripId}:[0-9a-f-]{36}$`)),
    });
    const claims = JSON.parse(Buffer.from(res.body.token.split('.')[1], 'base64url').toString());
    expect(claims.trip_id).toBe(tripId);
    expect(JSON.stringify(res.body)).not.toContain('test-secret');
  });

  it('needs a member token', async () => {
    const { tripId } = await setUpItinerary();

    expect((await api().get(`/api/trips/${tripId}/realtime`)).status).toBe(401);
  });

  it('answers 503 when Realtime is not configured, so the browser polls instead', async () => {
    for (const name of VARS) delete process.env[name];
    const { as } = await setUpItinerary();

    const res = await as.alex.get('/realtime');

    expect(res.status).toBe(503);
    expect(res.body.error.code).toBe('realtime_unavailable');
  });
});
