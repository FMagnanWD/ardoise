# Product

<!-- impeccable:product-schema 1 -->

## Platform

web

## Users

- **Bars et petits lieux** : la personne derrière le comptoir tient l'ardoise des habitués (notes par client et par jour, règlements partiels, ouverture et fermeture de caisse) sur une tablette, souvent un iPad installé sur l'écran d'accueil.
- **Associations** qui organisent des événements (buvette, stands de nourriture) : des bénévoles tiennent un poste d'*Accueil* (création et recharge des cartes) ou un *stand* (débit des consommations), sur leurs propres tablettes ou téléphones, avec un seul identifiant partagé par l'association.
- **Participants** aux événements associatifs : ils ne créent pas de compte ; leur carte est un QR code sur leur téléphone (ou imprimé), avec un code à 4 chiffres en secours.

Cible commerciale : d'abord les associations, avec Jetonnette (inscription en ligne et abonnement). La caisse Ardoise n'est pas vendue en libre-service : un logiciel de caisse vendu à un commerce soumis à la TVA doit être certifié (NF525 ou équivalent) ; ses comptes se créent à la main. Le bar de l'auteur sert de terrain d'essai.

## Product Purpose

Remplacer le carnet papier et les jetons physiques par un outil numérique sans matériel dédié :

- **Mode caisse** : savoir à tout moment qui doit combien, sur quelles soirées, et produire le rapport de caisse en fin de service.
- **Mode associatif** : les participants achètent des jetons numériques à l'accueil, les stands scannent leur support pour débiter les consommations ; le solde restant est conservé pour l'événement suivant, ou remboursé si l'association l'autorise.

Un compte est soit en mode caisse, soit en mode associatif, fixé à sa création.

## Positioning

Face aux terminaux de paiement et aux systèmes cashless de festival :

- **Zéro matériel** : la tablette ou le téléphone déjà présents suffisent ; ni terminal, ni bracelet NFC à louer.
- **Marche sans réseau** : la vente continue quand le wifi de la salle tombe ; tout se synchronise au retour du réseau.
- **Simple pour un bénévole** : utilisable le soir même, sans formation.
- **Pas cher** : accessible à une petite association ou un petit bar, sans commission par transaction.

## Operating Context

- Usage le soir, en salle souvent sombre, pendant des rushs avec file d'attente : gestes rapides, peu de temps par client.
- Réseau intermittent sur les lieux d'événement.
- Plusieurs postes actifs en même temps en mode associatif ; un seul en mode caisse en général.
- En fin de soirée : comptage des espèces, rapport imprimable (caisse) ou bilan du jour (associatif).
- Le trésorier de l'association ou le gérant du bar doit pouvoir rendre compte de chaque euro.

## Capabilities and Constraints

- Application web installable (PWA), hors ligne d'abord, synchronisée avec Supabase ; hébergement statique (Cloudflare Pages).
- Pas de framework ni d'étape de compilation : `public/index.html` (caisse), `public/asso.js` (mode associatif), `public/compte.js` (inscription), bibliothèques QR copiées localement dans `public/vendor/` ; seul `public/` est publié.
- Identifiants sans e-mail (`identifiant@ardoise.local`), comptes créés par l'installateur ; inscription autonome et abonnement payant prévus mais pas encore conçus.
- Mode associatif : un solde peut passer temporairement sous zéro après des ventes simultanées hors ligne ; un plafond réglable borne ce dépassement.
- Recharge réservée aux postes configurés comme Accueil ; remboursement en espèces activable par association.
- Vocabulaire : ardoise, note, règlement, encours, caisse ouverte / fermée ; carte, recharge, débit, poste, Accueil, stand, bilan.
- Tarifs Jetonnette validés le 7 décembre 2026 : essai 30 jours, pass événement 25 € (7 jours, déduit de la saison prise dans l'année), saison 99 €/an ; tarifs caisse encore proposés (9 €/mois ou 90 €/an). Inscription autonome et abonnement en cours sur la branche `paywall-inscription` ; paiement Stripe pas encore branché.

## Brand Commitments

- Nom : **Ardoise** pour le mode caisse (monogramme « A »). Le mode associatif s'appelle **Jetonnette** (choisi le 7 décembre 2026), présenté comme « un outil Ardoise » ; l'écran de connexion, commun aux deux, reste Ardoise.
- Langue : français, tutoiement (« Connecte-toi », « Choisis ton mot de passe »).

## Evidence on Hand

- Aucun client, témoignage ni chiffre d'usage à ce jour : ne pas en inventer.
- Seul usage réel : le bar de l'auteur (mode caisse).

## Product Principles

1. **Ne jamais bloquer une vente** à cause du réseau ; montrer l'incertitude plutôt que refuser.
2. **Chaque euro est traçable** : rien ne s'efface, les corrections sont des annulations visibles.
3. **Compréhensible en un coup d'œil, dans le noir et dans le rush** : l'action principale est évidente, l'état (payé, refusé, hors ligne) se lit immédiatement.
4. **Aucun matériel ni compte en plus** que ce que le lieu et les participants ont déjà.

## Accessibility & Inclusion

- Lisibilité en faible luminosité : contraste fort, textes et cibles tactiles généreux.
- Confirmation d'action claire et différenciée (succès / refus) sans dépendre de la seule couleur, l'écran étant vu de loin et vite.
