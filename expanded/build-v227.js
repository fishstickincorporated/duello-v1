// v227 dictionary expansion — wrapper around the curated pipeline
// (expanded/build-curated-dictionary.js). Reuses its pickWord /
// shorten / formatV212 / deriveOrphans / buildDirectMap /
// buildResolvedMap / writeCuratedChunks verbatim by eval'ing the
// helper section, with the WordNet v227 layer added as candidates.
// Modes:
//   --measure   add new words to data/words.txt, then report coverage
//               of the new words (direct / stem-resolved / uncovered)
//   --build     full build: direct + derived, write curated chunks +
//               curated-current.json (same as the pipeline's --build)
const fs = require('fs'), path = require('path');
const home = '/home/hatch/workspace/duello-botplay';
const DATA = path.join(home, 'data');
const EXP = path.join(home, 'expanded');
const mode = process.argv[2] || '--measure';

// 1. Add the 15,153 new words to data/words.txt (sorted, unique).
const news = new Set([...fs.readFileSync(path.join(EXP, 'missing-covered-by-free-lists.txt'), 'utf8').split('\n'), ...fs.readFileSync(path.join(EXP, 'missing-nwl-only.txt'), 'utf8').split('\n')].filter(Boolean));
const current = new Set(fs.readFileSync(path.join(DATA, 'words.txt'), 'utf8').split('\n').filter(Boolean));
let addedN = 0;
for (const w of news) if (!current.has(w)) { current.add(w); addedN++; }
const sorted = [...current].sort();
fs.writeFileSync(path.join(DATA, 'words.txt'), sorted.join('\n') + '\n');
console.log('words.txt: was ' + (sorted.length - addedN) + ', added ' + addedN + ' new words, now ' + sorted.length);

// 2. Eval the pipeline's helper + fetch + build sections (everything
// before the Google Sheet modes; the CLI at the bottom is not eval'd).
const buildSrc = fs.readFileSync(path.join(EXP, 'build-curated-dictionary.js'), 'utf8');
const cutAt = buildSrc.indexOf('// ---------- Google Sheet modes ----------');
// v227 helpers live in the eval scope (see expanded/v227-helpers.js):
// CANDS and the other pipeline consts are invisible to this file's
// module scope, so the helpers must be defined inside the eval.
eval(buildSrc.slice(0, cutAt) + '\n' + fs.readFileSync(path.join(EXP, 'v227-helpers.js'), 'utf8'));

// 3. Add the WordNet v227 layer as candidates.
const wn = JSON.parse(fs.readFileSync(path.join(EXP, 'wordnet-v227.json'), 'utf8'));
let wnN = 0;
for (const [w, e] of Object.entries(wn)) { addCand(w, e.pos, e.def, 'wordnet'); wnN++; }
console.log('WordNet v227 candidates added:', wnN);

// 4. Load fetched candidates (dictionaryapi/wiktionary progress file) too.
const fetchedN = loadFetchedIntoCands();
console.log('fetched candidates loaded:', fetchedN);

// Jeff's own POS map for the 2-letter words (server.js JEFF2_POS).
const JEFF2 = (() => { try { const s = fs.readFileSync(path.join(home, 'server.js'), 'utf8'); const m = s.match(/const JEFF2_POS = (\{[^}]*\})/); return m ? eval('(' + m[1] + ')') : {}; } catch { return {}; } })();

if (mode === '--measure') {
  const direct = buildDirectMap();
  console.log('direct picks (all words):', Object.keys(direct).length);
  const resolved = buildResolvedMap(direct);
  console.log('resolved (all words):', Object.keys(resolved).length);
  // Coverage of just the NEW words
  let directNew = 0, viaNew = 0, uncoveredNew = [];
  for (const w of news) {
    if (direct[w]) directNew++;
    else if (resolved[w]) viaNew++;
    else uncoveredNew.push(w);
  }
  console.log('NEW WORDS: direct=' + directNew + ' stem-resolved=' + viaNew + ' uncovered=' + uncoveredNew.length);
  const bySrc = {};
  for (const w of news) if (direct[w]) bySrc[direct[w].src] = (bySrc[direct[w].src] || 0) + 1;
  console.log('new-word direct picks by source:', JSON.stringify(bySrc));
  const byVia = {};
  for (const w of news) if (!direct[w] && resolved[w]) byVia[resolved[w].via ? 'via-stem' : '?'] = (byVia[resolved[w].via ? 'via-stem' : '?'] || 0) + 1;
  console.log('stem-resolved new words by via:', JSON.stringify(byVia));
  fs.writeFileSync(path.join(EXP, 'v227-uncovered-after-wordnet.txt'), uncoveredNew.join('\n') + '\n');
  console.log('wrote expanded/v227-uncovered-after-wordnet.txt');
} else if (mode === '--build') {
  // New candidate layers (not in the pipeline's own load): the v227
  // dictionaryapi fetch + the kaikki dump stream, after WordNet so
  // WordNet wins where it has a pick, dictapi before kaikki.
  let dictapiN = 0, kaikkiN = 0;
  try {
    const dj = JSON.parse(fs.readFileSync(path.join(EXP, 'dictapi-v227.json'), 'utf8'));
    for (const [w, e] of Object.entries(dj)) { addCand(w, e.pos, e.def, 'dictapi'); dictapiN++; }
  } catch (e) { console.log('dictapi-v227.json not loaded:', e.message); }
  try {
    const kj = JSON.parse(fs.readFileSync(path.join(EXP, 'kaikki-v227-raw.json'), 'utf8'));
    for (const [w, e] of Object.entries(kj)) { addCand(w, e.pos, e.def, 'kaikki'); kaikkiN++; }
  } catch (e) { console.log('kaikki-v227-raw.json not loaded:', e.message); }
  console.log('v227 candidate layers: dictapi=' + dictapiN + ' kaikki=' + kaikkiN);
  try {
    const kr = JSON.parse(fs.readFileSync(path.join(EXP, 'kaikki-v227-residual.json'), 'utf8'));
    let krN = 0;
    for (const [w2, e] of Object.entries(kr)) { addCand(w2, e.pos, e.def, 'kaikki'); krN++; }
    console.log('kaikki residual layer: ' + krN);
  } catch (e) { console.log('kaikki-v227-residual.json not loaded yet:', e.message); }
  // Replicate runBuild() step by step (it is a black box) so the
  // v227-only steps (capitalizer, POS fill, length recut) run between
  // the direct map and the resolved map, and so nothing is written
  // until the final verification passes.
  const fetchedN2 = loadFetchedIntoCands();
  console.log('loaded ' + fetchedN2 + ' fetched candidates into the pick');
  const direct = buildDirectMap();
  const derived = deriveOrphans(direct);
  Object.assign(direct, derived);
  console.log('derived ' + Object.keys(derived).length + ' orphan definitions');
  // (a) POS fill for ALL direct entries (new + existing). Normalize
  // the pos vocabulary at the same time (intj -> interjection, ...).
  const posByMethod = {};
  let posMissingBefore = 0, posNormed = 0;
  for (const w of Object.keys(direct)) {
    const e = direct[w];
    const n = normPos(e.pos);
    if (n !== e.pos) { direct[w] = { ...e, pos: n }; posNormed++; }
    if (!direct[w].pos) {
      posMissingBefore++;
      const filled = fillPos(w, direct[w], direct, JEFF2);
      if (filled) { direct[w] = { ...direct[w], pos: filled.pos }; posByMethod[filled.method] = (posByMethod[filled.method] || 0) + 1; }
    }
  }
  console.log('POS fill: missing before=' + posMissingBefore + ' filled by method=' + JSON.stringify(posByMethod) + ' normalized=' + posNormed);
  // (a2) "same as X" cross-references share X's part of speech (a
  // second pass — X's pos may have been filled later in the loop).
  let sameAsN = 0;
  for (const w of Object.keys(direct)) {
    const e = direct[w];
    if (e.pos) continue;
    const m = e.def.match(/^same as ([a-z][a-z\-']*)/i);
    if (m) {
      const base = m[1].toUpperCase();
      if (direct[base] && direct[base].pos) { direct[w] = { ...e, pos: direct[base].pos }; posByMethod['same-as'] = (posByMethod['same-as'] || 0) + 1; sameAsN++; }
    }
  }
  console.log('same-as post-pass: filled=' + sameAsN);
  // (b) Capitalize proper nouns in NEW words' direct entries, plus
  // existing words that carry a hand-written override (their
  // capitals are deliberate — e.g. JACOBIN "French Revolution").
  let capDirect = 0, capPromoted = 0;
  for (const w of news) {
    if (direct[w]) {
      const cap = capitalizeDef(direct[w].def, collectProperTokens(w));
      if (cap !== direct[w].def) { direct[w] = { ...direct[w], def: cap }; capDirect++; }
    }
  }
  capDirect += capitalizeOverrideWords(direct);
  let resolved = buildResolvedMap(direct);
  // (b2) Rescue uncovered words: pointers to a resolved core, and
  // long glosses shorten() left over 150 chars. POS-fill + capitalize
  // the rescued entries, then rebuild the resolved map.
  const rescued = rescueUncovered(direct, resolved);
  if (rescued.length) {
    console.log('rescued uncovered: ' + rescued.length);
    for (const r of rescued) {
      const e = direct[r.w];
      if (!e.pos) {
        const filled = fillPos(r.w, e, direct, JEFF2);
        if (filled) { direct[r.w] = { ...e, pos: filled.pos }; posByMethod[filled.method] = (posByMethod[filled.method] || 0) + 1; }
      }
      if (news.has(r.w)) {
        const map = new Map([...collectProperTokens(r.w), ...(r.via ? collectProperTokens(r.via) : [])]);
        const cap = capitalizeDef(direct[r.w].def, map);
        if (cap !== direct[r.w].def) direct[r.w] = { ...direct[r.w], def: cap };
      }
    }
    resolved = buildResolvedMap(direct);
  }
  // (c) Stem-resolved new words: capitalize the resolved def (from the
  // word's own candidates + its base's), and promote it to a direct
  // entry so the server chunks + client bundle carry the same text.
  // Old words resolved via the same base keep the base's lowercase
  // def — the capital applies to the new word only.
  for (const w of news) {
    if (direct[w] || !resolved[w] || !resolved[w].via) continue;
    const map = new Map([...collectProperTokens(w), ...collectProperTokens(resolved[w].via)]);
    const cap = capitalizeDef(resolved[w].def, map);
    if (cap !== resolved[w].def) {
      resolved[w] = { ...resolved[w], def: cap };
      direct[w] = { pos: resolved[w].pos, def: cap, src: resolved[w].src };
      capPromoted++;
    }
  }
  console.log('capitalized: direct=' + capDirect + ' stem-promoted=' + capPromoted);
  // (d) Length recut for ALL direct entries (new + existing): the
  // displayed string "(pos) def" must fit in 100 chars. A recut only
  // truncates at a clean clause boundary, so the meaning is unchanged.
  let recutN = 0;
  const recutFail = [];
  const recutSamples = [];
  for (const w of Object.keys(direct)) {
    const e = direct[w];
    const budget = 100 - (e.pos ? e.pos.length + 3 : 0);
    if (e.def.length <= budget) continue;
    const cut = recutDef(e.def, budget);
    if (cut && cut !== e.def) {
      if (recutSamples.length < 10) recutSamples.push(w + ': ' + e.def.length + ' -> ' + cut.length + ' "' + cut + '"');
      direct[w] = { ...e, def: cut };
      recutN++;
    } else {
      recutFail.push(w);
    }
  }
  console.log('length recut: shortened=' + recutN + ' no-clean-cut=' + recutFail.length + (recutFail.length ? ' ' + recutFail.slice(0, 20).join(' ') : ''));
  recutSamples.forEach(s => console.log('  recut sample: ' + s));
  // (e) Sync the resolved map from the (recut) direct map: a direct
  // word takes its own entry; a stem-resolved word takes its base's.
  for (const w of Object.keys(resolved)) {
    const src = resolved[w].via ? direct[resolved[w].via] : direct[w];
    if (src) resolved[w] = { ...resolved[w], def: src.def, pos: src.pos };
  }
  // (f) Final verification IN MEMORY — nothing is written unless every
  // word has a part of speech and fits in 100 chars displayed. The
  // failures go to the hand-list for hand-written overrides; the build
  // exits non-zero so a partial dictionary never ships.
  const handList = [];
  for (const w of allWords()) {
    const e = resolved[w];
    if (!e) { handList.push({ word: w, reason: 'uncovered', def: null, pos: null, raw: firstCandRaw(w) }); continue; }
    if (!e.pos) handList.push({ word: w, reason: 'no-pos', def: e.def, pos: null, raw: firstCandRaw(w) });
    else if (displayedLen(e.pos, e.def) > 100) handList.push({ word: w, reason: 'over-100', def: e.def, pos: e.pos, raw: firstCandRaw(w) });
  }
  const uncovered = allWords().filter(w => !resolved[w]);
  console.log('VERIFY: words=' + allWords().length + ' resolved=' + Object.keys(resolved).length + ' uncovered=' + uncovered.length + ' hand-list=' + handList.length);
  if (handList.length) {
    fs.writeFileSync(path.join(EXP, 'v227-hand-list.json'), JSON.stringify(handList, null, 2));
    console.log('HAND LIST WRITTEN: expanded/v227-hand-list.json (' + handList.length + ' words) — write overrides for these in definition-overrides.json and re-run --build. NOTHING was written to data/ or server.js.');
    process.exit(1);
  }
  const names = writeCuratedChunks(direct);
  // v227: updateServerChunkList is a no-op once server.js is already
  // on curated chunks, but the chunk COUNT grows with 15,153 new
  // words — rewrite the hardcoded chunk list in server.js so the new
  // chunks (k, l, ...) are actually loaded. Without this the words in
  // the extra chunks would have no server-side definition.
  const srvPath = path.join(home, 'server.js');
  let srvText = fs.readFileSync(srvPath, 'utf8');
  const listRe = /for \(const extraFile of \[[^\]]*\]\) loadDefsFile\(extraFile, 'curated'\);/;
  if (!listRe.test(srvText)) { console.error('ERROR: curated chunk list line not found in server.js'); process.exit(1); }
  srvText = srvText.replace(listRe, "for (const extraFile of [" + names.map(n => "'" + n + "'").join(', ') + "]) loadDefsFile(extraFile, 'curated');");
  fs.writeFileSync(srvPath, srvText);
  console.log('server.js chunk list updated to ' + names.length + ' chunks');
  fs.writeFileSync(path.join(EXP, 'curated-current.json'), JSON.stringify(resolved));
  fs.writeFileSync(path.join(EXP, 'still_uncovered-curated.txt'), uncovered.join('\n') + (uncovered.length ? '\n' : ''));
  const lens = Object.values(direct).map(v => v.def.length).sort((a, b) => a - b);
  const pct = (q) => lens[Math.floor(lens.length * q)];
  console.log('BUILD DONE: direct=' + Object.keys(direct).length + ' resolved=' + Object.keys(resolved).length + ' uncovered=' + uncovered.length + ' chunks=' + names.length);
  console.log('length: median ' + pct(0.5) + ' | p90 ' + pct(0.9) + ' | max ' + lens[lens.length - 1] + ' | under75 ' + (100 * lens.filter(l => l < 75).length / lens.length).toFixed(1) + '% | under50 ' + (100 * lens.filter(l => l < 50).length / lens.length).toFixed(1) + '% | over150 ' + lens.filter(l => l > 150).length);
  // New-word coverage report (for the final report).
  let directNew = 0, viaNew = 0;
  const uncoveredNew = [];
  for (const w of news) {
    if (direct[w]) directNew++;
    else if (resolved[w]) viaNew++;
    else uncoveredNew.push(w);
  }
  console.log('NEW WORDS: direct=' + directNew + ' stem-resolved=' + viaNew + ' uncovered=' + uncoveredNew.length + (uncoveredNew.length ? ' ' + uncoveredNew.slice(0, 30).join(' ') : ''));
  const bySrc = {};
  for (const w of news) if (resolved[w]) bySrc[resolved[w].src] = (bySrc[resolved[w].src] || 0) + 1;
  console.log('new-word resolved by source:', JSON.stringify(bySrc));
  console.log('POS+100: posMissingBefore=' + posMissingBefore + ' recut=' + recutN + ' recutFail=' + recutFail.length);
} else {
  console.error('unknown mode: ' + mode); process.exit(1);
}
