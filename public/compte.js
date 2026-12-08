// Inscription en ligne et abonnement. Chargé avant le script principal, comme asso.js : ce fichier ne
// fait que déclarer, il n'appelle rien de index.html (api, auth, sheet…) avant render()/les actions.
//
// Le serveur décide (supabase/schema-abonnement.sql) : sans accès valide, il refuse les écritures et
// laisse la lecture. L'app ne fait que suivre : elle garde le dernier état connu pour marcher hors ligne
// et montre l'écran « abonnement terminé » au lieu de laisser saisir des ventes que la synchro refuserait.

const ACCESS_KEY = 'ardoise.access', REMIND_KEY = 'ardoise.access.remind';
const ACCESS_GRACE = 3 * 864e5; // même grâce que ardoise_can_write() côté serveur
const DAY_MS = 864e5;

// Tarifs validés le 7 décembre 2026. Le pass événement est déduit de la Saison prise dans l'année (à faire au branchement de Stripe). Les prix sont en centimes, comme partout dans l'app.
const PLANS = {
  caisse: [
    { id: 'caisse-mois', name: 'Mensuel', price: 900, per: 'mois', note: 'Sans engagement' },
    { id: 'caisse-an', name: 'Annuel', price: 9000, per: 'an', note: '2 mois offerts' },
  ],
  asso: [
    { id: 'asso-pass', name: 'Pass événement', price: 2500, note: '7 jours d’accès complet, déduit de la Saison prise dans l’année' },
    { id: 'asso-saison', name: 'Saison', price: 9900, per: 'an', note: 'Événements illimités' },
  ],
};

// { plan, until (ms ou null), checkedAt } — null tant que le serveur n'a jamais répondu.
function accessState() {
  try { return JSON.parse(localStorage.getItem(ACCESS_KEY)); } catch { return null; }
}

async function refreshAccess() {
  const wasBlocked = accessBlocked();
  try {
    const [row] = await api('ardoise_access?select=plan,paid_until,stripe_customer');
    if (row) localStorage.setItem(ACCESS_KEY, JSON.stringify({ plan: row.plan, until: row.paid_until ? Date.parse(row.paid_until) : null, checkedAt: Date.now(), billing: !!row.stripe_customer }));
  } catch { /* hors ligne ou base pas encore migrée : on garde le dernier état connu */ }
  if (accessBlocked() !== wasBlocked) softRender(); // fin d'accès ou paiement vu en arrière-plan : on change d'écran
}

// Pendant la synchro : à chaque ouverture de l'app, puis au plus toutes les 10 minutes, et tout de suite
// quand l'échéance connue est passée. Un changement fait sur le serveur (paiement, résiliation, accès
// modifié à la main) est ainsi vu vite, pour une petite requête de temps en temps.
let accessTriedAt = 0;
function maybeRefreshAccess() {
  const a = accessState(), now = Date.now();
  const due = a?.until && now > a.until && a.checkedAt < a.until;
  if (!due && accessTriedAt && now - accessTriedAt < 6e5) return;
  accessTriedAt = now;
  return refreshAccess();
}

// Bloqué seulement si on SAIT que c'est fini : le serveur l'a dit après l'échéance, ou l'échéance
// est dépassée de plus que la grâce (un appareil hors ligne ne sait pas qu'on a renouvelé).
function accessBlocked() {
  const a = accessState();
  if (!CONFIG.url || !session || !a || a.plan === 'offert' || a.until == null) return false;
  const now = Date.now();
  return now > a.until && (a.checkedAt > a.until || now > a.until + ACCESS_GRACE);
}

const daysLeft = a => Math.max(0, Math.ceil((a.until - Date.now()) / DAY_MS));
const plansFor = () => PLANS[session?.mode === 'asso' ? 'asso' : 'caisse'];
const planPrice = p => `${eur(p.price)}${p.per ? ' / ' + p.per : ''}`;
const planButtons = () => `<div class="plans">${plansFor().map(p => `<button type="button" class="plan" data-act="accessPlan" data-plan="${p.id}">
    <span class="grow"><b>${p.name}</b><span class="sub">${p.note}</span></span><span class="pr">${planPrice(p)}</span></button>`).join('')}</div>`;

function accessLabel() {
  const a = accessState();
  if (!a) return '';
  const until = a.until && new Date(a.until).toLocaleDateString('fr-FR', { day: 'numeric', month: 'long' });
  return {
    offert: 'Offert',
    essai: `Essai gratuit · ${a.until > Date.now() ? `${daysLeft(a)} j restants` : 'terminé'}`,
    abonnement: `Abonnement · ${a.until > Date.now() ? 'jusqu’au ' + until : 'terminé'}`,
    pass: `Pass événement · ${a.until > Date.now() ? 'jusqu’au ' + until : 'terminé'}`,
  }[a.plan] ?? '';
}

// ---------- Inscription ----------

const SIGNUP_ERRORS = {
  signup_disabled: 'Les inscriptions ne sont pas encore ouvertes.',
  user_already_exists: 'Un compte existe déjà avec cette adresse : connecte-toi.',
  email_exists: 'Un compte existe déjà avec cette adresse : connecte-toi.',
  email_address_invalid: 'Adresse e-mail invalide.',
  weak_password: 'Mot de passe trop faible : 8 caractères minimum.',
  over_email_send_rate_limit: 'Trop d’inscriptions en ce moment : réessaie dans une heure.',
  over_request_rate_limit: 'Trop d’essais : réessaie dans quelques minutes.',
};

// L'inscription en ligne ne crée que des comptes Jetonnette (associations). Les comptes caisse (Ardoise)
// se créent à la main (scripts/creer-compte.sh) : un logiciel de caisse vendu à un commerce soumis à la
// TVA doit être certifié. Le serveur impose aussi le mode asso (supabase/schema-abonnement.sql).
function viewSignup() {
  app.innerHTML = `<div class="login"><form id="fSignup"><img class="logo" src="jetonnette.svg" alt="" style="background:none"><h1>Créer le compte de ton association</h1>
    <p class="sub">Jetonnette : les tickets de buvette sur le téléphone des participants. 30 jours d’essai gratuit, sans carte bancaire.</p>
    <label class="f">E-mail<input name="email" type="email" autocomplete="email" autocapitalize="none" spellcheck="false" required></label>
    <label class="f">Mot de passe<input name="pw" type="password" autocomplete="new-password" minlength="8" required></label>
    <label class="f">Confirmer<input name="confirm" type="password" autocomplete="new-password" minlength="8" required></label>
    <p class="err" id="signupErr"></p><button class="btn primary xl">Créer mon compte</button>
    <a class="btn wide signup-alt" href="#/jetonnette">J’ai déjà un compte</a></form></div>`;
}

function viewCheckMail(email) {
  app.innerHTML = `<div class="login"><form><div class="logo">A</div><h1>Vérifie ta boîte mail</h1>
    <p class="sub">Un lien de confirmation a été envoyé à <b>${esc(email)}</b>. Ouvre-le, puis reviens ici pour te connecter.</p>
    <a class="btn primary xl" href="#/jetonnette">Se connecter</a></form></div>`;
}

async function signup(fd, say) {
  const email = fd.get('email').trim(), password = fd.get('pw');
  const err = checkNewPassword(password, fd.get('confirm'));
  if (err) return say(err);
  let r, j;
  try {
    r = await fetch(`${CONFIG.url}/auth/v1/signup`, {
      method: 'POST', headers: { apikey: CONFIG.anonKey, 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password, data: { mode: 'asso' } }),
    });
    j = await r.json();
  } catch { return say('Inscription impossible (réseau ?).'); }
  if (!r.ok) return say(SIGNUP_ERRORS[j.error_code] ?? j.msg ?? 'Inscription refusée.');
  // Confirmation par e-mail activée : pas encore de session.
  if (!j.access_token) return viewCheckMail(email);
  // Le jeton de l'inscription a été fabriqué avant que le serveur ne fixe le mode : on le renouvelle.
  await auth('refresh_token', { refresh_token: j.refresh_token });
  await startSession();
}

// ---------- Mot de passe oublié et liens reçus par e-mail ----------
// Comptes avec une adresse e-mail seulement : un identifiant (« comite-x », sans e-mail) se réinitialise à la
// main (scripts/reinitialiser-mot-de-passe.sh). Supabase envoie un lien ; suivi, il ramène ici avec les jetons
// dans l'adresse (#access_token=…&type=recovery), ou une erreur si le lien a expiré.

const RESET_ERRORS = {
  over_email_send_rate_limit: 'Trop de demandes en ce moment : réessaie dans une heure.',
  over_request_rate_limit: 'Trop de demandes : réessaie dans quelques minutes.',
  email_address_invalid: 'Adresse e-mail invalide.',
};

function viewForgot() {
  app.innerHTML = `<div class="login"><form id="fForgot"><img class="logo" src="jetonnette.svg" alt="" style="background:none"><h1>Mot de passe oublié</h1>
    <p class="sub">Indique l’adresse e-mail du compte : tu recevras un lien pour choisir un nouveau mot de passe.</p>
    <label class="f">E-mail<input name="email" type="email" autocomplete="email" autocapitalize="none" spellcheck="false" required></label>
    <p class="err" id="forgotErr" role="alert"></p><button class="btn primary xl">Recevoir le lien</button>
    <p class="sub" style="margin:16px 0 0;font-size:13px">Compte avec un identifiant sans e-mail ? Demande à la personne qui l’a créé de réinitialiser le mot de passe.</p>
    <a class="btn wide signup-alt" href="#/jetonnette">Retour à la connexion</a></form></div>`;
}

async function sendReset(fd, say) {
  const email = fd.get('email').trim();
  let r, j;
  try {
    r = await fetch(`${CONFIG.url}/auth/v1/recover?redirect_to=${encodeURIComponent(location.origin + location.pathname)}`, {
      method: 'POST', headers: { apikey: CONFIG.anonKey, 'Content-Type': 'application/json' }, body: JSON.stringify({ email }),
    });
    j = await r.json().catch(() => ({}));
  } catch { return say('Envoi impossible (réseau ?).'); }
  if (!r.ok) return say(RESET_ERRORS[j.error_code] ?? j.msg ?? 'Envoi impossible pour le moment.');
  // Même réponse qu'il existe un compte ou non : on ne révèle pas quelles adresses sont inscrites.
  app.innerHTML = `<div class="login"><form><img class="logo" src="jetonnette.svg" alt="" style="background:none"><h1>Vérifie ta boîte mail</h1>
    <p class="sub">Si un compte existe pour <b>${esc(email)}</b>, un e-mail vient de partir avec un lien pour choisir un nouveau mot de passe. Pense à regarder dans les indésirables.</p>
    <a class="btn primary xl" href="#/jetonnette">Retour à la connexion</a></form></div>`;
}

let linkError = '';
const takeLinkError = () => { const e = linkError; linkError = ''; return e; };

// Au démarrage : l'adresse vient-elle d'un lien reçu par e-mail ? Renvoie une promesse si oui, sinon null.
function authFromUrl() {
  const h = location.hash.slice(1);
  if (!/(^|&)(access_token|error_code|error)=/.test(h)) return null;
  const q = new URLSearchParams(h);
  history.replaceState(null, '', location.pathname + location.search + '#/jetonnette'); // les jetons ne restent pas dans l'adresse
  if (!q.get('access_token')) {
    linkError = q.get('error_code') === 'otp_expired' ? 'Ce lien a expiré ou a déjà servi : redemande-en un.' : 'Ce lien ne fonctionne pas : redemande-en un.';
    return null;
  }
  return (async () => {
    try {
      const r = await fetch(`${CONFIG.url}/auth/v1/user`, { headers: { apikey: CONFIG.anonKey, Authorization: 'Bearer ' + q.get('access_token') } });
      if (!r.ok) throw new Error();
      const u = await r.json();
      const recovery = q.get('type') === 'recovery';
      session = {
        access_token: q.get('access_token'), refresh_token: q.get('refresh_token'),
        expires_at: +q.get('expires_at') || Math.floor(Date.now() / 1000) + (+q.get('expires_in') || 3600),
        email: u.email, mode: u.app_metadata?.ardoise_mode === 'asso' ? 'asso' : 'caisse',
        mustChange: recovery || !!u.user_metadata?.must_change_password, ...(recovery ? { recovery: true } : {}),
      };
      localStorage.setItem(SKEY, JSON.stringify(session));
      if (!recovery) await startSession(); // inscription confirmée : directement dans l'app
    } catch { linkError = 'Ce lien ne fonctionne plus : redemande-en un.'; }
  })();
}

// ---------- Abonnement terminé ----------

function viewExpired() {
  const a = accessState(), asso = session.mode === 'asso';
  const title = { essai: 'Ton essai gratuit est terminé', pass: 'Ton pass événement est terminé' }[a.plan] ?? 'Ton abonnement est terminé';
  app.innerHTML = `<div class="login"><div class="paywall"><div class="logo">A</div><h1>${title}</h1>
    <p class="sub">Tes données sont conservées et restent à toi. Choisis une formule pour continuer à enregistrer.${asso ? ' Les participants peuvent toujours voir le solde de leur carte.' : ''}</p>
    ${planButtons()}
    <button type="button" class="btn wide" data-act="accessCheck">J’ai payé : vérifier</button>
    <button type="button" class="btn wide" data-act="accessExport">${icon('download')}Télécharger mes données</button>
    <button type="button" class="btn wide ghost-danger" data-act="accessLogout">Se déconnecter</button>
    <p class="sub acct">${esc(loginName(session.email))}</p></div></div>`;
}

function plansSheet() {
  bindActions(sheet({ title: 'Choisir une formule', body: `<p class="hint">${esc(accessLabel())}</p>${planButtons()}` }));
}

// Les clics dans une fenêtre ne passent pas par le gestionnaire général de l'app : on relie ses boutons ici.
const bindActions = root => root.querySelectorAll('[data-act]').forEach(b => {
  const fn = COMPTE.actions[b.dataset.act];
  if (fn) b.onclick = () => fn(b);
});

// Paiement : les fonctions Supabase checkout et portal (supabase/functions/) renvoient l'adresse d'une page
// Stripe ; on y part, et Stripe ramène ici (#/paiement) une fois le paiement fait.
async function billingUrl(fn, body) {
  if (DEMO) throw new Error('Pas de paiement dans la démo.');
  await freshToken();
  let r, j;
  try {
    r = await fetch(`${CONFIG.url}/functions/v1/${fn}`, {
      method: 'POST', headers: { apikey: CONFIG.anonKey, Authorization: 'Bearer ' + session.access_token, 'Content-Type': 'application/json' },
      body: JSON.stringify(body ?? {}),
    });
    j = await r.json().catch(() => ({}));
  } catch { throw new Error('Pas de réseau : réessaie dans un instant.'); }
  if (!r.ok || !j.url) throw new Error(j.error || 'Paiement indisponible pour le moment.');
  return j.url;
}

function startCheckout(planId) {
  const p = plansFor().find(x => x.id === planId);
  if (!p) return;
  const f = sheet({
    title: `${p.name} · ${planPrice(p)}`,
    body: `<p class="hint">${p.note}. Le paiement se fait sur la page sécurisée de Stripe (carte bancaire), puis tu reviens ici. Une facture est envoyée par e-mail.</p><p class="err" id="payErr" role="alert"></p>`,
    ok: 'Payer',
    onOk: () => { pay(); return false; },
  });
  const btn = f.querySelector('#okBtn');
  async function pay() {
    btn.disabled = true; btn.textContent = 'Ouverture du paiement…';
    try { location.href = await billingUrl('checkout', { plan: planId }); }
    catch (e) { f.querySelector('#payErr').textContent = e.message; btn.disabled = false; btn.textContent = 'Réessayer'; }
  }
}

async function openPortal() {
  try { location.href = await billingUrl('portal'); }
  catch (e) { toast(e.message); }
}

// Retour de Stripe : le paiement est fait, mais sa confirmation arrive au serveur en quelques secondes.
// On redemande l'accès jusqu'à ce qu'il ait changé (une minute au plus), puis on retourne à l'app.
let paidWait = null; // une seule attente à la fois, même si l'écran est redessiné entre-temps
function viewPaid() {
  app.innerHTML = `<div class="login"><div class="paywall"><img class="logo" src="jetonnette.svg" alt="" style="background:none"><h1>Merci !</h1>
    <p class="sub" id="paidMsg">Paiement reçu. Activation de ta formule…</p></div></div>`;
  paidWait ??= waitForAccess().finally(() => { paidWait = null; });
}

async function waitForAccess() {
  const before = JSON.stringify(accessState() ?? {});
  for (let i = 0; i < 24; i++) {
    await refreshAccess();
    const a = accessState();
    if (a && JSON.stringify({ ...a, checkedAt: 0 }) !== JSON.stringify({ ...JSON.parse(before), checkedAt: 0 }) && !accessBlocked()) {
      toast(`Formule activée : ${accessLabel()}`);
      location.hash = '#/';
      return;
    }
    await new Promise(r => setTimeout(r, 2500));
  }
  const msg = document.getElementById('paidMsg');
  if (msg) msg.outerHTML = `<p class="sub">Paiement reçu. La confirmation prend un peu plus de temps que prévu : elle arrivera d’elle-même, ou touche « Vérifier » dans une minute.</p>
    <button type="button" class="btn primary wide" data-act="accessCheck">Vérifier</button><a class="btn wide" href="#/" style="margin-top:8px">Continuer</a>`;
}

function exportData() {
  const blob = new Blob([JSON.stringify({ compte: session.email, exporte_le: new Date().toISOString(), donnees: db }, null, 2)], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `ardoise-${today()}.json`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

// Fin d'essai ou de pass proche : un rappel par jour, à l'ouverture, jamais en pleine saisie.
function remindAccess() {
  const a = accessState();
  if (!a || !['essai', 'pass'].includes(a.plan) || accessBlocked() || dlg.open) return;
  const left = daysLeft(a);
  if (left > 7 || localStorage.getItem(REMIND_KEY) === today()) return;
  localStorage.setItem(REMIND_KEY, today());
  bindActions(sheet({
    title: left ? `Plus que ${left} jour${left > 1 ? 's' : ''} ${a.plan === 'essai' ? 'd’essai' : 'de pass'}` : `Dernier jour ${a.plan === 'essai' ? 'd’essai' : 'de pass'}`,
    body: `<p class="hint">Ensuite, tes données sont conservées mais tu ne pourras plus enregistrer.</p>${planButtons()}`,
  }));
}

const accountRows = () => accessLabel() ? `<div class="sum"><span>Formule</span><b>${esc(accessLabel())}</b></div>` : '';
const accountButton = () => (['essai', 'pass'].includes(accessState()?.plan) && session?.mode === 'asso' ? '<button type="button" class="btn wide" data-act="accessPlans" style="margin-bottom:8px">Choisir une formule</button>' : '')
  + (accessState()?.billing ? '<button type="button" class="btn wide" data-act="accessPortal" style="margin-bottom:8px">Mes factures et mon abonnement</button>' : '');

document.head.insertAdjacentHTML('beforeend', `<style>
.signup-alt{margin-top:10px;background:none;color:var(--accent)}
.login-signup{display:block;margin-top:14px;color:var(--accent);font-weight:600;font-size:15px}
.login-legal{display:block;margin-top:18px;color:var(--text-2);font-size:12.5px}
.paywall{width:min(420px,100%);padding:32px 24px;border-radius:26px;background:var(--surface);box-shadow:var(--shadow);text-align:center}
.paywall .logo{margin:0 auto 16px;width:60px;height:60px;border-radius:18px;font-size:32px}
.paywall h1{font-size:26px}
.paywall .btn{margin-top:8px}
.paywall .acct{margin:14px 0 0;font-size:13px}
.plans{display:grid;gap:8px;margin:0 0 8px}
.plan{display:flex;align-items:center;gap:12px;width:100%;padding:14px 16px;border:2px solid var(--fill-2);border-radius:16px;background:var(--surface);color:var(--text);text-align:left}
.plan .grow{display:flex;flex-direction:column;gap:2px;min-width:0}
.plan .sub{margin:0;color:var(--text-2);font-size:13px}
.plan .pr{font-weight:700;white-space:nowrap}
.plan:active{transform:scale(.98)}
</style>`);

const COMPTE = {
  blocked: accessBlocked,
  refresh: refreshAccess,
  maybeRefresh: maybeRefreshAccess,
  remind: remindAccess,
  viewSignup,
  viewExpired,
  signup,
  viewForgot,
  sendReset,
  authFromUrl,
  takeLinkError,
  accountRows,
  accountButton,
  viewPaid,
  bindActions,
  forget: () => localStorage.removeItem(ACCESS_KEY),
  actions: {
    accessPlan: t => startCheckout(t.dataset.plan),
    accessPlans: () => plansSheet(),
    accessPortal: () => openPortal(),
    accessCheck: async () => { await refreshAccess(); if (location.hash.startsWith('#/paiement')) location.hash = '#/'; render(); if (accessBlocked()) toast('Pas encore de paiement reçu'); },
    accessExport: () => exportData(),
    accessLogout: () => logout(),
  },
};
