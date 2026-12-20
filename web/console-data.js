export function selectCentralEvents(events, filter = 'ALL', order = 'recent') {
  if (!Array.isArray(events)) return [];
  const selected = events.filter(e => filter === 'ALL' || (filter === 'CONFLICT' ? e.syncResult === 'DUPLICATE_AFTER_SYNC' : e.kind === filter));
  return [...selected].sort((a, b) => { const time = Date.parse(a.occurredAt) - Date.parse(b.occurredAt); return (order === 'oldest' ? 1 : -1) * (time || a.eventId.localeCompare(b.eventId)); });
}
