# Ardoise

Caisse minimaliste pour tenir l'ardoise des clients : notes datées, ouverture et fermeture de caisse, règlements partiels, ticket de caisse.

Fichiers :

- `index.html` : toute l'application (HTML, CSS, JS, sans dépendance).
- `asso.js` : le mode associatif (cartes prépayées), chargé en plus pour les comptes en mode *asso*.
- `sw.js`, `manifest.webmanifest`, `icon.png` : ouverture hors ligne et icône sur l'écran d'accueil.
- `supabase/schema.sql` : la table de synchronisation. `supabase/schema-asso.sql` : à exécuter une fois en plus, sur un projet déjà créé, pour activer le mode associatif.

## Fonctionnement

- **Caisse** : ouverte en début de soirée (fond de caisse facultatif), fermée en fin de soirée (espèces comptées facultatives). Toute saisie faite pendant l'ouverture va sur la note du jour d'ouverture, même après minuit. La fermeture produit un rapport imprimable.
- **Notes** : une note par client et par jour, chaque saisie est horodatée.
- **Règlements** : imputés aux notes les plus anciennes d'abord. Chaque note indique « Réglée le … », « Reste … » ou « À régler ».
- **Données** : gardées sur l'appareil (l'app marche sans réseau) et synchronisées avec Supabase dès que le réseau est là. Le point en haut à droite indique l'état : vert = synchronisé, orange = envoi en attente, rouge = erreur, gris = hors ligne ou mode local.

Sans configuration Supabase, l'application fonctionne en local uniquement.

## Mode associatif

Un compte est soit en mode **caisse** (l'ardoise ci-dessus), soit en mode **associatif** : cartes prépayées pour un événement (buvette, stands…), rechargées une fois et dépensées à plusieurs postes, y compris hors ligne. Le mode est fixé à la création du compte (`scripts/creer-compte.sh <identifiant> asso`), jamais choisi sur l'écran de connexion.

- **Carte** : un QR code (sur le téléphone du participant ou imprimé), scanné par la caméra du poste ; un code à 4 chiffres sert de secours à taper. Le QR contient un jeton secret aléatoire, pas le code : on ne peut pas fabriquer le QR d'une carte en devinant son numéro. *Cartes → carte → Nouveau QR* remplace un QR compromis sans toucher au solde. Le solde n'est jamais stocké : il se recalcule à partir des recharges, achats et remboursements. Deux postes qui débitent la même carte en même temps, hors réseau, ne se bloquent jamais : chaque débit est sa propre ligne, et le solde peut passer sous zéro — visible en rouge, réglé automatiquement par la prochaine recharge.
- **Hors ligne** : un poste vend toujours, même sans réseau. Un plafond (réglable dans *Produits → Réglages*, vide = illimité) borne ce qu'un poste peut laisser passer sous zéro pendant une coupure.
- **Postes** : l'Accueil crée la liste des stands (*Produits → Stands*), synchronisée entre appareils. Chaque appareil choisit son poste dans cette liste (*Changer de poste*, en haut de l'écran de vente) ; ce choix reste sur l'appareil. Un poste *Stand* ne fait qu'encaisser (écran *Vendre* seul) ; un poste *Accueil* crée et recharge les cartes, rembourse, corrige, gère les stands et les produits, et voit le bilan. Repasser un appareil en Accueil demande le mot de passe du compte (et donc du réseau).
- **Paiement** : un écran plein (✓ vert ou ✕ rouge, solde restant, vibration) confirme chaque débit ; « Annuler ce paiement » reste proposé quelques secondes. Une vente faite sans synchro récente est marquée « hors ligne ».
- **Corrections** : rien ne s'efface. *Annuler* (en deux appuis) ajoute une annulation visible dans l'historique ; le bilan ne compte pas les mouvements annulés.
- **Carte perdue** : *Cartes → carte → Carte perdue* crée une carte de remplacement (même prénom), y transfère le solde et bloque l'ancienne. Les transferts sont affichés à part dans le bilan, hors recettes.
- **Bilan** : par soirée (de 6 h à 6 h), avec l'encaissé par moyen de paiement, les espèces à compter par poste Accueil et les ventes par stand.
- **Carte du participant** : à la création, l'accueil affiche le QR ; le participant le scanne avec l'appareil photo de son téléphone, ce qui ouvre sa carte (`#/w/<jeton>`, sans compte ni réseau). Il la garde en capture d'écran ou en favori ; l'écran de connexion propose aussi « Voir ma carte » sur ce téléphone.
- **Lecture des QR** : lecteur natif du navigateur quand il existe (Android/Chrome), sinon `vendor/jsQR.js` (iPhone/iPad), chargé seulement au premier scan. `vendor/qrcode.js` dessine les QR. Les deux sont des fichiers locaux, sans CDN.
- **Non fait dans cette version** : la page du participant montre son QR mais pas son solde (il faudrait une fonction Supabase publique en lecture seule).

## En ligne

- Application : https://ardoisebar.pages.dev (Cloudflare Pages, projet `ardoisebar`).
- Publier une nouvelle version : copier `index.html`, `asso.js`, `sw.js`, `manifest.webmanifest`, `icon.png` et le dossier `vendor/` dans un dossier vide, puis `npx wrangler@4 pages deploy <dossier> --project-name ardoisebar --branch main`.
- Supabase : projet `ardoise` (`khiikjnjqtmleamgizjn`, région Paris). Inscriptions fermées. Connexion par identifiant : `caisse` correspond au compte `caisse@ardoise.local` (Authentication → Users).
- Mot de passe de la base : trousseau macOS, élément `ardoise-supabase-db`.
- Anti-pause : le Worker Cloudflare `ardoise-keepalive` (dossier `keepalive/`) interroge la base tous les 3 jours pour que le projet gratuit ne soit pas mis en pause pendant une fermeture. Publier une modification : `cd keepalive && npx wrangler@4 deploy`.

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
5. Project Settings → API : copier l'URL du projet et la clé `anon`, puis les coller dans `CONFIG` en haut de `index.html`. La clé `anon` est publique par conception : ce sont les règles RLS qui protègent les données.
6. Héberger les fichiers (voir « Publier une nouvelle version ») en HTTPS (GitHub Pages, Vercel, Netlify…). La caméra des postes ne fonctionne qu'en HTTPS (ou sur `localhost`).
7. Sur l'iPad, ouvrir l'adresse dans Safari, puis Partager → *Sur l'écran d'accueil*.

Remarque : un projet Supabase gratuit est mis en pause après 7 jours sans aucune activité. Les données restent sur la tablette pendant ce temps ; il suffit de relancer le projet depuis le tableau de bord.

## Sauvegarde

Onglet Produits → *Exporter les données* : un fichier JSON complet, réimportable.
