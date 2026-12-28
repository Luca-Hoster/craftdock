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

let data;
try {
  data = JSON.parse(fs.readFileSync(P.db, 'utf8'));
} catch {
  data = {};
}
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
function flush() {
  timer = null;
  if (frozen) return;
  const tmp = P.db + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(data, null, 1));
  fs.renameSync(tmp, P.db);
}
function save(immediate = false) {
  if (immediate) {
    if (timer) clearTimeout(timer);
    return flush();
  }
  if (!timer) timer = setTimeout(flush, 250);
}

// freeze(): nach Reset/Import darf der alte Stand nicht mehr zurückgeschrieben werden
module.exports = { data, save, flushNow: () => { if (timer) { clearTimeout(timer); flush(); } }, freeze: () => { if (timer) clearTimeout(timer); timer = null; frozen = true; } };
