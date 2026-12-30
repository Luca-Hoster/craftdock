'use strict';
const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const os = require('os');
const P = require('../core/paths');
const db = require('../core/db');
const bus = require('../core/bus');
const { id, portFree, dirSize, token, cmpVersion, isBindIp, cleanBindIp, checkJvmArgs } = require('../core/util');
const auth = require('../core/auth');
const loaders = require('./loaders');
const java = require('./java');
const props = require('./properties');
const { Instance } = require('./instance');

const instances = new Map();
const TRASH = path.join(P.data, 'trash');
fs.mkdirSync(TRASH, { recursive: true });

function get(sid) {
  const i = instances.get(sid);
  if (!i) throw Object.assign(new Error('Server nicht gefunden'), { status: 404 });
  return i;
}
function all() { return [...instances.values()]; }

// ---------- Ports ----------
function usedPorts(exceptId) {
  const s = new Set();
  for (const c of db.data.servers) {
    if (c.id === exceptId) continue;
    for (const p of [c.port, c.rconPort, ...Object.values(c.extraPorts || {}), ...(c.customPorts || []).map((x) => x.port)]) if (p) s.add(Number(p));
  }
  return s;
}
async function allocPort(start, { exceptId, udp = false, avoid = [] } = {}) {
  const used = usedPorts(exceptId);
  avoid.forEach((a) => used.add(a));
  for (let p = start; p < start + 2000; p++) {
    if (used.has(p)) continue;
    if (await portFree(p, '0.0.0.0', udp)) return p;
  }
  throw new Error('Kein freier Port gefunden');
}

// ---------- Erstellen ----------
function publicCfg(c) {
  const { rconPassword, ...rest } = c;
  return rest;
}

// Modpack nur als Modrinth-Projekt/-Version annehmen – nie einen lokalen Dateipfad aus der Anfrage (1.8.0)
function cleanModpack(m) {
  if (!m || typeof m !== 'object') return null;
  const ok = (v) => typeof v === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(v);
  if (!ok(m.projectId)) return null;
  return { projectId: m.projectId, versionId: ok(m.versionId) ? m.versionId : null };
}
async function create(opts, user) {
  const loader = Object.hasOwn(loaders.byId, String(opts.type)) ? loaders.byId[opts.type] : null;
  if (!loader) throw Object.assign(new Error('Unbekannte Server-Software'), { status: 400 });
  // Alles, was später in Pfaden landet, gleich hier prüfen (1.10.0)
  const { cleanVersion, cleanJavaMajor } = require('../core/util');
  cleanVersion(opts.version); cleanVersion(opts.build, 'Build');
  const javaMajor = cleanJavaMajor(opts.javaMajor);
  const modpack = cleanModpack(opts.modpack);
  if (!opts.version && !modpack && loader.id !== 'custom') throw Object.assign(new Error('Bitte eine Version wählen'), { status: 400 });
  if (!opts.eula && !loader.proxy) throw Object.assign(new Error('Die Minecraft-EULA muss akzeptiert werden'), { status: 400 });
  const sid = id(4);
  const basePort = loader.proxy ? 25577 : 25565;
  const port = opts.port ? Number(opts.port) : await allocPort(basePort);
  if (opts.port && !(Number.isInteger(port) && port > 0 && port < 65536)) throw Object.assign(new Error('Ungültiger Port'), { status: 400 });
  if (opts.port && usedPorts().has(port)) throw Object.assign(new Error(`Port ${port} wird bereits von einem anderen Server genutzt`), { status: 409 });
  const cfg = {
    id: sid,
    name: (String(opts.name || '').trim() || `${loader.name} ${opts.version || ''}`).slice(0, 48).trim(),
    type: loader.id,
    mcVersion: opts.version,
    build: opts.build || null,
    port,
    rconPort: await allocPort(35565, { avoid: [port] }),
    rconPassword: token(18),
    memoryMax: Math.max(512, Number(opts.memoryMax) || 2048),
    memoryMin: Number(opts.memoryMin) || 0,
    flags: opts.flags || (loader.proxy ? 'velocity' : 'aikar'),
    jvmArgs: opts.jvmArgs ? (auth.isAdmin(user) ? String(opts.jvmArgs) : checkJvmArgs(opts.jvmArgs)) : '',
    javaMajor,
    javaPath: (auth.isAdmin(user) && opts.javaPath) || null, // eigener Java-Pfad nur für Admins (1.8.0)
    eula: !!opts.eula,
    autoStart: !!opts.autoStart,
    autoRestart: opts.autoRestart !== false,
    autoUpdate: opts.autoUpdate || 'notify',
    bindIp: cleanBindIp(opts.bindIp !== undefined ? opts.bindIp : db.data.settings.defaultBindIp),
    sleep: { enabled: !!opts.sleep, idleMinutes: 15 },
    backup: { keep: 10, exclude: [] },
    icon: opts.icon || null,
    color: opts.color || loader.color,
    ownerId: user ? user.id : null,
    createdAt: Date.now(),
    extraPorts: {},
    notes: '',
    installed: false,
  };
  // Welt-Art (1.6.0): nur was die Version kennt – geprüft gegen die Liste aus dem Spiel; wirkt beim ersten Start
  if (opts.worldGen && !loader.proxy) cfg.worldGen = await require('./worldgen').resolve(opts.version, opts.worldGen).catch(() => null);
  db.data.servers.push(cfg);
  auth.grantCreated(user, sid);
  db.save();
  const inst = new Instance(cfg);
  instances.set(sid, inst);
  bus.emit('servers');
  // Installation läuft im Hintergrund, Fortschritt kommt über die Konsole
  install(inst, { properties: opts.properties, addons: opts.addons, jarUpload: opts.jarUpload, modpack }).catch(() => {});
  return cfg;
}

// Fortschrittsleiste im Browser: jede Änderung (auch das Ende = null) live melden,
// sonst bleibt die Leiste nach der Installation bis zum Neuladen stehen
function setTask(inst, task) {
  inst.task = task;
  bus.emit('task', inst.id, task);
}

async function install(inst, extra = {}) {
  const cfg = inst.cfg;
  const loader = loaders.byId[cfg.type];
  inst.setState('installing');
  setTask(inst, { type: 'install', label: 'Installiere Server-Software', progress: 0 });
  const ctx = {
    dir: inst.dir, version: cfg.mcVersion, build: cfg.build,
    log: (m, o = {}) => inst.log(m, o.raw ? 'out' : 'panel'),
    progress: (pct, label) => { inst.task = { ...inst.task, progress: pct, detail: label }; bus.emit('task', inst.id, inst.task); },
  };
  try {
    await fsp.mkdir(inst.dir, { recursive: true });
    inst.panel(`Installiere ${loader.name} ${cfg.mcVersion || ''} …`);
    // Java für Installer (Forge/NeoForge/Quilt/Spigot brauchen Java schon beim Installieren)
    // Bei Modpacks wird Java erst bestimmt, wenn die Minecraft-Version aus dem Pack bekannt ist
    if (!extra.modpack) {
      const major = cfg.javaMajor || (await java.requiredFor(cfg.type, cfg.mcVersion));
      let said = false; // Java schon vorhanden: ensure() meldet dann nichts
      ctx.java = cfg.javaPath || (await java.ensure(major, (m, o = {}) => { said = true; inst.panel(m); if (o.progress != null) ctx.progress(o.progress, m); }));
      if (!said && !cfg.javaPath) inst.panel(`Java ${major} bereit ✓`);
    }
    if (extra.modpack) {
      await require('./modrinth').installModpack(inst, extra.modpack, ctx);
    } else {
      const res = await loader.install({ ...ctx, jarName: extra.jarUpload });
      cfg.build = res.build;
      cfg.launch = res.launch;
    }
    cfg.installed = true;
    cfg.installedAt = Date.now();
    if (extra.properties && !loader.proxy) {
      await props.update(path.join(inst.dir, 'server.properties'), extra.properties);
      inst.panel('Einstellungen gespeichert ✓');
    }
    db.save();
    // Erweiterungen gehören zur Installation (1.10.0): erst danach ist der Server wirklich bereit
    if (extra.addons && extra.addons.length) {
      const modrinth = require('./modrinth');
      for (const [i, a] of extra.addons.entries()) {
        ctx.progress(Math.round((i / extra.addons.length) * 100), `Erweiterung ${i + 1} von ${extra.addons.length}`);
        try { await modrinth.installProject(inst, a, { log: (m) => inst.panel(m) }); } catch (e) { inst.panel(`Add-on ${a} fehlgeschlagen: ${e.message}`); }
      }
    }
    setTask(inst, null);
    inst.setState('offline');
    inst.panel('Installation abgeschlossen ✓ – der Server kann jetzt gestartet werden.');
    inst.event('installed', { build: cfg.build });
    bus.emit('servers');
  } catch (e) {
    setTask(inst, null);
    inst.panel('Installation fehlgeschlagen: ' + e.message);
    inst.event('installFailed', { error: e.message });
    inst.setState('offline');
    bus.emit('servers');
    throw e;
  }
}

// Software wechseln / updaten (mit automatischem Sicherheits-Backup)
// backup: true = immer sichern, false = nie, undefined = laut Einstellung „Sicherheits-Backups"
// Während des ganzen Wechsels (auch während des Backups davor) ist der Server gesperrt – sonst liefe er am Ende doppelt (1.12.3)
async function changeSoftware(inst, opts, user, { starting = false } = {}) {
  assertIdle(inst, { active: starting });
  const { cleanVersion } = require('../core/util');
  cleanVersion(opts.version); cleanVersion(opts.build, 'Build');
  const slept = inst.state === 'sleeping';
  inst.changing = true;
  try {
    if (slept) { await inst.stopSleeper(); inst.setState('offline'); }
    await swapSoftware(inst, opts, user);
  } finally {
    inst.changing = false;
    if (slept && inst.state === 'offline') await inst.startSleeper();
  }
}
// Nichts darf laufen, was denselben Ordner benutzt. active: laufender Server ist erlaubt
function assertIdle(inst, { active = false } = {}) {
  const no = (m) => { throw Object.assign(new Error(m), { status: 409 }); };
  if (inst.removing) no('Der Server wird gerade gelöscht');
  if (inst.state === 'installing') no('Der Server wird gerade installiert – bitte warten');
  if (inst.changing) no('Die Server-Software wird gerade gewechselt – bitte warten');
  if (inst.restoring) no('Gerade wird ein Backup wiederhergestellt – bitte warten');
  if (!active && inst.active) no('Bitte den Server zuerst stoppen');
  if (require('./backups').running.has(inst.id)) no('Gerade läuft ein Backup – bitte warten oder das Backup abbrechen');
}
async function reinstall(inst) {
  assertIdle(inst);
  await inst.stopSleeper();
  await install(inst);
}
async function swapSoftware(inst, { type, version, build, backup }, user) {
  const cfg = inst.cfg;
  if (backup === true || (backup === undefined && db.data.settings.safetyBackups !== false)) {
    inst.panel('Erstelle Sicherheits-Backup vor dem Software-Wechsel …');
    await require('./backups').create(inst, { note: `Vor Wechsel auf ${type || cfg.type} ${version || cfg.mcVersion}`, auto: true, by: user && user.username });
  }
  const prev = { type: cfg.type, mcVersion: cfg.mcVersion, build: cfg.build, launch: cfg.launch };
  const pinBefore = cfg.buildPinned || null;
  cfg.previousSoftware = prev;
  if (type) cfg.type = type;
  if (version) cfg.mcVersion = version;
  cfg.build = build || null;
  if (type && type !== prev.type) cfg.javaMajor = null;
  if (version && version !== prev.mcVersion && !cfg.javaPath) cfg.javaMajor = null;
  cfg.pendingUpdate = null;
  // Festgehaltener Build gilt nur, solange genau dieser Build installiert bleibt
  if (cfg.buildPinned && (String(cfg.buildPinned.build) !== String(cfg.build) || cfg.type !== prev.type || cfg.mcVersion !== prev.mcVersion)) cfg.buildPinned = null;
  db.save();
  try {
    await install(inst);
  } catch (e) {
    Object.assign(cfg, prev);
    cfg.buildPinned = pinBefore;
    db.save();
    throw e;
  }
  // Update-Hinweis sofort entfernen, wenn genau dieser Build jetzt installiert ist
  if (cfg.updateAvailable && String(cfg.updateAvailable.build) === String(cfg.build)) {
    cfg.updateAvailable = null;
    db.save();
    bus.emit('servers');
  }
}

// Vorab heruntergeladenes Update beim Start anwenden
async function applyPendingUpdate(inst) {
  const u = inst.cfg.pendingUpdate;
  if (!u) return;
  inst.panel(`Wende Update an: ${u.build} …`);
  inst.cfg.pendingUpdate = null;
  try {
    await changeSoftware(inst, { build: u.build, backup: u.backup }, null, { starting: true });
  } catch (e) {
    // Ein gescheitertes Update (z. B. kein Internet) darf den Server nicht aus lassen: weiter mit der alten Version (1.12.3)
    db.save();
    inst.panel(`Update fehlgeschlagen: ${e.message}`);
    inst.panel('Der Server startet mit der bisherigen Version.');
    notifyAll('update', `Update für ${inst.cfg.name} fehlgeschlagen`, 'Der Server startet mit der bisherigen Version. Der Grund steht in der Konsole.', { serverId: inst.id });
  }
  inst.setState('starting');
}

async function afterOnline(inst) {
  await require('./addonhooks').afterOnline(inst);
}

// ---------- Löschen -> Papierkorb ----------
// Verschiebt src nach dest (im Papierkorb). Geht Umbenennen nicht (anderes Laufwerk), wird kopiert und das
// Original gelöscht. Klappt das Löschen nicht (z. B. Datei unter Windows vom laufenden Server gesperrt),
// wird alles zurückgerollt: bereits gelöschte Teile aus der Kopie wiederherstellen, Kopie entfernen.
// So bleiben nie halbe, unsichtbare Reste im Papierkorb liegen.
async function moveToTrash(src, dest, tdir) {
  try { await fsp.rename(src, dest); return; } catch {}
  try {
    await fsp.cp(src, dest, { recursive: true });
  } catch (e) {
    await fsp.rm(tdir, { recursive: true, force: true }).catch(() => {});
    throw e;
  }
  try {
    await fsp.rm(src, { recursive: true, force: true });
  } catch (e) {
    await fsp.cp(dest, src, { recursive: true, force: false }).catch(() => {});
    await fsp.rm(tdir, { recursive: true, force: true }).catch(() => {});
    if (['EBUSY', 'EPERM', 'EACCES'].includes(e.code)) throw Object.assign(new Error(`„${path.basename(src)}" wird gerade benutzt (läuft der Server noch?) – bitte den Server stoppen und erneut löschen.`), { status: 409 });
    throw e;
  }
}

async function remove(inst, user, { keepBackups = true } = {}) {
  // Sonst schreibt die Installation in einen neuen, unsichtbaren Ordner weiter (1.10.0)
  assertIdle(inst, { active: true });
  inst.removing = true;
  try { await moveOut(inst, user); } finally { inst.removing = false; }
}
async function moveOut(inst, user) {
  if (inst.active) await inst.stop('delete');
  inst.flushEvents();
  await inst.stopSleeper();
  const cfg = inst.cfg;
  const tid = `${Date.now()}-${cfg.id}`;
  const tdir = path.join(TRASH, tid);
  await fsp.mkdir(tdir, { recursive: true });
  await moveToTrash(inst.dir, path.join(tdir, 'files'), tdir);
  await fsp.writeFile(path.join(tdir, 'meta.json'), JSON.stringify({ kind: 'server', cfg, players: db.data.players[cfg.id] || {}, schedules: db.data.schedules.filter((s) => s.serverId === cfg.id), deletedAt: Date.now(), by: user && user.username }));
  // Name zu den Backups legen – sie bleiben auch nach dem endgültigen Löschen und müssen zuzuordnen sein (1.11.0)
  if (fs.existsSync(P.serverBackups(cfg.id))) await fsp.writeFile(path.join(P.serverBackups(cfg.id), 'name.json'), JSON.stringify({ name: cfg.name })).catch(() => {});
  inst.clearMonitors();
  inst.metrics.close();
  instances.delete(cfg.id);
  db.data.servers = db.data.servers.filter((s) => s.id !== cfg.id);
  db.data.schedules = db.data.schedules.filter((s) => s.serverId !== cfg.id);
  delete db.data.players[cfg.id];
  db.save();
  bus.emit('servers');
}

// Server ohne Papierkorb verwerfen – nur für einen Import, der nie fertig wurde
async function discard(inst) {
  await fsp.rm(inst.dir, { recursive: true, force: true }).catch(() => {});
  inst.clearMonitors();
  inst.metrics.close();
  instances.delete(inst.id);
  db.data.servers = db.data.servers.filter((s) => s.id !== inst.id);
  for (const u of db.data.users) if (u.servers) delete u.servers[inst.id];
  db.save();
  bus.emit('servers');
}

async function trashList() {
  const out = [];
  for (const d of await fsp.readdir(TRASH).catch(() => [])) {
    try {
      const meta = JSON.parse(await fsp.readFile(path.join(TRASH, d, 'meta.json'), 'utf8'));
      out.push({ id: d, kind: meta.kind, name: meta.kind === 'server' ? meta.cfg.name : meta.path, serverId: meta.serverId || (meta.cfg && meta.cfg.id), deletedAt: meta.deletedAt, by: meta.by, size: await dirSize(path.join(TRASH, d)) });
    } catch {}
  }
  return out.sort((a, b) => b.deletedAt - a.deletedAt);
}

async function trashRestore(tid) {
  const tdir = path.join(TRASH, path.basename(tid));
  const meta = JSON.parse(await fsp.readFile(path.join(tdir, 'meta.json'), 'utf8'));
  if (meta.kind === 'server') {
    const cfg = meta.cfg;
    if (db.data.servers.some((s) => s.id === cfg.id)) throw new Error('Server existiert bereits');
    if (usedPorts().has(cfg.port)) cfg.port = await allocPort(cfg.port);
    if (usedPorts().has(cfg.rconPort)) cfg.rconPort = await allocPort(35565);
    // Eigene Ports, die inzwischen ein anderer Server hat, fallen weg (Hinweis in der Konsole)
    if (cfg.customPorts && cfg.customPorts.length) {
      const used = usedPorts();
      const lost = cfg.customPorts.filter((p) => used.has(Number(p.port)));
      cfg.customPorts = cfg.customPorts.filter((p) => !lost.includes(p));
      if (lost.length) console.log(`[Papierkorb] ${cfg.name}: eigene Ports entfernt (inzwischen vergeben): ${lost.map((p) => p.name + ' ' + p.port).join(', ')}`);
    }
    await fsp.rename(path.join(tdir, 'files'), P.server(cfg.id));
    db.data.servers.push(cfg);
    db.data.players[cfg.id] = meta.players || {};
    // Zeitpläne kommen mit zurück (1.12.3). Der nächste Termin wird neu berechnet, sonst liefe sofort alles Versäumte los
    for (const s of meta.schedules || []) if (!db.data.schedules.some((x) => x.id === s.id)) db.data.schedules.push({ ...s, nextRun: require('./scheduler').plan({ ...s, lastRun: Date.now() }) });
    db.save();
    instances.set(cfg.id, new Instance(cfg));
    bus.emit('servers');
    bus.emit('schedules', cfg.id);
  } else if (meta.kind === 'file') {
    const inst = get(meta.serverId);
    const { safeJoin } = require('../core/util');
    let dest = safeJoin(inst.dir, meta.path);
    if (fs.existsSync(dest)) dest += '.wiederhergestellt-' + Date.now();
    await fsp.mkdir(path.dirname(dest), { recursive: true });
    await fsp.rename(path.join(tdir, 'item'), dest);
  }
  await fsp.rm(tdir, { recursive: true, force: true });
  return meta;
}

async function trashFile(inst, rel, abs, user) {
  const tid = `${Date.now()}-${id(3)}`;
  const tdir = path.join(TRASH, tid);
  await fsp.mkdir(tdir, { recursive: true });
  await moveToTrash(abs, path.join(tdir, 'item'), tdir);
  await fsp.writeFile(path.join(tdir, 'meta.json'), JSON.stringify({ kind: 'file', serverId: inst.id, path: rel, deletedAt: Date.now(), by: user && user.username }));
}

// Verwaiste Reste ohne meta.json (z. B. aus älteren Versionen nach fehlgeschlagenem Löschen) – unsichtbar in
// der Liste, belegen aber Platz. Erst nach 10 Minuten, damit ein gerade laufendes Löschen nicht gestört wird.
async function trashOrphans(minAgeMs = 10 * 60e3) {
  const out = [];
  for (const d of await fsp.readdir(TRASH).catch(() => [])) {
    const dir = path.join(TRASH, d);
    if (fs.existsSync(path.join(dir, 'meta.json'))) continue;
    const st = await fsp.stat(dir).catch(() => null);
    if (st && Date.now() - st.mtimeMs > minAgeMs) out.push({ id: d, size: await dirSize(dir) });
  }
  return out;
}

// Papierkorb leeren: alle übergebenen Einträge endgültig löschen (Admins: verwaiste Reste gleich mit)
async function trashPurgeMany(ids, { orphans = false } = {}) {
  let freed = 0;
  const all = orphans ? [...ids, ...(await trashOrphans())] : ids;
  for (const t of all) {
    freed += t.size || 0;
    await fsp.rm(path.join(TRASH, path.basename(t.id)), { recursive: true, force: true });
  }
  return { count: ids.length, freed };
}

async function trashPurge(tid) {
  if (tid) return fsp.rm(path.join(TRASH, path.basename(tid)), { recursive: true, force: true });
  // Automatisch: nach der eingestellten Zeit (bis 1.10.0 fest nach 14 Tagen, auch wenn mehr eingestellt war)
  const days = require('../core/storage').settings().trashDays || 7;
  for (const t of await trashList()) if (Date.now() - t.deletedAt > days * 864e5) await fsp.rm(path.join(TRASH, t.id), { recursive: true, force: true });
  for (const t of await trashOrphans(24 * 3600e3)) await fsp.rm(path.join(TRASH, t.id), { recursive: true, force: true });
}

// ---------- Versions-Watcher: neue Versionen & Builds live erkennen ----------
async function refreshVersions(notify = true) {
  const found = [];
  for (const l of loaders.list) {
    if (l.id === 'custom') continue;
    try {
      const vs = await l.versions();
      const latestStable = (vs.find((v) => v.stable) || vs[0] || {}).id;
      const known = db.data.knownVersions[l.id];
      if (known && latestStable && known !== latestStable && cmpVersion(latestStable, known) > 0 && notify) {
        found.push({ loader: l.id, version: latestStable });
        notifyAll('version', `${l.name} ${latestStable} ist verfügbar`, `Neue Version für ${l.name} erschienen.`, { loader: l.id, version: latestStable });
      }
      if (latestStable) db.data.knownVersions[l.id] = latestStable;
    } catch {}
  }
  // Server-spezifisch: neue Builds derselben MC-Version
  for (const inst of all()) {
    const c = inst.cfg;
    const l = loaders.byId[c.type];
    if (!l || !c.installed || ['custom', 'vanilla', 'spigot'].includes(c.type) || c.autoUpdate === 'off') continue;
    try {
      // Vom Modpack verlangter Loader-Build (Crash-Doktor): kein Update anbieten, sonst startet der Server wieder nicht
      if (c.buildPinned && String(c.buildPinned.build) === String(c.build)) { c.updateAvailable = null; continue; }
      const builds = await l.builds(c.mcVersion);
      const latest = builds.find((b) => b.stable) || builds[0];
      if (!latest || String(latest.id) === String(c.build)) { c.updateAvailable = null; continue; }
      const newer = /^\d+$/.test(latest.id) && /^\d+$/.test(c.build || '') ? Number(latest.id) > Number(c.build) : cmpVersion(latest.id, c.build || '0') > 0;
      if (!newer) { c.updateAvailable = null; continue; }
      if (!c.updateAvailable || c.updateAvailable.build !== latest.id) {
        c.updateAvailable = { build: latest.id, label: latest.label || latest.id, found: Date.now() };
        notifyAll('update', `Update für ${c.name}`, `${l.name} Build ${latest.label || latest.id} verfügbar (installiert: ${c.build}).`, { serverId: c.id });
        // Vorab in den Cache laden, damit das Update später sofort geht
        if (db.data.settings.autoPrefetch) prefetch(c, latest.id).catch(() => {});
        if (c.autoUpdate === 'auto') {
          c.pendingUpdate = { build: latest.id };
          if (!inst.proc && inst.state !== 'installing') changeSoftware(inst, { build: latest.id }).catch(() => {});
        }
      }
    } catch {}
  }
  db.save();
  bus.emit('servers');
  return found;
}
async function prefetch(cfg, build) {
  const l = loaders.byId[cfg.type];
  if (!['paper', 'folia', 'purpur', 'velocity', 'waterfall', 'leaf', 'mohist'].includes(l.id)) return;
  const tmp = path.join(P.tmp, 'prefetch-' + id(3));
  await l.install({ dir: tmp, version: cfg.mcVersion, build, log: () => {}, progress: () => {} });
  await fsp.rm(tmp, { recursive: true, force: true });
}

// ---------- Benachrichtigungen ----------
function notifyAll(kind, title, body, data = {}) {
  const n = { id: id(5), t: Date.now(), kind, title, body, data, read: [] };
  db.data.notifications.unshift(n);
  db.data.notifications = db.data.notifications.slice(0, 200);
  db.save();
  bus.emit('notification', n);
  return n;
}

// ---------- Boot / Shutdown ----------
async function boot() {
  // Falsche Bind-IPs (z. B. vom Browser eingetragener Benutzername) aus älteren Versionen entfernen
  if (!isBindIp(db.data.settings.defaultBindIp)) { console.log(`[CraftDock] Ungültige Standard-Bind-IP „${db.data.settings.defaultBindIp}“ entfernt`); db.data.settings.defaultBindIp = ''; }
  for (const cfg of db.data.servers) if (!isBindIp(cfg.bindIp)) { console.log(`[CraftDock] ${cfg.name}: ungültige Bind-IP „${cfg.bindIp}“ entfernt`); cfg.bindIp = ''; }
  for (const cfg of db.data.servers) instances.set(cfg.id, new Instance(cfg));
  // Abgebrochene Kopien vom Duplizieren (Panel mittendrin beendet)
  for (const n of await fsp.readdir(P.servers).catch(() => [])) if (n.endsWith('.clone-part')) await fsp.rm(path.join(P.servers, n), { recursive: true, force: true }).catch(() => {});
  // Verwaiste Prozesse aus einem vorherigen Lauf beenden
  for (const cfg of db.data.servers) {
    if (cfg.lastPid) {
      try { process.kill(cfg.lastPid, 0); process.kill(cfg.lastPid, 'SIGKILL'); } catch {}
      cfg.lastPid = null;
    }
  }
  db.save();
  // Unterbrochene Wiederherstellungen auflösen, bevor ein Server startet (sonst liefe er auf einem halben Ordner)
  await require('./backups').recoverRestores().catch((e) => console.error('[Wiederherstellung] Prüfung fehlgeschlagen:', e.message));
  for (const inst of all()) {
    if (inst.cfg.autoStart && inst.cfg.installed) inst.start('autostart').catch(() => {});
    else if (inst.cfg.sleep && inst.cfg.sleep.enabled && inst.cfg.installed && inst.cfg.sleepOnBoot) inst.startSleeper();
  }
  bus.on('state', (sid, s) => {
    const i = instances.get(sid);
    if (!i) return;
    i.cfg.lastPid = i.proc ? i.proc.pid : null;
    db.save();
  });
  // Jede Minute nachsehen, damit ein geändertes Intervall sofort gilt (1.12.3)
  let checked = Date.now();
  setTimeout(() => refreshVersions(true).catch(() => {}), 20e3);
  setInterval(() => {
    if (Date.now() - checked < Math.max(5, db.data.settings.versionRefreshMinutes || 30) * 60e3) return;
    checked = Date.now();
    refreshVersions(true).catch(() => {});
  }, 60e3).unref();
  setInterval(() => trashPurge().catch(() => {}), 6 * 3600e3).unref();
  // Beim Start verwaiste Papierkorb-Reste wegräumen
  trashOrphans().then((list) => Promise.all(list.map((t) => fsp.rm(path.join(TRASH, t.id), { recursive: true, force: true })))).catch(() => {});
}

async function shutdown() {
  await Promise.all(all().map(async (i) => {
    if (i.active) await i.stop('panel-shutdown', 45e3).catch(() => {});
    i.flushEvents();
    await i.stopSleeper(true).catch(() => {});
  }));
}

module.exports = {
  instances, get, all, create, install, reinstall, assertIdle, discard, changeSoftware, applyPendingUpdate, afterOnline, remove,
  trashList, trashRestore, trashFile, trashPurge, trashPurgeMany, refreshVersions, notifyAll, boot, shutdown,
  allocPort, usedPorts, publicCfg, TRASH, setTask,
};
