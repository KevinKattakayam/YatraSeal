export async function syncPending(load, save, upload) {
  const pending = (await load()).filter(e => !e.synced).slice(0, 20);
  if (!pending.length) return { results: [] };
  const data = await upload(pending);
  for (const result of data.results || []) {
    if (!['SYNCED_OK', 'DUPLICATE_AFTER_SYNC'].includes(result.status)) continue;
    const event = pending.find(e => e.eventId === result.eventId);
    if (event) await save({ ...event, synced: true, syncResult: result.status });
  }
  return data;
}
