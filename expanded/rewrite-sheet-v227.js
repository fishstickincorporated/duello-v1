// v227 Dictionary Sheet full rewrite (Dec 2, 2026).
//
// Why a rewrite instead of the pipeline's --update-sheet:
// - The Sheet's state is fully known (read-only snapshot Dec 2):
//   129,608 word rows (header row 1 + 129,608), all unique, no
//   duplicates; 920 of the Nov 28 batch of 1,277 are present (F-Z),
//   357 never landed; every stored definition is in the OLD format
//   (trailing period, e.g. "rough, cindery lava." — curated-previous
//   holds that format, curated-current holds the v212 format without
//   it), so a plain --update-sheet would compute changed=128,688.
// - --update-sheet inserts added rows ONE AT A TIME (insertDimension
//   + values.update per word = 2 API calls per word). 15,510 added
//   rows (357 + 15,153) would be ~31,000 calls — the Nov 28 run died
//   partway through 1,277 the same way (920 landed).
// - A clear + full sorted rewrite is ~291 values.update calls of 500
//   rows each, lands the exact final state (no duplicates, no stale
//   rows, sorted order), and is idempotent: re-running it reproduces
//   the same Sheet from curated-current.json.
// Safety:
// - Backs up the Sheet's full A:D values to
//   expanded/sheet-backup-2026-12-02.json BEFORE clearing.
// - Verifies by reading back column A and comparing the exact word
//   list (count, set, order) against curated-current.json.
// - The baseline (curated-previous.json) is advanced ONLY after the
//   verify passes, exactly like runUpdateSheet.
// - Dry run: node expanded/rewrite-sheet-v227.js --dry-run (prints
//   counts, makes no API calls).
// Run: node expanded/rewrite-sheet-v227.js
const fs = require('fs'), path = require('path'), child_process = require('child_process');
const home = '/home/hatch/workspace/duello-botplay';
const EXP = path.join(home, 'expanded');
const GWS = '/opt/hatch/bin/hatch_gws_cli';
const ID = '1ERhgq_sDVegzegfYmcV0MDpZEbJXFRKJ8PdS1qQGciY';
const CHUNK = 500;
const dryRun = process.argv.includes('--dry-run');
function gws(args) {
  const r = child_process.spawnSync(GWS, args, { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
  if (r.error) throw r.error;
  const out = (r.stdout || '').trim();
  try { return JSON.parse(out); } catch { return { _raw: out, _stderr: (r.stderr || '').trim(), _status: r.status }; }
}
function sheetRows(resolved) {
  return Object.keys(resolved).sort().map(w => {
    const e = resolved[w];
    const src = e.via ? (e.src + ' (via ' + e.via + ')') : e.src;
    return [w, e.pos || '', e.def, src];
  });
}
const current = JSON.parse(fs.readFileSync(path.join(EXP, 'curated-current.json'), 'utf8'));
const rows = sheetRows(current);
console.log('curated-current entries:', Object.keys(current).length, '| rows to write:', rows.length);
if (dryRun) { console.log('DRY RUN — no API calls made'); process.exit(0); }
// 1. Backup the Sheet as it stands (full A:D, header included).
const backup = gws(['sheets', 'spreadsheets', 'values', 'get', '--params', JSON.stringify({ spreadsheetId: ID, range: 'A1:D' })]);
if (!backup.values) { console.error('ERROR: could not read sheet for backup:', JSON.stringify(backup).slice(0, 500)); process.exit(1); }
fs.writeFileSync(path.join(EXP, 'sheet-backup-2026-12-02.json'), JSON.stringify(backup.values));
console.log('backup saved: ' + backup.values.length + ' rows (incl. header) -> expanded/sheet-backup-2026-12-02.json');
// 1b. Expand the grid if needed: the Sheet's rowCount was 130,001 and
// the v227 rewrite needs 145,125 (header + 145,124 rows). Without this,
// values.update fails at row 130,002 ("exceeds grid limits"). Set to
// rows + 1,000 headroom so future additions fit without another resize.
const meta0 = gws(['sheets', 'spreadsheets', 'get', '--params', JSON.stringify({ spreadsheetId: ID, fields: 'sheets.properties' })]);
const grid = (meta0.sheets && meta0.sheets[0] && meta0.sheets[0].properties.gridProperties) || {};
const needRows = rows.length + 1000;
if (!grid.rowCount || grid.rowCount < needRows) {
  const exp = gws(['sheets', 'spreadsheets', 'batchUpdate', '--params', JSON.stringify({ spreadsheetId: ID }), '--json', JSON.stringify({ requests: [{ updateSheetProperties: { properties: { sheetId: 0, gridProperties: { rowCount: needRows } }, fields: 'gridProperties.rowCount' } }] })]);
  console.log('grid expanded: rowCount ' + (grid.rowCount || '?') + ' -> ' + needRows + ':', JSON.stringify(exp).slice(0, 200));
} else {
  console.log('grid rowCount ' + grid.rowCount + ' already fits ' + rows.length + ' rows');
}
// 2. Clear the data area (header row 1 stays). Clear is safer than
// deleting rows: no row-index shifting, and the write below starts at A2.
const cleared = gws(['sheets', 'spreadsheets', 'values', 'clear', '--params', JSON.stringify({ spreadsheetId: ID, range: 'A2:D' })]);
console.log('cleared A2:D:', JSON.stringify(cleared).slice(0, 200));
// 3. Write all rows in 500-row chunks (values.update per chunk; the
// --json argv stays well under the 128KB kernel limit).
let written = 0;
for (let i = 0; i < rows.length; i += CHUNK) {
  const chunk = rows.slice(i, i + CHUNK);
  const start = i + 2, end = i + chunk.length + 1;
  const range = 'A' + start + ':D' + end;
  const res = gws(['sheets', 'spreadsheets', 'values', 'update', '--params', JSON.stringify({ spreadsheetId: ID, range, valueInputOption: 'RAW' }), '--json', JSON.stringify({ range, values: chunk })]);
  if (res._raw !== undefined || res.error) { console.error('ERROR writing chunk at row ' + start + ':', JSON.stringify(res).slice(0, 500)); process.exit(1); }
  written += chunk.length;
  if ((i / CHUNK) % 20 === 0) console.log('wrote rows ' + start + '-' + end + ' (' + written + '/' + rows.length + ')');
}
console.log('wrote ' + written + ' rows total');
// 4. Verify by reading back column A and comparing exactly.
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
// 5. Advance the baseline + meta, exactly like runUpdateSheet.
fs.copyFileSync(path.join(EXP, 'curated-current.json'), path.join(EXP, 'curated-previous.json'));
const meta = { spreadsheetId: ID, url: 'https://docs.google.com/spreadsheets/d/' + ID + '/edit', rows: rows.length, updatedAt: new Date().toISOString() };
fs.writeFileSync(path.join(EXP, 'dictionary-sheet.md'), JSON.stringify(meta, null, 2) + '\n');
console.log('SHEET REWRITTEN + VERIFIED. Baseline advanced. Rows: ' + rows.length);
