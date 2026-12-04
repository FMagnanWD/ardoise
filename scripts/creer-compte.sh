#!/usr/bin/env bash
# Crée un nouveau compte Ardoise (caisse ou associatif).
# Le mode va dans app_metadata (modifiable seulement avec la clé service_role), jamais dans
# user_metadata (modifiable par la personne connectée elle-même via "Changer le mot de passe").
#
# Usage : scripts/creer-compte.sh <identifiant> [caisse|asso]   (par défaut : caisse)
# Prérequis : CLI Supabase connectée au compte propriétaire du projet (supabase login).
set -euo pipefail

REF=khiikjnjqtmleamgizjn
URL="https://$REF.supabase.co"
ID="${1:?Usage: scripts/creer-compte.sh <identifiant> [caisse|asso]}"
MODE="${2:-caisse}"
[[ "$MODE" == "caisse" || "$MODE" == "asso" ]] || { echo "Mode invalide : $MODE (caisse ou asso)" >&2; exit 1; }
[[ "$ID" == *@* ]] && EMAIL="$ID" || EMAIL="$(tr '[:upper:]' '[:lower:]' <<<"$ID")@ardoise.local"
SUPABASE="${SUPABASE:-npx -y supabase}"

SRK=$($SUPABASE projects api-keys --project-ref "$REF" -o json 2>/dev/null |
  python3 -c "import sys,json; print(next(k['api_key'] for k in json.load(sys.stdin) if k['name']=='service_role'))")

EXISTING=$(curl -sf "$URL/auth/v1/admin/users?per_page=1000" -H "apikey: $SRK" -H "Authorization: Bearer $SRK" |
  python3 -c "import sys,json; print(next((u['id'] for u in json.load(sys.stdin)['users'] if u['email']=='$EMAIL'), ''))")
[[ -z "$EXISTING" ]] || { echo "Un compte « $ID » existe déjà." >&2; exit 1; }

TEMP=$(openssl rand -base64 24 | tr -dc 'A-HJ-NP-Za-km-z2-9' | head -c 12 | sed -E 's/(.{4})(.{4})(.{4})/\1-\2-\3/')
curl -sf -X POST "$URL/auth/v1/admin/users" -H "apikey: $SRK" -H "Authorization: Bearer $SRK" \
  -H "Content-Type: application/json" \
  -d "{\"email\":\"$EMAIL\",\"password\":\"$TEMP\",\"email_confirm\":true,\"app_metadata\":{\"ardoise_mode\":\"$MODE\"},\"user_metadata\":{\"must_change_password\":true}}" >/dev/null

echo "Compte « $ID » créé en mode $MODE."
echo "Mot de passe provisoire : $TEMP"
echo "À la première connexion, l'app demandera de choisir un nouveau mot de passe."
