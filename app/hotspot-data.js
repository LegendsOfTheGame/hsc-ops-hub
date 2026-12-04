// Hotspot numbers shared by the Hotspot Map page and the waste reports
// (Haven, 3 Dec 2026). Needs the private route line (Supabase `routes`, admin
// only), so only an admin login can build them.
import { parseGPS, CORNERS } from './alectra.js';
import { prepareLine, skipsForShift, spreadShift, segmentTotals, routeSections, sectionTotals, pointAtM } from './route-math.js';

export const STEP_M = 50;
// Five clearly different colours, one per step (Haven, 3 Dec 2026). No green
// and no red, so no step reads as good or bad.
export const SCALE = ['#6aaee0', '#ecc94b', '#e3894a', '#e57ab4', '#7d3c98'];
export const NO_DATA = '#9aa0a6';

export function colourFor(v, top) {
  if (v == null) return NO_DATA;
  const i = top > 0 ? Math.min(SCALE.length - 1, Math.floor((v / top) * SCALE.length)) : 0;
  return SCALE[i];
}

// Group the window's bags by date (one walk per date) and spread each day
export function buildWindow(L, bags, shifts, from, to) {
  const dayOf = r => r.date || String(r.logged_at || '').slice(0, 10);
  const inWin = r => dayOf(r) >= from && dayOf(r) <= to;
  const turnBy = new Map();
  for (const s of shifts) if (inWin(s) && s.turnaround) turnBy.set(dayOf(s), s.turnaround);
  const byDate = new Map();
  for (const b of bags) {
    if (!inWin(b)) continue;
    const d = dayOf(b);
    if (!byDate.has(d)) byDate.set(d, []);
    byDate.get(d).push(b);
  }
  const days = [];
  let placedKg = 0, totalKg = 0, offRoute = 0, noGps = 0, noWeight = 0;
  for (const [date, rows] of [...byDate].sort(([a], [b]) => a.localeCompare(b))) {
    rows.sort((a, b) => String(a.logged_at).localeCompare(String(b.logged_at)));
    const pts = rows.map(r => {
      const g = parseGPS(r.location);
      const kg = r.bag_weight_kg == null || r.bag_weight_kg === '' ? null : +r.bag_weight_kg;
      if (!g) noGps++;
      if (kg == null) noWeight++; else totalKg += kg;
      return { lat: g?.lat ?? null, lng: g?.lng ?? null, kg };
    });
    const weekday = new Date(`${date}T12:00:00`).getDay();
    const skips = skipsForShift(L, { weekday, date, turnaround: turnBy.get(date) }, CORNERS);
    const r = spreadShift(L, pts, skips);
    offRoute += r.unplaced;
    placedKg += r.pieces.reduce((s, p) => s + p.kgPerM * (p.b - p.a), 0);
    if (r.pieces.length) days.push({ date, ...r });
  }
  return { days, segs: segmentTotals(L, days, STEP_M), placedKg, totalKg, offRoute, noGps, noWeight, bags: [...byDate.values()].flat().length };
}

// Where a point is along Barton: 0 = Ferguson, 1 = Sherman
const [F_LAT, F_LNG] = CORNERS['Ferguson Ave N'], [S_LAT, S_LNG] = CORNERS['Sherman Ave N'];
const KX = Math.cos(F_LAT * Math.PI / 180);
const AX = (S_LNG - F_LNG) * KX, AY = S_LAT - F_LAT, A2 = AX * AX + AY * AY;
export const alongBarton = (lat, lng) => Math.max(0, Math.min(1, (((lng - F_LNG) * KX) * AX + (lat - F_LAT) * AY) / A2));

export const BIA_CORNERS = Object.entries(CORNERS)
  .map(([name, [lat, lng, sides]]) => ({ name: name.replace(/ (Ave|St)( N)?$/, ''), t: alongBarton(lat, lng), sides }));

// BIA-SAFE section numbers for a date range. No geometry is returned.
// line: the GeoJSON LineString from `routes`.
//
// EVERY WEIGHED KG IS COUNTED (Haven, 3 Dec 2026): the BIA's garbage levy rests
// on the total, so `kg` is the weight of every weighed bag in the window, and
// the rows below the sections add up to it:
// - `rows`: the Barton and side-street sections (strip map and table).
// - `extras`: "East of Sherman" (only when there is no Sherman spur to join it to; ONE row, with
//   no length and no rate, so it does not show how far the route goes), and
//   "Not placed on a section" (bags with no GPS point or off the route).
export function biaHotspots(line, bags, shifts, from, to) {
  const L = prepareLine(line);
  const w = buildWindow(L, bags, shifts, from, to);
  const tAt = m => { const [lng, lat] = pointAtM(L, m); return alongBarton(lat, lng); };
  const all = sectionTotals(routeSections(L, CORNERS), w.days);
  const rows = all
    .filter(r => r.where !== 'east of Sherman')
    .map(({ a, b, label, where, length, kg, visits, value }) => ({ label, where, length, kg, visits, value, x0: tAt(a), x1: tAt(b) }));
  const east = all.filter(r => r.where === 'east of Sherman');
  let eastKg = east.reduce((s, r) => s + r.kg, 0);
  // THE SHERMAN SPUR (Haven, 3 Dec 2026): the walk east of Sherman is part of
  // the same bags, so it joins the Sherman out-and-back (up to Pinch Bakery and Plant Shop and back)
  // as ONE spur named "Sherman": its kg, its length and its rate. Its length
  // is never shown (Haven, 3 Dec 2026), so it does not point to where the
  // walk starts. The rate still uses the real length.
  const spurAt = rows.findIndex(r => r.where === 'off Barton' && / and back$/.test(r.label) && Math.min(r.x0, r.x1) > 0.97);
  if (spurAt >= 0) {
    const s = rows[spurAt];
    const visits = Math.max(s.visits, ...east.map(r => r.visits));
    const kg = s.kg + eastKg, length = s.length + east.reduce((t, r) => t + r.length, 0);
    rows[spurAt] = { ...s, label: 'Sherman', kg, length, visits, value: visits ? (kg / visits) / (length / 100) : null, hideLength: true };
    eastKg = 0;
  }
  const notPlacedKg = w.totalKg - w.placedKg;
  const extras = [];
  // Only when the route has no Sherman out-and-back to join it to
  if (eastKg > 0.005) extras.push({ label: 'East of Sherman', where: 'east of Sherman', kg: eastKg, visits: Math.max(0, ...east.map(r => r.visits)) });
  if (notPlacedKg > 0.005) extras.push({ label: 'Not placed on a section (no GPS point, or off the route)', where: '–', kg: notPlacedKg, visits: null });
  const withData = rows.filter(r => r.value != null);
  return {
    from, to, rows, extras, walks: w.days.length,
    kg: w.totalKg,                                    // every weighed bag
    sectionKg: withData.reduce((s, r) => s + r.kg, 0), // on the Barton sections
    noWeight: w.noWeight,                             // bags logged with no weight
    top: Math.max(0, ...withData.map(r => r.value)),
  };
}
