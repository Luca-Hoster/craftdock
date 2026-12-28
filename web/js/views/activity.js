import { api } from '../api.js';
import { S } from '../state.js';
import { t, h, ic, mount, dateTime, ago, select, empty, debounce } from '../ui.js';

export const LABELS = {
  'panel.setup': ['Panel eingerichtet', 'sparkles'], 'auth.login': ['Angemeldet', 'door'], 'auth.passwordChanged': ['Passwort geändert', 'key'], 'auth.2faEnabled': ['2FA aktiviert', 'shield'], 'auth.2faDisabled': ['2FA deaktiviert', 'shield'], 'auth.inviteAccepted': ['Einladung angenommen', 'mail'], 'auth.apiKeyCreated': ['API-Schlüssel erstellt', 'key'], 'auth.apiKeyChanged': ['API-Schlüssel geändert', 'key'],
  'server.create': ['Server erstellt', 'plusCircle'], 'server.import': ['Server importiert', 'upload'], 'server.delete': ['Server gelöscht', 'trash'], 'server.clone': ['Server dupliziert', 'copy'], 'server.settings': ['Einstellungen geändert', 'gear'],
  'server.start': ['Gestartet', 'play'], 'server.stop': ['Gestoppt', 'stop'], 'server.restart': ['Neu gestartet', 'restart'], 'server.kill': ['Hart beendet', 'skull'], 'server.command': ['Befehl', 'terminal'],
  'server.software': ['Software gewechselt', 'swap'], 'server.update': ['Update installiert', 'arrowUp'], 'server.fix': ['Crash-Doktor angewendet', 'wrench'], 'server.properties': ['server.properties geändert', 'sliders'],
  'files.write': ['Datei gespeichert', 'edit'], 'files.upload': ['Datei hochgeladen', 'upload'], 'files.delete': ['Dateien gelöscht', 'trash'], 'files.rename': ['Umbenannt', 'edit'],
  'addons.install': ['Add-on installiert', 'puzzle'], 'addons.update': ['Add-on aktualisiert', 'arrowUp'], 'addons.remove': ['Add-on entfernt', 'trash'],
  'backup.create': ['Backup erstellt', 'backup'], 'backup.restore': ['Backup wiederhergestellt', 'history'], 'backup.delete': ['Backup gelöscht', 'trash'],
  'world.reset': ['Welt zurückgesetzt', 'globe'], 'users.update': ['Benutzer geändert', 'users'], 'users.delete': ['Benutzer gelöscht', 'trash'], 'invites.create': ['Einladung erstellt', 'mail'], 'users.resetPassword': ['Passwort zurückgesetzt', 'key'],
  'panel.settings': ['Panel-Einstellungen', 'gear'], 'cloudflare.setup': ['Cloudflare eingerichtet', 'cloud'], 'cloudflare.disable': ['Cloudflare deaktiviert', 'cloud'], 'deploy.start': ['Installation auf anderem Server', 'rocket'],
  'system.export': ['System exportiert', 'download'], 'system.import': ['System importiert', 'upload'], 'system.factoryReset': ['Werkseinstellungen', 'warn'], 'trash.restore': ['Aus Papierkorb geholt', 'history'], 'storage.cleanup': ['Speicher aufgeräumt', 'sparkles'], 'storage.oldBackups': ['Alte Backups gelöscht', 'trash'],
  'server.port.add': ['Port hinzugefügt', 'network'], 'server.port.remove': ['Port entfernt', 'network'], 'backup.cancel': ['Backup abgebrochen', 'x'],
  'files.download': ['Datei heruntergeladen', 'download'], 'files.extract': ['Archiv entpackt', 'archive'], 'logs.share': ['Log geteilt', 'link'], 'logs.unshare': ['Log-Freigabe beendet', 'link'],
  'trash.empty': ['Papierkorb geleert', 'trash'], 'trash.purge': ['Endgültig gelöscht', 'trash'], 'system.undo': ['Rückgängig gemacht', 'history'],
  'schedule.create': ['Zeitplan erstellt', 'clock'], 'schedule.update': ['Zeitplan geändert', 'clock'], 'schedule.delete': ['Zeitplan gelöscht', 'trash'], 'schedule.run': ['Zeitplan ausgeführt', 'play'],
  'panel.restart': ['Panel neu gestartet', 'restart'], 'panel.apis': ['Externe Dienste geändert', 'gear'], 'deploy.package': ['Installationspaket erstellt', 'box'],
};

export default async function activity(ctx) {
  ctx.toolbar(h('h1', {}, 'Aktivität'));
  const list = h('div.list');
  const srvSel = select([{ value: '', label: 'Alle Server' }, ...[...S.servers.values()].map((s) => ({ value: s.id, label: s.name }))], '', () => load());
  const q = h('input.input', { placeholder: 'Filtern …', style: { width: '220px' } });
  srvSel.style.width = '200px';
  const page = h('div.page', {}, h('div.page-head', {}, h('div.title', {}, h('h1', {}, 'Aktivitätsprotokoll'), h('p', {}, 'Wer hat wann was gemacht – lückenlos nachvollziehbar.')), h('div.row', {}, q, srvSel)), h('div.card.pad-0', {}, list));
  ctx.content.append(page);
  let data = [];
  async function load() {
    data = await api.get('/panel/audit?limit=1000' + (srvSel.value ? '&server=' + srvSel.value : '')).catch(() => []);
    draw();
  }
  function draw() {
    const f = q.value.toLowerCase();
    const items = data.filter((a) => !f || JSON.stringify(a).toLowerCase().includes(f)).slice(0, 400);
    mount(list, items.length ? items.map((a) => {
      const [label, ico] = LABELS[a.action] || [a.action, 'activity'];
      const srv = a.serverId && S.servers.get(a.serverId);
      const detail = a.detail && typeof a.detail === 'object' ? Object.entries(a.detail).filter(([, v]) => v != null && v !== '').map(([k, v]) => (Array.isArray(v) ? v.join(', ') : typeof v === 'object' ? '' : `${v}`)).filter(Boolean).join(' · ') : '';
      return h('div.list-item', {}, h('div.card-title-icon', { style: { background: /delete|kill|factory|trash/.test(a.action) ? 'var(--red)' : 'var(--accent)' } }, ic(ico)),
        h('div.grow', { style: { minWidth: 0 } }, h('div.li-title.row', {}, label, srv ? h('a.badge.ellipsis', { href: `#/server/${srv.id}`, title: srv.name, style: { maxWidth: '100%', minWidth: 0 } }, srv.name) : null), h('div.li-sub.ellipsis', {}, document.createTextNode([a.user, a.kn ? t('per API: {0}', a.kn) : '', detail].filter(Boolean).join(' · ')))),
        h('span.small.muted.nowrap', { title: dateTime(a.t) }, ago(a.t)));
    }) : empty('activity', 'Keine Einträge', ''));
  }
  q.addEventListener('input', debounce(draw, 150));
  await load();
}
