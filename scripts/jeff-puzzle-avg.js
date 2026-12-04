// Jeff average-puzzle-score check (v243 investigation, Dec 4, 2026).
// READ-ONLY. Run in the Render shell from /app so `pg` resolves:
//   node /tmp/jeff-puzzle-avg.js
// (Fetch it there with Node's built-in fetch from the public raw GitHub URL;
// curl is absent in node:22-slim. DATABASE_URL comes from the Render env.
// daily-puzzles.json is read from /app/public, which is deployed.)
// Jeff = user id 12 (username 'jeff').
// Prints every solve row, then the average three ways:
//   (a) all rows, (b) excluding best_score 0/null (the v232 filter),
//   (c) the v243 percentage average (best / that day's optimal).
const { Pool } = require('pg');
const fs = require('fs');

const JEFF = 12;

async function main() {
  const pool = new Pool({ connectionString: process.env.DATABASE_URL });
  const me = await pool.query('SELECT id, username FROM users WHERE id=$1', [JEFF]);
  console.log('user:', JSON.stringify(me.rows[0]));
  const rows = (await pool.query(
    'SELECT date, best_score, solved_at FROM daily_puzzle_solves WHERE user_id=$1 ORDER BY date',
    [JEFF])).rows;
  console.log('solve rows:', rows.length);
  for (const r of rows) {
    console.log(' ', String(r.date).slice(0, 10), 'best_score=' + JSON.stringify(r.best_score), 'solved_at=' + (r.solved_at ? new Date(r.solved_at).toISOString() : null));
  }
  let optimals = {};
  try { optimals = JSON.parse(fs.readFileSync('/app/public/daily-puzzles.json', 'utf8')); }
  catch (e) { console.log('could not read /app/public/daily-puzzles.json:', e.message); }
  const scored = rows.filter((r) => r && typeof r.best_score === 'number' && r.best_score > 0);
  const allAvg = rows.length ? rows.reduce((a, r) => a + (typeof r.best_score === 'number' ? r.best_score : 0), 0) / rows.length : 0;
  const scoredAvg = scored.length ? scored.reduce((a, r) => a + r.best_score, 0) / scored.length : 0;
  const pcts = [];
  for (const r of scored) {
    const opt = optimals[String(r.date).slice(0, 10)] && optimals[String(r.date).slice(0, 10)].optimalScore;
    if (typeof opt === 'number' && opt > 0) pcts.push(Math.min(100, r.best_score / opt * 100));
  }
  const pctAvg = pcts.length ? pcts.reduce((a, b) => a + b, 0) / pcts.length : 0;
  console.log('---');
  console.log('(a) average with ALL rows (0/null as 0):', Math.round(allAvg * 10) / 10);
  console.log('(b) average excluding 0/null (v232 filter, raw POINTS):', Math.round(scoredAvg * 10) / 10);
  console.log('(c) v243 average PERCENTAGE (best/optimal):', Math.round(pctAvg * 10) / 10, '(from', pcts.length, 'solves with a known optimal)');
  console.log('per-day pcts:', pcts.map((p) => Math.round(p * 10) / 10).join(', '));
  await pool.end();
}
main().catch((e) => { console.error(e); process.exit(1); });
