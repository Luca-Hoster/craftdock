#!/usr/bin/env node
// Prüft eine englische Wörterliste (1.7.0): node scripts/i18n-check.js [datei.json ...]   (Standard: web/i18n/en.json)
// Meldet: leere Werte, falsche/fehlende Platzhalter {0}, verbliebene deutsche Wörter/Zeichen,
// deutlich zu lange Übersetzungen (Platz am Handy), deutsche Anführungszeichen, geänderte Zeilenumbrüche.
const fs = require('fs');
const path = require('path');

const files = process.argv.slice(2).filter((a) => !a.startsWith('--'));
if (!files.length) files.push(path.join(__dirname, '..', 'web', 'i18n', 'en.json'));
const GERMAN = /[äöüÄÖÜß„]|\b(der|die|das|und|nicht|mit|für|wird|werden|wurde|ist|sind|ein|eine|einen|kein|keine|noch|oder|auf|bei|beim|vom|zum|zur|dem|den|des|auch|nur|bitte|jetzt|alle|wenn|dann|hier|schon|Sekunden|Minuten|Stunden|Tage|Datei|Dateien|Speicher|Fehler|Einstellungen|Benutzer|Spieler|Welt|Sicherung|herunterladen|löschen|speichern)\b/;
const ph = (s) => (s.match(/\{\d\}/g) || []).sort().join('');

let problems = 0, total = 0;
for (const f of files) {
  let o;
  try { o = JSON.parse(fs.readFileSync(f, 'utf8')); } catch (e) { console.log(`${f}: KEIN GÜLTIGES JSON – ${e.message}`); problems++; continue; }
  for (const [k, v] of Object.entries(o)) {
    total++;
    const issues = [];
    if (k !== k.trim()) issues.push('Leerzeichen am Rand – der Schlüssel wird so nie gefunden'); // 1.12.3
    if (typeof v !== 'string' || !v.trim()) issues.push('leer');
    else {
      if (ph(k) !== ph(v)) issues.push(`Platzhalter ${ph(k) || '-'} → ${ph(v) || '-'}`);
      // deutsche Wörter nur melden, wenn der Text übersetzt werden sollte (also selbst nicht gleich geblieben ist)
      const g = v.match(GERMAN);
      if (g && v !== k) issues.push(`deutsch? „${g[0]}“`);
      if (v === k && GERMAN.test(k)) issues.push('unverändert, aber deutsch');
      if (v.length > Math.max(k.length * 1.5, k.length + 25)) issues.push(`lang ${k.length}→${v.length}`);
      if ((k.match(/\n/g) || []).length !== (v.match(/\n/g) || []).length) issues.push('Zeilenumbrüche');
    }
    if (issues.length) { problems++; console.log(`${JSON.stringify(k).slice(0, 80)}\n   → ${JSON.stringify(v).slice(0, 100)}\n   ! ${issues.join(' · ')}`); }
  }
}
console.log(`\n${total} Einträge geprüft, ${problems} auffällig.`);
