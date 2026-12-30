'use strict';
// Kleiner JSON-Dokumentenspeicher mit atomaren, gebündelten Schreibvorgängen.
// Keine nativen Abhängigkeiten -> läuft überall, wo Node läuft.
const fs = require('fs');
const P = require('./paths');

const DEFAULTS = {
  version: 1,
  settings: {
    panelName: 'CraftDock',
    setupDone: false,
    publicUrl: '',
    timezone: '', // leer = wie das Betriebssystem
    versionRefreshMinutes: 30,
    autoPrefetch: true,
    webhooks: [],
    defaultBindIp: '',
    safetyBackups: true,
  },
  users: [],
  sessions: [],
  invites: [],
  servers: [],
  schedules: [],
  audit: [],
  notifications: [],
  knownVersions: {},
  players: {},
};

// Nur wenn es die Datei wirklich nicht gibt, ist es eine neue Installation. Ist sie da, aber unlesbar, startet das Panel
// NICHT: sonst käme der Einrichtungsassistent, ein Fremder könnte Besitzer werden und die Datei wäre überschrieben (1.12.3)
const BROKEN = 78; // Exit-Code, den der Supervisor (index.js) kennt
const BAK = P.db + '.bak'; // Stand vom letzten gelungenen Start
function broken(e) {
  console.error(`
[CraftDock] Die Datenbank ist beschädigt oder nicht lesbar: ${P.db}
            ${e.message}
            Es wurde nichts verändert, Server und Welten sind noch da.${fs.existsSync(BAK) ? `
            Der Stand vom letzten gelungenen Start liegt in ${BAK} – beschädigte Datei wegkopieren, diese als db.json einsetzen, CraftDock neu starten.` : ''}
[CraftDock] The database is damaged or unreadable. Nothing was changed, servers and worlds are still there.${fs.existsSync(BAK) ? `
            The state of the last successful start is in ${BAK} – move the damaged file away, put this one in its place as db.json, restart CraftDock.` : ''}
`);
  process.exit(BROKEN);
}
let data, raw = null;
try { raw = fs.readFileSync(P.db, 'utf8'); } catch (e) { if (e.code !== 'ENOENT') broken(e); }
if (raw === null) data = {};
else {
  try {
    data = JSON.parse(raw);
    if (!data || typeof data !== 'object' || !Array.isArray(data.users) || !data.settings) throw new Error('Inhalt unvollständig / content incomplete');
  } catch (e) { broken(e); }
  try { fs.copyFileSync(P.db, BAK + '.tmp'); fs.chmodSync(BAK + '.tmp', 0o600); fs.renameSync(BAK + '.tmp', BAK); } catch {}
}
raw = null;
for (const [k, v] of Object.entries(DEFAULTS)) {
  if (data[k] === undefined) data[k] = structuredClone(v);
}
for (const [k, v] of Object.entries(DEFAULTS.settings)) {
  if (data.settings[k] === undefined) data.settings[k] = structuredClone(v);
}
// Name ist fest „CraftDock“ (Besitzer-Wunsch, 1.6.0) – auch ältere, umbenannte Installationen heißen wieder so
data.settings.panelName = 'CraftDock';

let timer = null;
let frozen = false;
let failed = false;
// Erst vollständig auf die Platte (fsync), dann umbenennen: nach einem Stromausfall gibt es den alten oder den neuen Stand, nie einen halben
function write() {
  const tmp = P.db + '.tmp';
  let fd = null;
  try {
    fd = fs.openSync(tmp, 'w');
    fs.writeFileSync(fd, JSON.stringify(data, null, 1));
    fs.fsyncSync(fd);
    fs.closeSync(fd); fd = null;
    fs.renameSync(tmp, P.db);
  } catch (e) {
    if (fd !== null) try { fs.closeSync(fd); } catch {}
    try { fs.rmSync(tmp, { force: true }); } catch {}
    throw e;
  }
}
// Klappt das Schreiben nicht (z. B. Platte voll), bleibt der Auftrag stehen und wird alle 5 Sekunden wiederholt
function flush() {
  timer = null;
  if (frozen) return;
  try { write(); if (failed) console.log('[Datenbank] Speichern klappt wieder'); failed = false; } catch (e) {
    if (!failed) console.error('[Datenbank] Speichern fehlgeschlagen, neuer Versuch alle 5 Sekunden:', e.message);
    failed = true;
    timer = setTimeout(quiet, 5000);
    throw e;
  }
}
const quiet = () => { try { flush(); } catch {} };
function save(immediate = false) {
  if (immediate) {
    if (timer) clearTimeout(timer);
    return flush();
  }
  if (!timer) timer = setTimeout(quiet, 250);
}

// freeze(): nach Reset/Import darf der alte Stand nicht mehr zurückgeschrieben werden
module.exports = { data, save, pending: () => !!timer, flushNow: () => { if (timer) { clearTimeout(timer); flush(); } }, freeze: () => { if (timer) clearTimeout(timer); timer = null; frozen = true; } };
