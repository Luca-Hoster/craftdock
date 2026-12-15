'use strict';
// Supervisor: startet die eigentliche App (app.js) als Kindprozess.
// - Exit-Code 75 = gewollter Neustart (Einstellungen, Reset, Import)
// - Absturz = automatischer Neustart mit Pause
// - Führt ausstehende System-Operationen aus, während die App nicht läuft
const { fork } = require('child_process');
const path = require('path');
const sysops = require('./core/sysops');

const RESTART = 75;
let child = null;
let stopping = false;
let crashes = [];

function launch() {
  sysops.applyPending();
  child = fork(path.join(__dirname, 'app.js'), process.argv.slice(2), { stdio: 'inherit' });
  child.on('exit', (code, signal) => {
    child = null;
    if (stopping) return process.exit(0);
    if (code === RESTART) { console.log('[CraftDock] Neustart …'); return setTimeout(launch, 500); }
    if (code === 0) return process.exit(0);
    const now = Date.now();
    crashes = crashes.filter((t) => now - t < 60e3).concat(now);
    if (crashes.length > 5) { console.error('[CraftDock] Zu viele Abstürze – Supervisor beendet.'); return process.exit(1); }
    console.error(`[CraftDock] App beendet (Code ${code}${signal ? ', ' + signal : ''}) – Neustart in 3s`);
    setTimeout(launch, 3000);
  });
}

function shutdown() {
  if (stopping) return;
  stopping = true;
  if (!child) return process.exit(0);
  child.send && child.connected && child.send({ type: 'shutdown' });
  // Sicherheitsnetz: nach 2 Minuten hart beenden
  setTimeout(() => { if (child) child.kill('SIGKILL'); process.exit(0); }, 120e3).unref();
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

launch();
