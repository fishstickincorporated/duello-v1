// Generate Dec 2-19, 2026 Daily Puzzles under Jeff's NEW rules (Dec 1, 2026).
//   node expanded/generate-daily-puzzles-v2.js [start YYYY-MM-DD] [days] [outFile]
// Writes to expanded/new-puzzles-dec2-19.json by default — it NEVER
// touches public/daily-puzzles.json (the parent merges verified output).
//
// NEW RULES (Jeff, Dec 1, 2026):
//  1. The optimal does NOT always use all 6 rack tiles — per-day spec
//     varies tiles used (1-6; 1-2 only for 2-letter optimals).
//  2. Special/premium tiles are part of the optimal play SOMETIMES —
//     per-day spec says premium ON (at least one placement cell has a
//     premium) or OFF (none does). Premiums MAY sit on board tiles
//     (scoreWord only applies them to newly placed cells).
//  3. Optimal words are COMMON words, and/or the puzzle uses 2-letter
//     words: per-day spec is 'opt' (the optimal IS a 2-letter word),
//     'cross' (the optimal forms >=1 two-letter cross-word), or 'any'.
// KEEP the P9 rules (Nov 25, 2026): no 6-letter optimal requirement,
// no minimum gap, premiums may sit on board tiles, no premium-count
// rule; COMMON requirement applies to generated puzzles.
// CORRECTED Dec 1, 2026 (fix6): the P9 COMMON rule ALSO bans
// Q/Z/J/X/K in the optimal — for EVERY generated puzzle, including
// 2-letter optimals. The first v2 run's 'opt' branch fell back to
// any 2-letter dictionary word (XU, QI) and the non-'opt' branch
// took any COMMON word (BOX, JOY, SIX, JAZZ) — all six failed the
// client harness [P9] check. Target pools are now filtered to
// COMMON_WORDS minus /[QZJXK]/; there is no non-common fallback.
// Acceptance (same standard as the Puzzle Queue): the stated optimal
// is the unique best move per the real engine + full dictionary, with
// >= 4 points of margin, verified with premiums attached and through
// validatePlay (the client path). A day that fails its attempts is
// reported, not shipped.
const fs = require('fs');
const path = require('path');
const { createEngine } = require('../public/engine.js');

const WORDS = new Set();
for (const line of fs.readFileSync(path.join(__dirname, '..', 'data', 'words.txt'), 'utf8').split('\n')) {
  const w = line.trim();
  if (w) WORDS.add(w);
}
const eng = createEngine(WORDS);
const { COMMON_WORDS, VOWELS, emptyBoard, makePremiums, drawLetter, findMoves, validatePlay, wordAt } = eng;

// Per-day spec: wordLen = optimal word length, tiles = rack tiles the
// optimal play uses (1-2 for 2-letter optimals), premium 'on'|'off',
// twoLetter 'opt'|'cross'|'any'. Mix check: tiles 1x3, 2x2, 3x5, 4x3,
// 5x2, 6x3; premium on 9 / off 9; opt 3, cross 9, any 6.
// (Dec 7/8 were first specced at a 2-fixed-letter crossing — 5-letter
// word on 3 tiles, 4-letter word on 2 tiles — and both failed 300
// attempts; 1-fixed-letter crossings are the reliable shape, so they
// were relaxed by one tile. The running batch still uses the old spec
// for those two days; they are re-run with the relaxed spec after.)
const SPECS = {
  '2026-12-02': { wordLen: 4, tiles: 3, premium: 'on', twoLetter: 'cross' },
  '2026-12-03': { wordLen: 5, tiles: 4, premium: 'off', twoLetter: 'cross' },
  '2026-12-04': { wordLen: 4, tiles: 3, premium: 'off', twoLetter: 'cross' }, // (fix6: was 2-letter 'opt' — the common-2-letter optimal proved unachievable for this date: 10,000 biased inverted-search attempts, 0 successes (only 7 margin near-misses; 2-letter winners are almost always high-value Q/X/J/Z words, which P9 bans). Relaxed to the proven 4-letter/3-tile crossing shape; 2-letter play stays via crosses, and Dec 10 UP + Dec 17 MY keep the 2-letter-optimal days.)
  '2026-12-05': { wordLen: 6, tiles: 6, premium: 'off', twoLetter: 'any' },
  '2026-12-06': { wordLen: 3, tiles: 2, premium: 'off', twoLetter: 'cross' },
  '2026-12-07': { wordLen: 5, tiles: 4, premium: 'on', twoLetter: 'cross' },
  '2026-12-08': { wordLen: 4, tiles: 3, premium: 'on', twoLetter: 'any' },
  '2026-12-09': { wordLen: 6, tiles: 5, premium: 'off', twoLetter: 'cross' },
  '2026-12-10': { wordLen: 2, tiles: 2, premium: 'off', twoLetter: 'opt' },
  '2026-12-11': { wordLen: 5, tiles: 5, premium: 'on', twoLetter: 'any' },
  '2026-12-12': { wordLen: 4, tiles: 3, premium: 'off', twoLetter: 'cross' }, // (fix6: was 3-letter/3-tiles — that shape took 254/300 attempts in the first run and failed 300 in the fix run; the 4-letter/3-tile crossing shape took 26-27 attempts in both runs.)
// (Dec 13 failed 300 attempts twice — first as a 4-letter fresh span,
// then as 4-letter/3-tiles — both times the target almost never became
// the solver's best (notOptimal 4,567 in the second run; premium/cross
// barely filtered). Relaxed again to the Dec 7 shape: 5 letters, 4
// tiles, premium on, cross — fewer filler tiles in the rack.)
  '2026-12-13': { wordLen: 5, tiles: 4, premium: 'on', twoLetter: 'cross' },
  '2026-12-14': { wordLen: 6, tiles: 6, premium: 'on', twoLetter: 'any' },
  '2026-12-15': { wordLen: 4, tiles: 3, premium: 'on', twoLetter: 'cross' }, // (fix6: was 3-letter/2-tiles/premium-on — failed 1000 attempts; the P9 letter ban removed the high-value 3-letter words (SIX/JOY/BOX) that made short optimals competitive, so 3-letter optimals are now a lottery. 4-letter/3-tile is the proven Dec 12/18 shape; premium stays on.)
  '2026-12-16': { wordLen: 5, tiles: 4, premium: 'off', twoLetter: 'any' },
  '2026-12-17': { wordLen: 2, tiles: 2, premium: 'off', twoLetter: 'opt' },
  '2026-12-18': { wordLen: 4, tiles: 3, premium: 'off', twoLetter: 'cross' },
  '2026-12-19': { wordLen: 6, tiles: 6, premium: 'off', twoLetter: 'any' },
  // v240 (Jeff, Dec 4, 2026): Dec 20-31 specs, biased to the shapes
  // that land in the [28,52] score band (average ~40). Mostly 5
  // letters / 4-5 tiles with premium on; two 6-letter days and one
  // 4-letter day for variety; no 2-letter 'opt' days (they cap near
  // 30 and almost never reach the band). Mix: tiles 4x4, 5x7, 6x1;
  // premium on 10 / off 2; cross 6, any 6.
  // NOTE: Dec 27 was first specced 4 letters / 3 tiles and Dec 31
  // 4 letters / premium off — both proved near-unachievable in the
  // band (a 4-letter word with 3 rack tiles, or with no premium,
  // tops out below 28) and stalled the run, so they were re-specced
  // to 5- and 6-letter premium-on shapes. A second stall on Dec 27
  // (5 letters / 5 tiles / cross) showed the 'cross' two-letter
  // constraint, combined with the score band, throttles acceptance
  // too far — so Dec 27 and Dec 30 were relaxed from 'cross' to
  // 'any'. The 7 days already generated (Dec 20-26) were kept; the
  // run resumed from Dec 27.
  '2026-12-20': { wordLen: 5, tiles: 4, premium: 'on', twoLetter: 'cross' },
  '2026-12-21': { wordLen: 5, tiles: 5, premium: 'on', twoLetter: 'any' },
  '2026-12-22': { wordLen: 6, tiles: 5, premium: 'on', twoLetter: 'cross' },
  '2026-12-23': { wordLen: 4, tiles: 4, premium: 'on', twoLetter: 'cross' },
  '2026-12-24': { wordLen: 5, tiles: 4, premium: 'off', twoLetter: 'any' },
  '2026-12-25': { wordLen: 6, tiles: 6, premium: 'on', twoLetter: 'any' },
  '2026-12-26': { wordLen: 5, tiles: 5, premium: 'on', twoLetter: 'cross' },
  '2026-12-27': { wordLen: 5, tiles: 5, premium: 'on', twoLetter: 'any' },
  '2026-12-28': { wordLen: 5, tiles: 4, premium: 'on', twoLetter: 'any' },
  '2026-12-29': { wordLen: 6, tiles: 5, premium: 'off', twoLetter: 'any' },
  '2026-12-30': { wordLen: 5, tiles: 4, premium: 'on', twoLetter: 'any' },
  '2026-12-31': { wordLen: 6, tiles: 5, premium: 'on', twoLetter: 'any' },
};
// v240 (Jeff, Dec 4, 2026): future daily puzzle optimals should
// average ~40 points. The Dec 2-19 batch averaged 36.1 (range 16-62:
// 2-letter and short-word days drag it down, 6-tile days push it up).
// Two levers: (1) a score band on the verified optimal — a candidate
// whose optimal (with premiums) falls outside [SCORE_MIN, SCORE_MAX]
// is rejected and retried, so the batch centres on 40; (2) the
// Dec 20-31 specs below are biased to the shapes that land in the
// band (mostly 4-5 letters, 3-5 tiles, premium on; no 2-letter
// 'opt' days — they cap near 30 and almost never reach the band).
// The band is deliberately wide ([35,52], midpoint 43.5) so no proven
// shape becomes unachievable; the batch average is what is targeted.
// NOTE: the floor was first set at 28, but the first Dec 27-31 run
// showed the generator accepts the first in-band candidate and low
// scores (28-35) are far more common than high ones, so the batch
// averaged only 36.5 — barely above the live 36.1. Raising the floor
// to 35 pushes the accepted distribution up to ~40 (the Dec 20-26
// days, generated under the 28 floor, already average 40.1 and were
// kept; only Dec 27-31 were regenerated under the 35 floor).
const SCORE_MIN = 35, SCORE_MAX = 52;
const MIN_MARGIN = 4;

function mulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
function seedFromDate(dateKey) {
  let h = 2166136261;
  for (const ch of dateKey) { h ^= ch.charCodeAt(0); h = Math.imul(h, 16777619); }
  return h >>> 0;
}
// All runs of 2+ letters on the board must be dictionary words.
function boardRunsValid(board) {
  for (let r = 0; r < 10; r++) for (let c = 0; c < 10; c++) {
    if (!board[r][c]) continue;
    if (c === 0 || !board[r][c - 1]) {
      let w = '', cc = c;
      while (cc < 10 && board[r][cc]) { w += board[r][cc]; cc++; }
      if (w.length >= 2 && !WORDS.has(w)) return false;
    }
    if (r === 0 || !board[r - 1][c]) {
      let w = '', rr = r;
      while (rr < 10 && board[rr][c]) { w += board[rr][c]; rr++; }
      if (w.length >= 2 && !WORDS.has(w)) return false;
    }
  }
  return true;
}
function boardWords(board) {
  const out = new Set();
  for (let r = 0; r < 10; r++) for (let c = 0; c < 10; c++) {
    if (!board[r][c]) continue;
    if (c === 0 || !board[r][c - 1]) {
      let w = '', cc = c;
      while (cc < 10 && board[r][cc]) { w += board[r][cc]; cc++; }
      if (w.length >= 2) out.add(w);
    }
    if (r === 0 || !board[r - 1][c]) {
      let w = '', rr = r;
      while (rr < 10 && board[rr][c]) { w += board[rr][c]; rr++; }
      if (w.length >= 2) out.add(w);
    }
  }
  return [...out].sort();
}
// Can `word` go at (r, c) in direction dir ('H'|'V')? Strict crossword
// rule: every cell is empty or the same letter, at least one crossing
// (unless first), no parallel adjacency on empty cells, maximal span.
function canPlace(board, word, r, c, dir, first) {
  let crossings = 0;
  for (let i = 0; i < word.length; i++) {
    const rr = dir === 'H' ? r : r + i, cc = dir === 'H' ? c + i : c;
    if (rr < 0 || rr > 9 || cc < 0 || cc > 9) return false;
    if (board[rr][cc]) {
      if (board[rr][cc] !== word[i]) return false;
      crossings++;
    } else if (!first) {
      const nr = dir === 'H' ? rr - 1 : rr, nc = dir === 'H' ? cc : cc - 1;
      const nr2 = dir === 'H' ? rr + 1 : rr, nc2 = dir === 'H' ? cc : cc + 1;
      if ((nr >= 0 && board[nr][nc]) || (nr2 < 10 && board[nr2][nc2])) return false;
    }
  }
  if (!first && crossings === 0) return false;
  const br = dir === 'H' ? r : r - 1, bc = dir === 'H' ? c - 1 : c;
  const ar = dir === 'H' ? r : r + word.length, ac = dir === 'H' ? c + word.length : c;
  if (br >= 0 && bc >= 0 && board[br][bc]) return false;
  if (ar < 10 && ac < 10 && board[ar][ac]) return false;
  return true;
}
function place(board, word, r, c, dir) {
  for (let i = 0; i < word.length; i++) {
    const rr = dir === 'H' ? r : r + i, cc = dir === 'H' ? c + i : c;
    board[rr][cc] = word[i];
  }
}
function pick(arr, rnd) { return arr[Math.floor(rnd() * arr.length)]; }
function shuffle(arr, rnd) {
  for (let i = arr.length - 1; i > 0; i--) { const j = Math.floor(rnd() * (i + 1)); [arr[i], arr[j]] = [arr[j], arr[i]]; }
  return arr;
}
const COMMON_BY_LEN = {};
for (const w of COMMON_WORDS) { (COMMON_BY_LEN[w.length] = COMMON_BY_LEN[w.length] || []).push(w); }
// P9 (fix6): a generated optimal must be COMMON and contain no
// Q/Z/J/X/K. Applied to every target pool — no exceptions.
const P9_OK = w => COMMON_WORDS.has(w) && !/[QZJXK]/.test(w);
const BY_LEN = {};
for (const w of WORDS) { if (w.length >= 3 && w.length <= 7) (BY_LEN[w.length] = BY_LEN[w.length] || []).push(w); }

function buildBoard(rnd) {
  const board = emptyBoard();
  const spineLen = 5 + Math.floor(rnd() * 3);
  const spine = pick(COMMON_BY_LEN[spineLen], rnd);
  const sr = 3 + Math.floor(rnd() * 3); // rows 3-5
  const sc = 2 + Math.floor(rnd() * 2); // cols 2-3
  if (!canPlace(board, spine, sr, sc, 'H', true)) return null;
  place(board, spine, sr, sc, 'H');
  let placed = 1;
  const target = 3 + Math.floor(rnd() * 2); // 3-4 words total
  for (let attempt = 0; attempt < 60 && placed < target; attempt++) {
    const tiles = [];
    for (let r = 0; r < 10; r++) for (let c = 0; c < 10; c++) if (board[r][c]) tiles.push([r, c]);
    const [r, c] = pick(tiles, rnd);
    const letter = board[r][c];
    const dir = rnd() < 0.5 ? 'V' : 'H';
    const len = 3 + Math.floor(rnd() * 4); // 3-6
    const pool = shuffle((COMMON_BY_LEN[len] || []).filter(w => w.includes(letter)), rnd)
      .concat(shuffle((BY_LEN[len] || []).filter(w => w.includes(letter)), rnd));
    let done = false;
    for (const w of pool.slice(0, 40)) {
      const positions = [];
      for (let i = 0; i < w.length; i++) if (w[i] === letter) positions.push(i);
      shuffle(positions, rnd);
      for (const pos of positions) {
        const wr = dir === 'H' ? r : r - pos, wc = dir === 'H' ? c - pos : c;
        if (wr < 2 || wc < 2 || wr > 7 || wc > 7) continue;
        if (!canPlace(board, w, wr, wc, dir, false)) continue;
        const trial = board.map(row => row.slice());
        place(trial, w, wr, wc, dir);
        if (!boardRunsValid(trial)) continue;
        place(board, w, wr, wc, dir);
        placed++; done = true; break;
      }
      if (done) break;
    }
  }
  if (placed < 3) return null;
  if (!boardRunsValid(board)) return null;
  let count = 0;
  for (let r = 0; r < 10; r++) for (let c = 0; c < 10; c++) if (board[r][c]) count++;
  if (count < 10 || count > 18) return null;
  return board;
}

// Candidate spans where `word` (length L) can be played: every cell
// empty or the word's letter, at least one fixed cell (the play
// crosses the board), maximal span, every cross run a word. Returns
// up to `limit` {placements, needed} — the rack is built from the
// needed letters; the solver's best move (not the spot) is what the
// day's spec is checked against.
function findSpots(board, word, rnd, limit) {
  const L = word.length;
  const spans = [];
  for (let r = 0; r < 10; r++) for (let c = 0; c <= 10 - L; c++) spans.push({ dir: 'H', r, c });
  for (let c = 0; c < 10; c++) for (let r = 0; r <= 10 - L; r++) spans.push({ dir: 'V', r, c });
  shuffle(spans, rnd);
  const out = [];
  for (const s of spans) {
    if (out.length >= limit) break;
    const placements = [];
    let fixed = 0, ok = true;
    for (let i = 0; i < L; i++) {
      const rr = s.dir === 'H' ? s.r : s.r + i, cc = s.dir === 'H' ? s.c + i : s.c;
      if (board[rr][cc]) {
        if (board[rr][cc] !== word[i]) { ok = false; break; }
        fixed++;
      } else placements.push({ row: rr, col: cc, letter: word[i] });
    }
    if (!ok || !placements.length || fixed === 0) continue;
    const br = s.dir === 'H' ? s.r : s.r - 1, bc = s.dir === 'H' ? s.c - 1 : s.c;
    const ar = s.dir === 'H' ? s.r : s.r + L, ac = s.dir === 'H' ? s.c + L : s.c;
    if ((br >= 0 && bc >= 0 && board[br][bc]) || (ar < 10 && ac < 10 && board[ar][ac])) continue;
    const trial = board.map(row => row.slice());
    for (const p of placements) trial[p.row][p.col] = p.letter;
    let valid = true;
    for (const p of placements) {
      const crossDir = s.dir === 'H' ? 'V' : 'H';
      const w = wordAt(trial, p.row, p.col, crossDir);
      if (w.word.length >= 2 && !WORDS.has(w.word)) { valid = false; break; }
    }
    if (!valid) continue;
    const needed = placements.map(p => p.letter);
    const counts = {};
    for (const l of needed) counts[l] = (counts[l] || 0) + 1;
    if (Object.values(counts).some(n => n > 2)) continue;
    out.push({ placements, needed });
  }
  return out;
}
// The rack is the letters the target placement needs, plus random
// frequency-drawn filler to reach 6 (legal: >=2 vowels, >=2
// consonants, no letter 3+).
function buildRackForSpot(spot, rnd) {
  const rack = spot.needed.slice();
  const counts = {};
  for (const l of rack) counts[l] = (counts[l] || 0) + 1;
  for (let t = 0; t < 200 && rack.length < 6; t++) {
    const l = drawLetter();
    if ((counts[l] || 0) >= 2) continue;
    rack.push(l); counts[l] = (counts[l] || 0) + 1;
  }
  if (rack.length < 6) return null;
  const v = rack.filter(l => VOWELS.has(l)).length;
  if (v < 2 || v > 4) return null;
  return shuffle(rack, rnd);
}
const STATS = { boardFail: 0, noTarget: 0, notOptimal: 0, wrongTiles: 0, noTwoLetter: 0, marginFail: 0, premiumFail: 0, validateFail: 0, scoreFail: 0 };
const usedWords = new Set();
// Block every optimal word already in the file (hand-made + old batch)
// so the new batch never repeats an answer.
for (const e of Object.values(JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'public', 'daily-puzzles.json'), 'utf8')))) {
  if (e && e.optimalWord) usedWords.add(e.optimalWord);
}

function secondScore(moves) {
  const best = moves[0].score;
  for (const m of moves) if (m.score < best) return m.score;
  return null;
}

function tryDay(dateKey, spec, attemptSeed) {
  const rnd = mulberry32(seedFromDate(dateKey) ^ (attemptSeed * 2654435761));
  const savedRandom = Math.random;
  Math.random = rnd;
  try {
    const board = buildBoard(rnd);
    if (!board) { STATS.boardFail++; return null; }
    let targets;
    if (spec.twoLetter === 'opt') {
      // P9 (fix6): ONLY common 2-letter words without Q/Z/J/X/K.
      // The old common2.concat(all2) fallback let XU/QI through.
      targets = shuffle((COMMON_BY_LEN[2] || []).filter(w => !usedWords.has(w) && !/[QZJXK]/.test(w)), rnd);
    } else {
      targets = shuffle((COMMON_BY_LEN[spec.wordLen] || []).filter(w => !usedWords.has(w) && !/[QZJXK]/.test(w)), rnd);
    }
    for (const target of targets.slice(0, 40)) {
      const spots = findSpots(board, target, rnd, 12);
      if (!spots.length) continue;
      // Prefer a spot whose empty-cell count matches the day's tile count.
      let spot = spots.find(s => s.placements.length === spec.tiles);
      if (!spot) spot = spots[0];
      const rack = buildRackForSpot(spot, rnd);
      if (!rack) continue;
      const moves = findMoves(board, rack, false, true);
      if (!moves.length) continue;
      const best = moves[0];
      if (best.mainWord !== target) { STATS.notOptimal++; continue; }
      const tilesUsed = best.placements.length;
      if (spec.twoLetter === 'opt') {
        if (best.mainWord.length !== 2 || tilesUsed < 1 || tilesUsed > 2) { STATS.wrongTiles++; continue; }
      } else if (tilesUsed !== spec.tiles) { STATS.wrongTiles++; continue; }
      if (spec.twoLetter === 'cross') {
        const hasTwo = (best.words || []).some(w => w.word.length === 2 && w.word !== best.mainWord);
        if (!hasTwo) { STATS.noTwoLetter++; continue; }
      }
      const second = secondScore(moves);
      if (second == null || best.score - second < MIN_MARGIN) { STATS.marginFail++; continue; }
      // Premiums per spec (may sit on board tiles now). Re-solve with
      // them attached: a runner-up can be boosted, so the optimal,
      // margin, tiles and two-letter shape must all survive.
      const playCells = new Set(best.placements.map(p => p.row + ',' + p.col));
      let premiums = null, moves2 = null;
      for (let t = 0; t < 60 && !premiums; t++) {
        const cand = makePremiums();
        const hits = [...playCells].filter(k => cand[k]);
        if (spec.premium === 'on' && !hits.length) continue;
        if (spec.premium === 'off' && hits.length) continue;
        board.__premiums = cand;
        const m2 = findMoves(board, rack, false, true);
        delete board.__premiums;
        if (!m2.length || m2[0].mainWord !== target) continue;
        const s2 = secondScore(m2);
        if (s2 == null || m2[0].score - s2 < MIN_MARGIN) continue;
        if (spec.twoLetter === 'cross') {
          const hasTwo = (m2[0].words || []).some(w => w.word.length === 2 && w.word !== m2[0].mainWord);
          if (!hasTwo) continue;
        }
        if (spec.twoLetter === 'opt' && (m2[0].placements.length < 1 || m2[0].placements.length > 2)) continue;
        if (spec.twoLetter !== 'opt' && m2[0].placements.length !== spec.tiles) continue;
        premiums = cand; moves2 = m2;
      }
      if (!premiums) { STATS.premiumFail++; continue; }
      const best2 = moves2[0];
      // v240: the verified optimal must land in the score band —
      // otherwise the day's average drifts (too low on short words,
      // too high on 6-tile bingos). Rejected candidates are retried.
      if (best2.score < SCORE_MIN || best2.score > SCORE_MAX) { STATS.scoreFail++; continue; }
      const check = validatePlay(board, rack, best2.placements, premiums, false);
      if (!check.valid || check.score !== best2.score || check.mainWord !== target) { STATS.validateFail++; continue; }
      const boardTriples = [];
      for (let r = 0; r < 10; r++) for (let c = 0; c < 10; c++) if (board[r][c]) boardTriples.push([r, c, board[r][c]]);
      const twoLetterWords = [...new Set((best2.words || []).map(w => w.word).filter(w => w.length === 2))];
      const premiumUsed = best2.placements.filter(p => premiums[p.row + ',' + p.col]).map(p => premiums[p.row + ',' + p.col] + '@' + p.row + ',' + p.col);
      return {
        board: boardTriples, rack, premiums,
        optimalScore: best2.score, optimalWord: target,
        _meta: {
          tilesUsed: best2.placements.length, premiumUsed, twoLetterWords,
          runnerUp: secondScore(moves2), margin: best2.score - secondScore(moves2),
          boardWords: boardWords(board),
        },
      };
    }
    STATS.noTarget++;
    return null;
  } finally {
    Math.random = savedRandom;
  }
}

function main() {
  const start = process.argv[2] || '2026-12-02';
  const days = parseInt(process.argv[3] || '18', 10);
  const outFile = process.argv[4] || path.join(__dirname, 'new-puzzles-dec2-19.json');
  // Resume-safe: pick up days already in the output file (and block
  // their words), write after every day, log as each day completes —
  // a runtime restart then loses at most the in-progress day.
  let out = {};
  if (fs.existsSync(outFile)) {
    try { out = JSON.parse(fs.readFileSync(outFile, 'utf8')); } catch { out = {}; }
    for (const e of Object.values(out)) if (e && e.optimalWord) usedWords.add(e.optimalWord);
  }
  const report = [];
  const d = new Date(start + 'T12:00:00');
  for (let i = 0; i < days; i++) {
    const key = d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
    const spec = SPECS[key];
    if (!spec) { report.push({ date: key, note: 'no spec for this date' }); d.setDate(d.getDate() + 1); continue; }
    if (out[key]) {
      const r = { date: key, note: 'already generated', optimal: out[key].optimalWord, score: out[key].optimalScore };
      report.push(r); console.log(JSON.stringify(r)); d.setDate(d.getDate() + 1); continue;
    }
    const maxAttempts = spec.twoLetter === 'opt' ? 1500 : 1000; // (fix6: non-'opt' raised 300 -> 1000 — the smaller P9-filtered pool pushed Dec 12/15 over the 300 budget; first-run attempts were already 254/118.)
    const statsBefore = { ...STATS };
    let puzzle = null, attempts = 0;
    for (let a = 0; a < maxAttempts && !puzzle; a++) { attempts = a + 1; puzzle = tryDay(key, spec, a); }
    const statsDelta = {};
    for (const k of Object.keys(STATS)) if (STATS[k] !== statsBefore[k]) statsDelta[k] = STATS[k] - statsBefore[k];
    if (!puzzle) {
      const r = { date: key, spec, note: 'FAILED after ' + attempts + ' attempts', statsDelta };
      report.push(r); console.log(JSON.stringify(r)); d.setDate(d.getDate() + 1); continue;
    }
    usedWords.add(puzzle.optimalWord);
    const { _meta, ...clean } = puzzle;
    out[key] = clean;
    fs.writeFileSync(outFile, JSON.stringify(out, null, 2) + '\n');
    const r = { date: key, spec, rack: puzzle.rack.join(''), optimal: puzzle.optimalWord, score: puzzle.optimalScore, tilesUsed: _meta.tilesUsed, premiumUsed: _meta.premiumUsed, twoLetterWords: _meta.twoLetterWords, runnerUp: _meta.runnerUp, margin: _meta.margin, boardWords: _meta.boardWords.join('/'), attempts };
    report.push(r); console.log(JSON.stringify(r));
    d.setDate(d.getDate() + 1);
  }
  fs.writeFileSync(outFile, JSON.stringify(out, null, 2) + '\n');
  const failed = report.filter(r => r.note && r.note.startsWith('FAILED'));
  console.log(failed.length ? 'FAILURES: ' + failed.length : 'ALL DAYS GENERATED');
  console.log('STATS ' + JSON.stringify(STATS));
}
main();
