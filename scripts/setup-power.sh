#!/usr/bin/env bash
# CraftDock – Helfer zum sicheren Herunterfahren / Neustarten des Hosts über das Panel
#
# Das Panel läuft als eingeschränkter Benutzer "craftdock" und darf den Rechner nicht selbst
# ausschalten. Dieser Helfer (läuft als root) reagiert NUR auf die Datei <daten>/power-request
# und führt ausschließlich "systemctl poweroff" oder "systemctl reboot" aus – sonst nichts.
#
# Einrichten:   sudo bash /opt/craftdock/app/scripts/setup-power.sh
# Entfernen:    sudo bash /opt/craftdock/app/scripts/setup-power.sh --remove
set -euo pipefail

# Sprache (1.7.0): --en / --de, sonst CRAFTDOCK_LANG, sonst Systemsprache
CD_LANG="${CRAFTDOCK_LANG:-$( [[ "${LC_ALL:-${LANG:-}}" == de* ]] && echo de || echo en )}"
ARGS=()
for a in "$@"; do case "$a" in --en) CD_LANG=en ;; --de) CD_LANG=de ;; *) ARGS+=("$a") ;; esac; done
set -- "${ARGS[@]+"${ARGS[@]}"}"
t() { if [[ "$CD_LANG" == "de" ]]; then printf '%s' "$1"; else printf '%s' "$2"; fi; }

[[ $EUID -eq 0 ]] || { echo "$(t "Bitte mit sudo bzw. als root ausführen." "Please run with sudo or as root.")"; exit 1; }

if [[ "${1:-}" == "--remove" ]]; then
  systemctl disable --now craftdock-power.path 2>/dev/null || true
  rm -f /etc/systemd/system/craftdock-power.path /etc/systemd/system/craftdock-power.service /usr/local/lib/craftdock/power.sh
  rmdir /usr/local/lib/craftdock 2>/dev/null || true
  systemctl daemon-reload
  echo "$(t "✔ Helfer entfernt – Herunterfahren über das Panel ist deaktiviert." "✔ Helper removed – shutting down from the panel is disabled.")"
  exit 0
fi

# Datenordner: Parameter, sonst aus dem CraftDock-Dienst, sonst Standard
DATA="${1:-}"
if [[ -z "$DATA" ]]; then
  DATA="$(systemctl show craftdock -p Environment --value 2>/dev/null | tr ' ' '\n' | sed -n 's/^CRAFTDOCK_DATA=//p' | head -1)"
fi
DATA="${DATA:-/opt/craftdock/data}"
[[ -d "$DATA" ]] || { echo "$(t "✘ Datenordner $DATA nicht gefunden." "✘ Data folder $DATA not found.")"; exit 1; }
REQ="$DATA/power-request"
case "$REQ" in *[!A-Za-z0-9/._-]*) echo "$(t "✘ Ungewöhnlicher Pfad: $REQ" "✘ Unusual path: $REQ")"; exit 1 ;; esac

# Alten Auftrag entfernen, damit beim Einrichten nichts sofort auslöst
rm -f "$REQ"

install -d -o root -g root -m 755 /usr/local/lib/craftdock
cat > /usr/local/lib/craftdock/power.sh <<'EOF'
#!/bin/sh
# Von CraftDock eingerichtet (scripts/setup-power.sh) – führt nur poweroff/reboot aus.
REQ="@REQ@"
[ -f "$REQ" ] || exit 0
LINE="$(head -c 64 "$REQ" 2>/dev/null || true)"
rm -f "$REQ"
ACTION="${LINE%% *}"
STAMP="${LINE#* }"
NOW="$(date +%s)"
# Nur frische Aufträge (max. 2 Minuten alt) – nie einen alten nach dem Booten ausführen
case "$STAMP" in ''|*[!0-9]*) exit 0 ;; esac
[ $((NOW - STAMP)) -le 120 ] || exit 0
case "$ACTION" in
  poweroff) logger -t craftdock "Host wird über das CraftDock-Panel heruntergefahren"; exec systemctl poweroff ;;
  reboot)   logger -t craftdock "Host wird über das CraftDock-Panel neu gestartet"; exec systemctl reboot ;;
esac
exit 0
EOF
sed -i "s|@REQ@|$REQ|" /usr/local/lib/craftdock/power.sh
chown root:root /usr/local/lib/craftdock/power.sh
chmod 755 /usr/local/lib/craftdock/power.sh

cat > /etc/systemd/system/craftdock-power.service <<'EOF'
[Unit]
Description=CraftDock – Host herunterfahren/neu starten auf Anfrage des Panels

[Service]
Type=oneshot
ExecStart=/usr/local/lib/craftdock/power.sh
EOF

cat > /etc/systemd/system/craftdock-power.path <<EOF
[Unit]
Description=CraftDock – wartet auf Herunterfahren-Anfragen des Panels

[Path]
PathExists=$REQ
Unit=craftdock-power.service

[Install]
WantedBy=multi-user.target
EOF

systemctl daemon-reload
systemctl enable --now craftdock-power.path >/dev/null 2>&1
echo "$(t "✔ Helfer eingerichtet – Herunterfahren/Neustart ist jetzt im Panel unter Einstellungen → System möglich." "✔ Helper set up – shut down/restart is now available in the panel under Settings → System.")"
