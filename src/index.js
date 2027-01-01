/* Rattle play counts. One table: a number per day, per kind of event. No row describes a person or a visit. */
const EVENT = /^(v\|(new|old|day|week|long)|link|share|cs|cf|s\|(day|dayl|sat|late)|s\|(solo\|G\|0|pass\|G\|[2-8]|live\|G\|([1-9]|1[0-2]))|f\|(solo|pass|live|day|dayl|sat|late)|q\|(solo|pass|live|day|dayl|sat|late)\|[eml]|w\|(day|solo|pass|live)\|([5-9]\|[456]|18\|0)\|\d\d?)$/.source
  .replaceAll('G', '(hunt\\|[456]\\|(60|90|120|150|180)\\|[bB]?l?s?e?|(ladder|sudden)\\|[456]\\|0\\||run\\|0\\|0\\|)');
const VALID = new RegExp(EVENT), MIN = 12, KEEP = 180 * 86400;
const enc = new TextEncoder(), DAY = 864e5, iso = t => new Date(t).toISOString().slice(0, 10);
let ready;
const setup = env => ready ??= env.DB.batch([
  env.DB.prepare('CREATE TABLE IF NOT EXISTS totals (day TEXT NOT NULL, test INTEGER NOT NULL, event TEXT NOT NULL, n INTEGER NOT NULL, PRIMARY KEY (day, test, event)) WITHOUT ROWID'),
  env.DB.prepare('CREATE TABLE IF NOT EXISTS tries (hour INTEGER PRIMARY KEY, n INTEGER NOT NULL)'),
  env.DB.prepare('CREATE TABLE IF NOT EXISTS fixes (id TEXT PRIMARY KEY)'),
  // once only: take out the one pretend solo game sent on 2026-12-29 to check the counter. Everyone else's rounds stay
  env.DB.prepare("UPDATE totals SET n = n - 1 WHERE test = 1 AND day = '2026-12-29' AND event IN ('s|solo|hunt|4|120|b|0', 'f|solo') AND NOT EXISTS (SELECT 1 FROM fixes WHERE id = 'pretend-solo')"),
  env.DB.prepare("INSERT OR IGNORE INTO fixes VALUES ('pretend-solo')"),
  env.DB.prepare('DELETE FROM totals WHERE n < 1'),
]).catch(e => { ready = null; throw e; });

// words found on a ladder, w|who|words in it|board size|words found: nobody finds more words than it has
const ladderOk = e => { const [a, , of, , k] = e.split('|'); return a !== 'w' || +k <= +of; };

async function count(req, env) {
  const none = s => new Response(null, { status: s });
  const text = await req.text(); if (text.length > 2000) return none(413);
  let b; try { b = JSON.parse(text); } catch { return none(400); }
  if (!b || !Array.isArray(b.events) || !b.events.length || b.events.length > 5 || !b.events.every(e => typeof e === 'string' && VALID.test(e) && ladderOk(e))) return none(400);
  // the player's own date, as long as it is a date somewhere on earth right now
  const now = Date.now(), days = [iso(now - DAY), iso(now), iso(now + DAY)], day = days.includes(b.day) ? b.day : days[1];
  await setup(env);
  const q = env.DB.prepare('INSERT INTO totals (day, test, event, n) VALUES (?, ?, ?, 1) ON CONFLICT (day, test, event) DO UPDATE SET n = n + 1');
  await env.DB.batch(b.events.map(e => q.bind(day, b.test === true ? 1 : 0, e)));
  return none(204);
}

/* ---------- the password ---------- */
const hmac = async (key, msg) => new Uint8Array(await crypto.subtle.sign('HMAC', await crypto.subtle.importKey('raw', enc.encode(key), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']), enc.encode(msg)));
const hex = b => [...b].map(x => x.toString(16).padStart(2, '0')).join('');
const same = (a, b) => { let d = a.length ^ b.length; for (let i = 0; i < a.length; i++) d |= a[i] ^ b[i]; return d === 0; };
async function signedIn(req, env) {
  const m = /(?:^|;\s*)__Host-stats=(\d+)\.([0-9a-f]{64})/.exec(req.headers.get('cookie') || '');
  if (!m || +m[1] < Date.now() / 1000) return false;
  return same(enc.encode(m[2]), enc.encode(hex(await hmac(env.STATS_PASSWORD, 'cookie ' + m[1]))));
}
async function login(req, env) {
  await setup(env);
  const hour = Math.floor(Date.now() / 36e5), row = await env.DB.prepare('SELECT n FROM tries WHERE hour = ?').bind(hour).first();
  if (row?.n >= 30) return page(form('Too many wrong passwords. Try again in an hour.'), 429);
  const given = String((await req.formData()).get('password') || '').trim(), r = hex(crypto.getRandomValues(new Uint8Array(16)));
  if (!same(await hmac(r, given), await hmac(r, env.STATS_PASSWORD))) {
    await env.DB.batch([env.DB.prepare('DELETE FROM tries WHERE hour < ?').bind(hour), env.DB.prepare('INSERT INTO tries VALUES (?, 1) ON CONFLICT (hour) DO UPDATE SET n = n + 1').bind(hour)]);
    return page(form('That password isn’t right.'), 401);
  }
  const until = Math.floor(Date.now() / 1000) + KEEP;
  return new Response(null, { status: 303, headers: { location: '/', 'set-cookie': `__Host-stats=${until}.${hex(await hmac(env.STATS_PASSWORD, 'cookie ' + until))}; Path=/; Max-Age=${KEEP}; Secure; HttpOnly; SameSite=Lax` } });
}
const form = (msg = '') => `<main class="in"><h1>Rattle stats</h1><form method="post" action="/login"><input name="username" value="rattle" autocomplete="username" hidden><label for="p">Password</label><input id="p" name="password" type="password" autocomplete="current-password" required autofocus><p class="err" role="status">${msg}</p><button>Open</button></form></main>`;

/* ---------- the page ---------- */
const NAMES = { live: 'Play together', solo: 'Solo', day: 'Daily puzzle', dayl: 'Daily ladder', sat: 'Saturday challenge', late: 'Catch-up dailies', pass: 'Pass the phone' };
const num = n => n.toLocaleString('en-US'), pct = (a, b) => b ? Math.round(100 * a / b) + '%' : 'None yet';
const nice = d => new Date(d + 'T12:00Z').toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });
const bar = (name, parts, max, text) => `<div class="row"><div class="lab"><span>${name}</span><span class="val">${text}</span></div><div class="track">${parts.map((v, i) => v ? `<i class="c${i}" style="width:${100 * v / max}%"></i>` : '').join('')}</div></div>`;
const bars = rows => { const max = Math.max(1, ...rows.map(r => r[1])); return `<div class="bars">${rows.map(([k, v]) => bar(k, [v], max, num(v))).join('')}</div>`; };
const key = names => `<div class="key">${names.map((n, i) => `<span><i class="c${i}"></i>${n}</span>`).join('')}</div>`;

/* words found per ladder. rows: {who, of, size, k, n}, n tries that found k of the ladder's words */
const GOAL = 3, one = x => (Math.round(x * 10) / 10).toFixed(1);
const sum = rows => { const t = rows.reduce((a, r) => a + r.n, 0); return { t, avg: t ? rows.reduce((a, r) => a + r.k * r.n, 0) / t : 0, got: i => rows.reduce((a, r) => a + (r.k >= i ? r.n : 0), 0) }; };
const tries = n => `${num(n)} ${n === 1 ? 'try' : 'tries'}`;
function ladderCards(W) {
  const own = W.filter(r => r.who !== 'live'), live = W.filter(r => r.who === 'live'), five = own.filter(r => r.of === 5), A = sum(five);
  const steps = (rows, of) => { const s = sum(rows); return `<div class="bars">${Array.from({ length: of }, (_, i) => bar(`${i + 3} letters`, [s.got(i + 1)], s.t, `${pct(s.got(i + 1), s.t)}, ${num(s.got(i + 1))} of ${num(s.t)}`)).join('')}</div>`; };
  const stuck = (rows, of) => { const s = sum(rows), at = Array.from({ length: of }, (_, i) => (i ? s.got(i) : s.t) - s.got(i + 1)), top = Math.max(...at); return !top ? 'Everyone has reached the top.' : at.filter(x => x === top).length > 1 ? 'No single word stops people most.' : `Most get stuck on the <b>${at.indexOf(top) + 3}-letter word</b>: ${num(top)} of ${tries(s.t)} ended there.`; };
  const split = (list, of) => list.filter(([, rows]) => rows.length).map(([name, rows]) => { const s = sum(rows); return bar(name, [s.avg], of, `${one(s.avg)} of ${of}, ${tries(s.t)}`); }).join('');
  const out = [card('Words found on 5-word ladders', 'Finished rounds only. Solo, Pass the phone and the 5-word dailies, catch-ups included.', A.t ? `<p><span class="num">${one(A.avg)}</span> of 5 on average, from ${tries(A.t)}. ${Math.abs(A.avg - GOAL) < .25 ? 'That’s about your goal of 3.' : A.avg > GOAL ? 'That’s above your goal of 3.' : 'That’s below your goal of 3.'}${A.t < 30 ? ' It’s still a small number of tries, so it can move a lot.' : ''}</p><p>${stuck(five, 5)}</p><h3>Found each word</h3>${steps(five, 5)}<h3>Average by board and kind</h3><div class="bars">${split([...[4, 5, 6].map(z => [`${z} × ${z}`, five.filter(r => r.size === z)]), ['Daily ladder', five.filter(r => r.who === 'day')], ['Solo', five.filter(r => r.who === 'solo')], ['Pass the phone', five.filter(r => r.who === 'pass')]], 5)}</div>` : '<p>Nobody has finished one in this period yet.</p>', 1)];
  for (const [of, name] of [[6, 'Thursday ladder, 6 words on 5 × 5'], [7, 'Friday ladder, 7 words on 6 × 6']]) { const rows = own.filter(r => r.of === of), s = sum(rows); if (s.t) out.push(card(name, '', `<p><b>${one(s.avg)}</b> of ${of} on average, from ${tries(s.t)}.</p><p>${stuck(rows, of)}</p>${steps(rows, of)}`)); }
  const run = own.filter(r => r.of === 18), R = sum(run);
  if (R.t) out.push(card('Ladder run, 18 words on 3 boards', 'Solo, Pass the phone and the Saturday challenge.', `<p><b>${one(R.avg)}</b> of 18 on average, from ${tries(R.t)}.</p><div class="bars">${[['Finished board 1', 5], ['Finished board 2', 11], ['Finished all three', 18]].map(([n, i]) => bar(n, [R.got(i)], R.t, `${pct(R.got(i), R.t)}, ${num(R.got(i))} of ${num(R.t)}`)).join('')}</div>`));
  if (live.length) out.push(card('Ladders in Play together', 'Kept apart, because a round of 5 words ends for everyone once one player finishes.', `<div class="bars">${split([['5-word ladders', live.filter(r => r.of === 5)]], 5)}${split([['Ladder run', live.filter(r => r.of === 18)]], 18)}</div>`));
  return out.join('');
}
const card = (title, about, body, wide) => `<section class="card${wide ? ' wide' : ''}"><h2>${title}</h2>${about ? `<p class="soft">${about}</p>` : ''}${body}</section>`;

async function stats(req, env) {
  await setup(env);
  const u = new URL(req.url), test = u.searchParams.get('test') === '1' ? 1 : 0, span = [7, 14, 30, 90].find(n => n === +u.searchParams.get('days')) || 14;
  const end = Date.now(), days = Array.from({ length: span }, (_, i) => iso(end - (span - 1 - i) * DAY));
  const { results } = await env.DB.prepare('SELECT day, event, n FROM totals WHERE test = ? AND day >= ?').bind(test, days[0]).all();
  if (results.some(r => r.day > days.at(-1))) days.push(iso(end + DAY)); // it is already tomorrow for some players
  const W = [], T = {}, add = (k, n) => T[k] = (T[k] || 0) + n, by = Object.fromEntries(days.map(d => [d, { new: 0, back: 0 }]));
  for (const { day, event, n } of results) {
    const [a, m, k, size, secs, x, g] = event.split('|');
    if (a === 'v') { add(event, n); if (by[day]) by[day][m === 'new' ? 'new' : 'back'] += n; }
    else if (a === 's') { add('s|' + m, n); if (k) { add('k|' + k, n); if (+size) add('z|' + size, n); if (k === 'hunt') { add('t|' + secs, n); for (const c of x) add('x|' + c, n); } if (m === 'live') add('g|' + Math.min(6, +g), n); } }
    else { add(event, n); if (a === 'w') W.push({ who: m, of: +k, size: +size, k: +secs, n }); }
  }
  const t = k => T[k] || 0, modes = Object.keys(NAMES).map(m => ({ m, name: NAMES[m], s: t('s|' + m), f: Math.min(t('f|' + m), t('s|' + m)), q: ['e', 'm', 'l'].map(p => t(`q|${m}|${p}`)) })).filter(r => r.s || r.q.some(Boolean)).sort((a, b) => b.s - a.s);
  const S = modes.reduce((a, r) => a + r.s, 0), F = modes.reduce((a, r) => a + r.f, 0), nw = t('v|new'), bk = ['old', 'day', 'week', 'long'].reduce((a, k) => a + t('v|' + k), 0);
  const began = days.findIndex(d => by[d].new + by[d].back), open = began < 0 ? 1 : days.length - began; // days since counting began, within this period
  const link = (d, x, label, on) => `<a href="/?days=${d}${x ? '&test=1' : ''}"${on ? ' aria-current="page"' : ''}>${label}</a>`;
  const maxD = Math.max(1, ...Object.values(by).map(d => d.new + d.back)), step = Math.ceil(days.length / 7);
  const chart = `<div class="cols" role="img" aria-label="${days.map(d => `${nice(d)}: ${by[d].back} back, ${by[d].new} new`).join('. ')}">${days.map((d, i) => `<div><b>${days.length <= 14 && by[d].new + by[d].back ? by[d].new + by[d].back : ''}</b><i class="c1" style="height:${150 * by[d].new / maxD}px"></i><i class="c0" style="height:${150 * by[d].back / maxD}px"></i><span>${(days.length - 1 - i) % step ? '' : nice(d)}</span></div>`).join('')}</div>
   <details><summary>Day by day</summary><table><thead><tr><th>Day</th><th>Back again</th><th>First visit</th></tr></thead><tbody>${days.slice().reverse().map(d => `<tr><td>${nice(d)}</td><td>${by[d].back}</td><td>${by[d].new}</td></tr>`).join('')}</tbody></table></details>`;
  const maxS = Math.max(1, ...modes.map(r => r.s)), qs = modes.filter(r => r.q.some(Boolean)), maxQ = Math.max(1, ...qs.map(r => r.q[0] + r.q[1] + r.q[2])), worst = modes.filter(r => r.s >= 10 && r.f < r.s).sort((a, b) => a.f / a.s - b.f / b.s)[0];
  return page(`<main><header>${test ? '<p class="test">Test copy only. These aren’t real players.</p>' : ''}<h1>What Rattle players do most</h1>
  <p>${S ? `<b>${modes[0].name}</b> is the most played, with <b>${num(modes[0].s)}</b> of <b>${num(S)}</b> games.${worst ? ` <b>${worst.name}</b> is the one people leave unfinished most often.` : ''}` : 'No games counted in this period yet.'}</p>
  <nav>${[7, 14, 30, 90].map(d => link(d, test, d + ' days', d === span)).join('')}<span class="gap"></span>${link(span, 0, 'Real game', !test)}${link(span, 1, 'Test copy', !!test)}</nav></header>
  <div class="kpis">${[['Games started', num(S), `last ${span} days`], ['Games finished', pct(F, S), 'of games started'], ['Phones a day', num(Math.round((nw + bk) / open * 10) / 10), 'on average'], ['Had played before', pct(bk, nw + bk), 'of daily phone visits']].map(([a, b, c]) => `<div class="card"><span>${a}</span><span class="num">${b}</span><span class="soft">${c}</span></div>`).join('')}</div>
  <div class="grid">${card('What people play', 'Rounds started, split into finished and not finished. A Play together round counts once, however many phones are in it.', modes.length ? key(['Finished', 'Not finished']) + `<div class="bars">${modes.map(r => bar(r.name, [r.f, r.s - r.f], maxS, `${num(r.s)} started, ${num(r.s - r.f)} not finished`)).join('')}</div>` : '<p>Nothing yet.</p>', 1)}
  ${card('New and returning phones each day', '', key(['Back again', 'First visit']) + chart, 1)}
  ${card('Where people quit', 'Phones that left a game early, by how far in they were.', qs.length ? key(['First third', 'Middle', 'Last third']) + `<div class="bars">${qs.map(r => bar(r.name, r.q, maxQ, r.q.map(num).join(' / '))).join('')}</div>` : '<p>Nobody yet.</p>')}
  ${card('How soon people come back', 'Returning visits, by time since that phone last opened Rattle.', bars([['The day before', t('v|day')], ['2 to 7 days', t('v|week')], ['Over a week', t('v|long')], ['Played before counting began', t('v|old')]]))}
  ${card('Play together group size', 'Rounds, by number of phones when the round started.', bars([['1 phone', t('g|1')], ['2 phones', t('g|2')], ['3 phones', t('g|3')], ['4 phones', t('g|4')], ['5 phones', t('g|5')], ['6 or more', t('g|6')]].filter((r, i) => i || r[1])))}
  ${card('Shares and challenge links', 'Links to a daily count as that daily once opened, so only other challenge games are in the last two rows.', bars([['Share button tapped', t('share')], ['Challenge links opened', t('link')], ['Challenge games started', t('cs')], ['Challenge games finished', t('cf')]]))}</div>
  <header id="ladders"><h2>Ladders</h2><p class="soft">How many words each player found. Counting began January 1, 2027.</p></header>
  <div class="grid">${ladderCards(W)}</div>
  <header><h2>Settings people pick</h2><p class="soft">Play together, Solo and Pass the phone only, since the dailies have fixed settings.</p></header>
  <div class="grid">${card('Game', '', bars([['Word hunt', t('k|hunt')], ['Secret word ladder', t('k|ladder')], ['Ladder run', t('k|run')], ['Survival', t('k|sudden')]]))}
  ${card('Board size', 'Ladder run is left out because it uses all three.', bars([4, 5, 6].map(z => [`${z} × ${z}`, t('z|' + z)])))}
  ${card('Word hunt round length', '', bars([60, 90, 120, 150, 180].map(z => [z + ' seconds', t('t|' + z)])))}
  ${card('Word hunt extras switched on', 'A game can have several, so these overlap.', bars([['Bonus tiles, normal', t('x|b')], ['Bonus tiles, more', t('x|B')], ['Secret word', t('x|s')], ['Long game', t('x|l')], ['Steal', t('x|e')]]))}</div>
  <footer class="soft"><p>These are totals, so nobody can be picked out of them. They count phones, not people, and miss anyone who switched counting off or was offline.</p><p><a href="/try/">Open the test copy of the game</a></p><form method="post" action="/logout"><button class="quiet">Sign out</button></form></footer></main>`);
}

const CSS = `:root{color-scheme:light dark;--bg:light-dark(#faf7f0,#17201b);--panel:light-dark(#fff,#212c26);--ink:light-dark(#231b12,#f3ecdc);--soft:light-dark(#655c50,#b8b9a9);--line:light-dark(#e3dbcb,#38463d);--track:light-dark(#eee8db,#2f3b34);--k0:light-dark(#1b7f5f,#2f9e78);--k1:light-dark(#d98a1f,#d08a2c);--k2:light-dark(#7a56b0,#a283d6)}
*{box-sizing:border-box;min-width:0}[hidden]{display:none!important}body{margin:0;background:var(--bg);color:var(--ink);font:16px/1.5 system-ui,sans-serif}main{max-width:1080px;margin:auto;padding:24px 16px 48px;display:grid;gap:24px}h1{font-size:clamp(28px,6vw,40px);line-height:1.1;margin:0}h2{font-size:18px;margin:0}h3{font-size:16px;margin:4px 0 0}p{margin:0;max-width:68ch}header{display:grid;gap:12px}.soft{color:var(--soft);font-size:15px}a{color:inherit}
nav{display:flex;flex-wrap:wrap;gap:8px}nav a{min-height:44px;display:inline-flex;align-items:center;padding:0 14px;border:1px solid var(--line);border-radius:10px;text-decoration:none}nav a[aria-current]{background:var(--ink);color:var(--bg)}.gap{flex:1}.test{justify-self:start;border:2px solid var(--k1);border-radius:10px;padding:8px 14px;font-weight:600}
.kpis{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:16px}.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,400px),1fr));gap:16px}.wide{grid-column:1/-1}.card{background:var(--panel);border:1px solid var(--line);border-radius:14px;padding:18px;display:grid;gap:12px;align-content:start}.num{font-size:32px;font-weight:650;line-height:1.1}
.bars{display:grid;gap:12px}.row{display:grid;gap:4px}.lab{display:flex;justify-content:space-between;gap:12px}.val{text-align:end;font-variant-numeric:tabular-nums}.track{display:flex;gap:2px;height:14px;background:var(--track);border-radius:0 4px 4px 0;overflow:hidden}.track i{height:100%}.c0{background:var(--k0)}.c1{background:var(--k1)}.c2{background:var(--k2)}.key{display:flex;flex-wrap:wrap;gap:4px 16px;font-size:15px}.key span{display:inline-flex;align-items:center;gap:6px}.key i{width:12px;height:12px;border-radius:3px}
.cols{display:flex;gap:3px;align-items:flex-end;height:200px;padding-bottom:24px;border-bottom:0}.cols>div{flex:1;display:flex;flex-direction:column;justify-content:flex-end;gap:2px;position:relative;text-align:center}.cols b{font-size:13px;font-weight:500}.cols i{display:block;border-radius:3px 3px 0 0;max-width:36px;width:100%;margin:0 auto}.cols span{position:absolute;top:100%;right:0;white-space:nowrap;font-size:13px;color:var(--soft)}
summary{cursor:pointer;padding:10px 0}table{border-collapse:collapse;width:100%;font-variant-numeric:tabular-nums}th,td{text-align:start;padding:6px 0;border-top:1px solid var(--line)}footer{display:grid;gap:12px}
.in{max-width:380px}.in form{display:grid;gap:10px}input{font:inherit;padding:12px;border:1px solid var(--soft);border-radius:10px;background:var(--panel);color:inherit;width:100%}button{font:inherit;font-weight:600;min-height:48px;border:0;border-radius:10px;background:var(--k0);color:#fff}.quiet{background:none;color:inherit;border:1px solid var(--line);padding:0 16px}.err{color:light-dark(#a3281c,#ff9a8a);min-height:1.5em}`;
const HEAD = { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'x-robots-tag': 'noindex', 'referrer-policy': 'same-origin', 'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'" };
const page = (body, status = 200) => new Response(`<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Rattle stats</title><style>${CSS}</style></head><body>${body}</body></html>`, { status, headers: HEAD });

export default {
  async fetch(req, env) {
    const { pathname } = new URL(req.url), post = req.method === 'POST';
    if (pathname === '/count') return post ? count(req, env) : new Response(null, { status: 405 });
    if (pathname === '/logout' && post) return new Response(null, { status: 303, headers: { location: '/', 'set-cookie': '__Host-stats=; Path=/; Max-Age=0; Secure; HttpOnly; SameSite=Lax' } });
    if (pathname !== '/' && pathname !== '/login') return new Response('Not found', { status: 404 });
    if (!env.STATS_PASSWORD || env.STATS_PASSWORD.length < MIN) return page(`<main class="in"><h1>Rattle stats</h1><p>The password isn’t set, or it’s shorter than ${MIN} characters. In Cloudflare, open this Worker, then Settings, then Variables and Secrets, and set STATS_PASSWORD.</p></main>`, 503);
    if (post && pathname === '/login') return login(req, env);
    return await signedIn(req, env) ? stats(req, env) : page(form());
  },
};
