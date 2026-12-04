// Hotspot PDF for the BIA (Haven, 3 Dec 2026): the 7-day litter weight by
// section of Barton, as a strip map (west on the left) and a table.
//
// BIA-SAFE BY DESIGN. The route starts and ends at Haven's home, so this PDF:
// - draws no street map, no route line and no GPS points;
// - shows everything east of Sherman as ONE row with no length and no rate;
// - never mentions where the route starts.
// Every weighed kg is still in the total (BIA garbage levy, Haven 3 Dec 2026).
// Only Barton (Ferguson to Sherman) and the side-street sections are shown.
import { loadPdfLibs, saveFile } from './report-pdf.js';
import { SCALE, NO_DATA, colourFor, BIA_CORNERS } from '../hotspot-data.js';

const LB_PER_KG = 2.20462;
const n1 = v => (+v.toFixed(1)).toLocaleString('en-CA');
const n2 = v => (+v).toFixed(2);
const lbKg = kg => `${n1(kg * LB_PER_KG)} lb / ${n1(kg)} kg`;
const hex = h => [1, 3, 5].map(i => parseInt(h.slice(i, i + 2), 16));
const SIDE_ORDER = { 'north side': 0, 'south side': 1, 'off Barton': 2 };
// The PDF's standard font has no arrow: '→' printed as "!'" with wide spacing
const pdfLabel = s => String(s).replace(/\s*→\s*/g, ' to ');

// Draws the hotspot block (summary, strip map, legend, table, method note)
// on a jsPDF page from y, and returns the new y. Used by the BIA hotspot PDF
// and by the daily / weekly / monthly waste report PDFs.
// hot: biaHotspots() output, already BIA-safe (no east of Sherman, no geometry).
export function drawHotspots(doc, autoTable, y, hot, { title = null } = {}) {
  const W = doc.internal.pageSize.getWidth(), H = doc.internal.pageSize.getHeight(), M = 40;
  const INK = [26, 26, 26], GREY = [100, 100, 100], LINE = [216, 220, 227];
  const { rows, top, walks, kg, extras = [], noWeight = 0 } = hot;
  const withData = rows.filter(r => r.value != null);
  const colour = v => colourFor(v, top);
  const ensure = h => { if (y + h > H - M - 14) { doc.addPage(); y = M; } };

  ensure(200);
  if (title) {
    y += 12;
    doc.setFont('helvetica', 'bold').setFontSize(12).setTextColor(...INK).text(title, M, y);
    y += 14;
  }
  if (!withData.length && !extras.length) {
    doc.setFont('helvetica', 'normal').setFontSize(10).setTextColor(...GREY).text('No weighed bags were logged on Barton in this period.', M, y + 4);
    return y + 16;
  }
  doc.setFont('helvetica', 'normal').setFontSize(10).setTextColor(...INK)
    .text(`${walks} walk${walks === 1 ? '' : 's'} · ${lbKg(kg)} of litter weighed in this period (all of it is in the table below)`
      + (noWeight ? ` · ${noWeight} bag${noWeight === 1 ? '' : 's'} not weighed` : ''), M, y);
  y += 8;

  // Strip map: Barton from Ferguson (left, west) to Sherman (right, east).
  // Row N = north side, row S = south side. Box colour = the scale step.
  const SX = M + 16, SW = W - 2 * M - 16, ROW = 20, GAP = 4;
  const xAt = t => SX + t * SW;
  const labelY = y + 2;
  // Off-Barton sections are drawn as spurs (Haven + Gemini, 3 Dec 2026, like
  // a subway branch line): a box in a lane above the N row, joined by stems
  // to the corners where the route leaves and rejoins Barton.
  const spurs = rows.filter(r => r.where === 'off Barton');
  const LANE = spurs.length ? 26 : 0;
  y += 58; // room for the street names above the strip
  const laneY = y;
  y += LANE;
  const rowY = { 'north side': y, 'south side': y + ROW + GAP };
  // Row names to the left of the strip: N = north side, S = south side
  doc.setFont('helvetica', 'bold').setFontSize(9).setTextColor(...GREY)
    .text('N', M + 2, rowY['north side'] + ROW / 2 + 3).text('S', M + 2, rowY['south side'] + ROW / 2 + 3);
  doc.setDrawColor(...LINE).setLineWidth(0.5).setFillColor(245, 246, 248)
    .rect(SX, rowY['north side'], SW, ROW, 'FD').rect(SX, rowY['south side'], SW, ROW, 'FD');
  for (const r of rows) {
    if (!(r.where in rowY)) continue;
    const x0 = xAt(Math.min(r.x0, r.x1)), x1 = xAt(Math.max(r.x0, r.x1));
    doc.setFillColor(...hex(colour(r.value))).setDrawColor(255, 255, 255).setLineWidth(1)
      .rect(x0, rowY[r.where], Math.max(1, x1 - x0), ROW, 'FD');
  }
  // Cross streets, on the side of Barton they meet (Haven, 3 Dec 2026): a
  // street that meets the north side (or both) has its name above, angled up;
  // a street that meets only the south side has its name below, angled down.
  // The tick runs only through the row(s) the street meets.
  const sBottom = rowY['south side'] + ROW;
  doc.setFont('helvetica', 'normal').setFontSize(6.5).setTextColor(70, 70, 70);
  for (const c of BIA_CORNERS) {
    const x = xAt(c.t);
    doc.setDrawColor(150, 150, 150).setLineWidth(0.4);
    if (c.sides === 'S') {
      doc.line(x, rowY['south side'], x, sBottom + 4);
      doc.text(c.name, x + 1, sBottom + 8, { angle: -45 });
    } else {
      doc.line(x, labelY + 50, x, c.sides === 'N' ? rowY['north side'] + ROW : sBottom);
      if (c.t > 0.97) {
        // The east end (Sherman) leans back over the strip and ends at its
        // tick, so it does not run past the right edge (Haven, 3 Dec 2026)
        const d = doc.getTextWidth(c.name) / Math.SQRT2;
        doc.text(c.name, x - 2 - d, labelY + 48 - d, { angle: -45 });
      } else {
        doc.text(c.name, x + 2, labelY + 48, { angle: 45 });
      }
    }
  }
  // Spurs, west to east. Each box is centred over its corners and wide enough
  // for its name and rate; a box that would overlap the one before moves east,
  // and the last one stays inside the strip.
  doc.setFont('helvetica', 'bold').setFontSize(6.5);
  const SPUR_H = 13, ringAt = [];
  const laid = spurs
    .map(r => {
      const a = xAt(Math.min(r.x0, r.x1)), b = xAt(Math.max(r.x0, r.x1));
      const text = `${pdfLabel(r.label)} · ${r.value == null ? '–' : n2(r.value)}`;
      const w = Math.max(b - a + 8, doc.getTextWidth(text) + 10);
      return { r, a, b, text, w, x: (a + b) / 2 - w / 2 };
    })
    .sort((p, q) => p.a - q.a);
  for (let i = 0; i < laid.length; i++) {
    laid[i].x = Math.max(laid[i].x, SX, i ? laid[i - 1].x + laid[i - 1].w + 4 : SX);
  }
  for (let i = laid.length - 1; i >= 0; i--) {
    const right = i < laid.length - 1 ? laid[i + 1].x - 4 : SX + SW;
    laid[i].x = Math.min(laid[i].x, right - laid[i].w);
  }
  const nTop = rowY['north side'], nMid = nTop + ROW / 2;
  for (const s of laid) {
    const barBottom = laneY + SPUR_H + 3;
    // Stems down to the N row at each corner (one stem for an out-and-back)
    doc.setDrawColor(70, 80, 95).setLineWidth(1.2);
    const corners = s.b - s.a < 3 ? [(s.a + s.b) / 2] : [s.a, s.b];
    for (const cx of corners) {
      const sx = Math.max(s.x + 3, Math.min(s.x + s.w - 3, cx));
      doc.line(sx, barBottom, sx, laneY + LANE - 2);
      if (sx !== cx) doc.line(sx, laneY + LANE - 2, cx, laneY + LANE - 2);
      doc.line(cx, laneY + LANE - 2, cx, nTop);
      ringAt.push(cx);
    }
    // Where the route leaves Barton, the N row is not walked: a thin track line
    if (corners.length === 2) doc.setLineWidth(1.5).line(s.a, nMid, s.b, nMid);
    // The spur box: colour = the scale step, name and rate inside
    doc.setFillColor(...hex(colour(s.r.value))).setDrawColor(70, 80, 95).setLineWidth(0.8)
      .roundedRect(s.x, laneY + 3, s.w, SPUR_H, 3, 3, 'FD');
    const dark = s.r.value != null && SCALE.indexOf(colour(s.r.value)) >= 2;
    doc.setTextColor(...(dark ? [255, 255, 255] : INK)).text(s.text, s.x + s.w / 2, laneY + 3 + SPUR_H / 2 + 2.3, { align: 'center' });
  }
  // Interchange rings where a spur joins the N row
  for (const cx of ringAt) {
    doc.setFillColor(255, 255, 255).setDrawColor(26, 26, 26).setLineWidth(1.2).circle(cx, nTop, 2.6, 'FD');
  }
  y = sBottom + (BIA_CORNERS.some(c => c.sides === 'S') ? 44 : 11); // room for the south-side names
  doc.setFont('helvetica', 'normal').setFontSize(7).setTextColor(...GREY)
    .text('West', SX, y).text('East', SX + SW, y, { align: 'right' })
    .text('N = north side of Barton · S = south side', SX + SW / 2, y, { align: 'center' });
  if (spurs.length) {
    y += 9;
    doc.text('Boxes above N = side-street sections off Barton, joined at the corners where the route leaves and rejoins Barton.', SX + SW / 2, y, { align: 'center' });
    y += 9;
    doc.text('A thin line on a row = that side of Barton is not walked there, because the route takes the side street above.', SX + SW / 2, y, { align: 'center' });
  }
  y += 20;

  // Legend: one block per step, as on the app's map
  const steps = [...SCALE.map((c, i) => [c, `${n2(top * i / SCALE.length)}–${n2(top * (i + 1) / SCALE.length)}`]), [NO_DATA, 'No data']];
  const bw = (W - 2 * M) / steps.length;
  doc.setFont('helvetica', 'normal').setFontSize(7.5).setTextColor(...GREY).text('kg of litter per 100 m per visit', M, y);
  y += 5;
  steps.forEach(([c, t], i) => {
    doc.setFillColor(...hex(c)).roundedRect(M + i * bw + 1, y, bw - 2, 8, 2, 2, 'F');
    doc.setTextColor(60, 60, 60).text(t, M + i * bw + 2, y + 18);
  });
  y += 30;

  // Table: every section, in walking order (north side west, then south side east, then side streets)
  const ordered = [...rows].sort((p, q) => (SIDE_ORDER[p.where] - SIDE_ORDER[q.where]) || (p.where === 'south side' ? p.x0 - q.x0 : q.x0 - p.x0));
  // After the sections: the weight east of Sherman and the weight not placed on
  // a section, then the total. No length and no rate on these rows.
  const extraRows = extras.map(r => ['', r.label, r.where, '–', r.visits || '–', lbKg(r.kg), '–']);
  autoTable(doc, {
    startY: y, margin: { left: M, right: M, bottom: M + 14 },
    head: [['', 'Section', 'Side', 'kg per 100 m per visit', 'Visits', 'Litter', 'Length']],
    body: [
      ...ordered.map(r => ['', pdfLabel(r.label), r.where, r.value == null ? '–' : n2(r.value), r.visits || '–', r.visits ? lbKg(r.kg) : '–', r.hideLength ? "–" : `${Math.round(r.length)} m`]),
      ...extraRows,
      ['', 'Total weighed', '', '', '', lbKg(kg), ''],
    ],
    theme: 'grid', styles: { fontSize: 8.5, cellPadding: 3.5, textColor: INK, lineColor: LINE, lineWidth: 0.5 },
    headStyles: { fillColor: [245, 246, 248], textColor: [80, 80, 80], fontStyle: 'bold', fontSize: 7.5 },
    columnStyles: { 0: { cellWidth: 14 }, 3: { halign: 'right' }, 4: { halign: 'right' }, 5: { halign: 'right' }, 6: { halign: 'right' } },
    didParseCell: d => {
      if (d.section === 'body' && d.row.index === ordered.length + extraRows.length) d.cell.styles.fontStyle = 'bold';
    },
    didDrawCell: d => {
      if (d.section === 'body' && d.column.index === 0 && d.row.index < ordered.length) {
        doc.setFillColor(...hex(colour(ordered[d.row.index].value)))
          .roundedRect(d.cell.x + 3, d.cell.y + d.cell.height / 2 - 4, 8, 8, 1.5, 1.5, 'F');
      }
    },
  });
  y = doc.lastAutoTable.finalY + 12;

  // How the numbers are made (descriptive only)
  doc.setFont('helvetica', 'normal').setFontSize(8).setTextColor(...GREY);
  const how = doc.splitTextToSize(HOW, W - 2 * M);
  ensure(how.length * 10 + 4);
  doc.text(how, M, y);
  return y + how.length * 10 + 4;
}

const HOW = 'How the hotspots are measured: every bag is weighed on a luggage scale and logged with GPS when it is full. '
  + 'A bag\'s weight is shared evenly along the stretch of street walked since the bag before it. '
  + 'Each section shows the average kg of litter per 100 m for each visit in this period. '
  + 'A darker colour means more litter was picked up there. It describes the litter found, not the businesses on that block. '
  + '"Sherman" is the walk up Sherman Ave to Pinch Bakery and Plant Shop and back, and the stretch walked on the way to the BIA. It is part of the same bags. Its length is not shown. '
  + '"Not placed on a section" is a bag with no GPS point, or one logged off the route. Every row is in the total, so the total is every weighed bag.';

// The stand-alone hotspot PDF (Hotspot Map page button)
export async function saveHotspotPdf(hot) {
  const { jsPDF, autoTable } = await loadPdfLibs();
  const { from, to } = hot;
  const fmtDay = d => new Date(`${d}T12:00:00`).toLocaleDateString('en-CA', { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' });
  const doc = new jsPDF({ unit: 'pt', format: 'letter' });
  const W = doc.internal.pageSize.getWidth(), H = doc.internal.pageSize.getHeight(), M = 40;
  const GOLD = [230, 168, 23], INK = [26, 26, 26], GREY = [100, 100, 100];
  let y = M;
  // Header (same look as the waste report)
  doc.setFont('helvetica', 'bold').setFontSize(8).setTextColor(138, 98, 0).text('HAMMER STREET CLEAN', M, y);
  doc.setFont('helvetica', 'normal').setTextColor(...GREY)
    .text(`Generated ${new Date().toLocaleString('en-CA', { dateStyle: 'medium', timeStyle: 'short' })}`, W - M, y, { align: 'right' });
  y += 20;
  doc.setFont('helvetica', 'bold').setFontSize(18).setTextColor(...INK).text('Litter hotspots on Barton', M, y);
  y += 16;
  doc.setFont('helvetica', 'normal').setFontSize(10).setTextColor(60, 60, 60).text(`Barton Village BIA · 7 days: ${fmtDay(from)} to ${fmtDay(to)}`, M, y);
  y += 10;
  doc.setDrawColor(...GOLD).setLineWidth(2).line(M, y, W - M, y);
  y += 18;
  drawHotspots(doc, autoTable, y, hot);
  const pages = doc.getNumberOfPages();
  for (let i = 1; i <= pages; i++) {
    doc.setPage(i);
    doc.setFont('helvetica', 'normal').setFontSize(7.5).setTextColor(...GREY)
      .text(`Hammer Street Clean · Litter hotspots · ${from} to ${to}`, M, H - 22)
      .text(`Page ${i} of ${pages}`, W - M, H - 22, { align: 'right' });
  }
  await saveFile(`hsc-hotspots-${to}.pdf`, doc.output('blob'), 'application/pdf');
}
