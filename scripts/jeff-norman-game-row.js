// Read-only diagnostic for Jeff's live game vs Norman (Dec 4, 2026).
// Prints the stored clocks, turn, turnStartedAt, scores, and last moves
// for Jeff's most recent active persona game vs Norman.
// Run in the Render shell from /app so `pg` resolves:
//   node -e "fetch('https://raw.githubusercontent.com/fishstickincorporated/duello-v1/duello-botplay/scripts/jeff-norman-game-row.js').then(r=>r.text()).then(t=>{require('fs').writeFileSync('/tmp/jeff-norman-game-row.js',t);require('/tmp/jeff-norman-game-row.js')})"
// Or: node /tmp/jeff-norman-game-row.js (after fetching it there).
// READ ONLY — no writes.
const { Pool } = require('pg');
(async () => {
  const pool = new Pool({ connectionString: process.env.DATABASE_URL });
  const r = await pool.query(
    "SELECT id, bot_type, bot_elo, created_at, updated_at, state FROM games WHERE user_id=$1 AND state->>'status'='active' ORDER BY updated_at DESC LIMIT 5",
    [12]
  );
  console.log('active games for user 12:', r.rows.length);
  for (const row of r.rows) {
    const s = row.state || {};
    const persona = s.persona || {};
    console.log('---');
    console.log('game id:', row.id, '| bot_type:', row.bot_type, '| bot_elo:', row.bot_elo);
    console.log('persona:', persona.username || null, '| created:', row.created_at, '| updated:', row.updated_at);
    console.log('status:', s.status, '| turn:', s.turn, '| turnStartedAt:', s.turnStartedAt, '| turnStartedAt ISO:', s.turnStartedAt ? new Date(s.turnStartedAt).toISOString() : null);
    console.log('clocks:', JSON.stringify(s.clocks));
    console.log('scores:', JSON.stringify(s.scores));
    const log = s.moveLog || [];
    console.log('moveLog entries:', log.length);
    log.slice(-5).forEach((m, i) => {
      console.log('  last-' + (log.length - 1 - (log.length - 5 + i)) + ':', JSON.stringify({ side: m.side, mainWord: m.mainWord, words: (m.words || []).map(w => w.word), score: m.score, clocks: m.clocks }));
    });
    // Full state keys (for orientation, no big arrays)
    console.log('state keys:', Object.keys(s).join(', '));
  }
  await pool.end();
})().catch(e => { console.error('ERROR', e.message); process.exit(1); });
