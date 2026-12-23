// Read-only diagnostic (Dec 23, 2026, v344): Jeff reports his Unique Words
// screen (build 286, Newest sort) shows AMA, BOWLS, DADOS, DI, FARD, GAME,
// GOD, JOKES at the top — A-Z order, not Newest — and says there is no way
// he just played DI for the first time. Replicate profileStatsFor's v344
// uniqueWordsFirstPlayed map for user 12 (Jeff) with the v344 finishedAtMs
// rule (created_at for synced rows with client_game_id, updated_at
// otherwise), report the CURRENT server map dates for those 8 words, the
// server-side Newest top 12, and — for DI, AMA and GAME — every finished
// game row containing the word on Jeff's side, so the map date can be
// checked against the earliest game that actually contains the word.
// SELECTs only. No writes. Run from /app in the Render shell (pg resolves
// from /app/node_modules; data file /app/data/words.txt). Pushed to
// duello-v1 so the shell can fetch it from raw GitHub.
const { Client } = require('pg');
const fs = require('fs');
(async () => {
  const WORDS = new Set(fs.readFileSync('/app/data/words.txt', 'utf8').split(/\r?\n/).map((w) => w.trim()).filter(Boolean));
  const TARGETS = ['DI', 'AMA', 'BOWLS', 'DADOS', 'FARD', 'GAME', 'GOD', 'JOKES'];
  const c = new Client({ connectionString: process.env.DATABASE_URL, ssl: { rejectUnauthorized: false } });
  await c.connect();
  const { rows } = await c.query(
    "SELECT id, state, bot_type, client_game_id, created_at, updated_at FROM games WHERE (user_id=$1 OR opponent_id=$1) AND state->>'status'='finished' ORDER BY updated_at DESC",
    [12]
  );
  function finishedAtMs(r) {
    const syncFin = r.client_game_id && r.created_at ? new Date(r.created_at).getTime() : 0;
    return syncFin > 0 ? syncFin : (r.updated_at ? new Date(r.updated_at).getTime() : 0);
  }
  function parseState(r) {
    let g = r.state;
    if (typeof g === 'string') { try { g = JSON.parse(g); } catch { return null; } }
    if (!g.botType && r.bot_type) g.botType = r.bot_type;
    return g;
  }
  function mySide(g) { return (g.userId === 12) ? 'human' : 'bot'; }
  function wordsOf(g, side) {
    const out = [];
    for (const m of ((g.moves && g.moves[side]) || [])) for (const w of (m.words || [])) if (w.word) out.push(w.word);
    return out;
  }
  // v344 map replica (aggregate scope): earliest finishedAtMs per word.
  const firstPlayed = {};
  const uniq = new Set();
  for (const r of rows) {
    const g = parseState(r);
    if (!g) continue;
    const fpT = finishedAtMs(r);
    for (const w of wordsOf(g, mySide(g))) {
      uniq.add(w);
      if (fpT > 0 && (!firstPlayed[w] || fpT < firstPlayed[w])) firstPlayed[w] = fpT;
    }
  }
  const list = [...uniq].filter((w) => typeof w === 'string' && WORDS.has(w)).sort();
  const map = {};
  for (const w of list) if (firstPlayed[w]) map[w] = firstPlayed[w];
  function sortUnique(words, fp, sort) {
    if (sort === 'az') return [...words].sort();
    const dated = [], undated = [];
    for (const w of words) { const t = fp && fp[w]; if (typeof t === 'number' && t > 0) dated.push([w, t]); else undated.push(w); }
    dated.sort((a, b) => (sort === 'newest' ? b[1] - a[1] : a[1] - b[1]) || a[0].localeCompare(b[0]));
    undated.sort();
    return [...dated.map(([w]) => w), ...undated];
  }
  const iso = (ms) => (ms ? new Date(ms).toISOString() : null);
  // Per-target: every finished row containing the word on Jeff's side.
  const perWord = {};
  for (const target of TARGETS) {
    const games = [];
    for (const r of rows) {
      const g = parseState(r);
      if (!g) continue;
      if (!wordsOf(g, mySide(g)).includes(target)) continue;
      games.push({
        gameId: r.id,
        botType: g.botType || r.bot_type || null,
        synced: !!r.client_game_id,
        clientGameId: r.client_game_id || null,
        createdAt: r.created_at ? new Date(r.created_at).toISOString() : null,
        updatedAt: r.updated_at ? new Date(r.updated_at).toISOString() : null,
        finishedAtMs: finishedAtMs(r),
        finishedAtIso: iso(finishedAtMs(r)),
        syncLagDays: (r.client_game_id && r.created_at && r.updated_at)
          ? Math.round((new Date(r.updated_at).getTime() - new Date(r.created_at).getTime()) / 86400000 * 10) / 10
          : null,
      });
    }
    games.sort((a, b) => a.finishedAtMs - b.finishedAtMs);
    perWord[target] = {
      mapDateMs: map[target] || null,
      mapDateIso: iso(map[target] || 0),
      gameCount: games.length,
      earliestGame: games[0] || null,
      allGames: games,
    };
  }
  // Also: DI anywhere (either side's moves, any status) — catches a game
  // the aggregate scan could miss (wrong side, unfinished, forfeited).
  const { rows: diAny } = await c.query(
    "SELECT id, state, bot_type, client_game_id, created_at, updated_at FROM games WHERE (user_id=$1 OR opponent_id=$1) ORDER BY updated_at DESC",
    [12]
  );
  const diElsewhere = [];
  for (const r of diAny) {
    const g = parseState(r);
    if (!g) continue;
    const status = g.status || null;
    const inHuman = wordsOf(g, 'human').includes('DI');
    const inBot = wordsOf(g, 'bot').includes('DI');
    if (!inHuman && !inBot) continue;
    const jeffSide = mySide(g);
    if (status === 'finished' && ((jeffSide === 'human' && inHuman) || (jeffSide === 'bot' && inBot))) continue; // already in perWord.DI
    diElsewhere.push({
      gameId: r.id, status, botType: g.botType || r.bot_type || null,
      jeffSide, inHumanMoves: inHuman, inBotMoves: inBot,
      synced: !!r.client_game_id,
      createdAt: r.created_at ? new Date(r.created_at).toISOString() : null,
      updatedAt: r.updated_at ? new Date(r.updated_at).toISOString() : null,
    });
  }
  const newest = sortUnique(list, map, 'newest');
  const oldest = sortUnique(list, map, 'oldest');
  const out = {
    jeff: { id: 12 },
    mapStats: {
      listLength: list.length,
      datedCount: Object.keys(map).length,
      distinctDateValues: new Set(Object.values(map)).size,
      newestTop12: newest.slice(0, 12),
      oldestTop12: oldest.slice(0, 12),
      newestEqualsPhoneTop8: JSON.stringify(newest.slice(0, 8)) === JSON.stringify(['AMA', 'BOWLS', 'DADOS', 'DI', 'FARD', 'GAME', 'GOD', 'JOKES']),
      targetMapDates: Object.fromEntries(TARGETS.map((w) => [w, { ms: map[w] || null, iso: iso(map[w] || 0) }])),
      targetMapDatesAllEqual: new Set(TARGETS.map((w) => map[w] || null)).size === 1,
    },
    perWord,
    diElsewhere,
    finishedRowsRead: rows.length,
  };
  console.log(JSON.stringify(out, null, 2));
  await c.end();
})().catch((e) => { console.error('ERROR', e); process.exit(1); });
