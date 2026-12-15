// The setup questionnaire: business, hours, services, knowledge base (text + files), rules. Creates the receptionist
// on the server, then opens its call page.
import { theme, esc, rememberAgent } from '/static/common.js';

const $ = (id) => document.getElementById(id);
const DAYS = [['mon', 'Monday'], ['tue', 'Tuesday'], ['wed', 'Wednesday'], ['thu', 'Thursday'], ['fri', 'Friday'], ['sat', 'Saturday'], ['sun', 'Sunday']];
const MAX_KB = 60000;
const MAX_FILES = 5;
const MAX_BYTES = 5 * 1024 * 1024;
let files = [];

theme($('theme'));

// ---------------------------------------------------------------- time zones
(function zones() {
  const mine = Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Kolkata';
  let all = [];
  try { all = Intl.supportedValuesOf('timeZone'); } catch (_) { all = [mine, 'Asia/Kolkata', 'Europe/London', 'America/New_York', 'UTC']; }
  if (!all.includes(mine)) all.unshift(mine);
  $('tz').innerHTML = all.map((z) => `<option${z === mine ? ' selected' : ''}>${esc(z)}</option>`).join('');
}());

// ---------------------------------------------------------------- hours
function hoursRow([key, label]) {
  return `<div class="hrow" data-day="${key}">
    <label class="switch"><input type="checkbox" class="open"><span>${label}</span></label>
    <input type="time" class="from" value="09:00" step="900" aria-label="${label} opens">
    <span class="to-sep">to</span>
    <input type="time" class="to" value="18:00" step="900" aria-label="${label} closes">
    <span class="closed">Closed</span></div>`;
}
$('hours').innerHTML = DAYS.map(hoursRow).join('');
$('hours').addEventListener('change', (e) => { if (e.target.classList.contains('open')) syncRow(e.target.closest('.hrow')); });
function syncRow(row) { row.classList.toggle('is-open', row.querySelector('.open').checked); }
function setHours(map) {
  for (const [key] of DAYS) {
    const row = document.querySelector(`.hrow[data-day="${key}"]`);
    const v = map[key];
    row.querySelector('.open').checked = !!v;
    if (v) { row.querySelector('.from').value = v[0]; row.querySelector('.to').value = v[1]; }
    syncRow(row);
  }
}
const PRESETS = {
  weekdays: { mon: ['09:00', '18:00'], tue: ['09:00', '18:00'], wed: ['09:00', '18:00'], thu: ['09:00', '18:00'], fri: ['09:00', '18:00'] },
  six: { mon: ['10:00', '19:00'], tue: ['10:00', '19:00'], wed: ['10:00', '19:00'], thu: ['10:00', '19:00'], fri: ['10:00', '19:00'], sat: ['10:00', '19:00'] },
};
document.querySelectorAll('[data-preset]').forEach((b) => b.addEventListener('click', () => setHours(PRESETS[b.dataset.preset])));
setHours(PRESETS.weekdays);

// ---------------------------------------------------------------- services
function addService(s = { name: '', minutes: 30, price: '' }) {
  if ($('services').children.length >= 12) return;
  const row = document.createElement('div');
  row.className = 'srow';
  row.innerHTML = `
    <input class="s-name" maxlength="60" placeholder="Service, e.g. Haircut" aria-label="Service name" value="${esc(s.name)}">
    <label class="s-min"><input type="number" min="5" max="480" step="5" value="${Number(s.minutes) || 30}" aria-label="Minutes"><span>min</span></label>
    <input class="s-price" maxlength="60" placeholder="Price, e.g. 800 rupees" aria-label="Price" value="${esc(s.price)}">
    <button class="icon-btn" type="button" aria-label="Remove service"><svg class="i"><use href="#i-x"/></svg></button>`;
  row.querySelector('button').addEventListener('click', () => { if ($('services').children.length > 1) row.remove(); });
  $('services').append(row);
}
$('add-svc').addEventListener('click', () => { addService(); $('services').lastElementChild.querySelector('.s-name').focus(); });
addService();

// ---------------------------------------------------------------- knowledge: text + files
function kbCount() {
  const n = $('knowledge').value.length + files.reduce((t, f) => t + (f.chars || 0), 0);
  $('kb-count').textContent = n.toLocaleString();
  $('kb-count').parentElement.classList.toggle('over', n > MAX_KB);
}
$('knowledge').addEventListener('input', kbCount);

function renderFiles() {
  $('file-list').innerHTML = files.map((f, i) => `<li><svg class="i"><use href="#i-file"/></svg><span>${esc(f.file.name)}</span>
    <small>${f.file.size < 1024 ? '<1' : (f.file.size / 1024).toFixed(0)} KB${f.chars ? ` · about ${f.chars.toLocaleString()} characters` : ''}</small>
    <button class="icon-btn" type="button" data-i="${i}" aria-label="Remove ${esc(f.file.name)}"><svg class="i"><use href="#i-x"/></svg></button></li>`).join('');
  kbCount();
}
function addFiles(list) {
  hideErr();
  for (const file of list) {
    if (files.length >= MAX_FILES) { showErr(`Upload at most ${MAX_FILES} files.`); break; }
    if (!/\.(pdf|txt|md|csv)$/i.test(file.name)) { showErr(`${file.name}: upload PDF, TXT, Markdown or CSV files.`); continue; }
    if (file.size > MAX_BYTES) { showErr(`${file.name} is larger than 5 MB.`); continue; }
    const entry = { file, chars: 0 };
    files.push(entry);
    // text files: count their characters now; PDFs are read on the server (counted there)
    if (!/\.pdf$/i.test(file.name)) file.text().then((t) => { entry.chars = t.length; renderFiles(); });
  }
  renderFiles();
}
$('drop').addEventListener('click', () => $('files').click());
$('drop').addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); $('files').click(); } });
$('files').addEventListener('change', () => { addFiles($('files').files); $('files').value = ''; });
['dragenter', 'dragover'].forEach((t) => $('drop').addEventListener(t, (e) => { e.preventDefault(); $('drop').classList.add('over'); }));
['dragleave', 'drop'].forEach((t) => $('drop').addEventListener(t, (e) => { e.preventDefault(); $('drop').classList.remove('over'); }));
$('drop').addEventListener('drop', (e) => addFiles(e.dataTransfer.files));
$('file-list').addEventListener('click', (e) => {
  const b = e.target.closest('[data-i]');
  if (b) { files.splice(Number(b.dataset.i), 1); renderFiles(); }
});

// ---------------------------------------------------------------- example
$('example').addEventListener('click', () => {
  $('name').value = 'Glow Hair Studio';
  $('about').value = 'a hair and beauty salon in Bandra, Mumbai';
  $('voice').value = 'Aoede';
  setHours({ tue: ['10:00', '20:00'], wed: ['10:00', '20:00'], thu: ['10:00', '20:00'], fri: ['10:00', '20:00'], sat: ['09:00', '20:00'], sun: ['10:00', '16:00'] });
  $('services').innerHTML = '';
  [{ name: 'Haircut and blow-dry', minutes: 45, price: '900 rupees' }, { name: 'Hair colour', minutes: 120, price: 'from 3,500 rupees' },
    { name: 'Manicure', minutes: 30, price: '600 rupees' }].forEach(addService);
  $('knowledge').value = 'Address: 4 Hill Road, Bandra West, above the corner bakery. Paid parking on Hill Road.\n'
    + 'We are closed on Mondays.\nStylists: Riya (colour specialist), Imran (cuts), Neha (nails).\n'
    + 'Hair colour needs a patch test 48 hours before the first colour appointment. The patch test is free and takes 5 minutes; walk in any time.\n'
    + 'Students get 10% off on weekdays with a valid ID.\nCancellations: please give 12 hours notice.\nWe accept cash, UPI and cards.';
  $('rules').value = 'Always mention the free patch test when someone books hair colour for the first time.';
  $('handoff').value = 'The salon manager, Priya, during opening hours.';
  kbCount();
});

// ---------------------------------------------------------------- submit
function showErr(msg) { $('err').textContent = msg; $('err').hidden = false; }
function hideErr() { $('err').hidden = true; }

function collect() {
  const name = $('name').value.trim();
  if (!name) { $('name').focus(); throw new Error('Enter the business name.'); }
  const hours = {};
  for (const [key, label] of DAYS) {
    const row = document.querySelector(`.hrow[data-day="${key}"]`);
    if (!row.querySelector('.open').checked) { hours[key] = null; continue; }
    const a = row.querySelector('.from').value; const b = row.querySelector('.to').value;
    if (!a || !b || a >= b) throw new Error(`${label}: the opening time must be before the closing time.`);
    hours[key] = [a, b];
  }
  if (!Object.values(hours).some(Boolean)) throw new Error('Open at least one day.');
  const services = [...document.querySelectorAll('.srow')].map((r) => ({
    name: r.querySelector('.s-name').value.trim(),
    minutes: Number(r.querySelector('.s-min input').value),
    price: r.querySelector('.s-price').value.trim(),
  })).filter((s) => s.name);
  if (!services.length) { document.querySelector('.s-name').focus(); throw new Error('Add at least one service, with a name.'); }
  for (const s of services) if (!(s.minutes >= 5 && s.minutes <= 480)) throw new Error(`${s.name}: minutes must be between 5 and 480.`);
  if ($('knowledge').value.length + files.reduce((t, f) => t + f.chars, 0) > MAX_KB) throw new Error('The knowledge base is over 60,000 characters. Shorten it.');
  return {
    name, about: $('about').value.trim(), timezone: $('tz').value, voice: $('voice').value, hours, services,
    can_book: $('can-book').checked, knowledge: $('knowledge').value, rules: $('rules').value.trim(), handoff: $('handoff').value.trim(),
  };
}

$('form').addEventListener('submit', async (e) => {
  e.preventDefault();
  hideErr();
  let draft;
  try { draft = collect(); } catch (ex) { showErr(ex.message); return; }
  const body = new FormData();
  body.append('draft', JSON.stringify(draft));
  files.forEach((f) => body.append('files', f.file, f.file.name));
  $('create').disabled = true;
  $('create').lastChild.textContent = 'Creating…';
  try {
    const r = await fetch('/api/agents', { method: 'POST', body });
    const out = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(typeof out.detail === 'string' ? out.detail : 'Could not create the receptionist. Check the form and try again.');
    rememberAgent({ id: out.id, name: draft.name });
    location.href = `/call?agent=${encodeURIComponent(out.id)}`;
  } catch (ex) {
    showErr(ex.message);
    $('create').disabled = false;
    $('create').lastChild.textContent = 'Create and call her';
  }
});
