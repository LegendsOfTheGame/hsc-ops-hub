import { isDemo, tryDemoLogin, exitDemo } from './demo.js'; // must stay first: installs the demo guards
import { select, insert } from './db.js';
import { isAuthenticated, login, logout, startActivityWatcher, getAuthUser, getRole } from './auth.js';
import { showToast, localDateStr } from './utils.js';
import { renderHome }      from './pages/home.js';
import { renderField }     from './pages/field.js';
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

const PUNCH_KEY = 'hsc2_punch';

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

function getPunch() {
  try { return JSON.parse(localStorage.getItem(PUNCH_KEY)); } catch { return null; }
}

let redrawPunch = null; // set once: boot() runs again after each sign-in on the same page

function initPunchClock() {
  if (redrawPunch) { redrawPunch(); return; }
  const btn     = document.getElementById('punch-btn');
  const timerEl = document.getElementById('punch-timer');
  const elapsed = document.getElementById('punch-elapsed');
  if (!btn) return;

  let ticker = null;
  let saving = false;

  // The open shift stays on the phone until Supabase accepts it — a refused save is never lost
  async function endShift(punch, endTime, auto) {
    if (saving) return;
    saving = true;
    const ms    = endTime.getTime() - new Date(punch.start).getTime();
    const hours = Math.round((ms / 3600000) * 100) / 100;
    const { error } = await insert('shifts', {
      date:       punch.date,
      hours,
      start_time: punch.start,
      end_time:   endTime.toISOString(),
      notes:      auto ? 'Clocked via punch clock · ended automatically at cutoff' : 'Clocked via punch clock',
    });
    saving = false;
    if (error) {
      showToast('Shift record failed to save — still open, try End Shift again', 'error');
      return;
    }
    localStorage.removeItem(PUNCH_KEY);
    const at = endTime.toLocaleTimeString('en-CA', { hour: 'numeric', minute: '2-digit' });
    if (auto) showToast(`Shift ended automatically at ${at} — ${hours.toFixed(2)} hrs`, 'info', 6000);
    else      showToast(`Shift saved — ${hours.toFixed(2)} hrs`);
    updateDisplay();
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
    elapsed.textContent = `${h}:${String(m).padStart(2,'0')}`;
  }

  function updateDisplay() {
    const punch = getPunch();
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
      const now = new Date();
      localStorage.setItem(PUNCH_KEY, JSON.stringify({
        start: now.toISOString(),
        date: localDateStr(now),
      }));
    } else {
      const cutoff  = shiftCutoff(punch.start);
      const rounded = roundToQuarter(new Date());
      const auto    = rounded >= cutoff;
      await endShift(punch, auto ? cutoff : rounded, auto);
      return;
    }
    updateDisplay();
  });

  document.addEventListener('visibilitychange', tick);
  redrawPunch = updateDisplay;
  updateDisplay();
}

// ── Router ────────────────────────────────────────────────────────────────────

function navigate(page) {
  if (!PAGES[page]) return;
  if (!isPageAllowed(page)) return;

  document.querySelectorAll('.nav-item').forEach(el =>
    el.classList.toggle('active', el.dataset.page === page));
  document.querySelectorAll('.mobile-nav-item').forEach(el =>
    el.classList.toggle('active', el.dataset.page === page));

  const root = document.getElementById('page-root');
  root.innerHTML = '';
  PAGES[page](root);

  closeSidebar();
  document.querySelector('.main-content').scrollTop = 0;
}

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

function boot() {
  const user = getAuthUser();
  const role = getRole();
  const name = user?.user_metadata?.name || user?.email?.split('@')[0] || 'User';
  const userEl = document.getElementById('sidebar-user');
  if (userEl) userEl.textContent = name;

  applyRole(role);
  initPunchClock();

  const startPage = role === 'bia' ? 'reports' : 'home';
  navigate(startPage);

  if (role === 'admin') updateInboxBadge();
  startActivityWatcher(handleSessionTimeout);
}

init();
