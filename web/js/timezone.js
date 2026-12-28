// Auswahl der Zeitzone (1.12.0): Man sucht nach dem Land oder einer Stadt, nicht nach „Europe/Berlin“.
// Benutzt im Einrichtungsassistenten und unter Einstellungen → Allgemein.
import { h, ic, mount, sheet } from './ui.js';
import { t, getLang } from './i18n.js';
import { fmt, offsetOf, deviceZone, listed } from './zone.js';
import { ZONES, CITY_DE, CITY_EN, ALIAS } from './tzdata.js';

const text = (s) => document.createTextNode(String(s)); // Orts- und Ländernamen nie übersetzen
const SIGNS = /[^\p{L}\p{N}]+/gu; // Punkte, Bindestriche und Schrägstriche spielen beim Suchen keine Rolle
const plain = (s) => s.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/ß/g, 'ss').replace(SIGNS, ' ').trim();
const umlaut = (s) => s.toLowerCase().replace(/ä/g, 'ae').replace(/ö/g, 'oe').replace(/ü/g, 'ue').replace(/ß/g, 'ss').replace(SIGNS, ' ').trim();
const cityEn = (tz) => tz.split('/').pop().replace(/_/g, ' ');
const city = (tz, lang = getLang()) => { const c = cityEn(tz); return (lang === 'de' ? CITY_DE[c] : CITY_EN[c]) || c; };
const names = {};
function country(cc, lang = getLang()) {
  try { return (names[lang] ||= new Intl.DisplayNames([lang], { type: 'region' })).of(cc) || cc; } catch { return cc; }
}
export function utc(tz, now = Date.now()) {
  const m = Math.round(offsetOf(now, tz) / 60e3), a = Math.abs(m);
  return 'UTC' + (m ? (m < 0 ? '−' : '+') + Math.floor(a / 60) + (a % 60 ? ':' + String(a % 60).padStart(2, '0') : '') : '');
}
// { title, sub } für eine Zone, z. B. „Deutschland“ / „Berlin“
export function zoneName(tz) {
  tz = listed(tz);
  if (!tz.includes('/') || tz.startsWith('Etc/')) return { title: offsetOf(Date.now(), tz) ? utc(tz) : t('Weltzeit'), sub: '' };
  const z = ZONES.find((x) => x.tz === tz) || ZONES.find((x) => x.more.includes(cityEn(tz)));
  return z ? { title: country(z.cc), sub: city(tz) } : { title: city(tz), sub: '' };
}

// Gezeichnete Uhr mit der Ortszeit; nachts dunkel
function face(tz, size, now = Date.now()) {
  const m = ((Math.floor((now + offsetOf(now, tz)) / 60e3) % 1440) + 1440) % 1440;
  const hand = (deg, len, w) => `<line x1="20" y1="20" x2="${(20 + Math.sin(deg * Math.PI / 180) * len).toFixed(2)}" y2="${(20 - Math.cos(deg * Math.PI / 180) * len).toFixed(2)}" stroke-width="${w}"/>`;
  const el = h('span.tz-face' + (m < 360 || m >= 1200 ? '.night' : ''), { style: { width: size + 'px', height: size + 'px' }, 'aria-hidden': 'true' });
  el.innerHTML = `<svg viewBox="0 0 40 40"><circle cx="20" cy="20" r="18.5"/>${[0, 90, 180, 270].map((d) => `<line class="tick" x1="20" y1="4.5" x2="20" y2="7" transform="rotate(${d} 20 20)"/>`).join('')}${hand(m / 2, 8.5, 2.6)}${hand(m % 60 * 6, 12.5, 2)}<circle class="dot" cx="20" cy="20" r="1.8"/></svg>`;
  return el;
}

// Karte mit laufender Uhr und „Ändern“. system = Zone des Servers, wenn nichts eingestellt ist
export function zoneCard({ tz, system = 'UTC', onPick, canDefault = false }) {
  const real = tz || system, n = zoneName(real);
  const faceBox = h('span'), clock = h('b.tz-time.tnum');
  const tick = () => { mount(faceBox, face(real, 58)); clock.textContent = fmt(Date.now(), { hour: '2-digit', minute: '2-digit' }, real); };
  tick();
  const el = h('div.tz-card', {}, faceBox,
    h('div.tz-what', {}, h('b.tz-title', {}, text(n.title)),
      h('div.small.muted', {}, text([n.sub, utc(real)].filter(Boolean).join(' · ')), tz ? null : h('span', {}, text(' · '), 'Einstellung des Servers'))),
    clock,
    h('button.btn', { onclick: () => pickZone({ tz, system, canDefault, onPick }) }, ic('search'), 'Ort ändern'));
  const timer = setInterval(() => (el.isConnected ? tick() : clearInterval(timer)), 5000);
  return el;
}

function pickZone({ tz, system, canDefault, onPick }) {
  const now = Date.now(), device = deviceZone(), other = getLang() === 'de' ? 'en' : 'de';
  const words = (s) => [...new Set([plain(s), umlaut(s)])];
  const all = ZONES.map((z) => ({
    ...z, title: country(z.cc), city: city(z.tz),
    names: [country(z.cc), country(z.cc, other), city(z.tz), city(z.tz, other), cityEn(z.tz), ...(ALIAS[z.cc] || '').split(' ')].filter(Boolean).flatMap(words),
    places: z.more.map((m) => [m, m.split('/').flatMap(words)]),
  })).sort((a, b) => a.title.localeCompare(b.title, getLang()));
  const count = {};
  for (const z of all) count[z.cc] = (count[z.cc] || 0) + 1;
  const list = h('div.tz-list', { role: 'listbox', 'aria-label': 'Ort' });
  const input = h('input.input.lg', { type: 'search', placeholder: 'Land oder Stadt suchen', autocomplete: 'off', spellcheck: false, 'aria-label': 'Land oder Stadt suchen' });
  let s;
  const refocus = () => { const b = document.querySelector('.tz-card .btn'); if (b) b.focus({ preventScroll: true }); };
  const choose = async (v) => { s.close(); if (v !== tz) await onPick(v); refocus(); };
  const row = (v, title, sub, note) => {
    const real = v || system, on = v === tz;
    return h('button.tz-row' + (on ? '.on' : ''), { type: 'button', role: 'option', 'aria-selected': on ? 'true' : 'false', onclick: () => choose(v) }, face(real, 34, now),
      h('span.tz-what', {}, h('b', {}, title), sub ? h('span.small.muted', {}, sub) : null),
      h('span.tz-right', {}, h('b.tnum', {}, text(fmt(now, { hour: '2-digit', minute: '2-digit' }, real))), h('span.tiny.muted', {}, note || text(utc(real, now)))),
      h('span.tz-check', {}, on ? ic('check') : null));
  };
  // Land mit mehreren Uhrzeiten: Stadt groß, Land klein
  const zoneRow = (z, place) => row(z.tz === zoneOf(tz) ? tz : z.tz, text(count[z.cc] > 1 ? place || z.city : z.title),
    count[z.cc] > 1 ? [text(z.title), place ? [text(' · '), h('span', {}, `Zeit wie ${z.city}`)] : null] : text(place || z.city));
  const countryRow = (z) => {
    const on = all.some((x) => x.cc === z.cc && x.tz === zoneOf(tz));
    return h('button.tz-row' + (on ? '.on' : ''), { type: 'button', role: 'option', 'aria-selected': on ? 'true' : 'false', 'data-cc': z.cc, onclick: () => cities(z) }, face(z.tz, 34, now),
      h('span.tz-what', {}, h('b', {}, text(z.title)), h('span.small.muted', {}, `${count[z.cc]} Uhrzeiten – Ort wählen`)), h('span.tz-check.go', {}, ic('chevronRight')));
  };
  function cities(z) {
    list.scrollTop = 0;
    mount(list, h('button.tz-back', { type: 'button', onclick: () => {
      draw();
      const b = list.querySelector(`[data-cc="${z.cc}"]`);
      if (b) { b.scrollIntoView({ block: 'center' }); b.focus({ preventScroll: true }); }
    } }, ic('chevronLeft'), 'Alle Länder'), h('div.tz-label', {}, text(z.title)),
    all.filter((x) => x.cc === z.cc).map((x) => row(x.tz === zoneOf(tz) ? tz : x.tz, text(x.city), x.more.length ? text(x.more.slice(0, 2).map(shown).join(', ')) : null)));
    (list.querySelector('.tz-row.on') || list.querySelector('.tz-row')).focus({ preventScroll: true });
  }
  // Eingestellte Zone, die in der Liste unter einer anderen Stadt steht (z. B. Detroit unter New York)
  const zoneOf = (v) => (v && !ZONES.some((z) => z.tz === v) ? (ZONES.find((z) => z.more.includes(cityEn(v))) || {}).tz : v);
  const label = (s2) => h('div.tz-label', {}, s2);
  let sure = false; // Eingabetaste wählt nur, wenn der Treffer eindeutig ist
  function draw() {
    const q = plain(input.value) ? input.value.trim() : '';
    clear.hidden = !input.value;
    list.scrollTop = 0;
    if (!q) {
      const d = zoneName(device), cur = tz && tz !== device ? zoneName(tz) : null;
      return mount(list, cur ? [label('Ausgewählt'), row(tz, text(cur.title), text(cur.sub || utc(tz, now)))] : null, label('Automatisch erkannt'), row(device, text(d.title), text(d.sub || utc(device, now))),
        canDefault ? row('', 'Einstellung des Servers', text(zoneName(system).title)) : null,
        label('Alle Länder'), all.filter((z, i) => !i || all[i - 1].cc !== z.cc).map((z) => (count[z.cc] > 1 ? countryRow(z) : zoneRow(z))));
    }
    const qs = words(q), parts = qs.map((x) => x.split(' '));
    // 0 = genau so, 1 = fängt so an, 2 = ein Wort darin fängt so an, 5 = mittendrin
    const rate = (names, x) => names.reduce((m, n) => Math.min(m, n === x ? 0 : n.startsWith(x) ? 1 : (' ' + n).includes(' ' + x) ? 2 : x.length > 2 && n.includes(x) ? 5 : 9), 9);
    const best = (names) => Math.min(...qs.map((x) => rate(names, x)));
    let found = [];
    const o = /^(?:utc|gmt)\s*([+−-])\s*(\d{1,2})(?::?(\d\d))?$/i.exec(q);
    const byOffset = o ? (o[1] === '+' ? 1 : -1) * (o[2] * 60 + +(o[3] || 0)) : null;
    for (const z of all) {
      if (o) { if (Math.round(offsetOf(now, z.tz) / 60e3) === byOffset) found.push([1, z]); continue; }
      let points = plain(z.tz) === qs[0] || plain(listed(q)) === plain(z.tz) ? 0 : best(z.names), place;
      for (const [m, names] of z.places) { const p = best(names) + 0.5; if (p < points) { points = p; place = shown(m); } }
      // Mehrere Wörter, z. B. „Los Angeles, USA“: Jedes muss passen
      if (points > 4) for (const ws of parts) {
        if (ws.length < 2 || points <= 4) continue;
        const fits = (names, w) => rate(names, w) < 3;
        const p = z.places.find(([, names]) => ws.every((w) => fits(names, w) || fits(z.names, w)) && ws.some((w) => fits(names, w)));
        if (ws.every((w) => fits(z.names, w))) points = 3; else if (p) { points = 3.5; place = shown(p[0]); }
      }
      if (points < 9) found.push([points, z, place]);
    }
    found.sort((a, b) => a[0] - b[0]);
    // Treffer mitten im Wort nur, wenn es keine besseren gibt („usa“ → nicht Jerusalem)
    if (found.length && found[0][0] < 5) found = found.filter((f) => f[0] < 5);
    sure = found.length === 1 || (found.length > 1 && found[0][0] < 1 && found[1][0] >= 1);
    const zero = ['utc', 'gmt', 'weltzeit'].includes(qs[0]) ? row('UTC', 'Weltzeit', 'Ohne Sommerzeit') : null;
    if (zero) sure = !found.length;
    mount(list, zero, found.map(([, z, p]) => zoneRow(z, p)),
      !found.length && !zero ? h('div.tz-none', {}, ic('search'), h('b', {}, 'Nichts gefunden'), h('span.small.muted', {}, 'Such nach deinem Land oder der nächsten größeren Stadt.')) : null);
  }
  const clear = h('button.tz-clear', { type: 'button', 'aria-label': 'Suche leeren', hidden: true, onclick: () => { input.value = ''; draw(); input.focus(); } }, ic('x'));
  input.addEventListener('input', draw);
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); const b = input.value.trim() && list.querySelector('.tz-row'); if (b) { if (sure) b.click(); else b.focus(); } }
    if (e.key === 'ArrowDown') { e.preventDefault(); const b = list.querySelector('.tz-row'); if (b) b.focus(); }
  });
  list.addEventListener('keydown', (e) => {
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
    e.preventDefault();
    const rows = [...list.querySelectorAll('.tz-row')], i = rows.indexOf(document.activeElement) + (e.key === 'ArrowDown' ? 1 : -1);
    (rows[i] || input).focus();
  });
  s = sheet({ title: 'Wo wohnst du?', subtitle: 'Danach richtet sich die Uhrzeit im ganzen Panel.', icon: 'globe', body: h('div.tz-pick', {}, h('div.tz-search', {}, ic('search'), input, clear), list), foot: null });
  s.el.classList.add('tz-sheet');
  // Am Handy nicht gleich die Tastatur öffnen: Der erkannte Ort steht schon da
  s.el.querySelector('.sheet-head').append(h('button.tz-close', { type: 'button', 'aria-label': 'Schließen', autofocus: matchMedia('(pointer: coarse)').matches || null, onclick: () => s.close() }, ic('x')));
  draw();
}
// „München/Munich“ → der Name in der gewählten Sprache
function shown(m) { const p = m.split('/'); return getLang() === 'de' ? p[0] : p[p.length - 1]; }
