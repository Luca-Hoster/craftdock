import { setLang, tParts, t } from './i18n.js';

// Endgültig nicht ladbar (1.9.0): Puzzle-Symbol statt kaputtem Bild, in Mod-Beschreibungen ein Link zum Original
function imgGaveUp(img) {
  if (img.closest('.addon-icon')) return img.replaceWith(ic('puzzle'));
  if (!img.closest('.markdown')) return;
  let u = null;
  try { u = new URL(img.src).searchParams.get('u'); } catch {}
  if (!u || !/^https:\/\//.test(u)) return;
  const text = document.createTextNode(img.alt || t('Bild'));
  img.replaceWith(img.closest('a') ? text : h('a', { href: u, target: '_blank', rel: 'noopener noreferrer' }, text));
}
addEventListener('load', (e) => { if (e.target instanceof HTMLImageElement) e.target.classList.remove('img-wait'); }, true);
// Bilder über /api/img (Add-on-Icons, Köpfe): bei Fehler bis zu dreimal neu versuchen (1.7.0) – sonst blieben Icons leer,
// wenn Modrinth kurz hakte oder viele Bilder auf einmal angefragt wurden
addEventListener('error', (e) => {
  const img = e.target;
  if (!(img instanceof HTMLImageElement) || !img.src.includes('/api/img?')) return;
  const n = Number(img.dataset.retry || 0);
  if (n >= 3) return imgGaveUp(img);
  e.stopImmediatePropagation();
  if (img.closest('.addon-icon')) img.classList.add('img-wait'); // solange kein kaputtes Bild zeigen (1.9.0)
  img.dataset.retry = n + 1;
  const vis = img.style.visibility, disp = img.style.display;
  setTimeout(() => { if (!img.isConnected) return; img.style.visibility = vis; img.style.display = disp; img.src = img.src.replace(/&r=\d+$/, '') + '&r=' + (n + 1); }, [2000, 6000, 15000][n]);
}, true);
import { api, live } from './api.js';
import { S, wireLive } from './state.js';
import { h, ic, $, mount, clear, menu, toast, toastError, ago, esc, statusBadge, avatar, debounce, extImg } from './ui.js';
import { icon } from './icons.js';
import { logoMark } from './brand.js';
import { hasUnsaved, confirmLeave, dropGuards, dropQuestion } from './guard.js';
import { groupHead, openOrder } from './views/order.js';

// ---------- Darstellung ----------
// Akzentfarben wie in CraftDock Cloud (Standard: Leuchtfeuer). on = Schriftfarbe auf der Akzentfläche (1.6.0)
export const ACCENTS = [
  { name: 'Leuchtfeuer', c: '#EDB458', rgb: '237,180,88', on: '#1E1405' }, { name: 'Hafenblau', c: '#6AA9F2', rgb: '106,169,242', on: '#06131F' },
  { name: 'Seegrün', c: '#46D39A', rgb: '70,211,154', on: '#04150D' }, { name: 'Koralle', c: '#EF7A6A', rgb: '239,122,106', on: '#1F0805' },
  { name: 'Flieder', c: '#A08CF0', rgb: '160,140,240', on: '#120A26' }, { name: 'Graphit', c: '#A9B8B6', rgb: '169,184,182', on: '#0F1A19' },
];
export function getPrefs() { try { return JSON.parse(localStorage.getItem('cd-prefs') || '{}'); } catch { return {}; } }
const mq = matchMedia('(prefers-color-scheme: dark)');
export function applyPrefs(p = getPrefs(), persist = false) {
  const root = document.documentElement;
  const theme = p.theme || 'dark'; // ohne eigene Wahl: dunkel („Hafen bei Nacht“)
  if (theme === 'dark' || theme === 'light') { root.dataset.theme = theme; root.classList.remove('auto-dark'); }
  else { delete root.dataset.theme; root.classList.toggle('auto-dark', mq.matches); }
  // Alte Akzentfarben (vor 1.6.0) gibt es nicht mehr -> Leuchtfeuer
  const a = ACCENTS.find((x) => x.c === p.accent) || ACCENTS[0];
  root.style.setProperty('--accent', a.c);
  root.style.setProperty('--accent-rgb', a.rgb);
  root.style.setProperty('--on-accent', a.on);
  const dark = root.dataset.theme === 'dark' || root.classList.contains('auto-dark');
  document.querySelector('meta[name=theme-color]').content = dark ? '#0A1113' : '#F3F6F5';
  if (persist) {
    try { localStorage.setItem('cd-prefs', JSON.stringify({ ...p, accentRgb: a.rgb })); } catch {}
    if (S.me) api.patch('/auth/me', { prefs: { theme: p.theme, accent: p.accent, compact: p.compact } }).catch(() => {});
  }
}
mq.addEventListener('change', () => applyPrefs());

// ---------- Router ----------
const ROUTES = [
  [/^\/$/, () => import('./views/dashboard.js')],
  [/^\/server\/([\w]+)(?:\/([\w-]+))?(?:\/(.*))?$/, () => import('./views/server.js')],
  [/^\/users$/, () => import('./views/users.js')],
  [/^\/settings(?:\/([\w-]+))?$/, () => import('./views/settings.js')],
  [/^\/activity$/, () => import('./views/activity.js')],
  [/^\/api$/, () => import('./views/apilive.js')],
  [/^\/trash$/, () => import('./views/trash.js')],
];
let current = { mod: null, cleanup: null, key: null };
let shell = null;

// force = ohne Rückfrage (z. B. Server wurde gelöscht)
let force = false;
export function go(path, opts = {}) {
  if (opts.force) dropQuestion();
  if (location.hash !== '#' + path) { force = !!opts.force; location.hash = path; }
  else if (opts.force) { pos = at; route(); }
  else confirmLeave().then((ok) => (ok ? route() : ok === false && S.emit('stay')));
}
export const currentPath = () => decodeURIComponent(location.hash.replace(/^#/, '') || '/');

// keep = gleiche Seite nur neu aufbauen (eigene Rechte geändert): Scroll-Position danach wiederherstellen (1.8.1)
// Jeder Aufruf bekommt eine Nummer: Wechselt man schnell weiter, während eine Seite noch lädt, wird die alte verworfen –
// vorher zeigte die Seitenleiste den neuen Server und der Inhalt noch den alten (1.10.0)
let routeNo = 0;
async function route({ keep = false } = {}) {
  const no = ++routeNo;
  const path = currentPath();
  if (path.startsWith('/invite/')) return (await import('./views/auth.js')).invite(root(), path.slice(8));
  if (!S.me) return;
  if (!shell) buildShell();
  shell.app.classList.remove('nav-open');
  for (const [re, loader] of ROUTES) {
    const m = path.match(re);
    if (!m) continue;
    const mod = await loader();
    if (no !== routeNo) return;
    const params = m.slice(1).map((x) => (x ? decodeURIComponent(x) : x));
    highlightNav(path);
    // Gleiche Ansicht (z. B. anderer Server-Tab): nur aktualisieren
    if (current.mod === mod && current.update && current.key === (mod.key ? mod.key(params) : null)) {
      if (current.update(params) !== false) return;
    }
    if (current.cleanup) try { current.cleanup(); } catch {}
    current = {};
    const content = h('div', { style: { height: '100%' } });
    const ctx = {
      params, content,
      toolbar: (left, right) => { if (no !== routeNo) return; mount(shell.tbLeft, left || ''); mount(shell.tbRight, right || ''); },
      setActions: (right) => { if (no === routeNo) mount(shell.tbRight, right || ''); },
    };
    mount(shell.tbLeft); mount(shell.tbRight);
    const top = keep ? shell.content.scrollTop : 0;
    clear(shell.content).append(content);
    shell.content.scrollTop = 0;
    let res;
    try { res = await mod.default(ctx); } catch (e) { console.error(e); mount(content, h('div.page', {}, h('div.banner.red', {}, ic('error'), h('div.grow', {}, h('div.b-title', {}, 'Diese Ansicht konnte nicht geladen werden'), h('div.b-text', {}, e.message)), h('button.btn.sm', { onclick: () => location.reload() }, ic('refresh'), 'Seite neu laden')))); }
    if (no !== routeNo) { if (res && res.cleanup) try { res.cleanup(); } catch {} return; }
    if (top && currentPath() === path) shell.content.scrollTop = top;
    current = { mod, cleanup: res && res.cleanup, update: res && res.update, key: mod.key ? mod.key(params) : null };
    return;
  }
  go('/');
}
// Ungespeicherte Änderungen (1.10.0): Die alte Seite bleibt stehen, bis die Frage beantwortet ist. Wer bleibt, bekommt die
// alte Adresse zurück; „stay“ stellt Tabs und Auswahlfelder zurück, die schon auf das neue Ziel gesprungen sind.
// Jeder Eintrag im Verlauf bekommt eine Nummer: at = wo der Browser steht, pos = welche Seite zu sehen ist. So lässt sich
// auch nach „Zurück“ → „Hier bleiben“ genau dorthin zurückkehren, ohne einen Eintrag zu überschreiben.
let at = 0, pos = 0, returning = false;
const stamp = () => {
  if (!history.state || history.state.i == null) history.replaceState({ i: at + 1 }, '');
  at = history.state.i;
};
stamp(); pos = at;
const show = () => { pos = at; return route(); };
let leaving = false;
window.addEventListener('hashchange', async () => {
  stamp();
  if (returning) { returning = false; if (at === pos) return; }
  if (force) { force = false; return show(); }
  if (leaving) return; // weiterer Wechsel bei offener Frage: danach gilt die dann aktuelle Adresse
  if (!hasUnsaved()) return show();
  leaving = true;
  let ok = false;
  try { ok = await confirmLeave(); } finally { leaving = false; }
  if (ok === null) return;
  if (ok) return show();
  if (at !== pos) { returning = true; history.go(pos - at); }
  if (shell) shell.app.classList.remove('nav-open');
  S.emit('stay');
});

// ---------- Oberfläche ----------
const root = () => $('#root');

function buildShell() {
  const nav = h('div.nav-servers');
  const tbLeft = h('div.toolbar-title.grow');
  const tbRight = h('div.row.toolbar-actions');
  const bell = h('button.icon-btn', { title: 'Mitteilungen', onclick: (e) => openNotifications(e.currentTarget) }, ic('bell'));
  const content = h('div.content');
  const connBanner = h('div.banner.orange.hidden', { style: { margin: '10px 20px 0' } }, ic('wifi'), h('div', {}, h('div.b-title', {}, 'Verbindung unterbrochen'), h('div.b-text', {}, 'Live-Daten werden automatisch wieder verbunden …')));
  // Erst sichtbar, wenn es einen API-Schlüssel gibt (1.11.0)
  const apiNav = h('a.nav-item', { href: '#/api', dataset: { path: '/api' } }, h('span.nav-icon', {}, ic('zap')), 'API live');
  const usersNav = h('a.nav-item', { href: '#/users', dataset: { path: '/users' } }, h('span.nav-icon', {}, ic('users')), 'Benutzer');
  const auditNav = h('a.nav-item', { href: '#/activity', dataset: { path: '/activity' } }, h('span.nav-icon', {}, ic('activity')), 'Aktivität');
  const newBtn = h('button.icon-btn', { title: 'Neuer Server', style: { width: '22px', height: '22px' }, onclick: () => openCreate() }, ic('plus'));
  // Folgt geänderten Rechten sofort, ohne die Seite neu zu laden
  const showNav = () => {
    apiNav.classList.toggle('hidden', !S.hasApi);
    usersNav.classList.toggle('hidden', !S.has('users.manage'));
    auditNav.classList.toggle('hidden', !S.has('audit.view'));
    newBtn.classList.toggle('hidden', !S.has('servers.create'));
  };
  showNav(); S.on('hasApi', showNav); S.on('me', showNav);
  const sidebar = h('aside.sidebar', {},
    h('div.brand', {}, logoMark(30, { cls: 'brand-logo' }), h('div.grow', {}, h('div.brand-name.ellipsis', { id: 'panel-name' }, S.status.panelName || 'CraftDock'), h('div.brand-sub', {}, 'Minecraft Panel'))),
    h('button.search-btn', { onclick: openSpotlight }, ic('search'), 'Suchen', h('kbd', {}, navigator.platform.includes('Mac') ? '⌘K' : 'Strg K')),
    h('a.nav-item', { href: '#/', dataset: { path: '/' } }, h('span.nav-icon', {}, ic('home')), 'Übersicht'),
    h('div.nav-section.row', {}, h('span.grow', {}, 'Server'), h('button.icon-btn', { title: 'Server ordnen', style: { width: '22px', height: '22px' }, onclick: openOrder }, ic('list')), newBtn),
    nav,
    h('div.nav-section', {}, 'Verwaltung'),
    usersNav,
    auditNav,
    apiNav,
    h('a.nav-item', { href: '#/trash', dataset: { path: '/trash' } }, h('span.nav-icon', {}, ic('trash')), 'Papierkorb'),
    h('a.nav-item', { href: '#/settings', dataset: { path: '/settings' } }, h('span.nav-icon', {}, ic('gear')), 'Einstellungen'),
    h('div.sidebar-foot', {},
      h('div.user-chip', { onclick: (e) => userMenu(e.currentTarget) }, avatar(S.me), h('div.grow', {}, h('div.ellipsis', { style: { fontWeight: 600, fontSize: '12.5px' } }, S.me.displayName), h('div.tiny.muted', {}, { owner: 'Besitzer', admin: 'Administrator', member: 'Mitglied' }[S.me.role]))),
      bell),
  );
  const main = h('main.main', {},
    h('header.toolbar', {}, h('button.icon-btn.menu-toggle', { onclick: () => app.classList.toggle('nav-open') }, ic('sidebar')), tbLeft, tbRight),
    connBanner, content);
  const app = h('div.app', {}, sidebar, main);
  app.addEventListener('click', (e) => { if (app.classList.contains('nav-open') && e.target === app) app.classList.remove('nav-open'); });
  mount(root(), app);
  shell = { app, nav, content, tbLeft, tbRight, bell, connBanner };
  renderNav();
  S.on('servers', renderNav);
  S.on('layout', renderNav);
  // Eigene Rechte geändert: Seitenleiste + aktuelle Seite neu aufbauen (fehlt ein Recht, zeigt die Seite das sofort)
  S.on('me', () => { renderNav(); current.key = Symbol('me'); current.update = null; if (!hasUnsaved()) route({ keep: true }); }); // Eingaben nicht wegwerfen (1.10.0)
  S.on('zone', () => { current.key = Symbol('zone'); current.update = null; if (!hasUnsaved()) route({ keep: true }); });
  S.on('server', renderNav);
  S.on('notifications', () => { const d = bell.querySelector('.dot'); if (S.unread && !d) bell.append(h('span.dot')); if (!S.unread && d) d.remove(); });
  S.emit('notifications');
  let closeT;
  S.on('liveClose', () => { clearTimeout(closeT); closeT = setTimeout(() => connBanner.classList.remove('hidden'), 3000); });
  S.on('liveOpen', () => { clearTimeout(closeT); connBanner.classList.add('hidden'); checkBuild(); });
  checkBuild();
}

// Wurde das Panel aktualisiert (neue Oberflächen-Dateien), während dieser Tab offen war?
// Dann neu laden – sonst passen bereits geladene alte Module nicht zu neu nachgeladenen.
let loadedBuild = null;
async function checkBuild() {
  const v = await api.get('/version').catch(() => null);
  if (!v || !v.build) return;
  if (!loadedBuild) { loadedBuild = v.build; return; }
  if (v.build !== loadedBuild) {
    // Offene Eingaben nicht wegwerfen (1.10.0): erst neu laden, wenn sie gespeichert oder verworfen sind
    if (hasUnsaved()) toast('CraftDock wurde aktualisiert', 'Speichere deine Änderungen – danach lädt die Seite neu.', 'warn', 9000);
    else toast('CraftDock wurde aktualisiert', 'Die Seite wird neu geladen …', 'info', 3000);
    const reload = () => (hasUnsaved() ? setTimeout(reload, 1500) : location.reload());
    setTimeout(reload, 1500);
  }
}

const STATE_COLOR = { online: 'var(--green)', starting: 'var(--orange)', stopping: 'var(--orange)', installing: 'var(--orange)', crashed: 'var(--red)', sleeping: 'var(--teal)', offline: 'var(--text-3)' };
const renderNav = debounce(() => {
  if (!shell) return;
  const item = (s) => h('a.nav-item', { href: `#/server/${s.id}`, dataset: { path: `/server/${s.id}` }, title: s.name },
    h('span.nav-server-dot', { style: { background: STATE_COLOR[s.state] || 'var(--text-3)' } }),
    h('span.ellipsis.grow', {}, s.name),
    s.state === 'online' && s.stats && s.stats.players ? h('span.badge', {}, s.stats.players) : null,
    s.updateAvailable ? h('span.badge.accent', { title: 'Update verfügbar' }, ic('arrowUp')) : null,
  );
  // Gruppen (1.9.0); ohne eigene Gruppen steht hier wie bisher nur die Liste
  const groups = S.serverGroups();
  mount(shell.nav, groups.length ? groups.map((g) => [
    g.head ? groupHead(g, 'nav-group') : null,
    g.closed ? null : g.servers.map(item),
  ]) : h('div.small.faint', { style: { padding: '4px 12px' } }, 'Noch keine Server'));
  highlightNav(currentPath());
}, 60);

function highlightNav(path) {
  if (!shell) return;
  for (const a of shell.app.querySelectorAll('.nav-item[data-path]')) { // nicht die Bereiche in den Einstellungen
    const p = a.dataset.path;
    a.classList.toggle('active', p === '/' ? path === '/' : path === p || path.startsWith(p + '/'));
  }
}

function userMenu(anchor) {
  const p = getPrefs();
  menu(anchor, [
    { header: true, label: S.me.username },
    { label: 'Mein Konto', icon: 'user', onClick: () => go('/settings/account') },
    { label: 'Darstellung', icon: 'paint', onClick: () => go('/settings/appearance') },
    { label: p.theme === 'dark' ? 'Helles Design' : 'Dunkles Design', icon: p.theme === 'dark' ? 'sun' : 'moon', onClick: () => { const n = { ...p, theme: p.theme === 'dark' ? 'light' : 'dark' }; applyPrefs(n, true); } },
    '-',
    { label: 'Abmelden', icon: 'logout', danger: true, onClick: logout },
  ]);
}
async function logout() {
  if (!(await confirmLeave())) return;
  dropGuards();
  await api.post('/auth/logout').catch(() => {});
  live.stop();
  location.hash = '';
  location.reload();
}

// ---------- Mitteilungen ----------
const N_ICON = { version: ['sparkles', 'var(--purple)'], update: ['arrowUp', 'var(--accent)'], storage: ['disk', 'var(--orange)'], crash: ['error', 'var(--red)'] };
function openNotifications(anchor) {
  const existing = $('.popover');
  if (existing) { existing.remove(); return; }
  const list = h('div', { style: { overflowY: 'auto', padding: '4px 6px 8px' } });
  const pop = h('div.popover', {},
    h('div.row', { style: { padding: '14px 16px 8px' } }, h('h3.grow', {}, 'Mitteilungen'),
      h('button.btn.sm.ghost', { onclick: async () => { await api.post('/panel/notifications/read', {}); S.notifications.forEach((n) => (n.read = true)); S.emit('notifications'); render(); } }, 'Alle gelesen')),
    list);
  const render = () => mount(list, S.notifications.length ? S.notifications.map((n) => {
    const [ico, col] = N_ICON[n.kind] || ['bell', 'var(--gray)'];
    return h('div.list-item.clickable', { style: { borderRadius: '10px', opacity: n.read ? 0.7 : 1 }, onclick: () => { if (n.data && n.data.serverId) go(`/server/${n.data.serverId}`); pop.remove(); } },
      h('div.card-title-icon', { style: { background: col } }, ic(ico)),
      h('div.grow', {}, h('div.li-title.row', {}, h('span.grow', {}, n.title), !n.read ? h('span.nav-server-dot', { style: { background: 'var(--accent)', margin: 0 } }) : null), h('div.li-sub', {}, tParts(n.body)), h('div.tiny.faint', {}, ago(n.t))));
  }) : h('div.empty', {}, h('div.empty-icon', {}, ic('bell')), 'Keine Mitteilungen'));
  render();
  document.body.append(pop);
  const r = anchor.getBoundingClientRect();
  pop.style.left = Math.min(r.left, innerWidth - 390) + 'px';
  pop.style.bottom = (innerHeight - r.top + 8) + 'px';
  const close = (e) => { if (!pop.contains(e.target) && !anchor.contains(e.target)) { pop.remove(); document.removeEventListener('mousedown', close); } };
  setTimeout(() => document.addEventListener('mousedown', close), 0);
}

// ---------- Spotlight (Strg/⌘ + K) ----------
function openSpotlight() {
  if ($('.spotlight-overlay')) return;
  const input = h('input', { placeholder: 'Server, Spieler oder Aktion suchen …', autofocus: true });
  const results = h('div.sp-results');
  const ov = h('div.spotlight-overlay', { onmousedown: (e) => e.target === ov && close() }, h('div.spotlight', {}, h('div.sp-input', {}, ic('search'), input), results));
  document.body.append(ov);
  input.focus();
  let items = [], sel = 0;
  const close = () => ov.remove();
  const commands = () => [
    { label: 'Übersicht', icon: 'home', run: () => go('/') },
    S.has('servers.create') && { label: 'Neuen Server erstellen', icon: 'plusCircle', run: () => openCreate() },
    { label: 'Einstellungen', icon: 'gear', run: () => go('/settings') },
    { label: 'Speicher & Backups verwalten', icon: 'disk', run: () => go('/settings/storage') },
    S.has('users.manage') && { label: 'Benutzer & Einladungen', icon: 'users', run: () => go('/users') },
    S.isAdmin && { label: 'Panel öffentlich machen (Cloudflare)', icon: 'cloud', run: () => go('/settings/public') },
    S.isAdmin && { label: 'Auf anderen Server installieren / umziehen', icon: 'rocket', run: () => go('/settings/deploy') },
    { label: 'Dunkles / helles Design umschalten', icon: 'moon', run: () => { const p = getPrefs(); applyPrefs({ ...p, theme: document.documentElement.dataset.theme === 'dark' || document.documentElement.classList.contains('auto-dark') ? 'light' : 'dark' }, true); } },
    { label: 'Papierkorb', icon: 'trash', run: () => go('/trash') },
  ].filter(Boolean);
  const render = async (q) => {
    q = q.trim().toLowerCase();
    const groups = [];
    const srv = S.sortedServers().filter((s) => !q || s.name.toLowerCase().includes(q) || s.type.includes(q) || (s.mcVersion || '').includes(q));
    if (srv.length) groups.push(['Server', srv.slice(0, 6).map((s) => ({ label: s.name, sub: `${s.loader ? t(s.loader.name) : s.type} ${s.mcVersion || ''}`, icon: 'server', state: s.state, run: () => go(`/server/${s.id}`) }))]);
    if (q) {
      const acts = [];
      for (const s of srv.slice(0, 3)) {
        if (!(s.perms || []).includes('power')) continue;
        if (['offline', 'crashed', 'sleeping'].includes(s.state)) acts.push({ label: `${s.name} starten`, icon: 'play', run: () => api.post(`/servers/${s.id}/power`, { action: 'start' }).catch(toastError) });
        if (s.state === 'online') acts.push({ label: `${s.name} neu starten`, icon: 'restart', run: () => api.post(`/servers/${s.id}/power`, { action: 'restart' }).catch(toastError) }, { label: `${s.name} stoppen`, icon: 'stop', run: () => api.post(`/servers/${s.id}/power`, { action: 'stop' }).catch(toastError) });
        acts.push({ label: `${s.name}: Konsole`, icon: 'terminal', run: () => go(`/server/${s.id}/console`) }, { label: `${s.name}: Dateien`, icon: 'folder', run: () => go(`/server/${s.id}/files`) });
      }
      if (acts.length) groups.push(['Aktionen', acts.slice(0, 8)]);
    }
    const cmds = commands().filter((c) => !q || c.label.toLowerCase().includes(q));
    if (cmds.length) groups.push(['Befehle', cmds]);
    if (q.length >= 2) {
      try {
        const r = await api.get('/panel/search?q=' + encodeURIComponent(q));
        if (input.value.trim().toLowerCase() !== q) return;
        if (r.players.length) groups.push(['Spieler', r.players.map((p) => ({ label: p.name, sub: p.server, img: extImg(`https://mc-heads.net/avatar/${encodeURIComponent(p.name)}/32`), run: () => go(`/server/${p.serverId}/players`) }))]);
      } catch {}
    }
    items = groups.flatMap((g) => g[1]);
    sel = 0;
    let i = 0;
    mount(results, groups.length ? groups.map(([name, list]) => [h('div.sp-group', {}, name), list.map((it) => {
      const idx = i++;
      return h('div.sp-item' + (idx === 0 ? '.on' : ''), { dataset: { i: idx }, onclick: () => { close(); it.run(); }, onmousemove: () => mark(idx) },
        it.img ? h('img.player-head', { src: it.img, style: { width: '20px', height: '20px' } }) : ic(it.icon), h('span.grow', {}, it.label), it.sub ? h('span.small.muted', {}, it.sub) : null, it.state ? statusBadge(it.state) : null);
    })]) : h('div.empty', { style: { padding: '24px' } }, 'Nichts gefunden'));
  };
  const mark = (i) => { sel = i; results.querySelectorAll('.sp-item').forEach((el) => el.classList.toggle('on', Number(el.dataset.i) === i)); results.querySelector('.sp-item.on')?.scrollIntoView({ block: 'nearest' }); };
  input.addEventListener('input', debounce(() => render(input.value), 120));
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') close();
    else if (e.key === 'ArrowDown') { e.preventDefault(); mark(Math.min(items.length - 1, sel + 1)); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); mark(Math.max(0, sel - 1)); }
    else if (e.key === 'Enter' && items[sel]) { close(); items[sel].run(); }
  });
  render('');
}
document.addEventListener('keydown', (e) => {
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k' && S.me) { e.preventDefault(); openSpotlight(); }
});

export async function openCreate(opts) { (await import('./views/create.js')).openCreate(opts); }

// ---------- Start ----------
async function boot() {
  applyPrefs();
  window.addEventListener('cd:unauthorized', () => { if (S.me) { toast('Sitzung abgelaufen', 'Bitte erneut anmelden', 'warn'); setTimeout(() => location.reload(), 1200); } });
  let status;
  try { status = await api.get('/auth/status'); }
  catch (e) {
    mount(root(), h('div.auth-screen', {}, h('div.auth-card', {}, h('h1', {}, 'Panel nicht erreichbar'), h('p.lead', {}, e.message), h('button.btn.primary.block', { onclick: () => location.reload() }, 'Erneut versuchen'))));
    return;
  }
  S.status = status;
  document.title = status.panelName || 'CraftDock';
  // Sprache (1.7.0): eigenes Konto > im Browser gewählt (Anmeldung/Einrichtung) > Panel-Standard
  let local = null;
  try { local = localStorage.getItem('cd-lang'); } catch {}
  await setLang((status.user && status.user.prefs && status.user.prefs.lang) || local || status.lang || 'de');
  const path = currentPath();
  if (path.startsWith('/invite/') && !status.user) return route();
  if (!status.setupDone) return (await import('./views/auth.js')).setup(root(), status);
  if (!status.user) return (await import('./views/auth.js')).login(root());
  await startApp(status.user);
}

export async function startApp(user) {
  S.me = user;
  if (user.prefs && user.prefs.lang) await setLang(user.prefs.lang);
  const server = user.prefs || {};
  const local = getPrefs();
  if (server.theme || server.accent) applyPrefs({ ...local, ...server }, false);
  try { localStorage.setItem('cd-prefs', JSON.stringify({ ...local, ...server })); } catch {}
  if (!S.status) S.status = await api.get('/auth/status');
  await Promise.all([S.loadServers(), S.loadNotifications(), S.loadApi(), api.get('/panel/loaders').then((l) => (S.loaders = l)).catch(() => {})]);
  wireLive();
  if (currentPath().startsWith('/invite/')) location.hash = '/';
  route();
}

boot();
