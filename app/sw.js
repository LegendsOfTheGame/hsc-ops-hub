// Offline mode (4 Dec 2026): keeps a copy of the app so it opens with no signal.
//
// Network first, always: with signal, every file comes from the server exactly
// as before (the ?v=<commit> cache-busting in index.html still decides which
// release loads). Each good answer is saved here by its path, without the ?v=,
// so with no signal the last copy of each file is used instead.
// Only this app's own files are touched. Supabase, photo uploads, map tiles
// and every other site go straight to the network and are never stored.

const CACHE = 'hsc-app-shell';

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', e => e.waitUntil(self.clients.claim()));

self.addEventListener('fetch', e => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname.endsWith('/version.json')) return; // must say "offline" when offline

  const key = url.origin + url.pathname; // one copy per file, whatever the ?v=
  e.respondWith((async () => {
    try {
      const res = await fetch(req);
      if (res.ok) {
        const cache = await caches.open(CACHE);
        cache.put(key, res.clone());
      }
      return res;
    } catch {
      const hit = await caches.match(key);
      if (hit) return hit;
      // A page address the app was never opened at: fall back to the app itself
      if (req.mode === 'navigate') {
        const shell = await caches.match(new URL('index.html', self.registration.scope).href)
                   || await caches.match(self.registration.scope);
        if (shell) return shell;
      }
      return Response.error();
    }
  })());
});

// ── Side check push (Haven, 4 Dec 2026) ─────────────────────────────────────
// hsc-push sends "Still on the north side of Barton?" 90 min into a Barton
// shift, then every 10 min. iOS needs a notification shown for every push.
// Tapping it opens the app, which asks North / South (app.js askSide).

self.addEventListener('push', e => {
  let data = {};
  try { data = e.data ? e.data.json() : {}; } catch {}
  // Weekly stats card ready (v2.38.0): Friday 17:00, admin phones only
  if (data.kind === 'weekly-stats') {
    e.waitUntil(self.registration.showNotification(data.title || 'Weekly stats', {
      body: data.body || "This week's stats card is ready. Tap to check it.",
      tag: 'weekly-stats',
      icon: 'icon-192.png',
      data: { kind: 'weekly-stats' },
    }));
    return;
  }
  e.waitUntil(self.registration.showNotification(data.title || 'Side check', {
    body: data.body || 'Which side of Barton are you on? Tap to answer.',
    tag: 'side-check',       // a new check replaces the last one on the lock screen
    renotify: true,
    icon: 'icon-192.png',
    data: { side: data.side || 'N' },
  }));
});

self.addEventListener('notificationclick', e => {
  e.notification.close();
  e.waitUntil((async () => {
    const all = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    const open = all.find(c => c.url.startsWith(self.registration.scope));
    const weekly = e.notification.data?.kind === 'weekly-stats';
    if (open) {
      await open.focus();
      open.postMessage({ type: weekly ? 'weekly-stats' : 'side-check' });
    } else {
      await self.clients.openWindow(new URL(weekly ? './?weeklystats=1' : './?sidecheck=1', self.registration.scope).href);
    }
  })());
});
