'use strict';
const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const P = require('../core/paths');
const db = require('../core/db');
const { fetchJson, download, hashFile, safeJoin, UA, id } = require('../core/util');
const loaders = require('./loaders');
const props = require('./properties');

const { base: apiBase } = require('../core/apis');
const API = () => apiBase('modrinth');
const q = (o) => Object.entries(o).map(([k, v]) => `${k}=${encodeURIComponent(typeof v === 'string' ? v : JSON.stringify(v))}`).join('&');

async function post(url, body) {
  const r = await fetch(API() + url, { method: 'POST', headers: { 'Content-Type': 'application/json', 'User-Agent': UA }, body: JSON.stringify(body) });
  if (!r.ok) throw new Error('Modrinth: HTTP ' + r.status);
  return r.json();
}

// Kuratierte Schnell-Installation
const FEATURED = [
  { slug: 'simple-voice-chat', cat: 'Kommunikation', blurb: 'Proximity-Voicechat – Port wird automatisch eingerichtet.' },
  { slug: 'plasmo-voice', cat: 'Kommunikation', blurb: 'Alternative Voicechat-Lösung mit Kanälen.' },
  { slug: 'bluemap', cat: 'Karten', blurb: '3D-Webkarte der Welt – direkt im Panel öffnen.' },
  { slug: 'squaremap', cat: 'Karten', blurb: 'Schnelle, schlanke 2D-Webkarte.' },
  { slug: 'dynmap', cat: 'Karten', blurb: 'Klassische Live-Webkarte.' },
  { slug: 'geyser', cat: 'Crossplay', blurb: 'Bedrock-Spieler (Handy/Konsole) können beitreten.' },
  { slug: 'floodgate', cat: 'Crossplay', blurb: 'Bedrock-Spieler ohne Java-Account (mit Geyser).' },
  { slug: 'viaversion', cat: 'Crossplay', blurb: 'Neuere Clients auf älterem Server.' },
  { slug: 'viabackwards', cat: 'Crossplay', blurb: 'Ältere Clients auf neuerem Server.' },
  { slug: 'luckperms', cat: 'Verwaltung', blurb: 'Rechte- und Rängeverwaltung mit Web-Editor.' },
  { slug: 'essentialsx', cat: 'Verwaltung', blurb: '/home, /spawn, /tpa, Kits und mehr.' },
  { slug: 'coreprotect', cat: 'Verwaltung', blurb: 'Griefing-Schutz: jede Blockänderung zurückverfolgen.' },
  { slug: 'ledger', cat: 'Verwaltung', blurb: 'Block-Logging für Fabric (wie CoreProtect).' },
  { slug: 'worldguard', cat: 'Verwaltung', blurb: 'Geschützte Regionen.' },
  { slug: 'grimac', cat: 'Verwaltung', blurb: 'Modernes Anti-Cheat.' },
  { slug: 'worldedit', cat: 'Bauen', blurb: 'Das Bau-Werkzeug schlechthin.' },
  { slug: 'fastasyncworldedit', cat: 'Bauen', blurb: 'Deutlich schnelleres WorldEdit.' },
  { slug: 'chunky', cat: 'Leistung', blurb: 'Welt vorgenerieren → keine Lags beim Erkunden.' },
  { slug: 'spark', cat: 'Leistung', blurb: 'Profiler: findet heraus, was laggt.' },
  { slug: 'lithium', cat: 'Leistung', blurb: 'Große Server-Optimierung ohne Gameplay-Änderung.' },
  { slug: 'ferrite-core', cat: 'Leistung', blurb: 'Senkt RAM-Verbrauch deutlich.' },
  { slug: 'modernfix', cat: 'Leistung', blurb: 'Schnellerer Start, weniger RAM.' },
  { slug: 'c2me-fabric', cat: 'Leistung', blurb: 'Multithreaded Chunk-Generierung.' },
  { slug: 'krypton', cat: 'Leistung', blurb: 'Optimiert den Netzwerk-Stack.' },
  { slug: 'servercore', cat: 'Leistung', blurb: 'Dynamische Performance-Einstellungen.' },
  { slug: 'noisium', cat: 'Leistung', blurb: 'Schnellere Weltgenerierung.' },
  { slug: 'tabtps', cat: 'Leistung', blurb: 'TPS/MSPT in der Tab-Liste anzeigen.' },
  { slug: 'distanthorizons', cat: 'Gameplay', blurb: 'Riesige Sichtweiten (LODs) – Server erzeugt Daten.' },
  { slug: 'terra', cat: 'Gameplay', blurb: 'Eigene, spektakuläre Weltgeneratoren.' },
  { slug: 'multiverse-core', cat: 'Gameplay', blurb: 'Mehrere Welten auf einem Server.' },
  { slug: 'styled-chat', cat: 'Gameplay', blurb: 'Chat-Formatierung für Fabric.' },
  { slug: 'placeholderapi', cat: 'Bibliothek', blurb: 'Platzhalter für viele Plugins.' },
  { slug: 'fabric-api', cat: 'Bibliothek', blurb: 'Pflicht für fast alle Fabric-Mods.' },
];

function loaderInfo(inst) {
  const l = loaders.byId[inst.cfg.type];
  return { l, loaders: (l && l.modrinth) || [], mc: inst.cfg.mcVersion };
}

function folderFor(inst, versionLoaders = [], projectType) {
  const l = loaders.byId[inst.cfg.type];
  if (projectType === 'datapack' || (versionLoaders.length === 1 && versionLoaders[0] === 'datapack')) return 'datapack';
  if (l.addonKind === 'mods') return 'mods';
  if (l.addonKind === 'plugins') return 'plugins';
  if (l.addonKind === 'datapacks') return 'datapack';
  // Hybrid: Mod-Loader-Versionen -> mods, sonst plugins
  return versionLoaders.some((x) => ['forge', 'neoforge', 'fabric', 'quilt'].includes(x)) ? 'mods' : 'plugins';
}
async function datapackDir(inst) {
  const p = await props.read(path.join(inst.dir, 'server.properties'));
  return path.join(props.levelOf(p), 'datapacks');
}

// ---------- Suche ----------
async function search(inst, { query = '', kind = 'addon', offset = 0, limit = 20, sort = 'relevance', category } = {}) {
  const { loaders: ls, mc } = loaderInfo(inst);
  const facets = [];
  if (kind === 'modpack') {
    facets.push(['project_type:modpack']);
  } else if (kind === 'datapack') {
    facets.push(['project_type:datapack']);
    if (mc) facets.push([`versions:${mc}`]);
  } else {
    if (!ls.length) return { hits: [], total: 0 };
    facets.push(ls.map((x) => `categories:${x}`));
    if (mc && mc !== 'latest') facets.push([`versions:${mc}`]);
    facets.push(['server_side!=unsupported']);
  }
  if (category) facets.push([`categories:${category}`]);
  const r = await fetchJson(`${API()}/search?${q({ query, facets, offset: String(offset), limit: String(limit), index: sort })}`, { ttl: 2 * 60e3 });
  return {
    total: r.total_hits,
    hits: r.hits.map((h) => ({
      id: h.project_id, slug: h.slug, title: h.title, description: h.description, icon: h.icon_url, author: h.author,
      downloads: h.downloads, follows: h.follows, categories: h.display_categories, updated: h.date_modified, gallery: h.featured_gallery,
      serverSide: h.server_side, clientSide: h.client_side,
    })),
  };
}

async function featured(inst) {
  const { loaders: ls } = loaderInfo(inst);
  const installed = await tracking(inst);
  return featuredFor(ls, inst.cfg.mcVersion, new Set(Object.keys(installed)));
}
async function featuredFor(ls, mcVersion, instIds = new Set()) {
  const inst = { cfg: { mcVersion } };
  const projects = await fetchJson(`${API()}/projects?${q({ ids: FEATURED.map((f) => f.slug) })}`, { ttl: 6 * 3600e3 });
  return FEATURED.map((f) => {
    const p = projects.find((x) => x.slug === f.slug);
    if (!p) return null;
    const compatible = p.loaders.some((x) => ls.includes(x)) && (!inst.cfg.mcVersion || inst.cfg.mcVersion === 'latest' || p.game_versions.includes(inst.cfg.mcVersion));
    return { ...f, id: p.id, title: p.title, icon: p.icon_url, downloads: p.downloads, compatible, installed: instIds.has(p.id) };
  }).filter(Boolean);
}

async function searchModpacks(query = '', offset = 0) {
  const r = await fetchJson(`${API()}/search?${q({ query, facets: [['project_type:modpack'], ['server_side!=unsupported']], offset: String(offset), limit: '20', index: query ? 'relevance' : 'downloads' })}`, { ttl: 5 * 60e3 });
  return { total: r.total_hits, hits: r.hits.map((h) => ({ id: h.project_id, slug: h.slug, title: h.title, description: h.description, icon: h.icon_url, downloads: h.downloads, categories: h.display_categories, versions: h.versions })) };
}
async function modpackVersions(pid) {
  const vs = await fetchJson(`${API()}/project/${pid}/version`, { ttl: 5 * 60e3 });
  return vs.slice(0, 40).map((v) => ({ id: v.id, name: v.name, number: v.version_number, type: v.version_type, loaders: v.loaders, gameVersions: v.game_versions, date: v.date_published }));
}

async function project(idOrSlug) {
  const p = await fetchJson(`${API()}/project/${idOrSlug}`, { ttl: 10 * 60e3 });
  return { id: p.id, slug: p.slug, title: p.title, description: p.description, body: p.body, icon: p.icon_url, downloads: p.downloads, followers: p.followers, categories: p.categories, loaders: p.loaders, gameVersions: p.game_versions, gallery: (p.gallery || []).map((g) => g.url), links: { source: p.source_url, wiki: p.wiki_url, discord: p.discord_url, issues: p.issues_url }, license: p.license && p.license.id, updated: p.updated, serverSide: p.server_side, type: p.project_type };
}

async function versionsFor(inst, idOrSlug, all = false) {
  const { loaders: ls, mc } = loaderInfo(inst);
  const params = {};
  if (!all) {
    if (ls.length) params.loaders = ls;
    if (mc && mc !== 'latest') params.game_versions = [mc];
  }
  const vs = await fetchJson(`${API()}/project/${idOrSlug}/version?${q(params)}`, { ttl: 5 * 60e3 });
  return vs.map((v) => ({ id: v.id, name: v.name, number: v.version_number, type: v.version_type, loaders: v.loaders, gameVersions: v.game_versions, date: v.date_published, downloads: v.downloads, changelog: (v.changelog || '').slice(0, 3000), files: v.files.map((f) => ({ url: f.url, name: f.filename, primary: f.primary, size: f.size, sha1: f.hashes.sha1, sha512: f.hashes.sha512 })), deps: v.dependencies }));
}

// ---------- Tracking ----------
const trackFile = (inst) => path.join(inst.dir, '.craftdock', 'addons.json');
async function tracking(inst) {
  try { return JSON.parse(await fsp.readFile(trackFile(inst), 'utf8')); } catch { return {}; }
}
async function saveTracking(inst, t) {
  await fsp.mkdir(path.dirname(trackFile(inst)), { recursive: true });
  await fsp.writeFile(trackFile(inst), JSON.stringify(t, null, 1));
}

// ---------- Installation ----------
async function installProject(inst, idOrSlug, { versionId, log = () => {}, seen = new Set(), asDependency = false } = {}) {
  const proj = await project(idOrSlug);
  if (seen.has(proj.id)) return;
  seen.add(proj.id);
  const t = await tracking(inst);
  if (t[proj.id] && !versionId) { if (!asDependency) log(`${proj.title} ist bereits installiert`); return t[proj.id]; }
  let versions = await versionsFor(inst, proj.id);
  let v = versionId ? (await versionsFor(inst, proj.id, true)).find((x) => x.id === versionId) : versions.find((x) => x.type === 'release') || versions[0];
  if (!v) throw new Error(`${proj.title}: keine passende Version für ${inst.cfg.type} ${inst.cfg.mcVersion}`);
  const file = v.files.find((f) => f.primary) || v.files[0];
  const kind = folderFor(inst, v.loaders, proj.type);
  const folder = kind === 'datapack' ? await datapackDir(inst) : kind;
  const dest = safeJoin(inst.dir, path.join(folder, file.name));
  // Alte Version entfernen (bei Update/Versionswechsel)
  if (t[proj.id] && t[proj.id].file !== file.name) {
    await fsp.rm(safeJoin(inst.dir, path.join(t[proj.id].folder, t[proj.id].file)), { force: true }).catch(() => {});
  }
  log(`Installiere ${proj.title} ${v.number} …`);
  await download(file.url, dest, { sha512: file.sha512 });
  const t2 = await tracking(inst);
  t2[proj.id] = { projectId: proj.id, slug: proj.slug, title: proj.title, icon: proj.icon, versionId: v.id, version: v.number, file: file.name, folder, sha1: file.sha1, installedAt: Date.now(), dependency: asDependency };
  await saveTracking(inst, t2);
  await require('./addonhooks').afterInstall(inst, proj.slug, folder).catch(() => {});
  // Pflicht-Abhängigkeiten
  for (const d of v.deps || []) {
    if (d.dependency_type !== 'required' || !d.project_id) continue;
    try { await installProject(inst, d.project_id, { log, seen, asDependency: true }); } catch (e) { log(`Abhängigkeit übersprungen: ${e.message}`); }
  }
  log(`${proj.title} installiert ✓`);
  return t2[proj.id];
}

// Aktuelle Bild-Adressen (1.9.0): Ändert ein Projekt sein Bild, löscht Modrinth oft das alte – die bei der Installation
// gemerkte Adresse führte dann ins Leere. Höchstens 2,5 s warten; klappt es nicht, gilt die gemerkte Adresse.
async function currentIcons(ids) {
  const out = new Map();
  const parts = [];
  for (let i = 0; i < ids.length; i += 100) parts.push(ids.slice(i, i + 100));
  const all = Promise.all(parts.map((p) => fetchJson(`${API()}/projects?${q({ ids: p })}`, { ttl: 6 * 3600e3 })
    .then((list) => { for (const x of list) out.set(x.id, x.icon_url || null); }).catch(() => {})));
  let timer;
  await Promise.race([all, new Promise((r) => { timer = setTimeout(r, 2500); })]);
  clearTimeout(timer);
  return new Map(out);
}

// ---------- Liste installierter Add-ons (inkl. Erkennung unbekannter JARs) ----------
async function listInstalled(inst) {
  const t = await tracking(inst);
  const dirs = ['mods', 'plugins', await datapackDir(inst)];
  const files = [];
  for (const d of dirs) {
    const abs = path.join(inst.dir, d);
    for (const f of await fsp.readdir(abs).catch(() => [])) {
      if (!/\.(jar|zip)(\.disabled)?$/i.test(f)) continue;
      const st = await fsp.stat(path.join(abs, f)).catch(() => null);
      if (!st || !st.isFile()) continue;
      files.push({ folder: d, file: f, size: st.size, enabled: !f.endsWith('.disabled'), mtime: st.mtimeMs });
    }
  }
  const byFile = new Map(Object.values(t).map((x) => [x.folder + '/' + x.file, x]));
  const icons = await currentIcons(Object.keys(t));
  const unknown = [];
  for (const f of files) {
    const base = f.file.replace(/\.disabled$/, '');
    const tr = byFile.get(f.folder + '/' + base);
    if (tr) Object.assign(f, { projectId: tr.projectId, title: tr.title, icon: icons.has(tr.projectId) ? icons.get(tr.projectId) : tr.icon, version: tr.version, versionId: tr.versionId, slug: tr.slug, sha1: tr.sha1, dependency: tr.dependency });
    else unknown.push(f);
  }
  // Unbekannte Dateien über Hash bei Modrinth identifizieren
  if (unknown.length) {
    const cacheF = path.join(inst.dir, '.craftdock', 'hashcache.json');
    let cache = {};
    try { cache = JSON.parse(await fsp.readFile(cacheF, 'utf8')); } catch {}
    const hashes = [];
    for (const f of unknown) {
      const abs = path.join(inst.dir, f.folder, f.file);
      const key = `${f.folder}/${f.file}:${f.size}:${Math.round(f.mtime)}`;
      f.sha1 = cache[key] || (cache[key] = await hashFile(abs, 'sha1'));
      hashes.push(f.sha1);
    }
    await fsp.mkdir(path.dirname(cacheF), { recursive: true });
    await fsp.writeFile(cacheF, JSON.stringify(cache)).catch(() => {});
    try {
      const vmap = await post('/version_files', { hashes, algorithm: 'sha1' });
      const pids = [...new Set(Object.values(vmap).map((v) => v.project_id))];
      const projs = pids.length ? await fetchJson(`${API()}/projects?${q({ ids: pids })}`, { ttl: 3600e3 }) : [];
      for (const f of unknown) {
        const v = vmap[f.sha1];
        if (!v) continue;
        const p = projs.find((x) => x.id === v.project_id);
        Object.assign(f, { projectId: v.project_id, versionId: v.id, version: v.version_number, title: p ? p.title : f.file, icon: p && p.icon_url, slug: p && p.slug, detected: true });
      }
    } catch {}
  }
  return files.map((f) => ({ ...f, title: f.title || f.file.replace(/\.(jar|zip)(\.disabled)?$/i, '') })).sort((a, b) => a.title.localeCompare(b.title));
}

async function checkUpdates(inst) {
  const list = await listInstalled(inst);
  const { loaders: ls, mc } = loaderInfo(inst);
  const hashes = list.filter((f) => f.sha1 && f.projectId).map((f) => f.sha1);
  if (!hashes.length) return {};
  const body = { hashes, algorithm: 'sha1', loaders: ls.length ? ls : undefined };
  if (mc && mc !== 'latest') body.game_versions = [mc];
  const r = await post('/version_files/update', body);
  const out = {};
  for (const f of list) {
    const nv = r[f.sha1];
    if (nv && nv.id !== f.versionId) out[f.projectId] = { versionId: nv.id, version: nv.version_number, type: nv.version_type };
  }
  return out;
}

async function updateAddon(inst, projectId, versionId, log) {
  const list = await listInstalled(inst);
  const cur = list.find((f) => f.projectId === projectId);
  const t = await tracking(inst);
  // Unbekannt erkannte Dateien ins Tracking übernehmen, damit die alte Datei ersetzt wird
  if (cur && !t[projectId]) {
    t[projectId] = { projectId, title: cur.title, icon: cur.icon, versionId: cur.versionId, version: cur.version, file: cur.file.replace(/\.disabled$/, ''), folder: cur.folder };
    await saveTracking(inst, t);
  }
  return installProject(inst, projectId, { versionId, log });
}

// Nur echte Add-on-Dateien in mods/, plugins/ oder dem Datapack-Ordner – nie beliebige Serverdateien (1.8.0)
async function addonPath(inst, folder, file) {
  folder = String(folder || ''); file = String(file || '');
  const dirs = ['mods', 'plugins', (await datapackDir(inst)).replace(/\\/g, '/')];
  if (!dirs.includes(folder.replace(/\\/g, '/')) || path.basename(file) !== file || !/\.(jar|zip)(\.disabled)?$/i.test(file)) {
    throw Object.assign(new Error('Das ist keine Add-on-Datei'), { status: 400 });
  }
  return { folder, file, abs: safeJoin(inst.dir, path.join(folder, file)) };
}
async function toggle(inst, folder0, file0) {
  const { file, abs } = await addonPath(inst, folder0, file0);
  const target = file.endsWith('.disabled') ? abs.replace(/\.disabled$/, '') : abs + '.disabled';
  if (fs.existsSync(target)) throw Object.assign(new Error('Es gibt diese Datei schon in der anderen Form (aktiv/deaktiviert)'), { status: 409 });
  await fsp.rename(abs, target);
}

async function removeAddon(inst, folder0, file0, user) {
  const { folder, file, abs } = await addonPath(inst, folder0, file0);
  await require('./manager').trashFile(inst, path.join(folder, file).replace(/\\/g, '/'), abs, user);
  const t = await tracking(inst);
  for (const [k, v] of Object.entries(t)) if (v.folder === folder && (v.file === file || v.file + '.disabled' === file)) delete t[k];
  await saveTracking(inst, t);
}

// ---------- Modpacks (.mrpack) ----------
const PACK_HOSTS = ['cdn.modrinth.com', 'github.com', 'raw.githubusercontent.com', 'gitlab.com'];
const PACK_HOST = (u) => { try { const x = new URL(u); return x.protocol === 'https:' && PACK_HOSTS.includes(x.hostname.toLowerCase()); } catch { return false; } };
async function installModpack(inst, spec, ctx) {
  const AdmZip = require('adm-zip');
  let packFile = null;
  {
    const vs = await fetchJson(`${API()}/project/${spec.projectId}/version`, { ttl: 5 * 60e3 });
    const v = spec.versionId ? vs.find((x) => x.id === spec.versionId) : vs.find((x) => x.version_type === 'release') || vs[0];
    if (!v) throw new Error('Modpack-Version nicht gefunden');
    const f = v.files.find((x) => x.primary) || v.files[0];
    packFile = path.join(P.tmp, `pack-${id(3)}.mrpack`);
    ctx.log(`Lade Modpack ${v.name} …`);
    await download(f.url, packFile, { sha512: f.hashes.sha512 });
  }
  const zip = new AdmZip(packFile);
  const index = JSON.parse(zip.readAsText('modrinth.index.json'));
  const dep = index.dependencies || {};
  const cfg = inst.cfg;
  cfg.mcVersion = dep.minecraft;
  if (dep['neoforge']) { cfg.type = 'neoforge'; cfg.build = dep['neoforge']; }
  else if (dep['forge']) { cfg.type = 'forge'; cfg.build = `${dep.minecraft}-${dep['forge']}`; }
  else if (dep['quilt-loader']) { cfg.type = 'quilt'; cfg.build = dep['quilt-loader']; }
  else if (dep['fabric-loader']) { cfg.type = 'fabric'; cfg.build = dep['fabric-loader']; }
  else cfg.type = 'vanilla';
  const { cleanVersion } = require('../core/util'); // Angaben aus dem Modpack landen in Pfaden (1.10.0)
  cleanVersion(cfg.mcVersion); cleanVersion(cfg.build, 'Build');
  cfg.modpack = { name: index.name, version: index.versionId, projectId: spec.projectId || null };
  ctx.log(`Modpack "${index.name}" → ${cfg.type} ${cfg.mcVersion} (${cfg.build || ''})`);
  // Java ggf. neu bestimmen
  const java = require('./java');
  ctx.java = cfg.javaPath || (await java.ensure(await java.requiredMajor(cfg.mcVersion), (m) => ctx.log(m)));
  const res = await loaders.byId[cfg.type].install({ ...ctx, version: cfg.mcVersion, build: cfg.build });
  cfg.build = res.build;
  cfg.launch = res.launch;
  const files = (index.files || []).filter((f) => !f.env || f.env.server !== 'unsupported');
  let n = 0;
  for (const f of files) {
    n++;
    ctx.progress && ctx.progress(Math.round((n / files.length) * 100), `Mod ${n}/${files.length}`);
    const dest = safeJoin(inst.dir, f.path);
    if (fs.existsSync(dest)) continue;
    let ok = false;
    // Nur mit SHA-512 und nur von den Hosts, die das Modrinth-Format erlaubt (kein Abruf interner Adressen, 1.8.0)
    const want = f.hashes && typeof f.hashes.sha512 === 'string' && /^[a-f0-9]{128}$/i.test(f.hashes.sha512) ? f.hashes.sha512 : null;
    for (const url of (want ? f.downloads || [] : [])) {
      if (!PACK_HOST(url)) continue;
      try { await download(url, dest, { sha512: want, maxBytes: 2 * 1024 ** 3 }); ok = true; break; } catch {}
    }
    if (!ok) ctx.log(`⚠ Konnte ${f.path} nicht laden`);
  }
  ctx.log(`${files.length} Dateien geladen, entpacke Overrides …`);
  for (const e of zip.getEntries()) {
    for (const prefix of ['overrides/', 'server-overrides/']) {
      if (e.entryName.startsWith(prefix) && !e.isDirectory) {
        const rel = e.entryName.slice(prefix.length);
        const dest = safeJoin(inst.dir, rel);
        await fsp.mkdir(path.dirname(dest), { recursive: true });
        await fsp.writeFile(dest, e.getData());
      }
    }
  }
  if (!spec.file) await fsp.rm(packFile, { force: true }).catch(() => {});
  ctx.log('Modpack installiert ✓');
}

module.exports = { search, featured, featuredFor, searchModpacks, modpackVersions, project, versionsFor, installProject, listInstalled, checkUpdates, updateAddon, toggle, removeAddon, installModpack, FEATURED };
