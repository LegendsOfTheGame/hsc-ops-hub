import { select, insert, update } from '../db.js';
import { showToast, fmtDate, fmtDateTime, navigate, esc, safeUrl, reportLocalDate, localDateStr, withMap, contactLinks } from '../utils.js';

let allReports = [];
let spotByReport = new Map(); // incoming_reports id → { spot, cleaned } from graffiti_log.report_id
let contactByReport = new Map(); // report id → contact; filled only for Haven's own login (RLS)

// The website form puts the reporter's name and contact answers in the
// description. They stay in incoming_reports (admin only) and never go into
// graffiti_log, which a BIA login can read (project rule: reporters are
// credited only as "a member of our community").
const PRIVATE_LINE = /^\s*(reporter|name|email|e-mail|phone|contact|follow-up)\s*:/i;
export const publicDescription = text => String(text || '').split('\n').filter(l => !PRIVATE_LINE.test(l)).join('\n').trim();

function reporterHtml(r) {
  if (!r.reporter_code) return '';
  const c = contactByReport.get(r.id);
  const who = c ? [c.name, c.email, c.phone].filter(Boolean).join(' · ') + (c.follow_up ? ' · wants follow-up' : '') : '';
  // Code, contact and button each on their own line: the column is narrow
  const thank = c?.email ? `<div style="margin-top:6px"><a class="btn btn-secondary btn-sm" style="white-space:nowrap" href="${esc(thankYouMailto(c.email, r.reporter_code, r.source_id))}">✉️ Thank reporter</a></div>` : '';
  return `<div style="margin-top:6px;color:var(--text-muted)">
      <div>Reporter ${esc(r.reporter_code)}</div>
      ${who ? `<div style="overflow-wrap:anywhere">${esc(who)}</div>` : ''}
      ${c ? contactLinks(c.phone, c.email) : ''}
      ${thank}
    </div>`;
}

// Thank-you email (Haven, 4 Dec 2026): opens in Haven's Mail app, addressed to
// the reporter by code, never by name. It gives the reporter their code and the
// report's reference so a later report or addendum can quote them.
export function thankYouMailto(email, code, ref) {
  const subject = `Thank you for your report${ref ? ' ' + ref : ''}`;
  const body = [
    `Thank you ${code} for the report.`,
    '',
    ref ? `Your reference number is ${ref}. To add to this report later, choose Addendum on the report form and enter this number.` : '',
    `If you report something new, you can enter your reporter code, ${code}, in Your Details.`,
    '',
    'Hammer Street Clean',
  ].filter((l, i, a) => l !== '' || a[i - 1] !== '').join('\n');
  return `mailto:${email.replace(/[\s?&#]/g, '')}?subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(body)}`;
}

async function loadReports() {
  const [{ data }, { data: spots }, { data: removals }] = await Promise.all([
    select('incoming_reports', { order: 'sync_timestamp', ascending: false }),
    select('graffiti_log'),
    select('graffiti_removals'),
  ]);
  allReports = data || [];
  // Reporter contacts (4 Dec 2026): report_contacts answers only Haven's own
  // login. Every other login gets no rows and sees just the code (2026-AR).
  const { data: contacts } = await select('report_contacts');
  contactByReport = new Map((contacts || []).map(c => [c.report_id, c]));
  // A linked spot is cleaned on its first removal record, or on the
  // graffiti_log cleaned date for spots cleaned before removals existed.
  const firstRemoval = new Map();
  for (const r of removals || []) {
    if (r.graffiti_id == null) continue;
    const prev = firstRemoval.get(r.graffiti_id);
    if (!prev || r.date_cleaned < prev) firstRemoval.set(r.graffiti_id, r.date_cleaned);
  }
  spotByReport = new Map((spots || []).filter(s => s.report_id != null).map(s => [s.report_id, {
    spot: s, cleaned: firstRemoval.get(s.id) || s.date_cleaned || null,
  }]));
}

function linkCell(r) {
  const link = spotByReport.get(r.id);
  if (!link) return '<span style="color:var(--text-muted);font-size:12px">—</span>';
  const { spot, cleaned } = link;
  if (!cleaned) return `<span style="font-size:12px">Spot #${esc(spot.id)} · ${esc(spot.status || 'Pending')}</span>`;
  const days = reportLocalDate(r) ? Math.round((new Date(cleaned) - new Date(reportLocalDate(r))) / 86400000) : null;
  return `<span class="badge badge-success">Cleaned ${esc(fmtDate(cleaned))}</span>${days != null && days >= 0 ? `<div style="font-size:11px;color:var(--text-muted)">${days} day${days === 1 ? '' : 's'} after the report</div>` : ''}`;
}

export async function renderInbox(root) {
  root.innerHTML = `
    <div class="page-title">Reports Inbox</div>
    <div class="page-subtitle">Staff and citizen graffiti reports (AppSheet + Citizen Form)</div>
    <div class="toolbar">
      <select id="ib-filter">
        <option value="pending">Pending</option>
        <option value="">All</option>
        <option value="imported">Imported</option>
        <option value="reviewed">Reviewed</option>
        <option value="dismissed">Dismissed</option>
        <option value="duplicate">Duplicate</option>
      </select>
      <div class="toolbar-spacer"></div>
      <span id="ib-count" style="font-size:12px;color:var(--text-muted)"></span>
    </div>
    <div id="ib-wrap"><div class="loading">Loading…</div></div>
  `;
  root.querySelector('#ib-filter').addEventListener('change', () => renderTable(root));
  await loadReports();
  renderTable(root);
}

function renderTable(root) {
  const statusF = root.querySelector('#ib-filter')?.value || '';
  const filtered = statusF ? allReports.filter(r => r.status === statusF) : allReports;
  root.querySelector('#ib-count').textContent = `${filtered.length} report${filtered.length !== 1 ? 's' : ''}`;

  const wrap = root.querySelector('#ib-wrap');
  if (!wrap) return;
  if (!filtered.length) { wrap.innerHTML = `<div class="empty-state"><div class="icon">📥</div>No reports${statusF === 'pending' ? ' pending' : ''}.</div>`; return; }

  wrap.innerHTML = `<table class="data-table">
    <thead><tr><th>Date</th><th>Source</th><th>Location</th><th>Description</th><th>Photo</th><th>Status</th><th>Graffiti Log</th><th>Actions</th></tr></thead>
    <tbody>
      ${filtered.map(r => `<tr>
        <td style="white-space:nowrap">${fmtDateTime(r.sync_timestamp || r.date)}</td>
        <td><span class="badge ${r.source === 'appsheet' ? 'badge-accent' : 'badge-info'}">${esc(r.source || '—')}</span></td>
        <td style="font-size:12px">${r.location ? withMap(r.location) : '—'}</td>
        <td style="font-size:12px;max-width:200px">${esc(r.description || '—')}${reporterHtml(r)}</td>
        <td>${r.image_url
          ? `<a href="${safeUrl(r.image_url)}" target="_blank" rel="noopener" title="View photo">
               <img src="${safeUrl(r.image_url)}" style="width:48px;height:48px;object-fit:cover;border-radius:4px;border:1px solid var(--border);display:block">
             </a>`
          : '<span style="color:var(--text-muted);font-size:12px">—</span>'}</td>
        <td><span class="badge ${statusClass(r.status)}">${esc(r.status)}</span></td>
        <td>${linkCell(r)}</td>
        <td>
          ${r.status === 'pending' ? `
            <button class="btn btn-sm btn-success" data-action="import" data-id="${esc(r.id)}" style="margin-right:4px">→ Import</button>
            <button class="btn btn-sm btn-secondary" data-action="dismiss" data-id="${esc(r.id)}">Dismiss</button>
          ` : '—'}
        </td>
      </tr>`).join('')}
    </tbody>
  </table>`;

  wrap.querySelectorAll('button[data-action]').forEach(btn => {
    btn.addEventListener('click', async () => {
      btn.disabled = true;
      const action = btn.dataset.action;
      const report = allReports.find(r => String(r.id) === btn.dataset.id);

      if (action === 'import' && report) {
        const { error: insertErr } = await insert('graffiti_log', {
          timestamp:  `${reportLocalDate(report) || localDateStr()} 00:00:00`,
          location:   report.location || '',
          status:     'Pending',
          image_link: report.image_url || null,
          notes:      `[Citizen Report ${report.source_id || ''}]\n${publicDescription(report.description)}`.trim(),
          report_id:  report.id,
        });
        if (insertErr) {
          showToast('Failed to add to Graffiti Log', 'error');
          console.error('graffiti_log insert error:', insertErr);
          btn.disabled = false;
          return;
        }
      }

      const newStatus = action === 'import' ? 'imported' : 'dismissed';
      const { error } = await update('incoming_reports', { id: btn.dataset.id }, { status: newStatus });
      if (error) {
        showToast('Status update failed — check console', 'error');
        console.error('inbox update error:', error);
        btn.disabled = false;
        return;
      }
      showToast(newStatus === 'imported' ? '✓ Added to Graffiti Log' : '✓ Dismissed');
      await loadReports();
      renderTable(root);
    });
  });
}

function statusClass(s) {
  return { pending:'badge-warning', imported:'badge-success', reviewed:'badge-info', dismissed:'badge-muted', duplicate:'badge-muted' }[s] || 'badge-muted';
}
