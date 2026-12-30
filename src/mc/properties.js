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
// Alle Steuerzeichen maskieren – ein \r würde Java sonst als Zeilenende lesen und eine neue Zeile einschleusen (1.8.0)
const escape = (v) => String(v).replace(/\\/g, '\\\\').replace(/\n/g, '\\n').replace(/\r/g, '\\r').replace(/\t/g, '\\t')
  .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, (c) => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'));
const KEY_RE = /^[A-Za-z0-9._-]{1,64}$/;

// Weltordner-Name: nur ein einfacher Ordnername im Server-Ordner – kein ../, kein Pfad (Sicherheitsprüfung 1.8.0)
const isLevelName = (v) => typeof v === 'string' && v.length > 0 && v.length <= 100 && !/[\/\\:*?"<>|\x00-\x1f]/.test(v) && !/^\.+$/.test(v.trim()) && v.trim() === v;
const levelOf = (p) => (isLevelName(p && p['level-name']) ? p['level-name'] : 'world');
async function read(file) {
  try { return parse(await fsp.readFile(file, 'utf8')); } catch { return {}; }
}

async function update(file, changes) {
  let text = '';
  try { text = await fsp.readFile(file, 'utf8'); } catch (e) { if (e.code !== 'ENOENT') throw e; } // nicht lesbar ist nicht leer
  const lines = text ? text.split(/\r?\n/) : ['#Minecraft server properties'];
  if ('level-name' in changes && !isLevelName(String(changes['level-name']))) throw Object.assign(new Error('Ungültiger Weltname – nur ein Ordnername ohne / \\ : oder ..'), { status: 400 });
  for (const k of Object.keys(changes)) if (!KEY_RE.test(k)) throw Object.assign(new Error(`Ungültiger Eintrag in server.properties: ${k.slice(0, 40)}`), { status: 400 });
  const left = { ...changes };
  const seen = new Set();
  for (let n = 0; n < lines.length; n++) {
    const line = lines[n];
    if (!line || /^\s*[#!]/.test(line)) continue;
    const i = line.search(/[=:]/);
    if (i < 0) continue;
    const k = line.slice(0, i).trim();
    if (seen.has(k)) { lines[n] = null; continue; } // doppelte Einträge eines geänderten Schlüssels entfernen (Java nimmt den letzten)
    if (k in left) {
      lines[n] = `${k}=${escape(left[k])}`;
      delete left[k];
      seen.add(k);
    }
  }
  for (let n = lines.length - 1; n >= 0; n--) if (lines[n] === null) lines.splice(n, 1);
  while (lines.length && lines[lines.length - 1] === '') lines.pop();
  for (const [k, v] of Object.entries(left)) lines.push(`${k}=${escape(v)}`);
  await require('../core/util').writeAtomic(file, lines.join('\n') + '\n');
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

module.exports = { isLevelName, levelOf, parse, read, update, SCHEMA };
