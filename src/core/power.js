'use strict';
// Host sicher herunterfahren / neu starten.
// Das Panel läuft als eingeschränkter Benutzer "craftdock" und darf den Rechner nicht selbst
// ausschalten. Dafür gibt es einen kleinen root-Helfer (scripts/setup-power.sh → systemd-Path-Unit
// "craftdock-power.path"), der nur auf die Datei data/power-request reagiert und ausschließlich
// "poweroff" oder "reboot" ausführt. Vorher stoppt CraftDock alle Minecraft-Server sauber.
const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const P = require('./paths');
const db = require('./db');
const { HttpError } = require('./util');

const REQ = path.join(P.data, 'power-request');
const UNIT = '/etc/systemd/system/craftdock-power.path';
const ACTIONS = { poweroff: 'Herunterfahren', reboot: 'Neu starten' };
let pending = null;

// Liegengebliebener Auftrag (z. B. Panel-Absturz) darf nie später noch auslösen
try { fs.rmSync(REQ, { force: true }); } catch {}

function status() {
  const linux = process.platform === 'linux';
  const installed = linux && fs.existsSync(UNIT);
  return {
    available: installed,
    reason: !linux ? 'Nur auf dem Linux-Server verfügbar (nicht bei lokalem Betrieb unter Windows).' : installed ? null : 'Der Helfer zum Herunterfahren ist auf diesem Server noch nicht eingerichtet.',
    setupCommand: linux ? `sudo bash ${path.join(P.root, 'scripts', 'setup-power.sh')}` : null,
    pending,
  };
}

async function request(action, user) {
  if (!ACTIONS[action]) throw new HttpError(400, 'Unbekannte Aktion');
  if (!status().available) throw new HttpError(409, status().reason);
  if (pending) throw new HttpError(409, 'Es läuft bereits ein Auftrag zum ' + ACTIONS[pending.action]);
  pending = { action, by: user.username, t: Date.now() };
  const manager = require('../mc/manager');
  const running = manager.all().filter((i) => i.proc).length;
  manager.notifyAll('power', action === 'reboot' ? 'Host wird neu gestartet' : 'Host wird heruntergefahren', `Ausgelöst von ${user.username}. ${running ? `${running} Server werden vorher sauber gestoppt.` : 'Es läuft gerade kein Server.'}`, {});
  // Im Hintergrund: Server stoppen (Welten werden gespeichert), dann Helfer beauftragen
  (async () => {
    try {
      await manager.shutdown();
      try { require('./metrics').persistAll(); } catch {}
      db.flushNow();
      await fsp.writeFile(REQ + '.tmp', `${action} ${Math.floor(Date.now() / 1000)}\n`);
      await fsp.rename(REQ + '.tmp', REQ);
      // Reagiert der Helfer nicht, Auftrag zurücknehmen und Bescheid geben
      setTimeout(() => {
        if (!fs.existsSync(REQ)) return;
        fs.rmSync(REQ, { force: true });
        pending = null;
        manager.notifyAll('power', `${ACTIONS[action]} fehlgeschlagen`, 'Der Helfer hat nicht reagiert. Die Server wurden gestoppt, der Host läuft weiter. Bitte „Herunterfahren einrichten" erneut ausführen.', {});
      }, 45e3).unref();
    } catch (e) {
      pending = null;
      manager.notifyAll('power', `${ACTIONS[action]} abgebrochen`, e.message, {});
    }
  })();
  return { ok: true, action, running };
}

module.exports = { status, request, ACTIONS };
