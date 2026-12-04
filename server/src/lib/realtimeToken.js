const crypto = require('crypto');

// Lifetime of a Realtime token. The browser asks the API for a new one before
// it runs out, so a removed member loses live updates within this time (FR-32).
const TOKEN_TTL_SECONDS = 10 * 60;

const base64url = (value) => Buffer.from(value).toString('base64url');

// Signs a Supabase-compatible JWT (HS256) for one member of one trip. The
// Realtime policy on realtime.messages only lets it read 'trip:<trip_id>' (SEC-11).
function signRealtimeToken({ secret, tripId, memberId, epoch, now = Date.now() }) {
  const issuedAt = Math.floor(now / 1000);
  const header = { alg: 'HS256', typ: 'JWT' };
  const payload = {
    role: 'authenticated',
    aud: 'authenticated',
    sub: memberId,
    trip_id: tripId,
    epoch,
    iat: issuedAt,
    exp: issuedAt + TOKEN_TTL_SECONDS,
  };
  const unsigned = `${base64url(JSON.stringify(header))}.${base64url(JSON.stringify(payload))}`;
  const signature = crypto.createHmac('sha256', secret).update(unsigned).digest('base64url');
  return { token: `${unsigned}.${signature}`, expiresAt: new Date(payload.exp * 1000).toISOString() };
}

// Realtime needs the project URL, its public (anon) key and the JWT secret.
// Without them the browser falls back to checking the API every few seconds.
function realtimeConfig(env = process.env) {
  const url = env.SUPABASE_URL;
  const anonKey = env.SUPABASE_ANON_KEY;
  const secret = env.SUPABASE_JWT_SECRET;
  return url && anonKey && secret ? { url, anonKey, secret } : null;
}

module.exports = { signRealtimeToken, realtimeConfig, TOKEN_TTL_SECONDS };
