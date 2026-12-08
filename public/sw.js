// Garde l'application en cache pour qu'elle s'ouvre même sans réseau.
// Réseau d'abord (pour recevoir les mises à jour), cache si le réseau échoue ou traîne plus de 3 s.
// cache: 'no-cache' / 'reload' : toujours revalider auprès du serveur, sinon le cache HTTP du navigateur
// peut resservir un ancien fichier et la mise à jour n'arrive jamais.
const CACHE = 'ardoise-v24';
const FILES = ['./', './index.html', './demo.js', './asso.js', './compte.js', './vendor/qrcode.js', './vendor/jsQR.js', './manifest.webmanifest', './icon.png', './icon-192.png', './jetonnette-192.png', './jetonnette-512.png', './jetonnette.svg'];

self.addEventListener('install', e => {
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(FILES.map(f => new Request(f, { cache: 'reload' })))));
  self.skipWaiting();
});

self.addEventListener('activate', e => e.waitUntil(
  caches.keys().then(keys => Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k)))).then(() => self.clients.claim())
));

self.addEventListener('fetch', e => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== location.origin || /^\/(rest|auth)\//.test(url.pathname)) return;
  const net = caches.open(CACHE).then(c => fetch(e.request, { cache: 'no-cache' }).then(r => {
    if (r.ok) c.put(e.request, r.clone());
    return r;
  }));
  const cached = () => caches.match(e.request, { ignoreSearch: true });
  e.waitUntil(net.catch(() => {}));
  e.respondWith(Promise.race([net, new Promise(r => setTimeout(r, 3000))]).catch(() => null)
    .then(r => r || cached().then(hit => hit || net)));
});
