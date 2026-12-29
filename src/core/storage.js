'use strict';
// Speicherverwaltung: Profile, intelligente Backup-Aufbewahrung (GFS), globales Budget,
// automatisches Aufräumen von Logs, JAR-Cache, Java-Laufzeiten und Papierkorb.
const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const P = require('./paths');
const db = require('./db');
const { dirSize } = require('./util');

const GB = 1024 ** 3;

const PROFILES = {
  small: {
    label: 'Kleine SSD', hint: 'bis ca. 128 GB – sparsam mit Speicher',
    backupBudgetGB: 10, minFreeGB: 5, keepLast: 3, daily: 3, weekly: 1, monthly: 0, compression: 9,
    jarCacheMaxGB: 1, trashDays: 3, logDays: 7, chatDays: 7, excludeMaps: true,
  },
  standard: {
    label: 'Standard', hint: '256–512 GB – ausgewogen',
    backupBudgetGB: 50, minFreeGB: 10, keepLast: 5, daily: 7, weekly: 4, monthly: 2, compression: 6,
    jarCacheMaxGB: 3, trashDays: 7, logDays: 30, chatDays: 30, excludeMaps: true,
  },
  large: {
    label: 'Viel Speicher', hint: '1 TB oder mehr – lange Historie',
    backupBudgetGB: 250, minFreeGB: 25, keepLast: 10, daily: 14, weekly: 8, monthly: 6, compression: 6,
    jarCacheMaxGB: 10, trashDays: 14, logDays: 90, chatDays: 90, excludeMaps: false,
  },
};

function settings() {
  if (!db.data.settings.storage) db.data.settings.storage = { profile: 'standard', auto: true, ...PROFILES.standard };
  const st = db.data.settings.storage;
  // Neue Einstellungen (nach Updates) aus dem Profil ergänzen
  const base = PROFILES[st.profile] || PROFILES.standard;
  for (const [k, v] of Object.entries(base)) if (st[k] === undefined) st[k] = v;
  return st;
}

async function disk() {
  try {
    const s = await fsp.statfs(P.data);
    return { total: s.blocks * s.bsize, free: s.bavail * s.bsize };
  } catch { return { total: 0, free: 0 }; }
}

async function recommend() {
  const d = await disk();
  const totalGB = d.total / GB;
  const id = totalGB <= 160 ? 'small' : totalGB <= 700 ? 'standard' : 'large';
  const p = { ...PROFILES[id] };
  // Budget nie größer als 35 % des freien Platzes
  p.backupBudgetGB = Math.max(2, Math.min(p.backupBudgetGB, Math.floor((d.free / GB) * 0.35)));
  return { profile: id, settings: p, disk: d, profiles: PROFILES };
}

function applyProfile(id, overrides = {}) {
  const base = PROFILES[id] || PROFILES.standard;
  const prev = db.data.settings.storage || {};
  db.data.settings.storage = { profile: PROFILES[id] ? id : 'custom', ...base, ...overrides, auto: overrides.auto !== undefined ? !!overrides.auto : !!PROFILES[id], lastPlan: prev.lastPlan };
  db.save();
  return db.data.settings.storage;
}

// ---------- GFS-Aufbewahrung ----------
// Behalte: die letzten N + je eines pro Tag/Woche/Monat im jeweiligen Zeitraum. Gesperrte immer.
function selectKeep(list, st, perServerKeep) {
  const sorted = list.slice().sort((a, b) => b.created - a.created);
  const keep = new Set();
  const keepLast = Math.max(1, perServerKeep || st.keepLast || 3);
  sorted.slice(0, keepLast).forEach((b) => keep.add(b.id));
  sorted.filter((b) => b.locked).forEach((b) => keep.add(b.id));
  const bucket = (days, keyFn) => {
    const seen = new Set();
    const since = Date.now() - days * 864e5;
    for (const b of sorted) {
      if (b.created < since) break;
      const k = keyFn(new Date(b.created));
      if (!seen.has(k)) { seen.add(k); keep.add(b.id); }
    }
  };
  if (st.daily) bucket(st.daily, (d) => d.toDateString());
  if (st.weekly) bucket(st.weekly * 7, (d) => { const x = new Date(d); x.setDate(x.getDate() - ((x.getDay() + 6) % 7)); return x.toDateString(); });
  if (st.monthly) bucket(st.monthly * 31, (d) => `${d.getFullYear()}-${d.getMonth()}`);
  return keep;
}

async function allBackups() {
  const out = [];
  for (const sid of await fsp.readdir(P.backups).catch(() => [])) {
    let list = [];
    try { list = JSON.parse(await fsp.readFile(path.join(P.backups, sid, 'index.json'), 'utf8')); } catch { continue; }
    for (const b of list) out.push({ ...b, serverId: sid });
  }
  return out;
}
async function removeBackup(sid, bid) {
  let done = false;
  await backupIndex.edit(sid, async (list) => {
    const b = list.find((x) => x.id === bid);
    if (!b || b.locked || inUse.has(bid)) return null; // inzwischen gesperrt oder gebraucht
    await fsp.rm(path.join(P.backups, sid, b.file), { force: true }).catch(() => {});
    done = true;
    return list.filter((x) => x.id !== bid);
  });
  return done;
}

// Backups, die gerade wiederhergestellt werden: nie löschen – sonst räumt die Aufbewahrung nach dem Sicherheits-Backup
// genau das Backup weg, das zurückgeholt werden soll (1.12.1)
const inUse = new Set();
const backupIndex = require('./backupindex');
// Wird nach jedem Backup und regelmäßig aufgerufen. Liefert gelöschte Backups.
let enforcing = Promise.resolve([]);
function enforceBackups() {
  const job = enforcing.catch(() => {}).then(enforceNow); // nie zwei Durchgänge gleichzeitig
  enforcing = job;
  return job;
}
async function enforceNow() {
  const st = settings();
  const removed = [];
  const all = await allBackups();
  const byServer = {};
  for (const b of all) (byServer[b.serverId] = byServer[b.serverId] || []).push(b);
  // 1) GFS pro Server
  for (const [sid, list] of Object.entries(byServer)) {
    // Wiederherstellung läuft oder blieb stecken: Das Sicherheits-Backup liegt nur vorübergehend zusätzlich da – aufgeräumt wird danach
    if (list.some((b) => inUse.has(b.id) || b.restoreOf)) continue;
    const cfg = db.data.servers.find((s) => s.id === sid);
    const keep = selectKeep(list, st, cfg && cfg.backup && cfg.backup.keep && cfg.backup.keepOverride ? cfg.backup.keep : null);
    for (const b of list) if (!keep.has(b.id) && await removeBackup(sid, b.id)) removed.push(b);
  }
  if (inUse.size) return removed;
  // 2) Globales Budget: älteste zuerst löschen, neuestes pro Server & gesperrte bleiben
  const budget = (st.backupBudgetGB || 50) * GB;
  let rest = (await allBackups()).filter((b) => !b.restoreOf).sort((a, b) => a.created - b.created);
  let total = rest.reduce((s, b) => s + (b.size || 0), 0);
  const newest = {};
  for (const b of rest) if (!newest[b.serverId] || b.created > newest[b.serverId].created) newest[b.serverId] = b;
  for (const b of rest) {
    if (total <= budget) break;
    if (b.locked || newest[b.serverId].id === b.id) continue;
    if (!(await removeBackup(b.serverId, b.id))) continue;
    total -= b.size || 0;
    removed.push(b);
  }
  return removed;
}

// Vor einem Backup: genug Platz? Sonst aufräumen, sonst klar abbrechen.
async function ensureSpaceForBackup(inst) {
  const st = settings();
  const list = (await allBackups()).filter((b) => b.serverId === inst.id).sort((a, b) => b.created - a.created);
  const estimate = list[0] ? list[0].size * 1.2 : (await dirSize(inst.dir)) * 0.7;
  const minFree = (st.minFreeGB || 5) * GB;
  let d = await disk();
  if (d.free - estimate > minFree) return;
  await cleanup({ quiet: true });
  await enforceBackups();
  d = await disk();
  if (d.free - estimate > minFree) return;
  const err = new Error(`Zu wenig Speicherplatz für ein Backup: frei ${(d.free / GB).toFixed(1)} GB, benötigt ca. ${(estimate / GB).toFixed(1)} GB + ${st.minFreeGB} GB Reserve. Bitte alte Backups löschen oder das Budget anpassen.`);
  err.status = 507;
  throw err;
}

// ---------- Allgemeines Aufräumen ----------
async function cleanup({ logs = true, jars = true, trash = true, tmp = true } = {}) {
  const st = settings();
  const freed = { logs: 0, jars: 0, trash: 0, tmp: 0 };
  if (logs) {
    const maxAge = (st.logDays || 30) * 864e5;
    for (const s of db.data.servers) {
      const d = path.join(P.server(s.id), 'logs');
      for (const f of await fsp.readdir(d).catch(() => [])) {
        if (!f.endsWith('.log.gz')) continue;
        const st2 = await fsp.stat(path.join(d, f)).catch(() => null);
        if (st2 && Date.now() - st2.mtimeMs > maxAge) { freed.logs += st2.size; await fsp.rm(path.join(d, f), { force: true }); }
      }
    }
  }
  if (jars) {
    // Älteste Dateien aus dem JAR-Cache löschen, bis das Limit passt
    const files = [];
    const walk = async (d) => {
      for (const e of await fsp.readdir(d, { withFileTypes: true }).catch(() => [])) {
        const p = path.join(d, e.name);
        if (e.isDirectory()) await walk(p);
        else { const s = await fsp.stat(p).catch(() => null); if (s) files.push({ p, size: s.size, t: s.atimeMs || s.mtimeMs }); }
      }
    };
    await walk(P.jars);
    let total = files.reduce((a, b) => a + b.size, 0);
    const max = (st.jarCacheMaxGB || 3) * GB;
    for (const f of files.sort((a, b) => a.t - b.t)) {
      if (total <= max) break;
      await fsp.rm(f.p, { force: true });
      total -= f.size; freed.jars += f.size;
    }
  }
  if (trash) {
    const tdir = path.join(P.data, 'trash');
    for (const t of await fsp.readdir(tdir).catch(() => [])) {
      const ts = Number(t.split('-')[0]);
      // Verwaiste Reste ohne meta.json (unsichtbar im Papierkorb) nach 10 Minuten ebenfalls entfernen
      const orphan = !fs.existsSync(path.join(tdir, t, 'meta.json')) && ts && Date.now() - ts > 10 * 60e3;
      if (orphan || (ts && Date.now() - ts > (st.trashDays || 7) * 864e5)) {
        freed.trash += await dirSize(path.join(tdir, t));
        await fsp.rm(path.join(tdir, t), { recursive: true, force: true });
      }
    }
  }
  if (tmp) {
    for (const f of await fsp.readdir(P.tmp).catch(() => [])) {
      const p = path.join(P.tmp, f);
      const s = await fsp.stat(p).catch(() => null);
      if (s && Date.now() - s.mtimeMs > 6 * 3600e3) { freed.tmp += s.isDirectory() ? await dirSize(p) : s.size; await fsp.rm(p, { recursive: true, force: true }); }
    }
  }
  return freed;
}

// Ungenutzte Java-Laufzeiten
async function unusedJava() {
  const java = require('../mc/java');
  const needed = new Set();
  for (const s of db.data.servers) {
    if (s.javaPath) continue;
    needed.add(s.javaMajor || (await java.requiredFor(s.type, s.mcVersion)));
  }
  const out = [];
  for (const d of await fsp.readdir(P.java).catch(() => [])) {
    if (/^\d+$/.test(d) && !needed.has(Number(d))) out.push({ major: Number(d), size: await dirSize(path.join(P.java, d)) });
  }
  return out;
}

async function overview() {
  const d = await disk();
  const servers = [];
  for (const s of db.data.servers) servers.push({ id: s.id, name: s.name, size: await dirSize(P.server(s.id)), backups: await dirSize(P.serverBackups(s.id)) });
  return {
    disk: d, settings: settings(), profiles: PROFILES,
    parts: {
      servers: servers.reduce((a, b) => a + b.size, 0),
      backups: await dirSize(P.backups),
      java: await dirSize(P.java),
      cache: await dirSize(P.cache),
      trash: await dirSize(path.join(P.data, 'trash')),
      tmp: await dirSize(P.tmp),
      metrics: await dirSize(P.metrics),
    },
    servers,
    unusedJava: await unusedJava(),
    oldBackups: await require('./leftovers').oldBackups(),
    forecast: forecast(d),
  };
}

// Bei jedem Start und regelmäßig: Festplatte neu vermessen und automatisch umplanen.
// Im Auto-Modus werden Profil und Budget an die aktuelle Platte angepasst.
async function replan(reason = 'start') {
  const st = settings();
  const d = await disk();
  if (!d.total) return null;
  const rec = await recommend();
  const changes = [];
  if (st.auto !== false) {
    if (st.profile !== rec.profile && st.profile !== 'custom') {
      Object.assign(st, rec.profiles[rec.profile], { profile: rec.profile });
      changes.push(`Profil → ${rec.profiles[rec.profile].label}`);
    }
    // Budget an den verfügbaren Platz anpassen (inkl. dem, was Backups schon belegen)
    const used = (await allBackups()).reduce((a, b) => a + (b.size || 0), 0);
    const maxBudget = Math.max(2, Math.floor(((d.free + used) / GB) * 0.35));
    const target = Math.min(rec.profiles[st.profile === 'custom' ? 'standard' : st.profile].backupBudgetGB, maxBudget);
    if (Math.abs(target - st.backupBudgetGB) >= 1) {
      changes.push(`Backup-Budget ${st.backupBudgetGB} GB → ${target} GB`);
      st.backupBudgetGB = target;
    }
  }
  const freePct = (d.free / d.total) * 100;
  let warning = null;
  if (d.free < (st.minFreeGB || 5) * GB || freePct < 8) {
    const freed = await cleanup();
    const removed = await enforceBackups();
    const sum = Object.values(freed).reduce((a, b) => a + b, 0);
    warning = `Wenig Speicher frei (${(d.free / GB).toFixed(1)} GB). Aufgeräumt: ${(sum / 1048576).toFixed(0)} MB, ${removed.length} alte Backups.`;
  }
  st.lastPlan = { t: Date.now(), reason, total: d.total, free: d.free, changes, warning };
  db.save();
  if ((changes.length || warning) && reason !== 'silent') {
    try {
      require('../mc/manager').notifyAll('storage', warning ? 'Speicherplatz knapp' : 'Speicher neu geplant',
        [...changes, warning].filter(Boolean).join(' · '), {});
    } catch {}
  }
  return st.lastPlan;
}

// ---------- Speicher-Verlauf & Prognose (1.6.1) ----------
// Alle 6 Stunden ein Messpunkt in einer eigenen kleinen Datei (nicht in der db, max. 180 Tage ≈ 720 Punkte).
// Daraus: „Reicht noch ca. X Tage" (lineare Ausgleichsgerade über die letzten 30 Tage) und „Was wächst".
const HIST_FILE = path.join(P.data, 'storage-history.json');
const HIST_EVERY = 6 * 3600e3, HIST_KEEP = 180 * 864e5, DAY = 864e5;
let hist = null;
function loadHist() {
  if (hist) return hist;
  try { hist = JSON.parse(fs.readFileSync(HIST_FILE, 'utf8')); } catch { hist = []; }
  if (!Array.isArray(hist)) hist = [];
  return hist;
}
async function sample(force = false) {
  const list = loadHist().filter((p) => p.t <= Date.now()); // Uhr ging vor: sonst käme bis dahin keine Messung mehr
  const last = list[list.length - 1];
  if (!force && last && Date.now() - last.t < HIST_EVERY - 60e3) return null;
  const d = await disk();
  if (!d.total) return null;
  const s = {};
  for (const srv of db.data.servers) s[srv.id] = await dirSize(P.server(srv.id));
  const panel = (await Promise.all([P.java, P.cache, path.join(P.data, 'trash'), P.tmp, P.metrics, P.logs].map((p) => dirSize(p)))).reduce((a, b) => a + b, 0);
  const pt = { t: Date.now(), used: d.total - d.free, total: d.total, s, b: await dirSize(P.backups), p: panel };
  list.push(pt);
  while (list.length && list[0].t < Date.now() - HIST_KEEP) list.shift();
  const tmp = HIST_FILE + '.tmp';
  await fsp.writeFile(tmp, JSON.stringify(list));
  await fsp.rename(tmp, HIST_FILE);
  return pt;
}
// Nur Punkte, die zusammenpassen: keine aus der Zukunft, und nach einem Wechsel der Platte zählt erst die neue
function usable(list, now) {
  const l = list.filter((p) => p.t <= now);
  let from = 0;
  for (let i = 1; i < l.length; i++) if (l[i].total && l[i - 1].total && Math.abs(l[i].total - l[i - 1].total) > l[i - 1].total * 0.05) from = i;
  return l.slice(from);
}
function forecast(d) {
  const now = Date.now();
  const list = usable(loadHist(), now);
  const chart = list.filter((p) => p.t >= now - 90 * DAY).map((p) => [p.t, p.used]);
  if (!list.length) return { state: 'learning', since: null, readyAt: now + 2 * DAY, chart };
  const win = list.filter((p) => p.t >= now - 30 * DAY);
  const first = win[0], last = win[win.length - 1];
  if (!first) return { state: 'learning', since: null, readyAt: now + 2 * DAY, chart }; // war über 30 Tage aus
  if (win.length < 4 || last.t - first.t < 2 * DAY) return { state: 'learning', since: list[0].t, readyAt: Math.max(list[0].t, first.t) + 2 * DAY, chart };
  // Ausgleichsgerade: belegter Platz über der Zeit (in Tagen) – ein einzelner Ausreißer (großes Backup) zählt nicht voll
  const n = win.length, xs = win.map((p) => (p.t - first.t) / DAY), ys = win.map((p) => p.used);
  const mx = xs.reduce((a, b) => a + b, 0) / n, my = ys.reduce((a, b) => a + b, 0) / n;
  let num = 0, den = 0;
  for (let i = 0; i < n; i++) { num += (xs[i] - mx) * (ys[i] - my); den += (xs[i] - mx) ** 2; }
  const perDay = den ? num / den : 0;
  // Was ist gewachsen? Erster gegen letzten Punkt im Fenster
  const names = new Map(db.data.servers.map((s) => [s.id, s.name]));
  const growth = [];
  for (const id of new Set([...Object.keys(first.s || {}), ...Object.keys(last.s || {})])) {
    if (!names.has(id)) continue; // gelöschte Server nicht aufführen
    growth.push({ kind: 'server', id, label: names.get(id), delta: ((last.s || {})[id] || 0) - ((first.s || {})[id] || 0) });
  }
  growth.push({ kind: 'backups', label: 'Backups', delta: (last.b || 0) - (first.b || 0) });
  growth.push({ kind: 'panel', label: 'Java, Cache, Logs & Papierkorb', delta: (last.p || 0) - (first.p || 0) });
  const craft = (p) => Object.values(p.s || {}).reduce((a, b) => a + b, 0) + (p.b || 0) + (p.p || 0);
  growth.push({ kind: 'other', label: 'Andere Programme', delta: (last.used - craft(last)) - (first.used - craft(first)) });
  const st = settings();
  const budget = (st.backupBudgetGB || 0) * GB;
  const res = {
    since: list[0].t, from: first.t, perDay, chart,
    growth: growth.filter((g) => Math.abs(g.delta) >= 50 * 1048576).sort((a, b) => b.delta - a.delta),
    backupsAtBudget: budget > 0 && (last.b || 0) >= budget * 0.9,
  };
  if (perDay < 50 * 1048576) return { ...res, state: 'stable' }; // weniger als 50 MB/Tag = praktisch gleichbleibend
  const days = d.free / perDay;
  return { ...res, state: 'growing', days, fullAt: now + days * DAY };
}
// Einmal pro Woche warnen, wenn der Platz in weniger als 30 Tagen voll ist
async function forecastWarn() {
  const d = await disk();
  const f = forecast(d);
  const st = settings();
  if (f.state !== 'growing' || f.days >= 30 || (st.forecastWarnAt && Date.now() - st.forecastWarnAt < 7 * DAY)) return;
  st.forecastWarnAt = Date.now();
  db.save();
  try {
    require('../mc/manager').notifyAll('storage', 'Speicherplatz wird knapp',
      `Bei gleichbleibendem Wachstum ist die Platte in ca. ${Math.max(1, Math.round(f.days))} Tagen voll. Details: Einstellungen → Speicher.`, {});
  } catch {}
}

function start() {
  const measure = () => sample().then((p) => p && forecastWarn()).catch(() => {});
  setTimeout(measure, 90e3).unref();
  setInterval(measure, 30 * 60e3).unref(); // prüft halbstündlich, misst aber nur alle 6 Stunden
  const run = () => {
    // Erst Reste halbfertiger Backups weg (Neustart/Stromausfall mitten im Backup), dann die normalen Regeln
    require('../mc/backups').sweepOrphans().catch(() => {}).then(() => cleanup()).catch(() => {})
      .then(() => require('./leftovers').sweep()).catch((e) => console.error('[Aufräumen]', e.message));
    enforceBackups().catch(() => {}); replan('periodic').catch(() => {});
  };
  setTimeout(() => replan('start').catch(() => {}), 5e3).unref();
  setTimeout(run, 60e3).unref();
  setInterval(run, 6 * 3600e3).unref();
}

module.exports = { inUse, sample, forecast, replan, PROFILES, settings, recommend, applyProfile, enforceBackups, ensureSpaceForBackup, cleanup, overview, unusedJava, disk, start, selectKeep };
