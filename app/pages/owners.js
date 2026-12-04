import { select } from '../db.js';
import { esc, withMap } from '../utils.js';
import { getRole } from '../auth.js';

// Property owners: the BVBIA AGM owner list (Supabase table property_owners).
// Owner names include private people, so this page and the owner line on the
// Street Survey page are admin only. The table's RLS policy also allows admins
// only (role from app_metadata; no role = admin).

const ROUND = '2026-10';

// A list row covers a survey address when the street is the same and the civic
// number is in its range on the same side of the street (ranges list one side
// only, so only numbers of the same parity count). A ½ row covers only that ½.
export function covers(o, street, civic, half) {
  if (!o.street || o.street !== street || o.civic_from == null) return false;
  if (o.half) return Boolean(half) && civic === o.civic_from;
  return !half && civic >= o.civic_from && civic <= o.civic_to && (civic - o.civic_from) % 2 === 0;
}

export const ownersFor = (owners, e) => owners.filter(o => covers(o, e.street, e.civic, e.half));

// Loads the list for an admin; everyone else gets an empty list without a request.
export async function loadOwners() {
  if (getRole() !== 'admin') return [];
  const { data, error } = await select('property_owners', { order: 'address_as_printed' });
  return error ? [] : data || [];
}

const civicSort = o => (o.street === 'Barton St E' ? 0 : 1) * 100000 + (o.civic_from ?? 99999);

export async function renderOwners(root) {
  root.innerHTML = `
    <div class="page-title">Property Owners</div>
    <div class="page-subtitle">BVBIA AGM owner list · admin only · never share owner names outside HSC</div>
    <div class="card">
      <input type="search" id="po-q" placeholder="Search address or owner" autocomplete="off" style="width:100%;margin-bottom:12px">
      <div id="po-list"><div class="loading">Loading…</div></div>
    </div>
    <div class="card">
      <div class="card-title">Survey records with no owner row</div>
      <div class="sv-muted" style="margin-bottom:8px">Inside the BIA, but no row on the owner list covers the number. Most are residential.</div>
      <div id="po-missing"><div class="loading">Loading…</div></div>
    </div>`;

  if (getRole() !== 'admin') {
    root.querySelector('#po-list').innerHTML = `<div class="empty-state">Admin only.</div>`;
    root.querySelector('#po-missing').innerHTML = '';
    return;
  }

  const [{ data: owners, error }, { data: survey }] = await Promise.all([
    select('property_owners', { order: 'address_as_printed' }),
    select('street_survey', { filter: { round: ROUND } }),
  ]);
  if (error) {
    root.querySelector('#po-list').innerHTML = `<div class="empty-state">Could not load the owner list.</div>`;
    return;
  }
  const rows = (owners || []).sort((a, b) => civicSort(a) - civicSort(b));
  const recs = (survey || []).filter(e => e.category);
  const matched = new Map(rows.map(o => [o.id, recs.filter(e => covers(o, e.street, e.civic, e.half))]));

  const draw = () => {
    const q = root.querySelector('#po-q').value.trim().toLowerCase();
    const shown = rows.filter(o => !q || `${o.address_as_printed} ${o.owner} ${o.note || ''}`.toLowerCase().includes(q));
    root.querySelector('#po-list').innerHTML = !shown.length
      ? `<div class="empty-state">No match.</div>`
      : `<table class="data-table">
          <thead><tr><th>Address (as printed)</th><th>Owner</th><th>Survey records</th><th>Note</th></tr></thead>
          <tbody>${shown.map(o => {
            const m = matched.get(o.id) || [];
            const recsHtml = m.length
              ? m.map(e => `${esc(e.address_key)} <span class="badge badge-muted">${esc(e.category)}</span>${e.business_name ? ` ${esc(e.business_name)}` : ''}`).join('<br>')
              : `<span class="sv-muted">none</span>`;
            return `<tr><td>${withMap(o.address_as_printed)}</td><td>${esc(o.owner)}</td><td>${recsHtml}</td><td>${esc(o.note || '')}</td></tr>`;
          }).join('')}</tbody>
        </table>
        <div class="sv-muted" style="margin-top:8px">${shown.length} of ${rows.length} rows</div>`;
  };
  root.querySelector('#po-q').addEventListener('input', draw);
  draw();

  const missing = recs
    .filter(e => !e.outside_bia && !rows.some(o => covers(o, e.street, e.civic, e.half)))
    .sort((a, b) => a.street.localeCompare(b.street) || a.civic - b.civic);
  root.querySelector('#po-missing').innerHTML = !missing.length
    ? `<div class="sv-muted">None.</div>`
    : `<table class="data-table">
        <thead><tr><th>Address</th><th>Type</th><th>Name on the sign</th></tr></thead>
        <tbody>${missing.map(e => `<tr><td>${withMap(e.address_key)}</td><td>${esc(e.category)}</td><td>${esc(e.business_name || '')}</td></tr>`).join('')}</tbody>
      </table>`;
}
