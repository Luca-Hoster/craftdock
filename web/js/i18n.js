// Sprache (Deutsch / Englisch, 1.7.0)
// Der deutsche Text bleibt im Code stehen und ist gleichzeitig der Schlüssel. h() (ui.js) schickt jeden Text
// und title/placeholder/aria-label durch t(). Steht ein Text nicht in der Wörterliste, bleibt er deutsch –
// es geht also nie etwas kaputt, schlimmstenfalls bleibt ein Wort unübersetzt.
// Wörterliste: web/i18n/en.json  { "Deutscher Text": "English text", "Reicht noch ca. {0} Tage": "About {0} days left" }
// Einträge mit {0}, {1} … sind Muster für Texte mit Zahlen/Namen (aus `${…}` im Code).

let lang = 'de';
let dict = null;      // exakte Einträge
let patterns = [];    // [{ re, out }]
const cache = new Map();

export const LANGS = [{ value: 'de', label: 'Deutsch' }, { value: 'en', label: 'English' }];
export const getLang = () => lang;
// Sprach-Schalter für die Hilfsskripte auf dem Server (setup-power.sh / setup-smart.sh)
export const langFlag = () => (lang === 'en' ? ' --en' : ' --de');
export const locale = () => (lang === 'en' ? 'en-GB' : 'de-DE');

export async function setLang(l) {
  lang = l === 'en' ? 'en' : 'de';
  document.documentElement.lang = lang;
  cache.clear();
  if (lang === 'de' || dict) return;
  try {
    const r = await fetch(new URL('../i18n/en.json', import.meta.url));
    const raw = await r.json();
    dict = {};
    patterns = [];
    for (const [k, v] of Object.entries(raw)) {
      if (!v) continue;
      if (/\{\d\}/.test(k)) {
        // Muster: {0} passt auf beliebigen Text (so kurz wie möglich), der Rest wörtlich
        const src = k.split(/(\{\d\})/).map((p) => (/^\{\d\}$/.test(p) ? '([\\s\\S]*?)' : p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))).join('');
        const order = [...k.matchAll(/\{(\d)\}/g)].map((m) => Number(m[1]));
        patterns.push({ lit: k.replace(/\{\d\}/g, '').length, n: (k.match(/\{\d\}/g) || []).length, re: new RegExp('^' + src + '$'), order, out: v });
      } else dict[k] = v;
    }
    // Muster mit mehr festem Text zuerst – sie sind genauer (bei Gleichstand: weniger Platzhalter)
    patterns.sort((a, b) => b.lit - a.lit || a.n - b.n);
  } catch { dict = {}; patterns = []; }
}

// Übersetzt einen Text. Leerzeichen am Anfang/Ende bleiben erhalten.
// Mehrteilige Texte („A · B · C“, z. B. Mitteilungen vom Server) Stück für Stück übersetzen
export const tParts = (s) => (typeof s === 'string' && s.includes(' · ') ? s.split(' · ').map((x) => t(x)).join(' · ') : s);

export function t(s, ...args) {
  if (typeof s !== 'string') return s;
  let out = s;
  if (lang !== 'de' && dict && s.length < 5000 && /[A-Za-zÄÖÜäöüß]/.test(s)) {
    const hit = cache.get(s);
    if (hit !== undefined) out = hit;
    else {
      out = translate(s);
      if (cache.size > 5000) cache.clear();
      cache.set(s, out);
    }
  }
  // t('… {0} …', wert) – Platzhalter direkt füllen
  return args.length ? out.replace(/\{(\d)\}/g, (m, i) => (args[i] !== undefined ? args[i] : m)) : out;
}

function translate(s) {
  const m = s.match(/^(\s*)([\s\S]*?)(\s*)$/);
  const core = m[2];
  if (!core) return s;
  if (dict[core] !== undefined) return m[1] + dict[core] + m[3];
  for (const p of patterns) {
    const r = core.match(p.re);
    if (!r) continue;
    // Eingesetzte Teile selbst auch übersetzen (z. B. „vor 5 Min“ in einem längeren Satz)
    const parts = p.order.map((_, i) => r[i + 1]);
    const out = p.out.replace(/\{(\d)\}/g, (x, i) => {
      const idx = p.order.indexOf(Number(i));
      const v = idx >= 0 ? parts[idx] : x;
      return v && v !== core ? translate(v) : v;
    });
    return m[1] + out + m[3];
  }
  return s;
}
