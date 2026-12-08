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

// ── Start position (Haven, 4 Dec 2026) ──────────────────────────────────────
// Crew and every other login pick where they start on Barton at Start Shift.
// Haven (God mode, app_metadata.god) always starts at home and is not asked;
// home stays in the admin-only routes table, never in app/.
// Each start gives the side of Barton and the walking direction. These are
// public corners (alectra.js CORNERS), so they may live in app/.
// Kept on the open punch only, until a shifts column is added (two yeses).
export const START_POINTS = [
  { id: 'sherman',        label: 'Sherman',                        corner: 'Sherman Ave N',    side: 'N', heading: 'W' },
  { id: '541',            label: '541 (start of the spur)',        corner: 'Westinghouse Ave', side: 'N', heading: 'W' },
  { id: 'sanford-west',   label: 'Sanford (towards Ferguson)',     corner: 'Sanford Ave N',    side: 'N', heading: 'W' },
  { id: 'victoria-west',  label: 'Victoria (towards Ferguson)',    corner: 'Victoria Ave N',   side: 'N', heading: 'W' },
  { id: 'ferguson-east',  label: 'Ferguson (towards Sherman)',     corner: 'Ferguson Ave N',   side: 'S', heading: 'E' },
  { id: 'sanford-east',   label: 'Sanford (towards Sherman)',      corner: 'Sanford Ave N',    side: 'S', heading: 'E' },
];
const LAST_START_KEY = 'hsc2_last_start';

export function lastStartId() {
  return localStorage.getItem(LAST_START_KEY);
}
export function rememberStart(id) {
  localStorage.setItem(LAST_START_KEY, id);
}
export function startPoint(id) {
  return START_POINTS.find(p => p.id === id) || null;
}

// ── Breaks (Haven, 4 Dec 2026) ──────────────────────────────────────────────
// A break keeps counting in the shift hours, but the bag timer stops.
// Breaks are kept on the open punch as [{ start, end }] (ISO; end null while
// on break), so an iOS page reload does not lose a break in progress.

function savePunch(p) {
  localStorage.setItem(PUNCH_KEY, JSON.stringify(p));
}

export function onBreak() {
  const b = getPunch()?.breaks;
  return !!(b?.length && !b[b.length - 1].end);
}

// Starts or ends a break. Returns true if now on break, false if not, null if no shift is open.
export function toggleBreak() {
  const p = getPunch();
  if (!p) return null;
  p.breaks = p.breaks || [];
  const last = p.breaks[p.breaks.length - 1];
  const now = new Date().toISOString();
  if (last && !last.end) { last.end = now; savePunch(p); return false; }
  p.breaks.push({ start: now, end: null });
  savePunch(p);
  return true;
}

// Logging an item proves the break is over (Haven, 8 Dec 2026): a screen left
// on in a pocket tapped Break on 7 Dec and the bag timers lost ~1 h 40 min.
// So a tally tap during a break ends it, backdated 90 s, because picking the
// item up came before the tap. A break shorter than 90 s is dropped entirely.
// Returns true if a break was ended.
export const ITEM_ENDS_BREAK_REWIND_MS = 90_000;
export function endBreakForItem() {
  const p = getPunch();
  const last = p?.breaks?.[p.breaks.length - 1];
  if (!last || last.end) return false;
  const end = Date.now() - ITEM_ENDS_BREAK_REWIND_MS;
  if (end <= new Date(last.start).getTime()) p.breaks.pop();
  else last.end = new Date(end).toISOString();
  savePunch(p);
  return true;
}

// Break milliseconds between fromIso and toMs (an open break counts up to toMs)
export function breakMsSince(fromIso, toMs = Date.now()) {
  const from = new Date(fromIso).getTime();
  let ms = 0;
  for (const b of getPunch()?.breaks || []) {
    const s = Math.max(from, new Date(b.start).getTime());
    const e = Math.min(toMs, b.end ? new Date(b.end).getTime() : toMs);
    if (e > s) ms += e - s;
  }
  return ms;
}

// Bag time: from fromIso to now, minus breaks
export function workMsSince(fromIso, toMs = Date.now()) {
  return Math.max(0, toMs - new Date(fromIso).getTime() - breakMsSince(fromIso, toMs));
}
