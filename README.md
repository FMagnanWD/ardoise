# Ardoise

Caisse minimaliste pour tenir l'ardoise des clients : notes datées, ouverture et fermeture de caisse, règlements partiels, ticket de caisse.

Fichiers :

- `index.html` : toute l'application (HTML, CSS, JS, sans dépendance).
- `asso.js` : le mode associatif (cartes prépayées), chargé en plus pour les comptes en mode *asso*.
- `sw.js`, `manifest.webmanifest`, `icon.png`, `icon-192.png` : ouverture hors ligne et icône sur l'écran d'accueil.
- `supabase/schema.sql` : la table de synchronisation. `supabase/schema-asso.sql` puis `supabase/schema-asso-solde.sql` : à exécuter une fois en plus, sur un projet déjà créé, pour activer le mode associatif et le solde sur la page du participant.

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
- **Lecture des QR** : lecteur natif du navigateur quand il existe (Android/Chrome), sinon `vendor/jsQR.js` (iPhone/iPad), chargé seulement au premier scan. `vendor/qrcode.js` dessine les QR. Les deux sont des fichiers locaux, sans CDN.

## En ligne

- Application : https://ardoisebar.pages.dev (Cloudflare Pages, projet `ardoisebar`).
- Publier une nouvelle version : copier `index.html`, `asso.js`, `sw.js`, `manifest.webmanifest`, `icon.png`, `icon-192.png` et le dossier `vendor/` dans un dossier vide, puis `npx wrangler@4 pages deploy <dossier> --project-name ardoisebar --branch main`.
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
