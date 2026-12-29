/* Phone-to-phone messages for the website version of Rattle, with no accounts.
   Every phone in a party connects to the same free public MQTT relays over secure WebSockets. All relays carry
   every message, so the party keeps going while at least one of them works. Messages are encrypted with a key made
   from the party code, which keeps names and words out of casual view on a public relay (a 4-letter code is not a
   strong secret, so nothing sensitive belongs here).
   RattleNet.join(name) returns the small part of the Claude `room` interface that the game uses, plus send/onData. */
(() => {
  const RELAYS = ['wss://broker.emqx.io:8084/mqtt', 'wss://broker.hivemq.com:8884/mqtt', 'wss://test.mosquitto.org:8081/mqtt'];
  const BEAT = 3000, GONE = 16000;
  const hex = buf => [...new Uint8Array(buf)].map(x => x.toString(16).padStart(2, '0')).join('');
  const rnd = () => hex(crypto.getRandomValues(new Uint8Array(8)));

  async function join(name) {
    const enc = new TextEncoder(), dec = new TextDecoder(), me = rnd();
    const topic = 'rattle-try/' + hex(await crypto.subtle.digest('SHA-256', enc.encode('topic ' + name))).slice(0, 32);
    const key = await crypto.subtle.importKey('raw', await crypto.subtle.digest('SHA-256', enc.encode('key ' + name)), 'AES-GCM', false, ['encrypt', 'decrypt']);
    const peers = new Map([[me, { peer: me, sameTab: true, kind: 'viewer', presence: {}, seen: Infinity, n: 0 }]]);
    const seen = new Set(), peerFns = new Set(), dataFns = new Set();
    let n = Date.now(), dead = false, queued = 0, notifying = 0, all = [];

    const notify = () => { notifying ||= setTimeout(() => { notifying = 0; if (!dead) peerFns.forEach(f => f()); }, 0); };
    async function post(msg) {
      const iv = crypto.getRandomValues(new Uint8Array(12));
      const body = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, enc.encode(JSON.stringify({ p: me, n: ++n, ...msg }))));
      const out = new Uint8Array(12 + body.length); out.set(iv); out.set(body, 12);
      for (const c of all) if (c.connected) c.publish(topic, out);
    }
    const beat = () => post({ s: peers.get(me).presence });
    async function hear(bytes) {
      let m;
      try { m = JSON.parse(dec.decode(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: bytes.slice(0, 12) }, key, bytes.slice(12)))); } catch { return; }
      if (dead || !m || typeof m.p !== 'string' || typeof m.n !== 'number' || m.p === me) return;
      const id = m.p + m.n; if (seen.has(id)) return; seen.add(id); if (seen.size > 4000) seen.clear();
      if (m.bye) { if (peers.delete(m.p)) notify(); return; }
      if (m.d) { dataFns.forEach(f => f(m.d, m.p)); return; }
      if (!m.s || typeof m.s !== 'object') return;
      const old = peers.get(m.p);
      if (old && old.n > m.n) return;
      const same = old && JSON.stringify(old.presence) === JSON.stringify(m.s);
      peers.set(m.p, { peer: m.p, sameTab: false, kind: 'viewer', presence: same ? old.presence : m.s, seen: Date.now(), n: m.n });
      // a player who reloaded comes back as a new peer with the same id: drop the old one
      for (const [k, p] of peers) if (k !== m.p && k !== me && p.presence.id && p.presence.id === m.s.id && p.n < m.n) peers.delete(k);
      if (!old) beat(); // introduce ourselves to the newcomer
      if (!same) notify();
    }

    all = RELAYS.map(url => mqtt.connect(url, { clientId: 'rattle' + rnd(), clean: true, connectTimeout: 8000, reconnectPeriod: 2000, keepalive: 30 }));
    await new Promise((ok, no) => {
      const t = setTimeout(() => { dead = true; all.forEach(c => c.end(true)); no({ code: 'unavailable' }); }, 12000);
      all.forEach(c => {
        c.on('error', () => {});
        c.on('message', (_, b) => hear(b));
        c.on('connect', () => c.subscribe(topic, e => { if (e) return; clearTimeout(t); ok(); if (!dead) beat(); }));
      });
    });
    const timer = setInterval(() => {
      beat(); let ch = false;
      for (const [k, p] of peers) if (Date.now() - p.seen > GONE) { peers.delete(k); ch = true; }
      if (ch) notify();
    }, BEAT);
    // a phone that was locked wakes up with a dead socket: reconnect at once
    const back = () => { if (document.hidden) return; const now = Date.now(); for (const [k, p] of peers) if (k !== me) p.seen = now; all.forEach(c => { if (!c.connected) c.reconnect(); }); beat(); };
    document.addEventListener('visibilitychange', back);
    const bye = () => post({ bye: 1 });
    addEventListener('pagehide', bye);

    return {
      me,
      peers: () => [...peers.values()],
      async presence(patch) {
        const p = peers.get(me), s = { ...p.presence, ...patch };
        for (const k in s) if (s[k] === null) delete s[k];
        peers.set(me, { ...p, presence: s }); notify();
        queued ||= setTimeout(() => { queued = 0; if (!dead) beat(); }, 60);
      },
      onPeers(f) { peerFns.add(f); notify(); return () => peerFns.delete(f); },
      send: d => post({ d }),
      onData(f) { dataFns.add(f); return () => dataFns.delete(f); },
      async leave() {
        if (dead) return; await bye(); dead = true; clearInterval(timer);
        document.removeEventListener('visibilitychange', back); removeEventListener('pagehide', bye);
        setTimeout(() => all.forEach(c => c.end(true)), 300);
      },
    };
  }
  /* The daily leaderboard. Phones are rarely open at the same time, so each result is a retained message, which a relay
     keeps and hands to whoever subscribes later. Free relays may forget, so after connecting a phone fills in whatever
     it knows that a relay doesn't have. days: the dates to follow; heard(day, id, entry); known() -> [[day, id, entry]].
     The key is in this file, so treat everything here as public. */
  async function store(days, heard, known) {
    const enc = new TextEncoder(), dec = new TextDecoder(), 
      /* v2 since the letters changed, so a page from before can't add a score from a different board */
      root = d => 'rattle-try/' + (d.replace('L', '') < '2026-12-29' ? 'daily-v1/' : 'daily-v2/');
    const key = await crypto.subtle.importKey('raw', await crypto.subtle.digest('SHA-256', enc.encode('key daily')), 'AES-GCM', false, ['encrypt', 'decrypt']);
    async function seal(d, id, e) {
      const iv = crypto.getRandomValues(new Uint8Array(12));
      const body = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: enc.encode(d + '/' + id) }, key, enc.encode(JSON.stringify(e))));
      const out = new Uint8Array(12 + body.length); out.set(iv); out.set(body, 12); return out;
    }
    let dead = false;
    const all = RELAYS.map(url => mqtt.connect(url, { clientId: 'rattle' + rnd(), clean: true, connectTimeout: 8000, reconnectPeriod: 4000, keepalive: 30 }));
    const send = async (c, d, id, e) => { const m = await seal(d, id, e); if (!dead && c.connected) c.publish(root(d) + d + '/' + id, m, { retain: true, qos: 1 }); };
    await new Promise((ok, no) => {
      const t = setTimeout(() => { dead = true; all.forEach(c => c.end(true)); no({ code: 'unavailable' }); }, 12000);
      all.forEach(c => {
        const has = new Set();
        c.on('error', () => {});
        c.on('message', async (topic, b) => {
          const [d, id] = topic.split('/').slice(-2);
          if (dead || !b.length || b.length > 6000 || !days.includes(d)) return;
          try { const e = JSON.parse(dec.decode(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: b.slice(0, 12), additionalData: enc.encode(d + '/' + id) }, key, b.slice(12)))); has.add(d + '/' + id); if (!dead) heard(d, id, e); } catch {}
        });
        c.on('connect', () => has.clear() || c.subscribe(days.map(d => root(d) + d + '/+'), { qos: 1 }, e => {
          if (e) return; clearTimeout(t); ok();
          setTimeout(() => { if (!dead) for (const [d, id, x] of known()) if (!has.has(d + '/' + id)) send(c, d, id, x); }, 2000);
        }));
      });
    });
    return { put(d, id, e) { all.forEach(c => send(c, d, id, e)); }, close() { dead = true; all.forEach(c => c.end()); } };
  }
  window.RattleNet = { join, store };
})();
