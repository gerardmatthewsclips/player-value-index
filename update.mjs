// Player Value Index: daily data update.
// Runs on GitHub Actions every morning (see .github/workflows/daily.yml).
// Reads players.json, fetches football results (football-data.org), eBay asking prices
// (eBay Browse API) and football headlines (BBC, Guardian and Sky Sports feeds),
// then writes data/site.json for the website. No packages needed: Node 20+.
//
// Secrets (GitHub → Settings → Secrets and variables → Actions):
//   FOOTBALL_DATA_KEY   free key from football-data.org
//   EBAY_CLIENT_ID      eBay developer "App ID (Client ID)", Production keyset
//   EBAY_CLIENT_SECRET  eBay developer "Cert ID (Client Secret)", Production keyset
// Any missing key just skips that part; the rest still updates.

import fs from 'node:fs/promises';

const OUT = 'data/site.json';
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
const SETS = ['topps museum collection', 'museum collection', 'topps museum', 'topps focus', 'topps carnaval', 'topps simplicidad', 'topps deco', 'topps pristine', 'topps chrome ucc', 'topps chrome uefa', 'panini noir', 'panini immaculate', 'panini national treasures', 'panini megacracks', 'museum', 'topps chrome sapphire', 'topps inception', 'topps dynasty', 'topps tier one', 'topps chrome', 'topps now', 'topps finest', 'topps merlin', 'topps stadium club', 'topps sapphire', 'match attax', 'topps', 'panini prizm', 'panini select', 'panini mosaic', 'panini obsidian', 'panini donruss', 'donruss', 'prizm', 'select', 'mosaic', 'obsidian', 'immaculate', 'national treasures', 'panini', 'upper deck', 'futera', 'megacracks'];
const FAMALIAS = { 'museum': 'topps museum collection', 'topps museum': 'topps museum collection', 'museum collection': 'topps museum collection', 'topps chrome ucc': 'topps chrome', 'topps chrome uefa': 'topps chrome', 'panini immaculate': 'immaculate', 'panini national treasures': 'national treasures', 'panini megacracks': 'megacracks', 'prizm': 'panini prizm', 'select': 'panini select', 'mosaic': 'panini mosaic', 'obsidian': 'panini obsidian', 'donruss': 'panini donruss' };
const PARS = ['framed', 'aquamarine', 'yellow', 'white', 'bronze', 'rose gold', 'superfractor', 'speckled', 'sparkle', 'lava', 'holo', 'x-fractor', 'refractor', 'raywave', 'speckle', 'shimmer', 'mojo', 'wave', 'sapphire', 'gold', 'silver', 'black', 'red', 'blue', 'green', 'orange', 'purple', 'pink', 'aqua', 'auto', 'autograph'];
const cap = s => s.replace(/\b\w/g, c => c.toUpperCase());
function seasonOf(t) {
  let m = t.match(/\b((?:19|20)\d{2})\s?[-\/]\s?(\d{2}|\d{4})\b/); if (m) { const b = m[2].slice(-2); if ((+b - +m[1].slice(-2) + 100) % 100 === 1) return m[1] + '-' + b; }
  m = t.match(/(?:^|[^\d\/])(\d{2})\s?[-\/]\s?(\d{2})(?![\d\/])/); if (m && (+m[2] - +m[1] + 100) % 100 === 1 && +m[1] >= 10 && +m[1] <= 40) return '20' + m[1] + '-' + m[2];
  m = t.match(/\b((?:19|20)\d{2})\b/); return m ? m[1] : null;
}
function serialOf(t) {
  let ser = null;
  for (const m of t.matchAll(/(\d{0,4})\s?\/\s?(\d{1,4})\b/g)) {
    const a = m[1], b = m[2];
    if (a.length === 4 && /^(19|20)/.test(a)) continue;
    if (a.length === 2 && b.length === 2 && (+b - +a + 100) % 100 === 1) continue;
    if (a && +a > +b) continue;
    ser = b;
  }
  return ser;
}
export function cardFamily(title) {
  const t = ' ' + String(title).toLowerCase().replace(/[()\[\],\-]/g, ' ').replace(/\s+/g, ' ') + ' ';
  const f = SETS.find(s => t.includes(' ' + s + ' '));
  return f ? cap(FAMALIAS[f] || f) : 'Other cards';
}
export function cardLabel(title) {
  const t = ' ' + title.toLowerCase().replace(/[()\[\],\-]/g, ' ').replace(/\s+/g, ' ') + ' ';
  const yr = seasonOf(title), set0 = SETS.find(x => t.includes(' ' + x + ' ')), set = set0 && (FAMALIAS[set0] || set0);
  const num = (title.match(/#\s?([A-Za-z0-9-]{1,8})/) || [])[1], ser = serialOf(title);
  const pars = [...new Set(PARS.filter(x => !(set || '').includes(x) && new RegExp('\\b' + x.replace('-', '\\-') + '\\b').test(t)).map(x => x === 'autograph' ? 'auto' : x))];
  const g = title.match(/\b(PSA|BGS|CGC|SGC)\s?(10|9\.5|9|8\.5|8|7\.5|7|6|5|4)\b/i);
  const parts = [yr, set && cap(set), num && '#' + num.toUpperCase(), pars.length && cap(pars.join(' ')), ser && '/' + ser].filter(Boolean);
  return (parts.length ? parts.join(' ') : 'Unnamed card') + ' ' + (g ? g[1].toUpperCase() + ' ' + g[2] : 'Raw');
}
const CARDISH = /\b(topps|panini|futera|upper deck|donruss|prizm|select|chrome|merlin|museum|immaculate|finest|refractor|auto|autograph|rookie|rc|psa|bgs|cgc|sgc|card|cards|match attax|megacracks|noir|mosaic|obsidian)\b|\/\s?\d{1,4}\b/i;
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
async function ebaySearch(q) {
  const u = new URL('https://api.ebay.com/buy/browse/v1/item_summary/search');
  u.searchParams.set('q', q); u.searchParams.set('limit', '200');
  u.searchParams.set('filter', 'buyingOptions:{FIXED_PRICE},priceCurrency:GBP');
  if (EBAY_CATEGORY) u.searchParams.set('category_ids', EBAY_CATEGORY);
  const res = await fetch(u, { headers: { Authorization: 'Bearer ' + ebayToken, 'X-EBAY-C-MARKETPLACE-ID': 'EBAY_GB', 'Accept-Language': 'en-GB' } });
  if (!res.ok) throw new Error(`eBay search "${q}": HTTP ${res.status} ${(await res.text()).slice(0, 160)}`);
  return (await res.json()).itemSummaries || [];
}

async function updateEbay(db, players) {
  if (!EBAY_ID || !EBAY_SECRET) { db.status.ebay = { ok: false, at: TODAY, msg: 'No EBAY_CLIENT_ID / EBAY_CLIENT_SECRET secrets set yet.' }; return; }
  try { await ebayAuth(); } catch (e) { db.status.ebay = { ok: false, at: TODAY, msg: e.message }; log('  ' + e.message); return; }
  let ok = 0, fail = 0;
  for (const p of players) {
    let items;
    try { items = await ebaySearch(p.ebay || p.name); } catch (e) { fail++; log('  ' + e.message); continue; }
    const rows = [];
    for (const it of items) {
      const price = parseFloat(it.price?.value); if (!(price > 0.5) || it.price?.currency !== 'GBP') continue;
      if (!cleanListing(it.title || '', p)) continue;
      rows.push({ t: it.title, p: r2(price), u: it.itemWebUrl, c: cardLabel(it.title), f: cardFamily(it.title) });
    }
    const e = db.ebay[p.key] ||= { hist: [], fams: {} };
    const prices = rows.map(r => r.p);
    const point = { d: TODAY, n: rows.length, med: r2(median(prices)), lo: r2(quant(prices, .1)), hi: r2(quant(prices, .9)) };
    e.hist = e.hist.filter(h => h.d !== TODAY); if (rows.length) e.hist.push(point);
    const fam = new Map(); rows.forEach(r => { if (!fam.has(r.f)) fam.set(r.f, []); fam.get(r.f).push(r.p); });
    for (const [f, ps] of fam) { const arr = (e.fams[f] ||= []).filter(h => h.d !== TODAY); if (ps.length >= 2) arr.push({ d: TODAY, n: ps.length, med: r2(median(ps)) }); e.fams[f] = arr; }
    e.live = rows.sort((a, b) => b.p - a.p).slice(0, 40);
    e.at = TODAY; ok++;
    await sleep(250);
  }
  db.status.ebay = { ok: fail === 0, at: TODAY, msg: `${ok} players priced${fail ? `, ${fail} searches failed` : ''}.` };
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

// ---------------------------------------------------------------- main
async function main() {
  const players = await loadPlayers();
  await fs.mkdir('data', { recursive: true });
  const seed = await readJSON('seed.json', null);
  if (seed && !(await readJSON('data/sold.json', null)) && seed.sold) await fs.writeFile('data/sold.json', JSON.stringify(seed.sold));
  const db = await readJSON(OUT, null) || { news: seed?.news || [] };
  for (const k of ['teams', 'teamOf', 'matches', 'backfilled', 'snaps', 'perf', 'ebay', 'status']) db[k] ||= {};
  db.news ||= [];
  log(`Player Value Index update for ${TODAY}: ${players.length} players`);
  const step = async (name, fn) => { log(name); try { await fn(); } catch (e) { log('  failed: ' + e.message); db.status[name] = { ok: false, at: TODAY, msg: e.message }; } };
  if (!process.env.SKIP_FOOTBALL) await step('football', () => updateFootball(db, players));
  if (!process.env.SKIP_EBAY) await step('ebay', () => updateEbay(db, players));
  if (!process.env.SKIP_NEWS) await step('news', () => updateNews(db, players));
  // forget data for players removed from players.json
  const keys = new Set(players.map(p => p.key));
  for (const k of ['teamOf', 'snaps', 'perf', 'ebay']) for (const pk of Object.keys(db[k])) if (!keys.has(pk)) delete db[k][pk];
  // keep only matches that still involve a tracked team
  const tracked = new Set(Object.values(db.teamOf).filter(Boolean));
  for (const [id, m] of Object.entries(db.matches)) if (!tracked.has(m.h) && !tracked.has(m.a)) delete db.matches[id];
  db.updated = TODAY; db.compNames = COMP_NAMES;
  await fs.mkdir('data', { recursive: true });
  await fs.writeFile(OUT, JSON.stringify(db));
  log(`Wrote ${OUT} (${(JSON.stringify(db).length / 1024).toFixed(0)} KB)`);
}

if (import.meta.url === `file://${process.argv[1]}`) main().catch(e => { console.error(e); process.exit(1); });
