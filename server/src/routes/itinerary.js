const { Router } = require('express');
const { ApiError, badRequest } = require('../lib/errors');
const { isUuid, requiredText } = require('../lib/validate');
const { requireMember } = require('../middleware/auth');
const { deadlineParam } = require('../middleware/deadline');
const { realtimeConfig, signRealtimeToken } = require('../lib/realtimeToken');

// The shared itinerary (FR-16, FR-22 to FR-25, FR-27). Every route needs a
// member token for this trip (SEC-10). Edits use the item's version number so
// a stale edit never overwrites a newer one (ADR-001, NFR-03).

const ITEM_COLUMNS = 'item_id, title, starts_at, description, version, updated_at';

function formatItem(row) {
  return {
    itemId: row.item_id,
    title: row.title,
    startsAt: new Date(row.starts_at).toISOString(),
    description: row.description,
    version: row.version,
    updatedAt: new Date(row.updated_at).toISOString(),
  };
}

// FR-16 / FR-27: the itinerary is open for editing once a winner is decided,
// and pauses (but stays stored) while the poll is reopened.
function itineraryState(trip) {
  if (trip.status === 'closed' && trip.winner_id) return { editable: true, reason: null };
  if (trip.status === 'open') return { editable: false, reason: 'poll_open' };
  if (trip.status === 'tie') return { editable: false, reason: 'tie' };
  return { editable: false, reason: 'no_winner' };
}

const notEditable = () =>
  new ApiError(409, 'itinerary_locked', 'The itinerary can be edited once a winning destination is decided.');

// Locks the trip row so a concurrent reopen waits until this edit commits.
async function requireEditable(tx, tripId) {
  const { rows } = await tx.query('select status, winner_id from trips where trip_id = $1 for share', [tripId]);
  if (!itineraryState(rows[0]).editable) throw notEditable();
}

// FR-22: an ISO 8601 date and time with a time zone, stored in UTC.
function requiredStartsAt(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/.test(value)) {
    throw badRequest('startsAt must be a date and time with a time zone, e.g. 2026-12-12T09:00:00Z');
  }
  // Date() quietly turns 31 February into 3 March, so check the calendar day too.
  const [year, month, day] = value.slice(0, 10).split('-').map(Number);
  const date = new Date(value);
  if (Number.isNaN(date.getTime()) || new Date(Date.UTC(year, month - 1, day)).getUTCDate() !== day) {
    throw badRequest('startsAt is not a valid date and time');
  }
  return date.toISOString();
}

function optionalDescription(value) {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') throw badRequest('description must be text');
  const trimmed = value.trim();
  if (trimmed.length > 500) throw badRequest('description must be at most 500 characters');
  return trimmed === '' ? null : trimmed;
}

function requiredVersion(value) {
  if (!Number.isInteger(value) || value < 1) {
    throw badRequest('version must be the version number you last loaded');
  }
  return value;
}

const itemNotFound = () =>
  new ApiError(404, 'item_not_found', 'That itinerary item no longer exists.');

// FR-25: the stored item is kept and returned so the browser can show it.
const versionConflict = (row) =>
  new ApiError(409, 'version_conflict', 'Someone else changed this item. Reload the latest version before trying again.', {
    current: formatItem(row),
  });

// The item exists in this trip but its version moved on, or it is gone.
async function staleOrMissing(tx, tripId, itemId) {
  const { rows } = await tx.query(
    `select ${ITEM_COLUMNS} from itinerary_items where item_id = $1 and trip_id = $2`,
    [itemId, tripId],
  );
  return rows.length ? versionConflict(rows[0]) : itemNotFound();
}

function itineraryRouter(db) {
  const router = Router();
  const member = requireMember(db);
  router.param('tripId', deadlineParam(db));

  // The itinerary, earliest first, with whether it can be edited right now.
  router.get('/:tripId/itinerary', member, async (req, res) => {
    const { tripId } = req.params;
    const { rows: trips } = await db.query(
      `select t.status, t.winner_id, d.name as winner_name
         from trips t
         left join destinations d on d.destination_id = t.winner_id
        where t.trip_id = $1`,
      [tripId],
    );
    const { rows: items } = await db.query(
      `select ${ITEM_COLUMNS} from itinerary_items
        where trip_id = $1
        order by starts_at, updated_at, item_id`,
      [tripId],
    );
    const trip = trips[0];
    res.json({
      ...itineraryState(trip),
      destination: trip.winner_id ? { destinationId: trip.winner_id, name: trip.winner_name } : null,
      items: items.map(formatItem),
    });
  });

  // FR-22: add an item.
  router.post('/:tripId/itinerary', member, async (req, res) => {
    const { tripId } = req.params;
    const title = requiredText(req.body?.title, 'title', 100);
    const startsAt = requiredStartsAt(req.body?.startsAt);
    const description = optionalDescription(req.body?.description);

    const item = await db.transaction(async (tx) => {
      await requireEditable(tx, tripId);
      const { rows } = await tx.query(
        `insert into itinerary_items (trip_id, title, starts_at, description, created_by)
         values ($1, $2, $3, $4, $5)
         returning ${ITEM_COLUMNS}`,
        [tripId, title, startsAt, description, req.member.memberId],
      );
      return rows[0];
    });

    res.status(201).json({ item: formatItem(item) });
  });

  // FR-23 / FR-25: edit an item using the version last loaded.
  router.patch('/:tripId/itinerary/:itemId', member, async (req, res) => {
    const { tripId, itemId } = req.params;
    if (!isUuid(itemId)) throw itemNotFound();
    const body = req.body ?? {};
    const version = requiredVersion(body.version);
    const title = body.title === undefined ? null : requiredText(body.title, 'title', 100);
    const startsAt = body.startsAt === undefined ? null : requiredStartsAt(body.startsAt);
    const changeDescription = body.description !== undefined;
    const description = changeDescription ? optionalDescription(body.description) : null;
    if (title === null && startsAt === null && !changeDescription) {
      throw badRequest('Send at least one of title, startsAt or description');
    }

    const item = await db.transaction(async (tx) => {
      await requireEditable(tx, tripId);
      // Succeeds only if nobody saved a newer version first (ADR-001).
      const { rows } = await tx.query(
        `update itinerary_items
            set title = coalesce($4::text, title),
                starts_at = coalesce($5::timestamptz, starts_at),
                description = case when $6::boolean then $7::text else description end,
                version = version + 1,
                updated_at = now()
          where item_id = $1 and trip_id = $2 and version = $3
          returning ${ITEM_COLUMNS}`,
        [itemId, tripId, version, title, startsAt, changeDescription, description],
      );
      if (rows.length === 0) throw await staleOrMissing(tx, tripId, itemId);
      return rows[0];
    });

    res.json({ item: formatItem(item) });
  });

  // FR-24 / FR-25: delete an item using the version last loaded.
  router.delete('/:tripId/itinerary/:itemId', member, async (req, res) => {
    const { tripId, itemId } = req.params;
    if (!isUuid(itemId)) throw itemNotFound();
    const version = requiredVersion(req.body?.version);

    await db.transaction(async (tx) => {
      await requireEditable(tx, tripId);
      const { rowCount } = await tx.query(
        'delete from itinerary_items where item_id = $1 and trip_id = $2 and version = $3',
        [itemId, tripId, version],
      );
      if (!rowCount) throw await staleOrMissing(tx, tripId, itemId);
    });

    res.status(204).end();
  });

  // SEC-11: a short-lived token that lets this member listen to their own
  // trip's itinerary channel, and nothing else. Asking again renews it.
  router.get('/:tripId/realtime', member, async (req, res) => {
    const config = realtimeConfig();
    if (!config) {
      throw new ApiError(503, 'realtime_unavailable', 'Live updates are not configured on this server.');
    }
    // Re-check membership here: removal may have committed after middleware.
    const { rows } = await db.query(
      'select t.realtime_epoch from trips t join members m on m.trip_id=t.trip_id where t.trip_id=$1 and m.member_id=$2',
      [req.params.tripId, req.member.memberId],
    );
    if (!rows.length) throw new ApiError(401, 'invalid_token', 'Your access to this trip has ended.');
    const epoch = rows[0].realtime_epoch;
    const { token, expiresAt } = signRealtimeToken({
      secret: config.secret,
      tripId: req.params.tripId,
      memberId: req.member.memberId,
      epoch,
    });
    res.set('Cache-Control', 'no-store');
    res.json({
      url: config.url,
      // The public (anon) key: safe in the browser, it grants nothing by itself.
      apiKey: config.anonKey,
      token,
      expiresAt,
      topic: `trip:${req.params.tripId}:${epoch}`,
    });
  });

  return router;
}

module.exports = { itineraryRouter, itineraryState };
