// Hotspot map math (Haven, 3 Dec 2026). Pure functions, no imports, so they can
// be tested in Node.
//
// The route is one GeoJSON LineString that is walked from its first point to
// its last point. A position on the route is its "measure": metres along the
// line from the start.
//
// A bag covers the stretch of route from where it started to where it was
// logged. The next bag starts the moment a bag is logged, so bag N starts at
// bag N-1's Log point. Bag 1 of the shift starts at the route start (home).
// A hired worker or BIA rep starts at the Barton and Sherman bin instead
// (street_points 5); shifts have no worker column yet, so every shift uses
// the route start for now.
//
// A shift does not always walk the whole line:
// - The Sherman trip to Pinch is skipped on Mondays (Haven, 3 Dec 2026).
//   Pinch is closed Monday and Tuesday, but Haven still walks up Sherman on
//   Tuesdays. Walks before 3 Dec 2026 skipped Sunday and Monday, so those
//   dates keep the old days.
// - The short route turns around at Victoria (or another crossing): the part
//   of the line from that crossing out to Ferguson and back is not walked.
// Those parts are "skipped" for the shift. A bag's weight is shared evenly
// over the walked metres of its stretch only.

const M_PER_DEG_LAT = 111320;

// Local flat projection, good to well under 1 m over a few km
function project(lat0) {
  const kx = M_PER_DEG_LAT * Math.cos(lat0 * Math.PI / 180);
  return ([lng, lat]) => [lng * kx, lat * M_PER_DEG_LAT];
}

// line: GeoJSON LineString. Returns the line in metres with the measure at each vertex.
export function prepareLine(line) {
  const coords = line.coordinates;
  const toXY = project(coords[0][1]);
  const pts = coords.map(toXY);
  const at = [0];
  for (let i = 1; i < pts.length; i++) {
    at.push(at[i - 1] + Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]));
  }
  return { coords, pts, at, length: at[at.length - 1], toXY };
}

// Nearest point on each segment: [{ m, d }] for every segment
function footOnSegments(L, lat, lng) {
  const [px, py] = L.toXY([lng, lat]);
  const out = [];
  for (let i = 1; i < L.pts.length; i++) {
    const [ax, ay] = L.pts[i - 1], [bx, by] = L.pts[i];
    const dx = bx - ax, dy = by - ay, len2 = dx * dx + dy * dy;
    const t = len2 ? Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / len2)) : 0;
    const fx = ax + t * dx, fy = ay + t * dy;
    out.push({ m: L.at[i - 1] + t * (L.at[i] - L.at[i - 1]), d: Math.hypot(px - fx, py - fy) });
  }
  return out;
}

// Every place where the line passes within tol metres of a point, as measures,
// in order. Used to find where the line crosses a street corner.
export function passes(L, lat, lng, tol = 40) {
  const hits = footOnSegments(L, lat, lng).filter(h => h.d <= tol).sort((a, b) => a.m - b.m);
  // Adjacent segments meeting at one pass give near-equal measures: keep the closest
  const groups = [];
  for (const h of hits) {
    const g = groups[groups.length - 1];
    if (g && h.m - g.last < 2 * tol) { g.last = h.m; if (h.d < g.best.d) g.best = h; }
    else groups.push({ last: h.m, best: h });
  }
  return groups.map(g => g.best.m);
}

// Where along the line a GPS point is. Walking only goes forward, so take the
// FIRST place at or after `from` (minus a small GPS allowance) that is within
// `near` metres and not in a skipped part. The way out (north side of Barton)
// and the way back (south side) are only about 20 m apart, closer than phone
// GPS can tell, so "first ahead" decides the side, not "nearest".
// Falls back to the nearest place ahead, then the nearest place anywhere walked.
export function locate(L, lat, lng, from = 0, skips = [], tol = 80, near = 35) {
  const ok = m => !skips.some(([a, b]) => m > a && m < b);
  const feet = footOnSegments(L, lat, lng).filter(f => ok(f.m));
  if (!feet.length) return null;
  const aheadAll = feet.filter(f => f.m >= from - 25);
  const first = aheadAll.filter(f => f.d <= near).sort((a, b) => a.m - b.m)[0];
  if (first) return { m: Math.max(first.m, from), d: first.d };
  const ahead = aheadAll.sort((a, b) => a.d - b.d)[0];
  if (ahead && ahead.d <= tol) return { m: Math.max(ahead.m, from), d: ahead.d };
  const any = feet.sort((a, b) => a.d - b.d)[0];
  return any.d <= tol ? { m: any.m, d: any.d } : null;
}

// Parts of the line a shift does not walk: [[fromMeasure, toMeasure], ...]
// corners: { 'Sherman Ave N': [lat, lng], ... }
export const PINCH_RULE_FROM = '2026-12-03';
export function pinchClosed(weekday, date = null) {
  return date && date < PINCH_RULE_FROM ? weekday === 0 || weekday === 1 : weekday === 1;
}

export function skipsForShift(L, { weekday, turnaround, date = null }, corners) {
  const skips = [];
  // Sherman trip to Pinch: between the first two passes of the Sherman corner,
  // but only if the line goes north up Sherman between them (a route with no
  // Pinch trip also passes the corner twice: at its start and at its end)
  const sherman = corners['Sherman Ave N'];
  if (pinchClosed(weekday, date) && sherman) {
    const s = passes(L, sherman[0], sherman[1]);
    // A vertex within about 65 m of Sherman's line and 45 m or more north of
    // the corner (Barton itself also runs north as it goes west, so the
    // longitude check matters)
    const northUpSherman = s.length >= 2 && L.coords.some(([lng, lat], i) =>
      L.at[i] > s[0] && L.at[i] < s[1] && Math.abs(lng - sherman[1]) < 0.0008 && lat > sherman[0] + 0.0004);
    if (northUpSherman) skips.push([s[0], s[1]]);
  }
  // Turnaround short of Ferguson: between the outbound and return passes
  const name = cornerName(turnaround, corners);
  if (name && name !== 'Ferguson Ave N') {
    const p = passes(L, corners[name][0], corners[name][1]);
    if (p.length >= 2) skips.push([p[p.length - 2], p[p.length - 1]]);
  }
  return skips;
}

// 'Victoria' → 'Victoria Ave N'; free text is matched on its first word
export function cornerName(turnaround, corners) {
  const t = String(turnaround || '').trim().toLowerCase();
  if (!t) return null;
  const word = t.split(/[\s,]+/)[0];
  return Object.keys(corners).find(k => k.toLowerCase().split(' ')[0] === word) || null;
}

// Walked metres of [a, b] once the skipped parts are taken out
function walkedParts(a, b, skips) {
  let parts = [[a, b]];
  for (const [s, e] of skips) {
    parts = parts.flatMap(([x, y]) => (e <= x || s >= y) ? [[x, y]]
      : [[x, Math.min(y, s)], [Math.max(x, e), y]].filter(([p, q]) => q - p > 0.01));
  }
  return parts;
}

// Spread the bags of one shift along the line.
// bags: in logged order, each { lat, lng, kg } (lat/lng null = no Log point,
// kg null = not weighed). Returns { pieces: [{ a, b, kgPerM }], unplaced }.
// A bag with no Log point gives its kg to the next bag that has one. A bag with
// no weight still moves the start of the next bag, but its stretch has no data.
export function spreadShift(L, bags, skips = []) {
  const pieces = [];
  let start = 0, carried = 0, carriedUnknown = false, unplaced = 0, last = [];
  for (const bag of bags) {
    const end = bag.lat == null ? null : locate(L, bag.lat, bag.lng, start, skips);
    if (!end) {
      if (bag.kg == null) carriedUnknown = true; else carried += bag.kg;
      if (bag.lat != null) unplaced++;
      continue;
    }
    const parts = walkedParts(start, end.m, skips);
    const metres = parts.reduce((s, [a, b]) => s + b - a, 0);
    const known = bag.kg != null && !carriedUnknown;
    if (known && metres < 10 && last.length) {
      // Logged where the last bag was logged (two bags filled on one spot):
      // the weight belongs to the last bag's stretch
      const lastM = last.reduce((s, p) => s + p.b - p.a, 0);
      for (const p of last) p.kgPerM += (bag.kg + carried) / lastM;
    } else if (metres > 0 && known) {
      const kgPerM = (bag.kg + carried) / metres;
      last = parts.map(([a, b]) => ({ a, b, kgPerM }));
      pieces.push(...last);
    } else last = [];
    start = end.m; carried = 0; carriedUnknown = false;
  }
  return { pieces, unplaced };
}

// Cut the line into pieces of about `step` metres and total each piece:
// kg per 100 m per visit, where a visit is a shift with data on that piece.
// shifts: [{ pieces }] from spreadShift.
export function segmentTotals(L, shifts, step = 50) {
  const n = Math.max(1, Math.round(L.length / step));
  const size = L.length / n;
  const segs = Array.from({ length: n }, (_, i) => ({ a: i * size, b: (i + 1) * size, kg: 0, visits: 0 }));
  for (const { pieces } of shifts) {
    const seen = new Set();
    for (const p of pieces) {
      for (let i = Math.floor(p.a / size); i < n && i * size < p.b; i++) {
        const s = segs[i];
        const overlap = Math.min(p.b, s.b) - Math.max(p.a, s.a);
        if (overlap <= 0) continue;
        s.kg += p.kgPerM * overlap;
        seen.add(i);
      }
    }
    for (const i of seen) segs[i].visits++;
  }
  for (const s of segs) s.value = s.visits ? (s.kg / s.visits) / ((s.b - s.a) / 100) : null;
  return segs;
}

// The [lat, lng] points of the line between two measures, for drawing
export function slice(L, a, b) {
  const pointAt = m => {
    let i = L.at.findIndex(x => x >= m);
    if (i <= 0) return L.coords[i === 0 ? 0 : L.coords.length - 1];
    const t = (m - L.at[i - 1]) / (L.at[i] - L.at[i - 1] || 1);
    const [x0, y0] = L.coords[i - 1], [x1, y1] = L.coords[i];
    return [x0 + t * (x1 - x0), y0 + t * (y1 - y0)];
  };
  const inner = L.coords.filter((_, i) => L.at[i] > a && L.at[i] < b);
  return [pointAt(a), ...inner, pointAt(b)].map(([lng, lat]) => [lat, lng]);
}

// ── Sections (Haven, 3 Dec 2026: a table of each section) ───────────────────
// A section is the stretch of line between two cross streets, in walking
// order. On Barton the way out is the north side and the way back (after the
// furthest point west) is the south side. A stretch more than OFF_BARTON_M from
// Barton's centre line is off Barton (the Sherman trip to Pinch, the
// Westinghouse–Myler–Sanford loop). The ends of the line are home.
const OFF_BARTON_M = 45;
const MIN_SECTION_M = 25;

const shortName = n => n.replace(/ (Ave|St|Street|Avenue)( N)?$/, '');

// corners: { name: [lat, lng, ...] } along Barton (alectra.js CORNERS)
export function routeSections(L, corners) {
  // The furthest point west: after it, Barton is walked on the south side
  let westM = 0, westLng = Infinity;
  L.coords.forEach(([lng], i) => { if (lng < westLng) { westLng = lng; westM = L.at[i]; } });
  // A street that meets only one side of Barton ('N' or 'S' in CORNERS) does
  // not split the other side
  const marks = [];
  for (const [name, [lat, lng, sides = 'NS']] of Object.entries(corners)) {
    for (const m of passes(L, lat, lng, 30)) if (sides.includes(m < westM ? 'N' : 'S')) marks.push({ m, name });
  }
  marks.sort((a, b) => a.m - b.m);
  // Drop marks closer than MIN_SECTION_M to the one before (two corners at one spot)
  const kept = [];
  for (const k of marks) if (!kept.length || k.m - kept[kept.length - 1].m >= MIN_SECTION_M) kept.push(k);
  const ends = [{ m: 0, name: 'Home' }, ...kept, { m: L.length, name: 'Home' }];
  // Barton's centre line from the corners, west to east, in metres
  const barton = Object.values(corners).map(([lat, lng]) => [lng, lat]).sort((a, b) => a[0] - b[0]).map(L.toXY);
  const offBarton = m => {
    const [lng, lat] = pointAtM(L, m);
    const [px, py] = L.toXY([lng, lat]);
    let best = Infinity;
    for (let i = 1; i < barton.length; i++) {
      const [ax, ay] = barton[i - 1], [bx, by] = barton[i];
      const dx = bx - ax, dy = by - ay, t = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / (dx * dx + dy * dy)));
      best = Math.min(best, Math.hypot(px - ax - t * dx, py - ay - t * dy));
    }
    return best > OFF_BARTON_M;
  };
  const shermanLng = Math.max(...Object.values(corners).map(c => c[1]));
  const out = [];
  for (let i = 1; i < ends.length; i++) {
    const a = ends[i - 1], b = ends[i];
    if (b.m - a.m < 1) continue;
    const mid = (a.m + b.m) / 2;
    const eastOfBia = pointAtM(L, mid)[0] > shermanLng;
    const outAndBack = a.name === b.name && a.name !== 'Home'; // e.g. up Sherman to Pinch and back
    const where = outAndBack ? 'off Barton' : eastOfBia ? 'east of Sherman' : offBarton(mid) ? 'off Barton' : mid < westM ? 'north side' : 'south side';
    const label = outAndBack
      ? `${shortName(a.name)} and back`
      : `${shortName(a.name)} → ${shortName(b.name)}`;
    out.push({ a: a.m, b: b.m, label, where });
  }
  return out;
}

export function pointAtM(L, m) {
  let i = L.at.findIndex(x => x >= m);
  if (i <= 0) return L.coords[i === 0 ? 0 : L.coords.length - 1];
  const t = (m - L.at[i - 1]) / (L.at[i] - L.at[i - 1] || 1);
  const [x0, y0] = L.coords[i - 1], [x1, y1] = L.coords[i];
  return [x0 + t * (x1 - x0), y0 + t * (y1 - y0)];
}

// Same numbers as segmentTotals, for named sections
export function sectionTotals(sections, shifts) {
  return sections.map(sec => {
    let kg = 0, visits = 0;
    for (const { pieces } of shifts) {
      let hit = false;
      for (const p of pieces) {
        const overlap = Math.min(p.b, sec.b) - Math.max(p.a, sec.a);
        if (overlap > 0) { kg += p.kgPerM * overlap; hit = true; }
      }
      if (hit) visits++;
    }
    const length = sec.b - sec.a;
    return { ...sec, length, kg, visits, value: visits ? (kg / visits) / (length / 100) : null };
  });
}
