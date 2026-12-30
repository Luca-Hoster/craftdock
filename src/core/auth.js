'use strict';
const crypto = require('crypto');
const db = require('./db');
const { id, token, HttpError } = require('./util');

// ---------- Rechte ----------
const GLOBAL_PERMS = {
  'servers.create': 'Server erstellen & importieren',
  'users.manage': 'Benutzer & Einladungen verwalten',
  'panel.settings': 'Panel-Einstellungen ändern',
  'system.view': 'Host-Auslastung sehen',
  'audit.view': 'Aktivitätsprotokoll sehen',
  'java.manage': 'Java-Laufzeiten verwalten',
  'trash.purge': 'Papierkorb endgültig leeren (⚠ nicht rückgängig zu machen)',
  'host.power': 'Host-Rechner herunterfahren / neu starten (⚠ stoppt alle Server)',
};
const SERVER_PERMS = {
  view: 'Server sehen & Statistiken',
  'console.read': 'Konsole lesen',
  'console.write': 'Befehle senden',
  power: 'Starten / Stoppen / Neustarten',
  players: 'Spieler verwalten (Kick, Bann, OP, Whitelist)',
  'files.read': 'Dateien ansehen & herunterladen',
  'files.write': 'Dateien bearbeiten & hochladen (⚠ nur Vertrauten – erlaubt eigenen Code)',
  config: 'Konfiguration (server.properties)',
  addons: 'Mods & Plugins installieren (⚠ nur Vertrauten)',
  backups: 'Backups erstellen & wiederherstellen',
  schedules: 'Zeitpläne verwalten',
  settings: 'Servereinstellungen (RAM, Java, Version)',
  delete: 'Server löschen',
};
const ALL_SERVER = Object.keys(SERVER_PERMS);

const ROLE_PRESETS = {
  admin: { label: 'Administrator', global: Object.keys(GLOBAL_PERMS), server: ALL_SERVER },
  moderator: { label: 'Moderator', global: ['system.view'], server: ['view', 'console.read', 'console.write', 'power', 'players', 'files.read'] },
  developer: { label: 'Entwickler', global: ['system.view'], server: ['view', 'console.read', 'console.write', 'power', 'files.read', 'files.write', 'config', 'addons', 'backups'] },
  viewer: { label: 'Zuschauer', global: [], server: ['view', 'console.read'] },
};

function isAdmin(u) { return u && (u.role === 'owner' || u.role === 'admin'); }

// ---------- API-Schlüssel mit eigener Grenze (1.11.0) ----------
// key.scope = null (alles, was das Konto darf) oder { servers: [id], create: bool }. Ein begrenzter Schlüssel bekommt ein
// abgeleitetes Benutzer-Objekt: nie Admin, keine globalen Rechte (außer „Server erstellen“), nur die gewählten Server –
// und dort höchstens die Rechte des Kontos. Alle Prüfungen laufen über has()/serverPerms(), auch die des Besitzers.
function keyUser(u, key) {
  if (!key.scope) return u;
  return { ...u, role: 'member', perms: key.scope.create && has(u, 'servers.create') ? ['servers.create'] : [], servers: {}, allServers: null, base: u, key };
}
const inScope = (u, serverId) => !!(u.key.scope && u.key.scope.servers.includes(serverId));
// „before“ = bisherige Grenze: Server, die gerade im Papierkorb liegen, bleiben eingetragen (endgültig Gelöschtes räumt leftovers.js weg)
function cleanScope(u, scope, before) {
  if (scope == null) return null;
  const servers = [...new Set(Array.isArray(scope.servers) ? scope.servers.map(String) : [])].filter((sid) => (db.data.servers.some((s) => s.id === sid) ? has(u, 'view', sid) : !!before && before.servers.includes(sid)));
  const create = !!scope.create && has(u, 'servers.create');
  if (!servers.length && !create) throw new HttpError(400, 'Bitte mindestens einen Server auswählen');
  return { servers, create };
}
// Begrenzte Schlüssel stehen in einem anderen Feld: Ältere Versionen (zurück nach misslungenem Update) kennen die Grenze
// nicht und würden sonst alles erlauben – so lehnen sie den Schlüssel ab.
function setScope(k, scope) {
  const hash = k.hash || k.limitedHash;
  delete k.hash; delete k.limitedHash;
  k[scope ? 'limitedHash' : 'hash'] = hash;
  k.scope = scope;
}
// Neu angelegter Server gehört auch zum Schlüssel, der ihn angelegt hat
function grantCreated(u, serverId) {
  if (!u || !u.key || !u.key.scope) return;
  u.key.scope.servers.push(serverId);
  require('./bus').emit('apiKeys', u.id);
}

function has(u, perm, serverId) {
  if (!u) return false;
  if (u.key) return serverId ? inScope(u, serverId) && has(u.base, perm, serverId) : (u.perms || []).includes(perm);
  if (isAdmin(u)) return true;
  if (!serverId) return (u.perms || []).includes(perm);
  const s = db.data.servers.find((x) => x.id === serverId);
  if (s && s.ownerId === u.id) return true;
  const list = (u.servers && u.servers[serverId]) || u.allServers || [];
  return list.includes(perm);
}
// Hat „a“ mindestens alle Rechte von „b“? (1.10.0) – sonst käme man über das fremde Konto an mehr Rechte
function covers(a, b) {
  if (isAdmin(a)) return true;
  if (isAdmin(b)) return false;
  return (b.perms || []).every((p) => has(a, p)) && (b.allServers || []).every((p) => (a.allServers || []).includes(p))
    && db.data.servers.every((s) => serverPerms(b, s.id).every((p) => has(a, p, s.id)));
}
function serverPerms(u, serverId) {
  if (u.key) return inScope(u, serverId) ? serverPerms(u.base, serverId) : [];
  if (isAdmin(u)) return ALL_SERVER;
  const s = db.data.servers.find((x) => x.id === serverId);
  if (s && s.ownerId === u.id) return ALL_SERVER;
  return (u.servers && u.servers[serverId]) || u.allServers || [];
}
function visibleServers(u) {
  return db.data.servers.filter((s) => has(u, 'view', s.id));
}

// ---------- Passwörter ----------
function hashPassword(pw) {
  const salt = crypto.randomBytes(16);
  const key = crypto.scryptSync(pw, salt, 64, { N: 16384, r: 8, p: 1 });
  return `scrypt$${salt.toString('hex')}$${key.toString('hex')}`;
}
function verifyPassword(pw, stored) {
  const [, salt, key] = String(stored).split('$');
  if (!salt || !key) return false;
  const k = crypto.scryptSync(pw, Buffer.from(salt, 'hex'), 64, { N: 16384, r: 8, p: 1 });
  return crypto.timingSafeEqual(k, Buffer.from(key, 'hex'));
}
// Gleiche Rechenzeit auch bei unbekanntem Benutzernamen – sonst verrät die Antwortzeit, ob es ihn gibt (1.8.0)
let DUMMY_HASH = null;
function burnPasswordCheck(pw) { if (!DUMMY_HASH) DUMMY_HASH = hashPassword(crypto.randomBytes(12).toString('hex')); verifyPassword(String(pw || ''), DUMMY_HASH); }
function checkPasswordStrength(pw) {
  if (typeof pw !== 'string' || pw.length < 8) throw new HttpError(400, 'Passwort muss mindestens 8 Zeichen haben');
}
function checkUsername(name) {
  if (!/^[a-zA-Z0-9_.-]{3,24}$/.test(name || '')) throw new HttpError(400, 'Benutzername: 3–24 Zeichen, nur Buchstaben, Zahlen, _ . -');
  if (db.data.users.some((u) => u.username.toLowerCase() === name.toLowerCase())) throw new HttpError(409, 'Benutzername ist bereits vergeben');
}

// ---------- TOTP (RFC 6238) ----------
const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
function b32encode(buf) {
  let bits = '', out = '';
  for (const b of buf) bits += b.toString(2).padStart(8, '0');
  for (let i = 0; i + 5 <= bits.length; i += 5) out += B32[parseInt(bits.slice(i, i + 5), 2)];
  return out;
}
function b32decode(s) {
  let bits = '';
  for (const c of s.replace(/=+$/, '').toUpperCase()) bits += B32.indexOf(c).toString(2).padStart(5, '0');
  const out = [];
  for (let i = 0; i + 8 <= bits.length; i += 8) out.push(parseInt(bits.slice(i, i + 8), 2));
  return Buffer.from(out);
}
function totpAt(secret, counter) {
  const buf = Buffer.alloc(8);
  buf.writeBigUInt64BE(BigInt(counter));
  const h = crypto.createHmac('sha1', b32decode(secret)).update(buf).digest();
  const o = h[h.length - 1] & 0xf;
  const code = ((h.readUInt32BE(o) & 0x7fffffff) % 1e6).toString().padStart(6, '0');
  return code;
}
function verifyTotp(secret, code) {
  const c = Math.floor(Date.now() / 30000);
  code = String(code || '').replace(/\s/g, '');
  // Gibt den Zeitschritt des passenden Codes zurück (für den Schutz vor doppelter Benutzung), sonst false
  for (const d of [-1, 0, 1]) if (totpAt(secret, c + d) === code) return c + d;
  return false;
}
const newTotpSecret = () => b32encode(crypto.randomBytes(20));

// ---------- Sessions ----------
const SESSION_DAYS = 30;
const sha = (t) => crypto.createHash('sha256').update(t).digest('hex');

function createSession(user, req) {
  const t = token(32);
  db.data.sessions.push({
    id: id(6), hash: sha(t), userId: user.id, created: Date.now(), lastSeen: Date.now(),
    expires: Date.now() + SESSION_DAYS * 864e5,
    ua: String(req.headers['user-agent'] || '').slice(0, 200), ip: req.ip,
  });
  user.lastLogin = Date.now();
  db.save();
  return t;
}
function sessionFromToken(t) {
  if (!t) return null;
  const h = sha(t);
  const s = db.data.sessions.find((x) => x.hash === h);
  if (!s) return null;
  if (s.expires < Date.now()) { destroySession(s.id); return null; }
  const user = db.data.users.find((u) => u.id === s.userId);
  if (!user || user.disabled) return null;
  if (Date.now() - s.lastSeen > 60e3) { s.lastSeen = Date.now(); db.save(); }
  return { session: s, user };
}
function destroySession(sid) {
  db.data.sessions = db.data.sessions.filter((s) => s.id !== sid);
  db.save();
}
function parseCookies(header = '') {
  const out = {};
  for (const part of header.split(';')) {
    const i = part.indexOf('=');
    if (i <= 0) continue;
    const v = part.slice(i + 1).trim();
    try { out[part.slice(0, i).trim()] = decodeURIComponent(v); } catch { out[part.slice(0, i).trim()] = v; } // kaputte Cookies anderer Seiten
  }
  return out;
}
const COOKIE = 'cd_session';
function authFromReq(req) {
  return sessionFromToken(parseCookies(req.headers.cookie)[COOKIE]);
}

// ---------- Brute-Force-Schutz ----------
const attempts = new Map();
function rateLimit(key, max = 8, windowMs = 10 * 60e3) {
  const now = Date.now();
  const a = (attempts.get(key) || []).filter((t) => now - t < windowMs);
  if (a.length >= max) throw new HttpError(429, 'Zu viele Versuche. Bitte in ein paar Minuten erneut probieren.');
  a.push(now);
  attempts.set(key, a);
}
const clearRate = (key) => attempts.delete(key);
// Zähler älter als eine Stunde vergessen, sonst sammelt sich jede IP-Adresse an, die je da war (1.11.0)
function sweepAttempts() { for (const [k, a] of attempts) if (!a.length || Date.now() - a[a.length - 1] > 3600e3) attempts.delete(k); }

// ---------- Öffentliche Nutzerdarstellung ----------
function publicUser(u) {
  return {
    id: u.id, username: u.username, displayName: u.displayName || u.username, role: u.role,
    perms: isAdmin(u) ? Object.keys(GLOBAL_PERMS) : u.perms || [],
    servers: u.servers || {}, allServers: u.allServers || null,
    totp: !!(u.totp && u.totp.enabled), createdAt: u.createdAt, lastLogin: u.lastLogin,
    color: u.color, disabled: !!u.disabled, prefs: u.prefs || {},
  };
}

// Einzelheiten im Protokoll begrenzen – es wird mit der Datenbank bei jeder Änderung geschrieben (1.11.0)
const shorten = (v, deep = 0) => (typeof v === 'string' ? (v.length > 500 ? v.slice(0, 500) + '…' : v) : Array.isArray(v) ? v.slice(0, 100).map((x) => shorten(x, deep + 1)) : v && typeof v === 'object' ? (deep > 3 ? undefined : Object.fromEntries(Object.entries(v).slice(0, 50).map(([k, x]) => [k, shorten(x, deep + 1)]))) : v);
function audit(user, action, detail = {}, serverId = null) {
  const e = { t: Date.now(), user: user ? user.username : 'system', action, serverId, detail: shorten(detail) };
  // Kam die Anfrage über einen API-Schlüssel? Dann steht er mit im Protokoll (1.11.0)
  const via = require('./apilive').als.getStore();
  if (via && user && user.id === via.uid) { e.k = via.id; e.kn = via.name; if (via.acts) via.acts.push(e); else via.late(e); }
  db.data.audit.push(e);
  if (db.data.audit.length > 5000) db.data.audit.splice(0, db.data.audit.length - 5000);
  db.save();
}

module.exports = { sweepAttempts, burnPasswordCheck,
  GLOBAL_PERMS, SERVER_PERMS, ALL_SERVER, ROLE_PRESETS, COOKIE,
  isAdmin, has, covers, keyUser, cleanScope, setScope, grantCreated, serverPerms, visibleServers,
  hashPassword, verifyPassword, checkPasswordStrength, checkUsername,
  newTotpSecret, verifyTotp,
  createSession, sessionFromToken, destroySession, authFromReq, parseCookies,
  rateLimit, clearRate, publicUser, audit, sha,
};
