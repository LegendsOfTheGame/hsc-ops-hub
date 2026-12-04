// Side of Barton from the route (Haven, 4 Dec 2026).
//
// Every Barton shift starts on the north side walking west (Haven's shifts
// start at home), or where a crew start position says (shift-client.js
// START_POINTS). The app follows how far along Barton each GPS fix is, which
// phone GPS gets right far more often than which side of the street it is on.
//
// Going west, the side switches to south when a fix is back east of the
// furthest point west. Going east (crew from Ferguson or Sanford), it switches
// to north when a fix is back west of the furthest point east.
//
// Watch zone (Haven): near a turnaround the app takes a GPS fix every 3rd
// tally item instead of every 10th, and a smaller step back counts as the
// turn. Going west it starts once a fix is west of bin 18 (St Matthews Ave,
// north side) and it ends on the way back once a fix is east of bin 31 (Smith
// Ave, south side). A crew going east watches the last 20% before Sherman.
// While watching, the bin chips show both sides (you may be crossing).
//
// Every GPS fix the app takes (utils.js getGPS) is used: form saves too.
// Fixes off Barton (Sherman, the Westinghouse loop) or east of Sherman are
// left out. Kept on the open punch; nothing is written to Supabase.

import { PUNCH_KEY, getPunch, startPoint } from './shift-client.js';
import { bartonOffset, CORNERS } from './alectra.js';
import { getGPS, showToast } from './utils.js';
import { reportSide } from './side-check.js';

const BIN18_LNG   = -79.848509; // street_points 18, St Matthews Ave, north side
const BIN31_LNG   = -79.849068; // street_points 31, west of Smith Ave, south side
const SHERMAN_LNG = CORNERS['Sherman Ave N'][1];
const FERGUSON_LNG = CORNERS['Ferguson Ave N'][1];
const CORRIDOR_M  = 45;   // further from Barton's centre line = off Barton
const MAX_ACC     = 35;   // a fix less sure than ±35 m is not used
const TURN_ZONE_M = 40;   // step back that counts as the turn, inside the watch zone
const TURN_FAR_M  = 100;  // the same outside it (an early turn, e.g. weather)
const EVERY_FAR   = 10;
const EVERY_ZONE  = 3;
const ALONG = Math.cos(21 * Math.PI / 180); // Barton runs about 21° off east-west

const save = p => localStorage.setItem(PUNCH_KEY, JSON.stringify(p));

// Side, heading and leg start for a punch that has none yet
function ensure(p) {
  if (!p.side) p.side = 'N';
  if (!p.heading) p.heading = p.side === 'S' ? 'E' : 'W';
  if (p.legFrom == null) {
    const sp = startPoint(p.start_point);
    p.legFrom = sp ? CORNERS[sp.corner][1] : SHERMAN_LNG;
  }
  return p;
}

// Metres along Barton between two longitudes (at Barton's latitude)
const alongM = (lngA, lngB) => Math.abs(lngA - lngB) * 111320 * Math.cos(43.26 * Math.PI / 180) / ALONG;

function inZone(p, lng) {
  if (p.heading === 'W') return lng < BIN18_LNG;
  // Going east after the west turn: watch until past bin 31
  if (p.turnedWest) return lng < BIN31_LNG;
  // A crew leg going east toward Sherman: the last 20%
  return p.start_point != null && lng > p.legFrom + 0.8 * (SHERMAN_LNG - p.legFrom);
}

export function watching() {
  const p = getPunch();
  return !!(p?.check && p.zone);
}

// One GPS fix. Returns true if the side changed.
export function noteFix(fix) {
  const p = getPunch();
  if (!p?.check || !fix || (fix.acc != null && fix.acc > MAX_ACC)) return false;
  const { lat, lng } = fix;
  if (lng > SHERMAN_LNG + 0.0002 || lng < FERGUSON_LNG - 0.0015) return false;
  if (Math.abs(bartonOffset(lat, lng)) > CORRIDOR_M) return false;
  ensure(p);

  p.zone = inZone(p, lng);
  const step = p.zone ? TURN_ZONE_M : TURN_FAR_M;
  let turned = false;
  if (p.heading === 'W') {
    if (p.ext == null || lng < p.ext) p.ext = lng;
    else if (alongM(lng, p.ext) >= step) turned = true;
  } else {
    if (p.ext == null || lng > p.ext) p.ext = lng;
    else if (alongM(lng, p.ext) >= step) turned = true;
  }
  if (turned) {
    if (p.heading === 'W') { p.turnedWest = true; p.side = 'S'; p.heading = 'E'; }
    else { p.side = 'N'; p.heading = 'W'; }
    p.legFrom = p.ext;
    p.ext = lng;
    p.zone = inZone(p, lng);
  }
  save(p);
  if (turned) {
    reportSide(p.side);
    showToast(`Now on the ${p.side === 'S' ? 'south' : 'north'} side — tap Change on the Field page if not`, 'info', 5000);
    window.dispatchEvent(new CustomEvent('hsc:side', { detail: { auto: true } }));
  }
  return turned;
}

// A tally tap: a GPS fix every 10th item, every 3rd in the watch zone.
// It runs in the background; the tap never waits for it.
export function tallyTick() {
  const p = getPunch();
  if (!p?.check) return;
  p.taps = (p.taps || 0) + 1;
  save(p);
  if (p.taps % (p.zone ? EVERY_ZONE : EVERY_FAR) === 0) getGPS().catch(() => {});
}

// Every fix the app takes comes here (utils.js sends hsc:fix)
let listening = false;
export function startSideTracking() {
  if (listening) return;
  listening = true;
  window.addEventListener('hsc:fix', e => noteFix(e.detail));
}

// The side a bin is on: 'N', 'S', or null when it is not on Barton
export function binSide(b) {
  const off = bartonOffset(b.lat, b.lng);
  if (Math.abs(off) > CORRIDOR_M || Math.abs(off) < 1) return null;
  return off > 0 ? 'N' : 'S';
}

// The bins to offer: on a Barton shift, only this side's bins, unless
// watching for the turn. Bins off Barton are always offered.
export function binsForSide(bins) {
  const p = getPunch();
  if (!p?.check || p.zone || !bins) return bins;
  const side = p.side || 'N';
  return bins.filter(b => { const s = binSide(b); return !s || s === side; });
}
