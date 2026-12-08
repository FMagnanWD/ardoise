// Mode démo de Jetonnette (« Voir la démo » : #/demo). Une association fictive, déjà remplie, sur cet
// onglet seulement. Chargé avant tout le reste : tant que la démo est active, tout ce que l'app range sur
// l'appareil part dans sessionStorage sous le préfixe « demo: ». Les vraies données (localStorage) ne sont
// ni lues ni écrites, et l'app ne parle jamais au serveur (DEMO dans api(), syncNow(), fetchCard()…).

const DEMO_FLAG = 'ardoise.demo', DEMO_PREFIX = 'demo:';
const DEMO_FRESH = location.hash.startsWith('#/demo');
const DEMO = DEMO_FRESH || sessionStorage.getItem(DEMO_FLAG) === '1';

function demoClear() {
  for (const k of Object.keys(sessionStorage)) if (k.startsWith(DEMO_PREFIX)) sessionStorage.removeItem(k);
  sessionStorage.removeItem('ardoise.asso.cart'); // le panier vit dans sessionStorage, hors préfixe
}

// Quitter : on efface l'association fictive et on repart sur les vraies données.
function demoExit(to) {
  demoClear();
  sessionStorage.removeItem(DEMO_FLAG);
  location.replace(to);
  if (to.split('#')[0] === location.pathname) location.reload();
}

if (DEMO) {
  const keys = () => Object.keys(sessionStorage).filter(k => k.startsWith(DEMO_PREFIX));
  const shadow = {
    getItem: k => sessionStorage.getItem(DEMO_PREFIX + k),
    setItem: (k, v) => sessionStorage.setItem(DEMO_PREFIX + k, String(v)),
    removeItem: k => sessionStorage.removeItem(DEMO_PREFIX + k),
    clear: () => keys().forEach(k => sessionStorage.removeItem(k)),
    key: i => keys()[i]?.slice(DEMO_PREFIX.length) ?? null,
    get length() { return keys().length; },
  };
  Object.defineProperty(window, 'localStorage', { configurable: true, get: () => shadow });
  if (DEMO_FRESH) {
    demoClear();
    sessionStorage.setItem(DEMO_FLAG, '1');
    demoSeed();
    history.replaceState(null, '', location.pathname + '#/');
  }
}

// Ouvrir la démo depuis l'app (lien « Voir la démo ») : on recharge pour l'installer proprement.
addEventListener('hashchange', () => { if (location.hash.startsWith('#/demo')) location.reload(); });

function demoSeed() {
  // Tirage fixe : la même démo à chaque fois (captures d'écran comparables).
  let seed = 7;
  const rnd = () => ((seed = (seed * 16807) % 2147483647) - 1) / 2147483646;
  const pick = list => list[Math.floor(rnd() * list.length)];
  let n = 0;
  const id = () => 'demo' + (++n).toString(36);
  const token = () => Array.from({ length: 22 }, () => pick('ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789')).join('');
  const DAY = 864e5, now = Date.now();
  const day = ms => { const d = new Date(ms - 6 * 3600e3); d.setMinutes(d.getMinutes() - d.getTimezoneOffset()); return d.toISOString().slice(0, 10); };
  const today = day(now);
  const soireeStart = new Date(today + 'T06:00').getTime();

  const stands = [{ id: 'demo-buvette', name: 'Buvette' }, { id: 'demo-crepes', name: 'Crêpes' }, { id: 'demo-grill', name: 'Grill' }];
  const products = [
    ['Bière', 300], ['Soda', 200], ['Eau', 100], ['Café', 150],
    ['Crêpe sucre', 250], ['Crêpe chocolat', 300], ['Saucisse-frites', 600], ['Merguez', 500],
  ].map(([name, price], order) => ({ id: 'demo-p' + order, name, price, order }));
  const menu = { 'demo-buvette': products.slice(0, 4), 'demo-crepes': products.slice(4, 6), 'demo-grill': products.slice(6) };
  const events = [
    { id: 'demo-fete', name: 'Fête du village', start: today, end: day(now + DAY), directPay: false },
    { id: 'demo-loto', name: 'Grand loto', start: day(now - 40 * DAY), end: day(now - 40 * DAY), directPay: true },
  ];
  const names = ['Léa', 'Hugo', 'Chloé', 'Lucas', 'Manon', 'Jules', 'Camille', 'Nathan', 'Inès', 'Louis', 'Sarah', 'Gabriel', 'Emma', 'Arthur', 'Zoé', 'Paul', 'Jeanne', 'Marcel'];
  const codes = new Set();
  const code = () => { let c; do c = String(1000 + Math.floor(rnd() * 9000)); while (codes.has(c)); codes.add(c); return c; };
  const wallets = names.map(name => ({ id: id(), code: code(), token: token(), name, createdAt: now - 60 * DAY, blocked: false }));

  const moves = [];
  const topup = (w, amount, at) => moves.push({ id: id(), type: 'topup', walletId: w.id, amount, method: pick(['Espèces', 'CB', 'Espèces']), at, standId: 'Accueil', device: 'demo-accueil' });
  const spend = (w, at, budget) => {
    const stand = pick(stands), p = pick(menu[stand.id]), qty = p.price * 2 <= budget && rnd() < .3 ? 2 : 1;
    if (p.price * qty > budget) return 0;
    moves.push({ id: id(), type: 'spend', walletId: w.id, lines: [{ productId: p.id, label: p.name, price: p.price, qty }], seen: budget, offline: false, at, standId: stand.name, device: stand.id });
    return p.price * qty;
  };

  // Le loto, il y a 40 jours : quelques cartes, et des grilles vendues sans carte.
  const loto = new Date(events[1].start + 'T20:00').getTime();
  wallets.slice(0, 8).forEach((w, i) => {
    const at = loto + i * 6 * 60e3;
    topup(w, pick([1000, 1500, 2000]), at);
    let left = moves.at(-1).amount;
    for (let k = 1; k <= 2; k++) left -= spend(w, at + k * 25 * 60e3, left);
  });
  for (let i = 0; i < 9; i++) moves.push({ id: id(), type: 'sale', lines: [{ productId: 'libre:grille de loto', label: 'Grille de loto', price: 500, qty: 1 + (i % 3) }], method: i % 3 ? 'Espèces' : 'CB', at: loto + i * 9 * 60e3, standId: 'Buvette', device: 'demo-buvette' });

  // La fête, ce soir : les dernières heures, jusqu'à il y a deux minutes.
  const from = Math.max(soireeStart, now - 4 * 3600e3), to = now - 2 * 60e3, span = Math.max(to - from, 60e3);
  wallets.forEach((w, i) => {
    const t0 = from + span * (i / wallets.length) * .5;
    if (w.name === 'Marcel') { // une carte presque vide : 1,50 €, pour voir l'écran « Refusé »
      topup(w, 1000, t0);
      for (const [p, k] of [[products[6], 1], [products[4], 2]]) moves.push({ id: id(), type: 'spend', walletId: w.id, lines: [{ productId: p.id, label: p.name, price: p.price, qty: 1 }], seen: 0, offline: false, at: t0 + k * 20 * 60e3, standId: k === 1 ? 'Grill' : 'Crêpes', device: k === 1 ? 'demo-grill' : 'demo-crepes' });
      return;
    }
    const before = moves.filter(m => m.walletId === w.id).reduce((s, m) => s + (m.type === 'topup' ? m.amount : -m.lines[0].price * m.lines[0].qty), 0);
    let left = before;
    topup(w, pick([1000, 1500, 2000, 3000]), t0); left += moves.at(-1).amount;
    const count = 1 + Math.floor(rnd() * 4);
    for (let k = 1; k <= count; k++) left -= spend(w, t0 + (span * .5 / wallets.length) * k / count + k * 60e3, left);
  });
  moves.sort((a, b) => a.at - b.at);

  const db = {
    products: [], clients: [], entries: [], payments: [], services: [],
    asso_wallets: wallets, asso_moves: moves, asso_products: products,
    asso_settings: [{ id: 'demo-settings', offlineCap: 500, refundAllowed: true, stands, events, brand: { name: 'Comité des fêtes de démo' } }],
  };
  localStorage.setItem('ardoise.v2', JSON.stringify({ db, snap: {}, lastPull: new Date().toISOString() }));
  localStorage.setItem('ardoise.session', JSON.stringify({ access_token: 'demo', refresh_token: 'demo', expires_at: 9999999999, email: 'demo@jetonnette.fr', mode: 'asso' }));
  localStorage.setItem('ardoise.asso.device', JSON.stringify({ device: 'demo-accueil', role: 'accueil', standName: 'Accueil' }));
  localStorage.setItem('ardoise.access', JSON.stringify({ plan: 'offert', until: null, checkedAt: now }));
}

// Bandeau permanent : on sait toujours qu'on est en démo, et comment en sortir.
if (DEMO) addEventListener('DOMContentLoaded', () => {
  document.body.classList.add('demo');
  document.body.insertAdjacentHTML('afterbegin', `<div class="demo-bar" role="status">
    <span><b>Démo</b> · association fictive, rien n’est enregistré</span>
    <button type="button" data-demo="signup">Créer le compte de mon association</button>
    <button type="button" data-demo="quit">Quitter</button></div>`);
  document.querySelector('.demo-bar').addEventListener('click', e => {
    const b = e.target.closest('[data-demo]');
    if (b) demoExit(b.dataset.demo === 'signup' ? location.pathname + '#/inscription' : 'associations/');
  });
  document.head.insertAdjacentHTML('beforeend', `<style>
    .demo-bar{position:fixed;top:0;left:0;right:0;z-index:50;display:flex;align-items:center;gap:8px;min-height:40px;padding:calc(4px + env(safe-area-inset-top)) 12px 4px;background:#ffd60a;color:#4d3f00;font-size:13px}
    .demo-bar span{flex:1;min-width:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
    .demo-bar button{border:0;border-radius:8px;padding:6px 10px;font:600 13px/1.1 inherit;background:#4d3f00;color:#fff;white-space:nowrap}
    .demo-bar [data-demo=quit]{background:none;color:#4d3f00;text-decoration:underline}
    body.demo .app{height:calc(100% - 40px - env(safe-area-inset-top));margin-top:calc(40px + env(safe-area-inset-top))}
    @media (max-width:560px){.demo-bar{font-size:12px}.demo-bar [data-demo=signup]{font-size:12px;padding:6px 8px}}
  </style>`);
});
