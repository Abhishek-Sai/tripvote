const { ApiError } = require('../lib/errors');

// Applied after authentication, to all authenticated mutation routes. PostgreSQL
// serializes this rolling window across instances; GET/HEAD do not consume it.
async function enforceWriteLimit(db, req, res) {
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return;
  const { rows } = await db.query('select public.consume_member_write($1) as retry_after', [req.member.memberId]);
  const retryAfter = rows[0].retry_after;
  if (retryAfter > 0) {
    res.set('Retry-After', String(retryAfter));
    throw new ApiError(429, 'rate_limited', `Too many changes. Try again in ${retryAfter} seconds.`, { retryAfter });
  }
}
module.exports = { enforceWriteLimit };
