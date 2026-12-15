// Weekly stats post: the numbers for one billing week (Sun–Sat), from the
// bag_drop rows in field_logs. branded.js draws them as the "Weekly stats"
// layout. Nadine (BIA) liked the 1 Dec 2026 Ottawa Street card, so Barton
// Village gets one every week in the 2027 season. Numbers are descriptive only.
import { select } from '../db.js';
import { isBiaDay } from '../utils.js';
import { LITTER_ITEMS, itemCount, countItems, estimatedIn } from './field.js';
import { weekOf } from './report-pdf.js';

export const LB_PER_KG = 2.20462;
const DAY_NAMES   = ['Sunday','Monday','Tuesday','Wednesday','Thursday','Friday','Saturday'];
const MONTH_NAMES = ['January','February','March','April','May','June','July','August','September','October','November','December'];

const parseLocal = s => { const [y, m, d] = s.split('-').map(Number); return new Date(y, m - 1, d); };
const dayOf = r => r.date || r.logged_at?.slice(0, 10) || '';

export function weekLabels(from, to) {
  const a = parseLocal(from), b = parseLocal(to);
  const short = d => `${MONTH_NAMES[d.getMonth()].slice(0, 3)} ${d.getDate()}`;
  const long  = d => `${DAY_NAMES[d.getDay()]}, ${MONTH_NAMES[d.getMonth()]} ${d.getDate()}`;
  return {
    headline: `Week of ${short(a)} – ${short(b)}`,
    range: `${long(a)} – ${long(b)}, ${b.getFullYear()}`,
  };
}

// The Reports page opens this layout for a chosen week
let pending = null;
export const setPendingWeek = date => { pending = date; };
export const takePendingWeek = () => { const d = pending; pending = null; return d; };

// Every bag_drop row (Supabase caps a response at 1000 rows). A failed page
// throws: a post must never show "0 bags" because a load failed.
export async function loadBagLogs() {
  const byId = new Map();
  for (let offset = 0; offset < 50000; offset += 1000) {
    const { data, error } = await select('field_logs', { filter: { type: 'bag_drop' }, order: 'logged_at', ascending: true, limit: 1000, offset });
    if (error || !Array.isArray(data)) throw new Error('could not load the bag logs');
    data.forEach(r => byId.set(r.id, r));
    if (data.length < 1000) break;
  }
  return [...byId.values()].filter(isBiaDay); // NON_BIA_DATES (e.g. the Ottawa Street blitz) never count
}

export function weekStats(allBags, date) {
  const { from, to } = weekOf(date);
  const bags    = allBags.filter(r => { const d = dayOf(r); return d >= from && d <= to; });
  const weighed = bags.filter(r => parseFloat(r.bag_weight_kg) > 0);
  const timed   = bags.filter(r => parseFloat(r.bag_minutes) > 0);
  const counted = bags.filter(r => r.item_counts && countItems(r.item_counts) > 0);
  const kg      = weighed.reduce((s, r) => s + parseFloat(r.bag_weight_kg), 0);
  const minutes = timed.reduce((s, r) => s + parseFloat(r.bag_minutes), 0);
  const items   = LITTER_ITEMS.map(i => ({ key: i.key, label: i.label, total: bags.reduce((s, r) => s + itemCount(r.item_counts, i), 0), about: estimatedIn(bags, i) }));
  return {
    from, to, ...weekLabels(from, to),
    count: bags.length,
    weighed: weighed.length, kg, lb: kg * LB_PER_KG,
    timed: timed.length, hours: minutes / 60,
    counted: counted.length, itemTotal: items.reduce((s, i) => s + i.total, 0),
    items: items.filter(i => i.total), // zero rows are left out
    itemsAbout: items.some(i => i.about && i.total), // the total includes an estimate bag
    photos: bags.filter(r => r.image_url).length,
    gps: bags.filter(r => String(r.location || '').trim()).length,
  };
}

// Footer line: claims only what is true for every bag of the week
export function methodLine(st) {
  const all = n => st.count && n === st.count;
  const done = [all(st.weighed) && 'weighed', all(st.timed) && 'timed', all(st.photos) && 'photographed'].filter(Boolean);
  if (!st.count) return 'Each bag is weighed, timed, photographed and logged with GPS';
  if (done.length === 3 && all(st.gps)) return 'Every bag weighed, timed, photographed and logged with GPS';
  const list = done.length > 1 ? `${done.slice(0, -1).join(', ')} and ${done.at(-1)}` : done[0];
  if (all(st.gps)) return list ? `Every bag ${list} and logged with GPS` : 'Every bag logged with GPS';
  return list ? `Every bag ${list}` : 'Every bag logged in the field';
}
