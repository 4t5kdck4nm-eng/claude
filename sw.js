// Úklid: PDF aplikace dříve bydlela přímo zde a její offline kopie by na už
// nainstalovaných zařízeních zakrývala rozcestník i ostatní aplikace.
// Tento soubor ji odstraní a sám se odregistruje. Nemažte ho.
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', e => e.waitUntil(
  Promise.all(['pdf-na-text-1', 'pdf-na-text-2'].map(k => caches.delete(k)))
    .then(() => self.registration.unregister())));
