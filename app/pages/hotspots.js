import { select } from '../db.js';
import { localDateStr, isBiaDay } from '../utils.js';
import { getRole } from '../auth.js';
import { parseGPS, CORNERS } from '../alectra.js';
import { prepareLine, slice, routeSections, sectionTotals } from '../route-math.js';
import { SCALE, NO_DATA, colourFor, buildWindow, biaHotspots } from '../hotspot-data.js';
import { saveHotspotPdf } from './hotspots-pdf.js';
import { showToast } from '../utils.js';

// Hotspot map (Haven, 3 Dec 2026). The walking route is cut into 50 m pieces,
// and each piece is coloured by litter weight: kg per 100 m per visit, on one
// light-to-dark scale. The scale is descriptive: a darker piece is where more
// litter was picked up, not a "bad" block.
//
// ADMIN ONLY. The route comes from the private Supabase table `routes`, which
// starts and ends at Haven's home. Never show this page, the line or a home
// point to the field or bia roles, in a post or on the BIA map.
//
// 7-day average (Haven, 3 Dec 2026): the map shows the 7 days ending on the
// chosen date (today by default). The arrows step one week back or forward.

const WINDOW_DAYS = 7;
const GRAFFITI = '#111111';

let leafletReady = null;
function loadLeaflet() {
  leafletReady ||= new Promise((resolve, reject) => {
    if (window.L) return resolve(window.L);
    const css = document.createElement('link');
    css.rel = 'stylesheet'; css.href = 'vendor/leaflet/leaflet.css';
    document.head.appendChild(css);
    const js = document.createElement('script');
    js.src = 'vendor/leaflet/leaflet.js';
    js.onload = () => resolve(window.L);
    js.onerror = () => { leafletReady = null; reject(new Error('Leaflet did not load')); };
    document.head.appendChild(js);
  });
  return leafletReady;
}

// 'YYYY-MM-DD' moved by n days (noon, so a DST change never shifts the date)
function addDays(dateStr, n) {
  const d = new Date(`${dateStr}T12:00:00`);
  d.setDate(d.getDate() + n);
  return localDateStr(d);
}
const nice = d => new Date(`${d}T12:00:00`).toLocaleDateString('en-CA', { weekday: 'short', month: 'short', day: 'numeric' });
const fmt = (v, d = 2) => (v == null ? '–' : (+v).toFixed(d));

export async function renderHotspots(root) {
  if (getRole() !== 'admin') {
    root.innerHTML = '<div class="empty-state">This page is for admins only.</div>';
    return;
  }
  root.innerHTML = `
    <div class="page-title">Hotspot Map</div>
    <div class="page-subtitle">Litter weight along the route · kg per 100 m per visit · admin only, the route starts at home</div>
    <div class="card">
      <div class="hs-window">
        <button class="btn btn-secondary" id="hs-prev" title="One week back">◀ Week</button>
        <label>7 days ending <input type="date" id="hs-end"></label>
        <button class="btn btn-secondary" id="hs-next" title="One week forward">Week ▶</button>
        <button class="btn btn-primary" id="hs-pdf" title="Barton only: no map, no route ends">📄 PDF for the BIA</button>
      </div>
      <div class="hs-range" id="hs-range"></div>
      <div class="hs-stats" id="hs-stats"><div class="loading">Loading…</div></div>
      <label class="hs-toggle"><input type="checkbox" id="hs-graffiti"> Show graffiti spots</label>
      <div class="hs-layout">
        <div class="hs-mapcol">
          <div class="hs-frame" id="hs-frame">
            <div class="hs-map" id="hs-map"></div>
            <div class="hs-north" id="hs-north" title="North">N<span>▲</span></div>
            <div class="hs-credit">© <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener">OpenStreetMap</a> contributors</div>
          </div>
          <div class="hs-info" id="hs-info">Tap a piece of the route or a row to see its numbers.</div>
          <div class="hs-legend" id="hs-legend"></div>
        </div>
        <div class="hs-tablecol">
          <table class="hs-table">
            <thead><tr><th></th><th>Section</th><th>Side</th><th class="num">kg / 100 m per visit</th><th class="num">Visits</th><th class="num">kg</th><th class="num">m</th></tr></thead>
            <tbody id="hs-rows"></tbody>
          </table>
        </div>
      </div>
    </div>`;

  const [routeRes, bagRes, grafRes, shiftRes, Leaf] = await Promise.all([
    select('routes', { filter: { id: 'primary' } }),
    select('field_logs', { filter: { type: 'bag_drop' } }),
    select('field_logs', { filter: { type: 'graffiti' } }),
    select('shifts'),
    loadLeaflet().catch(() => null),
  ]);
  const stats = root.querySelector('#hs-stats');
  const route = routeRes.data?.[0];
  if (!Leaf) { stats.innerHTML = '<div class="empty-state">The map library did not load. Check the connection and open the page again.</div>'; return; }
  if (!route?.line?.coordinates?.length) {
    stats.innerHTML = '<div class="empty-state">No route is saved yet. The Primary route lives in the private <code>routes</code> table.</div>';
    return;
  }

  const L = prepareLine(route.line);
  const sections = routeSections(L, CORNERS);
  const bags = bagRes.data || [], shifts = shiftRes.data || [];
  const graffiti = (grafRes.data || []).map(r => ({ r, g: parseGPS(r.location) })).filter(x => x.g);

  // A fixed view (Haven, 3 Dec 2026): no zoom and no panning. The map always
  // shows the whole BIA (Ferguson to Sherman) and the whole route, turned so
  // Barton runs along the long side of the box: across on a wide screen, down
  // on a phone held upright. Leaflet cannot turn a map, so the map box is made
  // big enough to cover the frame at that angle and is turned with CSS.
  const mapEl = root.querySelector('#hs-map');
  const frame = root.querySelector('#hs-frame');
  const map = Leaf.map(mapEl, {
    zoomControl: false, attributionControl: false, dragging: false, scrollWheelZoom: false,
    doubleClickZoom: false, touchZoom: false, boxZoom: false, keyboard: false, zoomSnap: 0,
  });
  // OSM tile policy (read 3 Dec 2026): this exact URL, a visible credit (the
  // .hs-credit line on the frame, which stays upright), no prefetch or offline
  // copies of tiles.
  Leaf.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', { maxZoom: 19 }).addTo(map);
  const layout = () => fitTurned(Leaf, map, mapEl, frame, root.querySelector('#hs-north'), L);
  window.addEventListener('resize', layout);
  // Stop listening once the page is left (the frame is gone from the page)
  const stopper = new MutationObserver(() => { if (!frame.isConnected) { window.removeEventListener('resize', layout); stopper.disconnect(); } });
  stopper.observe(document.body, { childList: true, subtree: true });

  const routeLayer = Leaf.layerGroup().addTo(map);
  const pickLayer = Leaf.layerGroup().addTo(map);
  const grafLayer = Leaf.layerGroup();
  const info = root.querySelector('#hs-info');
  for (const { r, g } of graffiti) {
    Leaf.circleMarker([g.lat, g.lng], { radius: 5, color: '#fff', weight: 1, fillColor: GRAFFITI, fillOpacity: 0.9 })
      .on('click mouseover', () => { info.textContent = `🎨 Graffiti · ${r.date || ''} · ${r.surface_type || ''} ${r.severity || ''} · ${r.status || ''}`; })
      .addTo(grafLayer);
  }
  const grafBox = root.querySelector('#hs-graffiti');
  grafBox.nextSibling.textContent = ` Show graffiti spots (${graffiti.length})`;
  grafBox.addEventListener('change', () => (grafBox.checked ? grafLayer.addTo(map) : grafLayer.remove()));

  let current = null;
  const draw = end => {
    const from = addDays(end, -(WINDOW_DAYS - 1));
    root.querySelector('#hs-range').textContent = `${nice(from)} to ${nice(end)}`;
    root.querySelector('#hs-next').disabled = end >= localDateStr();
    const s = buildWindow(L, bags, shifts, from, end);
    const top = Math.max(0, ...s.segs.map(x => x.value || 0));
    routeLayer.clearLayers();
    // White edge under the pieces with data, so they stand off the map. All
    // edges go first: an edge drawn after a piece would cover its end.
    for (const seg of s.segs) if (seg.value != null) {
      Leaf.polyline(slice(L, seg.a, seg.b), { color: '#ffffff', weight: 11, opacity: 0.9, interactive: false }).addTo(routeLayer);
    }
    for (const seg of s.segs) {
      const has = seg.value != null;
      // Numbers go in the line under the map: a tooltip would turn with the map
      const text = has
        ? `${fmt(seg.value)} kg per 100 m per visit · ${seg.visits} visit${seg.visits === 1 ? '' : 's'} · ${fmt(seg.kg, 1)} kg in total`
        : 'No bag data on this piece';
      Leaf.polyline(slice(L, seg.a, seg.b), {
        color: colourFor(seg.value, top), weight: has ? 7 : 3, opacity: has ? 1 : 0.7, dashArray: has ? null : '4 6',
      }).on('click mouseover', () => { info.textContent = text; }).addTo(routeLayer);
    }
    // One row per section, in walking order; a row marks its stretch on the map
    const rows = sectionTotals(sections, s.days);
    current = { rows, from, to: end, walks: s.days.length };
    const tbody = root.querySelector('#hs-rows');
    tbody.innerHTML = rows.map((r, i) => `<tr data-i="${i}">
        <td><i class="hs-dot" style="background:${colourFor(r.value, top)}"></i></td>
        <td>${r.label}</td><td class="hs-side">${r.where}</td>
        <td class="num">${fmt(r.value)}</td><td class="num">${r.visits || '–'}</td>
        <td class="num">${r.visits ? fmt(r.kg, 1) : '–'}</td><td class="num">${Math.round(r.length)}</td></tr>`).join('');
    pickLayer.clearLayers();
    tbody.onclick = e => {
      const tr = e.target.closest('tr[data-i]');
      if (!tr) return;
      const r = rows[+tr.dataset.i];
      tbody.querySelectorAll('tr').forEach(x => x.classList.toggle('picked', x === tr));
      pickLayer.clearLayers();
      Leaf.polyline(slice(L, r.a, r.b), { color: '#111111', weight: 15, opacity: 0.55, interactive: false }).addTo(pickLayer);
      info.textContent = `${r.label} (${r.where}) · ${r.visits ? `${fmt(r.value)} kg per 100 m per visit · ${r.visits} visit${r.visits === 1 ? '' : 's'} · ${fmt(r.kg, 1)} kg in total` : 'no bag data'}`;
    };
    const kept = s.totalKg ? Math.round(100 * s.placedKg / s.totalKg) : 0;
    stats.innerHTML = s.bags
      ? `<div class="hs-line"><b>${s.days.length}</b> walk${s.days.length === 1 ? '' : 's'} · <b>${s.bags}</b> bags · <b>${fmt(s.placedKg, 1)} kg</b> on the map (${kept}% of ${fmt(s.totalKg, 1)} kg weighed)</div>
         <div class="hs-note">${[
           s.noWeight && `${s.noWeight} not weighed`,
           s.noGps && `${s.noGps} without a Log point`,
           s.offRoute && `${s.offRoute} off the route (other jobs)`,
         ].filter(Boolean).join(' · ') || 'Every bag is on the map.'}</div>`
      : `<div class="empty-state">No bags in these 7 days.</div>`;
    root.querySelector('#hs-legend').innerHTML = top > 0
      ? `<div class="hs-legend-title">kg per 100 m per visit</div>
         <div class="hs-bar">${[...SCALE.map((c, i) => [c, `${fmt(top * i / SCALE.length)}–${fmt(top * (i + 1) / SCALE.length)}`]), [NO_DATA, 'No data']]
           .map(([c, t]) => `<div class="hs-step"><i style="background:${c}"></i><span style="border-color:${c}">${t}</span></div>`).join('')}</div>`
      : '';
  };

  // PDF for the BIA: BIA days only, the same bags as the waste reports, so the
  // totals match. East of Sherman is one row with no geometry (biaHotspots).
  root.querySelector('#hs-pdf').addEventListener('click', async e => {
    if (!current) return;
    const btn = e.currentTarget;
    btn.disabled = true;
    try { await saveHotspotPdf(biaHotspots(route.line, bags.filter(isBiaDay), shifts.filter(isBiaDay), current.from, current.to)); }
    catch (err) { showToast(`PDF failed: ${err.message}`); }
    btn.disabled = false;
  });

  const endInput = root.querySelector('#hs-end');
  const today = localDateStr();
  endInput.max = today;
  const go = end => { endInput.value = end > today ? today : end; draw(endInput.value); };
  endInput.addEventListener('change', () => endInput.value && go(endInput.value));
  root.querySelector('#hs-prev').addEventListener('click', () => go(addDays(endInput.value, -WINDOW_DAYS)));
  root.querySelector('#hs-next').addEventListener('click', () => go(addDays(endInput.value, WINDOW_DAYS)));
  go(today);
  // The frame gets its final size after this page is laid out
  setTimeout(layout, 0);
}

// The BIA runs along Barton from Ferguson to Sherman (alectra.js CORNERS)
const BIA_ENDS = ['Ferguson Ave N', 'Sherman Ave N'];
const PAD_PX = 18;

// Turn and fit the map: Barton along the frame's long side, everything in view
function fitTurned(Leaf, map, mapEl, frame, north, L) {
  const W = frame.clientWidth, H = frame.clientHeight;
  if (!W || !H) return;
  const [fLat, fLng] = CORNERS[BIA_ENDS[0]], [sLat, sLng] = CORNERS[BIA_ENDS[1]];
  const lat0 = (fLat + sLat) / 2;
  const kx = 111320 * Math.cos(lat0 * Math.PI / 180), ky = 111320;
  // Barton's direction, west to east, in metres (x east, y north)
  const bearing = Math.atan2((sLat - fLat) * ky, (sLng - fLng) * kx); // about -20°: east-south-east
  // Turn so Barton is across (wide frame) or down with Ferguson at the top (tall frame)
  const turn = W >= H ? bearing : Math.PI / 2 + bearing;
  // Everything to show: the BIA ends and the whole route
  const pts = [[fLng, fLat], [sLng, sLat], ...L.coords].map(([lng, lat]) => [(lng - sLng) * kx, (lat - sLat) * ky]);
  // In screen terms (x right, y down) after the turn
  const scr = pts.map(([x, y]) => {
    const sx = x, sy = -y;
    return [sx * Math.cos(turn) - sy * Math.sin(turn), sx * Math.sin(turn) + sy * Math.cos(turn)];
  });
  const xs = scr.map(p => p[0]), ys = scr.map(p => p[1]);
  const [x0, x1, y0, y1] = [Math.min(...xs), Math.max(...xs), Math.min(...ys), Math.max(...ys)];
  const mpp = Math.max((x1 - x0) / (W - 2 * PAD_PX), (y1 - y0) / (H - 2 * PAD_PX));
  // Centre of that box, back to latitude and longitude
  const cx = (x0 + x1) / 2, cy = (y0 + y1) / 2;
  const ux = cx * Math.cos(-turn) - cy * Math.sin(-turn), uy = cx * Math.sin(-turn) + cy * Math.cos(-turn);
  const centre = [sLat + (-uy) / ky, sLng + ux / kx];
  // Web Mercator: metres per pixel = 156543.03 × cos(lat) / 2^zoom
  const zoom = Math.log2(156543.03 * Math.cos(centre[0] * Math.PI / 180) / mpp);
  // The map box covers the frame at any angle
  const c = Math.abs(Math.cos(turn)), s = Math.abs(Math.sin(turn));
  const Wi = Math.ceil(W * c + H * s), Hi = Math.ceil(W * s + H * c);
  Object.assign(mapEl.style, {
    width: `${Wi}px`, height: `${Hi}px`, left: `${(W - Wi) / 2}px`, top: `${(H - Hi) / 2}px`,
    transform: `rotate(${turn}rad)`,
  });
  map.invalidateSize({ animate: false });
  map.setView(centre, zoom, { animate: false });
  north.style.transform = `rotate(${turn}rad)`;
}
