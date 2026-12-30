'use strict';
// Liste der Backups eines Servers (backups/<id>/index.json). Ändern immer nur über edit(): eine Änderung nach der anderen –
// sonst überschreibt z. B. das automatische Aufräumen ein gerade gesetztes Schloss oder ein neues Backup.
// Fehlt die Liste oder ist sie beschädigt, wird sie aus den vorhandenen Dateien neu aufgebaut (1.12.3): Sonst wären alle
// Backups unsichtbar, das nächste Backup schriebe eine Liste nur mit sich selbst, und das Aufräumen löschte den Rest.
const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const zlib = require('zlib');
const { pipeline } = require('stream/promises');
const { Writable } = require('stream');
const P = require('./paths');

const file = (sid) => path.join(P.backups, sid, 'index.json');
const queues = new Map();

// { list } oder { missing: 'ENOENT' | 'broken' }. Andere Lesefehler (Rechte, Platte) werden geworfen: dann nichts anfassen
async function load(sid) {
  let raw;
  try { raw = await fsp.readFile(file(sid), 'utf8'); } catch (e) { if (e.code === 'ENOENT') return { missing: 'ENOENT' }; throw e; }
  try { const list = JSON.parse(raw); if (Array.isArray(list)) return { list }; } catch {}
  return { missing: 'broken' };
}
// Dateien, die gerade gepackt werden, gehören nicht in die Liste
const packing = (sid) => { const j = require('../mc/backups').running.get(sid); return j ? path.basename(j.file) : null; };
async function scan(sid) {
  const dir = path.join(P.backups, sid), out = [], busy = packing(sid);
  for (const f of await fsp.readdir(dir).catch(() => [])) {
    if (!f.endsWith('.tar.gz') || f === busy) continue;
    const st = await fsp.stat(path.join(dir, f)).catch(() => null);
    if (st && st.isFile()) out.push({ id: f.slice(0, -7), file: f, size: st.size, created: Math.round(st.mtimeMs), note: '', found: true, auto: false, by: null, locked: false });
  }
  return out.sort((a, b) => b.created - a.created);
}
// Abgebrochen gepackte Datei? Nur ein vorzeitiges Ende zählt, alles andere bleibt im Zweifel stehen
async function truncated(p) {
  try { await pipeline(fs.createReadStream(p), zlib.createGunzip(), new Writable({ write(_c, _e, cb) { cb(); } })); return false; } catch (e) { return e.code === 'Z_BUF_ERROR'; }
}
async function rebuild(sid, why) {
  const list = [];
  for (const b of await scan(sid)) if (!(await truncated(path.join(P.backups, sid, b.file)))) list.push(b);
  if (why === 'broken') await fsp.rename(file(sid), file(sid) + '.broken-' + Date.now()).catch(() => {});
  if (list.length) console.log(`[Backup] Liste von ${sid} neu aufgebaut: ${list.length} Backup(s) wiedergefunden`);
  return list;
}

async function read(sid) {
  try { const r = await load(sid); return r.list || (await scan(sid)); } catch { return []; }
}
// Erst daneben schreiben, dann umbenennen: nie eine halbe Liste, auch bei Stromausfall
async function write(sid, list) {
  const f = file(sid), tmp = f + '.tmp';
  await fsp.mkdir(path.dirname(f), { recursive: true });
  const fh = await fsp.open(tmp, 'w');
  try { await fh.writeFile(JSON.stringify(list, null, 1)); await fh.sync(); } finally { await fh.close(); }
  for (let i = 0; ; i++) {
    try { return await fsp.rename(tmp, f); } catch (e) {
      // Windows: liest gerade jemand die Datei, klappt es einen Moment später
      if (i >= 20 || !['EPERM', 'EBUSY', 'EACCES'].includes(e.code)) throw e;
      await new Promise((r) => setTimeout(r, 25));
    }
  }
}
function queue(sid, fn) {
  const job = (queues.get(sid) || Promise.resolve()).then(fn);
  const tail = job.catch(() => {});
  queues.set(sid, tail);
  tail.then(() => { if (queues.get(sid) === tail) queues.delete(sid); });
  return job;
}
// fn(list) bekommt die aktuelle Liste und liefert die neue – oder nichts, wenn sich nichts ändert
const edit = (sid, fn) => queue(sid, async () => {
  const r = await load(sid);
  const list = r.list || (await rebuild(sid, r.missing));
  const next = (await fn(list)) || (r.missing && list.length ? list : null);
  if (next) await write(sid, next);
});
// Sorgt dafür, dass es eine lesbare Liste gibt. false = es gibt keine Liste und auch keine Backup-Dateien
const ensure = (sid) => queue(sid, async () => {
  const r = await load(sid);
  if (r.list) return true;
  if (!(await scan(sid)).length) return false;
  await write(sid, await rebuild(sid, r.missing));
  return true;
});
module.exports = { read, edit, ensure };
