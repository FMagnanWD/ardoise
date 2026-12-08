// Crée la page de paiement Stripe d'une formule Jetonnette. Logique : ../_shared/billing.js
import { handleCheckout } from '../_shared/billing.js';
Deno.serve(req => handleCheckout(req, Deno.env.toObject()));
