// Weather agreement ("click-wrap") at Start Shift. HSC company policy (Haven,
// 3 Dec 2026): when the forecast feels-like value in the shift window is a
// wind chill of -10 or colder or a humidex of 35 or more, the worker reads and
// accepts this text before the shift starts. It is an acknowledgement of the
// safety plan, NOT a waiver: the worker keeps the right to refuse unsafe work
// (Ontario OHSA s.43, "Refusal to work").
//
// The record (who, when, the forecast numbers, the text version and the full
// text) rides in the open punch on the phone and is saved on the shift row
// (shifts.agreement) at End Shift. Change AGREEMENT_VERSION whenever the text
// changes, so old records keep the text that was accepted.
import { openModal, closeModal, esc, showToast } from './utils.js';
import { getAuthUser } from './auth.js';

export const AGREEMENT_VERSION = '2026-12-03';

export function agreementText(conditions) {
  return [
    'HSC weather agreement for this shift',
    `The forecast for the shift (10:00 to 16:00) is: ${conditions}.`,
    'I agree to follow the HSC weather plan for this shift:',
    '1. I will drink water often and take breaks in the shade or in a warm place.',
    '2. I will check in by phone during the shift.',
    '3. I will stop work and get help if I feel signs of heat illness or cold injury.',
    '4. I will dress for the conditions and keep a dry change of socks and gloves.',
    'This is not a waiver. I keep my right to refuse unsafe work under section 43 of the Occupational Health and Safety Act (Ontario), and I can stop work at any time.',
  ].join('\n');
}

// Resolves to the agreement record, or null if the worker does not agree
export function askAgreement(conditions) {
  const user = getAuthUser();
  const text = agreementText(conditions);
  const [title, ...body] = text.split('\n');
  return new Promise(resolve => {
    let done = false;
    const finish = v => { if (done) return; done = true; resolve(v); };
    openModal(`
      <div class="modal-header">
        <h2>✍ ${esc(title)}</h2>
        <button class="modal-close">✕</button>
      </div>
      <div class="modal-body">
        <div class="agree-text">${body.map(l => `<p>${esc(l)}</p>`).join('')}</div>
        <div class="form-group">
          <label for="agree-name">Type your full name</label>
          <input type="text" id="agree-name" autocomplete="name" placeholder="First and last name">
        </div>
        <label class="agree-check"><input type="checkbox" id="agree-box"> I have read this agreement and I agree to it.</label>
        <div class="gps-hint" id="agree-err" style="color:var(--danger)"></div>
        <div class="btn-group">
          <button class="btn btn-primary" id="agree-ok">Agree and start shift</button>
          <button class="btn btn-secondary" id="agree-cancel">Do not start</button>
        </div>
        <div class="gps-hint">Version ${AGREEMENT_VERSION}. Saved with the shift.</div>
      </div>`, box => {
      const name = box.querySelector('#agree-name');
      const tick = box.querySelector('#agree-box');
      const err  = box.querySelector('#agree-err');
      name.addEventListener('input', () => { err.textContent = ''; });
      tick.addEventListener('change', () => { err.textContent = ''; });
      box.closest('.modal-backdrop').addEventListener('click', e => {
        if (e.target.classList.contains('modal-backdrop') || e.target.closest('.modal-close')) finish(null);
      });
      box.querySelector('#agree-cancel').addEventListener('click', () => { closeModal(); finish(null); });
      box.querySelector('#agree-ok').addEventListener('click', () => {
        const typed = name.value.trim().replace(/\s+/g, ' ');
        if (typed.split(' ').length < 2) { err.textContent = 'Type your first and last name.'; name.focus(); return; }
        if (!tick.checked) { err.textContent = 'Tick the box to agree.'; return; }
        closeModal();
        showToast('Agreement saved with this shift');
        finish({
          version: AGREEMENT_VERSION,
          name: typed,
          user_id: user?.id ?? null,
          email: user?.email ?? null,
          agreed_at: new Date().toISOString(),
          conditions,
          text,
        });
      });
    });
  });
}
