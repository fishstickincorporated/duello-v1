// inspect-jeff-recent-games.js — READ-ONLY investigation (Jeff, Nov 29, 2026).
//
// Jeff says his recent average is ~210 points/game over his last dozen
// or so games. v213 item 2 recalibrates the Elo-to-score curve so a
// 1300-Elo persona averages ~210/game — but only if that ~210 is real.
// This script prints Jeff's last finished games (his score, opponent,
// type, result) and the averages per opponent type, so the ~210 claim
// can be checked before the recalibration ships.
//
// SELECTs only — this script never writes, updates, or deletes anything.
// It prints the games and the averages. No Elo, no stats, no game data
// is touched.
//
// HOW TO RUN (Render shell — the production database):
//   Fetch it into the shell the same way inspect-swiftdrifter-game.js
//   was (Node fetch from the public raw GitHub URL into /app/scripts/),
//   then from /app:
//     node scripts/inspect-jeff-recent-games.js [N]
//   N defaults to 12 (games per average window). DATABASE_URL is
//   already set in the Render shell environment.
//   (Do NOT paste a DATABASE_URL value into the shell: <redacted>
//   env already has it; a pasted value would also be a secret in the
//   command history.)
const { Pool } = require('pg');

const USER_ID = 12; // Jeff (@jeff)
const N = parseInt(process.argv[2] || '12', 10);

(async () => {
  const dbUrl = process.env.DATABASE_URL;
  if (!dbUrl) { console.error('DATABASE_URL is not set (run this in the Render shell, from /app).'); process.exit(1); }
  const pool = new Pool({ connectionString: dbUrl });
  try {
    const u = await pool.query('SELECT id, username, elo FROM users WHERE id=$1', [USER_ID]);
    console.log('user:', JSON.stringify(u.rows[0] || null));
    // Last 30 finished games where Jeff is the primary user. 0-0 bot
    // games are free exits (see isZeroZeroBotGame), not real games.
    const rows = (await pool.query(
      `SELECT id, bot_type, client_game_id, created_at, updated_at,
              state->'persona'->>'username' AS persona,
              state->'scores' AS scores, state->>'winner' AS winner,
              state->>'reason' AS reason, state->>'status' AS status
         FROM games
        WHERE user_id=$1 AND state->>'status'='finished'
          AND NOT (bot_type IN ('fishstick','competitive')
                   AND COALESCE((state->'scores'->>'human')::int, -1) = 0
                   AND COALESCE((state->'scores'->>'bot')::int, -1) = 0)
        ORDER BY updated_at DESC LIMIT 30`,
      [USER_ID])).rows;
    if (!rows.length) { console.log('NO finished games found for user ' + USER_ID + '.'); return; }
    const games = rows.map((r) => {
      const my = (r.scores && typeof r.scores.human === 'number') ? r.scores.human : null;
      const opp = (r.scores && typeof r.scores.bot === 'number') ? r.scores.bot : null;
      const who = r.bot_type === 'persona' ? ('@' + (r.persona || '?'))
        : r.bot_type === 'competitive' ? '@doppelganger'
        : r.bot_type === 'fishstick' ? '@fishstick' : r.bot_type;
      return { id: r.id, when: r.updated_at, type: r.bot_type, opp: who, my, oppScore: opp,
               result: (my == null || opp == null) ? '?' : (my > opp ? 'W' : my < opp ? 'L' : 'D') };
    });
    for (const g of games) console.log('game:', JSON.stringify(g));
    const avg = (list) => list.length ? (list.reduce((a, g) => a + g.my, 0) / list.length).toFixed(1) + ' (n=' + list.length + ')' : 'n/a';
    const scored = games.filter((g) => typeof g.my === 'number');
    console.log('--- averages (Jeff\'s own score) ---');
    console.log('last ' + N + ' overall:            ', avg(scored.slice(0, N)));
    console.log('last ' + N + ' excl Fishstick:     ', avg(scored.filter((g) => g.type !== 'fishstick').slice(0, N)));
    console.log('last ' + N + ' vs personas:        ', avg(scored.filter((g) => g.type === 'persona').slice(0, N)));
    console.log('last ' + N + ' vs Doppelganger:    ', avg(scored.filter((g) => g.type === 'competitive').slice(0, N)));
    console.log('last ' + N + ' vs Fishstick:       ', avg(scored.filter((g) => g.type === 'fishstick').slice(0, N)));
    console.log('last ' + N + ' vs personas+Dopp:   ', avg(scored.filter((g) => g.type === 'persona' || g.type === 'competitive').slice(0, N)));
  } finally {
    await pool.end();
  }
})().catch((e) => { console.error(e); process.exit(1); });
