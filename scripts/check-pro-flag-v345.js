// check-pro-flag-v345.js — READ-ONLY diagnostic (Jeff, Dec 23, 2026):
// the global leaderboard shows no gem next to Jeff's name even though
// his Settings screen says Duello Pro. Two branches: (a) the server
// thinks he is NOT Pro (users.pro false for id 12 — e.g. the Dec 21
// Downgrade POST landed server-side while the v335 client (no
// lastProToggleAt guard yet) kept me.pro=true locally), or (b) the
// server says Pro and the client renders stale leaderboard rows.
// Prints: Jeff's users row (pro, elo), the exact leaderboard row the
// /api/leaderboard endpoint would return for username 'jeff', and how
// many real users are Pro. SELECTs only — nothing is written.
const { Client } = require('pg');
(async () => {
  const c = new Client({ connectionString: process.env.DATABASE_URL });
  await c.connect();
  try {
    const me = await c.query('SELECT id, username, first_name, last_name, elo, pro FROM users WHERE id = $1', [12]);
    const lb = await c.query(`WITH allrows AS (
      SELECT id, username, first_name, last_name, elo, pro, 0 AS is_persona FROM users WHERE email NOT LIKE '%@guest.local'
      UNION ALL
      SELECT id, username, first_name, last_name, elo, pro, 1 AS is_persona FROM personas
    ), ranked AS (
      SELECT *, RANK() OVER (ORDER BY elo DESC) AS rank FROM allrows
    )
    SELECT id, username, first_name, last_name, elo, pro, is_persona, rank FROM ranked WHERE username = $1`, ['jeff']);
    const proCount = await c.query('SELECT COUNT(*)::int AS n FROM users WHERE pro = true AND email NOT LIKE \'%@guest.local\'');
    console.log(JSON.stringify({
      jeff: me.rows[0] || null,
      leaderboardRowForJeff: lb.rows[0] || null,
      realUsersPro: proCount.rows[0] ? proCount.rows[0].n : null,
    }, null, 2));
  } finally { await c.end(); }
})().catch((e) => { console.error(e); process.exit(1); });
