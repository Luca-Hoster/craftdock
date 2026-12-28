// Gemeinsame Bausteine für Server-Ansichten
import { h, ic, statusBadge, bytes, num, toastError, menu, confirm } from '../ui.js';
import { api } from '../api.js';
import { S } from '../state.js';
import { go } from '../app.js';
import { tpsColor } from '../chart.js';

// Ohne eigenes Icon: das CraftDock-Logo (wie in der Minecraft-Serverliste) – ein eigenes Icon ersetzt es (1.6.0)
export function serverIcon(s, cls = '') {
  const el = h('div.server-icon.default-icon' + (cls ? '.' + cls : ''), {}, h('img', { src: '/img/server-icon.png', alt: '' }));
  const img = new Image();
  img.onload = () => { el.textContent = ''; el.classList.remove('default-icon'); el.append(img); };
  img.src = `/api/servers/${s.id}/icon?v=${s.iconV || 0}`;
  return el;
}

// Rückfrage vor Update / Software-Wechsel: mit oder ohne Sicherheits-Backup?
// Ergebnis: null = abgebrochen, sonst { backup: true|false }
export async function askBackup(title, text, ok = 'Installieren') {
  const r = await confirm({ title, text, ok, icon: 'arrowUp', check: { label: 'Vorher Backup erstellen (empfohlen – damit kannst du jederzeit zurück)', value: true } });
  return r ? { backup: !!r.checked } : null;
}

// Update-Hinweis anzeigen? Nur für Benutzer, die updaten dürfen, und nicht, wenn er für diesen Build ausgeblendet wurde
export const showUpdate = (s) => !!(s.updateAvailable && (s.perms || []).includes('settings') && String(s.updateDismissed || '') !== String(s.updateAvailable.build));

// Adresse zum Verbinden: eigene Adresse (Alias aus den Server-Einstellungen) oder automatisch
export function serverAddress(s) {
  if (s.address) return s.address;
  const host = (location.hostname === 'localhost' || location.hostname === '127.0.0.1') ? 'localhost' : location.hostname;
  return `${host}${s.port === 25565 ? '' : ':' + s.port}`;
}

// Logos der Server-Software (1.10.0) liegen fest in web/img/software – nichts wird von fremden Servern geladen.
// light = dunkles Logo auf heller Kachel, fill = Logo bringt eigenen Hintergrund mit, solid = weißes Zeichen auf Farbfläche, sonst farbiges Logo auf zarter Tönung.
// Quellen und Rechte: web/img/software/QUELLEN.md
const SOFT_LOGO = {
  vanilla: 'vanilla.svg', paper: 'paper.svg', purpur: 'purpur.svg', leaf: 'leaf.webp', spigot: ['spigot.webp', 'light'], fabric: 'fabric.webp', quilt: 'quilt.svg', mohist: ['mohist.webp', 'light'],
  forge: ['forge.webp', 'fill'], neoforge: ['neoforge.webp', 'fill'], arclight: ['arclight.webp', 'fill'], sponge: ['sponge.svg', 'fill'],
  folia: ['folia.svg', 'solid'], velocity: ['velocity.svg', 'solid'], waterfall: ['waterfall.svg', 'solid'], bungeecord: ['bungeecord.svg', 'solid'], custom: ['custom.svg', 'solid'],
};
export function loaderLogo(l, size = 32) {
  const [file, kind] = [].concat(SOFT_LOGO[l.id] || []);
  const el = h('div.loader-logo' + (kind ? '.' + kind : '') + (file ? '' : '.solid'), { style: { width: size + 'px', height: size + 'px', fontSize: size * 0.4 + 'px' } }, file ? h('img', { src: '/img/software/' + file, alt: '', draggable: false }) : document.createTextNode(l.name[0]));
  el.style.setProperty('--lc', l.color);
  return el;
}

export function tpsText(t) { return t == null ? '–' : num(t, 1); }

export async function power(s, action, btn) {
  try {
    if (action === 'kill') {
      const ok = await confirm({ title: 'Prozess hart beenden?', text: 'Der Server wird sofort beendet, ohne zu speichern. Nur verwenden, wenn er nicht mehr reagiert.', ok: 'Beenden', danger: true });
      if (!ok) return;
    }
    if (btn) btn.classList.add('loading');
    await api.post(`/servers/${s.id}/power`, { action });
  } catch (e) { toastError(e); } finally { if (btn) btn.classList.remove('loading'); }
}

// Start/Stop-Knöpfe je nach Zustand
export function powerButtons(s, { size = '' } = {}) {
  const sz = size ? '.' + size : '';
  if (!(s.perms || []).includes('power')) return h('span');
  const st = s.state;
  const wrap = h('div.btn-group');
  // Beschriftung als eigenes Element: oben in der Server-Ansicht am Handy nur das Symbol (CSS .btn-label)
  const lbl = (t) => h('span.btn-label', {}, t);
  if (['offline', 'crashed', 'sleeping'].includes(st)) {
    const b = h('button.btn.green' + sz, { title: 'Starten', onclick: (e) => { e.stopPropagation(); power(s, 'start', b); }, disabled: !s.installed }, ic('play'), lbl('Starten'));
    wrap.append(b);
  } else if (st === 'online' || st === 'starting') {
    const r = h('button.btn.tinted' + sz, { title: 'Neustart', onclick: (e) => { e.stopPropagation(); power(s, 'restart', r); } }, ic('restart'), lbl('Neustart'));
    const x = h('button.btn.tinted.red' + sz, { title: 'Stoppen', onclick: (e) => { e.stopPropagation(); power(s, 'stop', x); } }, ic('stop'), lbl('Stoppen'));
    wrap.append(r, x);
  } else if (st === 'stopping') {
    wrap.append(h('button.btn.tinted.red' + sz, { title: 'Kill', onclick: (e) => { e.stopPropagation(); power(s, 'kill'); } }, ic('skull'), lbl('Kill')));
  } else if (st === 'installing') {
    wrap.append(h('button.btn' + sz, { disabled: true }, 'Installiert …'));
  }
  return wrap;
}

export function statTile(label, iconName, color) {
  const value = h('div.stat-value', {}, '–');
  const sub = h('div.stat-sub', {}, ' ');
  const spark = h('div.spark');
  const el = h('div.card.stat-card', {}, h('div.stat', {}, h('div.stat-label', {}, h('span', { style: { color: `var(${color})`, display: 'flex' } }, ic(iconName)), label), value, sub), spark);
  return { el, value, sub, spark };
}

export { tpsColor };
