'use strict';
// Systemweite Operationen, die der Supervisor (src/index.js) bei einem Neustart ausführt,
// solange die App NICHT läuft (sicheres Umbenennen, auch unter Windows).
// Nichts wird endgültig gelöscht: alte Daten werden zu data.<grund>-<zeit> umbenannt.
const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');

function dataDir() { return path.resolve(process.env.CRAFTDOCK_DATA || path.join(__dirname, '..', '..', 'data')); }
function markerFile() { return dataDir() + '.pending.json'; }
function parentDir() { return path.dirname(dataDir()); }
const stamp = () => new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);

function schedule(op) { fs.writeFileSync(markerFile(), JSON.stringify({ ...op, at: Date.now() })); }

// Vom Supervisor vor dem Start der App aufgerufen
function applyPending(log = console.log) {
  const mf = markerFile();
  if (!fs.existsSync(mf)) return null;
  let op;
  try { op = JSON.parse(fs.readFileSync(mf, 'utf8')); } catch { fs.rmSync(mf, { force: true }); return null; }
  fs.rmSync(mf, { force: true });
  const data = dataDir();
  try {
    if (op.type === 'reset') {
      const keep = `${data}.reset-${stamp()}`;
      if (fs.existsSync(data)) fs.renameSync(data, keep);
      if (!op.keepOld) fs.rmSync(keep, { recursive: true, force: true });
      fs.mkdirSync(data, { recursive: true });
      if (op.keepOld) fs.writeFileSync(path.join(data, 'restore-hint.json'), JSON.stringify({ previous: keep, type: 'reset' }));
      log(`[CraftDock] Werkseinstellungen wiederhergestellt${op.keepOld ? ' (alte Daten: ' + keep + ')' : ''}`);
    } else if (op.type === 'import') {
      if (!fs.existsSync(path.join(op.dir, 'db.json'))) throw new Error('Import enthält keine db.json');
      const keep = `${data}.before-import-${stamp()}`;
      if (fs.existsSync(data)) fs.renameSync(data, keep);
      fs.renameSync(op.dir, data);
      fs.writeFileSync(path.join(data, 'restore-hint.json'), JSON.stringify({ previous: keep, type: 'import' }));
      log('[CraftDock] System-Import angewendet');
    } else if (op.type === 'undo') {
      if (!fs.existsSync(op.previous)) throw new Error('Vorheriger Stand nicht mehr vorhanden');
      const keep = `${data}.undone-${stamp()}`;
      if (fs.existsSync(data)) fs.renameSync(data, keep);
      fs.renameSync(op.previous, data);
      log('[CraftDock] Vorheriger Stand wiederhergestellt');
    }
  } catch (e) {
    log('[CraftDock] Ausstehende Operation fehlgeschlagen: ' + e.message);
  }
  // 1.7.7: neuer Datenordner nur für CraftDock lesbar (wie nach der Installation, vorher 755 = für alle lesbar)
  if (process.platform !== 'win32') { try { fs.chmodSync(data, 0o750); } catch {} }
  return op;
}

// Abgebrochene System-Importe (data.import-<zeit>) wegräumen. Nur vor dem Start der App aufrufen, dann läuft sicher keiner (1.12.3)
function sweepImports(log = console.log) {
  const base = path.basename(dataDir()) + '.import-';
  try {
    for (const n of fs.readdirSync(parentDir())) {
      if (!n.startsWith(base) || !/^\d{13}$/.test(n.slice(base.length))) continue;
      fs.rmSync(path.join(parentDir(), n), { recursive: true, force: true });
      log('[CraftDock] Rest eines abgebrochenen System-Imports gelöscht: ' + n);
    }
  } catch {}
}

// Alte Stände (data.reset-*, data.before-import-*, data.undone-*) auflisten
async function oldStates() {
  const base = path.basename(dataDir());
  const out = [];
  for (const e of await fsp.readdir(parentDir()).catch(() => [])) {
    const m = e.match(new RegExp(`^${base.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\.(reset|before-import|undone)-(.+)$`));
    if (m) out.push({ name: e, path: path.join(parentDir(), e), type: m[1], stamp: m[2] });
  }
  return out;
}

module.exports = { schedule, applyPending, sweepImports, oldStates, dataDir, markerFile };
