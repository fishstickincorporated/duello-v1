// Add 16 v230 words (slur batch) to the
// "Duello Dictionary" Sheet by targeted row inserts, bottom-up.
// Same safety as expanded/rewrite-sheet-v227.js: full backup first,
// exact read-back verify of column A against curated-current.json,
// baseline advanced only after verify passes. A full clear+rewrite
// for 16 rows a full rewrite would be ~291 API calls; this is 16 inserts + 16 writes.
// Run: node expanded/add-16-words-sheet.js
const fs = require('fs'), path = require('path'), child_process = require('child_process');
const home = '/home/hatch/workspace/duello-botplay';
const EXP = path.join(home, 'expanded');
const GWS = '/opt/hatch/bin/hatch_gws_cli';
const ID = '1ERhgq_sDVegzegfYmcV0MDpZEbJXFRKJ8PdS1qQGciY';
function gws(args) {
  const r = child_process.spawnSync(GWS, args, { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
  if (r.error) throw r.error;
  const out = (r.stdout || '').trim();
  try { return JSON.parse(out); } catch { return { _raw: out, _stderr: (r.stderr || '').trim(), _status: r.status }; }
}
const NEW = ['CUNT', 'CUNTS', 'DAGO', 'DAGOS', 'JAP', 'JAPS', 'KIKE', 'KIKES', 'NIGGA', 'NIGGAS', 'NIGGER', 'NIGGERS', 'SPIC', 'SPICS', 'WETBACK', 'WETBACKS'];
const current = JSON.parse(fs.readFileSync(path.join(EXP, 'curated-current.json'), 'utf8'));
for (const w of NEW) if (!current[w]) { console.error('ERROR: ' + w + ' not in curated-current.json'); process.exit(1); }
const origSorted = Object.keys(current).filter(w => !NEW.includes(w)).sort();
// Insert row for each word, computed against the ORIGINAL sheet state
// (words before it in the original list + 2 for the header row).
// Bottom-up: previously inserted words all sort AFTER the current
// target, so the computed row is correct at insert time, and later
// inserts above push it to its final row.
const jobs = NEW.map(w => {
  const row = 2 + origSorted.filter(x => x < w).length;
  const e = current[w];
  return { w, row, values: [w, e.pos || '', e.def, e.via ? (e.src + ' (via ' + e.via + ')') : e.src] };
}).sort((a, b) => b.row - a.row);
console.log('insert jobs (bottom-up):', jobs.map(j => j.w + '@row' + j.row).join(', '));

// 1. Backup the Sheet as it stands (full A:D, header included).
const backup = gws(['sheets', 'spreadsheets', 'values', 'get', '--params', JSON.stringify({ spreadsheetId: ID, range: 'A1:D' })]);
if (!backup.values) { console.error('ERROR: could not read sheet for backup:', JSON.stringify(backup).slice(0, 500)); process.exit(1); }
console.log('sheet rows before (incl. header):', backup.values.length);
if (backup.values.length !== 145130) { console.error('ERROR: expected 145130 rows (header + 145129), got ' + backup.values.length); process.exit(1); }
fs.writeFileSync(path.join(EXP, 'sheet-backup-2026-12-02-16words.json'), JSON.stringify(backup.values));
console.log('backup saved -> expanded/sheet-backup-2026-12-02-16words.json');

// 2. Insert + write each row, bottom-up.
for (const j of jobs) {
  const ins = gws(['sheets', 'spreadsheets', 'batchUpdate', '--params', JSON.stringify({ spreadsheetId: ID }), '--json', JSON.stringify({ requests: [{ insertDimension: { range: { sheetId: 0, dimension: 'ROWS', startIndex: j.row - 1, endIndex: j.row }, inheritFromBefore: true } }] })]);
  if (ins._raw !== undefined || ins.error) { console.error('ERROR inserting row for ' + j.w + ':', JSON.stringify(ins).slice(0, 500)); process.exit(1); }
  const range = 'A' + j.row + ':D' + j.row;
  const res = gws(['sheets', 'spreadsheets', 'values', 'update', '--params', JSON.stringify({ spreadsheetId: ID, range, valueInputOption: 'RAW' }), '--json', JSON.stringify({ range, values: [j.values] })]);
  if (res._raw !== undefined || res.error) { console.error('ERROR writing row for ' + j.w + ':', JSON.stringify(res).slice(0, 500)); process.exit(1); }
  console.log('inserted ' + j.w + ' at row ' + j.row);
}

// 3. Verify by reading back column A and comparing exactly.
const verify = gws(['sheets', 'spreadsheets', 'values', 'get', '--params', JSON.stringify({ spreadsheetId: ID, range: 'A2:A' })]);
const inSheet = (verify.values || []).map(r => r[0]).filter(Boolean);
const expected = Object.keys(current).sort();
const missing = expected.filter(w => !inSheet.includes(w));
const extra = inSheet.filter(w => !expected.includes(w));
const inOrder = inSheet.length === expected.length && inSheet.every((w, i) => w === expected[i]);
console.log('verify: sheet rows=' + inSheet.length + ' expected=' + expected.length + ' missing=' + missing.length + ' extra=' + extra.length + ' inOrder=' + inOrder);
if (missing.length || extra.length || !inOrder) {
  console.error('SHEET VERIFY FAILED — baseline NOT advanced. missing sample:', missing.slice(0, 10), 'extra sample:', extra.slice(0, 10));
  process.exit(1);
}
// 3b. Verify the 16 rows' full A:D content.
for (const j of jobs) {
  const finalRow = 2 + expected.indexOf(j.w);
  const got = gws(['sheets', 'spreadsheets', 'values', 'get', '--params', JSON.stringify({ spreadsheetId: ID, range: 'A' + finalRow + ':D' + finalRow })]);
  const row = (got.values || [])[0] || [];
  const ok = JSON.stringify(row) === JSON.stringify(j.values);
  console.log('row check ' + j.w + ' @' + finalRow + ': ' + (ok ? 'OK' : 'MISMATCH got=' + JSON.stringify(row) + ' want=' + JSON.stringify(j.values)));
  if (!ok) { console.error('ROW VERIFY FAILED'); process.exit(1); }
}
// 4. Advance the baseline + meta, exactly like rewrite-sheet-v227.js.
fs.copyFileSync(path.join(EXP, 'curated-current.json'), path.join(EXP, 'curated-previous.json'));
const meta = { spreadsheetId: ID, url: 'https://docs.google.com/spreadsheets/d/' + ID + '/edit', rows: expected.length, updatedAt: new Date().toISOString() };
fs.writeFileSync(path.join(EXP, 'dictionary-sheet.md'), JSON.stringify(meta, null, 2) + '\n');
console.log('SHEET UPDATED + VERIFIED. Baseline advanced. Rows: ' + expected.length);
