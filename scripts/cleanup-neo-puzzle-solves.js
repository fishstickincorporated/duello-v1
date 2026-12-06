// Cleanup: remove Jeff's solves copied into Natalie's daily_puzzle_solves record
// by the pre-v257 buggy sync (Dec 6, 2026). Jeff authorized this Dec 6, 2026:
// neither he nor Natalie can say exactly which of the 9 identical dates she
// played, so delete all 9 identical-timestamp rows from Natalie's record.
// The 9 dates are byte-identical to Jeff's rows (same date, same best_score,
// same solved_at to the millisecond) — they cannot be Natalie's own solves.
// Run in the Render shell from /app with NODE_PATH=/app/node_modules:
//   NODE_PATH=/app/node_modules node /tmp/cleanup-neo-puzzle-solves.js
// WRITES to daily_puzzle_solves for user_id 13 (Natalie) ONLY. Jeff's rows
// (user_id 12) are untouched.
const { Pool } = require('pg');
(async () => {
  const pool = new Pool({ connectionString: process.env.DATABASE_URL });
  const dates = ['2026-11-18', '2026-11-19', '2026-11-21', '2026-11-22', '2026-11-23', '2026-11-29', '2026-12-03', '2026-12-05', '2026-12-06'];
  // 1) Confirm the 9 rows exist in Natalie's record before deleting
  const before = await pool.query(
    'SELECT date, best_score, solved_at FROM daily_puzzle_solves WHERE user_id=$1 AND date = ANY($2) ORDER BY date',
    [13, dates]
  );
  console.log('== Natalie rows matching the 9 dates BEFORE delete:', before.rows.length);
  for (const row of before.rows) console.log('  before:', JSON.stringify(row));
  if (before.rows.length !== 9) {
    console.log('== ABORT: expected 9 rows, found ' + before.rows.length + ' — not deleting anything.');
    await pool.end();
    return;
  }
  // 2) Delete them
  const del = await pool.query(
    'DELETE FROM daily_puzzle_solves WHERE user_id=$1 AND date = ANY($2)',
    [13, dates]
  );
  console.log('== Deleted rows:', del.rowCount);
  // 3) Verify: Natalie's remaining rows
  const after = await pool.query(
    'SELECT date, best_score, solved_at FROM daily_puzzle_solves WHERE user_id=$1 ORDER BY date',
    [13]
  );
  console.log('== Natalie daily_puzzle_solves count AFTER delete:', after.rows.length);
  for (const row of after.rows) console.log('  after:', JSON.stringify(row));
  // 4) Confirm Jeff's rows are untouched
  const jeff = await pool.query(
    'SELECT COUNT(*) AS n FROM daily_puzzle_solves WHERE user_id=$1',
    [12]
  );
  console.log('== Jeff daily_puzzle_solves count (must still be 18):', jeff.rows[0].n);
  await pool.end();
})().catch((e) => { console.error('ERROR:', e.message); process.exit(1); });
