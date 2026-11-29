// v212 item 14 — persona Elo rescale (Jeff, Nov 28, 2026).
// Rescales ALL 500 persona Elos from their LIVE range to ~50–1550,
// preserving order (linear rescale). Jeff's Elo (users.id 12) and
// every real-user row are NEVER touched — only personas.elo moves.
// No game settlement, no elo_history rows: this is a pure roster
// rescale, run once inside a single transaction (atomic: it commits
// only if every verification passes, else it rolls back).
//
// RUN (Render shell — DATABASE_URL only exists there):
//   node -e "fetch('https://raw.githubusercontent.com/fishstickincorporated/duello-v1/duello-botplay/scripts/migrate-persona-elo-50-1550.js').then(r=>r.text()).then(t=>{require('fs').mkdirSync('/app/scripts',{recursive:true});require('fs').writeFileSync('/app/scripts/migrate-persona-elo-50-1550.js',t);console.log('fetched');})"
//   cd /app && node scripts/migrate-persona-elo-50-1550.js
// (run from /app so `pg` resolves from /app/node_modules; curl is
// absent in node:22-slim, so the fetch above uses Node's built-in.)
// DRY RUN (no writes): node scripts/migrate-persona-elo-50-1550.js --dry-run
//
// Rescale: new_elo = round(50 + (old_elo - live_min) * 1500 / (live_max - live_min))
// live_min / live_max are read from the DB at runtime (the sim has
// been drifting personas since Nov 4, so the live range has already
// moved from the seeded 200/1500 — never hardcode it).
const { Client } = require('pg');

const DRY = process.argv.includes('--dry-run');
const JEFF_ID = 12; // @jeff — never touch users.elo

async function main() {
  const client = new Client({ connectionString: process.env.DATABASE_URL });
  await client.connect();
  try {
    await client.query('BEGIN');
    const before = await client.query('SELECT COUNT(*)::int AS n, MIN(elo)::int AS mn, MAX(elo)::int AS mx, ROUND(AVG(elo),1)::float AS mean FROM personas');
    const b = before.rows[0];
    const jeffBefore = await client.query('SELECT elo FROM users WHERE id = $1', [JEFF_ID]);
    const jeffEloBefore = jeffBefore.rows[0] && jeffBefore.rows[0].elo;
    console.log(`BEFORE personas: n=${b.n} min=${b.mn} max=${b.mx} mean=${b.mean}`);
    console.log(`BEFORE Jeff (users.id ${JEFF_ID}) elo=${jeffEloBefore}`);
    if (b.n !== 500) throw new Error(`expected 500 personas, found ${b.n} — aborting`);
    if (jeffEloBefore == null) throw new Error(`Jeff (users.id ${JEFF_ID}) not found — aborting`);
    if (b.mx <= b.mn) throw new Error(`live range is degenerate (min=${b.mn} max=${b.mx}) — aborting`);
    const liveMin = b.mn, liveMax = b.mx;
    const span = liveMax - liveMin;
    console.log(`rescale: new = round(50 + (old - ${liveMin}) * 1500 / ${span})`);
    if (DRY) {
      const sample = await client.query('SELECT username, elo, ROUND(50 + (elo - $1) * 1500.0 / $2)::int AS new_elo FROM personas ORDER BY elo ASC LIMIT 3', [liveMin, span]);
      const top = await client.query('SELECT username, elo, ROUND(50 + (elo - $1) * 1500.0 / $2)::int AS new_elo FROM personas ORDER BY elo DESC LIMIT 3', [liveMin, span]);
      console.log('DRY RUN — sample (would-be) rescale:');
      for (const r of [...sample.rows, ...top.rows]) console.log(`  ${r.username}: ${r.elo} -> ${r.new_elo}`);
      console.log('DRY RUN — no writes made. Rollback.');
      await client.query('ROLLBACK');
      return;
    }
    const upd = await client.query(
      'UPDATE personas SET elo = ROUND(50 + (elo - $1) * 1500.0 / $2)::int',
      [liveMin, span]
    );
    console.log(`updated ${upd.rowCount} persona rows`);
    const after = await client.query('SELECT COUNT(*)::int AS n, MIN(elo)::int AS mn, MAX(elo)::int AS mx, ROUND(AVG(elo),1)::float AS mean FROM personas');
    const a = after.rows[0];
    const jeffAfter = await client.query('SELECT elo FROM users WHERE id = $1', [JEFF_ID]);
    const jeffEloAfter = jeffAfter.rows[0] && jeffAfter.rows[0].elo;
    console.log(`AFTER personas: n=${a.n} min=${a.mn} max=${a.mx} mean=${a.mean}`);
    console.log(`AFTER Jeff (users.id ${JEFF_ID}) elo=${jeffEloAfter}`);
    // Verify: 500 rows, min ~50, max ~1550 (a few points for rounding),
    // Jeff byte-identical. Order preservation is implied by the
    // monotonic linear map; spot-check the extremes below.
    if (a.n !== 500) throw new Error(`after: expected 500 personas, found ${a.n}`);
    if (Math.abs(a.mn - 50) > 3) throw new Error(`after: min ${a.mn} is not ~50`);
    if (Math.abs(a.mx - 1550) > 3) throw new Error(`after: max ${a.mx} is not ~1550`);
    if (jeffEloAfter !== jeffEloBefore) throw new Error(`after: Jeff elo moved ${jeffEloBefore} -> ${jeffEloAfter}`);
    const sample = await client.query('SELECT username, elo FROM personas ORDER BY elo ASC LIMIT 3');
    const top = await client.query('SELECT username, elo FROM personas ORDER BY elo DESC LIMIT 3');
    console.log('sample lowest:', sample.rows.map(r => `${r.username}:${r.elo}`).join(', '));
    console.log('sample highest:', top.rows.map(r => `${r.username}:${r.elo}`).join(', '));
    await client.query('COMMIT');
    console.log('COMMITTED. Persona Elo range is now ~50–1550. Jeff untouched.');
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('ABORTED (rolled back):', e.message);
    process.exitCode = 1;
  } finally {
    await client.end();
  }
}
main();
