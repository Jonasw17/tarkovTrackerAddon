const CURRENCY = new Set(['5449016a4bdc2d6f028b456f', '5696686a4bdc2da3298b456a', '569668774bdc2da2298b4568']);
const MAP_ORDER = ['ground-zero', 'customs', 'factory', 'woods', 'interchange', 'shoreline', 'reserve', 'lighthouse',
  'streets-of-tarkov', 'the-lab', 'the-labyrinth', 'icebreaker'];
const MAP_MERGE = { 'ground-zero-21': 'ground-zero', 'night-factory': 'factory', 'the-lab-dark': 'the-lab' };
const MAP_HIDE = new Set(['ground-zero-tutorial', 'infected-lab', 'infected-factory', 'terminal']);
const OBJ_ON_MAP = new Set(['visit', 'shoot', 'extract', 'findQuestItem', 'plantItem', 'plantQuestItem', 'mark', 'useItem']);

const store = {
  get(k, d) { try { const v = localStorage.getItem('rb.' + k); return v == null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { localStorage.setItem('rb.' + k, JSON.stringify(v)); } catch {} },
};
const MODE_LABEL = { pvp: 'PvP', pve: 'PvE', seasonal: 'Season' };
// fetch JSON from our server; a 401 with login:true means the session ended
async function api(url, opts = {}) {
  if (opts.json !== undefined) {
    opts = { ...opts, method: opts.method || 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(opts.json) };
  }
  const r = await fetch(url, opts);
  let j = {};
  try { j = await r.json(); } catch {}
  if (!r.ok) {
    if (r.status === 401 && j.login) { S.me = { ...(S.me || {}), loggedIn: false }; showLogin(j.error); }
    throw Object.assign(new Error(j.error || 'HTTP ' + r.status), { status: r.status, login: j.login });
  }
  return j;
}
const mine = k => k + '.' + ((S.me && S.me.id) || 'x'); // localStorage key for this player
const S = { me: null, game: null, prog: null, fetchedAt: 0, progErr: null, remaining: null,
  tab: ['briefing', 'hideout', 'stash'].includes(location.hash.slice(1)) ? location.hash.slice(1) : store.get('tab', 'briefing'), map: store.get('map', 'customs'), hideFilter: store.get('hideFilter', 'all'),
  scope: store.get('scope', 'active'), expand: {}, stash: null, stashQuery: '', pendingRender: false };
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fmt = n => n >= 1e6 ? (n / 1e6).toFixed(n >= 1e7 ? 0 : 1) + 'M' : n >= 1e3 ? Math.round(n / 1e3) + 'k' : String(n);
const ago = ts => { const s = Math.round((Date.now() - ts) / 1000); return s < 60 ? 'just now' : s < 3600 ? Math.round(s / 60) + 'm ago' : Math.round(s / 3600) + 'h ago'; };

// ---------- model ----------
let M = null;
function buildModel() {
  const g = S.game, p = S.prog;
  const task = new Map(g.tasks.map(t => [t.id, t]));
  const tp = new Map(p.tasksProgress.map(x => [x.id, x]));
  const op = new Map(p.taskObjectivesProgress.map(x => [x.id, x]));
  const modDone = new Set(p.hideoutModulesProgress.filter(x => x.complete).map(x => x.id));
  const parts = new Map(p.hideoutPartsProgress.map(x => [x.id, x]));
  const tlv = new Map((p.tradersProgress || []).map(x => [x.id, x.level]));
  const level = p.playerLevel || 1, faction = p.pmcFaction;

  const st = new Map(), visiting = new Set();
  function status(id) {
    if (st.has(id)) return st.get(id);
    const t = task.get(id), x = tp.get(id);
    if (!t) return 'locked';
    let s;
    if (x && x.complete) s = 'complete';
    else if (x && x.failed) s = 'failed';
    else if (t.prestige || t.arena || (t.faction !== 'Any' && faction && t.faction !== faction)) s = 'excluded';
    else if (x && x.active) s = 'active';
    else if (visiting.has(id)) s = 'locked';
    else {
      visiting.add(id);
      let ok = t.minLevel <= level && !t.hiddenReq;
      for (const r of t.req) {
        if (!ok) break;
        const ps = status(r.task);
        ok = (r.status.includes('complete') && ps === 'complete') ||
             (r.status.includes('active') && (ps === 'active' || ps === 'complete')) ||
             (r.status.includes('failed') && ps === 'failed');
      }
      for (const r of t.traderReq) if (ok && tlv.has(r.trader) && tlv.get(r.trader) < r.value) ok = false;
      visiting.delete(id);
      s = ok ? 'available' : 'locked';
    }
    st.set(id, s);
    return s;
  }
  g.tasks.forEach(t => status(t.id));
  // "active" comes from TarkovTracker (log sync or ticked by hand) and is the reliable signal.
  // "available" is our own guess from prerequisites; only used when the toggle is on
  // or when nothing at all is marked active.
  const anyActive = [...st.values()].includes('active');
  const scopeAll = S.scope === 'all' || !anyActive;
  const doable = t => { const s = st.get(t.id); return s === 'active' || (scopeAll && s === 'available'); };
  const open = t => { const s = st.get(t.id); return s === 'active' || s === 'available' || s === 'locked'; };

  // how many still-open tasks depend (transitively) on each task
  const kids = new Map();
  for (const t of g.tasks) for (const r of t.req) { if (!kids.has(r.task)) kids.set(r.task, []); kids.get(r.task).push(t.id); }
  const unlockMemo = new Map();
  function unlocks(id) {
    if (unlockMemo.has(id)) return unlockMemo.get(id);
    const seen = new Set(), stack = [...(kids.get(id) || [])];
    while (stack.length) { const k = stack.pop(); if (seen.has(k)) continue; seen.add(k); (kids.get(k) || []).forEach(c => stack.push(c)); }
    const n = [...seen].filter(k => open(task.get(k) || {})).length;
    unlockMemo.set(id, n); return n;
  }
  const objLeft = (t, o) => {
    if (st.get(t.id) === 'complete') return 0;
    const x = op.get(o.id);
    if (x && x.complete) return 0;
    return Math.max(0, o.count - ((x && x.count) || 0));
  };

  // hideout
  const curLevel = new Map();
  for (const s of g.hideout) {
    let c = 0;
    for (const l of s.levels) if (modDone.has(l.id)) c = Math.max(c, l.level);
    curLevel.set(s.id, c);
  }
  // Stash counts: one number per item, handed out across every unbuilt level
  // (nearest levels first). FIR items go to FIR requirements before anything else,
  // because plain requirements can use any copy but FIR ones can't.
  const counts = (S.stash && S.stash.items) || {};
  const reqsByItem = new Map();
  for (const s of g.hideout) {
    const c = curLevel.get(s.id);
    for (const l of s.levels) if (l.level > c) for (const r of l.items) {
      if (CURRENCY.has(r.item)) continue;
      if (!reqsByItem.has(r.item)) reqsByItem.set(r.item, []);
      reqsByItem.get(r.item).push({ r, s, l, next: l.level === c + 1, prio: l.level - c });
    }
  }
  const alloc = new Map(), spare = new Map();
  for (const [item, list] of reqsByItem) {
    const e = counts[item];
    if (!e) continue;
    let fir = e.fir, plain = Math.max(0, e.have - e.fir);
    list.sort((a, b) => a.prio - b.prio);
    for (const x of list) if (x.r.fir) { const n = Math.min(x.r.count, fir); fir -= n; alloc.set(x.r.id, n); }
    for (const x of list) if (!x.r.fir) { const n = Math.min(x.r.count, plain); plain -= n; alloc.set(x.r.id, n); }
    for (const x of list) if (!x.r.fir) { const n = Math.min(x.r.count - alloc.get(x.r.id), fir); fir -= n; alloc.set(x.r.id, alloc.get(x.r.id) + n); }
    spare.set(item, { fir, plain });
  }
  const partLeft = r => {
    if (alloc.has(r.id)) return r.count - alloc.get(r.id);
    const x = parts.get(r.id); if (x && x.complete) return 0; return Math.max(0, r.count - ((x && x.count) || 0));
  };
  const ttTicked = r => { const x = parts.get(r.id); return x ? (x.complete ? r.count : (x.count || 0)) : 0; };
  const stations = g.hideout.map(s => {
    const c = curLevel.get(s.id), max = Math.max(...s.levels.map(l => l.level));
    const next = s.levels.find(l => l.level === c + 1);
    if (!next) return { s, c, max, next: null, state: 'maxed', missing: [], blockers: [] };
    const missing = next.items.map(r => ({ ...r, left: partLeft(r) })).filter(r => r.left > 0);
    const blockers = [];
    for (const r of next.stations) if ((curLevel.get(r.station) || 0) < r.level) {
      const o = g.hideout.find(h => h.id === r.station); blockers.push({ text: `${o ? o.name : 'Station'} ${r.level}` });
    }
    for (const r of next.traders) if (tlv.has(r.trader) && tlv.get(r.trader) < r.value)
      blockers.push({ text: `${(g.traders[r.trader] || {}).name || 'Trader'} LL${r.value}` });
    const state = blockers.length ? 'blocked' : missing.length ? 'collecting' : 'ready';
    return { s, c, max, next, state, missing, blockers };
  });

  // item needs across open tasks + unbuilt hideout levels
  const needs = new Map();
  const addNeed = (item, n) => { if (!needs.has(item)) needs.set(item, []); needs.get(item).push(n); };
  for (const t of g.tasks) {
    if (!open(t)) continue;
    const per = new Map();
    for (const o of t.objectives) {
      if ((o.type !== 'findItem' && o.type !== 'giveItem') || !o.items.length) continue;
      const left = objLeft(t, o); if (!left) continue;
      for (const it of o.items) {
        const cur = per.get(it) || { left: 0, fir: false };
        per.set(it, { left: Math.max(cur.left, left), fir: cur.fir || o.fir });
      }
    }
    for (const [it, v] of per) addNeed(it, { kind: 'task', label: t.name, left: v.left, fir: v.fir, now: doable(t), kappa: t.kappa });
  }
  for (const s of g.hideout) {
    const c = curLevel.get(s.id);
    for (const l of s.levels) {
      if (l.level <= c) continue;
      for (const r of l.items) {
        const left = partLeft(r); if (!left) continue;
        addNeed(r.item, { kind: 'hideout', label: `${s.name} ${l.level}`, left, fir: r.fir, now: l.level === c + 1 });
      }
    }
  }

  M = { task, st, doable, unlocks, objLeft, stations, needs, curLevel, level, faction, anyActive,
    counts, reqsByItem, alloc, spare, partLeft, ttTicked };
}

function mapGroups() {
  const groups = new Map();
  for (const m of S.game.maps) {
    if (MAP_HIDE.has(m.slug)) continue;
    const key = MAP_MERGE[m.slug] || m.slug;
    if (!groups.has(key)) groups.set(key, { slug: key, name: m.name, ids: new Set(), maps: [] });
    const gr = groups.get(key);
    gr.ids.add(m.id); gr.maps.push(m);
    if (!MAP_MERGE[m.slug]) gr.name = m.name;
  }
  return [...groups.values()].sort((a, b) => (MAP_ORDER.indexOf(a.slug) + 1 || 99) - (MAP_ORDER.indexOf(b.slug) + 1 || 99));
}

function briefingFor(gr) {
  const on = o => o.maps.some(id => gr.ids.has(id));
  const tasks = [], anywhere = [];
  for (const t of S.game.tasks) {
    if (!M.doable(t)) continue;
    const objs = t.objectives.filter(o => M.objLeft(t, o) > 0);
    const here = objs.filter(o => on(o) && OBJ_ON_MAP.has(o.type));
    if (here.length) tasks.push({ t, objs: here });
    else {
      const any = objs.filter(o => !o.maps.length && (o.type === 'shoot' || o.type === 'extract'));
      if (any.length) anywhere.push({ t, objs: any });
    }
  }
  const rank = x => (x.t.kappa ? 1000 : 0) + M.unlocks(x.t.id) * 10 + (x.objs.some(o => !o.optional) ? 1 : 0);
  tasks.sort((a, b) => rank(b) - rank(a));
  anywhere.sort((a, b) => rank(b) - rank(a));

  // what to bring
  const bring = new Map();
  const addBring = (id, n, why, isKey) => {
    const cur = bring.get(id) || { id, n: 0, why: new Set(), isKey };
    cur.n = isKey ? 1 : cur.n + n; cur.why.add(why); bring.set(id, cur);
  };
  for (const { t, objs } of tasks) {
    for (const k of t.keys) if (gr.ids.has(k.map)) k.keys.forEach(id => addBring(id, 1, t.name, true));
    for (const o of objs) {
      const left = M.objLeft(t, o);
      if (o.type === 'mark' && o.marker) addBring(o.marker, left, t.name);
      if (o.type === 'plantItem') o.items.forEach(id => addBring(id, left, t.name));
      if (o.type === 'plantQuestItem' && o.questItem) addBring('q:' + o.questItem, left, t.name);
    }
  }

  // loot worth grabbing that spawns loose on this map
  const spawns = new Map();
  for (const m of gr.maps) for (const [id, n] of Object.entries(m.loose)) spawns.set(id, (spawns.get(id) || 0) + n);
  // Grouped: quests you're doing > hideout > Kappa > other quests. An item lands in
  // the first group it's needed for; within a group, found-in-raid items come first.
  const groupOf = n => n.kind === 'hideout' ? 1 : n.now ? 0 : n.kappa ? 2 : 3;
  const loot = [];
  for (const [id, n] of spawns) {
    if (CURRENCY.has(id) || !M.needs.has(id)) continue;
    const list = [...M.needs.get(id)].sort((a, b) => groupOf(a) - groupOf(b) || b.now - a.now);
    const group = groupOf(list[0]);
    const mine = list.filter(x => groupOf(x) === group);
    const left = list.reduce((a, x) => a + x.left, 0);
    loot.push({ id, spawns: n, left, group, fir: mine.some(x => x.fir), next: group === 1 && mine.some(x => x.now), list });
  }
  loot.sort((a, b) => a.group - b.group || b.fir - a.fir || b.next - a.next || (b.list.length - a.list.length) || (b.spawns - a.spawns));
  return { tasks, anywhere, bring: [...bring.values()].sort((a, b) => b.isKey - a.isKey), loot };
}

// ---------- render ----------
const itemOf = id => id.startsWith('q:') ? (S.game.questItems[id.slice(2)] || { name: 'Quest item' }) : (S.game.items[id] || { name: id });
const traderName = id => (S.game.traders[id] || {}).name || '';
const icon = it => it.icon ? `<img src="${esc(it.icon)}" alt="" loading="lazy">` : `<img alt="">`;

function taskBlock({ t, objs }) {
  const u = M.unlocks(t.id);
  return `<div class="task">
    <div class="top">
      <span class="trader">${esc(traderName(t.trader))}</span>
      <a class="name" href="${esc(t.wiki)}" target="_blank" rel="noopener">${esc(t.name)}</a>
      <span class="tags">
        ${t.kappa ? '<span class="tag kappa" title="Required for Kappa">KAPPA</span>' : ''}
        ${t.lightkeeper ? '<span class="tag lk" title="Required for Lightkeeper">LK</span>' : ''}
        ${u ? `<span class="tag unlock" title="Open tasks that depend on this one">unlocks ${u}</span>` : ''}
      </span>
    </div>
    <ul class="objs">${objs.map(o => {
      const left = M.objLeft(t, o), done = o.count - left;
      return `<li class="${o.optional ? 'opt' : ''}"><span>${esc(o.text)}${o.optional ? ' <span class="muted">(optional)</span>' : ''}</span>
        ${o.count > 1 ? `<span class="prog">${done}/${o.count}</span>` : ''}</li>`;
    }).join('')}</ul>
  </div>`;
}

function listMore(key, rows, limit, render) {
  const open = S.expand[key];
  const shown = open ? rows : rows.slice(0, limit);
  return shown.map(render).join('') + (rows.length > limit
    ? `</ul><button class="more" data-expand="${key}">${open ? 'Show less' : `Show all ${rows.length}`}</button><ul class="items">` : '');
}

const LOOT_GROUPS = [
  activeOnly => activeOnly ? 'For your active quests' : 'For quests you can do now',
  () => 'For the hideout',
  () => 'For Kappa quests',
  () => 'For other quests later',
];

function renderBriefing() {
  const groups = mapGroups();
  const counts = new Map(groups.map(gr => [gr.slug, briefingFor(gr).tasks.length]));
  let gr = groups.find(x => x.slug === S.map) || groups[0];
  const b = briefingFor(gr);
  const m0 = gr.maps.find(m => !MAP_MERGE[m.slug]) || gr.maps[0];
  const bosses = [...new Map(gr.maps.flatMap(m => m.bosses).map(x => [x.name, x])).values()];

  return `
  <nav class="maps" aria-label="Map">${groups.map(x => `<button data-map="${x.slug}" aria-pressed="${x.slug === gr.slug}">${esc(x.name)}
    <span class="n ${counts.get(x.slug) ? '' : 'zero'}">${counts.get(x.slug)}</span></button>`).join('')}</nav>
  <div class="head"><h1>${esc(gr.name)}</h1>
    <span class="meta">${b.tasks.length} task${b.tasks.length === 1 ? '' : 's'} here
      · ${m0.players ? esc(m0.players) + ' players · ' : ''}${m0.duration ? m0.duration + ' min' : ''}
      ${bosses.length ? ' · ' + bosses.map(x => esc(x.name) + (x.chance < 1 ? ` ${Math.round(x.chance * 100)}%` : '')).join(', ') : ''}</span>
    ${M.anyActive ? `<span class="filters" style="margin:0 0 0 auto">
      <button data-scope="active" aria-pressed="${S.scope !== 'all'}" title="Tasks TarkovTracker has marked as started">Active tasks</button>
      <button data-scope="all" aria-pressed="${S.scope === 'all'}" title="Also tasks whose prerequisites look met. Some new quests unlock through trader dialogue, which this can't see.">+ maybe available</button>
    </span>` : ''}</div>
  <div class="grid">
    <div class="col">
      <section class="panel"><h2>Objectives on this map <span class="count">${b.tasks.length}</span><span class="hint">Kappa first, then what unlocks the most</span></h2>
        ${b.tasks.length ? b.tasks.map(taskBlock).join('') : `<div class="empty">Nothing to do on ${esc(gr.name)} right now. The numbers on the map buttons show where your open tasks are.</div>`}
      </section>
      ${b.anywhere.length ? `<section class="panel"><h2>Also counts on any map <span class="count">${b.anywhere.length}</span></h2>
        ${b.anywhere.map(taskBlock).join('')}</section>` : ''}
    </div>
    <div class="col">
      <section class="panel"><h2>Bring <span class="count">${b.bring.length}</span><span class="hint">keys &amp; quest gear</span></h2>
        ${b.bring.length ? `<ul class="items">${b.bring.map(x => { const it = itemOf(x.id); return `<li>${icon(it)}
          <div class="body"><span class="nm">${esc(it.name)}</span><span class="why">${esc([...x.why].join(', '))}</span></div>
          <div class="side"><span class="qty">${x.isKey ? 'key' : '×' + x.n}</span></div></li>`; }).join('')}</ul>`
          : '<div class="empty">No keys or quest gear needed for these tasks.</div>'}
      </section>
      <section class="panel"><h2>Keep an eye out <span class="count">${b.loot.length}</span><span class="hint">loose spawns here you still need</span></h2>
        ${b.loot.length ? LOOT_GROUPS.map((name, g) => {
          const rows = b.loot.filter(x => x.group === g);
          if (!rows.length) return '';
          return `<div class="grp">${name(M.anyActive && S.scope !== 'all')} <span class="count">${rows.length}</span></div>
          <ul class="items">${listMore(`loot-${gr.slug}-${g}`, rows, 6, x => { const it = itemOf(x.id);
          const why = x.list.map(n => n.label + (n.left > 1 ? ` ×${n.left}` : '')).join(', ');
          return `<li>${icon(it)}<div class="body"><a class="nm" href="${esc(it.link || '#')}" target="_blank" rel="noopener">${esc(it.name)}</a>
            <span class="why" title="${esc(why)}">${esc(why)}</span></div>
            <div class="side"><span class="qty">×${x.left}</span><span class="tags">${x.fir ? '<span class="tag fir">FIR</span>' : ''}${x.next ? '<span class="tag now" title="Needed for a station&#39;s next level">next level</span>' : ''}</span></div></li>`; })}</ul>`;
        }).join('') : '<div class="empty">None of the items you need show up as loose loot here.</div>'}
      </section>
    </div>
  </div>`;
}

function renderHideout() {
  const all = M.stations;
  const ready = all.filter(x => x.state === 'ready');
  const one = all.filter(x => x.state === 'collecting' && x.missing.length === 1);
  const active = all.filter(x => x.state !== 'maxed');

  // bottlenecks: items holding back the most next-level upgrades
  const bott = new Map();
  for (const x of active) for (const r of x.missing) {
    const cur = bott.get(r.item) || { id: r.item, left: 0, fir: false, who: [] };
    cur.left += r.left; cur.fir = cur.fir || r.fir; cur.who.push(`${x.s.name} ${x.next.level}`); bott.set(r.item, cur);
  }
  const allMissing = [...bott.values()];
  const bottl = allMissing.filter(x => !CURRENCY.has(x.id)).sort((a, b) => b.who.length - a.who.length || b.left - a.left);
  // rough cash needed for next levels: roubles + flea price of anything that doesn't need to be FIR
  const cost = bottl.filter(x => !x.fir).reduce((a, x) => a + (itemOf(x.id).price || 0) * x.left, 0)
    + allMissing.filter(x => x.id === '5449016a4bdc2d6f028b456f').reduce((a, x) => a + x.left, 0);

  const order = { ready: 0, collecting: 1, blocked: 2, maxed: 3 };
  let rows = [...all].sort((a, b) => order[a.state] - order[b.state] || a.missing.length - b.missing.length || a.s.name.localeCompare(b.s.name));
  const f = S.hideFilter;
  if (f === 'buildable') rows = rows.filter(x => x.state === 'ready' || x.state === 'collecting');
  if (f === 'open') rows = rows.filter(x => x.state !== 'maxed');

  const stateTag = x => x.state === 'ready' ? '<span class="tag now">ready to build</span>'
    : x.state === 'blocked' ? '<span class="tag">locked</span>'
    : x.state === 'maxed' ? '<span class="tag">max</span>'
    : `<span class="tag">${x.missing.length} item${x.missing.length === 1 ? '' : 's'} left</span>`;

  return `
  <div class="summary">
    <div class="stat good"><div class="k">Ready to build</div><div class="v">${ready.length}</div></div>
    <div class="stat"><div class="k">One item away</div><div class="v">${one.length}</div></div>
    <div class="stat"><div class="k">Upgrades left</div><div class="v">${active.length}<small> stations</small></div></div>
    <div class="stat"><div class="k">Next-level cost</div><div class="v">${fmt(cost)}<small> ₽ est.</small></div></div>
  </div>
  <div class="grid">
    <div class="col">
      <div class="filters">${[['all', 'All stations'], ['open', 'Not maxed'], ['buildable', 'Unlocked only']].map(([k, l]) =>
        `<button data-hfilter="${k}" aria-pressed="${f === k}">${l}</button>`).join('')}</div>
      <div class="stations">${rows.map(x => `
        <div class="station ${x.state}">
          <div class="sh"><span class="nm">${esc(x.s.name)}</span><span class="lv">${x.c} → ${x.next ? x.next.level : x.c} / ${x.max}</span><span class="st">${stateTag(x)}</span></div>
          ${x.next && (x.blockers.length || x.next.skills.length) ? `<div class="req">needs
            ${x.blockers.map(b => `<span class="bad">${esc(b.text)}</span>`).join(' · ')}
            ${x.next.skills.map(s => `<span>${esc(s.skill)} ${s.level}</span>`).join(' · ')}</div>` : ''}
          ${x.state === 'ready' ? '<div class="done">All items collected. Go build it.</div>' : ''}
          ${x.missing.length ? `<ul class="items">${x.missing.map(r => { const it = itemOf(r.item); return `<li>${icon(it)}
            <div class="body"><span class="nm">${esc(it.name)}</span></div>
            <div class="side"><span class="qty">${CURRENCY.has(r.item) ? fmt(r.left) : '×' + r.left}</span>${r.fir ? '<span class="tag fir">FIR</span>' : ''}</div></li>`; }).join('')}</ul>` : ''}
          ${x.next && x.missing.length && x.missing.length < x.next.items.length ? `<div class="collected">${x.next.items.length - x.missing.length} of ${x.next.items.length} requirements collected</div>` : ''}
        </div>`).join('')}</div>
    </div>
    <div class="col">
      <section class="panel"><h2>Bottlenecks <span class="count">${bottl.length}</span><span class="hint">items blocking the most next levels</span></h2>
        ${bottl.length ? `<ul class="items">${listMore('bott', bottl, 12, x => { const it = itemOf(x.id); return `<li>${icon(it)}
          <div class="body"><a class="nm" href="${esc(it.link || '#')}" target="_blank" rel="noopener">${esc(it.name)}</a><span class="why" title="${esc(x.who.join(', '))}">${esc(x.who.join(', '))}</span></div>
          <div class="side"><span class="qty">×${x.left}</span>${x.fir ? '<span class="tag fir">FIR</span>' : it.price ? `<span class="sub">~${fmt(it.price)} ₽ ea</span>` : ''}</div></li>`; })}</ul>`
          : '<div class="empty">Nothing missing for your next levels.</div>'}
      </section>
      <section class="panel"><h2>Reminders</h2>
        <div class="facts">
          <span>Items come from your counts in <a href="#" data-tab="stash" style="color:var(--accent)">Stash counts</a>
            (${Object.keys(M.counts).length} counted). Anything you haven't counted falls back to your TarkovTracker ticks.
            Built levels come from TarkovTracker.</span>
          <span id="notif"></span>
        </div>
      </section>
    </div>
  </div>`;
}

// ---------- stash counts ----------
function countInputs(item, key) {
  const list = M.reqsByItem.get(item) || [];
  const hasFir = list.some(x => x.r.fir), hasPlain = list.some(x => !x.r.fir);
  const e = M.counts[item];
  const box = (field, label, title) => `<span class="cnt" title="${title}"><span class="lbl">${label}</span>
    <button data-step="-1" data-item="${item}" data-field="${field}" aria-label="one less">−</button>
    <input type="number" min="0" inputmode="numeric" data-item="${item}" data-field="${field}" data-key="${key}-${field}"
      value="${e ? e[field] : ''}" placeholder="–" aria-label="${label}">
    <button data-step="1" data-item="${item}" data-field="${field}" aria-label="one more">+</button></span>`;
  return `<span class="cnts">${hasPlain ? box('have', hasFir ? 'total' : 'have', 'How many you have in total, FIR or not') : ''}${
    hasFir ? box('fir', 'FIR', 'How many of them are found in raid') : ''}</span>`;
}

function reqStatus(x) {
  const counted = !!M.counts[x.r.item];
  const left = M.partLeft(x.r);
  if (!counted) {
    const t = M.ttTicked(x.r);
    return `<span class="rs none" title="Not counted yet, so this uses what you ticked on TarkovTracker">not counted${t ? ` · ticked ${t}/${x.r.count}` : ''}</span>`;
  }
  return left ? `<span class="rs short">${left} short</span>` : '<span class="rs ok">covered</span>';
}

function itemRow(item, key, needText, statusHtml, alsoText) {
  const it = itemOf(item);
  return `<li class="crow" data-name="${esc((it.name + ' ' + (it.short || '')).toLowerCase())}">${icon(it)}
    <div class="body"><span class="nm">${esc(it.name)}</span>
      <span class="why">${needText}${alsoText ? ` · <span title="${esc(alsoText)}">also ${esc(alsoText)}</span>` : ''}</span></div>
    <div class="cside">${statusHtml}${countInputs(item, key)}</div></li>`;
}

function renderStash() {
  const order = { ready: 0, collecting: 1, blocked: 2 };
  const next = M.stations.filter(x => x.next).sort((a, b) => order[a.state] - order[b.state] || a.s.name.localeCompare(b.s.name));
  const kinds = [...M.reqsByItem.keys()];
  const counted = kinds.filter(id => M.counts[id]).length;
  const later = kinds.filter(id => !M.reqsByItem.get(id).some(x => x.next))
    .sort((a, b) => itemOf(a).name.localeCompare(itemOf(b).name));
  const label = x => `${x.s.name} ${x.l.level}`;

  const stationBlock = x => {
    const rows = x.next.items.filter(r => !CURRENCY.has(r.item));
    if (!rows.length) return '';
    return `<section class="panel cgroup"><h2>${esc(x.s.name)} <span class="count">${x.c} → ${x.next.level}</span>
      <span class="hint">${x.state === 'ready' ? '<span class="tag now">ready to build</span>' : x.state === 'blocked' ? 'locked: ' + esc(x.blockers.map(b => b.text).join(', ')) : ''}</span></h2>
      <ul class="items">${rows.map(r => {
        const all = M.reqsByItem.get(r.item) || [];
        const me = all.find(y => y.r.id === r.id);
        const others = all.filter(y => y.r.id !== r.id).map(label).join(', ');
        return itemRow(r.item, x.s.id + '-' + r.item, `need ×${r.count}${r.fir ? ' <span class="tag fir">FIR</span>' : ''}`, reqStatus(me), others);
      }).join('')}</ul></section>`;
  };

  const laterRow = id => {
    const list = M.reqsByItem.get(id);
    const need = list.reduce((a, x) => a + x.r.count, 0);
    const left = list.reduce((a, x) => a + M.partLeft(x.r), 0);
    const fir = list.some(x => x.r.fir);
    const st = !M.counts[id] ? '<span class="rs none">not counted</span>' : left ? `<span class="rs short">${left} short</span>` : '<span class="rs ok">covered</span>';
    return itemRow(id, 'later-' + id, `need ×${need}${fir ? ' <span class="tag fir">FIR</span>' : ''}`, st, list.map(label).join(', '));
  };

  return `
  <div class="intro">
    <p><b>How this works:</b> open a station's upgrade screen in the hideout and copy the numbers the game shows into the matching rows here.
      The game counts items inside backpacks, rigs and cases for you. Each item has <b>one</b> count shared by every upgrade that needs it,
      so nothing is counted twice: the nearest upgrades get first pick, and found-in-raid items go to FIR requirements first.</p>
    <p class="muted">When you mark a level as built on TarkovTracker, its items are taken off these counts automatically.
      Items you haven't counted yet keep using your TarkovTracker ticks.</p>
    <div class="introbar">
      <input type="search" data-search placeholder="Find an item…" value="${esc(S.stashQuery)}" aria-label="Find an item">
      <span class="muted">${counted} of ${kinds.length} items counted</span>
      ${counted < kinds.length ? '<button class="btn" id="seed" title="Fill every uncounted item with what you ticked on TarkovTracker, as a starting point">Start from my TarkovTracker ticks</button>' : ''}
    </div>
  </div>
  <h3 class="sect">Next upgrades <span class="muted">· what the hideout screen shows right now</span></h3>
  <div class="cgrid">${next.map(stationBlock).join('')}</div>
  ${later.length ? `<h3 class="sect">Only needed for later levels <span class="muted">· not on any upgrade screen yet, so count these in your stash</span></h3>
  <section class="panel"><ul class="items">${later.map(laterRow).join('')}</ul></section>` : ''}`;
}

function applySearch() {
  const q = S.stashQuery.trim().toLowerCase();
  document.querySelectorAll('#app .crow').forEach(li => { li.style.display = !q || li.dataset.name.includes(q) ? '' : 'none'; });
  document.querySelectorAll('#app .cgroup').forEach(g => { g.style.display = [...g.querySelectorAll('.crow')].some(li => li.style.display !== 'none') ? '' : 'none'; });
}

async function saveCounts(changes) {
  // optimistic: update locally, re-render, then persist
  S.stash = S.stash || { items: {} };
  for (const c of changes) S.stash.items[c.item] = { have: Math.max(c.have, c.fir), fir: c.fir };
  buildModel(); render(true);
  try {
    S.stash = await api('/api/stash', { json: { changes } });
  } catch (e) { if (!e.login) toast('Could not save', e.message, true); }
}

function setCount(item, field, value) {
  const list = M.reqsByItem.get(item) || [];
  const hasFir = list.some(x => x.r.fir), hasPlain = list.some(x => !x.r.fir);
  const e = M.counts[item] || { have: 0, fir: 0 };
  let { have, fir } = e;
  const v = Math.max(0, Math.floor(Number(value) || 0));
  if (field === 'fir') { fir = v; if (!hasPlain || have < fir) have = Math.max(have, fir); }
  else { have = v; if (fir > have) fir = have; }
  if (!hasFir) fir = 0;
  saveCounts([{ item, have, fir }]);
}

function seedFromTicks() {
  const changes = [];
  for (const [item, list] of M.reqsByItem) {
    if (M.counts[item]) continue;
    let fir = 0, plain = 0;
    for (const x of list) { const t = M.ttTicked(x.r); if (x.r.fir) fir += t; else plain += t; }
    changes.push({ item, have: fir + plain, fir });
  }
  if (changes.length) saveCounts(changes);
}

function toast(title, text, bad) {
  const el = document.createElement('div');
  el.className = 'toast' + (bad ? ' bad' : '');
  el.innerHTML = `<b>${esc(title)}</b><br>${esc(text)}`;
  document.body.appendChild(el);
  setTimeout(() => el.remove(), 9000);
}

function showStashEvents() {
  const ev = (S.stash && S.stash.events) || [];
  const last = store.get(mine('lastEvent'), 0);
  const fresh = ev.filter(e => e.at > last);
  if (!fresh.length) return;
  store.set(mine('lastEvent'), Math.max(...fresh.map(e => e.at)));
  for (const e of fresh) {
    const used = e.used.map(u => `${itemOf(u.item).short || itemOf(u.item).name} ×${u.count}`).join(', ');
    toast(`${e.label} built`, used ? `Took ${used} off your stash counts.` : 'Nothing counted was used.');
  }
}

function render(force) {
  const app = document.getElementById('app');
  const act = document.activeElement;
  const typing = act && act.tagName === 'INPUT' && app.contains(act);
  if (typing && !force) { S.pendingRender = true; return; }
  S.pendingRender = false;
  const focusKey = typing ? (act.dataset.key ? `input[data-key="${act.dataset.key}"]` : act.hasAttribute('data-search') ? 'input[data-search]' : null) : null;
  document.querySelectorAll('[data-tab]').forEach(b => b.setAttribute('aria-selected', String(b.dataset.tab === S.tab)));
  if (!S.game || !S.prog) return;
  const p = S.prog;
  document.getElementById('who').innerHTML = `<b>${esc(p.displayName || 'PMC')}</b> · level ${p.playerLevel} · ${esc(p.pmcFaction || '')} · ${MODE_LABEL[S.me.mode] || 'PvP'}`;
  renderAccount();
  document.getElementById('sync').innerHTML = `<span class="dot ${S.progErr ? 'err' : ''}"></span>
    <span title="${esc(S.progErr || '')}">synced ${ago(S.fetchedAt)}${S.remaining ? ` · ${S.remaining} reads left today` : ''}</span>
    <button id="refresh" title="Pull your latest progress from TarkovTracker">Refresh</button>`;

  const ready = M.stations.filter(x => x.state === 'ready');
  const banner = ready.length ? `<div class="banner"><b>Ready to build:</b> ${ready.map(x => `<span class="chip">${esc(x.s.name)} ${x.next.level}</span>`).join('')}
    ${S.tab !== 'hideout' ? '<a href="#" data-tab="hideout" class="muted" style="margin-left:auto">Open hideout →</a>' : ''}</div>` : '';

  const writeNote = S.me.write && !store.get(mine('writeOk'), false) ? `<div class="banner warn">
    <span><b>Heads-up:</b> this token can also <i>change</i> your TarkovTracker progress. This app only reads it, so a read-only token is safer.
    ${S.me.multi ? 'Make one on TarkovTracker with only the permission to read progress, then sign out and back in with it.' : 'Make one on TarkovTracker with only the permission to read progress and put it in TT_TOKEN.'}</span>
    <button class="btn" id="write-ok" style="margin-left:auto">Got it</button></div>` : '';

  const y = scrollY;
  app.innerHTML = writeNote + (S.tab === 'stash' ? '' : banner) +
    (S.tab === 'hideout' ? renderHideout() : S.tab === 'stash' ? renderStash() : renderBriefing());
  if (S.tab === 'stash') applySearch();
  scrollTo(0, y);
  if (focusKey) { const el = app.querySelector(focusKey); if (el) { el.focus(); if (el.type === 'number') el.select(); } }
  const n = document.getElementById('notif');
  if (n && 'Notification' in window) {
    n.innerHTML = Notification.permission === 'granted' ? '<span class="muted">Desktop notifications are on: you\'ll get one when an upgrade becomes ready while this tab is open.</span>'
      : Notification.permission === 'denied' ? '<span class="muted">Notifications are blocked for this page in your browser settings.</span>'
      : '<button class="more" style="border:1px solid var(--line);border-radius:6px" id="notif-on">Notify me when an upgrade becomes ready</button>';
  }
}

function checkReminders() {
  const ready = M.stations.filter(x => x.state === 'ready').map(x => x.next.id);
  const prev = store.get(mine('ready'), null);
  store.set(mine('ready'), ready);
  if (prev == null) return;
  const fresh = M.stations.filter(x => x.state === 'ready' && !prev.includes(x.next.id));
  if (!fresh.length) return;
  const text = fresh.map(x => `${x.s.name} ${x.next.level}`).join(', ');
  toast('Ready to build', text);
  if ('Notification' in window && Notification.permission === 'granted') new Notification('Hideout upgrade ready', { body: text });
}

// ---------- data ----------
async function loadProgress(force) {
  try {
    const j = await api('/api/progress' + (force ? '?refresh' : ''));
    S.prog = j.data; S.fetchedAt = j.fetchedAt; S.progErr = j.error; S.remaining = j.remaining; S.stash = j.stash;
    return true;
  } catch (e) {
    S.progErr = e.message;
    if (e.login) return false;
    if (!S.prog) document.getElementById('app').innerHTML = `<div class="notice">Couldn't load your progress: ${esc(e.message)}${
      S.me && !S.me.multi ? '<br><br>Is your token in <code>TT_TOKEN</code> or <code>token.txt</code>?' : ''}</div>`;
    return false;
  }
}
async function refresh(force) {
  if (await loadProgress(force) && S.game) { buildModel(); checkReminders(); showStashEvents(); }
  render();
}
// ---------- account ----------
function showLogin(msg) {
  S.game = S.prog = null; S.stash = null;
  document.getElementById('who').innerHTML = '';
  document.getElementById('sync').innerHTML = '';
  document.getElementById('acct').innerHTML = '';
  document.querySelector('.tabs').hidden = true;
  const me = S.me || {};
  document.getElementById('app').innerHTML = `
  <div class="login">
    <h1>Sign in</h1>
    <p>Sign in with your own <a href="https://tarkovtracker.org" target="_blank" rel="noopener" style="color:var(--accent)">TarkovTracker</a> API token.
      You'll get a raid briefing from your quests and your own hideout stash counts.</p>
    <form id="login-form" autocomplete="off">
      <label>TarkovTracker token
        <input type="password" name="token" required placeholder="PVP_… or PVE_…" spellcheck="false"></label>
      ${me.inviteRequired ? '<label><span>Invite code <span class="muted">(only needed the first time)</span></span><input type="text" name="invite" placeholder="from the person who runs this server" spellcheck="false"></label>' : ''}
      <button class="btn primary" type="submit">Sign in</button>
      <div class="err-line" id="login-err">${esc(msg && msg !== 'Sign in first.' ? msg : '')}</div>
    </form>
    <details>
      <summary>How do I get a token?</summary>
      <ol>
        <li>Sign in on <a href="https://tarkovtracker.org" target="_blank" rel="noopener">tarkovtracker.org</a> and open your settings.</li>
        <li>Create an API token for the mode you play (PvP or PvE).</li>
        <li>Give it <b>only</b> the permission to read your progress. This app never changes anything on TarkovTracker${me.readOnlyRequired ? ', and this server only accepts read-only tokens' : ''}.</li>
        <li>Copy the token and paste it above.</li>
      </ol>
    </details>
    <p class="muted small">Your token is kept in a secure cookie in this browser only. The server uses it to read your progress from TarkovTracker
      and never writes it down. Your stash counts are saved on this server; you can download or delete them at any time from the ⋯ menu.</p>
  </div>`;
  const f = document.getElementById('login-form');
  f.token.focus();
  f.addEventListener('submit', async ev => {
    ev.preventDefault();
    const btn = f.querySelector('button'), err = document.getElementById('login-err');
    btn.disabled = true; btn.textContent = 'Checking with TarkovTracker…'; err.textContent = '';
    try {
      await api('/api/login', { json: { token: f.token.value.trim(), invite: f.invite ? f.invite.value.trim() : '' } });
      f.token.value = '';
      document.querySelector('.tabs').hidden = false;
      document.getElementById('app').innerHTML = '<div class="notice">Loading game data and your progress…</div>';
      await boot();
    } catch (e) {
      err.textContent = e.message;
      btn.disabled = false; btn.textContent = 'Sign in';
    }
  });
}

function renderAccount() {
  const el = document.getElementById('acct');
  if (el.querySelector('details[open]')) return; // don't close it under the user's cursor
  el.innerHTML = `<details><summary title="Account and backups">⋯</summary><div class="menu-body">
    <a class="btn" href="/api/stash/export" download>Download a backup of my counts</a>
    <button class="btn" id="import">Restore counts from a backup</button>
    ${S.me.multi ? `<hr><button class="btn" id="logout">Sign out</button>
    <button class="btn danger" id="delete-me">Delete my data from this server</button>` : ''}
  </div></details>`;
}

async function importBackup(file) {
  let data;
  try { data = JSON.parse(await file.text()); } catch { toast('Could not restore', 'That file isn\'t a stash backup.', true); return; }
  if (S.me.mode && data.mode && data.mode !== S.me.mode &&
      !confirm(`This backup is from ${MODE_LABEL[data.mode] || data.mode}, but you're signed in for ${MODE_LABEL[S.me.mode]}. Restore it anyway?`)) return;
  if (!confirm('Replace all your current stash counts with the ones in this backup?')) return;
  try {
    const r = await api('/api/stash/import', { json: { items: data.items } });
    S.stash = r.stash; buildModel(); render(true);
    toast('Counts restored', `${r.imported} item${r.imported === 1 ? '' : 's'} restored${r.skipped ? `, ${r.skipped} skipped (no longer in the game data)` : ''}.`);
  } catch (e) { if (!e.login) toast('Could not restore', e.message, true); }
}

async function signOut() {
  try { await api('/api/logout', { json: {} }); } catch {}
  S.me = { ...S.me, loggedIn: false, write: false };
  showLogin();
}

async function deleteMe() {
  if (!confirm('Delete your stash counts from this server and sign out? Download a backup first if you might want them back. Your TarkovTracker progress is not touched.')) return;
  try {
    await api('/api/account/delete', { json: {} });
    S.me = { ...S.me, loggedIn: false, write: false };
    showLogin('Your data was deleted from this server.');
  } catch (e) { if (!e.login) toast('Could not delete', e.message, true); }
}

let polling = false;
async function boot() {
  try {
    S.me = await api('/api/me');
  } catch (e) {
    document.getElementById('app').innerHTML = `<div class="notice">Couldn't reach the server: ${esc(e.message)}</div>`;
    return;
  }
  if (!S.me.loggedIn) { if (S.me.multi) showLogin(); return; }
  try {
    S.game = await api('/api/game');
  } catch (e) {
    if (e.login) return;
    document.getElementById('app').innerHTML = `<div class="notice">Couldn't load game data from tarkov.dev: ${esc(e.message)}</div>`;
    return;
  }
  await refresh(false);
  if (polling) return;
  polling = true;
  setInterval(() => { if (!document.hidden && S.me.loggedIn) refresh(false); }, 60 * 1000);
  document.addEventListener('visibilitychange', () => { if (!document.hidden && S.me.loggedIn && Date.now() - S.fetchedAt > 60 * 1000) refresh(false); });
  setInterval(() => { if (!document.hidden && S.prog && S.me.loggedIn) { const el = document.querySelector('#sync span[title]'); if (el) el.textContent = `synced ${ago(S.fetchedAt)}${S.remaining ? ` · ${S.remaining} reads left today` : ''}`; } }, 15000);
}

document.addEventListener('click', async e => {
  const menu = document.querySelector('#acct details[open]');
  if (menu && !menu.contains(e.target)) menu.open = false;
  const t = e.target.closest('[data-tab],[data-map],[data-expand],[data-hfilter],[data-scope],[data-step],#seed,#refresh,#notif-on,#write-ok,#import,#logout,#delete-me');
  if (!t) return;
  if (t.id === 'write-ok') { store.set(mine('writeOk'), true); render(); return; }
  if (t.id === 'import') { document.getElementById('import-file').click(); return; }
  if (t.id === 'logout') { await signOut(); return; }
  if (t.id === 'delete-me') { await deleteMe(); return; }
  if (t.dataset.step) {
    const e0 = M.counts[t.dataset.item] || { have: 0, fir: 0 };
    setCount(t.dataset.item, t.dataset.field, (e0[t.dataset.field] || 0) + Number(t.dataset.step));
    return;
  }
  if (t.id === 'seed') { seedFromTicks(); return; }
  if (t.dataset.scope) { S.scope = t.dataset.scope; store.set('scope', S.scope); buildModel(); render(); return; }
  if (t.dataset.tab) { e.preventDefault(); S.tab = t.dataset.tab; store.set('tab', S.tab); history.replaceState(null, '', '#' + S.tab); scrollTo(0, 0); render(); }
  else if (t.dataset.map) { S.map = t.dataset.map; store.set('map', S.map); render(); }
  else if (t.dataset.expand) { S.expand[t.dataset.expand] = !S.expand[t.dataset.expand]; render(); }
  else if (t.dataset.hfilter) { S.hideFilter = t.dataset.hfilter; store.set('hideFilter', S.hideFilter); render(); }
  else if (t.id === 'refresh') { t.textContent = '…'; await refresh(true); }
  else if (t.id === 'notif-on') { await Notification.requestPermission(); render(); }
});
document.addEventListener('change', e => {
  const el = e.target;
  if (el.matches && el.matches('#app input[data-item]')) {
    const cur = (M.counts[el.dataset.item] || {})[el.dataset.field];
    if (el.value === '' && cur == null) return;
    if (Number(el.value) !== cur) setCount(el.dataset.item, el.dataset.field, el.value);
  }
});
document.addEventListener('input', e => {
  if (e.target.matches && e.target.matches('#app input[data-search]')) { S.stashQuery = e.target.value; applySearch(); }
});
document.addEventListener('keydown', e => {
  // Enter jumps to the next count box, like a spreadsheet
  if (e.key !== 'Enter' || !e.target.matches || !e.target.matches('#app input[data-item]')) return;
  e.preventDefault();
  const boxes = [...document.querySelectorAll('#app input[data-item]')].filter(b => b.offsetParent);
  const nextBox = boxes[boxes.indexOf(e.target) + 1];
  e.target.dispatchEvent(new Event('change', { bubbles: true }));
  setTimeout(() => { const k = nextBox && nextBox.dataset.key; const n = k && document.querySelector(`input[data-key="${k}"]`); if (n) { n.focus(); n.select(); } }, 0);
});
document.addEventListener('change', e => {
  if (e.target.id === 'import-file' && e.target.files[0]) { importBackup(e.target.files[0]); e.target.value = ''; }
});
document.addEventListener('focusout', () => { setTimeout(() => { if (S.pendingRender) render(); }, 0); });
boot();
