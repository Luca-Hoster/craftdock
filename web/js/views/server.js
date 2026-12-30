import { api, live } from '../api.js';
import { S } from '../state.js';
import { h, ic, mount, statusBadge, segmented, bytes, num, menu, toastError, toast, progress, copyText, t } from '../ui.js';
import { go } from '../app.js';
import { serverIcon, powerButtons, power, tpsText, serverAddress } from './common.js';
import { tpsColor } from '../chart.js';

const TABS = [
  { value: 'overview', label: 'Übersicht', icon: 'chart', perm: 'view' },
  { value: 'console', label: 'Konsole', icon: 'terminal', perm: 'console.read' },
  { value: 'players', label: 'Spieler', icon: 'users', perm: 'view' },
  { value: 'files', label: 'Dateien', icon: 'folder', perm: 'files.read' },
  { value: 'addons', label: 'Add-ons', icon: 'puzzle', perm: 'view' },
  { value: 'config', label: 'Konfiguration', icon: 'sliders', perm: 'config' },
  { value: 'backups', label: 'Backups', icon: 'backup', perm: 'backups' },
  { value: 'schedules', label: 'Zeitpläne', icon: 'calendar', perm: 'view' },
  { value: 'settings', label: 'Einstellungen', icon: 'gear', perm: 'settings' },
];
const LOAD = {
  overview: () => import('./srv/overview.js'), console: () => import('./srv/console.js'), players: () => import('./srv/players.js'),
  files: () => import('./srv/files.js'), addons: () => import('./srv/addons.js'), config: () => import('./srv/config.js'),
  backups: () => import('./srv/backups.js'), schedules: () => import('./srv/schedules.js'), settings: () => import('./srv/settings.js'),
};

export const key = (params) => params[0];

export default async function serverView(ctx) {
  const sid = ctx.params[0];
  let srv = S.servers.get(sid);
  if (!srv) { await S.loadServers().catch(() => {}); srv = S.servers.get(sid); }
  if (!srv) { go('/'); return; }
  const full = await api.get(`/servers/${sid}`).catch(() => null);
  if (full) Object.assign(srv, full);

  const tabs = TABS.filter((t) => (srv.perms || []).includes(t.perm));
  let tab = tabs.find((t) => t.value === ctx.params[1]) ? ctx.params[1] : 'overview';
  const tabHost = h('div', { style: { display: 'contents' } });
  const seg = segmented(tabs, tab, (v) => go(`/server/${sid}/${v}`));
  const taskBox = h('div');
  const liveVals = h('div.row.gap-16.hide-mobile.small.tnum', { style: { marginRight: '8px' } });
  const statusEl = h('span');
  const powerEl = h('div.row');
  const meta = h('div.sub.ellipsis');
  const title = h('h1.ellipsis');
  const iconBox = h('div');
  ctx.toolbar(
    h('div.row', { style: { minWidth: 0, gap: '10px' } }, iconBox, h('div', { style: { minWidth: 0 } }, h('div.row', {}, title, statusEl), meta)),
    h('div.row', {}, liveVals, powerEl, h('button.icon-btn', { title: 'Mehr', onclick: (e) => moreMenu(e.currentTarget) }, ic('more'))));

  const page = h('div.page.wide', { style: { paddingTop: '14px' } }, h('div.row', { style: { marginBottom: '16px', overflow: 'hidden' } }, seg), taskBox, tabHost);
  ctx.content.append(page);

  function renderHead() {
    const s = S.servers.get(sid) || srv;
    title.textContent = s.name;
    mount(iconBox, serverIcon(s, 'sm'));
    mount(statusEl, statusBadge(s.state));
    meta.textContent = `${s.loader ? t(s.loader.name) : s.type} ${s.mcVersion || ''}${s.build && s.build !== s.mcVersion ? ' · Build ' + String(s.build).replace(/^.*-/, '') : ''} · Port ${s.port}`;
    mount(powerEl, powerButtons(s));
    renderLive();
  }
  function renderLive() {
    const s = S.servers.get(sid) || srv;
    const st = s.stats || {};
    if (s.state !== 'online' && s.state !== 'starting') return mount(liveVals);
    mount(liveVals,
      !s.loader?.proxy ? h('span', { title: 'Ticks pro Sekunde' }, h('span.muted', {}, 'TPS '), h('b', { style: { color: st.tps != null ? `var(${tpsColor(st.tps)})` : '' } }, tpsText(st.tps))) : null,
      h('span', {}, h('span.muted', {}, 'CPU '), h('b', {}, num(st.cpu, 0) + '%')),
      h('span', {}, h('span.muted', {}, 'RAM '), h('b', {}, bytes(st.mem, 1))),
      h('span', {}, h('span.muted', {}, 'Spieler '), h('b', {}, `${st.players || 0}/${st.maxPlayers || '–'}`)));
  }
  let taskKey = '';
  let taskEl = null; // { title, text, bar, cancel } der sichtbaren Leiste
  function renderTask(task) {
    // Nur neu zeichnen, wenn sich wirklich etwas geändert hat (auch bei Server-Updates aufgerufen)
    const k = task ? JSON.stringify(task) : '';
    if (k === taskKey) return;
    taskKey = k;
    if (!task) { taskEl = null; return mount(taskBox); }
    // Leiste nur einmal aufbauen und danach nur Text + Balken ändern – neu gebaut spielte sie jedes Mal ihre
    // Einblend-Animation ab (blaues Blinken bei jedem Fortschritt) und der Balken sprang von vorn los
    if (!taskEl) {
      taskEl = { title: h('div.b-title'), text: h('div.b-text'), bar: progress(0), cancel: h('button.btn.sm', { onclick: cancelBackup }, ic('x'), 'Abbrechen') };
      mount(taskBox, h('div.banner', {}, h('div', { style: { width: '20px' } }, ic('refresh')), h('div.grow', {}, taskEl.title, taskEl.text, h('div.mt-8', {}, taskEl.bar)), taskEl.cancel));
    }
    taskEl.title.textContent = t(task.label);
    taskEl.text.textContent = task.detail ? t(task.detail) : '';
    taskEl.bar.set(task.progress ?? null);
    // Nur Backups lassen sich abbrechen – und nur von denen, die auch Backups erstellen dürfen
    taskEl.cancel.classList.toggle('hidden', !(task.type === 'backup' && !task.cancelling && ((S.servers.get(sid) || srv).perms || []).includes('backups')));
  }
  async function cancelBackup(e) {
    const btn = e.currentTarget;
    btn.disabled = true;
    try { await api.post(`/servers/${sid}/backups/cancel`); toast('Backup abgebrochen', 'Die angefangene Datei wird gelöscht', 'info', 3000); } catch (err) { toastError(err); btn.disabled = false; }
  }

  function moreMenu(anchor) {
    const s = S.servers.get(sid);
    const p = s.perms || [];
    menu(anchor, [
      { label: 'Server-Adresse kopieren', icon: 'copy', onClick: () => copyText(serverAddress(s)) },
      p.includes('console.read') ? { label: 'Log teilen', icon: 'link', onClick: shareLog } : null,
      S.has('servers.create') && p.includes('files.read') ? { label: 'Server duplizieren', icon: 'copy', onClick: clone } : null,
      '-',
      p.includes('power') && s.state !== 'offline' ? { label: 'Prozess hart beenden (Kill)', icon: 'skull', danger: true, onClick: () => power(s, 'kill') } : null,
      p.includes('delete') ? { label: 'Server löschen …', icon: 'trash', danger: true, onClick: () => go(`/server/${sid}/settings/danger`) } : null,
    ]);
  }
  // Eigenes System im Panel statt mclo.gs (1.5.2)
  async function shareLog() {
    (await import('./srv/logshare.js')).shareLogSheet(sid);
  }
  async function clone() {
    const { ask } = await import('../ui.js');
    const n = await ask('Server duplizieren', { value: srv.name + ' (' + t('Kopie') + ')', label: 'Name der Kopie', text: 'Kopiert alle Dateien, Welten und Einstellungen. Der Server muss gestoppt sein.' });
    if (!n) return;
    try { const r = await api.post(`/servers/${sid}/clone`, { name: n }); await S.loadServers(); go(`/server/${r.id}`); } catch (e) { toastError(e); }
  }

  let current = null;
  let token = 0;
  async function showTab(name, rest) {
    const my = ++token;
    if (current && current.cleanup) try { current.cleanup(); } catch {}
    current = null;
    seg.set(name);
    const mod = await LOAD[name]();
    if (my !== token) return;
    const tctx = { sid, server: () => S.servers.get(sid) || srv, rest, refresh: async () => { const f = await api.get(`/servers/${sid}`); Object.assign(S.servers.get(sid) || srv, f); renderHead(); return f; } };
    const res = await mod.default(tctx);
    if (my !== token) { res && res.cleanup && res.cleanup(); return; }
    current = res || {};
    mount(tabHost, current.el || '');
    page.classList.toggle('fill', !!current.fill);
    if (current.mounted) current.mounted();
  }

  live.sub('server:' + sid);
  renderHead();
  renderTask(srv.task);
  await showTab(tab, ctx.params[2]);
  const offs = [
    S.on('stay', () => seg.set(tab)),
    // Sicherheitsnetz: auch wenn die Live-Meldung „fertig" verloren geht, verschwindet die
    // Fortschrittsleiste mit dem nächsten Server-Abgleich
    S.on('server', (id) => { if (id === sid) { renderHead(); renderTask((S.servers.get(sid) || srv).task); } }),
    S.on('servers', () => { if (!S.servers.get(sid)) go('/', { force: true }); else { renderHead(); renderTask(S.servers.get(sid).task); } }),
    S.on('stats', ({ sid: id }) => id === sid && renderLive()),
    S.on('task', ({ sid: id, task }) => id === sid && renderTask(task)),
  ];
  return {
    cleanup: () => { offs.forEach((f) => f()); live.unsub('server:' + sid); if (current && current.cleanup) current.cleanup(); },
    update: (params) => {
      if (params[0] !== sid) return false;
      const t = tabs.find((x) => x.value === params[1]) ? params[1] : 'overview';
      if (t === tab && current && current.navigate) { current.navigate(params[2]); return true; }
      tab = t;
      showTab(t, params[2]);
      return true;
    },
  };
}
