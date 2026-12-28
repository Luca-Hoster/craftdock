'use strict';
// Zeitzone des Panels (1.12.0). Leer = wie das Betriebssystem. Gilt für Zeitpläne, Backup-Ausdünnung und – als
// Java-Option – für die Logs der Minecraft-Server. Sommer-/Winterzeit steckt in Node und Java, kein Internet nötig.
const db = require('./db');

const ORIG = process.env.TZ || undefined;
const name = (tz) => new Intl.DateTimeFormat('en', tz ? { timeZone: tz } : {}).resolvedOptions().timeZone;
// Ungewöhnliche TZ-Werte (z. B. „CET-1CEST“) meldet Node als Etc/Unknown – dann Weltzeit anzeigen
const SYSTEM = (() => { try { return name(name()); } catch { return 'UTC'; } })();

// Geprüfter Name oder null. Der Name landet auf der Java-Befehlszeile, deshalb nur echte Zonen
function clean(tz) {
  if (tz === '' || tz == null) return '';
  if (typeof tz !== 'string') return null;
  if (!/^[A-Za-z][A-Za-z0-9_+\-/]{1,63}$/.test(tz)) return null;
  // resolvedOptions liefert den altbekannten Namen (z. B. Europe/Kiev) – den kennen auch ältere Java-Versionen
  try { return name(tz); } catch { return null; }
}
const current = () => clean(db.data.settings.timezone) || '';
const effective = () => current() || SYSTEM;

let changed = false;
function apply() {
  const tz = current();
  if (!tz && !changed) return; // nichts eingestellt: bestehende Installationen bleiben unberührt
  changed = true;
  if (tz) process.env.TZ = tz;
  else if (ORIG !== undefined) process.env.TZ = ORIG;
  else { process.env.TZ = SYSTEM; delete process.env.TZ; }
}

module.exports = { clean, current, effective, apply, SYSTEM };
