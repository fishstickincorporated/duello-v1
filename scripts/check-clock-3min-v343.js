// Read-only diagnostic (Dec 22, 2026, analysis): Jeff's clock experience in
// persona/bot games, and a model of what a 3:00 clock would do.
// Reads finished games for user 12 from production. No writes.
// Run from /app in the Render shell (pg resolves from /app/node_modules).
// Pushed to duello-v1 so the shell can fetch it from raw GitHub.
const { Client } = require('pg');

const pct = (arr, p) => {
  if (!arr.length) return null;
  const s = [...arr].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))];
};
const median = (arr) => pct(arr, 50);
const mean = (arr) => (arr.length ? arr.reduce((a, b) => a + b, 0) / arr.length : null);
const r1 = (v) => (v == null ? null : Math.round(v * 10) / 10);

(async () => {
  const c = new Client({ connectionString: process.env.DATABASE_URL, ssl: { rejectUnauthorized: false } });
  await c.connect();
  const me = await c.query('SELECT id, username, elo FROM users WHERE id = 12');
  const jeff = me.rows[0] || null;

  const rows = (await c.query(
    `SELECT id, bot_type, bot_elo, state, created_at, updated_at FROM games
     WHERE user_id = $1 AND state->>'status' = 'finished'
     ORDER BY updated_at DESC LIMIT 500`,
    [12]
  )).rows || [];

  const byType = {};
  const personaGames = []; // parsed, for the sim
  let excludedHuman = 0;

  for (const row of rows) {
    let st;
    try { st = row.state || {}; } catch { continue; }
    if (st.botType === 'human') { excludedHuman++; continue; }
    if (st.userId !== 12 && st.userId !== '12') continue; // Jeff is the owner in these rows
    const bt = st.botType || row.bot_type || 'unknown';
    const g = (byType[bt] = byType[bt] || {
      n: 0, reasons: {}, winners: {}, durationsMin: [], humanMoves: [], botMoves: [],
      jeffThinkSec: [], botThinkSec: [], timeoutFirst: { persona: 0, jeff: 0, unclear: 0 },
      jeffRemainingAtPersonaTimeoutSec: [], jeffRemainingExactSec: [],
      finalHumanClockSec: [], finalBotClockSec: [],
    });
    g.n++;
    g.reasons[st.reason || 'none'] = (g.reasons[st.reason || 'none'] || 0) + 1;
    g.winners[st.winner || 'none'] = (g.winners[st.winner || 'none'] || 0) + 1;
    const durMin = (new Date(row.updated_at) - new Date(row.created_at)) / 60000;
    if (Number.isFinite(durMin) && durMin >= 0 && durMin < 120) g.durationsMin.push(durMin);
    const hm = (st.moves && st.moves.human) || [];
    const bm = (st.moves && st.moves.bot) || [];
    g.humanMoves.push(hm.length);
    g.botMoves.push(bm.length);
    if (st.clocks) {
      if (typeof st.clocks.human === 'number') g.finalHumanClockSec.push(st.clocks.human / 1000);
      if (typeof st.clocks.bot === 'number') g.finalBotClockSec.push(st.clocks.bot / 1000);
    }

    // Per-move think from moveLog clock snapshots (v126+): a side's clock
    // only drains on its own turns, so the delta in that side's clock
    // across the entries up to its move IS its think for that move.
    // Passes deduct a flat 30s and are excluded (not think time).
    const log = Array.isArray(st.moveLog) ? st.moveLog : [];
    const jeffThinks = [];
    const botThinks = [];
    let prev = null;
    for (const e of log) {
      if (!e || !e.clocks || typeof e.clocks.human !== 'number' || typeof e.clocks.bot !== 'number') { prev = e && e.clocks ? e : prev; continue; }
      if (prev && prev.clocks && typeof prev.clocks.human === 'number' && typeof prev.clocks.bot === 'number' && !e.passed) {
        if (e.side === 'human') {
          const t = (prev.clocks.human - e.clocks.human) / 1000;
          if (t >= 0 && t <= 120) { g.jeffThinkSec.push(t); jeffThinks.push(t); }
        } else if (e.side === 'bot') {
          const t = (prev.clocks.bot - e.clocks.bot) / 1000;
          if (t >= 0 && t <= 120) { g.botThinkSec.push(t); botThinks.push(t); }
        }
      }
      prev = e;
    }

    // Who timed out first? Scan moveLog clocks in order for the first
    // entry with a side at 0. Fall back to final clocks + timeoutClocks.
    let first = null;
    for (const e of log) {
      if (!e || !e.clocks) continue;
      const h0 = typeof e.clocks.human === 'number' && e.clocks.human <= 0;
      const b0 = typeof e.clocks.bot === 'number' && e.clocks.bot <= 0;
      if (h0 && b0) { first = 'both'; break; }
      if (h0) { first = 'jeff'; break; }
      if (b0) { first = 'persona'; break; }
    }
    if (!first) {
      const tc = st.timeoutClocks || {};
      if (tc.bot != null && tc.human == null) first = 'persona';
      else if (tc.human != null && tc.bot == null) first = 'jeff';
      else if (st.clocks && st.clocks.human <= 0 && st.clocks.bot > 0) first = 'jeff';
      else if (st.clocks && st.clocks.bot <= 0 && st.clocks.human > 0) first = 'persona';
    }
    if (first === 'persona') g.timeoutFirst.persona++;
    else if (first === 'jeff') g.timeoutFirst.jeff++;
    else g.timeoutFirst.unclear++;

    // Jeff's remaining clock when the persona's clock hit 0.
    // Exact (v334+): timeoutClocks.bot. Otherwise reconstruct: the last
    // moveLog entry's human clock for a persona-first timeout game
    // (Jeff's clock doesn't drain on persona turns, so this is within
    // one of Jeff's own moves of the true value).
    const tc = st.timeoutClocks || {};
    if (typeof tc.bot === 'number') g.jeffRemainingExactSec.push(tc.bot / 1000);
    if (first === 'persona') {
      const last = [...log].reverse().find((e) => e && e.clocks && typeof e.clocks.human === 'number');
      if (last) g.jeffRemainingAtPersonaTimeoutSec.push(last.clocks.human / 1000);
    }

    if (bt === 'persona') personaGames.push({ id: row.id, reason: st.reason, jeffThinks, botThinks, durMin });
  }

  // 3:00 simulation on finished persona games that ended on time.
  // Replay each game's measured per-move think sequence against 180s
  // clocks; the first side whose cumulative think exceeds 180 times
  // out. Assumes Jeff plays at the same pace and the persona's think
  // sequence is unchanged (its late-game cap under 45s would shorten
  // its last thinks slightly, so this slightly overstates persona
  // timeout speed; the final-move rule is a +/-1 move effect).
  const sim = { n: 0, personaFirst: 0, jeffFirst: 0, jeffRemainingAtPersonaTimeoutSec: [], movesPerGame: [], durationsMin: [] };
  for (const pg of personaGames) {
    if (pg.reason !== 'Shot clock expired' && pg.reason !== 'Final score') continue;
    if (!pg.jeffThinks.length || !pg.botThinks.length) continue;
    // Interleave by move order: the think lists are already in play order
    // per side; pair them by move index (human move i, then bot move i).
    const rounds = Math.max(pg.jeffThinks.length, pg.botThinks.length);
    let tJ = 0, tB = 0, out = null;
    for (let i = 0; i < rounds; i++) {
      if (i < pg.jeffThinks.length) { tJ += pg.jeffThinks[i]; if (tJ > 180) { out = 'jeff'; break; } }
      if (i < pg.botThinks.length) { tB += pg.botThinks[i]; if (tB > 180) { out = 'persona'; break; } }
    }
    if (!out) continue; // neither side exceeded 180 in the recorded moves
    sim.n++;
    if (out === 'persona') { sim.personaFirst++; sim.jeffRemainingAtPersonaTimeoutSec.push(Math.max(0, 180 - tJ)); }
    else sim.jeffFirst++;
    sim.movesPerGame.push(pg.jeffThinks.length + pg.botThinks.length);
    if (Number.isFinite(pg.durMin)) sim.durationsMin.push(pg.durMin);
  }

  const summarize = (g) => ({
    n: g.n,
    reasons: g.reasons,
    winners: g.winners,
    durationMin: { median: r1(median(g.durationsMin)), mean: r1(mean(g.durationsMin)) },
    movesPerGame: { humanMedian: median(g.humanMoves), botMedian: median(g.botMoves) },
    jeffThinkPerMoveSec: { n: g.jeffThinkSec.length, median: r1(median(g.jeffThinkSec)), mean: r1(mean(g.jeffThinkSec)), p75: r1(pct(g.jeffThinkSec, 75)), p90: r1(pct(g.jeffThinkSec, 90)) },
    botThinkPerMoveSec: { n: g.botThinkSec.length, median: r1(median(g.botThinkSec)), mean: r1(mean(g.botThinkSec)), p75: r1(pct(g.botThinkSec, 75)), p90: r1(pct(g.botThinkSec, 90)) },
    timeoutFirst: g.timeoutFirst,
    jeffRemainingAtPersonaTimeoutSec: {
      n: g.jeffRemainingAtPersonaTimeoutSec.length,
      exactTimeoutClocksN: g.jeffRemainingExactSec.length,
      exactMedian: r1(median(g.jeffRemainingExactSec)),
      median: r1(median(g.jeffRemainingAtPersonaTimeoutSec)),
      mean: r1(mean(g.jeffRemainingAtPersonaTimeoutSec)),
      p25: r1(pct(g.jeffRemainingAtPersonaTimeoutSec, 25)),
      p75: r1(pct(g.jeffRemainingAtPersonaTimeoutSec, 75)),
      pctWithin60s: g.jeffRemainingAtPersonaTimeoutSec.length ? Math.round(100 * g.jeffRemainingAtPersonaTimeoutSec.filter((s) => s <= 60).length / g.jeffRemainingAtPersonaTimeoutSec.length) : null,
      pctWithin90s: g.jeffRemainingAtPersonaTimeoutSec.length ? Math.round(100 * g.jeffRemainingAtPersonaTimeoutSec.filter((s) => s <= 90).length / g.jeffRemainingAtPersonaTimeoutSec.length) : null,
    },
    finalClocksSec: { humanMedian: r1(median(g.finalHumanClockSec)), botMedian: r1(median(g.finalBotClockSec)) },
  });

  const out = {
    jeff,
    totals: { finishedRowsRead: rows.length, excludedHumanGames: excludedHuman, byBotType: Object.fromEntries(Object.entries(byType).map(([k, v]) => [k, v.n])) },
    persona: summarize(byType.persona || { n: 0, reasons: {}, winners: {}, durationsMin: [], humanMoves: [], botMoves: [], jeffThinkSec: [], botThinkSec: [], timeoutFirst: { persona: 0, jeff: 0, unclear: 0 }, jeffRemainingAtPersonaTimeoutSec: [], jeffRemainingExactSec: [], finalHumanClockSec: [], finalBotClockSec: [] }),
    competitive: byType.competitive ? summarize(byType.competitive) : null,
    fishstick: byType.fishstick ? summarize(byType.fishstick) : null,
    sim3minPersona: {
      n: sim.n,
      personaTimesOutFirst: sim.personaFirst,
      jeffTimesOutFirst: sim.jeffFirst,
      jeffRemainingAtPersonaTimeoutSec: { median: r1(median(sim.jeffRemainingAtPersonaTimeoutSec)), mean: r1(mean(sim.jeffRemainingAtPersonaTimeoutSec)), p25: r1(pct(sim.jeffRemainingAtPersonaTimeoutSec, 25)), p75: r1(pct(sim.jeffRemainingAtPersonaTimeoutSec, 75)) },
      movesPerGameMedian: median(sim.movesPerGame),
    },
  };
  console.log(JSON.stringify(out, null, 2));
  await c.end();
})().catch((e) => { console.error('ERROR', e && e.message); process.exit(1); });
