/* Editor de fotos · modo sin conexión.
   Guarda una copia de la página la primera vez que se abre con internet. Después:
   - abre al instante la copia guardada y, en segundo plano, descarga la versión más reciente para la próxima vez
     (la propia app avisa cuando hay una versión nueva y permite aplicarla en el momento);
   - sin internet funciona igual. Las fotos nunca salen del teléfono.
   Para forzar una limpieza total, cambia el número de CACHE. */
const CACHE = 'editor-fotos-v3';

self.addEventListener('install', e => {
  self.skipWaiting();
  e.waitUntil(caches.open(CACHE).then(c => c.add(new Request('./', { cache: 'reload' }))));
});

self.addEventListener('activate', e => {
  e.waitUntil(
    caches.keys()
      .then(ks => Promise.all(ks.filter(k => k !== CACHE).map(k => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', e => {
  const r = e.request;
  if (r.method !== 'GET' || new URL(r.url).origin !== self.location.origin) return;
  if (r.headers.has('x-version-check')) return;            // la comprobación de versión de la app va directa a internet
  e.respondWith(copiaPrimero(e, r));
});

async function copiaPrimero(e, r){
  const cache = await caches.open(CACHE);
  const copia = (await cache.match(r)) || (r.mode === 'navigate' ? await cache.match('./') : undefined);
  const red = fetch(r, { cache: 'no-cache' }).then(res => {
    if (res && res.ok) cache.put(r, res.clone());
    return res;
  });
  if (copia) { e.waitUntil(red.catch(() => {})); return copia; }   // al instante; la versión nueva se guarda para la próxima
  return red;                                                      // primera vez: hay que esperar a la red
}
