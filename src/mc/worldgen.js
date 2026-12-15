'use strict';
// Welt-Art beim Erstellen (1.6.0): Welttyp (normal, flach, große Biome, zerklüftet …) und Flach-Vorlagen
// („Bereit für Redstone“, „Wasserwelt“ …).
//
// Zukunftssicher: Es gibt KEINE feste Liste. Ab Minecraft 1.19 stehen Welttypen und Flach-Vorlagen als eigene Dateien
// im offiziellen Server von Mojang (data/minecraft/worldgen/world_preset/*.json bzw. flat_level_generator_preset/*.json).
// Diese Dateien werden einmal pro Version ausgelesen und als kleine Liste gemerkt (cache/worldgen/<version>.json) – kommt
// mit einer neuen Version ein Welttyp dazu, erscheint er automatisch; fällt einer weg, verschwindet er.
// Ältere Versionen (vor 1.19) haben nur die vier klassischen Welttypen – die ändern sich nicht mehr.
// Klappt das Auslesen nicht (kein Internet, Snapshot ohne Server …), gibt es nur „Normal“: Ein Server startet nie wegen
// dieser Funktion nicht. Die Einstellung wirkt nur beim allerersten Start einer neuen Welt (wie im Spiel selbst).
const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const os = require('os');
const yauzl = require('yauzl');
const P = require('../core/paths');
const { fetchJson, download, cmpVersion } = require('../core/util');
const { base: api } = require('../core/apis');

const CACHE = path.join(P.cache, 'worldgen');
const LABELS = {
  normal: 'Normal', flat: 'Flach', large_biomes: 'Große Biome', amplified: 'Zerklüftet', flat_all_dimensions: 'Flach (alle Dimensionen)',
  classic_flat: 'Klassisch flach', tunnelers_dream: 'Traum der Tunnelgräber', water_world: 'Wasserwelt', overworld: 'Oberwelt',
  snowy_kingdom: 'Schneekönigreich', bottomless_pit: 'Bodenlose Grube', desert: 'Wüste', redstone_ready: 'Bereit für Redstone', the_void: 'Die Leere',
};
// Nicht zum Spielen gedacht bzw. ohne weitere Einstellungen nicht nutzbar
const HIDE = new Set(['debug_all_block_states', 'single_biome_surface']);
const ORDER = ['normal', 'flat', 'large_biomes', 'amplified'];
const label = (id) => LABELS[id] || id.replace(/_/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());
// Vor 1.19: feste, alte Schreibweise (Minecraft erkennt sie ohne Groß-/Kleinschreibung, auch 1.12 und älter)
const fallback = () => ({
  source: 'fest',
  levelTypes: [['default', 'Normal'], ['flat', 'Flach'], ['largeBiomes', 'Große Biome'], ['amplified', 'Zerklüftet']].map(([id, l]) => ({ id, label: l })),
  flatPresets: [],
});
const onlyNormal = () => ({ source: 'rückfall', levelTypes: [{ id: '', label: 'Normal' }], flatPresets: [] });

// Alle Einträge eines Ordners in einer (ggf. inneren) Jar lesen: { name: Buffer }
function readEntries(zipOpen, prefix) {
  return new Promise((resolve, reject) => {
    zipOpen((err, zip) => {
      if (err) return reject(err);
      const out = {};
      zip.on('entry', (e) => {
        if (!e.fileName.startsWith(prefix) || e.fileName.endsWith('/')) return zip.readEntry();
        zip.openReadStream(e, (e2, st) => {
          if (e2) return zip.readEntry();
          const chunks = [];
          st.on('data', (c) => chunks.push(c));
          st.on('end', () => { out[e.fileName] = Buffer.concat(chunks); zip.readEntry(); });
        });
      });
      zip.on('end', () => resolve(out));
      zip.on('error', reject);
      zip.readEntry();
    });
  });
}

// Ab 1.18 ist der Server ein „Bundler“: der eigentliche Server steckt als innere Jar unter META-INF/versions/
async function readPresets(jarFile) {
  const prefix = 'data/minecraft/worldgen/';
  let files = await readEntries((cb) => yauzl.open(jarFile, { lazyEntries: true, autoClose: true }, cb), 'META-INF/versions/');
  const inner = Object.entries(files).find(([n]) => /^META-INF\/versions\/.+\.jar$/.test(n));
  files = inner
    ? await readEntries((cb) => yauzl.fromBuffer(inner[1], { lazyEntries: true }, cb), prefix)
    : await readEntries((cb) => yauzl.open(jarFile, { lazyEntries: true, autoClose: true }, cb), prefix);
  const levelTypes = [], flatPresets = [];
  for (const [name, buf] of Object.entries(files)) {
    const m = name.match(/^data\/minecraft\/worldgen\/(world_preset|flat_level_generator_preset)\/([a-z0-9_]+)\.json$/);
    if (!m || HIDE.has(m[2])) continue;
    if (m[1] === 'world_preset') levelTypes.push({ id: 'minecraft:' + m[2], key: m[2], label: label(m[2]) });
    else {
      try {
        const j = JSON.parse(buf.toString('utf8'));
        if (j && j.settings) flatPresets.push({ id: m[2], label: label(m[2]), settings: j.settings });
      } catch {}
    }
  }
  const rank = (k) => (ORDER.includes(k) ? ORDER.indexOf(k) : 99);
  levelTypes.sort((a, b) => rank(a.key) - rank(b.key) || a.label.localeCompare(b.label, 'de'));
  flatPresets.sort((a, b) => (a.id === 'classic_flat' ? -1 : b.id === 'classic_flat' ? 1 : a.label.localeCompare(b.label, 'de')));
  return { source: 'spiel', levelTypes: levelTypes.map(({ key, ...x }) => x), flatPresets };
}

// Namen immer frisch vergeben (auch für gemerkte Listen) – so wirken neue Übersetzungen sofort
function relabel(o) {
  for (const x of o.levelTypes || []) if (x.id && x.id.startsWith('minecraft:')) x.label = label(x.id.slice(10));
  for (const p of o.flatPresets || []) p.label = label(p.id);
  return o;
}

const inflight = new Map();
async function options(version) { return relabel(await optionsRaw(version)); }
async function optionsRaw(version) {
  version = String(version || '').trim();
  if (!/^[\w.+-]{1,40}$/.test(version)) return onlyNormal();
  const cacheFile = path.join(CACHE, version + '.json');
  try { return JSON.parse(await fsp.readFile(cacheFile, 'utf8')); } catch {}
  if (inflight.has(version)) return inflight.get(version);
  const job = (async () => {
    // Liegt der Mojang-Server dieser Version schon im Cache (Vanilla-Server), wird er benutzt – sonst einmal laden
    const cachedJar = path.join(P.jars, 'vanilla', version, 'server.jar');
    let jar = fs.existsSync(cachedJar) ? cachedJar : null;
    let tmp = null;
    try {
      if (!jar) {
        const m = await fetchJson(api('mojang') + '/mc/game/version_manifest_v2.json', { ttl: 3600e3 });
        const v = m.versions.find((x) => x.id === version);
        if (!v) return onlyNormal();
        // Vor 1.19 gibt es die Dateien nicht – feste klassische Liste, ohne etwas zu laden
        if (v.type === 'release' && cmpVersion(version, '1.19') < 0) return fallback();
        const meta = await fetchJson(v.url, { ttl: 24 * 3600e3 });
        if (!meta.downloads || !meta.downloads.server) return onlyNormal();
        tmp = path.join(P.tmp, `worldgen-${version}-${Date.now()}.jar`);
        await download(meta.downloads.server.url, tmp, { sha1: meta.downloads.server.sha1 });
        jar = tmp;
      }
      let res = await readPresets(jar);
      if (!res.levelTypes.length) res = cmpVersion(version, '1.19') < 0 ? fallback() : onlyNormal();
      await fsp.mkdir(CACHE, { recursive: true });
      await fsp.writeFile(cacheFile, JSON.stringify(res));
      return res;
    } catch (e) {
      console.warn('[Welt-Arten]', version, e.message);
      return onlyNormal(); // nichts merken – beim nächsten Mal neu versuchen
    } finally {
      // Die heruntergeladene Server-Datei wird nur zum Auslesen gebraucht – kein Datengrab
      if (tmp) await fsp.rm(tmp, { force: true }).catch(() => {});
    }
  })();
  inflight.set(version, job);
  try { return await job; } finally { inflight.delete(version); }
}

// Auswahl prüfen (nur was die Version wirklich kennt) und als { levelType, generatorSettings } speichern
async function resolve(version, choice) {
  if (!choice || !choice.levelType) return null;
  const o = await options(version);
  const lt = o.levelTypes.find((x) => x.id === choice.levelType);
  if (!lt || !lt.id || lt.id === 'default' || lt.id === 'minecraft:normal') return null; // Normal = nichts ändern
  const out = { levelType: lt.id, label: lt.label };
  if (choice.preset && /flat$/.test(lt.id)) {
    const p = o.flatPresets.find((x) => x.id === choice.preset);
    if (p) { out.generatorSettings = JSON.stringify(p.settings); out.label += ' – ' + p.label; }
  }
  return out;
}

// Vor dem Start: nur wenn die Welt noch nicht existiert, Welttyp in server.properties schreiben. Danach vergessen.
async function applyBeforeStart(inst) {
  const wg = inst.cfg.worldGen;
  if (!wg) return;
  const props = require('./properties');
  const file = path.join(inst.dir, 'server.properties');
  const p = await props.read(file).catch(() => ({}));
  const level = p['level-name'] || 'world';
  if (fs.existsSync(path.join(inst.dir, level, 'level.dat'))) {
    // Welt gibt es schon (z. B. hochgeladen) – nichts verändern
    inst.cfg.worldGen = null;
    require('../core/db').save();
    return;
  }
  const changes = { 'level-type': wg.levelType, 'generator-settings': wg.generatorSettings || '' };
  await props.update(file, changes);
  inst.panel(`Neue Welt: ${wg.label || wg.levelType}`);
  inst.cfg.worldGen = null; // nur beim ersten Start
  require('../core/db').save();
}

module.exports = { options, resolve, applyBeforeStart };
