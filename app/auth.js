// Supabase Auth — email + password, 60-minute inactivity timeout (none during an open shift)
import { SUPABASE_URL, SUPABASE_ANON_KEY } from './config.js';

const SESSION_KEY   = 'hsc2_session';
const ACTIVITY_KEY  = 'hsc2_last_active';
const TIMEOUT_MS    = 60 * 60 * 1000; // 60 minutes

// ── Session storage ───────────────────────────────────────────────────────────

// The access token lasts about an hour. The refresh token gets a new one, so a
// field shift longer than an hour doesn't start failing with 401s.
// localStorage, not sessionStorage: iOS closes a home-screen app when the
// screen locks, and the relaunch starts with an empty sessionStorage.
// The 60-minute inactivity timeout still applies across relaunches.
function saveSession(session) {
  localStorage.setItem(SESSION_KEY, JSON.stringify(session));
}

function loadSession() {
  try { return JSON.parse(localStorage.getItem(SESSION_KEY)); } catch { return null; }
}

function clearSession() {
  localStorage.removeItem(SESSION_KEY);
  localStorage.removeItem(ACTIVITY_KEY);
}

function touchActivity() {
  localStorage.setItem(ACTIVITY_KEY, Date.now().toString());
}

// One-time move of a login made before v2.22.1, so nobody has to sign in again.
try {
  if (!localStorage.getItem(SESSION_KEY) && sessionStorage.getItem(SESSION_KEY)) {
    localStorage.setItem(SESSION_KEY, sessionStorage.getItem(SESSION_KEY));
    const last = sessionStorage.getItem(ACTIVITY_KEY);
    if (last) localStorage.setItem(ACTIVITY_KEY, last);
  }
  sessionStorage.removeItem(SESSION_KEY);
  sessionStorage.removeItem(ACTIVITY_KEY);
} catch {}

// An open punch-clock shift keeps the login (4 Dec 2026). A worker on shift
// can go an hour without a tap, and a sign-out then stops the outbox uploads.
// Same key as PUNCH_KEY in shift-client.js; not imported, because
// shift-client.js → db.js → auth.js would be an import cycle.
// While the shift is open the activity time is kept current, so the 60 minutes
// count from the end of the shift, not from the last tap before it.
// A punch older than 18 hours (left open by mistake) does not count.
function shiftOpen() {
  try {
    const p = JSON.parse(localStorage.getItem('hsc2_punch'));
    const age = Date.now() - new Date(p?.start).getTime();
    return age >= 0 && age < 18 * 3600_000;
  } catch { return false; }
}

function isTimedOut() {
  if (shiftOpen()) { touchActivity(); return false; }
  const last = parseInt(localStorage.getItem(ACTIVITY_KEY) || '0', 10);
  return last > 0 && Date.now() - last > TIMEOUT_MS;
}

// ── Auth API calls ────────────────────────────────────────────────────────────

async function supabaseLogin(email, password) {
  if (!SUPABASE_URL) throw new Error('Supabase not configured — add your credentials to config.js');

  const res = await fetch(`${SUPABASE_URL}/auth/v1/token?grant_type=password`, {
    method: 'POST',
    headers: {
      'apikey': SUPABASE_ANON_KEY,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ email, password }),
  });

  const data = await res.json();
  if (!res.ok) throw new Error(data.error_description || data.msg || 'Login failed');
  return toSession(data);
}

function toSession(data) {
  return {
    token:   data.access_token,
    refresh: data.refresh_token,
    expires: data.expires_at ? data.expires_at * 1000 : Date.now() + (data.expires_in || 3600) * 1000,
    user:    data.user,
  };
}

// One refresh at a time: Supabase rotates the refresh token, so two parallel
// refreshes with the same token would make the second one fail.
let refreshing = null;

export function refreshAuthToken() {
  if (refreshing) return refreshing;
  refreshing = (async () => {
    const session = loadSession();
    if (!SUPABASE_URL || !session?.refresh) return null;
    try {
      const res = await fetch(`${SUPABASE_URL}/auth/v1/token?grant_type=refresh_token`, {
        method: 'POST',
        headers: { 'apikey': SUPABASE_ANON_KEY, 'Content-Type': 'application/json' },
        body: JSON.stringify({ refresh_token: session.refresh }),
      });
      if (!res.ok) return null;
      const next = toSession(await res.json());
      // Logout may have cleared the session while the request was out.
      if (!loadSession()) return null;
      saveSession(next);
      return next.token;
    } catch {
      return null;
    } finally {
      refreshing = null;
    }
  })();
  return refreshing;
}

// Renew a minute early so a request doesn't go out with a token that runs out on the way.
function expiresSoon(session, ms = 60_000) {
  return session?.refresh && session.expires && session.expires - Date.now() < ms;
}

async function supabaseLogout(token) {
  if (!SUPABASE_URL || !token) return;
  // scope=local ends only this device's session. The default (global) also
  // signs out the phone when the PC signs out or times out.
  await fetch(`${SUPABASE_URL}/auth/v1/logout?scope=local`, {
    method: 'POST',
    headers: { 'apikey': SUPABASE_ANON_KEY, 'Authorization': `Bearer ${token}` },
  }).catch(() => {});
}

// ── Public API ────────────────────────────────────────────────────────────────

export function getAuthToken() {
  return loadSession()?.token ?? null;
}

// Use this before any request that needs the token. After the phone sleeps,
// timers don't run, so the token can be expired the moment the app wakes up.
export async function getFreshToken() {
  const session = loadSession();
  if (expiresSoon(session)) return (await refreshAuthToken()) ?? session.token;
  return session?.token ?? null;
}

export function getAuthUser() {
  return loadSession()?.user ?? null;
}

// Returns 'admin' | 'field' | 'bia' — defaults to 'admin' if not set
export function getRole() {
  const user = getAuthUser();
  // app_metadata, not user_metadata: a user can change their own user_metadata,
  // but only the server can set app_metadata. The RLS policies read the same
  // field (public.app_role()), so the menus and the data always agree.
  // No role means no access (4 Dec 2026), the same as public.app_role().
  return user?.app_metadata?.role || 'none';
}

// God mode (4 Dec 2026): Haven only. Same flag as public.is_god().
export function isGod() {
  return getAuthUser()?.app_metadata?.god === true;
}

// BIA logins read the bia_ views, never the raw tables (views made 3 Dec 2026:
// BIA days only, no notes, brands, drop spots or owner names). The raw tables
// no longer let the BIA in, so every table a BIA page reads goes through here.
export const BIA_VIEWS = new Set(['field_logs', 'shifts', 'graffiti_log', 'graffiti_removals', 'incoming_reports']);
export function forRole(table) {
  return getRole() === 'bia' && BIA_VIEWS.has(table) ? `bia_${table}` : table;
}

// Returns true if the user is authenticated and session hasn't timed out
export function isAuthenticated() {
  if (!loadSession()) return false;
  if (isTimedOut()) { clearSession(); return false; }
  return true;
}

// Call on every user interaction to reset inactivity timer
// Scroll/touch fire many times a second; the 60-min timeout only needs
// minute-level accuracy, so record activity at most every 15 seconds.
let lastPing = 0;
export function pingActivity() {
  const now = Date.now();
  if (now - lastPing < 15_000) return;
  lastPing = now;
  if (loadSession()) touchActivity();
}

export async function login(email, password) {
  const session = await supabaseLogin(email, password);
  saveSession(session);
  touchActivity();
  return session.user;
}

export async function logout() {
  const session = loadSession();
  if (session?.token) await supabaseLogout(session.token);
  clearSession();
}

// ── Inactivity watcher ────────────────────────────────────────────────────────
// Call once from app.js after successful auth. Polls every 30s; fires onTimeout if idle.

export function startActivityWatcher(onTimeout) {
  // Reset timer on any user interaction
  const events = ['click','keydown','touchstart','scroll'];
  events.forEach(e => document.addEventListener(e, pingActivity, { passive: true }));

  // Check every 30 seconds; renew the token 5 minutes before it runs out
  const interval = setInterval(() => {
    if (isTimedOut()) {
      clearInterval(interval);
      events.forEach(e => document.removeEventListener(e, pingActivity));
      onTimeout();
      return;
    }
    if (expiresSoon(loadSession(), 5 * 60_000)) refreshAuthToken();
  }, 30_000);

  return () => {
    clearInterval(interval);
    events.forEach(e => document.removeEventListener(e, pingActivity));
  };
}
