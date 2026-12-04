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
