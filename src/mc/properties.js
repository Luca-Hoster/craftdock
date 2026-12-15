'use strict';
// server.properties lesen/schreiben, dabei Kommentare & Reihenfolge erhalten.
const fsp = require('fs/promises');

function parse(text) {
  const out = {};
  for (const line of text.split(/\r?\n/)) {
    if (!line || /^\s*[#!]/.test(line)) continue;
    const i = line.search(/[=:]/);
    if (i < 0) continue;
    out[line.slice(0, i).trim()] = unescape(line.slice(i + 1));
  }
  return out;
}
const unescape = (v) => v.replace(/\\:/g, ':').replace(/\\=/g, '=').replace(/\\\\/g, '\\');
const escape = (v) => String(v).replace(/\\/g, '\\\\').replace(/\n/g, '\\n');

async function read(file) {
  try { return parse(await fsp.readFile(file, 'utf8')); } catch { return {}; }
}

async function update(file, changes) {
  let text = '';
  try { text = await fsp.readFile(file, 'utf8'); } catch {}
  const lines = text ? text.split(/\r?\n/) : ['#Minecraft server properties'];
  const left = { ...changes };
  for (let n = 0; n < lines.length; n++) {
    const line = lines[n];
    if (!line || /^\s*[#!]/.test(line)) continue;
    const i = line.search(/[=:]/);
    if (i < 0) continue;
    const k = line.slice(0, i).trim();
    if (k in left) {
      lines[n] = `${k}=${escape(left[k])}`;
      delete left[k];
    }
  }
  while (lines.length && lines[lines.length - 1] === '') lines.pop();
  for (const [k, v] of Object.entries(left)) lines.push(`${k}=${escape(v)}`);
  await fsp.writeFile(file, lines.join('\n') + '\n');
}

// Metadaten für den grafischen Editor
const SCHEMA = [
  { group: 'Allgemein', items: [
    ['motd', 'text', 'Server-Beschreibung (MOTD)', 'Wird in der Serverliste angezeigt. § für Farben.'],
    ['max-players', 'number', 'Maximale Spieler', '', { min: 1, max: 1000 }],
    ['gamemode', 'select', 'Spielmodus', '', { options: ['survival', 'creative', 'adventure', 'spectator'] }],
    ['difficulty', 'select', 'Schwierigkeit', '', { options: ['peaceful', 'easy', 'normal', 'hard'] }],
    ['hardcore', 'bool', 'Hardcore', 'Ein Leben – bei Tod Zuschauermodus.'],
    ['pvp', 'bool', 'PvP', 'Spieler können sich gegenseitig schaden.'],
    ['force-gamemode', 'bool', 'Spielmodus erzwingen', 'Spieler bekommen beim Beitreten immer den Standard-Spielmodus.'],
    ['allow-flight', 'bool', 'Fliegen erlauben', 'Wichtig für Mods/Plugins mit Flug (verhindert Kicks).'],
  ]},
  { group: 'Welt', items: [
    ['level-name', 'text', 'Weltordner', ''],
    ['level-seed', 'text', 'Seed', 'Leer = zufällig. Nur bei neuer Welt wirksam.'],
    ['level-type', 'select', 'Welttyp', '', { options: ['minecraft:normal', 'minecraft:flat', 'minecraft:large_biomes', 'minecraft:amplified', 'minecraft:single_biome_surface'] }],
    ['generate-structures', 'bool', 'Strukturen generieren', 'Dörfer, Tempel, …'],
    ['spawn-protection', 'number', 'Spawn-Schutz (Blöcke)', '0 = aus', { min: 0, max: 256 }],
    ['view-distance', 'range', 'Sichtweite (Chunks)', 'Größer = schöner, aber mehr Last.', { min: 2, max: 32 }],
    ['simulation-distance', 'range', 'Simulationsdistanz (Chunks)', 'Bereich, in dem Dinge ticken.', { min: 2, max: 32 }],
    ['max-world-size', 'number', 'Maximale Weltgröße', '', { min: 1, max: 29999984 }],
    ['allow-nether', 'bool', 'Nether erlauben', ''],
    ['spawn-monsters', 'bool', 'Monster spawnen', ''],
    ['spawn-animals', 'bool', 'Tiere spawnen', ''],
    ['spawn-npcs', 'bool', 'Dorfbewohner spawnen', ''],
  ]},
  { group: 'Zugang & Sicherheit', items: [
    ['online-mode', 'bool', 'Online-Modus', 'Prüft Accounts bei Mojang. Nur bei Proxy-Netzwerken ausschalten!'],
    ['white-list', 'bool', 'Whitelist', 'Nur freigegebene Spieler dürfen beitreten.'],
    ['enforce-whitelist', 'bool', 'Whitelist durchsetzen', 'Nicht freigegebene Spieler werden beim Neuladen gekickt.'],
    ['enforce-secure-profile', 'bool', 'Signierte Chats erzwingen', ''],
    ['op-permission-level', 'range', 'OP-Berechtigungsstufe', '', { min: 1, max: 4 }],
    ['player-idle-timeout', 'number', 'AFK-Kick nach Minuten', '0 = nie', { min: 0, max: 1440 }],
    ['hide-online-players', 'bool', 'Online-Spieler verbergen', ''],
  ]},
  { group: 'Netzwerk & Leistung', items: [
    ['server-port', 'number', 'Port', 'Ändern unter Einstellungen → Netzwerk (CraftDock prüft, dass kein anderer Server ihn nutzt).', { min: 1, max: 65535, locked: true }],
    ['server-ip', 'text', 'Bind-IP', 'Leer = alle Netzwerkkarten.'],
    ['network-compression-threshold', 'number', 'Kompressionsschwelle', '', { min: -1, max: 65535 }],
    ['max-tick-time', 'number', 'Watchdog (ms)', '-1 = aus. Verhindert Absturz bei langen Ticks.', { min: -1 }],
    ['rate-limit', 'number', 'Paket-Limit', '0 = aus', { min: 0 }],
    ['sync-chunk-writes', 'bool', 'Synchrone Chunk-Speicherung', 'Aus = schneller, minimal riskanter.'],
    ['enable-status', 'bool', 'In Serverliste sichtbar', ''],
    ['enable-query', 'bool', 'Query aktivieren', ''],
    ['resource-pack', 'text', 'Ressourcenpaket-URL', ''],
    ['require-resource-pack', 'bool', 'Ressourcenpaket erzwingen', ''],
  ]},
];

module.exports = { parse, read, update, SCHEMA };
