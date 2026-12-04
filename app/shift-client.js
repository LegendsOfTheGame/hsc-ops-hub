// ── Client of the open shift (Ops Hub v3, design 4.1, 4 Dec 2026) ───────────
// Start Shift asks which client the shift is for. The answer is kept on the
// open punch (localStorage), and every field save made during that shift is
// tagged with its client_id when it is saved to the phone, not when it
// uploads, so an offline save keeps the client it was made for.
// "No client" (HSC's own work) leaves client_id empty.
// logged_by is not set here: the database sets it from the signed-in user.

import { select } from './db.js';

export const PUNCH_KEY = 'hsc2_punch';
const CLIENTS_KEY = 'hsc2_clients_cache'; // last list seen, for Start Shift with no signal
const LAST_KEY    = 'hsc2_last_client';   // preselects the client of the last shift

export function getPunch() {
  try { return JSON.parse(localStorage.getItem(PUNCH_KEY)); } catch { return null; }
}

// client_id of the open shift, or null (no shift open, or "No client")
export function shiftClientId() {
  return getPunch()?.client_id ?? null;
}

// Adds the open shift's client_id to a row that does not set one itself
export function tagClient(row) {
  if (row && row.client_id === undefined) {
    const id = shiftClientId();
    if (id != null) row.client_id = id;
  }
  return row;
}

// Active clients as [{ id, name }]. Falls back to the last list seen when offline.
export async function loadClients() {
  try {
    const { data, error } = await select('clients', { filter: { active: true }, order: 'name' });
    if (!error && Array.isArray(data)) {
      const list = data.map(c => ({ id: c.id, name: c.name }));
      localStorage.setItem(CLIENTS_KEY, JSON.stringify(list));
      return list;
    }
  } catch { /* offline: use the cached list */ }
  try { return JSON.parse(localStorage.getItem(CLIENTS_KEY)) || []; } catch { return []; }
}

export function lastClientId() {
  const v = localStorage.getItem(LAST_KEY);
  return v === null ? null : v === 'none' ? 'none' : Number(v);
}

export function rememberClient(id) {
  localStorage.setItem(LAST_KEY, id == null ? 'none' : String(id));
}
