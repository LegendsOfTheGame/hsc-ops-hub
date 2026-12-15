// Weekly stats card, ready on Friday (v2.38.0, Haven 15 Dec 2026).
//
// - From Friday 17:00 (Toronto), the admin Home page shows "This week's stats
//   card is ready" until the week's card is saved in Branded Post. The
//   hsc-push worker also sends a push to the phone at Friday 17:00.
// - On a Thursday, End Shift asks "Are we working Friday?". No = Thursday is
//   the last day of the week, so the card is ready at once.
// - Either way the post goes live no earlier than Friday 18:00: the queue form
//   fills in Friday 18:30, and hsc-post-upload moves it up to 30 min either way.
//
// Weeks are the billing week, Sunday to Saturday (report-pdf.js weekOf).

import { select } from './db.js';
import { localDateStr, openModal, closeModal, navigate } from './utils.js';
import { getRole } from './auth.js';
import { weekOf } from './pages/report-pdf.js';
import { weekLabels, setPendingWeek } from './pages/stats-post.js';

const NO_FRIDAY_KEY = 'hsc2_no_friday'; // the week (its Sunday) with no Friday shift

// Day of the week (0 = Sunday) and hour, in Toronto time
function torontoNow() {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Toronto', weekday: 'short', hour: 'numeric', hourCycle: 'h23',
  }).formatToParts(new Date()).map(p => [p.type, p.value]));
  return { day: ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(parts.weekday), hour: +parts.hour };
}

export const thisWeek = () => weekOf(localDateStr()).from;

// The library headline a saved stats card of this week has (branded.js statsTitle)
export const weekCardTitle = (from = thisWeek()) =>
  `Barton Village · ${weekLabels(from, weekOf(from).to).headline}`;

// Is this week's card due now? Friday from 17:00, Saturday, or a Thursday
// after End Shift said there is no Friday shift.
export function weekCardDue() {
  const { day, hour } = torontoNow();
  if (day === 6 || (day === 5 && hour >= 17)) return true;
  try { return localStorage.getItem(NO_FRIDAY_KEY) === thisWeek(); } catch { return false; }
}

// Admin Home line: null when not due, already saved, or the check failed
export async function weekCardItem() {
  if (getRole() !== 'admin' || !weekCardDue()) return null;
  const { data, error } = await select('branded_posts', { filter: { layout: 'stats' } });
  if (error) return null;
  const title = weekCardTitle();
  if ((data || []).some(r => r.headline === title)) return null;
  return { icon: '📊', color: 'var(--info)', page: 'weekly-stats',
    msg: `This week's <strong>stats card</strong> is ready to check and queue (goes live Friday after 18:00)` };
}

// Opens Branded Post on the weekly stats layout for this week
export function openWeekCard() {
  setPendingWeek(localDateStr());
  navigate('branded');
}

// Friday 18:30 of the week of `dateStr`, as a datetime-local value. Empty when
// that time has passed (then the next queue slot is used).
export function fridayPostTime(dateStr) {
  const { from } = weekOf(dateStr);
  const [y, m, d] = from.split('-').map(Number);
  const fri = new Date(y, m - 1, d + 5, 18, 30);
  if (fri.getTime() <= Date.now()) return '';
  return `${localDateStr(fri)}T18:30`;
}

// End Shift on a Thursday (admin): "Are we working Friday?". Resolves true
// when the stats card was opened, so the caller does not navigate elsewhere.
export function askWorkingFriday() {
  if (getRole() !== 'admin' || torontoNow().day !== 4) return Promise.resolve(false);
  return new Promise(resolve => {
    openModal(`
      <div class="modal-header">
        <h2>Are we working Friday?</h2>
      </div>
      <div class="modal-body">
        <p style="margin:0 0 12px">No = today was the last shift this week, so the weekly stats card is made now. It still goes live Friday after 18:00.</p>
        <div class="btn-group">
          <button class="btn btn-secondary" data-fri="yes">Yes</button>
          <button class="btn btn-primary" data-fri="no">No</button>
        </div>
      </div>`, box => {
      box.querySelectorAll('[data-fri]').forEach(b => b.addEventListener('click', () => {
        closeModal();
        if (b.dataset.fri === 'yes') { try { localStorage.removeItem(NO_FRIDAY_KEY); } catch {} resolve(false); return; }
        try { localStorage.setItem(NO_FRIDAY_KEY, thisWeek()); } catch {}
        openWeekCard();
        resolve(true);
      }));
    });
  });
}
