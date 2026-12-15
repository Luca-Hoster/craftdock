#!/usr/bin/env bash
# CraftDock – Installation / Update mit einer Zeile (Debian 12 / Ubuntu):
#
#   curl -fsSL https://raw.githubusercontent.com/Luca-Hoster/craftdock/main/install.sh | sudo bash
#   curl -fsSL https://raw.githubusercontent.com/Luca-Hoster/craftdock/main/install.sh | sudo bash -s -- --port 8443 --de
#
# Lädt die neueste veröffentlichte Version (GitHub-Release, sonst den Stand von main) und startet
# scripts/install-debian.sh. Optionen werden durchgereicht. Daten bleiben bei Updates erhalten.
# Ganz in eine Funktion verpackt, damit bei "curl | bash" nichts ausgeführt wird, bevor das Skript vollständig da ist.
set -euo pipefail

craftdock_bootstrap() {
  local REPO="Luca-Hoster/craftdock"
  local de=0
  [[ "${CRAFTDOCK_LANG:-${LC_ALL:-${LANG:-}}}" == de* ]] && de=1
  for a in "$@"; do case "$a" in --de) de=1 ;; --en) de=0 ;; esac; done
  t() { if [[ $de == 1 ]]; then printf '%s' "$1"; else printf '%s' "$2"; fi; }
  fail() { echo -e "\033[31m✘\033[0m $*" >&2; exit 1; }

  [[ $EUID -eq 0 ]] || fail "$(t "Bitte mit sudo bzw. als root ausführen." "Please run with sudo or as root.")"
  command -v curl >/dev/null || fail "$(t "curl fehlt: apt install curl" "curl is missing: apt install curl")"
  command -v tar >/dev/null || fail "$(t "tar fehlt: apt install tar" "tar is missing: apt install tar")"

  # Neueste Version: letzter Release, sonst der aktuelle Stand von main
  local tag url
  tag="$(curl -fsSL "https://api.github.com/repos/$REPO/releases/latest" 2>/dev/null | grep -o '"tag_name": *"[^"]*"' | head -1 | cut -d'"' -f4 || true)"
  if [[ -n "$tag" ]]; then url="https://github.com/$REPO/archive/refs/tags/$tag.tar.gz"
  else tag="main"; url="https://github.com/$REPO/archive/refs/heads/main.tar.gz"; fi

  # global (nicht local), damit das Aufräumen beim Beenden die Variable noch kennt
  CD_TMP="$(mktemp -d)"
  trap 'rm -rf "${CD_TMP:-/nonexistent}"' EXIT
  local tmp="$CD_TMP"
  echo -e "\033[36m▸\033[0m $(t "CraftDock $tag herunterladen …" "Downloading CraftDock $tag …")"
  curl -fsSL "$url" | tar -xz -C "$tmp" --strip-components=1 \
    || fail "$(t "Download fehlgeschlagen ($url)" "Download failed ($url)")"
  [[ -f "$tmp/scripts/install-debian.sh" ]] || fail "$(t "Paket unvollständig" "Package incomplete")"

  local args=("$@")
  [[ $de == 1 ]] && export CRAFTDOCK_LANG=de || export CRAFTDOCK_LANG=en
  bash "$tmp/scripts/install-debian.sh" "${args[@]}" </dev/null
}

craftdock_bootstrap "$@"
