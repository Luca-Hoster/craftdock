// Zentraler Zustand + Live-Synchronisation
import { api, live } from './api.js';
import { toast } from './ui.js';
import { tParts } from './i18n.js';
import { setZone, getZone } from './zone.js';

class Store extends EventTarget {
  constructor() {
    super();
    this.me = null;
    this.servers = new Map();
    this.settings = null;
    this.notifications = [];
    this.loaders = [];
    this.perms = null;
    this.status = null;
  }
  emit(type, detail) { this.dispatchEvent(new CustomEvent(type, { detail })); }
  on(type, fn) { const h = (e) => fn(e.detail); this.addEventListener(type, h); return () => this.removeEventListener(type, h); }

  has(perm) { return !!this.me && (['owner', 'admin'].includes(this.me.role) || (this.me.perms || []).includes(perm)); }
  can(sid, perm) {
    const s = this.servers.get(sid);
    return !!s && (s.perms || []).includes(perm);
  }
  get isAdmin() { return !!this.me && ['owner', 'admin'].includes(this.me.role); }

  async loadServers() {
    const list = await api.get('/servers');
    const seen = new Set();
    for (const s of list) {
      seen.add(s.id);
      const prev = this.servers.get(s.id);
      this.servers.set(s.id, prev ? Object.assign(prev, s) : s);
    }
    for (const id of [...this.servers.keys()]) if (!seen.has(id)) this.servers.delete(id);
    this.emit('servers');
    return list;
  }
  async loadNotifications() {
    this.notifications = await api.get('/panel/notifications').catch(() => []);
    this.emit('notifications');
  }
  // Zeitzone des Panels (1.12.0) und: Gibt es (für mich sichtbare) API-Schlüssel? Davon hängt der Eintrag „API live“ ab (1.11.0)
  async loadApi() {
    try { const { user, timezone } = await api.get('/auth/status'); this.hasApi = !!(user && user.hasApi); setZone(timezone); } catch {}
    this.emit('hasApi');
  }
  get unread() { return this.notifications.filter((n) => !n.read).length; }
  // Eigene Anordnung (1.9.0), je Benutzer in den Konto-Einstellungen:
  // prefs.srvLayout = { sort: 'auto'|'name'|'own', groups: [{ id, name, servers: [id] }], rest: [id] }
  get layout() {
    const l = (this.me && this.me.prefs && this.me.prefs.srvLayout) || {};
    const ids = (x) => (Array.isArray(x) ? x : []);
    return { sort: ['name', 'own'].includes(l.sort) ? l.sort : 'auto', rest: ids(l.rest),
      groups: ids(l.groups).filter((g) => g && g.id).map((g) => ({ id: String(g.id), name: String(g.name || ''), servers: ids(g.servers) })) };
  }
  // Gruppen mit ihren Servern; leere Gruppen nur mit { all: true }. head = Überschrift zeigen.
  serverGroups({ all = false, layout = this.layout } = {}) {
    const left = new Map(this.sortByState([...this.servers.values()]).map((s) => [s.id, s]));
    const take = (ids) => ids.map((id) => { const s = left.get(id); left.delete(id); return s; }).filter(Boolean);
    const sort = (list) => (layout.sort === 'own' ? list : layout.sort === 'name' ? list.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true })) : this.sortByState(list));
    const out = layout.groups.map((g) => ({ id: g.id, name: g.name, servers: sort(take(g.servers)) }));
    // Rest: eigene Reihenfolge, neue Server hinten
    const rest = take(layout.rest);
    out.push({ id: '', name: '', servers: sort([...rest, ...left.values()]) });
    const shown = all ? out : out.filter((g) => g.servers.length);
    const heads = shown.some((g) => g.id);
    const closed = this.closedGroups();
    return shown.map((g) => ({ ...g, head: heads, closed: heads && closed.has(g.id) }));
  }
  // Zugeklappt merkt sich der Browser (am Handy darf es anders sein als am PC)
  closedGroups() { try { return new Set(JSON.parse(localStorage.getItem('cd-groups-closed') || '[]')); } catch { return new Set(); } }
  toggleGroup(id) {
    const c = this.closedGroups();
    c.has(id) ? c.delete(id) : c.add(id);
    try { localStorage.setItem('cd-groups-closed', JSON.stringify([...c])); } catch {}
    this.emit('layout');
  }
  sortedServers() { return this.serverGroups().flatMap((g) => g.servers); }
  sortByState(list) {
    const order = { online: 0, starting: 1, stopping: 2, installing: 3, crashed: 4, sleeping: 5, offline: 6 };
    return list.sort((a, b) => (order[a.state] ?? 9) - (order[b.state] ?? 9) || a.name.localeCompare(b.name));
  }
}
export const S = new Store();

let refetchT;
const refetch = () => { clearTimeout(refetchT); refetchT = setTimeout(() => S.loadServers().catch(() => {}), 250); };

export function wireLive() {
  live.connect();
  live.sub('servers');
  live.on('state', ({ sid, state }) => {
    const s = S.servers.get(sid);
    if (!s) return refetch();
    const prev = s.state;
    s.state = state;
    if (state !== 'online') Object.assign(s.stats || {}, { tps: null, mspt: null, players: 0 });
    S.emit('server', sid);
    S.emit('servers');
    if (prev !== state) {
      if (state === 'online') toast(s.name, 'ist jetzt online', 'success', 3000);
      if (state === 'crashed') toast(s.name, 'ist abgestürzt – der Crash-Doktor hat eine Analyse', 'error', 8000);
    }
    if (['offline', 'crashed', 'online'].includes(state)) refetch();
  });
  live.on('stats', ({ sid, stats }) => {
    const s = S.servers.get(sid);
    if (!s) return;
    s.stats = { ...(s.stats || {}), ...stats };
    S.emit('stats', { sid, stats: s.stats, t: Date.now() });
  });
  live.on('task', ({ sid, task }) => {
    const s = S.servers.get(sid);
    if (!s) return;
    s.task = task;
    S.emit('task', { sid, task });
  });
  live.on('event', ({ sid, e }) => {
    S.emit('serverEvent', { sid, e });
    const s = S.servers.get(sid);
    if (!s) return;
    if (e.type === 'join') { s.players = [...new Set([...(s.players || []), e.player])]; S.emit('server', sid); }
    if (e.type === 'leave') { s.players = (s.players || []).filter((p) => p !== e.player); S.emit('server', sid); }
    if (e.type === 'backupFailed') toast(s.name, (e.auto ? 'Geplantes Backup fehlgeschlagen: ' : 'Backup fehlgeschlagen: ') + e.error, 'error', 12000);
    if (e.type === 'installed') { toast(s.name, 'Installation abgeschlossen – bereit zum Starten', 'success'); refetch(); }
    if (e.type === 'installFailed') { toast(s.name, 'Installation fehlgeschlagen: ' + e.error, 'error', 9000); refetch(); }
  });
  live.on('servers', refetch);
  // In einem anderen Browser geändert: auch die offene Seite neu aufbauen, sonst mischen sich alte und neue Uhrzeiten
  live.on('timezone', async () => {
    await new Promise((r) => setTimeout(r, 600)); // selbst geändert: Die Antwort hat die Zone dann schon gesetzt, die Seite bleibt stehen
    const was = getZone(); await S.loadApi(); if (getZone() !== was) S.emit('zone');
  });
  live.on('apiKeys', () => { S.loadApi(); S.emit('apiKeys'); });
  // Benutzer-Seite live (1.6.0) und eigenes Konto geändert (Rechte/Rolle/Sperre) -> neu laden, ohne F5
  live.on('users', () => S.emit('users'));
  live.on('me', async () => {
    try {
      const st = await api.get('/auth/status');
      if (!st.user) return location.reload(); // gesperrt/gelöscht -> Anmeldung
      S.me = st.user;
      S.hasApi = !!st.user.hasApi; S.emit('hasApi');
      await S.loadServers();
      S.emit('me');
    } catch { location.reload(); }
  });
  live.on('notification', ({ n }) => {
    S.notifications.unshift(n);
    S.emit('notifications');
    toast(n.title, tParts(n.body), n.kind === 'storage' ? 'warn' : 'info', 6000);
  });
  live.on('toast', ({ text }) => toast('CraftDock', text, 'info'));
  live.on('open', () => { refetch(); S.loadApi(); S.emit('liveOpen'); });
  live.on('close', () => S.emit('liveClose'));
}
