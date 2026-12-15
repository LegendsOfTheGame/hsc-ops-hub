import { select, insert, update } from '../db.js';
import { showToast, openModal, closeModal, getGPS, coordsStr, initChips, chipValue, setChip, localDateStr, fmtDate, fmtDateTime, shrinkPhoto, readPhotoMeta, esc, safeUrl, reportLocalDate } from '../utils.js';
import { enqueue, flushOutbox, outboxItems } from '../outbox.js';
import { ALECTRA_OWNER, ASSET_RE, nearestAddress } from '../alectra.js';
import { getRole } from '../auth.js';
import { tagClient, getPunch, onBreak, toggleBreak, endBreakForItem, workMsSince } from '../shift-client.js';
import { sideChecksOn, enableSideChecks, askSide, testSideCheck } from '../side-check.js';
import { tallyTick, binsForSide } from '../side-track.js';

const SURFACES   = ['Brick','Metal','Glass','Plastic','Concrete','Wood','Other'];
const SEVERITIES = ['Minor','Moderate','Major'];
// Field graffiti owner; values match graffiti_log.owner (OWNER_TYPES in pages/graffiti.js)
const G_OWNERS = [
  { label: 'Not sure', value: 'Unknown' },
  { label: 'Alectra',  value: ALECTRA_OWNER },
  { label: 'City',     value: 'City of Hamilton' },
];
const G_MAX_PHOTOS = 4;

// Bag colors → orange-equivalent factor for reporting (reporting is based on Orange, 31x24).
// Factor = bag area ÷ orange area. Orange is being phased out by end of Q3 2026;
// Clear is no longer restocked by the City — use up existing stock.
const BAG_COLORS = [
  { name: 'Orange', dims: '31×24', factor: 1 },
  { name: 'Yellow', dims: '24×18', factor: 0.58 },
  { name: 'Clear',  dims: '29×20', factor: 0.78 },
];

export function bagFactor(color) {
  return BAG_COLORS.find(c => c.name === color)?.factor ?? 1;
}

// Litter items tallied per bag (stored as item_counts jsonb on the bag_drop row).
// Items with `brands` pop up a brand picker on each tap; the split is stored as
// item_counts.brands[key][brand]. Add a category or brand here — no schema change needed.
export const BRANDS = [
  { name: "McDonald's",  short: 'McD' },
  { name: 'Tim Hortons', short: 'Tims' },
  { name: 'Other',       short: 'Other' },
];

// `merges` lists old keys folded into an item. Coffee cups and fast food were
// two items until Nov 2026 (Amanda asked for one). Bags saved before that keep
// their old keys in Supabase; itemCount()/brandCount() add them in, so no data
// migration is needed.
export const LITTER_ITEMS = [
  { key: 'fast_food',      label: 'Coffee & fast food', icon: '🍔', brands: BRANDS, merges: ['coffee_cups', 'food_packaging'] },
  { key: 'drink_cups',     label: 'Drink cups',     icon: '🥤' },
  { key: 'clothing',       label: 'Clothing',       icon: '👕' },
  { key: 'ensure_cans',    label: 'Ensure cans',    icon: '🥫' },
  { key: 'recyclables',    label: 'Recyclables',    icon: '♻️', sub: 'bottles & cans', hint: 'Bottles & cans (2 L, 591 mL, 355 mL)' },
  { key: 'drug_pipes',     label: 'Drug pipes',     icon: '⚠️', sub: 'crack / meth pipes', hint: 'Crack pipes & meth (bubble) pipes' },
  { key: 'needles',        label: 'Needles',        icon: '💉', sub: 'syringes / sharps', hint: 'Syringes & sharps' },
];

const FILL_LEVELS     = ['Full', 'Overflowing'];
const CONTAINER_TYPES = ['City litter bin', 'Recycling bin', 'Business bin', 'Other'];

const LB_PER_KG = 2.20462;

// ── Weight check ─────────────────────────────────────────────────────────────
// A missed decimal point (27 Oct 2026: 3736 lb) wrecks the totals, so any bag
// over 25 lb needs a confirmation (Haven, 25 Nov 2026). So does one under 1 kg,
// except Yellow: those bags are small.
const ASK_OVER_LB  = 25;
const ASK_UNDER_KG = 1; // compared after rounding to 0.01 kg, as it is saved

const unusualWeight = (lb, color) => lb > 0 && (lb > ASK_OVER_LB
  || (color !== 'Yellow' && Math.round(lb / LB_PER_KG * 100) / 100 < ASK_UNDER_KG));

// ── Repeat-tap guard ─────────────────────────────────────────────────────────
// A second tap on Log within 30 s wrote the same entry twice (supplies 13 Oct,
// a bag 3 Jul), which double-counts weight, cost and stock. A bag can't be
// filled in 30 s, so any second bag that soon is a repeat. Supplies and bins
// only count as a repeat when the entry is identical. Graffiti is left alone:
// two different tags 29 s apart is real (13 Oct).
const REPEAT_MS = 30_000;
const lastLogged = new Map();

function claimLog(key) {
  const t = lastLogged.get(key);
  if (t && Date.now() - t < REPEAT_MS) return false;
  lastLogged.set(key, Date.now());
  return true;
}
const releaseLog = key => lastLogged.delete(key); // save failed: allow a retry

// ── Current bag (timer + live tally), kept per-device in localStorage ────────

const BAG_KEY  = 'hsc2_bag_current';
const UNIT_KEY = 'hsc2_weight_unit';

function getCurrentBag() {
  let bag = null;
  try { bag = JSON.parse(localStorage.getItem(BAG_KEY)); } catch {}
  // A bag left open from a previous day is stale — never carry its time over
  if (!bag || (bag.start && localDateStr(new Date(bag.start)) !== localDateStr())) {
    bag = { start: null, counts: {} };
  }
  bag.counts = bag.counts || {};
  bag.brands = bag.brands || {};
  bag.log    = bag.log    || []; // tap history, so −1 removes the right brand
  return foldMerged(bag);
}

function saveCurrentBag(bag) {
  try { localStorage.setItem(BAG_KEY, JSON.stringify(bag)); } catch {}
}

// Saves waiting on this phone (bags, bins, graffiti, removals) live in the
// outbox (../outbox.js) since v2.32.0. It replaced the bag-only "Not Saved" list.

function startNewBag() {
  saveCurrentBag({ start: new Date().toISOString(), counts: {}, brands: {}, log: [] });
}

// Start Shift starts the first bag (Haven, 8 Dec 2026: "I always start the
// first bag immediately"). The bag timer starts at the shift start. A bag that
// already has items tallied today is kept, so no tally is lost.
export function startBagWithShift(startIso) {
  if (countItems(getCurrentBag().counts)) return;
  saveCurrentBag({ start: startIso, counts: {}, brands: {}, log: [] });
}

// Bag Drop form draft (4 Dec 2026). iOS can throw the page out of memory
// (often when the camera opens) and reload it. The tally lives in BAG_KEY and
// survived, but the typed weight did not: bags 280 and 281 saved with no
// weight that way. Everything typed in the open form is kept here, per bag
// (bag.start), and comes back when the form opens again. Cleared on save or
// Cancel. The photo is kept too when it fits in storage.
const BAG_DRAFT_KEY = 'hsc2_bag_draft';
const DRAFT_MAX_AGE = 6 * 3600_000;
function loadBagDraft(bagStart) {
  try {
    const d = JSON.parse(localStorage.getItem(BAG_DRAFT_KEY));
    if (d && d.bagStart === (bagStart || null) && Date.now() - d.at < DRAFT_MAX_AGE) return d;
  } catch {}
  return null;
}
function saveBagDraft(d) {
  try { localStorage.setItem(BAG_DRAFT_KEY, JSON.stringify(d)); }
  catch { // storage full: keep the typed fields, drop the photo
    try { localStorage.setItem(BAG_DRAFT_KEY, JSON.stringify({ ...d, photo: null, pile: null })); } catch {}
  }
}
function clearBagDraft() { try { localStorage.removeItem(BAG_DRAFT_KEY); } catch {} }

// The nearest mapped bin is picked for you only when the pick is safe
// (4 Dec 2026: a fix 35 m off put bag 279 at the bin across the street).
// Rules: the bin is within 30 m; the phone says ±20 m or better; and no
// second bin is nearly as close (the gap must be at least 10 m, or the GPS
// error if that is larger). Returns the bin, or the reason it was not picked.
function autoPickBin(near, acc) {
  if (!near[0] || near[0].m > 30) return { why: '' };
  if (acc != null && acc > 20) return { why: `GPS is unsure (±${acc} m) — tap the bin you used` };
  if (near[1] && near[1].m - near[0].m < Math.max(10, acc || 0)) return { why: 'Two bins are about as close — tap the one you used' };
  return { bin: near[0] };
}

// n > 1 comes from "+ Count" (v2.37.0): Haven counts a pile by category in
// their head ("4 Tims, 2 McD, 2 other") and types the number once. Each item
// still goes into the log one by one, so −1 keeps removing the right brand.
function addTap(key, brand = null, n = 1) {
  // A tally tap during a break ends the break, 90 s back (shift-client.js)
  if (endBreakForItem()) {
    window.dispatchEvent(new Event('hsc:break')); // sidebar shift timer drops "on break"
    showToast('Break ended — you logged an item. Bag timer running from 90 s ago', 'info', 5000);
  }
  const bag = getCurrentBag();
  if (!bag.start) bag.start = new Date().toISOString(); // first pickup starts the bag
  bag.counts[key] = (bag.counts[key] || 0) + n;
  if (brand) {
    bag.brands[key] = bag.brands[key] || {};
    bag.brands[key][brand] = (bag.brands[key][brand] || 0) + n;
  }
  for (let k = 0; k < n; k++) bag.log.push({ key, brand });
  saveCurrentBag(bag);
  tallyTick(); // a GPS fix every 10th item (every 3rd near a turnaround), for the side of Barton
}

// "+ Count": add several of one category in one step. For coffee and fast
// food the brand split goes in the same step. "Estimate" marks the bag when
// the count at a big pile was lost; the mark is saved as item_counts.estimate.
// Pile photo for an estimate (v2.37.1). Haven, 15 Dec 2026: an estimate needs
// photographic proof why, taken at the pile on the "+ Count" step. It is kept
// on the phone under its own key (per bag) until Bag Drop saves it as the
// bag's second photo.
const PILE_KEY = 'hsc2_bag_pile';
function loadPilePhoto(bagStart) {
  try {
    const d = JSON.parse(localStorage.getItem(PILE_KEY));
    if (d && d.bagStart === (bagStart || null)) return d.photo;
  } catch {}
  return null;
}
function savePilePhoto(bagStart, photo) {
  try { localStorage.setItem(PILE_KEY, JSON.stringify({ bagStart: bagStart || null, photo })); return true; }
  catch { return false; }
}
function clearPilePhoto() { try { localStorage.removeItem(PILE_KEY); } catch {} }

// "+ Count": add several of one category in one step. For coffee and fast
// food the brand split goes in the same step. "Estimate" marks the bag when
// the count at a big pile was lost; the mark is saved as item_counts.estimate,
// and it needs a photo of the pile (camera only: it is taken here, at the pile).
function openCountPad(item, onDone) {
  const fields = item.brands
    ? item.brands.map(b => `<label class="count-pad-field">${b.name}<input type="number" inputmode="numeric" min="0" step="1" data-brand="${b.name}" placeholder="0"></label>`).join('')
    : `<label class="count-pad-field">How many<input type="number" inputmode="numeric" min="0" step="1" placeholder="0"></label>`;
  const bag0 = getCurrentBag();
  let pile = loadPilePhoto(bag0.start);
  openModal(`
    <div class="modal-header">
      <h2>${item.icon} ${item.label}: add several</h2>
      <button class="modal-close">✕</button>
    </div>
    <div class="modal-body">
      <div class="count-pad">${fields}</div>
      <label class="count-pad-estimate"><input type="checkbox" id="count-estimate"${bag0.estimate ? ' checked' : ''}> Estimate (I lost count)</label>
      <div id="count-pile" hidden style="margin-top:8px">
        <div style="display:flex;align-items:center;gap:10px">
          <label for="count-pile-input" class="btn btn-secondary" style="cursor:pointer;display:inline-flex;align-items:center;gap:5px;margin:0">
            📷 <span id="count-pile-label">Photo of the pile</span>
          </label>
          <input type="file" id="count-pile-input" accept="image/*" capture="environment" style="display:none">
          <img id="count-pile-img" hidden style="width:64px;height:64px;object-fit:cover;border-radius:6px;border:1px solid var(--border)">
        </div>
        <div style="font-size:12px;color:var(--danger);margin-top:4px">Required with an estimate: the pile before you pick it up. It is the proof of why the count is "about".</div>
      </div>
      <button class="btn btn-primary" id="count-add" style="width:100%;margin-top:12px">Add</button>
    </div>`, box => {
    const inputs = [...box.querySelectorAll('.count-pad input[type=number]')];
    const est = box.querySelector('#count-estimate');
    const pileBox = box.querySelector('#count-pile');
    const pileImg = box.querySelector('#count-pile-img');
    const showPhoto = () => {
      if (!pile) return;
      pileImg.src = `data:image/jpeg;base64,${pile}`;
      pileImg.hidden = false;
      box.querySelector('#count-pile-label').textContent = 'Retake';
    };
    const showPile = () => { pileBox.hidden = !est.checked; };
    est.addEventListener('change', showPile);
    showPile();
    showPhoto();
    box.querySelector('#count-pile-input').addEventListener('change', async e => {
      const file = e.target.files[0];
      if (!file) return;
      try {
        pile = (await shrinkPhoto(file, 1200)).split(',')[1];
        showPhoto();
      } catch { showToast('Could not read that photo — try again', 'error'); }
    });
    setTimeout(() => inputs[0]?.focus(), 50);
    box.querySelector('#count-add').addEventListener('click', () => {
      const parts = inputs.map(inp => ({ brand: inp.dataset.brand || null, n: Math.max(0, parseInt(inp.value) || 0) })).filter(p => p.n);
      const estimate = est.checked;
      if (!parts.length && !estimate) { showToast('Type a number first', 'error'); inputs[0]?.focus(); return; }
      if (parts.some(p => p.n > 500)) { showToast('That is more than 500 — check the number', 'error'); return; }
      if (estimate && !pile) { showToast('An estimate needs a photo of the pile', 'error'); return; }
      parts.forEach(p => addTap(item.key, p.brand, p.n));
      const bag = getCurrentBag();
      if (estimate) {
        bag.estimate = true;
        if (!savePilePhoto(bag.start, pile)) showToast('Phone storage is full — the pile photo was not kept. Add it again on Bag Drop', 'error', 6000);
      } else delete bag.estimate;
      saveCurrentBag(bag);
      closeModal();
      onDone();
    });
  });
}

function undoTap(key) {
  const bag = getCurrentBag();
  if (!bag.counts[key]) return;
  bag.counts[key]--;
  const idx = bag.log.map(t => t.key).lastIndexOf(key);
  let brand = idx >= 0 ? bag.log.splice(idx, 1)[0].brand : null;
  if (!brand && bag.brands[key]) brand = Object.keys(bag.brands[key]).find(b => bag.brands[key][b] > 0);
  if (brand && bag.brands[key]?.[brand]) bag.brands[key][brand]--;
  saveCurrentBag(bag);
}

function openBrandPicker(item, onPick) {
  openModal(`
    <div class="modal-header">
      <h2>${item.icon} ${item.label} — which brand?</h2>
      <button class="modal-close">✕</button>
    </div>
    <div class="modal-body">
      <div class="brand-picker">
        ${item.brands.map(b => `<button class="btn btn-secondary brand-btn" data-brand="${b.name}">${b.name}</button>`).join('')}
      </div>
    </div>`, box => {
    box.querySelectorAll('.brand-btn').forEach(btn => btn.addEventListener('click', () => {
      closeModal();
      onPick(btn.dataset.brand);
    }));
  });
}

function brandLine(item, brandCounts = {}) {
  return item.brands.map(b => `${b.short} ${brandCounts[b.name] || 0}`).join(' · ');
}

// When no bag timer was started, fall back to today's punch-clock start
function bagStartFallback() {
  try {
    const punch = JSON.parse(localStorage.getItem('hsc2_punch'));
    if (punch?.date === localDateStr()) return punch.start;
  } catch {}
  return null;
}

function getWeightUnit() {
  try { return localStorage.getItem(UNIT_KEY) || 'lb'; } catch { return 'lb'; }
}

function fmtElapsed(ms) {
  const m = Math.floor(ms / 60000);
  if (m < 1) return 'under 1 min';
  return m < 60 ? `${m} min` : `${Math.floor(m / 60)} h ${m % 60} min`;
}

const itemKeys = item => [item.key, ...(item.merges || [])];

export function itemCount(counts, item) {
  return itemKeys(item).reduce((s, k) => s + (parseInt(counts?.[k]) || 0), 0);
}

// "Estimate" bags (v2.37.0): a count lost at a big pile is saved with
// item_counts.estimate = true. Any total that includes such a bag's count of
// that item is shown as "about N" in reports, the PDF and the stats post.
export function estimatedIn(bags, item) {
  return bags.some(r => r.item_counts?.estimate && itemCount(r.item_counts, item) > 0);
}
export const aboutN = (about, text) => (about ? `about ${text}` : `${text}`);

export function brandCount(counts, item, brand) {
  return itemKeys(item).reduce((s, k) => s + (parseInt(counts?.brands?.[k]?.[brand]) || 0), 0);
}

export function countItems(counts) {
  return LITTER_ITEMS.reduce((s, i) => s + itemCount(counts, i), 0);
}

// A bag open on the phone when the app updated may still hold old keys
function foldMerged(bag) {
  for (const item of LITTER_ITEMS) {
    for (const old of item.merges || []) {
      if (bag.counts[old]) bag.counts[item.key] = (bag.counts[item.key] || 0) + bag.counts[old];
      delete bag.counts[old];
      for (const [b, n] of Object.entries(bag.brands[old] || {})) {
        (bag.brands[item.key] ||= {})[b] = (bag.brands[item.key][b] || 0) + n;
      }
      delete bag.brands[old];
      bag.log.forEach(t => { if (t.key === old) t.key = item.key; });
    }
  }
  return bag;
}

let bagTicker = null;
let refreshBagCard = () => {}; // redraws the Current Bag card; set while the Field page is open
// Start Shift / End Shift (app.js) send this, so the Break button shows or hides at once
window.addEventListener('hsc:punch', () => refreshBagCard());
let todayLogged = {};         // item_counts of today's saved bags, summed by item key (loadFieldHistory)

let propertiesCache = null;

async function loadProperties() {
  if (propertiesCache) return propertiesCache;
  const { data } = await select('properties', { order: 'address', ascending: true });
  propertiesCache = data || [];
  return propertiesCache;
}

export async function renderField(root) {
  const today = localDateStr();

  root.innerHTML = `
    <div class="page-title">Field Log</div>
    <div class="page-subtitle">Log bags and graffiti in real time</div>

    <div class="session-summary">
      <div class="session-stat">
        <div class="num" id="count-bags">–</div>
        <div class="lbl" id="count-bags-lbl">bags today</div>
      </div>
      <div class="session-stat">
        <div class="num" id="count-bins">–</div>
        <div class="lbl">full bins today</div>
      </div>
      <div class="session-stat">
        <div class="num" id="count-graffiti">–</div>
        <div class="lbl">graffiti today</div>
      </div>
      <div class="session-stat">
        <div class="num" id="count-supplies">–</div>
        <div class="lbl">supply cost</div>
      </div>
    </div>

    <div class="card">
      <div class="card-title" style="margin-bottom:6px">Items today</div>
      <div class="today-items" id="today-items"></div>
      <div class="sv-muted" id="today-items-note" style="font-size:12px;margin-top:6px"></div>
    </div>

    <div class="card" id="pending-saves" hidden></div>

    <div class="card current-bag">
      <div class="current-bag-head">
        <div>
          <div class="card-title" style="margin-bottom:2px">Current Bag</div>
          <div class="current-bag-timer" id="bag-timer">Not started</div>
        </div>
        <div class="current-bag-btns">
          <button class="btn btn-sm btn-secondary" id="bag-break" hidden>Break</button>
          <button class="btn btn-sm btn-secondary" id="bag-restart">Start Bag</button>
        </div>
      </div>
      <div class="side-row" id="side-row" hidden></div>
      <div class="tally-grid" id="bag-tally">
        ${LITTER_ITEMS.map(i => `
          <div class="tally-item">
            <button class="tally-btn" data-key="${i.key}">
              <span class="tally-icon">${i.icon}</span>
              <span class="tally-count" id="tally-${i.key}">0</span>
              <span class="tally-label">${i.label}</span>
              ${i.sub ? `<span class="tally-brands">${i.sub.replace('&', '&amp;')}</span>` : ''}
              ${i.brands ? `<span class="tally-brands" id="tally-brands-${i.key}"></span>` : ''}
            </button>
            <div class="tally-row">
              <button class="tally-undo" data-key="${i.key}" aria-label="Remove one ${i.label}">−1</button>
              <button class="tally-undo tally-several" data-key="${i.key}" aria-label="Add several ${i.label}">+ Count</button>
            </div>
          </div>`).join('')}
      </div>
      <div class="sv-muted" id="bag-estimate" style="font-size:12px;margin-top:6px" hidden>Estimate: this bag's counts will be saved as "about", with the pile photo.</div>
    </div>

    <div class="field-actions">
      <button class="field-card" id="btn-bag">
        <div class="field-card-icon">🗑️</div>
        <div class="field-card-label">Bag Drop</div>
        <div class="field-card-sub">Weigh &amp; log a full bag</div>
      </button>
      <button class="field-card" id="btn-bin">
        <div class="field-card-icon">🚮</div>
        <div class="field-card-label">Full Bin</div>
        <div class="field-card-sub">Log a full container</div>
      </button>
      <button class="field-card" id="btn-graffiti">
        <div class="field-card-icon">🚨</div>
        <div class="field-card-label">Graffiti</div>
        <div class="field-card-sub">Log a new tag</div>
      </button>
      <button class="field-card" id="btn-removal">
        <div class="field-card-icon">🧽</div>
        <div class="field-card-label">Removal</div>
        <div class="field-card-sub">Log graffiti cleaned</div>
      </button>
      <button class="field-card" id="btn-supply">
        <div class="field-card-icon">🧴</div>
        <div class="field-card-label">Use Supply</div>
        <div class="field-card-sub">Log supply used</div>
      </button>
      <button class="field-card" id="btn-bylaw">
        <div class="field-card-icon">⚖️</div>
        <div class="field-card-label">Bylaw</div>
        <div class="field-card-sub">Report an offense</div>
      </button>
    </div>

    <div class="card">
      <div class="card-title" style="display:flex;align-items:center;gap:8px">
        Citizen Reports
        <span class="nav-badge" id="citizen-badge" hidden></span>
      </div>
      <div id="citizen-reports"><div class="loading">Loading…</div></div>
    </div>

    <div class="card">
      <div class="card-title">Today's Logs</div>
      <div id="field-history"><div class="loading">Loading…</div></div>
    </div>
  `;

  root.querySelector('#btn-bag').addEventListener('click', () => openBagModal(root));
  root.querySelector('#btn-bin').addEventListener('click', () => openBinModal(root));
  mountCurrentBag(root);
  mountOutboxCard(root);
  root.querySelector('#btn-graffiti').addEventListener('click', () => openGraffitiModal(root));
  root.querySelector('#btn-removal').addEventListener('click', () => openRemovalModal(root));
  root.querySelector('#btn-supply').addEventListener('click', () => openSupplyModal(root));
  root.querySelector('#btn-bylaw').addEventListener('click', () => {
    window.__hscNavigate('bylaw');
    setTimeout(() => document.getElementById('btn-new-bylaw')?.click(), 50);
  });

  loadFieldHistory(root, today);
  loadCitizenReports(root);
}

// ── Current bag card ─────────────────────────────────────────────────────────

function mountCurrentBag(root) {
  const timerEl = root.querySelector('#bag-timer');
  const restart = root.querySelector('#bag-restart');
  const breakBtn = root.querySelector('#bag-break');
  const sideRow  = root.querySelector('#side-row');

  // Side of Barton for this shift, and the side check notifications (side-check.js)
  let sideKey = '';
  function drawSide() {
    if (!sideRow.isConnected) { window.removeEventListener('hsc:side', drawSide); return; }
    const p = getPunch();
    sideRow.hidden = !p?.check;
    if (!p?.check) return;
    const key = `${p.side}|${p.zone}|${sideChecksOn()}`;
    if (key === sideKey) return; // the bag timer calls this every 15 s: redraw only on a change
    sideKey = key;
    const side = p.side === 'S' ? 'South side' : 'North side';
    sideRow.innerHTML = `<span>📍 ${side}${p.zone ? ' · watching for the turn' : ''}</span>
      <button class="btn btn-sm btn-secondary" data-act="side">Change</button>
      ${sideChecksOn()
        ? '<button class="btn btn-sm btn-secondary" data-act="test">🔔 Test</button>'
        : '<button class="btn btn-sm btn-primary" data-act="on">🔔 Turn on side checks</button>'}`;
  }
  sideRow.addEventListener('click', async e => {
    const act = e.target.closest('[data-act]')?.dataset.act;
    if (act === 'side') askSide();
    if (act === 'on' && await enableSideChecks()) drawSide();
    if (act === 'test') {
      const r = await testSideCheck();
      showToast(r.ok ? 'Test sent — it should arrive in a few seconds' : 'Test not sent — is a shift open, with signal?', r.ok ? 'info' : 'error');
    }
  });
  window.addEventListener('hsc:side', drawSide);

  // Timer text only — cheap, runs on the interval. Counters redraw only on taps.
  function refreshTimer() {
    if (!timerEl.isConnected) {
      if (refreshBagCard === refresh) { clearInterval(bagTicker); bagTicker = null; }
      document.removeEventListener('visibilitychange', onVisible);
      if (refreshBagCard === refresh) refreshBagCard = () => {};
      return;
    }
    if (document.hidden) return;
    const bag = getCurrentBag();
    // Break (Haven, 4 Dec 2026): only while a shift is open. Shift hours keep
    // counting; the bag timer leaves break time out.
    breakBtn.hidden = !getPunch();
    drawSide();
    const resting = onBreak();
    breakBtn.textContent = resting ? 'End Break' : 'Break';
    breakBtn.classList.toggle('btn-primary', resting);
    breakBtn.classList.toggle('btn-secondary', !resting);
    if (bag.start) {
      timerEl.textContent = `⏱ ${fmtElapsed(workMsSince(bag.start))} on this bag${resting ? ' · on break, timer stopped' : ''}`;
      restart.textContent = 'Cancel Bag';
    } else {
      timerEl.textContent = 'Not started — tap Start Bag or tally an item';
      restart.textContent = 'Start Bag';
    }
  }

  function refresh() {
    refreshTimer();
    const bag = getCurrentBag();
    for (const i of LITTER_ITEMS) {
      const el = root.querySelector(`#tally-${i.key}`);
      if (el) el.textContent = bag.counts[i.key] || 0;
      const br = root.querySelector(`#tally-brands-${i.key}`);
      if (br) br.textContent = brandLine(i, bag.brands[i.key]);
    }
    root.querySelector('#bag-estimate').hidden = !bag.estimate;
    drawTodayItems(root);
  }

  breakBtn.addEventListener('click', () => {
    // Starting a break asks first (Haven, 8 Dec 2026): a pocket tap started one
    // on 7 Dec. Same iOS pop-up as Cancel Bag. Ending a break needs no question.
    if (getPunch() && !onBreak() && !confirm('Start a break? The bag timer stops until you tap End Break or tally an item.')) return;
    const now = toggleBreak();
    if (now === null) { showToast('No shift open', 'error'); return; }
    window.dispatchEvent(new Event('hsc:break')); // sidebar shift timer shows "on break"
    showToast(now ? 'On break — bag timer stopped, shift hours still count' : 'Break over — bag timer running');
    refreshTimer();
  });

  restart.addEventListener('click', () => {
    const bag = getCurrentBag();
    if (!bag.start) { startNewBag(); refresh(); return; }
    // Cancel: stop the timer without logging a bag (e.g. started by accident)
    const n = countItems(bag.counts);
    if (n && !confirm(`Cancel this bag? The timer stops and ${n} tallied item${n === 1 ? '' : 's'} will be cleared.`)) return;
    saveCurrentBag({ start: null, counts: {}, brands: {}, log: [] });
    clearPilePhoto();
    showToast('Bag cancelled');
    refresh();
  });

  root.querySelector('#bag-tally').addEventListener('click', e => {
    const btn = e.target.closest('[data-key]');
    if (!btn) return;
    const item = LITTER_ITEMS.find(i => i.key === btn.dataset.key);
    if (btn.classList.contains('tally-several')) openCountPad(item, refresh);
    else if (btn.classList.contains('tally-undo')) { undoTap(item.key); refresh(); }
    else if (item.brands) openBrandPicker(item, brand => { addTap(item.key, brand); refresh(); });
    else { addTap(item.key); refresh(); }
  });

  // Minute display, refreshed every 15s and on returning to the app
  // (battery: the old 1-second redraw of the whole card kept the phone busy).
  // Locking the phone is fine — elapsed time comes from the saved start time.
  function onVisible() { if (!document.hidden) refresh(); }

  clearInterval(bagTicker);
  bagTicker = setInterval(refreshTimer, 15_000);
  document.addEventListener('visibilitychange', onVisible);
  refreshBagCard = refresh;
  refresh();
}

// ── Waiting to upload card (the outbox) ──────────────────────────────────────
// Every save is kept on the phone first. This card lists what has not reached
// Supabase yet, so nothing waits out of sight. Uploads also start by themselves
// (signal back, app reopened, every minute); the button is for "now".

const escHtml = s => String(s ?? '').replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);

const OUTBOX_LABEL = {
  bag: '🛍️ Bag drop', bin: '🚮 Full bin', graffiti: '🎨 Graffiti', removal: '🧽 Removal',
};

function mountOutboxCard(root) {
  const card = root.querySelector('#pending-saves');
  const today = localDateStr();

  function refresh() {
    if (!card.isConnected) { detach(); return; }
    const list = outboxItems();
    card.hidden = !list.length;
    drawTodayItems(root);
    if (!list.length) { card.innerHTML = ''; return; }
    card.innerHTML = `
      <div class="card-title" style="color:var(--warning)">⏳ Waiting to upload (${list.length})</div>
      <div style="font-size:12px;color:var(--text-muted);margin-bottom:8px">Kept on this phone. They upload when there is signal — keep the app open for a moment once you have it.</div>
      ${list.map(p => {
        const r = p.data.row || {};
        const what = r.notes || r.property || r.location || '';
        return `
        <div style="display:flex;align-items:center;gap:10px;padding:6px 0;border-top:1px solid var(--border)">
          <div style="flex:1;min-width:0">
            <div>${OUTBOX_LABEL[p.kind] || p.kind} · ${fmtDateTime(p.createdAt)}${p.photos.length ? ` · 📷 ${p.urls.filter(Boolean).length}/${p.photos.length}` : ''}</div>
            ${what ? `<div style="font-size:12px;color:var(--text-muted)">${escHtml(what)}</div>` : ''}
            ${p.tries ? `<div style="font-size:11px;color:var(--text-muted)">Tried ${p.tries}× — ${escHtml(p.lastError)}</div>` : ''}
          </div>
        </div>`; }).join('')}
      <button class="btn btn-sm btn-primary" id="outbox-now" style="margin-top:8px">Upload now</button>`;
  }

  card.addEventListener('click', async e => {
    const btn = e.target.closest('#outbox-now');
    if (!btn) return;
    btn.disabled = true; btn.textContent = 'Uploading…';
    const { left } = await flushOutbox();
    if (left) showToast(`${left} still waiting — no signal yet`, 'error');
    refresh();
  });

  // Something reached Supabase: say so, and show it in Today's Logs
  const onSaved = e => {
    if (!card.isConnected) { detach(); return; }
    const { saved, notes } = e.detail;
    if (notes.length) notes.forEach(n => showToast(n, 'error'));
    else showToast(`✓ ${saved} uploaded`);
    loadFieldHistory(root, today);
  };
  function detach() {
    window.removeEventListener('outbox-change', refresh);
    window.removeEventListener('outbox-saved', onSaved);
  }
  window.addEventListener('outbox-change', refresh);
  window.addEventListener('outbox-saved', onSaved);
  refresh();
}

// ── Items today ──────────────────────────────────────────────────────────────
// Live answer to "how many bottles so far?" (OSBIA blitz, Nov 2026): today's
// saved bags + bags waiting to upload + the current bag's taps.
// Counts only, no brand split (brand totals are admin only).
function drawTodayItems(root) {
  const box = root.querySelector('#today-items');
  if (!box) return;
  const today = localDateStr();
  const bag = getCurrentBag();
  const pending = outboxItems().filter(p => p.kind === 'bag').map(p => p.data).filter(p => p.row.date === today && p.row.item_counts);
  const total = key => {
    const item = LITTER_ITEMS.find(i => i.key === key);
    return (todayLogged[key] || 0)
      + pending.reduce((s, p) => s + itemCount(p.row.item_counts, item), 0)
      + (parseInt(bag.counts?.[key]) || 0);
  };
  box.innerHTML = LITTER_ITEMS.map(i => `
    <div class="today-item"><span class="today-icon">${i.icon}</span><span class="today-num">${total(i.key)}</span><span class="today-lbl">${i.label}</span></div>`).join('');
  const inBag = countItems(bag.counts);
  const note = root.querySelector('#today-items-note');
  if (note) note.textContent = [
    inBag ? `Includes ${inBag} in the current bag` : '',
    pending.length ? `${pending.length} bag${pending.length === 1 ? '' : 's'} waiting to upload` : '',
  ].filter(Boolean).join(' · ');
}

async function loadFieldHistory(root, today) {
  const { data, error } = await select('field_logs', { filter: { date: today }, order: 'logged_at', ascending: false });
  if (error) {
    const h = root.querySelector('#field-history');
    if (h) h.innerHTML = '<div class="empty-state">Could not load today\'s log. Check the connection.</div>';
    return; // leave the counters as they are
  }
  const rows = data || [];

  todayLogged = {};
  for (const r of rows) {
    if (r.type !== 'bag_drop' || !r.item_counts) continue;
    for (const i of LITTER_ITEMS) todayLogged[i.key] = (todayLogged[i.key] || 0) + itemCount(r.item_counts, i);
  }
  drawTodayItems(root);

  // Compute counters from DB
  let bags = 0, graffiti = 0, supplyCost = 0, bins = 0, weightKg = 0;
  const bagsByColor = { Orange: 0, Yellow: 0, Clear: 0 };
  for (const r of rows) {
    if (r.type === 'bag_drop') {
      bags += bagFactor(r.bag_color);
      weightKg += parseFloat(r.bag_weight_kg) || 0;
      if (bagsByColor[r.bag_color] != null) bagsByColor[r.bag_color]++;
    } else if (r.type === 'bin_full') bins++;
    else if (r.type === 'graffiti') graffiti++;
    else if (r.type === 'supply_use') supplyCost += parseFloat(r.supply_cost) || 0;
  }
  const bagEl = root.querySelector('#count-bags');
  const bagLblEl = root.querySelector('#count-bags-lbl');
  const binEl = root.querySelector('#count-bins');
  if (binEl) binEl.textContent = bins;
  const grafEl = root.querySelector('#count-graffiti');
  const supEl = root.querySelector('#count-supplies');
  if (bagEl) bagEl.textContent = bags.toFixed(2).replace(/\.?0+$/, '') || '0';
  if (bagLblEl) bagLblEl.textContent = `bags today (${bagsByColor.Orange} Orange, ${bagsByColor.Yellow} Yellow, ${bagsByColor.Clear} Clear)${weightKg ? ` · ${fmtWeight(weightKg)}` : ''}`;
  if (grafEl) grafEl.textContent = graffiti;
  if (supEl) supEl.textContent = '$' + supplyCost.toFixed(2);

  const hist = root.querySelector('#field-history');
  if (!hist) return;
  if (!rows.length) { hist.innerHTML = '<div class="empty-state">Nothing logged yet today.</div>'; return; }
  const binLabel = new Map((await dropBins()).map(b => [b.id, b.label]));
  const dropText = r => r.type === 'bin_full' ? (r.drop_point_id ? `${binLabel.get(r.drop_point_id) || `bin #${r.drop_point_id}`} · ` : '')
    : r.type !== 'bag_drop' ? ''
    : r.drop_point_id ? `→ ${binLabel.get(r.drop_point_id) || `bin #${r.drop_point_id}`} · `
    : r.drop_spot && (r.drop_spot !== 'Home bin' || getRole() === 'admin') ? `→ ${r.drop_spot} · ` : '';

  hist.innerHTML = `<table class="data-table">
    <thead><tr><th>Time</th><th>Type</th><th>Location / Property</th><th>Notes</th></tr></thead>
    <tbody>
      ${rows.map(r => `<tr>
        <td style="white-space:nowrap">${fmtDateTime(r.logged_at)}</td>
        <td>${typeLabel(r)}</td>
        <td>${esc(r.property_name || r.location || '—')}</td>
        <td style="color:var(--text-muted)">${r.image_url && r.type === 'bag_drop' ? `<a href="${safeUrl(r.image_url)}" target="_blank" rel="noopener">📷</a> ` : ''}${esc(dropText(r))}${esc(r.notes || '—')}</td>
      </tr>`).join('')}
    </tbody>
  </table>`;
}

function typeLabel(r) {
  switch (r.type) {
    case 'bag_drop':   return `🗑️ Bag${r.bag_color ? ` (${esc(r.bag_color)})` : ''}`;
    case 'bin_full':   return `🚮 ${esc(r.fill_level || 'Full')} bin`;
    case 'supply_use': return '🧴 Supply';
    default:           return '🚨 Graffiti';
  }
}

// Weights are always shown in both units, pounds first
function fmtWeight(kg) {
  return `${+(kg * LB_PER_KG).toFixed(1)} lb / ${+kg.toFixed(1)} kg`;
}

function now() {
  return new Date().toLocaleTimeString('en-CA', { hour: '2-digit', minute: '2-digit', hour12: false });
}

// ── Bag modal ────────────────────────────────────────────────────────────────

function openBagModal(root) {
  const bag = getCurrentBag();
  const start = bag.start || bagStartFallback();
  const startMins = start ? Math.max(1, Math.round(workMsSince(start) / 60000)) : ''; // breaks left out
  const startHint = bag.start
    ? `From bag timer (started ${new Date(bag.start).toLocaleTimeString('en-CA', { hour: '2-digit', minute: '2-digit' })})`
    : start ? 'From shift start — no bag timer was running' : 'No timer running — enter an estimate';
  let unit = getWeightUnit();

  const html = `
    <div class="modal-header">
      <h2>🗑️ Bag Drop</h2>
      <button class="modal-close">✕</button>
    </div>
    <div class="modal-body">
      <div class="form-group">
        <label>Time</label>
        <div style="font-size:22px;font-weight:700;color:var(--accent)" id="bag-time">${now()}</div>
      </div>
      <div class="form-group">
        <label>Bag Color</label>
        <div class="chip-group" id="bag-color">
          ${BAG_COLORS.map(c => `<button class="chip" data-value="${c.name}">${c.name} <span style="font-weight:400;opacity:.7">(${c.dims})</span></button>`).join('')}
        </div>
        <div style="font-size:11px;color:var(--text-muted);margin-top:4px" id="bag-color-hint"></div>
      </div>
      <div class="form-group">
        <label>Photo <span style="font-weight:400;font-size:11px;color:var(--danger)">(required)</span></label>
        <div style="display:flex;align-items:center;gap:10px;margin-top:4px">
          <label for="bag-photo-input" class="btn btn-secondary" style="cursor:pointer;display:inline-flex;align-items:center;gap:5px;margin:0">
            📷 <span id="bag-photo-label">Take Photo</span>
          </label>
          <input type="file" id="bag-photo-input" accept="image/*" capture="environment" style="display:none">
          <img id="bag-photo-img" hidden style="width:64px;height:64px;object-fit:cover;border-radius:6px;border:1px solid var(--border)">
        </div>
        <div style="font-size:11px;color:var(--text-muted);margin-top:4px">The full bag where you left it</div>
      </div>
      <div class="form-row">
        <div class="form-group">
          <label>Weight <span style="font-weight:400;font-size:11px">(luggage scale)</span></label>
          <div style="display:flex;gap:6px;align-items:center">
            <input type="number" id="bag-weight" inputmode="decimal" min="0" step="0.1" placeholder="e.g. 12.5" style="flex:1;min-width:0">
            <div class="chip-group" id="bag-unit" style="flex-wrap:nowrap">
              <button class="chip${unit === 'lb' ? ' selected' : ''}" data-value="lb">lb</button>
              <button class="chip${unit === 'kg' ? ' selected' : ''}" data-value="kg">kg</button>
            </div>
          </div>
          <div style="font-size:13px;margin-top:4px;min-height:18px" id="bag-weight-hint"></div>
        </div>
        <div class="form-group">
          <label>Time on Bag <span style="font-weight:400;font-size:11px">(min)</span></label>
          <input type="number" id="bag-minutes" inputmode="numeric" min="0" step="1" value="${startMins}">
          <div style="font-size:11px;color:var(--text-muted);margin-top:4px">${startHint}</div>
        </div>
      </div>
      <div class="form-group">
        <label>Items Found for This Bag</label>
        <div class="tally-inputs">
          ${LITTER_ITEMS.map(i => i.brands ? `
            <div class="tally-input tally-input-brands">
              <span>${i.icon} ${i.label}</span>
              <div class="brand-inputs">
                ${i.brands.map(b => `<label>${b.short}<input type="number" inputmode="numeric" min="0" step="1" data-key="${i.key}" data-brand="${b.name}" value="${bag.brands[i.key]?.[b.name] || 0}"></label>`).join('')}
              </div>
            </div>` : `
            <label class="tally-input">
              <span>${i.icon} ${i.label}</span>
              <input type="number" inputmode="numeric" min="0" step="1" data-key="${i.key}" value="${bag.counts[i.key] || 0}">
            </label>`).join('')}
        </div>
        <label class="count-pad-estimate"><input type="checkbox" id="bag-estimate-flag"${bag.estimate ? ' checked' : ''}> Counts are an estimate (lost count)</label>
        <div id="bag-pile" hidden style="margin-top:8px">
          <div style="display:flex;align-items:center;gap:10px">
            <label for="bag-pile-input" class="btn btn-secondary" style="cursor:pointer;display:inline-flex;align-items:center;gap:5px;margin:0">
              📷 <span id="bag-pile-label">Pile photo</span>
            </label>
            <input type="file" id="bag-pile-input" accept="image/*" style="display:none">
            <img id="bag-pile-img" hidden style="width:64px;height:64px;object-fit:cover;border-radius:6px;border:1px solid var(--border)">
          </div>
          <div style="font-size:11px;color:var(--danger);margin-top:4px">Required with an estimate: the pile before you picked it up. The photo from + Count is used; change it here only if it is wrong.</div>
        </div>
      </div>
      <div class="form-group">
        <label>Location</label>
        <div class="gps-row">
          <input type="text" id="bag-location" placeholder="GPS detecting…">
          <button class="gps-btn" id="bag-gps">📍</button>
        </div>
        <div class="gps-hint" id="bag-gps-hint"></div>
      </div>
      <div class="form-group">
        <label>Drop Spot <span style="font-weight:400;font-size:11px">(where the bag went)</span></label>
        <div class="chip-group" id="bag-drop"></div>
        <input type="text" id="bag-drop-other" placeholder="e.g. BIA office" hidden style="margin-top:6px">
        <div class="gps-hint" id="bag-drop-hint">Finding the nearest bins…</div>
        <div class="bin-tools" id="bag-bin-tools"></div>
        <div id="bag-bin-edit" hidden></div>
      </div>
      <div class="form-group">
        <label>Notes <span style="font-weight:400;font-size:11px">(optional)</span></label>
        <input type="text" id="bag-notes" placeholder="e.g. corner of Barton + Wentworth">
      </div>
      <div class="btn-group">
        <button class="btn btn-primary" id="bag-submit">Log Bag Drop</button>
        <button class="btn btn-secondary" id="bag-cancel">Cancel</button>
      </div>
    </div>
  `;

  openModal(html, box => {
    box.querySelector('#bag-cancel').addEventListener('click', () => { clearBagDraft(); closeModal(); });

    // Drop spot: the 3 mapped bins nearest the phone, the home bin (admin
    // only: it is Haven's own bin, never shown to other logins), or Other.
    // The nearest bin is picked for you only when autoPickBin() says the
    // pick is safe. A tap always wins.
    const draft = loadBagDraft(bag.start);
    const dropGroup = box.querySelector('#bag-drop');
    const dropOther = box.querySelector('#bag-drop-other');
    const dropHint  = box.querySelector('#bag-drop-hint');
    initChips(dropGroup);
    let bins = null, here = null, hereAcc = null, dropTapped = Boolean(draft?.dropTapped);
    let wantDrop = draft?.drop || null; // a pick from the draft, set once its chip exists
    const drawDrops = () => {
      const keep = wantDrop || chipValue(dropGroup);
      // Only this side's bins on a Barton shift (side-track.js), both sides near a turnaround.
      // Crews drop bags only in the black City bins (Haven, 15 Dec 2026). A
      // bench or ad-unit bin that reports to HSR (bin 47, Victoria North) is
      // never a drop spot, so Bag Drop leaves it out. Full Bin still lists it.
      const { city, business } = binChoices(bins?.filter(b => b.reportTo !== 'HSR'), here);
      const near = [...city, ...business].sort((a, b) => a.m - b.m);
      const chips = near.map(b => ({ value: `pt:${b.id}`, text: `${b.label} · ${b.m} m` }));
      if (getRole() === 'admin') chips.push({ value: 'home', text: 'Home bin' });
      chips.push({ value: 'other', text: 'Other…' });
      dropGroup.innerHTML = chips.map(c => `<button class="chip" data-value="${esc(c.value)}">${esc(c.text)}</button>`).join('');
      let pick = keep && chips.some(c => c.value === keep) ? keep : null;
      if (pick === wantDrop) wantDrop = null;
      const auto = dropTapped ? {} : autoPickBin(city, hereAcc);
      if (auto.bin) pick = `pt:${auto.bin.id}`;
      if (pick) setChip(dropGroup, pick);
      dropOther.hidden = chipValue(dropGroup) !== 'other';
      drawBagTools();
      dropHint.textContent = !bins ? 'Finding the nearest bins…'
        : !here ? 'Nearest bins show after a GPS fix'
        : auto.bin ? 'Picked by GPS — tap another spot if the bag went somewhere else'
        : auto.why || '';
    };
    dropGroup.addEventListener('click', e => {
      if (!e.target.closest('.chip')) return;
      dropTapped = true;
      wantDrop = null;
      drawDrops();
    });
    const drawBagTools = binTools(box.querySelector('#bag-bin-tools'), box.querySelector('#bag-bin-edit'),
      () => ({ here, acc: hereAcc, picked: bins?.find(b => `pt:${b.id}` === chipValue(dropGroup)) || null }),
      async saved => {
        bins = await dropBins();
        wantDrop = `pt:${saved.id}`;
        dropTapped = true;
        drawDrops();
        keepDraft();
      });
    dropBins().then(b => { bins = b; drawDrops(); });
    box.querySelector('#bag-location').addEventListener('change', e => {
      const p = parseLatLng(e.target.value);
      if (p) { here = p; hereAcc = null; drawDrops(); } // a typed point is taken as exact
    });
    drawDrops();

    // Auto-GPS
    autoGPS(box, '#bag-location', '#bag-gps', '#bag-gps-hint', () => false, c => {
      const p = parseLatLng(coordsStr(c));
      if (p) { here = p; hereAcc = c.acc ?? null; drawDrops(); }
    });

    const colorGroup = box.querySelector('#bag-color');
    const colorHint  = box.querySelector('#bag-color-hint');
    initChips(colorGroup);
    colorGroup.addEventListener('click', () => {
      const val = chipValue(colorGroup);
      const c = BAG_COLORS.find(c => c.name === val);
      colorHint.textContent = c ? `Counts as ${c.factor} orange-equivalent bag${c.factor === 1 ? '' : 's'}` : '';
      showWeight(); // the minimum depends on the colour
    });

    const unitGroup = box.querySelector('#bag-unit');
    initChips(unitGroup);
    unitGroup.addEventListener('click', () => {
      unit = chipValue(unitGroup) || unit;
      try { localStorage.setItem(UNIT_KEY, unit); } catch {}
      showWeight();
    });

    const weightInput = box.querySelector('#bag-weight');
    const weightHint  = box.querySelector('#bag-weight-hint');
    const toKg = v => Math.round((unit === 'lb' ? v / LB_PER_KG : v) * 100) / 100;
    const toLb = v => (unit === 'lb' ? v : v * LB_PER_KG);
    // Both units while typing, so a wrong unit or a missed decimal shows at once
    const showWeight = () => {
      const v = parseFloat(weightInput.value);
      const odd = unusualWeight(toLb(v), chipValue(colorGroup));
      weightHint.textContent = v > 0 ? fmtWeight(toKg(v)) + (odd ? ' — check the decimal point' : '') : '';
      weightHint.style.color = odd ? 'var(--warning, #f39c12)' : 'var(--text-secondary)';
      weightHint.style.fontWeight = odd ? '700' : '400';
    };
    weightInput.addEventListener('input', showWeight);

    let photoBase64 = null;
    const photoInput = box.querySelector('#bag-photo-input');
    const photoImg   = box.querySelector('#bag-photo-img');
    photoInput.addEventListener('change', async () => {
      const file = photoInput.files[0];
      if (!file) return;
      try {
        const dataUrl = await shrinkPhoto(file);
        photoBase64 = dataUrl.split(',')[1];
        photoImg.src = dataUrl;
        photoImg.hidden = false;
        box.querySelector('#bag-photo-label').textContent = 'Retake';
        keepDraft();
      } catch { showToast('Could not read that photo — try again', 'error'); }
    });

    // Estimate = photo proof of the pile (Haven, 15 Dec 2026: "there needs to
    // be photographic proof why"). Saved as the bag's second photo in
    // image_urls (bag photo first). No camera-only lock: the pile is gone by
    // Bag Drop time, so the photo taken at the pile is picked from the library.
    let pileBase64 = loadPilePhoto(bag.start); // taken on the + Count step
    const estFlag  = box.querySelector('#bag-estimate-flag');
    const pileBox  = box.querySelector('#bag-pile');
    const pileImg  = box.querySelector('#bag-pile-img');
    const showPile = () => { pileBox.hidden = !estFlag.checked; };
    estFlag.addEventListener('change', showPile);
    showPile();
    if (pileBase64) {
      pileImg.src = `data:image/jpeg;base64,${pileBase64}`;
      pileImg.hidden = false;
      box.querySelector('#bag-pile-label').textContent = 'Change pile photo';
    }
    box.querySelector('#bag-pile-input').addEventListener('change', async e => {
      const file = e.target.files[0];
      if (!file) return;
      try {
        const dataUrl = await shrinkPhoto(file);
        pileBase64 = dataUrl.split(',')[1];
        pileImg.src = dataUrl;
        pileImg.hidden = false;
        box.querySelector('#bag-pile-label').textContent = 'Change pile photo';
        keepDraft();
      } catch { showToast('Could not read that photo — try again', 'error'); }
    });

    // Draft: put back what was typed before a reload, then keep it current
    const notesInput = box.querySelector('#bag-notes');
    const itemInputs = [...box.querySelectorAll('.tally-input input')];
    const keepDraft = () => saveBagDraft({
      bagStart: bag.start || null, at: Date.now(),
      color: chipValue(colorGroup), weight: weightInput.value, unit,
      drop: chipValue(dropGroup), dropTapped, dropOther: dropOther.value,
      notes: notesInput.value, items: itemInputs.map(i => i.value),
      photo: photoBase64, pile: pileBase64, estimate: estFlag.checked,
    });
    if (draft) {
      if (draft.color) { setChip(colorGroup, draft.color); colorGroup.dispatchEvent(new Event('click')); }
      if (draft.unit && draft.unit !== unit) { unit = draft.unit; setChip(unitGroup, unit); }
      weightInput.value = draft.weight || '';
      dropOther.value = draft.dropOther || '';
      notesInput.value = draft.notes || '';
      if (draft.items?.length === itemInputs.length) itemInputs.forEach((inp, i) => { inp.value = draft.items[i]; });
      if (draft.photo) {
        photoBase64 = draft.photo;
        photoImg.src = `data:image/jpeg;base64,${draft.photo}`;
        photoImg.hidden = false;
        box.querySelector('#bag-photo-label').textContent = 'Retake';
      }
      // An estimate set on + Count after the draft was kept still wins
      if (draft.estimate != null) { estFlag.checked = draft.estimate || !!bag.estimate; showPile(); }
      if (draft.pile) {
        pileBase64 = draft.pile;
        pileImg.src = `data:image/jpeg;base64,${draft.pile}`;
        pileImg.hidden = false;
        box.querySelector('#bag-pile-label').textContent = 'Change pile photo';
      }
      showWeight();
      drawDrops();
      showToast('Bag form restored — check it before you save');
    }
    box.addEventListener('input', keepDraft);
    box.addEventListener('click', () => setTimeout(keepDraft, 0)); // after the chip handlers

    box.querySelector('#bag-submit').addEventListener('click', async () => {
      const color = chipValue(colorGroup);
      if (!color) { showToast('Select a bag color'); return; }
      if (!photoBase64) { showToast('A photo is required — no photo, no bag', 'error'); return; }

      // A half-typed or unreadable number reads as blank, and would save with no weight
      if (weightInput.validity.badInput) { showToast('Weight is not a number — check it', 'error'); weightInput.focus(); return; }
      const weightRaw = parseFloat(weightInput.value);
      // Weight is required (v3 design decision 1, Haven 4 Dec 2026). A blank
      // weight used to save silently: bags 280 and 281 lost theirs that way.
      if (!weightInput.value.trim()) { showToast('Weigh the bag — weight is required', 'error'); weightInput.focus(); return; }
      if (!(weightRaw > 0)) { showToast('Weight must be more than 0', 'error'); weightInput.focus(); return; }
      const weightKg  = weightRaw > 0 ? toKg(weightRaw) : null;
      const lb = toLb(weightRaw);
      if (unusualWeight(lb, color) && !confirm(`You typed ${weightRaw} ${unit}. That is ${fmtWeight(weightKg)}, ${lb > ASK_OVER_LB ? 'over 25 lb' : 'under 1 kg'}.

Check the decimal point. Save this weight?`)) {
        weightInput.focus();
        return;
      }
      const minsRaw   = parseFloat(box.querySelector('#bag-minutes').value);
      const minutes   = minsRaw > 0 ? Math.round(minsRaw) : null;

      const drop = chipValue(dropGroup);
      const dropText = dropOther.value.trim();
      if (drop === 'other' && !dropText) { showToast('Type where the bag went, or pick a bin', 'error'); dropOther.focus(); return; }

      const counts = {};
      const brands = {};
      box.querySelectorAll('.tally-input input').forEach(inp => {
        const n = Math.max(0, parseInt(inp.value) || 0);
        const { key, brand } = inp.dataset;
        counts[key] = (counts[key] || 0) + n; // branded items: total = sum of brands
        if (brand) (brands[key] ||= {})[brand] = n;
      });
      counts.brands = brands;
      const itemTotal = countItems(counts);
      const estimate = itemTotal > 0 && estFlag.checked;
      if (estimate && !pileBase64) { showToast('An estimate needs a pile photo — add it, or untick the estimate', 'error'); pileBox.scrollIntoView({ block: 'center' }); return; }
      if (estimate) counts.estimate = true; // reports and posts say "about" for this bag

      // Human-readable summary in notes, so the data survives even if the
      // waste columns haven't been migrated yet (see schema.sql)
      const summary = [`${color} bag`];
      if (weightRaw > 0) summary.push(`${weightRaw} ${unit}`);
      if (minutes) summary.push(`${minutes} min`);
      if (itemTotal) summary.push(LITTER_ITEMS.filter(i => counts[i.key]).map(i => `${i.label} ×${counts[i.key]}${i.brands ? ` (${i.brands.filter(x => brands[i.key]?.[x.name]).map(x => `${x.short} ${brands[i.key][x.name]}`).join(', ')})` : ''}`).join(', '));
      if (estimate) summary.push('counts estimated');

      if (!claimLog('bag_drop')) { showToast('A bag was logged under 30 seconds ago — not saved twice', 'error'); return; }

      const submitBtn = box.querySelector('#bag-submit');
      submitBtn.disabled = true;

      const today = localDateStr();
      const userNotes = box.querySelector('#bag-notes').value.trim();
      const row = {
        type: 'bag_drop',
        logged_at: new Date().toISOString(),
        date: today,
        location: box.querySelector('#bag-location').value.trim() || null,
        bag_color: color,
        bag_weight_kg: weightKg,
        bag_minutes: minutes,
        item_counts: itemTotal ? counts : null,
        image_url: null, // filled in by the outbox after the photo uploads
        notes: summary.join(' · ') + (userNotes ? ` — ${userNotes}` : ''),
        drop_point_id: drop?.startsWith('pt:') ? +drop.slice(3) : null,
        drop_spot: drop === 'home' ? 'Home bin' : drop === 'other' ? dropText : null,
      };
      // Offline mode: the bag (photo included) is kept on the phone first, then
      // uploaded. It is safe the moment this returns, signal or not.
      try {
        await enqueue('bag', { row }, estimate && pileBase64 ? [photoBase64, pileBase64] : [photoBase64]);
      } catch {
        showToast('Could not keep the bag on this phone — try again', 'error');
        releaseLog('bag_drop');
        submitBtn.disabled = false;
        return;
      }
      clearBagDraft();
      clearPilePhoto();
      startNewBag(); // the next bag starts now; the queued row holds this tally
      refreshBagCard(); // counters back to 0 on screen
      closeModal();
      showToast(`✓ Bag drop kept (${color}${weightRaw > 0 ? `, ${weightRaw} ${unit}` : ''}) — uploading…`);
      flushOutbox();
    });
  });
}

// ── Full bin modal ───────────────────────────────────────────────────────────

function openBinModal(root) {
  const html = `
    <div class="modal-header">
      <h2>🚮 Full Bin</h2>
      <button class="modal-close">✕</button>
    </div>
    <div class="modal-body">
      <div class="form-group">
        <label>Time</label>
        <div style="font-size:22px;font-weight:700;color:var(--accent)">${now()}</div>
      </div>
      <div class="form-group">
        <label>How Full</label>
        <div class="chip-group" id="bin-fill">
          ${FILL_LEVELS.map(f => `<button class="chip" data-value="${f}">${f}</button>`).join('')}
        </div>
      </div>
      <div class="form-group">
        <label>Which Bin</label>
        <div class="chip-group" id="bin-spot"></div>
        <div class="gps-hint" id="bin-spot-hint">Finding the nearest bins…</div>
        <div class="gps-hint" id="bin-report-to"></div>
        <div class="bin-tools" id="bin-bin-tools"></div>
        <div id="bin-bin-edit" hidden></div>
      </div>
      <div class="form-group">
        <label>Container</label>
        <div class="chip-group" id="bin-type">
          ${CONTAINER_TYPES.map((t, i) => `<button class="chip${i === 0 ? ' selected' : ''}" data-value="${t}">${t}</button>`).join('')}
        </div>
      </div>
      <div class="form-group">
        <label>Location</label>
        <div class="gps-row">
          <input type="text" id="bin-location" placeholder="GPS detecting…">
          <button class="gps-btn" id="bin-gps">📍</button>
        </div>
        <div class="gps-hint" id="bin-gps-hint"></div>
      </div>
      <div class="form-group">
        <label>Notes <span style="font-weight:400;font-size:11px">(optional)</span></label>
        <input type="text" id="bin-notes" placeholder="e.g. bin at Barton + Sherman, bags piled beside it">
      </div>
      <div class="btn-group">
        <button class="btn btn-primary" id="bin-submit">Log Full Bin</button>
        <button class="btn btn-secondary" id="bin-cancel">Cancel</button>
      </div>
    </div>
  `;

  openModal(html, box => {
    box.querySelector('#bin-cancel').addEventListener('click', closeModal);
    initChips(box.querySelector('#bin-fill'));
    const typeGroup = box.querySelector('#bin-type');
    initChips(typeGroup);

    // Which bin (4 Dec 2026): the same nearest-bin chips as Bag Drop, so a
    // full bin links to its mapped bin (drop_point_id) and counts per bin are
    // possible. No Home bin here: it is a bag drop spot, not a bin HSC reports.
    // A mapped bin sets Container from its kind; a later Container tap wins.
    const spotGroup = box.querySelector('#bin-spot');
    const spotHint  = box.querySelector('#bin-spot-hint');
    const reportHint = box.querySelector('#bin-report-to');
    initChips(spotGroup);
    let bins = null, here = null, hereAcc = null, spotTapped = false, typeTapped = false;
    const drawSpots = () => {
      const keep = chipValue(spotGroup);
      const { city, business } = binChoices(bins, here);
      const near = [...city, ...business].sort((a, b) => a.m - b.m);
      const chips = near.map(b => ({ value: `pt:${b.id}`, text: `${b.label} · ${b.m} m` }));
      chips.push({ value: 'other', text: 'Not a mapped bin' });
      spotGroup.innerHTML = chips.map(c => `<button class="chip" data-value="${esc(c.value)}">${esc(c.text)}</button>`).join('');
      let pick = keep && chips.some(c => c.value === keep) ? keep : null;
      const auto = spotTapped ? {} : autoPickBin(city, hereAcc);
      if (auto.bin) pick = `pt:${auto.bin.id}`;
      if (pick) setChip(spotGroup, pick);
      const bin = bins?.find(b => `pt:${b.id}` === chipValue(spotGroup));
      if (bin && !typeTapped && CONTAINER_TYPES.includes(bin.kind)) setChip(typeGroup, bin.kind);
      reportHint.textContent = bin?.reportTo ? REPORT_TO[bin.reportTo] || '' : '';
      reportHint.style.fontWeight = bin?.reportTo === 'HSR' ? '700' : '400';
      drawBinTools();
      spotHint.textContent = !bins ? 'Finding the nearest bins…'
        : !here ? 'Nearest bins show after a GPS fix'
        : auto.bin ? 'Picked by GPS — tap another bin if this is not the one'
        : auto.why || '';
    };
    spotGroup.addEventListener('click', e => {
      if (!e.target.closest('.chip')) return;
      spotTapped = true;
      drawSpots();
    });
    typeGroup.addEventListener('click', e => { if (e.target.closest('.chip')) typeTapped = true; });
    const drawBinTools = binTools(box.querySelector('#bin-bin-tools'), box.querySelector('#bin-bin-edit'),
      () => ({ here, acc: hereAcc, picked: bins?.find(b => `pt:${b.id}` === chipValue(spotGroup)) || null }),
      async saved => {
        bins = await dropBins();
        spotTapped = true;
        drawSpots();
        setChip(spotGroup, `pt:${saved.id}`);
        drawSpots();
      });
    dropBins().then(b => { bins = b; drawSpots(); });
    box.querySelector('#bin-location').addEventListener('change', e => {
      const p = parseLatLng(e.target.value);
      if (p) { here = p; hereAcc = null; drawSpots(); } // a typed point is taken as exact
    });
    drawSpots();

    autoGPS(box, '#bin-location', '#bin-gps', '#bin-gps-hint', () => false, c => {
      const p = parseLatLng(coordsStr(c));
      if (p) { here = p; hereAcc = c.acc ?? null; drawSpots(); }
    });

    box.querySelector('#bin-submit').addEventListener('click', async () => {
      // No default: with Full pre-selected, a skipped choice was saved as Full
      const fill = chipValue(box.querySelector('#bin-fill'));
      if (!fill) { showToast('Select how full — Full or Overflowing'); return; }

      const submitBtn = box.querySelector('#bin-submit');
      submitBtn.disabled = true;

      const container = chipValue(box.querySelector('#bin-type')) || CONTAINER_TYPES[0];
      const userNotes = box.querySelector('#bin-notes').value.trim();
      const today = localDateStr();
      const row = {
        type: 'bin_full',
        logged_at: new Date().toISOString(),
        date: today,
        location: box.querySelector('#bin-location').value.trim() || null,
        fill_level: fill,
        container_type: container,
        drop_point_id: chipValue(spotGroup)?.startsWith('pt:') ? +chipValue(spotGroup).slice(3) : null,
        notes: `${fill} ${container.toLowerCase()}` + (userNotes ? ` — ${userNotes}` : ''),
      };
      const key = `bin_full|${row.location}|${row.notes}`;
      if (!claimLog(key)) { showToast('This bin was logged under 30 seconds ago — not saved twice', 'error'); submitBtn.disabled = false; return; }
      try {
        await enqueue('bin', { row });
      } catch {
        showToast('Could not keep the bin on this phone — try again', 'error');
        releaseLog(key);
        submitBtn.disabled = false;
        return;
      }
      closeModal();
      showToast(`✓ ${fill} bin kept — uploading…`);
      flushOutbox();
    });
  });
}

// ── Graffiti modal ───────────────────────────────────────────────────────────

async function openGraffitiModal(root) {
  const props = await loadProperties();

  const html = `
    <div class="modal-header">
      <h2>🚨 Graffiti Spotted</h2>
      <button class="modal-close">✕</button>
    </div>
    <div class="modal-body">
      <div class="form-group">
        <label>Time</label>
        <div style="font-size:22px;font-weight:700;color:var(--accent)">${now()}</div>
      </div>
      <div class="form-group">
        <label>Location (GPS)</label>
        <div class="gps-row">
          <input type="text" id="g-location" placeholder="GPS detecting…">
          <button class="gps-btn" id="g-gps">📍</button>
        </div>
        <div class="gps-hint" id="g-gps-hint"></div>
      </div>
      <div class="form-group">
        <label>Nearest Property <span style="font-weight:400;font-size:11px">(optional)</span></label>
        <div class="autocomplete-wrap">
          <input type="search" id="g-prop-search" placeholder="Search name or address…" autocomplete="off">
          <div class="autocomplete-dropdown" id="g-prop-dd" hidden></div>
        </div>
        <div class="selected-pill" id="g-prop-selected" hidden>
          <span id="g-prop-label"></span>
          <button class="pill-clear" id="g-prop-clear">✕</button>
        </div>
      </div>
      <div class="form-group">
        <label>Owner</label>
        <div class="chip-group" id="g-owner">
          ${G_OWNERS.map(o => `<button class="chip" data-value="${o.value}">${o.label}</button>`).join('')}
        </div>
      </div>
      <div class="form-group" id="g-alectra" hidden>
        <label>Pole / transformer number</label>
        <input type="text" id="g-asset" placeholder="e.g. P12229" autocapitalize="characters" autocomplete="off">
        <div class="gps-hint" id="g-asset-hint">1 letter and 5 to 7 digits, on the tag on the box or pole.</div>
      </div>
      <div class="form-group">
        <label>Surface</label>
        <div class="chip-group" id="g-surface">
          ${SURFACES.map(s => `<button class="chip" data-value="${s}">${s}</button>`).join('')}
        </div>
      </div>
      <div class="form-group">
        <label>Severity</label>
        <div class="chip-group" id="g-severity">
          ${SEVERITIES.map(s => `<button class="chip" data-value="${s}">${s}</button>`).join('')}
        </div>
      </div>
      <div class="form-group">
        <label>Notes <span style="font-weight:400;font-size:11px">(optional)</span></label>
        <input type="text" id="g-notes" placeholder="e.g. red spray paint, side wall">
      </div>
      <div class="form-group">
        <label>Photos <span id="g-photo-need" style="font-weight:400;font-size:11px">(optional, up to ${G_MAX_PHOTOS})</span></label>
        <div id="g-photo-area" style="display:flex;align-items:center;gap:10px;margin-top:4px;flex-wrap:wrap">
          <label for="g-photo-input" id="g-photo-add" class="btn btn-secondary btn-sm" style="cursor:pointer;display:inline-flex;align-items:center;gap:5px">
            📷 Add Photo
          </label>
          <input type="file" id="g-photo-input" accept="image/*" capture="environment" style="display:none">
          <div id="g-photo-thumbs" style="display:flex;gap:10px"></div>
        </div>
      </div>
      <div class="btn-group">
        <button class="btn btn-primary" id="g-submit">Log Graffiti</button>
        <button class="btn btn-secondary" id="g-cancel">Cancel</button>
      </div>
    </div>
  `;

  openModal(html, box => {
    box.querySelector('#g-cancel').addEventListener('click', closeModal);
    initChips(box.querySelector('#g-surface'));
    initChips(box.querySelector('#g-severity'));
    let gpsFromPhoto = false; // the photo's GPS is where the graffiti is
    const locInput = box.querySelector('#g-location');
    locInput.addEventListener('input', () => { gpsFromPhoto = false; });
    box.querySelector('#g-gps').addEventListener('click', () => { gpsFromPhoto = false; });
    // Both sources are saved: location is the one used, device_location and
    // photo_location keep the phone's fix and each photo's own GPS.
    let deviceFix = null;
    autoGPS(box, '#g-location', '#g-gps', '#g-gps-hint', () => gpsFromPhoto,
      c => { deviceFix = `${coordsStr(c)} (±${c.acc} m)`; });

    // Owner: Alectra shows the number field and makes a photo required
    const ownerGroup = box.querySelector('#g-owner');
    initChips(ownerGroup);
    const isAlectra = () => chipValue(ownerGroup) === ALECTRA_OWNER;
    const photoNeed = () => isAlectra()
      ? `(required: Alectra prefers 2, 1 is accepted; up to ${G_MAX_PHOTOS})`
      : `(optional, up to ${G_MAX_PHOTOS})`;
    ownerGroup.addEventListener('click', () => {
      box.querySelector('#g-alectra').hidden = !isAlectra();
      box.querySelector('#g-photo-need').textContent = photoNeed();
    });
    const assetInput = box.querySelector('#g-asset');
    const assetHint  = box.querySelector('#g-asset-hint');
    assetInput.addEventListener('input', () => {
      assetInput.value = assetInput.value.toUpperCase().replace(/\s+/g, '');
      const v = assetInput.value;
      assetHint.style.color = v && !ASSET_RE.test(v) ? 'var(--warning)' : '';
      assetHint.textContent = v && !ASSET_RE.test(v)
        ? 'Not the usual format (1 letter + 5–7 digits). Check it; it still saves.'
        : '1 letter and 5 to 7 digits, on the tag on the box or pole.';
    });

    // Photos: shrunk to ≤1600px JPEG, like bag photos
    const photos = [];    // base64 JPEGs, in the order taken
    const photoGPS = [];  // same order: { lat, lng, taken } from EXIF, or null
    const photoInput = box.querySelector('#g-photo-input');
    const thumbs     = box.querySelector('#g-photo-thumbs');
    const drawThumbs = () => {
      thumbs.innerHTML = photos.map((b64, i) => `
        <div style="position:relative;width:64px;height:64px;flex-shrink:0">
          <img src="data:image/jpeg;base64,${b64}" style="width:64px;height:64px;object-fit:cover;border-radius:6px;border:1px solid var(--border)">
          <button data-i="${i}" style="position:absolute;top:-6px;right:-6px;background:var(--danger);border:none;color:#fff;width:18px;height:18px;border-radius:50%;cursor:pointer;font-size:11px;display:flex;align-items:center;justify-content:center;padding:0">✕</button>
        </div>`).join('');
      box.querySelector('#g-photo-add').style.display = photos.length >= G_MAX_PHOTOS ? 'none' : '';
    };
    thumbs.addEventListener('click', e => {
      const btn = e.target.closest('button[data-i]');
      if (!btn) return;
      photos.splice(Number(btn.dataset.i), 1);
      photoGPS.splice(Number(btn.dataset.i), 1);
      drawThumbs();
    });
    photoInput.addEventListener('change', async () => {
      const file = photoInput.files[0];
      photoInput.value = '';
      if (!file || photos.length >= G_MAX_PHOTOS) return;
      try {
        // EXIF first: the shrunk copy has none
        const meta = await readPhotoMeta(file).catch(() => ({}));
        photos.push((await shrinkPhoto(file)).split(',')[1]);
        photoGPS.push(meta.gps ? { lat: meta.gps.lat, lng: meta.gps.lon, taken: meta.taken || null } : null);
        drawThumbs();
        if (meta.gps && !gpsFromPhoto) {
          locInput.value = coordsStr({ lat: meta.gps.lat, lng: meta.gps.lon });
          gpsFromPhoto = true;
          box.querySelector('#g-gps-hint').textContent = 'From the photo’s GPS';
        } else if (!meta.gps && photos.length === 1) {
          box.querySelector('#g-gps-hint').textContent += ' · Photo has no GPS (iOS can drop it) — using the phone’s';
        }
      } catch { showToast('Could not read that photo — try again', 'error'); }
    });

    // Property autocomplete
    let selectedProp = null;
    const search = box.querySelector('#g-prop-search');
    const dd = box.querySelector('#g-prop-dd');
    const pill = box.querySelector('#g-prop-selected');
    const pillLabel = box.querySelector('#g-prop-label');

    search.addEventListener('input', () => {
      const q = search.value.toLowerCase().trim();
      if (!q) { dd.hidden = true; return; }
      const matches = props.filter(p =>
        p.name?.toLowerCase().includes(q) || p.address?.toLowerCase().includes(q)
      ).slice(0, 6);
      if (!matches.length) { dd.hidden = true; return; }
      dd.innerHTML = matches.map(p => `
        <div class="ac-item" data-id="${p.id}" data-name="${esc(p.name)}" data-addr="${esc(p.address)}">
          ${esc(p.name || '(No name)')}
          <div class="ac-sub">${esc(p.address)}</div>
        </div>
      `).join('');
      dd.hidden = false;
    });

    dd.addEventListener('click', e => {
      const item = e.target.closest('.ac-item');
      if (!item) return;
      selectedProp = { id: item.dataset.id, name: item.dataset.name, address: item.dataset.addr };
      search.value = '';
      dd.hidden = true;
      pillLabel.textContent = selectedProp.name || selectedProp.address;
      pill.hidden = false;
    });

    box.querySelector('#g-prop-clear').addEventListener('click', () => {
      selectedProp = null;
      pill.hidden = true;
    });

    box.querySelector('#g-submit').addEventListener('click', async () => {
      const submitBtn = box.querySelector('#g-submit');
      const alectra = isAlectra();
      if (alectra && !photos.length) { showToast('Alectra needs a photo — 2 if you can', 'error'); return; }
      submitBtn.disabled = true;
      const owner = chipValue(ownerGroup) || 'Unknown';

      const today = localDateStr();
      const row = {
        type: 'graffiti',
        logged_at: new Date().toISOString(),
        date: today,
        location: box.querySelector('#g-location').value.trim() || null,
        property_id: selectedProp?.id || null,
        property_name: selectedProp?.name || null,
        surface_type: chipValue(box.querySelector('#g-surface')),
        severity: chipValue(box.querySelector('#g-severity')),
        notes: box.querySelector('#g-notes').value.trim() || null,
        // image_url, image_urls and photo_location are filled in by the outbox
        // once the photos upload (photo_location[i] belongs to image_urls[i])
        device_location: deviceFix,
        owner,
        asset_number: alectra ? (assetInput.value || null) : null,
        status: 'Pending',
      };
      // Also written to graffiti_log for management tracking (image_link added by the outbox)
      const log = {
        timestamp:    `${today} 00:00:00`,
        location:     row.location || '',
        gps:          row.location || null,
        status:       'Pending',
        surface_type: row.surface_type || null,
        owner,
        notes:        [row.asset_number, row.notes].filter(Boolean).join(' · ') || null,
      };
      // Offline mode: kept on the phone with its photos, then uploaded. A photo
      // that fails to upload is retried, never dropped (Alectra needs them all).
      try {
        await enqueue('graffiti', { row, log, photoGPS: [...photoGPS] }, [...photos]);
      } catch {
        showToast('Could not keep the graffiti on this phone — try again', 'error');
        submitBtn.disabled = false;
        return;
      }
      closeModal();
      showToast('✓ Graffiti kept — uploading…');
      flushOutbox();
    });
  });
}

// ── Removal modal ────────────────────────────────────────────────────────────
// One row in graffiti_removals per cleaning (Haven, 26 Nov + 3 Dec 2026): date,
// business or property, method, minutes, after photo. A removal can name a
// logged spot (graffiti_log), which is then set to "HSC Cleaned", or none,
// for a tag cleaned without being logged first. Nadine's two questions (how
// many removals, how many businesses) are counted from this table.

export const REMOVAL_METHODS = ['Wipes', 'Gobbler', 'Paint-over'];
const R_MAX_PHOTOS = 4;
const OPEN_SPOT = s => !['HSC Cleaned', 'Complete', 'Resolved by Business'].includes(s.status);

function parseLatLng(s) {
  const m = String(s || '').match(/(-?\d+\.\d+)\s*,\s*(-?\d+\.\d+)/);
  return m ? { lat: +m[1], lng: +m[2] } : null;
}
function metresBetween(a, b) {
  const R = 6371000, rad = x => x * Math.PI / 180;
  const dLat = rad(b.lat - a.lat), dLng = rad(b.lng - a.lng);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

// Bag drop spots: the mapped trash bins in street_points (Oct 2026 survey).
// Point 2 duplicates point 5, and cardboard bins take no bags. A City bin is
// named by its nearest surveyed place; a business bin by its business.
// The finished list is kept on the phone for 12 hours (4 Dec 2026): each
// Field page load used to download street_points and then street_survey in
// 23 requests, and an iOS page reload repeats that (5 reloads on 4 Dec).
// A changed bin (moved, added) shows on the phone within 12 hours. With no
// signal an older copy is used rather than none.
// Key v2 (v2.36.0): bins now carry a saved name, so phones fetch again at once.
const DROP_BINS_KEY = 'hsc2_drop_bins_v2';
const DROP_BINS_TTL = 12 * 3600_000;
// After a bin is added or fixed on this phone: fetch the list again now.
function forgetDropBins() {
  dropBinsCache = null;
  try { localStorage.removeItem(DROP_BINS_KEY); } catch {}
}
let dropBinsCache = null;
function dropBins() {
  dropBinsCache ||= (async () => {
    let kept = null;
    try { kept = JSON.parse(localStorage.getItem(DROP_BINS_KEY)); } catch {}
    if (kept?.bins?.length && Date.now() - kept.at < DROP_BINS_TTL) return kept.bins;
    const bins = await fetchDropBins();
    if (bins) { try { localStorage.setItem(DROP_BINS_KEY, JSON.stringify({ at: Date.now(), bins })); } catch {} return bins; }
    dropBinsCache = null; // try the server again next time
    return kept?.bins || [];
  })();
  return dropBinsCache;
}

async function fetchDropBins() {
  const { data, error } = await select('street_points');
  if (error) return null;
  const rows = (data || []).filter(p => (p.kind === 'City litter bin' || p.kind === 'Business bin')
    && p.lat != null && p.lng != null && p.id !== 2 && p.bin_type !== 'Cardboard');
  // Saved names (v2.36.0, 15 Dec 2026): Haven named every bin "Street /
  // Business", street first, because businesses open and close and streets
  // stay. A bin in front of a home takes the bus stop (HSR), never the home.
  // A bin with no saved name keeps the old "Bin near ..." label.
  const bins = await Promise.all(rows.map(async p => {
    const base = { id: p.id, kind: p.kind, lat: p.lat, lng: p.lng, name: p.name || null, reportTo: p.report_to || null };
    if (p.name) return { ...base, label: p.name };
    if (p.kind === 'Business bin') return { ...base, label: `${p.business || 'Business'} bin` };
    const near = await nearestAddress(p.lat, p.lng);
    return { ...base, label: near ? `Bin near ${near.name || near.label}` : `Bin #${p.id}` };
  }));
  // Corner tags (4 Dec 2026): an intersection can have a bin on each corner
  // (Barton and Birch has 4), and two of them can share a nearest address.
  // Each City bin with other City bins within 50 m gets N/S and E/W from
  // where it sits against the middle of that group, e.g. "(NE)". An axis
  // with under 4 m between bin and middle gets no letter.
  const city = bins.filter(b => b.kind === 'City litter bin');
  for (const b of city) {
    if (b.name) continue; // a saved name already says which corner
    const group = city.filter(o => metresBetween(b, o) <= 50);
    if (group.length < 2) continue;
    const mid = { lat: group.reduce((s, o) => s + o.lat, 0) / group.length,
                  lng: group.reduce((s, o) => s + o.lng, 0) / group.length };
    const { x, y } = streetGridOffset(mid, b);
    const tag = (y > 4 ? 'N' : y < -4 ? 'S' : '') + (x > 4 ? 'E' : x < -4 ? 'W' : '');
    if (tag) b.label += ` (${tag})`;
  }
  return bins;
}

// Metres east (x) and north (y) of `to` from `from`, along the street grid,
// not true north. The lower-city grid (Barton St E) is turned about 21° from
// true north: measured from the surveyed bins 37 and 39 on the south side of
// Barton at Birch (4 Dec 2026). So "N" means the north side of Barton.
const GRID_TURN = 21 * Math.PI / 180;
function streetGridOffset(from, to) {
  const dy = (to.lat - from.lat) * 111195;
  const dx = (to.lng - from.lng) * 111195 * Math.cos(from.lat * Math.PI / 180);
  return { x: dx * Math.cos(GRID_TURN) - dy * Math.sin(GRID_TURN),
           y: dx * Math.sin(GRID_TURN) + dy * Math.cos(GRID_TURN) };
}

// The bins to offer at a GPS point (v2.36.0): the 3 nearest City bins (only
// this side of Barton on a Barton shift), then every business bin within
// 60 m. Business bins are rolling dumpsters that move (West Side Beef rolls
// them out for the truck), so GPS never picks one: they are only offered,
// by name. `city` alone goes to autoPickBin().
const BUSINESS_NEAR_M = 60;
function binChoices(bins, here) {
  if (!bins || !here) return { city: [], business: [] };
  const withM = binsForSide(bins).map(b => ({ ...b, m: Math.round(metresBetween(here, b)) })).sort((a, b) => a.m - b.m);
  return {
    city: withM.filter(b => b.kind !== 'Business bin').slice(0, 3),
    business: withM.filter(b => b.kind === 'Business bin' && b.m <= BUSINESS_NEAR_M),
  };
}

// Who takes a full-bin report. A bus stop bin (bench or ad unit) goes to HSR,
// not 311 (Haven, 15 Dec 2026). 311 is 905-546-2489, or the City portal link
// on the Home page.
const REPORT_TO = {
  '311': 'Report full to 311 (or the City portal on Home)',
  HSR: 'Report full to HSR: 905-528-4200, not 311',
};

// Add a bin here / Fix this bin (v2.36.0). The map had 8 bins missing on
// 15 Dec 2026 and one placed inside a building, all found by hand afterwards.
// Now the person standing at the bin fixes the map: a position taken on the
// spot beats City, OSM and Google positions, which were wrong at Wellington.
// Any field login can do this (street_points RLS lets the field role add and
// change rows). It needs signal: the new bin's id is linked to the record.
// tools: the button row; panel: the hidden form below it.
// get(): { here, acc, picked } now. onSaved(bin): after a save, with the bin.
function binTools(tools, panel, get, onSaved) {
  const draw = () => {
    const { picked } = get();
    tools.innerHTML = `<button type="button" class="btn btn-secondary btn-sm" data-act="add">＋ Add a bin here</button>`
      + (picked ? ` <button type="button" class="btn btn-secondary btn-sm" data-act="fix">✏️ Fix this bin</button>` : '');
  };
  tools.addEventListener('click', e => {
    const act = e.target.closest('[data-act]')?.dataset.act;
    if (!act) return;
    const { here, acc, picked } = get();
    if (act === 'add' && !here) { showToast('Wait for a GPS fix, then add the bin', 'error'); return; }
    openForm(act === 'fix' ? picked : null, here, acc);
  });

  const openForm = (bin, here, acc) => {
    const kind = bin?.kind || 'City litter bin';
    panel.innerHTML = `
      <div class="bin-edit-box">
        <div class="form-group">
          <label>${bin ? `Fix bin #${bin.id}` : 'New bin, at your GPS position'}</label>
          <input type="text" id="be-name" maxlength="60" value="${esc(bin?.name || '')}" placeholder="Street / Business, e.g. Emerald / Eldercamp">
          <div class="gps-hint">Street first. A bin in front of a home: use the bus stop (HSR), never the home or the person.</div>
        </div>
        <div class="form-group">
          <label>Kind</label>
          <div class="chip-group" id="be-kind">
            ${['City litter bin', 'Business bin'].map(k => `<button type="button" class="chip${k === kind ? ' selected' : ''}" data-value="${k}">${k}</button>`).join('')}
          </div>
        </div>
        <div class="form-group" id="be-report-wrap">
          <label>Report full to</label>
          <div class="chip-group" id="be-report">
            <button type="button" class="chip${bin?.reportTo !== 'HSR' ? ' selected' : ''}" data-value="311">311</button>
            <button type="button" class="chip${bin?.reportTo === 'HSR' ? ' selected' : ''}" data-value="HSR">HSR (bench or ad unit bin, like Victoria North)</button>
          </div>
        </div>
        ${bin ? `<label class="be-move"><input type="checkbox" id="be-move"${here ? '' : ' disabled'}> Move it to where I am now${here ? (acc != null ? ` (±${Math.round(acc)} m)` : '') : ' (no GPS fix yet)'}</label>` : ''}
        <div class="btn-group">
          <button type="button" class="btn btn-primary btn-sm" id="be-save">Save bin</button>
          <button type="button" class="btn btn-secondary btn-sm" id="be-cancel">Cancel</button>
        </div>
      </div>`;
    panel.hidden = false;
    const kindGroup = panel.querySelector('#be-kind');
    const reportGroup = panel.querySelector('#be-report');
    initChips(kindGroup);
    initChips(reportGroup);
    const showReport = () => { panel.querySelector('#be-report-wrap').hidden = chipValue(kindGroup) === 'Business bin'; };
    kindGroup.addEventListener('click', showReport);
    showReport();
    panel.querySelector('#be-cancel').addEventListener('click', () => { panel.hidden = true; panel.innerHTML = ''; });
    panel.querySelector('#be-save').addEventListener('click', async () => {
      const name = panel.querySelector('#be-name').value.trim().replace(/\s*\/\s*/g, ' / ');
      if (!name) { showToast('Give the bin a name: Street / Business', 'error'); return; }
      const k = chipValue(kindGroup) || 'City litter bin';
      const reportTo = k === 'Business bin' ? null : (chipValue(reportGroup) || '311');
      const move = bin && panel.querySelector('#be-move')?.checked;
      const now = get();
      if ((!bin || move) && now.acc != null && now.acc > 25
        && !confirm(`GPS is unsure (±${Math.round(now.acc)} m). Save the bin at this position anyway?`)) return;
      const btn = panel.querySelector('#be-save');
      btn.disabled = true;
      const business = k === 'Business bin' ? (name.split(' / ').pop() || null) : null;
      let saved = null, error = null;
      if (bin) {
        const changes = { name, kind: k, report_to: reportTo, business };
        if (move) Object.assign(changes, { lat: now.here.lat, lng: now.here.lng, gps_acc: now.acc != null ? Math.round(now.acc) : null });
        ({ error } = await update('street_points', { id: bin.id }, changes, { stamp: false }));
        if (!error) saved = { ...bin, ...changes, reportTo };
      } else {
        const row = { round: 'field', kind: k, name, report_to: reportTo, business,
          lat: now.here.lat, lng: now.here.lng, gps_acc: now.acc != null ? Math.round(now.acc) : null,
          logged_at: new Date().toISOString(), notes: `Added on the Field page, ${localDateStr()}` };
        const res = await insert('street_points', row);
        error = res.error || (res.data?.id ? null : 'no id');
        if (!error) saved = { ...row, id: res.data.id, reportTo };
      }
      if (error) {
        btn.disabled = false;
        showToast('Could not save the bin — it needs signal. Pick "Not a mapped bin" and add it later', 'error', 6000);
        return;
      }
      forgetDropBins();
      panel.hidden = true;
      panel.innerHTML = '';
      showToast(bin ? `✓ Bin #${bin.id} fixed` : `✓ Bin added: ${name}`);
      onSaved(saved);
    });
  };
  return draw;
}

async function openRemovalModal(root) {
  const [{ data: spotsData }, { data: surveyData }] = await Promise.all([
    select('graffiti_log', { order: 'timestamp', ascending: false }),
    select('street_survey', { filter: { round: '2026-10' } }),
  ]);
  // Business or property suggestions: the survey's sign names and addresses
  const survey = surveyData || [];
  const placeLabel = e => e.business_name ? `${e.business_name} (${e.address_key})` : e.address_key;
  const names = [...new Set(survey.flatMap(e => [e.business_name && placeLabel(e), e.address_key]).filter(Boolean))].sort();

  // 52 of 53 spots store only GPS (Dec 2026), so each one is named by its
  // nearest surveyed address. Placeholder civics (9999+) are skipped.
  const surveyPts = survey.filter(e => e.lat != null && e.lng != null && e.civic < 9999);
  const nearest = p => {
    let best = null;
    for (const e of surveyPts) {
      const d = metresBetween(p, { lat: e.lat, lng: e.lng });
      if (!best || d < best.d) best = { e, d };
    }
    return best;
  };
  const spots = (spotsData || []).filter(OPEN_SPOT).map(s => {
    const p = parseLatLng(s.gps || s.location);
    const near = p ? nearest(p) : null;
    const typed = s.location && !parseLatLng(s.location) ? s.location : null; // an address typed on the Graffiti Log page
    return {
      s, p,
      place: typed || (near ? placeLabel(near.e) : null),
      where: typed || (near ? `near ${placeLabel(near.e)}, ${Math.round(near.d)} m` : 'no GPS'),
    };
  });

  const html = `
    <div class="modal-header">
      <h2>🧽 Graffiti Removal</h2>
      <button class="modal-close">✕</button>
    </div>
    <div class="modal-body">
      <div class="form-row">
        <div class="form-group">
          <label>Date cleaned</label>
          <input type="date" id="r-date" value="${localDateStr()}">
        </div>
        <div class="form-group">
          <label>Minutes spent</label>
          <input type="number" id="r-minutes" inputmode="numeric" min="0" step="1" placeholder="e.g. 15">
        </div>
      </div>
      <div class="form-group">
        <label>Location (GPS)</label>
        <div class="gps-row">
          <input type="text" id="r-location" placeholder="GPS detecting…">
          <button class="gps-btn" id="r-gps">📍</button>
        </div>
        <div class="gps-hint" id="r-gps-hint"></div>
      </div>
      <div class="form-group">
        <label>Logged spot</label>
        <select id="r-spot"></select>
        <div class="gps-hint">Nearest open spots first. Pick "Not logged" for a tag you did not log before.</div>
      </div>
      <div class="form-group">
        <label>Business or property</label>
        <input type="text" id="r-property" list="r-property-list" placeholder="e.g. Fragoso's (293 Barton St E)" autocomplete="off">
        <datalist id="r-property-list">${names.map(n => `<option value="${esc(n)}">`).join('')}</datalist>
      </div>
      <div class="form-group">
        <label>Method</label>
        <div class="chip-group" id="r-method">
          ${REMOVAL_METHODS.map(m => `<button class="chip" data-value="${m}">${m}</button>`).join('')}
        </div>
      </div>
      <div class="form-group">
        <label>After photos <span style="font-weight:400;font-size:11px">(1 required, up to ${R_MAX_PHOTOS})</span></label>
        <div style="display:flex;align-items:center;gap:10px;margin-top:4px;flex-wrap:wrap">
          <label for="r-photo-input" id="r-photo-add" class="btn btn-secondary btn-sm" style="cursor:pointer;display:inline-flex;align-items:center;gap:5px;margin:0">📷 Add Photos</label>
          <input type="file" id="r-photo-input" accept="image/*" multiple style="display:none">
          <div id="r-photo-thumbs" style="display:flex;gap:10px;flex-wrap:wrap"></div>
        </div>
      </div>
      <div class="form-group">
        <label>Notes <span style="font-weight:400;font-size:11px">(optional)</span></label>
        <input type="text" id="r-notes" placeholder="e.g. two coats on the side door">
      </div>
      <div class="btn-group">
        <button class="btn btn-primary" id="r-submit">Log Removal</button>
        <button class="btn btn-secondary" id="r-cancel">Cancel</button>
      </div>
    </div>`;

  openModal(html, box => {
    box.querySelector('#r-cancel').addEventListener('click', closeModal);
    const methodGroup = box.querySelector('#r-method');
    initChips(methodGroup);

    const spotSel = box.querySelector('#r-spot');
    // "Fragoso's (293 Barton St E), 12 m · Nov 23 · Alectra · F14332A"; with a
    // phone fix, the distance from you comes first and the list sorts by it
    const drawSpots = here => {
      const keep = spotSel.value;
      const list = spots.map(x => ({ ...x, d: here && x.p ? metresBetween(here, x.p) : null }))
        .sort((a, b) => (a.d ?? Infinity) - (b.d ?? Infinity));
      spotSel.innerHTML = `<option value="">Not logged</option>` + list.map(({ s, d, where }) => {
        const extra = [s.owner && s.owner !== 'Unknown' ? s.owner : '', s.surface_type, s.notes].filter(Boolean).join(' · ');
        return `<option value="${s.id}">${d != null ? `${Math.round(d)} m from you · ` : ''}${esc(where)} · ${esc(fmtDate(s.timestamp))}${extra ? ` · ${esc(extra.slice(0, 50))}` : ''}</option>`;
      }).join('');
      spotSel.value = keep;
    };
    drawSpots(null);
    autoGPS(box, '#r-location', '#r-gps', '#r-gps-hint', () => Boolean(spotSel.value), c => drawSpots({ lat: c.lat, lng: c.lng }));

    // Picking a spot fills Business or property (unless you typed one) and its GPS
    const propInput = box.querySelector('#r-property');
    let propAuto = true;
    propInput.addEventListener('input', () => { propAuto = !propInput.value; });
    spotSel.addEventListener('change', () => {
      const x = spots.find(y => String(y.s.id) === spotSel.value);
      if (!x) return;
      if (propAuto && x.place) propInput.value = x.place;
      if (x.p) {
        box.querySelector('#r-location').value = coordsStr(x.p);
        box.querySelector('#r-gps-hint').textContent = 'From the logged spot';
      }
    });

    // After photos: base64 JPEGs in the order picked. No `capture` on the input,
    // so the phone offers the library too and several can be picked at once.
    const photos = [];
    let reading = false; // true while picked photos are still being shrunk
    const photoInput = box.querySelector('#r-photo-input');
    const thumbs = box.querySelector('#r-photo-thumbs');
    const drawThumbs = () => {
      thumbs.innerHTML = photos.map((b64, i) => `
        <div style="position:relative;width:64px;height:64px;flex-shrink:0">
          <img src="data:image/jpeg;base64,${b64}" alt="After photo ${i + 1}" style="width:64px;height:64px;object-fit:cover;border-radius:6px;border:1px solid var(--border)">
          <button data-i="${i}" type="button" aria-label="Remove photo ${i + 1}" style="position:absolute;top:-8px;right:-8px;background:var(--danger);border:none;color:#fff;width:24px;height:24px;border-radius:50%;cursor:pointer;font-size:12px;display:flex;align-items:center;justify-content:center;padding:0">✕</button>
        </div>`).join('');
      box.querySelector('#r-photo-add').style.display = photos.length >= R_MAX_PHOTOS ? 'none' : 'inline-flex';
    };
    thumbs.addEventListener('click', e => {
      const btn = e.target.closest('button[data-i]');
      if (!btn || reading) return;
      photos.splice(Number(btn.dataset.i), 1);
      drawThumbs();
    });
    photoInput.addEventListener('change', async () => {
      const files = [...photoInput.files];
      photoInput.value = '';
      if (!files.length || reading) return;
      reading = true;
      const room = R_MAX_PHOTOS - photos.length;
      let failed = 0;
      for (const file of files.slice(0, room)) {
        try { photos.push((await shrinkPhoto(file)).split(',')[1]); drawThumbs(); }
        catch { failed++; }
      }
      reading = false;
      if (failed) showToast(`Could not read ${failed} photo${failed === 1 ? '' : 's'} — try again`, 'error');
      else if (files.length > room) showToast(`Up to ${R_MAX_PHOTOS} photos: kept the first ${room} you picked`, 'error');
    });

    box.querySelector('#r-submit').addEventListener('click', async () => {
      const btn = box.querySelector('#r-submit');
      const date = box.querySelector('#r-date').value;
      const property = box.querySelector('#r-property').value.trim();
      const method = chipValue(methodGroup);
      const minutesRaw = box.querySelector('#r-minutes').value;
      const minutes = minutesRaw === '' ? null : Math.max(0, Math.round(Number(minutesRaw)));
      if (!date) { showToast('Pick the date cleaned', 'error'); return; }
      if (!property) { showToast('Name the business or property', 'error'); return; }
      if (!method) { showToast('Pick the method', 'error'); return; }
      if (reading) { showToast('Still reading the photos — try again in a moment', 'error'); return; }
      if (!photos.length) { showToast('Add an after photo', 'error'); return; }
      if (!claimLog('removal')) { showToast('A removal was logged under 30 seconds ago — not saved twice', 'error'); return; }
      btn.disabled = true;

      const row = {
        graffiti_id: spotSel.value ? Number(spotSel.value) : null,
        date_cleaned: date,
        property,
        method,
        minutes,
        // after_photo and after_photos are filled in by the outbox once the photos upload.
        // created_at is set here, not by Supabase, so a retry can find a row
        // the first try already saved and not save it twice.
        created_at: new Date().toISOString(),
        gps: box.querySelector('#r-location').value.trim() || null,
        notes: box.querySelector('#r-notes').value.trim() || null,
      };
      try {
        await enqueue('removal', { row }, [...photos]);
      } catch {
        releaseLog('removal');
        showToast('Could not keep the removal on this phone — try again', 'error');
        btn.disabled = false;
        return;
      }
      closeModal();
      showToast(`✓ Removal kept (${method}) — uploading…`);
      flushOutbox();
    });
  });
}

// ── Supply use modal ─────────────────────────────────────────────────────────

async function openSupplyModal(root) {
  const { data } = await select('inventory_items', { order: 'name', ascending: true });
  const items = (data || []).filter(i => parseFloat(i.quantity) > 0);

  const options = items.length
    ? items.map(i => `<option value="${i.id}" data-name="${esc(i.name)}" data-qty="${parseFloat(i.quantity || 0).toFixed(2)}" data-cost="${parseFloat(i.weighted_avg_cost || i.unit_cost || 0).toFixed(2)}">${esc(i.name)} (${parseFloat(i.quantity || 0)} in stock)</option>`).join('')
    : '<option value="" disabled>No items in stock</option>';

  const html = `
    <div class="modal-header">
      <h2>🧴 Use Supply</h2>
      <button class="modal-close">✕</button>
    </div>
    <div class="modal-body">
      <div class="form-group">
        <label>Item Used</label>
        <select id="sup-item">${options}</select>
      </div>
      <div class="form-group">
        <label>Quantity Used</label>
        <input type="number" id="sup-qty" min="0.01" step="0.01" placeholder="e.g. 0.5">
        <div style="font-size:11px;color:var(--text-muted);margin-top:4px" id="sup-cost-hint"></div>
      </div>
      <div class="form-group">
        <label>Notes <span style="font-weight:400;font-size:11px">(optional)</span></label>
        <input type="text" id="sup-notes" placeholder="e.g. graffiti removal at 247 Barton E">
      </div>
      <div class="btn-group">
        <button class="btn btn-primary" id="sup-submit"${!items.length ? ' disabled' : ''}>Log Usage</button>
        <button class="btn btn-secondary" id="sup-cancel">Cancel</button>
      </div>
    </div>
  `;

  openModal(html, box => {
    box.querySelector('#sup-cancel').addEventListener('click', closeModal);

    const sel     = box.querySelector('#sup-item');
    const qtyEl   = box.querySelector('#sup-qty');
    const hint    = box.querySelector('#sup-cost-hint');

    function updateHint() {
      const opt  = sel.selectedOptions[0];
      const cost = parseFloat(opt?.dataset.cost || 0);
      const qty  = parseFloat(qtyEl.value) || 0;
      if (cost > 0 && qty > 0) hint.textContent = `Est. cost: $${(cost * qty).toFixed(2)}`;
      else hint.textContent = '';
    }

    sel.addEventListener('change', updateHint);
    qtyEl.addEventListener('input', updateHint);

    let attempt = null; // the last refused entry, so a retry reuses its time and can be found
    box.querySelector('#sup-submit').addEventListener('click', async () => {
      const opt      = sel.selectedOptions[0];
      const itemId   = sel.value;
      const itemName = opt?.dataset.name || '';
      const qty      = parseFloat(qtyEl.value) || 0;
      const notes    = box.querySelector('#sup-notes').value.trim();

      if (!itemId)    { showToast('Select an item'); return; }
      if (qty <= 0)   { showToast('Enter a positive quantity'); return; }

      const item     = items.find(i => String(i.id) === itemId);
      const curStock = parseFloat(item?.quantity || 0);
      if (qty > curStock) { showToast(`Only ${curStock} in stock`); return; }

      const today = localDateStr();
      const unitCost = parseFloat(opt?.dataset.cost || 0);
      const totalCost = unitCost * qty;

      // Write to field_logs so it appears in today's history
      const logRow = {
        type:      'supply_use',
        logged_at: new Date().toISOString(),
        date:      today,
        notes:     notes ? `${itemName} ×${qty} — ${notes}` : `${itemName} ×${qty}`,
        supply_cost: totalCost,
      };
      const key = `supply_use|${itemId}|${logRow.notes}`;
      if (!claimLog(key)) { showToast('This supply was logged under 30 seconds ago — not saved twice', 'error'); return; }
      const btn = box.querySelector('#sup-submit');
      btn.disabled = true;
      const notSaved = () => {
        releaseLog(key);
        btn.disabled = false;
        showToast('Not saved — check connection and tap Log Usage again', 'error');
      };

      // A refused try may have reached Supabase before the reply was lost: look for
      // it by its exact time, so the retry can't save it twice
      let saved = false;
      if (attempt?.key === key) {
        logRow.logged_at = attempt.logged_at;
        const { data: found, error } = await select('field_logs', { filter: { type: 'supply_use', logged_at: attempt.logged_at }, limit: 1 });
        if (error) { notSaved(); return; }
        saved = found.length > 0;
      }
      attempt = { key, logged_at: logRow.logged_at };
      tagClient(logRow);
      if (!saved) {
        let { error: logErr } = await insert('field_logs', logRow);
        // An object is a reply from Supabase (a missing column); text is no connection
        if (logErr && typeof logErr !== 'string') ({ error: logErr } = await insert('field_logs', { ...logRow, supply_cost: undefined }));
        if (logErr) { notSaved(); return; }
      }

      // Decrement stock. It writes a fixed number, so a second try is safe
      const stock = { quantity: curStock - qty };
      let { error: stockErr } = await update('inventory_items', { id: itemId }, stock);
      if (stockErr) ({ error: stockErr } = await update('inventory_items', { id: itemId }, stock));

      // Write to inventory_log for detailed tracking
      const { error: invLogErr } = await insert('inventory_log', {
        item_id:    itemId,
        item_name:  itemName,
        qty_change: -qty,
        date:       today,
        reason:     notes || null,
      });

      closeModal();
      if (stockErr) {
        showToast(`Logged ${itemName}, but stock did not go down — fix it in Inventory`, 'error');
      } else if (invLogErr) {
        showToast(`Logged ${itemName}, but the inventory history entry did not save`, 'error');
      } else {
        showToast(`✓ Logged ${qty} × ${itemName} ($${totalCost.toFixed(2)})`);
      }
      loadFieldHistory(root, today);
    });
  });
}

// ── Citizen reports ───────────────────────────────────────────────────────────

async function loadCitizenReports(root) {
  const wrap = root.querySelector('#citizen-reports');
  const badge = root.querySelector('#citizen-badge');
  if (!wrap) return;

  const { data } = await select('incoming_reports', {
    filter: { status: 'pending' },
    order: 'created_at',
    ascending: false,
    limit: 10,
  });

  const reports = data || [];

  if (badge) {
    badge.textContent = reports.length;
    badge.hidden = reports.length === 0;
  }

  if (!reports.length) {
    wrap.innerHTML = '<div class="empty-state" style="padding:12px 0">No pending citizen reports.</div>';
    return;
  }

  wrap.innerHTML = reports.map(r => {
    const firstLine = (r.description || '').split('\n')[0] || '—';
    return `<div class="citizen-report-row" data-id="${esc(r.id)}">
      ${r.image_url ? `<a href="${safeUrl(r.image_url)}" target="_blank" rel="noopener" style="flex-shrink:0">
        <img src="${safeUrl(r.image_url)}" style="width:48px;height:48px;object-fit:cover;border-radius:6px;border:1px solid var(--border)">
      </a>` : ''}
      <div class="cr-main">
        <div class="cr-location">${esc(r.location || '—')}</div>
        <div class="cr-desc">${esc(firstLine)}</div>
        <div class="cr-meta">${esc(r.source_id || '')} · ${esc(reportLocalDate(r))}</div>
      </div>
      <button class="btn btn-sm btn-secondary cr-done" data-id="${esc(r.id)}">✓ Done</button>
    </div>`;
  }).join('');

  wrap.querySelectorAll('.cr-done').forEach(btn => {
    btn.addEventListener('click', async () => {
      btn.disabled = true;
      await update('incoming_reports', { id: btn.dataset.id }, { status: 'reviewed' });
      showToast('Marked as reviewed');
      loadCitizenReports(root);
    });
  });
}

// ── Auto-GPS helper ───────────────────────────────────────────────────────────

// keep(): true when the field already holds a better fix (graffiti: the photo's
// own GPS) that the automatic fix on open must not overwrite. 📍 always does.
// onFix(c): every phone fix, kept even when it does not go in the field.
async function autoGPS(box, inputSel, btnSel, hintSel, keep = () => false, onFix = () => {}) {
  const input = box.querySelector(inputSel);
  const btn   = box.querySelector(btnSel);
  const hint  = box.querySelector(hintSel);

  async function doGPS(auto) {
    btn.textContent = '⏳';
    btn.disabled = true;
    try {
      const c = await getGPS();
      onFix(c);
      if (auto && keep()) { btn.textContent = '📍'; btn.disabled = false; return; }
      input.value = coordsStr(c);
      if (hint) hint.textContent = `±${c.acc}m accuracy`;
      btn.textContent = '✓';
    } catch (e) {
      if (hint) hint.textContent = `GPS failed: ${e}`;
      btn.textContent = '📍';
    }
    btn.disabled = false;
  }

  btn.addEventListener('click', () => doGPS(false));
  doGPS(true); // auto on open
}
