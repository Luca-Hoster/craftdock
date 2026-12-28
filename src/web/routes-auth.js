'use strict';
const express = require('express');
const QRCode = require('qrcode');
const db = require('../core/db');
const auth = require('../core/auth');
const { id, HttpError } = require('../core/util');
const { A, requireAuth, reauth, randomKey } = require('./mw');
const bus = require('../core/bus');
const apilive = require('../core/apilive');

const r = express.Router();
// Profilfarben passend zum Design „Hafen bei Nacht“ (1.6.0)
const COLORS = ['#3E8E7E', '#4A7FBF', '#B9853C', '#B8564A', '#7B6BC4', '#3C8FA6', '#7F8F3A', '#B5607F', '#6F7F7D'];

function setCookie(req, res, t) {
  const secure = req.secure || req.headers['x-forwarded-proto'] === 'https';
  res.setHeader('Set-Cookie', `${auth.COOKIE}=${t}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${30 * 86400}${secure ? '; Secure' : ''}`);
}

// Einrichtungscode: Nach einer Installation auf einem (evtl. öffentlich erreichbaren) Server
// darf nur einrichten, wer den Code aus dem Installationslink kennt – sonst könnte ein
// Fremder, der die Seite zuerst aufruft, Besitzer werden. Lokal gibt es keinen Code.
const TOKEN_FILE = require('path').join(require('../core/paths').data, 'setup-token');
function setupToken() {
  try { return require('fs').readFileSync(TOKEN_FILE, 'utf8').trim() || null; } catch { return null; }
}
function checkSetupToken(given) {
  const t = setupToken();
  if (!t) return;
  const a = Buffer.from(String(given || '')), b = Buffer.from(t);
  if (a.length !== b.length || !require('crypto').timingSafeEqual(a, b)) throw new HttpError(403, 'Einrichtungscode fehlt oder ist falsch. Bitte den Link aus der Installation verwenden.');
}

r.get('/status', (req, res) => {
  const setupDone = db.data.settings.setupDone && db.data.users.length > 0;
  res.json({
    setupDone,
    setupNeedsCode: !setupDone && !!setupToken(),
    panelName: db.data.settings.panelName,
    // Panel-Sprache (1.7.0): bestehende Panels bleiben deutsch, neue starten englisch bis zur Auswahl im Assistenten
    lang: db.data.settings.lang || (setupDone ? 'de' : 'en'),
    timezone: req.user ? require('../core/timezone').current() : undefined,
    user: req.user ? { ...auth.publicUser(req.user), hasApi: apilive.anyKeys(req.user, auth.isAdmin(req.user)) } : null,
  });
});

// Ersteinrichtung – nur möglich, solange kein Benutzer existiert
r.post('/setup', A(async (req, res) => {
  if (db.data.users.length) throw new HttpError(409, 'Das Panel ist bereits eingerichtet');
  auth.rateLimit('setup:' + req.ip, 10);
  checkSetupToken((req.body || {}).setupCode);
  const { username, password, storage: st, lang, timezone } = req.body || {};
  auth.checkUsername(username);
  auth.checkPasswordStrength(password);
  const u = { id: id(6), username, displayName: username, passHash: auth.hashPassword(password), role: 'owner', perms: [], servers: {}, createdAt: Date.now(), color: COLORS[0] };
  db.data.users.push(u);
  if (st && st.profile) {
    const { profile, ...over } = st;
    const clean = {};
    for (const k of ['backupBudgetGB', 'minFreeGB', 'keepLast', 'daily', 'weekly', 'monthly', 'compression', 'jarCacheMaxGB', 'trashDays', 'logDays']) if (over[k] !== undefined) clean[k] = Math.max(0, Number(over[k]) || 0);
    if (over.excludeMaps !== undefined) clean.excludeMaps = !!over.excludeMaps;
    require('../core/storage').applyProfile(profile, clean);
  }
  // Sprache aus dem Einrichtungsassistenten = Panel-Standard und Sprache des Besitzers (1.7.0)
  db.data.settings.lang = lang === 'de' ? 'de' : 'en';
  u.prefs = { lang: db.data.settings.lang };
  const zone = require('../core/timezone');
  db.data.settings.timezone = zone.clean(timezone) || '';
  zone.apply();
  db.data.settings.setupDone = true;
  db.save(true);
  try { require('fs').rmSync(TOKEN_FILE, { force: true }); } catch {}
  setCookie(req, res, auth.createSession(u, req));
  auth.audit(u, 'panel.setup');
  return { user: auth.publicUser(u) };
}));

r.post('/login', A(async (req, res) => {
  const { username, password, totp } = req.body || {};
  // Sperre pro IP + Konto (wird bei Erfolg gelöscht) und pro IP insgesamt (läuft nur ab) – eine Anmeldung mit dem
  // eigenen Konto setzt die Sperre für fremde Konten nicht mehr zurück (Sicherheitsprüfung 1.8.0)
  const lname = String(username || '').toLowerCase().slice(0, 64);
  auth.rateLimit('loginip:' + req.ip, 30);
  auth.rateLimit('login:' + req.ip + ':' + lname);
  const u = db.data.users.find((x) => x.username.toLowerCase() === lname);
  if (!u) { auth.burnPasswordCheck(password); throw new HttpError(401, 'Benutzername oder Passwort falsch'); }
  if (!auth.verifyPassword(String(password || ''), u.passHash)) throw new HttpError(401, 'Benutzername oder Passwort falsch');
  if (u.disabled) throw new HttpError(403, 'Dieses Konto ist deaktiviert');
  if (u.totp && u.totp.enabled) {
    if (!totp) return { needTotp: true };
    const step = auth.verifyTotp(u.totp.secret, totp);
    const isRecovery = (u.totp.recovery || []).includes(auth.sha(String(totp).trim()));
    // Ein Code gilt nur einmal (1.8.0)
    if (!isRecovery && (!step || step <= (u.totp.lastStep || 0))) throw new HttpError(401, '2FA-Code ist falsch');
    if (!isRecovery) u.totp.lastStep = step;
    u.totp.recovery = (u.totp.recovery || []).filter((h) => h !== auth.sha(String(totp).trim()));
  }
  auth.clearRate('login:' + req.ip + ':' + lname);
  setCookie(req, res, auth.createSession(u, req));
  auth.audit(u, 'auth.login', { ip: req.ip });
  return { user: auth.publicUser(u) };
}));

r.post('/logout', A(async (req, res) => {
  if (req.session) auth.destroySession(req.session.id);
  res.setHeader('Set-Cookie', `${auth.COOKIE}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0`);
  return { ok: true };
}));

// ---------- Einladungen annehmen ----------
r.get('/invite/:token', A(async (req) => {
  const inv = db.data.invites.find((i) => i.hash === auth.sha(req.params.token));
  if (!inv || (inv.expires && inv.expires < Date.now()) || (inv.maxUses && inv.uses >= inv.maxUses)) throw new HttpError(404, 'Einladung ungültig oder abgelaufen');
  const by = db.data.users.find((u) => u.id === inv.createdBy);
  return { panelName: db.data.settings.panelName, invitedBy: by ? by.displayName || by.username : '?', role: inv.role, note: inv.note, servers: Object.keys(inv.servers || {}).map((sid) => (db.data.servers.find((s) => s.id === sid) || {}).name).filter(Boolean) };
}));
r.post('/invite/:token', A(async (req, res) => {
  auth.rateLimit('invite:' + req.ip, 20);
  const inv = db.data.invites.find((i) => i.hash === auth.sha(req.params.token));
  if (!inv || (inv.expires && inv.expires < Date.now()) || (inv.maxUses && inv.uses >= inv.maxUses)) throw new HttpError(404, 'Einladung ungültig oder abgelaufen');
  const { username, password } = req.body || {};
  auth.checkUsername(username);
  auth.checkPasswordStrength(password);
  const u = {
    id: id(6), username, displayName: username, passHash: auth.hashPassword(password),
    role: inv.role === 'admin' ? 'admin' : 'member', perms: inv.perms || [], servers: inv.servers || {}, allServers: inv.allServers || null,
    createdAt: Date.now(), color: COLORS[db.data.users.length % COLORS.length], invitedBy: inv.createdBy,
  };
  db.data.users.push(u);
  inv.uses = (inv.uses || 0) + 1;
  db.save();
  setCookie(req, res, auth.createSession(u, req));
  auth.audit(u, 'auth.inviteAccepted', { invite: inv.id });
  require('../core/bus').emit('users'); // neues Konto erscheint sofort auf der Benutzer-Seite
  return { user: auth.publicUser(u) };
}));

// ---------- Eigenes Konto ----------
r.get('/me', requireAuth, (req, res) => res.json({ user: auth.publicUser(req.user) }));

r.patch('/me', requireAuth, A(async (req) => {
  const { displayName, prefs, color } = req.body || {};
  if (displayName !== undefined) req.user.displayName = String(displayName).slice(0, 32) || req.user.username;
  if (color && /^#[0-9a-f]{6}$/i.test(color)) req.user.color = color;
  if (prefs && typeof prefs === 'object' && !Array.isArray(prefs)) {
    // Größe begrenzen – sonst bläht jedes Konto db.json beliebig auf (1.8.0)
    const next = { ...(req.user.prefs || {}), ...prefs };
    if (Object.keys(next).length > 50 || JSON.stringify(next).length > 8192) throw new HttpError(400, 'Zu viele Einstellungen');
    req.user.prefs = next;
  }
  db.save();
  return { user: auth.publicUser(req.user) };
}));

r.post('/me/password', requireAuth, A(async (req) => {
  const { current, next } = req.body || {};
  reauth(req, current);
  auth.checkPasswordStrength(next);
  req.user.passHash = auth.hashPassword(next);
  // Andere Sitzungen abmelden und API-Schlüssel ungültig machen (wer das alte Passwort kannte, behält sonst Zugang)
  req.user.apiKeys = [];
  db.data.sessions = db.data.sessions.filter((s) => s.userId !== req.user.id || (req.session && s.id === req.session.id));
  db.save();
  auth.audit(req.user, 'auth.passwordChanged');
  bus.emit('apiKeys', req.user.id);
  return { ok: true };
}));

r.get('/me/sessions', requireAuth, (req, res) => {
  res.json(db.data.sessions.filter((s) => s.userId === req.user.id).map((s) => ({ id: s.id, created: s.created, lastSeen: s.lastSeen, ua: s.ua, ip: s.ip, current: req.session && s.id === req.session.id })));
});
r.delete('/me/sessions/:id', requireAuth, A(async (req) => {
  const s = db.data.sessions.find((x) => x.id === req.params.id && x.userId === req.user.id);
  if (s) auth.destroySession(s.id);
  return { ok: true };
}));

// ---------- 2FA ----------
r.post('/me/2fa/setup', requireAuth, A(async (req) => {
  const secret = auth.newTotpSecret();
  req.user.totpPending = secret;
  db.save();
  const label = encodeURIComponent(`${db.data.settings.panelName}:${req.user.username}`);
  const uri = `otpauth://totp/${label}?secret=${secret}&issuer=${encodeURIComponent(db.data.settings.panelName)}`;
  const svg = await QRCode.toString(uri, { type: 'svg', margin: 1 });
  return { secret, uri, svg };
}));
r.post('/me/2fa/enable', requireAuth, A(async (req) => {
  reauth(req, req.body.password); // nur mit Passwort – sonst könnte ein gestohlenes Cookie den Besitzer aussperren (1.8.0)
  const secret = req.user.totpPending;
  if (!secret || !auth.verifyTotp(secret, req.body.code)) throw new HttpError(400, 'Code ist falsch – bitte erneut versuchen');
  const codes = Array.from({ length: 8 }, () => require('crypto').randomBytes(5).toString('hex'));
  req.user.totp = { enabled: true, secret, recovery: codes.map(auth.sha) };
  delete req.user.totpPending;
  db.save();
  auth.audit(req.user, 'auth.2faEnabled');
  return { recovery: codes };
}));
r.post('/me/2fa/disable', requireAuth, A(async (req) => {
  reauth(req, req.body.password);
  req.user.totp = null;
  db.save();
  auth.audit(req.user, 'auth.2faDisabled');
  return { ok: true };
}));

// ---------- API-Schlüssel ----------
r.get('/me/keys', requireAuth, (req, res) => res.json((req.user.apiKeys || []).map(apilive.publicKey)));
r.post('/me/keys', requireAuth, A(async (req) => {
  reauth(req, req.body.password); // nur mit Passwort (1.8.0)
  const key = randomKey();
  req.user.apiKeys = req.user.apiKeys || [];
  if (req.user.apiKeys.length >= 50) throw new HttpError(400, 'Zu viele API-Schlüssel – bitte erst alte löschen');
  const scope = auth.cleanScope(req.user, req.body.scope); // null = alles, was das Konto darf (1.11.0)
  const k = { id: id(4), name: String(req.body.name || 'API-Schlüssel').slice(0, 40), hash: auth.sha(key), prefix: key.slice(0, 10), created: Date.now(), lastUsed: null };
  auth.setScope(k, scope);
  req.user.apiKeys.push(k);
  db.save();
  auth.audit(req.user, 'auth.apiKeyCreated', { name: k.name });
  bus.emit('apiKeys', req.user.id);
  return { key, id: k.id };
}));
// Name und Server eines Schlüssels ändern (1.11.0) – der Schlüssel selbst bleibt gleich
r.patch('/me/keys/:id', requireAuth, A(async (req) => {
  reauth(req, req.body.password);
  const k = (req.user.apiKeys || []).find((x) => x.id === req.params.id);
  if (!k) throw new HttpError(404, 'API-Schlüssel nicht gefunden');
  if ('scope' in req.body) auth.setScope(k, auth.cleanScope(req.user, req.body.scope, k.scope));
  if (String(req.body.name || '').trim()) k.name = String(req.body.name).trim().slice(0, 40);
  db.save();
  auth.audit(req.user, 'auth.apiKeyChanged', { name: k.name });
  bus.emit('apiKeys', req.user.id);
  return apilive.publicKey(k);
}));
r.delete('/me/keys/:id', requireAuth, A(async (req) => {
  req.user.apiKeys = (req.user.apiKeys || []).filter((k) => k.id !== req.params.id);
  apilive.forget(req.params.id);
  db.save();
  bus.emit('apiKeys', req.user.id);
  return { ok: true };
}));

module.exports = r;
r.checkSetupToken = checkSetupToken;
