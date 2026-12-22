// Read-only diagnostic (Dec 22, 2026, v343): confirm the server-side
// matchmaking pool for Jeff (user 12, Elo 1416) can return a persona.
// Replicates pickOnlinePersona (server.js ~3937): band starts at 40,
// widens by 10 to 10000, first band with a persona wins. Reports Jeff's
// current Elo, total personas, the count inside his +-40 band, and which
// band the widening loop first hits. Run from /app in the Render shell
// (pg resolves from /app/node_modules). No writes. Pushed to duello-v1
// so the shell can fetch it from raw GitHub.
const { Client } = require('pg');
(async () => {
  const c = new Client({ connectionString: process.env.DATABASE_URL, ssl: { rejectUnauthorized: false } });
  await c.connect();
  const me = await c.query("SELECT id, username, elo FROM users WHERE id = 12");
  const jeff = me.rows[0] || null;
  const userElo = jeff ? Number(jeff.elo) : null;
  const total = await c.query('SELECT COUNT(*) AS n, MIN(elo) AS min_elo, MAX(elo) AS max_elo FROM personas');
  let band40 = null, firstBand = null, firstPick = null;
  if (userElo !== null) {
    const b40 = await c.query('SELECT COUNT(*) AS n FROM personas WHERE elo BETWEEN $1 AND $2', [userElo - 40, userElo + 40]);
    band40 = Number(b40.rows[0].n);
    for (let band = 40; band <= 10000; band += 10) {
      const r = await c.query('SELECT * FROM personas WHERE elo BETWEEN $1 AND $2 ORDER BY RANDOM() LIMIT 1', [userElo - band, userElo + band]);
      if (r.rows[0]) { firstBand = band; firstPick = { id: r.rows[0].id, username: r.rows[0].username, elo: Number(r.rows[0].elo) }; break; }
    }
  }
  console.log(JSON.stringify({
    jeff: jeff ? { id: Number(jeff.id), username: jeff.username, elo: userElo } : null,
    personas: { total: Number(total.rows[0].n), minElo: Number(total.rows[0].min_elo), maxElo: Number(total.rows[0].max_elo) },
    band40Count: band40,
    firstBandWithPersona: firstBand,
    firstPick,
  }, null, 2));
  await c.end();
})().catch((e) => { console.error('ERROR', e.message); process.exit(1); });
