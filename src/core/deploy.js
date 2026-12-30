'use strict';
// Installiert CraftDock per SSH auf einem Debian-12-Server – leer oder mit allen Daten.
// Ablauf: Verbinden → Systemprüfung → Pakete → Node.js → Paket bauen → Hochladen →
// Installieren (vorhandene Installation wird gesichert) → systemd-Dienst → Firewall → Test.
const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const tarball = require('./tarball');
const P = require('./paths');
const db = require('./db');
const bus = require('./bus');
const { id, fetchJson } = require('./util');

const INSTALL_DIR = '/opt/craftdock';
let job = null;

const STEPS = [
  { key: 'connect', label: 'Verbindung herstellen', weight: 4 },
  { key: 'check', label: 'System prüfen', weight: 4 },
  { key: 'packages', label: 'Systempakete installieren', weight: 14 },
  { key: 'node', label: 'Node.js installieren', weight: 14 },
  { key: 'package', label: 'CraftDock-Paket erstellen', weight: 10 },
  { key: 'upload', label: 'Dateien übertragen', weight: 28 },
  { key: 'install', label: 'CraftDock installieren', weight: 10 },
  { key: 'service', label: 'Systemdienst einrichten', weight: 6 },
  { key: 'firewall', label: 'Firewall prüfen', weight: 3 },
  { key: 'verify', label: 'Panel testen', weight: 7 },
];

function publicJob() {
  if (!job) return null;
  const { password, conn, ...rest } = job;
  return rest;
}
function emit() { bus.emit('deploy', publicJob()); }
function logLine(line) {
  job.log.push({ t: Date.now(), line: String(line).slice(0, 500) });
  if (job.log.length > 400) job.log.shift();
  emit();
}
function stepStart(key, detail) {
  const s = job.steps.find((x) => x.key === key);
  s.state = 'running'; s.started = Date.now(); s.detail = detail || '';
  job.current = key;
  recalc();
  logLine('▶ ' + s.label);
}
function stepProgress(key, frac, detail) {
  const s = job.steps.find((x) => x.key === key);
  s.frac = Math.max(0, Math.min(1, frac));
  if (detail) s.detail = detail;
  recalc();
}
function stepDone(key, detail) {
  const s = job.steps.find((x) => x.key === key);
  s.state = 'done'; s.frac = 1; s.ended = Date.now();
  if (detail) s.detail = detail;
  recalc();
}
function recalc() {
  const total = job.steps.reduce((a, s) => a + s.weight, 0);
  const done = job.steps.reduce((a, s) => a + s.weight * (s.state === 'done' ? 1 : s.frac || 0), 0);
  job.progress = Math.round((done / total) * 100);
  emit();
}

// ---------- SSH-Hilfen ----------
function connect({ host, port, username, password }) {
  const { Client } = require('ssh2');
  return new Promise((resolve, reject) => {
    const c = new Client();
    let fingerprint = null;
    c.on('ready', () => resolve({ conn: c, fingerprint }));
    c.on('error', (e) => {
      const msg = e.level === 'client-authentication' ? 'Anmeldung fehlgeschlagen – Benutzername oder Passwort falsch'
        : e.code === 'ECONNREFUSED' ? `Verbindung abgelehnt – läuft auf ${host}:${port || 22} ein SSH-Server?`
        : e.code === 'ENOTFOUND' ? `Adresse „${host}" nicht gefunden`
        : /timed out|ETIMEDOUT|EHOSTUNREACH/i.test(e.message) ? `${host} ist nicht erreichbar (Zeitüberschreitung) – IP, Port und Firewall prüfen`
        : `SSH-Fehler: ${e.message}`;
      reject(Object.assign(new Error(msg), { status: 502 }));
    });
    c.connect({
      host, port: Number(port) || 22, username, password, readyTimeout: 25000, keepaliveInterval: 10000,
      tryKeyboard: true,
      hostVerifier: (key) => { fingerprint = require('crypto').createHash('sha256').update(key).digest('base64'); return true; },
    });
    c.on('keyboard-interactive', (_n, _i, _l, prompts, finish) => finish(prompts.map(() => password)));
  });
}

function exec(cmd, { sudo = true, onData, timeout = 20 * 60e3, on = job } = {}) {
  const conn = on.conn;
  const needSudo = sudo && !on.isRoot;
  const full = needSudo ? `sudo -S -p '' bash -c ${shq(cmd)}` : `bash -c ${shq(cmd)}`;
  return new Promise((resolve, reject) => {
    conn.exec(full, { pty: false }, (err, stream) => {
      if (err) return reject(err);
      let out = '', errOut = '';
      const t = setTimeout(() => { stream.close(); reject(new Error('Zeitüberschreitung: ' + cmd.slice(0, 80))); }, timeout);
      if (needSudo) stream.write(on.password + '\n');
      stream.on('data', (d) => { out += d; onData && onData(String(d)); });
      stream.stderr.on('data', (d) => { errOut += d; onData && onData(String(d)); });
      stream.on('close', (code) => {
        clearTimeout(t);
        if (code === 0) resolve(out.trim());
        else reject(Object.assign(new Error(`Befehl fehlgeschlagen (${code}): ${(errOut || out).trim().split('\n').slice(-3).join(' | ')}`), { code }));
      });
    });
  });
}
const shq = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;

function sftpPut(local, remote, onProgress) {
  return new Promise((resolve, reject) => {
    job.conn.sftp((err, sftp) => {
      if (err) return reject(err);
      sftp.fastPut(local, remote, { concurrency: 32, chunkSize: 65536, step: (done, _c, total) => onProgress(done, total) }, (e) => {
        sftp.end();
        e ? reject(e) : resolve();
      });
    });
  });
}

// ---------- Paket bauen ----------
async function buildPackage(withData, onProgress) {
  const out = path.join(P.tmp, `craftdock-deploy-${id(3)}.tar.gz`);
  const root = P.root;
  const entries = ['package.json', 'package-lock.json', 'src', 'web', 'node_modules', 'scripts', 'docs', 'README.md', 'README.de.md', 'LICENSE'].filter((e) => fs.existsSync(path.join(root, e)));
  let stagingDb = null;
  if (withData) {
    // Datenbank-Kopie für das Zielsystem anpassen (plattformspezifische Dinge zurücksetzen)
    const copy = structuredClone(db.data);
    for (const s of copy.servers) { s.javaPath = null; s.lastPid = null; }
    copy.sessions = [];
    if (copy.settings.cloudflare) copy.settings.cloudflare.enabled = !!job.opts.handoverTunnel && copy.settings.cloudflare.enabled;
    stagingDb = path.join(P.tmp, `db-deploy-${id(3)}.json`);
    await fsp.writeFile(stagingDb, JSON.stringify(copy));
  }
  let n = 0;
  // 1) Programm (ohne Daten) – wird auf dem Ziel nach /opt/craftdock/app entpackt
  await tarball.packFile(out, {
    gzip: { level: 5 }, cwd: root, portable: true,
    filter: (p) => {
      const rel = p.replace(/\\/g, '/').replace(/^\.\//, '');
      if (/node_modules\/cpu-features\/build/.test(rel)) return false;
      if (++n % 200 === 0) onProgress(n);
      return true;
    },
  }, entries);
  if (!withData) return { main: out, data: null };

  // 2) Daten – egal wo sie lokal liegen (Projektordner oder CRAFTDOCK_DATA) – nach /opt/craftdock/data
  //    Plattformabhängiges (Java, cloudflared), Temporäres und Laufzeit-Marker bleiben weg.
  const SKIP_TOP = new Set(['tmp', 'java', 'bin', 'logs', 'cache', 'db.json', 'db.json.tmp', 'db.json.bak', 'db.json.bak.tmp', 'panel.pid', 'cli-request.json', 'cli-response.json']);
  const dataOut = out.replace('.tar.gz', '-data.tar.gz');
  const top = (await fsp.readdir(P.data)).filter((x) => !SKIP_TOP.has(x));
  await tarball.packFile(dataOut, {
    gzip: { level: 5 }, cwd: P.data, portable: true,
    filter: (p) => {
      const rel = p.replace(/\\/g, '/').replace(/^\.\//, '');
      if (/session\.lock$/.test(rel) || /\.upload-\w+$/.test(rel) || /\.part$/.test(rel)) return false;
      if (++n % 200 === 0) onProgress(n);
      return true;
    },
  }, top);
  // Angepasste Datenbank dazulegen
  const stageDir = path.join(P.tmp, 'dbstage-' + id(3));
  await fsp.mkdir(stageDir, { recursive: true });
  await fsp.copyFile(stagingDb, path.join(stageDir, 'db.json'));
  const dbOut = out.replace('.tar.gz', '-db.tar.gz');
  await tarball.packFile(dbOut, { gzip: true, cwd: stageDir, portable: true }, ['db.json']);
  await fsp.rm(stageDir, { recursive: true, force: true });
  await fsp.rm(stagingDb, { force: true });
  return { main: out, data: dataOut, db: dbOut };
}

async function runningServersSave() {
  // Laufende Welten vor dem Kopieren auf die Platte schreiben
  const manager = require('../mc/manager');
  for (const i of manager.all()) {
    if (i.state === 'online') {
      try { i.command('save-all flush', 'Umzug'); } catch {}
    }
  }
  await new Promise((r) => setTimeout(r, 4000));
}

// ---------- Hauptablauf ----------
async function start(opts, user) {
  if (job && job.state === 'running') throw Object.assign(new Error('Es läuft bereits eine Installation'), { status: 409 });
  const host = String(opts.host || '').trim();
  if (!host) throw Object.assign(new Error('IP-Adresse oder Hostname fehlt'), { status: 400 });
  job = {
    id: id(4), state: 'running', started: Date.now(), by: user && user.username,
    target: { host, port: Number(opts.port) || 22, username: String(opts.username || 'root'), panelPort: Number(opts.panelPort) || 8080 },
    mode: opts.withData || opts.mode === 'data' ? 'data' : 'fresh',
    opts: { handoverTunnel: !!opts.handoverTunnel },
    password: String(opts.password || ''),
    steps: STEPS.map((s) => ({ ...s, state: 'pending', frac: 0, detail: '' })),
    progress: 0, log: [], result: null, error: null, current: null, isRoot: false,
  };
  emit();
  run().catch(() => {});
  return publicJob();
}

async function run() {
  const t = job.target;
  let pkg = null;
  let movedPrevious = null, remoteTmp = null;
  try {
    // 1. Verbinden
    stepStart('connect', `${t.username}@${t.host}:${t.port}`);
    const { conn, fingerprint } = await connect({ host: t.host, port: t.port, username: t.username, password: job.password });
    job.conn = conn;
    job.fingerprint = fingerprint;
    job.isRoot = (await exec('id -u', { sudo: false })) === '0';
    if (!job.isRoot) {
      try { await exec('true'); } catch { throw new Error('Der Benutzer hat keine sudo-Rechte. Bitte „root" oder einen sudo-Benutzer verwenden.'); }
    }
    stepDone('connect', `Verbunden${job.isRoot ? ' als root' : ' (sudo)'} · Fingerprint SHA256:${fingerprint.slice(0, 16)}…`);

    // 2. Systemprüfung
    stepStart('check');
    const osr = await exec('cat /etc/os-release', { sudo: false });
    const idm = (osr.match(/^ID=(.*)$/m) || [])[1] || '';
    const ver = ((osr.match(/^VERSION_ID="?([^"\n]*)/m) || [])[1]) || '';
    const pretty = ((osr.match(/^PRETTY_NAME="?([^"\n]*)/m) || [])[1]) || idm;
    if (!/debian|ubuntu/.test(idm)) throw new Error(`Nicht unterstütztes System: ${pretty}. Benötigt wird Debian 12.`);
    if (idm === 'debian' && ver !== '12') logLine(`⚠ ${pretty} erkannt – optimiert ist CraftDock für Debian 12, sollte aber funktionieren.`);
    const arch = await exec('uname -m', { sudo: false });
    if (!/x86_64|aarch64/.test(arch)) throw new Error(`Nicht unterstützte Architektur: ${arch}`);
    const memKb = Number((await exec("grep MemTotal /proc/meminfo | awk '{print $2}'", { sudo: false })) || 0);
    const freeKb = Number((await exec("df -Pk /opt 2>/dev/null | tail -1 | awk '{print $4}'", { sudo: false })) || 0);
    job.remote = { os: pretty, arch, memGB: +(memKb / 1048576).toFixed(1), freeGB: +(freeKb / 1048576).toFixed(1) };
    if (freeKb < 3 * 1048576) throw new Error(`Zu wenig Speicher auf dem Ziel: ${(freeKb / 1048576).toFixed(1)} GB frei (mind. 3 GB).`);
    stepDone('check', `${pretty} · ${arch} · ${job.remote.memGB} GB RAM · ${job.remote.freeGB} GB frei`);

    // 3. Pakete
    stepStart('packages', 'apt-get update …');
    const env = 'DEBIAN_FRONTEND=noninteractive';
    await exec(`${env} apt-get update -q`, { onData: () => stepProgress('packages', 0.4) });
    stepProgress('packages', 0.5, 'curl, tar, xz-utils, ca-certificates …');
    await exec(`${env} apt-get install -y -q curl ca-certificates tar gzip xz-utils procps`, { onData: (d) => { const m = d.match(/Unpacking (\S+)/); if (m) stepProgress('packages', 0.7, 'Entpacke ' + m[1]); } });
    stepDone('packages', 'Systempakete bereit');

    // 4. Node.js (eigenständig unter /opt/craftdock/node – leicht wieder entfernbar)
    stepStart('node');
    const major = process.versions.node.split('.')[0];
    let nodeVer = process.version;
    try {
      const idx = await fetchJson('https://nodejs.org/dist/index.json', { ttl: 3600e3 });
      const cand = idx.find((v) => v.version.startsWith(`v${major}.`));
      if (cand) nodeVer = cand.version;
    } catch {}
    const nodeArch = arch === 'aarch64' ? 'arm64' : 'x64';
    // 1.7.6: Node.js nur verwenden, wenn es ganz root gehört (bis 1.7.5 gehörte es dem Panel-Benutzer)
    await exec(`if [ -e ${INSTALL_DIR}/node ] && [ -n "$(find ${INSTALL_DIR}/node ! -user root -print -quit 2>/dev/null)" ]; then rm -rf ${INSTALL_DIR}/node; fi`);
    const have = await exec(`${INSTALL_DIR}/node/bin/node -v 2>/dev/null || true`);
    if (have.trim() === nodeVer) {
      stepDone('node', `Node.js ${nodeVer} bereits vorhanden`);
    } else {
      stepProgress('node', 0.2, `Lade Node.js ${nodeVer} …`);
      await exec(`mkdir -p ${INSTALL_DIR} && cd /tmp && curl -fsSL -o node.tar.xz https://nodejs.org/dist/${nodeVer}/node-${nodeVer}-linux-${nodeArch}.tar.xz && rm -rf ${INSTALL_DIR}/node.new && mkdir -p ${INSTALL_DIR}/node.new && tar -xJf node.tar.xz -C ${INSTALL_DIR}/node.new --strip-components=1 && rm -rf ${INSTALL_DIR}/node && mv ${INSTALL_DIR}/node.new ${INSTALL_DIR}/node && rm -f node.tar.xz`);
      stepDone('node', `Node.js ${await exec(`${INSTALL_DIR}/node/bin/node -v`)}`);
    }

    // 5. Paket bauen
    stepStart('package', job.mode === 'data' ? 'Mit allen Daten (Server, Welten, Backups, Benutzer)' : 'Leeres System');
    if (job.mode === 'data') await runningServersSave();
    pkg = await buildPackage(job.mode === 'data', (n) => stepProgress('package', Math.min(0.95, n / 20000), `${n} Dateien gepackt`));
    let size = (await fsp.stat(pkg.main)).size;
    if (pkg.data) size += (await fsp.stat(pkg.data)).size;
    // Platz auf dem Ziel: Paket + Entpacktes + Reserve
    if (job.remote && job.remote.freeGB * 1073741824 < size * 3 + 2 * 1073741824) {
      throw new Error(`Zu wenig Speicher auf dem Ziel: ${job.remote.freeGB} GB frei, benötigt werden ca. ${((size * 3) / 1073741824 + 2).toFixed(1)} GB.`);
    }
    stepDone('package', `${(size / 1048576).toFixed(1)} MB`);

    // 6. Hochladen
    stepStart('upload');
    remoteTmp = `/tmp/craftdock-${job.id}`;
    await exec(`mkdir -p ${remoteTmp} && chmod 700 ${remoteTmp}`, { sudo: false });
    const t0 = Date.now();
    await sftpPut(pkg.main, `${remoteTmp}/app.tar.gz`, (done, total) => {
      const secs = (Date.now() - t0) / 1000;
      const speed = done / Math.max(secs, 0.1);
      stepProgress('upload', done / total, `${(done / 1048576).toFixed(1)} / ${(total / 1048576).toFixed(1)} MB · ${(speed / 1048576).toFixed(1)} MB/s`);
    });
    if (pkg.data) {
      const t1 = Date.now();
      await sftpPut(pkg.data, `${remoteTmp}/data.tar.gz`, (done, total) => {
        const speed = done / Math.max((Date.now() - t1) / 1000, 0.1);
        stepProgress('upload', done / total, `Daten: ${(done / 1048576).toFixed(1)} / ${(total / 1048576).toFixed(1)} MB · ${(speed / 1048576).toFixed(1)} MB/s`);
      });
      await sftpPut(pkg.db, `${remoteTmp}/db.tar.gz`, () => {});
    }
    stepDone('upload', `Übertragen in ${((Date.now() - t0) / 1000).toFixed(0)} s`);

    // 7. Installieren
    //    /opt/craftdock/app  = Programm   /opt/craftdock/data = Daten   /opt/craftdock/node = Node.js
    //    Vorhandenes wird NIE gelöscht, sondern nach previous-<zeit>/ verschoben (Rückweg bei Fehlern).
    stepStart('install');
    await exec('systemctl stop craftdock 2>/dev/null || true');
    const hasApp = (await exec(`test -d ${INSTALL_DIR}/app && echo yes || echo no`)) === 'yes';
    const hasData = (await exec(`test -d ${INSTALL_DIR}/data && echo yes || echo no`)) === 'yes';
    if (hasApp || hasData) {
      movedPrevious = `${INSTALL_DIR}/previous-${Date.now()}`;
      await exec(`mkdir -p ${movedPrevious}${hasApp ? ` && mv ${INSTALL_DIR}/app ${movedPrevious}/app` : ''}${hasData ? ` && mv ${INSTALL_DIR}/data ${movedPrevious}/data` : ''}`);
      logLine(`Vorhandene Installation gesichert nach ${movedPrevious}`);
    }
    stepProgress('install', 0.3, 'Entpacke Programm …');
    await exec(`mkdir -p ${INSTALL_DIR}/app ${INSTALL_DIR}/data && tar -xzf ${remoteTmp}/app.tar.gz -C ${INSTALL_DIR}/app`);
    if (pkg.data) {
      stepProgress('install', 0.45, 'Entpacke Daten …');
      await exec(`tar -xzf ${remoteTmp}/data.tar.gz -C ${INSTALL_DIR}/data && tar -xzf ${remoteTmp}/db.tar.gz -C ${INSTALL_DIR}/data`);
    }
    stepProgress('install', 0.6, 'Systembenutzer „craftdock" …');
    await exec(`id craftdock >/dev/null 2>&1 || useradd --system --home-dir ${INSTALL_DIR} --shell /usr/sbin/nologin craftdock`);
    // Leeres System: Einrichtungscode, damit nur du (mit dem Link) den Assistenten abschließen kannst
    if (job.mode !== 'data') {
      job.setupCode = require('crypto').randomBytes(12).toString('base64url');
      await exec(`printf '%s' '${job.setupCode}' > ${INSTALL_DIR}/data/setup-token && chmod 600 ${INSTALL_DIR}/data/setup-token`);
    }
    // 1.7.6: Programm + Node.js gehören root, nur die Daten dem Panel (wie install-debian.sh)
    await exec(`chown root:craftdock ${INSTALL_DIR} && chmod 1775 ${INSTALL_DIR} && chown -hR root:root ${INSTALL_DIR}/app ${INSTALL_DIR}/node && chmod -R go-w ${INSTALL_DIR}/app ${INSTALL_DIR}/node && chown -hR craftdock:craftdock ${INSTALL_DIR}/data && chmod 750 ${INSTALL_DIR}/data`);
    // CLI-Helfer (Passwort zurücksetzen etc.) – runuser ist auf jedem Debian vorhanden (sudo nicht immer)
    await exec(`printf '%s\\n' '#!/bin/sh' 'cd ${INSTALL_DIR}/app && exec runuser -u craftdock -- env CRAFTDOCK_DATA=${INSTALL_DIR}/data ${INSTALL_DIR}/node/bin/node src/cli.js "$@"' > /usr/local/bin/craftdock && chmod 755 /usr/local/bin/craftdock`);
    await exec(`rm -rf ${remoteTmp}`);
    remoteTmp = null;
    stepDone('install', `Installiert in ${INSTALL_DIR}/app`);

    // 8. systemd
    stepStart('service');
    const unit = [
      '[Unit]', 'Description=CraftDock Minecraft Panel', 'After=network-online.target', 'Wants=network-online.target', '',
      '[Service]', 'Type=simple', 'User=craftdock', 'Group=craftdock', `WorkingDirectory=${INSTALL_DIR}/app`,
      `ExecStart=${INSTALL_DIR}/node/bin/node ${INSTALL_DIR}/app/src/index.js`,
      `Environment=PORT=${t.panelPort}`, 'Environment=HOST=0.0.0.0', 'Environment=NODE_ENV=production', `Environment=CRAFTDOCK_DATA=${INSTALL_DIR}/data`,
      'Restart=always', 'RestartSec=3', 'KillMode=mixed', 'TimeoutStopSec=120', 'LimitNOFILE=65536', '',
      '[Install]', 'WantedBy=multi-user.target', '',
    ].join('\n');
    await exec(`cat > /etc/systemd/system/craftdock.service <<'CDEOF'\n${unit}CDEOF`);
    await exec('systemctl daemon-reload && systemctl enable craftdock >/dev/null 2>&1 && systemctl restart craftdock');
    // Helfer zum sicheren Herunterfahren/Neustarten des Hosts über das Panel
    await exec(`bash ${INSTALL_DIR}/app/scripts/setup-power.sh ${INSTALL_DIR}/data`).catch((e) => logLine('Hinweis: Helfer zum Herunterfahren nicht eingerichtet – ' + e.message));
    await exec(`bash ${INSTALL_DIR}/app/scripts/setup-smart.sh ${INSTALL_DIR}/data`).catch((e) => logLine('Hinweis: SSD-Überwachung nicht eingerichtet – ' + e.message));
    await exec(`bash ${INSTALL_DIR}/app/scripts/setup-update.sh ${INSTALL_DIR}/data`).catch((e) => logLine('Hinweis: Updates über das Panel nicht eingerichtet – ' + e.message));
    stepDone('service', 'craftdock.service aktiv & startet beim Booten');

    // 9. Firewall
    stepStart('firewall');
    const ufw = await exec('command -v ufw >/dev/null 2>&1 && ufw status | head -1 || echo none');
    if (/Status: active/.test(ufw)) {
      await exec(`ufw allow ${t.panelPort}/tcp && ufw allow 25565:25600/tcp && ufw allow 24454:24500/udp && ufw allow 19132:19140/udp`);
      stepDone('firewall', `ufw: Port ${t.panelPort} + Minecraft-Ports freigegeben`);
    } else stepDone('firewall', 'Keine aktive Firewall (ufw) – nichts zu tun');

    // 10. Test
    stepStart('verify');
    let ok = false;
    for (let i = 0; i < 40 && !ok; i++) {
      const r = await exec(`curl -fs -m 3 http://127.0.0.1:${t.panelPort}/api/auth/status || true`, { sudo: false });
      if (r.includes('setupDone')) ok = true; else { stepProgress('verify', i / 40, 'Warte auf Panel …'); await new Promise((res) => setTimeout(res, 1500)); }
    }
    if (!ok) {
      const logs = await exec('journalctl -u craftdock -n 20 --no-pager || true');
      throw new Error('Panel antwortet nicht. Letzte Logs: ' + logs.split('\n').slice(-5).join(' | '));
    }
    stepDone('verify', 'Panel antwortet ✓');

    // Cloudflare-Tunnel übergeben: lokal abschalten
    if (job.mode === 'data' && job.opts.handoverTunnel && db.data.settings.cloudflare && db.data.settings.cloudflare.enabled) {
      await require('./cloudflare').stop().catch(() => {});
      db.data.settings.cloudflare.enabled = false;
      db.save();
      logLine('Cloudflare-Tunnel wurde an den neuen Server übergeben.');
    }

    job.state = 'done';
    job.result = { url: `http://${t.host}:${t.panelPort}${job.setupCode ? '/#/setup/' + job.setupCode : ''}`, previous: movedPrevious, mode: job.mode };
    logLine('✓ Installation abgeschlossen');
    // Aufheben alter Sicherung ist absichtlich manuell (keine Sackgasse)
  } catch (e) {
    job.state = 'error';
    job.error = e.message;
    const cur = job.steps.find((s) => s.state === 'running');
    if (cur) cur.state = 'error';
    logLine('✗ ' + e.message);
    // Hochgeladenes Paket (Welten, Datenbank) nicht auf dem Ziel liegen lassen (1.12.3)
    if (remoteTmp) {
      try { if (!job.conn) throw new Error(); await exec(`rm -rf ${remoteTmp}`, { timeout: 60e3 }); } catch { logLine(`Hinweis: Auf dem Zielserver liegen noch Reste, bitte löschen: ${remoteTmp}`); }
    }
    // Rückfall: vorherige Installation wiederherstellen
    if (movedPrevious && job.conn) {
      try {
        // Nur das Neue verwerfen, das Alte zurückholen (App und Daten)
        await exec(`rm -rf ${INSTALL_DIR}/app ${INSTALL_DIR}/data; if [ -d ${movedPrevious}/app ]; then mv ${movedPrevious}/app ${INSTALL_DIR}/app; fi; if [ -d ${movedPrevious}/data ]; then mv ${movedPrevious}/data ${INSTALL_DIR}/data; fi; rmdir ${movedPrevious} 2>/dev/null; systemctl restart craftdock || true`);
        logLine('Vorherige Installation wurde wiederhergestellt.');
      } catch {}
    }
  } finally {
    job.ended = Date.now();
    job.password = '';
    if (job.conn) { try { job.conn.end(); } catch {} }
    job.conn = null;
    if (pkg) for (const f of [pkg.main, pkg.data, pkg.db]) if (f) await fsp.rm(f, { force: true }).catch(() => {});
    recalc();
    emit();
  }
}

// Verbindung nur testen (ohne etwas zu ändern)
async function test({ host, port, username, password }) {
  const { Client } = require('ssh2');
  // Eigene Verbindung, nie über „job“: ein laufender Umzug darf davon nichts merken (1.12.3)
  const on = { conn: null, isRoot: false, password };
  try {
    const { conn, fingerprint } = await connect({ host, port, username, password });
    on.conn = conn;
    on.isRoot = (await exec('id -u', { sudo: false, on })) === '0';
    const osr = await exec('cat /etc/os-release', { sudo: false, on });
    const existing = await exec(`test -d ${INSTALL_DIR}/app && echo yes || echo no`, { sudo: false, on });
    return { ok: true, fingerprint, root: on.isRoot, os: ((osr.match(/^PRETTY_NAME="?([^"\n]*)/m) || [])[1]) || '?', existing: existing === 'yes' };
  } finally { if (on.conn) try { on.conn.end(); } catch {} }
}

// Manuelles Paket (für Offline-/Selbstinstallation)
async function exportPackage(withData) {
  job = job && job.state === 'running' ? job : { steps: [], log: [], opts: { handoverTunnel: false } };
  if (withData) await runningServersSave();
  return buildPackage(withData, () => {});
}

// Kompatible Namen für routes-panel.js
const list = () => (job && job.id ? [publicJob()] : []);
const get = (jid) => (job && job.id === jid ? publicJob() : null);

module.exports = { start, test, status: publicJob, exportPackage, STEPS, startDeploy: start, testConnection: test, list, get };
