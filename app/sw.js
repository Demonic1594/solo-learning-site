/* Solo Learning (app) service worker: installable, opens at once, and works offline after the first visit.

   - Opening the app: the copy kept on this device is shown straight away, and the site is asked behind it whether
     there's a newer version. A newer one is brought in whole (its scripts, styles and data, then the page itself)
     and is what opens next; app/install.ts switches to it at once when it arrives before you've touched anything.
     So an opening never waits on the network, and never shows half of one version and half of another.
   - Reloading: the network first, so a reload always gets the newest version; the kept copy after 3 seconds or
     offline.
   - assets/: cached as they're used, served from the cache first. Their names change whenever their content does, so
     a cached copy is never stale, and one that didn't change keeps its name and isn't downloaded again.
   - Everything else is left alone: other sites (YouTube, Supabase, fonts), and the translator's model files
     (models/), which the app downloads into a cache of their own.

   What's kept: the current version's files. Older files go once no other window can still ask for them; while
   several are open, the last three versions' files stay. The list of a version's files is asset-list.json, written by
   the build.
   Without a connection, the version before is what opens until the new one has been opened with one: a new version
   can start with files this worker couldn't know it needs.
   Tests: apps/web/test/sw.test.ts. */
var CACHE = 'solo-app-v1';
var SCOPE = self.registration.scope;
var ASSETS = SCOPE + 'assets/';
var SHELL = ['manifest.webmanifest', 'icon-192.png', 'icon-512.png'].map(function (f) { return SCOPE + f; });
/* This worker's own note, in the same cache: the last versions' file lists, newest first (see builds). */
var NOTE = SCOPE + 'sw-builds.json';
/* On a kept page whose files are all kept too. A page without it (an older worker's) waits its turn behind the
   network, like a reload. */
var READY = 'x-solo-ready';
/* On a kept page: how many times in a row a newer version couldn't be brought in. After MISSES (storage is full, say)
   the page loses its READY mark, so nobody is left on an old version. */
var MISSED = 'x-solo-missed', MISSES = 3;
/* On a kept page that was brought in behind another version and not opened with a connection yet: how many versions back
   the last one that was is. That one's page is under BEFORE. */
var UNTRIED = 'x-solo-untried', BEFORE = SCOPE + 'sw-before.html';
var RELOAD_WAIT = 3000;
var BUILDS = 3;
/* Largest file fetched ahead for screens you haven't opened: on Wi-Fi, and on mobile data. */
var AHEAD = 100e3, AHEAD_METERED = 60e3;
/* On mobile data a changed file bigger than this waits until the app asks for it. */
var CARRY_METERED = 500e3;

function no() {}
function store() { return caches.open(CACHE); }
function good(r) { return r.status === 200 && r.type === 'basic'; }
/* The same rule as app/net.ts. */
function metered() {
  var c = self.navigator && self.navigator.connection;
  return !!c && !!(c.saveData || c.type === 'cellular' || /(^|-)2g$|^3g$/.test(c.effectiveType || ''));
}
/* A small request that gives up after a while. */
function ask(url, init) {
  var ctl = new AbortController();
  var t = setTimeout(function () { ctl.abort(); }, 20000);
  return fetch(url, Object.assign({ signal: ctl.signal }, init)).finally(function () { clearTimeout(t); });
}

/* ---- files ---- */
/* Files on their way into the cache, each with a promise of whether it got there, so two asks for one file share one
   download. */
var coming = new Map();
function expect(url) {
  var done;
  coming.set(url, new Promise(function (ok) { done = function (yes) { coming.delete(url); ok(yes); }; }));
  return done;
}
/* Make sure a file is kept. The browser's own copy is used when it has one (the first visit loads the page before
   this worker exists), so that isn't a second download. */
async function save(c, url) {
  if (coming.has(url)) await coming.get(url);
  if (await c.match(url, { ignoreVary: true })) return true;
  if (coming.has(url)) return coming.get(url);
  var done = expect(url), ok = false;
  try {
    var r = await fetch(url, { cache: 'force-cache', priority: 'low' });
    // The browser's copy can be a "not found" from the middle of a deploy, and force-cache takes it however old it is.
    if (!good(r)) r = await fetch(url, { cache: 'reload', priority: 'low' });
    if (good(r)) { await c.put(url, r); ok = true; }
  } catch (e) { /* no connection, cut short, or storage is full: not kept */ }
  done(ok);
  return ok;
}
async function file(e, url) {
  var c = await store();
  var hit = await c.match(url, { ignoreVary: true });
  if (hit) return hit;
  if (coming.has(url) && await coming.get(url)) {
    hit = await c.match(url, { ignoreVary: true });
    if (hit) return hit;
  }
  var done = expect(url), r;
  try { r = await fetch(e.request); } catch (err) { done(false); throw err; }
  if (!good(r)) { done(false); return r; }
  // The page reads its copy as it arrives; waitUntil keeps the worker alive until the other one is stored. A
  // download cut short, or a full disk, stores nothing.
  e.waitUntil(c.put(url, r.clone()).then(function () { done(true); }, function () { done(false); }));
  return r;
}

/* ---- the page ---- */
async function page(e) {
  var req = e.request;
  var c = await store();
  var kept = await c.match(SCOPE);
  var reload = req.isReloadNavigation || req.cache === 'no-cache' || req.cache === 'reload';
  if (kept && kept.headers.get(READY) && !reload) {
    checked.add(e.resultingClientId);
    var before = kept.headers.get(UNTRIED) && self.navigator && self.navigator.onLine === false && await c.match(BEFORE);
    if (before) return before;
    var ran = kept.clone();
    e.waitUntil(inTurn(function () { return refresh(ran, e.resultingClientId); }));
    return kept;
  }
  // no-cache: ask the server whether the page changed (a quick "not modified" when it didn't) instead of using the
  // browser's copy, which can be ten minutes old. What came is kept once it has loaded (see the message below).
  var net = fetch(req, { cache: 'no-cache' });
  if (!kept) return net;
  return Promise.race([
    // An error from the site is no use when there's a kept copy. A redirect is the browser's to follow.
    net.then(function (r) { return r.ok || r.type === 'opaqueredirect' ? r : kept; }, function () { return kept; }),
    new Promise(function (done) { setTimeout(function () { done(kept); }, RELOAD_WAIT); }),
  ]);
}

/* The build files a page starts with (scripts, styles, preloads), or none when it isn't a built page of this app. */
function startsWith(html) {
  var out = [], re = /\s(?:src|href)="([^"]+)"/g, m;
  while ((m = re.exec(html))) {
    var u = new URL(m[1], SCOPE).href;
    if (u.indexOf(ASSETS) === 0 && out.indexOf(u) < 0) out.push(u);
  }
  return out.some(function (u) { return /\.js$/.test(u); }) ? out : [];
}
/* A file's name without the part that changes with its content: "kanji.js" for "kanji-B_cNg3QA.js". */
function stem(u) { return u.replace(/-[\w-]{8}(\.\w+)$/, '$1'); }

/* One at a time: two openings at once don't bring the same version in twice. */
var turn = Promise.resolve();
function inTurn(fn) { turn = turn.then(fn).catch(function () {}); return turn; }
/* Openings already checked for a newer version. */
var checked = new Set();

/* Ask for the current page; bring a newer version in. `ran`: the kept page that a window (`id`) just opened with;
   none when it got its page from the site. */
async function refresh(ran, id) {
  var r = await ask(SCOPE, { cache: 'no-cache' });
  if (!good(r)) return;
  var html = await r.text();
  var first = startsWith(html);
  if (!first.length) return;
  var c = await store();
  var current = !ran || await ran.text() === html;
  var kept = await c.match(SCOPE), was = kept ? await kept.text() : '';
  var ready = !!kept && !!kept.headers.get(READY), untried = kept ? Number(kept.headers.get(UNTRIED)) : 0;
  var all = await builds(c, first), rest = false;
  if (!ready || was !== html) {
    // The files before the page: a version is only opened from here once it can start without the network.
    var got = await Promise.all(first.map(function (u) { return save(c, u); })), ok = got.indexOf(false) < 0;
    if (ok) {
      if (all) {
        // Counted before the long part: a big file that never finishes while the app is open must not hold the new
        // version back for good. After a few openings the page goes first, and that file comes when it can.
        all[0].tries = (all[0].tries || 0) + 1;
        await writeNote(c, all).catch(no);
        rest = all[0].tries > MISSES;
        if (!rest) await carry(c, all[0].files);
      }
      // Only as far back as files are kept for (BUILDS).
      var back = untried && untried < BUILDS - 1 ? untried + 1 : 1;
      if (!current && ready && back === 1) await c.put(BEFORE, asKept(was, {})).catch(no);
      ok = await c.put(SCOPE, asKept(html, { untried: current ? 0 : back })).then(function () { return true; }, function () { return false; });
    }
    if (!ok) {
      if (!ready) return;
      // Not even room for that: without a kept page, the next opening asks the network.
      var missed = Number(kept.headers.get(MISSED)) + 1;
      var note = function () { return c.put(SCOPE, asKept(was, { waits: missed >= MISSES, missed: missed, untried: untried })); };
      await note().catch(function () { return c.delete(SCOPE).then(note).catch(no); });
      return;
    }
    if (kept) await shell(c);
  } else if (untried && current) await c.put(SCOPE, asKept(html, {}));
  // This version has been opened with a connection: the one before isn't needed any more.
  if (current) await c.delete(BEFORE);
  // The window that just opened runs an older version: it may switch, if you haven't started using it.
  else (await windows()).forEach(function (w) { if (!id || w.id === id) w.postMessage({ type: 'updated' }); });
  if (rest) await carry(c, all[0].files);
  if (all) await tidy(c, all, ran && current, id);
}

/* A page to keep. `waits`: without its READY mark, so it waits its turn behind the network. */
function asKept(html, o) {
  var h = { 'content-type': 'text/html; charset=utf-8' };
  if (!o.waits) h[READY] = '1';
  if (o.missed) h[MISSED] = String(o.missed);
  if (o.untried) h[UNTRIED] = String(o.untried);
  return new Response(html, { headers: h });
}

/* The note, or none when it's not there or can't be read. */
async function readNote(c) {
  try { var r = await c.match(NOTE), all = r && await r.json(); return Array.isArray(all) ? all : []; } catch (e) { return []; }
}
function writeNote(c, all) { return c.put(NOTE, new Response(JSON.stringify(all), { headers: { 'content-type': 'application/json' } })); }
/* The file lists of the last versions, this one's first; null when this one's can't be had (nothing is deleted then). */
async function builds(c, first) {
  var all = await readNote(c);
  var id = first.join(' ');
  if (all[0] && all[0].id === id) return all;
  try {
    var r = await ask(SCOPE + 'asset-list.json', { cache: 'no-store' });
    var list = good(r) ? await r.json() : null;
    if (!Array.isArray(list)) return null;
    var files = list.map(function (f) { return new URL(f, SCOPE).href; });
    // A list from another version (a deploy half way through) says nothing about this one.
    if (!first.every(function (u) { return files.indexOf(u) >= 0; })) return null;
    all = [{ id: id, files: files }].concat(all.filter(function (b) { return b.id !== id; })).slice(0, BUILDS);
    await writeNote(c, all).catch(no);   // no room for it: the list still says what can go
    return all;
  } catch (e) { return null; }
}
async function keptAssets(c) {
  return (await c.keys()).map(function (k) { return k.url; }).filter(function (u) { return u.indexOf(ASSETS) === 0; });
}
async function size(url) {
  var r = await ask(url, { method: 'HEAD' });
  var n = Number(r.headers.get('content-length'));
  return good(r) && n > 0 ? n : Infinity;
}
/* Files you had whose content changed in the new version: brought in with it, so what worked offline still does.
   Stops at the first that doesn't arrive (no connection, no room): the others would most likely go the same way. */
async function carry(c, files) {
  var have = new Set(await keptAssets(c)), now = new Set(files);
  var had = new Set([...have].filter(function (u) { return !now.has(u); }).map(stem));
  var tight = metered();
  for (var u of files) {
    if (have.has(u) || !had.has(stem(u))) continue;
    if (tight && (await size(u).catch(function () { return Infinity; })) > CARRY_METERED) continue;
    if (!(await save(c, u))) return;
  }
}
/* Scripts and styles of screens you haven't opened, so they open offline too. Once per version (and once more on
   Wi-Fi after mobile data); the app asks for this when it has been open for a while. Big ones (dictionaries,
   optional tools) are left to the app. */
async function ahead() {
  var c = await store();
  var all = await readNote(c);
  var most = metered() ? AHEAD_METERED : AHEAD;
  if (!all[0] || all[0].ahead >= most) return;
  var have = new Set(await keptAssets(c));
  for (var u of all[0].files) {
    if (have.has(u) || !/\.(js|css)$/.test(u)) continue;
    // One that doesn't arrive (no connection, no room) ends it for now: downloading the rest would be for nothing.
    try { if ((await size(u)) <= most && !(await save(c, u))) return; } catch (e) { return; }
  }
  all[0].ahead = most;
  await writeNote(c, all);
}

async function windows() {
  return (await self.clients.matchAll({ type: 'window', includeUncontrolled: true })).filter(function (w) { return w.url.indexOf(SCOPE) === 0; });
}
/* Delete files no open window can ask for. `sure`: the window that just opened (`id`) runs the current version. It may
   not be in the browser's list yet, so it's the others that are counted. */
async function tidy(c, all, sure, id) {
  var alone = sure && !(await windows()).some(function (w) { return w.id !== id; });
  if (alone && all[0].tidy) return;
  if (alone) all = [Object.assign({}, all[0], { tidy: true })];
  var keep = new Set(all.flatMap(function (b) { return b.files; }));
  var old = (await keptAssets(c)).filter(function (u) { return !keep.has(u); });
  await Promise.all(old.map(function (u) { return c.delete(u); }));
  if (alone) await writeNote(c, all);
}

/* The icons and the manifest keep their names, so they're read again with each new version. */
function shell(c) {
  return Promise.all(SHELL.map(function (u) {
    return ask(u, { cache: 'no-cache' }).then(function (r) { return good(r) ? c.put(u, r) : null; }).catch(function () {});
  }));
}

/* ---- events ---- */
self.addEventListener('install', function (e) {
  e.waitUntil(store().then(shell).catch(function () {}).then(function () { return self.skipWaiting(); }));
});
self.addEventListener('activate', function (e) {
  e.waitUntil((async function () {
    try {
      for (var k of await caches.keys()) if (k.indexOf('solo-app-') === 0 && k !== CACHE) await caches.delete(k);
      // Earlier workers kept any file of the site here, the translator's models included: give that room back.
      var c = await store();
      for (var r of await c.keys()) if (r.url.indexOf(ASSETS) !== 0 && [SCOPE, BEFORE, NOTE].concat(SHELL).indexOf(r.url) < 0) await c.delete(r);
      // The worker of the older site one folder up keeps a second copy of this app's files when it was there first.
      if (await caches.has('solo-v2')) {
        var up = await caches.open('solo-v2');
        for (var f of await up.keys()) if (f.url.indexOf(SCOPE) === 0) await up.delete(f);
      }
    } catch (err) { /* storage trouble: the app still works, from the network */ }
    await self.clients.claim();
  })());
});
self.addEventListener('message', function (e) {
  var d = e.data;
  if (!d) return;
  // The page has loaded. The first visit loads before this worker exists, so the page says which files it got
  // without it, and those are kept (again for ones that were still on their way).
  if (d.type === 'cache' && Array.isArray(d.urls)) {
    e.waitUntil((async function () {
      var c = await store();
      await Promise.all(d.urls.filter(function (u) { return String(u).indexOf(ASSETS) === 0; }).map(function (u) { return save(c, u); }));
      var id = e.source && e.source.id;
      if (checked.has(id)) return;
      checked.add(id);
      await inTurn(function () { return refresh(null, id); });
    })());
  }
  if (d.type === 'ahead') e.waitUntil(inTurn(ahead));
});
self.addEventListener('fetch', function (e) {
  var req = e.request;
  if (req.method !== 'GET' || req.headers.has('range')) return;
  var url = req.url.split('#')[0], bare = url.split('?')[0];
  if (req.mode === 'navigate') {
    if (bare === SCOPE || bare === SCOPE + 'index.html') e.respondWith(page(e));
    return;
  }
  if (url.indexOf(ASSETS) === 0 || SHELL.indexOf(url) >= 0) e.respondWith(file(e, url));
});
