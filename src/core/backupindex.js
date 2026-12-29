'use strict';
// Liste der Backups eines Servers (backups/<id>/index.json). Ändern immer nur über edit(): eine Änderung nach der anderen –
// sonst überschreibt z. B. das automatische Aufräumen ein gerade gesetztes Schloss oder ein neues Backup.
const fsp = require('fs/promises');
const path = require('path');
const P = require('./paths');

const file = (sid) => path.join(P.backups, sid, 'index.json');
const queues = new Map();

async function read(sid) {
  try { return JSON.parse(await fsp.readFile(file(sid), 'utf8')); } catch { return []; }
}
// Erst daneben schreiben, dann umbenennen: nie eine halbe Liste, auch bei Stromausfall
async function write(sid, list) {
  const f = file(sid), tmp = f + '.tmp';
  await fsp.mkdir(path.dirname(f), { recursive: true });
  await fsp.writeFile(tmp, JSON.stringify(list, null, 1));
  for (let i = 0; ; i++) {
    try { return await fsp.rename(tmp, f); } catch (e) {
      // Windows: liest gerade jemand die Datei, klappt es einen Moment später
      if (i >= 20 || !['EPERM', 'EBUSY', 'EACCES'].includes(e.code)) throw e;
      await new Promise((r) => setTimeout(r, 25));
    }
  }
}
// fn(list) bekommt die aktuelle Liste und liefert die neue – oder nichts, wenn sich nichts ändert
function edit(sid, fn) {
  const job = (queues.get(sid) || Promise.resolve()).then(async () => {
    const next = await fn(await read(sid));
    if (next) await write(sid, next);
  });
  const tail = job.catch(() => {});
  queues.set(sid, tail);
  tail.then(() => { if (queues.get(sid) === tail) queues.delete(sid); });
  return job;
}
module.exports = { read, edit };
