-- Postgres swap schema for Duello v1 (see README "Deploying / Postgres").
-- SQLite is the v1 default (data/duello.db). To swap, create these tables in
-- Postgres, set DATABASE_URL, and replace the SQLite helpers in server.js
-- (getUserByEmail, getUserById, createUser, updateUserElo, sessions, games,
-- elo_history) with pg equivalents. Game logic, validation, and scoring do
-- not change.
CREATE TABLE IF NOT EXISTS users (
  id SERIAL PRIMARY KEY, email TEXT UNIQUE NOT NULL,
  username TEXT UNIQUE NOT NULL, first_name TEXT NOT NULL, last_name TEXT NOT NULL,
  password_salt TEXT NOT NULL, password_hash TEXT NOT NULL,
  elo INTEGER NOT NULL DEFAULT 1000, elo_high INTEGER NOT NULL DEFAULT 1000,
  pro BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS sessions (
  token TEXT PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id), created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS games (
  id SERIAL PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id),
  bot_type TEXT NOT NULL, bot_elo INTEGER NOT NULL, state JSONB NOT NULL,
  client_game_id TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(), updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- NOTE (v106 deploy fix): do NOT put the games_client_game_id_unique index
-- here. On an existing database CREATE TABLE IF NOT EXISTS is a no-op, so
-- the index would run before the column exists and crash initDb with
-- 'column "client_game_id" does not exist' (killed the first v106 Render
-- deploy). server.js adds the column (line 141) and creates the index
-- (line 142) after it, which is the only place the index is created.
CREATE TABLE IF NOT EXISTS elo_history (
  id SERIAL PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id), game_id INTEGER,
  elo_after INTEGER NOT NULL, delta INTEGER NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS verification_codes (
  email TEXT PRIMARY KEY, code_salt TEXT, code_hash TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  expires_at TIMESTAMPTZ, requested_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  verified_token TEXT, verified_expires_at TIMESTAMPTZ
);
CREATE TABLE IF NOT EXISTS password_reset_codes (
  email TEXT PRIMARY KEY, code_salt TEXT, code_hash TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  expires_at TIMESTAMPTZ, requested_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  verified_token TEXT, verified_expires_at TIMESTAMPTZ
);
-- v141: account deletion is code-gated. Same shape as the other code
-- tables: a 6-digit code is emailed to the account's own address and
-- a verified token authorizes the delete itself.
CREATE TABLE IF NOT EXISTS delete_codes (
  email TEXT PRIMARY KEY, code_salt TEXT, code_hash TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  expires_at TIMESTAMPTZ, requested_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  verified_token TEXT, verified_expires_at TIMESTAMPTZ
);

-- v144: Daily Puzzle solved dates live on the account, not the device.
-- One row per user per solved date. The client keeps a local copy as
-- its offline fallback and syncs both ways when online.
-- v153: placements holds the solved move ([{row, col, letter}]) so a
-- solved puzzle reopens with the played word on the board.
-- v191: best_score holds the highest-scoring word played on the
-- date — the week strip's % is best / that day's optimal.
CREATE TABLE IF NOT EXISTS daily_puzzle_solves (
  user_id TEXT NOT NULL, date TEXT NOT NULL,
  solved_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  placements JSONB,
  best_score INTEGER,
  PRIMARY KEY (user_id, date)
);
-- v325: Puzzle Quest solves live on the account, not the device.
-- One row per user per quest puzzle ('level-N' / 'boss-N'),
-- mirroring daily_puzzle_solves: placements holds the best
-- move, best_score the highest-scoring word. Quest is kept OUT
-- of profile stats (no avgPuzzleScore impact).
CREATE TABLE IF NOT EXISTS quest_solves (
  user_id TEXT NOT NULL, key TEXT NOT NULL,
  solved_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  placements JSONB,
  best_score INTEGER,
  PRIMARY KEY (user_id, key)
);
-- v325: the boss attempt queue — a shuffled order of the 10 boss
-- puzzles + the position in it + whether Caesar has been beaten.
-- One row per user; the queue has no repeats until all 10 are
-- attempted (then it reshuffles).
CREATE TABLE IF NOT EXISTS quest_state (
  user_id TEXT PRIMARY KEY,
  boss_queue JSONB,
  boss_pos INTEGER NOT NULL DEFAULT 0,
  boss_beaten BOOLEAN NOT NULL DEFAULT FALSE,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS personas (
  id SERIAL PRIMARY KEY, username TEXT UNIQUE NOT NULL,
  first_name TEXT NOT NULL, last_name TEXT NOT NULL, gender TEXT NOT NULL,
  elo INTEGER NOT NULL, photo_url TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- v193: real-player challenges (one row per live challenge, pending
-- until the recipient accepts/declines, the challenger cancels, or
-- it times out). Mirrors the initDb definition — the table is created
-- here for a fresh database and again (IF NOT EXISTS) in initDb.
-- The partial unique index is the idempotency backstop: two creates
-- racing through the same instant both pass the SELECT-first check,
-- so the second insert must fail instead of writing a duplicate.
-- The pair is UNORDERED (LEAST/GREATEST): the endpoint treats a
-- reverse-direction create as the same challenge, so the index
-- must too — a plain (from_user_id, to_user_id) index still lets
-- a simultaneous reverse create through (proven live against the
-- throwaway cluster: three concurrent creates made two rows).
-- It sits AFTER the table in this file (the v106 lesson: an index
-- must never run before the table/column it covers exists).
CREATE TABLE IF NOT EXISTS challenges (
  id SERIAL PRIMARY KEY,
  from_user_id INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  to_user_id INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','accepted','declined','expired','cancelled')),
  game_id INT REFERENCES games(id) ON DELETE SET NULL,
  rematch_of_game_id INT REFERENCES games(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (from_user_id <> to_user_id)
);
CREATE UNIQUE INDEX IF NOT EXISTS challenges_pending_pair_unique ON challenges (LEAST(from_user_id, to_user_id), GREATEST(from_user_id, to_user_id)) WHERE status='pending';
