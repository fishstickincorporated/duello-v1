// Delete the @generalhenry account (Henry's duplicate account; he made a
// new one since). Jeff confirmed Dec 11, 2026: delete the account and
// everything associated with it, affecting nothing else.
//
// Mirrors the app's own delete flow (server.js POST /api/me/delete)
// exactly, in one transaction: sessions, friend_requests (either
// direction), games (user_id only), elo_history, daily_puzzle_solves,
// verification/password-reset/delete code rows by email, then the user
// row. Games where generalhenry was the opponent (opponent_id) are NOT
// deleted; they stay in the other player's history, and the server
// already handles a missing opponent row.
//
// Safety: aborts unless exactly one user row matches the exact username
// 'generalhenry' and it is not Jeff (id 12) or Natalie (id 13). Prints
// before/after counts; opponent-side game count must be unchanged and
// total users must drop by exactly 1.
//
// Run in the Render shell from /app so `pg` resolves:
//   cd /app && NODE_PATH=/app/node_modules node /tmp/delete-generalhenry.js
// DATABASE_URL comes from the Render env. The account email is used
// internally for the code-row deletes and is never printed.
const { Pool } = require('pg');

const USERNAME = 'generalhenry';

async function counts(client, user) {
  const q = async (sql, params) => (await client.query(sql, params)).rows[0].n;
  return {
    users_total: await q('SELECT COUNT(*)::int AS n FROM users', []),
    sessions: await q('SELECT COUNT(*)::int AS n FROM sessions WHERE user_id=$1', [user.id]),
    friend_requests: await q('SELECT COUNT(*)::int AS n FROM friend_requests WHERE from_user_id=$1 OR to_user_id=$1', [user.id]),
    games_owned: await q('SELECT COUNT(*)::int AS n FROM games WHERE user_id=$1', [user.id]),
    games_as_opponent: await q('SELECT COUNT(*)::int AS n FROM games WHERE opponent_id=$1', [user.id]),
    elo_history: await q('SELECT COUNT(*)::int AS n FROM elo_history WHERE user_id=$1', [user.id]),
    puzzle_solves: await q('SELECT COUNT(*)::int AS n FROM daily_puzzle_solves WHERE user_id=$1', [user.id]),
  };
}

async function main() {
  const pool = new Pool({ connectionString: process.env.DATABASE_URL });
  const client = await pool.connect();
  try {
    const found = (await client.query(
      'SELECT id, username, email, elo, created_at FROM users WHERE username=$1',
      [USERNAME])).rows;
    console.log('matched users:', JSON.stringify(found.map(u => ({
      id: u.id, username: u.username, elo: u.elo, created_at: u.created_at,
    }))));
    if (found.length !== 1) {
      console.log('ABORT: expected exactly 1 user named ' + USERNAME + ', found ' + found.length);
      return;
    }
    const user = found[0];
    if (user.username !== USERNAME || user.id === 12 || user.id === 13) {
      console.log('ABORT: safety check failed for id ' + user.id);
      return;
    }

    const before = await counts(client, user);
    console.log('BEFORE:', JSON.stringify(before));

    await client.query('BEGIN');
    await client.query('DELETE FROM sessions WHERE user_id=$1', [user.id]);
    await client.query('DELETE FROM friend_requests WHERE from_user_id=$1 OR to_user_id=$1', [user.id]);
    await client.query('DELETE FROM games WHERE user_id=$1', [user.id]);
    await client.query('DELETE FROM elo_history WHERE user_id=$1', [user.id]);
    await client.query('DELETE FROM daily_puzzle_solves WHERE user_id=$1', [user.id]);
    await client.query('DELETE FROM verification_codes WHERE email=$1', [user.email]);
    await client.query('DELETE FROM password_reset_codes WHERE email=$1', [user.email]);
    await client.query('DELETE FROM delete_codes WHERE email=$1', [user.email]);
    await client.query('DELETE FROM users WHERE id=$1', [user.id]);
    await client.query('COMMIT');

    const after = await counts(client, user);
    console.log('AFTER:', JSON.stringify(after));
    const still = (await client.query(
      'SELECT COUNT(*)::int AS n FROM users WHERE username=$1', [USERNAME])).rows[0].n;
    console.log('users named ' + USERNAME + ' remaining:', still);
    console.log('users_total dropped by:', before.users_total - after.users_total);
    console.log('games_as_opponent unchanged:', before.games_as_opponent === after.games_as_opponent);
    console.log('DONE');
  } catch (e) {
    try { await client.query('ROLLBACK'); } catch {}
    console.log('ERROR (rolled back, nothing deleted):', e.message);
  } finally {
    client.release();
    await pool.end();
  }
}
main();
