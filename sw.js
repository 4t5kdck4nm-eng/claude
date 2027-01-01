// Při každé změně souborů zvyšte číslo verze, jinak iPad použije starou kopii.
const VERSION = 'pdf-na-text-2';
const FILES = ['./', 'index.html', 'app.js', 'extract.js', 'pdf.js', 'pdf.worker.js',
  'ocr.js', 'ocr-lib.js', 'ocr-worker.js', 'ocr-core.js',
  'ces.traineddata.gz', 'slk.traineddata.gz', 'eng.traineddata.gz', 'deu.traineddata.gz',
  'cmaps.json', 'manifest.webmanifest', 'icon.png'];

self.addEventListener('install', e => e.waitUntil(
  caches.open(VERSION)
    .then(c => c.addAll(FILES.map(f => new Request(f, { cache: 'reload' }))))
    .then(() => self.skipWaiting())));

self.addEventListener('activate', e => e.waitUntil(
  caches.keys()
    .then(keys => Promise.all(keys
      .filter(k => k.startsWith('pdf-na-text-') && k !== VERSION).map(k => caches.delete(k))))
    .then(() => self.clients.claim())));

self.addEventListener('fetch', e => {
  if (e.request.method !== 'GET' || new URL(e.request.url).origin !== location.origin) return;
  // Složky blog/ a kakeibo/ jsou samostatné aplikace.
  if (['blog/', 'kakeibo/'].some(d => e.request.url.startsWith(new URL(d, self.registration.scope).href))) return;
  e.respondWith(caches.open(VERSION).then(async c =>
    await c.match(e.request, { ignoreSearch: true })
    || (e.request.mode === 'navigate' && await c.match('index.html'))
    || fetch(e.request)));
});
