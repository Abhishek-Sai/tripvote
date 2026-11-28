import { RealtimeClient } from '@supabase/realtime-js';
import { request } from './api.js';

// How often to check for changes when Realtime is not configured on the server.
// Two seconds keeps updates inside FR-17's three-second target.
const FALLBACK_POLL_MS = 2000;

// Keeps the itinerary in sync with other members (FR-17, FR-18, NFR-08).
//
// With Realtime configured, the API issues a short-lived token that only
// opens this trip's private channel (SEC-11), and changes arrive within a
// second. Without it, the itinerary is fetched every two seconds.
//
// Calls onStatus('connecting' | 'live' | 'offline'), reload() whenever a fresh
// copy is needed (on connect and on every reconnect), and onChange(message)
// for each change broadcast by the database. Returns a function that stops it.
export function connectItinerary({ tripId, token, reload, onChange, onStatus }) {
  const path = '/' + tripId;
  let stopped = false;
  let client = null;
  let timer = null;

  const setStatus = (status) => {
    if (!stopped) onStatus(status);
  };

  // Fetch the latest copy before allowing edits again (NFR-08).
  async function resync() {
    try {
      await reload();
      setStatus(navigator.onLine === false ? 'offline' : 'live');
    } catch {
      setStatus('offline');
    }
  }

  function startPolling() {
    resync();
    timer = setInterval(() => {
      if (!document.hidden) resync();
    }, FALLBACK_POLL_MS);
  }

  async function startRealtime() {
    let config;
    try {
      config = await request(path + '/realtime', { token });
    } catch (error) {
      if (stopped) return;
      if (error.status === 503) startPolling(); // Realtime not set up on this server
      else {
        setStatus('offline');
        timer = setTimeout(startRealtime, 5000);
      }
      return;
    }
    if (stopped) return;

    let firstToken = config.token;
    client = new RealtimeClient(config.url.replace(/\/+$/, '') + '/realtime/v1', {
      params: { apikey: config.apiKey },
      // Asked again on reconnect and before the token expires. A removed member
      // gets 401 here and stops receiving changes (FR-32).
      accessToken: async () => {
        if (firstToken) {
          const value = firstToken;
          firstToken = null;
          return value;
        }
        return (await request(path + '/realtime', { token })).token;
      },
    });

    // Load the token before joining: otherwise the first join goes out with only
    // the public key, is refused, and succeeds on a retry seconds later.
    try {
      await client.setAuth();
    } catch {
      setStatus('offline');
    }
    if (stopped) {
      client.disconnect();
      return;
    }

    client
      .channel(config.topic, { config: { private: true } })
      .on('broadcast', { event: 'itinerary' }, ({ payload }) => {
        if (!stopped) onChange(payload);
      })
      .subscribe((status) => {
        if (status === 'SUBSCRIBED') resync();
        else setStatus(status === 'CLOSED' && stopped ? 'live' : 'offline');
      });
  }

  // FR-18: the browser going offline disables editing straight away.
  const goOffline = () => setStatus('offline');
  const goOnline = () => {
    setStatus('connecting');
    resync();
  };
  window.addEventListener('offline', goOffline);
  window.addEventListener('online', goOnline);

  setStatus(navigator.onLine === false ? 'offline' : 'connecting');
  startRealtime();

  return () => {
    stopped = true;
    clearInterval(timer);
    clearTimeout(timer);
    window.removeEventListener('offline', goOffline);
    window.removeEventListener('online', goOnline);
    if (client) client.removeAllChannels().finally(() => client.disconnect());
  };
}
