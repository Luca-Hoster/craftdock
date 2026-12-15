'use strict';
// Übersetzung auf dem Server (1.7.0) – nur für Texte, die NICHT durch die Oberfläche laufen (Discord/Webhooks).
// Alles, was im Browser angezeigt wird (Fehlermeldungen, Mitteilungen, Crash-Doktor …), übersetzt der Browser selbst.
// Gleiche Wörterliste wie die Oberfläche: web/i18n/en.json (deutscher Text = Schlüssel, {0} = Platzhalter).
const fs = require('fs');
const path = require('path');

const FILE = path.join(__dirname, '..', '..', 'web', 'i18n', 'en.json');
let dict = null, patterns = [];

function load() {
  if (dict) return;
  dict = {};
  try {
    for (const [k, v] of Object.entries(JSON.parse(fs.readFileSync(FILE, 'utf8')))) {
      if (!v) continue;
      if (/\{\d\}/.test(k)) {
        const src = k.split(/(\{\d\})/).map((p) => (/^\{\d\}$/.test(p) ? '([\\s\\S]*?)' : p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))).join('');
        patterns.push({ lit: k.replace(/\{\d\}/g, '').length, n: (k.match(/\{\d\}/g) || []).length, re: new RegExp('^' + src + '$'), order: [...k.matchAll(/\{(\d)\}/g)].map((m) => Number(m[1])), out: v });
      } else dict[k] = v;
    }
    patterns.sort((a, b) => b.lit - a.lit || a.n - b.n);
  } catch {}
}

function translate(s) {
  const m = s.match(/^(\s*)([\s\S]*?)(\s*)$/);
  const core = m[2];
  if (dict[core] !== undefined) return m[1] + dict[core] + m[3];
  for (const p of patterns) {
    const r = core.match(p.re);
    if (!r) continue;
    const out = p.out.replace(/\{(\d)\}/g, (x, i) => {
      const idx = p.order.indexOf(Number(i));
      const v = idx >= 0 ? r[idx + 1] : x;
      return v && v !== core ? translate(v) : v;
    });
    return m[1] + out + m[3];
  }
  return s;
}

// Text in die Panel-Standardsprache bringen (Einstellungen → Allgemein → Standardsprache)
// lang leer = Standardsprache aus der Datenbank (erst dann wird sie geladen – die Kommandozeile gibt die Sprache selbst an)
function tr(s, lang) {
  if (lang === undefined) lang = require('./db').data.settings.lang || 'de';
  if (lang !== 'en' || typeof s !== 'string' || !s) return s;
  load();
  return translate(s);
}

module.exports = { tr };
