# Ardoise

Caisse minimaliste pour tenir l'ardoise des clients : notes datées, ouverture et fermeture de caisse, règlements partiels, ticket de caisse.

Fichiers. Tout ce qui est publié est dans `public/`, et seulement ça ; le reste du dépôt (docs, scripts, SQL) ne part jamais en ligne.

- `public/index.html` : toute l'application (HTML, CSS, JS, sans dépendance).
- `public/asso.js` : le mode associatif (cartes prépayées, Jetonnette), chargé en plus pour les comptes en mode *asso*.
- `public/compte.js` : inscription et abonnement.
- `public/sw.js`, `public/manifest.webmanifest`, icônes : ouverture hors ligne et icône sur l'écran d'accueil.
- `public/associations/` : la page de présentation Jetonnette ; `public/robots.txt`, `sitemap.xml`, `llms.txt`, `_headers` : référencement et en-têtes Cloudflare.
- `scripts/` : outils (serveur local, création de compte, mot de passe). `supabase/schema.sql` : la table de synchronisation. `supabase/schema-asso.sql` puis `supabase/schema-asso-solde.sql` : à exécuter une fois en plus, sur un projet déjà créé, pour activer le mode associatif et le solde sur la page du participant.

## Fonctionnement

- **Caisse** : ouverte en début de soirée (fond de caisse facultatif), fermée en fin de soirée (espèces comptées facultatives). Toute saisie faite pendant l'ouverture va sur la note du jour d'ouverture, même après minuit. La fermeture produit un rapport imprimable.
- **Notes** : une note par client et par jour, chaque saisie est horodatée.
- **Règlements** : imputés aux notes les plus anciennes d'abord. Chaque note indique « Réglée le … », « Reste … » ou « À régler ».
- **Données** : gardées sur l'appareil (l'app marche sans réseau) et synchronisées avec Supabase dès que le réseau est là. Le point en haut à droite indique l'état : vert = synchronisé, orange = envoi en attente, rouge = erreur, gris = hors ligne ou mode local.

Sans configuration Supabase, l'application fonctionne en local uniquement.

## Mode associatif

Un compte est soit en mode **caisse** (l'ardoise ci-dessus), soit en mode **associatif** : cartes prépayées pour un événement (buvette, stands…), rechargées une fois et dépensées à plusieurs postes, y compris hors ligne. Le mode est fixé à la création du compte (`scripts/creer-compte.sh <identifiant> asso`), jamais choisi sur l'écran de connexion.

- **Carte** : un QR code (sur le téléphone du participant ou imprimé), scanné par la caméra du poste ; un code à 4 chiffres sert de secours à taper. Le QR contient un jeton secret aléatoire, pas le code : on ne peut pas fabriquer le QR d'une carte en devinant son numéro. *Cartes → carte → Nouveau QR* remplace un QR compromis sans toucher au solde. Le solde n'est jamais stocké : il se recalcule à partir des recharges, achats et remboursements. Deux postes qui débitent la même carte en même temps, hors réseau, ne se bloquent jamais : chaque débit est sa propre ligne, et le solde peut passer sous zéro — visible en rouge, réglé automatiquement par la prochaine recharge.
- **Hors ligne** : un poste vend toujours, même sans réseau. Un plafond (réglable dans *Configuration → Réglages*, vide = illimité) borne ce qu'un poste peut laisser passer sous zéro pendant une coupure.
- **Postes** : l'Accueil crée la liste des stands (*Configuration → Stands*), synchronisée entre appareils. Chaque appareil choisit son poste dans cette liste (*Changer de poste*, en haut de l'écran de vente) ; ce choix reste sur l'appareil. Un poste *Stand* ne fait qu'encaisser (écran *Vendre* seul) ; un poste *Accueil* crée et recharge les cartes, rembourse, corrige, gère la configuration (événements, carte, stands, réglages) et voit la synthèse et le bilan. Repasser un appareil en Accueil demande le mot de passe du compte (et donc du réseau).
- **Paiement** : un écran plein (✓ vert ou ✕ rouge, solde restant, vibration) confirme chaque débit ; « Annuler ce paiement » reste proposé quelques secondes. Une vente faite sans synchro récente est marquée « hors ligne ».
- **Corrections** : rien ne s'efface. *Annuler* (en deux appuis) ajoute une annulation visible dans l'historique ; le bilan ne compte pas les mouvements annulés.
- **Carte perdue** : *Cartes → carte → Carte perdue* crée une carte de remplacement (même prénom), y transfère le solde et bloque l'ancienne. Les transferts sont affichés à part dans le bilan, hors recettes.
- **Association** : *Configuration → Réglages → Association* donne un nom et un logo à l'association. Le logo est réduit à 160 px avant d'être enregistré. Il apparaît dans le menu de l'app, au centre des QR des cartes (le QR passe alors en correction « H », toujours lisible) et en haut de la page « Ma carte » des participants, servi par `asso_card`.
- **Événements** : *Configuration → Événements* crée un événement (Noël, loto, fête…) avec un nom et ses dates, sur un ou plusieurs jours. Chaque événement peut avoir sa propre carte, avec ses produits et ses prix, recopiable depuis la carte permanente ou un autre événement. Pendant ses dates, les stands vendent automatiquement sa carte, ou la carte permanente s'il n'en a pas. Les événements sont gardés dans les réglages du compte, à côté des stands : aucun changement de base. Leurs chiffres se lisent par leurs dates, donc corriger les dates corrige aussi les chiffres. Les cartes des participants servent à tous les événements.
- **Exporter** : un bouton *Exporter* dans la Synthèse (par soirée ou par événement) et dans le Bilan ouvre un rapport au format A4, avec le logo et le nom de l'association : résumé, encaissé par moyen de paiement, espèces à compter, ventes par stand, par jour, par produit et par heure. *Imprimer / PDF* ouvre la fenêtre d'impression du navigateur : « Enregistrer en PDF » garde le fichier, déjà nommé (« Bilan Loto de Noël 2026-12-19 »). *CSV (tableur)* télécharge une ligne par article vendu et par recharge ou remboursement (point-virgule, virgule décimale : s'ouvre tel quel dans Excel). Les mouvements annulés sont exclus, comme dans la Synthèse.
- **Encaissement sans carte** : une case dans la fiche d'un événement (loto, entrée payante…) permet aux stands d'encaisser aussi en espèces ou CB, sans carte, et d'ajouter un *Montant libre* (entrée, don…). La vente est enregistrée comme les autres (type `sale`, sans carte) : elle compte dans les ventes du stand, la synthèse et l'encaissé, jamais dans un solde. Le bilan sépare « payé par carte » et « vendu sans carte », et les espèces à compter se font alors aussi par stand. *Annuler ce paiement* marche de la même façon. Pour rembourser plus tard, le bouton *Dernières ventes* du stand liste les ventes sans carte de la soirée faites sur ce poste (pas celles des autres) : *Annuler* (en deux appuis) retire la vente des chiffres, elle reste visible barrée. Une vente par CB se rembourse en plus sur le terminal bancaire.
- **Synthèse** : *Par soirée* (calendrier du mois, soirées teintées selon les ventes) ou *Par événement* (liste des événements avec leurs ventes pour les comparer, puis le détail du choisi : stands, produits, ventes par jour, heures, encaissements).
- **Bilan** : par soirée (de 6 h à 6 h), avec l'encaissé par moyen de paiement, les espèces à compter par poste Accueil et les ventes par stand.
- **Carte du participant** : à la création, l'accueil affiche le QR ; le participant le scanne avec l'appareil photo de son téléphone, ce qui ouvre sa carte (`#/w/<jeton>`, sans compte). Il la garde en capture d'écran ou en favori ; l'écran de connexion propose aussi « Voir ma carte » sur ce téléphone. La page affiche son solde et ses derniers mouvements, lus sur le serveur par la fonction publique `asso_card` (`supabase/schema-asso-solde.sql`) : elle ne répond qu'au jeton secret du QR et ne rend que cette carte. Sans réseau, la page montre le dernier solde lu, avec son heure ; un achat fait par un stand hors ligne n'apparaît qu'après la synchro de ce stand.
- **Installer sa carte** : la page « Ma carte » propose au participant de la garder sur son écran d'accueil. Sur Android (Chrome, en HTTPS), un bouton ouvre la fenêtre d'installation ; sur iPhone, où Apple n'autorise pas de bouton, la page montre le geste (Partager → Sur l'écran d'accueil). « Plus tard » masque la proposition sur ce téléphone. L'icône installée s'appelle « <association> - Ma carte » et porte le logo de l'association : il est mis sur un carré blanc de 192 px, dessiné sur la page, rien de plus n'est stocké. Elle ouvre l'app : sans compte connecté, elle va directement à la dernière carte gardée, et « Espace association » ramène à la connexion.
- **Lecture des QR** : lecteur natif du navigateur quand il existe (Android/Chrome), sinon `public/vendor/jsQR.js` (iPhone/iPad), chargé seulement au premier scan. `public/vendor/qrcode.js` dessine les QR. Les deux sont des fichiers locaux, sans CDN.

## En ligne

- Application : https://ardoisebar.pages.dev (Cloudflare Pages, projet `ardoisebar`).
- Publier une nouvelle version, depuis la racine du dépôt : `npx wrangler@4 pages deploy public --project-name ardoisebar --branch main` (le dossier `public/` tel quel, plus `functions/` que wrangler prend automatiquement).
- Domaines prévus (`functions/_middleware.js`, et `HOST_MODE` dans `public/index.html`), sans effet tant qu'ils ne sont pas branchés :
  - `jetonnette.fr` : la vitrine Jetonnette à la racine ; ses adresses `ardoisebar.pages.dev` sont réécrites à la volée ; `/associations/…` y redirige.
  - `app.jetonnette.fr` : l'app en Jetonnette (connexion, icône, « Association » coché à l'inscription), non indexée.
  - `ardoisebar.fr` : l'app en Ardoise (« Caisse » coché à l'inscription).
  - Brancher : acheter les domaines, puis Cloudflare Pages → projet `ardoisebar` → Custom domains → ajouter `jetonnette.fr`, `www.jetonnette.fr`, `app.jetonnette.fr`, `ardoisebar.fr`, `www.ardoisebar.fr`. Une fois `jetonnette.fr` en ligne : passer `VITRINE_EN_LIGNE` à `true` dans `functions/_middleware.js`, et déclarer `jetonnette.fr` dans Google Search Console.
  - Changer d'adresse oblige à se reconnecter une fois (les données de connexion sont rangées par adresse). Les cartes déjà distribuées gardent leur QR en `ardoisebar.pages.dev`, qui continue de marcher.
- Supabase : projet `ardoise` (`khiikjnjqtmleamgizjn`, région Paris). Inscriptions fermées. Connexion par identifiant : `caisse` correspond au compte `caisse@ardoise.local` (Authentication → Users).
- Mot de passe de la base : trousseau macOS, élément `ardoise-supabase-db`.
- Anti-pause : le Worker Cloudflare `ardoise-keepalive` (dossier `keepalive/`) interroge la base tous les 3 jours pour que le projet gratuit ne soit pas mis en pause pendant une fermeture. Publier une modification : `cd keepalive && npx wrangler@4 deploy`.

## Inscription et abonnement (branche `paywall-inscription`, pas encore en ligne)

- **Bilan de saison** (pour l'assemblée générale) : bouton « Bilan de saison » sur le Bilan et la Synthèse, poste Accueil seulement. Périodes proposées : saison de septembre à août, année civile, ou dates libres (`#/rapport/saison:<du>:<au>`). Le document (PDF par l'impression, ou CSV) reprend le résumé, puis le détail par événement, les cartes (utilisées, nouvelles, soldes détenus à la fin de la période) et la comparaison avec la même période un an plus tôt.
- **Démo** (`public/demo.js`, adresse `/#/demo`, boutons « Voir la démo » sur la vitrine et la connexion Jetonnette) : une association fictive déjà remplie (18 cartes, 3 stands, une fête en cours et un loto passé), sur l'onglet seulement. Tout ce que l'app range sur l'appareil part dans `sessionStorage` (préfixe `demo:`) : les vraies données ne sont ni lues ni écrites, et aucun appel ne part vers Supabase (`DEMO` dans `api()`, `syncNow()`, `fetchCard()`, `checkPassword()`). « Quitter » efface tout. Le QR d'une carte de démo ne s'ouvre pas sur un autre téléphone (rien n'est sur le serveur).
- **Deux connexions** : `/` reste celle d'Ardoise (la caisse), inchangée, avec un lien « Tu es une association ? » ; `/#/jetonnette` est celle de Jetonnette (à la racine sur `app.jetonnette.fr`). La vitrine, l'inscription, les cartes des participants, l'app Jetonnette installée et la déconnexion d'un compte association y mènent.
- **Inscription** : seulement pour Jetonnette (associations). « Créer un compte » sur l'écran de connexion (absent sur `ardoisebar.fr`), puis e-mail et mot de passe ; aucun choix d'outil. Le serveur impose le mode asso à toute inscription en ligne (`supabase/schema-abonnement.sql`) et démarre un **essai de 30 jours**. Les comptes caisse (Ardoise) se créent à la main avec `scripts/creer-compte.sh` : un logiciel de caisse vendu à un commerce soumis à la TVA doit être certifié (NF525 ou équivalent), à valider avec un expert-comptable avant de vendre Ardoise.
- **Accès** : table `ardoise_access` (une ligne par compte : `essai`, `abonnement`, `pass` ou `offert`, et `paid_until`). Seul le serveur l'écrit. Les comptes créés avant, ou par `scripts/creer-compte.sh`, sont **offerts**.
- **Sans accès valide** : le serveur refuse les écritures (3 jours de grâce après l'échéance, pour la synchro d'une soirée faite hors ligne) et autorise toujours la lecture. L'app affiche « Ton essai est terminé » avec les formules, « Télécharger mes données » (JSON) et la déconnexion. La page « Ma carte » des participants reste ouverte.
- **Hors ligne** : l'app garde le dernier état connu. Elle ne bloque que si le serveur a confirmé la fin, ou si l'échéance est dépassée de plus de 3 jours.
- **Rappel** : une fenêtre par jour, à l'ouverture, dans les 7 derniers jours d'essai ou de pass.
- **Tarifs** (constante `PLANS` dans `public/compte.js`) : Caisse 9 €/mois ou 90 €/an (proposés) ; Jetonnette, validés le 7 décembre 2026 : pass événement 25 € (7 jours) ou saison 99 €/an. Le pass payé dans l'année est déduit de la saison : à faire au branchement de Stripe (coupon ou montant au prorata).
- **Pas encore fait** : paiement Stripe (les boutons de formule affichent « bientôt disponible »), e-mails (confirmation, mot de passe oublié), ouverture des inscriptions dans Supabase.
- **Mot de passe oublié** (comptes avec e-mail) : lien sur la connexion Jetonnette (`#/mot-de-passe`). Supabase envoie un lien ; suivi, il ramène dans l'app (`#access_token=…&type=recovery`), qui demande le nouveau mot de passe. Le lien de confirmation d'inscription connecte directement. Un lien expiré renvoie à la connexion avec un message. Les comptes à identifiant (sans e-mail) se réinitialisent toujours avec `scripts/reinitialiser-mot-de-passe.sh`.
- **Réglages Supabase pour les e-mails** (Authentication) :
  - URL Configuration : Site URL `https://app.jetonnette.fr` ; Redirect URLs : `https://app.jetonnette.fr/**`, `https://ardoisebar.pages.dev/**` (et `http://192.168.1.33:8743/**` pour tester en local).
  - Emails → SMTP Settings : un service d'envoi (Brevo, Resend…). Sans lui, Supabase n'envoie qu'aux membres de l'équipe du projet, et très peu par heure.
  - Emails → Templates : coller `supabase/emails/confirmation.html` (« Confirm signup ») et `supabase/emails/reinitialisation.html` (« Reset password ») ; l'objet est indiqué en tête de chaque fichier.
- **Mentions légales** : `public/associations/mentions-legales.html` (lien en pied de vitrine et sur la connexion Jetonnette). **À compléter avant publication** : les passages surlignés (`class="todo"`), soit adresse, e-mail, téléphone, SIREN, TVA et date. Vérifier qu'il n'en reste aucun : `grep -c 'class="todo"' public/associations/mentions-legales.html` doit répondre 0.
- **Paiement Stripe** (`supabase/functions/` : `checkout`, `portal`, `stripe-webhook`, logique commune dans `_shared/billing.js`) : page de paiement hébergée par Stripe, puis retour sur `#/paiement` où l'app attend la confirmation. Pass : paiement unique, +7 jours, facture envoyée. Saison : abonnement annuel, les pass payés dans l'année et pas encore déduits sont remis en réduction sur la première année (plafonnée au prix de la saison). « Mes factures et mon abonnement » ouvre l'espace client Stripe. Chaque paiement est inscrit une seule fois (`ardoise_payments`), même si Stripe renvoie l'événement.
- **Mettre le paiement en service** (mode test d'abord) :
  1. Produits Stripe (test) : pass `prod_Vlt36mt8lXpVta`, saison `prod_Vlt374PA0ljLc6`. Chacun doit avoir un prix par défaut (25 € unique ; 99 € par an).
  2. Exécuter `supabase/schema-abonnement.sql` (table des paiements comprise).
  3. Déployer : `npx supabase functions deploy checkout portal --project-ref khiikjnjqtmleamgizjn` puis `npx supabase functions deploy stripe-webhook --no-verify-jwt --project-ref khiikjnjqtmleamgizjn`.
  4. Stripe → Développeurs → Webhooks → ajouter `https://khiikjnjqtmleamgizjn.supabase.co/functions/v1/stripe-webhook`, événements `checkout.session.completed`, `checkout.session.async_payment_succeeded`, `invoice.paid`.
  5. Secrets, tapés par le propriétaire (jamais dans le dépôt ni dans une conversation) : `npx supabase secrets set --project-ref khiikjnjqtmleamgizjn STRIPE_SECRET_KEY=sk_test_… STRIPE_WEBHOOK_SECRET=whsec_… STRIPE_PRODUCT_PASS=prod_Vlt36mt8lXpVta STRIPE_PRODUCT_SAISON=prod_Vlt374PA0ljLc6`.
  6. Passage en réel : refaire les produits et le webhook en mode réel, et remplacer les quatre valeurs.
- **Mise en place côté serveur** : exécuter `supabase/schema-abonnement.sql` dans le SQL Editor, puis ouvrir les inscriptions (Authentication → Sign In / Providers → Allow new users to sign up).

## Page de présentation pour les associations (Jetonnette)

- Le mode associatif s'appelle **Jetonnette** : nom de la page, titre de l'app pour une asso connectée (`ASSO_APP_NAME` dans `public/asso.js`), nom de l'icône installée par l'équipe. La connexion et la caisse restent Ardoise. Icône : `public/jetonnette.svg` (ticket jaune avec jeton et QR), déclinée en `jetonnette-192.png` et `jetonnette-512.png` pour l'app installée. Domaines `jetonnette.fr` et `jetonnette.com` libres au 7 décembre 2026, marque à vérifier à l'INPI.

- `public/associations/index.html` : page publique servie sur `/associations/` (HTML statique, police Archivo hébergée dans `public/associations/fonts/`, licence OFL à côté). Le bouton « Essayer » mène à l'inscription (`/#/inscription`) et la page annonce les tarifs : à publier seulement quand l'inscription est ouverte en prod et le paiement branché, jamais avant (Google et les agents IA reprendraient des prix impossibles à payer).
- Référencement : titre, description, URL canonique, Open Graph (`associations/og.png`, 1200 × 630), données structurées JSON-LD (application, tarifs, questions fréquentes). Les questions du JSON-LD doivent rester identiques aux questions affichées.
- Agents IA : `robots.txt` les autorise, `llms.txt` résume l'offre, `associations/index.md` est la version texte de la page.
- Toutes les URL absolues visent `https://ardoisebar.pages.dev`. Avec un nom de domaine, les remplacer dans `public/associations/index.html`, `public/associations/index.md`, `public/llms.txt`, `public/robots.txt` et `sitemap.xml`.
- Après publication : déclarer le site et le sitemap dans Google Search Console.

## Mot de passe du compte

Il n'y a pas d'adresse e-mail, donc pas de « mot de passe oublié » automatique.

- La personne qui utilise la caisse change son mot de passe dans l'app : point de synchronisation (en bas du rail) → *Changer le mot de passe*.
- Pour remettre la caisse à quelqu'un, ou s'il a oublié son mot de passe : `scripts/reinitialiser-mot-de-passe.sh [identifiant]`. Le script affiche un mot de passe provisoire ; à la connexion suivante, l'app oblige à en choisir un nouveau, que l'installateur ne connaît pas.
- Avant de remettre la caisse, se déconnecter de ses propres appareils : un appareil déjà connecté verrait lui aussi l'écran « Choisis ton mot de passe » (au plus tard une heure après la réinitialisation).

## Mise en ligne (nouvelle installation)

1. Créer un projet sur supabase.com (offre gratuite).
2. SQL Editor : exécuter `supabase/schema.sql` (contient déjà les kinds du mode associatif ; `supabase/schema-asso.sql` ne sert que pour un projet antérieur à ce mode, comme `ardoise` en production).
3. Authentication → Users → *Add user* : créer le compte (e-mail + mot de passe), ou `scripts/creer-compte.sh <identifiant> [caisse|asso]` pour fixer le mode en même temps.
4. Authentication → Sign In / Providers : désactiver *Allow new users to sign up*.
5. Project Settings → API : copier l'URL du projet et la clé `anon`, puis les coller dans `CONFIG` en haut de `public/index.html`. La clé `anon` est publique par conception : ce sont les règles RLS qui protègent les données.
6. Héberger les fichiers (voir « Publier une nouvelle version ») en HTTPS (GitHub Pages, Vercel, Netlify…). La caméra des postes ne fonctionne qu'en HTTPS (ou sur `localhost`).
7. Sur l'iPad, ouvrir l'adresse dans Safari, puis Partager → *Sur l'écran d'accueil*.

Remarque : un projet Supabase gratuit est mis en pause après 7 jours sans aucune activité. Les données restent sur la tablette pendant ce temps ; il suffit de relancer le projet depuis le tableau de bord.

## Sauvegarde

Onglet Produits → *Exporter les données* : un fichier JSON complet, réimportable.
