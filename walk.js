#!/usr/bin/env node
/* The walk: both pages in a real browser, every tab pressed, no errors.

   lint.js reads the code; this RUNS it. A render that throws on a tab is
   invisible to a linter and to node --check, and is the first thing a
   player would see.

   NEVER TOUCHES LIVE DATA. Every request that is not to this machine is
   aborted before it leaves, so Firebase, GHIN and the fonts are all
   unreachable. fbWrite refuses to write without a writeKey, and the
   writeKey only ever arrives FROM Firebase, so with Firebase unreachable
   nothing can be written even by a bug. The service worker is blocked so
   every run loads the files on disk, not a cached copy.

   Walks twice: as a player and as an admin (gl_user_prefs.adminMode), so
   the admin-only controls and the Debug tab are drawn too. Each tab is
   opened, left, and opened again with its element count compared - a
   screen that appends instead of replacing doubles on the second visit
   (rule 30e). */
const http = require('http');
const fs = require('fs');
const path = require('path');
const { chromium } = require('playwright');

const ROOT = __dirname;
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.json': 'application/json',
                '.png': 'image/png', '.css': 'text/css' };
const TABS = ['play', 'rsvp', 'roster', 'history', 'settings'];

/* Faults already in the live app when the walk went in, allowed BY NAME so
   the walk can gate everything else without being switched off (rule 28a).
   Each must still happen: a fault that stops happening fails the walk until
   it is taken off this list, so the list cannot rot.
   'who / tab: message' */
const KNOWN = [];

function serve() {
  const server = http.createServer((req, res) => {
    const rel = decodeURIComponent(req.url.split('?')[0]).replace(/^\/+/, '') || 'index.html';
    const file = path.join(ROOT, rel);
    if (!file.startsWith(ROOT) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
      res.writeHead(404); res.end(); return;
    }
    res.writeHead(200, { 'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream' });
    fs.createReadStream(file).pipe(res);
  });
  return new Promise(ok => server.listen(0, '127.0.0.1', () => ok(server)));
}

async function main() {
  const t0 = Date.now();
  const server = await serve();
  const base = 'http://127.0.0.1:' + server.address().port + '/';
  const browser = await chromium.launch();
  const failures = [];
  let blocked = 0;

  async function open(url, prefs) {
    const ctx = await browser.newContext({ viewport: { width: 390, height: 844 },
                                          serviceWorkers: 'block' });
    await ctx.route('**/*', route => {
      if (route.request().url().startsWith(base)) return route.continue();
      blocked++;
      return route.abort();
    });
    if (prefs) {
      await ctx.addInitScript(p => {
        localStorage.setItem('gl_user_prefs', JSON.stringify(p));
      }, prefs);
    }
    const page = await ctx.newPage();
    const errors = [];
    page.on('pageerror', e => errors.push('pageerror: ' + e.message));
    page.on('console', m => {
      // A blocked request logs "Failed to load resource" - that is the
      // block working, not the app failing.
      if (m.type() === 'error' && !/Failed to load resource|net::ERR_/.test(m.text())) {
        errors.push('console.error: ' + m.text());
      }
    });
    await page.goto(base + url);
    await page.waitForLoadState('load');
    await page.waitForTimeout(300);
    return { ctx, page, errors };
  }

  async function walkApp(who, prefs) {
    const { ctx, page, errors } = await open('index.html', prefs);
    const tabs = prefs && prefs.adminMode ? TABS.concat('debug') : TABS;
    const firstCount = {};
    for (const pass of [1, 2]) {
      for (const tab of tabs) {
        const before = errors.length;
        // A tab only redraws when marked dirty, so a bare second visit
        // redraws nothing and cannot see an append. Mark it the way a save
        // does, so the second visit is a real second render.
        if (pass === 2) await page.evaluate(t => markDirty(t), tab);
        await page.click('.nbtn[data-s="' + tab + '"]');
        await page.waitForTimeout(150);
        const state = await page.evaluate(t => {
          const s = document.getElementById('screen-' + t);
          return { active: !!s && s.classList.contains('active'),
                   els: s ? s.querySelectorAll('*').length : 0,
                   text: s ? s.innerText.trim().length : 0 };
        }, tab);
        const label = who + ' / ' + tab + (pass === 2 ? ' (second visit)' : '');
        if (!state.active) failures.push(label + ': screen did not open');
        if (pass === 1 && !state.text) failures.push(label + ': screen drew nothing');
        if (pass === 1) firstCount[tab] = state.els;
        // Debug re-reads a live log on a timer, so its count may move.
        if (pass === 2 && tab !== 'debug' && state.els !== firstCount[tab]) {
          failures.push(label + ': ' + firstCount[tab] + ' elements first time, '
                        + state.els + ' second - something appended instead of replacing');
        }
        const fresh = errors.slice(before).map(e => label + ': ' + e);
        fresh.forEach(f => failures.push(f));
        const unknown = fresh.filter(f => KNOWN.indexOf(f) < 0);
        if (pass === 1) console.log('  ' + (!state.active || unknown.length ? '✗'
                                            : fresh.length ? '~' : '✓')
                                    + ' ' + label + '  (' + state.els + ' elements)');
      }
    }
    await ctx.close();
  }

  /* A STAND-IN Firebase for the checks that save. It holds one copy of the
     app's node, answers a read of any path inside it, applies PUT and PATCH
     the way Firebase does (a PATCH key may be a path; null or {} deletes),
     refuses every other path as the live rules refused /state.json, and
     records every write. Nothing leaves this machine. */
  function standIn(cloud, opts) {
    const ROOT = '/bz-apps/extras-manager';
    const writes = [];
    let firstRead = true;
    const segs = p => p.split('/').filter(Boolean);
    const get = parts => parts.reduce((o, k) => (o == null ? undefined : o[k]), cloud.data);
    const set = (parts, v) => {
      if (!parts.length) { cloud.data = v; return; }
      let o = cloud.data = cloud.data || {};
      parts.slice(0, -1).forEach(k => { if (o[k] == null || typeof o[k] !== 'object') o[k] = {}; o = o[k]; });
      const last = parts[parts.length - 1];
      const empty = v === null || (typeof v === 'object' && !Array.isArray(v) && !Object.keys(v).length);
      if (empty) delete o[last]; else o[last] = v;
    };
    const handle = async route => {
      const req = route.request();
      const p = decodeURIComponent(new URL(req.url()).pathname).replace(/\.json$/, '');
      if (!p.startsWith(ROOT)) {
        return route.fulfill({ status: 401, contentType: 'application/json', body: '{"error":"Permission denied"}' });
      }
      const parts = segs(p.slice(ROOT.length));
      const m = req.method();
      if (m === 'GET') {
        if (firstRead && !parts.length && opts && opts.firstReadDelay) {
          firstRead = false;
          await new Promise(ok => setTimeout(ok, opts.firstReadDelay));
        }
        const v = get(parts);
        return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(v === undefined ? null : v) });
      }
      const body = JSON.parse(req.postData() || 'null');
      writes.push({ method: m, path: '/' + parts.join('/'), body });
      if (m === 'PUT') set(parts, JSON.parse(JSON.stringify(body)));
      else if (m === 'PATCH') Object.keys(body).forEach(k => set(parts.concat(segs(k)), JSON.parse(JSON.stringify(body[k]))));
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
    };
    return { handle, writes };
  }
  const b64 = s => Buffer.from(s).toString('base64');
  const unb64 = s => Buffer.from(s || '', 'base64').toString();

  /* rsvp.html end to end against the stand-in. A player picks a name,
     presses In, saves. The page must write ONLY his answer: an answer
     another player gave and a phone a manager changed after the page loaded
     must both survive, and nothing else in the league may move. */
  async function walkRsvp(off) {
    const cloud = { data: {
      config: Object.assign({ writeKey: 'walk-stand-in-key' }, off || {}),
      leagues: { wed: { players: [
        { id: 'pA', name: 'Walk Alpha', hcp: 10.2, ghin: '', phone: b64('3305550001') },
        { id: 'pB', name: 'Walk Beta', hcp: 4.1, ghin: '', phone: b64('3305550002') }
      ], rsvp: { date: '2099-01-07', players: { pB: 'out' }, sendTo: {} } } }
    } };
    const fb = standIn(cloud);
    const ctx = await browser.newContext({ viewport: { width: 390, height: 844 },
                                          serviceWorkers: 'block' });
    await ctx.route('**/*', route => {
      const url = route.request().url();
      if (url.startsWith(base)) return route.continue();
      if (/firebaseio\.com/.test(url)) return fb.handle(route);
      blocked++;
      return route.abort();
    });
    const page = await ctx.newPage();
    const errors = [];
    page.on('pageerror', e => errors.push('pageerror: ' + e.message));
    // A date far ahead so the 6pm expiry never closes the link mid-test.
    await page.goto(base + 'rsvp.html?l=wed&d=2099-01-07&v=walk');
    const fail = msg => failures.push('rsvp.html: ' + msg);
    if (off) {
      // Switched off in Settings: the page says so, offers no form, saves nothing.
      const said = await page.evaluate(() => new Promise(ok => setTimeout(() => ok({
        text: document.body.innerText, form: !!document.getElementById('player-select') }), 1500)));
      if (!/RSVP is turned off/i.test(said.text) || said.form) {
        fail('with ' + JSON.stringify(off) + ' the form was still offered');
      }
      if (fb.writes.length) fail('with ' + JSON.stringify(off) + ' something was saved');
      errors.forEach(e => fail(e));
      const okOff = !failures.some(f => f.startsWith('rsvp.html'));
      console.log('  ' + (okOff ? '✓' : '✗') + ' rsvp.html with ' + JSON.stringify(off) + ': says RSVP is off, no form');
      await ctx.close();
      return;
    }
    try {
      // 'attached': an <option> in a closed dropdown never counts as visible.
      await page.waitForSelector('#player-select option[value="pA"]',
                                 { state: 'attached', timeout: 5000 });
      await page.selectOption('#player-select', 'pA');
      await page.click('#btn-in');
      // A manager fixes Beta's phone after this page loaded, before it saves.
      cloud.data.leagues.wed.players[1].phone = b64('3305559999');
      const expected = JSON.parse(JSON.stringify(cloud.data));
      expected.leagues.wed.rsvp.players.pA = 'in';
      await page.click('#btn-save');
      await page.waitForSelector('.success-msg', { timeout: 5000 });
      if (fb.writes.length !== 1) fail(fb.writes.length + ' writes sent, expected 1');
      const w = fb.writes[0] || { body: {} };
      const keys = Object.keys(w.body || {});
      if (w.path !== '/leagues/wed' || keys.join() !== 'rsvp/players/pA') {
        fail('wrote ' + w.method + ' ' + w.path + ' ' + keys.join(', ') + ' - expected only rsvp/players/pA under /leagues/wed');
      }
      if (unb64(cloud.data.leagues.wed.players[1].phone) !== '3305559999') fail("the manager's phone fix was overwritten");
      if (cloud.data.leagues.wed.rsvp.players.pB !== 'out') fail("Beta's answer was erased");
      if (JSON.stringify(cloud.data) !== JSON.stringify(expected)) fail('something other than the answer changed');
    } catch (e) {
      const said = await page.evaluate(() => {
        const s = document.getElementById('status-msg');
        return (s && s.textContent.trim()) || document.body.innerText.slice(0, 160);
      }).catch(() => '');
      fail('form did not load and save (' + e.message.split('\n')[0]
           + ') - page says: ' + said.replace(/\s+/g, ' '));
    }
    errors.forEach(e => fail(e));
    const ok = !failures.some(f => f.startsWith('rsvp.html'));
    console.log('  ' + (ok ? '✓' : '✗') + ' rsvp.html: saves only the answer; a phone and an answer changed meanwhile survive');
    await ctx.close();
  }

  /* The app's own saves against the stand-in, as SEQUENCES (rule 30e). Until
     v9.46 coming back to the foreground wrote this device's whole copy over
     Firebase, erasing RSVP answers and edits made elsewhere since.
       1. a device holding an old copy writes nothing before its first read
       2. back to the foreground with nothing unsent: no write, and an answer
          and a phone changed elsewhere survive
       3. an edit, then the foreground before the save delay: the edit is sent
          first, and nothing changed elsewhere is lost
       4. an RSVP answer set in the app while a player answers on his phone:
          both answers survive */
  async function walkSync() {
    const fail = msg => failures.push('sync: ' + msg);
    const players = [0, 1, 2].map(i => ({ id: 'y' + i, name: 'Sync' + i + ', Test', hcp: 5 + i,
                                          status: 'regular', phone: b64('330555000' + i) }));
    const cloud = { data: {
      activeLeague: 'wed', config: { writeKey: 'walk-stand-in-key', log: [] },
      leagues: { wed: { players, evenings: [], evCount: 0, activeEvening: null,
                        rsvp: { date: '2099-01-07', players: {}, sendTo: {} } } },
      seasons: [], settings: { historyCap: 100 } } };
    const fb = standIn(cloud, { firstReadDelay: 1500 });
    const stale = JSON.parse(JSON.stringify(cloud.data));
    stale.leagues.wed.players[0].phone = b64('1111111111');
    const ctx = await browser.newContext({ serviceWorkers: 'block' });
    // My League = Wednesday, said outright. With no league chosen the app
    // opens the night that matches the day, so on a Thursday (which a UTC
    // gate reaches at 8pm Ohio time on Wednesday) every edit here landed in
    // the Thursday league and the check read Wednesday: v9.48's first two
    // gates failed on the day, not the code.
    await ctx.addInitScript(s => {
      if (!sessionStorage.getItem('seeded')) {
        localStorage.setItem('gl_v4', s);
        localStorage.setItem('gl_user_prefs', JSON.stringify({ myLeague: 'wed' }));
        sessionStorage.setItem('seeded', '1');
      }
    }, JSON.stringify(stale));
    await ctx.route('**/*', route => {
      const url = route.request().url();
      if (url.startsWith(base)) return route.continue();
      if (/firebaseio\.com/.test(url)) return fb.handle(route);
      blocked++;
      return route.abort();
    });
    const page = await ctx.newPage();
    const errors = [];
    page.on('pageerror', e => errors.push('pageerror: ' + e.message));
    const phone = i => unb64((cloud.data.leagues.wed.players[i] || {}).phone);
    const answer = id => ((cloud.data.leagues.wed.rsvp || {}).players || {})[id];
    const foreground = () => page.evaluate(() => {
      Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
      document.dispatchEvent(new Event('visibilitychange'));
    });
    // A write that SHOULD land is waited for, not timed: the save waits out a
    // 0.8s delay behind a redraw, which a slow machine stretches past a fixed
    // pause. A write that must NOT happen keeps a fixed wait - absence has no
    // event.
    const until = async (cond, ms = 8000) => {
      const t = Date.now();
      while (Date.now() - t < ms) { if (cond()) return true; await page.waitForTimeout(100); }
      return cond();
    };
    try {
      // 1. An old copy, an edit before the first read lands.
      await page.goto(base + 'index.html');
      await page.evaluate(() => rosterUpdatePhone('y1', '3305557777'));
      await page.waitForFunction(() => _fbReady === true, null, { timeout: 8000 });
      await page.waitForTimeout(1200);
      if (phone(0) !== '3305550000') fail('a device holding an old copy wrote it before its first read (y0 phone ' + phone(0) + ')');

      // 2. Changed elsewhere; this device comes back with nothing unsent.
      const before = fb.writes.length;
      cloud.data.leagues.wed.rsvp.players = { y1: 'in' };
      cloud.data.leagues.wed.players[2].phone = b64('3305559999');
      await foreground();
      await page.waitForTimeout(1500);
      if (fb.writes.length !== before) fail('coming back with nothing unsent wrote ' + (fb.writes.length - before) + ' time(s)');
      if (answer('y1') !== 'in') fail('coming back erased an RSVP answer given elsewhere');
      if (phone(2) !== '3305559999') fail('coming back reverted a phone fixed elsewhere');

      // 3. An edit here, then the foreground before the save delay ends.
      cloud.data.leagues.wed.rsvp.players.y2 = 'out';
      await page.evaluate(() => rosterUpdatePhone('y0', '3305551234'));
      await foreground();
      await until(() => phone(0) === '3305551234');
      if (phone(0) !== '3305551234') fail("this device's edit did not reach Firebase (y0 phone " + phone(0) + ')');
      if (answer('y1') !== 'in' || answer('y2') !== 'out') fail('sending an edit erased RSVP answers given elsewhere');
      if (phone(2) !== '3305559999') fail('sending an edit reverted a phone fixed elsewhere');

      // 4. The app sets an answer while a player answers on his phone.
      await page.evaluate(() => { go('rsvp'); rsvpSetStatus('y0', 'maybe'); });
      cloud.data.leagues.wed.rsvp.players.y1 = 'out';
      await until(() => answer('y0') === 'maybe');
      if (answer('y0') !== 'maybe') fail("the app's own RSVP answer did not reach Firebase");
      if (answer('y1') !== 'out') fail("the app's save erased an answer a player gave meanwhile");
    } catch (e) {
      fail('could not drive the sync: ' + e.message.split('\n')[0]);
    }
    errors.forEach(e => fail(e));
    const ok = !failures.some(f => f.startsWith('sync'));
    console.log('  ' + (ok ? '✓' : '✗') + ' sync: no write before the first read or on return; an edit and an answer each keep what changed elsewhere');
    await ctx.close();
  }

  /* 2-man follows the count as players are tapped, a SEQUENCE (rule 30e).
     BZ's night: 23 on the roster, all in, one tapped out to 22. A tap
     updates the screen in place, and the 2-Man button kept the odd count
     it was drawn with - stuck off at 22. The other way, 2-Man picked at 22
     and one more tapped out let Generate put a player on two teams at 21. */
  async function walkTwoMan() {
    const { ctx, page, errors } = await open('index.html', null);
    const fail = msg => failures.push('2-man: ' + msg);
    const look = () => page.evaluate(() => {
      const g = L().activeEvening.games[activeGameIdx];
      const b = document.getElementById('ts-2');
      return { n: g.playerIds.length, picked: g.pendingSize,
               off: !b || b.disabled || b.style.pointerEvents === 'none' };
    });
    try {
      await page.evaluate(() => {
        L().players = Array.from({ length: 23 }, (_, i) =>
          ({ id: 'w' + i, name: 'Walk' + i + ', Test', hcp: 1 + i * 1.5, status: 'regular' }));
        confirmStartEvening();
        selectAllPlayers(false);
      });
      let s = await look();
      if (s.n !== 23 || !s.off) fail('23 in should draw 2-Man off; got ' + s.n + (s.off ? ' off' : ' on'));
      await page.click('#prow-w22');
      s = await look();
      if (s.n !== 22 || s.off) fail('one tapped out to 22 should turn 2-Man on; it stayed off');
      // force: a stuck button has pointer-events off, and a plain click
      // would wait 30s for it instead of reporting it.
      await page.click('#ts-2', { force: true });
      s = await look();
      if (s.picked !== 2) fail('2-Man could not be picked at 22');
      await page.click('#prow-w21');
      s = await look();
      if (!s.off || s.picked === 2) fail('at 21, 2-Man should be off and unpicked');
      await page.evaluate(() => generateGame());
      const made = await page.evaluate(() => {
        const g = L().activeEvening.games[activeGameIdx];
        const ids = (g.teams || []).flatMap(t => (t.players || t).filter(Boolean).map(x => x.id));
        return { places: ids.length, distinct: new Set(ids).size };
      });
      if (made.places !== made.distinct) fail('Generate at 21 put a player on two teams');
    } catch (e) {
      fail('could not drive setup: ' + e.message.split('\n')[0]);
    }
    errors.forEach(e => fail(e));
    const ok = !failures.some(f => f.startsWith('2-man'));
    console.log('  ' + (ok ? '✓' : '✗') + ' 2-man follows the count: 23 -> 22 turns it on, 22 -> 21 turns it off');
    await ctx.close();
  }

  /* The Settings switches, driven through the real switch buttons. BZ's
     setup: Thursday and Other off, Wednesday only - so no night picker
     anywhere and My League offers Wednesday alone. The last night on, and a
     night with an evening in progress, cannot go off. RSVP off hides its tab. */
  async function walkSwitches() {
    const { ctx, page, errors } = await open('index.html', null);
    const fail = msg => failures.push('switches: ' + msg);
    const flip = async key => {
      await page.click('.nbtn[data-s="settings"]');
      await page.click('[data-action^="switch-"][data-key="' + key + '"]');
    };
    const look = () => page.evaluate(() => {
      const row = document.getElementById('league-pill-row');
      const shown = ['wed', 'thu', 'other'].filter(k => {
        const b = document.getElementById('league-btn-' + k);
        return b && b.style.display !== 'none';
      });
      const sel = document.getElementById('pref-select-league');
      const tab = document.querySelector('.nbtn[data-s="rsvp"]');
      return { rowShown: !!row && row.style.display !== 'none', pills: shown.join(','),
               myLeague: sel ? [...sel.options].filter(o => !o.disabled).map(o => o.value).join(',') : '',
               league: S.activeLeague, rsvpTab: !!tab && tab.style.display !== 'none',
               on: nightsOn().join(',') };
    });
    try {
      let s = await look();
      if (s.on !== 'wed,thu,other' || !s.rowShown || !s.rsvpTab) fail('a fresh app should have every night and RSVP on');
      await flip('thu');
      await flip('other');
      s = await look();
      if (s.on !== 'wed') fail('Thu and Other off should leave wed; got ' + s.on);
      if (s.rowShown) fail('one night on should hide the night pills');
      if (s.myLeague !== 'wed') fail('My League should offer only wed; got ' + s.myLeague);
      if (s.league !== 'wed') fail('the app should be on wed; got ' + s.league);
      await flip('wed');
      s = await look();
      if (s.on !== 'wed') fail('the last night on was switched off');
      await page.evaluate(() => { go('play'); openEveningModal(); });
      const picker = await page.evaluate(() => document.getElementById('m-evening-season').textContent);
      if (/LEAGUE/.test(picker)) fail('Start Evening still offers a league with one night on');
      await page.evaluate(() => closeM('m-evening'));
      await flip('thu');
      s = await look();
      if (!s.rowShown || s.pills !== 'wed,thu') fail('Thu back on should show wed,thu pills; got ' + s.pills);
      // An evening in progress on Wednesday: Wednesday cannot go off.
      await page.evaluate(() => { S.activeLeague = 'wed'; confirmStartEvening(); });
      await flip('wed');
      s = await look();
      if (s.on.indexOf('wed') < 0) fail('a night with an evening in progress was switched off');
      // RSVP off, while standing on the RSVP tab.
      await page.click('.nbtn[data-s="rsvp"]');
      await flip('rsvp');
      s = await look();
      if (s.rsvpTab) fail('RSVP off should hide the RSVP tab');
      await flip('rsvp');
      s = await look();
      if (!s.rsvpTab) fail('RSVP back on should show the RSVP tab');
    } catch (e) {
      fail('could not drive Settings: ' + e.message.split('\n')[0]);
    }
    errors.forEach(e => fail(e));
    const ok = !failures.some(f => f.startsWith('switches'));
    console.log('  ' + (ok ? '✓' : '✗') + ' switches: one night hides every picker, last night and a running evening stay on, RSVP hides its tab');
    await ctx.close();
  }

  /* BZ's night, 2026-12-02: Select All took in players Out for season; he
     deleted them, their ids stayed in the evening's list, and a shuffle
     seated a player with himself while the pot counted two phantom $20s.
     Every shuffle must seat each real player exactly once. */
  async function walkShuffle() {
    const { ctx, page, errors } = await open('index.html', null);
    const fail = msg => failures.push('shuffle: ' + msg);
    const seats = () => page.evaluate(() => {
      const g = L().activeEvening.games[activeGameIdx];
      const teams = (g.teams || []).map(t => (t.players || []).map(p => p.id));
      return { listed: g.playerIds.length, teams, flat: teams.flat() };
    });
    try {
      await page.evaluate(() => {
        L().players = Array.from({ length: 24 }, (_, i) =>
          ({ id: 's' + i, name: 'Shuf' + i + ', Test', hcp: 1 + i, status: i >= 22 ? 'out' : 'regular' }));
        confirmStartEvening();
        selectAllPlayers(false);
      });
      let s = await seats();
      if (s.listed !== 22) fail('Select All took ' + s.listed + ' players; 22 are playing and 2 are Out');
      await page.click('#out-section [data-action="toggle-out-section"]').catch(() => {});
      await page.evaluate(() => toggleGamePlayer('s22'));
      s = await seats();
      if (s.listed !== 22) fail('an Out for season player could be tapped in');
      // Two deleted players' ids left in the list, as on the night.
      await page.evaluate(() => {
        L().activeEvening.games[activeGameIdx].playerIds.push('deleted-1', 'deleted-2');
        renderEvening();
      });
      await page.click('#ts-2', { force: true });
      const picked = await page.evaluate(() => L().activeEvening.games[activeGameIdx].pendingSize);
      if (picked !== 2) fail('2-Man could not be picked with 22 playing and 2 deleted ids listed');
      await page.evaluate(() => generateGame());
      const out = new Set(['s22', 's23', 'deleted-1', 'deleted-2']);
      for (let i = 0; i < 25; i++) {
        if (i) await page.evaluate(() => reshuffleGame());
        s = await seats();
        if (s.flat.length !== 22 || new Set(s.flat).size !== 22) {
          fail('deal ' + (i + 1) + ' seated ' + s.flat.length + ' places for ' + new Set(s.flat).size + ' players');
          break;
        }
        if (s.teams.some(t => t.length !== new Set(t).size)) { fail('deal ' + (i + 1) + ' paired a player with himself'); break; }
        if (s.flat.some(id => out.has(id))) { fail('deal ' + (i + 1) + ' seated an Out or deleted player'); break; }
      }
      const pot = await page.evaluate(() => {
        const g = L().activeEvening.games[activeGameIdx];
        finalizeWinner(0);
        return { pot: g.pot, listed: g.playerIds.length };
      });
      if (pot.pot !== 20 * 22) fail('pot ' + pot.pot + ' for 22 players at $20; expected 440');
      if (pot.listed !== 22) fail('the saved list holds ' + pot.listed + ' ids for 22 players');
    } catch (e) {
      fail('could not drive the shuffle: ' + e.message.split('\n')[0]);
    }
    // Its own block, so it runs even when the case above has failed.
    try {
      let s;
      // The night's exact shape: 22 ids listed, 21 real - one player deleted
      // the old way, his id left behind. An even list, an odd table.
      await page.evaluate(() => {
        L().activeEvening = null;
        L().players = Array.from({ length: 22 }, (_, i) =>
          ({ id: 'o' + i, name: 'Odd' + i + ', Test', hcp: 1 + i, status: 'regular' }));
        confirmStartEvening();
        selectAllPlayers(false);
        L().players = L().players.filter(p => p.id !== 'o0');
        renderEvening();
      });
      const two = await page.evaluate(() => {
        const g = L().activeEvening.games[activeGameIdx];
        const b = document.getElementById('ts-2');
        g.pendingSize = 2;
        generateGame();
        return { off: !b || b.disabled || b.style.pointerEvents === 'none', teams: (g.teams || []).length };
      });
      if (!two.off) fail('2-Man was offered for 21 real players behind 22 listed ids');
      if (two.teams) fail('Generate dealt 2-man for 21 real players');
      await page.evaluate(() => { setTeamSize(3); generateGame(); });
      for (let i = 0; i < 25; i++) {
        if (i) await page.evaluate(() => reshuffleGame());
        s = await seats();
        if (s.flat.length !== 21 || new Set(s.flat).size !== 21 || s.flat.includes('o0')) {
          fail('odd night, deal ' + (i + 1) + ': ' + s.flat.length + ' places for ' + new Set(s.flat).size + ' players'
               + (s.flat.includes('o0') ? ', the deleted player seated' : ''));
          break;
        }
        if (s.teams.some(t => t.length !== new Set(t).size)) { fail('odd night, deal ' + (i + 1) + ' paired a player with himself'); break; }
      }
    } catch (e) {
      fail('could not drive the odd night: ' + e.message.split('\n')[0]);
    }
    errors.forEach(e => fail(e));
    const ok = !failures.some(f => f.startsWith('shuffle'));
    console.log('  ' + (ok ? '✓' : '✗') + ' shuffle: 25 deals seat 22 players once each - no Out, no deleted id, no one with himself; pot $440');
    await ctx.close();
  }

  /* One step from teams to a recorded round (v9.47). A separate Play step
     did nothing but lock the teams, and a round where it was skipped stayed
     editable: BZ changed the lineup for the next round and lost the one
     just played. Who won? now records and locks; Shuffle and Edit ask first
     once the teams have stood five minutes. */
  async function walkRound() {
    const { ctx, page, errors } = await open('index.html', null);
    const fail = msg => failures.push('round: ' + msg);
    const g = () => page.evaluate(() => {
      const x = L().activeEvening.games[activeGameIdx] || {};
      const labels = [...document.querySelectorAll('#game-content button')].map(b => b.textContent.trim());
      return { teams: JSON.stringify((x.teams || []).map(t => t.players.map(p => p.id))), saved: !!x.saved,
               winner: x.winningTeamIdx, pot: x.pot, labels,
               modal: document.getElementById('m-winner').classList.contains('open'),
               modalTitle: document.getElementById('winner-team-name').textContent };
    });
    const age = mins => page.evaluate(m => { L().activeEvening.games[activeGameIdx].dealtAt = Date.now() - m * 60000; }, mins);
    const closeModal = () => page.evaluate(() => closeM('m-winner'));
    try {
      await page.evaluate(() => {
        L().players = Array.from({ length: 8 }, (_, i) => ({ id: 'r' + i, name: 'Round' + i + ', Test', hcp: 2 + i * 3, status: 'regular' }));
        confirmStartEvening(); selectAllPlayers(false); setTeamSize(4); generateGame();
      });
      let s = await g();
      const want = ['← Edit', '⟳ Shuffle', 'Who won? ✓'];
      if (want.some(l => s.labels.indexOf(l) < 0) || s.labels.some(l => /Play/.test(l))) fail('buttons after dealing: ' + s.labels.join(' | '));

      // Right after the deal: Shuffle just shuffles.
      let changed = false;
      for (let i = 0; i < 6 && !changed; i++) {
        const before = s.teams;
        await page.click('#game-content button:has-text("Shuffle")');
        s = await g();
        if (s.modal) { fail('Shuffle asked first right after the deal'); await closeModal(); break; }
        changed = s.teams !== before;
      }

      // Ten minutes on: Shuffle asks, and changes nothing until yes.
      await age(10);
      let held = (await g()).teams;
      await page.click('#game-content button:has-text("Shuffle")');
      s = await g();
      if (!s.modal || !/Reshuffle/.test(s.modalTitle)) fail('Shuffle ten minutes after the deal did not ask first');
      if (s.teams !== held) fail('Shuffle changed the teams before the answer');
      await closeModal();
      s = await g();
      if (s.teams !== held) fail('backing out of Shuffle changed the teams');

      // Ten minutes on: Edit asks too; backing out keeps the teams.
      await page.click('#game-content button:has-text("Edit")');
      s = await g();
      if (!s.modal || !/lineup/i.test(s.modalTitle)) fail('Edit ten minutes after the deal did not ask first');
      await closeModal();
      s = await g();
      if (s.teams !== held) fail('backing out of Edit lost the teams');

      // Who won? straight from the teams records and locks the round.
      await page.click('#game-content button:has-text("Who won")');
      await page.click('#m-winner [data-action="pick-winner"][data-ti="0"]');
      await page.click('#winner-confirm-btn');
      await page.waitForTimeout(300);
      const rec = await page.evaluate(() => {
        const x = L().activeEvening.games[0];
        return { saved: !!x.saved, winner: x.winningTeamIdx, pot: x.pot,
                 newGame: !!document.querySelector('[data-action="add-game"]') };
      });
      if (!rec.saved || rec.winner !== 0) fail('Who won? did not record and lock the round');
      if (rec.pot !== 160) fail('pot ' + rec.pot + ' for 8 players at $20; expected 160');
      if (!rec.newGame) fail('+ New Game did not appear after the round was recorded');
      const locked = await page.evaluate(() => { activeGameIdx = 0; reshuffleGame(true); editLineup(true);
        return JSON.stringify(L().activeEvening.games[0].teams.map(t => t.players.map(p => p.id))); });
      if (locked !== held) fail('a recorded round could still be reshuffled or edited');
    } catch (e) {
      fail('could not drive the round: ' + e.message.split('\n')[0]);
    }
    errors.forEach(e => fail(e));
    const ok = !failures.some(f => f.startsWith('round'));
    console.log('  ' + (ok ? '✓' : '✗') + ' round: Who won? records and locks in one step; Shuffle and Edit ask after five minutes');
    await ctx.close();
  }

  /* The standings name and charge who PLAYED (v9.48). A player since deleted
     from the roster showed as his raw id, and an id left on a game's list
     that was never dealt was charged a buy-in - on 2026-12-02 two deleted
     players were each charged $40 for games they did not play. */
  async function walkStandings() {
    const { ctx, page, errors } = await open('index.html', null);
    const fail = msg => failures.push('standings: ' + msg);
    try {
      const text = await page.evaluate(() => {
        const yr = new Date().getFullYear().toString();
        const seat = (id, name) => ({ id, name, hcp: 10 });
        L().players = [{ id: 'k1', name: 'Kept, One', hcp: 10, status: 'regular' },
                       { id: 'k2', name: 'Kept, Two', hcp: 10, status: 'regular' },
                       { id: 'k3', name: 'Kept, Three', hcp: 10, status: 'regular' }];
        L().evenings = [{ evNum: 1, date: yr + '-06-01T12:00:00Z', season: yr + ' Summer', games: [{
          gameNum: 1, saved: true, buyIn: 20, winningTeamIdx: 0,
          // 'gone' played and was deleted since; 'ghost' was listed and never dealt.
          playerIds: ['k1', 'gone', 'k2', 'k3', 'ghost'],
          teams: [{ name: 'Team 1', players: [seat('k1', 'Kept, One'), seat('gone', 'Gone, Test')] },
                  { name: 'Team 2', players: [seat('k2', 'Kept, Two'), seat('k3', 'Kept, Three')] }]
        }] }];
        _yearFilter = yr; _seasonFilter = 'All';
        renderStandings();
        return document.getElementById('standings-list').innerText;
      });
      if (!/Gone, Test/.test(text)) fail('a player deleted since his game is not named in the standings');
      if (/\bgone\b/.test(text)) fail('a deleted player is shown by his raw id');
      if (/ghost/.test(text)) fail('an id listed but never dealt appears in the standings');
      // Four seated at $20 is an $80 pot: two winners gross $40, four pay $20.
      if ((text.match(/\$40gross/g) || []).length !== 2) fail('the two winners do not each gross $40 from four seated players');
      if ((text.match(/\$20paid/g) || []).length !== 4) fail('the buy-ins are not four of $20');
    } catch (e) {
      fail('could not draw the standings: ' + e.message.split('\n')[0]);
    }
    errors.forEach(e => fail(e));
    const ok = !failures.some(f => f.startsWith('standings'));
    console.log('  ' + (ok ? '✓' : '✗') + ' standings: a deleted player keeps his name; an id never dealt is not charged');
    await ctx.close();
  }

  await walkStandings();
  await walkRound();
  await walkShuffle();
  await walkSwitches();
  await walkTwoMan();
  await walkApp('player', null);
  await walkApp('admin', { adminMode: true });

  await walkSync();
  await walkRsvp();
  await walkRsvp({ rsvpOff: true });
  await walkRsvp({ nightsOff: { wed: true } });

  await browser.close();
  server.close();
  const secs = ((Date.now() - t0) / 1000).toFixed(1);
  KNOWN.forEach(k => {
    const i = failures.indexOf(k);
    if (i >= 0) {
      failures.splice(i, 1);
      console.log('  ~ known, allowed by name: ' + k);
    } else {
      failures.push('KNOWN entry no longer happens - take it off the list: ' + k);
    }
  });
  if (failures.length) {
    failures.forEach(f => console.log('  ✗ ' + f));
    console.log('  ✖ walk: ' + failures.length + ' problem(s), ' + secs + 's');
    process.exit(1);
  }
  console.log('  ✓ walk: every tab, player and admin, plus rsvp.html - no errors ('
              + blocked + ' outside requests blocked, ' + secs + 's)');
}

main().catch(e => { console.log('  ✖ walk crashed: ' + e.message); process.exit(1); });
