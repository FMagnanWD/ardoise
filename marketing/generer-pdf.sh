#!/usr/bin/env bash
# Génère les PDF prêts à imprimer à partir des pages HTML de ce dossier, avec Chrome.
# Usage : marketing/generer-pdf.sh   (écrit flyer-a5.pdf, kit-pilote.pdf… à côté des .html)
set -euo pipefail
cd "$(dirname "$0")"
CHROME="/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
for f in flyer-a5 kit-pilote; do
  [[ -f "$f.html" ]] || continue
  "$CHROME" --headless=new --disable-gpu --no-pdf-header-footer --allow-file-access-from-files \
    --print-to-pdf="$PWD/$f.pdf" "file://$PWD/$f.html" 2>/dev/null
  echo "$f.pdf"
done
