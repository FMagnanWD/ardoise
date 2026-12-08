// Domaines (Cloudflare Pages). Le même dossier public/ sert tout :
//   jetonnette.fr      → la vitrine Jetonnette, à la racine (fichiers de public/associations/)
//   app.jetonnette.fr  → l'app, en Jetonnette (voir HOST_MODE dans public/index.html)
//   ardoisebar.fr      → l'app, en Ardoise
// Sur toute autre adresse (ardoisebar.pages.dev, aperçus), rien ne change.
// La vitrine garde dans ses fichiers les adresses ardoisebar.pages.dev : on les réécrit ici à la volée,
// pour n'avoir qu'une source.

const VITRINE = 'https://jetonnette.fr';
const APP = 'https://app.jetonnette.fr';
// À passer à true une fois jetonnette.fr en ligne : ardoisebar.pages.dev/associations/ y redirige alors
// (sinon Google voit deux fois la même page).
const VITRINE_EN_LIGNE = false;

// Ordre important : du plus précis au plus général.
const REWRITES = [
  ['https://ardoisebar.pages.dev/associations/', VITRINE + '/'],
  ['https://ardoisebar.pages.dev/jetonnette-512.png', VITRINE + '/jetonnette-512.png'],
  ['https://ardoisebar.pages.dev/sitemap.xml', VITRINE + '/sitemap.xml'],
  ['https://ardoisebar.pages.dev/', APP + '/'],
  ['href="/#', `href="${APP}/#`],
  ['href="/"', `href="${APP}/"`],
  ['href="/associations/', 'href="/'],
  ['src="/associations/', 'src="/'],
];
const rewrite = text => REWRITES.reduce((t, [a, b]) => t.replaceAll(a, b), text);

// Fichiers communs servis tels quels à la racine des deux sites.
const SHARED = new Set(['/jetonnette.svg', '/jetonnette-192.png', '/jetonnette-512.png']);
// Fichiers communs dont les adresses doivent être réécrites pour la vitrine.
const SHARED_TEXT = new Set(['/robots.txt', '/sitemap.xml', '/llms.txt']);

const moved = (to, status = 301) => new Response(null, { status, headers: { Location: to } });

async function rewritten(res) {
  const type = res.headers.get('Content-Type') ?? '';
  if (!res.ok || !/text\/|xml|markdown/.test(type)) return res;
  const headers = new Headers(res.headers);
  if (headers.has('Link')) headers.set('Link', rewrite(headers.get('Link')));
  headers.delete('Content-Length');
  headers.delete('ETag');
  return new Response(rewrite(await res.text()), { status: res.status, headers });
}

export async function onRequest({ request, next, env }) {
  const url = new URL(request.url);
  const host = url.hostname, path = url.pathname, rest = path.slice('/associations'.length) + url.search;

  if (host === 'www.jetonnette.fr') return moved(VITRINE + path + url.search);
  if (host === 'www.ardoisebar.fr') return moved('https://ardoisebar.fr' + path + url.search);

  if (host === 'jetonnette.fr') {
    if (path === '/associations' || path.startsWith('/associations/')) return moved(VITRINE + (rest || '/'));
    if (SHARED.has(path)) return next();
    const asset = SHARED_TEXT.has(path) ? path : '/associations' + path;
    return rewritten(await env.ASSETS.fetch(new Request(new URL(asset, url), request)));
  }

  const appHost = host === 'app.jetonnette.fr' || host === 'ardoisebar.fr';
  if ((appHost || VITRINE_EN_LIGNE) && (path === '/associations' || path.startsWith('/associations/'))) return moved(VITRINE + (rest || '/'));
  // L'app n'a rien à indexer derrière sa connexion.
  if (host === 'app.jetonnette.fr' && path === '/robots.txt') return new Response('User-agent: *\nDisallow: /\n', { headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
  if (host === 'ardoisebar.fr' && path === '/robots.txt') return new Response('User-agent: *\nAllow: /\n', { headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
  return next();
}
