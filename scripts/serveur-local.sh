#!/usr/bin/env bash
# Sert l'app en local sur le wifi, pour la tester avec un téléphone.
# L'app est ouverte sur l'adresse réseau du Mac (pas localhost) : les QR des cartes pointent donc
# vers une adresse que le téléphone peut ouvrir. Ctrl+C pour arrêter.
#
# Usage : scripts/serveur-local.sh [port]   (par défaut : 8743)
set -euo pipefail

PORT="${1:-8743}"
IP=$(ipconfig getifaddr en0 2>/dev/null || ipconfig getifaddr en1 2>/dev/null || true)
[[ -n "$IP" ]] || { echo "Pas d'adresse réseau trouvée : le Mac est-il connecté au wifi ?" >&2; exit 1; }
URL="http://$IP:$PORT/"

cd "$(dirname "$0")/../public" # seul ce dossier est publié
echo "Ardoise en local : $URL"
echo "Ouvre la même adresse sur le téléphone (même wifi). Ctrl+C pour arrêter."
(sleep 1 && open "$URL") &
# Cache-Control: no-store : sans lui, le navigateur réutilise une ancienne copie des fichiers modifiés.
exec python3 -c '
import http.server, sys
class H(http.server.SimpleHTTPRequestHandler):
    def end_headers(self):
        self.send_header("Cache-Control", "no-store")
        super().end_headers()
http.server.ThreadingHTTPServer(("0.0.0.0", int(sys.argv[1])), H).serve_forever()
' "$PORT"
