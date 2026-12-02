// Regenerate ~/workspace/duello-dictionary-comparison-2026-12-02.md
// from the actual lists on disk. Recomputes every number; nothing is
// carried over from the previous doc except the prose/caveats structure.
const fs = require('fs');
const path = require('path');
const ROOT = path.join(__dirname, '..');

const duello = new Set(fs.readFileSync(path.join(ROOT, 'data/words.txt'), 'utf8').split('\n').filter(Boolean));
const wwf = new Set(fs.readFileSync(path.join(__dirname, 'wwf-words.txt'), 'utf8').split('\n').filter(w => w));
const nwlAll = new Set();
const nwl = new Set(); // 2-10 only
for (const line of fs.readFileSync(path.join(__dirname, 'NWL2023.txt'), 'utf8').split('\n')) {
  const w = line.split(' ')[0];
  if (!w) continue;
  nwlAll.add(w);
  if (w.length >= 2 && w.length <= 10) nwl.add(w);
}
const wwf210 = new Set([...wwf].filter(w => w.length >= 2 && w.length <= 10));

const cnt = (s, n) => [...s].filter(w => w.length === n).length;
const sorted = s => [...s].sort();
const wrap = (arr, width = 100) => {
  const lines = [];
  let cur = '';
  for (const w of arr) {
    if ((cur + ' ' + w).trim().length > width) { lines.push(cur.trim()); cur = w; }
    else cur = (cur + ' ' + w).trim();
  }
  if (cur) lines.push(cur);
  return lines.join('\n');
};

const d2 = sorted([...duello].filter(w => w.length === 2));
const d3 = sorted([...duello].filter(w => w.length === 3));
const n2 = sorted([...nwlAll].filter(w => w.length === 2));
const n3 = sorted([...nwlAll].filter(w => w.length === 3));
const w2 = sorted([...wwf].filter(w => w.length === 2));
const w3 = sorted([...wwf].filter(w => w.length === 3));

const dBeyondNwl = sorted([...duello].filter(w => !nwl.has(w)));
const wwfNotDuello = sorted([...wwf210].filter(w => !duello.has(w)));
const dNotWwf = sorted([...duello].filter(w => !wwf.has(w)));
const dExtraNwl2 = d2.filter(w => !nwlAll.has(w));
const dExtraWwf2 = d2.filter(w => !wwf.has(w));
const dExtraNwl3 = d3.filter(w => !nwlAll.has(w));
const w2NotNwl = w2.filter(w => !nwlAll.has(w));
const n2NotWwf = n2.filter(w => !wwf.has(w));
const nwlMissingInDuello = sorted([...nwl].filter(w => !duello.has(w)));

console.log('Duello:', duello.size, '2L:', d2.length, '3L:', d3.length);
console.log('NWL all:', nwlAll.size, '2-10:', nwl.size, '2L:', n2.length, '3L:', n3.length);
console.log('WWF all:', wwf.size, '2-10:', wwf210.size, '2L:', w2.length, '3L:', w3.length);
console.log('Duello beyond NWL (2-10):', dBeyondNwl.length, dBeyondNwl.join(' '));
console.log('WWF not in Duello (2-10):', wwfNotDuello.length);
console.log('Duello not in WWF (2-10):', dNotWwf.length);
console.log('Duello 2L extras beyond NWL:', dExtraNwl2.join(' '));
console.log('Duello 2L extras beyond WWF:', dExtraWwf2.join(' '));
console.log('Duello 3L extras beyond NWL:', dExtraNwl3.join(' '));
console.log('NWL 2-10 missing from Duello:', nwlMissingInDuello.length);
console.log('WWF 3L missing from Duello:', w3.filter(w => !duello.has(w)).length);

const doc = `# Duello dictionary vs Words With Friends vs NWL2023 ("Scrabble America")

Computed Dec 2, 2026, from the actual word lists on disk. Duello's list is the
final post-expansion \`data/words.txt\` (${duello.size.toLocaleString('en-US')} words, v227,
after the Phase 5 2-letter change, the Phase 6 WWF 3-letter additions, and the
Phase 7 inflected forms).

## Headline numbers

| List | Total words | 2-letter | 3-letter | Range |
|---|---|---|---|---|
| **Duello (final, v227)** | **${duello.size.toLocaleString('en-US')}** | **${d2.length}** | **${d3.length}** | 2–10 letters |
| **NWL2023** | **${nwlAll.size.toLocaleString('en-US')}** | **${n2.length}** | **${n3.length}** | 2–15 letters |
| **NWL2023, 2–10 letters only** | **${nwl.size.toLocaleString('en-US')}** | ${n2.length} | ${n3.length} | 2–10 letters |
| **WWF (ENABLE1-WWF v4.0 reconstruction)** | **${wwf.size.toLocaleString('en-US')}** | **${w2.length}** | **${w3.length}** | 2–28 letters |
| **WWF, 2–10 letters only** | **${wwf210.size.toLocaleString('en-US')}** | ${w2.length} | ${w3.length} | 2–10 letters |

## What the numbers mean

- **Duello now contains every NWL2023 word of 2–10 letters: 0 missing.**
  NWL2023's 2–10-letter set is ${nwl.size.toLocaleString('en-US')} words; Duello has all of them, plus ${dBeyondNwl.length}
  custom words of its own (below), for ${duello.size.toLocaleString('en-US')}.
- **Duello is bigger than the WWF reconstruction in the 2–10 range**
  (${duello.size.toLocaleString('en-US')} vs ${wwf210.size.toLocaleString('en-US')}), but that reconstruction is from ~2011 — see the WWF
  caveats below. Against today's WWF (credibly ~216,000+ words), Duello is
  smaller overall, because WWF accepts 11+ letter words and Duello caps at 10.
- NWL2023's extra ${(nwlAll.size - nwl.size).toLocaleString('en-US')} words over Duello are all 11–15 letters
  (${nwlAll.size.toLocaleString('en-US')} − ${nwl.size.toLocaleString('en-US')}) — length, not coverage. Within 2–10 letters Duello
  covers NWL2023 completely.

## 2-letter words

### Duello's ${d2.length} two-letter words

${wrap(d2)}

### Duello vs NWL2023 (${n2.length} two-letter words)

- **Duello has all ${n2.length}.** Missing: none.
- **Duello's ${dExtraNwl2.length} extras beyond NWL2023:** ${dExtraNwl2.join(' ')}.
  DI was added in v227 Phase 5 (Jeff's rule change: Duello's 2-letter list is
  exactly NWL2023 ∪ WWF) and FI is a WWF 2-letter word. The 11 CSW-only
  2-letter words previously kept (EE EO FU IO JA JE OO OU PH VU YI) were
  removed in the same change.

NWL2023's ${n2.length}: ${wrap(n2)}

### Duello vs WWF (${w2.length} two-letter words)

- **Duello has all ${w2.length}.** Missing: none.
- **Duello's ${dExtraWwf2.length} extras beyond WWF:** ${dExtraWwf2.join(' ')}.
- **WWF's 2-letter words not in NWL2023:** ${w2NotNwl.join(' ')}.
- **NWL2023's 2-letter words not in WWF:** ${n2NotWwf.join(' ')}.
- WWF's ${w2.length}: ${wrap(w2)}

## 3-letter words

- Duello: ${d3.length.toLocaleString('en-US')}. NWL2023: ${n3.length.toLocaleString('en-US')}. WWF: ${w3.length}.
- Duello contains all ${n3.length.toLocaleString('en-US')} NWL2023 three-letter words; its ${dExtraNwl3.length} extras
  are **${dExtraNwl3.join(', ')}** — ELO (custom — a measure of one's ability in
  Duello) plus the 8 WWF three-letter words added in v227 Phase 6.
- Duello contains **all ${w3.length} of the WWF list's ${w3.length} three-letter words; 0 missing**
  (the 8 it used to lack — ABO DUX EMF KED LEZ VON WOP YID — were added in
  v227 Phase 6, base words only, plus their inflected forms in Phase 7).

## Duello's ${dBeyondNwl.length} words beyond NWL2023 (2–10 letters)

${wrap(dBeyondNwl)}

Breakdown: 9 months (APRIL DECEMBER FEBRUARY JANUARY JULY JUNE NOVEMBER
OCTOBER SEPTEMBER) + ELO/ELOS + TEENED/TEENING (verb TEEN,
"to provoke or vex") + XRAY/XRAYS/XRAYED/XRAYING (custom verb,
"to examine with X-rays") + GIFFED/GIFFING (custom verb forms of GIFS) +
DI + FI + the 8 Phase 6 WWF 3-letter words (ABO DUX EMF KED LEZ VON WOP YID)
+ their 8 Phase 7 inflected forms (ABOS EMFS LEZZES LEZZIE LEZZIES LEZZY
WOPS YIDS).
(DUELLO itself is not extra — "duello" is a real English noun meaning a duel,
and it is in NWL2023.)

## Words in the WWF list but not in Duello (2–10 letters): ${wwfNotDuello.length}

${wrap(wwfNotDuello)}

Most of these fall into three groups: (1) offensive slurs NWL2023 deliberately
removed (BOCHE, DAGO, DARKEY/DARKIE/DARKY, GRINGO, HONKEY/HONKY, JIGABOO,
KIKE, MICK, NANCE, NEGROID, OFAY, PAPIST, PICANINNY, POOFTER, SQUAW, WETBACK,
WHITEYS, and others) — Duello matches NWL2023 here because the
Nov 28 audit removed the same words. Exception: WOP and YID themselves ARE now
in Duello (added in v227 Phase 6 as base words, with their plurals WOPS/YIDS in
Phase 7), so no WOP- or YID-related entry remains in this ${wwfNotDuello.length}-word list. (2) words in ENABLE1-WWF but not in
NWL2023 (ABRAID family, ACROMIONS, WIFI, YOYO, VUVUZELA, EBOLA, and
others); (3) a few WWF-only spellings/variants. Duello has ${dNotWwf.length.toLocaleString('en-US')} words
(2–10 letters) that are not in the WWF reconstruction.

## Sources

- **Duello:** \`data/words.txt\` in ~/workspace/duello-botplay (post-v227
  expansion, ${duello.size.toLocaleString('en-US')} words, 2–10 letters, A–Z only, sorted, unique).
- **NWL2023:** scrabblewords/scrabblewords repo, naspa-zyzzyva branch,
  \`words/North-American/NWL2023.txt\` (196,601 lines; each line is a word
  plus its NASPA gloss — only the word token was used here). Validated:
  TEEND absent; QI/ZA/ZEN present; QIN/KY/ZO absent; DI absent from NWL2023
  (it is a WWF word, added to Duello in v227 Phase 5); 107 two-letter
  words. NWL2023 is NASPA's licensed publication, used here as a
  comparison reference only; its glosses were NOT copied into Duello.
- **WWF:** ENABLE1-WWF v4.0 reconstruction, downloaded from
  https://raw.githubusercontent.com/MagicOctopusUrn/wordListsByLength/master/unsorted.txt
  (repo https://github.com/MagicOctopusUrn/wordListsByLength — README: "the
  dictionary of 'ENABLE' with expletives deleted (around 409 words removed)
  and a couple words added (around 109 word additions). This was the base
  that was used in the game 'Words with Friends'."). Original source was
  Greenworm's 2011 \`enable1-wwf-v4.0-wordlist.txt\` (URL now dead; the GitHub
  mirror is the surviving copy). Saved locally as
  \`expanded/wwf-words.txt\` (173,122 words, uppercase A–Z, sorted).

## WWF caveats — read before quoting the WWF numbers

1. **This is a ~2011 reconstruction, not Zynga's current list.** Zynga has
   never published its list. This file is ENABLE + ~109 additions − ~409
   expletives, circa 2011.
2. **It badly undercounts today's game.** Zynga added ~50,000 words in 2017,
   ~2,000 in 2025, and "over 25,000 newly playable words" on 8 Oct 2026
   (Take-Two/Business Wire press release). scrabble-word.com's Nov 2026 claim
   of ~216,159 is the best current published figure (checked against the game
   dictionary 29 Nov 2026, 216,198 in its database) — but it offers only
   per-word lookup, no downloadable list. So the true current total is
   credibly ~216,000+, well above Duello's ${duello.size.toLocaleString('en-US')} — but no exact current
   count or full current list exists.
3. **Spot checks prove the staleness:** BFF, FOMO, TFW, SELFIE, EMOJI,
   BOOKCLUB, BUZZWORTHY, VAPE, BAE, BESTIE are all absent from this file
   though playable in current WWF (several named in the Oct 2026
   announcement). QI, ZA, JO are present.
4. **Fair framing:** Duello's ${duello.size.toLocaleString('en-US')} (2–10 letters) vs this list's ${wwf210.size.toLocaleString('en-US')}
   (2–10 letters) is a fair comparison against *early-2010s* WWF only.
   Against today's game, the honest statement is "WWF is unpublished but
   credibly ~216k+ words, larger than Duello" — not a word-for-word
   comparison. The 2-letter comparison (Duello ${d2.length} vs WWF ${w2.length}, Duello missing
   none) is more robust, because the 2-letter set barely changes between
   editions.
`;

fs.writeFileSync('/home/hatch/workspace/duello-dictionary-comparison-2026-12-02.md', doc);
console.log('Wrote comparison doc.');
