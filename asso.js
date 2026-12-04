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

function assoSettings() {
  return { id: 'settings', offlineCap: null, refundAllowed: true, stands: [], ...db.asso_settings[0] };
}
function saveAssoSettings(patch) {
  db.asso_settings = [{ ...assoSettings(), ...patch }];
  save();
}

const assoProducts = () => [...db.asso_products].sort((a, b) => (a.order ?? 0) - (b.order ?? 0));

// ---------- Cœur pur : mouvements, solde, autorisation ----------
// Un mouvement est de type 'topup' (recharge), 'spend' (achat), 'refund' (remboursement)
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

const qrSvg = text => {
  const q = qrcode(0, 'M');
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
  try { await auth('password', { email: session.email, password }); return true; }
  catch (e) { return e.auth ? false : null; }
}

const standChoices = (current) => assoStands().map(s => `<button type="button" class="poste ${current === s.id ? 'on' : ''}" data-act="assoPickStand" data-id="${s.id}"><b>${esc(s.name)}</b><span>Stand : encaisse les consommations</span></button>`).join('');

// Premier lancement sur cet appareil : juste après la connexion, donc sans redemander le mot de passe.
function viewSetup() {
  const stands = assoStands();
  app.innerHTML = `<div class="login"><form><div class="logo">A</div><h1>Ce poste</h1>
    <p class="sub">Choisis ce que fait cet appareil pendant l’événement. Ce choix reste sur cet appareil.</p>
    <div class="postes">
      <button type="button" class="poste" data-act="assoPickAccueil"><b>Accueil</b><span>Crée et recharge les cartes, gère les stands, les produits et le bilan</span></button>
      ${standChoices(null)}
    </div>
    ${stands.length ? '' : '<p class="hint" style="margin:14px 0 0">Aucun stand pour l’instant : configure d’abord un appareil en Accueil, puis crée les stands dans l’onglet Produits.</p>'}
  </form></div>`;
}

function deviceSheet() {
  const d = assoDevice();
  const f = sheet({
    title: 'Changer de poste',
    body: `<p class="hint">Poste actuel : <b>${esc(posteName())}</b>. Les ventes déjà faites gardent leur poste d’origine.</p>
      <div class="postes">${standChoices(d.role === 'stand' ? d.standId : null)}</div>
      ${assoStands().length ? '' : '<p class="hint">Aucun stand créé. L’Accueil les ajoute dans l’onglet Produits.</p>'}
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
  app.innerHTML = `<div class="page asso-stand"><div class="page-head"><h1>${esc(posteName())}</h1>
      <button class="btn sm" data-act="assoDevice">${icon('register')}Changer de poste</button></div>
    ${d.role === 'accueil' ? accueilButtons() : ''}
    <div class="tiles">${assoProducts().map(p => `<button class="tile" data-act="assoAdd" data-id="${p.id}" style="--h:${hueFor(p)}"><span class="emo">${emojiFor(p)}</span><span class="nm">${esc(p.name)}</span><span class="pr">${eur(p.price)}</span>${counts[p.id] ? `<b class="cnt">${counts[p.id]}</b>` : ''}</button>`).join('')
      || `<p class="hint">Aucun produit. ${d.role === 'accueil' ? 'Ajoute-en dans l’onglet Produits.' : 'Demande à l’Accueil d’en ajouter.'}</p>`}</div>
    ${ASSO.cart.length ? `<div class="t-foot asso-cart">
        <div class="chips">${ASSO.cart.map(l => `<button type="button" class="chip-btn" data-act="assoCartDec" data-id="${l.productId}" aria-label="Retirer un ${esc(l.label)}">${icon('minus')}${l.qty > 1 ? l.qty + '× ' : ''}${esc(l.label)}</button>`).join('')}</div>
        <div class="sum big"><span>Total</span><b>${eur(cartTotal())}</b></div>
        <button class="btn primary xl" data-act="assoPay">${icon('coin')}Payer par carte</button>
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

function viewAssoProducts() {
  app.innerHTML = `<div class="page"><div class="page-head"><h1>Produits</h1><button class="btn primary" data-act="assoEditProd">${icon('plus')}Nouveau</button></div>
    <div class="group">${assoProducts().map((p, i) => `<div class="prow"><button class="main" data-act="assoEditProd" data-id="${p.id}"><span class="emo-sq" style="--h:${hueFor(p)}">${emojiFor(p)}</span>
      <span class="grow"><span class="nm">${esc(p.name)}</span><span class="sub">${eur(p.price)}</span></span>${icon('chev')}</button>
      <button class="iconbtn" data-act="assoUp" data-id="${p.id}" ${i ? '' : 'disabled'} aria-label="Monter">${icon('up')}</button></div>`).join('') || '<p class="hint" style="padding:8px 16px">Aucun produit.</p>'}</div>
    <p class="hint">L’ordre ici est celui des tuiles du poste de vente.</p>
    <div class="section-head"><h2>Stands</h2><button class="btn sm" data-act="assoEditStand">${icon('plus')}Ajouter</button></div>
    <div class="group">${assoStands().map(st => `<button class="setrow" data-act="assoEditStand" data-id="${st.id}">${icon('register')}<span class="grow">${esc(st.name)}</span>${icon('chev')}</button>`).join('')
      || '<p class="hint" style="padding:8px 16px">Aucun stand. Ajoute les stands de l’événement (Buvette, Crêpes…) : chaque appareil choisira le sien.</p>'}</div>
    <div class="section-head"><h2>Réglages</h2></div>
    <div class="group">
      <button class="setrow" data-act="assoSettings">${icon('coin')}<span class="grow">Plafond hors ligne et remboursement<span class="sub">${assoSettings().offlineCap != null ? 'Plafond ' + eur(assoSettings().offlineCap) : 'Sans plafond'} · remboursement ${assoSettings().refundAllowed ? 'autorisé' : 'désactivé'}</span></span>${icon('chev')}</button>
      <button class="setrow" data-act="assoDevice">${icon('register')}<span class="grow">Ce poste<span class="sub">${esc(posteName())} · Accueil</span></span>${icon('chev')}</button>
    </div>
  </div>`;
}

function localDay(ms) { const d = new Date(ms); d.setMinutes(d.getMinutes() - d.getTimezoneOffset()); return d.toISOString().slice(0, 10); }
const shiftDay = (d, n) => { const t = new Date(d + 'T12:00'); t.setDate(t.getDate() + n); return t.toISOString().slice(0, 10); };
// Une soirée va de 6 h à 6 h : une buvette de 20 h à 2 h reste sur une seule date.
const soiree = ms => localDay(ms - 6 * 3600e3);

const spendTotal = m => sum(m.lines, l => l.price * l.qty);

// Chiffres d'une soirée, tous dérivés du journal. Les mouvements annulés ne comptent pas, et les
// transferts de cartes perdues ne sont ni des recettes ni des remboursements : ils sont à part.
function bilan(day) {
  const voided = new Set(db.asso_moves.filter(m => m.type === 'void').map(m => m.target));
  const moves = db.asso_moves.filter(m => m.type !== 'void' && !voided.has(m.id) && soiree(m.at) === day);
  const topups = moves.filter(m => m.type === 'topup' && m.method !== TRANSFER);
  const refunds = moves.filter(m => m.type === 'refund' && m.method !== TRANSFER);
  const spends = moves.filter(m => m.type === 'spend');
  const money = [...topups, ...refunds];
  const net = list => sum(list.filter(m => m.type === 'topup'), m => m.amount) - sum(list.filter(m => m.type === 'refund'), m => m.amount);
  const cash = money.filter(m => m.method === 'Espèces');
  return {
    topped: sum(topups, m => m.amount),
    refunded: sum(refunds, m => m.amount),
    spent: sum(spends, spendTotal),
    byMethod: [...new Set(money.map(m => m.method))].map(method => ({ method, net: net(money.filter(m => m.method === method)) })),
    cashByPoste: [...new Set(cash.map(m => m.standId))].map(poste => ({ poste, net: net(cash.filter(m => m.standId === poste)) })),
    salesByPoste: [...new Set(spends.map(m => m.standId))].map(poste => ({ poste, total: sum(spends.filter(m => m.standId === poste), spendTotal) })),
    transferred: sum(moves.filter(m => m.type === 'topup' && m.method === TRANSFER), m => m.amount),
    voidedCount: db.asso_moves.filter(m => m.type === 'void' && soiree(m.at) === day).length,
    offlineCount: spends.filter(m => m.offline).length,
  };
}

const bilanRows = rows => `<div class="group">${rows.map(([label, value, cls = '']) => `<div class="prow"><span class="grow nm">${label}</span><b class="${cls}">${value}</b></div>`).join('')}</div>`;

function viewBilan() {
  const day = ASSO.ui.day ?? soiree(Date.now());
  const b = bilan(day);
  const held = sum(liveWallets(), w => Math.max(0, walletBalance(w.id)));
  const negatives = db.asso_wallets.map(w => ({ w, balance: walletBalance(w.id) })).filter(x => x.balance < 0).sort((a, c) => a.balance - c.balance);
  const signed = c => (c < 0 ? '−' : '') + eur(Math.abs(c));
  app.innerHTML = `<div class="page"><div class="page-head"><h1>Bilan</h1>
    <div class="monthnav"><button class="iconbtn" data-act="assoDay" data-d="-1" aria-label="Soirée précédente">${icon('back')}</button><span>Soirée du ${dayLabel(day).toLowerCase()}</span><button class="iconbtn" data-act="assoDay" data-d="1" aria-label="Soirée suivante">${icon('chev')}</button></div></div>
    <div class="kpis"><div class="kpi"><span>Rechargé</span><b>${eur(b.topped)}</b></div>
      <div class="kpi"><span>Dépensé aux stands</span><b>${eur(b.spent)}</b></div>
      <div class="kpi"><span>Remboursé</span><b>${eur(b.refunded)}</b></div></div>
    <div class="section-head"><h2>Encaissé par moyen de paiement</h2></div>
    ${b.byMethod.length ? bilanRows([...b.byMethod.map(r => [esc(r.method), signed(r.net)]), ['<b>Total encaissé</b>', signed(b.topped - b.refunded)]]) : '<p class="hint">Aucune recharge cette soirée.</p>'}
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

// ---------- Fenêtres (sheets) ----------

const svgIcon = (d, cls = '') => `<svg class="i ${cls}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${d}</svg>`;
const ICON_CHECK = '<path d="M20 6 9 17l-5-5"/>';
const ICON_CROSS = '<path d="M18 6 6 18M6 6l12 12"/>';
const ICON_UNDO = '<path d="M9 14 4 9l5-5"/><path d="M4 9h10.5a5.5 5.5 0 0 1 0 11H11"/>';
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
    body: `<div class="qr">${qrSvg(cardUrl(w))}</div>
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
      const target = p ?? { id: uid(), order: db.asso_products.length };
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

function viewWallet(token, code) {
  token = tokenOf(token || '');
  if (!token) { location.hash = '#/'; return; }
  code = /^\d{4}$/.test(code || '') ? code : savedCards().find(c => c.token === token)?.code ?? null;
  rememberCard(token, code);
  const others = savedCards().filter(c => c.token !== token);
  app.innerHTML = `<div class="login"><form><div class="logo">A</div><h1>Ma carte</h1>
    <div class="qr">${qrSvg(`${location.origin}${location.pathname}#/w/${token}${code ? '/' + code : ''}`)}</div>
    ${code ? `<p class="asso-code">${code}</p>` : ''}
    <p class="sub" style="margin-bottom:0">Montre ce QR au stand pour payer${code ? ', ou donne ce code' : ''}. Garde cette page : capture d’écran ou favori.</p>
    ${others.length ? `<p class="sub" style="margin:16px 0 0">Autres cartes sur ce téléphone : ${others.map(c => `<a href="#/w/${c.token}${c.code ? '/' + c.code : ''}">${c.code ?? 'carte'}</a>`).join(' · ')}</p>` : ''}
  </form></div>`;
}

const savedCardLink = () => {
  const cards = savedCards();
  if (!cards.length) return '';
  const c = cards[0];
  return `<a class="btn wide asso-mycard" href="#/w/${c.token}${c.code ? '/' + c.code : ''}">Je suis participant : voir ma carte</a>`;
};

document.head.insertAdjacentHTML('beforeend', `<style>
.scanbox{margin-bottom:12px}
.scanbox video{display:block;width:100%;aspect-ratio:4/3;object-fit:cover;border-radius:16px;background:#000}
.qr{display:grid;place-items:center;margin:8px 0 4px}
.qr svg{width:min(72vw,300px);height:auto;border-radius:12px}
.asso-code{margin:4px 0 8px;text-align:center;font-size:34px;font-weight:700;letter-spacing:.12em;font-variant-numeric:tabular-nums}
.asso-mycard{margin-top:16px}
.asso-cta{display:flex;flex-wrap:wrap;gap:10px;margin:0 0 18px}
.asso-cta .btn{flex:1 1 200px;min-height:52px;font-size:17px}
.empty-card .asso-cta{justify-content:center}
.asso-cart .chips{grid-column:1/-1;grid-row:1;margin-bottom:6px}
.asso-cart .sum{grid-column:1;grid-row:2}
.asso-cart .btn.xl{grid-column:2;grid-row:2}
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
  // Un poste « stand » ne fait qu'encaisser : un seul onglet, pas de cartes, produits ni bilan.
  get TABS() { return isAccueil() ? ['', 'cartes', 'produits', 'bilan'] : ['']; },
  railKey: () => 'asso-' + (assoDevice()?.role ?? 'setup'),
  ui: { q: '', day: null },
  cart: loadCart(),
  rail() {
    const all = isAccueil();
    return `<div class="logo">A</div>
      <a class="tab" href="#/" data-r="">${icon('register')}<span>Vendre</span></a>
      ${all ? `<a class="tab" href="#/cartes" data-r="cartes">${icon('users')}<span>Cartes</span></a>
      <a class="tab" href="#/produits" data-r="produits">${icon('box')}<span>Produits</span></a>
      <a class="tab" href="#/bilan" data-r="bilan">${icon('receipt')}<span>Bilan</span></a>` : ''}
      <div class="spacer"></div>
      <button class="tab sync" id="syncBtn" data-act="sync">${icon('cloud')}<span></span><i class="st"></i></button>`;
  },
  render(route) {
    if (!assoDevice()) return viewSetup();
    if (!isAccueil()) return viewStand();
    ({ cartes: viewCards, produits: viewAssoProducts, bilan: viewBilan }[route] ?? viewStand)();
  },
  renderWalletList,
  viewWallet,
  savedCardLink,
  actions: {
    assoAdd: t => { cartAdd(assoProducts().find(p => p.id === t.dataset.id)); render(); },
    assoCartDec: t => { cartDec(t.dataset.id); render(); },
    assoPay: () => payCardSheet(),
    assoNewCard: () => isAccueil() && newCardSheet(),
    assoTopupFlow: () => isAccueil() && topupFlow(),
    assoOpenWallet: t => isAccueil() && walletDetailSheet(t.dataset.id),
    assoEditProd: t => isAccueil() && assoProductSheet(db.asso_products.find(x => x.id === t.dataset.id)),
    assoUp: t => {
      const list = assoProducts(), i = list.findIndex(p => p.id === t.dataset.id);
      [list[i - 1], list[i]] = [list[i], list[i - 1]];
      list.forEach((p, n) => p.order = n);
      save(); render();
    },
    assoSettings: () => isAccueil() && assoSettingsSheet(),
    assoDevice: () => deviceSheet(),
    assoPickAccueil: () => setPoste('accueil'),
    assoPickStand: t => setPoste('stand', assoStands().find(s => s.id === t.dataset.id)),
    assoEditStand: t => isAccueil() && standSheet(assoStands().find(s => s.id === t.dataset.id)),
    assoDay: t => { ASSO.ui.day = shiftDay(ASSO.ui.day ?? soiree(Date.now()), +t.dataset.d); render(); },
  },
};
