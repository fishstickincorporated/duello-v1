// Duello bot-play slice — Postgres, no login.
// Bot play only. No friends, no profile, no leaderboards in this slice.
// Run: DATABASE_URL=postgres://... node server.js  (PORT env, default 3000)
// Data: data/words.txt, data/definitions.json (dictionary files, still required)
//       Postgres, via DATABASE_URL only. There is NO SQLite fallback in this
//       slice, so a test run actually proves Postgres works. If DATABASE_URL
//       is missing the server exits at startup with a clear error.
// Auth: real email/password accounts (POST /api/signup, POST /api/signin,
// POST /api/signout, GET /api/me). Passwords are salted scrypt hashes in
// Postgres; sessions are random tokens in the sessions table, stored by
// the client in localStorage under 'duello_token'. Sign-in is required
// before entering the app: the client shows the auth screen when there
// is no valid session. Guests are not an option at all: POST /api/guest
// was removed Nov 2, 2026, and a session issued to a guest before that
// authenticates nothing anymore — loading the app with one shows the
// auth screen, and signing up from there creates a brand-new account,
// leaving the guest row orphaned and inert. No OAuth yet — Google/Apple
// sign-in is a separate integration.
// Signup is email-verified in three steps: (1) POST /api/auth/request-code
// emails a 6-digit code, (2) POST /api/auth/verify-code checks it and
// returns a verified token, (3) POST /api/signup requires that token and
// creates the account. Codes are scrypt hashes in the verification_codes
// table, expire after 10 minutes, allow 5 wrong guesses, and a new request
// replaces the old code (60-second cooldown per email). Sending uses
// Resend (api.resend.com) with RESEND_API_KEY from the environment and the
// verified domain duellogame.com; without the key, request-code fails
// cleanly and the rest of the app keeps running.
// Password reset reuses the same code machinery with a separate
// password_reset_codes table: (1) POST /api/auth/request-reset,
// (2) POST /api/auth/verify-reset-code, (3) POST /api/auth/reset-password.
// Reset responses never reveal whether an address has an account: the
// request endpoint always reports success for a well-formed email, and
// every verify failure uses the same message. A successful reset changes
// the password and deletes every session for that user.
'use strict';
const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { Pool } = require('pg');
if (!process.env.DATABASE_URL) {
  console.error('DATABASE_URL is required: set it to a Postgres connection string, e.g. postgres://user:pass@localhost:5432/duello_botplay_test');
  process.exit(1);
}
const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  // Render Postgres external URLs require SSL; local Postgres does not.
  ssl: process.env.NODE_ENV === 'production' ? { rejectUnauthorized: false } : false,
});

// v193 safety net: an idle client erroring (a dropped Postgres
// connection) used to be an uncaught 'error' on the pool and killed
// the process; log it and keep serving — the next query opens a
// fresh client. And a last-resort guard for anything else uncaught:
// log the stack, then exit for uncaughtException (the process is in
// an unknown state — never swallow it), log only for an unhandled
// rejection.
pool.on('error', (err) => { console.error('Postgres pool error (idle client):', err && err.message); });
process.on('uncaughtException', (err) => { console.error('Uncaught exception:', err && err.stack || err); process.exit(1); });
process.on('unhandledRejection', (reason) => { console.error('Unhandled rejection:', reason && reason.stack || reason); });

const PORT = parseInt(process.env.PORT || '3000', 10);
const ROOT = __dirname;
// Usernames a real account may never take (v126, v133): the bot handles.
// 'fishstick' is the Fishstick bot's handle — it shows as @fishstick
// in Game History, so no player may register or rename to it.
// 'doppelganger' is the Doppelgänger bot's handle — it shows as
// @doppelganger in Game History. 'competitivebot' stays reserved too,
// so nobody can squat the old bot name.
const RESERVED_USERNAMES = new Set(['fishstick', 'competitivebot', 'doppelganger']);
// Username profanity block (Jeff, Dec 9, 2026): a username must not
// contain a swear or slur. Silent by design — a blocked name gets
// the exact same 'That username is taken.' response as a taken name,
// so it is indistinguishable from one. Source list: the 152-word
// Category A censored set (~/workspace/duello-censored-words.txt).
const USERNAME_BLOCK_WORDS = new Set([
  'arse', 'arsehole', 'arseholes', 'arses', 'ass', 'asses', 'asshat', 'asshats',
  'asshole', 'assholes', 'asswipe', 'asswipes', 'badass', 'badasses', 'bastard', 'bastardise',
  'bastardize', 'bastards', 'bastardy', 'bitch', 'bitched', 'bitches', 'bitchier', 'bitchiest',
  'bitchiness', 'bitching', 'bitchy', 'bollocking', 'bollocks', 'bullshit', 'bullshits', 'chink',
  'chinks', 'chinky', 'cock', 'cockblock', 'cockblocks', 'cocked', 'cocking', 'cocks',
  'cocksucker', 'cunt', 'cunts', 'dago', 'dagos', 'dick', 'dicked', 'dickhead',
  'dickheads', 'dicking', 'dicks', 'dipshit', 'dipshits', 'dumbass', 'dumbasses', 'dyke',
  'dykes', 'fag', 'faggot', 'faggots', 'fagot', 'fagots', 'fags', 'fuck',
  'fucked', 'fucker', 'fuckers', 'fuckface', 'fuckfaces', 'fuckhead', 'fuckheads', 'fucking',
  'fuckoff', 'fucks', 'fuckup', 'fuckups', 'fuckwit', 'fuckwits', 'gook', 'gooks',
  'horseshit', 'jap', 'japs', 'kaffir', 'kaffirs', 'kike', 'kikes', 'knob',
  'knobs', 'nigga', 'niggas', 'nigger', 'niggers', 'outbitch', 'outbitched', 'outbitches',
  'piss', 'pissant', 'pissants', 'pissed', 'pisser', 'pissers', 'pisses', 'pissing',
  'prick', 'pricked', 'pricking', 'pricks', 'pussies', 'pussy', 'shit', 'shitbag',
  'shitbags', 'shitfaced', 'shithead', 'shitheads', 'shithole', 'shitholes', 'shitload', 'shitloads',
  'shits', 'shitstorm', 'shitstorms', 'shitted', 'shittier', 'shittiest', 'shitting', 'shitty',
  'slut', 'sluts', 'sluttier', 'sluttiest', 'sluttish', 'slutty', 'spic', 'spics',
  'twat', 'twats', 'wank', 'wanked', 'wanker', 'wankers', 'wanking', 'wanks',
  'wetback', 'wetbacks', 'whore', 'whored', 'whorehouse', 'whores', 'whoring', 'whorish',
  // Sexual/anatomical terms (Jeff, Dec 10, 2026): same silent block
  // as slurs — generic 'That username is taken.' only. NOT added to
  // the dictionary masking list (BOOB/TIT are mild in-game by Jeff's
  // Dec 4, 2026 call); this block is username-only.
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
// Short roots collide with innocent words (ASS in CLASSIC and
// TYLERBASS, COCK in COCKTAIL/PEACOCK, DICK in DICKENS, JAP in
// JAPAN, SPIC in SPICE, KNOB in DOORKNOB, ARSE in ARSENAL, PUSSY
// in PUSSYCAT, CUM in DOCUMENT/CUCUMBER/ACCUMULATE, ANAL in
// ANALYSIS/ANALYST/CANAL/BANAL), so they only block as a whole
// token, never as a substring. Longer words are safe to match as
// substrings. Impersonation names (DUELLO, ADMIN, SUPPORT,
// OFFICIAL) are also token-only by design, so fans and ordinary
// words pass (DUELLOFAN, SUPPORTER, UNOFFICIAL, ADMINISTRATOR).
// MODERATOR stays substring — no innocent use.
const USERNAME_BLOCK_COLLISION_ROOTS = ['ass', 'cock', 'dick', 'jap', 'spic', 'knob', 'arse', 'pussy', 'cum', 'anal', 'duello', 'admin', 'support', 'official', 'bets', 'poon', 'balls'];
// 'assault' contains the 'ass' root, so the filter below would
// make it token-only — but it is a violence word, not an 'ass'
// word, so it stays substring-blocked via this override.
const USERNAME_BLOCK_SUBSTRING_OVERRIDES = ['assault', 'bbc', 'bbw', 'fag', 'kkk', 'wop', 'xxx', 'yid'];
const USERNAME_BLOCK_SUBSTRINGS = [...USERNAME_BLOCK_WORDS].filter(w => w.length >= 4 && !USERNAME_BLOCK_COLLISION_ROOTS.some(r => w.includes(r))).concat(USERNAME_BLOCK_SUBSTRING_OVERRIDES);
// Confidently innocent words that happen to contain a blocked
// substring (SHITAKE, PRICKLY, PACHINKO, PEDAGOGY, SALTWATER,
// SMARTWATCH, SWANK, MISHIT, PENINSULA/PENINSULAR for PENIS,
// JANUS/URANUS for ANUS, BREASTSTROKE for BREAST, GRAPE/SCRAPE/
// DRAPE for RAPE, PEDOMETER for PEDO, SEAWEED for WEED,
// METHOD/METHANE/AMETHYST for METH, HEROINE for HEROIN,
// CRACKER/CRACKLE for CRACK, DENUDE for NUDE, ...). Narrow by
// design: anything ambiguous stays blocked.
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
    if (USERNAME_BLOCK_WORDS.has(t)) return true;
    if (USERNAME_INNOCENT_WORDS.has(t)) return false;
    for (const w of USERNAME_BLOCK_SUBSTRINGS) if (t.includes(w)) return true;
    return false;
  };
  for (const t of tokens) if (check(t)) return true;
  // Separator evasions (FU_CK, A_S_S): squeeze the whole name and
  // check that too. TYLERBASS/CLASSIC still pass — ASS is token-only.
  const squeezed = s.replace(/[^a-z]/g, '');
  if (squeezed && tokens.indexOf(squeezed) === -1 && check(squeezed)) return true;
  return false;
}

const DATA_DIR = path.join(ROOT, 'data');
fs.mkdirSync(DATA_DIR, { recursive: true });

// ---------- Dictionary ----------
const WORDS = new Set();
for (const line of fs.readFileSync(path.join(DATA_DIR, 'words.txt'), 'utf8').split('\n')) {
  const w = line.trim().toUpperCase();
  if (w) WORDS.add(w);
}
// v295 (Jeff, Dec 14, 2026 — standing rule): the current
// dictionary's 2/3-letter sets, computed once at startup. The
// profile response carries them so the client can filter its
// local-only words against the CURRENT dictionary instead of the
// possibly-stale one bundled on the device (an old build's stale
// dictionary must not change the counts).
const DICT_TWO_LETTER = [...WORDS].filter((w) => w.length === 2).sort();
const DICT_THREE_LETTER = [...WORDS].filter((w) => w.length === 3).sort();
let DEFS = {};
// Which file each bundled definition came from. v118: every bundled
// entry is curated (src 'curated') — one short, most-common-sense
// definition per word, picked at build time by
// expanded/build-curated-dictionary.js from every source (WordNet,
// Webster's 1913, Wiktionary, dictionaryapi.dev). The old base file
// and extras a-g stay on disk as raw material but are not loaded.
const DEFS_SRC = {};
function loadDefsFile(file, src) {
  try {
    const chunk = JSON.parse(fs.readFileSync(path.join(DATA_DIR, file), 'utf8'));
    for (const w of Object.keys(chunk)) { DEFS[w] = chunk[w]; DEFS_SRC[w] = src; }
  } catch (e) { /* chunk absent, ignore */ }
}
// Curated dictionary (v118): one short, most-common-sense definition
// per word, built by expanded/build-curated-dictionary.js. The curated
// chunks are the ONLY bundled source now — the old base file and
// extras a-g stay on disk as raw material but are not loaded, so a
// rejected gloss (a rare sense, a pointer, a proper name) can never
// resurface through the base file.
try { DEFS = {}; } catch (e) { DEFS = {}; }
for (const extraFile of ['definitions-curated-a.json', 'definitions-curated-b.json', 'definitions-curated-c.json', 'definitions-curated-d.json', 'definitions-curated-e.json', 'definitions-curated-f.json', 'definitions-curated-g.json', 'definitions-curated-h.json', 'definitions-curated-i.json', 'definitions-curated-j.json', 'definitions-curated-k.json']) loadDefsFile(extraFile, 'curated');

// ---------- Daily Puzzle optimals (v242) ----------
// Average puzzle score is a PERCENT (best / that day's optimal),
// but best_score stores raw POINTS — averaging the points and
// displaying them as a % read Jeff's ~40pt average as "40.0%"
// (Jeff, Dec 4, 2026). Load each date's optimalScore from
// public/daily-puzzles.json at startup so profileStatsFor can turn
// a best_score into a %. Defensive: a missing/unreadable file just
// means no date has a known optimal, and those solves are skipped
// from the average rather than crashing the server.
const PUZZLE_OPTIMAL = new Map();
try {
  const puzzles = JSON.parse(fs.readFileSync(path.join(ROOT, 'public', 'daily-puzzles.json'), 'utf8'));
  for (const [date, entry] of Object.entries(puzzles || {})) {
    const opt = entry && entry.optimalScore;
    if (typeof opt === 'number' && opt > 0) PUZZLE_OPTIMAL.set(String(date), opt);
  }
} catch (e) { /* no puzzle optimals — averages skip those dates */ }

// v334 (Jeff, Dec 21, 2026): the same startup load for Puzzle
// Quest — each quest key's optimalScore from public/quest-puzzles.json,
// so GET /api/quest can list a key as `solved` only when its best
// score reaches the optimal (100%). A partial play used to list the
// key as solved (every row counted), and the client's sync merge
// then unlocked the next node. Same defensive shape as
// PUZZLE_OPTIMAL: a missing/unreadable file just means no key has
// a known optimal, and no key lists as solved.
const QUEST_OPTIMAL = new Map();
try {
  const qpuzzles = JSON.parse(fs.readFileSync(path.join(ROOT, 'public', 'quest-puzzles.json'), 'utf8'));
  for (const [key, entry] of Object.entries(qpuzzles || {})) {
    const opt = entry && entry.optimalScore;
    if (typeof opt === 'number' && opt > 0) QUEST_OPTIMAL.set(String(key), opt);
  }
} catch (e) { /* no quest optimals — no key lists as solved */ }

// ---------- Shared engine (public/engine.js) ----------
// The pure game logic (solver, validation, scoring, pickers, rack
// dealing, Elo, stats) lives in one file both Node and the browser
// load, so the server and the client can never disagree about the
// rules. WORDS is loaded here (fs) and injected; the client passes
// its fetched set to the same createEngine.
const engine = require(path.join(__dirname, 'public', 'engine.js')).createEngine(WORDS);
const {
  makePremiums, emptyBoard, boardIsEmpty,
  validatePlay, findMoves,
  pickPersonaMove, pickPersonaEasyMove, personaThinkMs, personaThinkMsForMove, pickCompetitiveMove,
  drawRack, refillRack, eloDelta, gameStatsPayload,
} = engine;

// ---------- Database (Postgres) ----------
async function initDb() {
  const schema = fs.readFileSync(path.join(ROOT, 'db', 'postgres-schema.sql'), 'utf8');
  await pool.query(schema);
  // photo_data is used by publicUser if present; the base schema does not
  // define it, so add it idempotently for later slices. It is not used by
  // bot play itself.
  await pool.query('ALTER TABLE users ADD COLUMN IF NOT EXISTS photo_data TEXT');
  // Duello Pro tier (v147): a real account flag, default Free.
  await pool.query('ALTER TABLE users ADD COLUMN IF NOT EXISTS pro BOOLEAN NOT NULL DEFAULT FALSE');
  // Daily Puzzle solved move (v153): the placements of the winning
  // play, so a solved puzzle reopens with the word on the board.
  await pool.query('ALTER TABLE daily_puzzle_solves ADD COLUMN IF NOT EXISTS placements JSONB');
  // Daily Puzzle best score (v191): the highest-scoring word played
  // on a date — the week strip's % is best / that day's optimal,
  // and the puzzle is a high-score chase now, not a 100% gate.
  await pool.query('ALTER TABLE daily_puzzle_solves ADD COLUMN IF NOT EXISTS best_score INTEGER');
  // v334 (Jeff, Dec 21, 2026 — Achievements): earned achievements
  // per user. The client is the evaluator (it has the profile
  // stats + puzzle store); the server is the durable union store
  // plus the backfill scanner (achievementsBackfillFor) for games
  // whose data the client never sees in full.
  await pool.query(`CREATE TABLE IF NOT EXISTS user_achievements (
    user_id INTEGER NOT NULL, achievement_id TEXT NOT NULL,
    earned_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (user_id, achievement_id)
  )`);
  // Puzzle Quest (v325): per-account solves + boss queue state.
  // Same shape as daily_puzzle_solves; quest stays out of
  // profile stats (profileStatsFor reads daily only).
  await pool.query(`CREATE TABLE IF NOT EXISTS quest_solves (
    user_id TEXT NOT NULL, key TEXT NOT NULL,
    solved_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    placements JSONB, best_score INTEGER,
    PRIMARY KEY (user_id, key)
  )`);
  await pool.query(`CREATE TABLE IF NOT EXISTS quest_state (
    user_id TEXT PRIMARY KEY,
    boss_queue JSONB,
    boss_pos INTEGER NOT NULL DEFAULT 0,
    boss_beaten BOOLEAN NOT NULL DEFAULT FALSE,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
  )`);
  // v330 (Jeff, Dec 19, 2026): World 2 (Mountains) boss state — the
  // Yeti queue/position/beaten flag, same shape as World 1. Added
  // as columns (not a second table) so one row still holds the
  // account's whole quest state; old clients post World 1 only and
  // never touch these.
  await pool.query('ALTER TABLE quest_state ADD COLUMN IF NOT EXISTS boss_queue2 JSONB');
  await pool.query('ALTER TABLE quest_state ADD COLUMN IF NOT EXISTS boss_pos2 INTEGER NOT NULL DEFAULT 0');
  await pool.query('ALTER TABLE quest_state ADD COLUMN IF NOT EXISTS boss_beaten2 BOOLEAN NOT NULL DEFAULT FALSE');
  // Real friend requests (v53): one row per directed request, pending
  // until accepted; accepted rows are the friendship. Personas are
  // not in users, so they can never be a request target here.
  await pool.query(`CREATE TABLE IF NOT EXISTS friend_requests (
    id SERIAL PRIMARY KEY,
    from_user_id INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    to_user_id INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','accepted')),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (from_user_id, to_user_id),
    CHECK (from_user_id <> to_user_id)
  )`);
  // Real-player challenges (v76): one row per live challenge, pending
  // until the recipient accepts (which creates the game) or declines,
  // or the challenger cancels / it times out. A game between two real
  // players is a normal games row with bot_type 'human' and the
  // recipient as opponent_id — see newGame / serializeGame.
  await pool.query(`CREATE TABLE IF NOT EXISTS challenges (
    id SERIAL PRIMARY KEY,
    from_user_id INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    to_user_id INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','accepted','declined','expired','cancelled')),
    game_id INT REFERENCES games(id) ON DELETE SET NULL,
    rematch_of_game_id INT REFERENCES games(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    CHECK (from_user_id <> to_user_id)
  )`);
  // v285: Play Again rematches carry the finished game they came
  // from, so the accept can alternate who moves first. Existing
  // databases get the column idempotently here.
  await pool.query('ALTER TABLE challenges ADD COLUMN IF NOT EXISTS rematch_of_game_id INT REFERENCES games(id) ON DELETE SET NULL');
  // v193: one live challenge per pair. The SELECT-first check in
  // POST /api/challenges closes the normal case, but two creates
  // racing through the same instant both pass it and insert — the
  // index makes the second insert fail (23505) instead of writing
  // a duplicate, and the endpoint answers with the existing row.
  // The pair is UNORDERED (LEAST/GREATEST): the endpoint treats a
  // reverse-direction create as the same challenge, so the index
  // must too — a plain (from_user_id, to_user_id) index still lets
  // a simultaneous reverse create through (proven live: two rows
  // from three concurrent creates, ids 1 and 2). Same shape as
  // games_client_game_id_unique below: created here, after the
  // table, not in the schema file — the table itself is created
  // here too.
  await pool.query("CREATE UNIQUE INDEX IF NOT EXISTS challenges_pending_pair_unique ON challenges (LEAST(from_user_id, to_user_id), GREATEST(from_user_id, to_user_id)) WHERE status='pending'");
  await pool.query('ALTER TABLE games ADD COLUMN IF NOT EXISTS opponent_id INT REFERENCES users(id)');
  // Offline sync (v106): client_game_id is the idempotency key for a
  // finished offline game (POST /api/games/sync). A re-submit with the
  // same key is a no-op 200, so a retry after a dropped response is safe.
  await pool.query('ALTER TABLE games ADD COLUMN IF NOT EXISTS client_game_id TEXT');
  await pool.query('CREATE UNIQUE INDEX IF NOT EXISTS games_client_game_id_unique ON games (client_game_id)');
  // Push notifications (v120): per-user device tokens for APNs, and a
  // per-user on/off preference the Settings toggle writes. Tokens are
  // keyed by (user_id, token) so one user can hold several devices
  // and a re-register is an upsert, not a duplicate.
  await pool.query(`CREATE TABLE IF NOT EXISTS push_tokens (
    user_id INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    token TEXT NOT NULL,
    platform TEXT NOT NULL DEFAULT 'ios',
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (user_id, token)
  )`);
  await pool.query('ALTER TABLE users ADD COLUMN IF NOT EXISTS push_enabled BOOLEAN NOT NULL DEFAULT TRUE');
  // v218 (Jeff, Nov 30, 2026): per-type push preferences, written
  // by the four toggles on the Push Notifications settings screen.
  // The master push_enabled stays the global kill-switch; each
  // column gates one push type server-side (a toggle off means
  // that kind is never sent). New toggles default ON, except
  // Marketing which defaults OFF (no marketing pushes exist yet).
  await pool.query('ALTER TABLE users ADD COLUMN IF NOT EXISTS push_challenges BOOLEAN NOT NULL DEFAULT TRUE');
  await pool.query('ALTER TABLE users ADD COLUMN IF NOT EXISTS push_friend_requests BOOLEAN NOT NULL DEFAULT TRUE');
  await pool.query('ALTER TABLE users ADD COLUMN IF NOT EXISTS push_puzzle_reminders BOOLEAN NOT NULL DEFAULT TRUE');
  await pool.query('ALTER TABLE users ADD COLUMN IF NOT EXISTS push_marketing BOOLEAN NOT NULL DEFAULT FALSE');
  // v218: the daily 4pm streak-reminder run claims one row per
  // Eastern date (ON CONFLICT DO NOTHING) so the job runs exactly
  // once a day even if the server ever runs a second instance.
  await pool.query(`CREATE TABLE IF NOT EXISTS streak_reminder_runs (
    run_date TEXT PRIMARY KEY,
    sent_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    sent_count INTEGER NOT NULL DEFAULT 0
  )`);
  // Share cards (v187): one rendered profile card per user, as PNG
  // bytes in Postgres — Render's disk is ephemeral, so the image
  // must live in the database, not on disk. The client renders the
  // card fresh at share time (current Elo/rank) and upserts it;
  // GET /api/share-card/:username.png serves it for link previews.
  await pool.query(`CREATE TABLE IF NOT EXISTS share_cards (
    username TEXT PRIMARY KEY,
    png BYTEA NOT NULL,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
  )`);
  await seedPersonas();
  // v292: persona Pro distribution — deterministic, one-time
  // (see ensurePersonaPro): 80% of the top half by Elo + 50% of
  // the bottom half = 65% overall. Runs after the seed so a
  // re-seed (which wipes pro) is re-assigned on next boot.
  await ensurePersonaPro();
  // v194: void any games stranded by the old crashes on boot — the
  // same sweep as the 60s interval, so the four rows Jeff saw (two
  // never-started 0–0s and two started-but-abandoned scored games)
  // are voided the moment this version deploys. Idempotent: void
  // games no longer match status='active', so a restart re-voids
  // nothing.
  await voidStaleGames();
}
async function seedPersonas() {
  // Persona data is versioned, not just seeded-once: v1 (Nov 4) was
  // uniform Elo 800-1200 with first_last usernames, v2 (Nov 4)
  // replaced it with bell-curve Elo around 1000 and mixed usernames,
  // v3 (Nov 5) re-rolled the usernames again (7 methods, 3 animals,
  // no iron), and v5 (Nov 23) replaces every photo with an
  // AI-generated face and expands the roster to 500 (250 men / 250
  // women, Elo 200-1500 on a bell curve around 1000): the old
  // headshots were real people's photos from a portrait site with a
  // weak license chain (and a right-of-publicity problem as
  // fake-player faces), and the picsum URLs never loaded. All faces
  // are synthetic portraits generated for this project (no real
  // person depicted), embedded as data URLs in personas.json so the
  // app needs no external photo host. All 500 personas have a photo
  // (v4's 5% no-photo / 10% non-headshot variety is gone).
  // v212 item 14 (Jeff, Nov 28, 2026): the LIVE persona Elos were
  // rescaled to ~50–1550 (order-preserving linear rescale, migration
  // scripts/migrate-persona-elo-50-1550.js). The seed file
  // (data/personas.json) still carries the v11 200–1500 Elos and
  // server.js still stamps seed v11 — do NOT bump the seed version
  // to 12 until personas.json is regenerated to 50–1550, or the
  // next deploy re-seeds 200–1500 and undoes the migration. The
  // generator (duello-personas/build_personas_500.py) already
  // produces 50–1550 for the next regeneration (seed v12). A refresh
  // is a full delete + re-insert, which is safe because personas are
  // fake players: finished games keep their stats in state, and an
  // in-progress persona game's end-of-game persona update simply
  // no-ops if its id is gone. After v5 is applied, later boots never
  // touch the table, so Elo movement survives.
  // v6 (Nov 23) is the variety overhaul: same 500 names and Elos,
  // but usernames re-rolled (40% name-derived, 60% free-form with
  // animals capped at ~30) and photos re-mixed — 57% headshots with
  // real variety (ages 18-65, real backgrounds, some full-body),
  // 30% random non-person images (landscape / flower / pet / object),
  // 8% couple photos, 5% no photo at all. All images are still
  // original AI-generated works for this project; the no-photo
  // personas seed photo_url NULL and the client already renders the
  // silhouette for those. Same delete + re-insert shape as v5.
  // v7 (Nov 23) fixes a v6 assignment bug and re-shoots the photos:
  // v6 dealt headshot files to personas at random with NO gender
  // check, so 127 of 260 headshots (and 10 of 25 full-body) showed
  // the opposite gender from the persona's name — that is the
  // "names don't match gender" Jeff reported. v7 assigns photos
  // from gender-matched pools (asserted in the build script) and
  // re-mixes to 20% headshots (framed further away, shoulders-up,
  // face ~30-40% of frame), 10% full-body, 35% random, 10% couple,
  // 25% no photo — and every photo is re-shot to look like a candid
  // iPhone snapshot (natural light, unstaged, ordinary backgrounds),
  // not a studio portrait or stock photo. Same delete + re-insert
  // shape as v5/v6.
  // v8 (Nov 23) fixes a v7 CROP bug and re-centres the pets: v7's
  // fixed-grid crops (randoms, full-body, couples) span the full
  // cell height, so the generator's white inter-cell gutters landed
  // inside 58 of 375 crops as a 2-6px solid-white strip on the top
  // or bottom edge — that is the "white boarders" Jeff reported
  // (Eugene Green's gecko photo shows it clearly). v8 replaces
  // those 58 with gutter-aware re-crops (content-box crop, gated by
  // border_gate_v174.py) and swaps 13 off-centre / half-hidden pet
  // pics for centred ones from two new pet grids. Same 500
  // identities, same mix counts; only photo data changes. Same
  // delete + re-insert shape as v5/v6/v7.
  // v9 (Nov 23) fixes a v8 GATE bug: the v8 gate needed a run of
  // >=2 rows at >=95% of pixels >=242, and a single row dipping to
  // 94.8% (JPEG noise) broke the run — and it never looked at
  // interior near-edge bands at all. The step-aware gate
  // (border_gate_v175.py: >=80% bright + a sharp step to the inner
  // content, or >=95% bright outright) found 125 more offenders
  // (random 70, fullbody 30, couple 25, headshot 0), all replaced
  // with gutter-aware re-crops. That includes the three the v8
  // eyeball check had cleared (dumpling19, snowboardjester) — the
  // source grids prove their white tops are the grid's white margin
  // (full-width rows at 254-255), not window light or a ceiling.
  // Same 500 identities, same mix counts; only photo data changes.
  // Same delete + re-insert shape as v5/v6/v7/v8.
  // v10 (Nov 23) fixes a v9 GATE blind spot: the v9 gate only
  // examined the 6 rows/cols nearest each edge, so INTERIOR gutter
  // seams sailed through — @carlos_h rows 11-12 + cols 15-16,
  // @stoneskiing rows 81-84, @violetcello rows 20-22, all 11-22px
  // in. Jeff played a game (fresh leaderboard fetch) and the white
  // persisted, proving it is in the photo data, not stale rows.
  // The full-frame gate (border_gate_v178.py) flags any row/col
  // anywhere in the crop and found 64 offenders (random 61,
  // fullbody 3), all re-cropped with an iterative box-relative
  // gutter detector (recrop_clean_v178.py) — a horizontal gutter
  // only spans one cell's width, so measured over the full window
  // it reads 82% and is missed; re-detecting inside the trimmed
  // box reads it at ~100%. Same 500 identities, same mix counts;
  // only photo data changes. Same delete + re-insert shape as
  // v5/v6/v7/v8/v9.
  // v11 (Nov 23, 2026): all 375 photos re-cut at 192px from the v173
  // source grids (faces-v182/) because the 96px photos are visibly
  // soft at 84 CSS px on a 3x iPhone, and the off-white band gate
  // (border_gate_v182.py) caught Cora's bottom band plus 17 more
  // off-white margins/gutters the >=240 rules missed. Same 500
  // identities, same mix counts; only photo data changes. Same
  // delete + re-insert shape as v5/v6/v7/v8/v9/v10.
  await q('CREATE TABLE IF NOT EXISTS persona_seed (version INT PRIMARY KEY)');
  const v = await q('SELECT MAX(version) AS v FROM persona_seed');
  if ((v.rows[0].v || 0) >= 11) return;
  // v6 needs NULL photos: the original schema declared photo_url
  // NOT NULL, so drop that first (idempotent on later boots).
  await q('ALTER TABLE personas ALTER COLUMN photo_url DROP NOT NULL');
  const list = JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'personas.json'), 'utf8'));
  if (!list.length) return;
  // A real user's username always wins: a colliding persona handle
  // gets a numeric suffix instead of dropping the row.
  const taken = new Set((await q('SELECT username FROM users')).rows.map(r => r.username));
  const rows = list.map(p => {
    let u = p.username, n = 1;
    while (taken.has(u)) { u = `${p.username}_${n++}`; }
    taken.add(u);
    return { ...p, username: u };
  });
  await q('DELETE FROM personas');
  const values = [], params = [];
  rows.forEach(p => {
    values.push(`($${params.length + 1},$${params.length + 2},$${params.length + 3},$${params.length + 4},$${params.length + 5},$${params.length + 6})`);
    params.push(p.username, p.firstName, p.lastName, p.gender, p.elo, p.photoUrl);
  });
  await q(`INSERT INTO personas (username, first_name, last_name, gender, elo, photo_url) VALUES ${values.join(',')}`, params);
  await q('INSERT INTO persona_seed (version) VALUES (11)');
  console.log(`Personas refreshed to seed v11 (${rows.length})`);
}
// v292: persona Pro distribution (Jeff, Dec 14, 2026) — 80% Pro
// in the top half by Elo + 50% Pro in the bottom half = 65%
// overall (325/500). Assignment is DETERMINISTIC: halves split on
// Elo (ties by id), and within each half the Pro set is the first N
// by md5('duello-pro-v1:' + id), so the same personas hold Pro on
// every deploy — never a runtime coin flip, never reshuffled.
// Exact counts by construction: floor(250 * 0.8) = 200 top,
// floor(250 * 0.5) = 125 bottom.
function assignPersonaPro(personas) {
  const sorted = [...personas].sort((a, b) => b.elo - a.elo || a.id - b.id);
  const topN = Math.ceil(sorted.length / 2);
  const top = sorted.slice(0, topN), bottom = sorted.slice(topN);
  const hashRank = (p) => crypto.createHash('md5').update('duello-pro-v1:' + p.id).digest('hex');
  const take = (half, frac) => [...half].sort((a, b) => hashRank(a) < hashRank(b) ? -1 : hashRank(a) > hashRank(b) ? 1 : a.id - b.id).slice(0, Math.floor(half.length * frac)).map((p) => p.id);
  return [...take(top, 0.8), ...take(bottom, 0.5)];
}
async function ensurePersonaPro() {
  await q('ALTER TABLE personas ADD COLUMN IF NOT EXISTS pro BOOLEAN NOT NULL DEFAULT FALSE');
  // Already assigned: only run when no persona holds Pro yet, so
  // later deploys never reshuffle as Elos drift. A re-seed wipes
  // pro (full delete + re-insert), so the first boot after one
  // re-assigns by the then-current Elo ranking.
  const counted = await q('SELECT COUNT(*)::int AS n FROM personas WHERE pro');
  if (Number(counted.rows[0] && counted.rows[0].n) > 0) return;
  const rows = await q('SELECT id, elo FROM personas');
  const proIds = assignPersonaPro(rows.rows);
  if (proIds.length) await q('UPDATE personas SET pro=TRUE WHERE id = ANY($1::int[])', [proIds]);
}
async function q(text, params) { return pool.query(text, params); }
function hashPassword(password, salt) { return crypto.scryptSync(password, salt, 64).toString('hex'); }
// v312 (Jeff, Dec 16, 2026 — bandwidth): two pure helpers for the
// static allowlist and the leaderboard photo dedupe.
// photoHash is a small deterministic string hash (cyrb53) — the SAME
// code runs in public/app.js, so the two sides agree on a photo's
// fingerprint without sending bytes. null in, null out (no photo).
// staticCacheControl: images are content-stable (a new image ships
// under a new name), so they cache for a year and never revalidate;
// HTML/JSON revalidates after 5 minutes so a landing change still
// reaches visitors promptly. staticEtag is the file's size-mtime
// fingerprint, the same shape /api/words already uses.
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
// One leaderboard row's photo fields: the client sends the fingerprint
// of the photo it already holds (knownHash); where it matches, the
// bytes are omitted (photoData null) and photoHash rides along so the
// client can tell "unchanged, fill from your cache" apart from "no
// photo" (photoHash null). A changed photo has a different hash and is
// re-sent; a player the client has never seen has no knownHash and
// gets their photo; a removed photo sends photoHash null and the
// client drops its copy.
function leaderboardPhotoFields(photoData, knownHash) {
  const hash = photoHash(photoData);
  return { photoData: (knownHash && knownHash === hash) ? null : (photoData || null), photoHash: hash };
}
function staticCacheControl(ext) {
  return (ext === '.png' || ext === '.jpg' || ext === '.jpeg' || ext === '.ico') ? 'public, max-age=31536000, immutable' : 'public, max-age=300, must-revalidate';
}
function staticEtag(st) { return '"' + st.size + '-' + Math.floor(st.mtimeMs) + '"'; }
function passwordPolicyOk(pw) { return pw.length >= 8 && /[A-Z]/.test(pw) && /[a-z]/.test(pw) && /[0-9]/.test(pw); }
const PASSWORD_POLICY_ERROR = 'Password needs 8+ characters, a capital letter, a lowercase letter, and a number.';
async function getUserByEmail(email) { const r = await q('SELECT * FROM users WHERE email=$1', [email.toLowerCase()]); return r.rows[0] || null; }
async function getUserByUsername(username) { const r = await q('SELECT * FROM users WHERE username=$1', [username]); return r.rows[0] || null; }
async function getUserById(id) { const r = await q('SELECT * FROM users WHERE id=$1', [id]); return r.rows[0] || null; }
function publicUser(u) {
  if (!u) return null;
  const created = u.created_at instanceof Date ? u.created_at.toISOString() : u.created_at;
  return { id: u.id, email: u.email, username: u.username, firstName: u.first_name, lastName: u.last_name, elo: u.elo, eloHigh: u.elo_high, createdAt: created, hasPhoto: !!u.photo_data, photoData: u.photo_data || null, pushEnabled: u.push_enabled !== false, pushPrefs: { challenges: u.push_challenges !== false, friendRequests: u.push_friend_requests !== false, puzzleReminders: u.push_puzzle_reminders !== false, marketing: u.push_marketing === true }, pro: !!u.pro };
}
async function authUser(req) {
  const h = req.headers.authorization || '';
  const m = h.match(/^Bearer\s+(.+)$/);
  if (!m) return null;
  const r = await q('SELECT * FROM sessions WHERE token=$1', [m[1]]);
  if (!r.rows[0]) return null;
  const u = await getUserById(r.rows[0].user_id);
  // Guests are not an option: a guest session authenticates nothing.
  if (isGuestUser(u)) return null;
  return u;
}

function isGuestUser(u) { return !!u && typeof u.email === 'string' && u.email.endsWith('@guest.local'); }

// ---------- Push notifications (APNs, v120) ----------
// A match challenge reaches the recipient as a push when the app is
// closed or backgrounded; while the app is open the 5s poll already
// shows it. Sending uses APNs token-based auth (ES256 JWT, .p8 key)
// over HTTP/2 with Node's built-in http2 — no new dependency.
// Config (all env, never hardcoded):
//   APNS_KEY_ID    — Key ID of the APNs auth key (Apple Developer →
//                     Certificates, Identifiers & Profiles → Keys)
//   APNS_TEAM_ID   — Team ID (defaults to JP6TX47769)
//   APNS_KEY       — the .p8 key contents (PEM, BEGIN/END lines incl.)
//   APNS_KEY_FILE  — path to the .p8 file (used if APNS_KEY is absent)
// Without a key the server still runs and challenges still work;
// notifyChallengePush just reports 'apns-not-configured' and nothing
// is sent. The .p8 in ~/workspace/user/files/ is the App Store
// Connect API key ('Duello CI') — it is NOT an APNs key and must
// never be used here: an APNs key needs the Apple Push Notifications
// service enabled on the key itself.
const APNS_TEAM_ID = process.env.APNS_TEAM_ID || 'JP6TX47769';
const APNS_BUNDLE_ID = 'com.duellogame.app';
const APNS_HOST = 'api.push.apple.com';
let apnsJwtCache = null; // { token, exp }
function apnsKeyPem() {
  // The .p8 key reaches the server as APNS_KEY (or APNS_KEY_FILE).
  // A PEM pasted into an env var often arrives with literal "\n"
  // escape sequences instead of real newlines — and
  // crypto.createPrivateKey throws on that, which made every
  // challenge push fail silently (the notify try/catch only logs
  // it). Normalise both forms so the key works either way.
  let k = null;
  if (process.env.APNS_KEY) k = process.env.APNS_KEY;
  else if (process.env.APNS_KEY_FILE) {
    try { k = fs.readFileSync(process.env.APNS_KEY_FILE, 'utf8'); } catch { return null; }
  }
  if (!k) return null;
  if (k.indexOf('\\n') !== -1 && k.indexOf('\n') === -1) k = k.replace(/\\n/g, '\n');
  return k;
}
function apnsConfigured() {
  return !!(process.env.APNS_KEY_ID && apnsKeyPem());
}
function apnsJwt() {
  // Token-based auth: one ES256 JWT, good for 60 minutes, reused
  // until near expiry. Header carries the Key ID; payload carries
  // the Team ID as issuer.
  const now = Math.floor(Date.now() / 1000);
  if (apnsJwtCache && apnsJwtCache.exp > now + 60) return apnsJwtCache.token;
  const keyPem = apnsKeyPem();
  if (!keyPem || !process.env.APNS_KEY_ID) return null;
  const header = Buffer.from(JSON.stringify({ alg: 'ES256', kid: process.env.APNS_KEY_ID, typ: 'JWT' })).toString('base64url');
  const payload = Buffer.from(JSON.stringify({ iss: APNS_TEAM_ID, iat: now })).toString('base64url');
  const data = header + '.' + payload;
  const key = crypto.createPrivateKey(keyPem);
  const sig = crypto.sign('sha256', Buffer.from(data), { key, dsaEncoding: 'ieee-p1363' });
  const token = data + '.' + Buffer.from(sig).toString('base64url');
  apnsJwtCache = { token, exp: now + 50 * 60 };
  return token;
}
async function sendApnsPush(deviceToken, payload) {
  // One APNs HTTP/2 POST. Returns { ok, status, reason }. A 410
  // (device token no longer valid) is the caller's cue to drop the
  // token. This function NEVER throws: every failure mode resolves
  // as { ok: false, ... } instead.
  //
  // v193: the old code read the status from req.headers[':status']
  // in the 'end' handler — but Node's ClientHttp2Stream has NO
  // .headers property (response headers only arrive via the
  // 'response' event argument), so EVERY push that got an APNs
  // response threw an uncaught TypeError and killed the process,
  // even though Apple had already accepted the push. The status
  // now comes from the 'response' event; a missing status resolves
  // as a failed push. The http2 session also gets its own 'error'
  // listener (a bare session with none also kills the process on
  // DNS/TLS/reset/GOAWAY), and a 10s timeout bounds a hung
  // connection so the fire-and-forget can never stall forever.
  const jwt = apnsJwt();
  if (!jwt) return { ok: false, status: 0, reason: 'apns-not-configured' };
  const http2 = require('http2');
  let client;
  try {
    client = http2.connect('https://' + APNS_HOST);
  } catch (e) {
    return { ok: false, status: 0, reason: 'apns-connect-failed' };
  }
  let settled = false;
  let timer = null;
  const result = await new Promise((resolve) => {
    const finish = (r) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve(r);
    };
    // Transport failures on the session itself (DNS, TLS, reset,
    // GOAWAY) land here — without this listener they are uncaught
    // and kill the process.
    client.on('error', () => finish({ ok: false, status: 0, reason: 'apns-session-error' }));
    let req;
    try {
      req = client.request({
        ':method': 'POST',
        ':path': '/3/device/' + deviceToken,
        'authorization': 'bearer ' + jwt,
        'apns-topic': APNS_BUNDLE_ID,
        'apns-push-type': 'alert',
        'apns-priority': '10',
        'apns-expiration': String(Math.floor(Date.now() / 1000) + 300),
      });
    } catch (e) {
      finish({ ok: false, status: 0, reason: 'apns-request-failed' });
      return;
    }
    req.setEncoding('utf8');
    let body = '';
    let status = 0;
    // The status arrives here, on the 'response' event argument —
    // never on req.headers (which does not exist on this stream).
    req.on('response', (headers) => { status = Number((headers && headers[':status']) || 0); });
    req.on('data', c => { body += c; });
    req.on('end', () => {
      if (!status) return finish({ ok: false, status: 0, reason: 'apns-no-status' });
      if (status === 200) return finish({ ok: true, status: 200 });
      let reason = 'apns-' + status;
      try { const j = JSON.parse(body || '{}'); if (j.reason) reason = j.reason; } catch {}
      finish({ ok: false, status, reason });
    });
    req.on('error', () => finish({ ok: false, status: 0, reason: 'apns-request-error' }));
    timer = setTimeout(() => {
      try { req.destroy(); } catch {}
      finish({ ok: false, status: 0, reason: 'apns-timeout' });
    }, 10000);
    if (timer.unref) timer.unref();
    try { req.end(JSON.stringify(payload)); } catch (e) { finish({ ok: false, status: 0, reason: 'apns-request-failed' }); }
  });
  try { client.close(); } catch {}
  return result;
}
async function notifyChallengePush(challenger, target, challengeId) {
  // Gate order: real user → preference on → has a token → APNs
  // configured → send. Returns a small result the caller logs; it
  // never throws, so a push failure can never break the challenge.
  // Personas can never reach here as a target: the challenge
  // endpoint looks the target up in users, and personas live in
  // the separate personas table — but the guard is explicit anyway.
  try {
    if (!target || !target.id || target.isPersona) return { sent: false, reason: 'not-a-user' };
    if (target.push_enabled === false) return { sent: false, reason: 'disabled' };
    if (target.push_challenges === false) return { sent: false, reason: 'disabled-challenges' };
    const toks = await q('SELECT token FROM push_tokens WHERE user_id=$1', [target.id]);
    const tokens = (toks.rows || []).map(r => r.token).filter(Boolean);
    if (!tokens.length) return { sent: false, reason: 'no-token' };
    if (!apnsConfigured()) return { sent: false, reason: 'apns-not-configured' };
    const body = '@' + challenger.username + ' challenged you to a match!';
    const payload = { aps: { alert: { title: 'Duello', body }, sound: 'default', 'content-available': 1 }, type: 'challenge', challengeId: Number(challengeId) };
    const results = [];
    for (const t of tokens) {
      const r = await sendApnsPush(t, payload);
      results.push({ ok: r.ok, status: r.status, reason: r.reason || null });
      if (r.status === 410) { try { await q('DELETE FROM push_tokens WHERE user_id=$1 AND token=$2', [target.id, t]); } catch {} }
    }
    const sentCount = results.filter(r => r.ok).length;
    return { sent: sentCount > 0, attempted: tokens.length, sentCount, results };
  } catch (e) {
    console.error('Challenge push failed:', e.message);
    return { sent: false, reason: 'error' };
  }
}
// v187: the text-challenge accept — the sender is not sitting on a
// waiting screen, so a push is the only way they learn the game is
// ready. Same gates as the invite push, fire and forget.
async function notifyChallengeAccepted(sender, recipient, gameId) {
  try {
    if (!sender || !sender.id || sender.isPersona) return { sent: false, reason: 'not-a-user' };
    if (sender.push_enabled === false) return { sent: false, reason: 'disabled' };
    if (sender.push_challenges === false) return { sent: false, reason: 'disabled-challenges' };
    const toks = await q('SELECT token FROM push_tokens WHERE user_id=$1', [sender.id]);
    const tokens = (toks.rows || []).map(r => r.token).filter(Boolean);
    if (!tokens.length) return { sent: false, reason: 'no-token' };
    if (!apnsConfigured()) return { sent: false, reason: 'apns-not-configured' };
    const body = '@' + recipient.username + ' accepted your challenge — your game is ready!';
    const payload = { aps: { alert: { title: 'Duello', body }, sound: 'default', 'content-available': 1 }, type: 'challenge-accepted', gameId: Number(gameId) };
    const results = [];
    for (const t of tokens) {
      const r = await sendApnsPush(t, payload);
      results.push({ ok: r.ok, status: r.status, reason: r.reason || null });
      if (r.status === 410) { try { await q('DELETE FROM push_tokens WHERE user_id=$1 AND token=<redacted>', [sender.id, t]); } catch {} }
    }
    const sentCount = results.filter(r => r.ok).length;
    return { sent: sentCount > 0, attempted: tokens.length, sentCount, results };
  } catch (e) {
    console.error('Challenge-accepted push failed:', e.message);
    return { sent: false, reason: 'error' };
  }
}
// v218 (Jeff, Nov 30, 2026): the friend-request push. Same shape
// and gates as the challenge push — real user, master on, the
// Friend requests toggle on, has a token, APNs configured — and
// it never throws, so a push failure can never break the request.
// The caller fires it only on the fresh INSERT (the endpoint
// returns early when a request already exists in either direction,
// so a duplicate request can never re-push), and only the
// recipient is ever notified, never the sender.
async function notifyFriendRequestPush(sender, target) {
  try {
    if (!target || !target.id || target.isPersona) return { sent: false, reason: 'not-a-user' };
    if (target.push_enabled === false) return { sent: false, reason: 'disabled' };
    if (target.push_friend_requests === false) return { sent: false, reason: 'disabled-friend-requests' };
    const toks = await q('SELECT token FROM push_tokens WHERE user_id=$1', [target.id]);
    const tokens = (toks.rows || []).map(r => r.token).filter(Boolean);
    if (!tokens.length) return { sent: false, reason: 'no-token' };
    if (!apnsConfigured()) return { sent: false, reason: 'apns-not-configured' };
    const body = '@' + sender.username + ' sent a friend request!';
    const payload = { aps: { alert: { title: 'Duello', body }, sound: 'default', 'content-available': 1 }, type: 'friend-request' };
    const results = [];
    for (const t of tokens) {
      const r = await sendApnsPush(t, payload);
      results.push({ ok: r.ok, status: r.status, reason: r.reason || null });
      if (r.status === 410) { try { await q('DELETE FROM push_tokens WHERE user_id=$1 AND token=$2', [target.id, t]); } catch {} }
    }
    const sentCount = results.filter(r => r.ok).length;
    return { sent: sentCount > 0, attempted: tokens.length, sentCount, results };
  } catch (e) {
    console.error('Friend-request push failed:', e.message);
    return { sent: false, reason: 'error' };
  }
}
// v278 (Jeff, Dec 10, 2026): the friend-request-accepted push. Same
// shape and gates as the friend-request push, but the recipient is
// the ORIGINAL requester (the one who sent the request) and the
// body names the accepter: "@<accepter> accepted your friend
// request!". It is gated on the requester's Friend requests toggle,
// so it only fires if that user has friend-request pushes enabled.
// Fire and forget — a push failure can never break the accept.
async function notifyFriendRequestAccepted(accepter, requester) {
  try {
    if (!requester || !requester.id || requester.isPersona) return { sent: false, reason: 'not-a-user' };
    if (requester.push_enabled === false) return { sent: false, reason: 'disabled' };
    if (requester.push_friend_requests === false) return { sent: false, reason: 'disabled-friend-requests' };
    const toks = await q('SELECT token FROM push_tokens WHERE user_id=$1', [requester.id]);
    const tokens = (toks.rows || []).map(r => r.token).filter(Boolean);
    if (!tokens.length) return { sent: false, reason: 'no-token' };
    if (!apnsConfigured()) return { sent: false, reason: 'apns-not-configured' };
    const body = '@' + accepter.username + ' accepted your friend request!';
    const payload = { aps: { alert: { title: 'Duello', body }, sound: 'default', 'content-available': 1 }, type: 'friend-request-accepted' };
    const results = [];
    for (const t of tokens) {
      const r = await sendApnsPush(t, payload);
      results.push({ ok: r.ok, status: r.status, reason: r.reason || null });
      if (r.status === 410) { try { await q('DELETE FROM push_tokens WHERE user_id=$1 AND token=$2', [requester.id, t]); } catch {} }
    }
    const sentCount = results.filter(r => r.ok).length;
    return { sent: sentCount > 0, attempted: tokens.length, sentCount, results };
  } catch (e) {
    console.error('Friend-request-accepted push failed:', e.message);
    return { sent: false, reason: 'error' };
  }
}

// ---------- Daily puzzle streak reminders (v218) ----------
// At 4pm America/New_York, every user with a current streak (they
// solved yesterday's puzzle) who has not solved today's yet gets
// "Don't lose your streak! Complete the daily puzzle!🧩" — but
// only if their Puzzle streak reminders toggle is on. The server
// keeps no streak counter; streak >= 1 is derived from
// daily_puzzle_solves as "solved yesterday" (today unsolved by
// construction of the target set). The Eastern date/hour come
// from Intl with timeZone America/New_York, so DST is handled by
// the TZ database — never a fixed UTC hour.
const STREAK_REMINDER_HOUR = 16; // 4pm Eastern
const STREAK_REMINDER_CHECK_MS = 60 * 1000;
function easternParts(d) {
  const fmt = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit', hour: 'numeric', hour12: false });
  const parts = {};
  for (const p of fmt.formatToParts(d)) if (p.type !== 'literal') parts[p.type] = p.value;
  const date = parts.year + '-' + parts.month + '-' + parts.day;
  const hour = Number(parts.hour) % 24; // hour12:false yields 24 at midnight
  return { date, hour };
}
function easternYesterday(todayKey) {
  const [y, m, d] = todayKey.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  dt.setUTCDate(dt.getUTCDate() - 1);
  return dt.toISOString().slice(0, 10);
}
async function runStreakReminders(now) {
  // `now` is injectable so the harness can simulate the 4pm run
  // with a test date instead of waiting for 4pm. Outside the 4pm
  // Eastern hour this is a no-op; inside it the run-date claim
  // makes the send exactly-once per day.
  try {
    const at = now instanceof Date ? now : new Date();
    const { date: today, hour } = easternParts(at);
    if (hour !== STREAK_REMINDER_HOUR) return { ran: false, reason: 'not-time', today };
    const claimed = await q('INSERT INTO streak_reminder_runs (run_date) VALUES ($1) ON CONFLICT (run_date) DO NOTHING RETURNING run_date', [today]);
    if (!claimed.rows || !claimed.rows.length) return { ran: false, reason: 'already-ran', today };
    const yesterday = easternYesterday(today);
    const users = (await q('SELECT id, push_enabled, push_puzzle_reminders FROM users WHERE push_enabled IS NOT FALSE AND push_puzzle_reminders IS NOT FALSE', [])).rows || [];
    const solves = (await q('SELECT user_id, date FROM daily_puzzle_solves WHERE date IN ($1, $2)', [today, yesterday])).rows || [];
    const solvedToday = new Set(), solvedYesterday = new Set();
    for (const s of solves) {
      // v223 (Dec 1, 2026 — the live 4pm run sent 0 with 2 users
      // eligible): production types — daily_puzzle_solves.user_id
      // is TEXT while users.id is INTEGER, so a Set holding one
      // never .has() the other; and a DATE column arrives as a
      // Date, which never === a YYYY-MM-DD string. Normalize both
      // sides before comparing. The duck-type toISOString check,
      // not instanceof — the harness FakePool builds its Dates
      // outside the server vm, same as solved_at in the
      // daily-puzzle GET above.
      const uid = String(s.user_id);
      const dkey = (s.date && typeof s.date.toISOString === 'function') ? s.date.toISOString().slice(0, 10) : String(s.date);
      if (dkey === today) solvedToday.add(uid);
      else if (dkey === yesterday) solvedYesterday.add(uid);
    }
    let sent = 0, attempted = 0;
    for (const u of users) {
      // Streak >= 1 means they solved yesterday; today unsolved
      // means the streak is about to lapse.
      if (!solvedYesterday.has(String(u.id)) || solvedToday.has(String(u.id))) continue;
      const toks = await q('SELECT token FROM push_tokens WHERE user_id=$1', [u.id]);
      const tokens = (toks.rows || []).map(r => r.token).filter(Boolean);
      if (!tokens.length) continue;
      if (!apnsConfigured()) break;
      const payload = { aps: { alert: { title: 'Duello', body: "Don't lose your streak! Complete the daily puzzle!🧩" }, sound: 'default', 'content-available': 1 }, type: 'streak-reminder' };
      for (const t of tokens) {
        attempted++;
        const r = await sendApnsPush(t, payload);
        if (r.ok) sent++;
        if (r.status === 410) { try { await q('DELETE FROM push_tokens WHERE user_id=$1 AND token=$2', [u.id, t]); } catch {} }
      }
    }
    await q('UPDATE streak_reminder_runs SET sent_count=$1 WHERE run_date=$2', [sent, today]);
    return { ran: true, today, sent, attempted };
  } catch (e) {
    console.error('Streak reminder run failed:', e.message);
    return { ran: false, reason: 'error' };
  }
}
let streakReminderTimer = null;
function startStreakReminder() {
  if (streakReminderTimer) return streakReminderTimer;
  const t = setInterval(() => { runStreakReminders(); }, STREAK_REMINDER_CHECK_MS);
  if (t.unref) t.unref();
  streakReminderTimer = t;
  return t;
}

// ---------- Email verification (Resend) ----------
const CODE_TTL_MS = 10 * 60 * 1000;
const VERIFIED_TTL_MS = 30 * 60 * 1000;
const CODE_COOLDOWN_MS = 60 * 1000;
const CODE_MAX_ATTEMPTS = 5;
function sendResendEmail(to, subject, text) {
  return new Promise((resolve, reject) => {
    const key = process.env.RESEND_API_KEY;
    if (!key) return reject(new Error('Email sending is not set up yet.'));
    const body = JSON.stringify({ from: 'Duello <noreply@duellogame.com>', to: [to], subject, text, html: '<p>' + text.replace(/</g, '&lt;') + '</p>' });
    const req = https.request({ hostname: 'api.resend.com', path: '/emails', method: 'POST', headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) } }, (res) => {
      let data = '';
      res.on('data', c => { data += c; });
      res.on('end', () => {
        if (res.statusCode >= 200 && res.statusCode < 300) { try { resolve(JSON.parse(data || '{}')); } catch { resolve({}); } }
        else reject(new Error('Resend rejected the email (' + res.statusCode + ').'));
      });
    });
    req.on('error', reject);
    req.write(body); req.end();
  });
}
// Profile stats, ported from the main build: finished games only, from the
// games.state JSONB. A real-player game counts for BOTH players: the
// recipient's games are the rows where they are opponent_id, and every
// per-side stat below is read from that player's own side.
async function profileStatsFor(userId) {
  // v227: ORDER BY updated_at DESC — saveGameRow bumps updated_at on
  // every save, so this is most-recently-finished first (the same
  // order the finished-dates endpoint already reads as finishedAt).
  // The three averages below window over the most recent 30 games
  // in that order (v292, Jeff Dec 14, 2026: was 100); every other
  // stat stays all-time.
  const rows = (await q("SELECT id, state, bot_type, client_game_id, created_at, updated_at FROM games WHERE (user_id=$1 OR opponent_id=$1) AND state->>'status'='finished' ORDER BY updated_at DESC", [userId])).rows;
  function empty() { return { gamesPlayed: 0, wins: 0, losses: 0, draws: 0, avgGameScore: 0, highestGameScore: 0, highestGameScoreGameId: null, avgWordScore: 0, highestWordScore: 0, highestWord: '', highestWordGameId: null, highestWordMoveIndex: null, longestWord: '', longestWordLen: 0, longestWordGameId: null, longestWordMoveIndex: null, optimalMoves: 0, totalMoves: 0, optimalPct: 0, avgPuzzleScore: 0, uniqueWords: 0, uniqueWordsList: [], uniqueWordsListNoFish: [], uniqueWordsFirstPlayed: {}, uniqueTwoLetter: 0, uniqueThreeLetter: 0, twoLetterWords: [], threeLetterWords: [], wordsOver50: 0, wordsOver100: 0, wordsOver50List: [], wordsOver100List: [], bingos: 0, bingosList: [], tenLetterWords: [], tenLetterWordCount: 0, dictTwoLetter: [], dictThreeLetter: [] }; }
  // Record-word provenance (v128, item 6): which game and which move
  // a record word came from, so tapping it can open that board at
  // that move. The replay index is 1-based (moveLog[i] is replay
  // step i+1). A game with no moveLog (pre-v123) yields null, and
  // the client leaves that word unclickable instead of crashing.
  function findMoveIndex(g, mySide, pred) {
    const log = g && Array.isArray(g.moveLog) ? g.moveLog : null;
    if (!log) return null;
    for (let i = 0; i < log.length; i++) {
      const e = log[i];
      if (e && e.side === mySide && pred(e)) return i + 1;
    }
    return null;
  }
  // Personas and real players both count as humans everywhere stats
  // split by opponent: vsHumans is persona + real-player games,
  // vsBots is Doppelgänger + Fishstick, and aggregate counts every
  // game except for the exclusions below.
  // Fishstick (v335, Jeff Dec 21, 2026 — supersedes the v205 Nov 27,
  // 2026 rule, which counted only longest/best word): a Fishstick
  // game counts toward longest word, best word, ten-letter words,
  // 2/3-letter words, bingos, unique words, words over 50/100 and
  // highest game score. Games played, W-L, averages, optimal moves
  // and the chart series stay excluded for Fishstick, in aggregate
  // and vsBots. Elo is untouched by this (it still never moves on
  // Fishstick games).
  function scope(mode) {
    const isHumanGame = (g) => g.botType === 'persona' || g.botType === 'human';
    const skip = (g) => (mode === 'vsHumans' && !isHumanGame(g)) || (mode === 'vsBots' && isHumanGame(g));
    const st = empty(); let wordScoreSum = 0, wordCount = 0; const uniq = new Set(); const uniqNoFish = new Set(); const tenLetter = new Map(); const over50 = [], over100 = [], bingoList = [];
    // v336 (Jeff, Dec 21, 2026): first-played date per word (ms
    // since epoch, from the game's finished time) for the Unique
    // Words sort — earliest wins across games.
    const firstPlayed = {};
    const gs = [];
    for (const r of rows) {
      let g = r.state;
      if (typeof g === 'string') { try { g = JSON.parse(g); } catch { continue; } }
      if (!g.botType && r.bot_type) g.botType = r.bot_type;
      // v169: the row id is canonical. A synced offline game stores
      // state.id as the client-side placeholder 'offline-<id>' (the
      // app's local id, never a loadable game id), so trusting it put
      // that string into the stats' gameId and every tap on a record
      // word 404'd on GET /api/games/offline-... and fell back to the
      // game log. loadGameRow already overwrites with the row id
      // everywhere else; the stats loop is the one reader that did
      // not. (The old `if (!g.id)` only fired when state.id was
      // missing entirely, which never happens for synced games.)
      g.id = r.id;
      // v292: finish time (ms) for the Performance Charts series —
      // updated_at is the most-recently-finished order above.
      // v344 (Jeff, Dec 22, 2026 — first-played only): for a
      // synced offline game the row's updated_at is the SYNC time,
      // not the finish — the sync INSERT writes the client's true
      // finish (b.finishedAt) into created_at and leaves
      // updated_at at its now() default, so a game that sat
      // unsynced for days dated every word at the sync. A synced
      // row (client_game_id set) finishes at created_at; an online
      // row finishes at its last save (updated_at). Fall back to
      // updated_at whenever created_at is missing or unparseable.
      const syncFinMs = r.client_game_id && r.created_at ? new Date(r.created_at).getTime() : 0;
      g.finishedAtMs = (syncFinMs > 0 ? syncFinMs : (r.updated_at ? new Date(r.updated_at).getTime() : 0));
      gs.push(g);
    }
    // v227: the 30-window for the averages (v292: was 100). gs is
    // newest-first (ORDER BY updated_at DESC above), so the first
    // 30 non-Fishstick games in this scope are the most recent 30.
    // Only the averages use this set — gamesPlayed, W-L, bingos,
    // wordsOver50/100, uniqueWords, longest/best word and the
    // ten-letter list still accumulate over every game below.
    const windowIds = new Set();
    for (const g of gs) { if (skip(g)) continue; if (g.botType === 'fishstick') continue; if (windowIds.size >= 30) break; windowIds.add(g.id); }
    for (const g of gs) {
      if (skip(g)) continue;
      // v205/v206: Fishstick games reach here now, for the record
      // words below — longest word, best word (v205) and ten-letter
      // words (v206) — and, since v335, bingos, 50+/100+ words,
      // 2/3-letter words, unique words and highest game score. Only
      // games played, W-L and the averages window stay gated behind
      // !isFish.
      const isFish = g.botType === 'fishstick';
      // Which side this player was: the row owner is 'human', the
      // recipient of a real-player game is 'bot'. Every stat below
      // reads from that side, so both players' profiles agree.
      const mySide = (g.userId === userId) ? 'human' : 'bot';
      const oppSide = mySide === 'human' ? 'bot' : 'human';
      if (!isFish) {
        st.gamesPlayed++;
        if (g.winner === mySide) st.wins++; else if (g.winner === oppSide) st.losses++; else if (g.winner === 'draw') st.draws++;
        else if (g.reason === 'By forfeit') st.losses++; else if (g.scores[mySide] > g.scores[oppSide]) st.wins++; else if (g.scores[oppSide] > g.scores[mySide]) st.losses++; else st.draws++;
      }
      // v335 (Jeff, Dec 21, 2026): highest game score counts
      // Fishstick now — out of the !isFish gate (games played and
      // W-L above stay Fishstick-free).
      // v212 item 15: track WHICH game the highest score came
      // from, so the profile row can open it in review. Same
      // population as the stat itself (Fishstick included since
      // v335); g.id is the canonical row id (set from r.id above,
      // never a client 'offline-...' placeholder).
      const myScore = (g.scores && g.scores[mySide]) || 0;
      if (myScore > st.highestGameScore) { st.highestGameScore = myScore; st.highestGameScoreGameId = g.id; }
      const moves = (g.moves && g.moves[mySide]) || [];
      for (const m of moves) {
        // Word-score stats measure the PLAY's total, not one word
        // inside it: a play's points are its words plus any bonuses,
        // so a per-word max missed big plays entirely (an 83-point
        // play whose best single word was 40 never showed, and its
        // 50+ count never moved).
        const ms = m.score || 0;
        if (!isFish) {
          // v227: only the averages window — totalMoves,
          // optimalMoves and the word-score sum/count accumulate from
          // the most recent 30 games in this scope (windowIds, v292:
          // was 100). Bingos and wordsOver50/100 stay all-time.
          if (windowIds.has(g.id)) {
            st.totalMoves++;
            if (m.isOptimal) st.optimalMoves++;
            wordScoreSum += ms; wordCount++;
          }
        }
        // v335 (Jeff, Dec 21, 2026): bingos + 50+/100+ count
        // Fishstick now — out of the !isFish gate (the averages
        // window above stays Fishstick-free).
        // v275 (Jeff, Dec 9, 2026): DUELLO counts double when it
        // used all 6 tiles (bingo) and single when formed with
        // fewer (reuse); an ordinary bingo counts 1. mainWord is
        // the detector — the engine only awards the duello bonus
        // when the MAIN word is DUELLO.
        // v298 (Jeff, Dec 14, 2026): the Lifetime Bingos LIST —
        // one entry per bingo earned, same population as the count
        // (Fishstick included since v335). A DUELLO play with all 6
        // tiles earns 2 bingos and appears twice; `n` distinguishes
        // the pair so the client merge (which dedupes by
        // word|gameId|moveIndex) keeps both. Score is the play
        // total, same as the 50/100 lists. The count increments
        // even when mainWord is missing (same as the 50/100
        // counts); the list push needs the word, like the 50/100
        // lists.
        const bingoN = m.mainWord === 'DUELLO' ? (m.bingo ? 2 : 1) : (m.bingo ? 1 : 0);
        if (bingoN > 0) {
          st.bingos += bingoN;
          if (m.mainWord) {
            const idx = findMoveIndex(g, mySide, (e) => e.mainWord === m.mainWord && (e.score || 0) === ms);
            for (let b = 0; b < bingoN; b++) bingoList.push({ word: m.mainWord, score: ms, gameId: idx ? g.id : null, moveIndex: idx, n: b });
          }
        }
        // v295 (Jeff, Dec 14, 2026): the 50+/100+ word LISTS —
        // one entry per qualifying play (the counts count plays,
        // so the list length matches the count; a word that
        // scores 50+ in two games appears twice, once per game).
        // Same population as the counts (Fishstick included since
        // v335). Each entry carries the game's id + move index so
        // tapping it opens that move in review, ten-letter
        // precedent.
        if (ms >= 50) {
          st.wordsOver50++;
          const idx = findMoveIndex(g, mySide, (e) => e.mainWord === m.mainWord && (e.score || 0) === ms);
          if (m.mainWord) over50.push({ word: m.mainWord, score: ms, gameId: idx ? g.id : null, moveIndex: idx });
          if (ms >= 100) { st.wordsOver100++; if (m.mainWord) over100.push({ word: m.mainWord, score: ms, gameId: idx ? g.id : null, moveIndex: idx }); }
        }
        // Longest + best word: every game counts, Fishstick included
        // (v205). Ten-letter words too (v206). v335: bingos, 50+/100+,
        // 2/3-letter words, unique words and highest game score count
        // Fishstick too now.
        // v336 (Jeff, Dec 21, 2026 — Highest word score row would
        // not open its review): a record pinned to a game with no
        // resolvable move (pre-v123, no moveLog) stays untappable
        // forever under the strict `>` above — a newer game tying
        // the score never displaces it. On a tie, if the incumbent
        // has no game and this game resolves the move, take this
        // game: the word and score are unchanged, only the review
        // target heals. Newest-first iteration means the repair
        // fires for an older resolving game when the newest
        // record-holder has no moveLog.
        if (ms > st.highestWordScore) {
          st.highestWordScore = ms; st.highestWord = m.mainWord || '';
          const idx = findMoveIndex(g, mySide, (e) => e.mainWord === m.mainWord && (e.score || 0) === ms);
          st.highestWordGameId = idx ? g.id : null;
          st.highestWordMoveIndex = idx;
        } else if (ms === st.highestWordScore && ms > 0 && m.mainWord === st.highestWord && !st.highestWordGameId) {
          const idx = findMoveIndex(g, mySide, (e) => e.mainWord === m.mainWord && (e.score || 0) === ms);
          if (idx) { st.highestWordGameId = g.id; st.highestWordMoveIndex = idx; }
        }
        for (const w of (m.words || [])) {
          if (w.word && w.word.length > st.longestWordLen) {
            st.longestWordLen = w.word.length; st.longestWord = w.word;
            const idx = findMoveIndex(g, mySide, (e) => (e.words || []).some((x) => x.word === w.word));
            st.longestWordGameId = idx ? g.id : null;
            st.longestWordMoveIndex = idx;
          } else if (w.word && w.word.length === st.longestWordLen && st.longestWordLen > 0 && w.word === st.longestWord && !st.longestWordGameId) {
            // v336: same tie-repair as the best word above — a
            // longest word pinned to a moveLog-less game heals when
            // an older game with the same word resolves.
            const idx = findMoveIndex(g, mySide, (e) => (e.words || []).some((x) => x.word === w.word));
            if (idx) { st.longestWordGameId = g.id; st.longestWordMoveIndex = idx; }
          }
          // Ten-letter words count for Fishstick too (v206) — the
          // 10-letter row is a record list, like longest/best word.
          // uniqueWords stays gated: it is a volume stat, not a record.
          // v303 (Jeff, Dec 15, 2026): the entry carries the play's
          // score (ms, the play total — same number the 50/100/bingo
          // lists show) so the 10-letter list can render it, and the
          // game id even when the exact move can't be located (a
          // pre-v123 game has no moveLog, so findMoveIndex is null —
          // the tap then opens the game at the first move, v169).
          // Prefer an occurrence that resolves a move: gs is
          // newest-first, so without this a newer unresolvable game
          // would lock out an older clickable one.
          if (w.word && w.word.length === 10) {
            const idx = findMoveIndex(g, mySide, (e) => (e.words || []).some((x) => x.word === w.word));
            const cand = { gameId: g.id, moveIndex: idx, score: ms };
            const prev = tenLetter.get(w.word);
            if (!prev || (!prev.moveIndex && cand.moveIndex)) tenLetter.set(w.word, cand);
          }
          uniq.add(w.word);
          // v336: first-played date for the sort — the game's
          // finished time (finishedAtMs: created_at for synced
          // rows, updated_at otherwise — v344). A game
          // with no usable date leaves the word dateless (unknown)
          // rather than stamping 0.
          const fpT = g.finishedAtMs || 0;
          if (fpT > 0 && (!firstPlayed[w.word] || fpT < firstPlayed[w.word])) firstPlayed[w.word] = fpT;
          // v335: the non-Fishstick set — Say My Name / Vowel
          // Movement stay Fishstick-free, so the backfill reads
          // this list for them (see achievementsBackfillFor).
          if (!isFish) uniqNoFish.add(w.word);
        }
      }
    }
    // v292 (Jeff, Dec 14, 2026): per-game series for the
    // Performance Charts page — one [finishedAtMs, value] point
    // per game in this scope, oldest first, so the chart draws
    // left-to-right in time. The populations mirror the averages
    // exactly: non-Fishstick only (the !isFish gate — FS4/FS5
    // prove a Fishstick game adds no point, since they compare
    // the whole scope object), gameScore only clock-expired,
    // non-forfeit games (the avgGameScore population),
    // wordScore/optimalPct any game with a move. Unlike the
    // averages, the series are NOT windowed — the 1-month /
    // 1-year / all-time range filter on the chart does the
    // windowing at draw time.
    const series = { gameScore: [], wordScore: [], optimalPct: [] };
    for (const g of gs) {
      if (skip(g)) continue;
      if (g.botType === 'fishstick') continue;
      const mySide = (g.userId === userId) ? 'human' : 'bot';
      const t = g.finishedAtMs || 0;
      if (g.reason !== 'By forfeit' && g.reason !== 'By abandonment.' && g.clocks && g.clocks[mySide] <= 0) series.gameScore.push([t, (g.scores && g.scores[mySide]) || 0]);
      const moves = (g.moves && g.moves[mySide]) || [];
      if (moves.length) {
        let sum = 0, opt = 0;
        for (const m of moves) { sum += m.score || 0; if (m.isOptimal) opt++; }
        series.wordScore.push([t, Math.round(sum / moves.length * 10) / 10]);
        series.optimalPct.push([t, Math.round(opt / moves.length * 1000) / 10]);
      }
    }
    for (const k of Object.keys(series)) series[k].sort((a, b) => a[0] - b[0]);
    st.chartSeries = series;
    let totalScore = 0, played = 0;
    // Average game score counts only games where the player's own clock
    // fully expired — games ended early (forfeit, stalls) are excluded.
    // A forfeit is excluded even when the clock had already expired:
    // it counts as a game played, but never toward the average.
    // Fishstick games are excluded here too (v205): their clocks do
    // expire, but their scores never count toward any average.
    // v227: most recent 30 qualifying games only (v292: was 100) —
    // gs is newest-first, so stop once 30 clock-expired, non-forfeit,
    // non-Fishstick games have been counted.
    for (const g of gs) { if (played >= 30) break; if (skip(g)) continue; if (g.botType === 'fishstick') continue; if (g.reason === 'By forfeit' || g.reason === 'By abandonment.') continue; const mySide = (g.userId === userId) ? 'human' : 'bot'; if (!(g.clocks && g.clocks[mySide] <= 0)) continue; totalScore += (g.scores && g.scores[mySide]) || 0; played++; }
    st.avgGameScore = played ? Math.round(totalScore / played) : 0;
    st.avgWordScore = wordCount ? Math.round(wordScoreSum / wordCount * 10) / 10 : 0;
    st.optimalPct = st.totalMoves ? Math.round(st.optimalMoves / st.totalMoves * 1000) / 10 : 0;
    // v295 (Jeff, Dec 14, 2026 — standing rule): the played
    // unique-words SET, accurate to the CURRENT dictionary like the
    // 2/3-letter rows (v272). Words since removed from the
    // dictionary no longer count — the old v291 rule that kept them
    // ("counts every word ever played, including ones since
    // removed") is superseded. This is the server's WORDS set, so
    // every device sees the same numbers no matter how stale its
    // bundled dictionary is. Sorted, so the profile list and its
    // search share one order. Ten-letter precedent: the server
    // returns the words and the client unions its unsynced games
    // over them (filtered client-side against the live current
    // dictionary — see mergeProfileStats).
    const uniqCurrent = [...uniq].filter((w) => typeof w === 'string' && WORDS.has(w)).sort();
    st.uniqueWords = uniqCurrent.length;
    st.uniqueWordsList = uniqCurrent;
    // v336: first-played dates for the Unique Words sort — only
    // for words in the current-dictionary list (the sort screen
    // shows exactly this list); a word with no dated game is
    // absent (unknown) and sorts as oldest on the client.
    st.uniqueWordsFirstPlayed = {};
    for (const w of uniqCurrent) if (firstPlayed[w]) st.uniqueWordsFirstPlayed[w] = firstPlayed[w];
    // v335: the non-Fishstick unique-words list — Say My Name /
    // Vowel Movement stay Fishstick-free, so the backfill reads
    // this (see achievementsBackfillFor), never the list above.
    st.uniqueWordsListNoFish = [...uniqNoFish].filter((w) => typeof w === 'string' && WORDS.has(w)).sort();
    // v271 (Jeff, Dec 9, 2026): unique 2- and 3-letter words, derived
    // from the same uniq set — no second word scan.
    // v272 (Jeff, Dec 9, 2026): only count words still in the current
    // dictionary — past accepted words since removed (e.g. EE, JA, OO)
    // no longer count toward these two rows. v295 extends the same
    // rule to uniqueWords (see above).
    let two = 0, three = 0;
    for (const w of uniq) { if (!WORDS.has(w)) continue; if (w.length === 2) two++; else if (w.length === 3) three++; }
    st.uniqueTwoLetter = two; st.uniqueThreeLetter = three;
    // v291 (Jeff, Dec 14, 2026): the played 2/3-letter word SETS —
    // the same population as the counts above (Fishstick included
    // since v335 — uniq takes Fishstick words now — current
    // dictionary only), sorted, so the profile lists can show a ✅ per word.
    // Ten-letter precedent: the server returns the words and the
    // client unions its unsynced games over them. The typeof guard
    // matters: uniq can hold a non-string entry (an unguarded
    // w.word), and w.length would throw on it — the counts loop
    // above is safe only because WORDS.has runs first.
    st.twoLetterWords = [...uniq].filter((w) => typeof w === 'string' && w.length === 2 && WORDS.has(w)).sort();
    st.threeLetterWords = [...uniq].filter((w) => typeof w === 'string' && w.length === 3 && WORDS.has(w)).sort();
    st.tenLetterWords = [...tenLetter.entries()].sort((a, b) => a[0].localeCompare(b[0])).map(([word, prov]) => ({ word, gameId: prov.gameId, moveIndex: prov.moveIndex, score: prov.score }));
    // v295: the 50+/100+ lists. v300 (Jeff, Dec 14, 2026):
    // sorted by score, highest first — alphabetical only breaks
    // ties when one word qualifies twice at the same score.
    const byWordScore = (a, b) => (b.score || 0) - (a.score || 0) || a.word.localeCompare(b.word);
    st.wordsOver50List = over50.sort(byWordScore);
    st.wordsOver100List = over100.sort(byWordScore);
    // v298: the bingo list, same sort as the 50/100 lists.
    // List length == the bingo count by construction (one entry
    // per bingo earned, DUELLO 6-tile plays twice).
    st.bingosList = bingoList.sort(byWordScore);
    st.tenLetterWordCount = tenLetter.size;
    st.record = `${st.wins}W-${st.losses}L` + (st.draws ? `-${st.draws}D` : '');
    // v295: the current dictionary's 2/3-letter sets ride along so
    // the client can filter its local-only words against the CURRENT
    // dictionary instead of the possibly-stale one bundled on the
    // device. Same reference on every scope; the client only reads.
    st.dictTwoLetter = DICT_TWO_LETTER;
    st.dictThreeLetter = DICT_THREE_LETTER;
    return st;
  }
  // v227: Average puzzle score — most recent 30 solved puzzles
  // only (v292, Jeff Dec 14, 2026: was 100). Same SELECT shape as
  // harness FakePool serves it; solved_at is the first-solve time.
  // Rows with no scored word (best_score null) are excluded, and so
  // are rows with best_score 0 — a 0 means the puzzle was opened
  // but never played, and unplayed puzzles do not count toward the
  // average (Jeff, Dec 2, 2026). Any placed word scores above 0,
  // so a 0 can only mean "not played".
  // v242 (Jeff, Dec 4, 2026): best_score is raw POINTS, not a % —
  // averaging the points and displaying them as a % read Jeff's
  // ~40pt average as "40.0%". The average is of per-day
  // percentages (best / that day's optimal, clamped to 100 — the
  // same formula as the client's puzzleBestPct). A solve whose date
  // has no known optimal in PUZZLE_OPTIMAL is skipped: no % can be
  // computed for it. The 0/null exclusion above is unchanged — the
  // 0% was never the problem; the units were.
  // Puzzles have no bot/human scope, so all three scopes carry the
  // same value.
  let avgPuzzleScore = 0;
  const solves = (await q('SELECT date, placements, solved_at, best_score FROM daily_puzzle_solves WHERE user_id=$1 ORDER BY date', [userId])).rows || [];
  const scoredAll = solves.filter((s) => s && typeof s.best_score === 'number' && s.best_score > 0).sort((a, b) => {
    const ta = a.solved_at ? new Date(a.solved_at).getTime() : 0;
    const tb = b.solved_at ? new Date(b.solved_at).getTime() : 0;
    return (tb - ta) || String(b.date || '').localeCompare(String(a.date || ''));
  });
  const scored = scoredAll.slice(0, 30);
  const pcts = [];
  for (const s of scored) {
    const opt = PUZZLE_OPTIMAL.get(String(s.date || ''));
    if (typeof opt === 'number' && opt > 0) pcts.push(Math.min(100, s.best_score / opt * 100));
  }
  if (pcts.length) avgPuzzleScore = Math.round(pcts.reduce((a, b) => a + b, 0) / pcts.length * 10) / 10;
  // v292 (Jeff, Dec 14, 2026): per-puzzle series for the
  // Performance Charts page — one [solvedAtMs, pct] point per
  // scored solve, oldest first, all history (the last-30 average
  // above windows only the average). Same population and %
  // formula as the average: best_score > 0, known optimal,
  // clamped to 100. Puzzles have no scope, so all three scopes
  // carry the same series (like avgPuzzleScore).
  const puzzleSeries = [];
  for (const s of scoredAll) {
    const opt = PUZZLE_OPTIMAL.get(String(s.date || ''));
    if (typeof opt !== 'number' || opt <= 0) continue;
    const t = s.solved_at ? new Date(s.solved_at).getTime() : (s.date ? Date.parse(String(s.date)) : 0);
    puzzleSeries.push([t, Math.round(Math.min(100, s.best_score / opt * 100) * 10) / 10]);
  }
  puzzleSeries.sort((a, b) => a[0] - b[0]);
  const out = { aggregate: scope('aggregate'), vsBots: scope('vsBots'), vsHumans: scope('vsHumans') };
  for (const s of [out.aggregate, out.vsBots, out.vsHumans]) { s.avgPuzzleScore = avgPuzzleScore; s.chartSeries.puzzleScore = puzzleSeries; }
  return out;
}

// v334 (Jeff, Dec 21, 2026 — Achievements): the server-side
// backfill scan. The client cannot see full game history (it
// pages /api/games 25 at a time), so the per-game achievements
// can only be proven here, from the stored rows — the same rows
// profileStatsFor reads. Returns the ids this user already
// qualifies for. Deliberately separate from profileStatsFor (its
// scope objects are harness-compared whole; this returns only
// ids). Puzzle Pro is NOT here: no solve duration is stored
// anywhere (the server has solved_at, the client has the window
// start) — the client backfills it from its local puzzle store.
// Populations mirror the profile stats (v335, Jeff Dec 21, 2026):
// Break 200/300/400, Pair-Fectionist, Halfway Hero, Trifecta,
// Perfect 10 and Centurion count Fishstick, like the counted
// stats; Say My Name, Vowel Movement, Alpha and Optimus Prime
// stay Fishstick-free. The result/end-state feats (Photo Finish,
// Artist, Game Breaker, Comeback Kid, Buzzer Beater, Angler)
// count every game type; Giant Slayer is the exception — gated
// against Fishstick (v336, Jeff Dec 21, 2026): a Fishstick win
// never earns it, backfill included. The result feats (Photo
// Finish, Giant Slayer, Buzzer Beater, Angler) require the game
// to have ended by play, not by forfeit/abandonment/leave. Games
// without a moveLog (pre-v123) or without clock snapshots in it
// (pre-v126) cannot prove the moveLog feats, and games without
// eloBefore snapshots (pre-v207) cannot prove Giant Slayer —
// those stay unearned until a newer game proves them.
const ACHIEVEMENT_IDS = ['break200', 'break300', 'break400', 'pair-fectionist', 'halfway-hero', 'trifecta', 'say-my-name', 'game-breaker', 'comeback-kid', 'perfect-10', 'centurion', 'vowel-movement', 'buzzer-beater', 'photo-finish', 'artist', 'giant-slayer', 'angler', 'optimus-prime', 'puzzle-pro', 'seven-straight', 'dirty-30', '100-piece', 'alpha'];
async function achievementsBackfillFor(userId) {
  const earned = new Set();
  const rows = (await q("SELECT id, state, bot_type, updated_at FROM games WHERE (user_id=$1 OR opponent_id=$1) AND state->>'status'='finished' ORDER BY updated_at DESC", [userId])).rows || [];
  const uniq = new Set();
  let highestGameScore = 0, longestWordLen = 0, highestWordScore = 0;
  let hasVowel4Word = false, hasDuello = false;
  const hasVowel4 = (w) => { const s = new Set(); for (const ch of String(w || '')) if ('AEIOU'.includes(ch)) s.add(ch); return s.size >= 4; };
  for (const r of rows) {
    let g = r.state;
    if (typeof g === 'string') { try { g = JSON.parse(g); } catch { continue; } }
    if (!g.botType && r.bot_type) g.botType = r.bot_type;
    g.id = r.id;
    const isFish = g.botType === 'fishstick';
    const mySide = (g.userId === userId) ? 'human' : 'bot';
    const oppSide = mySide === 'human' ? 'bot' : 'human';
    const myScore = (g.scores && g.scores[mySide]) || 0;
    const oppScore = (g.scores && g.scores[oppSide]) || 0;
    const moves = (g.moves && g.moves[mySide]) || [];
    const log = Array.isArray(g.moveLog) ? g.moveLog : [];
    const endedByPlay = !(g.reason === 'By forfeit' || g.reason === 'By abandonment.' || (typeof g.reason === 'string' && g.reason.endsWith('left the game.')));
    // v335: highest game score counts Fishstick now (Break
    // 200/300/400), and the uniq set takes Fishstick words (the
    // 2/3-letter counts). Say My Name / Vowel Movement stay
    // Fishstick-free — DUELLO and 4-vowel words only count from
    // non-Fishstick games. Alpha and Optimus Prime stay
    // Fishstick-free too.
    if (myScore > highestGameScore) highestGameScore = myScore;
    for (const m of moves) for (const w of (m.words || [])) {
      if (w.word && WORDS.has(w.word)) {
        uniq.add(w.word);
        if (!isFish) {
          if (w.word === 'DUELLO') hasDuello = true;
          if (hasVowel4(w.word)) hasVowel4Word = true;
        }
      }
    }
    if (!isFish) {
      // Alpha: every letter placed by me in one game (placements,
      // not words formed — a word built off the opponent's tiles
      // does not count their letters as mine).
      const letters = new Set();
      for (const e of log) if (e.side === mySide) for (const p of (e.placements || [])) letters.add(p.letter);
      if (letters.size >= 26) earned.add('alpha');
      let opt = 0; for (const m of moves) if (m.isOptimal) opt++;
      if (opt >= 10) earned.add('optimus-prime');
    }
    // Longest + best word: every game counts, Fishstick included.
    for (const m of moves) {
      const ms = m.score || 0;
      if (ms > highestWordScore) highestWordScore = ms;
      for (const w of (m.words || [])) if (w.word && w.word.length > longestWordLen) longestWordLen = w.word.length;
    }
    if (endedByPlay && g.winner === mySide && myScore - oppScore === 1) earned.add('photo-finish');
    if (g.winner === 'draw') earned.add('artist');
    if (endedByPlay && g.botType === 'fishstick' && g.winner === mySide) earned.add('angler');
    // v336 (Jeff, Dec 21, 2026): Giant Slayer is gated against
    // Fishstick — a Fishstick win never earns it, even with
    // eloBefore snapshots (player Elo vs 3000). The gate is
    // !isFish on the whole block, mirroring achEvaluateGame.
    if (!isFish && endedByPlay && g.winner === mySide && g.eloBeforeHuman != null && g.eloBeforeBot != null) {
      const myBefore = mySide === 'human' ? g.eloBeforeHuman : g.eloBeforeBot;
      const oppBefore = mySide === 'human' ? g.eloBeforeBot : g.eloBeforeHuman;
      if ((oppBefore - myBefore) >= 300) earned.add('giant-slayer');
    }
    if (log.length) {
      const last = log[log.length - 1];
      if (last && last.passed && last.noMoves) {
        let totalLetters = 0;
        for (const e of log) totalLetters += (e.placements || []).length;
        if (totalLetters <= 25) earned.add('game-breaker');
      }
      let lastReal = null;
      for (let i = log.length - 1; i >= 0; i--) { if (log[i] && !log[i].passed && (log[i].placements || []).length) { lastReal = log[i]; break; } }
      if (endedByPlay && lastReal && lastReal.side === mySide && g.winner === mySide && lastReal.clocks && typeof lastReal.clocks[mySide] === 'number' && lastReal.clocks[mySide] < 1000) earned.add('buzzer-beater');
      // Comeback Kid: a move played at 0:00 that erases a deficit
      // which had reached 50+ earlier in the game. The entry's
      // clocks are the post-move snapshot, so 0 means the move was
      // played while the clock was already at 0 (byoyomi).
      let myCum = 0, oppCum = 0, maxDeficit = 0;
      for (const e of log) {
        if (e.side === mySide) myCum += (e.score || 0); else oppCum += (e.score || 0);
        const deficit = oppCum - myCum;
        if (e.side === mySide && !e.passed && (e.placements || []).length) {
          if (maxDeficit >= 50 && deficit <= 0 && e.clocks && e.clocks[mySide] === 0) earned.add('comeback-kid');
        }
        if (deficit > maxDeficit) maxDeficit = deficit;
      }
    }
  }
  if (highestGameScore >= 200) earned.add('break200');
  if (highestGameScore >= 300) earned.add('break300');
  if (highestGameScore >= 400) earned.add('break400');
  let two = 0, three = 0;
  for (const w of uniq) { if (w.length === 2) two++; else if (w.length === 3) three++; }
  if (two >= 109) earned.add('pair-fectionist');
  if (three >= 548) earned.add('halfway-hero');
  if (three >= 1095) earned.add('trifecta');
  if (hasDuello) earned.add('say-my-name');
  if (hasVowel4Word) earned.add('vowel-movement');
  if (longestWordLen >= 10) earned.add('perfect-10');
  if (highestWordScore >= 100) earned.add('centurion');
  // Puzzle streaks: max consecutive run of played days
  // (best_score > 0 = a word was played that day, same population
  // as the Average Daily Puzzle). A run anywhere in history
  // counts — the achievement is having done it, not currently
  // doing it.
  const solves = (await q('SELECT date FROM daily_puzzle_solves WHERE user_id=$1 AND best_score > 0 ORDER BY date', [userId])).rows || [];
  let maxRun = 0, run = 0, prev = null;
  for (const s of solves) {
    const d = String(s.date || '');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) continue;
    if (prev) {
      const prevMs = Date.parse(prev + 'T00:00:00Z'), curMs = Date.parse(d + 'T00:00:00Z');
      run = (curMs - prevMs === 86400000) ? run + 1 : 1;
    } else run = 1;
    if (run > maxRun) maxRun = run;
    prev = d;
  }
  if (maxRun >= 7) earned.add('seven-straight');
  if (maxRun >= 30) earned.add('dirty-30');
  if (maxRun >= 100) earned.add('100-piece');
  return [...earned];
}


// ---------- Game state ----------
function newGame(user, botType, persona, opponent) {
  const botElo = botType === 'fishstick' ? 3000 : botType === 'persona' ? persona.elo : botType === 'human' ? opponent.elo : user.elo;
  const premiums = makePremiums();
  const board = emptyBoard();
  board.__premiums = premiums; // solver reads premiums from here; stripped on save/serialize
  // v285: who moves first is random in a fresh game, and it is
  // recorded (firstTurnSide) so a Play Again rematch can alternate
  // it even if this game ends before anyone actually moves. The
  // rematch accept overwrites turn + firstTurnSide together.
  const firstTurnSide = Math.random() < 0.5 ? 'human' : 'bot';
  const game = {
    userId: user.id, botType, botElo, version: 1,
    persona: persona ? { id: persona.id, username: persona.username, firstName: persona.first_name, lastName: persona.last_name, photoData: persona.photo_url, pro: !!persona.pro } : null,
    // Real-player games: the recipient is the 'bot' side of the
    // stored state (their rack, score, clock, and moves all live
    // there), and the viewer flip in serializeGame shows each player
    // their own side. challenger/opponent carry the public info each
    // side needs to name the other; humanElo is the challenger's Elo
    // at creation, so the recipient sees it as the opponent's Elo.
    opponentId: botType === 'human' ? opponent.id : null,
    opponent: botType === 'human' ? { username: opponent.username, firstName: opponent.first_name, lastName: opponent.last_name, photoData: opponent.photo_data || null, pro: !!opponent.pro } : null,
    challenger: botType === 'human' ? { username: user.username, firstName: user.first_name, lastName: user.last_name, photoData: user.photo_data || null, pro: !!user.pro } : null,
    humanElo: botType === 'human' ? user.elo : null,
    personaFinalMoveDone: false, personaFinalMovePending: false,
    board, premiums,
    humanRack: drawRack(), botRack: drawRack(),
    scores: { human: 0, bot: 0 },
    clocks: { human: 240000, bot: 240000 },
    turn: firstTurnSide, firstTurnSide,
    turnStartedAt: Date.now(),
    // Bot think: bot does NOT move instantly. Client shows a 5s wind-down,
    // then fetches; the server only runs the bot once think time has elapsed.
    botThinkUntil: null, botThinkMs: null,
    status: 'active', reason: null,
    consecutivePasses: 0, consecutiveNoMoves: 0,
    moves: { human: [], bot: [] },
    // Chronological move log for replay (v123): every placed move, in
    // the order played, with its placements — so the board at any
    // step can be rebuilt (empty board + placements of moves[0..i]).
    // Passes change no tiles, so they are not logged. Populated by
    // applyMove (server) and applyLocalMove (client, offline games).
    // Old games have no log; their replay arrows are disabled.
    moveLog: [],
    // v215: the per-move rack log for game reviews — the rack BEFORE
    // each placed move, in the same order as moveLog, so plays[i]
    // is the rack moveLog[i]'s move was played from. Populated by
    // applyMove (server games) and stored from the validated sync
    // payload (offline bot games); read back by serializeGame for
    // finished games only. Old rows have no log.
    plays: [],
    // v211: the online shot-clock reset signal — an incrementing
    // sequence + the mover's side, stamped by applyMove (plays) and
    // the pass endpoint (manual passes). serializeGame always sends
    // both (flipped per viewer); the client's tick resets the 9s
    // countdown when the sequence grows with the countdown side as
    // the mover. Old rows have neither field (read as 0 / null).
    moveSeq: 0, lastMoveSide: null,
    // Leave (v123): when a player Leaves (out of time + losing), the
    // leaver is recorded here and the game stays active for the
    // opponent to play out. Null until someone leaves.
    leftBy: null,
    lastCells: [], lastPlacedCells: [], lastWord: null, lastScore: null, lastBy: null,
    lastHuman: null, lastBot: null,
    eloDeltaHuman: null, eloDeltaBot: null, eloAfterHuman: null, eloAfterBot: null,
    // v207 (Jeff, Nov 27, 2026): the Elo each side carried INTO this
    // game (pre-game Elo). Set at finish time, before the Elo update
    // is applied, and rendered by the Game History review instead of
    // the players' current Elo. Legacy rows have nulls and fall back.
    eloBeforeHuman: null, eloBeforeBot: null,
  };
  // A real opponent never thinks: no bot think is ever armed for a
  // human game, whichever side starts.
  if (game.turn === 'bot' && botType !== 'human') { game.botThinkMs = botThinkMsFor(game); game.botThinkUntil = Date.now() + game.botThinkMs; }
  return game;
}
// v285: the user id who moved (or was to move) first in a stored
// human game. New games record firstTurnSide; older rows infer it
// from the first moveLog entry (passes are logged too, so the
// first entry is the first actor). Null when neither exists (a
// pre-v285 game that ended before any action) — the rematch then
// keeps its random first mover.
function firstMoverUserId(row, state) {
  const st = state || {};
  let side = st.firstTurnSide;
  if (side !== 'human' && side !== 'bot') {
    const first = Array.isArray(st.moveLog) ? st.moveLog[0] : null;
    side = first && first.side;
  }
  if (side === 'human') return row.user_id != null ? row.user_id : st.userId;
  if (side === 'bot') return row.opponent_id != null ? row.opponent_id : st.opponentId;
  return null;
}
function stripBoard(board) { return board.map(row => row.slice()); }
function isFreshGame(game) {
  const hm = (game.moves && game.moves.human) || [];
  const bm = (game.moves && game.moves.bot) || [];
  return !game.started && !hm.length && !bm.length && !game.lastHuman && !game.lastBot;
}
function serializeGame(game, user) {
  const now = Date.now();
  // A real-player game is stored challenger-vs-opponent, but each
  // viewer sees themself as the 'human' side: racks, scores, clocks,
  // last plays, Elo deltas, and the turn all flip for the opponent,
  // so the whole client renders unchanged. Bot games never flip.
  const isOpponent = game.botType === 'human' && game.opponentId === user.id;
  const flipSide = (s) => isOpponent ? (s === 'human' ? 'bot' : 'human') : s;
  let clockHuman = game.clocks.human, clockBot = game.clocks.bot;
  // Fresh games show 4:00/4:00 until /start, no matter how long the
  // create round-trip or the countdown took. This is the server half of
  // the 4:59 glitch: serialize used to subtract create-to-now elapsed.
  if (isFreshGame(game)) { clockHuman = 240000; clockBot = 240000; }
  else if (game.status === 'active') {
    const elapsed = now - game.turnStartedAt;
    if (game.turn === 'human') clockHuman = Math.max(0, clockHuman - elapsed);
    else clockBot = Math.max(0, clockBot - elapsed);
  }
  return {
    id: game.id, botType: game.botType,
    // The opponent viewer sees the challenger's Elo (after the game,
    // their after-Elo) where the challenger sees the opponent's.
    botElo: isOpponent ? (game.eloAfterHuman ?? game.humanElo) : game.botElo,
    persona: game.persona || null,
    // The other real player, human games only; bot games keep the
    // existing persona/botType display. Flipped per viewer.
    opponent: game.botType === 'human' ? (isOpponent ? (game.challenger || null) : (game.opponent || null)) : null,
    board: stripBoard(game.board), premiums: game.premiums,
    // A synced offline game stores botRackCount, not botRack (the
    // bot's rack never leaves the device), so serialize must not
    // read game.botRack.length on a row that has none — that threw
    // and made a Game History tap do nothing at all (v124).
    humanRack: isOpponent ? (game.botRack || []) : (game.humanRack || []),
    botRackCount: isOpponent ? (game.humanRack ? game.humanRack.length : 0) : (game.botRack ? game.botRack.length : (typeof game.botRackCount === 'number' ? game.botRackCount : 0)),
    scores: { human: isOpponent ? game.scores.bot : game.scores.human, bot: isOpponent ? game.scores.human : game.scores.bot },
    clocks: { human: isOpponent ? clockBot : clockHuman, bot: isOpponent ? clockHuman : clockBot, turn: flipSide(game.turn), turnStartedAt: game.turnStartedAt },
    // v334: the timeout-moment clocks for the game-review timeout
    // step (see settleClock). Stored terms: `human` is the stored
    // bot's remaining ms when the stored human's clock hit 0. The
    // opponent viewer timed out on the stored 'bot' side, so the
    // keys flip for them — the viewer always reads their own
    // timeout under `human`.
    timeoutClocks: game.timeoutClocks ? (isOpponent ? { human: game.timeoutClocks.bot ?? null, bot: game.timeoutClocks.human ?? null } : { human: game.timeoutClocks.human ?? null, bot: game.timeoutClocks.bot ?? null }) : undefined,
    botThinkUntil: game.botType === 'human' ? null : (game.botThinkUntil || null),
    // Relative remaining time, not just the absolute server timestamp: the
    // client must never compare a Render server clock to the phone clock
    // (skew there added a second poll and pushed the perceived think to ~7s).
    botThinkRemainingMs: game.botType === 'human' ? null : (game.botThinkUntil ? Math.max(0, game.botThinkUntil - now) : null),
    botThinkMs: game.botType === 'human' ? null : (game.botThinkMs || null),
    // v211: the move sequence (see newGame) — always sent, even for
    // active games, so the client's tick can reset the shot clock
    // when the countdown player moves. The side flips per viewer,
    // like lastBy/scores/clocks above; old rows read as 0 / null.
    moveSeq: game.moveSeq || 0,
    lastMoveSide: game.lastMoveSide ? flipSide(game.lastMoveSide) : null,
    reason: game.reason,
    lastCells: game.lastCells, lastPlacedCells: game.lastPlacedCells, lastWord: game.lastWord, lastScore: game.lastScore, lastBy: game.lastBy ? flipSide(game.lastBy) : null,
    lastHuman: isOpponent ? game.lastBot : game.lastHuman,
    lastBot: isOpponent ? game.lastHuman : game.lastBot,
    eloDeltaHuman: isOpponent ? game.eloDeltaBot : game.eloDeltaHuman,
    eloDeltaBot: isOpponent ? game.eloDeltaHuman : game.eloDeltaBot,
    eloAfterHuman: isOpponent ? game.eloAfterBot : game.eloAfterHuman,
    eloAfterBot: isOpponent ? game.eloAfterHuman : game.eloAfterBot,
    eloBeforeHuman: isOpponent ? game.eloBeforeBot : game.eloBeforeHuman,
    eloBeforeBot: isOpponent ? game.eloBeforeHuman : game.eloBeforeBot,
    isFirst: boardIsEmpty(game.board),
    player: { firstName: user.first_name, username: user.username, elo: user.elo },
    // The shared countdown (real-player games): how long until the
    // 5-second countdown ends, as a RELATIVE remaining time computed
    // here on the server clock — the client must never compare a
    // Render server timestamp to the phone clock (that skew added a
    // phantom second to bot thinks in v78). Null until both players
    // have loaded the game; started tells a late joiner the countdown
    // is already over and the clocks are running.
    countdownRemainingMs: game.countdownEndsAt ? Math.max(0, game.countdownEndsAt - now) : null,
    started: !!game.started,
    // Replay (v123): the chronological move log, only once the game
    // is finished — the replay is a post-game view, and sending the
    // log on every 1s poll would bloat it. Old games have no log.
    // Per-player clock rewind (v128, item 1): the log is flipped
    // for the opponent viewer, same rule as the scores and clocks
    // above — each entry's side and clocks are in viewer terms, so
    // the replay attributes every move (and its clock) to the right
    // player whichever side is viewing. Placements and words are
    // board data and need no flip.
    moveLog: game.status === 'finished' ? (game.moveLog || []).map((e) => isOpponent ? { ...e, side: e.side === 'human' ? 'bot' : 'human', clocks: e.clocks ? { human: e.clocks.bot, bot: e.clocks.human } : e.clocks } : e) : undefined,
    // v215: the per-move rack log for game reviews (future games
    // only) — same finished-only rule as moveLog, same per-viewer
    // side flip (the rack itself is the mover's and needs no flip).
    // Only sent when it aligns with moveLog (same number of real
    // moves — v222 pass steps are in moveLog only, with no rack
    // entry), so a legacy partial log never reaches the client.
    // Past games have no log and get nothing — their review shows
    // empty tiles.
    // v225b (Jeff, Dec 1, 2026 — game 428): count REAL moves by
    // placements, not by the absence of a passed flag — a pass
    // stripped by a pre-fix sync payload has no passed flag but
    // still has placements: [], so the old non-pass count withheld
    // plays for the whole review. A genuine mismatch still
    // withholds: real moves always have >= 1 placement.
    plays: game.status === 'finished' && Array.isArray(game.plays) && Array.isArray(game.moveLog) && game.plays.length === game.moveLog.filter((e) => e && Array.isArray(e.placements) && e.placements.length).length ? game.plays.map((e) => isOpponent ? { ...e, side: e.side === 'human' ? 'bot' : 'human' } : e) : undefined,
    // Presence (v123, item 2): whether the real opponent is
    // currently connected (seen within 10s). The client fades their
    // pfp grey while they are gone. Human games only.
    opponentConnected: game.botType === 'human' ? presenceOpponentConnected(game, user) : undefined,
    // Leave (v123, item 3): the side that left, in stored terms.
    // The leaver sees the game as finished (they are done); the
    // opponent still sees it active and keeps playing it out.
    leftBy: game.leftBy || null,
    opponentLeft: game.botType === 'human' && !!game.leftBy ? (gameSides(game, user).oppSide === game.leftBy) : undefined,
    status: game.leftBy && gameSides(game, user).mySide === game.leftBy ? 'finished' : game.status,
  };
}
// Live game streams (SSE): gameId -> Set of {res, user}. Every save of a
// game row pushes the fresh serialized state to that game's subscribers,
// so the other player in a real 1v1 sees a move the instant it lands
// instead of on their next poll. Bot games have no subscribers (their
// client never opens a stream), so those broadcasts are no-ops. A
// broadcast must never fail a save: each subscriber write is guarded.
const gameSubscribers = new Map();
function broadcastGame(game) {
  try {
    const subs = gameSubscribers.get(game.id);
    if (!subs || subs.size === 0) return;
    for (const sub of [...subs]) {
      try {
        const out = serializeGame(game, sub.user);
        if (game.status === 'finished') { const { isOpp } = gameSides(game, sub.user); out.stats = gameStatsPayload(game, isOpp); }
        sub.res.write(`event: game\ndata: ${JSON.stringify(out)}\n\n`);
      } catch {}
    }
  } catch {}
}
// Presence / disconnect (v123, item 2): real-player games only. The
// client heartbeats (POST /api/games/:id/heartbeat, every 5s) and every
// game GET/play also counts as seen, so a player who loses their
// connection or closes the app stops being seen within seconds. The
// map is in-memory only (a restart just means "connected" until the
// next heartbeat) and keyed by game id; entries are pruned when the
// game is finished. The 30s exit rule only runs once the game has
// started — before that, the countdown fallback handles a no-show.
const PRESENCE_GONE_MS = 30000; // unseen this long -> exits the game
const PRESENCE_FADE_MS = 10000; // unseen this long -> pfp fades grey
const presenceByGame = new Map(); // gameId -> { challengerId, opponentId, lastSeen: { [userId]: ms } }
function presenceTouch(game, userId) {
  // v240: persona games track presence too — the human is the only
  // real player, and their lastSeen is what presenceCheckSelfExit
  // compares on return. Without this a 30s+ absence on the human's
  // own turn in a persona game could never forfeit them (no lastSeen
  // was ever recorded). Human games unchanged.
  if (!game || (game.botType !== 'human' && game.botType !== 'persona')) return;
  let p = presenceByGame.get(game.id);
  if (!p) { p = { challengerId: game.userId, opponentId: game.opponentId, lastSeen: {} }; presenceByGame.set(game.id, p); }
  p.lastSeen[userId] = Date.now();
}
function presenceOpponentConnected(game, user) {
  // True unless the opponent has been unseen for >10s. No entry (or
  // no opponent timestamp yet) means "connected" — a fresh game must
  // never start faded.
  if (!game || game.botType !== 'human') return true;
  const p = presenceByGame.get(game.id);
  if (!p) return true;
  const { isOpp } = gameSides(game, user);
  const oppId = isOpp ? game.userId : game.opponentId;
  const seen = p.lastSeen[oppId];
  if (!seen) return true;
  return Date.now() - seen <= PRESENCE_FADE_MS;
}
function presenceOpponentGoneMs(game, user) {
  // Milliseconds since the opponent was last seen, or 0 if unknown.
  if (!game || game.botType !== 'human') return 0;
  const p = presenceByGame.get(game.id);
  if (!p) return 0;
  const { isOpp } = gameSides(game, user);
  const oppId = isOpp ? game.userId : game.opponentId;
  const seen = p.lastSeen[oppId];
  return seen ? Date.now() - seen : 0;
}
// v283 (Jeff, Dec 11, 2026): abandonment never triggers for a
// player who is out of time when the check fires — the same as
// hitting Exit, the other player plays on as normal until their
// shot clock or clock expires, and the game ends by score with
// normal Elo (not "By abandonment."). The clock that counts is
// the EFFECTIVE one at check time: the stored value minus the
// elapsed turn time when it is that side's turn, so a clock that
// hit 0 while the player was away is exempt too. A leaver who
// still has time forfeits exactly as before.
function effectiveClockMs(game, side) {
  let ms = (game.clocks && game.clocks[side]) || 0;
  if (game.status === 'active' && game.started && game.turn === side && game.turnStartedAt) {
    ms -= Math.max(0, Date.now() - game.turnStartedAt);
  }
  return Math.max(0, ms);
}
async function presenceCheckExit(game, user) {
  // Called on every game request (GET/heartbeat/actions) for a started
  // active human game: if the OPPONENT has been unseen for >30s, they
  // exit — the game ends, they lose, and the reason names them. The
  // caller (the remaining player) wins. Returns true if it ended the
  // game. The leaver's own requests never trigger their own exit
  // (their touch above just ran), and a game with a recorded Leave
  // (leftBy) is already decided, so it is never re-ended here.
  if (!game || game.botType !== 'human' || game.status !== 'active' || !game.started || game.leftBy) return false;
  const goneMs = presenceOpponentGoneMs(game, user);
  if (goneMs <= PRESENCE_GONE_MS) return false;
  const { isOpp, mySide, oppSide } = gameSides(game, user);
  // v283: the absent opponent is out of time — no abandonment.
  // The caller plays on (the GET dead-turn flip hands them the
  // turn if it was sitting on the leaver, their client shot clock
  // or clock expiry ends it by score).
  if (effectiveClockMs(game, oppSide) <= 0) return false;
  const leaverId = isOpp ? game.userId : game.opponentId;
  const leaver = (await q('SELECT first_name, username FROM users WHERE id=$1', [leaverId])).rows[0];
  const name = (leaver && leaver.first_name) || (leaver && leaver.username) || 'Your opponent';
  // v193: log the exit (diagnostics only — the 30s rule itself is
  // unchanged). Jeff's Nov 24 report was "games were not in sync"
  // with challenges rarely landing; if a game ends here, the log
  // says which game, who vanished, and for how long, so a flap
  // (a phone briefly backgrounded) reads differently from a real
  // exit.
  console.log(`Presence exit: game ${game.id}, player ${leaverId} (${name}) unseen ${Math.round(goneMs / 1000)}s, ended by ${user.id}`);
  // The remaining player (mySide) wins; the absent player loses.
  // v239: the stat window names the forfeit "By abandonment."
  await endGame(game, user, 'By abandonment.', mySide);
  presenceByGame.delete(game.id);
  broadcastGame(game);
  return true;
}
// v239: abandonment by the REQUESTING player themself. presenceCheckExit
// only ends the game when the OPPONENT is gone; it never fires for the
// player making the request (their touch just ran). But a player who
// returns after 30s+ out has abandoned the game just as surely —
// without this, a leaver who returns first escapes the forfeit, and
// a persona game (whose only real player is the requester) could
// never be forfeited at all. Reads the player's own lastSeen BEFORE
// the touch below updates it; if the gap is >30s in a started active
// game, they forfeit ("By abandonment.") and the other side wins.
// Only for games with a real player who can abandon: human games and
// persona games (a bot game has no presence; the client handles it).
async function presenceCheckSelfExit(game, user) {
  if (!game || (game.botType !== 'human' && game.botType !== 'persona') || game.status !== 'active' || !game.started) return false;
  const p = presenceByGame.get(game.id);
  if (!p) return false;
  const seen = p.lastSeen[user.id];
  if (!seen || Date.now() - seen <= PRESENCE_GONE_MS) return false;
  const { mySide } = gameSides(game, user);
  // v283: the returning player is out of time — no abandonment;
  // the opponent plays on and the game ends by score. In a
  // persona game the persona could not move while the human was
  // away (no requests drive it), so its turn is re-armed from
  // the return: settling the whole absence against its clock
  // would zero it before it ever moved, denying the play-out.
  // The re-arm is saved here because a heartbeat may be the
  // first request back, and its touch would otherwise erase the
  // absence evidence before the game GET. Human games are NOT
  // re-armed — the opponent's clock ran in real time.
  if (effectiveClockMs(game, mySide) <= 0) {
    if (game.botType === 'persona' && game.turn === 'bot' && game.clocks.bot > 0) {
      game.turnStartedAt = Date.now();
      game.botThinkMs = botThinkMsFor(game);
      game.botThinkUntil = Date.now() + game.botThinkMs;
      await saveGameRow(game, { guarded: true });
    }
    return false;
  }
  const winnerSide = mySide === 'human' ? 'bot' : 'human';
  console.log(`Presence self-exit: game ${game.id}, player ${user.id} unseen ${Math.round((Date.now() - seen) / 1000)}s, forfeited by abandonment.`);
  await endGame(game, user, 'By abandonment.', winnerSide);
  presenceByGame.delete(game.id);
  broadcastGame(game);
  return true;
}
// Voiding stranded games (v194): an "In progress" game you're not in
// should be impossible — the 30s presence exit only fires once a game
// has started AND the remaining player keeps requesting, so a game
// where a side never entered (or both sides walked away) sat active
// forever and showed up as a Resume row. A voided game is a distinct
// terminal state: it never finished, so it appears in no finished
// list, moves no Elo, and writes no stats or elo_history (only
// endGame does that, and voiding never calls it).
//   N = 5 minutes for a game that never started: accept -> enter ->
//   countdown -> /start completes in ~30s, so 5 minutes is 10x
//   headroom; a game still unstarted after that had a side that
//   never arrived.
//   M = 60 minutes with no save at all (updated_at): anyone on the
//   game screen saves at least every few seconds (1s poll, plays,
//   passes), so an hour of silence means both players walked away.
//   Presence already decides shorter absences when one side returns.
// Thresholds are overridable so the harness can shrink them.
let VOID_NEVER_STARTED_MS = 5 * 60 * 1000;
let VOID_ABANDONED_MS = 60 * 60 * 1000;
const VOID_SWEEP_EVERY_MS = 60 * 1000;
async function voidStaleGames(opts = {}) {
  const neverStartedMs = opts.neverStartedMs ?? VOID_NEVER_STARTED_MS;
  const abandonedMs = opts.abandonedMs ?? VOID_ABANDONED_MS;
  try {
    const neverCutoff = new Date(Date.now() - neverStartedMs).toISOString();
    const abandonedCutoff = new Date(Date.now() - abandonedMs).toISOString();
    const r = await q(`UPDATE games SET state = jsonb_set(state, '{status}', '"void"'), updated_at = now()
      WHERE bot_type = 'human' AND state->>'status' = 'active'
      AND (
        (COALESCE((state->>'started')::boolean, false) = false
         AND COALESCE(jsonb_array_length(state->'moves'->'human'), 0) = 0
         AND COALESCE(jsonb_array_length(state->'moves'->'bot'), 0) = 0
         AND state->>'lastHuman' IS NULL AND state->>'lastBot' IS NULL
         AND created_at < $1::timestamptz)
        OR updated_at < $2::timestamptz
      )
      RETURNING id`, [neverCutoff, abandonedCutoff]);
    for (const row of (r.rows || [])) console.log(`Voided stale game ${row.id}`);
    return (r.rows || []).map((row) => row.id);
  } catch (e) {
    console.error('Void sweep failed:', e.message);
    return [];
  }
}
let voidSweepTimer = null;
function startVoidSweep() {
  if (voidSweepTimer) return voidSweepTimer;
  const t = setInterval(() => { voidStaleGames(); }, VOID_SWEEP_EVERY_MS);
  if (t.unref) t.unref();
  voidSweepTimer = t;
  return t;
}
// Play Online matchmaking (v123, item 4): a 7-second real-person
// search. Waiting players sit in this in-memory queue (userId ->
// joinedAt); a searcher is paired with the longest-waiting other
// player and a human game is created for them, which the waiting
// player discovers on their next search poll. If the 7s window ends
// with no match, the client falls back to a persona. The queue is
// in-memory (a restart just means an empty lobby) and entries older
// than 15s are pruned on every search, so a player who closed the
// app mid-search never blocks a pairing.
const MATCH_QUEUE_TTL_MS = 15000;
const matchQueue = new Map(); // userId -> joinedAt (ms)
const pendingMatches = new Map(); // userId -> gameId (a game created for them by a searcher)
function matchmakingPrune() {
  const now = Date.now();
  for (const [uid, at] of matchQueue) if (now - at > MATCH_QUEUE_TTL_MS) matchQueue.delete(uid);
}
async function saveGameRow(game, opts = {}) {
  // Optimistic concurrency: every save bumps `version`, and a guarded
  // save only lands if the row still holds the version this request
  // loaded. A poll GET that loaded before a play must never save its
  // stale snapshot over the play — the play appeared on both screens
  // for a second, then the stale GET's save pulled it back. Guarded
  // callers (the GET settle) get `false` on a conflict and return the
  // fresh row instead; unguarded callers (a play, a pass, a forfeit)
  // always land, because the move itself is the newer fact.
  const prevVersion = game.version || 0;
  const copy = { ...game, board: stripBoard(game.board), version: prevVersion + 1 };
  delete copy.id;
  const json = JSON.stringify(copy);
  if (game.id) {
    const cond = opts.guarded ? " AND COALESCE((state->>'version')::int, 0)=$3" : '';
    const params = opts.guarded ? [json, game.id, prevVersion] : [json, game.id];
    const r = await q(`UPDATE games SET state=$1::jsonb, updated_at=now() WHERE id=$2${cond}`, params);
    if (opts.guarded && r.rowCount === 0) return false;
    game.version = prevVersion + 1;
  } else { const r = await q('INSERT INTO games (user_id, bot_type, bot_elo, opponent_id, state) VALUES ($1,$2,$3,$4,$5::jsonb) RETURNING id', [game.userId, game.botType, game.botElo, game.opponentId || null, json]); game.id = Number(r.rows[0].id); game.version = prevVersion + 1; }
  broadcastGame(game);
  return true;
}
function loadGameRow(row) {
  const g = typeof row.state === 'string' ? JSON.parse(row.state) : row.state;
  g.id = row.id;
  // Re-attach premiums for the solver (solver reads board.__premiums)
  g.board.__premiums = g.premiums;
  return g;
}
// v207 (Jeff, Nov 27, 2026): apply a synced game's Elo exactly
// once, with elo_history as the ledger. The sync's duplicate path
// used to assume "row exists = Elo applied" — false when the first
// attempt died between the game INSERT and the Elo UPDATE (Jeff's
// two Doppelganger wins, ~1:55-2:02 PM Nov 27: rows in History,
// Elo still 1208; the Render logs for that window are clean, so no
// crash or redeploy — a silent hiccup on the first save, most
// likely a hung query: q() is a bare pool.query with no statement
// timeout). The retry got a clean 200, the client deleted the
// outbox, and the +16 was lost. This function is the single place
// a synced game's Elo is applied — the normal path and the
// duplicate/race reconciles both call it — so the invariant holds
// everywhere: each game's delta is applied exactly once.
// Safety: the whole apply runs in one transaction holding a row
// lock on the game. There is NO unique guard on elo_history
// (user_id, game_id) — the schema has none — so the lock, not a
// constraint, serializes concurrent applies for the same game: a
// 23505 loser blocks here until the winner commits, then sees the
// ledger row and moves nothing. Fishstick applies delta 0 and
// writes no ledger row (v199), so it skips the ledger check.
// storedState is patched in place (id, deltas, afters, befores,
// botElo) and written back, exactly as the normal path did inline
// before v207 — including the v169 id fix (the stored state
// arrives with the client-side placeholder id 'offline-<id>').
// Returns { applied, eloAfter }.
async function applySyncedGameElo(user, gameId, delta, botType, botElo, playerEloAtStart, storedState) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT id FROM games WHERE id=$1 FOR UPDATE', [gameId]);
    let applied = true;
    let newElo;
    if (botType !== 'fishstick') {
      const led = await client.query('SELECT id FROM elo_history WHERE user_id=$1 AND game_id=$2', [user.id, gameId]);
      if (led.rows[0]) {
        // Already applied — by the winner, or by an earlier
        // reconcile. Read the current Elo (exact under the lock)
        // and move nothing.
        const cur = await client.query('SELECT * FROM users WHERE id=$1', [user.id]);
        newElo = Number(cur.rows[0].elo);
        applied = false;
      }
    }
    if (applied) {
      const eloRow = await client.query('UPDATE users SET elo = elo + $1, elo_high = GREATEST(elo_high, elo + $1) WHERE id = $2 RETURNING elo', [delta, user.id]);
      newElo = Number(eloRow.rows[0].elo);
      storedState.id = gameId;
      storedState.eloDeltaHuman = delta;
      storedState.eloDeltaBot = -delta;
      storedState.eloAfterHuman = newElo;
      storedState.eloAfterBot = botElo - delta;
      // v207 Elo snapshot (history rows show the pre-game Elo):
      // the payload's playerEloAtStart is the human's Elo at game
      // start and its botElo is the bot's original Elo.
      storedState.eloBeforeHuman = playerEloAtStart;
      storedState.eloBeforeBot = botElo;
      storedState.botElo = botElo - delta;
      await client.query('UPDATE games SET state=$1::jsonb WHERE id=$2', [JSON.stringify(storedState), gameId]);
      if (botType !== 'fishstick') await client.query('INSERT INTO elo_history (user_id, game_id, elo_after, delta) VALUES ($1,$2,$3,$4)', [user.id, gameId, newElo, delta]);
    }
    await client.query('COMMIT');
    return { applied, eloAfter: newElo };
  } catch (e) {
    try { await client.query('ROLLBACK'); } catch {}
    throw e;
  } finally { client.release(); }
}
// v207: the duplicate / 23505-race half of the sync Elo fix (see
// applySyncedGameElo). A row exists for this offlineId, so the
// game already landed — but its Elo may not have. The retry
// payload is re-validated in full (the same replay the normal
// path runs) before its delta is trusted: the stored state's
// eloDeltaHuman was never the validated field, so it must not be
// used. The row must belong to the caller — a foreign offlineId
// is a 404, not a 200. Returns { status, body } for the response.
async function reconcileDuplicateSync(engine, user, gameId, b) {
  const check = validateOfflineSync(engine, b);
  if (!check.ok) { console.error('[sync-422] user=' + user.id + ' offlineId=' + (b && b.offlineId) + ' reason=' + check.error); return { status: 422, body: { error: check.error } }; }
  const row = await q('SELECT id, user_id, state FROM games WHERE id=$1', [gameId]);
  if (!row.rows[0] || row.rows[0].user_id !== user.id) return { status: 404, body: { error: 'Game not found.' } };
  const storedState = typeof row.rows[0].state === 'string' ? JSON.parse(row.rows[0].state) : row.rows[0].state;
  storedState.userId = user.id;
  storedState.botType = b.botType;
  const delta = b.botType === 'fishstick' ? 0 : b.eloDelta;
  const { eloAfter } = await applySyncedGameElo(user, gameId, delta, b.botType, b.botElo, b.playerEloAtStart, storedState);
  return { status: 200, body: { synced: true, gameId, duplicate: true, eloAfter, delta } };
}
// v286: stamp a fresh game's start (clocks reset to 4:00, bot think
// armed, started=true). Shared by POST /start and by /play + /pass:
// the client now reveals the board the instant the countdown ends
// and fires /start in the background, so a fast first Play/Pass can
// reach the server before /start does. Whichever request lands
// first starts the game; the other becomes a no-op. Only a fresh,
// unplayed game is reset — if a move already landed, started is
// stamped without touching the clocks, so this can never reset a
// game in progress. Returns true when it did the fresh reset.
function startFreshGame(game) {
  if (!game || game.status !== 'active' || game.started) return false;
  const hm = (game.moves && game.moves.human) || [];
  const bm = (game.moves && game.moves.bot) || [];
  // Only a genuinely fresh game resets: no moves AND both clocks
  // still at the untouched 4:00. An unstarted game whose clocks
  // were somehow already drained (never a production state, but
  // the both-clocks-out path depends on it) keeps its clocks.
  if (hm.length || bm.length || game.lastHuman || game.lastBot || game.clocks.human !== 240000 || game.clocks.bot !== 240000) { game.started = true; return false; }
  game.clocks = { human: 240000, bot: 240000 };
  game.turnStartedAt = Date.now();
  // No bot think for a real opponent: their turn just starts.
  game.botThinkUntil = game.turn === 'bot' && game.botType !== 'human' ? Date.now() + botThinkMsFor(game) : null;
  if (game.turn === 'bot' && game.botType !== 'human') game.botThinkMs = botThinkMsFor(game);
  game.started = true;
  return true;
}
function settleClock(game, clientElapsedMs) {
  if (game.status !== 'active') return;
  const now = Date.now();
  const serverElapsed = now - game.turnStartedAt;
  let elapsed = serverElapsed;
  // Tap-time settle: the client sends how long had passed since it
  // received the current turn (its tap time, as a duration, never an
  // absolute clock — so server/client clock skew cannot matter). If
  // that duration is just under the server's (the POST network time,
  // typically <1s), settle at the tap instead of at request arrival,
  // so the human clock does not tick for another second after the
  // tap. A duration far under the server's is not trusted (that
  // would let a client freeze its own clock), so it falls back to
  // the server elapsed.
  if (Number.isFinite(clientElapsedMs) && clientElapsedMs >= 0 && serverElapsed - clientElapsedMs >= 0 && serverElapsed - clientElapsedMs <= 2000) elapsed = clientElapsedMs;
  if (game.turn === 'human') game.clocks.human = Math.max(0, game.clocks.human - elapsed);
  else game.clocks.bot = Math.max(0, game.clocks.bot - elapsed);
  game.turnStartedAt = now;
  // v334 (Jeff, Dec 21, 2026 — game-review timeout step): record
  // the clocks at the moment a side's clock first hits 0.
  // timeoutClocks is keyed by the side that timed out: `human` is
  // the OPPONENT's remaining ms when the stored human's clock hit
  // 0 (null when it never did); `bot` is the stored human's
  // remaining ms when the stored bot's clock hit 0. settleClock
  // runs before any turn flip or bot move in the same request, so
  // the other side's clock here is exactly its value at the
  // timeout moment. Idempotent — the first capture stands, so a
  // later settle can never overwrite it with a drained value.
  if (game.clocks.human <= 0 || game.clocks.bot <= 0) {
    game.timeoutClocks = game.timeoutClocks || {};
    if (game.clocks.human <= 0 && game.timeoutClocks.human == null) game.timeoutClocks.human = Math.max(0, game.clocks.bot);
    if (game.clocks.bot <= 0 && game.timeoutClocks.bot == null) game.timeoutClocks.bot = Math.max(0, game.clocks.human);
  }
}
function updateStatsForMove(game, side, move, bestScoreBefore) {
  const list = game.moves[side];
  const isOptimal = bestScoreBefore !== null && move.score === bestScoreBefore;
  list.push({ words: move.words.map(w => ({ word: w.word, score: w.score })), score: move.score, isOptimal, mainWord: move.mainWord, bingo: !!move.bingo });
}
// v138: a bot game (Doppelgänger/Fishstick) forfeited before
// either side has played a move is a FREE EXIT — no loss, no stats,
// no Game History entry. Persona and real-player games never
// free-exit (their forfeit is a loss even before the first move).
// "No moves played" is the moveLog having no real moves. Passes
// are logged since v222 (as review steps), so they do not count
// as a move here.
function hasNoMoves(game) {
  if (Array.isArray(game.moveLog)) return game.moveLog.filter((e) => !e || !e.passed).length === 0;
  const hm = (game.moves && game.moves.human) || [];
  const bm = (game.moves && game.moves.bot) || [];
  return hm.length === 0 && bm.length === 0;
}
function isFreeExitGame(game) {
  return !!game && (game.botType === 'competitive' || game.botType === 'fishstick') && hasNoMoves(game);
}
// v140: a finished bot game (Doppelgänger/Fishstick) where neither
// side scored (0-0) — nobody played a move, so under v138 it would
// have been a free exit, not a recorded loss. These are pre-v138
// forfeits recorded as 0-0 losses. Kept out of Game History (list
// + detail). Real-player and persona 0-0 games are NOT excluded:
// their early forfeit still counts as a loss. A game whose state
// has no scores key at all is never excluded (safe direction).
function isZeroZeroBotGame(game) {
  if (!game || (game.botType !== 'competitive' && game.botType !== 'fishstick')) return false;
  const s = game.scores || {};
  return s.human === 0 && s.bot === 0;
}
async function deleteGameRow(game) {
  await q('DELETE FROM games WHERE id=$1', [game.id]);
}
async function endGame(game, user, reason, winnerSide) {
  // A game already decided by a Leave (v123, item 3) is only being
  // finalized now that the opponent played it out: the winner, the
  // reason, and both Elo moves were recorded at Leave time, so none
  // of them is touched again here — the game just becomes finished.
  if (game.leftBy && game.eloDeltaHuman !== null && game.eloDeltaHuman !== undefined) {
    game.status = 'finished';
    await saveGameRow(game);
    return game;
  }
  // winnerSide: 'human' | 'bot' | 'draw' | null (forfeit handled by caller setting winner)
  game.status = 'finished';
  game.reason = reason;
  game.winner = winnerSide;
  const actual = winnerSide === 'human' ? 1 : winnerSide === 'bot' ? 0 : 0.5;
  // Standard Elo, K=32 on a 400-point scale, zero-sum: the opponent
  // always moves the opposite way, and a draw uses actual 0.5, so a
  // draw against a stronger opponent gains while a draw against an
  // equal opponent moves nobody. Doppelgänger is no exception: its
  // next game re-syncs to the player's current Elo at creation, so
  // storing the opposite move here does not break its always-equal
  // matching. Fishstick IS the exception (v199): it moves nobody's
  // Elo — see the freeze below.
  // A real-player game moves BOTH ratings: the delta is computed
  // from the challenger's fresh Elo against the opponent's Elo at
  // creation (the same asymmetry as the bot path, where the bot's
  // rating is its start Elo), and both users get an elo_history row.
  // The passed-in user may be either player (whoever's request
  // ended the game), so both rows are loaded fresh here.
  if (game.botType === 'human' && game.opponentId) {
    const challenger = (await q('SELECT * FROM users WHERE id=$1', [game.userId])).rows[0];
    const opponent = (await q('SELECT * FROM users WHERE id=$1', [game.opponentId])).rows[0];
    if (challenger && opponent) {
      // v207: snapshot both sides' pre-game Elo before the update.
      game.eloBeforeHuman = challenger.elo;
      game.eloBeforeBot = game.botElo;
      const delta = eloDelta(challenger.elo, game.botElo, actual);
      game.eloDeltaHuman = delta;
      game.eloDeltaBot = -delta;
      game.eloAfterHuman = challenger.elo + delta;
      game.eloAfterBot = game.botElo + game.eloDeltaBot;
      game.botElo = game.eloAfterBot;
      await q('UPDATE users SET elo=$1, elo_high=GREATEST(elo_high,$2) WHERE id=$3', [game.eloAfterHuman, game.eloAfterHuman, challenger.id]);
      await q('UPDATE users SET elo=$1, elo_high=GREATEST(elo_high,$2) WHERE id=$3', [game.eloAfterBot, game.eloAfterBot, opponent.id]);
      await saveGameRow(game);
      await q('INSERT INTO elo_history (user_id, game_id, elo_after, delta) VALUES ($1,$2,$3,$4)', [challenger.id, game.id, game.eloAfterHuman, delta]);
      await q('INSERT INTO elo_history (user_id, game_id, elo_after, delta) VALUES ($1,$2,$3,$4)', [opponent.id, game.id, game.eloAfterBot, -delta]);
      return game;
    }
    // A player row is gone (deleted account): finish the game with
    // no rating move rather than failing the request.
    game.eloDeltaHuman = 0; game.eloDeltaBot = 0;
    game.eloAfterHuman = challenger ? challenger.elo : null;
    game.eloAfterBot = opponent ? opponent.elo : game.botElo;
    // v207: snapshot (no Elo moves, so before == after here).
    game.eloBeforeHuman = challenger ? challenger.elo : null;
    game.eloBeforeBot = game.botElo;
    await saveGameRow(game);
    return game;
  }
  // v199: Fishstick moves nobody's Elo — a win, draw, or loss
  // against Fishstick leaves both ratings exactly where they were
  // (a draw at 3000 used to gain ~16). No users UPDATE, no
  // elo_history row; the game result itself still saves, with
  // zero deltas recorded on it.
  if (game.botType === 'fishstick') {
    game.eloDeltaHuman = 0; game.eloDeltaBot = 0;
    game.eloAfterHuman = user.elo;
    game.eloAfterBot = game.botElo;
    // v207: snapshot (no Elo moves, so before == after here — the
    // player's Elo still matters, since it drifts with later games).
    game.eloBeforeHuman = user.elo;
    game.eloBeforeBot = game.botElo;
    await saveGameRow(game);
    return game;
  }
  // v207: snapshot both sides' pre-game Elo before the update.
  game.eloBeforeHuman = user.elo;
  game.eloBeforeBot = game.botElo;
  const delta = eloDelta(user.elo, game.botElo, actual);
  game.eloDeltaHuman = delta;
  game.eloDeltaBot = -delta;
  game.eloAfterHuman = user.elo + delta;
  game.eloAfterBot = game.botElo + game.eloDeltaBot;
  game.botElo = game.eloAfterBot;
  user.elo = game.eloAfterHuman;
  await q('UPDATE users SET elo=$1, elo_high=GREATEST(elo_high,$2) WHERE id=$3', [game.eloAfterHuman, game.eloAfterHuman, user.id]);
  // A persona's Elo moves exactly like a human opponent's: the stored
  // rating is updated in place, so the leaderboard and the next game
  // against them reflect every result.
  if (game.botType === 'persona' && game.persona && game.persona.id) {
    await q('UPDATE personas SET elo=$1 WHERE id=$2', [game.eloAfterBot, game.persona.id]);
  }
  await saveGameRow(game);
  await q('INSERT INTO elo_history (user_id, game_id, elo_after, delta) VALUES ($1,$2,$3,$4)', [user.id, game.id, game.eloAfterHuman, delta]);
  return game;
}
// Leave (v123, item 3): a real-player game where one player walks
// away (out of time + losing). The leaver loses and their Elo moves
// NOW; the game records the result but stays ACTIVE so the opponent
// can keep playing words against the absent player. When the
// opponent finally finishes (clocks / no moves), endGame finalizes
// it without touching the result again (see the leftBy guard above).
// The leaver's own view already reads 'finished' (serializeGame).
// Bot games never use this — a bot has no one to play out, so Leave
// there is a plain forfeit (the endpoint routes it to endGame).
async function applyLeave(game, leaverSide, leaverName) {
  const winnerSide = leaverSide === 'human' ? 'bot' : 'human';
  const actual = leaverSide === 'human' ? 0 : 1; // challenger's result
  game.leftBy = leaverSide;
  game.winner = winnerSide;
  game.reason = `${leaverName} left the game.`;
  const challenger = (await q('SELECT * FROM users WHERE id=$1', [game.userId])).rows[0];
  const opponent = (await q('SELECT * FROM users WHERE id=$1', [game.opponentId])).rows[0];
  if (challenger && opponent) {
    // v207: snapshot both sides' pre-game Elo before the update —
    // the Elo moves at Leave time, not when the game finalizes.
    game.eloBeforeHuman = challenger.elo;
    game.eloBeforeBot = game.botElo;
    const delta = eloDelta(challenger.elo, game.botElo, actual);
    game.eloDeltaHuman = delta;
    game.eloDeltaBot = -delta;
    game.eloAfterHuman = challenger.elo + delta;
    game.eloAfterBot = game.botElo + game.eloDeltaBot;
    game.botElo = game.eloAfterBot;
    await q('UPDATE users SET elo=$1, elo_high=GREATEST(elo_high,$2) WHERE id=$3', [game.eloAfterHuman, game.eloAfterHuman, challenger.id]);
    await q('UPDATE users SET elo=$1, elo_high=GREATEST(elo_high,$2) WHERE id=$3', [game.eloAfterBot, game.eloAfterBot, opponent.id]);
    await saveGameRow(game);
    await q('INSERT INTO elo_history (user_id, game_id, elo_after, delta) VALUES ($1,$2,$3,$4)', [challenger.id, game.id, game.eloAfterHuman, delta]);
    await q('INSERT INTO elo_history (user_id, game_id, elo_after, delta) VALUES ($1,$2,$3,$4)', [opponent.id, game.id, game.eloAfterBot, -delta]);
  } else {
    game.eloDeltaHuman = 0; game.eloDeltaBot = 0;
    game.eloAfterHuman = challenger ? challenger.elo : null;
    game.eloAfterBot = opponent ? opponent.elo : game.botElo;
    // v207: snapshot (no Elo moves, so before == after here).
    game.eloBeforeHuman = challenger ? challenger.elo : null;
    game.eloBeforeBot = game.botElo;
    await saveGameRow(game);
  }
  broadcastGame(game);
  return game;
}
// v286 (Jeff, Dec 11, 2026): instant deck repopulation. The client
// draws the refill at the Play tap (same frequency/floor/cap rules
// as refillRack) and sends it as refillRack; the server validates
// and records those exact letters so the rack shown at the tap is
// the rack that stays — no blank slots waiting on the round-trip,
// no letter swap on the reply. Validation: 6 A-Z letters, unplayed
// slots byte-identical to the pre-play rack, >=2 vowels and >=2
// consonants, never 3 of a letter, and the used slots follow
// refillRack's need pattern in order (vowels owed first, then
// consonants owed). An invalid proposal is ignored and the server
// draws as before, so a buggy/forged client can never break the
// rack rules — though within those rules the letters are now
// client-chosen (see the v286 report's anti-cheat note).
const REFILL_VOWELS = new Set(['A', 'E', 'I', 'O', 'U']);
function validProposedRefill(preRack, usedIndices, proposed) {
  if (!Array.isArray(proposed) || proposed.length !== 6) return false;
  if (!proposed.every((l) => typeof l === 'string' && /^[A-Z]$/.test(l))) return false;
  const usedSet = new Set(usedIndices);
  for (let i = 0; i < 6; i++) if (!usedSet.has(i) && proposed[i] !== preRack[i]) return false;
  const vowels = proposed.filter((l) => REFILL_VOWELS.has(l)).length;
  if (vowels < 2 || 6 - vowels < 2) return false;
  const counts = {};
  for (const l of proposed) { counts[l] = (counts[l] || 0) + 1; if (counts[l] >= 3) return false; }
  const unplayed = preRack.filter((_, i) => !usedSet.has(i));
  let needV = Math.max(0, 2 - unplayed.filter((c) => REFILL_VOWELS.has(c)).length);
  let needC = Math.max(0, 2 - unplayed.filter((c) => !REFILL_VOWELS.has(c)).length);
  for (const idx of usedIndices) {
    if (needV > 0) { if (!REFILL_VOWELS.has(proposed[idx])) return false; needV--; }
    else if (needC > 0) { if (REFILL_VOWELS.has(proposed[idx])) return false; needC--; }
  }
  return true;
}
function applyMove(game, side, move, bestScoreBefore, byoyomiRemaining, proposedRefill) {
  const isHuman = side === 'human';
  // v215: the rack BEFORE this move — the review deck for this
  // step. Captured here, before the refill below mutates it. For
  // a human play the /play handler already adopted the client's
  // pre-play rack (b.rack), so this is the rack the player saw.
  const rackBefore = (side === 'human' ? game.humanRack : game.botRack) ? (side === 'human' ? game.humanRack : game.botRack).slice() : null;
  for (const p of move.placements) game.board[p.row][p.col] = p.letter;
  if (isHuman) {
    // Remove used letters from the rack by matching placements, then refill
    // the exact vacated indices (unplayed tiles never move).
    // v212 (item 8): the played tile's own rack slot, when the client
    // sent it — indexOf by letter grabs the FIRST twin, so with a
    // duplicated letter the wrong slot went blank, the played tile
    // popped back into the rack, and the reply refilled the twin's
    // slot instead. Fall back to indexOf for old clients that send
    // no rackIndex (and when the index does not hold the letter,
    // which a stale rack order would cause) — never remove a letter
    // the placement did not name.
    const rack = game.humanRack.slice();
    const usedIndices = [];
    const remaining = rack.slice();
    for (const p of move.placements) {
      let idx = -1;
      if (Number.isInteger(p.rackIndex) && p.rackIndex >= 0 && p.rackIndex < rack.length && remaining[p.rackIndex] === p.letter) idx = p.rackIndex;
      else idx = remaining.indexOf(p.letter);
      if (idx >= 0) { usedIndices.push(idx); remaining[idx] = null; }
    }
    game.humanRack = validProposedRefill(rack, usedIndices, proposedRefill) ? proposedRefill.slice() : refillRack(rack, usedIndices);
  } else {
    // Same in-place refill as the human side: remove the used letters
    // by index and refill the exact vacated slots, so unplayed tiles
    // never move. The old code spliced the played letters out and
    // appended new ones at the end, which shifted every unplayed tile
    // left after every play — and the floor fix then swapped one of
    // the survivors out. This side is the recipient's rack in a real
    // 1v1, so it was Jeff's rack moving after every one of his plays.
    const rack = game.botRack.slice();
    const usedIndices = [];
    const remaining = rack.slice();
    for (const p of move.placements) {
      // v286: honour the played tile's own slot here too (the
      // recipient's client sends rackIndex against its adopted
      // rack order, and its instant refill is keyed to those
      // slots); server bot moves carry no rackIndex and fall back
      // to indexOf as before.
      let idx = -1;
      if (Number.isInteger(p.rackIndex) && p.rackIndex >= 0 && p.rackIndex < rack.length && remaining[p.rackIndex] === p.letter) idx = p.rackIndex;
      else idx = remaining.indexOf(p.letter);
      if (idx >= 0) { usedIndices.push(idx); remaining[idx] = null; }
    }
    game.botRack = validProposedRefill(rack, usedIndices, proposedRefill) ? proposedRefill.slice() : refillRack(rack, usedIndices);
  }
  game.scores[side] += move.score;
  game.lastCells = move.highlightCells;
  // v254 (Jeff, Dec 6, 2026): the live white border marks ONLY the tiles
  // this move placed — highlightCells is the whole word span, including
  // tiles reused from earlier plays (WAW on an existing A lit the A too).
  // The client renders lastPlacedCells when present and falls back to
  // lastCells for rows saved before this field existed.
  game.lastPlacedCells = (move.placements || []).map((p) => [p.row, p.col]);
  game.lastWord = move.mainWord;
  game.lastScore = move.score;
  game.lastBy = side;
  // Chronological replay log (v123): the placements are what rebuild
  // the board at any step; words/score are what the replay shows.
  // clocks (v126): the remaining time on each clock right after this
  // move, so the replay can tick the clocks back to when the move was
  // played. settleClock already ran before applyMove in every path
  // (human play, bot turn), so these are the settled post-move values.
  // v259 (item 1): byoyomi — the shot clock's remaining seconds
  // (1-9) at the moment the countdown player played this move,
  // pre-reset. The server does not track the client's byoyomi state,
  // so the client sends it in the /play body (byoyomiRemaining) and
  // the /play handler passes it here; bot moves (server-side turns)
  // carry none, and the review falls back to the clocks (9) for
  // those steps. serializeGame spreads the entry verbatim, so the
  // field reaches finished-game payloads and game-log reviews.
  const _byo = (typeof byoyomiRemaining === 'number' && Number.isFinite(byoyomiRemaining)) ? Math.max(1, Math.min(9, Math.ceil(byoyomiRemaining))) : null;
  const _entry = { side, placements: (move.placements || []).map((p) => ({ row: p.row, col: p.col, letter: p.letter })), words: (move.words || []).map((w) => ({ word: w.word, score: w.score })), score: move.score, mainWord: move.mainWord, clocks: { human: game.clocks.human, bot: game.clocks.bot } };
  if (_byo != null) _entry.byoyomi = _byo;
  (game.moveLog = game.moveLog || []).push(_entry);
  // v215: the rack log, in the same order as moveLog — plays[i] is
  // the rack moveLog[i]'s move was played from. Only a complete
  // log is ever started: a pre-v215 row (no plays field) whose
  // moveLog already holds moves gets no partial log, so a review
  // can never pair a move with the wrong rack.
  if (rackBefore && (Array.isArray(game.plays) || (game.moveLog || []).length <= 1)) {
    (game.plays = game.plays || []).push({ side, rack: rackBefore, placements: (move.placements || []).map((p) => ({ row: p.row, col: p.col, letter: p.letter })) });
  }
  // v211: stamp the move sequence (see newGame) — every
  // server-applied move, human or bot, increments it.
  game.moveSeq = (game.moveSeq || 0) + 1;
  game.lastMoveSide = side;
  const allWords = (move.words || []).map(w => w.word);
  // v273 (Jeff, Dec 9, 2026): the live last-play line shows the
  // optimal tag too, so isOptimal rides on the last-move object —
  // same flag updateStatsForMove computes. For bot moves
  // bestScoreBefore is the position's best score; for human moves
  // it is null here (the optimal is computed deferred after the
  // reply — see runDeferredOptimal, which patches this field too).
  const isOptimal = bestScoreBefore !== null && bestScoreBefore !== undefined && move.score === bestScoreBefore;
  if (isHuman) game.lastHuman = { word: move.mainWord, points: move.score, bonus: move.bonus, isDuello: move.isDuello, bingo: move.bingo, isOptimal, words: allWords };
  else game.lastBot = { word: move.mainWord, points: move.score, bonus: move.bonus, isDuello: move.isDuello, bingo: move.bingo, isOptimal, words: allWords };
  updateStatsForMove(game, side, move, bestScoreBefore);
  game.consecutivePasses = 0;
  game.consecutiveNoMoves = 0;
}
// v261 (Issue 2): the ACTUAL byoyomi remaining for a server-generated
// (bot/persona) move. The review was showing 12 (the post-move reset
// value) for these moves because runBotTurn passed no byoyomiRemaining
// and the entry fell back to the clocks-derived 12 — but the move was
// played mid-countdown (Jeff: Shawn's TO +2 showed 12, was really ~7).
// The countdown started when this turn (and the bot's think) started:
// botThinkUntil - botThinkMs is a stable anchor (settleClock mutates
// turnStartedAt, but never touches botThinkUntil/botThinkMs). The move
// is applied now, so the remaining is 9 minus the think elapsed.
// Only when the bot is the countdown player (human clock at 0);
// otherwise null (no countdown, no field).
function botByoyomiRemaining(game) {
  if (!game || game.clocks.human > 0) return null;
  if (!game.botThinkUntil || !game.botThinkMs) return null;
  const elapsed = (Date.now() - (game.botThinkUntil - game.botThinkMs)) / 1000;
  return Math.max(1, Math.min(9, Math.ceil(9 - elapsed)));
}
function runBotTurn(game) {
  // Called after settleClock, when turn === 'bot' and status is active.
  // Returns true if the bot moved, false if it passed / was skipped.
  if (game.status !== 'active' || game.turn !== 'bot') return false;
  if (game.clocks.bot <= 0) { game.turn = 'human'; game.turnStartedAt = Date.now(); return false; }
  // v281: the final move was the persona's last. This turn only
  // drained its remaining clock (botThinkMsFor); it never moves
  // again. Before this, the normal think's clock-1000 cap shrank
  // to fit the 1-8s left, so the persona kept moving and its
  // actual last move landed at ~1s — reading 0:00 once poll
  // latency and the floored display took their cut (Jeff, Dec 11,
  // 2026). Clear any precomputed move so it can never apply.
  if (game.botType === 'persona' && game.personaFinalMoveDone) {
    game.pendingBotMove = null;
    game.turn = 'human'; game.turnStartedAt = Date.now();
    return false;
  }
  if (game.pendingBotMove) {
    const { move, bestScore } = game.pendingBotMove;
    game.pendingBotMove = null;
    applyMove(game, 'bot', move, bestScore, botByoyomiRemaining(game));
    markPersonaMovePlayed(game);
    game.turn = 'human'; game.turnStartedAt = Date.now();
    return true;
  }
  const isFirst = boardIsEmpty(game.board);
  const moves = findMoves(game.board, game.botRack, isFirst, true);
  if (!moves.length) {
    // v225 (Jeff, Dec 1, 2026): no possible moves ends the game at
    // once — no -30s pass, no shot-clock wait — when the human has
    // no move either, or the human's clock is already 0 (the human
    // can never play, so a pass would only burn the bot's clock).
    // Mirrors the local bot branch (runLocalBotTurnInner).
    const humanMoves = findMoves(game.board, game.humanRack, isFirst, false);
    if (!humanMoves.length || game.clocks.human <= 0) {
      // Game ends by score; caller will finish it (needs user for Elo).
      game._pendingNoMovesEnd = true;
      return false;
    }
    game.consecutivePasses++;
    game.consecutiveNoMoves++;
    game.clocks.bot = Math.max(0, game.clocks.bot - 30000);
    game.lastBot = { word: null, points: 0, passed: true, auto: true, noMoves: true };
    game.lastBy = 'bot'; game.lastCells = []; game.lastPlacedCells = []; // v288: a pass clears the last-word border
    // v222: the pass is a step in the review log (same shape as the
    // client logs it) — no plays entry: plays is one entry per real
    // move, and the serializeGame alignment counts non-pass moves.
    (game.moveLog = game.moveLog || []).push({ side: 'bot', passed: true, auto: true, noMoves: true, placements: [], clocks: { human: game.clocks.human, bot: game.clocks.bot } });
    game.turn = 'human'; game.turnStartedAt = Date.now();
    // Neither side has a move: end at once instead of handing the
    // game to a human turn that can never play. (The pre-check above
    // already covers this; kept as a backstop.)
    if (!humanMoves.length || game.consecutiveNoMoves >= 2) {
      // Game ends by score; caller will finish it (needs user for Elo).
      game._pendingNoMovesEnd = true;
    }
    return false;
  }
  const bestScore = moves[0].score;
  // v160 shot clock: when the human clock is at 0 the persona is the
  // countdown player — it plays an easy move, not its Elo pick (the
  // precomputed path in scheduleBotMove branches the same way).
  const move = game.botType === 'fishstick' ? moves[0] : game.botType === 'persona' ? (game.clocks.human <= 0 ? pickPersonaEasyMove(moves) : pickPersonaMove(moves, game.botElo, game.board)) : pickCompetitiveMove(moves, game.botElo, game.board); // v224: board feeds the branching tie-break (Fishstick still takes moves[0])
  applyMove(game, 'bot', move, bestScore, botByoyomiRemaining(game));
  markPersonaMovePlayed(game);
  game.turn = 'human'; game.turnStartedAt = Date.now();
  return true;
}
function markPersonaMovePlayed(game) {
  // Spends the persona final-move flag once the final move is played.
  // v281: from here the persona gets no more moves — its next turn
  // drains the remaining clock to 0 (botThinkMsFor / runBotTurn).
  if (game.botType === 'persona' && game.personaFinalMovePending) { game.personaFinalMoveDone = true; game.personaFinalMovePending = false; }
}

function applyHumanNoMovePass(game) {
  // No-move auto-pass for the human side: if it is the human's turn
  // and the human has no playable move, the human automatically
  // passes (-30s, like a manual pass), the last line says so, and
  // the turn goes to the bot. If the bot also has no move (or its
  // clock is already 0, so it can never move), the game ends by
  // score instead of passing into a turn that can never play.
  // Returns true only when it flagged the game to end (the caller
  // runs finishIfNeeded); a pass itself needs no further action.
  if (game.status !== 'active' || game.turn !== 'human') return false;
  const isFirst = boardIsEmpty(game.board);
  if (findMoves(game.board, game.humanRack, isFirst, false).length) return false;
  if (!findMoves(game.board, game.botRack, isFirst, false).length || game.clocks.bot <= 0) {
    game._pendingNoMovesEnd = true;
    return true;
  }
  game.clocks.human = Math.max(0, game.clocks.human - 30000);
  game.consecutivePasses++;
  game.consecutiveNoMoves++;
  game.lastHuman = { word: null, points: 0, passed: true, auto: true, noMoves: true };
  game.lastBy = 'human'; game.lastCells = []; game.lastPlacedCells = []; // v288: a pass clears the last-word border
  // v222: review-log step for the pass (see runBotTurn above).
  (game.moveLog = game.moveLog || []).push({ side: 'human', passed: true, auto: true, noMoves: true, placements: [], clocks: { human: game.clocks.human, bot: game.clocks.bot } });
  startBotTurn(game);
  return false;
}
function applyBotNoMovePass(game) {
  // Mirror of applyHumanNoMovePass for the bot side, used only in
  // real-player games (the bot side is the other real player): if
  // it is their turn and they have no playable move, they
  // automatically pass (-30s) and the turn goes back to the
  // challenger. If neither side has a move (or the challenger's
  // clock is already 0), the game ends by score instead.
  // Returns true only when it flagged the game to end.
  if (game.status !== 'active' || game.turn !== 'bot') return false;
  const isFirst = boardIsEmpty(game.board);
  if (findMoves(game.board, game.botRack, isFirst, false).length) return false;
  if (!findMoves(game.board, game.humanRack, isFirst, false).length || game.clocks.human <= 0) {
    game._pendingNoMovesEnd = true;
    return true;
  }
  game.clocks.bot = Math.max(0, game.clocks.bot - 30000);
  game.consecutivePasses++;
  game.consecutiveNoMoves++;
  game.lastBot = { word: null, points: 0, passed: true, auto: true, noMoves: true };
  game.lastBy = 'bot'; game.lastCells = []; game.lastPlacedCells = []; // v288: a pass clears the last-word border
  // v222: review-log step for the pass (see runBotTurn above).
  (game.moveLog = game.moveLog || []).push({ side: 'bot', passed: true, auto: true, noMoves: true, placements: [], clocks: { human: game.clocks.human, bot: game.clocks.bot } });
  game.turn = 'human'; game.turnStartedAt = Date.now();
  return false;
}
// Which side the requesting player is, in a real-player game: the
// challenger (row owner) is 'human', the recipient is 'bot'. Bot
// games always resolve to 'human'.
function gameSides(game, user) {
  const isOpp = game.botType === 'human' && game.opponentId === user.id;
  return { isOpp, mySide: isOpp ? 'bot' : 'human', oppSide: isOpp ? 'human' : 'bot' };
}

function stepBotClockTo20sMark(game) {
  if (game.clocks.bot > 0) game.clocks.bot = Math.floor((game.clocks.bot - 1) / 20000) * 20000;
  else game.clocks.bot = 0;
}
async function advanceBotTurnIfReady(game, user) {
  // Returns true if the bot actually moved (clock should step), false otherwise.
  if (game.status !== 'active' || game.turn !== 'bot') return false;
  // An out-of-time bot never consumes think time: skip it at once instead
  // of waiting out the think and only then handing the turn back.
  if (game.clocks.bot <= 0) { game.turn = 'human'; game.turnStartedAt = Date.now(); game.botThinkUntil = null; return false; }
  const until = game.botThinkUntil || (game.turnStartedAt + botThinkMsFor(game));
  // A persona never moves in under 3 seconds: the think functions
  // already floor at 3000ms, but the poll tolerance below could
  // still play a short think early, so the turn itself is gated.
  // The turn start is recovered from the stored think
  // (botThinkUntil - botThinkMs), because turnStartedAt drifts
  // forward on every settleClock. v281: the final move and the
  // post-final clock drain are exempt — on an already-low clock
  // their think is deliberately under 3s so the move lands with
  // time left instead of the gate holding it to a 0s landing.
  if (game.botType === 'persona' && !game.personaFinalMovePending && !game.personaFinalMoveDone && Number.isFinite(game.botThinkUntil) && Number.isFinite(game.botThinkMs)) {
    const turnStart = game.botThinkUntil - game.botThinkMs;
    if (Date.now() < turnStart + 3000) return false;
  }
  // Tolerance is half the think: the client polls at think from its tap,
  // but the server's think timer starts when the Play POST arrives
  // (network time later), so a poll at tap+think would otherwise miss and
  // need a second poll. Within tolerance the move runs.
  const thinkSpan = until - game.turnStartedAt;
  // Tolerance is capped: half of a 33s persona think would let an
  // early poll play the move at ~17s. 2500ms matches the old
  // tolerance exactly for 5s thinks and 1000ms for 2s thinks.
  // v281: no tolerance on the final move or the post-final drain —
  // running either early would land the final move above its
  // rolled 1-8s, or hand the turn back with persona clock left
  // and grant the extra move the final-move rule exists to prevent.
  const tol = (game.botType === 'persona' && (game.personaFinalMovePending || game.personaFinalMoveDone))
    ? 0
    : Math.max(500, Math.min(thinkSpan / 2, 2500));
  if (Date.now() < until - tol) return false;
  settleClock(game);
  const moved = runBotTurn(game);
  // Personas consume only their think time: the 20s step would
  // double-charge them and break the 1-8s final move.
  if (moved && game.botType !== 'persona') stepBotClockTo20sMark(game);
  game.botThinkUntil = null;
  if (await finishIfNeeded(game, user)) { /* finished */ }
  // The bot just moved: if the human now has no move, auto-pass the
  // human at once instead of leaving the game on a dead human turn.
  if (game.status === 'active' && game.turn === 'human') {
    applyHumanNoMovePass(game);
    if (await finishIfNeeded(game, user)) { /* finished */ }
  }
  // Timeout loop: if the bot just played and the human's clock is already
  // at 0, do not hand the turn back to a player who cannot move — start
  // the next bot think immediately, so the bot keeps playing (2s think
  // when the human is out of time, otherwise 5s) / play / 15s runoff …
  // until its own clock hits 0 or the game ends.
  if (game.status === 'active' && game.turn === 'human' && game.clocks.human <= 0 && game.clocks.bot > 0) startBotTurn(game);
  return moved;
}
// Precompute the bot's move during its 5s think, so the poll at 5s does
// not pay the solver scan on top of the think (that scan is what pushed
// the perceived think to ~6s). The move is computed after the human
// move response is sent, saved to the game row, and applied instantly
// by runBotTurn. If it is not ready in time, runBotTurn falls back to
// computing on demand, so a slow scan can never break a bot turn.
function scheduleBotMove(game) {
  if (!game.id || !game.userId) return;
  const gameId = game.id, userId = game.userId;
  const beforeLastBot = game.lastBot ? JSON.stringify(game.lastBot) : '';
  setTimeout(async () => {
    try {
      const g = await loadGameForUser({ id: userId }, gameId);
      if (!g || g.status !== 'active' || g.turn !== 'bot' || g.pendingBotMove) return;
      if ((g.lastBot ? JSON.stringify(g.lastBot) : '') !== beforeLastBot) return;
      const isFirst = boardIsEmpty(g.board);
      const moves = findMoves(g.board, g.botRack, isFirst, true);
      if (!moves.length) return;
      const bestScore = moves[0].score;
      // v160 shot clock: when the human clock is at 0 the persona is
      // the countdown player — it plays an easy move, not its Elo
      // pick (runBotTurn's on-demand fallback branches the same way).
      const move = g.botType === 'fishstick' ? moves[0] : g.botType === 'persona' ? (g.clocks.human <= 0 ? pickPersonaEasyMove(moves) : pickPersonaMove(moves, g.botElo, g.board)) : pickCompetitiveMove(moves, g.botElo, g.board); // v224: board feeds the branching tie-break (Fishstick still takes moves[0])
      const g2 = await loadGameForUser({ id: userId }, gameId);
      if (!g2 || g2.status !== 'active' || g2.turn !== 'bot' || g2.pendingBotMove) return;
      if ((g2.lastBot ? JSON.stringify(g2.lastBot) : '') !== beforeLastBot) return;
      g2.pendingBotMove = { move, bestScore };
      // Personas think in proportion to the move they are about to
      // play (see personaThinkMsForMove): easiest after ~7s, hardest
      // after ~33s, averaging ~20s. The opening think was only a
      // short placeholder, so the client re-polls at the revised
      // time. The final move keeps its clock-based timing (it must
      // land with 1-8s left), so it is never revised here.
      if (g2.botType === 'persona' && !g2.personaFinalMovePending && !g2.personaFinalMoveDone) {
        // The first move is quick — 5-11s, averaging 8s — so the
        // game gets going instead of opening on a long stare. Later
        // moves think in proportion to the move they are about to
        // play (see personaThinkMsForMove): easiest after ~7s,
        // hardest after ~33s, averaging ~20s. The opening think was
        // only a short placeholder, so the client re-polls at the
        // revised time. The final move keeps its clock-based timing
        // (it must land with 1-8s left), so it is never revised here.
        // Think is measured against the best play on the board, so a
        // long think means a genuinely good move.
        if (!g2.lastBot) {
          const first = 5000 + Math.floor(Math.random() * 6000);
          g2.botThinkMs = Number.isFinite(g2.clocks.bot) && g2.clocks.bot > 0
            ? Math.max(3000, Math.min(first, g2.clocks.bot - 1000))
            : first;
        } else if (g2.clocks.human <= 0 && Number.isFinite(g2.personaShotClockThinkMs)) {
          // v160 shot clock: the think rolled once in startBotTurn —
          // easy moves, ~6s average; 1 in 6 it runs past the 9s
          // window so the countdown expires first. v281: capped at
          // the final-move reserve (clock - 8750), like the normal
          // think, so a 15s skip roll cannot jump the persona from
          // over 20s to ~1s and starve the final move.
          g2.botThinkMs = Math.max(3000, Math.min(g2.personaShotClockThinkMs, g2.clocks.bot - 8750));
        } else {
          g2.botThinkMs = personaThinkMsForMove(move.score, bestScore, g2.clocks.bot);
          // v157 byoyomi: the revised think is the one that actually
          // lands the move, so cap it here too — when the human clock
          // is at 0 the persona is the countdown player and must move
          // inside 9s (7s cap, 2s margin).
          if (g2.clocks.human <= 0) g2.botThinkMs = Math.min(g2.botThinkMs, 7000);
        }
        g2.botThinkUntil = g2.turnStartedAt + g2.botThinkMs;
      }
      await saveGameRow(g2);
    } catch {}
  }, 500);
}
// Bot think is 5s normally, but only 2s once the human clock is at 0:
// with no human moves to wait for, the bot-only stretch should move fast.
// Personas ignore that shortcut: their think tracks the move they are
// about to play (see personaThinkMsForMove), so a filler is quick and
// a big play is slow, even in a bot-only stretch.
function botThinkMsFor(game) {
  if (game.botType === 'persona') {
    // v281: after the final move the persona never moves again —
    // this turn just drains its remaining 1-8s to 0, then
    // runBotTurn hands the turn back (and the human gets the 9s
    // shot clock, or both clocks are 0 and the game ends).
    if (game.personaFinalMoveDone) return Math.max(250, game.clocks.bot);
    // v160 byoyomi: when the human clock is at 0, the persona is the
    // countdown player — easy moves, averaging 6s, and 1 in 6 times
    // it lets the 9s countdown expire. The think was rolled once
    // in startBotTurn (personaShotClockThinkMs), so this placeholder
    // and the scheduleBotMove revision agree on one value; two
    // independent rolls would play the earlier of the two. The
    // final-move think (1-8s left on the persona clock) keeps its
    // clock-based timing and is never replaced here.
    const think = personaThinkMs(game);
    if (game.clocks.human <= 0) {
      if (!game.personaFinalMovePending && Number.isFinite(game.personaShotClockThinkMs)) {
        // v281: reserve cap, matching the scheduleBotMove revision,
        // so the placeholder and the revision agree and a skip roll
        // cannot jump the persona past the final-move window.
        return Math.max(3000, Math.min(game.personaShotClockThinkMs, game.clocks.bot - 8750));
      }
      // Final move on the countdown: it must land inside the 9s
      // window, so cap the think at 8s (1s margin for the poll).
      // v281: was 7000, which landed the final move with up to 12s
      // left from a 19s clock. v307: the cap is the window minus 1s
      // (8s), so the move still lands inside the countdown; from a
      // 19s clock it lands with up to 11s left instead of inside 1-8s.
      // The no-stored-think fallback is the 5s placeholder, under
      // either cap.
      return Math.min(think, 8000);
    }
    return think;
  }
  return game.clocks.human <= 0 ? 2000 : 5000;
}
function startBotTurn(game) {
  game.turn = 'bot'; game.turnStartedAt = Date.now();
  // Arm the persona final move before the think is chosen: this turn
  // is the one that plays with 1-8 seconds left, if the clock is
  // under 20s and the final move has not been spent yet.
  if (game.botType === 'persona' && game.clocks.bot < 20000 && !game.personaFinalMoveDone) game.personaFinalMovePending = true;
  // v160 shot clock: when the human clock is at 0 the persona plays
  // on the 9s countdown — roll the turn's think ONCE here, so the
  // placeholder (botThinkMsFor) and the revision (scheduleBotMove)
  // agree. Easy moves, 4-8s (averaging 6s); 1 in 6 the think runs
  // past the window (15s), so the countdown expires first and the
  // game ends by score. The final move is exempt: it keeps its
  // clock-based timing (1-8s left). Cleared on every other turn so
  // a stale value never leaks into a normal think.
  if (game.botType === 'persona' && game.clocks.human <= 0 && !game.personaFinalMovePending && !game.personaFinalMoveDone) {
    game.personaShotClockThinkMs = Math.random() < 1 / 6 ? 15000 : 4000 + Math.floor(Math.random() * 4000);
  } else {
    game.personaShotClockThinkMs = null;
  }
  game.botThinkMs = botThinkMsFor(game);
  game.botThinkUntil = Date.now() + game.botThinkMs;
  scheduleBotMove(game);
}

async function finishIfNeeded(game, user) {
  if (game._pendingNoMovesEnd) {
    delete game._pendingNoMovesEnd;
    const winner = game.scores.human > game.scores.bot ? 'human' : game.scores.bot > game.scores.human ? 'bot' : 'draw';
    await endGame(game, user, 'No possible moves', winner);
    return true;
  }
  if (game.clocks.human <= 0 && game.clocks.bot <= 0) {
    const winner = game.scores.human > game.scores.bot ? 'human' : game.scores.bot > game.scores.human ? 'bot' : 'draw';
    await endGame(game, user, 'Final score', winner);
    return true;
  }
  return false;
}
// Offline sync validation (v106): a finished game played on the device
// is only trusted after a full replay against the server engine. The
// client sends the per-move rack log (`plays`) because state.moves
// carries words/scores but no placements, and the state alone cannot be
// replayed. Pure function (no DB): returns {ok:true} or
// {ok:false, error}. With opts.shapeOnly it runs only the cheap shape
// checks, so the endpoint can do shape -> idempotency check -> replay
// in that order. Never throws on a malformed payload: anything the
// replay cannot make sense of is a 422, not a 500.
function validateOfflineSync(eng, payload, opts = {}) {
  const fail = (error) => ({ ok: false, error });
  if (!payload || typeof payload !== 'object') return fail('Missing game payload.');
  const { offlineId, botType, botElo, playerEloAtStart, eloDelta: delta, state, plays } = payload;
  if (typeof offlineId !== 'string' || !offlineId.trim()) return fail('offlineId is required.');
  if (botType !== 'competitive' && botType !== 'fishstick') return fail('botType must be competitive or fishstick.');
  if (!Number.isFinite(playerEloAtStart)) return fail('playerEloAtStart must be a number.');
  if (!Number.isFinite(delta)) return fail('eloDelta must be a number.');
  if (!Number.isFinite(botElo)) return fail('botElo must be a number.');
  if (botType === 'fishstick' && botElo !== 3000) return fail('Fishstick botElo must be 3000.');
  if (botType === 'competitive' && botElo !== playerEloAtStart) return fail('Competitive botElo must equal playerEloAtStart.');
  if (!state || typeof state !== 'object') return fail('state is required.');
  if (state.status !== 'finished') return fail('state.status must be finished.');
  if (state.winner !== 'human' && state.winner !== 'bot' && state.winner !== 'draw') return fail('state.winner must be human, bot, or draw.');
  // A forfeit before any move is a real game (the human forfeited at
  // once): plays is empty, the board is empty, scores are 0-0, and the
  // bot wins. Bots never forfeit, so a no-move forfeit with the human
  // as winner (or any points on the board) is not a real game.
  if (!Array.isArray(plays)) return fail('plays must be an array.');
  if (plays.length === 0) {
    const noMoveForfeit = (state.reason === 'By forfeit' || state.reason === 'By abandonment.') && state.winner === 'bot'
      && state.scores && state.scores.human === 0 && state.scores.bot === 0
      && state.moves && Array.isArray(state.moves.human) && state.moves.human.length === 0
      && Array.isArray(state.moves.bot) && state.moves.bot.length === 0;
    if (!noMoveForfeit) return fail('plays must be a non-empty array.');
  }
  if (!Array.isArray(state.board) || state.board.length !== eng.SIZE || state.board.some((r) => !Array.isArray(r) || r.length !== eng.SIZE)) return fail('state.board must be a 10x10 board.');
  if (!state.premiums || typeof state.premiums !== 'object') return fail('state.premiums is required.');
  if (!state.scores || !Number.isFinite(state.scores.human) || !Number.isFinite(state.scores.bot)) return fail('state.scores must have human and bot numbers.');
  if (!state.moves || !Array.isArray(state.moves.human) || !Array.isArray(state.moves.bot)) return fail('state.moves must have human and bot arrays.');
  if (opts.shapeOnly) return { ok: true };
  try {
    return replayOfflineSync(eng, payload);
  } catch (e) {
    return fail('Replay failed: ' + (e && e.message ? e.message : String(e)));
  }
}
function replayOfflineSync(eng, payload) {
  const fail = (error) => ({ ok: false, error });
  const { botType, botElo, playerEloAtStart, eloDelta: delta, state, plays } = payload;
  const premiums = state.premiums;
  const board = eng.emptyBoard();
  board.__premiums = premiums; // solver reads premiums from here
  const scores = { human: 0, bot: 0 };
  const moveIdx = { human: 0, bot: 0 };
  // Last play per side, for the rack-evolution check: unplayed tiles
  // never move, so the next rack for a side may differ from the last
  // only at the indices its last move vacated.
  const lastPlay = {};
  const placementsKey = (ps) => ps.map((p) => `${p.row},${p.col},${p.letter}`).sort().join('|');
  for (const play of plays) {
    if (!play || (play.side !== 'human' && play.side !== 'bot')) return fail('Each play needs side human or bot.');
    const side = play.side;
    if (!Array.isArray(play.rack) || play.rack.length !== 6 || play.rack.some((l) => typeof l !== 'string' || l.length !== 1)) return fail('Each play needs a 6-letter rack.');
    if (!Array.isArray(play.placements) || play.placements.length === 0 || play.placements.some((p) => !p || !Number.isInteger(p.row) || !Number.isInteger(p.col) || typeof p.letter !== 'string' || p.letter.length !== 1)) return fail('Each play needs placements with row, col, and a single letter.');
    const prev = lastPlay[side];
    if (prev) {
      // v168: unplayed tiles are never REPLACED — every letter the
      // previous rack held at an unplayed index must still be in this
      // rack — but their ORDER may change. Shuffle and rack
      // drag-reorder permute the rack between moves, and the payload
      // carries no record of that, so the old positional check
      // rejected every shuffled game (422 "Rack changed at an
      // unplayed index"), the drain marked it 'rejected', and the
      // game silently never reached Game History. The drawn tiles are
      // the only letters allowed to differ, and they are exactly the
      // letters not accounted for here — a swapped-in tile still
      // fails, because the unplayed letter it replaced goes missing.
      const used = new Set(prev.usedIndices);
      const need = {};
      prev.rack.forEach((l, i) => { if (!used.has(i)) need[l] = (need[l] || 0) + 1; });
      const have = {};
      play.rack.forEach((l) => { have[l] = (have[l] || 0) + 1; });
      for (const l in need) {
        if ((have[l] || 0) < need[l]) return fail(`Unplayed tile ${l} missing before a ${side} move.`);
      }
    }
    const isFirst = eng.boardIsEmpty(board);
    const res = eng.validatePlay(board, play.rack, play.placements, premiums, isFirst);
    if (!res.valid) return fail(`Invalid ${side} play: ${res.error || 'rejected'}${res.invalidWords ? ' (' + res.invalidWords.join(', ') + ')' : ''}`);
    const rec = state.moves[side][moveIdx[side]];
    if (!rec) return fail(`More ${side} plays than recorded moves.`);
    if (res.score !== rec.score) return fail(`${side} move ${moveIdx[side] + 1}: replayed score ${res.score} does not match recorded ${rec.score}.`);
    if (res.mainWord !== rec.mainWord) {
      // v209: a single-tile play forms two words (one per direction) and
      // the solver records the span word while validatePlay reports the
      // higher-scoring one — the same legal play has two honest names
      // (Doppelganger's pick is random inside its score bucket, so no
      // deterministic rule reproduces it). Accept the recorded word
      // when it is one of the words the play actually formed; the
      // score, board, winner and Elo checks below still bind the game.
      // Multi-tile plays have one unambiguous main word, so the exact
      // check still applies to them.
      const singleTile = play.placements.length === 1;
      const formed = singleTile && (res.words || []).some((w) => w.word === rec.mainWord);
      if (!formed) return fail(`${side} move ${moveIdx[side] + 1}: replayed main word ${res.mainWord} does not match recorded ${rec.mainWord}.`);
    }
    moveIdx[side]++;
    if (side === 'bot') {
      // Bot moves are checked against the solver on the board BEFORE
      // this play. Fishstick is deterministic (exactly moves[0]);
      // Competitive is a dice roll inside the legal list, so only
      // membership in the list (with the recorded score) is checked.
      const moves = eng.findMoves(board, play.rack, isFirst, true);
      if (!moves.length) return fail('Bot has no legal move here.');
      const key = placementsKey(play.placements);
      if (botType === 'fishstick') {
        if (placementsKey(moves[0].placements) !== key || moves[0].score !== res.score) return fail('Fishstick move is not the best move.');
      } else {
        if (!moves.some((m) => placementsKey(m.placements) === key && m.score === res.score)) return fail('Competitive move is not in the legal move list.');
      }
    }
    // Which rack indices this play vacated (first-match, same as
    // applyMove), for the next rack-evolution check on this side.
    const remaining = play.rack.slice();
    const usedIndices = [];
    for (const p of play.placements) {
      const idx = remaining.indexOf(p.letter);
      if (idx < 0) return fail('Placed letter is not in the rack.');
      usedIndices.push(idx);
      remaining[idx] = null;
    }
    lastPlay[side] = { rack: play.rack.slice(), usedIndices };
    for (const p of play.placements) board[p.row][p.col] = p.letter;
    scores[side] += res.score;
  }
  if (moveIdx.human !== state.moves.human.length || moveIdx.bot !== state.moves.bot.length) return fail('Recorded moves do not match the play log.');
  for (let r = 0; r < eng.SIZE; r++) {
    for (let c = 0; c < eng.SIZE; c++) {
      if ((board[r][c] || '') !== (state.board[r][c] || '')) return fail('Replayed board does not match the recorded board.');
    }
  }
  if (scores.human !== state.scores.human || scores.bot !== state.scores.bot) return fail('Replayed scores do not match the recorded scores.');
  // v239: an abandonment keeps its winner too — the abandoner loses
  // regardless of the score, same as a forfeit.
  if (state.reason !== 'By forfeit' && state.reason !== 'By abandonment.') {
    const expectedWinner = scores.human > scores.bot ? 'human' : scores.bot > scores.human ? 'bot' : 'draw';
    if (state.winner !== expectedWinner) return fail('Winner does not match the scores.');
  }
  const actual = state.winner === 'human' ? 1 : state.winner === 'bot' ? 0 : 0.5;
  // v199: Fishstick moves nobody's Elo — the submitted delta is
  // ignored (older clients still send the pre-freeze delta) and
  // the endpoint applies 0. Only competitive games are checked
  // against the expected delta.
  if (botType !== 'fishstick') {
    const expectedDelta = eng.eloDelta(playerEloAtStart, botElo, actual);
    if (delta !== expectedDelta) return fail(`eloDelta ${delta} does not match the expected ${expectedDelta}.`);
  }
  return { ok: true };
}
const DEF_PLACEHOLDER = 'a valid word in the Duello word list';
function isRealDef(entry) { return entry && entry.def && entry.def !== DEF_PLACEHOLDER; }
function stemCandidates(w) {
  // Inflected forms are most of the missing definitions: WordNet lists
  // base lemmas, ENABLE lists plurals, past tenses, -ing forms, etc.
  // Stripping a suffix and looking up the base turns ~37k placeholder
  // words into real definitions (dictionary coverage 35% -> ~64%).
  const out = [];
  const push = (c) => { if (c && c.length >= 2 && !out.includes(c)) out.push(c); };
  if (w.endsWith('IES') && w.length > 4) push(w.slice(0, -3) + 'Y');
  // v212: comparative/superlative of a -Y adjective (LINIER -> LINY,
  // LINIEST -> LINY) — tried before the generic -ER/-EST strip, so
  // the -Y base wins over the bare stem. The build script's
  // deriveOrphans still prefers "more/most + base" for these; this
  // is the runtime fallback for any word missing from the bundle.
  if (w.endsWith('IER') && w.length > 4) push(w.slice(0, -3) + 'Y');
  if (w.endsWith('IEST') && w.length > 5) push(w.slice(0, -4) + 'Y');
  // v212: Latin plurals (LARVAE -> LARVA, FUNGI -> FUNGUS, ALUMNI ->
  // ALUMNUS). Only resolves when the singular is defined, so a
  // non-plural word ending in -AE/-I simply misses.
  if (w.endsWith('AE') && w.length > 3) push(w.slice(0, -2) + 'A');
  if (w.endsWith('I') && w.length > 3) push(w.slice(0, -1) + 'US');
  if (w.endsWith('ING') && w.length > 5) { push(w.slice(0, -3)); push(w.slice(0, -3) + 'E'); }
  if (w.endsWith('NESS') && w.length > 6) push(w.slice(0, -4));
  if (w.endsWith('MENT') && w.length > 6) push(w.slice(0, -4));
  if (w.endsWith('EST') && w.length > 5) push(w.slice(0, -3));
  if (w.endsWith('ES') && w.length > 4) push(w.slice(0, -2));
  if (w.endsWith('ED') && w.length > 4) { push(w.slice(0, -2)); push(w.slice(0, -1)); }
  if (w.endsWith('ER') && w.length > 4) push(w.slice(0, -2));
  if (w.endsWith('LY') && w.length > 4) push(w.slice(0, -2));
  if (w.endsWith('D') && w.length > 4) push(w.slice(0, -1));
  if (w.endsWith('S') && w.length > 3) push(w.slice(0, -1));
  // Doubled consonant before -ING/-ED/-ER/-EST: RUNNING -> RUN, STOPPED -> STOP.
  for (const suf of ['ING', 'ED', 'ER', 'EST']) {
    if (w.endsWith(suf) && w.length > suf.length + 2) {
      const base = w.slice(0, -suf.length);
      if (base.length >= 3 && base[base.length - 1] === base[base.length - 2]) push(base.slice(0, -1));
    }
  }
  // Derivational suffixes: -ATION/-TION/-ITY/-OUS/-IVE/-IST/-ISM/-AL/-IC/
  // -ANT/-ENT/-FUL/-LESS/-AGE/-SHIP/-HOOD/-DOM/-IZE/-ISE.
  if (w.endsWith('ATION') && w.length > 6) { push(w.slice(0, -5)); push(w.slice(0, -5) + 'E'); }
  if (w.endsWith('TION') && w.length > 5) { push(w.slice(0, -4)); push(w.slice(0, -4) + 'E'); }
  if (w.endsWith('SION') && w.length > 5) push(w.slice(0, -4));
  if (w.endsWith('ITY') && w.length > 5) { push(w.slice(0, -3)); push(w.slice(0, -3) + 'E'); }
  if (w.endsWith('OUS') && w.length > 5) push(w.slice(0, -3));
  if (w.endsWith('IVE') && w.length > 5) { push(w.slice(0, -3)); push(w.slice(0, -3) + 'E'); }
  if (w.endsWith('IST') && w.length > 5) push(w.slice(0, -3));
  if (w.endsWith('ISM') && w.length > 5) push(w.slice(0, -3));
  if (w.endsWith('AL') && w.length > 5) push(w.slice(0, -2));
  if (w.endsWith('IC') && w.length > 5) push(w.slice(0, -2));
  if (w.endsWith('ANT') && w.length > 5) push(w.slice(0, -3));
  if (w.endsWith('ENT') && w.length > 5) push(w.slice(0, -3));
  if (w.endsWith('FUL') && w.length > 5) push(w.slice(0, -3));
  if (w.endsWith('LESS') && w.length > 6) push(w.slice(0, -4));
  if (w.endsWith('AGE') && w.length > 5) push(w.slice(0, -3));
  if (w.endsWith('SHIP') && w.length > 6) push(w.slice(0, -4));
  if (w.endsWith('HOOD') && w.length > 6) push(w.slice(0, -4));
  if (w.endsWith('DOM') && w.length > 5) push(w.slice(0, -3));
  if (w.endsWith('IZE') && w.length > 5) push(w.slice(0, -3));
  if (w.endsWith('ISE') && w.length > 5) push(w.slice(0, -3));
  return out;
}
// Part of speech for Jeff's 118 two-letter words — same map as
// scripts/build-dictionary.js, applied at runtime so an older
// definitions.json (pos '' for all 118) still shows a part of speech
// in the same "(pos) — definition" format as other words.
const JEFF2_POS = {AA:"noun",AB:"noun",AD:"noun",AE:"noun",AG:"adjective",AH:"interjection",AI:"noun",AL:"noun",AM:"verb",AN:"article",AR:"noun",AS:"adverb",AT:"preposition",AW:"interjection",AX:"noun",AY:"noun",BA:"noun",BE:"verb",BI:"noun",BO:"noun",BY:"noun",DA:"noun",DE:"preposition",DI:"noun",DO:"noun",ED:"adjective",EF:"noun",EH:"interjection",EL:"noun",EM:"noun",EN:"noun",ER:"interjection",ES:"noun",ET:"verb",EW:"interjection",EX:"noun",FA:"noun",FE:"noun",FI:"noun",GI:"noun",GO:"verb",HA:"interjection",HE:"pronoun",HI:"interjection",HM:"interjection",HO:"interjection",ID:"noun",IF:"conjunction",IN:"verb",IS:"verb",IT:"pronoun",JO:"noun",KA:"noun",KI:"noun",LA:"noun",LI:"noun",LO:"interjection",MA:"noun",ME:"pronoun",MI:"noun",MM:"interjection",MO:"noun",MU:"noun",MY:"pronoun",NA:"adverb",NE:"adjective",NO:"noun",NU:"noun",OD:"noun",OE:"noun",OF:"preposition",OH:"interjection",OI:"interjection",OK:"adjective",OM:"noun",ON:"noun",OP:"noun",OR:"noun",OS:"noun",OW:"interjection",OX:"noun",OY:"interjection",PA:"noun",PE:"noun",PI:"noun",PO:"noun",QI:"noun",RE:"noun",SH:"interjection",SI:"noun",SO:"noun",TA:"interjection",TE:"noun",TI:"noun",TO:"preposition",UH:"interjection",UM:"interjection",UN:"noun",UP:"verb",US:"pronoun",UT:"noun",WE:"pronoun",WO:"noun",XI:"noun",XU:"noun",YA:"pronoun",YE:"pronoun",YO:"interjection",ZA:"noun"};
// No definition may ever read "plural of X", "past tense of X",
// "form of X — ...", or a Webster "See X" pointer ("See Note under
// Our."): those are replaced with the core word's own definition,
// directly, with no prefix. Jeff, Nov 1, 2026; See-pointers added
// Nov 5, 2026 after OURS showed "See Note under Our." This covers
// stored Webster entries ("form of ABASER — ..."), Wiktionary/dictionary
// glosses ("plural of aal"), and stemmed forms. Jeff's own 2-letter
// glosses (AM/IS: 'form of "to be"') do not match these patterns and
// are left verbatim.
function coreWordFromDef(def) {
  const d = String(def || '').trim();
  let m = d.match(/^form of ([A-Z][A-Z\-]*) — /);
  if (m) return m[1];
  m = d.match(/^(?:plural|past tense|past participle|present participle|third-person singular|comparative|superlative|alternative form|elongated form|variant form) of ([A-Za-z][A-Za-z\-']*)/i);
  if (m) return m[1].toUpperCase();
  // Webster cross-references: "See Note under Our." (OURS) and
  // "See Eke." / "See Have." — the word after See is always a
  // capitalised headword, which is what separates a cross-reference
  // from a real definition that happens to start with "see"
  // ("see with attention", "seed of ...", "seemingly ...").
  // The base word's own definition is used, never the pointer.
  m = d.match(/^[Ss]ee (?:[Nn]ote )?[Uu]nder ([A-Za-z][A-Za-z\-']*)/);
  if (m) return m[1].toUpperCase();
  m = d.match(/^[Ss]ee ([A-Z][A-Za-z\-]*)[.\s]/);
  if (m) return m[1].toUpperCase();
  return null;
}
function isMorphologicalDef(def) { return !!coreWordFromDef(def); }
// Resolve a bundled entry to a real, non-morphological definition:
// follow "form of X — ..." / "plural of x" chains to the core word.
// Returns {pos, definition} or null if the core has no real definition.
function resolvedBundledDef(word, seen) {
  const w = String(word || '').toUpperCase();
  if (seen && seen.has(w)) return null;
  const entry = DEFS[w];
  if (!isRealDef(entry)) return null;
  const src = DEFS_SRC[w] || 'wordnet';
  const core = coreWordFromDef(entry.def);
  if (!core || core === w) return { pos: entry.pos || '', definition: entry.def, src };
  // Webster "form of X — <X's definition>": the core definition is
  // already embedded after the dash, so use it even if X is not a
  // separate bundled entry.
  const dash = entry.def.indexOf(' — ');
  const nextSeen = new Set(seen || []); nextSeen.add(w);
  const coreResolved = resolvedBundledDef(core, nextSeen);
  if (coreResolved) return coreResolved;
  if (dash >= 0) return { pos: entry.pos || '', definition: entry.def.slice(dash + 3), src };
  return null;
}
function bundledDefinition(word) {
  const w = String(word || '').toUpperCase();
  const direct = resolvedBundledDef(w, null);
  if (direct) return { word: w, pos: direct.pos || JEFF2_POS[w] || '', definition: direct.definition, src: direct.src };
  // Stem to a base word and return its core definition directly,
  // with no "form of" prefix.
  const cands = [...stemCandidates(w)];
  for (const c of [...cands]) for (const c2 of stemCandidates(c)) if (!cands.includes(c2)) cands.push(c2);
  for (const base of cands) {
    const resolved = resolvedBundledDef(base, null);
    if (resolved) return { word: w, pos: resolved.pos || '', definition: resolved.definition, src: resolved.src };
  }
  return null;
}
// Live fallback for words the bundled WordNet set does not cover
// (bundled coverage is ~64% of the word list even with stemming; the
// rest are mostly ENABLE-only words, plus common 3-letter words WordNet
// simply does not list, like AND or APP). A free dictionary API is
// tried with a short timeout and cached in memory; on any failure the
// bundled fallback below is returned, so a slow or down API can never
// break the definition popover. Only the queried game word is sent.
const DEF_CACHE = new Map();
function stripHtml(t) { return String(t || '').replace(/<[^>]*>/g, '').replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').trim(); }
async function fetchWithTimeout(url, ms, headers) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), ms);
  try { const r = await fetch(url, { signal: ctrl.signal, headers }); return r; }
  catch { return null; } finally { clearTimeout(timer); }
}
async function fetchDictApi(wordLower) {
  try {
    const r = await fetchWithTimeout('https://api.dictionaryapi.dev/api/v2/entries/en/' + encodeURIComponent(wordLower), 1500);
    if (!r || !r.ok) return null;
    const arr = await r.json();
    const meanings = Array.isArray(arr) && arr[0] && arr[0].meanings;
    if (!meanings) return null;
    // Meanings come back most-common first, but the first meaning's
    // first gloss can be circular ("To run." for RUN) or a chopped
    // long sentence, so scan for the first gloss that is a real,
    // whole definition. Fall back to the first gloss seen, so a word
    // whose only gloss is morphological still resolves through
    // resolveLiveMorph below.
    let first = null;
    for (const meaning of meanings) {
      const defs = (meaning && meaning.definitions) || [];
      for (const d of defs) {
        if (!d || !d.definition) continue;
        if (!first) first = { pos: meaning.partOfSpeech || '', definition: d.definition };
        if (!isMorphologicalDef(d.definition) && !isCircularDef(d.definition, wordLower) && !isCutDef(d.definition)) {
          return { pos: meaning.partOfSpeech || '', definition: d.definition };
        }
      }
    }
    return first;
  } catch { return null; }
}
async function fetchWiktionary(wordLower) {
  // Wiktionary covers many ENABLE-only words WordNet and dictionaryapi
  // miss (ABOIL, AAL, and other Scrabble words are Wiktionary entries).
  try {
    const r = await fetchWithTimeout('https://en.wiktionary.org/api/rest_v1/page/definition/' + encodeURIComponent(wordLower), 2000, { 'User-Agent': 'Duello/1.0 (definition lookup)', 'Accept': 'application/json' });
    if (!r || !r.ok) return null;
    const data = await r.json();
    const entries = (data && data.en) || [];
    for (const e of entries) {
      const defs = (e.definitions || []).map(x => x && x.definition).filter(Boolean).map(stripHtml).filter(Boolean);
      // First gloss that fits whole and says something real; else the
      // entry's first gloss (morphological ones still resolve).
      for (const clean of defs) {
        if (!isMorphologicalDef(clean) && !isCircularDef(clean, wordLower) && !isCutDef(clean)) return { pos: e.partOfSpeech || '', definition: clean };
      }
      if (defs[0]) return { pos: e.partOfSpeech || '', definition: defs[0] };
    }
    return null;
  } catch { return null; }
}
// A definition that only restates the word ("To run." for RUN) is no
// definition at all: strip stopwords and the headword itself (with
// its usual inflections), and call it circular when nothing is left.
const DEF_STOPWORDS = new Set(['to', 'a', 'an', 'the', 'of', 'and', 'or', 'in', 'on', 'for', 'with', 'by', 'as', 'at', 'be', 'is', 'are', 'was', 'were', 'it', 'its', 'this', 'that', 'one']);
function stemToken(t) {
  let s = String(t || '').toLowerCase();
  for (const suf of ['ing', 'ed', 'es', 's']) if (s.length > suf.length + 1 && s.endsWith(suf)) { s = s.slice(0, -suf.length); break; }
  // Doubled consonant from -ing/-ed: running -> runn -> run.
  if (s.length >= 3 && s[s.length - 1] === s[s.length - 2]) s = s.slice(0, -1);
  return s;
}
function isCircularDef(def, wordLower) {
  const toks = String(def || '').toLowerCase().match(/[a-z]+/g) || [];
  const rest = toks.filter(t => !DEF_STOPWORDS.has(t) && stemToken(t) !== stemToken(wordLower));
  return rest.length === 0;
}
// True when shortenDefinition would chop the gloss (first sentence
// over 140 chars): the live chain prefers a whole sense over one.
function isCutDef(def) { return shortenDefinition(def).endsWith('…'); }
// Both live sources are fetched in parallel; when both land, a whole
// (uncut) sense beats a chopped one, else dictionaryapi.dev wins.
function pickLiveCandidate(a, b) {
  if (a && b && isCutDef(a.definition) && !isCutDef(b.definition)) return b;
  return a || b;
}
async function fetchLiveRaw(wordLower) {
  // dictionaryapi.dev is the preferred source: if it lands a whole
  // definition, use it at once instead of waiting on Wiktionary.
  // Only when its best sense is chopped (or it misses) is the
  // Wiktionary result awaited, so a whole sense there can win.
  const bP = fetchWiktionary(wordLower);
  bP.catch(() => {});
  let a = null;
  try { a = await fetchDictApi(wordLower); } catch {}
  if (a && !isCutDef(a.definition)) return a;
  let b = null;
  try { b = await bP; } catch {}
  return pickLiveCandidate(a, b);
}
// Resolve a live definition that is only a morphological reference
// ("plural of aal", "past tense of ...") to the core word's own
// definition, directly. Bundled core first, then a live fetch for the
// core word, recursing at most 3 levels (e.g. plural -> alternative
// form -> core). Returns null if no core definition lands.
async function resolveLiveMorph(live, depth) {
  if (!live || !isMorphologicalDef(live.definition)) return live;
  if (depth >= 3) return null;
  const core = coreWordFromDef(live.definition);
  if (!core) return null;
  const bundledCore = bundledDefinition(core);
  // A curated core is final (v118): use it at once. A pre-curated
  // core may be a rare sense, so try the live core first and keep the
  // bundled one only as a fallback.
  if (bundledCore && (bundledCore.src === 'wiktionary' || bundledCore.src === 'curated')) return { pos: bundledCore.pos || '', definition: bundledCore.definition };
  try {
    const coreLive = await fetchLiveRaw(core.toLowerCase());
    if (coreLive) return await resolveLiveMorph(coreLive, depth + 1);
  } catch {}
  if (bundledCore) return { pos: bundledCore.pos || '', definition: bundledCore.definition };
  return null;
}
// Definitions stay short: one sentence only. A longer gloss is cut
// to its first sentence (the core sense), and a first sentence that
// still runs long is cut to its first complete clause under the cap
// (140 chars — the longest bundled definition). Abbreviations
// (e.g., i.e.) never end a sentence, and a gloss with no terminal
// punctuation is already a single short phrase, so it is kept whole.
const DEF_MAX_LEN = 140;
function shortenDefinition(def) {
  let d = String(def || '').trim();
  if (!d) return d;
  // First sentence: the first . ! ? followed by whitespace + a capital
  // (or the end of the string). "e.g." / "i.e." / "etc." are followed
  // by lowercase, so they never split.
  const end = d.search(/[.!?](?=\s+[A-Z]|$)/);
  if (end >= 0) d = d.slice(0, end + 1).trim();
  if (d.length <= DEF_MAX_LEN) return d;
  // Cut to the last clause boundary (semicolon, comma, dash) inside
  // the cap; otherwise the last word boundary inside the cap.
  const cut = d.slice(0, DEF_MAX_LEN);
  const boundary = Math.max(cut.lastIndexOf(';'), cut.lastIndexOf(','), cut.lastIndexOf(' — '));
  let out;
  if (boundary > 40) out = cut.slice(0, boundary).trim();
  else { const space = cut.lastIndexOf(' '); out = (space > 40 ? cut.slice(0, space) : cut).trim(); }
  // A cut is marked, so it reads as shortened on purpose instead of
  // breaking off mid-thought. The ellipsis counts inside the cap.
  if (out.length >= DEF_MAX_LEN) out = out.slice(0, DEF_MAX_LEN - 1).trim();
  return out + '…';
}
async function getDefinition(word) {
  const w = String(word || '').toUpperCase();
  const bundled = bundledDefinition(w);
  // A curated entry is final (v118): it is the shortest, most-common
  // sense, picked at build time from every source, and already short
  // (hard cap 150 chars). No live fetch overrides it — the live chain
  // below runs only for words with no curated entry. The src marker
  // stays server-side: the response is still just {word, pos, definition}.
  if (bundled) return { word: w, pos: bundled.pos || '', definition: bundled.definition };
  if (DEF_CACHE.has(w)) return DEF_CACHE.get(w);
  let live = await fetchLiveRaw(w.toLowerCase());
  if (live) live = await resolveLiveMorph(live, 0);
  if (live) {
    const out = { word: w, pos: live.pos || '', definition: shortenDefinition(live.definition) };
    DEF_CACHE.set(w, out);
    return out;
  }
  // Stemmed forms through Wiktionary: plurals / inflections that are
  // not themselves Wiktionary headwords (e.g. ABOILS -> ABOIL).
  // Return the core definition directly, with no "form of" prefix.
  if (!live) {
    const cands = [...stemCandidates(w)];
    for (const c of [...cands]) for (const c2 of stemCandidates(c)) if (!cands.includes(c2)) cands.push(c2);
    for (const base of cands.slice(0, 5)) {
      const baseLive = await fetchWiktionary(base.toLowerCase());
      if (baseLive) { live = await resolveLiveMorph(baseLive, 0); if (live) break; }
    }
  }
  if (live) {
    const out = { word: w, pos: live.pos || '', definition: shortenDefinition(live.definition) };
    DEF_CACHE.set(w, out);
    return out;
  }
  // v212 (LINIER case, Jeff, Nov 28, 2026): no placeholder any
  // more. The curated bundle now covers every playable word, so a
  // miss here means the word has no published gloss anywhere the
  // chain above could reach — say so (null; the endpoint answers
  // 404 and the client shows "Could not load definition.") instead
  // of dressing it up as "A valid Duello word.", which is what
  // LINIER showed until the rewrite closed its gap.
  return null;
}

// ---------- HTTP API ----------
// CORS for the iOS shell: the TestFlight app is served from
// capacitor://localhost, so its API calls are cross-origin and the
// browser would block them without these headers. Auth is a Bearer
// token (no cookies), so a wildcard origin is safe here.
const CORS_HEADERS = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'Authorization, Content-Type', 'Access-Control-Allow-Methods': 'GET, POST, OPTIONS' };
function sendJson(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body), ...CORS_HEADERS });
  res.end(body);
}
// v334 (Jeff, Dec 21, 2026 — bandwidth): ETag / 304 for the hot
// polled API GETs (/api/friends every 2s from the challenge poll,
// /api/challenges/incoming, /api/leaderboard, /api/me). Same
// pattern the static handler already uses: the ETag is a sha1 of
// the exact JSON body, so a 304 is only ever sent when the body
// the client already holds is byte-identical to the fresh one.
// The client sends If-None-Match via api() (see apiEtagCache) and
// reuses its cached body on a 304, so an unchanged poll costs
// ~0 bytes instead of the full payload (friends rows carry full
// photoData). Cache-Control is private, max-age=0, must-revalidate:
// the client revalidates every call and never serves a stale
// body from its own cache. ETag is exposed for the cross-origin
// (capacitor://) fetch via Access-Control-Expose-Headers —
// without it the client cannot read the header at all.
function sendJsonEtag(res, req, code, obj) {
  const body = JSON.stringify(obj);
  const etag = '"' + crypto.createHash('sha1').update(body).digest('hex') + '"';
  const headers = { 'ETag': etag, 'Cache-Control': 'private, max-age=0, must-revalidate', 'Access-Control-Expose-Headers': 'ETag', ...CORS_HEADERS };
  if (req.headers['if-none-match'] === etag) {
    res.writeHead(304, headers);
    return res.end();
  }
  res.writeHead(code, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body), ...headers });
  res.end(body);
}
function readBody(req) {
  return new Promise((resolve) => {
    let data = '';
    req.on('data', chunk => { data += chunk; if (data.length > 1e6) req.destroy(); });
    req.on('end', () => { try { resolve(data ? JSON.parse(data) : {}); } catch { resolve({}); } });
  });
}
// v187: raw bytes (the share-card PNG upload) — readBody above is
// JSON-only, so binary bodies need their own reader. Caps at 3MB.
function readRawBody(req) {
  return new Promise((resolve) => {
    const chunks = [];
    let size = 0;
    req.on('data', chunk => { chunks.push(chunk); size += chunk.length; if (size > 3e6) req.destroy(); });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', () => resolve(Buffer.concat(chunks)));
  });
}
async function loadGameForUser(user, id) {
  // Either player of a real game can load it: the challenger by
  // user_id, the recipient by opponent_id. Bot games only ever
  // match the owner.
  const r = await q('SELECT * FROM games WHERE id=$1 AND (user_id=$2 OR opponent_id=$2)', [id, user.id]);
  return r.rows[0] ? loadGameRow(r.rows[0]) : null;
}

// ---------- Background persona simulation (v171) ----------
// Personas are fake players, so their Elos would sit still unless a
// real user plays them. A small unref'd timer simulates
// persona-vs-persona games in the background: 2 games every 2
// minutes, K=32 zero-sum with the standard Elo expected score, so
// Elos drift the way real play would move them. No game rows are
// written — only the personas table's elo column moves — and there is
// no ceiling: Elos drift up without bound and are floored at 0.
// PERSONA_SIM=off disables it (the harness sets this, and
// the timer only starts after initDb succeeds and the server is
// listening, so a failed Postgres connection never starts it).
const PERSONA_SIM_MIN_ELO = 0;
const PERSONA_SIM_EVERY_MS = 2 * 60 * 1000;
const PERSONA_SIM_GAMES_PER_TICK = 2;
// v224 (Dec 1, 2026 — Jeff: upsets should be fairly common, ~40%):
// the sim's WIN DRAW treats no Elo gap as larger than this, so a big
// underdog still wins ~39% of sim games instead of ~3-9%. The Elo
// DELTA still uses the true Elos (standard eloDelta), so an isolated
// top persona that keeps losing to the field bleeds Elo back toward
// the pack — that is what compresses the top gap. No persona is
// special-cased; the cap binds only on lopsided pairings (the ±40
// matchmaking window is untouched).
const PERSONA_SIM_MAX_GAP = 75;
function clampPersonaElo(elo) { return Math.max(0, Math.round(elo)); }
// Pure: one simulated game between two Elos. The winner is drawn
// from the Elo expected score with the gap capped at
// PERSONA_SIM_MAX_GAP (v224 — see above); the delta is K=32
// zero-sum on the TRUE Elos, exactly like a human game (engine
// eloDelta), then floored at 0 (no ceiling).
// v336 (Jeff, Dec 21, 2026): zero-sum floor — the old code floored
// the loser at 0 but let the winner keep the full gain, creating
// points out of thin air whenever the floor bound. The winner now
// gains only what the loser actually lost, so the two Elos always
// sum to the same total — no points created, ever.
function simulatePersonaGame(aElo, bElo, rand) {
  const gap = bElo - aElo;
  const effGap = Math.max(-PERSONA_SIM_MAX_GAP, Math.min(PERSONA_SIM_MAX_GAP, gap));
  const expectedA = 1 / (1 + Math.pow(10, effGap / 400));
  const aWins = rand() < expectedA;
  const dA = eloDelta(aElo, bElo, aWins ? 1 : 0);
  const aNew = clampPersonaElo(aElo + dA);
  const bNew = clampPersonaElo(bElo - dA);
  if (aWins) return { winner: 'a', aElo: aElo + (bElo - bNew), bElo: bNew };
  return { winner: 'b', aElo: aNew, bElo: bElo + (aElo - aNew) };
}
// v336 (Jeff, Dec 21, 2026): field games — 1 in 5 sim games pairs
// across the FULL persona pool instead of the ±40 window, so the
// isolated top meets the field and the v224 mean-reversion (a
// strong player facing the field gains ~0 per win and loses ~32
// per loss) can pull it back toward the pack. The other 80% keep
// the ±40 near-partner rule, with the any-partner fallback when no
// near partner exists. The v224 upset rule is untouched: the win
// draw still uses the capped gap (75) and the delta still uses
// the true Elos via eloDelta.
const PERSONA_SIM_FIELD_SHARE = 0.2;
// Pure: pick a pair — a random persona, then a partner within the
// ±40 matchmaking window when one exists, else any other persona —
// except on a field roll (20%), when the partner is drawn
// uniformly from all other personas regardless of Elo.
function pickSimPair(personas, rand) {
  if (!personas || personas.length < 2) return null;
  const a = personas[Math.floor(rand() * personas.length)];
  const others = personas.filter(p => p.id !== a.id);
  if (rand() < PERSONA_SIM_FIELD_SHARE) return [a, others[Math.floor(rand() * others.length)]];
  const near = others.filter(p => Math.abs(p.elo - a.elo) <= 40);
  const pool = near.length ? near : others;
  return [a, pool[Math.floor(rand() * pool.length)]];
}
let personaSimRunning = false;
async function runPersonaSimTick() {
  if (personaSimRunning) return 0;
  personaSimRunning = true;
  try {
    const r = await q('SELECT id, elo FROM personas');
    const personas = r.rows || [];
    let played = 0;
    for (let i = 0; i < PERSONA_SIM_GAMES_PER_TICK; i++) {
      const pair = pickSimPair(personas, Math.random);
      if (!pair) break;
      const [a, b] = pair;
      const res = simulatePersonaGame(a.elo, b.elo, Math.random);
      await q('UPDATE personas SET elo=$1 WHERE id=$2', [res.aElo, a.id]);
      await q('UPDATE personas SET elo=$1 WHERE id=$2', [res.bElo, b.id]);
      // Keep the in-memory copy in step so a second game in the
      // same tick sees the updated Elos.
      a.elo = res.aElo; b.elo = res.bElo;
      played++;
    }
    return played;
  } catch (e) {
    console.error('Persona sim tick failed:', e.message);
    return 0;
  } finally {
    personaSimRunning = false;
  }
}
function startPersonaSim() {
  if (process.env.PERSONA_SIM === 'off') return false;
  const t = setInterval(() => { runPersonaSimTick(); }, PERSONA_SIM_EVERY_MS);
  if (t.unref) t.unref();
  return t;
}

// v212 (item 7, Jeff, Nov 28, 2026): Play Online persona pick.
// Widen the band gradually — 40, 50, 60, ... in steps of 10, no
// cap — and take a random persona from the first band that has
// anyone. A dominant #1 player (say 2000, pool tops at 1550) gets
// the closest available band with the usual random-within-band
// variety instead of the same nearest persona every time, and never
// ends up with no opponent. The pool is finite, so the widening
// always terminates with a match; the band cap only fires on an
// empty table (personas live ~50–1550 since v212 item 14; no real
// player is 10000 away from the whole pool), returning null so the
// caller can answer 503 as before. The background persona-vs-persona
// sim (pickSimPair) keeps its own ±40 window — this is Play Online only.
async function pickOnlinePersona(userElo) {
  for (let band = 40; band <= 10000; band += 10) {
    const r = await q('SELECT * FROM personas WHERE elo BETWEEN $1 AND $2 ORDER BY RANDOM() LIMIT 1', [userElo - band, userElo + band]);
    if (r.rows[0]) return r.rows[0];
  }
  return null;
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://localhost');
    const pathname = url.pathname;
    // CORS for the iOS shell: the TestFlight app is served from
    // capacitor://localhost, so its API calls are cross-origin and the
    // browser would block them without these headers. Auth is a Bearer
    // token (no cookies), so a wildcard origin is safe here. The
    // preflight (OPTIONS) answers with the same headers.
    if (req.method === 'OPTIONS') { res.writeHead(204, CORS_HEADERS); return res.end(); }
    // Static files — app-only (Jeff, Dec 7, 2026): the playable web
    // app is gone. / serves the landing page (landing.html); the
    // web-app files (/app.js, /engine.js, /sw.js, /style.css,
    // /words.txt, /definitions/, /daily-puzzles.json, /rules.html)
    // are not in this list, so they 404. Kept: /privacy.html and
    // /support.html and its clean alias /support (the App Store listing
    // needs the privacy and support URLs), the universal-links file
    // (/.well-known/apple-app-site-association — friend/puzzle/invite/
    // challenge deep links must keep opening the app), /favicon.ico
    // (served from the app icon), and the three
    // images the landing page and share previews need
    // (/assets/app-icon.png, /assets/logo.png, /assets/app-store-badge.png).
    // Everything under /api/* is below and unchanged — the iOS app
    // runs off the bundled UI and only talks to the API.
    // v334 (Jeff, Dec 21, 2026 — bandwidth): /robots.txt tells
    // crawlers to stay out of /api/ (the 1.28 MB /api/words and
    // the up-to-2 MB /api/share-card/ PNGs have zero legitimate
    // crawler callers). The landing page itself stays crawlable —
    // only /api/ is disallowed.
    if (req.method === 'GET' && (pathname === '/' || pathname === '/robots.txt' || pathname === '/privacy.html' || pathname === '/support.html' || pathname === '/support' || pathname === '/favicon.ico' || pathname === '/.well-known/apple-app-site-association' || pathname === '/assets/app-icon.png' || pathname === '/assets/logo.png' || pathname === '/assets/app-store-badge.png')) {
      const file = pathname === '/' ? 'landing.html' : pathname === '/favicon.ico' ? 'assets/app-icon.png' : pathname === '/support' ? 'support.html' : pathname.slice(1);
      const safe = path.join(ROOT, 'public', file);
      if (!safe.startsWith(path.join(ROOT, 'public'))) { res.writeHead(403); return res.end(); }
      let st;
      try { st = fs.statSync(safe); } catch { res.writeHead(404); return res.end('Not found'); }
      if (!st.isFile()) { res.writeHead(404); return res.end('Not found'); }
      const ext = path.extname(safe);
      // v312 (Jeff, Dec 16, 2026 — bandwidth): these files were served
      // with only a Content-Type, so every visit re-downloaded all
      // ~3.2 MB (logo.png alone 2.66 MB). Images cache for a year,
      // HTML/JSON for 5 minutes with revalidation; ETag +
      // Last-Modified with 304 support, so a revalidation costs bytes,
      // not megabytes.
      const cacheControl = staticCacheControl(ext);
      const etag = staticEtag(st);
      const lastModified = st.mtime.toUTCString();
      if (req.headers['if-none-match'] === etag || (req.headers['if-modified-since'] && Date.parse(req.headers['if-modified-since']) >= Math.floor(st.mtimeMs))) {
        res.writeHead(304, { 'Cache-Control': cacheControl, 'ETag': etag, 'Last-Modified': lastModified });
        return res.end();
      }
      // v185: the AASA file has no extension (the MIME map would call
      // it text/html) and Apple requires application/json.
      const type = pathname === '/.well-known/apple-app-site-association' ? 'application/json' : ext === '.js' ? 'text/javascript' : ext === '.css' ? 'text/css' : ext === '.txt' ? 'text/plain' : ext === '.json' ? 'application/json' : ext === '.png' ? 'image/png' : ext === '.jpg' || ext === '.jpeg' ? 'image/jpeg' : 'text/html';
      // v186/v187: share-link previews (the title INSIDE the card,
      // not the message text above it). A ?puzzle= link previews as
      // "Daily Puzzle"; a ?friend=<user> link previews as
      // "Add friend - @<handle>" with that user's share-card image;
      // a ?challenge= link previews as "Play Duello" with the app
      // icon. The handle is safe to interpolate as-is: usernames
      // are lowercase alphanumerics + underscore by validation.
      // Only the og meta changes — the <title> (browser tab) stays
      // "Duello", and a plain / is served unchanged. The service
      // worker keys by full URL, so each variant is its own cache
      // entry and the replace is never defeated by a cached /.
      if (pathname === '/') {
        let html = null;
        if (url.searchParams.has('friend')) {
          const fu = await getUserByUsername(String(url.searchParams.get('friend') || '').trim().toLowerCase());
          if (fu) {
            html = fs.readFileSync(safe, 'utf8')
              .replace('<meta property="og:title" content="Duello Crossword Game">', '<meta property="og:title" content="Add friend - @' + fu.username + '">')
              // v251: og:image must be absolute — iOS's link-preview
              // fetcher fails on relative og:image and falls back to
              // the Safari icon. Share card is 1200x630 (v187).
              .replace('<meta property="og:image" content="https://duellogame.com/assets/app-icon.png">', '<meta property="og:image" content="https://duellogame.com/api/share-card/' + fu.username + '.png">')
              .replace('<meta property="og:image:width" content="1024">', '<meta property="og:image:width" content="1200">')
              .replace('<meta property="og:image:height" content="1024">', '<meta property="og:image:height" content="630">');
          }
        } else if (url.searchParams.has('challenge')) {
          html = fs.readFileSync(safe, 'utf8').replace('<meta property="og:title" content="Duello Crossword Game">', '<meta property="og:title" content="Play Duello">');
        } else if (url.searchParams.has('invite')) {
          // v284 (Jeff, Dec 11, 2026): an invite link previews as
          // "Add friend - @<inviter>" — the same in-link text as
          // the profile share — but with the app icon, not the
          // share card. The message text above the card says
          // "Let's be friends on Duello!". Mirror the ?friend=
          // lookup: canonical username from the users table, and a
          // nonexistent inviter falls back to the plain landing
          // preview.
          const iu = await getUserByUsername(String(url.searchParams.get('invite') || '').trim().toLowerCase());
          if (iu) {
            html = fs.readFileSync(safe, 'utf8').replace('<meta property="og:title" content="Duello Crossword Game">', '<meta property="og:title" content="Add friend - @' + iu.username + '">');
          }
        } else if (url.searchParams.has('puzzle')) {
          html = fs.readFileSync(safe, 'utf8').replace('<meta property="og:title" content="Duello Crossword Game">', '<meta property="og:title" content="Daily Puzzle">');
        }
        if (html) { res.writeHead(200, { 'Content-Type': 'text/html', 'Cache-Control': cacheControl, 'ETag': etag, 'Last-Modified': lastModified }); return res.end(html); }
      }
      res.writeHead(200, { 'Content-Type': type, 'Cache-Control': cacheControl, 'ETag': etag, 'Last-Modified': lastModified });
      return fs.createReadStream(safe).pipe(res);
    }
    if (pathname === '/api/words' && req.method === 'GET') {
      // v334 (Jeff, Dec 21, 2026 — bandwidth, his call): auth-gated,
      // NOT deleted. The handler stays for compatibility, but no
      // legitimate caller exists anymore — v311 deleted the
      // per-session client fetch, app.js has zero refs, and the
      // server reads data/words.txt directly (fs) wherever it
      // needs the list. Gating it like every other API endpoint
      // stops anonymous bots pulling the 1.28 MB list (368 KB
      // gzipped) while changing nothing for signed-in clients.
      // The ETag/304 below is kept: an authed revalidation is
      // still a ~0-byte 304.
      const user = await authUser(req);
      if (!user) return sendJson(res, 401, { error: 'Not signed in.' });
      const wordsFile = path.join(DATA_DIR, 'words.txt');
      const st = fs.statSync(wordsFile);
      const etag = '"' + st.size + '-' + Math.floor(st.mtimeMs) + '"';
      if (req.headers['if-none-match'] === etag) { res.writeHead(304, { 'Access-Control-Allow-Origin': '*' }); return res.end(); }
      res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'public, max-age=3600', 'ETag': etag, 'Access-Control-Allow-Origin': '*' });
      return fs.createReadStream(wordsFile).pipe(res);
    }
    if (pathname === '/api/auth/request-code' && req.method === 'POST') {
      const b = await readBody(req);
      const email = String(b.email || '').trim().toLowerCase();
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return sendJson(res, 400, { error: 'Enter a valid email.' });
      const byEmail = await getUserByEmail(email);
      if (byEmail) return sendJson(res, 400, { error: 'That email is already registered. Sign in instead.' });
      const existing = (await q('SELECT * FROM verification_codes WHERE email=$1', [email])).rows[0];
      if (existing && existing.requested_at && Date.now() - new Date(existing.requested_at).getTime() < CODE_COOLDOWN_MS) {
        return sendJson(res, 400, { error: 'A code was just sent. Wait a minute before requesting another.' });
      }
      const code = String(Math.floor(100000 + Math.random() * 900000));
      const salt = crypto.randomBytes(16).toString('hex');
      const hash = hashPassword(code, salt);
      const expires = new Date(Date.now() + CODE_TTL_MS);
      await q('INSERT INTO verification_codes (email, code_salt, code_hash, attempts, expires_at, requested_at, verified_token, verified_expires_at) VALUES ($1,$2,$3,0,$4,now(),NULL,NULL) ON CONFLICT (email) DO UPDATE SET code_salt=$2, code_hash=$3, attempts=0, expires_at=$4, requested_at=now(), verified_token=NULL, verified_expires_at=NULL', [email, salt, hash, expires]);
      try {
        await sendResendEmail(email, 'Your Duello verification code', 'Your Duello verification code is ' + code + '. It expires in 10 minutes.');
      } catch (e) {
        await q('DELETE FROM verification_codes WHERE email=$1', [email]);
        return sendJson(res, 503, { error: 'Could not send the code. Try again.' });
      }
      return sendJson(res, 200, { ok: true });
    }
    if (pathname === '/api/auth/verify-code' && req.method === 'POST') {
      const b = await readBody(req);
      const email = String(b.email || '').trim().toLowerCase();
      const code = String(b.code || '').trim();
      const row = (await q('SELECT * FROM verification_codes WHERE email=$1', [email])).rows[0];
      if (!row || !row.code_hash) return sendJson(res, 400, { error: 'No code was requested for this email.' });
      if (new Date(row.expires_at).getTime() < Date.now()) {
        await q('DELETE FROM verification_codes WHERE email=$1', [email]);
        return sendJson(res, 400, { error: 'That code expired. Request a new one.' });
      }
      if (row.attempts >= CODE_MAX_ATTEMPTS) {
        await q('DELETE FROM verification_codes WHERE email=$1', [email]);
        return sendJson(res, 400, { error: 'Too many wrong tries. Request a new code.' });
      }
      if (hashPassword(code, row.code_salt) !== row.code_hash) {
        await q('UPDATE verification_codes SET attempts=attempts+1 WHERE email=$1', [email]);
        return sendJson(res, 400, { error: 'That code is not right.' });
      }
      const verifiedToken = crypto.randomBytes(32).toString('hex');
      await q('UPDATE verification_codes SET code_salt=NULL, code_hash=NULL, attempts=0, verified_token=$2, verified_expires_at=$3 WHERE email=$1', [email, verifiedToken, new Date(Date.now() + VERIFIED_TTL_MS)]);
      return sendJson(res, 200, { verifiedToken });
    }
    // Password reset. Responses never reveal whether an address has an
    // account: the request endpoint always reports success for a
    // well-formed email, and every verify failure uses the same message.
    if (pathname === '/api/auth/request-reset' && req.method === 'POST') {
      const b = await readBody(req);
      const email = String(b.email || '').trim().toLowerCase();
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return sendJson(res, 400, { error: 'Enter a valid email.' });
      const user = await getUserByEmail(email);
      if (!user) return sendJson(res, 200, { ok: true });
      const existing = (await q('SELECT * FROM password_reset_codes WHERE email=$1', [email])).rows[0];
      if (existing && existing.requested_at && Date.now() - new Date(existing.requested_at).getTime() < CODE_COOLDOWN_MS) {
        return sendJson(res, 200, { ok: true });
      }
      const code = String(Math.floor(100000 + Math.random() * 900000));
      const salt = crypto.randomBytes(16).toString('hex');
      const hash = hashPassword(code, salt);
      const expires = new Date(Date.now() + CODE_TTL_MS);
      await q('INSERT INTO password_reset_codes (email, code_salt, code_hash, attempts, expires_at, requested_at, verified_token, verified_expires_at) VALUES ($1,$2,$3,0,$4,now(),NULL,NULL) ON CONFLICT (email) DO UPDATE SET code_salt=$2, code_hash=$3, attempts=0, expires_at=$4, requested_at=now(), verified_token=NULL, verified_expires_at=NULL', [email, salt, hash, expires]);
      try {
        await sendResendEmail(email, 'Your Duello password reset code', 'Your Duello password reset code is ' + code + '. It expires in 10 minutes.');
      } catch (e) {
        // Return the generic success even on a send failure: a 503 here
        // would reveal that the address has an account. The failure is
        // logged server-side; the user can request a new code.
        console.error('password reset send failed for', email, e.message);
        await q('DELETE FROM password_reset_codes WHERE email=$1', [email]);
      }
      return sendJson(res, 200, { ok: true });
    }
    if (pathname === '/api/auth/verify-reset-code' && req.method === 'POST') {
      const b = await readBody(req);
      const email = String(b.email || '').trim().toLowerCase();
      const code = String(b.code || '').trim();
      const row = (await q('SELECT * FROM password_reset_codes WHERE email=$1', [email])).rows[0];
      // Every failure reads the same: a distinct message for a missing,
      // expired, or exhausted row would reveal that a code was requested,
      // which would reveal that the address has an account.
      if (!row || !row.code_hash) return sendJson(res, 400, { error: 'That code is not right.' });
      if (new Date(row.expires_at).getTime() < Date.now()) {
        await q('DELETE FROM password_reset_codes WHERE email=$1', [email]);
        return sendJson(res, 400, { error: 'That code is not right.' });
      }
      if (row.attempts >= CODE_MAX_ATTEMPTS) {
        await q('DELETE FROM password_reset_codes WHERE email=$1', [email]);
        return sendJson(res, 400, { error: 'That code is not right.' });
      }
      if (hashPassword(code, row.code_salt) !== row.code_hash) {
        await q('UPDATE password_reset_codes SET attempts=attempts+1 WHERE email=$1', [email]);
        return sendJson(res, 400, { error: 'That code is not right.' });
      }
      const verifiedToken = crypto.randomBytes(32).toString('hex');
      await q('UPDATE password_reset_codes SET code_salt=NULL, code_hash=NULL, attempts=0, verified_token=$2, verified_expires_at=$3 WHERE email=$1', [email, verifiedToken, new Date(Date.now() + VERIFIED_TTL_MS)]);
      return sendJson(res, 200, { verifiedToken });
    }
    if (pathname === '/api/auth/reset-password' && req.method === 'POST') {
      const b = await readBody(req);
      const email = String(b.email || '').trim().toLowerCase();
      const password = String(b.password || '');
      if (!passwordPolicyOk(password)) return sendJson(res, 400, { error: PASSWORD_POLICY_ERROR });
      const verifiedToken = String(b.verifiedToken || '');
      const vrow = (await q('SELECT * FROM password_reset_codes WHERE email=$1', [email])).rows[0];
      if (!verifiedToken || !vrow || vrow.verified_token !== verifiedToken || !vrow.verified_expires_at || new Date(vrow.verified_expires_at).getTime() < Date.now()) {
        return sendJson(res, 400, { error: 'That reset is no longer valid. Request a new code.' });
      }
      const user = await getUserByEmail(email);
      if (!user) return sendJson(res, 400, { error: 'That reset is no longer valid. Request a new code.' });
      const salt = crypto.randomBytes(16).toString('hex');
      const hash = hashPassword(password, salt);
      await q('UPDATE users SET password_salt=$2, password_hash=$3 WHERE id=$1', [user.id, salt, hash]);
      // Single use, and every session is ended: a reset is a credential
      // change, so all devices sign in again with the new password.
      await q('DELETE FROM password_reset_codes WHERE email=$1', [email]);
      await q('DELETE FROM sessions WHERE user_id=$1', [user.id]);
      return sendJson(res, 200, { ok: true });
    }
    if (pathname === '/api/signup' && req.method === 'POST') {
      const b = await readBody(req);
      const email = String(b.email || '').trim().toLowerCase();
      const username = String(b.username || '').trim().toLowerCase();
      const firstName = String(b.firstName || '').trim();
      const lastName = String(b.lastName || '').trim();
      const password = String(b.password || '');
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return sendJson(res, 400, { error: 'Enter a valid email.' });
      // v218: the reserved check comes first — 'competitivebot' is
      // 13 chars, so the length check would otherwise report it as
      // a format error instead of taken (it IS the bot's name).
      if (RESERVED_USERNAMES.has(username)) return sendJson(res, 400, { error: 'That username is taken.' });
      if (!/^[a-z0-9_]{3,12}$/.test(username)) return sendJson(res, 400, { error: 'Username: lowercase letters, numbers, and underscores only, 3 to 12 characters.' });
      if (usernameHasProfanity(username)) return sendJson(res, 400, { error: 'That username is taken.' });
      if (!firstName || !lastName) return sendJson(res, 400, { error: 'First and last name are required.' });
      if (!passwordPolicyOk(password)) return sendJson(res, 400, { error: PASSWORD_POLICY_ERROR });
      // Signup requires a verified email: the verified token from
      // /api/auth/verify-code, single use, 30-minute expiry.
      const verifiedToken = String(b.verifiedToken || '');
      const vrow = (await q('SELECT * FROM verification_codes WHERE email=$1', [email])).rows[0];
      if (!verifiedToken || !vrow || vrow.verified_token !== verifiedToken || !vrow.verified_expires_at || new Date(vrow.verified_expires_at).getTime() < Date.now()) {
        return sendJson(res, 400, { error: 'Verify your email with a code first.' });
      }
      const current = await authUser(req);
      if (current) return sendJson(res, 400, { error: 'You are already signed in.' });
      const byEmail = await getUserByEmail(email);
      if (byEmail) return sendJson(res, 400, { error: 'That email is already registered.' });
      const byUsername = await getUserByUsername(username);
      if (byUsername) return sendJson(res, 400, { error: 'That username is taken.' });
      // Personas hold usernames too: a new account must not collide
      // with a Global name, or the leaderboard could show two people
      // under one name.
      const personaTaken = await q('SELECT 1 FROM personas WHERE username=$1', [username]);
      if (personaTaken.rows.length) return sendJson(res, 400, { error: 'That username is taken.' });
      const salt = crypto.randomBytes(16).toString('hex');
      const hash = hashPassword(password, salt);
      // Signup always creates a brand-new account at 1000. Guest tokens
      // are ignored: a guest signing up gets a fresh account, and the
      // guest row is left orphaned and inert.
      const r = await q('INSERT INTO users (email, username, first_name, last_name, password_salt, password_hash, elo, elo_high) VALUES ($1,$2,$3,$4,$5,$6,1000,1000) RETURNING id', [email, username, firstName, lastName, salt, hash]);
      const user = await getUserById(r.rows[0].id);
      const token = crypto.randomBytes(32).toString('hex');
      await q('INSERT INTO sessions (token, user_id) VALUES ($1,$2)', [token, user.id]);
      // The verified token is single use: the code is spent.
      await q('DELETE FROM verification_codes WHERE email=$1', [email]);
      return sendJson(res, 200, { token, user: publicUser(user) });
    }
    if (pathname === '/api/signin' && req.method === 'POST') {
      const b = await readBody(req);
      const user = await getUserByEmail(String(b.email || '').trim().toLowerCase());
      if (!user) return sendJson(res, 401, { error: 'Invalid email or password.' });
      const hash = hashPassword(String(b.password || ''), user.password_salt);
      if (hash !== user.password_hash) return sendJson(res, 401, { error: 'Invalid email or password.' });
      const token = crypto.randomBytes(32).toString('hex');
      await q('INSERT INTO sessions (token, user_id) VALUES ($1,$2)', [token, user.id]);
      return sendJson(res, 200, { token, user: publicUser(user) });
    }
    if (pathname === '/api/signout' && req.method === 'POST') {
      const h = req.headers.authorization || '';
      const m = h.match(/^Bearer\s+(.+)$/);
      if (m) await q('DELETE FROM sessions WHERE token=$1', [m[1]]);
      return sendJson(res, 200, { ok: true });
    }
    if (pathname === '/api/me' && req.method === 'GET') {
      const user = await authUser(req);
      if (!user) return sendJson(res, 401, { error: 'Not signed in.' });
      const hist = await q('SELECT elo_after, created_at FROM elo_history WHERE user_id=$1 ORDER BY id', [user.id]);
      return sendJsonEtag(res, req, 200, { user: publicUser(user), stats: { eloHistory: hist.rows }, profileStats: await profileStatsFor(user.id) });
    }
    // v334 Achievements (Jeff, Dec 21, 2026): the earned set.
    // GET returns the stored set UNION the server backfill scan
    // (achievementsBackfillFor) — read-only, ETag'd like /api/me.
    // POST unions the client's set in (local backfill incl. Puzzle
    // Pro, which only the client can prove) and returns the stored
    // set. Unknown ids are ignored, so an old client can never
    // poison the set.
    if (pathname === '/api/me/achievements' && req.method === 'GET') {
      const user = await authUser(req);
      if (!user) return sendJson(res, 401, { error: 'Not signed in.' });
      const stored = (await q('SELECT achievement_id FROM user_achievements WHERE user_id=$1', [user.id])).rows.map((x) => x.achievement_id);
      const backfilled = await achievementsBackfillFor(user.id);
      const earned = [...new Set([...stored, ...backfilled])].sort();
      return sendJsonEtag(res, req, 200, { earned, backfilled });
    }
    if (pathname === '/api/me/achievements' && req.method === 'POST') {
      const user = await authUser(req);
      if (!user) return sendJson(res, 401, { error: 'Not signed in.' });
      const b = await readBody(req);
      const ids = Array.isArray(b && b.earned) ? b.earned.filter((x) => typeof x === 'string' && ACHIEVEMENT_IDS.includes(x)) : [];
      for (const id of [...new Set(ids)]) await q('INSERT INTO user_achievements (user_id, achievement_id) VALUES ($1,$2) ON CONFLICT (user_id, achievement_id) DO NOTHING', [user.id, id]);
      const stored = (await q('SELECT achievement_id FROM user_achievements WHERE user_id=$1', [user.id])).rows.map((x) => x.achievement_id);
      return sendJson(res, 200, { earned: stored.sort() });
    }
    // ---------- Push notifications (v120) ----------
    // The Settings toggle writes the preference; the device token is
    // registered by the iOS app after the user grants permission.
    // Web has no push: the toggle is hidden outside the Capacitor
    // shell, so these endpoints only ever see iOS tokens.
    if (pathname === '/api/push/preference' && req.method === 'POST') {
      const user = await authUser(req);
      if (!user) return sendJson(res, 401, { error: 'Not signed in.' });
      const b = await readBody(req);
      // v218: a per-type toggle — { pref: 'challenges' |
      // 'friendRequests' | 'puzzleReminders' | 'marketing',
      // enabled }. The column comes from a whitelist map, never
      // from the raw request, and the full prefs come back so the
      // client can sync its switches in one round trip.
      const PREF_COLUMNS = { challenges: 'push_challenges', friendRequests: 'push_friend_requests', puzzleReminders: 'push_puzzle_reminders', marketing: 'push_marketing' };
      if (typeof b.pref === 'string' && Object.prototype.hasOwnProperty.call(PREF_COLUMNS, b.pref)) {
        const enabled = !!b.enabled;
        await q('UPDATE users SET ' + PREF_COLUMNS[b.pref] + '=$1 WHERE id=$2', [enabled, user.id]);
        const fresh = await getUserById(user.id);
        return sendJson(res, 200, { ok: true, pushPrefs: publicUser(fresh).pushPrefs });
      }
      if (typeof b.pref === 'string') return sendJson(res, 400, { error: 'Unknown notification type.' });
      const enabled = !!b.enabled;
      await q('UPDATE users SET push_enabled=$1 WHERE id=$2', [enabled, user.id]);
      return sendJson(res, 200, { ok: true, pushEnabled: enabled });
    }
    if (pathname === '/api/push/token' && req.method === 'POST') {
      const user = await authUser(req);
      if (!user) return sendJson(res, 401, { error: 'Not signed in.' });
      const b = await readBody(req);
      const token = String(b.token || '').trim();
      if (!token || token.length > 256) return sendJson(res, 400, { error: 'A device token is required.' });
      const platform = String(b.platform || 'ios').trim().toLowerCase() === 'web' ? 'web' : 'ios';
      await q(`INSERT INTO push_tokens (user_id, token, platform) VALUES ($1,$2,$3)
        ON CONFLICT (user_id, token) DO UPDATE SET platform=EXCLUDED.platform, updated_at=now()`, [user.id, token, platform]);
      return sendJson(res, 200, { ok: true });
    }
    if (pathname === '/api/push/token/delete' && req.method === 'POST') {
      const user = await authUser(req);
      if (!user) return sendJson(res, 401, { error: 'Not signed in.' });
      const b = await readBody(req);
      const token = String(b.token || '').trim();
      if (token) await q('DELETE FROM push_tokens WHERE user_id=$1 AND token=$2', [user.id, token]);
      else await q('DELETE FROM push_tokens WHERE user_id=$1', [user.id]);
      return sendJson(res, 200, { ok: true });
    }
    // v180: push-registration diagnostics. The client posts its
    // pushDiag snapshot after every step of the token-registration
    // flow, so a device that never registers a token (Nov 23:
    // @neo on build 105, challenges 13-17 all 'no-token') is
    // diagnosable from the server log without the phone in hand.
    // Authenticated like /api/push/token; any JSON object (or
    // garbage — readBody already resolves {} on bad JSON) is
    // accepted and logged; never throws, never breaks other calls.
    if (pathname === '/api/push/diag' && req.method === 'POST') {
      const user = await authUser(req);
      if (!user) return sendJson(res, 401, { error: 'Not signed in.' });
      const b = await readBody(req);
      const diag = (b && typeof b === 'object' && !Array.isArray(b)) ? b : {};
      console.log('Push diag ' + user.username + ': ' + JSON.stringify(diag));
      return sendJson(res, 200, { ok: true });
    }
    // Email-change verification (v199): the profile update used to
    // swap the email instantly when well-formed and untaken, so a
    // typo locked the account. Now a new address needs a 6-digit
    // code sent to THAT address first (same 10-minute code /
    // 5-attempt / 1-minute-cooldown shape as the signup, reset, and
    // delete codes, reusing the verification_codes table), and the
    // swap itself needs the verified token the code produces.
    // The taken check runs here too, before any code is sent.
    if (pathname === '/api/me/email-change/request-code' && req.method === 'POST') {
      const user = await authUser(req);
      if (!user) return sendJson(res, 401, { error: 'Not signed in.' });
      const b = await readBody(req);
      const newEmail = String(b.email || '').trim().toLowerCase();
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(newEmail)) return sendJson(res, 400, { error: 'Enter a valid email.' });
      if (newEmail === user.email) return sendJson(res, 400, { error: 'That is already your email.' });
      const byEmail = await getUserByEmail(newEmail);
      if (byEmail && byEmail.id !== user.id) return sendJson(res, 400, { error: 'That email is already registered.' });
      const existing = (await q('SELECT * FROM verification_codes WHERE email=$1', [newEmail])).rows[0];
      if (existing && existing.requested_at && Date.now() - new Date(existing.requested_at).getTime() < CODE_COOLDOWN_MS) {
        return sendJson(res, 400, { error: 'A code was just sent. Wait a minute before requesting another.' });
      }
      const code = String(Math.floor(100000 + Math.random() * 900000));
      const salt = crypto.randomBytes(16).toString('hex');
      const hash = hashPassword(code, salt);
      const expires = new Date(Date.now() + CODE_TTL_MS);
      await q('INSERT INTO verification_codes (email, code_salt, code_hash, attempts, expires_at, requested_at, verified_token, verified_expires_at) VALUES ($1,$2,$3,0,$4,now(),NULL,NULL) ON CONFLICT (email) DO UPDATE SET code_salt=$2, code_hash=$3, attempts=0, expires_at=$4, requested_at=now(), verified_token=NULL, verified_expires_at=NULL', [newEmail, salt, hash, expires]);
      try {
        await sendResendEmail(newEmail, 'Your Duello email change code', 'Your Duello email change code is ' + code + '. It expires in 10 minutes.');
      } catch (e) {
        await q('DELETE FROM verification_codes WHERE email=$1', [newEmail]);
        return sendJson(res, 503, { error: 'Could not send the code. Try again.' });
      }
      return sendJson(res, 200, { ok: true });
    }
    if (pathname === '/api/me/email-change/verify-code' && req.method === 'POST') {
      const user = await authUser(req);
      if (!user) return sendJson(res, 401, { error: 'Not signed in.' });
      const b = await readBody(req);
      const newEmail = String(b.email || '').trim().toLowerCase();
      const code = String(b.code || '').trim();
      const row = (await q('SELECT * FROM verification_codes WHERE email=$1', [newEmail])).rows[0];
      if (!row || !row.code_hash) return sendJson(res, 400, { error: 'No code was requested for this email.' });
      if (new Date(row.expires_at).getTime() < Date.now()) {
        await q('DELETE FROM verification_codes WHERE email=$1', [newEmail]);
        return sendJson(res, 400, { error: 'That code expired. Request a new one.' });
      }
      if (row.attempts >= CODE_MAX_ATTEMPTS) {
        await q('DELETE FROM verification_codes WHERE email=$1', [newEmail]);
        return sendJson(res, 400, { error: 'Too many wrong tries. Request a new code.' });
      }
      if (hashPassword(code, row.code_salt) !== row.code_hash) {
        await q('UPDATE verification_codes SET attempts=attempts+1 WHERE email=$1', [newEmail]);
        return sendJson(res, 400, { error: 'That code is not right.' });
      }
      const verifiedToken = crypto.randomBytes(32).toString('hex');
      await q('UPDATE verification_codes SET code_salt=NULL, code_hash=NULL, attempts=0, verified_token=$2, verified_expires_at=$3 WHERE email=$1', [newEmail, verifiedToken, new Date(Date.now() + VERIFIED_TTL_MS)]);
      return sendJson(res, 200, { verifiedToken });
    }
    if (pathname === '/api/me/update' && req.method === 'POST') {
      const user = await authUser(req);
      if (!user) return sendJson(res, 401, { error: 'Not signed in.' });
      const b = await readBody(req);
      const firstName = String(b.firstName || '').trim();
      const lastName = String(b.lastName || '').trim();
      const username = String(b.username || '').trim().toLowerCase();
      if (!firstName) return sendJson(res, 400, { error: 'Add a first name.' });
      // v218: reserved first, as in /api/signup — 'competitivebot'
      // is 13 chars and would otherwise read as a format error.
      if (RESERVED_USERNAMES.has(username)) return sendJson(res, 400, { error: 'That username is taken.' });
      if (!/^[a-z0-9_]{3,12}$/.test(username)) return sendJson(res, 400, { error: 'Username: lowercase letters, numbers, and underscores only, 3 to 12 characters.' });
      if (usernameHasProfanity(username)) return sendJson(res, 400, { error: 'That username is taken.' });
      const byUsername = await getUserByUsername(username);
      if (byUsername && byUsername.id !== user.id) return sendJson(res, 400, { error: 'That username is taken.' });
      const personaTaken = await q('SELECT 1 FROM personas WHERE username=$1', [username]);
      if (personaTaken.rows.length) return sendJson(res, 400, { error: 'That username is taken.' });
      // email is optional: absent (or blank) means unchanged. A new
      // address must be well-formed and not taken by another account.
      const hasEmail = Object.prototype.hasOwnProperty.call(b, 'email') && String(b.email || '').trim() !== '';
      let newEmail = null;
      if (hasEmail) {
        newEmail = String(b.email).trim().toLowerCase();
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(newEmail)) return sendJson(res, 400, { error: 'Enter a valid email.' });
        if (newEmail === user.email) newEmail = null;
        else {
          const byEmail = await getUserByEmail(newEmail);
          if (byEmail && byEmail.id !== user.id) return sendJson(res, 400, { error: 'That email is already registered.' });
          // v199: a changed email needs the verified token from the
          // emailed code (POST /api/me/email-change/verify-code).
          // Without it, or with an expired one, the address does
          // not change — a typo can never lock the account.
          const verifiedToken = String(b.verifiedToken || '');
          const vrow = (await q('SELECT * FROM verification_codes WHERE email=$1', [newEmail])).rows[0];
          if (!verifiedToken || !vrow || vrow.verified_token !== verifiedToken || !vrow.verified_expires_at || new Date(vrow.verified_expires_at).getTime() < Date.now()) {
            return sendJson(res, 400, { error: 'Verify the new email first. Request a code.' });
          }
        }
      }
      // photoData is optional: absent means unchanged, null clears the
      // photo, a data URL sets it. The request body itself is capped at
      // 1MB by readBody, so the photo cap sits below that.
      const hasPhoto = Object.prototype.hasOwnProperty.call(b, 'photoData');
      if (hasPhoto && b.photoData !== null) {
        const photoData = String(b.photoData);
        if (!photoData.startsWith('data:image/') || photoData.length > 750000) {
          return sendJson(res, 400, { error: 'That photo is not a supported image or is too large.' });
        }
      }
      const sets = ['first_name=$1', 'last_name=$2', 'username=$3'];
      const params = [firstName, lastName, username];
      if (hasPhoto && b.photoData !== null) { params.push(String(b.photoData)); sets.push(`photo_data=$${params.length}`); }
      else if (hasPhoto) { sets.push('photo_data=NULL'); }
      if (newEmail) { params.push(newEmail); sets.push(`email=$${params.length}`); }
      params.push(user.id);
      // v199: capture the old address BEFORE the UPDATE — the
      // change notice below must go to it, and the user object may
      // already carry the new address by then (a live row reference
      // in some runtimes, and the harness FakePool mutates it).
      const oldEmail = newEmail ? user.email : null;
      await q(`UPDATE users SET ${sets.join(', ')} WHERE id=$${params.length}`, params);
      if (newEmail) {
        // Single-use token, and the old address is told the email
        // changed. The notice is best-effort: the swap already
        // happened, so a send failure is logged, never surfaced.
        await q('DELETE FROM verification_codes WHERE email=$1', [newEmail]);
        try {
          await sendResendEmail(oldEmail, 'Your Duello email was changed', 'Your Duello account email was changed to ' + newEmail + '. If you did not make this change, contact support.');
        } catch (e) { console.error('email-change notice failed for', oldEmail, e.message); }
      }
      const updated = await getUserById(user.id);
      return sendJson(res, 200, { user: publicUser(updated) });
    }
    // Duello Pro tier (v147): switch between the Free version and
    // Duello Pro. No payment is wired up — the tier is a plain account
    // flag the settings screen flips (an App Store purchase would
    // replace this call when Jeff wants one).
    if (pathname === '/api/me/pro' && req.method === 'POST') {
      const user = await authUser(req);
      if (!user) return sendJson(res, 401, { error: 'Not signed in.' });
      const b = await readBody(req);
      if (typeof b.pro !== 'boolean') return sendJson(res, 400, { error: 'Pick a plan.' });
      await q('UPDATE users SET pro=$2 WHERE id=$1', [user.id, b.pro]);
      const updated = await getUserById(user.id);
      return sendJson(res, 200, { user: publicUser(updated) });
    }
    if (pathname === '/api/me/password' && req.method === 'POST') {
      const user = await authUser(req);
      if (!user) return sendJson(res, 401, { error: 'Not signed in.' });
      const b = await readBody(req);
      const currentPassword = String(b.currentPassword || '');
      const newPassword = String(b.newPassword || '');
      if (hashPassword(currentPassword, user.password_salt) !== user.password_hash) {
        return sendJson(res, 400, { error: 'Current password is not right.' });
      }
      if (!passwordPolicyOk(newPassword)) return sendJson(res, 400, { error: PASSWORD_POLICY_ERROR });
      const salt = crypto.randomBytes(16).toString('hex');
      const hash = hashPassword(newPassword, salt);
      await q('UPDATE users SET password_salt=$2, password_hash=$3 WHERE id=$1', [user.id, salt, hash]);
      // Every other session is ended; this session keeps working so the
      // user is not kicked out by their own password change.
      const h = req.headers.authorization || '';
      const m = h.match(/^Bearer\s+(.+)$/);
      if (m) await q('DELETE FROM sessions WHERE user_id=$1 AND token<>$2', [user.id, m[1]]);
      else await q('DELETE FROM sessions WHERE user_id=$1', [user.id]);
      return sendJson(res, 200, { ok: true });
    }
    // Account deletion is code-gated (v141): "Yes, delete my account"
    // emails a 6-digit code to the account's OWN address (taken from
    // the signed-in session, never from the request body, so a code
    // can only ever go to the account being deleted), and the delete
    // itself needs the verified token that code produces. Same
    // 10-minute code / 5-attempt / 1-minute-cooldown shape as the
    // signup and reset codes.
    if (pathname === '/api/me/delete/request-code' && req.method === 'POST') {
      const user = await authUser(req);
      if (!user) return sendJson(res, 401, { error: 'Not signed in.' });
      const email = user.email;
      const existing = (await q('SELECT * FROM delete_codes WHERE email=$1', [email])).rows[0];
      if (existing && existing.requested_at && Date.now() - new Date(existing.requested_at).getTime() < CODE_COOLDOWN_MS) {
        return sendJson(res, 400, { error: 'A code was just sent. Wait a minute before requesting another.' });
      }
      const code = String(Math.floor(100000 + Math.random() * 900000));
      const salt = crypto.randomBytes(16).toString('hex');
      const hash = hashPassword(code, salt);
      const expires = new Date(Date.now() + CODE_TTL_MS);
      await q('INSERT INTO delete_codes (email, code_salt, code_hash, attempts, expires_at, requested_at, verified_token, verified_expires_at) VALUES ($1,$2,$3,0,$4,now(),NULL,NULL) ON CONFLICT (email) DO UPDATE SET code_salt=$2, code_hash=$3, attempts=0, expires_at=$4, requested_at=now(), verified_token=NULL, verified_expires_at=NULL', [email, salt, hash, expires]);
      try {
        await sendResendEmail(email, 'Your Duello account deletion code', 'Your Duello account deletion code is ' + code + '. It expires in 10 minutes.');
      } catch (e) {
        await q('DELETE FROM delete_codes WHERE email=$1', [email]);
        return sendJson(res, 503, { error: 'Could not send the code. Try again.' });
      }
      return sendJson(res, 200, { ok: true });
    }
    if (pathname === '/api/me/delete/verify-code' && req.method === 'POST') {
      const user = await authUser(req);
      if (!user) return sendJson(res, 401, { error: 'Not signed in.' });
      const b = await readBody(req);
      const code = String(b.code || '').trim();
      const row = (await q('SELECT * FROM delete_codes WHERE email=$1', [user.email])).rows[0];
      if (!row || !row.code_hash) return sendJson(res, 400, { error: 'No code was requested for this account.' });
      if (new Date(row.expires_at).getTime() < Date.now()) {
        await q('DELETE FROM delete_codes WHERE email=$1', [user.email]);
        return sendJson(res, 400, { error: 'That code expired. Request a new one.' });
      }
      if (row.attempts >= CODE_MAX_ATTEMPTS) {
        await q('DELETE FROM delete_codes WHERE email=$1', [user.email]);
        return sendJson(res, 400, { error: 'Too many wrong tries. Request a new code.' });
      }
      if (hashPassword(code, row.code_salt) !== row.code_hash) {
        await q('UPDATE delete_codes SET attempts=attempts+1 WHERE email=$1', [user.email]);
        return sendJson(res, 400, { error: 'That code is not right.' });
      }
      const verifiedToken = crypto.randomBytes(32).toString('hex');
      await q('UPDATE delete_codes SET code_salt=NULL, code_hash=NULL, attempts=0, verified_token=$2, verified_expires_at=$3 WHERE email=$1', [user.email, verifiedToken, new Date(Date.now() + VERIFIED_TTL_MS)]);
      return sendJson(res, 200, { verifiedToken });
    }
    if (pathname === '/api/me/delete' && req.method === 'POST') {
      const user = await authUser(req);
      if (!user) return sendJson(res, 401, { error: 'Not signed in.' });
      // v141: the delete needs the verified token from the emailed
      // code (POST /api/me/delete/verify-code). Without it, or with
      // an expired one, nothing is deleted.
      const b = await readBody(req);
      const verifiedToken = String(b.verifiedToken || '');
      const vrow = (await q('SELECT * FROM delete_codes WHERE email=$1', [user.email])).rows[0];
      if (!verifiedToken || !vrow || vrow.verified_token !== verifiedToken || !vrow.verified_expires_at || new Date(vrow.verified_expires_at).getTime() < Date.now()) {
        return sendJson(res, 400, { error: 'That delete is no longer valid. Request a new code.' });
      }
      // Delete everything belonging to this account, in one transaction,
      // child rows first (no ON DELETE CASCADE on these foreign keys).
      // The session that called this is deleted too, so the token stops
      // working the moment the account is gone.
      // v284: games where this user is the opponent must be detached
      // (opponent_id=NULL) or games_opponent_id_fkey blocks the user
      // delete — proven in production Dec 11, 2026. Those rows stay in
      // the other player's history; display reads the opponent
      // name/username/photo from the game state JSON, so nothing
      // visible changes for them.
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        await client.query('UPDATE games SET opponent_id=NULL WHERE opponent_id=$1', [user.id]);
        await client.query('DELETE FROM sessions WHERE user_id=$1', [user.id]);
        await client.query('DELETE FROM friend_requests WHERE from_user_id=$1 OR to_user_id=$1', [user.id]);
        await client.query('DELETE FROM games WHERE user_id=$1', [user.id]);
        await client.query('DELETE FROM elo_history WHERE user_id=$1', [user.id]);
        await client.query('DELETE FROM daily_puzzle_solves WHERE user_id=$1', [user.id]);
        await client.query('DELETE FROM quest_solves WHERE user_id=$1', [user.id]);
        await client.query('DELETE FROM quest_state WHERE user_id=$1', [user.id]);
        // v334: achievements go with the account too.
        await client.query('DELETE FROM user_achievements WHERE user_id=$1', [user.id]);
        await client.query('DELETE FROM verification_codes WHERE email=$1', [user.email]);
        await client.query('DELETE FROM password_reset_codes WHERE email=$1', [user.email]);
        await client.query('DELETE FROM delete_codes WHERE email=$1', [user.email]);
        await client.query('DELETE FROM users WHERE id=$1', [user.id]);
        await client.query('COMMIT');
      } catch (e) {
        try { await client.query('ROLLBACK'); } catch {}
        return sendJson(res, 500, { error: 'Could not delete account.' });
      } finally { client.release(); }
      return sendJson(res, 200, { ok: true });
    }
    // ---------- Daily Puzzle solved state (v144) ----------
    // Solved dates live on the account, not the device: GET returns
    // the user's solved dates, POST solve marks one solved
    // (idempotent), POST unsolve clears one (Play again). All three
    // need the signed-in session; the date is a YYYY-MM-DD local
    // date key, so a bad date is a 400, not a row.
    // v191: 'solved' now means 'played a valid word' — the streak
    // completes on the first valid word, and the best score per
    // date rides along (bestScores) for the week strip's %.
    if (pathname === '/api/daily-puzzle' && req.method === 'GET') {
      const user = await authUser(req);
      if (!user) return sendJson(res, 401, { error: 'Not signed in.' });
      const r = await q('SELECT date, placements, solved_at, best_score FROM daily_puzzle_solves WHERE user_id=$1 ORDER BY date', [user.id]);
      const moves = {}; const solvedAt = {}; const bestScores = {};
      for (const x of r.rows) {
        if (Array.isArray(x.placements)) moves[x.date] = x.placements;
        // v156: the first-solve time (never updated on re-solve) so
        // Share shows the true first time on any device. Duck-type
        // the Date (instanceof breaks across realms — the harness
        // FakePool builds its Dates outside the server vm).
        if (x.solved_at) solvedAt[x.date] = (x.solved_at && typeof x.solved_at.toISOString === 'function') ? x.solved_at.toISOString() : String(x.solved_at);
        if (typeof x.best_score === 'number') bestScores[x.date] = x.best_score;
      }
      return sendJson(res, 200, { solved: r.rows.map(x => x.date), moves, solvedAt, bestScores });
    }
    if (pathname === '/api/daily-puzzle/solve' && req.method === 'POST') {
      const user = await authUser(req);
      if (!user) return sendJson(res, 401, { error: 'Not signed in.' });
      const b = await readBody(req);
      const date = String(b.date || '').trim();
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return sendJson(res, 400, { error: 'Enter a date.' });
      // v153: an optional solved move — at most 6 placements of one
      // letter on the 10x10 board. A bad move is a 400; a missing
      // one leaves whatever the row already has.
      // v156: an optional first-solve time (ISO string, recorded
      // locally at first solve). Validated; an invalid/missing
      // value falls back to the server clock (now()). The ON
      // CONFLICT never touches solved_at, so the first solve wins
      // — a re-solve after a Replay keeps the original time.
      let solvedAtParam = null;
      if (typeof b.solvedAt === 'string' && b.solvedAt) {
        const ms = Date.parse(b.solvedAt);
        if (!Number.isNaN(ms)) solvedAtParam = new Date(ms).toISOString();
      }
      let placements = null;
      if (b.placements !== undefined && b.placements !== null) {
        if (!Array.isArray(b.placements) || b.placements.length === 0 || b.placements.length > 6) return sendJson(res, 400, { error: 'Bad move.' });
        for (const p of b.placements) {
          if (!p || !Number.isInteger(p.row) || !Number.isInteger(p.col) || p.row < 0 || p.row > 9 || p.col < 0 || p.col > 9 || typeof p.letter !== 'string' || !/^[A-Z]$/.test(p.letter)) return sendJson(res, 400, { error: 'Bad move.' });
        }
        placements = b.placements.map(p => ({ row: p.row, col: p.col, letter: p.letter }));
      }
      // v191: an optional best score for the day (the highest-scoring
      // word played). A bad value is a 400; a missing one leaves
      // whatever the row already has. On conflict the best score
      // only ever goes UP (GREATEST, with the NULL-safe CASE so a
      // missing value never clobbers a stored best).
      let bestScore = null;
      if (b.bestScore !== undefined && b.bestScore !== null) {
        if (!Number.isInteger(b.bestScore) || b.bestScore < 0) return sendJson(res, 400, { error: 'Bad score.' });
        bestScore = b.bestScore;
      }
      await q('INSERT INTO daily_puzzle_solves (user_id, date, placements, solved_at, best_score) VALUES ($1,$2,$3, COALESCE($4::timestamptz, now()), $5) ON CONFLICT (user_id, date) DO UPDATE SET placements = COALESCE(EXCLUDED.placements, daily_puzzle_solves.placements), best_score = CASE WHEN EXCLUDED.best_score IS NULL THEN daily_puzzle_solves.best_score ELSE GREATEST(COALESCE(daily_puzzle_solves.best_score, 0), EXCLUDED.best_score) END', [user.id, date, placements ? JSON.stringify(placements) : null, solvedAtParam, bestScore]);
      return sendJson(res, 200, { ok: true });
    }
    if (pathname === '/api/daily-puzzle/unsolve' && req.method === 'POST') {
      const user = await authUser(req);
      if (!user) return sendJson(res, 401, { error: 'Not signed in.' });
      const b = await readBody(req);
      const date = String(b.date || '').trim();
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return sendJson(res, 400, { error: 'Enter a date.' });
      await q('DELETE FROM daily_puzzle_solves WHERE user_id=$1 AND date=$2', [user.id, date]);
      return sendJson(res, 200, { ok: true });
    }
    // ---------- v325: Puzzle Quest ----------
    // GET returns the account's quest record (same shape as the
    // daily GET: solved keys, best moves, first-play times, best
    // scores) plus the boss queue state. POST /solve records one
    // quest puzzle (idempotent, GREATEST best, first-solve time
    // wins — the daily /solve pattern). POST /state saves the
    // boss queue + position + beaten flag. All three need the
    // signed-in session; a bad key/queue is a 400, not a row.
    if (pathname === '/api/quest' && req.method === 'GET') {
      const user = await authUser(req);
      if (!user) return sendJson(res, 401, { error: 'Not signed in.' });
      const r = await q('SELECT key, placements, solved_at, best_score FROM quest_solves WHERE user_id=$1 ORDER BY key', [user.id]);
      const moves = {}; const solvedAt = {}; const bestScores = {};
      for (const x of r.rows) {
        if (Array.isArray(x.placements)) moves[x.key] = x.placements;
        if (x.solved_at) solvedAt[x.key] = (x.solved_at && typeof x.solved_at.toISOString === 'function') ? x.solved_at.toISOString() : String(x.solved_at);
        if (typeof x.best_score === 'number') bestScores[x.key] = x.best_score;
      }
      const st = await q('SELECT boss_queue, boss_pos, boss_beaten, boss_queue2, boss_pos2, boss_beaten2 FROM quest_state WHERE user_id=$1', [user.id]);
      const row = (st.rows || [])[0] || null;
      // v334: `solved` lists a key ONLY when its best score reaches
      // that puzzle's optimal (100%). The old derivation listed
      // every row, so a partial play counted as a solve and the
      // client's sync merge unlocked the next node. bestScores /
      // moves / solvedAt keep returning partial bests for restore —
      // only the `solved` derivation changes. A key with no known
      // optimal never lists as solved (can't prove 100%).
      return sendJson(res, 200, { solved: r.rows.filter(x => typeof x.best_score === 'number' && QUEST_OPTIMAL.has(x.key) && x.best_score >= QUEST_OPTIMAL.get(x.key)).map(x => x.key), moves, solvedAt, bestScores,
        bossQueue: row && Array.isArray(row.boss_queue) ? row.boss_queue : null,
        bossPos: row && Number.isInteger(row.boss_pos) ? row.boss_pos : 0,
        bossBeaten: row ? !!row.boss_beaten : false,
        bossQueue2: row && Array.isArray(row.boss_queue2) ? row.boss_queue2 : null,
        bossPos2: row && Number.isInteger(row.boss_pos2) ? row.boss_pos2 : 0,
        bossBeaten2: row ? !!row.boss_beaten2 : false });
    }
    if (pathname === '/api/quest/solve' && req.method === 'POST') {
      const user = await authUser(req);
      if (!user) return sendJson(res, 401, { error: 'Not signed in.' });
      const b = await readBody(req);
      const key = String(b.key || '').trim();
      if (!/^(w2-)?(level-[1-9]|boss-(10|[1-9]))$/.test(key)) return sendJson(res, 400, { error: 'Bad puzzle.' });
      let placements = null;
      if (b.placements !== undefined && b.placements !== null) {
        if (!Array.isArray(b.placements) || b.placements.length === 0 || b.placements.length > 6) return sendJson(res, 400, { error: 'Bad move.' });
        for (const p of b.placements) {
          if (!p || !Number.isInteger(p.row) || !Number.isInteger(p.col) || p.row < 0 || p.row > 9 || p.col < 0 || p.col > 9 || typeof p.letter !== 'string' || !/^[A-Z]$/.test(p.letter)) return sendJson(res, 400, { error: 'Bad move.' });
        }
        placements = b.placements.map(p => ({ row: p.row, col: p.col, letter: p.letter }));
      }
      let bestScore = null;
      if (b.bestScore !== undefined && b.bestScore !== null) {
        if (!Number.isInteger(b.bestScore) || b.bestScore < 0) return sendJson(res, 400, { error: 'Bad score.' });
        bestScore = b.bestScore;
      }
      await q('INSERT INTO quest_solves (user_id, key, placements, solved_at, best_score) VALUES ($1,$2,$3, now(), $4) ON CONFLICT (user_id, key) DO UPDATE SET placements = COALESCE(EXCLUDED.placements, quest_solves.placements), best_score = CASE WHEN EXCLUDED.best_score IS NULL THEN quest_solves.best_score ELSE GREATEST(COALESCE(quest_solves.best_score, 0), EXCLUDED.best_score) END', [user.id, key, placements ? JSON.stringify(placements) : null, bestScore]);
      return sendJson(res, 200, { ok: true });
    }
    if (pathname === '/api/quest/state' && req.method === 'POST') {
      const user = await authUser(req);
      if (!user) return sendJson(res, 401, { error: 'Not signed in.' });
      const b = await readBody(req);
      const queue = b.bossQueue;
      if (!Array.isArray(queue) || queue.length !== 10) return sendJson(res, 400, { error: 'Bad queue.' });
      // Lexicographic order: Array.sort() puts 'boss-10' second, so the
      // expected list must be written in sort order, not numeric order.
      const want = ['boss-1','boss-10','boss-2','boss-3','boss-4','boss-5','boss-6','boss-7','boss-8','boss-9'];
      if (queue.slice().sort().join(',') !== want.join(',')) return sendJson(res, 400, { error: 'Bad queue.' });
      if (!Number.isInteger(b.bossPos) || b.bossPos < 0 || b.bossPos > 9) return sendJson(res, 400, { error: 'Bad position.' });
      // v330: World 2 boss state is OPTIONAL — old clients post World
      // 1 only and must never clobber it. When present, all three
      // World 2 fields validate together and update together.
      const hasW2 = b.bossQueue2 !== undefined || b.bossPos2 !== undefined || b.bossBeaten2 !== undefined;
      let queue2 = null, pos2 = 0, beaten2 = false;
      if (hasW2) {
        queue2 = b.bossQueue2;
        if (!Array.isArray(queue2) || queue2.length !== 10) return sendJson(res, 400, { error: 'Bad queue.' });
        const want2 = ['w2-boss-1','w2-boss-10','w2-boss-2','w2-boss-3','w2-boss-4','w2-boss-5','w2-boss-6','w2-boss-7','w2-boss-8','w2-boss-9'];
        if (queue2.slice().sort().join(',') !== want2.join(',')) return sendJson(res, 400, { error: 'Bad queue.' });
        if (!Number.isInteger(b.bossPos2) || b.bossPos2 < 0 || b.bossPos2 > 9) return sendJson(res, 400, { error: 'Bad position.' });
        pos2 = b.bossPos2; beaten2 = !!b.bossBeaten2;
      }
      if (hasW2) {
        await q('INSERT INTO quest_state (user_id, boss_queue, boss_pos, boss_beaten, boss_queue2, boss_pos2, boss_beaten2, updated_at) VALUES ($1,$2,$3,$4,$5,$6,$7, now()) ON CONFLICT (user_id) DO UPDATE SET boss_queue = EXCLUDED.boss_queue, boss_pos = EXCLUDED.boss_pos, boss_beaten = EXCLUDED.boss_beaten, boss_queue2 = EXCLUDED.boss_queue2, boss_pos2 = EXCLUDED.boss_pos2, boss_beaten2 = EXCLUDED.boss_beaten2, updated_at = now()', [user.id, JSON.stringify(queue), b.bossPos, !!b.bossBeaten, JSON.stringify(queue2), pos2, beaten2]);
      } else {
        await q('INSERT INTO quest_state (user_id, boss_queue, boss_pos, boss_beaten, updated_at) VALUES ($1,$2,$3,$4, now()) ON CONFLICT (user_id) DO UPDATE SET boss_queue = EXCLUDED.boss_queue, boss_pos = EXCLUDED.boss_pos, boss_beaten = EXCLUDED.boss_beaten, updated_at = now()', [user.id, JSON.stringify(queue), b.bossPos, !!b.bossBeaten]);
      }
      return sendJson(res, 200, { ok: true });
    }
    if (pathname === '/api/leaderboard' && req.method === 'GET') {
      const user = await authUser(req);
      if (!user) return sendJson(res, 401, { error: 'Not signed in.' });
      // Global is real registered users PLUS the 100 personas, ranked
      // together by Elo. Guest rows are not accounts and never appear;
      // photos ride along so the leaderboard can render pfps without
      // a second lookup — v312: only the ones the client does not
      // already hold (see leaderboardPhotoFields). The signed-in user
      // is included even outside the top 25, with their true rank,
      // so they always see themself.
      // v312: ?known=<JSON> maps "<u|p>:<id>" to the fingerprint of
      // the photo the client already holds. Malformed input is
      // ignored (every photo is sent, as before) — it is a hint,
      // never trusted for anything but skipping bytes.
      const knownPhotos = (() => {
        try { const o = JSON.parse(String(url.searchParams.get('known') || 'null')); return (o && typeof o === 'object' && !Array.isArray(o)) ? o : {}; }
        catch { return {}; }
      })();
      const r = await q(`WITH allrows AS (
        SELECT id, username, first_name, last_name, elo, photo_data, created_at, pro, 0 AS is_persona FROM users WHERE email NOT LIKE '%@guest.local'
        UNION ALL
        SELECT id, username, first_name, last_name, elo, photo_url AS photo_data, created_at, pro, 1 AS is_persona FROM personas
      ), ranked AS (
        SELECT *, RANK() OVER (ORDER BY elo DESC) AS rank FROM allrows
      )
      SELECT * FROM ranked WHERE rank <= 25 OR (is_persona = 0 AND username = $1) ORDER BY elo DESC, created_at ASC`, [user.username]);
      // v176: the roster version rides along, so the client can tell
      // whether the rows (and their photos) predate a server-side
      // re-seed without refetching the whole board: the seed version
      // is the single number the persona_seed table already stores.
      const pv = await q('SELECT MAX(version) AS v FROM persona_seed');
      const personasVersion = Number(pv.rows[0] && pv.rows[0].v) || 0;
      return sendJsonEtag(res, req, 200, { users: r.rows.map(u => {
        const pf = leaderboardPhotoFields(u.photo_data, knownPhotos[(u.is_persona === 1 ? 'p' : 'u') + ':' + u.id]);
        return { id: u.id, username: u.username, firstName: u.first_name, lastName: u.last_name, elo: u.elo, photoData: pf.photoData, photoHash: pf.photoHash, isPersona: u.is_persona === 1, rank: Number(u.rank), pro: !!u.pro };
      }), personasVersion });
    }
    // v176: the cheap roster-version check. GET /api/leaderboard
    // carries the same number, but a client that only wants to know
    // whether the roster changed must not pay for the full board
    // (25 photo data URLs) on every foreground return or tab open.
    // One tiny indexed query; auth required, like the leaderboard.
    if (pathname === '/api/personas-version' && req.method === 'GET') {
      const user = await authUser(req);
      if (!user) return sendJson(res, 401, { error: 'Not signed in.' });
      const pv = await q('SELECT MAX(version) AS v FROM persona_seed');
      return sendJson(res, 200, { personasVersion: Number(pv.rows[0] && pv.rows[0].v) || 0 });
    }
    // v171: admin export of the full user list for the
    // auto-updating Google Sheet (Username | Name | Type | Elo |
    // Email). Bearer token from ADMIN_EXPORT_TOKEN, compared in
    // constant time; no token configured, or a missing/wrong one,
    // is always 403 with no data. Real users carry their email;
    // personas carry a blank email. Never returns password hashes,
    // salts, codes, or sessions. Guest rows are not accounts and
    // are excluded, like the leaderboard. Ordered by Elo
    // descending (newest first on ties, so the sheet reads as a
    // ranking).
    if (pathname === '/api/admin/users-export' && req.method === 'GET') {
      const configured = process.env.ADMIN_EXPORT_TOKEN;
      const header = req.headers.authorization || '';
      const presented = header.startsWith('Bearer ') ? header.slice(7) : '';
      let ok = false;
      if (configured && presented) {
        const a = Buffer.from(presented);
        const b = Buffer.from(configured);
        ok = a.length === b.length && crypto.timingSafeEqual(a, b);
      }
      if (!ok) return sendJson(res, 403, { error: 'Forbidden.' });
      const users = await q(`SELECT username, first_name, last_name, email, elo, created_at FROM users WHERE email NOT LIKE '%@guest.local' ORDER BY elo DESC, created_at ASC`);
      const personas = await q(`SELECT username, first_name, last_name, elo, created_at FROM personas ORDER BY elo DESC, created_at ASC`);
      const iso = (v) => (v instanceof Date ? v.toISOString() : v);
      return sendJson(res, 200, {
        users: users.rows.map(u => ({ username: u.username, firstName: u.first_name, lastName: u.last_name, email: u.email, elo: u.elo, type: 'real', createdAt: iso(u.created_at) })),
        personas: personas.rows.map(p => ({ username: p.username, firstName: p.first_name, lastName: p.last_name, email: '', elo: p.elo, type: 'persona', createdAt: iso(p.created_at) })),
      });
    }
    if (pathname === '/api/users/search' && req.method === 'GET') {
      const user = await authUser(req);
      if (!user) return sendJson(res, 401, { error: 'Not signed in.' });
      // Search used to filter only the top-25 leaderboard rows, so a
      // brand-new account at 1000 Elo (below the top 25) could never
      // be found — e.g. @neo was unsearchable from @ceo. Search the
      // whole users + personas tables instead, by name or username.
      // A leading @ is stripped server-side too: "@neo" searches
      // for neo, so the @ in a displayed handle never makes a
      // search miss.
      const qstr = (url.searchParams.get('q') || '').trim().toLowerCase().replace(/^@+/, '');
      if (!qstr) return sendJson(res, 200, { users: [] });
      const like = `%${qstr.replace(/[%_\\]/g, m => '\\' + m)}%`;
      // Most relevant first: exact username, username starting
      // with the query, name starting with it, then the rest by
      // Elo. Only the top 5 ever come back.
      // The UNION must be wrapped in a subquery: Postgres only
      // allows output columns in a UNION's own ORDER BY, so the
      // relevance CASE (which references the $2 parameter) threw
      // "invalid UNION/INTERSECT/EXCEPT ORDER BY clause" and the
      // search always 500'd — every "success" so far was the
      // top-25 fallback. Ordering outside the subquery, the
      // parameter is fine.
      const r = await q(`SELECT * FROM (
        SELECT id, username, first_name, last_name, elo, photo_data, pro, 0 AS is_persona FROM users
        WHERE email NOT LIKE '%@guest.local' AND (LOWER(username) LIKE $1 OR LOWER(first_name || ' ' || last_name) LIKE $1)
        UNION ALL
        SELECT id, username, first_name, last_name, elo, photo_url AS photo_data, pro, 1 AS is_persona FROM personas
        WHERE LOWER(username) LIKE $1 OR LOWER(first_name || ' ' || last_name) LIKE $1
      ) s
        ORDER BY CASE WHEN LOWER(username) = $2 THEN 0 WHEN LOWER(username) LIKE $2 || '%' THEN 1 WHEN LOWER(first_name || ' ' || last_name) LIKE $2 || '%' THEN 2 ELSE 3 END, elo DESC LIMIT 5`, [like, qstr]);
      return sendJson(res, 200, { users: r.rows.map(u => ({ id: u.id, username: u.username, firstName: u.first_name, lastName: u.last_name, elo: u.elo, photoData: u.photo_data || null, isPersona: u.is_persona === 1, rank: null, pro: !!u.pro })) });
    }
    if (pathname === '/api/users/rank' && req.method === 'GET') {
      const user = await authUser(req);
      if (!user) return sendJson(res, 401, { error: 'Not signed in.' });
      // True Global rank for one player (the profile window shows
      // it below Elo). The leaderboard only ships the top 25, so a
      // player outside it has no rank client-side; count everyone
      // strictly ahead of them instead. Ties share a rank, and the
      // next rank skips ahead — the same rule as the leaderboard's
      // RANK() window.
      const username = (url.searchParams.get('username') || '').trim().toLowerCase();
      const target = await getUserByUsername(username) || (await q('SELECT * FROM personas WHERE username=$1', [username])).rows[0];
      if (!target) return sendJson(res, 404, { error: 'That player is not available.' });
      const r = await q(`WITH allrows AS (
        SELECT elo, created_at FROM users WHERE email NOT LIKE '%@guest.local'
        UNION ALL SELECT elo, created_at FROM personas
      ) SELECT COUNT(*)::int + 1 AS rank FROM allrows WHERE elo > $1`, [target.elo]);
      return sendJson(res, 200, { rank: r.rows[0].rank });
    }
    // ---------- Share cards (v187) ----------
    // The client renders the sender's profile card to a 1200x630
    // canvas at share time and uploads the PNG; the bytes live in
    // Postgres (share_cards) because Render's disk is ephemeral.
    // The GET is public (no auth) — iMessage's crawler fetches the
    // og:image without a session — and falls back to the app icon
    // when that user has never shared a card.
    if (pathname === '/api/share-card' && req.method === 'POST') {
      const user = await authUser(req);
      if (!user) return sendJson(res, 401, { error: 'Not signed in.' });
      const png = await readRawBody(req);
      if (!png || png.length < 100 || png.length > 2000000) return sendJson(res, 400, { error: 'That image could not be saved.' });
      if (png[0] !== 0x89 || png[1] !== 0x50 || png[2] !== 0x4e || png[3] !== 0x47) return sendJson(res, 400, { error: 'That image could not be saved.' });
      await q('INSERT INTO share_cards (username, png) VALUES ($1,$2) ON CONFLICT (username) DO UPDATE SET png=EXCLUDED.png, updated_at=now()', [user.username, png]);
      return sendJson(res, 200, { ok: true });
    }
    const shareCardMatch = pathname.match(/^\/api\/share-card\/([a-z0-9_]+)\.png$/);
    if (shareCardMatch && req.method === 'GET') {
      const row = (await q('SELECT png FROM share_cards WHERE username=$1', [shareCardMatch[1]])).rows[0];
      if (row && row.png) {
        res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'public, max-age=86400', ...CORS_HEADERS });
        return res.end(row.png);
      }
      const icon = path.join(ROOT, 'public', 'assets', 'app-icon.png');
      if (!fs.existsSync(icon)) return sendJson(res, 404, { error: 'No image.' });
      res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'public, max-age=86400', ...CORS_HEADERS });
      return fs.createReadStream(icon).pipe(res);
    }
    // ---------- Friends (real requests, v53) ----------
    // Requests used to live only in the sender's localStorage, so a
    // request never reached the other person's phone — and because
    // localStorage is shared by every account on one device, a
    // request to @ceo sent from @neo on the same phone showed up
    // in @ceo's own Friends list as a friend: himself. Now the
    // server owns requests: sending one makes it appear at the top
    // of the recipient's Friends page, and your own row can never
    // be a friend or a request (self-requests are rejected here).
    function friendRow(u) { return { id: u.id, username: u.username, firstName: u.first_name, lastName: u.last_name, elo: u.elo, photoData: u.photo_data || null, isPersona: false, pro: !!u.pro }; }
    if (pathname === '/api/friends' && req.method === 'GET') {
      const user = await authUser(req);
      if (!user) return sendJson(res, 401, { error: 'Not signed in.' });
      const r = await q(`SELECT fr.*, u.* FROM friend_requests fr JOIN users u ON u.id = CASE WHEN fr.from_user_id=$1 THEN fr.to_user_id ELSE fr.from_user_id END WHERE fr.from_user_id=$1 OR fr.to_user_id=$1`, [user.id]);
      const friends = [], incoming = [], outgoing = [];
      for (const row of r.rows) {
        const other = friendRow(row);
        if (row.status === 'accepted') friends.push(other);
        else if (row.to_user_id === user.id) incoming.push(other);
        else outgoing.push(other);
      }
      return sendJsonEtag(res, req, 200, { friends, incoming, outgoing });
    }
    if (pathname === '/api/friends/request' && req.method === 'POST') {
      const user = await authUser(req);
      if (!user) return sendJson(res, 401, { error: 'Not signed in.' });
      const b = await readBody(req);
      const target = await getUserByUsername(String(b.username || '').trim().toLowerCase());
      if (!target) return sendJson(res, 400, { error: 'That player is not available.' });
      if (target.id === user.id) return sendJson(res, 400, { error: 'You cannot add yourself as a friend.' });
      const existing = (await q('SELECT * FROM friend_requests WHERE (from_user_id=$1 AND to_user_id=$2) OR (from_user_id=$2 AND to_user_id=$1)', [user.id, target.id])).rows[0];
      if (existing) {
        if (existing.status === 'accepted') return sendJson(res, 400, { error: 'You are already friends.' });
        if (existing.from_user_id === user.id) return sendJson(res, 400, { error: 'Request already sent.' });
        // They already asked you: their request becomes the friendship.
        await q("UPDATE friend_requests SET status='accepted' WHERE id=$1", [existing.id]);
        // v278: the original requester (target) gets the accepted push.
        notifyFriendRequestAccepted(user, target).catch(() => {});
        return sendJson(res, 200, { accepted: true });
      }
      await q('INSERT INTO friend_requests (from_user_id, to_user_id) VALUES ($1,$2)', [user.id, target.id]);
      // v218: the recipient gets a push (fire and forget — a push
      // failure never breaks the request). Only a fresh insert
      // reaches here; the early returns above already stopped
      // duplicates and the auto-accept case.
      notifyFriendRequestPush(user, target).catch(() => {});
      return sendJson(res, 200, { ok: true });
    }
    if (pathname === '/api/friends/respond' && req.method === 'POST') {
      const user = await authUser(req);
      if (!user) return sendJson(res, 401, { error: 'Not signed in.' });
      const b = await readBody(req);
      const sender = await getUserByUsername(String(b.username || '').trim().toLowerCase());
      if (!sender) return sendJson(res, 400, { error: 'That player is not available.' });
      const reqRow = (await q("SELECT * FROM friend_requests WHERE from_user_id=$1 AND to_user_id=$2 AND status='pending'", [sender.id, user.id])).rows[0];
      if (!reqRow) return sendJson(res, 404, { error: 'No friend request from that player.' });
      if (b.accept) {
        await q("UPDATE friend_requests SET status='accepted' WHERE id=$1", [reqRow.id]);
        // v278: the original requester gets a push (fire and forget —
        // a push failure never breaks the accept).
        notifyFriendRequestAccepted(user, sender).catch(() => {});
      } else await q('DELETE FROM friend_requests WHERE id=$1', [reqRow.id]);
      return sendJson(res, 200, { ok: true });
    }
    if (pathname === '/api/friends/remove' && req.method === 'POST') {
      const user = await authUser(req);
      if (!user) return sendJson(res, 401, { error: 'Not signed in.' });
      const b = await readBody(req);
      const other = await getUserByUsername(String(b.username || '').trim().toLowerCase());
      if (!other) return sendJson(res, 400, { error: 'That player is not available.' });
      // Cancels a request you sent, or removes an accepted friend.
      await q('DELETE FROM friend_requests WHERE (from_user_id=$1 AND to_user_id=$2) OR (from_user_id=$2 AND to_user_id=$1)', [user.id, other.id]);
      return sendJson(res, 200, { ok: true });
    }
    // v187: a text friend link (?friend=<sender>) — the recipient
    // opens it and the sender's request is created for them, so the
    // recipient lands on the incoming-request accept/decline row.
    // The request runs sender -> recipient (the sender is asking);
    // if the recipient already asked the sender, that request
    // becomes the friendship at once (same rule as /api/friends/request).
    if (pathname === '/api/friends/text-request' && req.method === 'POST') {
      const user = await authUser(req);
      if (!user) return sendJson(res, 401, { error: 'Not signed in.' });
      const b = await readBody(req);
      const sender = await getUserByUsername(String(b.username || '').trim().toLowerCase());
      if (!sender) return sendJson(res, 400, { error: 'That player is not available.' });
      if (sender.id === user.id) return sendJson(res, 400, { error: 'You cannot add yourself as a friend.' });
      const existing = (await q('SELECT * FROM friend_requests WHERE (from_user_id=$1 AND to_user_id=$2) OR (from_user_id=$2 AND to_user_id=$1)', [sender.id, user.id])).rows[0];
      if (existing) {
        if (existing.status === 'accepted') return sendJson(res, 200, { ok: true, alreadyFriends: true });
        if (existing.from_user_id === user.id) {
          await q("UPDATE friend_requests SET status='accepted' WHERE id=$1", [existing.id]);
          // v278: the original requester (user) gets the accepted push;
          // the accepter here is the sender of the text link.
          notifyFriendRequestAccepted(sender, user).catch(() => {});
          return sendJson(res, 200, { ok: true, accepted: true });
        }
        return sendJson(res, 200, { ok: true, alreadyRequested: true });
      }
      await q('INSERT INTO friend_requests (from_user_id, to_user_id) VALUES ($1,$2)', [sender.id, user.id]);
      return sendJson(res, 200, { ok: true });
    }
    // v190: an invite link (?invite=<inviter>) — tapping it is
    // acceptance: creating an account makes the pair friends at
    // once, with no accept/decline step. Mirror text-request's
    // errors and text-accept's upgrade: an existing pending row
    // in either direction is upgraded instead of inserting a
    // second one (UNIQUE (from_user_id, to_user_id)).
    if (pathname === '/api/friends/invite-accept' && req.method === 'POST') {
      const user = await authUser(req);
      if (!user) return sendJson(res, 401, { error: 'Not signed in.' });
      const b = await readBody(req);
      const inviter = await getUserByUsername(String(b.username || '').trim().toLowerCase());
      if (!inviter) return sendJson(res, 400, { error: 'That player is not available.' });
      if (inviter.id === user.id) return sendJson(res, 400, { error: 'You cannot add yourself as a friend.' });
      const existing = (await q('SELECT * FROM friend_requests WHERE (from_user_id=$1 AND to_user_id=$2) OR (from_user_id=$2 AND to_user_id=$1)', [inviter.id, user.id])).rows[0];
      if (existing) {
        if (existing.status === 'accepted') return sendJson(res, 200, { ok: true, alreadyFriends: true });
        await q("UPDATE friend_requests SET status='accepted' WHERE id=$1", [existing.id]);
        return sendJson(res, 200, { ok: true, accepted: true });
      }
      await q("INSERT INTO friend_requests (from_user_id, to_user_id, status) VALUES ($1,$2,'accepted')", [inviter.id, user.id]);
      return sendJson(res, 200, { ok: true });
    }
    // ---------- Challenges (real-player games, v76) ----------
    // A challenge is a live, 60-second invitation: the challenger
    // waits on the searching screen while the recipient sees it at
    // the top of their Friends page and accepts or declines. Accept
    // creates the game (challenger is the 'human' side, recipient
    // the 'bot' side); decline, cancel, or timeout ends it. While
    // the app is open the recipient's page polls for incoming
    // challenges every 5s; when it is closed or backgrounded the
    // push (v120) carries the same invitation instead.
    async function expireStaleChallenges() {
      await q("UPDATE challenges SET status='expired' WHERE status='pending' AND created_at < now() - interval '5 minutes'");
    }
    if (pathname === '/api/challenges' && req.method === 'POST') {
      const user = await authUser(req);
      if (!user) return sendJson(res, 401, { error: 'Not signed in.' });
      const b = await readBody(req);
      const target = await getUserByUsername(String(b.username || '').trim().toLowerCase());
      if (!target) return sendJson(res, 400, { error: 'That player is not available.' });
      if (target.id === user.id) return sendJson(res, 400, { error: 'You cannot challenge yourself.' });
      // Challenges only go to friends: the Play button only appears
      // for friends, and the server enforces the same rule.
      const fr = (await q("SELECT * FROM friend_requests WHERE ((from_user_id=$1 AND to_user_id=$2) OR (from_user_id=$2 AND to_user_id=$1)) AND status='accepted'", [user.id, target.id])).rows[0];
      if (!fr) return sendJson(res, 400, { error: 'You can only challenge friends.' });
      // v285: a Play Again rematch names the finished game it came
      // from. It only counts when that game is a finished human
      // game between exactly this pair — anything else (a fresh
      // challenge, a stale or forged id) is a normal challenge
      // with a random first mover.
      let rematchOfGameId = null;
      const rematchReqId = Number(b.rematchOfGameId);
      if (Number.isInteger(rematchReqId) && rematchReqId > 0) {
        const prevRow = (await q('SELECT * FROM games WHERE id=$1 AND (user_id=$2 OR opponent_id=$2)', [rematchReqId, user.id])).rows[0];
        if (prevRow && prevRow.bot_type === 'human'
          && ((prevRow.user_id === user.id && prevRow.opponent_id === target.id) || (prevRow.user_id === target.id && prevRow.opponent_id === user.id))) {
          const prevState = typeof prevRow.state === 'string' ? JSON.parse(prevRow.state) : prevRow.state;
          if (prevState && prevState.status === 'finished') rematchOfGameId = rematchReqId;
        }
      }
      await expireStaleChallenges();
      const existing = (await q("SELECT * FROM challenges WHERE ((from_user_id=$1 AND to_user_id=$2) OR (from_user_id=$2 AND to_user_id=$1)) AND status='pending'", [user.id, target.id])).rows[0];
      // v192: idempotent — a retried create (the client retries a
      // POST whose response was lost in a blip) returns the same
      // pending challenge instead of a 400, so a retry can never
      // surface as a failure or strand the challenger. v285: if the
      // retry (or a Play Again tap against a reverse-direction
      // pending challenge) carries the rematch link the row lacks,
      // stamp it so the accept still alternates the first mover.
      if (existing) {
        if (rematchOfGameId && !existing.rematch_of_game_id) {
          await q('UPDATE challenges SET rematch_of_game_id=$1 WHERE id=$2', [rematchOfGameId, existing.id]);
        }
        return sendJson(res, 200, { id: Number(existing.id), status: 'pending' });
      }
      let ins;
      try {
        ins = await q('INSERT INTO challenges (from_user_id, to_user_id, rematch_of_game_id) VALUES ($1,$2,$3) RETURNING id', [user.id, target.id, rematchOfGameId]);
      } catch (e) {
        // v193: the race the index closes — two creates in the same
        // instant both passed the SELECT above; the second insert
        // fails 23505 on challenges_pending_pair_unique. Answer with
        // the row that won, exactly like the SELECT-first path.
        if (e && e.code === '23505') {
          const raced = (await q("SELECT * FROM challenges WHERE ((from_user_id=$1 AND to_user_id=$2) OR (from_user_id=$2 AND to_user_id=$1)) AND status='pending'", [user.id, target.id])).rows[0];
          if (raced) {
            if (rematchOfGameId && !raced.rematch_of_game_id) {
              await q('UPDATE challenges SET rematch_of_game_id=$1 WHERE id=$2', [rematchOfGameId, raced.id]);
            }
            return sendJson(res, 200, { id: Number(raced.id), status: 'pending' });
          }
        }
        throw e;
      }
      // Push (v120): the recipient's phone gets "@<you> challenged
      // you to a match!" when the app is closed or backgrounded.
      // Fire and forget — the challenge response must not wait on
      // APNs, and a push failure never breaks the challenge.
      // Personas can never be the target here: the lookup above is
      // in users, and personas live in the separate personas table.
      notifyChallengePush(user, target, ins.rows[0].id).then(r => {
        if (!r.sent) console.log('Challenge push not sent:', r.reason || ('attempted ' + (r.attempted || 0) + ', sent ' + (r.sentCount || 0)), 'challenge', ins.rows[0].id);
      }).catch(() => {});
      return sendJson(res, 200, { id: Number(ins.rows[0].id), status: 'pending' });
    }
    if (pathname === '/api/challenges/incoming' && req.method === 'GET') {
      const user = await authUser(req);
      if (!user) return sendJson(res, 401, { error: 'Not signed in.' });
      await expireStaleChallenges();
      const r = await q(`SELECT c.id AS cid, c.status, c.game_id, c.created_at, u.id AS uid, u.username, u.first_name, u.last_name, u.elo, u.photo_data FROM challenges c JOIN users u ON u.id = c.from_user_id WHERE c.to_user_id=$1 AND c.status='pending' ORDER BY c.created_at ASC`, [user.id]);
      return sendJsonEtag(res, req, 200, { challenges: r.rows.map(c => ({ id: Number(c.cid), status: c.status, gameId: c.game_id ? Number(c.game_id) : null, createdAt: c.created_at, from: { id: Number(c.uid), username: c.username, firstName: c.first_name, lastName: c.last_name, elo: c.elo, photoData: c.photo_data || null } })) });
    }
    const challengeMatch = pathname.match(/^\/api\/challenges\/(\d+)(?:\/(respond|cancel))?$/);
    if (challengeMatch) {
      const user = await authUser(req);
      if (!user) return sendJson(res, 401, { error: 'Not signed in.' });
      const ch = (await q('SELECT * FROM challenges WHERE id=$1', [challengeMatch[1]])).rows[0];
      if (!ch) return sendJson(res, 404, { error: 'Challenge not found.' });
      const action = challengeMatch[2];
      if (req.method === 'GET' && !action) {
        if (ch.from_user_id !== user.id && ch.to_user_id !== user.id) return sendJson(res, 403, { error: 'Not your challenge.' });
        return sendJson(res, 200, { id: ch.id, status: ch.status, gameId: ch.game_id ? Number(ch.game_id) : null });
      }
      if (req.method === 'POST' && action === 'respond') {
        if (ch.to_user_id !== user.id) return sendJson(res, 403, { error: 'Only the challenged player can answer.' });
        if (ch.status !== 'pending') return sendJson(res, 400, { error: 'That challenge is no longer waiting.' });
        const b = await readBody(req);
        if (!b.accept) {
          await q("UPDATE challenges SET status='declined' WHERE id=$1", [ch.id]);
          return sendJson(res, 200, { ok: true, status: 'declined' });
        }
        const challenger = (await q('SELECT * FROM users WHERE id=$1', [ch.from_user_id])).rows[0];
        if (!challenger) return sendJson(res, 400, { error: 'That player is no longer available.' });
        const game = newGame(challenger, 'human', null, user);
        // v285: Play Again alternation — whoever moved first in the
        // finished game moves second here, regardless of who pressed
        // Play Again or who accepts. Roles stay as challenged
        // (challenger = 'human' side, recipient = 'bot' side); only
        // the initial turn flips, a state random first movers
        // already produce, so clocks/presence/Elo/history paths are
        // unchanged. The new firstTurnSide carries the chain.
        if (ch.rematch_of_game_id) {
          const prevRow = (await q('SELECT * FROM games WHERE id=$1 AND (user_id=$2 OR opponent_id=$2)', [ch.rematch_of_game_id, user.id])).rows[0];
          if (prevRow && prevRow.bot_type === 'human') {
            const prevState = typeof prevRow.state === 'string' ? JSON.parse(prevRow.state) : prevRow.state;
            const prevFirst = firstMoverUserId(prevRow, prevState);
            if (prevFirst === challenger.id || prevFirst === user.id) {
              const firstMoverId = prevFirst === challenger.id ? user.id : challenger.id;
              game.turn = firstMoverId === challenger.id ? 'human' : 'bot';
              game.firstTurnSide = game.turn;
              game.rematchOfGameId = Number(ch.rematch_of_game_id);
            }
          }
        }
        await saveGameRow(game);
        await q("UPDATE challenges SET status='accepted', game_id=$1 WHERE id=$2", [game.id, ch.id]);
        // v285: seed presence for BOTH players at accept time. The
        // challenger may have left the app after sending (their
        // waiting-screen poll is the only accept signal they had),
        // so without a lastSeen the 30s abandonment window could
        // never start for them — and the recipient who accepts and
        // immediately leaves is symmetric. Joining the game touches
        // presence again, so a player who is actually here is never
        // charged the accept-to-join seconds beyond the window.
        presenceTouch(game, challenger.id);
        presenceTouch(game, user.id);
        // v285: tell the challenger by push too (the text-accept
        // path already did) — if they left the app, the tap opens
        // the live game; if they stayed, their poll joins as before.
        notifyChallengeAccepted(challenger, user, game.id).catch(() => {});
        return sendJson(res, 200, { ok: true, status: 'accepted', gameId: game.id });
      }
      if (req.method === 'POST' && action === 'cancel') {
        if (ch.from_user_id !== user.id) return sendJson(res, 403, { error: 'Only the challenger can cancel.' });
        if (ch.status !== 'pending') return sendJson(res, 200, { ok: true, status: ch.status });
        await q("UPDATE challenges SET status='cancelled' WHERE id=$1", [ch.id]);
        return sendJson(res, 200, { ok: true, status: 'cancelled' });
      }
    }
    // v187: a text challenge accept (?challenge=<sender>) — one
    // step, no pending challenge row ever exists: the recipient
    // accepting makes them friends AND creates/starts the game.
    // The sender is told by push (their game is ready — they are
    // not sitting on a waiting screen). Decline creates nothing
    // and adds no friend: the client never calls this endpoint.
    if (pathname === '/api/challenges/text-accept' && req.method === 'POST') {
      const user = await authUser(req);
      if (!user) return sendJson(res, 401, { error: 'Not signed in.' });
      const b = await readBody(req);
      const sender = await getUserByUsername(String(b.username || '').trim().toLowerCase());
      if (!sender) return sendJson(res, 400, { error: 'That player is not available.' });
      if (sender.id === user.id) return sendJson(res, 400, { error: 'You cannot challenge yourself.' });
      const fr = (await q('SELECT * FROM friend_requests WHERE (from_user_id=$1 AND to_user_id=$2) OR (from_user_id=$2 AND to_user_id=$1)', [sender.id, user.id])).rows[0];
      // The pair may already have a pending row (the recipient
      // tapped ?friend= first, or asked the sender themself):
      // upgrade that row instead of inserting a second one — the
      // table has a UNIQUE (from_user_id, to_user_id), so a blind
      // insert 500s on the duplicate (caught by a live check).
      if (!fr) await q("INSERT INTO friend_requests (from_user_id, to_user_id, status) VALUES ($1,$2,'accepted')", [sender.id, user.id]);
      else if (fr.status !== 'accepted') await q("UPDATE friend_requests SET status='accepted' WHERE id=$1", [fr.id]);
      const game = newGame(sender, 'human', null, user);
      await saveGameRow(game);
      const ins = await q("INSERT INTO challenges (from_user_id, to_user_id, status, game_id) VALUES ($1,$2,'accepted',$3) RETURNING id", [sender.id, user.id, game.id]);
      // v285: seed presence at accept, same as the challenge
      // respond path — the sender is away by design here.
      presenceTouch(game, sender.id);
      presenceTouch(game, user.id);
      notifyChallengeAccepted(sender, user, game.id).catch(() => {});
      return sendJson(res, 200, { ok: true, gameId: game.id, challengeId: Number(ins.rows[0].id) });
    }
    if (pathname === '/api/define' && req.method === 'GET') {
      const def = await getDefinition(url.searchParams.get('word') || '');
      if (!def) return sendJson(res, 404, { error: 'No definition found.' });
      return sendJson(res, 200, def);
    }
    if (pathname === '/api/client-diag' && req.method === 'POST') {
      // v253: background-only client diagnostics (Jeff, Dec 5, 2026)
      // — silent, invisible logging for the two online-game bugs
      // (stale 4:00 human clock; word tap opening no definition).
      // Logs to the Render console only; never writes to the
      // database, never touches game state, never requires auth, and
      // never returns an error the client could surface.
      try {
        const b = await readBody(req);
        console.log('[client-diag]', JSON.stringify(b).slice(0, 2000));
      } catch {}
      return sendJson(res, 200, { ok: true });
    }
    if (pathname === '/api/games' && req.method === 'POST') {
      const user = await authUser(req);
      if (!user) return sendJson(res, 401, { error: 'Not signed in.' });
      const b = await readBody(req);
      // Real-player games only ever start from an accepted challenge
      // (the recipient creates the row), never from this endpoint.
      if (b.bot === 'human') return sendJson(res, 400, { error: 'Real-player games start from a challenge, not here.' });
      const botType = b.bot === 'fishstick' ? 'fishstick' : b.bot === 'persona' ? 'persona' : 'competitive';
      let persona = null;
      if (botType === 'persona') {
        if (b.personaId) {
          const pr = await q('SELECT * FROM personas WHERE id=$1', [b.personaId]);
          persona = pr.rows[0] || null;
          if (!persona) return sendJson(res, 400, { error: 'That player is not available.' });
        } else {
          // v212 (item 7): widen the band gradually — 40, 50, 60,
          // ... — instead of jumping from ±40 straight to the single
          // nearest persona, so a dominant #1 player gets the closest
          // available band with random-within-band variety.
          persona = await pickOnlinePersona(user.elo);
          if (!persona) return sendJson(res, 503, { error: 'No online players are available yet.' });
        }
      }
      const game = newGame(user, botType, persona);
      // Do NOT run the bot here: the client shows the 5s think, then polls
      // GET, which advances the bot turn (see advanceBotTurnIfReady).
      await saveGameRow(game);
      const out = serializeGame(game, user);
      if (game.status === 'finished') out.stats = gameStatsPayload(game);
      return sendJson(res, 200, out);
    }
    // v285: live human games the caller can jump into. A challenge
    // accepted while the challenger was out of the app used to be
    // unreachable — the waiting-screen poll was their only accept
    // signal, history lists finished games only, and boot resumed
    // offline bot games only. The client checks this on boot, on
    // foreground return, and on the 5s challenge poll, and opens
    // the newest joinable game. Presence is adjudicated here first
    // (same checks, same order as a game GET): a caller who stayed
    // away past the 30s window in a started game has abandoned it
    // and is not handed it back, an opponent who did the same has
    // lost it, and the v283 out-of-time exemption applies to both.
    // A game the caller already Left (out-of-time play-out) is
    // never handed back. checkedIn says whether this player has
    // ever loaded the game — false is the accepted-while-away case.
    if (pathname === '/api/games/active-human' && req.method === 'GET') {
      const user = await authUser(req);
      if (!user) return sendJson(res, 401, { error: 'Not signed in.' });
      const r = await q("SELECT id, user_id, opponent_id, bot_type, state, created_at, updated_at FROM games WHERE (user_id=$1 OR opponent_id=$1) AND state->>'status'='active' AND bot_type='human' ORDER BY updated_at DESC LIMIT 10", [user.id]);
      const games = [];
      for (const row of (r.rows || [])) {
        const g = loadGameRow(row);
        if (!g || g.botType !== 'human' || g.status !== 'active') continue;
        const { isOpp, mySide } = gameSides(g, user);
        if (g.leftBy && g.leftBy === mySide) continue;
        if (await presenceCheckSelfExit(g, user)) continue;
        if (await presenceCheckExit(g, user)) continue;
        if (g.status !== 'active') continue;
        const opp = isOpp ? g.challenger : g.opponent;
        games.push({
          id: g.id, started: !!g.started,
          checkedIn: !!(g.checkedIn && g.checkedIn[user.id]),
          myTurn: g.turn === mySide,
          opponent: opp ? { username: opp.username || null, firstName: opp.firstName || null } : null,
          createdAt: row.created_at, updatedAt: row.updated_at,
        });
      }
      return sendJson(res, 200, { games });
    }
    // Past Games (v123, item 6): the user's finished games, newest
    // first, as a compact list (opponent, result, score, date) for
    // the profile's Past Games screen. The full game (final board +
    // moveLog for replay) comes from GET /api/games/:id. Only
    // finished games are listed — an active game is not a past game.
    // v194: scope=active is a stub that returns no games. The v193
    // resume list is gone — an active game you're not in should be
    // impossible (never-started games are voided after 5 min,
    // abandoned ones after 60) — but v193 clients already in the
    // wild still call it, and handing them the finished list would
    // mis-render finished games as resumable rows.
    // Paging + filter (v128, items 4+5): limit/offset page 25 at a
    // time (limit capped at 50) and scope filters by opponent kind
    // (aggregate = all, vsHumans = personas + real players, vsBots =
    // Fishstick + Doppelgänger). The scope filter runs in SQL on
    // bot_type, which is set at INSERT for every game. One extra row
    // is fetched so hasMore is exact without a second count query.
    // v223: home header game streak — consecutive days with a
    // finished game. Returns only the finish timestamps
    // (games.updated_at — saveGameRow bumps it on every save, and
    // endGame saves the row when the game finishes, so for a
    // finished game it IS the finish time; the history list
    // already reads it as finishedAt). The client converts to
    // local dates — the server doesn't know the user's timezone.
    // Finished = state.status 'finished', any end outcome (win,
    // loss, forfeit, shot-clock/time expiry, disconnect
    // auto-lose); free exits delete their row, so they never
    // appear. Capped at 5000 rows (a streak needs consecutive
    // days — 5000 covers ~13 years of daily play).
    if (pathname === '/api/games/finished-dates' && req.method === 'GET') {
      const user = await authUser(req);
      if (!user) return sendJson(res, 401, { error: 'Not signed in.' });
      const r = await q("SELECT updated_at FROM games WHERE (user_id=$1 OR opponent_id=$1) AND state->>'status'='finished' ORDER BY updated_at DESC LIMIT 5000", [user.id]);
      const finishedAt = (r.rows || []).map((x) => (x.updated_at && typeof x.updated_at.toISOString === 'function') ? x.updated_at.toISOString() : String(x.updated_at));
      return sendJson(res, 200, { finishedAt });
    }
    if (pathname === '/api/games' && req.method === 'GET') {
      const user = await authUser(req);
      if (!user) return sendJson(res, 401, { error: 'Not signed in.' });
      const limit = Math.max(1, Math.min(50, parseInt(url.searchParams.get('limit') || '25', 10) || 25));
      const offset = Math.max(0, parseInt(url.searchParams.get('offset') || '0', 10) || 0);
      const scope = url.searchParams.get('scope') || 'aggregate';
      // v194: see the stub note above — no games, ever.
      if (scope === 'active') return sendJson(res, 200, { games: [], hasMore: false });
      let scopeSql = '';
      if (scope === 'vsHumans') scopeSql = " AND bot_type IN ('persona','human')";
      else if (scope === 'vsBots') scopeSql = " AND bot_type IN ('fishstick','competitive')";
      // v140: exclude finished 0-0 bot games (see isZeroZeroBotGame)
      // — they were free exits, not history. Filtering in SQL keeps
      // the limit/offset paging exact. COALESCE guards a state with
      // no scores key at all: such a game is never excluded.
      const zeroZeroBotSql = " AND NOT (bot_type IN ('fishstick','competitive') AND COALESCE((state->'scores'->>'human')::int, -1) = 0 AND COALESCE((state->'scores'->>'bot')::int, -1) = 0)";
      const whereSql = " WHERE (user_id=$1 OR opponent_id=$1) AND state->>'status'='finished'" + scopeSql + zeroZeroBotSql;
      const r = await q("SELECT id, user_id, opponent_id, bot_type, state, created_at, updated_at FROM games" + whereSql + " ORDER BY updated_at DESC LIMIT $2 OFFSET $3", [user.id, limit + 1, offset]);
      const hasMore = r.rows.length > limit;
      const pageRows = hasMore ? r.rows.slice(0, limit) : r.rows;
      const games = pageRows.map((row) => {
        const g = loadGameRow(row);
        const { isOpp, mySide, oppSide } = gameSides(g, user);
        const oppName = g.botType === 'persona' && g.persona ? (g.persona.firstName + ' ' + g.persona.lastName) : g.botType === 'competitive' ? 'Doppelgänger' : g.botType === 'fishstick' ? 'Fishstick' : (isOpp ? ((g.challenger && g.challenger.firstName) || (g.challenger && g.challenger.username) || 'Opponent') : ((g.opponent && g.opponent.firstName) || (g.opponent && g.opponent.username) || 'Opponent'));
        // Opponent pic + username for the Game History rows (v125):
        // the row shows the opponent's photo and @username (blue when
        // you won, white when they won) instead of the W/L badge and
        // the plain name. Bots have no photo — the client renders the
        // fishstick image / robot for those kinds.
        const oppUser = g.botType === 'human' ? (isOpp ? g.challenger : g.opponent) : null;
        const opponentUsername = g.botType === 'persona' && g.persona ? '@' + g.persona.username : g.botType === 'competitive' ? '@doppelganger' : g.botType === 'fishstick' ? '@fishstick' : (oppUser && oppUser.username ? '@' + oppUser.username : oppName);
        const opponentPhoto = g.botType === 'persona' && g.persona ? (g.persona.photoData || null) : g.botType === 'human' ? ((oppUser && oppUser.photoData) || null) : null;
        const opponentKind = g.botType === 'persona' ? 'persona' : g.botType === 'competitive' ? 'competitive' : g.botType === 'fishstick' ? 'fishstick' : 'human';
        // v292: Pro for the history-opened player card — from the
        // stored snapshot (persona games) or the opponent snapshot
        // (human games, already viewer-flipped via oppUser). Bots
        // never have Pro. Old games carry no pro and read as false.
        const opponentPro = g.botType === 'persona' ? !!(g.persona && g.persona.pro) : g.botType === 'human' ? !!((oppUser && oppUser.pro)) : false;
        const result = g.winner === 'draw' ? 'draw' : g.winner === mySide ? 'win' : g.winner === oppSide ? 'loss' : 'loss';
        // v193: the row carries its status + started flag so the
        // client can tell an active game (Resume) from a finished
        // one (review) without a second fetch.
        return { id: g.id, botType: g.botType, opponentName: oppName, opponentUsername, opponentPhoto, opponentKind, opponentPro, myScore: g.scores[mySide], oppScore: g.scores[oppSide], result, reason: g.reason || null, createdAt: row.created_at, finishedAt: row.updated_at, status: g.status, started: !!g.started };
      });
      return sendJson(res, 200, { games, hasMore });
    }
    // Play Online matchmaking (v123, item 4): the client polls this
    // once a second for up to 7s. A searcher is paired with the
    // longest-waiting other player; the waiting player finds the game
    // on their next poll (pendingMatches). No match in 7s -> the
    // client falls back to a persona.
    if (pathname === '/api/matchmaking/search' && req.method === 'POST') {
      const user = await authUser(req);
      if (!user) return sendJson(res, 401, { error: 'Not signed in.' });
      matchmakingPrune();
      const pending = pendingMatches.get(user.id);
      if (pending) {
        pendingMatches.delete(user.id);
        const g = await loadGameForUser(user, pending);
        if (g) return sendJson(res, 200, { matched: true, gameId: g.id });
      }
      let waitingId = null;
      for (const [uid] of matchQueue) { if (uid !== user.id) { waitingId = uid; break; } }
      if (waitingId !== null) {
        matchQueue.delete(waitingId);
        const waitingUser = (await q('SELECT * FROM users WHERE id=$1', [waitingId])).rows[0];
        if (!waitingUser) { matchQueue.set(user.id, Date.now()); return sendJson(res, 200, { matched: false, queued: true }); }
        const game = newGame(user, 'human', null, waitingUser);
        await saveGameRow(game);
        pendingMatches.set(waitingId, game.id);
        presenceTouch(game, user.id);
        presenceTouch(game, waitingId);
        return sendJson(res, 200, { matched: true, gameId: game.id });
      }
      matchQueue.set(user.id, Date.now());
      return sendJson(res, 200, { matched: false, queued: true });
    }
    if (pathname === '/api/matchmaking/cancel' && req.method === 'POST') {
      const user = await authUser(req);
      if (!user) return sendJson(res, 401, { error: 'Not signed in.' });
      matchQueue.delete(user.id);
      return sendJson(res, 200, { ok: true });
    }
    // Offline sync (v106): a finished game played on the device, submitted
    // whole for replay validation. The delta is a property of the game
    // (computed from the Elo at game start), so the STORED, validated
    // delta is applied to the CURRENT server Elo — never recomputed
    // from it (endGame is not used here: it recomputes the delta and
    // saves via saveGameRow, which knows nothing of client_game_id).
    // Idempotent on offlineId: a re-submit is a no-op 200.
    if (pathname === '/api/games/sync' && req.method === 'POST') {
      const user = await authUser(req);
      if (!user) return sendJson(res, 401, { error: 'Not signed in.' });
      const b = await readBody(req);
      const shape = validateOfflineSync(engine, b, { shapeOnly: true });
      if (!shape.ok) { console.error('[sync-422] user=' + user.id + ' offlineId=' + (b && b.offlineId) + ' reason=' + shape.error); return sendJson(res, 422, { error: shape.error }); }
      // v138: a no-move bot forfeit is a free exit — the client never
      // syncs one, but a stale/racing client might. Record nothing:
      // no game row, no Elo move, no elo_history. Answer success so
      // the client drops it from the outbox instead of retrying.
      const noMoveForfeitSync = (b.botType === 'competitive' || b.botType === 'fishstick')
        && Array.isArray(b.plays) && b.plays.length === 0
        && b.state && (b.state.reason === 'By forfeit' || b.state.reason === 'By abandonment.') && b.state.winner === 'bot'
        && b.state.scores && b.state.scores.human === 0 && b.state.scores.bot === 0;
      if (noMoveForfeitSync) return sendJson(res, 200, { synced: true, freeExit: true });
      const dup = await q('SELECT id FROM games WHERE client_game_id=$1', [b.offlineId]);
      if (dup.rows[0]) {
        // v207: a row exists but its Elo may never have been applied
        // (see applySyncedGameElo) — reconcile against the ledger
        // instead of assuming the row means applied. The response
        // now carries eloAfter + delta, so the client folds the
        // exact server Elo instead of adding the delta to a
        // possibly-stale local copy.
        const rec = await reconcileDuplicateSync(engine, user, Number(dup.rows[0].id), b);
        return sendJson(res, rec.status, rec.body);
      }
      const check = validateOfflineSync(engine, b);
      if (!check.ok) { console.error('[sync-422] user=' + user.id + ' offlineId=' + (b && b.offlineId) + ' reason=' + check.error); return sendJson(res, 422, { error: check.error }); }
      // v199: Fishstick moves nobody's Elo — the applied delta is 0
      // whatever the client submitted (older clients still send the
      // pre-freeze delta; it is ignored, not rejected, so their
      // pending syncs still land). No elo_history row for it either.
      const delta = b.botType === 'fishstick' ? 0 : b.eloDelta;
      // The stored state is the client's serializeGame shape plus the
      // fields a normal stored row carries: userId/botType (profile
      // stats read the state to tell which side the row owner played)
      // and the Elo fields below, overwritten once the new Elo is known.
      const storedState = JSON.parse(JSON.stringify(b.state));
      storedState.userId = user.id;
      storedState.botType = b.botType;
      // v215: persist the validated per-move rack log for game
      // reviews (future games only — past games never had it
      // stored). Stored exactly as validated, normalized to the
      // {side, rack, placements} shape, in move order aligned with
      // moveLog. The duplicate/reconcile path reads the stored row
      // back, so plays survive a re-submit.
      storedState.plays = (b.plays || []).map((p) => ({ side: p.side, rack: (p.rack || []).slice(), placements: (p.placements || []).map((q) => ({ row: q.row, col: q.col, letter: q.letter })) }));
      let gameId;
      try {
        const ins = await q('INSERT INTO games (user_id, bot_type, bot_elo, state, client_game_id, created_at) VALUES ($1,$2,$3,$4::jsonb,$5,$6) RETURNING id', [user.id, b.botType, b.botElo, JSON.stringify(storedState), b.offlineId, b.finishedAt || new Date().toISOString()]);
        gameId = Number(ins.rows[0].id);
      } catch (e) {
        // A duplicate racing in between the check above and this
        // insert is a no-op 200, not a 500.
        if (e && e.code === '23505') {
          const raced = await q('SELECT id FROM games WHERE client_game_id=$1', [b.offlineId]);
          if (raced.rows[0]) {
            // v207: same reconcile as the duplicate path — the
            // winner may still be applying its Elo, and the row
            // lock in applySyncedGameElo makes this wait for it.
            const rec = await reconcileDuplicateSync(engine, user, Number(raced.rows[0].id), b);
            return sendJson(res, rec.status, rec.body);
          }
        }
        throw e;
      }
      // v207: the Elo apply lives in applySyncedGameElo now (same
      // queries, same results — wrapped in a transaction holding a
      // row lock, with the elo_history ledger check, so a racing
      // duplicate reconcile cannot double-apply it).
      const { eloAfter: newElo } = await applySyncedGameElo(user, gameId, delta, b.botType, b.botElo, b.playerEloAtStart, storedState);
      return sendJson(res, 200, { synced: true, gameId, eloAfter: newElo, delta });
    }
    // Live updates for real-player games (SSE): EventSource cannot send
    // an Authorization header, so the session token travels as a query
    // param (same origin, same token the client already stores). The
    // client re-syncs on (re)connect because the current state is sent
    // at once; a 25s heartbeat comment keeps the connection alive
    // through proxies. Only human games stream — bot games are driven
    // by the client's polls (the GET handler advances the bot).
    const streamMatch = pathname.match(/^\/api\/games\/(\d+)\/stream$/);
    if (streamMatch && req.method === 'GET') {
      try {
        const token = url.searchParams.get('token') || '';
        let user = null;
        if (token) {
          const s = await q('SELECT * FROM sessions WHERE token=$1', [token]);
          if (s.rows[0]) user = await getUserById(s.rows[0].user_id);
        }
        if (!user || isGuestUser(user)) return sendJson(res, 401, { error: 'Not signed in.' });
        const game = await loadGameForUser(user, streamMatch[1]);
        if (!game) return sendJson(res, 404, { error: 'Game not found.' });
        if (game.botType !== 'human') return sendJson(res, 400, { error: 'Live updates are for real-player games.' });
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', 'Connection': 'keep-alive', 'X-Accel-Buffering': 'no', 'Access-Control-Allow-Origin': '*' });
        const sub = { res, user };
        if (!gameSubscribers.has(game.id)) gameSubscribers.set(game.id, new Set());
        gameSubscribers.get(game.id).add(sub);
        const out = serializeGame(game, user);
        if (game.status === 'finished') { const { isOpp } = gameSides(game, user); out.stats = gameStatsPayload(game, isOpp); }
        res.write(`event: game\ndata: ${JSON.stringify(out)}\n\n`);
        const hb = setInterval(() => { try { res.write(': heartbeat\n\n'); } catch {} }, 25000);
        req.on('close', () => { clearInterval(hb); const s = gameSubscribers.get(game.id); if (s) { s.delete(sub); if (s.size === 0) gameSubscribers.delete(game.id); } });
        return;
      } catch (e) {
        // Headers may already be sent (mid-stream): never answer a
        // stream error with a JSON body.
        try { if (!res.headersSent) sendJson(res, 500, { error: 'Server error.' }); else res.end(); } catch {}
        return;
      }
    }
    const gameMatch = pathname.match(/^\/api\/games\/(\d+)(?:\/(validate|play|pass|forfeit|shuffle|start|heartbeat|leave|time-expired))?$/);
    if (gameMatch) {
      const user = await authUser(req);
      if (!user) return sendJson(res, 401, { error: 'Not signed in.' });
      const game = await loadGameForUser(user, gameMatch[1]);
      if (!game) return sendJson(res, 404, { error: 'Game not found.' });
      const action = gameMatch[2];
      // In a real-player game the recipient plays the 'bot' side of
      // the stored state; every handler below works in terms of
      // mySide/oppSide so the same code serves both players.
      const { isOpp, mySide, oppSide } = gameSides(game, user);
      const myRack = () => game[mySide === 'human' ? 'humanRack' : 'botRack'];
      // Presence (v123, item 2): any game request counts as "seen"
      // (the GET handler also runs the exit check; the heartbeat
      // handler runs it too).
      // v239: abandonment by the requester themself — if this player
      // was unseen for 30s+ they forfeited (see presenceCheckSelfExit).
      // Reads their lastSeen BEFORE the touch below overwrites it.
      // Serves the finished game at once, like the exit check below.
      if (await presenceCheckSelfExit(game, user)) {
        const out = serializeGame(game, user);
        if (game.status === 'finished') out.stats = gameStatsPayload(game, isOpp);
        return sendJson(res, 200, out);
      }
      presenceTouch(game, user.id);
      if (req.method === 'GET' && !action) {
        // v140: a finished 0-0 bot game is not history — it was a
        // free exit (pre-v138). Serve 404 so it cannot be opened
        // from a direct link either. Active 0-0 bot games (just
        // started, no moves yet) still load normally.
        if (game.status === 'finished' && isZeroZeroBotGame(game)) return sendJson(res, 404, { error: 'Game not found.' });
        // A pending matchmaking pairing is consumed here too: the
        // waiting player may reach the game directly (a reload, a
        // notification) instead of polling matchmaking again, and a
        // stale pending entry would hand them this old game on their
        // NEXT search instead of queueing them.
        if (pendingMatches.get(user.id) === game.id) pendingMatches.delete(user.id);
        // Presence (v123, item 2): this request counts as "seen".
        // If the real opponent has been gone >30s, the game ends
        // here (they exited) before any further state is served.
        presenceTouch(game, user.id);
        if (await presenceCheckExit(game, user)) {
          const out = serializeGame(game, user);
          if (game.status === 'finished') out.stats = gameStatsPayload(game, isOpp);
          return sendJson(res, 200, out);
        }
        // The shared 5-second countdown: a real-player game starts its
        // countdown only once BOTH players have loaded it, so both
        // phones count down to the same instant. Each player's first
        // GET checks them in; the second check-in stamps
        // countdownEndsAt and the save broadcasts it to both (the 1s
        // poll covers a dropped stream). Runs even for fresh games,
        // which the settle block below skips.
        if (game.botType === 'human' && game.status === 'active' && !game.started && !game.countdownEndsAt) {
          game.checkedIn = game.checkedIn || {};
          if (!game.checkedIn[user.id]) {
            game.checkedIn[user.id] = true;
            if (game.checkedIn[game.userId] && game.checkedIn[game.opponentId]) {
              game.countdownEndsAt = Date.now() + 5000;
            }
            await saveGameRow(game);
          }
        }
        // Fresh games: do not settle or advance anything before /start.
        if (game.status === 'active' && !isFreshGame(game)) {
          // A real opponent moves on their own phone: never run the
          // bot engine for a human game, just settle the clock and
          // skip dead turns.
          if (game.botType !== 'human') await advanceBotTurnIfReady(game, user);
          settleClock(game);
          let guard = 0;
          while (game.status === 'active' && game.clocks[game.turn] <= 0 && guard++ < 5) {
            if (game.clocks.human <= 0 && game.clocks.bot <= 0) { await finishIfNeeded(game, user); break; }
            game.turn = game.turn === 'human' ? 'bot' : 'human';
            game.turnStartedAt = Date.now();
            if (game.turn === 'bot' && game.botType !== 'human') {
              if (!game.botThinkUntil) { game.botThinkMs = botThinkMsFor(game); game.botThinkUntil = Date.now() + game.botThinkMs; }
              if (Date.now() >= (game.botThinkUntil || game.turnStartedAt + botThinkMsFor(game))) {
                const moved = runBotTurn(game);
                if (moved) stepBotClockTo20sMark(game);
                game.botThinkUntil = null;
              }
              if (await finishIfNeeded(game, user)) break;
            }
          }
          if (game.status === 'active' && game.turn === 'human') {
            applyHumanNoMovePass(game);
            await finishIfNeeded(game, user);
          } else if (game.status === 'active' && game.turn === 'bot' && game.botType === 'human') {
            applyBotNoMovePass(game);
            await finishIfNeeded(game, user);
          }
          // Guarded: this GET loaded before a play may have landed, and
          // its settle work (which runs findMoves and takes seconds on a
          // busy board) must never save that stale snapshot over the
          // play. On a conflict the fresh row — which already has the
          // play — is what gets returned instead.
          if (!(await saveGameRow(game, { guarded: true }))) {
            const fresh = await loadGameForUser(user, gameMatch[1]);
            if (fresh) {
              const outFresh = serializeGame(fresh, user);
              if (fresh.status === 'finished') outFresh.stats = gameStatsPayload(fresh, isOpp);
              return sendJson(res, 200, outFresh);
            }
          }
        }
        const out = serializeGame(game, user);
        if (game.status === 'finished') out.stats = gameStatsPayload(game, isOpp);
        return sendJson(res, 200, out);
      }
      if (req.method === 'POST' && action === 'start') {
        // Countdown end: clocks start HERE, not at game creation. The old
        // flow let the server clock tick through the 5s countdown (and
        // the ~1s create round-trip, so the first clock showed 4:59, then
        // jumped to ~4:55 when the countdown fetch settled it). Only a
        // fresh, unplayed game is reset, and only once (started flag),
        // so this can never reset a game already in progress.
        // v286: the client reveals instantly at countdown end and
        // fires this in the background; a first Play/Pass may land
        // first and auto-start via startFreshGame, making this a
        // no-op stamp. Either order starts the game exactly once.
        const wasStarted = !!game.started;
        if (startFreshGame(game)) {
          await saveGameRow(game);
          if (game.turn === 'bot' && game.botType !== 'human') scheduleBotMove(game);
        } else if (!wasStarted && game.started) {
          // A move raced ahead of /start: persist the stamp only.
          await saveGameRow(game);
        }
        if (game.status === 'active' && game.turn === 'human') {
          applyHumanNoMovePass(game);
          if (await finishIfNeeded(game, user)) { /* finished */ }
          await saveGameRow(game);
        } else if (game.status === 'active' && game.turn === 'bot' && game.botType === 'human') {
          applyBotNoMovePass(game);
          if (await finishIfNeeded(game, user)) { /* finished */ }
          await saveGameRow(game);
        }
        const out = serializeGame(game, user);
        if (game.status === 'finished') out.stats = gameStatsPayload(game, isOpp);
        return sendJson(res, 200, out);
      }
      if (req.method === 'POST' && action === 'shuffle') {
        const b = await readBody(req);
        const rack = b.rack;
        if (!Array.isArray(rack) || rack.length !== 6) return sendJson(res, 400, { error: 'Rack must have 6 tiles.' });
        const a = [...myRack()].sort().join('');
        const c = [...rack].sort().join('');
        if (a !== c) return sendJson(res, 400, { error: 'Rack does not match.' });
        game[mySide === 'human' ? 'humanRack' : 'botRack'] = rack.map(String);
        await saveGameRow(game);
        return sendJson(res, 200, serializeGame(game, user));
      }
      if (req.method === 'POST' && action === 'validate') {
        if (game.status !== 'active' || game.turn !== mySide) return sendJson(res, 200, { valid: false, error: 'Not your turn.' });
        const b = await readBody(req);
        const placements = (b.placements || []).map(p => ({ row: Number(p.row), col: Number(p.col), letter: String(p.letter || '').toUpperCase() }));
        const v = validatePlay(game.board, myRack(), placements, game.premiums, boardIsEmpty(game.board));
        return sendJson(res, 200, v);
      }
      if (req.method === 'POST' && action === 'play') {
        const playReqStart = Date.now();
        if (game.status !== 'active') return sendJson(res, 400, { error: 'Game is finished.' });
        const b0 = await readBody(req);
        // v286: a first Play can race ahead of the background /start
        // (instant reveal). Start the fresh game here, backdating
        // the turn start by the client's elapsed-since-reveal so
        // settleClock charges exactly the time since the reveal —
        // never the countdown/creation age in turnStartedAt.
        if (startFreshGame(game)) {
          if (Number.isFinite(b0.clientElapsedMs) && b0.clientElapsedMs > 0) game.turnStartedAt -= b0.clientElapsedMs;
          if (game.turn === 'bot' && game.botType !== 'human') scheduleBotMove(game);
        }
        settleClock(game, b0.clientElapsedMs);
        if (game.turn !== mySide) return sendJson(res, 400, { error: 'Not your turn.' });
        if (game.clocks[mySide] <= 0) {
          // Timed out: skip this side, let the other side keep playing
          // (you cannot win on time). For a bot opponent that means
          // starting its turn; for a real one the turn just flips.
          // BUT if the other clock is out too, there is nobody left to
          // play — the game ends here instead of handing a move to an
          // opponent with no time (v148: both clocks out, one player
          // already dead, so the second timeout must finish it).
          if (game.clocks[oppSide] <= 0) {
            finishIfNeeded(game, user);
          } else if (game.botType === 'human') { game.turn = oppSide; game.turnStartedAt = Date.now(); game.botThinkUntil = null; }
          else startBotTurn(game);
          await saveGameRow(game);
          const out = serializeGame(game, user);
          if (game.status === 'finished') out.stats = gameStatsPayload(game, isOpp);
          return sendJson(res, 200, { ...out, timedOut: true });
        }
        const b = b0;
        const placements = (b.placements || []).map(p => {
          const pl = { row: Number(p.row), col: Number(p.col), letter: String(p.letter || '').toUpperCase() };
          if (Number.isInteger(p.rackIndex) && p.rackIndex >= 0 && p.rackIndex < 6) pl.rackIndex = p.rackIndex;
          return pl;
        });
        const isFirst = boardIsEmpty(game.board);
        const v = validatePlay(game.board, myRack(), placements, game.premiums, isFirst);
        if (!v.valid) return sendJson(res, 400, v);
        // v212 (item 8): the client plays from its own rack order
        // (drag reorder / shuffle), which the server only learns via
        // the /shuffle sync — a reorder whose sync is still in flight
        // (or failed) leaves the server on the old order, and the
        // refill would then land on the wrong slots. The play carries
        // the client's pre-play rack; adopt it (same multiset check
        // as the shuffle endpoint) so the refill lands on the exact
        // slots the player vacated. A mismatched rack is ignored —
        // applyMove's rackIndex validation + indexOf fallback still
        // apply — so an old client (no rack field) behaves as before.
        if (Array.isArray(b.rack) && b.rack.length === 6) {
          const a = [...myRack()].sort().join('');
          const c = [...b.rack].map(String).sort().join('');
          if (a === c) game[mySide === 'human' ? 'humanRack' : 'botRack'] = b.rack.map(String);
        }
        // The exhaustive best-move scan is what made the Play reply slow:
        // the rack sat blank (played slots emptied at the tap, refilled
        // only by the reply) until the scan finished. So the scan now runs
        // AFTER the reply is sent, on a snapshot of the pre-move board and
        // rack, and only patches the move's isOptimal flag on a fresh load
        // (loading after the scan means bot saves made in between are kept).
        // The reply itself carries the refilled rack immediately.
        const preBoard = game.board.map(row => row.slice());
        preBoard.__premiums = game.premiums; // map/slice drops custom props — without this the scan scores with no premiums at all (BAPS 79 vs FAB 19, Dec 4 2026)
        const preRack = myRack().slice();
        const deferredGameId = game.id, deferredUserId = game.userId, deferredScore = v.score, deferredSide = mySide, deferredWord = v.mainWord;
        const runDeferredOptimal = () => setImmediate(async () => {
          try {
            const bestMoves = findMoves(preBoard, preRack, isFirst, false);
            const bestScore = bestMoves.length ? bestMoves[0].score : null;
            const g2 = await loadGameForUser({ id: deferredUserId }, deferredGameId);
            if (!g2 || !g2.moves || !g2.moves[deferredSide] || !g2.moves[deferredSide].length) return;
            const last = g2.moves[deferredSide][g2.moves[deferredSide].length - 1];
            last.isOptimal = (bestScore !== null && deferredScore === bestScore);
            // v273 (Jeff, Dec 9, 2026): the live last-play line shows
            // the optimal tag too — patch the last-move object as
            // well, but ONLY if it still refers to this same move
            // (word + score match): a later move by the same side
            // (out-of-time stretches play move after move) must not
            // inherit this move's flag. The tag then appears on the
            // client's next poll after the scan saves.
            const lastObj = g2[deferredSide === 'human' ? 'lastHuman' : 'lastBot'];
            if (lastObj && lastObj.word === deferredWord && lastObj.points === deferredScore) lastObj.isOptimal = last.isOptimal;
            await saveGameRow(g2);
          } catch (e) { try { console.error('[deferred-optimal] game', deferredGameId, 'side', deferredSide, e && e.message ? e.message : e); } catch {} }
        });
        applyMove(game, mySide, v, null, b0.byoyomiRemaining, b.refillRack);
        if (game.clocks[oppSide] <= 0) {
          // Opponent out of time: no turn for them at all. The turn
          // stays with the mover, their clock keeps running, and they
          // can play move after move instead of waiting out a turn
          // that can never produce a move.
          game.turn = mySide; game.turnStartedAt = Date.now(); game.botThinkUntil = null;
        } else if (game.botType === 'human') {
          game.turn = oppSide; game.turnStartedAt = Date.now(); game.botThinkUntil = null;
        } else {
          startBotTurn(game);
          game.botThinkUntil = playReqStart + (game.botThinkMs || 5000);
        }
        if (game.status === 'active' && game.turn === 'human') {
          applyHumanNoMovePass(game);
          await finishIfNeeded(game, user);
        } else if (game.status === 'active' && game.turn === 'bot' && game.botType === 'human') {
          applyBotNoMovePass(game);
          await finishIfNeeded(game, user);
        }
        await saveGameRow(game);
        const out = serializeGame(game, user);
        if (game.status === 'finished') out.stats = gameStatsPayload(game, isOpp);
        // Reply first, scan after: the response (with the refilled rack) is
        // already handed to the socket before the deferred scan runs, so
        // the scan can no longer hold the rack blank.
        sendJson(res, 200, out);
        runDeferredOptimal();
        return;
      }
      if (req.method === 'POST' && action === 'pass') {
        const passReqStart = Date.now();
        if (game.status !== 'active') return sendJson(res, 400, { error: 'Game is finished.' });
        const bPass = await readBody(req).catch(() => ({}));
        // v286: same instant-reveal race as /play — a first Pass can
        // land before the background /start. Auto-start first,
        // backdated by the client's elapsed-since-reveal.
        if (startFreshGame(game)) {
          if (Number.isFinite(bPass.clientElapsedMs) && bPass.clientElapsedMs > 0) game.turnStartedAt -= bPass.clientElapsedMs;
          if (game.turn === 'bot' && game.botType !== 'human') scheduleBotMove(game);
        }
        settleClock(game, bPass.clientElapsedMs);
        if (game.turn !== mySide) return sendJson(res, 400, { error: 'Not your turn.' });
        // No passing in a one-sided stretch: when either clock is at
        // 0, the player who is out of time cannot pass (they have no
        // turn to give up), and the player still moving cannot pass
        // either — they play on alone until the game ends.
        if (game.clocks[mySide] <= 0) return sendJson(res, 400, { error: 'You are out of time.' });
        if (game.clocks[oppSide] <= 0) return sendJson(res, 400, { error: 'Your opponent is out of time, so you can\'t pass.' });
        game.clocks[mySide] = Math.max(0, game.clocks[mySide] - 30000);
        game.consecutivePasses++;
        game.consecutiveNoMoves = 0;
        game[mySide === 'human' ? 'lastHuman' : 'lastBot'] = { word: null, points: 0, passed: true };
        // v288 (Jeff, Dec 11, 2026): a pass clears the last-word
        // white border (bot games already did; server games kept
        // it). lastBy also moves to the passer — this path never
        // set it, so the last-play line kept showing the previous
        // mover after a manual pass.
        game.lastBy = mySide; game.lastCells = []; game.lastPlacedCells = [];
        // v245 (Jeff, Dec 4, 2026): a manual pass is a review step too —
        // log it like an auto-pass but with no auto/noMoves flags, so the
        // review can tell them apart ("passed -30s", red, board
        // unchanged, Optimal still shown). Logged before the
        // two-pass game-end below, so it survives even then.
        (game.moveLog = game.moveLog || []).push({ side: mySide, passed: true, placements: [], clocks: { human: game.clocks.human, bot: game.clocks.bot } });
        // v211: a manual pass is a move-sequence event too (same stamp
        // as applyMove). A pass can never land while a countdown is
        // live (rejected above when either clock is 0), so this never
        // resets a running countdown.
        game.moveSeq = (game.moveSeq || 0) + 1;
        game.lastMoveSide = mySide;
        if (game.consecutivePasses >= 2) {
          game.botThinkUntil = null;
          const winner = game.scores.human > game.scores.bot ? 'human' : game.scores.bot > game.scores.human ? 'bot' : 'draw';
          await endGame(game, user, 'Final score', winner);
        } else if (game.botType === 'human') {
          game.turn = oppSide; game.turnStartedAt = Date.now(); game.botThinkUntil = null;
        } else {
          startBotTurn(game);
          game.botThinkUntil = passReqStart + (game.botThinkMs || 5000);
          // Bot turn is pending: client shows 5s think, then GET advances it.
        }
        if (game.status === 'active' && game.turn === 'human') {
          applyHumanNoMovePass(game);
          await finishIfNeeded(game, user);
        } else if (game.status === 'active' && game.turn === 'bot' && game.botType === 'human') {
          applyBotNoMovePass(game);
          await finishIfNeeded(game, user);
        }
        await saveGameRow(game);
        const out = serializeGame(game, user);
        if (game.status === 'finished') out.stats = gameStatsPayload(game, isOpp);
        return sendJson(res, 200, out);
      }
      // Presence heartbeat (v123, item 2): the client calls this
      // every 5s while a game is open, so the server knows the player
      // is still there even on their own turn (when no poll runs).
      // It also runs the exit check, so the remaining player ends a
      // gone opponent's game promptly on their own heartbeat.
      if (req.method === 'POST' && action === 'heartbeat') {
        // v240: check self-exit BEFORE the touch below overwrites
        // lastSeen — a heartbeat that fires on return (before the
        // game GET) must not erase the 30s+ absence evidence, or the
        // returning player would escape the forfeit. Serves the
        // finished game at once, like the game endpoint does.
        if (await presenceCheckSelfExit(game, user)) {
          const out = serializeGame(game, user);
          if (game.status === 'finished') out.stats = gameStatsPayload(game, isOpp);
          return sendJson(res, 200, { ...out, selfExited: true });
        }
        presenceTouch(game, user.id);
        if (await presenceCheckExit(game, user)) {
          const out = serializeGame(game, user);
          if (game.status === 'finished') out.stats = gameStatsPayload(game, isOpp);
          return sendJson(res, 200, { ...out, opponentExited: true });
        }
        return sendJson(res, 200, { ok: true, opponentConnected: game.botType === 'human' ? presenceOpponentConnected(game, user) : true });
      }
      // Leave (v123, item 3): out of time + losing only — the client
      // only offers it then. The leaver loses (Elo moves now) and
      // goes home; a real opponent keeps playing the game out solo
      // (applyLeave). A bot game has no one to play out, so Leave is
      // a plain forfeit there.
      if (req.method === 'POST' && action === 'leave') {
        if (game.status !== 'active') return sendJson(res, 400, { error: 'Game is finished.' });
        // The user here is the raw DB row (getUserById), so the name
        // is first_name, not firstName.
        const leaverName = user.first_name || user.username || 'You';
        if (game.botType === 'human') {
          await applyLeave(game, mySide, leaverName);
        } else {
          // v138: a no-move bot game leaving is a free exit, not a
          // loss — the row is deleted so it never shows in history.
          if (isFreeExitGame(game)) {
            await deleteGameRow(game);
            return sendJson(res, 200, { ok: true, freeExit: true });
          }
          await endGame(game, user, 'By forfeit', oppSide);
        }
        const out = serializeGame(game, user);
        if (game.status === 'finished') out.stats = gameStatsPayload(game, isOpp);
        return sendJson(res, 200, out);
      }
      if (req.method === 'POST' && action === 'forfeit') {
        if (game.status !== 'active') return sendJson(res, 400, { error: 'Game is finished.' });
        // v138: bot game, no moves played — a free exit. Delete the
        // row so it never appears in Game History; no Elo move, no
        // elo_history, no stats. Persona/human games never free-exit.
        if (isFreeExitGame(game)) {
          await deleteGameRow(game);
          return sendJson(res, 200, { ok: true, freeExit: true });
        }
        // The forfeiter loses, whoever they are; the other side wins.
        await endGame(game, user, 'By forfeit', oppSide);
        const out = serializeGame(game, user);
        out.stats = gameStatsPayload(game, isOpp);
        return sendJson(res, 200, out);
      }
      // v157 byoyomi: the countdown player's 9s ran out. The client
      // enforces the 9s (it displays the countdown and calls this
      // when it expires); the server validates the clock state so a
      // stray or early call cannot end a game where both clocks are
      // still running. Winner by score — the clocks are end
      // conditions, not a win/loss decider (same as the both-0
      // 'Final score' end). The exact 9s is enforced by the honest
      // client; the server only checks that one clock is at 0 and
      // the other is still running, which is the byoyomi state.
      if (req.method === 'POST' && action === 'time-expired') {
        if (game.status !== 'active') return sendJson(res, 400, { error: 'Game is finished.' });
        settleClock(game);
        const oneAtZero = (game.clocks.human <= 0 && game.clocks.bot > 0) || (game.clocks.bot <= 0 && game.clocks.human > 0);
        const bothAtZero = game.clocks.human <= 0 && game.clocks.bot <= 0;
        // v165: both clocks at 0 is the stuck state Jeff hit — the
        // countdown expired (so the client POSTed here) but the
        // second clock had already run out, so the old code rejected
        // the POST with 400 and the client sat on 0:00 / 0:00 with
        // no countdown and no stat window, waiting on a fetch that
        // never landed. Both clocks at 0 means the game is over
        // regardless of which path noticed it first, so end it here
        // (Final score, same as the GET's both-0 path) and return
        // the finished game — the POST itself becomes the recovery.
        if (bothAtZero) {
          const winnerBoth = game.scores.human > game.scores.bot ? 'human' : game.scores.bot > game.scores.human ? 'bot' : 'draw';
          await endGame(game, user, 'Final score', winnerBoth);
          const outBoth = serializeGame(game, user);
          outBoth.stats = gameStatsPayload(game, isOpp);
          return sendJson(res, 200, outBoth);
        }
        if (!oneAtZero) return sendJson(res, 400, { error: 'Not in byoyomi.' });
        const winner = game.scores.human > game.scores.bot ? 'human' : game.scores.bot > game.scores.human ? 'bot' : 'draw';
        await endGame(game, user, 'Shot clock expired', winner);
        const out = serializeGame(game, user);
        out.stats = gameStatsPayload(game, isOpp);
        return sendJson(res, 200, out);
      }
    }

    res.writeHead(404, { 'Content-Type': 'application/json', ...CORS_HEADERS });
    res.end(JSON.stringify({ error: 'Not found' }));
  } catch (e) {
    console.error(e);
    sendJson(res, 500, { error: 'Server error: ' + e.message });
  }
});
initDb().then(() => {
  server.listen(PORT, () => {
    console.log(`Duello bot-play listening on http://localhost:${PORT}`);
    console.log(`Dictionary: ${WORDS.size} words; definitions bundled: ${Object.keys(DEFS).length}`);
    startPersonaSim();
    startVoidSweep();
    startStreakReminder();
  });
}).catch(e => { console.error('Postgres init failed:', e.message); process.exit(1); });
