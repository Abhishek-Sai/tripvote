import { RealtimeClient } from '@supabase/realtime-js';
import { request } from './api.js';

// Membership changes rotate the private topic. Recheck every two seconds so
// remaining members move to the new topic, with a full snapshot before editing.
// Removed clients never receive future broadcasts on their abandoned topic.
export function connectItinerary({ tripId, token, reload, onChange, onStatus }) {
  const path = '/' + tripId;
  let stopped = false;
  let revoked = false;
  let client = null;
  let topic = null;
  let generation = 0;
  let checking = false;

  function setStatus(status) { if (!stopped) onStatus(status); }
  function disconnect() {
    generation += 1;
    if (client) client.disconnect();
    client = null;
    topic = null;
  }
  function revoke() {
    revoked = true;
    disconnect();
    setStatus('revoked');
  }
  async function resync() {
    const current = generation;
    setStatus('connecting');
    try {
      await reload();
      if (current === generation) setStatus(navigator.onLine === false ? 'offline' : 'live');
    } catch (error) {
      if (error.status === 401) revoke();
      else if (current === generation) setStatus('offline');
    }
  }

  async function check() {
    if (stopped || revoked || checking || document.hidden) return;
    checking = true;
    try {
      const config = await request(path + '/realtime', { token });
      if (stopped || revoked) return;
      if (topic === config.topic && client) return;
      disconnect();
      topic = config.topic;
      const current = generation;
      setStatus('connecting');
      client = new RealtimeClient(config.url.replace(/\/+$/, '') + '/realtime/v1', {
        params: { apikey: config.apiKey },
        accessToken: async () => (await request(path + '/realtime', { token })).token,
      });
      await client.setAuth(config.token);
      if (stopped || current !== generation) return;
      client.channel(config.topic, { config: { private: true } })
        .on('broadcast', { event: 'itinerary' }, ({ payload }) => {
          if (!stopped && current === generation) onChange(payload);
        })
        .subscribe((status) => {
          if (stopped || current !== generation) return;
          if (status === 'SUBSCRIBED') resync();
          else setStatus('offline');
        });
      // Also usable while the websocket is connecting; fetch current API data.
      await resync();
    } catch (error) {
      if (stopped) return;
      if (error.status === 401) revoke();
      else if (error.status === 503) { disconnect(); await resync(); }
      else { disconnect(); setStatus('offline'); }
    } finally { checking = false; }
  }

  const goOffline = () => { disconnect(); setStatus('offline'); };
  const goOnline = () => { if (!revoked) check(); };
  const onVisible = () => { if (!document.hidden) check(); };
  window.addEventListener('offline', goOffline);
  window.addEventListener('online', goOnline);
  document.addEventListener('visibilitychange', onVisible);
  setStatus(navigator.onLine === false ? 'offline' : 'connecting');
  check();
  const timer = setInterval(check, 2000);
  return () => {
    stopped = true;
    clearInterval(timer);
    disconnect();
    window.removeEventListener('offline', goOffline);
    window.removeEventListener('online', goOnline);
    document.removeEventListener('visibilitychange', onVisible);
  };
}
