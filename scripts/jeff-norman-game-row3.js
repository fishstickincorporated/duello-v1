// Read-only diagnostic v3 for Jeff's game vs "Norman" (Dec 4, 2026).
// v2 found NO game with persona username 'norman' for any user, but the
// client may display the persona's FIRST NAME, not the username.
// Also game 497 (persona calmcompass, Jeff 117) is a candidate — dump its
// move log to check for the ZA +33 move and per-move clocks.
// Run in the Render shell from /app with NODE_PATH=/app/node_modules:
//   NODE_PATH=/app/node_modules node /tmp/jeff-norman-game-row3.js
// READ ONLY — no writes.
const { Pool } = require('pg');
(async () => {
  const pool = new Pool({ connectionString: process.env.DATABASE_URL });
  // 1) Personas named Norman (username or first name)
  const r1 = await pool.query(
    "SELECT id, username, first_name, last_name, elo FROM personas WHERE lower(username) LIKE '%norman%' OR lower(first_name) LIKE '%norman%'"
  );
  console.log('== personas matching norman:', r1.rows.length);
  for (const row of r1.rows) console.log(JSON.stringify(row));
  // 2) Games for user 12 with the exact photo scores (human 117, bot 62)
  const r2 = await pool.query(
    "SELECT id, bot_type, created_at, updated_at, state->>'status' AS status, state->'persona'->>'username' AS persona, state->'clocks' AS clocks, state->'scores' AS scores FROM games WHERE user_id=$1 AND (state->'scores'->>'human')::int=117 AND (state->'scores'->>'bot')::int=62 ORDER BY updated_at DESC LIMIT 5",
    [12]
  );
  console.log('== games user 12 with scores human 117 / bot 62:', r2.rows.length);
  for (const row of r2.rows) console.log(JSON.stringify(row));
  // 3) Game 497 full move log (candidate: Jeff 117, played Dec 4 evening)
  const r3 = await pool.query(
    "SELECT state->'moveLog' AS log, state->'persona' AS persona, state->'clocks' AS clocks, state->'scores' AS scores, state->'turn' AS turn FROM games WHERE id=497"
  );
  const g = r3.rows[0];
  console.log('== game 497 persona:', JSON.stringify(g.persona), '| clocks:', JSON.stringify(g.clocks), '| scores:', JSON.stringify(g.scores), '| turn:', g.turn);
  const log = g.log || [];
  console.log('moveLog entries:', log.length);
  log.forEach((m, i) => {
    console.log('  #' + i + ':', JSON.stringify({ side: m.side, mainWord: m.mainWord, words: (m.words || []).map(w => w.word + '+' + w.score), score: m.score, clocks: m.clocks }));
  });
  await pool.end();
})().catch(e => { console.error('ERROR', e.message); process.exit(1); });
