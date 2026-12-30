# CraftDock – Minecraft Server Panel

*A system by **Luca-Hoster**.* · Version 1.12.4 · [Deutsche Version](README.de.md)

CraftDock is a modern, self-hosted web panel for running Minecraft servers on your own machine.
It installs itself as a system service on Debian 12 / Ubuntu, runs entirely on your hardware, and
does not depend on any external account or cloud service. The interface is available in **English and
German**.

![CraftDock overview](docs/screenshots/overview.png)

## Quick install

On a fresh Debian 12 or Ubuntu server, as root:

```bash
curl -fsSL https://raw.githubusercontent.com/Luca-Hoster/craftdock/main/install.sh | sudo bash
```

That's it – at the end you get a setup link for your browser. Details and options below.

## Screenshots

| Server dashboard | Live console |
|---|---|
| ![Server dashboard](docs/screenshots/server.png) | ![Console](docs/screenshots/console.png) |
| **Add-ons from Modrinth** | **Create a server** |
| ![Add-ons](docs/screenshots/addons.png) | ![Create server](docs/screenshots/create.png) |

## Features

- **Every major server software, loaded live from the official sources:** Vanilla (incl. snapshots),
  Paper, Folia, Purpur, Leaf, Spigot (BuildTools), Fabric, Quilt, Forge, NeoForge, Mohist, Arclight,
  SpongeVanilla, Velocity, Waterfall, BungeeCord, custom JAR, Modrinth modpacks and import of existing
  servers (ZIP).
- **Java handled automatically:** the matching Eclipse Temurin version (8/17/21/25 …) per Minecraft version.
- **RAM and CPU cores per server,** adjustable at any time – the CPU limit even applies live while the server is running (Linux).
- **Live stats & charts:** TPS, MSPT, CPU, RAM, players, ping (15 min to 7 days), host CPU per core,
  CPU temperature, RAM, network, disk I/O and SSD health.
- **Console** with colours, filter, auto-completion, history, log archive and log sharing via a private
  link on your own panel (IPs and passwords are hidden, links expire).
- **File manager + editor** with syntax highlighting, search/replace, version history, chunked uploads
  (also through Cloudflare), archive extraction and ZIP download.
- **Add-ons from Modrinth** including dependencies and update checks; one-click recommendations
  (Simple Voice Chat, BlueMap, Geyser, LuckPerms, Chunky, spark …) with automatic port setup.
  Client-only mods that crash servers are detected and can be disabled reversibly.
- **Backups** while the server is running, restore with safety backup, Time-Machine-style retention,
  global storage budget and a storage forecast ("enough space for about X days").
- **Schedules:** restart with in-game countdown, backups, commands, messages (time, interval or cron) – in the time zone you choose.
- **Crash Doctor** with one-click fixes and automatic restart after crashes.
- **Sleep mode:** the server sleeps when nobody is online and wakes up when a player connects.
- **Users & permissions:** invitation links, roles, per-server permissions, 2FA, API keys limited to the servers you choose, a live view of what programs do with them, activity log.
- **Go public via Cloudflare Tunnel** (token + domain → done, automatic HTTPS, no port forwarding).
- **Move / install over SSH** to another Debian server – empty or with all data, with rollback.
- **No dead ends:** trash for servers and files, safety backups, system export/import and a factory reset
  that can be undone.

## Requirements

- **Server:** Debian 12 or Ubuntu, x86_64 or ARM64, root access, internet connection.
  Node.js is installed automatically into `/opt/craftdock/node` – nothing else on the system is touched.
- **Local test on Windows:** [Node.js](https://nodejs.org) 22.

## Installation (Debian / Ubuntu)

**One line (recommended)** – downloads the latest release from GitHub and installs it:

```bash
curl -fsSL https://raw.githubusercontent.com/Luca-Hoster/craftdock/main/install.sh | sudo bash
curl -fsSL https://raw.githubusercontent.com/Luca-Hoster/craftdock/main/install.sh | sudo bash -s -- --port 8443 --en   # with options
```

**Or manually:** download the code (green **Code** button → *Download ZIP*, or `git clone`), copy the
folder to your server and run as root inside it:

```bash
sudo bash scripts/install-debian.sh            # panel on port 8080
sudo bash scripts/install-debian.sh --port 8443   # or another port
```

The script installs Node.js and the dependencies, creates the system user `craftdock` and the service
`craftdock.service`, and prints a **setup link with a one-time code**. Open it in your browser – a wizard
guides you through language, admin account, storage profile and design.

Language of the script output: `--en` or `--de` (otherwise taken from the system language).

### Updating

**In the panel:** *Settings → General → CraftDock update* shows when a new version is out –
one click on **Update now** (confirmed with your password) installs it. Running servers are stopped
cleanly first and started again afterwards.

**Or on the server:** run the same one-line command again (it always fetches the latest release).

Either way your servers, worlds, backups, users and the panel port are kept. Once the new version is
running, the old program version is removed automatically – if the start fails, it stays in
`/opt/craftdock/previous-<time>` and the installer shows the command to switch back.

### Local test on Windows

Double-click `start-windows.bat`. Dependencies are installed on the first start, then the browser opens
`http://localhost:8080`. Stop with Ctrl+C – running servers are stopped cleanly.

## Language

- Per account: *Settings → Appearance → Language*
- Panel default (login page, new users, Discord messages, shared log pages, in-game messages):
  *Settings → General → Language*

## Root helpers (set up automatically during installation)

| Script | Purpose | Set up later |
|---|---|---|
| `scripts/setup-power.sh` | Shut down / restart the host from the panel | `sudo bash /opt/craftdock/app/scripts/setup-power.sh` |
| `scripts/setup-smart.sh` | SSD values (written data, wear, temperature) | `sudo bash /opt/craftdock/app/scripts/setup-smart.sh` |
| `scripts/setup-update.sh` | Update CraftDock from the panel (only the official release from this repository) | `sudo bash /opt/craftdock/app/scripts/setup-update.sh` |

Remove each with `--remove`. In virtual machines SSD values are usually not available – the panel
detects this and shows a notice.

## Where is what?

| Windows (local) | Debian | Content |
|---|---|---|
| `CraftDock/` | `/opt/craftdock/app` | Program |
| `CraftDock/data/` | `/opt/craftdock/data` | Servers, worlds, backups, Java, database |
| – | `/opt/craftdock/node` | Bundled Node.js |

## Emergency access (Debian)

```bash
sudo craftdock users                    # list users
sudo craftdock reset-password <name>    # set a new password
sudo craftdock disable-2fa <name>       # turn off 2FA
sudo craftdock create-admin <name>      # create a new admin
```

## Uninstall

- **Windows:** stop the panel (Ctrl+C) and delete the `CraftDock` folder.
- **Debian:**
  ```bash
  bash /opt/craftdock/app/scripts/setup-power.sh --remove
  bash /opt/craftdock/app/scripts/setup-smart.sh --remove
  bash /opt/craftdock/app/scripts/setup-update.sh --remove
  systemctl disable --now craftdock
  rm -rf /opt/craftdock /etc/systemd/system/craftdock.service /usr/local/bin/craftdock
  userdel craftdock
  ```

## Environment variables

`PORT` (default 8080), `HOST` (default 127.0.0.1, on Debian 0.0.0.0), `CRAFTDOCK_DATA` (data folder),
`CRAFTDOCK_LANG` (`en`/`de`, language of the command line tool).

## License

CraftDock is licensed under the [GNU Affero General Public License v3.0](LICENSE).
You may use, modify and share it. If you run a modified version as a service for others, you must make
its source code available to them under the same license.

CraftDock is not affiliated with Mojang Studios or Microsoft. "Minecraft" is a trademark of Mojang
Synergies AB. Running a Minecraft server requires accepting the
[Minecraft EULA](https://www.minecraft.net/eula).
