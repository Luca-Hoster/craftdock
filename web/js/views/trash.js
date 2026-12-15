import { api } from '../api.js';
import { S } from '../state.js';
import { h, ic, mount, bytes, ago, dateTime, toastError, toast, confirm, askPassword, empty, busy, t as tr } from '../ui.js';
import { go } from '../app.js';

export default async function trash(ctx) {
  const canPurge = S.has('trash.purge');
  const emptyBtn = canPurge ? h('button.btn.sm.tinted.red', { onclick: emptyAll, disabled: true }, ic('trash'), 'Papierkorb leeren') : null;
  ctx.toolbar(h('h1', {}, 'Papierkorb'), emptyBtn);
  const list = h('div.list');
  const info = h('span.small.muted');
  ctx.content.append(h('div.page', {}, h('div.page-head', {}, h('div.title', {}, h('h1', {}, 'Papierkorb'), h('p', {}, 'Gelöschte Server, Dateien und Welten bleiben hier eine Weile liegen – nichts ist sofort weg.')), info), h('div.card.pad-0', {}, list)));
  const settings = await api.get('/panel/settings').catch(() => null);
  const auto = settings ? `Automatisch geleert nach ${settings.storage.trashDays} Tagen` : '';
  let items = [];
  async function load() {
    items = await api.get('/panel/trash').catch((e) => { toastError(e); return []; });
    const total = items.reduce((a, t) => a + (t.size || 0), 0);
    info.textContent = [items.length ? tr(`${items.length} Element(e) · ${bytes(total)}`) : '', tr(auto)].filter(Boolean).join(' · ');
    if (emptyBtn) emptyBtn.disabled = !items.length;
    mount(list, items.length ? items.map((t) => {
      const srv = t.serverId && S.servers.get(t.serverId);
      return h('div.list-item', {},
        h('div.card-title-icon', { style: { background: t.kind === 'server' ? 'var(--accent)' : 'var(--gray)' } }, ic(t.kind === 'server' ? 'server' : 'file')),
        h('div.grow', { style: { minWidth: 0 } }, h('div.li-title.ellipsis', {}, t.kind === 'server' ? `Server „${t.name}"` : t.name), h('div.li-sub', {}, `${t.kind === 'file' && srv ? srv.name + ' · ' : ''}${t.by ? tr('gelöscht {0} von {1}', ago(t.deletedAt), t.by) : tr('gelöscht {0}', ago(t.deletedAt))} · ${bytes(t.size)}`)),
        h('button.btn.sm', { onclick: (e) => busy(e.currentTarget, async () => {
          try { const r = await api.post(`/panel/trash/${encodeURIComponent(t.id)}/restore`); toast('Wiederhergestellt', t.name, 'success'); await S.loadServers(); if (r.kind === 'server' && t.serverId) go(`/server/${t.serverId}`); else load(); } catch (err) { toastError(err); }
        }) }, ic('history'), 'Wiederherstellen'),
        canPurge ? h('button.btn.sm.plain', { title: 'Endgültig löschen', onclick: async () => { if (await confirm({ title: 'Endgültig löschen?', text: `„${t.name}" (${bytes(t.size)}) kann danach nicht mehr wiederhergestellt werden.`, ok: 'Endgültig löschen', danger: true })) { await api.del(`/panel/trash/${encodeURIComponent(t.id)}`).catch(toastError); load(); } } }, ic('trash')) : null);
    }) : empty('trash', 'Papierkorb ist leer', 'Gelöschte Server und Dateien erscheinen hier und können wiederhergestellt werden.'));
  }
  async function emptyAll() {
    if (!items.length) return;
    const total = items.reduce((a, t) => a + (t.size || 0), 0);
    const servers = items.filter((t) => t.kind === 'server').length;
    const pw = await askPassword('Papierkorb komplett leeren?', tr('{0} Element(e) mit {1}', items.length, bytes(total)) + (servers ? tr(', darunter <b>{0} Server</b>,', servers) : '') + ' ' + tr('werden <b>endgültig</b> gelöscht und können nicht wiederhergestellt werden. Bestätige mit deinem Passwort.'));
    if (!pw) return;
    try {
      const r = await busy(emptyBtn, () => api.post('/panel/trash/empty', { password: pw }));
      toast('Papierkorb geleert', `${r.count} Element(e) · ${bytes(r.freed)} frei`, 'success');
    } catch (e) { toastError(e); }
    load();
  }
  await load();
}
