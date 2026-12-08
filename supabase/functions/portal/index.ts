// Ouvre l'espace client Stripe (factures, carte, résiliation). Logique : ../_shared/billing.js
import { handlePortal } from '../_shared/billing.js';
Deno.serve(req => handlePortal(req, Deno.env.toObject()));
