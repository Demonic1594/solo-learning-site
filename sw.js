/* The older version of Solo Learning registered a service worker here, at the site's main address, which kept a copy
   of that version for offline use. The app now lives at /app/ (with its own service worker), so this one removes
   itself: it takes over from the old one, deletes the old version's caches (named solo-v<n>; /app/ uses solo-app-*),
   unregisters, and reloads any open page of the old version so it lands on /app/.
   The pattern is the usual "self-destroying service worker" (see github.com/NekR/self-destroying-sw). */
self.addEventListener('install', function () { self.skipWaiting(); });
self.addEventListener('activate', function (e) {
  e.waitUntil(
    caches.keys()
      .then(function (keys) { return Promise.all(keys.filter(function (k) { return /^solo-v\d+$/.test(k); }).map(function (k) { return caches.delete(k); })); })
      .then(function () { return self.registration.unregister(); })
      .then(function () { return self.clients.matchAll({ type: 'window' }); })
      .then(function (clients) {
        clients.forEach(function (c) {
          // Pages of /app/ have their own service worker: leave them alone.
          if (c.url.indexOf(self.registration.scope + 'app/') !== 0 && 'navigate' in c) c.navigate(c.url).catch(function () {});
        });
      })
  );
});
