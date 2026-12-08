/* =========================================================
   Student Fee Dashboard — live two-way sync with Google Sheets
   ---------------------------------------------------------
   READ  : Apps Script web app (if configured) or the public
           Google Sheets "gviz" endpoint (read-only fallback).
   WRITE : Apps Script web app (apps-script/Code.gs).
   The dashboard re-reads the sheet every few seconds, so edits
   made directly in Google Sheets show up here automatically.
   ========================================================= */

const CONFIG = {
  SHEET_ID: '1UB0it87ny-3_e_2_1ueB_yfdcx45rUXFDRpAaQKC3rA',
  // Tabs offered when no Apps Script URL is set (with Apps Script the list comes from the sheet).
  SHEETS: ['2026 Fee Register', '2027 Fee Register'],
  // Optional: paste your deployed Apps Script web app URL here to enable editing for everyone
  // who opens the site. It can also be set per-browser in Settings.
  APPS_SCRIPT_URL: '',
  DEFAULT_POLL_SECONDS: 20,
};

const MONTHS = ['january', 'february', 'march', 'april', 'may', 'june', 'july',
  'august', 'september', 'october', 'november', 'december'];
const DAYS = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];
const ALL = '__all';
const LS = {
  url: 'sfd.scriptUrl', key: 'sfd.adminKey', poll: 'sfd.pollSec',
  sheet: 'sfd.sheet', theme: 'sfd.theme', phones: 'sfd.showPhones',
};

/* ---------------- state ---------------- */
const state = {
  sheet: localStorage.getItem(LS.sheet) || CONFIG.SHEETS[0],
  month: null,
  raw: null,
  sig: '',
  cols: {},
  months: [],         // [{ name: 'November', index: 6 }]
  students: [],
  sheets: CONFIG.SHEETS.slice(),
  sort: { key: 'no', dir: 1 },
  showPhones: localStorage.getItem(LS.phones) === '1',
  loading: false,
  inflight: 0,
  lastSync: null,
  pollTimer: null,
  editing: null,      // student being edited, or null when adding
};

const settings = {
  get scriptUrl() { return (localStorage.getItem(LS.url) || CONFIG.APPS_SCRIPT_URL || '').trim(); },
  get adminKey() { return localStorage.getItem(LS.key) || ''; },
  get pollSec() { return Number(localStorage.getItem(LS.poll)) || CONFIG.DEFAULT_POLL_SECONDS; },
  get canWrite() { return !!this.scriptUrl; },
};

/* ---------------- helpers ---------------- */
const $ = (id) => document.getElementById(id);
const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const str = (v) => (v === null || v === undefined ? '' : String(v)).trim();
const titleCase = (s) => s.replace(/\b\w/g, (c) => c.toUpperCase());

function num(v) {
  if (typeof v === 'number') return isFinite(v) ? v : 0;
  const n = parseFloat(String(v ?? '').replace(/[^0-9.\-]/g, ''));
  return isFinite(n) ? n : 0;
}
function isNumeric(v) {
  if (typeof v === 'number') return isFinite(v);
  return /^\s*\d+(\.\d+)?\s*$/.test(String(v ?? ''));
}
function toBool(v) {
  if (v === true) return true;
  if (v === false || v === null || v === undefined) return false;
  return /^(true|yes|y|paid|✓|☑|✔|1)$/i.test(String(v).trim());
}
const inr = new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR', maximumFractionDigits: 0 });
const fmtINR = (v) => inr.format(Math.round(v || 0));
function fmtCompact(v) {
  const a = Math.abs(v);
  if (a >= 1e7) return '₹' + +(v / 1e7).toFixed(1) + 'Cr';
  if (a >= 1e5) return '₹' + +(v / 1e5).toFixed(1) + 'L';
  if (a >= 1e3) return '₹' + +(v / 1e3).toFixed(1) + 'k';
  return '₹' + Math.round(v);
}
const fmtTime = (d) => d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
function phoneDigits(p) { return String(p || '').replace(/\D/g, ''); }
function maskPhone(p) {
  const d = phoneDigits(p);
  if (!d) return '';
  return state.showPhones ? d : '••••••' + d.slice(-4);
}
function waLink(s, monthLabel) {
  let d = phoneDigits(s.phone);
  if (!d) return '';
  if (d.length === 10) d = '91' + d;
  const brand = $('brandTitle').textContent;
  const msg = `Hello! This is a gentle reminder from ${brand} that the tuition fee of ${fmtINR(s.fee)}` +
    `${monthLabel ? ' for ' + monthLabel : ''} for ${titleCase(s.name)} is pending. Thank you!`;
  return `https://wa.me/${d}?text=${encodeURIComponent(msg)}`;
}
function classSortKey(c) {
  const n = parseFloat(c);
  return isFinite(n) ? [0, n, c] : [1, 0, c || '~'];
}
function cmp(a, b) {
  if (Array.isArray(a)) {
    for (let i = 0; i < a.length; i++) { const r = cmp(a[i], b[i]); if (r) return r; }
    return 0;
  }
  if (typeof a === 'number' && typeof b === 'number') return a - b;
  return String(a).localeCompare(String(b), undefined, { numeric: true, sensitivity: 'base' });
}

/* ---------------- toasts & sync status ---------------- */
function toast(msg, kind = '') {
  const el = document.createElement('div');
  el.className = 'toast ' + kind;
  el.textContent = msg;
  $('toasts').appendChild(el);
  setTimeout(() => el.remove(), kind === 'bad' ? 6000 : 3500);
}
function setSync(kind, text) {
  const el = $('syncStatus');
  el.className = 'sync ' + kind;
  el.querySelector('.sync-text').textContent = text;
}

/* ---------------- data fetching ---------------- */
function jsonp(buildUrl, timeoutMs = 20000) {
  return new Promise((resolve, reject) => {
    const cb = '__sfd_cb_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
    const script = document.createElement('script');
    const timer = setTimeout(() => { cleanup(); reject(new Error('The sheet took too long to respond.')); }, timeoutMs);
    function cleanup() { clearTimeout(timer); delete window[cb]; script.remove(); }
    window[cb] = (data) => { cleanup(); resolve(data); };
    script.onerror = () => { cleanup(); reject(new Error('Could not reach the sheet. Check the link or sharing settings.')); };
    script.src = buildUrl(cb);
    document.head.appendChild(script);
  });
}

async function fetchViaGviz(sheet) {
  const base = `https://docs.google.com/spreadsheets/d/${CONFIG.SHEET_ID}/gviz/tq`;
  const data = await jsonp((cb) =>
    `${base}?sheet=${encodeURIComponent(sheet)}&tqx=${encodeURIComponent('out:json;responseHandler:' + cb)}&_=${Date.now()}`);
  if (!data || data.status === 'error') {
    const e = data && data.errors && data.errors[0];
    throw new Error((e && (e.detailed_message || e.message)) || 'Google Sheets returned an error.');
  }
  const headers = data.table.cols.map((c) => c.label || '');
  const rows = data.table.rows.map((r) => (r.c || []).map((cell) => (cell ? (cell.v ?? null) : null)));
  return { headers, rows, title: '', sheets: null };
}

async function fetchViaScript(sheet) {
  const url = settings.scriptUrl;
  const data = await jsonp((cb) =>
    `${url}${url.includes('?') ? '&' : '?'}sheet=${encodeURIComponent(sheet)}&callback=${cb}&_=${Date.now()}`);
  if (!data || !data.ok) throw new Error((data && data.error) || 'Apps Script returned an error.');
  return data;
}

async function writeToSheet(payload) {
  if (!settings.canWrite) throw new Error('Connect the Apps Script web app in Settings to edit.');
  state.inflight++;
  setSync('busy', 'Saving…');
  try {
    // text/plain body keeps this a "simple" CORS request that Apps Script accepts.
    const res = await fetch(settings.scriptUrl, {
      method: 'POST',
      body: JSON.stringify({ ...payload, key: settings.adminKey, sheet: state.sheet }),
    });
    let data;
    try { data = await res.json(); } catch { throw new Error('Unexpected reply from Apps Script. Is it deployed with access "Anyone"?'); }
    if (!data.ok) throw new Error(data.error || 'The sheet rejected the change.');
    return data;
  } finally {
    state.inflight--;
  }
}

async function loadData({ silent = false } = {}) {
  if (state.loading) return;
  state.loading = true;
  if (!silent) setSync('busy', 'Syncing…');
  $('refreshBtn').classList.add('spin');
  try {
    const raw = settings.canWrite ? await fetchViaScript(state.sheet) : await fetchViaGviz(state.sheet);
    const sig = JSON.stringify([raw.headers, raw.rows]);
    if (raw.sheets && raw.sheets.length) state.sheets = raw.sheets;
    if (sig !== state.sig) {
      const firstLoad = !state.sig;
      state.sig = sig;
      state.raw = raw;
      buildModel();
      renderAll();
      if (!firstLoad && silent) toast('Google Sheet changed — dashboard updated.', 'good');
    }
    state.lastSync = new Date();
    setSync('live', 'Live · ' + fmtTime(state.lastSync));
    $('footerSync').textContent = `Last synced ${state.lastSync.toLocaleString()} · auto-refresh every ${settings.pollSec}s`;
  } catch (err) {
    setSync('error', 'Sync failed');
    if (!silent || !state.raw) toast(err.message, 'bad');
    if (!state.raw) renderAll();
  } finally {
    state.loading = false;
    $('refreshBtn').classList.remove('spin');
  }
}

function startPolling() {
  clearInterval(state.pollTimer);
  state.pollTimer = setInterval(() => {
    if (!document.hidden && !state.inflight) loadData({ silent: true });
  }, settings.pollSec * 1000);
}

/* ---------------- model ---------------- */
function buildModel() {
  let headers = (state.raw.headers || []).map((h) => str(h));
  let rows = state.raw.rows || [];
  let title = str(state.raw.title);

  // gviz sometimes merges a title row into the header labels ("TITLE … No.").
  if (headers[0] && headers[0].length > 12 && /no\.?$/i.test(headers[0])) {
    title = title || headers[0].replace(/\s*No\.?$/i, '');
    headers[0] = 'No.';
  }
  // If the header row was not detected, look for it in the first rows.
  if (!headers.some((h) => /student\s*name/i.test(h))) {
    const idx = rows.slice(0, 6).findIndex((r) => r.some((c) => /student\s*name/i.test(str(c))));
    if (idx >= 0) {
      if (!title) title = str(headers.find(Boolean));
      headers = rows[idx].map(str);
      rows = rows.slice(idx + 1);
    }
  }

  const find = (fn) => headers.findIndex(fn);
  const cols = {
    no: Math.max(0, find((h) => /^(no\.?|sl\.?\s*no\.?|#|s\.?\s*no\.?)$/i.test(h))),
    name: find((h) => /student\s*name|^name$/i.test(h)),
    day: find((h) => /class\s*day|^day$/i.test(h)),
    cls: find((h) => /class|board|grade|standard/i.test(h) && !/day/i.test(h)),
    phone: find((h) => /phone|mobile|contact|whats\s*app/i.test(h)),
    fee: find((h) => /fee/i.test(h) && !/collect|paid|unpaid|due/i.test(h)),
    note: -1,
  };
  const months = [];
  headers.forEach((h, i) => {
    const k = h.toLowerCase();
    const m = MONTHS.findIndex((mm) => mm === k || mm.slice(0, 3) === k);
    if (m >= 0) months.push({ name: titleCase(MONTHS[m]), index: i });
  });

  const isStudent = (r) => isNumeric(r[cols.no]) && cols.name >= 0 && str(r[cols.name]);
  const studentRows = rows.filter(isStudent);

  // Notes live in the first column without a header to the right of the named columns.
  const lastNamed = headers.reduce((acc, h, i) => (h ? i : acc), -1);
  for (let i = lastNamed + 1; i < Math.max(headers.length, ...studentRows.map((r) => r.length)); i++) {
    if (studentRows.some((r) => str(r[i]))) { cols.note = i; break; }
  }
  if (cols.note < 0) cols.note = lastNamed + 1; // first free column, used for new notes

  const students = studentRows.map((r) => {
    const paid = {};
    months.forEach((m) => { paid[m.name] = toBool(r[m.index]); });
    return {
      no: num(r[cols.no]),
      name: str(r[cols.name]),
      cls: cols.cls >= 0 ? str(r[cols.cls]) : '',
      day: cols.day >= 0 ? titleCase(str(r[cols.day]).toLowerCase()) : '',
      phone: cols.phone >= 0 ? phoneDigits(r[cols.phone]) : '',
      fee: cols.fee >= 0 ? num(r[cols.fee]) : 0,
      note: cols.note >= 0 ? str(r[cols.note]) : '',
      paid,
    };
  });

  state.cols = cols;
  state.months = months;
  state.students = students;
  state.title = title;

  // Pick a month: keep the current choice, else this calendar month, else the latest month with payments.
  const names = months.map((m) => m.name);
  if (!state.month || (state.month !== ALL && !names.includes(state.month))) {
    const now = titleCase(MONTHS[new Date().getMonth()]);
    const lastWithData = [...names].reverse().find((n) => students.some((s) => s.paid[n]));
    state.month = names.includes(now) ? now : (lastWithData || names[0] || ALL);
  }
}

function selectedMonths() {
  if (state.month === ALL) return state.months.map((m) => m.name);
  return state.month ? [state.month] : [];
}

function metrics(list, monthNames) {
  let expected = 0, collected = 0, paidCount = 0, unpaidCount = 0;
  for (const s of list) {
    for (const m of monthNames) {
      expected += s.fee;
      if (s.paid[m]) { collected += s.fee; paidCount++; } else unpaidCount++;
    }
  }
  return { expected, collected, outstanding: expected - collected, paidCount, unpaidCount,
    rate: expected ? collected / expected : 0 };
}

/* ---------------- rendering ---------------- */
function renderAll() {
  renderHeader();
  renderSelectors();
  renderKPIs();
  renderCharts();
  renderPending();
  renderFilters();
  renderTable();
  $('setupBanner').hidden = settings.canWrite;
  $('addBtn').disabled = !settings.canWrite;
  $('addBtn').title = settings.canWrite ? 'Add a new student row to the sheet' : 'Connect Apps Script in Settings to add students';
}

function renderHeader() {
  const t = state.title || '';
  const [brand, rest] = t.split('|').map((x) => (x || '').trim());
  $('brandTitle').textContent = brand ? titleCase(brand.toLowerCase()).replace(/'S\b/g, "'s") : 'Student Fee Dashboard';
  $('brandSubtitle').textContent = rest ? rest.replace(/\s*•\s*/g, ' · ').replace(/\s{2,}/g, ' ') : state.sheet;
  document.title = ($('brandTitle').textContent || 'Student Fee') + ' · Dashboard';
}

function renderSelectors() {
  const ss = $('sheetSelect');
  ss.innerHTML = state.sheets.map((n) => `<option ${n === state.sheet ? 'selected' : ''}>${esc(n)}</option>`).join('');
  const ms = $('monthSelect');
  ms.innerHTML = state.months.map((m) => `<option value="${esc(m.name)}" ${m.name === state.month ? 'selected' : ''}>${esc(m.name)}</option>`).join('') +
    (state.months.length > 1 ? `<option value="${ALL}" ${state.month === ALL ? 'selected' : ''}>All months</option>` : '');
  ms.disabled = !state.months.length;
}

function monthLabel() { return state.month === ALL ? 'all months' : state.month || ''; }

function renderKPIs() {
  const months = selectedMonths();
  const active = state.students;
  const m = metrics(active, months);
  const paidStudents = state.month === ALL ? null : active.filter((s) => s.paid[state.month]).length;
  $('kpiStudents').textContent = active.length;
  $('kpiStudentsFoot').textContent = paidStudents === null
    ? `${months.length} months tracked`
    : `${paidStudents} paid · ${active.length - paidStudents} unpaid`;
  $('kpiExpected').textContent = fmtINR(m.expected);
  $('kpiExpectedFoot').textContent = `For ${monthLabel()}`;
  $('kpiCollected').textContent = fmtINR(m.collected);
  $('kpiCollectedFoot').textContent = `✓ ${m.paidCount} payment${m.paidCount === 1 ? '' : 's'} received`;
  $('kpiCollectedFoot').className = 'kpi-foot good';
  $('kpiOutstanding').textContent = fmtINR(m.outstanding);
  $('kpiOutstandingFoot').textContent = `! ${m.unpaidCount} payment${m.unpaidCount === 1 ? '' : 's'} pending`;
  $('kpiOutstandingFoot').className = 'kpi-foot ' + (m.unpaidCount ? 'bad' : 'good');
  $('kpiRate').textContent = (m.rate * 100).toFixed(1) + '%';
  $('kpiRateBar').style.width = (m.rate * 100).toFixed(1) + '%';
}

/* ---------------- charts (hand-built SVG) ---------------- */
function niceMax(v) {
  if (v <= 0) return 1;
  const p = Math.pow(10, Math.floor(Math.log10(v)));
  const f = v / p;
  return (f <= 1 ? 1 : f <= 2 ? 2 : f <= 2.5 ? 2.5 : f <= 5 ? 5 : 10) * p;
}
// Rect with rounded corners on one end only (the data end), per mark spec.
function barPath(x, y, w, h, r, dir) {
  if (w <= 0 || h <= 0) return '';
  r = Math.min(r, dir === 'up' ? w / 2 : h / 2, dir === 'up' ? h : w);
  if (dir === 'up') {
    return `M${x},${y + h}V${y + r}Q${x},${y} ${x + r},${y}H${x + w - r}Q${x + w},${y} ${x + w},${y + r}V${y + h}Z`;
  }
  return `M${x},${y}H${x + w - r}Q${x + w},${y} ${x + w},${y + r}V${y + h - r}Q${x + w},${y + h} ${x + w - r},${y + h}H${x}Z`;
}

const chartData = {}; // tooltip payloads per chart id

function emptyChart(el, msg) { el.innerHTML = `<div class="chart-empty">${esc(msg)}</div>`; }

function verticalStacked(el, items, opts = {}) {
  // items: [{ label, a, b }]  (a = collected, b = outstanding)
  if (!items.length) return emptyChart(el, 'No month columns found in this sheet.');
  const W = Math.max(320, el.clientWidth || 560), H = 260;
  const m = { l: 52, r: 8, t: 16, b: 28 };
  const iw = W - m.l - m.r, ih = H - m.t - m.b;
  const step = niceMax(Math.max(...items.map((d) => d.a + d.b)) / 4);
  const max = step * 4;
  const band = iw / items.length;
  const bw = Math.min(64, band * 0.6);
  const y = (v) => ih - (v / max) * ih;
  let g = '';
  for (let i = 0; i <= 4; i++) {
    const v = (max / 4) * i, yy = m.t + y(v);
    g += `<line class="grid-line" x1="${m.l}" x2="${W - m.r}" y1="${yy}" y2="${yy}"/>` +
      `<text class="axis-text" x="${m.l - 8}" y="${yy + 4}" text-anchor="end">${fmtCompact(v)}</text>`;
  }
  items.forEach((d, i) => {
    const x = m.l + band * i + (band - bw) / 2;
    const ha = (d.a / max) * ih, hb = (d.b / max) * ih;
    const gap = ha > 0 && hb > 0 ? 2 : 0;
    const top = m.t + ih;
    g += `<g class="bar-group">`;
    if (ha > 0) g += `<path class="s1 bar" d="${barPath(x, top - ha, bw, ha, hb > 0 ? 0 : 4, 'up')}"/>`;
    if (hb > 0) g += `<path class="s2 bar" d="${barPath(x, top - ha - hb, bw, Math.max(0, hb - gap), 4, 'up')}"/>`;
    g += `</g>`;
    g += `<text class="axis-text" x="${x + bw / 2}" y="${H - 8}" text-anchor="middle">${esc(d.short || d.label)}</text>`;
    g += `<rect class="hit" data-i="${i}" x="${m.l + band * i}" y="${m.t}" width="${band}" height="${ih}"/>`;
  });
  g += `<line class="baseline" x1="${m.l}" x2="${W - m.r}" y1="${m.t + ih}" y2="${m.t + ih}"/>`;
  el.innerHTML = `<svg viewBox="0 0 ${W} ${H}" width="${W}" height="${H}">${g}</svg>`;
  chartData[el.id] = items.map((d) => ({
    title: d.label,
    rows: [['s1', 'Collected', fmtINR(d.a)], ['s2', 'Outstanding', fmtINR(d.b)],
      [null, 'Rate', d.a + d.b ? ((d.a / (d.a + d.b)) * 100).toFixed(1) + '%' : '–']],
  }));
}

function horizontalBars(el, items, opts = {}) {
  // items: [{ label, a, b? }] — stacked if b provided
  if (!items.length) return emptyChart(el, opts.empty || 'No data yet.');
  const W = Math.max(320, el.clientWidth || 560);
  const rowH = 26, gapY = 8;
  const m = { l: 92, r: 64, t: 4, b: 4 };
  const H = m.t + m.b + items.length * (rowH + gapY) - gapY;
  const iw = W - m.l - m.r;
  const max = Math.max(1, ...items.map((d) => d.a + (d.b || 0)));
  let g = '';
  items.forEach((d, i) => {
    const y = m.t + i * (rowH + gapY);
    const wa = (d.a / max) * iw, wb = ((d.b || 0) / max) * iw;
    const gap = wa > 0 && wb > 0 ? 2 : 0;
    g += `<text class="axis-text" x="${m.l - 10}" y="${y + rowH / 2 + 4}" text-anchor="end">${esc(d.label)}</text>`;
    g += `<g class="bar-group">`;
    if (wa > 0) g += `<path class="s1 bar" d="${barPath(m.l, y, wa, rowH, wb > 0 ? 0 : 4, 'right')}"/>`;
    if (wb > 0) g += `<path class="s2 bar" d="${barPath(m.l + wa + gap, y, Math.max(0, wb - gap), rowH, 4, 'right')}"/>`;
    g += `</g>`;
    g += `<text class="value-text" x="${m.l + wa + wb + 6}" y="${y + rowH / 2 + 4}">${esc(opts.valueLabel ? opts.valueLabel(d) : d.a)}</text>`;
    g += `<rect class="hit" data-i="${i}" x="0" y="${y - gapY / 2}" width="${W}" height="${rowH + gapY}"/>`;
  });
  g += `<line class="baseline" x1="${m.l}" x2="${m.l}" y1="0" y2="${H}"/>`;
  el.innerHTML = `<svg viewBox="0 0 ${W} ${H}" width="${W}" height="${H}">${g}</svg>`;
  chartData[el.id] = items.map(opts.tooltip);
}

function renderCharts() {
  const S = state.students;
  // 1. by month
  verticalStacked($('chartMonths'), state.months.map((mo) => {
    const r = metrics(S, [mo.name]);
    return { label: mo.name, short: mo.name.slice(0, 3), a: r.collected, b: r.outstanding };
  }));

  // 2. by class (selected month)
  const months = selectedMonths();
  $('chartClassSub').textContent = `${titleCase(monthLabel())}, ₹`;
  const byClass = new Map();
  S.forEach((s) => { const k = s.cls || '—'; if (!byClass.has(k)) byClass.set(k, []); byClass.get(k).push(s); });
  const classItems = [...byClass.entries()]
    .sort((x, y) => cmp(classSortKey(x[0]), classSortKey(y[0])))
    .map(([k, list]) => {
      const r = metrics(list, months);
      return { label: k === '—' ? 'Not set' : (isNumeric(k) ? 'Class ' + k : k), a: r.collected, b: r.outstanding, n: list.length, rate: r.rate };
    });
  horizontalBars($('chartClasses'), state.cols.cls >= 0 ? classItems : [], {
    empty: 'This sheet has no class column.',
    valueLabel: (d) => (d.rate * 100).toFixed(0) + '%',
    tooltip: (d) => ({ title: `${d.label} · ${d.n} students`, rows: [['s1', 'Collected', fmtINR(d.a)], ['s2', 'Outstanding', fmtINR(d.b)], [null, 'Rate', (d.rate * 100).toFixed(1) + '%']] }),
  });

  // 3. by day
  const dayCounts = new Map();
  S.forEach((s) => { const k = s.day || 'Not set'; dayCounts.set(k, (dayCounts.get(k) || 0) + 1); });
  const dayItems = [...DAYS, 'Not set'].filter((d) => dayCounts.has(d))
    .concat([...dayCounts.keys()].filter((k) => !DAYS.includes(k) && k !== 'Not set'))
    .map((d) => ({ label: d, a: dayCounts.get(d) }));
  horizontalBars($('chartDays'), state.cols.day >= 0 ? dayItems : [], {
    empty: 'This sheet has no class-day column.',
    valueLabel: (d) => d.a,
    tooltip: (d) => ({ title: d.label, rows: [['s1', 'Students', String(d.a)]] }),
  });
}

function renderPending() {
  const months = selectedMonths();
  const list = state.students
    .map((s) => ({ s, due: months.filter((m) => !s.paid[m]) }))
    .filter((x) => x.due.length && x.s.fee >= 0)
    .sort((a, b) => b.s.fee * b.due.length - a.s.fee * a.due.length || cmp(a.s.name, b.s.name));
  $('pendingSub').textContent = `Unpaid for ${monthLabel()} · highest amount first`;
  $('pendingCount').textContent = `! ${list.length} pending`;
  $('pendingList').innerHTML = list.length ? list.map(({ s, due }) => {
    const meta = [s.cls && (isNumeric(s.cls) ? 'Class ' + s.cls : s.cls), s.day, due.length > 1 ? due.length + ' months' : ''].filter(Boolean).join(' · ');
    const wa = waLink({ ...s, fee: s.fee * due.length }, due.join(', '));
    return `<li>
      <div class="who"><strong>${esc(s.name)}</strong><span>${esc(meta)}</span></div>
      <span class="amt">${fmtINR(s.fee * due.length)}</span>
      ${wa ? `<a class="btn ghost remind" href="${esc(wa)}" target="_blank" rel="noopener" title="Send WhatsApp reminder">Remind</a>` : '<span></span>'}
    </li>`;
  }).join('') : `<li class="muted"><span>🎉 Everyone has paid for ${esc(monthLabel())}.</span></li>`;
}

/* ---------------- tooltip ---------------- */
function wireTooltip(el) {
  const tip = $('tooltip');
  el.addEventListener('mousemove', (e) => {
    const t = e.target.closest('.hit');
    const data = t && chartData[el.id] && chartData[el.id][+t.dataset.i];
    if (!data) { tip.hidden = true; return; }
    tip.innerHTML = `<div class="t-title">${esc(data.title)}</div>` + data.rows.map(([cls, k, v]) =>
      `<div class="t-row">${cls ? `<i style="background:var(--series-${cls === 's1' ? 1 : 2})"></i>` : '<i></i>'}${esc(k)}<b>${esc(v)}</b></div>`).join('');
    tip.hidden = false;
    const r = tip.getBoundingClientRect();
    let x = e.clientX + 14, y = e.clientY + 14;
    if (x + r.width > innerWidth - 8) x = e.clientX - r.width - 14;
    if (y + r.height > innerHeight - 8) y = e.clientY - r.height - 14;
    tip.style.left = x + 'px'; tip.style.top = y + 'px';
  });
  el.addEventListener('mouseleave', () => { tip.hidden = true; });
}

/* ---------------- filters & table ---------------- */
function renderFilters() {
  const keepC = $('classFilter').value, keepD = $('dayFilter').value;
  const classes = [...new Set(state.students.map((s) => s.cls).filter(Boolean))].sort((a, b) => cmp(classSortKey(a), classSortKey(b)));
  $('classFilter').innerHTML = '<option value="">All classes</option>' +
    classes.map((c) => `<option value="${esc(c)}">${esc(isNumeric(c) ? 'Class ' + c : c)}</option>`).join('');
  $('classFilter').value = classes.includes(keepC) ? keepC : '';
  $('classFilter').hidden = state.cols.cls < 0;
  $('classList').innerHTML = classes.map((c) => `<option value="${esc(c)}">`).join('');

  const days = [...new Set(state.students.map((s) => s.day).filter(Boolean))].sort((a, b) => DAYS.indexOf(a) - DAYS.indexOf(b));
  $('dayFilter').innerHTML = '<option value="">All days</option>' + days.map((d) => `<option>${esc(d)}</option>`).join('');
  $('dayFilter').value = days.includes(keepD) ? keepD : '';
  $('dayFilter').hidden = state.cols.day < 0;

  $('phoneToggle').hidden = state.cols.phone < 0;
  $('statusFilter').options[1].textContent = `Paid (${monthLabel()})`;
  $('statusFilter').options[2].textContent = `Unpaid (${monthLabel()})`;
}

function filteredStudents() {
  const q = $('searchInput').value.trim().toLowerCase();
  const c = $('classFilter').value, d = $('dayFilter').value, st = $('statusFilter').value;
  const months = selectedMonths();
  let list = state.students.filter((s) => {
    if (c && s.cls !== c) return false;
    if (d && s.day !== d) return false;
    if (st) {
      const allPaid = months.length && months.every((m) => s.paid[m]);
      if (st === 'paid' && !allPaid) return false;
      if (st === 'unpaid' && allPaid) return false;
    }
    if (q && !(`${s.name} ${s.phone} ${s.note} ${s.cls} ${s.day} ${s.no}`.toLowerCase().includes(q))) return false;
    return true;
  });
  const { key, dir } = state.sort;
  const val = (s) => {
    if (key.startsWith('m:')) return s.paid[key.slice(2)] ? 1 : 0;
    if (key === 'cls') return classSortKey(s.cls);
    if (key === 'day') return DAYS.indexOf(s.day) < 0 ? 99 : DAYS.indexOf(s.day);
    return s[key];
  };
  list.sort((a, b) => dir * cmp(val(a), val(b)) || a.no - b.no);
  return list;
}

function tableColumns() {
  const c = state.cols;
  const cols = [{ key: 'no', label: 'No.', cls: 'num' }, { key: 'name', label: 'Student' }];
  if (c.cls >= 0) cols.push({ key: 'cls', label: 'Class' });
  if (c.day >= 0) cols.push({ key: 'day', label: 'Day' });
  if (c.phone >= 0) cols.push({ key: 'phone', label: 'Phone' });
  if (c.fee >= 0) cols.push({ key: 'fee', label: 'Fee', cls: 'num' });
  state.months.forEach((m) => cols.push({ key: 'm:' + m.name, label: state.months.length > 4 ? m.name.slice(0, 3) : m.name, cls: 'center', month: m.name }));
  cols.push({ key: 'note', label: 'Note' });
  cols.push({ key: 'actions', label: '', cls: 'nosort' });
  return cols;
}

function renderTable() {
  const cols = tableColumns();
  const { key, dir } = state.sort;
  $('tableHead').innerHTML = '<tr>' + cols.map((c) =>
    `<th class="${c.cls || ''}" data-sort="${c.cls === 'nosort' ? '' : esc(c.key)}" scope="col">${esc(c.label)}${key === c.key ? `<span class="arrow">${dir > 0 ? '▲' : '▼'}</span>` : ''}</th>`).join('') + '</tr>';

  const list = filteredStudents();
  const canWrite = settings.canWrite;
  const ml = state.month === ALL ? '' : state.month;
  $('tableBody').innerHTML = list.map((s) => {
    const id = esc(s.no + '|' + s.name);
    return `<tr data-id="${id}">` + cols.map((c) => {
      switch (c.key) {
        case 'no': return `<td class="num">${s.no}</td>`;
        case 'name': return `<td class="name">${esc(s.name)}</td>`;
        case 'cls': return `<td>${esc(s.cls)}</td>`;
        case 'day': return `<td>${esc(s.day)}</td>`;
        case 'phone': return `<td>${esc(maskPhone(s.phone))}</td>`;
        case 'fee': return `<td class="num">${s.fee ? fmtINR(s.fee) : '<span class="muted">—</span>'}</td>`;
        case 'note': return `<td class="note" title="${esc(s.note)}">${esc(s.note)}</td>`;
        case 'actions': {
          const wa = !s.paid[ml] && ml ? waLink(s, ml) : '';
          return `<td><span class="row-actions">
            <button class="btn ghost" data-edit="${id}" ${canWrite ? '' : 'disabled title="Connect Apps Script in Settings to edit"'}>Edit</button>
            ${wa ? `<a class="btn ghost" href="${esc(wa)}" target="_blank" rel="noopener" title="WhatsApp reminder">Remind</a>` : ''}
          </span></td>`;
        }
        default: {
          const paid = !!s.paid[c.month];
          return `<td class="center"><input type="checkbox" class="paid-toggle" data-id="${id}" data-month="${esc(c.month)}"
            ${paid ? 'checked' : ''} ${canWrite ? '' : 'disabled'} aria-label="${esc(s.name)} paid for ${esc(c.month)}"
            title="${paid ? 'Paid' : 'Unpaid'} — ${esc(c.month)}"></td>`;
        }
      }
    }).join('') + '</tr>';
  }).join('');
  $('emptyState').hidden = list.length > 0 || !state.raw;
  const total = state.students.length;
  $('tableSub').textContent = state.raw
    ? `Showing ${list.length} of ${total} students${canWrite ? ' · tick a box to mark a fee as paid' : ''}`
    : 'Loading…';
  $('phoneToggle').textContent = state.showPhones ? 'Hide phones' : 'Show phones';
  $('phoneToggle').setAttribute('aria-pressed', String(state.showPhones));
}

function findStudent(id) {
  return state.students.find((s) => s.no + '|' + s.name === id);
}

/* ---------------- writes ---------------- */
async function togglePaid(input) {
  const s = findStudent(input.dataset.id);
  const month = input.dataset.month;
  const col = state.months.find((m) => m.name === month);
  if (!s || !col) return;
  const value = input.checked;
  const prev = s.paid[month];
  s.paid[month] = value;                         // optimistic update
  input.closest('tr').classList.add('saving');
  renderKPIs(); renderCharts(); renderPending();
  try {
    await writeToSheet({ action: 'update', match: { no: s.no, name: s.name }, values: { [col.index]: value } });
    toast(`${titleCase(s.name)} marked ${value ? 'paid' : 'unpaid'} for ${month}.`, 'good');
    await loadData();
  } catch (err) {
    s.paid[month] = prev;
    toast(err.message, 'bad');
    renderAll();
    setSync('error', 'Save failed');
  }
}

function openStudentDialog(student) {
  state.editing = student || null;
  const f = $('studentForm');
  f.reset();
  $('formError').hidden = true;
  $('studentDialogTitle').textContent = student ? `Edit ${titleCase(student.name)}` : 'Add student';
  $('saveBtn').textContent = student ? 'Save changes' : 'Add to sheet';
  f.querySelectorAll('[data-col]').forEach((el) => { el.hidden = state.cols[el.dataset.col] < 0; });
  $('monthChecks').innerHTML = state.months.map((m) =>
    `<label><input type="checkbox" name="m:${esc(m.name)}" ${student && student.paid[m.name] ? 'checked' : ''}>${esc(m.name)}</label>`).join('')
    || '<span class="muted small">No month columns in this sheet.</span>';
  if (student) {
    f.name.value = student.name; f.cls.value = student.cls; f.day.value = DAYS.includes(student.day) ? student.day : '';
    f.phone.value = student.phone; f.fee.value = student.fee || ''; f.note.value = student.note;
  }
  $('studentDialog').showModal();
  f.name.focus();
}

async function saveStudent(e) {
  e.preventDefault();
  const f = $('studentForm');
  const s = state.editing;
  const c = state.cols;
  const fields = {
    name: f.name.value.trim(),
    cls: f.cls.value.trim(),
    day: f.day.value,
    phone: phoneDigits(f.phone.value),
    fee: f.fee.value === '' ? '' : Number(f.fee.value),
    note: f.note.value.trim(),
  };
  if (!fields.name) return showFormError('Student name is required.');
  if (fields.phone && (fields.phone.length < 6 || fields.phone.length > 13)) return showFormError('Phone number looks wrong.');
  if (fields.fee !== '' && (!isFinite(fields.fee) || fields.fee < 0)) return showFormError('Fee must be a positive number.');

  const values = {};
  for (const [k, v] of Object.entries(fields)) {
    if (c[k] < 0) continue;
    const before = s ? (k === 'fee' ? (s.fee || '') : s[k]) : '';
    if (!s || String(before) !== String(v)) values[c[k]] = v;
  }
  state.months.forEach((m) => {
    const v = f.elements['m:' + m.name].checked;
    if (!s || !!s.paid[m.name] !== v) values[m.index] = v;
  });
  if (s && !Object.keys(values).length) { $('studentDialog').close(); return; }

  $('saveBtn').disabled = true;
  $('saveBtn').textContent = 'Saving…';
  try {
    const payload = s
      ? { action: 'update', match: { no: s.no, name: s.name }, values }
      : { action: 'add', values };
    const res = await writeToSheet(payload);
    $('studentDialog').close();
    toast(s ? `Saved changes for ${titleCase(fields.name)}.` : `Added ${titleCase(fields.name)} as No. ${res.no} in the sheet.`, 'good');
    await loadData();
  } catch (err) {
    showFormError(err.message);
    setSync('error', 'Save failed');
  } finally {
    $('saveBtn').disabled = false;
    $('saveBtn').textContent = s ? 'Save changes' : 'Add to sheet';
  }
}
function showFormError(msg) { $('formError').textContent = msg; $('formError').hidden = false; }

/* ---------------- export ---------------- */
function exportCSV() {
  const list = filteredStudents();
  const head = ['No', 'Name', 'Class', 'Day', 'Phone', 'Monthly Fee', ...state.months.map((m) => m.name), 'Note'];
  const rows = list.map((s) => [s.no, s.name, s.cls, s.day, s.phone, s.fee, ...state.months.map((m) => (s.paid[m.name] ? 'Paid' : 'Unpaid')), s.note]);
  const csv = [head, ...rows].map((r) => r.map((v) => `"${String(v ?? '').replace(/"/g, '""')}"`).join(',')).join('\r\n');
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob(['﻿' + csv], { type: 'text/csv;charset=utf-8' }));
  a.download = `${state.sheet.replace(/\W+/g, '_')}_${monthLabel().replace(/\W+/g, '_')}.csv`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

/* ---------------- settings & theme ---------------- */
function openSettings() {
  const f = $('settingsForm');
  f.scriptUrl.value = settings.scriptUrl;
  f.adminKey.value = settings.adminKey;
  f.pollSec.value = String(settings.pollSec);
  $('settingsDialog').showModal();
}
function saveSettings(e) {
  e.preventDefault();
  const f = $('settingsForm');
  const url = f.scriptUrl.value.trim();
  if (url && !/^https:\/\/script\.google(usercontent)?\.com\//.test(url)) {
    toast('That does not look like an Apps Script web app URL.', 'bad');
    return;
  }
  url ? localStorage.setItem(LS.url, url) : localStorage.removeItem(LS.url);
  f.adminKey.value ? localStorage.setItem(LS.key, f.adminKey.value) : localStorage.removeItem(LS.key);
  localStorage.setItem(LS.poll, f.pollSec.value);
  $('settingsDialog').close();
  toast('Settings saved.', 'good');
  state.sig = '';
  startPolling();
  loadData();
}
function applyTheme(t) {
  document.documentElement.dataset.theme = t;
  localStorage.setItem(LS.theme, t);
}

/* ---------------- wiring ---------------- */
function init() {
  applyTheme(localStorage.getItem(LS.theme) || (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'));
  $('sheetLink').href = `https://docs.google.com/spreadsheets/d/${CONFIG.SHEET_ID}/edit`;

  $('sheetSelect').addEventListener('change', (e) => {
    state.sheet = e.target.value;
    localStorage.setItem(LS.sheet, state.sheet);
    state.sig = ''; state.month = null; state.raw = null;
    loadData();
  });
  $('monthSelect').addEventListener('change', (e) => { state.month = e.target.value; renderAll(); });
  $('refreshBtn').addEventListener('click', () => loadData());
  $('themeBtn').addEventListener('click', () => { applyTheme(document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark'); renderCharts(); });
  $('settingsBtn').addEventListener('click', openSettings);
  $('bannerSettingsBtn').addEventListener('click', openSettings);
  $('settingsForm').addEventListener('submit', saveSettings);
  $('clearSettingsBtn').addEventListener('click', () => { $('settingsForm').scriptUrl.value = ''; $('settingsForm').adminKey.value = ''; });

  ['searchInput', 'classFilter', 'dayFilter', 'statusFilter'].forEach((id) =>
    $(id).addEventListener(id === 'searchInput' ? 'input' : 'change', renderTable));
  $('phoneToggle').addEventListener('click', () => {
    state.showPhones = !state.showPhones;
    localStorage.setItem(LS.phones, state.showPhones ? '1' : '0');
    renderTable();
  });
  $('exportBtn').addEventListener('click', exportCSV);
  $('addBtn').addEventListener('click', () => openStudentDialog(null));
  $('studentForm').addEventListener('submit', saveStudent);
  document.querySelectorAll('[data-close]').forEach((b) => b.addEventListener('click', () => b.closest('dialog').close()));

  $('tableHead').addEventListener('click', (e) => {
    const th = e.target.closest('th[data-sort]');
    if (!th || !th.dataset.sort) return;
    const k = th.dataset.sort;
    state.sort = { key: k, dir: state.sort.key === k ? -state.sort.dir : 1 };
    renderTable();
  });
  $('tableBody').addEventListener('change', (e) => {
    if (e.target.classList.contains('paid-toggle')) togglePaid(e.target);
  });
  $('tableBody').addEventListener('click', (e) => {
    const b = e.target.closest('[data-edit]');
    if (b) openStudentDialog(findStudent(b.dataset.edit));
  });

  ['chartMonths', 'chartClasses', 'chartDays'].forEach((id) => wireTooltip($(id)));
  let rt;
  addEventListener('resize', () => { clearTimeout(rt); rt = setTimeout(() => state.raw && renderCharts(), 150); });
  document.addEventListener('visibilitychange', () => { if (!document.hidden && !state.inflight) loadData({ silent: true }); });

  renderSelectors();
  loadData();
  startPolling();
}

document.addEventListener('DOMContentLoaded', init);
