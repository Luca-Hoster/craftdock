'use strict';
// Operationen für das Kommandozeilen-Werkzeug (Notfall-Zugang).
// Läuft das Panel, übernimmt es die Aufträge selbst (sonst würde es db.json überschreiben).
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const P = require('./paths');

const REQ = path.join(P.data, 'cli-request.json');
const RES = path.join(P.data, 'cli-response.json');
const PID = path.join(P.data, 'panel.pid');

function apply(db, auth, op) {
  const d = db.data;
  const findUser = (name) => d.users.find((u) => u.username.toLowerCase() === String(name || '').toLowerCase());
  switch (op.op) {
    case 'list-users':
      return { users: d.users.map((u) => ({ username: u.username, role: u.role, disabled: !!u.disabled, totp: !!(u.totp && u.totp.enabled) })) };
    case 'reset-password': {
      const u = findUser(op.username);
      if (!u) throw new Error(`Benutzer "${op.username}" nicht gefunden`);
      const pw = op.password || crypto.randomBytes(9).toString('base64url');
      if (pw.length < 8) throw new Error('Passwort muss mindestens 8 Zeichen haben');
      u.passHash = auth.hashPassword(pw);
      u.disabled = false;
      d.sessions = d.sessions.filter((s) => s.userId !== u.id);
      db.save(true);
      auth.audit(null, 'cli.resetPassword', { user: u.username });
      return { username: u.username, password: pw };
    }
    case 'disable-2fa': {
      const u = findUser(op.username);
      if (!u) throw new Error(`Benutzer "${op.username}" nicht gefunden`);
      u.totp = null;
      db.save(true);
      auth.audit(null, 'cli.disable2fa', { user: u.username });
      return { username: u.username };
    }
    case 'create-admin': {
      if (findUser(op.username)) throw new Error('Benutzername ist bereits vergeben');
      if (!/^[a-zA-Z0-9_.-]{3,24}$/.test(op.username || '')) throw new Error('Ungültiger Benutzername');
      const pw = op.password || crypto.randomBytes(9).toString('base64url');
      const role = d.users.some((u) => u.role === 'owner') ? 'admin' : 'owner';
      d.users.push({ id: crypto.randomBytes(6).toString('hex'), username: op.username, displayName: op.username, passHash: auth.hashPassword(pw), role, perms: [], servers: {}, createdAt: Date.now(), color: '#0a84ff' });
      d.settings.setupDone = true;
      db.save(true);
      auth.audit(null, 'cli.createAdmin', { user: op.username });
      return { username: op.username, password: pw, role };
    }
    default:
      throw new Error('Unbekannter Befehl');
  }
}

// Im Panel: Aufträge des CLI abarbeiten
function watch(db, auth) {
  fs.writeFileSync(PID, String(process.pid));
  setInterval(() => {
    if (!fs.existsSync(REQ)) return;
    let op;
    try { op = JSON.parse(fs.readFileSync(REQ, 'utf8')); } catch { return; }
    fs.rmSync(REQ, { force: true });
    let out;
    try { out = { ok: true, id: op.id, result: apply(db, auth, op) }; } catch (e) { out = { ok: false, id: op.id, error: e.message }; }
    fs.writeFileSync(RES, JSON.stringify(out));
  }, 1000).unref();
}
function clearPid() { try { if (fs.readFileSync(PID, 'utf8') === String(process.pid)) fs.rmSync(PID); } catch {} }

function panelRunning() {
  try { const pid = Number(fs.readFileSync(PID, 'utf8')); process.kill(pid, 0); return pid; } catch { return 0; }
}

module.exports = { apply, watch, clearPid, panelRunning, REQ, RES };
