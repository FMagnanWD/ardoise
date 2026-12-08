// Reçoit les confirmations de paiement de Stripe (signature vérifiée). Logique : ../_shared/billing.js
// Déployée sans vérification du jeton Supabase (--no-verify-jwt) : c'est Stripe qui appelle, pas l'app.
import { handleWebhook } from '../_shared/billing.js';
Deno.serve(req => handleWebhook(req, Deno.env.toObject()));
