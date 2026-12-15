// ── Outbox: field saves go to the phone first (offline mode, 4 Dec 2026) ─────
// Every field save (bag drop, full bin, graffiti, removal) is put here first,
// photos included, and then uploaded: at once when there is signal, otherwise
// when signal returns (online event, app reopened, page shown again, or the
// "waiting to upload" counter tapped). Safari cannot upload in the background,
// so the counter stays visible until the outbox is empty.
//
// IndexedDB, not localStorage: photos are too big for localStorage's ~5 MB.
// Each photo URL is kept on the item as soon as it uploads, so a retry never
// uploads the same photo twice. Before a row is inserted, the table is checked
// for a row with the same client time (logged_at / created_at): if the first
// try reached Supabase but the reply was lost, the row is not saved twice.

import { insert, update, select } from './db.js';
import { uploadPhoto } from './photos.js';
import { showToast } from './utils.js';
import { isDemo } from './demo.js';
import { tagClient } from './shift-client.js';

// Demo saves get their own database, so they never upload under a real login
// on the same device (same reason demo.js prefixes localStorage keys)
const DB_NAME = isDemo ? 'demo:hsc-outbox' : 'hsc-outbox';
const STORE = 'items';
const OLD_PENDING_KEY = 'hsc2_pending_saves'; // the bag-only "Not Saved" list before v2.32.0

let dbPromise = null;
function openDb() {
  if (!dbPromise) {
    dbPromise = new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, 1);
      req.onupgradeneeded = () => req.result.createObjectStore(STORE, { keyPath: 'id' });
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }
  return dbPromise;
}

async function tx(mode, fn) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const t = db.transaction(STORE, mode);
    const out = fn(t.objectStore(STORE));
    t.oncomplete = () => resolve(out?.result ?? out);
    t.onerror = () => reject(t.error);
  });
}

// In-memory copy, so pages can read the outbox without waiting (Items today)
let cache = [];
export const outboxItems = () => cache;

async function refreshCache() {
  cache = (await tx('readonly', s => s.getAll())) || [];
  cache.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  window.dispatchEvent(new CustomEvent('outbox-change', { detail: { count: cache.length } }));
  return cache;
}

const putItem = item => tx('readwrite', s => s.put(item));
const deleteItem = id => tx('readwrite', s => s.delete(id));

// kind: 'bag' | 'bin' | 'graffiti' | 'removal'
// data.row is the main row; photos are base64 JPEGs (no data: prefix)
export async function enqueue(kind, data, photos = []) {
  // data.row is a field_logs or graffiti_removals row: tag it with the open
  // shift's client now, so an upload after the shift ends keeps the right client
  tagClient(data?.row);
  const item = {
    id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    kind, data, photos,
    urls: photos.map(() => null),
    createdAt: new Date().toISOString(),
    tries: 0, lastError: null,
  };
  await putItem(item);
  await refreshCache();
  return item;
}

// ── Upload ───────────────────────────────────────────────────────────────────

const sameRow = async (table, col, value) => {
  const { data, error } = await select(table, { filter: { [col]: value }, limit: 1 });
  if (error) throw new Error('offline');
  return !!data?.length;
};

// Each handler saves one item. Returns a note ('' or a warning) or throws.
const HANDLERS = {
  async bag(item) {
    const row = { ...item.data.row, image_url: item.urls[0] ?? item.data.row.image_url ?? null };
    // An estimate bag carries a second photo, the pile (v2.37.0): bag photo first, pile second
    if (item.urls.length > 1) row.image_urls = item.urls.filter(Boolean);
    if (await sameRow('field_logs', 'logged_at', row.logged_at)) return '';
    const { error } = await insert('field_logs', row);
    if (!error) return '';
    // Waste columns missing: keep the bag (details are in notes) and flag it
    const { error: e2 } = await insert('field_logs', { ...row, bag_weight_kg: undefined, bag_minutes: undefined, item_counts: undefined, image_url: undefined, drop_point_id: undefined, drop_spot: undefined, notes: `${row.notes} · photo ${row.image_url}` });
    if (e2) throw new Error(msg(e2));
    return 'Bag saved, but weight/time columns are missing — run the schema.sql migration';
  },
  async bin(item) {
    const row = item.data.row;
    if (await sameRow('field_logs', 'logged_at', row.logged_at)) return '';
    const { error } = await insert('field_logs', row);
    if (!error) return '';
    const { error: e2 } = await insert('field_logs', { ...row, fill_level: undefined, container_type: undefined });
    if (e2) throw new Error(msg(e2));
    return 'Bin saved, but fill/container columns are missing — run the schema.sql migration';
  },
  async graffiti(item) {
    const urls = item.urls.filter(Boolean);
    const gps = item.data.photoGPS || [];
    const row = {
      ...item.data.row,
      image_url: urls[0] || null,
      image_urls: urls.length ? urls : null,
      photo_location: item.urls.some(Boolean) && gps.some(Boolean) ? item.urls.map((u, i) => u ? gps[i] ?? null : undefined).filter(v => v !== undefined) : null,
    };
    if (!item.data.rowSaved) {
      if (!(await sameRow('field_logs', 'logged_at', row.logged_at))) {
        const { error } = await insert('field_logs', row);
        if (error) throw new Error(msg(error));
      }
      item.data.rowSaved = true;
      await putItem(item); // never insert the field row twice if graffiti_log fails next
    }
    const { error } = await insert('graffiti_log', { ...item.data.log, image_link: row.image_url });
    if (error) throw new Error(msg(error));
    return '';
  },
  async removal(item) {
    // after_photo stays the first one: the daily_post_facts view reads it
    const row = { ...item.data.row, after_photo: item.urls[0], after_photos: item.urls };
    if (!item.data.rowSaved) {
      if (!(await sameRow('graffiti_removals', 'created_at', row.created_at))) {
        const { error } = await insert('graffiti_removals', row);
        if (error) throw new Error(msg(error));
      }
      item.data.rowSaved = true;
      await putItem(item);
    }
    if (row.graffiti_id) {
      const { error } = await update('graffiti_log', { id: row.graffiti_id }, { status: 'HSC Cleaned', date_cleaned: row.date_cleaned });
      if (error) return 'Removal saved, but the spot was not marked cleaned';
    }
    return '';
  },
};

const msg = e => typeof e === 'string' ? e : (e?.message || JSON.stringify(e));

let flushing = null;

// Uploads everything it can. Returns { saved, left, notes }.
export function flushOutbox() {
  if (!flushing) flushing = doFlush().finally(() => { flushing = null; });
  return flushing;
}

async function doFlush() {
  await migrateOldPending();
  const items = await refreshCache();
  let saved = 0;
  const notes = [];
  for (const item of items) {
    try {
      // 1. Photos still on the phone
      for (let i = 0; i < item.photos.length; i++) {
        if (item.urls[i]) continue;
        const url = await uploadPhoto(item.photos[i]);
        if (!url) throw new Error('photo upload failed');
        item.urls[i] = url;
        await putItem(item);
      }
      // 2. The rows
      const note = await HANDLERS[item.kind](item);
      if (note) notes.push(note);
      await deleteItem(item.id);
      saved++;
    } catch (e) {
      item.tries++;
      item.lastError = e.message || String(e);
      await putItem(item);
      // No signal: the rest would fail the same way, so stop here
      if (!navigator.onLine || /offline|fetch|network|photo upload/i.test(item.lastError)) break;
    }
  }
  const left = (await refreshCache()).length;
  if (saved) window.dispatchEvent(new CustomEvent('outbox-saved', { detail: { saved, left, notes } }));
  return { saved, left, notes };
}

// Bags kept by the old "Not Saved" card (photo already uploaded) move here once
async function migrateOldPending() {
  let old = [];
  try { old = JSON.parse(localStorage.getItem(OLD_PENDING_KEY)) || []; } catch {}
  if (!old.length) return;
  for (const p of old) {
    await putItem({
      id: `old-${p.id}`, kind: 'bag', data: { row: p.row }, photos: [], urls: [],
      createdAt: p.row.logged_at || new Date().toISOString(), tries: 0, lastError: null,
    });
  }
  localStorage.removeItem(OLD_PENDING_KEY);
}

export async function removeOutboxItem(id) {
  await deleteItem(id);
  await refreshCache();
}

// ── Start-up: counter in the top bar + automatic retries ────────────────────

export async function startOutbox() {
  try { await navigator.storage?.persist?.(); } catch {} // ask Safari/Chrome not to clear it
  const pill = document.getElementById('outbox-pill');
  const draw = () => {
    if (!pill) return;
    const n = cache.length;
    pill.hidden = !n;
    pill.textContent = `⏳ ${n} waiting to upload`;
  };
  window.addEventListener('outbox-change', draw);
  pill?.addEventListener('click', async () => {
    pill.textContent = '⏳ Uploading…';
    const { saved, left } = await flushOutbox();
    draw();
    showToast(left ? `${left} still waiting — no signal yet` : `✓ ${saved} uploaded`, left ? 'error' : undefined);
  });
  await migrateOldPending();
  await refreshCache();
  draw();
  const tryNow = () => { if (cache.length && navigator.onLine) flushOutbox(); };
  window.addEventListener('online', tryNow);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) tryNow(); });
  setInterval(tryNow, 60000);
  tryNow();
}
