import { api } from '../../api.js';
import { S } from '../../state.js';
import { h, ic, mount, bytes, dateTime, ago, duration, toastError, toast, confirm, ask, busy, empty, menu, toggle, spinner, t } from '../../ui.js';
import { go } from '../../app.js';
import { guard } from '../../guard.js';

export default async function backupsTab(ctx) {
  const { sid } = ctx;
  const el = h('div.col.gap-16');
  const listEl = h('div.list');
  const head = h('div.grid.c4');
  const settingsBox = h('div');
  let data;

  async function load() {
    data = await api.get(`/servers/${sid}/backups`).catch((e) => { toastError(e); return null; });
    if (!data) return;
    const total = data.list.reduce((a, b) => a + b.size, 0);
    const last = data.list[0];
    const st = await api.get('/panel/settings').then((s) => s.storage).catch(() => null);
    const tile = (label, value, sub, ico, col) => h('div.card.stat-card', {}, h('div.stat', {}, h('div.stat-label', {}, h('span', { style: { color: `var(${col})`, display: 'flex' } }, ic(ico)), label), h('div.stat-value', { style: { fontSize: '22px' } }, value), h('div.stat-sub', {}, sub)));
    mount(head,
      tile('Backups', String(data.list.length), `${data.list.filter((b) => b.locked).length} gesperrt`, 'backup', '--orange'),
      tile('Belegt', bytes(total), st ? `Budget gesamt: ${st.backupBudgetGB} GB` : '', 'disk', '--purple'),
      tile('Letztes Backup', last ? ago(last.created) : 'nie', last ? dateTime(last.created) : 'Jetzt eines erstellen!', 'clock', '--accent'),
      tile('Aufbewahrung', st ? `${st.keepLast}+${st.daily}+${st.weekly}+${st.monthly}` : '–', 'Letzte + tägl. + wöch. + monatl.', 'history', '--green'));
    mount(listEl, data.list.length ? data.list.map(row) : empty('backup', 'Noch keine Backups', 'Backups sichern Welten, Konfiguration und Add-ons. Sie funktionieren auch im laufenden Betrieb.'));
    renderSettings(st);
  }

  function row(b) {
    const ver = b.software ? `${b.software.type} ${b.software.mcVersion || ''}` : '';
    return h('div.list-item', {},
      h('div.card-title-icon', { style: { background: b.auto ? 'var(--gray)' : 'var(--orange)' } }, ic(b.locked ? 'lock' : 'backup')),
      h('div.grow', { style: { minWidth: 0 } },
        h('div.li-title.row', {}, dateTime(b.created), b.auto ? h('span.badge', {}, 'Automatisch') : null, b.locked ? h('span.badge.yellow', {}, ic('lock'), 'Gesperrt') : null),
        h('div.li-sub.ellipsis', {}, [b.found ? t('Wiedergefunden (die Liste der Backups fehlte)') : b.note, `${bytes(b.size)}`, b.files ? t(`${b.files} Dateien`) : null, b.duration ? duration(b.duration, true) : null, ver, b.by ? t(`von ${b.by}`) : null].filter(Boolean).join(' · '))),
      h('button.btn.sm', { onclick: () => restore(b) }, ic('history'), 'Wiederherstellen'),
      h('button.icon-btn', { onclick: (e) => menu(e.currentTarget, [
        { label: 'Herunterladen', icon: 'download', onClick: () => { location.href = `/api/servers/${sid}/backups/${b.id}/download`; } },
        { label: 'Notiz bearbeiten', icon: 'edit', onClick: async () => { const n = await ask('Notiz', { value: b.note || '', required: false }); if (n !== null) { await api.patch(`/servers/${sid}/backups/${b.id}`, { note: n }).catch(toastError); load(); } } },
        { label: b.locked ? 'Entsperren' : 'Sperren (nie automatisch löschen)', icon: b.locked ? 'unlock' : 'lock', onClick: async () => { await api.patch(`/servers/${sid}/backups/${b.id}`, { locked: !b.locked }).catch(toastError); load(); } },
        '-',
        { label: 'Löschen', icon: 'trash', danger: true, disabled: b.locked, onClick: async () => { if (await confirm({ title: 'Backup endgültig löschen?', text: `${dateTime(b.created)} · ${bytes(b.size)}<br>Dies kann nicht rückgängig gemacht werden.`, ok: 'Löschen', danger: true })) { try { await api.del(`/servers/${sid}/backups/${b.id}`); toast('Backup gelöscht', '', 'success', 2000); load(); } catch (err) { toastError(err); } } } },
      ]) }, ic('more')));
  }

  async function create(btn) {
    const note = await ask('Backup erstellen', { label: 'Notiz (optional)', placeholder: 'z. B. Vor dem Nether-Update', required: false, ok: 'Backup starten', icon: 'backup', text: ctx.server().state === 'online' ? 'Der Server läuft weiter – vorher wird die Welt sicher gespeichert.' : '' });
    if (note === null) return;
    // Knopf dreht, solange Platz und laufende Backups geprüft werden – deren Fehler kommen jetzt als Meldung zurück
    await busy(btn, async () => {
      try { await api.post(`/servers/${sid}/backups`, { note }); toast('Backup läuft', 'Fortschritt oben im Banner', 'info', 2500); } catch (e) { toastError(e); }
    });
  }
  async function restore(b) {
    const r = await confirm({
      title: 'Backup wiederherstellen?', icon: 'history',
      text: `Der Server wird auf den Stand vom <b>${dateTime(b.created)}</b> zurückgesetzt${ctx.server().state === 'online' ? ' und dafür kurz gestoppt' : ''}.`,
      ok: 'Wiederherstellen', danger: true, check: { label: 'Vorher Sicherheits-Backup vom aktuellen Stand anlegen (empfohlen)', value: true },
    });
    if (!r) return;
    try { await api.post(`/servers/${sid}/backups/${b.id}/restore`, { safety: r.checked !== false }); toast('Wiederherstellung läuft', 'Fortschritt oben im Banner', 'info'); } catch (e) { toastError(e); }
  }

  let rulesDirty = () => false;
  function renderSettings(st) {
    if (settingsBox.firstChild && rulesDirty()) return; // Liste neu geladen: halb ausgefüllte Regeln stehen lassen (1.10.0)
    const cfg = ctx.server().backup || { keep: 10, exclude: [] };
    const can = (ctx.server().perms || []).includes('settings');
    const excl = h('textarea.input.mono', { rows: 4, value: (cfg.exclude || []).join('\n'), placeholder: 'z. B.\nplugins/dynmap/web\nworld/region-backup', disabled: !can });
    const keep = h('input.input', { type: 'number', min: 1, max: 200, value: cfg.keep || st?.keepLast || 5, style: { width: '90px' }, disabled: !can || !cfg.keepOverride });
    const override = toggle(!!cfg.keepOverride, (on) => { keep.disabled = !on; }, { disabled: !can });
    const state = () => JSON.stringify([override.checked, override.checked ? Number(keep.value) : 0, excl.value.trim()]);
    let saved = state();
    rulesDirty = () => state() !== saved;
    const save = async () => {
      try {
        await api.patch(`/servers/${sid}`, { backup: { keep: Number(keep.value), keepOverride: override.checked, exclude: excl.value.split('\n').map((x) => x.trim()).filter(Boolean) } });
        saved = state();
        toast('Gespeichert', '', 'success', 2000);
        return true;
      } catch (err) { toastError(err); }
    };
    guard({ el: excl, dirty: rulesDirty, save });
    mount(settingsBox, h('div.card', {},
      h('div.card-head.wraps', {}, h('div.card-title-icon', { style: { background: 'var(--gray)' } }, ic('gear')), h('h3.grow', {}, 'Backup-Regeln'), h('button.btn.sm.plain', { onclick: () => go('/settings/storage') }, 'Globale Speicherregeln', ic('chevronRight'))),
      h('div.settings-group', { style: { boxShadow: 'none', background: 'var(--card-2)' } },
        h('div.setting.wraps', {}, h('div.s-text', {}, h('div.s-title', {}, 'Eigene Anzahl „letzte Backups"'), h('div.s-desc', {}, `Sonst gilt das globale Profil (${st ? st.keepLast : '?'} + Tages/Wochen/Monats-Backups)`)), h('div.s-ctrl', {}, keep, override)),
        h('div.setting.stack', {}, h('div.s-text', {}, h('div.s-title', {}, 'Ausschließen'), h('div.s-desc', {}, 'Ein Pfad pro Zeile (relativ zum Serverordner). Logs, Caches und Karten-Kacheln sind bereits ausgeschlossen.')), h('div.s-ctrl', {}, excl))),
      can ? h('div.row.mt-12', {}, h('span.spacer'), h('button.btn.sm.primary', { onclick: (e) => busy(e.currentTarget, save) }, 'Speichern')) : null,
      h('p.tiny.faint.mt-12', {}, 'Tipp: Unter „Zeitpläne" lassen sich automatische Backups einrichten (z. B. täglich 4 Uhr).')));
  }

  el.append(
    h('div.row.head-wrap', {}, h('h2.grow', {}, 'Backups'), h('button.btn', { onclick: () => go(`/server/${sid}/schedules`) }, ic('calendar'), 'Automatisch planen'), h('button.btn.primary', { onclick: (e) => create(e.currentTarget) }, ic('plus'), 'Backup erstellen')),
    head,
    h('div.grid.c3', { style: { alignItems: 'start' } }, h('div.card.pad-0.span-2', {}, listEl), settingsBox));
  await load();
  const offs = [S.on('task', ({ sid: id, task }) => { if (id === sid && !task) setTimeout(load, 500); })];
  return { el, cleanup: () => offs.forEach((f) => f()) };
}
