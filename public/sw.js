// Web Push is now handled by our own server (targeted per customer) - PushAlert removed because it
// broadcast every notification to ALL subscribers.

// --- YOUR EXISTING PWA CACHE CODE ---
const CACHE_NAME = 'biashara-v64'; // Bumped: returning customers see Sign in
const URLS_TO_CACHE = [
  '/',
  '/index.html',
  '/admin-approve.html',
  '/manifest.json',
  '/privacy.html',
  '/terms.html',
  '/thank-you.html'
];

// Install — cache core files
self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => {
      // Add files one by one: if a single page is missing (404), the rest still get cached.
      return Promise.allSettled(URLS_TO_CACHE.map((u) => cache.add(u)));
    })
  );
  self.skipWaiting();
});

// Activate — remove old caches
self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(
        keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k))
      )
    )
  );
  self.clients.claim();
});

// Fetch — CACHE FIRST for static files, network for API
self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);

  // Always go to network for API calls and live chat traffic
  if (url.pathname.startsWith('/api/') ||
      url.pathname.startsWith('/socket.io/') ||
      url.pathname.startsWith('/chat-image/') ||
      url.pathname === '/chat-widget.js') {
    return;
  }

  // Skip non-GET requests
  if (event.request.method !== 'GET') return;

  // One-time login links from notifications: never cache (the token would be stored in the cache key)
  if (url.searchParams.has('ml')) return;

  // Skip external origins (i.ibb.co images, etc.)
  if (url.origin !== self.location.origin) return;

  // Pages (HTML): NETWORK FIRST so a new deploy shows straight away; the cache is only the offline fallback
  if (event.request.mode === 'navigate' || url.pathname === '/' || /\.html$/.test(url.pathname)) {
    event.respondWith(
      fetch(event.request).then((response) => {
        if (response && response.status === 200 && !response.redirected) {
          const copy = response.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(event.request, copy));
        }
        return response;
      }).catch(() => caches.match(event.request).then((c) => c || caches.match('/index.html')))
    );
    return;
  }

  // Cache-first strategy for everything else
  event.respondWith(
    caches.match(event.request).then((cached) => {
      if (cached) {
        // Return cached version, but update cache in background
        event.waitUntil(
          fetch(event.request).then((response) => {
            if (response && response.status === 200) {
              const copy = response.clone();
              caches.open(CACHE_NAME).then((cache) => {
                cache.put(event.request, copy);
              });
            }
          }).catch(() => {})
        );
        return cached;
      }

      // Not in cache — fetch from network and cache it
      return fetch(event.request).then((response) => {
        if (!response || response.status !== 200) return response;
        const copy = response.clone();
        caches.open(CACHE_NAME).then((cache) => {
          cache.put(event.request, copy);
        });
        return response;
      }).catch(() => {
        // Offline fallback
        if (event.request.mode === 'navigate') {
          return caches.match('/index.html');
        }
      });
    })
  );
});

// ================= PUSH NOTIFICATIONS =================
self.addEventListener('push', (event) => {
  let d = {};
  try { d = event.data ? event.data.json() : {}; } catch (_) { d = { title: 'Biashara Loans', body: event.data ? event.data.text() : '' }; }
  const title = d.title || 'Biashara Loans';
  event.waitUntil((async () => {
    // if the app is open, ask it to play its in-app chime too
    const open = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    open.forEach((c) => c.postMessage({ type: 'push-received', title }));
    await self.registration.showNotification(title, {
      body: d.body || '',
      icon: '/assets/icon-192.png',
      badge: '/assets/favicon.png',
      timestamp: Date.now(),
      tag: d.tag || undefined,
      renotify: true,            // sound + vibration every time
      silent: false,             // use the phone's notification tone
      vibrate: [200, 100, 200, 100, 300],
      data: { url: d.url || '/' }
    });
  })());
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const url = (event.notification.data && event.notification.data.url) || '/';
  event.waitUntil((async () => {
    const all = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    const same = all.find((c) => new URL(c.url).origin === self.location.origin);
    if (same) { await same.focus(); same.postMessage({ type: 'open-notification', url }); return; }
    await self.clients.openWindow(url);   // opens the installed app if installed, otherwise the browser
  })());
});
