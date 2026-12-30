'use strict';
// Live-Kanal: Konsole, Status, Statistiken, Host-Metriken, Benachrichtigungen, Fortschritte.
const { WebSocketServer } = require('ws');
const auth = require('../core/auth');
const bus = require('../core/bus');
const db = require('../core/db');

const clients = new Set();

// Hat gerade jemand die Seite dieses Servers offen? (Dann werden TPS öfter abgefragt.)
function watching(sid) {
  for (const ws of clients) if (ws.readyState === 1 && ws.topics.has('server:' + sid)) return true;
  return false;
}

function attach(server) {
  const wss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 });

  server.on('upgrade', (req, socket, head) => {
    if (!req.url.startsWith('/ws')) return socket.destroy();
    // Nur von der eigenen Panel-Seite – fremde Seiten (auch Subdomains/andere Ports) dürfen nicht mitlesen (1.8.0)
    const origin = req.headers.origin;
    if (origin) {
      let oh = '';
      try { oh = new URL(origin).host.toLowerCase(); } catch {}
      const ok = [req.headers.host, req.headers['x-forwarded-host']].filter(Boolean).map((x) => String(x).split(',')[0].trim().toLowerCase());
      try { const pu = require('../core/db').data.settings.publicUrl; if (pu) ok.push(new URL(pu).host.toLowerCase()); } catch {}
      if (!oh || !ok.includes(oh)) { socket.write('HTTP/1.1 403 Forbidden\r\n\r\n'); return socket.destroy(); }
    }
    const a = auth.authFromReq(req);
    if (!a) { socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n'); return socket.destroy(); }
    wss.handleUpgrade(req, socket, head, (ws) => {
      ws.user = a.user; ws.sessionId = a.session.id; ws.topics = new Set(); ws.alive = true;
      clients.add(ws);
      ws.on('pong', () => { ws.alive = true; });
      ws.on('close', () => clients.delete(ws));
      ws.on('error', () => {});
      ws.on('message', (raw) => {
        let m;
        try { m = JSON.parse(raw); } catch { return; }
        if (m.type === 'sub') for (const t of [].concat(m.topics || [])) ws.topics.add(String(t));
        if (m.type === 'unsub') for (const t of [].concat(m.topics || [])) ws.topics.delete(String(t));
      });
      ws.send(JSON.stringify({ type: 'hello', user: ws.user.username }));
    });
  });

  // Tote Verbindungen & widerrufene Sitzungen aufräumen
  setInterval(() => {
    for (const ws of clients) {
      if (!ws.alive || !db.data.sessions.some((s) => s.id === ws.sessionId)) { ws.terminate(); clients.delete(ws); continue; }
      ws.alive = false;
      ws.ping();
    }
  }, 30e3).unref();

  const send = (ws, msg) => { if (ws.readyState === 1) ws.send(typeof msg === 'string' ? msg : JSON.stringify(msg)); };
  const each = (filter, msg) => {
    const s = JSON.stringify(msg);
    for (const ws of clients) if (filter(ws)) send(ws, s);
  };
  const canView = (ws, sid) => auth.has(ws.user, 'view', sid);

  bus.on('state', (sid, state) => each((ws) => canView(ws, sid), { type: 'state', sid, state }));
  bus.on('stats', (sid, stats) => each((ws) => (ws.topics.has('servers') || ws.topics.has('server:' + sid)) && canView(ws, sid), { type: 'stats', sid, stats: { ...stats, favicon: undefined } }));
  bus.on('console', (sid, entry) => each((ws) => ws.topics.has('console:' + sid) && auth.has(ws.user, 'console.read', sid), { type: 'console', sid, entry }));
  bus.on('task', (sid, task) => each((ws) => canView(ws, sid), { type: 'task', sid, task }));
  bus.on('serverEvent', (sid, e) => each((ws) => canView(ws, sid) && (e.type !== 'chat' || auth.has(ws.user, 'console.read', sid)) && (ws.topics.has('server:' + sid) || ['crash', 'online', 'join', 'leave', 'installed', 'installFailed', 'backup', 'backupFailed'].includes(e.type)), { type: 'event', sid, e }));
  bus.on('timezone', () => each(() => true, { type: 'timezone' }));
  bus.on('servers', () => each(() => true, { type: 'servers' }));
  // Benutzer & Einladungen geändert -> offene Benutzer-Seiten laden neu (1.6.0)
  bus.on('users', () => each((ws) => auth.has(ws.user, 'users.manage'), { type: 'users' }));
  // Eigenes Konto geändert (Rechte, Rolle, Sperre …) -> Browser des Betroffenen lädt sein Konto neu
  bus.on('userChanged', (uid) => {
    each((ws) => ws.user && ws.user.id === uid, { type: 'me' });
    each((ws) => ws.user && ws.user.id !== uid && auth.isAdmin(ws.user), { type: 'apiKeys' }); // gesperrt, gelöscht, Passwort zurückgesetzt: Schlüssel betroffen
  });
  // API live (1.11.0): eigene Schlüssel, Admins alle – nur an Browser, die die Seite gerade offen haben
  bus.on('api', (ev) => each((ws) => ws.topics.has('api') && (ws.user.id === ev.uid || auth.isAdmin(ws.user)), { type: 'api', ev }));
  bus.on('apiKeys', (uid) => each((ws) => ws.user.id === uid || auth.isAdmin(ws.user), { type: 'apiKeys' }));
  bus.on('schedules', (sid) => each((ws) => canView(ws, sid), { type: 'schedules', sid }));
  bus.on('system', (data) => each((ws) => ws.topics.has('system') && auth.has(ws.user, 'system.view'), { type: 'system', data }));
  bus.on('notification', (n) => each((ws) => !n.data.serverId || canView(ws, n.data.serverId), { type: 'notification', n: { ...n, read: false } }));
  for (const t of ['deploy', 'cloudflare', 'cloudflareSetup', 'javaLog']) {
    bus.on(t, (data) => each((ws) => auth.isAdmin(ws.user) || (t === 'javaLog' && auth.has(ws.user, 'java.manage')), { type: t, data }));
  }
  bus.on('backupsPruned', (n) => each((ws) => auth.isAdmin(ws.user), { type: 'toast', text: `${n} alte Backups automatisch entfernt (Speicherregeln)` }));
  return wss;
}

module.exports = { attach, watching };
