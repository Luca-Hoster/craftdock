'use strict';
// Verwaltet Java-Laufzeiten. Jede Minecraft-Version braucht eine bestimmte Java-Version
// (8, 16, 17, 21, 25, ...). CraftDock lädt die passende Eclipse-Temurin-JRE automatisch
// in data/java/<major>/ – nichts wird systemweit installiert.
const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const os = require('os');
const { execFile } = require('child_process');
const P = require('../core/paths');
const { download, fetchJson, cmpVersion } = require('../core/util');
const { base: api } = require('../core/apis');

const isWin = process.platform === 'win32';
const javaBin = isWin ? 'java.exe' : 'java';
const installing = new Map();

function adoptiumOs() { return isWin ? 'windows' : process.platform === 'darwin' ? 'mac' : 'linux'; }
function adoptiumArch() {
  const a = os.arch();
  return a === 'x64' ? 'x64' : a === 'arm64' ? 'aarch64' : a === 'arm' ? 'arm' : a;
}

async function findJavaIn(dir) {
  const stack = [dir];
  for (let depth = 0; stack.length && depth < 400; depth++) {
    const d = stack.shift();
    const cand = path.join(d, 'bin', javaBin);
    if (fs.existsSync(cand)) return cand;
    let ents = [];
    try { ents = await fsp.readdir(d, { withFileTypes: true }); } catch {}
    for (const e of ents) if (e.isDirectory() && !['legal', 'lib', 'conf', 'include'].includes(e.name)) stack.push(path.join(d, e.name));
  }
  return null;
}

function probeJava(bin) {
  return new Promise((resolve) => {
    execFile(bin, ['-version'], { timeout: 15000, windowsHide: true }, (err, stdout, stderr) => {
      if (err && !stderr) return resolve(null);
      const out = String(stderr || stdout);
      const m = out.match(/version "([^"]+)"/);
      if (!m) return resolve(null);
      let v = m[1];
      const major = v.startsWith('1.') ? Number(v.split('.')[1]) : Number(v.split(/[.+-]/)[0]);
      resolve({ version: v, major, vendor: (out.split('\n')[1] || '').trim() });
    });
  });
}

// Alle verfügbaren Laufzeiten (verwaltet + System)
let systemCache = null;
async function list() {
  const out = [];
  let dirs = [];
  try { dirs = await fsp.readdir(P.java); } catch {}
  for (const d of dirs) {
    if (!/^\d+$/.test(d)) continue;
    const bin = await findJavaIn(path.join(P.java, d));
    if (!bin) continue;
    const info = await probeJava(bin);
    if (info) out.push({ id: 'managed-' + d, managed: true, path: bin, ...info });
  }
  if (!systemCache) {
    systemCache = [];
    const cands = new Set();
    if (process.env.JAVA_HOME) cands.add(path.join(process.env.JAVA_HOME, 'bin', javaBin));
    cands.add('java');
    const roots = isWin
      ? ['C:\\Program Files\\Eclipse Adoptium', 'C:\\Program Files\\Java', 'C:\\Program Files\\Microsoft', 'C:\\Program Files\\Zulu']
      : ['/usr/lib/jvm', '/opt/java'];
    for (const r of roots) {
      try {
        for (const d of await fsp.readdir(r)) {
          const b = path.join(r, d, 'bin', javaBin);
          if (fs.existsSync(b)) cands.add(b);
        }
      } catch {}
    }
    for (const c of cands) {
      const info = await probeJava(c);
      if (info && !systemCache.some((x) => x.version === info.version)) systemCache.push({ id: 'system-' + systemCache.length, managed: false, path: c, ...info });
    }
  }
  return out.concat(systemCache).sort((a, b) => b.major - a.major);
}

// Welche Java-Version braucht eine Minecraft-Version? Direkt aus Mojangs Metadaten.
async function requiredMajor(mcVersion) {
  if (!mcVersion) return 21;
  try {
    const man = await fetchJson(api('mojang') + '/mc/game/version_manifest_v2.json', { ttl: 30 * 60e3 });
    const v = man.versions.find((x) => x.id === mcVersion);
    if (v) {
      const meta = await fetchJson(v.url, { ttl: 24 * 3600e3 });
      if (meta.javaVersion && meta.javaVersion.majorVersion) return meta.javaVersion.majorVersion;
    }
  } catch {}
  // Heuristik für Offline/unbekannte Versionen
  if (/^\d{2}\./.test(mcVersion)) return 25;
  if (cmpVersion(mcVersion, '1.20.5') >= 0) return 21;
  if (cmpVersion(mcVersion, '1.18') >= 0) return 17;
  if (cmpVersion(mcVersion, '1.17') >= 0) return 16;
  return 8;
}

// Welche Java-Versionen bietet Adoptium gerade an? (z. B. { releases: [8, 11, …, 25, 26], lts: 25, newest: 26 })
async function available() {
  try {
    const j = await fetchJson(api('adoptium') + '/info/available_releases', { ttl: 6 * 3600e3 });
    return { releases: j.available_releases || [], lts: j.most_recent_lts || null, newest: j.most_recent_feature_release || null };
  } catch {
    return { releases: [8, 11, 17, 21, 25], lts: 25, newest: 25 };
  }
}

// Lädt die geforderte Java-Version. Gibt es sie (noch) nicht, wird ab Java 17 automatisch die
// nächsthöhere verfügbare genommen – neuere Java-Versionen starten neuere Minecraft-Versionen
// problemlos. Unter 17 (z. B. alte Forge-Versionen mit Java 8) wird nie getauscht.
async function ensure(major, onLog = () => {}) {
  try {
    return await ensureExact(major, onLog);
  } catch (e) {
    if (major < 17) throw e;
    if (e.offline) {
      // Kein Internet heißt nicht, dass es die Version nicht gibt: höchstens etwas nehmen, das schon da ist (1.12.3)
      const have = (await list()).filter((j) => j.major > major).sort((a, b) => a.major - b.major)[0];
      if (!have) throw e;
      onLog(`Java ${major} lässt sich ohne Internet nicht laden – verwende das vorhandene Java ${have.major}.`);
      return have.path;
    }
    const alt = await substitute(major);
    if (!alt) throw e;
    onLog(`Java ${major} ist bei Adoptium (noch) nicht verfügbar – verwende Java ${alt.major} (abwärtskompatibel).`);
    return alt.path || ensureExact(alt.major, onLog);
  }
}
async function substitute(major) {
  // 1. bereits vorhandene, neuere Laufzeit (verwaltet oder System)
  const have = (await list()).filter((j) => j.major > major).sort((a, b) => a.major - b.major)[0];
  // 2. nächsthöhere bei Adoptium verfügbare Version
  const { releases } = await available();
  const next = releases.filter((m) => m > major).sort((a, b) => a - b)[0];
  if (have && (!next || have.major <= next)) return { major: have.major, path: have.path };
  return next ? { major: next } : have ? { major: have.major, path: have.path } : null;
}

async function ensureExact(major, onLog = () => {}) {
  major = require('../core/util').cleanJavaMajor(major); // wird zum Ordnernamen
  if (!major) throw new Error('Ungültige Java-Version');
  const dir = path.join(P.java, String(major));
  const existing = await findJavaIn(dir);
  if (existing) return existing;
  if (installing.has(major)) return installing.get(major);
  const job = (async () => {
    const osn = adoptiumOs(), arch = adoptiumArch();
    const ext = isWin ? 'zip' : 'tar.gz';
    const tmpFile = path.join(P.tmp, `java-${major}-${Date.now()}.${ext}`);
    let url = `${api('adoptium')}/binary/latest/${major}/ga/${osn}/${arch}/jre/hotspot/normal/eclipse`;
    onLog(`Lade Java ${major} (Eclipse Temurin) herunter …`);
    let pct = -1;
    const prog = (d, t) => {
      const p = t ? Math.floor((d / t) * 100) : 0;
      if (Math.floor(p / 10) !== Math.floor(pct / 10) || (p === 100 && pct !== 100)) { pct = p; onLog(`Java ${major}: ${p}% (${(d / 1048576).toFixed(0)} MB)`, { progress: p }); }
    };
    try {
      await download(url, tmpFile, { onProgress: prog });
    } catch (e) {
      if (e.offline) throw e;
      url = url.replace('/jre/', '/jdk/');
      onLog(`Keine JRE verfügbar, versuche JDK …`);
      await download(url, tmpFile, { onProgress: prog });
    }
    onLog(`Entpacke Java ${major} …`);
    const staging = dir + '.staging';
    await fsp.rm(staging, { recursive: true, force: true });
    await fsp.mkdir(staging, { recursive: true });
    if (isWin) {
      const AdmZip = require('adm-zip');
      new AdmZip(tmpFile).extractAllTo(staging, true);
    } else {
      await require('../core/tarball').unpack(tmpFile, staging, { links: true });
    }
    await fsp.rm(tmpFile, { force: true });
    await fsp.rm(dir, { recursive: true, force: true });
    await fsp.rename(staging, dir);
    const bin = await findJavaIn(dir);
    if (!bin) throw new Error(`Java ${major} konnte nicht gefunden werden`);
    if (!isWin) await fsp.chmod(bin, 0o755).catch(() => {});
    onLog(`Java ${major} bereit ✓`);
    return bin;
  })();
  installing.set(major, job);
  try { return await job; } finally { installing.delete(major); }
}

async function remove(major) {
  await fsp.rm(path.join(P.java, String(major)), { recursive: true, force: true });
}

// Benötigte Java-Version für eine Software + Version: Hersteller-Angabe (falls vorhanden)
// und Mojangs Angabe – die höhere gewinnt.
async function requiredFor(type, mcVersion) {
  const l = require('./loaders').byId[type];
  let fromLoader = null;
  if (l && l.java && mcVersion) { try { fromLoader = await l.java(mcVersion); } catch {} }
  if (l && l.proxy) return fromLoader || 21;
  const fromMojang = await requiredMajor(mcVersion);
  return Math.max(fromLoader || 0, fromMojang);
}

// Java für einen Server bestimmen: explizit gewählter Pfad oder verwaltete Version
async function resolveFor(server, onLog) {
  if (server.javaPath) return server.javaPath;
  const major = server.javaMajor || (await requiredFor(server.type, server.mcVersion));
  return ensure(major, onLog);
}

module.exports = { list, requiredMajor, requiredFor, ensure, available, remove, resolveFor, probeJava, installing };
