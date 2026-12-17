#!/usr/bin/env bash
# CraftDock – Helfer für Updates über das Panel (1.7.6)
#
# Das Panel läuft als eingeschränkter Benutzer "craftdock" und darf sich nicht selbst als root neu installieren.
# Dieser Helfer (läuft als root) reagiert NUR auf die Datei <daten>/update-request und macht genau eines:
# die neueste offizielle Version von github.com/Luca-Hoster/craftdock holen und mit scripts/install-debian.sh
# einspielen (Daten und Port bleiben, alte Programmversion wird nach Erfolg entfernt). Sonst nichts.
# Ausgabe: /var/log/craftdock-update.log (nur root schreibt, das Panel liest den Fortschritt).
#
# Einrichten:   sudo bash /opt/craftdock/app/scripts/setup-update.sh
# Entfernen:    sudo bash /opt/craftdock/app/scripts/setup-update.sh --remove
set -euo pipefail

CD_LANG="${CRAFTDOCK_LANG:-$( [[ "${LC_ALL:-${LANG:-}}" == de* ]] && echo de || echo en )}"
ARGS=()
for a in "$@"; do case "$a" in --en) CD_LANG=en ;; --de) CD_LANG=de ;; *) ARGS+=("$a") ;; esac; done
set -- "${ARGS[@]+"${ARGS[@]}"}"
t() { if [[ "$CD_LANG" == "de" ]]; then printf '%s' "$1"; else printf '%s' "$2"; fi; }

[[ $EUID -eq 0 ]] || { echo "$(t "Bitte mit sudo bzw. als root ausführen." "Please run with sudo or as root.")"; exit 1; }

if [[ "${1:-}" == "--remove" ]]; then
  systemctl disable --now craftdock-update.path 2>/dev/null || true
  rm -f /etc/systemd/system/craftdock-update.path /etc/systemd/system/craftdock-update.service /usr/local/lib/craftdock/update.sh
  rmdir /usr/local/lib/craftdock 2>/dev/null || true
  systemctl daemon-reload
  echo "$(t "✔ Update-Helfer entfernt – Updates über das Panel sind deaktiviert." "✔ Update helper removed – updates from the panel are disabled.")"
  exit 0
fi

DATA="${1:-}"
if [[ -z "$DATA" ]]; then
  DATA="$(systemctl show craftdock -p Environment --value 2>/dev/null | tr ' ' '\n' | sed -n 's/^CRAFTDOCK_DATA=//p' | head -1)"
fi
DATA="${DATA:-/opt/craftdock/data}"
[[ -d "$DATA" ]] || { echo "$(t "✘ Datenordner $DATA nicht gefunden." "✘ Data folder $DATA not found.")"; exit 1; }
REQ="$DATA/update-request"
case "$REQ" in *[!A-Za-z0-9/._-]*) echo "$(t "✘ Ungewöhnlicher Pfad: $REQ" "✘ Unusual path: $REQ")"; exit 1 ;; esac
rm -f "$REQ"

install -d -o root -g root -m 755 /usr/local/lib/craftdock
# Erst daneben schreiben, dann austauschen: ein gerade laufendes Update liest so nie eine halb überschriebene Datei
NEW=/usr/local/lib/craftdock/update.sh.new
cat > "$NEW" <<'EOF'
#!/bin/bash
# Von CraftDock eingerichtet (scripts/setup-update.sh) – holt nur die offizielle Version von GitHub.
REQ="@REQ@"
LOG=/var/log/craftdock-update.log
REPO="Luca-Hoster/craftdock"
[ -f "$REQ" ] || exit 0
LINE="$(head -c 64 "$REQ" 2>/dev/null || true)"
rm -f "$REQ"
read -r ACTION STAMP LNG _ <<< "$LINE"
NOW="$(date +%s)"
# Nur frische Aufträge (max. 2 Minuten alt) – nie einen alten nach dem Booten ausführen
case "$STAMP" in ''|*[!0-9]*) exit 0 ;; esac
[ $((NOW - STAMP)) -le 120 ] || exit 0
[ "$ACTION" = "update" ] || exit 0
case "$LNG" in de|en) ;; *) LNG=en ;; esac
# Log gehört root, alle dürfen lesen (das Panel zeigt den Fortschritt)
rm -f "$LOG"; install -m 644 /dev/null "$LOG"
exec >>"$LOG" 2>&1
echo "CD-UPDATE start $NOW"
logger -t craftdock "Update über das CraftDock-Panel gestartet"
TAG="$(curl -fsSL -m 20 "https://api.github.com/repos/$REPO/releases/latest" | grep -o '"tag_name": *"[^"]*"' | head -1 | cut -d'"' -f4)"
case "$TAG" in v[0-9]*) ;; *) echo "CD-UPDATE fail no-release"; exit 1 ;; esac
case "$TAG" in *[!A-Za-z0-9._-]*) echo "CD-UPDATE fail bad-tag"; exit 1 ;; esac
echo "CD-UPDATE version $TAG"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
if ! curl -fsSL -m 300 "https://github.com/$REPO/archive/refs/tags/$TAG.tar.gz" | tar -xz -C "$TMP" --strip-components=1; then
  echo "CD-UPDATE fail download"; exit 1
fi
[ -f "$TMP/scripts/install-debian.sh" ] || { echo "CD-UPDATE fail package"; exit 1; }
# Port und Daten bleiben automatisch erhalten (install-debian.sh ab 1.7.6)
if CRAFTDOCK_LANG="$LNG" bash "$TMP/scripts/install-debian.sh" </dev/null; then
  echo "CD-UPDATE done $TAG"
else
  echo "CD-UPDATE fail install"; exit 1
fi
EOF
sed -i "s|@REQ@|$REQ|" "$NEW"
chown root:root "$NEW"
chmod 755 "$NEW"
mv -f "$NEW" /usr/local/lib/craftdock/update.sh

cat > /etc/systemd/system/craftdock-update.service <<'EOF'
[Unit]
Description=CraftDock – Update auf Anfrage des Panels
After=network-online.target

[Service]
Type=oneshot
ExecStart=/usr/local/lib/craftdock/update.sh
TimeoutStartSec=1800
EOF

cat > /etc/systemd/system/craftdock-update.path <<EOF
[Unit]
Description=CraftDock – wartet auf Update-Anfragen des Panels

[Path]
PathExists=$REQ
Unit=craftdock-update.service

[Install]
WantedBy=multi-user.target
EOF

systemctl daemon-reload
systemctl enable --now craftdock-update.path >/dev/null 2>&1
echo "$(t "✔ Update-Helfer eingerichtet – Updates sind jetzt im Panel unter Einstellungen → Allgemein möglich." "✔ Update helper set up – updates are now available in the panel under Settings → General.")"
