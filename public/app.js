// Duello bot-play frontend (Postgres, no login). Server is the source of truth:
// Submitted plays are validated server-side; the verdict shown while placing
// tiles is computed locally once the word list has loaded, so the check is
// instant instead of a network round-trip per placement.
// Auth is required before entering the app: on load, a missing or
// rejected session shows the auth screen (email/password signup and
// sign-in). The token in localStorage ('duello_token') is an account
// session token; games use it, so a signed-in account plays as itself.
// Saved-login access must never kill the page: a browser that blocks
// site data (e.g. Safari's Block All Cookies) throws on localStorage
// access, and a throw on the very first line used to leave every screen
// hidden forever. These wrappers degrade to a memory-only session.
function storeGet(k) { try { return localStorage.getItem(k); } catch { return null; } }
function storeSet(k, v) { try { localStorage.setItem(k, v); } catch {} }
function storeDel(k) { try { localStorage.removeItem(k); } catch {} }
let token = storeGet('duello_token') || '';
let me = null, game = null, gameFetchAt = 0;
// Replay (v123, items 5+6): replayIndex is the number of moves from
// game.moveLog applied to the empty board (null = live/final board,
// 0 = empty board, moveLog.length = final board). reviewMode is true
// when the board shows a finished game from the Past Games list
// (the review buttons replace the end buttons there).
let replayIndex = null, reviewMode = false;
// v215 (Jeff, Nov 30, 2026): game-review redesign — Optimal/Hide
// state for the review board (v216: no Hint stage — the button
// reads "Optimal" and toggles Optimal <-> Hide). The optimal move
// is cached per replay step (reviewHintStep) so stepping away and
// back re-solves; any board rebuild (renderReplay) clears it.
let reviewHintStage = null, reviewHintMove = null, reviewHintStep = -1;
// v317 (Jeff, Dec 17, 2026): pending Optimal reveal gated on Pro —
// set when a Free user taps Optimal in a review and the banners
// open instead (see reviewBoardHint); consumed by the Pro card's
// Go Pro, cleared by backing out or leaving the review.
let reviewOptimalGate = null;
// v319 (Jeff, Dec 17, 2026): true while the subscription banners
// are presented as a fixed overlay over a game review (see
// openProOverlay) — as opposed to the navigation flow, where
// profileProScreen is the current screen. Declared with the other
// review state so the scroll-lock backstop can read it at any time.
let proOverlayOpen = false;
// v217 follow-up (Jeff, Nov 30, 2026): the Optimal button's hanging
// bubble shows the step's optimal score, so the optimal for the
// current review step is computed at render time, not just on tap —
// cached per game + step so re-renders (polls, stat dismiss) do not
// re-run the solver, and stepping to another step recomputes.
let reviewOptCacheGame = null, reviewOptCacheStep = -1, reviewOptCacheMove = null, reviewOptCacheRack = null;
// v182: where the review was entered from — 'gamelog' (Game History
// list) or 'profile' (a longest/best word on the Profile tab).
// Exit routes back to the same place instead of always the log.
let reviewOrigin = 'gamelog';
// v199 (ADD-ON 4): the auth screen defaults to SIGN-UP while the
// userbase is growing (growth-phase default — flip back to
// 'signin' when the base is established). The boot code calls
// setAuthMode, which assigns authMode, so this declaration must
// already have run or the page dies before any screen shows
// (ReferenceError: Cannot access 'authMode' before initialization).
let authMode = 'signup';
let pending = []; // {row,col,letter,rackIndex}
let prePlayArmed = null; // v234: snapshot of the pending placement armed via Queue (null when not armed). Fires at the turn flip via maybeFirePrePlay.
// v252: turn-flip vibration — lastTurnGameId/lastTurnSeen remember the
// turn of the last renderGame in the same game, so the turn-flip buzz
// fires only on a real bot->human flip (never game start, resume, or a
// re-render). queuedPlayFired marks a queued move that was fired by
// maybeFirePrePlay and is awaiting its success buzz (cleared on any
// failure path, so a failed/cancelled queue never buzzes).
let lastTurnGameId = null, lastTurnSeen = null, queuedPlayFired = false;
let selectedRack = null, armed = {}, currentBot = 'competitive';
// Global drag state: only one drag can be live, and a stuck drag must be
// cleanable from anywhere (notably Play). The old per-tile closures could
// leave a drag alive with pointer capture held, so every later tap went to
// the captured tile instead of the button underneath — the frozen screen
// in Jeff's screenshot, and the "tap elsewhere, then Play works" pattern.
// v233: game drags are document-level (see enableRackDrag /
// enablePlacedDrag) — no pointer capture, so a renderGame rebuild
// cannot strand or kill the gesture. gameDragPointerDown is the
// HELD discriminator for game drags (the capture check below covers
// the puzzle drags, which still use capture): true from pointerdown
// until the drag's cleanup runs. liveRackDragIdx is the rack slot of
// a live rack drag, so a renderGame rebuild during the drag can
// re-hide that tile (the ghost is the tile while it is held).
let gameDragPointerDown = false, liveRackDragIdx = null, liveRackDragLetter = null;
// v242: the pend object of a live placed-tile drag, and its DOM node.
// renderGame rebuilds the whole board (boardEl.innerHTML = '') on
// every render, so without preserving this node the same way the rack
// drag's node is preserved (v235), an opponent move landing mid-drag
// destroys the held tile and iOS dispatches the pointerup to the
// detached node — the document listener never fires and the ghost
// freezes mid-air (Jeff, Dec 4, 2026: U ghost stuck over the board
// as Doppelgänger played). Set in enablePlacedDrag's pointerdown,
// cleared in its cleanup (and by any rack drag starting).
let livePlacedDragPend = null, livePlacedDragEl = null;
// v238: the letter (and grey/blue variant) currently shown in the drag
// ghost, so a mid-drag turn flip can re-render it. Set by showGhost,
// cleared by the game-drag cleanups.
let dragGhostLetter = null, dragGhostGrey = false;
// v235: last pointer activity of a live game drag (pointerdown or any
// pointermove the drag's own handler saw). The tickClocks watchdog
// uses it — see below.
let lastGameDragPointerAt = 0;
let activeDragCleanup = null, dragRegisteredAt = 0, dragCaptureEl = null, dragCaptureId = null;
function registerDragCleanup(fn, el, pointerId) { if (activeDragCleanup && activeDragCleanup !== fn) { try { activeDragCleanup(); } catch {} } activeDragCleanup = fn; dragRegisteredAt = Date.now(); dragCaptureEl = el || null; dragCaptureId = (pointerId == null ? null : pointerId); }
function clearDragCleanup(fn) { if (activeDragCleanup === fn) { activeDragCleanup = null; dragRegisteredAt = 0; dragCaptureEl = null; dragCaptureId = null; } }
function cleanupStuckDrag() { if (activeDragCleanup) { const fn = activeDragCleanup; activeDragCleanup = null; dragRegisteredAt = 0; dragCaptureEl = null; dragCaptureId = null; try { fn(); } catch {} } }
// v217 item 9: is the live drag's pointer still physically down?
// While it is, the element holds pointer capture; once the pointer
// lifts the UA releases capture, even when the pointerup event
// itself was lost — so capture is the discriminator between a HELD
// drag (never clean up) and a STRANDED one (clean up after 3s).
// No capture support / never captured: false, i.e. the old rule.
// v233: game drags hold no capture (document-level), so the
// gameDragPointerDown flag is their HELD discriminator instead.
function dragPointerHeld() {
  if (gameDragPointerDown) return true;
  try { return !!(dragCaptureEl && dragCaptureId !== null && typeof dragCaptureEl.hasPointerCapture === 'function' && dragCaptureEl.hasPointerCapture(dragCaptureId)); } catch { return false; }
}
// v212 (item 9): a drag whose pointerup never arrives (pointer capture
// lost/failed on iOS, finger lifted off-element, app backgrounded
// mid-drag) leaves activeDragCleanup set, and renderGame() then
// returns early at its head forever — while the 100ms tick keeps
// writing the live clocks and pollBotTurn keeps assigning new game
// states. That is the exact split in Jeff's George game: George
// moved, the poll assigned turn='human', the render never ran, so
// the display stayed on George while Jeff's (live, correct) clock
// ticked — and Shuffle, which calls cleanupStuckDrag() first,
// unfroze the display. dragRegisteredAt bounds any such freeze:
// tickClocks unsticks a drag idle for over 3s (a real drag moves
// the pointer continuously; a held-still drag snapping back is the
// price of never lying about the turn for longer).
const $ = id => document.getElementById(id);
// Optimistic rack refill (mirrors server refillRack/drawCapped exactly,
// including the >=2 vowels / >=2 consonants floor and the never-3-of-a-
// letter cap). v286 (Jeff, Dec 11, 2026): the deck repopulates at the
// Play tap with these letters, and the same rack is sent to the server
// as refillRack — the server validates it (unplayed slots unchanged,
// floor, cap, vowel/consonant need pattern) and records it as the
// authoritative rack, so the letters shown at the tap are the letters
// that stay. No blank slots, no letter swap when the reply lands.
const OPT_VOWELS = new Set(['A','E','I','O','U']);
const OPT_FREQ = [['A',8.59],['B',2.46],['C',2.39],['D',4.31],['E',9.43],['F',2.16],['G',3.00],['H',2.39],['I',6.26],['J',1.46],['K',1.77],['L',4.51],['M',2.68],['N',5.62],['O',6.43],['P',2.70],['Q',1.38],['R',6.44],['S',6.12],['T',6.17],['U',4.41],['V',1.94],['W',2.20],['X',1.51],['Y',2.20],['Z',1.48]];
const OPT_FREQ_CUM = []; { let s = 0; for (const [l, f] of OPT_FREQ) { s += f; OPT_FREQ_CUM.push([s, l]); } }
function optDrawLetter() { const r = Math.random() * 100; for (const [cum, l] of OPT_FREQ_CUM) if (r <= cum) return l; return 'E'; }
function optDrawCapped(counts, want) {
  const ok = (l) => (counts[l] || 0) < 2 && (want === 'any' || (want === 'vowel') === OPT_VOWELS.has(l));
  for (let i = 0; i < 100; i++) { const l = optDrawLetter(); if (ok(l)) return l; }
  for (const [l] of OPT_FREQ) if (ok(l)) return l;
  for (const [l] of OPT_FREQ) if ((counts[l] || 0) < 2) return l;
  return 'E';
}
function optRefillRack(rack, usedIndices) {
  const next = rack.slice(); const usedSet = new Set(usedIndices);
  const unplayed = next.filter((_, i) => !usedSet.has(i));
  const counts = {};
  for (const l of unplayed) counts[l] = (counts[l] || 0) + 1;
  let needV = Math.max(0, 2 - unplayed.filter(c => OPT_VOWELS.has(c)).length);
  let needC = Math.max(0, 2 - unplayed.filter(c => !OPT_VOWELS.has(c)).length);
  for (const idx of usedIndices) {
    let l;
    if (needV > 0) { l = optDrawCapped(counts, 'vowel'); needV--; }
    else if (needC > 0) { l = optDrawCapped(counts, 'consonant'); needC--; }
    else l = optDrawCapped(counts, 'any');
    next[idx] = l; counts[l] = (counts[l] || 0) + 1;
  }
  return next;
}
let optimisticPlay = false;
// v212 (item 8): the rack order after a Shuffle tapped while a Play is
// in flight. The shuffle then is local-only (blanks in the rack, so a
// server shuffle would 400) and the Play reply adopts the server rack
// wholesale, snapping the tiles back to pre-shuffle order. The
// recorded rack is merged onto the reply instead: recorded unplayed
// letters keep their shuffled slots, reply letters fill only the
// played (null) slots. Cleared on every play resolution.
let pendingShuffleRack = null;
// v212 (item 8): one shared reorder sync with a single retry. The old
// fire-and-forget .catch(()=>{}) dropped a reorder whose POST was
// lost, leaving the server on the old order; the retry re-sends once
// after ~1.5s. The adoption is sequence-guarded: a reply that lands
// after a newer state (a play reply, a poll that moved the game on)
// is dropped instead of reverting the board/turn to the pre-play
// snapshot. Adopting a reply also invalidates in-flight GETs, like
// the play reply does.
function syncRackOrder(rack) {
  if (!game || game.offline) return;
  const gameId = game.id, seqAtSend = gameAppliedSeq;
  const send = (attempt) => api(`/api/games/${gameId}/shuffle`, { method: 'POST', body: JSON.stringify({ rack }) })
    .then(d => { if (!game || game.id !== gameId || gameAppliedSeq > seqAtSend) return; game = d; gameAppliedSeq = gameFetchSeq; gameFetchAt = Date.now(); renderGame(); })
    .catch(() => { if (attempt === 0) setTimeout(() => send(1), 1500); });
  send(0);
}
// Display rounding is FLOOR: the displayed second is the completed
// second — 4:00 shows only at the exact start (240000ms), then 3:59
// once any time has elapsed, 3:58 a second later, and so on. There is
// no hold pinning 4:00 (v251 removed it, Jeff Dec 4, 2026: "Get rid of
// the 1 sec pause entirely") — the clock starts ticking immediately,
// so 4:00 shows briefly, then 3:59 for a full second. The old ceil
// problem (runoff parsed back from displayed text jumping up a second)
// no longer applies: runoff now starts from game state, not from
// displayed text.
const fmtClock = ms => { ms = Math.max(0, Math.floor(ms / 1000) * 1000); if (ms === 0) return '0:00'; const m = Math.floor(ms / 60000), s = Math.floor((ms % 60000) / 1000); return `${m}:${String(s).padStart(2, '0')}`; };
// Clock accuracy fix: the old code used Math.ceil, so the display was
// always rounded UP to the next second — the clock looked a second
// ahead of the real remaining time, and the bot runoff (parsed back
// from that displayed text) started a second high, i.e. it jumped UP
// before animating down 15s to the 20s mark. Floor matches the real time.
// The iOS shell (TestFlight) serves the app from capacitor://localhost,
// so a relative /api/... would resolve against the local file and fail.
// In the shell, every API call (fetch and the EventSource stream) goes
// to the live server instead. On the web the base is empty, so nothing
// changes there. Capacitor exposes window.Capacitor in the shell.
const API_BASE = (typeof window !== 'undefined' && window.Capacitor) ? 'https://duellogame.com' : '';
// The iOS shell is a Capacitor app; the web is not. Push
// notifications (v120) only exist in the shell.
const IS_CAPACITOR = (typeof window !== 'undefined' && !!window.Capacitor);
// App version (v115): the ?v=N cache-buster in index.html. The local
// definitions bundle is versioned with the same number so a rebuilt
// bundle is fetched fresh instead of served stale from the cache.
const APP_VERSION = 333;
// v192: transient failures are retried, not surfaced. On iOS a
// dead connection throws TypeError('Load failed') (WebKit) —
// Jeff saw that literal text on sign-in and on the challenge
// screen whenever the Render service blipped (a 502 hit the
// users-sheet sync at 18:20 the same evening he tested). Retry
// network errors and 502/503/504 up to 3 attempts with backoff;
// a failure that survives still throws a friendly message, never
// the raw browser text. 'Not signed in.' and server validation
// errors pass through untouched. No retry for account creation /
// code sending (not safe to repeat blindly) — that includes the
// delete-account code send, whose 503 used to be retried, which
// delayed its error past the confirm step (harness D3c caught it).
// A surviving 502/503/504 throws the server's own message when it
// has one ('Could not send the code. Try again.', 'No online
// players are available yet.') and the friendly message only when
// the gateway answered bare — either way, never the raw browser
// text.
const API_NO_RETRY = ['/api/signup', '/api/auth/request-code', '/api/auth/request-reset', '/api/me/delete/request-code', '/api/me/email-change/request-code'];
async function api(path, opts = {}) {
  const base = String(path).split('?')[0];
  const retryable = !API_NO_RETRY.includes(base);
  const delays = [300, 900];
  for (let attempt = 0; ; attempt++) {
    let r, j;
    try {
      r = await fetch(API_BASE + path, { ...opts, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}), ...(opts.headers || {}) } });
      j = await r.json().catch(() => ({}));
    } catch (e) {
      // fetch threw: the network failed before any response.
      const network = e instanceof TypeError || /load failed|failed to fetch|network/i.test((e && e.message) || '');
      if (network && retryable && attempt < delays.length) { await new Promise(res => setTimeout(res, delays[attempt])); continue; }
      if (network) throw new Error("Couldn't reach Duello. Check your connection and try again.");
      throw e;
    }
    if (r.ok) {
      // A successful call means we are online: if finished offline games are
      // waiting, drain them in the background (see scheduleDrain/drainOutbox).
      scheduleDrain();
      return j;
    }
    if (retryable && (r.status === 502 || r.status === 503 || r.status === 504) && attempt < delays.length) { await new Promise(res => setTimeout(res, delays[attempt])); continue; }
    if (r.status === 502 || r.status === 503 || r.status === 504) throw new Error(j.error || "Couldn't reach Duello. Check your connection and try again.");
    const e = new Error(j.error || 'Request failed'); e.status = r.status; if (j.invalidWords) e.invalidWords = j.invalidWords; throw e;
  }
}
// Play Online, Play Friends and Puzzle Quest need the server, so they are greyed
// out when there is no connection (Jeff, Nov 16, 2026). Bot games
// stay available — they are always native (v116). Reuses the
// existing .mode.greyed style. Called whenever the Home screen shows
// and on every online/offline change, so the buttons follow
// connectivity live. Puzzle Quest greys out like the others but has
// (v325) it opens the map.
function refreshOnlineButtons() {
  const offline = isOffline();
  for (const id of ['playOnlineBtn', 'playFriendsBtn', 'questBtn']) {
    const b = $(id); if (!b) continue;
    b.disabled = offline;
    b.classList.toggle('greyed', offline);
  }
}
// ---------- v131: home redesign + Daily Puzzle ----------
// Daily Puzzle streak: played dates live in localStorage (per device,
// offline-safe). A streak is consecutive played days ending today, or
// ending yesterday when today is not played yet.
// v191: 'solved' now means 'played a valid word' — the streak
// completes on the FIRST valid word of the day, not on the optimal
// score; the object is the highest score, not 100%. The store key
// and the function names are unchanged so every pre-v191 solve
// keeps counting; only the meaning changed. The store is now
// {solved, moves, times, best}: `moves` holds the BEST word's
// placements for the day (what reopens on the board), `times` the
// first-play time, `best` the best score per date (the week's % is
// best / that day's optimal).
// v257 (Jeff, Dec 6, 2026): the puzzle store is per ACCOUNT, not per
// device. The old single key held one user's solves on a shared
// device, so signing into a second account showed the first
// account's log — and the sync uploaded the first account's plays
// to the second account's server record. The key now carries the
// signed-in user's id (the username as a fallback if the id is
// ever missing — both are unique per account); with no user the
// 'anon' key is used so nothing throws before loadMe. Every
// accessor below reads the key through this function, so the store
// follows the signed-in account on every call.
function puzzleAccountTag() {
  if (me && me.id != null) return 'u' + String(me.id);
  if (me && typeof me.username === 'string' && me.username) return 'n' + me.username;
  return 'anon';
}
function puzzleStoreKey() { return 'duello-daily-puzzle-v1:' + puzzleAccountTag(); }
function puzzleSolvedDates() {
  try { const raw = JSON.parse(localStorage.getItem(puzzleStoreKey()) || 'null'); if (raw && Array.isArray(raw.solved)) return new Set(raw.solved); } catch {}
  return new Set();
}
// v156: solved is FOREVER — there is no unsolve any more (a Replay
// no longer unsolves), so the tombstone set is retired. A legacy
// tombstone left by a v155 Replay is simply never read again, and
// the store is now {solved, moves, times, best}.
// v156: the first-play time per date (ISO string) — recorded once,
// never overwritten: a better word later in the day keeps the
// original time.
function puzzleSolvedTimes() {
  try { const raw = JSON.parse(localStorage.getItem(puzzleStoreKey()) || 'null'); if (raw && raw.times && typeof raw.times === 'object') return raw.times; } catch {}
  return {};
}
// v153: the best move for a date ([{row, col, letter}]) — what the
// highest-scoring play put on the board, so a played puzzle reopens
// with the best word showing. Stored beside the played dates and
// synced the same way (the server's daily_puzzle_solves.placements
// column).
function puzzleSolvedMoves() {
  try { const raw = JSON.parse(localStorage.getItem(puzzleStoreKey()) || 'null'); if (raw && raw.moves && typeof raw.moves === 'object') return raw.moves; } catch {}
  return {};
}
// v191: the best score per date ({dateKey: score}) — the week's %
// is best / that day's optimal. A date with no best here either
// was never played, or was solved before v191 (no best was ever
// recorded for it — it reads 100%, see puzzleBestPct).
function puzzleBestScores() {
  try { const raw = JSON.parse(localStorage.getItem(puzzleStoreKey()) || 'null'); if (raw && raw.best && typeof raw.best === 'object') return raw.best; } catch {}
  return {};
}
function puzzleWriteStore(solved, moves, times, best) {
  try { localStorage.setItem(puzzleStoreKey(), JSON.stringify({ solved: [...solved].sort(), moves: moves || puzzleSolvedMoves(), times: times || puzzleSolvedTimes(), best: best || puzzleBestScores() })); } catch {}
}
// v191: record a valid word. The date enters the played set on the
// first valid word (that is the streak now), the best score and the
// best move update only when this word beats the day's best, and
// the first-play time is recorded once. `score` may be omitted
// (marking a date played with no word, as the old puzzleSaveSolved
// callers did) — then only the played set is touched. Returns
// whether this word set a new best. Only a new best is uploaded;
// if the POST fails (offline), the local save stands and the next
// sync uploads it (with the first-play time).
function puzzleSavePlay(dateKey, placements, score) {
  const set = puzzleSolvedDates(); set.add(dateKey);
  const moves = puzzleSolvedMoves();
  const best = puzzleBestScores();
  const times = puzzleSolvedTimes();
  let isNewBest = false;
  if (typeof score === 'number') {
    const prevBest = best[dateKey];
    isNewBest = prevBest == null || score > prevBest;
    if (isNewBest) {
      best[dateKey] = score;
      if (Array.isArray(placements) && placements.length) moves[dateKey] = placements.map(p => ({ row: p.row, col: p.col, letter: p.letter }));
    }
  }
  // First play wins — a better word later in the day keeps the original time.
  if (!times[dateKey]) times[dateKey] = new Date().toISOString();
  puzzleWriteStore(set, moves, times, best);
  if (isNewBest && token && !isOffline()) api('/api/daily-puzzle/solve', { method: 'POST', body: JSON.stringify({ date: dateKey, placements: moves[dateKey] || undefined, solvedAt: times[dateKey], bestScore: score }) }).catch(() => {});
  // v308: a new best changes the Average Daily Puzzle — refresh the
  // profile stats in the background so the tab shows it. The first
  // solve of the day is always a new best, so this also covers a
  // fresh completion; a worse word changes nothing, so it refreshes
  // nothing. Fire-and-forget, shared in-flight.
  if (isNewBest) { try { refreshProfileStats(); } catch {} }
  return isNewBest;
}
// v191: a day's best percentage — best score / that day's optimal,
// rounded, clamped to 100. Null when the day was never played (no
// % to show). A pre-v191 solve has no recorded best — it solved at
// the optimal or better, so it reads 100%.
function puzzleBestPct(dateKey, optimalScore) {
  if (!optimalScore) return null;
  const best = puzzleBestScores()[dateKey];
  if (best != null) return Math.min(100, Math.round(best / optimalScore * 100));
  if (puzzleSolvedDates().has(dateKey)) return 100;
  return null;
}
// v195: the 2-minute timed window. The window starts on the first
// open of that day's puzzle and is wall-clock based — the start is
// persisted per date, so leaving the puzzle or closing the app
// never pauses it: remaining = start + 2 min - now, computed on
// every tick/render. After the window the score locks (the best %
// within the window is final) and Share appears.
const PUZZLE_TIMER_MS = 120000;
// v257: the 2-minute window start is per-account state too — a
// timer Jeff started must not leak into Natalie's puzzle. Same
// per-account tag as the store.
function puzzleTimerKey() { return 'duello-daily-puzzle-timer-v1:' + puzzleAccountTag(); }
function puzzleTimerStarts() {
  try { const raw = JSON.parse(localStorage.getItem(puzzleTimerKey()) || 'null'); if (raw && typeof raw === 'object') return raw; } catch {}
  return {};
}
function puzzleTimerStartMs(dateKey) {
  const starts = puzzleTimerStarts();
  if (starts[dateKey] == null) {
    starts[dateKey] = Date.now();
    try { localStorage.setItem(puzzleTimerKey(), JSON.stringify(starts)); } catch {}
  }
  return starts[dateKey];
}
function puzzleTimerRemainingMs(dateKey) {
  const starts = puzzleTimerStarts();
  const start = starts[dateKey];
  if (start == null) return PUZZLE_TIMER_MS;
  // Clamp: a clock skew (or a fixed-date test) must never show a
  // negative or >2:00 remaining.
  return Math.max(0, Math.min(PUZZLE_TIMER_MS, start + PUZZLE_TIMER_MS - Date.now()));
}
function puzzleTimerText(ms) {
  const s = Math.max(0, Math.ceil(ms / 1000));
  return Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0');
}
// The posted score for the open puzzle: the locked % once the window
// is over, else the best % so far (0 when nothing has been played).
function puzzlePostedPct(st) {
  if (st.lockedPct != null) return st.lockedPct;
  const p = puzzleBestPct(st.dateKey, st.puzzle.optimalScore);
  return p == null ? 0 : p;
}
let puzzleTimerInterval = null;
function puzzleClearTimerInterval() { if (puzzleTimerInterval) { clearInterval(puzzleTimerInterval); puzzleTimerInterval = null; } }
function puzzleUpdateTimerPill() {
  const st = puzzleBoardState; if (!st || st.timerDone) return;
  const pill = $('puzzleTimerPill'); if (!pill) return;
  const clock = $('puzzleTimerClock'), pct = $('puzzleTimerPct');
  // v325: the boss pill shows the attempt's remaining 2:00 + the
  // best % so far, in the same design as the daily pill.
  // v330: while the 5s entry countdown is on (puzzleCounting) the
  // pill ALWAYS reads 2:00 — an expired-window re-entry otherwise
  // shows 0:00 through the countdown (the stale timer start from
  // the timed-out attempt reads as 0 remaining).
  if (st.quest && st.isBoss) {
    const rem = puzzleCounting ? QUEST_TIMER_MS : questTimerRemainingMs(st.bossAttemptKey);
    if (clock) clock.textContent = puzzleTimerText(rem);
    if (pct) pct.textContent = questPostedPct(st) + '%';
    return;
  }
  if (!st.isToday) return;
  if (clock) clock.textContent = puzzleTimerText(puzzleTimerRemainingMs(st.dateKey));
  if (pct) pct.textContent = puzzlePostedPct(st) + '%';
}
function puzzleTickTimer() {
  const st = puzzleBoardState; if (!st || st.timerDone) { puzzleClearTimerInterval(); return; }
  // v325: the boss tick ends in "Caesar wins!" (not the daily
  // lock) when its 2:00 runs out without the optimal move.
  if (st.quest && st.isBoss) {
    if (questTimerRemainingMs(st.bossAttemptKey) <= 0) { questBossLose(); return; }
    puzzleUpdateTimerPill();
    questUpdateTaunt();
    return;
  }
  if (!st.isToday) { puzzleClearTimerInterval(); return; }
  if (puzzleTimerRemainingMs(st.dateKey) <= 0) { puzzleLockTimer(); return; }
  puzzleUpdateTimerPill();
}
function puzzleStartTimerInterval() {
  puzzleClearTimerInterval();
  puzzleTimerInterval = setInterval(puzzleTickTimer, 1000);
}
// v326: Caesar's taunts, driven by the 1s boss tick (elapsed wall
// time): 10-20s "You'll never defeat Caesar!", 40-50s "OOOH OOOH
// AAHH AHHH!", 70-80s "Time is ticking!", 100s to the fight's end
// "No one beats monkey!". Outside the windows the bubble is
// hidden. (0:00 is "Caesar reigns!" in the lose overlay, and a win
// hides the bubble outright — see questRecordPlay.)
// v330: the Yeti uses Caesar's timing standard with his own five
// lines, in order: "I'm cold as ice!", "Starting to shiver?",
// "Better hurry!", "I'm gonna eat you up!", "Take a cocoa break."
// (the last doubles as his 0:00 loss line).
function questUpdateTaunt() {
  const st = puzzleBoardState; if (!st || !st.quest || !st.isBoss) return;
  const taunt = $('questBossTaunt'); if (!taunt) return;
  const elapsed = (QUEST_TIMER_MS - questTimerRemainingMs(st.bossAttemptKey)) / 1000;
  const world = (questState().world || 1);
  const lines = world === 2
    ? ["I'm cold as ice!", 'Starting to shiver?', 'Better hurry!', "I'm gonna eat you up!"]
    : ["You'll never defeat Caesar!", 'OOOH OOOH AAHH AHHH!', 'Time is ticking!', 'No one beats monkey!'];
  let text = null;
  if (elapsed >= 10 && elapsed < 20) text = lines[0];
  else if (elapsed >= 40 && elapsed < 50) text = lines[1];
  else if (elapsed >= 70 && elapsed < 80) text = lines[2];
  else if (elapsed >= 100) text = lines[3];
  if (text) { if (taunt.textContent !== text) taunt.textContent = text; taunt.classList.remove('hidden'); }
  else taunt.classList.add('hidden');
}
// v326: the boss row — pill (left third), taunt bubble, Caesar —
// shares ONE vertical centre: the pill's centre, measured live
// (never assumed from the rendering). The foe's circle centre and
// the bubble's centre both land on it; the pill's centre sits
// midway between the subtitle bottom and the strength top.
function questAlignBossRow() {
  const st = puzzleBoardState; if (!st || !st.quest || !st.isBoss) return;
  const pill = $('puzzleTimerPill'), sec = $('puzzleBoardScreen');
  // v330: the foe is per-world — Yeti on World 2, Caesar on World 1.
  const foe = (questState().world || 1) === 2 ? $('questYetiFoe') : $('questBossFoe'), taunt = $('questBossTaunt');
  if (!pill || !sec || !foe) return;
  const pr = pill.getBoundingClientRect(), sr = sec.getBoundingClientRect();
  if (!pr.height) return;
  const cy = pr.top - sr.top + pr.height / 2;
  foe.style.top = (cy - 36) + 'px'; // the foe is 100 tall; its 72 circle centres on cy
  if (taunt) taunt.style.top = cy + 'px'; // translateY(-50%) centres the bubble on cy
}
// v197 (Jeff, Nov 25, 2026): the daily puzzle gets the same 5-second
// countdown as the game — but only on FIRST entry of today's puzzle
// (no valid word recorded for today yet). During the countdown the
// board premiums, the board layout (fixed tiles) and the rack stay
// hidden — premiums and tiles hide via the #puzzleBoardScreen.counting
// CSS (the game's v178 rule, mirrored), the rack renders as blank
// slots in renderPuzzleBoard — and the 2:00 timer starts only when
// the board populates at the countdown's end. Resuming today (a word
// already recorded) or opening any past puzzle from the log shows
// the board at once, no countdown.
let puzzleCounting = false, puzzleCountdownInterval = null, puzzleCountdownEndTimer = null;
function puzzleClearEntryCountdown() {
  if (puzzleCountdownInterval) { clearInterval(puzzleCountdownInterval); puzzleCountdownInterval = null; }
  if (puzzleCountdownEndTimer) { clearTimeout(puzzleCountdownEndTimer); puzzleCountdownEndTimer = null; }
  puzzleCounting = false;
  try { $('puzzleBoardScreen').classList.remove('counting'); $('puzzleCountdownOverlay').classList.add('hidden'); } catch {}
}
function startPuzzleEntryCountdown() {
  const st = puzzleBoardState; if (!st) return;
  puzzleCounting = true;
  $('puzzleBoardScreen').classList.add('counting');
  // Re-render so the rack is blank slots (and Recall/Shuffle are
  // disabled) during the wait, even if an earlier render drew
  // letters before the flag set — the game's startCountdown does
  // the same for its rack.
  renderPuzzleBoard();
  const ov = $('puzzleCountdownOverlay'); if (ov) ov.classList.remove('hidden');
  const num = $('puzzleCountdownNum');
  const targetMs = Date.now() + 5000;
  let shown = null;
  const finish = () => {
    if (puzzleCountdownInterval) { clearInterval(puzzleCountdownInterval); puzzleCountdownInterval = null; }
    if (puzzleCountdownEndTimer) { clearTimeout(puzzleCountdownEndTimer); puzzleCountdownEndTimer = null; }
    endPuzzleEntryCountdown();
  };
  const tick = () => {
    const n = Math.ceil((targetMs - Date.now()) / 1000);
    if (n <= 0) { finish(); return; }
    if (n !== shown) { shown = n; if (num) num.textContent = String(n); }
  };
  if (num) { num.textContent = String(Math.max(1, Math.ceil((targetMs - Date.now()) / 1000))); shown = Number(num.textContent); }
  puzzleCountdownInterval = setInterval(tick, 200);
  // v286: end at the exact target, not up to 200ms late on the tick.
  puzzleCountdownEndTimer = setTimeout(finish, Math.max(0, targetMs - Date.now()));
}
function endPuzzleEntryCountdown() {
  const st = puzzleBoardState;
  puzzleClearEntryCountdown();
  if (!st) return;
  // The 2:00 window starts when the board populates, not during
  // the countdown. Daily: the day's window (puzzleTimerStartMs).
  // v327: a boss fight starts its OWN wall clock here instead
  // (questTimerStartMs, idempotent — the single write for a fresh
  // attempt, so the 5s countdown never eats into the 2 minutes).
  // A Daily dateKey must never reach the quest timer store, and a
  // boss attempt key must never reach the daily timer store.
  if (st.quest) { if (st.isBoss && !st.timerDone) questTimerStartMs(st.bossAttemptKey); }
  else puzzleTimerStartMs(st.dateKey);
  renderPuzzleBoard();
  // v327: the boss interval starts here too (openQuestPuzzle defers
  // it while the countdown runs).
  if (st.quest) { if (st.isBoss && !st.timerDone) puzzleStartTimerInterval(); }
  else if (st.isToday && !st.timerDone) puzzleStartTimerInterval();
  // v328: an expired boss window shows the loss state now that the
  // countdown has run — the board was blank through the countdown,
  // and only now does "Caesar wins." land. (The interval above
  // started for the fresh case only in effect: an expired window
  // has no time left, so stop it and present the loss.)
  if (st.quest && st.isBoss && st.bossExpired) {
    puzzleClearTimerInterval();
    st.timerDone = true;
    st.bossLost = true;
    // v329: the attempt is over — drop its timer start (the same
    // clear questBossLose does for a live expiry), so a loss-exit
    // + Play Boss retries the same puzzle at a fresh 2:00 instead
    // of re-opening the expired window and losing again the moment
    // the countdown ends.
    if (st.bossAttemptKey) questTimerClear(st.bossAttemptKey);
    questBossLossView();
    renderPuzzleBoard();
  }
}
// v195: lock the day's score at the end of the timed window (or the
// moment the optimal word lands). The best % within the window is
// final — later play is practice and never moves it. The pill goes
// away, the locked score centers at the top, Share appears.
function puzzleLockTimer() {
  const st = puzzleBoardState; if (!st) return;
  if (st.quest) return; // v325: quest has its own win/lose handling, never the daily lock.
  if (st.timerDone) return;
  st.timerDone = true;
  st.lockedPct = puzzlePostedPct(st);
  puzzleClearTimerInterval();
  const pill = $('puzzleTimerPill'); if (pill) pill.classList.add('hidden');
  const fin = $('puzzleFinalScore');
  if (fin) { fin.textContent = st.lockedPct + '%'; fin.classList.remove('hidden'); }
  // v214: the final-score row (score + Share beside it) is the
  // layout unit that swaps with the pill — it un-hides with the
  // score, so the row and the score never disagree.
  const finRow = $('puzzleFinalRow');
  if (finRow) finRow.classList.remove('hidden');
  // v198: "Final score." sits under the finalized score (grey,
  // small, centered) — only once the score is final, never while
  // the timed pill is showing. v200: the label keeps its space
  // (label-hidden = invisible, not display:none), so revealing it
  // never shifts the board down.
  const finLabel = $('puzzleFinalScoreLabel');
  if (finLabel) finLabel.classList.remove('label-hidden');
  renderPuzzleBoard();
}
let puzzleServerSynced = false;
async function puzzleSyncFromServer() {
  if (!token || isOffline()) return false;
  // v156: solved is forever — there is no unsolve any more (Replay
  // no longer unsolves), so tombstones are retired. A legacy
  // tombstone from a v155 Replay is ignored, never uploaded, and
  // never deletes a merged date.
  let serverSolved, serverMoves = {}, serverTimes = {}, serverBest = {};
  try {
    const j = await api('/api/daily-puzzle');
    serverSolved = new Set(Array.isArray(j.solved) ? j.solved : []);
    if (j.moves && typeof j.moves === 'object') serverMoves = j.moves;
    if (j.solvedAt && typeof j.solvedAt === 'object') serverTimes = j.solvedAt;
    if (j.bestScores && typeof j.bestScores === 'object') serverBest = j.bestScores;
  } catch { return false; }
  // Upload local plays the server lacks (offline plays, and plays
  // from before the account state existed) — with the best move and
  // best score, so the other device shows the word too, and with
  // the first-play time, so the other device shows the true time.
  // A local best that BEATS the server's is uploaded too (the
  // server takes the greater of the two). The server stamps
  // solved_at on insert and never updates it, so the first play
  // wins there too.
  const local = puzzleSolvedDates();
  const localMoves = puzzleSolvedMoves();
  const localTimes = puzzleSolvedTimes();
  const localBest = puzzleBestScores();
  for (const d of [...local]) {
    const lb = localBest[d];
    if (!serverSolved.has(d) || (lb != null && (serverBest[d] == null || lb > serverBest[d]))) {
      try { await api('/api/daily-puzzle/solve', { method: 'POST', body: JSON.stringify({ date: d, placements: localMoves[d] || undefined, solvedAt: localTimes[d] || undefined, bestScore: lb }) }); } catch {}
    }
  }
  // Merge is the union. The best score is the max of the two sides
  // per date, and the winning side's move rides with it (the
  // server's wins a tie, as before). The server's first-play time
  // wins for a date it has; a local time fills in only when the
  // server has none (e.g. a legacy solve recorded before the
  // server returned times).
  const merged = new Set([...local, ...serverSolved]);
  const mergedMoves = {};
  const mergedBest = {};
  for (const d of merged) {
    const lb = localBest[d], sb = serverBest[d];
    if (lb != null && sb != null) mergedBest[d] = Math.max(lb, sb);
    else if (lb != null) mergedBest[d] = lb;
    else if (sb != null) mergedBest[d] = sb;
    if (sb != null && (lb == null || sb >= lb)) { if (serverMoves[d]) mergedMoves[d] = serverMoves[d]; else if (localMoves[d]) mergedMoves[d] = localMoves[d]; }
    else if (localMoves[d]) mergedMoves[d] = localMoves[d];
    else if (serverMoves[d]) mergedMoves[d] = serverMoves[d];
  }
  const mergedTimes = {};
  for (const d of merged) { if (serverTimes[d]) mergedTimes[d] = serverTimes[d]; else if (localTimes[d]) mergedTimes[d] = localTimes[d]; }
  puzzleWriteStore(merged, mergedMoves, mergedTimes, mergedBest);
  // v257: the sync is per-account by construction — the accessors
  // above read the signed-in user's key, and /api/daily-puzzle is
  // token-scoped, so this account's local plays can only ever
  // upload to this account's server record, never another's.
  // Retire the old shared keys — but ONLY when every date they
  // hold is already in this account's merged store, so no unsynced
  // play is ever lost. The legacy data belongs to whoever used
  // this device before the per-account store existed; if it holds
  // dates the server has never seen, it stays put (inert — nothing
  // reads it after v257) rather than being deleted or carried into
  // this account.
  try {
    const legacyRaw = localStorage.getItem('duello-daily-puzzle-v1');
    if (legacyRaw) {
      const legacy = JSON.parse(legacyRaw);
      const legacyDates = Array.isArray(legacy && legacy.solved) ? legacy.solved : [];
      const legacyTimerRaw = localStorage.getItem('duello-daily-puzzle-timer-v1');
      let legacyTimerDates = [];
      try { const lt = JSON.parse(legacyTimerRaw || 'null'); if (lt && typeof lt === 'object') legacyTimerDates = Object.keys(lt); } catch {}
      if (legacyDates.every(d => merged.has(d)) && legacyTimerDates.every(d => merged.has(d))) {
        localStorage.removeItem('duello-daily-puzzle-v1');
        localStorage.removeItem('duello-daily-puzzle-timer-v1');
      }
    }
  } catch {}
  return true;
}

// ---------- v325: Puzzle Quest ----------
// World 1 is a forest: 9 untimed level puzzles, then the Boss
// (10th level), a gorilla named Caesar. Levels and boss puzzles
// live in quest-puzzles.json (same entry shape as the Daily
// Puzzle: board/rack/premiums/optimalScore/optimalWord) and are
// the SAME puzzle for every user. The play screen IS the Daily
// Puzzle screen (#puzzleBoardScreen) with a quest mode flag —
// no duplicated board/validation code. Quest deltas: no clock
// on levels 1-9 (and no 5s entry countdown), no Hint, no Share,
// confetti on solve then STAY on the screen, Exit returns to
// the forest map. The boss runs a 2:00 wall-clock window (same
// design as daily); "Caesar wins!" shows ONLY when the 2:00
// runs out without the optimal move — a wrong/non-optimal move
// never loses, you keep trying with the sliding-scale feedback
// until the clock expires. Beat him to advance to World 2
// (Mountains, v330): 9 more untimed levels, then the Boss, a
// Yeti. Same design as World 1 throughout — same puzzle shape,
// same gates, same boss rules, world-qualified keys.
// Puzzle density rule (v325): quest puzzles carry 14-18
// premiums each (daily baseline 10-12) — future daily puzzles
// should use the higher density too. The live daily puzzles
// are untouched by this change.
const QUEST_NODES = [[62,700],[130,640],[100,580],[175,520],[150,460],[225,400],[200,340],[275,280],[250,220],[320,165]];
const QUEST_HOP_WP = [[[62, 700], [76.5, 689.2], [97.9, 673.8], [118.3, 656.4], [130, 640]], [[130, 640], [126.9, 625.0], [114.6, 610.0], [102.4, 595.0], [100, 580]], [[100, 580], [113.7, 565.0], [137.2, 550.0], [160.8, 535.0], [175, 520]], [[175, 520], [173.4, 505.0], [162.5, 490.0], [151.6, 475.0], [150, 460]], [[150, 460], [164.1, 445.0], [187.5, 430.0], [210.9, 415.0], [225, 400]], [[225, 400], [223.4, 385.0], [212.5, 370.0], [201.6, 355.0], [200, 340]], [[200, 340], [214.1, 325.0], [237.5, 310.0], [260.9, 295.0], [275, 280]], [[275, 280], [273.6, 264.9], [262.8, 249.7], [251.9, 234.6], [250, 220]], [[250, 220], [262.5, 204.6], [283.4, 188.8], [305.2, 174.8], [320, 165]]];
const QUEST_BOSS_KEYS = ['boss-1','boss-2','boss-3','boss-4','boss-5','boss-6','boss-7','boss-8','boss-9','boss-10'];
// v330 (Jeff, Dec 19, 2026): World 2 (Mountains) — the Yeti boss
// cycle, same shuffled no-repeat queue mechanic as Caesar's.
// Quest keys are world-qualified: levels 'w2-level-N', boss
// 'w2-boss-N'. Per-world helpers so no World 1 code path has to
// know which world it is in.
const QUEST_BOSS_KEYS2 = ['w2-boss-1','w2-boss-2','w2-boss-3','w2-boss-4','w2-boss-5','w2-boss-6','w2-boss-7','w2-boss-8','w2-boss-9','w2-boss-10'];
function questBossKeys(world) { return world === 2 ? QUEST_BOSS_KEYS2 : QUEST_BOSS_KEYS; }
function questCompletedList(s, world) { return world === 2 ? s.completed2 : s.completed; }
function questBossName(world) { return world === 2 ? 'Yeti' : 'Caesar'; }
function questThemeName(world) { return world === 2 ? 'Mountains' : 'Forest'; }
function questLevelKey(level, world) { return world === 2 ? 'w2-level-' + level : 'level-' + level; }
function questBossQueueOf(s, world) { return world === 2 ? s.bossQueue2 : s.bossQueue; }
function questBossPosOf(s, world) { return world === 2 ? s.bossPos2 : s.bossPos; }
// v330: the post-boss ending hops up the path off the top edge via
// questHopExitUp (the transition rendering's exit waypoints) — the
// QUEST_END_WP polyline is retired (its curve is the same path,
// sampled as 3 hop landings in questHopExitUp).
let questEndingRunning = false;
// Boss queue: a shuffled order of the 10 boss puzzles. Each
// attempt serves the next in the queue (first pick random via
// the shuffle, then sequential, no repeats until all 10 are
// attempted). The queue position is persisted, so returning
// after beating him continues from the next in the sequence.
function questShuffledBossQueue() {
  const a = QUEST_BOSS_KEYS.slice();
  for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); const t = a[i]; a[i] = a[j]; a[j] = t; }
  return a;
}
// v330: the Yeti queue — same shuffle, World 2 keys.
function questShuffledBossQueue2() {
  const a = QUEST_BOSS_KEYS2.slice();
  for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); const t = a[i]; a[i] = a[j]; a[j] = t; }
  return a;
}
function questStoreKey() { return 'duello-quest-v1:' + puzzleAccountTag(); }
function questRead() {
  try { const raw = JSON.parse(localStorage.getItem(questStoreKey()) || 'null'); if (raw && typeof raw === 'object') return raw; } catch {}
  return {};
}
function questWrite(s) { try { localStorage.setItem(questStoreKey(), JSON.stringify(s)); } catch {} }
// completed: level numbers 1-10 (10 = boss). selected: the level
// the knight stands on (and Play opens). best/moves: best score
// and best move per quest key ('level-N' / 'boss-N'), mirroring
// the daily store's best/moves maps. bossQueue/bossPos/bossBeaten:
// the boss attempt queue (see above). bossEndingSeen (v326): the
// post-boss ending has played — set when the sequence starts.
function questState() {
  const s = questRead();
  let dirty = false;
  if (!Array.isArray(s.completed)) { s.completed = []; dirty = true; }
  if (!s.best || typeof s.best !== 'object') { s.best = {}; dirty = true; }
  if (!s.moves || typeof s.moves !== 'object') { s.moves = {}; dirty = true; }
  if (!Array.isArray(s.bossQueue) || s.bossQueue.length !== 10) { s.bossQueue = questShuffledBossQueue(); s.bossPos = 0; dirty = true; }
  if (!Number.isInteger(s.bossPos) || s.bossPos < 0 || s.bossPos > 9) { s.bossPos = 0; dirty = true; }
  if (typeof s.bossBeaten !== 'boolean') { s.bossBeaten = false; dirty = true; }
  // v330: World 2 (Mountains) completion + Yeti boss queue — same
  // shapes as World 1, separate lists so the worlds never mix.
  if (!Array.isArray(s.completed2)) { s.completed2 = []; dirty = true; }
  if (!Array.isArray(s.bossQueue2) || s.bossQueue2.length !== 10) { s.bossQueue2 = questShuffledBossQueue2(); s.bossPos2 = 0; dirty = true; }
  if (!Number.isInteger(s.bossPos2) || s.bossPos2 < 0 || s.bossPos2 > 9) { s.bossPos2 = 0; dirty = true; }
  if (typeof s.bossBeaten2 !== 'boolean') { s.bossBeaten2 = false; dirty = true; }
  // endingWorld — the world whose boss was beaten and whose ending
  // plays on map return (1 = Caesar shrink + travel to World 2,
  // 2 = Yeti shrink + "More quests coming soon!").
  if (!Number.isInteger(s.endingWorld) || (s.endingWorld !== 1 && s.endingWorld !== 2)) { s.endingWorld = 1; dirty = true; }
  if (typeof s.bossEndingSeen !== 'boolean') { s.bossEndingSeen = false; dirty = true; }
  // v328: world — the map the player is on (1 = forest, 2 = the
  // mirrored next world, reached by beating Caesar). endingPending
  // — a boss win is waiting for its ending sequence on the next map
  // return; set by questRecordPlay on EVERY boss win, consumed by
  // openQuestMap at sequence start (v326 latched bossEndingSeen
  // instead, so replays never replayed the ending).
  if (!Number.isInteger(s.world) || (s.world !== 1 && s.world !== 2)) { s.world = 1; dirty = true; }
  if (typeof s.endingPending !== 'boolean') { s.endingPending = false; dirty = true; }
  // v327: beatenToday — the nodes beaten today (local date key) for
  // the Free one-per-day gate: any beaten node that day consumes
  // it, and Play on any OTHER node shows the limit banner. hintDay
  // — the local date key the quest Hint was last used (one per day).
  if (!s.beatenToday || typeof s.beatenToday !== 'object' || !Array.isArray(s.beatenToday.nodes)) { s.beatenToday = { day: '', nodes: [] }; dirty = true; }
  // v330: beatenToday.nodes is world-qualified keys now ('level-N',
  // 'boss', 'w2-level-N', 'w2-boss') — a bare number is a World 1
  // node from before v330; normalize it once on read.
  if (s.beatenToday.nodes.some(n => typeof n === 'number')) {
    s.beatenToday.nodes = s.beatenToday.nodes.map(n => typeof n === 'number' ? (n === 10 ? 'boss' : 'level-' + n) : n);
    dirty = true;
  }
  if (typeof s.hintDay !== 'string') { s.hintDay = ''; dirty = true; }
  // v332: hintNode / hintCell — WHICH node the day's Hint was used on
  // (quest key, e.g. 'level-3' / 'w2-level-5') and WHICH space it
  // revealed ('r,c'). Re-entering that node the same day re-shows
  // the same gold space until the 100% move is found; any other node
  // shows nothing (the button is spent for the day anyway).
  if (typeof s.hintNode !== 'string') { s.hintNode = ''; dirty = true; }
  if (typeof s.hintCell !== 'string') { s.hintCell = ''; dirty = true; }
  if (!Number.isInteger(s.selected) || s.selected < 1 || s.selected > 10) { s.selected = questUnlocked(s); dirty = true; }
  if (dirty) questWrite(s);
  return s;
}
function questUnlocked(s, world) {
  const done = questCompletedList(s, world || s.world || 1);
  for (let n = 1; n <= 10; n++) if (!done.includes(n)) return n;
  return 10; // everything beaten — the boss stays replayable
}
// v325: the boss 2:00 window is wall-clock persisted per ATTEMPT
// (boss key + queue position), exactly like the daily timer's
// per-date store — leaving the puzzle or closing the app never
// pauses it. The daily timer store is keyed by date; quest has
// its own key space so the two can never collide.
const QUEST_TIMER_MS = 120000;
function questTimerKey() { return 'duello-quest-timer-v1:' + puzzleAccountTag(); }
function questTimerStarts() {
  try { const raw = JSON.parse(localStorage.getItem(questTimerKey()) || 'null'); if (raw && typeof raw === 'object') return raw; } catch {}
  return {};
}
function questTimerStartMs(attemptKey) {
  const starts = questTimerStarts();
  if (starts[attemptKey] == null) {
    starts[attemptKey] = Date.now();
    try { localStorage.setItem(questTimerKey(), JSON.stringify(starts)); } catch {}
  }
  return starts[attemptKey];
}
function questTimerClear(attemptKey) {
  // v329: drop a finished or abandoned attempt's timer start, so a
  // reshuffled queue can never re-serve that key already expired
  // (and a loss-exit replay opens at a fresh 2:00 instead of an
  // instantly-expired window). Called on boss win, boss loss, and
  // boss-attempt abandon (closeQuestPuzzle).
  const starts = questTimerStarts();
  if (starts[attemptKey] == null) return;
  delete starts[attemptKey];
  try { localStorage.setItem(questTimerKey(), JSON.stringify(starts)); } catch {}
}
function questTimerRemainingMs(attemptKey) {
  const starts = questTimerStarts();
  const start = starts[attemptKey];
  if (start == null) return QUEST_TIMER_MS;
  return Math.max(0, Math.min(QUEST_TIMER_MS, start + QUEST_TIMER_MS - Date.now()));
}
// v331: the boss pill's % is the CURRENT attempt's best (0 until a
// live placement lands), not the stored best from a previous
// attempt — a re-entered boss puzzle used to read 100% in the pill
// while the board sat empty (the same stale state item 4 kills on
// the strength bar). The stored best stays in questState; only the
// pill's read is attempt-scoped.
function questPostedPct(st) {
  return st.lastPct == null ? 0 : Math.round(st.lastPct);
}
let questPuzzlesCache = null;
async function loadQuestPuzzles() {
  if (questPuzzlesCache) return questPuzzlesCache;
  try {
    const r = await fetch('/quest-puzzles.json?v=' + APP_VERSION);
    if (!r.ok) return null;
    questPuzzlesCache = await r.json();
    return questPuzzlesCache;
  } catch { return null; }
}
// v325: quest sync mirrors puzzleSyncFromServer (daily): the
// server record is the account's, the local store is the
// offline fallback, merge is the union with max best per key,
// and the server's boss queue wins when it has one. Quest is
// kept OUT of profile stats — nothing here touches
// puzzleSavePlay / refreshProfileStats / avgPuzzleScore.
let questServerSynced = false;
async function questSyncFromServer() {
  if (!token || isOffline()) return false;
  let srv = null;
  try { srv = await api('/api/quest'); } catch { return false; }
  const local = questState();
  const sBest = (srv && srv.bestScores && typeof srv.bestScores === 'object') ? srv.bestScores : {};
  const sSolved = new Set(Array.isArray(srv && srv.solved) ? srv.solved : []);
  for (const key of Object.keys(local.best)) {
    const lb = local.best[key];
    if (!sSolved.has(key) || (sBest[key] == null || lb > sBest[key])) {
      try { await api('/api/quest/solve', { method: 'POST', body: JSON.stringify({ key, placements: local.moves[key] || undefined, bestScore: lb }) }); } catch {}
    }
  }
  if ((!srv || !Array.isArray(srv.bossQueue) || !srv.bossQueue.length) && (local.bossPos > 0 || local.bossBeaten || local.completed.includes(10))) {
    try { await api('/api/quest/state', { method: 'POST', body: JSON.stringify({ bossQueue: local.bossQueue, bossPos: local.bossPos, bossBeaten: local.bossBeaten, bossQueue2: local.bossQueue2, bossPos2: local.bossPos2, bossBeaten2: local.bossBeaten2 }) }); } catch {}
  } else if ((!srv || !Array.isArray(srv.bossQueue2) || !srv.bossQueue2.length) && (local.bossPos2 > 0 || local.bossBeaten2 || local.completed2.includes(10))) {
    // v330: World 1 state is already on the server but World 2 is
    // not — post both worlds so the Yeti queue is not lost.
    try { await api('/api/quest/state', { method: 'POST', body: JSON.stringify({ bossQueue: local.bossQueue, bossPos: local.bossPos, bossBeaten: local.bossBeaten, bossQueue2: local.bossQueue2, bossPos2: local.bossPos2, bossBeaten2: local.bossBeaten2 }) }); } catch {}
  }
  const merged = questState();
  for (const key of (srv && srv.solved) || []) {
    // v330: World 2 keys ('w2-level-N' / 'w2-boss-N') merge into
    // completed2; World 1 keys into completed, as before.
    const m = /^(w2-)?(level|boss)-(\d+)$/.exec(String(key));
    if (!m) continue;
    const n = m[2] === 'boss' ? 10 : Number(m[3]);
    const list = m[1] ? merged.completed2 : merged.completed;
    if (n >= 1 && n <= 10 && !list.includes(n)) list.push(n);
  }
  merged.completed.sort((a, b) => a - b);
  merged.completed2.sort((a, b) => a - b);
  for (const key of Object.keys(sBest)) {
    const sb = sBest[key], lb = merged.best[key];
    if (lb == null || sb > lb) {
      merged.best[key] = sb;
      if (srv.moves && srv.moves[key]) merged.moves[key] = srv.moves[key];
    }
  }
  if (srv && Array.isArray(srv.bossQueue) && srv.bossQueue.length === 10) {
    merged.bossQueue = srv.bossQueue;
    merged.bossPos = Number.isInteger(srv.bossPos) ? srv.bossPos : 0;
    merged.bossBeaten = !!srv.bossBeaten;
  }
  // v330: the Yeti queue merges the same way — the server's wins
  // when it has one.
  if (srv && Array.isArray(srv.bossQueue2) && srv.bossQueue2.length === 10) {
    merged.bossQueue2 = srv.bossQueue2;
    merged.bossPos2 = Number.isInteger(srv.bossPos2) ? srv.bossPos2 : 0;
    merged.bossBeaten2 = !!srv.bossBeaten2;
  }
  if (!questCompletedList(merged, merged.world || 1).includes(merged.selected) && merged.selected !== questUnlocked(merged)) merged.selected = questUnlocked(merged);
  questWrite(merged);
  return true;
}
// ---------- v325: the forest map ----------
let questPendingHop = null; // {from, to} — set when a level is beaten, consumed on map return
let questHopRunning = false; // v327: hop lock — node taps + Play wait out a hop
let questEndingBigBoss = false; // v328: during the ending's shrink phase the map renders the boss node BIG
let questWorldTravel = false; // v328: a cloud trip is running — node taps + Play + chevrons wait it out
let questFrogTimer = null;
let questFrogPos = { x: 0, y: 0 };
const QUEST_FROG_SPOTS = [[0,0],[-30,-6],[18,4],[-12,10],[28,-4],[-38,2],[8,12]];
// v328 (Jeff, Dec 19, 2026): the Free one-per-day gate. The day
// boundary is 12am EASTERN (easternDateKey) — the Hint day uses
// the same boundary. A Free user who beat a NEW node today may not
// start another NEW node; replaying ANY beaten node is always
// allowed, unlimited (v327 blocked every node but the beaten one).
// Playing without beating consumes nothing. Pro bypasses. The
// beaten node itself may be replayed (same-node Play always starts).
function questGateBlocked() {
  if (me && me.pro) return false;
  const s = questState();
  const today = easternDateKey(new Date());
  if (!s.beatenToday || s.beatenToday.day !== today) return false;
  if (s.beatenToday.nodes.length === 0) return false;
  // v330: the replay check is per-world — a beaten World 2 node
  // replays freely, and a beaten World 1 node does not unblock a
  // new World 2 node (or vice versa).
  if (questCompletedList(s, s.world || 1).includes(s.selected)) return false;
  return true;
}
function questShowLimitBanner() { const o = $('questLimitOverlay'); if (o) o.classList.remove('hidden'); }
function questHideLimitBanner() { const o = $('questLimitOverlay'); if (o) o.classList.add('hidden'); }
function questSelectLabel(n, world) { const w = world || 1; return n === 10 ? 'Level ' + w + ' Boss • ' + questThemeName(w) : 'Level ' + w + '.' + n + ' • ' + questThemeName(w); }
// v327 (Jeff, Dec 19, 2026): the boss node's Play button reads
// "Play Boss" — levels 1-9 keep "Play 1.x". (The map title above
// it reads "Level 1 Boss • Forest" for the boss, per the same
// follow-up.)
function questPlayLabel(n, world) { const w = world || 1; return n === 10 ? 'Play Boss' : 'Play ' + w + '.' + n; }
// v328: a node's map position for the current world — World 2
// mirrors the path (x -> 390 - x), lower right to upper left.
function questNodePos(n) {
  const p = QUEST_NODES[n - 1];
  const world = (questState().world || 1);
  return world === 2 ? [390 - p[0], p[1]] : p;
}
function questPlaceKnightAt(x, y, lift) {
  const km = $('knightMover'); if (!km) return;
  // v332: the knight's ACTUAL drawn position, updated on every place
  // (every hop frame included) — the chevron exit hop starts from
  // here, not from the boss/node-1 assumption.
  questKnightXY = { x, y };
  // The knight <use> sits at node 1 in the SVG; the mover group
  // carries the offset from node 1, like the v3 preview.
  km.setAttribute('transform', 'translate(' + (x - 62) + ',' + (y - 700 - (lift || 0)) + ')');
}
function questPlaceKnight(n, lift) { const p = questNodePos(n); questPlaceKnightAt(p[0], p[1], lift); }
function renderQuestMap(knightAtLevel) {
  const s = questState();
  const world = s.world || 1;
  const sel = knightAtLevel || s.selected;
  const unlocked = questUnlocked(s, world);
  const title = $('questMapTitle'); if (title) title.textContent = questSelectLabel(s.selected, world);
  const play = $('questPlayBtn'); if (play) play.textContent = questPlayLabel(s.selected, world);
  // v331 (Jeff, Dec 19, 2026): the title + Play label follow the
  // SELECTED node (s.selected), not the knight's current node —
  // tapping a node updates them at once, even while the knight is
  // still hopping there. The knight himself still stands on
  // knightAtLevel (sel, below). The only call that passes a
  // knightAtLevel is questRunHop's hop-start render, where
  // s.selected is already the tapped target.
  // v328: World 2 mirrors the path (the static path + pebbles live
  // in #questPathGroup); World 1 unmirrors it.
  const pg = $('questPathGroup'); if (pg) pg.setAttribute('transform', world === 2 ? 'translate(390,0) scale(-1,1)' : '');
  // v330: World 2 is the Mountains map — snow background, winter
  // decor, falling snow, and the path extension into node 1 from
  // the bottom edge. World 1 keeps the forest. The quest-world2
  // class on the screen drives the snow's CSS visibility.
  const ms = $('questMapScreen'); if (ms) ms.classList.toggle('quest-world2', world === 2);
  const bgRect = $('questMapBgRect'); if (bgRect) bgRect.setAttribute('fill', world === 2 ? 'url(#snowGrad)' : 'url(#forestGrad)');
  const fDec = $('questForestDecor'); if (fDec) fDec.style.display = world === 2 ? 'none' : '';
  const wDec = $('questWinterDecor'); if (wDec) wDec.style.display = world === 2 ? '' : 'none';
  const pExt = $('questPathExt'); if (pExt) pExt.style.display = world === 2 ? '' : 'none';
  const g = $('questNodes');
  const NS = 'http://www.w3.org/2000/svg';
  if (g) {
    g.innerHTML = '';
    for (let n = 1; n <= 9; n++) {
      const [x, y] = questNodePos(n);
      // v328: once a node turns blue it NEVER turns black again —
      // the v327 hop-start render hid the departing node's done
      // state (hideCompletedLevel), so it drew near-black mid-hop.
      // The hiding is gone: done is the saved completion, always.
      // (v330: done/locked are per-world — World 2's nodes read
      // completed2, so a fresh world starts all locked but node 1.)
      const done = questCompletedList(s, world).includes(n);
      const isCurrent = n === sel;
      const locked = n > unlocked && !done;
      const circ = document.createElementNS(NS, 'circle');
      circ.setAttribute('cx', x); circ.setAttribute('cy', y); circ.setAttribute('r', 21);
      circ.setAttribute('fill', done ? '#03eaff' : (isCurrent ? '#262a33' : '#2e323c'));
      // v327 (Jeff, Dec 19, 2026): the gold ring marks an UNSOLVED
      // UNLOCKED node — whether the knight stands on it or not.
      // Locked nodes keep the grey ring; solved nodes keep the
      // dark-blue ring. (Before: the ring marked the knight's node.)
      circ.setAttribute('stroke', done ? '#0e7490' : (n <= unlocked ? '#ffd166' : '#6b6f78'));
      circ.setAttribute('stroke-width', (done || n <= unlocked) ? 3 : 2.5);
      g.appendChild(circ);
      // v327 (Jeff, Dec 19, 2026): node 1 shows its number centred
      // like every other node — the knight covers the centre of
      // whichever node he stands on, exactly like nodes 2-9, and the
      // number shows once he moves off. (v3 left it a plain ring and
      // the '1' peeked below his boots as a stray line.)
      {
        const t = document.createElementNS(NS, 'text');
        t.setAttribute('x', x); t.setAttribute('y', y + 6); t.setAttribute('text-anchor', 'middle');
        t.setAttribute('font-size', '16'); t.setAttribute('font-weight', '800');
        t.setAttribute('fill', done ? '#1a1d24' : (locked ? '#b3b2b1' : '#e8ecf1'));
        t.textContent = String(n);
        g.appendChild(t);
      }
      if (locked) {
        const u = document.createElementNS(NS, 'use');
        u.setAttribute('href', '#lock');
        u.setAttribute('transform', 'translate(' + (x + 10) + ',' + (y + 10) + ')');
        g.appendChild(u);
      }
      const hit = document.createElementNS(NS, 'circle');
      hit.setAttribute('cx', x); hit.setAttribute('cy', y); hit.setAttribute('r', 26);
      hit.setAttribute('fill', 'transparent');
      hit.style.cursor = locked ? 'default' : 'pointer';
      hit.addEventListener('click', () => {
        // v327: tapping a node HOPS the knight there (3 hops per
        // node, 1.5s total per move, via questRunHop), never a
        // teleport — and a tap while a hop is running is ignored.
        if (questEndingRunning || questWorldTravel || questHopRunning || locked) return;
        hapticLight();
        const st2 = questState();
        const from = st2.selected;
        st2.selected = n; questWrite(st2);
        if (from === n) { renderQuestMap(); return; }
        questRunHop(from, n);
      });
      g.appendChild(hit);
    }
    // Boss node. World 1: Caesar (the static #questBossGroup).
    // World 2: the Yeti (the static #questYetiGroup — black circle,
    // gold ring, "Yeti" badge). The other world's group stays hidden.
    // A beaten boss shrinks to normal node size (21/36 about the node
    // centre), permanent, still tappable to replay — the same rule
    // both worlds (v330: the Yeti shrinks exactly like Caesar).
    const bossGroup = $('questBossGroup');
    const yetiGroup = $('questYetiGroup');
    if (world === 2) {
      if (bossGroup) bossGroup.style.display = 'none';
      const bossDone2 = s.completed2.includes(10) && !questEndingBigBoss;
      const yc = $('questYetiCircle');
      const ybadge = $('questYetiBadge');
      const yhit = $('questYetiHit');
      const bossLocked2 = unlocked < 10 && !bossDone2;
      const bossTap2 = () => {
        if (questEndingRunning || questWorldTravel || questHopRunning || bossLocked2) return;
        hapticLight();
        const st2 = questState();
        const from = st2.selected;
        st2.selected = 10; questWrite(st2);
        if (from === 10) { renderQuestMap(); return; }
        questRunHop(from, 10);
      };
      if (yetiGroup) {
        yetiGroup.style.display = '';
        if (bossDone2) yetiGroup.setAttribute('transform', 'translate(70,165) scale(' + (21 / 36) + ') translate(-70,-165)');
        else yetiGroup.removeAttribute('transform');
      }
      if (yc) { yc.style.display = ''; yc.onclick = bossTap2; yc.style.cursor = bossLocked2 ? 'default' : 'pointer'; }
      if (ybadge) { ybadge.style.display = ''; ybadge.onclick = bossTap2; ybadge.style.cursor = bossLocked2 ? 'default' : 'pointer'; }
      if (yhit) { yhit.style.display = ''; yhit.onclick = bossTap2; yhit.style.cursor = bossLocked2 ? 'default' : 'pointer'; }
      // v330: the DOWN chevron below World 2 node 1 — tapping it
      // returns to World 1's map (cloud transition, landing on the
      // boss node). Works from anywhere on the map; available once
      // you are in the next world. Redesign (quest-world2-v330.html):
      // path M-17 -14 L0 14 L17 -14, black 14 under gold 9, at
      // translate(332,764), hit r=34 — on the path extension below
      // node 1, like the up chevron sits on the path past Caesar.
      const dg = document.createElementNS(NS, 'g');
      dg.setAttribute('class', 'q-next-chev');
      const dp = document.createElementNS(NS, 'path');
      dp.setAttribute('d', 'M-17 -14 L0 14 L17 -14');
      dp.setAttribute('transform', 'translate(332,764)');
      dp.setAttribute('fill', 'none'); dp.setAttribute('stroke', '#000000');
      dp.setAttribute('stroke-width', '14'); dp.setAttribute('stroke-linejoin', 'round');
      dp.setAttribute('stroke-linecap', 'round');
      dg.appendChild(dp);
      const dp2 = document.createElementNS(NS, 'path');
      dp2.setAttribute('d', 'M-17 -14 L0 14 L17 -14');
      dp2.setAttribute('transform', 'translate(332,764)');
      dp2.setAttribute('fill', 'none'); dp2.setAttribute('stroke', '#ffd166');
      dp2.setAttribute('stroke-width', '9'); dp2.setAttribute('stroke-linejoin', 'round');
      dp2.setAttribute('stroke-linecap', 'round');
      dg.appendChild(dp2);
      const dh = document.createElementNS(NS, 'circle');
      dh.setAttribute('cx', 332); dh.setAttribute('cy', 764); dh.setAttribute('r', 34);
      dh.setAttribute('fill', 'transparent'); dh.style.cursor = 'pointer';
      dh.addEventListener('click', () => {
        if (questEndingRunning || questWorldTravel || questHopRunning) return;
        hapticLight();
        // v330: the knight hops down the extension off the bottom
        // edge AS the clouds come in.
        questCloudToWorld(1, 10, null, { exitHop: 'down' });
      });
      dg.appendChild(dh);
      g.appendChild(dg);
    } else {
      if (yetiGroup) yetiGroup.style.display = 'none';
      // Boss node: the gorilla circle itself is static SVG (light
      // grey fill, v325 — so the black gorilla stands out). The tap
      // target is the #questBossHit circle in the static markup —
      // a hit circle in #questNodes would sit UNDER the gorilla in
      // paint order and never receive the tap, and the circle +
      // badge onclicks alone never saw taps on the gorilla face
      // itself (v327 bug: the face <use> and the ring circle paint
      // OVER #questBossCircle and swallow the tap — the circle has
      // no children, so nothing bubbled to its onclick).
      // v326: a BEATEN boss is no longer the big circle at all — his
      // node shrinks to normal node size: the same gorilla face in an
      // r=21 circle with a GOLD ring, the "Caesar" badge below it
      // shrunk proportionally (37x13, ~8px font — 21/36 of the 64x22
      // badge). Permanent forever, still tappable to replay the boss.
      // v329 (Jeff, Dec 19, 2026): the scale — NOT a hide, and NEVER
      // a pfp. v328 hid the WHOLE static boss group when beaten and
      // drew a dynamic pfp group instead; its gorilla <use> carried
      // clip-path on itself, which never paints, so the node came up
      // a blank grey disc on Jeff's phone. The static group scales
      // to 21/36 about the node centre instead (see the bossDone
      // branch below). questEndingBigBoss forces the big node during
      // the ending's shrink phase (the node starts big, then scales
      // down).
      const bossDone = s.completed.includes(10) && !questEndingBigBoss;
      const bc = $('questBossCircle');
      const badge = $('questBossBadge');
      const bossHit = $('questBossHit');
      const bossLocked = unlocked < 10 && !bossDone;
      const bossTap = () => {
        if (questEndingRunning || questWorldTravel || questHopRunning || bossLocked) return;
        hapticLight();
        const st2 = questState();
        const from = st2.selected;
        st2.selected = 10; questWrite(st2);
        if (from === 10) { renderQuestMap(); return; }
        questRunHop(from, 10);
      };
      if (bossDone) {
        // v329 (Jeff, Dec 19, 2026 — CORRECTS the v326/v328 pfp
        // reading): the boss node is NEVER the player's pfp. Beaten,
        // it is the SAME gorilla, shrunk to normal node size. The
        // static #questBossGroup scales down to 21/36 about the node
        // centre — the circle becomes r=21, the gorilla use 0.72 ->
        // 0.42, the ring r=21, and the badge lands at 37x13 with a
        // ~8px label, the v328 shrunk-badge geometry. Nothing hides:
        // hiding the group is what blanked the node in v328 (the
        // dynamic pfp group's gorilla <use> carried clip-path on
        // itself, which never paints). The ending's shrink phase
        // animates this same transform 1 -> 21/36, so the map's
        // beaten state IS the animation's end state — no swap, no
        // dynamic pfp group at all. Still tappable to replay the
        // boss (the static hit circle scales to r~23).
        if (bossGroup) {
          bossGroup.style.display = '';
          bossGroup.setAttribute('transform', 'translate(320,165) scale(' + (21 / 36) + ') translate(-320,-165)');
        }
        if (bc) { bc.style.display = ''; bc.onclick = bossTap; bc.style.cursor = 'pointer'; }
        if (badge) { badge.style.display = ''; badge.onclick = bossTap; badge.style.cursor = 'pointer'; }
        if (bossHit) { bossHit.style.display = ''; bossHit.onclick = bossTap; bossHit.style.cursor = 'pointer'; }
      } else {
        if (bossGroup) { bossGroup.style.display = ''; bossGroup.removeAttribute('transform'); }
        if (bc) { bc.style.display = ''; bc.setAttribute('fill', '#d3d6da'); bc.setAttribute('stroke', '#ffd166'); bc.onclick = bossTap; bc.style.cursor = bossLocked ? 'default' : 'pointer'; }
        if (badge) { badge.style.display = ''; badge.onclick = bossTap; badge.style.cursor = bossLocked ? 'default' : 'pointer'; }
        // v327 (Jeff, Dec 19, 2026): the boss tap fix — #questBossHit
        // is a transparent r=40 circle in the static SVG, painted
        // ABOVE the gorilla face and the ring, so the whole boss node
        // is tappable (the old circle + badge onclicks only fired on
        // the badge and on transparent gaps in the gorilla). Locked
        // stays unresponsive: bossTap itself returns early when
        // bossLocked, and the cursor stays default.
        if (bossHit) { bossHit.style.display = ''; bossHit.onclick = bossTap; bossHit.style.cursor = bossLocked ? 'default' : 'pointer'; }
      }
      // v328: the post-boss UP chevron — a slow-flashing chevron on
      // the path beyond the boss node, up toward the top edge, forever
      // once the boss is beaten. Tapping it travels to World 2 (cloud
      // transition, landing on World 2 node 1) — works from anywhere
      // on the map, no need to walk the knight to the boss first.
      // v330 redesign (quest-chevron-v330.html): bigger (~1.5x),
      // thicker, black border under gold — path M-17 14 L0 -14 L17 14,
      // black 14 under gold 9, at translate(359,58), hit r=34, higher
      // up the path than v329's (352,85).
      // v329: gated on completed.includes(10), NOT on
      // bossBeaten && bossEndingSeen. The v328 gate never fired on
      // Jeff's phone: the beaten node rendered (so completed has 10)
      // but no chevron and no sword ever appeared, so the ending
      // latch (bossEndingSeen, set only when the ending sequence
      // runs) had never completed there — a boss beaten before
      // v328, or a server sync that overwrote bossBeaten, leaves
      // the latch false forever. completed is the union-merged
      // source of truth and never regresses, so it is the gate.
      if (s.completed.includes(10)) {
        const cg = document.createElementNS(NS, 'g');
        cg.setAttribute('class', 'q-next-chev');
        const cp = document.createElementNS(NS, 'path');
        cp.setAttribute('d', 'M-17 14 L0 -14 L17 14');
        cp.setAttribute('transform', 'translate(359,58)');
        cp.setAttribute('fill', 'none'); cp.setAttribute('stroke', '#000000');
        cp.setAttribute('stroke-width', '14'); cp.setAttribute('stroke-linejoin', 'round');
        cp.setAttribute('stroke-linecap', 'round');
        cg.appendChild(cp);
        const cp2 = document.createElementNS(NS, 'path');
        cp2.setAttribute('d', 'M-17 14 L0 -14 L17 14');
        cp2.setAttribute('transform', 'translate(359,58)');
        cp2.setAttribute('fill', 'none'); cp2.setAttribute('stroke', '#ffd166');
        cp2.setAttribute('stroke-width', '9'); cp2.setAttribute('stroke-linejoin', 'round');
        cp2.setAttribute('stroke-linecap', 'round');
        cg.appendChild(cp2);
        const ch = document.createElementNS(NS, 'circle');
        ch.setAttribute('cx', 359); ch.setAttribute('cy', 58); ch.setAttribute('r', 34);
        ch.setAttribute('fill', 'transparent'); ch.style.cursor = 'pointer';
        ch.addEventListener('click', () => {
          if (questEndingRunning || questWorldTravel || questHopRunning) return;
          hapticLight();
          // v330: the knight hops up the path off the top edge AS
          // the clouds come in.
          questCloudToWorld(2, 1, null, { exitHop: 'up' });
        });
        cg.appendChild(ch);
        g.appendChild(cg);
      }
    }
  }
  questPlaceKnight(sel);
  // v330: the planted sword is GONE (Jeff, Dec 19, 2026) — no
  // sword-plant element, no sword-plant animation, no sword in the
  // beaten node. The knight keeps his sword in hand (the #knight
  // def). The chevron above is the only post-boss marker now.
}
// v329 (Jeff, Dec 19, 2026 — correcting the v328 misread): the
// knight takes 1.5s TOTAL per move to get anywhere, in either
// direction, but with 3 hops per node traversed. So the hop COUNT
// is 3 per node and the hop DURATION is 1500 / (3 * nodes) ms:
// 1 node = 3 hops x 500ms; 2 nodes = 6 hops x 250ms; 5 nodes =
// 15 hops x 100ms. v328 wrongly made it 1.5s PER node (a 2-node
// jump took ~3.2s). The resampling below is unchanged: each
// node-to-node segment polyline is resampled to 4 points (start +
// 1/3 + 2/3 + end), so the knight takes exactly 3 arcs per node
// along the same curved path. This restores v327's "always 1.5s
// total" rule, with the v328 hop count.
// Sample a hop polyline at 1/3 and 2/3 of its length -> 4 points,
// 3 hops. Walks the polyline by arc length.
function questResample3(seg) {
  if (!seg || seg.length < 2) return seg ? seg.slice() : [];
  let total = 0; const lens = [];
  for (let i = 1; i < seg.length; i++) { const l = Math.hypot(seg[i][0] - seg[i - 1][0], seg[i][1] - seg[i - 1][1]); lens.push(l); total += l; }
  const at = (f) => {
    let target = total * f, acc = 0;
    for (let i = 1; i < seg.length; i++) {
      if (acc + lens[i - 1] >= target) {
        const t = lens[i - 1] === 0 ? 0 : (target - acc) / lens[i - 1];
        return [seg[i - 1][0] + (seg[i][0] - seg[i - 1][0]) * t, seg[i - 1][1] + (seg[i][1] - seg[i - 1][1]) * t];
      }
      acc += lens[i - 1];
    }
    return seg[seg.length - 1].slice();
  };
  return [seg[0].slice(), at(1 / 3), at(2 / 3), seg[seg.length - 1].slice()];
}
// The shared hop stepper: walk a waypoint list, one arc per
// interval, sin lift 16px. hopMs is per interval (500ms for a
// node hop, 300ms for the post-boss hop up). Sets the hop lock
// while running; calls done() at the end.
// v331: hop generation — every run takes the next sequence number;
// questHopCancel bumps it (Play tapped mid-hop), so a superseded
// hop's frames bail instead of dragging the knight after the
// puzzle opens. A cancelled hop never calls done().
let questHopSeq = 0;
function questHopCancel() { questHopSeq++; questHopRunning = false; }
function questHopWaypoints(wps, hopMs, done) {
  questHopRunning = true;
  const seq = ++questHopSeq;
  let i = 0;
  const step = () => {
    if (seq !== questHopSeq) return; // superseded by a newer hop or a cancel
    if (i >= wps.length - 1) { questHopRunning = false; if (done) done(); return; }
    const a = wps[i], b = wps[i + 1];
    const t0 = performance.now();
    const frame = (now) => {
      if (seq !== questHopSeq) return; // superseded mid-arc
      const p = Math.min(1, (now - t0) / hopMs);
      const x = a[0] + (b[0] - a[0]) * p, y = a[1] + (b[1] - a[1]) * p;
      questPlaceKnightAt(x, y, Math.sin(Math.PI * p) * 16);
      if (p < 1) requestAnimationFrame(frame);
      else { i++; step(); }
    };
    requestAnimationFrame(frame);
  };
  step();
}
// v332: the knight's actual drawn position (questPlaceKnightAt keeps
// it current on every frame). renderQuestMap places him on the
// selected node, hops move him along the path — either way this is
// where he stands when a chevron is tapped.
let questKnightXY = { x: 62, y: 700 };
function questRunHop(from, to) {
  if (from === to) { renderQuestMap(); return; }
  const wpsW = questHopPathWaypoints(from, to);
  if (!wpsW.length) { renderQuestMap(); return; }
  // The hop starts from the pre-move picture: the knight stands on
  // the node being left. (v328: the node stays BLUE throughout —
  // a beaten node never turns black again, not even mid-hop.)
  // v329: total move time is always 1.5s — the per-hop duration is
  // 1500 / total hops, where total hops = wpsW.length - 1 = 3 per
  // node traversed.
  renderQuestMap(from);
  const totalHops = Math.max(1, wpsW.length - 1);
  questHopWaypoints(wpsW, 1500 / totalHops, () => { renderQuestMap(); });
}
// v332: the node-to-node waypoints for a hop, extracted from
// questRunHop so the chevron exits reuse the same path math.
// Returns the resampled waypoint list in screen coords for the
// current world (mirrored on World 2), 3 hops per node traversed.
function questHopPathWaypoints(from, to) {
  // Build the node-to-node segments. Forward: QUEST_HOP_WP[n-1] is
  // the waypoints from node n to n+1. Backward takes the SAME
  // segments reversed — v327 indexed [n] here, one segment too far,
  // so a backward hop started on the NEXT node's segment (the knight
  // jumped ahead of the node he stood on) and never landed on the
  // target (Jeff, Dec 19, 2026).
  const segs = [];
  if (to > from) {
    for (let n = from; n < to; n++) { const seg = QUEST_HOP_WP[n - 1]; if (seg) segs.push(seg); }
  } else {
    for (let n = from - 1; n >= to; n--) { const seg = QUEST_HOP_WP[n - 1]; if (seg) segs.push(seg.slice().reverse()); }
  }
  if (!segs.length) return [];
  const wps = [];
  for (const seg of segs) {
    for (const p of questResample3(seg)) {
      if (!wps.length || wps[wps.length - 1][0] !== p[0] || wps[wps.length - 1][1] !== p[1]) wps.push(p);
    }
  }
  // World 2 mirrors the path (x -> 390 - x); hop the mirrored
  // waypoints there.
  const world = (questState().world || 1);
  return world === 2 ? wps.map(([x, y]) => [390 - x, y]) : wps;
}
// v332: the node the knight actually stands on — the nearest node to
// his drawn position (questKnightXY). Chevron taps are blocked
// mid-hop, so he is on a node; the nearest-node read is the robust
// form (a mid-path park can never be far from one).
function questKnightNode() {
  let best = questState().selected || 1, bestD = Infinity;
  for (let n = 1; n <= 10; n++) {
    const p = questNodePos(n);
    const d = Math.hypot(questKnightXY.x - p[0], questKnightXY.y - p[1]);
    if (d < bestD) { bestD = d; best = n; }
  }
  return best;
}
// v330 (Jeff, Dec 19, 2026): the world-travel entrances and exits —
// the knight walks in ON the path, 3 hops, 1.5s total, from the
// screen edge onto the landing node. Waypoints are the approved
// transition rendering's keyframes (quest-transition-v330.html), as
// absolute map coords (the rendering's CSS translates are relative
// to the knight's rest position, converted here).
// Up entrance (onto World 2 node 1 from below): vertical, up the
// path extension from (328,960) — 260px below the node, fully
// off-screen — to (328,700).
// Down entrance (onto the World 1 boss from above): down the forest
// path curve past Caesar, which curves up-right to the top edge —
// NOT a straight vertical drop.
function questHopEnterUp(done) {
  questHopWaypoints([[328,960],[328,865],[328,800],[328,700]], 500, () => { renderQuestMap(); if (done) done(); });
}
function questHopEnterDown(done) {
  questHopWaypoints([[372,-165],[369,-50],[361,50],[320,165]], 500, () => { renderQuestMap(); if (done) done(); });
}
// v332 (Jeff, Dec 20, 2026): exits run AS the clouds come in
// (chevron taps) FROM WHERE THE KNIGHT STANDS — v330 teleported him
// to the boss (up) / node 1 (down) first, so a tap from node 4 jumped
// him across the map before he started hopping. Now the hop starts
// on his actual node (questKnightNode) and walks the path in the
// chevron's direction — 3 hops per node, 1.5s total, the questRunHop
// rule — then the same 3-hop off-screen tail as before (resampled
// from the boss / node 1). From the boss / node 1 the list is just
// the tail, exactly as v330.
function questHopExitUp(done) {
  const from = questKnightNode();
  const wps = questHopPathWaypoints(from, 10);
  const tail = questResample3([[320,165],[355,77],[366,-2],[372,-165]]);
  const world = (questState().world || 1);
  const tailW = world === 2 ? tail.map(([x, y]) => [390 - x, y]) : tail;
  for (const p of tailW) { if (!wps.length || wps[wps.length - 1][0] !== p[0] || wps[wps.length - 1][1] !== p[1]) wps.push(p); }
  if (!wps.length) { if (done) done(); return; }
  questHopWaypoints(wps, 1500 / Math.max(1, wps.length - 1), done);
}
function questHopExitDown(done) {
  const from = questKnightNode();
  const wps = questHopPathWaypoints(from, 1);
  // Path-frame tail (node 1 straight down the extension, off the
  // bottom edge), mirrored like the path waypoints above — on
  // World 2 this is the v330 [[328,700],[328,795],[328,865],[328,960]].
  const tail = [[62,700],[62,795],[62,865],[62,960]];
  const world = (questState().world || 1);
  const tailW = world === 2 ? tail.map(([x, y]) => [390 - x, y]) : tail;
  for (const p of tailW) { if (!wps.length || wps[wps.length - 1][0] !== p[0] || wps[wps.length - 1][1] !== p[1]) wps.push(p); }
  if (!wps.length) { if (done) done(); return; }
  questHopWaypoints(wps, 1500 / Math.max(1, wps.length - 1), done);
}
// v330: the world-travel cloud transition, rebuilt from the approved
// rendering (quest-transition-v330.html, 2.0s cloud pass). Clouds
// sweep in (0.45s + stagger, all in by ~0.63s) AND the knight hops
// toward the edge as they come in; the world swaps behind full cover
// (+750ms); clouds retreat (+1350ms); the knight hops in from the
// edge so his first pixel shows the moment the clouds are fully out
// (v332: up +1850ms, down +1150ms — the two legs show him at
// different times into the hop, so the starts differ).
// v332 (Jeff, Dec 20, 2026): the entrance starts EARLIER, timed so the
// knight's first visible pixel lands the moment the world is revealed
// (~2000ms: retreat +1350ms + 0.45s sweep + 0.18s stagger, overlay
// hides) — v331's +2000ms start left the world empty for 132ms going
// up and 849ms going down (measured in the v332 baseline probe). The
// two directions differ because the first leg is off-screen travel of
// different lengths: going UP the plume crosses the bottom edge ~150ms
// into leg 1 (feet 960 -> 865, plume 76px above the feet), so the hop
// starts at +1850ms; going DOWN the whole first leg is off-screen
// (feet -165 -> -50) and the feet cross the top edge halfway through
// leg 2 (~870ms in, measured), so the hop starts at +1150ms. Both
// starts are after the +750ms swap (the knight is parked off-screen
// in the new world by then) and after the clouds cover (~630ms), and
// the knight is still never visible before the reveal — the first
// visible pixel lands at ~2000ms in both directions. Total travel is
// shorter now (up ends +3350ms, down +2650ms); the lock still lifts
// only when the entrance hop finishes.
// He is never visible in the frame when the new world appears —
// parked off-screen until the entrance hop. The travel lock blocks
// input until the entrance hop finishes. opts.exitHop: 'up' | 'down'
// | null — null when the knight already hopped off (post-boss ending).
function questCloudToWorld(world, landingNode, done, opts) {
  if (questWorldTravel) return;
  questWorldTravel = true;
  const ov = $('questCloudOverlay');
  const exitHop = opts && opts.exitHop;
  const parkOffscreen = () => { if (world === 2) questPlaceKnightAt(328, 960, 0); else questPlaceKnightAt(372, -165, 0); };
  if (exitHop === 'up') questHopExitUp(parkOffscreen);
  else if (exitHop === 'down') questHopExitDown(parkOffscreen);
  if (ov) {
    ov.classList.remove('hidden');
    // Force the cloud sweep from parked (the element was display:none).
    void ov.offsetWidth;
    ov.classList.add('clouds-in');
  }
  // Swap the world once the clouds have covered the screen (+750ms).
  setTimeout(() => {
    const s = questState();
    s.world = world;
    s.selected = landingNode;
    questWrite(s);
    renderQuestMap();
    // Park the knight off-screen in the new world BEFORE the clouds
    // retreat, so he is never visible on the reveal.
    parkOffscreen();
  }, 750);
  // Clouds retreat (+1350ms); fully out by ~2.0s.
  setTimeout(() => { if (ov) ov.classList.remove('clouds-in'); }, 1350);
  setTimeout(() => { if (ov) ov.classList.add('hidden'); }, 2000);
  // The knight walks in on the path — up at +1850ms, down at +1150ms
  // (v332: timed so his first visible pixel lands at ~2000ms, the
  // moment the clouds are fully out and the overlay hides; see the
  // header comment). The per-direction start is what makes the two
  // entrances land together: the up leg shows him ~150ms in, the
  // down leg ~870ms in.
  const enterAt = world === 2 ? 1850 : 1150;
  setTimeout(() => {
    if (world === 2) questHopEnterUp(() => { questWorldTravel = false; if (done) done(); });
    else questHopEnterDown(() => { questWorldTravel = false; if (done) done(); });
  }, enterAt);
}
function openQuestMap() {
  questClearFrogTimer();
  show('questMapScreen');
  renderQuestMap();
  // v330: the frog lives in the forest only — no frog timer on the
  // Mountains map (his decor group is hidden there anyway).
  if ((questState().world || 1) === 1) questStartFrogTimer();
  // Hop ONLY after beating a level (v325 correction — the v3
  // preview's tap-Play-to-hop demo is NOT the app behaviour:
  // tapping Play just opens the puzzle).
  let hopped = false;
  if (questPendingHop) { const hop = questPendingHop; questPendingHop = null; hopped = true; questRunHop(hop.from, hop.to); }
  // v328: the post-boss ending plays on EVERY boss win — the flag
  // is set by questRecordPlay on each win (first or replay) and
  // consumed here at sequence start (so a mid-sequence exit never
  // replays it). The v326 latch (bossBeaten && !bossEndingSeen) is
  // gone: it played once, ever.
  if (!hopped) {
    const es = questState();
    if (es.endingPending) {
      es.endingPending = false;
      es.bossEndingSeen = true;
      es.selected = 10;
      // v330: the ending plays in the world whose boss was beaten —
      // World 1 travels to World 2, World 2 ends on the overlay.
      es.world = es.endingWorld || 1;
      questWrite(es);
      // The shrink starts from the BIG node — force it for this
      // render, before the sequence runs (same synchronous block,
      // so no paint of the small node happens first).
      questEndingBigBoss = true;
      renderQuestMap();
      questRunEnding();
    }
  }
}
// v330: the post-boss ending, rebuilt — NO sword any more (Jeff,
// Dec 19, 2026). It plays on EVERY boss win: (1) the boss node
// SHRINKS from the big circle to normal node size — the v326 build
// opened the map with the node already small, so Jeff never saw the
// reduction; then, World 1: (2) the knight hops up the path off the
// top edge; (3) clouds cover the screen and World 2 appears;
// (4) the knight hops onto World 2 node 1, on the path. World 2:
// after the shrink the knight stays put and "More quests coming
// soon!" shows — there is no World 3 to travel to yet.
function questRunEnding() {
  questEndingRunning = true;
  // Phase 1: shrink. The map already shows the boss node BIG
  // (questEndingBigBoss, set by openQuestMap) with the knight on
  // it. The whole boss group scales down to node size (21/36)
  // around the node centre. At the end the map re-renders normally
  // — the beaten render IS the scaled-down group (same transform),
  // so there is no swap at all: the animation ends exactly where
  // the map's beaten state sits.
  const world = (questState().endingWorld || 1);
  const cx = world === 2 ? 70 : 320;
  const bg = world === 2 ? $('questYetiGroup') : $('questBossGroup');
  const t0 = performance.now(), DUR = 650;
  const frame = (now) => {
    const p = Math.min(1, (now - t0) / DUR);
    const e = 1 - Math.pow(1 - p, 2); // ease-out
    const sc = 1 - (1 - 21 / 36) * e;
    if (bg) bg.setAttribute('transform', 'translate(' + cx + ',165) scale(' + sc + ') translate(-' + cx + ',-165)');
    if (p < 1) requestAnimationFrame(frame);
    else {
      if (bg) bg.removeAttribute('transform');
      questEndingBigBoss = false;
      renderQuestMap();
      if (world === 2) {
        questEndingRunning = false;
        questShowEndingOverlay();
      } else {
        questEndingHop();
      }
    }
  };
  requestAnimationFrame(frame);
}
// v330: the post-boss hop up — the knight hops up the path off the
// top edge (3 hops, 1.5s total, the rendering's exit waypoints),
// then clouds take him to World 2, landing on World 2 node 1.
// (The sword plunge phase is gone — v330.)
function questEndingHop() {
  questHopExitUp(() => {
    questEndingRunning = false;
    questCloudToWorld(2, 1);
  });
}
function questShowEndingOverlay() { const o = $('questEndingOverlay'); if (o) o.classList.remove('hidden'); }
// The frog hops around the pond every now and then — a random
// spot every 6-14s, a small arc, never constant.
function questStartFrogTimer() {
  questClearFrogTimer();
  const tick = () => {
    questFrogHop();
    questFrogTimer = setTimeout(tick, 6000 + Math.random() * 8000);
  };
  questFrogTimer = setTimeout(tick, 6000 + Math.random() * 8000);
}
function questClearFrogTimer() { if (questFrogTimer) { clearTimeout(questFrogTimer); questFrogTimer = null; } }
function questFrogHop() {
  const f = $('questFrog'); if (!f) return;
  const spot = QUEST_FROG_SPOTS[Math.floor(Math.random() * QUEST_FROG_SPOTS.length)];
  const from = { x: questFrogPos.x, y: questFrogPos.y };
  const t0 = performance.now();
  const frame = (now) => {
    const p = Math.min(1, (now - t0) / 350);
    const x = from.x + (spot[0] - from.x) * p, y = from.y + (spot[1] - from.y) * p;
    f.setAttribute('transform', 'translate(' + x + ',' + (y - Math.sin(Math.PI * p) * 10) + ')');
    if (p < 1) requestAnimationFrame(frame);
    else questFrogPos = { x: spot[0], y: spot[1] };
  };
  requestAnimationFrame(frame);
}
// ---------- v325: quest play (reuses the Daily Puzzle screen) ----------
async function openQuestPuzzle() {
  if (questEndingRunning || questWorldTravel) return; // v326: no puzzle opens mid-ending; v328: none mid-cloud-trip either
  // v330: World 2 has real puzzles now (9 levels + the Yeti boss
  // cycle) — the v328 "More quests coming soon!" gate is gone.
  // v327: the Free one-per-day gate — Play on any node other than
  // one beaten today shows the limit banner instead of starting.
  // (Same-node replays are allowed: questGateBlocked returns false
  // when the selected node is in today's beaten list.)
  if (questGateBlocked()) { questShowLimitBanner(); return; }
  // v331 (Jeff, Dec 19, 2026): Play works mid-hop — tapping Play
  // right after selecting a level opens that level's puzzle at
  // once, even before the knight lands. The in-flight hop is
  // cancelled (questHopCancel) so its animation frames can't drag
  // the knight back along the path after the puzzle closes; on
  // return the knight stands on the selected node (openQuestMap
  // renders him there). The ending and cloud-trip locks above
  // still apply, and the Free gate above still shows its banner.
  if (questHopRunning) questHopCancel();
  questClearFrogTimer();
  puzzleClearEntryCountdown(); // v326: a stale daily countdown (board hidden, rack blank) must never leak onto a quest board
  const s = questState();
  const level = s.selected;
  const isBoss = level === 10;
  const world = s.world || 1;
  // v330: quest keys are world-qualified — World 2 levels
  // 'w2-level-N', Yeti boss queue 'w2-boss-N'.
  const key = isBoss ? questBossQueueOf(s, world)[questBossPosOf(s, world)] : questLevelKey(level, world);
  const attemptKey = isBoss ? ('boss:' + key + ':' + s.bossPos) : null;
  show('puzzleBoardScreen');
  // v326: quest screen mode — forest background + scrim (quest-mode),
  // pill slot + advance hint (quest-level), boss row (quest-boss).
  // v330: quest-world2 swaps the forest background for the winter
  // one and the Caesar foe for the Yeti foe.
  // Daily opens clear all three (openDailyPuzzle).
  const scr = $('puzzleBoardScreen');
  if (scr) {
    scr.classList.add('quest-mode');
    scr.classList.toggle('quest-level', !isBoss);
    scr.classList.toggle('quest-boss', isBoss);
    scr.classList.toggle('quest-world2', world === 2);
  }
  const status = $('puzzleBoardStatus');
  if (status) { status.textContent = 'Find the best move.'; status.className = 'status puzzle-status'; }
  const [all, words] = await Promise.all([loadQuestPuzzles(), ensureLocalWords()]);
  const entry = (all && all[key]) ? { questKey: key, puzzle: all[key] } : null;
  if (!entry || !words || !localEngine) {
    puzzleBoardState = null;
    if (status) { status.textContent = !entry ? 'No quest puzzle loaded yet — check your connection and try again.' : 'Words still loading — check your connection and try again.'; status.className = 'status puzzle-status'; }
    return;
  }
  const title = document.querySelector('#puzzleBoardScreen .puzzle-board-title');
  if (title) title.textContent = 'Puzzle Quest';
  const dateEl = $('puzzleBoardDate');
  if (dateEl) dateEl.textContent = isBoss ? questBossName(world) : 'Level ' + world + '.' + level;
  const st2 = questState();
  // v327 (Jeff, Dec 19, 2026) REVERSES the v326 replay re-deal:
  // the deck must be THE SAME when you re-access a completed
  // puzzle, and the same for all users all the time on that puzzle.
  // A replay of a beaten level 1-9 now loads the FIXED board +
  // FIXED rack from quest-puzzles.json, exactly as on first play —
  // never a random rack. (The v326 drawRack/findMoves re-deal block
  // is gone.) The boss's shuffled no-repeat queue is untouched.
  const isReplay = !isBoss && questCompletedList(st2, world).includes(level) && st2.best[key] != null;
  const sessionPuzzle = entry.puzzle, sessionRack = entry.puzzle.rack;
  // v332 (Jeff, Dec 20, 2026): EVERY quest level entry opens with an
  // empty board and a full rack — the v331 level restore (re-opening
  // with the best move on the board) is gone. The stored best/moves
  // stay in questState (records only); they just never restore onto
  // the board. Bosses already started fresh (v331); now levels do
  // too. Daily resume behaviour is untouched (openDailyPuzzle).
  const played = false;
  puzzleBoardState = {
    entry, dateKey: key, questKey: key, quest: true, questLevel: level, isBoss, bossAttemptKey: attemptKey,
    puzzle: sessionPuzzle, board: puzzleBoardBase(entry),
    rack: sessionRack.map(ch => ({ ch, used: false })),
    placed: [], selected: null, played, msg: '',
    lastPct: null, lastScore: null, bubble: null,
    bestScore: played ? st2.best[key] : null, isToday: false, timerDone: !isBoss, lockedPct: null,
    hintStage: null, hintCells: null, optimalMove: null, bossLost: false, bossExpired: false,
    replay: isReplay,
    // v329: attempt-scoped solved flag — the Exit/Advance label
    // follows THIS attempt only. A restored best (played) still
    // sets lastPct = 100 at open, but that must NOT leak "Advance"
    // into a fresh attempt; the flag only turns true when a live
    // placement in this attempt reaches the optimal score.
    solvedThisAttempt: false,
  };
  // v332 (Jeff, Dec 20, 2026): a Hint used today on THIS node stays
  // revealed on every re-entry that day, until the 100% move is
  // found — the same gold space (questState.hintNode/hintCell,
  // written by questHintConfirm). A node whose best already reached
  // the optimal never restores (the 100% move was found); any other
  // node never restores (the day's Hint belongs to its node). The
  // once-a-day limit itself is unchanged (hintDay, Eastern-midnight).
  if (!isBoss && questHintUsedToday() && st2.hintNode === key && st2.hintCell && /^\d+,\d+$/.test(st2.hintCell)) {
    const solvedBest = st2.best[key];
    if (solvedBest == null || solvedBest < entry.puzzle.optimalScore) {
      puzzleBoardState.questHint = true;
      puzzleBoardState.hintCells = new Set([st2.hintCell]);
    }
  }
  // v326: a fresh boss attempt starts stern and silent — both foes
  // reset (only the current world's is visible, but a stale scared
  // face on the hidden one would leak on the next world swap).
  const foe = world === 2 ? $('questYetiFoe') : $('questBossFoe'); if (foe) foe.classList.remove('scared');
  const foeOther = world === 2 ? $('questBossFoe') : $('questYetiFoe'); if (foeOther) foeOther.classList.remove('scared');
  const taunt = $('questBossTaunt'); if (taunt) { taunt.classList.add('hidden'); taunt.textContent = ''; }
  // v328: EVERY boss entry counts down first — the board, rack and
  // strength stay blank until the 5s countdown ends, then the
  // attempt state reveals and the 2:00 resumes/starts
  // (endPuzzleEntryCountdown). Fresh attempt: no start recorded
  // yet, so the 2:00 starts after the countdown. Mid-attempt: the
  // wall clock keeps its remaining time. Expired window: the
  // countdown runs, then the loss state shows at its end
  // (bossExpired — applied in endPuzzleEntryCountdown, not here,
  // so the status doesn't spoil during the countdown).
  // Levels 1-9 are unaffected (no countdown there).
  let bossCountdown = false;
  if (isBoss) {
    bossCountdown = true;
    puzzleCounting = true; $('puzzleBoardScreen').classList.add('counting');
    if (questTimerRemainingMs(attemptKey) <= 0 && !st2.completed.includes(10)) puzzleBoardState.bossExpired = true;
  }
  let bestCells = null;
  if (played) {
    puzzleBoardState.lastScore = puzzleBoardState.bestScore;
    puzzleBoardState.lastPct = Math.min(100, Math.round(puzzleBoardState.bestScore / entry.puzzle.optimalScore * 100));
    bestCells = puzzleRestoreBestMove(puzzleBoardState, st2.moves);
  }
  renderPuzzleBoard();
  if (bestCells) puzzleShowBubble(puzzleBoardState.bestScore, bestCells);
  // v327: a fresh boss fight counts down first — the 2:00 interval
  // starts at the countdown's end (endPuzzleEntryCountdown), not
  // here, so the pill still reads 2:00 when the board appears.
  // v328: ALL boss entries count down first; an expired window's
  // loss lands at the countdown's end (endPuzzleEntryCountdown),
  // not on entry.
  if (bossCountdown) startPuzzleEntryCountdown();
  else if (isBoss && !puzzleBoardState.timerDone) puzzleStartTimerInterval();
  else puzzleClearTimerInterval();
}
function closeQuestPuzzle() {
  // v329: exiting a boss attempt ABANDONS it — the clock resets to
  // 2:00 and the next puzzle of his 10 loads on the next Play
  // Boss. Clear this attempt's timer start and advance the queue
  // past the exited puzzle. A finished attempt never reaches here
  // as an abandon: wins and losses set timerDone, so they skip
  // the advance (wins already advanced in questRecordPlay; losses
  // advance on Play Again, and a loss-exit retries the same
  // puzzle fresh). Exiting during the entry countdown abandons
  // the same way — the attempt never really started.
  const st = puzzleBoardState;
  if (st && st.quest && st.isBoss && !st.timerDone) {
    if (st.bossAttemptKey) questTimerClear(st.bossAttemptKey);
    questAdvanceBossQueue();
  }
  puzzleClearTimerInterval();
  puzzleClearEntryCountdown();
  questClearFrogTimer();
  openQuestMap();
}
// v327 (Jeff, Dec 19, 2026): the boss loss is INLINE on the puzzle
// screen now — the "Caesar wins!" overlay is gone. The shared
// presentation for the live expiry and the expired-window open:
// the taunt bubble stays up reading the 0:00 loss line ("Caesar
// reigns!" / Yeti "Take a cocoa break." — the taunt's last line),
// the foe stays stern (the scared win face is never applied here),
// and the pill hides. The status ("Caesar wins." / "Yeti wins."),
// the blank board + rack, and the reduced dock (Exit + blue Play
// Again) are rendered by renderPuzzleBoard from st.bossLost.
function questBossLossView() {
  const taunt = $('questBossTaunt');
  if (taunt) { taunt.textContent = (questState().world || 1) === 2 ? 'Take a cocoa break.' : 'Caesar reigns!'; taunt.classList.remove('hidden'); }
  const pill = $('puzzleTimerPill'); if (pill) pill.classList.add('hidden');
}
// Boss loss: the 2:00 ran out without the optimal move. The
// board freezes (puzzleLiveValidate early-returns on bossLost).
function questBossLose() {
  const st = puzzleBoardState; if (!st || !st.quest || !st.isBoss) return;
  if (st.bossLost) return;
  st.timerDone = true;
  st.bossLost = true;
  // v329: the attempt is over — drop its timer start, so a
  // loss-exit + Play Boss retries the same puzzle at a fresh
  // 2:00 instead of re-opening an already-expired window and
  // losing again the moment the countdown ends.
  if (st.bossAttemptKey) questTimerClear(st.bossAttemptKey);
  puzzleClearTimerInterval();
  questBossLossView();
  renderPuzzleBoard();
}
// Play Again advances to the NEXT boss puzzle in the queue (a
// fresh 2:00). After the 10th attempt the queue reshuffles.
// v330: the queue is per-world (Yeti on World 2). The state post
// always carries both worlds, so a v329 client posting World 1
// only never clobbers World 2 on the server (see server.js).
function questAdvanceBossQueue() {
  const s = questState();
  const world = s.world || 1;
  if (world === 2) {
    s.bossPos2 += 1;
    if (s.bossPos2 >= 10) { s.bossQueue2 = questShuffledBossQueue2(); s.bossPos2 = 0; }
  } else {
    s.bossPos += 1;
    if (s.bossPos >= 10) { s.bossQueue = questShuffledBossQueue(); s.bossPos = 0; }
  }
  questWrite(s);
  if (token && !isOffline()) api('/api/quest/state', { method: 'POST', body: JSON.stringify({ bossQueue: s.bossQueue, bossPos: s.bossPos, bossBeaten: s.bossBeaten, bossQueue2: s.bossQueue2, bossPos2: s.bossPos2, bossBeaten2: s.bossBeaten2 }) }).catch(() => {});
}
// v325: quest recording — mirrors puzzleRecordPlay but stays in
// the quest store/server record only. No daily streak, no
// profile-stats refresh, no Share. Hitting the optimal is the
// solve: confetti, the level completes, and (first time only)
// the knight hops to the next level on return to the map. The
// screen STAYS on the puzzle after confetti — no auto-advance.
function questRecordPlay(res) {
  const st = puzzleBoardState; if (!st || !st.quest) return;
  const score = res.score;
  // v326: a replay of a beaten level is session-only — confetti on
  // the optimal, but nothing is written to questState (the stored
  // best/moves belong to the fixed puzzle) and completion never
  // re-triggers (it is already complete).
  if (st.replay) {
    if (score >= st.puzzle.optimalScore) {
      puzzleConfetti();
      // v331 (Jeff, Dec 19, 2026): a replay solve Advances too —
      // hitting Advance exits the puzzle and hops the knight to the
      // NEXT node even though the level was already beaten. The
      // first-time completion block below never runs for a replay
      // (the level is already in completed), so the hop is set
      // here, with s.selected advanced the same way. 1.9/2.9 hop
      // to the boss node (10), like a first-time win. Bosses never
      // reach this branch (isReplay excludes them) — their ending
      // flow is unchanged.
      if (st.questLevel < 10) {
        const rs = questState();
        rs.selected = st.questLevel + 1;
        questPendingHop = { from: st.questLevel, to: st.questLevel + 1 };
        questWrite(rs);
      }
      renderPuzzleBoard();
    }
    return;
  }
  const key = st.questKey;
  const s = questState();
  const world = s.world || 1;
  const prevBest = s.best[key];
  const isNewBest = prevBest == null || score > prevBest;
  if (isNewBest) {
    s.best[key] = score;
    s.moves[key] = st.placed.map(p => ({ row: p.row, col: p.col, letter: p.letter }));
  }
  const hitOptimal = score >= st.puzzle.optimalScore;
  let bossJustBeat = false;
  if (hitOptimal && !questCompletedList(s, world).includes(st.questLevel)) {
    // v328: a NEW completion consumes the Free day — record the node
    // under today's EASTERN date key (a fresh day resets the list).
    // Replays never reach here (early return above), so replaying a
    // beaten level does not consume the day.
    // v330: the beaten key is world-qualified ('level-N' / 'boss' /
    // 'w2-level-N' / 'w2-boss') so the two worlds never collide.
    const today = easternDateKey(new Date());
    if (!s.beatenToday || s.beatenToday.day !== today) s.beatenToday = { day: today, nodes: [] };
    const beatenKey = st.isBoss ? (world === 2 ? 'w2-boss' : 'boss') : questLevelKey(st.questLevel, world);
    if (s.beatenToday.nodes.indexOf(beatenKey) === -1) s.beatenToday.nodes.push(beatenKey);
    const firstTime = st.questLevel === questUnlocked(s, world);
    const doneList = questCompletedList(s, world);
    doneList.push(st.questLevel);
    doneList.sort((a, b) => a - b);
    if (st.isBoss) {
      if (world === 2) s.bossBeaten2 = true; else s.bossBeaten = true;
      bossJustBeat = true;
      s.selected = 10;
    } else if (firstTime && st.questLevel < 10) {
      s.selected = st.questLevel + 1;
      questPendingHop = { from: st.questLevel, to: st.questLevel + 1 };
    }
  }
  // v329: EVERY boss win advances the queue — a replay win counts
  // too, so the next Play Boss always serves the next puzzle of
  // his 10. The completion block above only runs on a first-time
  // beat, so a replay win needs this here. The finished attempt's
  // timer start is dropped too, so a reshuffled queue can never
  // re-serve that key already expired. bossJustBeat doubles as
  // "boss state changed" — the state post below now fires on any
  // boss win, so the server learns the new queue position.
  if (hitOptimal && st.isBoss) {
    // v330: per-world queue advance (Yeti on World 2).
    if (world === 2) {
      s.bossPos2 += 1;
      if (s.bossPos2 >= 10) { s.bossQueue2 = questShuffledBossQueue2(); s.bossPos2 = 0; }
    } else {
      s.bossPos += 1;
      if (s.bossPos >= 10) { s.bossQueue = questShuffledBossQueue(); s.bossPos = 0; }
    }
    s.selected = 10;
    if (st.bossAttemptKey) questTimerClear(st.bossAttemptKey);
    bossJustBeat = true;
  }
  // v328: EVERY boss win queues the ending (shrink + hop up + clouds
  // to World 2 on World 1; shrink + overlay on World 2) — not just
  // the first. The completion block above only runs on a first-time
  // beat, so a replay win needs this too. openQuestMap consumes it
  // on the map return. v330: endingWorld records which world's
  // ending plays.
  if (hitOptimal && st.isBoss) { s.endingPending = true; s.endingWorld = world; }
  questWrite(s);
  if (isNewBest && token && !isOffline()) api('/api/quest/solve', { method: 'POST', body: JSON.stringify({ key, placements: s.moves[key] || undefined, bestScore: score }) }).catch(() => {});
  if (bossJustBeat && token && !isOffline()) api('/api/quest/state', { method: 'POST', body: JSON.stringify({ bossQueue: s.bossQueue, bossPos: s.bossPos, bossBeaten: s.bossBeaten, bossQueue2: s.bossQueue2, bossPos2: s.bossPos2, bossBeaten2: s.bossBeaten2 }) }).catch(() => {});
  if (hitOptimal) {
    puzzleConfetti();
    if (st.isBoss) {
      st.timerDone = true; puzzleClearTimerInterval();
      // v326: the win — the taunt bubble goes away and the boss's
      // face swaps to scared wide eyes (puzzle view only; the map's
      // boss stays stern). v330: the foe is per-world (Yeti/W2).
      const foe = world === 2 ? $('questYetiFoe') : $('questBossFoe'); if (foe) foe.classList.add('scared');
      const taunt = $('questBossTaunt'); if (taunt) taunt.classList.add('hidden');
    }
    renderPuzzleBoard();
  }
}

function localDateKey(d) {
  return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
}
// v328 (Jeff, Dec 19, 2026): the QUEST day key — 12am EASTERN
// (America/New_York), not device-local midnight. The Hint day and
// the Free gate day both use it. Built on the v142 Boston-midnight
// Intl pattern (msUntilBostonMidnight); the Daily puzzle's own date
// key stays local (its file is keyed by local date) — only the
// quest stores move to Eastern. 'en-CA' formats as YYYY-MM-DD.
const easternDateFmt = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit' });
function easternDateKey(d) { return easternDateFmt.format(d); }
function puzzleStreak() {
  const solved = puzzleSolvedDates();
  const d = new Date();
  if (!solved.has(localDateKey(d))) d.setDate(d.getDate() - 1);
  let n = 0;
  while (solved.has(localDateKey(d))) { n++; d.setDate(d.getDate() - 1); }
  return n;
}
// v223: the home header streak is a GAME streak — consecutive days
// on which the user finished at least one game (Play Online, Play
// Friends, or Play Bots). The puzzle streak is untouched and still
// shows on the Daily Puzzle button. Server finished timestamps
// (games.updated_at for state.status='finished') are converted to
// LOCAL date keys — the server cannot know the user's timezone —
// and merged with finished offline games that have not synced yet,
// so an offline finish counts at once (a synced game leaves the
// outbox and the server list picks it up after, deduped by the
// date-key Set). Same anchor as puzzleStreak: count back from
// today, or from yesterday when today has no finished game yet.
// Follow-up: the offline merge runs even when the server fetch is
// skipped (offline) or fails — a failed fetch keeps the previous
// server keys instead of rebuilding from empty, so the streak
// never drops on a transient error. The last-fetch time drives
// the once-a-minute re-fetch on home show (renderHomeHeader).
let gameStreakServerSynced = false;
let gameFinishedDatesFetchedAt = 0; // ms timestamp of the last finished-dates sync (0 = never)
let gameFinishedDateKeys = null; // Set of local YYYY-MM-DD keys, null until the first sync lands
async function gameSyncFinishedDates() {
  if (!token) return false;
  let serverDates = null; // null = skipped (offline) or failed — keep the previous server keys
  if (!isOffline()) {
    try {
      const j = await api('/api/games/finished-dates');
      serverDates = Array.isArray(j.finishedAt) ? j.finishedAt : [];
    } catch { serverDates = null; }
  }
  const keys = serverDates === null ? new Set(gameFinishedDateKeys || []) : new Set();
  for (const ts of serverDates || []) {
    const d = new Date(ts);
    if (!Number.isNaN(d.getTime())) keys.add(localDateKey(d));
  }
  try {
    const recs = await offlineStoreGetAll();
    for (const r of recs || []) {
      if (r && r.status === 'finished' && r.finishedAt) {
        const d = new Date(r.finishedAt);
        if (!Number.isNaN(d.getTime())) keys.add(localDateKey(d));
      }
    }
  } catch {}
  gameFinishedDateKeys = keys;
  gameFinishedDatesFetchedAt = Date.now();
  return true;
}
function gameStreak() {
  const finished = gameFinishedDateKeys || new Set();
  const d = new Date();
  if (!finished.has(localDateKey(d))) d.setDate(d.getDate() - 1);
  let n = 0;
  while (finished.has(localDateKey(d))) { n++; d.setDate(d.getDate() - 1); }
  return n;
}
function renderHomeHeader() {
  if (!me) return;
  // v144: once per session, pull the account's solved dates so the
  // Daily Puzzle tag (countdown vs Solved) follows the account, not
  // just this device. The re-render after the sync picks the change
  // up; the flag stops it looping.
  if (!puzzleServerSynced) { puzzleServerSynced = true; puzzleSyncFromServer().then(ok => { if (ok) renderHomeHeader(); }).catch(() => {}); }
  // v325: same once-per-session pattern for the quest record.
  if (!questServerSynced) { questServerSynced = true; questSyncFromServer().catch(() => {}); }
  // v223: same once-per-session pattern for the game streak — the
  // header flame is the GAME streak now, not the puzzle streak.
  // Follow-up: re-fetch at most once a minute on home show, so a
  // game finished this session moves the header streak without
  // waiting for the next app open. The fetchedAt > 0 guard keeps a
  // directly-set synced flag (harness) from triggering a fetch.
  if (!gameStreakServerSynced || (gameFinishedDatesFetchedAt > 0 && Date.now() - gameFinishedDatesFetchedAt > 60000)) { gameStreakServerSynced = true; gameSyncFinishedDates().then(ok => { if (ok) renderHomeHeader(); }).catch(() => {}); }
  const pfp = $('homePfp');
  if (pfp) { pfp.innerHTML = pfpHTML(me); pfp.classList.toggle('no-photo', !usablePhoto(me)); }
  const elo = $('homeElo'); if (elo) elo.textContent = me.elo ?? '';
  // v147: the Pro badge follows the account tier — Free hides it.
  // v149: the badge is accent gold; on Free a blue "Upgrade to Pro"
  // pill shows in its place instead, opening the Pro screen.
  const proBadge = document.querySelector('.home-pro'); if (proBadge) proBadge.classList.toggle('hidden', !me.pro);
  const upPill = $('homeUpgradePill'); if (upPill) upPill.classList.toggle('hidden', !!me.pro);
  const streak = $('homeStreak'); if (streak) streak.textContent = gameStreak(); // v223: the header flame is the GAME streak now (puzzleStreak stays on the Daily Puzzle button below)
  // Daily Puzzle button subtitle is the live streak (v132): "N day
  // streak!🔥". Updated here so it refreshes on every home show and
  // right after a puzzle is solved (renderHomeHeader is called there).
  const psub = $('puzzleStreakSub'); if (psub) psub.textContent = puzzleStreak() + ' day streak!🔥';
  // v322 (Jeff, Dec 18, 2026): the pill is ALWAYS visible — clock +
  // countdown ("16h 14m") until today's puzzle is solved, then the
  // text "Solved". v321 had it backwards (pill only when solved,
  // showing the clock then). The 1-minute timer keeps it fresh and
  // flips it at midnight.
  const tag = $('puzzleSolvedTag');
  if (tag) { renderPuzzleClockPill(); startPuzzleClockPill(); }
}
// Daily Puzzle: a 10x10 board puzzle (v142). One puzzle a day, authored
// in public/daily-puzzles.json keyed by local date: { board: [[r,c,letter]...],
// rack: [letters], premiums: {"r,c": "DL"|"DW"|"TL"|"TW"}, optimalScore, optimalWord }.
// The player finds the best move; the Move strength bar shows their
// play's score against the optimal score. Any play scoring the optimal
// (or better) solves it. Solved dates reuse the v131 streak store, so
// the streak carries over from the old unscramble.
let dailyPuzzlesCache = null;
async function loadDailyPuzzles() {
  if (dailyPuzzlesCache) return dailyPuzzlesCache;
  try {
    const r = await fetch('/daily-puzzles.json?v=' + APP_VERSION);
    if (!r.ok) return null;
    dailyPuzzlesCache = await r.json();
    return dailyPuzzlesCache;
  } catch { return null; }
}
// Today's puzzle, or the latest one in the file when today has none
// (so the button always opens something).
function dailyPuzzleEntry(all) {
  if (!all) return null;
  const today = localDateKey(new Date());
  if (all[today]) return { dateKey: today, puzzle: all[today] };
  const keys = Object.keys(all).sort();
  if (!keys.length) return null;
  const last = keys[keys.length - 1];
  return { dateKey: last, puzzle: all[last] };
}
// Countdown to midnight Boston time (v142): the Daily Puzzle button
// shows this where "Solved" appears, until the puzzle is solved.
// v322: the countdown lives in the pill while unsolved, as "16h 14m"
// (see puzzleClockPillText below); once solved the pill reads "Solved".
function msUntilBostonMidnight() {
  const now = new Date();
  const fmt = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', hour12: false, hour: '2-digit', minute: '2-digit', second: '2-digit' });
  const parts = {};
  for (const part of fmt.formatToParts(now)) parts[part.type] = part.value;
  const intoDay = ((+parts.hour) % 24) * 3600 + (+parts.minute) * 60 + (+parts.second);
  return (86400 - intoDay) * 1000 - now.getMilliseconds();
}
// v321: the clock pill's text — hours + minutes to Boston midnight,
// "16h 14m" (no seconds, no padding — the approved ##h ##m format).
function puzzleClockPillText() {
  const ms = Math.max(0, msUntilBostonMidnight());
  const s = Math.floor(ms / 1000);
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60);
  return h + 'h ' + m + 'm';
}
// v332 (Jeff, Dec 20, 2026): the pill reads the SAME entry the button
// opens — dailyPuzzleEntry's dateKey (today when a puzzle exists for
// today, else the latest puzzle in the file), not today's local key.
// The file ends Dec 19, 2026, so on Dec 20 the pill read "today"
// (unsolved, clock) while the screen opened Dec 19's puzzle (already
// solved) — the two disagreed about what "solved" meant. The screen
// was showing the solved past puzzle as if it were today's; the pill
// is now keyed on the entry, so they can never disagree again. When a
// Dec 20 puzzle lands in the file the entry becomes today and the pill
// flips back to the clock on its own. The cache may not be loaded on
// the first home show — then the pill uses today's key (the old
// behaviour) and re-renders once the file loads.
function dailyPuzzlePillKey() {
  if (dailyPuzzlesCache) { const e = dailyPuzzleEntry(dailyPuzzlesCache); if (e) return e.dateKey; }
  return localDateKey(new Date());
}
// v322: the pill's content — "Solved" once today's puzzle is solved,
// otherwise the clock countdown to the next puzzle. Called on every
// home show and once a minute, so it flips at midnight on its own.
function renderPuzzleClockPill() {
  const tag = $('puzzleSolvedTag');
  if (!tag) return;
  const solved = puzzleSolvedDates().has(dailyPuzzlePillKey());
  tag.classList.remove('hidden');
  tag.classList.toggle('solved', solved);
  const t = $('puzzleClockText');
  if (t) t.textContent = solved ? 'Solved' : puzzleClockPillText();
  if (!dailyPuzzlesCache) loadDailyPuzzles().then(() => renderPuzzleClockPill());
}
let puzzleClockTimer = null;
function startPuzzleClockPill() {
  if (puzzleClockTimer) return;
  puzzleClockTimer = setInterval(renderPuzzleClockPill, 60000);
}
let puzzleBoardState = null;
// Set while a puzzle tile drag is live: renderPuzzleBoard must not
// rebuild mid-drag (it would detach the captured tile), like the
// real game's renderGame.
let puzzleDragLive = false;
function puzzleBoardBase(entry) {
  const board = localEngine.emptyBoard();
  for (const [r, c, l] of entry.puzzle.board) board[r][c] = l;
  return board;
}
// v327: the puzzle board as showDefinition reads it — the fixed
// tiles overlaid with the placed tiles (a copy, never the live
// board, so showDefinition's reveal-overlay step can't mutate it).
function puzzleBoardLetters() {
  const st = puzzleBoardState; if (!st) return null;
  const bd = st.board.map(row => row.slice());
  for (const p of st.placed) bd[p.row][p.col] = p.letter;
  return bd;
}
function renderPuzzleBoard() {
  const st = puzzleBoardState; if (!st) return;
  if (puzzleDragLive) return; // never rebuild mid-drag (would detach the captured tile)
  const boardEl = $('puzzleBoard'); if (!boardEl) return;
  boardEl.innerHTML = '';
  const placedByCell = {};
  for (const p of st.placed) placedByCell[p.row + ',' + p.col] = p;
  for (let r = 0; r < 10; r++) for (let c = 0; c < 10; c++) {
    const cell = document.createElement('div');
    const prem = st.puzzle.premiums[`${r},${c}`];
    const fixed = st.board[r][c];
    const placed = placedByCell[r + ',' + c];
    // v214: a Hinted cell carries the gold outline (the optimal
    // word's cells, from st.hintCells) — it survives re-renders
    // because the set lives in state, like the placed tiles.
    // v216: the class is 'opt-hint', not 'hint' — the bare 'hint'
    // class also matched the generic .hint text rule (margin
    // 2px 0 8px), which blew the grid up on Jeff's phone.
    cell.className = 'cell' + (prem ? ' ' + prem : '') + (fixed ? ' fixed-tile' : '') + (st.hintCells && st.hintCells.has(r + ',' + c) ? ' opt-hint' : '');
    cell.dataset.r = r; cell.dataset.c = c;
    cell.textContent = fixed ? '' : (prem || '');
    if (fixed) {
      const t = document.createElement('div'); t.className = 'tile'; t.innerHTML = tileSVG(fixed, false, false, 'board');
      // v327 (Jeff, Dec 19, 2026): definitions work in the puzzle
      // screens (quest + Daily — the board is shared) — the same
      // pointerdown pattern as a game's fixed tiles: if a popover
      // is already open the tap only dismisses it, otherwise the
      // tap opens the definition (fixed tiles only — a tap on a
      // placed tile recalls it, as in the game).
      t.addEventListener('pointerdown', () => {
        if (!$('defPopover').classList.contains('hidden')) return;
        defJustOpened = true;
        showDefinition(r, c, puzzleBoardLetters());
      });
      cell.appendChild(t);
    }
    // v143: a placed tile looks exactly like a pending tile in a real
    // game — the game's .tile.pending gold outline.
    else if (placed) { const t = document.createElement('div'); t.className = 'tile pending'; t.innerHTML = tileSVG(placed.letter, false, false, 'board', 'gold'); enablePuzzlePlacedDrag(t, placed); cell.appendChild(t); }
    boardEl.appendChild(cell);
  }
  // v143: the rack renders exactly like the game's — .tile with
  // data-idx, a used tile becomes a .tile.empty placeholder, and the
  // selected tile gets the game's gold outline (inline, like renderGame).
  const rackEl = $('puzzleRack');
  if (rackEl) {
    rackEl.innerHTML = '';
    // v197: during the first-entry countdown the rack is blank slots
    // (no letters) — the same as renderGame during countdownActive.
    // v327: a lost boss fight blanks the rack the same way.
    if (puzzleCounting || st.bossLost) {
      for (let idx = 0; idx < 6; idx++) { const s = document.createElement('div'); s.className = 'tile empty'; rackEl.appendChild(s); }
    }
    st.rack.forEach((t, i) => {
      if (puzzleCounting || st.bossLost) return;
      if (t.used) { const e = document.createElement('div'); e.className = 'tile empty'; rackEl.appendChild(e); return; }
      const d = document.createElement('div'); d.className = 'tile'; d.dataset.idx = i;
      d.innerHTML = tileSVG(t.ch, false, false, 'rack', st.selected === i ? 'gold' : null);
      enablePuzzleRackDrag(d, i);
      rackEl.appendChild(d);
    });
  }
  puzzleUpdateStrengthBar();
  puzzleUpdateStatusEl();
  // v149: the point bubble rides on the last cell of the main word.
  // renderPuzzleBoard rebuilds the board (which destroys the bubble
  // element), so re-attach it from the state after every rebuild —
  // the same pattern as the game's last-play bubble.
  if (st.bubble && st.placed.length) puzzleShowBubble(st.bubble.score, st.bubble.mainCells);
  // v195: the row is Exit, Recall, Shuffle — plus Share only once
  // the timed window is over or the optimal word has landed (today's
  // puzzle only; a past puzzle never shows Share). There is no Replay
  // and no solved screen any more: the board stays playable after a
  // word. v214: Share moved beside the final score (grey with a blue
  // border, never solid blue), and Hint took its place as the 4th
  // bottom button, under exactly the same done condition as Share.
  // v215 (Jeff, Nov 30, 2026): Hint moved out of the bottom row
  // into the final-score row (left of the score, Share on the
  // right), so the bottom row is always exactly Exit / Recall /
  // Shuffle — and Hint appears on ANY completed puzzle, today or
  // past, while Share stays today-only.
  // v154: the controls row itself must be visible — a finished real
  // game used to hide it (renderGame toggled the first .controls in
  // the document, which was this row), so reopening a solved puzzle
  // showed no Exit / Share at all. renderGame is scoped now, and
  // this removes the class here too so a stale hide can never stick.
  const ctrls = document.querySelector('#puzzleBoardScreen .controls');
  if (ctrls) ctrls.classList.remove('hidden');
  const exit = $('puzzleBoardExitBtn'), recall = $('puzzleBoardRecallBtn'), shuffle = $('puzzleBoardShuffleBtn');
  if (exit) exit.classList.remove('hidden');
  // v197: Recall and Shuffle stay disabled (grey, no blue border)
  // during the first-entry countdown, mirroring the game — Shuffle
  // enables when the deck populates after the countdown ends. Exit
  // stays enabled (the way out, like the game's Forfeit).
  // v215 (Jeff, Nov 30, 2026): Recall is blue only when a tile is
  // actually on the board — a fresh puzzle shows it grey, the same
  // gate the game already uses (renderGame: Recall only when
  // pending.length > 0). Played tiles stay in st.placed (the board
  // stays playable after a word), so Recall stays blue then.
  if (recall) { recall.disabled = puzzleCounting || st.placed.length === 0; recall.classList.remove('hidden'); }
  // v198: Shuffle is also disabled when every rack tile is placed
  // (nothing left to shuffle); it comes back when tiles return to
  // the rack (Recall) or the rack refills after a word is played.
  const puzzleRackEmpty = st.rack.every(t => t.used);
  if (shuffle) { shuffle.disabled = puzzleCounting || puzzleRackEmpty; shuffle.classList.remove('hidden'); }
  // v195: Share exists ONLY on today's puzzle, and only once the
  // timed window is over or the optimal word has landed. Before
  // that the row is exactly Exit, Recall, Shuffle — no placeholder,
  // no greyed Share. v214: Share is grey with a blue border now
  // (beside the final score), so the solid-blue .share-ready
  // toggle is gone; Hint takes Share's old 4th-button spot under
  // exactly the same done condition, so the bottom row is Exit,
  // Recall, Shuffle, Hint once the puzzle is done.
  // v215 (Jeff, Nov 30, 2026): the two buttons split — Hint
  // appears on ANY completed puzzle (today or past) once done,
  // Share stays today-only. Hint lives in the final-score row now
  // (left of the score, Share on the right); the bottom row is
  // always exactly Exit / Recall / Shuffle.
  // v216: the Hint/Share states live in puzzleUpdateHintShareButtons
  // (below, beside puzzleLiveValidate) — the live validation changes
  // lastScore AFTER this render, so it refreshes them too.
  puzzleUpdateHintShareButtons();
  // v327: the quest Hint button (right of Shuffle, quest only) —
  // blue border until used that day, grey + unclickable after.
  questHintButtonState();
  // v327: a lost boss fight reduces the dock to Exit + Play Again
  // (blue) — Recall, Shuffle and the quest Hint go away — and the
  // screen carries .boss-lost so the board blanks (tiles +
  // premiums + bubble hidden by CSS, mirroring .counting).
  const bossLost = !!(st.quest && st.isBoss && st.bossLost);
  const scrBL = $('puzzleBoardScreen');
  if (scrBL) scrBL.classList.toggle('boss-lost', bossLost);
  const againBtn = $('puzzleBoardBossAgainBtn');
  if (againBtn) againBtn.classList.toggle('hidden', !bossLost);
  if (bossLost) {
    if (recall) recall.classList.add('hidden');
    if (shuffle) shuffle.classList.add('hidden');
    const qhintBtn = $('puzzleBoardQuestHintBtn'); if (qhintBtn) qhintBtn.classList.add('hidden');
  }
  // v195: the timer pill (today, window running) vs the locked score
  // (today, window over — or a past puzzle, whose window is long
  // over). The pill shows the live clock + the best % so far; the
  // final score is the posted % centered at the top.
  const pill = $('puzzleTimerPill'), fin = $('puzzleFinalScore'), finRow = $('puzzleFinalRow');
  // v198: the "Final score." label rides with the final score —
  // shown exactly when the score is, hidden exactly when it is.
  // v200: hidden means label-hidden (visibility, space reserved),
  // not display:none — the board never shifts when it appears.
  const finLabel = $('puzzleFinalScoreLabel');
  // v326: the advance hint is quest-level only — daily never shows it.
  const hintEl = $('questAdvanceHint');
  if (hintEl && !st.quest) hintEl.classList.add('hidden');
  if (st.quest) {
    // v325: quest levels have no timer and no final-score row —
    // the strength bar is the score. The boss shows the 2:00
    // pill while its window runs; once it ends (win or loss)
    // the pill goes away and nothing replaces it (no Hint or
    // Share in Quest).
    // v326: a quest LEVEL keeps the pill's slot (invisible, bottom
    // margin 0) and shows "Score 100% to advance." under it, so
    // the strength bar lands at the daily position; the boss shows
    // the pill for real, left-third, time only.
    const hint = $('questAdvanceHint');
    if (hint) hint.classList.toggle('hidden', st.isBoss);
    if (st.isBoss && !st.timerDone) {
      if (pill) { pill.classList.remove('hidden'); pill.classList.remove('quest-pill-slot'); pill.classList.remove('quest-pill-slot-boss'); }
      puzzleUpdateTimerPill();
    } else if (pill) {
      // v326: the pill keeps its slot (invisible) in every quest
      // state where it isn't showing, so the strength bar never
      // moves. Levels cut the slot's bottom margin to 0 because
      // the 20px hint + 5px margin below it make up the 25px;
      // the boss end-state (win or loss) has no hint, so it keeps
      // the full 25px slot — without this the bar shifts up 25px
      // and the foe covers the 100% knob.
      pill.classList.remove('hidden');
      if (st.isBoss) { pill.classList.remove('quest-pill-slot'); pill.classList.add('quest-pill-slot-boss'); }
      else { pill.classList.remove('quest-pill-slot-boss'); pill.classList.add('quest-pill-slot'); }
    }
    if (st.isBoss) questAlignBossRow();
    if (fin) fin.classList.add('hidden');
    if (finRow) finRow.classList.add('hidden');
    if (finLabel) finLabel.classList.add('label-hidden');
  } else if (st.isToday && !st.timerDone) {
    if (pill) { pill.classList.remove('hidden'); pill.classList.remove('quest-pill-slot'); pill.classList.remove('quest-pill-slot-boss'); }
    if (fin) fin.classList.add('hidden');
    if (finRow) finRow.classList.add('hidden');
    if (finLabel) finLabel.classList.add('label-hidden');
    puzzleUpdateTimerPill();
  } else {
    if (pill) { pill.classList.add('hidden'); pill.classList.remove('quest-pill-slot'); pill.classList.remove('quest-pill-slot-boss'); }
    if (fin) { fin.textContent = puzzlePostedPct(st) + '%'; fin.classList.remove('hidden'); }
    if (finRow) finRow.classList.remove('hidden');
    if (finLabel) finLabel.classList.remove('label-hidden');
  }
  // v196: the puzzle board uses the shared .board sizing, exactly
  // like the game board — no fitted override, no resize listener.
  // (The v195 fit is gone with the week strip: the puzzle page is
  // the game layout now, so the board sits in flow at the same
  // position and size as a regular game.)
}
function puzzleBoardSelectRack(i) {
  const st = puzzleBoardState; if (!st) return;
  const t = st.rack[i]; if (!t || t.used) return;
  st.selected = st.selected === i ? null : i;
  renderPuzzleBoard();
}
function puzzleBoardTapCell(r, c) {
  const st = puzzleBoardState; if (!st) return;
  if (st.board[r][c]) return; // a fixed board tile — not playable
  const placedIdx = st.placed.findIndex(p => p.row === r && p.col === c);
  if (placedIdx !== -1) {
    // Tap a placed tile to send it back to the rack.
    const p = st.placed[placedIdx];
    st.rack[p.rackIndex].used = false;
    st.placed.splice(placedIdx, 1);
    st.msg = '';
    renderPuzzleBoard();
    puzzleLiveValidate();
    return;
  }
  if (st.selected == null) return;
  const t = st.rack[st.selected]; if (!t || t.used) return;
  t.used = true;
  st.placed.push({ row: r, col: c, letter: t.ch, rackIndex: st.selected });
  // v328 (Jeff, Dec 19, 2026): tap-to-place vibrates — the shared
  // puzzle path, so quest puzzles AND the Daily puzzle both buzz on
  // a tap placement (the game's own tap-to-place buzz is the model).
  hapticLight();
  st.selected = null;
  st.msg = '';
  renderPuzzleBoard();
  puzzleLiveValidate();
}
// ---------- Daily Puzzle drag-and-drop (v148) ----------
// Mirrors the real game's drag exactly (same pointer handlers, same
// drop rules, same ghost + rack-shift visuals) so the puzzle feels
// identical to real play. The only differences are local-only: the
// puzzle rack is local state, so rack reorders and rack-returns never
// sync to a server (the real game POSTs /shuffle on those). Tap-to-
// place still works: a tap (no movement) on a rack tile selects it,
// and a tap on a board square places / recalls, via the same
// puzzleBoardSelectRack / puzzleBoardTapCell the click handlers used
// — the pointerup handlers below call them, so the delegated rack
// onclick is gone (it would double-toggle after a pointerup tap-
// select) and the board onclick is guarded by suppressNextClick.
// One deliberate difference: drop-cell resolution uses the board
// rect (uniform 10x10 grid, 3px gap) instead of per-cell rects, so
// it stays testable in the harness stub where every element shares
// one rect; in a real browser the two agree to within the 3px gap.
// A render guard (puzzleDragLive) keeps renderPuzzleBoard from
// rebuilding mid-drag and detaching the captured tile, like the
// real game's renderGame.
// A render guard (puzzleDragLive) keeps renderPuzzleBoard from
// rebuilding mid-drag and detaching the captured tile, like the
// real game's renderGame.
function puzzleDropCellForPointer(x, y) {
  const boardEl = $('puzzleBoard'); if (!boardEl) return null;
  const b = boardEl.getBoundingClientRect();
  const TOL = 12;
  if (x < b.left - TOL || x > b.right + TOL || y < b.top - TOL || y > b.bottom + TOL) return null;
  const GAP = 3;
  const cw = (b.width - GAP * 9) / 10, ch = (b.height - GAP * 9) / 10;
  const c = Math.min(9, Math.max(0, Math.floor((x - b.left) / (cw + GAP))));
  const row = Math.min(9, Math.max(0, Math.floor((y - b.top) / (ch + GAP))));
  return { row, col: c };
}
function puzzleIsCellFree(r, c) {
  const st = puzzleBoardState; if (!st) return false;
  return !st.board[r][c] && !st.placed.some(p => p.row === r && p.col === c);
}
function puzzleNearestEmptyCell(r0, c0) {
  // Only an orthogonally adjacent empty cell counts (same fixed
  // order as the real game: up, down, left, right). If none is free,
  // the drop cancels instead of jumping away.
  const neighbours = [[r0 - 1, c0], [r0 + 1, c0], [r0, c0 - 1], [r0, c0 + 1]];
  for (const [r, c] of neighbours) {
    if (r >= 0 && r < 10 && c >= 0 && c < 10 && puzzleIsCellFree(r, c)) return { row: r, col: c };
  }
  return null;
}
function puzzleClearDropHighlights() {
  document.querySelectorAll('#puzzleBoard .cell.drop-target').forEach(el => el.classList.remove('drop-target'));
}
function puzzleClearRackShift() {
  const rackEl = $('puzzleRack'); if (!rackEl) return;
  rackEl.querySelectorAll('.tile').forEach(t => { t.style.transform = ''; t.style.zIndex = ''; });
}
function puzzleApplyRackShift(dragIdx, hoverIdx) {
  // Same slide as the real game: neighbours between the dragged slot
  // and the hovered slot translate by exactly one slot width, without
  // moving any DOM node (moving a node mid-drag can strand pointer
  // capture on iOS). Uses the rack's real slot width, not a constant.
  const rackEl = $('puzzleRack'); if (!rackEl) return;
  const slot = rackEl.getBoundingClientRect().width / 6;
  [...rackEl.querySelectorAll('.tile')].forEach((t, ti) => {
    let shift = 0;
    if (ti !== dragIdx) {
      if (dragIdx < hoverIdx && ti > dragIdx && ti <= hoverIdx) shift = -slot;
      else if (dragIdx > hoverIdx && ti < dragIdx && ti >= hoverIdx) shift = slot;
    }
    t.style.transform = shift ? `translateX(${shift}px)` : '';
    t.style.zIndex = shift ? '2' : '';
  });
}
function puzzleRecallPlaced(p) {
  const st = puzzleBoardState; if (!st) return;
  const i = st.placed.indexOf(p); if (i === -1) return;
  st.rack[p.rackIndex].used = false;
  st.placed.splice(i, 1);
  st.msg = '';
  renderPuzzleBoard();
  puzzleLiveValidate();
}
// ---------- Daily Puzzle live validation + point bubble (v149, v150) ----------
// Mirrors the game's updateStatus / showBubble exactly: the placed
// word is validated live as tiles move, an invalid word names itself
// ("___ is not a word", the game's exact wording), and a valid word
// shows the point bubble on the last cell of the main word. There is
// no Check button any more — the evaluation runs automatically when
// a placement completes.
// v191: ANY valid word counts — the day is played on the first
// valid word, and the best score is the chase; the optimal is no
// longer a gate. Hitting the optimal is still the ceiling:
// "That's it!" reads when the word on the board IS the optimal.
// v150: the status line only ever says one of three things.
// "That's it!" when the placed word hits the optimal; the invalid /
// disconnected message when a bad word is placed (st.msg holds only
// those); "Find the best move." otherwise — at the start, when
// nothing is placed, or when a valid word isn't the best move.
// The colour is the real game's status colour (the default #e8ecf1):
// no green/red good/bad classes any more.
function puzzleUpdateStatusEl() {
  const st = puzzleBoardState; if (!st) return;
  const status = $('puzzleBoardStatus');
  if (!status) return;
  // v327: a lost boss fight reads "Caesar wins." — it beats the
  // optimal ("That's it!") too: a replayed boss puzzle can carry
  // a restored best at the optimal, and the loss still wins.
  // v330: the loss line is per-world — "Yeti wins." on World 2.
  if (st.quest && st.isBoss && st.bossLost) { status.textContent = (questState().world || 1) === 2 ? 'Yeti wins.' : 'Caesar wins.'; status.className = 'status puzzle-status'; return; }
  const hitOptimal = st.lastScore != null && st.lastScore >= st.puzzle.optimalScore;
  // v327: while a quest Hint is active the status line reads
  // "Optimal move uses the highlighted space." — unless a live
  // message (invalid word, no moves) or the optimal itself wins.
  status.textContent = hitOptimal ? "That's it!" : (st.msg || (st.questHint ? 'Optimal move uses the highlighted space.' : 'Find the best move.'));
  status.className = 'status puzzle-status';
}
// v150: the strength bar tracks the currently placed word and moves
// the moment a tile lands (no commit delay). Called from
// puzzleLiveValidate on every placement and from renderPuzzleBoard.
function puzzleUpdateStrengthBar() {
  const st = puzzleBoardState; if (!st) return;
  const fill = $('puzzleStrengthFill'), knob = $('puzzleStrengthPct');
  // v154: the dial shows at all times — no "Move strength x%" text,
  // and nothing is hidden when the placement is invalid or empty.
  // The percentage rides in a white oval at the end of the coloured
  // fill; the knob is clamped to the track ends so it never hangs off
  // the left edge at 0% or the right edge at 100%. v161: the oval is
  // 44px wide, so the clamp is its half-width (22px, was 15px for
  // the 30px circle).
  const p = st.lastPct == null ? 0 : st.lastPct;
  if (fill) fill.style.width = Math.min(100, p) + '%';
  if (knob) {
    knob.textContent = Math.round(p) + '%';
    // v207: the clamp is the knob's own half-width, read live — the
    // knob is 44px wide on the iPhone 16 (22px clamp, as before) and
    // scales with --ps on the Duo, so a hardcoded 22px would let it
    // hang off the track ends there.
    const half = Math.round(knob.offsetWidth / 2) || 22;
    knob.style.left = 'clamp(' + half + 'px, ' + Math.min(100, p) + '%, calc(100% - ' + half + 'px))';
  }
  // v327 (Jeff, Dec 19, 2026): in Quest, Exit turns solid blue
  // (the in-game Play button's valid style, #playBtn.play-valid)
  // once the current attempt has scored 100 and its label becomes
  // "Advance" — "Exit" before solving. The label is set
  // unconditionally so a solved quest puzzle never leaks an
  // "Advance" into Daily.
  // v329: "solved" is attempt-scoped (solvedThisAttempt) — a
  // restored best from a previous attempt sets lastPct = 100 at
  // open, but the label must stay "Exit" until THIS attempt
  // reaches the optimal. The v327 lastPct-only rule leaked
  // "Advance" into the start of a fresh boss game (Jeff, Dec 19,
  // 2026). Recalling everything or placing an invalid move
  // clears the flag, so the label reverts live, as before.
  const exitBtn = $('puzzleBoardExitBtn');
  // v327: a lost boss fight is never "solved" for the label — the
  // dock Exit must read "Exit" (not "Advance") even when a
  // restored best sits at the optimal.
  const solved = !!st.quest && !!st.solvedThisAttempt && st.lastPct != null && st.lastPct >= 100 && !(st.isBoss && st.bossLost);
  if (exitBtn) {
    exitBtn.classList.toggle('quest-exit-blue', solved);
    exitBtn.textContent = solved ? 'Advance' : 'Exit';
  }
}
function puzzleHideBubble() { document.querySelectorAll('#puzzleBoard .play-bubble').forEach(e => { if (e.parentElement) e.parentElement.style.zIndex = ''; e.remove(); }); }
function puzzleShowBubble(score, mainCells) {
  puzzleHideBubble();
  const st = puzzleBoardState; if (!st || !st.placed.length) return;
  // v196: record the bubble in state so a board re-render (e.g. the
  // timer lock after a sync) re-attaches it — renderPuzzleBoard
  // rebuilds from st.bubble. (The restore paths used to attach a
  // DOM-only bubble that the next render dropped.)
  st.bubble = { score, mainCells: mainCells || null };
  // Bubble goes over the positionally last letter of the word string,
  // not the last tile the player happened to drop (same as the game).
  let target = null;
  if (mainCells && mainCells.length) target = mainCells[mainCells.length - 1];
  else {
    const sameRow = st.placed.every(p => p.row === st.placed[0].row);
    const sorted = st.placed.slice().sort((a, b) => sameRow ? a.col - b.col : a.row - b.row);
    target = [sorted[sorted.length - 1].row, sorted[sorted.length - 1].col];
  }
  const cells = document.querySelectorAll('#puzzleBoard .cell');
  const cell = cells[target[0] * 10 + target[1]];
  if (!cell) return;
  const b = document.createElement('div'); b.className = 'play-bubble'; b.textContent = score;
  cell.style.position = 'relative'; cell.style.zIndex = '50'; cell.appendChild(b);
}
// v150: the placed word is evaluated live as tiles move, and placed
// tiles STAY on the board — there is no bounce-back and no commit
// timer any more. A valid word updates the strength bar immediately
// on placement. The player uses Recall (or drags tiles back) to try
// a different word. The status line only ever carries an invalid /
// disconnected message (st.msg) — anything else defaults to "Find
// the best move." in puzzleUpdateStatusEl, and a word that hits the
// optimal reads "That's it!".
// v216 (Jeff, Nov 30, 2026): the Hint/Share button states, in one
// place — renderPuzzleBoard AND puzzleLiveValidate both call it.
// Hint is disabled — grey, no blue border — once the optimal move
// has been played (hitOptimal), self-played or via Reveal; there is
// nothing left to hint at. Share is unaffected (hitting the optimal
// is when you share). EXCEPT the revealed stage: Hide is the way to
// undo a reveal, so it stays enabled even though the optimal is
// played (disabled only when hitOptimal AND the stage is not
// 'revealed'). The validate call matters: validation runs AFTER
// the render and clears lastScore on an invalid board, so without
// it the button stays disabled after a revealed tile is tapped
// back, even though the optimal is no longer played.
function puzzleUpdateHintShareButtons() {
  const st = puzzleBoardState; if (!st || !st.puzzle) return;
  // v325: no Hint and no Share in Puzzle Quest — both buttons
  // stay hidden on every quest puzzle.
  if (st.quest) {
    const sh = $('puzzleBoardShareBtn'); if (sh) { sh.classList.add('hidden'); sh.disabled = true; }
    const hn = $('puzzleBoardHintBtn'); if (hn) { hn.classList.add('hidden'); hn.disabled = true; }
    return;
  }
  const hitOptimal = st.lastScore != null && st.lastScore >= st.puzzle.optimalScore;
  const shareVisible = st.isToday && (st.timerDone || hitOptimal);
  const hintVisible = st.timerDone || hitOptimal;
  const share = $('puzzleBoardShareBtn');
  if (share) { share.classList.toggle('hidden', !shareVisible); share.disabled = !shareVisible; }
  const hint = $('puzzleBoardHintBtn');
  if (hint) { hint.classList.toggle('hidden', !hintVisible); hint.disabled = !hintVisible || (hitOptimal && st.hintStage !== 'revealed'); hint.textContent = st.hintStage === 'hinted' ? 'Reveal' : st.hintStage === 'revealed' ? 'Hide' : 'Hint'; }
}
function puzzleLiveValidate() {
  const st = puzzleBoardState; if (!st) return;
  if (st.bossLost) return; // v325: the boss board freezes once Caesar has won.
  if (!st.placed.length) { st.msg = ''; st.lastPct = null; st.lastScore = null; st.bubble = null; st.solvedThisAttempt = false; puzzleHideBubble(); puzzleUpdateStatusEl(); puzzleUpdateStrengthBar(); puzzleUpdateHintShareButtons(); return; }
  if (!localEngine) { st.msg = ''; st.bubble = null; puzzleHideBubble(); puzzleUpdateStatusEl(); return; }
  const res = localEngine.validatePlay(st.board, st.puzzle.rack, st.placed.map(p => ({ row: p.row, col: p.col, letter: p.letter })), st.puzzle.premiums, false);
  if (!res.valid) {
    st.bubble = null; puzzleHideBubble();
    // v150: only two invalid messages are ever shown — the invalid
    // word(s), or the disconnected message. Any other engine error
    // falls back to the default status (no fifth message).
    if (res.invalidWords && res.invalidWords.length) st.msg = invalidWordsStatus(res.invalidWords);
    else if (res.error && res.error.toLowerCase().includes('connected')) st.msg = 'All tiles must be connected.';
    else st.msg = '';
    // v152: the strength only shows when all placed tiles form a
    // valid move — an invalid placement clears it instead of
    // leaving a stale percentage up. v216: clearing lastScore here
    // also re-enables Hint (via puzzleUpdateHintShareButtons) —
    // the render before this validation still had the old score.
    // v329: an invalid placement is not a solve in this attempt.
    st.lastPct = null; st.lastScore = null; st.solvedThisAttempt = false;
    puzzleUpdateStrengthBar();
    puzzleUpdateStatusEl();
    puzzleUpdateHintShareButtons();
    return;
  }
  // Valid: the point bubble shows the score, the strength bar moves
  // at once, and the tiles stay on the board.
  st.bubble = { score: res.score, mainCells: res.mainCells };
  st.msg = '';
  st.lastPct = Math.min(100, res.score / st.puzzle.optimalScore * 100);
  st.lastScore = res.score;
  // v329: a live placement that reaches the optimal score in THIS
  // attempt marks it solved — the Advance label follows this flag,
  // not the restored best from a previous attempt.
  if (st.quest && st.lastScore >= st.puzzle.optimalScore) st.solvedThisAttempt = true;
  // v217 item 10: solving on your own clears a Hint that is up —
  // the outlines go away with the solve (the Hint button is already
  // disabled then). puzzleBoardHintSet(false) strips the outlines
  // at once; the re-render keeps them off.
  if (st.hintStage === 'hinted' && st.lastScore >= st.puzzle.optimalScore) { st.hintStage = null; st.hintCells = null; puzzleBoardHintSet(false); }
  // v327: the same solve-clear for a quest Hint — the optimal is
  // played, the gold cell and the status line go away with it.
  if (st.questHint && st.lastScore >= st.puzzle.optimalScore) { st.questHint = false; st.hintCells = null; puzzleBoardHintSet(false); }
  puzzleUpdateStrengthBar();
  puzzleShowBubble(res.score, res.mainCells);
  puzzleUpdateStatusEl();
  // v191: any valid word counts — record the play (streak credit
  // on the first word, best score when it beats the day's best).
  puzzleRecordPlay(res);
}
// v191: record a valid word. The day is played (streak credit),
// the best score updates when this word beats it, Share enables,
// and the home header refreshes. Hitting the optimal
// is the ceiling — confetti, once, when a NEW best reaches it (a
// re-play of an already-maxed day does not rain again). The board
// never locks: renderPuzzleBoard refreshes the buttons, and the
// player keeps chasing a better word.
function puzzleRecordPlay(res) {
  const st = puzzleBoardState; if (!st) return;
  if (st.quest) { questRecordPlay(res); return; }
  // v195: a past puzzle is practice — playing it never records
  // anything (no streak, no best, no score change).
  if (!st.isToday) return;
  const score = res.score;
  // v195: after the timed window the score is locked — a word played
  // past the timer still counts for the streak (played), but it never
  // moves the best score, never uploads a new best, and never rains
  // confetti. The day's best is the best within the window.
  const locked = !!st.timerDone;
  const prevBest = puzzleBestScores()[st.dateKey];
  const isNewBest = !locked && (prevBest == null || score > prevBest);
  st.played = true;
  if (isNewBest) st.bestScore = score;
  puzzleSavePlay(st.dateKey, st.placed, locked ? undefined : score);
  renderPuzzleBoard(); renderHomeHeader();
  if (isNewBest && score >= st.puzzle.optimalScore) puzzleConfetti();
  // v195: the optimal word ends the timed window early — Share
  // appears at once and the score (100%) locks in.
  if (!locked && score >= st.puzzle.optimalScore) puzzleLockTimer();
}
// v152: confetti rains from the top of the screen on a puzzle solve
// — brand-colour pieces, random sizes and fall speeds, cleaned up
// once the animation ends.
function puzzleConfetti() {
  const box = $('puzzleConfetti'); if (!box) return;
  const colors = ['#03eaff', '#ffd166', '#ff1303', '#ff8d03', '#1cff03', '#ff03ee', '#e8ecf1'];
  box.innerHTML = '';
  box.classList.remove('hidden');
  for (let i = 0; i < 70; i++) {
    const p = document.createElement('div');
    p.className = 'confetti-piece';
    const size = 6 + Math.floor(Math.random() * 7);
    p.style.left = (Math.random() * 100) + '%';
    p.style.width = size + 'px';
    p.style.height = (size * 0.6) + 'px';
    p.style.background = colors[i % colors.length];
    p.style.animationDuration = (2.2 + Math.random() * 1.3) + 's';
    p.style.animationDelay = (Math.random() * 0.6) + 's';
    box.appendChild(p);
  }
  setTimeout(() => { box.innerHTML = ''; box.classList.add('hidden'); }, 4200);
}
// v152: the 7-day strip above the puzzle board — today on the right,
// the 6 most recent days to its left. A solid flame for a day the
// puzzle was played, a grey flame for a missed one.
// v152: a Share link (?puzzle=...) opens the daily puzzle once the
// app is up. The param is consumed (cleared from the URL) so a later
// trip home doesn't re-open it.
function maybeOpenPuzzleDeepLink() {
  try {
    const u = new URLSearchParams(window.location.search);
    if (!u.has('puzzle')) return;
    u.delete('puzzle');
    const rest = u.toString();
    history.replaceState(null, '', window.location.pathname + (rest ? '?' + rest : ''));
    openDailyPuzzle();
  } catch {}
}
// v187: friend + text-challenge deep links (?friend=<user> and
// ?challenge=<user>), mirroring the puzzle link. The param is
// consumed from the URL so a later trip home does not re-open it,
// and the username is stashed in localStorage when the recipient
// is not signed in yet, or when a game is in progress, so the
// link lands after sign-in / after the game ends instead of being
// lost. The 5-second challenge poll re-checks the stash, and
// showStatWindow does too, so a link deferred by a game lands
// the moment the game ends. The harness vm has no URL global,
// so params are read with a regex on the raw query string (the
// v185 puzzle listener does the same for presence).
function deepLinkParam(name) {
  try {
    const q = (typeof window !== 'undefined' && window.location && window.location.search) || '';
    const m = q.match(new RegExp('[?&]' + name + '=([^&]*)'));
    return m ? decodeURIComponent(m[1]) : null;
  } catch { return null; }
}
function consumeDeepLinkParam(name) {
  try {
    const q = (typeof window !== 'undefined' && window.location && window.location.search) || '';
    if (!new RegExp('[?&]' + name + '(?:=|&|$)').test(q)) return;
    const rest = q.replace(new RegExp('[?&]' + name + '=[^&]*'), '').replace(/^[?&]/, '');
    const url = window.location.pathname + (rest ? '?' + rest : '');
    // Bare history, like maybeOpenPuzzleDeepLink (the vm exposes
    // it as a global; in the browser it is window.history).
    if (typeof history !== 'undefined' && history.replaceState) history.replaceState(null, '', url);
    else if (window.history && window.history.replaceState) window.history.replaceState(null, '', url);
  } catch {}
}
function maybeOpenFriendDeepLink() {
  try {
    let username = deepLinkParam('friend');
    if (!username) { try { username = localStorage.getItem('duello-pending-friend'); } catch {} }
    if (!username) return;
    consumeDeepLinkParam('friend');
    if (!token) { try { localStorage.setItem('duello-pending-friend', username); } catch {} return; }
    if (game && game.status === 'active') { try { localStorage.setItem('duello-pending-friend', username); } catch {} return; }
    try { localStorage.removeItem('duello-pending-friend'); } catch {}
    processFriendDeepLink(username);
  } catch {}
}
function maybeOpenChallengeDeepLink() {
  try {
    let username = deepLinkParam('challenge');
    if (!username) { try { username = localStorage.getItem('duello-pending-challenge'); } catch {} }
    if (!username) return;
    consumeDeepLinkParam('challenge');
    if (!token) { try { localStorage.setItem('duello-pending-challenge', username); } catch {} return; }
    if (game && game.status === 'active') { try { localStorage.setItem('duello-pending-challenge', username); } catch {} return; }
    if (challengeModalChallenge) { try { localStorage.setItem('duello-pending-challenge', username); } catch {} return; }
    try { localStorage.removeItem('duello-pending-challenge'); } catch {}
    processChallengeDeepLink(username);
  } catch {}
}
// v190: invite deep link (?invite=<inviter>). Tapping it is
// acceptance: the recipient becomes the inviter's friend at
// once, with no accept/decline step. Not signed in yet: stash
// the inviter and show the SIGN-UP screen — after the account
// is created the signup handler re-runs this and the friendship
// lands automatically. In a game: stash and defer to the 5s
// poll, like the friend/challenge links.
function maybeOpenInviteDeepLink() {
  try {
    let username = deepLinkParam('invite');
    if (!username) { try { username = localStorage.getItem('duello-pending-invite'); } catch {} }
    if (!username) return;
    consumeDeepLinkParam('invite');
    if (!token) { try { localStorage.setItem('duello-pending-invite', username); } catch {} try { setAuthMode('signup'); } catch {} return; }
    if (game && game.status === 'active') { try { localStorage.setItem('duello-pending-invite', username); } catch {} return; }
    try { localStorage.removeItem('duello-pending-invite'); } catch {}
    processInviteDeepLink(username);
  } catch {}
}
async function processInviteDeepLink(username) {
  username = String(username || '').trim().toLowerCase();
  if (!username || (me && username === me.username)) { showFriendsTab(); return; }
  try {
    await api('/api/friends/invite-accept', { method: 'POST', body: JSON.stringify({ username }) });
  } catch {
    // Offline or a failed request: keep the link pending so the
    // next poll retries instead of landing on an empty Friends tab.
    try { localStorage.setItem('duello-pending-invite', username); } catch {}
    return;
  }
  await loadServerFriends(true);
  showFriendsTab();
}
// v217 item 11 (Jeff, Nov 30, 2026): a ?friend= link auto-adds, like
// ?invite= — no accept/decline step. The invite-accept endpoint
// creates the friendship at once (an existing pending row in either
// direction upgrades; already-friends is a no-op; self is
// short-circuited above). text-request (pending request + prompt)
// stays on the server for old builds only.
async function processFriendDeepLink(username) {
  username = String(username || '').trim().toLowerCase();
  if (!username || (me && username === me.username)) { showFriendsTab(); return; }
  try {
    await api('/api/friends/invite-accept', { method: 'POST', body: JSON.stringify({ username }) });
  } catch {
    // Offline or a failed request: keep the link pending so the
    // next poll retries instead of landing on an empty Friends tab.
    try { localStorage.setItem('duello-pending-friend', username); } catch {}
    return;
  }
  await loadServerFriends(true);
  showFriendsTab();
}
async function processChallengeDeepLink(username) {
  username = String(username || '').trim().toLowerCase();
  if (!username || (me && username === me.username)) return;
  let sender = null;
  try {
    const d = await api('/api/users/search?q=' + encodeURIComponent(username));
    sender = (d.users || []).find(u => String(u.username || '').toLowerCase() === username) || null;
  } catch {
    // Offline: keep the link pending so the next poll retries.
    try { localStorage.setItem('duello-pending-challenge', username); } catch {}
    return;
  }
  if (!sender) return;
  showTextChallengeModal(sender);
}
function showTextChallengeModal(sender) {
  // The sender's profile for the challenge window: the same
  // accept/decline window as a live challenge, but there is no
  // server challenge row yet — accepting creates the friendship
  // AND the game in one step (POST /api/challenges/text-accept),
  // declining creates nothing and adds no friend.
  const c = { textChallenge: true, id: null, from: { id: sender.id || null, username: sender.username, firstName: sender.firstName || sender.first_name || '', lastName: sender.lastName || sender.last_name || '', elo: sender.elo, photoData: sender.photoData || sender.photo_data || null } };
  showChallengeModal(c);
}
function enablePuzzleRackDrag(el, idx) {
  let dragging = false, moved = false, startX = 0, startY = 0, drop = null, captureId = null;
  const cleanup = () => {
    dragging = false; puzzleDragLive = false; el.style.opacity = '';
    $('dragGhost').classList.add('hidden');
    puzzleClearDropHighlights(); puzzleClearRackShift();
    if (captureId !== null) { try { el.releasePointerCapture(captureId); } catch {} captureId = null; }
    clearDragCleanup(cleanup);
  };
  el.addEventListener('pointerdown', e => {
    const st = puzzleBoardState; if (!st) return;
    const t = st.rack[idx]; if (!t || t.used) return;
    cleanupStuckDrag();
    dragging = true; moved = false; startX = e.clientX; startY = e.clientY; drop = null; captureId = e.pointerId;
    hapticLight(); // pickup buzz
    puzzleDragLive = true;
    registerDragCleanup(cleanup, el, e.pointerId);
    try { el.setPointerCapture(e.pointerId); } catch {}
  });
  el.addEventListener('pointermove', e => {
    if (!dragging) return;
    if (e.buttons === 0) { cleanup(); return; }
    if (Math.hypot(e.clientX - startX, e.clientY - startY) > 8) moved = true;
    if (!moved) return;
    suppressNextClick = true;
    const st = puzzleBoardState; if (!st) return;
    // The tile leaves the rack: hide it while the ghost is up, so it
    // looks like you are dragging that same tile (same as the game).
    el.style.opacity = '0';
    showGhost(st.rack[idx].ch, e.clientX, e.clientY);
    puzzleClearDropHighlights();
    const hit = puzzleDropCellForPointer(e.clientX, e.clientY);
    if (hit) {
      puzzleClearRackShift();
      // Snaps to the cell under the pointer if free; if dragged over
      // a placed tile, snaps to the nearest available space.
      const target = puzzleIsCellFree(hit.row, hit.col) ? hit : puzzleNearestEmptyCell(hit.row, hit.col);
      if (target) {
        drop = { kind: 'board', row: target.row, col: target.col };
        const cells = document.querySelectorAll('#puzzleBoard .cell');
        if (cells[target.row * 10 + target.col]) cells[target.row * 10 + target.col].classList.add('drop-target');
      } else drop = null;
      return;
    }
    const rackEl = $('puzzleRack');
    if (rackEl) {
      const rect = rackEl.getBoundingClientRect();
      if (e.clientY >= rect.top && e.clientY <= rect.bottom && e.clientX >= rect.left && e.clientX <= rect.right) {
        const rel = (e.clientX - rect.left) / Math.max(1, rect.width);
        drop = { kind: 'rack', hoverIdx: Math.max(0, Math.min(5, Math.floor(rel * 6))) };
        puzzleApplyRackShift(idx, drop.hoverIdx);
        return;
      }
    }
    drop = null; puzzleClearRackShift();
  });
  el.addEventListener('pointerup', () => {
    if (!dragging) return;
    const myDrop = drop, wasMoved = moved;
    cleanup();
    if (wasMoved) hapticLight(); // release buzz (a real drag ended)
    // Backstop: the click that follows a drag is suppressed by
    // suppressNextClick, but if it never fires (the drop re-rendered
    // the tile away) the flag must not stick and eat the next tap.
    setTimeout(() => { suppressNextClick = false; }, 150);
    const st = puzzleBoardState; if (!st) return;
    if (!wasMoved) { puzzleBoardSelectRack(idx); return; }
    if (myDrop && myDrop.kind === 'board') {
      const t = st.rack[idx]; if (!t || t.used) return;
      t.used = true;
      st.placed.push({ row: myDrop.row, col: myDrop.col, letter: t.ch, rackIndex: idx });
      st.selected = null; st.msg = '';
      renderPuzzleBoard();
      puzzleLiveValidate();
      return;
    }
    if (myDrop && myDrop.kind === 'rack' && myDrop.hoverIdx !== idx) {
      // Reorder the rack (local only — no server sync). Resolve each
      // placed tile to its rack tile object BEFORE the reorder, so
      // rackIndex follows the tile even when letters repeat.
      const placedTiles = st.placed.map(p => ({ p, tile: st.rack[p.rackIndex] }));
      const [movedTile] = st.rack.splice(idx, 1);
      st.rack.splice(myDrop.hoverIdx, 0, movedTile);
      for (const { p, tile } of placedTiles) p.rackIndex = st.rack.indexOf(tile);
      renderPuzzleBoard();
      return;
    }
    // Dropped elsewhere: cancel, keep the tile where it was.
  });
  el.addEventListener('pointercancel', () => cleanup());
  el.addEventListener('lostpointercapture', () => cleanup());
}
function enablePuzzlePlacedDrag(el, p) {
  let dragging = false, moved = false, startX = 0, startY = 0, drop = null, captureId = null, rackSlotEl = null;
  const clearRackSlot = () => { if (rackSlotEl) { rackSlotEl.style.outline = ''; rackSlotEl = null; } };
  const cleanup = () => {
    dragging = false; puzzleDragLive = false; el.style.opacity = '';
    $('dragGhost').classList.add('hidden');
    puzzleClearDropHighlights(); clearRackSlot(); puzzleClearRackShift();
    if (captureId !== null) { try { el.releasePointerCapture(captureId); } catch {} captureId = null; }
    clearDragCleanup(cleanup);
  };
  el.addEventListener('pointerdown', e => {
    const st = puzzleBoardState; if (!st) return;
    cleanupStuckDrag();
    dragging = true; moved = false; startX = e.clientX; startY = e.clientY; drop = null; captureId = e.pointerId;
    hapticLight(); // pickup buzz
    puzzleDragLive = true;
    registerDragCleanup(cleanup, el, e.pointerId);
    try { el.setPointerCapture(e.pointerId); } catch {}
  });
  el.addEventListener('pointermove', e => {
    if (!dragging) return;
    if (e.buttons === 0) { cleanup(); return; }
    if (Math.hypot(e.clientX - startX, e.clientY - startY) > 8) moved = true;
    if (!moved) return;
    suppressNextClick = true;
    const st = puzzleBoardState; if (!st) return;
    el.style.opacity = '0';
    showGhost(p.letter, e.clientX, e.clientY);
    puzzleClearDropHighlights(); clearRackSlot(); puzzleClearRackShift();
    const hit = puzzleDropCellForPointer(e.clientX, e.clientY);
    if (!hit) {
      // Not over the board: check the rack. An empty slot highlights
      // (open mode: the tile goes back in that slot, no other tile
      // moves); an occupied tile shifts to show the insert point.
      // Open vs insert comes from the rack state — a used slot
      // renders as the empty placeholder — so no DOM class read is
      // needed, and the highlight is found by querySelectorAll.
      const rackEl = $('puzzleRack');
      if (rackEl) {
        const rect = rackEl.getBoundingClientRect();
        if (e.clientY >= rect.top && e.clientY <= rect.bottom && e.clientX >= rect.left && e.clientX <= rect.right) {
          const slot = Math.max(0, Math.min(5, Math.floor((e.clientX - rect.left) / Math.max(1, rect.width) * 6)));
          const slotTile = st.rack[slot];
          if (slotTile && slotTile.used) {
            drop = { kind: 'rack', slot, mode: 'open' };
            const slotEl = rackEl.querySelectorAll('.tile')[slot];
            if (slotEl) { rackSlotEl = slotEl; slotEl.style.outline = '2px solid #ffd166'; }
            return;
          }
          if (slotTile) {
            drop = { kind: 'rack', slot, mode: 'insert' }; puzzleApplyRackShift(p.rackIndex, slot); return;
          }
        }
      }
      // v310: swipe toward the rack — same gesture as the game board
      // (v308): the pointer is below the board and the drag is clearly
      // downward. No precise slot needed: the tile returns to its own
      // rack slot (recall). The precise rack drop above still wins
      // when the pointer is over a slot.
      const puzzleBoardEl = $('puzzleBoard');
      if (puzzleBoardEl && isSwipeToRack(startX, startY, e.clientX, e.clientY, puzzleBoardEl.getBoundingClientRect())) {
        drop = { kind: 'rack', slot: p.rackIndex, mode: 'swipe' };
        const slotEl = rackEl && rackEl.querySelectorAll('.tile')[p.rackIndex];
        if (slotEl) { rackSlotEl = slotEl; slotEl.style.outline = '2px solid #ffd166'; }
        return;
      }
      drop = null; return;
    }
    // The tile's own cell is placed, not free, so nearestEmptyCell
    // snaps to a *different* free cell, never back onto itself.
    const target = puzzleIsCellFree(hit.row, hit.col) ? hit : puzzleNearestEmptyCell(hit.row, hit.col);
    if (target && !(target.row === p.row && target.col === p.col)) {
      drop = { row: target.row, col: target.col };
      const cells = document.querySelectorAll('#puzzleBoard .cell');
      if (cells[target.row * 10 + target.col]) cells[target.row * 10 + target.col].classList.add('drop-target');
    } else drop = null;
  });
  el.addEventListener('pointerup', () => {
    if (!dragging) return;
    const myDrop = drop, wasMoved = moved;
    cleanup();
    if (wasMoved) hapticLight(); // release buzz (a real drag ended)
    setTimeout(() => { suppressNextClick = false; }, 150);
    const st = puzzleBoardState; if (!st) return;
    if (!wasMoved) { puzzleRecallPlaced(p); return; }
    if (myDrop && myDrop.kind === 'rack') {
      // v310: swipe toward the rack — back to its own rack slot
      // (recall), no slot precision needed (mirrors the game, v308).
      if (myDrop.mode === 'swipe') { puzzleRecallPlaced(p); return; }
      const orig = p.rackIndex, target = myDrop.slot;
      if (target === orig) { puzzleRecallPlaced(p); return; }
      if (myDrop.mode === 'open') {
        // Open slot: swap with the placed tile that owns that slot.
        // The rack tiles themselves do not move — only the two
        // spacers swap, so the returned tile lands in the open slot
        // and the other placed tile's spacer takes the old slot.
        const owner = st.placed.find(q => q !== p && q.rackIndex === target);
        if (!owner) { puzzleRecallPlaced(p); return; }
        const tileObj = st.rack[orig];
        [st.rack[orig], st.rack[target]] = [st.rack[target], st.rack[orig]];
        owner.rackIndex = orig;
        tileObj.used = false;
        st.placed.splice(st.placed.indexOf(p), 1);
        st.msg = '';
        renderPuzzleBoard();
        puzzleLiveValidate();
        return;
      }
      // Occupied deck tile: insert like a rack reorder — the tile
      // moves to the hovered slot and the tiles between shift by one.
      const tileObj = st.rack[orig];
      st.rack.splice(orig, 1); st.rack.splice(target, 0, tileObj);
      for (const q of st.placed) {
        if (q === p) continue;
        if (orig < target && q.rackIndex > orig && q.rackIndex <= target) q.rackIndex--;
        else if (orig > target && q.rackIndex < orig && q.rackIndex >= target) q.rackIndex++;
      }
      tileObj.used = false;
      st.placed.splice(st.placed.indexOf(p), 1);
      st.msg = '';
      renderPuzzleBoard();
      puzzleLiveValidate();
      return;
    }
    if (myDrop) { p.row = myDrop.row; p.col = myDrop.col; st.msg = ''; renderPuzzleBoard(); puzzleLiveValidate(); }
  });
  el.addEventListener('pointercancel', () => cleanup());
  el.addEventListener('lostpointercapture', () => cleanup());
}
// v149: Recall sends every placed tile back to the rack (the game's
// Recall button). There is no Check button any more — the word is
// evaluated live as tiles move (puzzleLiveValidate).
function puzzleBoardRecall() {
  const st = puzzleBoardState; if (!st) return;
  for (const p of st.placed) st.rack[p.rackIndex].used = false;
  st.placed = []; st.selected = null; st.msg = '';
  // v214: recalling clears any Hint/Reveal review state — the
  // highlight goes away and the button reads Hint again, so a
  // Recall after Reveal leaves a clean board.
  // v217 item 10 (Jeff, Nov 30, 2026): EXCEPT when the Hint is up —
  // a Recall must NOT hide it. The outlines stay until Reveal or a
  // solve on your own, so only clear the hint state when the stage
  // is NOT 'hinted' (Hide's stage is 'revealed'; the auto-recall in
  // the Hint branch runs before any hint is set, so it clears as a
  // no-op there).
  // v327: the same for a quest Hint — a Recall must NOT hide the
  // one-per-day gold cell (the hint was already spent).
  if (st.hintStage !== 'hinted' && !st.questHint) { st.hintStage = null; st.hintCells = null; puzzleBoardHintSet(false); }
  renderPuzzleBoard();
  puzzleLiveValidate();
}
// v214 (Jeff, Nov 30, 2026): Hint / Reveal — post-game review aids
// for seeing the day's optimal solution. They appear only once the
// puzzle is done, so the final % is already locked and neither can
// move the score. v215: Hint appears on ANY completed puzzle
// (today or past); Share stays today-only.
// The optimal comes from the real solver (solveMovesLocal, the same
// findMoves the Daily Puzzle generator uses): the board's fixed
// tiles + the day's original rack, premiums attached, isFirst=false
// (the puzzle validates plays the same way). The recorded
// optimalScore/optimalWord are authoritative — the move whose score
// and main word match them is the 100% solution; the top move is
// the fallback if the solver ever disagrees with the file. Measured
// on the real dictionary: ~0.2-0.9s per puzzle, cached per open, so
// the first Hint tap thinks briefly and later taps are instant.
function puzzleOptimalMove(st) {
  if (!st || !localEngine) return null;
  if (st.optimalMove) return st.optimalMove;
  const board = st.board;
  board.__premiums = st.puzzle.premiums;
  let moves = [];
  try { moves = solveMovesLocal(board, st.puzzle.rack, false, true) || []; } catch { moves = []; }
  let best = null;
  for (const m of moves) { if (m && m.score === st.puzzle.optimalScore && m.mainWord === st.puzzle.optimalWord) { best = m; break; } }
  if (!best) best = moves[0] || null;
  if (best) st.optimalMove = best;
  return best;
}
// v215 (Jeff, Nov 30, 2026): Hint toggles ONLY the gold outline
// on the optimal cells, in place — no renderPuzzleBoard(), so the
// board, rack, bubble and controls are never rebuilt and the view
// cannot shift when Hint is tapped (tapping Hint used to change
// the whole board view on Jeff's phone). The outline lives in
// st.hintCells, so any later re-render (a tile placed, a Recall)
// still restores it from state — this helper is only the
// no-rebuild path. className string edits, not classList: the
// client harness reads className, and a classList add would be
// invisible to it. v216: the class is 'opt-hint', never bare
// 'hint' — the generic .hint text rule (margin 2px 0 8px) matched
// board cells and blew the grid up on Jeff's phone (the rule is
// deleted now, but the name stays retired so it cannot recur).
// The cells come back row-major (r*10+c), the same order
// renderPuzzleBoard appends them.
function puzzleBoardHintSet(on) {
  const st = puzzleBoardState; if (!st) return;
  const set = st.hintCells || new Set();
  const cells = document.querySelectorAll('#puzzleBoard .cell');
  cells.forEach((cell, i) => {
    const key = Math.floor(i / 10) + ',' + (i % 10);
    const want = on && set.has(key);
    const parts = String(cell.className).split(/\s+/).filter(x => x);
    const has = parts.indexOf('opt-hint') !== -1;
    if (want && !has) cell.className = (String(cell.className) + ' opt-hint').trim();
    if (!want && has) cell.className = parts.filter(x => x !== 'opt-hint').join(' ');
  });
}
// v327 (Jeff, Dec 19, 2026): the QUEST Hint button — one per day
// across all quest puzzles, reset at midnight EASTERN (v328 — the
// same day boundary as the Free gate; the v327 local-midnight reset
// is gone). Blue border (.controls button enabled) until used that
// day, grey + unclickable after. The SURE? confirm is armButton
// with penalty '1 per day' — the exact in-game sure-confirm pattern
// (passBtn '-30s', forfeitBtn), so the armed state reads SURE? with
// "1 per day" under it, red, for 3s.
function questHintUsedToday() {
  const s = questState();
  return s.hintDay === easternDateKey(new Date());
}
// v333 (Jeff, Dec 20, 2026): hours until the next Hint, from ms
// until the next 12am Eastern reset — rounded to the nearest hour,
// minimum 1, so the last 30 minutes before midnight still read
// "Next in 1h" instead of the broken-looking "Next in 0h". Pure
// function of ms so the probe can test the clamp directly.
// The reset boundary is the same Eastern midnight msUntilBostonMidnight
// (v142) and the hintDay reset (v328) use.
function questHintHoursToReset(ms) {
  return Math.max(1, Math.round(ms / 3600000));
}
// v333: the Hint button's label — "Next in #h" once the day's Hint
// is used, "Hint" otherwise. Passed as a function to armButton (which
// resolves a function label at each use), so the 3s auto-disarm and
// the confirm path both restore the right label.
function questHintButtonLabel() {
  if (questHintUsedToday()) return 'Next in ' + questHintHoursToReset(msUntilBostonMidnight()) + 'h';
  return 'Hint';
}
function questHintButtonState() {
  const btn = $('puzzleBoardQuestHintBtn'); if (!btn) return;
  const st = puzzleBoardState;
  // v328 (Jeff, Dec 19, 2026): NO Hint button on boss battles —
  // levels 1-9 keep it. The dock is flex:1, so the three remaining
  // buttons stretch to fill it, exactly like the Daily dock.
  if (!st || !st.quest || st.isBoss) { btn.classList.add('hidden'); return; }
  btn.classList.remove('hidden');
  const hitOptimal = st.lastScore != null && st.lastScore >= st.puzzle.optimalScore;
  btn.disabled = questHintUsedToday() || hitOptimal || !!st.bossLost || puzzleCounting;
  // The armed label (SURE? / 1 per day) belongs to armButton — a
  // re-render mid-arm must not clobber it back to 'Hint'.
  if (!armed[btn.id]) {
    btn.textContent = questHintButtonLabel();
    btn.classList.toggle('hint-next', questHintUsedToday());
  }
}
function questHintConfirm() {
  const st = puzzleBoardState; if (!st || !st.quest) return;
  if (questHintUsedToday()) return;
  const mv = puzzleOptimalMove(st);
  if (!mv) return;
  // ONE space only: a random tile the optimal move actually PLACES
  // (not the full word span — fixed board tiles are already visible).
  const spots = (mv.placements || []).filter(p => p && p.row != null && p.col != null);
  const cells = spots.length ? spots : (mv.highlightCells || mv.mainCells || []);
  if (!cells.length) return;
  const pick = cells[Math.floor(Math.random() * cells.length)];
  const key = pick.row != null ? (pick.row + ',' + pick.col) : (pick[0] + ',' + pick[1]);
  st.hintCells = new Set([key]);
  st.questHint = true;
  puzzleBoardHintSet(true);
  const s = questState();
  s.hintDay = easternDateKey(new Date());
  // v332: remember which node and which space, so re-entering this
  // node the same day re-shows the same gold space (openQuestPuzzle
  // restores it; the 100% move clears it, as a live solve does).
  s.hintNode = st.questKey;
  s.hintCell = key;
  questWrite(s);
  questHintButtonState();
  // The hint line must actually SHOW on confirm: a stale live-
  // validation message (e.g. "All tiles must be connected." from a
  // tile placed before the hint) would otherwise outrank it in
  // puzzleUpdateStatusEl. Later placements re-set st.msg normally,
  // so fresh invalid feedback still wins after the confirm.
  st.msg = '';
  puzzleUpdateStatusEl();
}
// v214: Hint highlights the optimal word's cells (the move's
// highlightCells — the full main-word span), and the button becomes
// Reveal. Reveal recalls whatever is on the board, resets the rack
// to the day's original letters, and places the optimal tiles as
// ordinary placed tiles — Recall pulls them back, Shuffle reorders
// around them, and the live validation scores the word exactly as
// if the player had placed it (the locked % never moves: a locked
// play never touches the best score). After Reveal the button reads
// Hide, which recalls the tiles and returns to Hint.
function puzzleBoardHint() {
  const st = puzzleBoardState; if (!st) return;
  if (st.quest) return; // v325: no Hint in Puzzle Quest — the quest
  // Hint is a separate button (puzzleBoardQuestHintBtn) with its
  // own once-a-day confirm (questHintConfirm, v327).
  // Belt-and-braces: the button is hidden until the puzzle is done,
  // so a tap before then is a no-op, like Share's guard.
  // v215: Hint is for ANY completed puzzle — the isToday guard is
  // gone (a past puzzle's window is long over, so timerDone is
  // already true there).
  const hitOptimal = st.lastScore != null && st.lastScore >= st.puzzle.optimalScore;
  if (!st.timerDone && !hitOptimal) return;
  if (st.hintStage === 'revealed') {
    puzzleBoardRecall();
    return;
  }
  // v216: the optimal is already played — Hint stays grey (see
  // renderPuzzleBoard) and a tap does nothing, even if the button
  // state is stale: a past puzzle's lastScore updates without a
  // re-render, so the button can lag one step behind the state.
  if (hitOptimal) return;
  const mv = puzzleOptimalMove(st);
  if (!mv) return;
  if (st.hintStage !== 'hinted') {
    // v217 (Jeff, Nov 30, 2026): Hint recalls whatever is on the
    // board first — exactly what the Recall button does — so the
    // outlines land on an empty board and the rack is restored.
    // No tiles placed: no recall, so the in-place highlight (v215)
    // still rebuilds nothing.
    if (st.placed.length) puzzleBoardRecall();
    st.hintCells = new Set((mv.highlightCells || mv.mainCells || []).map(([r, c]) => r + ',' + c));
    st.hintStage = 'hinted';
    // v215: highlight in place — no renderPuzzleBoard() (see
    // puzzleBoardHintSet). The button label flips to Reveal in
    // place too; renderPuzzleBoard still re-applies it from
    // hintStage on any later re-render.
    puzzleBoardHintSet(true);
    const hintBtn = $('puzzleBoardHintBtn');
    if (hintBtn) hintBtn.textContent = 'Reveal';
    return;
  }
  // Reveal: match the optimal tiles onto the day's original rack
  // FIRST (no state touched until the whole move fits — the same
  // match-then-apply as puzzleRestoreBestMove), then recall the
  // board, reset the rack to the day's original letters, and place
  // the optimal tiles as ordinary placed tiles. findMoves
  // guarantees the letters are a rack subset, so the match cannot
  // fail — the guard is belt-and-braces, and a failure leaves the
  // board exactly as it was.
  const freshRack = st.puzzle.rack.map(ch => ({ ch, used: false }));
  const taken = new Set();
  const placed = [];
  for (const pl of mv.placements) {
    const idx = freshRack.findIndex((t, i) => !taken.has(i) && !t.used && t.ch === pl.letter);
    if (idx === -1) return;
    taken.add(idx);
    placed.push({ row: pl.row, col: pl.col, letter: pl.letter, rackIndex: idx });
  }
  for (const p of st.placed) st.rack[p.rackIndex].used = false;
  st.placed = [];
  st.rack = freshRack;
  st.selected = null; st.msg = '';
  st.hintCells = null;
  for (const p of placed) st.rack[p.rackIndex].used = true;
  st.placed = placed;
  st.hintStage = 'revealed';
  renderPuzzleBoard();
  puzzleLiveValidate();
}
// v197 (Jeff, Nov 25, 2026): the puzzle Shuffle animates exactly
// like the game's — fold in (tiles slide to the rack centre,
// shrinking), then the new order folds out from the centre. The
// game's shuffleBtn handler does this verbatim; the puzzle version
// is local-only (no server shuffle), so the fold wraps the local
// Fisher-Yates instead of the /shuffle round-trip.
let puzzleShuffling = false;
function puzzleBoardShuffle() {
  const st = puzzleBoardState; if (!st || puzzleShuffling || puzzleCounting) return;
  // v198: no shuffling an empty rack (all tiles placed) — the
  // button is disabled then, so this is belt-and-braces.
  if (st.rack.every(t => t.used)) return;
  const rackEl = $('puzzleRack'); if (!rackEl) return;
  // Fold in: every tile slides toward the rack centre, shrinking, so
  // the tiles pass around one another instead of just popping in place.
  const centre = rackEl.getBoundingClientRect().left + rackEl.getBoundingClientRect().width / 2;
  [...rackEl.querySelectorAll('.tile')].forEach(t => {
    const r = t.getBoundingClientRect();
    const dx = centre - (r.left + r.width / 2);
    t.style.transition = 'transform 50ms ease-in, opacity 50ms ease-in';
    t.style.transform = `translateX(${dx}px) scale(0.6)`;
    t.style.opacity = '0.6';
  });
  puzzleShuffling = true;
  setTimeout(() => {
    // Shuffle the rack (local only — no server sync). Resolve each
    // placed tile to its rack tile object BEFORE the shuffle, so
    // rackIndex follows the tile even when letters repeat.
    const placedTiles = st.placed.map(p => ({ p, tile: st.rack[p.rackIndex] }));
    for (let i = st.rack.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [st.rack[i], st.rack[j]] = [st.rack[j], st.rack[i]];
    }
    for (const { p, tile } of placedTiles) p.rackIndex = st.rack.indexOf(tile);
    st.selected = null;
    renderPuzzleBoard();
    // Fold out: new tiles start collapsed at the centre and expand
    // to their new slots, so the new order is revealed by the unfold.
    const newTiles = [...$('puzzleRack').querySelectorAll('.tile')];
    const centre2 = $('puzzleRack').getBoundingClientRect().left + $('puzzleRack').getBoundingClientRect().width / 2;
    newTiles.forEach(t => {
      const r = t.getBoundingClientRect();
      const dx = centre2 - (r.left + r.width / 2);
      t.style.transition = 'none';
      t.style.transform = `translateX(${dx}px) scale(0.6)`;
      t.style.opacity = '0.6';
    });
    requestAnimationFrame(() => requestAnimationFrame(() => {
      newTiles.forEach(t => {
        t.style.transition = 'transform 70ms ease-out, opacity 70ms ease-out';
        t.style.transform = ''; t.style.opacity = '';
      });
      setTimeout(() => newTiles.forEach(t => { t.style.transition = ''; }), 90);
    }));
    puzzleShuffling = false;
  }, 60);
}
// v153: a played puzzle reopens with the best word on the board.
// The stored move ([{row, col, letter}]) is matched back onto the
// rack (each letter takes an unused rack tile); the point bubble
// goes back on the word too. Returns the word's cells (for the
// bubble) or null when there is no stored move that fits. A move
// that does not fit the rack is ignored, never fatal — the rack is
// only touched once the whole move has been matched.
function puzzleRestoreBestMove(st, movesMap) {
  if (!st || !st.played) return null;
  const move = (movesMap || puzzleSolvedMoves())[st.dateKey];
  if (!Array.isArray(move) || !move.length) return null;
  const taken = new Set();
  const placed = [];
  for (const p of move) {
    if (!p || !Number.isInteger(p.row) || !Number.isInteger(p.col) || typeof p.letter !== 'string') return null;
    const idx = st.rack.findIndex((t, i) => !taken.has(i) && !t.used && t.ch === p.letter);
    if (idx === -1) return null;
    taken.add(idx);
    placed.push({ row: p.row, col: p.col, letter: p.letter, rackIndex: idx });
  }
  if (!placed.length) return null;
  for (const p of placed) st.rack[p.rackIndex].used = true;
  st.placed = placed;
  const sameRow = placed.every(p => p.row === placed[0].row);
  const sorted = placed.slice().sort((a, b) => sameRow ? a.col - b.col : a.row - b.row);
  return sorted.map(p => [p.row, p.col]);
}
async function openDailyPuzzle(dateKey) {
  puzzleClearEntryCountdown();
  show('puzzleBoardScreen');
  // v326: the board title is shared with Quest — a daily open
  // clears the quest screen mode (forest, pill slot, boss row).
  // v330: also clears the World 2 winter background + Yeti foe.
  const scr = $('puzzleBoardScreen');
  if (scr) scr.classList.remove('quest-mode', 'quest-level', 'quest-boss', 'quest-world2');
  const status = $('puzzleBoardStatus');
  // v150: while loading, the status shows the start-of-game default
  // (the status line only ever says one of the four puzzle messages).
  if (status) { status.textContent = 'Find the best move.'; status.className = 'status puzzle-status'; }
  const [all, words] = await Promise.all([loadDailyPuzzles(), ensureLocalWords()]);
  // v195: no dateKey = today's puzzle (the entry dailyPuzzleEntry
  // picks — today, or the latest in the file when today has none).
  // A dateKey opens a past puzzle from the log, which is practice:
  // no timer, no Share, no recording.
  const entry = dateKey ? (all && all[dateKey] ? { dateKey, puzzle: all[dateKey] } : null) : dailyPuzzleEntry(all);
  if (!entry || !words || !localEngine) {
    puzzleBoardState = null;
    if (status) { status.textContent = !entry ? 'No puzzle loaded yet — check your connection and try again.' : 'Words still loading — check your connection and try again.'; status.className = 'status puzzle-status'; }
    return;
  }
  const dateEl = $('puzzleBoardDate');
  if (dateEl) {
    const [y, m, d] = entry.dateKey.split('-').map(Number);
    dateEl.textContent = new Date(y, m - 1, d, 12).toLocaleDateString(undefined, { weekday: 'long', month: 'long', day: 'numeric' });
  }
  // v325: the board title is shared with Quest — a daily open
  // restores it (openQuestPuzzle sets its own title).
  const boardTitle = document.querySelector('#puzzleBoardScreen .puzzle-board-title');
  if (boardTitle) boardTitle.textContent = 'Daily Puzzle';
  const played = puzzleSolvedDates().has(entry.dateKey);
  const isToday = !dateKey;
  puzzleBoardState = {
    entry, dateKey: entry.dateKey, puzzle: entry.puzzle, board: puzzleBoardBase(entry),
    rack: entry.puzzle.rack.map(ch => ({ ch, used: false })),
    placed: [], selected: null, played, msg: '',
    lastPct: null, lastScore: null, bubble: null,
    bestScore: null, isToday, timerDone: !isToday, lockedPct: null,
    // v214: Hint/Reveal review state — hintStage null | 'hinted' |
    // 'revealed', hintCells the highlighted optimal cells (a Set of
    // "r,c"), optimalMove the solver's optimal move, cached per open.
    hintStage: null, hintCells: null, optimalMove: null,
    // v329: same field as quest opens (unused for Daily — the
    // Advance label is quest-only) so the state shape is uniform.
    solvedThisAttempt: false,
  };
  // v195: today's puzzle runs the 2-minute timed window from its
  // first open (wall-clock — the start is persisted, so leaving or
  // closing never pauses it). A window that already ran out locks
  // the score the moment the puzzle opens.
  // v197: on FIRST entry (no valid word recorded for today yet) the
  // window starts when the board populates after the 5s countdown,
  // not at open — so the start is recorded in endPuzzleEntryCountdown,
  // not here. "First entry" means the entry IS today: when today
  // has no puzzle the entry falls back to the latest past one, and
  // that is a review, not a first entry — no countdown.
  const firstEntry = isToday && !played && entry.dateKey === localDateKey(new Date());
  if (isToday) {
    if (!firstEntry) puzzleTimerStartMs(entry.dateKey);
    // v196: the day may already be 100% — the optimal was hit on
    // another device and merged — so the clock stops on open, not
    // just when this device's own window runs out.
    if (puzzleTimerRemainingMs(entry.dateKey) <= 0 || puzzleBestPct(entry.dateKey, entry.puzzle.optimalScore) === 100) {
      puzzleBoardState.timerDone = true;
      const pct = puzzleBestPct(entry.dateKey, entry.puzzle.optimalScore);
      puzzleBoardState.lockedPct = pct == null ? 0 : pct;
    }
  }
  // v191: a played puzzle reopens with the best word on the board
  // and the bar at the best % (not 100% unless the best IS the
  // optimal). The status reads "That's it!" only when the best
  // word hit the optimal (puzzleUpdateStatusEl reads lastScore).
  let bestCells = null;
  if (played) {
    const best = puzzleBestScores()[entry.dateKey];
    // A pre-v191 solve has no recorded best — it solved at the
    // optimal or better, so the bar and bubble read the optimal.
    puzzleBoardState.bestScore = best != null ? best : entry.puzzle.optimalScore;
    puzzleBoardState.lastScore = puzzleBoardState.bestScore;
    puzzleBoardState.lastPct = puzzleBestPct(entry.dateKey, entry.puzzle.optimalScore);
    bestCells = puzzleRestoreBestMove(puzzleBoardState);
  }
  // v197: first entry — hide the board before the first render so
  // nothing flashes populated before the countdown blanks it.
  if (firstEntry && !puzzleBoardState.timerDone) { puzzleCounting = true; $('puzzleBoardScreen').classList.add('counting'); }
  renderPuzzleBoard();
  if (bestCells) puzzleShowBubble(puzzleBoardState.bestScore, bestCells);
  // v195: start the 1s timer tick while today's window is running.
  // A past puzzle has no timer; an already-expired window locks on
  // open (above) and needs no tick. v197: a first entry starts its
  // tick when the board populates (endPuzzleEntryCountdown), not here.
  if (isToday && !puzzleBoardState.timerDone && !firstEntry) puzzleStartTimerInterval();
  else puzzleClearTimerInterval();
  // v197: first entry gets the game's 5s countdown — the board
  // populates (and the 2:00 timer starts) when it ends.
  if (firstEntry && !puzzleBoardState.timerDone) startPuzzleEntryCountdown();
  // The played-state sync runs in the background (v148): it was
  // already warmed by the preload, and blocking the board on a fresh
  // fetch is what made the first tap wait. If the sync finds the
  // server disagrees with the local played state (played on another
  // device), show the server's state in place.
  puzzleSyncFromServer().then(ok => {
    if (!ok || !puzzleBoardState || puzzleBoardState.dateKey !== entry.dateKey) return;
    const nowPlayed = puzzleSolvedDates().has(entry.dateKey);
    if (nowPlayed !== puzzleBoardState.played) {
      puzzleBoardState.played = nowPlayed;
      if (nowPlayed) {
        const best = puzzleBestScores()[entry.dateKey];
        puzzleBoardState.bestScore = best != null ? best : entry.puzzle.optimalScore;
        puzzleBoardState.lastScore = puzzleBoardState.bestScore;
        puzzleBoardState.lastPct = puzzleBestPct(entry.dateKey, entry.puzzle.optimalScore);
        // v153: the move came down with the sync — put the word on
        // the board (and its bubble) instead of an empty board.
        const cells = puzzleRestoreBestMove(puzzleBoardState);
        renderPuzzleBoard();
        if (cells) puzzleShowBubble(puzzleBoardState.bestScore, cells);
      } else {
        puzzleBoardState.msg = '';
        puzzleBoardState.lastPct = null;
        renderPuzzleBoard();
      }
      renderHomeHeader();
    }
    // v196: the sync may have brought down a 100% best from another
    // device — lock the local timer too instead of letting it tick
    // until this device's own window expires.
    if (puzzleBoardState.isToday && !puzzleBoardState.timerDone && puzzleBestPct(entry.dateKey, entry.puzzle.optimalScore) === 100) puzzleLockTimer();
  }).catch(() => {});
}
function closeDailyPuzzle() { puzzleClearTimerInterval(); puzzleClearEntryCountdown(); show('homeScreen'); }
// v195: the past-puzzle log. After today is solved, the Daily Puzzle
// button opens this list instead of today's board: every puzzle in
// the file up to today, newest first (today at the top), each with
// its recorded score. Tapping one opens it to continue playing.
// v196: 7 rows at a time, then Load more (the exact Game History
// buttons), and each row carries a mini pre-solution board right of
// the % — the starting board for that date, drawn from the puzzle
// file (no new storage).
let puzzleLogShown = 7;
let puzzleLogKeys = [];
function puzzleMiniBoardEl(puzzle) {
  const wrap = document.createElement('div');
  wrap.className = 'puzzle-log-mini';
  // v197: the 64px grid sits inside the 72px bordered box with 3px
  // of padding — the rounded border no longer clips the corner
  // premium squares (the grid is entirely inside the outline).
  const grid = document.createElement('div');
  grid.className = 'puzzle-log-mini-grid';
  const base = puzzleBoardBase({ puzzle });
  for (let r = 0; r < 10; r++) for (let c = 0; c < 10; c++) {
    const cell = document.createElement('div');
    const prem = puzzle.premiums[`${r},${c}`];
    const fixed = base[r][c];
    cell.className = 'cell' + (prem ? ' ' + prem : '') + (fixed ? ' fixed-tile' : '');
    cell.textContent = fixed ? '' : (prem || '');
    if (fixed) { const t = document.createElement('div'); t.className = 'tile'; t.innerHTML = tileSVG(fixed, false, false, 'mini'); cell.appendChild(t); }
    grid.appendChild(cell);
  }
  wrap.appendChild(grid);
  return wrap;
}
async function openPuzzleLog() {
  puzzleLogShown = 7;
  show('puzzleLogScreen');
  // v231 item 10b: the fixed bottom back button's height drives the
  // fade mask + bottom padding (same as the Dictionary list).
  const pill = $('puzzleLogBackBtn');
  if (pill) $('puzzleLogScreen').style.setProperty('--dict-pill-h', pill.offsetHeight + 'px');
  renderPuzzleLog();
}
async function renderPuzzleLog() {
  const list = $('puzzleLogList'); if (!list) return;
  const all = await loadDailyPuzzles();
  list.innerHTML = '';
  if (!all) { list.textContent = 'No puzzles loaded yet — check your connection and try again.'; return; }
  const today = localDateKey(new Date());
  // v198: never show a puzzle from before the user had an account —
  // the log starts on the account-creation date (me.createdAt, from
  // /api/me via publicUser). Puzzle keys are LOCAL dates, so the
  // creation day is the user's local date at signup: a UTC slice
  // would hide a valid evening-signup day west of UTC (signed up
  // Nov 21 7pm EST reads as Nov 22 UTC) and show a pre-account day
  // east of it. No me/createdAt (shouldn't happen — the log needs a
  // sign-in) falls back to showing everything.
  const createdRaw = (me && me.createdAt) ? String(me.createdAt) : null;
  const createdKey = createdRaw ? localDateKey(new Date(createdRaw)) : null;
  puzzleLogKeys = Object.keys(all).filter(k => k <= today && (!createdKey || k >= createdKey)).sort().reverse();
  for (const key of puzzleLogKeys.slice(0, puzzleLogShown)) {
    const row = document.createElement('button');
    row.className = 'puzzle-log-row';
    const pct = puzzleBestPct(key, all[key].optimalScore);
    const [y, m, d] = key.split('-').map(Number);
    // v197: two-line day/date — full weekday bold on top, abbreviated
    // date below in regular weight. Today's row is just "Today", no
    // date line. No chevron: the mini board is the rightmost element.
    const label = document.createElement('span'); label.className = 'puzzle-log-date';
    const dow = document.createElement('span'); dow.className = 'puzzle-log-dow';
    dow.textContent = key === today ? 'Today' : new Date(y, m - 1, d, 12).toLocaleDateString(undefined, { weekday: 'long' });
    label.appendChild(dow);
    if (key !== today) {
      const day = document.createElement('span'); day.className = 'puzzle-log-day';
      day.textContent = new Date(y, m - 1, d, 12).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
      label.appendChild(day);
    }
    const score = document.createElement('span'); score.className = 'puzzle-log-pct'; score.textContent = (pct == null ? 0 : pct) + '%';
    // v198: an unplayed day reads 0% in the same grey as the
    // month/date line, not the blue of a played score.
    if (pct == null) score.classList.add('unplayed');
    const mini = puzzleMiniBoardEl(all[key]);
    row.appendChild(label); row.appendChild(score); row.appendChild(mini);
    // Today is the top row and opens today's puzzle (timer + Share);
    // any other row opens that past puzzle as practice.
    row.onclick = key === today ? () => openDailyPuzzle() : () => openDailyPuzzle(key);
    list.appendChild(row);
  }
  // v231 item 10b: endless scroll — if the page is still short (or
  // the user is still near the bottom) after this batch, show the
  // next 7 at once, so the whole log is reachable with no tapping.
  if (puzzleLogShown < puzzleLogKeys.length
      && (window.innerHeight + window.scrollY) >= (document.documentElement.scrollHeight - 400)) {
    puzzleLogShown += 7;
    renderPuzzleLog();
  }
}
// v191: Share opens the Messages app with the day's best
// percentage — "I scored ___% on the Duello Daily Puzzle!" —
// plus a link that opens the puzzle in the app (the ?puzzle link
// v195: Share shows only once the timed window is over or the
// optimal word has landed (today's puzzle only), so the guard here
// is belt-and-braces — the button is hidden before that.
// v192: the message text is exactly the sentence; the puzzle link
// rides on its own line below it, still tappable — the deep link
// is not dropped.
// v248 (Jeff, Dec 4, 2026): native Apple share sheet — navigator.share
// opens UIActivityViewController in the Capacitor webview, so the text
// is retained across destinations (Messages, Mail, AirDrop, Drive...).
// The old sms: jump opened ONLY Messages and lost the text elsewhere.
// Fallback: no navigator.share, or a non-cancel failure, falls back
// to the sms: jump so sharing never breaks. A user dismissal
// (AbortError) is not a failure — do nothing, don't open Messages.
function shareText(msg) {
  // v250 (Jeff, Dec 4, 2026 — fallback per his Dec 4 clarification):
  // pass the link as a separate `url` alongside the text, so iOS
  // renders a link preview (from the URL's og:image) at the top of
  // the share sheet instead of the generic "A" text icon. Which
  // image the preview shows is set by the URL's og:image: ?puzzle=
  // and ?invite= serve the app icon (/assets/app-icon.png), while
  // ?friend= serves the sender's share-card image
  // (/api/share-card/<user>.png) — so the profile share's preview
  // shows the share card (and the sent message keeps the card exactly
  // as before), and puzzle + invite previews show the app icon.
  // v251: strip the trailing URL out of the TEXT for navigator.share
  // — Messages generates one preview for the URL in the text AND one
  // for the `url` item, giving two identical cards. The sms: fallback
  // keeps the FULL original message (URL inline) since sms: has no
  // separate url field.
  let url = null;
  const m = String(msg).match(/https?:\/\/\S+$/);
  if (m) url = m[0];
  const text = url ? String(msg).slice(0, m.index).trimEnd() : String(msg);
  try {
    if (navigator.share) {
      navigator.share(url ? { text, url } : { text: msg }).catch((e) => {
        if (e && e.name === 'AbortError') return; // user dismissed the sheet
        window.location.href = 'sms:?&body=' + encodeURIComponent(msg);
      });
      return;
    }
  } catch {}
  window.location.href = 'sms:?&body=' + encodeURIComponent(msg);
}
function puzzleBoardShare() {
  const st = puzzleBoardState; if (!st || !st.played || !st.isToday) return;
  // v195: Share is gated — the timed window must be over, or the
  // optimal word must have landed. The % is the locked/posted score.
  const hitOptimal = st.lastScore != null && st.lastScore >= st.puzzle.optimalScore;
  if (!st.timerDone && !hitOptimal) return;
  const pct = puzzleBestPct(st.dateKey, st.puzzle.optimalScore);
  if (pct == null) return;
  const msg = 'I scored ' + pct + '% on the Duello Daily Puzzle!\nhttps://duellogame.com/?puzzle=today';
  shareText(msg);
}
// v187: the profile share card — the image behind a ?friend= link.
// The client renders the sender's own profile card (circular photo,
// name, @handle, Elo and Global Rank, no X) to a 1200x630 canvas
// and uploads the PNG, so the preview is always current. Best
// effort: a failed render or upload still shares the text, and the
// server falls back to the app icon for the preview image. The
// card matches the person modal (dark #262a33 card, 2px #e8ecf1
// border, cyan Arial numbers) at ~2.8x scale.
// v265 (Jeff, Dec 8, 2026): same centering fix as silhouetteSVG —
// the whole bust moves up by r/24 (the SVG's 0.5/24 of its
// diameter), so the head sits at the same height as the corrected
// DOM icon. Size, colour and circle unchanged.
function drawShareCardSilhouette(ctx, cx, cy, r) {
  const dy = r / 24;
  ctx.save();
  ctx.beginPath(); ctx.arc(cx, cy, r, 0, Math.PI * 2); ctx.closePath();
  ctx.fillStyle = '#3a3f4b'; ctx.fill();
  ctx.clip();
  ctx.fillStyle = '#b3b2b1';
  ctx.beginPath(); ctx.arc(cx, cy - r * 0.25 - dy, r * 0.42, 0, Math.PI * 2); ctx.fill();
  ctx.beginPath(); ctx.moveTo(cx - r * 0.85, cy + r - dy); ctx.quadraticCurveTo(cx - r * 0.85, cy + r * 0.15 - dy, cx, cy + r * 0.15 - dy); ctx.quadraticCurveTo(cx + r * 0.85, cy + r * 0.15 - dy, cx + r * 0.85, cy + r - dy); ctx.closePath(); ctx.fill();
  ctx.restore();
  ctx.beginPath(); ctx.arc(cx, cy, r, 0, Math.PI * 2); ctx.lineWidth = 5; ctx.strokeStyle = '#03eaff'; ctx.stroke();
}
function drawShareCardStat(ctx, label, value, cx, y) {
  ctx.font = '400 40px Comfortaa, sans-serif';
  const lw = ctx.measureText(label + ' ').width;
  ctx.font = '800 40px Arial, Helvetica, sans-serif';
  const vw = ctx.measureText(value).width;
  const x = cx - (lw + vw) / 2;
  ctx.textAlign = 'left'; ctx.textBaseline = 'middle';
  ctx.font = '400 40px Comfortaa, sans-serif'; ctx.fillStyle = '#b3b2b1';
  ctx.fillText(label + ' ', x, y);
  ctx.font = '800 40px Arial, Helvetica, sans-serif'; ctx.fillStyle = '#03eaff';
  ctx.fillText(value, x + lw, y);
}
async function myGlobalRank() {
  try {
    if (typeof rankCache !== 'undefined' && rankCache && rankCache.get(me.username) != null) return rankCache.get(me.username);
    // v201: the rank fetch is one leg of the share-card render —
    // a hung request used to stall the whole share (api() has no
    // timeout), so give it 3s and fall back to the cached rank / '—'.
    const d = await Promise.race([
      api('/api/users/rank?username=' + encodeURIComponent(me.username)),
      new Promise((resolve) => setTimeout(() => resolve(null), 3000)),
    ]);
    if (d && d.rank != null) { try { setRank(me.username, d.rank); } catch {} return d.rank; }
  } catch {}
  try { if (typeof persistedRankCache !== 'undefined' && persistedRankCache && persistedRankCache.get(me.username) != null) return persistedRankCache.get(me.username); } catch {}
  return null;
}
async function drawShareCardCanvas() {
  try {
    if (!me) return null;
    const cv = document.createElement('canvas');
    cv.width = 1200; cv.height = 630;
    const ctx = cv.getContext('2d');
    if (!ctx) return null;
    ctx.fillStyle = '#1a1d24'; ctx.fillRect(0, 0, 1200, 630);
    const card = { x: 150, y: 30, w: 900, h: 570, r: 44 };
    ctx.beginPath();
    ctx.moveTo(card.x + card.r, card.y);
    ctx.lineTo(card.x + card.w - card.r, card.y);
    ctx.arcTo(card.x + card.w, card.y, card.x + card.w, card.y + card.r, card.r);
    ctx.lineTo(card.x + card.w, card.y + card.h - card.r);
    ctx.arcTo(card.x + card.w, card.y + card.h, card.x + card.w - card.r, card.y + card.h, card.r);
    ctx.lineTo(card.x + card.r, card.y + card.h);
    ctx.arcTo(card.x, card.y + card.h, card.x, card.y + card.h - card.r, card.r);
    ctx.lineTo(card.x, card.y + card.r);
    ctx.arcTo(card.x, card.y, card.x + card.r, card.y, card.r);
    ctx.closePath();
    // v264 (Jeff, Dec 8, 2026): same treatment as the picked profile
    // modal rendering — vertical grey gradient (lighter top, darker
    // bottom) + soft cyan radial glow behind the avatar, plus the
    // matching outer glow. Layout, text and dimensions unchanged.
    ctx.save();
    ctx.shadowColor = 'rgba(3,234,255,0.18)'; ctx.shadowBlur = 60;
    ctx.fillStyle = '#262a33'; ctx.fill();
    ctx.restore();
    ctx.save();
    ctx.clip();
    const bgGrad = ctx.createLinearGradient(0, card.y, 0, card.y + card.h);
    bgGrad.addColorStop(0, '#2e3340');
    bgGrad.addColorStop(0.55, '#262a33');
    bgGrad.addColorStop(1, '#20242d');
    ctx.fillStyle = bgGrad;
    ctx.fillRect(card.x, card.y, card.w, card.h);
    // Radial glow, elliptical: 39% of card width / 23% of card height
    // around the avatar centre (600,195), matching the modal's
    // 78%x46% ellipse at 50% 20%. Canvas gradients are circular, so
    // scale the context to stretch it into the ellipse.
    ctx.save();
    ctx.translate(600, 195);
    ctx.scale(351 / 131, 1);
    const glow = ctx.createRadialGradient(0, 0, 0, 0, 0, 131);
    glow.addColorStop(0, 'rgba(3,234,255,0.22)');
    glow.addColorStop(0.46, 'rgba(3,234,255,0.06)');
    glow.addColorStop(0.72, 'rgba(3,234,255,0)');
    ctx.fillStyle = glow;
    ctx.fillRect(-131, -131, 262, 262);
    ctx.restore();
    ctx.restore();
    ctx.lineWidth = 4; ctx.strokeStyle = '#e8ecf1'; ctx.stroke();
    const photo = usablePhoto(me) ? me.photoData : null;
    if (photo) {
      // v201: a stalled decode used to hang the whole share (no
      // timeout on this promise) — 3s, then the silhouette.
      const img = await Promise.race([
        new Promise((resolve) => { const im = new Image(); im.onload = () => resolve(im); im.onerror = () => resolve(null); im.src = photo; }),
        new Promise((resolve) => setTimeout(() => resolve(null), 3000)),
      ]);
      if (img) {
        ctx.save();
        ctx.beginPath(); ctx.arc(600, 195, 85, 0, Math.PI * 2); ctx.closePath(); ctx.clip();
        ctx.drawImage(img, 515, 110, 170, 170);
        ctx.restore();
      } else drawShareCardSilhouette(ctx, 600, 195, 85);
    } else drawShareCardSilhouette(ctx, 600, 195, 85);
    const name = [me.firstName, me.lastName].filter(Boolean).join(' ') || me.username;
    ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    ctx.fillStyle = '#e8ecf1'; ctx.font = '800 58px Comfortaa, sans-serif';
    const nameW = ctx.measureText(name).width;
    // v316 (Jeff, Dec 17, 2026): center the name+gem GROUP, not the
    // name alone — the gem hangs 5px after the name's right edge, so
    // the group sat ~27.5px right of center (like the profile tab
    // centers the group). Shift the name left by half the gem's
    // visible width + gap. No gem (non-Pro): no shift.
    const gemVisibleW = (55 - 13) * (45.3 / 38);
    const nameCx = me.pro ? 600 - (gemVisibleW + 5) / 2 : 600;
    ctx.fillText(name, nameCx, 330);
    if (me.pro) {
      // v313: the black diamond gem on the rendered share image —
      // moved from the @handle line to the end of the NAME line
      // (Jeff, Dec 14, 2026: badge after the name, not the
      // username, everywhere). The gem (Jeff, Dec 16, 2026: the
      // black gem with gold outline replaces the crown tile
      // everywhere) is drawn in the same 68-unit path space as the
      // DOM badge, scaled so the VISIBLE gem (38 units tall) is
      // the 45.3px cap height (0.781*58), bottom on the baseline,
      // 5px after the name — like the DOM badges (v314). No PRO
      // text. The card re-renders on every share tap, so a Pro
      // change flows into the next shared card.
      // v314 (Jeff, Dec 16, 2026): the drawn gem itself is
      // cap-height now, bottom on the baseline — the old code
      // scaled the whole 68-unit box to the 45.3px cap height, so
      // the visible gem (only 38 of those 68 units) rendered
      // 25.3px tall, barely over half the cap height. Scale by
      // the VISIBLE height instead (45.3/38) and anchor the gem's
      // visible bounds (x 13–55, y 16–54) to the cap band: the
      // visible left edge 5px after the name, the visible bottom
      // on the baseline. Canvas textBaseline 'middle' at y=330
      // puts the baseline 0.3235em below 330 (Comfortaa ascent
      // 881, descent -234), i.e. at 348.8. The stroke stays 2
      // path units — it scales with the gem, so its proportion to
      // the visible gem is unchanged from the DOM badge.
      // v316: the gem hangs off nameCx (the group-centered name),
      // not the canvas center — see the nameCx computation above.
      const cs = 45.3, gs = cs / 38;
      const cx0 = nameCx + nameW / 2 + 5 - gs * 13, cy0 = 330 + 0.3235 * 58 - gs * 54;
      ctx.save();
      ctx.translate(cx0, cy0);
      ctx.scale(gs, gs);
      ctx.fillStyle = '#000';
      ctx.strokeStyle = '#ffd166'; ctx.lineWidth = 2; ctx.lineJoin = 'round';
      ctx.fill(new Path2D('M20 16 L48 16 L55 28 L34 54 L13 28 Z'));
      ctx.stroke(new Path2D('M20 16 L48 16 L55 28 L34 54 L13 28 Z'));
      ctx.beginPath();
      ctx.moveTo(26, 30); ctx.lineTo(20, 16);
      ctx.moveTo(42, 30); ctx.lineTo(48, 16);
      ctx.moveTo(26, 30); ctx.lineTo(42, 30);
      ctx.moveTo(13, 28); ctx.lineTo(26, 30);
      ctx.moveTo(42, 30); ctx.lineTo(55, 28);
      ctx.moveTo(26, 30); ctx.lineTo(34, 54);
      ctx.moveTo(42, 30); ctx.lineTo(34, 54);
      ctx.stroke();
      ctx.restore();
    }
    ctx.fillStyle = '#b3b2b1'; ctx.font = '400 38px Comfortaa, sans-serif';
    ctx.fillText('@' + me.username, 600, 388);
    const elo = (typeof localElo === 'function' ? localElo() : me.elo);
    const rank = await myGlobalRank();
    drawShareCardStat(ctx, 'Elo', String(elo), 600, 462);
    drawShareCardStat(ctx, 'Global Rank', rank == null ? '—' : String(rank), 600, 520);
    return cv;
  } catch { return null; }
}
async function uploadShareCard() {
  try {
    const cv = await drawShareCardCanvas();
    if (!cv || typeof cv.toBlob !== 'function') return false;
    const blob = await new Promise((resolve) => { try { cv.toBlob(resolve, 'image/png'); } catch { resolve(null); } });
    if (!blob) return false;
    await api('/api/share-card', { method: 'POST', headers: { 'Content-Type': 'image/png' }, body: blob });
    return true;
  } catch { return false; }
}
// v187: the share icon on the Profile tab. The card is rendered
// and uploaded first so the preview in the message shows the
// sender's current Elo and rank; the text goes out either way.
// v201: the sheet opens AT ONCE and the upload runs in the
// background — awaiting it first (rank fetch + canvas + ~400KB PNG
// POST, no timeout anywhere) left the button dead for seconds on a
// slow connection, with no haptic and no spinner, so it read as
// broken; a hung fetch could block it entirely. The upload still
// usually lands before the recipient's phone fetches the preview
// (the sender has to pick a recipient and hit send first), and a
// slow/failed upload falls back to the previous card or the app
// icon, as the v187 comment already accepts.
async function shareProfileCard() {
  if (!me) return;
  hapticLight();
  uploadShareCard();
  const msg = 'Let\'s be friends on Duello!⚔️ https://duellogame.com/?friend=' + encodeURIComponent(me.username);
  // v200 pattern: the sms: jump backgrounds the app at once and can
  // swallow the haptic bridge call — give the buzz a beat first.
  setTimeout(() => { shareText(msg); }, 80);
}
$('profileShareBtn').onclick = shareProfileCard;
// v293 (Jeff, Dec 14, 2026): Back restores the exact scroll
// position. show() saves every screen's window scrollY on
// leaving; a back navigation (goBackTo) restores the saved
// position for the screen you return to, and every other
// navigation opens at the top (the v124 tab rule). The restore
// runs on the next animation frame, so screens whose content
// renders just after show() have their height back before the
// scroll lands — a synchronous scrollTo would clamp to 0 while
// the content is still short.
let currentScreenId = null;
const screenScrollTops = {};
let restoreScrollOnShow = false;
function goBackTo(id) { restoreScrollOnShow = true; show(id); }
// v314 (Jeff, Dec 16, 2026): the scroll-freeze backstop. The v306
// lock is a holder set, and navigation (show/goHome/tab taps/game
// entry) never touched it — so abandoning a word-list review for a
// game (a challenge accepted while the review was open, or a live
// game auto-opened under it) stranded the tenLetterModal holder
// forever: body stayed position:fixed and EVERY screen froze with
// no modal visible. The one intentional exception is the word-list
// modal, which keeps its holder through a review it returns to
// (v299/v306) — while a review is active with a return modal, that
// holder stays. Every other hidden modal holding the lock is a
// leak: release it here, on every navigation, so a frozen page can
// never survive past the next screen change. A modal that IS on
// screen keeps its lock — this only ever releases holders whose
// modal is hidden. Releasing a holder that isn't held is a no-op.
// v325 fix (found in headless smoke): these two MUST live above
// releaseStaleScrollLocks/show — the boot IIFE calls show('authScreen')
// synchronously during the first script evaluation (no token), while
// the v306 const sat at line ~12348, AFTER the boot IIFE. show() ->
// releaseStaleScrollLocks() -> unlockBodyScroll() then read the const
// in its temporal dead zone, threw, and show() aborted before any
// screen appeared — a fresh signed-out load showed no screen at all.
// Signed-in boots never hit it (their show() runs post-eval, after
// an await). Pure move, zero behaviour change once initialised.
const bodyScrollLockHolders = new Set();
let bodyScrollLockY = 0;
function releaseStaleScrollLocks() {
  ['personModal', 'challengeModal', 'tenLetterModal', 'perfChartModal', 'cropModal', 'signOutModal', 'deleteModal'].forEach((id) => {
    // v316: only keep the tenLetterModal lock while still ON the
    // review (currentScreenId is already the navigation target here)
    // — a review abandoned for another screen must release it, or
    // the holder stays stranded with the modal hidden and the whole
    // app stays frozen.
    if (id === 'tenLetterModal' && reviewMode && reviewReturnModal && currentScreenId === 'gameScreen') return;
    const el = $(id);
    if (el && el.classList.contains('hidden')) unlockBodyScroll(id);
  });
  // v319: the review Pro overlay is not an element id (its holder
  // is 'proOverlay'), so the list above can't cover it — but any
  // navigation means leaving the review, so close it here too.
  // The overlay's own close paths (Back, backdrop, Go Pro,
  // challenge accept) run first; this is the backstop for any
  // other navigation while it is open.
  if (proOverlayOpen) closeProOverlay();
}
function show(id) {
  // v293: save the leaving screen's scroll position BEFORE the
  // toggle — hiding it shrinks the document and the browser
  // clamps scrollY, so reading it after would lose the position.
  if (currentScreenId && currentScreenId !== id) { try { screenScrollTops[currentScreenId] = window.scrollY || 0; } catch {} }
  currentScreenId = id;
  // v317 (audit, Jeff: "scroll still got broken in 258"): a review
  // abandoned by navigating away left reviewMode true (and
  // reviewReturnModal set), so maybeOpenActiveHumanGame's
  // reviewMode guard refused to auto-open a live accepted game
  // forever — until the user tapped Home or started a game. Clear
  // the review state on any navigation away from the board. (v319:
  // the Pro banners used to be exempt — the review's Optimal gate
  // navigated to them and back — but the gate is an overlay now,
  // so no navigation to profileProScreen ever happens with a
  // review open and the exemption is gone.)
  // The clear fires on reviewMode alone, not only when a return
  // modal is set — a review entered from Game History has
  // reviewReturnModal null and would otherwise stay stuck the same
  // way. exitReviewToOrigin already clears before its own show()
  // calls, so this never fires on a deliberate review exit.
  if (id !== 'gameScreen' && reviewMode) {
    reviewMode = false; reviewReturnModal = null; reviewOptimalGate = null; unlockBodyScroll('tenLetterModal');
  }
  releaseStaleScrollLocks(); // v314: never leave a stale holder behind on navigation
  // Leaving the board closes the live game stream (a new game opens
  // its own in enterGameScreen); the stat window is an overlay on
  // the game screen, so it never closes the stream.
  if (id !== 'gameScreen') closeGameStream();
  // Leaving a matchmaking screen abandons it: a searching timer
  // must never start a game after the user walked away (tab tap,
  // back navigation) — the timer checks its flag, and show()
  // clears it on any navigation away.
  if (id !== 'searchingScreen') cancelSearch();
  // v142: puzzleBoardScreen is a full screen like gameScreen — it hides
  // the tab bar (it has its own Exit button) and is not a menu screen.
  ['homeScreen', 'botScreen', 'friendsScreen', 'profileScreen', 'profileEditScreen', 'pastGamesScreen', 'authScreen', 'gameScreen', 'searchingScreen', 'puzzleBoardScreen', 'questMapScreen', 'puzzleLogScreen', 'profileFieldScreen', 'profilePhotoScreen', 'profilePasswordScreen', 'profileProScreen', 'profilePrivacyScreen', 'profileRulesScreen', 'profileDictionaryScreen', 'profileDictionaryListScreen', 'profilePushScreen', 'playedWordsScreen', 'uniqueWordsScreen'].forEach(s => { const el = $(s); if (el) el.classList.toggle('hidden', s !== id); });
  // v232: botScreen, pastGamesScreen and puzzleLogScreen hide the
  // tab-bar dock like the Dictionary screens — each has its own
  // fixed bottom Back pill + fade as the way back, and the pill
  // used to sit on top of the dock.
  const isMenu = ['homeScreen', 'friendsScreen', 'profileScreen', 'profileEditScreen'].includes(id);
  // Warm the offline engine when the bot screen opens (v107): the
  // dictionary + solver index build used to run on the first bot tap,
  // so the game took a few seconds to open. Warming here — while the
  // user is still choosing a bot — makes the tap instant. Fire and
  // forget: ensureLocalWords is idempotent and the tap awaits it if
  // it is still in flight.
  if (id === 'botScreen') { try { ensureLocalWords(); } catch {}
    // v231 item 13: the fixed bottom back button's height drives
    // the fade mask + bottom padding (same as the Dictionary list).
    const botPill = $('botBackBtn');
    if (botPill) $('botScreen').style.setProperty('--dict-pill-h', botPill.offsetHeight + 'px');
  }
  // v145: no textured background on the game screen — the dot grid
  // hides while the board is open and comes back everywhere else.
  // v145: hide the dot texture on the game screen. v148: same on the
  // Daily Puzzle screen — the puzzle is a board too, and the dots
  // have no business behind it either.
  try { document.body.classList.toggle('game-open', id === 'gameScreen' || id === 'puzzleBoardScreen' || id === 'questMapScreen'); } catch {}
  const tb = $('tabBar'); if (tb) tb.classList.toggle('hidden', !isMenu);
  // v187: the Challenge via Text button lives only on the Friends
  // leaderboard — hide it (and its mask) on every other screen.
  // v191: the fade is gone (Jeff: don't fade the texture around
  // the button) — the textured mask covers the fade band too.
  const ctOn = id === 'friendsScreen' && lbScope === 'friends';
  const ctb = $('challengeTextBtn'); if (ctb) ctb.classList.toggle('hidden', !ctOn);
  const ctm = $('ctMask'); if (ctm) ctm.classList.toggle('hidden', !ctOn);
  document.querySelectorAll('.tab-btn').forEach(b => b.classList.remove('active'));
  if ((id === 'homeScreen' || id === 'botScreen') && $('tabHome')) $('tabHome').classList.add('active');
  if (id === 'friendsScreen' && $('tabFriends')) $('tabFriends').classList.add('active');
  if ((id === 'profileScreen' || id === 'profileEditScreen' || id === 'pastGamesScreen') && $('tabProfile')) $('tabProfile').classList.add('active');
  // First Home render warms the Profile + Leaderboard caches (below).
  // v212 (item 1): Home is also where the definitions bundle preloads
  // — the boot IIFE lands here, sign-in/sign-up land here, and every
  // tab return lands here, so one hook covers all of them. Guarded
  // and idempotent inside preloadDefinitions; fire and forget.
  if (id === 'homeScreen') { preloadHomeTabs(); refreshOnlineButtons(); renderHomeHeader(); try { preloadDefinitions(); } catch {} }
  // v293: Back restores the saved scroll position for the screen
  // you return to; every other navigation opens at the top (the
  // v124 tab rule — a fresh tab never opens halfway down).
  const targetScrollY = restoreScrollOnShow ? (screenScrollTops[id] || 0) : 0;
  restoreScrollOnShow = false;
  try { requestAnimationFrame(() => { try { window.scrollTo(0, targetScrollY); } catch {} const shownEl = $(id); if (shownEl) shownEl.scrollTop = 0; }); } catch { try { window.scrollTo(0, targetScrollY); } catch {} }
  // v203: every Settings entry paints the photo thumbnail (photo
  // only — the text values are untouched here). The drill-in Back
  // buttons reach Settings without renderEditList, which left the
  // thumbnail an empty dark circle even with the photo in hand.
  if (id === 'profileEditScreen') { try { paintSettingsPhoto(); } catch {} }
  // v290 (Jeff, Dec 12, 2026): paint the running app version in
  // Settings. Sarah's phone showed the PRE-v289 tile signature
  // (face ~0.82x the tile, top-left — the old 1189.5 viewBox math)
  // while TestFlight said build 231, which ships v289 — so her
  // device was running pre-v289 code and there was no way to see
  // that in the app. This line reads straight from APP_VERSION, so
  // Jeff can verify a phone's running build in 5 seconds (gear >
  // Settings, bottom of the screen) instead of guessing from
  // TestFlight. If it reads below v290, the phone has not picked
  // up the new bundle: update in TestFlight, force-quit Duello,
  // relaunch.
  if (id === 'profileEditScreen') { try { const vl = $('appVersionLine'); if (vl) vl.textContent = 'Duello v' + APP_VERSION; } catch {} }
}
// v265 (Jeff, Dec 8, 2026): the silhouette sat low in its circle —
// the glyph spans y=4..21 in the 24-unit viewBox, so the top gap
// (4) was bigger than the bottom gap (3) and the icon read as
// sitting low. Shifting the viewBox down 0.5 units moves the glyph
// up 0.5, equalising both gaps at 3.5. Every pfp-less avatar goes
// through this one helper, so the fix lands everywhere at once.
function silhouetteSVG(size) { return `<svg viewBox="0 0.5 24 24" width="${size}" height="${size}"><circle cx="12" cy="8" r="4" fill="#b3b2b1"/><path d="M4 21 C4 16 7 13 12 13 C17 13 20 16 20 21 Z" fill="#b3b2b1"/></svg>`; }
// v313: Pro badge — the black diamond gem (Jeff, Dec 16, 2026:
// the black gem with gold outline replaces the crown tile
// everywhere). This badge is used on the leaderboard, player card,
// share card, profile tab and in-game scoreboards. The HOME
// indicator is the DIFFERENT gem alone (index.html:20) — home
// only. v314 (Jeff, Dec 16, 2026): the viewBox is TIGHT around
// the gem's actual bounds (path x 13–55, y 16–54, plus 1 unit
// for the stroke: "12 15 44 40") so the SVG element IS the
// visible gem — the old 68-unit box rendered a gem barely over
// half cap height (38/68 of the element). Sized .781em tall in
// .pro-crown (the Comfortaa cap height), bottom on the baseline.
// Non-Pro users get nothing.
// v313: gold lock used wherever a locked Pro stat replaces its
// number (profile rows, chart-modal average).
function proCrownSVG() { return `<svg class="pro-crown" viewBox="12 15 44 40" aria-hidden="true"><path d="M20 16 L48 16 L55 28 L34 54 L13 28 Z" fill="#000" stroke="#ffd166" stroke-width="2" stroke-linejoin="round"/><g stroke="#ffd166" stroke-width="2" fill="none"><path d="M26 30 L20 16"/><path d="M42 30 L48 16"/><path d="M26 30 L42 30"/><path d="M13 28 L26 30"/><path d="M42 30 L55 28"/><path d="M26 30 L34 54"/><path d="M42 30 L34 54"/></g></svg>`; }
function lockSVG(size) { return `<svg viewBox="0 0 24 24" width="${size}" height="${size}" style="vertical-align:middle" aria-hidden="true"><path d="M12 2a5 5 0 0 0-5 5v3H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-8a2 2 0 0 0-2-2h-1V7a5 5 0 0 0-5-5zm-3 8V7a3 3 0 1 1 6 0v3H9z" fill="#ffd166"/></svg>`; }
// Idempotent: a name element re-rendered every tick keeps one gem
// (or none for Free) without rebuilding the node each time.
function appendProCrown(el, isPro) {
  if (!el) return;
  const old = el.querySelector('.pro-crown');
  if (isPro) { if (!old) el.insertAdjacentHTML('beforeend', proCrownSVG()); }
  else if (old) old.remove();
}
function pfpHTML(userLike) {
  if (usablePhoto(userLike)) return `<img src="${userLike.photoData}" alt="">`;
  return silhouetteSVG(36);
}
// A remote photo that never loads would leave a blank grey circle:
// before v5, 10 of the 100 personas carried picsum URLs that timed
// out on some networks (verified Nov 14, 2026). Personas now carry
// embedded data URLs (v5, Nov 23, 2026), so the guard below only
// fires for a future remote URL; the silhouette shows at once
// instead of a blank circle with no border while it stalls. One
// helper for every img-vs-silhouette and no-photo-ring decision, so
// the two can never disagree.
function usablePhoto(userLike) {
  const url = userLike && userLike.photoData;
  return !!url && !url.includes('picsum.photos');
}
// A photo (a data URL for personas and user uploads) that fails
// to load: Safari paints its broken-image "?" inside the
// circle instead of the silhouette. Any failed photo is swapped for
// the inline silhouette, which cannot fail and cannot loop. Capture
// phase: <img> errors do not bubble. Only photos are touched — the
// logo and other images are left alone.
document.addEventListener('error', (e) => {
  const t = e.target;
  if (!t || t.tagName !== 'IMG' || !t.closest) return;
  // v176: .settings-pfp too — the Settings Photo row was the one
  // photo with no failure cover: a transiently failed img sat as an
  // empty dark circle until the next renderEditList, while every
  // other photo swapped to the silhouette.
  const host = t.closest('.pfp, .lb-pfp, .person-pfp, .settings-pfp');
  if (!host) return;
  host.classList.add('no-photo');
  t.outerHTML = silhouetteSVG(32);
}, true);
// A remote photo that stalls never fires 'error', so the circle
// sits empty forever. Personas are embedded data URLs since v5 and
// load instantly, but a slow network can still stall a photo: arm
// a 3s timer on every leaderboard/search photo — and on the
// Settings Photo row (v200: the row had no stall cover, only the
// error handler, so a stalled decode sat as an empty dark circle):
// if it still hasn't loaded, swap it for the silhouette, exactly
// as the error handler does. Photos that loaded (data URLs) are
// complete long before the timer fires and are left alone.
function armPfpTimeouts() {
  document.querySelectorAll('.lb-pfp img, .settings-pfp img').forEach(img => {
    setTimeout(() => {
      if (!img.isConnected) return;
      if (img.complete && img.naturalWidth > 0) return;
      const host = img.closest('.lb-pfp, .settings-pfp');
      if (host) host.classList.add('no-photo');
      img.outerHTML = silhouetteSVG(32);
    }, 3000);
  });
}

// ---------- First-open intro (v96, v98: plays on every fresh open) ----------
// Black overlay, real logo starts zoomed in 3x, pulls back fast, sits
// 2s, then zooms in fast to reveal Home. Plays on every fresh open
// (v98: the once-per-device flag is gone — close the tab and reopen
// and it plays again); tap the overlay to skip. Behind it, 20
// premium-colour squares flicker on/off across the whole background,
// each jumping to a new grid cell per cycle — never overlapping, never
// in neighbouring cells, same colour kept further apart. WAAPI calls
// are guarded: the client harness runs this file in a vm with no
// Element.animate, and the intro must never kill the boot there (or on
// a browser without WAAPI).
function introCellFree(occupied, col, row, ci) {
  for (let dc = -2; dc <= 2; dc++) {
    for (let dr = -2; dr <= 2; dr++) {
      if (dc === 0 && dr === 0) continue;
      const occ = occupied[(col + dc) + ',' + (row + dr)];
      if (occ === undefined) continue;
      const dist = Math.max(Math.abs(dc), Math.abs(dr));
      if (dist === 1) return false;
      if (dist === 2 && occ === ci) return false;
    }
  }
  return true;
}
function introPlaceCell(el, ci, occupied) {
  if (el._introCell) delete occupied[el._introCell];
  let col = 0, row = 0, key = '0,0', tries = 0;
  do {
    col = Math.floor(Math.random() * 9);
    row = Math.floor(Math.random() * 15);
    key = col + ',' + row;
    tries++;
  } while ((occupied[key] !== undefined || !introCellFree(occupied, col, row, ci)) && tries < 300);
  if (occupied[key] !== undefined || !introCellFree(occupied, col, row, ci)) {
    let found = false;
    for (let t = 0; t < 300 && !found; t++) {
      col = Math.floor(Math.random() * 9);
      row = Math.floor(Math.random() * 15);
      key = col + ',' + row;
      if (occupied[key] === undefined) found = true;
    }
    if (!found) { col = 0; row = 0; key = '0,0'; }
  }
  occupied[key] = ci; el._introCell = key;
  el.style.left = (col * 11.1 + Math.random() * 2.5) + '%';
  el.style.top = (row * 6.67 + Math.random() * 2) + '%';
}
function initIntro() {
  const overlay = $('introOverlay');
  if (!overlay) return;
  const zoom = $('introLogoZoom');
  const flicker = $('introFlicker');
  const COLORS = ['255,19,3', '28,255,3', '255,3,238', '255,141,3'];
  const occupied = {};
  const anims = [];
  let timers = [];
  let started = false;
  if (flicker) {
    for (let k = 0; k < 20; k++) {
      const ci = k % 4;
      const s = document.createElement('div');
      s.className = 'intro-cell';
      s.style.background = 'rgb(' + COLORS[ci] + ')';
      s.style.animationDuration = (2.2 + Math.random() * 2).toFixed(2) + 's';
      s.style.animationDelay = (Math.random() * 2).toFixed(2) + 's';
      s._introCi = ci;
      introPlaceCell(s, ci, occupied);
      s.addEventListener('animationiteration', function () { introPlaceCell(this, this._introCi, occupied); });
      flicker.appendChild(s);
    }
  }
  function finishIntro() {
    started = true; // a late logo load must not restart the intro after a skip
    anims.forEach(a => { try { a.finish(); } catch {} });
    timers.forEach(clearTimeout); timers = [];
    overlay.style.display = 'none';
  }
  function playIntro() {
    // The zoom-out is invisible if the logo image has not painted yet
    // (the logo PNG is 2.6 MB and can still be downloading/decoding
    // when app.js runs), so the zoom-out waits for the logo to load —
    // with a 1.5s backstop so a slow or broken image never stalls the
    // intro. The 2s sit and the zoom-in are timed from the zoom-out,
    // not from page load.
    function startZoomOut() {
      if (started) return; started = true;
      if (zoom && typeof zoom.animate === 'function') {
        anims.push(zoom.animate([{ transform: 'scale(3)' }, { transform: 'scale(1)' }], { duration: 400, easing: 'cubic-bezier(.25,1.3,.35,1)', fill: 'both' }));
      }
      timers.push(setTimeout(() => {
        if (zoom && typeof zoom.animate === 'function') {
          anims.push(zoom.animate([{ transform: 'scale(1)' }, { transform: 'scale(8)' }], { duration: 650, easing: 'cubic-bezier(.5,0,.9,.4)', fill: 'forwards' }));
        }
        if (typeof overlay.animate === 'function') {
          anims.push(overlay.animate([{ opacity: 1 }, { opacity: 0 }], { delay: 350, duration: 500, fill: 'forwards' }));
        }
      }, 2400));
      timers.push(setTimeout(finishIntro, 3400));
    }
    const logo = $('introLogo');
    if (logo && logo.complete === false) {
      logo.addEventListener('load', startZoomOut, { once: true });
      logo.addEventListener('error', startZoomOut, { once: true });
      timers.push(setTimeout(startZoomOut, 1500));
    } else {
      startZoomOut();
    }
  }
  overlay.addEventListener('click', finishIntro);
  playIntro();
}
initIntro();
function goTab(id) { show(id); }
$('tabHome').onclick = () => { hapticLight(); show('homeScreen'); };

// Profile + Leaderboard load in the background once Home first
// renders, so both tabs are instant when tapped. Idle-scheduled so
// Home stays responsive; the v74 load-once guards (profileData,
// globalRows, serverFriends) still hold, so a later tap never
// refetches — the preload only fills the same caches the tab taps
// fill. Silent on failure: a failed preload leaves the caches empty
// and the tab loads normally on tap. Never fires before the session
// is ready (no token / no user yet): the flag is set when the
// preload is scheduled, so a second Home render inside the idle
// window cannot schedule it twice. A session check runs first,
// because a rejected session inside renderProfileUI would bounce
// the user to sign-in from a background load.
let homeTabsPreloaded = false;
// v308: the one delayed profile retry (see preloadHomeTabs run) —
let profileWarmRetryScheduled = false;
function preloadHomeTabs() {
  if (homeTabsPreloaded || !token || !me) return;
  homeTabsPreloaded = true;
  // v213 (item 1): start the friends fetch at once, in parallel
  // with the rest of the preload — it used to wait behind /api/me,
  // the profile render, the photo decode and the leaderboard fetch,
  // so a Friends tap in the first seconds saw a blank list for the
  // whole chain. Shared (see loadServerFriends): the tab tap joins
  // this in-flight fetch instead of starting a second one, and
  // renders from the cache once it lands. Fire-and-forget here;
  // run() awaits it below before warming the rank cache.
  try { loadServerFriends(); } catch {}
  // The friends fetch already pulls the Global rows in first, and
  // the in-flight fetch is shared (see ensureGlobalRows), so a
  // parallel ensureGlobalRows below joins the same fetch instead
  // of fetching /api/leaderboard twice — the old "sequential on
  // purpose" ordering is no longer needed.
  const run = async () => {
    // Warm the offline dictionary first (v112): it needs no network,
    // so it must not wait behind the /api/me call below — in airplane
    // mode that call throws and the warm never ran, which is why the
    // first bot tap paid the whole dictionary load.
    try { ensureLocalWords(); } catch {}
    let d = null;
    // A failed /api/me must not kill the whole preload (v118 fix, Nov
    // 17, 2026): the old `catch { return; }` left profileData null and
    // the photo undecided whenever the boot-time fetch hiccuped, and
    // the homeTabsPreloaded latch meant it never retried — so the pic
    // was never preloaded that session. Fall through instead:
    // renderProfileUI retries the fetch and falls back to the cached
    // profile, and the photo warm below uses me when the fetch failed.
    try { d = await api('/api/me'); } catch {}
    try { await renderProfileUI(d); } catch {}
    // v308: if the profile still is not loaded (the boot fetch failed
    // and there was no cache), retry ONCE after 30s — the
    // homeTabsPreloaded latch means the preload never runs again
    // this session, so without a retry the first Profile tap would
    // pay a cold fetch. One retry only, no loop; the tab tap and
    // the post-game refresh cover anything later.
    if (!profileData && !profileWarmRetryScheduled) {
      profileWarmRetryScheduled = true;
      setTimeout(() => { if (!profileData) refreshProfileStats().catch(() => {}); }, 30000);
    }
    // Warm the user's photo so it paints instantly when the Profile
    // tab is tapped: an <img> inside a hidden screen is only decoded
    // when the screen shows, so decode it here (during the intro) and
    // the cached image paints at once. This is the same photoData the
    // leaderboard row uses, so it covers that row too.
    try {
      const u = (d && d.user) || me;
      if (u && u.photoData) {
        const im = new Image();
        im.src = u.photoData;
        if (typeof im.decode === 'function') await im.decode();
      }
    } catch {}
    try { await ensureGlobalRows(); } catch {}
    try { await loadServerFriends(); } catch {}
    // Warm the rank cache for friends (v114): their Global Ranks are
    // fetched once here so they are cached for offline, even if the
    // Friends tab is never opened. Already-cached names are skipped;
    // the render-time warm on the tab itself does the same.
    try {
      for (const f of (serverFriends && serverFriends.friends || [])) {
        if (!f || !f.username || rankCache.has(f.username)) continue;
        api('/api/users/rank?username=' + encodeURIComponent(f.username)).then(d => setRank(f.username, d.rank)).catch(() => {});
      }
    } catch {}
    // Warm the Game History filters in the background (v126, v133):
    // the first page (25) of every scope is fetched once here so it
    // is already in hand when Game History opens or a filter tab is
    // tapped — no Loading note, no wait. Fire-and-forget; a failure
    // (offline) just leaves the cache empty and openPastGames /
    // setHistoryScope fetch on tap as before.
    try { warmHistoryScopes(); } catch {}
    // Warm the Daily Puzzle in the background (v148): the first tap
    // used to await the puzzle JSON fetch before the board could
    // render. The JSON is filled here, so the tap renders from
    // prepared data instead. The solved-state sync is NOT warmed
    // here: it POSTs solves for local dates the server lacks, which
    // would fire mid-session and disturb the sync accounting — and
    // the tap does not need it, because openDailyPuzzle now syncs in
    // the background and corrects the board if the server disagrees.
    try { await loadDailyPuzzles(); } catch {}
  };
  // Idle-scheduled (v93): the 2s timeout bounds the wait, and the
  // intro now gives it a 3.4s head start, so the profile is ready
  // (photo decoded, below) before the intro even finishes.
  if (typeof requestIdleCallback === 'function') requestIdleCallback(() => { run(); }, { timeout: 2000 });
  else setTimeout(() => { run(); }, 500);
}

// ---------- Friends tab ----------
// The Global scope is real registered users, top by Elo, from GET
// /api/leaderboard (guest rows excluded server-side). The Friends
// scope lists accepted friends (no play button on the rows —
// challenging happens from the profile window's Play button).
// Friend requests are real since v53 (GET/POST /api/friends):
// sending one makes it appear at the top of the recipient's
// Friends page, and accepting it makes you friends. Personas
// have no account, so a request to one still lives only in
// localStorage, exactly as before. A challenge to a persona is
// answered by a simulated accept/decline (a persona has no real
// app for the request to pop up on).
let lbScope = 'friends', deleteMode = false;
// Friend whose row is showing the inline "Remove?" button (set
// when the red × is tapped, cleared when it is tapped, when
// delete mode is left, or after the removal runs).
let pendingRemove = null;
let globalRows = null;
// v176: the persona seed version the rows in globalRows belong to
// (null = unknown — e.g. rows restored from a pre-v176 persisted
// cache that recorded no version). The server re-seeds the persona
// roster on deploy, and the rows carry photo data, so rows cached
// before a deploy keep showing the old photos until something
// clears globalRows. The version is what checkPersonasVersion
// compares against the served one.
let globalRowsVersion = null;
// The rendered leaderboard stays loaded for the session: a tab
// tap only shows the screen again instead of blanking and
// rebuilding the list. friendsStale goes true whenever the data
// behind it changes (a forced friends refetch, delete-mode
// toggles, a remove confirm), and friendsRenderedScope tracks
// which scope the DOM currently shows.
let friendsStale = true, friendsRenderedScope = null;
// v190: the signature of the friend data the Friends screen
// currently shows — accepted friends + incoming + outgoing
// usernames, bucketed (the bucket IS the status: the rows carry
// no status field). maybeRefreshFriendsList compares a fresh
// fetch against this and only re-renders when it differs, so a
// request accepted elsewhere appears on this screen within one
// 5s poll cycle without any tap.
let friendsSignature = null;
function friendsListSignature() {
  if (!serverFriends) return '';
  const names = (list) => (list || []).map(u => u.username).sort().join(',');
  return names(serverFriends.friends) + '|' + names(serverFriends.incoming) + '|' + names(serverFriends.outgoing);
}
// Global Ranks already fetched for a profile, by username, so
// opening the same profile again shows the rank at once instead
// of waiting on the fetch. Keyed by the viewed player, not the
// viewer — the rank counts everyone, so it is the same whoever
// looks. Cleared when a game ends, because Elos (and therefore
// ranks) move then.
const rankCache = new Map();
// Persisted ranks (v114): the same ranks, in localStorage, so the
// profile and friends' Global Ranks are available offline. The
// session Map above is still cleared when a game ends (Elos moved,
// so ranks are re-fetched online); the persisted copy is the
// last-known fallback and survives that clear — it is only ever a
// display value, never a substitute for a fresh fetch online.
const persistedRankCache = new Map();
try { const o = JSON.parse(storeGet('duello_rank_cache') || 'null'); if (o && typeof o === 'object') for (const [u, r] of Object.entries(o)) if (typeof r === 'number') persistedRankCache.set(u, r); } catch {}
function persistRankCache() { try { storeSet('duello_rank_cache', JSON.stringify(Object.fromEntries(persistedRankCache))); } catch {} }
function setRank(username, rank) { if (!username || typeof rank !== 'number') return; rankCache.set(username, rank); persistedRankCache.set(username, rank); persistRankCache(); }
// Server-owned friend state for the signed-in account: accepted
// friends, incoming requests, outgoing requests. Cached per
// username, so switching accounts never shows the old account's
// friends or requests.
let serverFriends = null, serverFriendsLoadedFor = null, friendMigrationDone = false;
// v213 (item 1): the in-flight friends fetch, shared by every caller
// (same pattern as personasVersionCheckInFlight below). The boot
// preload starts it, and a Friends-tab tap while it is running joins
// it instead of starting a second fetch — the old code had no sharing,
// so the tab tap paid the whole leaderboard + friends chain a second
// time, which is the blank list Jeff saw for a few seconds. A forced
// reload (after a mutation) must see post-mutation data, so it chains
// AFTER the in-flight fetch instead of joining it.
let serverFriendsPromise = null;
// v254 (Jeff, Dec 6, 2026): pending incoming friend requests — a red
// badge with the count (white digits) over the Friends dock icon. It
// renders from serverFriends.incoming, so it updates whenever the
// friend state is fetched (boot, tab switches, accept/decline, the
// 5s refresh poll) and hides at 0. It is not tied to the active tab —
// the badge is a child of the tab button, so it shows on Home and
// Profile too, with or without the blue border.
function renderFriendsBadge() {
  const badge = $('friendsBadge');
  if (!badge) return;
  const n = (serverFriends && serverFriends.incoming || []).length;
  badge.textContent = String(n);
  badge.classList.toggle('hidden', n === 0);
}
async function loadServerFriends(force) {
  if (force) friendsStale = true;
  if (serverFriends && !force && serverFriendsLoadedFor === (me && me.username)) { renderFriendsBadge(); return serverFriends; }
  // A fetch already running: join it, unless this call is forced —
  // then queue a fresh fetch behind it so the mutation is visible.
  if (serverFriendsPromise) {
    if (!force) return serverFriendsPromise;
    const run = serverFriendsPromise.then(() => startFriendsFetch(), () => startFriendsFetch());
    serverFriendsPromise = run;
    return run;
  }
  return startFriendsFetch();
}
function startFriendsFetch() {
  const p = fetchServerFriends();
  serverFriendsPromise = p;
  // Clear only if this fetch is still the current one: a forced
  // reload chained behind it replaces the slot, and this finally
  // must not clear the newer fetch.
  p.then(() => { if (serverFriendsPromise === p) serverFriendsPromise = null; },
         () => { if (serverFriendsPromise === p) serverFriendsPromise = null; });
  return p;
}
async function fetchServerFriends() {
  await ensureGlobalRows();
  // One-time migration: requests made before v53 lived only in
  // this device's localStorage. Real-player ones move to the
  // server (so the other person finally sees them); a request to
  // yourself — the @neo -> @ceo self-friend bug, caused by
  // localStorage being shared by every account on one phone —
  // is dropped, and persona requests stay local.
  if (!friendMigrationDone) {
    friendMigrationDone = true;
    const stored = getFriendRequests(), keep = [];
    for (const u of stored) {
      const row = (globalRows || []).find(x => x.username === u);
      if (row && !row.isPersona && u !== (me && me.username)) {
        try { await api('/api/friends/request', { method: 'POST', body: JSON.stringify({ username: u }) }); } catch {}
      } else if (!row || row.isPersona) keep.push(u);
    }
    try { localStorage.setItem('duello_friend_requests', JSON.stringify(keep)); } catch {}
  }
  try { const d = await api('/api/friends'); serverFriends = d; serverFriendsLoadedFor = me && me.username; serverFriendsFromCache = false; cacheServerFriends(d); }
  catch (err) {
    deadSession(err);
    // Offline (v107): fall back to the last-known friends instead of
    // an empty list, so the Friends leaderboard renders offline.
    const cached = loadCachedServerFriends();
    serverFriends = cached || { friends: [], incoming: [], outgoing: [] };
    serverFriendsFromCache = !!cached;
  }
  renderFriendsBadge();
  return serverFriends;
}
// v190: live Friends list. The 5s challenge poll (and a
// foreground return) call this: refetch the server friend state
// and re-render ONLY when it actually changed. Never while the
// screen isn't showing, never in delete mode (a rebuild would
// clobber a pending remove), and never when the data is the
// same — a no-op leaves the DOM (and the scroll position) alone.
async function maybeRefreshFriendsList() {
  if (!token) return;
  if (deleteMode) return;
  // v254: the dock badge must stay fresh on every tab, not just
  // Friends — so the friend-state refresh runs even when the
  // Friends screen is not showing. Only the list re-render stays
  // scoped to the Friends tab (a rebuild there would clobber the
  // scroll position and a pending remove elsewhere).
  const onFriends = lbScope === 'friends' && $('friendsScreen') && !$('friendsScreen').classList.contains('hidden');
  try { await loadServerFriends(true); } catch { return; }
  renderFriendsBadge();
  if (!onFriends) return;
  if (friendsListSignature() === friendsSignature) { friendsStale = false; return; }
  friendsStale = true;
  renderFriendsUI();
}
function isRealFriend(username) { return (serverFriends && serverFriends.friends || []).some(u => u.username === username); }
function isRealRequested(username) { return (serverFriends && serverFriends.outgoing || []).some(u => u.username === username); }
// Requests to a persona are local-only (personas have no account
// to receive one): the username persists in localStorage so the
// row stays Requested across loads. Tapping Requested again
// unrequests: the toggle removes the name and the button goes
// back to the add icon. Requests to a real player go to the
// server instead — see loadServerFriends above.
// The button is an SVG icon, not text or emoji: a person
// silhouette with a plus for Add, and a sent paper airplane once
// the request is sent. Both draw in currentColor at 24px inside
// the 36px button, and both are grey: the shape, not the color,
// tells the two states apart.
function friendAddSVG() {
  return `<svg viewBox="0 0 28 28" width="24" height="24" aria-hidden="true"><circle cx="11" cy="8" r="4" fill="currentColor"/><path d="M3 22 C3 17 6.5 14.5 11 14.5 C15.5 14.5 19 17 19 22 Z" fill="currentColor"/><g stroke="currentColor" stroke-width="2.4" stroke-linecap="round"><path d="M21 15 V25"/><path d="M16 20 H26"/></g></svg>`;
}
function friendSentSVG() {
  return `<svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true"><path d="M2.01 21L23 12 2.01 3 2 10l15 2-15 2z" fill="currentColor"/></svg>`;
}
// The sent state is small grey text plus the small plane, not just
// an icon: `sent` + plane. Used on Global rows and in the stat
// window, so both stay identical.
function friendSentHTML() {
  return `<span class="sent-text">sent</span>${friendSentSVG()}`;
}
function playSVG() {
  return `<svg viewBox="0 0 24 24" width="24" height="24" aria-hidden="true"><path d="M8 5v14l11-7z" fill="currentColor"/></svg>`;
}
function getFriendRequests() {
  try { const v = JSON.parse(localStorage.getItem('duello_friend_requests') || '[]'); return Array.isArray(v) ? v : []; }
  catch { return []; }
}
function markFriendRequested(username) {
  try {
    const v = getFriendRequests();
    if (!v.includes(username)) { v.push(username); localStorage.setItem('duello_friend_requests', JSON.stringify(v)); }
  } catch {}
}
function unrequestFriend(username) {
  try {
    const v = getFriendRequests().filter(u => u !== username);
    localStorage.setItem('duello_friend_requests', JSON.stringify(v));
  } catch {}
}
// v213 (item 1): the in-flight leaderboard fetch, shared by every
// caller (same pattern as personasVersionCheckInFlight). The boot
// preload and the friends preload both need the rows, and without
// sharing each started its own /api/leaderboard fetch — the old
// comment in preloadHomeTabs ("sequential on purpose") existed
// exactly because of that. The epoch guards the invalidation sites
// (refreshLeaderboards, rewarmProfile, checkPersonasVersion): an
// invalidation bumps it, so a fetch that started before it can
// neither be joined nor overwrite the rows when it lands late —
// the stale fetch retries against the fresh epoch instead.
let globalRowsPromise = null, globalRowsPromiseEpoch = -1, globalRowsEpoch = 0;
async function ensureGlobalRows() {
  if (globalRows) return globalRows;
  if (globalRowsPromise && globalRowsPromiseEpoch === globalRowsEpoch) return globalRowsPromise;
  const epoch = globalRowsEpoch;
  const p = (async () => {
    let rows = null, version = null, fromCache = false;
    // v312: send the fingerprints of the photos already held, so the
    // server omits those bytes; fill the omitted ones back from the
    // snapshot BEFORE persisting, so the offline cache stays complete.
    const photoSnapshot = knownLeaderboardPhotos();
    const knownParam = Object.keys(photoSnapshot.known).length ? ('?known=' + encodeURIComponent(JSON.stringify(photoSnapshot.known))) : '';
    try { const d = await api('/api/leaderboard' + knownParam); rows = d.users || []; fillLeaderboardPhotos(rows, photoSnapshot); version = (d && typeof d.personasVersion === 'number') ? d.personasVersion : null; fromCache = false; cacheGlobalRows(rows, version); }
    catch (err) {
      deadSession(err);
      // Offline (v107): fall back to the last-known rows instead of
      // an empty list, so the leaderboard renders offline. The
      // persisted entry also carries the version its rows belong
      // to (v176), so a later version check can tell they predate
      // a deploy even though they came from disk, not the network.
      const cached = loadCachedGlobalRows();
      rows = (cached && cached.users) || []; version = (cached && typeof cached.personasVersion === 'number') ? cached.personasVersion : null; fromCache = !!cached;
    }
    // An invalidation landed while this fetch was in flight (a
    // profile change, a roster-version change): these rows predate
    // it, so retry against the fresh epoch instead of serving or
    // storing them — the retry joins the fresh fetch the
    // invalidation already started, or starts one.
    if (epoch !== globalRowsEpoch) return ensureGlobalRows();
    globalRows = rows; globalRowsVersion = version; globalRowsFromCache = fromCache;
    // Cache every row's Global Rank (v114): the leaderboard is the
    // one place the server hands out true ranks for everyone at
    // once, so this covers me and every friend on it, for offline.
    for (const u of globalRows) if (u && u.username && typeof u.rank === 'number') setRank(u.username, u.rank);
    return globalRows;
  })();
  globalRowsPromise = p; globalRowsPromiseEpoch = epoch;
  p.then(() => { if (globalRowsPromise === p) globalRowsPromise = null; },
         () => { if (globalRowsPromise === p) globalRowsPromise = null; });
  return p;
}
// v176: the roster-version check. ensureGlobalRows only fetches
// when globalRows is null, so rows cached before a deploy keep
// showing the old persona photos indefinitely — on iOS the JS
// session stays resident for hours, and only a finished game
// cleared the rows. The profile window renders from the same rows
// (openPersonModal takes the row object), so it went stale the
// same way; fixing the rows fixes the modal too. The check is one
// tiny query server-side (GET /api/personas-version, no photos),
// so it runs on every foreground return and every Friends-tab
// visit, and only a real version change triggers a full refetch —
// the old rows stay on screen until the new ones arrive, so there
// is no blanking and no loading flicker. Offline it is a no-op:
// an unreachable check (or a failed one) keeps the last-known
// rows exactly as today, never blanks the board.
let personasVersionCheckInFlight = null;
async function checkPersonasVersion() {
  if (!token || !me) return false;
  if (isOffline()) return false;
  if (personasVersionCheckInFlight) return personasVersionCheckInFlight;
  const p = (async () => {
    let served = null;
    try { const d = await api('/api/personas-version'); served = (d && typeof d.personasVersion === 'number') ? d.personasVersion : null; }
    catch (err) { return false; } // unreachable: keep last-known rows
    if (served == null) return false;
    if (!globalRows) { globalRowsVersion = served; return false; }
    if (globalRowsVersion == null) {
      // Rows of unknown vintage (e.g. restored from a pre-v176
      // persisted cache that recorded no version): refetch once so
      // the stored version is real instead of adopting the served
      // one over rows that may predate it.
      globalRows = null; globalRowsVersion = null; globalRowsEpoch++; friendsStale = true;
      try { await ensureGlobalRows(); } catch {}
      if (!$('friendsScreen').classList.contains('hidden')) { try { await renderFriendsUI(); } catch {} }
      return true;
    }
    if (served !== globalRowsVersion) {
      // The roster changed under us: drop the stale rows and
      // refetch. The check above already succeeded, so we are
      // online; a failed refetch falls back to the persisted
      // cache inside ensureGlobalRows, never to a blank board.
      globalRows = null; globalRowsVersion = null; globalRowsEpoch++; friendsStale = true;
      try { await ensureGlobalRows(); } catch {}
      if (!$('friendsScreen').classList.contains('hidden')) { try { await renderFriendsUI(); } catch {} }
      return true;
    }
    return false;
  })();
  personasVersionCheckInFlight = p;
  try { return await p; } finally { personasVersionCheckInFlight = null; }
}

// ---------- Offline caches: leaderboards + profile (v107) ----------
// The last-known leaderboard / friends / profile payloads, persisted
// when online so the screens render offline instead of going blank.
// Each entry is {…, savedAt}. Cached data renders with no marker:
// the "last known" notes were removed in v114 — the screens just
// show the last-known data as-is.
function cacheGlobalRows(users, version) {
  try { storeSet('duello_lb_global', JSON.stringify({ users, personasVersion: (typeof version === 'number' ? version : null), savedAt: new Date().toISOString() })); } catch {}
}
function loadCachedGlobalRows() {
  try { const o = JSON.parse(storeGet('duello_lb_global') || 'null'); return (o && Array.isArray(o.users)) ? o : null; } catch { return null; }
}
// v312 (Jeff, Dec 16, 2026 — bandwidth): the leaderboard photo cache.
// photoHash is a small deterministic string hash (cyrb53) — the SAME
// code runs in server.js, so the two sides agree on a photo's
// fingerprint without sending bytes. The client sends the fingerprints
// of the photos it already holds with the leaderboard fetch (?known=);
// the server omits photoData where the fingerprint matches and always
// sends photoHash. fillLeaderboardPhotos restores the omitted photos
// from the snapshot taken before the fetch; a changed photo arrives
// with its bytes and replaces the cached copy; a removed photo arrives
// with photoHash null and the cached copy is dropped.
function photoHash(s) {
  if (!s) return null;
  let h1 = 0xdeadbeef, h2 = 0x41c6ce57;
  for (let i = 0, ch; i < s.length; i++) {
    ch = s.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507);
  h1 ^= Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507);
  h2 ^= Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (h2 >>> 0).toString(16).padStart(8, '0') + (h1 >>> 0).toString(16).padStart(8, '0');
}
function lbPhotoKey(u) { return (u && u.id != null) ? ((u.isPersona ? 'p' : 'u') + ':' + u.id) : null; }
// Snapshot of the photos this client already holds: the persisted
// leaderboard cache first (survives a cold start), overlaid with the
// in-memory rows (covers a persisted write that failed). Returns
// { known: {key: hash}, photos: {key: photoData} }.
function knownLeaderboardPhotos() {
  const known = {}, photos = {};
  const take = (rows) => {
    for (const u of (rows || [])) {
      const k = lbPhotoKey(u);
      if (!k || !u.photoData) continue;
      known[k] = photoHash(u.photoData);
      photos[k] = u.photoData;
    }
  };
  try { const cached = loadCachedGlobalRows(); take(cached && cached.users); } catch {}
  take(globalRows);
  return { known, photos };
}
// Restore photos the server omitted because the client already holds
// them (photoData null + photoHash matching the snapshot). A row whose
// photoHash differs from the snapshot keeps photoData null — that is a
// removed photo, not an omitted one.
function fillLeaderboardPhotos(rows, snapshot) {
  for (const u of (rows || [])) {
    if (u.photoData) continue;
    const k = lbPhotoKey(u);
    if (!k || !u.photoHash) continue;
    if (snapshot && snapshot.known[k] === u.photoHash && snapshot.photos[k]) u.photoData = snapshot.photos[k];
  }
  return rows;
}
function cacheServerFriends(d) {
  try { storeSet('duello_friends', JSON.stringify({ friends: d.friends || [], incoming: d.incoming || [], outgoing: d.outgoing || [], savedAt: new Date().toISOString() })); } catch {}
}
function loadCachedServerFriends() {
  try { const o = JSON.parse(storeGet('duello_friends') || 'null'); return (o && Array.isArray(o.friends)) ? o : null; } catch { return null; }
}
function cacheProfileData(d) {
  try { storeSet('duello_profile', JSON.stringify({ data: d, savedAt: new Date().toISOString() })); } catch {}
}
function loadCachedProfileData() {
  try { const o = JSON.parse(storeGet('duello_profile') || 'null'); return (o && o.data && o.data.user) ? o.data : null; } catch { return null; }
}
// True when the leaderboard data in memory came from the persistent
// cache (the network fetch failed and we fell back to it).
let globalRowsFromCache = false, serverFriendsFromCache = false;
// One row shape for every leaderboard-style list (Global, Friends,
// search results): rank | pfp | name over username | Elo | action.
// The action depends on the list: Global shows nothing there except
// the YOU badge on your own row. Search shows no action at all —
// just pfp | name | Elo (Jeff, Dec 8, 2026: the row Add Friend
// buttons should not exist; adding happens from the profile card).
// Friends shows nothing either (challenging happens from the profile
// window's Play button), except a red × in delete mode.
function lbRowHTML(r, actionHTML, opts) {
  // Search results show no rank at all (hideRank): the rank span
  // is left out and the row uses the no-rank grid, so nothing
  // shifts — pfp, name, action and Elo keep their columns.
  const rank = opts && opts.hideRank ? '' : `<span class="rank${(r.rank || 0) >= 100 ? ' small' : ''}">${r.rank ?? ''}</span>`;
  return `${rank}<span class="lb-pfp${usablePhoto(r) ? '' : ' no-photo'}">${pfpHTML(r)}</span><span class="lb-identity"><div class="lb-name"><span class="lb-name-text">${shortName(r)}</span>${r.pro ? proCrownSVG() : ''}</div><div class="lb-user">@${r.username}</div></span>${actionHTML}<span class="lb-elo">${r.elo}</span>`;
}
function youBadgeHTML(r) {
  return r.isYou ? '<span class="lb-action"><span class="you-badge">YOU</span></span>' : '';
}
function playActionHTML(r) {
  return `<button class="lb-play" aria-label="Challenge ${r.name} to a game">${playSVG()}</button>`;
}
// Person profile window: tapping a name (Global, search, stat
// window) opens their profile — photo, name, username, Elo — with
// the single main button in the Play slot: blue Play for friends,
// grey Add Friend (flipping to Sent once requested) for
// non-friends. Your own profile has no button. Closing re-renders
// the lists behind it so a toggled request shows up everywhere at
// once.
let modalPerson = null;
function isModalFriend() {
  if (!modalPerson) return false;
  // Accepted friends only. A requested persona is not a friend:
  // personas never accept, so their button stays "sent" forever
  // instead of flipping to Play the moment you request them
  // (the old version counted a request as friendship here).
  return !modalPerson.isPersona && isRealFriend(modalPerson.username);
}
function renderPersonAddBtn() {
  const btn = $('personAddBtn');
  if (!modalPerson) return;
  btn.disabled = false;
  // v264 (Jeff, Dec 8, 2026): the Play button on player cards is
  // solid Duello Blue with black text — the 'play' class carries
  // it, cleared here so it never lingers onto the next card.
  btn.classList.remove('play');
  // v217 item 12 refinement (Jeff, Nov 30, 2026) variant (3): already
  // a friend AND in a live game with them — both actions are moot,
  // so the card carries no button at all. display:none (not
  // visibility) so the card shrinks with no empty space where the
  // button was.
  if (isModalFriend() && isLiveGameWith(modalPerson)) { btn.style.display = 'none'; return; }
  // v266 (Jeff, Dec 8, 2026): personas DO get the Add Friend button —
  // the v217 "stats-only" hide left their card with no button at all
  // (Howard Grant's card, Dec 8). A persona never accepts, so the
  // request stays local-only (getFriendRequests) and the button
  // stays Sent forever instead of flipping to Play — see
  // isModalFriend and the Friends-list comment in renderFriendsUI.
  // Bots never reach this modal at all.
  if (modalPerson.isYou) { btn.style.display = 'none'; return; }
  btn.style.display = '';
  // A friend's profile shows Play, not Add Friend / Friends:
  // tapping it challenges them, same as the play icon on the
  // Friends list. (Challenges require friendship — the server
  // enforces it — so a non-friend never gets Play here, only
  // Add Friend.)
  if (isModalFriend()) {
    btn.classList.remove('sent');
    btn.classList.add('play');
    btn.innerHTML = '<span>Play</span>';
    btn.setAttribute('aria-label', `Play ${modalPerson.name}`);
  } else {
    // v266: a persona's request lives only in localStorage
    // (getFriendRequests) — the server rejects persona requests, so
    // isRealRequested (server outgoing) can never see one. Reading
    // the server list here meant a persona tap never stuck on Sent.
    const requested = modalPerson.isPersona ? getFriendRequests().includes(modalPerson.username) : isRealRequested(modalPerson.username);
    btn.classList.toggle('sent', requested);
    btn.innerHTML = requested ? friendSentHTML() : `${friendAddSVG()}<span>Add Friend</span>`;
    btn.setAttribute('aria-label', requested ? `Cancel friend request to ${modalPerson.name}` : `Add ${modalPerson.name} as a friend`);
  }
}
async function openPersonModal(person) {
  modalPerson = person;
  if (!person.isPersona) await loadServerFriends();
  const pfp = $('personPfp');
  pfp.innerHTML = usablePhoto(person) ? `<img src="${person.photoData}" alt="">` : silhouetteSVG(64);
  pfp.classList.toggle('no-photo', !usablePhoto(person));
  $('personName').textContent = person.name;
  appendProCrown($('personName'), !!person.pro);
  $('personUser').textContent = '@' + person.username;
  $('personElo').textContent = person.elo;
  // Global Rank, below Elo. Show it at once when it is already
  // known — a Global row carries the server's true rank, and any
  // rank fetched before sits in the session cache. Otherwise
  // fetch it once (and cache it) instead of on every open; '—'
  // only while that first fetch is in flight.
  // Show the last-known rank at once when there is one (v114: the
  // persisted cache covers offline), and still fetch a fresh one
  // whenever the session cache misses — a game just ended, say —
  // so the number never sits stale online. No fetch offline.
  const mapRank = person.globalRank ?? rankCache.get(person.username);
  const knownRank = mapRank != null ? mapRank : persistedRankCache.get(person.username);
  $('personRank').textContent = knownRank != null ? knownRank : '—';
  if (mapRank == null && !isOffline()) {
    api('/api/users/rank?username=' + encodeURIComponent(person.username)).then(d => { setRank(person.username, d.rank); if (modalPerson && modalPerson.username === person.username) $('personRank').textContent = d.rank; }).catch(() => {});
  }
  // v217 item 12: a card opened from the game log carries no Elo in
  // the history row — fetch it once (users + personas), same pattern
  // as the rank fetch above; '—' until it lands.
  if (person.elo === '—' && !isOffline()) {
    api('/api/users/search?q=' + encodeURIComponent(person.username)).then(d => { const u = (d.users || []).find(x => String(x.username || '').toLowerCase() === String(person.username).toLowerCase()); if (u && u.elo != null && modalPerson && modalPerson.username === person.username) $('personElo').textContent = u.elo; }).catch(() => {});
  }
  $('personAddBtn').style.display = person.isYou ? 'none' : '';
  renderPersonAddBtn();
  $('personModal').classList.remove('hidden');
  lockBodyScroll('personModal'); // v306: freeze the page behind the card
}
function closePersonModal() {
  $('personModal').classList.add('hidden');
  unlockBodyScroll('personModal'); // v306
  modalPerson = null;
  renderFriendsUI();
  if ($('friendSearch').value.trim()) runFriendSearch();
}
$('personCloseBtn').onclick = closePersonModal;
$('personModal').addEventListener('click', e => { if (e.target === $('personModal')) closePersonModal(); });
$('personAddBtn').onclick = async () => {
  if (!modalPerson || $('personAddBtn').disabled) return;
  hapticLight();
  if (isModalFriend()) {
    const p = modalPerson;
    closePersonModal();
    startChallenge(p);
    return;
  }
  if (modalPerson.isPersona) {
    if (getFriendRequests().includes(modalPerson.username)) unrequestFriend(modalPerson.username);
    else markFriendRequested(modalPerson.username);
  } else if (isRealRequested(modalPerson.username)) {
    try { await api('/api/friends/remove', { method: 'POST', body: JSON.stringify({ username: modalPerson.username }) }); } catch {}
    await loadServerFriends(true);
  } else {
    try { await api('/api/friends/request', { method: 'POST', body: JSON.stringify({ username: modalPerson.username }) }); } catch {}
    await loadServerFriends(true);
  }
  renderPersonAddBtn();
};
// v217 item 12 (Jeff, Nov 30, 2026): the opponent's player card from
// the current game — live game and review alike. Same person shape
// as the stat window's oppPerson (Elo as of the review step when
// reviewing). Bots have no profile, so this returns null for them;
// pre-v44 persona games carry no username, so that pfp is not
// tappable either.
function gameOpponentPerson() {
  if (!game) return null;
  const isPersonaGame = game.botType === 'persona';
  const isHumanGame = game.botType === 'human';
  const botUsername = isPersonaGame ? game.persona?.username : isHumanGame ? game.opponent?.username : null;
  if (!botUsername) return null;
  const oppInfo = isHumanGame ? game.opponent : game.persona;
  const botFullName = [oppInfo.firstName, oppInfo.lastName].filter(Boolean).join(' ') || botUsername;
  return { name: botFullName, username: botUsername, elo: (reviewMode && game.eloBeforeBot != null) ? game.eloBeforeBot : game.botElo, photoData: oppInfo?.photoData || null, isYou: false, isPersona: isPersonaGame };
}
function openGameOpponentCard() {
  const p = gameOpponentPerson();
  if (p) openPersonModal(p);
}
// v217 item 12 refinement: variant (3) — the card's person is the
// opponent of the live game in progress (status 'active'). A
// finished/reviewed game is not live, so log and review taps never
// hit this.
function isLiveGameWith(person) {
  if (!person || !game || game.status !== 'active') return false;
  const opp = game.botType === 'human' ? game.opponent?.username : game.botType === 'persona' ? game.persona?.username : null;
  return !!opp && String(opp).toLowerCase() === String(person.username || '').toLowerCase();
}
function toLbRow(u) {
  return {
    id: u.id, isPersona: !!u.isPersona, rank: u.rank,
    name: [u.firstName, u.lastName].filter(Boolean).join(' ') || u.username,
    firstName: u.firstName || '',
    lastName: u.lastName || '',
    username: u.username, elo: u.elo, photoData: u.photoData || null,
    isYou: !!(me && u.username === me.username),
    // v293 (Jeff, Dec 14, 2026): the badge never showed on build
    // 234 because this rebuild dropped `pro` — the server returns
    // it on /api/leaderboard, /api/friends and /api/users/search,
    // but every row flows through here, so lbRowHTML's gem was
    // always falsy and the modal opened from a row had no pro
    // either. Carry it through, like every other row field.
    pro: !!u.pro,
  };
}
// Leaderboards and search show first name + last initial only
// ("Jeff M."); the full name appears only when you tap through
// to the profile window.
function shortName(r) {
  const f = r.firstName || (r.name || '').split(' ')[0] || r.username;
  const ln = r.lastName || (r.name || '').split(' ').slice(1).join(' ');
  return ln ? `${f} ${ln[0]}` : f;
}
async function renderFriendsUI() {
  // v176: the roster-version check runs on every Friends visit —
  // before the early return below, so a tab tap checks even when
  // the list is already rendered. Fire-and-forget: the tab never
  // waits on it, and a version change re-renders in place.
  try { checkPersonasVersion(); } catch {}
  // v187: Challenge via Text lives only on the Friends leaderboard
  // — before the early return, so a tab tap re-gates even when
  // the list is already rendered. show() gates it the same way
  // on every navigation (leaving Friends hides it at once).
  // v218 (Jeff, Nov 30, 2026): show() gates on the SCREEN
  // (id === 'friendsScreen'), but this function did not — it un-hid
  // the fixed "Invite Friends" button + mask whenever lbScope was
  // 'friends' (the default), on ANY screen. closePersonModal calls
  // this on every card dismiss, so dismissing a player card from a
  // game review or a live game floated the green button over the
  // board and the mask covered the bottom button row. Gate on
  // friendsScreen being the visible screen — the same rule show()
  // uses. (All renderFriendsUI callers are covered at once, incl.
  // the background refresh at line 8563.)
  const ctOn = lbScope === 'friends' && !$('friendsScreen').classList.contains('hidden');
  $('challengeTextBtn').classList.toggle('hidden', !ctOn);
  $('ctMask').classList.toggle('hidden', !ctOn);
  $('friendsScreen').classList.toggle('ct-visible', ctOn);
  // Already loaded for this scope and nothing changed since: just
  // keep the screen as it is. The tab tap already called show(),
  // so there is no blanking, no refetch, and no rebuild.
  if (!friendsStale && friendsRenderedScope === lbScope) return;
  // Pencil keeps its layout box on Global (visibility, not display), so the
  // LEADERBOARD label and everything below it sit at the exact same
  // position on both tabs instead of shifting when the pencil appears.
  $('friendsPencil').style.visibility = lbScope !== 'friends' ? 'hidden' : 'visible';
  // Blank the list synchronously, before any fetch: the old
  // account's rows used to sit visible for the whole refresh
  // after switching accounts, because the list was only cleared
  // once the new data came back.
  $('leaderboardList').innerHTML = '';
  $('friendRequests').innerHTML = '';
  $('noFriendsCard').classList.add('hidden');
  await loadMe();
  // A dead session was just sent to sign-in by loadMe; don't
  // render this account's lists on a cleared token.
  if (!token) return;
  await loadServerFriends();
  // v190: the rendered data's signature — the live refresh
  // compares fresh fetches against this, so a tab tap that
  // re-renders the same data does not trip a second rebuild.
  friendsSignature = friendsListSignature();
  let rows = [];
  if (lbScope === 'global') {
    const users = await ensureGlobalRows();
    rows = users.map(toLbRow).sort((a, b) => b.elo - a.elo);
    // The rank on a Global row IS the true Global rank (the
    // server's RANK() over everyone), so the profile window can
    // show it at once with no fetch — see openPersonModal.
    rows.forEach(r => { r.globalRank = r.rank; });
    // Both leaderboards show first name + last initial (see
    // shortName in lbRowHTML). The full name still lives on the
    // row object, so the profile window (opened by tapping the
    // name) shows it.
  } else {
    // Friends are mutual: an accepted request puts each side on
    // the other's list (the server returns accepted rows in
    // either direction). This list is separate from Global and
    // has no cap — it is NOT resolved through the top-25
    // leaderboard, or a friend below the top 25 would vanish
    // from it. Nobody is a friend until they accept — real
    // players only arrive here via the server's accepted list,
    // and personas never arrive at all: a request to a persona
    // stays local "Requested" (the sent state on their profile
    // button) and nothing more, because fake humans never
    // accept. You are on your own Friends list too, and ranks
    // here start at 1 — your Global rank is a different number,
    // shown on your profile.
    const realRows = (serverFriends.friends || []).map(u => toLbRow(u));
    const selfRow = me ? toLbRow({ id: me.id, username: me.username, firstName: me.firstName, lastName: me.lastName, elo: localElo(), photoData: me.photoData || null, isPersona: false, pro: !!(me && me.pro) }) : null;
    rows = [...realRows, ...(selfRow ? [selfRow] : [])].sort((a, b) => b.elo - a.elo);
    // Ties share a rank, and the next rank skips ahead: two players
    // tied at 19 are both 19, and the next player is 21.
    let tieElo = null, tieRank = 0;
    rows.forEach((r, i) => { if (r.elo !== tieElo) { tieRank = i + 1; tieElo = r.elo; } r.rank = tieRank; });
  }
  const list = $('leaderboardList'); list.innerHTML = '';
  // Leaving delete mode (pencil off, or switching to Global)
  // dismisses a pending remove confirm with it.
  if (!deleteMode) pendingRemove = null;
  $('friendsPencil').classList.toggle('active', deleteMode && lbScope === 'friends');
  rows.forEach((r, i) => {
    const isFriends = lbScope === 'friends';
    // The row being confirmed gets a wider action column for the
    // "Remove?" button (see .lb-row.confirming in style.css).
    const confirming = isFriends && deleteMode && pendingRemove && pendingRemove.username === r.username;
    const row = document.createElement('div'); row.className = 'lb-row' + (r.isYou ? ' you' : '') + (confirming ? ' confirming' : '');
    // Grid row (see style.css): rank | pfp | name | action | Elo,
    // all fixed-width except the name, so every Elo sits in the
    // same column at the far right edge whatever the name length
    // or the button state. Your own row keeps the YOU badge in the
    // action slot, so its Elo lines up too and your full name never
    // has to shrink for the badge.
    // No play button on leaderboard rows any more: challenging
    // a friend happens only from their profile window (Play
    // button). The action slot stays as an empty box so the Elo
    // keeps its column at the far right. In delete mode the
    // slot holds a red ×; tapping it swaps in a "Remove?"
    // button right there in the same slot — nothing is removed
    // until that is tapped. Your own row is never removable.
    let action;
    if (!isFriends || r.isYou) action = youBadgeHTML(r);
    else if (deleteMode) action = confirming
      ? '<button class="lb-remove-confirm">Remove?</button>'
      : '<button class="lb-delete" aria-label="Remove friend">×</button>';
    else action = '<span class="lb-action"></span>';
    row.innerHTML = lbRowHTML(r, action);
    list.appendChild(row);
    if (isFriends && !r.isYou && deleteMode) {
      const delBtn = row.querySelector('.lb-delete');
      if (delBtn) delBtn.onclick = () => { pendingRemove = r; friendsStale = true; renderFriendsUI(); };
      const confBtn = row.querySelector('.lb-remove-confirm');
      if (confBtn) confBtn.onclick = async () => {
        const target = pendingRemove; pendingRemove = null;
        if (!target) return;
        if (target.isPersona) unrequestFriend(target.username);
        else { try { await api('/api/friends/remove', { method: 'POST', body: JSON.stringify({ username: target.username }) }); } catch {} await loadServerFriends(true); }
        friendsStale = true;
        renderFriendsUI();
      };
    }
    // v205: the whole row is tappable — tapping anywhere (Elo, pfp,
    // the rest of the row) opens their profile window, the same as
    // the name did. A tap on a button (the delete × / "Remove?"
    // confirm in delete mode) still runs the button, not the modal.
    row.onclick = (e) => { if (e && e.target && e.target.closest && e.target.closest('button')) return; openPersonModal(r); };
    row.style.cursor = 'pointer';
  });
  // "No friends yet" counts friends only — your own row is always
  // on the Friends list, so an empty friends list still has you.
  const friendCount = lbScope === 'friends' ? rows.filter(r => !r.isYou).length : 0;
  $('noFriendsCard').classList.toggle('hidden', !(lbScope === 'friends' && friendCount === 0));
  // Incoming friend requests sit at the top of the Friends page,
  // above the list — that is how a request reaches the other
  // person now that requests live on the server.
  const reqEl = $('friendRequests'); reqEl.innerHTML = '';
  if (lbScope === 'friends') {
    // At most two requests at a time: deciding one reveals the next.
    for (const u of (serverFriends.incoming || []).slice(0, 2)) {
      const name = shortName({ firstName: u.firstName, lastName: u.lastName, name: '', username: u.username });
      const row = document.createElement('div'); row.className = 'request-row friend-request';
      row.innerHTML = `<span class="lb-pfp${usablePhoto(u) ? '' : ' no-photo'}">${pfpHTML(u)}</span><span class="lb-identity"><div class="lb-name">${name}</div><div class="lb-user">@${u.username}</div></span><span class="request-actions"><button class="mini-btn" data-act="accept">Accept</button><button class="mini-btn grey" data-act="decline">Decline</button></span>`;
      row.querySelector('[data-act="accept"]').onclick = async () => { try { await api('/api/friends/respond', { method: 'POST', body: JSON.stringify({ username: u.username, accept: true }) }); } catch {} await loadServerFriends(true); renderFriendsUI(); };
      row.querySelector('[data-act="decline"]').onclick = async () => { try { await api('/api/friends/respond', { method: 'POST', body: JSON.stringify({ username: u.username, accept: false }) }); } catch {} await loadServerFriends(true); renderFriendsUI(); };
      reqEl.appendChild(row);
    }
  }
  // Incoming challenges sit above the friend requests: they are
  // live (60 seconds), so they render on every Friends visit and
  // the poll below keeps them fresh while the page is open. This
  // runs on both scopes — a challenge should reach you wherever
  // you are on the Friends page.
  renderIncomingChallenges();
  // (v114: the "Last known results" marker is gone — cached data
  // just shows, with no note. The hidden note element stays in the
  // DOM.)
  friendsStale = false; friendsRenderedScope = lbScope;
  // A stalled remote photo never errors, so without this the
  // circle stays empty: swap any leaderboard photo that hasn't
  // loaded in 3s for the silhouette.
  armPfpTimeouts();
  // Warm the rank cache for the Friends list in the background,
  // so opening a friend's profile shows their Global Rank at
  // once instead of waiting on the fetch: the list is small, this
  // runs only on a real render, and already-cached names are
  // skipped. Global rows need none of this — they carry their
  // rank already (see the global branch above).
  if (lbScope === 'friends') {
    for (const r of rows) {
      if (rankCache.has(r.username)) continue;
      api('/api/users/rank?username=' + encodeURIComponent(r.username)).then(d => setRank(r.username, d.rank)).catch(() => {});
    }
  }
}
// Incoming real-player challenges, rendered into the top of the
// Friends page (above the friend requests). Accept creates the
// game on the server and joins it; Decline ends the challenge.
// One fetch serves both the Friends-page rows and the challenge
// window, so the poll does not hit the server twice per cycle.
async function fetchIncomingChallenges() {
  // v192: a failed fetch is UNKNOWN, not empty — it used to
  // return [], so one blip during the 5s poll cleared the rows
  // and closed an open challenge window. Null keeps the last
  // known list on screen; the poll retries on its next tick.
  try { const d = await api('/api/challenges/incoming'); return d.challenges || []; }
  catch (err) { if (deadSession(err)) return null; return null; }
}
async function renderIncomingChallenges(list) {
  const el = $('challengeRequests');
  if (!el) return [];
  if (list === undefined) { list = await fetchIncomingChallenges(); if (list === null) return []; }
  el.innerHTML = '';
  for (const c of list) {
    const u = c.from;
    const name = u.firstName || u.username;
    const row = document.createElement('div'); row.className = 'request-row';
    row.innerHTML = `<span class="lb-pfp${usablePhoto(u) ? '' : ' no-photo'}">${pfpHTML(u)}</span><span class="lb-identity"><div class="lb-name">${name} challenged you</div><div class="lb-user">@${u.username}</div></span><span class="request-actions"><button class="mini-btn" data-act="accept">Accept</button><button class="mini-btn grey" data-act="decline">Decline</button></span>`;
    row.querySelector('[data-act="accept"]').onclick = async () => {
      try {
        const d = await api(`/api/challenges/${c.id}/respond`, { method: 'POST', body: JSON.stringify({ accept: true }) });
        if (d.gameId) { el.innerHTML = ''; joinChallengeGame(d.gameId); return; }
      } catch {}
      renderIncomingChallenges();
    };
    row.querySelector('[data-act="decline"]').onclick = async () => {
      try { await api(`/api/challenges/${c.id}/respond`, { method: 'POST', body: JSON.stringify({ accept: false }) }); } catch {}
      renderIncomingChallenges();
    };
    el.appendChild(row);
  }
  return list;
}
// A challenge pops up as a window wherever you are — Home, Profile,
// Bots, Global — not only on the Friends page. The poll below runs
// on every screen (it used to wait for the Friends page), and this
// shows the first pending challenge. One window at a time; a second
// challenger waits until the first is answered. If the shown challenge
// is no longer pending (the challenger cancelled it), the window
// closes on its own. The window is a hard modal: there is no × and no
// backdrop tap to get out of it — the player must Accept or Decline.
let challengeModalChallenge = null;
function maybeShowChallengeModal(list) {
  // A text challenge is not a server row, so the poll's list can
  // never contain it — the guard must not close it.
  if (challengeModalChallenge && !challengeModalChallenge.textChallenge && !list.some(x => x.id === challengeModalChallenge.id)) hideChallengeModal();
  if (challengeModalChallenge) return;
  const c = (list || [])[0];
  if (!c) return;
  // In a game the window waits until the game ends: showStatWindow
  // calls the check again, so it pops up at once instead of on the
  // next poll.
  if (game && game.status === 'active') return;
  showChallengeModal(c);
}
function showChallengeModal(c) {
  challengeModalChallenge = c;
  const u = c.from;
  const name = u.firstName || u.username;
  $('challengePfp').innerHTML = pfpHTML(u);
  $('challengePfp').classList.toggle('no-photo', !usablePhoto(u));
  $('challengeName').textContent = name + ' challenged you';
  $('challengeUser').textContent = '@' + u.username;
  $('challengeModal').classList.remove('hidden');
  lockBodyScroll('challengeModal'); // v306: freeze the page behind the window
}
function hideChallengeModal() {
  challengeModalChallenge = null;
  $('challengeModal').classList.add('hidden');
  unlockBodyScroll('challengeModal'); // v306
}
$('challengeAcceptBtn').onclick = async () => {
  const c = challengeModalChallenge; if (!c) return;
  hideChallengeModal();
  // Accepting withdraws any outgoing challenge I am waiting on, so
  // its accept can never strand me in a second game.
  cancelSearch();
  if (c.textChallenge) {
    // v187: a text challenge has no server row — accepting creates
    // the friendship AND the game in one step, and the sender is
    // told by push (they are not on a waiting screen).
    try {
      const d = await api('/api/challenges/text-accept', { method: 'POST', body: JSON.stringify({ username: c.from.username }) });
      if (d.gameId) { joinChallengeGame(d.gameId); return; }
    } catch {}
    checkIncomingChallenges();
    return;
  }
  try {
    const d = await api(`/api/challenges/${c.id}/respond`, { method: 'POST', body: JSON.stringify({ accept: true }) });
    if (d.gameId) { joinChallengeGame(d.gameId); return; }
  } catch {}
  checkIncomingChallenges();
};
$('challengeDeclineBtn').onclick = async () => {
  const c = challengeModalChallenge; if (!c) return;
  hideChallengeModal();
  // v187: declining a text challenge creates nothing — no friend,
  // no game — so there is no server call at all.
  if (c.textChallenge) { checkIncomingChallenges(); return; }
  try { await api(`/api/challenges/${c.id}/respond`, { method: 'POST', body: JSON.stringify({ accept: false }) }); } catch {}
  checkIncomingChallenges();
};
// No × button and no backdrop tap: the only way out of the window is
// Accept or Decline (or the challenger cancelling, which closes it
// on its own via maybeShowChallengeModal).
// Challenges arrive while any screen is open, so poll for them every
// 2 seconds wherever you are — no push notification exists, and a
// 60-second challenge cannot wait for the next manual refresh. Runs
// once, guarded by token. The Friends rows and the window share one
// fetch per cycle. v312 (Jeff, Dec 16, 2026): 5s -> 2s so a challenge
// shows up almost instantly — deliberately more traffic, his call.
let challengePollTimer = null;
function startChallengePoll() {
  if (challengePollTimer) return;
  challengePollTimer = setInterval(() => {
    if (!token) return;
    checkIncomingChallenges();
  }, 2000);
}
async function checkIncomingChallenges() {
  if (!token) return;
  const list = await fetchIncomingChallenges();
  if (list === null) return;
  renderIncomingChallenges(list);
  maybeShowChallengeModal(list);
  // v187: a friend / text-challenge link deferred by a game (or
  // by an open challenge window) lands here — the 2s poll and the
  // post-game stat window both re-check the stash.
  try { maybeOpenFriendDeepLink(); } catch {}
  try { maybeOpenChallengeDeepLink(); } catch {}
  try { maybeOpenInviteDeepLink(); } catch {}
  // v190: a friend request accepted elsewhere lands on this
  // screen within one poll cycle — no tap needed.
  try { maybeRefreshFriendsList(); } catch {}
  // v192: a push tap stashed before the session was ready lands
  // here, within one poll cycle.
  try { maybeOpenPushChallenge(); } catch {}
  // v285: a challenge accepted while this player was away (or on
  // another screen) is a live game they have never entered — open
  // it from the poll instead of stranding it. Entered games are
  // left to boot/foreground resume, so the poll never yanks the
  // player out of the menus for a game they walked away from.
  try { maybeOpenActiveHumanGame('poll'); } catch {}
}
startChallengePoll();

// ---------- Push notifications (v120) ----------
// iOS only (Capacitor shell): a match challenge arrives as a push
// when the app is closed or backgrounded, reading "@<challenger>
// challenged you to a match!". Tapping it opens the accept/decline
// window. The toggle lives in Settings (gear); it gates sending
// server-side (push_enabled) and registers the device token. Web
// has no push — the row stays hidden there (see refreshPushToggle).
// The plugin is reached through the Capacitor bridge
// (window.Capacitor.Plugins.PushNotifications); no bundler, no
// import — the native shell registers it.
function pushPlugin() {
  try {
    return (typeof window !== 'undefined' && window.Capacitor && window.Capacitor.Plugins) ? (window.Capacitor.Plugins.PushNotifications || null) : null;
  } catch { return null; }
}
// ---------- Light haptics on taps (v199) ----------
// One shared helper for every tap that should feel like a tap:
// the Capacitor Haptics plugin when the native shell has it
// (@capacitor/haptics, added in v199), else navigator.vibrate(10)
// on the web, else nothing. Never throws — a haptic must never
// break the tap it decorates. One uniform light buzz everywhere:
// no varied patterns, strengths, or notification-style haptics
// (Jeff: "just a small vibration when you click the button").
function hapticsPlugin() {
  try {
    return (typeof window !== 'undefined' && window.Capacitor && window.Capacitor.Plugins) ? (window.Capacitor.Plugins.Haptics || null) : null;
  } catch { return null; }
}
function hapticLight() {
  try {
    const p = hapticsPlugin();
    if (p && typeof p.impact === 'function') {
      try { const r = p.impact({ style: 'light' }); if (r && typeof r.catch === 'function') r.catch(() => {}); } catch {}
      return;
    }
    // Plain navigator.vibrate does nothing on iOS — the plugin
    // above is what makes the buzz happen on Jeff's iPhone. On
    // the web (and Android) vibrate is the fallback.
    if (typeof navigator !== 'undefined' && typeof navigator.vibrate === 'function') { try { navigator.vibrate(10); } catch {} }
  } catch {}
}
// ---------- Press/depress effect (v199, ADD-ON 6) ----------
// The big buttons (5 home, 2 bot, Invite Friends) visibly sink
// while held: pointerdown adds .pressed, pointerup /
// pointercancel / pointerleave removes it. JS-driven, not
// :active — iOS :active is flaky in the Capacitor WebView, and
// the hold state must be deterministic. Greyed (disabled)
// buttons never depress.
function enablePress(el) {
  if (!el) return;
  el.addEventListener('pointerdown', () => { if (el.disabled || el.classList.contains('greyed')) return; el.classList.add('pressed'); });
  const release = () => el.classList.remove('pressed');
  el.addEventListener('pointerup', release);
  el.addEventListener('pointercancel', release);
  el.addEventListener('pointerleave', release);
}
let pushDeviceToken = null; // this device's APNs token, once registered
let pushInitDone = false;
// ---------- Push-registration diagnostics (v180) ----------
// Every step of the token-registration flow is recorded in pushDiag
// and posted to the server, because the Nov 23 failure (@neo on
// build 105: challenges 13-17 all 'no-token') was invisible — every
// failure path swallowed its error (empty registrationError listener,
// empty token-POST catch, register() throw returning false), and
// there was no Settings row to look at. The diag is what the server
// log shows when a token never arrives. Fields:
//   isCapacitor — running in the Capacitor shell (false on web)
//   plugin — the PushNotifications plugin is present (null = not
//     checked yet, false = missing from the native build)
//   permission — checkPermissions receive value ('granted' /
//     'denied' / 'prompt'), or 'check-failed: <msg>'
//   register — 'never' / 'called' / 'threw: <msg>'
//   registrationEvent — 'never' / 'fired' / 'error: <msg>'
//   tokenPost — 'never' / 'sent' / 'failed: <status or msg>' /
//     'skipped: no-session'
let pushDiag = { isCapacitor: false, plugin: null, permission: 'unknown', register: 'never', registrationEvent: 'never', tokenPost: 'never' };
function loadPushDiag() {
  try { const raw = localStorage.getItem('duello-push-diag'); if (raw) { const d = JSON.parse(raw); if (d && typeof d === 'object') Object.assign(pushDiag, d); } } catch {}
}
function savePushDiag() {
  try { localStorage.setItem('duello-push-diag', JSON.stringify(pushDiag)); } catch {}
}
function postPushDiag() {
  // Fire-and-forget: a diag failure must never break registration.
  // iOS only — web has no push, so a web snapshot would just be
  // log noise. The server logs the line, so a missing token is
  // diagnosable from the Render logs without the phone in hand.
  if (!IS_CAPACITOR || !token) return;
  try { api('/api/push/diag', { method: 'POST', body: JSON.stringify(pushDiag) }).catch(() => {}); } catch {}
}
function updatePushDiag(patch) {
  Object.assign(pushDiag, patch);
  savePushDiag();
  try { refreshPushStatusRow(); } catch {}
  postPushDiag();
}
// Pure: the Settings row's plain-language status for a diag
// snapshot. Tested in the v180 client harness (PU1).
function pushPrefOn() {
  // The server defaults the preference on; an older cached `me`
  // has no pushEnabled field, which also reads as on.
  return !me || me.pushEnabled !== false;
}
function refreshPushStatusRow() {
  // v183: the row is a normal Settings row now — white label "Push
  // notifications", grey right-justified "On"/"Off" (On = the token
  // actually reached the server). The long status text lives in the
  // drill-in (renderPushDetail), which repaints here too so it stays
  // live while open. Loads the persisted diag first so the row is
  // right even before init runs.
  loadPushDiag();
  const row = $('pushSettingRow'); if (!row) return;
  // Web: no push at all — the row stays hidden.
  row.classList.toggle('hidden', !IS_CAPACITOR || !pushPlugin());
  // v186: On only when the token actually reached the server AND
  // iOS permission is not denied — a token posted before the user
  // turned notifications off in iOS Settings must not read On.
  const v = $('pushSettingValue'); if (v) v.textContent = (pushDiag.tokenPost === 'sent' && pushDiag.permission !== 'denied') ? 'On' : 'Off';
  renderPushDetail();
}
// Pure: the Push drill-in's status + hint + Retry visibility for a
// diag snapshot. Tested in the v183 client harness (PU3).
function pushDetailContent(d) {
  d = d || {};
  // v186: denied takes precedence over registered — a token posted
  // before the user turned notifications off in iOS Settings must
  // show the denied state, not On.
  if (d.permission === 'denied') return { status: 'Push notifications are off.', hint: 'Turn them on in Phone Settings > Apps > Duello > Notifications.', retry: false };
  if (d.tokenPost === 'sent') return { status: 'Push notifications are on.', hint: 'Push notifications are controlled in your phone\u2019s settings.', retry: false };
  if (d.permission === 'prompt') return { status: 'Push notifications are not set up yet.', hint: 'Tap Retry to turn them on.', retry: true };
  return { status: 'Push notifications are off.', hint: 'Tap Retry to try again.', retry: true };
}
function renderPushDetail() {
  const s = $('pushDetailStatus'); if (!s) return;
  const c = pushDetailContent(pushDiag);
  s.textContent = c.status;
  const h = $('pushDetailHint'); if (h) { h.textContent = c.hint; h.classList.toggle('hidden', !c.hint); }
  const r = $('pushRetryBtn'); if (r) r.classList.toggle('hidden', !c.retry);
}
function openPushScreen() {
  loadPushDiag();
  renderPushDetail();
  renderPushPrefs();
  show('profilePushScreen');
  // v231 item 12: the fixed bottom back button's height drives the
  // fade mask + bottom padding (same as the Dictionary list).
  const pill = $('pushBackBtn');
  if (pill) $('profilePushScreen').style.setProperty('--dict-pill-h', pill.offsetHeight + 'px');
}
// v218 (Jeff, Nov 30, 2026): per-type push preferences — the four
// toggles on the Push Notifications screen. Defaults mirror the
// server columns (everything on except Marketing); a missing
// pushPrefs (an older cached me) reads the same way.
function pushPrefs() {
  const p = (me && me.pushPrefs) || {};
  return {
    challenges: p.challenges !== false,
    friendRequests: p.friendRequests !== false,
    puzzleReminders: p.puzzleReminders !== false,
    marketing: p.marketing === true,
  };
}
function renderPushPrefs() {
  const p = pushPrefs();
  const map = { challenges: 'pushPrefChallenges', friendRequests: 'pushPrefFriendRequests', puzzleReminders: 'pushPrefPuzzleReminders', marketing: 'pushPrefMarketing' };
  for (const k of Object.keys(map)) { const el = $(map[k]); if (el) el.classList.toggle('on', !!p[k]); }
}
async function setPushPref(key, on) {
  const el = $('pushPref' + key[0].toUpperCase() + key.slice(1));
  if (el) el.classList.toggle('on', !!on);
  try {
    const d = await api('/api/push/preference', { method: 'POST', body: JSON.stringify({ pref: key, enabled: !!on }) });
    if (me) { me.pushPrefs = (d && d.pushPrefs) || Object.assign(pushPrefs(), { [key]: !!on }); persistMe(); }
    renderPushPrefs();
  } catch {
    // A failed save reverts the switch instead of lying about it.
    renderPushPrefs();
    const h = $('pushDetailHint'); if (h) { h.textContent = 'Could not save the push setting. Check your connection and try again.'; h.classList.remove('hidden'); }
  }
}
function refreshPushToggle() {
  // v180: the old toggle is gone; the Push row owns the status now.
  // Kept as a wrapper so older call sites (gear, setPushEnabled)
  // keep working unchanged.
  refreshPushStatusRow();
}
function setPushNote(msg) {
  const n = $('pushSettingNote'); if (!n) return;
  n.textContent = msg || '';
  n.classList.toggle('hidden', !msg);
}
let pushRegisterInFlight = false;
async function registerPushToken() {
  // Ask iOS for a device token (only after the user has granted
  // permission) and hand it to the server. The 'registration'
  // listener below does the actual send; this just starts it.
  // v180: the attempt is recorded in pushDiag, and a second call
  // while one is in flight is a no-op — the foreground retry and
  // the Settings tap share this guard, so a retry can never stack
  // registrations.
  const P = pushPlugin(); if (!P) return false;
  if (pushRegisterInFlight) return false;
  pushRegisterInFlight = true;
  updatePushDiag({ register: 'called' });
  try { await P.register(); return true; }
  catch (e) {
    updatePushDiag({ register: 'threw: ' + (e && e.message ? e.message : 'unknown error') });
    return false;
  } finally { pushRegisterInFlight = false; }
}
async function setPushEnabled(on) {
  const P = pushPlugin();
  if (on) {
    // Turning on asks iOS first: without permission there is no
    // token and nothing to send. Check first — a denied permission
    // never re-prompts, so a doomed requestPermissions call would
    // just look like a dead toggle; say where to fix it instead.
    if (!P) { setPushNote('Push notifications need the Duello app.'); return; }
    let perm = null;
    try { perm = await P.checkPermissions(); } catch { perm = null; }
    if (perm && perm.receive === 'denied') {
      setPushNote('Notifications are off for Duello — turn them on in Phone Settings > Apps > Duello > Notifications to get challenge alerts.');
      refreshPushToggle();
      return;
    }
    try { perm = await P.requestPermissions(); } catch { perm = null; }
    if (!perm || perm.receive !== 'granted') {
      setPushNote('Notifications are off for Duello — turn them on in Phone Settings > Apps > Duello > Notifications to get challenge alerts.');
      refreshPushToggle();
      return;
    }
    // The preference POST is no longer swallowed: if it fails, the
    // toggle stays where it was and says so, instead of flipping
    // locally and flipping back on the next profile re-warm.
    try { await api('/api/push/preference', { method: 'POST', body: JSON.stringify({ enabled: true }) }); }
    catch { setPushNote('Could not save the push setting. Check your connection and try again.'); refreshPushToggle(); return; }
    if (me) { me.pushEnabled = true; persistMe(); }
    setPushNote('');
    refreshPushToggle();
    await registerPushToken();
    return;
  }
  // Turning off: the server stops sending for this user, and this
  // device's token is removed so a stale token can never fire.
  try { await api('/api/push/preference', { method: 'POST', body: JSON.stringify({ enabled: false }) }); }
  catch { setPushNote('Could not save the push setting. Check your connection and try again.'); refreshPushToggle(); return; }
  if (pushDeviceToken) { try { await api('/api/push/token/delete', { method: 'POST', body: JSON.stringify({ token: pushDeviceToken }) }); } catch {} }
  if (me) { me.pushEnabled = false; persistMe(); }
  setPushNote('');
  refreshPushToggle();
}
// v192: a push tap that arrives before the session is ready, or
// whose fetch blips, is stashed — not dropped. The tap used to
// silently do nothing when the fetch failed (the app merely
// opened), because the listener only attached at the end of boot
// and openChallengeFromPush returned on the first null list.
// The stash is re-checked by the 5s poll (checkIncomingChallenges)
// and after sign-in, so the window lands within one cycle.
async function openChallengeFromPush(challengeId) {
  // A push tap opens the accept/decline window for that challenge.
  // The challenge may already be gone (declined, cancelled, timed
  // out) — then the Friends page is the right landing spot, where
  // the row sits if it is still waiting.
  if (challengeId == null) return;
  if (!token) { try { localStorage.setItem('duello-pending-push-challenge', String(challengeId)); } catch {} return; }
  let list = null;
  for (let attempt = 0; attempt < 3 && !list; attempt++) {
    try { list = await fetchIncomingChallenges(); } catch { list = null; }
    if (!list && token && attempt < 2) await new Promise(r => setTimeout(r, 700));
  }
  if (!list) { if (token) { try { localStorage.setItem('duello-pending-push-challenge', String(challengeId)); } catch {} } return; }
  const c = list.find(x => Number(x.id) === Number(challengeId));
  if (!c) { show('friendsScreen'); return; }
  try { localStorage.removeItem('duello-pending-push-challenge'); } catch {}
  maybeShowChallengeModal([c]);
  // maybeShowChallengeModal holds the window while a game is active;
  // the tap still lands on the Friends page, where the row is.
  if (!challengeModalChallenge) show('friendsScreen');
}
// v218: a friend-request push tap lands on the Friends page,
// where incoming requests sit at the top — the same landing as
// the Friends tab (showFriendsTab re-renders the requests list).
function openFriendRequestsFromPush() {
  showFriendsTab();
}
function maybeOpenPushChallenge() {
  try {
    const raw = localStorage.getItem('duello-pending-push-challenge'); if (!raw) return;
    if (!token) return;
    if (game && game.status === 'active') return;
    if (challengeModalChallenge) return;
    localStorage.removeItem('duello-pending-push-challenge');
    openChallengeFromPush(Number(raw));
  } catch {}
}
function initPushNotifications() {
  // Runs once, after sign-in: registers the plugin listeners and,
  // when the preference is on and iOS permission is already
  // granted, (re-)registers the token — tokens can change between
  // launches. Never prompts on its own: a never-asked permission
  // waits for the Settings toggle.
  // v180: every step is recorded in pushDiag (persisted + posted to
  // /api/push/diag) — the Nov 23 failure was invisible because the
  // registrationError listener was empty, the token-POST catch was
  // empty, and register() throwing just returned false.
  loadPushDiag();
  updatePushDiag({ isCapacitor: !!IS_CAPACITOR, plugin: !!pushPlugin() });
  if (pushInitDone || !IS_CAPACITOR) return;
  const P = pushPlugin();
  if (!P) return;
  pushInitDone = true;
  try {
    P.addListener('registration', async (t) => {
      pushDeviceToken = (t && t.value) || null;
      if (!pushDeviceToken) { updatePushDiag({ registrationEvent: 'fired', tokenPost: 'failed: empty-token' }); return; }
      if (!token) { updatePushDiag({ registrationEvent: 'fired', tokenPost: 'skipped: no-session' }); return; }
      updatePushDiag({ registrationEvent: 'fired' });
      try {
        await api('/api/push/token', { method: 'POST', body: JSON.stringify({ token: pushDeviceToken, platform: 'ios' }) });
        updatePushDiag({ tokenPost: 'sent' });
      } catch (e) {
        updatePushDiag({ tokenPost: 'failed: ' + (e && e.status ? 'http-' + e.status : (e && e.message ? e.message : 'network error')) });
      }
    });
    P.addListener('registrationError', (e) => {
      updatePushDiag({ registrationEvent: 'error: ' + (e && (e.error || e.message) ? (e.error || e.message) : 'unknown error') });
    });
    P.addListener('pushNotificationReceived', (notification) => {
      // Foreground: the 5s poll already shows the window, but a
      // fresh fetch makes it appear at once instead of on the
      // next tick.
      const d = (notification && notification.data) || {};
      // v285: an accept push while the app is open (but not on the
      // waiting screen — that poll owns the join) opens the game.
      if (d.type === 'challenge-accepted' && d.gameId != null) { openAcceptedGameFromPush(d.gameId); return; }
      try { checkIncomingChallenges(); } catch {}
    });
    P.addListener('pushNotificationActionPerformed', (action) => {
      const d = (action && action.notification && action.notification.data) || {};
      if (d.type === 'challenge' && d.challengeId != null) openChallengeFromPush(d.challengeId);
      // v285: tapping "@X accepted your challenge" opens the live
      // game (stashed first, so a cold start or an active game
      // defers it to the poll instead of losing it).
      else if (d.type === 'challenge-accepted' && d.gameId != null) openAcceptedGameFromPush(d.gameId);
      else if (d.type === 'friend-request') openFriendRequestsFromPush();
    });
  } catch (e) {
    updatePushDiag({ registrationEvent: 'error: ' + (e && e.message ? e.message : 'listener attach failed') });
  }
  // Re-register when the preference is on and permission is already
  // granted — this is what refreshes a rotated token. v152: there
  // is no Settings toggle any more, so a 'prompt' (never asked)
  // permission gets one request at app setup (see
  // maybeRequestPushAtSetup), never twice.
  if (pushPrefOn() && token) {
    P.checkPermissions().then((perm) => {
      const recv = (perm && perm.receive) || 'unknown';
      updatePushDiag({ permission: recv });
      if (recv === 'granted') registerPushToken();
      else if (recv === 'prompt') maybeRequestPushAtSetup();
      else if (recv === 'denied') removePostedPushToken();
    }).catch((e) => {
      updatePushDiag({ permission: 'check-failed: ' + (e && e.message ? e.message : 'unknown error') });
    });
  }
}
// v185: Universal Links — when a duellogame.com/?puzzle=... link is
// tapped and the installed app opens, Capacitor fires 'appUrlOpen'
// with the URL (warm start and cold start — the plugin delivers the
// launch URL once the listener is attached, so this is registered
// early, next to initPushNotifications). A puzzle param opens the
// Daily Puzzle, exactly like the web ?puzzle deep link; any other URL
// is a no-op (normal Home boot). The param is only presence-checked
// with a regex, not new URL — the harness vm has no URL global.
let appUrlOpenInitDone = false;
function appPlugin() {
  try {
    return (typeof window !== 'undefined' && window.Capacitor && window.Capacitor.Plugins) ? (window.Capacitor.Plugins.App || null) : null;
  } catch { return null; }
}
function initAppUrlOpenListener() {
  if (appUrlOpenInitDone || !IS_CAPACITOR) return;
  const A = appPlugin(); if (!A) return;
  appUrlOpenInitDone = true;
  try {
    A.addListener('appUrlOpen', (data) => {
      try {
        const url = data && data.url ? String(data.url) : '';
        if (!url) return;
        if (/[?&]puzzle(?:=|&|$)/.test(url)) { openDailyPuzzle(); return; }
        // v187: a shared friend / text-challenge link tapped in
        // Messages opens the app with the same query. The URL
        // itself is not in window.location (capacitor://), so the
        // username is stashed and the deep link processes from
        // the stash, exactly like the web load path.
        const fm = url.match(/[?&]friend=([^&]*)/);
        if (fm) { try { localStorage.setItem('duello-pending-friend', decodeURIComponent(fm[1])); } catch {} try { maybeOpenFriendDeepLink(); } catch {} return; }
        const cm = url.match(/[?&]challenge=([^&]*)/);
        if (cm) { try { localStorage.setItem('duello-pending-challenge', decodeURIComponent(cm[1])); } catch {} try { maybeOpenChallengeDeepLink(); } catch {} return; }
        // v190: an invite link (?invite=<inviter>) opens the app
        // the same way — stash it and let the deep link process
        // from the stash, exactly like the web load path.
        const im = url.match(/[?&]invite=([^&]*)/);
        if (im) { try { localStorage.setItem('duello-pending-invite', decodeURIComponent(im[1])); } catch {} try { maybeOpenInviteDeepLink(); } catch {} return; }
      } catch {}
    });
  } catch {}
}
// v180: retry the registration when the app comes back to the
// foreground and the diag says the token never landed — a first
// launch can hit a transient failure (no network, plugin not yet
// ready) and nothing ever retried it until a full restart. One
// attempt per return (the visibilitychange handler calls this once),
// permission re-checked fresh, and never while a registration is
// already in flight (registerPushToken guards that). A 'prompt'
// permission is left alone — the setup ask owns prompting, once.
// v186: iOS permission was turned off after a token was posted —
// the stored token can never produce a visible notification, and
// the row must stop claiming On. Delete the server-side token via
// the same /api/push/token/delete call setPushEnabled(false) uses
// (no token value on a fresh launch: the endpoint deletes all of
// the user's tokens when the body has none) and clear tokenPost so
// a later re-grant re-registers from scratch. The server preference
// is deliberately left alone — flipping it off would stop init's
// launch re-check (pushPrefOn gate) and the user could never come
// back just by re-enabling in iOS Settings.
async function removePostedPushToken() {
  if (!pushDiag || pushDiag.tokenPost !== 'sent') return;
  try { await api('/api/push/token/delete', { method: 'POST', body: JSON.stringify({ token: pushDeviceToken || '' }) }); } catch {}
  pushDeviceToken = null;
  updatePushDiag({ tokenPost: 'never' });
}
async function retryPushRegistration() {
  if (!IS_CAPACITOR || !token) return;
  const P = pushPlugin(); if (!P) return;
  // v186: permission is re-checked on EVERY foreground return,
  // even when a token was posted — the old early return on
  // tokenPost 'sent' meant a flip to denied in iOS Settings was
  // never picked up until a full restart.
  let perm = null;
  try { perm = await P.checkPermissions(); }
  catch (e) { updatePushDiag({ permission: 'check-failed: ' + (e && e.message ? e.message : 'unknown error') }); return; }
  const recv = (perm && perm.receive) || 'unknown';
  updatePushDiag({ permission: recv });
  if (recv === 'denied') { await removePostedPushToken(); return; }
  if (pushDiag.tokenPost === 'sent') return;
  if (recv === 'granted') await registerPushToken();
}
// v152: push is requested once at app setup (the Settings toggle is
// gone). Safe to call any time — the flag makes it ask at most once,
// and setPushEnabled re-checks the permission first, so a denied
// permission never re-prompts.
function maybeRequestPushAtSetup() {
  if (!IS_CAPACITOR || !token) return;
  const P = pushPlugin(); if (!P) return;
  try { if (localStorage.getItem('duello-push-setup-asked')) return; localStorage.setItem('duello-push-setup-asked', '1'); } catch { return; }
  setPushEnabled(true).catch(() => {});
}
function showFriendsTab() {
  lbScope = 'friends';
  $('lbFriendsTab').classList.add('active'); $('lbGlobalTab').classList.remove('active');
  show('friendsScreen'); renderFriendsUI();
}
$('tabFriends').onclick = () => { hapticLight(); showFriendsTab(); };
$('lbFriendsTab').onclick = () => { lbScope = 'friends'; $('lbFriendsTab').classList.add('active'); $('lbGlobalTab').classList.remove('active'); renderFriendsUI(); };
$('lbGlobalTab').onclick = () => { lbScope = 'global'; deleteMode = false; $('lbGlobalTab').classList.add('active'); $('lbFriendsTab').classList.remove('active'); renderFriendsUI(); };
// v190: Invite Friends to Duello — the button no longer starts
// a text challenge; it invites a new player. The link takes them
// to sign-up, and creating their account makes them your friend
// automatically (POST /api/friends/invite-accept). The old
// ?challenge= links keep working — only the button changed.
$('challengeTextBtn').onclick = async () => {
  hapticLight();
  if (!me) await loadMe();
  if (!me) return;
  const msg = 'Let\'s be friends on Duello!⚔️ https://duellogame.com/?invite=' + encodeURIComponent(me.username);
  // v200: the sms: jump backgrounds the app at once, which can
  // swallow the haptic bridge call before the buzz plays — the
  // buzz was wired here since v199 but Jeff never felt it.
  // Give the buzz a beat (80ms, imperceptible) before leaving.
  setTimeout(() => { shareText(msg); }, 80);
};
$('friendsPencil').onclick = () => { if (lbScope !== 'friends') return; deleteMode = !deleteMode; friendsStale = true; renderFriendsUI(); };
async function runFriendSearch() {
  // A leading @ is stripped: typing "@neo" searches for neo, so
  // the @ in a displayed handle never makes a search miss.
  const q = $('friendSearch').value.trim().toLowerCase().replace(/^@+/, ''); const el = $('friendSearchResults');
  // An empty query clears the old results at once; a real query
  // keeps the last results up until the new ones are ready, so
  // typing never flashes the list away.
  if (!q) { el.innerHTML = ''; return; }
  // A newer keystroke supersedes this search: a slow reply must
  // not overwrite the results of the query typed after it.
  const mySearch = ++friendSearchSeq;
  // loadMe sends a dead session to sign-in and returns false;
  // don't run a search on a rejected session.
  if (!(await loadMe())) return;
  if (mySearch !== friendSearchSeq) return;
  // Server search, not the top-25 leaderboard: a new account at
  // 1000 Elo is below the top 25 and was unfindable before.
  let users = null, searchFallback = false, searchFailReason = '', searchOffline = false;
  try { const d = await api('/api/users/search?q=' + encodeURIComponent(q)); users = d.users || []; }
  catch (err) {
    // A dead session goes to sign-in, never to the fallback: the
    // fallback only masks it, and the top-25 list is where a real
    // account below the top 25 looks unfindable. Anything else
    // falls back, and the note names the failure so the next
    // report says exactly what broke.
    if (deadSession(err)) return;
    searchFallback = true;
    searchFailReason = (err && err.message) || 'network error';
    // Offline (v107): the search cannot reach the server, so the
    // note says exactly that — not "search isn't working". The
    // fallback rows below still come from the last-known
    // leaderboard (item 5) when there is one.
    searchOffline = isOffline() || /failed to fetch|network/i.test(searchFailReason);
    const rows = await ensureGlobalRows();
    users = rows.filter(u => (`${u.firstName || ''} ${u.lastName || ''}`.toLowerCase().includes(q) || u.username.toLowerCase().includes(q)));
  }
  if (mySearch !== friendSearchSeq) return;
  // Build the new results off-DOM, then swap them in one go, so
  // the old results stay visible until the new ones are ready.
  const frag = document.createDocumentFragment();
  if (searchFallback) {
    const note = document.createElement('div'); note.className = 'small';
    note.textContent = searchOffline ? 'Search requires an internet connection.' : `Search isn't working (${searchFailReason}) — showing top players only.`;
    frag.appendChild(note);
  }
  // At most the 5 most relevant results (the server already
  // ranks and caps at 5; this caps the fallback too).
  users.slice(0, 5).forEach(u => {
    // Search rows are leaderboard rows, not a compact variant:
    // pfp | name over username | Elo — no rank column at all.
    const r = toLbRow(u);
    // The search fallback (top-25 rows) carries the leaderboard
    // rank, which is the true Global one — tag it so the profile
    // window shows it at once. Server search results have no
    // rank, so those still fetch on first open.
    if (u.rank != null) r.globalRank = u.rank;
    const row = document.createElement('div'); row.className = 'lb-row no-rank' + (r.isYou ? ' you' : '');
    // Search rows show no action at all (Jeff, Dec 8, 2026): just
    // pfp | name over username | Elo. Adding a friend happens from
    // the profile card, not the row.
    row.innerHTML = lbRowHTML(r, '', { hideRank: true });
    frag.appendChild(row);
    // v205: the whole row is tappable — tapping anywhere (Elo, pfp,
    // the rest of the row) opens their profile card.
    row.onclick = () => openPersonModal(r);
    row.style.cursor = 'pointer';
  });
  el.innerHTML = '';
  el.appendChild(frag);
  // Same stalled-photo swap as the leaderboard lists.
  armPfpTimeouts();
  // Results live for 10 seconds, then vanish and the search bar
  // empties itself. Typing again restarts the clock (the input
  // listener clears this timer).
  if (friendSearchClearTimer) clearTimeout(friendSearchClearTimer);
  friendSearchClearTimer = setTimeout(() => { $('friendSearch').value = ''; el.innerHTML = ''; }, 10000);
}
let friendSearchTimer = null, friendSearchClearTimer = null, friendSearchSeq = 0;
$('friendSearch').addEventListener('input', () => {
  clearTimeout(friendSearchTimer);
  clearTimeout(friendSearchClearTimer);
  friendSearchTimer = setTimeout(runFriendSearch, 250);
});

// A rejected session anywhere means the token is dead (the
// password was changed elsewhere, or the account signed out on
// another device). Send the user to sign-in instead of letting
// every list quietly go empty. Returns true when it redirected.
// The v61 fix only covered loadMe with no cached user — but
// loadMe short-circuits once `me` is set, so a session that
// dies after that kept degrading everything silently.
function deadSession(err) {
  if (err && err.message === 'Not signed in.') {
    token = ''; storeDel('duello_token'); me = null; profileData = null;
    wipeAccountScreens(); setAuthMode('signin'); show('authScreen');
    return true;
  }
  return false;
}
async function loadMe() {
  // Real /api/me, but cached: the scoreboard Elo comes from game.player
  // on each game response, so call sites must not pay a request per play.
  if (me) return true;
  try { const d = await api('/api/me'); me = d.user; persistMe(); return true; }
  catch (err) {
    if (deadSession(err)) return false;
    // Offline (v106): fall back to the persisted user, so bot games can
    // still start and the local Elo is known without a round-trip.
    const stored = loadPersistedMe();
    if (stored) { me = stored; return true; }
    return !!token;
  }
}
$('playBotsBtn').onclick = () => { hapticLight(); show('botScreen'); };
$('playFriendsBtn').onclick = () => { hapticLight(); showFriendsTab(); };
// v195: after today is solved, the button opens the past-puzzle log
// instead of today's board (today is the top row of the log).
$('dailyPuzzleBtn').onclick = () => {
  hapticLight();
  if (puzzleSolvedDates().has(localDateKey(new Date()))) openPuzzleLog();
  else openDailyPuzzle();
};
// v325 (Jeff, Dec 18, 2026): Puzzle Quest opens the forest map.
// v199 (ADD-ON 6): the 8 big buttons depress while held —
// the 5 home buttons, the 2 bot buttons, Invite Friends.
// (enablePress is defined near hapticLight, above.)
$('questBtn').onclick = () => { hapticLight(); openQuestMap(); };
// v325: the map's back arrow returns home; Play opens the puzzle
// the knight stands on. v327: a node tap hops him there first
// (questRunHop, always 1.5s) — the post-win hop on map return is
// the same function.
$('questMapBackBtn').onclick = () => { hapticLight(); questClearFrogTimer(); show('homeScreen'); };
$('questPlayBtn').onclick = () => { hapticLight(); openQuestPuzzle(); };
enablePress($('questPlayBtn'));
// v327: the Free limit banner — tap outside (the dim) dismisses
// it, like the ending overlay; Go Pro upgrades and opens the
// puzzle the knight stands on.
$('questLimitDim').onclick = () => { hapticLight(); questHideLimitBanner(); };
$('questLimitGoProBtn').onclick = async () => { hapticLight(); await setPro(true); questHideLimitBanner(); openQuestPuzzle(); };
// v327: the boss loss is inline now — Play Again lives in the
// dock (puzzleBoardBossAgainBtn), not in the gone overlay. It
// advances to the next boss puzzle in the queue and opens it — a
// fresh attempt, so the 5s boss countdown runs first.
$('puzzleBoardBossAgainBtn').onclick = () => { hapticLight(); questAdvanceBossQueue(); openQuestPuzzle(); };
// v326: the ending overlay stays until tapped — then the knight is
// back at the boss node (selected=10) on the beaten map.
$('questEndingOverlay').onclick = () => { hapticLight(); const o = $('questEndingOverlay'); if (o) o.classList.add('hidden'); renderQuestMap(); };
['playOnlineBtn', 'playFriendsBtn', 'playBotsBtn', 'dailyPuzzleBtn', 'questBtn', 'competitiveBtn', 'fishstickBtn', 'challengeTextBtn', 'profileShareBtn'].forEach((id) => enablePress($(id)));
$('puzzleLogBackBtn').onclick = () => goBackTo('homeScreen');
// v231 item 10b: endless scroll — the window scroll listener shows
// the next 7 log rows when the log screen is showing and the scroll
// reaches near the bottom (the count resets every time the log
// opens — see openPuzzleLog).
function maybeLoadMorePuzzleLog() {
  if ($('puzzleLogScreen').classList.contains('hidden')) return;
  if (puzzleLogShown >= puzzleLogKeys.length) return;
  if ((window.innerHeight + window.scrollY) < (document.documentElement.scrollHeight - 400)) return;
  puzzleLogShown += 7;
  renderPuzzleLog();
}
window.addEventListener('scroll', maybeLoadMorePuzzleLog, { passive: true });
// v149: on Free the Pro badge is replaced by this pill, which opens
// the Duello Pro settings page.
$('homeUpgradePill').onclick = () => { hapticLight(); openProScreen('homeScreen'); };
$('puzzleBoardExitBtn').onclick = () => { if (puzzleBoardState && puzzleBoardState.quest) closeQuestPuzzle(); else closeDailyPuzzle(); };
$('puzzleBoardRecallBtn').onclick = puzzleBoardRecall;
$('puzzleBoardShuffleBtn').onclick = puzzleBoardShuffle;
$('puzzleBoardShareBtn').onclick = puzzleBoardShare;
$('puzzleBoardHintBtn').onclick = puzzleBoardHint;
// v327: the QUEST Hint button — armButton is the exact in-game
// SURE? confirm (passBtn '-30s', forfeitBtn): first tap arms to
// SURE? + "1 per day" subtext for 3s, second tap confirms.
$('puzzleBoardQuestHintBtn').onclick = armButton($('puzzleBoardQuestHintBtn'), questHintButtonLabel, questHintConfirm, '1 per day');
// v148: the rack has no delegated click any more — rack-tile taps
// select via the pointerup handler in enablePuzzleRackDrag, and a
// delegated click would double-toggle after it.
// v152: Share replaces Play again — wired just above with the other
// puzzle controls.
// v148: the board click is guarded by suppressNextClick (like the
// real game's cell.onclick) so a drag's trailing click does not
// also fire a tap.
// v307 (Jeff, Dec 15, 2026): puzzle tap-to-place is instant too —
  // same press-not-lift fix as the game board (see the cell
  // pointerdown above). The click stays as the fallback.
  $('puzzleBoard').addEventListener('pointerdown', (e) => { if (e.button !== 0) return; const c = e.target.closest('.cell'); if (!c) return; const r = +c.dataset.r, col = +c.dataset.c;
    // v310: a press on a placed tile starts its drag (enablePuzzlePlacedDrag)
    // and its tap-recall lands on pointerup — the press must not recall
    // here. v307 called puzzleBoardTapCell on press, which recalled the
    // tile in state while puzzleDragLive blocked the render, and the
    // pointerup recall then found the tile already gone and rendered
    // nothing — the tap looked dead and state/display drifted apart.
    const st = puzzleBoardState; if (st && st.placed.some(p => p.row === r && p.col === col)) return;
    puzzleBoardTapCell(r, col); });
  // v327 (Jeff, Dec 19, 2026): the click fallback is PLACE-ONLY —
  // the game's exact guard (game cell.onclick only places when
  // selectedRack !== null). The pointerdown above places the tile
  // and renderPuzzleBoard rebuilds the board, so the trailing click
  // retargets onto the cell now holding the JUST-PLACED tile — and
  // the old unconditional fallback called the bidirectional
  // puzzleBoardTapCell again, which recalled it. The tile looked
  // "instantly returned to the deck" in quest puzzles (and in
  // headless Chrome the same double-fire hit Daily). After a
  // pointerdown place selected is null, so the retargeted click
  // no-ops; a click with no pointerdown (keyboard/assistive) still
  // places, because the selection persists.
  $('puzzleBoard').onclick = (e) => { if (suppressNextClick) { suppressNextClick = false; return; } const st = puzzleBoardState; if (!st || st.selected == null) return; const c = e.target.closest('.cell'); if (c) puzzleBoardTapCell(+c.dataset.r, +c.dataset.c); };
// Matchmaking, not an instant game: Play Online (the globe) shows a
// searching screen that ticks for a random 2-3 seconds, then makes
// the match. Cancel, or any navigation away, abandons the search.
// Challenging a friend reuses the same screen: it says "Waiting for
// {name} to accept…" instead, ticks 5-7 seconds, and the friend
// accepts half the time — a simulated accept/decline, because a
// persona has no real app for the request to pop up on. A real friend's phone would need the
// friends backend to deliver it; until then a real player just
// never answers, and the screen says so plainly instead of
// hanging on the wait.
// Offline signal for UI copy (v107): navigator.onLine is false in
// airplane mode and on a dead connection. It can lie on captive
// portals, but for "what should the screen say" it is the right
// signal — the game-start path still falls back to the local engine
// on any fetch failure, whatever this says.
function isOffline() {
  return (typeof navigator !== 'undefined' && navigator.onLine === false);
}
let searchTimer = null, searchingActive = false;
let searchMode = 'random', challengePersona = null, liveChallengeId = null;
// v182: the three blue dots pulse while waiting for an answer; once
// a challenge is declined (or ends any other way) they stop and sit
// dimmed instead of looping forever next to the "declined" line.
function stopSearchingDots() { const d = document.querySelector('.searching-dots'); if (d) d.classList.add('stopped'); }
function startSearchingDots() { const d = document.querySelector('.searching-dots'); if (d) d.classList.remove('stopped'); }
function cancelSearch() {
  // Leaving the Play Online queue (v123, item 4): only if a search
  // was actually in progress — cancelSearch also runs on every
  // navigation (show()), so an unconditional cancel would POST on
  // every screen change. Withdrawing from the matchmaking search
  // removes the player from the queue, so a cancelled search never
  // pairs them after they walked away.
  if (searchingActive) api('/api/matchmaking/cancel', { method: 'POST' }).catch(() => {});
  searchingActive = false; challengePersona = null; searchMode = 'random';
  // v193: a pending join retry dies with the search — the game id
  // must never fire later from a stale button.
  joinRetryGameId = null;
  // never sits stale on the recipient's Friends page — and an
  // accepted challenge can never strand them in a game alone.
  // (show() calls this on any navigation away, and the Cancel
  // button calls it too; the accept/decline/timeout paths clear
  // liveChallengeId themselves first.)
  if (liveChallengeId) { const id = liveChallengeId; liveChallengeId = null; api(`/api/challenges/${id}/cancel`, { method: 'POST' }).catch(() => {}); }
  if (searchTimer) { clearTimeout(searchTimer); searchTimer = null; }
  $('searchingText').textContent = 'Searching for opponent…';
  $('searchCancelBtn').textContent = 'Cancel';
  startSearchingDots();
}
function startSearching() {
  cancelSearch();
  searchingActive = true;
  show('searchingScreen');
  // Play Online (v123, item 4; v171: 5s): 5 seconds of real-person search.
  // The queue is polled once a second; a match joins the human game
  // at once. No match in 5s -> a persona is assigned (one of the 500
  // fake "human" players), and the game counts as human stats.
  const SEARCH_MS = 5000, POLL_MS = 1000;
  let searchStartedAt = 0;
  // Offline (v107): a persona opponent cannot be found without a
  // connection, so the screen says so plainly instead of pretending
  // to search — and the match waits, re-checking every 2s, until the
  // connection is back instead of firing a match that fails silently.
  const waitForConnection = () => {
    if (!searchingActive) return;
    if (isOffline()) {
      // v107: the offline searching note reads exactly this string.
      $('searchingText').textContent = 'searching for internet connection';
      searchTimer = setTimeout(waitForConnection, 2000);
      return;
    }
    $('searchingText').textContent = 'Searching for opponent…';
    searchStartedAt = Date.now();
    pollMatchmaking();
  };
  const pollMatchmaking = async () => {
    if (!searchingActive) return;
    if (isOffline()) { waitForConnection(); return; }
    try {
      const r = await api('/api/matchmaking/search', { method: 'POST' });
      if (!searchingActive) return;
      if (r && r.matched && r.gameId) {
        searchingActive = false; searchTimer = null;
        api('/api/matchmaking/cancel', { method: 'POST' }).catch(() => {});
        await joinChallengeGame(r.gameId);
        return;
      }
    } catch (e) { /* a failed poll is not a failed search: keep looking */ }
    if (Date.now() - searchStartedAt >= SEARCH_MS) {
      searchingActive = false; searchTimer = null;
      api('/api/matchmaking/cancel', { method: 'POST' }).catch(() => {});
      startGame('persona');
      return;
    }
    searchTimer = setTimeout(pollMatchmaking, POLL_MS);
  };
  waitForConnection();
}
async function startChallenge(r) {
  cancelSearch();
  searchingActive = true; searchMode = 'challenge'; challengePersona = r;
  const first = r.name.split(' ')[0];
  $('searchingText').textContent = `Waiting for ${first} to accept…`;
  show('searchingScreen');
  if (!r.isPersona) {
    // A real challenge goes through the friends backend: the
    // recipient sees it at the top of their Friends page and
    // accepts or declines there. Wait up to 60 seconds, polling
    // the challenge every 1 second (v217 item 7: was 2s — the
    // challenger learns of the accept up to 2s sooner now); Cancel
    // (or the timeout) withdraws it so it never sits stale on their
    // page.
    // Sync first (v111): the challenge is created from the server
    // Elo, so finished offline games must land before it goes out.
    if (!isOffline()) await syncBeforeOnlinePlay();
    let challengeId = null;
    try {
      const d = await api('/api/challenges', { method: 'POST', body: JSON.stringify({ username: r.username }) });
      challengeId = d.id;
    } catch (e) {
      if (!searchingActive) return;
      searchingActive = false; searchTimer = null;
      $('searchingText').textContent = (e && e.message) || `Couldn't reach ${first} right now.`;
      stopSearchingDots();
      $('searchCancelBtn').textContent = 'Back to Friends';
      return;
    }
    // The user may have tapped Cancel while the send was in flight:
    // the challenge now exists on the server, so withdraw it at
    // once instead of leaving it on the recipient's page.
    if (!searchingActive) { try { await api(`/api/challenges/${challengeId}/cancel`, { method: 'POST' }); } catch {} return; }
    liveChallengeId = challengeId;
    let waited = 0;
    const pollChallenge = async () => {
      if (!searchingActive) return;
      try {
        const ch = await api(`/api/challenges/${challengeId}`);
        if (!searchingActive) return;
        if (ch.status === 'accepted' && ch.gameId) { searchingActive = false; searchTimer = null; liveChallengeId = null; joinChallengeGame(ch.gameId); return; }
        if (ch.status === 'declined') { searchingActive = false; searchTimer = null; liveChallengeId = null; $('searchingText').textContent = `${first} declined the challenge.`; stopSearchingDots(); $('searchCancelBtn').textContent = 'Back to Friends'; return; }
        if (ch.status !== 'pending') { searchingActive = false; searchTimer = null; liveChallengeId = null; $('searchingText').textContent = `That challenge ended.`; stopSearchingDots(); $('searchCancelBtn').textContent = 'Back to Friends'; return; }
      } catch {}
      waited += 1000;
      if (waited >= CHALLENGE_WAIT_MS) {
        searchingActive = false; searchTimer = null; liveChallengeId = null;
        // v194: the accept may have landed while the last poll was in
        // flight — one final check before withdrawing, so an accept
        // can never strand the recipient in a game the challenger
        // never joins.
        try {
          const ch = await api(`/api/challenges/${challengeId}`);
          if (ch && ch.status === 'accepted' && ch.gameId) { joinChallengeGame(ch.gameId); return; }
        } catch {}
        try { await api(`/api/challenges/${challengeId}/cancel`, { method: 'POST' }); } catch {}
        $('searchingText').textContent = `${first} didn't answer — they may not be in the app right now.`;
        stopSearchingDots();
        $('searchCancelBtn').textContent = 'Back to Friends';
        return;
      }
      if (searchingActive) searchTimer = setTimeout(pollChallenge, 1000);
    };
    searchTimer = setTimeout(pollChallenge, 1000);
    return;
  }
  searchTimer = setTimeout(() => {
    if (!searchingActive) return;
    searchingActive = false; searchTimer = null;
    if (Math.random() < 0.5) {
      startGame('persona', r.id);
    } else {
      $('searchingText').textContent = `${first} declined the challenge.`;
      stopSearchingDots();
      $('searchCancelBtn').textContent = 'Back to Friends';
    }
  }, 5000 + Math.floor(Math.random() * 2000));
}
// Join a real-player game that already exists (an accepted
// challenge): load it and run the same countdown start as a
// fresh game. One retry on the load: the accept just created
// the row, so a single blip must not strand the player on the
// Friends page with the challenge already gone.
// v193: if the load fails even after the retry, say so plainly
// and offer a Retry — the recipient may already be sitting in
// the game while the challenger stares at a stale "Waiting for
// X to accept…" screen. joinRetryGameId carries the game id to
// the Cancel button, which becomes Retry until the join lands.
let joinRetryGameId = null;
// v194: the searching screen doubles as the join-error screen —
// Retry re-runs the join for this game id (see the Cancel button
// handler), Back to Friends gives up.
function showJoinRetry(gameId) {
  joinRetryGameId = gameId;
  show('searchingScreen');
  $('searchingText').textContent = `Couldn't open the game. Check your connection and tap Retry.`;
  stopSearchingDots();
  $('searchCancelBtn').textContent = 'Retry';
}
function showGameGone() {
  joinRetryGameId = null;
  show('searchingScreen');
  $('searchingText').textContent = `That game is no longer available.`;
  stopSearchingDots();
  $('searchCancelBtn').textContent = 'Back to Friends';
}
async function joinChallengeGame(gameId) {
  // v314: a challenge accepted while a word-list review was open
  // abandons that review — the modal never reopens, so its scroll
  // lock must be released here, or the body stays position:fixed
  // and every screen freezes with no modal visible.
  // enterGameScreen clears reviewMode below but never touched the
  // lock (that was the leak). Releasing a holder that isn't held
  // is a no-op, so this is safe on every other entry too.
  // v317 (audit, strand path 1 — the most likely freeze): the same
  // applies to the person card — a challenge accepted while it was
  // open left it VISIBLE over the new game, holder held, body
  // frozen until dismissed. Close it here; its renderFriendsUI()
  // side effect is harmless on game entry.
  // v317 (Jeff, Dec 17, 2026 — "scroll still got broken in 258",
  // profile tab, chart taps): the SAME strand for the chart modal.
  // The chart open/close itself is balanced (X, backdrop and wipe
  // all unlock; the paywall Go Pro takes no lock; repeated cycles
  // simulate clean) — but a challenge accepted while the chart was
  // open left the chart VISIBLE over the new game, holder held, and
  // the backstop never releases a visible modal, so the body stayed
  // frozen under it. Close it here too, next to the person card;
  // its reset leaves the modal exactly as the next open expects,
  // and the deferred background refresh (if Pro was just turned on
  // from its paywall) is a harmless background fetch on game entry.
  reviewReturnModal = null; unlockBodyScroll('tenLetterModal');
  closePersonModal();
  closePerfChartModal();
  // v319: same strand for the review Pro overlay — a challenge
  // accepted while it was open would leave it VISIBLE over the new
  // game, holder held, body frozen. Close it here too. (The gate
  // itself is cleared by enterGameScreen / the show() review clear
  // as the abandoned review is left.)
  closeProOverlay();
  currentBot = 'human'; botTurnTapTime = Date.now();
  try {
    game = await api(`/api/games/${gameId}`);
  } catch (e) {
    try { await new Promise(r => setTimeout(r, 1000)); game = await api(`/api/games/${gameId}`); }
    catch (e2) {
      if (e2 && e2.message === 'Not signed in.') { token = ''; storeDel('duello_token'); me = null; setAuthMode('signin'); show('authScreen'); return; }
      showJoinRetry(gameId);
      return;
    }
  }
  // v194: the game may have been voided between the accept and this
  // load (never started, or abandoned) — entering a dead game would
  // strand the player on a board that can never play. Clear the
  // loaded game first, so no stale void game sits in `game`.
  if (!game || game.status !== 'active') { game = null; showGameGone(); return; }
  joinRetryGameId = null;
  try {
    enterGameScreen();
  } catch {
    // v194: an enter failure (a bad render, a missing element) used
    // to strand the player silently with the game already created —
    // the same Retry way back as a failed load.
    showJoinRetry(gameId);
  }
}
// v285: jump into a live human game that was accepted while this
// player was away. The server list (GET /api/games/active-human)
// only carries games that are still joinable — presence is
// adjudicated there, so a game abandoned past the 30s window is
// already finished and never handed back. Sources:
//   boot/foreground/push — open the newest joinable game, entered
//     or not (an app killed mid-game resumes like an offline game);
//   poll (5s) — only a game this player has never entered
//     (checkedIn false: accepted while away), so the poll never
//     yanks them out of the menus for a game they left on purpose.
// A push tap stashes its game id first, so a cold start, an active
// game, or an open challenge window defers the open to the poll
// instead of losing it; a stale stash (game finished/voided) is
// cleared when the list no longer carries it. Joining goes through
// joinChallengeGame, whose game GET presence-touches and checks in
// — that touch is what stops the abandonment clock on return.
let activeHumanCheckInFlight = false;
function openAcceptedGameFromPush(gameId) {
  if (gameId == null) return;
  try { localStorage.setItem('duello-pending-accepted-game', String(gameId)); } catch {}
  maybeOpenActiveHumanGame('push', Number(gameId));
}
async function maybeOpenActiveHumanGame(source, preferGameId) {
  if (!token || activeHumanCheckInFlight) return false;
  if (game && game.status === 'active') return false;
  // v314: a game review is a deliberate viewing state like the
  // puzzle screen — the poll must not yank the player out of it
  // for a waiting game (it retries on the next cycle once the
  // review ends). Yanking also abandoned the review without
  // releasing its scroll lock, freezing every screen.
  if (reviewMode) return false;
  // The challenge waiting screen and the rematch wait own their
  // join (their 1s poll); a Play Online matchmaking search does
  // not — a live accepted game preempts it below.
  if ((searchingActive && searchMode !== 'random') || rematchWaiting || joinRetryGameId || challengeModalChallenge) return false;
  const puzzle = $('puzzleBoardScreen');
  if (puzzle && !puzzle.classList.contains('hidden')) return false;
  const auth = $('authScreen');
  if (auth && !auth.classList.contains('hidden')) return false;
  activeHumanCheckInFlight = true;
  try {
    const d = await api('/api/games/active-human');
    const list = (d && d.games) || [];
    let pendingId = preferGameId || null;
    if (!pendingId) {
      try { const raw = localStorage.getItem('duello-pending-accepted-game'); if (raw) pendingId = Number(raw); } catch {}
    }
    let pick = null;
    if (pendingId) pick = list.find(g => Number(g.id) === Number(pendingId)) || null;
    if (!pick && source !== 'poll') pick = list[0] || null;
    if (!pick && source === 'poll') pick = list.find(g => !g.checkedIn) || null;
    if (pendingId && (!pick || Number(pick.id) !== Number(pendingId))) {
      try { localStorage.removeItem('duello-pending-accepted-game'); } catch {}
    }
    if (!pick) return false;
    // Re-check the guards after the fetch: the player may have
    // started a game or opened a challenge window meanwhile.
    if (game && game.status === 'active') return false;
    if (reviewMode) return false; // v314: a review opened meanwhile — don't yank it
    if ((searchingActive && searchMode !== 'random') || rematchWaiting || joinRetryGameId || challengeModalChallenge) return false;
    if (searchingActive) cancelSearch(); // matchmaking search yields to the live game
    try { localStorage.removeItem('duello-pending-accepted-game'); } catch {}
    await joinChallengeGame(pick.id);
    return true;
  } catch { return false; }
  finally { activeHumanCheckInFlight = false; }
}
// v194: the server voided this game (never started, or abandoned) —
// there is no In progress list anymore, so a player who still has
// it open must be sent home with a reason, not left staring at a
// dead board.
function exitVoidGame(g) {
  try { if (syncFallbackTimer) { clearTimeout(syncFallbackTimer); syncFallbackTimer = null; } } catch {}
  waitingForSync = false;
  closeGameStream();
  try { $('statWindow').classList.add('hidden'); } catch {}
  game = null;
  show('homeScreen');
  const n = $('homeNote');
  if (n) {
    n.textContent = (g && g.started) ? 'That game was voided — both players left.' : 'That game was voided — it never started.';
    setTimeout(() => { try { if (n.textContent.indexOf('voided') !== -1) n.textContent = ''; } catch {} }, 8000);
  }
}
// The shared game start: clocks pinned during the countdown,
// rack hidden until the countdown ends. startGame (bot games)
// and joinChallengeGame (real games) both land here.
//
// Real-player games count down TOGETHER: the server stamps the
// shared end once both players have loaded the game (see the GET
// check-in in server.js), and each phone counts down to that one
// instant — the old code counted 5 seconds from each phone's own
// entry, so one player could be moving while the other still saw
// the countdown. While waiting for the shared time the overlay
// says so; if the other player never loads in, the countdown starts
// on its own after 15 seconds rather than hanging forever. A game
// that is already started (a late join) skips the countdown entirely.
let waitingForSync = false, syncFallbackTimer = null, syncPollTimer = null;
// v193: how long the shared countdown may take to arrive (stream or
// poll) before this phone falls back to a local one. A module-level
// let so the harness can shrink it — the production value is 15s.
let SYNC_FALLBACK_MS = 15000;
// v194: how long the challenger waits for an accept before the 60s
// timeout re-checks once and then withdraws. A module-level let so
// the harness can shrink it — the production value is 60s.
let CHALLENGE_WAIT_MS = 60000;
function enterGameScreen() {
  // A fetch from a previous game may still be in flight: invalidate
  // it, so its response cannot overwrite this game with old state.
  gameAppliedSeq = gameFetchSeq;
  // A stale offline-play message never survives into a game.
  const om = $('offlineMsg'); if (om) om.classList.add('hidden');
  // Display 4:00 during the countdown, not the server's create-round-trip
  // value (3:59): the clocks only start when the countdown ends (see /start).
  // A resumed offline game keeps its persisted clocks instead (v106).
  // v285: a late join into an already-started human game (accepted
  // while away) keeps the server's live clocks — resetting them to
  // 4:00 here showed a fresh clock on a game already running, and
  // nothing corrected it on the player's own turn.
  if (!(game.offline && resumeSkipCountdown) && !(game.botType === 'human' && game.started)) { game.clocks.human = 240000; game.clocks.bot = 240000; }
  gameFetchAt = Date.now(); pending = []; selectedRack = null; armed = {};
  // v260 (Jeff, Dec 7, 2026): a new game starts with NO countdown and
  // NO stale badge. The byoyomi state (side, deadline, last side,
  // ending guard) is cleared here — the single shared game entry —
  // not only in endCountdown at the END of the 5s countdown. Without
  // this, a badge armed in the previous game stayed visible through
  // the new game's countdown (the tick returns early while
  // countdownActive, so nothing hid it) — Jeff's 11s badge on the
  // opponent at game start. clearByoyomi hides both badge elements.
  // The clock elements are reset to this game's clocks too, so the
  // v260 monotonic display (setClockText) starts from the right
  // floor instead of the old game's low value.
  clearByoyomi(); byoyomiEnding = false; byoyomiLastSide = null;
  { const ch = $('clockHuman'), cb = $('clockBot'); if (ch) ch.textContent = fmtClock(game.clocks.human); if (cb) cb.textContent = fmtClock(game.clocks.bot); }
  clearStatDelay(); statShownGameId = null; provisionalStatGameId = null; provisionalStatGameObj = null; provisionalStatHadClockAtZero = false;
  // v218: a new game never starts in review mode — a challenge
  // accepted while a review was open used to leak reviewMode into
  // the fresh game (the old Play Again path cleared it; the new
  // flow has no Play Again, so the shared game entry clears it).
  // v317: a pending Optimal gate is review state too — a challenge
  // accepted while the gate's banners were up must not leave a
  // stale gate behind (the Pro-card handler also guards on
  // reviewMode, this is the belt-and-braces clear).
  reviewMode = false; reviewOptimalGate = null;
  // v258 (Jeff, Dec 6, 2026): the replay index is review state too —
  // a stale index leaked into a fresh game through Play Again (this
  // entry never cleared it), and when that game ended 0-0 by
  // forfeit, renderGame ran renderReplay on an EMPTY moveLog and
  // threw at log[n - 1].placements. Clear it here with reviewMode.
  clearReplay();
  // A challenge accepted while the stat window was open must start
  // clean: the stat window is
  // a top-level overlay, not part of any screen, so show('gameScreen')
  // leaves it up — and the countdown overlay (z-index 15) then
  // counts down over the last game's stats (z-index 10). Hide it
  // here, the one shared entry for every game start, and lift the
  // board dim with it.
  $('statWindow').classList.add('hidden');
  $('gameDim').classList.remove('dimmed');
  // Set the countdown flag BEFORE the first render, so that render draws
  // the rack as empty slots (not full letters) from the very first frame.
  countdownActive = true;
  ensureLocalWords();
  show('gameScreen'); $('gameScreen').classList.add('counting'); renderGame(); openGameStream();
  if (game.botType === 'human' && game.started) {
    // Late join: the clocks are already running — no countdown.
    countdownActive = false;
    $('gameScreen').classList.remove('counting');
    $('countdownOverlay').classList.add('hidden');
    renderGame();
    if (game.status === 'active' && game.clocks.turn === 'bot') { botTurnTapTime = 0; beginBotTurn(); }
    return;
  }
  if (game.botType === 'human') {
    // Wait for the shared countdown. If this phone already has it
    // (the join reply carried it), the tick watcher starts it at
    // once; otherwise the overlay waits and the stream or the next
    // poll delivers it.
    waitingForSync = true;
    const opp = (game.opponent && game.opponent.firstName) || 'your opponent';
    const num = $('countdownNum');
    num.classList.add('waiting');
    num.textContent = `Waiting for ${opp}…`;
    $('countdownOverlay').classList.remove('hidden');
    if (syncFallbackTimer) clearTimeout(syncFallbackTimer);
    const syncGameId = game.id;
    syncFallbackTimer = setTimeout(async () => {
      syncFallbackTimer = null;
      if (!waitingForSync || !game || game.id !== syncGameId) return;
      // v193: one last re-fetch before going local — the shared end
      // may have been stamped while the stream/poll was down, and a
      // local 5s countdown from here would put the two phones on
      // different clocks. A failed re-fetch still falls back local.
      try {
        const fresh = await api(`/api/games/${syncGameId}`);
        if (!waitingForSync || !game || game.id !== syncGameId) return;
        // v194: the game was voided while waiting for the opponent —
        // go home with a reason instead of starting a local countdown
        // on a dead game.
        if (fresh && fresh.status === 'void') { exitVoidGame(fresh); return; }
        if (fresh && fresh.countdownRemainingMs != null) {
          waitingForSync = false;
          startCountdown(Date.now() + fresh.countdownRemainingMs);
          return;
        }
      } catch {}
      if (!waitingForSync || !game || game.id !== syncGameId) return;
      waitingForSync = false;
      startCountdown(Date.now() + 5000);
    }, SYNC_FALLBACK_MS);
    // v217 item 7: while waiting for the shared countdown, poll the
    // game every 1s — the SSE broadcast is the fast path, but a
    // dropped stream left the waiter with only the 15s fallback
    // (no 1s poll runs during the wait: pollBotTurn is turn-gated
    // and beginBotTurn never runs before the game starts). The poll
    // stops itself the moment waitingForSync clears.
    if (syncPollTimer) clearTimeout(syncPollTimer);
    const syncPoll = async () => {
      syncPollTimer = null;
      if (!waitingForSync || !game || game.id !== syncGameId) return;
      try {
        const fresh = await api(`/api/games/${syncGameId}`);
        if (!waitingForSync || !game || game.id !== syncGameId) return;
        if (fresh && fresh.status === 'void') { exitVoidGame(fresh); return; }
        if (fresh && fresh.countdownRemainingMs != null) {
          // The shared end is stamped: start the countdown at once,
          // exactly like the fallback below (not via the tick
          // watcher — the poll already holds the answer).
          waitingForSync = false;
          startCountdown(Date.now() + fresh.countdownRemainingMs);
          return;
        }
      } catch {}
      if (waitingForSync && game && game.id === syncGameId) syncPollTimer = setTimeout(syncPoll, 1000);
    };
    syncPollTimer = setTimeout(syncPoll, 1000);
    return;
  }
  if (resumeSkipCountdown) {
    // Resuming a persisted offline game: skip the countdown — the game
    // was already in progress when the app closed, and its clocks were
    // settled at pause, so they restart from here, not from 4:00.
    resumeSkipCountdown = false;
    countdownActive = false;
    $('gameScreen').classList.remove('counting');
    $('countdownOverlay').classList.add('hidden');
    renderGame();
    if (game.status === 'active' && game.clocks.turn === 'bot') { botTurnTapTime = 0; beginBotTurn(); }
    return;
  }
  startCountdown(Date.now() + 5000);
}
$('searchCancelBtn').onclick = () => {
  // v193: a failed join turns this button into Retry (see
  // joinChallengeGame) — tap it to try the same game again
  // instead of leaving for Friends.
  if (joinRetryGameId) { const gid = joinRetryGameId; joinRetryGameId = null; $('searchCancelBtn').textContent = 'Cancel'; $('searchingText').textContent = 'Opening the game…'; startSearchingDots(); joinChallengeGame(gid); return; }
  // v270: Cancel during a Play Again rematch withdraws the rematch
  // and returns to the stat window it came from — it must not
  // leave for Home/Friends, and the challenge/timer must not
  // sit stale.
  if (rematchWaiting) { cancelRematch(); returnToStatWindow(); return; }
  const wasChallenge = searchMode === 'challenge';
  cancelSearch();
  if (wasChallenge) { lbScope = 'friends'; $('lbFriendsTab').classList.add('active'); $('lbGlobalTab').classList.remove('active'); show('friendsScreen'); renderFriendsUI(); }
  else show('homeScreen');
};
$('playOnlineBtn').onclick = () => { hapticLight(); startSearching(); };
$('botBackBtn').onclick = () => goBackTo('homeScreen');
$('competitiveBtn').onclick = () => { hapticLight(); startGame('competitive'); };
$('fishstickBtn').onclick = () => { hapticLight(); startGame('fishstick'); };
async function startGame(bot, personaId) {
  currentBot = bot; botTurnTapTime = Date.now();
  // Bot games are always native (Jeff, Nov 16, 2026): Fishstick and
  // Competitive run on the local engine in the app, online or offline.
  // A game started online broke when the network dropped mid-game —
  // Forfeit and the bot turn are server-driven on a server game, so
  // they died silently offline. Local games sync the finished result
  // to the server for Elo/stats. Personas and real-player games still
  // need the server (no local version).
  if (bot === 'competitive' || bot === 'fishstick') { await startOfflineGame(bot); return; }
  // v113: when the device reports no network, don't attempt a server
  // game at all. The POST is guaranteed to fail, and on iOS the
  // failure can take seconds to surface — that hang, not the
  // dictionary, is the delay Jeff still saw on build 29. Go straight
  // to the local game.
  if (isOffline()) {
    return;
  }
  // The device thinks it is online, but the connection may still be
  // dead (Wi-Fi with no internet): bound the whole server attempt —
  // sync + POST — to 1.5s, then fall back to the local game for bot
  // play instead of hanging the tap. A late server reply is ignored.
  const online = (async () => {
    // Online games are created from the server Elo: sync any finished
    // offline games first, so the new game is priced from the current
    // Elo, not a stale one (v111).
    await syncBeforeOnlinePlay();
    return await api('/api/games', { method: 'POST', body: JSON.stringify(personaId ? { bot, personaId } : { bot }) });
  })();
  try {
    game = await Promise.race([online, new Promise((_, rej) => setTimeout(() => rej(new Error('server-timeout')), 1500))]);
  } catch (e) {
    // No guest fallback anymore: sign-in is required. A rejected session
    // sends the user to the auth screen; anything else is a transient
    // failure and another tap retries.
    if (e && e.message === 'Not signed in.') { token = ''; storeDel('duello_token'); me = null; setAuthMode('signin'); show('authScreen'); return; }
    // Personas and real-player games have no local version, so they
    // keep the old behaviour (tap again to retry). Bot games never
    // reach here — they always start locally (see startGame above).
    return;
  }
  enterGameScreen();
}
async function endCountdown() {
  clearByoyomi(); byoyomiEnding = false; byoyomiLastSide = null; // v157: a new game starts with no countdown (v259: the ending guard and last side reset too).
  if (countdownEndTimer) { clearTimeout(countdownEndTimer); countdownEndTimer = null; }
  // v286 (Jeff, Dec 11, 2026): the reveal is INSTANT at countdown
  // end. The old code hid the overlay but kept countdownActive (blank
  // rack, hidden premiums) until the POST /start round-trip returned
  // — about a half second of empty decks/board. The board and racks
  // are already in hand from creation/join and pre-rendered under the
  // countdown, so reveal them in this same frame: clear the flag,
  // drop the counting class, render once with clocks pinned at 4:00
  // and gameFetchAt at the reveal instant (so the tick drains from
  // the reveal, never from the stale creation time). /start then
  // runs in the background purely to stamp started/bot-think on the
  // server; its reply is merged without touching the revealed board,
  // rack, or any tiles placed in the meantime. A Play/Pass that
  // races ahead of /start is safe server-side too: those handlers
  // auto-start a fresh game before settling the clock.
  $('countdownOverlay').classList.add('hidden');
  if (game && game.offline) {
    // Offline games never POST /start: the clocks start locally.
    // Mark the game started (v108): the countdown completed, so this
    // is a real game in progress — it may resume on a later launch.
    // A game closed before this point was never started, so it must
    // not auto-open. Persist the flag at once, so closing the app
    // right after the countdown still leaves a resumable game.
    game.started = true;
    countdownActive = false;
    $('gameScreen').classList.remove('counting');
    gameFetchAt = Date.now(); game.clocks.turnStartedAt = Date.now(); pending = []; selectedRack = null; renderGame();
    // Arm the bot think HERE, at countdown end (v109) — not at game
    // creation. The think must run after the countdown, not during it:
    // arming it at creation let it elapse under the countdown, so
    // Fishstick played the instant the countdown ended. This is the
    // local mirror of the server's /start, which re-arms the think
    // when the countdown ends. Persisted after arming, so a game
    // closed mid-think resumes with the think state intact.
    if (game.status === 'active' && game.clocks.turn === 'bot') startLocalBotTurn();
    persistOfflineGame();
    if (game.status === 'active' && game.clocks.turn === 'bot') { botTurnTapTime = 0; beginBotTurn(); }
    return;
  }
  const revealGameId = game && game.id;
  const revealAt = Date.now();
  countdownActive = false;
  $('gameScreen').classList.remove('counting');
  if (game) { game.started = true; game.clocks.human = 240000; game.clocks.bot = 240000; }
  gameFetchAt = revealAt; pending = []; selectedRack = null; renderGame();
  if (game && game.status === 'active' && game.clocks.turn === 'bot') { botTurnTapTime = revealAt; beginBotTurn(); }
  // Background /start: stamp the server start (clocks, bot think,
  // no-move auto-pass) without gating the reveal on the round-trip.
  try {
    let fresh;
    try { fresh = await api(`/api/games/${revealGameId}/start`, { method: 'POST' }); }
    catch { fresh = await api(`/api/games/${revealGameId}`); }
    if (!game || game.id !== revealGameId || !fresh) return;
    // v194: the game may have been voided during the countdown.
    if (fresh.status === 'void') { exitVoidGame(fresh); return; }
    // The player already ended/left this game during the round-trip
    // (forfeit/leave): the ack must never resurrect it.
    if (game.status !== 'active') return;
    const interacted = pending.length > 0 || playInFlight || optimisticPlay || game.lastHuman || game.lastBot;
    if (!interacted && (fresh.status === 'finished' || fresh.clocks.turn !== game.clocks.turn || fresh.lastHuman || fresh.lastBot)) {
      // The start changed the game itself (no-move auto-pass, a
      // finish, the opponent already moved): adopt it wholesale,
      // but keep the reveal as the clock anchor so the display
      // never jumps back up by the round-trip time.
      game = fresh; gameAppliedSeq = gameFetchSeq; gameFetchAt = revealAt; pending = []; selectedRack = null; renderGame();
      if (game.status === 'active' && game.clocks.turn === 'bot') { botTurnTapTime = revealAt; beginBotTurn(); }
      return;
    }
    // Ordinary start ack: merge only the server-stamped fields. The
    // revealed board/rack/clocks stay exactly as shown; a shuffle or
    // placement made during the round-trip is never overwritten.
    game.started = true;
    if (fresh.botThinkMs != null) game.botThinkMs = fresh.botThinkMs;
    if (fresh.botThinkRemainingMs != null) game.botThinkRemainingMs = fresh.botThinkRemainingMs;
  } catch { /* reveal already happened; poll/stream reconcile */ }
}
function startCountdown(targetMs) {
  if (countdownInterval) clearInterval(countdownInterval);
  if (countdownEndTimer) { clearTimeout(countdownEndTimer); countdownEndTimer = null; }
  if (syncFallbackTimer) { clearTimeout(syncFallbackTimer); syncFallbackTimer = null; }
  if (syncPollTimer) { clearTimeout(syncPollTimer); syncPollTimer = null; }
  waitingForSync = false;
  countdownActive = true; countdownTargetMs = targetMs; countdownPaused = false; countdownPausedRemainingMs = 0;
  $('gameScreen').classList.add('counting');
  // Re-render so the rack is blank slots (and controls disabled) during
  // the wait, even if an earlier render drew letters before the flag set.
  cleanupStuckDrag(); renderGame();
  const ov = $('countdownOverlay'); ov.classList.remove('hidden');
  const num = $('countdownNum');
  num.classList.remove('waiting');
  // One countdown loop driven by an absolute local target, so a shared
  // server end and a local 5-second countdown run the same way. The
  // 200ms tick keeps the displayed number aligned to the target
  // instead of drifting a second per render; a dedicated timeout at
  // the exact target ends it (v286 — the tick alone could reveal up
  // to 200ms late, on top of the old /start wait).
  let shown = null;
  const finish = () => {
    if (countdownInterval) { clearInterval(countdownInterval); countdownInterval = null; }
    if (countdownEndTimer) { clearTimeout(countdownEndTimer); countdownEndTimer = null; }
    endCountdown();
  };
  const tick = () => {
    const n = Math.ceil((targetMs - Date.now()) / 1000);
    if (n <= 0) { finish(); return; }
    if (n !== shown) { shown = n; num.textContent = String(n); }
  };
  num.textContent = String(Math.max(1, Math.ceil((targetMs - Date.now()) / 1000)));
  shown = Number(num.textContent);
  countdownInterval = setInterval(tick, 200);
  countdownEndTimer = setTimeout(finish, Math.max(0, targetMs - Date.now()));
}
function boardCell(r, c) { return game.board[r][c]; }
const TILE_LETTER_PATHS = {"A":"M296.1 760Q279.9 760 271.2 746.1Q262.5 732.2 269.5 716.5L432.5 327.3Q441.2 307 460.9 307Q481.7 307 489.3 327.3L652.8 717.7Q659.2 733.9 650.8 746.9Q642.4 760 625.6 760Q616.9 760 609.1 755.1Q601.2 750.1 597.7 741.4L453.9 384.2H470.2L324 741.4Q319.9 750.7 312.1 755.4Q304.3 760 296.1 760ZM326.9 660.2 350.1 610.4H577.5L600.7 660.2Z","B":"M338.5 760Q325.7 760 317 751.3Q308.3 742.6 308.3 729.8V337.2Q308.3 323.8 317 315.4Q325.7 307 338.5 307H477.1Q516.6 307 546.4 322.4Q576.3 337.8 593.4 365Q610.5 392.3 610.5 427.7Q610.5 456.1 595.1 479Q579.8 501.9 553.1 515.2Q591.4 524.5 614.6 551.8Q637.8 579 637.8 623.1Q637.8 663.1 618.9 693.9Q600.1 724.6 566.4 742.3Q532.8 760 489.3 760ZM368.6 704.3H489.3Q516 704.3 536.3 695Q556.6 685.8 568.2 667.8Q579.8 649.8 579.8 623.1Q579.8 598.2 568.2 581.9Q556.6 565.7 536.3 557.3Q516 548.9 489.3 548.9H368.6ZM368.6 493.2H477.1Q510.2 493.2 531.3 477Q552.5 460.7 552.5 427.7Q552.5 394.6 531.3 378.6Q510.2 362.7 477.1 362.7H368.6Z","C":"M495.7 765.8Q448.7 765.8 407.8 748.1Q366.9 730.4 336.5 698.8Q306 667.2 288.9 624.9Q271.8 582.5 271.8 533.2Q271.8 484.5 288.9 442.5Q306 400.4 336.5 368.8Q366.9 337.2 407.5 319.2Q448.1 301.2 495.7 301.2Q540.3 301.2 572.5 312.8Q604.7 324.4 637.2 351.1Q641.8 354.6 644.4 358.3Q647 362.1 647.9 365.9Q648.8 369.7 648.8 374.9Q648.8 385.9 641 393.1Q633.1 400.4 622.1 401.3Q611.1 402.1 600.6 394Q579.2 375.5 556.3 365.6Q533.4 355.7 495.7 355.7Q461.4 355.7 431.3 369.7Q401.1 383.6 378.2 407.9Q355.3 432.3 342.5 464.5Q329.8 496.7 329.8 533.2Q329.8 570.3 342.5 602.5Q355.3 634.7 378.2 659.1Q401.1 683.4 431.3 697.1Q461.4 710.7 495.7 710.7Q525.2 710.7 551.6 700.6Q578 690.4 602.4 672.4Q612.8 664.9 623 665.8Q633.1 666.6 640.1 673.9Q647 681.1 647 693.9Q647 699.7 644.7 705.2Q642.4 710.7 637.8 715.3Q606.5 740.3 570.8 753Q535.1 765.8 495.7 765.8Z","D":"M321.1 760Q308.3 760 299.6 751.3Q290.9 742.6 290.9 729.8V337.2Q290.9 323.8 299.6 315.4Q308.3 307 321.1 307H426.1Q475.9 307 516.8 323.5Q557.7 340.1 587.9 370.5Q618 401 634.3 442.2Q650.5 483.3 650.5 533.2Q650.5 583.1 634.3 624.6Q618 666 587.9 696.5Q557.7 726.9 516.8 743.5Q475.9 760 426.1 760ZM351.2 706.6H426.1Q474.8 706.6 512.2 684.3Q549.6 662 571.1 622.8Q592.5 583.7 592.5 533.2Q592.5 482.2 571.1 443.3Q549.6 404.5 512.2 382.4Q474.8 360.4 426.1 360.4H351.2Z","E":"M345.2 760Q332.4 760 323.7 751.3Q315 742.6 315 729.8V337.2Q315 323.8 323.7 315.4Q332.4 307 345.2 307H607.3Q620.7 307 628.8 314.8Q636.9 322.7 636.9 335.4Q636.9 347.6 628.8 355.2Q620.7 362.7 607.3 362.7H375.3V503.6H541.8Q555.1 503.6 563.2 511.5Q571.4 519.3 571.4 531.5Q571.4 543.7 563.2 551.5Q555.1 559.3 541.8 559.3H375.3V704.3H607.3Q620.7 704.3 628.8 711.9Q636.9 719.4 636.9 731.6Q636.9 744.3 628.8 752.2Q620.7 760 607.3 760Z","F":"M330.4 760Q317.6 760 308.9 751.3Q300.2 742.6 300.2 729.8V337.2Q300.2 323.8 308.9 315.4Q317.6 307 330.4 307H592.5Q605.9 307 614 314.8Q622.1 322.7 622.1 335.4Q622.1 347.6 614 355.2Q605.9 362.7 592.5 362.7H360.5V503.6H527Q540.3 503.6 548.4 511.5Q556.6 519.3 556.6 531.5Q556.6 543.7 548.4 551.5Q540.3 559.3 527 559.3H360.5V729.8Q360.5 742.6 351.8 751.3Q343.1 760 330.4 760Z","G":"M495.7 765.8Q448.7 765.8 407.8 748.1Q366.9 730.4 336.5 698.8Q306 667.2 288.9 624.9Q271.8 582.5 271.8 533.2Q271.8 484.5 288.9 442.5Q306 400.4 336.5 368.8Q366.9 337.2 407.5 319.2Q448.1 301.2 495.7 301.2Q540.3 301.2 572.5 312.8Q604.7 324.4 637.2 351.1Q641.8 354.6 644.4 358.3Q647 362.1 647.9 365.9Q648.8 369.7 648.8 374.9Q648.8 385.9 641 393.4Q633.1 401 621.8 401.6Q610.5 402.1 600.6 394Q579.2 375.5 556.3 365.6Q533.4 355.7 495.7 355.7Q461.4 355.7 431.3 369.7Q401.1 383.6 378.2 407.9Q355.3 432.3 342.5 464.5Q329.8 496.7 329.8 533.2Q329.8 570.3 342.5 602.5Q355.3 634.7 378.2 659.1Q401.1 683.4 431.3 697.1Q461.4 710.7 495.7 710.7Q525.2 710.7 551.6 700.6Q578 690.4 602.4 672.4Q612.8 664.9 623 665.8Q633.1 666.6 640.1 673.9Q647 681.1 647 693.9Q647 699.7 645 705.2Q643 710.7 637.8 715.3Q607 740.9 571.1 753.3Q535.1 765.8 495.7 765.8ZM647 693.9 589.1 682.3V578.5H509Q496.2 578.5 487.6 570.9Q478.9 563.4 478.9 551.8Q478.9 540.2 487.6 532.6Q496.2 525.1 509 525.1H617.5Q630.8 525.1 638.9 533.5Q647 541.9 647 555.3Z","H":"M295.6 760Q282.8 760 274.1 751.3Q265.4 742.6 265.4 729.8V337.2Q265.4 323.8 274.1 315.4Q282.8 307 295.6 307Q308.9 307 317.3 315.4Q325.7 323.8 325.7 337.2V503.6H594.8V337.2Q594.8 323.8 603.6 315.4Q612.3 307 625 307Q638.4 307 646.5 315.4Q654.6 323.8 654.6 337.2V729.8Q654.6 742.6 646.5 751.3Q638.4 760 625 760Q612.3 760 603.6 751.3Q594.8 742.6 594.8 729.8V557H325.7V729.8Q325.7 742.6 317.3 751.3Q308.9 760 295.6 760Z","I":"M460 760Q447.2 760 438.5 751.3Q429.8 742.6 429.8 729.8V337.2Q429.8 323.8 438.5 315.4Q447.2 307 460 307Q473.3 307 481.7 315.4Q490.2 323.8 490.2 337.2V729.8Q490.2 742.6 481.7 751.3Q473.3 760 460 760Z","J":"M443.8 765.8Q403.2 765.8 371.6 748.1Q339.9 730.4 322.3 698.8Q304.6 667.2 304.6 626.6Q304.6 613.3 313.3 604.8Q322 596.4 334.7 596.4Q348.1 596.4 356.5 604.8Q364.9 613.3 364.9 626.6Q364.9 651.5 375 670.7Q385.2 689.8 402.9 700.6Q420.6 711.3 443.8 711.3Q467 711.3 484.9 700.6Q502.9 689.8 513.1 670.7Q523.2 651.5 523.2 626.6V337.2Q523.2 323.8 531.6 315.4Q540 307 552.8 307Q566.1 307 574.8 315.4Q583.5 323.8 583.5 337.2V626.6Q583.5 667.2 565.6 698.8Q547.6 730.4 516.3 748.1Q484.9 765.8 443.8 765.8Z","K":"M354.7 760Q342.6 760 333.6 751.3Q324.6 742.6 324.6 729.8V337.2Q324.6 324.4 333.6 315.7Q342.6 307 354.7 307Q367.5 307 376.2 315.7Q384.9 324.4 384.9 337.2V511.2L576.9 319.2Q583.8 312.2 589.6 309.6Q595.4 307 601.8 307Q616.3 307 622.7 315.7Q629.1 324.4 627.3 336.3Q625.6 348.2 616.3 358.1L468.4 506.5L619.2 711.9Q626.2 721.7 625 733Q623.9 744.3 616.9 752.2Q609.9 760 598.3 760Q582.1 760 573.4 747.2L426.6 548.3L384.9 590.1V729.8Q384.9 742.6 376.2 751.3Q367.5 760 354.7 760Z","L":"M361.4 760Q348.6 760 340.2 751.3Q331.8 742.6 331.8 729.8V337.2Q331.8 324.4 340.5 315.7Q349.2 307 361.4 307Q374.2 307 382.9 315.7Q391.6 324.4 391.6 337.2V699.7H601.5Q614.3 699.7 623 708.4Q631.7 717.1 631.7 729.8Q631.7 742.6 623 751.3Q614.3 760 601.5 760Z","M":"M263.4 760Q250.6 760 241.9 751.3Q233.2 742.6 233.2 729.8V337.2Q233.2 323.8 241.9 315.4Q250.6 307 263.4 307Q280.8 307 290.1 323.3L471.6 686.9H453L629.9 323.3Q639.2 307 656.6 307Q669.4 307 678.1 315.4Q686.8 323.8 686.8 337.2V729.8Q686.8 742.6 677.8 751.3Q668.8 760 656.6 760Q643.9 760 635.2 751.3Q626.5 742.6 626.5 729.8V420.7L638.1 417.8L486.1 727.5Q476.2 742.6 460 742.6Q440.9 742.6 432.2 724.6L281.9 423.6L293.5 420.7V729.8Q293.5 742.6 284.8 751.3Q276.1 760 263.4 760Z","N":"M306.9 760Q294.1 760 285.7 751.3Q277.3 742.6 277.3 729.8V337.2Q277.3 323.8 285.7 315.4Q294.1 307 306.9 307Q320.8 307 330.1 318L583 654.4V337.2Q583 323.8 591.7 315.4Q600.4 307 613.1 307Q626.5 307 634.6 315.4Q642.7 323.8 642.7 337.2V729.8Q642.7 742.6 634.6 751.3Q626.5 760 613.1 760Q607.3 760 600.6 757.4Q594 754.8 589.9 749.6L337 413.2V729.8Q337 742.6 328.6 751.3Q320.2 760 306.9 760Z","O":"M460.3 765.8Q409.2 765.8 366.9 748.7Q324.6 731.6 294.1 700.6Q263.7 669.5 246.9 626.9Q230 584.3 230 533.2Q230 482.2 246.9 439.8Q263.7 397.5 294.1 366.5Q324.6 335.4 366.9 318.3Q409.2 301.2 460.3 301.2Q511.3 301.2 553.4 318.3Q595.4 335.4 626.2 366.5Q656.9 397.5 673.7 439.8Q690.6 482.2 690.6 533.2Q690.6 584.3 673.7 626.9Q656.9 669.5 626.2 700.6Q595.4 731.6 553.4 748.7Q511.3 765.8 460.3 765.8ZM460.3 711.3Q498 711.3 529.6 697.7Q561.2 684 584.4 660Q607.6 635.9 620.1 603.4Q632.6 570.9 632.6 533.2Q632.6 495.5 620.1 463Q607.6 430.6 584.4 406.5Q561.2 382.4 529.6 369.1Q498 355.7 460.3 355.7Q422.6 355.7 391 369.1Q359.4 382.4 336.5 406.5Q313.6 430.6 300.8 463Q288 495.5 288 533.2Q288 570.9 300.8 603.4Q313.6 635.9 336.5 660Q359.4 684 391 697.7Q422.6 711.3 460.3 711.3Z","P":"M367.5 760Q354.7 760 346 751.3Q337.3 742.6 337.3 729.8V337.2Q337.3 323.8 346 315.4Q354.7 307 367.5 307H483.5Q527 307 560.6 326.2Q594.3 345.3 613.1 379.2Q632 413.2 632 457.2Q632 499.6 613.1 532.6Q594.3 565.7 560.6 584.3Q527 602.8 483.5 602.8H397.7V729.8Q397.7 742.6 389.2 751.3Q380.8 760 367.5 760ZM397.7 547.1H483.5Q510.2 547.1 530.5 535.5Q550.8 523.9 562.4 503.6Q574 483.3 574 457.2Q574 429.4 562.4 408.2Q550.8 387.1 530.5 374.9Q510.2 362.7 483.5 362.7H397.7Z","Q":"M618.6 750.7 497.4 629.5Q488.1 620.2 488.1 608.9Q488.1 597.6 497.4 588.3Q506.7 579 518 579Q529.3 579 538.6 588.3L659.8 710.1Q668.5 719.4 668.8 730.4Q669.1 741.4 659.8 750.7Q650.5 760 639.2 760Q627.9 760 618.6 750.7ZM460.3 765.8Q409.2 765.8 366.9 748.7Q324.6 731.6 294.1 700.6Q263.7 669.5 246.9 626.9Q230 584.3 230 533.2Q230 482.2 246.9 439.8Q263.7 397.5 294.1 366.5Q324.6 335.4 366.9 318.3Q409.2 301.2 460.3 301.2Q511.3 301.2 553.4 318.3Q595.4 335.4 626.2 366.5Q656.9 397.5 673.7 439.8Q690.6 482.2 690.6 533.2Q690.6 584.3 673.7 626.9Q656.9 669.5 626.2 700.6Q595.4 731.6 553.4 748.7Q511.3 765.8 460.3 765.8ZM460.3 711.3Q498 711.3 529.6 697.7Q561.2 684 584.4 660Q607.6 635.9 620.1 603.4Q632.6 570.9 632.6 533.2Q632.6 495.5 620.1 463Q607.6 430.6 584.4 406.5Q561.2 382.4 529.6 369.1Q498 355.7 460.3 355.7Q422.6 355.7 391 369.1Q359.4 382.4 336.5 406.5Q313.6 430.6 300.8 463Q288 495.5 288 533.2Q288 570.9 300.8 603.4Q313.6 635.9 336.5 660Q359.4 684 391 697.7Q422.6 711.3 460.3 711.3Z","R":"M364.9 760Q352.1 760 343.4 751.3Q334.7 742.6 334.7 729.8V337.2Q334.7 323.8 343.4 315.4Q352.1 307 364.9 307H469.3Q512.8 307 546.4 325.3Q580.1 343.6 598.9 375.5Q617.8 407.4 617.8 449.7Q617.8 489.1 598.9 519.9Q580.1 550.6 546.4 568Q512.8 585.4 469.3 585.4H395V729.8Q395 742.6 386.6 751.3Q378.2 760 364.9 760ZM605.6 760Q597.5 760 590.8 756.5Q584.1 753 579.5 745.5L475.1 577.3L533.7 560.5L628.8 713.6Q639.2 730.4 631.7 745.2Q624.1 760 605.6 760ZM395 529.7H469.3Q496 529.7 516.3 519.6Q536.6 509.4 548.2 491.2Q559.8 472.9 559.8 449.7Q559.8 424.2 548.2 404.5Q536.6 384.7 516.3 373.7Q496 362.7 469.3 362.7H395Z","S":"M462.3 765.8Q425.2 765.8 391.6 754.2Q357.9 742.6 333 721.7Q308 700.8 296.4 673.6Q290.6 661.4 296.7 651Q302.8 640.5 317.3 637.6Q327.8 635.3 337.9 640.8Q348.1 646.3 353.3 657.3Q360.2 671.8 376.2 684Q392.1 696.2 414.8 703.7Q437.4 711.3 462.3 711.3Q490.2 711.3 513.6 702.6Q537.1 693.9 551.6 677.3Q566.1 660.8 566.1 636.5Q566.1 605.7 542.1 581.4Q518 557 462.9 551.2Q391 544.2 349.8 508.9Q308.6 473.5 308.6 421.3Q308.6 383 330.1 356.3Q351.5 329.6 388.4 315.7Q425.2 301.8 470.4 301.8Q505.8 301.8 532.2 311.7Q558.6 321.5 578.3 338.9Q598 356.3 612.5 380.1Q620.7 392.9 619.2 404.2Q617.8 415.5 607.9 421.9Q596.9 428.8 584.1 424.8Q571.4 420.7 565 409.7Q555.7 392.9 542.4 381.3Q529 369.7 511 363Q493.1 356.3 468.7 356.3Q425.8 355.7 396.8 372.3Q367.8 388.8 367.8 423Q367.8 440.4 376.8 456.4Q385.8 472.3 409.8 483.9Q433.9 495.5 479.1 500.2Q548.2 507.1 586.7 542.2Q625.3 577.3 625.3 634.7Q625.3 667.8 611.7 692.1Q598 716.5 575.1 733Q552.2 749.6 522.9 757.7Q493.6 765.8 462.3 765.8Z","T":"M460.3 760Q447.5 760 438.8 751.3Q430.1 742.6 430.1 729.8V307H490.5V729.8Q490.5 742.6 481.7 751.3Q473 760 460.3 760ZM304.8 362.7Q292.7 362.7 284.8 354.9Q277 347 277 334.9Q277 322.7 284.8 314.8Q292.7 307 304.8 307H615.2Q627.3 307 635.2 314.8Q643 322.7 643 334.9Q643 347 635.2 354.9Q627.3 362.7 615.2 362.7Z","U":"M462.6 769.3Q406.9 769.3 364 748.7Q321.1 728.1 297 691.6Q272.9 655 272.9 608V337.2Q272.9 323.8 281.6 315.4Q290.3 307 303.1 307Q316.4 307 324.9 315.4Q333.3 323.8 333.3 337.2V608Q333.3 639.4 349.8 663.4Q366.3 687.5 395.6 701.1Q424.9 714.8 462.6 714.8Q499.1 714.8 527.3 701.1Q555.4 687.5 571.4 663.4Q587.3 639.4 587.3 608V337.2Q587.3 323.8 596 315.4Q604.7 307 617.5 307Q630.8 307 638.9 315.4Q647 323.8 647 337.2V608Q647 655 623.6 691.6Q600.1 728.1 558.3 748.7Q516.6 769.3 462.6 769.3Z","V":"M459.7 760Q441.1 760 432.5 740.9L262.5 352.3Q254.4 332.5 260.8 319.8Q267.1 307 285.1 307Q305.4 307 313 325L462 682.9H455.6L607.6 325Q612.2 314.6 618.3 310.8Q624.4 307 634.9 307Q652.3 307 658.9 319.5Q665.6 332 658.6 347L487 740.9Q482.9 750.1 476.2 755.1Q469.6 760 459.7 760Z","W":"M342.3 760Q331.8 760 323.7 753.6Q315.6 747.2 312.1 736.2L195.5 348.8Q189.7 329.6 196.4 318.3Q203.1 307 218.1 307Q228 307 236.1 312.5Q244.2 318 247.7 329.6L349.2 683.4H336.5L430.4 333.1Q432.7 324.4 440.9 318.6Q449 312.8 459.4 312.8Q468.7 312.8 477.1 317.7Q485.5 322.7 487.8 332.5L582.4 683.4H570.8L672.9 326.7Q678.7 307 702.4 307Q718.7 307 723.3 319.5Q728 332 723.3 348.8L606.7 735.6Q602.7 746.7 594.8 753.3Q587 760 576.6 760Q565.6 760 557.7 753Q549.9 746.1 546.4 736.2L453 375.5H467L372.4 735.6Q368.4 746.7 360.5 753.3Q352.7 760 342.3 760Z","X":"M308.6 760Q295.3 760 288.3 751.6Q281.4 743.2 281.4 731.9Q281.4 720.6 288.3 711.3L434.5 516.4L460.6 493.2L594 315.7Q602.1 307 615.4 307Q627.6 307 634.6 314.6Q641.5 322.1 642.1 333.1Q642.7 344.1 635.7 354.6L494.8 542.5L469.9 564.5L329.5 751.3Q320.8 760 308.6 760ZM612 760Q604.4 760 598.9 757.4Q593.4 754.8 588.8 749L453.6 561.6L432.2 543.7L295.9 354.6Q288.9 345.3 290.1 334.3Q291.2 323.3 298.5 315.1Q305.7 307 317.9 307Q333 307 339.4 315.7L468.1 494.4L490.2 512.3L633.4 711.3Q640.4 720.6 639.8 732.2Q639.2 743.8 632 751.9Q624.7 760 612 760Z","Y":"M459.4 760Q447.2 760 438.5 751.3Q429.8 742.6 429.8 729.8V594.7L275 354Q267.4 341.8 269.2 331.1Q270.9 320.4 279.3 313.7Q287.7 307 298.8 307Q308.6 307 314.4 311.4Q320.2 315.7 325.4 323.8L472.8 557.6H449.6L599.2 321.5Q603.8 314.6 610.2 310.8Q616.6 307 625.9 307Q636.3 307 643.3 314.3Q650.2 321.5 651.4 332.2Q652.6 343 645.6 354L489.6 594.7V729.8Q489.6 742.6 480.9 751.3Q472.2 760 459.4 760Z","Z":"M306.3 760Q293 760 285.1 751.3Q277.3 742.6 276.4 731.3Q275.6 720 282.5 711.3L566.1 360.4H312.1Q297.6 360.4 290.3 353.1Q283.1 345.9 283.7 334.9Q283.1 322.7 291.8 314.8Q300.5 307 313.3 307H612.5Q625.9 307 634 315.1Q642.1 323.3 643.3 334.6Q644.4 345.9 636.9 354.6L352.1 706.6H612.5Q625.9 706.6 634 714.5Q642.1 722.3 642.1 732.7Q642.1 745.5 634 752.8Q625.9 760 612.5 760Z"};
const TILE_VALUE_PATHS = {"1":"M761.9 280V251.4H809.6V120L763.4 148.9V118.7L811.7 87.4H848V251.4H892.2V280Z","2":"M754 280V253.3Q761.5 236.8 775.4 221.1Q789.3 205.4 810.3 188.3Q830.5 171.9 838.7 161.2Q846.8 150.5 846.8 140.3Q846.8 115.1 821.5 115.1Q809.2 115.1 802.7 121.7Q796.2 128.4 794.3 141.6L755.6 139.5Q758.9 112.7 775.7 98.6Q792.4 84.5 821.2 84.5Q852.4 84.5 869.1 98.7Q885.8 112.9 885.8 138.6Q885.8 152.2 880.4 163.1Q875.1 174 866.8 183.3Q858.4 192.5 848.3 200.6Q838.1 208.6 828.5 216.3Q818.9 223.9 811.1 231.7Q803.2 239.5 799.4 248.4H888.8V280Z","3":"M889.9 226.5Q889.9 253.6 872.1 268.4Q854.3 283.1 821.5 283.1Q790.5 283.1 772.2 268.9Q753.8 254.6 750.7 227.6L789.8 224.2Q793.5 252 821.4 252Q835.2 252 842.9 245.1Q850.5 238.3 850.5 224.2Q850.5 211.4 841.2 204.5Q831.9 197.7 813.6 197.7H800.2V166.7H812.8Q829.3 166.7 837.7 159.9Q846 153.1 846 140.5Q846 128.7 839.4 121.9Q832.7 115.1 820 115.1Q808.1 115.1 800.8 121.7Q793.5 128.2 792.4 140.3L754 137.5Q757 112.7 774.6 98.6Q792.3 84.5 820.7 84.5Q850.9 84.5 867.9 98.1Q885 111.7 885 135.8Q885 153.8 874.4 165.4Q863.8 177.1 843.8 180.9V181.4Q866 184 877.9 196Q889.9 207.9 889.9 226.5Z","4":"M872.8 240.8V280H836.2V240.8H748.5V211.9L829.9 87.4H872.8V212.2H898.5V240.8ZM836.2 149.2Q836.2 141.8 836.6 133.2Q837.1 124.6 837.4 122.1Q833.8 129.7 824.5 144.2L779.8 212.2H836.2Z","5":"M892.2 215.9Q892.2 246.5 873.1 264.6Q854.1 282.7 820.8 282.7Q791.9 282.7 774.4 269.7Q757 256.6 752.9 231.9L791.3 228.7Q794.3 241 802 246.6Q809.6 252.2 821.2 252.2Q835.6 252.2 844.2 243.1Q852.7 233.9 852.7 216.7Q852.7 201.5 844.6 192.4Q836.6 183.3 822.1 183.3Q806.1 183.3 796 195.8H758.5L765.2 87.4H881V115.9H800.1L796.9 164.6Q810.9 152.3 831.8 152.3Q859.3 152.3 875.7 169.4Q892.2 186.5 892.2 215.9Z","6":"M889.9 217Q889.9 247.7 872.7 265.2Q855.4 282.7 825.1 282.7Q791 282.7 772.8 258.9Q754.5 235 754.5 188.1Q754.5 136.6 773.1 110.5Q791.6 84.5 826 84.5Q850.5 84.5 864.7 95.3Q878.8 106.1 884.7 128.8L848.5 133.8Q843.3 114.8 825.2 114.8Q809.8 114.8 800.9 130.3Q792.1 145.7 792.1 177.2Q798.3 166.9 809.2 161.5Q820.2 156 834 156Q859.8 156 874.8 172.4Q889.9 188.8 889.9 217ZM851.3 218.1Q851.3 201.7 843.7 193Q836.2 184.3 822.9 184.3Q810.2 184.3 802.5 192.4Q794.9 200.6 794.9 214Q794.9 230.8 802.9 241.8Q810.9 252.8 823.8 252.8Q836.8 252.8 844.1 243.6Q851.3 234.3 851.3 218.1Z","8":"M891.4 225.7Q891.4 252.8 873.5 267.8Q855.6 282.7 822.3 282.7Q789.4 282.7 771.3 267.8Q753.2 252.9 753.2 226Q753.2 207.5 763.8 194.9Q774.5 182.2 792.4 179.2V178.7Q776.8 175.3 767.2 163.2Q757.7 151.2 757.7 135.5Q757.7 111.8 774.4 98.2Q791.2 84.5 821.8 84.5Q853.1 84.5 869.9 97.8Q886.6 111.2 886.6 135.8Q886.6 151.5 877.1 163.4Q867.6 175.3 851.6 178.4V179Q870.2 182 880.8 194.2Q891.4 206.4 891.4 225.7ZM847.1 137.8Q847.1 124.1 840.8 117.8Q834.5 111.4 821.8 111.4Q796.9 111.4 796.9 137.8Q796.9 165.4 822.1 165.4Q834.6 165.4 840.9 159Q847.1 152.6 847.1 137.8ZM851.6 222.6Q851.6 192.4 821.5 192.4Q807.6 192.4 800.1 200.3Q792.7 208.2 792.7 223.1Q792.7 240.1 800.1 247.9Q807.4 255.7 822.6 255.7Q837.5 255.7 844.6 247.9Q851.6 240.1 851.6 222.6Z","9":"M889.6 180.6Q889.6 231.9 870.9 257.3Q852.1 282.7 817.7 282.7Q792.3 282.7 777.8 271.9Q763.4 261 757.4 237.5L793.5 232.4Q798.8 252.5 818.1 252.5Q834.2 252.5 842.9 237.1Q851.6 221.6 851.9 191.3Q846.7 201.5 834.9 207.3Q823 213.1 809.4 213.1Q783.9 213.1 769 195.8Q754 178.6 754 149Q754 118.7 771.6 101.6Q789.1 84.5 821.2 84.5Q855.8 84.5 872.7 108.5Q889.6 132.5 889.6 180.6ZM849 153.7Q849 135.8 841.1 125.2Q833.3 114.6 820.3 114.6Q807.6 114.6 800.3 123.8Q792.9 133 792.9 149.3Q792.9 165.3 800.2 174.9Q807.4 184.6 820.4 184.6Q832.7 184.6 840.9 176.2Q849 167.8 849 153.7Z","10":"M606.2 280V251.4H653.9V120L607.7 148.9V118.7L656 87.4H692.3V251.4H736.5V280Z M888.5 183.6Q888.5 232.4 871.8 257.6Q855 282.7 821.5 282.7Q755.4 282.7 755.4 183.6Q755.4 149 762.6 127.1Q769.8 105.3 784.3 94.9Q798.8 84.5 822.6 84.5Q856.8 84.5 872.7 109.2Q888.5 134 888.5 183.6ZM850 183.6Q850 157 847.4 142.2Q844.8 127.4 839 121Q833.3 114.6 822.3 114.6Q810.7 114.6 804.8 121.1Q798.8 127.6 796.3 142.3Q793.8 157 793.8 183.6Q793.8 210 796.4 224.8Q799.1 239.7 804.9 246.1Q810.7 252.5 821.8 252.5Q832.7 252.5 838.7 245.8Q844.6 239 847.3 224.1Q850 209.2 850 183.6Z"};
// v246 (Jeff, Dec 4, 2026): baked paths are back, at 10x resolution.
// v245's real-text rendering made the W render bolder than the other
// letters (Comfortaa's own weight varies by glyph) — the baked paths
// keep every letter the same bold weight via the uniform stroke
// (letters stroke-width 30, values 10, paint-order stroke, round
// joins — the v244 treatment, scaled x10 into a 1000-unit viewBox,
// coordinates at 3-decimal precision). The face is an SVG rounded
// rect and the ring is an SVG stroke, so the corners and the ring
// rasterize as one unit with the face — no CSS border-radius clip,
// no box-shadow seam, no dark hairline at the ring/face boundary.
// kind is the tile's context ('board' 32px, 'rack' 54px, 'ghost'
// 92px, 'mini' 6px) so the 8px corner radius stays exact at every
// size. ring is null, 'gold' (#ffd166: pending / selected) or
// 'white' (#fff: last word).
// v289 (Jeff, Dec 12, 2026): the viewBox is NO LONGER expanded by
// a ring margin. It used to be (-M-1, -M-1, 1000+2M+2) with the SVG
// element 6px larger than the tile (CSS inset:-3px), so the face
// mapped to the tile only if the element really sized to tile+6.
// On some widths (375px iPhone X, 402/430px iPhone 16s) the SVG
// resolved to tile-size shifted -3px instead — the face rendered
// ~5.5px small and offset up-left, and the tile's opaque CSS
// backing showed as a doubled cyan copy at bottom-right (measured
// on Jeff's mom's screenshot: face ~5.5px short, ~3px up-left).
// The viewBox is now exactly 0 0 1000 1000 and the element is
// exactly the tile (CSS inset:0, width/height 100%), so the face
// maps to the tile at EVERY width by construction — there is no
// auto-sized box left to resolve wrong. The ring's outer 2.5px
// paints outside the element via overflow:visible on the svg.
function tileSVG(letter, gold, grey, kind, ring) {
  const val = ({ A: 1, B: 4, C: 4, D: 3, E: 1, F: 5, G: 3, H: 4, I: 1, J: 9, K: 6, L: 2, M: 4, N: 2, O: 1, P: 4, Q: 10, R: 1, S: 1, T: 1, U: 2, V: 6, W: 5, X: 8, Y: 5, Z: 9 })[letter];
  const gid = 'tg' + (tileSVG.n = (tileSVG.n || 0) + 1);
  const sizePx = { board: 32, rack: 54, ghost: 92, mini: 6 }[kind] || 32;
  const R = (8 / sizePx) * 1000; // 8px corner radius, in viewBox units
  const vb = '0 0 1000 1000';
  const stops = grey ? ['#91a8b2', '#7b929c', '#697f88'] : gold ? ['#ffe9a8', '#ffd166', '#e0a92e'] : ['#7df3ff', '#03eaff', '#00b8d2'];
  const ringColor = ring === 'white' ? '#fff' : ring === 'gold' ? '#ffd166' : null;
  // v246: the ring is drawn UNDER the face, stroke 5, at exactly
  // the face's position (same x/y/w/h/rx). The face (drawn next,
  // opaque) covers the ring's inner 2.5px, so the visible ring is
  // exactly the outer 2.5px and its inner boundary IS the face's
  // edge — no independent AA seam between two shapes (the old
  // ring-on-top left a dark hairline where its inner edge met the
  // face). The visible band is concentric: outer radius R+2.5px,
  // inner R.
  // v250 (Jeff, Dec 4, 2026): the stroke is 5, not 4. With the
  // v289 viewBox the face maps exactly to the tile at every width,
  // so the 5px stroke reaches 2.5px into the 3px gap and adjacent
  // rings genuinely overlap by 2px — gold (z-index 2)
  // deterministically covers white at the shared edge in both DOM
  // orders. The ring reads 0.5px thicker than a 4px stroke would;
  // the colour and style are unchanged.
  const ringEl = ringColor ? `<rect x="0" y="0" width="1000" height="1000" rx="${R}" fill="none" stroke="${ringColor}" stroke-width="5" vector-effect="non-scaling-stroke"/>` : '';
  return `<svg viewBox="${vb}" xmlns="http://www.w3.org/2000/svg" aria-hidden="true"><defs><linearGradient id="${gid}" x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stop-color="${stops[0]}"/><stop offset="50%" stop-color="${stops[1]}"/><stop offset="100%" stop-color="${stops[2]}"/></linearGradient></defs>${ringEl}<rect x="0" y="0" width="1000" height="1000" rx="${R}" fill="url(#${gid})"/><path d="${TILE_LETTER_PATHS[letter]}" fill="#1a1d24" stroke="#1a1d24" stroke-width="30" stroke-linejoin="round" paint-order="stroke"/><path d="${TILE_VALUE_PATHS[String(val)]}" fill="#1a1d24" stroke="#1a1d24" stroke-width="10" stroke-linejoin="round" paint-order="stroke"/></svg>`;
}
// Out of time = human clock at 0 (displayed, i.e. elapsed-adjusted on
// your turn), whatever the turn field currently says: after timeout the
// turn flips to the bot, but the human clock is still 0.
function humanOutOfTime() {
  if (!game || game.status !== 'active') return false;
  const humanRemaining = Math.max(0, game.clocks.turn === 'human' ? game.clocks.human - (Date.now() - gameFetchAt) : game.clocks.human);
  return humanRemaining <= 0;
}
// v308: the mirror — the OPPONENT's clock is at 0. Read from the RAW
// server clocks, never the extrapolated display clock: the byoyomi
// arm (tickClocks, v260) uses the same rule, because an extrapolated
// 0 can transiently precede the server's 0, and the server's
// /time-expired validation (settleClock) only passes on a real 0.
// For offline games the raw clocks ARE the authoritative local
// clocks (the tick zeroes the bot clock in the bot-0 branch). A
// correct late flip beats a wrong early one.
function botOutOfTime() {
  if (!game || game.status !== 'active') return false;
  return game.clocks.bot <= 0;
}
// v308: the opponent is out of time and you are ahead — the "Exit"
// state (mirror of the v251 out-of-time-and-losing exit). Losing or
// tied is NOT this state.
function oppOutOfTimeWinning() {
  return botOutOfTime() && !!(game && game.scores && game.scores.human > game.scores.bot);
}
// v138: a bot game (Doppelgänger/Fishstick) with no moves played
// yet is a free exit — forfeiting records nothing, so the button
// reads "Exit" instead of "Forfeit". Persona and real-player games
// never get a free exit (their forfeit is a loss even before the
// first move), so they always read "Forfeit" until the clock runs
// out. Out of time reads "Exit" ONLY when losing (v251, Jeff Dec 4,
// 2026: his 168-101 win showed "Exit" while winning) — a winning or
// tied out-of-time player still reads "Forfeit", matching the click
// path (wasOutOfTime && wasLosing). v308 (Jeff, Dec 15, 2026) is the
// mirror: the OPPONENT out of time while you are WINNING also reads
// "Exit" — you can leave and still win (oppOutOfTimeWinning). No
// button anywhere in the game says "Leave" anymore.
function isFreeExitBotGame() {
  return !!(game && (game.botType === 'competitive' || game.botType === 'fishstick')
    && Array.isArray(game.moveLog) && game.moveLog.filter((e) => !e || !e.passed).length === 0);
}
function forfeitLabel() {
  if (isFreeExitBotGame()) return 'Exit';
  // v251: out-of-time "Exit" is gated on losing — winning or tied
  // stays "Forfeit" (same comparison as the click path's wasLosing).
  if (humanOutOfTime() && game && game.scores && game.scores.human < game.scores.bot) return 'Exit';
  // v308: the mirror — opponent out of time and you are winning
  // reads "Exit" too (same helper as the click path).
  if (oppOutOfTimeWinning()) return 'Exit';
  return 'Forfeit';
}
// After your time expires AND you are losing, the Forfeit button reads
// "Exit" instead: the opponent plays on, but you can leave without
// waiting. Never overwrites the armed "SURE?" confirm, and only writes
// when the label actually changes, so it is cheap to call every tick.
function updateForfeitLabel() {
  const btn = $('forfeitBtn');
  if (!btn || armed[btn.id]) return;
  const label = forfeitLabel();
  if (btn.textContent !== label) btn.textContent = label;
}
// Post-game replay (v123, items 5+6): step through the finished
// game's move sequence. The board at step n is the empty board plus
// the placements of moveLog[0..n-1]; the scores are the running
// totals at that step. moveLog is chronological (the server records
// it in applyMove, the client in applyLocalMove), so a clock-0
// stretch where one side plays several moves in a row replays in
// exactly the order it was played. Games without a moveLog (played
// before v123) show the final board only — the arrows are disabled.
function replayStateAt(n) {
  const board = Array.from({ length: 10 }, () => Array(10).fill(null));
  let human = 0, bot = 0;
  const log = (game && game.moveLog) || [];
  for (let i = 0; i < n && i < log.length; i++) {
    const m = log[i];
    (m.placements || []).forEach((p) => { board[p.row][p.col] = p.letter; });
    if (m.side === 'human') human += m.score || 0; else bot += m.score || 0;
  }
  return { board, human, bot };
}
function replayCanStep() {
  return !!(game && game.status === 'finished' && Array.isArray(game.moveLog) && game.moveLog.length > 0);
}
// Per-player clock rewind (v128, item 1; fixed v155): each side's
// remaining time at replay step n comes from the nearest moveLog
// entry at or before n — every entry carries BOTH clocks as of
// right after that move. The old per-side walk (each side's clock
// from that side's own most recent move) was wrong when a clock
// changed without its owner moving: a clock that runs to 0 on its
// owner's turn logs no move for that turn, and a -30s pass is never
// logged either, so the change is only recorded in the next mover's
// snapshot — and the replay froze the dead clock at its last move's
// value (0:02) for the whole trailing stretch instead of 0:00.
// Step 0 is the start, the final step is the board right after the
// last move — so it shows the clocks recorded ON that move, not the
// game's actual final clocks. v212 (Jeff, Nov 28): his last move
// was played with ~10s left, then his shot clock expired while he
// thought about the next move, and the recap read the end-of-game
// clocks (0:00) for that move. A log with no clocks at all
// (pre-v126) falls back to the final clocks.
function replayClocksAt(n) {
  const log = (game && game.moveLog) || [];
  const total = log.length;
  if (n === 0) return { human: 240000, bot: 240000 };
  if (n >= total) {
    for (let i = total - 1; i >= 0; i--) {
      const e = log[i];
      if (e && e.clocks) return { human: e.clocks.human, bot: e.clocks.bot };
    }
    return { human: game.clocks.human, bot: game.clocks.bot };
  }
  for (let i = n - 1; i >= 0; i--) {
    const e = log[i];
    if (e && e.clocks) return { human: e.clocks.human, bot: e.clocks.bot };
  }
  return { human: game.clocks.human, bot: game.clocks.bot };
}
// v148: whether the move at replay step n was optimal. The moveLog
// entry carries no isOptimal flag — it lives on game.moves[side] —
// so match by index: the nth NON-PASS play by side S in the log is
// game.moves[S][n]. Passes are logged since v222 (as review steps),
// so the count skips them, or every optimal flag after a pass
// would shift by one. A pass step itself is never optimal.
function replayMoveIsOptimal(n) {
  if (!game || !game.moveLog || n < 1 || n > game.moveLog.length) return false;
  const m = game.moveLog[n - 1];
  if (m.passed) return false;
  // v225b: a STRIPPED pass (pre-fix sync payload, no passed flag)
  // is placement-less — it has no move to be optimal.
  if (!(m.placements || []).length) return false;
  const moves = (game.moves && game.moves[m.side]) || [];
  let idx = -1;
  for (let i = 0; i < n; i++) if (game.moveLog[i].side === m.side && !game.moveLog[i].passed && (game.moveLog[i].placements || []).length) idx++;
  if (moves[idx] && moves[idx].isOptimal) return true;
  // v196: server games opened from Game History (or a profile stat)
  // carry no game.moves — serializeGame never sends it — so fall
  // back to the stats payload, which lists that side's optimal moves
  // by their 1-based per-side number (same numbering as idx + 1).
  // Both the moveLog and the stats payload are flipped to viewer
  // terms, so the index aligns for either player's view. A missing
  // stats object reads as today (no blue), never a crash.
  const st = game.stats && game.stats[m.side];
  if (st && Array.isArray(st.optimalMoves)) {
    const num = idx + 1;
    for (const o of st.optimalMoves) if (o && o.n === num) return true;
  }
  return false;
}
// v170: the last cell of the main word on a replayed board — where
// the review's point bubble rides. moveLog placements are in DROP
// order (the server stores them verbatim), so the last placement is
// the last tile the player happened to drop, not the last letter of
// the word: Jeff's AX (X dropped first) put the bubble on A. The
// replayed board at this step already holds the main word, so walk
// its run: the placed tiles all lie on the main word's line, and the
// run along that line — extended over pre-existing tiles the word
// was built off — IS the main word. Its last cell is the target.
// A single placement gives no direction from the placements alone,
// so the run whose letters spell mainWord wins (horizontal first).
// Falls back to the positionally last placed tile in the play
// direction — the live board's showBubble fallback — when the run
// does not match (a log that predates mainWord, or a corrupt one).
function replayMainWordLastCell(board, m) {
  const pls = (m && m.placements) || [];
  if (!pls.length) return null;
  const word = String((m && m.mainWord) || '').toUpperCase();
  const runCells = (r, c, dr, dc) => {
    let sr = r, sc = c;
    while (board[sr - dr] && board[sr - dr][sc - dc]) { sr -= dr; sc -= dc; }
    const cells = [];
    let cr = sr, cc = sc;
    while (board[cr] && board[cr][cc]) { cells.push([cr, cc]); cr += dr; cc += dc; }
    return cells;
  };
  const lettersOf = (cells) => cells.map(([r, c]) => board[r][c]).join('');
  const sameRow = pls.every((p) => p.row === pls[0].row);
  const sameCol = pls.every((p) => p.col === pls[0].col);
  const dirs = [];
  if (sameRow) dirs.push([0, 1]);
  if (sameCol) dirs.push([1, 0]);
  if (!dirs.length) dirs.push([0, 1], [1, 0]);
  for (const [dr, dc] of dirs) {
    const cells = runCells(pls[0].row, pls[0].col, dr, dc);
    if (!word || lettersOf(cells) === word) return cells[cells.length - 1];
  }
  const sorted = pls.slice().sort((a, b) => sameRow ? a.col - b.col : a.row - b.row);
  const last = sorted[sorted.length - 1];
  return [last.row, last.col];
}
// v215 (Jeff, Nov 30, 2026): game-review redesign — the rack at a
// replay step, from the LOCAL per-move rack log (game._reviewPlays,
// attached at review entry for unsynced local games; the server
// moveLog carries placements/words/scores only, no racks). The log
// is one entry per non-pass move, in the same chronological order
// as moveLog — but match by placements (unique per game), with the
// plain index as fallback, so a drift can never show the wrong
// rack. No rack data (a synced past game — the outbox record is
// deleted on sync, and persona games never had one) returns null,
// and the review shows empty dark tiles instead (Jeff, Nov 30).
// v227 Phase 4 (Jeff, Dec 2, 2026): the review shows ONLY the
// human's deck. A human step shows the human's rack before that
// move (the plays entry's own rack). A bot step shows the human's
// rack from the human's most recent move at or before that step —
// frozen across consecutive bot moves (e.g. when the human is out
// of time and the bot plays move after move, the deck does not
// change). If no human move has happened yet (bot moved first),
// show the human's initial rack (the first human plays entry's
// rack, which is pre-first-move). The old behaviour returned the
// MOVER's rack, so bot steps showed Dopp's deck.
// v270: the human's stored rack, validated (1-6 slots, letters or
// nulls only, at least one letter) — the deck for a 0-0 forfeit
// review and the final-step fallback below. A forfeit before the
// game-start countdown deals no rack, so an empty/null rack stays
// empty tiles and Optimal stays hidden.
function validatedHumanRack() {
  const r = game && game.humanRack;
  if (Array.isArray(r) && r.length >= 1 && r.length <= 6
      && r.some((t) => typeof t === 'string' && /^[A-Z]$/.test(t))
      && r.every((t) => t === null || (typeof t === 'string' && /^[A-Z]$/.test(t)))) return r.slice();
  return null;
}
function replayRackAt(n) {
  if (!game) return null;
  const log = game.moveLog || [];
  // v270 (Jeff, Dec 8, 2026): a 0-0 forfeit has an empty moveLog,
  // so there is no log entry to read a rack from — but the opening
  // rack was dealt (game.humanRack) unless the forfeit came before
  // the game-start countdown. Show the dealt rack as the deck.
  if (!log.length) return validatedHumanRack();
  if (n < 1) return null;
  const m = log[n - 1];
  if (!m) return null;
  const plays = game._reviewPlays || null;
  // v215: server plays first (future games — persisted on sync /
  // recorded on every online play), the local record second
  // (unsynced or rejected games). Past games have neither, and
  // the rack shows empty tiles instead.
  const serverPlays = Array.isArray(game.plays) && game.plays.length ? game.plays : null;
  const rackLog = serverPlays || plays;
  // v222: an auto-pass step shows empty dark tiles — the rack does
  // not change on a pass, and no rack is logged for one (a plays
  // entry with empty placements would fail sync validation, so none
  // exists). The board is likewise unchanged (replayStateAt rebuilds
  // from placements, and a pass has none).
  // v225b: a STRIPPED pass (pre-fix sync payload, no passed flag)
  // is placement-less too — same empty tiles.
  if (m.passed && m.noMoves) return null;
  if (!m.passed && !(m.placements || []).length) return null;
  // v245 (Jeff, Dec 4, 2026): a MANUAL pass by the human returns
  // the rack — the pass draws no tiles, so it is the rack at the
  // player's next real move (its plays entry records the rack
  // before it); if the game ended on the pass, the final stored
  // rack. The Optimal button needs this rack to show what the
  // player could have played instead of passing. A manual pass by
  // the opponent keeps the empty tiles (Optimal is human-only).
  if (m.passed && !m.noMoves) {
    if (m.side !== 'human') return null;
    if (!Array.isArray(rackLog) || !rackLog.length) return null;
    // Real moves before the pass; the next plays entry by the
    // human at/after that count is the next real move.
    let before = 0;
    for (let i = 0; i < n - 1; i++) {
      const e = log[i];
      if (e && !e.passed && (e.placements || []).length) before++;
    }
    for (let i = before; i < rackLog.length; i++) {
      const p = rackLog[i];
      if (p && p.side === 'human' && Array.isArray(p.rack) && p.rack.length === 6) return p.rack.slice();
    }
    // No later real move by the human — the final stored rack.
    const finalRack = validatedHumanRack();
    if (finalRack) return finalRack;
    return null;
  }
  if (!Array.isArray(rackLog) || !rackLog.length) return null;
  const key = (ps) => (ps || []).map((p) => p.row + ',' + p.col + ',' + p.letter).sort().join('|');
  const want = key(m.placements);
  // Find the plays entry for this step (by placements, else by
  // non-pass index) and keep its INDEX — the human's frozen rack
  // is found by position in the log, not by re-matching.
  let idx = -1;
  for (let i = 0; i < rackLog.length; i++) {
    const p = rackLog[i];
    if (p && key(p.placements) === want && Array.isArray(p.rack) && p.rack.length === 6) { idx = i; break; }
  }
  if (idx === -1) {
    // v222: the index fallback counts NON-PASS entries only — plays
    // has one entry per real move, while the log may also hold pass
    // steps, so the plain log index would drift after a pass.
    // v225b: count only entries that are both non-pass AND
    // placement-bearing — a stripped pass (no passed flag, no
    // placements) is not a real move either, or the rack drifts
    // by one after it.
    let nonPass = 0;
    for (let i = 0; i < n; i++) if (log[i] && !log[i].passed && (log[i].placements || []).length) nonPass++;
    idx = nonPass - 1;
    const byIdx = rackLog[idx];
    if (!byIdx || !Array.isArray(byIdx.rack) || byIdx.rack.length !== 6) return null;
  }
  const entry = rackLog[idx];
  const entrySide = (entry && entry.side) || m.side;
  // Human step: the entry's own rack is the human's rack before
  // that move.
  if (entrySide === 'human') return entry.rack.slice();
  // v231 item 8 (Jeff, Dec 2, 2026): a bot step shows the human's
  // rack AFTER the human's most recent move was replenished — that
  // is exactly the pre-move rack of the NEXT human move, so scan
  // FORWARD for it. A pass draws no tiles, so the rack is unchanged
  // across a pass step and the next human entry's rack is still the
  // right one. Bot-first games: the first human entry's rack is the
  // initial rack, so the first bot step shows it too.
  for (let i = idx + 1; i < rackLog.length; i++) {
    const p = rackLog[i];
    if (p && p.side === 'human' && Array.isArray(p.rack) && p.rack.length === 6) return p.rack.slice();
  }
  // Final bot step (no next human move — the game ended on the
  // opponent's move): the human's final stored rack after their
  // last move, when the game record has one (the local record
  // carries humanRack via offlineRecord, and the server game view
  // returns it too). Validated: 1-6 slots, letters or nulls only,
  // at least one letter.
  const finalRack = validatedHumanRack();
  if (finalRack) return finalRack;
  // Fallback (no final rack on the record): the v227 behaviour —
  // the pre-move rack of the human's most recent move.
  for (let i = idx - 1; i >= 0; i--) {
    const p = rackLog[i];
    if (p && p.side === 'human' && Array.isArray(p.rack) && p.rack.length === 6) return p.rack.slice();
  }
  return null;
}
// v215: the review deck — the HUMAN's rack at this step, display
// only (no drag, no tap). v231 item 8: a bot step shows the rack
// AFTER the human's last move was replenished (the next human
// move's pre-move rack), and the final bot step shows the human's
// final stored rack — never the frozen pre-move rack. No rack
// data: six empty dark tiles, the same blank slots the live rack
// shows for placed tiles, so the space and layout never shift.
function renderReviewRack(rack) {
  const rackEl = $('rack');
  rackEl.innerHTML = '';
  const letters = Array.isArray(rack) ? rack : null;
  for (let i = 0; i < 6; i++) {
    const t = document.createElement('div');
    if (letters && letters[i]) {
      t.className = 'tile';
      t.innerHTML = tileSVG(letters[i], false, false, 'rack');
      t.dataset.letter = letters[i];
    } else {
      t.className = 'tile empty';
    }
    rackEl.appendChild(t);
  }
}
// v215: the move line, in the live game's .lastplay slot (11px,
// left for a human move, right for a bot move) — the words formed
// plus the score, exactly as during a game.
// v273 (Jeff, Dec 9, 2026): live and review render identically —
// grey words, blue +score, gold tags after the score in order
// bingo, duello, optimal. The line NEVER recolors (the old v217
// whole-line blue for optimal / gold for bingo is gone); a bingo
// that was also optimal shows all three tags, not just the optimal
// one. DUELLO is derived from the stored words (w.word ===
// 'DUELLO', same as the scoring logic) so it works for already-
// played games too, whose moveLog entries carry no isDuello field.
function renderReviewMoveLine(n) {
  const moveEl = $('lastPlay');
  const log = (game && game.moveLog) || [];
  moveEl.classList.add('review-move');
  // v216 (Jeff, Nov 30, 2026): step 0 shows nothing — no
  // "Start of game". The classes stay (from-human alignment, no
  // optimal/bingo) so the .lastplay slot keeps its height and the
  // board does not jump when stepping to move 1.
  if (n === 0) {
    moveEl.textContent = '';
    moveEl.classList.remove('auto-pass');
    moveEl.classList.remove('from-bot');
    moveEl.classList.add('from-human');
    return;
  }
  const m = log[n - 1];
  if (!m) {
    moveEl.textContent = 'Final board';
    moveEl.classList.remove('auto-pass');
    moveEl.classList.remove('from-bot');
    moveEl.classList.add('from-human');
    return;
  }
  // v222 (Jeff, Dec 1, 2026): a no-moves auto-pass is a move in
  // the review log — "no possible moves, -30s", whole line red.
  // No optimal/bingo: a pass has no move to be optimal, and the
  // -30s is not a score. Same textContent/innerHTML pairing as
  // v220 (the harness stub keeps them independent).
  // v245 (Jeff, Dec 4, 2026): a MANUAL pass is a review step too —
  // it reads "passed -30s", still whole line red, and (unlike the
  // auto-pass) the Optimal button stays live for it — see
  // reviewOptimalMove / replayRackAt. The board is unchanged
  // (replayStateAt rebuilds from placements, a pass has none).
  // v225b (Jeff, Dec 1, 2026 — game 428): a pass STRIPPED by a
  // pre-fix sync payload (buildSyncPayload dropped passed/auto/
  // noMoves) reaches the review wordless, scoreless and
  // placement-less, with no passed flag — it is a pass all the
  // same. No legitimate moveLog entry looks like that: real moves
  // always have placements + words + score, and (since v245)
  // manual passes carry the passed flag — so a stripped pass is
  // still distinct by the missing flag, and it renders the same
  // red line instead of "+0".
  const isStrippedPass = !(m.placements || []).length && !(m.words || []).length && !m.mainWord && !m.score;
  if (m.passed || isStrippedPass) {
    // A manual pass (passed, not noMoves) reads "passed -30s"; an
    // auto-pass and a stripped pass read "no possible moves, -30s".
    const manual = !!m.passed && !m.noMoves;
    moveEl.textContent = manual ? 'passed -30s' : 'no possible moves, -30s';
    moveEl.innerHTML = manual ? 'passed <span class="pts">-30s</span>' : 'no possible moves, <span class="pts">-30s</span>';
    moveEl.classList.add('auto-pass');
    moveEl.classList.toggle('from-human', m.side === 'human');
    moveEl.classList.toggle('from-bot', m.side !== 'human');
    return;
  }
  moveEl.classList.remove('auto-pass');
  const words = (m.words || []).map((w) => w.word).filter(Boolean);
  const wordStr = words.length ? words.join(', ') : (m.mainWord || '');
  const opt = replayMoveIsOptimal(n);
  const bingo = (m.placements || []).length === 6;
  const isDuello = (m.words || []).some((w) => w.word === 'DUELLO');
  // v220 (Jeff, Dec 1, 2026): the +## rides in a .pts span (blue),
  // exactly as in a live game — the words stay grey, the score is
  // blue, and each tag rides in a gold .tag span after the score,
  // in order duello, bingo, optimal. v274 (Jeff, Dec 9, 2026): each
  // tag is prefixed with a grey bullet OUTSIDE the gold span, so the
  // line reads "WORD +XX • duello! +30 • bingo! +30 • optimal move!".
  // v275 (Jeff, Dec 9, 2026): a 6-tile DUELLO shows BOTH tags —
  // "DUELLO +XX • duello! +30 • bingo! +30" — and counts as 2 bingos
  // in the lifetime stat; a reuse-DUELLO (fewer than 6 tiles) shows
  // only " • duello! +30" and counts as 1 bingo.
  // The textContent assignment first: the test harness's DOM stub
  // keeps textContent/innerHTML as independent strings (it never
  // derives textContent from parsed HTML), so both are set — in a
  // real browser the innerHTML below replaces the text node and the
  // derived textContent is byte-identical to the old textContent form.
  const lineText = wordStr + ' +' + (m.score || 0) + (isDuello ? ' • duello! +30' : '') + (bingo ? ' • bingo! +30' : '') + (opt ? ' • optimal move!' : '');
  moveEl.textContent = lineText;
  moveEl.innerHTML = wordStr + ' <span class="pts">+' + (m.score || 0) + '</span>' + (isDuello ? ' • <span class="tag">duello! +30</span>' : '') + (bingo ? ' • <span class="tag">bingo! +30</span>' : '') + (opt ? ' • <span class="tag">optimal move!</span>' : '');
  moveEl.classList.toggle('from-human', m.side === 'human');
  moveEl.classList.toggle('from-bot', m.side !== 'human');
}
// v215: the optimal play from the position BEFORE move n — the
// board at step n-1 plus the mover's rack at that step, through
// the same solver the puzzle Hint uses (solveMovesLocal). The
// first move (n === 1) plays on the empty board, so isFirst.
function reviewOptimalMove(n) {
  if (!localEngine || n < 1) return null;
  // v218 (Jeff, Nov 30, 2026): the Optimal button is clickable
  // ONLY on the viewing player's own moves. On the opponent's
  // steps your rack does not apply, so no optimal is computed or
  // shown for them at all — the choke point is here (both the
  // button bubble and the tap go through this function).
  const lm = (game.moveLog || [])[n - 1];
  if (!lm || lm.side !== 'human') return null;
  // v222: Optimal is disabled on an auto-pass step — a pass has no
  // move to improve (the rack guard in renderReplay disables it too).
  // v245 (Jeff, Dec 4, 2026): a MANUAL pass is different — the
  // player chose to pass instead of playing, so Optimal shows what
  // they could have done instead. Only the no-moves auto-pass
  // (no legal move existed) has no optimal to show.
  if (lm.passed && lm.noMoves) return null;
  const rack = replayRackAt(n);
  if (!rack) return null;
  const st = replayStateAt(n - 1);
  let moves = [];
  try { moves = solveMovesLocal(st.board, rack, n === 1, true) || []; } catch { moves = []; }
  return moves[0] || null;
}
// v216: the review has NO Hint stage — the old reviewBoardHintSet
// highlight path is deleted with it (the puzzle keeps its own
// Hint, with the 'opt-hint' class). The review button goes
// straight to Optimal.
// v215: review Optimal / Hide — display-only (v216, Jeff Nov 30:
// no Hint stage — the button reads "Optimal" and toggles
// Optimal <-> Hide). Optimal places the optimal tiles where the
// step's board is still empty (a cell the played move already
// filled keeps its tile); Hide re-renders the step and resets to
// Optimal. Stepping to another move (renderReplay) clears the state.
// v217 (Jeff, Nov 30, 2026): the review's Optimal reveal — the
// NEWLY placed tiles render GOLD (black letters/numbers) and the
// point bubble goes BLACK with GOLD numbers, showing the optimal
// score on the optimal word's last cell. Only tiles the reveal
// newly places are gold — tiles already on the board stay blue.
// The gold tiles get the same definition tap as a placed word
// (showDefinition reads them via the v217 overlay there).
// Called by reviewBoardHint on a fresh reveal and by renderReplay
// when a re-render lands on the same revealed step, so the gold
// survives a poll landing or the stat window dismissing.
// v217 item 5: the reveal FIRST removes the step's actual play from
// the board (only that step's move — earlier moves stay, they are
// the position the optimal is computed from), then places the
// optimal's tiles. The board after Optimal shows the position
// BEFORE the step's move, plus the optimal move's tiles. Takes the
// step number now, so it can derive the pre-move board itself.
function reviewApplyGold(mv, n) {
  const pre = replayStateAt(n - 1);
  const cells = document.querySelectorAll('#board .cell');
  // Remove the step's played tiles: each played cell's tile child
  // comes off, the last-word highlight clears, and the premium label
  // returns, so the cell looks exactly like the pre-move board cell.
  const played = (game.moveLog[n - 1] && game.moveLog[n - 1].placements) || [];
  for (const p of played) {
    const cell = cells[p.row * 10 + p.col];
    if (!cell) continue;
    for (const k of Array.from(cell.children || [])) { if (String(k.className || '').split(/\s+/).includes('tile')) k.remove(); }
    cell.classList.remove('last-word');
    // v217 follow-up (item 2): the textContent wipe below also
    // removes a point bubble attached to this cell — but NOT the
    // inline zIndex attachBubble set on it. A played cell keeping
    // zIndex 50 paints over the gold bubble's parent cell (also
    // zIndex 50) whenever it comes later in DOM order, which is
    // how Jeff's AJI bubble ended up tucked behind its right
    // neighbour. The wipe must take the stacking context with it;
    // hideBubble cannot clean it because the bubble is already gone.
    cell.style.zIndex = '';
    const prem = game.premiums && game.premiums[`${p.row},${p.col}`];
    cell.textContent = prem || '';
  }
  (mv.placements || []).forEach((p) => {
    if (pre.board[p.row] && pre.board[p.row][p.col]) return;
    const cell = cells[p.row * 10 + p.col];
    if (!cell) return;
    const t = document.createElement('div');
    t.className = 'tile gold';
    t.innerHTML = tileSVG(p.letter, true, false, 'board');
    t.addEventListener('pointerdown', () => {
      if (!$('defPopover').classList.contains('hidden')) return;
      defJustOpened = true;
      showDefinition(p.row, p.col);
    });
    cell.appendChild(t);
  });
  // The played move's bubble comes off; the gold bubble shows the
  // optimal score on the optimal word's last cell (the run walk,
  // same as the played bubble — the revealed tiles complete the
  // word, so walk the PRE-move board with them overlaid).
  hideBubble();
  const goldBoard = pre.board.map((row) => row.slice());
  for (const p of mv.placements || []) goldBoard[p.row][p.col] = p.letter;
  const target = replayMainWordLastCell(goldBoard, { placements: mv.placements, mainWord: mv.mainWord });
  if (target) attachBubble(mv.score || 0, target, 'gold');
}
// v217 follow-up (item 3, Jeff Nov 30, 2026): the Optimal button's
// own chrome. When ENABLED its border is GOLD (#ffd166, not the
// blue the other buttons keep) and a point bubble hangs off its
// bottom edge — centred, straddling the border, BLACK with a THIN
// GOLD outline and GOLD numbers showing the optimal move's score
// for THIS review step (to entice the tap). The Hide state keeps
// the gold border but has NO bubble; the DISABLED state (optimal
// already played / no rack / the opponent's step — v218, Jeff Nov
// 30, 2026: Optimal is clickable ONLY on YOUR moves) stays grey
// as-is, no border, no bubble.
// The score is computed at render time via the per-game/step/rack
// cache (reviewOptCache*) so stepping to another step updates the
// bubble; reviewBoardHint reuses the same cached move on tap. The
// rack is part of the key: replayRackAt can return a different rack
// for the same step when the server plays arrive after the local
// log (or a test mutates the rack) — a stale cached move would
// reveal the wrong optimal and show the wrong bubble score.
// v270: the Optimal score bubble is a DOM element that outlives the
// review that set it — reviewSyncOptimalButton only runs from
// renderReplay, which never runs for a no-moveLog game, so a stale
// number ("29") could survive into a 0-0 forfeit recap. Every
// review entry hides it up front, and the no-log disable block
// hides it on every render, so no stale badge can survive.
function hideReviewOptimalBubble() { const bub = $('reviewOptimalBubble'); if (bub) bub.classList.add('hidden'); }
function reviewSyncOptimalButton(n) {
  const btn = $('reviewHintBtn');
  const bub = $('reviewOptimalBubble');
  if (!btn) return;
  const revealed = reviewHintStage === 'revealed';
  btn.classList.toggle('optimal-gold', !btn.disabled);
  if (!bub) return;
  if (revealed || btn.disabled) { bub.classList.add('hidden'); return; }
  const rackKey = (replayRackAt(n) || []).join(',');
  let mv = null;
  if (game && reviewOptCacheGame === game.id && reviewOptCacheStep === n && reviewOptCacheRack === rackKey) mv = reviewOptCacheMove;
  else { mv = reviewOptimalMove(n); reviewOptCacheGame = game ? game.id : null; reviewOptCacheStep = n; reviewOptCacheRack = rackKey; reviewOptCacheMove = mv; }
  if (mv) { bub.textContent = String(mv.score || 0); bub.classList.remove('hidden'); }
  else bub.classList.add('hidden');
}
function reviewBoardHint() {
  if (!reviewMode || replayIndex === null) return;
  const n = replayIndex;
  if (n < 1) return;
  const btn = $('reviewHintBtn');
  if (reviewHintStage === 'revealed') {
    reviewHintStage = null; reviewHintMove = null; reviewHintStep = -1;
    if (btn) btn.textContent = 'Optimal';
    renderReplay();
    return;
  }
  // v218 (Jeff, Nov 30, 2026): Optimal is only for YOUR moves —
  // on the opponent's steps the button is disabled and a tap does
  // nothing (your rack does not apply there). The revealed branch
  // above runs first, so Hide always works.
  const hm = (game.moveLog || [])[n - 1];
  if (!hm || hm.side !== 'human') return;
  // v217: the optimal was already played at this step — the button
  // is disabled (see renderReplay) and a tap does nothing; there
  // is nothing to reveal (the optimal tiles are already on the
  // board). The revealed branch above runs first, so Hide always
  // works.
  if (replayMoveIsOptimal(n)) return;
  // v317 (Jeff, Dec 17, 2026): Reveal Optimal Words is a Pro
  // feature. A Free user tapping Optimal here gets just the Pro
  // banner over the review instead of the reveal — going Pro there
  // dismisses the banner and the reveal runs (see the Pro card's
  // Go Pro handler); backing out reveals nothing. Pro users fall
  // straight through to the reveal below. The gate sits after every
  // guard above, so it only fires on a tap the button actually
  // allows (your move, not already optimal, a move exists). v319:
  // the banner is an OVERLAY now (openProOverlay) — the review
  // never leaves; the v317 navigation to the Subscription screen
  // is gone. v320: the overlay shows ONLY the Pro card, with the
  // review visible on all sides — title, carousel chrome, Free
  // card, dots, and Back are hidden in overlay mode (see the
  // .pro-overlay CSS).
  if (!(me && me.pro)) {
    reviewOptimalGate = { n };
    openProOverlay();
    return;
  }
  if (reviewHintStep !== n || !reviewHintMove) {
    // v217 follow-up (item 3): reuse the render-time cache when it
    // already holds this step's optimal for the CURRENT rack (the
    // button bubble showed its score) instead of re-running the
    // solver on tap. The rack is part of the key — if it changed
    // since the render, recompute and refresh the cache.
    const rackKey = (replayRackAt(n) || []).join(',');
    if (game && reviewOptCacheGame === game.id && reviewOptCacheStep === n && reviewOptCacheRack === rackKey && reviewOptCacheMove) {
      reviewHintMove = reviewOptCacheMove;
    } else {
      reviewHintMove = reviewOptimalMove(n);
      reviewOptCacheGame = game ? game.id : null; reviewOptCacheStep = n; reviewOptCacheRack = rackKey; reviewOptCacheMove = reviewHintMove;
    }
    reviewHintStep = n;
  }
  const mv = reviewHintMove;
  if (!mv) return;
  reviewApplyGold(mv, n);
  reviewHintStage = 'revealed';
  if (btn) btn.textContent = 'Hide';
  reviewSyncOptimalButton(n);
}
function renderReplay() {
  if (replayIndex === null || !game) return;
  const log = game.moveLog || [];
  // v249 (Jeff, Dec 4, 2026): the review cannot rewind before the
  // first move — the earliest review position is move 1 (the first
  // move is the left-most play). Step 0 (empty board) is not a
  // review position; replayStateAt(0) is still used internally for
  // the pre-move board (Optimal), but the displayed index never
  // goes below 1.
  const n = Math.max(1, Math.min(replayIndex, log.length));
  replayIndex = n;
  const total = log.length;
  const st = replayStateAt(n);
  // Rebuild the board from the replay state (no pending tiles, no
  // drag — the game is over). The last move applied is highlighted.
  // v258 (Jeff, Dec 6, 2026): a 0-0 forfeit has an EMPTY moveLog, so
  // log[n - 1] is undefined at the clamped n = 1 — the old code read
  // .placements off undefined and threw ("undefined is not an object
  // (evaluating 'log[n - 1].placements')", the yellow banner on a
  // 0-0 forfeit vs Harry). Guard it: no last move, no highlight.
  const lastMove = n > 0 ? log[n - 1] : null;
  const lastCells = new Set(((lastMove && lastMove.placements) || []).map((p) => p.row + ',' + p.col));
  const boardEl = $('board'); boardEl.innerHTML = '';
  for (let r = 0; r < 10; r++) for (let c = 0; c < 10; c++) {
    const cell = document.createElement('div');
    const prem = game.premiums[`${r},${c}`];
    cell.className = 'cell' + (prem ? ' ' + prem : '') + (lastCells.has(r + ',' + c) ? ' last-word' : '');
    const letter = st.board[r][c];
    cell.textContent = letter ? '' : (prem || '');
    if (letter) {
      const t = document.createElement('div'); t.className = 'tile' + (lastCells.has(r + ',' + c) ? ' ring-white' : ''); t.innerHTML = tileSVG(letter, false, false, 'board', lastCells.has(r + ',' + c) ? 'white' : null);
      // v163: definitions work during a review too — the same tap
      // opens the word's definition, read off the board at this
      // replay step (showDefinition uses the viewed board).
      t.addEventListener('pointerdown', () => {
        if (!$('defPopover').classList.contains('hidden')) return;
        defJustOpened = true;
        showDefinition(r, c);
      });
      cell.appendChild(t);
    }
    boardEl.appendChild(cell);
  }
  $('scoreHuman').textContent = String(st.human);
  $('scoreBot').textContent = String(st.bot);
  // Clocks rewind to the move (v126; v155: the snapshot, not the
  // per-side walk — each entry carries both clocks as of right after
  // that move, so the nearest entry's snapshot is the true time at
  // the viewed step, including a clock that ran to 0 without its
  // owner moving). Step 0 is the start (4:00 each); the final step
  // shows the clocks recorded on the last move (v212: the game's
  // final clocks would show 0:00 for a move played with time left
  // if the shot clock expired afterwards). Entries logged before
  // v126 carry no clocks — if no entry up to step n has clocks,
  // fall back to the final clocks rather than a wrong time.
  const rc = replayClocksAt(n);
  $('clockHuman').textContent = fmtClock(rc.human);
  $('clockBot').textContent = fmtClock(rc.bot);
  // v260 (Jeff, Dec 7, 2026): the review matches the live game — the
  // scoreboard of the player who made the move at this step carries
  // the blue border. The live game toggles the SAME `active` class
  // on the same panels (.player-panel / .bot-panel, .panel.active
  // { border-color:#03eaff }) for the player whose turn it is; the
  // review has no live turn, so the border follows the mover at
  // step n (log[n-1].side) — word plays AND passes, both players,
  // forward/back arrows and the initial review alike. This runs
  // after renderGame's toggle (which clears both panels for a
  // finished game), so the review border is the one that stands.
  // No new class, no new style: pixel-identical to the live border.
  { const mover = (log[n - 1] && log[n - 1].side) || null;
    document.querySelector('.player-panel').classList.toggle('active', mover === 'human');
    document.querySelector('.bot-panel').classList.toggle('active', mover === 'bot'); }
  // v259 (item 1): the shot clock's time at this step, when it was
  // present (recorded value for v259+ games, clocks-derived 9 for
  // older ones — see renderReviewByoyomi).
  renderReviewByoyomi(n);
  // The point bubble rides with the move just applied (v124): the
  // same +score bubble the live board shows on the last play, so
  // scrolling through the replay shows what each play was worth. A
  // pass has no placements and leaves no bubble. The board was just
  // rebuilt, so no stale bubble survives to clear. v170: the bubble
  // rides on the LAST LETTER of the main word (replayMainWordLastCell
  // walks the word's run on the replayed board) — NOT the last tile
  // dropped, which is what moveLog placements record.
  if (n > 0) {
    const m = log[n - 1];
    const target = replayMainWordLastCell(st.board, m);
    if (target) attachBubble(m.score || 0, target, 'last');
  }
  // v215 (Jeff, Nov 30, 2026): game-review redesign. In a review
  // the status line is gone — the move shows in the .lastplay slot
  // between the scoreboard and the board, as during a game, and the
  // deck below the board shows the mover's rack at that step.
  // v217: the reveal SURVIVES a board rebuild on the SAME step — a
  // poll landing or the stat window dismissing rebuilds via
  // renderGame -> renderReplay, and the gold comes back with it.
  // Stepping away clears it (n !== reviewHintStep); Hide clears
  // it first (stage null before its renderReplay call).
  const wasRevealed = reviewMode && reviewHintStage === 'revealed' && reviewHintStep === n && !!reviewHintMove;
  const revealedMove = wasRevealed ? reviewHintMove : null;
  reviewHintStage = null; reviewHintMove = null; reviewHintStep = -1;
  const hintBtn = $('reviewHintBtn');
  if (hintBtn) hintBtn.textContent = 'Optimal';
  if (reviewMode) {
    renderReviewMoveLine(n);
    renderReviewRack(replayRackAt(n));
    // Hint needs the rack for this step (the solver's input) — a
    // past game with no rack data keeps it disabled, like Share's
    // guard; the rack shows empty tiles instead.
    // v217: Optimal is ALSO disabled when the step's move WAS the
    // optimal — there is nothing to reveal (the optimal tiles are
    // already on the board). Step 0 is unchanged: replayMoveIsOptimal
    // is false below move 1, so only the rack condition governs it.
    // v218 (Jeff, Nov 30, 2026): Optimal is clickable ONLY on the
    // viewing player's own moves — on the opponent's steps your
    // rack does not apply, so the button is disabled there too
    // (grey, no border, no bubble).
    const stepMove = n >= 1 ? log[n - 1] : null;
    const isMyStep = !!stepMove && stepMove.side === 'human';
    if (hintBtn) hintBtn.disabled = !(n >= 1 && isMyStep && !!replayRackAt(n) && !!localEngine) || replayMoveIsOptimal(n);
    const rback = $('reviewBackBtn'), rfwd = $('reviewFwdBtn');
    // v250 (Jeff, Dec 4, 2026): at the first move the back arrow is
    // unclickable (v249 clamps replayIndex to >= 1), so it must render
    // disabled — no blue border — like the forward arrow at the last
    // move. The old `n === 0` test could never fire after the v249
    // clamp, so the arrow looked live while doing nothing.
    if (rback) rback.disabled = n <= 1;
    if (rfwd) rfwd.disabled = n === total;
    // v217: same-step re-render — put the gold back and restore
    // the Hide state (Hide stays enabled: it is the undo).
    if (wasRevealed && revealedMove) {
      reviewApplyGold(revealedMove, n);
      reviewHintStage = 'revealed'; reviewHintMove = revealedMove; reviewHintStep = n;
      if (hintBtn) { hintBtn.textContent = 'Hide'; hintBtn.disabled = false; }
    }
    // v217 follow-up (item 3): the Optimal button's gold border +
    // hanging score bubble for this step (gold border, no bubble
    // once revealed; grey, no bubble when disabled).
    reviewSyncOptimalButton(n);
    return;
  }
  // v218 (Jeff, Nov 30, 2026): the old end screen is gone, so
  // there is no non-review replay path any more — renderReplay
  // only ever runs in review mode now (a finished game enters
  // review mode in renderGame, before this is called). The
  // just-finished status-line branch and the shared arrows row
  // are deleted with it.
}
function stepReplay(dir) {
  if (!replayCanStep()) return;
  // v218 (Jeff, Nov 30, 2026): the old end screen is gone — a
  // finished game is ALREADY in review mode by the time the
  // arrows can be tapped (renderGame enters it at the finish),
  // so there is no first-tap review entry any more. This just
  // steps the replay.
  const total = game.moveLog.length;
  if (replayIndex === null) replayIndex = total;
  // v249: clamp to 1, not 0 — the first move is the left-most play.
  replayIndex = Math.max(1, Math.min(total, replayIndex + dir));
  renderReplay();
}
function clearReplay() { replayIndex = null; }
function renderGame() {
  if (!game) return;
  // v277: re-assert the local optimal tag — a poll that landed
  // before the server's deferred scan saved carries
  // isOptimal=false for the latest move and would otherwise wipe
  // the tag the background solve just set. Provisional and
  // time-boxed (30s) inside applyLocalOptimalToGame; the server's
  // value stands once the record expires.
  applyLocalOptimalToGame(game);
  // v332: prime the turn's optimal scan (see turnOptimal) — the scan
  // for this position starts the moment the player sees the board,
  // so the "optimal move!" tag is decided at the tap. Cheap to call
  // here: the fingerprint guard starts at most one scan per position,
  // and the solve itself is async (worker), never blocking the render.
  primeTurnOptimal();
  refreshDragGhost(); // v238: a held tile's ghost follows the turn if it flips mid-drag
  // v242: a placed-tile drag whose tile was recalled is void — the
  // opponent's move conflicted with the pre-placement, so the whole
  // pre-placement came off the board (v239) and the tile is home in
  // the rack. End the drag NOW, before the board rebuild below
  // destroys the held node and strands the ghost (iOS sends the
  // pointerup to the detached node).
  if (livePlacedDragPend && !pending.includes(livePlacedDragPend)) cleanupStuckDrag();
  // v242: never leave a stranded ghost visible after a render. If no
  // drag is live — no game drag held, no puzzle drag live, no
  // registered drag cleanup — a visible ghost is a leftover from a
  // pointerup lost to a rebuild: hide it. A live game drag sets
  // gameDragPointerDown; a live puzzle drag sets puzzleDragLive and
  // holds pointer capture, so neither is touched here.
  if (!gameDragPointerDown && !puzzleDragLive && !activeDragCleanup) {
    const g = $('dragGhost');
    if (g && !g.classList.contains('hidden')) { g.classList.add('hidden'); dragGhostLetter = null; }
  }
  // v218 (Jeff, Nov 30, 2026): the old post-game end screen is
  // gone — there is no Main Menu / Play Again / Game Stats screen
  // any more. A finished game IS the new review board at once
  // (reviewOrigin 'game'): the stat window pops over it, and
  // dismissing the window leaves the review. History reviews
  // already set reviewMode before rendering, so finished &&
  // !reviewMode is only a game that just ended. wasReviewMode is
  // kept for the profile-refresh block below (it must still run
  // for a game that just finished online).
  const wasReviewMode = reviewMode;
  if (game.status === 'finished' && !reviewMode) {
    reviewMode = true; reviewOrigin = 'game';
    // A fresh review starts with no Optimal state (same reset as
    // enterReviewScreen — a previous review left mid-Reveal must
    // not leak its label or tiles into this one).
    reviewHintStage = null; reviewHintMove = null; reviewHintStep = -1;
    reviewOptCacheGame = null; reviewOptCacheStep = -1; reviewOptCacheMove = null; reviewOptCacheRack = null;
    const reviewHintBtn = $('reviewHintBtn');
    if (reviewHintBtn) reviewHintBtn.textContent = 'Optimal';
    // v270: the bubble is NOT reset above — it is a DOM element
    // that outlives the review that set it, so hide it here or a
    // stale score survives into this review.
    hideReviewOptimalBubble();
    // A forfeit during the countdown ends the game while the
    // countdown is still up — clear it so it never sits over the
    // review board.
    countdownActive = false;
    $('countdownOverlay').classList.add('hidden');
    $('gameScreen').classList.remove('counting');
    // v218: the review deck for a just-finished LOCAL game comes
    // from this device's own per-move rack log (offlinePlays) —
    // the server plays have not arrived yet (the sync is async,
    // and a rejected sync never brings them), so without this the
    // rack would be empty dark tiles and Optimal disabled until
    // a poll returned. Online games carry their racks in
    // game.plays, which arrives with the finished payload, so
    // they need no local log — and the game.offline gate keeps a
    // stale log from an earlier local game off an online one.
    if (game.offline && !game._reviewPlays && offlinePlays.length) game._reviewPlays = offlinePlays.slice();
  }
  // v148: live play never shows the review's blue "played" line.
  const statusEl = $('status'); if (statusEl) { statusEl.classList.remove('review-played'); statusEl.classList.remove('no-moves'); }
  // v233: the board/rack CAN rebuild while a game drag is live.
  // Game drags are document-level (no pointer capture — see
  // enableRackDrag / enablePlacedDrag), so re-creating the captured
  // tile mid-drag no longer strands the gesture: the drag state
  // lives in the closure and the document listeners, and the ghost
  // is a separate element. The old early return is what left Jeff's
  // display frozen on the pre-move board when the opponent moved
  // mid-drag (local bot path: renderGame bailed, the tick still
  // flipped the clock, the move never showed). A FINISHED game is
  // still the exception — the end must render even mid-drag (see
  // endLocalGame): cancel the drag, then render the end.
  if (game.status !== 'active') cleanupStuckDrag();
  // Out of time: any tiles placed but not yet played go straight
  // back to the rack, instead of sitting on the board unplayable
  // while the opponent plays on. Placements are client-only until
  // Play, so this needs no server call. Skipped while a play is in
  // flight, since the server reply settles those tiles. Only on the
  // human's own turn — on the opponent's turn the pending tiles are
  // pre-placements (v233), which stay for the human's next turn.
  // v234: an armed pre-play is never recalled — it fires at the turn
  // flip (byoyomi), so its tiles stay on the board until then.
  if (game.status === 'active' && game.clocks.turn === 'human' && game.clocks.human <= 0 && !playInFlight && !prePlayArmed && pending.length > 0) {
    pending = []; selectedRack = null;
  }
  $('playerName').textContent = me && me.firstName ? me.firstName : 'You';
  appendProCrown($('playerName'), !!(me && me.pro));
  try { const pp = document.querySelector('.player-panel .pfp'); pp.innerHTML = pfpHTML(me); pp.classList.toggle('no-photo', !usablePhoto(me)); const sp = document.querySelector('.stat-pfp .pfp'); sp.innerHTML = pfpHTML(me); sp.classList.toggle('no-photo', !usablePhoto(me)); } catch {}
  // v207: in a review (a finished game opened from Game History) the
  // scoreboard shows each player's Elo as of that game — the snapshot
  // taken at finish — not their current Elo. Live games still show
  // the current Elo. Legacy rows have no snapshot and fall back.
  $('playerElo').textContent = (reviewMode && game.eloBeforeHuman != null) ? game.eloBeforeHuman : ((game.player && game.player.elo != null) ? game.player.elo : (me ? me.elo : ''));
  const isFish = game.botType === 'fishstick';
  const isPersonaGame = game.botType === 'persona';
  const isHumanGame = game.botType === 'human';
  $('botName').textContent = isFish ? 'Fishstick' : isPersonaGame ? (game.persona?.firstName || 'Player') : isHumanGame ? (game.opponent?.firstName || 'Player') : 'Doppelgänger';
  // v292: Pro gem on both scoreboard panels — persona Pro from
  // the persona snapshot, human opponent Pro from the opponent
  // snapshot (viewer-flipped, so the challenger's flag rides along
  // for the recipient). Bots never have Pro.
  appendProCrown($('botName'), isPersonaGame ? !!(game.persona && game.persona.pro) : isHumanGame ? !!(game.opponent && game.opponent.pro) : false);
  $('botElo').textContent = isFish ? '∞' : ((reviewMode && game.eloBeforeBot != null) ? game.eloBeforeBot : game.botElo);
  $('botElo').classList.toggle('inf', isFish);
  if (isFish) $('botPfp').innerHTML = '<img src="/assets/fishstick.png?v=1" alt="Fishstick">';
  else if (isPersonaGame && usablePhoto(game.persona)) $('botPfp').innerHTML = `<img src="${game.persona.photoData}" alt="">`;
  else if (isHumanGame && usablePhoto(game.opponent)) $('botPfp').innerHTML = `<img src="${game.opponent.photoData}" alt="">`;
  // A persona with no photo is a person without a photo, not a bot:
  // show the silhouette (with the blue no-photo ring, like the
  // player's own) instead of the robot, which is Doppelgänger.
  // Same for a real opponent without a photo.
  else if (isPersonaGame) $('botPfp').innerHTML = silhouetteSVG(32);
  else if (isHumanGame) $('botPfp').innerHTML = silhouetteSVG(32);
  else $('botPfp').textContent = '🤖';
  $('botPfp').classList.toggle('no-photo', (isPersonaGame && !usablePhoto(game.persona)) || (isHumanGame && !usablePhoto(game.opponent)));
  // v135: the 🤖 sits straight on the scoreboard with no grey circle,
  // same as Fishstick's PNG — clear-bg for a Doppelgänger game too
  // (its pfp is the 🤖 emoji), not just Fishstick.
  $('botPfp').classList.toggle('clear-bg', isFish || game.botType === 'competitive');
  // Disconnect (v123, item 2): a real opponent who has been unseen
  // for >10s gets a faded grey pfp (server's opponentConnected) —
  // their clock keeps ticking, and at 30s the server ends the game.
  // v217 item 8 (Jeff, Nov 30, 2026): live matches ONLY — a review
  // reuses this render, and the opponent there is almost always
  // "offline" (the game is over), so the review pfp must never grey.
  $('botPfp').classList.toggle('gone', !reviewMode && isHumanGame && game.opponentConnected === false);
  // v217 item 12: the opponent's pfp opens their player card —
  // live game and review alike (this is the same element in both).
  // Bots have no profile, so their pfp stays untappable; your own
  // pfp never opens the card.
  const oppCardPerson = gameOpponentPerson();
  $('botPfp').style.cursor = oppCardPerson ? 'pointer' : '';
  $('botPfp').onclick = oppCardPerson ? openGameOpponentCard : null;
  document.querySelector('.player-panel').classList.toggle('active', game.status === 'active' && game.clocks.turn === 'human');
  document.querySelector('.bot-panel').classList.toggle('active', game.status === 'active' && game.clocks.turn === 'bot');
  $('scoreHuman').textContent = String(game.scores.human); $('scoreBot').textContent = String(game.scores.bot);
  // v273 (Jeff, Dec 9, 2026): live and review render the last-play
  // line identically — grey words, blue +score, gold tags after the
  // score in order bingo, duello, optimal. Pass lines are unchanged
  // (whole line red via .auto-pass).
  const lastHtml = (l) => {
    if (!l) return '';
    if (l.passed) {
      // v222 (Jeff, Dec 1, 2026): a no-moves auto-pass reads
      // "no possible moves, -30s" — not the old "No moves
      // available, passed". A manual pass keeps "passed -30s".
      if (l.noMoves) return '<span class="lp-words">no possible moves,</span> <span class="pts">-30s</span>';
      return '<span class="lp-words">passed</span> <span class="pts">-30s</span>';
    }
    const words = (l.words && l.words.length) ? l.words : [l.word];
    // v275 (Jeff, Dec 9, 2026): a 6-tile DUELLO shows BOTH tags —
    // "DUELLO +XX • duello! +30 • bingo! +30" (duello first) and
    // counts as 2 bingos; a reuse-DUELLO shows only " • duello! +30".
    return `<span class="lp-words">${words.join(', ')}</span> <span class="pts">+${l.points}</span>${l.isDuello ? ' • <span class="tag">duello! +30</span>' : ''}${l.bingo ? ' • <span class="tag">bingo! +30</span>' : ''}${l.isOptimal ? ' • <span class="tag">optimal move!</span>' : ''}`;
  };
  // The last move always shows, even in a one-sided stretch: when a
  // clock is at 0, that side can never have moved last, so the other
  // side's last move is the most recent one whatever the turn says.
  // (In a normal alternating game this is identical to the old
  // turn-based pick; it only changes the out-of-time stretches,
  // where the turn-based pick showed a stale move from the side
  // that can no longer move.)
  let shownLast;
  // Blank after a game / in a review (v126): the last-play line under
  // the scoreboard is for a live game. A finished game shows the move
  // in the replay status instead, so this stays empty.
  // v280 (Jeff, Dec 10, 2026): lastBy is the recency source for
  // EVERY move, not just no-moves auto-passes (v222) — it is set on
  // every action incl. passes, server and client, so the most recent
  // move is always the side lastBy names. The old clock-0 heuristic
  // ("a side at 0 can never have moved last") was wrong at the
  // transition: the bot's final move is what spent its clock, so the
  // bot DID move last with its clock at 0:00 — the heuristic showed
  // Jeff's stale move instead (game vs Doppelgänger, Dec 10: Dopp
  // 0:00, Jeff in the 12s shot clock, line stuck on Jeff's "PE, PO
  // +10 • optimal move!"). lastBy also covers the one-sided
  // out-of-time stretches the heuristic was built for, since each
  // move in the stretch re-sets lastBy to the moving side. The
  // turn-based fallback only fires when lastBy is null, which is
  // just a fresh game with no moves (lastHuman/lastBot null too).
  if (game.status === 'finished') shownLast = null;
  else if (game.lastBy === 'human') shownLast = game.lastHuman;
  else if (game.lastBy === 'bot') shownLast = game.lastBot;
  else shownLast = game.clocks.turn === 'human' ? (game.lastBot || game.lastHuman) : (game.lastHuman || game.lastBot);
  // v215: a live game never wears the review move-line class —
  // a review that ended on a step leaves it behind, and the next
  // live last-play line would keep it. (v273: the old .optimal /
  // .bingo whole-line recolors are gone — the line never recolors
  // now, so there is nothing to strip here but review-move itself.)
  if (!reviewMode) { $('lastPlay').classList.remove('review-move'); }
  $('lastPlay').innerHTML = lastHtml(shownLast);
  // v222: the auto-pass line is red, whole line (words and -30s).
  // v245 (Jeff, Dec 4, 2026): ANY pass is red — a manual pass
  // reads "passed -30s" and is red too, not just the auto-pass.
  $('lastPlay').classList.toggle('auto-pass', !!shownLast && !!shownLast.passed);
  $('lastPlay').classList.toggle('from-human', !!shownLast && shownLast === game.lastHuman);
  $('lastPlay').classList.toggle('from-bot', !!shownLast && shownLast === game.lastBot);
  // Inner 6x6 glow lives in a persistent overlay (see index.html), not on
  // the board cells: renderGame rebuilds every cell, and each rebuild
  // restarted the 3.2s pulse, so the glow visibly jumped at the end of
  // the 5s countdown. The overlay is never rebuilt, so its pulse runs
  // steadily before, during, and after the countdown; it is only shown
  // (opacity, never display) while the first word is still unplayed.
  if ($('innerGlow')) $('innerGlow').classList.toggle('on', !!game.isFirst);
  // v235: a tile on a 6x6 cell hides the pulsing glow behind it — the
  // glow overlay (z-index 5) sits above the board, so its inset outline
  // would otherwise draw over placed tiles (blue or grey). Empty 6x6
  // cells keep glowing, and the overlay still turns off after the first
  // word is played. Glow cells are row-major over rows/cols 2..7.
  if ($('innerGlow')) {
    const gcs = $('innerGlow').children;
    for (let r = 2; r <= 7; r++) for (let c = 2; c <= 7; c++) {
      const gc = gcs[(r - 2) * 6 + (c - 2)];
      if (!gc) continue;
      const occupied = !!boardCell(r, c) || pending.some(p => p.row === r && p.col === c);
      gc.style.visibility = occupied ? 'hidden' : '';
    }
  }
  // Board
  const boardEl = $('board'); boardEl.innerHTML = '';
  // v250 (Jeff, Dec 4, 2026): the white ring marks only the tiles the
  // last move placed (lastPlacedCells), not the whole word span — a
  // bot extending your word highlights just its own new tiles. Falls
  // back to lastCells for games restored from an older payload that
  // never recorded placements. The point bubble still anchors on
  // lastCells (the word's last tile) — see the bubble block below.
  const lastSet = new Set(((game.lastPlacedCells || game.lastCells) || []).map(([r, c]) => r + ',' + c));
  for (let r = 0; r < 10; r++) for (let c = 0; c < 10; c++) {
    const cell = document.createElement('div');
    const prem = game.premiums[`${r},${c}`];
    cell.className = 'cell' + (prem ? ' ' + prem : '') + (lastSet.has(r + ',' + c) ? ' last-word' : '');
    const pend = pending.find(p => p.row === r && p.col === c);
    const letter = boardCell(r, c) || (pend ? pend.letter : null);
    // A premium label must never share the cell with a tile: the cell is a
    // flex container, so the label + tile split the width and the tile (and
    // its letter) was squeezed to about half width on DL/DW/TL/TW squares.
    cell.textContent = letter ? '' : (prem || '');
    if (letter) {
      // v233: a pre-placed tile (placed on the opponent's turn) is
      // greyed until the turn flips to the human, when it becomes an
      // ordinary pending tile. v234: the grey is the tileSVG grey
      // variant (fully opaque slate) — opacity .35 let the premium
      // square bleed through, so the tile is opaque now.
      // v239: NOT during an optimistic Play — the pending tiles there
      // are the live play being submitted (the turn already flipped
      // to the opponent at the tap), not a pre-placement, so they
      // stay blue until the reply lands and they become fixed tiles.
      const isPre = !!pend && !optimisticPlay && game.status === 'active' && game.clocks.turn !== 'human';
      // v242: preserve the live placed-drag tile's DOM node across the
      // rebuild — same strand as the rack drag (v235): destroying the
      // held tile mid-gesture loses the pointerup on iOS (it goes to
      // the detached node) and the ghost freezes. The node's own
      // pointerdown listener survives (same node), so enablePlacedDrag
      // is NOT re-attached; its classes + art are refreshed to the
      // current turn's variant, like the rack preservation below.
      // v287: during an optimistic Play the pending tiles ARE the
      // last played word (doPlay moved lastPlacedCells at the tap),
      // so they wear the white ring immediately instead of gold
      // until the reply lands. The lastSet guard keeps any tile
      // pre-placed during the flight gold.
      const ring = (pend && !(optimisticPlay && lastSet.has(r + ',' + c))) ? 'gold' : (lastSet.has(r + ',' + c) ? 'white' : null);
      if (pend && pend === livePlacedDragPend && livePlacedDragEl) {
        livePlacedDragEl.className = 'tile pending' + (ring ? ' ring-' + ring : '') + (isPre ? ' preplaced grey' : '');
        livePlacedDragEl.innerHTML = tileSVG(letter, false, isPre, 'board', ring);
        cell.appendChild(livePlacedDragEl);
      } else {
      // v250 (Jeff, Dec 4, 2026): ring layering — a gold ring must
      // ALWAYS paint above a white ring where the two meet (each ring
      // extends 2px past its tile into the 3px gap, so adjacent ringed
      // tiles overlap by 1px and DOM order alone flip-flopped it).
      // The ring class carries the z-index (see style.css: gold 2,
      // white 1); plain tiles stay auto. The cells create no stacking
      // context, so the tiles' z-index resolves across the board.
      const t = document.createElement('div'); t.className = 'tile' + (pend ? ' pending' : '') + (isPre ? ' preplaced grey' : '') + (ring ? ' ring-' + ring : '');
      t.innerHTML = tileSVG(letter, false, isPre, 'board', ring);
      if (pend) enablePlacedDrag(t, pend);
      else t.addEventListener('pointerdown', () => {
        // If a definition is already open, this tap only dismisses it —
        // it does not open this word's definition. The document
        // pointerdown listener below hides the popover, and a second
        // tap on the word opens its definition.
        if (!$('defPopover').classList.contains('hidden')) return;
        defJustOpened = true;
        showDefinition(r, c);
      });
      cell.appendChild(t);
      }
    } else {
      // v307 (Jeff, Dec 15, 2026): tap-to-place is instant — the tile
      // lands on pointerdown (the press), not on click (the lift).
      // A new press is a new tap, so this does NOT consult
      // suppressNextClick: that flag only guards the click trailing
      // a drag release, and the game drag has no 150ms backstop, so
      // it can stick and eat the next tap (see doPlay's clear).
      // The click below stays as the fallback (mouse / assistive
      // tech): after a pointerdown place selectedRack is null, so
      // it no-ops; placeTile itself also refuses duplicates.
      cell.addEventListener('pointerdown', (e) => { if (e.button !== 0) return; if (selectedRack !== null && placeTile(r, c)) hapticLight(); });
      cell.onclick = () => { if (suppressNextClick) { suppressNextClick = false; return; } if (selectedRack !== null && placeTile(r, c)) hapticLight(); }; // v256: tap-to-place vibrates (same light haptic as the rack-tile select tap); drag placement is untouched — its release buzz already fired in onUp
    }
    boardEl.appendChild(cell);
  }
  // Rack: during the countdown, show the rack as empty slots (no letters)
  // and the buttons, so the board/rack/buttons keep exactly the same
  // positions after the wait instead of jumping in when they appear.
  const rackEl = $('rack');
  // v235: preserve the live rack-drag tile's DOM node across the rebuild —
  // it is the active touch target, and destroying it mid-gesture loses the
  // pointerup (iOS dispatches it to the detached node), stranding the
  // ghost with only Shuffle to recover it. The node is re-appended below
  // with the same idx and letter (the opponent's move never changes the
  // human rack); anything unexpected falls back to a fresh tile, and the
  // watchdog covers any strand.
  const liveDragTileEl = liveRackDragIdx !== null ? rackEl.querySelector('.tile[data-idx="' + liveRackDragIdx + '"]') : null;
  rackEl.innerHTML = '';
  // v215: in a review the rack is the step's rack (or empty dark
  // tiles with no rack data) — renderReviewRack owns it, display
  // only; the live tiles below never build there.
  rackEl.classList.toggle('review-rack', reviewMode);
  if (reviewMode) renderReviewRack(replayRackAt(replayIndex));
  // v238: on the opponent's turn the rack tiles render with the same
  // grey tileSVG variant as pre-placed board tiles, at full opacity —
  // replacing the old .rack.greyed opacity fade. A grey tile at .35
  // opacity would read as a darker muted grey, not the same colour,
  // so the fade is gone entirely (CSS rule removed too). The rack
  // stays draggable while grey (pre-placing, v233); the review rack
  // never builds here, so it is untouched.
  const rackGrey = !reviewMode && game.status === 'active' && game.clocks.turn !== 'human';
  if (countdownActive) {
    for (let idx = 0; idx < 6; idx++) { const s = document.createElement('div'); s.className = 'tile empty'; rackEl.appendChild(s); }
  }
  if (!reviewMode) game.humanRack.forEach((letter, idx) => {
    if (countdownActive) return;
    if (!letter) { const s = document.createElement('div'); s.className = 'tile empty'; rackEl.appendChild(s); return; }
    if (!optimisticPlay && pending.some(p => p.rackIndex === idx)) { const s = document.createElement('div'); s.className = 'tile empty'; rackEl.appendChild(s); return; }
    if (idx === liveRackDragIdx && (!liveDragTileEl || liveRackDragLetter !== letter)) {
      // v242: the held rack tile's node cannot be reused — its letter
      // changed under the drag (e.g. a queued play fired while it was
      // held). Destroying the node would strand the ghost exactly
      // like the board rebuild did (v235): end the drag cleanly now,
      // then build a fresh tile below.
      cleanupStuckDrag();
    }
    if (idx === liveRackDragIdx && liveDragTileEl && liveRackDragLetter === letter) {
      // Reuse the live node: its pointerdown listener is already bound,
      // and keeping it alive keeps the touch target (and the pointerup
      // path to the document) intact. Opacity stays 0 while held.
      liveDragTileEl.style.opacity = '0';
      // v246: the selection ring is an SVG stroke now (tileSVG
      // ring='gold'), not a box-shadow — same flush, same-radius
      // ring as the pending/last-word rings. The grey class follows
      // the turn, like the tile art below.
      liveDragTileEl.classList.toggle('grey', rackGrey);
      // v238: refresh the tile's art to the current turn's variant, so
      // a mid-drag turn flip does not leave it blue in a grey rack
      // (or vice versa) once the drag ends and its opacity returns.
      // Rewriting innerHTML is safe here: the drag listener lives on
      // the div, not on the SVG.
      liveDragTileEl.innerHTML = tileSVG(letter, false, rackGrey, 'rack', selectedRack === idx ? 'gold' : null);
      rackEl.appendChild(liveDragTileEl);
      return;
    }
    const t = document.createElement('div'); t.className = 'tile' + (rackGrey ? ' grey' : ''); t.dataset.idx = idx;
    t.innerHTML = tileSVG(letter, false, rackGrey, 'rack', selectedRack === idx ? 'gold' : null);
    // v233: a render mid-rack-drag rebuilds the rack, so the dragged
    // tile's new element must be hidden again (the ghost is the tile
    // while it is held) — otherwise the tile shows both in the rack
    // and under the finger.
    if (liveRackDragIdx === idx) t.style.opacity = '0';
    if (!optimisticPlay) enableRackDrag(t, idx);
    rackEl.appendChild(t);
  });
  // Controls / end state
  const finished = game.status === 'finished';
  // Recall only when a tile is actually placed; Pass only on your turn.
  // Both are greyed (disabled) otherwise, instead of tappable-but-dead.
  // v233: Recall also works on the opponent's turn, to clear
  // pre-placed tiles (tap-recall and drag-to-rack work there too).
  const yourTurn = game.status === 'active' && game.clocks.turn === 'human' && !playInFlight;
  const outOfTime = humanOutOfTime();
  $('recallBtn').disabled = countdownActive || !(pending.length > 0 && (yourTurn || isPreplacing()));
  // No passing in a one-sided stretch: when the opponent's clock is
  // at 0, the human plays on alone and cannot pass. Disabled also
  // drops the blue highlight (see .controls button:disabled), so the
  // button reads as truly unavailable, not just unresponsive.
  $('passBtn').disabled = countdownActive || !yourTurn || game.clocks.bot <= 0 || outOfTime;
  // Shuffle is available at all times during the game, including
  // while a Play is in flight and when out of time: the button used
  // to grey out for the whole Play round-trip, which felt like seconds.
  // The click handler below does a local-only shuffle while a Play is
  // in flight (the instant refill is not recorded server-side yet, so
  // a server shuffle would be rejected), and a server shuffle otherwise.
  // v197 (Jeff, Nov 25, 2026): no blue border until the deck
  // populates — during the 5s countdown the button stays disabled
  // (grey, no blue border) and enables when the countdown ends.
  // v198: also disabled when every tile is placed (the rack is
  // empty — nothing to shuffle); it comes back when the rack
  // refills after Play. A null slot counts as empty too (it holds
  // no letter), so the check is "no letter left unplaced".
  // v286: during an optimistic play the rack already refilled, so
  // Shuffle stays enabled even when every pre-play tile was placed.
  const rackEmpty = !optimisticPlay && game.humanRack.every((letter, idx) => !letter || pending.some(p => p.rackIndex === idx));
  $('shuffleBtn').disabled = countdownActive || rackEmpty;
  // Forfeit is available at all times during an active game, including
  // the 5s countdown (v107 — it used to be disabled until the countdown
  // ended, so a mistap left no way out but to wait). The game is
  // finished when it ends, so the controls hide with it.
  $('forfeitBtn').disabled = false;
  updateForfeitLabel();
  // v154: scoped to the game's own controls row — the unscoped
  // '.controls' selector used to grab the puzzle screen's row first
  // (it comes earlier in the document), so finishing a real game
  // hid the puzzle's Exit / Share buttons until the next game.
  $('gameControls').classList.toggle('hidden', finished);
  // v218 (Jeff, Nov 30, 2026): no end screen any more — a finished
  // game shows the review buttons (Exit / Stats / Optimal / ← / →)
  // and the deck STAYS (it shows the rack at the replay step); the
  // arrows live inside the review buttons row. The old end-screen
  // button row and shared-arrows row are deleted.
  $('reviewButtons').classList.toggle('hidden', !finished || !reviewMode);
  // v215 (Jeff, Nov 30, 2026): the review has no status line — the
  // move shows in the .lastplay slot instead.
  // v237 (Jeff, Dec 3, 2026): revert the v225 exception that kept the
  // status line visible in a review when a game ended by no possible
  // moves. That exception is why only the newest Fishstick game showed
  $('status').classList.toggle('hidden', reviewMode);
  // through this render with reviewMode true and reason 'No possible
  // moves', while every other game hides it). The status line is hidden
  // in ALL reviews now; the reason still shows in the stat window
  // ($('statReason')), and during a live game the status works as before.
  // v320 (Jeff, Dec 17, 2026): the dim belongs to the window, not to
  // the finish. renderGame used to derive it from `finished`, so any
  // render while the provisional window was open (a poll landing with
  // the game still active) stripped the dim and left the bright board
  // behind the window — the light flash. The dim is on whenever the
  // window is open, off whenever it is closed.
  $('gameDim').classList.toggle('dimmed', !$('statWindow').classList.contains('hidden'));
  // Every finish shows the stats window at once now, including
  // time expiry (Nov 5, 2026 — the old 3s final-board view is
  // gone). Tapping the backdrop still dismisses it to the board.
  // v288 (Jeff, Dec 11, 2026): the stat window opens the instant
  // the game end is known locally (provisional, see
  // openProvisionalStatWindow) instead of waiting for the server
  // reply that confirms it. When that authoritative finished
  // state lands here, patch the open window with the real numbers
  // in place; if the player already dismissed it, leave it closed.
  // An authoritative ACTIVE state (a fresh game object — replies
  // and polls replace it, optimistic renders reuse it) means the
  // local end call was wrong, so the provisional window closes
  // and the game plays on. v320: only when the end's own premise
  // is gone — a clock that was at 0 when the window opened has
  // risen again (the v258 Barbara correction). A both-0 / shot-clock
  // end with the clock still at 0 is server-confirmed and never
  // wrong, and a forfeit / double-pass end has no clock at 0 at
  // all, so its POST decides it — a poll landing active in that
  // window used to close the window and strip the dim, which was
  // the light flash behind the stat window (Jeff, Dec 17, 2026).
  if (finished && game.stats) {
    if (provisionalStatGameId === game.id) {
      const wasOpen = !$('statWindow').classList.contains('hidden');
      provisionalStatGameId = null; provisionalStatGameObj = null; provisionalStatHadClockAtZero = false;
      if (wasOpen) showStatWindow(game.stats, { patch: true });
    } else showStatWindowDelayed(game.stats);
  } else if (!finished && provisionalStatGameId === game.id && game !== provisionalStatGameObj && provisionalStatHadClockAtZero && game.clocks.human > 0 && game.clocks.bot > 0) {
    closeProvisionalStatWindow();
  }
  // v205: a live online game that just finished — the server already
  // has the row, but profileData is frozen at the first profile
  // visit of the session, so refresh it now: the next Profile tap
  // shows the finished game with no restart. Once per game (the
  // flag resets on any active render); reviews and offline games
  // never trigger it (reviews are not new finishes; offline games
  // are covered by the local merge).
  if (finished && game && !game.offline && !wasReviewMode) {
    if (lastFinishedProfileGameId !== game.id) { lastFinishedProfileGameId = game.id; try { refreshProfileStats(); } catch {} }
  } else if (!finished) { lastFinishedProfileGameId = null; }
  tickClocks();
  if (countdownActive) { $('clockHuman').textContent = '4:00'; $('clockBot').textContent = '4:00'; }
  updateStatus();
  // The point bubble stays on the board for the last played word:
  // renderGame rebuilds every cell, so a bubble attached to one is
  // destroyed at the next render — re-attach it here, after
  // updateStatus has shown (or hidden) the pending play's bubble.
  // Only one bubble ever shows: if a pending bubble is up, the last
  // play's stays off. A pass leaves no bubble. A play still in flight
  // keeps its optimistic bubble on the just-played word instead of
  // leaving the board bare until the server reply lands.
  // v309: never re-attach the last-play bubble while the stat window
  // is open — the bubble (z-index:50) paints above the window
  // (z-index:10), so it showed through on top of the stat cards.
  if ($('statWindow').classList.contains('hidden') && !document.querySelector('.play-bubble') && game.lastCells && game.lastCells.length) {
    if (pending.length && playInFlight && lastValidate && lastValidate.valid && lastValidate.mainCells && lastValidate.mainCells.length) {
      attachBubble(lastValidate.score, lastValidate.mainCells[lastValidate.mainCells.length - 1], 'last');
    } else if (!pending.length) {
      const lastMove = game.lastBy === 'human' ? game.lastHuman : game.lastBy === 'bot' ? game.lastBot : null;
      if (lastMove && !lastMove.passed) attachBubble(lastMove.points, game.lastCells[game.lastCells.length - 1], 'last');
    }
  }
  // Replay (v123, items 5+6): a render after the game ended (a poll
  // landing, the stat window dismissing) rebuilds the board from the
  // final state — re-apply the replay step on top so the arrows keep
  // showing the step the player is on.
  // Replay entry (v125): a finished game with a log starts at the
  // final board, so the arrows are live from the first render. The
  // disabled flag is sticky across games — renderReplay is the only
  // thing that sets it, and it only runs while replayIndex is set —
  // so a previous no-log game (or a replay left at an end) left both
  // arrows dead for the next finished game that has a log, which is
  // why Fishstick's arrows did nothing. Initialising the index here
  // makes renderReplay run and set the arrows (back live, forward
  // off at the final board) the moment the game ends.
  if (finished && replayIndex === null && replayCanStep()) replayIndex = game.moveLog.length;
  if (replayIndex !== null && game.status === 'finished') renderReplay();
  // No replay possible (no moveLog): the arrows stay disabled
  // instead of looking live and doing nothing (v124) — the
  // review row's arrows now, and Optimal too (there is no rack
  // to solve from).
  if (finished && !replayCanStep()) {
    const rback = $('reviewBackBtn'), rfwd = $('reviewFwdBtn');
    if (rback) rback.disabled = true;
    if (rfwd) rfwd.disabled = true;
    const hintBtn = $('reviewHintBtn');
    if (hintBtn) hintBtn.disabled = true;
    // v270: the button is disabled here but its bubble is NOT —
    // the bubble is a DOM element that outlives the review that
    // set it, so hide it on every render or a stale score ("29")
    // survives into a 0-0 forfeit recap.
    hideReviewOptimalBubble();
  }
  // v252: turn-flip vibration — one light buzz when the turn flips to
  // the human in the SAME game (lastTurnGameId match), so a new game
  // starting on the human turn, a resume, or a page reload never
  // buzzes, and a re-render of the same turn never re-buzzes. Fires
  // before maybeFirePrePlay, so a queued move that plays gives two
  // quick buzzes in order: turn, then move played.
  if (game.status === 'active' && game.clocks && game.clocks.turn === 'human' && lastTurnGameId === game.id && lastTurnSeen === 'bot') hapticLight();
  if (game.clocks) { lastTurnGameId = game.id; lastTurnSeen = game.clocks.turn; }
  // v234: an armed pre-play fires here, at the tail of the render —
  // every turn-flip path (poll, stream, timeout fetch, local bot
  // turn, the tick's bot-out-of-time skip) ends in a render, so the
  // move plays in the same render as the flip, with no tap and no
  // clock lost. maybeFirePrePlay no-ops unless the turn just flipped
  // to the human with a still-valid armed placement.
  maybeFirePrePlay();
}
let runoffUntil = 0, humanRunoffUntil = 0, timeoutFetching = false, timeoutLastAttempt = 0, timeoutFlipUnconfirmed = false;
// Byoyomi (v157): when one main clock hits 0, the player who still has
// time gets a 9s countdown on their scoreboard (red, outside the
// regular clock toward the PFP). byoyomiSide is the side with the
// countdown ('human' | 'bot' | null); byoyomiEndsAt is when the
// current 9s window expires. It resets on every move by the
// countdown player; the game ends when it hits 0. The at-0 player
// keeps skipping turns exactly as before — the countdown only
// time-pressures the player who still has time, so rushing no
// longer buys free, unhurried solo moves.
// v207 (Jeff, Nov 27, 2026): the shot clock is 12 seconds again
// (was 9s in v163-v206). Bots still think 5s, then run off the
// remaining 7s — a 12s move cycle. The countdown resets on every
// by the countdown player; the game ends when it hits 0.
// v307 (Jeff, Dec 15, 2026): the shot clock is 9 seconds again
// (was 12s in v207-v306). The countdown, the local runoff, and
// the review fallback all follow BYOYOMI_MS.
const BYOYOMI_MS = 9000;
let byoyomiSide = null, byoyomiEndsAt = 0, byoyomiLastLogLen = 0, byoyomiLastMoveSeq = 0;
// v259 (Jeff, Dec 7, 2026): two guards for the countdown's side.
// byoyomiEnding — set in endByoyomiGame while the game is ending on
// the shot clock: the tick must NOT re-arm a fresh 9s in the gap
// between clearByoyomi() and the server reply flipping the status
// to finished (item 2: the badge briefly showed 12 again).
// byoyomiLastSide — the side that last held the countdown, kept
// across a disarm (clearByoyomi does NOT touch it): the tick must
// NOT flip the side on extrapolated clocks alone (item 3: after the
// countdown player moves, a stale clock reading cleared the side
// and re-armed it on the opponent for a split second). A flip is
// only armed when the raw server clocks confirm it. Both are
// cleared when a new game starts (and byoyomiLastSide when the
// game finishes); byoyomiEnding is also cleared if endByoyomiGame
// fails and the game continues.
let byoyomiEnding = false, byoyomiLastSide = null;
function armByoyomi(side) {
  if (byoyomiSide) return;
  byoyomiSide = side; byoyomiEndsAt = Date.now() + BYOYOMI_MS; byoyomiLastSide = side;
  // v239: a fresh shot-clock period (the human just ran out of time)
  // resets the bot-move count — the first bot move thinks 3s, the
  // ones after think 1s (see botThinkMsForLocal).
  if (side === 'bot' && game) game.shotClockBotMoves = 0;
  byoyomiLastLogLen = (game && Array.isArray(game.moveLog)) ? game.moveLog.length : 0;
  byoyomiLastMoveSeq = (game && typeof game.moveSeq === 'number') ? game.moveSeq : 0;
  updateByoyomiDisplay();
}
function resetByoyomi(side) {
  // Only the countdown player's own move resets it (the at-0 side
  // never moves, so a reset from them cannot happen — the side
  // check is a guard, not a behaviour).
  if (!byoyomiSide || byoyomiSide !== side) return;
  byoyomiEndsAt = Date.now() + BYOYOMI_MS;
  updateByoyomiDisplay();
}
function clearByoyomi() {
  byoyomiSide = null; byoyomiEndsAt = 0;
  if (game) game.shotClockBotMoves = 0;
  updateByoyomiDisplay();
}
// v204: a dropped online game (Jeff, Nov 27 — persona games must
// require internet, indistinguishable from a real online match).
// When an online game loses its connection, the client must NOT
// keep playing it offline and must NOT end it locally: the server
// is the only authority (it ends a real match after 30s of no
// presence; a persona game simply waits for the next poll). The
// dropped state freezes the board, stops the 9s countdown from
// re-arming (the old code re-armed it forever: the time-expired
// POST failed, the catch re-rendered, the tick re-armed a fresh
// 9s), and shows "Connection lost. Reconnecting…". Any successful
// game fetch clears it and the game resumes from the server's
// state. Scoped to the game id, so a new game never inherits a
// stale dropped flag.
let onlineGameDroppedId = null, droppedFetchAt = 0;
function isOnlineGameDropped() { return !!game && onlineGameDroppedId !== null && game.id === onlineGameDroppedId; }
function isNetworkError(e) { return !!e && /couldn't reach duello|failed to fetch|network|load failed/i.test((e && e.message) || ''); }
function enterDroppedOnlineGame() {
  if (!game || game.offline || game.status !== 'active' || isOnlineGameDropped()) return;
  onlineGameDroppedId = game.id; droppedFetchAt = 0;
  clearByoyomi();
  // Unplayed placements cannot be played offline: recall them, the
  // way the human-timeout branch does.
  if (pending.length > 0) { pending = []; selectedRack = null; }
  renderGame();
}
function clearDroppedOnlineGame() { onlineGameDroppedId = null; }
function updateByoyomiDisplay() {
  // Show the countdown on the side that has it, hide the other.
  // The remaining seconds, ceiled, from the live deadline — the
  // 100ms tick re-renders it, so it visibly counts down.
  for (const side of ['human', 'bot']) {
    const el = $(side === 'human' ? 'byoyomiHuman' : 'byoyomiBot');
    if (!el) continue;
    if (byoyomiSide === side && game && game.status === 'active') {
      // v158: just the seconds ("9" … "1") — no leading zero or
      // colon. Ceil, so the window reads "9" for its first second;
      // floor would drop it to "11" within a millisecond of arming.
      // Clamped to a minimum of 1 while the countdown is live, so
      // it never shows "0" — "1" is the last value, then the game
      // ends and the element hides.
      // v258 (Jeff, Dec 6, 2026): 5 seconds or fewer left — the
      // badge goes RED (.low, #ff1303) instead of gold, so the
      // urgency reads at a glance. The class clears whenever the
      // remaining climbs back above 5 (a move resets it to 12),
      // so it can never stick red on a fresh window.
      const remaining = Math.max(1, Math.ceil((byoyomiEndsAt - Date.now()) / 1000));
      el.textContent = String(remaining);
      el.classList.toggle('low', remaining <= 5);
      el.classList.remove('hidden');
    } else {
      el.classList.add('hidden');
      el.classList.remove('low');
    }
  }
  // v159: no layout class is needed while the countdown shows — the
  // v158 name-under-clocks row is reverted (the name is back in the
  // 92px identity column, where a long name extends visibly under
  // the countdown instead of truncating), and the clock-row's
  // countdown end extends into the identity column's empty top
  // corner, so nothing is narrowed or shrunk. The v157
  // narrowing/shrinking rules stay deleted.
  // clearByoyomi flows through here too, so the countdown hides
  // when it goes away.
}
// v259 (Jeff, Dec 7, 2026, item 1): the shot clock in a game review.
// The live countdown is client-only state (byoyomiEndsAt) — the
// moveLog never recorded it, so the per-step remaining cannot be
// reconstructed for past games. Going forward each moveLog entry
// carries it: `byoyomi` is the remaining seconds (1-9) at the
// moment the countdown player played that move, pre-reset —
// recorded by applyLocalMove for local games and by the server's
// applyMove from the client's /play body for online games. At
// review step n the badge shows that recorded value on the mover's
// side. An entry with no recorded value (a pre-v259 game) falls
// back to the step's clocks (replayClocksAt): exactly one side at
// 0 means the shot clock was present, and the value shown is 9 —
// the post-move reset value, the only value the data supports
// there (the countdown had just reset on the mover's play). No
// value is ever invented: a step whose clocks show no side at 0
// shows no badge. Called from renderReplay only (review mode);
// the live game keeps using updateByoyomiDisplay, and the tick
// never clobbers this — byoyomiSide is null on a finished game,
// so the tick's updateByoyomiDisplay path never runs in review.
function renderReviewByoyomi(n) {
  const log = (game && game.moveLog) || [];
  let entry = null;
  for (let i = Math.min(n, log.length) - 1; i >= 0; i--) { if (log[i]) { entry = log[i]; break; } }
  const rc = replayClocksAt(n);
  let side = null, secs = null;
  if (entry && typeof entry.byoyomi === 'number' && entry.byoyomi >= 1 && entry.byoyomi <= 9) {
    side = entry.side; secs = entry.byoyomi;
  } else if (rc.human <= 0 && rc.bot > 0 && entry && !entry.passed && entry.side === 'bot') {
    // v260 (Jeff, Dec 7, 2026): the clocks-derived 9 is only for a
    // step where the COUNTDOWN player actually moved. The old
    // fallback showed 12 on ANY step with one side at 0 — including
    // a PASS by the at-0 player, where the countdown player has not
    // moved yet (Jeff's review: his pass at 0:00, Fishstick 1:40,
    // gold 12 on Fishstick although it was not the bot's move yet).
    // A pass records no byoyomi and is not the countdown player's
    // move, so it shows no badge. The countdown sits on the side
    // that HAS time: the human is at 0, so the bot holds it — but
    // only on the bot's own move step.
    side = 'bot'; secs = 9;
  } else if (rc.bot <= 0 && rc.human > 0 && entry && !entry.passed && entry.side === 'human') {
    // The bot is at 0, so the human holds the countdown — again only
    // on the human's own move step, never on a pass.
    side = 'human'; secs = 9;
  }
  for (const s of ['human', 'bot']) {
    const el = $(s === 'human' ? 'byoyomiHuman' : 'byoyomiBot');
    if (!el) continue;
    if (side === s && secs != null) {
      el.textContent = String(secs);
      el.classList.toggle('low', secs <= 5);
      el.classList.remove('hidden');
    } else {
      el.classList.add('hidden');
      el.classList.remove('low');
    }
  }
}
// End the game because the byoyomi countdown expired: the countdown
// player took more than 9s to move. Winner by score (the clocks
// are end conditions, not a win/loss decider — same as the both-0
// 'Final score' end). Offline games end locally; online games end
// through the server so both phones and the ratings agree.
async function endByoyomiGame() {
  if (!game || game.status !== 'active' || !byoyomiSide) return;
  // v259 (item 2): the game is ending on the shot clock — the tick
  // must not re-arm a fresh 9s in the gap between clearByoyomi()
  // below and the server reply flipping the status to finished.
  // Cleared on a new game start, and in the catch below if the
  // game is NOT ending after all (server rejection / dropped).
  byoyomiEnding = true;
  clearByoyomi();
  const winner = winnerByScore();
  if (game.offline) { endLocalGame('Shot clock expired', winner); return; }
  // v288: the end is known NOW (countdown expired, winner by
  // score) — open the stat window at once; the POST reply patches
  // in the authoritative numbers. Both clocks at 0 ends as
  // 'Final score' server-side, so mirror that reason here.
  openProvisionalStatWindow(game.clocks.human <= 0 && game.clocks.bot <= 0 ? 'Final score' : 'Shot clock expired', winner);
  try {
    const out = await api(`/api/games/${game.id}/time-expired`, { method: 'POST' });
    game = out; gameAppliedSeq = gameFetchSeq; gameFetchAt = Date.now(); renderGame();
  } catch (e) {
    // v204: a NETWORK failure means the connection is gone — the
    // game is dropped, not ended: freeze the board and wait for the
    // connection (the tick must not re-arm the countdown — see
    // enterDroppedOnlineGame). A SERVER rejection (e.g. the clocks
    // moved on, or the game already ended there) is the old path:
    // re-render from the fresh state and let the tick re-arm if a
    // clock is still at 0, so the game continues instead of hanging.
    // v259: in either case the game is NOT ending on this call, so
    // the ending guard comes off (the dropped guard still blocks
    // re-arming while the connection is gone).
    byoyomiEnding = false;
    closeProvisionalStatWindow();
    if (isNetworkError(e) || isOffline()) { enterDroppedOnlineGame(); return; }
    renderGame();
  }
}
let countdownInterval = null, countdownEndTimer = null, countdownActive = false;
// Countdown pause (v107): the absolute target, and the remaining time
// saved when the app hides mid-countdown so it resumes on return.
let countdownTargetMs = 0, countdownPaused = false, countdownPausedRemainingMs = 0;
function canPlaceTiles() { return !!game && game.status === 'active' && game.clocks.turn === 'human' && !playInFlight && !countdownActive && !isOnlineGameDropped(); }
// v233: pre-placement — placing tiles on the board while the opponent
// thinks, to check whether they form real words. Pre-placed tiles are
// local-only (never synced, never a move) and greyed until the turn
// flips to the human, when they become ordinary placements. The Play
// button stays off on the opponent's turn (doPlay guards the turn),
// and updateStatus validates them the same way it validates a real
// placement. canPlaceOrPrePlace is the gate for the drag / tap /
// recall paths that must work on either turn.
function isPreplacing() { return !!game && game.status === 'active' && game.clocks.turn === 'bot' && !playInFlight && !countdownActive && !isOnlineGameDropped(); }
function canPlaceOrPrePlace() { return canPlaceTiles() || isPreplacing(); }
// v233: when the opponent's move lands, any pre-placed tile on a cell
// the opponent just occupied returns to the rack; every other
// pre-placed tile stays on the board. A pending tile only ever sits
// on a cell that was empty in the committed board, so a committed
// letter there can only be the opponent's move.
function resolvePreplacedConflicts() {
  if (!pending.length || !game) return;
  // v239 (Jeff, Dec 3, 2026): if the opponent's move disrupts even ONE
  // pre-placed tile, the WHOLE pre-placement comes off the board —
  // all pending tiles return to the rack, not just the disrupted
  // one(s). If nothing is disrupted, the pre-placement stays as it
  // is. The Queue disarms via the pendingMatchesPrePlay() mismatch
  // (updateStatus / maybeFirePrePlay), so no stale "Queued" line.
  const disrupted = pending.some(p => game.board[p.row] && game.board[p.row][p.col]);
  if (!disrupted) return;
  pending = [];
  selectedRack = null;
}
// v234: Queue (renamed from Pre-Play in v235). A valid pre-placement arms the move; at the turn
// flip it plays automatically (maybeFirePrePlay, called from the
// renderGame tail, so every turn-flip path fires it). The armed
// snapshot is row/col/letter only — rackIndex is not compared, so
// recalling and re-placing the same letters in the same cells does
// not disarm a move that is still the same move. Any other change
// to pending (recall, move, conflict bounce) disarms at once.
function pendingKey() { return JSON.stringify(pending.map(p => [p.row, p.col, p.letter])); }
function pendingMatchesPrePlay() {
  if (!prePlayArmed || pending.length !== prePlayArmed.length) return false;
  return pending.every((p, i) => p.row === prePlayArmed[i].row && p.col === prePlayArmed[i].col && p.letter === prePlayArmed[i].letter);
}
// v240 (Jeff, Dec 4, 2026): no Queue on the opponent's FIRST move
// (the board is still empty — game.isFirst — and the opponent moves
// first). The user can still place tiles and CHECK whether they form
// a word (validation still runs), but the move cannot be queued.
// Once the opponent has played their first word (isFirst false),
// queuing works as normal.
function isOpponentFirstMove() {
  return !!game && game.status === 'active' && !!game.isFirst && game.clocks.turn !== 'human';
}
function canArmPrePlay() {
  // v282 (Jeff, Dec 11, 2026): no Queue once the human is out of
  // time — there is no next human move for it to fire on, and the
  // status line must stay on the out-of-time message (below).
  return !!game && game.status === 'active' && game.clocks.human > 0 && game.clocks.turn !== 'human' && !isOpponentFirstMove() && pending.length > 0 && lastValidate && lastValidate.valid && lastValidatePlacements === pendingKey();
}
function armPrePlay() {
  if (!canArmPrePlay()) return;
  prePlayArmed = pending.map(p => ({ row: p.row, col: p.col, letter: p.letter, rackIndex: p.rackIndex }));
  setPlayState('preplay-armed');
  // v236: the moment the move is queued, the status line says so.
  $('status').textContent = `Queued, waiting for ${opponentName()}.`;
}
function disarmPrePlay() {
  if (!prePlayArmed) return;
  prePlayArmed = null;
  // v282: disarming must not restore a validation line over the
  // out-of-time message.
  if (humanOutOfTime()) { showOutOfTimeStatus(); return; }
  // Refresh the button at once (the async validation re-derives it
  // too, but the tap needs immediate feedback).
  if (canArmPrePlay()) { setPlayState('preplay'); $('status').textContent = `Valid move, waiting for ${opponentName()}.`; }
  else if (!pending.length) setPlayState('off');
  // Otherwise (stale placement on the human's turn, or a recall /
  // conflict mid-validation) leave the status alone — updateStatus /
  // the validation verdict overwrites it right after.
}
function maybeFirePrePlay() {
  // Fires the instant the turn flips to the human — no tap, no clock
  // lost, including the byoyomi case (the 9s shot clock is running,
  // and the play starts in the same render as the flip). Only when
  // the armed placement is still exactly the pending placement and
  // every cell is still free; otherwise disarm and never play a
  // stale move.
  if (!prePlayArmed || !game || game.status !== 'active' || game.clocks.turn !== 'human') return;
  if (!pendingMatchesPrePlay() || !pending.every(p => !game.board[p.row] || !game.board[p.row][p.col])) { disarmPrePlay(); return; }
  prePlayArmed = null;
  queuedPlayFired = true; // v252: the success buzz for this queued move lives in doPlay/doLocalPlay.
  doPlay();
}
async function handleTimeoutFetch() {
  if (game && game.offline) return; // offline games have no server to fetch
  if (!game || game.status !== 'active' || timeoutFetching || playInFlight) return;
  timeoutFetching = true; timeoutLastAttempt = Date.now();
  try {
    const mySeq = ++gameFetchSeq;
    const next = await api(`/api/games/${game.id}`);
    // Same stale-snapshot rule as pollBotTurn: a fetch that was in
    // flight when a Play tap happened must not overwrite the
    // post-play state if it lands after the play reply. The tick
    // retries the timeout fetch once the flight is over. The sequence
    // check catches it when the play has already finished.
    if (playInFlight) return;
    if (mySeq <= gameAppliedSeq) return;
    game = next; gameAppliedSeq = mySeq; gameFetchAt = Date.now();
    // v233: a timeout fetch must not wipe pre-placed tiles either —
    // only a tile the opponent just occupied returns to the rack.
    // (If the human clock is at 0, renderGame's out-of-time branch
    // still recalls them, as before.) A turn change no longer cancels
    // a live drag (document-level drags survive the render).
    resolvePreplacedConflicts();
    timeoutFlipUnconfirmed = false;
    // v204: a successful fetch means the connection is back — clear
    // the dropped state BEFORE renderGame, so updateStatus shows the
    // resumed state instead of "Connection lost."
    clearDroppedOnlineGame(); renderGame();
    if (game.status === 'active' && game.clocks.turn === 'bot') { botTurnTapTime = 0; beginBotTurn(); }
  } catch {} finally { timeoutFetching = false; }
}
// v260: the bot think's client-side start anchor (see tickClocks).
// v263 (Jeff, Dec 8, 2026): the think-START timestamp of the
// tracked think (botThinkUntil - botThinkMs). Keying the think on
// its start — not on (until, ms) — is what separates a genuinely
// new think from a mid-think revision: a revision keeps the same
// start, a new think starts later. See botClockNowMs.
let botThinkStartKey = null;
// v261 (Issue 1 — Jeff, Dec 7, 2026): the bot clock as the client
// should display it. The display drains in real time from the
// LATEST server value: every new server state re-baselines
// (botBaseMs, botBaseAt) to the state's clock and the receipt time,
// so the elapsed is always measured from the latest base — never
// double-counted. The v260 code measured the elapsed from a fixed
// think start while the base was re-baselined by each new state;
// when the server revised the persona think mid-think (5s -> 15s)
// the new base already included the first 5s of drain, and
// subtracting the full think-start elapsed again over-drained by
// 5s — the display sat 5s below the server value and froze there
// on the human turn (the bot clock is frozen then, so it could
// never "catch down"). The drain is capped at the think duration:
// the display never goes below (clock at think start -
// botThinkMs), the true clock at the think end, so the post-move
// server value is never above the display and the display never
// freezes. The think-start clock is captured once per think and
// survives a revision (the new state's clock already includes the
// drain so far); the cap uses the CURRENT botThinkMs (the revised
// duration). Shared by tickClocks (the live display) and
// pollBotTurn (the runoff start), so both use the same value.
let botBaseMs = null, botBaseAt = 0, botBaseGameId = null;
let botThinkStartClock = null;
function botClockNowMs() {
  if (!game) return 0;
  if (game.clocks.turn !== 'bot') return game.clocks.bot;
  // A new game resets the baseline (a stale base from the old game
  // must never leak into the new one).
  if (game.id !== botBaseGameId) {
    botBaseGameId = game.id;
    botBaseMs = null;
    botThinkStartKey = null;
    botThinkStartClock = null;
  }
  // A new think captures the clock at the think start (for the cap)
  // and starts a fresh drain from the current clock. A revision (a
  // think was already armed and the duration changed) keeps the
  // ORIGINAL think-start clock — the new state's clock already
  // includes the drain so far, so re-capturing it would move the
  // cap and re-introduce the over-drain (v261).
  // v263 (Jeff, Dec 8, 2026): the old key (botThinkUntil + ':' +
  // botThinkMs) changed on EVERY new think, but the capture was
  // gated on botThinkKey === null — and the key is only reset when
  // the turn is NOT 'bot', while botClockNowMs is never called on
  // the human turn. So from think 2 on, botThinkStartClock stayed
  // STALE (think 1's start clock, higher than the current clock
  // after the 20s step-down), the cap sat above the true clock,
  // and the v260 monotonic guard froze the display there for the
  // whole 5s think (the bot clock "holds steady, then runs off
  // 20s"). The think is now keyed on its START (botThinkUntil -
  // botThinkMs): a revision keeps the same start (the server moves
  // botThinkUntil later by exactly the duration change, so the
  // start is unchanged within <1ms — same synchronous arm), while
  // a new think starts later by at least the previous think's
  // duration (>= 1s, the shortest think, in shot-clock mode). The
  // 50ms tolerance is 50x the revision shift and 20x smaller than
  // the minimum new-think gap.
  let newThink = false;
  if (game.botThinkUntil && game.botThinkMs) {
    const thinkStart = game.botThinkUntil - game.botThinkMs;
    if (botThinkStartKey === null || Math.abs(thinkStart - botThinkStartKey) > 50) {
      newThink = true;
      botThinkStartClock = game.clocks.bot;
      botThinkStartKey = thinkStart;
    }
  } else {
    botThinkStartKey = null;
    botThinkStartClock = null;
  }
  // A new think, or a new server state mid-think (a different bot
  // clock), re-baselines the drain: the base is the state's clock,
  // the elapsed starts at receipt. The same value across states (a
  // frozen clock) needs no re-baseline — the drain is already zero
  // there. Without the newThink arm, a turn flip to bot with an
  // unchanged clock value would keep draining from the previous
  // think's old receipt time.
  if (newThink || botBaseMs === null || game.clocks.bot !== botBaseMs) {
    botBaseMs = game.clocks.bot;
    botBaseAt = Date.now();
  }
  let b = Math.max(0, botBaseMs - (Date.now() - botBaseAt));
  // Cap: never below the true clock at the think end.
  if (botThinkStartClock !== null && game.botThinkMs) {
    b = Math.max(b, Math.max(0, botThinkStartClock - game.botThinkMs));
  }
  return b;
}
function tickClocks() {
  // v212 (item 9): unstick a stranded drag (see registerDragCleanup).
  // A render frozen by a lost pointerup must not outlive a few
  // seconds — the tick is the only loop still running while the
  // display is frozen, so it is the watchdog. Runs even with no live
  // game: a stranded puzzle drag freezes renderPuzzleBoard the same
  // way, and the same shared cleanup unsticks it.
  // v217 item 9: ONLY when the pointer is actually gone — a HELD
  // drag keeps capture (dragPointerHeld), and the old 3s rule fired
  // while the user was still holding, snapping the tile back.
  // v233: game drags hold no capture (document-level), so
  // dragPointerHeld also reads the gameDragPointerDown flag.
  // v235: that flag is the deadlock — it is only cleared by the drag's
  // own cleanup, so when the pointerup is lost (iOS drops it when a
  // renderGame rebuild destroys the touch target mid-gesture, e.g.
  // Fishstick's move landing while a tile is held) the flag stays true
  // forever, dragPointerHeld stays true, and this watchdog can never
  // fire: the ghost freezes mid-air and only Shuffle recovers it
  // (Jeff, Dec 3, 2026). A live game drag moves the pointer
  // continuously, so no pointer activity for 3s means the gesture is
  // dead even if the flag still says held — unstick it on that too.
  // Capture-based puzzle drags keep the old rule only: the UA releases
  // capture when the pointer lifts, so their held signal is trustworthy.
  const gameDragIdle = gameDragPointerDown && lastGameDragPointerAt && Date.now() - lastGameDragPointerAt > 3000;
  if (activeDragCleanup && dragRegisteredAt && Date.now() - dragRegisteredAt > 3000 && (!dragPointerHeld() || gameDragIdle)) {
    cleanupStuckDrag();
    if (game) renderGame();
    else { try { renderPuzzleBoard(); } catch {} }
  }
  if (!game) return;
  // v157: a finished game carries no countdown — clear the state so
  // it cannot leak into the next game. v259: the last side resets
  // too (it belongs to the finished game, not the next one).
  if (game.status !== 'active') { if (byoyomiSide) clearByoyomi(); byoyomiLastSide = null; }
  // v204: a finished game is never dropped — the flag belongs to the
  // live game only (the id scope already prevents leaks into a new
  // game; this covers a game the server ended while it was dropped).
  if (game.status !== 'active' && onlineGameDroppedId !== null) onlineGameDroppedId = null;
  // v204: while dropped, retry the game fetch every 5s so the game
  // resumes (or shows the server's verdict) as soon as the
  // connection is back, even on the human turn where no poll loop
  // runs. handleTimeoutFetch throttles itself and fails silently
  // while still offline.
  if (isOnlineGameDropped() && Date.now() - droppedFetchAt > 5000) { droppedFetchAt = Date.now(); handleTimeoutFetch(); }
  // v239: while the app is hidden the tick still does not drain the
  // clocks in real time — the return fold (handleReturnFromAbsence,
  // from game.hiddenAt) is the single drain, so a real-time drain
  // here would double-count. The clocks still "keep ticking": the
  // elapsed absence is charged on return, and 30s+ forfeits. (v107
  // froze them outright; that pause is gone.) Online games are
  // untouched: the server clock runs there by design, and the next
  // poll re-syncs on return.
  if (game.offline && typeof document !== 'undefined' && document.visibilityState === 'hidden') {
    gameFetchAt = Date.now();
    return;
  }
  // Synced countdown (real-player games): the shared end can arrive
  // on the stream or on a poll, and the 100ms tick notices either
  // within a tenth of a second. The remaining time is relative
  // (server-computed), so no phone/server clock comparison is made.
  if (waitingForSync && game.countdownRemainingMs != null) {
    waitingForSync = false;
    if (syncFallbackTimer) { clearTimeout(syncFallbackTimer); syncFallbackTimer = null; }
    startCountdown(Date.now() + game.countdownRemainingMs);
    return;
  }
  // During the countdown both clocks are pinned to 4:00, every tick.
  // Any render that recomputed from the server create time (4:59) or
  // from elapsed time during the countdown was the first-seconds glitch
  // in the screenshots: this overwrites it within 100ms, and renderGame
  // below does the same immediately.
  if (countdownActive) { $('clockHuman').textContent = '4:00'; $('clockBot').textContent = '4:00'; return; }
  const elapsed = Date.now() - gameFetchAt;
  let h = game.clocks.human, b = game.clocks.bot;
  if (game.status === 'active') {
    if (game.clocks.turn === 'human') h = Math.max(0, h - elapsed);
    else {
      // v248/v260: the bot clock during a think is driven from the
      // think start (botThinkUntil - botThinkMs), which never moves,
      // anchored once in client time from the relative
      // botThinkRemainingMs (no phone/server skew). v261: the
      // elapsed is CAPPED at the think duration — see
      // botClockNowMs. An uncapped elapsed over-drained past the
      // move time whenever the landing poll was late, and the
      // display then froze below the server's stepped value for
      // the whole human turn (the bot clock is frozen then).
      b = botClockNowMs();
    }
  }
  // In a replay the clocks belong to renderReplay (v126): the 100ms
  // tick must not overwrite the rewound step clocks with the final
  // values. The rest of the tick (timeout/end logic) only runs for
  // an active game, so it is unaffected.
  if (replayIndex === null && Date.now() >= humanRunoffUntil) setClockText($('clockHuman'), h);
  // During a runoff animation the bot clock is driven by the animation,
  // not by this 100ms tick — the tick used to jump it straight to the
  // stepped value and flicker over the animation.
  if (replayIndex === null && Date.now() >= runoffUntil) setClockText($('clockBot'), b);
  // v157 byoyomi: one clock at 0 and the other still running — the
  // player with time gets a 9s countdown on their scoreboard.
  // Armed once (guarded by byoyomiSide), so the window is not
  // re-armed every tick. Both clocks at 0 is the both-0 end below,
  // not a countdown. The at-0 player's skip behaviour is unchanged.
  // v259 (item 2): byoyomiEnding blocks re-arming while
  // endByoyomiGame is awaiting the server — otherwise the badge
  // shows 9 again until the finished status lands.
  // v260 (Jeff, Dec 7, 2026): the countdown arms ONLY from the raw
  // SERVER clocks (game.clocks, as last received) — never from the
  // extrapolated h/b. The extrapolated clock can transiently read 0
  // before the server clock reaches 0 (the v258 Barbara case, and
  // the 11s badge at game start), and an arm taken on it is wrong.
  // The server is the only timekeeper (chess.com model): it stamps
  // every move and computes the live clocks on serialize, so a 0 in
  // game.clocks is server-confirmed. The arm may land up to one
  // poll/SSE delay after the clock truly hits 0 — that is fine, the
  // 9s window is generous and a correct late arm beats a wrong
  // early one. Never arms during the 5s start countdown
  // (countdownActive), and never while the raw clocks may be
  // client-corrupted: the human-clock-0 branch zeroes
  // game.clocks.human locally (timeoutFlipUnconfirmed) and a Play
  // POST is in flight (playInFlight) — in both windows the "raw"
  // clocks are not server truth, so a first arm is held until a
  // server state lands and clears the window.
  if (game.status === 'active' && byoyomiSide === null && !isOnlineGameDropped() && !byoyomiEnding && !countdownActive && !timeoutFlipUnconfirmed && !playInFlight) {
    let candidate = null;
    if (game.clocks.human <= 0 && game.clocks.bot > 0) candidate = 'bot';
    else if (game.clocks.bot <= 0 && game.clocks.human > 0) candidate = 'human';
    // v259 (item 3): a FLIP is server-confirmed here by construction
    // (the candidate is from the raw server clocks, and the
    // unconfirmed windows are blocked above), so no extra flip gate
    // is needed. A re-arm on the SAME side is not a flip — the
    // countdown player's own reset still lands promptly.
    if (candidate) armByoyomi(candidate);
  }
  // v157 byoyomi: the countdown ticks in real time (display updated
  // every tick) and ends the game when it hits 0. The countdown
  // player's regular clock hitting 0 is the both-0 branch below
  // (both clocks at 0 then), so it needs no separate check here.
  if (byoyomiSide) {
    // v258 (Jeff, Dec 6, 2026): the countdown was armed on the
    // CLIENT-EXTRAPOLATED clock (h/b above), which can transiently
    // read 0 before the authoritative server clock reaches 0 — a
    // later poll then shows the opponent still at 0:01, but the
    // badge stayed because nothing ever disarmed it (Jeff's game
    // vs Barbara, Dec 6: badge at 5 with her clock at 0:01). The
    // at-0 side is the opposite of the countdown side; if its
    // extrapolated clock is back above 0, the arming was premature
    // and the countdown comes off. Clocks only decrease for real,
    // so a rise means the earlier 0 was an extrapolation artifact
    // (the server value refreshed upward — setClockText's own v211
    // comment documents the same case: a bot clock stored at
    // 1400ms renders 0:01 even after the element showed 0:00). A
    // genuine 0 never reads above 0 — the extrapolation only
    // subtracts elapsed — so a real countdown is never disarmed,
    // and if the clock drains back to 0 the next tick re-arms it.
    const atZeroMs = byoyomiSide === 'human' ? b : h;
    if (atZeroMs > 0) { clearByoyomi(); }
    else {
    // The opponent's move resets their countdown too. In an online
    // game the opponent moves on the server / the other phone, so
    // this phone only learns of it when the game state arrives —
    // a new moveLog entry from the countdown side is the signal.
    // Without this, the display would run to 0 and end a game
    // the opponent had already moved in. (Local games reset
    // directly in doLocalPlay / runLocalBotTurn instead.)
    if (game.moveLog && game.moveLog.length > byoyomiLastLogLen) {
      const last = game.moveLog[game.moveLog.length - 1];
      if (last && last.side === byoyomiSide) resetByoyomi(byoyomiSide);
      byoyomiLastLogLen = game.moveLog.length;
    }
    // v211: the same reset, off the server's move sequence — the
    // log watch above is dead code in an ACTIVE online game (the
    // server only serializes moveLog once the game is finished), so
    // the countdown never reset when the opponent moved on the
    // server (real-player AND persona games — both are server games
    // with the same serialization). serializeGame always sends
    // moveSeq + lastMoveSide (flipped per viewer), so a growth in
    // the sequence with the countdown side as the mover is the
    // signal. Offline games have no moveSeq (the local engine does
    // not stamp one) and keep the log watch; the two watches never
    // double-fire there because this one only runs when moveSeq is
    // a number. The human's own Play also resets directly in doPlay;
    // this watch is what catches the OPPONENT's move.
    if (typeof game.moveSeq === 'number' && game.moveSeq !== byoyomiLastMoveSeq) {
      if (game.lastMoveSide === byoyomiSide) resetByoyomi(byoyomiSide);
      byoyomiLastMoveSeq = game.moveSeq;
    }
    updateByoyomiDisplay();
    if (game.status === 'active' && Date.now() >= byoyomiEndsAt) endByoyomiGame();
    }
  }
  // Human clock hit 0: do not leave the game sitting on a dead turn.
  // Recall any placed-but-unplayed tiles and flip the turn locally
  // at once, instead of leaving the tile on the board and the turn
  // sitting until the fetch round-trips. Placements are client-only
  // until Play, so the recall needs no server call; the fetch below
  // confirms the turn server-side. Skipped while a Play is in flight,
  // since the server reply settles those tiles. If that fetch fails,
  // the flip stays unconfirmed and the retry below re-fires it, so
  // the game can never stall on a failed fetch.
  if (game.status === 'active' && game.clocks.turn === 'human' && h <= 0) {
    $('status').textContent = 'Times up. Opponent has 9 seconds per move.'; updateForfeitLabel();
    // The human clock is out: zero the stored value at once (v148).
    // After the flip below, the tick displays game.clocks.human, and
    // the stale pre-timeout value (e.g. 1500ms) would otherwise sit
    // frozen at 0:01 — the human clock no longer drains on the bot's
    // turn, so nothing ever corrects it until the next fetch. Zeroing
    // it here also keeps the bot-timeout branch below from flipping
    // the turn back to the human on the stale value.
    game.clocks.human = 0;
    if (!playInFlight) {
      cleanupStuckDrag();
      if (pending.length > 0) { pending = []; selectedRack = null; }
      game.clocks.turn = 'bot'; gameFetchAt = Date.now(); timeoutFlipUnconfirmed = true;
      renderGame();
    }
    if (game.offline) {
      // No server to confirm the flip: start the local bot turn.
      timeoutFlipUnconfirmed = false;
      if (game.status === 'active' && !playInFlight && game.clocks.turn === 'bot') {
        // Both clocks out (v148): the bot has no time either, so
        // there is no bot turn to start — end it here instead of
        // arming a think for a dead bot. (The both-0 branch below
        // would end it on the same tick, but the turn must never be
        // armed first.)
        if (game.clocks.bot <= 0) finishLocalIfNeeded();
        else { startLocalBotTurn(); beginBotTurn(); }
      }
    } else if (!timeoutFetching && Date.now() - timeoutLastAttempt > 1000) handleTimeoutFetch();
  }
  // Optimistic flip done but the server has not confirmed it yet (the
  // fetch failed or is still out): retry it, so the bot's turn starts
  // instead of the game sitting on a locally-flipped turn.
  if (game.status === 'active' && timeoutFlipUnconfirmed && !game.offline && !timeoutFetching && Date.now() - timeoutLastAttempt > 1000) handleTimeoutFetch();
  // Opponent clock hit 0: fetch at once instead of waiting for the
  // next scheduled poll. A persona's think can run 30s, so the board
  // sat on 0:00 with the turn never coming. The fetch flips the
  // server to my turn (or finishes the game if my clock is 0 too).
  if (game.status === 'active' && game.clocks.turn === 'bot' && b <= 0) {
    if (game.offline) {
      // The bot is out of time: no think, the turn returns to the
      // human at once (same as the server's out-of-time skip).
      if (botTimer) { clearTimeout(botTimer); botTimer = null; }
      game.clocks.bot = 0; game.clocks.turnStartedAt = Date.now(); gameFetchAt = Date.now(); game.botThinkUntil = null; game.botThinkMs = null;
      // Both clocks at 0: end at once instead of flipping the turn
      // back to the human — the flip would re-fire this branch on the
      // next render and ping-pong with the human-timeout branch
      // forever (renderGame ends in tickClocks, so a branch that
      // leaves its own condition true recurses to a stack overflow).
      if (game.clocks.human <= 0) { gameFetchAt = Date.now(); finishLocalIfNeeded(); renderGame(); }
      else { game.clocks.turn = 'human'; renderGame(); finishLocalIfNeeded(); }
    } else if (!timeoutFetching && Date.now() - timeoutLastAttempt > 1000) handleTimeoutFetch();
  }
  // Both clocks at 0: the game is over, end it at once. The old code
  // only fetched on the human's turn, so when the second clock ran
  // out during the bot's think (up to 30s for a persona) the board
  // sat on 0:00 / 0:00 with nothing happening until the next poll.
  // A fetch settles the clocks server-side and finishes the game,
  // so the stat window comes up within ~1s of the second clock
  // hitting 0, whichever turn it is.
  if (game.status === 'active' && h <= 0 && b <= 0) {
    if (game.offline) { game.clocks.human = 0; game.clocks.bot = 0; gameFetchAt = Date.now(); finishLocalIfNeeded(); }
    else {
      // v288: both clocks at 0 is a known end (winner by score) —
      // stat window up this tick, not after the fetch round-trip.
      // Skipped while a Play is in flight: its score is not final
      // until the reply lands.
      if (!playInFlight) openProvisionalStatWindow('Final score', winnerByScore());
      if (!timeoutFetching && Date.now() - timeoutLastAttempt > 1000) handleTimeoutFetch();
    }
  }
  // v308: the Forfeit/Exit label must flip LIVE when a clock hits 0
  // mid-game (and flip back if the score flips while the opponent
  // is out of time) — renderGame alone only re-labels on a render,
  // so the tick re-checks every 100ms. Cheap: updateForfeitLabel
  // only writes when the label changes, and never overwrites the
  // armed "SURE?" confirm.
  if (game && game.status === 'active') updateForfeitLabel();
  botWatchdog();
}
setInterval(tickClocks, 100);
// Presence heartbeat (v123, item 2): every 5s while a real-player
// game is open, tell the server "I am still here" — so it can tell
// my opponent's phone that I am gone (faded pfp) and, at 30s, end
// the game. Runs for active human AND persona games (v240: a persona
// game has no real opponent to heartbeat, so without this the server
// never records the human's presence and a 30s+ absence on their own
// turn could never forfeit them — presenceCheckSelfExit needs a
// lastSeen to compare against, and the heartbeat is what keeps it
// fresh while the player is in the app, so a slow thinker is never
// falsely forfeited). Bot games are local (offline games never reach
// the server at all). The reply carries the opponent's connection
// state and whether they exited.
let heartbeatInFlight = false;
setInterval(async () => {
  if (!game || game.offline || (game.botType !== 'human' && game.botType !== 'persona') || game.status !== 'active' || isOffline() || heartbeatInFlight) return;
  if ($('gameScreen') && $('gameScreen').classList.contains('hidden')) return;
  heartbeatInFlight = true;
  try {
    const r = await api(`/api/games/${game.id}/heartbeat`, { method: 'POST' });
    if (!r) return;
    // v240: a heartbeat can return a finished game for either reason
    // — the opponent exited (opponentExited) or the player themself
    // forfeited by abandonment (selfExited, from the heartbeat's own
    // presenceCheckSelfExit). Either way, apply the finished game.
    if (r.status === 'finished') {
      game = r; gameAppliedSeq = gameFetchSeq; gameFetchAt = Date.now(); pending = []; renderGame();
      return;
    }
    if (typeof r.opponentConnected === 'boolean' && r.opponentConnected !== game.opponentConnected) {
      game.opponentConnected = r.opponentConnected;
      renderGame();
    }
  } catch (e) { /* a missed heartbeat is not a disconnect: the next one retries */ }
  finally { heartbeatInFlight = false; }
}, 5000);

let botTimer = null, suppressNextClick = false, botTurnTapTime = 0;
function parseClockText(txt) { const m = /^([0-9]+):([0-9]{2})$/.exec((txt || '').trim()); return m ? Number(m[1]) * 60000 + Number(m[2]) * 1000 : null; }
// v211 (Jeff, Nov 28): the live clocks must NEVER count up a second.
// The root cause (online matches): every new server state (SSE push,
// 1s poll, play/pass reply) re-baselines gameFetchAt = Date.now()
// with a clock value the server stamped at request time, so a slow
// response re-baselines the display UP by the extra latency — up to
// hundreds of ms, which flips the floored second upward across a
// boundary and then drains back down ("briefly counting up"). The
// play-reply path already avoided this by keeping gameFetchAt at the
// tap time; the SSE/poll paths did not. And the runoff early-return
// below had the same shape: an over-drained live estimate (fromMs)
// below the server's frozen post-move value (toMs) wrote toMs, jumping
// the display up by the over-drain. The single choke point is the
// WRITE: a new value is only written if its second does not exceed
// the second currently on screen (parseClockText reads the display,
// second-truncated, so the comparison is exact). A held second drains
// again within the latency at worst — a sub-second pause, never a
// count-up. The hold/countdown pins ('4:00') and the replay clocks
// are not live clocks and bypass this (they only ever step down).
function setClockText(el, ms) {
  if (!el) return;
  // v260 (Jeff, Dec 7, 2026): a displayed second NEVER increases,
  // for EITHER clock, in ANY state — the clock is integral to the
  // game and an upward jump (2:49 -> 2:54 after the opponent moved)
  // must be impossible by construction, not patched case-by-case.
  // The old v211 guard only applied while a clock was RUNNING (its
  // side's turn): the moment the turn flipped, the guard went away
  // and a server value higher than the over-drained display was
  // written straight through — the 2:49 -> 2:54 jump. And
  // animateClockRunoff snapped UP to the server value whenever the
  // client had over-drained (fromMs <= toMs). Both holes are closed
  // here: the single write choke point refuses any second above the
  // second already on screen, for both sides, running or not.
  // The display can therefore only ever step DOWN. It may sit up to
  // ~1s below the server value (the client over-drains by the
  // turn-flip latency and the server's settle credits up to 2s of
  // lag) — that is the safe direction (it shows less time, never
  // more). v261 (Issue 1): that "up to ~1s below" is only harmless
  // for a RUNNING clock, which drains down to the display within a
  // second. For a FROZEN clock (the bot's, on the human's turn) a
  // below-server display could never catch down — it froze for the
  // whole human turn. The v261 fix is in botClockNowMs: the bot
  // elapsed is capped at the think duration, so the display never
  // goes below the true clock at move time and the stepped server
  // value is never above it. This choke point is the backstop, not
  // the mechanism, for that case. The one legitimate upward step is
  // a NEW game (clocks reset to 4:00): enterGameScreen resets the
  // elements directly, and a game change (new id) allows the first
  // write through so the new game's clocks are never stuck at the
  // old game's low value. The countdown pins ('4:00') and the
  // replay clocks write textContent directly and bypass this.
  if (game && game.id !== clockTextGameId) {
    // A new game: reset BOTH elements to this game's clocks first,
    // or the second element written would still show the old game's
    // low value and the monotonic check below would block its
    // legitimate 4:00. enterGameScreen does the same reset; this is
    // the backstop for any path that swaps the game object.
    clockTextGameId = game.id;
    if (game.clocks) {
      const ch = $('clockHuman'), cb = $('clockBot');
      if (ch) ch.textContent = fmtClock(game.clocks.human);
      if (cb) cb.textContent = fmtClock(game.clocks.bot);
    }
  }
  const cur = parseClockText(el.textContent);
  if (cur !== null && parseClockText(fmtClock(ms)) > cur) return;
  el.textContent = fmtClock(ms);
}
// v260: the game id the clock elements currently belong to. A new
// game resets the monotonic floor (see setClockText).
let clockTextGameId = null;
let runoffIv = null, humanRunoffIv = null;
function animateClockRunoff(fromMs, toMs, onDone) {
  if (runoffIv) { clearInterval(runoffIv); runoffIv = null; }
  if (fromMs !== null && toMs !== null) fromMs = Math.min(fromMs, toMs + 20000);
  // v260: fromMs <= toMs means the client over-drained below the
  // server's frozen post-move value — the display is ALREADY below
  // the target, so there is nothing to animate down. The old code
  // wrote toMs here, snapping the display UP by the over-drain
  // (Jeff's 2:49 -> 2:54). Write nothing: the display stays at the
  // low value and the tick resumes from the new server state,
  // monotonically (setClockText refuses any rise).
  if (fromMs === null || toMs === null || fromMs <= toMs) { if (onDone) onDone(); return; }
  const steps = Math.max(1, Math.round((fromMs - toMs) / 1000));
  // 50ms per displayed second = ~750ms for the 15s runoff to the 20s mark.
  runoffUntil = Date.now() + steps * 50 + 100;
  let i = 0;
  runoffIv = setInterval(() => {
    i++;
    // v261: if this interval was throttled (iOS), finish by the
    // deadline instead of leaving the display frozen on a stale
    // intermediate value — the tick is gated on runoffUntil, so a
    // slow animation would freeze the bot clock past its deadline.
    if (Date.now() >= runoffUntil || i >= steps) { clearInterval(runoffIv); runoffIv = null; setClockText($('clockBot'), toMs); runoffUntil = 0; if (onDone) onDone(); return; }
    const v = fromMs - Math.round((fromMs - toMs) * i / steps);
    setClockText($('clockBot'), Math.max(toMs, v));
  }, 50);
}
function animateHumanRunoff(fromMs, toMs) {
  if (humanRunoffIv) { clearInterval(humanRunoffIv); humanRunoffIv = null; }
  // v260: same as animateClockRunoff — fromMs <= toMs means the
  // display is already below the server value; writing toMs would
  // snap it UP. Write nothing and let the tick resume monotonically.
  if (fromMs === null || toMs === null || fromMs <= toMs) { return; }
  const steps = Math.max(1, Math.round((fromMs - toMs) / 1000));
  humanRunoffUntil = Date.now() + steps * 20 + 100;
  setClockText($('clockHuman'), fromMs);
  let i = 0;
  humanRunoffIv = setInterval(() => {
    i++;
    // v261: same deadline finish as the bot runoff — a throttled
    // interval must not leave the human clock frozen past its end.
    if (Date.now() >= humanRunoffUntil || i >= steps) { clearInterval(humanRunoffIv); humanRunoffIv = null; setClockText($('clockHuman'), toMs); humanRunoffUntil = 0; return; }
    const v = fromMs - Math.round((fromMs - toMs) * i / steps);
    setClockText($('clockHuman'), Math.max(toMs, v));
  }, 20);
}
let lastBotPollAt = 0;
// Stale-fetch guard: every read of the game state (poll, timeout
// fetch) is stamped with a sequence number, and a response is only
// applied if no newer state has been applied since it was sent. The
// v81 playInFlight check only caught a stale fetch when the Play was
// still in flight — but the Play POST is usually faster than a slow
// GET, so a fetch sent before a Play that returned after the reply
// still overwrote the board with a pre-play snapshot and put the
// played tiles back in the rack. A Play / Pass / Forfeit reply, and
// entering a game, invalidates every fetch sent before it, so only
// fetches sent after that state can apply.
let gameFetchSeq = 0, gameAppliedSeq = 0;
// Live updates for real-player games (SSE): the server pushes every new
// game state the instant it is saved, so a move appears on the
// opponent's phone with no poll wait at all. The 1s poll keeps running
// as the fallback (and drives nothing new) — if the stream drops, the
// game just behaves like v82. Bot games never open a stream: their
// polls are what advance the bot. EventSource reconnects on its own
// after a drop, and the server sends the current state on (re)connect.
let gameStream = null, gameStreamGameId = null;
function openGameStream() {
  if (!game || game.botType !== 'human' || !token) return;
  if (gameStream && gameStreamGameId === game.id) return;
  closeGameStream();
  const es = new EventSource(API_BASE + `/api/games/${game.id}/stream?token=${encodeURIComponent(token)}`);
  gameStream = es; gameStreamGameId = game.id;
  es.addEventListener('game', (ev) => {
    let state; try { state = JSON.parse(ev.data); } catch { return; }
    if (!game || state.id !== game.id) return;
    // A play reply settles the state itself; a push landing mid-flight
    // must not touch it.
    if (playInFlight) return;
    // An echo of the state I already have — the deferred-optimal
    // re-broadcast seconds after a play, or the re-sync on reconnect —
    // carries nothing new and must not wipe tiles I have placed since.
    // Only a state that actually changes the game is applied.
    const sameBoard = JSON.stringify(state.board) === JSON.stringify(game.board);
    const sameScores = state.scores.human === game.scores.human && state.scores.bot === game.scores.bot;
    const sameTurn = state.clocks.turn === game.clocks.turn;
    const sameStatus = state.status === game.status;
    const sameRack = JSON.stringify(state.humanRack) === JSON.stringify(game.humanRack);
    // The shared countdown is a change too: a check-in broadcast
    // carries nothing else new (same board, scores, turn, rack), so
    // without this the waiting player would never learn the countdown
    // had started. A fresh remaining value is always a real change —
    // the value only moves when the countdown is stamped or the game
    // starts, never on a routine save.
    const sameCountdown = (state.countdownRemainingMs ?? null) === (game.countdownRemainingMs ?? null);
    const sameStarted = !!state.started === !!game.started;
    if (sameBoard && sameScores && sameTurn && sameStatus && sameRack && sameCountdown && sameStarted) return;
    // This state is newer than any fetch sent: invalidate every
    // in-flight GET so a stale poll response can never overwrite it.
    gameAppliedSeq = gameFetchSeq;
    game = state; gameFetchAt = Date.now();
    // v233: a turn change no longer cancels a live drag (game drags
    // are document-level, so the gesture survives the render — see
    // pollBotTurn). A finished game still cancels it (renderGame's
    // status check does that).
    // v194: the server voided this game while it was open — send
    // the player home with a reason instead of leaving a dead board.
    if (state.status === 'void') { exitVoidGame(state); return; }
    // v233: placed tiles only go back when the game is over. A move by
    // the opponent flips the turn TO me, and my own play's echo leaves
    // the turn with them — in neither case is anything placed to lose.
    // v239: when the game is still active, an opponent move that
    // disrupts even one pre-placed tile recalls the WHOLE
    // pre-placement (see resolvePreplacedConflicts).
    if (state.status !== 'active') { pending = []; selectedRack = null; }
    else resolvePreplacedConflicts();
    renderGame();
  });
  // No onerror handling: EventSource reconnects on its own, and the
  // 1s poll covers any gap while it does.
}
function closeGameStream() { if (gameStream) { try { gameStream.close(); } catch {} gameStream = null; gameStreamGameId = null; } }
// v253: background-only diagnostics (Jeff, Dec 5, 2026) — silent,
// invisible logging for the two online-game bugs that only repro on
// his phone (stale 4:00 human clock; word tap opening no definition).
// Fire-and-forget: a plain fetch, no retries, no error surfacing, no
// UI of any kind, no visible behavior change. Throttled per game+kind
// so a persistent divergence cannot spam the server log. The server
// only logs the record ([client-diag]) — it never writes to the
// database or touches game state.
const CLIENT_DIAG_THROTTLE_MS = { 'clock-poll': 10000, 'clock-240000': 10000, 'clock-play': 10000, 'def-empty-words': 5000, 'def-ok': 30000 };
const clientDiagLastSent = {};
function sendClientDiag(record) {
  try {
    const key = (record.gameId || '?') + ':' + (record.kind || '?');
    const now = Date.now();
    const wait = CLIENT_DIAG_THROTTLE_MS[record.kind] || 10000;
    if (clientDiagLastSent[key] && now - clientDiagLastSent[key] < wait) return;
    clientDiagLastSent[key] = now;
    fetch(API_BASE + '/api/client-diag', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) },
      body: JSON.stringify(record),
      keepalive: true,
    }).catch(() => {});
  } catch {}
}
async function pollBotTurn() {
  if (game && game.offline) return; // offline bot turns never poll
  if (!game || game.status !== 'active' || game.clocks.turn !== 'bot' || playInFlight) return;
  // v253 diag: capture the poll-loop state before this poll clears it
  // (botTimer is nulled and lastBotPollAt re-stamped just below).
  const diagPrevPollAt = lastBotPollAt;
  const diagBotTimerWasSet = botTimer !== null;
  lastBotPollAt = Date.now(); botTimer = null;
  try {
    // Runoff start from the game state, not from the displayed text:
    // the displayed text is second-truncated, so parsing it back gave
    // a start up to a second off (the jump-up before the runoff).
    // v261: use the capped bot clock (botClockNowMs) — the old
    // gameFetchAt elapsed over-drained when this poll fired late
    // (after the bot already moved), so the runoff start was below
    // the server's stepped value and the v260 early-return left the
    // display stuck low for the whole human turn.
    const fromMs = game.clocks.turn === 'bot' ? botClockNowMs() : game.clocks.bot;
    const prevBot = game.lastBot ? JSON.stringify(game.lastBot) : '';
    const prevBotScore = game.scores ? game.scores.bot : 0;
    const mySeq = ++gameFetchSeq;
    const next = await api(`/api/games/${game.id}`);
    // A poll that started before a Play tap must not overwrite the
    // post-play state: if a play went in flight while this GET was
    // out, its pre-play snapshot arriving after the play reply would
    // put the played tiles back in the rack and hide the move. The
    // play reply sets the state itself (and beginBotTurn re-polls),
    // so a stale response is simply dropped here. The sequence check
    // below is the one that catches it when the play has already
    // finished by the time this returns.
    if (playInFlight) return;
    if (mySeq <= gameAppliedSeq) return;
    const botMoved = (next.lastBot ? JSON.stringify(next.lastBot) : '') !== prevBot || (next.scores && next.scores.bot !== prevBotScore);
    // v253 diag: what the client was displaying before this reply
    // (the tick writes game.clocks.human straight to the DOM on the
    // bot's turn), captured before the fresh state replaces it.
    const diagPrevHuman = game.clocks ? game.clocks.human : null;
    const diagPrevFetchAt = gameFetchAt;
    const diagPrevDomHuman = parseClockText($('clockHuman') ? $('clockHuman').textContent : null);
    game = next; gameAppliedSeq = mySeq; gameFetchAt = Date.now();
    // v253 diag (background only): the human clock the client was
    // displaying vs the fresh server value. A gap >10s is a real
    // divergence and is logged to the server, silently. The 10s bar
    // (not 2s) is deliberate: the server legitimately settles a
    // fresh 240000 clock down by ~2s at game start (bot-first setup
    // drains it before the client has received an updated state),
    // and that small startup settle must not fire the diagnostic.
    // A stuck clock — the Bug A signature, 87s stale in game 497 —
    // is far above 10s. The 240000 value only picks the KIND (the
    // client stuck at the fresh-game value).
    if (diagPrevHuman != null && next.clocks) {
      const diagGap = Math.abs(diagPrevHuman - next.clocks.human);
      if (diagGap > 10000) {
        const diagIs240000 = diagPrevHuman === 240000;
        sendClientDiag({ kind: diagIs240000 ? 'clock-240000' : 'clock-poll', gameId: next.id, displayedHuman: diagPrevHuman, displayedTextMs: diagPrevDomHuman, serverHuman: next.clocks.human, serverBot: next.clocks.bot, turn: next.clocks.turn, gameFetchAt: diagPrevFetchAt, lastBotPollAt: diagPrevPollAt, botTimerSet: diagBotTimerWasSet, countdownActive, at: Date.now() });
      }
    }
    // v239: if the opponent's move disrupts even one pre-placed tile,
    // the whole pre-placement comes off the board (see
    // resolvePreplacedConflicts). And it must NOT cancel a live drag:
    // game drags are document-level now, so the gesture survives the
    // render and the move shows while the user keeps holding the tile.
    // (The v212 cleanupStuckDrag here is what made the user "drop"
    // the tile they were holding; the render itself is drag-safe now.)
    resolvePreplacedConflicts();
    // v204: a successful fetch means the connection is back — the
    // game resumes from the server's state (which may have ended
    // it while it was dropped).
    clearDroppedOnlineGame();
    // v194: the server voided this game while it was open.
    if (next.status === 'void') { exitVoidGame(next); return; }
    // v154: start the runoff BEFORE the render — renderGame's tick
    // would otherwise snap the bot clock straight to the stepped
    // value, and the animation would then jump it back up to
    // fromMs before counting down (the clock glitch Jeff reported).
    // Starting it first sets runoffUntil, so the tick leaves the
    // bot clock to the animation and the display only ever moves down.
    if (botMoved) animateClockRunoff(fromMs, next.clocks.bot);
    renderGame();
    // Animate the runoff whenever the bot actually played, even if the
    // server already flipped to the NEXT bot turn (human clock at 0) —
    // the old code returned early in that case and the runoff never ran.
    if (next.clocks.turn === 'bot' && next.status === 'active') {
      // Relative remaining time from the server, never the server's absolute
      // clock: comparing Render time to phone time added a spurious ~2s poll.
      // A real opponent takes their time: poll every 1s instead of the
      // bot's think-driven cadence (botThinkRemainingMs is null for
      // human games, which would otherwise fall to 500ms).
      const delay = game.botType === 'human' ? 1000 : (next.botThinkRemainingMs != null ? Math.max(200, next.botThinkRemainingMs) : 500);
      if (botTimer) clearTimeout(botTimer);
      botTimer = setTimeout(pollBotTurn, delay);
      return;
    }
    if (next.status === 'active') {
      if (next.clocks.human <= 0) handleTimeoutFetch();
      else await loadMe();
    }
  } catch {
    // A failed poll used to kill the loop entirely: no retry was ever
    // scheduled, so the game sat on the bot turn forever until a reload.
    // Retry after 1s while it is still the bot turn.
    if (game && game.status === 'active' && game.clocks.turn === 'bot') {
      if (botTimer) clearTimeout(botTimer);
      botTimer = setTimeout(pollBotTurn, 1000);
    }
  }
}
// Watchdog, driven by the 100ms clock tick: if it is the bot turn and
// no poll has run in the last 7s (timer lost, poll died, page restored
// from background), restart the bot turn instead of staying stuck.
function botWatchdog() {
  if (!game || game.status !== 'active' || game.clocks.turn !== 'bot' || playInFlight) return;
  if (botTimer) return;
  if (Date.now() - lastBotPollAt > 7000) { botTurnTapTime = 0; beginBotTurn(); }
}
// One source for the "waiting" status, so it never flips between the
// opponent's name and the generic line: beginBotTurn, updateStatus and
// doPlay each used to write their own copy, and every render overwrote
// the named one with the generic one. Named opponents (a persona's or
// real player's first name, Fishstick, Doppelgänger) keep their name.
// v233: one source for the opponent's display name, so the waiting
// line and the pre-placement "Valid move, waiting for ___." line can
// never disagree about who the opponent is.
function opponentName() {
  if (!game) return 'your opponent';
  if (game.botType === 'fishstick') return 'Fishstick';
  if (game.botType === 'competitive') return 'Doppelgänger';
  if (game.botType === 'persona' && game.persona) return game.persona.firstName;
  if (game.botType === 'human' && game.opponent) return game.opponent.firstName;
  return 'your opponent';
}
// v282 (Jeff, Dec 11, 2026): once the human clock is at 0, this
// line owns the status for the rest of the active game. Tiles can
// still be pre-placed on the opponent's turn, but their validation
// verdict ("Valid move…", "All tiles must be connected.", invalid
// words, …) must never replace it — there is no human move left
// for a verdict to describe.
const OUT_OF_TIME_STATUS = 'Times up. Opponent has 9 seconds per move.';
// (humanOutOfTime above is the elapsed-adjusted clock check — the
// displayed clock, so the line flips the moment time expires even
// before the turn field/server state catches up.)
function showOutOfTimeStatus() {
  $('status').textContent = OUT_OF_TIME_STATUS;
  setPlayState('off');
  hideBubble();
}
function waitingStatus() {
  if (!game) return 'Waiting for your opponent.';
  if (game.clocks.human <= 0) return OUT_OF_TIME_STATUS;
  return `Waiting for ${opponentName()}.`;
}
function beginBotTurn() {
  if (!game || game.status !== 'active' || game.clocks.turn !== 'bot') return;
  // v204: the dropped state owns the status line while the game is
  // dropped — the poll scheduling below still runs (it is the
  // recovery path), but it must not overwrite "Connection lost."
  if (!isOnlineGameDropped()) $('status').textContent = waitingStatus();
  if (botTimer) clearTimeout(botTimer);
  // Offline games drive the local bot instead of polling the server.
  if (game.offline) { scheduleLocalBotTurn(); return; }
  // A real opponent has no think time: poll at once, then every 2s
  // (see pollBotTurn), instead of waiting out a bot think that
  // does not exist.
  if (game.botType === 'human') { botTimer = setTimeout(pollBotTurn, 0); return; }
  // A bot with no time left gets no think either (v148): poll at
  // once so the server flips the dead turn back — or finishes the
  // game when both clocks are out — instead of letting the board
  // sit on a dead bot's 2s/5s think.
  if (game.clocks.bot <= 0) { botTimer = setTimeout(pollBotTurn, 0); return; }
  // Perceived think is measured from the tap, not from the server reply.
  // Think is 5s normally, 2s once the human clock is at 0 (the server
  // sends its chosen duration as botThinkMs; fall back to the clock rule).
  const thinkMs = game.botThinkMs || (game.clocks.human <= 0 ? 2000 : 5000);
  if (botTurnTapTime && Date.now() - botTurnTapTime < 10000) {
    const delay = Math.max(0, thinkMs - (Date.now() - botTurnTapTime));
    botTimer = setTimeout(pollBotTurn, delay);
    return;
  }
  // Relative remaining time, less the time since this game state arrived
  // (network + render), so latencies before the timer starts do not stack
  // on top of the think.
  const delay = game.botThinkRemainingMs != null ? Math.max(0, game.botThinkRemainingMs - (Date.now() - gameFetchAt)) : thinkMs;
  botTimer = setTimeout(pollBotTurn, delay);
}

let validateInFlight = null, lastValidate = null, lastValidatePlacements = null, playInFlight = false, passInFlight = false, validateSeq = 0;
// Instant local pre-check: the full word list, fetched once (kicked off at
// game start, during the countdown) and kept in memory. Until it loads, the
// v311 (Jeff, Dec 16, 2026 — supersedes the Dec 14, 2026 standing
// rule): the dictionary is totally offline — downloaded only with
// the app build, never fetched per session. The dictionary the app
// uses — validation, the Dictionary screen, the counts/lists — is
// the copy bundled in the build (www/words.txt), kept byte-identical
// to the server's data/words.txt at build time, so the bundle IS the
// current dictionary for the build running it. The server still
// validates multiplayer from its own data/words.txt directly, and
// its dictionary endpoint stays live for any future use — but no
// session path in the app calls it. (Why this is safe now: the old
// live-first rule existed because an old build's bundled copy could
// go stale against a server-side dictionary change — the v231
// TestFlight-167 lesson. That staleness only ever lasted until the
// next app update, which is exactly the cadence Jeff chose here:
// a dictionary change ships with the next build, and until then the
// whole app — validation, counts, lists — agrees on the build's
// list, so nothing can disagree mid-session.)
function parseWordsText(txt) {
  const set = new Set();
  for (const line of (txt || '').split('\n')) { const w = line.trim().toUpperCase(); if (w) set.add(w); }
  return set;
}
let localWords = null, localWordsPromise = null;
function ensureLocalWords() {
  if (localWords) return Promise.resolve(localWords);
  if (!localWordsPromise) {
    const finish = () => {
      // The shared engine, built once the words are in: the worker
      // fallback and local validation/scoring run through it.
      try { if (typeof DuelloEngine !== 'undefined' && DuelloEngine.createEngine) { localEngine = DuelloEngine.createEngine(localWords); ensureSolverWorker(); } } catch {}
    };
    localWordsPromise = (async () => {
      // The bundled copy is the dictionary — one load per session,
      // no network fetch at all. Under Capacitor this resolves to
      // the app bundle (www/words.txt); on the web the same relative
      // fetch applies (the playable web app is gone, so that path
      // is inert). The old live-first step, the persisted-copy step
      // and the per-session download are all gone.
      const url = 'words.txt?v=' + APP_VERSION;
      try {
        const r = await fetch(url);
        if (!r.ok) throw new Error('words');
        localWords = parseWordsText(await r.text());
        finish();
        return localWords;
      } catch { localWordsPromise = null; return null; }
    })();
  }
  return localWordsPromise;
}

// ---------- v106 offline play ----------
// Local game runner + solver worker + IndexedDB persistence + sync drain.
// Online play is untouched: everything below only runs when game.offline
// is true, and the server stays authoritative for every online game.
let localEngine = null;
let offlineBotRack = [];
let offlinePlays = [];
let offlineMeta = null; // {offlineId, playerEloAtStart, startedAt, finishedAt, eloDelta, botType, botElo}
let pendingEloSum = 0; // deltas from finished-but-unsynced offline games
let pendingGamesCount = 0; // finished offline games waiting to sync
let pendingOutboxRecs = []; // finished-but-unsynced offline games (v209): rendered as ordinary games in Game History until they land
let rejectedOutboxRecs = []; // server-rejected offline games (v208/v210): kept in Game History as ordinary games only — v210: NEVER in the stats merge, never retried
let outboxMayBeNonEmpty = false;
let drainRunning = false, drainScheduled = false;
let resumeSkipCountdown = false;
let solverWorker = null, solverWorkerReady = false, solverSeq = 0;
const solverPending = new Map();

// v277 (Jeff, Dec 9, 2026): immediate optimal tag — the local
// determination for the human's latest online move, while the
// server's own deferred scan is still running. { gameId, word,
// score, prevLast, bestScore, at }: word/score are the tap-time
// move (null when the tap had no fresh validation — then prevLast,
// the pre-tap lastHuman object, identifies the move by the reply
// replacing it); bestScore is filled in when the background solve
// resolves. The server stays authoritative for stats — this only
// drives the tag display, and it is provisional: renderGame
// re-asserts it while the record is fresh (30s, far past the
// seconds the server scan needs), then lets the server's value
// stand. Score-based only — a tie with the best score counts as
// optimal, exactly like the server's move.score === bestScore
// comparison.
let localOptimal = null;

// v332 (Jeff, Dec 20, 2026): PRIME the turn's optimal scan — the
// "optimal move!" tag took ~0.5s to appear because the best-move
// solve (solver worker) only started at the tap, and the tag can only
// show when it answers (v277 online, v286 offline). The position the
// scan runs on — the pre-move board + rack — is fixed for the whole
// turn and known the moment the turn begins, so the scan starts then,
// while the player is thinking, and the tap reads the answer
// synchronously. The deferred scans stay as the fallback for a tap
// that beats the prime (e.g. playing within ~0.5s of turn start).
let turnOptimal = null; // { gameId, key, bestScore, done }
function turnPositionKey(g) {
  if (!g || !g.board || !g.humanRack) return null;
  return g.id + '|' + (g.isFirst ? '1' : '0') + '|' + g.board.map(r => r.join('')).join('/') + '|' + g.humanRack.join('');
}
function primeTurnOptimal() {
  if (!game || !localEngine || game.status !== 'active' || !game.clocks || game.clocks.turn !== 'human') return;
  const key = turnPositionKey(game);
  if (!key) return;
  if (turnOptimal && turnOptimal.key === key) return; // already primed for this position
  const board = game.board.map(row => row.slice());
  board.__premiums = game.premiums;
  const rack = game.humanRack.slice();
  const first = game.isFirst;
  const rec = turnOptimal = { gameId: game.id, key, bestScore: null, done: false };
  solveMoves(board, rack, first, false).then((best) => {
    if (turnOptimal !== rec) return; // a newer position superseded this one
    rec.bestScore = (best && best.length) ? best[0].score : null;
    rec.done = true;
  }).catch(() => {});
}
// The primed best score for the CURRENT position, or null when the
// prime hasn't landed (or the position moved on) — the caller falls
// back to the deferred scan then.
function turnOptimalFor(g) {
  if (!turnOptimal || !g) return null;
  if (turnOptimal.gameId !== g.id || turnOptimal.key !== turnPositionKey(g)) return null;
  return turnOptimal.done ? turnOptimal.bestScore : null;
}

// Persisted user (localStorage 'duello_me'): the signed-in user, kept so
// offline play knows the id, name, and Elo without a round-trip.
function persistMe() {
  if (!me) return;
  // v200: the photo rides with the persisted user. persistMe used to
  // save only id/username/firstName/elo, so a boot whose /api/me
  // failed (offline, or a transient blip) fell back to a photo-less
  // user — and the Settings Photo row (renderEditList) showed the
  // silhouette until a later /api/me succeeded, which is the
  // "profile pic sometimes doesn't load on the settings page"
  // Jeff reported. The photo is a ≤750KB data URL (server cap) and
  // the profile cache already stores a copy, so ~1.5MB total sits
  // well under localStorage's 5MB; a quota throw is swallowed here
  // exactly as before, and the photo is simply not persisted.
  try { storeSet('duello_me', JSON.stringify({ id: me.id, username: me.username, firstName: me.firstName, elo: me.elo, photoData: me.photoData || null })); } catch {}
}
function loadPersistedMe() {
  try {
    const raw = storeGet('duello_me');
    if (!raw) return null;
    const u = JSON.parse(raw);
    if (!u || typeof u.username !== 'string' || typeof u.elo !== 'number') return null;
    return u;
  } catch { return null; }
}
// The Elo Competitive matches against and deltas are computed from: the
// persisted Elo plus every finished-but-unsynced offline game's delta.
function localElo() {
  const base = (me && typeof me.elo === 'number') ? me.elo : 1000;
  return base + (pendingEloSum || 0);
}

// ---------- Local stats merge (v205) ----------
// The profile stats come from the server (profileData.profileStats),
// but the server only knows about SYNCED games — and profileData is
// frozen at the first profile visit of the session (loadMe is
// cached-only). So a game that just ended, or one still sitting in
// the outbox, was invisible until the next app restart. The merge
// below is computed from the local outbox records (finished
// records only — v210: rejected games are terminal and never merge)
// and layered OVER the server stats at display time only: it is never cached and never written back, so
// when the game syncs and a server refresh lands, the server values
// replace the merged ones — never add to them, never double-count.
//
// The merge mirrors the server's profileStatsFor scope rules exactly:
// Fishstick contributes ONLY longest word and best word (v205, Jeff
// Nov 27, 2026 — the same rule as the server); every other stat
// stays excluded for Fishstick, and vsHumans stays persona +
// real-player only (local games are bots, so it gets nothing).
// One field can never be merged locally and keeps the server value
// until sync: avgGameScore (its denominator is "games where your own
// clock expired, excluding forfeits" — a server-only count).
// v291: two/three-letter words AND unique words CAN merge now — the
// server returns the sets (see profileStatsFor), so the merge unions
// them like ten-letter words and the counts are the union sizes.
// avgWordScore merges approximately: the server stores it
// rounded to 1 decimal, so the merged value can be off by <0.05 and
// corrects itself on sync.
let localProfileStats = null; // {aggregate, vsBots, vsHumans} | null

function localScopeStats(records) {
  function empty() {
    return { gamesPlayed: 0, wins: 0, losses: 0, draws: 0, avgGameScore: 0, highestGameScore: 0, highestGameScoreGameId: null, avgWordScore: 0, highestWordScore: 0, highestWord: '', highestWordGameId: null, highestWordMoveIndex: null, longestWord: '', longestWordLen: 0, longestWordGameId: null, longestWordMoveIndex: null, optimalMoves: 0, totalMoves: 0, optimalPct: 0, avgPuzzleScore: 0, uniqueWords: 0, uniqueWordsList: [], uniqueTwoLetter: 0, uniqueThreeLetter: 0, twoLetterWords: [], threeLetterWords: [], wordsOver50: 0, wordsOver100: 0, wordsOver50List: [], wordsOver100List: [], bingos: 0, bingosList: [], tenLetterWords: [], tenLetterWordCount: 0, record: '0W-0L', wordScoreSum: 0 };
  }
  function scope(mode) {
    const st = empty();
    const tenLetter = new Map();
    const over50 = [], over100 = [], bingoList = [];
    const uniq = new Set();
    // v292: per-game series for the Performance Charts page (see
    // the per-record loop below) — oldest first at the end.
    const series = { gameScore: [], wordScore: [], optimalPct: [] };
    // v227: same 30-window as the server averages (v292: was 100) —
    // the most recent 30 non-Fishstick finished games in this scope
    // (by finishedAt), for totalMoves/optimalMoves/wordScoreSum
    // only. Every other local stat stays all-time, like the
    // server's.
    const windowSet = new Set(records.filter((rec) => {
      const g = rec && rec.game;
      if (!g || g.status !== 'finished') return false;
      const bt = rec.botType || g.botType;
      if (bt === 'fishstick') return false;
      if (mode === 'vsHumans') return false;
      if (mode === 'vsBots' && bt !== 'competitive') return false;
      return true;
    }).sort((a, b) => {
      const ta = a.finishedAt ? new Date(a.finishedAt).getTime() : 0;
      const tb = b.finishedAt ? new Date(b.finishedAt).getTime() : 0;
      return tb - ta;
    }).slice(0, 30));
    for (const rec of records) {
      const g = rec && rec.game;
      if (!g || g.status !== 'finished') continue;
      const botType = rec.botType || g.botType;
      const isFish = botType === 'fishstick';
      if (mode === 'vsHumans') continue; // local games are bots only
      if (mode === 'vsBots' && botType !== 'competitive') continue;
      const mySide = 'human';
      const oppSide = 'bot';
      if (!isFish) {
        st.gamesPlayed++;
        if (g.winner === mySide) st.wins++;
        else if (g.winner === oppSide) st.losses++;
        else if (g.winner === 'draw') st.draws++;
        else if (g.reason === 'By forfeit') st.losses++;
        else if (((g.scores && g.scores[mySide]) || 0) > ((g.scores && g.scores[oppSide]) || 0)) st.wins++;
        else if (((g.scores && g.scores[oppSide]) || 0) > ((g.scores && g.scores[mySide]) || 0)) st.losses++;
        else st.draws++;
        // v212 item 15: the best game here is a local (unsynced)
        // bot game — not loadable, so its game id stays null and
        // the row stays plain text until the game syncs and the
        // server stats carry the real id. Same as the record words
        // above. Population is non-Fishstick only (the !isFish gate).
        const myScore = (g.scores && g.scores[mySide]) || 0;
        if (myScore > st.highestGameScore) { st.highestGameScore = myScore; st.highestGameScoreGameId = null; }
      }
      const moves = (g.moves && g.moves[mySide]) || [];
      for (const m of moves) {
        const ms = m.score || 0;
        if (!isFish) {
          // v227: only the averages window (see windowSet above).
          // Bingos and wordsOver50/100 stay all-time.
          if (windowSet.has(rec)) {
            st.totalMoves++;
            if (m.isOptimal) st.optimalMoves++;
            st.wordScoreSum += ms;
          }
          // v275 (Jeff, Dec 9, 2026): DUELLO counts double when it
          // used all 6 tiles (bingo) and single when formed with
          // fewer (reuse); an ordinary bingo counts 1. mainWord is
          // the detector — the engine only awards the duello bonus
          // when the MAIN word is DUELLO.
          // v298 (Jeff, Dec 14, 2026): the Bingos LIST,
          // local side — one entry per bingo earned, same
          // population as the count (non-Fishstick only). A
          // locally-finished game is not loadable, so gameId /
          // moveIndex stay null and its rows render as plain text
          // until the game syncs (ten-letter precedent). `n`
          // distinguishes a DUELLO double-bingo pair for the merge.
          const bingoN = m.mainWord === 'DUELLO' ? (m.bingo ? 2 : 1) : (m.bingo ? 1 : 0);
          if (bingoN > 0) {
            st.bingos += bingoN;
            if (m.mainWord) for (let b = 0; b < bingoN; b++) bingoList.push({ word: m.mainWord, score: ms, gameId: null, moveIndex: null, n: b });
          }
          // v295: the 50+/100+ word lists, local side — one entry
          // per qualifying play, same population as the counts
          // (non-Fishstick only). A locally-finished game is not
          // loadable, so gameId/moveIndex stay null and its rows
          // render as plain text until the game syncs (ten-letter
          // precedent).
          if (ms >= 50) {
            st.wordsOver50++;
            if (m.mainWord) over50.push({ word: m.mainWord, score: ms, gameId: null, moveIndex: null });
            if (ms >= 100) { st.wordsOver100++; if (m.mainWord) over100.push({ word: m.mainWord, score: ms, gameId: null, moveIndex: null }); }
          }
        }
        // Longest + best word: every game counts, Fishstick included
        // (v205). Ten-letter words too (v206). A locally-finished
        // Fishstick game merges ONLY these three — its gameId is null
        // (not loadable), so the record rows render as plain text,
        // never a dead tap.
        if (ms > st.highestWordScore) { st.highestWordScore = ms; st.highestWord = m.mainWord || ''; st.highestWordGameId = null; st.highestWordMoveIndex = null; }
        for (const w of (m.words || [])) {
          if (w.word && w.word.length > st.longestWordLen) { st.longestWord = w.word; st.longestWordLen = w.word.length; st.longestWordGameId = null; st.longestWordMoveIndex = null; }
          // Ten-letter words count for Fishstick too (v206). v303
          // (Jeff, Dec 15, 2026): carry the play's score (ms) so the
          // list renders it even for a local-only game; gameId /
          // moveIndex stay null (a locally-finished game is not
          // loadable) until the game syncs and the server entry wins.
          if (w.word && w.word.length === 10 && !tenLetter.has(w.word)) tenLetter.set(w.word, { word: w.word, score: ms, gameId: null, moveIndex: null });
          if (!isFish) uniq.add(w.word);
        }
      }
      // v292: per-game series for the Performance Charts page —
      // wordScore/optimalPct only. gameScore stays server-only
      // (its average keeps the server value until sync — see the
      // header note — so the chart's gameScore line is server-only
      // too, and the two agree). Fishstick excluded, like the
      // averages; vsHumans gets nothing (local games are bots).
      if (!isFish && moves.length) {
        const t = rec.finishedAt ? new Date(rec.finishedAt).getTime() : 0;
        let sum = 0, opt = 0;
        for (const m of moves) { sum += m.score || 0; if (m.isOptimal) opt++; }
        series.wordScore.push([t, Math.round(sum / moves.length * 10) / 10]);
        series.optimalPct.push([t, Math.round(opt / moves.length * 1000) / 10]);
      }
    }
    st.avgWordScore = st.totalMoves ? Math.round(st.wordScoreSum / st.totalMoves * 10) / 10 : 0;
    st.optimalPct = st.totalMoves ? Math.round(st.optimalMoves / st.totalMoves * 1000) / 10 : 0;
    st.uniqueWords = uniq.size;
    // v291: the played unique-words SET — same population as the
    // count above (non-Fishstick outbox games only, no dictionary
    // filter — uniqueWords counts every word ever played), so the
    // merge can union it against the server set (ten-letter
    // precedent).
    st.uniqueWordsList = [...uniq].filter((w) => typeof w === 'string').sort();
    // v271 (Jeff, Dec 9, 2026): unique 2- and 3-letter words, derived
    // from the same uniq set — no second word scan.
    // v272 (Jeff, Dec 9, 2026): only count words still in the current
    // dictionary (localWords, the lazily-fetched dictionary Set). If it
    // hasn't loaded yet, fall back to counting all — the server value,
    // which is filtered, wins the merge whenever server history exists.
    let two = 0, three = 0;
    // v295 (Jeff, Dec 14, 2026 — standing rule): these sets are
    // built UNFILTERED here on purpose. The merge (mergeProfileStats)
    // is the single enforcement point: it filters the local sets
    // against the CURRENT dictionary from the server, never the
    // device's bundled copy (which may be stale on an old build).
    // Filtering here against localWords would let a stale bundle
    // silently drop a valid new word before the merge ever sees it.
    for (const w of uniq) { if (w.length === 2) two++; else if (w.length === 3) three++; }
    st.uniqueTwoLetter = two; st.uniqueThreeLetter = three;
    // v291: the played 2/3-letter SETS — same population as the
    // counts above (non-Fishstick outbox games only), so the merge
    // can union them against the server sets (ten-letter precedent).
    // v295: built unfiltered — the merge filters them against the
    // server's current dictionary (see mergeProfileStats); a
    // localWords filter here would trust the possibly-stale bundled
    // dictionary.
    st.twoLetterWords = [...uniq].filter((w) => typeof w === 'string' && w.length === 2).sort();
    st.threeLetterWords = [...uniq].filter((w) => typeof w === 'string' && w.length === 3).sort();
    st.tenLetterWords = [...tenLetter.values()].sort((a, b) => a.word.localeCompare(b.word));
    // v295: the 50+/100+ lists. v300 (Jeff, Dec 14, 2026):
    // sorted by score, highest first — alphabetical only breaks
    // ties when one word qualifies twice at the same score.
    const byWordScore = (a, b) => (b.score || 0) - (a.score || 0) || a.word.localeCompare(b.word);
    st.wordsOver50List = over50.sort(byWordScore);
    st.wordsOver100List = over100.sort(byWordScore);
    // v298: the bingo list, same sort — one entry per bingo
    // earned, DUELLO 6-tile plays twice.
    st.bingosList = bingoList.sort(byWordScore);
    st.tenLetterWordCount = tenLetter.size;
    st.record = `${st.wins}W-${st.losses}L` + (st.draws ? `-${st.draws}D` : '');
    // v292: chart series, oldest first. gameScore is always empty
    // locally (server-only — see above).
    for (const k of Object.keys(series)) series[k].sort((a, b) => a[0] - b[0]);
    st.chartSeries = series;
    return st;
  }
  const agg = scope('aggregate'), bots = scope('vsBots'), humans = scope('vsHumans');
  const hasAny = (s) => s.gamesPlayed > 0 || !!s.longestWord || !!s.highestWord;
  if (!hasAny(agg) && !hasAny(bots) && !hasAny(humans)) return null;
  return { aggregate: agg, vsBots: bots, vsHumans: humans };
}

// Display-only merge of server stats with the local outbox stats.
// Returns the server object unchanged when there is nothing local to
// add, and NEVER mutates the server object (profileData is cached).
function mergeProfileStats(server, local) {
  if (!server) return server;
  if (!local || (local.gamesPlayed === 0 && !local.longestWord && !local.highestWord)) return server;
  const st = { ...server };
  st.gamesPlayed = (server.gamesPlayed || 0) + (local.gamesPlayed || 0);
  st.wins = (server.wins || 0) + (local.wins || 0);
  st.losses = (server.losses || 0) + (local.losses || 0);
  st.draws = (server.draws || 0) + (local.draws || 0);
  st.highestGameScore = Math.max(server.highestGameScore || 0, local.highestGameScore || 0);
  // v212 item 15: the game id follows the winning score. A local
  // win means the best game is unsynced and not loadable, so the
  // id is null and the row stays plain text; a server win keeps the
  // server's id (already copied by the spread above).
  if ((local.highestGameScore || 0) > (server.highestGameScore || 0)) st.highestGameScoreGameId = local.highestGameScoreGameId;
  st.totalMoves = (server.totalMoves || 0) + (local.totalMoves || 0);
  st.optimalMoves = (server.optimalMoves || 0) + (local.optimalMoves || 0);
  st.bingos = (server.bingos || 0) + (local.bingos || 0);
  st.wordsOver50 = (server.wordsOver50 || 0) + (local.wordsOver50 || 0);
  st.wordsOver100 = (server.wordsOver100 || 0) + (local.wordsOver100 || 0);
  if ((local.highestWordScore || 0) > (server.highestWordScore || 0)) { st.highestWordScore = local.highestWordScore; st.highestWord = local.highestWord; st.highestWordGameId = local.highestWordGameId; st.highestWordMoveIndex = local.highestWordMoveIndex; }
  if ((local.longestWordLen || 0) > (server.longestWordLen || 0)) { st.longestWord = local.longestWord; st.longestWordLen = local.longestWordLen; st.longestWordGameId = local.longestWordGameId; st.longestWordMoveIndex = local.longestWordMoveIndex; }
  // Ten-letter words union by word; the server entry wins on a
  // duplicate (it carries the loadable game id).
  const ten = new Map();
  for (const w of (server.tenLetterWords || [])) ten.set(w.word, w);
  for (const w of (local.tenLetterWords || [])) if (!ten.has(w.word)) ten.set(w.word, w);
  st.tenLetterWords = [...ten.values()].sort((a, b) => a.word.localeCompare(b.word));
  st.tenLetterWordCount = ten.size;
  st.optimalPct = st.totalMoves ? Math.round(st.optimalMoves / st.totalMoves * 1000) / 10 : 0;
  // avgWordScore: approximate — the server value is rounded to 1
  // decimal, so the merged value can be off by <0.05; it corrects
  // itself when the game syncs and the server refresh lands.
  if (local.totalMoves > 0) {
    const sCount = server.totalMoves || 0;
    st.avgWordScore = Math.round(((server.avgWordScore || 0) * sCount + (local.wordScoreSum || 0)) / (sCount + local.totalMoves) * 10) / 10;
  }
  // avgGameScore keeps the server value: its denominator lives
  // server-side only (see the header note).
  // v291 (Jeff, Dec 14, 2026): two/three-letter words union like
  // ten-letter words now that the server returns the sets — the old
  // "keep the server value" rule existed because the client had no
  // server set to union against. The counts below are the union
  // sizes, so the profile row and the played-words list subheading
  // always agree. Unique words union the same way now that the
  // server returns the set — the old "cannot union against" rule
  // is gone for them too; only avgGameScore still keeps the server
  // value.
  // v311 (Jeff, Dec 16, 2026 — supersedes the Dec 14, 2026 standing
  // rule): the bundled dictionary IS the current dictionary for the
  // build running it, so the merge trusts localWords again — this is
  // the single enforcement point, and the filters below are the only
  // ones that matter. The authoritative sources are:
  // - 2/3-letter: the server's current-dictionary sets, which ride
  //   in the profile response itself (server.dictTwoLetter /
  //   server.dictThreeLetter) — no fetch, no race, works offline.
  //   A response without them (stale cached profile) fails closed
  //   to server-only.
  // - unique words: the bundled dictionary (localWords), loaded once
  //   per session from the build. While it is unavailable the local
  //   list is dropped — server only — and the load resolution
  //   rebuilds the stats.
  // The old load-race flicker is gone by construction: the bundle
  // loads once at boot and never changes mid-session, so the merge
  // can never see two different dictionaries.
  const dictTwo = Array.isArray(server.dictTwoLetter) ? new Set(server.dictTwoLetter) : null;
  const dictThree = Array.isArray(server.dictThreeLetter) ? new Set(server.dictThreeLetter) : null;
  const localTwo = dictTwo ? (local.twoLetterWords || []).filter((w) => typeof w === 'string' && dictTwo.has(w)) : [];
  const localThree = dictThree ? (local.threeLetterWords || []).filter((w) => typeof w === 'string' && dictThree.has(w)) : [];
  const twoSet = new Set([...(server.twoLetterWords || []), ...localTwo]);
  const threeSet = new Set([...(server.threeLetterWords || []), ...localThree]);
  st.twoLetterWords = [...twoSet].sort();
  st.threeLetterWords = [...threeSet].sort();
  st.uniqueTwoLetter = twoSet.size;
  st.uniqueThreeLetter = threeSet.size;
  if (localWords) {
    const uniqSet = new Set([...(server.uniqueWordsList || []), ...(local.uniqueWordsList || []).filter((w) => typeof w === 'string' && localWords.has(w))]);
    st.uniqueWordsList = [...uniqSet].sort();
    st.uniqueWords = uniqSet.size;
  } else {
    // Fail closed: the local unique-words list is dropped entirely
    // until the bundled dictionary loads. Kick off that load (once
    // per session) when there are local words to filter; its
    // resolution rebuilds the stats.
    if ((local.uniqueWordsList || []).length && typeof ensureLocalWords === 'function') ensureLocalWords().then(() => { try { if (typeof refreshOfflineTotals === 'function') refreshOfflineTotals(); } catch {} }).catch(() => {});
    st.uniqueWordsList = [...(server.uniqueWordsList || [])].sort();
    st.uniqueWords = server.uniqueWords || 0;
  }
  // v295: 50+/100+ word lists — server + local-unsynced plays,
  // one entry per qualifying play (the counts count plays). Union
  // by (word, gameId, moveIndex) so the same word in two games
  // keeps both entries, while an exact duplicate collapses.
  // v298: the key also carries `n` — a DUELLO 6-tile play earns
  // 2 bingos, so its two bingo entries share word/gameId/
  // moveIndex and differ only by n; without it the merge would
  // collapse the pair and the list would run one short of the
  // count. 50/100/ten-letter entries carry no `n`, so their keys
  // are unchanged (n defaults to 0).
  // v300: the merged lists sort by score, highest first
  // (alphabetical tie-break) — the merge must not re-alphabetize
  // what the server and local builders already sorted.
  const mergeWordEntries = (a, b) => {
    const seen = new Set(); const out = [];
    for (const w of [...(a || []), ...(b || [])]) {
      if (!w || typeof w.word !== 'string') continue;
      const k = w.word + '|' + (w.gameId || '') + '|' + (w.moveIndex || '') + '|' + (w.n || 0);
      if (seen.has(k)) continue; seen.add(k); out.push(w);
    }
    return out.sort((x, y) => (y.score || 0) - (x.score || 0) || x.word.localeCompare(y.word));
  };
  st.wordsOver50List = mergeWordEntries(server.wordsOver50List, local.wordsOver50List);
  st.wordsOver100List = mergeWordEntries(server.wordsOver100List, local.wordsOver100List);
  // v298: the bingo list merges the same way — one entry per
  // bingo earned, so the merged list length still equals the
  // merged bingo count.
  st.bingosList = mergeWordEntries(server.bingosList, local.bingosList);
  // v292: chart series merge — server + local-unsynced points,
  // oldest first. gameScore is server-only (local carries none —
  // its average keeps the server value); wordScore/optimalPct
  // union the local points the same way the averages union the
  // local moves. puzzleScore is server-only (no local puzzles).
  // A synced game leaves the outbox, so server and local never
  // hold the same game — the exact-(t,v) dedupe is belt and
  // braces against a double-counted point.
  const mergeSeries = (a, b) => {
    const seen = new Set(); const out = [];
    for (const p of [...(a || []), ...(b || [])]) {
      if (!Array.isArray(p) || typeof p[0] !== 'number' || typeof p[1] !== 'number') continue;
      const k = p[0] + ':' + p[1];
      if (seen.has(k)) continue;
      seen.add(k); out.push(p);
    }
    out.sort((x, y) => x[0] - y[0]);
    return out;
  };
  const srvSeries = server.chartSeries || {}, locSeries = local.chartSeries || {};
  st.chartSeries = {
    gameScore: mergeSeries(srvSeries.gameScore, locSeries.gameScore),
    wordScore: mergeSeries(srvSeries.wordScore, locSeries.wordScore),
    optimalPct: mergeSeries(srvSeries.optimalPct, locSeries.optimalPct),
    puzzleScore: (srvSeries.puzzleScore || []).slice(),
  };
  st.record = `${st.wins}W-${st.losses}L` + (st.draws ? `-${st.draws}D` : '');
  return st;
}

// ---------- Guarded retry for server-rejected offline games (v205, v208, v210) ----------
// A game the server 422s is 'rejected'. v210 (Jeff, Nov 28: "ignore
// the sync issue for the past and start fresh"): a rejection is
// terminal, with ONE forward-looking exception — a game THIS version
// rejected for a TRANSIENT reason retries once a day, in case the
// server has caught up since. The old rescue paths are gone: no
// one-time retry for pre-v205 records with no metadata, no rescue
// on a version bump, and no v209 one-time re-flip (removed from
// refreshOfflineTotals below) — those are what kept resurrecting
// SALUTE and the other old 422s on every new version, and what let
// their deltas inflate the displayed Elo above the server's
// best-ever. A deterministic rejection never retries on its own
// (v209 removed the manual retry UI: sync is silent now — the drain
// and the daily transient retry are the only retry paths, and the
// user never sees any of them).
// v208 (SALUTE): the old 2-attempt cap is gone for transient
// reasons — Jeff's Nov 25 99-point Doppelgänger game burned both
// attempts on version bumps, hit the cap, and vanished from stats
// entirely. Transient rejections now retry once a day, uncapped;
// the strict server replay is untouched: a game that is genuinely
// invalid fails again and stays rejected.
const REJECT_RETRY_TRANSIENT_MS = 24 * 60 * 60 * 1000;
function isTransientRejectReason(reason) {
  const r = String(reason || '');
  return /not in the legal move list|no legal move|not the best move|Invalid .* play|Replay failed/i.test(r);
}
function isRejectRetryEligible(rec) {
  if (!rec || rec.status !== 'rejected') return false;
  if (rec.rejectAppVersion !== APP_VERSION) return false; // v210: rejected by an older version (or with no metadata): the past is terminal — never retried
  if (isTransientRejectReason(rec.rejectReason) && rec.rejectedAt && (Date.now() - new Date(rec.rejectedAt).getTime() > REJECT_RETRY_TRANSIENT_MS)) return true; // transient, this version, over a day old: once a day, no cap (v208)
  return false; // deterministic rejection under the current version: no auto-retry
}

// ---------- IndexedDB outbox (localStorage fallback) ----------
// Database 'duello-offline', one store 'games' keyed by offlineId.
// Value: {offlineId, status:'active'|'finished'|'rejected', game, plays,
// playerEloAtStart, eloDelta, startedAt, finishedAt, botType, botElo}.
// If IndexedDB is unavailable, the same records live in localStorage
// under 'duello_offline_games' (best effort, same shape).
let offlineDbPromise = null, offlineUseLocalStorage = false;
function offlineDb() {
  if (offlineUseLocalStorage) return Promise.resolve(null);
  if (typeof indexedDB === 'undefined') { offlineUseLocalStorage = true; return Promise.resolve(null); }
  if (!offlineDbPromise) {
    offlineDbPromise = new Promise((resolve) => {
      let req;
      try { req = indexedDB.open('duello-offline', 2); }
      catch { offlineUseLocalStorage = true; resolve(null); return; }
      req.onupgradeneeded = (e) => { const db = e.target.result; try { if (!db.objectStoreNames.contains('games')) db.createObjectStore('games', { keyPath: 'offlineId' }); } catch {} try { if (!db.objectStoreNames.contains('dict')) db.createObjectStore('dict', { keyPath: 'key' }); } catch {} };
      req.onsuccess = (e) => resolve(e.target.result);
      req.onerror = () => { offlineUseLocalStorage = true; resolve(null); };
      req.onblocked = () => { offlineUseLocalStorage = true; resolve(null); };
    });
  }
  return offlineDbPromise;
}
function offlineIdbOp(mode, fn) {
  return offlineDb().then((db) => {
    if (!db) return null;
    return new Promise((resolve, reject) => {
      let tx;
      try { tx = db.transaction('games', mode); } catch (e) { reject(e); return; }
      let req;
      try { req = fn(tx.objectStore('games')); } catch (e) { reject(e); return; }
      req.onsuccess = (e) => resolve(e.target.result);
      req.onerror = () => reject(req.error || new Error('IndexedDB error'));
    });
  });
}
function offlineLsGetAll() {
  try { const raw = storeGet('duello_offline_games'); const obj = raw ? JSON.parse(raw) : {}; return Object.values(obj); } catch { return []; }
}
function offlineLsPut(rec) {
  try { const raw = storeGet('duello_offline_games'); const obj = raw ? JSON.parse(raw) : {}; obj[rec.offlineId] = rec; storeSet('duello_offline_games', JSON.stringify(obj)); } catch {}
}
function offlineLsDel(id) {
  try { const raw = storeGet('duello_offline_games'); const obj = raw ? JSON.parse(raw) : {}; delete obj[id]; storeSet('duello_offline_games', JSON.stringify(obj)); } catch {}
}
async function offlineStorePut(rec) {
  let done = false;
  try {
    const db = await offlineDb();
    if (db) { await offlineIdbOp('readwrite', (s) => s.put(rec)); done = true; }
  } catch {}
  if (!done) offlineLsPut(rec);
}
async function offlineStoreGetAll() {
  let idb = [];
  try {
    const db = await offlineDb();
    if (db) idb = (await offlineIdbOp('readonly', (s) => s.getAll())) || [];
  } catch {}
  const ls = offlineLsGetAll();
  const seen = new Set(idb.map((r) => r.offlineId));
  return [...idb, ...ls.filter((r) => !seen.has(r.offlineId))];
}
async function offlineStoreDel(id) {
  try {
    const db = await offlineDb();
    if (db) await offlineIdbOp('readwrite', (s) => s.delete(id));
  } catch {}
  offlineLsDel(id);
}
// v295: the last-fetched CURRENT dictionary, persisted so genuine
// offline play uses it instead of the possibly-stale bundled copy.
// Separate object store ('dict', key 'current') — never the 'games'
// store, so the sync drain can never mistake it for a game record.
// localStorage fallback mirrors the offline-games pattern.
function dictIdbOp(mode, fn) {
  return offlineDb().then((db) => {
    if (!db) return null;
    return new Promise((resolve, reject) => {
      let tx;
      try { tx = db.transaction('dict', mode); } catch (e) { reject(e); return; }
      let req;
      try { req = fn(tx.objectStore('dict')); } catch (e) { reject(e); return; }
      req.onsuccess = (e) => resolve(e.target.result);
      req.onerror = () => reject(req.error || new Error('IndexedDB error'));
    });
  });
}
async function dictStorePut(text) {
  try {
    const db = await offlineDb();
    if (db) { await dictIdbOp('readwrite', (s) => s.put({ key: 'current', text, savedAt: Date.now() })); return; }
  } catch {}
  try { storeSet('duello_current_words', text); } catch {}
}
async function dictStoreGet() {
  try {
    const db = await offlineDb();
    if (db) { const rec = await dictIdbOp('readonly', (s) => s.get('current')); if (rec && typeof rec.text === 'string' && rec.text) return rec.text; }
  } catch {}
  try { const t = storeGet('duello_current_words'); if (t) return t; } catch {}
  return null;
}
async function refreshOfflineTotals() {
  let recs = [];
  try { recs = await offlineStoreGetAll(); } catch { recs = []; }
  // v168: one-time retry of games the server rejected before the rack
  // check went order-insensitive. Shuffle / rack drag-reorder between
  // moves 422'd those games, and the drain marked them 'rejected' so
  // they never retried — the missing Doppelgänger games. Flip them
  // back to 'finished' once; the drain below re-syncs them, and a
  // game that is genuinely invalid is rejected again and stays
  // rejected (the flag stops a second flip).
  let flippedAny = false;
  try {
    if (!storeGet('duello_rejected_retry_v168')) {
      const rejected = recs.filter((r) => r.status === 'rejected');
      for (const r of rejected) { r.status = 'finished'; try { await offlineStorePut(r); } catch {} }
      storeSet('duello_rejected_retry_v168', '1');
      flippedAny = rejected.length > 0;
    }
  } catch {}
  // v205: guarded retry of games the server rejected (see
  // isRejectRetryEligible above). The flip stamps the current
  // version so the same version never flips the same record twice;
  // the drain stamps rejectCount/rejectedAt if it 422s again.
  let flipped205 = false;
  // v210: the v209 one-time re-flip is REMOVED, not replaced.
  // Jeff (Nov 28): "ignore the sync issue for the past and start
  // fresh" — the old 422s (SALUTE and the rest) are terminal and
  // must never be re-sent, so there is no v210 re-flip flag and the
  // v209 flag is never read again. A device that skipped v209
  // simply keeps its rejected records rejected.
  try {
    const rejected = recs.filter((r) => r.status === 'rejected' && isRejectRetryEligible(r));
    for (const r of rejected) {
      r.status = 'finished';
      r.rejectAppVersion = APP_VERSION;
      try { await offlineStorePut(r); } catch {}
      flipped205 = true;
    }
  } catch {}
  const finished = recs.filter((r) => r.status === 'finished');
  pendingGamesCount = finished.length;
  pendingEloSum = finished.reduce((s, r) => s + (r.eloDelta || 0), 0);
  outboxMayBeNonEmpty = finished.length > 0;
  // The flip above runs before the flag is set here, so schedule the
  // retry drain now that the outbox is known non-empty.
  if (flippedAny || flipped205) { try { scheduleDrain(); } catch {} }
  // v210 (Jeff, Nov 28: "ignore the sync issue for the past and
  // start fresh"): the local stats merge keeps FINISHED (pending)
  // records only — NEVER rejected ones. v208 kept rejected records
  // in the merge so a real 99-point game would not vanish, but that
  // is exactly what made SALUTE flash in Best Word for a second and
  // then vanish when the server refresh landed, and what let
  // rejected deltas inflate the displayed Elo above best-ever.
  // A rejected game is terminal: it counts for nothing. v209's
  // rule stands for Game History, where rejected + finished records
  // both render as ordinary games (no sync state anywhere).
  rejectedOutboxRecs = recs.filter((r) => r.status === 'rejected');
  pendingOutboxRecs = recs.filter((r) => r.status === 'finished');
  try {
    const mergeable = recs.filter((r) => r.status === 'finished');
    localProfileStats = localScopeStats(mergeable);
  } catch { localProfileStats = null; }
  // The profile count line updates with the totals (renderStatsList
  // no-ops when no profile is loaded).
  try { renderStatsList(); } catch {}
  return { pendingGamesCount, pendingEloSum };
}

// The record for the current offline game, in the persisted shape.
// The board is stored plain (no __premiums — structured clone/JSON drops
// custom array props); premiums travel in their own field and are
// re-attached on load. The bot rack rides along here (local persistence
// only); the sync payload carries botRackCount instead.
function offlineRecord() {
  if (!game || !game.offline || !offlineMeta) return null;
  const g = { ...game };
  g.board = game.board.map((row) => row.slice());
  g.botRack = offlineBotRack.slice();
  return {
    offlineId: offlineMeta.offlineId,
    status: game.status === 'finished' ? 'finished' : 'active',
    game: g,
    plays: offlinePlays.map((p) => ({ side: p.side, rack: p.rack.slice(), placements: p.placements.map((q) => ({ row: q.row, col: q.col, letter: q.letter })) })),
    playerEloAtStart: offlineMeta.playerEloAtStart,
    eloDelta: offlineMeta.eloDelta != null ? offlineMeta.eloDelta : null,
    startedAt: offlineMeta.startedAt,
    finishedAt: offlineMeta.finishedAt || null,
    botType: game.botType,
    botElo: offlineMeta.botElo,
  };
}
async function persistOfflineGame() {
  const rec = offlineRecord();
  if (!rec) return;
  try { await offlineStorePut(rec); } catch {}
  if (rec.status === 'finished') outboxMayBeNonEmpty = true;
}

// ---------- Solver worker ----------
// The worker owns the dictionary + solver index; the main thread owns the
// UI and the game state. If the worker cannot be built, the same engine
// runs synchronously on the main thread during the bot think.
function ensureSolverWorker() {
  if (solverWorker) return solverWorker;
  if (typeof Worker === 'undefined') return null;
  try {
    const w = new Worker('engine-worker.js');
    w.onmessage = (e) => {
      const d = (e && e.data) || {};
      if (d.type === 'ready') { solverWorkerReady = true; return; }
      if (d.type === 'solved' && d.requestId != null) {
        const p = solverPending.get(d.requestId);
        if (p) { solverPending.delete(d.requestId); p(d.moves || []); }
      }
    };
    w.onerror = () => { solverWorker = null; solverWorkerReady = false; };
    solverWorker = w;
    if (localWords) { try { w.postMessage({ type: 'init', words: [...localWords] }); } catch {} }
    return w;
  } catch { solverWorker = null; return null; }
}
function solveMovesLocal(board, rack, isFirst, wantAll) {
  if (!localEngine) return [];
  if (!board.__premiums) board.__premiums = (game && game.premiums) || {};
  try { return localEngine.findMoves(board, rack, isFirst, !!wantAll) || []; } catch { return []; }
}
function solveMoves(board, rack, isFirst, wantAll) {
  const w = ensureSolverWorker();
  if (w && solverWorkerReady) {
    return new Promise((resolve) => {
      const id = ++solverSeq;
      const to = setTimeout(() => {
        if (solverPending.has(id)) { solverPending.delete(id); resolve(solveMovesLocal(board, rack, isFirst, wantAll)); }
      }, 10000);
      solverPending.set(id, (moves) => { clearTimeout(to); resolve(moves); });
      try {
        // Structured clone drops custom props on arrays, so premiums
        // travel separately and the board is sent plain.
        w.postMessage({ type: 'solve', requestId: id, board: board.map((row) => row.slice()), rack: rack.slice(), isFirst: !!isFirst, premiums: board.__premiums || (game && game.premiums) || {}, wantAll: !!wantAll });
      } catch { solverPending.delete(id); clearTimeout(to); resolve(solveMovesLocal(board, rack, isFirst, wantAll)); }
    });
  }
  return Promise.resolve(solveMovesLocal(board, rack, isFirst, wantAll));
}

// v277: apply the local optimal determination to a game object —
// the same two places the server's deferred scan patches (the
// moves[side] last entry + lastHuman/lastBot). Returns true when
// the tag was (re-)asserted. Score-based only: the move counts as
// optimal when its points equal the best achievable score, so a
// different word/placement that ties the best still gets the tag —
// never an identity check against the solver's chosen move.
function applyLocalOptimalToGame(g) {
  if (!localOptimal || !g || g.id !== localOptimal.gameId) return false;
  if (Date.now() - localOptimal.at > 30000) { localOptimal = null; return false; }
  if (localOptimal.bestScore == null) return false;
  const l = g.lastHuman;
  if (!l || l.passed) return false;
  // Identify this move: tap-time word+score when known, else the
  // reply having replaced the pre-tap lastHuman object.
  if (localOptimal.word != null) {
    if (l.word !== localOptimal.word || l.points !== localOptimal.score) return false;
  } else if (l === localOptimal.prevLast) {
    return false; // reply has not landed yet — lastHuman is still the previous move
  }
  if (l.points !== localOptimal.bestScore) { localOptimal = null; return false; } // locally not optimal — nothing to show; the server's value stands
  let changed = false;
  if (!l.isOptimal) { l.isOptimal = true; changed = true; }
  const mv = g.moves && g.moves.human && g.moves.human.length ? g.moves.human[g.moves.human.length - 1] : null;
  if (mv && mv.score === l.points && (localOptimal.word == null || mv.mainWord === localOptimal.word) && !mv.isOptimal) { mv.isOptimal = true; changed = true; }
  return changed;
}

// ---------- Offline game construction ----------
// Mirrors server newGame, in serializeGame shape (board plain 2D,
// premiums, humanRack, botRackCount, scores, clocks, turn, botThink*,
// status, reason, last*, eloDelta*/eloAfter*, isFirst, player) plus the
// local-only moves lists the stat payload needs. The real bot rack lives
// in offlineBotRack, never in the synced state.
function buildOfflineGame(botType) {
  const startElo = localElo();
  // Competitive's bot Elo IS the player's Elo at creation — the sync
  // endpoint requires botElo === playerEloAtStart for competitive, and
  // exactly 3000 for Fishstick, so both come from one value each.
  const botElo = botType === 'fishstick' ? 3000 : startElo;
  const premiums = localEngine.makePremiums();
  const board = localEngine.emptyBoard();
  board.__premiums = premiums;
  const humanRack = localEngine.drawRack();
  const botRack = localEngine.drawRack();
  const offlineId = (typeof crypto !== 'undefined' && crypto.randomUUID) ? crypto.randomUUID() : ('off-' + Math.random().toString(16).slice(2) + Date.now().toString(16));
  const turn = Math.random() < 0.5 ? 'human' : 'bot';
  offlineBotRack = botRack;
  offlinePlays = [];
  offlineMeta = { offlineId, playerEloAtStart: startElo, startedAt: new Date().toISOString(), finishedAt: null, eloDelta: null, botType, botElo };
  game = {
    id: 'offline-' + offlineId, offline: true, botType, botElo,
    premiums, board, humanRack, botRackCount: botRack.length,
    scores: { human: 0, bot: 0 },
    clocks: { human: 240000, bot: 240000, turn, turnStartedAt: Date.now() },
    botThinkUntil: null, botThinkRemainingMs: null, botThinkMs: null,
    status: 'active', reason: null, winner: null,
    started: false,
    consecutivePasses: 0, consecutiveNoMoves: 0,
    moves: { human: [], bot: [] },
    // Chronological replay log (v123): the same moveLog the server
    // keeps — it travels with the game in the offline sync payload,
    // so a synced offline game replays too.
    moveLog: [],
    lastCells: [], lastPlacedCells: [], lastWord: null, lastScore: null, lastBy: null,
    lastHuman: null, lastBot: null,
    eloDeltaHuman: null, eloDeltaBot: null, eloAfterHuman: null, eloAfterBot: null,
    isFirst: true,
    player: { firstName: me.firstName, username: me.username, elo: startElo },
  };
  // No bot think armed here (v109): the think must run AFTER the 5s
  // countdown, not during it. Arming it at creation let it elapse
  // under the countdown, so Fishstick played the instant the countdown
  // ended. endCountdown arms it (startLocalBotTurn) when the countdown
  // completes — the local mirror of the server's /start re-arm.
  return game;
}
async function startOfflineGame(botType) {
  try {
    // The game screen opens at once (v112): the dictionary keeps
    // loading in the background and is only needed for the first
    // validation / bot think, both after the 5s countdown. Building
    // the game needs only the board/rack helpers, which run on a
    // wordless engine until the real one lands.
    try { ensureLocalWords(); } catch {}
    if (!localEngine) { try { localEngine = DuelloEngine.createEngine(new Set()); } catch {} }
    if (!localEngine) throw new Error('dictionary');
    // v113: on a cold launch the boot /api/me may still be hanging when
    // the tap lands, so me is not set yet — take the persisted user
    // first instead of awaiting a network call that is doomed offline.
    // Only fall back to the network when there is no persisted user.
    if (!me) {
      const stored = loadPersistedMe();
      if (stored) me = stored;
      else { try { await loadMe(); } catch {} }
    }
    if (!me) throw new Error('nouser');
    buildOfflineGame(botType);
    clearByoyomi(); byoyomiEnding = false; byoyomiLastSide = null; // v157: a new game starts with no countdown (v259: the ending guard and last side reset too).
    persistOfflineGame();
    enterGameScreen();
    return true;
  } catch (err) {
    showOfflineUnavailable(err);
    return false;
  }
}
function showOfflineUnavailable(err) {
  // Never fail silently: the bot screen says why offline play is not
  // available right now, in plain words.
  let msg = 'Offline play is not available right now — connect once and try again.';
  if (err && err.message === 'dictionary') msg = 'Offline play needs the dictionary — connect once to download it, then try again.';
  else if (err && err.message === 'nouser') msg = 'Offline play needs your profile — sign in once while online, then try again.';
  else if (err && err.message) msg = 'Offline play is not available right now (' + String(err.message).slice(0, 80) + ') — connect once and try again.';
  try {
    let el = $('offlineMsg');
    if (!el) {
      el = document.createElement('div');
      el.id = 'offlineMsg';
      el.className = 'offline-msg';
      el.style.textAlign = 'center';
      el.style.padding = '12px 20px';
      el.style.color = '#ffd166';
      const screen = $('botScreen');
      if (screen) screen.appendChild(el);
    }
    el.textContent = msg;
    el.classList.remove('hidden');
  } catch {}
  try { show('botScreen'); } catch {}
}

// ---------- Local clock / turn engine (mirrors the server) ----------
// The display math in tickClocks is unchanged: clocks derive from
// gameFetchAt + game.clocks. Settling folds the elapsed turn time into
// the stored clocks and restarts the timer — the same shape as the
// server's settleClock, using the client's tap-time elapsed.
function settleLocalClock() {
  if (!game || game.status !== 'active') return;
  const now = Date.now();
  const elapsed = Math.max(0, now - gameFetchAt);
  if (game.clocks.turn === 'human') game.clocks.human = Math.max(0, game.clocks.human - elapsed);
  else game.clocks.bot = Math.max(0, game.clocks.bot - elapsed);
  game.clocks.turnStartedAt = now; gameFetchAt = now;
}
function startLocalBotTurn() {
  game.clocks.turn = 'bot'; game.clocks.turnStartedAt = Date.now(); gameFetchAt = Date.now();
  game.botThinkMs = botThinkMsForLocal();
  game.botThinkUntil = Date.now() + game.botThinkMs;
  // v182: Doppelgänger shot-clock skip — 1 in 6 moves he lets the 9s
  // run out without playing (random per move, not a sequence). The
  // roll happens once per turn, here; the flag stays set for the whole
  // turn because the watchdog re-invokes the turn while the countdown
  // runs, and every invocation must still skip (see runLocalBotTurnInner).
  const botHasShotClock = game.clocks.human <= 0 && game.clocks.bot > 0;
  game.botShotClockSkip = game.botType === 'competitive' && botHasShotClock && Math.random() < 1 / 6;
  // v239: the skip's 9s runoff (runLocalBotTurnInner) drains once
  // per skip turn.
  game.botShotClockSkipDrained = false;
}
// v239: the bot's think time in shot-clock mode (human clock at 0, bot
// still has time, Fishstick/Doppelgänger). First bot move after the
// human runs out of time: 3s think, then the remaining 6s runs off.
// Every move after: 1s think, then the remaining 8s runs off — the
// bot plays super fast and the human's shot clock ticks down at
// animation runoff speed. Outside shot-clock mode the old rule
// stands: 5s normally, 2s once the human clock is at 0. Shared by
// startLocalBotTurn and the relaunch resume (maybeResumeOfflineGame).
function botThinkMsForLocal() {
  const botHasShotClock = game.clocks.human <= 0 && game.clocks.bot > 0;
  if (botHasShotClock && (game.botType === 'fishstick' || game.botType === 'competitive')) {
    return (game.shotClockBotMoves || 0) === 0 ? 3000 : 1000;
  }
  return game.clocks.human <= 0 ? 2000 : 5000;
}
function stepLocalBotClock() {
  if (game.clocks.bot > 0) game.clocks.bot = Math.floor((game.clocks.bot - 1) / 20000) * 20000;
  else game.clocks.bot = 0;
}
function winnerByScore() {
  return game.scores.human > game.scores.bot ? 'human' : game.scores.bot > game.scores.human ? 'bot' : 'draw';
}
// Mirrors server applyMove + updateStatsForMove: board, in-place rack
// refill (unplayed tiles never move), score, last play, and the moves
// entry the stat payload and the sync replay read.
function applyLocalMove(side, move, bestScore) {
  const isHuman = side === 'human';
  for (const p of move.placements) game.board[p.row][p.col] = p.letter;
  const applyRack = (rack) => {
    const usedIndices = [];
    const remaining = rack.slice();
    // v212 (item 8): use the played tile's own rack slot when the
    // placement carries it — indexOf by letter grabs the FIRST twin,
    // so with a duplicated letter the wrong slot went blank and the
    // refill landed on the twin's slot instead. Fall back to indexOf
    // when the index is missing or does not hold the letter.
    for (const p of move.placements) { let idx = -1; if (Number.isInteger(p.rackIndex) && p.rackIndex >= 0 && p.rackIndex < rack.length && remaining[p.rackIndex] === p.letter) idx = p.rackIndex; else idx = remaining.indexOf(p.letter); if (idx >= 0) { usedIndices.push(idx); remaining[idx] = null; } }
    return localEngine.refillRack(rack, usedIndices);
  };
  if (isHuman) game.humanRack = applyRack(game.humanRack);
  else { offlineBotRack = applyRack(offlineBotRack); game.botRackCount = offlineBotRack.length; }
  game.scores[side] += move.score;
  game.lastCells = move.highlightCells;
  // v250 (Jeff, Dec 4, 2026): the live white highlight covers ONLY the
  // tiles this move placed (move.placements) — NOT the whole word span
  // (highlightCells includes reused tiles from earlier plays). The
  // review already scopes its white border to placements; the live
  // game now matches. lastCells keeps the full span so the point
  // bubble still anchors on the word's last tile.
  game.lastPlacedCells = (move.placements || []).map((p) => [p.row, p.col]);
  game.lastWord = move.mainWord; game.lastScore = move.score; game.lastBy = side;
  const allWords = (move.words || []).map((w) => w.word);
  // v273 (Jeff, Dec 9, 2026): the live last-play line shows the
  // optimal tag too, so isOptimal rides on the last-move object —
  // same flag the moves list carries (bestScore is in scope here
  // for both human and bot local moves).
  const isOptimal = bestScore !== null && bestScore !== undefined && move.score === bestScore;
  if (isHuman) game.lastHuman = { word: move.mainWord, points: move.score, bonus: move.bonus, isDuello: move.isDuello, bingo: move.bingo, isOptimal, words: allWords };
  else game.lastBot = { word: move.mainWord, points: move.score, bonus: move.bonus, isDuello: move.isDuello, bingo: move.bingo, isOptimal, words: allWords };
  game.moves[side].push({ words: (move.words || []).map((w) => ({ word: w.word, score: w.score })), score: move.score, isOptimal, mainWord: move.mainWord, bingo: !!move.bingo });
  // Chronological replay log (v123): the placements rebuild the
  // board at any step. clocks (v126): the remaining time on each
  // clock right after this move, so the replay can tick the clocks
  // back to when the move was played. For a human move settleLocalClock
  // already ran, so these are settled; for a bot move the caller
  // re-stamps them after stepLocalBotClock (the 20s step-down).
  // v259 (item 1): the shot clock's remaining seconds at the moment
  // this move was played, pre-reset — recorded when the mover IS the
  // countdown player (byoyomiSide === side). This runs BEFORE the
  // caller's resetByoyomi (doLocalPlay / runLocalBotTurn), so
  // byoyomiEndsAt is still the live deadline. The review shows this
  // value on the mover's side at this step; moves made with no shot
  // clock carry no field.
  const _byo = (byoyomiSide === side) ? Math.max(1, Math.ceil((byoyomiEndsAt - Date.now()) / 1000)) : null;
  const _entry = { side, placements: (move.placements || []).map((p) => ({ row: p.row, col: p.col, letter: p.letter })), words: (move.words || []).map((w) => ({ word: w.word, score: w.score })), score: move.score, mainWord: move.mainWord, clocks: { human: game.clocks.human, bot: game.clocks.bot } };
  if (_byo != null) _entry.byoyomi = _byo;
  (game.moveLog = game.moveLog || []).push(_entry);
  game.consecutivePasses = 0; game.consecutiveNoMoves = 0;
  game.isFirst = localEngine.boardIsEmpty(game.board);
}
function finishLocalIfNeeded() {
  if (!game || game.status !== 'active') return false;
  if (game._pendingNoMovesEnd) { delete game._pendingNoMovesEnd; endLocalGame('No possible moves', winnerByScore()); return true; }
  if (game.clocks.human <= 0 && game.clocks.bot <= 0) { endLocalGame('Final score', winnerByScore()); return true; }
  return false;
}
function endLocalGame(reason, winnerSide) {
  // v203: cancel any live drag FIRST — renderGame() below returns
  // early while a drag is live (it must not rebuild the board under
  // a captured tile), so without this the end never rendered: the
  // game sat 'finished' while the screen still showed a playable
  // board, and Play kept applying moves to it (Jeff, Nov 27 — shot
  // clock expired mid-drag, game glitched, had to forfeit). The
  // human-clock-0 branch in tickClocks already does this.
  cleanupStuckDrag();
  game.status = 'finished'; game.reason = reason; game.winner = winnerSide;
  const actual = winnerSide === 'human' ? 1 : winnerSide === 'bot' ? 0 : 0.5;
  // The delta is computed from the Elo at game start (playerEloAtStart),
  // never recomputed from a later Elo — same rule the sync endpoint
  // enforces server-side. v199: Fishstick moves nobody's Elo, so
  // its delta is 0 whatever the result (a draw at 3000 used to
  // gain ~16). The game still syncs (history/stats), it just
  // carries no Elo.
  const delta = offlineMeta.botType === 'fishstick' ? 0 : localEngine.eloDelta(offlineMeta.playerEloAtStart, game.botElo, actual);
  game.eloDeltaHuman = delta; game.eloDeltaBot = -delta;
  game.eloAfterHuman = offlineMeta.playerEloAtStart + delta;
  game.eloAfterBot = game.botElo - delta;
  game.botElo = game.eloAfterBot;
  game.offlinePending = true;
  game.stats = localEngine.gameStatsPayload(game, false);
  offlineMeta.eloDelta = delta; offlineMeta.finishedAt = new Date().toISOString();
  pendingEloSum += delta;
  outboxMayBeNonEmpty = true;
  persistOfflineGame().then(() => refreshOfflineTotals()).catch(() => {});
  // Sync the finished game promptly when online (v116): bot games are
  // always native now, so the server only learns the result through
  // the outbox. drainOutbox bails safely when offline, so this is a
  // no-op there and the 'online' event still drains it later.
  try { scheduleDrain(); } catch {}
  renderGame();
}
async function doLocalPlay() {
  // v203: a finished game takes no plays — after a mid-drag end the
  // screen used to keep showing a live board (renderGame bailed on
  // the live drag) and Play applied the pending word to the finished
  // game. The button is hidden/disabled by the end render now, and
  // this guard is the backstop.
  if (!game || game.status !== 'active') { queuedPlayFired = false; return; }
  // The dictionary may still be loading behind the countdown (v112):
  // wait for it here — validation cannot run without it — instead of
  // failing the play.
  if (!localWords) { try { await ensureLocalWords(); } catch {} }
  if (!localEngine || !localWords) { $('status').textContent = 'Offline play needs the dictionary — connect once to download it.'; queuedPlayFired = false; return; }
  playInFlight = true;
  try {
    const placements = pending.map((p) => ({ row: p.row, col: p.col, letter: p.letter, rackIndex: p.rackIndex }));
    const rackBefore = game.humanRack.slice();
    const preBoard = game.board.map((row) => row.slice());
    preBoard.__premiums = game.premiums;
    const isFirst = game.isFirst;
    // Local validatePlay is authoritative offline — not the status-line
    // mirror, and no server call.
    const v = localEngine.validatePlay(game.board, game.humanRack, placements, game.premiums, isFirst);
    if (!v.valid) {
      $('status').textContent = (v.invalidWords && v.invalidWords.length) ? invalidWordsStatus(v.invalidWords) : sentence(String(v.error || 'Invalid play').slice(0, 48));
      queuedPlayFired = false; // v252: an invalid queued move never buzzes.
      // v237: clear playInFlight BEFORE the failure render. renderGame
      // derives yourTurn from !playInFlight, so rendering while the
      // flag is still set leaves Recall disabled with the invalid
      // tiles still on the board (Jeff, Dec 3, 2026: a queued word
      // invalidated by an adjacent opponent letter left Recall
      // unclickable). The finally below re-assigns false; this just
      // moves it ahead of the render so Recall re-enables at once.
      playInFlight = false;
      renderGame();
      return;
    }
    // v286 (Jeff, Dec 11, 2026): the deck repopulates INSTANTLY —
    // do not await the best-move scan before applying the move. The
    // scan (worker, or a synchronous local fallback) used to sit
    // between the tap and applyLocalMove/renderGame, so the rack
    // sat un-refilled for its whole duration. Start it after the
    // render instead and patch the isOptimal flags when it lands,
    // the same deferred shape the server play path uses.
    const moveIndex = game.moves.human.length;
    const gameAtTap = game;
    settleLocalClock();
    offlinePlays.push({ side: 'human', rack: rackBefore, placements: placements.map((p) => ({ row: p.row, col: p.col, letter: p.letter })) });
    // v332: the primed answer (turnOptimalFor) is read BEFORE the move
    // applies — applyLocalMove refills the rack, so the prime's
    // fingerprint (pre-move board + rack) only matches until then.
    // When the turn's scan has landed, the "optimal move!" tag rides
    // on the move at once; otherwise the deferred scan below patches
    // it when it lands, as before.
    const primedBest = turnOptimalFor(game);
    applyLocalMove('human', v, primedBest);
    resetByoyomi('human'); // v157: a move by the countdown player refreshes the 9s.
    pending = []; selectedRack = null;
    if (game.clocks.bot <= 0) { game.clocks.turn = 'human'; game.clocks.turnStartedAt = Date.now(); gameFetchAt = Date.now(); }
    else startLocalBotTurn();
    botTurnTapTime = Date.now();
    persistOfflineGame();
    renderGame();
    // v286 deferred optimal scan (see above): starts after the
    // refill render, patches the move's flag when it lands. Double
    // rAF so even the synchronous local fallback cannot block the
    // paint of the repopulated rack. v332: skipped when the prime
    // already decided the tag above — the scan would only re-render
    // the same answer ~0.5s later.
    if (primedBest == null) requestAnimationFrame(() => requestAnimationFrame(() => {
      solveMoves(preBoard, rackBefore, isFirst, false).then((best) => {
        const bestScore = (best && best.length) ? best[0].score : null;
        if (bestScore === null || v.score !== bestScore) return;
        const entry = gameAtTap.moves && gameAtTap.moves.human[moveIndex];
        if (!entry || entry.mainWord !== v.mainWord || entry.score !== v.score) return;
        entry.isOptimal = true;
        if (gameAtTap.lastHuman && gameAtTap.lastHuman.word === v.mainWord && gameAtTap.lastHuman.points === v.score) gameAtTap.lastHuman.isOptimal = true;
        if (gameAtTap.status === 'finished' && localEngine) gameAtTap.stats = localEngine.gameStatsPayload(gameAtTap, false);
        if (game === gameAtTap) {
          persistOfflineGame();
          renderGame();
          if (game.status === 'finished' && game.stats && !$('statWindow').classList.contains('hidden')) showStatWindow(game.stats);
        }
      }).catch(() => {});
    }));
    // v252: a queued move that processed gives its second buzz here
    // (the turn buzz already fired at the flip).
    if (queuedPlayFired) { queuedPlayFired = false; hapticLight(); }
    if (finishLocalIfNeeded()) return;
    if (game.status === 'active' && game.clocks.turn === 'human') {
      await applyHumanNoMovePassLocal();
      if (finishLocalIfNeeded()) return;
    }
    if (game.status === 'active' && game.clocks.turn === 'bot') beginBotTurn();
  } finally { playInFlight = false; }
}
async function doLocalPass() {
  if (!game || !game.offline || game.status !== 'active' || game.clocks.turn !== 'human') return;
  // No passing in a one-sided stretch (same rule as the server).
  if (game.clocks.human <= 0 || game.clocks.bot <= 0) return;
  settleLocalClock();
  // v154: the runoff starts from the live value (elapsed folded in
  // by the settle above), not the pre-settle stored value — the old
  // start was the turn time so far too high, so the clock jumped up
  // when the animation began.
  const fromHuman = game.clocks.human;
  game.clocks.human = Math.max(0, game.clocks.human - 30000);
  game.consecutivePasses++; game.consecutiveNoMoves = 0;
  game.lastHuman = { word: null, points: 0, passed: true };
  game.lastBy = 'human'; game.lastCells = []; game.lastPlacedCells = [];
  // v245 (Jeff, Dec 4, 2026): a manual pass is a review step too —
  // the review shows it at the time it happened ("passed -30s", red,
  // board unchanged, Optimal still shown). Log it like an auto-pass
  // but with no auto/noMoves flags, so the review can tell them apart.
  (game.moveLog = game.moveLog || []).push({ side: 'human', passed: true, placements: [], clocks: { human: game.clocks.human, bot: game.clocks.bot } });
  if (game.consecutivePasses >= 2) { endLocalGame('Final score', winnerByScore()); return; }
  startLocalBotTurn();
  // v154: start the runoff before the render (see pollBotTurn).
  animateHumanRunoff(fromHuman, game.clocks.human);
  persistOfflineGame(); renderGame();
  if (finishLocalIfNeeded()) return;
  if (game.status === 'active' && game.clocks.turn === 'bot') beginBotTurn();
}
// v138: free exit for an offline bot game with no moves played.
// Nothing is recorded: no Elo delta, no finished record, no sync.
// The active offline record is deleted outright, so the game can
// neither be resumed nor synced later. The caller goes home after.
function doLocalFreeExit() {
  if (!game || !game.offline) return;
  cancelCountdown();
  const id = offlineMeta && offlineMeta.offlineId;
  game = null;
  if (id) { try { offlineStoreDel(id); } catch {} }
  try { refreshOfflineTotals(); } catch {}
}
function doLocalForfeit() {
  if (!game || !game.offline) return;
  // A forfeit during the countdown stops it (v107) — doLocalForfeit is
  // also the local path, so cancel here too, not just in the button.
  cancelCountdown();
  const wasOutOfTime = humanOutOfTime();
  // Exit (out of time): the loss is recorded, but there is no stat
  // window — leave straight to the main menu, like the online path.
  if (wasOutOfTime) statShownGameId = game.id;
  endLocalGame('By forfeit', 'bot');
  if (wasOutOfTime) goHome();
}
function scheduleLocalBotTurn() {
  if (botTimer) clearTimeout(botTimer);
  // v160: the 100ms botWatchdog restarts the bot turn when no poll
  // has run in 7s — a local turn is the offline equivalent of a
  // poll, so stamp it here, or the watchdog re-fires every tick
  // while a turn is running (botTimer is null for the whole run).
  lastBotPollAt = Date.now();
  const delay = game.botThinkUntil ? Math.max(0, game.botThinkUntil - Date.now()) : (game.botThinkMs || 5000);
  botTimer = setTimeout(runLocalBotTurn, delay);
}
// v160: exactly one local bot turn may run at a time. The 100ms
// botWatchdog re-arms a turn whenever botTimer is null, and a turn
// clears botTimer at its start — so while one turn runs (solving,
// or waiting out the shot clock) the watchdog spawns a fresh
// invocation every tick. Without this guard they all wake at the
// same deadline and play the same move in a burst (11 identical
// ROOM plays ended a Fishstick shot-clock game in one burst).
let localBotTurnRunning = false;
async function runLocalBotTurn() {
  botTimer = null;
  if (localBotTurnRunning) return;
  localBotTurnRunning = true;
  try { await runLocalBotTurnInner(); } finally { localBotTurnRunning = false; }
}
async function runLocalBotTurnInner() {
  botTimer = null;
  if (!game || !game.offline || game.status !== 'active' || game.clocks.turn !== 'bot') return;
  // v161: the stored bot clock now is the pre-think value — no settle
  // has run since the turn started. (settleLocalClock resets
  // turnStartedAt, so the turn's elapsed drain cannot be measured
  // off that timestamp; it is measured off the clock itself below.)
  const preThinkBot = game.clocks.bot;
  settleLocalClock();
  if (game.clocks.bot <= 0) {
    game.clocks.turn = 'human'; game.clocks.turnStartedAt = Date.now(); gameFetchAt = Date.now(); game.botThinkUntil = null; game.botThinkMs = null;
    renderGame(); finishLocalIfNeeded(); return;
  }
  // v182: Doppelgänger shot-clock skip — the 1-in-6 roll from
  // startLocalBotTurn. No move, no countdown reset, no turn flip:
  // the tick's byoyomi expiry ends the game (winner by score).
  // The flag is NOT cleared here: the watchdog re-invokes this turn
  // while the countdown runs, and every invocation must skip, or
  // the bot would play before the 9s expires.
  // v239: even when he runs out of time, the full 9s runs off at
  // animation runoff speed — drain the remainder of the 9s window
  // (9s minus the think time already elapsed) off the bot's clock
  // via the animated runoff, once per skip turn (the per-turn flag
  // guards the drain; the watchdog re-invokes this branch).
  if (game.botShotClockSkip) {
    if (!game.botShotClockSkipDrained) {
      game.botShotClockSkipDrained = true;
      const elapsedMs = preThinkBot - Math.max(0, game.clocks.bot);
      const runoffMs = Math.max(0, BYOYOMI_MS - elapsedMs);
      const fromMs = Math.max(0, game.clocks.bot);
      game.clocks.bot = Math.max(0, game.clocks.bot - runoffMs);
      animateClockRunoff(fromMs, game.clocks.bot);
      persistOfflineGame();
    }
    renderGame(); return;
  }
  if (!localWords) { try { await ensureLocalWords(); } catch {} }
  if (!localEngine || !localWords) { $('status').textContent = 'Offline play needs the dictionary — connect once to download it.'; return; }
  const isFirst = game.isFirst;
  let moves = [];
  try { moves = await solveMoves(game.board, offlineBotRack, isFirst, true); } catch { moves = []; }
  if (!game || game.status !== 'active' || game.clocks.turn !== 'bot') return;
  // v154: the solve itself takes wall-clock time (Fishstick's
  // exhaustive search runs seconds on a full board), and the tick
  // kept draining the displayed clock through it — fold that time
  // into the stored clock too, or the display jumps back up to the
  // pre-solve value when the move lands. (The clock glitch Jeff
  // reported: the clock ticked down through the solve, then jumped
  // back up when the runoff started from the stale pre-solve value.)
  settleLocalClock();
  const fromMs = Math.max(0, game.clocks.bot);
  // The clock may have hit 0 during the solve: the bot never moves then.
  if (fromMs <= 0) {
    game.clocks.bot = 0; game.clocks.turn = 'human'; game.clocks.turnStartedAt = Date.now(); gameFetchAt = Date.now(); game.botThinkUntil = null; game.botThinkMs = null;
    renderGame(); finishLocalIfNeeded(); return;
  }
  // v248 (Jeff, Dec 4, 2026): Doppelganger under 9s in shot-clock
  // mode must NOT move — he cannot complete a 9s period. Fast-animate
  // his clock to 0 and end the game. Winner is by score, like every
  // other clock expiry (not a forfeit). The game ends only after the
  // animation lands, so the clock is seen hitting 0.
  // The stored clock is NOT zeroed up front: the tick would end the
  // game early via finishLocalIfNeeded (both clocks read 0) before
  // the animation is seen. Fishstick is unchanged: he plays every
  // period (this guard is Doppelganger-only, and only in shot-clock mode).
  if (byoyomiSide === 'bot' && game.botType === 'competitive' && fromMs < BYOYOMI_MS) {
    game.botThinkUntil = null; game.botThinkMs = null;
    animateClockRunoff(fromMs, 0, () => {
      if (!game || game.status !== 'active') return;
      game.clocks.bot = 0;
      persistOfflineGame();
      endLocalGame('Shot clock expired', winnerByScore());
    });
    renderGame();
    return;
  }
  if (!moves.length) {
    // v225 (Jeff, Dec 1, 2026): no possible moves ends the game at
    // once — no -30s pass, no shot-clock wait — when the human has
    // no move either, or the human's clock is already 0 (the human
    // can never play, so a pass would only burn the bot's clock).
    // Mirrors runBotTurn's branch on the server.
    const humanMoves = await solveMoves(game.board, game.humanRack, isFirst, false).catch(() => []);
    if (!humanMoves.length || game.clocks.human <= 0) {
      game._pendingNoMovesEnd = true;
      persistOfflineGame(); renderGame();
      if (finishLocalIfNeeded()) return;
      return;
    }
    // No-move auto-pass, -30s (mirrors runBotTurn's no-moves branch).
    game.consecutivePasses++; game.consecutiveNoMoves++;
    game.clocks.bot = Math.max(0, game.clocks.bot - 30000);
    game.lastBot = { word: null, points: 0, passed: true, auto: true, noMoves: true };
    game.lastBy = 'bot'; game.lastCells = []; game.lastPlacedCells = [];
    // v222: the bot's no-moves pass is a review step too, same
    // shape as the human's (no plays entry — see the human branch).
    (game.moveLog = game.moveLog || []).push({ side: 'bot', passed: true, auto: true, noMoves: true, placements: [], clocks: { human: game.clocks.human, bot: game.clocks.bot } });
    resetByoyomi('bot'); // v157: an auto-pass is the bot acting — refresh the 9s.
    game.clocks.turn = 'human'; game.clocks.turnStartedAt = Date.now(); gameFetchAt = Date.now(); game.botThinkUntil = null; game.botThinkMs = null;
    // Backstop: the pre-check above already ends the game when the
    // human has no move; consecutiveNoMoves >= 2 covers the same
    // shape if a pass ever lands first.
    if (!humanMoves.length || game.consecutiveNoMoves >= 2) game._pendingNoMovesEnd = true;
    persistOfflineGame(); renderGame();
    if (finishLocalIfNeeded()) return;
    await applyHumanNoMovePassLocal();
    if (finishLocalIfNeeded()) return;
    if (game.status === 'active' && game.clocks.turn === 'bot') beginBotTurn();
    return;
  }
  const bestScore = moves[0].score;
  const move = game.botType === 'fishstick' ? moves[0] : localEngine.pickCompetitiveMove(moves, game.botElo, game.board); // v224: board feeds the branching tie-break (Fishstick still takes moves[0])
  offlinePlays.push({ side: 'bot', rack: offlineBotRack.slice(), placements: move.placements.map((p) => ({ row: p.row, col: p.col, letter: p.letter })) });
  applyLocalMove('bot', move, bestScore);
  // v239: if the bot's move disrupts even one pre-placed tile, the
  // whole pre-placement comes off the board. (This is the local
  // equivalent of the poll/stream conflict resolution.)
  resolvePreplacedConflicts();
  resetByoyomi('bot'); // v157: a move by the countdown player refreshes the 9s.
  // v161: in shot-clock mode Fishstick drains exactly 9s off the
  // clock per move instead of the normal 20s step. v182: Doppelgänger
  // does the same (5s think + the rest of the 9s as runoff).
  // The think + solve already drained E = preThinkBot - fromMs in
  // real time (folded by the settles above), so the animated runoff
  // is the remainder (BYOYOMI_MS - E) — the move lands ~5s after the
  // turn starts (5s think + a fast solve) and the clock still drops
  // 9s total. Measured off the clock itself: settleLocalClock resets
  // turnStartedAt, so a timestamp would read ~0 elapsed and
  // double-count the think.
  // Outside shot-clock mode, the normal 20s step stands.
  if ((game.botType === 'fishstick' || game.botType === 'competitive') && byoyomiSide === 'bot') {
    const elapsedMs = preThinkBot - fromMs;
    const runoffMs = Math.max(0, BYOYOMI_MS - elapsedMs);
    game.clocks.bot = Math.max(0, game.clocks.bot - runoffMs);
    // v239: this bot move used the shot-clock think (3s first, 1s
    // after) — the next bot turn thinks 1s.
    game.shotClockBotMoves = (game.shotClockBotMoves || 0) + 1;
  } else {
    stepLocalBotClock();
  }
  // Re-stamp the clocks on the move just logged (v126): the inline
  // capture in applyLocalMove ran before the step-down, so the
  // bot clock there is up to 20s high (9s in shot-clock mode).
  // After the step-down these are the exact post-move values the
  // replay must show.
  if (game.moveLog && game.moveLog.length) game.moveLog[game.moveLog.length - 1].clocks = { human: game.clocks.human, bot: game.clocks.bot };
  game.botThinkUntil = null; game.botThinkMs = null;
  game.clocks.turn = 'human'; game.clocks.turnStartedAt = Date.now(); gameFetchAt = Date.now();
  // v154: start the runoff before the render (see pollBotTurn) —
  // the render's tick would snap the clock to the stepped value
  // first and the animation would jump it back up to fromMs.
  animateClockRunoff(fromMs, game.clocks.bot);
  persistOfflineGame(); renderGame();
  if (finishLocalIfNeeded()) return;
  await applyHumanNoMovePassLocal();
  if (finishLocalIfNeeded()) return;
  // Human clock at 0: the bot keeps playing — start the next bot turn
  // at once instead of handing the turn to a player who cannot move.
  if (game.status === 'active' && game.clocks.turn === 'human' && game.clocks.human <= 0 && game.clocks.bot > 0) { startLocalBotTurn(); beginBotTurn(); }
}
async function applyHumanNoMovePassLocal() {
  if (!game || !game.offline || game.status !== 'active' || game.clocks.turn !== 'human') return false;
  if (!localEngine) return false;
  const isFirst = game.isFirst;
  const hm = await solveMoves(game.board, game.humanRack, isFirst, false).catch(() => []);
  if (hm.length) return false;
  const bm = await solveMoves(game.board, offlineBotRack, isFirst, false).catch(() => []);
  if (!bm.length || game.clocks.bot <= 0) { game._pendingNoMovesEnd = true; return true; }
  game.clocks.human = Math.max(0, game.clocks.human - 30000);
  game.consecutivePasses++; game.consecutiveNoMoves++;
  game.lastHuman = { word: null, points: 0, passed: true, auto: true, noMoves: true };
  game.lastBy = 'human'; game.lastCells = []; game.lastPlacedCells = [];
  // v222 (Jeff, Dec 1, 2026): the pass is a step in the review log
  // — "no possible moves, -30s", in sequence, with the post-pass
  // clocks (replayClocksAt then rewinds to them exactly). No plays
  // entry: a plays entry with empty placements fails sync
  // validation (replayOfflineSync requires placements), and the
  // server's plays/moveLog alignment counts non-pass moves only.
  (game.moveLog = game.moveLog || []).push({ side: 'human', passed: true, auto: true, noMoves: true, placements: [], clocks: { human: game.clocks.human, bot: game.clocks.bot } });
  startLocalBotTurn();
  persistOfflineGame(); renderGame();
  return false;
}

// ---------- Pause on close / resume on return ----------
// Offline clocks KEEP TICKING when the app is closed (v239, Jeff Dec 3,
// 2026 — this reverses the v107 pause): the elapsed time is folded
// into the clocks on return (resumeOfflineClocks), and 30s or more
// out forfeits the game ("By abandonment."). pauseOfflineClocks
// records when the player left (game.hiddenAt, persisted) and clears
// the bot timer so the bot cannot move while the app is out; it does
// NOT settle the clocks — settling here would freeze them at the hide
// time and the return fold would double-count. The tick's hidden
// early-return (which resets gameFetchAt) is what stops real-time
// drain while hidden; the return fold is the single drain.
function pauseOfflineClocks() {
  if (!game || !game.offline || game.status !== 'active') return;
  // A pending bot think must not fire while the app is closed: the bot
  // would move (and drain its clock) in the background. Cleared here;
  // resumeOfflineClocks re-arms the turn on return.
  if (botTimer) { clearTimeout(botTimer); botTimer = null; }
  // v239: when the player left, for the abandonment clock.
  game.hiddenAt = Date.now();
  // Pause the countdown too (v107): the 5s overlay must not complete
  // while the app is closed. The remaining time is kept and the
  // countdown resumes on return. The clocks have not started yet
  // during a countdown, so there is nothing to settle — settling
  // would wrongly charge the countdown seconds to the clock.
  if (countdownActive) {
    if (countdownInterval) { clearInterval(countdownInterval); countdownInterval = null; }
    if (countdownEndTimer) { clearTimeout(countdownEndTimer); countdownEndTimer = null; }
    countdownPausedRemainingMs = Math.max(0, (countdownTargetMs || Date.now()) - Date.now());
    countdownPaused = true;
  }
  persistOfflineGame();
}
// v283 (Jeff, Dec 11, 2026): abandonment never triggers when the
// player who left is out of time — the same as hitting Exit, the
// bot plays on as normal until its shot clock or clock expires,
// and the game ends by score with normal Elo (not "By
// abandonment."). The clock that counts is the effective one at
// check time: stored minus the absence when it was the human's
// turn, so a clock that hit 0 while away is exempt too. A leaver
// who still has time forfeits exactly as before. Shared by the
// background return and the relaunch resume so they cannot drift.
function absenceReturnPlan(g, elapsed) {
  if (elapsed < 30000) return { kind: 'fold' };
  const noMoves = (!g.moves || (!g.moves.human.length && !g.moves.bot.length)) && !g.lastHuman && !g.lastBot;
  if (noMoves) return { kind: 'free-exit' };
  const humanClock = g.clocks.turn === 'human' ? Math.max(0, g.clocks.human - elapsed) : g.clocks.human;
  if (humanClock <= 0) return { kind: 'play-on', humanClock };
  return { kind: 'abandon' };
}
// v283: set up the bot's play-out after an out-of-time absence.
// The bot could not move while the app was out (its timer is
// cleared on hide), so its turn and shot clock re-arm from the
// return and the absence is not charged to its clock — folding
// it would zero the bot before it ever moved on a long absence,
// denying the play-out. The skip roll for the current turn is
// preserved (only the think timing re-arms).
function prepareLocalPlayOnAfterAbsence() {
  if (!game || game.status !== 'active') return;
  const now = Date.now();
  gameFetchAt = now; game.clocks.turnStartedAt = now;
  if (game.clocks.human <= 0 && game.clocks.bot <= 0) { finishLocalIfNeeded(); return; }
  if (game.clocks.human <= 0 && game.clocks.bot > 0) {
    byoyomiSide = 'bot'; byoyomiEndsAt = now + BYOYOMI_MS; byoyomiLastSide = 'bot'; byoyomiEnding = false;
    byoyomiLastLogLen = (game && Array.isArray(game.moveLog)) ? game.moveLog.length : 0;
    updateByoyomiDisplay();
  }
  if (game.clocks.turn === 'bot') {
    game.botThinkMs = botThinkMsForLocal();
    game.botThinkUntil = now + game.botThinkMs;
  }
  persistOfflineGame();
}
// v239: settle an absence on return. Returns 'forfeited' if 30s or more
// elapsed while out (the game is ended — "By abandonment." — or, for a
// game with no moves yet, free-exited as v138), 'folded' if the elapsed
// time was charged to the clocks, or null if there was no absence to
// account for (hiddenAt was never set, e.g. a relaunch whose persist
// did not land). Called on return from background (resumeOfflineClocks)
// and on relaunch resume (maybeResumeOfflineGame). The forfeit is a
// normal loss: endLocalGame computes the Elo delta (0 for Fishstick,
// normal for Doppelgänger) and syncs the finished game, so the loser
// sees the Elo decline on return and the loss is in the game log.
function handleReturnFromAbsence() {
  if (!game || !game.offline || game.status !== 'active') return null;
  const hiddenAt = game.hiddenAt || 0;
  game.hiddenAt = null;
  if (!hiddenAt) return null;
  const elapsed = Date.now() - hiddenAt;
  if (elapsed >= 30000) {
    const plan = absenceReturnPlan(game, elapsed);
    // A game with no moves yet is a free exit (v138), not a loss —
    // nothing was played, so there is nothing to record.
    if (plan.kind === 'free-exit') { doLocalFreeExit(); return 'forfeited'; }
    // v283: out of time — no abandonment; the bot plays on.
    if (plan.kind === 'play-on') {
      game.clocks.human = plan.humanClock;
      prepareLocalPlayOnAfterAbsence();
      return 'play-on';
    }
    endLocalGame('By abandonment.', 'bot');
    return 'forfeited';
  }
  if (elapsed > 0) {
    if (game.clocks.turn === 'human') game.clocks.human = Math.max(0, game.clocks.human - elapsed);
    else game.clocks.bot = Math.max(0, game.clocks.bot - elapsed);
  }
  return 'folded';
}
function resumeOfflineClocks() {
  if (!game || !game.offline || game.status !== 'active') return;
  gameFetchAt = Date.now(); game.clocks.turnStartedAt = Date.now();
  // A countdown paused on hide resumes from its remaining time.
  if (countdownPaused) {
    countdownPaused = false;
    const remaining = countdownPausedRemainingMs || 0;
    countdownPausedRemainingMs = 0;
    startCountdown(Date.now() + Math.max(200, remaining));
    return;
  }
  // v239: a 30s+ absence forfeits (the stat window shows it); a
  // shorter absence charges the elapsed time to the clocks.
  // endLocalGame already rendered the stat window for a forfeit; a
  // free exit cleared the game, so go home.
  if (handleReturnFromAbsence() === 'forfeited') { if (!game) goHome(); return; }
  renderGame();
  if (game.clocks.turn === 'bot' && !botTimer) beginBotTurn();
}
// Stop a running countdown outright (forfeit during the countdown,
// v107): the interval is cleared, the overlay hides, and endCountdown
// never fires — otherwise it would POST /start (or restart the local
// clocks) on a game that is already finished.
function cancelCountdown() {
  if (countdownInterval) { clearInterval(countdownInterval); countdownInterval = null; }
  if (countdownEndTimer) { clearTimeout(countdownEndTimer); countdownEndTimer = null; }
  if (syncFallbackTimer) { clearTimeout(syncFallbackTimer); syncFallbackTimer = null; }
  waitingForSync = false;
  countdownActive = false; countdownPaused = false; countdownPausedRemainingMs = 0;
  try { $('gameScreen').classList.remove('counting'); $('countdownOverlay').classList.add('hidden'); } catch {}
}
// True when an offline game was actually played: a move was made (human
// or bot), a move was logged, a pass happened, or tiles are on the board.
// A game with none of these was started and abandoned before a single
// play — most often the app was closed during the 5s countdown. Such a
// game is not one the user was "in the middle of", so it must never
// auto-open on launch.
function offlineGameHasProgress(rec) {
  const g = rec && rec.game;
  if (!g) return false;
  if (g.moves && ((g.moves.human && g.moves.human.length) || (g.moves.bot && g.moves.bot.length))) return true;
  if (rec.plays && rec.plays.length) return true;
  if (g.isFirst === false) return true;
  if (g.consecutivePasses > 0) return true;
  if (g.lastHuman || g.lastBot) return true;
  if (g.board) {
    for (const row of g.board) for (const cell of row) if (cell) return true;
  }
  return false;
}
async function maybeResumeOfflineGame() {
  if (game && game.status === 'active') return false;
  let recs = [];
  try { recs = await offlineStoreGetAll(); } catch { return false; }
  // Resume ONLY a game the user genuinely was in the middle of. The
  // old code took the newest 'active' record unconditionally, and a
  // game is persisted as 'active' the moment it is created — before
  // the countdown, before any move. So a game that was started and
  // abandoned (closed during the countdown, or the user just went
  // home / closed the app) stayed 'active' forever, and every launch
  // dropped the user straight back into it: closing the app to escape
  // the game is exactly what kept it 'active', so it resumed again.
  // There was no way out except finishing or forfeiting it. Now the
  // candidates are walked newest-first and only a record that is
  // really still in progress is resumed; stale ones are cleaned up
  // so they can never keep auto-opening.
  const cands = recs.filter((r) => r.status === 'active' && r.game).sort((a, b) => new Date(b.startedAt) - new Date(a.startedAt));
  let rec = null;
  for (const cand of cands) {
    // A finished/forfeited game whose record still claims 'active'
    // is stale and must never resume. If it carries a real result
    // (delta + finish time) it is corrected to 'finished' so the
    // outbox still syncs it; otherwise it is deleted.
    if (cand.game.status !== 'active') {
      try {
        if (cand.eloDelta != null && cand.finishedAt) { cand.status = 'finished'; await offlineStorePut(cand); }
        else await offlineStoreDel(cand.offlineId);
      } catch {}
      continue;
    }
    // Never started and never played: the countdown never completed
    // and no move or pass happened. This is a game that was created
    // and abandoned before it began — most often the app was closed
    // during the 5s countdown. Delete the record and open Home
    // instead of resuming a game that never started. A game whose
    // countdown DID complete (started) resumes even before its first
    // move, and a game with moves resumes even if the flag is missing
    // (an older v106/v107 record, which predates the flag).
    if (cand.game.started !== true && !offlineGameHasProgress(cand)) {
      try { await offlineStoreDel(cand.offlineId); } catch {}
      continue;
    }
    rec = cand;
    break;
  }
  if (!rec) return false;
  // Don't block the resume on the dictionary (v112): the screen opens
  // at once and the words finish loading behind it; play and the bot
  // think await them if they are still in flight.
  try { ensureLocalWords(); } catch {}
  if (!localEngine) { try { localEngine = DuelloEngine.createEngine(new Set()); } catch {} }
  const g = rec.game;
  // Re-attach what persistence strips: the solver premiums and the bot rack.
  g.board.__premiums = g.premiums;
  offlineBotRack = (g.botRack || []).slice();
  delete g.botRack;
  game = g;
  game.offline = true;
  offlinePlays = (rec.plays || []).map((p) => ({ side: p.side, rack: p.rack.slice(), placements: p.placements.map((q) => ({ row: q.row, col: q.col, letter: q.letter })) }));
  offlineMeta = { offlineId: rec.offlineId, playerEloAtStart: rec.playerEloAtStart, startedAt: rec.startedAt, finishedAt: rec.finishedAt || null, eloDelta: rec.eloDelta, botType: rec.botType, botElo: rec.botElo };
  if (!game.moves) game.moves = { human: [], bot: [] };
  // v239: abandonment on relaunch — the app was out when it closed.
  // 30s+ out forfeits ("By abandonment."); a shorter absence charges
  // the elapsed time to the clocks. A no-move game free-exits (v138)
  // instead of recording a loss. The forfeit is recorded after
  // entering the screen, so the stat window is visible.
  // v283: out of time at the check — no abandonment; the bot
  // plays on after entering the screen (prepareLocalPlayOnAfterAbsence).
  let abandonForfeit = false;
  let playOnAfterAbsence = false;
  if (game.hiddenAt) {
    const elapsed = Date.now() - game.hiddenAt;
    game.hiddenAt = null;
    if (elapsed >= 30000) {
      const plan = absenceReturnPlan(game, elapsed);
      if (plan.kind === 'free-exit') { try { offlineStoreDel(rec.offlineId); } catch {} return false; }
      if (plan.kind === 'play-on') { game.clocks.human = plan.humanClock; playOnAfterAbsence = true; }
      else abandonForfeit = true;
    } else if (elapsed > 0) {
      if (game.clocks.turn === 'human') game.clocks.human = Math.max(0, game.clocks.human - elapsed);
      else game.clocks.bot = Math.max(0, game.clocks.bot - elapsed);
    }
  }
  game.clocks.turnStartedAt = Date.now();
  if (game.clocks.turn === 'bot') { game.botThinkMs = botThinkMsForLocal(); game.botThinkUntil = Date.now() + game.botThinkMs; }
  resumeSkipCountdown = true;
  currentBot = game.botType;
  enterGameScreen();
  if (abandonForfeit) endLocalGame('By abandonment.', 'bot');
  else if (playOnAfterAbsence) {
    // enterGameScreen cleared the shot-clock state; re-arm the
    // play-out now and start the bot turn if it is the bot's.
    // (Turn still human means the human clock hit 0 while away —
    // the tick flips it and starts the bot turn.)
    prepareLocalPlayOnAfterAbsence();
    renderGame();
    if (game.status === 'active' && game.clocks.turn === 'bot') beginBotTurn();
  }
  return true;
}
if (typeof document !== 'undefined' && document.addEventListener) {
  document.addEventListener('visibilitychange', () => {
    try {
      if (document.visibilityState === 'hidden') pauseOfflineClocks();
      // v176: a long-lived session (iOS keeps the JS alive for
      // hours) must pick up a new persona roster without a game
      // end or a restart — check the version on every return.
      // v180: also retry a push registration that never landed.
      // v190: and refresh the Friends list, so an accept that
      // happened while the app was backgrounded shows at once.
      else { resumeOfflineClocks(); drainOutbox(); checkPersonasVersion(); retryPushRegistration(); try { maybeRefreshFriendsList(); } catch {} try { maybeOpenActiveHumanGame('foreground'); } catch {} }
    } catch {}
  });
}
if (typeof window !== 'undefined' && window.addEventListener) {
  window.addEventListener('online', () => { try { drainOutbox(); refreshOnlineButtons(); checkPersonasVersion(); if (isOnlineGameDropped()) handleTimeoutFetch(); } catch {} });
  window.addEventListener('offline', () => { try { refreshOnlineButtons(); if (game && !game.offline && game.status === 'active') enterDroppedOnlineGame(); } catch {} });
  window.addEventListener('pagehide', () => { try { pauseOfflineClocks(); } catch {} });
  window.addEventListener('beforeunload', () => { try { pauseOfflineClocks(); } catch {} });
  // v209: a finished game must never sit unsynced while online for want
  // of a trigger — a transient drain failure (a blipped /api/me, a 500)
  // used to leave it queued until the next game, restart, or foreground
  // return. Retry quietly every minute while the outbox may be non-empty;
  // scheduleDrain no-ops when it is empty and when a drain is already
  // running, and drainOutbox bails at once when offline. No UI anywhere.
  setInterval(() => { try { if (outboxMayBeNonEmpty) scheduleDrain(); } catch {} }, 60000);
}

// v207 (Jeff, Nov 27, 2026): Duo-only layout. The three Duo modes
// (closed 466x678, open portrait 669x951, open landscape 951x669)
// get proportionally scaled game/puzzle chrome, a shorter tab dock
// and a top buffer (see the body.duo rules in style.css). The class
// is size-based, not device-based: any viewport of exactly a Duo
// size gets the Duo treatment, and the iPhone 16 (393x852) never
// matches, so its layout is untouched. Re-checked on resize and
// orientation change (fold/unfold, rotate). The ±4px tolerance
// absorbs sub-pixel viewport rounding, not a different device.
// v208: the per-mode classes below let the CSS target one mode at a
// time — duo-open-p (portrait home, item 3), duo-open (share/gear
// when open, item 5), duo-closed (share/gear when closed, item 6),
// duo-open-l (bot buttons + Invite on landscape, item 4).
function updateDuoClass() {
  const w = window.innerWidth, h = window.innerHeight;
  const isClosed = Math.abs(w - 466) <= 4 && Math.abs(h - 678) <= 4;
  const isOpenP = Math.abs(w - 669) <= 4 && Math.abs(h - 951) <= 4;
  const isOpenL = Math.abs(w - 951) <= 4 && Math.abs(h - 669) <= 4;
  const isDuo = isClosed || isOpenP || isOpenL;
  document.body.classList.toggle('duo', isDuo);
  document.body.classList.toggle('duo-closed', isClosed);
  document.body.classList.toggle('duo-open', isOpenP || isOpenL);
  document.body.classList.toggle('duo-open-p', isOpenP);
  document.body.classList.toggle('duo-open-l', isOpenL);
}
if (typeof window !== 'undefined' && window.addEventListener) {
  updateDuoClass();
  window.addEventListener('resize', updateDuoClass);
  window.addEventListener('orientationchange', updateDuoClass);
}

// ---------- Sync drain ----------
// The exact payload the server's POST /api/games/sync replays:
// {offlineId, botType, botElo, playerEloAtStart, eloDelta, startedAt,
// finishedAt, state, plays}. state is the finished game in serializeGame
// shape (board plain 2D, premiums, humanRack, botRackCount — never
// botRack — scores, clocks, turn, botThink*, status, reason, winner,
// moves, last*, Elo fields, isFirst, player), with botElo taken from
// the offline meta: endLocalGame rewrites game.botElo to the after-Elo,
// and the endpoint requires the ORIGINAL bot Elo (3000 for Fishstick,
// playerEloAtStart for Competitive).
// v209: collapse exact-duplicate consecutive plays (the pre-v160 bot-turn
// burst recorded the same move several times: the live board took it once
// — placements are idempotent — but scores/moves counted it N times, so
// the strict replay 422'd the game with "Tile on an occupied cell" /
// "Tile not in your rack" and it could never sync). A legit game can never
// contain two identical consecutive plays by one side (the second would be
// illegal on the live board), so a duplicate here is always a recording
// artifact. Drop the dup play, its moves / moveLog entry and its score,
// and re-derive winner + Elo delta from the surviving sequence. No-op
// when nothing is duplicated, so the normal path is untouched. Runs at
// payload-build time, so the already-rejected games on the phone are
// repaired on their way out when the v209 re-flip re-sends them. The
// last-play fields need no repair: a duplicate is the same move, so the
// recorded last word/score already describe the surviving play.
function normalizeSyncPayload(p) {
  try {
    const plays = p && p.plays;
    if (!Array.isArray(plays) || plays.length < 2 || !p.state) return p;
    const key = (pl) => (pl.side || '') + '|' + (pl.placements || []).map((q) => `${q.row},${q.col},${q.letter}`).sort().join('|');
    const drop = new Set();
    for (let i = 1; i < plays.length; i++) if (key(plays[i]) === key(plays[i - 1])) drop.add(i);
    if (!drop.size) return p;
    // Rebuild the per-side moves arrays + scores from the surviving plays.
    const keepMoves = { human: [], bot: [] };
    const scores = { human: 0, bot: 0 };
    const perSideIdx = { human: 0, bot: 0 };
    const moves = p.state.moves || {};
    for (let i = 0; i < plays.length; i++) {
      const side = plays[i].side;
      const idx = perSideIdx[side] || 0;
      perSideIdx[side] = idx + 1;
      if (drop.has(i)) continue;
      const entry = (moves[side] || [])[idx];
      if (entry) { keepMoves[side].push(entry); scores[side] += (entry.score || 0); }
    }
    p.plays = plays.filter((_, i) => !drop.has(i));
    p.state.moves = keepMoves;
    p.state.scores = scores;
    // moveLog is global-chronological, parallel to plays — except
    // v222 pass steps, which are in moveLog only. The length guard
    // counts non-pass entries, and the filter walks them in order
    // against the plays indices, keeping every pass step.
    if (Array.isArray(p.state.moveLog) && p.state.moveLog.filter((e) => !e || !e.passed).length === plays.length) {
      let pi = 0;
      p.state.moveLog = p.state.moveLog.filter((e) => {
        if (e && e.passed) return true;
        const keep = !drop.has(pi);
        pi++;
        return keep;
      });
    }
    // Winner + Elo delta from the repaired scores (forfeits keep theirs).
    // v239: abandonments keep theirs too — the abandoner loses
    // regardless of the score.
    if (p.state.reason !== 'By forfeit' && p.state.reason !== 'By abandonment.') {
      p.state.winner = scores.human > scores.bot ? 'human' : scores.bot > scores.human ? 'bot' : 'draw';
    }
    const actual = p.state.winner === 'human' ? 1 : p.state.winner === 'bot' ? 0 : 0.5;
    const eng = (typeof localEngine !== 'undefined' && localEngine) || null;
    const delta = p.botType === 'fishstick' ? 0
      : eng ? eng.eloDelta(p.playerEloAtStart, p.botElo, actual)
      : Math.round(32 * (actual - (1 / (1 + Math.pow(10, (p.botElo - p.playerEloAtStart) / 400)))));
    p.eloDelta = delta;
    p.state.eloDeltaHuman = delta;
    p.state.eloDeltaBot = -delta;
    p.state.eloAfterHuman = p.playerEloAtStart + delta;
    p.state.eloAfterBot = p.botElo - delta;
  } catch {}
  return p;
}
function buildSyncPayload(rec) {
  const st = rec.game;
  const board = st.board.map((row) => row.slice());
  return normalizeSyncPayload({
    offlineId: rec.offlineId,
    botType: rec.botType,
    botElo: rec.botElo,
    playerEloAtStart: rec.playerEloAtStart,
    eloDelta: rec.eloDelta,
    startedAt: rec.startedAt,
    finishedAt: rec.finishedAt,
    state: {
      id: st.id, botType: st.botType, botElo: rec.botElo,
      board, premiums: { ...st.premiums },
      humanRack: st.humanRack.slice(), botRackCount: st.botRackCount,
      scores: { human: st.scores.human, bot: st.scores.bot },
      clocks: { human: st.clocks.human, bot: st.clocks.bot, turn: st.clocks.turn, turnStartedAt: st.clocks.turnStartedAt },
      botThinkUntil: st.botThinkUntil || null, botThinkRemainingMs: st.botThinkRemainingMs || null, botThinkMs: st.botThinkMs || null,
      status: st.status, reason: st.reason, winner: st.winner,
      moves: {
        human: (st.moves.human || []).map((m) => ({ ...m, words: (m.words || []).map((w) => ({ ...w })) })),
        bot: (st.moves.bot || []).map((m) => ({ ...m, words: (m.words || []).map((w) => ({ ...w })) })),
      },
      lastCells: (st.lastCells || []).map((c) => c.slice()),
      lastPlacedCells: (st.lastPlacedCells || []).map((c) => c.slice()),
      lastWord: st.lastWord, lastScore: st.lastScore, lastBy: st.lastBy,
      lastHuman: st.lastHuman ? { ...st.lastHuman } : null,
      lastBot: st.lastBot ? { ...st.lastBot } : null,
      // Replay log (v123): stored with the game so a synced offline
      // game replays from Past Games too. clocks (v129): the per-move
      // remaining times MUST travel with the log — v128's review
      // rewinds each clock from the mover's own entries, and dropping
      // clocks here left every synced offline game with a clock-less
      // log, so the review fell back to the final clocks for both
      // sides and neither clock moved while stepping.
      moveLog: (st.moveLog || []).map((m) => ({ side: m.side, passed: !!m.passed, auto: !!m.auto, noMoves: !!m.noMoves, placements: (m.placements || []).map((p) => ({ row: p.row, col: p.col, letter: p.letter })), words: (m.words || []).map((w) => ({ ...w })), score: m.score, mainWord: m.mainWord, byoyomi: m.byoyomi, clocks: m.clocks ? { human: m.clocks.human, bot: m.clocks.bot } : undefined })),
      eloDeltaHuman: st.eloDeltaHuman, eloDeltaBot: st.eloDeltaBot,
      eloAfterHuman: st.eloAfterHuman, eloAfterBot: st.eloAfterBot,
      isFirst: !!st.isFirst,
      player: st.player ? { ...st.player } : null,
    },
    plays: (rec.plays || []).map((p) => ({ side: p.side, rack: p.rack.slice(), placements: p.placements.map((q) => ({ row: q.row, col: q.col, letter: q.letter })) })),
  });
}
function scheduleDrain() {
  if (drainScheduled || drainRunning || !outboxMayBeNonEmpty) return;
  drainScheduled = true;
  setTimeout(() => { drainScheduled = false; drainOutbox(); }, 0);
}
async function drainOutbox() {
  if (drainRunning) return;
  drainRunning = true;
  let syncedCount = 0; // v210: a profile refresh runs after the drain only if something actually synced
  try {
    // navigator.onLine alone lies; the /api/me below is the real check.
    if (typeof navigator !== 'undefined' && navigator.onLine === false) return;
    try { await api('/api/me'); } catch { return; } // offline: stay queued
    let recs = [];
    try { recs = await offlineStoreGetAll(); } catch { return; }
    // Sequential, finishedAt order — never parallel.
    const finished = recs.filter((r) => r.status === 'finished').sort((a, b) => new Date(a.finishedAt || 0) - new Date(b.finishedAt || 0));
    for (const rec of finished) {
      let res;
      try {
        res = await api('/api/games/sync', { method: 'POST', body: JSON.stringify(buildSyncPayload(rec)) });
      } catch (e) {
        // 422: the server replay rejected this game — mark it rejected
        // and roll its delta out of the local Elo. v210: the
        // rejection is terminal — the record is never retried (no
        // version-bump rescue, no re-flip) and never merges into
        // stats, so it can never flash in Best Word or inflate the
        // displayed Elo again. The one exception is a TRANSIENT
        // reason under the current version, which the guarded retry
        // (isRejectRetryEligible) retries once a day. The record
        // stays in Game History as an ordinary game (v209) — it
        // must never vanish silently.
        if (e && e.status === 422) {
          try {
            rec.status = 'rejected';
            rec.rejectReason = (e && e.message) || '';
            rec.rejectCount = (rec.rejectCount || 0) + 1;
            rec.rejectAppVersion = APP_VERSION;
            rec.rejectedAt = new Date().toISOString();
            await offlineStorePut(rec);
          } catch {}
          pendingEloSum -= (rec.eloDelta || 0);
          if (game && game.offline && game.id === 'offline-' + rec.offlineId) game.offlinePending = false;
          continue;
        }
        // Anything else (network down, dead session): stop the drain
        // and keep the rest queued. A dead session must not bounce
        // the user to sign-in from a background sync.
        return;
      }
      // 200 (including an idempotent duplicate): clear the outbox entry.
      try { await offlineStoreDel(rec.offlineId); } catch {}
      pendingEloSum -= (rec.eloDelta || 0);
      // The delta is now on the server: fold it into the persisted Elo
      // (the response carries the new Elo, except on a duplicate
      // re-submit, where the delta is added to the persisted copy —
      // a duplicate only happens when the first response was lost, so
      // the persisted copy does not have it yet).
      const newElo = res && typeof res.eloAfter === 'number' ? res.eloAfter : null;
      // A freeExit response (v138) means the server recorded NOTHING
      // for this game, so the local Elo must not gain the delta — the
      // record is gone and pendingEloSum already dropped above, which
      // is the whole fix.
      if (res && res.freeExit) {
        // Nothing to fold: the server refused the game as a free exit.
      } else if (me) {
        // v207: a duplicate re-submit now carries eloAfter (the
        // server reconciles the Elo against the elo_history ledger
        // instead of assuming the row means applied), so the exact
        // server Elo is used. The add-delta fallback below stays
        // for older servers that return no eloAfter — except for
        // Fishstick, whose delta is always 0 (an older client's
        // pre-freeze record must not move the local Elo here when
        // the server applied 0).
        me.elo = newElo != null ? newElo : (typeof me.elo === 'number' ? me.elo + (rec.botType === 'fishstick' ? 0 : (rec.eloDelta || 0)) : me.elo);
        persistMe();
      } else if (newElo != null) {
        const stored = loadPersistedMe();
        if (stored) { stored.elo = newElo; try { storeSet('duello_me', JSON.stringify(stored)); } catch {} }
      }
      if (game && game.offline && game.id === 'offline-' + rec.offlineId) game.offlinePending = false;
      if (!(res && res.freeExit)) syncedCount++;
    }
    await refreshOfflineTotals();
    // v210: a successful sync moves the game off the local merge and
    // onto the server — refresh the profile stats from the server
    // so the display stays constantly current instead of showing
    // the pre-sync server stats until the next tab visit. Guarded:
    // a failed refresh never breaks the drain.
    if (syncedCount > 0) { try { await refreshProfileStats(); } catch {} }
  } finally {
    drainRunning = false;
  }
}
// Before an online or friend game starts, the server must have every
// finished offline game: the new game's Elo is computed from the
// server Elo, so starting on a stale one would misprice the game.
// Wait for a running drain (up to 15s), then run one if the outbox
// is non-empty. Callers skip this entirely when offline — the drain
// itself also bails at once when the network is down (v111).
async function syncBeforeOnlinePlay() {
  try {
    const t0 = Date.now();
    while (drainRunning && Date.now() - t0 < 15000) await new Promise(r => setTimeout(r, 100));
    if (outboxMayBeNonEmpty) await drainOutbox();
  } catch {}
}
const LOCAL_VALUES = { A:1,B:4,C:4,D:3,E:1,F:5,G:3,H:4,I:1,J:9,K:6,L:2,M:4,N:2,O:1,P:4,Q:10,R:1,S:1,T:1,U:2,V:6,W:5,X:8,Y:5,Z:9 };
const SIZE = 10;
function localWordAt(board, r, c, dir) {
  let cells = [];
  if (dir === 'H') {
    let s = c; while (s > 0 && board[r][s - 1]) s--;
    let e = c; while (e < SIZE - 1 && board[r][e + 1]) e++;
    for (let cc = s; cc <= e; cc++) cells.push([r, cc]);
  } else {
    let s = r; while (s > 0 && board[s - 1][c]) s--;
    let e = r; while (e < SIZE - 1 && board[e + 1][c]) e++;
    for (let rr = s; rr <= e; rr++) cells.push([rr, c]);
  }
  return { word: cells.map(([rr, cc]) => board[rr][cc]).join(''), cells };
}
function localScoreWord(board, cells, newSet, premiums) {
  let sum = 0, wordMult = 1;
  for (const [r, c] of cells) {
    let v = LOCAL_VALUES[board[r][c]] || 0;
    if (newSet.has(`${r},${c}`)) {
      const pr = premiums[`${r},${c}`];
      if (pr === 'DL') v *= 2; else if (pr === 'TL') v *= 3;
      else if (pr === 'DW') wordMult *= 2; else if (pr === 'TW') wordMult *= 3;
    }
    sum += v;
  }
  return sum * wordMult;
}
// Mirrors the server's validatePlay verdict (valid/error/invalidWords/
// score/mainWord/mainCells/bonus/isDuello/bingo/words). Rack and occupancy
// checks are skipped: placements are built from the rack onto empty cells
// by construction, and the server re-checks everything on submit.
function localValidate(board, placements, isFirst, wordsSet, premiums) {
  if (!placements || !placements.length) return { valid: false, error: 'No tiles placed.' };
  if (placements.length > 6) return { valid: false, error: 'Too many tiles.' };
  for (const pl of placements) if (pl.row < 0 || pl.row >= SIZE || pl.col < 0 || pl.col >= SIZE) return { valid: false, error: 'Tile off the board.' };
  const sameRow = placements.every(pl => pl.row === placements[0].row);
  const sameCol = placements.every(pl => pl.col === placements[0].col);
  if (!sameRow && !sameCol) return { valid: false, error: 'all tiles must be connected' };
  const dir = sameRow ? 'H' : 'V';
  const sorted = placements.slice().sort((a, b) => dir === 'H' ? a.col - b.col : a.row - b.row);
  const lineIdx = dir === 'H' ? sorted[0].row : sorted[0].col;
  const lo = dir === 'H' ? sorted[0].col : sorted[0].row;
  const hi = dir === 'H' ? sorted[sorted.length - 1].col : sorted[sorted.length - 1].row;
  const trial = board.map(row => row.slice());
  for (const pl of placements) trial[pl.row][pl.col] = pl.letter;
  for (let i = lo; i <= hi; i++) {
    const cell = dir === 'H' ? trial[lineIdx][i] : trial[i][lineIdx];
    if (!cell) return { valid: false, error: 'all tiles must be connected' };
  }
  const inInner = (r, c) => r >= 2 && r <= 7 && c >= 2 && c <= 7;
  if (isFirst) {
    for (const pl of placements) if (!inInner(pl.row, pl.col)) return { valid: false, error: 'First word goes entirely inside the glowing 6x6.' };
    if (dir === 'H' && (lineIdx < 2 || lineIdx > 7)) return { valid: false, error: 'First word goes entirely inside the glowing 6x6.' };
    if (dir === 'V' && (lineIdx < 2 || lineIdx > 7)) return { valid: false, error: 'First word goes entirely inside the glowing 6x6.' };
  } else {
    let mainIncludesExisting = false;
    for (let i = lo; i <= hi; i++) { const was = dir === 'H' ? board[lineIdx][i] : board[i][lineIdx]; if (was) mainIncludesExisting = true; }
    let adjacent = false;
    for (const pl of placements) {
      const neigh = [[pl.row - 1, pl.col], [pl.row + 1, pl.col], [pl.row, pl.col - 1], [pl.row, pl.col + 1]];
      if (neigh.some(([r, c]) => r >= 0 && r < SIZE && c >= 0 && c < SIZE && board[r][c])) adjacent = true;
    }
    if (!mainIncludesExisting && !adjacent) return { valid: false, error: 'all tiles must be connected' };
  }
  const newSet = new Set(placements.map(pl => `${pl.row},${pl.col}`));
  if (placements.length === 1 && !isFirst) {
    const both = [localWordAt(trial, placements[0].row, placements[0].col, 'H'), localWordAt(trial, placements[0].row, placements[0].col, 'V')].filter(w => w.word.length >= 2);
    if (!both.length) return { valid: false, error: 'Must be at least 2 letters.' };
    const bad = [...new Set(both.filter(w => !wordsSet.has(w.word)).map(w => w.word))];
    if (bad.length) return { valid: false, error: 'not a word', invalidWords: bad, words: both };
    const scored1 = both.map(w => ({ word: w.word, cells: w.cells, score: localScoreWord(trial, w.cells, newSet, premiums) }));
    const isDuello1 = both.some(w => w.word === 'DUELLO');
    const bonus1 = isDuello1 ? 30 : 0;
    const main1 = scored1.find(w => w.word === 'DUELLO') || scored1.reduce((a, b) => (b.score > a.score ? b : a));
    return { valid: true, words: scored1, score: scored1.reduce((s, w) => s + w.score, 0) + bonus1, mainWord: main1.word, mainCells: main1.cells, bonus: bonus1, isDuello: isDuello1, bingo: false, placements };
  }
  const main = localWordAt(trial, placements[0].row, placements[0].col, dir);
  if (main.word.length < 2) return { valid: false, error: 'Must be at least 2 letters.' };
  const words = [{ word: main.word, cells: main.cells }];
  const crossDir = dir === 'H' ? 'V' : 'H';
  for (const pl of placements) {
    const cross = localWordAt(trial, pl.row, pl.col, crossDir);
    if (cross.word.length >= 2 && !words.some(w => w.word === cross.word && JSON.stringify(w.cells) === JSON.stringify(cross.cells))) words.push({ word: cross.word, cells: cross.cells });
  }
  const invalidWords = [];
  for (const w of words) if (!wordsSet.has(w.word)) invalidWords.push(w.word);
  if (invalidWords.length) {
    const uniq = [...new Set(invalidWords)];
    return { valid: false, error: 'not a word', invalidWords: uniq, words };
  }
  let score = 0;
  const scored = words.map(w => { const s = localScoreWord(trial, w.cells, newSet, premiums); score += s; return { word: w.word, cells: w.cells, score: s }; });
  const isDuello = main.word === 'DUELLO';
  const bingo = placements.length === 6;
  let bonus = 0;
  if (isDuello) bonus += 30;
  if (bingo) bonus += 30;
  score += bonus;
  return { valid: true, words: scored, score, mainWord: main.word, mainCells: main.cells, bonus, isDuello, bingo, placements };
}
function setPlayState(state) {
  // Play colour is class-based, NOT disabled-based, so a grey Play is still
  // tappable: a disabled button swallows taps, and that swallow was the
  // double-tap. Tapping grey Play with a known-invalid placement does
  // nothing (doPlay returns before any server call); only no-pending /
  // bot-turn Play is truly disabled, and the handler returns early there
  // anyway.
  // v234: the button's text lives here too — 'Queue' / 'Cancel' on
  // the opponent's turn, 'Play' everywhere else. Every state sets it,
  // so no stale label survives a state change.
  const b = $('playBtn');
  b.classList.remove('validating', 'play-valid', 'play-invalid', 'play-preplay');
  if (state === 'valid') { b.classList.add('play-valid'); b.disabled = false; b.textContent = 'Play'; }
  else if (state === 'validating') { b.classList.add('validating'); b.disabled = false; b.textContent = 'Play'; }
  else if (state === 'invalid') { b.classList.add('play-invalid'); b.disabled = false; b.textContent = 'Play'; }
  else if (state === 'preplay') { b.classList.add('play-preplay'); b.disabled = false; b.textContent = 'Queue'; }
  else if (state === 'preplay-armed') { b.classList.add('play-preplay'); b.disabled = false; b.textContent = 'Cancel'; }
  else { b.disabled = true; b.textContent = 'Play'; }
}
function sentence(s) {
  if (!s) return 'Game over.';
  s = String(s).trim();
  s = s.charAt(0).toUpperCase() + s.slice(1);
  return (s.endsWith('.') || s.endsWith('!') || s.endsWith('?')) ? s : s + '.';
}
function invalidWordsStatus(w) {
  const list = w.length === 1 ? w[0] : w.slice(0, -1).join(', ') + ' and ' + w[w.length - 1];
  return w.length === 1 ? `${list} is not a word.` : `${list} are not words.`;
}
// v233: apply a validation verdict to the status line, point bubble
// and Play button. On the human turn a valid placement reads "Play?"
// and enables Play; on the opponent's turn (pre-placement) a valid
// placement reads "Valid move, waiting for ___." and Play stays off —
// the tiles are only being checked, not played. Invalid words and
// other errors read exactly the same on either turn, and the point
// bubble shows the same score either way.
function applyValidationVerdict(v) {
  // v282: an async verdict landing after the clock hit 0 (or a
  // verdict for tiles pre-placed while already out of time) must
  // not overwrite the out-of-time line or re-enable Play/Queue.
  if (humanOutOfTime()) { showOutOfTimeStatus(); return; }
  // v309: a verdict for a placement that was already submitted (a play
  // or pass is in flight) is stale — the status line stays on the
  // waiting line the tap already set. The snapshot check below only
  // catches CHANGED pending; during a flight pending is unchanged
  // (it clears when the reply lands), so this guard is the one that
  // stops the flash.
  if (playInFlight || passInFlight) return;
  const oppTurn = game && game.clocks.turn !== 'human';
  if (v.valid) {
    // v234: on the opponent's turn a valid pre-placement reads
    // "Valid move, waiting for ___." and Play becomes Queue
    // (or stays Cancel while armed) — the tiles are only being
    // checked, not played, until the turn flips. v236: while armed,
    // the status reads "Queued, waiting for ___." instead, so the
    // user can see at a glance that the move is queued.
    // v240: on the opponent's first move the Queue button must not
    // appear at all (isOpponentFirstMove) — but the placement is
    // still validated, so the status still reads whether it is a
    // word; only the button is suppressed (setPlayState 'off').
    if (oppTurn) { $('status').textContent = prePlayArmed ? `Queued, waiting for ${opponentName()}.` : `Valid move, waiting for ${opponentName()}.`; setPlayState(prePlayArmed ? 'preplay-armed' : (isOpponentFirstMove() ? 'off' : 'preplay')); }
    else { $('status').textContent = 'Play?'; setPlayState('valid'); }
    showBubble(v.score, v.mainCells);
  } else if (v.invalidWords && v.invalidWords.length) {
    $('status').textContent = invalidWordsStatus(v.invalidWords);
    setPlayState(oppTurn ? 'off' : 'invalid'); hideBubble();
  } else {
    $('status').textContent = v.error ? v.error.charAt(0).toUpperCase() + v.error.slice(1) + (v.error.endsWith('.') ? '' : '.') : 'Invalid play.';
    setPlayState(oppTurn ? 'off' : 'invalid'); hideBubble();
  }
}
async function updateStatus() {
  // v234: a pre-play disarms the moment the armed placement no
  // longer matches pending (recall, a moved tile, or a conflict
  // bounce) or the game is no longer active — never play a stale
  // move. This runs before the early returns, so a recall on the
  // opponent's turn disarms even though the status below returns
  // early on "Waiting for ___.".
  if (prePlayArmed && (!game || game.status !== 'active' || humanOutOfTime() || !pendingMatchesPrePlay())) disarmPrePlay();
  if (!game) return;
  // v204: a dropped online game shows the connection state, not a
  // move prompt — and never fires the server validation below.
  if (isOnlineGameDropped()) { $('status').textContent = 'Connection lost. Reconnecting…'; setPlayState('off'); return; }
  if (game.status === 'finished') {
    // v225 (Jeff, Dec 1, 2026): a game ended by no possible moves
    // reads exactly "No possible moves." in red on the status line.
    const st = $('status');
    st.textContent = sentence(game.reason || 'Game over');
    st.classList.toggle('no-moves', game.reason === 'No possible moves');
    return;
  }
  // v282: human out of time wins over every placement state —
  // valid, disconnected, too short, invalid words, or no tiles at
  // all. Checked before the turn/pending branches below, which
  // otherwise validate pre-placed tiles on the opponent's turn and
  // overwrite the Times-up line. (Finished and dropped-connection
  // states above still take precedence: the game is over, or the
  // connection is the thing the player needs to know.)
  if (humanOutOfTime()) {
    showOutOfTimeStatus();
    lastValidate = null; lastValidatePlacements = null;
    return;
  }
  // v309 (Jeff, Dec 15, 2026): a submitted move is in flight (play or
  // pass) — the placement is already committed, so it must never be
  // re-validated as a pre-placement on the opponent's turn. An async
  // verdict (or the optimal-scan re-render) landing mid-flight used
  // to flash "Valid move, waiting for ___." until the reply cleared
  // pending, even with no tiles pre-placed. While a move is in flight
  // the line just waits.
  if (playInFlight || passInFlight) { $('status').textContent = game.clocks.turn === 'human' ? 'Your move.' : waitingStatus(); setPlayState('off'); return; }
  // v233: on the opponent's turn, no pre-placed tiles still reads
  // "Waiting for ___."; with tiles placed, the placement is validated
  // exactly like a real one (same texts, same point bubble).
  if (game.clocks.turn !== 'human' && !pending.length) { $('status').textContent = waitingStatus(); setPlayState('off'); return; }
  if (game.clocks.turn === 'human' && !pending.length) { $('status').textContent = game.isFirst ? 'First word must fit inside the glowing 6×6.' : 'Your move.'; setPlayState('off'); lastValidate = null; lastValidatePlacements = null; return; }
  if (localWords) {
    const v = localValidate(game.board, pending, game.isFirst, localWords, game.premiums || {});
    const snapshot = JSON.stringify(pending.map(p => [p.row, p.col, p.letter]));
    lastValidate = v; lastValidatePlacements = snapshot;
    applyValidationVerdict(v);
    return;
  }
  ensureLocalWords();
  // v233: Play never enables on the opponent's turn, even while a
  // pre-placement validation is in flight (doPlay guards the turn
  // too, but the button must read as off, not tappable).
  setPlayState(game.clocks.turn === 'human' ? 'validating' : 'off');
  try {
    // Seq guard, not just a snapshot check: validations can complete out
    // of order, and the old code let a stale verdict overwrite the latest
    // one, clear validateInFlight, and leave Play grey for a valid play —
    // so the first tap was swallowed and a second tap was required.
    const mySeq = ++validateSeq;
    const snapshot = JSON.stringify(pending.map(p => [p.row, p.col, p.letter]));
    const myPromise = api(`/api/games/${game.id}/validate`, { method: 'POST', body: JSON.stringify({ placements: pending.map(p => ({ row: p.row, col: p.col, letter: p.letter })) }) });
    validateInFlight = myPromise;
    const v = await myPromise;
    if (mySeq !== validateSeq) return; // a newer validation superseded this one
    if (validateInFlight === myPromise) validateInFlight = null;
    lastValidate = v; lastValidatePlacements = snapshot;
    if (JSON.stringify(pending.map(p => [p.row, p.col, p.letter])) !== snapshot) return;
    applyValidationVerdict(v);
  } catch {
    // A failed check used to leave a stale status ("Your move." / "Play?")
    // with Play greyed, so an invalid word never got named until the user
    // tapped Play. Retry once for a transient failure (Render waking up);
    // if that also fails, Play stays tappable and its server verdict
    // names the words (see doPlay catch). Offline games never reach the
    // server path — doLocalPlay validates authoritatively instead.
    if (humanOutOfTime()) { showOutOfTimeStatus(); return; }
    if (game && game.offline) { $('status').textContent = 'Offline play needs the dictionary — connect once to download it.'; return; }
    setPlayState(game.clocks.turn === 'human' ? 'invalid' : 'off');
    const retrySnapshot = JSON.stringify(pending.map(p => [p.row, p.col, p.letter]));
    setTimeout(async () => {
      // v233: the retry is gated on a placement still existing, not on
      // the turn — a pre-placement that becomes a real placement when
      // the turn flips must still get its verdict.
      if (!game || game.status !== 'active' || !pending.length) return;
      if (JSON.stringify(pending.map(p => [p.row, p.col, p.letter])) !== retrySnapshot) return;
      try {
        const v2 = await api(`/api/games/${game.id}/validate`, { method: 'POST', body: JSON.stringify({ placements: pending.map(p => ({ row: p.row, col: p.col, letter: p.letter })) }) });
        if (JSON.stringify(pending.map(p => [p.row, p.col, p.letter])) !== retrySnapshot) return;
        lastValidate = v2; lastValidatePlacements = retrySnapshot;
        applyValidationVerdict(v2);
      } catch {}
    }, 500);
  }
}
function attachBubble(score, target, kind) {
  const cells = document.querySelectorAll('#board .cell');
  const cell = cells[target[0] * 10 + target[1]];
  if (!cell) return;
  const b = document.createElement('div'); b.className = 'play-bubble' + (kind ? ' ' + kind : ''); b.textContent = score;
  // v217 follow-up (item 1): the revealed-optimal bubble's inverse
  // colours (BLACK base, GOLD numbers) are set inline as well as in
  // style.css (.play-bubble.gold) — the v217 web + iOS pushes both
  // omitted style.css, so the live site and Jeff's TestFlight build
  // served the v216 stylesheet, which has no .play-bubble.gold rule
  // and the bubble rendered as a normal gold bubble (Jeff's AJI
  // screenshot: gold "26"). The bubble must invert in EVERY reveal
  // path, whatever stylesheet is in hand. The thin GOLD outline is
  // set inline too (Jeff, Nov 30 — reverses the outline-only-on-the-
  // button call): the board bubble now matches the Optimal button's
  // bubble — black base, thin gold outline, gold numbers. An
  // already-played optimal's bubble ('last' kind) never takes this
  // branch and stays normal gold with black numbers and NO outline.
  if (kind === 'gold') { b.style.background = '#1a1d24'; b.style.color = '#ffd166'; b.style.webkitTextFillColor = '#ffd166'; b.style.border = '1px solid #ffd166'; }
  // v250 (Jeff, Dec 4, 2026): the cell NO LONGER gets an inline zIndex.
  // It made the bubble's cell a stacking context, so a white ring on
  // that cell painted above a neighbouring gold ring no matter what
  // z-index the tiles carried — the gold-over-white rule (below) could
  // never hold at the bubble's edge. The bubble itself carries
  // z-index:50 in CSS (.play-bubble), which still puts it above every
  // tile, so dropping the cell stacking context loses nothing: the
  // v217 AJI case (gold bubble tucked behind a neighbour) stays fixed
  // because the bubble's own z-index resolves in the root context.
  cell.style.position = 'relative'; cell.appendChild(b);
}
function showBubble(score, mainCells) {
  hideBubble();
  if (!pending.length) return;
  // Bubble goes over the positionally last letter of the word string, not
  // the last tile the player happened to drop: mainCells are in word order,
  // so their last cell is the last letter. Fall back to the pending tile
  // with the largest row/col in the play direction.
  let target = null;
  if (mainCells && mainCells.length) target = mainCells[mainCells.length - 1];
  else {
    const sameRow = pending.every(p => p.row === pending[0].row);
    const sorted = pending.slice().sort((a, b) => sameRow ? a.col - b.col : a.row - b.row);
    target = [sorted[sorted.length - 1].row, sorted[sorted.length - 1].col];
  }
  attachBubble(score, target);
}
function hideBubble() { document.querySelectorAll('.play-bubble').forEach(e => { if (e.parentElement) e.parentElement.style.zIndex = ''; e.remove(); }); }
function placeTile(r, c) {
  // v233: placement works on the opponent's turn too (pre-placement) —
  // canPlaceOrPrePlace covers both turns. A tile placed on the
  // opponent's turn is local-only and greyed until the turn flips.
  // v256: returns true when a tile was actually placed, false on an
  // early bail — the tap-to-place handler vibrates only on success.
  if (!canPlaceOrPrePlace()) return false;
  if (game.board[r][c]) return false;
  if (pending.some(p => p.row === r && p.col === c)) return false;
  const letter = game.humanRack[selectedRack];
  pending.push({ row: r, col: c, letter, rackIndex: selectedRack });
  selectedRack = null; renderGame();
  return true;
}
function recallTile(pend) {
  // No recall while a play is in flight: after tapping Play, pending
  // tiles stay on the board until the server reply lands, and tapping
  // one in that window used to briefly recall it (visually) before the
  // reply put it back. v233: recall works on the opponent's turn too,
  // for pre-placed tiles — canPlaceOrPrePlace covers both turns.
  if (playInFlight) return;
  if (!canPlaceOrPrePlace()) return;
  pending = pending.filter(p => p !== pend); renderGame();
}
$('recallBtn').onclick = () => { if (playInFlight) return; cleanupStuckDrag(); pending = []; selectedRack = null; renderGame(); };
let shuffling = false;
$('shuffleBtn').onclick = async () => {
  cleanupStuckDrag();
  if (!game || shuffling) return;
  // v198: no shuffling an empty rack (all tiles placed) — the
  // button is disabled then, so this is belt-and-braces. During an
  // optimistic play the rack already refilled (v286), so it is
  // shufflable even when every pre-play tile was placed.
  if (!optimisticPlay && game.humanRack.every((letter, idx) => !letter || pending.some(p => p.rackIndex === idx))) return;
  // Works on the player's turn AND on the opponent's turn, and when
  // out of time: the rack is the player's own rack, the shuffle
  // endpoint does not require it to be your turn, and the greyed
  // opponent-turn rack is opacity-only (not disabled).
  // While a Play is in flight the rack holds the instant refill
  // (v286) but the server has not recorded it yet, so a server
  // shuffle would be rejected for not matching the server rack:
  // shuffle all six letters locally. The reply merge below keeps
  // this order (same multiset) and syncs it to the server.
  if (optimisticPlay) {
    const letters = game.humanRack.filter(l => l);
    for (let i = letters.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [letters[i], letters[j]] = [letters[j], letters[i]]; }
    game.humanRack = letters.slice();
    // v212 (item 8): record the shuffled rack — the Play reply
    // adopts the server rack wholesale, so without this the tiles
    // snap back to pre-shuffle order. doPlay merges this onto the
    // reply instead (multiset-identical since v286's refill is the
    // recorded rack, so the merge keeps the shuffled order whole).
    pendingShuffleRack = game.humanRack.slice();
    renderGame();
    return;
  }
  const rack = [...game.humanRack];
  for (let i = rack.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [rack[i], rack[j]] = [rack[j], rack[i]]; }
  const rackEl = $('rack');
  shuffling = true;
  // Fold in: every tile slides toward the rack centre, shrinking, so the
  // tiles pass around one another instead of just popping in place.
  const fold = (tiles) => {
    const centre = rackEl.getBoundingClientRect().left + rackEl.getBoundingClientRect().width / 2;
    tiles.forEach(t => {
      const r = t.getBoundingClientRect();
      const dx = centre - (r.left + r.width / 2);
      t.style.transition = 'transform 50ms ease-in, opacity 50ms ease-in';
      t.style.transform = `translateX(${dx}px) scale(0.6)`;
      t.style.opacity = '0.6';
    });
  };
  fold([...rackEl.querySelectorAll('.tile')]);
  await new Promise(r => setTimeout(r, 60));
  // Offline games shuffle locally: the rack is the player's own, and
  // there is no server rack to agree with.
  if (game.offline) { game.humanRack = rack; renderGame(); shuffling = false; return; }
  const shuffleSeqAtSend = gameAppliedSeq;
  try {
    const sh = await api(`/api/games/${game.id}/shuffle`, { method: 'POST', body: JSON.stringify({ rack }) });
    // v212 (items 8+9): adopt the reply only if no newer state
    // applied while it was in flight (a play reply, a poll that
    // moved the game on) — adopting a stale reply would revert the
    // board and the turn to the pre-play snapshot. The server still
    // holds the shuffled rack; the play-handler rack adoption
    // reconciles it on the next play.
    if (gameAppliedSeq === shuffleSeqAtSend) { game = sh; gameAppliedSeq = gameFetchSeq; gameFetchAt = Date.now(); }
    renderGame();
    // Fold out: new tiles start collapsed at the centre and expand to
    // their new slots, so the new order is revealed by the unfold.
    const newTiles = [...$('rack').querySelectorAll('.tile')];
    const centre2 = $('rack').getBoundingClientRect().left + $('rack').getBoundingClientRect().width / 2;
    newTiles.forEach(t => {
      const r = t.getBoundingClientRect();
      const dx = centre2 - (r.left + r.width / 2);
      t.style.transition = 'none';
      t.style.transform = `translateX(${dx}px) scale(0.6)`;
      t.style.opacity = '0.6';
    });
    requestAnimationFrame(() => requestAnimationFrame(() => {
      newTiles.forEach(t => {
        t.style.transition = 'transform 70ms ease-out, opacity 70ms ease-out';
        t.style.transform = ''; t.style.opacity = '';
      });
      setTimeout(() => newTiles.forEach(t => { t.style.transition = ''; }), 90);
    }));
  } catch {
    // Shuffle failed server-side: unfold the original tiles back out.
    [...rackEl.querySelectorAll('.tile')].forEach(t => { t.style.transition = 'transform 70ms ease-out, opacity 70ms ease-out'; t.style.transform = ''; t.style.opacity = ''; });
  }
  shuffling = false;
};
function armButton(btn, label, fn, penalty) {
  // The label may be a function (the Forfeit button reads "Exit" once
  // your time expires), so resolve it at each use instead of at wiring.
  // The penalty may be a function too (v145): a free exit against a
  // bot before any moves carries no penalty, so its confirm is just
  // "SURE?" with nothing underneath.
  const getLabel = () => (typeof label === 'function' ? label() : label);
  const getPenalty = () => (typeof penalty === 'function' ? penalty() : penalty);
  return async () => {
    if (!armed[btn.id]) { armed[btn.id] = true; btn.classList.add('armed-red'); btn.innerHTML = 'SURE?<span class="penalty">' + getPenalty() + '</span>'; setTimeout(() => { armed[btn.id] = false; btn.classList.remove('armed-red'); btn.textContent = getLabel(); }, 3000); return; }
    armed[btn.id] = false; btn.classList.remove('armed-red'); btn.textContent = getLabel(); await fn();
  };
}
$('passBtn').onclick = armButton($('passBtn'), 'Pass', async () => {
  // The confirmation tap (armButton only runs this on the second
  // tap, when SURE? is showing).
  hapticLight();
  // Offline games pass locally: -30s, no server round-trip.
  if (game && game.offline) { await doLocalPass(); return; }
  // Same tap-time clock switch as Play: freeze human, start bot now.
  const tapAt = Date.now(); const clientElapsedMs = Math.max(0, tapAt - gameFetchAt);
  const prevHuman = game.clocks.human, prevFetchAt = gameFetchAt;
  // v288 (Jeff, Dec 11, 2026): a pass clears the last-word white
  // border at the tap, like v287's play highlight — server games
  // kept it until the reply (and the server never cleared it at
  // all). The last-play line moves to "passed -30s" with it.
  // Restored below if the pass fails.
  const prevLastCells = (game.lastCells || []).slice(), prevLastPlacedCells = (game.lastPlacedCells || []).slice();
  const prevLastBy = game.lastBy, prevLastHuman = game.lastHuman;
  // A pass right after the opponent's pass is the second
  // consecutive pass: the game ends by score, known at the tap.
  const passEndsGame = game.lastBy === 'bot' && !!(game.lastBot && game.lastBot.passed);
  game.lastCells = []; game.lastPlacedCells = []; game.lastBy = 'human';
  game.lastHuman = { word: null, points: 0, passed: true };
  game.clocks.human = Math.max(0, game.clocks.human - clientElapsedMs); game.clocks.turn = 'bot'; gameFetchAt = tapAt; passInFlight = true; renderGame(); tickClocks();
  if (passEndsGame) openProvisionalStatWindow('Final score', winnerByScore());
  const fromHuman = game.clocks.human;
  // v154: the runoff starts before the render (see pollBotTurn) —
  // the render's tick would snap the human clock to the post-pass
  // value first and the animation would jump it back up to fromHuman.
  try { botTurnTapTime = tapAt; game = await api(`/api/games/${game.id}/pass`, { method: 'POST', body: JSON.stringify({ clientElapsedMs }) }); gameAppliedSeq = gameFetchSeq; gameFetchAt = tapAt; pending = []; passInFlight = false; animateHumanRunoff(fromHuman, game.clocks.human); renderGame(); beginBotTurn(); }
  catch { passInFlight = false; closeProvisionalStatWindow(); game.clocks.turn = 'human'; game.clocks.human = prevHuman; gameFetchAt = prevFetchAt; game.lastCells = prevLastCells; game.lastPlacedCells = prevLastPlacedCells; game.lastBy = prevLastBy; game.lastHuman = prevLastHuman; renderGame(); }
}, '-30s');
$('forfeitBtn').onclick = armButton($('forfeitBtn'), () => forfeitLabel(), async () => {
  // The confirmation tap (armButton only runs this on the second
  // tap, when SURE? is showing).
  hapticLight();
  // Forfeiting during the countdown stops it outright (v107): the
  // countdown must never fire endCountdown on a finished game.
  cancelCountdown();
  const wasOutOfTime = humanOutOfTime();
  const wasLosing = game && game.scores && game.scores.human < game.scores.bot;
  // v138: bot game, no moves played yet — a FREE EXIT. Nothing is
  // recorded (no loss, no Elo, no Game History entry) and the game
  // goes away entirely. This check comes first: a no-move game can
  // be out of time (the clock ran down before any play) and that is
  // still a free exit, not the out-of-time path below. Persona and
  // real-player games never reach here (isFreeExitBotGame is false
  // for them — their forfeit is a loss even before the first move).
  if (isFreeExitBotGame()) {
    if (game.offline) { doLocalFreeExit(); goHome(); return; }
    let out = null, exitOk = true;
    try {
      out = await api(`/api/games/${game.id}/forfeit`, { method: 'POST' });
    } catch {
      exitOk = false;
      $('status').textContent = 'Exit needs a connection — reconnect to exit.';
      renderGame();
    }
    if (!exitOk) return;
    if (out && out.freeExit) { game = null; goHome(); return; }
    // Race: a move landed before the forfeit reached the server, so
    // the server recorded a real forfeit (a loss). Handle it as one.
    game = out; gameAppliedSeq = gameFetchSeq; gameFetchAt = Date.now(); pending = [];
    if (wasOutOfTime) { statShownGameId = game.id; goHome(); } else { renderGame(); }
    return;
  }
  // Out of time + losing (v123, item 3 — was "Leave", now "Exit").
  // You exit to the main menu at once (no stat window — you are
  // done); the loss and Elo move are recorded, and a real opponent
  // keeps playing the game out. A bot game has no one to play out,
  // so Exit there ends the game outright, same as a forfeit.
  if (wasOutOfTime && wasLosing) {
    statShownGameId = game.id;
    if (game.offline) { doLocalForfeit(); goHome(); return; }
    try { await api(`/api/games/${game.id}/leave`, { method: 'POST' }); } catch (e) { /* leave anyway: the loss is recorded on the next load */ }
    goHome();
    return;
  }
  // v308 (Jeff, Dec 15, 2026): the mirror of the out-of-time exit —
  // the OPPONENT's time expired and you are WINNING: "Exit" ends
  // the game as YOUR win (winner by score), no stat window, home
  // at once. Offline games end locally; online games end through
  // /time-expired, which the server validates as the byoyomi state
  // (one clock at 0, the other running) and ends 'Shot clock
  // expired', winner by score — the same end the countdown would
  // have produced. Losing or tied stays "Forfeit" (forfeitLabel).
  // byoyomiEnding + clearByoyomi stop the live 9s countdown from
  // firing endByoyomiGame while the POST is in flight; a failed
  // POST drops the guard so the tick re-arms and the game goes on.
  if (oppOutOfTimeWinning()) {
    byoyomiEnding = true; clearByoyomi();
    if (game.offline) { statShownGameId = game.id; endLocalGame('Shot clock expired', 'human'); goHome(); return; }
    try {
      const out = await api(`/api/games/${game.id}/time-expired`, { method: 'POST' });
      game = out; gameAppliedSeq = gameFetchSeq; gameFetchAt = Date.now(); pending = [];
      statShownGameId = game.id; goHome();
    } catch (e) {
      byoyomiEnding = false;
      $('status').textContent = (isNetworkError(e) || isOffline()) ? 'Exit needs a connection — reconnect to exit.' : 'Exit is not available right now — the game continues.';
      renderGame();
    }
    return;
  }
  // Offline games forfeit locally: the forfeiter loses, no server call.
  if (game && game.offline) { doLocalForfeit(); return; }
  let forfeitOk = true;
  // v288: a forfeit end is known at the tap (opponent wins, 'By
  // forfeit', current scores) — stat window up now, numbers
  // patched by the reply. Out-of-time exits show no window at
  // all (goHome below), so they never open one.
  if (!wasOutOfTime) openProvisionalStatWindow('By forfeit', 'bot');
  try {
    game = await api(`/api/games/${game.id}/forfeit`, { method: 'POST' });
  } catch {
    closeProvisionalStatWindow();
    // Offline mid-game (v116): a server game cannot forfeit without
    // the server — say so instead of dying silently. Bot games never
    // reach here (always native).
    forfeitOk = false;
    $('status').textContent = 'Forfeit needs a connection — reconnect to forfeit.';
    renderGame();
  }
  if (!forfeitOk) return;
  gameAppliedSeq = gameFetchSeq; gameFetchAt = Date.now(); pending = [];
  if (wasOutOfTime) {
    // Exit: the loss and Elo move are recorded server-side, but there
    // is no stat window — leave straight to the main menu. Marking the
    // stats as shown for this game stops renderGame from popping the
    // window on the finished game.
    statShownGameId = game.id;
    goHome();
  } else {
    renderGame();
  }
}, () => {
  if (isFreeExitBotGame()) return '';
  // v308: the opponent-out-of-time exit ends the game as YOUR win.
  if (oppOutOfTimeWinning()) return 'you win';
  return 'you lose';
});
async function doPlay() {
  // Unstick first, and clear the drag's click-suppression flag: after a
  // drag, suppressNextClick stayed true until an empty cell was tapped,
  // and the Play tap itself was the thing that had to wait for a
  // validation round-trip to show any feedback.
  cleanupStuckDrag(); suppressNextClick = false;
  if (!game || game.clocks.turn !== 'human' || !pending.length || playInFlight || isOnlineGameDropped()) { queuedPlayFired = false; return; }
  // v234: a real Play consumes any armed pre-play — the move is being
  // played now, so it is no longer armed (maybeFirePrePlay already
  // clears it, but a manual tap on the human turn must too).
  prePlayArmed = null;
  // A real Play — the guard above already filtered out taps that do
  // nothing (not your turn, no tiles placed, already in flight).
  // v252: a queued move fired by maybeFirePrePlay is not a tap, so it
  // gets no tap buzz — its buzz is the success buzz below (turn buzz
  // + success buzz = 2 total, as Jeff asked).
  if (!queuedPlayFired) hapticLight();
  // Offline games play locally: authoritative local validation, no POST.
  if (game.offline) { await doLocalPlay(); return; }
  // A Play tap with no valid word does nothing: when the verdict for
  // these exact placements is known and invalid, return before any clock
  // switch, rack change, render, or server call. When the verdict is
  // unknown (validation still in flight or the word list not loaded yet),
  // fall through and let the server decide authoritatively.
  const tapKey = JSON.stringify(pending.map(p => [p.row, p.col, p.letter]));
  if (lastValidate && lastValidatePlacements === tapKey && !lastValidate.valid) return;
  // Do NOT wait for a validation round-trip: the server play call
  // validates authoritatively and will error if the play is truly
  // invalid. Waiting made the first tap look dead (no feedback at all
  // until validate returned), so users tapped again or tapped elsewhere
  // and only then saw the play go through.
  // Clock switch happens AT THE TAP, not at the server reply: freeze
  // the human clock at its tap-time value and start the bot clock
  // ticking from the tap, via tickClocks only (no full render, so no
  // validation round-trip re-enables Play mid-flight). Before this,
  // the 100ms interval kept ticking the human clock for the whole
  // Play POST (sometimes ~1s), and the bot clock only started when
  // the reply landed.
  const tapAt = Date.now();
  const clientElapsedMs = Math.max(0, tapAt - gameFetchAt);
  const prevHuman = game.clocks.human, prevFetchAt = gameFetchAt;
  const prevScore = game.scores.human, prevLastHuman = game.lastHuman, prevLastBy = game.lastBy, prevRack = game.humanRack.slice();
  const prevLastCells = (game.lastCells || []).slice(), prevLastPlacedCells = (game.lastPlacedCells || []).slice();
  // v157: the move is committed at the tap — refresh the 9s now, not
  // when the POST returns, or a slow round-trip could expire a
  // countdown the player had already beaten. A failed Play restores
  // the pre-tap state below, and the fresh window stands for the
  // re-attempt.
  // v259 (item 1): capture the shot clock's remaining seconds at
  // the tap, BEFORE the reset below — the server records it on the
  // moveLog entry so the review can show it at this step. Only
  // when the human is the countdown player; otherwise null and the
  // server stores no field.
  const tapByoyomi = (byoyomiSide === 'human') ? Math.max(1, Math.ceil((byoyomiEndsAt - Date.now()) / 1000)) : null;
  resetByoyomi('human');
  game.clocks.human = Math.max(0, game.clocks.human - clientElapsedMs);
  // The turn only flips to the opponent at the tap when they still
  // have time: with their clock already at 0 there is no bot turn
  // at all (the server keeps the turn with the human), so flipping
  // here flashed "Waiting for your opponent." for the split second
  // until the reply landed.
  const botHasTime = game.clocks.bot > 0;
  if (botHasTime) game.clocks.turn = 'bot';
  gameFetchAt = tapAt;
  // Score immediately at the tap, not when the Play POST returns: the
  // validation verdict for these exact placements already carries the
  // score (including bonuses), so add it now and show the played words
  // below the clock. The server reply then replaces the whole game
  // object with the authoritative score, so there is no double count;
  // a failed Play restores the pre-tap score and last play below.
  // v237: only when the verdict is known fresh. updateStatus re-runs
  // the local validation synchronously against the CURRENT board in
  // the turn-flip render, so with the dictionary loaded lastValidate
  // is the fire-time value. Without it, the verdict may still be the
  // queue-time one from before the opponent's move (the async server
  // validation has not landed yet) — scoring optimistically from it
  // would briefly show the stale queue-time value for a queued move
  // whose worth changed. Skip the optimistic add then; the reply
  // sets the authoritative score moments later.
  const pendKey = JSON.stringify(pending.map(p => [p.row, p.col, p.letter]));
  // v332: read the primed answer NOW, while the rack is still the
  // pre-move rack the prime was keyed on (the refill below changes
  // it). When the turn's scan has landed, the optimal tag is decided
  // at the tap — no ~0.5s wait for the worker.
  const primedBest = turnOptimalFor(game);
  if (localWords && lastValidate && lastValidate.valid && lastValidatePlacements === pendKey) {
    game.scores.human += lastValidate.score;
    game.lastHuman = { word: lastValidate.mainWord, points: lastValidate.score, bonus: lastValidate.bonus, isDuello: lastValidate.isDuello, bingo: lastValidate.bingo, isOptimal: primedBest != null && lastValidate.score === primedBest, words: (lastValidate.words || []).map(w => w.word) };
    game.lastBy = 'human'; // v280: the optimistic lastHuman is the most recent move — lastBy must say so, or the v280 last-play pick shows the opponent's stale move until the reply lands.
  }
  // v286 (Jeff, Dec 11, 2026): the deck repopulates INSTANTLY at the
  // tap. The old code blanked the played slots until the Play POST
  // returned (a client-drawn refill used to flicker when the server
  // reply replaced it with different letters). Now the client draws
  // the refill with the exact server rules (optRefillRack) and sends
  // it as refillRack; the server validates it (unplayed slots
  // unchanged, >=2 vowels/consonants, never 3 of a letter, the
  // vowel/consonant need pattern) and records those exact letters,
  // so what shows at the tap is what stays — no blanks, no swap.
  // The slots refilled are the rackIndex-matched ones (v212, item 8:
  // indexOf grabbed the FIRST twin, so with a duplicated letter the
  // dragged tile popped back into the rack and the twin's slot went
  // blank instead).
  let refillRack = null;
  {
    const remaining = game.humanRack.slice(); const usedIndices = [];
    for (const pl of pending) { let idx = -1; if (Number.isInteger(pl.rackIndex) && pl.rackIndex >= 0 && pl.rackIndex < remaining.length && remaining[pl.rackIndex] === pl.letter) idx = pl.rackIndex; else idx = remaining.indexOf(pl.letter); if (idx >= 0) { usedIndices.push(idx); remaining[idx] = null; } }
    refillRack = optRefillRack(prevRack, usedIndices);
    game.humanRack = refillRack.slice();
    optimisticPlay = true;
  }
  // v287 (Jeff, Dec 11, 2026): the last-word white ring moves AT THE
  // TAP, like the score and the refill. It used to wait for the Play
  // reply (lastPlacedCells only arrived with the server game), so the
  // previous word kept its white border for the whole round-trip
  // after the newer word was already on the board. The placements
  // are known exactly at the tap, so the highlight needs no verdict;
  // renderGame rings these pending tiles white while optimisticPlay
  // is set, and the reply's authoritative cells replace them
  // identically. A failed Play restores the pre-tap highlight below.
  game.lastPlacedCells = pending.map(p => [p.row, p.col]);
  game.lastCells = (localWords && lastValidate && lastValidate.valid && lastValidatePlacements === pendKey && lastValidate.mainCells && lastValidate.mainCells.length)
    ? lastValidate.mainCells.map(([r, c]) => [r, c])
    : game.lastPlacedCells.slice();
  // v277 (Jeff, Dec 9, 2026): immediate optimal tag — kick off the
  // best-move scan for the pre-move position in the background (the
  // solver worker, off the main thread) at the tap, concurrent with
  // the Play POST. The reply's lastHuman carries isOptimal=false
  // until the server's deferred scan lands (~5s, next poll); the
  // local determination sets the tag as soon as the worker answers.
  // NOT awaited — the POST and the reply apply on their own timing,
  // and the worker never blocks the UI. Score-based: a tie with the
  // best score counts as optimal, the same comparison the server
  // makes (played score === best score, never move identity).
  // v332: when the prime has already answered (primedBest != null)
  // the tag is decided above, at the tap — the deferred scan below
  // only runs when the prime hasn't landed yet.
  const optRec = { gameId: game.id, word: null, score: null, prevLast: prevLastHuman, bestScore: primedBest, at: Date.now() };
  if (localWords && lastValidate && lastValidate.valid && lastValidatePlacements === pendKey) { optRec.word = lastValidate.mainWord; optRec.score = lastValidate.score; }
  localOptimal = optRec;
  if (primedBest == null) {
    const optPreBoard = game.board.map((row) => row.slice());
    optPreBoard.__premiums = game.premiums;
    const optPreRack = prevRack.slice();
    const optPreFirst = game.isFirst;
    solveMoves(optPreBoard, optPreRack, optPreFirst, false).then((best) => {
      if (localOptimal !== optRec) return; // a newer move superseded this one
      optRec.bestScore = (best && best.length) ? best[0].score : null;
      if (optRec.bestScore != null && applyLocalOptimalToGame(game)) renderGame();
    }).catch(() => {});
  }
  // Highlight the opponent's scoreboard AT THE TAP, not when the Play
  // POST returns: render now so the .active border flips immediately.
  playInFlight = true;
  renderGame();
  $('playBtn').disabled = true; $('playBtn').classList.remove('validating', 'play-valid', 'play-invalid');
  $('status').textContent = botHasTime ? waitingStatus() : 'Your move.'; tickClocks();
  try {
    botTurnTapTime = tapAt;
    // v253 diag: the tap-time frozen human clock (set just above) —
    // the value the client will display against the server's settled
    // reply below.
    const diagTapHuman = game.clocks.human;
    game = await api(`/api/games/${game.id}/play`, { method: 'POST', body: JSON.stringify({ placements: pending.map(p => ({ row: p.row, col: p.col, letter: p.letter, rackIndex: p.rackIndex })), rack: prevRack, refillRack, clientElapsedMs, byoyomiRemaining: tapByoyomi }) });
    // v253 diag (background only): the tap-time human clock vs the
    // server's settled value after the play. A gap >10s is a real
    // divergence and is logged to the server, silently (same 10s bar
    // as the poll hook — the server's small start-of-game settle
    // must not fire the diagnostic). The 240000 value only picks
    // the KIND.
    if (game.clocks) {
      const diagGap = Math.abs(diagTapHuman - game.clocks.human);
      if (diagGap > 10000) {
        const diagIs240000 = diagTapHuman === 240000;
        sendClientDiag({ kind: diagIs240000 ? 'clock-240000' : 'clock-play', gameId: game.id, displayedHuman: diagTapHuman, displayedTextMs: parseClockText($('clockHuman') ? $('clockHuman').textContent : null), serverHuman: game.clocks.human, serverBot: game.clocks.bot, turn: game.clocks.turn, gameFetchAt, lastBotPollAt, botTimerSet: botTimer !== null, countdownActive, at: Date.now() });
      }
    }
    // This reply is the newest state: invalidate every fetch sent
    // before it, so a slow pre-play GET landing after the reply can
    // no longer overwrite the board with the pre-play snapshot.
    gameAppliedSeq = gameFetchSeq;
    // Keep the bot clock ticking from the tap, not from the reply:
    // gameFetchAt stays at tapAt, so the bot display does not jump
    // back up by the POST duration when the reply lands.
    // v212 (item 8): a Shuffle tapped while this Play was in flight
    // shuffled the rack locally — merge that order onto the reply
    // instead of letting the reply snap the tiles back to
    // pre-shuffle order. Since v286 the recorded rack is the full
    // instant refill (the same letters the server recorded), so the
    // merge keeps the shuffled order whole. The multiset guard falls
    // back to the reply rack wholesale if the two disagree, so a
    // merge can never duplicate or lose a letter.
    if (pendingShuffleRack) {
      const rec = pendingShuffleRack; pendingShuffleRack = null;
      const kept = rec.filter(l => l);
      const replyAtKept = rec.map((l, i) => (l ? game.humanRack[i] : null)).filter(l => l);
      if (kept.length === replyAtKept.length && [...kept].sort().join('') === [...replyAtKept].sort().join('')) {
        game.humanRack = game.humanRack.map((l, i) => (rec[i] ? rec[i] : l));
        // The server still holds the pre-shuffle order: sync the
        // merged rack so a later shuffle does not 400 on a mismatch.
        syncRackOrder(game.humanRack.slice());
      }
    }
    gameFetchAt = tapAt; pending = []; optimisticPlay = false; cleanupStuckDrag(); $('rack').classList.add('instant'); renderGame(); setTimeout(() => $('rack').classList.remove('instant'), 100); beginBotTurn(); loadMe();
    // v252: a queued move that processed gives its second buzz here
    // (the turn buzz already fired at the flip). A manual Play never
    // sets the flag, so it never double-buzzes.
    if (queuedPlayFired) { queuedPlayFired = false; hapticLight(); }
  } catch (e) {
    // Play failed: restore the human turn, its pre-tap clock, and the
    // pre-tap score / last play (undoing the optimistic score above).
    queuedPlayFired = false; // v252: a failed queued move never buzzes.
    game.clocks.turn = 'human'; game.clocks.human = prevHuman; gameFetchAt = prevFetchAt;
    game.scores.human = prevScore; game.lastHuman = prevLastHuman; game.lastBy = prevLastBy; game.humanRack = prevRack; game.lastCells = prevLastCells; game.lastPlacedCells = prevLastPlacedCells; optimisticPlay = false; pendingShuffleRack = null; // v212 (item 8): a failed play restores the pre-tap rack, so the in-flight shuffle is lost with it — the record must not merge onto a later play's reply.
    if (localOptimal === optRec) localOptimal = null; // v277: the failed move never landed — drop its pending determination.
    $('status').textContent = (e.invalidWords && e.invalidWords.length) ? invalidWordsStatus(e.invalidWords) : sentence(String(e.message || '').slice(0, 48));
    // v237: same as doLocalPlay — clear playInFlight BEFORE the
    // failure render, or renderGame derives yourTurn=false and
    // Recall stays disabled with the invalid tiles still on the
    // board. The finally below re-assigns false.
    playInFlight = false;
    renderGame();
  }
  finally { playInFlight = false; }
}
// Fire on pointerdown, not only on click: after a drag, iOS can swallow
// the synthesised click for the first tap, which is exactly the
// "double-tap or tap elsewhere first" pattern. Pointerdown fires on the
// first touch, and the following click is ignored so one tap = one play.
let playPointerAt = 0;
// v234: the Play button is also the Queue / Cancel button on the
// opponent's turn — a tap there arms or disarms instead of playing.
// (The button label and state are set by setPlayState; this routes
// the tap to the right action.)
function onPlayBtnTap() {
  if (prePlayArmed) { disarmPrePlay(); return; }
  if (canArmPrePlay()) { armPrePlay(); return; }
  doPlay();
}
$('playBtn').addEventListener('pointerdown', e => { playPointerAt = Date.now(); onPlayBtnTap(); });
$('playBtn').addEventListener('click', e => { if (Date.now() - playPointerAt < 1000) return; onPlayBtnTap(); });
let statDelayTimer = null, statShownGameId = null;
// v288: a provisional stat window — opened the instant a game end
// is known locally (forfeit tap, shot-clock expiry, both clocks
// at 0, second consecutive pass) with the exact winner, score,
// and reason, before the server reply confirms it. Best/longest/
// optimal and the Elo moves are NOT knowable client-side for a
// server game (moves are never serialized mid-game, and the Elo
// delta is computed from fresh ratings at endGame), so they show
// as placeholders ('—' / blank, same layout) and the authoritative
// reply patches them in place — never a wrong number. The game
// object identity distinguishes optimistic renders (same object)
// from authoritative replies/polls (fresh object) in renderGame.
let provisionalStatGameId = null, provisionalStatGameObj = null;
// v320 (Jeff, Dec 17, 2026): whether a clock was already at 0 when the
// provisional window opened. A fresh ACTIVE object only proves the
// local end call wrong when the 0 that ended the game has risen again
// (the v258 Barbara correction); a forfeit / double-pass end has no
// clock at 0, and its POST — not a poll — decides it, so it must never
// close on a fresh object. See the close gate in renderGame.
let provisionalStatHadClockAtZero = false;
// v309 (Jeff, Dec 15, 2026): the provisional window shows the real Elo
// moves at once instead of blank placeholders. The delta is exactly
// computable client-side — same formula as engine.eloDelta (K=32) and
// the same inputs the server's endGame uses (your fresh Elo from
// game.player.elo, the opponent's stored Elo from game.botElo, both
// already in viewer terms in the serialized game), so it matches the
// authoritative patch in the normal case; Fishstick moves nobody (0).
// Best/longest/optimal stay placeholders: moves are never serialized
// mid-game, so they are not knowable until the reply lands.
function eloDeltaLocal(me, opp, actual) {
  const expected = 1 / (1 + Math.pow(10, (opp - me) / 400));
  return Math.round(32 * (actual - expected));
}
function openProvisionalStatWindow(reason, winnerSide) {
  if (!game || game.offline || game.status !== 'active') return false;
  if ($('gameScreen') && $('gameScreen').classList.contains('hidden')) return false;
  if (statShownGameId === game.id || provisionalStatGameId === game.id) return false;
  provisionalStatGameId = game.id; provisionalStatGameObj = game;
  provisionalStatHadClockAtZero = game.clocks.human <= 0 || game.clocks.bot <= 0;
  // v309: the game just ended, so the review origin IS this game —
  // the Play Again button belongs on the provisional window too,
  // not only on the patched one (its 10s deadline is stamped at
  // this first show, the true end of the match).
  reviewOrigin = 'game';
  const blank = () => ({ best: null, longest: null, optimal: null, total: 0 });
  // v309: real Elo moves now (see above); null only if an input is
  // missing, in which case the patch fills them as before.
  const actual = winnerSide === 'human' ? 1 : winnerSide === 'bot' ? 0 : 0.5;
  const meElo = game.player && typeof game.player.elo === 'number' ? game.player.elo : null;
  const oppElo = typeof game.botElo === 'number' ? game.botElo : null;
  const d = (game.botType === 'fishstick') ? 0 : (meElo != null && oppElo != null ? eloDeltaLocal(meElo, oppElo, actual) : null);
  showStatWindow({ reason, winner: winnerSide, scores: { human: game.scores.human, bot: game.scores.bot }, human: blank(), bot: blank(), eloDeltaHuman: d, eloDeltaBot: d == null ? null : -d }, { provisional: true });
  return true;
}
function closeProvisionalStatWindow() {
  if (!provisionalStatGameId) return;
  const gid = provisionalStatGameId;
  provisionalStatGameId = null; provisionalStatGameObj = null; provisionalStatHadClockAtZero = false;
  // The game did not end after all: let the real finish show the
  // window, and do not let the false alarm eat the Play Again
  // window (its deadline was stamped at the provisional open).
  if (statShownGameId === gid) statShownGameId = null;
  if (playAgainDeadlineGameId === gid) { playAgainDeadlineGameId = null; playAgainDeadline = 0; }
  // v309: the end didn't happen, so the review origin is not this
  // game — put it back, or a later review exit would go home
  // instead of back to its list.
  if (game && game.status === 'active') reviewOrigin = 'gamelog';
  clearPlayAgainHideTimer();
  if (!$('statWindow').classList.contains('hidden')) { $('statWindow').classList.add('hidden'); $('gameDim').classList.remove('dimmed'); }
}
function clearStatDelay() { if (statDelayTimer) { clearTimeout(statDelayTimer); statDelayTimer = null; } }
// v258 (Jeff, Dec 6, 2026): Play Again after an online/friends
// match (persona/human) lives only 10 seconds from the end of the
// match, then disappears. The deadline is keyed by game id — not
// the game object, which a poll can replace — so closing and
// reopening the stat window (Stats in the review) after the 10s
// still hides it. Bots (Doppelgänger/Fishstick) never get a
// deadline: Play Again stays always available for them.
const PLAY_AGAIN_WINDOW_MS = 10000;
let playAgainDeadline = 0, playAgainDeadlineGameId = null, playAgainHideTimer = null;
function clearPlayAgainHideTimer() { if (playAgainHideTimer) { clearTimeout(playAgainHideTimer); playAgainHideTimer = null; } }
// The stat window shows instantly on every finish now (Nov 5,
// 2026): when both clocks hit 0 the window comes up at once
// instead of showing the final board for 3s first. The old 3s
// timeout delay and its isTimeoutFinish check are gone; the
// statDelayTimer machinery stays as a harmless guard (startGame
// and navigation still clear it) but nothing ever sets it.
// v234 (Jeff, Dec 3, 2026): the Optimal moves tally is plain,
// non-interactive text — the v148 list is gone (no handler, no
// pointer cursor, no list to open). The count still displays.
function showStatWindowDelayed(stats) {
  if (!game || statShownGameId === game.id || statDelayTimer) return;
  showStatWindow(stats);
}
function showStatWindow(stats, opts) {
  // A game just ended, so Elos moved and cached Global Ranks are
  // stale — clear them here (Play Again starts a new game without
  // going home, so the refresh there alone would miss it).
  rankCache.clear();
  clearStatDelay(); if (game) statShownGameId = game.id;
  // v309 (Jeff, Dec 15, 2026): the last-play point bubble (.play-bubble,
  // z-index:50) paints ABOVE this window (z-index:10) — it resolves in
  // the root stacking context, so a gold "2" showed through on top of
  // the stat cards. Hide it while the window is open; the renderGame
  // tail only re-attaches it while the window is hidden, so dismissing
  // the window to review the final board brings it back.
  hideBubble();
  const w = $('statWindow'); w.classList.remove('hidden');
  // v234: Play Again lives on the end-of-game stat window only — not
  // in a history/profile review (a review is history, not a game just
  // finished). A game that just ended has reviewOrigin 'game' —
  // renderGame flips reviewMode to true the moment it finishes, so
  // !reviewMode is always false by the time this runs.
  // v288: the authoritative patch of a provisional window must
  // not cancel a rematch the player already started from it.
  if (!opts || !opts.patch) cancelRematch();
  // v258 (Jeff, Dec 6, 2026): Play Again is always available after
  // a bot game (Doppelgänger/Fishstick), but after an online/friends
  // match (persona/human) it lives only 10 seconds from the end of
  // the match, then disappears. The deadline is stamped the first
  // time this window shows for the game — the window opens just
  // after the game ends, so that IS the end of the match — and it
  // is keyed by game id, so closing and reopening the window
  // (Stats in the review) after the 10s still hides it. A
  // history/profile review never shows it (reviewOrigin !== 'game').
  const isBotGame = game && (game.botType === 'fishstick' || game.botType === 'competitive');
  let showPlayAgain = reviewOrigin === 'game' && game && (game.status === 'finished' || (opts && opts.provisional));
  if (showPlayAgain && !isBotGame) {
    if (playAgainDeadlineGameId !== game.id) { playAgainDeadlineGameId = game.id; playAgainDeadline = Date.now() + PLAY_AGAIN_WINDOW_MS; }
    showPlayAgain = Date.now() < playAgainDeadline;
  }
  $('statPlayAgainBtn').classList.toggle('hidden', !showPlayAgain);
  // While the window sits open, hide the button the moment the 10s
  // runs out (bots never arm this). The game-id guard keeps a stale
  // timer from hiding a later game's button.
  clearPlayAgainHideTimer();
  if (showPlayAgain && !isBotGame) {
    const gid = game.id, deadline = playAgainDeadline;
    playAgainHideTimer = setTimeout(() => {
      playAgainHideTimer = null;
      if (game && game.id === gid && !$('statWindow').classList.contains('hidden')) $('statPlayAgainBtn').classList.add('hidden');
    }, Math.max(0, deadline - Date.now()));
  }
  setRematchStatus('');
  $('gameDim').classList.add('dimmed');
  const isPersonaGame = game && game.botType === 'persona';
  const isHumanGame = game && game.botType === 'human';
  const botLabel = (game && game.botType === 'fishstick') ? 'Fishstick' : isPersonaGame ? (game.persona?.firstName || 'Player') : isHumanGame ? (game.opponent?.firstName || 'Player') : 'Doppelgänger';
  const humanLabel = (me && me.firstName) ? me.firstName : 'You';
  // Winner is the game's recorded result, not the score comparison:
  // a forfeit is a loss even when the forfeiter is ahead on points.
  // stats.winner comes from the server; the reason check covers any
  // older payload without it.
  const winnerSide = stats.winner || (stats.reason === 'By forfeit' ? 'bot' : null);
  $('statWinner').textContent = winnerSide === 'human' ? humanLabel + ' wins' : winnerSide === 'bot' ? botLabel + ' wins' : winnerSide === 'draw' ? 'Draw' : (stats.scores.human > stats.scores.bot ? humanLabel + ' wins' : stats.scores.bot > stats.scores.human ? botLabel + ' wins' : 'Draw');
  $('statScore').textContent = `${stats.scores.human}–${stats.scores.bot}`;
  $('statReason').textContent = sentence(stats.reason || '');
  const fmtMove = (d, v) => v >= 0 ? '+' + v : '' + v;
  // A Fishstick match that moves your rating by nothing shows no
  // Elo change at all: the +0 is noise (losing to the 3000-rated
  // engine costs 0), and Fishstick's own move is already blank.
  // A real move — a draw (+16) or a win — still shows.
  const humanDelta = stats.eloDeltaHuman;
  if (humanDelta == null) {
    // v288 provisional: blank placeholder (min-height in CSS
    // holds the layout; the patch fills the real move in place).
    $('eloMoveHuman').textContent = '\u00a0';
    $('eloMoveHuman').className = 'elo-move';
  } else if (game && game.botType === 'fishstick' && humanDelta === 0) {
    $('eloMoveHuman').textContent = '';
    $('eloMoveHuman').className = 'elo-move';
  } else {
    $('eloMoveHuman').textContent = fmtMove(null, humanDelta);
    $('eloMoveHuman').className = 'elo-move ' + (humanDelta < 0 ? 'neg' : 'pos');
  }
  // Both Elo moves show for a human-vs-human match, and personas
  // count as humans: their rating moves opposite yours, so it is
  // shown like yours. A real opponent's move shows the same way.
  // For Doppelgänger and Fishstick the bot move stays blank.
  if ((isPersonaGame || isHumanGame) && stats.eloDeltaBot == null) {
    $('eloMoveBot').textContent = '\u00a0';
    $('eloMoveBot').className = 'elo-move';
  } else if (isPersonaGame || isHumanGame) {
    $('eloMoveBot').textContent = fmtMove(null, stats.eloDeltaBot ?? 0);
    $('eloMoveBot').className = 'elo-move ' + ((stats.eloDeltaBot ?? 0) < 0 ? 'neg' : 'pos');
  } else {
    $('eloMoveBot').textContent = '';
    $('eloMoveBot').className = 'elo-move';
  }
  // (Fishstick games show no Elo change at all, so both pfps centre.)
  // (The provisional NBSP placeholder is truthy, so it stays
  // visible and holds the layout until the patch lands.)
  $('eloMoveHuman').classList.toggle('hidden', !$('eloMoveHuman').textContent);
  $('eloMoveBot').classList.toggle('hidden', !$('eloMoveBot').textContent);
  const row = (label, h, b) => `<div class="stat-row"><span class="stat-label">${label}</span><span>${h}</span><span>${b}</span></div>`;
  const best = (x) => x.best ? `${x.best.word} (<span class="num">${x.best.score}</span>)` : '—';
  const longest = (x) => x.longest ? `${x.longest.word} (<span class="num">${x.longest.word.length}</span>)` : '—';
  const opt = (x) => x.optimal == null ? '—' : `${x.optimal}/${x.total}`;
  const box = (name, pfp, st, noPhoto, clearBg, side) => `<div class="stat-box"><div class="stat-box-head"><span class="pfp${noPhoto ? ' no-photo' : ''}${clearBg ? ' clear-bg' : ''}">${pfp}</span><span class="stat-box-name">${name}</span></div><div><span class="stat-label">Best word:</span><br><span class="stat-val">${best(st)}</span></div><div><span class="stat-label">Longest word:</span><br><span class="stat-val">${longest(st)}</span></div><div><span class="stat-label">Optimal moves:</span><br><span class="stat-val num opt-tally">${opt(st)}</span></div></div>`;
  const humanPfp = (() => { try { return pfpHTML(me); } catch { return ''; } })();
  // A persona with no photo gets the silhouette in the stat box and
  // the top pfp too (same reasoning as the scoreboard: a person
  // without a photo, not Doppelgänger).
  const botPfpBox = game.botType === 'fishstick' ? '<img src="/assets/fishstick.png?v=1" alt="Fishstick">' : isPersonaGame && usablePhoto(game.persona) ? `<img src="${game.persona.photoData}" alt="">` : isHumanGame && usablePhoto(game.opponent) ? `<img src="${game.opponent.photoData}" alt="">` : isPersonaGame || isHumanGame ? silhouetteSVG(36) : '🤖';
  const botNoPhoto = (isPersonaGame && !usablePhoto(game.persona)) || (isHumanGame && !usablePhoto(game.opponent));
  // v135: clear-bg for the stat-box bot pfp on a Doppelgänger game
  // too (its pfp is the 🤖 emoji), so the robot sits straight on the
  // stat-box background with no grey circle, same as Fishstick.
  $('statGrid').innerHTML = box(humanLabel, humanPfp, stats.human, !usablePhoto(me), false, 'human') + box(botLabel, botPfpBox, stats.bot, botNoPhoto, game.botType === 'fishstick' || game.botType === 'competitive', 'bot');
  if (game.botType === 'fishstick') $('statBotPfp').innerHTML = '<img src="/assets/fishstick.png?v=1" alt="Fishstick">';
  else if (isPersonaGame && usablePhoto(game.persona)) $('statBotPfp').innerHTML = `<img src="${game.persona.photoData}" alt="">`;
  else if (isHumanGame && usablePhoto(game.opponent)) $('statBotPfp').innerHTML = `<img src="${game.opponent.photoData}" alt="">`;
  else if (isPersonaGame) $('statBotPfp').innerHTML = silhouetteSVG(44);
  else if (isHumanGame) $('statBotPfp').innerHTML = silhouetteSVG(44);
  else $('statBotPfp').textContent = '🤖';
  $('statBotPfp').classList.toggle('no-photo', botNoPhoto);
  $('statBotPfp').classList.toggle('clear-bg', game.botType === 'fishstick');
  // No add-friend icon here any more (Nov 5, 2026): tapping a name
  // opens that person's profile window instead. Persona and real
  // games for the opponent (bots have no profile); games started
  // before v44 carry no persona username, so that name is not
  // tappable. Your own name opens your profile too (no add button
  // on it).
  const boxes = $('statGrid').querySelectorAll('.stat-box');
  const humanNameEl = boxes[0] && boxes[0].querySelector('.stat-box-name');
  if (humanNameEl && me) {
    humanNameEl.style.cursor = 'pointer';
    const humanFullName = [me.firstName, me.lastName].filter(Boolean).join(' ') || humanLabel;
    humanNameEl.onclick = () => openPersonModal({ name: humanFullName, username: me.username, elo: (reviewMode && game.eloBeforeHuman != null) ? game.eloBeforeHuman : (game.player ? game.player.elo : me.elo), photoData: me.photoData || null, isYou: true, isPersona: false, pro: !!(me && me.pro) });
  }
  const botUsername = isPersonaGame ? game.persona?.username : isHumanGame ? game.opponent?.username : null;
  if (botUsername) {
    const oppInfo = isHumanGame ? game.opponent : game.persona;
    const botFullName = [oppInfo.firstName, oppInfo.lastName].filter(Boolean).join(' ') || botLabel;
    const oppPerson = { name: botFullName, username: botUsername, elo: (reviewMode && game.eloBeforeBot != null) ? game.eloBeforeBot : game.botElo, photoData: oppInfo?.photoData || null, isYou: false, isPersona: isPersonaGame, pro: !!(oppInfo && oppInfo.pro) };
    const oppNameEl = boxes[1] && boxes[1].querySelector('.stat-box-name');
    if (oppNameEl) {
      oppNameEl.style.cursor = 'pointer';
      oppNameEl.onclick = () => openPersonModal(oppPerson);
    }
    // The larger top pfp opens the same profile window, as does the
    // smaller one in the stat box. Bots have no profile, so this
    // stays persona games only.
    const oppTopPfp = $('statBotPfp');
    if (oppTopPfp) { oppTopPfp.style.cursor = 'pointer'; oppTopPfp.onclick = () => openPersonModal(oppPerson); }
    const oppBoxPfp = boxes[1] && boxes[1].querySelector('.stat-box-head .pfp');
    if (oppBoxPfp) { oppBoxPfp.style.cursor = 'pointer'; oppBoxPfp.onclick = () => openPersonModal(oppPerson); }
  }
  // A challenge that arrived during the game waited until it ended:
  // check now so its window pops up at once instead of on the next
  // 5-second poll.
  checkIncomingChallenges();
}
// v182: the Back button in a review does exactly what tapping the
// backdrop does — close the stats window back to the board view.
function closeStatWindow() { clearStatDelay(); clearPlayAgainHideTimer(); cancelRematch(); $('statWindow').classList.add('hidden'); $('gameDim').classList.remove('dimmed'); }
$('statWindow').addEventListener('click', e => { if (e.target === $('statWindow')) closeStatWindow(); });
$('statBackBtn').onclick = closeStatWindow;
// v234: Play Again (blue, full width, above Back). Bots start again
// at once; a persona answers a simulated challenge after 3s (accepts
// 2 times in 3); a real opponent gets a challenge popup to accept.
let rematchTimer = null, rematchChallengeId = null, rematchWaiting = false;
function setRematchStatus(text) {
  const el = $('statPlayAgainStatus');
  if (!text) { el.classList.add('hidden'); el.textContent = ''; return; }
  el.textContent = text; el.classList.remove('hidden');
}
function cancelRematch() {
  if (rematchTimer) { clearTimeout(rematchTimer); rematchTimer = null; }
  if (rematchChallengeId) { const id = rematchChallengeId; rematchChallengeId = null; api(`/api/challenges/${id}/cancel`, { method: 'POST' }).catch(() => {}); }
  rematchWaiting = false;
  const b = $('statPlayAgainBtn');
  if (b) { b.disabled = false; b.textContent = 'Play Again'; }
}
// v270: hide the stat window WITHOUT cancelling a pending rematch —
// Play Again waits on the full searching screen while the rematch
// is in flight, so the window must close but the rematch lives on.
// closeStatWindow() still cancels (Back / backdrop tap), as before.
function hideStatWindow() { clearStatDelay(); clearPlayAgainHideTimer(); $('statWindow').classList.add('hidden'); $('gameDim').classList.remove('dimmed'); }
// v270: the Play Again wait lives on the full searching screen —
// DUELLO logo, pulsing dots, "Waiting for X to accept…", Cancel —
// the same screen a Friends challenge shows. The "waiting for…"
// line under the stat window is no longer used for the wait itself.
function showRematchWaiting(oppName) {
  hideStatWindow();
  $('searchingText').textContent = `Waiting for ${oppName} to accept…`;
  $('searchCancelBtn').textContent = 'Cancel';
  startSearchingDots();
  show('searchingScreen');
}
// v270: a rematch that ends without a game (declined, timed out,
// cancelled, unreachable) lands back on the stat window it came
// from, with the outcome on its status line — never stranded on
// the waiting screen. showStatWindow clears the status line, so
// the message goes on after it.
function returnToStatWindow(message) {
  show('gameScreen');
  if (game && game.status === 'finished' && game.stats) showStatWindow(game.stats);
  if (message) setRematchStatus(message);
}
async function onPlayAgain() {
  if (!game || rematchWaiting || game.status !== 'finished') return;
  const botType = game.botType;
  // Bots start a new game at once — no accept step.
  if (botType === 'fishstick' || botType === 'competitive') {
    closeStatWindow();
    startGame(botType);
    return;
  }
  const oppName = botType === 'persona' ? (game.persona?.firstName || 'Player') : botType === 'human' ? (game.opponent?.firstName || 'Player') : 'Player';
  if (isOffline()) { setRematchStatus(`You're offline — connect to play again.`); return; }
  // A real human opponent with no username to challenge: stay on
  // the stat window — there is nothing to wait for.
  if (botType === 'human' && !(game.opponent && game.opponent.username)) { setRematchStatus(`Couldn't challenge ${oppName} right now.`); return; }
  rematchWaiting = true;
  $('statPlayAgainBtn').disabled = true;
  showRematchWaiting(oppName);
  if (botType === 'persona') {
    // Simulated challenge: the persona answers after 3s, accepting
    // 2 times out of 3 (Jeff, Dec 3, 2026). A decline lands back on
    // the stat window to try again or go Back.
    const pid = game.persona && game.persona.id;
    rematchTimer = setTimeout(() => {
      rematchTimer = null;
      if (!rematchWaiting) return;
      if (Math.random() < 2 / 3 && pid) {
        rematchWaiting = false;
        closeStatWindow();
        startGame('persona', pid);
      } else {
        rematchWaiting = false;
        returnToStatWindow(`${oppName} declined the rematch.`);
      }
    }, 3000);
    return;
  }
  // Real human opponent: a challenge popup appears on their screen
  // and they must accept it. Reuses the challenge backend and the
  // same 60s wait / 1s poll as the Friends-page challenge.
  // v285: the challenge names the finished game it came from, so
  // the accept alternates who moves first (whoever moved first in
  // this game moves second in the rematch, whoever pressed).
  const username = game.opponent && game.opponent.username;
  const rematchOfGameId = game.id;
  let challengeId = null;
  try {
    const d = await api('/api/challenges', { method: 'POST', body: JSON.stringify({ username, rematchOfGameId }) });
    challengeId = d.id;
  } catch (e) {
    if (!rematchWaiting) return;
    rematchWaiting = false;
    returnToStatWindow((e && e.message) || `Couldn't reach ${oppName} right now.`);
    return;
  }
  if (!rematchWaiting) { try { await api(`/api/challenges/${challengeId}/cancel`, { method: 'POST' }); } catch {} return; }
  rematchChallengeId = challengeId;
  let waited = 0;
  const pollRematch = async () => {
    if (!rematchWaiting) return;
    try {
      const ch = await api(`/api/challenges/${challengeId}`);
      if (!rematchWaiting) return;
      if (ch.status === 'accepted' && ch.gameId) {
        rematchTimer = null; rematchChallengeId = null; rematchWaiting = false;
        closeStatWindow();
        joinChallengeGame(ch.gameId);
        return;
      }
      if (ch.status === 'declined') {
        rematchChallengeId = null; rematchWaiting = false;
        returnToStatWindow(`${oppName} declined the rematch.`);
        return;
      }
      if (ch.status !== 'pending') {
        rematchChallengeId = null; rematchWaiting = false;
        returnToStatWindow(`That challenge ended.`);
        return;
      }
    } catch {}
    waited += 1000;
    if (waited >= CHALLENGE_WAIT_MS) {
      try {
        const ch = await api(`/api/challenges/${challengeId}`);
        if (ch && ch.status === 'accepted' && ch.gameId) {
          rematchTimer = null; rematchChallengeId = null; rematchWaiting = false;
          closeStatWindow();
          joinChallengeGame(ch.gameId);
          return;
        }
      } catch {}
      rematchChallengeId = null; rematchWaiting = false;
      try { await api(`/api/challenges/${challengeId}/cancel`, { method: 'POST' }); } catch {}
      returnToStatWindow(`${oppName} didn't answer — they may not be in the app right now.`);
      return;
    }
    if (rematchWaiting) rematchTimer = setTimeout(pollRematch, 1000);
  };
  rematchTimer = setTimeout(pollRematch, 1000);
}
$('statPlayAgainBtn').onclick = onPlayAgain;
// Leaving the board screen refreshes the leaderboard data in the
// background: Elo earned in the game just played otherwise only
// shows up after a full reload, because loadMe, the Global rows
// and the friends list are all cached for the session. The tab bar
// is hidden on the board screen, so Main Menu is the only way out
// and the only place this needs to run.
async function refreshLeaderboards() {
  // A finished game changed the Elo and stats, so the cached
  // profile is stale: the next Profile tap refetches it. The
  // Friends list is invalidated the same way, via the forced
  // friends refetch below. Ranks moved too, so the rank cache
  // goes with them.
  profileData = null; rankCache.clear();
  // v149: d is declared OUTSIDE the try — a const inside the try
  // block is scoped to it, so the re-warm below would throw a
  // ReferenceError (silently swallowed by its own catch) and the
  // profile would never re-warm. Caught by the v149 harness (W1b).
  let d = null;
  try { d = await api('/api/me'); me = d.user; persistMe(); } catch (err) { deadSession(err); return; }
  globalRows = null; globalRowsVersion = null; globalRowsEpoch++;
  // v149: re-warm the profile with the fresh payload. The invalidation
  // above used to leave the next Profile tap blanking the screen and
  // waiting on a fresh /api/me fetch — the tab looked like it never
  // preloaded, even though the boot preload had filled it. Filling
  // the (hidden) profile screen here makes the next tap instant again.
  try { await renderProfileUI(d); } catch {}
  await loadServerFriends(true);
}
function goHome() { clearStatDelay(); clearPlayAgainHideTimer(); clearReplay(); reviewMode = false; $('statWindow').classList.add('hidden'); show('homeScreen'); refreshLeaderboards(); }
// v218 (Jeff, Nov 30, 2026): the old end screen is gone — its
// Main Menu / Play Again / Game Stats buttons are deleted with it,
// and the stat window's Main Menu / Play Again row with them.
// Exit covers Main Menu, Stats covers Game Stats, and a new game
// starts from Home (no Play Again anywhere).
// v215 (Jeff, Nov 30, 2026): game-review redesign — the arrows
// and Hint live in the review buttons row (Exit / Stats / Hint /
// ← / →); they step the same replay and run the review Hint.
$('reviewBackBtn').onclick = () => stepReplay(-1);
$('reviewFwdBtn').onclick = () => stepReplay(1);
$('reviewHintBtn').onclick = () => reviewBoardHint();
// Game History review (v123, item 6; renamed v124): Exit returns to
// the list; Game Stats opens the stat window for that game.
// v218 (Jeff, Nov 30, 2026): Exit from a POST-GAME review goes
// HOME — the old end screen it used to return to is gone, and
// starting a new game happens from Home.
// v299 (Jeff, Dec 14, 2026): the one way out of a review. A review
// entered from a word-list modal returns to that modal at the
// scroll position it was in — the modal reopens over the profile
// screen, which goBackTo restores underneath (the list's own
// scroll lives on tenLetterList, max-height 50vh, not the
// window). Every other origin keeps its existing return (profile
// screen, Home, Game History list — all with their scroll
// restored via goBackTo / restoreScrollOnShow).
function exitReviewToOrigin() {
  reviewMode = false; reviewOptimalGate = null; clearReplay();
  if (reviewOrigin === 'profile') {
    goBackTo('profileScreen');
    if (!profileData) renderProfileUI(); else drawEloChart();
    if (reviewReturnModal) {
      const m = reviewReturnModal; reviewReturnModal = null;
      openWordListModal(m.title, m.words, m.opts);
      const listEl = $('tenLetterList'); if (listEl) listEl.scrollTop = m.scrollTop || 0;
    }
  } else if (reviewOrigin === 'game') {
    // v314: a return modal that isn't reopened below must release
    // its scroll lock here, or the page stays frozen with no modal
    // (only the 'profile' branch reopens it).
    if (reviewReturnModal) { reviewReturnModal = null; unlockBodyScroll('tenLetterModal'); }
    goHome();
  } else {
    if (reviewReturnModal) { reviewReturnModal = null; unlockBodyScroll('tenLetterModal'); }
    restoreScrollOnShow = true; showPastGamesCached();
  }
}
$('reviewExitBtn').onclick = () => exitReviewToOrigin();
$('reviewStatsBtn').onclick = () => { if (game && game.stats) showStatWindow(game.stats); };
const defCache = new Map();
// Local definitions bundle (v115): the client copy of every bundled
// definition, split into sorted chunks under public/definitions/ with
// a manifest naming each chunk's first/last word. The lookup is
// local-first: a tap reads the bundle (instant, and it works offline
// — under Capacitor the files are in the app bundle; on the web the
// service worker caches them on first fetch), and /api/define is only
// a fallback for words the bundle does not hold. Chunk files are
// versioned with ?v=APP_VERSION so a rebuilt bundle is fetched fresh.
let defManifest = null, defManifestPromise = null;
const defChunkCache = new Map();
async function localDefinition(word) {
  const w = String(word || '').toUpperCase();
  if (!w) return null;
  try {
    if (!defManifest) {
      if (!defManifestPromise) {
        defManifestPromise = fetch('definitions/manifest.json?v=' + APP_VERSION)
          .then(r => { if (!r.ok) throw new Error('no manifest'); return r.json(); })
          .then(m => { defManifest = m; return m; })
          .catch(() => { defManifestPromise = null; return null; });
      }
      await defManifestPromise;
    }
    if (!defManifest || !Array.isArray(defManifest.chunks)) return null;
    // Binary search the sorted chunks for the one holding this word.
    let lo = 0, hi = defManifest.chunks.length - 1, chunk = null;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1, c = defManifest.chunks[mid];
      if (w < c.first) hi = mid - 1;
      else if (w > c.last) lo = mid + 1;
      else { chunk = c; break; }
    }
    if (!chunk) return null;
    let entries = defChunkCache.get(chunk.file);
    if (!entries) {
      const r = await fetch('definitions/' + chunk.file + '?v=' + APP_VERSION);
      if (!r.ok) return null;
      entries = await r.json();
      defChunkCache.set(chunk.file, entries);
    }
    return entries[w] || null;
  } catch { return null; }
}
// v212 (item 1): boot preload of the whole definitions bundle.
// localDefinition fetches one chunk on demand, so the first tap on a
// word paid a manifest + chunk fetch (and the popover showed
// "Loading…" lines). show('homeScreen') fires this once, guarded and
// idempotent: all 14 chunks land in defChunkCache in parallel, and
// defsPreloaded flips true when they are all in. A failed preload
// (offline at boot, a bad chunk) clears the in-flight promise so a
// later Home visit retries — a tap never depends on it, because
// localDefinition still fetches on demand and localDefinitionSync
// below falls back to the async path on any miss. Fire and forget:
// a slow bundle must never stall boot or Home.
let defsPreloaded = false, defsPreloadPromise = null;
function preloadDefinitions() {
  if (defsPreloaded) return Promise.resolve(true);
  if (defsPreloadPromise) return defsPreloadPromise;
  defsPreloadPromise = (async () => {
    try {
      if (!defManifest) {
        if (!defManifestPromise) {
          defManifestPromise = fetch('definitions/manifest.json?v=' + APP_VERSION)
            .then(r => { if (!r.ok) throw new Error('no manifest'); return r.json(); })
            .then(m => { defManifest = m; return m; })
            .catch(() => { defManifestPromise = null; return null; });
        }
        await defManifestPromise;
      }
      if (!defManifest || !Array.isArray(defManifest.chunks)) { defsPreloadPromise = null; return false; }
      await Promise.all(defManifest.chunks.map(async (c) => {
        if (defChunkCache.has(c.file)) return;
        try {
          const r = await fetch('definitions/' + c.file + '?v=' + APP_VERSION);
          if (!r.ok) return;
          defChunkCache.set(c.file, await r.json());
        } catch {}
      }));
      defsPreloaded = true;
      return true;
    } catch { defsPreloadPromise = null; return false; }
  })();
  return defsPreloadPromise;
}
// v212 (item 1): the synchronous twin of localDefinition — manifest +
// cache only, never a fetch. After the boot preload every word in the
// bundle resolves here at once, so showDefinition renders the tap
// with no "Loading…" lines; a miss returns null and the caller falls
// back to the async path.
function localDefinitionSync(word) {
  const w = String(word || '').toUpperCase();
  if (!w || !defManifest || !Array.isArray(defManifest.chunks)) return null;
  let lo = 0, hi = defManifest.chunks.length - 1, chunk = null;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1, c = defManifest.chunks[mid];
    if (w < c.first) hi = mid - 1;
    else if (w > c.last) lo = mid + 1;
    else { chunk = c; break; }
  }
  if (!chunk) return null;
  const entries = defChunkCache.get(chunk.file);
  if (!entries) return null;
  return entries[w] || null;
}
function hideDefinition() { const pop = $('defPopover'); if (pop) { pop.classList.add('hidden'); pop.style.top = ''; pop.style.bottom = ''; pop.style.left = ''; pop.style.transform = ''; } }
// The first tap anywhere else only hides the definition — including a
// tap on another played word. A second tap on a word opens that word's
// definition. The tile's own pointerdown opens the definition in the
// same tap, so it sets defJustOpened and this listener skips that one
// event instead of hiding what was just opened.
let defJustOpened = false;
document.addEventListener('pointerdown', e => {
  const pop = $('defPopover');
  if (!pop || pop.classList.contains('hidden') || pop.contains(e.target)) return;
  if (defJustOpened) { defJustOpened = false; return; }
  hideDefinition();
});
async function showDefinition(r, c, boardOverride) {
  // Find row and column words through this cell, fetch definitions for each.
  // v163: read the words off the board being VIEWED — in a review that
  // is the board at the replay step, not game.board (the final board),
  // or a tap at an early step would define a word from a later move.
  // v327: boardOverride — the puzzle screens (Daily + quest) pass
  // their own board (fixed tiles + placed tiles); the popover then
  // anchors below #puzzleBoard instead of the game #board.
  const bd = boardOverride || ((replayIndex !== null && game) ? replayStateAt(replayIndex).board : game.board);
  // v217 item 5: the reveal shows the PRE-move position + the
  // optimal — but the viewed board is the post-move one, so rebuild
  // from the pre-move board and overlay the optimal tiles. (The old
  // overlay only filled null cells of the post-move board, which
  // reads the played move's letters where an optimal placement
  // coincides with a played cell.)
  if (reviewMode && reviewHintStage === 'revealed' && reviewHintStep === replayIndex && reviewHintMove) {
    const pre = replayStateAt(replayIndex - 1).board;
    for (let r = 0; r < 10; r++) for (let c = 0; c < 10; c++) bd[r][c] = pre[r][c];
    for (const p of reviewHintMove.placements || []) { if (bd[p.row] && bd[p.row][p.col] == null) bd[p.row][p.col] = p.letter; }
  }
  const words = [];
  const collect = (dr, dc) => {
    // Scan from the first letter of the word through to the last, in board
    // order. The old code unshifted the forward side and pushed the backward
    // side, which reversed every word (CAT read as TAC).
    let sr = r, sc = c;
    while (sr - dr >= 0 && sr - dr < 10 && sc - dc >= 0 && sc - dc < 10 && bd[sr - dr][sc - dc]) { sr -= dr; sc -= dc; }
    const cells = [];
    let rr = sr, cc = sc;
    while (rr >= 0 && rr < 10 && cc >= 0 && cc < 10 && bd[rr][cc]) { cells.push([rr, cc]); rr += dr; cc += dc; }
    if (cells.length >= 2) words.push(cells.map(([a, b]) => bd[a][b]).join(''));
  };
  collect(0, 1); collect(1, 0);
  // v253 diag (background only): a tap that reaches here but finds no
  // word is the silent-failure path of Bug B — log it to the server.
  // A tap that finds words is the normal path; log it only as a
  // throttled heartbeat, so the absence of any record still means
  // "the tap never reached showDefinition".
  if (!words.length) {
    sendClientDiag({ kind: 'def-empty-words', gameId: game ? game.id : null, r, c, letter: bd[r] ? bd[r][c] : null, turn: game && game.clocks ? game.clocks.turn : null, replayIndex, at: Date.now() });
    return;
  }
  sendClientDiag({ kind: 'def-ok', gameId: game ? game.id : null, r, c, words: words.slice(), turn: game && game.clocks ? game.clocks.turn : null, replayIndex, at: Date.now() });
  // Show the window immediately, with loading lines, then fill each
  // definition in as it arrives (in parallel, cached). The old code
  // waited for every definition fetch in sequence before showing
  // anything, so a bundled miss that had to go to a live API made the
  // whole popover feel delayed. No auto-hide any more: it stays until
  // the X or a tap elsewhere.
  const pop = $('defPopover');
  pop.innerHTML = `<button class="def-close" aria-label="Close definition">×</button><div class="def-body">${words.map(w => `<div data-def-word="${w}">${displayWord(w)} — Loading…</div>`).join('')}</div>`;
  pop.querySelector('.def-close').onclick = hideDefinition;
  pop.classList.remove('hidden');
  // The popover must never cover a board tile: anchor its top just
  // below the board instead of the fixed bottom offset, which put it
  // over the last row on a phone. It may cover the status line and
  // the top of the rack while it is open — the board stays fully
  // visible, and the next tap dismisses it.
  // v327: a puzzle-board definition anchors below #puzzleBoard.
  const boardEl = document.getElementById(boardOverride ? 'puzzleBoard' : 'board');
  if (boardEl && boardEl.getBoundingClientRect) {
    pop.style.bottom = 'auto';
    pop.style.top = (boardEl.getBoundingClientRect().bottom + 6) + 'px';
  }
  await Promise.all(words.map(async (w) => {
    try {
      let d = defCache.get(w);
      if (!d) {
        // v212 (item 1): the boot preload fills defChunkCache, so a
        // tap reads the bundle synchronously — no "Loading…" flash.
        // A miss (preload still in flight, or a word the bundle does
        // not hold) falls back to the async path below.
        const syncLocal = localDefinitionSync(w);
        if (syncLocal) {
          d = { word: w, pos: syncLocal.pos || '', definition: syncLocal.def };
          defCache.set(w, d);
        } else {
          // Local bundle first (v115): instant and offline. A curated
          // entry is final (v118) — no background refresh from the
          // server; /api/define is only a fallback for words the bundle
          // does not hold.
          const local = await localDefinition(w);
          if (local) {
            d = { word: w, pos: local.pos || '', definition: local.def };
            defCache.set(w, d);
          } else {
            d = await api('/api/define?word=' + encodeURIComponent(w)); defCache.set(w, d);
          }
        }
      }
      const el = pop.querySelector(`[data-def-word="${w}"]`);
      if (el) el.textContent = displayDefinitionLine(w, d); // v241: masked for censored words
    } catch { const el = pop.querySelector(`[data-def-word="${w}"]`); if (el) el.textContent = displayWord(w) + ' — Could not load definition.'; }
  }));
}
// Drag / tap handling.
// Root cause of bugs 2 and 3: the old code only ever dragged *within* the
// rack (reorder) and never dropped onto the board at all; and every rack
// tap called renderGame() in pointerup, which destroyed the tapped element
// before its click event could fire, so click-to-place selection never stuck.
function cellAtPoint(x, y) {
  // A drop counts if the point is inside a cell — or just beside one.
  // The board has 3px gaps between cells, so a pointer in a gap (or a
  // finger a few px off a cell) used to cancel the drop outright. The
  // nearest cell within 12px (about a third of a cell) now counts.
  const cells = [...document.querySelectorAll('#board .cell')];
  let best = null, bestDist = 12;
  for (let i = 0; i < cells.length; i++) {
    const rect = cells[i].getBoundingClientRect();
    if (x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom) return { row: Math.floor(i / 10), col: i % 10, el: cells[i] };
    const dx = Math.max(rect.left - x, 0, x - rect.right);
    const dy = Math.max(rect.top - y, 0, y - rect.bottom);
    const d = Math.hypot(dx, dy);
    if (d <= bestDist) { bestDist = d; best = { row: Math.floor(i / 10), col: i % 10, el: cells[i] }; }
  }
  return best;
}
function dropCellForPointer(x, y) {
  // The drop follows the finger, not the tile (Jeff, Nov 16, 2026):
  // the drag ghost floats above the finger (translate -90%), so its
  // centre sits about a cell above the cell under the finger — aiming
  // at the ghost dropped the tile a row higher than the player was
  // pointing. The finger decides the cell, and it also decides whether
  // this is a board drop at all — if it is not on (or just beside)
  // the board, there is no board drop, so a ghost hanging over the
  // board while the finger is on the rack cannot steal a rack drop.
  const boardEl = $('board'); if (!boardEl) return null;
  const b = boardEl.getBoundingClientRect();
  const TOL = 12;
  if (x < b.left - TOL || x > b.right + TOL || y < b.top - TOL || y > b.bottom + TOL) return null;
  return cellAtPoint(x, y);
}
function isCellFree(r, c) {
  if (!game || game.board[r][c]) return false;
  return !pending.some(p => p.row === r && p.col === c);
}
function nearestEmptyCell(r0, c0) {
  // Only an orthogonally adjacent empty cell counts as "nearby". The old
  // version searched the whole board, so dropping over an occupied cell
  // could land a tile next to a completely different word, and validation
  // then complained about a word the player never meant to play ("not a
  // word" for something that was not even adjacent to their intended play).
  // If no adjacent cell is free, the drop cancels instead of jumping away.
  const neighbours = [[r0 - 1, c0], [r0 + 1, c0], [r0, c0 - 1], [r0, c0 + 1]];
  for (const [r, c] of neighbours) {
    if (r >= 0 && r < 10 && c >= 0 && c < 10 && isCellFree(r, c)) return { row: r, col: c };
  }
  return null;
}
function clearDropHighlights() { document.querySelectorAll('#board .cell.drop-target').forEach(el => el.classList.remove('drop-target')); }
// v238: `grey` renders the ghost with the grey tileSVG variant, so a
// drag started on the opponent's turn (pre-placing) shows the same grey
// as the rack tile being held. Puzzle drags pass nothing and stay blue.
function showGhost(letter, x, y, grey) {
  const ghost = $('dragGhost');
  ghost.innerHTML = tileSVG(letter, false, grey, 'ghost');
  ghost.classList.toggle('grey', !!grey);
  dragGhostLetter = letter; dragGhostGrey = !!grey;
  ghost.classList.remove('hidden');
  ghost.style.left = x + 'px'; ghost.style.top = y + 'px';
}
// v238: if a game tile is being held mid-drag when the turn flips, the
// ghost's colour must follow the NEW turn — grey -> blue when the turn
// comes to the user, blue -> grey if it goes to the opponent. The drag
// itself survives the flip (v233); only the ghost's colour changes.
// Called from renderGame, which runs on every turn flip. Gated on
// gameDragPointerDown, so puzzle drags (same ghost element, but that
// flag is never set for them) are untouched.
function refreshDragGhost() {
  if (!gameDragPointerDown || dragGhostLetter == null) return;
  const ghost = $('dragGhost');
  if (!ghost || ghost.classList.contains('hidden')) return;
  const grey = !!(game && game.status === 'active' && game.clocks.turn !== 'human');
  if (grey === dragGhostGrey) return;
  ghost.innerHTML = tileSVG(dragGhostLetter, false, grey, 'ghost');
  ghost.classList.toggle('grey', grey);
  dragGhostGrey = grey;
}
function clearRackShift() { document.querySelectorAll('#rack .tile').forEach(t => { t.style.transform = ''; t.style.zIndex = ''; }); }
function applyRackShift(dragIdx, hoverIdx) {
  // Phone-app slide, WITHOUT moving any DOM node: neighbours between the
  // dragged slot and the hovered slot translate by exactly one slot width,
  // with a CSS transition, so they visibly slide to fill the gap while the
  // ghost is the dragged tile. The old code moved the captured element in
  // the DOM mid-drag (rackEl.append), which on iOS can strand pointer
  // capture — ghost stuck on screen, every later tap delivered to the
  // captured tile, screen "frozen" and Play needing a tap elsewhere first.
  const rackEl = $('rack'); if (!rackEl) return;
  const slot = rackEl.getBoundingClientRect().width / 6;
  rackEl.querySelectorAll('.tile').forEach(t => {
    const ti = Number(t.dataset.idx);
    let shift = 0;
    if (ti !== dragIdx) {
      if (dragIdx < hoverIdx && ti > dragIdx && ti <= hoverIdx) shift = -slot;
      else if (dragIdx > hoverIdx && ti < dragIdx && ti >= hoverIdx) shift = slot;
    }
    t.style.transform = shift ? `translateX(${shift}px)` : '';
    t.style.zIndex = shift ? '2' : '';
  });
}
function enableRackDrag(el, idx) {
  // v233: document-level drag — the pointermove / pointerup listeners
  // live on document, NOT on the tile, and there is no pointer
  // capture. A renderGame rebuild (e.g. the opponent's move landing
  // mid-drag) re-creates the tile element, which used to destroy the
  // captured tile, strand capture, and either freeze the screen or
  // cancel the drag outright. Now the gesture state lives in this
  // closure and the document listeners, so the drag survives any
  // rebuild: the user keeps holding the tile and the opponent's move
  // shows on the board underneath. The ghost is a separate element,
  // so it survives too. Multi-touch: only the pointer that started
  // the drag drives it (pointerId filter).
  let dragging = false, moved = false, startX = 0, startY = 0, drop = null, pointerId = null;
  const liveTileEl = () => document.querySelector('#rack .tile[data-idx="' + idx + '"]');
  const cleanup = () => {
    if (!dragging && el.style.opacity === '' && $('dragGhost').classList.contains('hidden')) { /* idempotent */ }
    dragging = false;
    el.style.opacity = '';
    const cur = liveTileEl(); if (cur) cur.style.opacity = '';
    $('dragGhost').classList.add('hidden'); clearDropHighlights(); clearRackShift();
    document.removeEventListener('pointermove', onMove);
    document.removeEventListener('pointerup', onUp);
    document.removeEventListener('pointercancel', onCancel);
    if (liveRackDragIdx === idx) { liveRackDragIdx = null; liveRackDragLetter = null; }
    gameDragPointerDown = false; pointerId = null; dragGhostLetter = null; livePlacedDragPend = null; livePlacedDragEl = null;
    clearDragCleanup(cleanup);
  };
  const onMove = e => {
    if (!dragging || (pointerId !== null && e.pointerId !== pointerId)) return;
    lastGameDragPointerAt = Date.now(); // v235: watchdog heartbeat
    // Pointer is no longer down but no pointerup arrived (gesture
    // interrupted): clean up now instead of leaving a ghost.
    if (e.buttons === 0) { cleanup(); return; }
    if (Math.hypot(e.clientX - startX, e.clientY - startY) > 8) moved = true;
    if (!moved) return;
    suppressNextClick = true;
    // The tile being dragged leaves the rack: hide it entirely while
    // the ghost is up, so it looks like you are dragging that same
    // tile (not a copy of one still sitting in the deck). The slot
    // keeps its layout (opacity only), so the rack does not shift.
    // cleanup() restores the opacity on release/cancel. The live
    // element is re-queried (not the captured `el`) so a renderGame
    // rebuild mid-drag re-hides the tile's new element too.
    el.style.opacity = '0';
    const cur = liveTileEl(); if (cur) cur.style.opacity = '0';
    showGhost(game.humanRack[idx], e.clientX, e.clientY, game && game.status === 'active' && game.clocks.turn !== 'human');
    clearDropHighlights();
    const hit = dropCellForPointer(e.clientX, e.clientY);
    if (hit) {
      clearRackShift();
      // Snaps to the cell under the pointer if free; if dragged over a placed
      // tile, snaps to the nearest available space (never recalls that tile).
      const target = isCellFree(hit.row, hit.col) ? hit : nearestEmptyCell(hit.row, hit.col);
      if (target) { drop = { kind: 'board', row: target.row, col: target.col }; const cells = document.querySelectorAll('#board .cell'); cells[target.row * 10 + target.col].classList.add('drop-target'); }
      else drop = null;
      return;
    }
    const rackEl = $('rack'); const rect = rackEl.getBoundingClientRect();
    if (e.clientY >= rect.top && e.clientY <= rect.bottom && e.clientX >= rect.left && e.clientX <= rect.right) {
      const rel = (e.clientX - rect.left) / Math.max(1, rect.width);
      drop = { kind: 'rack', hoverIdx: Math.max(0, Math.min(5, Math.floor(rel * 6))) };
      applyRackShift(idx, drop.hoverIdx);
    } else { drop = null; clearRackShift(); }
  };
  const onUp = async e => {
    if (!dragging || (pointerId !== null && e.pointerId !== pointerId)) return;
    const myDrop = drop, wasMoved = moved;
    cleanup();
    if (wasMoved) hapticLight(); // release buzz (a real drag ended)
    if (!wasMoved) {
      // v233: tap-to-select works on the opponent's turn too, so a
      // tile can be click-to-placed as a pre-placement.
      if (!canPlaceOrPrePlace()) return;
      // Tap (not a drag): click-to-place selection. No re-render here — the
      // old code re-rendered on pointerup and killed the following click.
      selectedRack = (selectedRack === idx ? null : idx);
      // v246: the selection ring is an SVG stroke now, so the tap
      // refreshes the two affected tiles' art instead of setting
      // a box-shadow. The tile divs stay put (only their SVG
      // content changes), so the following click still lands.
      [...$('rack').querySelectorAll('.tile')].forEach(t => {
        if (!t.dataset.idx) return; // empty slot
        const ri = Number(t.dataset.idx);
        const rl = game.humanRack && game.humanRack[ri];
        if (!rl) return;
        const rg = !!(game && game.status === 'active' && game.clocks.turn !== 'human');
        t.innerHTML = tileSVG(rl, false, rg, 'rack', ri === selectedRack ? 'gold' : null);
      });
      return;
    }
    if (myDrop && myDrop.kind === 'board') {
      if (!canPlaceOrPrePlace()) return;
      selectedRack = idx;
      placeTile(myDrop.row, myDrop.col);
      return;
    }
    if (myDrop && myDrop.kind === 'rack' && myDrop.hoverIdx !== idx) {
      // v203: never reorder the rack of a finished game (the drop
      // used to run even after the game ended — the board drop above
      // is guarded by canPlaceTiles, this one was not). Reordering
      // on the opponent's turn during an ACTIVE game still works.
      if (!game || game.status !== 'active') return;
      // Optimistic, synchronous reorder: the old code cleared the rack
      // shift in cleanup(), then awaited the server, then re-rendered —
      // so for that network round-trip the tiles sat back in their old
      // order (the split-second revert), then jumped to the new order.
      // Apply locally and render NOW, so the new order is what the user
      // sees on release, and sync to the server in the background.
      const rack = [...game.humanRack];
      const [tile] = rack.splice(idx, 1); rack.splice(myDrop.hoverIdx, 0, tile);
      // Keep any already-placed tiles pointing at the right rack slot:
      // their rackIndex must follow the same move, or the rack spacer
      // for a placed tile lands on the wrong slot after the reorder.
      pending.forEach(p => {
        if (p.rackIndex === idx) p.rackIndex = myDrop.hoverIdx;
        else if (idx < myDrop.hoverIdx && p.rackIndex > idx && p.rackIndex <= myDrop.hoverIdx) p.rackIndex--;
        else if (idx > myDrop.hoverIdx && p.rackIndex < idx && p.rackIndex >= myDrop.hoverIdx) p.rackIndex++;
      });
      game.humanRack = rack; renderGame();
      syncRackOrder(rack);
    }
    // Dropped elsewhere: cancel, keep the tile where it was. No render
    // needed — the shift was only a transform, clearing it restores order.
  };
  const onCancel = () => cleanup();
  el.addEventListener('pointerdown', e => {
    cleanupStuckDrag();
    dragging = true; moved = false; startX = e.clientX; startY = e.clientY; drop = null; pointerId = e.pointerId;
    hapticLight(); // pickup buzz
    registerDragCleanup(cleanup, el, e.pointerId);
    gameDragPointerDown = true; liveRackDragIdx = idx; livePlacedDragPend = null; livePlacedDragEl = null; // v242: one drag at a time
    lastGameDragPointerAt = Date.now(); liveRackDragLetter = (game && game.humanRack) ? game.humanRack[idx] : null; // v235
    document.addEventListener('pointermove', onMove);
    document.addEventListener('pointerup', onUp);
    document.addEventListener('pointercancel', onCancel);
  });
}
// Drag a tile that is already placed on the board to a new cell.
// Tap (no movement) recalls it, exactly as before; a drag moves it.
// v251: while the tile is being dragged it is hidden from its old
// cell — only the drag ghost shows it (Jeff, Dec 4, 2026: the Y was
// visible in both its old square and the ghost mid-drag). The tile
// is hidden when the drag first moves, and restored in cleanup()
// (drop, cancel, tap) so a cancelled drag puts it back.
// v308 (Jeff, Dec 15, 2026): a quick drag TOWARD the rack returns a
// placed tile to its rack slot without needing to land on a slot —
// the old path only fired inside the rack's own rectangle, a thin
// strip that needs too much precision. A drag whose pointer ends
// below the board's bottom edge, having moved down at least this
// far from the press and predominantly downward, counts as a swipe
// toward the rack. 40px is well above the 8px nudge threshold, so
// a short accidental nudge never yanks a tile off the board.
const SWIPE_RACK_MIN_DOWN_PX = 40;
// v308: the swipe-to-rack predicate — the pointer is below the
// board's bottom edge (inside the board's horizontal span), has
// moved down at least SWIPE_RACK_MIN_DOWN_PX from the press, and
// the drag is predominantly downward. Pure function of the press
// point, the pointer point and the board rect, so it is testable.
function isSwipeToRack(startX, startY, x, y, boardRect) {
  if (!boardRect) return false;
  const down = y - startY, side = Math.abs(x - startX);
  return y > boardRect.bottom && x >= boardRect.left - 12 && x <= boardRect.right + 12 && down >= SWIPE_RACK_MIN_DOWN_PX && down >= side;
}
function enablePlacedDrag(el, pend) {
  // v233: document-level drag, same as enableRackDrag — no pointer
  // capture, so a renderGame rebuild (opponent's move landing
  // mid-drag) cannot kill the gesture. The held node is preserved
  // across rebuilds (v242), and its inline visibility survives the
  // re-append (renderGame only refreshes className + art), so the
  // tile stays hidden for the whole drag.
  let dragging = false, moved = false, startX = 0, startY = 0, drop = null, pointerId = null, rackSlotEl = null;
  const clearRackSlot = () => { if (rackSlotEl) { rackSlotEl.style.outline = ''; rackSlotEl = null; } };
  const cleanup = () => {
    dragging = false; $('dragGhost').classList.add('hidden'); clearDropHighlights(); clearRackSlot(); clearRackShift();
    el.style.visibility = ''; // v251: put the held tile back in its cell (drop, cancel, or tap — the drop logic re-renders after this)
    document.removeEventListener('pointermove', onMove);
    document.removeEventListener('pointerup', onUp);
    document.removeEventListener('pointercancel', onCancel);
    gameDragPointerDown = false; pointerId = null; dragGhostLetter = null; livePlacedDragPend = null; livePlacedDragEl = null;
    clearDragCleanup(cleanup);
  };
  const onMove = e => {
    if (!dragging || (pointerId !== null && e.pointerId !== pointerId)) return;
    lastGameDragPointerAt = Date.now(); // v235: watchdog heartbeat
    if (e.buttons === 0) { cleanup(); return; }
    if (Math.hypot(e.clientX - startX, e.clientY - startY) > 8) moved = true;
    if (!moved) return;
    suppressNextClick = true;
    // v251: hide the tile from its old cell — only the ghost shows it.
    el.style.visibility = 'hidden';
    showGhost(pend.letter, e.clientX, e.clientY, game && game.status === 'active' && game.clocks.turn !== 'human');
    clearDropHighlights(); clearRackSlot(); clearRackShift();
    const hit = dropCellForPointer(e.clientX, e.clientY);
    if (!hit) {
      // Not over the board: check the rack (deck). The whole deck is
      // never highlighted. Two different cases:
      // - Empty slot: highlight only that slot. Dropping there puts
      //   the tile back in that slot with no other deck tile moving.
      // - Occupied deck tile: that tile (and the ones between it and
      //   the dragged tile's original slot) shifts sideways exactly
      //   like a rack drag, showing where the tile would insert.
      const rackEl = $('rack');
      if (rackEl) {
        const rect = rackEl.getBoundingClientRect();
        if (e.clientY >= rect.top && e.clientY <= rect.bottom && e.clientX >= rect.left && e.clientX <= rect.right) {
          const slot = Math.max(0, Math.min(5, Math.floor((e.clientX - rect.left) / Math.max(1, rect.width) * 6)));
          const slotEl = rackEl.children[slot];
          if (slotEl && slotEl.classList.contains('empty')) {
            drop = { kind: 'rack', slot, mode: 'open' }; rackSlotEl = slotEl; slotEl.style.outline = '2px solid #ffd166'; return;
          }
          if (slotEl) {
            drop = { kind: 'rack', slot, mode: 'insert' }; applyRackShift(pend.rackIndex, slot); return;
          }
        }
      }
      // v308: swipe toward the rack — the pointer is below the board
      // and the drag is clearly downward. No precise slot needed:
      // the tile returns to its own rack slot (recall). The precise
      // rack drop above still wins when the pointer is over a slot.
      const boardEl = $('board');
      if (boardEl && isSwipeToRack(startX, startY, e.clientX, e.clientY, boardEl.getBoundingClientRect())) {
        drop = { kind: 'rack', slot: pend.rackIndex, mode: 'swipe' };
        const slotEl = rackEl && rackEl.children[pend.rackIndex];
        if (slotEl) { rackSlotEl = slotEl; slotEl.style.outline = '2px solid #ffd166'; }
        return;
      }
      drop = null; return;
    }
    // The tile's own cell is pending, not a board letter, so it is not free;
    // nearestEmptyCell therefore snaps to a *different* free cell, never back
    // onto an occupied cell and never recalling the dragged tile.
    const target = isCellFree(hit.row, hit.col) ? hit : nearestEmptyCell(hit.row, hit.col);
    if (target && !(target.row === pend.row && target.col === pend.col)) {
      drop = { row: target.row, col: target.col };
      document.querySelectorAll('#board .cell')[target.row * 10 + target.col].classList.add('drop-target');
    } else drop = null;
  };
  const onUp = e => {
    if (!dragging || (pointerId !== null && e.pointerId !== pointerId)) return;
    const myDrop = drop, wasMoved = moved;
    cleanup();
    if (wasMoved) hapticLight(); // release buzz (a real drag ended)
    if (playInFlight) return;
    if (!wasMoved) { recallTile(pend); return; }
    // v233: the opponent may have played on this tile's cell while it
    // was being dragged — the conflict resolution already returned it
    // to the rack, so the drop is a no-op (the tile is home already).
    if (!pending.includes(pend)) return;
    if (myDrop && myDrop.kind === 'rack') {
      // v233: a pre-placed tile can be dragged back to the rack on the
      // opponent's turn too — canPlaceOrPrePlace covers both turns.
      if (!canPlaceOrPrePlace()) return;
      // v308: swipe toward the rack — back to its own rack slot
      // (recall), no slot precision needed.
      if (myDrop.mode === 'swipe') { recallTile(pend); return; }
      const orig = pend.rackIndex, target = myDrop.slot;
      if (target === orig) { recallTile(pend); return; }
      if (myDrop.mode === 'open') {
        // Open slot: swap with the placed tile that owns that slot.
        // The deck tiles themselves do not move at all — only the two
        // spacers swap, so the returned tile lands in the open slot
        // and the other placed tile's spacer takes the old slot.
        const owner = pending.find(q => q !== pend && q.rackIndex === target);
        if (!owner) { recallTile(pend); return; }
        const rack = [...game.humanRack];
        [rack[orig], rack[target]] = [rack[target], rack[orig]];
        owner.rackIndex = orig;
        pending = pending.filter(q => q !== pend);
        game.humanRack = rack; renderGame();
        syncRackOrder(rack);
        return;
      }
      // Occupied deck tile: insert like a rack reorder — the letter
      // moves to the hovered slot and the deck tiles between shift
      // sideways by one, exactly as when dragging from the deck.
      const rack = [...game.humanRack];
      const [letter] = rack.splice(orig, 1); rack.splice(target, 0, letter);
      pending.forEach(q => {
        if (q === pend) return;
        if (orig < target && q.rackIndex > orig && q.rackIndex <= target) q.rackIndex--;
        else if (orig > target && q.rackIndex < orig && q.rackIndex >= target) q.rackIndex++;
      });
      pending = pending.filter(q => q !== pend);
      game.humanRack = rack; renderGame();
      syncRackOrder(rack);
      return;
    }
    if (myDrop) { if (!canPlaceOrPrePlace()) return; pend.row = myDrop.row; pend.col = myDrop.col; renderGame(); }
  };
  const onCancel = () => cleanup();
  el.addEventListener('pointerdown', e => {
    cleanupStuckDrag();
    dragging = true; moved = false; startX = e.clientX; startY = e.clientY; drop = null; pointerId = e.pointerId;
    hapticLight(); // pickup buzz
    registerDragCleanup(cleanup, el, e.pointerId);
    gameDragPointerDown = true; livePlacedDragPend = pend; livePlacedDragEl = el; // v242: preserve the held node across renders
    lastGameDragPointerAt = Date.now(); // v235: watchdog heartbeat
    document.addEventListener('pointermove', onMove);
    document.addEventListener('pointerup', onUp);
    document.addEventListener('pointercancel', onCancel);
  });
}


// ---------- Startup: sign-in is required before entering the app ----------
(async () => {
  // Warm the offline dictionary at once (v112): it is a bundled file
  // under Capacitor and needs no network, so it loads during the
  // intro instead of on the first bot tap. Fire and forget.
  try { ensureLocalWords(); } catch {}
  // v192: attach the push + URL listeners FIRST, before the
  // /api/me wait — a challenge push tap that launches the app is
  // delivered to the action listener, and the listener used to
  // attach only at the end of boot (after the up-to-10s login
  // wait), so the tap was lost and the app merely opened. The
  // listeners are token-independent; a tap that lands before the
  // session is ready is stashed (see openChallengeFromPush).
  try { initPushNotifications(); initAppUrlOpenListener(); } catch {}
  // v199 (ADD-ON 4): a fresh open with no token lands on SIGN-UP,
  // not sign-in — sign-up is the obvious path while the userbase
  // is growing. Invite links land here too (they were already
  // signup; now every no-token boot is).
  if (!token) { setAuthMode('signup'); show('authScreen'); return; }
  // A login check that never answers must not leave the page black: if
  // /api/me takes over 10s, show Home anyway (the transient-error path).
  // The dummy catch keeps a late rejection from surfacing as unhandled.
  const meReq = api('/api/me');
  meReq.catch(() => {});
  try {
    const d = await Promise.race([meReq, new Promise(res => setTimeout(() => res(null), 10000))]);
    if (d) { me = d.user; persistMe(); }
  }
  catch (err) {
    // Only a rejected session bounces to auth; a transient network
    // failure still shows Home and lets the next call surface the error.
    if (err && err.message === 'Not signed in.') { token = ''; storeDel('duello_token'); me = null; setAuthMode('signin'); show('authScreen'); return; }
  }
  // Offline (v106): no network, no problem — the persisted user stands
  // in until the next successful /api/me overwrites it.
  if (!me) { const stored = loadPersistedMe(); if (stored) me = stored; }
  // Warm the user's photo at once (v118 fix, Nov 17, 2026): the pic is
  // a data URL already in hand (me.photoData from /api/me), so decode
  // it now — during the intro — instead of waiting for the preload's
  // idle callback and a second /api/me fetch. If the preload loses the
  // race to a Profile tap, the pic is still decoded and paints
  // instantly. Fire and forget: a slow decode must never stall boot.
  try {
    if (me && me.photoData) {
      const im = new Image();
      im.src = me.photoData;
      if (typeof im.decode === 'function') im.decode().catch(() => {});
    }
  } catch {}
  // Refresh the pending offline totals and, if a game was left in
  // progress, resume it into the game screen instead of Home.
  try { await refreshOfflineTotals(); } catch {}
  let resumed = false;
  try { resumed = await maybeResumeOfflineGame(); } catch {}
  if (!resumed) { show('homeScreen'); try { maybeOpenPuzzleDeepLink(); maybeOpenFriendDeepLink(); maybeOpenChallengeDeepLink(); maybeOpenInviteDeepLink(); maybeOpenPushChallenge(); maybeOpenActiveHumanGame('boot'); } catch {} }
  // Push notifications (v120): register the listeners and, when the
  // preference is on and iOS permission is already granted,
  // (re-)register the device token. Fire and forget — a push setup
  // failure must never stall boot. (v192: the listeners already
  // attached at the top of boot; this call is a guarded no-op.)
  try { initPushNotifications(); initAppUrlOpenListener(); } catch {}
})();

// ---------- Profile tab + real accounts ----------
// Identity, Elo, Elo history, and stats come from GET /api/me. Guests see
// their guest profile plus a sign-in button; signing up upgrades the guest
// row in place, so Elo and game history carry over.
let profileData = null, statsScope = 'aggregate', chartRange = '1m';
let lastFinishedProfileGameId = null; // v205: the last live online game whose finish already refreshed the profile (renderGame hook above)
// Numbers render Arial/Helvetica while words stay Comfortaa: wrap digit
// runs in .num spans (the .num rule already covers profile numbers).
function numify(s) { return String(s).replace(/\d+/g, d => `<span class="num">${d}</span>`); }
// Blank the profile screen to a silhouette with no name, Elo or
// stats. Called before the screen is shown (tab tap) as well as
// at the start of renderProfileUI: the old account's name and
// photo used to paint briefly after switching accounts, because
// show() ran before the blanking did.
function blankProfileUI() {
  $('profilePfp').innerHTML = silhouetteSVG(44); $('profilePfp').classList.add('no-photo');
  $('profileName').textContent = ''; $('profileUsername').textContent = '';
  $('profileElo').textContent = ''; $('profileEloHigh').textContent = ''; $('profileGlobalRank').textContent = '';
  $('statsList').innerHTML = '';
  const chartCv = $('eloChart'); if (chartCv) chartCv.getContext('2d').clearRect(0, 0, chartCv.width, chartCv.height);
}
async function renderProfileUI(prefetched) {
  // Sign-in is required: no token, or a rejected session, goes to auth.
  // v199 (ADD-ON 4): no token here means no account state, so the
  // growth-phase default applies — sign-up, same as a fresh boot.
  if (!token) { setAuthMode('signup'); show('authScreen'); return; }
  blankProfileUI();
  // Paint the photo at once from me (v118 fix, Nov 17, 2026): me
  // already carries photoData from the boot /api/me, and the image is
  // decoded during the intro, so the pic is there the moment the tab
  // opens instead of waiting for the fetch below. The fetch still
  // fills the name/Elo/stats and refreshes the photo if it changed
  // since boot. This is what makes the preload a guarantee rather
  // than a race: even if the user taps Profile before the background
  // preload finishes, the pic is already painted.
  try {
    if (me && me.photoData) {
      $('profilePfp').innerHTML = `<img src="${me.photoData}" alt="">`;
      $('profilePfp').classList.remove('no-photo');
    }
  } catch {}
  // The background preload (preloadHomeTabs) passes the /api/me
  // payload it already fetched for the session check, so the profile
  // is not fetched twice at boot.
  let d = prefetched || null;
  let fromCache = false;
  try { if (!d) d = await api('/api/me'); }
  catch (err) {
    if (err && err.message === 'Not signed in.') { token = ''; storeDel('duello_token'); me = null; profileData = null; setAuthMode('signin'); show('authScreen'); }
    // Offline (v107): fall back to the last-known profile instead of
    // leaving the tab blank. Nothing cached and never loaded online
    // means there is still nothing to show.
    else { d = loadCachedProfileData(); if (!d) return; fromCache = true; }
    if (!d) return;
  }
  // v176: remember the photo this session already has before the
  // assignment below overwrites me — the cache fallback needs it.
  const prevPhoto = me && me.photoData;
  profileData = d; me = d.user;
  // v176: a cached profile adopted offline can predate the current
  // photo (the cache is only rewritten on a fresh fetch). A fresh
  // fetch's null is authoritative — the photo really is gone — but
  // a cached null is just "unknown": keep the photo this session
  // already has, so the profile tab and the Settings row don't lose
  // a photo they already showed.
  if (fromCache && prevPhoto && me && !me.photoData) { me.photoData = prevPhoto; if (profileData && profileData.user) profileData.user.photoData = prevPhoto; }
  // v203: persist AFTER the restore above — persisting first wrote a
  // photo-less cached user over duello_me and destroyed the persisted
  // photo on disk, so the next boot had no photo anywhere.
  persistMe();
  if (!fromCache) cacheProfileData(d);
  // (v114: the "Last known profile" marker is gone — a cached
  // profile just shows, with no note. The hidden note element
  // stays in the DOM.)
  const u = profileData.user;
  $('profilePfp').innerHTML = usablePhoto(u) ? `<img src="${u.photoData}" alt="">` : silhouetteSVG(44); $('profilePfp').classList.toggle('no-photo', !usablePhoto(u));
  $('profileName').textContent = [u.firstName, u.lastName].filter(Boolean).join(' ') || u.username;
  appendProCrown($('profileName'), !!u.pro);
  $('profileUsername').textContent = '@' + u.username;
  $('profileElo').textContent = localElo(); // instant offline: includes unsynced deltas (v111), not just the last synced Elo
  // v210: displayed best is the max of the server's all-time high
  // and the displayed Elo — pending deltas can legitimately push
  // the displayed Elo above the server's elo_high (the server only
  // learns the new high when the game syncs), and the old merge
  // let rejected deltas push it further still. Current can never
  // read higher than best.
  $('profileEloHigh').textContent = Math.max(typeof u.eloHigh === 'number' ? u.eloHigh : 0, localElo());
  // Global Rank sits above the chart with Elo and All-time high.
  // Show the cached rank at once when it is there (v75 cache), else
  // fetch it once and cache it, like the profile modal does. On a
  // last-known (offline) profile the rank is never fetched live:
  // a stale screen must not show the latest rank (v110).
  const cachedRank = rankCache.get(u.username);
  if (fromCache) {
    // Offline (v114): the persisted rank is the last-known one —
    // show it instead of '—'. Never fetched live (v110).
    const knownRank = cachedRank != null ? cachedRank : persistedRankCache.get(u.username);
    $('profileGlobalRank').textContent = knownRank != null ? knownRank : '—';
  } else if (cachedRank != null) $('profileGlobalRank').textContent = cachedRank;
  else {
    // Show the last-known rank while the fresh one loads (v114),
    // instead of '—', then replace it when the fetch lands.
    const knownRank = persistedRankCache.get(u.username);
    $('profileGlobalRank').textContent = knownRank != null ? knownRank : '—';
    api('/api/users/rank?username=' + encodeURIComponent(u.username)).then(d => { setRank(u.username, d.rank); if (profileData && profileData.user && profileData.user.username === u.username) $('profileGlobalRank').textContent = d.rank; }).catch(() => {});
  }
  renderStatsList(); drawEloChart();
  // v176: the Settings screen's Photo row was painted from whatever
  // profile data was in hand when it opened. If Settings is open
  // now, repaint it with the data that just landed — a photo that
  // arrived after the screen rendered still shows, instead of the
  // row keeping the stale (or empty) thumbnail for the session.
  try { const es = $('profileEditScreen'); if (es && !es.classList.contains('hidden')) renderEditList(); } catch {}
}
// v149: re-warm the (hidden) profile screen in the background after
// a profile edit. The save handlers null profileData so the next
// Profile tap refetches fresh data — but without a re-warm the tap
// blanked the screen and waited on /api/me, which is the same "not
// preloading" the post-game path had. Fire and forget: the screen
// is hidden while the user is on an edit screen, so the blank-and-
// fill is invisible, and the next Profile tap is instant again.
// v209: a profile change (a username above all) must reach the
// leaderboards at once — the Friends/Global rows used to render
// from caches that still held the old name, so @ceo sat on the
// Friends list after the server already had @jeff. Invalidate both
// caches and re-render in the background, so the next tab tap
// already shows the new name. When the lists were never rendered
// this session there is nothing to re-render; the invalidation
// alone makes the next visit fetch fresh. (v319: split out of
// rewarmProfile so the chart-exit path can invalidate without the
// blank-and-refetch — see closePerfChartModal.)
function invalidateLeaderboardCaches() {
  try { globalRows = null; globalRowsVersion = null; globalRowsEpoch++; friendsStale = true; } catch {}
  try { if (friendsRenderedScope !== null) renderFriendsUI().catch(() => {}); } catch {}
}
function rewarmProfile() {
  try { renderProfileUI().catch(() => {}); } catch {}
  invalidateLeaderboardCaches();
}
// v205: light profile refresh after a live online game ends (see the
// renderGame hook). Re-fetches /api/me and replaces the frozen
// profileData, then re-renders the stats list and chart. On ANY
// failure (offline, dead session) it does nothing at all — no
// redirect, no cache fallback: the local merge still shows the game
// if it is a local one, and the next profile open fetches fresh.
// v308 (Jeff, Dec 15, 2026): the profile stats are kept warm in
// the background — this is the single warm entry, called on app
// start (preload), after a game ends, after a puzzle best, and from
// the profile tab itself. Two changes: it no longer requires
// profileData to already exist (the old guard made the post-game
// refresh a no-op in exactly the broken case — preload failed, so
// nothing was ever loaded), and concurrent calls share one
// in-flight fetch instead of starting a second (a tab tap racing a
// warm joins it instead of duplicating it). The load goes through
// the same server + local-unsynced merge as the tab load
// (renderStatsList / mergedStatsForScope), so offline games are
// still counted.
let profileWarmInFlight = null;
async function refreshProfileStats() {
  if (!token) return;
  if (profileWarmInFlight) return profileWarmInFlight;
  profileWarmInFlight = (async () => {
    let d = null;
    try { d = await api('/api/me'); } catch { return; }
    if (!d || !d.user) return;
    profileData = d; me = d.user; persistMe(); cacheProfileData(d);
    try { renderStatsList(); } catch {}
    try { drawEloChart(); } catch {}
  })();
  profileWarmInFlight.finally(() => { profileWarmInFlight = null; });
  return profileWarmInFlight;
}
function fmt1(v) { return (Number(v) || 0).toFixed(1); }
// v293: profile 2/3-letter row text — "## of 109 (##%)", whole-number %.
function letterRowText(n, total) { const c = n || 0; return c + ' of ' + total + ' (' + Math.round(c / total * 100) + '%)'; }
// v291: the merged (server + local-unsynced) stats for the current
// profile scope — the one renderStatsList displays and the played
// 2/3-letter lists open from, so the row count and the list
// subheading always come from the same object.
// v298 (Jeff, Dec 14, 2026): an explicit scope overrides the
// profile tab's filter — the chart modal passes 'aggregate' so it
// always shows Aggregate data no matter which scope was active
// when the stat was tapped (v304: same rule, new overlay — the
// old Performance Charts page is gone). Callers that pass nothing
// keep the current scope (profile rows, 2/3-letter and Unique
// Words lists, Elo chart).
function mergedStatsForScope(scope) {
  if (!profileData || !profileData.profileStats) return null;
  const s = scope || statsScope;
  const server = profileData.profileStats[s] || profileData.profileStats.aggregate;
  // v210: layer the local outbox stats (finished games only —
  // rejected games are terminal and never merge) over the server
  // stats at display time only. The merge is never cached or written
  // back, so a server refresh after sync replaces it — never adds to
  // it, never double-counts. Offline it works from local data alone
  // (no fetch here at all).
  return mergeProfileStats(server, localProfileStats ? localProfileStats[s] : null);
}
function renderStatsList() {
  if (!profileData || !profileData.profileStats) return;
  const st = mergedStatsForScope();
  if (!st) return;
  // Once you have played a 10-letter word (the longest a word can
  // be on a 10-wide board), the longest-word stat becomes a count
  // of your 10-letter words. Tapping the row lists them; it looks
  // like every other stat line, not a link.
  // v305 (Jeff, Dec 15, 2026): the label is "10-letter words"
  // (hyphenated), on the profile row and in the modal title.
  const tenCount = st.tenLetterWordCount || 0;
  const longestLine = tenCount > 0
    ? ['10-letter words', tenCount]
    : ['Longest word', st.longestWord ? `${st.longestWord} (${st.longestWordLen})` : '—'];
  // v242 (Jeff, Dec 4, 2026): profile-stats order — puzzle score last,
  // Optimal renamed to 'Optimal word %'; every other label/value
  // exactly as before.
  const lines = [
    ['Average game score', st.avgGameScore], ['Highest game score', st.highestGameScore],
    ['Average word score', fmt1(st.avgWordScore)], ['Highest word score', st.highestWord ? `${st.highestWord} (${st.highestWordScore})` : '—'],
    longestLine,
    ['50+ point words', st.wordsOver50], ['100+ point words', st.wordsOver100],
    // v306 (Jeff, Dec 15, 2026): "Lifetime bingos" is just "Bingos"
    // now, and "Lifetime record" is just "Record" — the label and
    // the key comparison below both change, or the bingos tap
    // (data-bingos) silently breaks.
    ['Bingos', st.bingos],
    ['Optimal word %', fmt1(st.optimalPct) + '%'],
    ['Games played', st.gamesPlayed], ['Record', st.record || '0W-0L'],
    ['Unique words', st.uniqueWords],
    // v293 (Jeff, Dec 14, 2026): "## of 109 (##%)" / "## of 1095
    // (##%)", percentage rounded with no decimal places. The list
    // screens' subheadings keep their own "X of N played (#.#%)"
    // format — this is the profile rows only.
    ['2-letter words', letterRowText(st.uniqueTwoLetter || 0, 109)],
    ['3-letter words', letterRowText(st.uniqueThreeLetter || 0, 1095)],
    ['Average Daily Puzzle', fmt1(st.avgPuzzleScore) + '%'],
  ];
  // v209: no sync state in the profile at all — the "Games waiting
  // to sync" line (v106) and the "Couldn't sync" line (v208) are
  // both gone. Games sync immediately when online and quietly in
  // the background when they don't; the stats above already count
  // unsynced games through the local merge, so the user sees no
  // difference either way.
  // v313 (Jeff, Dec 16, 2026): basic users see a gold lock instead
  // of the number on the four chart rows — those charts are Pro
  // only. Labels stay, rows stay tappable (the tap opens the
  // upgrade modal). Pro users see numbers as before.
  const gatedPerfKeys = ['Average game score', 'Average word score', 'Optimal word %', 'Average Daily Puzzle'];
  const statsLocked = !(me && me.pro);
  $('statsList').innerHTML = lines.map(([k, v]) => `<div class="stat-line"${k === '10-letter words' ? ' data-ten-letter="1"' : ''}${k === '2-letter words' ? ' data-two-letter="1"' : ''}${k === '3-letter words' ? ' data-three-letter="1"' : ''}${k === '50+ point words' ? ' data-fifty-plus="1"' : ''}${k === '100+ point words' ? ' data-hundred-plus="1"' : ''}${k === 'Bingos' ? ' data-bingos="1"' : ''}${k === 'Unique words' ? ' data-unique-words="1"' : ''}${k === 'Average game score' ? ' data-perf-chart="game"' : ''}${k === 'Average word score' ? ' data-perf-chart="word"' : ''}${k === 'Optimal word %' ? ' data-perf-chart="opt"' : ''}${k === 'Average Daily Puzzle' ? ' data-perf-chart="puzzle"' : ''}${k === 'Highest game score' ? ' data-highest-game="1"' : ''}${k === 'Highest word score' ? ' data-highest-word="1"' : ''}${k === 'Longest word' ? ' data-longest-word="1"' : ''}><span>${k}</span><b>${(statsLocked && gatedPerfKeys.includes(k)) ? lockSVG(22) : numify(v)}</b></div>`).join('');
  const tenRow = $('statsList').querySelector('[data-ten-letter]');
  if (tenRow) tenRow.onclick = () => openTenLetterModal(st.tenLetterWords || []);
  // v295 (Jeff, Dec 14, 2026): the 50+ and 100+ rows open their
  // word lists in the same modal as the 10-letter row — same shape,
  // same row style, same tap-to-review. They look like every other
  // stat line, not links.
  const fiftyRow = $('statsList').querySelector('[data-fifty-plus]');
  if (fiftyRow) fiftyRow.onclick = () => openWordListModal('50+ point words', st.wordsOver50List || [], { showScores: true, emptyText: 'No 50+ point words yet.' });
  const hundredRow = $('statsList').querySelector('[data-hundred-plus]');
  if (hundredRow) hundredRow.onclick = () => openWordListModal('100+ point words', st.wordsOver100List || [], { showScores: true, emptyText: 'No 100+ point words yet.' });
  // v298 (Jeff, Dec 14, 2026): the Bingos row opens its
  // list in the same modal as the 50+/100+ rows — same shape, same
  // row style, same tap-to-review, blue "+##" scores, and the
  // count as a subheading under the title.
  const bingoRow = $('statsList').querySelector('[data-bingos]');
  if (bingoRow) bingoRow.onclick = () => openWordListModal('Bingos', st.bingosList || [], { showScores: true, subheading: (st.bingosList || []).length + ' bingos', emptyText: 'No bingos yet.' });
  // v291: the 2/3-letter rows open the played-words list for that
  // length, in the current scope. They look like every other stat
  // line, not links — same as the 10-letter row.
  const twoRow = $('statsList').querySelector('[data-two-letter]');
  if (twoRow) twoRow.onclick = () => openPlayedWords(2);
  const threeRow = $('statsList').querySelector('[data-three-letter]');
  if (threeRow) threeRow.onclick = () => openPlayedWords(3);
  // v291: the Unique words row opens the Unique Words list, same
  // shape as the rows above.
  const uniqRow = $('statsList').querySelector('[data-unique-words]');
  if (uniqRow) uniqRow.onclick = () => openUniqueWords();
  // v304 (Jeff, Dec 15, 2026): the four average rows open ONE chart
  // each in the word-list overlay modal — the separate Performance
  // Charts page is gone. Tapping Optimal Word % opens just that
  // chart. They look like every other stat line, not links — same
  // as the 10-letter row.
  document.querySelectorAll('#statsList [data-perf-chart]').forEach((row) => { row.onclick = () => openPerfChartModal(row.dataset.perfChart); });
  // Click a record word to open its board (v128, item 6): the stats
  // know which game and move each record word came from, so the row
  // opens the board at that move with the same arrows as a Game
  // History review. A word with a stored game but no move (v169)
  // still opens its game, at the start. A word with no stored game
  // at all (pre-v128 games) stays plain text — never a dead tap.
  // v212 item 15: tap the Highest Game Score row to open that
  // game in review — the same replay UI Game History opens, at the
  // final board. The stats know which game the number came from
  // (highestGameScoreGameId, server-side; null when the best game
  // is an unsynced local game or a pre-v212 game with no stored
  // id), so a row with no stored game stays plain text — never a
  // dead tap. Only this row is tappable; the other stat rows are
  // unchanged.
  const hgRow = $('statsList').querySelector('[data-highest-game]');
  if (hgRow && st.highestGameScoreGameId) {
    hgRow.classList.add('stat-line-clickable');
    hgRow.onclick = () => openStatGameBoard(st.highestGameScoreGameId);
  }
  const hiRow = $('statsList').querySelector('[data-highest-word]');
  if (hiRow && st.highestWordGameId) {
    hiRow.classList.add('stat-line-clickable');
    hiRow.onclick = () => openStatWordBoard(st.highestWordGameId, st.highestWordMoveIndex, st.highestWord);
  }
  const loRow = $('statsList').querySelector('[data-longest-word]');
  if (loRow && st.longestWordGameId) {
    loRow.classList.add('stat-line-clickable');
    loRow.onclick = () => openStatWordBoard(st.longestWordGameId, st.longestWordMoveIndex, st.longestWord);
  }
  // v175: warm the cache for both record games now, while the user
  // is still reading the stats — the tap then opens the review with
  // no network wait (see openStatWordBoard). Same for the best game.
  prefetchStatWordGame(st.highestGameScoreGameId);
  prefetchStatWordGame(st.highestWordGameId);
  prefetchStatWordGame(st.longestWordGameId);
}
// The 10-letter words list: a plain modal reusing the person-modal
// shell. The row that opens it looks like any other stat line.
// v303 (Jeff, Dec 15, 2026): the 10-letter list shows scores too
// now (its entries carry the play total, like the 50+/100+/bingo
// lists), so it passes showScores.
function openTenLetterModal(words) { openWordListModal('10-letter words', words, { showScores: true }); }
// v306 (Jeff, Dec 15, 2026): the background page must not scroll
// while a modal window is open — only the modal's own list
// scrolls. overflow:hidden on the body does NOT hold in the iOS
// Capacitor WebView (a drag on the backdrop still moves the page
// behind the modal), so the lock freezes the body in place:
// position:fixed + top set to the current scroll offset keeps the
// page visually exactly where it was, and the offset is restored
// on release. Holders are a SET, not a boolean: a second modal
// opening over the first (a challenge arriving while a word list
// is open) must not release the lock early, and the word-list
// modal keeps its holder through a game review (the tap hides the
// modal but the modal is still open behind the review, v299), so
// reopening it on exit is a no-op instead of a double lock. The
// first holder freezes the page; the last one out restores it.
function lockBodyScroll(holder) {
  if (bodyScrollLockHolders.size === 0) {
    bodyScrollLockY = window.scrollY || document.documentElement.scrollTop || 0;
    const b = document.body;
    b.style.position = 'fixed';
    b.style.top = (-bodyScrollLockY) + 'px';
    b.style.left = '0';
    b.style.right = '0';
  }
  bodyScrollLockHolders.add(holder);
}
function unlockBodyScroll(holder) {
  // Releasing a holder that isn't held is a no-op — otherwise a
  // stray unlock (hideChallengeModal from wipeAccountScreens on
  // sign-out, when no challenge was ever shown) would scrollTo
  // the last lock position out of nowhere.
  if (!bodyScrollLockHolders.has(holder)) return;
  bodyScrollLockHolders.delete(holder);
  if (bodyScrollLockHolders.size !== 0) return;
  const b = document.body;
  b.style.position = ''; b.style.top = ''; b.style.left = ''; b.style.right = '';
  window.scrollTo(0, bodyScrollLockY);
}
// v295 (Jeff, Dec 14, 2026): the same modal now serves the 50+ and
// 100+ point-word lists too — same shell, same row style, same tap
// to open the move in review. The title is set per list; everything
// else (clickable rows with data-game/data-move, prefetch of the
// first 10, plain text for entries with no stored game/move) is
// exactly the 10-letter behaviour.
function openWordListModal(title, words, opts) {
  opts = opts || {};
  $('tenLetterTitle').textContent = title;
  // v298 (Jeff, Dec 14, 2026): an optional subheading under the
  // title (the Bingos list shows its count here); hidden
  // when no subheading is passed.
  const sub = $('tenLetterSub'); if (sub) sub.textContent = opts.subheading || '';
  // Each word is clickable when it carries its game/move (v128,
  // item 6): tapping it opens that game's board at that move, the
  // same as the Highest/Longest rows. Entries may be plain strings
  // (old shape) or {word, gameId, moveIndex} objects; a word with
  // no stored game/move stays plain text, never a dead tap.
  // v298 (Jeff, Dec 14, 2026): opts.showScores adds a blue "+##"
  // flush right (the play's score) on the 50+/100+/bingo lists.
  // v303: the 10-letter list passes it too now (its entries carry
  // the play total). The word rides in data-word so the tap handler
  // still gets the bare word (the row's textContent now includes
  // the score span).
  $('tenLetterList').innerHTML = words.length
    ? words.map((w) => {
      const word = typeof w === 'string' ? w : (w && w.word) || '';
      const gid = w && w.gameId; const midx = w && w.moveIndex;
      const scoreHtml = (opts.showScores && w && typeof w.score === 'number') ? `<span class="word-score">+${w.score}</span>` : '';
      // v303: a row is clickable when it has a game — the move is
      // optional (a game whose move can't be located opens at the
      // first move, v169). A word with no stored game at all stays
      // plain text, never a dead tap.
      if (gid) return `<div class="ten-letter-word ten-letter-word-clickable" data-game="${gid}"${midx ? ` data-move="${midx}"` : ''} data-word="${word}">${word}${scoreHtml}</div>`;
      return `<div class="ten-letter-word">${word}${scoreHtml}</div>`;
    }).join('')
    : '<div class="ten-letter-word">' + (opts.emptyText || 'No 10-letter words yet.') + '</div>';
  $('tenLetterList').querySelectorAll('.ten-letter-word-clickable').forEach((el) => {
    el.onclick = () => {
      // v299: the review returns here — record the modal (title /
      // words / opts) and the list's scroll position before
      // closing it. The list scrolls internally (tenLetterList,
      // max-height 50vh); the window does not scroll behind a
      // fixed modal, so its scrollTop is the position to restore.
      const listEl = $('tenLetterList');
      const returnModal = { title, words, opts, scrollTop: listEl ? listEl.scrollTop : 0 };
      // v316: release the modal's scroll lock when the review opens —
      // the v306 keep-lock carried the body's top:-Y offset into the
      // review, shifting the board up by the profile's scroll, and a
      // review abandoned mid-way stranded the lock with no modal
      // visible (whole app frozen). The profile behind a full-screen
      // review can't scroll anyway, and the exit path re-locks when
      // the modal reopens.
      closeTenLetterModal();
      openStatWordBoard(Number(el.dataset.game), el.dataset.move ? Number(el.dataset.move) : null, el.dataset.word || el.textContent, returnModal);
    };
  });
  // v175: warm the cache for these games too (first 10), same as the
  // record rows — a tap on a word opens its review with no wait.
  // v299: warm ALL of them, not just the first 10 — the tap that
  // was slow was always past the first 10 (halfway down the
  // 50-point list, ~0.5s of fetch before the review appeared).
  // The resolved games land in statWordGameResolved, so those taps
  // enter the review in the same tick.
  words.forEach((w) => { if (w && w.gameId) prefetchStatWordGame(w.gameId); });
  $('tenLetterModal').classList.remove('hidden');
  lockBodyScroll('tenLetterModal'); // v306: freeze the page behind the modal
}
// Open the board for a record word (v128, item 6): fetch the game
// the word came from and drop into the same review window Game
// History uses, starting AT that move (moveIndex is 1-based, so
// replayIndex is set to it directly). The review row (Exit, ←, →,
// Game Stats) and the clock rewind behave exactly as if the game
// had been opened from the history list. v169: a game with no
// stored move opens at the start (replayIndex 0) instead of
// refusing the tap. A missing game falls back to the Game History
// list instead of crashing.
// v175: the record-word tap prefetches its game so the review
// opens instantly. The tap used to await GET /api/games/:id before
// anything appeared — on a slow connection that read as a dead tap
// (Jeff: "slight delay after hitting a best word"). The stats render
// already knows both record game ids, so the fetch happens in the
// background then; a warm tap opens the review from the cache with
// no network wait at all, and a cold tap falls back to the old
// fetch. The cache holds promises (a tap while the prefetch is
// still in flight just awaits the same request). A failed prefetch
// resolves to null so the tap retries live instead of opening
// nothing. Entries are capped (oldest evicted past 30) so the
// ten-letter list cannot grow the cache without bound. The cached
// game is deep-copied on open so the review can never mutate the
// cache entry. Offline taps still work when the game is cached;
// an uncached tap offline keeps the old "needs a connection" note.
// v299: where a word-list review returns to. Set by a tap on a
// word inside the ten-letter/50+/100+/bingo modal (that modal's
// title/words/opts + the list's scrollTop); the exit button
// reopens the modal there instead of leaving the user at the top
// of the Profile tab. Null for every non-modal review entry —
// set explicitly on each entry so a stale value can never reopen
// a modal the user did not come from.
// v299: entry sequence for cold review loads — a fetch that lands
// after the user left the review (or opened another one) is
// dropped instead of painting a stale board.
let reviewReturnModal = null;
let reviewEntrySeq = 0;
const statWordGameCache = {};
// v299: prefetches, resolved. A tap whose game is already in this
// map enters the review in the same tick — no await in the path
// at all. The promise cache above stays for in-flight dedup.
const statWordGameResolved = {};
function prefetchStatWordGame(gameId) {
  if (!gameId || statWordGameCache[gameId] || isOffline()) return;
  const ids = Object.keys(statWordGameCache);
  // v299: cap raised 30 → 150 — a word-list modal now warms ALL
  // its games (below), and evicting the earliest at 30 would
  // drop the top of the list just as the user scrolls to it.
  if (ids.length >= 150) { const old = ids[0]; delete statWordGameCache[old]; delete statWordGameResolved[old]; }
  statWordGameCache[gameId] = api(`/api/games/${gameId}`).then((g) => { if (g) statWordGameResolved[gameId] = g; return g; }).catch(() => null);
}
// v299: one entry path for finished-game reviews (stat words,
// best game, Game History). The review screen appears in the same
// tick as the tap in every case — the board is filled from the
// warm cache when the game is already resolved, and from the fetch
// behind it otherwise. The screen transition is never held on the
// network (v227 precedent: show first, patch in after).
// `moveIndex` is 1-based for stat words (null = final board); a
// null game means "loading" — renderGame() early-returns on
// !game, and the replay arrows/Hint/Stats all no-op until the
// game lands (replayCanStep guards game, reviewBoardHint guards
// a null replayIndex, reviewStatsBtn guards game.stats).
function enterReviewForGame(g, moveIndex, origin) {
  if (g) {
    game = JSON.parse(JSON.stringify(g));
    replayIndex = (g.moveLog && g.moveLog.length) ? (moveIndex ? Math.max(1, Math.min(moveIndex, g.moveLog.length)) : g.moveLog.length) : null;
    statShownGameId = g.id;
  } else {
    // Cold entry: strip the board/rack letter tiles so the review
    // never flashes the previous game's board while the fetch is
    // in flight (renderReplay rebuilds both from scratch on
    // apply). Scores and names repaint then too.
    try { document.querySelectorAll('#board .tile:not(.empty), #rack .tile:not(.empty)').forEach((t) => t.remove()); } catch {}
    game = null; replayIndex = null; statShownGameId = null;
  }
  gameFetchAt = Date.now(); pending = []; selectedRack = null;
  reviewMode = true; reviewOrigin = origin;
  enterReviewScreen();
}
function applyReviewGame(g, moveIndex) {
  game = JSON.parse(JSON.stringify(g));
  gameFetchAt = Date.now(); gameAppliedSeq = gameFetchSeq; pending = []; selectedRack = null;
  replayIndex = (g.moveLog && g.moveLog.length) ? (moveIndex ? Math.max(1, Math.min(moveIndex, g.moveLog.length)) : g.moveLog.length) : null;
  statShownGameId = g.id;
  renderGame();
}
// v299: the shared fetch-behind for a review entry. `onFail` is
// the entry's old failure destination (Game History for stat
// words/best game; the inline "Could not open that game." note
// for a history tap). A failure unwinds the review state first —
// the review screen is already showing by then.
function openReviewForGame(gameId, moveIndex, origin, returnModal, onFail) {
  // v306: a modal tap hides its modal but keeps the scroll lock;
  // every path that abandons the review without showing it must
  // release that holder, or the page stays frozen with no modal.
  if (!gameId) { unlockBodyScroll('tenLetterModal'); return; }
  reviewReturnModal = returnModal || null;
  // Every entry bumps the sequence — including a warm one — so a
  // cold load still in flight from a review the user already left
  // can never paint its game over the new review.
  const seq = ++reviewEntrySeq;
  const warm = statWordGameResolved[gameId];
  if (warm) { enterReviewForGame(warm, moveIndex, origin); return; }
  const fill = (g) => { if (!g || seq !== reviewEntrySeq || !reviewMode) return; applyReviewGame(g, moveIndex); };
  const fail = () => { if (seq !== reviewEntrySeq || !reviewMode) return; reviewMode = false; reviewReturnModal = null; clearReplay(); unlockBodyScroll('tenLetterModal'); if (onFail) onFail(); else openPastGames(); };
  const loadBehind = () => { api(`/api/games/${gameId}`).then((g) => { if (g) { statWordGameResolved[gameId] = g; statWordGameCache[gameId] = Promise.resolve(g); } fill(g); }).catch(fail); };
  const prefetched = statWordGameCache[gameId];
  if (prefetched) {
    // In-flight prefetch: the review is already on screen; the
    // board fills in when the same request lands. A failed
    // prefetch falls back to a live fetch, as before.
    enterReviewForGame(null, moveIndex, origin);
    prefetched.catch(() => null).then((g) => { if (g) fill(g); else loadBehind(); });
    return;
  }
  if (isOffline()) { $('status').textContent = 'Game History needs a connection.'; reviewReturnModal = null; unlockBodyScroll('tenLetterModal'); return; }
  enterReviewForGame(null, moveIndex, origin);
  loadBehind();
}
function openStatWordBoard(gameId, moveIndex, word, returnModal) {
  // v182: a record word from the Profile tab — Exit goes back
  // there. A modal tap passes its modal back (v299) so Exit
  // returns to the modal at its scroll position instead.
  openReviewForGame(gameId, moveIndex || 1, 'profile', returnModal || null);
}
// v212 item 15: open the Highest Game Score game in review. Same
// replay UI as Game History (openPastGameDetail) — the finished
// game at its final board, with the replay arrows — but entered
// from the Profile tab, so Exit goes back there (reviewOrigin
// 'profile', like the record words). A game with no moveLog has no
// replay; the index stays null so the board shows the final state
// as-is. Offline it works when the game is cached (prefetched in
// renderStatsList); otherwise it says so instead of a dead tap.
function openStatGameBoard(gameId) {
  openReviewForGame(gameId, null, 'profile', null);
}
// v306: keepLock (word tap → review) hides the modal but keeps its
// scroll-lock holder — the modal is still open behind the review.
function closeTenLetterModal(keepLock) { $('tenLetterModal').classList.add('hidden'); if (!keepLock) unlockBodyScroll('tenLetterModal'); }
$('tenLetterCloseBtn').onclick = closeTenLetterModal;
$('tenLetterModal').addEventListener('click', e => { if (e.target === $('tenLetterModal')) closeTenLetterModal(); });
// v195: the last visible CSS size of the chart canvas — the
// belt-and-braces guard so a hidden draw can never feed the
// backing-store (device px) width back in as CSS px.
let lastChartW = 0, lastChartH = 0;
function drawEloChart() {
  const cv = $('eloChart'); if (!cv || !profileData) return;
  const ctx = cv.getContext('2d');
  // v182: the canvas was drawn at its 340x110 backing store and
  // stretched to the full profile width (~390 CSS px, ~1170 device
  // px on a 3x iPhone) — that upscale is the blur. Size the backing
  // store to the CSS size x devicePixelRatio (capped at 3) and draw
  // in CSS pixels, so the line is sharp on retina.
  const dpr = Math.min(3, (typeof window !== 'undefined' && window.devicePixelRatio) || 1);
  const rect = (cv.getBoundingClientRect && cv.getBoundingClientRect()) || { width: 0, height: 0 };
  // v195: a hidden draw (display:none -> 0x0 rect) must never run —
  // the old `rect.width || cv.width` fallback read the backing-store
  // width (device px) as CSS px and multiplied it by dpr on every
  // hidden re-draw, thinning the 2px line by 3x a draw on iPhone.
  if (!rect.width || !rect.height) return;
  const w = Math.max(1, Math.round(rect.width || lastChartW));
  const h = Math.max(1, Math.round(rect.height || lastChartH));
  lastChartW = w; lastChartH = h;
  if (cv.width !== Math.round(w * dpr) || cv.height !== Math.round(h * dpr)) { cv.width = Math.round(w * dpr); cv.height = Math.round(h * dpr); }
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, w, h);
  let hist = (profileData.stats && profileData.stats.eloHistory) || [];
  const now = Date.now();
  // v262 (Jeff, Dec 8, 2026): the 1-month view always started at 1000,
  // which drew a false steep climb at the start of the line for any
  // established account — Jeff's 1m line jumped from 1000 to ~1300
  // even though his Elo never went near 1000 in the window. The 1-year
  // and All-time views don't show this: they include the account's
  // first games, which start near 1000, so the 1000 start is correct
  // there and those paths are left untouched. Anchor the 1-month line
  // at the Elo at the start of the window: the last recorded Elo
  // before the window. For an account newer than the window there is
  // no pre-window Elo, so 1000 is still the correct anchor.
  let anchor = 1000;
  if (chartRange === '1m') {
    const windowMs = 30 * 24 * 3600 * 1000;
    const before = hist.filter(h => now - new Date(h.created_at).getTime() >= windowMs);
    if (before.length) anchor = before[before.length - 1].elo_after;
    hist = hist.filter(h => now - new Date(h.created_at).getTime() < windowMs);
  }
  if (chartRange === '1y') hist = hist.filter(h => now - new Date(h.created_at).getTime() < 365 * 24 * 3600 * 1000);
  const pts = [anchor, ...hist.map(h => h.elo_after)];
  // A brand-new account has no history yet: draw a flat line at the
  // starting 1000 instead of a "no history" message.
  if (pts.length < 2) pts.push(anchor);
  const min = Math.min(...pts) - 20, max = Math.max(...pts) + 20;
  ctx.strokeStyle = '#03eaff'; ctx.lineWidth = 2; ctx.beginPath();
  // v292 (Jeff, Dec 14, 2026): the line starts at x=36, not 10 —
  // the left 36px is the gutter for the y-axis labels below (same
  // as the Performance Charts). Nothing else about the Elo chart
  // changes: same toggles, headers, colors, geometry.
  pts.forEach((v, i) => { const x = 36 + i * (w - 46) / (pts.length - 1); const y = h - 10 - ((v - min) / (max - min)) * (h - 20); if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y); });
  ctx.stroke();
  // v293: labels are the DATA high/low/mid for the period — the
  // ±20 buffer above stays in the line's scale only, so the top
  // label never reads 20 above the highest point.
  drawYAxisLabels(ctx, h, Math.min(...pts), Math.max(...pts), (v) => String(Math.round(v)));
}
// v293 (Jeff, Dec 14, 2026): the three small y-axis values down
// the left side of a chart — the HIGHEST data value, the LOWEST
// data value, and the middle point between them, for the shown
// period. The labels sit at fixed top / middle / bottom positions
// (baselines 17 and h-14 on a 110px canvas, so neither touches the
// edge); only the VALUES are data min/mid/max — the line itself
// keeps its visual buffer (Elo ±20, perf charts chartAxisScale's
// 10% pad), so the top/bottom labels never sit on the line's
// extremes. Pass the DATA min/max here, never the padded scale.
function drawYAxisLabels(ctx, h, lo, hi, fmt) {
  ctx.fillStyle = '#b3b2b1';
  ctx.font = '10px Arial, Helvetica, sans-serif';
  ctx.textAlign = 'left';
  ctx.textBaseline = 'alphabetic';
  const mid = (lo + hi) / 2;
  ctx.fillText(fmt(hi), 4, 17);
  ctx.fillText(fmt(mid), 4, h / 2 + 3);
  ctx.fillText(fmt(lo), 4, h - 14);
}
// v292: axis bounds for a chart from its values — pure, so
// verify-v292.js can eval it against fixtures. Percentage charts
// cap the top at 100 (Jeff, Dec 14, 2026) — the top label never
// reads above 100%; score charts have no cap. The bottom never
// goes below 0 (no metric here can).
function chartAxisScale(vals, pct) {
  let lo = Infinity, hi = -Infinity;
  for (const v of vals) { if (typeof v === 'number' && isFinite(v)) { if (v < lo) lo = v; if (v > hi) hi = v; } }
  if (!isFinite(lo)) { lo = 0; hi = 0; }
  const span = hi - lo || 1;
  let pad = span * 0.1;
  if (pad < 0.5) pad = 0.5;
  lo = Math.max(0, lo - pad);
  hi = hi + pad;
  if (pct) hi = Math.min(100, hi);
  return { lo: lo, hi: hi };
}
// v293 (Jeff, Dec 14, 2026): rolling 30-game daily averages for
// the Performance Charts — one point per calendar day (local
// day), whose value is the mean of the last 30 per-game points
// played up to and including that day (fewer than 30 when the
// account is young: the mean of however many exist). The point's
// timestamp is the last game of that day, so the line's x
// positions still match the games. Pure, so verify-v293.js can
// eval it against fixtures. This runs on the MERGED per-game
// series (server + local unsynced) in drawPerfChart, BEFORE the
// 1m/1y range filter — a day near the window's start needs the
// games before the window for its 30-game mean, and the anchor is
// then the last rolling value before the window, like the Elo
// chart's. The Elo chart is NOT rolled (not a Performance Chart).
// v302 (Jeff, Dec 14, 2026): the series only begins once 3
// games/puzzles exist — a day emits no point until the cumulative
// count up to and including it reaches 3, so the first point is
// the mean of the first 3 (never a lone first game at 0% optimal
// or a lone first solve at 100%). Days before the 3rd game emit
// nothing; after that, normal rolling-30 behavior is unchanged.
function rolling30Daily(series) {
  const pts = (series || []).filter((p) => Array.isArray(p) && typeof p[0] === 'number' && typeof p[1] === 'number' && isFinite(p[1])).sort((a, b) => a[0] - b[0]);
  const out = [];
  const dayKey = (t) => { const d = new Date(t); return d.getFullYear() + '-' + (d.getMonth() + 1) + '-' + d.getDate(); };
  let i = 0;
  while (i < pts.length) {
    let j = i;
    const day = dayKey(pts[i][0]);
    while (j + 1 < pts.length && dayKey(pts[j + 1][0]) === day) j++;
    if (j + 1 >= 3) {
      const start = Math.max(0, j - 29);
      let sum = 0;
      for (let k = start; k <= j; k++) sum += pts[k][1];
      out.push([pts[j][0], Math.round(sum / (j - start + 1) * 10) / 10]);
    }
    i = j + 1;
  }
  return out;
}
// v292 (Jeff, Dec 14, 2026): Performance Charts — opened from the
// Profile tab's Average game score / Average word score / Optimal
// word % / Average Daily Puzzle rows. v304 (Jeff, Dec 15, 2026):
// the separate four-chart page is gone — each row opens ONE
// Elo-style chart in the word-list overlay modal (openPerfChartModal),
// 340x110 canvas geometry like #eloChart, its own 1 month / 1 year
// / All time toggles (default 1 month, like the Elo chart) and a
// centered header — the stat title where "All-time high" sits on
// the Elo chart, with the current average below it. The header
// average is the merged last-30 average, so it always equals the
// tapped profile row. v298: the charts ALWAYS show Aggregate data,
// no matter which scope filter was active when the stat was tapped;
// the puzzle chart has no scope (puzzles are the same in every
// scope, like the profile's Average Daily Puzzle row).
const PERF_CHARTS = [
  { id: 'game', title: 'Average Game Score', avgKey: 'avgGameScore', avgEl: 'perfChartModalAvg', seriesKey: 'gameScore', cv: 'perfChartModalCv', pct: false, fmt: (v) => String(Math.round(v)), avgFmt: (v) => String(v), sampleLo: 140, sampleHi: 290 },
  { id: 'word', title: 'Average Word Score', avgKey: 'avgWordScore', avgEl: 'perfChartModalAvg', seriesKey: 'wordScore', cv: 'perfChartModalCv', pct: false, fmt: (v) => v.toFixed(1), avgFmt: (v) => fmt1(v), sampleLo: 9, sampleHi: 17.5 },
  { id: 'opt', title: 'Optimal Word %', avgKey: 'optimalPct', avgEl: 'perfChartModalAvg', seriesKey: 'optimalPct', cv: 'perfChartModalCv', pct: true, fmt: (v) => Math.round(v) + '%', avgFmt: (v) => fmt1(v) + '%', sampleLo: 12, sampleHi: 34 },
  { id: 'puzzle', title: 'Average Daily Puzzle', avgKey: 'avgPuzzleScore', avgEl: 'perfChartModalAvg', seriesKey: 'puzzleScore', cv: 'perfChartModalCv', pct: true, fmt: (v) => Math.round(v) + '%', avgFmt: (v) => fmt1(v) + '%', sampleLo: 58, sampleHi: 91 },
];
let perfChartRanges = { game: '1m', word: '1m', opt: '1m', puzzle: '1m' };
// v319 (Jeff, Dec 17, 2026): the locked paywall's background chart
// is SAMPLE data, not the user's real chart — a fixed, deterministic
// series that always runs lower-left to upper-right, so the teaser
// always looks like a rising chart whatever the real data does.
// 30 fractions, wavy but overall rising from 0.02 to exactly 1.00 —
// dips after rises (v321, Jeff: the v319 straight climb looked too
// perfect) so the line reads as a real chart, not a ruler. Mapped per stat
// through sampleLo/sampleHi above (plausible ranges in each stat's
// own unit — the y-axis labels derive from the sample while locked).
const PERF_SAMPLE_SHAPE = [.02, .08, .06, .12, .18, .15, .22, .20, .27, .33, .30, .37, .43, .40, .47, .45, .52, .58, .55, .62, .60, .67, .73, .70, .77, .75, .82, .80, .90, 1];
function drawPerfChart(def) {
  const cv = $(def.cv); if (!cv) return;
  const ctx = cv.getContext('2d');
  // Same DPR sizing + hidden-draw guard as drawEloChart (v182/v195).
  const dpr = Math.min(3, (typeof window !== 'undefined' && window.devicePixelRatio) || 1);
  const rect = (cv.getBoundingClientRect && cv.getBoundingClientRect()) || { width: 0, height: 0 };
  if (!rect.width || !rect.height) return;
  const w = Math.max(1, Math.round(rect.width));
  const h = Math.max(1, Math.round(rect.height));
  if (cv.width !== Math.round(w * dpr) || cv.height !== Math.round(h * dpr)) { cv.width = Math.round(w * dpr); cv.height = Math.round(h * dpr); }
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, w, h);
  const now = Date.now();
  // v319 (Jeff, Dec 17, 2026): locked (Free) users see the SAMPLE
  // series behind the paywall — never the real games — so the
  // teaser always climbs lower-left to upper-right. Unlocked users
  // (and the post-Go-Pro reveal redraw) always get the real
  // rolling series below. The sample spans the last 30 days, so
  // the 1m/1y window filters keep all 30 points and the y-axis
  // labels derive from the sample values while locked.
  const locked = !(me && me.pro);
  let series;
  if (locked) {
    series = PERF_SAMPLE_SHAPE.map((f, i) => [now - (29 - i) * 86400000, def.sampleLo + f * (def.sampleHi - def.sampleLo)]);
  } else {
    const st = mergedStatsForScope('aggregate');
    // v293: plot the ROLLING 30-game daily average, not per-game
    // values — per-game points are jumpy; one point per day, the
    // mean of the last 30 games as of that day (puzzle chart: last
    // 30 solves). The header "current average" is still the last-30
    // average from the stats, so it agrees with the line's end.
    series = rolling30Daily((st && st.chartSeries && st.chartSeries[def.seriesKey]) || []);
  }
  const range = perfChartRanges[def.id] || '1m';
  // Mirror the Elo chart's anchor (v262): the 1-month view starts
  // at the last value before the window, not at the first
  // in-window point, so a long-established account doesn't draw a
  // false climb from the window's first point.
  let anchor = null, pts = series;
  if (range === '1m' || range === '1y') {
    const windowMs = (range === '1m' ? 30 : 365) * 24 * 3600 * 1000;
    const before = series.filter((p) => now - p[0] >= windowMs);
    if (before.length) anchor = before[before.length - 1][1];
    pts = series.filter((p) => now - p[0] < windowMs);
  }
  const vals = anchor === null ? pts.map((p) => p[1]) : [anchor, ...pts.map((p) => p[1])];
  // v302 (Jeff, Dec 14, 2026): with fewer than 3 games/puzzles
  // the gated series is empty — draw NOTHING (no fake flat line
  // at 0, no 0%/0%/0% labels); the canvas was already cleared
  // above. A single real point (3 games on one day) still draws
  // flat at that value, as before.
  if (!vals.length) return;
  if (vals.length < 2) vals.push(vals[0]);
  const scale = chartAxisScale(vals, def.pct);
  ctx.strokeStyle = '#03eaff'; ctx.lineWidth = 2; ctx.beginPath();
  vals.forEach((v, i) => {
    const x = 36 + i * (w - 46) / (vals.length - 1);
    const y = h - 10 - ((v - scale.lo) / (scale.hi - scale.lo)) * (h - 20);
    if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
  });
  ctx.stroke();
  // v293: labels are the DATA high/low/mid of the plotted rolling
  // values for the period — the chartAxisScale pad stays in the
  // line's scale only.
  drawYAxisLabels(ctx, h, Math.min(...vals), Math.max(...vals), def.fmt);
}
// v304 (Jeff, Dec 15, 2026): one chart per overlay modal — the
// separate four-chart Performance Charts page is gone. Tapping a
// profile average row opens just that chart in the word-list
// overlay shell (same rounded card, X close, dimmed profile
// behind), with the same toggles and labels as the old page's
// card. The canvas sizes to the modal on open (drawPerfChart
// reads its rect), and a resize/orientation change while the
// modal is open redraws it at the new width.
// v293 (carried over): every open starts on 1 month — ranges do
// not carry over from the last open, and each chart's range is
// independent of the others. v298 (carried over): the modal
// ALWAYS shows Aggregate data, no matter which scope filter was
// active when the stat was tapped — drawPerfChart reads the
// Aggregate merge, and statsScope is never written here, so closing the modal shows the scope the user
// left it on. The Elo chart is not part of this (it stays
// scope-following); the puzzle chart was already scope-independent.
let perfChartModalDef = null;
// v317 (Jeff, Dec 17, 2026): set while the chart paywall's Go Pro
// defers the profile refresh — the in-place re-render runs once
// the modal closes (see closePerfChartModal), never while the
// reveal is on screen. v319: the deferred step is an in-place
// re-render from the patched cache, not a rewarm — the profile
// behind the modal is visible, so a blank-and-refetch would show.
let perfChartProChanged = false;
function openPerfChartModal(chartId) {
  const def = PERF_CHARTS.find((c) => c.id === chartId); if (!def) return;
  perfChartModalDef = def;
  perfChartRanges = { game: '1m', word: '1m', opt: '1m', puzzle: '1m' };
  const st = mergedStatsForScope('aggregate');
  $('perfChartModalTitle').textContent = def.title;
  // v313 (Jeff, Dec 16, 2026): basic users get the upgrade modal
  // instead of the chart — gold lock where the average would be,
  // toggles hidden, the REAL chart still drawn behind (dimmed), and
  // the paywall panel over it. Pro users are unaffected.
  const locked = !(me && me.pro);
  const avgEl = $(def.avgEl);
  const cv = $(def.cv);
  const paywall = $('perfChartPaywall');
  if (locked) {
    if (avgEl) avgEl.innerHTML = lockSVG(22);
    $('perfChartModalToggles').classList.add('hidden');
    if (cv) { cv.style.height = '200px'; cv.style.opacity = '0.2'; cv.style.filter = 'blur(1px)'; }
    if (paywall) paywall.style.display = 'flex';
  } else {
    if (avgEl) avgEl.textContent = def.avgFmt((st && st[def.avgKey]) || 0);
    $('perfChartModalToggles').classList.remove('hidden');
    // v316 (Jeff, Dec 17, 2026): unlocked charts are 200px tall like
    // the locked paywall panel — the cleared height fell back to the
    // canvas attribute ratio (~90px). Elo chart untouched.
    if (cv) { cv.style.height = '200px'; cv.style.opacity = ''; cv.style.filter = ''; }
    if (paywall) paywall.style.display = 'none';
  }
  document.querySelectorAll('#perfChartModalToggles .chart-toggle').forEach((b) => b.classList.toggle('active', b.dataset.perfRange === '1m'));
  $('perfChartModal').classList.remove('hidden');
  lockBodyScroll('perfChartModal'); // v306: freeze the page behind the chart
  drawPerfChart(def);
}
function closePerfChartModal() {
  $('perfChartModal').classList.add('hidden'); perfChartModalDef = null; unlockBodyScroll('perfChartModal');
  // v319 (Jeff, Dec 17, 2026): if Pro was turned on from this
  // modal's paywall, do NOT rewarmProfile() here — renderProfileUI
  // always blankProfileUI()s first (name/Elo/stats/chart wiped,
  // then a /api/me round-trip before repaint), and the profile tab
  // is the VISIBLE screen behind this modal, so the user watched
  // the whole tab blank out and wait for a reload; the stats-list
  // collapse also shifted the page. The v317 defer already patched
  // profileData.user.pro and me.pro in place, so the data is fresh
  // — just re-render the pro-dependent bits in place from the
  // patched cache: the stat rows (locks -> numbers, same
  // fixed-height rows, so no shift) and the gem next to the name.
  // No null, no fetch, no blank. Leaderboard caches still
  // invalidate in the background so the gem shows on the next
  // Friends/Global visit.
  if (perfChartProChanged) {
    perfChartProChanged = false;
    try { renderStatsList(); } catch {}
    try { appendProCrown($('profileName'), !!(me && me.pro)); } catch {}
    invalidateLeaderboardCaches();
  }
  // v313: leave the modal exactly as the next open expects — toggles
  // back, canvas undimmed at its normal height, paywall hidden.
  $('perfChartModalToggles').classList.remove('hidden');
  const cv = $('perfChartModalCv'); if (cv) { cv.style.height = ''; cv.style.opacity = ''; cv.style.filter = ''; }
  const paywall = $('perfChartPaywall'); if (paywall) paywall.style.display = 'none';
}
$('perfChartCloseBtn').onclick = closePerfChartModal;
$('perfChartModal').addEventListener('click', e => { if (e.target === $('perfChartModal')) closePerfChartModal(); });
document.querySelectorAll('#perfChartModalToggles .chart-toggle').forEach((b) => { b.onclick = () => {
  const def = perfChartModalDef; if (!def) return;
  perfChartRanges[def.id] = b.dataset.perfRange;
  document.querySelectorAll('#perfChartModalToggles .chart-toggle').forEach((x) => x.classList.toggle('active', x === b));
  drawPerfChart(def);
}; });
// v314 (Jeff, Dec 16, 2026): the buttons work now — no payment.
// v317 (Jeff, Dec 17, 2026): the reveal is IN PLACE — the same
// modal, the same 200px canvas, no close/reopen. setPro runs with
// the profile refresh deferred (see setPro), so profileData stays
// loaded and drawPerfChart draws the real data at once — no
// refetch wait, no blank frame from a nulled cache, and the
// profile behind the modal does not re-render mid-reveal. A
// failed switch leaves the paywall up so the user can retry.
$('perfChartGoProBtn').onclick = async () => {
  const btn = $('perfChartGoProBtn'); if (btn) btn.disabled = true;
  await setPro(true, { deferProfileRefresh: true });
  if (btn) btn.disabled = false;
  if (!(me && me.pro && perfChartModalDef)) return;
  const def = perfChartModalDef;
  const st = mergedStatsForScope('aggregate');
  const avgEl = $(def.avgEl);
  if (avgEl) avgEl.textContent = def.avgFmt((st && st[def.avgKey]) || 0);
  $('perfChartModalToggles').classList.remove('hidden');
  const cv = $(def.cv);
  if (cv) { cv.style.height = '200px'; cv.style.opacity = ''; cv.style.filter = ''; }
  const paywall = $('perfChartPaywall'); if (paywall) paywall.style.display = 'none';
  perfChartProChanged = true;
  drawPerfChart(def);
};
// The modal is narrower than the old page and the canvas is sized
// from its rect on every draw — redraw at the new width if the
// viewport changes while the modal is open.
window.addEventListener('resize', () => { if (perfChartModalDef && !$('perfChartModal').classList.contains('hidden')) drawPerfChart(perfChartModalDef); });
window.addEventListener('orientationchange', () => { if (perfChartModalDef && !$('perfChartModal').classList.contains('hidden')) drawPerfChart(perfChartModalDef); });
// v195: draw synchronously from the cached profile, so the chart is
// there the moment the tab opens — no blank frame, no fetch wait.
// v308 (Jeff, Dec 15, 2026): open the profile tab cache-first —
// when nothing is loaded yet, paint the last-known profile at once
// (renderProfileUI with the cached payload renders synchronously,
// no blank wait) and refresh silently behind it, instead of
// blanking while /api/me runs. No cache at all falls back to the
// plain fetch path. The in-flight guard in refreshProfileStats
// means a tap racing a warm never fetches twice.
function openProfileTab() {
  hapticLight(); show('profileScreen');
  if (!profileData) {
    const cached = loadCachedProfileData();
    if (cached) { renderProfileUI(cached).catch(() => {}); refreshProfileStats().catch(() => {}); return; }
    renderProfileUI();
  } else drawEloChart();
}
$('tabProfile').onclick = openProfileTab;
// Tapping your own pfp on the home screen opens the profile tab
// (v133): exactly what the profile tab does.
$('homePfp').onclick = openProfileTab;
$('homePfp').addEventListener('keydown', e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); $('homePfp').onclick(); } });
// Game History (v123, item 6; renamed v124): the finished games list, from the
// server (GET /api/games). Each row shows the opponent's pic and
// username, the score, and the date; tapping one opens its final board in
// review mode (Exit, replay arrows, Game Stats).
// Whether the "Could not open that game." note is already showing in
// the list (v124) — the list is rebuilt on every open, so this resets
// there; it keeps a repeated failed tap from stacking duplicate notes.
let openFailNoteShown = false;
// Game History filter + paging (v128, items 4+5): the same three
// filter tabs as the stats screen (Aggregate, Vs Humans, Vs Bots)
// sit at the top of the list, and the list pages 25 games at a
// time with a Load more button. historyState holds, per scope, the
// games loaded so far and whether more remain server-side; a scope
// with games: null has not been fetched yet. Vs Humans is personas
// + real players (they count as human stats, same as the stats
// screen); Vs Bots is Fishstick + Doppelgänger only.
let historyScope = 'aggregate';
let historyState = {
  aggregate: { games: null, hasMore: true },
  vsHumans: { games: null, hasMore: true },
  vsBots: { games: null, hasMore: true },
};
// Scopes with a first page already in flight (v133): warming never
// fires a second fetch for a scope that is cached or in flight.
const historyWarmInFlight = new Set();
function historyScopeState() { return historyState[historyScope] || historyState.aggregate; }
// v218 (Jeff, Nov 30, 2026): the game log pages at 10 — Jeff
// reported "always seems to be the 2 before load more". No
// hardcoded 2 exists anywhere on this path (the client asked
// limit=25, the server honours it, the list renders every row it
// is given, no CSS cap, /api/games is network-only in the service
// worker), so the page size is set to the 10 he asked for: 10
// entries before "Load more", 10 per page.
// v225 (Jeff, Dec 1, 2026): 25 at a time now — same path, the
// client asks limit=25 and the server honours it (server.js clamps
// limit to max 50, default 25), so 25 entries before "Load more",
// 25 per page.
async function fetchHistoryPage(scope, offset) {
  const r = await api('/api/games?limit=25&offset=' + offset + '&scope=' + scope);
  return { games: (r && r.games) || [], hasMore: !!(r && r.hasMore) };
}
// Warm one scope's first page in the background (v133): a scope
// with games already cached, or already being fetched, is skipped.
function warmHistoryScope(scope) {
  if (!historyState[scope] || historyState[scope].games || historyWarmInFlight.has(scope)) return;
  if (isOffline()) return;
  historyWarmInFlight.add(scope);
  fetchHistoryPage(scope, 0).then(({ games, hasMore }) => {
    historyState[scope] = { games, hasMore };
  }).catch(() => {}).finally(() => { historyWarmInFlight.delete(scope); });
}
// Warm all three filters' first pages (v133): Vs Humans and Vs Bots
// are already in hand when their tab is tapped, so the list renders
// from cache with no network wait. Load more still pages from the
// cached state (hasMore/offset) as before.
function warmHistoryScopes() { ['aggregate', 'vsHumans', 'vsBots'].forEach(warmHistoryScope); }
// One row per finished game (v125): the opponent's profile pic and
// username, the score, and the date. The W/L badge is gone. The
// username is always white (v128); the SCORE is Duello blue when
// you won, white when you lost. The bot emoji sits straight on the
// black (v128), same as the Fishstick pic — no grey circle.
function pastGameRowEl(g) {
  const row = document.createElement('button');
  row.className = 'past-game-row';
  const date = g.finishedAt ? new Date(g.finishedAt).toLocaleDateString(undefined, { month: 'short', day: 'numeric' }) : '';
  const picEl = document.createElement('span');
  picEl.className = 'past-game-pic';
  if (g.opponentKind === 'fishstick') { picEl.classList.add('past-game-pic-plain'); picEl.innerHTML = '<img src="/assets/fishstick.png?v=1" alt="Fishstick">'; }
  else if (g.opponentKind === 'competitive') { picEl.classList.add('past-game-pic-plain'); picEl.textContent = '🤖'; }
  else if (g.opponentPhoto) picEl.innerHTML = `<img src="${g.opponentPhoto}" alt="">`;
  else picEl.innerHTML = silhouetteSVG(28);
  // v217 item 12: the opponent's pfp opens their player card instead
  // of the review — the tap must not reach the row. Bots (Fishstick,
  // Doppelgänger) have no profile, so their pfp stays untappable.
  // The history row carries '@username' and no Elo; the card fetches
  // the Elo once it opens (see openPersonModal).
  if (g.opponentKind === 'human' || g.opponentKind === 'persona') {
    picEl.style.cursor = 'pointer';
    picEl.onclick = (e) => {
      if (e && e.stopPropagation) e.stopPropagation();
      const username = String(g.opponentUsername || '').replace(/^@/, '');
      openPersonModal({ name: g.opponentName || username, username, elo: '—', photoData: g.opponentPhoto || null, isYou: false, isPersona: g.opponentKind === 'persona', pro: !!g.opponentPro });
    };
  }
  const oppEl = document.createElement('span');
  oppEl.className = 'past-game-opp';
  oppEl.textContent = g.opponentUsername || g.opponentName || 'Opponent';
  const scoreEl = document.createElement('span'); scoreEl.className = 'past-game-score num ' + (g.result === 'win' ? 'past-game-score-win' : 'past-game-score-loss'); scoreEl.textContent = `${g.myScore}–${g.oppScore}`;
  const dateEl = document.createElement('span'); dateEl.className = 'past-game-date'; dateEl.textContent = date;
  row.append(picEl, oppEl, scoreEl, dateEl);
  row.onclick = () => openPastGameDetail(g.id);
  return row;
}
// An offline game not on the server yet (v209): finished and waiting
// to sync, or rejected and awaiting the silent retry. It renders
// exactly like a synced game — no sync state, no reason — and a tap
// opens the review from the record's own move log (there is no server
// row to fetch yet). The drain deletes the outbox record the moment
// the game lands, so the row is replaced by its server twin on the
// next history refresh.
function pastGameLocalRowEl(rec) {
  const row = document.createElement('button');
  row.className = 'past-game-row';
  const g = (rec && rec.game) || {};
  const scores = g.scores || {};
  const myScore = scores.human || 0, oppScore = scores.bot || 0;
  const picEl = document.createElement('span');
  picEl.className = 'past-game-pic past-game-pic-plain';
  if (rec.botType === 'fishstick') picEl.innerHTML = '<img src="/assets/fishstick.png?v=1" alt="Fishstick">';
  else picEl.textContent = '🤖';
  const oppEl = document.createElement('span');
  oppEl.className = 'past-game-opp';
  // v219 (Jeff, Dec 1, 2026): both bots always show as their @handle
  // in the game log — the synced rows already get '@doppelganger' /
  // '@fishstick' from the server (server.js:3569), but this offline
  // row hardcoded the display names. The stored handles are
  // 'doppelganger' and 'fishstick' (server.js:66-69) — those are the
  // canonical handles, with the @ prefix.
  oppEl.textContent = rec.botType === 'fishstick' ? '@fishstick' : '@doppelganger';
  const scoreEl = document.createElement('span');
  scoreEl.className = 'past-game-score num ' + (myScore > oppScore ? 'past-game-score-win' : 'past-game-score-loss');
  scoreEl.textContent = `${myScore}–${oppScore}`;
  const dateEl = document.createElement('span');
  dateEl.className = 'past-game-date';
  dateEl.textContent = rec.finishedAt ? new Date(rec.finishedAt).toLocaleDateString(undefined, { month: 'short', day: 'numeric' }) : '';
  row.append(picEl, oppEl, scoreEl, dateEl);
  row.onclick = () => openPastGameLocalDetail(rec);
  return row;
}
// Review for an offline game with no server row yet (v209): the same
// review screen as a synced game, driven by the record's own move log
// and final board. The board was stored plain (no __premiums — the
// clone drops custom array props), so re-attach them for the review.
function openPastGameLocalDetail(rec) {
  const g = rec && rec.game;
  if (!g) return;
  if (g.board && g.premiums) { try { g.board.__premiums = g.premiums; } catch {} }
  game = g; gameFetchAt = Date.now(); pending = []; selectedRack = null;
  // v215: the review deck comes from this record's per-move rack
  // log — the only place racks survive (a synced game's outbox
  // record is deleted on sync, and the server never stores racks).
  game._reviewPlays = (rec.plays || []).slice();
  reviewMode = true;
  replayIndex = (g.moveLog && g.moveLog.length) ? g.moveLog.length : null;
  statShownGameId = g.id;
  reviewOrigin = 'gamelog';
  enterReviewScreen();
}
function renderPastGamesList(games) {
  const list = $('pastGamesList');
  list.innerHTML = '';
  // v209: offline games not on the server yet render as ordinary games,
  // merged into the list by date. They are bot games, so they only belong
  // in the Aggregate and Vs Bots scopes.
  const local = [];
  if (historyScope === 'aggregate' || historyScope === 'vsBots') {
    for (const rec of (rejectedOutboxRecs || []).concat(pendingOutboxRecs || [])) {
      if (rec && (rec.status === 'rejected' || rec.status === 'finished') && rec.game) local.push(rec);
    }
    local.sort((a, b) => new Date(b.finishedAt || 0) - new Date(a.finishedAt || 0));
  }
  const merged = local.map((rec) => ({ at: new Date(rec.finishedAt || 0).getTime(), el: pastGameLocalRowEl(rec) }))
    .concat(((games || []).map((g) => ({ at: new Date(g.finishedAt || g.createdAt || 0).getTime(), el: pastGameRowEl(g) }))))
    .sort((a, b) => b.at - a.at);
  if (!merged.length) {
    const note = document.createElement('div');
    note.className = 'past-games-note';
    note.textContent = 'No finished games yet.';
    list.appendChild(note);
      return;
  }
  merged.forEach((r) => list.appendChild(r.el));
  // v182: warm the full payloads for the rendered rows (the same
  // prefetch as the v175 record words) — a tap on one opens its
  // review from the cache instead of awaiting a fetch.
  // v299: all rendered rows, not just the first 10 — the same
  // halfway-down-the-list tap that was slow in the word lists.
  (games || []).forEach((g) => { if (g && g.id) prefetchStatWordGame(g.id); });
}
// Switch the history filter (v128, item 4): the active tab is
// highlighted like the stats tabs, and the list shows that scope's
// cached games at once — or fetches its first page if it has not
// been loaded yet. Paging is per-scope: each filter keeps its own
// loaded games and hasMore.
function setHistoryScope(scope) {
  if (!historyState[scope]) scope = 'aggregate';
  historyScope = scope;
  document.querySelectorAll('.history-tab').forEach(x => x.classList.toggle('active', x.dataset.scope === scope));
  const st = historyState[scope];
  if (st.games) {
    renderPastGamesList(st.games);
    // v167: the cached list renders at once, but it is only as fresh
    // as the last warm/fetch for this scope — a game finished since
    // then (e.g. a Doppelgänger game finished after the boot warm)
    // would never show on this tab otherwise. Refresh quietly in
    // the background; refreshPastGamesCache re-renders only if the
    // first page changed, so a no-change tap leaves the list — and
    // its scroll — untouched.
    refreshPastGamesCache(scope);
    return;
  }
  const list = $('pastGamesList');
  list.innerHTML = '<div class="past-games-note">Loading…</div>';
  if (isOffline()) { list.innerHTML = '<div class="past-games-note">Game History needs a connection.</div>'; return; }
  fetchHistoryPage(scope, 0).then(({ games, hasMore }) => {
    historyState[scope] = { games, hasMore };
    if (historyScope === scope) renderPastGamesList(games);
  }).catch(() => {
    if (historyScope === scope) list.innerHTML = '<div class="past-games-note">Could not load game history.</div>';
  });
}
// v231 item 10a: endless scroll — no Load More button. The next 25
// load when the user scrolls near the bottom (window scroll — the
// document scrolls, no .screen has overflow). The in-flight flag
// replaces the old button's disabled state: one fetch at a time,
// and a failure just retries on the next scroll. After every batch
// the fill check below loads again while the page is still short,
// so the whole history is reachable with no tapping.
let historyLoadingMore = false;
function historyNearBottom() {
  return (window.innerHeight + window.scrollY) >= (document.documentElement.scrollHeight - 400);
}
function maybeLoadMoreHistory() {
  if ($('pastGamesScreen').classList.contains('hidden')) return;
  const st = historyScopeState();
  if (!st || !st.hasMore || !st.games) return;
  if (historyLoadingMore) return;
  if (!historyNearBottom()) return;
  loadMoreHistory();
}
// Load more (v128, item 5): append the next 25 games for the active
// filter.
async function loadMoreHistory() {
  const st = historyScopeState();
  if (!st || !st.hasMore || !st.games) return;
  if (isOffline()) return;
  if (historyLoadingMore) return;
  historyLoadingMore = true;
  const scope = historyScope;
  try {
    const { games, hasMore } = await fetchHistoryPage(scope, st.games.length);
    if (historyScope !== scope) return;
    st.games = st.games.concat(games);
    st.hasMore = hasMore;
    renderPastGamesList(st.games);
  } catch (e) {
    // The next scroll retries.
  } finally {
    historyLoadingMore = false;
  }
  // Fill check: the page is still short (or the user is still near
  // the bottom) — load the next batch at once.
  if (st.hasMore) maybeLoadMoreHistory();
}
async function openPastGames() {
  show('pastGamesScreen');
  // v231 item 10a: the fixed bottom back button's height drives the
  // fade mask + bottom padding (same as the Dictionary list).
  const pill = $('pastGamesBackBtn');
  if (pill) $('pastGamesScreen').style.setProperty('--dict-pill-h', pill.offsetHeight + 'px');
  openFailNoteShown = false;
  // Warm the other filters too (v133): Vs Humans / Vs Bots are
  // already cached by the time their tab is tapped.
  try { warmHistoryScopes(); } catch {}
  // The username under the heading (v124): whose history this is.
  const un = (me && me.username) || (profileData && profileData.user && profileData.user.username) || '';
  $('pastGamesUser').textContent = un ? '@' + un : '';
  document.querySelectorAll('.history-tab').forEach(x => x.classList.toggle('active', x.dataset.scope === historyScope));
  const list = $('pastGamesList');
  const st = historyScopeState();
  // Already warmed in the background (v126): show at once, then
  // refresh quietly so a game finished since the warm still appears.
  if (st.games) {
    renderPastGamesList(st.games);
    refreshPastGamesCache();
    return;
  }
  list.innerHTML = '<div class="past-games-note">Loading…</div>';
  if (isOffline()) { list.innerHTML = '<div class="past-games-note">Game History needs a connection.</div>'; return; }
  try {
    const { games, hasMore } = await fetchHistoryPage(historyScope, 0);
    historyState[historyScope] = { games, hasMore };
    renderPastGamesList(games);
  } catch (e) {
    list.innerHTML = '<div class="past-games-note">Could not load game history.</div>';
  }
}
// Quiet refresh (v126): re-fetch the first page in the background
// and re-render only if it changed (a game finished since the
// list loaded). Never shows a Loading note; a no-change refresh
// leaves the screen — and its scroll — untouched. A changed first
// page resets the scope to that fresh page; the user can Load more
// again from there.
// v167: takes an optional scope (default: the active tab). A tab tap
// on a cached scope calls this too (see setHistoryScope): the boot
// warm freezes every scope at boot time, so without a refresh here
// a game finished after the warm never appeared on its tab —
// recent Doppelgänger games were missing from Vs Bots all session.
function refreshPastGamesCache(wantScope) {
  if (isOffline()) return;
  const scope = wantScope || historyScope;
  fetchHistoryPage(scope, 0).then(({ games, hasMore }) => {
    if (historyScope !== scope) return;
    const st = historyState[scope];
    const oldIds = (st && st.games ? st.games.slice(0, games.length) : []).map(g => g.id).join(',');
    const newIds = games.map(g => g.id).join(',');
    if (oldIds === newIds) return;
    historyState[scope] = { games, hasMore };
    renderPastGamesList(games);
  }).catch(() => {});
}
// Back from a review (v125): the list is already in hand, so show it
// at once — no fetch, no Loading note. Falls back to a fresh fetch
// when there is no cached list (a direct review entry).
function showPastGamesCached() {
  show('pastGamesScreen');
  openFailNoteShown = false;
  const un = (me && me.username) || (profileData && profileData.user && profileData.user.username) || '';
  $('pastGamesUser').textContent = un ? '@' + un : '';
  document.querySelectorAll('.history-tab').forEach(x => x.classList.toggle('active', x.dataset.scope === historyScope));
  const st = historyScopeState();
  if (st.games) renderPastGamesList(st.games);
  else openPastGames();
}
function openPastGameDetail(gameId) {
  // v182: the tap used to await GET /api/games/:id before anything
  // appeared — on a slow connection that read as a dead tap (the
  // same delay the v175 record-word prefetch fixed). The list
  // prefetches the rendered games when it renders, so a tap on one
  // opens from the cache with no network wait; a cold tap falls back
  // to the live fetch, and an offline tap still works when cached.
  // v299: same shared entry as the stat words — the review screen
  // appears in the same tick as the tap, warm or cold. A failed
  // load keeps the old behaviour (v124): never fail silently — say
  // so in the list instead of staying quiet.
  openReviewForGame(gameId, null, 'gamelog', null, () => {
    restoreScrollOnShow = true; showPastGamesCached();
    const list = $('pastGamesList');
    if (list && !openFailNoteShown) {
      const note = document.createElement('div');
      note.classList.add('past-games-note', 'open-fail');
      note.textContent = 'Could not open that game.';
      list.prepend(note);
      openFailNoteShown = true;
    }
  });
}
// Review entry (v123, item 6): a finished game from Game History.
// Unlike enterGameScreen (a new game), there is no countdown, no
// clock reset, and no live stream — the game is over, so the board
// just shows its final state with the review buttons.
function enterReviewScreen() {
  gameAppliedSeq = gameFetchSeq;
  clearStatDelay();
  countdownActive = false;
  // v215: a fresh review starts with no Optimal state — a previous
  // review left mid-Reveal must not leak its label or tiles
  // into this one (renderReplay also resets on every step).
  reviewHintStage = null; reviewHintMove = null; reviewHintStep = -1;
  reviewOptCacheGame = null; reviewOptCacheStep = -1; reviewOptCacheMove = null; reviewOptCacheRack = null;
  const reviewHintBtn = $('reviewHintBtn');
  if (reviewHintBtn) reviewHintBtn.textContent = 'Optimal';
  // v270: the bubble is NOT reset above — hide it here or a stale
  // score survives into this review (same leak as the finish reset).
  hideReviewOptimalBubble();
  $('statWindow').classList.add('hidden');
  $('gameDim').classList.remove('dimmed');
  $('countdownOverlay').classList.add('hidden');
  $('gameScreen').classList.remove('counting');
  // v316: defensive release — a word-list review must never carry
  // the tenLetterModal lock into the game screen (see the
  // closeTenLetterModal change in openWordListModal).
  unlockBodyScroll('tenLetterModal');
  show('gameScreen');
  renderGame();
}
$('pastGamesBtn').onclick = openPastGames;
$('pastGamesBackBtn').onclick = () => goBackTo('profileScreen');
document.querySelectorAll('.history-tab').forEach(x => { x.onclick = () => setHistoryScope(x.dataset.scope); });
// v231 item 10a: endless scroll — the window scroll listener loads
// the next 25 when the history screen is showing and the scroll
// reaches near the bottom (maybeLoadMoreHistory guards the rest).
window.addEventListener('scroll', maybeLoadMoreHistory, { passive: true });
// v291: scoped to #profileScreen — the played-words list reuses
// .stats-tab for its own All/Played/Unplayed pills, and those must
// not switch the profile scope.
document.querySelectorAll('#profileScreen .stats-tab').forEach(b => b.onclick = () => { statsScope = b.dataset.scope; document.querySelectorAll('#profileScreen .stats-tab').forEach(x => x.classList.toggle('active', x === b)); renderStatsList(); });
document.querySelectorAll('.elo-box .chart-toggle').forEach(b => b.onclick = () => { chartRange = b.dataset.range; document.querySelectorAll('.elo-box .chart-toggle').forEach(x => x.classList.toggle('active', x === b)); drawEloChart(); });
$('gearBtn').onclick = async () => {
  if (!token) return;
  // v227: open Settings AT ONCE — the old order awaited
  // renderProfileUI() first, which stalls ~1.2s offline (the api()
  // retry loop on a failing /api/me) and left the tap dead; worse,
  // its late show() could clobber a later navigation (e.g. the
  // Dictionary screen opened in the meantime). The text values paint
  // when the data lands (renderEditList below), same as the v203
  // never-dead-end rule for a failed profile load.
  show('profileEditScreen');
  setPushNote('');
  refreshPushToggle();
  if (!profileData) await renderProfileUI();
  // v203: never dead-end on a failed profile load — Settings still
  // opens (show() paints the photo from the persisted user) instead
  // of the tap doing nothing. renderEditList only runs when profile
  // data is in hand, so the text values stay exactly as they were
  // (blank behind the drill-ins by design, per Jeff Nov 27). A
  // missing token means renderProfileUI already routed to auth.
  if (profileData) renderEditList();
};
// v203: the Settings Photo row's thumbnail, painted on EVERY entry to
// Settings — not just the gear/save paths that run renderEditList.
// The Pro screen's Back button (and every drill-in Back button) shows
// Settings via show() without renderEditList, so the thumbnail sat as
// an empty dark circle (the .settings-pfp span's own background) even
// though the photo was in hand — Jeff's Nov 27 screenshot. This paints
// ONLY the photo: the text values are NOT touched here (they stay as
// renderEditList left them — blank behind the drill-ins by design, per
// Jeff Nov 27). Sources in preference order: the live profile, this
// session's me, the persisted me (v200 carries the photo), the cached
// profile. A stalled decode still swaps to the silhouette (v200).
function paintSettingsPhoto() {
  const pfp = $('editRowPfp'); if (!pfp) return;
  const candidates = [];
  if (profileData && profileData.user) candidates.push(profileData.user);
  if (me) candidates.push(me);
  try { const stored = loadPersistedMe(); if (stored) candidates.push(stored); } catch {}
  try { const cached = loadCachedProfileData(); if (cached && cached.user) candidates.push(cached.user); } catch {}
  const u = candidates.find((c) => usablePhoto(c)) || null;
  pfp.innerHTML = u ? `<img src="${u.photoData}" alt="">` : silhouetteSVG(32);
  armPfpTimeouts();
}
// v147: the settings list shows the account's current values. The
// email address is deliberately NOT shown here (Jeff: it appears
// only when you tap the Email row).
function renderEditList() {
  const u = (profileData && profileData.user) || me;
  if (!u) return;
  $('editRowFirstName').textContent = u.firstName || '';
  $('editRowLastName').textContent = u.lastName || '';
  $('editRowUsername').textContent = '@' + (u.username || '');
  $('editRowPro').textContent = u.pro ? 'Duello Pro' : 'Duello Free';
  // v294 (Jeff, Dec 14, 2026): gem badge tight against the
  // value text (2px gap via .pro-crown), shown ONLY on Duello Pro
  // — appendProCrown removes it for Free. Must run AFTER the
  // textContent assignment above, which wipes the span's children.
  appendProCrown($('editRowPro'), !!u.pro);
  // v203: the photo paints via paintSettingsPhoto (same call show()
  // makes on every Settings entry — broader fallback chain).
  paintSettingsPhoto();
  // v180: repaint the Push row's status whenever Settings renders.
  refreshPushStatusRow();
}
$('editFirstNameRow').onclick = () => openFieldEditor('firstName');
$('editLastNameRow').onclick = () => openFieldEditor('lastName');
$('editUsernameRow').onclick = () => openFieldEditor('username');
$('editEmailRow').onclick = () => openFieldEditor('email');
$('editPasswordRow').onclick = () => openPasswordScreen();
$('editProRow').onclick = () => openProScreen('profileEditScreen');
$('editPhotoRow').onclick = () => openPhotoScreen();
// v183: tapping the Push row opens the drill-in with the status +
// instructions. The retry lives on the drill-in's Retry button:
// permission is re-checked fresh, a granted permission registers at
// once, a never-asked permission gets the one setup ask. A denied
// permission never re-prompts; the drill-in says to fix it in iOS
// Settings instead. The row + drill-in refresh after the retry.
$('pushSettingRow').onclick = () => { if (!IS_CAPACITOR) return; openPushScreen(); };
$('pushRetryBtn').onclick = async () => {
  if (!IS_CAPACITOR) return;
  const P = pushPlugin(); if (!P) { refreshPushStatusRow(); return; }
  let perm = null;
  try { perm = await P.checkPermissions(); }
  catch (e) { updatePushDiag({ permission: 'check-failed: ' + (e && e.message ? e.message : 'unknown error') }); return; }
  const recv = (perm && perm.receive) || 'unknown';
  updatePushDiag({ permission: recv });
  if (recv === 'granted') await registerPushToken();
  else if (recv === 'prompt') maybeRequestPushAtSetup();
  refreshPushStatusRow();
};
$('pushBackBtn').onclick = () => goBackTo('profileEditScreen');
$('pushPrefChallenges').onclick = () => setPushPref('challenges', !$('pushPrefChallenges').classList.contains('on'));
$('pushPrefFriendRequests').onclick = () => setPushPref('friendRequests', !$('pushPrefFriendRequests').classList.contains('on'));
$('pushPrefPuzzleReminders').onclick = () => setPushPref('puzzleReminders', !$('pushPrefPuzzleReminders').classList.contains('on'));
$('pushPrefMarketing').onclick = () => setPushPref('marketing', !$('pushPrefMarketing').classList.contains('on'));
// v151: the policy opens inside the app. window.open('/privacy.html',
// '_blank') is a no-op in the Capacitor WebView (no Browser plugin,
// WKWebView swallows _blank), so the row did nothing on Jeff's
// phone. The bundled /privacy.html stays the single source of truth:
// its <main> is fetched once and injected here.
async function openPrivacyScreen() {
  show('profilePrivacyScreen');
  // v231 item 9: the fixed bottom back button's height drives the
  // fade mask + bottom padding (same as the Dictionary list).
  const pill = $('privacyBackBtn');
  if (pill) $('profilePrivacyScreen').style.setProperty('--dict-pill-h', pill.offsetHeight + 'px');
  const box = $('privacyContent');
  if (!box || box.dataset.loaded) return;
  try {
    const r = await fetch('/privacy.html');
    if (!r.ok) throw new Error('Privacy Policy could not be loaded.');
    const html = await r.text();
    const m = html.match(/<main>([\s\S]*?)<\/main>/);
    box.innerHTML = m ? m[1] : html;
    box.dataset.loaded = '1';
  } catch { box.innerHTML = '<p>Could not load the Privacy Policy. Check your connection and try again.</p>'; }
}
$('privacyRow').onclick = () => openPrivacyScreen();
$('privacyBackBtn').onclick = () => goBackTo('profileEditScreen');
// v218 (Jeff, Nov 30, 2026): Rules — the same construction as the
// Privacy Policy above: the bundled /rules.html stays the single
// source of truth, its <main> is fetched once and injected here,
// and both back buttons go to Settings.
async function openRulesScreen() {
  show('profileRulesScreen');
  // v231 item 11: the fixed bottom back button's height drives the
  // fade mask + bottom padding (same as the Dictionary list).
  const pill = $('rulesBackBtn');
  if (pill) $('profileRulesScreen').style.setProperty('--dict-pill-h', pill.offsetHeight + 'px');
  const box = $('rulesContent');
  if (!box || box.dataset.loaded) return;
  try {
    const r = await fetch('/rules.html');
    if (!r.ok) throw new Error('Rules could not be loaded.');
    const html = await r.text();
    const m = html.match(/<main>([\s\S]*?)<\/main>/);
    box.innerHTML = m ? m[1] : html;
    box.dataset.loaded = '1';
  } catch { box.innerHTML = '<p>Could not load the Rules. Check your connection and try again.</p>'; }
}
$('rulesRow').onclick = () => openRulesScreen();
$('rulesBackBtn').onclick = () => goBackTo('profileEditScreen');
// v227 (Jeff, Dec 2, 2026): Dictionary browser — the same bundled
// word list + definitions the game uses (ensureLocalWords + the
// definitions bundle), so the 15,153 new words are in here too.
// Search mirrors the friends search: 250ms debounce, live filtering
// as you type, results capped at 5. The word lists live on their
// own screen (profileDictionaryListScreen): every word with its
// definition to the right, full scroll, fixed Back + fade mask.
// Tapping a search result shows its definition in the centered box
// (showWordDefinition). Two deliberate differences from the friends
// search: dictionary search is prefix matching (a substring over
// 145k words floods on short queries), and results do not auto-clear
// after 10 seconds (a lookup is not a transient people search —
// clearing it would eat the definition being read).
let dictWordsSorted = null, dictTwoLetter = null, dictThreeLetter = null;
async function ensureDictWords() {
  const set = await ensureLocalWords();
  if (!set) return null;
  if (!dictWordsSorted) {
    dictWordsSorted = [...set].sort();
    dictTwoLetter = dictWordsSorted.filter(w => w.length === 2);
    dictThreeLetter = dictWordsSorted.filter(w => w.length === 3);
  }
  return dictWordsSorted;
}
function dictPrefixMatches(q, limit) {
  // Binary search the sorted list for the first word >= q, then scan
  // forward while the prefix holds — no full-list scan per keystroke.
  const words = dictWordsSorted;
  let lo = 0, hi = words.length;
  while (lo < hi) { const mid = (lo + hi) >> 1; if (words[mid] < q) lo = mid + 1; else hi = mid; }
  const out = [];
  for (let i = lo; i < words.length && out.length < limit; i++) {
    if (!words[i].startsWith(q)) break;
    out.push(words[i]);
  }
  return out;
}
// v241 (Jeff, Dec 4, 2026): profanity masking in the Dictionary.
// Display-only — the underlying words and definitions are unchanged,
// so search matching (prefix over the real words) and gameplay are
// unaffected; only what the Dictionary SHOWS is masked. Category A
// (152 words): the word displays masked and its definition is replaced
// with the naughty-word message. Category B (23 words): the word
// displays as-is, but the swear word inside its definition is masked
// with the same rule. Mask rule: the last 2 letters of the profane
// root become ** (FUCK -> FU**, FUCKING -> FU**ING,
// MOTHERFUCKER -> MOTHERFU**ER, BULLSHIT -> BULLSH**, ASSHOLE -> A**HOLE).
// NOT censored: the mild families (DAMN, HELL, BLOODY, CRAP, FART,
// JACKASS, SOD, TURD, BOOB, TIT, BUGGER), PUSSYCAT/PUSSYFOOT, anatomy
// (PENIS etc.), and words that only contain a profanity substring or
// use it in a non-profane sense (DONKEY's "a domesticated ass",
// DOORKNOB's "knob", COCKEREL, CHINKIER, MATTERY). The words stay
// fully playable on the board — a played FUCK shows as FUCK in the
// game, the game log and reviews. Source of truth:
// ~/workspace/duello-censored-words.txt.
const CENSORED_WORDS = new Set([
  'ARSE', 'ARSEHOLE', 'ARSEHOLES', 'ARSES', 'ASS', 'ASSES', 'ASSHAT', 'ASSHATS',
  'ASSHOLE', 'ASSHOLES', 'ASSWIPE', 'ASSWIPES', 'BADASS', 'BADASSES', 'BASTARD', 'BASTARDISE',
  'BASTARDIZE', 'BASTARDS', 'BASTARDY', 'BITCH', 'BITCHED', 'BITCHES', 'BITCHIER', 'BITCHIEST',
  'BITCHINESS', 'BITCHING', 'BITCHY', 'BOLLOCKING', 'BOLLOCKS', 'BULLSHIT', 'BULLSHITS', 'CHINK',
  'CHINKS', 'CHINKY', 'COCK', 'COCKBLOCK', 'COCKBLOCKS', 'COCKED', 'COCKING', 'COCKS',
  'COCKSUCKER', 'CUNT', 'CUNTS', 'DAGO', 'DAGOS', 'DICK', 'DICKED', 'DICKHEAD',
  'DICKHEADS', 'DICKING', 'DICKS', 'DIPSHIT', 'DIPSHITS', 'DUMBASS', 'DUMBASSES', 'DYKE',
  'DYKES', 'FAG', 'FAGGOT', 'FAGGOTS', 'FAGOT', 'FAGOTS', 'FAGS', 'FUCK',
  'FUCKED', 'FUCKER', 'FUCKERS', 'FUCKFACE', 'FUCKFACES', 'FUCKHEAD', 'FUCKHEADS', 'FUCKING',
  'FUCKOFF', 'FUCKS', 'FUCKUP', 'FUCKUPS', 'FUCKWIT', 'FUCKWITS', 'GOOK', 'GOOKS',
  'HORSESHIT', 'JAP', 'JAPS', 'KAFFIR', 'KAFFIRS', 'KIKE', 'KIKES', 'KNOB',
  'KNOBS', 'NIGGA', 'NIGGAS', 'NIGGER', 'NIGGERS', 'OUTBITCH', 'OUTBITCHED', 'OUTBITCHES',
  'PISS', 'PISSANT', 'PISSANTS', 'PISSED', 'PISSER', 'PISSERS', 'PISSES', 'PISSING',
  'PRICK', 'PRICKED', 'PRICKING', 'PRICKS', 'PUSSIES', 'PUSSY', 'SHIT', 'SHITBAG',
  'SHITBAGS', 'SHITFACED', 'SHITHEAD', 'SHITHEADS', 'SHITHOLE', 'SHITHOLES', 'SHITLOAD', 'SHITLOADS',
  'SHITS', 'SHITSTORM', 'SHITSTORMS', 'SHITTED', 'SHITTIER', 'SHITTIEST', 'SHITTING', 'SHITTY',
  'SLUT', 'SLUTS', 'SLUTTIER', 'SLUTTIEST', 'SLUTTISH', 'SLUTTY', 'SPIC', 'SPICS',
  'TWAT', 'TWATS', 'WANK', 'WANKED', 'WANKER', 'WANKERS', 'WANKING', 'WANKS',
  'WETBACK', 'WETBACKS', 'WHORE', 'WHORED', 'WHOREHOUSE', 'WHORES', 'WHORING', 'WHORISH',
]);
const CENSORED_DEF_WORDS = new Set([
  'BASEBORN', 'BITCHILY', 'BLOWSIER', 'BLOWSIEST', 'BLOWSY', 'DOUCHEBAGS', 'EFF', 'EFFED',
  'FRICKING', 'MERDE', 'MILF', 'MILFS', 'MOFO', 'MOFOS', 'SHINOLA', 'SHITE',
  'SHITTINESS', 'SLATTERNLY', 'SUMBITCH', 'SUMBITCHES', 'TARTIER', 'TARTIEST', 'TARTY',
]);
// Profanity roots, longest first: the mask hides the last 2 letters
// of the root inside the word (FUCK -> FU**, BULLSHIT -> BULLSH**).
const CENSORED_ROOTS = ['BASTARD', 'WETBACK', 'BELLEND', 'BOLLOCK', 'FAGGOT', 'KAFFIR', 'NIGGER', 'BITCH', 'PUSSY', 'WHORE', 'CHINK', 'NIGGA', 'PRICK', 'FUCK', 'SHIT', 'CUNT', 'COCK', 'DICK', 'PISS', 'WANK', 'ARSE', 'SLUT', 'FAG', 'TWAT', 'KNOB', 'DYKE', 'KIKE', 'SPIC', 'JAP', 'DAGO', 'GOOK', 'ASS'];
const NAUGHTY_DEF = "can't show this definition, it's a naughty word";
function maskWord(word) {
  const s = String(word || '');
  const up = s.toUpperCase();
  for (const r of CENSORED_ROOTS) {
    const i = up.indexOf(r);
    if (i >= 0) { const st = i + r.length - 2; return s.slice(0, st) + '**' + s.slice(st + 2); }
  }
  // No root inside (WHORING, PUSSIES — the root's vowel dropped):
  // mask the 3rd and 4th letters, keep the rest.
  if (up.length >= 4) return s.slice(0, 2) + '**' + s.slice(4);
  if (up.length === 3) return s.slice(0, 2) + '*';
  return s;
}
// The word as the Dictionary displays it: masked for Category A,
// as-is for everything else.
function displayWord(word) {
  const w = String(word || '').toUpperCase();
  return CENSORED_WORDS.has(w) ? maskWord(w) : w;
}
// Mask every word token containing a profanity root. Only ever called
// for the 23 curated Category B words, whose definitions were checked
// to hold profanity solely in its profane sense — DONKEY's
// "a domesticated ass" never passes through here.
const CENSORED_ROOT_RE = new RegExp("\\b[\\w']*(?:" + CENSORED_ROOTS.join('|') + ")[\\w']*\\b", 'gi');
function maskDefinitionText(text) {
  return String(text || '').replace(CENSORED_ROOT_RE, (m) => maskWord(m));
}
// Full "WORD (pos) — definition" line for the definition popovers.
// Category A: masked word + the naughty-word message, no pos.
// Category B: word as-is + the definition with its swear word masked.
function displayDefinitionLine(word, d) {
  const w = String(word || '').toUpperCase();
  const dw = displayWord(w);
  if (CENSORED_WORDS.has(w)) return dw + ' — ' + NAUGHTY_DEF;
  if (!d) return dw + ' — Could not load definition.';
  const body = CENSORED_DEF_WORDS.has(w) ? maskDefinitionText(d.definition) : d.definition;
  return dw + ' ' + (d.pos ? '(' + d.pos + ') ' : '') + '— ' + body;
}
// Username profanity block (Jeff, Dec 9, 2026): same rule as the
// server — a username must not contain a swear or slur. Silent by
// design: a blocked name shows the exact same 'That username is
// taken.' message as a taken name. Short roots (ASS, COCK, DICK,
// JAP, SPIC, KNOB, ARSE, PUSSY, CUM, ANAL) only block as a whole
// token, so CLASSIC and TYLERBASS pass; a small allowlist covers
// confidently innocent words that contain a blocked substring.
// Sexual/anatomical terms (Jeff, Dec 10, 2026) live in
// USERNAME_BLOCK_EXTRA_WORDS, NOT in CENSORED_WORDS — BOOB/TIT are
// mild in-game by Jeff's Dec 4, 2026 call, so they must never be
// added to the masking list. This set mirrors the server's
// USERNAME_BLOCK_WORDS additions exactly; server and client must
// agree on every case.
const USERNAME_BLOCK_EXTRA_WORDS = new Set([
  'anal', 'anally', 'anus', 'areola', 'blowjob', 'blowjobs', 'boob', 'boobies',
  'boobs', 'boner', 'boners', 'breast', 'breasts', 'bukkake', 'buttocks', 'clit',
  'clitoris', 'clits', 'cooch', 'coochie', 'cum', 'cumming', 'cums', 'cunnilingus',
  'dildo', 'dildos', 'ejaculate', 'ejaculated', 'ejaculates', 'ejaculating',
  'ejaculation', 'ejaculations', 'erection', 'erections', 'fellatio', 'gangbang',
  'gangbangs', 'genital', 'genitalia', 'genitals', 'groin', 'handjob', 'handjobs',
  'hardon', 'hentai', 'horny', 'hornier', 'horniest', 'jizz', 'labia',
  'masturbate', 'masturbated', 'masturbates', 'masturbating', 'masturbation',
  'milf', 'milfs', 'nipple', 'nipples', 'nude', 'nudes', 'orgasm', 'orgasmic',
  'orgasms', 'ovary', 'ovaries', 'penis', 'penises', 'porn', 'porno', 'pornography',
  'porns', 'pubic', 'queef', 'rimjob', 'schlong', 'scrotal', 'scrotum', 'semen',
  'sex', 'sexier', 'sexiest', 'sexy', 'sperm', 'testicle', 'testicles',
  'testicular', 'threesome', 'threesomes', 'tit', 'tits', 'titties', 'titty',
  'uterus', 'vag', 'vagina', 'vaginal', 'vaginas', 'womb',
  // Hate/extremist, impersonation, and violent/sexual crime words
  // (Jeff, Dec 10, 2026): same silent block. Impersonation names
  // (DUELLO, ADMIN, SUPPORT, OFFICIAL) are token-only via the
  // collision roots so fans pass (DUELLOFAN, SUPPORTER, UNOFFICIAL,
  // ADMINISTRATOR); MODERATOR stays substring (no innocent use).
  // '1488' is digits, not a letter token — handled separately in
  // usernameHasProfanity below.
  'admin', 'duello', 'hitler', 'kkk', 'moderator', 'molest', 'molested',
  'molester', 'molesters', 'molesting', 'molestation', 'nazi', 'nazis',
  'official', 'pedo', 'pedophile', 'pedophiles', 'rape', 'raped', 'rapes',
  'raping', 'rapist', 'rapists', 'support', 'swastika', 'swastikas',
  // Drugs (incl. weed — Jeff, Dec 10, 2026), self-harm, OnlyFans,
  // and porn sites/terms (Jeff, Dec 10, 2026): same silent block.
  // 'cutting' is in per the tiebreaker (ambiguous — err toward
  // blocking). 'xxx' is token-only (3 letters, length filter).
  'bdsm', 'brazzer', 'brazzers', 'cocaine', 'crack', 'cutting', 'fentanyl',
  'fetish', 'fetishes', 'fetishist', 'heroin', 'killmyself', 'meth', 'naked',
  'onlyfan', 'onlyfans', 'pornhub', 'selfharm', 'suicide', 'suicides',
  'suicidal', 'weed', 'xvideo', 'xvideos', 'xxx',
  // Murder/violence, alcohol, gambling, weapons, and more sexual
  // slang (Jeff, Dec 10, 2026): same silent block. 'kill' stays
  // substring (skill family is in the innocent list instead);
  // 'assault' is substring via the override below ('ass' root
  // would otherwise make it token-only). 'gunner' is in per the
  // tiebreaker (Arsenal fans are a real use, but the tiebreaker
  // says block when unsure). 'daddy'/'facial'/'69' are in per the
  // tiebreaker too (father/skincare/birth-year readings noted).
  // '69' is digits — handled separately in usernameHasProfanity.
  'alcohol', 'alcoholic', 'alcoholics', 'alcoholism', 'alcohols', 'assault',
  'assaulted', 'assaulting', 'assaults', 'bbc', 'bbw', 'beer', 'beers', 'bet',
  'bets', 'betting', 'blackjack', 'blackjacks', 'bomb', 'booze', 'boozed',
  'boozer', 'boozers', 'boozing', 'bourbon', 'bourbons', 'bookie', 'bookies',
  'brandy', 'brandies', 'casino', 'casinos', 'champagne', 'champagnes',
  'creampie', 'creampies', 'cuck', 'cuckold', 'cuckolds', 'cucks', 'daddy',
  'daddies', 'dilf', 'dilfs', 'drunk', 'drunkard', 'drunkards', 'drunks',
  'facial', 'facials', 'gamble', 'gambled', 'gambler', 'gamblers', 'gambles',
  'gambling', 'gin', 'grenade', 'grenades', 'gun', 'gunner', 'gunners',
  'homicide', 'homicides', 'kill', 'killer', 'killers', 'killing', 'knife',
  'knives', 'liquor', 'liquors', 'lotteries', 'lottery', 'lotto',
  'manslaughter', 'missile', 'missiles', 'murder', 'murdered', 'murderer',
  'murderers', 'murdering', 'murders', 'orgies', 'orgy', 'pistol', 'pistols',
  'poker', 'rifle', 'rifles', 'roulette', 'roulettes', 'rum', 'scotch',
  'shooter', 'shooters', 'shoot', 'shotgun', 'shotguns', 'slots', 'sniper',
  'snipers', 'sportsbook', 'sportsbooks', 'swinger', 'swingers', 'tequila',
  'tequilas', 'vodka', 'vodkas', 'weapon', 'weapons', 'whiskey', 'whiskeys',
  // v279 (Jeff, Dec 10, 2026 — 'wayyyy more thorough'): the token-only
  // roots had ~1,650 passing compounds (bbclife, assman, ...). New
  // substring words below, plus the generated compound list after them.
  // Compounds are exact-match only (they contain a collision root, so
  // they can't be substrings) — but a compound IS the username in the
  // realistic evasion, so exact match closes the hole. 'balls' and
  // 'poon' are new collision roots (token-only): 'balls' protects the
  // 70 sports/food -balls words, 'poon' protects spoon/harpoon/lampoon.
  'balls', 'beaner', 'beaners', 'bimbo', 'bimboes', 'bimbos', 'cameltoe', 'cameltoes',
  'christkiller', 'christkillers', 'coon', 'coons', 'cottonpicker', 'cottonpickers', 'cripple', 'crippled',
  'crippler', 'cripplers', 'cripples', 'crippling', 'darkie', 'darkies', 'dickwad', 'dickwads',
  'dong', 'donged', 'donging', 'dongs', 'douche', 'douchebag', 'douchebags', 'douched',
  'douches', 'fatso', 'fatsoes', 'fatsos', 'floozies', 'floozy', 'hardass', 'hardasses',
  'harlot', 'harlotries', 'harlotry', 'harlots', 'hebe', 'hebes', 'honkies', 'honky',
  'hunchback', 'hunchbacks', 'jackass', 'jackasses', 'jigaboo', 'jigaboos', 'junglebunnies', 'junglebunny',
  'junk', 'junked', 'junking', 'junks', 'kickass', 'kickasses', 'kraut', 'krauts',
  'lameass', 'lameasses', 'lardass', 'lardasses', 'limey', 'limeys', 'midget', 'midgets',
  'mongoloid', 'mongoloids', 'mooseknuckle', 'mooseknuckles', 'mulatto', 'mulattoes', 'mulattos', 'negress',
  'negresses', 'negroid', 'negroids', 'pecker', 'peckerhead', 'peckerheads', 'peckers', 'peckerwood',
  'peckerwoods', 'pickaninnies', 'pickaninny', 'pikey', 'pikeys', 'poon', 'poonani', 'poonanis',
  'poons', 'poontang', 'poontangs', 'porchmonkey', 'porchmonkeys', 'punani', 'punanis', 'raghead',
  'ragheads', 'retard', 'retarded', 'retarding', 'retards', 'sambo', 'samboes', 'sambos',
  'shaft', 'shafts', 'sheenies', 'sheeny', 'skank', 'skanked', 'skanker', 'skankers',
  'skankier', 'skankiest', 'skanking', 'skanks', 'skanky', 'smartass', 'smartasses', 'spastic',
  'spasticity', 'spastics', 'spaz', 'spazes', 'spazz', 'spazzed', 'spazzes', 'spazzing',
  'spearchucker', 'spearchuckers', 'strumpet', 'strumpets', 'tard', 'thot', 'thots', 'tightass',
  'tightasses', 'towelhead', 'towelheads', 'trailertrash', 'uncletom', 'wang', 'wangs', 'wench',
  'wenched', 'wencher', 'wenchers', 'wenches', 'wenching', 'whitetrash', 'wigga', 'wiggas',
  'wigger', 'wiggers', 'wop', 'wops', 'yid', 'yids',
  // v279 generated compounds (1,426): root + common affix, both orders.
  // Only compounds that PASSED the v278 checker are listed (already-
  // blocked ones omitted). Dictionary words biggin/gunking/hardballs
  // were excluded as innocent; hardass/gunman/titman were kept per
  // the tiebreaker (profane/weapons reading dominates).
  'adminbad', 'adminbig', 'adminbigdick', 'adminboy', 'admindark', 'admindr', 'adminduello', 'adminevil',
  'adminfan', 'admingirl', 'admingod', 'adminhard', 'adminhead', 'adminhot', 'adminhunter', 'adminking',
  'adminlick', 'adminlife', 'adminlil', 'adminlong', 'adminlord', 'adminlover', 'adminman', 'adminmaster',
  'adminmr', 'adminqueen', 'adminreal', 'adminsuck', 'adminthe', 'adminwild', 'adminx', 'adminxxx',
  'analbad', 'analbig', 'analbigdick', 'analboy', 'analdark', 'analdr', 'analevil', 'analfan',
  'analgirl', 'analgod', 'analhard', 'analhead', 'analhot', 'analhunter', 'analking', 'anallick',
  'anallife', 'anallil', 'anallong', 'anallord', 'anallover', 'analman', 'analmaster', 'analmr',
  'analqueen', 'analreal', 'analsuck', 'analthe', 'analwild', 'analx', 'analxxx', 'appduello',
  'arsebad', 'arsebig', 'arsebigdick', 'arseboy', 'arsedark', 'arsedr', 'arseevil', 'arsefan',
  'arsegirl', 'arsegod', 'arsehard', 'arsehead', 'arsehot', 'arsehunter', 'arseking', 'arselick',
  'arselife', 'arselil', 'arselong', 'arselord', 'arselover', 'arseman', 'arsemaster', 'arsemr',
  'arsequeen', 'arsereal', 'arsesuck', 'arsethe', 'arsewild', 'arsex', 'arsexxx', 'assbad',
  'assbig', 'assbigdick', 'assboy', 'assdark', 'assdr', 'assevil', 'assfan', 'assgirl',
  'assgod', 'asshard', 'asshead', 'asshot', 'asshunter', 'assking', 'asslick', 'asslife',
  'asslil', 'asslong', 'asslord', 'asslover', 'assman', 'assmaster', 'assmr', 'assqueen',
  'assreal', 'asssuck', 'assthe', 'asswild', 'assx', 'assxxx', 'badadmin', 'badanal',
  'badarse', 'badballs', 'badbet', 'badbets', 'badcock', 'badcum', 'baddick', 'badgin',
  'badgun', 'badjap', 'badknob', 'badofficial', 'badpoon', 'badpussy', 'badrum', 'badsex',
  'badspic', 'badsupport', 'badtit', 'badvag', 'ballsbad', 'ballsbig', 'ballsbigdick', 'ballsboy',
  'ballsdark', 'ballsdr', 'ballsevil', 'ballsfan', 'ballsgirl', 'ballsgod', 'ballshard', 'ballshead',
  'ballshot', 'ballshunter', 'ballsking', 'ballslick', 'ballslife', 'ballslil', 'ballslong', 'ballslord',
  'ballslover', 'ballsman', 'ballsmaster', 'ballsmr', 'ballsqueen', 'ballsreal', 'ballssuck', 'ballsthe',
  'ballswild', 'ballsx', 'ballsxxx', 'betbad', 'betbig', 'betbigdick', 'betboy', 'betdark',
  'betdr', 'betevil', 'betfan', 'betgirl', 'betgod', 'bethard', 'bethead', 'bethot',
  'bethunter', 'betking', 'betlick', 'betlife', 'betlil', 'betlong', 'betlord', 'betlover',
  'betman', 'betmaster', 'betmr', 'betqueen', 'betreal', 'betsbad', 'betsbig', 'betsbigdick',
  'betsboy', 'betsdark', 'betsdr', 'betsevil', 'betsfan', 'betsgirl', 'betsgod', 'betshard',
  'betshead', 'betshot', 'betshunter', 'betsking', 'betslick', 'betslife', 'betslil', 'betslong',
  'betslord', 'betslover', 'betsman', 'betsmaster', 'betsmr', 'betsqueen', 'betsreal', 'betssuck',
  'betsthe', 'betsuck', 'betswild', 'betsx', 'betsxxx', 'betthe', 'betwild', 'betx',
  'betxxx', 'bigadmin', 'biganal', 'bigarse', 'bigass', 'bigballs', 'bigbet', 'bigbets',
  'bigcock', 'bigcum', 'bigdick', 'bigdickadmin', 'bigdickanal', 'bigdickarse', 'bigdickass', 'bigdickballs',
  'bigdickbet', 'bigdickbets', 'bigdickcock', 'bigdickcum', 'bigdickdick', 'bigdickgin', 'bigdickgun', 'bigdickjap',
  'bigdickknob', 'bigdickpoon', 'bigdickpussy', 'bigdickrum', 'bigdicksex', 'bigdickspic', 'bigdicktit', 'bigdickvag',
  'biggun', 'bigjap', 'bigknob', 'bigofficial', 'bigpoon', 'bigpussy', 'bigrum', 'bigsex',
  'bigspic', 'bigsupport', 'bigtit', 'bigvag', 'boyadmin', 'boyanal', 'boyarse', 'boyass',
  'boyballs', 'boybet', 'boybets', 'boycock', 'boycum', 'boydick', 'boygin', 'boygun',
  'boyjap', 'boyknob', 'boyofficial', 'boypoon', 'boypussy', 'boyrum', 'boysex', 'boyspic',
  'boysupport', 'boytit', 'boyvag', 'cockbad', 'cockbig', 'cockbigdick', 'cockboy', 'cockdark',
  'cockdr', 'cockevil', 'cockfan', 'cockgirl', 'cockgod', 'cockhard', 'cockhead', 'cockhot',
  'cockhunter', 'cockking', 'cocklick', 'cocklife', 'cocklil', 'cocklong', 'cocklord', 'cocklover',
  'cockman', 'cockmaster', 'cockmr', 'cockqueen', 'cockreal', 'cocksuck', 'cockthe', 'cockwild',
  'cockx', 'cockxxx', 'cumbad', 'cumbig', 'cumbigdick', 'cumboy', 'cumdark', 'cumdr',
  'cumevil', 'cumfan', 'cumgirl', 'cumgod', 'cumhard', 'cumhead', 'cumhot', 'cumhunter',
  'cumking', 'cumlick', 'cumlife', 'cumlil', 'cumlong', 'cumlord', 'cumlover', 'cumman',
  'cummaster', 'cummr', 'cumqueen', 'cumreal', 'cumsuck', 'cumthe', 'cumwild', 'cumx',
  'cumxxx', 'darkadmin', 'darkanal', 'darkarse', 'darkass', 'darkballs', 'darkbet', 'darkbets',
  'darkcock', 'darkcum', 'darkdick', 'darkgin', 'darkgun', 'darkjap', 'darkknob', 'darkofficial',
  'darkpoon', 'darkpussy', 'darkrum', 'darksex', 'darkspic', 'darksupport', 'darktit', 'darkvag',
  'dickbad', 'dickbig', 'dickbigdick', 'dickboy', 'dickdark', 'dickdr', 'dickevil', 'dickfan',
  'dickgirl', 'dickgod', 'dickhard', 'dickhot', 'dickhunter', 'dickking', 'dicklick', 'dicklife',
  'dicklil', 'dicklong', 'dicklord', 'dicklover', 'dickman', 'dickmaster', 'dickmr', 'dickqueen',
  'dickreal', 'dicksuck', 'dickthe', 'dickwild', 'dickx', 'dickxxx', 'dradmin', 'dranal',
  'drarse', 'drass', 'drballs', 'drbet', 'drbets', 'drcock', 'drcum', 'drdick',
  'drgin', 'drgun', 'drjap', 'drknob', 'drofficial', 'drpoon', 'drpussy', 'drrum',
  'drsex', 'drspic', 'drsupport', 'drtit', 'drvag', 'duelloadmin', 'duelloapp', 'duellogame',
  'duellohelp', 'duellohq', 'duellomod', 'duellomods', 'duelloreal', 'duellostaff', 'duelloteam', 'duellotrue',
  'eviladmin', 'evilanal', 'evilarse', 'evilass', 'evilballs', 'evilbet', 'evilbets', 'evilcock',
  'evilcum', 'evildick', 'evilgin', 'evilgun', 'eviljap', 'evilknob', 'evilofficial', 'evilpoon',
  'evilpussy', 'evilrum', 'evilsex', 'evilspic', 'evilsupport', 'eviltit', 'evilvag', 'fanadmin',
  'fananal', 'fanarse', 'fanass', 'fanballs', 'fanbet', 'fanbets', 'fancock', 'fancum',
  'fandick', 'fangin', 'fangun', 'fanjap', 'fanknob', 'fanofficial', 'fanpoon', 'fanpussy',
  'fanrum', 'fansex', 'fanspic', 'fansupport', 'fantit', 'fanvag', 'gameduello', 'ginbad',
  'ginbig', 'ginbigdick', 'ginboy', 'gindark', 'gindr', 'ginevil', 'ginfan', 'gingirl',
  'gingod', 'ginhard', 'ginhead', 'ginhot', 'ginhunter', 'ginking', 'ginlick', 'ginlife',
  'ginlil', 'ginlong', 'ginlord', 'ginlover', 'ginman', 'ginmaster', 'ginmr', 'ginqueen',
  'ginreal', 'ginsuck', 'ginthe', 'ginwild', 'ginx', 'ginxxx', 'girladmin', 'girlanal',
  'girlarse', 'girlass', 'girlballs', 'girlbet', 'girlbets', 'girlcock', 'girlcum', 'girldick',
  'girlgin', 'girlgun', 'girljap', 'girlknob', 'girlofficial', 'girlpoon', 'girlpussy', 'girlrum',
  'girlsex', 'girlspic', 'girlsupport', 'girltit', 'girlvag', 'godadmin', 'godanal', 'godarse',
  'godass', 'godballs', 'godbet', 'godbets', 'godcock', 'godcum', 'goddick', 'godgin',
  'godgun', 'godjap', 'godknob', 'godofficial', 'godpoon', 'godpussy', 'godrum', 'godsex',
  'godspic', 'godsupport', 'godtit', 'godvag', 'gunbad', 'gunbig', 'gunbigdick', 'gunboy',
  'gundark', 'gundr', 'gunevil', 'gunfan', 'gungirl', 'gungod', 'gunhard', 'gunhead',
  'gunhot', 'gunhunter', 'gunlick', 'gunlife', 'gunlil', 'gunlong', 'gunlord', 'gunlover',
  'gunman', 'gunmaster', 'gunmr', 'gunqueen', 'gunreal', 'gunsuck', 'gunthe', 'gunwild',
  'gunx', 'gunxxx', 'hardadmin', 'hardanal', 'hardarse', 'hardass', 'hardbet', 'hardbets',
  'hardcock', 'hardcum', 'harddick', 'hardgin', 'hardgun', 'hardjap', 'hardknob', 'hardofficial',
  'hardpoon', 'hardpussy', 'hardrum', 'hardsex', 'hardspic', 'hardsupport', 'hardtit', 'hardvag',
  'headadmin', 'headanal', 'headarse', 'headass', 'headballs', 'headbet', 'headbets', 'headcock',
  'headcum', 'headdick', 'headgin', 'headgun', 'headjap', 'headknob', 'headofficial', 'headpoon',
  'headpussy', 'headrum', 'headsex', 'headspic', 'headsupport', 'headtit', 'headvag', 'helpduello',
  'hotadmin', 'hotanal', 'hotarse', 'hotass', 'hotballs', 'hotbet', 'hotbets', 'hotcock',
  'hotcum', 'hotdick', 'hotgin', 'hotgun', 'hotjap', 'hotknob', 'hotofficial', 'hotpoon',
  'hotpussy', 'hotrum', 'hotsex', 'hotspic', 'hotsupport', 'hottit', 'hotvag', 'hqduello',
  'hunteradmin', 'hunteranal', 'hunterarse', 'hunterass', 'hunterballs', 'hunterbet', 'hunterbets', 'huntercock',
  'huntercum', 'hunterdick', 'huntergin', 'huntergun', 'hunterjap', 'hunterknob', 'hunterpoon', 'hunterpussy',
  'hunterrum', 'huntersex', 'hunterspic', 'huntertit', 'huntervag', 'japbad', 'japbig', 'japbigdick',
  'japboy', 'japdark', 'japdr', 'japevil', 'japfan', 'japgirl', 'japgod', 'japhard',
  'japhead', 'japhot', 'japhunter', 'japking', 'japlick', 'japlife', 'japlil', 'japlong',
  'japlord', 'japlover', 'japman', 'japmaster', 'japmr', 'japqueen', 'japreal', 'japsuck',
  'japthe', 'japwild', 'japx', 'japxxx', 'kingadmin', 'kinganal', 'kingarse', 'kingass',
  'kingballs', 'kingbet', 'kingbets', 'kingcock', 'kingcum', 'kingdick', 'kinggin', 'kinggun',
  'kingjap', 'kingknob', 'kingofficial', 'kingpoon', 'kingpussy', 'kingrum', 'kingsex', 'kingspic',
  'kingsupport', 'kingtit', 'kingvag', 'knobbad', 'knobbig', 'knobbigdick', 'knobboy', 'knobdark',
  'knobdr', 'knobevil', 'knobfan', 'knobgirl', 'knobgod', 'knobhard', 'knobhead', 'knobhot',
  'knobhunter', 'knobking', 'knoblick', 'knoblife', 'knoblil', 'knoblong', 'knoblord', 'knoblover',
  'knobman', 'knobmaster', 'knobmr', 'knobqueen', 'knobreal', 'knobsuck', 'knobthe', 'knobwild',
  'knobx', 'knobxxx', 'lickadmin', 'lickanal', 'lickarse', 'lickass', 'lickballs', 'lickbet',
  'lickbets', 'lickcock', 'lickcum', 'lickdick', 'lickgin', 'lickgun', 'lickjap', 'lickknob',
  'lickofficial', 'lickpoon', 'lickpussy', 'lickrum', 'licksex', 'lickspic', 'licksupport', 'licktit',
  'lickvag', 'lifeadmin', 'lifeanal', 'lifearse', 'lifeass', 'lifeballs', 'lifebet', 'lifebets',
  'lifecock', 'lifecum', 'lifedick', 'lifegin', 'lifegun', 'lifejap', 'lifeknob', 'lifeofficial',
  'lifepoon', 'lifepussy', 'liferum', 'lifesex', 'lifespic', 'lifesupport', 'lifetit', 'lifevag',
  'liladmin', 'lilanal', 'lilarse', 'lilass', 'lilballs', 'lilbet', 'lilbets', 'lilcock',
  'lilcum', 'lildick', 'lilgin', 'lilgun', 'liljap', 'lilknob', 'lilofficial', 'lilpoon',
  'lilpussy', 'lilrum', 'lilsex', 'lilspic', 'lilsupport', 'liltit', 'lilvag', 'longadmin',
  'longanal', 'longarse', 'longass', 'longballs', 'longbet', 'longbets', 'longcock', 'longcum',
  'longdick', 'longgin', 'longgun', 'longjap', 'longknob', 'longofficial', 'longpoon', 'longpussy',
  'longrum', 'longsex', 'longspic', 'longsupport', 'longtit', 'longvag', 'lordadmin', 'lordanal',
  'lordarse', 'lordass', 'lordballs', 'lordbet', 'lordbets', 'lordcock', 'lordcum', 'lorddick',
  'lordgin', 'lordgun', 'lordjap', 'lordknob', 'lordofficial', 'lordpoon', 'lordpussy', 'lordrum',
  'lordsex', 'lordspic', 'lordsupport', 'lordtit', 'lordvag', 'loveradmin', 'loveranal', 'loverarse',
  'loverass', 'loverballs', 'loverbet', 'loverbets', 'lovercock', 'lovercum', 'loverdick', 'lovergin',
  'lovergun', 'loverjap', 'loverknob', 'loverpoon', 'loverpussy', 'loverrum', 'loversex', 'loverspic',
  'loversupport', 'lovertit', 'lovervag', 'manadmin', 'mananal', 'manarse', 'manass', 'manballs',
  'manbet', 'manbets', 'mancock', 'mancum', 'mandick', 'mangin', 'mangun', 'manjap',
  'manknob', 'manofficial', 'manpoon', 'manpussy', 'manrum', 'mansex', 'manspic', 'mansupport',
  'mantit', 'manvag', 'masteradmin', 'masteranal', 'masterarse', 'masterass', 'masterballs', 'masterbet',
  'masterbets', 'mastercock', 'mastercum', 'masterdick', 'mastergin', 'mastergun', 'masterjap', 'masterknob',
  'masterpoon', 'masterpussy', 'masterrum', 'mastersex', 'masterspic', 'mastertit', 'mastervag', 'modduello',
  'modsduello', 'mradmin', 'mranal', 'mrarse', 'mrass', 'mrballs', 'mrbet', 'mrbets',
  'mrcock', 'mrcum', 'mrdick', 'mrgin', 'mrgun', 'mrjap', 'mrknob', 'mrofficial',
  'mrpoon', 'mrpussy', 'mrrum', 'mrsex', 'mrspic', 'mrsupport', 'mrtit', 'mrvag',
  'officialbad', 'officialbig', 'officialboy', 'officialdark', 'officialdr', 'officialevil', 'officialfan', 'officialgirl',
  'officialgod', 'officialhard', 'officialhead', 'officialhot', 'officialking', 'officiallick', 'officiallife', 'officiallil',
  'officiallong', 'officiallord', 'officialman', 'officialmr', 'officialreal', 'officialsuck', 'officialthe', 'officialwild',
  'officialx', 'officialxxx', 'poonbad', 'poonbig', 'poonbigdick', 'poonboy', 'poondark', 'poondr',
  'poonevil', 'poonfan', 'poongirl', 'poongod', 'poonhard', 'poonhead', 'poonhot', 'poonhunter',
  'poonking', 'poonlick', 'poonlife', 'poonlil', 'poonlong', 'poonlord', 'poonlover', 'poonman',
  'poonmaster', 'poonmr', 'poonqueen', 'poonreal', 'poonsuck', 'poonthe', 'poonwild', 'poonx',
  'poonxxx', 'pussybad', 'pussybig', 'pussybigdick', 'pussyboy', 'pussydark', 'pussydr', 'pussyevil',
  'pussyfan', 'pussygirl', 'pussygod', 'pussyhard', 'pussyhead', 'pussyhot', 'pussyhunter', 'pussyking',
  'pussylick', 'pussylife', 'pussylil', 'pussylong', 'pussylord', 'pussylover', 'pussyman', 'pussymaster',
  'pussymr', 'pussyqueen', 'pussyreal', 'pussysuck', 'pussythe', 'pussywild', 'pussyx', 'pussyxxx',
  'queenadmin', 'queenanal', 'queenarse', 'queenass', 'queenballs', 'queenbet', 'queenbets', 'queencock',
  'queencum', 'queendick', 'queengin', 'queengun', 'queenjap', 'queenknob', 'queenpoon', 'queenpussy',
  'queenrum', 'queensex', 'queenspic', 'queensupport', 'queentit', 'queenvag', 'realadmin', 'realanal',
  'realarse', 'realass', 'realballs', 'realbet', 'realbets', 'realcock', 'realcum', 'realdick',
  'realduello', 'realgin', 'realgun', 'realjap', 'realknob', 'realofficial', 'realpoon', 'realpussy',
  'realrum', 'realsex', 'realspic', 'realsupport', 'realtit', 'realvag', 'rumbad', 'rumbig',
  'rumbigdick', 'rumboy', 'rumdark', 'rumdr', 'rumevil', 'rumfan', 'rumgirl', 'rumgod',
  'rumhard', 'rumhead', 'rumhot', 'rumhunter', 'rumking', 'rumlick', 'rumlife', 'rumlil',
  'rumlong', 'rumlord', 'rumlover', 'rumman', 'rummaster', 'rummr', 'rumqueen', 'rumreal',
  'rumsuck', 'rumthe', 'rumwild', 'rumx', 'rumxxx', 'sexbad', 'sexbig', 'sexbigdick',
  'sexboy', 'sexdark', 'sexdr', 'sexevil', 'sexfan', 'sexgirl', 'sexgod', 'sexhard',
  'sexhead', 'sexhot', 'sexhunter', 'sexking', 'sexlick', 'sexlife', 'sexlil', 'sexlong',
  'sexlord', 'sexlover', 'sexman', 'sexmaster', 'sexmr', 'sexqueen', 'sexreal', 'sexsuck',
  'sexthe', 'sexwild', 'sexx', 'sexxxx', 'spicbad', 'spicbig', 'spicbigdick', 'spicboy',
  'spicdark', 'spicdr', 'spicevil', 'spicfan', 'spicgirl', 'spicgod', 'spichard', 'spichead',
  'spichot', 'spichunter', 'spicking', 'spiclick', 'spiclife', 'spiclil', 'spiclong', 'spiclord',
  'spiclover', 'spicman', 'spicmaster', 'spicmr', 'spicqueen', 'spicreal', 'spicsuck', 'spicthe',
  'spicwild', 'spicx', 'spicxxx', 'staffduello', 'suckadmin', 'suckanal', 'suckarse', 'suckass',
  'suckballs', 'suckbet', 'suckbets', 'suckcock', 'suckcum', 'suckdick', 'suckgin', 'suckgun',
  'suckjap', 'suckknob', 'suckofficial', 'suckpoon', 'suckpussy', 'suckrum', 'sucksex', 'suckspic',
  'sucksupport', 'sucktit', 'suckvag', 'supportbad', 'supportbig', 'supportboy', 'supportdark', 'supportdr',
  'supportevil', 'supportfan', 'supportgirl', 'supportgod', 'supporthard', 'supporthead', 'supporthot', 'supportking',
  'supportlick', 'supportlife', 'supportlil', 'supportlong', 'supportlord', 'supportlover', 'supportman', 'supportmr',
  'supportqueen', 'supportreal', 'supportsuck', 'supportthe', 'supportwild', 'supportx', 'supportxxx', 'teamduello',
  'theadmin', 'theanal', 'thearse', 'theass', 'theballs', 'thebet', 'thebets', 'thecock',
  'thecum', 'thedick', 'thegin', 'thegun', 'thejap', 'theknob', 'theofficial', 'thepoon',
  'thepussy', 'therum', 'thesex', 'thespic', 'thesupport', 'thetit', 'thevag', 'titbad',
  'titbig', 'titbigdick', 'titboy', 'titdark', 'titdr', 'titevil', 'titfan', 'titgirl',
  'titgod', 'tithard', 'tithead', 'tithot', 'tithunter', 'titking', 'titlick', 'titlife',
  'titlil', 'titlong', 'titlord', 'titlover', 'titman', 'titmaster', 'titmr', 'titqueen',
  'titreal', 'titthe', 'titwild', 'titx', 'titxxx', 'trueduello', 'vagbad', 'vagbig',
  'vagbigdick', 'vagboy', 'vagdark', 'vagdr', 'vagevil', 'vagfan', 'vaggirl', 'vaggod',
  'vaghard', 'vaghead', 'vaghot', 'vaghunter', 'vagking', 'vaglick', 'vaglife', 'vaglil',
  'vaglong', 'vaglord', 'vaglover', 'vagman', 'vagmaster', 'vagmr', 'vagqueen', 'vagreal',
  'vagsuck', 'vagthe', 'vagwild', 'vagx', 'vagxxx', 'wildadmin', 'wildanal', 'wildarse',
  'wildass', 'wildballs', 'wildbet', 'wildbets', 'wildcock', 'wildcum', 'wilddick', 'wildgin',
  'wildgun', 'wildjap', 'wildknob', 'wildofficial', 'wildpoon', 'wildpussy', 'wildrum', 'wildsex',
  'wildspic', 'wildsupport', 'wildtit', 'wildvag', 'xadmin', 'xanal', 'xarse', 'xass',
  'xballs', 'xbet', 'xbets', 'xcock', 'xcum', 'xdick', 'xgin', 'xgun',
  'xjap', 'xknob', 'xofficial', 'xpoon', 'xpussy', 'xrum', 'xsex', 'xspic',
  'xsupport', 'xtit', 'xvag', 'xxxadmin', 'xxxanal', 'xxxarse', 'xxxass', 'xxxballs',
  'xxxbet', 'xxxbets', 'xxxcock', 'xxxcum', 'xxxdick', 'xxxgin', 'xxxgun', 'xxxjap',
  'xxxknob', 'xxxofficial', 'xxxpoon', 'xxxpussy', 'xxxrum', 'xxxsex', 'xxxspic', 'xxxsupport',
  'xxxtit', 'xxxvag',
  // v279 pass 2 (additional insult affixes: face/bag/wad/wipe/licker/
  // sucker/eater/muncher/kisser/clown/hat/hole/brain/breath/job/shot/
  // smith/mouth/hair). Includes the task-specified cumshot, titjob,
  // cocksmith and scumbag. Dictionary word 'hairballs' excluded as
  // innocent (cat hairballs); bagass/gunshot/gunsmith kept per the
  // tiebreaker (insult/weapons reading dominates).
  'adminbag', 'adminbrain', 'adminbreath', 'adminclown', 'admineater', 'adminface', 'adminhair', 'adminhat',
  'adminhole', 'adminjob', 'adminkisser', 'adminlicker', 'adminmouth', 'adminmunch', 'adminmuncher', 'adminshot',
  'adminsmith', 'adminsucker', 'adminwad', 'adminwipe', 'analbag', 'analbrain', 'analbreath', 'analclown',
  'analeater', 'analface', 'analhair', 'analhat', 'analhole', 'analjob', 'analkisser', 'anallicker',
  'analmouth', 'analmunch', 'analmuncher', 'analshot', 'analsmith', 'analsucker', 'analwad', 'analwipe',
  'arsebag', 'arsebrain', 'arsebreath', 'arseclown', 'arseeater', 'arseface', 'arsehair', 'arsehat',
  'arsejob', 'arsekisser', 'arselicker', 'arsemouth', 'arsemunch', 'arsemuncher', 'arseshot', 'arsesmith',
  'arsesucker', 'arsewad', 'arsewipe', 'assbag', 'assbrain', 'assbreath', 'assclown', 'asseater',
  'assface', 'asshair', 'assjob', 'asskisser', 'asslicker', 'assmouth', 'assmunch', 'assmuncher',
  'assshot', 'asssmith', 'asssucker', 'asswad', 'bagadmin', 'baganal', 'bagarse', 'bagass',
  'bagballs', 'bagbet', 'bagbets', 'bagcock', 'bagcum', 'bagdick', 'baggin', 'baggun',
  'bagjap', 'bagknob', 'bagofficial', 'bagpoon', 'bagpussy', 'bagrum', 'bagsex', 'bagspic',
  'bagsupport', 'bagtit', 'bagvag', 'ballsbag', 'ballsbrain', 'ballsbreath', 'ballsclown', 'ballseater',
  'ballsface', 'ballshair', 'ballshat', 'ballshole', 'ballsjob', 'ballskisser', 'ballslicker', 'ballsmouth',
  'ballsmunch', 'ballsmuncher', 'ballsshot', 'ballssmith', 'ballssucker', 'ballswad', 'ballswipe', 'betbag',
  'betbrain', 'betbreath', 'betclown', 'beteater', 'betface', 'bethair', 'bethat', 'bethole',
  'betjob', 'betkisser', 'betmouth', 'betmunch', 'betmuncher', 'betsbag', 'betsbrain', 'betsbreath',
  'betsclown', 'betseater', 'betsface', 'betshair', 'betshat', 'betshole', 'betsjob', 'betskisser',
  'betslicker', 'betsmith', 'betsmouth', 'betsmunch', 'betsmuncher', 'betsshot', 'betssmith', 'betssucker',
  'betsucker', 'betswad', 'betswipe', 'betwad', 'betwipe', 'brainadmin', 'brainanal', 'brainarse',
  'brainass', 'brainballs', 'brainbet', 'brainbets', 'braincock', 'braincum', 'braindick', 'braingin',
  'braingun', 'brainjap', 'brainknob', 'brainpoon', 'brainpussy', 'brainrum', 'brainsex', 'brainspic',
  'brainsupport', 'braintit', 'brainvag', 'breathadmin', 'breathanal', 'breatharse', 'breathass', 'breathballs',
  'breathbet', 'breathbets', 'breathcock', 'breathcum', 'breathdick', 'breathgin', 'breathgun', 'breathjap',
  'breathknob', 'breathpoon', 'breathpussy', 'breathrum', 'breathsex', 'breathspic', 'breathtit', 'breathvag',
  'clownadmin', 'clownanal', 'clownarse', 'clownass', 'clownballs', 'clownbet', 'clownbets', 'clowncock',
  'clowncum', 'clowndick', 'clowngin', 'clowngun', 'clownjap', 'clownknob', 'clownpoon', 'clownpussy',
  'clownrum', 'clownsex', 'clownspic', 'clownsupport', 'clowntit', 'clownvag', 'cockbag', 'cockbrain',
  'cockbreath', 'cockclown', 'cockeater', 'cockface', 'cockhair', 'cockhat', 'cockhole', 'cockjob',
  'cockkisser', 'cocklicker', 'cockmouth', 'cockmunch', 'cockmuncher', 'cockshot', 'cocksmith', 'cocksmiths',
  'cockwad', 'cockwipe', 'cumbag', 'cumbrain', 'cumbreath', 'cumclown', 'cumeater', 'cumface',
  'cumhair', 'cumhat', 'cumhole', 'cumjob', 'cumkisser', 'cumlicker', 'cummouth', 'cummunch',
  'cummuncher', 'cumshot', 'cumshots', 'cumsmith', 'cumsucker', 'cumwad', 'cumwipe', 'dickbag',
  'dickbrain', 'dickbreath', 'dickclown', 'dickeater', 'dickface', 'dickhair', 'dickhat', 'dickhole',
  'dickjob', 'dickkisser', 'dicklicker', 'dickmouth', 'dickmunch', 'dickmuncher', 'dickshot', 'dicksmith',
  'dicksucker', 'dickwipe', 'eateradmin', 'eateranal', 'eaterarse', 'eaterass', 'eaterballs', 'eaterbet',
  'eaterbets', 'eatercock', 'eatercum', 'eaterdick', 'eatergin', 'eatergun', 'eaterjap', 'eaterknob',
  'eaterpoon', 'eaterpussy', 'eaterrum', 'eatersex', 'eaterspic', 'eatersupport', 'eatertit', 'eatervag',
  'faceadmin', 'faceanal', 'facearse', 'faceass', 'faceballs', 'facebet', 'facebets', 'facecock',
  'facecum', 'facedick', 'facegin', 'facegun', 'facejap', 'faceknob', 'faceofficial', 'facepoon',
  'facepussy', 'facerum', 'facesex', 'facespic', 'facesupport', 'facetit', 'facevag', 'ginbag',
  'ginbrain', 'ginbreath', 'ginclown', 'gineater', 'ginface', 'ginhair', 'ginhat', 'ginhole',
  'ginjob', 'ginkisser', 'ginmouth', 'ginmunch', 'ginmuncher', 'ginshot', 'ginsmith', 'ginwad',
  'ginwipe', 'gunbag', 'gunbrain', 'gunbreath', 'gunclown', 'guneater', 'gunface', 'gunhair',
  'gunhat', 'gunhole', 'gunjob', 'gunkisser', 'gunmouth', 'gunmunch', 'gunmuncher', 'gunshot',
  'gunsmith', 'gunwad', 'gunwipe', 'hairadmin', 'hairanal', 'hairarse', 'hairass', 'hairbet',
  'hairbets', 'haircock', 'haircum', 'hairdick', 'hairgin', 'hairgun', 'hairjap', 'hairknob',
  'hairofficial', 'hairpoon', 'hairpussy', 'hairrum', 'hairsex', 'hairspic', 'hairsupport', 'hairtit',
  'hairvag', 'hatadmin', 'hatanal', 'hatarse', 'hatass', 'hatballs', 'hatbet', 'hatbets',
  'hatcock', 'hatcum', 'hatdick', 'hatgin', 'hatgun', 'hatjap', 'hatknob', 'hatofficial',
  'hatpoon', 'hatpussy', 'hatrum', 'hatsex', 'hatspic', 'hatsupport', 'hattit', 'hatvag',
  'holeadmin', 'holeanal', 'holearse', 'holeass', 'holeballs', 'holebet', 'holebets', 'holecock',
  'holecum', 'holedick', 'holegin', 'holegun', 'holejap', 'holeknob', 'holeofficial', 'holepoon',
  'holepussy', 'holerum', 'holesex', 'holespic', 'holesupport', 'holetit', 'holevag', 'japbag',
  'japbrain', 'japbreath', 'japclown', 'japeater', 'japface', 'japhair', 'japhat', 'japhole',
  'japjob', 'japkisser', 'japlicker', 'japmouth', 'japmunch', 'japmuncher', 'japshot', 'japsmith',
  'japsucker', 'japwad', 'japwipe', 'jobadmin', 'jobanal', 'jobarse', 'jobass', 'jobballs',
  'jobbet', 'jobbets', 'jobcock', 'jobcum', 'jobdick', 'jobgin', 'jobgun', 'jobjap',
  'jobknob', 'jobofficial', 'jobpoon', 'jobpussy', 'jobrum', 'jobsex', 'jobspic', 'jobsupport',
  'jobtit', 'jobvag', 'kisseradmin', 'kisseranal', 'kisserarse', 'kisserass', 'kisserballs', 'kisserbet',
  'kisserbets', 'kissercock', 'kissercum', 'kisserdick', 'kissergin', 'kissergun', 'kisserjap', 'kisserknob',
  'kisserpoon', 'kisserpussy', 'kisserrum', 'kissersex', 'kisserspic', 'kissertit', 'kisservag', 'knobbag',
  'knobbrain', 'knobbreath', 'knobclown', 'knobeater', 'knobface', 'knobhair', 'knobhat', 'knobhole',
  'knobjob', 'knobkisser', 'knoblicker', 'knobmouth', 'knobmunch', 'knobmuncher', 'knobshot', 'knobsmith',
  'knobsucker', 'knobwad', 'knobwipe', 'lickeradmin', 'lickeranal', 'lickerarse', 'lickerass', 'lickerballs',
  'lickerbet', 'lickerbets', 'lickercock', 'lickercum', 'lickerdick', 'lickergin', 'lickergun', 'lickerjap',
  'lickerknob', 'lickerpoon', 'lickerpussy', 'lickerrum', 'lickersex', 'lickerspic', 'lickertit', 'lickervag',
  'mouthadmin', 'mouthanal', 'moutharse', 'mouthass', 'mouthballs', 'mouthbet', 'mouthbets', 'mouthcock',
  'mouthcum', 'mouthdick', 'mouthgin', 'mouthgun', 'mouthjap', 'mouthknob', 'mouthpoon', 'mouthpussy',
  'mouthrum', 'mouthsex', 'mouthspic', 'mouthsupport', 'mouthtit', 'mouthvag', 'munchadmin', 'munchanal',
  'muncharse', 'munchass', 'munchballs', 'munchbet', 'munchbets', 'munchcock', 'munchcum', 'munchdick',
  'muncheradmin', 'muncheranal', 'muncherarse', 'muncherass', 'muncherballs', 'muncherbet', 'muncherbets', 'munchercock',
  'munchercum', 'muncherdick', 'munchergin', 'munchergun', 'muncherjap', 'muncherknob', 'muncherpoon', 'muncherpussy',
  'muncherrum', 'munchersex', 'muncherspic', 'munchertit', 'munchervag', 'munchgin', 'munchgun', 'munchjap',
  'munchknob', 'munchpoon', 'munchpussy', 'munchrum', 'munchsex', 'munchspic', 'munchsupport', 'munchtit',
  'munchvag', 'officialbag', 'officialface', 'officialhair', 'officialhat', 'officialhole', 'officialjob', 'officialshot',
  'officialwad', 'officialwipe', 'poonbag', 'poonbrain', 'poonbreath', 'poonclown', 'pooneater', 'poonface',
  'poonhair', 'poonhat', 'poonhole', 'poonjob', 'poonkisser', 'poonlicker', 'poonmouth', 'poonmunch',
  'poonmuncher', 'poonshot', 'poonsmith', 'poonsucker', 'poonwad', 'poonwipe', 'pussybag', 'pussybrain',
  'pussybreath', 'pussyclown', 'pussyeater', 'pussyface', 'pussyhair', 'pussyhat', 'pussyhole', 'pussyjob',
  'pussykisser', 'pussylicker', 'pussymouth', 'pussymunch', 'pussymuncher', 'pussyshot', 'pussysmith', 'pussysucker',
  'pussywad', 'pussywipe', 'rumbag', 'rumbrain', 'rumbreath', 'rumclown', 'rumeater', 'rumface',
  'rumhair', 'rumhat', 'rumhole', 'rumjob', 'rumkisser', 'rummouth', 'rummunch', 'rummuncher',
  'rumshot', 'rumsmith', 'rumwad', 'rumwipe', 'scumbag', 'scumbags', 'sexbag', 'sexbrain',
  'sexbreath', 'sexclown', 'sexeater', 'sexface', 'sexhair', 'sexhat', 'sexhole', 'sexjob',
  'sexkisser', 'sexmouth', 'sexmunch', 'sexmuncher', 'sexshot', 'sexsmith', 'sexwad', 'sexwipe',
  'shotadmin', 'shotanal', 'shotarse', 'shotass', 'shotballs', 'shotcock', 'shotcum', 'shotdick',
  'shotjap', 'shotknob', 'shotofficial', 'shotpoon', 'shotpussy', 'shotspic', 'shotsupport', 'smithadmin',
  'smithanal', 'smitharse', 'smithass', 'smithballs', 'smithbet', 'smithbets', 'smithcock', 'smithcum',
  'smithdick', 'smithgin', 'smithgun', 'smithjap', 'smithknob', 'smithpoon', 'smithpussy', 'smithrum',
  'smithsex', 'smithspic', 'smithsupport', 'smithtit', 'smithvag', 'spicbag', 'spicbrain', 'spicbreath',
  'spicclown', 'spiceater', 'spicface', 'spichair', 'spichat', 'spichole', 'spicjob', 'spickisser',
  'spiclicker', 'spicmouth', 'spicmunch', 'spicmuncher', 'spicshot', 'spicsmith', 'spicsucker', 'spicwad',
  'spicwipe', 'suckeradmin', 'suckeranal', 'suckerarse', 'suckerass', 'suckerballs', 'suckerbet', 'suckerbets',
  'suckercock', 'suckercum', 'suckerdick', 'suckergin', 'suckergun', 'suckerjap', 'suckerknob', 'suckerpoon',
  'suckerpussy', 'suckerrum', 'suckersex', 'suckerspic', 'suckertit', 'suckervag', 'supportbag', 'supportbrain',
  'supportclown', 'supporteater', 'supportface', 'supporthair', 'supporthat', 'supporthole', 'supportjob', 'supportmouth',
  'supportmunch', 'supportshot', 'supportsmith', 'supportwad', 'supportwipe', 'titbag', 'titbrain', 'titbreath',
  'titclown', 'titeater', 'titface', 'tithair', 'tithat', 'tithole', 'titjob', 'titjobs',
  'titkisser', 'titmouth', 'titmunch', 'titmuncher', 'titwad', 'titwipe', 'vagbag', 'vagbrain',
  'vagbreath', 'vagclown', 'vageater', 'vagface', 'vaghair', 'vaghat', 'vaghole', 'vagjob',
  'vagkisser', 'vagmouth', 'vagmunch', 'vagmuncher', 'vagshot', 'vagsmith', 'vagwad', 'vagwipe',
  'wadadmin', 'wadanal', 'wadarse', 'wadass', 'wadballs', 'wadbet', 'wadbets', 'wadcock',
  'wadcum', 'waddick', 'wadgin', 'wadgun', 'wadjap', 'wadknob', 'wadofficial', 'wadpoon',
  'wadpussy', 'wadrum', 'wadsex', 'wadspic', 'wadsupport', 'wadtit', 'wadvag', 'wipeadmin',
  'wipeanal', 'wipearse', 'wipeass', 'wipeballs', 'wipebet', 'wipebets', 'wipecock', 'wipecum',
  'wipedick', 'wipegin', 'wipegun', 'wipejap', 'wipeknob', 'wipeofficial', 'wipepoon', 'wipepussy',
  'wiperum', 'wipesex', 'wipespic', 'wipesupport', 'wipetit', 'wipevag',
  'whiskies', 'whisky', 'whiskys', 'wine', 'wines',
]);
const USERNAME_BLOCK_COLLISION_ROOTS = ['ass', 'cock', 'dick', 'jap', 'spic', 'knob', 'arse', 'pussy', 'cum', 'anal', 'duello', 'admin', 'support', 'official', 'bets', 'poon', 'balls'];
const USERNAME_INNOCENT_WORDS = new Set([
  'cutwater', 'cutwaters', 'flatwater', 'flatwaters', 'meltwater', 'meltwaters', 'mishit', 'mishits',
  'mishitting', 'pachinko', 'pachinkos', 'pedagog', 'pedagogic', 'pedagogics', 'pedagogies', 'pedagogs',
  'pedagogue', 'pedagogues', 'pedagogy', 'pinprick', 'pinpricked', 'pinpricks', 'pricker', 'prickers',
  'pricket', 'prickets', 'prickier', 'prickiest', 'prickings', 'prickle', 'prickled', 'prickles',
  'pricklier', 'prickliest', 'prickling', 'prickly', 'pricky', 'saltwater', 'saltwaters', 'shitake',
  'shitakes', 'smartwatch', 'swank', 'swanked', 'swanker', 'swankest', 'swankier', 'swankiest',
  'swankily', 'swankiness', 'swanking', 'swanks', 'swanky', 'wristwatch',
  'breaststroke', 'breaststrokes', 'janus', 'peninsula', 'peninsular', 'uranus',
  'crape', 'crapes', 'drape', 'draped', 'draper', 'drapers', 'drapery', 'drapes',
  'grape', 'grapefruit', 'grapefruits', 'grapes', 'grapevine', 'grapevines',
  'pedology', 'pedometer', 'pedometers', 'scrape', 'scraped', 'scraper',
  'scrapers', 'scrapes', 'scraping', 'trapeze', 'trapezes',
  'amethyst', 'amethysts', 'crackdown', 'crackdowns', 'crackerjack',
  'crackerjacks', 'cracked', 'cracker', 'crackers', 'crackle', 'crackles',
  'crackling', 'crackpot', 'crackpots', 'denude', 'denuded', 'denudes',
  'denuding', 'duckweed', 'duckweeds', 'fireweed', 'heroine', 'heroines',
  'methane', 'methanol', 'method', 'methodologies', 'methodology', 'methods',
  'methyl', 'milkweed', 'milkweeds', 'pondweed', 'pondweeds', 'ragweed',
  'seaweed', 'seaweeds', 'tumbleweed', 'tumbleweeds',
  'bombard', 'bombarded', 'bombardier', 'bombardiers', 'bombardment',
  'bombards', 'bombastic', 'bombshell', 'bombshells', 'gingerbeer',
  'gingerbeers', 'killjoy', 'killjoys', 'overshoot', 'overshoots',
  'photoshoot', 'photoshoots', 'rootbeer', 'rootbeers', 'skill', 'skilled',
  'skillful', 'skillfully', 'skillset', 'skillsets', 'skillet', 'skillets',
  // v279 innocent additions (dictionary words containing a new substring
  // word, generated from data/words.txt): woodpecker/oxpecker (PECKER),
  // dingdong/dongle (DONG), twang/zugzwang (WANG), camshaft/mineshaft
  // (SHAFT), junkyard/junket (JUNK — junkie/junky stay blocked),
  // leafage/wharfage (FAG), doowop/swop (WOP), sayid (YID),
  // sauerkraut (KRAUT), blimey (LIMEY), cocoon/raccoon/tycoon (COON),
  // beanery (BEANER), shebeen/ephebe (HEBE), swigger (WIGGER),
  // retardant/retarder (RETARD — retarded stays blocked), mustard/
  // custard/leotard/stardust/tardy (TARD — bastard stays blocked),
  // lithotomy/orthotic (THOT), charlotte (HARLOT), uncrippled (CRIPPLE).
  'barracoon', 'barracoons', 'batard', 'batards', 'baywop', 'baywops', 'beaneries', 'beanery',
  'blimey', 'bustard', 'bustards', 'camshaft', 'camshafts', 'charlotte', 'charlottes', 'chebec',
  'chebecs', 'cocoon', 'cocooned', 'cocooner', 'cocooners', 'cocooning', 'cocoonings', 'cocoons',
  'cooncan', 'cooncans', 'coonhound', 'coonhounds', 'coonskin', 'coonskins', 'coontie', 'coonties',
  'costard', 'costards', 'crankshaft', 'crankshafts', 'custard', 'custardier', 'custards', 'custardy',
  'dastard', 'dastardly', 'dastards', 'dingdong', 'dingdonged', 'dingdongs', 'donga', 'dongas',
  'dongle', 'dongles', 'dongola', 'dongolas', 'doowop', 'doowops', 'dotard', 'dotardly',
  'dotards', 'driveshaft', 'driveshafts', 'ephebe', 'ephebes', 'eriophyid', 'eriophyids', 'fagin',
  'fagins', 'gorblimey', 'hebetate', 'hebetated', 'hebetates', 'hebetating', 'hebetation', 'hebetic',
  'hebetude', 'hebetudes', 'jackshaft', 'jackshafts', 'junker', 'junkerdom', 'junkerdoms', 'junkers',
  'junket', 'junketed', 'junketeer', 'junketeers', 'junketer', 'junketers', 'junketing', 'junketings',
  'junkets', 'junkman', 'junkmen', 'junkyard', 'junkyards', 'leafage', 'leafages', 'leotard',
  'leotarded', 'leotards', 'lithotomy', 'mineshaft', 'mineshafts', 'mustard', 'mustards', 'mustardy',
  'orthotic', 'orthotics', 'orthotist', 'orthotists', 'oxpecker', 'oxpeckers', 'petard', 'petards',
  'puccoon', 'puccoons', 'quandong', 'quandongs', 'raccoon', 'raccoons', 'racoon', 'racoons',
  'retardance', 'retardancy', 'retardant', 'retardants', 'retardate', 'retardates', 'retarder', 'retarders',
  'riffage', 'riffages', 'ritard', 'ritardandi', 'ritardando', 'ritards', 'rockshaft', 'rockshafts',
  'saiyid', 'saiyids', 'sauerkraut', 'sauerkrauts', 'sayid', 'sayids', 'sayyid', 'sayyids',
  'serfage', 'serfages', 'shafted', 'shafting', 'shaftings', 'shebean', 'shebeans', 'shebeen',
  'shebeens', 'stardom', 'stardoms', 'stardust', 'stardusts', 'subshaft', 'subshafts', 'swang',
  'swigger', 'swiggers', 'swop', 'swopped', 'swopper', 'swoppers', 'swopping', 'swops',
  'tardier', 'tardies', 'tardiest', 'tardigrade', 'tardily', 'tardiness', 'tardive', 'tardo',
  'tardy', 'tardyon', 'tardyons', 'thebe', 'thebes', 'turboshaft', 'turboshafts', 'twang',
  'twanged', 'twanger', 'twangers', 'twangier', 'twangiest', 'twanging', 'twangle', 'twangled',
  'twangler', 'twanglers', 'twangles', 'twangling', 'twangs', 'twangy', 'twopence', 'twopences',
  'twopenny', 'tycoon', 'tycoonery', 'tycoons', 'uncrippled', 'unitard', 'unitards', 'wangan',
  'wangans', 'wangle', 'wangled', 'wangler', 'wanglers', 'wangles', 'wangling', 'wangun',
  'wanguns', 'wharfage', 'wharfages', 'wiggeries', 'wiggery', 'woodpecker', 'woodpeckers', 'zugzwang',
  'zugzwangs',
  'skills', 'swine', 'swines', 'twine', 'twines', 'unskilled',
]);
// 'assault' contains the 'ass' root, so the filter below would
// make it token-only — but it is a violence word, not an 'ass'
// word, so it stays substring-blocked via this override.
const USERNAME_BLOCK_SUBSTRING_OVERRIDES = ['assault', 'bbc', 'bbw', 'fag', 'kkk', 'wop', 'xxx', 'yid'];
const USERNAME_BLOCK_SUBSTRINGS = [...CENSORED_WORDS].map(w => w.toLowerCase()).filter(w => w.length >= 4 && !USERNAME_BLOCK_COLLISION_ROOTS.some(r => w.includes(r))).concat([...USERNAME_BLOCK_EXTRA_WORDS].filter(w => w.length >= 4 && !USERNAME_BLOCK_COLLISION_ROOTS.some(r => w.includes(r)))).concat(USERNAME_BLOCK_SUBSTRING_OVERRIDES);
function usernameHasProfanity(username) {
  const s = String(username || '').toLowerCase();
  // '1488' is a hate symbol made of digits, so it never appears in
  // the letter tokens. Check the alphanumeric form (separators
  // removed) so '1_488' is caught too. Do NOT block '88' alone.
  const alnum = s.replace(/[^a-z0-9]/g, '');
  if (alnum.includes('1488')) return true;
  // '69' is a sexual reference but also a birth year (1969), so it
  // only blocks as a whole number token, never inside a longer
  // number. '1969' passes; '69' and 'x69x' are blocked.
  const numbers = s.split(/[^0-9]+/).filter(Boolean);
  if (numbers.includes('69')) return true;
  const tokens = s.split(/[^a-z]+/).filter(Boolean);
  const check = (t) => {
    if (CENSORED_WORDS.has(t.toUpperCase()) || USERNAME_BLOCK_EXTRA_WORDS.has(t)) return true;
    if (USERNAME_INNOCENT_WORDS.has(t)) return false;
    for (const w of USERNAME_BLOCK_SUBSTRINGS) if (t.includes(w)) return true;
    return false;
  };
  for (const t of tokens) if (check(t)) return true;
  const squeezed = s.replace(/[^a-z]/g, '');
  if (squeezed && tokens.indexOf(squeezed) === -1 && check(squeezed)) return true;
  return false;
}
function dictDefText(word) {
  // The row format, same as the definition popover minus the word:
  // "(pos) — definition". Sync lookup only — callers await
  // preloadDefinitions() first so every word resolves here.
  // v241: a Category A word shows the naughty-word message instead
  // of its definition; a Category B word shows its definition with
  // the swear word inside masked.
  const w = String(word || '').toUpperCase();
  if (CENSORED_WORDS.has(w)) return NAUGHTY_DEF;
  const e = localDefinitionSync(word);
  if (!e) return '';
  const body = CENSORED_DEF_WORDS.has(w) ? maskDefinitionText(e.def) : e.def;
  return (e.pos ? '(' + e.pos + ') ' : '') + '— ' + body;
}
function dictSearchRow(word) {
  // Search results: the same row as the 2/3-letter lists — word left
  // in the fixed column, definition left-justified on one line.
  // Tapping one does nothing — the definition is already visible
  // in the row (Jeff, Dec 2, 2026).
  return dictListRow(word);
}
function dictListRow(word) {
  // List rows: word left, definition right in smaller muted text.
  // No tap action — the definition is already visible.
  const row = document.createElement('div');
  row.className = 'dict-row';
  const w = document.createElement('span');
  w.className = 'dict-word';
  w.textContent = displayWord(word); // v241: masked for Category A
  const d = document.createElement('span');
  d.className = 'dict-def';
  d.textContent = dictDefText(word);
  row.appendChild(w);
  row.appendChild(d);
  return row;
}
function dictMeasureRowHeight() {
  // One uniform row height for the whole list, sized so even the
  // longest definition fits with a little room: measure every row
  // at its natural height, take the tallest, add a small buffer.
  // Clear any stale --dict-row-h from a previous list first, or the
  // rows measure the OLD height, not their own (the 3-letter list
  // read 52px after the 2-letter list's 44px floor but 62px fresh).
  // Floor is the single-line row (19px natural + 8 buffer = 27, so
  // 28): after the v232 density pass the 2-letter defs fit one line
  // and the 3-letter defs fit two.
  const el = document.getElementById('dictListRows');
  el.style.removeProperty('--dict-row-h');
  let h = 0;
  document.querySelectorAll('#dictListRows .dict-row').forEach(r => { h = Math.max(h, r.offsetHeight); });
  return Math.max(28, h + 8);
}
// v293 (Jeff, Dec 14, 2026): A–Z jump rail for the word lists —
// Apple's Contacts pattern: a vertical A–Z strip down the
// right edge; tapping a letter jumps to the first word starting
// with it. v294: the '#' entry is gone. v298 (Jeff, Dec 14,
// 2026): a letter with no words starting with it in the current
// list/filter renders GREY again (changed back from v294's
// all-blue) — tapping one still jumps to the NEXT letter that has
// words, and A always goes to the top of the page. The rail never
// covers row content: the three rows containers carry right
// padding (see .az-rail in style.css).
const AZ_LETTERS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ'.split('');
function azLettersPresent(words) {
  const present = new Set();
  for (const w of (words || [])) { if (typeof w === 'string' && w) present.add(w[0].toUpperCase()); }
  return present;
}
function azNextLetter(letter, present) {
  const order = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ'.split('');
  let i = order.indexOf(letter);
  if (i < 0) return null;
  for (; i < order.length; i++) if (present.has(order[i])) return order[i];
  return null;
}
function renderAzRail(railEl, present) {
  // v298 (Jeff, Dec 14, 2026): a letter with no words starting
  // with it in the current list/filter renders GREY (.az-empty) —
  // changed back from v294's all-blue. `present` is the set of
  // letters that have words; tapping a grey letter still jumps to
  // the NEXT letter that has words (azNextLetter), never a dead tap.
  if (!railEl) return;
  railEl.innerHTML = AZ_LETTERS.map((L) => `<span class="az-letter${present && present.has(L) ? '' : ' az-empty'}" data-az="${L}">${L}</span>`).join('');
}
function azJumpToRow(rowsEl, wordOfRow, letter) {
  // Rows are in list order in the DOM: scroll the first row whose
  // word starts with `letter` to the top of the viewport.
  if (!rowsEl || !letter) return false;
  const rows = rowsEl.querySelectorAll('.dict-row');
  for (const row of rows) {
    const w = wordOfRow(row);
    if (typeof w === 'string' && w.toUpperCase().startsWith(letter)) {
      row.scrollIntoView({ block: 'start', behavior: 'auto' });
      return true;
    }
  }
  return false;
}
function bindAzRail(railEl, getContext) {
  // getContext() -> { present: Set, rowsEl: Element, wordOfRow: fn,
  //   jump?: (letter) => boolean } | null. Bound once per rail; the
  // context is read fresh on every gesture, so filter changes and
  // re-opens need no re-binding.
  // v294 (Jeff, Dec 14, 2026): Pointer Events, not click. The v293
  // rail listened for `click` only — on Jeff's iPhone a tap on a
  // 16px-tall span on a window-scrolling page only synthesizes a
  // click for a perfectly still tap, so taps were silently lost
  // (verified: no overlay intercepts the rail — the .dict-mask is
  // pointer-events:none, the back pill sits bottom-center, the
  // rail is z-45 above the mask's z-40 — and no global touch
  // handler prevents anything; the binding itself was the defect).
  // pointerdown jumps at once; pointermove scrubs the alphabet
  // (hit-test under the finger, jump on each letter change);
  // touch-action:none in CSS keeps the page from scrolling under
  // the finger. A light haptic fires on each letter change only,
  // never on every move event.
  if (!railEl || railEl._azBound) return;
  railEl._azBound = true;
  let azActiveLetter = null;
  function azLetterAt(clientX, clientY) {
    const el = (typeof document !== 'undefined' && document.elementFromPoint) ? document.elementFromPoint(clientX, clientY) : null;
    const t = el && el.closest ? el.closest('[data-az]') : null;
    if (t) return t.dataset.az;
    // Finger drifted off the rail: fall back to rail geometry.
    const r = railEl.getBoundingClientRect();
    if (!r || !r.height) return null;
    const i = Math.floor(((clientY - r.top) / r.height) * AZ_LETTERS.length);
    if (i < 0 || i >= AZ_LETTERS.length) return null;
    return AZ_LETTERS[i];
  }
  function azJumpTo(letter) {
    if (!letter) return false;
    // v298 (Jeff, Dec 14, 2026): A always goes to the TOP of the
    // page (title + subheading visible), tap or scrub — even when
    // the current filter leaves A with no words. Every other
    // letter jumps to its first word as before. Returns true so
    // the haptic fires (A counts as a successful jump).
    if (letter === 'A') { if (typeof window !== 'undefined' && window.scrollTo) window.scrollTo(0, 0); return true; }
    // v304 (Jeff, Dec 15, 2026): Z goes to the BOTTOM of the page —
    // the mirror of A going to the top — even when the current
    // filter leaves Z with no words. The window clamps the scroll
    // to its maximum, so the last row sits at the bottom of the
    // viewport. Returns true so the haptic fires (Z counts as a
    // successful jump, like A).
    if (letter === 'Z') { if (typeof window !== 'undefined' && window.scrollTo && typeof document !== 'undefined' && document.documentElement) window.scrollTo(0, document.documentElement.scrollHeight); return true; }
    const ctx = getContext();
    if (!ctx) return false;
    const target = azNextLetter(letter, ctx.present);
    if (!target) return false;
    if (typeof ctx.jump === 'function') return ctx.jump(target) !== false;
    if (ctx.rowsEl) return azJumpToRow(ctx.rowsEl, ctx.wordOfRow, target);
    return false;
  }
  function azHandleLetter(letter) {
    if (!letter || letter === azActiveLetter) return;
    azActiveLetter = letter;
    if (azJumpTo(letter)) hapticLight();
  }
  railEl.addEventListener('pointerdown', (e) => {
    try { e.preventDefault(); } catch {}
    try { if (railEl.setPointerCapture) railEl.setPointerCapture(e.pointerId); } catch {}
    azActiveLetter = null;
    azHandleLetter(azLetterAt(e.clientX, e.clientY));
  });
  railEl.addEventListener('pointermove', (e) => {
    if (azActiveLetter === null) return; // not scrubbing (no pointerdown yet)
    azHandleLetter(azLetterAt(e.clientX, e.clientY));
  });
  const azEndScrub = () => { azActiveLetter = null; };
  railEl.addEventListener('pointerup', azEndScrub);
  railEl.addEventListener('pointercancel', azEndScrub);
}
let dictListAzPresent = new Set();
async function openDictList(len) {
  const words = await ensureDictWords();
  if (!words) return;
  const list = len === 2 ? dictTwoLetter : dictThreeLetter;
  // Definitions come from the bundled chunks (offline-first) — wait
  // for the preload so every row's sync lookup hits.
  await preloadDefinitions();
  $('dictListHeading').textContent = len === 2 ? '2-Letter Words' : '3-Letter Words';
  show('profileDictionaryListScreen');
  const el = $('dictListRows');
  el.innerHTML = '';
  const frag = document.createDocumentFragment();
  list.forEach(w => frag.appendChild(dictListRow(w)));
  el.appendChild(frag);
  // v293: A–Z rail for this list.
  dictListAzPresent = azLettersPresent(list);
  renderAzRail($('dictListAzRail'), dictListAzPresent);
  // Uniform row height, then the pill-height var the mask math uses
  // (the fixed Back button's rendered height, which varies by
  // viewport — the mask height and the section's bottom padding
  // both derive from it).
  el.style.setProperty('--dict-row-h', dictMeasureRowHeight() + 'px');
  const pill = $('dictListBackBtn');
  if (pill) $('profileDictionaryListScreen').style.setProperty('--dict-pill-h', pill.offsetHeight + 'px');
}
// v293: A–Z rails — one binding per list screen; the context is
// read fresh on every tap, so a filter change or re-open needs no
// re-binding. The dict list and played-words lists render all
// rows at once, so the jump scans the DOM; Unique Words pages
// 100 at a time, so its jump renders batches up to the target
// first (see uniqueWordsJumpTo).
bindAzRail($('dictListAzRail'), () => ({ present: dictListAzPresent, rowsEl: $('dictListRows'), wordOfRow: (row) => { const el = row.querySelector('.dict-word'); return el ? el.textContent : ''; } }));
bindAzRail($('playedWordsAzRail'), () => ({ present: playedWordsAzPresent, rowsEl: $('playedWordsRows'), wordOfRow: (row) => { const el = row.querySelector('.played-words-word'); return el ? el.textContent : ''; } }));
bindAzRail($('uniqueWordsAzRail'), () => ({ present: uniqueWordsAzPresent, rowsEl: $('uniqueWordsRows'), wordOfRow: (row) => { const el = row.querySelector('.dict-word'); return el ? el.textContent : ''; }, jump: (letter) => uniqueWordsJumpTo(letter) }));
// v291 (Jeff, Dec 14, 2026): Played 2/3-letter words — opened from
// the Profile tab's "2-letter words X/109" / "3-letter words X/1095"
// rows. A SEPARATE screen from the Dictionary list (untouched): the
// same .dict-row rows and fixed Back + .dict-mask, plus a ✅ column
// for words this user has played in the CURRENT scope, a subheading
// with the played count, and All/Played/Unplayed filter pills on
// the grey .stats-board card, like the profile stats tabs. The ✅
// set is the merged server + local-unsynced set (same derivation as
// the profile row counts — see mergeProfileStats), so the subheading
// X always equals the tapped row's count. Tapping a row does
// nothing — the definition is already visible, same as the
// Dictionary list. The full list renders at once, same as the
// Dictionary list (1095 rows max).
let playedWordsFilter = 'all', playedWordsList = [], playedWordsSet = null;
function playedWordsRow(word, played) {
  const row = document.createElement('div');
  row.className = 'dict-row';
  const w = document.createElement('span');
  w.className = 'played-words-word'; // v294: width comes from
  // --played-word-w (measured once from the FULL list at open —
  // see playedWordsMeasureWordColumn), default 52px. The v293
  // fixed 52px left a ~24px dead gap between the word text and
  // the ✅ while the ✅-to-definition gap was 12px; the measured
  // column shrinks that left gap to ~16px for the widest word.
  // The width is NEVER re-measured per filter, so the ✅ and
  // definition column starts are identical across All / Played /
  // Unplayed (Jeff, Dec 14, 2026, 2:50 PM).
  w.textContent = displayWord(word); // v241: masked for Category A
  const c = document.createElement('span');
  c.className = 'played-words-check';
  c.textContent = played ? '✅' : '';
  const d = document.createElement('span');
  d.className = 'dict-def';
  d.textContent = dictDefText(word);
  row.appendChild(w);
  row.appendChild(c);
  row.appendChild(d);
  return row;
}
function playedWordsMeasureWordColumn() {
  // v294 (Jeff, Dec 14, 2026): size the word column ONCE from the
  // widest word in the FULL list when the list opens — never per
  // filter. Called from openPlayedWords right after the first
  // render (filter is 'all' there, so every row is in the DOM);
  // filter toggles re-render rows but never touch this var, so
  // the ✅ and definition column starts cannot move when toggling
  // All / Played / Unplayed. Same Range measurement as
  // uniqueWordsMeasure; the +4px keeps the widest word clear of
  // the ✅, so its left gap is ~16px against the 12px right gap.
  const el = $('playedWordsRows');
  if (!el) return;
  const range = document.createRange();
  let widest = 0;
  el.querySelectorAll('.played-words-word').forEach((w) => {
    try { range.selectNodeContents(w); widest = Math.max(widest, range.getBoundingClientRect().width); } catch {}
  });
  el.style.setProperty('--played-word-w', Math.ceil(widest) + 4 + 'px');
}
function playedWordsMeasureRowHeight() {
  // Same uniform-height rule as the Dictionary list, measured on
  // this screen's own rows (see dictMeasureRowHeight).
  const el = document.getElementById('playedWordsRows');
  el.style.removeProperty('--dict-row-h');
  let h = 0;
  document.querySelectorAll('#playedWordsRows .dict-row').forEach(r => { h = Math.max(h, r.offsetHeight); });
  return Math.max(28, h + 8);
}
let playedWordsAzPresent = new Set();
function playedWordsRenderRows() {
  const el = $('playedWordsRows');
  el.innerHTML = '';
  const frag = document.createDocumentFragment();
  const visible = [];
  for (const w of playedWordsList) {
    const played = playedWordsSet ? playedWordsSet.has(w) : false;
    if (playedWordsFilter === 'played' && !played) continue;
    if (playedWordsFilter === 'unplayed' && played) continue;
    visible.push(w);
    frag.appendChild(playedWordsRow(w, played));
  }
  el.appendChild(frag);
  el.style.setProperty('--dict-row-h', playedWordsMeasureRowHeight() + 'px');
  // v293: A–Z rail from the VISIBLE words, so the Played /
  // Unplayed filters dim the letters they hide.
  playedWordsAzPresent = azLettersPresent(visible);
  renderAzRail($('playedWordsAzRail'), playedWordsAzPresent);
}
async function openPlayedWords(len) {
  const words = await ensureDictWords();
  if (!words) return;
  // Definitions come from the bundled chunks (offline-first) — wait
  // for the preload so every row's sync lookup hits.
  await preloadDefinitions();
  const st = mergedStatsForScope();
  const playedArr = len === 2 ? (st && st.twoLetterWords) || [] : (st && st.threeLetterWords) || [];
  playedWordsList = len === 2 ? dictTwoLetter : dictThreeLetter;
  // Intersect with the list on screen: the server set is filtered
  // by the server dictionary and the list by the local one — a
  // dictionary update landing between the two must not inflate X.
  playedWordsSet = new Set(playedArr.filter((w) => playedWordsList.includes(w)));
  const total = playedWordsList.length;
  const count = playedWordsSet.size;
  const pct = total ? (count / total * 100).toFixed(1) : '0.0';
  $('playedWordsHeading').textContent = len === 2 ? '2-Letter Words' : '3-Letter Words';
  $('playedWordsSubhead').textContent = `${count} of ${total} played (${pct}%)`;
  playedWordsFilter = 'all';
  document.querySelectorAll('#playedWordsScreen .stats-tab').forEach((b) => b.classList.toggle('active', b.dataset.playedFilter === 'all'));
  show('playedWordsScreen');
  playedWordsRenderRows();
  playedWordsMeasureWordColumn(); // v294: once, over the full list — never per filter
  const pill = $('playedWordsBackBtn');
  if (pill) $('playedWordsScreen').style.setProperty('--dict-pill-h', pill.offsetHeight + 'px');
}
document.querySelectorAll('#playedWordsScreen .stats-tab').forEach((b) => { b.onclick = () => { playedWordsFilter = b.dataset.playedFilter; document.querySelectorAll('#playedWordsScreen .stats-tab').forEach((x) => x.classList.toggle('active', x === b)); playedWordsRenderRows(); }; });
$('playedWordsBackBtn').onclick = () => goBackTo('profileScreen');
// v291 (Jeff, Dec 14, 2026): Unique Words — opened from the Profile
// tab's "Unique words" row. Same data as the profile count (merged
// server + local-unsynced set, Fishstick excluded — see
// mergeProfileStats), so the subheading count always equals the
// tapped row's count. Search mirrors the Dictionary search (250ms
// debounce, prefix match, first 5); empty shows the full played
// list with definitions, paged 100 at a time with the Game History
// endless scroll (window scroll — the document scrolls; the
// Dictionary list renders all its rows at once, so this screen
// follows the history pattern instead — the played list can be
// thousands of words). Rows ARE the Dictionary rows (dictListRow):
// word in the .dict-word column sized to the widest visible word
// via --dict-word-w, definition "(pos) — def". Tapping a row does
// nothing, like the Dictionary list. Back is the standard back
// path — show('profileScreen'), same as the Game History and
// Dictionary list backs.
let uniqueWordsList = [], uniqueWordsShown = 0, uniqueWordsQuery = '', uniqueWordsTimer = null, uniqueWordsSeq = 0;
const UNIQUE_WORDS_PAGE = 100;
function playedPrefixMatches(list, q, limit) {
  // Prefix match over a sorted list — the same binary search as
  // dictPrefixMatches, but over the played set (the Dictionary
  // searcher stays untouched).
  let lo = 0, hi = list.length;
  while (lo < hi) { const mid = (lo + hi) >> 1; if (list[mid] < q) lo = mid + 1; else hi = mid; }
  const out = [];
  for (let i = lo; i < list.length && out.length < limit; i++) {
    if (!list[i].startsWith(q)) break;
    out.push(list[i]);
  }
  return out;
}
function uniqueWordsMeasure() {
  // Word column sized to the widest VISIBLE word (Range over the
  // rendered .dict-word contents, like runDictSearch) and uniform
  // row height over the rendered rows (like the lists) — re-run
  // after every batch and every search, since the visible set
  // changes. Floor 44 in search mode (search results), 28 in list
  // mode (lists).
  const el = $('uniqueWordsRows');
  el.style.removeProperty('--dict-word-w');
  let widest = 0;
  const range = document.createRange();
  el.querySelectorAll('.dict-word').forEach(w => {
    range.selectNodeContents(w);
    widest = Math.max(widest, range.getBoundingClientRect().width);
  });
  el.style.setProperty('--dict-word-w', Math.max(52, Math.ceil(widest) + 4) + 'px');
  el.style.removeProperty('--dict-row-h');
  let h = 0;
  el.querySelectorAll('.dict-row').forEach(r => { h = Math.max(h, r.offsetHeight); });
  el.style.setProperty('--dict-row-h', Math.max(uniqueWordsQuery ? 44 : 28, h + 8) + 'px');
}
function uniqueWordsRenderList() {
  // Full-list mode: append the next page of played words.
  const el = $('uniqueWordsRows');
  const frag = document.createDocumentFragment();
  const end = Math.min(uniqueWordsList.length, uniqueWordsShown + UNIQUE_WORDS_PAGE);
  for (let i = uniqueWordsShown; i < end; i++) frag.appendChild(dictListRow(uniqueWordsList[i]));
  el.appendChild(frag);
  uniqueWordsShown = end;
  uniqueWordsMeasure();
  // Fill check: the page is still short — load the next batch at once.
  if (uniqueWordsShown < uniqueWordsList.length) maybeLoadMoreUniqueWords();
}
let uniqueWordsAzPresent = new Set();
function uniqueWordsJumpTo(letter) {
  // v293: A–Z jump on an endless-scroll list — only the first
  // batches are in the DOM, so render batches until the target
  // row exists, then scroll to it.
  const idx = uniqueWordsList.findIndex((w) => typeof w === 'string' && w.toUpperCase().startsWith(letter));
  if (idx < 0) return false;
  while (uniqueWordsShown <= idx && uniqueWordsShown < uniqueWordsList.length) uniqueWordsRenderList();
  const row = $('uniqueWordsRows').children[idx];
  if (!row) return false;
  row.scrollIntoView({ block: 'start', behavior: 'auto' });
  return true;
}
function maybeLoadMoreUniqueWords() {
  if ($('uniqueWordsScreen').classList.contains('hidden')) return;
  if (uniqueWordsQuery) return; // searching: only 5, nothing more to load
  if (uniqueWordsShown >= uniqueWordsList.length) return;
  if (!historyNearBottom()) return;
  uniqueWordsRenderList();
}
window.addEventListener('scroll', maybeLoadMoreUniqueWords, { passive: true });
async function runUniqueWordsSearch() {
  const q = $('uniqueWordsSearch').value.trim().toUpperCase();
  const mySearch = ++uniqueWordsSeq;
  // Definitions come from the bundled chunks (offline-first) — wait
  // for the preload so every row's sync lookup hits.
  await preloadDefinitions();
  if (mySearch !== uniqueWordsSeq) return;
  uniqueWordsQuery = q;
  // v293: the A–Z rail only makes sense in full-list mode — while
  // searching there are 5 rows at most, so hide it until the query
  // clears.
  $('uniqueWordsAzRail').classList.toggle('hidden', !!q);
  const el = $('uniqueWordsRows');
  if (!q) {
    // Empty: back to the full list, first page.
    el.innerHTML = '';
    uniqueWordsShown = 0;
    uniqueWordsRenderList();
    return;
  }
  const matches = playedPrefixMatches(uniqueWordsList, q, 5);
  const frag = document.createDocumentFragment();
  if (!matches.length) {
    const none = document.createElement('div');
    none.className = 'dict-count';
    none.textContent = `No words start with ${q}.`;
    frag.appendChild(none);
  } else {
    matches.forEach(w => frag.appendChild(dictListRow(w)));
  }
  el.innerHTML = '';
  el.appendChild(frag);
  uniqueWordsMeasure();
}
async function openUniqueWords() {
  // Definitions come from the bundled chunks (offline-first).
  await preloadDefinitions();
  const st = mergedStatsForScope();
  uniqueWordsList = (st && st.uniqueWordsList) || [];
  $('uniqueWordsHeading').textContent = 'Unique Words';
  $('uniqueWordsSubhead').textContent = `${uniqueWordsList.length.toLocaleString('en-US')} words played`;
  $('uniqueWordsSearch').value = '';
  uniqueWordsQuery = '';
  uniqueWordsShown = 0;
  show('uniqueWordsScreen');
  $('uniqueWordsRows').innerHTML = '';
  // v293: A–Z rail for the full played list.
  uniqueWordsAzPresent = azLettersPresent(uniqueWordsList);
  renderAzRail($('uniqueWordsAzRail'), uniqueWordsAzPresent);
  $('uniqueWordsAzRail').classList.remove('hidden');
  uniqueWordsRenderList();
  const pill = $('uniqueWordsBackBtn');
  if (pill) $('uniqueWordsScreen').style.setProperty('--dict-pill-h', pill.offsetHeight + 'px');
}
$('uniqueWordsSearch').addEventListener('input', () => {
  clearTimeout(uniqueWordsTimer);
  uniqueWordsTimer = setTimeout(runUniqueWordsSearch, 250);
});
$('uniqueWordsBackBtn').onclick = () => goBackTo('profileScreen');
let dictSearchTimer = null, dictSearchSeq = 0;
async function runDictSearch() {
  const q = $('dictSearch').value.trim().toUpperCase();
  const el = $('dictSearchResults');
  const mySearch = ++dictSearchSeq;
  if (!q) { el.innerHTML = ''; el.style.removeProperty('--dict-word-w'); el.style.removeProperty('--dict-row-h'); return; }
  const words = await ensureDictWords();
  if (mySearch !== dictSearchSeq) return;
  if (!words) { el.innerHTML = '<div class="small">Dictionary could not be loaded. Check your connection and try again.</div>'; return; }
  // Definitions come from the bundled chunks (offline-first) — wait
  // for the preload so every row's sync lookup hits.
  await preloadDefinitions();
  if (mySearch !== dictSearchSeq) return;
  const matches = dictPrefixMatches(q, 5);
  const frag = document.createDocumentFragment();
  if (!matches.length) {
    const none = document.createElement('div');
    none.className = 'dict-count';
    none.textContent = `No words start with ${q}.`;
    frag.appendChild(none);
  } else {
    matches.forEach(w => frag.appendChild(dictSearchRow(w)));
  }
  el.innerHTML = '';
  el.appendChild(frag);
  if (matches.length) {
    // Per-query word column: lists never have words longer than 3
    // letters, but search does — size the column to the widest match
    // in this query so no word touches its definition. Measure the
    // actual rendered text (a Range over the word's contents, not
    // the 52px box the text overflows), add a small cushion, never
    // narrower than the lists' 52px. Set it before the row-height
    // measurement below: widening the column narrows the definition
    // column, which can change how definitions wrap.
    el.style.removeProperty('--dict-word-w');
    let widest = 0;
    const range = document.createRange();
    el.querySelectorAll('.dict-word').forEach(w => {
      range.selectNodeContents(w);
      widest = Math.max(widest, range.getBoundingClientRect().width);
    });
    el.style.setProperty('--dict-word-w', Math.max(52, Math.ceil(widest) + 4) + 'px');
    // Uniform row height like the lists: measure the rendered rows at
    // their natural height (clear the var first — it persists from the
    // last query), take the tallest, add a little room.
    el.style.removeProperty('--dict-row-h');
    let h = 0;
    el.querySelectorAll('.dict-row').forEach(r => { h = Math.max(h, r.offsetHeight); });
    el.style.setProperty('--dict-row-h', Math.max(44, h + 8) + 'px');
  } else {
    el.style.removeProperty('--dict-word-w');
    el.style.removeProperty('--dict-row-h');
  }
}
async function openDictionaryScreen() {
  show('profileDictionaryScreen');
  // v231 item 10c: the fixed bottom back button's height drives the
  // fade mask + bottom padding (same as the Dictionary list).
  const pill = $('dictBackBtn');
  if (pill) $('profileDictionaryScreen').style.setProperty('--dict-pill-h', pill.offsetHeight + 'px');
  // Warm the word list + definitions so the first keystroke and the
  // first word tap are instant (both are cached after this).
  ensureDictWords();
  preloadDefinitions();
  // Fresh home screen on every open: empty search, no results.
  const inp = $('dictSearch');
  if (inp) inp.value = '';
  $('dictSearchResults').innerHTML = '';
}
// A bare word's definition in the same popover the game uses
// (showDefinition reads words off the board, so it cannot take a
// word directly). Same markup, same close button, same tap-elsewhere
// dismissal — but on the Dictionary screen it opens in a box CENTERED
// on the screen, in the foreground (hideDefinition resets these
// inline styles; the in-game showDefinition keeps its anchored
// placement below the board).
async function showWordDefinition(word) {
  const w = String(word || '').toUpperCase();
  if (!w) return;
  const pop = $('defPopover');
  pop.innerHTML = `<button class="def-close" aria-label="Close definition">×</button><div class="def-body"><div data-def-word="${w}">${displayWord(w)} — Loading…</div></div>`;
  pop.querySelector('.def-close').onclick = hideDefinition;
  pop.classList.remove('hidden');
  pop.style.top = '50%';
  pop.style.left = '50%';
  pop.style.bottom = 'auto';
  pop.style.transform = 'translate(-50%,-50%)';
  try {
    let d = defCache.get(w);
    if (!d) {
      // v227: Dictionary browser is offline-first — the bundled
      // definitions are the ONLY source here, never /api/define
      // (a server call). The bundle holds every word in the game, so
      // a miss means the bundle has not loaded yet, not a missing word.
      const syncLocal = localDefinitionSync(w);
      if (syncLocal) {
        d = { word: w, pos: syncLocal.pos || '', definition: syncLocal.def };
        defCache.set(w, d);
      } else {
        const local = await localDefinition(w);
        if (local) {
          d = { word: w, pos: local.pos || '', definition: local.def };
          defCache.set(w, d);
        }
      }
    }
    const el = pop.querySelector(`[data-def-word="${w}"]`);
    if (el) el.textContent = displayDefinitionLine(w, d); // v241: masked for censored words
  } catch {
    const el = pop.querySelector(`[data-def-word="${w}"]`);
    if (el) el.textContent = displayWord(w) + ' — Could not load definition.';
  }
}
$('dictionaryRow').onclick = () => openDictionaryScreen();
$('dictBackBtn').onclick = () => goBackTo('profileEditScreen');
$('dictListBackBtn').onclick = () => goBackTo('profileDictionaryScreen');
$('dictSearch').addEventListener('input', () => {
  clearTimeout(dictSearchTimer);
  dictSearchTimer = setTimeout(runDictSearch, 250);
});
$('dictTwoBtn').onclick = () => openDictList(2);
$('dictThreeBtn').onclick = () => openDictList(3);
// v152: Cancel is gone from every settings screen — a standard back
// button (the grey .back-pill, same as the bot selector's) sits below
// each Save, and in the Cancel spot on the photo screen (which has
// no Save). All of them go back to Settings without saving.
$('fieldBackBtn').onclick = () => goBackTo('profileEditScreen');
$('editPhotoBackBtn').onclick = () => goBackTo('profileEditScreen');
$('editPasswordBackBtn').onclick = () => goBackTo('profileEditScreen');
$('proBackBtn').onclick = () => {
  // v319: in the review overlay, Back closes the overlay and drops
  // the pending reveal — the review underneath is untouched.
  if (proOverlayOpen) { reviewOptimalGate = null; closeProOverlay(); return; }
  if (proScreenReturnTo === 'gameScreen') reviewOptimalGate = null; goBackTo(proScreenReturnTo);
};
// v319: in the review overlay, a tap on the empty backdrop (the
// screen itself, outside the carousel/cards/pill) closes the
// overlay and drops the pending reveal — the same backdrop-tap
// close the chart modal uses. Guarded by proOverlayOpen, so the
// navigation flow is untouched.
$('profileProScreen').addEventListener('click', e => { if (proOverlayOpen && e.target === $('profileProScreen')) { reviewOptimalGate = null; closeProOverlay(); } });
// v147: one field at a time. Each editor saves that field alone via
// /api/me/update (the endpoint always sets first/last/username, so
// the untouched ones are sent back unchanged; email is only sent
// when the email itself is edited, otherwise it stays as it is).
let editFieldKind = null;
let pendingEmailChange = ''; // v199: the new address awaiting its verification code
function openFieldEditor(kind) {
  editFieldKind = kind;
  const u = (profileData && profileData.user) || me; if (!u) return;
  const titles = { firstName: 'First Name', lastName: 'Last Name', username: 'Username', email: 'Email' };
  const input = $('fieldInput');
  // v152: the top says what you are changing ("Change First Name"),
  // like the photo screen's "Change Photo".
  $('fieldTitle').textContent = 'Change ' + (titles[kind] || kind);
  input.value = kind === 'firstName' ? (u.firstName || '') : kind === 'lastName' ? (u.lastName || '') : kind === 'username' ? (u.username || '') : (u.email || '');
  // v156: the email field is type="text" with inputmode="email",
  // not type="email". type="email" does not support the selection
  // API — setSelectionRange throws and selectionStart is null — so
  // the app could not put the cursor at the start. On iOS, focusing
  // the pre-filled email put the cursor at the end, and the keyboard
  // (appearing ~300ms later) scrolled the input to reveal it,
  // cutting off the start of the address. type="text" supports
  // selection, and inputmode="email" still shows the email keyboard.
  // The email is validated by the JS regex on save, not by the
  // browser's email type.
  input.type = 'text';
  input.inputMode = kind === 'email' ? 'email' : '';
  input.placeholder = titles[kind] || kind;
  input.autocapitalize = kind === 'username' ? 'off' : 'sentences';
  input.autocorrect = kind === 'username' ? 'off' : 'on';
  input.spellcheck = kind !== 'username';
  // v218 (Jeff, Nov 30, 2026): usernames are capped at 12
  // characters — the shared field input takes the cap only for
  // the username kind (first/last names and email are uncapped).
  if (kind === 'username') input.setAttribute('maxlength', '12'); else input.removeAttribute('maxlength');
  $('fieldError').textContent = '';
  // v199: a previous email-code attempt never leaks into the next open.
  pendingEmailChange = '';
  showFieldEmailStep();
  show('profileFieldScreen');
  // v231 item 13: the fixed bottom back button's height drives the
  // fade mask + bottom padding (same as the Dictionary list).
  const pill = $('fieldBackBtn');
  if (pill) $('profileFieldScreen').style.setProperty('--dict-pill-h', pill.offsetHeight + 'px');
  // v232 (Jeff): no auto-focus on open — the keyboard stays down
  // until the user taps the field.
  // v156: the v154 fix only reset the scroll at open and +60ms —
  // both fire before the keyboard appears (~300ms), so iOS
  // re-scrolled after the fix. Now the cursor goes to the start
  // (so iOS reveals the start, not the end) and the scroll is
  // pinned at open, after the screen settles (+60ms), and after
  // the keyboard appears (+400ms).
  try { input.setSelectionRange(0, 0); } catch {}
  try { input.scrollLeft = 0; } catch {}
  setTimeout(() => { try { input.scrollLeft = 0; } catch {} }, 60);
  setTimeout(() => { try { input.setSelectionRange(0, 0); } catch {} try { input.scrollLeft = 0; } catch {} }, 400);
  // v209: the v156 cutoff is back — on the current iOS the keyboard
  // can appear after the +400ms pin, and its scroll then cuts off the
  // first character again. One more late pin, and the scroll listener
  // below (caret-at-0 invariant) catches every later re-scroll.
  setTimeout(() => { try { input.setSelectionRange(0, 0); } catch {} try { input.scrollLeft = 0; } catch {} }, 900);
}
// v199: the email field editor has two steps — the address, then
// the verification code sent to the new address (mirrors the
// delete-account code flow's shapes).
function showFieldEmailStep() {
  $('fieldInputGroup').classList.remove('hidden');
  $('fieldSaveActions').classList.remove('hidden');
  $('fieldEmailCode').classList.add('hidden');
}
function showFieldEmailCodeStep(note) {
  $('fieldInputGroup').classList.add('hidden');
  $('fieldSaveActions').classList.add('hidden');
  $('fieldEmailCode').classList.remove('hidden');
  $('fieldEmailCodeMsg').textContent = note || ('A code was sent to ' + pendingEmailChange + '.');
  $('fieldEmailCodeError').textContent = '';
  $('fieldEmailCodeInput').value = '';
  $('fieldEmailCodeInput').focus();
}
$('fieldInput').addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); $('fieldSaveBtn').click(); } });
$('fieldInput').addEventListener('input', () => { if (editFieldKind === 'username') { const el = $('fieldInput'); if (el.value !== el.value.toLowerCase()) el.value = el.value.toLowerCase(); } });
// v209: the v156 scroll pin only held while the content fit its width,
// and the timed pins can all fire before a slow keyboard appears —
// either way the first character ended up clipped again. The invariant
// is not timing: whenever the caret is at position 0, the start must be
// visible, so any scroll while the caret sits at 0 is pinned back.
// Tapping into the middle of a long value moves the caret past 0, so
// free scrolling still works there. Applies to the field editor and
// the email-code input (same pre-filled-input shape).
function pinFieldInputStart(el) {
  try { if (el && el.selectionStart === 0 && el.scrollLeft !== 0) el.scrollLeft = 0; } catch {}
}
$('fieldInput').addEventListener('scroll', () => pinFieldInputStart($('fieldInput')));
$('fieldEmailCodeInput').addEventListener('scroll', () => pinFieldInputStart($('fieldEmailCodeInput')));
$('fieldSaveBtn').onclick = async () => {
  const u = (profileData && profileData.user) || me; if (!u || !editFieldKind) return;
  const v = $('fieldInput').value.trim();
  const body = { firstName: u.firstName, lastName: u.lastName, username: u.username };
  if (editFieldKind === 'firstName') { if (!v) { $('fieldError').textContent = 'Add a first name.'; return; } body.firstName = v; }
  if (editFieldKind === 'lastName') body.lastName = v;
  if (editFieldKind === 'username') { const un = v.toLowerCase(); if (!/^[a-z0-9_]{3,12}$/.test(un)) { $('fieldError').textContent = 'Usernames are 3-12 lowercase letters, numbers, or underscores.'; return; } if (usernameHasProfanity(un)) { $('fieldError').textContent = 'That username is taken.'; return; } body.username = un; }
  if (editFieldKind === 'email') {
    if (v && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v)) { $('fieldError').textContent = 'Enter a valid email.'; return; }
    const newEmail = v ? v.toLowerCase() : '';
    // v199: a changed email needs a code sent to the NEW address
    // first — the swap happens only after the code is verified
    // (a typo can never lock the account). Unchanged needs no code.
    if (newEmail && newEmail !== (u.email || '').toLowerCase()) {
      pendingEmailChange = newEmail;
      try { await api('/api/me/email-change/request-code', { method: 'POST', body: JSON.stringify({ email: newEmail }) }); }
      catch (err) {
        // A code requested a moment ago is still valid: open the
        // code step instead of blocking on the cooldown.
        if (err.message && err.message.indexOf('just sent') !== -1) { showFieldEmailCodeStep('A code was already sent to ' + newEmail + ' — it is still valid.'); return; }
        $('fieldError').textContent = err.message || 'Could not send the code.'; return;
      }
      showFieldEmailCodeStep();
      return;
    }
    if (newEmail) body.email = newEmail;
  }
  try {
    const d = await api('/api/me/update', { method: 'POST', body: JSON.stringify(body) });
    me = d.user; persistMe(); profileData = null;
    renderEditList(); renderHomeHeader(); rewarmProfile();
    show('profileEditScreen');
  } catch (err) { $('fieldError').textContent = err.message || 'Could not save.'; }
};
// v199: email-change code step handlers — verify the code, then
// save with the verified token (the swap itself lives in
// /api/me/update). Resend/back mirror the delete-account flow.
$('fieldEmailCodeResendBtn').onclick = async () => {
  $('fieldEmailCodeError').textContent = '';
  if (!pendingEmailChange) return;
  try { await api('/api/me/email-change/request-code', { method: 'POST', body: JSON.stringify({ email: pendingEmailChange }) }); $('fieldEmailCodeMsg').textContent = 'A new code was sent to ' + pendingEmailChange + '.'; } catch (err) { $('fieldEmailCodeError').textContent = err.message || 'Could not send the code.'; }
};
$('fieldEmailCodeBackBtn').onclick = () => { pendingEmailChange = ''; showFieldEmailStep(); };
$('fieldEmailCodeVerifyBtn').onclick = async () => {
  $('fieldEmailCodeError').textContent = '';
  const code = $('fieldEmailCodeInput').value.trim();
  const u = (profileData && profileData.user) || me; if (!u || !pendingEmailChange) return;
  try {
    const d = await api('/api/me/email-change/verify-code', { method: 'POST', body: JSON.stringify({ email: pendingEmailChange, code }) });
    const d2 = await api('/api/me/update', { method: 'POST', body: JSON.stringify({ firstName: u.firstName, lastName: u.lastName, username: u.username, email: pendingEmailChange, verifiedToken: d.verifiedToken }) });
    me = d2.user; persistMe(); profileData = null;
    renderEditList(); renderHomeHeader(); rewarmProfile();
    pendingEmailChange = '';
    show('profileEditScreen');
  } catch (err) { $('fieldEmailCodeError').textContent = err.message || 'Could not save.'; }
};
$('fieldEmailCodeInput').addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); $('fieldEmailCodeVerifyBtn').click(); } });
// v147: the photo lives on its own screen — Choose opens the picker,
// and the cropped photo saves at once (no staged form submit any
// more); Remove clears it the same way.
function openPhotoScreen() {
  const u = (profileData && profileData.user) || me; if (!u) return;
  $('editPfp').innerHTML = usablePhoto(u) ? `<img src="${u.photoData}" alt="">` : silhouetteSVG(44); $('editPfp').classList.toggle('no-photo', !usablePhoto(u));
  $('editPhotoRemoveBtn').classList.toggle('hidden', !u.photoData);
  // v152: no photo yet → the button says "Add photo", not "Choose".
  $('editPhotoChooseBtn').textContent = u.photoData ? 'Choose photo' : 'Add photo';
  $('photoError').textContent = '';
  show('profilePhotoScreen');
  // v231 item 13: the fixed bottom back button's height drives the
  // fade mask + bottom padding (same as the Dictionary list).
  const photoPill = $('editPhotoBackBtn');
  if (photoPill) $('profilePhotoScreen').style.setProperty('--dict-pill-h', photoPill.offsetHeight + 'px');
}
$('editPhotoChooseBtn').onclick = () => $('editPhotoInput').click();
$('editPhotoRemoveBtn').onclick = async () => {
  const u = (profileData && profileData.user) || me; if (!u) return;
  try {
    const d = await api('/api/me/update', { method: 'POST', body: JSON.stringify({ firstName: u.firstName, lastName: u.lastName, username: u.username, photoData: null }) });
    me = d.user; persistMe(); profileData = null;
    // v203: the profile cache must not predate the photo removal —
    // refresh the cached user (merging, so cached profileStats survive).
    try { const cached = loadCachedProfileData(); cacheProfileData(cached ? { ...cached, user: d.user } : { user: d.user }); } catch {}
    renderEditList(); renderHomeHeader(); rewarmProfile();
    openPhotoScreen();
  } catch (err) { $('photoError').textContent = err.message || 'Could not remove the photo.'; }
};
// v147: the password screen is always open (no reveal button any
// more) — the fields, requirements and Save live on their own screen.
function openPasswordScreen() {
  $('editCurrentPassword').value = ''; $('editNewPassword').value = ''; $('editNewPassword2').value = '';
  $('editPasswordError').textContent = ''; $('editPasswordDone').textContent = '';
  renderPwReqs('editPwReqs', '');
  show('profilePasswordScreen');
  // v231 item 13: the fixed bottom back button's height drives the
  // fade mask + bottom padding (same as the Dictionary list).
  const pwPill = $('editPasswordBackBtn');
  if (pwPill) $('profilePasswordScreen').style.setProperty('--dict-pill-h', pwPill.offsetHeight + 'px');
  // v232 (Jeff): no auto-focus on open — the keyboard stays down
  // until the user taps a field.
}
// v314 (Jeff, Dec 16, 2026): the tier selector is gone — the
// Subscription screen is a swipeable two-card banner carousel
// (Chess-style): Pro card (gold border, gem straddling the top,
// 50% OFF pill above the features, price) and Free card (grey
// border, "Paying for crossword games? In this economy?" — no
// features, no price). The buttons are state-dependent and work
// at once via setPro — no payment is wired. The carousel opens
// on the Pro card; swiping, dots, or a tap on a peeked card
// switches cards. A failed switch puts the buttons back where
// they were (setPro re-renders from its catch). Idempotent
// across re-renders.
let proCarouselIndex = 0;
// The 24px gem flanking "Go Pro" (stroke-width 2.5, like the
// chart-paywall button's 26px gems — not proCrownSVG, whose
// stroke is 2 and whose size is em-driven).
function subGemSVG() { return `<svg viewBox="0 0 68 68" width="24" height="24" aria-hidden="true"><path d="M20 16 L48 16 L55 28 L34 54 L13 28 Z" fill="#000" stroke="#ffd166" stroke-width="2.5" stroke-linejoin="round"/><g stroke="#ffd166" stroke-width="2.5" fill="none"><path d="M26 30 L20 16"/><path d="M42 30 L48 16"/><path d="M26 30 L42 30"/><path d="M13 28 L26 30"/><path d="M42 30 L55 28"/><path d="M26 30 L34 54"/><path d="M42 30 L34 54"/></g></svg>`; }
function renderProScreen() {
  const on = !!(me && me.pro);
  const proBtn = $('proCardBtn'), freeBtn = $('freeCardBtn');
  if (proBtn) {
    if (on) { proBtn.className = 'sub-btn sub-btn-active'; proBtn.textContent = 'Active'; }
    else { proBtn.className = 'sub-btn sub-btn-gopro'; proBtn.innerHTML = subGemSVG() + 'Go Pro' + subGemSVG(); }
  }
  if (freeBtn) {
    if (on) { freeBtn.className = 'sub-btn sub-btn-downgrade'; freeBtn.textContent = 'Downgrade'; }
    else { freeBtn.className = 'sub-btn sub-btn-active'; freeBtn.textContent = 'Active'; }
  }
  // v323 (Jeff, Dec 18, 2026 — peek option A): one card pitch is
  // 290px (270px card + 20px gap); the in-view card is centered
  // (left 60px on a 390px screen), so Pro in view peeks Free by
  // 40px flush to the right edge and Free in view peeks Pro by
  // 40px flush to the left edge — the frame is full-bleed, so the
  // peeked card runs right to the screen edge.
  const track = $('proCarouselTrack');
  if (track) track.style.transform = 'translateX(' + (60 - proCarouselIndex * 290) + 'px)';
  document.querySelectorAll('#proCarouselDots .sub-dot').forEach((d) => d.classList.toggle('active', Number(d.dataset.subDot) === proCarouselIndex));
  $('proError').textContent = '';
}
function setProCarouselIndex(i) { proCarouselIndex = (i === 1) ? 1 : 0; renderProScreen(); }
// v218 (Jeff, Nov 30, 2026): the Subscription page's Back button
// returns to wherever it was opened from — Home when opened from
// the Home screen's "Upgrade to Pro" pill, Settings when opened
// from Settings. The opener is recorded here; anything else
// defaults to Settings, so a future opener that forgets to pass
// one still lands somewhere sensible.
let proScreenReturnTo = 'profileEditScreen';
function openProScreen(from) { proScreenReturnTo = (from === 'homeScreen') ? 'homeScreen' : (from === 'gameScreen' ? 'gameScreen' : 'profileEditScreen'); proCarouselIndex = 0; renderProScreen(); show('profileProScreen');
  // v231 item 13: the fixed bottom back button's height drives the
  // fade mask + bottom padding (same as the Dictionary list).
  const proPill = $('proBackBtn');
  if (proPill) $('profileProScreen').style.setProperty('--dict-pill-h', proPill.offsetHeight + 'px');
}
// v319 (Jeff, Dec 17, 2026): the review Optimal gate presents the
// banners as a fixed overlay over the game review instead of
// navigating to the Subscription screen — the user never leaves
// the review, and closing the overlay returns to the exact same
// review state. Same element, same single copy of the banners:
// #profileProScreen just gains the .pro-overlay class (fixed,
// inset 0, z-index 70) instead of becoming the current screen
// via show(). currentScreenId stays 'gameScreen', the tab bar
// stays hidden, the game stream stays open, and the overlay takes
// the 'proOverlay' scroll lock while it is up. The normal
// Subscription flow (openProScreen above) is untouched.
// v320 (Jeff, Dec 17, 2026): the overlay shows LITERALLY JUST the
// Pro banner — the section is a dimmed backdrop (rgba(10,12,16,0.55))
// and the .pro-overlay CSS hides the title, carousel chrome, Free
// card, dots, and Back button, so the review stays visible on all
// four sides of the card. No JS change to the show/hide shape was
// needed; only the pill measurement moved (below).
function openProOverlay() {
  proOverlayOpen = true;
  proScreenReturnTo = 'gameScreen';
  proCarouselIndex = 0; renderProScreen();
  const el = $('profileProScreen');
  el.classList.remove('hidden');
  // v320: measure the pill BEFORE adding .pro-overlay — the Back
  // button is display:none in overlay mode, so its offsetHeight
  // reads 0 once the class lands (the overlay itself never reads
  // --dict-pill-h; this keeps the value true for the next normal
  // open, which re-measures anyway).
  const proPill = $('proBackBtn');
  if (proPill) el.style.setProperty('--dict-pill-h', proPill.offsetHeight + 'px');
  el.classList.add('pro-overlay');
  lockBodyScroll('proOverlay');
}
function closeProOverlay() {
  if (!proOverlayOpen) return;
  const el = $('profileProScreen');
  el.classList.add('hidden');
  el.classList.remove('pro-overlay');
  unlockBodyScroll('proOverlay');
  proOverlayOpen = false;
}
async function setPro(on, opts) {
  if (!me || !!me.pro === on) { renderProScreen(); return; }
  $('proError').textContent = '';
  // v317 (Jeff, Dec 17, 2026): the chart paywall's Go Pro passes
  // { deferProfileRefresh: true } — nulling profileData and
  // rewarming would blank the chart (drawPerfChart reads the
  // cache) and repaint the profile behind the modal mid-reveal.
  // Instead the cached user's pro flag is patched in place so
  // every render stays correct, and the in-place re-render runs
  // when the modal closes (see closePerfChartModal). The Subscription
  // screen's Go Pro does not defer — its old behaviour is kept.
  const deferRefresh = !!(opts && opts.deferProfileRefresh);
  try {
    const d = await api('/api/me/pro', { method: 'POST', body: JSON.stringify({ pro: on }) });
    me = d.user; persistMe();
    if (deferRefresh) { if (profileData && profileData.user) profileData.user.pro = on; }
    else profileData = null;
    renderProScreen(); renderEditList(); renderHomeHeader();
    if (!deferRefresh) rewarmProfile();
  } catch (err) {
    // Re-render first (it restores the checkmark AND clears the error
    // line), then set the error — the other order wipes the message.
    renderProScreen();
    $('proError').textContent = err.message || 'Could not change plan.';
  }
}
// v314: the card buttons apply the tier at once (no Save, no
// payment). Tapping the button for the tier you are already on
// is a no-op — setPro's guard re-renders and returns.
// v317 (Jeff, Dec 17, 2026): a Free user who opened the banners
// from a game review's Optimal button (reviewOptimalGate) gets
// the reveal now that they're Pro — the banners close and
// reviewBoardHint re-runs past the gate with the gold tiles.
// The reviewMode check guards the case where the review was
// abandoned (challenge, new game) while the banners were up.
// v319: the banners are an overlay now — close the overlay and
// reveal in place. No goBackTo: the review never left. (The
// navigation branch is kept for any future flow that navigates
// with a gate; only the overlay sets one today.)
// v327: the Go Pro action is shared by the subscription card's
// button and the review-overlay banner's button (the same revised
// shorter card — item 2). Go Pro turns Pro on and reveals the
// optimal in place when the review gate is set.
async function proCardGoPro() {
  await setPro(true);
  if (reviewOptimalGate && me && me.pro && reviewMode) {
    reviewOptimalGate = null;
    if (proOverlayOpen) { closeProOverlay(); reviewBoardHint(); }
    else { goBackTo('gameScreen'); reviewBoardHint(); }
  }
}
$('proCardBtn').onclick = proCardGoPro;
$('proOverlayBannerGoProBtn').onclick = proCardGoPro;
$('freeCardBtn').onclick = () => setPro(false);
// v314: dots jump straight to a card.
document.querySelectorAll('#proCarouselDots .sub-dot').forEach((d) => { d.onclick = () => setProCarouselIndex(Number(d.dataset.subDot)); });
// v314: swipe left/right between the two cards (touch). A tap on
// a peeked card also jumps to it — the in-view card's own taps
// (e.g. its button) are untouched.
(function () {
  const vp = $('proCarousel'); if (!vp) return;
  let sx = null, sy = null, swiped = false;
  vp.addEventListener('touchstart', (e) => { const t = e.changedTouches[0]; sx = t.clientX; sy = t.clientY; swiped = false; }, { passive: true });
  vp.addEventListener('touchmove', (e) => { if (sx === null) return; if (Math.abs(e.changedTouches[0].clientX - sx) > 10) swiped = true; }, { passive: true });
  vp.addEventListener('touchend', (e) => {
    if (sx === null) return;
    const t = e.changedTouches[0], dx = t.clientX - sx, dy = t.clientY - sy;
    sx = null; sy = null;
    if (Math.abs(dx) > 40 && Math.abs(dx) > Math.abs(dy) * 1.5) { setProCarouselIndex(dx < 0 ? 1 : 0); return; }
    if (!swiped) {
      const card = e.target && e.target.closest ? e.target.closest('.sub-card') : null;
      if (card && card.id === 'freeCard' && proCarouselIndex === 0) setProCarouselIndex(1);
      else if (card && card.id === 'proCard' && proCarouselIndex === 1) setProCarouselIndex(0);
    }
  }, { passive: true });
})();
// Photo crop (v92): after picking a photo, the user frames it in a
// circular viewport — drag to move, slider to zoom — before it is
// saved. Pfps display round everywhere, so the crop preview is what
// you get. Output is a 512x512 JPEG under the 750KB cap.
const CROP_SIZE = 280; // viewport px, matches .crop-viewport in CSS
let cropState = null; // {img, base, zoom, x, y}
function cropBaseScale(img) { return CROP_SIZE / Math.min(img.width, img.height); }
function cropClamp(s) {
  // Keep the image covering the square: the offset range is half the
  // overflow on each axis (0 when the image exactly fills it).
  const w = s.img.width * s.base * s.zoom, h = s.img.height * s.base * s.zoom;
  const mx = Math.max(0, (w - CROP_SIZE) / 2), my = Math.max(0, (h - CROP_SIZE) / 2);
  s.x = Math.max(-mx, Math.min(mx, s.x));
  s.y = Math.max(-my, Math.min(my, s.y));
}
function cropPaint() {
  const s = cropState; if (!s) return;
  const el = $('cropImg');
  el.style.width = (s.img.width * s.base * s.zoom) + 'px';
  el.style.height = (s.img.height * s.base * s.zoom) + 'px';
  el.style.transform = 'translate(calc(-50% + ' + s.x + 'px), calc(-50% + ' + s.y + 'px))';
}
function openCrop(img) {
  cropState = { img, base: cropBaseScale(img), zoom: 1, x: 0, y: 0 };
  $('cropImg').src = img.src;
  $('cropZoom').value = '1';
  cropPaint();
  $('cropModal').classList.remove('hidden');
  lockBodyScroll('cropModal'); // v306: freeze the page behind the cropper
}
function closeCrop() {
  $('cropModal').classList.add('hidden');
  unlockBodyScroll('cropModal'); // v306
  cropState = null;
  $('editPhotoInput').value = ''; // same file picked again still fires
}
let cropDrag = null;
$('cropViewport').addEventListener('pointerdown', e => {
  if (!cropState) return;
  cropDrag = { px: e.clientX, py: e.clientY, x: cropState.x, y: cropState.y };
  try { $('cropViewport').setPointerCapture(e.pointerId); } catch {}
});
$('cropViewport').addEventListener('pointermove', e => {
  if (!cropDrag || !cropState) return;
  cropState.x = cropDrag.x + (e.clientX - cropDrag.px);
  cropState.y = cropDrag.y + (e.clientY - cropDrag.py);
  cropClamp(cropState); cropPaint();
});
$('cropViewport').addEventListener('pointerup', () => { cropDrag = null; });
$('cropViewport').addEventListener('pointercancel', () => { cropDrag = null; });
$('cropZoom').oninput = () => {
  if (!cropState) return;
  cropState.zoom = parseFloat($('cropZoom').value) || 1;
  cropClamp(cropState); cropPaint();
};
$('cropUseBtn').onclick = async () => {
  const s = cropState; if (!s) return;
  // Map the viewport square back onto the source image: the image is
  // drawn at (base*zoom) scale, centred on the viewport plus (x, y).
  const scale = s.base * s.zoom;
  const w = s.img.width * scale, h = s.img.height * scale;
  const sx = (w / 2 - CROP_SIZE / 2 - s.x) / scale;
  const sy = (h / 2 - CROP_SIZE / 2 - s.y) / scale;
  const side = CROP_SIZE / scale;
  const cv = document.createElement('canvas'); cv.width = 512; cv.height = 512;
  cv.getContext('2d').drawImage(s.img, sx, sy, side, side, 0, 0, 512, 512);
  let data = cv.toDataURL('image/jpeg', 0.82);
  if (data.length > 750000) data = cv.toDataURL('image/jpeg', 0.7);
  if (data.length > 750000) { $('photoError').textContent = 'That photo is too large. Pick a smaller one.'; return; }
  closeCrop();
  $('editPfp').innerHTML = `<img src="${data}" alt="">`; $('editPfp').classList.remove('no-photo');
  $('editPhotoRemoveBtn').classList.remove('hidden');
  $('photoError').textContent = '';
  // v147: the photo saves at once (there is no form submit any more).
  const u = (profileData && profileData.user) || me; if (!u) return;
  try {
    const d = await api('/api/me/update', { method: 'POST', body: JSON.stringify({ firstName: u.firstName, lastName: u.lastName, username: u.username, photoData: data }) });
    me = d.user; persistMe(); profileData = null;
    // v203: the profile cache must not predate the photo — refresh the
    // cached user (merging, so cached profileStats survive).
    try { const cached = loadCachedProfileData(); cacheProfileData(cached ? { ...cached, user: d.user } : { user: d.user }); } catch {}
    // v152: a photo exists now, so the button reads "Choose photo"
    // (openPhotoScreen only sets the label on open — without this the
    // button kept saying "Add photo" after a successful save).
    $('editPhotoChooseBtn').textContent = 'Choose photo';
    renderEditList(); renderHomeHeader(); rewarmProfile();
  } catch (err) { $('photoError').textContent = err.message || 'Could not save the photo.'; }
};
$('cropCancelBtn').onclick = () => closeCrop();
$('editPhotoInput').onchange = () => {
  const f = $('editPhotoInput').files && $('editPhotoInput').files[0];
  if (!f) return;
  const rd = new FileReader();
  rd.onload = () => {
    const img = new Image();
    img.onload = () => openCrop(img);
    img.onerror = () => { $('photoError').textContent = 'That photo could not be read. Try a different one.'; };
    img.src = String(rd.result || '');
  };
  rd.readAsDataURL(f);
};

// Usernames are lowercase-only (v133): force every character to
// lowercase as it is typed, in the profile edit and the signup
// flow, so an uppercase letter can never be entered. The server
// lowercases again as a backstop.
['suUsername'].forEach(id => {
  const el = $(id); if (!el) return;
  el.addEventListener('input', () => { const v = el.value; if (v !== v.toLowerCase()) el.value = v.toLowerCase(); });
});


$('editPasswordSaveBtn').onclick = async () => {
  $('editPasswordError').textContent = ''; $('editPasswordDone').textContent = '';
  const currentPassword = $('editCurrentPassword').value, newPassword = $('editNewPassword').value, newPassword2 = $('editNewPassword2').value;
  try {
    if (!pwPolicyOk(newPassword)) throw new Error('Password needs 8+ characters, a capital letter, a lowercase letter, and a number.');
    if (newPassword !== newPassword2) throw new Error('Passwords do not match.');
    await api('/api/me/password', { method: 'POST', body: JSON.stringify({ currentPassword, newPassword }) });
    $('editCurrentPassword').value = ''; $('editNewPassword').value = ''; $('editNewPassword2').value = '';
    renderPwReqs('editPwReqs', '');
    $('editPasswordDone').textContent = 'Password changed.';
  } catch (err) { $('editPasswordError').textContent = err.message || 'Could not change password.'; }
};
// The password fields live on their own screen (v147), so
// Enter in one does nothing by itself. Enter in the last field saves
// the new password; in the other two it does nothing.
['editCurrentPassword', 'editNewPassword', 'editNewPassword2'].forEach(id => {
  const inp = $(id); if (!inp) return;
  inp.addEventListener('keydown', e => {
    if (e.key !== 'Enter') return;
    e.preventDefault();
    if (id === 'editNewPassword2') $('editPasswordSaveBtn').click();
  });
});
// Eye toggles for every password field: tap to see what was typed.
// Delegated on the document (not wired per button at load) so the
// toggle works no matter when the field's screen is shown, and taps
// on the icon's SVG paths still land on the button. Grey eye = hidden,
// Duello blue eye = visible. No emoji anywhere in the toggle.
// The toggle runs on pointerdown, not click: on iOS a tap next to a
// focused password field can lose its click when the tap dismisses
// the keyboard and the layout shifts, but pointerdown fires at touch
// start, before any of that. preventDefault keeps focus in the field
// so the keyboard stays up. The click handler below is only a
// fallback for keyboard activation, guarded like the Play button so
// a pointerdown tap does not toggle twice.
function toggleEye(btn) {
  const inp = $(btn.dataset.target); if (!inp) return;
  const show = inp.type === 'password';
  inp.type = show ? 'text' : 'password';
  btn.classList.toggle('on', show);
  btn.setAttribute('aria-label', show ? 'Hide password' : 'Show password');
}
let lastEyePointerAt = 0;
document.addEventListener('pointerdown', e => {
  const btn = e.target.closest ? e.target.closest('.pw-eye') : null;
  if (!btn) return;
  e.preventDefault();
  lastEyePointerAt = Date.now();
  toggleEye(btn);
});
document.addEventListener('click', e => {
  if (Date.now() - lastEyePointerAt < 1000) return;
  const btn = e.target.closest ? e.target.closest('.pw-eye') : null;
  if (!btn) return;
  toggleEye(btn);
});
// Password policy: 8+ characters with a capital, a lowercase, and a
// number. Shown live under every new-password field.
function pwPolicy(pw) {
  return { len: pw.length >= 8, upper: /[A-Z]/.test(pw), lower: /[a-z]/.test(pw), digit: /[0-9]/.test(pw) };
}
function pwPolicyOk(pw) { const r = pwPolicy(pw); return r.len && r.upper && r.lower && r.digit; }
function renderPwReqs(listId, pw) {
  const el = $(listId); if (!el) return;
  const r = pwPolicy(pw);
  el.querySelectorAll('li[data-req]').forEach(li => li.classList.toggle('met', !!r[li.dataset.req]));
}
[['suPassword', 'suPwReqs'], ['rpPassword', 'rpPwReqs'], ['editNewPassword', 'editPwReqs']].forEach(([inputId, listId]) => {
  const inp = $(inputId); if (inp) inp.addEventListener('input', () => renderPwReqs(listId, inp.value));
});
// Wipe every account-owned surface on sign-out (and account
// delete): the old account's rows, requests, search results and
// profile must never be what the next sign-in first sees.
function wipeAccountScreens() {
  blankProfileUI();
  pendingRemove = null;
  friendsStale = true; friendsRenderedScope = null;
  hideChallengeModal(); // hides + unlocks challengeModal
  // v317 (audit, strand path 2): a dead session must not strand
  // any modal over the auth screen — hide the other six account
  // modals and release their scroll holders (unlock is a no-op
  // for unheld ids). This one place fixes deadSession, sign-out,
  // and account-delete together.
  ['personModal', 'tenLetterModal', 'perfChartModal', 'cropModal', 'signOutModal', 'deleteModal'].forEach((mid) => { const el = $(mid); if (el) el.classList.add('hidden'); unlockBodyScroll(mid); });
  // v319: same for the review Pro overlay (its holder is
  // 'proOverlay', not an element id, so the forEach above can't
  // cover it) — a dead session must not strand it over the auth
  // screen either. The pending Optimal reveal is void with the
  // account, so the gate goes too.
  closeProOverlay(); reviewOptimalGate = null;
  $('leaderboardList').innerHTML = '';
  $('friendRequests').innerHTML = '';
  $('challengeRequests').innerHTML = '';
  $('friendSearchResults').innerHTML = '';
  $('friendSearch').value = '';
  $('noFriendsCard').classList.add('hidden');
}
$('profileSignOutBtn').onclick = () => { $('signOutModal').classList.remove('hidden'); lockBodyScroll('signOutModal'); }; // v306
$('signOutCancelBtn').onclick = () => { $('signOutModal').classList.add('hidden'); unlockBodyScroll('signOutModal'); }; // v306
$('signOutModal').addEventListener('click', e => { if (e.target === $('signOutModal')) { $('signOutModal').classList.add('hidden'); unlockBodyScroll('signOutModal'); } }); // v306
// v151: sign out asks first. The confirm runs the old immediate
// sign-out body unchanged.
$('signOutConfirmBtn').onclick = async () => {
  $('signOutModal').classList.add('hidden');
  unlockBodyScroll('signOutModal'); // v306
  try { await api('/api/signout', { method: 'POST' }); } catch {}
  token = ''; storeDel('duello_token'); me = null; profileData = null;
  // v257: the next sign-in must re-run the once-per-session puzzle
  // sync for its own account (see the sign-in handlers above).
  puzzleServerSynced = false;
  wipeAccountScreens();
  // v199 (ADD-ON 4): sign-out returns to the growth-phase default
  // (sign-up); the full-size "Sign in" button below it is one tap.
  setAuthMode('signup'); show('authScreen');
};
// v152: delete confirmation is a modal window like sign-out (same
// .person-modal/.person-card), not a page. Backdrop tap closes it.
$('editDeleteBtn').onclick = () => {
  showDeleteConfirmStep();
  $('deleteModal').classList.remove('hidden');
  lockBodyScroll('deleteModal'); // v306: freeze the page behind the window
};
$('editDeleteCancelBtn').onclick = () => { $('deleteModal').classList.add('hidden'); unlockBodyScroll('deleteModal'); }; // v306
$('deleteModal').addEventListener('click', e => { if (e.target === $('deleteModal')) { $('deleteModal').classList.add('hidden'); unlockBodyScroll('deleteModal'); } }); // v306
// Account deletion is code-gated (v141): "Yes, delete my account"
// emails a 6-digit code to the account's own address, and only the
// code (via a verified token) authorizes the delete.
async function requestDeleteCode() {
  await api('/api/me/delete/request-code', { method: 'POST' });
}
function showDeleteCodeStep(note) {
  $('editDeleteActions').classList.add('hidden');
  $('editDeleteCode').classList.remove('hidden');
  $('editDeleteCodeMsg').textContent = note || ('A code was sent to ' + (me && me.email ? me.email : 'your email') + '.');
  $('editDeleteCodeError').textContent = '';
  $('editDeleteCodeInput').value = '';
  $('editDeleteCodeInput').focus();
}
function showDeleteConfirmStep() {
  $('editDeleteCode').classList.add('hidden');
  $('editDeleteActions').classList.remove('hidden');
  $('editDeleteError').textContent = '';
}
$('editDeleteConfirmBtn').onclick = async () => {
  $('editDeleteError').textContent = '';
  try { await requestDeleteCode(); }
  catch (err) {
    // A code requested a moment ago is still valid: open the code
    // step instead of blocking on the cooldown.
    if (err.message && err.message.indexOf('just sent') !== -1) { showDeleteCodeStep('A code was already sent to ' + (me && me.email ? me.email : 'your email') + ' — it is still valid.'); return; }
    $('editDeleteError').textContent = err.message || 'Could not send the code.'; return;
  }
  showDeleteCodeStep();
};
$('editDeleteCodeResendBtn').onclick = async () => {
  $('editDeleteCodeError').textContent = '';
  try { await requestDeleteCode(); $('editDeleteCodeMsg').textContent = 'A new code was sent to ' + (me && me.email ? me.email : 'your email') + '.'; } catch (err) { $('editDeleteCodeError').textContent = err.message || 'Could not send the code.'; }
};
$('editDeleteCodeBackBtn').onclick = () => showDeleteConfirmStep();
$('editDeleteCodeVerifyBtn').onclick = async () => {
  $('editDeleteCodeError').textContent = '';
  const code = $('editDeleteCodeInput').value.trim();
  try {
    const d = await api('/api/me/delete/verify-code', { method: 'POST', body: JSON.stringify({ code }) });
    await api('/api/me/delete', { method: 'POST', body: JSON.stringify({ verifiedToken: d.verifiedToken }) });
  } catch (err) { $('editDeleteCodeError').textContent = err.message || 'Could not delete account.'; return; }
  token = ''; storeDel('duello_token'); me = null; profileData = null; game = null;
  wipeAccountScreens();
  $('deleteModal').classList.add('hidden');
  unlockBodyScroll('deleteModal'); // v306
  // v199 (ADD-ON 4): the account is gone, so there is nothing to
  // sign back into — the auth screen defaults to sign-up.
  setAuthMode('signup'); show('authScreen');
};
let suEmail = '', suVerifiedToken = '';
function setAuthMode(mode) {
  authMode = mode;
  $('authHeading').textContent = mode === 'signup' ? 'Sign up' : mode === 'reset' ? 'Reset password' : 'Sign in';
  $('authForm').classList.toggle('hidden', mode !== 'signin');
  // v212 (item 10): Forgot password? moved out of the form (below
  // the mode-switch button), so its signin-only visibility — which
  // it used to inherit from being inside authForm — is explicit now.
  $('forgotPasswordBtn').classList.toggle('hidden', mode !== 'signin');
  $('signupSteps').classList.toggle('hidden', mode !== 'signup');
  $('resetSteps').classList.toggle('hidden', mode !== 'reset');
  // v199 (ADD-ON 4): the toggle is a full-size secondary button,
  // the same size as the primary submit — "Sign up" on the sign-in
  // screen, "Sign in" on the sign-up screen. The primary stays
  // prominent (blue); the toggle is the dark secondary.
  $('authToggleBtn').textContent = mode === 'signup' ? 'Sign in' : mode === 'reset' ? 'Back to sign in' : 'Sign up';
  $('authError').textContent = ''; $('authSuccess').textContent = '';
  if (mode === 'signup') showSignupStep('email');
  if (mode === 'reset') showResetStep('email');
}
function showSignupStep(step) {
  ['Email', 'Code', 'Profile'].forEach(s => $('signupStep' + s).classList.toggle('hidden', s.toLowerCase() !== step));
  ['suError', 'suError2', 'suError3'].forEach(id => { $(id).textContent = ''; });
  if (step === 'email') $('suSentMsg').textContent = '';
  if (step === 'profile') renderPwReqs('suPwReqs', $('suPassword').value || '');
}
$('authToggleBtn').onclick = () => setAuthMode(authMode === 'signin' ? 'signup' : 'signin');
$('authForm').onsubmit = async e => {
  e.preventDefault(); $('authError').textContent = ''; $('authSuccess').textContent = '';
  const email = $('authEmail').value.trim(), password = $('authPassword').value;
  try {
    const d = await api('/api/signin', { method: 'POST', body: JSON.stringify({ email, password }) });
    token = d.token; storeSet('duello_token', token); me = d.user; persistMe(); profileData = null;
    // v257: a new account just signed in — the once-per-session
    // puzzle sync must run again for THIS account, so its own
    // server solves populate its own per-account store.
    puzzleServerSynced = false;
    show('homeScreen');
    try { initPushNotifications(); initAppUrlOpenListener(); maybeRequestPushAtSetup(); maybeOpenPuzzleDeepLink(); maybeOpenFriendDeepLink(); maybeOpenChallengeDeepLink(); maybeOpenInviteDeepLink(); maybeOpenPushChallenge(); maybeOpenActiveHumanGame('boot'); } catch {}
  } catch (err) { $('authError').textContent = err.message || 'Something went wrong.'; }
};
$('suSendBtn').onclick = async () => {
  $('suError').textContent = '';
  suEmail = $('suEmail').value.trim();
  try {
    await api('/api/auth/request-code', { method: 'POST', body: JSON.stringify({ email: suEmail }) });
    showSignupStep('code');
    $('suSentMsg').textContent = 'A code was sent to your email.';
  } catch (err) { $('suError').textContent = err.message || 'Something went wrong.'; }
};
$('suResendBtn').onclick = async () => {
  $('suError2').textContent = '';
  try {
    await api('/api/auth/request-code', { method: 'POST', body: JSON.stringify({ email: suEmail }) });
    $('suSentMsg').textContent = 'A code was sent to your email.';
  } catch (err) { $('suError2').textContent = err.message || 'Something went wrong.'; }
};
$('suBackBtn').onclick = () => showSignupStep('email');
$('suVerifyBtn').onclick = async () => {
  $('suError2').textContent = '';
  const code = $('suCode').value.trim();
  try {
    const d = await api('/api/auth/verify-code', { method: 'POST', body: JSON.stringify({ email: suEmail, code }) });
    suVerifiedToken = d.verifiedToken;
    showSignupStep('profile');
  } catch (err) { $('suError2').textContent = err.message || 'Something went wrong.'; }
};
$('suCreateBtn').onclick = async () => {
  $('suError3').textContent = '';
  const firstName = $('suFirstName').value.trim(), lastName = $('suLastName').value.trim(), username = $('suUsername').value.trim().toLowerCase(), password = $('suPassword').value;
  try {
    if (!firstName || !lastName) throw new Error('First and last name are required.');
    if (!/^[a-z0-9_]{3,12}$/.test(username)) throw new Error('Username: lowercase letters, numbers, and underscores only, 3 to 12 characters.');
    if (usernameHasProfanity(username)) throw new Error('That username is taken.');
    if (!pwPolicyOk(password)) throw new Error('Password needs 8+ characters, a capital letter, a lowercase letter, and a number.');
    const d = await api('/api/signup', { method: 'POST', body: JSON.stringify({ firstName, lastName, username, email: suEmail, password, verifiedToken: suVerifiedToken }) });
    token = d.token; storeSet('duello_token', token); me = d.user; persistMe(); profileData = null;
    // v257: a new account just signed in — the once-per-session
    // puzzle sync must run again for THIS account, so its own
    // server solves populate its own per-account store.
    puzzleServerSynced = false;
    show('homeScreen');
    try { initPushNotifications(); initAppUrlOpenListener(); maybeRequestPushAtSetup(); maybeOpenPuzzleDeepLink(); maybeOpenFriendDeepLink(); maybeOpenChallengeDeepLink(); maybeOpenInviteDeepLink(); maybeOpenPushChallenge(); } catch {}
  } catch (err) { $('suError3').textContent = err.message || 'Something went wrong.'; }
};
let rpEmail = '', rpVerifiedToken = '';
function showResetStep(step) {
  ['Email', 'Code', 'Password'].forEach(s => $('resetStep' + s).classList.toggle('hidden', s.toLowerCase() !== step));
  ['rpError', 'rpError2', 'rpError3'].forEach(id => { $(id).textContent = ''; });
  if (step === 'email') $('rpSentMsg').textContent = '';
  if (step === 'password') renderPwReqs('rpPwReqs', $('rpPassword').value || '');
}
$('forgotPasswordBtn').onclick = () => setAuthMode('reset');
$('rpSendBtn').onclick = async () => {
  $('rpError').textContent = '';
  rpEmail = $('rpEmail').value.trim();
  try {
    await api('/api/auth/request-reset', { method: 'POST', body: JSON.stringify({ email: rpEmail }) });
    showResetStep('code');
    $('rpSentMsg').textContent = 'A code was sent to your email.';
  } catch (err) { $('rpError').textContent = err.message || 'Something went wrong.'; }
};
$('rpResendBtn').onclick = async () => {
  $('rpError2').textContent = '';
  try {
    await api('/api/auth/request-reset', { method: 'POST', body: JSON.stringify({ email: rpEmail }) });
    $('rpSentMsg').textContent = 'A code was sent to your email.';
  } catch (err) { $('rpError2').textContent = err.message || 'Something went wrong.'; }
};
$('rpBackBtn').onclick = () => showResetStep('email');
$('rpVerifyBtn').onclick = async () => {
  $('rpError2').textContent = '';
  const code = $('rpCode').value.trim();
  try {
    const d = await api('/api/auth/verify-reset-code', { method: 'POST', body: JSON.stringify({ email: rpEmail, code }) });
    rpVerifiedToken = d.verifiedToken;
    showResetStep('password');
  } catch (err) { $('rpError2').textContent = err.message || 'Something went wrong.'; }
};
$('rpResetBtn').onclick = async () => {
  $('rpError3').textContent = '';
  const password = $('rpPassword').value, password2 = $('rpPassword2').value;
  try {
    if (!pwPolicyOk(password)) throw new Error('Password needs 8+ characters, a capital letter, a lowercase letter, and a number.');
    if (password !== password2) throw new Error('Passwords do not match.');
    await api('/api/auth/reset-password', { method: 'POST', body: JSON.stringify({ email: rpEmail, password, verifiedToken: rpVerifiedToken }) });
    rpVerifiedToken = '';
    $('rpPassword').value = ''; $('rpPassword2').value = ''; $('rpCode').value = '';
    renderPwReqs('rpPwReqs', '');
    setAuthMode('signin');
    $('authSuccess').textContent = 'Password has been reset, please log in.';
  } catch (err) { $('rpError3').textContent = err.message || 'Something went wrong.'; }
};
