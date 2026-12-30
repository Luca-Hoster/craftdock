#!/usr/bin/env bash
# CraftDock – Helfer für SSD-/Festplatten-Gesundheit (SMART: geschrieben/gelesen, Verschleiß, Temperatur)
#
# SMART-Werte darf nur root lesen. Dieser Helfer liest sie alle 10 Minuten mit smartctl aus und legt
# sie als <daten>/smart.json ab – das Panel liest nur diese Datei. In virtuellen Maschinen sieht man
# die echte SSD meist nicht; dann bleibt die Liste leer und das Panel zeigt nur die Live-I/O-Werte.
#
# Einrichten:   sudo bash /opt/craftdock/app/scripts/setup-smart.sh
# Entfernen:    sudo bash /opt/craftdock/app/scripts/setup-smart.sh --remove
set -euo pipefail

# Sprache (1.7.0): --en / --de, sonst CRAFTDOCK_LANG, sonst Systemsprache
CD_LANG="${CRAFTDOCK_LANG:-$( [[ "${LC_ALL:-${LANG:-}}" == de* ]] && echo de || echo en )}"
ARGS=()
for a in "$@"; do case "$a" in --en) CD_LANG=en ;; --de) CD_LANG=de ;; *) ARGS+=("$a") ;; esac; done
set -- "${ARGS[@]+"${ARGS[@]}"}"
t() { if [[ "$CD_LANG" == "de" ]]; then printf '%s' "$1"; else printf '%s' "$2"; fi; }

[[ $EUID -eq 0 ]] || { echo "$(t "Bitte mit sudo bzw. als root ausführen." "Please run with sudo or as root.")"; exit 1; }

if [[ "${1:-}" == "--remove" ]]; then
  systemctl disable --now craftdock-smart.timer 2>/dev/null || true
  rm -f /etc/systemd/system/craftdock-smart.timer /etc/systemd/system/craftdock-smart.service /usr/local/lib/craftdock/smart.sh
  systemctl daemon-reload
  echo "$(t "✔ SMART-Helfer entfernt." "✔ SMART helper removed.")"
  exit 0
fi

DATA="${1:-}"
if [[ -z "$DATA" ]]; then
  DATA="$(systemctl show craftdock -p Environment --value 2>/dev/null | tr ' ' '\n' | sed -n 's/^CRAFTDOCK_DATA=//p' | head -1)"
fi
DATA="${DATA:-/opt/craftdock/data}"
[[ -d "$DATA" ]] || { echo "$(t "✘ Datenordner $DATA nicht gefunden." "✘ Data folder $DATA not found.")"; exit 1; }
case "$DATA" in *[!A-Za-z0-9/._-]*) echo "$(t "✘ Ungewöhnlicher Pfad: $DATA" "✘ Unusual path: $DATA")"; exit 1 ;; esac

if ! command -v smartctl >/dev/null 2>&1; then
  echo "$(t "▸ Installiere smartmontools …" "▸ Installing smartmontools …")"
  DEBIAN_FRONTEND=noninteractive apt-get install -y -q smartmontools >/dev/null
fi
# smartd (Teil von smartmontools) wird nicht gebraucht – CraftDock fragt selbst ab
systemctl disable --now smartd 2>/dev/null || systemctl disable --now smartmontools 2>/dev/null || true

install -d -o root -g root -m 755 /usr/local/lib/craftdock
cat > /usr/local/lib/craftdock/smart.sh <<'EOF'
#!/bin/sh
# Von CraftDock eingerichtet (scripts/setup-smart.sh) – liest nur SMART-Werte aus.
set -f  # keine Platzhalter-Erweiterung beim Zerlegen der smartctl-Zeilen
DATA="@DATA@"
OUT="$DATA/smart.json"
# Der Datenordner gehört dem Panel-Benutzer: root schreibt dort nie selbst, sonst ließe sich root über eine
# untergeschobene Verknüpfung auf fremde Dateien lenken. Sammeln in /run bzw. /tmp, ablegen als Panel-Benutzer (1.12.3)
OWNER="$(stat -c %U "$DATA")" || exit 1
TMP="$(mktemp)" || exit 1
trap 'rm -f "$TMP"' EXIT
{
  printf '{"t":%s,"virt":"%s","devices":[' "$(date +%s)" "$(systemd-detect-virt 2>/dev/null || echo none)"
  FIRST=1
  smartctl --scan-open 2>/dev/null | while read -r LINE; do
    set -- $LINE
    case "$1" in /dev/*) ;; *) continue ;; esac
    DEV="$1"; TYPE=""
    [ "${2:-}" = "-d" ] && TYPE="$3"
    # -n standby: schlafende Festplatten nicht extra aufwecken
    J="$(smartctl -j -a -n standby ${TYPE:+-d "$TYPE"} "$DEV" 2>/dev/null)"
    [ -n "$J" ] || continue
    [ "$FIRST" = 1 ] || printf ','
    printf '%s' "$J"
    FIRST=0
  done
  printf ']}\n'
} > "$TMP"
runuser -u "$OWNER" -- /bin/sh -c 'N="$(mktemp "$2/.smart.XXXXXX")" && cat > "$N" && chmod 640 "$N" && mv -f "$N" "$1"' sh "$OUT" "$DATA" < "$TMP"
EOF
sed -i "s|@DATA@|$DATA|" /usr/local/lib/craftdock/smart.sh
chown root:root /usr/local/lib/craftdock/smart.sh
chmod 755 /usr/local/lib/craftdock/smart.sh

cat > /etc/systemd/system/craftdock-smart.service <<'EOF'
[Unit]
Description=CraftDock – SSD-/Festplatten-Gesundheit auslesen (SMART)

[Service]
Type=oneshot
Nice=10
IOSchedulingClass=idle
ExecStart=/usr/local/lib/craftdock/smart.sh
EOF

cat > /etc/systemd/system/craftdock-smart.timer <<'EOF'
[Unit]
Description=CraftDock – SMART-Werte alle 10 Minuten

[Timer]
OnBootSec=1min
OnUnitActiveSec=10min

[Install]
WantedBy=timers.target
EOF

systemctl daemon-reload
systemctl enable --now craftdock-smart.timer >/dev/null 2>&1
systemctl start craftdock-smart.service || true
if [[ "$(systemd-detect-virt 2>/dev/null || echo none)" != "none" ]]; then
  echo "$(t "✔ Helfer eingerichtet. Hinweis: Das ist eine virtuelle Maschine – die echte SSD ist hier meist nicht sichtbar." "✔ Helper set up. Note: this is a virtual machine – the real SSD is usually not visible here.")"
else
  echo "$(t "✔ Helfer eingerichtet – SSD-Werte erscheinen im Panel auf der Übersicht unter „Datenträger“." "✔ Helper set up – SSD values appear in the panel on the overview under “Disk”.")"
fi
