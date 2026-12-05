// Read-only diagnostic v2 for Jeff's live game vs Norman (Dec 4, 2026).
// v1 found only 5 active games for user 12 and none was the Norman game,
// so this version looks wider: ANY status, plus games where Jeff is the
// opponent, plus a direct search for persona username 'norman'.
// Run in the Render shell from /app with NODE_PATH=/app/node_modules
// (a script in /tmp cannot resolve `pg` from /app otherwise):
//   NODE_PATH=/app/node_modules node /tmp/jeff-norman-game-row2.js
// READ ONLY — no writes.
const { Pool } = require('pg');
(async () => {
  const pool = new Pool({ connectionString: process.env.DATABASE_URL });
  // 1) All games where Jeff is user_id, any status, newest first
  const r1 = await pool.query(
    "SELECT id, bot_type, bot_elo, created_at, updated_at, state->>'status' AS status, state->'persona'->>'username' AS persona, state->'clocks' AS clocks, state->'scores' AS scores, jsonb_array_length(COALESCE(state->'moves', '[]'::jsonb)) AS moves_n, jsonb_array_length(COALESCE(state->'plays', '[]'::jsonb)) AS plays_n, jsonb_array_length(COALESCE(state->'moveLog', '[]'::jsonb)) AS log_n FROM games WHERE user_id=$1 ORDER BY updated_at DESC LIMIT 10",
    [12]
  );
  console.log('== games where user_id=12 (any status), newest first:', r1.rows.length);
  for (const row of r1.rows) {
    console.log(JSON.stringify({ id: row.id, bot_type: row.bot_type, bot_elo: row.bot_elo, status: row.status, persona: row.persona, created: row.created_at, updated: row.updated_at, clocks: row.clocks, scores: row.scores, moves: row.moves_n, plays: row.plays_n, moveLog: row.log_n }));
  }
  // 2) Games where Jeff is the opponent (real-player games)
  const r2 = await pool.query(
    "SELECT id, user_id, bot_type, created_at, updated_at, state->>'status' AS status, state->'persona'->>'username' AS persona, state->'clocks' AS clocks, state->'scores' AS scores FROM games WHERE opponent_id=$1 ORDER BY updated_at DESC LIMIT 5",
    [12]
  );
  console.log('== games where opponent_id=12:', r2.rows.length);
  for (const row of r2.rows) {
    console.log(JSON.stringify({ id: row.id, user_id: row.user_id, bot_type: row.bot_type, status: row.status, persona: row.persona, created: row.created_at, updated: row.updated_at, clocks: row.clocks, scores: row.scores }));
  }
  // 3) Direct search for a Norman persona game, any user, any status
  const r3 = await pool.query(
    "SELECT id, user_id, bot_type, created_at, updated_at, state->>'status' AS status, state->'clocks' AS clocks, state->'scores' AS scores, state->'turn' AS turn, state->'turnStartedAt' AS turnStartedAt FROM games WHERE state->'persona'->>'username'='norman' ORDER BY updated_at DESC LIMIT 5"
  );
  console.log('== games with persona norman (any user):', r3.rows.length);
  for (const row of r3.rows) {
    console.log(JSON.stringify({ id: row.id, user_id: row.user_id, bot_type: row.bot_type, status: row.status, created: row.created_at, updated: row.updated_at, clocks: row.clocks, scores: row.scores, turn: row.turn, turnStartedAt: row.turnStartedAt }));
  }
  await pool.end();
})().catch(e => { console.error('ERROR', e.message); process.exit(1); });
