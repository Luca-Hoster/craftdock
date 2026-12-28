'use strict';
// Alle unterstützten Server-Softwares. Versionen & Builds werden LIVE aus den offiziellen
// APIs geladen – neue Minecraft-Versionen tauchen automatisch auf, ohne Panel-Update.
const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const { spawn } = require('child_process');
const P = require('../core/paths');
const { fetchJson, download, cmpVersion } = require('../core/util');
const { base: api } = require('../core/apis');

// API-Adressen werden bei jedem Aufruf gelesen (änderbar unter Einstellungen → Allgemein)
const FILL = () => api('paper') + '/projects';
const byVersionDesc = (a, b) => cmpVersion(b.id, a.id);
const isStableMc = (v) => /^\d+(\.\d+)*$/.test(v);

// ---------- Hilfen ----------
// Downloads landen zuerst im Jar-Cache -> zweiter Server gleicher Version ist sofort da.
const loading = new Map(); // Ziel -> laufender Download: gleichzeitige Installationen laden nur einmal (1.10.0)
async function cached(key, url, fileName, ctx, opts = {}) {
  const dest = require('../core/util').safeJoin(P.jars, `${key}/${fileName}`); // nie aus dem Zwischenspeicher heraus (1.10.0)
  if (!fs.existsSync(dest) && loading.has(dest)) {
    ctx.log(`Lade ${fileName} herunter …`);
    await loading.get(dest);
  }
  if (!fs.existsSync(dest)) {
    ctx.log(`Lade ${fileName} herunter …`);
    let lastPct = -1;
    const job = download(url, dest, {
      ...opts,
      onProgress: (d, t) => {
        const pct = t ? Math.floor((d / t) * 100) : 0;
        if (pct !== lastPct) { lastPct = pct; ctx.progress && ctx.progress(pct, `${fileName} – ${(d / 1048576).toFixed(1)} MB`); }
      },
    });
    loading.set(dest, job);
    try { await job; } finally { loading.delete(dest); }
    ctx.log(`${fileName} heruntergeladen ✓ (${(fs.statSync(dest).size / 1048576).toFixed(1)} MB)`);
  } else {
    ctx.log(`${fileName} aus Cache ✓`);
  }
  return dest;
}
async function copyTo(src, dir, name) {
  await fsp.mkdir(dir, { recursive: true });
  await fsp.copyFile(src, path.join(dir, name));
}

function runJava(java, args, cwd, ctx) {
  return new Promise((resolve, reject) => {
    ctx.log(`> java ${args.join(' ')}`);
    const p = spawn(java, args, { cwd, windowsHide: true });
    const onData = (d) => String(d).split(/\r?\n/).filter(Boolean).forEach((l) => ctx.log(l, { raw: true }));
    p.stdout.on('data', onData);
    p.stderr.on('data', onData);
    p.on('error', reject);
    p.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`Installer beendet mit Code ${code}`))));
  });
}

// Liest die von Forge/NeoForge generierten run.bat / run.sh und extrahiert die Startargumente
async function argsFromRunScript(dir) {
  for (const f of process.platform === 'win32' ? ['run.bat', 'run.sh'] : ['run.sh', 'run.bat']) {
    let txt;
    try { txt = await fsp.readFile(path.join(dir, f), 'utf8'); } catch { continue; }
    const line = txt.split(/\r?\n/).find((l) => /^\s*java\s/.test(l));
    if (!line) continue;
    let args = line.trim().split(/\s+/).slice(1).filter((a) => !['%*', '"$@"', '$@', '@user_jvm_args.txt'].includes(a));
    // Windows-/Unix-Argumentdatei an das aktuelle System anpassen
    args = args.map((a) => {
      if (/^@libraries\/.*(win|unix)_args\.txt$/.test(a)) {
        const want = process.platform === 'win32' ? 'win_args.txt' : 'unix_args.txt';
        return a.replace(/(win|unix)_args\.txt$/, want);
      }
      return a;
    });
    if (args.length) return args;
  }
  return null;
}
async function findJar(dir, re) {
  const files = await fsp.readdir(dir).catch(() => []);
  return files.find((f) => re.test(f) && !/installer/i.test(f));
}

// ---------- Fill (PaperMC) ----------
function fillProvider(id, name, extra) {
  return {
    id, name, ...extra,
    async versions() {
      const j = await fetchJson(`${FILL()}/${id}`);
      const out = [];
      for (const group of Object.values(j.versions)) for (const v of group) out.push({ id: v, stable: !/(pre|rc|snapshot)/i.test(v) });
      return out;
    },
    async builds(version) {
      const b = await fetchJson(`${FILL()}/${id}/versions/${encodeURIComponent(version)}/builds`, { ttl: 5 * 60e3 });
      return b.map((x) => ({ id: String(x.id), stable: x.channel === 'STABLE', time: x.time, channel: x.channel, changes: (x.commits || []).slice(0, 5).map((c) => c.message.split('\n')[0]) }));
    },
    // Mindest-Java-Version direkt von PaperMC (z. B. Velocity 4.x braucht Java 25)
    async java(version) {
      const j = await fetchJson(`${FILL()}/${id}/versions/${encodeURIComponent(version)}`, { ttl: 24 * 3600e3 });
      return (j.version && j.version.java && j.version.java.version && j.version.java.version.minimum) || null;
    },
    async install(ctx) {
      const builds = await this.builds(ctx.version);
      if (!builds.length) throw new Error(`Keine Builds für ${name} ${ctx.version}`);
      const build = ctx.build || (builds.find((b) => b.stable) || builds[0]).id;
      const info = await fetchJson(`${FILL()}/${id}/versions/${encodeURIComponent(ctx.version)}/builds/${build}`, { ttl: 24 * 3600e3 });
      const dl = info.downloads['server:default'] || Object.values(info.downloads)[0];
      const src = await cached(`${id}/${ctx.version}/${build}`, dl.url, dl.name, ctx, { sha256: dl.checksums && dl.checksums.sha256 });
      await copyTo(src, ctx.dir, 'server.jar');
      return { build, launch: { jar: 'server.jar' } };
    },
  };
}

// ---------- Vanilla ----------
const vanilla = {
  id: 'vanilla', name: 'Vanilla', category: 'vanilla', color: '#6aa84f', tps: 'tick', addonKind: 'datapacks', modrinth: ['datapack'],
  description: 'Das offizielle Minecraft von Mojang – pur und unverändert.',
  async versions() {
    const m = await fetchJson(api('mojang') + '/mc/game/version_manifest_v2.json');
    return m.versions.filter((v) => v.type === 'release' || v.type === 'snapshot').map((v) => ({ id: v.id, stable: v.type === 'release', time: v.releaseTime }));
  },
  async builds(version) { return [{ id: version, stable: true }]; },
  async install(ctx) {
    const m = await fetchJson(api('mojang') + '/mc/game/version_manifest_v2.json');
    const v = m.versions.find((x) => x.id === ctx.version);
    if (!v) throw new Error('Unbekannte Version ' + ctx.version);
    const meta = await fetchJson(v.url, { ttl: 24 * 3600e3 });
    if (!meta.downloads || !meta.downloads.server) throw new Error(`Für ${ctx.version} gibt es keinen offiziellen Server`);
    const src = await cached(`vanilla/${ctx.version}`, meta.downloads.server.url, 'server.jar', ctx, { sha1: meta.downloads.server.sha1 });
    await copyTo(src, ctx.dir, 'server.jar');
    return { build: ctx.version, launch: { jar: 'server.jar' } };
  },
};

// ---------- Purpur ----------
const purpur = {
  id: 'purpur', name: 'Purpur', category: 'plugins', color: '#b57bff', tps: 'paper', addonKind: 'plugins', modrinth: ['purpur', 'paper', 'spigot', 'bukkit'],
  description: 'Paper-Fork mit hunderten zusätzlichen Einstellungen für Gameplay-Tuning.',
  async versions() {
    const j = await fetchJson(api('purpur') + '/purpur');
    return j.versions.slice().reverse().map((v) => ({ id: v, stable: true }));
  },
  async builds(version) {
    const j = await fetchJson(`${api('purpur')}/purpur/${version}`, { ttl: 5 * 60e3 });
    return j.builds.all.slice().reverse().map((b) => ({ id: b, stable: true }));
  },
  async install(ctx) {
    const build = ctx.build || (await this.builds(ctx.version))[0].id;
    const src = await cached(`purpur/${ctx.version}/${build}`, `${api('purpur')}/purpur/${ctx.version}/${build}/download`, `purpur-${ctx.version}-${build}.jar`, ctx);
    await copyTo(src, ctx.dir, 'server.jar');
    return { build, launch: { jar: 'server.jar' } };
  },
};

// ---------- Leaf ----------
// Prüfsumme einer GitHub-Datei („sha256:…“)
const ghSha = (a) => (/^sha256:([0-9a-f]{64})$/.exec(a.digest || '') || [])[1];
const leaf = {
  id: 'leaf', name: 'Leaf', category: 'plugins', color: '#4caf7a', tps: 'paper', addonKind: 'plugins', modrinth: ['paper', 'spigot', 'bukkit'],
  description: 'Hochoptimierter Paper-Fork mit asynchronen Features – für viele Spieler.',
  // Leafs eigene Download-Adresse gibt es nicht mehr; die Builds liegen auf GitHub, je Version der neueste (1.10.0)
  async releases() {
    const rel = await fetchJson(api('github') + '/repos/Winds-Studio/Leaf/releases?per_page=60', { ttl: 30 * 60e3 });
    const out = [];
    for (const r of rel) {
      const v = (/^ver-(\d[\w.-]*)$/.exec(r.tag_name) || [])[1];
      if (!v || r.draft) continue;
      const jars = (r.assets || []).filter((a) => a.name.startsWith(`leaf-${v}`) && a.name.endsWith('.jar'));
      const a = jars.find((x) => !/reobf|mojmap/.test(x.name)) || jars.find((x) => /mojmap/.test(x.name)) || jars[0];
      if (a) out.push({ mc: v, id: (/-(\d+)\.jar$/.exec(a.name.slice(`leaf-${v}`.length)) || [])[1] || '1', url: a.browser_download_url, file: a.name, sha256: ghSha(a), time: a.updated_at, prerelease: r.prerelease });
    }
    return out;
  },
  async versions() {
    return (await this.releases()).map((r) => ({ id: r.mc, stable: !r.prerelease })).sort(byVersionDesc);
  },
  async builds(version) {
    return (await this.releases()).filter((r) => r.mc === version).map((r) => ({ id: r.id, stable: !r.prerelease, time: r.time }));
  },
  async install(ctx) {
    const b = (await this.releases()).find((r) => r.mc === ctx.version);
    if (!b) throw new Error(`Keine Builds für Leaf ${ctx.version}`);
    const src = await cached(`leaf/${ctx.version}/${b.id}`, b.url, b.file, ctx, { sha256: b.sha256 });
    await copyTo(src, ctx.dir, 'server.jar');
    return { build: b.id, launch: { jar: 'server.jar' } };
  },
};

// ---------- Fabric ----------
const fabric = {
  id: 'fabric', name: 'Fabric', category: 'mods', color: '#dbb98a', tps: 'tick', addonKind: 'mods', modrinth: ['fabric'],
  description: 'Leichtgewichtiger Mod-Loader – schnell, aktuell, riesige Mod-Auswahl.',
  async versions() {
    const j = await fetchJson(api('fabric') + '/versions/game');
    return j.map((v) => ({ id: v.version, stable: v.stable }));
  },
  async builds() {
    const j = await fetchJson(api('fabric') + '/versions/loader');
    return j.map((v) => ({ id: v.version, stable: v.stable }));
  },
  async install(ctx) {
    const loader = ctx.build || (await this.builds()).find((b) => b.stable).id;
    const inst = (await fetchJson(api('fabric') + '/versions/installer')).find((x) => x.stable).version;
    const url = `${api('fabric')}/versions/loader/${ctx.version}/${loader}/${inst}/server/jar`;
    const src = await cached(`fabric/${ctx.version}/${loader}`, url, 'fabric-server-launch.jar', ctx);
    await copyTo(src, ctx.dir, 'fabric-server-launch.jar');
    // Vanilla-Server vorab laden (sonst lädt Fabric ihn beim ersten Start)
    try { await vanilla.install({ ...ctx, dir: ctx.dir }); } catch (e) { ctx.log('Hinweis: ' + e.message); }
    return { build: loader, launch: { jar: 'fabric-server-launch.jar' } };
  },
};

// ---------- Quilt ----------
const quilt = {
  id: 'quilt', name: 'Quilt', category: 'mods', color: '#9a6bd8', tps: 'tick', addonKind: 'mods', modrinth: ['quilt', 'fabric'],
  description: 'Community-Fork von Fabric, kompatibel mit den meisten Fabric-Mods.',
  async versions() {
    const j = await fetchJson(api('quilt') + '/versions/game');
    return j.map((v) => ({ id: v.version, stable: v.stable }));
  },
  async builds() {
    const j = await fetchJson(api('quilt') + '/versions/loader');
    return j.map((v) => ({ id: v.version, stable: !/beta|alpha|pre|rc/.test(v.version) }));
  },
  async install(ctx) {
    const loader = ctx.build || ((await this.builds()).find((b) => b.stable) || {}).id;
    const inst = (await fetchJson(api('quilt') + '/versions/installer'))[0];
    const src = await cached(`quilt-installer/${inst.version}`, inst.url, `quilt-installer-${inst.version}.jar`, ctx);
    const args = ['-jar', src, 'install', 'server', ctx.version];
    if (loader) args.push(loader);
    args.push('--download-server', `--install-dir=${ctx.dir}`);
    await runJava(ctx.java, args, ctx.dir, ctx);
    return { build: loader, launch: { jar: 'quilt-server-launch.jar' } };
  },
};

// ---------- Forge ----------
let forgeMetaCache = null;
async function forgeAll() {
  const xml = await fetchJson(api('forgeMaven') + '/net/minecraftforge/forge/maven-metadata.xml', { text: true, ttl: 30 * 60e3 });
  if (forgeMetaCache && forgeMetaCache.xml === xml) return forgeMetaCache.list;
  const list = [...xml.matchAll(/<version>([^<]+)<\/version>/g)].map((m) => m[1]);
  forgeMetaCache = { xml, list };
  return list;
}
const forge = {
  id: 'forge', name: 'Forge', category: 'mods', color: '#e0843c', tps: 'forge', addonKind: 'mods', modrinth: ['forge'],
  description: 'Der Klassiker unter den Mod-Loadern – für große Modpacks.',
  async versions() {
    const all = await forgeAll();
    const set = [...new Set(all.map((v) => v.split('-')[0]))];
    return set.map((v) => ({ id: v, stable: isStableMc(v) })).sort(byVersionDesc);
  },
  async builds(version) {
    const all = await forgeAll();
    const promos = (await fetchJson(api('forgeFiles') + '/net/minecraftforge/forge/promotions_slim.json')).promos;
    const rec = promos[`${version}-recommended`];
    return all.filter((v) => v.split('-')[0] === version).map((full) => {
      const fv = full.split('-')[1];
      return { id: full, label: fv, stable: fv === rec, recommended: fv === rec, latest: fv === promos[`${version}-latest`] };
    }).sort((a, b) => cmpVersion(b.label, a.label));
  },
  async install(ctx) {
    const builds = await this.builds(ctx.version);
    if (!builds.length) throw new Error(`Keine Forge-Builds für ${ctx.version}`);
    const full = ctx.build || (builds.find((b) => b.recommended) || builds[0]).id;
    const url = `${api('forgeMaven')}/net/minecraftforge/forge/${full}/forge-${full}-installer.jar`;
    const inst = await cached(`forge/${full}`, url, `forge-${full}-installer.jar`, ctx);
    await runJava(ctx.java, ['-jar', inst, '--installServer'], ctx.dir, ctx);
    await fsp.rm(path.join(ctx.dir, `forge-${full}-installer.jar.log`), { force: true }).catch(() => {});
    const args = await argsFromRunScript(ctx.dir);
    if (args) return { build: full, launch: { args } };
    const jar = await findJar(ctx.dir, /^forge-.*\.jar$/);
    if (!jar) throw new Error('Forge-Startdatei nicht gefunden');
    return { build: full, launch: { jar } };
  },
};

// ---------- NeoForge ----------
function neoMc(v) {
  const base = v.split(/[-+]/)[0].split('.');
  if (Number(base[0]) >= 26) return base[0] + '.' + base[1] + (base[2] && base[2] !== '0' ? '.' + base[2] : '');
  return '1.' + base[0] + (base[1] && base[1] !== '0' ? '.' + base[1] : '');
}
const neoforge = {
  id: 'neoforge', name: 'NeoForge', category: 'mods', color: '#e8a33d', tps: 'neoforge', addonKind: 'mods', modrinth: ['neoforge'],
  description: 'Moderner Forge-Nachfolger – Standard für aktuelle Modpacks.',
  async all() {
    const j = await fetchJson(api('neoforge') + '/api/maven/versions/releases/net/neoforged/neoforge');
    return j.versions.filter((v) => /^\d+\.\d+/.test(v) && !/craftmine|snapshot/i.test(v) && Number(v.split('.')[0]) >= 20);
  },
  async versions() {
    const all = await this.all();
    const map = new Map();
    for (const v of all) {
      const mc = neoMc(v);
      const stable = !/beta|alpha/.test(v);
      map.set(mc, (map.get(mc) || false) || stable);
    }
    return [...map].map(([id, stable]) => ({ id, stable: stable && isStableMc(id) })).sort(byVersionDesc);
  },
  async builds(version) {
    const all = await this.all();
    return all.filter((v) => neoMc(v) === version).map((v) => ({ id: v, stable: !/beta|alpha/.test(v) })).sort((a, b) => cmpVersion(b.id, a.id));
  },
  async install(ctx) {
    const builds = await this.builds(ctx.version);
    if (!builds.length) throw new Error(`Keine NeoForge-Builds für ${ctx.version}`);
    const v = ctx.build || (builds.find((b) => b.stable) || builds[0]).id;
    const url = `${api('neoforge')}/releases/net/neoforged/neoforge/${v}/neoforge-${v}-installer.jar`;
    const inst = await cached(`neoforge/${v}`, url, `neoforge-${v}-installer.jar`, ctx);
    await runJava(ctx.java, ['-jar', inst, '--installServer'], ctx.dir, ctx);
    const args = await argsFromRunScript(ctx.dir);
    if (!args) throw new Error('NeoForge-Startskript nicht gefunden');
    return { build: v, launch: { args } };
  },
};

// ---------- Spigot (BuildTools) ----------
const spigot = {
  id: 'spigot', name: 'Spigot', category: 'plugins', color: '#f0a33a', tps: 'paper', addonKind: 'plugins', modrinth: ['spigot', 'bukkit'],
  description: 'Klassische Bukkit-Implementierung. Wird lokal per BuildTools kompiliert (dauert einige Minuten).',
  async versions() {
    const html = await fetchJson(api('spigot') + '/versions/', { text: true });
    const vs = [...html.matchAll(/href="(\d+\.\d+(?:\.\d+)?)\.json"/g)].map((m) => m[1]);
    return [...new Set(vs)].map((id) => ({ id, stable: true })).sort(byVersionDesc);
  },
  async builds(version) { return [{ id: version, stable: true, label: 'BuildTools (neuester Stand)' }]; },
  async install(ctx) {
    const cacheJar = path.join(P.jars, 'spigot', ctx.version, `spigot-${ctx.version}.jar`);
    if (!fs.existsSync(cacheJar)) {
      const bt = path.join(P.jars, 'buildtools', 'BuildTools.jar');
      await download(api('spigot') + '/jenkins/job/BuildTools/lastSuccessfulBuild/artifact/target/BuildTools.jar', bt);
      const work = path.join(P.tmp, 'buildtools-' + Date.now());
      await fsp.mkdir(work, { recursive: true });
      ctx.log('Kompiliere Spigot mit BuildTools – das kann 3–10 Minuten dauern …');
      await runJava(ctx.java, ['-jar', bt, '--rev', ctx.version, '--output-dir', path.dirname(cacheJar)], work, ctx);
      await fsp.rm(work, { recursive: true, force: true }).catch(() => {});
    }
    await copyTo(cacheJar, ctx.dir, 'server.jar');
    return { build: ctx.version, launch: { jar: 'server.jar' } };
  },
};

// ---------- Mohist (Forge + Bukkit) ----------
const mohist = {
  id: 'mohist', name: 'Mohist', category: 'hybrid', color: '#3d9ee8', tps: 'paper', addonKind: 'both', modrinth: ['forge', 'spigot', 'bukkit', 'paper'],
  description: 'Hybrid: Forge-Mods UND Bukkit/Spigot-Plugins gleichzeitig.',
  async versions() {
    const j = await fetchJson(api('mohist') + '/project/mohist/versions');
    return j.map((v) => ({ id: v.name, stable: true })).sort(byVersionDesc);
  },
  async builds(version) {
    const j = await fetchJson(`${api('mohist')}/project/mohist/${version}/builds`, { ttl: 5 * 60e3 });
    return j.map((b) => ({ id: String(b.id), stable: true, time: b.build_date, sha256: b.file_sha256, label: `#${b.id}${b.loader && b.loader.forge_version ? ' · Forge ' + b.loader.forge_version : ''}` }));
  },
  async install(ctx) {
    const builds = await this.builds(ctx.version);
    const b = builds.find((x) => x.id === String(ctx.build)) || builds[0];
    const url = `${api('mohist')}/project/mohist/${ctx.version}/builds/${b.id}/download`;
    const src = await cached(`mohist/${ctx.version}/${b.id}`, url, `mohist-${ctx.version}-${b.id}.jar`, ctx, { sha256: b.sha256 });
    await copyTo(src, ctx.dir, 'server.jar');
    return { build: b.id, launch: { jar: 'server.jar' } };
  },
};

// ---------- Arclight (Forge/NeoForge/Fabric + Bukkit) ----------
const arclight = {
  id: 'arclight', name: 'Arclight', category: 'hybrid', color: '#5f7cf0', tps: 'paper', addonKind: 'both', modrinth: ['neoforge', 'forge', 'fabric', 'spigot', 'bukkit', 'paper'],
  description: 'Hybrid auf Basis von NeoForge/Forge/Fabric mit Bukkit-Plugin-Support.',
  async assets() {
    const rel = await fetchJson(api('github') + '/repos/IzzelAliz/Arclight/releases?per_page=40', { ttl: 60 * 60e3 });
    const out = [];
    for (const r of rel) for (const a of r.assets || []) {
      const m = a.name.match(/^arclight-(forge|neoforge|fabric)-(.+?)-(\d[\w.\-]*?)\.jar$/);
      if (m) out.push({ variant: m[1], mc: m[2], name: a.name, url: a.browser_download_url, time: a.updated_at, prerelease: r.prerelease });
    }
    return out;
  },
  async versions() {
    const a = await this.assets();
    return [...new Set(a.map((x) => x.mc))].map((id) => ({ id, stable: isStableMc(id) })).sort(byVersionDesc);
  },
  async builds(version) {
    const a = await this.assets();
    return a.filter((x) => x.mc === version).map((x) => ({ id: x.name, label: `${x.variant} · ${x.name.replace(/^arclight-\w+-[^-]+-/, '').replace('.jar', '')}`, stable: !x.prerelease, time: x.time }));
  },
  async install(ctx) {
    const a = (await this.assets()).filter((x) => x.mc === ctx.version);
    const pick = a.find((x) => x.name === ctx.build) || a[0];
    if (!pick) throw new Error('Keine Arclight-Datei für ' + ctx.version);
    const src = await cached(`arclight/${pick.name}`, pick.url, pick.name, ctx);
    await copyTo(src, ctx.dir, 'server.jar');
    return { build: pick.name, launch: { jar: 'server.jar' } };
  },
};

// ---------- SpongeVanilla ----------
const SPONGE = () => api('sponge') + '/groups/org.spongepowered/artifacts/spongevanilla';
const sponge = {
  id: 'sponge', name: 'SpongeVanilla', category: 'plugins', color: '#f7cf0d', tps: 'tick', addonKind: 'mods', modrinth: ['sponge'],
  description: 'Sponge-Plugin-Plattform auf Vanilla-Basis.',
  async versions() {
    const j = await fetchJson(SPONGE());
    return (j.tags.minecraft || []).map((v) => ({ id: v, stable: isStableMc(v) })).sort(byVersionDesc);
  },
  async builds(version) {
    const j = await fetchJson(`${SPONGE()}/versions?tags=minecraft:${version}&limit=15`, { ttl: 5 * 60e3 });
    return Object.entries(j.artifacts).map(([id, a]) => ({ id, stable: !!a.recommended }));
  },
  async install(ctx) {
    const b = ctx.build || (await this.builds(ctx.version))[0].id;
    const j = await fetchJson(`${SPONGE()}/versions/${b}`, { ttl: 24 * 3600e3 });
    const asset = j.assets.find((a) => a.classifier === 'universal' && a.extension === 'jar') || j.assets.find((a) => a.extension === 'jar' && !a.classifier);
    const src = await cached(`sponge/${b}`, asset.downloadUrl, `spongevanilla-${b}.jar`, ctx, { sha1: asset.sha1 });
    await copyTo(src, ctx.dir, 'server.jar');
    return { build: b, launch: { jar: 'server.jar' } };
  },
};

// ---------- BungeeCord ----------
const bungeecord = {
  id: 'bungeecord', name: 'BungeeCord', category: 'proxy', color: '#e8c33d', tps: 'none', proxy: true, addonKind: 'plugins', modrinth: ['bungeecord', 'waterfall'],
  description: 'Klassischer Proxy, um mehrere Server zu einem Netzwerk zu verbinden.',
  async versions() { return [{ id: 'latest', stable: true }]; },
  // BungeeCord ist vom Spigot-Jenkins zu GitHub umgezogen, Build-Nummern laufen weiter (1.10.0)
  async releases() {
    const rel = await fetchJson(api('github') + '/repos/SpigotMC/BungeeCord/releases?per_page=15', { ttl: 30 * 60e3 });
    return rel.map((r) => ({ n: (/^build\/b(\d+)$/.exec(r.tag_name) || [])[1], a: (r.assets || []).find((x) => x.name === 'BungeeCord.jar'), r })).filter((x) => x.n && x.a && !x.r.draft);
  },
  async builds() {
    return (await this.releases()).map((x) => ({ id: x.n, stable: !x.r.prerelease, time: x.r.published_at }));
  },
  async install(ctx) {
    const all = await this.releases();
    const b = all.find((x) => x.n === String(ctx.build)) || all[0];
    if (!b) throw new Error('Keine Builds für BungeeCord ' + ctx.version);
    const src = await cached(`bungeecord/${b.n}`, b.a.browser_download_url, 'BungeeCord.jar', ctx, { sha256: ghSha(b.a) });
    await copyTo(src, ctx.dir, 'server.jar');
    return { build: b.n, launch: { jar: 'server.jar' } };
  },
};

// ---------- Eigene JAR ----------
const custom = {
  id: 'custom', name: 'Eigene JAR', category: 'other', color: '#8e8e93', tps: 'auto', addonKind: 'plugins', modrinth: [],
  description: 'Eigene Server-JAR hochladen – für alles Exotische.',
  async versions() { return [{ id: 'custom', stable: true }]; },
  async builds() { return [{ id: 'custom', stable: true }]; },
  async install(ctx) { return { build: 'custom', launch: { jar: ctx.jarName || 'server.jar' } }; },
};

const list = [
  vanilla,
  fillProvider('paper', 'Paper', { category: 'plugins', color: '#4a90e2', tps: 'paper', addonKind: 'plugins', modrinth: ['paper', 'spigot', 'bukkit'], description: 'Der schnellste und beliebteste Plugin-Server – Empfehlung für die meisten.' }),
  purpur,
  fillProvider('folia', 'Folia', { category: 'plugins', color: '#35c46a', tps: 'folia', addonKind: 'plugins', modrinth: ['folia'], description: 'Paper mit regionalem Multithreading – für sehr viele Spieler. Nur Folia-kompatible Plugins!' }),
  leaf,
  spigot,
  fabric,
  quilt,
  forge,
  neoforge,
  mohist,
  arclight,
  sponge,
  fillProvider('velocity', 'Velocity', { category: 'proxy', color: '#1bb3c9', tps: 'none', proxy: true, addonKind: 'plugins', modrinth: ['velocity'], description: 'Moderner, schneller Proxy für Server-Netzwerke.' }),
  fillProvider('waterfall', 'Waterfall', { category: 'proxy', color: '#3a7bd5', tps: 'none', proxy: true, addonKind: 'plugins', modrinth: ['waterfall', 'bungeecord'], description: 'BungeeCord-Fork von PaperMC (eingestellt, aber stabil).' }),
  bungeecord,
  custom,
];
// Velocity-Snapshots als "instabil" markieren
const velocity = list.find((l) => l.id === 'velocity');
const vv = velocity.versions.bind(velocity);
velocity.versions = async () => (await vv()).map((v) => ({ ...v, stable: !/SNAPSHOT/i.test(v.id) }));

const byId = Object.fromEntries(list.map((l) => [l.id, l]));

function publicInfo(l) {
  return { id: l.id, name: l.name, category: l.category, color: l.color, description: l.description, proxy: !!l.proxy, addonKind: l.addonKind, tps: l.tps };
}

module.exports = { list, byId, publicInfo, neoMc, argsFromRunScript };
