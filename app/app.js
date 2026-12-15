import { isDemo, tryDemoLogin, exitDemo } from './demo.js'; // must stay first: installs the demo guards
import { select, insert } from './db.js';
import { isAuthenticated, login, logout, startActivityWatcher, getAuthUser, getRole, isGod } from './auth.js';
import { showToast, localDateStr, openModal, closeModal, initChips, chipValue, esc,
         TURN_FULL, TURN_SHORT, fullRouteDue } from './utils.js';
import { renderHome, shiftPlan } from './pages/home.js';
import { askAgreement }    from './agreement.js';
import { startSideCheck, stopSideCheck, listenForSideChecks } from './side-check.js';
import { askWorkingFriday } from './weekly-stats.js';
import { startSideTracking } from './side-track.js';
import { renderField, startBagWithShift } from './pages/field.js';
import { renderGraffiti }  from './pages/graffiti.js';
import { renderSites }     from './pages/sites.js';
import { renderOutreach }  from './pages/outreach.js';
import { renderShifts }    from './pages/shifts.js';
import { renderInventory } from './pages/inventory.js';
import { renderExpenses }  from './pages/expenses.js';
import { renderBia }       from './pages/bia.js';
import { renderInbox }     from './pages/inbox.js';
import { renderReports }   from './pages/reports.js';
import { renderEvents }    from './pages/events.js';
import { renderSettings }  from './pages/settings.js';
import { renderBylaw }     from './pages/bylaw.js';
import { renderSurvey }    from './pages/survey.js';
import { renderBranded }   from './pages/branded.js';
import { renderOwners }    from './pages/owners.js';
import { renderHotspots }  from './pages/hotspots.js';
import { renderClients }   from './pages/clients.js';
import { startOutbox }     from './outbox.js';
import { PUNCH_KEY, getPunch, loadClients, lastClientId, rememberClient, START_POINTS, lastStartId, rememberStart, startPoint, onBreak } from './shift-client.js';

const PAGES = {
  home:      renderHome,
  field:     renderField,
  graffiti:  renderGraffiti,
  sites:     renderSites,
  outreach:  renderOutreach,
  shifts:    renderShifts,
  inventory: renderInventory,
  expenses:  renderExpenses,
  bia:       renderBia,
  inbox:     renderInbox,
  reports:   renderReports,
  events:    renderEvents,
  settings:  renderSettings,
  bylaw:     renderBylaw,
  survey:    renderSurvey,
  branded:   renderBranded,
  owners:    renderOwners,
  hotspots:  renderHotspots,
  clients:   renderClients, // admin only: not in ROLE_PAGES
};

// ── Roles ─────────────────────────────────────────────────────────────────────

const ROLE_PAGES = {
  field: ['home', 'field', 'graffiti', 'inventory', 'bylaw', 'survey'],
  bia:   ['reports', 'bylaw'],
};

function isPageAllowed(page) {
  const role = getRole();
  if (role === 'admin') return true;
  return (ROLE_PAGES[role] || []).includes(page);
}

function applyRole(role) {
  if (role === 'admin') return;

  const allowed = ROLE_PAGES[role] || [];

  // Hide sidebar nav items not in allowed list
  document.querySelectorAll('.nav-item[data-page]').forEach(el => {
    if (!allowed.includes(el.dataset.page)) el.style.display = 'none';
  });

  // Links only the admin can open (e.g. The Barton Line, a private claude.ai page)
  document.querySelectorAll('.nav-admin-only').forEach(el => el.style.display = 'none');

  // Hide all dividers for restricted users (too few items to need them)
  document.querySelectorAll('.nav-divider').forEach(el => el.style.display = 'none');

  // Hide mobile bottom nav items not in allowed list
  document.querySelectorAll('.mobile-nav-item[data-page]').forEach(el => {
    if (!allowed.includes(el.dataset.page)) el.style.display = 'none';
  });

  // Hide punch clock for BIA
  if (role === 'bia') {
    const punch = document.getElementById('punch-wrap');
    if (punch) punch.style.display = 'none';
  }
}

// ── Punch clock ───────────────────────────────────────────────────────────────

// Round end time to nearest 15-min interval: >6 min past the mark → up, else → down
function roundToQuarter(date) {
  const d = new Date(date);
  const rem = d.getMinutes() % 15;
  d.setMinutes(rem > 6 ? d.getMinutes() + (15 - rem) : d.getMinutes() - rem);
  d.setSeconds(0, 0);
  return d;
}

// Latest end a shift can have: 17:30 on the start day. A start after 11:00 pushes it
// 15 min later for every 15-min block (or part of one) past 11:00.
function shiftCutoff(start) {
  const s = new Date(start);
  const eleven = new Date(s);
  eleven.setHours(11, 0, 0, 0);
  const blocks = Math.max(0, Math.ceil((s - eleven) / 900_000));
  const cutoff = new Date(s);
  cutoff.setHours(17, 30, 0, 0);
  cutoff.setMinutes(cutoff.getMinutes() + blocks * 15);
  return cutoff;
}

// clients.id of Barton Village BIA (row 1, created 4 Dec 2026; the demo's
// "Sample BIA" is also id 1). Only its shifts walk the Barton route.
const ROUTE_CLIENT_ID = 1;

// End Shift asks where the route turned back on Barton (shifts.turnaround).
// Preset: Ferguson when the full route is due (none in the last 6 days), else
// Victoria. Resolves to the answer, or null if the dialog is closed (the shift
// then stays open). The Pinch trip is not asked: it follows from the weekday.
async function askTurnaround(date) {
  let preset = TURN_SHORT;
  try {
    const { data } = await select('shifts', { order: 'date', ascending: false, limit: 30 });
    if (fullRouteDue(data || [], date)) preset = TURN_FULL;
  } catch { /* offline: keep the short-route preset */ }

  return new Promise(resolve => {
    let done = false;
    const finish = v => { if (done) return; done = true; resolve(v); };
    const chip = (v, text) => `<button class="chip${v === preset ? ' selected' : ''}" data-value="${v}">${esc(text)}</button>`;
    openModal(`
      <div class="modal-header">
        <h2>End Shift</h2>
        <button class="modal-close">✕</button>
      </div>
      <div class="modal-body">
        <div class="form-group">
          <label>Turned around at</label>
          <div class="chip-group" id="turn-at">
            ${chip(TURN_FULL, 'Ferguson (full)')}
            ${chip(TURN_SHORT, 'Victoria (short)')}
            ${chip('other', 'Other crossing')}
          </div>
          <input type="text" id="turn-other" placeholder="e.g. Wentworth" hidden style="margin-top:6px">
          <div class="gps-hint" id="turn-hint">${preset === TURN_FULL ? 'Full route due: none in the last 6 days' : 'Full route done in the last 6 days'}</div>
        </div>
        <div class="btn-group">
          <button class="btn btn-primary" id="turn-save">End Shift</button>
          <button class="btn btn-secondary" id="turn-cancel">Cancel</button>
        </div>
      </div>`, box => {
      const group = box.querySelector('#turn-at');
      const other = box.querySelector('#turn-other');
      initChips(group);
      group.addEventListener('click', () => {
        other.hidden = chipValue(group) !== 'other';
        if (!other.hidden) other.focus();
      });
      box.closest('.modal-backdrop').addEventListener('click', e => {
        if (e.target.classList.contains('modal-backdrop') || e.target.closest('.modal-close')) finish(null);
      });
      box.querySelector('#turn-cancel').addEventListener('click', () => { closeModal(); finish(null); });
      box.querySelector('#turn-save').addEventListener('click', () => {
        const v = chipValue(group);
        const text = other.value.trim();
        if (v === 'other' && !text) { showToast('Enter the crossing name', 'error'); return; }
        closeModal();
        finish(v === 'other' ? text : v);
      });
    });
  });
}

// Start Shift: when today's forecast needs the weather agreement (HSC policy,
// see agreement.js), ask for it first. Resolves to { ok, agreement }. ok=false
// means the worker did not agree, so the shift does not start. With no
// forecast row or no hours (offline, or before the 05:50 run) there is nothing
// to check, and the shift starts without an agreement.
async function weatherAgreement(date) {
  try {
    const { data, error } = await select('daily_forecast', { filter: { date } });
    const row = !error && data?.[0];
    // Before 06:00 the 05:50 EC hours may not exist yet: use the 20:00
    // prediction (EC forecast as at 20:00 the evening before). Never after 06:00.
    const usePrediction = !row?.hours?.length && new Date().getHours() < 6 && row?.prediction?.hours?.length;
    const hours = row?.hours?.length ? row.hours : usePrediction ? row.prediction.hours : null;
    if (!hours) return { ok: true, agreement: null };
    const plan = shiftPlan({ hours, alerts: row.alerts || [], aqhi: row.aqhi, weekday: new Date().getDay() });
    if (!plan.agreement) return { ok: true, agreement: null };
    const agreement = await askAgreement(plan.agreement + (usePrediction ? ' (prediction made at 20:00 the evening before)' : ''));
    return { ok: !!agreement, agreement };
  } catch {
    return { ok: true, agreement: null };
  }
}

// Start Shift: which client is this shift for? (Ops Hub v3, design 4.1)
// Preselects the last shift's client. Resolves to { id, name } (id null =
// "No client", HSC's own work), or null if the dialog is closed (no shift starts).
async function askClient() {
  const clients = await loadClients();
  const last = lastClientId();
  const preset = clients.some(c => c.id === last) ? String(last)
               : last === 'none' || !clients.length ? 'none'
               : String(clients[0].id);
  return new Promise(resolve => {
    let done = false;
    const finish = v => { if (done) return; done = true; resolve(v); };
    const chip = (v, text) => `<button class="chip${v === preset ? ' selected' : ''}" data-value="${v}">${esc(text)}</button>`;
    openModal(`
      <div class="modal-header">
        <h2>Start Shift</h2>
        <button class="modal-close">✕</button>
      </div>
      <div class="modal-body">
        <div class="form-group">
          <label>Client for this shift</label>
          <div class="chip-group" id="client-pick">
            ${clients.map(c => chip(String(c.id), c.name)).join('')}
            ${chip('none', 'No client (HSC’s own work)')}
          </div>
          ${clients.length ? '' : '<div class="gps-hint">No client list on this phone yet. It loads the next time there is signal.</div>'}
        </div>
        <div class="btn-group">
          <button class="btn btn-primary" id="client-save">Start Shift</button>
          <button class="btn btn-secondary" id="client-cancel">Cancel</button>
        </div>
      </div>`, box => {
      const group = box.querySelector('#client-pick');
      initChips(group);
      box.closest('.modal-backdrop').addEventListener('click', e => {
        if (e.target.classList.contains('modal-backdrop') || e.target.closest('.modal-close')) finish(null);
      });
      box.querySelector('#client-cancel').addEventListener('click', () => { closeModal(); finish(null); });
      box.querySelector('#client-save').addEventListener('click', () => {
        const v = chipValue(group);
        if (!v) { showToast('Pick a client, or No client', 'error'); return; }
        closeModal();
        const c = clients.find(x => String(x.id) === v);
        finish(c ? { id: c.id, name: c.name } : { id: null, name: 'No client' });
      });
    });
  });
}

// Start Shift, Barton shifts only: where on Barton does this shift start?
// (Haven, 4 Dec 2026.) Everyone but Haven is asked; Haven always starts at
// home. The start gives the side of Barton and the walking direction.
// Resolves to a START_POINTS entry, or null if the dialog is closed (no shift starts).
async function askStart() {
  const last = lastStartId();
  const preset = START_POINTS.some(p => p.id === last) ? last : START_POINTS[0].id;
  return new Promise(resolve => {
    let done = false;
    const finish = v => { if (done) return; done = true; resolve(v); };
    const chip = p => `<button class="chip${p.id === preset ? ' selected' : ''}" data-value="${p.id}">${esc(p.label)}</button>`;
    const sideText = p => `${p.side === 'N' ? 'North' : 'South'} side, walking ${p.heading === 'W' ? 'west' : 'east'}`;
    openModal(`
      <div class="modal-header">
        <h2>Start Shift</h2>
        <button class="modal-close">✕</button>
      </div>
      <div class="modal-body">
        <div class="form-group">
          <label>Starting at</label>
          <div class="chip-group" id="start-pick">
            ${START_POINTS.map(chip).join('')}
          </div>
          <div class="gps-hint" id="start-hint">${esc(sideText(startPoint(preset)))}</div>
        </div>
        <div class="btn-group">
          <button class="btn btn-primary" id="start-save">Start Shift</button>
          <button class="btn btn-secondary" id="start-cancel">Cancel</button>
        </div>
      </div>`, box => {
      const group = box.querySelector('#start-pick');
      const hint  = box.querySelector('#start-hint');
      initChips(group);
      group.addEventListener('click', () => {
        const p = startPoint(chipValue(group));
        hint.textContent = p ? sideText(p) : '';
      });
      box.closest('.modal-backdrop').addEventListener('click', e => {
        if (e.target.classList.contains('modal-backdrop') || e.target.closest('.modal-close')) finish(null);
      });
      box.querySelector('#start-cancel').addEventListener('click', () => { closeModal(); finish(null); });
      box.querySelector('#start-save').addEventListener('click', () => {
        const p = startPoint(chipValue(group));
        if (!p) { showToast('Pick where you start', 'error'); return; }
        closeModal();
        finish(p);
      });
    });
  });
}

let redrawPunch = null; // set once: boot() runs again after each sign-in on the same page
window.addEventListener('hsc:break', () => redrawPunch?.()); // Field page Break button

function initPunchClock() {
  if (redrawPunch) { redrawPunch(); return; }
  const btn     = document.getElementById('punch-btn');
  const timerEl = document.getElementById('punch-timer');
  const elapsed = document.getElementById('punch-elapsed');
  if (!btn) return;

  let ticker = null;
  let saving = false;

  // The open shift stays on the phone until Supabase accepts it — a refused save is never lost
  async function endShift(punch, endTime, auto, turnaround = null) {
    if (saving) return;
    saving = true;
    const ms    = endTime.getTime() - new Date(punch.start).getTime();
    const hours = Math.round((ms / 3600000) * 100) / 100;
    const { error } = await insert('shifts', {
      date:       punch.date,
      hours,
      start_time: punch.start,
      end_time:   endTime.toISOString(),
      turnaround,
      ...(punch.client_id != null ? { client_id: punch.client_id } : {}), // shifts started before the client pick (4 Dec 2026) have none
      ...(punch.agreement ? { agreement: punch.agreement } : {}), // only sent when there is one
      notes:    auto ? 'Clocked via punch clock · ended automatically at cutoff' : 'Clocked via punch clock',
    });
    saving = false;
    if (error) {
      showToast('Shift record failed to save — still open, try End Shift again', 'error');
      return;
    }
    localStorage.removeItem(PUNCH_KEY);
    if (punch.check) stopSideCheck(); // no more side check notifications
    const at = endTime.toLocaleTimeString('en-CA', { hour: 'numeric', minute: '2-digit' });
    if (auto) showToast(`Shift ended automatically at ${at} — ${hours.toFixed(2)} hrs`, 'info', 6000);
    else      showToast(`Shift saved — ${hours.toFixed(2)} hrs`);
    updateDisplay();
    // Thursday: "Are we working Friday?" (admin). No opens the weekly stats card.
    if (!auto && await askWorkingFriday()) return;
    navigate('shifts');
  }

  function tick() {
    const punch = getPunch();
    if (!punch) return;
    if (!getAuthUser()) return; // signed out: the open shift waits on the phone
    if (document.hidden) return; // nothing to redraw while the phone is locked / app in background
    const cutoff = shiftCutoff(punch.start);
    if (Date.now() >= cutoff.getTime()) { endShift(punch, cutoff, true); return; }
    const ms = Date.now() - new Date(punch.start).getTime();
    const h  = Math.floor(ms / 3600000);
    const m  = Math.floor((ms % 3600000) / 60000);
    elapsed.textContent = `${h}:${String(m).padStart(2,'0')}${onBreak() ? ' · on break' : ''}`; // break time still counts in shift hours
  }

  function updateDisplay() {
    const punch = getPunch();
    window.dispatchEvent(new Event('hsc:punch')); // Field page: Break button
    if (punch) {
      btn.textContent = 'End Shift';
      btn.classList.add('active');
      timerEl.style.display = 'block';
      tick();
      // Minutes only, refreshed every 20s (battery: a 1-second tick kept the phone from idling)
      if (!ticker) ticker = setInterval(tick, 20_000);
    } else {
      btn.textContent = 'Start Shift';
      btn.classList.remove('active');
      timerEl.style.display = 'none';
      clearInterval(ticker);
      ticker = null;
    }
  }

  btn.addEventListener('click', async () => {
    const punch = getPunch();
    if (!punch) {
      const check = await weatherAgreement(localDateStr());
      if (!check.ok) { showToast('Shift not started: the weather agreement was not accepted'); return; }
      const client = await askClient();
      if (!client) return; // dialog closed: no shift starts
      rememberClient(client.id);
      // Barton shifts: everyone but Haven picks a start position
      let start = null;
      if (client.id === ROUTE_CLIENT_ID && !isGod()) {
        start = await askStart();
        if (!start) return; // dialog closed: no shift starts
        rememberStart(start.id);
      }
      const now = new Date();
      const onBarton = client.id === ROUTE_CLIENT_ID;
      const newPunch = {
        start: now.toISOString(),
        date: localDateStr(now),
        agreement: check.agreement,
        client_id: client.id,
        client_name: client.name,
        ...(start ? { start_point: start.id, side: start.side } : {}),
        ...(onBarton ? { check: true } : {}), // Barton shifts get the side check notifications
      };
      localStorage.setItem(PUNCH_KEY, JSON.stringify(newPunch));
      startBagWithShift(newPunch.start); // the first bag starts with the shift
      if (onBarton) startSideCheck(newPunch);
      showToast(`Shift started: ${client.name}${start ? ` at ${start.label}` : ''}`);
    } else {
      // The turnaround is a Barton route question: ask it only on a Barton
      // Village shift, or an open shift with no client saved (started before 4 Dec 2026)
      const onRoute = punch.client_id === undefined || punch.client_id === ROUTE_CLIENT_ID;
      const turnaround = onRoute ? await askTurnaround(punch.date) : null;
      if (onRoute && turnaround === null) return; // dialog closed: the shift stays open
      const cutoff  = shiftCutoff(punch.start);
      // A short shift can round down to before its own start (10:19 → 10:15 gave
      // -0.07 h on 4 Dec 2026). Never end before the start: use the real time then.
      const now     = new Date();
      const quarter = roundToQuarter(now);
      const rounded = quarter > new Date(punch.start) ? quarter : now;
      const auto    = rounded >= cutoff;
      await endShift(punch, auto ? cutoff : rounded, auto, turnaround);
      return;
    }
    updateDisplay();
  });

  document.addEventListener('visibilitychange', tick);
  redrawPunch = updateDisplay;
  updateDisplay();
}

// ── Router ────────────────────────────────────────────────────────────────────

// Deep links (4 Dec 2026, audit 3 option A): every page has an address in the
// URL hash, #/graffiti, and a record can add its id, #/graffiti/52. Only ids go
// in the address, never names. A hash never reaches the server, and sw.js
// serves the app shell for it offline. isPageAllowed() stays the one check.
const hashFor = (page, id) => `#/${page}${id != null ? `/${id}` : ''}`;

function parseHash(hash = location.hash) {
  const m = /^#\/([a-z]+)(?:\/(\d+))?\/?$/.exec(hash);
  return m ? { page: m[1], id: m[2] ? Number(m[2]) : null } : null;
}

// Each tap on a page adds one history entry (pushState, which does not fire
// hashchange), so the phone's back button returns to the page before.
function navigate(page, id = null) {
  if (!PAGES[page]) return;
  if (!isPageAllowed(page)) return;
  if (location.hash !== hashFor(page, id)) history.pushState(null, '', hashFor(page, id));
  showPage(page, id);
}

function showPage(page, id = null) {
  document.querySelectorAll('.nav-item').forEach(el =>
    el.classList.toggle('active', el.dataset.page === page));
  document.querySelectorAll('.mobile-nav-item').forEach(el =>
    el.classList.toggle('active', el.dataset.page === page));

  const root = document.getElementById('page-root');
  root.innerHTML = '';
  PAGES[page](root, id); // pages with record links read id; the others ignore it

  closeSidebar();
  document.querySelector('.main-content').scrollTop = 0;
}

// The page an address asks for, or the role's start page when the address is
// empty, unknown or not open to this login (then the address is corrected in
// place, so back does not loop to the refused page).
function routeFromHash(startPage) {
  const want = parseHash();
  if (want && PAGES[want.page] && isPageAllowed(want.page)) { showPage(want.page, want.id); return; }
  if (want && PAGES[want.page]) showToast('That page is not open to this login');
  history.replaceState(null, '', hashFor(startPage));
  showPage(startPage);
}

let routeStart = null; // the signed-in role's start page; null = no pages (signed out or no role)

// Back / forward, or an address typed or opened while the app is running
window.addEventListener('hashchange', () => {
  if (!routeStart || !getAuthUser()) return;
  closeModal(); // back from an open dialog leaves it, not just the page under it
  routeFromHash(routeStart);
});

window.__hscNavigate = navigate;

// ── Sidebar ───────────────────────────────────────────────────────────────────

function openSidebar() {
  document.getElementById('sidebar').classList.add('open');
  document.getElementById('sidebar-overlay').classList.add('visible');
}

function closeSidebar() {
  document.getElementById('sidebar').classList.remove('open');
  document.getElementById('sidebar-overlay').classList.remove('visible');
}

// ── Login screen ──────────────────────────────────────────────────────────────

function showLogin(errorMsg = '') {
  document.getElementById('app-shell').style.display = 'none';
  document.getElementById('mobile-topbar').style.display = 'none';
  document.getElementById('login-screen').style.display = 'flex';
  document.getElementById('login-error').textContent = errorMsg;
  // Signing in left the button off and the password filled
  const btn = document.getElementById('login-btn');
  btn.textContent = 'Sign In';
  btn.disabled = false;
  document.getElementById('login-password').value = '';
  document.getElementById('login-email').focus();
}

function hideLogin() {
  document.getElementById('login-screen').style.display = 'none';
  document.getElementById('app-shell').style.display = '';
  document.getElementById('mobile-topbar').style.display = '';
}

function handleSessionTimeout() {
  if (isDemo) { exitDemo(); return; }
  logout();
  showLogin('Your session expired after 60 minutes of inactivity.');
}

// ── Logout ────────────────────────────────────────────────────────────────────

async function doLogout() {
  if (isDemo) { exitDemo(); return; }
  await logout();
  showLogin();
}

// ── Inbox badge ───────────────────────────────────────────────────────────────

async function updateInboxBadge() {
  try {
    const { data } = await select('incoming_reports', { filter: { status: 'pending' } });
    const count = data?.length ?? 0;
    const badge = document.getElementById('badge-inbox');
    if (badge) {
      badge.textContent = count > 99 ? '99+' : count;
      badge.hidden = count === 0;
    }
  } catch {}
}

// ── Init ──────────────────────────────────────────────────────────────────────

async function init() {
  // Nav clicks
  document.querySelectorAll('[data-page]').forEach(el => {
    el.addEventListener('click', e => { e.preventDefault(); navigate(el.dataset.page); });
  });

  // Sidebar toggle
  document.getElementById('hamburger').addEventListener('click', openSidebar);
  document.getElementById('sidebar-overlay').addEventListener('click', closeSidebar);
  document.getElementById('mobile-more-btn').addEventListener('click', e => {
    e.preventDefault(); e.stopPropagation(); openSidebar();
  });

  // Logout button
  document.getElementById('logout-btn').addEventListener('click', doLogout);

  // Login form
  document.getElementById('login-form').addEventListener('submit', async e => {
    e.preventDefault();
    const btn = document.getElementById('login-btn');
    const email    = document.getElementById('login-email').value.trim();
    const password = document.getElementById('login-password').value;
    if (tryDemoLogin(email, password)) return;
    btn.textContent = 'Signing in…';
    btn.disabled = true;
    try {
      await login(email, password);
      hideLogin();
      boot();
    } catch (err) {
      document.getElementById('login-error').textContent = err.message;
      btn.textContent = 'Sign In';
      btn.disabled = false;
    }
  });

  // Check existing session
  if (isAuthenticated()) {
    hideLogin();
    boot();
  } else if (isDemo) {
    exitDemo(); // demo session ended: never show the real login in demo mode
  } else {
    showLogin();
  }
}

// ── Drag to pan wide tables (mouse) ──────────────────────────────────────────
// A finger swipe scrolls a wide table sideways; a mouse drag only selected text
// (Haven's recording, 3 Dec 2026). Pressing on a table that is wider than its
// box and dragging sideways now pans it. Links, buttons and inputs still click.
document.addEventListener('mousedown', e => {
  if (e.button !== 0 || e.target.closest('a, button, input, select, textarea, label')) return;
  const box = [e.target.closest('.data-table'), e.target.closest(':has(> .data-table)')]
    .find(el => el && el.scrollWidth > el.clientWidth + 1);
  if (!box) return;
  const startX = e.clientX, startLeft = box.scrollLeft;
  let panning = false;
  const move = ev => {
    const dx = ev.clientX - startX;
    if (!panning && Math.abs(dx) < 6) return;
    if (!panning) { panning = true; box.style.cursor = 'grabbing'; window.getSelection()?.removeAllRanges(); }
    ev.preventDefault();
    box.scrollLeft = startLeft - dx;
  };
  const up = () => {
    document.removeEventListener('mousemove', move);
    document.removeEventListener('mouseup', up);
    box.style.cursor = '';
    // A pan is not a click: stop the release from opening a row
    if (panning) {
      const eat = ev => ev.stopPropagation();
      document.addEventListener('click', eat, { capture: true, once: true });
      setTimeout(() => document.removeEventListener('click', eat, { capture: true }), 0); // no click came: drop it
    }
  };
  document.addEventListener('mousemove', move);
  document.addEventListener('mouseup', up);
});

let sideListen = false;
function boot() {
  const user = getAuthUser();
  const role = getRole();
  const name = user?.user_metadata?.name || user?.email?.split('@')[0] || 'User';
  const userEl = document.getElementById('sidebar-user');
  if (userEl) userEl.textContent = name;

  applyRole(role);
  initPunchClock();
  if (!sideListen) { sideListen = true; listenForSideChecks(); startSideTracking(); } // side check taps; side from GPS fixes
  startOutbox(); // field saves waiting on this phone: counter + automatic upload

  // A login without a role (or with an unknown one) gets no pages: the database
  // gives it no rows either. Haven sets the role in Supabase app_metadata.
  if (role !== 'admin' && !ROLE_PAGES[role]) {
    routeStart = null;
    document.getElementById('page-root').innerHTML = `<div class="empty-state"><div class="icon">🔒</div>This login has no access yet. Ask Haven to set it up.</div>`;
    startActivityWatcher(handleSessionTimeout);
    return;
  }

  // Opens the page in the address (a deep link survives the sign-in screen),
  // else the start page: Reports for a BIA login, Home for the others
  routeStart = role === 'bia' ? 'reports' : 'home';
  routeFromHash(routeStart);

  if (role === 'admin') updateInboxBadge();
  startActivityWatcher(handleSessionTimeout);
}

init();
