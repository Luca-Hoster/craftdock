'use strict';
// Datenreste (1.11.0): räumt weg, was sonst für immer liegen bliebe. Läuft mit dem normalen Aufräumen (storage.js),
// kurz nach dem Start und alle 6 Stunden. Fasst nur an, was sicher niemand mehr braucht – Backups, Welten und
// alles im Papierkorb nie. Server im Papierkorb gelten als vorhanden, damit beim Zurückholen nichts fehlt.
const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const P = require('./paths');
const db = require('./db');

const DAY = 864e5;
const HTTP_AGE = 30 * DAY;               // Antworten von Modrinth & Co. (nur Notnagel ohne Internet)
const HTTP_MAX = 50 * 1024 * 1024;
const HALF_AGE = DAY;                    // halbe Downloads nach Absturz oder Stromausfall

const HALF = /(\.[0-9a-f]{8}\.part|\.upload-[0-9a-f]{6}|^\.cd-upload-[a-z0-9]{8,40}\.part)$/;
const SKIP = /^(region|entities|poi|data|playerdata|stats|advancements|DIM-?\d+|libraries|versions|cache|logs|bluemap|\.craftdock)$/i;

const list = (d) => fsp.readdir(d, { withFileTypes: true }).catch(() => []);

// Alle Server, die es gibt oder die noch im Papierkorb liegen (Ordnername „<Zeit>-<Server-ID>“); null = nicht lesbar
async function knownServers() {
  const ids = new Set(db.data.servers.map((s) => s.id));
  try { for (const n of await fsp.readdir(path.join(P.data, 'trash'))) ids.add(n.slice(n.indexOf('-') + 1)); } catch (e) { if (e.code !== 'ENOENT') return null; }
  return ids;
}

async function files(freed) {
  const drop = async (p, size) => { await fsp.rm(p, { recursive: true, force: true }); freed.files++; freed.bytes += size; };
  const now = Date.now();
  // Gespeicherte Antworten aus dem Internet: alte weg, dann die ältesten, bis die Grenze passt
  const http = [];
  for (const e of await list(P.cache)) {
    if (!e.isFile() || !/^http-[0-9a-f]{40}\.json$/.test(e.name)) continue;
    const p = path.join(P.cache, e.name), st = await fsp.stat(p).catch(() => null);
    if (st) http.push({ p, size: st.size, t: st.mtimeMs });
  }
  let total = http.reduce((a, f) => a + f.size, 0);
  for (const f of http.sort((a, b) => a.t - b.t)) {
    if (now - f.t < HTTP_AGE && total <= HTTP_MAX) break;
    await drop(f.p, f.size); total -= f.size;
  }
  // Halbe Downloads: „….part“ im JAR-Lager, „17.staging“ bei Java
  const half = async (dir, re, deep) => {
    for (const e of await list(dir)) {
      const p = path.join(dir, e.name);
      if (re.test(e.name)) {
        const st = await fsp.stat(p).catch(() => null);
        if (st && now - st.mtimeMs > HALF_AGE) await drop(p, e.isFile() ? st.size : 0);
      } else if (deep && e.isDirectory()) await half(p, re, true);
    }
  };
  // In Server-Ordnern: abgebrochene Add-on-Downloads und Uploads. Nur die oberen Ebenen und ohne Welt-Ordner, damit es schnell bleibt
  const inServer = async (dir, deep) => {
    for (const e of await list(dir)) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) { if (deep && !SKIP.test(e.name)) await inServer(p, deep - 1); continue; }
      if (!e.isFile() || !HALF.test(e.name)) continue;
      const st = await fsp.stat(p).catch(() => null);
      if (st && now - st.mtimeMs > HALF_AGE) await drop(p, st.size);
    }
  };
  for (const s of [...db.data.servers]) await inServer(P.server(s.id), 3);
  await half(P.jars, /\.part$/, true);
  await half(P.java, /^\d+\.staging$/, false);
}

// ---------- Backups endgültig gelöschter Server ----------
// Werden nie von selbst gelöscht (es können Welten drin sein, die noch jemand will), aber unter Einstellungen → Speicher
// gezeigt. Der Name steht in name.json (manager.remove); bei älteren hilft das Protokoll.
const indexOf = async (dir) => { try { const l = JSON.parse(await fsp.readFile(path.join(dir, 'index.json'), 'utf8')); return Array.isArray(l) ? l : ['?']; } catch (e) { return e.code === 'ENOENT' ? [] : ['?']; } }; // unlesbar = lieber behalten
async function oldBackups() {
  const known = await knownServers();
  if (!known) return [];
  const out = [];
  for (const e of await list(P.backups)) {
    if (!e.isDirectory() || known.has(e.name) || !gone(e.name)) continue;
    const dir = path.join(P.backups, e.name), items = (await indexOf(dir)).filter((b) => b && b.created);
    if (!items.length) continue;
    let name = null;
    try { name = JSON.parse(await fsp.readFile(path.join(dir, 'name.json'), 'utf8')).name; } catch {}
    if (!name) { const a = db.data.audit.findLast((x) => x.action === 'server.delete' && x.serverId === e.name); name = a && a.detail ? a.detail.name : null; }
    out.push({ id: e.name, name: name ? String(name).slice(0, 48) : null, count: items.length, size: await require('./util').dirSize(dir), last: Math.max(...items.map((b) => b.created)) });
  }
  return out.sort((a, b) => b.size - a.size);
}
async function removeOldBackups(ids) {
  const gone = (await oldBackups()).filter((b) => ids.includes(b.id)); // nur, was wirklich zu keinem Server mehr gehört
  for (const b of gone) await fsp.rm(path.join(P.backups, b.id), { recursive: true, force: true });
  return gone;
}

// Noch ein Ordner da (z. B. nach kaputter Datenbank) oder gerade erst zurückgeholt? Dann nichts anfassen
const gone = (sid) => !fs.existsSync(P.server(sid)) && !db.data.servers.some((s) => s.id === sid);

async function sweep() {
  const freed = { files: 0, bytes: 0, entries: 0 };
  await files(freed);
  const known = await knownServers();
  if (known) {
    // Messwerte von Servern, die es nicht mehr gibt
    for (const e of await list(P.metrics)) {
      const m = /^server-(\w+)\.json(\.tmp)?$/.exec(e.name);
      if (!m || known.has(m[1]) || !gone(m[1])) continue;
      const p = path.join(P.metrics, e.name), st = await fsp.stat(p).catch(() => null);
      await fsp.rm(p, { force: true }).catch(() => {});
      freed.files++; freed.bytes += st ? st.size : 0;
    }
    // Leere Backup-Ordner endgültig gelöschter Server (mit Backups darin bleiben sie stehen, siehe oldBackups)
    for (const e of await list(P.backups)) {
      if (!e.isDirectory() || known.has(e.name)) continue;
      const dir = path.join(P.backups, e.name), inside = await fsp.readdir(dir).catch(() => ['?']);
      if (!inside.length || (inside.every((n) => ['index.json', 'name.json'].includes(n)) && !(await indexOf(dir)).length)) await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  }
  database(freed, known);
  require('./auth').sweepAttempts();
  if (freed.files || freed.entries) console.log(`[Aufräumen] ${freed.files} Datenrest(e) gelöscht (${(freed.bytes / 1048576).toFixed(1)} MB), ${freed.entries} alte Einträge in der Datenbank entfernt`);
  return freed;
}

// Datenbank: abgelaufene Anmeldungen, alte Einladungen, Verweise auf endgültig gelöschte Server
function database(freed, known) {
  const d = db.data, now = Date.now();
  const users = new Set(d.users.map((u) => u.id));
  const keep = (key, fn) => { const before = d[key].length; const next = d[key].filter(fn); if (next.length !== before) { d[key] = next; freed.entries += before - next.length; } };
  keep('sessions', (s) => s.expires > now && users.has(s.userId));
  keep('invites', (i) => !((i.expires && i.expires < now - 30 * DAY) || (i.uses >= i.maxUses && i.created < now - 30 * DAY)));
  if (known) {
    for (const x of d.servers) known.add(x.id); // inzwischen neu angelegte
    const prune = (o) => { for (const sid of Object.keys(o || {})) if (!known.has(sid) && gone(sid)) { delete o[sid]; freed.entries++; } };
    prune(d.players);
    for (const u of d.users) {
      prune(u.servers);
      for (const k of u.apiKeys || []) {
        if (!k.scope) continue;
        const left = k.scope.servers.filter((sid) => known.has(sid) || !gone(sid));
        freed.entries += k.scope.servers.length - left.length;
        k.scope.servers = left;
      }
    }
    for (const i of d.invites) prune(i.servers);
  }
  if (freed.entries) db.save();
}

module.exports = { sweep, oldBackups, removeOldBackups };
