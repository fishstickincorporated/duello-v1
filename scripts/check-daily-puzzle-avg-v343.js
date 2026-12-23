// Read-only diagnostic (Dec 22, 2026, v343): verify Jeff's Average Daily
// Puzzle score — is it working, how is it calculated, and why does it
// barely move? Replicates the server's avgPuzzleScore (server.js ~1794-1807)
// and the client's rolling30Daily chart (public/app.js ~15305) from
// production rows, so the numbers can be compared with what the app shows.
// Run from /app in the Render shell (pg resolves from /app/node_modules).
// No writes. Pushed to duello-v1 so the shell can fetch it from raw GitHub.
const { Client } = require('pg');
const PUZZLES_URL = 'https://raw.githubusercontent.com/fishstickincorporated/duello-v1/duello-botplay/public/daily-puzzles.json';

(async () => {
  const c = new Client({ connectionString: process.env.DATABASE_URL, ssl: { rejectUnauthorized: false } });
  await c.connect();
  const me = await c.query('SELECT id, username, elo FROM users WHERE id = 12');
  const jeff = me.rows[0] || null;
  const rows = (await c.query('SELECT date, best_score, solved_at FROM daily_puzzle_solves WHERE user_id=$1 ORDER BY date', [12])).rows || [];

  // Optimals are loaded at server startup from public/daily-puzzles.json
  // (server.js ~655-660); fetch the same file so pcts match the server's.
  const res = await fetch(PUZZLES_URL);
  const puzzles = await res.json();
  const opt = new Map();
  for (const [d, e] of Object.entries(puzzles || {})) {
    if (e && typeof e.optimalScore === 'number' && e.optimalScore > 0) opt.set(String(d), e.optimalScore);
  }

  const mean = (xs) => xs.reduce((a, b) => a + b, 0) / xs.length;
  const r1 = (v) => Math.round(v * 10) / 10;
  const pctOf = (r) => {
    const o = opt.get(String(r.date));
    if (typeof o !== 'number' || o <= 0) return null;
    return Math.min(100, Number(r.best_score) / o * 100);
  };

  // Population the server uses: best_score > 0 only (0/null = opened but
  // never played, excluded — server.js ~1782-1784), and only dates with a
  // known optimal (server.js ~1804-1805).
  const excludedZero = rows.filter((r) => !(typeof r.best_score === 'number' && r.best_score > 0)).map((r) => ({ date: String(r.date), best_score: r.best_score }));
  const withPct = [];
  const excludedNoOptimal = [];
  for (const r of rows) {
    if (!(typeof r.best_score === 'number' && r.best_score > 0)) continue;
    const p = pctOf(r);
    if (p === null) { excludedNoOptimal.push({ date: String(r.date), best_score: r.best_score }); continue; }
    withPct.push({
      date: String(r.date),
      best: Number(r.best_score),
      optimal: opt.get(String(r.date)),
      pct: r1(p),
      solvedAt: r.solved_at ? new Date(r.solved_at).toISOString() : null,
    });
  }

  // Server formula (server.js ~1795-1807): sort by solved_at desc (most
  // recent first), take the most recent 30, mean of the per-day pcts,
  // rounded to 1 decimal. This is what /api/me returns as
  // profileStats.aggregate.avgPuzzleScore and what the profile row shows.
  const byRecency = [...withPct].sort((a, b) => (new Date(b.solvedAt || b.date) - new Date(a.solvedAt || a.date)) || String(b.date).localeCompare(String(a.date)));
  const window30 = byRecency.slice(0, 30);
  const avg30 = window30.length ? r1(mean(window30.map((x) => x.pct))) : 0;
  const avgAll = withPct.length ? r1(mean(withPct.map((x) => x.pct))) : 0;

  // Running average after each solve (window = last 30 pcts as of that
  // solve, in solved_at order) — shows how much the number actually moves
  // day to day. Last 10 entries only.
  const bySolveOrder = [...withPct].sort((a, b) => (new Date(a.solvedAt || a.date) - new Date(b.solvedAt || b.date)) || String(a.date).localeCompare(String(b.date)));
  const running = [];
  for (let i = 0; i < bySolveOrder.length; i++) {
    const w = bySolveOrder.slice(Math.max(0, i - 29), i + 1);
    running.push({ date: bySolveOrder[i].date, pct: bySolveOrder[i].pct, avgAfter: r1(mean(w.map((x) => x.pct))), n: w.length });
  }
  const runningLast10 = running.slice(-10).map((x, i, arr) => ({
    ...x,
    delta: i === 0 ? null : r1(x.avgAfter - arr[i - 1].avgAfter),
  }));

  // Client chart (public/app.js ~15305 rolling30Daily): one point per day,
  // the mean of the last 30 solves as of that day, only once >= 3 solves
  // exist. Day key is the device-local date of solved_at (Jeff: Eastern).
  const dayKey = (t) => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(t));
  const pts = bySolveOrder.map((x) => [new Date(x.solvedAt || x.date).getTime(), x.pct]);
  const chart = [];
  let i = 0;
  while (i < pts.length) {
    let j = i;
    const day = dayKey(pts[i][0]);
    while (j + 1 < pts.length && dayKey(pts[j + 1][0]) === day) j++;
    if (j + 1 >= 3) {
      const start = Math.max(0, j - 29);
      let sum = 0;
      for (let k = start; k <= j; k++) sum += pts[k][1];
      chart.push({ date: day, rolling30: r1(sum / (j - start + 1)), n: j - start + 1 });
    }
    i = j + 1;
  }

  // Sensitivity: what one new solve does to the average. With a full
  // 30-window, a new pct P moves it by (P - droppedPct) / 30.
  const dropped = window30.length === 30 ? window30[window30.length - 1] : null;
  const newest = window30[0] || null;

  console.log(JSON.stringify({
    jeff: jeff ? { id: Number(jeff.id), username: jeff.username, elo: Number(jeff.elo) } : null,
    totals: {
      rows: rows.length,
      scoredBestGt0: withPct.length + excludedNoOptimal.length,
      countedInAverage: withPct.length,
      excludedZeroOrNullBest: excludedZero,
      excludedNoKnownOptimal: excludedNoOptimal,
      firstSolve: withPct[0] ? withPct[0].date : null,
      lastSolve: withPct.length ? withPct[withPct.length - 1].date : null,
    },
    // What the app should show (server formula, 1 decimal, %).
    avgPuzzleScore_last30: avg30,
    avgPuzzleScore_allTime: avgAll,
    window: {
      size: window30.length,
      newest: newest ? { date: newest.date, pct: newest.pct } : null,
      oldestInWindow: dropped ? { date: dropped.date, pct: dropped.pct } : null,
      minPctInWindow: window30.length ? Math.min(...window30.map((x) => x.pct)) : null,
      maxPctInWindow: window30.length ? Math.max(...window30.map((x) => x.pct)) : null,
    },
    // Day-to-day movement of the average (last 10 solves).
    runningAverageLast10: runningLast10,
    // Client chart's rolling-30 points (last 10 days with a point).
    chartRolling30Last10: chart.slice(-10),
    chartLastPointEqualsHeader: chart.length ? chart[chart.length - 1].rolling30 === avg30 : null,
    // Full per-date history, oldest first.
    perDatePct: withPct.map((x) => ({ date: x.date, best: x.best, optimal: x.optimal, pct: x.pct })),
  }, null, 2));
  await c.end();
})().catch((e) => { console.error('ERROR', e.message); process.exit(1); });
