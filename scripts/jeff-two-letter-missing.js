// Which 2-letter words has Jeff never played? READ-ONLY.
// Run in the Render shell from /app so `pg` resolves:
//   node /tmp/jeff-two-letter-missing.js
// (Fetch it there with Node's built-in fetch from the public raw GitHub URL;
// curl is absent in node:22-slim. DATABASE_URL comes from the Render env.)
// Jeff = user id 12 (username 'jeff').
// Mirrors profileStatsFor exactly: finished games where (user_id=12 OR
// opponent_id=12); Jeff's side is 'human' when user_id=12 (row owner),
// 'bot' when opponent_id=12 (recipient); Fishstick games excluded from
// unique words. Words come from state->moves[mySide][]->words[].
// The 109-word list is the current dictionary's 2-letter words, verified
// from data/words.txt on Dec 9, 2026.
const { Pool } = require('pg');

const JEFF = 12;
const TWO_LETTER = new Set('AA AB AD AE AG AH AI AL AM AN AR AS AT AW AX AY BA BE BI BO BY DA DE DI DO ED EF EH EL EM EN ER ES ET EW EX FA FE FI GI GO HA HE HI HM HO ID IF IN IS IT JO KA KI LA LI LO MA ME MI MM MO MU MY NA NE NO NU OD OE OF OH OI OK OM ON OP OR OS OW OX OY PA PE PI PO QI RE SH SI SO TA TE TI TO UH UM UN UP US UT WE WO XI XU YA YE YO ZA'.split(' '));

async function main() {
  const pool = new Pool({ connectionString: process.env.DATABASE_URL });
  const me = await pool.query('SELECT id, username, elo FROM users WHERE id=$1', [JEFF]);
  console.log('user:', JSON.stringify(me.rows[0]));
  const rows = (await pool.query(
    `SELECT id, user_id, opponent_id, bot_type, state
     FROM games
     WHERE (user_id=$1 OR opponent_id=$1) AND state->>'status'='finished'
     ORDER BY updated_at DESC`,
    [JEFF])).rows;
  console.log('finished games total:', rows.length);

  const played = new Set();
  const playedAll2 = new Set(); // every 2-letter word played, even if not in current dict
  let fishstickSkipped = 0;
  for (const r of rows) {
    const g = typeof r.state === 'string' ? JSON.parse(r.state) : r.state;
    const botType = g.botType || r.bot_type;
    if (botType === 'fishstick') { fishstickSkipped++; continue; }
    const mySide = r.user_id === JEFF ? 'human' : 'bot';
    const moves = (g.moves && g.moves[mySide]) || [];
    for (const m of moves) {
      for (const w of (m.words || [])) {
        if (!w.word) continue;
        if (w.word.length === 2) playedAll2.add(w.word);
        if (w.word.length === 2 && TWO_LETTER.has(w.word)) played.add(w.word);
      }
    }
  }
  console.log('fishstick games skipped:', fishstickSkipped);
  console.log('unique 2-letter words played (all):', playedAll2.size);
  console.log('unique 2-letter words played (in current dict):', played.size);
  const missing = [...TWO_LETTER].filter((w) => !played.has(w)).sort();
  console.log('MISSING (' + missing.length + '):', missing.join(' '));
  const removedPlayed = [...playedAll2].filter((w) => !TWO_LETTER.has(w)).sort();
  console.log('played but NOT in current dict (' + removedPlayed.length + '):', removedPlayed.join(' '));
  await pool.end();
}

main().catch((e) => { console.error('ERROR:', e.message); process.exit(1); });
