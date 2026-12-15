'use strict';
// Client-Mods erkennen und umkehrbar deaktivieren (Umbenennen in .jar.disabled – nichts wird gelöscht).
// Erkennung nur über sichere Quellen:
//   1. Modrinth (per Datei-Fingerabdruck): server_side = "unsupported"  → läuft nicht auf Servern
//   2. Angabe in der Mod-Datei: Fabric "environment": "client" / Quilt "minecraft.environment": "client"
// Widersprechen sich die Angaben oder gibt es keine, gilt der Mod als "unklar" und wird nicht vorausgewählt.
const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const yauzl = require('yauzl');
const { fetchJson, safeJoin, HttpError } = require('../core/util');
const { base: apiBase } = require('../core/apis');

const stateFile = (inst) => path.join(inst.dir, '.craftdock', 'client-mods.json');

// Liest kleine Textdateien (fabric.mod.json, mods.toml …) aus einer JAR, ohne sie zu entpacken
function readJarText(file, names) {
  return new Promise((resolve) => {
    const out = {};
    yauzl.open(file, { lazyEntries: true, autoClose: true }, (err, zip) => {
      if (err) return resolve(out);
      zip.on('error', () => resolve(out));
      zip.on('end', () => resolve(out));
      zip.on('entry', (e) => {
        if (!names.includes(e.fileName) || e.uncompressedSize > 1048576) return zip.readEntry();
        zip.openReadStream(e, (er, s) => {
          if (er) return zip.readEntry();
          const chunks = [];
          s.on('data', (c) => chunks.push(c));
          s.on('end', () => { out[e.fileName] = Buffer.concat(chunks).toString('utf8'); zip.readEntry(); });
          s.on('error', () => zip.readEntry());
        });
      });
      zip.readEntry();
    });
  });
}

// Liest kleine JSON-Dateien (fabric.mod.json, quilt.mod.json) aus einer JAR, ohne sie zu entpacken
function readJarJson(file, names) {
  return new Promise((resolve) => {
    const out = {};
    yauzl.open(file, { lazyEntries: true, autoClose: true }, (err, zip) => {
      if (err) return resolve(out);
      zip.on('error', () => resolve(out));
      zip.on('end', () => resolve(out));
      zip.on('entry', (e) => {
        if (!names.includes(e.fileName) || e.uncompressedSize > 1048576) return zip.readEntry();
        zip.openReadStream(e, (er, s) => {
          if (er) return zip.readEntry();
          const chunks = [];
          s.on('data', (c) => chunks.push(c));
          s.on('end', () => {
            // Manche Mods haben Kommentare/Steuerzeichen im JSON – fehlertolerant lesen
            try { out[e.fileName] = JSON.parse(Buffer.concat(chunks).toString('utf8').replace(/^﻿/, '')); } catch {}
            zip.readEntry();
          });
          s.on('error', () => zip.readEntry());
        });
      });
      zip.readEntry();
    });
  });
}

// Modrinth-Projektangaben für viele Projekte auf einmal (IDs oder Slugs)
async function projectSides(ids) {
  const out = {};
  for (let i = 0; i < ids.length; i += 100) {
    const part = ids.slice(i, i + 100);
    const list = await fetchJson(`${apiBase('modrinth')}/projects?ids=${encodeURIComponent(JSON.stringify(part))}`, { ttl: 3600e3 });
    for (const p of list) {
      const v = { id: p.id, slug: p.slug, title: p.title, icon: p.icon_url, server: p.server_side, client: p.client_side, loaders: p.loaders || [] };
      out[p.id] = v;
      out[p.slug] = v;
    }
  }
  return out;
}

// ---------- Mod-Beschreibung lesen (mods.toml / neoforge.mods.toml / fabric.mod.json / quilt.mod.json) ----------
// Kleiner TOML-Leser nur für das, was wir brauchen: [[mods]], [[dependencies.<id>]] und Werte oben in der Datei.
function parseModsToml(text) {
  const res = { top: {}, mods: [], deps: {} };
  let cur = res.top;
  const lines = String(text).split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    let line = lines[i].trim();
    if (!line || line.startsWith('#')) continue;
    let m;
    if ((m = line.match(/^\[\[\s*mods\s*\]\]/))) { cur = {}; res.mods.push(cur); continue; }
    if ((m = line.match(/^\[\[\s*dependencies\.["']?([\w.-]+)["']?\s*\]\]/))) { cur = {}; (res.deps[m[1]] = res.deps[m[1]] || []).push(cur); continue; }
    if (line.startsWith('[')) { cur = null; continue; }
    m = line.match(/^([\w.-]+)\s*=\s*(.*)$/);
    if (!m || !cur) {
      // Mehrzeilige Texte ('''…''' / """…""") überspringen
      continue;
    }
    let val = m[2].trim();
    const triple = val.startsWith("'''") ? "'''" : val.startsWith('"""') ? '"""' : null;
    if (triple) {
      if (val.slice(3).includes(triple)) { cur[m[1]] = val.slice(3, val.indexOf(triple, 3)); continue; }
      while (i + 1 < lines.length && !lines[i + 1].includes(triple)) i++;
      i++;
      continue;
    }
    if (val.startsWith('"')) { const e = val.indexOf('"', 1); cur[m[1]] = val.slice(1, e > 0 ? e : undefined); }
    else if (val.startsWith("'")) { const e = val.indexOf("'", 1); cur[m[1]] = val.slice(1, e > 0 ? e : undefined); }
    else { val = val.replace(/\s+#.*$/, ''); cur[m[1]] = val === 'true' ? true : val === 'false' ? false : val; }
  }
  return res;
}
const IGNORE_DEPS = new Set(['minecraft', 'forge', 'neoforge', 'fabricloader', 'fabric-loader', 'quilt_loader', 'java', 'fml', 'javafml', 'quilted_fabric_api']);

// Liest alle Seiten-Angaben eines Mods: IDs, Name, Umgebung, Forge-Hinweise und Pflicht-Abhängigkeiten
async function modInfo(file) {
  const raw = await readJarText(file, ['fabric.mod.json', 'quilt.mod.json', 'META-INF/neoforge.mods.toml', 'META-INF/mods.toml']);
  const info = { ids: [], name: null, env: null, clientSideOnly: false, displayTest: null, deps: [] };
  const json = (s) => { try { return JSON.parse(String(s).replace(/^﻿/, '')); } catch { return null; } };
  const fab = raw['fabric.mod.json'] && json(raw['fabric.mod.json']);
  if (fab) {
    if (fab.id) info.ids.push(String(fab.id));
    info.name = fab.name || null;
    info.env = fab.environment || null;
    for (const d of Object.keys(fab.depends || {})) info.deps.push({ id: d, required: true, side: 'BOTH' });
  }
  const qui = raw['quilt.mod.json'] && json(raw['quilt.mod.json']);
  if (qui) {
    const ql = qui.quilt_loader || {};
    if (ql.id) info.ids.push(String(ql.id));
    info.name = info.name || (ql.metadata && ql.metadata.name) || null;
    info.env = info.env || (qui.minecraft && qui.minecraft.environment) || null;
    for (const d of ql.depends || []) { const did = typeof d === 'string' ? d : d && d.id; if (did && !(d && d.optional)) info.deps.push({ id: did, required: true, side: 'BOTH' }); }
  }
  const tomlText = raw['META-INF/neoforge.mods.toml'] || raw['META-INF/mods.toml'];
  if (tomlText) {
    const t = parseModsToml(tomlText);
    info.clientSideOnly = t.top.clientSideOnly === true;
    for (const m of t.mods) {
      if (m.modId) info.ids.push(String(m.modId));
      info.name = info.name || m.displayName || null;
      info.displayTest = info.displayTest || m.displayTest || null;
    }
    for (const list of Object.values(t.deps)) {
      for (const d of list) {
        if (!d.modId) continue;
        const required = d.mandatory === true || d.type === 'required' || (d.type === undefined && d.mandatory === undefined);
        info.deps.push({ id: String(d.modId), required, side: String(d.side || 'BOTH').toUpperCase() });
      }
    }
  }
  info.deps = info.deps.filter((d) => !IGNORE_DEPS.has(d.id) && !info.ids.includes(d.id));
  return info;
}
const norm = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');

async function readState(inst) {
  try { return JSON.parse(await fsp.readFile(stateFile(inst), 'utf8')); } catch { return { files: [] }; }
}
async function writeState(inst, st) {
  await fsp.mkdir(path.dirname(stateFile(inst)), { recursive: true });
  await fsp.writeFile(stateFile(inst), JSON.stringify(st, null, 1));
}

// Von CraftDock deaktivierte Client-Mods, die noch deaktiviert sind
async function disabledByUs(inst) {
  const st = await readState(inst);
  return st.files.filter((f) => fs.existsSync(path.join(inst.dir, 'mods', f.file + '.disabled')));
}

async function scan(inst) {
  const modrinth = require('./modrinth');
  const all = await modrinth.listInstalled(inst);
  const mods = all.filter((a) => a.folder === 'mods' && a.enabled && /\.jar$/i.test(a.file));
  // 1. Mod-Beschreibungen lesen (IDs, Name, Umgebung, Abhängigkeiten)
  for (const a of mods) a.info = await modInfo(path.join(inst.dir, 'mods', a.file));
  // 2. Modrinth: per Datei-Fingerabdruck erkannte Projekte + für unbekannte Dateien die Mod-ID als Projekt-Kürzel
  //    (CurseForge-Dateien sind oft andere Builds, haben aber dieselbe Mod-ID). Nur übernehmen, wenn Name passt.
  let sides = {};
  let modrinthOk = true;
  const want = new Set();
  for (const a of mods) {
    if (a.projectId) want.add(a.projectId);
    else for (const mid of a.info.ids) { want.add(mid); want.add(mid.replace(/_/g, '-')); }
  }
  if (want.size) { try { sides = await projectSides([...want].filter((x) => /^[\w.-]{2,64}$/.test(x))); } catch { modrinthOk = false; } }
  const fam = { forge: ['forge', 'neoforge'], neoforge: ['neoforge', 'forge'], fabric: ['fabric', 'quilt'], quilt: ['quilt', 'fabric'] }[inst.cfg.type] || [];
  for (const a of mods) {
    if (a.projectId && sides[a.projectId]) { a.mr = sides[a.projectId]; a.mrVia = 'hash'; continue; }
    for (const mid of a.info.ids) {
      const p = sides[mid] || sides[mid.replace(/_/g, '-')];
      if (!p) continue;
      const nameOk = [a.info.name, a.title, mid].some((n) => n && (norm(p.title).includes(norm(n)) || norm(n).includes(norm(p.title)) || norm(p.slug) === norm(n)));
      const loaderOk = !fam.length || p.loaders.some((l) => fam.includes(l));
      if (nameOk && loaderOk) { a.mr = p; a.mrVia = 'id'; if (!a.projectId) { a.title = p.title; a.icon = p.icon; } break; }
    }
  }
  // 3. Einordnen
  const result = new Map(); // file -> { kind: client|unclear|server, reason, hint }
  for (const a of mods) {
    const i = a.info;
    const side = a.mr ? a.mr.server : null; // required | optional | unsupported | unknown
    const via = a.mrVia === 'id' ? 'Modrinth (über Mod-ID)' : 'Modrinth';
    const envClient = i.env === 'client';
    const envBoth = i.env === '*' || i.env === 'server';
    const sideServer = side === 'required' || side === 'optional';
    let r;
    if (side === 'unsupported' && !envBoth) r = { kind: 'client', reason: envClient ? `${via} und Mod-Datei: nur für den Client` : `${via}: läuft nicht auf Servern` };
    else if (envClient && !sideServer) r = { kind: 'client', reason: 'Mod-Datei: nur für den Client (environment: client)' };
    else if (i.clientSideOnly && !sideServer) r = { kind: 'client', reason: 'Mod-Datei: nur für den Client (clientSideOnly)' };
    else if ((side === 'unsupported' && envBoth) || ((envClient || i.clientSideOnly) && sideServer)) r = { kind: 'unclear', hint: 'client', reason: side === 'unsupported' ? 'Modrinth: nur Client – die Mod-Datei sagt „beide Seiten“. Bitte selbst prüfen' : 'Angaben widersprechen sich (Modrinth und Mod-Datei) – bitte selbst prüfen' };
    else if (sideServer || envBoth || i.displayTest === 'IGNORE_SERVER_VERSION') r = { kind: 'server' };
    else if (i.displayTest === 'IGNORE_ALL_VERSION') r = { kind: 'unclear', hint: 'client', reason: 'Wahrscheinlich nur Client (Hinweis in der Mod-Datei) – bitte selbst prüfen' };
    else r = { kind: 'unclear', reason: a.mr ? 'Keine eindeutige Angabe bei Modrinth – bitte selbst prüfen' : 'Nicht auf Modrinth gefunden und keine Angabe in der Datei – bitte selbst prüfen' };
    result.set(a.file, r);
  }
  // 4. Abhängigkeits-Schutz: Braucht ein Mod, der aktiv bleibt, einen als "Client" erkannten Mod, wird dieser
  //    nicht vorausgewählt. Wiederholen, bis sich nichts mehr ändert (Ketten von Abhängigkeiten).
  const byId = new Map();
  for (const a of mods) for (const mid of a.info.ids) if (!byId.has(mid)) byId.set(mid, a);
  for (let changed = true, rounds = 0; changed && rounds < 20; rounds++) {
    changed = false;
    for (const a of mods) {
      if (result.get(a.file).kind === 'client') continue; // bleibt auf dem Server (oder unklar = wird nicht automatisch deaktiviert)
      for (const d of a.info.deps) {
        if (!d.required || d.side === 'CLIENT') continue;
        const dep = byId.get(d.id);
        if (!dep || dep === a) continue;
        const rd = result.get(dep.file);
        if (rd.kind === 'client') {
          result.set(dep.file, { kind: 'unclear', reason: `Als Client-Mod erkannt, wird aber von „${a.title}" benötigt – deshalb nicht vorausgewählt`, requiredBy: a.title, hint: 'client' });
          changed = true;
        }
      }
    }
  }
  const client = [], unclear = [];
  let serverCount = 0;
  for (const a of mods) {
    const r = result.get(a.file);
    const item = { file: a.file, title: a.title, icon: a.icon || null, version: a.version || null, projectId: (a.mr && a.mr.id) || a.projectId || null, reason: r.reason, hint: r.hint || null, requiredBy: r.requiredBy || null };
    if (r.kind === 'client') client.push(item);
    else if (r.kind === 'unclear') unclear.push(item);
    else serverCount++;
  }
  // "Wahrscheinlich Client" zuerst, dann alphabetisch
  unclear.sort((x, y) => (y.hint === 'client') - (x.hint === 'client') || x.title.localeCompare(y.title));
  client.sort((x, y) => x.title.localeCompare(y.title));
  return { client, unclear, serverCount, total: mods.length, modrinthOk, disabled: await disabledByUs(inst) };
}

// Deaktiviert die gewählten Mods (nur bei gestopptem Server). Merkt sich alles für "Alle wiederherstellen".
async function disable(inst, files, by) {
  if (inst.proc) throw new HttpError(409, 'Bitte den Server zuerst stoppen');
  const st = await readState(inst);
  const done = [];
  for (const f of [].concat(files || [])) {
    const name = path.basename(String(f.file || f));
    if (!/\.jar$/i.test(name)) continue;
    const abs = safeJoin(inst.dir, path.join('mods', name));
    if (!fs.existsSync(abs)) continue;
    if (fs.existsSync(abs + '.disabled')) throw new HttpError(409, `„${name}.disabled" gibt es schon – bitte zuerst im Dateimanager klären`);
    await fsp.rename(abs, abs + '.disabled');
    done.push({ file: name, title: f.title || name, reason: f.reason || '', t: Date.now(), by });
  }
  st.files = [...st.files.filter((x) => !done.some((d) => d.file === x.file)), ...done];
  await writeState(inst, st);
  return done;
}

// Macht alle von CraftDock deaktivierten Client-Mods wieder aktiv
async function restore(inst) {
  if (inst.proc) throw new HttpError(409, 'Bitte den Server zuerst stoppen');
  const st = await readState(inst);
  const back = [], skipped = [];
  for (const f of st.files) {
    const abs = safeJoin(inst.dir, path.join('mods', f.file));
    if (!fs.existsSync(abs + '.disabled')) continue;
    if (fs.existsSync(abs)) { skipped.push(f.file); continue; } // aktive Datei gleichen Namens nicht überschreiben
    await fsp.rename(abs + '.disabled', abs);
    back.push(f.file);
  }
  st.files = st.files.filter((f) => skipped.includes(f.file));
  await writeState(inst, st);
  return { restored: back, skipped };
}

module.exports = { scan, disable, restore, disabledByUs, modInfoFor: modInfo, projectSidesFor: projectSides };
