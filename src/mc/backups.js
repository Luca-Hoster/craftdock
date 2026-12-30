'use strict';
// Backups als .tar.gz – im laufenden Betrieb sicher (save-off / save-all flush / save-on).
const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const tarball = require('../core/tarball');
const P = require('../core/paths');
const bus = require('../core/bus');
const db = require('../core/db');
const { id, dirSize } = require('../core/util');

const DEFAULT_EXCLUDE = ['logs', 'crash-reports', 'cache', '.craftdock/hashcache.json', '.craftdock/history', '.craftdock/events.json'];
const MAP_EXCLUDE = ['bluemap/web/maps', 'plugins/BlueMap/web/maps', 'dynmap/web/tiles', 'plugins/dynmap/web/tiles', 'squaremap/web/tiles', 'plugins/squaremap/web/tiles'];
const storage = require('../core/storage');
function defaultExclude() { return storage.settings().excludeMaps !== false ? DEFAULT_EXCLUDE.concat(MAP_EXCLUDE) : DEFAULT_EXCLUDE; }
const running = new Map();
// Nicht im Backup enthalten – beim Wiederherstellen vom alten Stand übernommen
const KEEP_ON_RESTORE = ['logs', 'crash-reports', 'cache'];

function dir(inst) { return P.serverBackups(inst.id); }
const backupIndex = require('../core/backupindex');
const index = (inst) => backupIndex.read(inst.id);
const editIndex = (inst, fn) => backupIndex.edit(inst.id, fn);

function waitSaved(inst, ms = 30000, signal) {
  return new Promise((resolve) => {
    const ev = 'saved:' + inst.id;
    const done = () => { clearTimeout(t); bus.off(ev, done); if (signal) signal.removeEventListener('abort', done); resolve(); };
    const t = setTimeout(done, ms);
    bus.on(ev, done);
    if (signal) signal.addEventListener('abort', done, { once: true });
  });
}

const BUSY = 'Gerade wird ein Backup wiederhergestellt – bitte warten';
const cancelledError = () => Object.assign(new Error('Backup abgebrochen'), { status: 409, cancelled: true });

// Packt den Serverordner in die Datei – abbrechbar: dann wird nichts Neues mehr gelesen, die Datei geschlossen
// und erst danach abgelehnt (Windows lässt offene Dateien nicht löschen)
function packTo(file, opts, signal) {
  return new Promise((resolve, reject) => {
    const pack = tarball.pack(opts, ['.']);
    const out = fs.createWriteStream(file);
    let failed = null;
    const stop = (e) => {
      if (failed) return;
      failed = e;
      signal.removeEventListener('abort', onAbort);
      try { pack.unpipe(out); } catch {}
      try { pack.resume(); pack.destroy(); } catch {}
      if (out.closed) reject(e); else { out.once('close', () => reject(e)); out.destroy(); }
    };
    const onAbort = () => stop(cancelledError());
    signal.addEventListener('abort', onAbort, { once: true });
    pack.on('error', stop);
    out.on('error', stop);
    out.on('close', () => { if (!failed) { signal.removeEventListener('abort', onAbort); resolve(); } });
    pack.pipe(out);
  });
}

function setTask(inst, task) {
  inst.task = task;
  bus.emit('task', inst.id, task);
}

async function create(inst, { note = '', auto = false, by = null, exclude, onStart, restoreOf } = {}) {
  if (running.has(inst.id)) throw Object.assign(new Error('Es läuft bereits ein Backup'), { status: 409 });
  if (inst.restoring && !restoreOf) throw Object.assign(new Error(BUSY), { status: 409 });
  if (inst.removing) throw Object.assign(new Error('Der Server wird gerade gelöscht'), { status: 409 });
  const bid = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19) + '-' + id(2);
  const file = path.join(dir(inst), bid + '.tar.gz');
  // Sofort belegen – sonst starten zwei schnelle Klicks während der Prüfungen zwei Backups
  const job = { file, ac: new AbortController(), packed: false };
  const signal = job.ac.signal;
  running.set(inst.id, job);
  // Bei Paperclip-basierten Servern werden libraries/ und versions/ beim Start neu entpackt -> nicht sichern
  const regen = ['paper', 'folia', 'purpur', 'leaf', 'velocity', 'waterfall'].includes(inst.cfg.type) ? ['libraries', 'versions'] : [];
  const excl = new Set([...(exclude || inst.cfg.backup?.exclude || []), ...defaultExclude(), ...regen].map((x) => x.replace(/\\/g, '/').replace(/\/$/, '')));
  // BlueMap lädt seinen Minecraft-Client selbst neu herunter
  const exclRe = [/(^|\/)bluemap\/minecraft-client-[^/]+\.jar$/i];
  try {
    await fsp.mkdir(dir(inst), { recursive: true });
    setTask(inst, { type: 'backup', label: 'Backup wird vorbereitet', progress: 0, detail: 'Speicherplatz wird geprüft …' });
    await storage.ensureSpaceForBackup(inst);
    if (signal.aborted) throw cancelledError();
  } catch (e) {
    running.delete(inst.id);
    setTask(inst, null);
    // Geplante Backups hat niemand angeklickt – dann muss die Meldung live kommen
    if (auto && !e.cancelled) inst.event('backupFailed', { error: e.message, auto: true });
    throw e;
  }
  const t0 = Date.now();
  const online = inst.state === 'online' && inst.proc && !inst.loader.proxy;
  setTask(inst, { type: 'backup', label: 'Backup wird erstellt', progress: 0, detail: online ? 'Welt wird gespeichert …' : 'Dateien werden gezählt …' });
  if (onStart) onStart();
  try {
    if (online) {
      inst.command('save-off', 'CraftDock');
      const w = waitSaved(inst, 30000, signal);
      inst.command('save-all flush', 'CraftDock');
      await w;
    }
    if (signal.aborted) throw cancelledError();
    // Dateien zählen für Fortschritt
    let total = 0, doneCount = 0;
    const walk = async (d, rel = '') => {
      for (const e of await fsp.readdir(d, { withFileTypes: true }).catch(() => [])) {
        const r = rel ? rel + '/' + e.name : e.name;
        if (excl.has(r) || e.name === 'session.lock') continue;
        if (e.isDirectory()) await walk(path.join(d, e.name), r); else total++;
      }
    };
    await walk(inst.dir);
    if (signal.aborted) throw cancelledError();
    let last = 0;
    await packTo(file, {
      gzip: { level: Math.min(9, Math.max(1, storage.settings().compression || 6)) }, cwd: inst.dir, portable: true,
      filter: (p, stat) => {
        if (signal.aborted) return false;
        const rel = p.replace(/^\.\//, '').replace(/\\/g, '/');
        for (const x of excl) if (rel === x || rel.startsWith(x + '/')) return false;
        if (exclRe.some((r) => r.test(rel))) return false;
        if (rel.endsWith('session.lock')) return false;
        if (stat && !stat.isDirectory()) {
          doneCount++;
          const pct = total ? Math.floor((doneCount / total) * 100) : 0;
          if (pct !== last) { last = pct; setTask(inst, { type: 'backup', label: 'Backup wird erstellt', progress: pct, detail: `${doneCount}/${total} Dateien` }); }
        }
        return true;
      },
    }, signal);
    // Ab hier ist das Backup fertig gepackt – Abbrechen greift nicht mehr
    job.packed = true;
    const size = (await fsp.stat(file)).size;
    const entry = { id: bid, file: bid + '.tar.gz', size, created: Date.now(), note, auto, by, duration: Date.now() - t0, files: total, locked: false, software: { type: inst.cfg.type, mcVersion: inst.cfg.mcVersion, build: inst.cfg.build } };
    // Merken, wofür es angelegt wurde: Bricht das Wiederherstellen ab, ist es überflüssig und kommt wieder weg
    if (restoreOf) entry.restoreOf = restoreOf;
    await editIndex(inst, (list) => [entry, ...list]);
    if (!restoreOf) await enforceRetention().catch((e) => console.warn('[Backup] Aufräumen:', e.message));
    inst.event('backup', { id: bid, size });
    inst.panel(`Backup erstellt ✓ (${(size / 1048576).toFixed(1)} MB in ${((Date.now() - t0) / 1000).toFixed(1)}s)`);
    return entry;
  } catch (e) {
    await fsp.rm(file, { force: true }).catch(() => {});
    if (e.cancelled) inst.panel('Backup abgebrochen – die angefangene Datei wurde gelöscht');
    else {
      inst.panel('Backup fehlgeschlagen: ' + e.message);
      inst.event('backupFailed', { error: e.message, auto });
    }
    throw e;
  } finally {
    if (online && inst.proc) { try { inst.command('save-on', 'CraftDock'); } catch {} }
    running.delete(inst.id);
    setTask(inst, null);
  }
}

async function enforceRetention() {
  const removed = await storage.enforceBackups();
  if (removed.length) bus.emit('backupsPruned', removed.length);
}

// Prüfungen vor dem Wiederherstellen – die Oberfläche bekommt den Grund sofort als Meldung
async function checkRestore(inst, bid) {
  const b = (await index(inst)).find((x) => x.id === bid);
  if (!b) throw Object.assign(new Error('Backup nicht gefunden'), { status: 404 });
  if (inst.restoring) throw Object.assign(new Error(BUSY), { status: 409 });
  require('./manager').assertIdle(inst, { active: true }); // Backup, Installation, Software-Wechsel oder Löschen läuft
  return b;
}
async function restore(inst, bid, opts = {}) {
  const b = await checkRestore(inst, bid);
  // Ab hier bis zum Setzen kein await: Ein zweiter Klick kommt nicht mehr dazwischen (1.12.1). Solange startet der Server
  // auch nicht (instance.start) und es läuft kein anderes Backup
  inst.restoring = true;
  const wasRunning = inst.active;
  let noStart = false;
  storage.inUse.add(bid);
  try {
    if (wasRunning) await inst.stop('restore');
    await doRestore(inst, b, opts);
  } catch (e) {
    noStart = !!e.noStart;
    throw e;
  } finally {
    // Erst jetzt darf die Aufbewahrung dieses Backup wieder wegräumen. Der Server läuft danach weiter wie vorher –
    // auch wenn das Wiederherstellen nicht geklappt hat
    storage.inUse.delete(bid);
    inst.restoring = false;
    await enforceRetention().catch(() => {});
    if (wasRunning && !noStart) inst.start('restore').catch(() => {});
  }
}
async function doRestore(inst, b, { safety = db.data.settings.safetyBackups !== false, by } = {}) {
  const bid = b.id;
  let s = null;
  // Nichts verändert -> das Sicherheits-Backup ist nur eine Kopie und würde bloß ein echtes Backup verdrängen
  const dropSafety = () => (s ? discard(inst, s.id).catch(() => {}) : null);
  if (safety) {
    inst.panel('Erstelle Sicherheits-Backup des aktuellen Stands …');
    try { s = await create(inst, { note: `Automatisch vor Wiederherstellung von ${bid}`, auto: true, by, restoreOf: bid }); } catch (e) {
      // Sicherheits-Backup abgebrochen/fehlgeschlagen -> nichts wiederherstellen
      inst.panel('Wiederherstellung nicht durchgeführt – der aktuelle Stand bleibt');
      throw e;
    }
    // Sicherheits-Backup sperren, damit die Aufbewahrung es nicht sofort löscht
    await update(inst, s.id, { locked: true });
  }
  let moved = false;
  setTask(inst, { type: 'restore', label: 'Backup wird wiederhergestellt', progress: 10 });
  const old = inst.dir + '.restore-old-' + Date.now();
  try {
    await fsp.rename(inst.dir, old);
    moved = true;
    await fsp.mkdir(inst.dir, { recursive: true });
    await tarball.unpack(path.join(dir(inst), b.file), inst.dir);
    // Ausgeschlossene Ordner (Logs etc.) vom alten Stand übernehmen
    for (const x of KEEP_ON_RESTORE) {
      if (fs.existsSync(path.join(old, x)) && !fs.existsSync(path.join(inst.dir, x))) await fsp.rename(path.join(old, x), path.join(inst.dir, x)).catch(() => {});
    }
    if (b.software && b.software.type === inst.cfg.type) Object.assign(inst.cfg, { mcVersion: b.software.mcVersion, build: b.software.build });
    db.save(true);
    // Ab jetzt ist das Sicherheits-Backup der einzige Weg zurück – es bleibt
    if (s) await editIndex(inst, (list) => { const e = list.find((x) => x.id === s.id); if (!e) return null; delete e.restoreOf; return list; });
    // Ab hier gilt der neue Stand: alter Ordner heißt jetzt „fertig“ – bricht das Löschen ab, räumt der
    // nächste Panel-Start ihn weg (recoverRestores), statt den neuen Stand zurückzudrehen
    const doneDir = old.replace('.restore-old-', '.restore-done-');
    await fsp.rename(old, doneDir).catch(() => {});
    await fsp.rm(fs.existsSync(doneDir) ? doneDir : old, { recursive: true, force: true });
    inst.panel(`Backup ${bid} wiederhergestellt ✓`);
    inst.event('restore', { id: bid });
  } catch (e) {
    // Rückfall: alten Stand zurückholen – nur wenn er wirklich schon weggeschoben war (sonst liegt er noch an seinem Platz)
    let back = !moved;
    if (moved) {
      await fsp.rm(inst.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(() => {});
      for (let i = 0; i < 10 && !back; i++) {
        try { await fsp.rename(old, inst.dir); back = true; } catch { await new Promise((r) => setTimeout(r, 300)); }
      }
    }
    if (back) {
      await dropSafety();
      inst.panel('Wiederherstellung fehlgeschlagen, alter Stand bleibt erhalten: ' + e.message);
    } else {
      e.noStart = true; // ohne Serverordner nicht starten – der nächste Neustart holt ihn zurück (recoverRestores)
      inst.panel('Wiederherstellung fehlgeschlagen: ' + e.message);
      inst.panel('Der alte Stand ließ sich noch nicht zurücklegen, eine andere Anwendung benutzt den Ordner. Er ist sicher und kommt beim nächsten Neustart von CraftDock zurück.');
    }
    throw e;
  } finally {
    setTask(inst, null);
  }
}

function remove(inst, bid) {
  return editIndex(inst, async (list) => {
    const b = list.find((x) => x.id === bid);
    if (!b) return null;
    if (storage.inUse.has(bid)) throw Object.assign(new Error('Dieses Backup wird gerade wiederhergestellt'), { status: 409 });
    if (b.locked) throw Object.assign(new Error('Backup ist gesperrt – erst entsperren'), { status: 409 });
    await fsp.rm(path.join(dir(inst), b.file), { force: true });
    return list.filter((x) => x.id !== bid);
  });
}
// Sicherheits-Backup einer abgebrochenen Wiederherstellung wegwerfen
function discard(inst, bid) {
  return editIndex(inst, async (list) => {
    const b = list.find((x) => x.id === bid);
    if (!b || !b.restoreOf) return null;
    await fsp.rm(path.join(dir(inst), b.file), { force: true });
    return list.filter((x) => x.id !== bid);
  });
}

async function update(inst, bid, patch) {
  let b;
  await editIndex(inst, (list) => {
    b = list.find((x) => x.id === bid);
    if (!b) throw Object.assign(new Error('Backup nicht gefunden'), { status: 404 });
    if ('locked' in patch) b.locked = !!patch.locked;
    if ('note' in patch) b.note = String(patch.note).slice(0, 200);
    return list;
  });
  return b;
}

function filePath(inst, bid) { return path.join(dir(inst), bid + '.tar.gz'); }

// Für den Knopf im Panel: wartet nur die Prüfungen ab (Platz, Backup-Plätze, läuft schon) und meldet deren
// Fehler direkt zurück – das eigentliche Packen läuft danach im Hintergrund weiter
function start(inst, opts = {}) {
  return new Promise((resolve, reject) => {
    create(inst, { ...opts, onStart: resolve }).catch(reject);
  });
}

// Beim Panel-Start (vor dem Autostart): Reste einer Wiederherstellung, die durch Absturz/Neustart/Stromausfall
// unterbrochen wurde. „restore-old“ = noch nicht fertig → alten Stand zurück (Server wie vor dem Klick);
// „restore-done“ = neuer Stand war schon komplett, nur das Löschen fehlte → Rest weg.
async function recoverRestores() {
  const manager = require('./manager');
  const groups = new Map();
  for (const name of await fsp.readdir(P.servers).catch(() => [])) {
    const m = name.match(/^(.+)\.restore-(old|done)-(\d+)$/);
    if (!m) continue;
    if (!groups.has(m[1])) groups.set(m[1], []);
    groups.get(m[1]).push({ name, kind: m[2], ts: Number(m[3]) });
  }
  for (const [sid, items] of groups) {
    const inst = manager.instances.get(sid) || null;
    const say = (t) => { console.log(`[Wiederherstellung] ${sid}: ${t}`); if (inst) inst.panel(t); };
    const live = P.server(sid);
    // Der neueste unfertige Rest ist der echte alte Stand – nur der wird zurückgeholt
    const back = inst ? items.filter((x) => x.kind === 'old').sort((a, b) => b.ts - a.ts)[0] : null;
    for (const it of items) {
      const full = path.join(P.servers, it.name);
      if (it === back) {
        // Logs usw. waren evtl. schon in den halben neuen Ordner gewandert – vorher zurückholen
        for (const x of KEEP_ON_RESTORE) {
          if (!fs.existsSync(path.join(full, x)) && fs.existsSync(path.join(live, x))) await fsp.rename(path.join(live, x), path.join(full, x)).catch(() => {});
        }
        await fsp.rm(live, { recursive: true, force: true });
        await fsp.rename(full, live);
        say('Eine Wiederherstellung wurde unterbrochen (Neustart des Panels) – der Stand von vorher ist zurück, nichts verloren');
      } else {
        const size = await dirSize(full).catch(() => 0);
        await fsp.rm(full, { recursive: true, force: true });
        say(`Rest einer früheren Wiederherstellung aufgeräumt (${(size / 1048576).toFixed(1)} MB)`);
      }
    }
  }
  // Mitten im Wiederherstellen neu gestartet: Der alte Stand ist da, das Sicherheits-Backup dazu überflüssig – sonst würde
  // es beim nächsten Aufräumen genau das Backup verdrängen, das man zurückholen wollte
  for (const inst of manager.instances.values()) {
    for (const b of await index(inst)) if (b.restoreOf) await discard(inst, b.id).catch(() => {});
  }
}

// Laufendes Backup abbrechen – die angefangene Datei löscht create() selbst, sobald sie geschlossen ist
function cancel(inst) {
  const job = running.get(inst.id);
  if (!job || job.packed || job.ac.signal.aborted) return false;
  job.ac.abort();
  setTask(inst, { type: 'backup', label: 'Backup wird abgebrochen …', progress: 0, detail: 'Angefangene Datei wird gelöscht', cancelling: true });
  return true;
}

// Backup-Dateien, die in keiner Liste stehen und gerade nicht gepackt werden, sind Reste (z. B. Neustart
// mitten im Backup) – die sieht niemand im Panel, also weg damit
async function sweepOrphans() {
  let freed = 0, count = 0;
  for (const sid of await fsp.readdir(P.backups).catch(() => [])) {
    const d = path.join(P.backups, sid);
    if (running.has(sid)) continue;
    // Fehlt die Liste oder ist sie beschädigt, wird sie aus den Dateien neu aufgebaut – nie deswegen löschen (1.12.3)
    if (!(await backupIndex.ensure(sid).catch(() => false))) continue;
    let list;
    try { list = JSON.parse(await fsp.readFile(path.join(d, 'index.json'), 'utf8')); } catch { continue; }
    if (!Array.isArray(list)) continue;
    const known = new Set(list.map((b) => b.file));
    for (const f of await fsp.readdir(d).catch(() => [])) {
      if (!f.endsWith('.tar.gz') || known.has(f)) continue;
      // Die Datei eines laufenden Backups entsteht erst nach running.set – hier also noch einmal prüfen
      if (running.has(sid)) break;
      const st = await fsp.stat(path.join(d, f)).catch(() => null);
      if (!st || !st.isFile()) continue;
      await fsp.rm(path.join(d, f), { force: true }).catch(() => {});
      freed += st.size; count++;
    }
  }
  if (count) console.log(`[Backup] ${count} verwaiste Backup-Datei(en) gelöscht (${(freed / 1048576).toFixed(1)} MB)`);
  return { count, freed };
}

module.exports = { create, start, cancel, sweepOrphans, recoverRestores, checkRestore, restore, remove, update, index, filePath, running, get DEFAULT_EXCLUDE() { return defaultExclude(); } };
