'use strict';
// Alle Pfade liegen innerhalb des Projektordners (bzw. CRAFTDOCK_DATA).
// Dadurch lässt sich CraftDock rückstandslos entfernen: Ordner löschen, fertig.
const path = require('path');
const fs = require('fs');

const ROOT = path.resolve(__dirname, '..', '..');
const DATA = path.resolve(process.env.CRAFTDOCK_DATA || path.join(ROOT, 'data'));

const P = {
  root: ROOT,
  web: path.join(ROOT, 'web'),
  data: DATA,
  db: path.join(DATA, 'db.json'),
  servers: path.join(DATA, 'servers'),
  backups: path.join(DATA, 'backups'),
  java: path.join(DATA, 'java'),
  cache: path.join(DATA, 'cache'),
  jars: path.join(DATA, 'cache', 'jars'),
  metrics: path.join(DATA, 'metrics'),
  tmp: path.join(DATA, 'tmp'),
  logs: path.join(DATA, 'logs'),
};

for (const k of ['data', 'servers', 'backups', 'java', 'cache', 'jars', 'metrics', 'tmp', 'logs']) {
  fs.mkdirSync(P[k], { recursive: true });
}

P.server = (id) => path.join(P.servers, id);
P.serverBackups = (id) => path.join(P.backups, id);

module.exports = P;
