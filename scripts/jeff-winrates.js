// Jeff win-rate + average-score report (v239 item 7 — Elo calibration).
// READ-ONLY. Run in the Render shell from /app so `pg` resolves:
//   node /tmp/jeff-winrates.js
// (Fetch it there with Node's built-in fetch from the public raw GitHub URL;
// curl is absent in node:22-slim. DATABASE_URL comes from the Render env.)
// Jeff = user id 12 (username 'jeff'). Excludes Fishstick (moves nobody's
// Elo) and reports bot games (Doppelganger/persona) and human games
// separately. Test games (Jeff scoring 0 or super low) are reported both
// ways: raw, and filtered to Jeff's score >= 50.
const { Pool } = require('pg');

const JEFF = 12;
const LOW = 50; // Jeff's score below this = likely a test game

async function main() {
  const pool = new Pool({ connectionString: process.env.DATABASE_URL });
  const me = await pool.query('SELECT id, username, elo, elo_high FROM users WHERE id=$1', [JEFF]);
  console.log('user:', JSON.stringify(me.rows[0]));
  const rows = (await pool.query(
    `SELECT id, bot_type, bot_elo, user_id, opponent_id,
            state->>'status' AS status, state->>'winner' AS winner,
            (state->'scores'->>'human')::int AS s_human,
            (state->'scores'->>'bot')::int AS s_bot,
            state->>'reason' AS reason, updated_at
     FROM games
     WHERE (user_id=$1 OR opponent_id=$1) AND state->>'status'='finished'
     ORDER BY updated_at DESC`,
    [JEFF])).rows;
  console.log('finished games total:', rows.length);

  // Split by opponent type. For bot games Jeff is always 'human'.
  // For human games Jeff is 'human' when user_id=12, 'bot' when opponent_id=12.
  function jeffWon(r) {
    if (r.bot_type === 'human') {
      return r.user_id === JEFF ? r.winner === 'human' : r.winner === 'bot';
    }
    return r.winner === 'human';
  }
  function jeffScore(r) {
    if (r.bot_type === 'human') {
      return r.user_id === JEFF ? r.s_human : r.s_bot;
    }
    return r.s_human;
  }
  function oppScore(r) {
    if (r.bot_type === 'human') {
      return r.user_id === JEFF ? r.s_bot : r.s_human;
    }
    return r.s_bot;
  }
  function report(label, list) {
    const real = list.filter((r) => jeffScore(r) >= LOW);
    const wins = list.filter(jeffWon).length;
    const winsReal = real.filter(jeffWon).length;
    const avg = (xs) => xs.length ? (xs.reduce((a, b) => a + b, 0) / xs.length).toFixed(1) : 'n/a';
    console.log(`\n== ${label} ==`);
    console.log(`  n=${list.length}  wins=${wins} (${list.length ? (100 * wins / list.length).toFixed(1) : 'n/a'}%)  draws=${list.filter((r) => r.winner === 'draw').length}`);
    console.log(`  Jeff avg score=${avg(list.map(jeffScore))}  opp avg score=${avg(list.map(oppScore))}`);
    console.log(`  filtered (Jeff score >= ${LOW}): n=${real.length}  wins=${winsReal} (${real.length ? (100 * winsReal / real.length).toFixed(1) : 'n/a'}%)  Jeff avg=${avg(real.map(jeffScore))}  opp avg=${avg(real.map(oppScore))}`);
    const low = list.filter((r) => jeffScore(r) < LOW);
    if (low.length) console.log(`  low-score (likely test) games excluded by the filter: ${low.length}`);
  }
  report('Doppelganger', rows.filter((r) => r.bot_type === 'doppelganger'));
  report('Fishstick (no Elo — reference only)', rows.filter((r) => r.bot_type === 'fishstick'));
  const personas = rows.filter((r) => r.bot_type === 'persona');
  report('Personas (all Elos)', personas);
  // Persona win rate by opponent-Elo bucket.
  const buckets = [[0, 999], [1000, 1199], [1200, 1299], [1300, 1399], [1400, 1499], [1500, 9999]];
  for (const [lo, hi] of buckets) {
    const b = personas.filter((r) => r.bot_elo >= lo && r.bot_elo <= hi && jeffScore(r) >= LOW);
    if (b.length) {
      const w = b.filter(jeffWon).length;
      console.log(`  persona Elo ${lo}-${hi}: n=${b.length} wins=${w} (${(100 * w / b.length).toFixed(1)}%) Jeff avg=${(b.reduce((a, r) => a + jeffScore(r), 0) / b.length).toFixed(1)} opp avg=${(b.reduce((a, r) => a + oppScore(r), 0) / b.length).toFixed(1)}`);
    }
  }
  report('Humans (real players)', rows.filter((r) => r.bot_type === 'human'));
  // Recent Elo trajectory (last 20 Elo moves).
  const elo = (await pool.query(
    'SELECT elo_after, delta, created_at FROM elo_history WHERE user_id=$1 ORDER BY created_at DESC LIMIT 20',
    [JEFF])).rows;
  console.log('\n== recent Elo (latest first) ==');
  for (const e of elo) console.log(`  ${e.created_at.toISOString().slice(0, 10)} elo_after=${e.elo_after} delta=${e.delta}`);
  await pool.end();
}
main().catch((e) => { console.error('ERR', e); process.exit(1); });
