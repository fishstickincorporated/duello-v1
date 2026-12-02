// Phase 7 enumeration: all non-base forms of Duello's 2- and 3-letter words
// present in WWF or NWL2023 but missing from Duello's words.txt.
// Approach A: generate plausible inflected forms from each base, check membership.
// Approach B: stem every WWF/NWL word not in Duello (stemCandidates + extended
//   doubled-consonant -ES rule + ZY/ZIE variant rule), check if a stem is a
//   Duello 2-/3-letter word.
// Classification: form type vs base POS (from curated-current.json).
//   plural -S/-ES/-IES of noun -> noun, same def
//   -ED/-D/-ING of verb -> verb, same def
//   -ER/-EST of adjective -> adjective, same def
//   -LY of adjective -> adverb, same def
//   variant -Y/-IE/-IES of noun -> noun, same def
//   mismatch -> AMBIGUOUS (report, leave out)
const fs = require('fs');
const path = require('path');
const ROOT = path.join(__dirname, '..');

const words = new Set(fs.readFileSync(path.join(ROOT, 'data/words.txt'), 'utf8').split('\n').filter(Boolean));
const cur = JSON.parse(fs.readFileSync(path.join(__dirname, 'curated-current.json'), 'utf8'));
const bases2 = [...words].filter(w => w.length === 2).sort();
const bases3 = [...words].filter(w => w.length === 3).sort();
const bases = new Set([...bases2, ...bases3]);
console.log('Duello 2-letter:', bases2.length, '| 3-letter:', bases3.length);

// WWF (2-10 letters)
const wwf = new Set(fs.readFileSync(path.join(__dirname, 'wwf-words.txt'), 'utf8').split('\n').filter(w => w && w.length >= 2 && w.length <= 10));
// NWL2023 (2-10 letters, first token of each line)
const nwl = new Set();
for (const line of fs.readFileSync(path.join(__dirname, 'NWL2023.txt'), 'utf8').split('\n')) {
  const w = line.split(' ')[0];
  if (w && w.length >= 2 && w.length <= 10) nwl.add(w);
}
console.log('WWF 2-10:', wwf.size, '| NWL2023 2-10:', nwl.size);
const src = new Map(); // word -> 'WWF' | 'NWL' | 'both'
for (const w of wwf) src.set(w, 'WWF');
for (const w of nwl) src.set(w, src.has(w) ? 'both' : 'NWL');
const inEither = new Set([...wwf, ...nwl]);
const notInDuello = [...inEither].filter(w => !words.has(w));
console.log('WWF/NWL words NOT in Duello:', notInDuello.length);

// --- stem machinery: server.js stemCandidates + extensions ---
const srv = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
const sIdx = srv.indexOf('function stemCandidates');
const eIdx = srv.indexOf('\n}\n', sIdx) + 3;
eval(srv.slice(sIdx, eIdx));
function stemCandidatesExt(w) {
  const out = [...stemCandidates(w)];
  const push = (c) => { if (c && c.length >= 2 && !out.includes(c)) out.push(c); };
  // doubled consonant before -ES: LEZZES -> LEZ (strip ES, de-double)
  if (w.endsWith('ES') && w.length > 4) {
    const b = w.slice(0, -2);
    if (b.length >= 3 && b[b.length - 1] === b[b.length - 2]) push(b.slice(0, -1));
  }
  // variant spellings: LEZZY -> LEZ, LEZZIE -> LEZ
  if (w.endsWith('ZY') && w.length >= 4) push(w.slice(0, -2));
  if (w.endsWith('ZIE') && w.length >= 5) push(w.slice(0, -3));
  // generic doubled-final + Y/IE: e.g. TOMMY -> TOM (strip MY? no — TOMMY = TOM+MY)
  // handled by generation instead.
  return out;
}

// --- Approach A: generate forms from bases ---
const gen = new Map(); // form -> {base, formType}
function addGen(form, base, type) {
  if (form.length > 10 || form.length < 2) return;
  if (!inEither.has(form) || words.has(form)) return;
  if (!gen.has(form)) gen.set(form, { base, type });
  else if (gen.get(form).base !== base) gen.get(form).multi = true;
}
for (const b of bases) {
  const last = b[b.length - 1];
  const endsE = b.endsWith('E');
  const endsY = b.endsWith('Y');
  const vowelLast = /[AEIOU]/.test(last);
  addGen(b + 'S', b, 'plural-S');
  addGen(b + 'ES', b, 'plural-ES');
  if (endsY) { addGen(b.slice(0, -1) + 'IES', b, 'plural-IES'); addGen(b.slice(0, -1) + 'IER', b, 'comparative-IER'); addGen(b.slice(0, -1) + 'IEST', b, 'superlative-IEST'); }
  addGen(b + 'ED', b, 'past-ED');
  if (endsE) addGen(b + 'D', b, 'past-D');
  addGen(b + 'ING', b, 'ing');
  addGen(b + 'ER', b, 'comparative-ER');
  addGen(b + 'EST', b, 'superlative-EST');
  addGen(b + 'LY', b, 'adverb-LY');
  // doubled consonant (single vowel + single consonant ending, or any CVC-ish base)
  if (!vowelLast && b.length >= 2) {
    addGen(b + last + 'ED', b, 'past-ED-doubled');
    addGen(b + last + 'ING', b, 'ing-doubled');
    addGen(b + last + 'ER', b, 'comparative-ER-doubled');
    addGen(b + last + 'EST', b, 'superlative-EST-doubled');
    addGen(b + last + 'ES', b, 'plural-ES-doubled');
    addGen(b + last + 'Y', b, 'variant-Y-doubled');
    addGen(b + last + 'IE', b, 'variant-IE-doubled');
    addGen(b + last + 'IES', b, 'variant-IES-doubled');
  }
  // derivational (flagged separately, not inflectional)
  addGen(b + 'NESS', b, 'deriv-NESS');
  addGen(b + 'MENT', b, 'deriv-MENT');
  addGen(b + 'Y', b, 'deriv-Y');
  addGen(b + 'IST', b, 'deriv-IST');
  addGen(b + 'ISM', b, 'deriv-ISM');
  if (b.endsWith('A')) addGen(b + 'E', b, 'latin-AE');
}
console.log('Approach A generated candidates:', gen.size);

// --- Approach B: stem every not-in-Duello word ---
const stemHits = new Map(); // form -> [stems that are Duello 2/3-letter bases]
for (const w of notInDuello) {
  const cands = stemCandidatesExt(w);
  const hits = cands.filter(c => bases.has(c));
  if (hits.length) stemHits.set(w, hits);
}
console.log('Approach B stem hits:', stemHits.size);

// --- Union + classification ---
const all = new Map(); // form -> {base, type, via}
for (const [f, g] of gen) all.set(f, { base: g.base, type: g.type, via: 'A' });
for (const [f, hits] of stemHits) {
  if (!all.has(f)) all.set(f, { base: hits[0], type: 'stem:' + hits.join(','), via: 'B' });
  else all.get(f).via += '+B';
}
console.log('Union candidates:', all.size);

// classify each candidate
function classify(form, base, type) {
  const bpos = cur[base] ? cur[base].pos : '(no def)';
  const bdef = cur[base] ? cur[base].def : '';
  const t = type;
  const isPlural = /plural/.test(t) || t.startsWith('variant');
  const isPast = /past/.test(t);
  const isIng = t === 'ing' || t === 'ing-doubled';
  const isComp = /comparative/.test(t);
  const isSuper = /superlative/.test(t);
  const isAdv = t === 'adverb-LY';
  const isDeriv = t.startsWith('deriv') || t === 'latin-AE';
  let verdict, newPos;
  if (isDeriv) { verdict = 'DERIVATIONAL (not inflectional — flag, do not add)'; newPos = null; }
  else if (isPlural) {
    if (bpos === 'noun') { verdict = 'ADD'; newPos = 'noun'; }
    else { verdict = 'AMBIGUOUS: plural form of non-noun base'; newPos = null; }
  } else if (isPast || isIng) {
    if (bpos === 'verb') { verdict = 'ADD'; newPos = 'verb'; }
    else { verdict = 'AMBIGUOUS: verb form of non-verb base'; newPos = null; }
  } else if (isComp || isSuper) {
    if (bpos === 'adjective') { verdict = 'ADD'; newPos = 'adjective'; }
    else { verdict = 'AMBIGUOUS: comparative/superlative of non-adjective base'; newPos = null; }
  } else if (isAdv) {
    if (bpos === 'adjective') { verdict = 'ADD'; newPos = 'adverb'; }
    else { verdict = 'AMBIGUOUS: -LY adverb of non-adjective base'; newPos = null; }
  } else if (t.startsWith('stem:')) {
    verdict = 'STEM-ONLY (needs manual form-type call)';
    newPos = null;
  } else { verdict = 'UNKNOWN TYPE ' + t; newPos = null; }
  return { base, type, bpos, bdef, verdict, newPos, src: src.get(form) || '?' };
}

const rows = [...all.entries()].map(([f, g]) => ({ form: f, ...g, ...classify(f, g.base, g.type) }));
rows.sort((a, b) => a.form.localeCompare(b.form));
const add = rows.filter(r => r.verdict === 'ADD');
const amb = rows.filter(r => r.verdict.startsWith('AMBIGUOUS'));
const deriv = rows.filter(r => r.verdict.startsWith('DERIVATIONAL'));
const stemOnly = rows.filter(r => r.verdict.startsWith('STEM-ONLY'));
console.log('\n=== ADD (' + add.length + ') ===');
for (const r of add) console.log(r.form, '<-', r.base, '(' + r.bpos + ')', r.type, '[' + r.src + ']', '=>', r.newPos, '| base def:', JSON.stringify(r.bdef));
console.log('\n=== AMBIGUOUS (' + amb.length + ') ===');
for (const r of amb) console.log(r.form, '<-', r.base, '(' + r.bpos + ')', r.type, '[' + r.src + ']', '|', r.verdict, '| base def:', JSON.stringify(r.bdef));
console.log('\n=== DERIVATIONAL (' + deriv.length + ') ===');
for (const r of deriv) console.log(r.form, '<-', r.base, '(' + r.bpos + ')', r.type, '[' + r.src + ']');
console.log('\n=== STEM-ONLY (' + stemOnly.length + ') ===');
for (const r of stemOnly) console.log(r.form, '<-', r.base, '(' + r.bpos + ')', r.type, '[' + r.src + ']', '| base def:', JSON.stringify(r.bdef));
fs.writeFileSync(path.join(__dirname, 'phase7-candidates.json'), JSON.stringify({ add, amb, deriv, stemOnly }, null, 2));
console.log('\nWrote expanded/phase7-candidates.json');
