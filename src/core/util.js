'use strict';
const crypto = require('crypto');
const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const net = require('net');
const { pipeline } = require('stream/promises');
const { Readable, Transform } = require('stream');
const P = require('./paths');

const UA = 'CraftDock/1.0 (self-hosted minecraft panel)';

const id = (n = 8) => crypto.randomBytes(n).toString('hex');
const token = (n = 32) => crypto.randomBytes(n).toString('base64url');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- HTTP mit Speicher- und Datei-Cache ----------
const memCache = new Map();
async function fetchJson(url, { ttl = 10 * 60e3, headers = {}, text = false } = {}) {
  const hit = memCache.get(url);
  if (hit && Date.now() - hit.t < ttl) return hit.v;
  let res;
  try {
    try { res = await fetch(url, { headers: { 'User-Agent': UA, ...headers }, signal: AbortSignal.timeout(20000) }); } catch (e) { throw netError(e, url); }
    if (!res.ok) throw new Error(`HTTP ${res.status} bei ${url}`);
    const v = text ? await res.text() : await res.json();
    memCache.delete(url); memCache.set(url, { t: Date.now(), v });
    if (memCache.size > 300) memCache.delete(memCache.keys().next().value); // die am längsten nicht erneuerte Antwort (1.11.0)
    diskCacheWrite(url, v);
    return v;
  } catch (e) {
    // Offline-Fallback: letzte bekannte Antwort verwenden
    if (hit) return hit.v;
    const disk = diskCacheRead(url);
    if (disk !== undefined) return disk;
    throw e;
  }
}
// Aus „fetch failed“ eine verständliche Meldung machen (1.12.3)
function netError(e, url) {
  let host = ''; try { host = new URL(url).hostname; } catch {}
  return Object.assign(new Error(`Keine Verbindung zu ${host} – bitte die Internetverbindung des Servers prüfen`), { offline: true, status: 503, cause: e });
}
function cacheFile(url) {
  return path.join(P.cache, 'http-' + crypto.createHash('sha1').update(url).digest('hex') + '.json');
}
function diskCacheWrite(url, v) {
  fs.writeFile(cacheFile(url), JSON.stringify(v), () => {});
}
function diskCacheRead(url) {
  try { return JSON.parse(fs.readFileSync(cacheFile(url), 'utf8')); } catch { return undefined; }
}

// Datei herunterladen, mit Fortschritt und optionaler Prüfsumme
async function download(url, dest, { onProgress, sha256, sha1, sha512, headers = {}, maxBytes = 0 } = {}) {
  await fsp.mkdir(path.dirname(dest), { recursive: true });
  let res;
  try { res = await fetch(url, { headers: { 'User-Agent': UA, ...headers }, redirect: 'follow' }); } catch (e) { throw netError(e, url); }
  if (!res.ok) throw new Error(`Download fehlgeschlagen (HTTP ${res.status}): ${url}`);
  const total = Number(res.headers.get('content-length')) || 0;
  let done = 0;
  let last = 0;
  const algo = sha256 ? 'sha256' : sha512 ? 'sha512' : sha1 ? 'sha1' : null;
  const hash = algo ? crypto.createHash(algo) : null;
  const tmp = `${dest}.${id(4)}.part`; // eigener Name: zwei gleichzeitige Downloads stören sich nicht (1.10.0)
  const counter = new Transform({
    transform(chunk, _e, cb) {
      done += chunk.length;
      if (maxBytes && done > maxBytes) return cb(new Error(`Download zu groß: ${url}`));
      if (hash) hash.update(chunk);
      const now = Date.now();
      if (onProgress && now - last > 150) { last = now; onProgress(done, total); }
      cb(null, chunk);
    },
  });
  try { await pipeline(Readable.fromWeb(res.body), counter, fs.createWriteStream(tmp)); } catch (e) { await fsp.rm(tmp, { force: true }).catch(() => {}); throw e; }
  if (onProgress) onProgress(done, total || done);
  if (hash) {
    const got = hash.digest('hex');
    const want = (sha256 || sha512 || sha1).toLowerCase();
    if (got !== want) {
      await fsp.rm(tmp, { force: true });
      throw new Error(`Prüfsumme stimmt nicht für ${path.basename(dest)}`);
    }
  }
  await fsp.rename(tmp, dest);
  return dest;
}

// Datei ersetzen, ohne sie je halb zu überschreiben (Platte voll, Stromausfall): daneben schreiben, dann umbenennen (1.12.3)
async function writeAtomic(file, text) {
  let real = file, mode;
  try { real = await fsp.realpath(file); mode = (await fsp.stat(real)).mode; } catch {}
  const tmp = `${real}.${id(4)}.part`; // Endung kennt das Aufräumen (leftovers.js)
  try {
    const fh = await fsp.open(tmp, 'w', mode);
    try { await fh.writeFile(text); await fh.sync(); } finally { await fh.close(); }
    for (let i = 0; ; i++) {
      try { return await fsp.rename(tmp, real); } catch (e) {
        // Windows: liest gerade jemand die Datei, klappt es einen Moment später
        if (i >= 20 || !['EPERM', 'EBUSY', 'EACCES'].includes(e.code)) throw e;
        await sleep(25);
      }
    }
  } catch (e) {
    await fsp.rm(tmp, { force: true }).catch(() => {});
    if (e.code === 'ENOSPC') throw Object.assign(new Error('Der Speicherplatz ist voll – nichts geändert, die bisherige Datei ist unversehrt'), { status: 507 });
    throw e;
  }
}

function hashFile(file, algo = 'sha1') {
  return new Promise((resolve, reject) => {
    const h = crypto.createHash(algo);
    fs.createReadStream(file).on('data', (d) => h.update(d)).on('end', () => resolve(h.digest('hex'))).on('error', reject);
  });
}

// ---------- Ports ----------
function portFree(port, host = '0.0.0.0', udp = false) {
  if (udp) {
    return new Promise((resolve) => {
      const s = require('dgram').createSocket('udp4');
      s.once('error', () => resolve(false));
      s.bind(port, host, () => s.close(() => resolve(true)));
    });
  }
  return new Promise((resolve) => {
    const s = net.createServer();
    s.once('error', () => resolve(false));
    s.listen(port, host, () => s.close(() => resolve(true)));
  });
}

// ---------- Größen ----------
async function dirSize(dir) {
  let total = 0;
  let stack = [dir];
  while (stack.length) {
    const d = stack.pop();
    let ents;
    try { ents = await fsp.readdir(d, { withFileTypes: true }); } catch { continue; }
    for (const e of ents) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) stack.push(p);
      else if (e.isFile()) { try { total += (await fsp.stat(p)).size; } catch {} }
    }
  }
  return total;
}

// Sicherer Pfad innerhalb eines Wurzelverzeichnisses
function safeJoin(root, rel = '') {
  const clean = String(rel).replace(/\\/g, '/').replace(/^\/+/, '');
  const full = path.resolve(root, clean);
  const r = path.resolve(root);
  const bad = () => Object.assign(new Error('Ungültiger Pfad'), { status: 400 });
  if (full !== r && !full.startsWith(r + path.sep)) throw bad();
  // Windows: keine Datenströme (datei::$DATA) oder verbotenen Zeichen (1.8.0)
  if (process.platform === 'win32' && /[:*?"<>|]/.test(clean)) throw bad();
  // Symlinks/Junctions dürfen nicht aus dem Ordner herausführen (1.8.0): echten Pfad des tiefsten vorhandenen Teils prüfen
  if (full !== r) {
    let realRoot;
    try { realRoot = fs.realpathSync.native(r); } catch { return full; }
    let p = full;
    while (p !== r && !fs.existsSync(p)) p = path.dirname(p);
    let real;
    try { real = fs.realpathSync.native(p); } catch { throw bad(); }
    const norm = (x) => (process.platform === 'win32' ? x.toLowerCase() : x);
    if (norm(real) !== norm(realRoot) && !norm(real).startsWith(norm(realRoot) + path.sep)) throw bad();
  }
  return full;
}

// Version, Build und Java-Version landen in Ordner- und Dateinamen. Deshalb nur harmlose Zeichen und nie „..“ (1.10.0)
const badInput = (msg) => Object.assign(new Error(msg), { status: 400 });
function cleanVersion(v, what = 'Version') {
  if (v === undefined || v === null || v === '') return v;
  if (typeof v !== 'string' && typeof v !== 'number') throw badInput(`Ungültige Angabe: ${what}`);
  if (!/^[A-Za-z0-9][\w.+ -]{0,79}$/.test(String(v)) || String(v).includes('..')) throw badInput(`Ungültige Angabe: ${what}`);
  return v;
}
function cleanJavaMajor(v) {
  if (!v) return null;
  const n = Number(v);
  if (!Number.isInteger(n) || n < 8 || n > 99) throw badInput('Ungültige Java-Version');
  return n;
}

// Filter für tar beim Entpacken fremder Archive (Dateimanager, Backups, Import): nur normale Dateien und Ordner – keine
// Hard-/Symlinks oder Gerätedateien, über die ein präpariertes Archiv aus dem Zielordner ausbrechen könnte.
const TAR_PLAIN = new Set(['File', 'OldFile', 'ContiguousFile', 'Directory']);
const tarPlainOnly = (_p, entry) => !entry || !entry.type || TAR_PLAIN.has(entry.type);

function cmpVersion(a, b) {
  const pa = String(a).split(/[.\-+]/).map((x) => (isNaN(x) ? x : Number(x)));
  const pb = String(b).split(/[.\-+]/).map((x) => (isNaN(x) ? x : Number(x)));
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const x = pa[i], y = pb[i];
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    if (x === y) continue;
    if (typeof x === 'number' && typeof y === 'number') return x - y;
    return String(x).localeCompare(String(y));
  }
  return 0;
}

class HttpError extends Error {
  constructor(status, msg) { super(msg); this.status = status; }
}

// Bind-IP (1.7.8): nur echte IP-Adressen oder leer. Browser füllen das Feld sonst gern mit dem
// Benutzernamen aus – „server-ip=Luca“ lässt neue Minecraft-Versionen beim Start abstürzen.
// Erlaubt: leer, IPv4/IPv6, „localhost“ und Rechnernamen mit Punkt (z. B. server.lan) – nur einzelne Wörter wie „Luca“ nicht.
const HOST_RE = /^(?=.{1,253}$)[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+$/;
const isBindIp = (v) => { const s = String(v == null ? '' : v).trim(); return s === '' || require('net').isIP(s) !== 0 || s.toLowerCase() === 'localhost' || HOST_RE.test(s); };
const cleanBindIp = (v) => { const s = String(v == null ? '' : v).trim(); return isBindIp(s) ? s : ''; };

// Java-Startoptionen (Sicherheitsprüfung 1.8.0): Optionen, mit denen sich fremder Code/Befehle starten lassen, sind
// für Nicht-Admins gesperrt (z. B. -XX:OnOutOfMemoryError=<Befehl>, -javaagent, @argfile).
const BAD_JVM = /^(-XX:(On\w+|Flags|VMOptionsFile|CompileCommandFile|\+?UnlockDiagnosticVMOptions)\b|-(javaagent|agentpath|agentlib|Xbootclasspath|cp$|classpath$|jar$|-class-path|-module-path|p$|-patch-module|-add-opens|-add-exports)|@)/i;
function checkJvmArgs(v) {
  const s = String(v == null ? '' : v);
  if (s.length > 2000) throw new HttpError(400, 'Java-Optionen sind zu lang');
  const bad = s.split(/\s+/).filter(Boolean).find((t) => BAD_JVM.test(t));
  if (bad) throw new HttpError(403, `Diese Java-Option ist aus Sicherheitsgründen nur für Admins erlaubt: ${bad.slice(0, 60)}`);
  return s;
}
module.exports = { cleanVersion, cleanJavaMajor, checkJvmArgs, isBindIp, cleanBindIp, UA, id, token, sleep, fetchJson, download, writeAtomic, hashFile, portFree, dirSize, safeJoin, tarPlainOnly, cmpVersion, HttpError };
