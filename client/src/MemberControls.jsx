import { useEffect, useState } from 'react';
import { request, writeSession } from './api.js';

export default function MemberControls({ tripId, tripName, token, onChange }) {
  const [members, setMembers] = useState([]);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const path = '/' + tripId;

  async function load() {
    const data = await request(path + '/members', { token, organizer: true });
    setMembers(data.members);
    setLoaded(true);
  }
  useEffect(() => {
    let active = true;
    request('/' + tripId + '/members', { token, organizer: true })
      .then((data) => { if (active) { setMembers(data.members); setLoaded(true); } })
      .catch((failure) => { if (active) setError(failure.message); });
    return () => { active = false; };
  }, [tripId, token]);

  async function remove(member) {
    if (!window.confirm(`Remove ${member.displayName}? Their vote will be deleted and their current access revoked. Closed results will be recounted. The public invite can still be used to join again.`)) return;
    setBusy(true);
    setError('');
    try {
      await request(path + '/members/' + member.memberId, { method: 'DELETE', token, organizer: true });
      setMembers((current) => current.filter((m) => m.memberId !== member.memberId));
      await onChange();
    } catch (failure) { setError(failure.message); }
    finally { setBusy(false); }
  }

  async function deleteTrip() {
    if (!window.confirm(`Permanently delete "${tripName}" and all its members, votes and itinerary? This cannot be undone.`)) return;
    setBusy(true);
    setError('');
    try {
      await request(path, { method: 'DELETE', token, organizer: true });
      writeSession(tripId, null);
      window.location.assign('/');
    } catch (failure) { setError(failure.message); setBusy(false); }
  }

  return (
    <div className="member-controls">
      <h3>Trip members</h3>
      <p>Removing a member deletes their vote and revokes their current link. It does not ban them from the public invite.</p>
      {error && <p className="notice error" role="alert">{error}</p>}
      {!loaded && <p role="status">Load the member list to manage access.</p>}
      <button type="button" className="secondary" disabled={busy} onClick={() => {
        setError(''); load().catch((failure) => setError(failure.message));
      }}>Refresh members</button>
      <ul className="options">
        {members.map((member) => <li key={member.memberId}>
          <span>{member.displayName}{member.isOrganizer ? ' · Organizer' : ''}</span>
          {!member.isOrganizer && <button type="button" className="text-button" disabled={busy}
            aria-label={'Remove member ' + member.displayName} onClick={() => remove(member)}>Remove member</button>}
        </li>)}
      </ul>
      <h3>Delete trip</h3>
      <p>Deletes the entire trip, all ballots and the shared itinerary.</p>
      <button type="button" className="danger" disabled={busy} onClick={deleteTrip}>Delete entire trip</button>
    </div>
  );
}
