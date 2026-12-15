#!/usr/bin/env node
// Sammelt alle sichtbaren Texte aus dem Code ein (für die englische Übersetzung, 1.7.0).
//   node scripts/i18n-extract.js            -> zeigt, was in web/i18n/en.json noch fehlt
//   node scripts/i18n-extract.js --json     -> fehlende Texte als JSON (Schlüssel = deutscher Text, Wert = "")
// `${…}` in Template-Strings wird zu {0}, {1} … (Muster). Nicht alles Gefundene ist sichtbar (z. B. interne
// Kennungen) – solche Einträge in en.json einfach mit gleichem Text übernehmen oder weglassen.
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const DIRS = ['web/js', 'src'];
const SKIP_LINE = /^\s*(import |\/\/|\*)|console\.(log|error|warn)|\blog\.(info|warn|error|debug)\(/;
// Nur das Argument direkt nach diesen Aufrufen überspringen (Vergleiche, Selektoren, Klassen) – nicht die ganze Zeile
const SKIP_BEFORE = /(\brequire\(\s*|\.(includes|startsWith|endsWith|test|match|split|replace|replaceAll|indexOf|querySelector|querySelectorAll|closest|addEventListener|removeEventListener|getAttribute|setAttribute|add|remove|toggle|contains|has|delete|getItem|setItem|removeItem|on|off|emit)\(\s*|[\w\])]\[\s*|===?\s*|!==?\s*|case\s+)$/;
const SKIP_FILES = /(icons|ansi|i18n)\.js$/;

function walk(dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else if (e.name.endsWith('.js') && !SKIP_FILES.test(e.name)) out.push(p);
  }
  return out;
}

// Ist das ein Text für Menschen (und keine Kennung, Klasse, URL, Dateiendung …)?
function visible(s) {
  const plain = s.replace(/\{\d\}/g, '').trim();
  if (plain.length < 2 || !/[A-Za-zÄÖÜäöüß]{2}/.test(plain)) return false;
  if (/^(https?:|\/|\.\/|\.\.\/|#|--|-[a-z]|\w+:\/\/)/.test(plain)) return false;     // URLs, Pfade, CSS-Variablen, Flags
  if (/^[a-z0-9]+([.#-][\w-]+)+$/i.test(plain) && !/\s/.test(plain) && (/[.#]/.test(plain) || /^[a-z0-9]/.test(plain))) return false;   // div.card, a.b-c, server.properties
  if (/^[a-z_][\w]*$/.test(plain)) return false;                                     // kleingeschriebene Kennungen
  if (/^[A-Z0-9_]+$/.test(plain)) return false;                                       // KONSTANTEN
  if (/^[\w-]+\/[\w./-]+$/.test(plain)) return false;                                 // mime/typen, pfade
  if (/[{};]\s*$|=>|\bfunction\b|^\s*<|\$\{/.test(plain)) return false;               // Code, HTML
  if (/\{\d\}\s[a-zäöüß.]{3,}|[a-zäöüß]{3,}\.?\s\{\d\}/.test(s)) return true;               // „{0} frei“, „von {0}“
  if (/^[a-z]+([A-Z][a-z0-9]*)+$/.test(plain)) return false;                          // camelCase
  // Ohne Leerzeichen nur echte Wörter: „Speichern“, „Backup-Regeln“, „Läuft…“ (keine Flags, Einheiten, Dateinamen)
  if (!/\s/.test(plain) && !/^[A-ZÄÖÜ][A-Za-zÄÖÜäöüß-]*[.…!?:)]?$/.test(plain) && !/[äöüÄÖÜß]/.test(plain)) return false;
  if (/^-[A-Za-z-]|^\d+(px|em|rem|%|ms|s)$|^[\w-]+\.(jar|json|zip|txt|yml|yaml|toml|properties|log|gz|png|js|css)$/i.test(plain)) return false;
  return true;
}

const found = new Map(); // text -> Set(dateien)
const STR = /'((?:[^'\\\n]|\\.)*)'|"((?:[^"\\\n]|\\.)*)"|`((?:[^`\\]|\\.|\$\{(?:[^{}]|\{[^{}]*\})*\})*)`/g;
for (const dir of DIRS) {
  for (const file of walk(path.join(ROOT, dir))) {
    const rel = path.relative(ROOT, file).replace(/\\/g, '/');
    const lines = fs.readFileSync(file, 'utf8').split('\n');
    lines.forEach((line, i) => {
      if (SKIP_LINE.test(line)) return;
      scanText(line, `${rel}:${i + 1}`);
    });
  }
}

// Sucht Texte in einer Zeile. Ausdrücke in `${…}` werden rekursiv mitgeprüft
// (z. B. `Build ${x}${y ? ' · installiert ' + d : ''}` → auch „· installiert“).
function scanText(line, where, depth = 0) {
  const re = new RegExp(STR.source, 'g');
  let m;
  while ((m = re.exec(line))) {
    if (SKIP_BEFORE.test(line.slice(0, m.index))) continue;
    let s;
    if (m[3] !== undefined) {
      let n = 0;
      const inner = [];
      s = m[3].replace(/\$\{((?:[^{}]|\{[^{}]*\})*)\}/g, (_, expr) => { inner.push(expr); return `{${n++}}`; });
      if (depth < 3) for (const expr of inner) scanText(expr, where, depth + 1);
      if (n > 9) continue;
    } else s = (m[1] !== undefined ? m[1] : m[2]);
    s = s.replace(/\\'/g, "'").replace(/\\"/g, '"').replace(/\\n/g, '\n').trim();
    if (!visible(s)) continue;
    if (!found.has(s)) found.set(s, new Set());
    found.get(s).add(where);
  }
}

let have = {};
try { have = JSON.parse(fs.readFileSync(path.join(ROOT, 'web/i18n/en.json'), 'utf8')); } catch {}
const missing = [...found.keys()].filter((k) => !(k in have)).sort((a, b) => a.localeCompare(b, 'de'));

if (process.argv.includes('--json')) {
  const o = {};
  for (const k of missing) o[k] = '';
  process.stdout.write(JSON.stringify(o, null, 1) + '\n');
} else if (process.argv.includes('--where-json')) {
  const o = {};
  for (const k of missing) o[k] = [...found.get(k)].slice(0, 3).join(', ');
  process.stdout.write(JSON.stringify(o, null, 1) + '\n');
} else if (process.argv.includes('--where')) {
  for (const k of missing) console.log(JSON.stringify(k), '<-', [...found.get(k)].slice(0, 3).join(', '));
} else {
  console.log(`${found.size} Texte gefunden, ${Object.keys(have).length} übersetzt, ${missing.length} fehlen.`);
  for (const k of missing.slice(0, 40)) console.log(' -', JSON.stringify(k));
}
