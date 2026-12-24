// Player Value Index: daily data update.
// Runs on GitHub Actions every morning (see .github/workflows/daily.yml).
// Reads players.json, fetches football results (football-data.org), eBay asking prices
// (eBay Browse API) and football headlines (BBC, Guardian and Sky Sports feeds),
// then writes data/site.json and data/cards/<player>.json for the website.
// Player photos come from Wikipedia (Wikimedia Commons, free licences). No packages needed: Node 20+.
//
// Secrets (GitHub → Settings → Secrets and variables → Actions):
//   FOOTBALL_DATA_KEY   free key from football-data.org
//   EBAY_CLIENT_ID      eBay developer "App ID (Client ID)", Production keyset
//   EBAY_CLIENT_SECRET  eBay developer "Cert ID (Client Secret)", Production keyset
// Any missing key just skips that part; the rest still updates.

import fs from 'node:fs/promises';

const OUT = 'data/site.json';
const CARDS_DIR = 'data/cards';
const EBAY_PAGES = +(process.env.EBAY_PAGES || 3);  // up to 200 listings per page
const TODAY = process.env.PVI_TODAY || new Date().toISOString().slice(0, 10);
const FD_KEY = process.env.FOOTBALL_DATA_KEY || '';
const EBAY_ID = process.env.EBAY_CLIENT_ID || '';
const EBAY_SECRET = process.env.EBAY_CLIENT_SECRET || '';
const EBAY_CATEGORY = process.env.EBAY_CATEGORY || ''; // optional eBay category id to narrow searches
const FD_GAP = +(process.env.FD_GAP_MS ?? 6500);       // free plan: 10 calls a minute
const FREE_COMPS = ['PL', 'ELC', 'PD', 'SA', 'BL1', 'FL1', 'DED', 'PPL', 'BSA', 'CL', 'EC', 'WC'];
const COMP_NAMES = { PL: 'Premier League', ELC: 'Championship', PD: 'LaLiga', SA: 'Serie A', BL1: 'Bundesliga', FL1: 'Ligue 1', DED: 'Eredivisie', PPL: 'Liga Portugal', BSA: 'Brasileirão', CL: 'Champions League', EC: 'Euros', WC: 'World Cup' };
const FEEDS = [
  ['BBC Sport', 'https://feeds.bbci.co.uk/sport/football/rss.xml'],
  ['The Guardian', 'https://www.theguardian.com/football/rss'],
  ['Sky Sports', 'https://www.skysports.com/rss/12040'],
];
const KEEP_NEWS_DAYS = 45;

const sleep = ms => new Promise(r => setTimeout(r, ms));
const norm = s => String(s ?? '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
const keyOf = name => norm(name).replace(/ /g, '-');
const daysBetween = (a, b) => Math.round((Date.parse(b) - Date.parse(a)) / 864e5);
const median = a => { const b = [...a].sort((x, y) => x - y), n = b.length; return n ? (n % 2 ? b[(n - 1) / 2] : (b[n / 2 - 1] + b[n / 2]) / 2) : null; };
const quant = (a, q) => { const b = [...a].sort((x, y) => x - y); if (!b.length) return null; const i = (b.length - 1) * q, lo = Math.floor(i); return b[lo] + (b[Math.min(lo + 1, b.length - 1)] - b[lo]) * (i - lo); };
const r2 = v => v == null ? null : Math.round(v * 100) / 100;
const log = (...a) => console.log(...a);

async function readJSON(path, fallback) {
  try { return JSON.parse(await fs.readFile(path, 'utf8')); } catch { return fallback; }
}

// ---------------------------------------------------------------- players
async function loadPlayers() {
  const raw = await readJSON('players.json', []);
  const list = Array.isArray(raw) ? raw : raw.players || [];
  const seen = new Set();
  return list.filter(p => p && p.name).map(p => ({ ...p, key: keyOf(p.name) }))
    .filter(p => !seen.has(p.key) && seen.add(p.key));
}

// ---------------------------------------------------------------- football-data.org
let fdLast = 0;
async function fd(path) {
  const wait = fdLast + FD_GAP - Date.now(); if (wait > 0) await sleep(wait);
  for (let attempt = 0; attempt < 3; attempt++) {
    fdLast = Date.now();
    const res = await fetch('https://api.football-data.org/v4' + path, { headers: { 'X-Auth-Token': FD_KEY } });
    const left = res.headers.get('x-requests-available-minute'), reset = +(res.headers.get('x-requestcounter-reset') || 60);
    if (res.status === 429) { log(`  football-data rate limit, waiting ${reset + 2}s`); await sleep((reset + 2) * 1000); continue; }
    if (left !== null && +left <= 0) { log(`  football-data: minute quota used, pausing ${reset + 1}s`); fdLast = Date.now() + (reset + 1) * 1000 - FD_GAP; }
    if (!res.ok) throw new Error(`football-data ${path} → HTTP ${res.status} ${(await res.text()).slice(0, 160)}`);
    return res.json();
  }
  throw new Error(`football-data ${path} → still rate limited`);
}

const STRIP = new Set(['fc', 'cf', 'afc', 'ac', 'sc', 'ssc', 'as', 'sv', 'vfb', 'vfl', 'rc', 'rcd', 'cd', 'ud', 'sd', 'ca', 'club', 'de', 'calcio', 'hotspur', 'and', 'the', '1', '1899', '1904', '1909', '04', '05']);
const ALIAS = { 'man city': 'manchester city', 'man utd': 'manchester united', 'man united': 'manchester united', spurs: 'tottenham', 'psg': 'paris saint germain', 'paris sg': 'paris saint germain', 'inter': 'internazionale milano', 'inter milan': 'internazionale milano', 'barca': 'barcelona', 'bayern': 'bayern munchen', 'bayern munich': 'bayern munchen', 'atletico': 'atletico madrid', 'atleti': 'atletico madrid', 'leverkusen': 'bayer leverkusen', 'dortmund': 'borussia dortmund', 'gladbach': 'borussia monchengladbach', 'wolves': 'wolverhampton wanderers', 'newcastle': 'newcastle united', 'west ham': 'west ham united', 'brighton': 'brighton hove albion', 'leeds': 'leeds united', 'sporting': 'sporting clube de portugal', 'sporting cp': 'sporting clube de portugal', 'porto': 'porto', 'benfica': 'sport lisboa e benfica', 'milan': 'milan', 'ac milan': 'milan', 'roma': 'roma', 'juve': 'juventus' };
const core = s => { let n = norm(s); n = ALIAS[n] || n; return n.split(' ').filter(w => !STRIP.has(w)).join(' '); };

function findTeam(clubName, teams) {
  if (!clubName) return null;
  const c = core(clubName); if (!c) return null;
  let best = null, score = 0;
  for (const t of Object.values(teams)) {
    for (const nm of [t.name, t.short, t.tla]) {
      if (!nm) continue; const k = core(nm);
      let s = 0;
      if (k === c) s = 3;
      else if ((' ' + k + ' ').includes(' ' + c + ' ') || (' ' + c + ' ').includes(' ' + k + ' ')) s = 2;
      if (s > score) { score = s; best = t; }
    }
  }
  return best ? best.id : null;
}

async function updateFootball(db, players) {
  if (!FD_KEY) { db.status.football = { ok: false, at: TODAY, msg: 'No FOOTBALL_DATA_KEY secret set yet.' }; return; }
  const active = players.filter(p => !p.legacy);
  // 1. team list (weekly): which teams exist in each free competition
  if (!db.teamsAt || daysBetween(db.teamsAt, TODAY) >= 7 || active.some(p => !(p.key in db.teamOf))) {
    for (const code of FREE_COMPS) {
      try {
        const r = await fd(`/competitions/${code}/teams`);
        for (const t of r.teams || []) {
          const cur = db.teams[t.id] || { id: t.id, comps: [] };
          Object.assign(cur, { name: t.name, short: t.shortName, tla: t.tla });
          if (!cur.comps.includes(code)) cur.comps.push(code);
          db.teams[t.id] = cur;
        }
        log(`  teams ${code}: ${(r.teams || []).length}`);
      } catch (e) { log('  ' + e.message); }
    }
    db.teamsAt = TODAY;
  }
  // 2. link each player to a team (players.json "team" overrides the club name)
  for (const p of active) {
    const want = p.teamId ? Number(p.teamId) : findTeam(p.team || p.club, db.teams);
    db.teamOf[p.key] = want && db.teams[want] ? want : null;
  }
  const tracked = new Set(Object.values(db.teamOf).filter(Boolean));
  const comps = new Set([...tracked].flatMap(id => db.teams[id]?.comps || []));
  const keepMatch = m => tracked.has(m.homeTeam?.id) || tracked.has(m.awayTeam?.id);
  const store = m => {
    if (m.status !== 'FINISHED' || !keepMatch(m)) return;
    const ft = m.score?.fullTime || {};
    db.matches[m.id] = { id: m.id, d: m.utcDate.slice(0, 10), c: m.competition?.code || '', h: m.homeTeam.id, a: m.awayTeam.id, hs: ft.home, as: ft.away };
    for (const t of [m.homeTeam, m.awayTeam]) if (!db.teams[t.id]) db.teams[t.id] = { id: t.id, name: t.name, short: t.shortName, tla: t.tla, comps: [] };
    else { db.teams[t.id].short ||= t.shortName; }
  };
  // 3. whole-season backfill for competitions we have not loaded yet
  for (const code of comps) {
    if (db.backfilled[code] && daysBetween(db.backfilled[code], TODAY) < 120) continue;
    try { const r = await fd(`/competitions/${code}/matches?status=FINISHED`); (r.matches || []).forEach(store); db.backfilled[code] = TODAY; log(`  backfill ${code}: ${(r.matches || []).length} matches`); }
    catch (e) { log('  ' + e.message); }
  }
  // 4. the last few days, all free competitions in one call
  const from = new Date(Date.parse(TODAY) - 5 * 864e5).toISOString().slice(0, 10);
  try { const r = await fd(`/matches?dateFrom=${from}&dateTo=${TODAY}&status=FINISHED`); (r.matches || []).forEach(store); log(`  recent matches: ${(r.matches || []).length}`); }
  catch (e) { log('  ' + e.message); }
  // 5. season goals and assists, compared with yesterday to credit each new match
  let snapOk = 0;
  for (const code of comps) {
    let r; try { r = await fd(`/competitions/${code}/scorers?limit=500`); } catch (e) { log('  ' + e.message); continue; }
    const list = r.scorers || [], complete = list.length < 500;
    for (const p of active) {
      const tid = db.teamOf[p.key]; if (!tid || !db.teams[tid]?.comps.includes(code)) continue;
      const nm = norm(p.fdName || p.name), parts = nm.split(' ');
      const hit = list.find(s => s.team?.id === tid && (norm(s.player?.name) === nm || parts.every(w => norm(s.player?.name).split(' ').includes(w))))
        || list.find(s => s.team?.id === tid && parts.length > 1 && norm(s.player?.name).endsWith(' ' + parts[parts.length - 1]) && norm(s.player?.name)[0] === nm[0]);
      const snaps = (db.snaps[p.key] ||= {})[code] ||= [];
      const prev = snaps[snaps.length - 1];
      let now = hit ? { d: TODAY, g: hit.goals || 0, a: hit.assists || 0, apps: hit.playedMatches || 0 } : (complete ? { d: TODAY, g: 0, a: 0, apps: null } : null);
      if (!now) continue;
      if (prev && prev.d === TODAY) { snaps[snaps.length - 1] = now; continue; }
      if (prev) creditMatches(db, p.key, tid, code, prev, now);
      snaps.push(now); if (snaps.length > 400) snaps.splice(0, snaps.length - 400);
      snapOk++;
    }
  }
  db.status.football = { ok: true, at: TODAY, msg: `${tracked.size} teams linked, ${Object.keys(db.matches).length} matches stored, ${snapOk} goal snapshots today.` };
}

function creditMatches(db, pkey, tid, code, prev, now) {
  const dg = now.g - prev.g, da = now.a - prev.a, dap = now.apps != null && prev.apps != null ? now.apps - prev.apps : null;
  if (prev.apps == null && dg + da > 3) return; // first sighting after a 'zero' guess: too big to be one match, treat as a new baseline
  const cands = Object.values(db.matches).filter(m => m.c === code && (m.h === tid || m.a === tid) && m.d >= prev.d && m.d < now.d).sort((a, b) => a.d.localeCompare(b.d));
  const perf = db.perf[pkey] ||= {};
  if (!cands.length) return;
  cands.forEach((m, i) => {
    const e = perf[m.id] ||= { g: 0, a: 0 };
    if (i === cands.length - 1) { e.g += Math.max(0, dg); e.a += Math.max(0, da); }
    if (dap != null) e.app = i >= cands.length - dap;
    if (cands.length > 1) e.approx = true;
  });
}

// ---------------------------------------------------------------- eBay (asking prices)
// Card set names. Brand + product line + competition, e.g. "Topps Chrome UCC".
const PRODUCTS = [
  ['museum collection', 'Museum Collection'], ['museum', 'Museum Collection'], ['chrome sapphire', 'Chrome Sapphire'], ['cosmic chrome', 'Cosmic Chrome'],
  ['stadium club chrome', 'Stadium Club Chrome'], ['stadium club', 'Stadium Club'], ['merlin', 'Merlin'], ['finest', 'Finest'],
  ['inception', 'Inception'], ['dynasty', 'Dynasty'], ['tier one', 'Tier One'], ['deco', 'Deco'], ['focus', 'Focus'], ['carnaval', 'Carnaval'],
  ['simplicidad', 'Simplicidad'], ['pristine', 'Pristine'], ['knockout', 'Knockout'], ['heritage', 'Heritage'], ['showtime', 'Showtime'],
  ['superstars', 'Superstars'], ['match attax', 'Match Attax'], ['chrome', 'Chrome'], ['flagship', 'Flagship'], ['sapphire', 'Sapphire'], ['gold', 'Gold'], ['now', 'Now'],
  ['national treasures', 'National Treasures'], ['immaculate', 'Immaculate'], ['flawless', 'Flawless'], ['eminence', 'Eminence'], ['noir', 'Noir'],
  ['prizm', 'Prizm'], ['select', 'Select'], ['mosaic', 'Mosaic'], ['obsidian', 'Obsidian'], ['donruss', 'Donruss'], ['chronicles', 'Chronicles'],
  ['icons', 'Icons'], ['megacracks', 'Megacracks'], ['adrenalyn', 'Adrenalyn XL'], ['score', 'Score'], ['instant', 'Instant'], ['impeccable', 'Impeccable'],
];
const PANINI_ONLY = new Set(['National Treasures', 'Immaculate', 'Flawless', 'Eminence', 'Noir', 'Prizm', 'Select', 'Mosaic', 'Obsidian', 'Donruss', 'Chronicles', 'Megacracks', 'Adrenalyn XL', 'Score', 'Instant', 'Impeccable']);
const NEEDS_BRAND = new Set(['Icons', 'Gold', 'Now', 'Score', 'Select', 'Instant', 'Focus', 'Heritage', 'Flagship', 'Sapphire', 'Superstars', 'Showtime', 'Knockout', 'Deco']); // common words: only count straight after the brand, e.g. "topps gold"
const COMPS = [[/\b(ucc|uefa|club competitions?|champions league|ucl)\b/, 'UCC'], [/\b(premier league|epl)\b/, 'Premier League'], [/\bbundesliga\b/, 'Bundesliga'],
  [/\bla ?liga\b/, 'LaLiga'], [/\bmls\b/, 'MLS'], [/\bworld cup\b/, 'World Cup'], [/\beuros?\b|\beuro 20\d\d\b/, 'Euro'], [/\bserie a\b/, 'Serie A']];
const has = (t, w) => (' ' + t + ' ').includes(' ' + w + ' ');
export function cardFamily(title) {
  const t = norm(title);
  let brand = has(t, 'topps') ? 'Topps' : has(t, 'panini') ? 'Panini' : has(t, 'futera') ? 'Futera' : has(t, 'upper deck') ? 'Upper Deck' : (has(t, 'club legacyz') || has(t, 'legacyz') || has(t, 'club legacy')) ? 'Club Legacyz' : null;
  const prod = PRODUCTS.find(([w, nm]) => NEEDS_BRAND.has(nm) ? !!brand && has(t, brand.toLowerCase() + ' ' + w) : has(t, w))?.[1] || null;
  if (prod && (!brand || (brand === 'Topps' && PANINI_ONLY.has(prod)) || (brand === 'Panini' && !PANINI_ONLY.has(prod) && prod !== 'Icons'))) brand = PANINI_ONLY.has(prod) ? 'Panini' : 'Topps';
  const comp = COMPS.find(([re]) => re.test(t))?.[1] || null;
  if (!brand) return 'Other cards';
  if (prod) return [brand, prod, comp && !(prod === 'Match Attax' && comp === 'UCC') ? comp : null].filter(Boolean).join(' ');
  if (comp && brand === 'Topps') return `Topps ${comp} (base set)`;
  return `${brand} (set not named in listing)`;
}
const PARS = ['framed', 'aquamarine', 'yellow', 'white', 'bronze', 'rose gold', 'superfractor', 'speckled', 'sparkle', 'lava', 'holo', 'x-fractor', 'refractor', 'raywave', 'speckle', 'shimmer', 'mojo', 'wave', 'sapphire', 'gold', 'silver', 'black', 'red', 'blue', 'green', 'orange', 'purple', 'pink', 'aqua', 'auto', 'autograph'];
const cap = s => s.replace(/\b\w/g, c => c.toUpperCase());
function seasonOf(t) {
  let m = t.match(/\b((?:19|20)\d{2})\s?[-\/]\s?(\d{2}|\d{4})\b/); if (m) { const b = m[2].slice(-2); if ((+b - +m[1].slice(-2) + 100) % 100 === 1) return m[1] + '-' + b; }
  m = t.match(/(?:^|[^\d\/])(\d{2})\s?[-\/]\s?(\d{2})(?![\d\/])/); if (m && (+m[2] - +m[1] + 100) % 100 === 1 && +m[1] >= 10 && +m[1] <= 40) return '20' + m[1] + '-' + m[2];
  m = t.match(/\b((?:19|20)\d{2})\b/); return m ? m[1] : null;
}
export function serialOf(t) {
  let ser = null;
  for (const m of String(t).matchAll(/(\d{0,4})(\s?)\/\s?(\d{1,4})\b/g)) {
    let a = m[1]; const b = m[3];
    if (a && m[2] && +a > +b) a = '';                              // "#45 /10" → /10
    if (a.length === 4 && /^(19|20)/.test(a)) continue;           // 2025/26
    if (a.length === 2 && b.length === 2 && (+b - +a + 100) % 100 === 1) continue; // 25/26
    if (b.length === 4 && /^(19|20)/.test(b)) continue;
    if (a && +a > +b) continue;
    if (+b < 1 || +b > 2025) continue;
    ser = b;
  }
  return ser;
}
// Numbering group used for the set breakdown: "/25", "1/1", "Unnumbered", plus " auto" for autographs.
export const isRookie = t => /\b(rc|rookie|rookies|1st card|first card)\b/i.test(String(t));
export function cardTier(title) {
  const ser = serialOf(title), auto = /\b(auto|autos|autograph|autographed|on[- ]card auto)\b/i.test(title);
  return (ser ? (ser === '1' ? '1/1' : '/' + ser) : 'Unnumbered' + (isRookie(title) ? ' RC' : '')) + (auto ? ' auto' : ''); // unnumbered rookies get their own line
}
export function cardLabel(title) {
  const t = ' ' + norm(title) + ' ';
  const yr = seasonOf(title), fam = cardFamily(title), set = /^(Other|.*\()/.test(fam) ? null : fam;
  const num = (title.match(/#\s?([A-Za-z0-9-]{1,8})/) || [])[1], ser = serialOf(title);
  const pars = [...new Set(PARS.filter(x => !(set || '').toLowerCase().includes(x) && new RegExp('\\b' + x.replace('-', '\\-') + '\\b').test(t)).map(x => x === 'autograph' ? 'auto' : x))];
  const g = title.match(/\b(PSA|BGS|CGC|SGC)\s?(10|9\.5|9|8\.5|8|7\.5|7|6|5|4)\b/i);
  const parts = [yr, set, num && '#' + num.toUpperCase(), pars.length && cap(pars.join(' ')), ser && (ser === '1' ? '1/1' : '/' + ser)].filter(Boolean);
  return (parts.length ? parts.join(' ') : 'Unnamed card') + ' ' + (g ? g[1].toUpperCase() + ' ' + g[2] : 'Raw');
}
const CARDISH = /\b(topps|panini|futera|upper deck|legacyz|donruss|prizm|select|chrome|merlin|museum|immaculate|finest|refractor|auto|autograph|rookie|rc|psa|bgs|cgc|sgc|card|cards|match attax|megacracks|noir|mosaic|obsidian)\b|\/\s?\d{1,4}\b/i;
const JUNK = /\b(lots?|bundle|job lot|joblot|set of|complete set|team set|base set|full set|packs?|box|boxes|blaster|hobby box|mega box|sealed|tin|binder|album|stickers?|shirt|jersey|boots?|signed photo|photo|poster|print|ball|reprint|custom|proxy|digital|nft|collection of|choose|pick your|you pick|select your|multi[- ]?listing|mystery|break|case)\b|\b\d+\s?x\b|\bx\s?\d+\b|\b\d+\s+cards\b/i;

export function cleanListing(title, player) {
  const n = norm(title), parts = norm(player.ebayMust || player.name).split(' ').filter(w => w.length > 1);
  if (!parts.every(w => (' ' + n + ' ').includes(' ' + w + ' '))) return false;
  if (!CARDISH.test(title) || JUNK.test(title)) return false;
  return true;
}

let ebayToken = null;
async function ebayAuth() {
  const res = await fetch('https://api.ebay.com/identity/v1/oauth2/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Authorization: 'Basic ' + Buffer.from(`${EBAY_ID}:${EBAY_SECRET}`).toString('base64') },
    body: 'grant_type=client_credentials&scope=' + encodeURIComponent('https://api.ebay.com/oauth/api_scope'),
  });
  if (!res.ok) throw new Error(`eBay sign-in failed: HTTP ${res.status} ${(await res.text()).slice(0, 160)}`);
  ebayToken = (await res.json()).access_token;
}
async function ebaySearch(q, offset = 0) {
  const u = new URL('https://api.ebay.com/buy/browse/v1/item_summary/search');
  u.searchParams.set('q', q); u.searchParams.set('limit', '200'); if (offset) u.searchParams.set('offset', String(offset));
  u.searchParams.set('filter', 'buyingOptions:{FIXED_PRICE},priceCurrency:GBP');
  if (EBAY_CATEGORY) u.searchParams.set('category_ids', EBAY_CATEGORY);
  const res = await fetch(u, { headers: { Authorization: 'Bearer ' + ebayToken, 'X-EBAY-C-MARKETPLACE-ID': 'EBAY_GB', 'Accept-Language': 'en-GB' } });
  if (!res.ok) throw new Error(`eBay search "${q}": HTTP ${res.status} ${(await res.text()).slice(0, 160)}`);
  const j = await res.json();
  return { items: j.itemSummaries || [], total: j.total || 0 };
}
const imgOf = it => { const s = it.image?.imageUrl || it.thumbnailImages?.[0]?.imageUrl || ''; return /^https:\/\//.test(s) ? s.replace(/\/s-l\d+\./, '/s-l500.') : ''; };
const KEEP_ITEM_DAYS = 120, KEEP_DAY_DAYS = 400, DEAL_CUT = 0.25; // a deal = 25%+ below the day's average for the same set and numbering

// A "deal" must be a numbered card (unnumbered cards mix base, inserts and parallels, so their spread is normal),
// 25%+ below the median of at least 3 OTHER listings with the same set, numbering, autograph and grade (Raw / PSA 10 …).
const gradeOf = c => (String(c).match(/\b(?:PSA|BGS|CGC|SGC) [\d.]+$|Raw$/) || ['Raw'])[0];
export function findDeals(rows) {
  const groups = new Map();
  for (const r of rows) { if (/^(Unnumbered|1\/1)/.test(r.n)) continue; /* 1/1s are each unique */ const k = r.f + '|' + r.n + '|' + gradeOf(r.c); if (!groups.has(k)) groups.set(k, []); groups.get(k).push(r); }
  const out = [];
  for (const g of groups.values()) {
    if (g.length < 4) continue;
    for (const r of g) { const others = g.filter(x => x !== r).map(x => x.p), med = median(others); if (r.p <= med * (1 - DEAL_CUT)) out.push({ r, med: r2(med), cnt: others.length, off: Math.round((1 - r.p / med) * 100) }); }
  }
  return out;
}
async function updateEbay(db, players) {
  if (!EBAY_ID || !EBAY_SECRET) { db.status.ebay = { ok: false, at: TODAY, msg: 'No EBAY_CLIENT_ID / EBAY_CLIENT_SECRET secrets set yet.' }; return; }
  try { await ebayAuth(); } catch (e) { db.status.ebay = { ok: false, at: TODAY, msg: e.message }; log('  ' + e.message); return; }
  await fs.mkdir(CARDS_DIR, { recursive: true });
  if (db.famVer !== 2) { for (const e of Object.values(db.ebay)) e.fams = {}; db.famVer = 2; } // set names changed: start set history afresh
  const itemCut = new Date(Date.parse(TODAY) - KEEP_ITEM_DAYS * 864e5).toISOString().slice(0, 10);
  const dayCut = new Date(Date.parse(TODAY) - KEEP_DAY_DAYS * 864e5).toISOString().slice(0, 10);
  let ok = 0, fail = 0; const deals = [];
  for (const p of players) {
    const items = [];
    try {
      for (let page = 0; page < EBAY_PAGES; page++) {
        const r = await ebaySearch(p.ebay || p.name, page * 200); items.push(...r.items);
        if (r.items.length < 200 || (page + 1) * 200 >= r.total) break;
        await sleep(250);
      }
    } catch (e) { if (!items.length) { fail++; log('  ' + e.message); continue; } }
    const rows = [], seenIds = new Set();
    for (const it of items) {
      const price = parseFloat(it.price?.value); if (!(price > 0.5) || it.price?.currency !== 'GBP') continue;
      const id = String(it.legacyItemId || it.itemId || it.itemWebUrl || ''); if (!id || seenIds.has(id)) continue; seenIds.add(id);
      if (!cleanListing(it.title || '', p)) continue;
      rows.push({ id, t: it.title, p: r2(price), u: it.itemWebUrl, i: imgOf(it), c: cardLabel(it.title), f: cardFamily(it.title), n: cardTier(it.title) });
    }
    // summary for the site (small)
    const e = db.ebay[p.key] ||= { hist: [], fams: {} }; delete e.live;
    const prices = rows.map(r => r.p);
    e.hist = e.hist.filter(h => h.d !== TODAY); if (rows.length) e.hist.push({ d: TODAY, n: rows.length, med: r2(median(prices)), lo: r2(quant(prices, .1)), hi: r2(quant(prices, .9)) });
    const fam = new Map(); rows.forEach(r => { if (!fam.has(r.f)) fam.set(r.f, []); fam.get(r.f).push(r.p); });
    for (const [f, ps] of fam) { const arr = (e.fams[f] ||= []).filter(h => h.d !== TODAY); arr.push({ d: TODAY, n: ps.length, med: r2(median(ps)) }); e.fams[f] = arr; }
    e.at = TODAY;
    // detail file per player: every listing seen (with picture) and daily set × numbering averages
    const path = `${CARDS_DIR}/${p.key}.json`, cf = await readJSON(path, null) || { items: {}, days: {} };
    for (const r of rows) {
      const old = cf.items[r.id];
      if (old) { old.b = TODAY; old.t = r.t; old.f = r.f; old.n = r.n; old.c = r.c; if (r.i) old.i = r.i; if (old.h.at(-1)[1] !== r.p) old.h.push([TODAY, r.p]); }
      else cf.items[r.id] = { t: r.t, c: r.c, f: r.f, n: r.n, u: r.u, i: r.i, a: TODAY, b: TODAY, h: [[TODAY, r.p]] };
    }
    for (const [id, it] of Object.entries(cf.items)) if (it.b < itemCut) delete cf.items[id];
    const day = {};
    for (const r of rows) ((day[r.f] ||= {})[r.n] ||= []).push(r.p);
    for (const f of Object.keys(day)) for (const n of Object.keys(day[f])) { const ps = day[f][n]; day[f][n] = [r2(median(ps)), ps.length]; }
    cf.days[TODAY] = day;
    // deals: numbered cards only, compared with the other listings of the same set, numbering and grade
    for (const d of findDeals(rows)) deals.push({ k: p.key, name: p.name, id: d.r.id, c: d.r.c, t: d.r.t, rc: isRookie(d.r.t), f: d.r.f, n: d.r.n, p: d.r.p, med: d.med, cnt: d.cnt, off: d.off, u: d.r.u, i: d.r.i, new: !cf.items[d.r.id] || cf.items[d.r.id].a === TODAY });
    for (const d of Object.keys(cf.days)) if (d < dayCut) delete cf.days[d];
    cf.at = TODAY;
    await fs.writeFile(path, JSON.stringify(cf));
    ok++;
    await sleep(250);
  }
  db.deals = { d: TODAY, list: deals.sort((a, b) => b.off - a.off).slice(0, 60) };
  db.status.ebay = { ok: fail === 0, at: TODAY, msg: `${ok} players priced${fail ? `, ${fail} searches failed` : ''}, ${deals.length} possible deals.` };
}

// ---------------------------------------------------------------- player photos (Wikipedia / Wikimedia Commons)
async function wiki(params) {
  const u = new URL('https://en.wikipedia.org/w/api.php');
  for (const [k, v] of Object.entries({ action: 'query', format: 'json', formatversion: '2', redirects: '1', prop: 'pageimages|description', piprop: 'thumbnail', pithumbsize: '400', ...params })) u.searchParams.set(k, v);
  const res = await fetch(u, { headers: { 'User-Agent': 'PlayerValueIndex/1.0 (personal, non-commercial; github.com)' } });
  if (!res.ok) throw new Error('Wikipedia HTTP ' + res.status);
  return (await res.json()).query?.pages || [];
}
const footy = pg => /football|soccer/i.test(pg.description || '') && pg.thumbnail?.source;
// Wikimedia Commons search: for current players, look for a photo taken at their club (the file name or caption mentions the club),
// preferring head-and-shoulders (portrait-shaped) and recent pictures. Falls back to the Wikipedia article photo.
async function commons(search) {
  const u = new URL('https://commons.wikimedia.org/w/api.php');
  for (const [k, v] of Object.entries({ action: 'query', format: 'json', formatversion: '2', generator: 'search', gsrnamespace: '6', gsrlimit: '20', gsrsearch: search,
    prop: 'imageinfo', iiprop: 'url|size|mime', iiurlwidth: '500' })) u.searchParams.set(k, v);
  const res = await fetch(u, { headers: { 'User-Agent': 'PlayerValueIndex/1.0 (personal, non-commercial; github.com)' } });
  if (!res.ok) throw new Error('Commons HTTP ' + res.status);
  return (await res.json()).query?.pages || [];
}
const clubCore = c => norm(c || '').split(' ').filter(w => w.length > 2 && !STRIP.has(w)).join(' ');
async function clubPhoto(p) {
  const club = clubCore(p.club); if (!club) return null;
  const sur = norm(p.name).split(' ').filter(w => w.length > 2), yearNow = +TODAY.slice(0, 4);
  const pages = await commons(`${p.name} ${club} filetype:bitmap`);
  const scored = pages.map(pg => {
    const ii = pg.imageinfo?.[0], t = norm(pg.title.replace(/^File:/, '').replace(/\.\w+$/, ''));
    if (!ii || !/jpe?g|png|webp/.test(ii.mime || '') || !ii.thumburl || ii.width < 250) return null;
    if (!sur.every(w => (' ' + t + ' ').includes(' ' + w + ' ')) && !(' ' + t + ' ').includes(' ' + sur.at(-1) + ' ')) return null;
    const shape = ii.height / ii.width, yr = Math.max(0, ...(t.match(/\b(19|20)\d{2}\b/g) || []).map(Number));
    let sc = 100 - (pg.index || 0) * 3;
    if (club.split(' ').some(w => (' ' + t + ' ').includes(' ' + w + ' '))) sc += 40;      // club named in the file name
    if (/\b(national|selecao|seleccion|nationalmannschaft|equipe de france|england|euro|world cup|nations league|copa america|afcon|qualifier)\b/.test(t)) sc -= 60; // international duty
    if (shape >= 1.1) sc += 30; else if (shape >= 0.9) sc += 10; else sc -= 15;            // portraits crop best in a circle
    if (yr) sc += Math.max(-30, (yr - (yearNow - 1)) * 8);                                  // newer is better
    return { src: ii.thumburl, page: ii.descriptionurl || 'https://commons.wikimedia.org/wiki/' + encodeURIComponent(pg.title), sc };
  }).filter(x => x && x.sc > 60).sort((a, b) => b.sc - a.sc);
  return scored[0] || null;
}
const PHOTO_VER = 2;
async function updatePhotos(db, players) {
  db.photos ||= {}; let found = 0, tried = 0, clubN = 0, errs = 0;
  for (const p of players) {
    if (p.photo) { db.photos[p.key] = { src: p.photo, at: TODAY, own: true }; continue; }
    const q = [p.wiki || p.name, p.club || ''].join('|'), old = db.photos[p.key];
    if (old && !old.own && old.v === PHOTO_VER && old.q === q && daysBetween(old.at, TODAY) < (old.src ? 30 : 7)) continue;
    tried++;
    let hit = null;
    try {
      if (!p.legacy && !p.wiki) { hit = await clubPhoto(p); if (hit) { hit.club = true; clubN++; } await sleep(300); }
      if (!hit) {
        let pg = (await wiki({ titles: p.wiki || p.name })).find(footy);
        if (!pg && !p.wiki) { await sleep(300); pg = (await wiki({ generator: 'search', gsrsearch: `${p.name} footballer`, gsrlimit: '5' })).sort((a, b) => (a.index || 0) - (b.index || 0)).find(footy); }
        if (pg) hit = { src: pg.thumbnail.source, page: 'https://en.wikipedia.org/wiki/' + encodeURIComponent(pg.title.replace(/ /g, '_')) };
      }
    } catch (e) { errs++; log('  photo ' + p.name + ': ' + e.message); await sleep(2000); continue; }
    db.photos[p.key] = hit ? { src: hit.src, page: hit.page, club: !!hit.club, at: TODAY, q, v: PHOTO_VER } : { src: null, at: TODAY, q, v: PHOTO_VER };
    if (hit) found++;
    await sleep(300);
  }
  const have = players.filter(p => db.photos[p.key]?.src).length, miss = players.filter(p => !db.photos[p.key]?.src).map(p => p.name);
  db.status.photos = { ok: errs === 0, at: TODAY, msg: `${have} of ${players.length} players have a photo${tried ? ` (looked up ${tried} today: ${found} found, ${clubN} in club kit${errs ? `, ${errs} lookups failed and will retry` : ''})` : ''}.${miss.length ? ` No photo yet: ${miss.slice(0, 12).join(', ')}${miss.length > 12 ? ` and ${miss.length - 12} more` : ''}. Add "photo" or "wiki" for them in players.json.` : ''}` };
}

// ---------------------------------------------------------------- headlines (RSS)
const decode = s => String(s || '').replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1').replace(/<[^>]+>/g, ' ')
  .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(+n)).replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
  .replace(/&quot;/g, '"').replace(/&apos;|&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/\s+/g, ' ').trim();
const tagOf = s => {
  const t = s.toLowerCase();
  if (/\b(injur|hamstring|knee|ankle|ruled out|sidelined|surgery|fitness|scan|knock|strain|comeback|nears return|return to training)\w*/.test(t)) return 'Injury';
  if (/\b(transfer|loan|sign(s|ed|ing)?|bid|deal|move|target|swoop|fee|release clause)\b/.test(t)) return 'Transfer';
  if (/\b(contract|extension|renew|new deal)\b/.test(t)) return 'Contract';
  if (/\b(scores?|goal|brace|hat-?trick|assist|stars?|rating|player of|award|record)\b/.test(t)) return 'Form';
  return 'Other';
};
export function parseFeed(xml, source) {
  const out = [];
  for (const m of String(xml).matchAll(/<item[\s>][\s\S]*?<\/item>/g)) {
    const blk = m[0], get = tag => { const r = blk.match(new RegExp(`<${tag}[^>]*>([\\s\\S]*?)<\\/${tag}>`)); return r ? decode(r[1]) : ''; };
    const title = get('title'), link = get('link') || get('guid'), pub = get('pubDate') || get('dc:date');
    if (!title || !/^https:\/\//.test(link)) continue;
    const d = isNaN(Date.parse(pub)) ? TODAY : new Date(pub).toISOString().slice(0, 10);
    out.push({ t: title, s: get('description').slice(0, 300), u: link.split('?')[0], src: source, d });
  }
  return out;
}
export function matchNews(item, players) {
  const hay = ' ' + norm(item.t + ' ' + item.s) + ' ';
  const lastCount = new Map(); players.forEach(p => { const l = norm(p.name).split(' ').pop(); lastCount.set(l, (lastCount.get(l) || 0) + 1); });
  return players.filter(p => {
    const full = norm(p.name); if (hay.includes(' ' + full + ' ')) return true;
    for (const a of p.aliases || []) if (hay.includes(' ' + norm(a) + ' ')) return true;
    const last = full.split(' ').pop();
    if (last.length < 4 || lastCount.get(last) > 1 || !p.club) return false;
    const clubWords = core(p.club).split(' ').filter(w => w.length > 3);
    return hay.includes(' ' + last + ' ') && clubWords.some(w => hay.includes(' ' + w + ' '));
  }).map(p => p.key);
}
async function updateNews(db, players) {
  const items = []; let ok = 0;
  for (const [src, url] of FEEDS) {
    try {
      const res = await fetch(url, { headers: { 'User-Agent': 'PlayerValueIndex/1.0 (personal, non-commercial)' } });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      items.push(...parseFeed(await res.text(), src)); ok++;
    } catch (e) { log(`  feed ${src}: ${e.message}`); }
  }
  const have = new Set(db.news.map(n => n.u)), seenT = new Set(db.news.map(n => norm(n.t))); let added = 0;
  for (const it of items) {
    if (have.has(it.u) || seenT.has(norm(it.t))) continue;
    const ks = matchNews(it, players); if (!ks.length) continue;
    db.news.push({ t: it.t, s: it.s, u: it.u, src: it.src, d: it.d, players: ks, tag: tagOf(it.t + ' ' + it.s), added: TODAY });
    have.add(it.u); seenT.add(norm(it.t)); added++;
  }
  const cutoff = new Date(Date.parse(TODAY) - KEEP_NEWS_DAYS * 864e5).toISOString().slice(0, 10);
  db.news = db.news.filter(n => n.d >= cutoff).sort((a, b) => b.d.localeCompare(a.d)).slice(0, 400);
  db.status.news = { ok: ok > 0, at: TODAY, msg: `${ok}/${FEEDS.length} feeds read, ${added} new stories about your players.` };
}

// ---------------------------------------------------------------- Discord daily post (optional)
const DISCORD = process.env.DISCORD_WEBHOOK || '';
const SITE = process.env.SITE_URL || (process.env.GITHUB_REPOSITORY ? `https://${process.env.GITHUB_REPOSITORY.split('/')[0].toLowerCase()}.github.io/${process.env.GITHUB_REPOSITORY.split('/')[1]}/` : '');
const gbp = v => v == null ? '—' : '£' + (v >= 1000 ? (v / 1000).toFixed(1).replace(/\.0$/, '') + 'k' : Math.round(v));
function change(hist, days) {
  if (!hist?.length || hist.length < 2) return null;
  const last = hist.at(-1), cut = new Date(Date.parse(last.d) - days * 864e5).toISOString().slice(0, 10);
  const then = [...hist].reverse().find(h => h.d <= cut) || hist.find(h => h.d >= cut && h !== last);
  return then && then.med ? (last.med / then.med - 1) * 100 : null;
}
export function discordText(db, players) {
  const L = [], nm = Object.fromEntries(players.map(p => [p.key, p.name]));
  const date = new Date(TODAY + 'T12:00:00Z').toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' });
  L.push(`**Player Value Index · ${date}**`);
  const mv = players.map(p => ({ p, c: change(db.ebay[p.key]?.hist, 7), now: db.ebay[p.key]?.hist?.at(-1)?.med })).filter(x => x.c != null && Math.abs(x.c) >= 0.5);
  const up = mv.filter(x => x.c > 0).sort((a, b) => b.c - a.c).slice(0, 3), dn = mv.filter(x => x.c < 0).sort((a, b) => a.c - b.c).slice(0, 3);
  const fmtm = x => `${x.p.name} ${x.c > 0 ? '+' : '−'}${Math.abs(x.c).toFixed(1)}% (${gbp(x.now)})`;
  if (up.length) L.push('📈 **Risers, 7 days:** ' + up.map(fmtm).join(' · '));
  if (dn.length) L.push('📉 **Fallers, 7 days:** ' + dn.map(fmtm).join(' · '));
  const deals = (db.deals?.d === TODAY ? db.deals.list : []).filter(d => d.new).slice(0, 5);
  if (deals.length) { L.push('💸 **New possible deals** (numbered cards 25%+ below others with the same set, numbering and grade):'); deals.forEach(d => L.push(`• ${d.name}: ${d.rc ? '[RC] ' : ''}${d.c.replace(/ Raw$/, '')} for ${gbp(d.p)}, ${d.off}% below ${gbp(d.med)} <${d.u}>`)); }
  const fresh = (db.news || []).filter(n => n.added === TODAY).slice(0, 3);
  if (fresh.length) { L.push('📰 **Headlines:**'); fresh.forEach(n => L.push(`• ${n.players.map(k => nm[k]).filter(Boolean).join(', ')}: ${n.t} <${n.u}>`)); }
  const games = Object.entries(db.perf || {}).flatMap(([k, pm]) => Object.entries(pm).map(([id, e]) => ({ k, e, m: db.matches[id] }))).filter(x => x.m && daysBetween(x.m.d, TODAY) <= 1 && (x.e.g || x.e.a));
  if (games.length) L.push('⚽ **Yesterday:** ' + games.slice(0, 6).map(x => `${nm[x.k]} ${[x.e.g && `${x.e.g}G`, x.e.a && `${x.e.a}A`].filter(Boolean).join(' ')}`).join(' · '));
  if (L.length === 1) L.push('Quiet day: no big moves, deals or headlines.');
  if (SITE) L.push(`<${SITE}>`);
  let out = ''; for (const l of L) { if ((out + l).length > 1900) break; out += l + '\n'; }
  return out.trim();
}
async function postDiscord(db, players) {
  if (!DISCORD) { db.status.discord = { ok: true, at: TODAY, msg: 'Not set up (optional): add a DISCORD_WEBHOOK secret to get a daily post.' }; return; }
  if (db.posted === TODAY) return; // once a day, even if the update runs again
  const res = await fetch(DISCORD, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: 'Player Value Index', content: discordText(db, players), allowed_mentions: { parse: [] } }) });
  if (!res.ok) throw new Error(`Discord HTTP ${res.status} ${(await res.text()).slice(0, 120)}`);
  db.posted = TODAY; db.status.discord = { ok: true, at: TODAY, msg: 'Daily summary posted to Discord.' };
}

// ---------------------------------------------------------------- main
async function main() {
  const players = await loadPlayers();
  await fs.mkdir('data', { recursive: true });
  const seed = await readJSON('seed.json', null);
  await fs.rm('data/sold.json', { force: true }); // hand-logged sales are no longer used: only eBay API data
  const db = await readJSON(OUT, null) || { news: seed?.news || [] };
  for (const k of ['teams', 'teamOf', 'matches', 'backfilled', 'snaps', 'perf', 'ebay', 'status']) db[k] ||= {};
  db.news ||= [];
  log(`Player Value Index update for ${TODAY}: ${players.length} players`);
  const step = async (name, fn) => { log(name); try { await fn(); } catch (e) { log('  failed: ' + e.message); db.status[name] = { ok: false, at: TODAY, msg: e.message }; } };
  if (!process.env.SKIP_FOOTBALL) await step('football', () => updateFootball(db, players));
  if (!process.env.SKIP_EBAY) await step('ebay', () => updateEbay(db, players));
  if (!process.env.SKIP_NEWS) await step('news', () => updateNews(db, players));
  if (!process.env.SKIP_PHOTOS) await step('photos', () => updatePhotos(db, players));
  await step('discord', () => postDiscord(db, players));
  // forget data for players removed from players.json
  const keys = new Set(players.map(p => p.key));
  for (const k of ['teamOf', 'snaps', 'perf', 'ebay', 'photos']) for (const pk of Object.keys(db[k] || {})) if (!keys.has(pk)) delete db[k][pk];
  try { for (const f of await fs.readdir(CARDS_DIR)) if (f.endsWith('.json') && !keys.has(f.slice(0, -5))) await fs.unlink(`${CARDS_DIR}/${f}`); } catch {}
  // keep only matches that still involve a tracked team
  const tracked = new Set(Object.values(db.teamOf).filter(Boolean));
  for (const [id, m] of Object.entries(db.matches)) if (!tracked.has(m.h) && !tracked.has(m.a)) delete db.matches[id];
  db.updated = TODAY; db.compNames = COMP_NAMES;
  await fs.mkdir('data', { recursive: true });
  await fs.writeFile(OUT, JSON.stringify(db));
  log(`Wrote ${OUT} (${(JSON.stringify(db).length / 1024).toFixed(0)} KB)`);
}

if (import.meta.url === `file://${process.argv[1]}`) main().catch(e => { console.error(e); process.exit(1); });
