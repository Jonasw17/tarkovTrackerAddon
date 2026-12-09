// Raid Briefing — local companion for TarkovTracker (PvP).
// Zero dependencies. Run: node server.js   (add --lan to reach it from other devices)
// Your token stays on this machine: it's read from token.txt (or TT_TOKEN) and
// only ever sent to api.tarkovtracker.org.
//
// Settings (environment variables, e.g. from .env via systemd):
//   PORT         port to listen on (default 7777)
//   HOST         address to bind (default 127.0.0.1; --lan means 0.0.0.0)
//   RB_PASSWORD  if set, the page asks for this password (any username)
//   TT_TOKEN     token instead of token.txt
//   DATA_DIR     where token.txt, stash.json and cache/ live (default: next to server.js)

const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');

const ROOT = __dirname;
const DATA_DIR = path.resolve(process.env.DATA_DIR || ROOT);
const PORT = Number(process.env.PORT || 7777);
const LAN = process.argv.includes('--lan');
const HOST = process.env.HOST || (LAN ? '0.0.0.0' : '127.0.0.1');
const PASSWORD = process.env.RB_PASSWORD || '';
const CACHE_DIR = path.join(DATA_DIR, 'cache');
const GAME_CACHE = path.join(CACHE_DIR, 'game.json');
const GAME_MAX_AGE = 6 * 3600 * 1000; // refresh tarkov.dev data every 6h
const PROGRESS_MIN_INTERVAL = 60 * 1000; // TarkovTracker asks for >= 60s polling
const UA = 'raid-briefing-local/1.0 (+TarkovTracker companion)';
const JSON_BASE = 'https://json.tarkov.dev/regular'; // "regular" = PvP
const API = 'https://api.tarkovtracker.org/progress';

function readToken() {
  if (process.env.TT_TOKEN) return process.env.TT_TOKEN.trim();
  const f = path.join(DATA_DIR, 'token.txt');
  if (fs.existsSync(f)) return fs.readFileSync(f, 'utf8').trim();
  return null;
}

// ---------- game data (tarkov.dev) ----------

async function getJson(url) {
  const r = await fetch(url, { headers: { 'User-Agent': UA } });
  if (!r.ok) throw new Error(`${url} -> HTTP ${r.status}`);
  return r.json();
}

async function buildGameBundle() {
  const names = ['tasks', 'hideout', 'maps', 'items', 'traders'];
  const raw = {};
  await Promise.all(names.flatMap(n => [
    getJson(`${JSON_BASE}/${n}`).then(j => { raw[n] = j.data; }),
    getJson(`${JSON_BASE}/${n}_en`).then(j => { raw[n + '_en'] = j.data; }),
  ]));
  const tr = Object.assign({}, raw.tasks_en, raw.hideout_en, raw.maps_en, raw.items_en, raw.traders_en);
  const t = k => (k != null && tr[k] != null ? tr[k] : k);

  const referenced = new Set();
  const ref = id => { if (id) referenced.add(id); };

  const tasks = Object.values(raw.tasks.tasks).map(task => {
    const objectives = task.objectives.map(o => {
      const maps = new Set(o.maps || []);
      (o.zones || []).forEach(z => z.map && maps.add(z.map));
      (o.possibleLocations || []).forEach(l => l.map && maps.add(l.map));
      const items = (o.items || []).slice(0, 4);
      if ((o.items || []).length <= 3) items.forEach(ref);
      ref(o.markerItem);
      const questItem = o.questItem ? (typeof o.questItem === 'string' ? o.questItem : o.questItem.id) : null;
      return {
        id: o.id,
        type: o.type,
        text: t(o.description),
        optional: !!o.optional,
        count: o.count || 1,
        fir: !!o.foundInRaid,
        items: (o.items || []).length <= 3 ? items : [],
        anyOf: (o.items || []).length > 3 ? o.items.length : 0,
        marker: o.markerItem || null,
        questItem,
        maps: [...maps],
      };
    });
    (task.neededKeys || []).forEach(k => k.keys.forEach(ref));
    return {
      id: task.id,
      name: t(task.name),
      trader: task.trader,
      wiki: task.wikiLink,
      minLevel: task.minPlayerLevel || 0,
      req: task.taskRequirements.map(r => ({ task: r.task, status: r.status })),
      traderReq: (task.traderRequirements || [])
        .filter(r => r.requirementType === 'level')
        .map(r => ({ trader: r.trader, value: r.value })),
      faction: task.factionName || 'Any',
      kappa: !!task.kappaRequired,
      lightkeeper: !!task.lightkeeperRequired,
      prestige: !!task.requiredPrestige,
      // dialogue / story-variable unlocks can't be derived from progress data
      hiddenReq: (task.otherRequirements || []).length > 0,
      arena: /\[PVP ZONE\]/.test(t(task.name) || ''),
      map: task.map || null,
      keys: (task.neededKeys || []).map(k => ({ map: k.map, keys: k.keys })),
      xp: task.experience || 0,
      objectives,
    };
  });

  const questItems = {};
  for (const q of Object.values(raw.tasks.questItems || {})) {
    questItems[q.id] = { name: t(q.name), short: t(q.shortName), icon: q.iconLink };
  }

  const hideout = Object.values(raw.hideout).map(s => ({
    id: s.id,
    name: t(s.name),
    levels: s.levels.map(l => {
      l.itemRequirements.forEach(r => ref(r.item));
      return {
        id: l.id,
        level: l.level,
        time: l.constructionTime || 0,
        items: l.itemRequirements.map(r => ({ id: r.id, item: r.item, count: r.count, fir: !!(r.attributes && r.attributes.foundInRaid) })),
        stations: l.stationLevelRequirements.map(r => ({ station: r.station, level: r.level })),
        traders: (l.traderRequirements || []).map(r => ({ trader: r.trader, value: r.value ?? r.level })),
        skills: (l.skillRequirements || []).map(r => ({ skill: r.skill, level: r.level })),
      };
    }),
  }));

  // Loose loot per map, limited to items some task/hideout level can use.
  const mobs = {};
  for (const mob of Object.values(raw.maps.mobs || {})) mobs[mob.id] = mob;
  const maps = Object.values(raw.maps.maps).map(m => {
    const loose = {};
    for (const spot of m.lootLoose || []) {
      for (const it of spot.items || []) if (referenced.has(it)) loose[it] = (loose[it] || 0) + 1;
    }
    return {
      id: m.id,
      slug: m.normalizedName,
      name: t(m.name),
      players: m.players,
      duration: m.raidDuration,
      bosses: (m.bosses || []).map(b => {
        const mob = mobs[b.mob] || {};
        return { name: t(mob.name || b.mob), chance: b.spawnChance };
      }).filter(b => b.name && b.chance > 0),
      loose,
    };
  });

  const items = {};
  for (const it of Object.values(raw.items.items)) {
    if (!referenced.has(it.id)) continue;
    items[it.id] = {
      name: t(it.name),
      short: t(it.shortName),
      icon: it.iconLink,
      link: it.link,
      price: it.lastLowPrice || it.avg24hPrice || null,
    };
  }

  const traders = {};
  for (const tr0 of Object.values(raw.traders.traders || raw.traders)) {
    traders[tr0.id] = { name: t(tr0.name), slug: tr0.normalizedName };
  }

  return { builtAt: Date.now(), tasks, questItems, hideout, maps, items, traders };
}

let gameMem = null;
let gameBuilding = null;
async function getGame(force) {
  if (!force && gameMem && Date.now() - gameMem.builtAt < GAME_MAX_AGE) return gameMem;
  if (!force && !gameMem && fs.existsSync(GAME_CACHE)) {
    try {
      const cached = JSON.parse(fs.readFileSync(GAME_CACHE, 'utf8'));
      if (Date.now() - cached.builtAt < GAME_MAX_AGE) return (gameMem = cached);
      gameMem = cached; // stale but usable while we refresh below
    } catch { /* rebuild */ }
  }
  if (!gameBuilding) {
    gameBuilding = buildGameBundle()
      .then(b => {
        fs.mkdirSync(CACHE_DIR, { recursive: true });
        fs.writeFileSync(GAME_CACHE, JSON.stringify(b));
        gameMem = b;
        return b;
      })
      .finally(() => { gameBuilding = null; });
  }
  if (gameMem && !force) { gameBuilding.catch(e => console.error('game refresh failed:', e.message)); return gameMem; }
  return gameBuilding;
}

// ---------- progress (TarkovTracker) ----------

let prog = { data: null, etag: null, fetchedAt: 0, error: null, remaining: null };
let progInflight = null;
async function getProgress(force) {
  const token = readToken();
  if (!token) throw Object.assign(new Error('No token. Set TT_TOKEN, or put your PVP_ token in token.txt.'), { status: 401 });
  if (!force && prog.data && Date.now() - prog.fetchedAt < PROGRESS_MIN_INTERVAL) return prog;
  if (prog.data && Date.now() - prog.fetchedAt < 15 * 1000) return prog; // hard floor even when forced
  if (progInflight) return progInflight;
  progInflight = (async () => {
    const headers = { Authorization: `Bearer ${token}`, 'User-Agent': UA };
    if (prog.etag && prog.data) headers['If-None-Match'] = prog.etag;
    const r = await fetch(API, { headers });
    prog.remaining = r.headers.get('x-ratelimit-remaining');
    if (r.status === 304) { prog.fetchedAt = Date.now(); prog.error = null; return prog; }
    if (!r.ok) {
      let msg = `TarkovTracker returned HTTP ${r.status}`;
      try { const j = await r.json(); if (j.error) msg += `: ${j.error}`; } catch {}
      if (prog.data) { prog.error = msg; prog.fetchedAt = Date.now(); return prog; }
      throw Object.assign(new Error(msg), { status: r.status });
    }
    const j = await r.json();
    prog = { data: j.data, etag: r.headers.get('etag'), fetchedAt: Date.now(), error: null, remaining: prog.remaining };
    try { await reconcileBuilt(prog.data); } catch (e) { console.error('stash reconcile failed:', e.message); }
    return prog;
  })().finally(() => { progInflight = null; });
  return progInflight;
}

// ---------- stash counts (one number per item, shared by every upgrade) ----------
// stash.json: { items: { [itemId]: { have, fir } }, seenBuilt: [moduleId], events: [...] }
// `have` = total in stash (what the game shows for a non-FIR requirement),
// `fir`  = how many of those are found in raid (what it shows for a FIR requirement).

const STASH_FILE = path.join(DATA_DIR, 'stash.json');
const CURRENCY = new Set(['5449016a4bdc2d6f028b456f', '5696686a4bdc2da3298b456a', '569668774bdc2da2298b4568']);

function loadStash() {
  try {
    const s = JSON.parse(fs.readFileSync(STASH_FILE, 'utf8'));
    return { items: s.items || {}, seenBuilt: s.seenBuilt || null, events: s.events || [], updatedAt: s.updatedAt || 0 };
  } catch { return { items: {}, seenBuilt: null, events: [], updatedAt: 0 }; }
}
let stash = loadStash();
function saveStash() {
  stash.updatedAt = Date.now();
  const tmp = STASH_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(stash, null, 1));
  fs.renameSync(tmp, STASH_FILE);
}

// When a hideout level shows up as built on TarkovTracker, the game has consumed its
// items, so take them off the counts. Done here (not in the page) so two open
// devices can't subtract twice.
async function reconcileBuilt(progress) {
  const built = progress.hideoutModulesProgress.filter(m => m.complete).map(m => m.id);
  if (!stash.seenBuilt) { stash.seenBuilt = built; saveStash(); return; }
  const seen = new Set(stash.seenBuilt);
  const fresh = built.filter(id => !seen.has(id));
  if (!fresh.length) return;
  const game = await getGame();
  const levels = new Map();
  for (const s of game.hideout) for (const l of s.levels) levels.set(l.id, { station: s.name, l });
  for (const id of fresh) {
    const hit = levels.get(id);
    if (!hit) continue;
    const used = [];
    for (const r of hit.l.items) {
      const e = stash.items[r.item];
      if (!e || CURRENCY.has(r.item)) continue;
      let c = r.count;
      if (r.fir) { e.fir = Math.max(0, e.fir - c); }
      else {
        const plain = Math.max(0, e.have - e.fir);
        const fromFir = Math.max(0, c - plain);
        e.fir = Math.max(0, e.fir - fromFir);
      }
      e.have = Math.max(e.fir, e.have - c);
      used.push({ item: r.item, count: c });
    }
    stash.events.push({ at: Date.now(), type: 'built', label: `${hit.station} ${hit.l.level}`, used });
  }
  stash.events = stash.events.slice(-20);
  stash.seenBuilt = built;
  saveStash();
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let b = '';
    req.on('data', c => { b += c; if (b.length > 1e5) { reject(new Error('too large')); req.destroy(); } });
    req.on('end', () => { try { resolve(JSON.parse(b || '{}')); } catch { reject(Object.assign(new Error('bad json'), { status: 400 })); } });
  });
}
const count = v => Math.max(0, Math.min(1e7, Math.floor(Number(v) || 0)));

async function updateStash(body) {
  const game = await getGame();
  const changes = Array.isArray(body.changes) ? body.changes : [body];
  for (const c of changes) {
    if (typeof c.item !== 'string' || !game.items[c.item] || CURRENCY.has(c.item)) {
      throw Object.assign(new Error('unknown item'), { status: 400 });
    }
    if (c.clear) { delete stash.items[c.item]; continue; }
    const fir = count(c.fir);
    stash.items[c.item] = { have: Math.max(count(c.have), fir), fir };
  }
  saveStash();
  return stash;
}

// ---------- http ----------

function send(res, status, body, type = 'application/json; charset=utf-8') {
  res.writeHead(status, { 'Content-Type': type, 'Cache-Control': 'no-store' });
  res.end(typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body));
}

function authorized(req) {
  if (!PASSWORD) return true;
  const m = /^Basic (.+)$/.exec(req.headers.authorization || '');
  if (!m) return false;
  const given = Buffer.from(m[1], 'base64').toString('utf8').split(':').slice(1).join(':');
  const a = crypto.createHash('sha256').update(given).digest();
  const b = crypto.createHash('sha256').update(PASSWORD).digest();
  return crypto.timingSafeEqual(a, b);
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  if (url.pathname === '/healthz') return send(res, 200, { ok: true });
  if (!authorized(req)) {
    res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="Raid Briefing", charset="UTF-8"', 'Content-Type': 'text/plain' });
    return res.end('Password required');
  }
  try {
    if (url.pathname === '/' || url.pathname === '/index.html') {
      return send(res, 200, fs.readFileSync(path.join(ROOT, 'index.html')), 'text/html; charset=utf-8');
    }
    if (url.pathname === '/api/game') {
      return send(res, 200, await getGame(url.searchParams.has('refresh')));
    }
    if (url.pathname === '/api/progress') {
      const p = await getProgress(url.searchParams.has('refresh'));
      return send(res, 200, { fetchedAt: p.fetchedAt, error: p.error, remaining: p.remaining, data: p.data, stash });
    }
    if (url.pathname === '/api/stash') {
      if (req.method === 'GET') return send(res, 200, stash);
      if (req.method === 'POST') {
        // JSON content type forces a CORS preflight, so other websites can't write here
        if (!/^application\/json/.test(req.headers['content-type'] || '')) return send(res, 415, { error: 'expected JSON' });
        return send(res, 200, await updateStash(await readBody(req)));
      }
      return send(res, 405, { error: 'method not allowed' });
    }
    send(res, 404, { error: 'not found' });
  } catch (e) {
    console.error(e.message);
    send(res, e.status || 500, { error: e.message });
  }
});

for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, () => { server.close(); process.exit(0); });

server.listen(PORT, HOST, () => {
  console.log(`Raid Briefing running at http://localhost:${PORT}`);
  if (HOST !== '127.0.0.1' && HOST !== 'localhost') {
    for (const addrs of Object.values(os.networkInterfaces())) {
      for (const a of addrs || []) if (a.family === 'IPv4' && !a.internal) console.log(`  on your network: http://${a.address}:${PORT}`);
    }
    if (!PASSWORD) console.log('  ! Reachable from other devices without a password. Set RB_PASSWORD to require one.');
  }
  if (!readToken()) console.log('  ! No token found: set TT_TOKEN or create token.txt with your PVP_ token.');
  getGame().catch(e => console.error('Could not load game data:', e.message));
});
