// Mode associatif : cartes prépayées pour les événements associatifs (buvette, stands…).
// Chargé avant le script principal : ce fichier ne fait que déclarer des fonctions, il ne lit
// ni n'écrit rien de index.html (db, save, sheet…) avant d'être appelé depuis render()/les actions.
//
// Le solde d'une carte n'est jamais stocké : il se calcule en additionnant ses mouvements
// (recharges − achats − remboursements), exactement comme account() le fait pour l'ardoise d'un
// client. Deux postes qui débitent la même carte en même temps hors ligne créent chacun leur
// propre ligne : rien n'est jamais réécrit, donc rien ne se perd, même si le solde peut
// temporairement passer sous zéro (voir canSpend).

const ASSO_DEVICE_KEY = 'ardoise.asso.device';

function assoDevice() {
  try { return JSON.parse(localStorage.getItem(ASSO_DEVICE_KEY)); } catch { return null; }
}
function setAssoDevice(cfg) { localStorage.setItem(ASSO_DEVICE_KEY, JSON.stringify(cfg)); }

// Un seul enregistrement de réglages par compte. Son id est tiré au hasard à la première sauvegarde :
// les ids de ardoise_records sont uniques pour TOUS les comptes, un id fixe entrerait en conflit avec
// celui d'une autre association. (Les comptes déjà créés gardent leur id « settings ».)
function assoSettings() {
  return { offlineCap: null, refundAllowed: true, stands: [], ...db.asso_settings[0], id: db.asso_settings[0]?.id ?? uid() };
}
function saveAssoSettings(patch) {
  db.asso_settings = [{ ...assoSettings(), ...patch }];
  save();
}

const assoProducts = () => [...db.asso_products].sort((a, b) => (a.order ?? 0) - (b.order ?? 0));

// ---------- Événements (Noël, loto, fête…) ----------
// Un événement = un nom, ses soirées de début et de fin (incluses), et sa propre carte : les produits
// portant son eventId. Les produits sans eventId forment la carte permanente. Gardés dans asso_settings
// comme les stands : aucun changement de schéma. Les cartes des participants servent à tous les événements.
// Les chiffres d'un événement se lisent par ses dates, pas par une étiquette posée sur chaque vente :
// corriger les dates d'un événement corrige aussi ses chiffres.
const assoEvents = () => [...(assoSettings().events ?? [])].sort((a, b) => b.start.localeCompare(a.start) || b.end.localeCompare(a.end));
const eventOfDay = day => assoEvents().find(e => e.start <= day && day <= e.end) ?? null; // chevauchement : le plus récent
const currentEvent = () => eventOfDay(soiree(Date.now()));
const menuOf = eventId => assoProducts().filter(p => (p.eventId ?? null) === eventId);
// Ce que les stands vendent : la carte de l'événement en cours, ou la carte permanente s'il n'en a pas.
function sellingMenu() {
  const ev = currentEvent(), own = ev ? menuOf(ev.id) : [];
  return own.length ? own : menuOf(null);
}
function copyMenu(fromEventId, toEventId) {
  for (const p of menuOf(fromEventId)) db.asso_products.push({ ...p, id: uid(), eventId: toEventId ?? undefined });
  save();
}
function saveEvent(ev) {
  const events = (assoSettings().events ?? []).filter(e => e.id !== ev.id);
  saveAssoSettings({ events: [...events, ev] });
}
function removeEvent(id) {
  db.asso_products = db.asso_products.filter(p => p.eventId !== id);
  saveAssoSettings({ events: (assoSettings().events ?? []).filter(e => e.id !== id) });
}
const evDate = (d, opts = {}) => new Date(d + 'T12:00').toLocaleDateString('fr-FR', { day: 'numeric', month: 'short', ...opts });
const eventDates = e => e.start === e.end ? evDate(e.start, { weekday: 'short' })
  : e.start.slice(0, 7) === e.end.slice(0, 7) ? `${+e.start.slice(8)}–${evDate(e.end)}` : `${evDate(e.start)} – ${evDate(e.end)}`;
const eventStatus = e => { const t = soiree(Date.now()); return e.end < t ? 'past' : e.start > t ? 'soon' : 'now'; };
const eventBadge = e => ({ now: '<span class="badge green">En cours</span>', soon: '<span class="badge orange">À venir</span>', past: '' })[eventStatus(e)];

// ---------- Cœur pur : mouvements, solde, autorisation ----------
// Un mouvement est de type 'topup' (recharge), 'spend' (achat par carte), 'sale' (vente sans carte,
// payée en espèces ou CB au stand, sans walletId), 'refund' (remboursement)
// ou 'void' (annulation d'un des trois précédents, jamais une suppression).

function effect(m) {
  if (m.type === 'topup') return m.amount;
  if (m.type === 'spend') return -sum(m.lines, l => l.price * l.qty);
  if (m.type === 'refund') return -m.amount;
  return 0; // void
}

// Mouvements d'une carte, triés, avec les annulés marqués (jamais retirés de la liste : l'historique
// doit montrer l'erreur ET sa correction).
function walletMoves(walletId) {
  const mine = db.asso_moves.filter(m => m.walletId === walletId);
  const voided = new Set(mine.filter(m => m.type === 'void').map(m => m.target));
  return mine.filter(m => m.type !== 'void').map(m => ({ ...m, voided: voided.has(m.id) })).sort((a, b) => a.at - b.at);
}

function walletBalance(walletId) {
  return sum(walletMoves(walletId).filter(m => !m.voided), effect);
}

// Décision d'un poste, toujours locale, jamais en attente du réseau.
// `fresh` = une synchro vient de réussir juste avant cet appel (voir syncFreshAsso) : on fait alors
// confiance au solde calculé. Sinon, un dépassement reste autorisé mais plafonné par carte
// (réglage « plafond hors ligne »), pour borner les ventes à une carte dont le vrai solde est
// peut-être déjà épuisé ailleurs. Jamais de refus pour une carte qui a encore du solde.
function canSpend(balance, amount, wallet, fresh) {
  if (wallet.blocked) return { ok: false, reason: 'blocked', missing: 0 };
  const after = balance - amount;
  if (after >= 0) return { ok: true, balanceAfter: after };
  const cap = assoSettings().offlineCap;
  if (!fresh && (cap == null || -after <= cap)) return { ok: true, balanceAfter: after };
  return { ok: false, reason: 'insufficient', missing: -after };
}

// Essaie une synchro avant de décider, sans jamais bloquer plus que `ms`.
function syncFreshAsso(ms) {
  return Promise.race([
    syncNow().then(() => sync.state === 'ok'),
    new Promise(r => setTimeout(() => r(false), ms)),
  ]);
}

// ---------- Écritures : les seules façons de faire grandir le journal ----------

function recordSpend(walletId, lines, standName, fresh) {
  const w = db.asso_wallets.find(x => x.id === walletId);
  if (!w) return { ok: false, reason: 'unknown', missing: 0 };
  const amount = sum(lines, l => l.price * l.qty);
  const balance = walletBalance(walletId);
  const r = canSpend(balance, amount, w, fresh);
  if (!r.ok) return { ...r, balance };
  const id = uid();
  db.asso_moves.push({ id, type: 'spend', walletId, lines, seen: balance, offline: !fresh, at: Date.now(), standId: standName, device: assoDevice().device });
  save();
  return { ...r, moveId: id };
}

// Vente sans carte (loto, entrée, don…), permise pendant un événement qui l'accepte. Aucune carte
// n'est débitée : la vente compte dans les ventes du stand et dans l'encaissé, jamais dans un solde.
const DIRECT_METHODS = ['Espèces', 'CB'];
const directPayAllowed = () => !!currentEvent()?.directPay;
function recordSale(lines, method, standName) {
  const id = uid();
  db.asso_moves.push({ id, type: 'sale', lines, method, at: Date.now(), standId: standName, device: assoDevice().device });
  save();
  return id;
}
const isSale = m => m.type === 'spend' || m.type === 'sale';

function recordTopup(walletId, amount, method, standName) {
  db.asso_moves.push({ id: uid(), type: 'topup', walletId, amount, method, at: Date.now(), standId: standName, device: assoDevice().device });
  save();
  return walletBalance(walletId);
}

function recordRefund(walletId, amount, method, standName) {
  const balance = walletBalance(walletId);
  if (amount > balance) return { ok: false };
  db.asso_moves.push({ id: uid(), type: 'refund', walletId, amount, method, at: Date.now(), standId: standName, device: assoDevice().device });
  save();
  return { ok: true, balanceAfter: balance - amount };
}

// Id déterministe : deux postes qui annulent le même mouvement en même temps, hors ligne,
// écrivent la même ligne et ne peuvent donc pas annuler deux fois.
function voidMove(targetId, reason) {
  if (db.asso_moves.some(m => m.id === 'void:' + targetId)) return { ok: true };
  const target = db.asso_moves.find(m => m.id === targetId);
  if (!target || target.type === 'void') return { ok: false };
  db.asso_moves.push({ id: 'void:' + targetId, type: 'void', walletId: target.walletId, target: targetId, reason, at: Date.now(), standId: posteName(), device: assoDevice().device });
  save();
  return { ok: true };
}

function blockWallet(id, blocked) {
  const w = db.asso_wallets.find(x => x.id === id);
  if (w) { w.blocked = blocked; save(); }
}

// Supprimer une carte = la retirer de la liste, pas effacer son histoire : ses mouvements restent dans
// le journal et le bilan, et son code reste réservé (une carte imprimée ne doit jamais retomber sur
// une carte neuve). Seulement une carte bloquée à 0 € : on ne fait disparaître ni un avoir ni une dette.
function canRemoveWallet(w) {
  if (!w.blocked) return { ok: false, reason: 'Bloque d’abord la carte.' };
  const balance = walletBalance(w.id);
  if (balance > 0) return { ok: false, reason: `Il reste ${eur(balance)} sur cette carte : transfère-les (Carte perdue) ou rembourse-les d’abord.` };
  if (balance < 0) return { ok: false, reason: `Cette carte doit encore ${eur(-balance)} : elle reste dans « Cartes à régulariser ».` };
  return { ok: true };
}
function removeWallet(w) {
  if (!canRemoveWallet(w).ok) return false;
  w.removed = true; w.removedAt = Date.now();
  save();
  return true;
}
const liveWallets = () => db.asso_wallets.filter(w => !w.removed);

function newCode() {
  const existing = new Set(db.asso_wallets.map(w => w.code));
  let code;
  do { code = String(Math.floor(1000 + Math.random() * 9000)); } while (existing.has(code));
  return code;
}
// Une carte n'est créée qu'avec sa première recharge : abandonner la saisie ne laisse pas de carte vide.
function issueWalletWithTopup(name, amount, method, standName) {
  const w = { id: uid(), code: newCode(), token: newToken(), name: (name || '').trim(), createdAt: Date.now(), blocked: false };
  db.asso_wallets.push(w);
  recordTopup(w.id, amount, method, standName);
  return w;
}

// ---------- Identité de l'association : nom et logo ----------
// Gardés dans asso_settings comme les stands, et servis à la page publique du participant par asso_card.
// Le logo est réduit à 160 px avant d'être enregistré : il reste léger à synchroniser.
const assoBrand = () => assoSettings().brand ?? {};
// Logo de l'association, sinon l'icône Jetonnette.
const brandMark = brand => `<img class="logo brand-logo" src="${esc(brand?.logo || 'jetonnette.svg')}" alt="${esc(brand?.logo ? brand.name || 'Logo' : 'Jetonnette')}">`;

// Avec un logo, le QR passe en correction « H » (30 % du code reconstituable) et le logo, posé au
// centre sur fond blanc, n'en couvre qu'environ 6 % : le QR reste lisible par tous les lecteurs.
const qrBlock = (text, logo, id) => `<div class="qr${logo ? ' has-logo' : ''}"${id ? ` id="${id}"` : ''}>${qrSvg(text, logo ? 'H' : 'M')}${logo ? `<img src="${esc(logo)}" alt="">` : ''}</div>`;

async function resizeLogo(file, size = 160) {
  const url = URL.createObjectURL(file), img = new Image();
  try { img.src = url; await img.decode(); } finally { URL.revokeObjectURL(url); }
  const k = Math.min(1, size / Math.max(img.naturalWidth, img.naturalHeight));
  const c = document.createElement('canvas');
  c.width = Math.max(1, Math.round(img.naturalWidth * k)); c.height = Math.max(1, Math.round(img.naturalHeight * k));
  c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
  const webp = c.toDataURL('image/webp', 0.9); // Safari ancien : pas de WebP, PNG à la place
  return webp.startsWith('data:image/webp') ? webp : c.toDataURL('image/png');
}

// ---------- QR : jeton secret de la carte ----------
// Le QR porte un jeton aléatoire de 128 bits, pas le code à 4 chiffres : on ne peut pas
// fabriquer le QR d'une carte en devinant son numéro. Le code reste un secours à taper.

const newToken = () => btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(16))))
  .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

function walletToken(w) {
  if (!w.token) { w.token = newToken(); save(); }
  return w.token;
}

// Nouveau QR (carte photographiée, QR partagé…) : l'ancien ne fonctionne plus, le solde ne bouge pas.
function reissueToken(w) { w.token = newToken(); save(); }

// Le code de secours suit le jeton dans l'URL, pour que la page du participant puisse l'afficher.
const cardUrl = w => `${location.origin}${location.pathname}#/w/${walletToken(w)}/${w.code}`;
const tokenOf = text => text.match(/#\/w\/([\w-]{16,})/)?.[1] ?? (/^[\w-]{16,}$/.test(text) ? text : null);

// Texte scanné ou tapé → carte : 4 chiffres, URL de carte ou jeton seul.
function findWallet(text) {
  const t = text.trim();
  if (/^\d{4}$/.test(t)) return db.asso_wallets.find(w => w.code === t) ?? null;
  const token = tokenOf(t);
  return token ? db.asso_wallets.find(w => w.token === token) ?? null : null;
}

const qrSvg = (text, level = 'M') => {
  const q = qrcode(0, level);
  q.addData(text); q.make();
  return q.createSvgTag({ cellSize: 4, margin: 16, scalable: true });
};

let jsQRLoading;
const loadJsQR = () => jsQRLoading ??= new Promise((ok, ko) => {
  const s = document.createElement('script');
  s.src = 'vendor/jsQR.js';
  s.onload = ok;
  s.onerror = () => { jsQRLoading = null; ko(new Error('jsQR')); };
  document.head.append(s);
});

// Caméra arrière dans `box`. Résout avec le texte du premier QR lu, ou null si la fenêtre se ferme.
// Lecteur natif quand il existe (Android/Chrome), sinon jsQR (iPhone/iPad), chargé à la demande.
async function scanQR(box) {
  const stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' }, audio: false });
  const video = document.createElement('video');
  video.setAttribute('playsinline', ''); video.muted = true;
  box.replaceChildren(video);
  try {
    video.srcObject = stream;
    await video.play();
    const native = 'BarcodeDetector' in window && (await BarcodeDetector.getSupportedFormats()).includes('qr_code');
    const detector = native ? new BarcodeDetector({ formats: ['qr_code'] }) : null;
    if (!detector) await loadJsQR();
    const canvas = document.createElement('canvas'), ctx = canvas.getContext('2d', { willReadFrequently: true });
    while (box.isConnected && dlg.open) {
      await new Promise(r => setTimeout(r, 120));
      if (video.readyState < 2) continue;
      if (detector) {
        const [hit] = await detector.detect(video);
        if (hit) return hit.rawValue;
        continue;
      }
      const scale = Math.min(1, 640 / video.videoWidth);
      canvas.width = video.videoWidth * scale; canvas.height = video.videoHeight * scale;
      ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
      const img = ctx.getImageData(0, 0, canvas.width, canvas.height);
      const hit = jsQR(img.data, img.width, img.height, { inversionAttempts: 'dontInvert' });
      if (hit) return hit.data;
    }
    return null;
  } finally {
    stream.getTracks().forEach(t => t.stop());
  }
}

// Lance le scan dans la `.scanbox` d'une fenêtre. Après chaque lecture la caméra s'arrête
// (sinon une carte refusée serait relue en boucle) et un bouton permet de rescanner.
function startScan(f, onText) {
  const box = f.querySelector('.scanbox');
  if (!box) return;
  if (!navigator.mediaDevices?.getUserMedia) { box.remove(); return; }
  const again = () => {
    if (!box.isConnected) return;
    box.innerHTML = `<button type="button" class="btn wide">${icon('refresh')}Scanner une carte</button>`;
    box.querySelector('button').onclick = () => startScan(f, onText);
  };
  box.innerHTML = '<p class="hint">Ouverture de la caméra…</p>';
  scanQR(box)
    .then(text => { if (text == null) return; again(); onText(text); })
    .catch(() => { if (box.isConnected) box.innerHTML = '<p class="hint">Caméra indisponible : tape le code de la carte.</p>'; });
}

// Carte perdue : une carte neuve (même prénom) reçoit le solde par un remboursement + une recharge
// de méthode "Transfert", et l'ancienne est bloquée. Le bilan sort ces transferts des recettes.
const TRANSFER = 'Transfert';
function replaceWallet(old) {
  const balance = walletBalance(old.id);
  const standId = posteName(), device = assoDevice().device, at = Date.now();
  const w = { id: uid(), code: newCode(), token: newToken(), name: old.name, createdAt: at, blocked: false };
  db.asso_wallets.push(w);
  if (balance > 0) {
    db.asso_moves.push({ id: uid(), type: 'refund', walletId: old.id, amount: balance, method: TRANSFER, at, standId, device });
    db.asso_moves.push({ id: uid(), type: 'topup', walletId: w.id, amount: balance, method: TRANSFER, at, standId, device });
  }
  old.blocked = true;
  save();
  return { wallet: w, amount: Math.max(0, balance) };
}

// ---------- Panier d'un poste ----------
// Jamais synchronisé. Gardé dans sessionStorage pour survivre au « tirer pour recharger » en plein service.

const CART_KEY = 'ardoise.asso.cart';
const loadCart = () => { try { return JSON.parse(sessionStorage.getItem(CART_KEY)) || []; } catch { return []; } };
function setCart(lines) {
  ASSO.cart = lines;
  try { sessionStorage.setItem(CART_KEY, JSON.stringify(lines)); } catch {}
}
function cartAdd(p) {
  if (!p) return;
  const line = ASSO.cart.find(l => l.productId === p.id);
  if (line) line.qty++; else ASSO.cart.push({ productId: p.id, label: p.name, price: p.price, qty: 1 });
  setCart(ASSO.cart);
}
function cartDec(productId) {
  const line = ASSO.cart.find(l => l.productId === productId);
  if (!line) return;
  if (line.qty > 1) line.qty--; else ASSO.cart = ASSO.cart.filter(l => l !== line);
  setCart(ASSO.cart);
}
const cartTotal = () => sum(ASSO.cart, l => l.price * l.qty);

// ---------- Écrans ----------

const isAccueil = () => assoDevice()?.role === 'accueil';

// ---------- Postes ----------
// L'Accueil tient la liste des stands (synchronisée, dans les réglages). Chaque appareil choisit
// son poste dans cette liste ; ce choix reste sur l'appareil. Passer en Accueil demande le mot de
// passe du compte : un bénévole de stand ne peut pas s'y mettre seul, l'organisateur jamais bloqué.

const assoStands = () => assoSettings().stands ?? [];
function posteName() {
  const d = assoDevice();
  if (!d) return '';
  if (d.role === 'accueil') return d.standName || 'Accueil';
  return assoStands().find(s => s.id === d.standId)?.name ?? d.standName ?? 'Stand';
}
function setPoste(role, stand) {
  setAssoDevice({ device: assoDevice()?.device ?? uid(), role, standId: stand?.id ?? null, standName: role === 'accueil' ? (assoDevice()?.role === 'accueil' && posteName()) || 'Accueil' : stand.name });
  location.hash = '#/';
  render();
}

// Vérifie le mot de passe du compte connecté. true / false, ou null si le réseau manque.
async function checkPassword(password) {
  if (DEMO) return true; // démo : n'importe quel mot de passe
  try { await auth('password', { email: session.email, password }); return true; }
  catch (e) { return e.auth ? false : null; }
}

const standChoices = (current) => assoStands().map(s => `<button type="button" class="poste ${current === s.id ? 'on' : ''}" data-act="assoPickStand" data-id="${s.id}"><b>${esc(s.name)}</b><span>Stand : encaisse les consommations</span></button>`).join('');

// Premier lancement sur cet appareil : juste après la connexion, donc sans redemander le mot de passe.
function viewSetup() {
  const stands = assoStands();
  app.innerHTML = `<div class="login"><form>${brandMark(assoBrand())}<h1>Ce poste</h1>
    <p class="sub">Choisis ce que fait cet appareil pendant l’événement. Ce choix reste sur cet appareil.</p>
    <div class="postes">
      <button type="button" class="poste" data-act="assoPickAccueil"><b>Accueil</b><span>Crée et recharge les cartes, gère la configuration (événements, carte, stands) et voit le bilan</span></button>
      ${standChoices(null)}
    </div>
    ${stands.length ? '' : '<p class="hint" style="margin:14px 0 0">Aucun stand pour l’instant : configure d’abord un appareil en Accueil, puis crée les stands dans l’onglet Configuration.</p>'}
  </form></div>`;
}

function deviceSheet() {
  const d = assoDevice();
  const f = sheet({
    title: 'Changer de poste',
    body: `<p class="hint">Poste actuel : <b>${esc(posteName())}</b>. Les ventes déjà faites gardent leur poste d’origine.</p>
      <div class="postes">${standChoices(d.role === 'stand' ? d.standId : null)}</div>
      ${assoStands().length ? '' : '<p class="hint">Aucun stand créé. L’Accueil les ajoute dans l’onglet Configuration.</p>'}
      ${d.role === 'accueil'
        ? `<label class="f">Nom de ce poste d’accueil<input name="accName" value="${esc(d.standName || 'Accueil')}" placeholder="Accueil"></label>`
        : `<div class="asso-unlock"><b>Passer en Accueil</b>
            <label class="f">Mot de passe du compte<input name="pw" type="password" autocomplete="current-password"></label>
            <p class="hint asso-status bad" id="assoPwErr" aria-live="polite"></p>
            <button type="button" class="btn wide" id="assoUnlock">Passer en Accueil</button></div>`}`,
    ok: d.role === 'accueil' ? 'Enregistrer' : undefined,
    onOk: fd => { setAssoDevice({ ...assoDevice(), standName: fd.get('accName').trim() || 'Accueil' }); },
  });
  f.querySelectorAll('[data-act="assoPickStand"]').forEach(b => b.onclick = () => {
    dlg.close(); setPoste('stand', assoStands().find(s => s.id === b.dataset.id));
  });
  const unlock = f.querySelector('#assoUnlock');
  if (unlock) unlock.onclick = async () => {
    const err = f.querySelector('#assoPwErr'), pw = f.querySelector('[name=pw]').value;
    if (!pw) { err.textContent = 'Tape le mot de passe du compte de l’association.'; return; }
    unlock.disabled = true; err.textContent = '';
    const ok = await checkPassword(pw);
    unlock.disabled = false;
    if (ok) { dlg.close(); setPoste('accueil'); toast('Cet appareil est maintenant l’Accueil'); }
    else err.textContent = ok === false ? 'Mot de passe incorrect.' : 'Pas de réseau : la vérification du mot de passe a besoin d’internet.';
  };
}

function standSheet(stand) {
  const f = sheet({
    title: stand ? 'Modifier le stand' : 'Nouveau stand',
    body: `<label class="f">Nom du stand<input name="name" value="${esc(stand?.name ?? '')}" placeholder="Ex. Buvette, Crêpes, Grillades" required autocomplete="off"></label>
      ${stand ? `<button type="button" class="btn ghost-danger wide" id="assoDelStand">${icon('trash')}Supprimer ce stand</button>
        <p class="hint">Les appareils déjà réglés sur ce stand gardent son nom jusqu’à ce qu’on change leur poste.</p>` : ''}`,
    ok: stand ? 'Enregistrer' : 'Ajouter le stand',
    onOk: fd => {
      const name = fd.get('name').trim();
      if (!name) return false;
      const stands = assoStands().map(s => ({ ...s }));
      if (stand) stands.find(s => s.id === stand.id).name = name;
      else stands.push({ id: uid(), name });
      saveAssoSettings({ stands });
    },
  });
  f.querySelector('[name=name]').focus();
  f.querySelector('#assoDelStand')?.addEventListener('click', () => {
    if (!confirm(`Supprimer le stand « ${stand.name} » ?`)) return;
    saveAssoSettings({ stands: assoStands().filter(s => s.id !== stand.id) });
    dlg.close(); render();
  });
}

const accueilButtons = () => `<div class="asso-cta">
  <button class="btn primary" data-act="assoNewCard">${icon('plus')}Nouvelle carte</button>
  <button class="btn" data-act="assoTopupFlow">${icon('coin')}Recharger une carte</button></div>`;

function viewStand() {
  const d = assoDevice();
  const counts = Object.fromEntries(ASSO.cart.map(l => [l.productId, l.qty]));
  const ev = currentEvent(), direct = directPayAllowed();
  app.innerHTML = `<div class="page asso-stand"><div class="page-head"><div><h1>${esc(posteName())}</h1>${ev ? `<p class="sub asso-ev">${esc(ev.name)}</p>` : ''}</div>
      <div class="asso-head-btns">${direct || mySales().length ? `<button class="btn sm" data-act="assoSales">${svgIcon(ICON_UNDO)}Dernières ventes</button>` : ''}
      <button class="btn sm" data-act="assoDevice">${icon('register')}Changer de poste</button></div></div>
    ${d.role === 'accueil' ? accueilButtons() : ''}
    <div class="tiles">${sellingMenu().map(p => `<button class="tile" data-act="assoAdd" data-id="${p.id}" style="--h:${hueFor(p)}"><span class="emo">${emojiFor(p)}</span><span class="nm">${esc(p.name)}</span><span class="pr">${eur(p.price)}</span>${counts[p.id] ? `<b class="cnt">${counts[p.id]}</b>` : ''}</button>`).join('')}
      ${direct ? `<button class="tile free" data-act="assoFree"><span class="emo">${icon('plus')}</span><span class="nm">Montant libre</span><span class="pr">Entrée, don…</span></button>` : ''}
      ${sellingMenu().length || direct ? '' : `<p class="hint">Aucun produit. ${d.role === 'accueil' ? 'Ajoute-en dans l’onglet Configuration.' : 'Demande à l’Accueil d’en ajouter.'}</p>`}</div>
    ${ASSO.cart.length ? `<div class="t-foot asso-cart${direct ? ' has-direct' : ''}">
        <div class="chips">${ASSO.cart.map(l => `<button type="button" class="chip-btn" data-act="assoCartDec" data-id="${l.productId}" aria-label="Retirer un ${esc(l.label)}">${icon('minus')}${l.qty > 1 ? l.qty + '× ' : ''}${esc(l.label)}</button>`).join('')}</div>
        <div class="sum big"><span>Total</span><b>${eur(cartTotal())}</b></div>
        ${direct ? `<div class="asso-pay"><button class="btn primary xl" data-act="assoPay">${icon('coin')}Carte</button>
          <button class="btn xl" data-act="assoPayDirect">Espèces / CB</button></div>`
          : `<button class="btn primary xl" data-act="assoPay">${icon('coin')}Payer par carte</button>`}
      </div>` : ''}
  </div>`;
}

function walletRows() {
  const q = norm(ASSO.ui.q);
  return liveWallets().map(w => ({ w, balance: walletBalance(w.id) }))
    .filter(({ w }) => !q || w.code.includes(q) || norm(w.name || '').includes(q))
    .sort((a, b) => (a.w.blocked - b.w.blocked) || a.balance - b.balance || b.w.createdAt - a.w.createdAt);
}
function renderWalletList() {
  const el = $('#assoWalletList'); if (!el) return;
  el.innerHTML = walletRows().map(({ w, balance }) => `<button class="crow ${w.blocked ? 'is-blocked' : ''}" data-act="assoOpenWallet" data-id="${w.id}">${w.blocked ? `<span class="av asso-lock">${icon('lock')}</span>` : avatar(w.name || w.code)}
    <span class="grow"><span class="nm">${esc(w.name || 'Carte ' + w.code)}</span><span class="sub">${w.code}${w.blocked ? ' <span class="badge red">Bloquée</span>' : ''}</span></span>
    <span class="amt ${balance < 0 ? 'due' : 'asso-pos'}">${balance < 0 ? '−' + eur(-balance) : eur(balance)}</span></button>`).join('') || '<p class="none">Aucune carte pour l’instant.</p>';
}
function viewCards() {
  const held = sum(liveWallets(), w => Math.max(0, walletBalance(w.id)));
  app.innerHTML = `<div class="pos solo"><aside class="clients" data-keep="clients">
      <div class="pane-head"><h1>Cartes</h1><p class="sub">Détenu par les participants <span class="asso-held">${eur(held)}</span></p>
        <form id="fAssoCards" class="search">${icon('search')}<input name="assoQ" type="search" placeholder="Chercher une carte (nom ou code)" value="${esc(ASSO.ui.q)}" autocomplete="off"></form></div>
      <div class="clist" id="assoWalletList"></div></aside>
    <section class="catalog empty-state"><div class="empty-card"><div class="empty-ic">${icon('users')}</div><h2>Choisis une carte</h2>
      <p>Touche une carte pour voir son historique, la recharger ou la corriger.</p>
      ${accueilButtons()}
    </div></section></div>`;
  renderWalletList();
}

// Carte affichée dans l'onglet Configuration : choisie par l'Accueil, sinon celle de l'événement en cours.
const shownMenu = () => (ASSO.ui.menu !== undefined && (ASSO.ui.menu === null || assoEvents().some(e => e.id === ASSO.ui.menu)) ? ASSO.ui.menu : currentEvent()?.id ?? null);

function viewAssoProducts() {
  const events = assoEvents(), menu = shownMenu(), ev = events.find(e => e.id === menu);
  const list = menuOf(menu);
  // Carte vide d'un événement : proposer de recopier une carte existante plutôt que tout ressaisir.
  const sources = [null, ...events.map(e => e.id)].filter(id => id !== menu && menuOf(id).length).slice(0, 3);
  const menuName = id => id ? esc(events.find(e => e.id === id).name) : 'Carte permanente';
  app.innerHTML = `<div class="page"><div class="page-head"><h1>Configuration</h1></div>
    <div class="section-head"><h2>Événements</h2><button class="btn sm" data-act="assoEditEvent">${icon('plus')}Nouvel événement</button></div>
    <div class="group">${events.map(e => `<button class="setrow" data-act="assoEditEvent" data-id="${e.id}">${icon('clock')}<span class="grow"><span class="asso-evname">${esc(e.name)}${eventBadge(e)}</span><span class="sub">${eventDates(e)}${e.directPay ? ' · sans carte accepté' : ''} · ${menuOf(e.id).length ? `${menuOf(e.id).length} produit${menuOf(e.id).length > 1 ? 's' : ''}` : 'carte permanente'}</span></span>${icon('chev')}</button>`).join('')
      || '<p class="hint" style="padding:8px 16px">Aucun événement. Crée un événement (Noël, loto, fête…) pour lui donner sa propre carte et suivre ses chiffres à part.</p>'}</div>
    <div class="section-head"><h2>Carte</h2><button class="btn sm" data-act="assoEditProd">${icon('plus')}Produit</button></div>
    ${events.length ? `<div class="segtabs asso-menus" role="tablist">${[null, ...events.map(e => e.id)].map(id => `<button type="button" role="tab" class="${id === menu ? 'on' : ''}" aria-selected="${id === menu}" data-act="assoMenu" data-id="${id ?? ''}">${id ? esc(events.find(e => e.id === id).name) : 'Permanente'}</button>`).join('')}</div>` : ''}
    <p class="hint">${ev ? `Vendue pendant ${esc(ev.name)} (${eventDates(ev)}).${list.length ? '' : ' Tant qu’elle est vide, les stands vendent la carte permanente.'}` : events.length ? 'Vendue en dehors des événements, et pendant un événement qui n’a pas sa propre carte.' : 'L’ordre ici est celui des tuiles du poste de vente.'}</p>
    ${!list.length && ev && sources.length ? `<div class="asso-cta">${sources.map(id => `<button class="btn" data-act="assoCopyMenu" data-from="${id ?? ''}">Recopier : ${menuName(id)}</button>`).join('')}</div>` : ''}
    <div class="group">${list.map((p, i) => `<div class="prow"><button class="main" data-act="assoEditProd" data-id="${p.id}"><span class="emo-sq" style="--h:${hueFor(p)}">${emojiFor(p)}</span>
      <span class="grow"><span class="nm">${esc(p.name)}</span><span class="sub">${eur(p.price)}</span></span>${icon('chev')}</button>
      <button class="iconbtn" data-act="assoUp" data-id="${p.id}" ${i ? '' : 'disabled'} aria-label="Monter">${icon('up')}</button></div>`).join('') || '<p class="hint" style="padding:8px 16px">Aucun produit sur cette carte.</p>'}</div>
    <div class="section-head"><h2>Stands</h2><button class="btn sm" data-act="assoEditStand">${icon('plus')}Ajouter</button></div>
    <div class="group">${assoStands().map(st => `<button class="setrow" data-act="assoEditStand" data-id="${st.id}">${icon('register')}<span class="grow">${esc(st.name)}</span>${icon('chev')}</button>`).join('')
      || '<p class="hint" style="padding:8px 16px">Aucun stand. Ajoute les stands de l’événement (Buvette, Crêpes…) : chaque appareil choisira le sien.</p>'}</div>
    <div class="section-head"><h2>Réglages</h2></div>
    <div class="group">
      <button class="setrow" data-act="assoBrand">${assoBrand().logo ? `<img class="brand-sq" src="${esc(assoBrand().logo)}" alt="">` : icon('users')}<span class="grow">Association<span class="sub">${esc(assoBrand().name || 'Nom et logo')} · visibles sur les QR et la page des participants</span></span>${icon('chev')}</button>
      <button class="setrow" data-act="assoSettings">${icon('coin')}<span class="grow">Plafond hors ligne et remboursement<span class="sub">${assoSettings().offlineCap != null ? 'Plafond ' + eur(assoSettings().offlineCap) : 'Sans plafond'} · remboursement ${assoSettings().refundAllowed ? 'autorisé' : 'désactivé'}</span></span>${icon('chev')}</button>
      <button class="setrow" data-act="assoDevice">${icon('register')}<span class="grow">Ce poste<span class="sub">${esc(posteName())} · Accueil</span></span>${icon('chev')}</button>
    </div>
  </div>`;
}

function localDay(ms) { const d = new Date(ms); d.setMinutes(d.getMinutes() - d.getTimezoneOffset()); return d.toISOString().slice(0, 10); }
// Une soirée va de 6 h à 6 h : une buvette de 20 h à 2 h reste sur une seule date.
const soiree = ms => localDay(ms - 6 * 3600e3);

const spendTotal = m => sum(m.lines, l => l.price * l.qty);

// Soirées qui ont eu lieu (au moins un mouvement non annulé) : date → ventes et nombre de ventes.
function soireeIndex() {
  const voided = new Set(db.asso_moves.filter(m => m.type === 'void').map(m => m.target));
  const idx = new Map();
  for (const m of db.asso_moves) {
    if (m.type === 'void' || voided.has(m.id)) continue;
    const d = soiree(m.at), e = idx.get(d) ?? { sales: 0, count: 0 };
    if (isSale(m)) { e.sales += spendTotal(m); e.count++; }
    idx.set(d, e);
  }
  return idx;
}

// Soirée précédente ou suivante qui a eu lieu, ou null. La soirée en cours reste toujours atteignable.
function stepSoiree(day, dir) {
  const days = [...new Set([...soireeIndex().keys(), soiree(Date.now())])].sort();
  return (dir < 0 ? days.filter(d => d < day).at(-1) : days.find(d => d > day)) ?? null;
}

// Soirée affichée par défaut : celle en cours si elle a commencé, sinon la dernière qui a eu lieu.
const shownDay = () => {
  const today = soiree(Date.now());
  return ASSO.ui.day ?? [...soireeIndex().keys()].sort().findLast(d => d <= today) ?? today;
};

const dayNav = day => `<div class="monthnav">
  <button class="iconbtn" data-act="assoDay" data-d="-1" aria-label="Soirée précédente"${stepSoiree(day, -1) ? '' : ' disabled'}>${icon('back')}</button>
  <span>Soirée du ${dayLabel(day).toLowerCase()}</span>
  <button class="iconbtn" data-act="assoDay" data-d="1" aria-label="Soirée suivante"${stepSoiree(day, 1) ? '' : ' disabled'}>${icon('chev')}</button></div>`;

// day : une soirée ('2026-12-05') ou un filtre de soirées (les dates d'un événement).
const inScope = day => (typeof day === 'function' ? day : d => d === day);

// Chiffres d'une soirée, tous dérivés du journal. Les mouvements annulés ne comptent pas, et les
// transferts de cartes perdues ne sont ni des recettes ni des remboursements : ils sont à part.
function bilan(day) {
  const has = inScope(day);
  const voided = new Set(db.asso_moves.filter(m => m.type === 'void').map(m => m.target));
  const moves = db.asso_moves.filter(m => m.type !== 'void' && !voided.has(m.id) && has(soiree(m.at)));
  const topups = moves.filter(m => m.type === 'topup' && m.method !== TRANSFER);
  const refunds = moves.filter(m => m.type === 'refund' && m.method !== TRANSFER);
  const spends = moves.filter(m => m.type === 'spend'), direct = moves.filter(m => m.type === 'sale');
  // Encaissé = recharges + ventes sans carte − remboursements.
  const money = [...topups, ...direct, ...refunds];
  const amountIn = m => (m.type === 'sale' ? spendTotal(m) : m.amount);
  const net = list => sum(list.filter(m => m.type !== 'refund'), amountIn) - sum(list.filter(m => m.type === 'refund'), m => m.amount);
  const cash = money.filter(m => m.method === 'Espèces');
  return {
    topped: sum(topups, m => m.amount),
    refunded: sum(refunds, m => m.amount),
    spent: sum(spends, spendTotal),
    direct: sum(direct, spendTotal),
    cashed: net(money),
    byMethod: [...new Set(money.map(m => m.method))].map(method => {
      const list = money.filter(m => m.method === method);
      return { method, in: sum(list.filter(m => m.type !== 'refund'), amountIn), out: sum(list.filter(m => m.type === 'refund'), m => m.amount), net: net(list) };
    }),
    cashByPoste: [...new Set(cash.map(m => m.standId))].map(poste => ({ poste, net: net(cash.filter(m => m.standId === poste)) })),
    salesByPoste: [...new Set([...spends, ...direct].map(m => m.standId))].map(poste => ({ poste, total: sum([...spends, ...direct].filter(m => m.standId === poste), spendTotal) })),
    transferred: sum(moves.filter(m => m.type === 'topup' && m.method === TRANSFER), m => m.amount),
    voidedCount: db.asso_moves.filter(m => m.type === 'void' && has(soiree(m.at))).length,
    offlineCount: spends.filter(m => m.offline).length,
  };
}

const bilanRows = rows => `<div class="group">${rows.map(([label, value, cls = '']) => `<div class="prow"><span class="grow nm">${label}</span><b class="${cls}">${value}</b></div>`).join('')}</div>`;

function viewBilan() {
  const day = shownDay();
  const b = bilan(day);
  const held = sum(liveWallets(), w => Math.max(0, walletBalance(w.id)));
  const negatives = db.asso_wallets.map(w => ({ w, balance: walletBalance(w.id) })).filter(x => x.balance < 0).sort((a, c) => a.balance - c.balance);
  const signed = c => (c < 0 ? '−' : '') + eur(Math.abs(c));
  app.innerHTML = `<div class="page"><div class="page-head"><h1>Bilan</h1><div class="head-tools">${seasonBtn()}${exportBtn(day)}${dayNav(day)}</div></div>
    <div class="kpis"><div class="kpi"><span>Rechargé</span><b>${eur(b.topped)}</b></div>
      <div class="kpi"><span>Payé par carte aux stands</span><b>${eur(b.spent)}</b></div>
      ${b.direct ? `<div class="kpi"><span>Vendu sans carte</span><b>${eur(b.direct)}</b></div>` : ''}
      <div class="kpi"><span>Remboursé</span><b>${eur(b.refunded)}</b></div></div>
    <div class="section-head"><h2>Encaissé par moyen de paiement</h2></div>
    ${b.byMethod.length ? bilanRows([...b.byMethod.map(r => [esc(r.method), signed(r.net)]), ['<b>Total encaissé</b>', signed(b.cashed)]]) : '<p class="hint">Rien d’encaissé cette soirée.</p>'}
    ${b.cashByPoste.length ? `<div class="section-head"><h2>Espèces à compter</h2></div>${bilanRows(b.cashByPoste.map(r => [esc(r.poste || 'Poste inconnu'), signed(r.net)]))}` : ''}
    ${b.salesByPoste.length ? `<div class="section-head"><h2>Ventes par stand</h2></div>${bilanRows(b.salesByPoste.map(r => [esc(r.poste || 'Poste inconnu'), eur(r.total)]))}` : ''}
    ${b.transferred || b.voidedCount || b.offlineCount ? `<div class="section-head"><h2>À savoir</h2></div>${bilanRows([
      ...(b.transferred ? [['Soldes transférés (cartes perdues), hors recettes', eur(b.transferred)]] : []),
      ...(b.voidedCount ? [['Mouvements annulés', b.voidedCount]] : []),
      ...(b.offlineCount ? [['Ventes faites hors ligne', b.offlineCount]] : []),
    ])}` : ''}
    <div class="section-head"><h2>Toutes soirées</h2></div>
    ${bilanRows([['Détenu par les participants', eur(held)]])}
    <div class="section-head"><h2>Cartes à régulariser</h2></div>
    <div class="group">${negatives.map(({ w, balance }) => `<button class="crow" data-act="assoOpenWallet" data-id="${w.id}">${avatar(w.name || w.code)}<span class="grow"><span class="nm">${esc(w.name || 'Carte ' + w.code)}</span><span class="sub">${w.code}${w.blocked ? ' · bloquée' : ''}</span></span><span class="amt due">−${eur(-balance)}</span></button>`).join('') || '<p class="hint" style="padding:8px 16px">Aucune carte sous zéro.</p>'}</div>
  </div>`;
}

// ---------- Synthèse (POC) : ventes par stand, top produits, activité, encaissements ----------

// Heure locale d'un mouvement, comptée depuis le début de la soirée (6 h) : 20 h → 14, 1 h → 19.
const soireeHour = ms => (new Date(ms).getHours() + 18) % 24;
const hourLabel = h => `${(h + 6) % 24} h`;

function synthese(day) {
  const has = inScope(day);
  const voided = new Set(db.asso_moves.filter(m => m.type === 'void').map(m => m.target));
  const spends = db.asso_moves.filter(m => isSale(m) && !voided.has(m.id) && has(soiree(m.at)));
  const total = sum(spends, spendTotal);
  const group = (items, key) => {
    const map = new Map();
    for (const it of items) { const k = key(it); map.set(k, [...(map.get(k) ?? []), it]); }
    return map;
  };
  const byStand = [...group(spends, m => m.standId || 'Poste inconnu')]
    .map(([name, ms]) => ({ name, total: sum(ms, spendTotal), count: ms.length }))
    .sort((a, b) => b.total - a.total);
  const lines = spends.flatMap(m => m.lines);
  const products = [...group(lines, l => l.productId ?? l.label)]
    .map(([, ls]) => ({ name: ls.at(-1).label, qty: sum(ls, l => l.qty), total: sum(ls, l => l.price * l.qty) }))
    .sort((a, b) => b.total - a.total || b.qty - a.qty);
  const hours = Array.from({ length: 24 }, (_, h) => ({ h, total: 0, count: 0 }));
  for (const m of spends) { const b = hours[soireeHour(m.at)]; b.total += spendTotal(m); b.count++; }
  const active = hours.filter(b => b.count);
  const span = active.length ? hours.slice(active[0].h, active.at(-1).h + 1) : [];
  const byDay = [...group(spends, m => soiree(m.at))].sort(([a], [b]) => a.localeCompare(b))
    .map(([d, ms]) => ({ day: d, name: dayLabel(d), total: sum(ms, spendTotal), count: ms.length }));
  return { total, count: spends.length, basket: spends.length ? Math.round(total / spends.length) : 0, byStand, products, hours: span, byDay, money: bilan(day) };
}

// Barres horizontales classées : étiquette et valeur en texte, la barre ne porte que la longueur.
const rankBars = (rows, max, value, sub) => `<div class="syn-rank">${rows.map(r => `
  <div class="syn-row"><div class="syn-row-head"><span class="nm">${esc(r.name)}</span><b>${value(r)}</b></div>
    <div class="syn-track"><i style="width:${max ? Math.max(2, Math.round(r.total / max * 100)) : 0}%"></i></div>
    <span class="sub">${sub(r)}</span></div>`).join('')}</div>`;

const compactEur = c => (c >= 100000 ? (c / 100000).toFixed(1).replace('.', ',') + ' k€' : Math.round(c / 100) + ' €');

// Calendrier du mois : une soirée qui a eu lieu est teintée, d'autant plus foncée que les ventes sont hautes
// (une seule teinte, trois paliers relatifs au meilleur soir du mois). Le montant est aussi écrit en clair.
function calendar(day, idx) {
  const today = soiree(Date.now()), ym = ASSO.ui.month ?? day.slice(0, 7);
  const [y, mo] = ym.split('-').map(Number);
  const lead = (new Date(y, mo - 1, 1).getDay() + 6) % 7, len = new Date(y, mo, 0).getDate();
  const days = Array.from({ length: len }, (_, i) => `${ym}-${String(i + 1).padStart(2, '0')}`);
  const held = days.filter(d => idx.has(d)), max = Math.max(0, ...held.map(d => idx.get(d).sales));
  const level = e => (max && e.sales ? Math.ceil(e.sales / max * 3) : 1);
  const first = [...idx.keys(), today].sort()[0].slice(0, 7);
  const plural = (n, w) => `${n} ${w}${n > 1 ? 's' : ''}`;
  const monthEvents = assoEvents().filter(e => e.start <= days.at(-1) && e.end >= days[0]).reverse();
  const cell = (d, i) => {
    const e = idx.get(d);
    const what = !e ? 'aucune activité' : e.count ? `${eur(e.sales)} de ventes, ${plural(e.count, 'vente')}` : 'recharges seulement';
    const ev = eventOfDay(d);
    return `<button class="syn-day${e ? ' lv' + level(e) : ''}${ev ? ' in-ev' : ''}${d === day ? ' is-sel' : ''}${d === today ? ' is-today' : ''}"${i ? '' : ` style="grid-column-start:${lead + 1}"`}
      data-act="assoPickDay" data-day="${d}" aria-pressed="${d === day}" aria-label="${dayLabel(d)}${ev ? ' · ' + esc(ev.name) : ''} : ${what}"${d > today ? ' disabled' : ''}>
      <b>${+d.slice(8)}</b>${e?.count ? `<small>${compactEur(e.sales)}</small>` : ''}</button>`;
  };
  return `<section class="syn-card syn-cal">
    <div class="syn-cal-head">
      <button class="iconbtn" data-act="assoMonth" data-d="-1" aria-label="Mois précédent"${ym > first ? '' : ' disabled'}>${icon('back')}</button>
      <h2>${cap(new Date(y, mo - 1, 15).toLocaleDateString('fr-FR', { month: 'long', year: 'numeric' }))}</h2>
      <button class="iconbtn" data-act="assoMonth" data-d="1" aria-label="Mois suivant"${ym < today.slice(0, 7) ? '' : ' disabled'}>${icon('chev')}</button>
    </div>
    <div class="syn-week" aria-hidden="true">${['L', 'M', 'M', 'J', 'V', 'S', 'D'].map(l => `<span>${l}</span>`).join('')}</div>
    <div class="syn-month">${days.map(cell).join('')}</div>
    <div class="syn-cal-foot"><span>${held.length ? `${plural(held.length, 'soirée')} · ${eur(sum(held, d => idx.get(d).sales))} de ventes` : 'Aucune soirée ce mois-ci'}</span>
      <span class="syn-legend" aria-hidden="true">Moins<i class="lv1"></i><i class="lv2"></i><i class="lv3"></i>Plus</span></div>
    ${monthEvents.length ? `<p class="syn-cal-evs"><i aria-hidden="true"></i>${monthEvents.map(e => `<button type="button" data-act="assoShowEvent" data-id="${e.id}">${esc(e.name)}</button> <span>${eventDates(e)}</span>`).join(' · ')}</p>` : ''}
  </section>`;
}

const synKpis = s => `<div class="kpis syn-kpis">
  <div class="kpi"><span>Ventes aux stands</span><b>${eur(s.total)}</b>${s.money.direct ? `<small>dont ${eur(s.money.direct)} sans carte</small>` : ''}</div>
  <div class="kpi"><span>Encaissé net</span><b>${signedEur(s.money.cashed)}</b></div>
  <div class="kpi"><span>Nombre de ventes</span><b>${s.count}</b></div>
  <div class="kpi"><span>Panier moyen</span><b>${eur(s.basket)}</b></div>
</div>`;

// Détail commun à une soirée et à un événement. Un événement de plusieurs jours a en plus ses ventes par jour.
function synDetails(s, multiDay) {
  const m = s.money;
  const peak = s.hours.reduce((a, b) => (b.total > (a?.total ?? -1) ? b : a), null);
  const maxH = peak?.total ?? 0;
  const top = s.products.slice(0, 8), rest = s.products.slice(8);
  const plural = (n, w) => `${n} ${w}${n > 1 ? 's' : ''}`;
  return `<div class="syn-grid">
    <section class="syn-card"><h2>Ventes par stand</h2>
      ${s.byStand.length ? rankBars(s.byStand, s.byStand[0].total, r => eur(r.total), r => `${plural(r.count, 'vente')} · ${s.total ? Math.round(r.total / s.total * 100) : 0} %`) : '<p class="hint">Aucune vente.</p>'}
    </section>

    <section class="syn-card"><h2>Top produits</h2>
      ${top.length ? rankBars(top, top[0].total, r => eur(r.total), r => `${r.qty} vendu${r.qty > 1 ? 's' : ''}`) : '<p class="hint">Aucune vente.</p>'}
      ${rest.length ? `<p class="hint">+ ${plural(rest.length, 'autre')} produit${rest.length > 1 ? 's' : ''} · ${eur(sum(rest, r => r.total))}</p>` : ''}
    </section>

    ${multiDay && s.byDay.length > 1 ? `<section class="syn-card syn-wide"><h2>Ventes par jour</h2>
      ${rankBars(s.byDay, Math.max(...s.byDay.map(d => d.total)), r => eur(r.total), r => plural(r.count, 'vente'))}
    </section>` : ''}

    <section class="syn-card syn-wide"><h2>${multiDay ? 'Activité par heure, toutes soirées confondues' : 'Activité dans la soirée'}</h2>
      ${s.hours.length ? `<p class="sub syn-peak">Pic à <b>${hourLabel(peak.h)}</b> : ${eur(peak.total)} en ${plural(peak.count, 'vente')}</p>
      <div class="syn-cols" role="img" aria-label="Ventes par heure : ${s.hours.map(b => `${hourLabel(b.h)} ${eur(b.total)}`).join(', ')}">
        ${s.hours.map(b => `<div class="syn-col ${b === peak ? 'is-peak' : ''}" tabindex="0" data-tip="${hourLabel(b.h)} · ${eur(b.total)} · ${plural(b.count, 'vente')}">
          <i style="height:${maxH ? Math.max(b.total ? 3 : 0, Math.round(b.total / maxH * 100)) : 0}%"></i><span>${hourLabel(b.h).replace(' h', 'h')}</span></div>`).join('')}
      </div>` : '<p class="hint">Aucune vente.</p>'}
    </section>

    <section class="syn-card syn-wide"><h2>Encaissements</h2>
      <table class="syn-table">
        <thead><tr><th>Moyen de paiement</th><th>Encaissé</th><th>Remboursé</th><th>Net</th></tr></thead>
        <tbody>${m.byMethod.map(r => `<tr><td>${esc(r.method)}</td><td>${eur(r.in)}</td><td>${r.out ? '−' + eur(r.out) : '—'}</td><td><b>${signedEur(r.net)}</b></td></tr>`).join('')
          || '<tr><td colspan="4" class="muted">Aucune recharge.</td></tr>'}</tbody>
        <tfoot><tr><td>Total</td><td>${eur(m.topped + m.direct)}</td><td>${m.refunded ? '−' + eur(m.refunded) : '—'}</td><td><b>${signedEur(m.cashed)}</b></td></tr></tfoot>
      </table>
      ${m.direct ? `<p class="hint">Dont ${eur(m.direct)} de ventes sans carte, et ${eur(m.topped)} de recharges de cartes.</p>` : ''}
      ${m.cashByPoste.length ? `<p class="sub syn-cash">Espèces à compter : ${m.cashByPoste.map(r => `<b>${esc(r.poste || 'Poste inconnu')}</b> ${signedEur(r.net)}`).join(' · ')}</p>` : ''}
      ${m.transferred ? `<p class="hint">${eur(m.transferred)} transférés entre cartes (cartes perdues), hors recettes.</p>` : ''}
    </section>
  </div>`;
}

const synScope = scope => `<div class="segtabs syn-scope" role="tablist">
  <button type="button" role="tab" class="${scope === 'soiree' ? 'on' : ''}" aria-selected="${scope === 'soiree'}" data-act="assoScope" data-scope="soiree">Par soirée</button>
  <button type="button" role="tab" class="${scope === 'event' ? 'on' : ''}" aria-selected="${scope === 'event'}" data-act="assoScope" data-scope="event">Par événement</button></div>`;

const emptyCard = (title, text, extra = '') => `<div class="empty-card syn-empty"><div class="empty-ic">${icon('receipt')}</div><h2>${title}</h2><p>${text}</p>${extra}</div>`;

function viewSynthese() {
  if (ASSO.ui.scope === 'event') return viewEventSynthese();
  const day = shownDay();
  const idx = soireeIndex(), prev = [...idx.keys()].sort().findLast(d => d < day);
  const s = synthese(day), m = s.money, ev = eventOfDay(day);
  const empty = !s.count && !m.topped && !m.refunded;
  app.innerHTML = `<div class="page syn"><div class="page-head"><h1>Synthèse</h1><div class="head-tools">${seasonBtn()}${exportBtn(day)}${dayNav(day)}</div></div>
    ${synScope('soiree')}
    ${ev ? `<button class="chip-btn syn-evlink" data-act="assoShowEvent" data-id="${ev.id}">${esc(ev.name)} · voir tout l’événement ${icon('chev')}</button>` : ''}
    <div class="syn-top">${calendar(day, idx)}
    ${empty ? emptyCard('Rien pour cette soirée', idx.size ? 'Les soirées qui ont eu lieu sont teintées dans le calendrier : touche-en une pour voir ses chiffres.' : 'Les ventes et recharges apparaîtront ici au fil de la soirée.',
      prev ? `<button class="btn" data-act="assoPickDay" data-day="${prev}">${icon('back')}Soirée du ${evDate(prev, { weekday: 'short' })}</button>` : '') : synKpis(s)}
    </div>
    ${empty ? '' : synDetails(s, false)}
  </div>`;
}

// Par événement : la liste des événements sert aussi de comparaison (ventes de chacun, même échelle).
function viewEventSynthese() {
  const today = soiree(Date.now());
  const events = assoEvents();
  const sel = events.find(e => e.id === ASSO.ui.event) ?? events.find(e => e.start <= today) ?? events[0];
  const rows = events.map(e => ({ e, s: synthese(d => e.start <= d && d <= e.end) }));
  const max = Math.max(0, ...rows.map(r => r.s.total));
  const s = rows.find(r => r.e === sel)?.s;
  app.innerHTML = `<div class="page syn"><div class="page-head"><h1>Synthèse</h1><div class="head-tools">${sel ? `<span class="syn-evhead">${esc(sel.name)} · ${eventDates(sel)}</span>${exportBtn('ev:' + sel.id)}` : ''}${seasonBtn()}</div></div>
    ${synScope('event')}
    ${!events.length ? emptyCard('Aucun événement', 'Crée un événement (Noël, loto, fête…) dans l’onglet Configuration : ses chiffres se retrouvent ici, comparés aux autres.',
      `<a class="btn" href="#/config">${ICON_CONFIG}Aller à la Configuration</a>`) : `
    <div class="syn-top">
      <section class="syn-card syn-events"><h2>Événements</h2>
        <div class="syn-evlist">${rows.map(({ e, s: r }) => `<button class="syn-ev${e === sel ? ' is-sel' : ''}" data-act="assoShowEvent" data-id="${e.id}" aria-pressed="${e === sel}">
          <span class="syn-row-head"><span class="nm">${esc(e.name)}</span><b>${eur(r.total)}</b></span>
          <span class="syn-track"><i style="width:${max ? Math.max(r.total ? 2 : 0, Math.round(r.total / max * 100)) : 0}%"></i></span>
          <span class="sub">${eventDates(e)} · ${r.count} vente${r.count > 1 ? 's' : ''} ${eventBadge(e)}</span></button>`).join('')}</div>
      </section>
      ${s.count || s.money.topped ? synKpis(s) : emptyCard('Rien pour cet événement', eventStatus(sel) === 'soon' ? 'Il n’a pas encore commencé : ses chiffres apparaîtront ici dès les premières ventes.' : 'Aucune vente ni recharge pendant ses dates.')}
    </div>
    ${s.count || s.money.topped ? synDetails(s, sel.start !== sel.end) : ''}`}
  </div>`;
}

// ---------- Rapport imprimable (PDF) et export CSV ----------
// #/rapport/<soirée> ou #/rapport/ev:<id> : une page « document » noir sur blanc, A4. Le PDF passe par la
// fenêtre d'impression du navigateur (« Enregistrer en PDF »), qui marche partout sans bibliothèque.
// Mêmes calculs que la Synthèse et le Bilan : les mouvements annulés ne comptent pas.

// Bilan de saison, pour l'assemblée générale : #/rapport/saison:<du>:<au> (soirées, bornes incluses).
const yearDate = d => new Date(d + 'T12:00').toLocaleDateString('fr-FR', { day: 'numeric', month: 'long', year: 'numeric' });
const shiftYear = (d, n) => String(+d.slice(0, 4) + n) + d.slice(4);

function reportScope(key) {
  const season = key?.match(/^saison:(\d{4}-\d{2}-\d{2}):(\d{4}-\d{2}-\d{2})$/);
  if (season && season[1] <= season[2]) {
    const [, from, to] = season;
    const title = from.endsWith('-09-01') && to === `${+from.slice(0, 4) + 1}-08-31` ? `Saison ${from.slice(0, 4)}-${to.slice(0, 4)}`
      : from.endsWith('-01-01') && to === `${from.slice(0, 4)}-12-31` ? `Année ${from.slice(0, 4)}` : 'Période';
    return { key, title, sub: `Du ${yearDate(from)} au ${yearDate(to)}`, file: `Saison ${from} ${to}`,
      filter: d => from <= d && d <= to, multiDay: true, season: { from, to } };
  }
  if (key?.startsWith('ev:')) {
    const e = assoEvents().find(x => x.id === key.slice(3));
    return e && { key, title: e.name, sub: e.start === e.end ? dayLabel(e.start) : `Du ${dayLabel(e.start).toLowerCase()} au ${dayLabel(e.end).toLowerCase()}`,
      file: `${e.name} ${e.start}`, filter: d => e.start <= d && d <= e.end, multiDay: e.start !== e.end };
  }
  return /^\d{4}-\d{2}-\d{2}$/.test(key ?? '') && { key, title: `Soirée du ${dayLabel(key).toLowerCase()}`, sub: eventOfDay(key)?.name ?? '', file: `Soirée ${key}`, filter: key, multiDay: false };
}
const exportBtn = key => `<a class="btn sm" href="#/rapport/${key}">${icon('download')}Exporter</a>`;

function viewReport(key) {
  const sc = reportScope(key);
  if (!sc) { location.hash = '#/synthese'; return; }
  const s = synthese(sc.filter), m = s.money, brand = assoBrand();
  const pct = c => (s.total ? Math.round(c / s.total * 100) + ' %' : '—');
  const row = (cells, cls = '') => `<tr${cls ? ` class="${cls}"` : ''}>${cells.map(c => `<td>${c}</td>`).join('')}</tr>`;
  const table = (head, rows, foot) => `<table><thead><tr>${head.map(h => `<th>${h}</th>`).join('')}</tr></thead><tbody>${rows.join('')}</tbody>${foot ? `<tfoot>${foot}</tfoot>` : ''}</table>`;
  const plural = (n, w) => `${n} ${w}${n > 1 ? 's' : ''}`;
  document.title = `Bilan ${sc.file}${brand.name ? ' - ' + brand.name : ''}`;
  app.innerHTML = `<div class="page report-page">
    <div class="page-head noprint"><button type="button" class="btn" onclick="history.length > 1 ? history.back() : location.hash = '#/synthese'">${icon('back')}Retour</button>
      <div class="report-actions"><button class="btn" data-act="assoCsv" data-key="${sc.key}">${icon('download')}CSV (tableur)</button>
      <button class="btn primary" data-act="print">${icon('printer')}Imprimer / PDF</button></div></div>
    <p class="hint noprint">Dans la fenêtre d’impression, choisis « Enregistrer en PDF » pour garder le fichier ou l’envoyer.</p>
    <article class="report">
      <header>${brand.logo ? `<img src="${esc(brand.logo)}" alt="">` : ''}<div>
        ${brand.name ? `<p class="r-org">${esc(brand.name)}</p>` : ''}<h1>Bilan · ${esc(sc.title)}</h1>
        <p class="r-sub">${sc.sub ? esc(sc.sub) + ' · ' : ''}édité le ${new Date().toLocaleString('fr-FR', { dateStyle: 'long', timeStyle: 'short' })}</p></div></header>

      ${!s.count && !m.topped && !m.refunded ? '<p>Aucune vente ni recharge sur cette période.</p>' : `
      <h2>Résumé</h2>
      ${table(['', 'Montant'], [
        row(['Ventes aux stands', eur(s.total)], 'b'),
        row(['dont payées par carte', eur(m.spent)]),
        ...(m.direct ? [row(['dont vendues sans carte (espèces, CB)', eur(m.direct)])] : []),
        row(['Recharges de cartes', eur(m.topped)]),
        row(['Remboursements', m.refunded ? '−' + eur(m.refunded) : '—']),
        row(['Encaissé net (recharges + ventes sans carte − remboursements)', signedEur(m.cashed)], 'b'),
        row(['Nombre de ventes', s.count]), row(['Panier moyen', eur(s.basket)]),
      ])}
      ${sc.season ? seasonSections(sc.season, s) : ''}

      <h2>Encaissé par moyen de paiement</h2>
      ${m.byMethod.length ? table(['Moyen', 'Encaissé', 'Remboursé', 'Net'], m.byMethod.map(r => row([esc(r.method), eur(r.in), r.out ? '−' + eur(r.out) : '—', signedEur(r.net)])),
        row(['Total', eur(m.topped + m.direct), m.refunded ? '−' + eur(m.refunded) : '—', signedEur(m.cashed)])) : '<p>Rien d’encaissé.</p>'}
      ${m.cashByPoste.length ? `<h3>Espèces à compter</h3>${table(['Poste', 'Espèces'], m.cashByPoste.map(r => row([esc(r.poste || 'Poste inconnu'), signedEur(r.net)])))}` : ''}

      <h2>Ventes par stand</h2>
      ${s.byStand.length ? table(['Stand', 'Ventes', 'Montant', 'Part'], s.byStand.map(r => row([esc(r.name), r.count, eur(r.total), pct(r.total)]))) : '<p>Aucune vente.</p>'}

      ${sc.multiDay && !sc.season && s.byDay.length ? `<h2>Ventes par jour</h2>${table(['Jour', 'Ventes', 'Montant'], s.byDay.map(r => row([esc(r.name), r.count, eur(r.total)])))}` : ''}

      <h2>Produits vendus</h2>
      ${s.products.length ? table(['Produit', 'Quantité', 'Montant', 'Part'], s.products.map(r => row([esc(r.name), r.qty, eur(r.total), pct(r.total)])),
        row(['Total', sum(s.products, r => r.qty), eur(s.total), s.total ? '100 %' : '—'])) : '<p>Aucune vente.</p>'}

      ${s.hours.length && !sc.season ? `<h2>Ventes par heure${sc.multiDay ? ' (toutes soirées)' : ''}</h2>${table(['Heure', 'Ventes', 'Montant'], s.hours.filter(b => b.count).map(b => row([`${hourLabel(b.h)} – ${hourLabel(b.h + 1)}`, b.count, eur(b.total)])))}` : ''}

      ${m.transferred || m.voidedCount || m.offlineCount ? `<h2>À savoir</h2><ul>
        ${m.transferred ? `<li>${eur(m.transferred)} transférés entre cartes (cartes perdues), hors recettes.</li>` : ''}
        ${m.voidedCount ? `<li>${plural(m.voidedCount, 'mouvement annulé')}, exclus des chiffres.</li>` : ''}
        ${m.offlineCount ? `<li>${plural(m.offlineCount, 'vente faite')} hors ligne.</li>` : ''}</ul>` : ''}`}
      ${sc.season ? '' : `<p class="r-foot">Solde détenu par les participants sur l’ensemble des cartes, au moment de l’édition : ${eur(sum(liveWallets(), w => Math.max(0, walletBalance(w.id))))}.</p>`}
    </article>
  </div>`;
}

// Solde d'une carte à une date : mêmes règles que walletBalance (annulations exclues), arrêté à « at ».
const walletBalanceAt = (walletId, at) => sum(walletMoves(walletId).filter(m => !m.voided && m.at <= at), effect);

// Sections du bilan de saison : par événement, cartes et soldes en fin de période, comparaison avec
// la saison d'avant (mêmes dates, un an plus tôt).
function seasonSections({ from, to }, s) {
  const row = (cells, cls = '') => `<tr${cls ? ` class="${cls}"` : ''}>${cells.map(c => `<td>${c}</td>`).join('')}</tr>`;
  const table = (head, rows, foot) => `<table><thead><tr>${head.map(h => `<th>${h}</th>`).join('')}</tr></thead><tbody>${rows.join('')}</tbody>${foot ? `<tfoot>${foot}</tfoot>` : ''}</table>`;
  const pct = c => (s.total ? Math.round(c / s.total * 100) + ' %' : '—');
  const inSeason = d => from <= d && d <= to;
  const events = assoEvents().filter(e => e.start <= to && e.end >= from).sort((a, b) => a.start.localeCompare(b.start));
  const evRows = events.map(e => ({ e, s: synthese(d => inSeason(d) && e.start <= d && d <= e.end) }));
  const outside = synthese(d => inSeason(d) && !eventOfDay(d));
  const nights = [...soireeIndex().keys()].filter(inSeason).length;
  const end = new Date(to + 'T06:00').getTime() + 864e5; // fin de la dernière soirée de la période
  const startAt = new Date(from + 'T06:00').getTime();
  const used = new Set(db.asso_moves.filter(m => m.walletId && inSeason(soiree(m.at))).map(m => m.walletId));
  const created = db.asso_wallets.filter(w => w.createdAt >= startAt && w.createdAt < end).length;
  const balances = db.asso_wallets.filter(w => (w.createdAt ?? 0) < end).map(w => walletBalanceAt(w.id, end));
  const held = sum(balances.filter(b => b > 0), b => b), owed = sum(balances.filter(b => b < 0), b => -b);
  const prevFrom = shiftYear(from, -1), prevTo = shiftYear(to, -1);
  const prev = synthese(d => prevFrom <= d && d <= prevTo);
  const delta = (now, before) => (before ? `${now >= before ? '+' : '−'}${Math.round(Math.abs(now - before) / before * 100)} %` : '—');
  return `
      <h2>Par événement</h2>
      ${evRows.length || outside.count ? table(['Événement', 'Dates', 'Ventes', 'Montant', 'Part'], [
        ...evRows.map(({ e, s: r }) => row([esc(e.name), e.start === e.end ? evDate(e.start, { year: 'numeric' }) : `${evDate(e.start)} – ${evDate(e.end, { year: 'numeric' })}`, r.count, eur(r.total), pct(r.total)])),
        ...(outside.count ? [row(['Hors événement', '', outside.count, eur(outside.total), pct(outside.total)])] : []),
      ], row(['Total', `${nights} soirée${nights > 1 ? 's' : ''}`, s.count, eur(s.total), s.total ? '100 %' : '—'])) : '<p>Aucun événement sur cette période.</p>'}

      <h2>Cartes des participants</h2>
      ${table(['', ''], [
        row(['Cartes utilisées sur la période', used.size]),
        row(['Nouvelles cartes créées', created]),
        row([`Soldes détenus par les participants au ${yearDate(to)}`, eur(held)], 'b'),
        ...(owed ? [row(['Cartes passées sous zéro (à régulariser)', '−' + eur(owed)])] : []),
      ])}
      <p class="r-note">Les soldes détenus sont de l’argent déjà encaissé par l’association et pas encore consommé : il reste dû aux participants, qui le dépenseront à un prochain événement ou se le feront rembourser.</p>

      ${prev.count || prev.money.topped ? `<h2>Comparaison avec la saison précédente</h2>
      <p class="r-sub">Du ${yearDate(prevFrom)} au ${yearDate(prevTo)}</p>
      ${table(['', 'Saison précédente', 'Cette saison', 'Évolution'], [
        row(['Ventes aux stands', eur(prev.total), eur(s.total), delta(s.total, prev.total)]),
        row(['Encaissé net', signedEur(prev.money.cashed), signedEur(s.money.cashed), delta(s.money.cashed, prev.money.cashed)]),
        row(['Nombre de ventes', prev.count, s.count, delta(s.count, prev.count)]),
        row(['Panier moyen', eur(prev.basket), eur(s.basket), delta(s.basket, prev.basket)]),
      ])}` : ''}`;
}

// Choix de la période : saison sportive (septembre → août), année civile, ou dates libres.
function seasonSheet() {
  const t = soiree(Date.now()), y = +t.slice(0, 4), sy = +t.slice(5, 7) >= 9 ? y : y - 1;
  const presets = [
    [`Saison ${sy}-${sy + 1}`, `${sy}-09-01`, `${sy + 1}-08-31`],
    [`Saison ${sy - 1}-${sy}`, `${sy - 1}-09-01`, `${sy}-08-31`],
    [`Année ${y}`, `${y}-01-01`, `${y}-12-31`],
    [`Année ${y - 1}`, `${y - 1}-01-01`, `${y - 1}-12-31`],
  ];
  const f = sheet({
    title: 'Bilan de saison',
    body: `<p class="hint">Un document à présenter à l’assemblée générale : chiffres de la période, détail par événement, soldes des cartes et comparaison avec la saison d’avant.</p>
      <div class="postes">${presets.map(([label, from, to]) => `<button type="button" class="poste" data-from="${from}" data-to="${to}"><b>${label}</b><span>Du ${yearDate(from)} au ${yearDate(to)}</span></button>`).join('')}</div>
      <p class="hint" style="margin-top:14px">Ou d’autres dates :</p>
      <div class="asso-dates"><label class="f">Du<input type="date" name="from" value="${presets[0][1]}"></label><label class="f">Au<input type="date" name="to" value="${presets[0][2]}"></label></div>`,
    ok: 'Voir ces dates',
    onOk: fd => {
      const from = fd.get('from'), to = fd.get('to');
      if (!from || !to || from > to) return false;
      setTimeout(() => { location.hash = `#/rapport/saison:${from}:${to}`; });
    },
  });
  f.querySelectorAll('[data-from]').forEach(b => b.onclick = () => { dlg.close(); location.hash = `#/rapport/saison:${b.dataset.from}:${b.dataset.to}`; });
}
const seasonBtn = () => `<button class="btn sm" data-act="assoSeason">${icon('receipt')}Bilan de saison</button>`;

// CSV pour tableur : une ligne par article vendu et par recharge ou remboursement. Point-virgule et
// virgule décimale (Excel en français), BOM pour les accents.
function reportCsv(key) {
  const sc = reportScope(key);
  if (!sc) return;
  const has = inScope(sc.filter), voided = new Set(db.asso_moves.filter(m => m.type === 'void').map(m => m.target));
  const codeOf = id => db.asso_wallets.find(w => w.id === id)?.code ?? '';
  const num = c => (c / 100).toFixed(2).replace('.', ',');
  const cell = v => (/[;"\n]/.test(String(v)) ? `"${String(v).replace(/"/g, '""')}"` : String(v));
  const TYPE = { spend: 'Achat par carte', sale: 'Vente sans carte', topup: 'Recharge', refund: 'Remboursement' };
  const rows = [['Date', 'Heure', 'Soirée', 'Événement', 'Type', 'Poste', 'Carte', 'Moyen de paiement', 'Article', 'Quantité', 'Prix unitaire', 'Montant']];
  for (const m of [...db.asso_moves].sort((a, b) => a.at - b.at)) {
    if (!TYPE[m.type] || voided.has(m.id) || !has(soiree(m.at))) continue;
    const d = new Date(m.at), base = [localDay(m.at), d.toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' }), soiree(m.at), eventOfDay(soiree(m.at))?.name ?? '',
      m.method === TRANSFER ? 'Transfert (carte perdue)' : TYPE[m.type], m.standId ?? '', codeOf(m.walletId)];
    if (m.lines) for (const l of m.lines) rows.push([...base, m.type === 'spend' ? 'Carte' : m.method, l.label, l.qty, num(l.price), num(l.price * l.qty)]);
    else rows.push([...base, m.method ?? '', '', '', '', num(m.type === 'refund' ? -m.amount : m.amount)]);
  }
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob(['﻿' + rows.map(r => r.map(cell).join(';')).join('\r\n')], { type: 'text/csv;charset=utf-8' }));
  a.download = `${sc.file}.csv`.replace(/[\\/:*?"<>|]/g, '-');
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

// ---------- Fenêtres (sheets) ----------

const svgIcon = (d, cls = '') => `<svg class="i ${cls}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${d}</svg>`;
const ICON_CHECK = '<path d="M20 6 9 17l-5-5"/>';
const ICON_CROSS = '<path d="M18 6 6 18M6 6l12 12"/>';
const ICON_UNDO = '<path d="M9 14 4 9l5-5"/><path d="M4 9h10.5a5.5 5.5 0 0 1 0 11H11"/>';
const ICON_CONFIG = svgIcon('<path d="M4 6h9M17 6h3M4 12h3M11 12h9M4 18h11M19 18h1"/><circle cx="15" cy="6" r="2"/><circle cx="9" cy="12" r="2"/><circle cx="17" cy="18" r="2"/>');
const ICON_OFFLINE = '<path d="M2 2l20 20"/><path d="M8.5 16.5a5 5 0 0 1 7 0M5 12.9a10 10 0 0 1 5.2-2.8M19 12.9a10 10 0 0 0-1.6-1.3M2 8.8a15 15 0 0 1 4.2-2.6M22 8.8A15 15 0 0 0 11 5"/><circle cx="12" cy="20" r="1"/>';

// Résultat d'un paiement, plein écran : lisible de loin, dans le noir, en un coup d'œil.
// Pas seulement une couleur : une forme (✓ ou ✕), un mot, et le montant qui compte.
let resultTimer;
function showResult({ ok, title, detail, offline, undo }) {
  document.getElementById('assoResult')?.remove();
  clearTimeout(resultTimer);
  const el = document.createElement('div');
  el.id = 'assoResult';
  el.className = 'asso-result ' + (ok ? 'is-ok' : 'is-ko');
  el.setAttribute('role', 'status');
  el.setAttribute('aria-live', 'assertive');
  el.innerHTML = `<div class="ar-mark">${svgIcon(ok ? ICON_CHECK : ICON_CROSS)}</div>
    <p class="ar-title">${title}</p><p class="ar-detail">${detail}</p>
    ${offline ? `<p class="ar-offline">${svgIcon(ICON_OFFLINE)}Hors ligne : solde à confirmer à la prochaine synchro</p>` : ''}
    ${undo ? `<button type="button" class="btn ar-undo">${svgIcon(ICON_UNDO)}Annuler ce paiement</button>` : ''}`;
  const close = () => { clearTimeout(resultTimer); el.remove(); };
  el.onclick = e => { if (!e.target.closest('.ar-undo')) close(); };
  el.querySelector('.ar-undo')?.addEventListener('click', () => { undo(); close(); });
  (dlg.open ? dlg : document.body).append(el);
  navigator.vibrate?.(ok ? 40 : [80, 60, 80]);
  resultTimer = setTimeout(close, undo ? 4000 : ok ? 1800 : 2600);
}

function payCardSheet() {
  if (!ASSO.cart.length) return;
  const total = cartTotal(), lines = ASSO.cart.map(l => ({ ...l }));
  const f = sheet({
    title: `Payer ${eur(total)}`,
    body: `<div class="scanbox"></div>
      <label class="f">Ou code de la carte<input name="code" inputmode="numeric" pattern="[0-9]*" maxlength="4" required></label>
      <p class="hint asso-status" id="assoPayStatus" aria-live="polite"></p>`,
    ok: 'Débiter',
    onOk: fd => { payCard(fd.get('code'), lines, total, f); return false; },
  });
  startScan(f, text => payCard(text, lines, total, f));
}

// Verrou : un seul débit à la fois par fenêtre. Sans lui, un double appui sur « Débiter », ou un
// scan pendant la saisie du code, débiterait deux fois pendant la synchro (jusqu'à 1,5 s).
async function payCard(text, lines, total, f) {
  if (f.busy || f.paid) return;
  f.busy = true;
  const okBtn = f.querySelector('#okBtn'), status = f.querySelector('#assoPayStatus');
  const say = (msg, bad) => { status.textContent = msg; status.classList.toggle('bad', !!bad); };
  okBtn.disabled = true;
  try {
    say('Vérification…');
    const fresh = await syncFreshAsso(1500);
    const w = findWallet(text);
    if (!w) {
      showResult({ ok: false, title: 'Carte inconnue', detail: 'Vérifie le code ou le réseau' });
      return say('Carte inconnue sur ce poste. Si elle vient d’être créée, vérifie le réseau ou tape son code à 4 chiffres.', true);
    }
    const r = recordSpend(w.id, lines, posteName(), fresh);
    if (!r.ok) {
      const blocked = r.reason === 'blocked';
      showResult(blocked
        ? { ok: false, title: 'Carte bloquée', detail: 'Envoie la personne à l’Accueil' }
        : { ok: false, title: 'Refusé', detail: `Solde ${eur(r.balance)} · il manque <b>${eur(r.missing)}</b>` });
      return say(blocked
        ? 'Carte bloquée : envoie la personne à l’Accueil.'
        : `Refusé : solde ${eur(r.balance)}, il manque ${eur(r.missing)}. Retire un article ou envoie la personne recharger à l’Accueil.`, true);
    }
    f.paid = true;
    dlg.close();
    setCart([]);
    render();
    showResult({
      ok: true,
      title: `Payé ${eur(total)}`,
      detail: `Reste <b>${eur(r.balanceAfter)}</b> · carte ${w.code}${w.name ? ' · ' + esc(w.name) : ''}`,
      offline: !fresh,
      undo: () => { voidMove(r.moveId, 'annulé à la caisse'); setCart(lines); render(); toast('Paiement annulé, articles remis dans le panier'); },
    });
  } finally {
    f.busy = false;
    if (!f.paid) okBtn.disabled = false;
  }
}

// Sans carte : un appui sur le moyen de paiement enregistre la vente (pas d'étape de plus en plein rush).
function payDirectSheet() {
  if (!ASSO.cart.length || !directPayAllowed()) return;
  const total = cartTotal(), lines = ASSO.cart.map(l => ({ ...l }));
  const f = sheet({
    title: `Encaisser ${eur(total)} sans carte`,
    body: `<div class="asso-methods">${DIRECT_METHODS.map(m => `<button type="button" class="btn xl${m === 'Espèces' ? ' primary' : ''}" data-method="${m}">${m === 'Espèces' ? icon('coin') : ''}${m}</button>`).join('')}</div>
      <p class="hint">Aucune carte n’est débitée : la vente compte dans les chiffres du stand et dans l’encaissé. Les espèces sont à compter au stand en fin de soirée.</p>`,
  });
  f.querySelectorAll('[data-method]').forEach(b => b.onclick = () => {
    if (f.paid) return;
    f.paid = true;
    const method = b.dataset.method, id = recordSale(lines, method, posteName());
    dlg.close(); setCart([]); render();
    showResult({
      ok: true, title: `Encaissé ${eur(total)}`, detail: `${method === 'Espèces' ? 'En espèces' : 'Par CB'} · sans carte`,
      undo: () => { voidMove(id, 'annulé à la caisse'); setCart(lines); render(); toast('Vente annulée, articles remis dans le panier'); },
    });
  });
}

// Ventes sans carte de la soirée faites sur ce poste, les plus récentes d'abord. Rembourser = annuler la
// vente : elle sort des chiffres et reste visible, barrée. Un poste ne voit pas les ventes des autres.
function mySales() {
  const today = soiree(Date.now()), device = assoDevice().device;
  const voided = new Set(db.asso_moves.filter(m => m.type === 'void').map(m => m.target));
  return db.asso_moves.filter(m => m.type === 'sale' && m.device === device && soiree(m.at) === today)
    .map(m => ({ ...m, voided: voided.has(m.id) })).sort((a, b) => b.at - a.at);
}

function salesSheet() {
  const sales = mySales();
  const f = sheet({
    title: 'Dernières ventes sans carte',
    body: `<p class="hint">Pour rembourser, annule la vente : elle sort des chiffres de la soirée. Une vente par CB se rembourse aussi sur le terminal bancaire.</p>
      <div class="hlist">${sales.map(m => `<div class="hrow ${m.voided ? 'is-voided' : ''}">
        <span class="grow"><span class="nm">${eur(spendTotal(m))} · ${summary(m.lines)}</span>
        <span class="sub">${hm(m.at)} · ${esc(m.method)}${m.voided ? ' · annulée' : ''}</span></span>
        ${m.voided ? '' : `<button type="button" class="btn sm asso-void" data-void="${m.id}" aria-label="Annuler cette vente">${svgIcon(ICON_UNDO)}Annuler</button>`}</div>`).join('') || '<p class="none">Aucune vente sans carte ce soir sur ce poste.</p>'}</div>`,
  });
  f.querySelectorAll('[data-void]').forEach(b => b.onclick = () => {
    if (!b.classList.contains('armed')) {
      f.querySelectorAll('.asso-void.armed').forEach(x => { x.classList.remove('armed'); x.innerHTML = `${svgIcon(ICON_UNDO)}Annuler`; });
      b.classList.add('armed');
      b.textContent = 'Confirmer';
      return;
    }
    const m = sales.find(s => s.id === b.dataset.void);
    voidMove(m.id, 'remboursé au stand');
    dlg.close(); render();
    toast(m.method === 'CB' ? `Vente annulée : rembourse ${eur(spendTotal(m))} sur le terminal CB` : `Vente annulée : rends ${eur(spendTotal(m))} en espèces`);
    setTimeout(salesSheet);
  });
}

// Montant libre : une ligne de panier sans produit. Même libellé = même ligne dans la synthèse.
function freeAmountSheet() {
  sheet({
    title: 'Montant libre',
    body: `<label class="f">Libellé<input name="label" placeholder="Ex. Entrée, don, grille de loto" autocomplete="off" maxlength="40"></label>${keypad('amount', 0)}`,
    ok: 'Ajouter au panier',
    onOk: fd => {
      const amount = +fd.get('amount'), label = fd.get('label').trim() || 'Montant libre';
      if (!amount) return false;
      const id = 'libre:' + norm(label), same = ASSO.cart.find(l => l.productId === id && l.price === amount);
      if (same) same.qty++; else ASSO.cart.push({ productId: id, label, price: amount, qty: 1 });
      setCart(ASSO.cart);
    },
  });
}

const TOPUP_METHODS = ['Espèces', 'CB', 'Chèque', 'Autre'];
const QUICK_AMOUNTS = [500, 1000, 2000, 5000];

// Montant + moyen de paiement ; `onConfirm(amount, method)` fait l'écriture. Rien n'est créé avant.
function amountSheet({ title, ok, onConfirm }) {
  const f = sheet({
    title,
    body: `<div class="chips">${QUICK_AMOUNTS.map(c => `<button type="button" class="chip-btn" data-fill="${c}">${eur(c)}</button>`).join('')}</div>
      ${keypad('amount', 0)}
      <div class="seg">${TOPUP_METHODS.map((m, i) => `<label><input type="radio" name="mode" value="${m}" ${i ? '' : 'checked'}><span>${m}</span></label>`).join('')}</div>`,
    ok,
    onOk: fd => {
      const amount = +fd.get('amount');
      if (!amount) return false;
      onConfirm(amount, fd.get('mode'));
    },
  });
  f.onAmount = c => { $('#okBtn').textContent = c ? `${ok} ${eur(c)}` : ok; };
  f.querySelectorAll('[data-fill]').forEach(b => b.onclick = () => f.setAmount(+b.dataset.fill));
  return f;
}

function newCardSheet() {
  const f = sheet({
    title: 'Nouvelle carte',
    body: `<label class="f">Prénom (facultatif, aide à retrouver une carte perdue)<input name="name" placeholder="Prénom" autocomplete="off"></label>`,
    ok: 'Choisir le montant',
    onOk: fd => {
      const name = fd.get('name').trim();
      setTimeout(() => amountSheet({
        title: name ? `Nouvelle carte · ${esc(name)}` : 'Nouvelle carte',
        ok: 'Créer et recharger',
        onConfirm: (amount, method) => {
          const w = issueWalletWithTopup(name, amount, method, posteName());
          toast(`Carte ${w.code} créée avec ${eur(amount)}`);
          setTimeout(() => cardQrSheet(w));
        },
      }));
    },
  });
  f.querySelector('[name=name]').focus();
}

function topupFlow() {
  const f = sheet({
    title: 'Recharger une carte',
    body: `<div class="scanbox"></div>
      <label class="f">Ou code de la carte<input name="code" inputmode="numeric" pattern="[0-9]*" maxlength="4" required></label>
      <p class="hint asso-status bad" id="assoTopErr" aria-live="polite"></p>`,
    ok: 'Continuer',
    onOk: fd => {
      const w = findWallet(fd.get('code'));
      if (!w) { f.querySelector('#assoTopErr').textContent = 'Carte inconnue. Vérifie le code, ou crée une nouvelle carte.'; return false; }
      if (w.blocked) { f.querySelector('#assoTopErr').textContent = BLOCKED_TOPUP; return false; }
      setTimeout(() => topupAmountSheet(w));
    },
  });
  startScan(f, text => {
    const w = findWallet(text);
    if (!w) { f.querySelector('#assoTopErr').textContent = 'Carte inconnue. Vérifie le code, ou crée une nouvelle carte.'; return; }
    if (w.blocked) { f.querySelector('#assoTopErr').textContent = BLOCKED_TOPUP; return; }
    dlg.close();
    setTimeout(() => topupAmountSheet(w));
  });
}
const BLOCKED_TOPUP = 'Carte bloquée : elle ne peut plus être rechargée. Si elle a été perdue, utilise sa carte de remplacement.';
function topupAmountSheet(w) {
  if (w.blocked) { toast(BLOCKED_TOPUP); return; }
  amountSheet({
    title: `Recharger · carte ${w.code}${w.name ? ' · ' + esc(w.name) : ''} · solde ${eur(walletBalance(w.id))}`,
    ok: 'Recharger',
    onConfirm: (amount, method) => {
      const balance = recordTopup(w.id, amount, method, posteName());
      toast(`Carte ${w.code} rechargée de ${eur(amount)} · solde ${eur(balance)}`);
    },
  });
}

// Le QR à montrer au participant : il le scanne avec l'appareil photo de son téléphone,
// ce qui ouvre sa carte (#/w/<jeton>/<code>) ; il la garde en capture d'écran ou en favori.
function cardQrSheet(w) {
  sheet({
    title: `Carte ${w.code}${w.name ? ' · ' + esc(w.name) : ''}`,
    body: `${qrBlock(cardUrl(w), assoBrand().logo)}
      <p class="asso-code">${w.code}</p>
      <p class="hint" style="text-align:center">Scanne ce QR avec l’appareil photo de ton téléphone pour garder ta carte. Le code sert si le QR ne passe pas.</p>`,
  });
}

function refundSheet(w) {
  const balance = walletBalance(w.id);
  const f = sheet({
    title: `Rembourser · carte ${w.code} · solde ${eur(balance)}`,
    body: `${keypad('amount', Math.max(0, balance))}
      <div class="seg">${TOPUP_METHODS.slice(0, 3).map((m, i) => `<label><input type="radio" name="mode" value="${m}" ${i ? '' : 'checked'}><span>${m}</span></label>`).join('')}</div>
      <p class="hint asso-status bad" id="assoRfErr" aria-live="polite"></p>`,
    ok: 'Rembourser',
    onOk: fd => {
      const amount = +fd.get('amount');
      if (!amount) return false;
      const r = recordRefund(w.id, amount, fd.get('mode'), posteName());
      if (!r.ok) { f.querySelector('#assoRfErr').textContent = `Impossible : le solde n’est que de ${eur(balance)}.`; return false; }
      toast(`${eur(amount)} remboursés (${esc(fd.get('mode'))}) · solde ${eur(r.balanceAfter)}`);
    },
  });
  f.onAmount = c => { $('#okBtn').textContent = c ? `Rembourser ${eur(c)}` : 'Rembourser'; };
}

function lostCardSheet(w) {
  const balance = walletBalance(w.id);
  sheet({
    title: `Carte ${w.code} perdue`,
    body: `<p class="hint">Une nouvelle carte est créée${w.name ? ` au prénom de ${esc(w.name)}` : ''}. ${balance > 0 ? `Elle reçoit le solde de ${eur(balance)}, ` : ''}l’ancienne est bloquée et ne pourra plus payer.</p>
      ${balance < 0 ? `<p class="hint asso-status bad">Le solde est négatif (${eur(balance)}) : la dette reste sur l’ancienne carte, visible dans le bilan.</p>` : ''}`,
    ok: 'Créer la carte de remplacement',
    onOk: () => {
      const r = replaceWallet(w);
      toast(r.amount ? `${eur(r.amount)} transférés sur la carte ${r.wallet.code}` : `Carte ${r.wallet.code} créée`);
      setTimeout(() => cardQrSheet(r.wallet));
    },
  });
}

const moveLabel = m => m.type === 'topup' ? `${m.method === TRANSFER ? 'Transfert reçu' : 'Recharge'} ${eur(m.amount)}${m.method === TRANSFER ? '' : ' · ' + esc(m.method)}`
  : m.type === 'spend' ? `Achat ${eur(spendTotal(m))} · ${summary(m.lines)}`
  : `${m.method === TRANSFER ? 'Transfert vers une nouvelle carte' : 'Remboursement'} ${eur(m.amount)}${m.method === TRANSFER ? '' : ' · ' + esc(m.method)}`;

function walletDetailSheet(walletId) {
  const w = db.asso_wallets.find(x => x.id === walletId);
  if (!w) return;
  const balance = walletBalance(walletId);
  const rows = [...walletMoves(walletId)].reverse().map(m => `<div class="hrow ${m.voided ? 'is-voided' : ''}">
      <span class="grow"><span class="nm">${moveLabel(m)}</span><span class="sub">${when(m.at)}${m.standId ? ' · ' + esc(m.standId) : ''}${m.offline ? ' · hors ligne' : ''}${m.voided ? ' · annulé' : ''}</span></span>
      ${m.voided || m.method === TRANSFER ? '' : `<button type="button" class="btn sm asso-void" data-void="${m.id}" aria-label="Annuler ce mouvement">${svgIcon(ICON_UNDO)}Annuler</button>`}</div>`).join('') || '<p class="none">Aucun mouvement.</p>';
  const f = sheet({
    title: `${esc(w.name || 'Carte ' + w.code)} · ${w.code}`,
    body: `${w.blocked ? `<div class="asso-blocked">${icon('lock')}<span><b>Carte bloquée</b>Elle ne peut plus payer ni être rechargée.</span></div>` : ''}
      <div class="sum big ${balance < 0 ? 'due' : ''}"><span>Solde</span><b>${balance < 0 ? '−' + eur(-balance) : eur(balance)}</b></div>
      <div class="asso-actions">
        <button type="button" class="btn" id="assoQrBtn">Afficher le QR</button>
        ${assoSettings().refundAllowed ? `<button type="button" class="btn" id="assoRefundBtn">Rembourser</button>` : ''}
      </div>
      <div class="hlist">${rows}</div>
      <details class="more asso-more" ${w.blocked ? 'open' : ''}><summary>Carte perdue, prénom, blocage…</summary>
        <label class="f">Prénom<input name="name" value="${esc(w.name || '')}" placeholder="Prénom" autocomplete="off"></label>
        <div class="asso-actions">
          <button type="button" class="btn" id="assoLostBtn">Carte perdue</button>
          <button type="button" class="btn" id="assoReissueBtn">Nouveau QR</button>
          <button type="button" class="btn ${w.blocked ? '' : 'ghost-danger'}" id="assoBlockBtn">${w.blocked ? 'Débloquer' : 'Bloquer'}</button>
        </div>
        ${w.blocked ? (canRemoveWallet(w).ok
          ? `<button type="button" class="btn ghost-danger wide" id="assoRemoveBtn">${icon('trash')}Supprimer la carte</button>
             <p class="hint">Elle disparaît de la liste ; son historique reste dans le bilan.</p>`
          : `<p class="hint">${canRemoveWallet(w).reason}</p>`) : ''}
      </details>`,
    ok: w.blocked ? undefined : 'Recharger',
    onOk: () => { if (w.blocked) return false; setTimeout(() => topupAmountSheet(w)); },
  });
  const nameInput = f.querySelector('[name=name]');
  nameInput.onchange = () => { w.name = nameInput.value.trim(); save(); };
  nameInput.onkeydown = e => { if (e.key === 'Enter') { e.preventDefault(); nameInput.blur(); } };
  f.querySelector('#assoQrBtn').onclick = () => { dlg.close(); setTimeout(() => cardQrSheet(w)); };
  f.querySelector('#assoRefundBtn')?.addEventListener('click', () => { dlg.close(); setTimeout(() => refundSheet(w)); });
  f.querySelector('#assoLostBtn').onclick = () => { dlg.close(); setTimeout(() => lostCardSheet(w)); };
  f.querySelector('#assoReissueBtn').onclick = () => {
    if (!confirm('Remplacer le QR de cette carte ? L’ancien ne fonctionnera plus, le solde reste le même.')) return;
    reissueToken(w); dlg.close(); setTimeout(() => cardQrSheet(w));
  };
  const removeBtn = f.querySelector('#assoRemoveBtn');
  if (removeBtn) removeBtn.onclick = () => {
    if (!removeBtn.classList.contains('armed')) { removeBtn.classList.add('armed'); removeBtn.textContent = `Confirmer : supprimer la carte ${w.code}`; return; }
    if (removeWallet(w)) { dlg.close(); render(); toast(`Carte ${w.code} supprimée`); }
  };
  f.querySelector('#assoBlockBtn').onclick = () => {
    blockWallet(w.id, !w.blocked); dlg.close(); render();
    toast(w.blocked ? `Carte ${w.code} bloquée` : `Carte ${w.code} débloquée`);
  };
  // Annulation en deux appuis, dans la fenêtre : pas de confirm() natif dont le bouton « Annuler »
  // voudrait dire l'inverse de ce qu'on demande.
  f.querySelectorAll('[data-void]').forEach(b => b.onclick = () => {
    if (!b.classList.contains('armed')) {
      f.querySelectorAll('.asso-void.armed').forEach(x => { x.classList.remove('armed'); x.innerHTML = `${svgIcon(ICON_UNDO)}Annuler`; });
      b.classList.add('armed');
      b.textContent = 'Confirmer l’annulation';
      return;
    }
    voidMove(b.dataset.void, 'corrigé à l’accueil');
    dlg.close(); render();
    toast('Mouvement annulé : il reste visible dans l’historique');
    setTimeout(() => walletDetailSheet(walletId));
  });
}

function assoProductSheet(p) {
  const f = sheet({
    title: p ? 'Modifier le produit' : 'Nouveau produit',
    body: `<label class="f">Nom<input name="name" value="${esc(p?.name ?? '')}" placeholder="Ex. Bière" required></label>
      <div class="f">Icône<div class="emojis">${EMOJIS.map(e => `<label><input type="radio" name="emoji" value="${e}" ${p && emojiFor(p) === e ? 'checked' : ''}><span>${e}</span></label>`).join('')}</div></div>
      ${keypad('price', p?.price ?? 0, 'Prix')}
      ${p ? `<button type="button" class="btn ghost-danger wide" id="assoDelProd">${icon('trash')}Supprimer ce produit</button>` : ''}`,
    ok: p ? 'Enregistrer' : 'Ajouter le produit',
    onOk: fd => {
      const name = fd.get('name').trim(), price = +fd.get('price'), emoji = fd.get('emoji');
      if (!name || !price) return false;
      const target = p ?? { id: uid(), order: db.asso_products.length, ...(shownMenu() ? { eventId: shownMenu() } : {}) };
      Object.assign(target, { name, price });
      if (emoji && emoji !== CATS.find(([re]) => re.test(name))?.[1]) target.emoji = emoji; else delete target.emoji;
      if (!p) db.asso_products.push(target);
    },
  });
  f.querySelector('#assoDelProd')?.addEventListener('click', () => {
    if (!confirm(`Retirer « ${p.name} » ?`)) return;
    db.asso_products = db.asso_products.filter(x => x !== p); save(); dlg.close(); render();
  });
}

function eventSheet(ev) {
  const today = soiree(Date.now());
  const f = sheet({
    title: ev ? 'Modifier l’événement' : 'Nouvel événement',
    body: `<label class="f">Nom<input name="name" value="${esc(ev?.name ?? '')}" placeholder="Ex. Marché de Noël, Loto, Fête du village" required autocomplete="off"></label>
      <div class="asso-dates"><label class="f">Premier jour<input type="date" name="start" value="${ev?.start ?? today}" required></label>
        <label class="f">Dernier jour<input type="date" name="end" value="${ev?.end ?? today}" required></label></div>
      <label class="asso-toggle"><input type="checkbox" name="direct" ${ev?.directPay ? 'checked' : ''}><span>Encaissement sans carte : les stands peuvent aussi encaisser en espèces ou CB, et saisir un montant libre (loto, entrée, don…)</span></label>
      <p class="hint">Une soirée qui finit après minuit compte pour le jour où elle a commencé.${ev ? '' : ' Tu donneras ensuite sa carte à l’événement dans Configuration → Carte (ou il vendra la carte permanente).'}</p>
      <p class="hint asso-status" id="evErr"></p>
      ${ev ? `<button type="button" class="btn ghost-danger wide" id="assoDelEvent">${icon('trash')}Supprimer cet événement</button>
        <p class="hint">Les ventes restent dans l’historique et le bilan des soirées ; seule la carte de l’événement est supprimée.</p>` : ''}`,
    ok: ev ? 'Enregistrer' : 'Créer l’événement',
    onOk: fd => {
      const name = fd.get('name').trim(), start = fd.get('start'), end = fd.get('end');
      if (!name || !start || !end) return false;
      if (end < start) { f.querySelector('#evErr').textContent = 'Le dernier jour est avant le premier.'; return false; }
      const saved = { ...ev, id: ev?.id ?? uid(), name, start, end, directPay: fd.get('direct') === 'on' };
      saveEvent(saved);
      ASSO.ui.menu = saved.id;
    },
  });
  if (!ev) f.querySelector('[name=name]').focus();
  f.querySelector('[name=start]').addEventListener('change', e => {
    const end = f.querySelector('[name=end]');
    if (end.value < e.target.value) end.value = e.target.value;
  });
  f.querySelector('#assoDelEvent')?.addEventListener('click', () => {
    const n = menuOf(ev.id).length;
    if (!confirm(`Supprimer « ${ev.name} »${n ? ` et sa carte (${n} produit${n > 1 ? 's' : ''})` : ''} ?`)) return;
    removeEvent(ev.id);
    if (ASSO.ui.menu === ev.id) ASSO.ui.menu = undefined;
    if (ASSO.ui.event === ev.id) ASSO.ui.event = null;
    dlg.close(); render();
  });
}

function brandSheet() {
  const b = assoBrand();
  let logo = b.logo ?? null;
  const prev = () => (logo ? `<img src="${esc(logo)}" alt="Logo">` : icon('users'));
  const f = sheet({
    title: 'Association',
    body: `<label class="f">Nom de l’association<input name="name" value="${esc(b.name ?? '')}" placeholder="Ex. Comité des fêtes de Saint-Jean" autocomplete="off"></label>
      <div class="f">Logo<div class="brand-pick"><span class="brand-prev" id="brandPrev">${prev()}</span>
        <label class="btn">${icon('upload')}Choisir une image<input type="file" accept="image/*" id="brandFile" hidden></label>
        <button type="button" class="btn ghost-danger" id="brandDel"${logo ? '' : ' hidden'}>Retirer</button></div></div>
      <p class="hint asso-status" id="brandErr"></p>
      <p class="hint">Le logo apparaît dans l’app, au centre des QR des cartes et en haut de la page « Ma carte » des participants. Une image carrée, sur fond clair, rend le mieux.</p>`,
    ok: 'Enregistrer',
    onOk: fd => {
      const name = fd.get('name').trim();
      saveAssoSettings({ brand: { ...(name ? { name } : {}), ...(logo ? { logo } : {}) } });
      $('.rail .logo')?.replaceWith(...html(brandMark(assoBrand())));
    },
  });
  const del = f.querySelector('#brandDel'), err = f.querySelector('#brandErr');
  const show = () => { f.querySelector('#brandPrev').innerHTML = prev(); del.hidden = !logo; };
  f.querySelector('#brandFile').onchange = async e => {
    const file = e.target.files[0];
    if (!file) return;
    err.textContent = '';
    try { logo = await resizeLogo(file); show(); } catch { err.textContent = 'Image illisible : essaie un PNG ou un JPEG.'; }
  };
  del.onclick = () => { logo = null; show(); };
}

function assoSettingsSheet() {
  const s = assoSettings();
  const f = sheet({
    title: 'Réglages du mode associatif',
    body: `<p class="hint">Pendant une coupure réseau, un poste peut laisser une carte passer sous zéro, jusqu’à ce plafond. La personne règle la différence à sa prochaine recharge.</p>
      <label class="asso-toggle"><input type="checkbox" name="nocap" ${s.offlineCap == null ? 'checked' : ''}><span>Sans plafond : ne jamais refuser une vente hors ligne</span></label>
      <div class="asso-cap" ${s.offlineCap == null ? 'hidden' : ''}>${keypad('cap', s.offlineCap ?? 500, 'Plafond hors ligne, par carte et par poste')}</div>
      <label class="asso-toggle"><input type="checkbox" name="refund" ${s.refundAllowed ? 'checked' : ''}><span>Autoriser le remboursement en espèces à l’Accueil</span></label>`,
    ok: 'Enregistrer',
    onOk: fd => {
      saveAssoSettings({ offlineCap: fd.get('nocap') === 'on' ? null : +fd.get('cap'), refundAllowed: fd.get('refund') === 'on' });
    },
  });
  const capBox = f.querySelector('.asso-cap');
  f.querySelector('[name=nocap]').onchange = e => { capBox.hidden = e.target.checked; };
}

// ---------- Page publique « Ma carte » (#/w/<jeton>) ----------
// Aucune session ni donnée : le QR est entièrement déterminé par le jeton de l'URL, donc la page
// s'affiche aussi hors ligne. Le jeton est gardé sur le téléphone pour la retrouver depuis
// l'écran de connexion (une icône d'écran d'accueil peut ouvrir l'app sans le #/w/…).

const CARD_KEY = 'ardoise.asso.cards';
// Un téléphone peut garder plusieurs cartes (parent avec les cartes des enfants).
function savedCards() {
  try { return (JSON.parse(localStorage.getItem(CARD_KEY)) || []).filter(c => tokenOf(c.token || '')); } catch { return []; }
}
function rememberCard(token, code) {
  const cards = savedCards().filter(c => c.token !== token);
  try { localStorage.setItem(CARD_KEY, JSON.stringify([{ token, code }, ...cards].slice(0, 8))); } catch {}
}

// Solde du participant : lu sur le serveur par le seul jeton (fonction publique asso_card, voir
// supabase/schema-asso-solde.sql). Il compte ce que les stands ont déjà synchronisé ; le dernier solde
// lu reste sur le téléphone pour s'afficher hors ligne.
const BAL_KEY = 'ardoise.asso.balances';
function cachedCard(token) {
  try { return JSON.parse(localStorage.getItem(BAL_KEY))?.[token] ?? null; } catch { return null; }
}
function cacheCard(token, entry) {
  try { localStorage.setItem(BAL_KEY, JSON.stringify({ ...JSON.parse(localStorage.getItem(BAL_KEY) || '{}'), [token]: entry })); } catch {}
}

async function fetchCard(token) {
  if (DEMO) return demoCard(token);
  const r = await fetch(`${CONFIG.url}/rest/v1/rpc/asso_card`, {
    method: 'POST',
    headers: { apikey: CONFIG.anonKey, Authorization: 'Bearer ' + CONFIG.anonKey, 'Content-Type': 'application/json' },
    body: JSON.stringify({ p_token: token }),
  });
  if (!r.ok) throw Object.assign(new Error(`${r.status}`), { server: true });
  return r.json(); // null : carte pas (encore) sur le serveur
}

// Démo : la carte du participant se calcule ici, comme asso_card le fait côté serveur.
function demoCard(token) {
  const w = db.asso_wallets.find(x => x.token === token);
  if (!w) return null;
  const brand = assoBrand();
  const recent = walletMoves(w.id).filter(m => !m.voided && m.method !== TRANSFER).slice(-5).reverse()
    .map(m => ({ type: m.type, amount: effect(m), at: m.at, items: m.lines ? m.lines.map(l => (l.qty > 1 ? l.qty + '× ' : '') + l.label).join(', ') : null }));
  return { name: w.name, code: w.code, blocked: !!w.blocked, org: { name: brand.name ?? null, logo: brand.logo ?? null }, balance: walletBalance(w.id), recent };
}

const signedEur = c => (c < 0 ? '−' : '') + eur(Math.abs(c));
const whenLabel = at => {
  const d = new Date(at), time = d.toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' });
  return localDay(at) === localDay(Date.now()) ? `à ${time}` : `le ${d.toLocaleDateString('fr-FR', { day: 'numeric', month: 'short' })} à ${time}`;
};
const RECENT_LABEL = { topup: 'Recharge', refund: 'Remboursement' };

// state : { card, at, loading, error }. card === null : jeton inconnu du serveur.
function cardBalanceHtml(state) {
  const { card, at, loading, error } = state;
  const refresh = `<button type="button" class="btn sm" data-act="assoCardRefresh"${loading ? ' disabled' : ''}>${loading ? 'Mise à jour…' : 'Actualiser'}</button>`;
  if (!card) return `<div class="card-bal" id="cardBalance" aria-live="polite">
    <span class="lbl">Solde</span>
    <p class="sub">${loading ? 'Chargement du solde…' : error === 'offline' ? 'Solde indisponible sans réseau. Réessaie quand tu as du réseau.'
      : error ? 'Solde indisponible pour le moment : le serveur ne répond pas. Réessaie plus tard.'
      : card === null ? 'Solde pas encore disponible : la carte vient d’être créée. Réessaie dans un moment.' : ''}</p>
    ${loading ? '' : refresh}</div>`;
  return `<div class="card-bal${card.balance < 0 ? ' neg' : ''}" id="cardBalance" aria-live="polite">
    <span class="lbl">Solde${card.name ? ' de ' + esc(card.name) : ''}</span>
    <b>${signedEur(card.balance)}</b>
    ${card.blocked ? '<p class="card-warn">Carte bloquée : adresse-toi à l’accueil.</p>'
      : card.balance < 0 ? '<p class="card-warn">À régler à l’accueil.</p>' : ''}
    <p class="sub">${error ? `${error === 'offline' ? 'Hors ligne' : 'Serveur indisponible'} · dernier solde connu ${whenLabel(at)}` : `Mis à jour ${whenLabel(at)}`}. Un achat fait sans réseau peut apparaître avec un peu de retard.</p>
    ${refresh}
  </div>`;
}

// Sous le QR, pour que le QR reste en haut de l'écran au moment de payer.
const cardHistHtml = ({ card }) => `<div class="card-hist" id="cardHist">${card?.recent?.length ? `<span class="lbl">Derniers mouvements</span>${card.recent.map(m => `
  <div><span>${esc(m.items || RECENT_LABEL[m.type] || '')}<small>${whenLabel(m.at)}</small></span><b>${m.amount > 0 ? '+' : ''}${signedEur(m.amount)}</b></div>`).join('')}` : ''}</div>`;

let cardState = null;
const html = s => { const t = document.createElement('template'); t.innerHTML = s.trim(); return t.content.childNodes; };
function paintCard() {
  if (!cardState) return;
  if (cardState.card) {
    const { org } = cardState.card, url = document.getElementById('cardQr')?.dataset.url;
    document.getElementById('cardOrg')?.replaceWith(...html(cardOrgHtml(org)));
    if (url) document.getElementById('cardQr').replaceWith(...html(cardQrHtml(url, org)));
    if (url) useManifest(org, url.slice(url.indexOf('#')));
  }
  document.getElementById('cardBalance')?.replaceWith(...html(cardBalanceHtml(cardState)));
  document.getElementById('cardHist')?.replaceWith(...html(cardHistHtml(cardState)));
}
async function refreshCard(token) {
  if (!CONFIG.url) return;
  const cached = cachedCard(token);
  cardState = { card: cardState?.token === token ? cardState.card : cached?.card, at: cached?.at, token, loading: true };
  paintCard();
  try {
    const card = await fetchCard(token);
    if (card) cacheCard(token, { card, at: Date.now() });
    cardState = { token, card, at: Date.now() };
  } catch (e) {
    cardState = { token, card: cached?.card, at: cached?.at, error: e.server ? 'server' : 'offline' };
  }
  if (location.hash.includes(token)) paintCard();
}

// ---------- « Installer ma carte » : une icône sur l'écran d'accueil ----------
// Android (Chrome) : vraie fenêtre d'installation via beforeinstallprompt (HTTPS seulement).
// iPhone : Apple ne permet pas de bouton d'installation, on montre le geste (Partager → Sur l'écran d'accueil).
// L'icône ouvre l'app à sa page d'accueil : launchCard() y renvoie le participant vers sa carte.
const INSTALL_KEY = 'ardoise.asso.installLater';
const standalone = () => globalThis.matchMedia?.('(display-mode: standalone)').matches || navigator.standalone === true;
const isIos = () => /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
const isTouch = () => navigator.maxTouchPoints > 0;
let installPrompt = null;
globalThis.addEventListener?.('beforeinstallprompt', e => { e.preventDefault(); installPrompt = e; paintInstall(); });
globalThis.addEventListener?.('appinstalled', () => { installPrompt = null; paintInstall(); });

function installHtml() {
  let later = false;
  try { later = !!localStorage.getItem(INSTALL_KEY); } catch {}
  if (standalone() || later || !(installPrompt || isTouch())) return '<div id="cardInstall" hidden></div>';
  const how = installPrompt ? '' : isIos()
    ? `<ol class="install-steps"><li>Touche <b>Partager</b> ${svgIcon('<path d="M12 3v12M8 7l4-4 4 4"/><path d="M6 11H5a2 2 0 0 0-2 2v6a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-6a2 2 0 0 0-2-2h-1"/>', 'install-ic')} en bas de l’écran</li><li>Puis <b>Sur l’écran d’accueil</b></li></ol>`
    : `<ol class="install-steps"><li>Touche le menu <b>⋮</b> du navigateur</li><li>Puis <b>Ajouter à l’écran d’accueil</b> (ou <b>Installer l’application</b>)</li></ol>`;
  return `<div class="card-install" id="cardInstall">
    <b>Garde ta carte sur ton téléphone</b>
    <p>Une icône sur ton écran d’accueil ouvre directement ta carte et ton solde, même sans réseau.</p>
    ${how}
    <div class="install-actions">${installPrompt ? `<button type="button" class="btn primary" data-act="assoInstall">${icon('download')}Installer ma carte</button>` : ''}
      <button type="button" class="btn" data-act="assoInstallLater">Plus tard</button></div>
  </div>`;
}
function paintInstall() {
  document.getElementById('cardInstall')?.replaceWith(...html(installHtml()));
}

// Installée depuis la page d'une carte, l'app s'appelle « <association> - Ma carte », porte le logo
// de l'association et s'ouvre sur cette carte : la page remplace son manifeste (Android), le titre et
// l'icône lus par l'iPhone. Son id diffère de celui de l'app des bénévoles : les deux coexistent.
// L'icône est faite sur place à partir du logo (carré blanc de 192 px), rien de plus à stocker.
const iconCache = new Map();
function logoIcon(logo) {
  if (!iconCache.has(logo)) iconCache.set(logo, (async () => {
    const img = new Image();
    img.src = logo; await img.decode();
    const c = document.createElement('canvas'), g = c.getContext('2d');
    c.width = c.height = 192;
    g.fillStyle = '#fff'; g.fillRect(0, 0, 192, 192);
    const k = Math.min(152 / img.naturalWidth, 152 / img.naturalHeight), w = img.naturalWidth * k, h = img.naturalHeight * k;
    g.drawImage(img, (192 - w) / 2, (192 - h) / 2, w, h);
    return c.toDataURL('image/png');
  })().catch(() => null));
  return iconCache.get(logo);
}

// Le mode associatif s'appelle Jetonnette ; l'écran de connexion et la caisse restent Ardoise.
const ASSO_APP_NAME = 'Jetonnette';
let manifestKey = null, manifestBlob = null;
function useManifest(org, cardPath) {
  const link = document.querySelector?.('link[rel=manifest]');
  const name = cardPath ? (org?.name ? `${org.name} - Ma carte` : 'Ma carte')
    : (session ? session.mode === 'asso' : HOST_MODE === 'asso' || /^#\/(jetonnette|inscription)/.test(location.hash)) ? ASSO_APP_NAME : 'Ardoise';
  const key = cardPath ? name + cardPath + (org?.logo?.length ?? 0) : name;
  if (!link || key === manifestKey) return;
  manifestKey = key;
  document.title = name;
  document.querySelector('meta[name=apple-mobile-web-app-title]')?.setAttribute('content', name);
  const touch = document.querySelector('link[rel=apple-touch-icon]');
  const base = new URL('./', location.href).href;
  const apply = icon => {
    if (manifestKey !== key) return; // la page a changé pendant le dessin de l'icône
    if (manifestBlob) URL.revokeObjectURL(manifestBlob);
    manifestBlob = null;
    const own = !!cardPath || name === ASSO_APP_NAME; // icône Jetonnette : carte d'un participant (sans logo d'asso) ou équipe d'une asso
    touch?.setAttribute('href', icon ?? (own ? 'jetonnette-192.png' : 'icon.png'));
    if (!cardPath && name === 'Ardoise') { link.href = 'manifest.webmanifest'; return; }
    link.href = manifestBlob = URL.createObjectURL(new Blob([JSON.stringify({
      id: base + (cardPath ? '?carte' : ''), name, short_name: name,
      start_url: location.origin + location.pathname + (cardPath ?? '#/jetonnette'), // l'app Jetonnette s'ouvre sur sa connexion scope: base, display: 'standalone',
      // Couleurs de l'app (fond gris clair, menu blanc) : sur Android, la barre d'état et la barre de
      // navigation prennent ces couleurs ; l'ancien brun foncé faisait une bande sombre en haut et en bas.
      background_color: '#ffffff', theme_color: '#f2f2f7',
      icons: icon ? [{ src: icon, sizes: '192x192', type: 'image/png' }]
        : own ? [{ src: base + 'jetonnette-192.png', sizes: '192x192', type: 'image/png' }, { src: base + 'jetonnette-512.png', sizes: '512x512', type: 'image/png' }]
        : [{ src: base + 'icon-192.png', sizes: '192x192', type: 'image/png' }, { src: base + 'icon.png', sizes: '512x512', type: 'image/png' }],
    })], { type: 'application/manifest+json' }));
  };
  if (cardPath && org?.logo) logoIcon(org.logo).then(apply); else apply(null);
}

// Premier affichage de l'app ouverte depuis son icône, sans compte connecté : c'est un participant,
// on ouvre sa dernière carte. Une seule fois : « Espace association » ramène ensuite à la connexion.
let launched = false;
function launchCard() {
  useManifest(null);
  if (launched) return false;
  launched = true;
  const c = savedCards()[0];
  if (!standalone() || !c || location.hash.length > 2) return false;
  location.hash = `#/w/${c.token}${c.code ? '/' + c.code : ''}`;
  return true;
}

const cardPath = (token, code) => `#/w/${token}${code ? '/' + code : ''}`;
const cardOrgHtml = org => `<div class="card-org" id="cardOrg">${brandMark(org)}<h1>Ma carte</h1>${org?.name ? `<p class="sub">${esc(org.name)}</p>` : ''}</div>`;
const cardQrHtml = (url, org) => qrBlock(url, org?.logo, 'cardQr').replace('id="cardQr"', `id="cardQr" data-url="${esc(url)}"`);

function viewWallet(token, code) {
  token = tokenOf(token || '');
  if (!token) { location.hash = '#/'; return; }
  code = /^\d{4}$/.test(code || '') ? code : savedCards().find(c => c.token === token)?.code ?? null;
  rememberCard(token, code);
  const others = savedCards().filter(c => c.token !== token);
  const cached = cachedCard(token);
  const org = cached?.card?.org;
  app.innerHTML = `<div class="login"><form>${cardOrgHtml(org)}
    ${CONFIG.url ? cardBalanceHtml({ card: cached?.card, at: cached?.at, loading: true }) : ''}
    ${cardQrHtml(location.origin + location.pathname + cardPath(token, code), org)}
    ${code ? `<p class="asso-code">${code}</p>` : ''}
    <p class="sub" style="margin-bottom:0">Montre ce QR au stand pour payer${code ? ', ou donne ce code' : ''}. Garde cette page : capture d’écran ou favori.</p>
    ${installHtml()}
    ${CONFIG.url ? cardHistHtml({ card: cached?.card }) : ''}
    ${others.length ? `<p class="sub" style="margin:16px 0 0">Autres cartes sur ce téléphone : ${others.map(c => `<a href="#/w/${c.token}${c.code ? '/' + c.code : ''}">${c.code ?? 'carte'}</a>`).join(' · ')}</p>` : ''}
    ${CONFIG.url && !session ? '<a class="card-staff" href="#/jetonnette">Espace association : se connecter</a>' : ''}
    <a class="card-made" href="associations/" target="_blank" rel="noopener"><img src="jetonnette.svg" alt="" width="18" height="18">Carte Jetonnette · Ton association aussi ?</a>
  </form></div>`;
  launched = true;
  useManifest(org, cardPath(token, code));
  refreshCard(token);
}

// Page de la carte rouverte (téléphone sorti de la poche) : solde relu.
document.addEventListener?.('visibilitychange', () => {
  const token = tokenOf(location.hash);
  if (!document.hidden && token && location.hash.startsWith('#/w/')) refreshCard(token);
});

const savedCardLink = () => {
  const cards = savedCards();
  if (!cards.length) return '';
  const c = cards[0];
  return `<a class="btn wide asso-mycard" href="#/w/${c.token}${c.code ? '/' + c.code : ''}">Je suis participant : voir ma carte</a>`;
};

document.head.insertAdjacentHTML('beforeend', `<style>
.scanbox{margin-bottom:12px}
.scanbox video{display:block;width:100%;aspect-ratio:4/3;object-fit:cover;border-radius:16px;background:#000}
.qr{--qr:min(72vw,300px);position:relative;display:grid;place-items:center;margin:8px 0 4px}
.qr svg{width:var(--qr);height:auto;border-radius:12px}
.qr.has-logo img{position:absolute;top:50%;left:50%;box-sizing:border-box;width:calc(var(--qr) * .2);height:calc(var(--qr) * .2);padding:4px;border-radius:10px;background:#fff;object-fit:contain;transform:translate(-50%,-50%)}
img.logo.brand-logo{padding:0;background:none;object-fit:contain}
.login img.brand-logo{width:72px;height:72px}
.card-org .brand-logo{display:block}
.card-org .sub{margin:2px 0 16px}
.card-install{margin:20px 0 0;padding:16px;border-radius:18px;background:var(--accent-soft);text-align:left}
.card-install>b{display:block;font-size:16px}
.card-install p{margin:4px 0 10px;color:var(--text-2);font-size:14px}
.install-steps{margin:0 0 12px;padding-left:20px;font-size:14px}
.install-steps li{margin:4px 0}
.install-ic{width:16px;height:16px;vertical-align:-3px;color:var(--accent)}
.install-actions{display:flex;flex-wrap:wrap;gap:8px}
.install-actions .btn{flex:1 1 140px}
.card-staff{display:block;margin-top:20px;color:var(--text-2);font-size:13px}
.card-made{display:inline-flex;align-items:center;gap:7px;margin-top:14px;color:var(--text-2);font-size:13px;text-decoration:none}
.card-made img{border-radius:5px}
.card-made:hover{color:var(--accent)}
.brand-sq{width:28px;height:28px;flex:none;border-radius:8px;object-fit:contain}
.brand-pick{display:flex;flex-wrap:wrap;align-items:center;gap:12px;margin-top:8px}
.brand-prev{display:grid;place-items:center;width:72px;height:72px;border-radius:18px;background:var(--fill-2);color:var(--text-3);overflow:hidden}
.brand-prev img{width:100%;height:100%;object-fit:contain}
.asso-code{margin:4px 0 8px;text-align:center;font-size:34px;font-weight:700;letter-spacing:.12em;font-variant-numeric:tabular-nums}
.asso-mycard{margin-top:16px}
.card-bal{margin:4px 0 16px;padding:16px;border-radius:18px;background:var(--fill-2)}
.card-bal .lbl{display:block;color:var(--text-2);font-size:13px;font-weight:600}
.card-bal>b{display:block;margin:2px 0 4px;font-size:40px;letter-spacing:-.02em;font-variant-numeric:tabular-nums}
.card-bal.neg>b,.card-warn{color:var(--bad)}
.card-warn{margin:0 0 6px;font-weight:600}
.login .card-bal .sub{margin:4px 0 12px;font-size:13px}
.card-hist{margin-top:20px;text-align:left}
.card-hist:empty{display:none}
.card-hist .lbl{margin-bottom:4px}
.card-hist div{display:flex;align-items:baseline;justify-content:space-between;gap:12px;padding:8px 0;border-top:1px solid var(--sep);font-size:14px}
.card-hist small{display:block;color:var(--text-2);font-size:12px}
.card-hist b{flex:none;font-variant-numeric:tabular-nums}
.asso-cta{display:flex;flex-wrap:wrap;gap:10px;margin:0 0 18px}
.asso-cta .btn{flex:1 1 200px;min-height:52px;font-size:17px}
.empty-card .asso-cta{justify-content:center}
.asso-cart .chips{grid-column:1/-1;grid-row:1;margin-bottom:6px}
.asso-cart .sum{grid-column:1;grid-row:2}
.asso-cart .btn.xl{grid-column:2;grid-row:2}
.asso-cart.has-direct .sum{grid-column:1/-1}
.asso-pay{grid-column:1/-1;grid-row:3;display:grid;grid-template-columns:1fr 1fr;gap:10px;margin-top:8px}
.asso-cart .asso-pay .btn.xl{grid-column:auto;grid-row:auto;min-width:0}
.asso-methods{display:grid;grid-template-columns:1fr 1fr;gap:12px;margin-bottom:12px}
.asso-cart .chip-btn{display:inline-flex;align-items:center;gap:6px;min-height:40px}
.asso-cart .chip-btn .i{width:16px;height:16px}
.asso-held{font-weight:700;color:var(--text)}
.crow .amt.asso-pos{color:var(--text)}
.asso-status{min-height:20px;color:var(--text-2)}
.asso-status.bad{color:var(--bad);font-weight:600}
.asso-actions{display:flex;flex-wrap:wrap;gap:8px;margin:10px 0 14px}
.asso-actions .btn{flex:1 1 140px}
.asso-more{margin-top:14px}
.asso-void{color:var(--text-2);white-space:nowrap}
.asso-head-btns{display:flex;flex-wrap:wrap;justify-content:flex-end;gap:8px}
.asso-void .i{width:16px;height:16px}
.asso-void.armed{background:var(--bad);color:#fff}
.crow.is-blocked .nm{color:var(--text-2)}
.crow.is-blocked .amt{color:var(--text-2)}
.asso-lock{display:grid;place-items:center;background:var(--fill);color:var(--text-2)}
.asso-lock .i{width:18px;height:18px}
.crow .badge{margin-left:6px;vertical-align:1px}
.asso-blocked{display:flex;align-items:center;gap:12px;margin-bottom:12px;padding:12px 14px;border-radius:14px;background:color-mix(in srgb,var(--red) 14%,transparent);color:var(--bad)}
.asso-blocked .i{flex:none;width:22px;height:22px}
.asso-blocked b{display:block;font-size:16px}
.asso-blocked span{color:var(--text);font-size:14px;line-height:1.35}
.asso-blocked span b{color:var(--bad)}
#assoRemoveBtn{margin-top:12px}
#assoRemoveBtn.armed{background:var(--bad);color:#fff}
.asso-evname{display:flex;flex-wrap:wrap;align-items:center;gap:8px}
.asso-ev{margin:2px 0 0;color:var(--accent);font-weight:600}
.asso-menus{flex:none;max-width:100%;margin-bottom:10px;overflow-x:auto;scrollbar-width:none}
.asso-menus button{flex:none;padding:0 14px;white-space:nowrap}
.asso-dates{display:grid;grid-template-columns:1fr 1fr;gap:12px}
.asso-dates .f{min-width:0}
.asso-dates input{width:100%;min-width:0}
.syn-scope{flex:none;max-width:360px;margin:0 0 16px}
.syn-evlink{display:inline-flex;align-items:center;gap:6px;margin:0 0 16px}
.syn-evlink .i{width:16px;height:16px}
.syn-evhead{color:var(--text-2);font-weight:600}
.syn-evlist{display:grid;gap:4px;max-height:420px;overflow-y:auto}
.syn-ev{display:block;width:100%;padding:10px 12px;border:0;border-radius:14px;background:none;color:var(--text);text-align:left}
.syn-ev:hover{background:var(--fill-2)}
.syn-ev.is-sel{box-shadow:inset 0 0 0 2px var(--text)}
.syn-ev .syn-track{display:block}
.syn-ev .sub{display:flex;flex-wrap:wrap;align-items:center;gap:6px;color:var(--text-2);font-size:13px}
.syn-day{position:relative}
.syn-day.in-ev::after{content:'';position:absolute;left:30%;right:30%;bottom:3px;height:3px;border-radius:2px;background:currentColor;opacity:.45}
.syn-cal-evs{display:flex;flex-wrap:wrap;align-items:center;gap:4px 6px;margin:10px 0 0;color:var(--text-2);font-size:13px}
.syn-cal-evs i{width:14px;height:3px;border-radius:2px;background:var(--text-2);opacity:.6}
.syn-cal-evs button{padding:0;border:0;background:none;color:var(--accent);font-weight:600;font-size:13px}
.head-tools{display:flex;flex-wrap:wrap;align-items:center;justify-content:flex-end;gap:10px}
.report-actions{display:flex;flex-wrap:wrap;gap:8px}
.report{max-width:800px;margin:12px auto 0;padding:40px 44px;border-radius:6px;background:#fff;color:#111;box-shadow:0 10px 40px rgba(0,0,0,.12);font-size:14px;line-height:1.45}
.report header{display:flex;align-items:center;gap:18px;padding-bottom:16px;border-bottom:2px solid #111}
.report header img{width:64px;height:64px;object-fit:contain}
.report h1{margin:0;font-size:24px;letter-spacing:-.01em}
.report .r-org{margin:0 0 2px;font-weight:700;color:#444}
.report .r-sub{margin:4px 0 0;color:#555}
.report h2{margin:26px 0 8px;font-size:16px;break-after:avoid}
.report h3{margin:16px 0 6px;font-size:14px;break-after:avoid}
.report table{width:100%;border-collapse:collapse;font-variant-numeric:tabular-nums;break-inside:auto}
.report tr{break-inside:avoid}
.report th{padding:6px 8px;border-bottom:1px solid #111;font-size:12px;text-align:right;color:#444}
.report td{padding:6px 8px;border-bottom:1px solid #ddd;text-align:right}
.report th:first-child,.report td:first-child{text-align:left}
.report tr.b td,.report tfoot td{font-weight:700}
.report tfoot td{border-top:1px solid #111;border-bottom:0}
.report ul{margin:0;padding-left:20px}
.report .r-note{margin:6px 0 0;color:#555;font-size:12px}
.report .r-foot{margin:28px 0 0;padding-top:10px;border-top:1px solid #ddd;color:#555;font-size:12px}
@media (max-width:759px){.report{padding:22px 16px;font-size:13px}.report td,.report th{padding:6px 4px}}
@media print{@page{margin:14mm}html,body,.app,#app,.report-page{background:#fff!important}.report-page{padding:0}.report{max-width:none;margin:0;padding:0;box-shadow:none;border-radius:0}.app.no-rail,.app{display:block}}
.syn-top{display:grid;grid-template-columns:minmax(280px,360px) minmax(0,1fr);gap:16px;align-items:start;margin-bottom:16px}
.syn-top .syn-kpis{grid-template-columns:repeat(2,minmax(0,1fr))}
.syn-top .syn-empty{display:flex;flex-direction:column;align-items:center;justify-content:center;align-self:stretch;max-width:none;margin:0;padding:32px 24px;border-radius:20px;background:var(--surface);box-shadow:var(--shadow)}
.syn-empty p{max-width:340px}
.syn-cal-head{display:flex;align-items:center;justify-content:space-between;gap:8px;margin-bottom:10px}
.syn-cal-head h2{margin:0;font-size:17px}
.syn-cal-head .iconbtn{width:34px;height:34px}
.syn-cal-head .iconbtn:disabled,.page-head .monthnav .iconbtn:disabled{opacity:.35}
.syn-week,.syn-month{display:grid;grid-template-columns:repeat(7,minmax(0,1fr));gap:3px}
.syn-week span{padding-bottom:4px;color:var(--text-2);font-size:12px;font-weight:600;text-align:center}
.syn-day{display:flex;flex-direction:column;align-items:center;justify-content:center;gap:1px;min-width:0;min-height:44px;padding:2px;border:0;border-radius:10px;background:none;color:var(--text);font-variant-numeric:tabular-nums}
.syn-day b{font-size:14px;font-weight:500}
.syn-day small{max-width:100%;overflow:hidden;font-size:10px;font-weight:600;white-space:nowrap;text-overflow:ellipsis}
.syn-day:not(:disabled):hover{background:var(--fill-2)}
.syn-day:disabled{color:var(--text-3)}
.syn-day.is-today b{text-decoration:underline 2px;text-underline-offset:3px}
.syn-day.is-sel{box-shadow:inset 0 0 0 2px var(--text)}
.syn-cal .lv1,.syn-day.lv1:hover{background:color-mix(in srgb,var(--accent) 18%,var(--surface))}
.syn-cal .lv2,.syn-day.lv2:hover{background:color-mix(in srgb,var(--accent) 42%,var(--surface))}
.syn-cal .lv3,.syn-day.lv3:hover{background:var(--accent);color:var(--on-accent)}
.syn-cal-foot{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:8px;margin-top:12px;color:var(--text-2);font-size:13px}
.syn-legend{display:inline-flex;align-items:center;gap:3px;font-size:12px}
.syn-legend i{width:12px;height:12px;border-radius:3px}
.syn-legend i:first-child{margin-left:3px}.syn-legend i:last-child{margin-right:3px}
.syn-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:16px}
.syn-card{min-width:0;padding:18px 18px 20px;border-radius:20px;background:var(--surface);box-shadow:var(--shadow)}
.syn-card h2{margin:0 0 14px;font-size:19px}
.syn-wide{grid-column:1/-1}
.syn-rank{display:grid;gap:14px}
.syn-row-head{display:flex;align-items:baseline;justify-content:space-between;gap:12px}
.syn-row-head .nm{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-weight:600}
.syn-row-head b{font-variant-numeric:tabular-nums}
.syn-track{height:10px;margin:6px 0 4px;border-radius:4px;background:var(--fill-2)}
.syn-track i{display:block;height:100%;border-radius:4px;background:var(--accent)}
.syn-row .sub{color:var(--text-2);font-size:13px}
.syn-peak{margin:-6px 0 14px;color:var(--text-2)}
.syn-cols{display:flex;align-items:stretch;gap:2px;height:180px;padding-top:8px;border-bottom:1px solid var(--sep)}
.syn-col{position:relative;flex:1;display:flex;flex-direction:column;justify-content:flex-end;min-width:0;outline:none}
.syn-col i{display:block;border-radius:4px 4px 0 0;background:color-mix(in srgb,var(--accent) 45%,var(--surface))}
.syn-col.is-peak i{background:var(--accent)}
.syn-col span{position:absolute;top:100%;left:0;right:0;padding-top:6px;color:var(--text-2);font-size:12px;text-align:center;font-variant-numeric:tabular-nums}
.syn-col:hover i,.syn-col:focus-visible i{background:var(--accent)}
.syn-col[data-tip]:hover::after,.syn-col[data-tip]:focus-visible::after{content:attr(data-tip);position:absolute;bottom:calc(100% + 6px);left:50%;transform:translateX(-50%);z-index:2;padding:6px 10px;border-radius:10px;background:var(--text);color:var(--surface);font-size:13px;font-weight:600;white-space:nowrap;pointer-events:none}
.syn-card .syn-cols{margin-bottom:26px}
.syn-table{width:100%;border-collapse:collapse;font-variant-numeric:tabular-nums}
.syn-table th{padding:0 0 8px;color:var(--text-2);font-size:13px;font-weight:600;text-align:right}
.syn-table td{padding:10px 0;border-top:1px solid var(--sep);text-align:right}
.syn-table th:first-child,.syn-table td:first-child{text-align:left}
.syn-table tfoot td{font-weight:700}
.syn-cash{margin:14px 0 0;color:var(--text-2)}
.syn-cash b{color:var(--text)}
@media (max-width:759px){.syn-grid,.syn-top{grid-template-columns:minmax(0,1fr)}.syn-top .syn-empty{padding:20px 16px}.syn-empty .empty-ic{width:52px;height:52px;margin-bottom:10px;border-radius:16px}.syn-empty .empty-ic .i{width:26px;height:26px}.syn-empty h2{font-size:20px}.syn-empty p{margin-bottom:14px}.syn-col span{font-size:11px}.syn-col:nth-child(even) span{visibility:hidden}}
.hrow.is-voided .nm{text-decoration:line-through;color:var(--text-2)}
.asso-toggle{display:flex;align-items:center;gap:12px;min-height:48px;margin-bottom:10px;font-weight:500}
.asso-toggle input{width:24px;height:24px;flex:none;accent-color:var(--accent)}
.postes{display:grid;gap:10px;margin:4px 0 14px;text-align:left}
.poste{display:block;width:100%;padding:14px 16px;border:2px solid var(--sep);border-radius:16px;background:none;color:var(--text-2);font-size:14px;line-height:1.35;text-align:left;cursor:pointer}
.poste b{display:block;margin-bottom:2px;color:var(--text);font-size:17px}
.poste.on{border-color:var(--accent);background:var(--accent-soft)}
.poste:focus-visible{outline:2px solid var(--accent);outline-offset:2px}
.asso-unlock{margin-top:8px;padding:14px 16px;border-radius:16px;background:var(--fill-2)}
.asso-unlock>b{display:block;margin-bottom:8px}
.asso-result{position:fixed;inset:0;z-index:30;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:10px;padding:24px;text-align:center;color:#fff;animation:ar-in .18s cubic-bezier(.16,1,.3,1)}
.asso-result.is-ok{background:#0f5f2a}
.asso-result.is-ko{background:#8a0c16}
.ar-mark{display:grid;place-items:center;width:132px;height:132px;border-radius:50%;background:rgba(255,255,255,.16)}
.ar-mark .i{width:84px;height:84px;stroke-width:2.6}
.ar-title{margin:8px 0 0;font-size:44px;font-weight:800;letter-spacing:-.02em;font-variant-numeric:tabular-nums}
.ar-detail{margin:0;font-size:22px;opacity:.92}
.ar-detail b{font-weight:800}
.ar-offline{display:flex;align-items:center;gap:8px;margin:6px 0 0;padding:8px 14px;border-radius:99px;background:rgba(0,0,0,.28);font-size:15px;font-weight:600}
.ar-offline .i{width:18px;height:18px}
.ar-undo{margin-top:18px;background:rgba(255,255,255,.16);color:#fff;min-height:48px}
@keyframes ar-in{from{opacity:0;transform:scale(.98)}to{opacity:1;transform:none}}
@media (prefers-reduced-motion:reduce){.asso-result{animation:none}}
</style>`);

// ---------- Objet exposé à index.html ----------

const ASSO = {
  // Un poste « stand » ne fait qu'encaisser : un seul onglet, pas de cartes, synthèse, bilan ni configuration.
  get TABS() { return isAccueil() ? ['', 'cartes', 'synthese', 'bilan', 'config'] : ['']; },
  // Le logo en fait partie : arrivé par la synchro après le premier affichage, il doit remplacer l'icône Jetonnette.
  railKey: () => 'asso-' + (assoDevice()?.role ?? 'setup') + ':' + (assoBrand().logo ?? ''),
  ui: { q: '', day: null },
  cart: loadCart(),
  rail() {
    const all = isAccueil();
    return `${brandMark(assoBrand())}
      <a class="tab" href="#/" data-r="">${icon('register')}<span>Vendre</span></a>
      ${all ? `<a class="tab" href="#/cartes" data-r="cartes">${icon('users')}<span>Cartes</span></a>
      <a class="tab" href="#/synthese" data-r="synthese">${svgIcon('<path d="M3 3v18h18"/><path d="M8 17V11M13 17V7M18 17v-4"/>')}<span>Synthèse</span></a>
      <a class="tab" href="#/bilan" data-r="bilan">${icon('receipt')}<span>Bilan</span></a>
      <a class="tab" href="#/config" data-r="config">${ICON_CONFIG}<span>Configuration</span></a>` : ''}
      <div class="spacer"></div>
      <button class="tab sync" id="syncBtn" data-act="sync">${icon('cloud')}<span></span><i class="st"></i></button>`;
  },
  render(route, id) {
    useManifest(null);
    if (!assoDevice()) return viewSetup();
    if (!isAccueil()) return viewStand();
    // « produits » : ancienne adresse de l'onglet Configuration, gardée pour les favoris.
    if (route === 'rapport') return viewReport(id);
    document.title = ASSO_APP_NAME;
    ({ cartes: viewCards, synthese: viewSynthese, config: viewAssoProducts, produits: viewAssoProducts, bilan: viewBilan }[route] ?? viewStand)();
  },
  renderWalletList,
  viewWallet,
  savedCardLink,
  launchCard,
  actions: {
    assoAdd: t => { cartAdd(db.asso_products.find(p => p.id === t.dataset.id)); render(); },
    assoCartDec: t => { cartDec(t.dataset.id); render(); },
    assoPay: () => payCardSheet(),
    assoPayDirect: () => payDirectSheet(),
    assoSales: () => salesSheet(),
    assoCsv: t => isAccueil() && reportCsv(t.dataset.key),
    assoSeason: () => isAccueil() && seasonSheet(),
    assoFree: () => directPayAllowed() && freeAmountSheet(),
    assoNewCard: () => isAccueil() && newCardSheet(),
    assoTopupFlow: () => isAccueil() && topupFlow(),
    assoOpenWallet: t => isAccueil() && walletDetailSheet(t.dataset.id),
    assoEditProd: t => isAccueil() && assoProductSheet(db.asso_products.find(x => x.id === t.dataset.id)),
    assoUp: t => {
      const list = menuOf(shownMenu()), i = list.findIndex(p => p.id === t.dataset.id);
      [list[i - 1], list[i]] = [list[i], list[i - 1]];
      list.forEach((p, n) => p.order = n);
      save(); render();
    },
    assoSettings: () => isAccueil() && assoSettingsSheet(),
    assoBrand: () => isAccueil() && brandSheet(),
    assoDevice: () => deviceSheet(),
    assoPickAccueil: () => setPoste('accueil'),
    assoPickStand: t => setPoste('stand', assoStands().find(s => s.id === t.dataset.id)),
    assoEditStand: t => isAccueil() && standSheet(assoStands().find(s => s.id === t.dataset.id)),
    assoEditEvent: t => isAccueil() && eventSheet(assoEvents().find(e => e.id === t.dataset.id)),
    assoMenu: t => { ASSO.ui.menu = t.dataset.id || null; render(); },
    assoCopyMenu: t => {
      if (!isAccueil() || menuOf(shownMenu()).length) return;
      copyMenu(t.dataset.from || null, shownMenu()); render();
      toast('Carte recopiée : modifie les prix si besoin');
    },
    assoInstall: async () => {
      if (!installPrompt) return;
      installPrompt.prompt();
      await installPrompt.userChoice.catch(() => {});
      installPrompt = null; paintInstall();
    },
    assoInstallLater: () => {
      try { localStorage.setItem(INSTALL_KEY, '1'); } catch {}
      paintInstall();
    },
    assoCardRefresh: () => refreshCard(tokenOf(location.hash)),
    assoScope: t => { ASSO.ui.scope = t.dataset.scope; render(); },
    assoShowEvent: t => { ASSO.ui.scope = 'event'; ASSO.ui.event = t.dataset.id; render(); },
    assoDay: t => {
      const d = stepSoiree(shownDay(), +t.dataset.d);
      if (d) { ASSO.ui.day = d; ASSO.ui.month = null; render(); }
    },
    assoPickDay: t => { ASSO.ui.day = t.dataset.day; render(); },
    assoMonth: t => { ASSO.ui.month = shiftMonth(ASSO.ui.month ?? shownDay().slice(0, 7), +t.dataset.d); render(); },
  },
};
