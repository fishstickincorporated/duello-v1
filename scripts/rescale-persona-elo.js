// One-time persona Elo rescale (Jeff, Dec 21, 2026):
// rank-preserving linear rescale of all 500 personas to [0, 1550].
// Lowest persona -> 0, highest (Morgan) -> 1550, even spacing
// (1550/499 ~ 3.11). Users table untouched. Run once from the
// Render shell: node rescale-persona-elo.js (DATABASE_URL is a
// Render env var; run from /app so pg resolves).
const { Client } = require('pg');
(async () => {
  const client = new Client({ connectionString: process.env.DATABASE_URL, ssl: { rejectUnauthorized: false } });
  await client.connect();
  try {
    const r = await client.query('SELECT id, elo FROM personas ORDER BY elo ASC, id ASC');
    const rows = r.rows;
    const mean = rows.reduce((s, x) => s + x.elo, 0) / rows.length;
    console.log('BEFORE count=' + rows.length + ' min=' + rows[0].elo + ' max=' + rows[rows.length - 1].elo + ' mean=' + mean.toFixed(1));
    console.log('BEFORE top5 ids: ' + rows.slice(-5).reverse().map((x) => x.id + ':' + x.elo).join(', '));
    if (rows.length !== 500) throw new Error('expected 500 personas, got ' + rows.length);
    await client.query('BEGIN');
    for (let i = 0; i < rows.length; i++) {
      const neo = Math.round((i * 1550) / (rows.length - 1));
      await client.query('UPDATE personas SET elo=$1 WHERE id=$2', [neo, rows[i].id]);
    }
    await client.query('COMMIT');
    const b = await client.query('SELECT COUNT(*) c, MIN(elo) mn, MAX(elo) mx, ROUND(AVG(elo),1) av FROM personas');
    const a = await client.query('SELECT id, elo FROM personas ORDER BY elo DESC LIMIT 5');
    const u = await client.query('SELECT COUNT(*) c FROM users');
    console.log('AFTER ' + JSON.stringify(b.rows[0]) + ' top5 ids: ' + a.rows.map((x) => x.id + ':' + x.elo).join(', '));
    console.log('users table untouched, count=' + u.rows[0].c);
  } finally { await client.end(); }
})().catch((e) => { console.error('FAILED: ' + e.message); process.exit(1); });
