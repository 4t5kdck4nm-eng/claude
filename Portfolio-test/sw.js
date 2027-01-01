// Při každé změně souborů zvyšte číslo verze, jinak iPad použije starou kopii.
const CACHE = 'portfolio-test-v3';
const FILES = ['./', 'index.html', 'manifest.webmanifest', 'icon-180.png', 'icon-512.png'];

self.addEventListener('install', e => e.waitUntil(
  caches.open(CACHE)
    .then(c => c.addAll(FILES.map(f => new Request(f, { cache: 'reload' }))))
    .then(() => self.skipWaiting())));

// Maže jen staré verze Portfolia – mezipaměti ostatních aplikací na tomto webu nechává být.
self.addEventListener('activate', e => e.waitUntil(
  caches.keys()
    .then(keys => Promise.all(keys
      .filter(k => k.startsWith('portfolio-test-') && k !== CACHE).map(k => caches.delete(k))))
    .then(() => self.clients.claim())));

self.addEventListener('fetch', e => {
  if (e.request.method !== 'GET' || new URL(e.request.url).origin !== location.origin) return;
  e.respondWith(caches.open(CACHE).then(async c =>
    await c.match(e.request, { ignoreSearch: true })
    || (e.request.mode === 'navigate' && await c.match('index.html'))
    || fetch(e.request)));
});
