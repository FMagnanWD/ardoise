#!/usr/bin/env bash
# Réinitialise le mot de passe d'un compte Ardoise (pas d'e-mail : c'est l'installateur qui s'en charge).
# Génère un mot de passe provisoire et oblige la personne à choisir le sien à la prochaine connexion.
#
# Usage : scripts/reinitialiser-mot-de-passe.sh [identifiant]   (par défaut : caisse)
# Prérequis : CLI Supabase connectée au compte propriétaire du projet (supabase login).
set -euo pipefail

REF=khiikjnjqtmleamgizjn
URL="https://$REF.supabase.co"
ID="${1:-caisse}"
[[ "$ID" == *@* ]] && EMAIL="$ID" || EMAIL="$(tr '[:upper:]' '[:lower:]' <<<"$ID")@ardoise.local"
SUPABASE="${SUPABASE:-npx -y supabase}"

SRK=$($SUPABASE projects api-keys --project-ref "$REF" -o json 2>/dev/null |
  python3 -c "import sys,json; print(next(k['api_key'] for k in json.load(sys.stdin) if k['name']=='service_role'))")

USER_ID=$(curl -sf "$URL/auth/v1/admin/users?per_page=1000" -H "apikey: $SRK" -H "Authorization: Bearer $SRK" |
  python3 -c "import sys,json; print(next((u['id'] for u in json.load(sys.stdin)['users'] if u['email']=='$EMAIL'), ''))")
[[ -n "$USER_ID" ]] || { echo "Aucun compte « $ID »." >&2; exit 1; }

TEMP=$(openssl rand -base64 24 | tr -dc 'A-HJ-NP-Za-km-z2-9' | head -c 12 | sed -E 's/(.{4})(.{4})(.{4})/\1-\2-\3/')
curl -sf -X PUT "$URL/auth/v1/admin/users/$USER_ID" -H "apikey: $SRK" -H "Authorization: Bearer $SRK" \
  -H "Content-Type: application/json" \
  -d "{\"password\":\"$TEMP\",\"user_metadata\":{\"must_change_password\":true}}" >/dev/null

echo "Compte « $ID » réinitialisé."
echo "Mot de passe provisoire : $TEMP"
echo "À la première connexion, l'app demandera de choisir un nouveau mot de passe."
