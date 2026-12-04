# TripVote local feature demo

This local branch adds organizer member management, trip deletion and authenticated write limiting. Nothing has been pushed or deployed.

## Start a disposable demo

Use Node.js 20 or newer. From this repository, run `npm ci` if dependencies are not installed.

In terminal 1:

```sh
npm run demo:server
```

In terminal 2:

```sh
npm run dev:client
```

Open the local address printed by Vite (normally http://localhost:5173). The demo API listens on 127.0.0.1:3001. The demo uses an in-memory PostgreSQL-compatible database with all migrations; it does not load .env or use the hosted database. Stopping the demo API erases the demo data. If port 3001 is in use, stop the other local server first.

## Saturday walkthrough

1. Create a synthetic trip. As organizer, find **Trip members** in the organizer controls.
2. Open the invite link in a private window or another browser and join as a demo member. Separate browser storage keeps the organizer session intact. Propose a destination and submit a ballot.
3. In the organizer window, refresh the members list. Remove the demo member and confirm. Their ballot is removed, their existing token stops working, and remaining member/vote counts update. Authored destinations and itinerary entries remain. Closed results are recounted.
4. The removed member's open page should lose access on its next refresh/check. Removing someone does not ban them: the public invite still allows a fresh join.
5. On a disposable trip, select **Delete entire trip** and confirm. The trip, members, ballots, destinations and itinerary are deleted together. Its previous links no longer give access.
6. For the rate limit, make more than ten authenticated changes within sixty seconds. The next write returns 429 with a Retry-After header; reads remain available. Failed authenticated write attempts also count. The automated tests exercise simultaneous requests and multiple app instances.

## What is included

- Organizer-only member list without tokens or ballot details; organizer cannot remove themself.
- Member removal and vote cleanup, closed-result recount, token revocation, and private realtime topic rotation.
- Organizer-only trip deletion with database cascades and confirmation.
- A database-backed rolling limit of ten authenticated writes per member per sixty seconds, shared across server instances. Public trip creation and joining are outside this limiter.
- Frontend recovery after revoked access, offline state, and channel rotation.

## Validation and hosted deployment boundary

```sh
npm test
npm run lint
npm run build
```

The backend suite covers authorization, cascades, closed-result recounting, persisted rate limits, concurrent writes and database-trigger channel rotation. Frontend transport tests cover channel rotation, delayed old events, revocation and offline/recovery behavior.

This disposable demo intentionally uses the two-second API polling fallback. Tests of database triggers and mocked websocket transport do not demonstrate hosted Supabase websocket behavior. Before any later hosted rollout, apply `supabase/migrations/20261203000000_member_management.sql` in a test environment and verify real private-channel authorization, token refresh, removal during an active session, and reconnection with two browsers. The app now requires this migration. No hosted migration has been applied as part of this local work.
