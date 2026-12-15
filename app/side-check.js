// Barton side check (Haven, 4 Dec 2026).
//
// 90 minutes into a Barton shift, then every 10 minutes, the phone gets a
// push notification: "Still on the north side of Barton?". The timer runs in
// the hsc-push worker, because an iOS web app cannot run one in the
// background. iOS shows web push only for an app added to the Home Screen.
//
// The answer is kept on the open punch (punch.side, 'N' or 'S'). Every shift
// starts on the north side (Haven), except a crew start on the way back
// (shift-client.js START_POINTS). Nothing here writes to Supabase.

import { PUSH_WORKER_URL, VAPID_PUBLIC_KEY } from './config.js';
import { getFreshToken } from './auth.js';
import { PUNCH_KEY, getPunch } from './shift-client.js';
import { isDemo } from './demo.js';
import { openModal, closeModal, showToast } from './utils.js';

export const pushSupported = () =>
  'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;

export const sideChecksOn = () => pushSupported() && Notification.permission === 'granted';

async function call(path, body = {}) {
  if (isDemo) return { ok: true, demo: true };
  const token = await getFreshToken();
  if (!token) return { ok: false };
  try {
    const res = await fetch(`${PUSH_WORKER_URL}${path}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    return res.ok ? await res.json() : { ok: false, status: res.status };
  } catch { return { ok: false }; }
}

const keyBytes = () => {
  const s = VAPID_PUBLIC_KEY.replace(/-/g, '+').replace(/_/g, '/');
  return Uint8Array.from(atob(s + '==='.slice((s.length + 3) % 4)), c => c.charCodeAt(0));
};

async function subscription() {
  const reg = await navigator.serviceWorker.ready;
  return (await reg.pushManager.getSubscription())
      || reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: keyBytes() });
}

// The Turn on tap. iOS asks for permission only from a tap. Returns true when on.
export async function enableSideChecks() {
  if (!pushSupported()) {
    showToast('Add the app to the Home Screen first (Share → Add to Home Screen), then open it from there', 'error', 7000);
    return false;
  }
  const perm = await Notification.requestPermission();
  if (perm !== 'granted') {
    showToast('Notifications are off for this app. Turn them on in iPhone Settings → Notifications.', 'error', 7000);
    return false;
  }
  try { await subscription(); } catch { showToast('Could not set up notifications on this phone', 'error'); return false; }
  // A shift already open: start its checks now
  const p = getPunch();
  if (p?.check) await startSideCheck(p);
  showToast('Side checks on');
  return true;
}

// Start Shift on a Barton shift. Quiet when checks are off or there is no signal.
export async function startSideCheck(punch) {
  if (!sideChecksOn()) return;
  try {
    const sub = await subscription();
    const r = await call('/start', { subscription: sub.toJSON(), start: punch.start, side: punch.side || 'N' });
    if (!r.ok) showToast('Side checks could not start — no signal?', 'error');
  } catch { /* push address could not be made: no checks this shift */ }
}

export function stopSideCheck() {
  return call('/stop');
}

// Weekly stats push (v2.38.0): Friday 17:00 Toronto, admin phones only, the
// worker sends "This week's stats card is ready" unless the card is saved.
// The push address is sent again at most once a day (Home page open).
const WEEKLY_KEY = 'hsc2_weekly_push';
export async function registerWeeklyPush() {
  if (!sideChecksOn()) return;
  const today = new Date().toISOString().slice(0, 10);
  try { if (localStorage.getItem(WEEKLY_KEY) === today) return; } catch {}
  try {
    const sub = await subscription();
    const r = await call('/weekly', { subscription: sub.toJSON() });
    if (r.ok) localStorage.setItem(WEEKLY_KEY, today);
  } catch { /* no push address: Home still shows the line */ }
}

// The week's card is saved: no Friday push for that week. `week` = its Sunday.
export function weekCardDone(week) {
  return call('/week-done', { week });
}

// One notification now, to try it
export function testSideCheck() {
  return call('/test');
}

// The side the app worked out itself (side-track.js): tell the worker, so
// the next notification asks about the right side
export function reportSide(side) {
  return call('/side', { side });
}

// An answer from the person: it wins over the app's own reading. The heading
// follows the side (north = going west, south = going east) and the
// furthest point starts again from the next fix.
function saveSide(side) {
  const p = getPunch();
  if (!p) return;
  p.side = side;
  p.heading = side === 'S' ? 'E' : 'W';
  p.ext = null;
  localStorage.setItem(PUNCH_KEY, JSON.stringify(p));
  call('/side', { side });
  window.dispatchEvent(new Event('hsc:side'));
}

// The notification tap opens this
let asking = false;
export function askSide() {
  const p = getPunch();
  if (!p || asking) return;
  asking = true;
  const now = p.side === 'S' ? 'south' : 'north';
  openModal(`
    <div class="modal-header">
      <h2>Side check</h2>
      <button class="modal-close">✕</button>
    </div>
    <div class="modal-body">
      <p style="margin:0 0 12px">Which side of Barton are you on? Last answer: ${now} side.</p>
      <div class="btn-group">
        <button class="btn btn-primary" data-side="N">North side</button>
        <button class="btn btn-primary" data-side="S">South side</button>
      </div>
    </div>`, box => {
    box.closest('.modal-backdrop').addEventListener('click', e => {
      if (e.target.classList.contains('modal-backdrop') || e.target.closest('.modal-close')) asking = false;
    });
    box.querySelectorAll('[data-side]').forEach(b => b.addEventListener('click', () => {
      saveSide(b.dataset.side);
      closeModal();
      asking = false;
      showToast(`${b.dataset.side === 'S' ? 'South' : 'North'} side`);
    }));
  });
}

// Tap on a notification: the service worker sends a message to an open app,
// or opens the app with ?sidecheck=1
export function listenForSideChecks() {
  navigator.serviceWorker?.addEventListener('message', e => {
    if (e.data?.type === 'side-check') askSide();
    if (e.data?.type === 'weekly-stats') import('./weekly-stats.js').then(m => m.openWeekCard());
  });
  const url = new URL(location.href);
  if (url.searchParams.has('weeklystats')) {
    url.searchParams.delete('weeklystats');
    history.replaceState(null, '', url.pathname + url.search + url.hash);
    setTimeout(() => import('./weekly-stats.js').then(m => m.openWeekCard()), 300);
  }
  if (url.searchParams.has('sidecheck')) {
    url.searchParams.delete('sidecheck');
    history.replaceState(null, '', url.pathname + url.search + url.hash);
    setTimeout(askSide, 300);
  }
}
