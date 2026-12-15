'use strict';
// Adressen aller Hersteller-APIs an einer Stelle. Ändert ein Hersteller seine Adresse, lässt
// sie sich unter Einstellungen → Allgemein → Hersteller-APIs anpassen – ohne Panel-Update.
// Leerer/fehlender Eintrag = Standardadresse.
const db = require('./db');
const { UA } = require('./util');

const DEFAULTS = {
  mojang: { label: 'Mojang – Versionen & Java-Angaben', url: 'https://piston-meta.mojang.com', test: '/mc/game/version_manifest_v2.json', used: 'Vanilla, Java-Erkennung' },
  mojangProfiles: { label: 'Mojang – Spielerprofile', url: 'https://api.mojang.com', test: '/users/profiles/minecraft/Notch', used: 'Whitelist/OP/Bann bei gestopptem Server' },
  paper: { label: 'PaperMC (Fill)', url: 'https://fill.papermc.io/v3', test: '/projects/paper', used: 'Paper, Folia, Velocity, Waterfall' },
  purpur: { label: 'Purpur', url: 'https://api.purpurmc.org/v2', test: '/purpur', used: 'Purpur' },
  leaf: { label: 'Leaf', url: 'https://api.leafmc.one/v2', test: '/projects/leaf', used: 'Leaf' },
  fabric: { label: 'Fabric Meta', url: 'https://meta.fabricmc.net/v2', test: '/versions/game', used: 'Fabric' },
  quilt: { label: 'Quilt Meta', url: 'https://meta.quiltmc.org/v3', test: '/versions/game', used: 'Quilt' },
  forgeMaven: { label: 'Forge Maven', url: 'https://maven.minecraftforge.net', test: '/net/minecraftforge/forge/maven-metadata.xml', used: 'Forge (Versionen & Installer)' },
  forgeFiles: { label: 'Forge Promotions', url: 'https://files.minecraftforge.net', test: '/net/minecraftforge/forge/promotions_slim.json', used: 'Forge (empfohlene Builds)' },
  neoforge: { label: 'NeoForge Maven', url: 'https://maven.neoforged.net', test: '/api/maven/versions/releases/net/neoforged/neoforge', used: 'NeoForge' },
  spigot: { label: 'SpigotMC Hub', url: 'https://hub.spigotmc.org', test: '/versions/', used: 'Spigot (BuildTools), BungeeCord' },
  mohist: { label: 'MohistMC', url: 'https://api.mohistmc.com', test: '/project/mohist/versions', used: 'Mohist' },
  github: { label: 'GitHub API', url: 'https://api.github.com', test: '/repos/IzzelAliz/Arclight/releases?per_page=1', used: 'Arclight' },
  sponge: { label: 'SpongePowered', url: 'https://dl-api.spongepowered.org/v2', test: '/groups/org.spongepowered/artifacts/spongevanilla', used: 'SpongeVanilla' },
  modrinth: { label: 'Modrinth', url: 'https://api.modrinth.com/v2', test: '/tag/loader', used: 'Mods, Plugins, Modpacks' },
  adoptium: { label: 'Adoptium (Java)', url: 'https://api.adoptium.net/v3', test: '/info/available_releases', used: 'Java-Downloads (Eclipse Temurin)' },
};

const clean = (u) => String(u || '').trim().replace(/\/+$/, '');

function base(key) {
  const d = DEFAULTS[key];
  if (!d) throw new Error('Unbekannte API: ' + key);
  const custom = (db.data.settings.apis || {})[key];
  return clean(custom) || d.url;
}

function list() {
  const custom = db.data.settings.apis || {};
  return Object.entries(DEFAULTS).map(([key, d]) => ({ key, label: d.label, used: d.used, default: d.url, url: base(key), custom: !!clean(custom[key]) }));
}

// Nur http(s)-Adressen ohne Zugangsdaten/Query; leer = zurück auf Standard
function set(changes) {
  const out = { ...(db.data.settings.apis || {}) };
  for (const [key, val] of Object.entries(changes || {})) {
    if (!DEFAULTS[key]) continue;
    const u = clean(val);
    if (!u || u === DEFAULTS[key].url) { delete out[key]; continue; }
    let parsed;
    try { parsed = new URL(u); } catch { throw Object.assign(new Error(`${DEFAULTS[key].label}: ungültige Adresse`), { status: 400 }); }
    if (!/^https?:$/.test(parsed.protocol) || parsed.username || parsed.password || parsed.search || parsed.hash) {
      throw Object.assign(new Error(`${DEFAULTS[key].label}: bitte eine einfache http(s)-Adresse ohne ? oder # angeben`), { status: 400 });
    }
    out[key] = u;
  }
  db.data.settings.apis = out;
  db.save();
}

// Erreichbarkeit prüfen (ohne Cache)
async function test(key, url) {
  const d = DEFAULTS[key];
  if (!d) throw Object.assign(new Error('Unbekannte API'), { status: 400 });
  const target = clean(url) || base(key);
  const t0 = Date.now();
  try {
    const res = await fetch(target + d.test, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(10000) });
    return { ok: res.ok, status: res.status, ms: Date.now() - t0, url: target };
  } catch (e) {
    return { ok: false, status: 0, error: e.cause ? e.cause.code || e.message : e.message, ms: Date.now() - t0, url: target };
  }
}

module.exports = { DEFAULTS, base, list, set, test };
