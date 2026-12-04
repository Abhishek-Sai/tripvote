// Disposable local-only demo: no .env, no hosted database, no real user data.
const { createTestDb } = require('../server/tests/db/testDb');
const { createPgliteDb } = require('../server/src/lib/db');
const { createApp } = require('../server/src/app');
async function main() {
  const t = await createTestDb();
  const app = createApp({ db: createPgliteDb(t.db) });
  // Deliberately disable hosted Realtime in this process; UI uses API polling.
  delete process.env.SUPABASE_URL;
  delete process.env.SUPABASE_ANON_KEY;
  delete process.env.SUPABASE_JWT_SECRET;
  const server = app.listen(3001, '127.0.0.1', () => {
    console.log('Disposable demo API: http://127.0.0.1:3001');
    console.log('Run npm run dev:client and open http://localhost:5173');
    console.log('Create a synthetic trip. Data is erased when this process stops.');
    console.log('Realtime uses the documented 2-second polling fallback, not hosted websockets.');
  });
  const stop = () => server.close(async () => { await t.close(); process.exit(0); });
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}
main().catch((error) => { console.error(error); process.exitCode = 1; });
