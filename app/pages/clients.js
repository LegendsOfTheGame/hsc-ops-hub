import { select, insert, update } from '../db.js';
import { showToast, openModal, closeModal, fmtDate, esc } from '../utils.js';

// Clients (Ops Hub v3, design 4.2; 4 Dec 2026): the public.clients table,
// so a new client needs no SQL and no code. Admin only (app.js PAGES and the
// table's RLS policy). Start Shift reads the active rows (shift-client.js).
// A client is never deleted: shifts and field saves point at its id. Ending
// a client sets active = false, which takes it off the Start Shift list.
// Cards, not a table, so the page reads on a phone.

const KINDS = [
  ['bia',            'BIA'],
  ['business',       'Business'],
  ['property_owner', 'Property owner'],
  ['one_off',        'One-off job'],
];
const kindLabel = k => KINDS.find(([v]) => v === k)?.[1] || k || '—';

let allClients = [];

async function loadClients() {
  const { data, error } = await select('clients', { order: 'name', ascending: true });
  if (error) return false;
  allClients = data || [];
  return true;
}

export async function renderClients(root) {
  root.innerHTML = `
    <div class="page-title">Clients</div>
    <div class="page-subtitle">Who HSC works for · active clients appear on Start Shift</div>
    <div class="toolbar">
      <select id="cl-filter">
        <option value="active">Active</option>
        <option value="inactive">Not active</option>
        <option value="">All</option>
      </select>
      <div class="toolbar-spacer"></div>
      <button class="btn btn-primary" id="cl-add">+ Add Client</button>
    </div>
    <div id="cl-list"><div class="loading">Loading…</div></div>
  `;
  root.querySelector('#cl-add').addEventListener('click', () => openClientModal(null, root));
  root.querySelector('#cl-filter').addEventListener('change', () => renderList(root));

  if (!(await loadClients())) {
    root.querySelector('#cl-list').innerHTML = `<div class="empty-state">Could not load the client list. Check the connection and open the page again.</div>`;
    return;
  }
  renderList(root);
}

function renderList(root) {
  const wrap = root.querySelector('#cl-list');
  if (!wrap) return; // the page was left while the list loaded
  const f = root.querySelector('#cl-filter').value;
  const shown = allClients.filter(c => !f || (f === 'active' ? c.active : !c.active));

  if (!shown.length) {
    wrap.innerHTML = `<div class="empty-state"><div class="icon">🤝</div>${
      allClients.length ? 'No clients in this list.' : 'No clients yet. Add the first one with + Add Client.'}</div>`;
    return;
  }

  wrap.innerHTML = `<div class="cl-grid">${shown.map(c => `
    <button type="button" class="card cl-card${c.active ? '' : ' cl-off'}" data-id="${esc(c.id)}">
      <div class="cl-head">
        <strong>${esc(c.name)}</strong>
        <span class="badge badge-accent">${esc(kindLabel(c.kind))}</span>
        ${c.active ? '' : '<span class="badge badge-muted">Not active</span>'}
      </div>
      <div class="cl-meta">${c.started_on ? `Since ${esc(fmtDate(c.started_on))}` : 'No start date'}</div>
      ${c.weekly_card || c.monthly_report ? `<div class="cl-meta">${
        c.weekly_card ? '<span class="badge badge-info">Weekly card</span>' : ''}${
        c.monthly_report ? '<span class="badge badge-info">Monthly report</span>' : ''}</div>` : ''}
      ${c.notes ? `<div class="cl-meta cl-notes">${esc(c.notes)}</div>` : ''}
    </button>`).join('')}</div>
    <div class="sv-muted" style="margin-top:8px;font-size:12px">${shown.length} of ${allClients.length} clients</div>`;

  wrap.querySelectorAll('.cl-card').forEach(el => el.addEventListener('click', () => {
    const c = allClients.find(x => String(x.id) === el.dataset.id);
    if (c) openClientModal(c, root);
  }));
}

function openClientModal(client, root) {
  const isNew = !client;
  const check = (id, label, on) =>
    `<label class="check-item"><input type="checkbox" id="${id}"${on ? ' checked' : ''}> ${label}</label>`;
  const html = `
    <div class="modal-header">
      <h2>${isNew ? 'Add Client' : esc(client.name)}</h2>
      <button class="modal-close">✕</button>
    </div>
    <div class="modal-body">
      <div class="form-group">
        <label>Name</label>
        <input type="text" id="c-name" value="${esc(client?.name || '')}" placeholder="e.g. Barton Village BIA">
      </div>
      <div class="form-row">
        <div class="form-group">
          <label>Type</label>
          <select id="c-kind">
            ${KINDS.map(([v, l]) => `<option value="${v}" ${(client?.kind || 'business') === v ? 'selected' : ''}>${l}</option>`).join('')}
          </select>
        </div>
        <div class="form-group">
          <label>Start date</label>
          <input type="date" id="c-start" value="${esc(client?.started_on || '')}">
        </div>
      </div>
      <div class="form-group">
        <label>Proof sent to this client</label>
        <div class="check-group cl-checks">
          ${check('c-weekly', 'Weekly card', client?.weekly_card)}
          ${check('c-monthly', 'Monthly report', client?.monthly_report)}
        </div>
      </div>
      <div class="form-group">
        <label>Notes</label>
        <textarea id="c-notes" rows="3">${esc(client?.notes || '')}</textarea>
      </div>
      ${!isNew && !client.active ? '<div class="gps-hint" style="margin-bottom:8px">Not active: this client is not on the Start Shift list.</div>' : ''}
      <div class="btn-group">
        <button class="btn btn-primary" id="c-save">Save</button>
        ${isNew ? '' : client.active
          ? '<button class="btn btn-danger" id="c-active">Deactivate</button>'
          : '<button class="btn btn-success" id="c-active">Make active again</button>'}
        <button class="btn btn-secondary" id="c-cancel">Cancel</button>
      </div>
    </div>`;

  openModal(html, box => {
    box.querySelector('#c-cancel').addEventListener('click', closeModal);

    // After a save: reload the list. A failed reload keeps the old list on
    // screen and says so, rather than showing an empty page.
    const refresh = async () => {
      if (!(await loadClients())) showToast('Saved, but the list did not reload. Open the page again.', 'error');
      renderList(root);
    };
    const failed = error => {
      // 23505 = unique_violation: clients.name is unique
      const dup = error?.code === '23505';
      showToast(dup ? 'A client with this name exists already' : 'Not saved. Check the connection and try again.', 'error');
    };

    const saveBtn = box.querySelector('#c-save');
    saveBtn.addEventListener('click', async () => {
      const name = box.querySelector('#c-name').value.trim();
      if (!name) { showToast('Enter a name', 'error'); return; }
      const row = {
        name,
        kind:           box.querySelector('#c-kind').value,
        started_on:     box.querySelector('#c-start').value || null,
        weekly_card:    box.querySelector('#c-weekly').checked,
        monthly_report: box.querySelector('#c-monthly').checked,
        notes:          box.querySelector('#c-notes').value.trim() || null,
      };
      saveBtn.disabled = true; // one tap, one row
      // clients has no updated_at column, so update() must not add one
      const { error } = isNew
        ? await insert('clients', { ...row, active: true })
        : await update('clients', { id: client.id }, row, { stamp: false });
      if (error) { saveBtn.disabled = false; failed(error); return; }
      showToast(isNew ? '✓ Client added' : '✓ Client updated');
      closeModal();
      await refresh();
    });

    box.querySelector('#c-active')?.addEventListener('click', async () => {
      const on = !client.active;
      if (!on && !confirm(`Deactivate ${client.name}? It leaves the Start Shift list. Its shifts and records stay.`)) return;
      const { error } = await update('clients', { id: client.id }, { active: on }, { stamp: false });
      if (error) { failed(error); return; }
      showToast(on ? '✓ Client active again' : '✓ Client deactivated');
      closeModal();
      await refresh();
    });
  });
}
