// Copia locale della pagina. Prima la rete, poi la copia: in linea si usa sempre l'ultima versione.
// 'no-cache' chiede conferma al sito: GitHub Pages lascerebbe usare file vecchi per 10 minuti.
const CACHE = 'get4s-1';
const PAGES = ['./', 'usb.html', 'bluetooth.html', 'styles.css', 'site.js', 'readers.js', 'camera.js', 'app.js',
  'flasher.js', 'ble.js', 'bluetooth.js', 'vendor/esptool-js/bundle.js', 'firmware/manifest.json'];

// Si sostituisce tutto insieme e solo se ogni file è arrivato: mai un manifesto con un altro firmware.
async function refresh() {
  const get = async (path) => {
    const r = await fetch(path, { cache: 'no-store' });
    if (!r.ok) throw new Error(path);
    return [path, r];
  };
  const files = await Promise.all(PAGES.map(get));
  const text = await files.at(-1)[1].clone().text();
  const cache = await caches.open(CACHE);
  const saved = await cache.match('firmware/manifest.json');
  if (!saved || await saved.text() !== text)
    files.push(...await Promise.all(JSON.parse(text).parts.map((p) => get('firmware/' + p.file))));
  await Promise.all(files.map(([path, r]) => cache.put(path, r)));
}
self.addEventListener('install', (e) => { self.skipWaiting(); e.waitUntil(refresh()); });
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));
self.addEventListener('message', (e) => e.waitUntil((async () => {
  try { await refresh(); } catch { /* senza rete resta la copia precedente */ }
  e.source.postMessage({ offline: Boolean(await caches.match('firmware/manifest.json')) });
})()));
self.addEventListener('fetch', (e) => {
  if (e.request.method !== 'GET' || new URL(e.request.url).origin !== location.origin) return;
  e.respondWith((async () => {
    try {
      const r = await fetch(e.request, { cache: 'no-cache', signal: AbortSignal.timeout(15000) });
      if (r.ok) return r;
      throw new Error();
    } catch {
      return await caches.match(e.request, { ignoreSearch: true }) || Response.error();
    }
  })());
});
