# Ardoise

Caisse minimaliste pour tenir l'ardoise des clients : notes datées, ouverture et fermeture de caisse, règlements partiels, ticket de caisse.

Fichiers :

- `index.html` : toute l'application (HTML, CSS, JS, sans dépendance).
- `sw.js`, `manifest.webmanifest`, `icon.png` : ouverture hors ligne et icône sur l'écran d'accueil.
- `supabase/schema.sql` : la table de synchronisation.

## Fonctionnement

- **Caisse** : ouverte en début de soirée (fond de caisse facultatif), fermée en fin de soirée (espèces comptées facultatives). Toute saisie faite pendant l'ouverture va sur la note du jour d'ouverture, même après minuit. La fermeture produit un rapport imprimable.
- **Notes** : une note par client et par jour, chaque saisie est horodatée.
- **Règlements** : imputés aux notes les plus anciennes d'abord. Chaque note indique « Réglée le … », « Reste … » ou « À régler ».
- **Données** : gardées sur l'appareil (l'app marche sans réseau) et synchronisées avec Supabase dès que le réseau est là. Le point en haut à droite indique l'état : vert = synchronisé, orange = envoi en attente, rouge = erreur, gris = hors ligne ou mode local.

Sans configuration Supabase, l'application fonctionne en local uniquement.

## En ligne

- Application : https://ardoisebar.pages.dev (Cloudflare Pages, projet `ardoisebar`).
- Publier une nouvelle version : copier `index.html`, `sw.js`, `manifest.webmanifest` et `icon.png` dans un dossier vide, puis `npx wrangler@4 pages deploy <dossier> --project-name ardoisebar --branch main`.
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
2. SQL Editor : exécuter `supabase/schema.sql`.
3. Authentication → Users → *Add user* : créer le compte (e-mail + mot de passe).
4. Authentication → Sign In / Providers : désactiver *Allow new users to sign up*.
5. Project Settings → API : copier l'URL du projet et la clé `anon`, puis les coller dans `CONFIG` en haut de `index.html`. La clé `anon` est publique par conception : ce sont les règles RLS qui protègent les données.
6. Héberger les 4 fichiers en HTTPS (GitHub Pages, Vercel, Netlify…).
7. Sur l'iPad, ouvrir l'adresse dans Safari, puis Partager → *Sur l'écran d'accueil*.

Remarque : un projet Supabase gratuit est mis en pause après 7 jours sans aucune activité. Les données restent sur la tablette pendant ce temps ; il suffit de relancer le projet depuis le tableau de bord.

## Sauvegarde

Onglet Produits → *Exporter les données* : un fichier JSON complet, réimportable.
