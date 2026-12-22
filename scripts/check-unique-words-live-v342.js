// Read-only diagnostic (Dec 22, 2026, v342): replicate profileStatsFor's
// Unique Words scan for user 12 (Jeff) per scope, WITH the server's
// current-dictionary filter (WORDS.has), and report the map shape plus
// the client sort's first 12 rows per pill. Run from /app in the Render
// shell (pg resolves from /app/node_modules; data file /app/data/words.txt).
// No writes. Pushed to duello-v1 so the shell can fetch it from raw GitHub.
const { Client } = require('pg');
const fs = require('fs');
(async () => {
  const WORDS = new Set(fs.readFileSync('/app/data/words.txt', 'utf8').split(/\r?\n/).map((w) => w.trim()).filter(Boolean));
  const c = new Client({ connectionString: process.env.DATABASE_URL, ssl: { rejectUnauthorized: false } });
  await c.connect();
  const { rows } = await c.query(
    "SELECT id, state, bot_type, updated_at FROM games WHERE (user_id=$1 OR opponent_id=$1) AND state->>'status'='finished' ORDER BY updated_at DESC",
    [12]
  );
  const updatedAts = new Set(rows.map((r) => (r.updated_at ? new Date(r.updated_at).getTime() : 0)));
  // Unfiltered distinct-word count (the Dec 21 script's number, for comparison).
  const unfiltered = new Set();
  for (const r of rows) {
    let g = r.state;
    if (typeof g === 'string') { try { g = JSON.parse(g); } catch { continue; } }
    const mySide = (g.userId === 12) ? 'human' : 'bot';
    for (const m of ((g.moves && g.moves[mySide]) || [])) for (const w of (m.words || [])) if (w.word) unfiltered.add(w.word);
  }
  // Client sort replica (public/app.js sortUniqueWords).
  function sortUnique(words, fp, sort) {
    if (sort === 'az') return [...words].sort();
    const dated = [], undated = [];
    for (const w of words) { const t = fp && fp[w]; if (typeof t === 'number' && t > 0) dated.push([w, t]); else undated.push(w); }
    dated.sort((a, b) => (sort === 'newest' ? b[1] - a[1] : a[1] - b[1]) || a[0].localeCompare(b[0]));
    undated.sort();
    return [...dated.map(([w]) => w), ...undated];
  }
  function scan(mode) {
    const isHumanGame = (g) => g.botType === 'persona' || g.botType === 'human';
    const skip = (g) => (mode === 'vsHumans' && !isHumanGame(g)) || (mode === 'vsBots' && isHumanGame(g));
    const uniq = new Set(); const firstPlayed = {};
    let withMoves = 0, noMoves = 0;
    for (const r of rows) {
      let g = r.state;
      if (typeof g === 'string') { try { g = JSON.parse(g); } catch { continue; } }
      if (!g.botType && r.bot_type) g.botType = r.bot_type;
      if (skip(g)) continue;
      const mySide = (g.userId === 12) ? 'human' : 'bot';
      const moves = (g.moves && g.moves[mySide]) || [];
      if (!moves.length) { noMoves++; continue; }
      withMoves++;
      const fpT = r.updated_at ? new Date(r.updated_at).getTime() : 0;
      for (const m of moves) for (const w of (m.words || [])) {
        if (!w.word) continue;
        uniq.add(w.word);
        if (fpT > 0 && (!firstPlayed[w.word] || fpT < firstPlayed[w.word])) firstPlayed[w.word] = fpT;
      }
    }
    const list = [...uniq].filter((w) => typeof w === 'string' && WORDS.has(w)).sort();
    const map = {};
    for (const w of list) if (firstPlayed[w]) map[w] = firstPlayed[w];
    const vals = new Set(Object.values(map));
    const newest = sortUnique(list, map, 'newest');
    const oldest = sortUnique(list, map, 'oldest');
    return {
      scope: mode, gamesWithMoves: withMoves, gamesNoMoves: noMoves,
      listLength: list.length, mapSize: Object.keys(map).length,
      distinctMapValues: vals.size, missingFromMap: list.length - Object.keys(map).length,
      first12List: list.slice(0, 12),
      first12Newest: newest.slice(0, 12),
      first12Oldest: oldest.slice(0, 12),
      newestEqualsOldest: JSON.stringify(newest) === JSON.stringify(oldest),
      sampleMapEntries: list.slice(0, 5).map((w) => [w, map[w] || null]),
      distinctValuesSample: [...vals].slice(0, 5),
    };
  }
  console.log(JSON.stringify({
    games: rows.length,
    distinctUpdatedAt: updatedAts.size,
    unfilteredDistinctWords: unfiltered.size,
    scopes: [scan('aggregate'), scan('vsBots'), scan('vsHumans')],
  }, null, 2));
  await c.end();
})().catch((e) => { console.error('ERROR', e.message); process.exit(1); });
