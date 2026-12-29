/* Anonymous play counts for the website version of Rattle.
   Sends short codes such as "f|solo" to the counter, which only adds one to a daily total. Nothing sent says who is
   playing: no id, name, word or score. The date of the last visit stays on this phone, and only "first visit" or
   "back after a day" is sent. The player can switch it all off; then nothing is sent or kept. */
(() => {
  const URL_ = window.RATTLE_COUNT_URL, KEY = 'rattle.tally', TEN = 600000;
  const read = () => { try { return JSON.parse(localStorage.getItem(KEY)) || {}; } catch { return {}; } };
  const write = o => { try { localStorage.setItem(KEY, JSON.stringify(o)); } catch {} };
  const known = (() => { try { return ['rattle.cfg', 'rattle.rounds', 'rattle.mydays', 'rattle.best2', 'rattle.me'].some(k => localStorage.getItem(k) !== null); } catch { return false; } })();
  const pad = n => String(n).padStart(2, '0'), dayOf = d => d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate());
  let mine = null; // the game this page itself started or resumed

  function send(...events) {
    if (!URL_ || read().off) return;
    fetch(URL_, { method: 'POST', mode: 'no-cors', credentials: 'omit', keepalive: true, referrerPolicy: 'no-referrer',
      headers: { 'content-type': 'text/plain' }, body: JSON.stringify({ day: dayOf(new Date()), test: !!window.RATTLE_COUNT_TEST, events }) }).catch(() => {});
  }
  const third = p => p < 1 / 3 ? 'e' : p < 2 / 3 ? 'm' : 'l';
  const quit = g => { if (g && g.m !== 'chal') send('q|' + g.m + '|' + third(g.p || 0)); };
  function visit() {
    const o = read(), now = dayOf(new Date()); if (o.off || o.last === now) return;
    const gap = o.last ? Math.round((new Date(now + 'T12:00') - new Date(o.last + 'T12:00')) / 864e5) : 0;
    write({ ...o, last: now });
    send('v|' + (!o.last ? known ? 'old' : 'new' : gap <= 1 ? 'day' : gap <= 7 ? 'week' : 'long'));
  }
  window.RattleTally = {
    progress: () => null, // the game sets this: how far through the current game, 0 to 1
    get off() { return !!read().off; },
    set off(v) { mine = null; write(v ? { off: 1 } : {}); if (!v) visit(); },
    open() { const o = read(); if (o.game && Date.now() - o.game.at > TEN) { quit(o.game); write({ ...o, game: undefined }); } visit(); },
    send,
    /* a game begins on this phone. Coming back to the same one doesn't count twice. info null: someone else counts the start */
    begin(id, m, info) {
      const o = read(); if (o.off) return; mine = id;
      if (o.game?.id === id) return;
      quit(o.game); write({ ...o, game: { id, m, p: 0, at: Date.now() } });
      if (info) send(info);
    },
    end(count = true) { const o = read(), g = o.game; mine = null; if (!g) return; write({ ...o, game: undefined }); if (count) send(g.m === 'chal' ? 'cf' : 'f|' + g.m); },
    mark(p = this.progress()) { const o = read(); if (o.game && mine === o.game.id && p !== null) write({ ...o, game: { ...o.game, p, at: Date.now() } }); },
    /* back to the home screen. A daily can still be picked up again, so it is only marked */
    leave() { const o = read(), g = o.game; if (!g || mine !== g.id) return; if (/^(day|dayl|sat|late)$/.test(g.m)) return; mine = null; quit(g); write({ ...o, game: undefined }); },
  };
  document.addEventListener('visibilitychange', () => { if (document.hidden) window.RattleTally.mark(); else visit(); });
  addEventListener('pagehide', () => window.RattleTally.mark());
})();
