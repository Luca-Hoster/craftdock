#!/usr/bin/env bash
# CraftDock – Installation auf Debian 12 (auch Ubuntu 22.04+)
#
# Verwendung (im entpackten Installationspaket):
#   sudo bash install.sh              # Panel-Port 8080
#   sudo bash install.sh --port 8443
#   sudo bash install.sh --en          # Ausgabe auf Englisch (--de = Deutsch)
#
# Aufbau:  /opt/craftdock/app   Programm
#          /opt/craftdock/data  alle Daten (Server, Welten, Backups, Benutzer)
#          /opt/craftdock/node  eigenes Node.js
# Vorhandenes wird NIE gelöscht, sondern nach /opt/craftdock/previous-<zeit>/ verschoben.
set -euo pipefail

DIR="/opt/craftdock"
HERE="$(cd "$(dirname "$0")" && pwd)"
c_ok="\033[32m✔\033[0m"; c_run="\033[36m▸\033[0m"; c_err="\033[31m✘\033[0m"
# Sprache der Ausgabe (1.7.0): --de/--en, sonst CRAFTDOCK_LANG=de|en, sonst Systemsprache (LANG=de_… → deutsch)
CD_LANG="${CRAFTDOCK_LANG:-$( [[ "${LC_ALL:-${LANG:-}}" == de* ]] && echo de || echo en )}"
for a in "$@"; do case "$a" in --de) CD_LANG=de ;; --en) CD_LANG=en ;; esac; done
export CRAFTDOCK_LANG="$CD_LANG" # bleibt beim Neustart des Skripts aus dem Paketordner erhalten
t() { if [[ "$CD_LANG" == "de" ]]; then printf '%s' "$1"; else printf '%s' "$2"; fi; }

ARGS=("$@") # für den Neustart aus dem Paketordner (die Schleife unten verbraucht "$@")
PORT=8080
PORT_GIVEN=0
while [[ $# -gt 0 ]]; do
  case "$1" in
    --port) PORT="$2"; PORT_GIVEN=1; shift 2 ;;
    --de|--en) shift ;;
    *) echo "$(t "Unbekannte Option: $1" "Unknown option: $1")"; exit 1 ;;
  esac
done
step() { echo -e "$c_run $*"; }
ok() { echo -e "$c_ok $*"; }
fail() { echo -e "$c_err $*"; exit 1; }

[[ $EUID -eq 0 ]] || fail "$(t "Bitte mit sudo bzw. als root ausführen." "Please run with sudo or as root.")"
# Direkt aus dem Projektordner (z. B. vom USB-Stick kopiert): Programmpaket selbst schnüren
if [[ ! -f "$HERE/app.tar.gz" && -f "$HERE/../src/index.js" ]]; then
  SRC="$(cd "$HERE/.." && pwd)"
  PKG="$(mktemp -d)"
  ITEMS=""; for x in package.json package-lock.json src web scripts docs node_modules README.md README.de.md LICENSE CLAUDE.md; do [[ -e "$SRC/$x" ]] && ITEMS="$ITEMS $x"; done
  tar -czf "$PKG/app.tar.gz" -C "$SRC" $ITEMS
  cp "$0" "$PKG/install.sh"
  CD_SELF_PKG="$PKG" exec bash "$PKG/install.sh" "${ARGS[@]}"
fi
[[ -f "$HERE/app.tar.gz" ]] || fail "$(t "app.tar.gz fehlt – bitte im entpackten Paketordner oder in CraftDock/scripts ausführen." "app.tar.gz is missing – please run inside the extracted package folder or in CraftDock/scripts.")"
# Update (1.7.6): ohne --port den Port der bestehenden Installation behalten (vorher immer 8080)
if [[ $PORT_GIVEN == 0 && -f /etc/systemd/system/craftdock.service ]]; then
  OLD_PORT="$(sed -n 's/^Environment=PORT=\([0-9]\{1,5\}\)$/\1/p' /etc/systemd/system/craftdock.service | head -1)"
  [[ -n "$OLD_PORT" ]] && PORT="$OLD_PORT"
fi
. /etc/os-release
[[ "$ID" == "debian" || "$ID" == "ubuntu" ]] || fail "$(t "Nicht unterstütztes System: $PRETTY_NAME (benötigt Debian 12)." "Unsupported system: $PRETTY_NAME (Debian 12 required).")"
ok "System: $PRETTY_NAME ($(uname -m))"

step "$(t "Systempakete installieren …" "Installing system packages …")"
DEBIAN_FRONTEND=noninteractive apt-get update -q >/dev/null
DEBIAN_FRONTEND=noninteractive apt-get install -y -q curl ca-certificates tar gzip xz-utils procps >/dev/null
ok "$(t "Systempakete bereit" "System packages ready")"

ARCH="$(uname -m)"; case "$ARCH" in x86_64) NARCH=x64 ;; aarch64) NARCH=arm64 ;; *) fail "$(t "Architektur $ARCH wird nicht unterstützt" "Architecture $ARCH is not supported")" ;; esac
NODE_VER="$(curl -fsSL https://nodejs.org/dist/index.json | grep -o '"version":"v22\.[0-9.]*"' | head -1 | cut -d'"' -f4 || true)"
# Rückfall, falls nodejs.org nicht erreichbar ist (v22.23.4 = Fix der Node.js-Lücken vom 21.10.2026)
[[ -n "$NODE_VER" ]] || NODE_VER="v22.23.4"
# Sicherheit (1.7.6): Node.js läuft hier als root → nur verwenden, wenn ALLE Dateien root gehören.
# Bis 1.7.5 gehörte der Ordner dem Panel-Benutzer; dann frisch herunterladen statt ihm zu vertrauen.
if [[ -e "$DIR/node" && -n "$(find "$DIR/node" ! -user root -print -quit 2>/dev/null)" ]]; then rm -rf "$DIR/node"; fi
if [[ "$($DIR/node/bin/node -v 2>/dev/null || true)" != "$NODE_VER" ]]; then
  step "$(t "Node.js $NODE_VER installieren …" "Installing Node.js $NODE_VER …")"
  mkdir -p "$DIR"
  NODE_TAR="$(mktemp)"
  curl -fsSL -o "$NODE_TAR" "https://nodejs.org/dist/$NODE_VER/node-$NODE_VER-linux-$NARCH.tar.xz"
  rm -rf "$DIR/node.new" && mkdir "$DIR/node.new"
  tar -xJf "$NODE_TAR" -C "$DIR/node.new" --strip-components=1 --no-same-owner && rm -f "$NODE_TAR"
  rm -rf "$DIR/node" && mv "$DIR/node.new" "$DIR/node"
fi
ok "Node.js $($DIR/node/bin/node -v)"

# Daten-/Programmordner dürfen keine Verknüpfungen sein (root würde sonst woanders schreiben/Rechte setzen)
for p in "$DIR" "$DIR/data" "$DIR/app" "$DIR/node"; do [[ -L "$p" ]] && fail "$(t "$p ist eine Verknüpfung – abgebrochen." "$p is a symlink – aborted.")"; done
systemctl stop craftdock 2>/dev/null || true
if [[ -d "$DIR/app" || -d "$DIR/data" ]]; then
  PREV="$(mktemp -d "$DIR/previous-$(date +%s)-XXXX")"; chmod 755 "$PREV"
  [[ -d "$DIR/app" ]] && mv "$DIR/app" "$PREV/app"
  # Daten nur verschieben, wenn das Paket eigene Daten mitbringt
  if [[ -f "$HERE/data.tar.gz" && -d "$DIR/data" ]]; then mv "$DIR/data" "$PREV/data"; fi
  ok "$(t "Vorherige Installation gesichert: $PREV" "Previous installation saved: $PREV")"
fi

# Neue Version ist noch nie gelaufen → gefahrlos auf die vorherige zurückwechseln
rollback() {
  if [[ -n "${PREV:-}" && -d "$PREV/app" ]]; then
    rm -rf "$DIR/app" && mv "$PREV/app" "$DIR/app" && rmdir "$PREV" 2>/dev/null
    systemctl start craftdock 2>/dev/null || true
    echo "$(t "   Vorherige Version wiederhergestellt und gestartet." "   Previous version restored and started.")"
  fi
}

step "$(t "CraftDock installieren …" "Installing CraftDock …")"
mkdir -p "$DIR/app" "$DIR/data"
tar -xzf "$HERE/app.tar.gz" -C "$DIR/app"
# Frisch von GitHub geklont: Abhängigkeiten fehlen → mit dem eigenen Node.js nachinstallieren (genau nach package-lock.json)
if [[ ! -d "$DIR/app/node_modules" ]]; then
  step "$(t "Abhängigkeiten installieren …" "Installing dependencies …")"
  (cd "$DIR/app" && PATH="$DIR/node/bin:$PATH" "$DIR/node/bin/npm" ci --omit=dev --no-audit --no-fund >/dev/null) \
    || { rollback; fail "$(t "Abhängigkeiten konnten nicht installiert werden (Internet?)." "Dependencies could not be installed (internet?).")"; }
  ok "$(t "Abhängigkeiten bereit" "Dependencies ready")"
fi
if [[ -f "$HERE/data.tar.gz" ]]; then
  tar -xzf "$HERE/data.tar.gz" -C "$DIR/data"
  tar -xzf "$HERE/db.tar.gz" -C "$DIR/data"
  ok "$(t "Daten übernommen (Server, Welten, Backups, Benutzer)" "Data carried over (servers, worlds, backups, users)")"
fi
SETUP_CODE=""
if [[ ! -f "$DIR/data/db.json" ]]; then
  # Leeres System: Einrichtungscode, damit niemand Fremdes zuerst den Assistenten abschließt
  SETUP_CODE="$(head -c 18 /dev/urandom | base64 | tr -dc 'A-Za-z0-9' | head -c 20)"
  rm -f "$DIR/data/setup-token"
  printf '%s' "$SETUP_CODE" > "$DIR/data/setup-token" && chmod 600 "$DIR/data/setup-token"
fi
id craftdock >/dev/null 2>&1 || useradd --system --home-dir "$DIR" --shell /usr/sbin/nologin craftdock
# Rechte (1.7.6): Programm und Node.js gehören root (das Panel darf sie nicht verändern – root führt sie bei
# Updates aus), nur die Daten gehören dem Panel. $DIR mit Sticky-Bit (wie /tmp): das Panel darf dort weiter eigene
# Ordner anlegen/umbenennen (Werkseinstellungen, Import), aber nichts von root verschieben oder löschen.
chown root:craftdock "$DIR" && chmod 1775 "$DIR"
chown -hR root:root "$DIR/app" "$DIR/node" && chmod -R go-w "$DIR/app" "$DIR/node"
chown -hR craftdock:craftdock "$DIR/data" && chmod 750 "$DIR/data"
printf '%s\n' '#!/bin/sh' "cd $DIR/app && exec runuser -u craftdock -- env CRAFTDOCK_DATA=$DIR/data $DIR/node/bin/node src/cli.js \"\$@\"" > /usr/local/bin/craftdock
chmod 755 /usr/local/bin/craftdock
ok "$(t "Installiert in $DIR" "Installed in $DIR")"

step "$(t "Systemdienst einrichten …" "Setting up system service …")"
cat > /etc/systemd/system/craftdock.service <<EOF
[Unit]
Description=CraftDock Minecraft Panel
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=craftdock
Group=craftdock
WorkingDirectory=$DIR/app
ExecStart=$DIR/node/bin/node $DIR/app/src/index.js
Environment=PORT=$PORT
Environment=HOST=0.0.0.0
Environment=NODE_ENV=production
Environment=CRAFTDOCK_DATA=$DIR/data
Restart=always
RestartSec=3
KillMode=mixed
TimeoutStopSec=120
LimitNOFILE=65536

[Install]
WantedBy=multi-user.target
EOF
systemctl daemon-reload
systemctl enable craftdock >/dev/null 2>&1
systemctl restart craftdock
ok "$(t "craftdock.service aktiv (startet automatisch beim Booten)" "craftdock.service active (starts automatically on boot)")"
# Helfer, damit der Besitzer den Host im Panel sicher herunterfahren/neu starten kann
bash "$DIR/app/scripts/setup-power.sh" "$DIR/data" >/dev/null && ok "$(t "Herunterfahren über das Panel eingerichtet" "Shutdown from the panel set up")" || echo "$(t "  (Hinweis: Helfer zum Herunterfahren konnte nicht eingerichtet werden)" "  (Note: shutdown helper could not be set up)")"
# Helfer für SSD-Gesundheit (SMART) – in VMs meist ohne Werte, schadet aber nicht
bash "$DIR/app/scripts/setup-smart.sh" "$DIR/data" >/dev/null && ok "$(t "SSD-Überwachung eingerichtet" "SSD monitoring set up")" || echo "$(t "  (Hinweis: SSD-Überwachung konnte nicht eingerichtet werden)" "  (Note: SSD monitoring could not be set up)")"
# Helfer für Updates über das Panel (1.7.6) – holt nur die offizielle Version von GitHub
bash "$DIR/app/scripts/setup-update.sh" "$DIR/data" >/dev/null && ok "$(t "Updates über das Panel eingerichtet" "Updates from the panel set up")" || echo "$(t "  (Hinweis: Update-Helfer konnte nicht eingerichtet werden)" "  (Note: update helper could not be set up)")"

if command -v ufw >/dev/null && ufw status | grep -q "Status: active"; then
  ufw allow "$PORT/tcp" >/dev/null; ufw allow 25565:25600/tcp >/dev/null; ufw allow 24454:24500/udp >/dev/null; ufw allow 19132:19140/udp >/dev/null
  ok "$(t "Firewall (ufw): Panel- und Minecraft-Ports freigegeben" "Firewall (ufw): panel and Minecraft ports opened")"
fi

# Aufräumen nach erfolgreichem Update (1.7.6): Neues Panel antwortet → alten Programmordner löschen,
# aber NUR wenn darin ausschließlich das alte Programm liegt (Daten werden nie automatisch gelöscht).
cleanup_after_success() {
  if [[ -n "${PREV:-}" && -d "$PREV" && "$(ls -A "$PREV")" == "app" ]]; then
    rm -rf "$PREV" && ok "$(t "Alte Programmversion entfernt – nur die neue ist installiert" "Old program version removed – only the new one is installed")"
  elif [[ -n "${PREV:-}" && -d "$PREV" ]]; then
    echo "$(t "   Vorherige Installation (mit Daten) liegt noch in: $PREV" "   Previous installation (with data) is still in: $PREV")"
  fi
  # Temporären Paketordner (beim Start aus dem Projektordner angelegt) entfernen
  if [[ -n "${CD_SELF_PKG:-}" && "$CD_SELF_PKG" == /tmp/tmp.* && -d "$CD_SELF_PKG" ]]; then rm -rf "$CD_SELF_PKG"; fi
}

step "$(t "Warte auf das Panel …" "Waiting for the panel …")"
for i in $(seq 1 40); do
  if curl -fs -m 3 "http://127.0.0.1:$PORT/api/auth/status" >/dev/null; then
    IP="$(hostname -I | awk '{print $1}')"
    echo
    if [[ -n "$SETUP_CODE" ]]; then
      ok "$(t "Fertig! Jetzt einrichten: http://$IP:$PORT/#/setup/$SETUP_CODE" "Done! Set up now: http://$IP:$PORT/#/setup/$SETUP_CODE")"
      echo "$(t "   (Der Code im Link schützt die Ersteinrichtung – nicht weitergeben.)" "   (The code in the link protects the first setup – do not share it.)")"
    else
      ok "$(t "Fertig! CraftDock läuft: http://$IP:$PORT" "Done! CraftDock is running: http://$IP:$PORT")"
    fi
    echo "$(t "   Passwort vergessen?  sudo craftdock reset-password <name>" "   Forgot password?     sudo craftdock reset-password <name>")"
    echo "$(t "   Logs:                journalctl -u craftdock -f" "   Logs:                journalctl -u craftdock -f")"
    cleanup_after_success
    exit 0
  fi
  sleep 1.5
done
journalctl -u craftdock -n 20 --no-pager || true
if [[ -n "${PREV:-}" && -d "$PREV/app" ]]; then
  echo "$(t "   Zurück zur vorherigen Version:" "   Back to the previous version:")"
  echo "   systemctl stop craftdock && rm -rf $DIR/app && mv $PREV/app $DIR/app && systemctl start craftdock"
fi
fail "$(t "Das Panel antwortet nicht – siehe Log oben." "The panel does not respond – see the log above.")"
