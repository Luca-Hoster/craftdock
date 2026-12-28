'use strict';
const crypto = require('crypto');
const db = require('../core/db');
const auth = require('../core/auth');
const { HttpError } = require('../core/util');

// Begrenzte Schlüssel (1.11.0) erreichen nur Server-Funktionen und die Listen, die man zum Anlegen braucht. Alles andere
// (Konto, Benutzer, Einstellungen, System, künftige Routen) ist zu, solange es hier nicht ausdrücklich steht.
const SCOPE_MSG = 'Dieser API-Schlüssel gilt nur für ausgewählte Server';
const SCOPE_READ = /^\/api\/(version|img|auth\/(me|status)|servers(\/.*)?|panel\/(perms|featured|worldgen|loaders(\/.*)?|modpacks\/.*|java\/(required|available)))$/;
const SCOPE_WRITE = /^\/api\/(servers|uploads)(\/.*)?$/;
const scopeAllows = (req) => (['GET', 'HEAD', 'OPTIONS'].includes(req.method) ? SCOPE_READ.test(req.path) || SCOPE_WRITE.test(req.path) || req.path.startsWith('/map/') : SCOPE_WRITE.test(req.path));

// Auth aus Cookie oder API-Key (Authorization: Bearer cdk_...)
function attach(req, _res, next) {
  const h = req.headers.authorization || '';
  if (h.startsWith('Bearer cdk_')) {
    const hash = auth.sha(h.slice(7));
    for (const u of db.data.users) {
      const k = (u.apiKeys || []).find((x) => (x.hash || x.limitedHash) === hash);
      if (k && !u.disabled) {
        k.lastUsed = Date.now();
        req.user = auth.keyUser(u, k); req.viaKey = true;
        require('../core/apilive').track(req, _res, u, k);
        if (k.scope && !scopeAllows(req)) { req.apiError = SCOPE_MSG; return next(new HttpError(403, SCOPE_MSG)); }
        return next();
      }
    }
    return next(new HttpError(401, 'Ungültiger API-Schlüssel'));
  }
  const a = auth.authFromReq(req);
  if (a) { req.user = a.user; req.session = a.session; }
  next();
}

// CSRF: Cookie-Anfragen, die etwas ändern, brauchen den Custom-Header
function csrf(req, _res, next) {
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method) || req.viaKey || !req.session) return next();
  if (req.headers['x-craftdock'] !== '1') return next(new HttpError(403, 'CSRF-Schutz: Header fehlt'));
  next();
}

const need = (req) => { if (!req.user) throw new HttpError(401, 'Nicht angemeldet'); };
const requireAuth = (req, _res, next) => { try { need(req); next(); } catch (e) { next(e); } };
const requirePerm = (perm) => (req, _res, next) => {
  try { need(req); if (!auth.has(req.user, perm)) throw new HttpError(403, 'Keine Berechtigung'); next(); } catch (e) { next(e); }
};
const requireAdmin = (req, _res, next) => {
  try { need(req); if (!auth.isAdmin(req.user)) throw new HttpError(403, 'Nur für Administratoren'); next(); } catch (e) { next(e); }
};
const srv = (perm) => (req, _res, next) => {
  try {
    need(req);
    const sid = req.params.sid;
    if (!db.data.servers.some((s) => s.id === sid)) throw new HttpError(404, 'Server nicht gefunden');
    if (!auth.has(req.user, 'view', sid) || (perm && !auth.has(req.user, perm, sid))) throw new HttpError(403, 'Keine Berechtigung für diesen Server');
    req.inst = require('../mc/manager').get(sid);
    next();
  } catch (e) { next(e); }
};

// async-Handler ohne try/catch-Wiederholung
const A = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).then((v) => { if (v !== undefined && !res.headersSent) res.json(v); }).catch(next);

function errorHandler(err, req, res, _next) {
  const status = err.status || (err.code === 'ENOENT' ? 404 : 500);
  if (status >= 500) console.error('[API]', req.method, req.url, err);
  if (req.viaKey) req.apiError = err.message; // für „API live“
  if (res.headersSent) return res.end();
  res.status(status).json({ error: err.message || 'Fehler' });
}

// Höchstens 8 falsche Passwörter in 10 Minuten (1.11.0). jeder API-Schlüssel zählt für sich, damit er den Besitzer nicht aussperrt
function reauth(req, password) {
  if (!password) throw new HttpError(403, 'Passwort ist falsch');
  const key = 'reauth:' + req.user.id + (req.apiStore ? ':' + req.apiStore.id : '');
  auth.rateLimit(key);
  if (!auth.verifyPassword(String(password), req.user.passHash)) throw new HttpError(403, 'Passwort ist falsch');
  auth.clearRate(key);
}

module.exports = { attach, csrf, requireAuth, requirePerm, requireAdmin, srv, A, errorHandler, reauth, randomKey: () => 'cdk_' + crypto.randomBytes(24).toString('base64url') };
