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

function has(u, perm, serverId) {
  if (!u) return false;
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
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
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

function audit(user, action, detail = {}, serverId = null) {
  db.data.audit.push({ t: Date.now(), user: user ? user.username : 'system', action, serverId, detail });
  if (db.data.audit.length > 5000) db.data.audit.splice(0, db.data.audit.length - 5000);
  db.save();
}

module.exports = { burnPasswordCheck,
  GLOBAL_PERMS, SERVER_PERMS, ALL_SERVER, ROLE_PRESETS, COOKIE,
  isAdmin, has, covers, serverPerms, visibleServers,
  hashPassword, verifyPassword, checkPasswordStrength, checkUsername,
  newTotpSecret, verifyTotp,
  createSession, sessionFromToken, destroySession, authFromReq, parseCookies,
  rateLimit, clearRate, publicUser, audit, sha,
};
