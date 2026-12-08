/**
 * Student Fee Dashboard — Google Apps Script backend
 * -------------------------------------------------
 * Paste this file into the spreadsheet's Apps Script editor
 * (Extensions → Apps Script), set the ADMIN_KEY script property,
 * then Deploy → New deployment → Web app
 *   Execute as: Me      Who has access: Anyone
 * and paste the /exec URL into the dashboard's Settings.
 *
 * GET  ?sheet=<tab>&callback=<fn>  → sheet data (JSONP or JSON)
 * POST {key, sheet, action:'add'|'update', match:{no,name}, values:{colIndex:value}}
 *
 * Every change made from the website is also appended as a new row
 * in the "Activity Log" tab (created automatically).
 */

const ADMIN_KEY_PROPERTY = 'ADMIN_KEY';
const LOG_SHEET_NAME = 'Activity Log';

/* ---------------- read ---------------- */
function doGet(e) {
  const p = (e && e.parameter) || {};
  let out;
  try {
    out = readSheet_(p.sheet);
  } catch (err) {
    out = { ok: false, error: String((err && err.message) || err) };
  }
  return respond_(out, p.callback);
}

function readSheet_(name) {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const sh = getSheet_(ss, name);
  const values = sh.getDataRange().getValues();
  const h = findHeaderRow_(values);
  const title = h > 0 ? String(values[0].find(function (v) { return String(v).trim(); }) || '') : '';
  return {
    ok: true,
    sheet: sh.getName(),
    sheets: ss.getSheets().map(function (s) { return s.getName(); })
      .filter(function (n) { return n !== LOG_SHEET_NAME; }),
    title: title,
    headers: values[h].map(function (v) { return String(v); }),
    rows: values.slice(h + 1).map(function (r) { return r.map(serialize_); }),
    fetchedAt: new Date().toISOString(),
  };
}

/* ---------------- write ---------------- */
function doPost(e) {
  let out;
  const lock = LockService.getScriptLock();
  try {
    const body = JSON.parse((e && e.postData && e.postData.contents) || '{}');
    const key = PropertiesService.getScriptProperties().getProperty(ADMIN_KEY_PROPERTY);
    if (!key) throw new Error('ADMIN_KEY is not set. Add it under Project Settings → Script Properties.');
    if (body.key !== key) throw new Error('Wrong admin key. Check it in the dashboard Settings.');

    lock.waitLock(20000);
    const ss = SpreadsheetApp.getActiveSpreadsheet();
    const sh = getSheet_(ss, body.sheet);
    const values = cleanValues_(body.values, sh.getLastColumn());

    if (body.action === 'add') out = addStudent_(sh, values);
    else if (body.action === 'update') out = updateStudent_(sh, body.match || {}, values);
    else throw new Error('Unknown action.');

    SpreadsheetApp.flush();
    logActivity_(ss, sh.getName(), body.action, out.no, out.name, out.changes);
    out.ok = true;
  } catch (err) {
    out = { ok: false, error: String((err && err.message) || err) };
  } finally {
    try { lock.releaseLock(); } catch (_) {}
  }
  return respond_(out);
}

function addStudent_(sh, values) {
  const data = sh.getDataRange().getValues();
  const h = findHeaderRow_(data);
  const headers = data[h];
  const nameCol = findCol_(headers, /student\s*name|^name$/i);
  if (nameCol < 0) throw new Error('Could not find the "Student Name" column.');
  if (!String(values[nameCol] || '').trim()) throw new Error('Student name is required.');

  let lastNumRow = -1, emptySlot = -1, maxNo = 0;
  for (let i = h + 1; i < data.length; i++) {
    if (!isNum_(data[i][0])) continue;
    lastNumRow = i;
    maxNo = Math.max(maxNo, Number(data[i][0]));
    if (emptySlot < 0 && !String(data[i][nameCol]).trim()) emptySlot = i;
  }

  const width = sh.getLastColumn();
  let row, no;
  if (emptySlot >= 0) {
    // Fill the first numbered row that has no student yet (e.g. a pre-numbered template).
    row = emptySlot + 1;
    no = Number(data[emptySlot][0]);
  } else if (lastNumRow >= 0) {
    // Insert *inside* the student block so totals/COUNTIF ranges below grow automatically,
    // then move the old last student up and reuse the bottom row for the new student.
    const last = lastNumRow + 1;            // 1-based
    sh.insertRowsBefore(last, 1);
    sh.getRange(last + 1, 1, 1, width).copyTo(sh.getRange(last, 1, 1, width));
    row = last + 1;
    no = maxNo + 1;
    clearRowKeepFormulas_(sh, row, width);
  } else {
    row = h + 2;
    no = 1;
    sh.insertRowBefore(row);
  }

  sh.getRange(row, 1).setValue(no);
  const changes = applyValues_(sh, row, values, headers);
  return { no: no, name: String(values[nameCol]).trim(), row: row, changes: changes };
}

function updateStudent_(sh, match, values) {
  const data = sh.getDataRange().getValues();
  const h = findHeaderRow_(data);
  const headers = data[h];
  const nameCol = findCol_(headers, /student\s*name|^name$/i);
  const wantName = String(match.name || '').trim().toLowerCase();
  let row = -1;
  for (let i = h + 1; i < data.length; i++) {
    if (Number(data[i][0]) === Number(match.no) &&
        String(data[i][nameCol]).trim().toLowerCase() === wantName) { row = i + 1; break; }
  }
  if (row < 0) throw new Error('Student not found — the sheet may have changed. Refresh and try again.');
  const changes = applyValues_(sh, row, values, headers);
  const newName = values[nameCol] !== undefined ? String(values[nameCol]).trim() : String(match.name);
  return { no: Number(match.no), name: newName, row: row, changes: changes };
}

/* ---------------- helpers ---------------- */
function applyValues_(sh, row, values, headers) {
  const changes = [];
  Object.keys(values).forEach(function (k) {
    const col = Number(k) + 1;
    const cell = sh.getRange(row, col);
    if (cell.getFormula()) return;           // never overwrite formula columns (Paid, Collected…)
    cell.setValue(values[k]);
    const label = String(headers[col - 1] || '').trim() || 'Column ' + col;
    changes.push(label + ': ' + (values[k] === true ? 'Paid' : values[k] === false ? 'Unpaid' : values[k]));
  });
  return changes.join(', ');
}

function clearRowKeepFormulas_(sh, row, width) {
  const range = sh.getRange(row, 1, 1, width);
  const formulas = range.getFormulas()[0];
  const vals = range.getValues()[0];
  for (let c = 0; c < width; c++) {
    if (formulas[c]) continue;
    sh.getRange(row, c + 1).setValue(typeof vals[c] === 'boolean' ? false : '');
  }
}

function cleanValues_(values, maxCols) {
  const out = {};
  Object.keys(values || {}).forEach(function (k) {
    const i = Number(k);
    if (!Number.isInteger(i) || i < 1 || i >= Math.max(maxCols + 1, 40)) return; // column A (No.) is managed here
    let v = values[k];
    if (typeof v === 'string') {
      v = v.slice(0, 200);
      if (/^[=+\-@]/.test(v)) v = "'" + v;  // block formula injection
    } else if (typeof v !== 'number' && typeof v !== 'boolean') {
      return;
    }
    out[i] = v;
  });
  return out;
}

function logActivity_(ss, sheetName, action, no, name, changes) {
  let log = ss.getSheetByName(LOG_SHEET_NAME);
  if (!log) {
    log = ss.insertSheet(LOG_SHEET_NAME);
    log.appendRow(['Timestamp', 'Register', 'Action', 'No.', 'Student', 'Changes']);
    log.getRange(1, 1, 1, 6).setFontWeight('bold');
    log.setFrozenRows(1);
  }
  log.appendRow([new Date(), sheetName, action === 'add' ? 'Added student' : 'Updated student', no, name, changes || '']);
}

function getSheet_(ss, name) {
  const sh = name ? ss.getSheetByName(name) : ss.getSheets()[0];
  if (!sh) throw new Error('Sheet tab not found: ' + name);
  return sh;
}

function findHeaderRow_(values) {
  for (let i = 0; i < Math.min(values.length, 8); i++) {
    if (values[i].some(function (v) { return /student\s*name/i.test(String(v)); })) return i;
  }
  return 0;
}

function findCol_(headers, re) {
  for (let i = 0; i < headers.length; i++) if (re.test(String(headers[i]).trim())) return i;
  return -1;
}

function isNum_(v) {
  return typeof v === 'number' ? isFinite(v) : /^\s*\d+\s*$/.test(String(v));
}

function serialize_(v) {
  return v instanceof Date ? v.toISOString() : v;
}

function respond_(obj, callback) {
  const json = JSON.stringify(obj);
  if (callback && /^[\w$.]+$/.test(callback)) {
    return ContentService.createTextOutput(callback + '(' + json + ')')
      .setMimeType(ContentService.MimeType.JAVASCRIPT);
  }
  return ContentService.createTextOutput(json).setMimeType(ContentService.MimeType.JSON);
}
