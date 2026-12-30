# CraftDock – Minecraft Server Panel

*Ein System von **Luca-Hoster**.* · Version 1.12.5 · [English version](README.md)

CraftDock ist ein modernes Web-Panel, mit dem du Minecraft-Server auf deinem eigenen Rechner betreibst.
Es installiert sich als Systemdienst auf Debian 12 / Ubuntu, läuft komplett auf deiner Hardware und
braucht kein fremdes Konto und keinen Cloud-Dienst. Die Oberfläche gibt es auf **Deutsch und Englisch**.

![CraftDock Übersicht](docs/screenshots/overview.png)

## Schnellinstallation

Auf einem frischen Debian-12- oder Ubuntu-Server als root:

```bash
curl -fsSL https://raw.githubusercontent.com/Luca-Hoster/craftdock/main/install.sh | sudo bash
```

Fertig – am Ende erscheint ein Einrichtungslink für den Browser. Details und Optionen weiter unten.

## Screenshots

| Server-Übersicht | Live-Konsole |
|---|---|
| ![Server-Übersicht](docs/screenshots/server.png) | ![Konsole](docs/screenshots/console.png) |
| **Add-ons von Modrinth** | **Server erstellen** |
| ![Add-ons](docs/screenshots/addons.png) | ![Server erstellen](docs/screenshots/create.png) |

## Funktionen

- **Alle wichtigen Server-Softwares, live aus den offiziellen Quellen:** Vanilla (inkl. Snapshots),
  Paper, Folia, Purpur, Leaf, Spigot (BuildTools), Fabric, Quilt, Forge, NeoForge, Mohist, Arclight,
  SpongeVanilla, Velocity, Waterfall, BungeeCord, eigene JAR, Modrinth-Modpacks und Import bestehender
  Server (ZIP).
- **Java automatisch:** passende Eclipse-Temurin-Version (8/17/21/25 …) pro Minecraft-Version.
- **RAM und CPU-Kerne pro Server** jederzeit einstellbar – die CPU-Grenze greift auf Linux sogar sofort im laufenden Betrieb.
- **Live-Werte & Diagramme:** TPS, MSPT, CPU, RAM, Spieler, Ping (15 Min. bis 7 Tage), Host-CPU pro Kern,
  CPU-Temperatur, RAM, Netzwerk, Datenträger-I/O und SSD-Zustand.
- **Konsole** mit Farben, Filter, Autovervollständigung, Verlauf, Log-Archiv und „Log teilen“ per
  privatem Link im eigenen Panel (IP-Adressen und Passwörter ausgeblendet, Links laufen ab).
- **Dateimanager + Editor** mit Syntax-Hervorhebung, Suchen/Ersetzen, Versionsverlauf, Upload in Stücken
  (auch über Cloudflare), Entpacken und ZIP-Download.
- **Add-ons von Modrinth** inklusive Abhängigkeiten und Update-Prüfung; Ein-Klick-Empfehlungen
  (Simple Voice Chat, BlueMap, Geyser, LuckPerms, Chunky, spark …) mit automatischer Port-Einrichtung.
  Client-Mods, die Server abstürzen lassen, werden erkannt und lassen sich umkehrbar deaktivieren.
- **Backups** im laufenden Betrieb, Wiederherstellung mit Sicherheits-Backup, Time-Machine-artige
  Aufbewahrung, globales Speicherbudget und Speicher-Prognose („reicht noch ca. X Tage“).
- **Zeitpläne:** Neustart mit Countdown im Spiel, Backups, Befehle, Nachrichten (Uhrzeit, Intervall, Cron) – in der Zeitzone, die du einstellst.
- **Crash-Doktor** mit Ein-Klick-Lösungen und automatischem Neustart nach Abstürzen.
- **Schlafmodus:** Der Server schläft, wenn niemand online ist, und wacht auf, wenn sich jemand verbindet.
- **Benutzer & Rechte:** Einladungslinks, Rollen, Rechte pro Server, 2FA, API-Schlüssel nur für ausgewählte Server, Live-Ansicht, was Programme damit machen, Aktivitätsprotokoll.
- **Öffentlich machen per Cloudflare Tunnel** (Token + Domain → fertig, automatisch HTTPS, ohne
  Portfreigabe).
- **Umzug / Installation per SSH** auf einen anderen Debian-Server – leer oder mit allen Daten, mit Rollback.
- **Keine Sackgassen:** Papierkorb für Server und Dateien, Sicherheits-Backups, System-Export/-Import und
  Werkseinstellungen, die sich rückgängig machen lassen.

## Voraussetzungen

- **Server:** Debian 12 oder Ubuntu, x86_64 oder ARM64, root-Zugang, Internetverbindung.
  Node.js wird automatisch nach `/opt/craftdock/node` installiert – sonst wird am System nichts verändert.
- **Lokal testen unter Windows:** [Node.js](https://nodejs.org) 22.

## Installation (Debian / Ubuntu)

**Mit einer Zeile (empfohlen)** – lädt die neueste Version von GitHub und installiert sie:

```bash
curl -fsSL https://raw.githubusercontent.com/Luca-Hoster/craftdock/main/install.sh | sudo bash
curl -fsSL https://raw.githubusercontent.com/Luca-Hoster/craftdock/main/install.sh | sudo bash -s -- --port 8443 --de   # mit Optionen
```

**Oder von Hand:** Code herunterladen (grüner Knopf **Code** → *Download ZIP*, oder `git clone`), den
Ordner auf den Server kopieren und darin als root ausführen:

```bash
sudo bash scripts/install-debian.sh            # Panel auf Port 8080
sudo bash scripts/install-debian.sh --port 8443   # oder anderer Port
```

Das Skript installiert Node.js und die Abhängigkeiten, legt den Systembenutzer `craftdock` und den Dienst
`craftdock.service` an und zeigt am Ende einen **Einrichtungslink mit Einmal-Code**. Im Browser öffnen –
ein Assistent führt durch Sprache, Admin-Konto, Speicherprofil und Design.

Sprache der Skript-Ausgabe: `--de` oder `--en` (sonst nach Systemsprache).

### Aktualisieren

**Im Panel:** Unter *Einstellungen → Allgemein → CraftDock-Update* steht, wenn eine neue Version da ist –
ein Klick auf **Jetzt aktualisieren** (mit Passwort bestätigt) spielt sie ein. Laufende Server werden
vorher sauber gestoppt und danach wieder gestartet.

**Oder auf dem Server:** denselben Ein-Zeilen-Befehl noch einmal ausführen (er holt immer die neueste Version).

In beiden Fällen bleiben Server, Welten, Backups, Benutzer und der Panel-Port erhalten. Sobald die neue
Version läuft, wird die alte Programmversion automatisch entfernt – startet sie nicht, bleibt die alte in
`/opt/craftdock/previous-<zeit>` und der Installer zeigt den Befehl zum Zurückwechseln.

### Lokal unter Windows testen

`start-windows.bat` doppelklicken. Beim ersten Start werden die Abhängigkeiten installiert, danach öffnet
sich `http://localhost:8080`. Beenden mit Strg+C – laufende Server werden sauber gestoppt.

## Sprache

- Pro Konto: *Einstellungen → Darstellung → Sprache*
- Standard des Panels (Anmeldeseite, neue Benutzer, Discord-Nachrichten, geteilte Logs, Meldungen im Spiel):
  *Einstellungen → Allgemein → Sprache*

## Root-Helfer (werden bei der Installation automatisch eingerichtet)

| Skript | Wofür | Nachträglich einrichten |
|---|---|---|
| `scripts/setup-power.sh` | Host im Panel herunterfahren / neu starten | `sudo bash /opt/craftdock/app/scripts/setup-power.sh` |
| `scripts/setup-smart.sh` | SSD-Werte (geschrieben, Verschleiß, Temperatur) | `sudo bash /opt/craftdock/app/scripts/setup-smart.sh` |
| `scripts/setup-update.sh` | CraftDock im Panel aktualisieren (nur die offizielle Version aus diesem Repository) | `sudo bash /opt/craftdock/app/scripts/setup-update.sh` |

Entfernen jeweils mit `--remove`. In virtuellen Maschinen sind SSD-Werte meist nicht sichtbar – das Panel
erkennt das selbst und zeigt einen Hinweis.

## Wo liegt was?

| Windows (lokal) | Debian | Inhalt |
|---|---|---|
| `CraftDock/` | `/opt/craftdock/app` | Programm |
| `CraftDock/data/` | `/opt/craftdock/data` | Server, Welten, Backups, Java, Datenbank |
| – | `/opt/craftdock/node` | eigenes Node.js |

## Notfall-Zugang (Debian)

```bash
sudo craftdock users                    # Benutzer auflisten
sudo craftdock reset-password <name>    # neues Passwort setzen
sudo craftdock disable-2fa <name>       # 2FA abschalten
sudo craftdock create-admin <name>      # neuen Admin anlegen
```

## Rückstandslos entfernen

- **Windows:** Panel beenden (Strg+C) und den Ordner `CraftDock` löschen.
- **Debian:**
  ```bash
  bash /opt/craftdock/app/scripts/setup-power.sh --remove
  bash /opt/craftdock/app/scripts/setup-smart.sh --remove
  bash /opt/craftdock/app/scripts/setup-update.sh --remove
  systemctl disable --now craftdock
  rm -rf /opt/craftdock /etc/systemd/system/craftdock.service /usr/local/bin/craftdock
  userdel craftdock
  ```

## Umgebungsvariablen

`PORT` (Standard 8080), `HOST` (Standard 127.0.0.1, auf Debian 0.0.0.0), `CRAFTDOCK_DATA` (Datenordner),
`CRAFTDOCK_LANG` (`de`/`en`, Sprache der Kommandozeile).

## Lizenz

CraftDock steht unter der [GNU Affero General Public License v3.0](LICENSE).
Du darfst es nutzen, verändern und weitergeben. Wer eine veränderte Version als Dienst für andere
betreibt, muss deren Quellcode unter derselben Lizenz zugänglich machen.

CraftDock steht in keiner Verbindung zu Mojang Studios oder Microsoft. „Minecraft“ ist eine Marke von
Mojang Synergies AB. Für den Betrieb eines Minecraft-Servers muss die
[Minecraft-EULA](https://www.minecraft.net/eula) akzeptiert werden.
