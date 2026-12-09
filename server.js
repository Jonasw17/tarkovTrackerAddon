// Raid Briefing: a companion for TarkovTracker (PvP, PvE and seasonal).
// Zero dependencies. Run: node server.js   (add --lan to reach it from other devices)
//
// Two ways to run it:
//   * Just you:   set TT_TOKEN (or put your token in token.txt). No login screen.
//   * Shared:     leave TT_TOKEN empty. Every player signs in with their own
//                 TarkovTracker token and gets their own stash counts. New players
//                 need an invite code (INVITE_CODE).
// Tokens are never written to disk. In shared mode a player's token lives in an
// HttpOnly cookie in their own browser and is only ever sent on to
// api.tarkovtracker.org.
//
// Settings (environment variables):
//   PORT              port to listen on (default 7777)
//   HOST              address to bind (default 127.0.0.1; --lan means 0.0.0.0)
//   DATA_DIR          where stash counts and cache/ live (default: next to server.js)
//   TT_TOKEN          your token -> single-player mode (else token.txt, else shared mode)
//   RB_PASSWORD       if set, the page asks for this password first (any username)
//   INVITE_CODE       shared mode: code(s) new players must enter, comma separated.
//                     Empty means anyone who can reach the page can sign up.
//   MAX_USERS         shared mode: sign-up limit (default 50)
//   REQUIRE_READ_ONLY shared mode: "true" refuses tokens that can also write progress
//   TRUST_PROXY       "true" when behind nginx: use X-Real-IP / X-Forwarded-Proto
//   COOKIE_SECURE     "true" forces the Secure cookie flag (auto when proxy says https)

const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const zlib = require('zlib');

const ROOT = __dirname;
const DATA_DIR = path.resolve(process.env.DATA_DIR || ROOT);
const PORT = Number(process.env.PORT || 7777);
const LAN = process.argv.includes('--lan');
const HOST = process.env.HOST || (LAN ? '0.0.0.0' : '127.0.0.1');
const PASSWORD = process.env.RB_PASSWORD || '';
const bool = v => /^(1|true|yes|on)$/i.test(String(v || '').trim());
const INVITES = String(process.env.INVITE_CODE || '').split(',').map(s => s.trim()).filter(Boolean);
const MAX_USERS = Number(process.env.MAX_USERS || 50);
const REQUIRE_READ_ONLY = bool(process.env.REQUIRE_READ_ONLY);
const TRUST_PROXY = bool(process.env.TRUST_PROXY);
const COOKIE_SECURE = bool(process.env.COOKIE_SECURE);
const CACHE_DIR = path.join(DATA_DIR, 'cache');
const USERS_DIR = path.join(DATA_DIR, 'users');
const GAME_MAX_AGE = 6 * 3600 * 1000; // refresh tarkov.dev data every 6h
const PROGRESS_MIN_INTERVAL = 60 * 1000; // TarkovTracker asks for >= 60s polling
const SESSION_RECHECK = 24 * 3600 * 1000; // re-ask TarkovTracker who a token belongs to
const UA = 'TarkovTrackerAddon/2.0 (+https://github.com/Jonasw17/tarkovTrackerAddon)';
const TT_API = 'https://api.tarkovtracker.org';
const COOKIE = 'rb_token';
const TOKEN_RE = /^(PVP|PVE|SZN)_[A-Za-z0-9_-]{6,200}$/;
const PREFIX_MODE = { PVP: 'pvp', PVE: 'pve', SZN: 'seasonal' };
const FEED = { pvp: 'regular', pve: 'pve', seasonal: 'regular' }; // tarkov.dev data set per game mode

function readToken() {
  if (process.env.TT_TOKEN) return process.env.TT_TOKEN.trim();
  const f = path.join(DATA_DIR, 'token.txt');
  if (fs.existsSync(f)) return fs.readFileSync(f, 'utf8').trim() || null;
  return null;
}
const SINGLE_TOKEN = readToken();
const MULTI = !SINGLE_TOKEN;
const modeOfToken = tok => PREFIX_MODE[String(tok).split('_')[0]] || 'pvp';

const httpError = (status, message, extra) => Object.assign(new Error(message), { status }, extra);

// ---------- game data (tarkov.dev) ----------

async function getJson(url) {
  const r = await fetch(url, { headers: { 'User-Agent': UA } });
  if (!r.ok) throw new Error(`${url} -> HTTP ${r.status}`);
  return r.json();
}

async function buildGameBundle(feed) {
  const base = `https://json.tarkov.dev/${feed}`;
  const names = ['tasks', 'hideout', 'maps', 'items', 'traders'];
  const raw = {};
  await Promise.all(names.flatMap(n => [
    getJson(`${base}/${n}`).then(j => { raw[n] = j.data; }),
    getJson(`${base}/${n}_en`).then(j => { raw[n + '_en'] = j.data; }),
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

  return { builtAt: Date.now(), feed, tasks, questItems, hideout, maps, items, traders };
}

// One cached bundle per tarkov.dev feed, shared by every player. Kept in memory
// as an object plus its serialised and gzipped forms, so serving it is cheap.
const games = {}; // feed -> { data, json, gz }
const gameBuilding = {};
const packGame = data => { const json = JSON.stringify(data); return { data, json, gz: zlib.gzipSync(json) }; };
async function getGameEntry(feed, force) {
  const cacheFile = path.join(CACHE_DIR, `game-${feed}.json`);
  let cur = games[feed];
  if (!force && cur && Date.now() - cur.data.builtAt < GAME_MAX_AGE) return cur;
  if (!cur && fs.existsSync(cacheFile)) {
    try {
      cur = games[feed] = packGame(JSON.parse(fs.readFileSync(cacheFile, 'utf8')));
      if (!force && Date.now() - cur.data.builtAt < GAME_MAX_AGE) return cur;
    } catch { /* rebuild */ }
  }
  if (!gameBuilding[feed]) {
    gameBuilding[feed] = buildGameBundle(feed)
      .then(b => {
        const e = packGame(b);
        fs.mkdirSync(CACHE_DIR, { recursive: true });
        fs.writeFileSync(cacheFile + '.tmp', e.json);
        fs.renameSync(cacheFile + '.tmp', cacheFile);
        return (games[feed] = e);
      })
      .finally(() => { delete gameBuilding[feed]; });
  }
  if (cur) { gameBuilding[feed].catch(e => console.error(`game refresh (${feed}) failed:`, e.message)); return cur; }
  return gameBuilding[feed];
}
const getGame = async feed => (await getGameEntry(feed)).data;

// ---------- TarkovTracker ----------

async function ttFetch(pathname, token, etag) {
  const headers = { Authorization: `Bearer ${token}`, 'User-Agent': UA, 'Accept-Encoding': 'gzip' };
  if (etag) headers['If-None-Match'] = etag;
  return fetch(TT_API + pathname, { headers });
}

async function ttError(r) {
  let msg = `TarkovTracker returned HTTP ${r.status}`;
  try { const j = await r.json(); if (j.error) msg += `: ${j.error}`; } catch {}
  return msg;
}

// Who a token belongs to and what it may do. null = TarkovTracker rejected it.
const infoInflight = new Map();
function tokenInfo(token) {
  if (infoInflight.has(token)) return infoInflight.get(token);
  const p = (async () => {
    const r = await ttFetch('/token', token);
    if (r.status === 401 || r.status === 403) return null;
    if (!r.ok) throw httpError(503, await ttError(r));
    const j = await r.json();
    return { owner: String(j.owner || ''), permissions: j.permissions || [], gameMode: j.gameMode };
  })().finally(() => infoInflight.delete(token));
  infoInflight.set(token, p);
  return p;
}

// Progress cache per player (key = mode + account), so each player costs at most
// one TarkovTracker read per minute no matter how many tabs they have open.
const progs = new Map();
async function getProgress(ctx, force) {
  let prog = progs.get(ctx.key);
  if (!prog) progs.set(ctx.key, (prog = { data: null, etag: null, fetchedAt: 0, error: null, remaining: null, inflight: null }));
  if (!force && prog.data && Date.now() - prog.fetchedAt < PROGRESS_MIN_INTERVAL) return prog;
  if (prog.data && Date.now() - prog.fetchedAt < 15 * 1000) return prog; // hard floor even when forced
  if (prog.inflight) return prog.inflight;
  prog.inflight = (async () => {
    const r = await ttFetch('/progress', ctx.token, prog.data && prog.etag);
    prog.remaining = r.headers.get('x-ratelimit-remaining');
    if (r.status === 304) { prog.fetchedAt = Date.now(); prog.error = null; return prog; }
    if (r.status === 401 && MULTI) {
      sessions.delete(hmac(ctx.token));
      throw httpError(401, 'TarkovTracker no longer accepts this token. Sign in again.', { login: true });
    }
    if (!r.ok) {
      const msg = await ttError(r);
      if (prog.data) { prog.error = msg; prog.fetchedAt = Date.now(); return prog; }
      throw httpError(r.status === 429 ? 429 : 502, msg);
    }
    const j = await r.json();
    Object.assign(prog, { data: j.data, etag: r.headers.get('etag'), fetchedAt: Date.now(), error: null });
    try { await reconcileBuilt(ctx, prog.data); } catch (e) { console.error('stash reconcile failed:', e.message); }
    return prog;
  })().finally(() => { prog.inflight = null; });
  return prog.inflight;
}

// ---------- stash counts (one number per item, shared by every upgrade) ----------
// { items: { [itemId]: { have, fir } }, seenBuilt: [moduleId], events: [...] }
// `have` = total in stash (what the game shows for a non-FIR requirement),
// `fir`  = how many of those are found in raid (what it shows for a FIR requirement).
// Single-player mode keeps it in DATA_DIR/stash.json, shared mode in
// DATA_DIR/users/<mode>-<account>.json.

const CURRENCY = new Set(['5449016a4bdc2d6f028b456f', '5696686a4bdc2da3298b456a', '569668774bdc2da2298b4568']);

function loadStash(file) {
  try {
    const s = JSON.parse(fs.readFileSync(file, 'utf8'));
    return { ...s, items: s.items || {}, seenBuilt: s.seenBuilt || null, events: s.events || [], updatedAt: s.updatedAt || 0 };
  } catch { return { items: {}, seenBuilt: null, events: [], updatedAt: 0 }; }
}
// Before the first change of each day, keep a copy of the counts in backups/
// (last 14 days per player), so a mistake can always be undone by hand.
const BACKUP_DIR = path.join(DATA_DIR, 'backups');
const BACKUP_DAYS = 14;
const backupsOf = base => {
  try { return fs.readdirSync(BACKUP_DIR).filter(f => f.startsWith(base + '-') && /-d{4}-dd-dd.json$/.test(f)).sort(); }
  catch { return []; }
};
function dailyBackup(file) {
  try {
    if (!fs.existsSync(file)) return;
    const base = path.basename(file, '.json');
    const dest = path.join(BACKUP_DIR, `${base}-${new Date().toISOString().slice(0, 10)}.json`);
    if (fs.existsSync(dest)) return;
    fs.mkdirSync(BACKUP_DIR, { recursive: true });
    fs.copyFileSync(file, dest);
    for (const f of backupsOf(base).slice(0, -BACKUP_DAYS)) fs.rmSync(path.join(BACKUP_DIR, f), { force: true });
  } catch (e) { console.error('backup failed:', e.message); }
}
function saveStash(file, s) {
  dailyBackup(file);
  s.updatedAt = Date.now();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file + '.tmp', JSON.stringify(s, null, 1));
  fs.renameSync(file + '.tmp', file);
}
// What the page gets to see (no bookkeeping fields).
const publicStash = s => ({ items: s.items, events: s.events, updatedAt: s.updatedAt });

// When a hideout level shows up as built on TarkovTracker, the game has consumed its
// items, so take them off the counts. Done here (not in the page) so two open
// devices can't subtract twice.
async function reconcileBuilt(ctx, progress) {
  const stash = loadStash(ctx.file);
  let dirty = false;
  if (MULTI && progress.displayName && stash.displayName !== progress.displayName) { stash.displayName = progress.displayName; dirty = true; }
  const built = progress.hideoutModulesProgress.filter(m => m.complete).map(m => m.id);
  if (!stash.seenBuilt) { stash.seenBuilt = built; return saveStash(ctx.file, stash); }
  const seen = new Set(stash.seenBuilt);
  const fresh = built.filter(id => !seen.has(id));
  if (!fresh.length) return dirty && saveStash(ctx.file, stash);
  const game = await getGame(ctx.feed);
  const levels = new Map();
  for (const s of game.hideout) for (const l of s.levels) levels.set(l.id, { station: s.name, l });
  for (const id of fresh) {
    const hit = levels.get(id);
    if (!hit) continue;
    const used = [];
    for (const r of hit.l.items) {
      const e = stash.items[r.item];
      if (!e || CURRENCY.has(r.item)) continue;
      const c = r.count;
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
  saveStash(ctx.file, stash);
}

const count = v => Math.max(0, Math.min(1e7, Math.floor(Number(v) || 0)));
const validItem = (game, id) => typeof id === 'string' && !!game.items[id] && !CURRENCY.has(id);

async function updateStash(ctx, body) {
  const game = await getGame(ctx.feed);
  const changes = Array.isArray(body.changes) ? body.changes : [body];
  if (changes.length > 5000) throw httpError(400, 'too many changes');
  const stash = loadStash(ctx.file);
  for (const c of changes) {
    if (!c || !validItem(game, c.item)) throw httpError(400, 'unknown item');
    if (c.clear) { delete stash.items[c.item]; continue; }
    const fir = count(c.fir);
    stash.items[c.item] = { have: Math.max(count(c.have), fir), fir };
  }
  saveStash(ctx.file, stash);
  return stash;
}

// Replace all counts with the ones from a backup file. Unknown items are skipped
// (an item can disappear from the game data between export and import).
async function importStash(ctx, body) {
  const game = await getGame(ctx.feed);
  const src = body && typeof body.items === 'object' && body.items;
  if (!src || Array.isArray(src)) throw httpError(400, 'That file has no stash counts in it.');
  const items = {};
  let skipped = 0;
  for (const [id, e] of Object.entries(src)) {
    if (!validItem(game, id) || !e || typeof e !== 'object') { skipped++; continue; }
    const fir = count(e.fir);
    items[id] = { have: Math.max(count(e.have), fir), fir };
  }
  const stash = loadStash(ctx.file);
  stash.items = items;
  saveStash(ctx.file, stash);
  return { stash, imported: Object.keys(items).length, skipped };
}

// ---------- players & sessions (shared mode) ----------

let SECRET;
function secret() {
  if (SECRET) return SECRET;
  const f = path.join(DATA_DIR, 'secret.key');
  try { SECRET = fs.readFileSync(f); } catch {
    SECRET = crypto.randomBytes(32);
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(f, SECRET, { mode: 0o600 });
  }
  return SECRET;
}
const hmac = s => crypto.createHmac('sha256', secret()).update(s).digest('hex');
const sha = s => crypto.createHash('sha256').update(s).digest();
const sameSecret = (a, b) => crypto.timingSafeEqual(sha(a), sha(b));

const userKey = (mode, owner) => `${mode}-${owner}`;
const userFile = key => path.join(USERS_DIR, key + '.json');
const userCount = () => { try { return fs.readdirSync(USERS_DIR).filter(f => f.endsWith('.json')).length; } catch { return 0; } };

// hmac(token) -> { owner, mode, write, at }. Memory only; rebuilt with one
// TarkovTracker call after a restart.
const sessions = new Map();

function ctxFor(token, mode, owner, write) {
  const key = userKey(mode, owner);
  return { token, mode, feed: FEED[mode], key, file: userFile(key), write, id: hmac('id:' + key).slice(0, 12) };
}

async function sessionFor(req) {
  if (!MULTI) {
    return { token: SINGLE_TOKEN, mode: modeOfToken(SINGLE_TOKEN), feed: FEED[modeOfToken(SINGLE_TOKEN)],
      key: 'single', file: path.join(DATA_DIR, 'stash.json'), write: singleWrite, id: 'single' };
  }
  const token = parseCookies(req)[COOKIE];
  if (!token || !TOKEN_RE.test(token)) return null;
  const h = hmac(token);
  let s = sessions.get(h);
  if (!s || Date.now() - s.at > SESSION_RECHECK) {
    const info = await tokenInfo(token); // throws 503 if TarkovTracker is down: keep the cookie
    if (!info || !info.permissions.includes('GP') || !/^[A-Za-z0-9-]{1,64}$/.test(info.owner)) { sessions.delete(h); return null; }
    s = { owner: info.owner, mode: modeOfToken(token), write: info.permissions.includes('WP'), at: Date.now() };
    if (sessions.size > 5000) sessions.delete(sessions.keys().next().value);
    sessions.set(h, s);
  }
  const ctx = ctxFor(token, s.mode, s.owner, s.write);
  if (!fs.existsSync(ctx.file)) { sessions.delete(h); return null; } // data deleted / player removed
  return ctx;
}

async function login(req, res, body) {
  const ip = clientIp(req);
  if (!limiter.check('login:' + ip, 10, 15 * 60 * 1000, false)) {
    throw httpError(429, 'Too many failed sign-ins. Try again in 15 minutes.');
  }
  const fail = (status, msg) => { limiter.check('login:' + ip, 10, 15 * 60 * 1000, true); return httpError(status, msg); };
  const token = String(body.token || '').trim();
  if (!TOKEN_RE.test(token)) throw fail(400, 'That doesn\'t look like a TarkovTracker token. It starts with PVP_, PVE_ or SZN_.');
  const info = await tokenInfo(token);
  if (!info) throw fail(401, 'TarkovTracker didn\'t accept this token. Check that you copied all of it and that it hasn\'t been revoked.');
  if (!info.permissions.includes('GP')) throw fail(400, 'This token isn\'t allowed to read your progress. Make one with the progress read permission.');
  const write = info.permissions.includes('WP');
  if (write && REQUIRE_READ_ONLY) throw fail(400, 'This server only accepts read-only tokens. Make a token on TarkovTracker with only the progress read permission.');
  if (!/^[A-Za-z0-9-]{1,64}$/.test(info.owner)) throw httpError(502, 'Unexpected answer from TarkovTracker.');
  const mode = modeOfToken(token);
  const ctx = ctxFor(token, mode, info.owner, write);
  if (!fs.existsSync(ctx.file)) {
    if (INVITES.length) {
      const code = String(body.invite || '').trim();
      if (!code || !INVITES.some(i => sameSecret(i, code))) throw fail(403, 'Wrong invite code.');
    }
    if (userCount() >= MAX_USERS) throw httpError(403, 'This server is full. Ask the host to raise MAX_USERS.');
    // The host's counts from single-player mode carry over to their account automatically:
    // single-player mode records which TarkovTracker account stash.json belongs to.
    const legacyFile = path.join(DATA_DIR, 'stash.json');
    const legacy = loadStash(legacyFile);
    const adopt = legacy.owner === info.owner && legacy.mode === mode && !legacy.migratedTo;
    saveStash(ctx.file, { owner: info.owner, mode, createdAt: Date.now(),
      items: adopt ? legacy.items : {}, seenBuilt: adopt ? legacy.seenBuilt : null, events: adopt ? legacy.events : [] });
    if (adopt) { legacy.migratedTo = ctx.key; saveStash(legacyFile, legacy); }
    console.log(`new player: ${ctx.key}${adopt ? ` (took over ${Object.keys(legacy.items).length} counts from single-player mode)` : ''}`);
  }
  sessions.set(hmac(token), { owner: info.owner, mode, write, at: Date.now() });
  setCookie(req, res, token, 400 * 24 * 3600);
  return { ok: true, mode, write };
}

// ---------- http helpers ----------

function parseCookies(req) {
  const out = {};
  for (const part of String(req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) { try { out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim()); } catch {} }
  }
  return out;
}
const isHttps = req => COOKIE_SECURE || (TRUST_PROXY && /^https$/i.test(String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim()));
function setCookie(req, res, value, maxAge) {
  res.setHeader('Set-Cookie', `${COOKIE}=${encodeURIComponent(value)}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAge}` +
    (isHttps(req) ? '; Secure' : ''));
}
function clientIp(req) {
  if (TRUST_PROXY && req.headers['x-real-ip']) return String(req.headers['x-real-ip']).trim();
  return req.socket.remoteAddress || '?';
}

// Fixed-window counters. check(key, limit, windowMs, add): add=false only peeks.
const limiter = {
  hits: new Map(),
  check(key, limit, windowMs, add = true) {
    const now = Date.now();
    let h = this.hits.get(key);
    if (!h || now - h.start > windowMs) { h = { start: now, n: 0, windowMs }; this.hits.set(key, h); }
    if (!add) return h.n < limit; // peek: is there room for one more?
    h.n++;
    return h.n <= limit;
  },
};
setInterval(() => {
  const now = Date.now();
  for (const [k, h] of limiter.hits) if (now - h.start > h.windowMs) limiter.hits.delete(k);
}, 5 * 60 * 1000).unref();

const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'X-Frame-Options': 'DENY',
  'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; " +
    "img-src 'self' https: data:; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
};

function send(req, res, status, body, type = 'application/json; charset=utf-8', extra = {}) {
  let buf = Buffer.isBuffer(body) ? body : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));
  const headers = { ...SECURITY_HEADERS, 'Content-Type': type, 'Cache-Control': 'no-store', Vary: 'Accept-Encoding', ...extra };
  if (!headers['Content-Encoding'] && buf.length > 1024 && /\bgzip\b/.test(req.headers['accept-encoding'] || '')) {
    buf = zlib.gzipSync(buf);
    headers['Content-Encoding'] = 'gzip';
  }
  res.writeHead(status, headers);
  res.end(buf);
}

function readBody(req, limit = 512 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', c => {
      size += c.length;
      if (size > limit) { reject(httpError(413, 'too large')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')); } catch { reject(httpError(400, 'bad json')); }
    });
    req.on('error', reject);
  });
}

function passwordOk(req) {
  if (!PASSWORD) return true;
  const m = /^Basic (.+)$/.exec(req.headers.authorization || '');
  if (!m) return false;
  const given = Buffer.from(m[1], 'base64').toString('utf8').split(':').slice(1).join(':');
  return sameSecret(given, PASSWORD);
}

// Writes must be JSON from this same site: a JSON content type can't be sent
// cross-site without a CORS preflight, and the Origin check catches the rest.
function checkWrite(req) {
  if (!/^application\/json/.test(req.headers['content-type'] || '')) throw httpError(415, 'expected JSON');
  const origin = req.headers.origin;
  if (origin) {
    let host = null;
    try { host = new URL(origin).host; } catch {}
    const own = (TRUST_PROXY && req.headers['x-forwarded-host']) || req.headers.host;
    if (host !== own) throw httpError(403, 'cross-site request refused');
  }
}

const STATIC = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/index.html': ['index.html', 'text/html; charset=utf-8'],
  '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
};

let singleWrite = false; // single-player mode: does TT_TOKEN have write access? (checked at start)

// ---------- routes ----------

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const p = url.pathname;
  try {
    if (p === '/healthz') return send(req, res, 200, { ok: true });
    if (!passwordOk(req)) {
      res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="Raid Briefing", charset="UTF-8"', 'Content-Type': 'text/plain' });
      return res.end('Password required');
    }
    if (STATIC[p]) {
      const [file, type] = STATIC[p];
      return send(req, res, 200, fs.readFileSync(path.join(ROOT, file)), type, { 'Cache-Control': 'no-cache' });
    }
    if (!p.startsWith('/api/')) return send(req, res, 404, { error: 'not found' });

    if (!limiter.check('api:' + clientIp(req), 600, 60 * 1000)) throw httpError(429, 'Slow down a little.');
    if (req.method === 'POST') checkWrite(req);

    if (p === '/api/login' && req.method === 'POST') {
      if (!MULTI) throw httpError(400, 'This server runs in single-player mode.');
      return send(req, res, 200, await login(req, res, await readBody(req, 4096)));
    }
    if (p === '/api/logout' && req.method === 'POST') {
      const token = parseCookies(req)[COOKIE];
      if (token) sessions.delete(hmac(token));
      setCookie(req, res, '', 0);
      return send(req, res, 200, { ok: true });
    }

    const ctx = await sessionFor(req);
    if (p === '/api/me') {
      return send(req, res, 200, {
        multi: MULTI, loggedIn: !!ctx, inviteRequired: INVITES.length > 0, readOnlyRequired: REQUIRE_READ_ONLY,
        ...(ctx ? { mode: ctx.mode, write: ctx.write, id: ctx.id } : {}),
      });
    }
    if (!ctx) {
      if (MULTI) setCookie(req, res, '', 0);
      throw httpError(401, MULTI ? 'Sign in first.' : 'No token. Set TT_TOKEN, or put your token in token.txt.', { login: MULTI });
    }

    if (p === '/api/game') {
      // ?refresh rebuilds the bundle, but not more often than every 10 minutes
      const cur = games[ctx.feed];
      const force = url.searchParams.has('refresh') && (!cur || Date.now() - cur.data.builtAt > 10 * 60 * 1000);
      const e = await getGameEntry(ctx.feed, force);
      const gz = /\bgzip\b/.test(req.headers['accept-encoding'] || '');
      return send(req, res, 200, gz ? e.gz : e.json, 'application/json; charset=utf-8', gz ? { 'Content-Encoding': 'gzip' } : {});
    }
    if (p === '/api/progress') {
      const pr = await getProgress(ctx, url.searchParams.has('refresh'));
      return send(req, res, 200, { fetchedAt: pr.fetchedAt, error: pr.error, remaining: pr.remaining, data: pr.data,
        stash: publicStash(loadStash(ctx.file)) });
    }
    if (p === '/api/stash') {
      if (req.method === 'GET') return send(req, res, 200, publicStash(loadStash(ctx.file)));
      if (req.method === 'POST') return send(req, res, 200, publicStash(await updateStash(ctx, await readBody(req))));
      throw httpError(405, 'method not allowed');
    }
    if (p === '/api/stash/export' && req.method === 'GET') {
      const s = loadStash(ctx.file);
      const out = { app: 'tarkovTrackerAddon', version: 1, mode: ctx.mode, exportedAt: new Date().toISOString(), items: s.items };
      const name = `stash-counts-${ctx.mode}-${new Date().toISOString().slice(0, 10)}.json`;
      return send(req, res, 200, JSON.stringify(out, null, 1), 'application/json; charset=utf-8',
        { 'Content-Disposition': `attachment; filename="${name}"` });
    }
    if (p === '/api/stash/import' && req.method === 'POST') {
      const r = await importStash(ctx, await readBody(req, 2 * 1024 * 1024));
      return send(req, res, 200, { stash: publicStash(r.stash), imported: r.imported, skipped: r.skipped });
    }
    if (p === '/api/account/delete' && req.method === 'POST') {
      if (!MULTI) throw httpError(400, 'Nothing to delete in single-player mode.');
      fs.rmSync(ctx.file, { force: true });
      for (const f of backupsOf(ctx.key)) fs.rmSync(path.join(BACKUP_DIR, f), { force: true });
      progs.delete(ctx.key);
      for (const [h, s] of sessions) if (userKey(s.mode, s.owner) === ctx.key) sessions.delete(h);
      setCookie(req, res, '', 0);
      console.log(`player deleted their data: ${ctx.key}`);
      return send(req, res, 200, { ok: true });
    }
    throw httpError(404, 'not found');
  } catch (e) {
    const status = e.status || 500;
    if (status >= 500) console.error(p, e.message);
    send(req, res, status, { error: status >= 500 && !e.status ? 'Something went wrong on the server.' : e.message, login: !!e.login });
  }
});

for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, () => { server.close(); process.exit(0); });

server.listen(PORT, HOST, async () => {
  console.log(`Raid Briefing running at http://localhost:${PORT}`);
  const local = HOST === '127.0.0.1' || HOST === 'localhost';
  if (!local) {
    for (const addrs of Object.values(os.networkInterfaces())) {
      for (const a of addrs || []) if (a.family === 'IPv4' && !a.internal) console.log(`  on your network: http://${a.address}:${PORT}`);
    }
  }
  if (MULTI) {
    console.log(`  Shared mode: players sign in with their own TarkovTracker token. ${userCount()} player(s) so far.`);
    if (!INVITES.length && !local) console.log('  ! No INVITE_CODE set: anyone who can reach this page can sign up.');
    getGame('regular').catch(e => console.error('Could not load game data:', e.message));
  } else {
    const mode = modeOfToken(SINGLE_TOKEN);
    console.log(`  Single-player mode (${mode}).`);
    if (!local && !PASSWORD) console.log('  ! Reachable from other devices without a password. Set RB_PASSWORD to require one.');
    getGame(FEED[mode]).catch(e => console.error('Could not load game data:', e.message));
    try {
      const info = await tokenInfo(SINGLE_TOKEN);
      if (!info) console.log('  ! TarkovTracker rejected TT_TOKEN.');
      else {
        // remember whose counts these are, so switching to shared mode can hand them over
        const file = path.join(DATA_DIR, 'stash.json');
        const st = loadStash(file);
        if (st.owner !== info.owner || st.mode !== mode) { st.owner = info.owner; st.mode = mode; saveStash(file, st); }
      }
      if (info && (singleWrite = info.permissions.includes('WP'))) {
        console.log('  ! This token can also change your TarkovTracker progress. This app only reads, so a read-only token is safer.');
      }
    } catch (e) { console.log('  (could not check token permissions:', e.message + ')'); }
  }
});
