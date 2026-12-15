'use strict';
const crypto = require('crypto');
const db = require('../core/db');
const auth = require('../core/auth');
const { HttpError } = require('../core/util');

// Auth aus Cookie oder API-Key (Authorization: Bearer cdk_...)
function attach(req, _res, next) {
  const h = req.headers.authorization || '';
  if (h.startsWith('Bearer cdk_')) {
    const hash = auth.sha(h.slice(7));
    for (const u of db.data.users) {
      const k = (u.apiKeys || []).find((x) => x.hash === hash);
      if (k && !u.disabled) {
        k.lastUsed = Date.now();
        req.user = u; req.viaKey = true;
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
  if (res.headersSent) return res.end();
  res.status(status).json({ error: err.message || 'Fehler' });
}

function reauth(req, password) {
  if (!password || !auth.verifyPassword(password, req.user.passHash)) throw new HttpError(403, 'Passwort ist falsch');
}

module.exports = { attach, csrf, requireAuth, requirePerm, requireAdmin, srv, A, errorHandler, reauth, randomKey: () => 'cdk_' + crypto.randomBytes(24).toString('base64url') };
