const crypto = require('crypto');
const { realtimeConfig, signRealtimeToken, TOKEN_TTL_SECONDS } = require('../src/lib/realtimeToken');

const decode = (part) => JSON.parse(Buffer.from(part, 'base64url').toString());

describe('signRealtimeToken (SEC-11)', () => {
  const now = Date.UTC(2026, 10, 28, 12, 0, 0);
  const { token, expiresAt } = signRealtimeToken({
    secret: 'test-secret',
    tripId: 'trip-1',
    memberId: 'member-1',
    epoch: 'epoch-1',
    now,
  });
  const [header, payload, signature] = token.split('.');

  it('carries the trip and member, as an authenticated Supabase user', () => {
    expect(decode(header)).toEqual({ alg: 'HS256', typ: 'JWT' });
    expect(decode(payload)).toEqual({
      role: 'authenticated',
      aud: 'authenticated',
      sub: 'member-1',
      trip_id: 'trip-1',
      epoch: 'epoch-1',
      iat: now / 1000,
      exp: now / 1000 + TOKEN_TTL_SECONDS,
    });
  });

  it('expires after ten minutes', () => {
    expect(expiresAt).toBe('2026-11-28T12:10:00.000Z');
  });

  it('is signed with the secret, so a changed trip id is detectable', () => {
    const expected = crypto.createHmac('sha256', 'test-secret').update(`${header}.${payload}`).digest('base64url');
    expect(signature).toBe(expected);

    const forged = Buffer.from(JSON.stringify({ ...decode(payload), trip_id: 'trip-2' })).toString('base64url');
    const forgedSignature = crypto.createHmac('sha256', 'test-secret').update(`${header}.${forged}`).digest('base64url');
    expect(forgedSignature).not.toBe(signature);
  });
});

describe('realtimeConfig', () => {
  const full = { SUPABASE_URL: 'https://x.supabase.co', SUPABASE_ANON_KEY: 'anon', SUPABASE_JWT_SECRET: 's' };

  it('is set only when the URL, anon key and secret are all present', () => {
    expect(realtimeConfig(full)).toEqual({ url: full.SUPABASE_URL, anonKey: 'anon', secret: 's' });
    for (const name of Object.keys(full)) {
      expect(realtimeConfig({ ...full, [name]: '' })).toBeNull();
    }
  });
});
