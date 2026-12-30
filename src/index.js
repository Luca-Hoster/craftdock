'use strict';
// Supervisor: startet die eigentliche App (app.js) als Kindprozess.
// - Exit-Code 75 = gewollter Neustart (Einstellungen, Reset, Import)
// - Absturz = automatischer Neustart mit Pause
// - Führt ausstehende System-Operationen aus, während die App nicht läuft
const { fork } = require('child_process');
const path = require('path');
const sysops = require('./core/sysops');

const RESTART = 75;
const BROKEN = 78; // Datenbank beschädigt (core/db.js)
let child = null;
let stopping = false;
let crashes = [];

function launch() {
  sysops.applyPending();
  sysops.sweepImports();
  child = fork(path.join(__dirname, 'app.js'), process.argv.slice(2), { stdio: 'inherit' });
  child.on('exit', (code, signal) => {
    child = null;
    if (stopping) return process.exit(0);
    if (code === RESTART) { console.log('[CraftDock] Neustart …'); return setTimeout(launch, 500); }
    if (code === 0) return process.exit(0);
    if (code === BROKEN) return emergency();
    const now = Date.now();
    crashes = crashes.filter((t) => now - t < 60e3).concat(now);
    if (crashes.length > 5) { console.error('[CraftDock] Zu viele Abstürze – Supervisor beendet.'); return process.exit(1); }
    console.error(`[CraftDock] App beendet (Code ${code}${signal ? ', ' + signal : ''}) – Neustart in 3s`);
    setTimeout(launch, 3000);
  });
}

// Datenbank beschädigt: statt endloser Neustarts eine feste Hinweisseite zeigen. Bedienen lässt sich hier nichts,
// und Pfade stehen nur im Protokoll – die Seite kann öffentlich erreichbar sein.
function emergency() {
  const page = `<!doctype html><html lang="de"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>CraftDock</title>
<style>body{margin:0;min-height:100vh;display:grid;place-items:center;font:16px/1.6 system-ui,sans-serif;background:#eef3f2;color:#17282c}main{max-width:560px;margin:20px;padding:24px 28px;background:#fff;border-radius:16px}h1{font-size:21px;margin:0 0 8px}p{margin:0 0 12px}code{overflow-wrap:anywhere;background:#eef3f2;padding:2px 6px;border-radius:6px}hr{border:0;border-top:1px solid #d5dedd;margin:18px 0}@media(prefers-color-scheme:dark){body{background:#0f1a1d;color:#dce7e5}main{background:#17262a}code{background:#0f1a1d}hr{border-color:#2a3d42}}</style>
<main><h1>Die Datenbank von CraftDock ist beschädigt</h1><p>Zur Sicherheit startet das Panel nicht. Es wurde nichts verändert: Server, Welten und Backups sind noch da.</p><p>Was zu tun ist, steht im Protokoll auf dem Server:</p><p><code>journalctl -u craftdock -n 40</code></p>
<hr><div lang="en"><h1>The CraftDock database is damaged</h1><p>To be safe, the panel does not start. Nothing was changed: servers, worlds and backups are still there.</p><p>The log on the server says what to do:</p><p><code>journalctl -u craftdock -n 40</code></p></div></main></html>`;
  require('http').createServer((req, res) => {
    res.writeHead(503, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'", 'X-Content-Type-Options': 'nosniff' });
    res.end(page);
  }).on('error', (e) => { console.error('[CraftDock] ' + e.message); process.exit(1); }).listen(Number(process.env.PORT) || 8080, process.env.HOST || '127.0.0.1');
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
