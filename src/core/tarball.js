'use strict';
// Einzige Stelle, die mit dem Paket „tar“ spricht (1.12.3). Ab tar 8 liefert es keine Node.js-Streams mehr und nimmt auch
// keine an: pack() gibt deshalb einen Node.js-Stream zurück, unpack() liest aus einer Datei oder einem Stream.
// unpack() entpackt grundsätzlich nur normale Dateien und Ordner (tarPlainOnly), außer links: true (nur für offizielle Java-Pakete).
const fs = require('fs');
const { Readable } = require('stream');
const tar = require('tar');
const { tarPlainOnly } = require('./util');

const pack = (opts, files) => Readable.fromWeb(tar.create(opts, files));
const packFile = (file, opts, files) => tar.create({ ...opts, file }, files);

// onBytes(n): Fortschritt über gelesene Archiv-Bytes. Darf werfen, dann bricht das Entpacken ab
async function* counted(src, onBytes) { for await (const c of src) { onBytes(c.length); yield c; } }
function unpack(source, cwd, { onBytes, links = false } = {}) {
  const src = typeof source === 'string' ? fs.createReadStream(source) : source;
  return tar.extract({ input: onBytes ? counted(src, onBytes) : src, cwd, jobs: 8, ...(links ? {} : { filter: tarPlainOnly }) });
}
// Summe und Anzahl der Dateien, ohne zu entpacken
async function measure(file) {
  let total = 0, files = 0;
  await tar.list({ file, filter: tarPlainOnly, onEntry: (e) => { total += e.size || 0; files++; } });
  return { total, files };
}
module.exports = { pack, packFile, unpack, measure };
