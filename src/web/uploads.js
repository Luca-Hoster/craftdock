'use strict';
// Zwischenlager für große Uploads (Server-Import aus ZIP/JAR): Cloudflare lässt nur ~100 MB pro Anfrage durch,
// darum kommt die Datei in Stücken. Erst wenn sie vollständig ist, holt sich der Import sie mit take() ab – danach
// ist sie wieder weg. Pro Konto höchstens 2 Uploads gleichzeitig, Reste nach 6 h gelöscht (kein Datengrab).
// Aus CraftDock Cloud übernommen (1.5.1), ohne Kontingente.
const express = require('express');
const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const { pipeline } = require('stream/promises');
const { Transform } = require('stream');
const P = require('../core/paths');
const auth = require('../core/auth');
const { HttpError } = require('../core/util');
const { A } = require('./mw');

const DIR = path.join(P.tmp, 'uploads');
const MAX_AGE = 6 * 3600e3;
const HARD_MAX = 100 * 1024 ** 3; // 100 GB
const RESERVE = 2 * 1024 ** 3;    // so viel muss auf der Festplatte danach noch frei sein
const file = (uid, id, ext) => path.join(DIR, `${uid}-${id}.${ext}`);

// Passt die Datei noch auf die Festplatte, ohne sie vollzumachen?
async function assertDiskFree(bytes) {
  const st = await fsp.statfs(DIR).catch(() => null);
  if (st && st.bavail * st.bsize - bytes < RESERVE) throw new HttpError(507, 'Nicht genug Speicherplatz für diese Datei');
}

async function sweep() {
  for (const n of await fsp.readdir(DIR).catch(() => [])) {
    const st = await fsp.stat(path.join(DIR, n)).catch(() => null);
    if (st && Date.now() - st.mtimeMs > MAX_AGE) await fsp.rm(path.join(DIR, n), { force: true }).catch(() => {});
  }
}

const router = express.Router();
router.put('/:id', A(async (req) => {
  // Das Zwischenlager braucht nur, wer Server importieren darf
  if (!auth.has(req.user, 'servers.create')) throw new HttpError(403, 'Dafür brauchst du das Recht „Server erstellen"');
  const id = String(req.params.id);
  const offset = Number(req.query.offset), total = Number(req.query.total);
  if (!/^[a-z0-9]{8,40}$/.test(id)) throw new HttpError(400, 'Ungültige Upload-Kennung');
  if (!Number.isSafeInteger(offset) || !Number.isSafeInteger(total) || offset < 0 || offset > total) throw new HttpError(400, 'Ungültiger Abschnitt');
  const part = file(req.user.id, id, 'part');
  if (offset === 0) {
    if (total > HARD_MAX) throw new HttpError(507, 'Die Datei ist zu groß (höchstens 100 GB)');
    await fsp.mkdir(DIR, { recursive: true });
    await assertDiskFree(total);
    await sweep();
    // Auch fertige, noch nicht importierte Uploads zählen – sonst ließe sich die Platte damit füllen
    const mine = (await fsp.readdir(DIR)).filter((n) => n.startsWith(req.user.id + '-') && (n.endsWith('.part') || n.endsWith('.ready')));
    if (mine.length >= 2) throw new HttpError(429, 'Es laufen schon zwei Uploads – bitte warten, bis einer fertig ist');
    await fsp.writeFile(part, '');
  } else {
    const st = await fsp.stat(part).catch(() => null);
    if (!st) throw new HttpError(409, 'Upload nicht mehr vorhanden – bitte noch einmal hochladen');
    if (offset > st.size) throw new HttpError(409, 'Ein Stück fehlt – bitte noch einmal hochladen');
    if (offset < st.size) await fsp.truncate(part, offset);
  }
  let n = offset;
  const guard = new Transform({ transform(c, _e, cb) { n += c.length; cb(n > total ? new HttpError(400, 'Mehr Daten als angekündigt') : null, c); } });
  try { await pipeline(req, guard, fs.createWriteStream(part, { flags: 'a' })); }
  catch (e) { await fsp.rm(part, { force: true }).catch(() => {}); throw e; }
  const size = (await fsp.stat(part)).size;
  if (size < total) return { ok: true, received: size };
  await fsp.rename(part, file(req.user.id, id, 'ready'));
  return { ok: true, received: size, done: true };
}));
router.delete('/:id', A(async (req) => {
  const id = String(req.params.id);
  if (!/^[a-z0-9]{8,40}$/.test(id)) throw new HttpError(400, 'Ungültige Upload-Kennung');
  for (const ext of ['part', 'ready']) await fsp.rm(file(req.user.id, id, ext), { force: true });
  return { ok: true };
}));

// Fertige Datei abholen: { path, size, done() } – oder Fehler, wenn sie nicht (mehr) da ist
async function take(user, id) {
  if (!/^[a-z0-9]{8,40}$/.test(String(id))) throw new HttpError(400, 'Ungültige Upload-Kennung');
  const f = file(user.id, id, 'ready');
  const st = await fsp.stat(f).catch(() => null);
  if (!st) throw new HttpError(409, 'Die hochgeladene Datei ist nicht mehr vorhanden – bitte noch einmal hochladen');
  return { path: f, size: st.size, done: () => fsp.rm(f, { force: true }).catch(() => {}) };
}

function start() { sweep(); setInterval(sweep, 3600e3).unref(); }

module.exports = { router, take, start };
