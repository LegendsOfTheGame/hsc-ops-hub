import { select, update } from '../db.js';
import { navigate, fmtDate, showToast, esc, localDateStr, fullRouteDue, TURN_FULL, TURN_SHORT, withMap } from '../utils.js';
import { pinchClosed } from '../route-math.js';
import { getRole } from '../auth.js';
import { weekCardItem, openWeekCard } from '../weekly-stats.js';
import { registerWeeklyPush } from '../side-check.js';

// Data checks (v2.38.0, 15 Dec 2026): the Supabase view data_checks lists
// records from 15 Dec 2026 on that need a fix. Admin only (the view returns
// nothing to other logins). One line per check, with the record numbers.
const DATA_CHECKS = {
  no_bin:               { icon: '🗑️', page: 'field',    one: 'bag or full bin has no mapped bin',          many: 'bags or full bins have no mapped bin' },
  typed_spot:           { icon: '✏️', page: 'field',    one: 'bag has a drop spot typed as text',          many: 'bags have a drop spot typed as text' },
  estimate_no_pile:     { icon: '📷', page: 'field',    one: 'estimate bag has no pile photo',             many: 'estimate bags have no pile photo' },
  removal_no_spot:      { icon: '🔗', page: 'graffiti', one: 'removal is not linked to a graffiti spot',   many: 'removals are not linked to a graffiti spot' },
  graffiti_pending_14d: { icon: '⏳', page: 'graffiti', one: 'graffiti spot is still Pending after 14 days', many: 'graffiti spots are still Pending after 14 days' },
};

const DAY_NAMES   = ['Sunday','Monday','Tuesday','Wednesday','Thursday','Friday','Saturday'];
const MONTH_NAMES = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];

const SOCIAL_LINKS = [
  { label: 'X / Twitter',   url: 'https://x.com/notifications' },
  { label: 'Threads',       url: 'https://www.threads.com/activity' },
  { label: 'Meta Business', url: 'https://business.facebook.com' },
  { label: 'Buffer',        url: 'https://buffer.com/app' },
  { label: 'Metricool',     url: 'https://app.metricool.com' },
];

function todayLabel() {
  const d = new Date();
  return `${DAY_NAMES[d.getDay()]}, ${MONTH_NAMES[d.getMonth()]} ${d.getDate()}`;
}

export async function renderHome(root) {
  root.innerHTML = `
    <div class="today-strip">
      <div>
        <div class="today-label">Today</div>
        <div class="today-date">${todayLabel()}</div>
      </div>
      <div id="weather-area" style="display:flex;align-items:center;gap:12px;flex-wrap:wrap;">
        <span class="weather-pill" style="color:var(--text-muted);font-size:13px;">Loading weather…</span>
      </div>
      <div class="plan-area" id="plan-area"><div class="plan-note">Loading the shift plan…</div></div>
    </div>

    <div class="stat-grid" id="stat-grid">
      ${statCard('Graffiti', '—', 'active sites', 'graffiti')}
      ${statCard('Inbox',    '—', 'pending reports', 'inbox')}
      ${statCard('Leads',    '—', 'active', 'sites')}
      ${statCard('Pipeline', '—', 'est. value', 'sites')}
    </div>

    <div class="card" id="attention-card">
      <div class="card-title">Needs Attention</div>
      <div id="attention-body" class="loading">Loading…</div>
    </div>

    <div class="card" id="bylaw-todo-card">
      <div class="card-title" style="display:flex;align-items:center;justify-content:space-between">
        <span>Bylaw To-Do <span class="nav-badge" id="bylaw-todo-badge" hidden style="margin-left:6px;position:relative;top:0;transform:none"></span></span>
        <a href="https://services.my.hamilton.ca/reportaproblem/" target="_blank" rel="noopener"
           style="font-size:12px;color:var(--accent);text-decoration:none">City Portal ↗</a>
      </div>
      <div id="bylaw-todo-body"><div class="loading">Loading…</div></div>
    </div>

    <div class="card">
      <div class="card-title">Social &amp; Tools</div>
      <div class="social-links">
        ${SOCIAL_LINKS.map(l => `<a class="social-link" href="${l.url}" target="_blank" rel="noopener">${l.label}</a>`).join('')}
      </div>
    </div>
  `;

  // Stat cards click
  root.querySelectorAll('.stat-card[data-target]').forEach(card => {
    card.addEventListener('click', () => navigate(card.dataset.target));
  });

  // Load data async
  loadStats(root);
  loadWeather(root);
  loadPlan(root);
  loadBylawTodo(root);
}

function statCard(label, val, sub, target, alert = '') {
  return `
    <div class="stat-card" data-target="${target}">
      <div class="stat-label">${label}</div>
      <div class="stat-num" id="stat-${label.toLowerCase().replace(/\W/g,'')}">${val}</div>
      <div class="stat-sub">${sub}</div>
      ${alert ? `<div class="stat-alert">${alert}</div>` : ''}
    </div>
  `;
}

async function loadStats(root) {
  const [graffiti, reports, sites, checks] = await Promise.all([
    select('graffiti_log'),
    select('incoming_reports', { filter: { status: 'pending' } }),
    select('client_sites'),
    getRole() === 'admin' ? select('data_checks') : Promise.resolve({ data: [] }),
  ]);
  const weekCard = await weekCardItem(); // admin only, Friday 17:00 on (weekly-stats.js)
  if (getRole() === 'admin') registerWeeklyPush(); // Friday 17:00 push to this phone

  // A failed load must never read as "All clear" or zero
  if (graffiti.error || reports.error || sites.error) {
    for (const id of ['graffiti', 'inbox', 'leads', 'pipeline']) {
      const el = root.querySelector('#stat-' + id);
      if (el) el.textContent = '—';
    }
    const att = root.querySelector('#attention-body');
    if (att) {
      att.innerHTML = '<div style="color:var(--warning);font-size:13px;">⚠ Could not load. Check the connection. <button class="btn btn-sm btn-secondary" id="home-retry">Retry</button></div>';
      att.querySelector('#home-retry').addEventListener('click', () => navigate('home'));
    }
    return;
  }

  const activeGraffiti = (graffiti.data || []).filter(r =>
    r.status !== 'HSC Cleaned' && r.status !== 'Complete' && r.status !== 'Resolved by Business'
  );
  const pendingReports = (reports.data || []).length;
  const activeLeads = (sites.data || []).filter(s => s.status !== 'Closed' && s.status !== 'Lost').length;

  // Deadline risk: active graffiti older than 35 days
  const now = new Date();
  const deadlineRisk = activeGraffiti.filter(r => {
    const ts = r.timestamp ? new Date(r.timestamp) : null;
    if (!ts) return false;
    return (now - ts) / 86400000 > 35;
  }).length;

  // Pipeline value
  const pipelineTotal = (sites.data || [])
    .filter(s => s.status !== 'Closed' && s.status !== 'Lost')
    .reduce((sum, s) => sum + (parseFloat(s.quote_amount) || 0), 0);

  // Update stats
  const sg = root.querySelector('#stat-graffiti');
  const si = root.querySelector('#stat-inbox');
  const sl = root.querySelector('#stat-leads');
  const sp = root.querySelector('#stat-pipeline');
  if (sg) sg.textContent = activeGraffiti.length;
  if (si) si.textContent = pendingReports;
  if (sl) sl.textContent = activeLeads;
  if (sp) sp.textContent = pipelineTotal ? `$${Math.round(pipelineTotal).toLocaleString('en-CA')}` : '$0';

  // Needs attention
  const body = root.querySelector('#attention-body');
  if (!body) return;

  const items = [];
  if (deadlineRisk > 0) items.push({ icon: '⚠', color: '#f59e0b', page: 'graffiti',
    msg: `<strong>${deadlineRisk}</strong> graffiti ${deadlineRisk === 1 ? 'entry is' : 'entries are'} past 35 days — city reporting window closing` });
  if (pendingReports > 0) items.push({ icon: '📥', color: 'var(--info)', page: 'inbox',
    msg: `<strong>${pendingReports}</strong> ${pendingReports === 1 ? 'report' : 'reports'} in the inbox not yet reviewed` });
  if (weekCard) items.push(weekCard);
  if (checks.error) items.push({ icon: '⚠', color: '#f59e0b', page: 'home', msg: 'Data checks could not load' });
  for (const [key, c] of Object.entries(DATA_CHECKS)) {
    const rows = (checks.data || []).filter(r => r.check_key === key);
    if (!rows.length) continue;
    const ids = rows.map(r => `#${r.record_id}`).join(', ');
    items.push({ icon: c.icon, color: '#f59e0b', page: c.page,
      msg: `<strong>${rows.length}</strong> ${rows.length === 1 ? c.one : c.many} <span style="color:var(--text-muted)">(${esc(ids)})</span>` });
  }

  if (!items.length) {
    body.innerHTML = `<div style="display:flex;align-items:center;gap:8px;color:#22c55e;font-size:13px;"><span>✓</span><span>All clear — nothing requires immediate action.</span></div>`;
    return;
  }

  body.innerHTML = items.map(item => `
    <div class="attention-row" data-page="${item.page}">
      <span style="color:${item.color}">${item.icon}</span>
      <span style="font-size:13px;">${item.msg}</span>
      <span class="attention-link">Open →</span>
    </div>
  `).join('');

  body.querySelectorAll('.attention-row').forEach(row => {
    row.addEventListener('click', () => row.dataset.page === 'weekly-stats' ? openWeekCard() : navigate(row.dataset.page));
  });
}

async function loadWeather(root) {
  const area = root.querySelector('#weather-area');
  if (!area) return;
  try {
    // Hamilton, ON coordinates
    const res = await fetch('https://api.open-meteo.com/v1/forecast?latitude=43.2557&longitude=-79.8711&current=temperature_2m,apparent_temperature,weather_code,precipitation&daily=temperature_2m_max,temperature_2m_min&timezone=America/Toronto&forecast_days=1');
    const json = await res.json();
    const cur  = json.current;
    const day  = json.daily;

    const wmo = cur.weather_code;
    const icon = wmoIcon(wmo);
    const cond = wmoCond(wmo);
    const temp  = Math.round(cur.temperature_2m);
    const feels = Math.round(cur.apparent_temperature);
    const hi    = Math.round(day.temperature_2m_max[0]);
    const lo    = Math.round(day.temperature_2m_min[0]);
    const rain  = cur.precipitation;

    // The Workable badge is gone: the shift plan below gives the range instead
    area.innerHTML = `
      <span class="weather-pill">${icon} ${cond} · ${temp}°C <span style="font-size:11px;color:var(--text-muted)">(feels ${feels}°) · H:${hi}° L:${lo}°</span></span>
      ${rain > 0.5 ? `<span style="font-size:12px;color:var(--info)">🌧 ${rain.toFixed(1)}mm</span>` : ''}
    `;
  } catch {
    area.innerHTML = `<span style="color:var(--text-muted);font-size:13px;">Weather unavailable</span>`;
  }
}

// ── Shift plan ────────────────────────────────────────────────────────────────
// Reads today's daily_forecast row (weather-worker: EC hourly forecast at 05:50,
// EC alerts and AQHI every hour at :20) and the last shifts' turnaround answers.
// Rules from Haven, 3 Dec 2026. Only WARNINGS change the plan; watches,
// statements and advisories are listed as notes. Gust, wind chill and rain
// limits are not set yet, so the hourly numbers are shown but not judged.
const SHIFT = { from: 10, to: 16 };          // ~90% of shifts start 10:00-11:00
const LEVELS = { go: 'As planned', turn: 'Turn early', stay: 'Stay in' };
const RAIN_RE = /rain|shower|drizzle|thunder/i;
const SNOW_RE = /snow|flurr/i;
const hoursMatching = (hours, re, from, to) => hours.filter(h => h.hour >= from && h.hour <= to && re.test(h.condition || ''));
const WET_RE = /rain|shower|drizzle|wet|sleet|ice pellets|freezing/i;

// Heat and cold limits (Haven, 3 Dec 2026). Ontario sets no fixed limits, so
// these combine Ontario Ministry guidance with other provinces and Washington
// state, as long as nothing goes against Ontario law. All use the feels-like
// value: humidex for heat, wind chill for cold (EC hourly forecast).
// Written for any HSC worker, not only Haven: the agreement is per worker.
export const LIMITS = {
  agreeHumidex:  35,   // HSC policy: signed agreement (also the Ministry hot weather plan trigger)
  agreeWindChill: -10, // HSC policy: signed agreement
  turnHumidex:   40,   // EC humidex advisory level; Turn early + cool-downs
  turnTemp:      32,   // Washington high-heat procedures (90°F): 10 min cool-down / 2 h
  stayTemp:      38,   // Washington 100°F: 15 min / 1 h; HSC stays in
  turnWindChill: -32,  // Ontario chart: special warm-up breaks start
  wetColdTemp:    5,   // Claude's choice: wet + this cold or colder = stay-dry note
};
const humidexOf   = h => (h.feels_kind === 'HUMIDEX'    && h.feels != null ? h.feels : h.temp);
const windChillOf = h => (h.feels_kind === 'WIND CHILL' && h.feels != null ? h.feels : h.temp);

export function shiftPlan({ hours = [], alerts = [], aqhi = null, fullDue = true, weekday }) {
  let level = 'go';
  const reasons = [];
  let lateStart = false, heat = false, aqhiCheck = false;
  const raise = (to, why) => {
    if (to === 'stay' || (to === 'turn' && level === 'go')) level = to;
    reasons.push(why);
  };
  const haveHours = hours.length > 0;

  for (const a of alerts.filter(x => x.kind === 'warning')) {
    const t = (a.type || '').toLowerCase();
    const name = `${a.colour ? a.colour.toLowerCase() + ' ' : ''}${t} warning`;
    if (t.includes('snow squall')) raise('stay', `${cap(name)}: always stay in`);
    else if (t.includes('snowfall')) {
      // Stay in, unless the snow starts 3 h or more after the shift ends
      const early = haveHours ? hoursMatching(hours, SNOW_RE, 0, SHIFT.to + 2) : [1];
      if (early.length) raise('stay', `${cap(name)}: snow before ${SHIFT.to + 3}:00`);
      else reasons.push(`${cap(name)}: snow not forecast until ${SHIFT.to + 3}:00 or later`);
    } else if (t.includes('rainfall')) {
      // Stay in if rain is forecast from 2 h before the start to 2 h after the end (Haven confirmed, 3 Dec 2026)
      const wet = haveHours ? hoursMatching(hours, RAIN_RE, SHIFT.from - 2, SHIFT.to + 2) : [1];
      if (wet.length) raise('stay', `${cap(name)}: rain ${haveHours ? `at ${wet.map(h => h.hour).slice(0, 3).join(', ')}:00` : 'near the shift (no hourly forecast yet)'}`);
      else reasons.push(`${cap(name)}: no rain forecast from ${SHIFT.from - 2}:00 to ${SHIFT.to + 2}:00`);
    } else if (t.includes('heat')) { heat = true; raise('turn', `${cap(name)}: short route, maybe turn at Sanford`); }
    else if (t.includes('fog')) { lateStart = true; reasons.push(`${cap(name)}: start when it lifts or at 12 PM`); }
    else if (t.includes('air quality')) { aqhiCheck = true; }
    else raise('stay', `${cap(name)}: stay in`);
  }

  // Heat and cold during the shift window, from the hourly feels-like values
  const notes = [];
  let agreement = null, checkIn = false;
  const win = hours.filter(h => h.hour >= SHIFT.from && h.hour <= SHIFT.to && h.temp != null);
  if (win.length) {
    const maxT  = Math.max(...win.map(h => h.temp));
    const maxHx = Math.max(...win.map(humidexOf));
    const minWc = Math.min(...win.map(windChillOf));
    if (maxT >= LIMITS.stayTemp) raise('stay', `Heat: ${maxT}°C in the shift window (${LIMITS.stayTemp}°C or more)`);
    else if (maxHx >= LIMITS.turnHumidex || maxT >= LIMITS.turnTemp) {
      heat = true; checkIn = true;
      raise('turn', `Heat: ${maxT}°C${maxHx > maxT ? `, humidex ${maxHx}` : ''}. 10-minute cool-down in the shade every 2 hours`);
    }
    if (minWc <= LIMITS.turnWindChill) {
      checkIn = true;
      // The Ontario work/warm-up chart sets the break count by air temperature and wind
      raise('turn', `Cold: wind chill ${minWc}. Warm-up breaks indoors, as the Ontario work/warm-up chart sets`);
    }
    if (maxHx >= LIMITS.agreeHumidex) {
      agreement = `humidex ${maxHx}`;
      notes.push('Hot weather plan: drink a cup of water every 15 to 20 minutes, rest in the shade when needed');
    }
    if (minWc <= LIMITS.agreeWindChill) agreement = agreement ? `${agreement} and wind chill ${minWc}` : `wind chill ${minWc}`;
    const wetCold = win.filter(h => h.temp <= LIMITS.wetColdTemp && WET_RE.test(h.condition || ''));
    if (wetCold.length) {
      checkIn = true;
      notes.push(`Wet and cold at ${wetCold.map(h => h.hour).slice(0, 3).join(', ')}:00: carry dry socks and gloves, change them when wet`);
    }
    if (agreement) checkIn = true;
  }
  if (level === 'stay') notes.length = 0; // no shift: the shift notes do not apply
  else if (checkIn) notes.push('Working alone: check in by phone during the shift');

  // AQHI 7+ (now or today's forecast) = case by case, with or without a warning
  const aqMax = Math.max(aqhi?.current?.value ?? 0, aqhi?.forecast?.[0]?.value ?? 0);
  if (aqMax >= 7) raise('turn', `AQHI ${aqMax >= 10 ? '10 or more' : aqMax}: decide case by case`);
  else if (aqhiCheck) reasons.push(`Air quality warning: AQHI ${aqMax || 'not read'} (under 7, fine)`);

  for (const a of alerts.filter(x => x.kind !== 'warning')) {
    reasons.push(`${cap(`${a.colour ? a.colour.toLowerCase() + ' ' : ''}${(a.type || '').toLowerCase()} ${a.kind}`)} (no change)`);
  }

  let route;
  if (level === 'stay') route = null;
  else if (heat) route = { name: 'Short route', at: TURN_SHORT, note: 'Heat: maybe turn at Sanford' };
  else if (level === 'turn') route = { name: 'Turn early', at: 'the next safe crossing', note: null };
  else if (fullDue) route = { name: 'Full route due', at: TURN_FULL, note: 'No full route in the last 6 days' };
  else route = { name: 'Short route', at: TURN_SHORT, note: 'Full route done in the last 6 days' };

  const pinch = !pinchClosed(weekday); // no Pinch trip on Monday (Tuesdays are still walked)
  return { level, label: LEVELS[level], reasons, route, pinch, lateStart, agreement: level === 'stay' ? null : agreement, notes };
}

const cap = s => s.charAt(0).toUpperCase() + s.slice(1);

// Official AQHI scale colours (1-3 blue, 4-6 yellow/orange, 7-10 red, 10+ dark red)
const AQHI_BG = ['#00ccff','#00ccff','#0099cc','#006699','#ffff00','#ffcc00','#ff9933','#ff6666','#ff0000','#cc0000','#990000','#660000'];
function aqhiTile(label, r) {
  if (!r || r.value == null) return `<div class="aqhi-tile" style="border:1px solid var(--border);color:var(--text-muted)">${esc(label)}<b>—</b>not out</div>`;
  const v = r.value_text ? 11 : Math.min(r.value, 10); // "10+" = value 10 + value_text
  const dark = v >= 4 && v <= 6;
  const risk = (r.risk || '').replace(/ Risk$/i, '');
  return `<div class="aqhi-tile" style="background:${AQHI_BG[v]};color:${dark ? '#1a1a2e' : '#fff'}">${esc(label)}<b>${esc(r.value_text || String(r.value))}</b>${esc(risk)}</div>`;
}

function slotLine(h) {
  if (!h) return '';
  const t = h.hour === 12 ? '12 PM' : h.hour > 12 ? `${h.hour - 12} PM` : `${h.hour} AM`;
  const parts = [`${h.temp}°C`];
  if (h.feels != null && h.feels !== h.temp) parts.push(`feels ${h.feels}°`);
  if (h.pop) parts.push(`${h.pop}% precip.`);
  if (h.wind != null) parts.push(`wind ${h.wind} km/h${h.gust ? `, gusts ${h.gust}` : ''}`);
  return `${t}: ${esc(h.condition || '')}${h.condition ? ', ' : ''}${parts.join(', ')}`;
}

async function loadPlan(root) {
  const el = root.querySelector('#plan-area');
  if (!el) return;
  const today = localDateStr();
  const [fc, sh] = await Promise.all([
    select('daily_forecast', { filter: { date: today } }),
    select('shifts', { order: 'date', ascending: false, limit: 30 }),
  ]);
  if (fc.error || sh.error) {
    el.innerHTML = '<div class="plan-note" style="color:var(--warning)">⚠ Could not load the shift plan. Check the connection.</div>';
    return;
  }
  const row = (fc.data || [])[0] || {};
  // Before 06:00 only: the 20:00 prediction (EC forecast as at 20:00) stands in
  // until the 05:50 EC hours arrive
  const usePrediction = !row.hours?.length && new Date().getHours() < 6 && row.prediction?.hours?.length > 0;
  const hours = usePrediction ? row.prediction.hours : (row.hours || []);
  const plan = shiftPlan({
    hours, alerts: row.alerts || [], aqhi: row.aqhi,
    fullDue: fullRouteDue(sh.data || [], today), weekday: new Date().getDay(),
  });
  const onCls = { go: 'on-go', turn: 'on-turn', stay: 'on-stay' }[plan.level];
  const step = k => `<span class="${plan.level === k ? onCls : ''}">${LEVELS[k]}</span>`;
  const slots = [12, 16].map(n => hours.find(h => h.hour === n)).filter(Boolean);
  const aq = row.aqhi;
  const at = aq?.current?.at ? new Date(aq.current.at).toLocaleTimeString('en-CA', { hour: '2-digit', minute: '2-digit', hour12: false }) : '';
  const fcLabel = p => (p || '').replace(/^(\w{3})\w*day Night$/, '$1 night');

  el.innerHTML = `
    ${usePrediction ? '<div class="plan-note" style="color:var(--warning)">Prediction only: the EC forecast as it was at 20:00 last night. The 05:50 EC forecast replaces it.</div>' : ''}
    <div class="plan-range">${step('stay')}${step('turn')}${step('go')}</div>
    ${plan.route ? `<div class="plan-route"><b>${esc(plan.route.name)}</b> · turn around at ${esc(plan.route.at)}</div>` : '<div class="plan-route"><b>No shift today</b></div>'}
    ${plan.lateStart ? '<div class="plan-note" style="color:var(--warning)">Late start: fog</div>' : ''}
    ${plan.agreement ? `<div class="plan-agree">✍ Signed agreement needed before the shift (${esc(plan.agreement)})</div>` : ''}
    ${plan.notes.map(n => `<div class="plan-note" style="color:var(--text-primary)">• ${esc(n)}</div>`).join('')}
    <div class="plan-note">${[plan.route?.note, plan.route ? `Pinch trip: ${plan.pinch ? 'yes' : 'no'}` : null].filter(Boolean).map(esc).join('. ')}</div>
    ${plan.reasons.length ? plan.reasons.map(r => `<div class="plan-note">${esc(r)}</div>`).join('') : `<div class="plan-note">${row.date ? 'No EC alerts.' : 'Alerts not read yet today.'}</div>`}
    ${slots.length ? slots.map(h => `<div class="plan-note">${slotLine(h)}</div>`).join('') : `<div class="plan-note" style="color:var(--text-muted)">The EC hourly forecast for today is not in yet (it is written at 05:50).</div>`}
    <div class="plan-label">Air quality · ${esc(aq?.station || 'Hamilton Downtown')}</div>
    <div class="aqhi-tiles">
      ${aqhiTile(at ? `Now (${at})` : 'Now', aq?.current)}
      ${[0, 1, 2].map(i => aqhiTile(fcLabel(aq?.forecast?.[i]?.period) || '—', aq?.forecast?.[i])).join('')}
    </div>
    <div class="plan-note" style="font-size:11px;color:var(--text-muted);margin-top:6px">Forecast maximums. Source: Air Quality Ontario. App only, not for posts.</div>
  `;
}

function wmoIcon(code) {
  if (code === 0) return '☀️';
  if (code <= 2)  return '⛅';
  if (code <= 3)  return '☁️';
  if (code <= 49) return '🌫️';
  if (code <= 59) return '🌦️';
  if (code <= 69) return '🌧️';
  if (code <= 79) return '🌨️';
  if (code <= 82) return '🌧️';
  if (code <= 86) return '❄️';
  return '⛈️';
}

function wmoCond(code) {
  if (code === 0)  return 'Clear';
  if (code <= 2)   return 'Partly cloudy';
  if (code <= 3)   return 'Overcast';
  if (code <= 49)  return 'Foggy';
  if (code <= 59)  return 'Drizzle';
  if (code <= 69)  return 'Rain';
  if (code <= 79)  return 'Snow';
  if (code <= 82)  return 'Rain showers';
  if (code <= 86)  return 'Snow showers';
  return 'Thunderstorm';
}

async function loadBylawTodo(root) {
  const body  = root.querySelector('#bylaw-todo-body');
  const badge = root.querySelector('#bylaw-todo-badge');
  if (!body) return;

  const { data, error } = await select('bylaw_reports', { order: 'created_at', ascending: true });
  if (error) { body.innerHTML = '<div style="color:var(--warning);font-size:13px;">⚠ Could not load.</div>'; return; }
  const pending = (data || []).filter(r => !r.submitted_to_city);

  if (badge) {
    badge.textContent = pending.length;
    badge.hidden = pending.length === 0;
  }

  if (!pending.length) {
    body.innerHTML = `<div style="display:flex;align-items:center;gap:8px;color:#22c55e;font-size:13px;padding:4px 0"><span>✓</span><span>All bylaw reports filed with the City.</span></div>`;
    return;
  }

  body.innerHTML = pending.map(r => {
    const detail = bylawDetailLine(r);
    return `
      <div class="bylaw-todo-row" data-id="${esc(r.id)}">
        <div class="bylaw-todo-check">☐</div>
        <div class="bylaw-todo-info">
          <div class="bylaw-todo-cat">${esc(r.category)}</div>
          <div class="bylaw-todo-addr">${withMap(r.address)}</div>
          ${detail ? `<div class="bylaw-todo-detail">${esc(detail)}</div>` : ''}
          <div class="bylaw-todo-date">${esc(r.date || '')}</div>
        </div>
        <button class="btn btn-sm btn-secondary bylaw-mark-filed" data-id="${esc(r.id)}">Mark Filed</button>
      </div>
    `;
  }).join('');

  body.querySelectorAll('.bylaw-mark-filed').forEach(btn => {
    btn.addEventListener('click', async () => {
      btn.disabled = true;
      btn.textContent = '…';
      const { error } = await update('bylaw_reports', { id: btn.dataset.id }, { submitted_to_city: true });
      if (error) { showToast('Not saved — check connection and try again', 'error'); btn.disabled = false; btn.textContent = 'Mark Filed'; return; }
      showToast('✓ Marked as filed with City');
      loadBylawTodo(root);
    });
  });
}

function bylawDetailLine(r) {
  const f = r.fields || {};
  if (f.vehicle) return `${f.vehicle.colour} ${f.vehicle.make} ${f.vehicle.model} · ${f.vehicle.plate}`;
  if (f.animal_type) return f.animal_type;
  if (f.waste_types?.length) return f.waste_types.join(', ');
  if (f.graffiti_location) return f.graffiti_location;
  if (f.litter_location) return f.litter_location;
  if (f.property_type) return f.property_type;
  return '';
}
