import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import vm from 'node:vm';
import { URL } from 'node:url';

// Execute the production module with a deterministic fake transport and clock.
// No copied connection logic, real credentials, live service or wall-clock sleeps.
async function harness({ configured = true } = {}) {
  const statuses = [], clients = [], listeners = {}, timers = new Map(), changes = [];
  let topic = 'trip:a:epoch1', denied = false, reloadCount = 0, release;
  let holdReload = false;
  const context = vm.createContext({
    navigator: { onLine: true }, document: { hidden: false,
      addEventListener: (k, f) => { listeners[k] = f; }, removeEventListener: (k) => { delete listeners[k]; } },
    window: { addEventListener: (k, f) => { listeners[k] = f; }, removeEventListener: (k) => { delete listeners[k]; } },
    setInterval: (f) => { timers.set(f, f); return f; }, clearInterval: (id) => timers.delete(id),
  });
  class Transport {
    constructor() { clients.push(this); }
    async setAuth() {}
    disconnect() { this.disconnected = true; }
    channel(name) { this.topic = name; return this; }
    on(_type, _event, callback) { this.deliver = callback; return this; }
    subscribe(callback) { this.status = callback; return this; }
  }
  const api = async () => {
    if (denied) throw Object.assign(new Error('revoked'), { status: 401 });
    if (!configured) throw Object.assign(new Error('not configured'), { status: 503 });
    return { topic, url: 'https://fake.supabase.co', token: 'fake', apiKey: 'fake' };
  };
  const realtime = new vm.SyntheticModule(['RealtimeClient'], function () { this.setExport('RealtimeClient', Transport); }, { context });
  const request = new vm.SyntheticModule(['request'], function () { this.setExport('request', api); }, { context });
  const module = new vm.SourceTextModule(readFileSync(new URL('../src/itineraryLive.js', import.meta.url), 'utf8'), { context });
  await module.link((name) => name === './api.js' ? request : realtime);
  await module.evaluate();
  const stop = module.namespace.connectItinerary({ tripId: 'a', token: 'member',
    reload: async () => { reloadCount++; if (holdReload) await new Promise((r) => { release = r; }); },
    onChange: (event) => changes.push(event), onStatus: (status) => statuses.push(status) });
  const settle = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };
  await settle();
  return { statuses, clients, listeners, timers, changes, stop, settle,
    tick: async () => { for (const f of [...timers.values()]) f(); await settle(); },
    rotate: () => { topic = 'trip:a:epoch2'; }, revoke: () => { denied = true; },
    hold: () => { holdReload = true; }, release: () => { holdReload = false; release(); },
    get reloadCount() { return reloadCount; },
  };
}

test('rotation disconnects the old channel, resyncs and ignores its delayed payloads', async () => {
  const h = await harness();
  assert.equal(h.clients[0].topic, 'trip:a:epoch1');
  h.rotate(); await h.tick();
  assert.equal(h.clients[0].disconnected, true);
  assert.equal(h.clients[1].topic, 'trip:a:epoch2');
  h.clients[0].deliver({ payload: { title: 'late old event' } });
  h.clients[1].deliver({ payload: { title: 'new event' } });
  assert.equal(h.changes.length, 1);
  assert.equal(h.changes[0].title, 'new event');
  assert.equal(h.reloadCount, 2);
  h.stop();
});

test('revoked membership disconnects and never accepts later old-channel events', async () => {
  const h = await harness();
  h.revoke(); await h.tick();
  assert.equal(h.statuses.at(-1), 'revoked');
  assert.equal(h.clients[0].disconnected, true);
  h.clients[0].deliver({ payload: { title: 'not allowed' } });
  assert.equal(h.changes.length, 0);
  await h.tick();
  assert.equal(h.clients.length, 1);
  h.stop();
});

test('fallback recovery stays connecting until the snapshot finishes', async () => {
  const h = await harness({ configured: false });
  h.hold(); await h.tick();
  assert.equal(h.statuses.at(-1), 'connecting');
  h.release(); await h.settle();
  assert.equal(h.statuses.at(-1), 'live');
  h.stop();
});

test('offline immediately disables access and cleanup removes timers/listeners', async () => {
  const h = await harness();
  h.listeners.offline();
  assert.equal(h.statuses.at(-1), 'offline');
  assert.equal(h.clients[0].disconnected, true);
  h.stop();
  assert.equal(h.timers.size, 0);
  assert.equal(Object.keys(h.listeners).length, 0);
});
