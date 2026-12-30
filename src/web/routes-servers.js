'use strict';
const express = require('express');
const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const zlib = require('zlib');
const { pipeline } = require('stream/promises');
const db = require('../core/db');
const auth = require('../core/auth');
const { HttpError, safeJoin, dirSize, writeAtomic, fetchJson, id } = require('../core/util');
const { A, srv, requirePerm, reauth } = require('./mw');
const manager = require('../mc/manager');
const loaders = require('../mc/loaders');
const props = require('../mc/properties');
const modrinth = require('../mc/modrinth');
const backups = require('../mc/backups');
const scheduler = require('../mc/scheduler');
const hooks = require('../mc/addonhooks');
const P = require('../core/paths');
const { base: apiBase } = require('../core/apis');

const r = express.Router();
const json = express.json({ limit: '12mb' });

// archiver ab Version 8 ist ein ES-Modul mit Klassen statt Fabrikfunktion – beide Varianten unterstützen
function newZip(opts) {
  const m = require('archiver');
  return typeof m === 'function' ? m('zip', opts) : new m.ZipArchive(opts);
}

function view(inst, user) {
  const c = inst.cfg;
  return {
    ...manager.publicCfg(c), ...inst.summary(),
    loader: loaders.byId[c.type] ? loaders.publicInfo(loaders.byId[c.type]) : null,
    perms: auth.serverPerms(user, c.id),
    cpuLimit: { supported: require('../mc/cpulimit').supported(), total: require('../mc/cpulimit').total(), active: inst.cpuSet ? inst.cpuSet.length : 0 },
  };
}

// ---------- Liste / Erstellen ----------
r.get('/', A(async (req) => auth.visibleServers(req.user).map((c) => view(manager.get(c.id), req.user))));

r.post('/', json, requirePerm('servers.create'), A(async (req) => {
  const cfg = await manager.create(req.body || {}, req.user);
  auth.audit(req.user, 'server.create', { type: cfg.type, version: cfg.mcVersion }, cfg.id);
  return view(manager.get(cfg.id), req.user);
}));

// Eigene JAR / bestehenden Server als ZIP importieren.
// - ?upload=<id>: Datei liegt schon (in Stücken hochgeladen) im Zwischenlager. Dann läuft der Import im Hintergrund
//   und die Oberfläche fragt GET /import/<id> ab – ein großer Import dauert länger, als Cloudflare auf Antwort wartet.
// - ohne: Rohdaten-Upload in einem Stück (kleine Dateien / im Heimnetz)
const importJobs = new Map(); // upload-id -> { userId, state: 'running'|'done'|'error', error, result }
r.put('/import', requirePerm('servers.create'), A(async (req) => {
  const fileName = path.basename(String(req.query.file || 'upload.zip'));
  if (req.query.upload) {
    const staged = await require('./uploads').take(req.user, req.query.upload);
    const jobId = String(req.query.upload);
    const job = { userId: req.user.id, state: 'running' };
    importJobs.set(jobId, job);
    importFrom(staged.path, fileName, req.query, req.user)
      .then((inst) => { job.state = 'done'; job.result = view(inst, req.user); }, (e) => { job.state = 'error'; job.error = e.message || 'Import fehlgeschlagen'; require('../core/apilive').failLate(req.apiStore, 'server.import', job.error); })
      .finally(() => { staged.done(); setTimeout(() => importJobs.delete(jobId), 3600e3).unref(); });
    return { id: jobId, importing: true };
  }
  const tmp = path.join(P.tmp, 'import-' + id(4) + '-' + fileName);
  try {
    await pipeline(req, fs.createWriteStream(tmp));
    return view(await importFrom(tmp, fileName, req.query, req.user), req.user);
  } finally { await fsp.rm(tmp, { force: true }).catch(() => {}); } // nie liegen lassen, auch nicht bei Fehlern
}));
r.get('/import/:id', A(async (req) => {
  const job = importJobs.get(req.params.id);
  if (!job || job.userId !== req.user.id) throw new HttpError(404, 'Import nicht gefunden');
  return { state: job.state, error: job.error, server: job.result };
}));
async function importFrom(src, fileName, query, user) {
  // Erst das Archiv prüfen, dann den Server anlegen. Geht danach etwas schief, verschwindet der halbe Server wieder (1.12.3)
  const zip = /\.jar$/i.test(fileName) ? null : await require('../mc/extract').openChecked(src);
  let made = null;
  try { return await importInto(src, fileName, query, user, zip, (inst) => { made = inst; }); } catch (e) {
    if (made) await manager.discard(made);
    throw e;
  } finally { if (zip) try { zip.zip.close(); } catch {} }
}
async function importInto(src, fileName, query, user, zip, created) {
  const name = String(query.name || 'Importierter Server').slice(0, 48);
  const cfg = await manager.create({ type: 'custom', name, eula: query.eula === '1', version: query.version || '', memoryMax: Number(query.memory) || 2048, jarUpload: 'server.jar' }, user);
  const inst = manager.get(cfg.id);
  created(inst);
  await inst.waitFor(['offline'], 30e3);
  if (/\.jar$/i.test(fileName)) {
    await fsp.copyFile(src, path.join(inst.dir, 'server.jar'));
  } else {
    await require('../mc/extract').unzipTo(zip, inst.dir);
    // Wenn alles in einem Unterordner liegt, eine Ebene hochziehen
    const ents = await fsp.readdir(inst.dir);
    const real = ents.filter((e) => !['eula.txt', 'server.properties', '.craftdock'].includes(e));
    if (real.length === 1 && (await fsp.stat(path.join(inst.dir, real[0]))).isDirectory()) {
      const sub = path.join(inst.dir, real[0]);
      for (const e of await fsp.readdir(sub)) await fsp.rename(path.join(sub, e), path.join(inst.dir, e)).catch(() => {});
      await fsp.rm(sub, { recursive: true, force: true });
    }
    // Start-JAR erraten + Software erkennen
    const files = await fsp.readdir(inst.dir);
    const args = await loaders.argsFromRunScript(inst.dir);
    if (args) cfg.launch = { args };
    else {
      const jar = files.find((f) => /^(paper|purpur|folia|spigot|server|fabric-server-launch|quilt-server-launch|forge-.*|minecraft_server.*|velocity.*|waterfall.*|BungeeCord)\.?.*\.jar$/i.test(f) && !/installer/i.test(f)) || files.find((f) => f.endsWith('.jar'));
      cfg.launch = { jar: jar || 'server.jar' };
    }
    if (fs.existsSync(path.join(inst.dir, 'mods'))) cfg.detectedAddons = 'mods';
  }
  cfg.installed = true;
  db.save();
  auth.audit(user, 'server.import', { file: fileName }, cfg.id);
  return inst;
}

// ---------- Einzelner Server ----------
r.get('/:sid', srv(), A(async (req) => {
  // Zuerst die Web-Links prüfen: dabei wird eine verwaiste Karten-Freigabe zurückgesetzt
  const webLinks = await hooks.webLinks(req.inst).catch(() => []);
  const v = view(req.inst, req.user);
  v.webLinks = webLinks;
  if (webLinks.length) v.publicBase = publicUrl(); // für den öffentlichen Karten-Link (leer = Adresse im Browser)
  v.dir = req.inst.dir;
  return v;
}));

const EDITABLE = ['name', 'memoryMax', 'memoryMin', 'flags', 'jvmArgs', 'serverArgs', 'javaMajor', 'javaPath', 'autoStart', 'autoRestart', 'autoUpdate', 'sleep', 'backup', 'color', 'icon', 'notes', 'port', 'bindIp', 'group', 'eula', 'mapPublic', 'address', 'extractMaxGB', 'cpuCores'];
r.patch('/:sid', json, srv('settings'), A(async (req) => {
  const c = req.inst.cfg;
  const b = req.body || {};
  for (const k of EDITABLE) {
    if (!(k in b)) continue;
    let v = b[k];
    if (k === 'name') v = String(v).slice(0, 48).trim() || c.name;
    if (k === 'memoryMax') v = Math.max(256, Math.min(Number(v) || 2048, Math.floor(require('os').totalmem() / 1048576)));
    if (k === 'memoryMin') v = Math.max(0, Number(v) || 0);
    // CPU-Kerne (1.7.5): 0 = unbegrenzt; alle Kerne zählen ebenfalls als unbegrenzt
    if (k === 'cpuCores') { v = Math.floor(Number(v) || 0); if (v < 0) v = 0; if (v >= require('../mc/cpulimit').total()) v = 0; }
    if (k === 'port') {
      v = Number(v);
      if (!(v > 0 && v < 65536)) throw new HttpError(400, 'Ungültiger Port');
      if (v !== c.port && manager.usedPorts(c.id).has(v)) throw new HttpError(409, `Port ${v} wird bereits verwendet`);
      // … auch nicht von diesem Server selbst (RCON, Add-on-Ports, eigene Ports)
      const own = [c.rconPort, ...Object.values(c.extraPorts || {}), ...(c.customPorts || []).map((x) => x.port)].map(Number);
      if (v !== c.port && own.includes(v)) throw new HttpError(409, `Port ${v} nutzt dieser Server schon für etwas anderes (RCON, Add-on oder eigener Port)`);
    }
    if (k === 'bindIp') {
      if (!require('../core/util').isBindIp(v)) throw new HttpError(400, 'Ungültige Bind-IP – nur IP-Adresse (z. B. 192.168.1.10), localhost oder Rechnername mit Punkt – leer = alle Netzwerkkarten');
      v = String(v || '').trim();
    }
    if (k === 'javaMajor') v = require('../core/util').cleanJavaMajor(v);
    // Programmdatei und Server-Argumente bestimmen, was gestartet wird – nur Admins; Java-Optionen geprüft (1.8.0)
    if ((k === 'javaPath' || k === 'serverArgs') && (v || '') !== (c[k] || '') && !auth.isAdmin(req.user)) throw new HttpError(403, k === 'javaPath' ? 'Einen eigenen Java-Pfad können nur Admins setzen' : 'Server-Argumente können nur Admins ändern');
    if (k === 'jvmArgs') { v = String(v || ''); if (!auth.isAdmin(req.user)) require('../core/util').checkJvmArgs(v); }
    if (k === 'sleep') v = { enabled: !!v.enabled, idleMinutes: Math.max(1, Number(v.idleMinutes) || 15), motd: v.motd ? String(v.motd).slice(0, 120) : undefined };
    if (k === 'mapPublic') v = !!v;
    if (k === 'extractMaxGB') v = Math.max(2, Math.min(10, Math.round(Number(v) || 10)));
    // Eigene Verbindungsadresse (Alias), z. B. "mc.example.de" oder "play.example.de:25570"
    if (k === 'address') {
      v = String(v || '').trim().replace(/^[a-z]+:\/\//i, '').replace(/\/+$/, '');
      if (v && !/^[A-Za-z0-9.-]{1,253}(:\d{1,5})?$/.test(v)) throw new HttpError(400, 'Ungültige Adresse – erlaubt sind Domain oder IP, optional mit :Port (z. B. mc.example.de)');
    }
    if (k === 'backup') v = { keep: Math.max(1, Math.min(200, Number(v.keep) || 10)), keepOverride: !!v.keepOverride, exclude: Array.isArray(v.exclude) ? v.exclude.map(String).slice(0, 50) : [] };
    c[k] = v;
  }
  db.save();
  // läuft der Server, gilt die neue Kern-Grenze sofort
  if ('cpuCores' in b && req.inst.proc) await require('../mc/cpulimit').applyLive(req.inst);
  auth.audit(req.user, 'server.settings', Object.keys(b), c.id);
  require('../core/bus').emit('servers');
  return view(req.inst, req.user);
}));

// ---------- Eigene Ports (1.6.0, aus CraftDock Cloud): z. B. für Voice-Chat, Votifier, Webkarten-Plugins ----------
// Nacheinander vergeben, damit zwei schnelle Klicks nie denselben Port bekommen
let portQueue = Promise.resolve();
const serialPorts = (fn) => { const p = portQueue.then(fn, fn); portQueue = p.catch(() => {}); return p; };
r.post('/:sid/ports', json, srv('settings'), A(async (req) => serialPorts(async () => {
  const c = req.inst.cfg;
  const b = req.body || {};
  // eslint-disable-next-line no-control-regex
  const name = String(b.name || '').replace(/[\u0000-\u001f]/g, '').trim().slice(0, 32);
  if (!name) throw new HttpError(400, 'Bitte einen Namen angeben (z. B. „Voice-Chat“)');
  const proto = ['tcp', 'udp', 'both'].includes(b.proto) ? b.proto : 'tcp';
  c.customPorts = c.customPorts || [];
  if (c.customPorts.length >= 20) throw new HttpError(409, 'Höchstens 20 eigene Ports pro Server');
  const taken = new Set([...manager.usedPorts(), c.port, c.rconPort, ...Object.values(c.extraPorts || {}), ...c.customPorts.map((x) => x.port)].map(Number));
  let port;
  if (b.port !== undefined && b.port !== null && b.port !== '') {
    // Selbst gewählt: muss frei sein (kein anderer Server, kein anderes Programm)
    port = Number(b.port);
    if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new HttpError(400, 'Port muss zwischen 1024 und 65535 liegen');
    if (taken.has(port)) throw new HttpError(409, `Port ${port} wird schon von einem Server verwendet`);
    if (!(await require('../core/util').portFree(port, '0.0.0.0', proto === 'udp'))) throw new HttpError(409, `Port ${port} ist auf diesem Rechner schon belegt`);
  } else {
    port = await manager.allocPort(Math.min(65000, c.port + 1), { udp: proto === 'udp', avoid: [...taken] });
  }
  const entry = { id: id(3), name, proto, port, createdAt: Date.now() };
  c.customPorts.push(entry);
  db.save();
  require('../core/bus').emit('servers');
  auth.audit(req.user, 'server.port.add', { name, port, proto }, req.inst.id);
  return { ports: c.customPorts };
})));
r.delete('/:sid/ports/:pid', srv('settings'), A(async (req) => serialPorts(async () => {
  const c = req.inst.cfg;
  const gone = (c.customPorts || []).find((x) => x.id === String(req.params.pid));
  if (!gone) throw new HttpError(404, 'Port nicht gefunden');
  c.customPorts = c.customPorts.filter((x) => x !== gone);
  db.save();
  require('../core/bus').emit('servers');
  auth.audit(req.user, 'server.port.remove', { name: gone.name, port: gone.port }, req.inst.id);
  return { ports: c.customPorts };
})));

r.delete('/:sid', json, srv('delete'), A(async (req) => {
  reauth(req, (req.body || {}).password);
  const name = req.inst.cfg.name;
  await manager.remove(req.inst, req.user);
  auth.audit(req.user, 'server.delete', { name }, req.params.sid);
  require('./logshare').sweepSoon(); // geteilte Logs des Servers gleich mit weg
  return { ok: true, trash: true };
}));

r.post('/:sid/clone', json, requirePerm('servers.create'), srv('files.read'), A(async (req) => {
  const src = req.inst;
  if (src.active) throw new HttpError(409, 'Bitte den Server vor dem Duplizieren stoppen');
  manager.assertIdle(src);
  const c = src.cfg;
  const cfg = { ...structuredClone(c), id: id(4), name: String((req.body || {}).name || c.name + ' (' + require('../core/i18n').tr('Kopie') + ')').slice(0, 48), createdAt: Date.now(), ownerId: req.user.id, lastPid: null, extraPorts: {}, customPorts: [], sleepOnBoot: false, rconPassword: require('../core/util').token(18) }; // Kopie bekommt keine eigenen Ports (wären doppelt)
  cfg.port = await manager.allocPort(c.port + 1);
  cfg.rconPort = await manager.allocPort(35565, { avoid: [cfg.port] });
  // Erst unter anderem Namen kopieren: Bricht es ab, räumt der nächste Panel-Start den Rest weg (manager.boot, 1.12.3)
  const part = P.server(cfg.id) + '.clone-part';
  try {
    await fsp.cp(src.dir, part, { recursive: true });
    await fsp.rename(part, P.server(cfg.id));
  } catch (e) { await fsp.rm(part, { recursive: true, force: true }).catch(() => {}); throw e; }
  db.data.servers.push(cfg);
  auth.grantCreated(req.user, cfg.id);
  db.save();
  const { Instance } = require('../mc/instance');
  manager.instances.set(cfg.id, new Instance(cfg));
  require('../core/bus').emit('servers');
  auth.audit(req.user, 'server.clone', { from: c.id }, cfg.id);
  return view(manager.get(cfg.id), req.user);
}));

// ---------- Steuerung ----------
r.post('/:sid/power', json, srv('power'), A(async (req) => {
  const { action } = req.body || {};
  const i = req.inst;
  if (action === 'start') await i.start(req.user.username);
  else if (action === 'stop') i.stop('manual');
  else if (action === 'restart') i.restart(req.user.username);
  else if (action === 'kill') i.kill();
  else throw new HttpError(400, 'Unbekannte Aktion');
  if (action === 'restart' || action === 'start') { i.cfg.needsRestart = null; db.save(); }
  auth.audit(req.user, 'server.' + action, {}, i.id);
  return { ok: true, state: i.state };
}));

r.post('/:sid/command', json, srv('console.write'), A(async (req) => {
  const cmd = String((req.body || {}).command || '').slice(0, 1000);
  req.inst.command(cmd, req.user.username);
  if (!/^\/?(minecraft:)?(say|tell|msg|w|me|teammsg|tm|tellraw)\b/i.test(cmd)) auth.audit(req.user, 'server.command', { cmd: cmd.slice(0, 200) }, req.inst.id);
  return { ok: true };
}));

r.get('/:sid/console', srv('console.read'), (req, res) => {
  const after = Number(req.query.after) || 0;
  res.json(req.inst.console.filter((e) => e.seq > after).slice(-1500));
});
r.get('/:sid/metrics', srv(), (req, res) => res.json(req.inst.metrics.query(String(req.query.range || '15m'))));
r.get('/:sid/events', srv(), (req, res) => {
  const types = req.query.types ? String(req.query.types).split(',') : null;
  const chat = auth.has(req.user, 'console.read', req.inst.id); // Chat nur mit Konsolen-Recht (1.12.3)
  res.json(req.inst.events.filter((e) => (!types || types.includes(e.type)) && (chat || e.type !== 'chat')).slice(-300));
});

// ---------- Software ----------
// Backup vor Update/Wechsel: vom Benutzer gewählt (Häkchen), sonst laut Einstellung
const backupChoice = (b) => (b && b.backup === false ? false : b && b.backup === true ? true : undefined);
r.post('/:sid/software', json, srv('settings'), A(async (req) => {
  const { type, version, build, backup } = req.body || {};
  if (type && !Object.hasOwn(loaders.byId, String(type))) throw new HttpError(400, 'Unbekannte Software');
  const { cleanVersion } = require('../core/util');
  cleanVersion(version); cleanVersion(build, 'Build');
  manager.assertIdle(req.inst);
  auth.audit(req.user, 'server.software', { type, version, build }, req.inst.id);
  manager.changeSoftware(req.inst, { type, version, build, backup: backupChoice({ backup }) }, req.user).catch(() => {});
  return { ok: true };
}));
r.post('/:sid/update', json, srv('settings'), A(async (req) => {
  const u = req.inst.cfg.updateAvailable;
  if (!u) throw new HttpError(400, 'Kein Update verfügbar');
  const backup = backupChoice(req.body);
  if (req.inst.proc) {
    req.inst.cfg.pendingUpdate = { build: u.build, backup };
    db.save();
    return { ok: true, pending: true };
  }
  manager.assertIdle(req.inst);
  manager.changeSoftware(req.inst, { build: u.build, backup }, req.user).then(() => { req.inst.cfg.updateAvailable = null; db.save(); }).catch(() => {});
  auth.audit(req.user, 'server.update', { build: u.build, backup: backup !== false }, req.inst.id);
  return { ok: true };
}));
// Update-Hinweis ausblenden (gilt für alle) – erscheint wieder, sobald ein noch neuerer Build kommt
r.post('/:sid/update/dismiss', srv('settings'), A(async (req) => {
  const u = req.inst.cfg.updateAvailable;
  if (!u) return { ok: true };
  req.inst.cfg.updateDismissed = String(u.build);
  db.save();
  auth.audit(req.user, 'server.updateDismiss', { build: u.build }, req.inst.id);
  require('../core/bus').emit('servers');
  return { ok: true };
}));
r.post('/:sid/rollback', json, srv('settings'), A(async (req) => {
  const p = req.inst.cfg.previousSoftware;
  if (!p) throw new HttpError(400, 'Keine vorherige Version bekannt');
  manager.assertIdle(req.inst);
  manager.changeSoftware(req.inst, { type: p.type, version: p.mcVersion, build: p.build, backup: backupChoice(req.body) }, req.user).catch(() => {});
  return { ok: true };
}));
r.get('/:sid/builds', srv(), A(async (req) => {
  const l = loaders.byId[req.inst.cfg.type];
  return l ? (await l.builds(req.inst.cfg.mcVersion)).slice(0, 60) : [];
}));

// Crash-Doktor: Ein-Klick-Lösungen
r.post('/:sid/fix', json, srv('settings'), A(async (req) => {
  const i = req.inst, c = i.cfg;
  const { type, major } = req.body || {};
  if (type === 'java') { c.javaPath = null; c.javaMajor = major === 'auto' ? null : require('../core/util').cleanJavaMajor(major); }
  else if (type === 'port') { c.port = await manager.allocPort(c.port + 1, { exceptId: c.id }); c.rconPort = await manager.allocPort(35565, { exceptId: c.id, avoid: [c.port] }); }
  else if (type === 'ram') {
    // Dem Rechner selbst bleibt immer etwas übrig (1.12.3)
    const total = Math.floor(require('os').totalmem() / 1048576);
    const max = Math.floor((total - Math.max(1024, total * 0.1)) / 256) * 256;
    if (c.memoryMax >= max) throw new HttpError(400, 'Mehr RAM geht nicht – der Rechner hat nicht mehr');
    c.memoryMax = Math.min(max, Math.round((c.memoryMax * 1.5) / 256) * 256);
  }
  else if (type === 'eula') c.eula = true;
  else if (type === 'jvm') { c.jvmArgs = ''; c.flags = 'aikar'; }
  else if (type === 'none') { /* nur Hinweis ausblenden */ }
  else if (type === 'reinstall') { manager.assertIdle(i); manager.reinstall(i).catch(() => {}); db.save(); return { ok: true }; }
  else if (type === 'disableMod') {
    // Vom Crash-Doktor erkannter Client-Mod: umkehrbar deaktivieren (Recht "addons" nötig, Server muss aus sein)
    if (!auth.has(req.user, 'addons', i.id)) throw new HttpError(403, 'Dafür brauchst du das Recht „Mods & Plugins installieren"');
    const also = Array.isArray(req.body.also) ? req.body.also.slice(0, 20) : [];
    const list = [{ file: String(req.body.file || ''), title: req.body.title, reason: 'Crash-Doktor: Client-Mod hat den Absturz verursacht' },
      ...also.map((d) => ({ file: String(d.file || ''), title: d.title, reason: `Crash-Doktor: braucht ${req.body.title}` }))];
    const done = await require('../mc/clientmods').disable(i, list, req.user.username);
    if (!done.length) throw new HttpError(404, 'Mod-Datei nicht gefunden (schon entfernt oder deaktiviert?)');
    i.panel(`Crash-Doktor: ${done.map((d) => d.title).join(', ')} deaktiviert`);
    // Nur diesen Punkt aus dem Crash-Bericht entfernen – weitere erkannte Mods bleiben mit ihrem Knopf sichtbar
    if (i.lastCrash && Array.isArray(i.lastCrash.findings)) {
      i.lastCrash.findings = i.lastCrash.findings.filter((f) => !(f.fix && f.fix.type === 'disableMod' && f.fix.file === req.body.file));
      if (i.lastCrash.findings.some((f) => f.fix && f.fix.type === 'disableMod')) { db.save(); return { ok: true, remaining: true }; }
    }
  }
  else if (type === 'clientScan') { return { ok: true }; } // wird in der Oberfläche geöffnet
  else if (type === 'loaderBuild') {
    // Fabric/Quilt-Modpack verlangt einen bestimmten Loader-Build: nur den Build wechseln (Welten/Mods bleiben)
    const build = String(req.body.build || '').trim();
    if (!/^[0-9][\w.+-]{0,40}$/.test(build)) throw new HttpError(400, 'Ungültiger Build');
    if (i.proc) throw new HttpError(409, 'Bitte zuerst den Server stoppen');
    const l = loaders.byId[c.type];
    const builds = l ? await l.builds(c.mcVersion).catch(() => null) : null;
    if (Array.isArray(builds) && builds.length && !builds.some((b) => String(b.id) === build)) throw new HttpError(404, `Loader-Build ${build} ist nicht verfügbar`);
    i.lastCrash = null;
    // Build festhalten: keine Update-Hinweise/Auto-Updates mehr, bis jemand selbst einen anderen Build wählt
    c.buildPinned = { build, reason: 'Vom Modpack verlangt (Crash-Doktor)', at: Date.now() };
    c.updateAvailable = null;
    c.pendingUpdate = null;
    db.save();
    auth.audit(req.user, 'server.fix', { type, build }, i.id);
    manager.changeSoftware(i, { build, backup: false }, req.user).catch(() => {});
    return { ok: true };
  }
  else throw new HttpError(400, 'Unbekannte Lösung');
  i.lastCrash = null;
  db.save();
  auth.audit(req.user, 'server.fix', { type }, i.id);
  if (i.state === 'crashed') i.setState('offline');
  return { ok: true };
}));

// ---------- Dateien ----------
// Das RCON-Passwort wird nie an den Browser ausgeliefert (sonst könnten Nutzer ohne
// Konsolenrecht darüber Befehle ausführen). CraftDock setzt es beim Start ohnehin neu.
// Auch bei anderer Schreibweise (Windows unterscheidet Groß/klein nicht) oder über einen Link (1.8.0)
const isSecretFile = (inst, abs) => {
  const real = (x) => { try { return fs.realpathSync.native(x); } catch { return path.resolve(x); } };
  const norm = (x) => (process.platform === 'win32' ? x.toLowerCase() : x);
  const f = norm(real(abs));
  if (f === norm(real(path.join(inst.dir, 'server.properties')))) return true;
  // Auch frühere Versionen der Datei enthalten das Passwort (1.10.0)
  return /^\.craftdock\/history\/[^/]*server\.properties(\/|$)/i.test(path.relative(norm(real(inst.dir)), f).replace(/\\/g, '/'));
};
const maskSecrets = (t) => t.replace(/^(rcon\.password=).*$/m, '$1•••••••• (' + require('../core/i18n').tr('von CraftDock verwaltet') + ')');
const TEXT_EXT = /\.(txt|properties|json|json5|ya?ml|toml|cfg|conf|ini|log|md|sh|bat|cmd|js|mcmeta|mcfunction|sk|csv|xml|html|css|lang|secret|snbt|env|gitignore|list)$/i;
async function isText(abs, size) {
  if (TEXT_EXT.test(abs)) return true;
  if (size > 2 * 1048576) return false;
  const fd = await fsp.open(abs, 'r');
  const buf = Buffer.alloc(Math.min(size, 4096));
  await fd.read(buf, 0, buf.length, 0);
  await fd.close();
  return !buf.includes(0);
}

r.get('/:sid/files', srv('files.read'), A(async (req) => {
  const rel = String(req.query.path || '');
  const abs = safeJoin(req.inst.dir, rel);
  const ents = await fsp.readdir(abs, { withFileTypes: true });
  const out = [];
  for (const e of ents) {
    if (PART_RE.test(e.name)) continue; // halbfertige Uploads nicht anzeigen
    const st = await fsp.stat(path.join(abs, e.name)).catch(() => null);
    if (!st) continue;
    out.push({ name: e.name, dir: st.isDirectory(), size: st.size, mtime: st.mtimeMs, text: !st.isDirectory() && TEXT_EXT.test(e.name) });
  }
  out.sort((a, b) => (b.dir - a.dir) || a.name.localeCompare(b.name, 'de', { numeric: true }));
  return { path: rel.replace(/\\/g, '/').replace(/^\/+|\/+$/g, ''), entries: out };
}));

r.get('/:sid/files/read', srv('files.read'), A(async (req) => {
  const abs = safeJoin(req.inst.dir, String(req.query.path || ''));
  const st = await fsp.stat(abs);
  if (st.isDirectory()) throw new HttpError(400, 'Ist ein Ordner');
  if (st.size > 8 * 1048576) throw new HttpError(413, 'Datei ist zu groß für den Editor (max. 8 MB) – bitte herunterladen');
  if (!(await isText(abs, st.size))) throw new HttpError(415, 'Binärdatei – kann nicht im Editor geöffnet werden');
  let content = await fsp.readFile(abs, 'utf8');
  if (isSecretFile(req.inst, abs)) content = maskSecrets(content);
  return { content, size: st.size, mtime: st.mtimeMs };
}));

r.put('/:sid/files/write', json, srv('files.write'), A(async (req) => {
  const rel = String(req.query.path || '');
  const abs = safeJoin(req.inst.dir, rel);
  const { content, mtime } = req.body || {};
  // Konflikterkennung: Datei wurde zwischenzeitlich verändert
  if (mtime) {
    const st = await fsp.stat(abs).catch(() => null);
    if (st && Math.abs(st.mtimeMs - mtime) > 1 && !req.query.force) throw new HttpError(409, 'Die Datei wurde inzwischen von jemand anderem geändert');
  }
  // Vorherige Version als Kopie aufheben (Rückgängig über Versionen)
  if (fs.existsSync(abs)) {
    const hist = path.join(req.inst.dir, '.craftdock', 'history', rel.replace(/[\\/]/g, '__'));
    await fsp.mkdir(hist, { recursive: true });
    await fsp.copyFile(abs, path.join(hist, Date.now() + '.bak'));
    const vers = (await fsp.readdir(hist)).sort();
    for (const v of vers.slice(0, Math.max(0, vers.length - 15))) await fsp.rm(path.join(hist, v), { force: true });
  }
  await fsp.mkdir(path.dirname(abs), { recursive: true });
  let text = String(content ?? '');
  // Maskiertes RCON-Passwort beim Speichern durch das echte ersetzen
  if (isSecretFile(req.inst, abs)) text = text.replace(/^rcon\.password=.*$/m, `rcon.password=${req.inst.cfg.rconPassword}`);
  await writeAtomic(abs, text);
  auth.audit(req.user, 'files.write', { path: rel }, req.inst.id);
  return { ok: true, mtime: (await fsp.stat(abs)).mtimeMs };
}));

r.get('/:sid/files/history', srv('files.read'), A(async (req) => {
  const rel = String(req.query.path || '');
  const hist = path.join(req.inst.dir, '.craftdock', 'history', rel.replace(/[\\/]/g, '__'));
  const vers = await fsp.readdir(hist).catch(() => []);
  if (req.query.version) {
    const v = path.basename(String(req.query.version));
    const txt = await fsp.readFile(path.join(hist, v), 'utf8');
    return { content: isSecretFile(req.inst, path.join(hist, v)) || isSecretFile(req.inst, safeJoin(req.inst.dir, rel)) ? maskSecrets(txt) : txt };
  }
  return vers.sort().reverse().map((v) => ({ id: v, t: Number(v.replace('.bak', '')) }));
}));

r.put('/:sid/files/upload', srv('files.write'), A(async (req) => {
  const rel = String(req.query.path || '');
  const abs = safeJoin(req.inst.dir, rel);
  await fsp.mkdir(path.dirname(abs), { recursive: true });
  const tmp = abs + '.upload-' + id(3);
  // Wie beim Hochladen in Stücken: genug Platz lassen und nicht mehr annehmen, als die Platte hergibt (1.8.0)
  const st = await fsp.statfs(req.inst.dir).catch(() => null);
  const room = st ? st.bavail * st.bsize - 2 * 1024 ** 3 : Infinity;
  const len = Number(req.headers['content-length']) || 0;
  if (len && len > room) throw new HttpError(507, 'Nicht genug Speicherplatz für diese Datei');
  let got = 0;
  const guard = new (require('stream').Transform)({ transform(c, _e, cb) { got += c.length; if (got > room) return cb(new HttpError(507, 'Nicht genug Speicherplatz für diese Datei')); cb(null, c); } });
  try {
    await pipeline(req, guard, fs.createWriteStream(tmp));
    await fsp.rename(tmp, abs);
  } catch (e) { await fsp.rm(tmp, { force: true }).catch(() => {}); throw e; }
  auth.audit(req.user, 'files.upload', { path: rel }, req.inst.id);
  return { ok: true };
}));

// Große Dateien in Stücken (Cloudflare lässt nur ~100 MB pro Anfrage durch). Die Stücke landen in
// „.cd-upload-<id>.part“ neben dem Ziel; ein wiederholtes Stück überschreibt ab seinem Anfang. Erst das letzte
// Stück benennt die Datei um. Liegen gebliebene Reste (abgebrochene Uploads) räumt der nächste Upload ab 24 h weg.
const PART_RE = /^\.cd-upload-[a-z0-9]{8,40}\.part$/;
async function sweepParts(dir) {
  for (const n of await fsp.readdir(dir).catch(() => [])) {
    if (!PART_RE.test(n)) continue;
    const st = await fsp.stat(path.join(dir, n)).catch(() => null);
    if (st && Date.now() - st.mtimeMs > 24 * 3600e3) await fsp.rm(path.join(dir, n), { force: true }).catch(() => {});
  }
}
r.put('/:sid/files/upload-chunk', srv('files.write'), A(async (req) => {
  const rel = String(req.query.path || '');
  const abs = safeJoin(req.inst.dir, rel);
  const uid = String(req.query.id || '');
  const offset = Number(req.query.offset), total = Number(req.query.total);
  if (!/^[a-z0-9]{8,40}$/.test(uid)) throw new HttpError(400, 'Ungültige Upload-Kennung');
  if (!Number.isSafeInteger(offset) || !Number.isSafeInteger(total) || offset < 0 || offset > total) throw new HttpError(400, 'Ungültiger Abschnitt');
  if (PART_RE.test(path.basename(abs))) throw new HttpError(400, 'Ungültiger Dateiname');
  const dir = path.dirname(abs);
  const part = path.join(dir, `.cd-upload-${uid}.part`);
  if (offset === 0) {
    // Passt die ganze Datei auf die Festplatte? (mit 2 GB Reserve, damit Server und Backups weiterlaufen)
    const st = await fsp.statfs(req.inst.dir).catch(() => null);
    if (st && st.bavail * st.bsize - total < 2 * 1024 ** 3) throw new HttpError(507, 'Nicht genug Speicherplatz für diese Datei');
    await fsp.mkdir(dir, { recursive: true });
    await sweepParts(dir);
    await fsp.writeFile(part, '');
  } else {
    const st = await fsp.stat(part).catch(() => null);
    if (!st) throw new HttpError(409, 'Upload nicht mehr vorhanden – bitte noch einmal hochladen');
    if (offset > st.size) throw new HttpError(409, 'Ein Stück fehlt – bitte noch einmal hochladen');
    if (offset < st.size) await fsp.truncate(part, offset); // Stück wird wiederholt
  }
  await pipeline(req, fs.createWriteStream(part, { flags: 'a' }));
  const size = (await fsp.stat(part)).size;
  if (size > total) { await fsp.rm(part, { force: true }).catch(() => {}); throw new HttpError(400, 'Mehr Daten als angekündigt'); }
  if (size < total) return { ok: true, received: size };
  await fsp.rename(part, abs);
  auth.audit(req.user, 'files.upload', { path: rel }, req.inst.id);
  return { ok: true, received: size, done: true };
}));

// ZIP direkt in die Antwort streamen. server.properties wird nur maskiert eingepackt.
// items: [{ abs, name }] – name = Pfad im Archiv ('' = Inhalt direkt in die Wurzel)
async function sendZip(req, res, items, zipName) {
  const archive = newZip({ zlib: { level: 5 } }); // vor den Headern erzeugen: Fehler hier = normale Fehlermeldung
  const props = path.resolve(req.inst.dir, 'server.properties');
  res.setHeader('Content-Type', 'application/zip');
  res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(zipName)}.zip`);
  // Dateien, die während des Packens verschwinden (Logs, Sperrdateien), nur überspringen
  archive.on('warning', (e) => console.warn('[ZIP]', e.message));
  archive.on('error', (e) => { console.error('[ZIP]', e.message); res.destroy(e); });
  res.on('close', () => { if (!res.writableFinished) archive.abort(); }); // Abbruch im Browser
  archive.pipe(res);
  for (const it of items) {
    const st = await fsp.stat(it.abs).catch(() => null);
    if (!st) continue;
    if (st.isDirectory()) {
      archive.directory(it.abs, it.name || false, (entry) => (/server\.properties/i.test(path.resolve(it.abs, entry.name)) && isSecretFile(req.inst, path.resolve(it.abs, entry.name)) ? false : entry));
      if (path.resolve(it.abs) === path.resolve(req.inst.dir) && fs.existsSync(props)) archive.append(maskSecrets(await fsp.readFile(props, 'utf8')), { name: path.posix.join(it.name || '', 'server.properties') });
    } else if (isSecretFile(req.inst, it.abs)) {
      archive.append(maskSecrets(await fsp.readFile(it.abs, 'utf8')), { name: it.name });
    } else {
      archive.file(it.abs, { name: it.name });
    }
  }
  await archive.finalize();
}

// Mehrere markierte Dateien/Ordner als ein ZIP: erst Auftrag anlegen (POST), dann per Link laden (GET).
// So bleibt die Auswahl beliebig groß, ohne an URL-Längen zu scheitern.
const zipTickets = new Map();
r.post('/:sid/files/zip-ticket', json, srv('files.read'), A(async (req) => {
  const dir = String((req.body || {}).dir || '');
  const paths = [].concat((req.body || {}).paths || []).map(String).slice(0, 5000);
  if (!paths.length) throw new HttpError(400, 'Nichts ausgewählt');
  for (const p of paths) safeJoin(req.inst.dir, p); // Pfade prüfen
  for (const [k, t] of zipTickets) if (t.expires < Date.now()) zipTickets.delete(k);
  const ticket = id(12);
  zipTickets.set(ticket, { sid: req.inst.id, userId: req.user.id, dir, paths, expires: Date.now() + 60e3 });
  return { ticket };
}));
r.get('/:sid/files/zip', srv('files.read'), A(async (req, res) => {
  const t = zipTickets.get(String(req.query.ticket || ''));
  if (!t || t.sid !== req.inst.id || t.userId !== req.user.id || t.expires < Date.now()) throw new HttpError(410, 'Download-Link abgelaufen – bitte erneut versuchen');
  zipTickets.delete(String(req.query.ticket));
  const base = safeJoin(req.inst.dir, t.dir);
  const items = t.paths.map((p) => { const abs = safeJoin(req.inst.dir, p); return { abs, name: path.relative(base, abs).replace(/\\/g, '/') }; });
  const zipName = (t.paths.length === 1 ? path.basename(t.paths[0]) : (t.dir ? path.basename(t.dir) : req.inst.cfg.name) + '-auswahl').replace(/[\\/:*?"<>|]+/g, '_');
  auth.audit(req.user, 'files.download', { paths: t.paths.slice(0, 50), count: t.paths.length }, req.inst.id);
  await sendZip(req, res, items, zipName);
}));

r.get('/:sid/files/download', srv('files.read'), A(async (req, res) => {
  const rel = String(req.query.path || '');
  const abs = safeJoin(req.inst.dir, rel);
  const st = await fsp.stat(abs);
  const name = path.basename(abs) || req.inst.cfg.name;
  if (st.isDirectory()) {
    const zipName = path.resolve(abs) === path.resolve(req.inst.dir) ? req.inst.cfg.name.replace(/[\\/:*?"<>|]+/g, '_') : name;
    await sendZip(req, res, [{ abs, name: '' }], zipName);
    return;
  }
  // Nur Bilder dürfen im Browser angezeigt werden; alles andere ist ein Download ohne Skript-Ausführung (1.8.0)
  const IMG = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp' };
  const img = IMG[path.extname(name).slice(1).toLowerCase()];
  const inline = !!req.query.inline && !!img;
  res.setHeader('Content-Type', inline ? img : 'application/octet-stream');
  res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
  res.setHeader('Content-Disposition', `${inline ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(name)}`);
  if (isSecretFile(req.inst, abs)) return res.end(maskSecrets(await fsp.readFile(abs, 'utf8')));
  res.setHeader('Content-Length', st.size);
  await pipeline(fs.createReadStream(abs), res);
}));

r.post('/:sid/files/mkdir', json, srv('files.write'), A(async (req) => {
  await fsp.mkdir(safeJoin(req.inst.dir, req.body.path), { recursive: true });
  return { ok: true };
}));
r.post('/:sid/files/create', json, srv('files.write'), A(async (req) => {
  const abs = safeJoin(req.inst.dir, req.body.path);
  if (fs.existsSync(abs)) throw new HttpError(409, 'Existiert bereits');
  await fsp.mkdir(path.dirname(abs), { recursive: true });
  await fsp.writeFile(abs, '');
  return { ok: true };
}));
r.post('/:sid/files/rename', json, srv('files.write'), A(async (req) => {
  const from = safeJoin(req.inst.dir, req.body.from), to = safeJoin(req.inst.dir, req.body.to);
  if (fs.existsSync(to)) throw new HttpError(409, 'Ziel existiert bereits');
  await fsp.mkdir(path.dirname(to), { recursive: true });
  await fsp.rename(from, to);
  auth.audit(req.user, 'files.rename', { from: req.body.from, to: req.body.to }, req.inst.id);
  return { ok: true };
}));
r.post('/:sid/files/copy', json, srv('files.write'), A(async (req) => {
  const from = safeJoin(req.inst.dir, req.body.from);
  let to = safeJoin(req.inst.dir, req.body.to);
  // „name (Kopie).txt“, dann „name (Kopie 2).txt“ … – nie eine vorhandene Kopie überschreiben (1.12.3)
  if (fs.existsSync(to)) {
    const dir = path.dirname(to), isDir = (await fsp.stat(to)).isDirectory(), word = require('../core/i18n').tr('Kopie');
    const ext = isDir ? '' : (/\.tar\.gz$/i.exec(to) || [path.extname(to)])[0], base = path.basename(to).slice(0, path.basename(to).length - ext.length);
    for (let n = 1; fs.existsSync(to); n++) to = path.join(dir, `${base} (${word}${n > 1 ? ' ' + n : ''})${ext}`);
  }
  await fsp.cp(from, to, { recursive: true, force: false, errorOnExist: true });
  return { ok: true, name: path.basename(to) };
}));
r.post('/:sid/files/delete', json, srv('files.write'), A(async (req) => {
  const paths = [].concat(req.body.paths || []);
  for (const rel of paths) {
    const abs = safeJoin(req.inst.dir, rel);
    if (abs === path.resolve(req.inst.dir)) throw new HttpError(400, 'Das Server-Hauptverzeichnis kann nicht gelöscht werden');
    await manager.trashFile(req.inst, rel, abs, req.user);
  }
  auth.audit(req.user, 'files.delete', { paths }, req.inst.id);
  return { ok: true, trash: true };
}));
r.post('/:sid/files/extract', json, srv('files.write'), A(async (req) => {
  const abs = safeJoin(req.inst.dir, req.body.path);
  const destRel = req.body.dest != null ? req.body.dest : path.dirname(String(req.body.path));
  const dest = safeJoin(req.inst.dir, destRel);
  // Prüfen (Größe gegen die Grenze 2–10 GB, freier Platz, sichere Pfade), dann im Hintergrund entpacken
  const extract = require('../mc/extract');
  const info = await extract.check(req.inst, abs, dest);
  extract.start(req.inst, abs, dest, info, { setTask: manager.setTask, by: req.user.username });
  auth.audit(req.user, 'files.extract', { path: req.body.path }, req.inst.id);
  return { ok: true, background: true, total: info.total };
}));
r.get('/:sid/files/search', srv('files.read'), A(async (req) => {
  // Sucht Dateinamen ab dem angegebenen Ordner (path) in allen Unterordnern
  const q = String(req.query.q || '').toLowerCase();
  if (!q) return [];
  const baseRel = String(req.query.path || '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  const base = safeJoin(req.inst.dir, baseRel);
  const out = [];
  const LIMIT = 300;
  const walk = async (d, rel, depth) => {
    if (out.length >= LIMIT) return;
    for (const e of await fsp.readdir(d, { withFileTypes: true }).catch(() => [])) {
      if (out.length >= LIMIT) return;
      const r2 = rel ? rel + '/' + e.name : e.name;
      const abs = path.join(d, e.name);
      if (e.name.toLowerCase().includes(q)) {
        const st = await fsp.stat(abs).catch(() => null);
        if (st) out.push({ path: r2, name: e.name, dir: st.isDirectory(), size: st.size, mtime: st.mtimeMs });
      }
      // Große, uninteressante Ordner nur durchsuchen, wenn man selbst darin steht
      if (e.isDirectory() && (depth > 0 || !['libraries', '.craftdock', 'cache', 'versions'].includes(e.name)) && depth < 8) await walk(abs, r2, depth + 1);
    }
  };
  await walk(base, '', 0);
  return { results: out, truncated: out.length >= LIMIT };
}));

// ---------- server.properties ----------
r.get('/:sid/properties', srv('config'), A(async (req) => ({
  values: Object.fromEntries(Object.entries(await props.read(path.join(req.inst.dir, 'server.properties'))).filter(([k]) => k !== 'rcon.password')), schema: props.SCHEMA,
  exists: fs.existsSync(path.join(req.inst.dir, 'server.properties')),
})));
r.put('/:sid/properties', json, srv('config'), A(async (req) => {
  const changes = { ...(req.body.changes || {}) };
  for (const k of ['server-port', 'rcon.port', 'rcon.password', 'enable-rcon', 'query.port']) delete changes[k];
  await props.update(path.join(req.inst.dir, 'server.properties'), changes);
  auth.audit(req.user, 'server.properties', Object.keys(changes), req.inst.id);
  return { ok: true, restartRequired: !!req.inst.proc };
}));

// Server-Icon (64x64 PNG)
r.put('/:sid/icon', srv('config'), A(async (req) => {
  const chunks = [];
  for await (const c of req) { chunks.push(c); if (chunks.reduce((a, b) => a + b.length, 0) > 2e6) throw new HttpError(413, 'Bild zu groß'); }
  const buf = Buffer.concat(chunks);
  if (buf.slice(1, 4).toString() !== 'PNG') throw new HttpError(400, 'Bitte ein PNG-Bild (64×64) hochladen');
  await fsp.writeFile(path.join(req.inst.dir, 'server-icon.png'), buf);
  return { ok: true };
}));
r.get('/:sid/icon', srv(), A(async (req, res) => {
  const f = path.join(req.inst.dir, 'server-icon.png');
  if (!fs.existsSync(f)) return res.status(404).end();
  res.setHeader('Content-Type', 'image/png');
  res.setHeader('Cache-Control', 'no-cache');
  fs.createReadStream(f).pipe(res);
}));

// ---------- Spieler ----------
async function readJsonList(inst, f) {
  try { return JSON.parse(await fsp.readFile(path.join(inst.dir, f), 'utf8')); } catch { return []; }
}
r.get('/:sid/players', srv('view'), A(async (req) => {
  const i = req.inst;
  const known = db.data.players[i.id] || {};
  return {
    online: [...i.players.entries()].map(([name, p]) => ({ name, since: p.since })),
    known: Object.entries(known).map(([name, p]) => ({ name, ...p, online: i.players.has(name) })).sort((a, b) => (b.last || 0) - (a.last || 0)),
    ops: await readJsonList(i, 'ops.json'),
    whitelist: await readJsonList(i, 'whitelist.json'),
    banned: await readJsonList(i, 'banned-players.json'),
    bannedIps: await readJsonList(i, 'banned-ips.json'),
    whitelistEnabled: (await props.read(path.join(i.dir, 'server.properties')))['white-list'] === 'true',
  };
}));

async function mojangUuid(name) {
  try {
    const j = await fetchJson(`${apiBase('mojangProfiles')}/users/profiles/minecraft/${encodeURIComponent(name)}`, { ttl: 24 * 3600e3 });
    return j.id.replace(/(\w{8})(\w{4})(\w{4})(\w{4})(\w{12})/, '$1-$2-$3-$4-$5');
  } catch { return null; }
}
r.post('/:sid/players/action', json, srv('players'), A(async (req) => {
  const i = req.inst;
  const { action, name, value } = req.body || {};
  const reason = String((req.body || {}).reason || '').replace(/[\r\n]+/g, ' ').slice(0, 250);
  if (!/^[A-Za-z0-9_.]{2,16}$/.test(name || '') && action !== 'whitelist-toggle') throw new HttpError(400, 'Ungültiger Spielername');
  const online = i.state === 'online';
  const cmds = {
    kick: `kick ${name} ${reason}`, ban: `ban ${name} ${reason}`, pardon: `pardon ${name}`, op: `op ${name}`, deop: `deop ${name}`,
    'whitelist-add': `whitelist add ${name}`, 'whitelist-remove': `whitelist remove ${name}`,
    gamemode: `gamemode ${value} ${name}`, message: `tell ${name} ${reason}`, kill: `kill ${name}`,
    'whitelist-toggle': `whitelist ${value ? 'on' : 'off'}`,
  };
  if (!cmds[action]) throw new HttpError(400, 'Unbekannte Aktion');
  if (online) {
    i.command(cmds[action].trim(), req.user.username);
  } else {
    // Offline: JSON-Dateien direkt bearbeiten
    const files = { op: 'ops.json', deop: 'ops.json', 'whitelist-add': 'whitelist.json', 'whitelist-remove': 'whitelist.json', ban: 'banned-players.json', pardon: 'banned-players.json' };
    if (action === 'whitelist-toggle') {
      await props.update(path.join(i.dir, 'server.properties'), { 'white-list': value ? 'true' : 'false' });
    } else if (files[action]) {
      const f = files[action];
      let list = await readJsonList(i, f);
      list = list.filter((e) => e.name.toLowerCase() !== name.toLowerCase());
      if (['op', 'whitelist-add', 'ban'].includes(action)) {
        const uuid = await mojangUuid(name);
        if (!uuid) throw new HttpError(404, `Spieler "${name}" wurde bei Mojang nicht gefunden`);
        const e = { uuid, name };
        if (action === 'op') Object.assign(e, { level: 4, bypassesPlayerLimit: false });
        if (action === 'ban') Object.assign(e, { created: new Date().toISOString().replace('T', ' ').slice(0, 19) + ' +0000', source: 'CraftDock', expires: 'forever', reason: reason || require('../core/i18n').tr('Gebannt über CraftDock') });
        list.push(e);
      }
      await fsp.writeFile(path.join(i.dir, f), JSON.stringify(list, null, 2));
    } else throw new HttpError(409, 'Diese Aktion geht nur, wenn der Server läuft');
  }
  auth.audit(req.user, 'players.' + action, { name, reason: action === 'message' ? undefined : reason }, i.id);
  return { ok: true };
}));

// ---------- Add-ons ----------
r.get('/:sid/addons', srv('view'), A(async (req) => modrinth.listInstalled(req.inst)));
r.get('/:sid/addons/featured', srv('view'), A(async (req) => modrinth.featured(req.inst)));
r.get('/:sid/addons/search', srv('addons'), A(async (req) => modrinth.search(req.inst, { query: req.query.q || '', kind: req.query.kind || 'addon', offset: Number(req.query.offset) || 0, sort: req.query.sort || 'relevance', category: req.query.category })));
r.get('/:sid/addons/project/:pid', srv('view'), A(async (req) => modrinth.project(req.params.pid)));
r.get('/:sid/addons/project/:pid/versions', srv('view'), A(async (req) => modrinth.versionsFor(req.inst, req.params.pid, req.query.all === '1')));
r.get('/:sid/addons/updates', srv('view'), A(async (req) => modrinth.checkUpdates(req.inst)));
r.post('/:sid/addons/install', json, srv('addons'), A(async (req) => {
  const log = [];
  const res = await modrinth.installProject(req.inst, req.body.project, { versionId: req.body.versionId, log: (m) => { log.push(m); req.inst.panel(m); } });
  auth.audit(req.user, 'addons.install', { project: req.body.project }, req.inst.id);
  return { ok: true, log, addon: res, restartRequired: !!req.inst.proc };
}));
r.post('/:sid/addons/update', json, srv('addons'), A(async (req) => {
  await modrinth.updateAddon(req.inst, req.body.projectId, req.body.versionId, (m) => req.inst.panel(m));
  auth.audit(req.user, 'addons.update', { project: req.body.projectId }, req.inst.id);
  return { ok: true };
}));
r.post('/:sid/addons/toggle', json, srv('addons'), A(async (req) => { await modrinth.toggle(req.inst, req.body.folder, req.body.file); return { ok: true }; }));
r.post('/:sid/addons/remove', json, srv('addons'), A(async (req) => {
  await modrinth.removeAddon(req.inst, req.body.folder, req.body.file, req.user);
  auth.audit(req.user, 'addons.remove', { file: req.body.file }, req.inst.id);
  return { ok: true };
}));

// ---------- Client-Mods erkennen & umkehrbar deaktivieren ----------
// Nur für Mod-Server (Forge, NeoForge, Fabric, Quilt …) – Plugin-Server haben keine Client-Mods
const modServerOnly = (req, res, next) => {
  const l = loaders.byId[req.inst.cfg.type];
  if (!l || !['mods', 'both'].includes(l.addonKind)) return next(new HttpError(400, 'Client-Mods gibt es nur bei Mod-Servern (Forge, NeoForge, Fabric, Quilt)'));
  next();
};
r.get('/:sid/addons/client-scan', srv('addons'), modServerOnly, A(async (req) => require('../mc/clientmods').scan(req.inst)));
r.get('/:sid/addons/client-state', srv('view'), A(async (req) => ({ disabled: await require('../mc/clientmods').disabledByUs(req.inst) })));
r.post('/:sid/addons/client-disable', json, srv('addons'), modServerOnly, A(async (req) => {
  const cm = require('../mc/clientmods');
  if (req.inst.proc) throw new HttpError(409, 'Bitte den Server zuerst stoppen');
  const files = Array.isArray((req.body || {}).files) ? req.body.files.slice(0, 1000) : [];
  if (!files.length) throw new HttpError(400, 'Keine Mods ausgewählt');
  if ((req.body || {}).backup) await backups.create(req.inst, { note: 'Vor dem Deaktivieren von Client-Mods', auto: true, by: req.user.username });
  const done = await cm.disable(req.inst, files, req.user.username);
  auth.audit(req.user, 'addons.clientDisable', { files: done.map((d) => d.file) }, req.inst.id);
  req.inst.panel(`${done.length} Client-Mod(s) deaktiviert: ${done.map((d) => d.title).join(', ')}`);
  return { ok: true, disabled: done };
}));
r.post('/:sid/addons/client-restore', srv('addons'), A(async (req) => {
  const res = await require('../mc/clientmods').restore(req.inst);
  auth.audit(req.user, 'addons.clientRestore', res, req.inst.id);
  if (res.restored.length) req.inst.panel(`${res.restored.length} Client-Mod(s) wieder aktiviert`);
  return { ok: true, ...res };
}));

// ---------- Backups ----------
r.get('/:sid/backups', srv('backups'), A(async (req) => ({ list: await backups.index(req.inst), running: backups.running.has(req.inst.id), keep: req.inst.cfg.backup?.keep || 10, exclude: req.inst.cfg.backup?.exclude || [], defaultExclude: backups.DEFAULT_EXCLUDE })));
r.post('/:sid/backups', json, srv('backups'), A(async (req) => {
  // Prüfungen abwarten, damit z. B. „zu wenig Speicherplatz“ im Browser ankommt statt still zu verschwinden
  await backups.start(req.inst, { note: String((req.body || {}).note || '').slice(0, 200), by: req.user.username });
  auth.audit(req.user, 'backup.create', {}, req.inst.id);
  return { ok: true };
}));
r.post('/:sid/backups/cancel', srv('backups'), A(async (req) => {
  if (!backups.cancel(req.inst)) throw new HttpError(409, 'Gerade läuft kein Backup, das sich abbrechen lässt – es ist eventuell schon fertig');
  auth.audit(req.user, 'backup.cancel', {}, req.inst.id);
  return { ok: true };
}));
r.post('/:sid/backups/:bid/restore', json, srv('backups'), A(async (req) => {
  await backups.checkRestore(req.inst, req.params.bid);
  auth.audit(req.user, 'backup.restore', { id: req.params.bid }, req.inst.id);
  backups.restore(req.inst, req.params.bid, { safety: (req.body || {}).safety !== false, by: req.user.username }).catch(() => {});
  return { ok: true };
}));
r.patch('/:sid/backups/:bid', json, srv('backups'), A(async (req) => backups.update(req.inst, req.params.bid, req.body || {})));
r.delete('/:sid/backups/:bid', srv('backups'), A(async (req) => {
  await backups.remove(req.inst, req.params.bid);
  auth.audit(req.user, 'backup.delete', { id: req.params.bid }, req.inst.id);
  return { ok: true };
}));
r.get('/:sid/backups/:bid/download', srv('backups'), A(async (req, res) => {
  const f = backups.filePath(req.inst, path.basename(req.params.bid));
  const st = await fsp.stat(f);
  res.setHeader('Content-Length', st.size);
  res.setHeader('Content-Disposition', `attachment; filename="${req.inst.cfg.name.replace(/[^\w.-]+/g, '_')}-${req.params.bid}.tar.gz"`);
  await pipeline(fs.createReadStream(f), res);
}));

// ---------- Zeitpläne ----------
r.get('/:sid/schedules', srv('view'), (req, res) => res.json(db.data.schedules.filter((s) => s.serverId === req.inst.id)));
// Ein Zeitplan darf nur auslösen, was der Benutzer auch selbst darf (Sicherheitsprüfung 1.8.0)
const SCHED_NEED = { command: 'console.write', broadcast: 'console.write', start: 'power', stop: 'power', restart: 'power', backup: 'backups' };
function schedAllowed(req, sched) {
  const need = SCHED_NEED[sched && sched.action && sched.action.type];
  if (need && !auth.has(req.user, need, req.inst.id)) throw new HttpError(403, 'Für diese Zeitplan-Aktion fehlt dir das passende Recht');
}
r.post('/:sid/schedules', json, srv('schedules'), A(async (req) => {
  schedAllowed(req, req.body || {});
  let out;
  try { out = scheduler.upsert(req.inst.id, req.body || {}); } catch (e) { throw new HttpError(400, e.message); }
  auth.audit(req.user, 'schedule.create', { name: out && out.name, action: (req.body.action || {}).type }, req.inst.id);
  return out;
}));
r.patch('/:sid/schedules/:id', json, srv('schedules'), A(async (req) => {
  const s = db.data.schedules.find((x) => x.id === req.params.id && x.serverId === req.inst.id);
  if (!s) throw new HttpError(404, 'Zeitplan nicht gefunden');
  schedAllowed(req, s); schedAllowed(req, { ...s, ...req.body });
  let out;
  try { out = scheduler.upsert(req.inst.id, { ...s, ...req.body }, s); } catch (e) { throw new HttpError(400, e.message); }
  auth.audit(req.user, 'schedule.update', { name: s.name }, req.inst.id);
  return out;
}));
r.delete('/:sid/schedules/:id', srv('schedules'), A(async (req) => {
  auth.audit(req.user, 'schedule.delete', { id: req.params.id }, req.inst.id);
  db.data.schedules = db.data.schedules.filter((x) => !(x.id === req.params.id && x.serverId === req.inst.id));
  db.save();
  return { ok: true };
}));
r.post('/:sid/schedules/:id/run', srv('schedules'), A(async (req) => {
  const s = db.data.schedules.find((x) => x.id === req.params.id && x.serverId === req.inst.id);
  if (!s) throw new HttpError(404, 'Zeitplan nicht gefunden');
  schedAllowed(req, s);
  auth.audit(req.user, 'schedule.run', { name: s.name, action: (s.action || {}).type }, req.inst.id);
  scheduler.run(s, true);
  return { ok: true };
}));

// ---------- Welten ----------
r.get('/:sid/worlds', srv('view'), A(async (req) => {
  const i = req.inst;
  const p = await props.read(path.join(i.dir, 'server.properties'));
  const level = props.levelOf(p);
  const out = [];
  for (const e of await fsp.readdir(i.dir, { withFileTypes: true }).catch(() => [])) {
    if (!e.isDirectory()) continue;
    const d = path.join(i.dir, e.name);
    if (!fs.existsSync(path.join(d, 'level.dat'))) continue;
    const dims = ['DIM-1', 'DIM1', 'dimensions'].filter((x) => fs.existsSync(path.join(d, x)));
    out.push({ name: e.name, main: e.name === level, size: await dirSize(d), dims, mtime: (await fsp.stat(path.join(d, 'level.dat'))).mtimeMs });
  }
  // Paper legt Nether/End als separate Ordner an (world_nether, world_the_end)
  return { level, seed: p['level-seed'] || '', worlds: out };
}));
r.post('/:sid/worlds/reset', json, srv('files.write'), A(async (req) => {
  const i = req.inst;
  reauth(req, (req.body || {}).password);
  manager.assertIdle(i, { active: true });
  const wasRunning = i.active;
  if (wasRunning) await i.stop('world-reset');
  const p = await props.read(path.join(i.dir, 'server.properties'));
  if (p['level-name'] && !props.isLevelName(p['level-name'])) throw new HttpError(400, 'Ungültiger Weltname in server.properties – bitte zuerst einen einfachen Ordnernamen eintragen');
  const level = props.levelOf(p);
  for (const w of [level, level + '_nether', level + '_the_end']) {
    const abs = safeJoin(i.dir, w);
    if (fs.existsSync(abs)) await manager.trashFile(i, w, abs, req.user);
  }
  if (req.body.seed !== undefined) await props.update(path.join(i.dir, 'server.properties'), { 'level-seed': String(req.body.seed) });
  auth.audit(req.user, 'world.reset', { seed: req.body.seed }, i.id);
  if (wasRunning || req.body.start) i.start(req.user.username).catch(() => {});
  return { ok: true };
}));
r.post('/:sid/worlds/activate', json, srv('config'), A(async (req) => {
  const name = String((req.body || {}).name || '');
  if (!props.isLevelName(name)) throw new HttpError(400, 'Ungültiger Weltname – nur ein Ordnername ohne / \\ : oder ..');
  await props.update(path.join(req.inst.dir, 'server.properties'), { 'level-name': name });
  return { ok: true, restartRequired: !!req.inst.proc };
}));

// ---------- Log-Archiv ----------
r.get('/:sid/logs', srv('console.read'), A(async (req) => {
  const d = path.join(req.inst.dir, 'logs');
  const out = [];
  for (const f of await fsp.readdir(d).catch(() => [])) {
    if (!/\.(log|log\.gz|txt)$/.test(f)) continue;
    const st = await fsp.stat(path.join(d, f));
    out.push({ name: f, size: st.size, mtime: st.mtimeMs });
  }
  return out.sort((a, b) => b.mtime - a.mtime);
}));
// Nur das Ende lesen (höchstens 2 MB) – nie die ganze Datei in den Speicher. Gepackte Logs: höchstens 20 MB groß,
// asynchron und mit Ausgabe-Grenze entpacken (sonst legt eine „Zip-Bombe“ im Serverordner das Panel lahm).
const LOG_TAIL = 2 * 1048576;
async function readLogTail(file) {
  const fh = await fsp.open(file, 'r');
  try {
    const { size } = await fh.stat();
    if (file.endsWith('.gz')) {
      if (size > 20 * 1048576) throw new HttpError(413, 'Diese gepackte Log-Datei ist zu groß zum Anzeigen – bitte herunterladen');
      const gz = await fh.readFile();
      let out;
      try { out = await require('util').promisify(zlib.gunzip)(gz, { maxOutputLength: 64 * 1048576 }); } catch { throw new HttpError(413, 'Diese gepackte Log-Datei ist zu groß oder beschädigt – bitte herunterladen'); }
      return { buf: out.length > LOG_TAIL ? out.subarray(out.length - LOG_TAIL) : out, cut: out.length > LOG_TAIL };
    }
    const len = Math.min(size, LOG_TAIL);
    const buf = Buffer.alloc(len);
    await fh.read(buf, 0, len, size - len);
    return { buf, cut: size > len };
  } finally { await fh.close().catch(() => {}); }
}
// Geheimnisse, die CraftDock kennt, wörtlich ersetzen (fürs Teilen – zusätzlich zu den Mustern in logshare.js)
const blank = (text, inst) => [inst.cfg.rconPassword].filter((x) => typeof x === 'string' && x.length >= 4).reduce((t, s) => t.split(s).join('***'), text);
async function readLog(inst, file) {
  const name = path.basename(String(file || 'latest.log'));
  const { buf, cut } = await readLogTail(path.join(inst.dir, 'logs', name));
  let content = buf.toString('utf8');
  // Gekürzt: angeschnittene erste Zeile weg (sonst stünde dort evtl. ein halbes Passwort, das kein Muster erkennt)
  if (cut) content = content.slice(content.indexOf('\n') + 1);
  return content;
}
r.get('/:sid/logs/read', srv('console.read'), A(async (req) => ({ content: await readLog(req.inst, req.query.file) })));

// ---------- Log teilen (eigenes System im Panel, ersetzt mclo.gs – siehe logshare.js) ----------
const logshare = require('./logshare');
// Öffentliche Adresse des Panels; ohne http(s):// eingetragen gilt https
function publicUrl() {
  const u = String(db.data.settings.publicUrl || '').trim().replace(/\/+$/, '');
  return !u || /^https?:\/\//i.test(u) ? u : 'https://' + u;
}
const publicBase = (req) => publicUrl() || `${req.protocol}://${req.get('host')}`;
const shareView = (req, m) => ({ id: m.id, url: `${publicBase(req)}/log/${m.id}`, created: m.created, expires: m.expires, size: m.size, source: m.source, mine: m.userId === req.user.id, canDelete: logshare.mayDelete(req.user, m, req.inst.cfg) });
r.post('/:sid/logs/share', json, srv('console.read'), A(async (req) => {
  const inst = req.inst;
  let content = null, source = 'file';
  // Log-Datei (nur das Ende); gibt es keine (z. B. frisch installiert), die Konsole ohne Benutzernamen vor Befehlen
  try { content = blank(await readLog(inst, (req.body || {}).file), inst); } catch {}
  if (!content) {
    // eslint-disable-next-line no-control-regex
    const strip = (l) => String(l || '').replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '');
    content = blank(inst.console.slice(-1500).map((e) => (e.kind === 'cmd' ? strip(e.line).replace(/^.*? > /, '> ') : strip(e.line))).join('\n'), inst);
    source = 'console';
  }
  const m = await logshare.create({ sid: inst.id, serverName: inst.cfg.name, user: req.user, content, source, hours: (req.body || {}).hours });
  auth.audit(req.user, 'logs.share', { source, hours: Math.round((m.expires - m.created) / 3600e3) }, inst.id);
  return shareView(req, m);
}));
r.get('/:sid/logs/shares', srv('console.read'), A(async (req) => (await logshare.listFor(req.inst.id)).map((m) => shareView(req, m))));
r.delete('/:sid/logs/shares/:lid', srv('console.read'), A(async (req) => {
  const m = await logshare.readMeta(String(req.params.lid).replace(/[^\w-]/g, ''));
  if (!m || m.sid !== req.inst.id) throw new HttpError(404, 'Link nicht gefunden');
  if (!logshare.mayDelete(req.user, m, req.inst.cfg)) throw new HttpError(403, 'Diesen Link hat jemand anderes erstellt – löschen können ihn nur diese Person, der Besitzer des Servers oder ein Admin');
  await logshare.remove(m.id);
  auth.audit(req.user, 'logs.unshare', {}, req.inst.id);
  return { ok: true };
}));

// ---------- Spieler-Statistiken ----------
r.get('/:sid/analytics', srv('view'), A(async (req) => {
  const i = req.inst;
  const ev = i.events;
  const known = db.data.players[i.id] || {};
  const top = Object.entries(known).map(([name, p]) => ({ name, playtime: p.playtime || 0, sessions: p.sessions || 0, last: p.last, first: p.first })).sort((a, b) => b.playtime - a.playtime).slice(0, 15);
  const hours = Array(24).fill(0);
  for (const e of ev) if (e.type === 'join') hours[new Date(e.t).getHours()]++;
  return {
    top, hours, total: Object.keys(known).length,
    deaths: ev.filter((e) => e.type === 'death').slice(-30).reverse(),
    advancements: ev.filter((e) => e.type === 'advancement').slice(-30).reverse(),
    chat: ev.filter((e) => e.type === 'chat').slice(-100).reverse(),
    lags: ev.filter((e) => e.type === 'lag').slice(-50).reverse(),
    crashes: ev.filter((e) => e.type === 'crash').slice(-20).reverse(),
  };
}));

module.exports = r;
