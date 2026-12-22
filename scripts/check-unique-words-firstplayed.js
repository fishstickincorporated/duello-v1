// Read-only diagnostic (Dec 21, 2026): replicate profileStatsFor's
// aggregate-scope Unique Words scan for user 12 (Jeff) and report how
// many distinct words carry a first-played date. Run from /app in the
// Render shell (pg resolves from /app/node_modules). No writes.
const { Client } = require('pg');
(async () => {
  const c = new Client({ connectionString: process.env.DATABASE_URL, ssl: { rejectUnauthorized: false } });
  await c.connect();
  const { rows } = await c.query(
    "SELECT id, state, bot_type, updated_at FROM games WHERE (user_id=$1 OR opponent_id=$1) AND state->>'status'='finished' ORDER BY updated_at DESC",
    [12]
  );
  const uniq = new Set();
  const firstPlayed = {};
  let withMoves = 0, noMoves = 0, noUpdatedAt = 0;
  for (const r of rows) {
    let g = r.state;
    if (typeof g === 'string') { try { g = JSON.parse(g); } catch { continue; } }
    if (!g.botType && r.bot_type) g.botType = r.bot_type;
    const mySide = (g.userId === 12) ? 'human' : 'bot';
    const moves = (g.moves && g.moves[mySide]) || [];
    if (!moves.length) { noMoves++; continue; }
    withMoves++;
    const fpT = r.updated_at ? new Date(r.updated_at).getTime() : 0;
    if (!fpT) noUpdatedAt++;
    for (const m of moves) {
      for (const w of (m.words || [])) {
        if (!w.word) continue;
        uniq.add(w.word);
        if (fpT > 0 && (!firstPlayed[w.word] || fpT < firstPlayed[w.word])) firstPlayed[w.word] = fpT;
      }
    }
  }
  const dated = Object.keys(firstPlayed).length;
  const undatedSample = [...uniq].filter((w) => !firstPlayed[w]).slice(0, 10);
  console.log(JSON.stringify({
    games: rows.length, withMoves, noMoves, noUpdatedAt,
    distinctWords: uniq.size, dated, undated: uniq.size - dated,
    undatedSample
  }, null, 2));
  await c.end();
})().catch((e) => { console.error('ERROR', e.message); process.exit(1); });
