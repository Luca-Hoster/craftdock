'use strict';
const http = require('http');
const path = require('path');
const fs = require('fs');
const express = require('express');
const P = require('./core/paths');
const db = require('./core/db');
require('./core/timezone').apply(); // vor allem, was mit Uhrzeiten rechnet
const auth = require('./core/auth');
const mw = require('./web/mw');
const manager = require('./mc/manager');
const system = require('./core/system');
const storage = require('./core/storage');
const scheduler = require('./mc/scheduler');
const webhooks = require('./core/webhooks');
const cloudflare = require('./core/cloudflare');
const { persistAll } = require('./core/metrics');
const { HttpError } = require('./core/util');

const PORT = Number(process.env.PORT) || 8080;
const HOST = process.env.HOST || '127.0.0.1';
const VERSION = require('../package.json').version;
// Kennung des Oberflächen-Stands: ändert sich, sobald Dateien in web/ ausgetauscht werden (Update/Umzug).
// Offene Browser-Tabs vergleichen sie beim Wiederverbinden und laden sich dann selbst neu –
// sonst mischen sie alte (bereits geladene) und neue Module.
const WEB_BUILD = (() => {
  const hash = require('crypto').createHash('sha1');
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else { const st = fs.statSync(p); hash.update(`${path.relative(P.web, p)}:${st.size}:${Math.round(st.mtimeMs)}\n`); }
    }
  };
  try { walk(P.web); } catch {}
  return hash.digest('hex').slice(0, 12);
})();

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', 'loopback');
app.set('port', PORT);

app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'same-origin');
  if (!req.path.startsWith('/map/') && !req.path.startsWith('/pub/')) res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  // Über HTTPS (z. B. Cloudflare-Tunnel): Browser merken sich, die Seite nur noch verschlüsselt aufzurufen (ohne Subdomains)
  if (req.secure || req.headers['x-forwarded-proto'] === 'https') res.setHeader('Strict-Transport-Security', 'max-age=31536000');
  next();
});
app.use(mw.attach);

// ---------- API ----------
const api = express.Router();
// API-Antworten sind nie eine Webseite: kein Skript, kein Einbetten (Sicherheitsprüfung 1.8.0)
api.use((req, res, next) => { res.setHeader('Content-Security-Policy', "default-src 'none'; frame-ancestors 'none'; sandbox"); next(); });
api.use(express.json({ limit: '2mb' }));
// Änderungen erst als erledigt melden, wenn sie wirklich auf der Platte sind (1.12.3). Anmelden geht auch bei voller Platte,
// sonst käme niemand mehr hinein, um aufzuräumen
api.use((req, res, next) => {
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method) || /^\/auth\/(login|logout)/.test(req.path)) return next();
  const json = res.json.bind(res);
  res.json = (body) => {
    if (res.statusCode < 400 && db.pending()) {
      try { db.flushNow(); } catch (e) {
        res.status(507);
        return json({ error: e.code === 'ENOSPC' ? 'Ausgeführt, aber nicht gespeichert: Der Speicherplatz ist voll. Nach einem Neustart wäre die Änderung weg.' : 'Ausgeführt, aber nicht gespeichert: Die Datenbank lässt sich nicht schreiben. Nach einem Neustart wäre die Änderung weg.' });
      }
    }
    return json(body);
  };
  next();
});
api.use(mw.csrf);
api.use(require('./core/apilive').context);
api.get('/version', (req, res) => res.json({ version: VERSION, build: WEB_BUILD, node: process.version, platform: process.platform }));
const authRoutes = require('./web/routes-auth');
api.use('/auth', authRoutes);
const panel = require('./web/routes-panel');
// Während der Ersteinrichtung: Speicherempfehlung & System-Import erlaubt (nur solange kein Benutzer existiert)
api.get('/setup/recommend', mw.A(async () => {
  if (db.data.users.length) throw new HttpError(403, 'Bereits eingerichtet');
  return storage.recommend();
}));
api.put('/setup/import', mw.A(async (req) => {
  if (db.data.users.length) throw new HttpError(403, 'Bereits eingerichtet');
  authRoutes.checkSetupToken(req.headers['x-setup-code']);
  const out = await panel.handleImport(req);
  setTimeout(() => process.emit('craftdock:restart'), 600);
  return out;
}));
// Bilder fremder Dienste (Minecraft-Köpfe, Add-on-Bilder) nur über das Panel – der Browser ruft keine Fremd-Adressen auf
api.get('/img', mw.requireAuth, (req, res, next) => require('./web/imgproxy').handler(req, res).catch(next));
// Zwischenlager für große Uploads in Stücken (Server-Import über Cloudflare)
api.use('/uploads', mw.requireAuth, require('./web/uploads').router);
api.use('/servers', mw.requireAuth, require('./web/routes-servers'));
api.use('/panel', panel);
api.use((req, res, next) => next(new HttpError(404, 'Unbekannter API-Endpunkt')));
app.use('/api', api);

// ---------- Webkarten-Proxy (BlueMap, squaremap, Dynmap) ----------
// Die Karte kommt von einem Plugin und läuft unter derselben Adresse wie das Panel. Deshalb darf eine Kartenseite nur ihre
// eigenen Daten laden – nie das Panel, auch nicht über Fenster oder Rahmen (1.12.3). „*:*/map/…“ passt auf jede Adresse,
// unter der das Panel erreichbar ist (Heimnetz, Domain, Proxy). Pfade gelten nach Weiterleitungen nicht mehr, daher unten Location prüfen.
const mapCsp = (base) => `sandbox allow-scripts allow-same-origin allow-modals allow-pointer-lock allow-downloads; default-src 'none'; script-src * 'unsafe-inline' 'unsafe-eval' data: blob:; style-src * 'unsafe-inline'; img-src * data: blob:; font-src * data:; media-src * data: blob:; connect-src *:*${base} data: blob:; worker-src *:*${base} blob:; frame-src 'none'; object-src 'none'; base-uri *:*${base}; form-action 'none'; frame-ancestors 'self'`;
function mapProxy(publicOnly) {
  return async (req, res) => {
    const sid = req.params.sid;
    const cfg = db.data.servers.find((s) => s.id === sid);
    if (!cfg || !cfg.extraPorts || !cfg.extraPorts.map) return res.status(404).send('Keine Karte für diesen Server');
    if (publicOnly ? !cfg.mapPublic : !(req.user && auth.has(req.user, 'view', sid))) return res.status(publicOnly ? 404 : 401).send('Kein Zugriff');
    // Karten-Mod wurde gelöscht/deaktiviert -> keine Karte mehr ausliefern
    const inst = manager.instances.get(sid);
    if (!inst || !(await require('./mc/addonhooks').mapActive(inst).catch(() => false))) return res.status(404).send('Auf diesem Server ist keine Webkarte (mehr) installiert');
    if (publicOnly && !cfg.mapPublic) return res.status(404).send('Kein Zugriff');
    const target = req.originalUrl.replace(new RegExp(`^/(pub/)?map/${sid}`), '') || '/';
    const pr = http.request({ host: '127.0.0.1', port: cfg.extraPorts.map, path: target, method: req.method, headers: (() => { const hd = { ...req.headers, host: `127.0.0.1:${cfg.extraPorts.map}` }; for (const k of ['cookie', 'authorization', 'x-craftdock', 'x-setup-code']) delete hd[k]; return hd; })() }, (up) => {
      // Die Karte darf keine Cookies auf der Panel-Adresse setzen (z. B. eine fremde Sitzung unterschieben, 1.8.0)
      const hd = { ...up.headers };
      for (const k of ['set-cookie', 'service-worker-allowed', 'clear-site-data', 'content-security-policy-report-only']) delete hd[k];
      const base = `/${publicOnly ? 'pub/' : ''}map/${sid}/`;
      if (hd.location) {
        let to = null;
        try { to = new URL(hd.location, 'http://karte.invalid' + base + target.replace(/^\/+/, '')); } catch {}
        if (to && ['127.0.0.1:' + cfg.extraPorts.map, 'localhost:' + cfg.extraPorts.map].includes(to.host)) to = new URL(base + to.pathname.slice(1) + to.search, 'http://karte.invalid');
        if (to && to.host === 'karte.invalid' && !to.pathname.startsWith(base)) to = new URL(base + to.pathname.slice(1) + to.search, to);
        if (to && to.host === 'karte.invalid' && to.pathname.startsWith(base)) hd.location = to.pathname + to.search; else delete hd.location;
      }
      hd['content-security-policy'] = mapCsp(base);
      res.writeHead(up.statusCode, hd);
      up.pipe(res);
    });
    pr.on('error', (e) => { console.error('[Karten-Proxy]', e.message); if (!res.headersSent) res.status(502).send(require('./core/i18n').tr('Karte ist gerade nicht erreichbar (läuft der Server?)')); });
    req.pipe(pr);
  };
}
// Nur exakt "/map/<id>" (ohne Schrägstrich) umleiten – sonst Umleitungsschleife
app.get(/^\/map\/\w+$/, (req, res) => res.redirect(req.originalUrl + '/'));
app.use('/map/:sid', mapProxy(false));
app.get(/^\/pub\/map\/\w+$/, (req, res) => res.redirect(req.originalUrl + '/'));
app.use('/pub/map/:sid', mapProxy(true));

// ---------- Geteilte Logs (ohne Anmeldung lesbar, eigene Seite mit strenger CSP – web/logshare.js) ----------
app.get('/log/:id/:raw(raw)?', (req, res, next) => require('./web/logshare').serve(req, res).catch(next));

// ---------- Oberfläche ----------
app.use('/fonts', express.static(path.join(P.root, 'node_modules', '@fontsource-variable', 'schibsted-grotesk', 'files'), { maxAge: '30d' }));
// Oberflächen-Dateien unter versionierter Adresse /v/<build>/… ausliefern: nach einem Update ändern sich
// alle Modul-Adressen, kein Browser- oder Cloudflare-Cache kann mehr alte Dateien mit neuen mischen.
// Relative Importe (./api.js, ../common.js) landen automatisch unter derselben Version.
app.use('/v/:build', express.static(P.web, { index: false, maxAge: '7d' }));
app.use(express.static(P.web, { index: false, maxAge: 0 }));
let indexHtml = null;
// Content-Security-Policy für die Oberfläche: Skripte nur vom Panel selbst (+ das kleine Farbschema-Skript per Hash).
// Selbst wenn irgendwo eingeschleustes HTML durchrutscht, kann es so keinen Code ausführen.
let csp = null;
app.get('*', (req, res) => {
  if (!indexHtml) {
    indexHtml = fs.readFileSync(path.join(P.web, 'index.html'), 'utf8')
      .replace('src="/js/app.js"', `src="/v/${WEB_BUILD}/js/app.js"`)
      .replace('href="/css/app.css"', `href="/v/${WEB_BUILD}/css/app.css"`);
    const inline = [...indexHtml.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => `'sha256-${require('crypto').createHash('sha256').update(m[1]).digest('base64')}'`);
    csp = [
      "default-src 'self'", `script-src 'self' ${inline.join(' ')}`, "style-src 'self' 'unsafe-inline'", "img-src 'self' data: blob:",
      "font-src 'self' data:", "connect-src 'self' ws: wss:", "object-src 'none'", "base-uri 'self'", "form-action 'self'", "frame-ancestors 'self'",
    ].join('; ');
  }
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Content-Security-Policy', csp);
  res.type('html').send(indexHtml);
});
app.use(mw.errorHandler);

// ---------- Start ----------
const server = http.createServer(app);
server.requestTimeout = 0; // große Uploads/Downloads
require('./web/ws').attach(server);

async function main() {
  require('./core/cliops').watch(db, auth);
  await manager.boot();
  require('./core/selfupdate').boot(); // 1.7.6: Update-Prüfung + Server nach einem Update wieder starten
  system.start();
  scheduler.start();
  storage.start();
  require('./web/uploads').start();
  require('./web/logshare').start();
  webhooks.start();
  cloudflare.start().catch((e) => console.error('[Cloudflare]', e.message));
  server.listen(PORT, HOST, () => {
    const shown = HOST === '0.0.0.0' ? 'localhost' : HOST;
    console.log(`\n  ▸ CraftDock ${VERSION} läuft: http://${shown}:${PORT}\n    Daten: ${P.data}\n`);
  });
  server.on('error', (e) => {
    console.error(e.code === 'EADDRINUSE' ? `Port ${PORT} ist belegt. Mit PORT=… einen anderen wählen.` : e);
    process.exit(1);
  });
}

let shuttingDown = false;
async function shutdown(code = 0) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log('[CraftDock] Fahre herunter, stoppe Server …');
  server.close();
  try { await manager.shutdown(); } catch {}
  try { await cloudflare.stop(); } catch {}
  try { persistAll(); } catch {}
  try { db.flushNow(); } catch {}
  require('./core/cliops').clearPid();
  process.exit(code);
}
process.on('message', (m) => { if (m && m.type === 'shutdown') shutdown(0); });
process.on('SIGINT', () => { if (!process.send) shutdown(0); });   // Direktstart ohne Supervisor
process.on('SIGTERM', () => shutdown(0));
process.on('craftdock:restart', () => shutdown(75));
process.on('unhandledRejection', (e) => console.error('[unhandledRejection]', e));
process.on('uncaughtException', (e) => console.error('[uncaughtException]', e));

main();
