import { useEffect, useRef, useState } from 'react';
import CopyLink from './CopyLink.jsx';
import Itinerary from './Itinerary.jsx';
import Results from './Results.jsx';
import MemberControls from './MemberControls.jsx';
import { request, writeSession } from './api.js';

// How often an open page checks for other members' changes. The SRS asks for
// Realtime only on the itinerary (FR-17); the poll page polls instead.
const POLL_INTERVAL_MS = 5000;

export default function Poll({ initial, token, organizerRoute }) {
  const [snapshot, setSnapshot] = useState(initial);
  const [draft, setDraft] = useState(null);
  const [feedback, setFeedback] = useState({});
  const [busy, setBusy] = useState(false);
  const [results, setResults] = useState(null);
  const [accessLost, setAccessLost] = useState(false);
  // Counts this page's own saves, so a background check that started before a
  // save cannot overwrite the newer state with an older one.
  const writes = useRef(0);
  const { trip, destinations, ballot } = snapshot;
  const path = '/' + trip.tripId;
  const open = trip.status === 'open';
  const organizer = organizerRoute && initial.me.isOrganizer;
  const byId = new Map(destinations.map((destination) => [destination.destinationId, destination]));
  const savedRanking = ballot?.rankedDestinationIds ?? [];
  const ranking = ((open ? draft : null) ?? savedRanking).filter((id) => byId.has(id));
  const canRank = open && destinations.length >= 2 && !busy;

  function changeRanking(next) {
    setDraft(next);
    setFeedback({});
  }

  function move(index, offset) {
    const target = index + offset;
    if (!canRank || index < 0 || target < 0 || target >= ranking.length) return;
    const next = [...ranking];
    [next[index], next[target]] = [next[target], next[index]];
    changeRanking(next);
  }

  // FR-15: results exist once the poll has closed (by the organizer or the deadline).
  useEffect(() => {
    if (open) return undefined;
    const controller = new AbortController();
    request(path + '/results', { token, signal: controller.signal })
      .then(setResults)
      .catch((error) => {
        if (error.name !== 'AbortError') setFeedback({ error: error.message });
      });
    return () => controller.abort();
  }, [open, path, token, trip.status, trip.winnerId]);

  // FR-28: when the deadline passes while the page is open, reload so members
  // see the poll close and the results without pressing Refresh.
  useEffect(() => {
    if (!open || !trip.deadline) return undefined;
    const wait = new Date(trip.deadline).getTime() - Date.now() + 1000;
    if (wait > 2 ** 31 - 1) return undefined; // too far off for setTimeout
    const timer = setTimeout(() => {
      refresh().catch(() => setFeedback({ error: 'Could not refresh the poll. Use Refresh to try again.' }));
    }, Math.max(wait, 0));
    return () => clearTimeout(timer);
    // refresh only reads path and token, which are in the dependency list.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, trip.deadline, path, token]);

  // Keep the page current: new destinations, voting progress, the poll closing
  // or reopening, and the results. Pauses while the tab is hidden and checks
  // again as soon as it is shown. A member's unsaved ranking is kept.
  useEffect(() => {
    let stopped = false;
    async function check() {
      if (document.hidden) return;
      try {
        await refresh({ background: true });
      } catch (error) {
        if (error.status === 401) {
          writeSession(path.slice(1), null);
          setAccessLost(true);
        }
        // Transient network failures are retried on the next tick.
      }
    }
    const timer = setInterval(check, POLL_INTERVAL_MS);
    const onVisible = () => { if (!stopped && !document.hidden) check(); };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      stopped = true;
      clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisible);
    };
    // refresh only reads path and token, which are in the dependency list.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [path, token]);

  async function refresh({ background = false } = {}) {
    const startedAt = writes.current;
    const [{ trip: latest }, options, saved] = await Promise.all([
      request(path, { token }),
      request(path + '/destinations', { token }),
      request(path + '/ballot', { token }),
    ]);
    const latestResults = latest.status !== 'open' ? await request(path + '/results', { token }) : null;
    // Drop a background result if this page saved something in the meantime.
    if (background && writes.current !== startedAt) return;
    if (latestResults) setResults(latestResults);
    setSnapshot({ trip: latest, destinations: options.destinations, ballot: saved.ballot });
  }

  async function act(action, message) {
    setBusy(true);
    setFeedback({});
    writes.current += 1;
    try {
      await action();
      writes.current += 1;
      setFeedback({ message });
      try {
        await refresh();
      } catch {
        setFeedback({ message, error: 'Could not refresh the poll. Use Refresh to try again.' });
      }
    } catch (error) {
      setFeedback({ error: error.message, highlight: error.existingDestinationId });
      if (error.status === 409 || error.status === 400) {
        await refresh().catch(() => {});
      }
    } finally {
      setBusy(false);
    }
  }

  function addDestination(event) {
    event.preventDefault();
    const form = event.currentTarget;
    const fields = new FormData(form);
    act(async () => {
      const { destination } = await request(path + '/destinations', {
        method: 'POST',
        token,
        body: { name: fields.get('name').trim(), note: fields.get('note').trim() },
      });
      setSnapshot((current) => ({ ...current, destinations: [...current.destinations, destination] }));
      form.reset();
    }, 'Destination added.');
  }

  function saveBallot(event) {
    event.preventDefault();
    act(async () => {
      const saved = await request(path + '/ballot', {
        method: 'PUT',
        token,
        body: { rankedDestinationIds: ranking },
      });
      setSnapshot((current) => ({ ...current, ballot: saved.ballot }));
      setDraft(null);
    }, 'Vote saved.');
  }

  function removeDestination(destination) {
    if (!window.confirm('Remove ' + destination.name + ' from this poll and all ballots?')) return;
    act(async () => {
      await request(path + '/destinations/' + destination.destinationId, { method: 'DELETE', token, organizer });
      setSnapshot((current) => ({
        ...current,
        destinations: current.destinations.filter(({ destinationId }) => destinationId !== destination.destinationId),
      }));
    }, 'Destination removed.');
  }

  function closePoll() {
    if (!window.confirm('Close this poll? Members will no longer be able to vote.')) return;
    act(async () => {
      await request(path + '/close', { method: 'POST', token, organizer });
    }, 'Poll closed. Results are below.');
  }

  function reopenPoll() {
    if (!window.confirm('Reopen voting? Saved ballots are kept and the current result is cleared. Any deadline is removed.')) return;
    act(async () => {
      await request(path + '/reopen', { method: 'POST', token, organizer });
      setResults(null);
    }, 'Voting reopened.');
  }

  function resolveTie(finalist) {
    if (!window.confirm('Choose ' + finalist.name + ' as the winning destination?')) return;
    act(async () => {
      await request(path + '/resolve-tie', {
        method: 'POST', token, organizer, body: { destinationId: finalist.destinationId },
      });
    }, finalist.name + ' is the winning destination.');
  }

  async function refreshManually() {
    setBusy(true);
    try {
      await refresh();
      setFeedback({ message: 'Poll updated.' });
    } catch (error) {
      setFeedback({ error: error.message });
    } finally {
      setBusy(false);
    }
  }

  if (accessLost) return <section className="panel narrow">
    <h1>Trip access ended</h1>
    <p role="alert">This trip was deleted or your membership was removed.</p>
    <a href="/">Return home</a>
  </section>;

  return (
    <div className="workspace">
      <section className="trip-header">
        <div>
          <div className={'eyebrow' + (open ? '' : ' closed')}><span aria-hidden="true" />{open ? 'Voting open' : 'Voting closed'}</div>
          <h1>{trip.name}</h1>
          <p>Joined as <strong>{initial.me.displayName}</strong>{organizer ? ' · Organizer' : ''}</p>
          {trip.deadline && <p>Voting deadline <time dateTime={trip.deadline}>{new Date(trip.deadline).toLocaleString()}</time></p>}
        </div>
        <div className="progress-card">
          <div><strong>{trip.votedCount} of {trip.memberCount}</strong> voted</div>
          <progress aria-label="Voting progress" value={trip.votedCount} max={trip.memberCount || 1} />
          <button className="secondary" type="button" onClick={refreshManually} disabled={busy}>Refresh</button>
        </div>
      </section>
      {feedback.error && <p className="notice error" role="alert">{feedback.error}</p>}
      {feedback.message && <p className="notice" role="status">{feedback.message}</p>}
      {!open && <Results results={results} organizer={organizer} busy={busy} onResolveTie={resolveTie} />}
      <Itinerary tripId={trip.tripId} token={token} status={trip.status} winnerId={trip.winnerId} />
      <div className="poll-grid">
        <section className="panel">
          <h2>Destinations</h2>
          {destinations.length === 0 && <p>No destinations have been added yet.</p>}
          <ul className="options">
            {destinations.map((destination) => {
              const id = destination.destinationId;
              const ranked = ranking.includes(id);
              return (
                <li key={id} className={feedback.highlight === id ? 'highlight' : ''}>
                  <div>
                    <strong>{destination.name}</strong>
                    {destination.note && <p>{destination.note}</p>}
                  </div>
                  {open && (
                    <div className="row-actions">
                      <button className="secondary" disabled={!canRank || ranked} aria-label={'Rank ' + destination.name}
                        onClick={() => changeRanking([...ranking, id])}>{ranked ? 'Ranked' : 'Rank'}</button>
                      {organizer && <button className="text-button" disabled={busy} aria-label={'Remove ' + destination.name + ' from poll'}
                        onClick={() => removeDestination(destination)}>Remove option</button>}
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
          {open && (
            <form className="add-form" onSubmit={addDestination}>
              <label>Destination name<input name="name" required maxLength={60} placeholder="Cannon Beach" /></label>
              <label>Note <small>Optional</small><textarea name="note" maxLength={200} rows={2} /></label>
              <button className="secondary" disabled={busy}>Add destination</button>
            </form>
          )}
        </section>
        <section className="panel ballot-panel">
          <h2>Your ballot</h2>
          <p>{!open
            ? 'Voting has closed. This is the ballot you submitted. Only you can see it.'
            : destinations.length < 2
              ? 'Voting opens when there are at least two destinations.'
              : 'Rank one or more destinations. Only you can see your ballot.'}</p>
          <form onSubmit={saveBallot}>
            <ol className="ballot">
              {ranking.map((id, index) => {
                const name = byId.get(id).name;
                return (
                  <li key={id} draggable={canRank}
                    onDragStart={(event) => event.dataTransfer.setData('text/plain', id)}
                    onDragOver={(event) => { if (canRank) event.preventDefault(); }}
                    onDrop={(event) => {
                      event.preventDefault();
                      const source = ranking.indexOf(event.dataTransfer.getData('text/plain'));
                      if (!canRank || source < 0 || source === index) return;
                      const next = ranking.filter((entry) => entry !== ranking[source]);
                      next.splice(index, 0, ranking[source]);
                      changeRanking(next);
                    }}>
                    <span className="rank" aria-hidden="true">{index + 1}</span>
                    <strong>{name}</strong>
                    {open && <div className="row-actions">
                      <button type="button" className="secondary icon" aria-label={'Move ' + name + ' up'}
                        onClick={() => move(index, -1)} disabled={!canRank || index === 0}>↑</button>
                      <button type="button" className="secondary icon" aria-label={'Move ' + name + ' down'}
                        onClick={() => move(index, 1)} disabled={!canRank || index === ranking.length - 1}>↓</button>
                      <button type="button" className="secondary icon" aria-label={'Remove ' + name + ' from ballot'}
                        onClick={() => changeRanking(ranking.filter((entry) => entry !== id))} disabled={busy}>×</button>
                    </div>}
                  </li>
                );
              })}
            </ol>
            {ranking.length === 0 && <p className="empty">{open ? 'Your ballot is empty.' : 'You have no saved rankings.'}</p>}
            {open && <button className="primary full" disabled={!canRank || !ranking.length || (ballot && !draft)}>
              {ballot ? 'Update vote' : 'Save vote'}
            </button>}
          </form>
        </section>
      </div>
      {organizer && (
        <section className="panel organizer-panel">
          <h2>Organizer controls</h2>
          <MemberControls tripId={trip.tripId} tripName={trip.name} token={token} onChange={() => refresh()} />
          <CopyLink label="Member invite" path={'/trip/' + trip.tripId} />
          <CopyLink label="Private organizer link" path={'/trip/' + trip.tripId + '/organizer#' + token} />
          {open
            ? <button type="button" className="danger" disabled={busy} onClick={closePoll}>Close poll</button>
            : <button type="button" className="secondary" disabled={busy} onClick={reopenPoll}>Reopen poll</button>}
        </section>
      )}
    </div>
  );
}
