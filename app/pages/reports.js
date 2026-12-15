import { select } from '../db.js';
import { localDateStr, fmtDate, isBiaDay, navigate, SEASON_START, notBeforeSeason, reportLocalDate } from '../utils.js';
import { setPendingWeek } from './stats-post.js';
import { getRole, forRole } from '../auth.js';
import { bagFactor, LITTER_ITEMS, countItems, itemCount, brandCount, estimatedIn, aboutN } from './field.js';
import { reportCardHtml, mountReportCard } from './report-pdf.js';

const LB_PER_KG = 2.20462;
const MONTHS = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];

export async function renderReports(root) {
  root.innerHTML = `
    <div class="page-title">Reports</div>
    <div class="page-subtitle">Waste and graffiti data for the BIA and the City of Hamilton</div>
    ${reportCardHtml(getRole() === 'admin')}
    ${wasteCardHtml()}
    <div class="card">
      <div class="card-title">Graffiti Removals</div>
      <div class="toolbar" style="flex-wrap:wrap;gap:8px">
        <label style="font-size:12px;color:var(--text-muted)">From <input type="date" id="rm-from" value="${new Date().getFullYear()}-01-01"></label>
        <label style="font-size:12px;color:var(--text-muted)">To <input type="date" id="rm-to" value="${localDateStr()}"></label>
      </div>
      <div id="removal-report"><div class="loading">Loading…</div></div>
    </div>
    <div class="card">
      <div class="card-title">Citizen Reports</div>
      <div class="toolbar" style="flex-wrap:wrap;gap:8px">
        <label style="font-size:12px;color:var(--text-muted)">From <input type="date" id="cr-from" value="${notBeforeSeason(`${new Date().getFullYear()}-01-01`)}"></label>
        <label style="font-size:12px;color:var(--text-muted)">To <input type="date" id="cr-to" value="${localDateStr()}"></label>
      </div>
      <div id="citizen-report"><div class="loading">Loading…</div></div>
    </div>
    <div class="card">
      <div class="card-title">Export Options</div>
      <div style="display:flex;flex-direction:column;gap:12px;">
        <div style="display:flex;align-items:center;justify-content:space-between;padding:12px;background:var(--bg-secondary);border:1px solid var(--border);border-radius:6px;">
          <div>
            <div style="font-size:14px;font-weight:600;">Graffiti Log — CSV</div>
            <div style="font-size:12px;color:var(--text-muted);">All entries with status, owner, location, and dates</div>
          </div>
          <button class="btn btn-primary" id="export-csv">Export CSV</button>
        </div>
        <div style="display:flex;align-items:center;justify-content:space-between;padding:12px;background:var(--bg-secondary);border:1px solid var(--border);border-radius:6px;">
          <div>
            <div style="font-size:14px;font-weight:600;">City Report — Pending &amp; Reported</div>
            <div style="font-size:12px;color:var(--text-muted);">Entries with Pending or Reported to City status only</div>
          </div>
          <button class="btn btn-primary" id="export-city">Export CSV</button>
        </div>
      </div>
    </div>
    <div class="card">
      <div class="card-title">Report Preview</div>
      <div id="rpt-preview"><div class="loading">Loading…</div></div>
    </div>
  `;

  mountWasteReport(root);
  mountRemovalReport(root);
  mountCitizenReport(root);
  mountReportCard(root, loadWaste);
  // Weekly stats post: opens Branded Post on the "Weekly stats" layout for this date's Sun–Sat week
  root.querySelector('#pr-stats')?.addEventListener('click', () => {
    setPendingWeek(root.querySelector('#pr-date').value || localDateStr());
    navigate('branded');
  });
  root.querySelector('#export-csv').addEventListener('click', () => exportCsv(root, false));
  root.querySelector('#export-city').addEventListener('click', () => exportCsv(root, true));

  const { data } = await select(forRole('graffiti_log'), { order: 'timestamp', ascending: false });
  const rows = data || [];
  const preview = root.querySelector('#rpt-preview');
  if (!preview) return;
  preview.innerHTML = `<p style="font-size:13px;color:var(--text-muted);">${rows.length} total entries · ${rows.filter(r => r.status === 'Pending').length} pending · ${rows.filter(r => r.status === 'Reported to City').length} reported to city</p>`;
}

// ── Graffiti removals ────────────────────────────────────────────────────────
// Answers Nadine's two questions (Nov 2026): how many removals, and for how
// many businesses. Counts only. Removal records start 3 Dec 2026, so earlier
// dates show nothing; the 2026 season estimate stays a separate figure.

async function mountRemovalReport(root) {
  const { data, error } = await select(forRole('graffiti_removals'), { order: 'date_cleaned', ascending: true });
  const box = root.querySelector('#removal-report');
  if (!box) return;
  if (error) { box.innerHTML = '<div class="empty-state">Could not load removals.</div>'; return; }
  const all = data || [];
  const draw = () => {
    const from = root.querySelector('#rm-from').value, to = root.querySelector('#rm-to').value;
    const rows = all.filter(r => (!from || r.date_cleaned >= from) && (!to || r.date_cleaned <= to));
    if (!rows.length) {
      box.innerHTML = `<div class="empty-state">No removals in this date range.${all.length ? '' : ' Removal records start on 3 Dec 2026.'}</div>`;
      return;
    }
    const places = new Set(rows.map(r => r.property.trim().toLowerCase())).size;
    const timed = rows.filter(r => r.minutes != null);
    const minutes = timed.reduce((s, r) => s + r.minutes, 0);
    const byMethod = ['Wipes', 'Gobbler', 'Paint-over'].map(m => `${m} ${rows.filter(r => r.method === m).length}`).join(' · ');
    const months = {};
    for (const r of rows) {
      const m = r.date_cleaned.slice(0, 7);
      (months[m] ||= []).push(r);
    }
    box.innerHTML = `<div class="waste-stats">
        ${stat(n0(rows.length), 'removals', byMethod)}
        ${stat(n0(places), 'businesses or properties', 'counted by the name logged')}
        ${timed.length ? stat(`${n1(minutes / 60)} hrs`, 'time on removals', `${n0(timed.length)} of ${n0(rows.length)} timed`) : stat('—', 'time on removals', 'none timed')}
        ${stat(n0(rows.filter(r => r.graffiti_id).length), 'from logged spots', `${n0(rows.filter(r => !r.graffiti_id).length)} not logged first`)}
      </div>
      <table class="data-table">
        <thead><tr><th>Month</th><th>Removals</th><th>Businesses or properties</th><th>Minutes</th></tr></thead>
        <tbody>${Object.keys(months).sort().map(m => {
          const rs = months[m], [y, mo] = m.split('-');
          return `<tr><td>${MONTHS[+mo - 1]} ${y}</td><td>${rs.length}</td><td>${new Set(rs.map(r => r.property.trim().toLowerCase())).size}</td><td>${rs.reduce((s, r) => s + (r.minutes || 0), 0)}</td></tr>`;
        }).join('')}</tbody>
      </table>`;
  };
  root.querySelector('#rm-from').addEventListener('change', draw);
  root.querySelector('#rm-to').addEventListener('change', draw);
  draw();
}

// ── Citizen reports ──────────────────────────────────────────────────────────
// Website form reports (incoming_reports) and what happened to them, through
// graffiti_log.report_id and the first removal of that spot. Counts only: no
// reporter, place or description (reporters stay anonymous, and BIA logins
// can open this page). Days to clean count from the report date.

async function mountCitizenReport(root) {
  const [rep, spots, rems] = await Promise.all([
    select(forRole('incoming_reports')), select(forRole('graffiti_log')), select(forRole('graffiti_removals')),
  ]);
  const box = root.querySelector('#citizen-report');
  if (!box) return;
  if (rep.error) { box.innerHTML = '<div class="empty-state">Could not load citizen reports.</div>'; return; }
  const firstRemoval = new Map();
  for (const r of rems.data || []) {
    if (r.graffiti_id == null) continue;
    const prev = firstRemoval.get(r.graffiti_id);
    if (!prev || r.date_cleaned < prev) firstRemoval.set(r.graffiti_id, r.date_cleaned);
  }
  const spotOf = new Map((spots.data || []).filter(s => s.report_id != null).map(s => [s.report_id, s]));
  const cleanedOn = r => { const s = spotOf.get(r.id); return s ? (firstRemoval.get(s.id) || s.date_cleaned || null) : null; };
  const draw = () => {
    const from = root.querySelector('#cr-from').value, to = root.querySelector('#cr-to').value;
    const rows = (rep.data || []).map(r => ({ ...r, day: reportLocalDate(r) })).filter(r => r.day && (!from || r.day >= from) && (!to || r.day <= to));
    if (!rows.length) {
      box.innerHTML = `<div class="empty-state">No citizen reports in this date range.${from >= SEASON_START ? ' Counts start on 1 Jan 2027.' : ''}</div>`;
      return;
    }
    const linked = rows.filter(r => spotOf.has(r.id));
    const cleaned = linked.filter(cleanedOn);
    const days = cleaned.map(r => Math.round((new Date(cleanedOn(r)) - new Date(r.day)) / 86400000)).filter(d => d >= 0).sort((a, b) => a - b);
    const median = days.length ? days[Math.floor((days.length - 1) / 2)] : null;
    const closed = rows.filter(r => r.status === 'dismissed' || r.status === 'duplicate').length;
    box.innerHTML = `<div class="waste-stats">
        ${stat(n0(rows.length), 'reports received', `${n0(rows.filter(r => r.status === 'pending').length)} waiting in the Inbox`)}
        ${stat(n0(linked.length), 'added to the Graffiti Log', closed ? `${n0(closed)} dismissed or duplicate` : '')}
        ${stat(n0(cleaned.length), 'cleaned', `${n0(linked.length - cleaned.length)} not cleaned yet`)}
        ${median != null ? stat(`${n0(median)} day${median === 1 ? '' : 's'}`, 'report to clean (median)', `from ${n0(days[0])} to ${n0(days[days.length - 1])} days`) : stat('—', 'report to clean', 'none cleaned yet')}
      </div>`;
  };
  root.querySelector('#cr-from').addEventListener('change', draw);
  root.querySelector('#cr-to').addEventListener('change', draw);
  draw();
}

// ── BIA waste report ─────────────────────────────────────────────────────────

function defaultSeason() {
  const d = new Date();
  // Before April → last season. From 1 Jan 2027 it never goes back to 2026
  // (fresh start); until then the 2026 season stays the default.
  const last = d.getMonth() < 3 ? d.getFullYear() - 1 : d.getFullYear();
  const y = localDateStr(d) >= SEASON_START ? Math.max(last, +SEASON_START.slice(0, 4)) : last;
  return { from: `${y}-04-01`, to: `${y}-10-31` };
}

function wasteCardHtml() {
  const { from, to } = defaultSeason();
  return `
    <div class="card">
      <div class="card-title">BIA Waste Report</div>
      <div class="toolbar" style="flex-wrap:wrap;gap:8px">
        <label style="font-size:12px;color:var(--text-muted)">From <input type="date" id="w-from" value="${from}"></label>
        <label style="font-size:12px;color:var(--text-muted)">To <input type="date" id="w-to" value="${to}"></label>
        <div class="toolbar-spacer"></div>
        <button class="btn btn-primary" id="w-export">Export Waste CSV</button>
      </div>
      <div id="waste-report"><div class="loading">Loading…</div></div>
    </div>`;
}

// Supabase caps responses at 1000 rows — page through so a full season is counted
async function selectAllByType(type) {
  const byId = new Map();
  for (let offset = 0; offset < 50000; offset += 1000) {
    const { data } = await select(forRole('field_logs'), { filter: { type }, order: 'logged_at', ascending: true, limit: 1000, offset });
    const page = data || [];
    page.forEach(r => byId.set(r.id, r));
    if (page.length < 1000) break;
  }
  return [...byId.values()];
}

let wasteCache = null;

async function loadWaste() {
  if (!wasteCache) {
    const [bags, bins] = await Promise.all([selectAllByType('bag_drop'), selectAllByType('bin_full')]);
    wasteCache = { bags: bags.filter(isBiaDay), bins: bins.filter(isBiaDay) };
  }
  return wasteCache;
}

function inRange(rows, from, to) {
  return rows.filter(r => {
    const d = r.date || r.logged_at?.slice(0, 10) || '';
    return (!from || d >= from) && (!to || d <= to);
  });
}

function computeWaste(bags, bins) {
  const sum = (rows, fn) => rows.reduce((s, r) => s + fn(r), 0);
  const eq = r => bagFactor(r.bag_color);

  const bagsEq   = sum(bags, eq);
  const weighed  = bags.filter(r => parseFloat(r.bag_weight_kg) > 0);
  const timed    = bags.filter(r => parseFloat(r.bag_minutes) > 0);
  const counted  = bags.filter(r => r.item_counts && countItems(r.item_counts) > 0);

  const weighedKg = sum(weighed, r => parseFloat(r.bag_weight_kg));
  const weighedEq = sum(weighed, eq);
  const kgPerEq   = weighedEq ? weighedKg / weighedEq : 0;
  // Unweighed bags are estimated from the average weight of the weighed ones (orange-equivalent)
  const estKg     = weighedKg + kgPerEq * Math.max(0, bagsEq - weighedEq);

  const timedMin  = sum(timed, r => parseFloat(r.bag_minutes));
  const timedEq   = sum(timed, eq);
  const minPerEq  = timedEq ? timedMin / timedEq : 0;
  const estHours  = minPerEq * bagsEq / 60;

  const countedEq = sum(counted, eq);
  const items = LITTER_ITEMS.map(i => {
    const total = sum(counted, r => itemCount(r.item_counts, i));
    // Brand split: admin only (Haven, 3 Dec 2026)
    const byBrand = getRole() !== 'admin' ? [] : (i.brands || []).map(b => ({ ...b, total: sum(counted, r => brandCount(r.item_counts, i, b.name)) }));
    return { ...i, total, byBrand, about: estimatedIn(counted, i), perBag: countedEq ? total / countedEq : 0, est: countedEq ? total / countedEq * bagsEq : 0 };
  });

  return {
    bagCount: bags.length, bagsEq, photoCount: bags.filter(r => r.image_url || r.has_photo).length,
    weighedCount: weighed.length, weighedKg, kgPerEq, estKg,
    timedCount: timed.length, avgMin: timed.length ? timedMin / timed.length : 0, minPerEq, estHours,
    countedCount: counted.length, items,
    binCount: bins.length,
    overflowing: bins.filter(r => r.fill_level === 'Overflowing').length,
  };
}

const n0 = v => Math.round(v).toLocaleString('en-CA');
const n1 = v => (+v.toFixed(1)).toLocaleString('en-CA');
const money = v => '$' + v.toLocaleString('en-CA', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

// e.g. "<br>McDonald's 5 · Tim Hortons 12 · Other 3". Counts only, in the
// fixed BRANDS order (no shares, no ranking: Haven, 3 Dec 2026). Admin only:
// byBrand is empty for other logins.
function brandSplit(item) {
  if (!item.byBrand.some(b => b.total)) return '';
  return '<br>' + item.byBrand.filter(b => b.total).map(b => `${b.name} ${n0(b.total)}`).join(' · ');
}

// Admin only: brand counts by month for every item that has brands
function brandTotalsHtml(bags) {
  const branded = LITTER_ITEMS.filter(i => i.brands);
  const months = [...new Set(bags.map(r => (r.date || '').slice(0, 7)))].filter(Boolean).sort();
  const cell = (rows, i, b) => n0(rows.reduce((s, r) => s + brandCount(r.item_counts, i, b.name), 0));
  const row = (label, rows) => `<tr><td>${label}</td>${branded.map(i => i.brands.map(b => `<td>${cell(rows, i, b)}</td>`).join('')).join('')}</tr>`;
  if (!branded.length || !bags.some(r => branded.some(i => i.brands.some(b => brandCount(r.item_counts, i, b.name))))) return '';
  return `<div style="margin-top:16px;padding:12px;background:var(--bg-secondary);border:1px solid var(--border);border-radius:6px">
    <strong style="font-size:13px">Brand totals</strong>
    <div style="overflow-x:auto;margin-top:8px"><table class="data-table">
      <thead><tr><th>Month</th>${branded.map(i => i.brands.map(b => `<th>${i.icon} ${b.name}</th>`).join('')).join('')}</tr></thead>
      <tbody>${months.map(m => { const [y, mo] = m.split('-'); return row(`${MONTHS[+mo - 1] || '—'} ${y}`, bags.filter(r => (r.date || '').startsWith(m))); }).join('')}
        ${months.length > 1 ? row('<strong>Total</strong>', bags) : ''}</tbody>
    </table></div>
    <div style="font-size:11px;color:var(--text-muted);margin-top:4px">Admin only — not shown to BIA logins. Counts of items tapped with a brand. Bags counted before brands were added have no brand split.</div>
  </div>`;
}

function stat(num, lbl, sub = '') {
  return `<div class="waste-stat"><div class="num">${num}</div><div class="lbl">${lbl}</div>${sub ? `<div class="sub">${sub}</div>` : ''}</div>`;
}

function renderWaste(root) {
  const wrap = root.querySelector('#waste-report');
  if (!wrap || !wasteCache) return;
  const from = root.querySelector('#w-from').value;
  const to   = root.querySelector('#w-to').value;
  const bags = inRange(wasteCache.bags, from, to);
  const bins = inRange(wasteCache.bins, from, to);

  if (!bags.length && !bins.length) {
    wrap.innerHTML = '<div class="empty-state">No bags or full bins logged in this date range.</div>';
    return;
  }

  const w = computeWaste(bags, bins);
  const estNote = (have, total, what) => have >= total
    ? `all ${n0(total)} bags ${what}`
    : `${n0(have)} of ${n0(total)} bags ${what} — rest estimated`;

  let html = `<div class="waste-stats">
    ${stat(n1(w.bagsEq), 'bags collected', `orange-equivalent · ${n0(w.bagCount)} actual bags · ${n0(w.photoCount)} with photos`)}
    ${w.weighedCount ? stat(`${n0(w.estKg * LB_PER_KG)} lb / ${n0(w.estKg)} kg`, 'litter removed', estNote(w.weighedCount, w.bagCount, 'weighed')) : stat('—', 'litter weight', 'no bags weighed yet')}
    ${w.weighedCount ? stat(`${n1(w.kgPerEq * LB_PER_KG)} lb / ${n1(w.kgPerEq)} kg`, 'average per bag', 'orange bag') : ''}
    ${w.timedCount ? stat(`${n0(w.avgMin)} min`, 'average per bag', `≈ ${n1(w.estHours)} hrs on litter · ${estNote(w.timedCount, w.bagCount, 'timed')}`) : stat('—', 'time per bag', 'no bags timed yet')}
    ${stat(n0(w.binCount), 'full bins found', w.overflowing ? `${n0(w.overflowing)} overflowing` : '')}
  </div>`;

  if (w.countedCount) {
    html += `<div class="waste-stats">
      ${w.items.map(i => stat(aboutN(i.about, n0(i.total)), `${i.icon} ${i.label.toLowerCase()} counted`, `${n1(i.perBag)} per bag${w.countedCount < w.bagCount ? ` · ≈ ${n0(i.est)} across all bags` : ''}${brandSplit(i)}`)).join('')}
    </div>
    <div style="font-size:11px;color:var(--text-muted);margin:-8px 0 16px">Items tallied in ${n0(w.countedCount)} of ${n0(w.bagCount)} bags.${w.items.some(i => i.about && i.total) ? ' "About" = includes a bag where the count at a big pile was estimated.' : ''}</div>`;
  }

  // Monthly breakdown
  const months = {};
  for (const r of bags) {
    const m = (r.date || '').slice(0, 7);
    (months[m] ||= { bags: [], bins: [] }).bags.push(r);
  }
  for (const r of bins) {
    const m = (r.date || '').slice(0, 7);
    (months[m] ||= { bags: [], bins: [] }).bins.push(r);
  }
  const monthRows = Object.keys(months).sort().map(m => {
    const c = computeWaste(months[m].bags, months[m].bins);
    const [y, mo] = m.split('-');
    return `<tr>
      <td>${MONTHS[+mo - 1] || '—'} ${y || ''}</td>
      <td>${n1(c.bagsEq)}</td>
      <td>${c.weighedCount ? `${n1(c.weighedKg * LB_PER_KG)} lb / ${n1(c.weighedKg)} kg <span style="color:var(--text-muted)">(${c.weighedCount})</span>` : '—'}</td>
      <td>${c.timedCount ? `${n0(c.avgMin)} min` : '—'}</td>
      <td>${c.binCount}${c.overflowing ? ` <span style="color:var(--text-muted)">(${c.overflowing} over)</span>` : ''}</td>
      ${LITTER_ITEMS.map(i => { const x = c.items.find(y => y.key === i.key); return `<td>${c.countedCount ? aboutN(x.about, n0(x.total)) : '—'}</td>`; }).join('')}
    </tr>`;
  }).join('');

  html += `<div style="overflow-x:auto"><table class="data-table">
    <thead><tr><th>Month</th><th>Bags</th><th>Weighed</th><th>Avg time</th><th>Full bins</th>${LITTER_ITEMS.map(i => `<th>${i.icon}</th>`).join('')}</tr></thead>
    <tbody>${monthRows}</tbody>
  </table></div>`;

  if (getRole() === 'admin') {
    html += brandTotalsHtml(bags);
    html += `<div style="margin-top:16px;padding:12px;background:var(--bg-secondary);border:1px solid var(--border);border-radius:6px">
      <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;font-size:13px">
        <strong>Budget check</strong>
        <label style="font-size:12px;color:var(--text-muted)">Waste budget $ <input type="number" id="w-budget" value="${root.querySelector('#w-budget')?.value || 12000}" min="0" step="100" style="width:100px"></label>
      </div>
      <div id="w-budget-out" style="font-size:13px;color:var(--text-secondary);margin-top:8px"></div>
      <div style="font-size:11px;color:var(--text-muted);margin-top:4px">Admin only — not shown to BIA logins. Assumes next season's volume matches this date range.</div>
    </div>`;
  }

  wrap.innerHTML = html;

  const budgetEl = wrap.querySelector('#w-budget');
  if (budgetEl) {
    const out = wrap.querySelector('#w-budget-out');
    const update = () => {
      const b = parseFloat(budgetEl.value) || 0;
      const parts = [];
      if (w.bagsEq) parts.push(`<strong>${money(b / w.bagsEq)}</strong> per bag`);
      if (w.estKg)  parts.push(`<strong>${money(b / (w.estKg * LB_PER_KG))}</strong> per lb`, `<strong>${money(b / w.estKg)}</strong> per kg`);
      if (w.estHours) parts.push(`<strong>${money(b / w.estHours)}</strong> per hour of litter work`);
      out.innerHTML = parts.length ? parts.join(' · ') : 'Not enough data yet.';
    };
    budgetEl.addEventListener('input', update);
    update();
  }
}

async function mountWasteReport(root) {
  root.querySelector('#w-from').addEventListener('change', () => renderWaste(root));
  root.querySelector('#w-to').addEventListener('change', () => renderWaste(root));
  root.querySelector('#w-export').addEventListener('click', () => exportWasteCsv(root));
  wasteCache = null; // refetch each time the page opens
  await loadWaste();
  renderWaste(root);
}

async function exportWasteCsv(root) {
  const { bags, bins } = await loadWaste();
  const from = root.querySelector('#w-from').value;
  const to   = root.querySelector('#w-to').value;
  const rows = inRange([...bags, ...bins], from, to).sort((a, b) => (a.logged_at || '').localeCompare(b.logged_at || ''));

  const brandsOf = i => getRole() === 'admin' ? i.brands || [] : []; // brand columns: admin only
  const bia = getRole() === 'bia'; // the bia_ view has no photo links or notes, so leave the columns out
  const header = ['date','time','type','bag_color','orange_equivalent','weight_kg','weight_lb','minutes',
    ...LITTER_ITEMS.flatMap(i => [i.key, ...brandsOf(i).map(b => `${i.key}_${b.short.toLowerCase()}`)]),'fill_level','container_type','location', ...(bia ? [] : ['photo_url','notes'])];
  const lines = rows.map(r => {
    const isBag = r.type === 'bag_drop';
    const kg = parseFloat(r.bag_weight_kg) || null;
    const t = r.logged_at ? new Date(r.logged_at).toLocaleTimeString('en-CA', { hour: '2-digit', minute: '2-digit', hour12: false }) : '';
    return [
      r.date, t, isBag ? 'Bag' : 'Full bin',
      isBag ? r.bag_color : '', isBag ? bagFactor(r.bag_color) : '',
      kg ?? '', kg ? +(kg * LB_PER_KG).toFixed(1) : '', r.bag_minutes ?? '',
      ...LITTER_ITEMS.flatMap(i => [
        isBag && r.item_counts ? itemCount(r.item_counts, i) : '',
        ...brandsOf(i).map(b => isBag && r.item_counts ? brandCount(r.item_counts, i, b.name) : ''),
      ]),
      r.fill_level || '', r.container_type || '', r.location || '', ...(bia ? [] : [r.image_url || '', r.notes || '']),
    ].map(v => JSON.stringify(v ?? '')).join(',');
  });

  saveCsv(`hsc-waste-${from || 'all'}-to-${to || localDateStr()}.csv`, [header.join(','), ...lines].join('\n'));
}

// iPhone Safari saved blank files: revoking the blob URL right after click()
// frees the data before Safari reads it. On touch devices, hand the file to the
// share sheet (Save to Files, Mail, etc.); elsewhere download and revoke later.
async function saveCsv(filename, csv) {
  const blob = new Blob(['﻿' + csv], { type: 'text/csv' }); // BOM: Excel/Numbers read UTF-8 (— · ×)
  const file = new File([blob], filename, { type: 'text/csv' });
  if (matchMedia('(pointer: coarse)').matches && navigator.canShare?.({ files: [file] })) {
    // Files only: a title is shared as a separate text item, and "Save to Files"
    // on iPhone saves it as an extra .txt file next to the real one.
    try { await navigator.share({ files: [file] }); return; }
    catch (e) { if (e.name === 'AbortError') return; } // cancelled; other errors fall through to download
  }
  const url = URL.createObjectURL(blob);
  const a   = document.createElement('a');
  a.href     = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60000);
}

async function exportCsv(root, cityOnly) {
  const { data } = await select(forRole('graffiti_log'), { order: 'timestamp', ascending: true });
  let rows = data || [];
  if (cityOnly) rows = rows.filter(r => r.status === 'Pending' || r.status === 'Reported to City');

  // BIA copies: no notes (reporter names can sit there); owner comes pre-filtered by the view
  const cols = ['id','timestamp','location','gps','surface_type','graffiti_type','status','owner','difficulty','reported_to_city_date','date_cleaned',
    ...(getRole() === 'bia' ? [] : ['notes'])];
  const header = cols.join(',');
  const csvRows = rows.map(r => cols.map(c => JSON.stringify(r[c] ?? '')).join(','));
  const csv = [header, ...csvRows].join('\n');

  saveCsv(`hsc-graffiti-${cityOnly ? 'city-' : ''}${localDateStr()}.csv`, csv);
}
