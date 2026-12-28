'use strict';
const express = require('express');
const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const { pipeline } = require('stream/promises');
const db = require('../core/db');
const auth = require('../core/auth');
const P = require('../core/paths');
const system = require('../core/system');
const storage = require('../core/storage');
const cloudflare = require('../core/cloudflare');
const deploy = require('../core/deploy');
const sysops = require('../core/sysops');
const webhooks = require('../core/webhooks');
const { HttpError, id, token, cmpVersion } = require('../core/util');
const { A, requireAuth, requirePerm, requireAdmin, reauth } = require('./mw');
const manager = require('../mc/manager');
const loaders = require('../mc/loaders');
const java = require('../mc/java');
const apis = require('../core/apis');
const power = require('../core/power');

const r = express.Router();
const json = express.json({ limit: '2mb' });
r.use(requireAuth);

// ---------- System ----------
r.get('/system', requirePerm('system.view'), A(async () => ({ info: system.info(), latest: system.latest() })));
r.get('/system/disks', requirePerm('system.view'), (req, res) => res.json(system.disks()));
r.get('/system/metrics', requirePerm('system.view'), (req, res) => res.json(system.store.query(String(req.query.range || '15m'))));
r.get('/overview', A(async (req) => {
  const visible = auth.visibleServers(req.user).map((c) => manager.get(c.id));
  const online = visible.filter((i) => i.state === 'online');
  return {
    servers: visible.length, online: online.length,
    players: online.reduce((a, i) => a + (i.stats.players || 0), 0),
    ram: online.reduce((a, i) => a + (i.stats.mem || 0), 0),
    updates: visible.filter((i) => i.cfg.updateAvailable).length,
    crashed: visible.filter((i) => i.state === 'crashed').length,
    system: auth.has(req.user, 'system.view') ? system.latest() : null,
    publicUrl: db.data.settings.publicUrl,
  };
}));

// ---------- Server-Software (live) ----------
r.get('/loaders', (req, res) => res.json(loaders.list.map(loaders.publicInfo)));
// Welt-Arten einer Minecraft-Version (aus dem Spiel gelesen, siehe mc/worldgen.js) – nur Namen, keine Einstellungen
r.get('/worldgen', requirePerm('servers.create'), A(async (req) => {
  const o = await require('../mc/worldgen').options(String(req.query.version || ''));
  return { source: o.source, levelTypes: o.levelTypes, flatPresets: o.flatPresets.map((p) => ({ id: p.id, label: p.label })) };
}));
r.get('/loaders/:lid/versions', A(async (req) => {
  const l = loaders.byId[req.params.lid];
  if (!l) throw new HttpError(404, 'Unbekannte Software');
  return l.versions();
}));
r.get('/loaders/:lid/builds', A(async (req) => {
  const l = loaders.byId[req.params.lid];
  if (!l) throw new HttpError(404, 'Unbekannte Software');
  return (await l.builds(String(req.query.version || ''))).slice(0, 100);
}));
r.get('/java/required', A(async (req) => ({ major: req.query.loader ? await java.requiredFor(String(req.query.loader), String(req.query.version || '')) : await java.requiredMajor(String(req.query.version || '')) })));
r.post('/versions/refresh', requirePerm('servers.create'), A(async () => ({ found: await manager.refreshVersions(true) })));

// ---------- Modpacks & empfohlene Add-ons (für den Erstell-Assistenten) ----------
r.get('/modpacks/search', A(async (req) => require('../mc/modrinth').searchModpacks(String(req.query.q || ''), Number(req.query.offset) || 0)));
r.get('/modpacks/:pid/versions', A(async (req) => require('../mc/modrinth').modpackVersions(req.params.pid)));
r.get('/featured', A(async (req) => {
  const l = loaders.byId[String(req.query.loader)];
  if (!l) return [];
  return require('../mc/modrinth').featuredFor(l.modrinth || [], String(req.query.version || ''));
}));

// ---------- Java ----------
// Welche Java-Versionen gibt es gerade bei Adoptium? (für Auswahllisten – neue Versionen erscheinen automatisch)
r.get('/java/available', A(async () => java.available()));
r.get('/java', requirePerm('java.manage'), A(async () => ({ runtimes: await java.list(), installing: [...java.installing.keys()] })));
r.post('/java/:major', requirePerm('java.manage'), A(async (req) => {
  const major = Number(req.params.major);
  if (!(major >= 8 && major <= 99)) throw new HttpError(400, 'Ungültige Java-Version');
  java.ensure(major, (m) => require('../core/bus').emit('javaLog', m)).catch((e) => require('../core/bus').emit('javaLog', 'Fehler: ' + e.message));
  return { ok: true };
}));
r.delete('/java/:major', requirePerm('java.manage'), A(async (req) => {
  const major = Number(req.params.major);
  const users = [];
  for (const s of db.data.servers) if (!s.javaPath && (s.javaMajor || (await java.requiredMajor(s.mcVersion))) === major) users.push(s.name);
  if (users.length && !req.query.force) throw new HttpError(409, `Java ${major} wird noch verwendet von: ${users.join(', ')}`);
  await java.remove(major);
  return { ok: true };
}));

// ---------- Benutzer ----------
r.get('/users', requirePerm('users.manage'), (req, res) => res.json(db.data.users.map((u) => {
  const own = db.data.sessions.filter((s) => s.userId === u.id);
  // „zuletzt aktiv“ = letzter Zugriff, nicht letzte Anmeldung (1.10.0)
  return { ...auth.publicUser(u), sessions: own.length, lastActive: Math.max(u.lastLogin || 0, ...own.map((s) => s.lastSeen || 0)) || null };
})));

// Aktivität der Benutzer (1.10.0): kompakte Zeilen [Zeit, Benutzer, Bereich, Server] der letzten 90 Tage, gezählt wird im Browser.
// Stammt aus dem Aktivitätsprotokoll, daher zusätzlich „audit.view“. Bereichsnummern = AREAS in web/js/views/useractivity.js.
const ACTIVITY_AREAS = [
  /^auth\.login$/, /^server\.(start|stop|restart|kill)$/, /^server\.command$/, /^(files|logs)\./, /^addons\./, /^players\./, /^(backup|world)\./, /./,
];
r.get('/users/activity', requirePerm('users.manage'), requirePerm('audit.view'), (req, res) => {
  const from = Date.now() - 91 * 864e5;
  const users = db.data.users.map((u) => u.username);
  const idx = new Map(users.map((n, i) => [n, i]));
  const born = db.data.users.map((u) => u.createdAt || 0); // älter = gehörte einem gelöschten Konto mit gleichem Namen
  const visible = new Set(auth.visibleServers(req.user).map((s) => s.id));
  const rows = [];
  for (const a of db.data.audit) {
    if (a.t < from || !idx.has(a.user) || a.t < born[idx.get(a.user)]) continue; // „system“ (Zeitpläne) und gelöschte Konten zählen nicht
    rows.push([a.t, idx.get(a.user), ACTIVITY_AREAS.findIndex((x) => x.test(a.action)), visible.has(a.serverId) ? a.serverId : null]);
  }
  res.json({ users, rows, since: db.data.audit.length ? db.data.audit[0].t : Date.now() });
});
// API live (1.11.0): eigene Schlüssel, Admins alle
r.get('/api-live', (req, res) => res.json(require('../core/apilive').snapshot(req.user)));
r.get('/perms', (req, res) => res.json({ global: auth.GLOBAL_PERMS, server: auth.SERVER_PERMS, presets: auth.ROLE_PRESETS }));

// Live: Benutzer-Seiten aller Verwalter + Browser des betroffenen Kontos (1.6.0)
// Rechte für „alle Server“ darf nur vergeben, wer sie selbst für alle Server hat (Sicherheitsprüfung 1.8.0)
const grantAll = (user, list) => {
  const out = Array.isArray(list) ? list.filter((p) => auth.SERVER_PERMS[p] && (auth.isAdmin(user) || (Array.isArray(user.allServers) && user.allServers.includes(p)))) : [];
  return out.length ? out : null;
};
// Nicht-Admins dürfen keine Admins bearbeiten/löschen und ihre eigenen Rechte nicht ändern
function guardTarget(req, u, b = {}) {
  if (auth.isAdmin(u) && !auth.isAdmin(req.user)) throw new HttpError(403, 'Nur Admins können Admins bearbeiten');
  if (u.id === req.user.id && !auth.isAdmin(req.user) && ['role', 'perms', 'servers', 'allServers'].some((k) => k in b)) {
    throw new HttpError(403, 'Eigene Rechte kann nur ein Admin ändern');
  }
}
function liveUsers(uid) {
  const bus = require('../core/bus');
  bus.emit('users');
  if (uid) bus.emit('userChanged', uid);
}
r.patch('/users/:uid', json, requirePerm('users.manage'), A(async (req) => {
  const u = db.data.users.find((x) => x.id === req.params.uid);
  if (!u) throw new HttpError(404, 'Benutzer nicht gefunden');
  const b = req.body || {};
  if (u.role === 'owner' && req.user.role !== 'owner') throw new HttpError(403, 'Der Besitzer kann nur von sich selbst bearbeitet werden');
  guardTarget(req, u, b);
  // Vor jeder Änderung prüfen: über ein fremdes Konto darf niemand an mehr Rechte kommen (1.10.0)
  if (b.resetPassword && u.id !== req.user.id) { if (!auth.covers(req.user, u)) throw new HttpError(403, 'Dieses Konto hat mehr Rechte als du – nur ein Admin kann das Passwort zurücksetzen'); }
  if (b.role && u.role !== 'owner') {
    if (!['admin', 'member'].includes(b.role)) throw new HttpError(400, 'Ungültige Rolle');
    if (b.role === 'admin' && !auth.isAdmin(req.user)) throw new HttpError(403, 'Nur Admins können Admins ernennen');
    u.role = b.role;
  }
  if (Array.isArray(b.perms)) u.perms = b.perms.filter((p) => auth.GLOBAL_PERMS[p] && (auth.isAdmin(req.user) || auth.has(req.user, p)));
  if (b.servers && typeof b.servers === 'object') {
    u.servers = {};
    for (const [sid, list] of Object.entries(b.servers)) {
      if (!db.data.servers.some((s) => s.id === sid) || !Array.isArray(list)) continue;
      const allowed = list.filter((p) => auth.SERVER_PERMS[p] && auth.has(req.user, p, sid));
      if (allowed.length) u.servers[sid] = allowed.includes('view') ? allowed : ['view', ...allowed];
    }
  }
  if ('allServers' in b) u.allServers = grantAll(req.user, b.allServers);
  if ('disabled' in b && u.role !== 'owner' && u.id !== req.user.id) {
    u.disabled = !!b.disabled;
    if (u.disabled) db.data.sessions = db.data.sessions.filter((s) => s.userId !== u.id);
  }
  if (b.displayName) u.displayName = String(b.displayName).slice(0, 32);
  if (b.resetPassword) {
    reauth(req, b.adminPassword);
    const tmp = token(9);
    u.passHash = auth.hashPassword(tmp);
    u.apiKeys = []; // Zurücksetzen sperrt auch alle API-Schlüssel (1.8.0)
    db.data.sessions = db.data.sessions.filter((s) => s.userId !== u.id);
    db.save();
    auth.audit(req.user, 'users.resetPassword', { user: u.username });
    liveUsers(u.id);
    return { user: auth.publicUser(u), tempPassword: tmp };
  }
  db.save();
  auth.audit(req.user, 'users.update', { user: u.username, fields: Object.keys(b) });
  liveUsers(u.id);
  return { user: auth.publicUser(u) };
}));

r.delete('/users/:uid', json, requirePerm('users.manage'), A(async (req) => {
  const u = db.data.users.find((x) => x.id === req.params.uid);
  if (!u) throw new HttpError(404, 'Benutzer nicht gefunden');
  if (u.role === 'owner') throw new HttpError(403, 'Der Besitzer kann nicht gelöscht werden');
  if (u.id === req.user.id) throw new HttpError(400, 'Du kannst dich nicht selbst löschen');
  guardTarget(req, u);
  db.data.users = db.data.users.filter((x) => x.id !== u.id);
  db.data.sessions = db.data.sessions.filter((s) => s.userId !== u.id);
  // Server, die dem Benutzer gehörten, gehen an den Löschenden über – an Nicht-Admins nicht (sonst Rechte-Erbe), dann an den Besitzer
  const heir = auth.isAdmin(req.user) ? req.user.id : (db.data.users.find((x) => x.role === 'owner') || req.user).id;
  for (const s of db.data.servers) if (s.ownerId === u.id) s.ownerId = heir;
  db.save();
  auth.audit(req.user, 'users.delete', { user: u.username });
  liveUsers(u.id);
  require('./logshare').sweepSoon(); // von ihm geteilte Logs gleich mit weg
  return { ok: true };
}));

// Eigentümerschaft übertragen
r.post('/users/:uid/transfer-owner', json, A(async (req) => {
  if (req.user.role !== 'owner') throw new HttpError(403, 'Nur der Besitzer kann das');
  reauth(req, req.body.password);
  const u = db.data.users.find((x) => x.id === req.params.uid);
  if (!u || u.id === req.user.id) throw new HttpError(400, 'Ungültiger Benutzer');
  u.role = 'owner'; req.user.role = 'admin';
  db.save();
  auth.audit(req.user, 'users.transferOwner', { to: u.username });
  liveUsers(u.id); require('../core/bus').emit('userChanged', req.user.id);
  return { ok: true };
}));

// ---------- Einladungen ----------
r.get('/invites', requirePerm('users.manage'), (req, res) => res.json(db.data.invites.map(({ hash, ...i }) => ({ ...i, expired: (i.expires && i.expires < Date.now()) || (i.maxUses && i.uses >= i.maxUses) }))));
r.post('/invites', json, requirePerm('users.manage'), A(async (req) => {
  const b = req.body || {};
  const t = token(18);
  const servers = {};
  for (const [sid, list] of Object.entries(b.servers || {})) {
    if (!db.data.servers.some((s) => s.id === sid)) continue;
    const allowed = (list || []).filter((p) => auth.SERVER_PERMS[p] && auth.has(req.user, p, sid));
    if (allowed.length) servers[sid] = allowed.includes('view') ? allowed : ['view', ...allowed];
  }
  const inv = {
    id: id(4), hash: auth.sha(t), createdBy: req.user.id, created: Date.now(),
    expires: b.expiresHours ? Date.now() + Number(b.expiresHours) * 3600e3 : null,
    maxUses: Number(b.maxUses) || 1, uses: 0, note: String(b.note || '').slice(0, 100),
    role: b.role === 'admin' && auth.isAdmin(req.user) ? 'admin' : 'member',
    perms: (b.perms || []).filter((p) => auth.GLOBAL_PERMS[p] && auth.has(req.user, p)),
    servers, allServers: grantAll(req.user, b.allServers),
  };
  db.data.invites.push(inv);
  db.save();
  auth.audit(req.user, 'invites.create', { note: inv.note, role: inv.role });
  liveUsers();
  const base = db.data.settings.publicUrl || `${req.protocol}://${req.headers.host}`;
  return { ...inv, hash: undefined, token: t, url: `${base}/#/invite/${t}` };
}));
r.delete('/invites/:iid', requirePerm('users.manage'), A(async (req) => {
  db.data.invites = db.data.invites.filter((i) => i.id !== req.params.iid);
  db.save();
  liveUsers();
  return { ok: true };
}));

// ---------- Einstellungen ----------
const tz = require('../core/timezone');
const ZONE_HINT = 'Neue Zeitzone – im Log dieses Servers gilt sie erst nach einem Neustart.';
function setTimezone(v) {
  const z = tz.clean(v);
  if (z === null) throw new HttpError(400, 'Diese Zeitzone gibt es nicht');
  const before = tz.current();
  if (z === before) return null;
  db.data.settings.timezone = z;
  tz.apply();
  require('../mc/scheduler').replan();
  for (const inst of require('../mc/manager').instances.values()) {
    // Nur Server, die gerade laufen; andere Hinweise bleiben stehen, zurückgestellt = Hinweis weg
    const old = !!inst.proc && inst.zone !== tz.effective();
    if (old && !inst.cfg.needsRestart) inst.cfg.needsRestart = ZONE_HINT;
    if (!old && inst.cfg.needsRestart === ZONE_HINT) inst.cfg.needsRestart = null;
  }
  const bus = require('../core/bus');
  bus.emit('timezone');
  bus.emit('servers');
  return `${before || tz.SYSTEM} → ${tz.effective()}`;
}
function publicSettings(user) {
  const s = db.data.settings;
  // Webhook-URLs sind Geheimnisse (Discord-Token in der URL) – nur für Panel-Einstellungen sichtbar
  const hooks = (s.webhooks || []).map((w) => (user && auth.has(user, 'panel.settings') ? w : { ...w, url: '' }));
  return { panelName: s.panelName, lang: s.lang || 'de', publicUrl: s.publicUrl, timezone: tz.current(), systemTimezone: tz.SYSTEM, now: Date.now(), versionRefreshMinutes: s.versionRefreshMinutes, autoPrefetch: s.autoPrefetch, defaultBindIp: s.defaultBindIp, safetyBackups: s.safetyBackups !== false, webhooks: hooks, storage: storage.settings(), webhookEvents: Object.fromEntries(Object.entries(webhooks.EVENTS).map(([k, v]) => [k, v.label])) };
}
r.get('/settings', A(async (req) => publicSettings(req.user)));
r.patch('/settings', json, requirePerm('panel.settings'), A(async (req) => {
  const b = req.body || {};
  const s = db.data.settings;
  if (b.versionRefreshMinutes !== undefined) s.versionRefreshMinutes = Math.max(5, Math.min(1440, Number(b.versionRefreshMinutes) || 30));
  const zone = b.timezone !== undefined ? setTimezone(b.timezone) : null;
  if (b.autoPrefetch !== undefined) s.autoPrefetch = !!b.autoPrefetch;
  if (b.lang !== undefined) s.lang = b.lang === 'en' ? 'en' : 'de'; // Panel-Standardsprache (1.7.0)
  if (b.safetyBackups !== undefined) s.safetyBackups = !!b.safetyBackups;
  if (b.defaultBindIp !== undefined) {
    if (!require('../core/util').isBindIp(b.defaultBindIp)) throw new HttpError(400, 'Ungültige Bind-IP – nur IP-Adresse (z. B. 192.168.1.10), localhost oder Rechnername mit Punkt – leer = alle Netzwerkkarten');
    s.defaultBindIp = String(b.defaultBindIp).trim();
  }
  if (b.publicUrl !== undefined && !(s.cloudflare && s.cloudflare.enabled)) s.publicUrl = String(b.publicUrl).trim().replace(/\/$/, '');
  if (Array.isArray(b.webhooks)) s.webhooks = b.webhooks.slice(0, 20).map((w) => ({ id: w.id || id(3), name: String(w.name || 'Webhook').slice(0, 40), url: String(w.url || ''), enabled: w.enabled !== false, events: (w.events || []).filter((e) => webhooks.EVENTS[e]), servers: w.servers || '*' })).filter((w) => /^https?:\/\//.test(w.url));
  if (b.storage) {
    const st = b.storage;
    if (st.profile && st.profile !== 'custom') storage.applyProfile(st.profile);
    else {
      const cur = storage.settings();
      for (const k of ['backupBudgetGB', 'minFreeGB', 'keepLast', 'daily', 'weekly', 'monthly', 'compression', 'jarCacheMaxGB', 'trashDays', 'logDays', 'chatDays']) if (st[k] !== undefined) cur[k] = Math.max(0, Number(st[k]) || 0);
      if (st.excludeMaps !== undefined) cur.excludeMaps = !!st.excludeMaps;
      if (st.auto !== undefined) cur.auto = !!st.auto;
      cur.profile = 'custom';
      cur.keepLast = Math.max(1, cur.keepLast);
      cur.compression = Math.min(9, Math.max(1, cur.compression || 6));
    }
  }
  db.save();
  auth.audit(req.user, 'panel.settings', Object.keys(b).map((k) => (k === 'timezone' && zone ? `timezone: ${zone}` : k)));
  return publicSettings(req.user);
}));
r.post('/webhooks/test', json, requirePerm('panel.settings'), A(async (req) => {
  const url = String((req.body && req.body.url) || '');
  if (!/^https?:\/\//i.test(url)) throw new HttpError(400, 'Ungültige Webhook-Adresse – sie muss mit http:// oder https:// beginnen');
  await webhooks.send({ url }, `✅ Test von **${db.data.settings.panelName}** – Webhooks funktionieren!`, 0x34c759);
  return { ok: true };
}));

// ---------- Speicher ----------
r.get('/storage', requirePerm('system.view'), A(async () => storage.overview()));
r.get('/storage/recommend', A(async () => storage.recommend()));
r.post('/storage/cleanup', json, requirePerm('panel.settings'), A(async (req) => {
  const freed = await storage.cleanup(req.body || {});
  const removed = await storage.enforceBackups();
  auth.audit(req.user, 'storage.cleanup', freed);
  return { freed, removedBackups: removed.length };
}));
// Backups endgültig gelöschter Server löschen, mehrere auf einmal (1.11.0) – gleiche Rechte wie „Endgültig löschen“ im Papierkorb
r.post('/storage/old-backups/delete', json, requirePerm('trash.purge'), A(async (req) => {
  const ids = Array.isArray((req.body || {}).ids) ? req.body.ids.map(String) : [];
  const gone = await require('../core/leftovers').removeOldBackups(ids);
  if (!gone.length) throw new HttpError(404, 'Backups nicht gefunden');
  auth.audit(req.user, 'storage.oldBackups', { names: gone.map((b) => b.name || require('../core/i18n').tr('Unbekannter Server')).slice(0, 20) });
  return { freed: gone.reduce((a, b) => a + b.size, 0), count: gone.length };
}));
r.post('/storage/replan', requirePerm('panel.settings'), A(async () => storage.replan('manual')));

// ---------- Aktivitätsprotokoll & Benachrichtigungen ----------
r.get('/audit', requirePerm('audit.view'), (req, res) => {
  let list = db.data.audit.slice().reverse();
  if (req.query.server) list = list.filter((a) => a.serverId === req.query.server);
  if (req.query.user) list = list.filter((a) => a.user === req.query.user);
  res.json(list.slice(0, Number(req.query.limit) || 300));
});
r.get('/notifications', (req, res) => {
  const vis = new Set(auth.visibleServers(req.user).map((s) => s.id));
  res.json(db.data.notifications.filter((n) => !n.data.serverId || vis.has(n.data.serverId)).slice(0, 80).map((n) => ({ ...n, read: n.read.includes(req.user.id) })));
});
r.post('/notifications/read', json, A(async (req) => {
  const ids = req.body.ids;
  for (const n of db.data.notifications) if ((!ids || ids.includes(n.id)) && !n.read.includes(req.user.id)) n.read.push(req.user.id);
  db.save();
  return { ok: true };
}));

// ---------- Papierkorb ----------
// Admins sehen alles, andere nur gelöschte Dateien von Servern, auf denen sie Dateien bearbeiten dürfen
async function visibleTrash(user) {
  const list = await manager.trashList();
  if (auth.isAdmin(user)) return list;
  return list.filter((t) => t.kind === 'file' && t.serverId && auth.has(user, 'files.write', t.serverId));
}
r.get('/trash', A(async (req) => visibleTrash(req.user)));
// Papierkorb komplett leeren (nur mit Recht "trash.purge" + Passwort) – betrifft nur, was man sieht
r.post('/trash/empty', json, requirePerm('trash.purge'), A(async (req) => {
  reauth(req, (req.body || {}).password);
  const list = await visibleTrash(req.user);
  const res = await manager.trashPurgeMany(list, { orphans: auth.isAdmin(req.user) });
  auth.audit(req.user, 'trash.empty', res);
  return res;
}));
r.post('/trash/:tid/restore', A(async (req) => {
  const list = await manager.trashList();
  const t = list.find((x) => x.id === req.params.tid);
  if (!t) throw new HttpError(404, 'Nicht im Papierkorb');
  if (t.kind === 'server' ? !auth.has(req.user, 'servers.create') : !auth.has(req.user, 'files.write', t.serverId)) throw new HttpError(403, 'Keine Berechtigung');
  const meta = await manager.trashRestore(t.id);
  auth.audit(req.user, 'trash.restore', { name: t.name, kind: t.kind }, t.serverId);
  return { ok: true, kind: meta.kind };
}));
r.delete('/trash/:tid', json, requirePerm('trash.purge'), A(async (req) => {
  if (!(await visibleTrash(req.user)).some((t) => t.id === req.params.tid)) throw new HttpError(404, 'Nicht im Papierkorb');
  await manager.trashPurge(req.params.tid);
  auth.audit(req.user, 'trash.purge', { id: req.params.tid });
  return { ok: true };
}));

// ---------- Cloudflare ----------
r.get('/cloudflare', requireAdmin, (req, res) => res.json(cloudflare.publicStatus()));
r.post('/cloudflare/setup', json, requireAdmin, A(async (req) => {
  const bus = require('../core/bus');
  const port = req.app.get('port');
  auth.audit(req.user, 'cloudflare.setup', { domain: req.body.domain, subdomain: req.body.subdomain });
  const result = await cloudflare.setup({ ...req.body, port }, (msg, pct) => bus.emit('cloudflareSetup', { msg, pct }));
  return result;
}));
r.post('/cloudflare/disable', json, requireAdmin, A(async (req) => {
  await cloudflare.disable({ removeRemote: !!req.body.removeRemote });
  auth.audit(req.user, 'cloudflare.disable', { removeRemote: !!req.body.removeRemote });
  return cloudflare.publicStatus();
}));
r.post('/cloudflare/enable', requireAdmin, A(async (req) => { await cloudflare.enable(); return cloudflare.publicStatus(); }));

// ---------- Umzug / Installation auf anderem Server ----------
r.post('/deploy/test', json, requireAdmin, A(async (req) => {
  auth.rateLimit('deploytest:' + req.user.id, 15);
  return deploy.testConnection(req.body || {});
}));
r.post('/deploy', json, requireAdmin, A(async (req) => {
  auth.audit(req.user, 'deploy.start', { host: req.body.host, mode: req.body.mode });
  return deploy.startDeploy(req.body || {}, req.user);
}));
r.get('/deploy', requireAdmin, (req, res) => res.json(deploy.list()));

// Installationspaket zum Herunterladen (für Server ohne Passwort-SSH):
// craftdock-installer.tar  ->  install.sh + app.tar.gz (+ data.tar.gz + db.tar.gz)
r.get('/deploy/package', requireAdmin, A(async (req, res) => {
  const withData = req.query.data === '1';
  auth.audit(req.user, 'deploy.package', { withData });
  const pkg = await deploy.exportPackage(withData);
  const stage = path.join(P.tmp, 'installer-' + id(3));
  await fsp.mkdir(stage, { recursive: true });
  try {
    await fsp.copyFile(path.join(P.root, 'scripts', 'install-debian.sh'), path.join(stage, 'install.sh'));
    await fsp.rename(pkg.main, path.join(stage, 'app.tar.gz'));
    if (pkg.data) { await fsp.rename(pkg.data, path.join(stage, 'data.tar.gz')); await fsp.rename(pkg.db, path.join(stage, 'db.tar.gz')); }
    res.setHeader('Content-Type', 'application/x-tar');
    res.setHeader('Content-Disposition', `attachment; filename="craftdock-installer${withData ? '-mit-daten' : ''}-${new Date().toISOString().slice(0, 10)}.tar"`);
    await pipeline(require('tar').c({ cwd: stage, portable: true, gzip: false }, await fsp.readdir(stage)), res);
  } finally {
    await fsp.rm(stage, { recursive: true, force: true }).catch(() => {});
  }
}));
r.get('/deploy/:jid', requireAdmin, (req, res) => res.json(deploy.get(req.params.jid) || null));

// ---------- System-Export / Import / Reset ----------
const EXPORT_SKIP = /^(java|tmp|cache|bin)(\/|$)/;
r.get('/export', requireAdmin, A(async (req, res) => {
  auth.audit(req.user, 'system.export', { includeBackups: req.query.backups === '1' });
  db.flushNow();
  res.setHeader('Content-Type', 'application/gzip');
  res.setHeader('Content-Disposition', `attachment; filename="craftdock-system-${new Date().toISOString().slice(0, 10)}.tar.gz"`);
  const tar = require('tar');
  const includeBackups = req.query.backups === '1';
  const stream = tar.c({ gzip: true, cwd: P.data, portable: true, filter: (p) => {
    const n = p.replace(/\\/g, '/').replace(/^\.\//, '');
    if (EXPORT_SKIP.test(n) || /session\.lock$/.test(n) || n.endsWith('.tmp')) return false;
    if (!includeBackups && /^backups\/.+\.tar\.gz$/.test(n)) return false;
    return true;
  } }, (await fsp.readdir(P.data)).filter((x) => !EXPORT_SKIP.test(x)));
  await pipeline(stream, res);
}));

// Import: nur Admin (oder beim allerersten Einrichten, siehe app.js)
async function handleImport(req) {
  const dir = sysops.dataDir() + '.import-' + Date.now();
  await fsp.mkdir(dir, { recursive: true });
  try {
    await pipeline(req, require('tar').x({ cwd: dir, filter: require('../core/util').tarPlainOnly }));
    if (!fs.existsSync(path.join(dir, 'db.json'))) throw new HttpError(400, 'Ungültiges System-Archiv (keine db.json gefunden)');
    const j = JSON.parse(await fsp.readFile(path.join(dir, 'db.json'), 'utf8'));
    for (const s of j.servers || []) { s.javaPath = null; s.lastPid = null; }
    j.sessions = [];
    await fsp.writeFile(path.join(dir, 'db.json'), JSON.stringify(j));
  } catch (e) {
    await fsp.rm(dir, { recursive: true, force: true });
    throw e.status ? e : new HttpError(400, 'Archiv konnte nicht gelesen werden: ' + e.message);
  }
  sysops.schedule({ type: 'import', dir });
  db.flushNow();
  db.freeze();
  return { ok: true, restarting: true };
}
r.put('/import', requireAdmin, A(async (req) => {
  reauth(req, String(req.headers['x-password'] || ''));
  auth.audit(req.user, 'system.import');
  const out = await handleImport(req);
  restartSoon();
  return out;
}));

r.post('/factory-reset', json, A(async (req) => {
  if (req.user.role !== 'owner') throw new HttpError(403, 'Nur der Besitzer kann das Panel zurücksetzen');
  reauth(req, req.body.password);
  if (!['ZURÜCKSETZEN', 'RESET'].includes(String(req.body.confirm || '').toUpperCase())) throw new HttpError(400, 'Bitte zur Bestätigung ZURÜCKSETZEN eintippen');
  const keepOld = req.body.keepOld === true;
  auth.audit(req.user, 'system.factoryReset', { keepOld });
  db.flushNow();
  sysops.schedule({ type: 'reset', keepOld });
  db.freeze();
  restartSoon();
  return { ok: true, restarting: true };
}));

r.get('/old-states', requireAdmin, A(async () => sysops.oldStates()));
r.post('/old-states/restore', json, requireAdmin, A(async (req) => {
  reauth(req, req.body.password);
  const s = (await sysops.oldStates()).find((x) => x.name === req.body.name);
  if (!s) throw new HttpError(404, 'Stand nicht gefunden');
  db.flushNow();
  sysops.schedule({ type: 'undo', previous: s.path });
  db.freeze();
  auth.audit(req.user, 'system.undo', { name: s.name });
  restartSoon();
  return { ok: true, restarting: true };
}));
r.delete('/old-states/:name', json, requireAdmin, A(async (req) => {
  reauth(req, req.body.password);
  const s = (await sysops.oldStates()).find((x) => x.name === req.params.name);
  if (!s) throw new HttpError(404, 'Stand nicht gefunden');
  await fsp.rm(s.path, { recursive: true, force: true });
  return { ok: true };
}));

// ---------- Host herunterfahren / neu starten ----------
r.get('/power', requirePerm('host.power'), (req, res) => res.json(power.status()));
r.post('/power', json, requirePerm('host.power'), A(async (req) => {
  reauth(req, (req.body || {}).password);
  const action = String((req.body || {}).action || '');
  auth.audit(req.user, 'host.' + action);
  return power.request(action, req.user);
}));

// ---------- CraftDock-Update über das Panel (1.7.6) ----------
const selfupdate = require('../core/selfupdate');
r.get('/update', requirePerm('panel.settings'), (req, res) => { selfupdate.check().catch(() => {}); res.json(selfupdate.status()); });
r.post('/update/check', requirePerm('panel.settings'), A(async () => { await selfupdate.check(true); return selfupdate.status(); }));
r.post('/update/auto', json, requirePerm('panel.settings'), A(async (req) => { selfupdate.setEnabled(!!(req.body || {}).enabled); return selfupdate.status(); }));
r.post('/update', json, requirePerm('panel.settings'), A(async (req) => {
  reauth(req, (req.body || {}).password);
  auth.audit(req.user, 'panel.update');
  return selfupdate.start(req.user);
}));

// ---------- Hersteller-APIs ----------
// Nur Admins: eine falsche Adresse könnte manipulierte Server-Software laden
r.get('/apis', requireAdmin, (req, res) => res.json(apis.list()));
r.patch('/apis', json, requireAdmin, A(async (req) => {
  reauth(req, (req.body || {}).password);
  apis.set((req.body || {}).apis || {});
  auth.audit(req.user, 'panel.apis', Object.keys((req.body || {}).apis || {}));
  return apis.list();
}));
r.post('/apis/test', json, requireAdmin, A(async (req) => {
  auth.rateLimit('apitest:' + req.user.id, 60, 60e3);
  return apis.test(String((req.body || {}).key || ''), (req.body || {}).url);
}));

r.post('/restart', requireAdmin, A(async (req) => {
  auth.audit(req.user, 'panel.restart');
  restartSoon();
  return { ok: true, restarting: true };
}));

function restartSoon() {
  setTimeout(() => process.emit('craftdock:restart'), 600);
}

// ---------- Spotlight-Suche ----------
r.get('/search', A(async (req) => {
  const q = String(req.query.q || '').toLowerCase().trim();
  const servers = auth.visibleServers(req.user).filter((s) => !q || s.name.toLowerCase().includes(q) || (s.type + ' ' + (s.mcVersion || '')).toLowerCase().includes(q)).slice(0, 8);
  const players = [];
  for (const s of auth.visibleServers(req.user)) {
    for (const name of Object.keys(db.data.players[s.id] || {})) if (q && name.toLowerCase().includes(q)) players.push({ name, serverId: s.id, server: s.name });
  }
  return { servers: servers.map((s) => ({ id: s.id, name: s.name, type: s.type, version: s.mcVersion, state: manager.get(s.id).state })), players: players.slice(0, 8) };
}));

r.handleImport = handleImport;
module.exports = r;
