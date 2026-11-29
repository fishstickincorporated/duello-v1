// inspect-swiftdrifter-game.js — READ-ONLY investigation (Jeff, Nov 28, 2026).
//
// Jeff's most recent game vs persona @swiftdrifter45: he played his final
// move with ~10 seconds left, then his shot clock expired while he thought
// about his next move — but the recap says that final move was played with
// 0 seconds left. This script prints the stored game so we can tell
// whether the RECORDING is wrong or only the REPLAY DISPLAY is wrong:
//
//   * If the last moveLog entry's clocks.human is ~10s, the recording is
//     right: the bug was purely the replay display (pre-v212
//     replayClocksAt returned the end-of-game clocks at the final step),
//     and the v212 fix (return the last entry's clocks) is correct.
//   * If the last entry's clocks.human is 0, his regular clock was
//     already 0 when he played it and the "~10s" was the 12s byoyomi
//     countdown — which the recap never displays. Then the recap needs
//     to show the shot clock for that move, not the regular clock, and
//     the v212 fix alone does not satisfy the complaint.
//
// SELECTs only — this script never writes, updates, or deletes anything.
// It prints the game, the full moveLog with per-entry clocks, and the
// verdict block. No Elo, no stats, no game data is touched.
//
// HOW TO RUN (Render shell — the production database):
//   Fetch it into the shell the same way repair-sync-elo-v207.js was
//   (Node fetch from the public raw GitHub URL into /app/scripts/),
//   then from /app:
//     node scripts/inspect-swiftdrifter-game.js
//   DATABASE_URL is already set in the Render shell environment.
//   (Do NOT paste a DATABASE_URL value into the shell: the shell's own
//   env already has it; a pasted value would also be a secret in the
//   command history.)
const { Pool } = require('pg');

const USER_ID = 12; // Jeff (@jeff)
const PERSONA = 'swiftdrifter45';

function fmt(ms) {
  if (ms == null) return 'null';
  const s = Math.floor(ms / 1000);
  return Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0') + ' (' + ms + 'ms)';
}

(async () => {
  const dbUrl = process.env.DATABASE_URL;
  if (!dbUrl) { console.error('DATABASE_URL is not set (run this in the Render shell, from /app).'); process.exit(1); }
  const pool = new Pool({ connectionString: dbUrl });
  try {
    const u = await pool.query('SELECT id, username FROM users WHERE id=$1', [USER_ID]);
    console.log('user:', JSON.stringify(u.rows[0] || null));
    // Most recent finished persona games vs @swiftdrifter45 (last 3).
    let games = (await pool.query(
      `SELECT id, bot_type, client_game_id, created_at, updated_at,
              state->'scores' AS scores, state->'winner' AS winner,
              state->'reason' AS reason, state->'status' AS status,
              jsonb_array_length(COALESCE(state->'moveLog', '[]'::jsonb)) AS moves
         FROM games
        WHERE user_id=$1 AND bot_type='persona'
          AND state->'persona'->>'username'=$2
          AND state->>'status'='finished'
        ORDER BY updated_at DESC LIMIT 3`,
      [USER_ID, PERSONA])).rows;
    if (!games.length) {
      console.log('NO finished game found vs @' + PERSONA + ' by username match. Jeff\'s last 5 finished persona games:');
      games = (await pool.query(
        `SELECT id, bot_type, client_game_id, created_at, updated_at,
                state->'persona'->>'username' AS persona,
                state->'scores' AS scores, state->'winner' AS winner,
                state->'reason' AS reason, state->'status' AS status,
                jsonb_array_length(COALESCE(state->'moveLog', '[]'::jsonb)) AS moves
           FROM games
          WHERE user_id=$1 AND bot_type='persona' AND state->>'status'='finished'
          ORDER BY updated_at DESC LIMIT 5`,
        [USER_ID])).rows;
      for (const g of games) console.log('  ', JSON.stringify(g));
      console.log('Pick the right game id above and re-run with GAME_ID=<id> to inspect its moveLog.');
      return;
    }
    for (const g of games) console.log('game:', JSON.stringify(g));
    // Full moveLog of the most recent one (or GAME_ID if given).
    const gameId = process.env.GAME_ID ? parseInt(process.env.GAME_ID, 10) : games[0].id;
    const row = (await pool.query(
      'SELECT id, bot_type, client_game_id, created_at, updated_at, state FROM games WHERE id=$1', [gameId])).rows[0];
    if (!row) { console.log('game id ' + gameId + ' not found.'); return; }
    const st = row.state;
    console.log('\n=== game ' + row.id + ' (bot_type=' + row.bot_type + ', client_game_id=' + (row.client_game_id || 'null — online game') + ') ===');
    console.log('created:', row.created_at, '| updated:', row.updated_at);
    console.log('scores:', JSON.stringify(st.scores), '| winner:', st.winner, '| reason:', st.reason, '| status:', st.status);
    console.log('final clocks:', JSON.stringify(st.clocks));
    console.log('moveSeq:', st.moveSeq, '| lastMoveSide:', st.lastMoveSide);
    const log = Array.isArray(st.moveLog) ? st.moveLog : [];
    console.log('moveLog entries:', log.length);
    log.forEach((e, i) => {
      console.log('  #' + (i + 1) + ' side=' + e.side + ' word=' + (e.mainWord || '') + ' pts=' + e.score +
        ' | clocks human=' + fmt(e.clocks && e.clocks.human) + ' bot=' + fmt(e.clocks && e.clocks.bot));
    });
    // Verdict block: what the recap shows at the final step, old vs v212.
    const last = log[log.length - 1];
    console.log('\n=== verdict ===');
    if (!last) { console.log('moveLog is EMPTY — no move was ever logged; the recap has no per-move clocks at all.'); return; }
    console.log('last entry: #' + log.length + ' side=' + last.side + ' word=' + (last.mainWord || '') +
      ' | its clocks.human (Jeff) = ' + fmt(last.clocks && last.clocks.human) +
      ' | its clocks.bot (persona) = ' + fmt(last.clocks && last.clocks.bot));
    console.log('final game.clocks.human (Jeff) = ' + fmt(st.clocks && st.clocks.human) +
      ' | final game.clocks.bot = ' + fmt(st.clocks && st.clocks.bot));
    console.log('pre-v212 recap at final step showed: human=' + fmt(st.clocks && st.clocks.human) + ' (end-of-game clocks)');
    console.log('v212 recap at final step shows: human=' + fmt(last.clocks && last.clocks.human) + ' (last entry\'s clocks)');
    const lh = last.clocks && last.clocks.human;
    if (typeof lh === 'number' && lh >= 5000 && lh <= 15000) {
      console.log('=> RECORDING IS RIGHT (last entry ~10s). The bug was display-only: the pre-v212 replayClocksAt returned the end-of-game clocks (0) at the final step. The v212 fix addresses exactly this.');
    } else if (lh === 0) {
      console.log('=> LAST ENTRY IS ALREADY 0. Jeff\'s regular clock was 0 when he played that move — the "~10s" was the 12s byoyomi countdown, which the recap never displays. The v212 fix alone does NOT satisfy the complaint: the recap would still show 0. The recap needs to show the shot-clock countdown for a move played in byoyomi (or the entry needs the countdown value recorded on it).');
    } else {
      console.log('=> LAST ENTRY human=' + lh + 'ms — neither ~10s nor 0. Read the per-entry sequence above: find when Jeff\'s clock hit 0 relative to his final move.');
    }
    // When did Jeff's clock hit 0 in the log?
    const zeroIdx = log.findIndex((e) => e.clocks && e.clocks.human === 0);
    if (zeroIdx >= 0) console.log('Jeff\'s clock first reads 0 at entry #' + (zeroIdx + 1) + ' (side=' + log[zeroIdx].side + ', word=' + (log[zeroIdx].mainWord || '') + '). Entries before that show his clock counting down.');
    else console.log('Jeff\'s clock never reads 0 in the moveLog — it only reached 0 after the last logged move (while he thought), which is consistent with interpretation A (~10s regular clock at his final move).');
  } finally {
    await pool.end();
  }
})().catch((e) => { console.error('FAILED:', e); process.exit(1); });
