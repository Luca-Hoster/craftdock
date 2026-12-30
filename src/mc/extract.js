'use strict';
// Archive im Dateimanager entpacken – in Stücken (Streaming) statt alles auf einmal in den Arbeitsspeicher
// zu laden. Dadurch gehen auch große ZIPs (bis zur eingestellten Grenze, 2–10 GB pro Server) ohne viel RAM.
// Läuft im Hintergrund mit Fortschrittsleiste; am Ende kommt ein Server-Ereignis "extract".
const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const zlib = require('zlib');
const { pipeline } = require('stream/promises');
const { Transform } = require('stream');
const yauzl = require('yauzl');
const { safeJoin, HttpError } = require('../core/util');

const MIN_GB = 2, MAX_GB = 10, DEFAULT_GB = 10;
const GB = 1024 ** 3;
const running = new Set();

const limitGB = (cfg) => Math.max(MIN_GB, Math.min(MAX_GB, Math.round(Number(cfg.extractMaxGB) || DEFAULT_GB)));
const fmt = (b) => (b >= GB ? (b / GB).toFixed(1).replace('.', ',') + ' GB' : Math.max(1, Math.round(b / 1048576)) + ' MB');
const kindOf = (f) => (/\.(zip|mrpack|jar)$/i.test(f) ? 'zip' : /\.(tar\.gz|tgz|tar)$/i.test(f) ? 'tar' : /\.gz$/i.test(f) ? 'gz' : null);

// ---------- ZIP (yauzl: liest nur das Inhaltsverzeichnis, entpackt Datei für Datei) ----------
function openZip(file) {
  return new Promise((resolve, reject) => yauzl.open(file, { lazyEntries: true, autoClose: false, validateEntrySizes: true }, (e, z) => (e ? reject(e) : resolve(z))));
}
function zipEntries(zip) {
  return new Promise((resolve, reject) => {
    const list = [];
    zip.on('entry', (e) => { list.push(e); zip.readEntry(); });
    zip.on('end', () => resolve(list));
    zip.on('error', reject);
    zip.readEntry();
  });
}
const entryStream = (zip, e) => new Promise((resolve, reject) => zip.openReadStream(e, (err, s) => (err ? reject(err) : resolve(s))));

// Zählt Bytes für die Fortschrittsanzeige und bricht ab, wenn die Grenze überschritten wird
function counter(onBytes) {
  return new Transform({ transform(chunk, _e, cb) { try { onBytes(chunk.length); cb(null, chunk); } catch (err) { cb(err); } } });
}

async function freeBytes(dir) {
  try { const s = await fsp.statfs(dir); return s.bavail * s.bsize; } catch { return Infinity; }
}

// Prüft das Archiv vorab (Größe, Platz, Pfade). Wirft verständliche Fehler. Für ZIP schnell (nur Verzeichnis).
async function check(inst, abs, dest) {
  const kind = kindOf(abs);
  if (!kind) throw new HttpError(400, 'Nicht unterstütztes Archiv (ZIP, JAR, MRPACK, TAR, TAR.GZ, GZ)');
  if (running.has(inst.id)) throw new HttpError(409, 'Auf diesem Server wird gerade schon ein Archiv entpackt – bitte warten');
  const limit = limitGB(inst.cfg) * GB;
  let total = null, count = null, entries = null, zip = null;
  if (kind === 'zip') {
    try { zip = await openZip(abs); } catch (e) { throw new HttpError(400, 'ZIP-Datei ist beschädigt oder unvollständig: ' + e.message); }
    try { entries = await zipEntries(zip); } catch (e) {
      try { zip.close(); } catch {}
      if (/relative path|absolute path|invalid characters/i.test(e.message)) throw new HttpError(400, 'Das Archiv enthält unsichere Pfade (z. B. „../“) und wird aus Sicherheitsgründen nicht entpackt.');
      throw new HttpError(400, 'ZIP-Datei ist beschädigt oder unvollständig: ' + e.message);
    }
    total = entries.reduce((a, e) => a + (e.uncompressedSize || 0), 0);
    count = entries.filter((e) => !e.fileName.endsWith('/')).length;
    for (const e of entries) safeJoin(dest, e.fileName); // Schutz vor Pfaden wie ../../etc
  } else if (kind === 'gz') {
    total = null; // unbekannt – wird beim Schreiben geprüft
  }
  if (total != null && total > limit) {
    if (zip) zip.close();
    throw new HttpError(413, `Das Archiv ist entpackt ${fmt(total)} groß – erlaubt sind höchstens ${limitGB(inst.cfg)} GB. Die Grenze lässt sich unter Einstellungen → Dateien auf bis zu ${MAX_GB} GB erhöhen.`);
  }
  const free = await freeBytes(dest);
  if (total != null && total + 512 * 1048576 > free) {
    if (zip) zip.close();
    throw new HttpError(507, `Nicht genug Speicherplatz: benötigt ${fmt(total)}, frei sind ${fmt(free)}.`);
  }
  return { kind, total, count, entries, zip, limit };
}

// Für den Server-Import: Archiv prüfen, bevor etwas angelegt wird. Liest nur das Inhaltsverzeichnis, geht also auch über 2 GB (1.12.3)
async function openChecked(abs) {
  let zip, entries;
  try { zip = await openZip(abs); entries = await zipEntries(zip); } catch (e) {
    try { zip.close(); } catch {}
    throw new HttpError(400, 'ZIP-Datei ist beschädigt oder unvollständig: ' + e.message);
  }
  const total = entries.reduce((a, e) => a + (e.uncompressedSize || 0), 0);
  const free = await freeBytes(require('../core/paths').servers);
  if (total + 512 * 1048576 > free) { zip.close(); throw new HttpError(507, `Nicht genug Speicherplatz: benötigt ${fmt(total)}, frei sind ${fmt(free)}.`); }
  return { zip, entries };
}
async function unzipTo({ zip, entries }, dest) {
  for (const e of entries) {
    const target = safeJoin(dest, e.fileName);
    if (e.fileName.endsWith('/')) { await fsp.mkdir(target, { recursive: true }); continue; }
    await fsp.mkdir(path.dirname(target), { recursive: true });
    await pipeline(await entryStream(zip, e), fs.createWriteStream(target));
  }
}

// Startet das Entpacken im Hintergrund (nach erfolgreicher Prüfung)
function start(inst, abs, dest, info, { setTask, by }) {
  running.add(inst.id);
  const name = path.basename(abs);
  let done = 0, lastEmit = 0;
  const progress = (label, force = false) => {
    const now = Date.now();
    if (!force && now - lastEmit < 500) return;
    lastEmit = now;
    const pct = info.total ? Math.min(100, Math.round((done / info.total) * 100)) : null;
    setTask(inst, { type: 'extract', label: `Entpacke ${name}`, progress: pct, detail: label || (info.total ? `${fmt(done)} / ${fmt(info.total)}` : `${fmt(done)} entpackt`) });
  };
  const add = (n) => {
    done += n;
    if (done > info.limit) throw new Error(`Grenze von ${limitGB(inst.cfg)} GB überschritten – Entpacken abgebrochen`);
    progress();
  };
  (async () => {
    let files = 0;
    try {
      progress('Starte …', true);
      if (info.kind === 'zip') {
        for (const e of info.entries) {
          const target = safeJoin(dest, e.fileName);
          if (e.fileName.endsWith('/')) { await fsp.mkdir(target, { recursive: true }); continue; }
          await fsp.mkdir(path.dirname(target), { recursive: true });
          await pipeline(await entryStream(info.zip, e), counter(add), fs.createWriteStream(target));
          files++;
        }
      } else if (info.kind === 'tar') {
        // Gesamtgröße vorab ermitteln (Grenze + Platz), dann entpacken; Fortschritt über gelesene Archiv-Bytes
        progress('Prüfe Archiv …', true);
        const tarball = require('../core/tarball');
        const m = await tarball.measure(abs), total = m.total;
        files = m.files;
        if (total > info.limit) throw new Error(`Das Archiv ist entpackt ${fmt(total)} groß – erlaubt sind höchstens ${limitGB(inst.cfg)} GB (Einstellungen → Dateien)`);
        const free = await freeBytes(dest);
        if (total + 512 * 1048576 > free) throw new Error(`Nicht genug Speicherplatz: benötigt ${fmt(total)}, frei sind ${fmt(free)}`);
        const size = (await fsp.stat(abs)).size;
        info.total = size; // Fortschritt = Anteil des gelesenen Archivs
        await tarball.unpack(abs, dest, { onBytes: (n) => { done += n; progress(`${Math.round((done / size) * 100)} % gelesen`); } });
      } else {
        const out = abs.replace(/\.gz$/i, '');
        try {
          await pipeline(fs.createReadStream(abs), zlib.createGunzip(), counter(add), fs.createWriteStream(out));
        } catch (e) { await fsp.rm(out, { force: true }).catch(() => {}); throw e; }
        files = 1;
      }
      inst.panel(`Archiv ${name} entpackt ✓ (${files} Datei(en), ${fmt(done)})`);
      inst.event('extract', { file: name, ok: true, files, size: done, by });
    } catch (e) {
      inst.panel(`Entpacken von ${name} fehlgeschlagen: ${e.message}`);
      inst.event('extract', { file: name, ok: false, error: e.message, by });
    } finally {
      if (info.zip) try { info.zip.close(); } catch {}
      running.delete(inst.id);
      setTask(inst, null);
    }
  })();
}

module.exports = { check, start, openChecked, unzipTo, limitGB, MIN_GB, MAX_GB, DEFAULT_GB };
