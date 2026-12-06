// Read-only diagnostic for the cross-account puzzle bug + wiped game streak (Dec 6, 2026).
// Jeff deleted + redownloaded the app and it STILL showed his puzzle streak on Natalie's
// account (so the data must be server-side — Natalie's daily_puzzle_solves may contain
// Jeff's solves, uploaded by the buggy pre-v257 sync), AND his game streak on @jeff
// got wiped to 0 after the reinstall.
// Run in the Render shell from /app with NODE_PATH=/app/node_modules:
//   NODE_PATH=/app/node_modules node /tmp/check-puzzle-streak.js
// READ ONLY — no writes.
const { Pool } = require('pg');
(async () => {
  const pool = new Pool({ connectionString: process.env.DATABASE_URL });
  // 1) Find Natalie (@neo) and Jeff (@jeff) user ids
  const r1 = await pool.query(
    "SELECT id, username, name, created_at FROM users WHERE lower(username) IN ('neo','jeff')"
  );
  console.log('== users neo/jeff:', JSON.stringify(r1.rows));
  const neo = r1.rows.find((u) => u.username === 'neo');
  const jeff = r1.rows.find((u) => u.username === 'jeff');
  const neoId = neo ? neo.id : null;
  const jeffId = jeff ? jeff.id : 12;
  // 2) Natalie's daily_puzzle_solves rows (all dates)
  if (neoId != null) {
    const r2 = await pool.query(
      'SELECT date, best_score, solved_at FROM daily_puzzle_solves WHERE user_id=$1 ORDER BY date',
      [neoId]
    );
    console.log('== Natalie daily_puzzle_solves count:', r2.rows.length);
    for (const row of r2.rows) console.log('  neo solve:', JSON.stringify(row));
  } else {
    console.log('== Natalie user NOT FOUND');
  }
  // 3) Jeff's daily_puzzle_solves rows (all dates)
  const r3 = await pool.query(
    'SELECT date, best_score, solved_at FROM daily_puzzle_solves WHERE user_id=$1 ORDER BY date',
    [jeffId]
  );
  console.log('== Jeff daily_puzzle_solves count:', r3.rows.length);
  for (const row of r3.rows) console.log('  jeff solve:', JSON.stringify(row));
  // 4) Jeff's finished games — what /api/games/finished-dates would return
  const r4 = await pool.query(
    "SELECT COUNT(*) AS n FROM games WHERE (user_id=$1 OR opponent_id=$1) AND state->>'status'='finished'",
    [jeffId]
  );
  console.log('== Jeff finished games count:', r4.rows[0].n);
  const r5 = await pool.query(
    "SELECT id, bot_type, updated_at, state->>'status' AS status FROM games WHERE (user_id=$1 OR opponent_id=$1) AND state->>'status'='finished' ORDER BY updated_at DESC LIMIT 15",
    [jeffId]
  );
  console.log('== Jeff 15 most recent finished games:');
  for (const row of r5.rows) console.log('  game:', JSON.stringify(row));
  // 5) Jeff's games by status (to see if any are NOT finished)
  const r6 = await pool.query(
    "SELECT state->>'status' AS status, COUNT(*) AS n FROM games WHERE user_id=$1 OR opponent_id=$1 GROUP BY state->>'status'",
    [jeffId]
  );
  console.log('== Jeff games by status:', JSON.stringify(r6.rows));
  await pool.end();
})().catch((e) => { console.error('ERROR:', e.message); process.exit(1); });
