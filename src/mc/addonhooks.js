'use strict';
// Automatische Einrichtung beliebter Add-ons: eigene Ports pro Server (keine Konflikte bei
// mehreren Servern), BlueMap-Download-Zustimmung, Webkarten-Links im Panel.
const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const db = require('../core/db');

const HOOKS = {
  'simple-voice-chat': {
    port: { key: 'voice', start: 24454, udp: true, label: 'Voice Chat (UDP)' },
    dirs: ['plugins/voicechat', 'config/voicechat'],
    file: 'voicechat-server.properties',
    precreate: true,
    // Port + Bind-IP des Servers übernehmen (lokal = nur 127.0.0.1, keine Firewall-Abfrage)
    patch: (t, port, ip) => {
      let n = /^port=/m.test(t) ? t.replace(/^port=.*$/m, `port=${port}`) : t + `\nport=${port}\n`;
      if (ip) n = /^bind_address=/m.test(n) ? n.replace(/^bind_address=.*$/m, `bind_address=${ip}`) : n + `bind_address=${ip}\n`;
      return n;
    },
    restart: true,
  },
  bluemap: {
    port: { key: 'map', start: 8100, udp: false, label: 'BlueMap Web' },
    dirs: ['plugins/BlueMap', 'config/bluemap'],
    files: {
      'core.conf': (t) => t.replace(/accept-download:\s*false/, 'accept-download: true'),
      'webserver.conf': (t, port, ip) => {
        let n = t.replace(/^(\s*port:\s*)\d+/m, `$1${port}`);
        if (ip) n = /^\s*#?\s*ip:/m.test(n) ? n.replace(/^(\s*)#?\s*ip:.*$/m, `$1ip: "${ip}"`) : n + `\nip: "${ip}"\n`;
        return n;
      },
    },
    reload: 'bluemap reload',
    web: 'map',
  },
  squaremap: {
    port: { key: 'map', start: 8100, udp: false, label: 'squaremap Web' },
    dirs: ['plugins/squaremap', 'config/squaremap'],
    files: { 'config.yml': (t, port) => t.replace(/(internal-webserver:[\s\S]*?port:\s*)\d+/, `$1${port}`) },
    restart: true,
    web: 'map',
  },
  dynmap: {
    port: { key: 'map', start: 8100, udp: false, label: 'Dynmap Web' },
    dirs: ['plugins/dynmap', 'dynmap'],
    files: { 'configuration.txt': (t, port) => t.replace(/^webserver-port:\s*\d+/m, `webserver-port: ${port}`) },
    restart: true,
    web: 'map',
  },
  geyser: {
    port: { key: 'bedrock', start: 19132, udp: true, label: 'Bedrock (UDP)' },
    dirs: ['plugins/Geyser-Spigot', 'plugins/Geyser-Velocity', 'plugins/Geyser-BungeeCord', 'config/Geyser-Fabric', 'config/Geyser-NeoForge', 'config/geyser'],
    files: { 'config.yml': (t, port) => t.replace(/(bedrock:[\s\S]*?\n\s+port:\s*)\d+/, `$1${port}`) },
    restart: true,
  },
};

function hookForSlug(slug) {
  if (!slug) return null;
  if (slug.startsWith('geyser')) return ['geyser', HOOKS.geyser];
  return HOOKS[slug] ? [slug, HOOKS[slug]] : null;
}

async function ensurePort(inst, h) {
  const cfg = inst.cfg;
  cfg.extraPorts = cfg.extraPorts || {};
  if (!cfg.extraPorts[h.port.key]) {
    const { allocPort } = require('./manager');
    cfg.extraPorts[h.port.key] = await allocPort(h.port.start, { exceptId: null, udp: h.port.udp, avoid: [cfg.port, cfg.rconPort] });
    db.save();
    inst.panel(`${h.port.label}: Port ${cfg.extraPorts[h.port.key]} zugewiesen`);
  }
  return cfg.extraPorts[h.port.key];
}

// Wendet Patches an. Liefert true, wenn eine Datei geändert wurde.
async function applyHook(inst, name, h) {
  const port = await ensurePort(inst, h);
  let changed = false;
  const files = h.files || { [h.file]: h.patch };
  for (const d of h.dirs) {
    for (const [f, fn] of Object.entries(files)) {
      const abs = path.join(inst.dir, d, f);
      if (!fs.existsSync(abs)) continue;
      const t = await fsp.readFile(abs, 'utf8');
      const n = fn(t, port, inst.cfg.bindIp || '');
      if (n !== t) { await fsp.writeFile(abs, n); changed = true; }
    }
  }
  return changed;
}

// Nur Add-ons, deren Datei auch wirklich (aktiviert) im mods-/plugins-Ordner liegt – wurde die
// JAR im Dateimanager gelöscht oder deaktiviert, verschwinden Karten-Link & Co. automatisch.
async function installedHooks(inst) {
  let t = {};
  try { t = JSON.parse(await fsp.readFile(path.join(inst.dir, '.craftdock', 'addons.json'), 'utf8')); } catch {}
  const out = [];
  for (const a of Object.values(t)) {
    const h = hookForSlug(a.slug);
    if (!h || !a.folder || !a.file) continue;
    if (!fs.existsSync(path.join(inst.dir, a.folder, a.file))) continue;
    out.push({ ...a, hook: h });
  }
  return out;
}

async function afterInstall(inst, slug, folder) {
  const h = hookForSlug(slug);
  if (!h) return;
  const [name, hook] = h;
  const port = await ensurePort(inst, hook);
  if (hook.precreate) {
    const d = hook.dirs[folder === 'plugins' ? 0 : 1];
    const abs = path.join(inst.dir, d, hook.file);
    if (!fs.existsSync(abs)) {
      await fsp.mkdir(path.dirname(abs), { recursive: true });
      await fsp.writeFile(abs, `# Von CraftDock vorbereitet\nport=${port}\n${inst.cfg.bindIp ? `bind_address=${inst.cfg.bindIp}\n` : ''}`);
    }
  }
  await applyHook(inst, name, hook);
  if (inst.proc) inst.panel(`${slug} wurde installiert – ein Neustart ist nötig, damit es aktiv wird.`);
}

async function beforeStart(inst) {
  for (const a of await installedHooks(inst)) await applyHook(inst, a.hook[0], a.hook[1]).catch(() => {});
}

async function afterOnline(inst) {
  const hooks = await installedHooks(inst);
  if (!hooks.length) return;
  // Viele Add-ons erzeugen ihre Konfig erst beim ersten Start -> kurz warten
  await new Promise((r) => setTimeout(r, 15000));
  for (const a of hooks) {
    const [name, h] = a.hook;
    const changed = await applyHook(inst, name, h).catch(() => false);
    if (!changed || inst.state !== 'online') continue;
    if (h.reload) { try { inst.command(h.reload, 'CraftDock'); inst.panel(`${a.title}: Konfiguration automatisch eingerichtet ✓`); } catch {} }
    else if (h.restart) {
      inst.cfg.needsRestart = `${a.title} wurde eingerichtet (Port ${inst.cfg.extraPorts[h.port.key]}) – bitte einmal neu starten.`;
      db.save();
      inst.panel('ℹ ' + inst.cfg.needsRestart);
    }
  }
}

// Web-Links (z. B. BlueMap), die das Panel anzeigen/proxyen kann
async function webLinks(inst) {
  const out = [];
  for (const a of await installedHooks(inst)) {
    const h = a.hook[1];
    if (h.web && inst.cfg.extraPorts && inst.cfg.extraPorts[h.port.key]) out.push({ title: a.title, key: h.port.key, port: inst.cfg.extraPorts[h.port.key], icon: a.icon });
  }
  // Karten-Mod entfernt -> öffentliche Freigabe zurücknehmen (sonst wäre sie nach einer
  // Neuinstallation ungefragt wieder öffentlich)
  if (!out.some((w) => w.key === 'map') && inst.cfg.mapPublic) {
    inst.cfg.mapPublic = false;
    db.save();
  }
  mapCache.set(inst.id, { t: Date.now(), on: out.some((w) => w.key === 'map') });
  return out;
}

// Für den Karten-Proxy: ist (noch) eine Webkarte installiert? Kurz zwischengespeichert,
// weil eine Karte beim Laden hunderte Kacheln anfragt.
const mapCache = new Map();
async function mapActive(inst) {
  const c = mapCache.get(inst.id);
  if (c && Date.now() - c.t < 15e3) return c.on;
  return (await webLinks(inst)).some((w) => w.key === 'map');
}

module.exports = { afterInstall, beforeStart, afterOnline, webLinks, mapActive, HOOKS };
