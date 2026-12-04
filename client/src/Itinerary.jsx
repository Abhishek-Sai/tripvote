import { useCallback, useEffect, useRef, useState } from 'react';
import { request } from './api.js';
import { connectItinerary } from './itineraryLive.js';

// The shared itinerary (FR-16 to FR-18, FR-22 to FR-25, FR-27). Items are grouped
// by day in the viewer's time zone. Edits send the item's version; if someone
// saved first, a dialog shows the latest copy (ADR-001).
export default function Itinerary({ tripId, token, status, winnerId }) {
  const path = '/' + tripId;
  const [view, setView] = useState(null);
  const [connection, setConnection] = useState('connecting');
  // What is being edited: 'new', or the item as it was when Edit was pressed.
  // Saving sends that version, so a change that arrives meanwhile is never
  // silently overwritten (FR-25).
  const [editing, setEditing] = useState(null);
  const editingId = editing === 'new' ? 'new' : editing?.itemId ?? null;
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState({});
  const [conflict, setConflict] = useState(null);

  const reload = useCallback(async () => {
    setView(await request(path + '/itinerary', { token }));
  }, [path, token]);

  // A change broadcast by another member. Ignore anything older than what we have.
  const applyChange = useCallback(({ action, item, itemId }) => {
    setView((current) => {
      if (!current) return current;
      const others = current.items.filter((i) => i.itemId !== itemId);
      if (action === 'delete') return { ...current, items: others };
      const existing = current.items.find((i) => i.itemId === itemId);
      if (existing && existing.version >= item.version) return current;
      return { ...current, items: sortItems([...others, normalize(item)]) };
    });
  }, []);

  useEffect(() => connectItinerary({ tripId, token, reload, onChange: applyChange, onStatus: setConnection }),
    [tripId, token, reload, applyChange]);

  // The poll closing, reopening or a tie being decided changes whether edits are allowed.
  useEffect(() => {
    let current = true;
    request(path + '/itinerary', { token })
      .then((latest) => { if (current) setView(latest); })
      .catch(() => {});
    return () => { current = false; };
  }, [path, token, status, winnerId]);

  if (connection === 'revoked') return <p className="notice error" role="alert">Your access to this itinerary has ended.</p>;
  if (!view) return null;
  // Nothing to show until a winner is decided, unless items were kept from before a reopen.
  if (!view.editable && view.items.length === 0) return null;

  const offline = connection === 'offline';
  const canEdit = view.editable && connection === 'live' && !busy;

  async function save(action, message) {
    setBusy(true);
    setFeedback({});
    try {
      await action();
      setEditing(null);
      setFeedback({ message });
    } catch (error) {
      if (error.code === 'version_conflict') {
        setConflict(error.current);
      } else if (error.code === 'item_not_found') {
        setEditing(null);
        setFeedback({ error: 'Someone deleted that item.' });
        await reload().catch(() => {});
      } else {
        setFeedback({ error: error.message });
        if (error.code === 'itinerary_locked') await reload().catch(() => {});
      }
    } finally {
      setBusy(false);
    }
  }

  function addItem(fields) {
    return save(async () => {
      const { item } = await request(path + '/itinerary', { method: 'POST', token, body: fields });
      applyChange({ action: 'insert', item, itemId: item.itemId });
    }, 'Item added.');
  }

  function editItem(original, fields) {
    return save(async () => {
      const { item } = await request(path + '/itinerary/' + original.itemId, {
        method: 'PATCH', token, body: { version: original.version, ...fields },
      });
      applyChange({ action: 'update', item, itemId: item.itemId });
    }, 'Item saved.');
  }

  function deleteItem(item) {
    if (!window.confirm('Delete "' + item.title + '" from the itinerary?')) return;
    save(async () => {
      await request(path + '/itinerary/' + item.itemId, {
        method: 'DELETE', token, body: { version: item.version },
      });
      applyChange({ action: 'delete', itemId: item.itemId });
    }, 'Item deleted.');
  }

  // FR-25: show the stored copy and let the member start again from it.
  function loadLatest() {
    applyChange({ action: 'update', item: conflict, itemId: conflict.itemId });
    setConflict(null);
    setEditing(null);
    setFeedback({ message: 'Loaded the latest version. Make your change again if it still applies.' });
  }

  const days = groupByDay(view.items);

  return (
    <section className="panel itinerary" aria-labelledby="itinerary-heading">
      <div className="itinerary-head">
        <div>
          <h2 id="itinerary-heading">Itinerary</h2>
          {view.destination && <p>Plans for <strong>{view.destination.name}</strong>. Everyone in the trip can add and edit items.</p>}
        </div>
        <ConnectionBadge connection={connection} />
      </div>

      {offline && (
        <p className="notice error" role="alert">Offline — changes are not being saved. Editing resumes when the connection returns.</p>
      )}
      {!view.editable && (
        <p className="notice" role="status">
          {view.reason === 'poll_open'
            ? 'Voting has reopened, so the itinerary is read-only until the poll closes again.'
            : 'The itinerary opens once a winning destination is decided.'}
        </p>
      )}
      {feedback.error && <p className="notice error" role="alert">{feedback.error}</p>}
      {feedback.message && <p className="notice" role="status">{feedback.message}</p>}

      {days.length === 0 && <p className="empty">No plans yet. Add the first item below.</p>}
      {days.map(({ key, label, items }) => (
        <div className="day" key={key}>
          <h3>{label}</h3>
          <ol className="items">
            {items.map((item) => (
              <li key={item.itemId}>
                {editingId === item.itemId ? (
                  <ItemForm initial={editing} busy={busy} disabled={!canEdit} submitLabel="Save changes"
                    onSubmit={(fields) => editItem(editing, fields)} onCancel={() => setEditing(null)} />
                ) : (
                  <div className="item">
                    <time dateTime={item.startsAt}>{formatTime(item.startsAt)}</time>
                    <div className="item-body">
                      <strong>{item.title}</strong>
                      {item.description && <p>{item.description}</p>}
                    </div>
                    {view.editable && (
                      <div className="row-actions">
                        <button type="button" className="secondary" disabled={!canEdit || editingId !== null}
                          aria-label={'Edit ' + item.title} onClick={() => setEditing(item)}>Edit</button>
                        <button type="button" className="text-button" disabled={!canEdit || editingId !== null}
                          aria-label={'Delete ' + item.title} onClick={() => deleteItem(item)}>Delete</button>
                      </div>
                    )}
                  </div>
                )}
              </li>
            ))}
          </ol>
        </div>
      ))}

      {view.editable && (editingId === 'new' ? (
        <ItemForm busy={busy} disabled={!canEdit} submitLabel="Add item"
          onSubmit={addItem} onCancel={() => setEditing(null)} />
      ) : (
        <button type="button" className="primary" disabled={!canEdit || editingId !== null}
          onClick={() => setEditing('new')}>Add an item</button>
      ))}

      {conflict && <ConflictDialog latest={conflict} onLoadLatest={loadLatest} />}
    </section>
  );
}

function ConnectionBadge({ connection }) {
  const label = { live: 'Live', connecting: 'Connecting…', offline: 'Offline' }[connection];
  return <span className={'connection ' + connection} role="status">{label}</span>;
}

// Title, local date and start time, and an optional description (FR-22).
function ItemForm({ initial, busy, disabled, submitLabel, onSubmit, onCancel }) {
  const local = initial ? toLocalParts(initial.startsAt) : { date: '', time: '' };

  function submit(event) {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    const startsAt = new Date(`${fields.get('date')}T${fields.get('time')}`);
    onSubmit({
      title: fields.get('title').trim(),
      startsAt: startsAt.toISOString(),
      description: fields.get('description').trim(),
    });
  }

  return (
    <form className="item-form" onSubmit={submit}>
      <label>Title<input name="title" required maxLength={100} defaultValue={initial?.title} placeholder="Colosseum tour" /></label>
      <div className="when">
        <label>Date<input name="date" type="date" required defaultValue={local.date} /></label>
        <label>Start time<input name="time" type="time" required defaultValue={local.time} /></label>
      </div>
      <label>Details <small>Optional</small>
        <textarea name="description" rows={2} maxLength={500} defaultValue={initial?.description ?? ''} />
      </label>
      <p className="hint">Times are in your time zone.</p>
      <div className="form-actions">
        <button className="primary" disabled={disabled || busy}>{busy ? 'Saving…' : submitLabel}</button>
        <button type="button" className="secondary" onClick={onCancel} disabled={busy}>Cancel</button>
      </div>
    </form>
  );
}

// FR-25: a modal that explains the conflict and offers the latest copy.
function ConflictDialog({ latest, onLoadLatest }) {
  const ref = useRef(null);
  useEffect(() => {
    const dialog = ref.current;
    if (dialog && !dialog.open) dialog.showModal();
  }, []);

  return (
    <dialog ref={ref} className="conflict" aria-labelledby="conflict-heading"
      onCancel={(event) => { event.preventDefault(); onLoadLatest(); }}>
      <h2 id="conflict-heading">Someone else changed this item</h2>
      <p>Your change was not saved, so nothing was overwritten. This is the latest version:</p>
      <div className="item latest">
        <time dateTime={latest.startsAt}>{formatDay(latest.startsAt)}, {formatTime(latest.startsAt)}</time>
        <div className="item-body">
          <strong>{latest.title}</strong>
          {latest.description && <p>{latest.description}</p>}
        </div>
      </div>
      <button type="button" className="primary full" onClick={onLoadLatest} autoFocus>Reload latest version</button>
    </dialog>
  );
}

// Broadcast items carry database timestamps; make them match the API's format.
function normalize(item) {
  return {
    ...item,
    startsAt: new Date(item.startsAt).toISOString(),
    updatedAt: new Date(item.updatedAt).toISOString(),
  };
}

function sortItems(items) {
  return items.sort((a, b) => a.startsAt.localeCompare(b.startsAt) || a.updatedAt.localeCompare(b.updatedAt));
}

function groupByDay(items) {
  const days = new Map();
  for (const item of items) {
    const { date } = toLocalParts(item.startsAt);
    if (!days.has(date)) days.set(date, { key: date, label: formatDay(item.startsAt), items: [] });
    days.get(date).items.push(item);
  }
  return [...days.values()];
}

// The viewer's local date and time, for grouping and for the form inputs.
function toLocalParts(iso) {
  const d = new Date(iso);
  const pad = (n) => String(n).padStart(2, '0');
  return {
    date: `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`,
    time: `${pad(d.getHours())}:${pad(d.getMinutes())}`,
  };
}

const formatDay = (iso) =>
  new Date(iso).toLocaleDateString(undefined, { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' });
const formatTime = (iso) => new Date(iso).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
