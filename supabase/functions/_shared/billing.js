// Paiement des formules Jetonnette avec Stripe (page de paiement hébergée par Stripe).
// JavaScript standard, sans API propre à Deno : les fonctions Supabase (checkout, portal, stripe-webhook)
// ne font que l'appeler, et les tests le font tourner sous Node.
//
// Variables d'environnement :
//   SUPABASE_URL, SUPABASE_ANON_KEY, SUPABASE_SERVICE_ROLE_KEY  (fournies par Supabase)
//   STRIPE_SECRET_KEY, STRIPE_WEBHOOK_SECRET                       (secrets, déposés par le propriétaire)
//   STRIPE_PRODUCT_PASS, STRIPE_PRODUCT_SAISON                     (identifiants prod_…, test ou réel)
//   ALLOWED_ORIGINS (facultatif)                                   adresses de l'app, séparées par des virgules

const DEFAULT_ORIGINS = ['https://ardoisebar.pages.dev', 'https://app.jetonnette.fr', 'https://ardoisebar.fr'];
const STRIPE_VERSION = '2024-06-20';
const DAY = 86400;

const json = (body, status = 200, headers = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...headers } });

// L'app appelle depuis le navigateur : on n'autorise que ses propres adresses (et le local pour les tests).
function cors(req, env) {
  const origin = req.headers.get('Origin') ?? '';
  const allowed = (env.ALLOWED_ORIGINS ? env.ALLOWED_ORIGINS.split(',').map(s => s.trim()) : DEFAULT_ORIGINS);
  const ok = allowed.includes(origin) || /^http:\/\/(localhost|127\.0\.0\.1|192\.168\.\d+\.\d+)(:\d+)?$/.test(origin);
  return ok ? { origin, headers: { 'Access-Control-Allow-Origin': origin, 'Access-Control-Allow-Headers': 'authorization, apikey, content-type', 'Access-Control-Allow-Methods': 'POST, OPTIONS', Vary: 'Origin' } } : null;
}

// Paramètres Stripe en « form-urlencoded », objets et tableaux compris (a[b][0]=c).
function form(obj, prefix = '', out = new URLSearchParams()) {
  for (const [k, v] of Object.entries(obj)) {
    if (v === undefined || v === null) continue;
    const key = prefix ? `${prefix}[${k}]` : k;
    if (typeof v === 'object') form(v, key, out); else out.append(key, String(v));
  }
  return out;
}

async function stripe(env, method, path, params) {
  const r = await fetch(`https://api.stripe.com/v1/${path}${method === 'GET' && params ? '?' + form(params) : ''}`, {
    method,
    headers: { Authorization: `Bearer ${env.STRIPE_SECRET_KEY}`, 'Stripe-Version': STRIPE_VERSION, ...(method === 'GET' ? {} : { 'Content-Type': 'application/x-www-form-urlencoded' }) },
    body: method === 'GET' ? undefined : form(params ?? {}),
  });
  const body = await r.json();
  if (!r.ok) throw new Error(`Stripe ${path} : ${body.error?.message ?? r.status}`);
  return body;
}

// Base Supabase avec la clé service_role : lit et écrit ardoise_access / ardoise_payments.
async function db(env, path, opts = {}) {
  const r = await fetch(`${env.SUPABASE_URL}/rest/v1/${path}`, {
    ...opts,
    headers: { apikey: env.SUPABASE_SERVICE_ROLE_KEY, Authorization: `Bearer ${env.SUPABASE_SERVICE_ROLE_KEY}`, 'Content-Type': 'application/json', ...opts.headers },
  });
  const text = await r.text();
  if (!r.ok) throw new Error(`Base ${path} : ${r.status} ${text}`);
  return text ? JSON.parse(text) : null;
}

// La personne connectée, d'après son jeton : seul un compte association peut payer une formule Jetonnette.
async function currentUser(req, env) {
  const auth = req.headers.get('Authorization') ?? '';
  if (!auth.startsWith('Bearer ')) return null;
  const r = await fetch(`${env.SUPABASE_URL}/auth/v1/user`, { headers: { apikey: env.SUPABASE_ANON_KEY, Authorization: auth } });
  return r.ok ? r.json() : null;
}

async function customerOf(env, user) {
  const [row] = await db(env, `ardoise_access?select=stripe_customer&user_id=eq.${user.id}`);
  if (row?.stripe_customer) return row.stripe_customer;
  const c = await stripe(env, 'POST', 'customers', { email: user.email, metadata: { user_id: user.id } });
  await db(env, `ardoise_access?user_id=eq.${user.id}`, { method: 'PATCH', body: JSON.stringify({ stripe_customer: c.id }) });
  return c.id;
}

const PLANS = { 'asso-pass': 'pass', 'asso-saison': 'saison' };

// POST { plan: 'asso-pass' | 'asso-saison' } → { url } de la page de paiement Stripe.
export async function handleCheckout(req, env) {
  const c = cors(req, env);
  if (req.method === 'OPTIONS') return new Response(null, { status: c ? 204 : 403, headers: c?.headers });
  if (!c) return json({ error: 'Origine refusée' }, 403);
  try {
    const user = await currentUser(req, env);
    if (!user) return json({ error: 'Connexion requise' }, 401, c.headers);
    if (user.app_metadata?.ardoise_mode !== 'asso') return json({ error: 'Formules réservées aux associations' }, 403, c.headers);
    const { plan } = await req.json().catch(() => ({}));
    const kind = PLANS[plan];
    if (!kind) return json({ error: 'Formule inconnue' }, 400, c.headers);
    const product = await stripe(env, 'GET', `products/${kind === 'pass' ? env.STRIPE_PRODUCT_PASS : env.STRIPE_PRODUCT_SAISON}`, { expand: ['default_price'] });
    const price = product.default_price?.id;
    if (!price) throw new Error('Produit sans prix par défaut');
    const customer = await customerOf(env, user);
    const meta = { user_id: user.id, plan: kind };
    const params = {
      customer, client_reference_id: user.id, locale: 'fr',
      line_items: [{ price, quantity: 1 }],
      success_url: `${c.origin}/#/paiement`, cancel_url: `${c.origin}/#/`,
      metadata: meta,
    };
    if (kind === 'pass') {
      Object.assign(params, { mode: 'payment', payment_intent_data: { metadata: meta }, invoice_creation: { enabled: true } });
    } else {
      // Les pass payés dans l'année et pas encore déduits viennent en remise sur la première année.
      const since = new Date(Date.now() - 365 * DAY * 1000).toISOString();
      const passes = await db(env, `ardoise_payments?select=id,amount&user_id=eq.${user.id}&kind=eq.pass&credited_by=is.null&created_at=gte.${encodeURIComponent(since)}`);
      const credit = Math.min(passes.reduce((s, p) => s + p.amount, 0), product.default_price.unit_amount ?? 0); // jamais plus que la saison
      const credits = passes.map(p => p.id).join(',');
      Object.assign(params, { mode: 'subscription', subscription_data: { metadata: { ...meta, credits } } });
      if (credit > 0) {
        const coupon = await stripe(env, 'POST', 'coupons', { amount_off: credit, currency: 'eur', duration: 'once', name: 'Pass déjà payés' });
        params.discounts = [{ coupon: coupon.id }];
      }
    }
    const session = await stripe(env, 'POST', 'checkout/sessions', params);
    return json({ url: session.url }, 200, c.headers);
  } catch (e) {
    console.error(e);
    return json({ error: 'Paiement indisponible pour le moment' }, 500, c.headers);
  }
}

// POST → { url } de l'espace client Stripe (factures, carte, résiliation).
export async function handlePortal(req, env) {
  const c = cors(req, env);
  if (req.method === 'OPTIONS') return new Response(null, { status: c ? 204 : 403, headers: c?.headers });
  if (!c) return json({ error: 'Origine refusée' }, 403);
  try {
    const user = await currentUser(req, env);
    if (!user) return json({ error: 'Connexion requise' }, 401, c.headers);
    const [row] = await db(env, `ardoise_access?select=stripe_customer&user_id=eq.${user.id}`);
    if (!row?.stripe_customer) return json({ error: 'Aucun paiement pour ce compte' }, 404, c.headers);
    const s = await stripe(env, 'POST', 'billing_portal/sessions', { customer: row.stripe_customer, return_url: `${c.origin}/#/`, locale: 'fr' });
    return json({ url: s.url }, 200, c.headers);
  } catch (e) {
    console.error(e);
    return json({ error: 'Espace client indisponible' }, 500, c.headers);
  }
}

// Signature Stripe : en-tête « t=…,v1=… », HMAC-SHA256 de « t.corps » avec le secret du webhook.
export async function verifySignature(payload, header, secret, now = Date.now() / 1000, tolerance = 300) {
  const parts = Object.fromEntries((header ?? '').split(',').map(p => p.split('=')).filter(p => p.length === 2).map(([k, v]) => [k.trim(), v]));
  const sigs = (header ?? '').split(',').filter(p => p.trim().startsWith('v1=')).map(p => p.trim().slice(3));
  const t = Number(parts.t);
  if (!t || !sigs.length || Math.abs(now - t) > tolerance) return false;
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const mac = new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(`${t}.${payload}`)));
  const hex = [...mac].map(b => b.toString(16).padStart(2, '0')).join('');
  return sigs.some(s => s.length === hex.length && [...s].reduce((d, ch, i) => d | (ch.charCodeAt(0) ^ hex.charCodeAt(i)), 0) === 0);
}

const record = (env, args) => db(env, 'rpc/ardoise_record_payment', { method: 'POST', body: JSON.stringify(args) });

// Événements Stripe utiles :
//   checkout.session.completed / async_payment_succeeded (pass payé) → +7 jours
//   invoice.paid (saison : achat ou renouvellement) → jusqu'à la fin de la période payée
// Les autres sont acquittés sans rien faire. Un événement rejoué ne prolonge rien (id du paiement unique).
export async function handleWebhook(req, env) {
  if (req.method !== 'POST') return json({ error: 'POST attendu' }, 405);
  const payload = await req.text();
  if (!(await verifySignature(payload, req.headers.get('Stripe-Signature'), env.STRIPE_WEBHOOK_SECRET))) return json({ error: 'Signature invalide' }, 400);
  const event = JSON.parse(payload), o = event.data?.object ?? {};
  try {
    // Carte : payé dès « completed ». Prélèvement SEPA : payé plus tard, à « async_payment_succeeded ».
    if (['checkout.session.completed', 'checkout.session.async_payment_succeeded'].includes(event.type) && o.mode === 'payment' && o.payment_status === 'paid' && o.metadata?.plan === 'pass') {
      await record(env, { p_id: o.id, p_user: o.metadata.user_id, p_kind: 'pass', p_amount: o.amount_total, p_customer: o.customer ?? null });
    } else if (event.type === 'invoice.paid') {
      const subId = o.subscription ?? o.parent?.subscription_details?.subscription;
      if (!subId) return json({ received: true });
      const sub = typeof subId === 'string' ? await stripe(env, 'GET', `subscriptions/${subId}`) : subId;
      const meta = sub.metadata ?? {};
      if (meta.plan !== 'saison' || !meta.user_id) return json({ received: true });
      const end = Math.max(...(o.lines?.data ?? []).map(l => l.period?.end ?? 0), sub.current_period_end ?? 0);
      await record(env, {
        p_id: o.id, p_user: meta.user_id, p_kind: 'saison', p_amount: o.amount_paid, p_until: new Date(end * 1000).toISOString(),
        p_customer: o.customer ?? null, p_credit: o.billing_reason === 'subscription_create' && meta.credits ? meta.credits.split(',') : [],
      });
    }
    return json({ received: true });
  } catch (e) {
    console.error(e);
    return json({ error: 'Traitement impossible' }, 500); // Stripe réessaiera plus tard
  }
}
