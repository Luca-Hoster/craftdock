// Log teilen – Fenster mit Ablaufwahl, neuem Link und den noch aktiven Links (eigenes System statt mclo.gs, 1.5.2)
import { api } from '../../api.js';
import { h, ic, mount, sheet, segmented, copyField, toastError, toast, busy, spinner, bytes, t } from '../../ui.js';

const DURATIONS = [{ value: '1', label: '1 Stunde' }, { value: '24', label: '24 Stunden' }, { value: '168', label: '7 Tage' }];

function left(ms) {
  const m = Math.max(1, Math.round(ms / 60e3));
  if (m < 60) return `noch ${m} Min.`;
  const hrs = Math.round(m / 60);
  return hrs < 48 ? `noch ${hrs} Std.` : `noch ${Math.round(hrs / 24)} Tage`;
}

export function shareLogSheet(sid) {
  let hours = '24';
  const result = h('div');
  const listBox = h('div.col.gap-8');
  const renderList = async () => {
    let list = [];
    try { list = await api.get(`/servers/${sid}/logs/shares`); } catch (e) { mount(listBox, h('div.small.muted', {}, e.message)); return; }
    if (!list.length) { mount(listBox, h('div.small.muted', {}, 'Gerade ist kein Log geteilt.')); return; }
    mount(listBox, list.map((s) => h('div.list-item.ls-item', {},
      h('div.li-icon', {}, ic('link')),
      h('div.grow', { style: { minWidth: 0 } },
        h('div.li-title.ls-url', {}, h('a', { href: s.url, target: '_blank', rel: 'noopener' }, s.url.replace(/^https?:\/\//, ''))),
        h('div.li-sub', {}, `${left(s.expires - Date.now())} · ${bytes(s.size)}${s.source === 'console' ? ' · ' + t('aus der Konsole') : ''}`)),
      h('div.row.gap-8.ls-acts', {},
        h('button.btn.sm', { title: 'Link kopieren', onclick: () => navigator.clipboard ? navigator.clipboard.writeText(s.url).then(() => toast('Kopiert', '', 'success', 1500)) : null }, ic('copy')),
        s.canDelete ? h('button.btn.sm.tinted.red', { title: 'Jetzt löschen', onclick: (e) => busy(e.currentTarget, async () => {
          try { await api.del(`/servers/${sid}/logs/shares/${s.id}`); toast('Gelöscht', 'Der Link funktioniert nicht mehr.', 'success', 2000); if (result.dataset.id === s.id) mount(result); renderList(); } catch (err) { toastError(err); }
        }) }, ic('trash')) : null))));
  };
  const share = (e) => busy(e.currentTarget, async () => {
    try {
      const r = await api.post(`/servers/${sid}/logs/share`, { file: 'latest.log', hours: Number(hours) });
      result.dataset.id = r.id;
      mount(result, h('div.banner.ls-new', {}, ic('check'), h('div.grow', { style: { minWidth: 0 } },
        h('div.b-title', {}, 'Link erstellt'),
        h('div.b-text', {}, `Wird ${left(r.expires - Date.now()).replace('noch ', 'in ')} automatisch gelöscht.`),
        h('div.mt-8', {}, copyField(r.url)))));
      renderList();
    } catch (err) { toastError(err); }
  });
  sheet({
    title: 'Log teilen', icon: 'link',
    subtitle: 'Erstellt einen Link zum aktuellen Server-Log – z. B. für jemanden, der dir bei einem Fehler hilft. Das Log bleibt auf deinem eigenen Panel – kein fremder Dienst.',
    body: h('div.col.gap-16', {},
      h('div.col.gap-8', {}, h('div.small.muted', {}, 'Automatisch löschen nach'), segmented(DURATIONS, hours, (v) => { hours = v; })),
      h('div.ls-note', {}, ic('shield'), h('span', {}, 'IP-Adressen, Passwörter und Schlüssel werden vor dem Teilen automatisch ausgeblendet – ein kurzer Blick vor dem Weitergeben schadet trotzdem nicht. Jeder mit dem Link kann das Log lesen, Spielernamen und Chat bleiben sichtbar.')),
      h('div.row', {}, h('button.btn.primary', { onclick: share }, ic('link'), 'Link erstellen')),
      result,
      h('div.col.gap-8', {}, h('h4', { style: { margin: '6px 0 0' } }, 'Aktive Links'), listBox)),
  });
  mount(listBox, spinner());
  renderList();
}
