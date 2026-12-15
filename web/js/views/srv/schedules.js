import { api, live } from '../../api.js';
import { h, ic, mount, toastError, toast, confirm, sheet, busy, empty, menu, toggle, segmented, slider, dateTime, ago, checkbox, select, t, t as tr } from '../../ui.js';

const ACTIONS = {
  restart: ['Neustart', 'restart', '--accent'], backup: ['Backup', 'backup', '--orange'], command: ['Befehl', 'terminal', '--gray'],
  broadcast: ['Nachricht', 'message', '--indigo'], start: ['Start', 'play', '--green'], stop: ['Stopp', 'stop', '--red'],
};
const DAYS = [[1, 'Mo'], [2, 'Di'], [3, 'Mi'], [4, 'Do'], [5, 'Fr'], [6, 'Sa'], [0, 'So']];
function describe(t) {
  if (t.type === 'interval') { const m = Number(t.minutes); return m % 1440 === 0 ? `alle ${m / 1440} Tag(e)` : m % 60 === 0 ? `alle ${m / 60} Std` : `alle ${m} Min`; }
  if (t.type === 'daily') {
    const d = t.days && t.days.length && t.days.length < 7 ? DAYS.filter(([n]) => t.days.includes(n)).map(([, l]) => tr(l)).join(', ') : 'täglich';
    return `${d} um ${(t.times || []).join(', ')} Uhr`;
  }
  return `Cron: ${t.expr}`;
}
const TEMPLATES = [
  { name: 'Täglicher Neustart', action: { type: 'restart', warn: true, warnSeconds: 300 }, trigger: { type: 'daily', times: ['04:00'], days: [] }, icon: 'restart' },
  { name: 'Backup alle 6 Stunden', action: { type: 'backup' }, trigger: { type: 'interval', minutes: 360 }, icon: 'backup' },
  { name: 'Nächtliches Backup', action: { type: 'backup' }, trigger: { type: 'daily', times: ['03:30'], days: [] }, icon: 'moon' },
  { name: 'Stündliche Discord-Erinnerung', action: { type: 'broadcast', value: '§bTritt unserem Discord bei!' }, trigger: { type: 'interval', minutes: 60 }, onlyIfOnline: true, icon: 'message' },
  { name: 'Neustart, wenn leer', action: { type: 'restart', warn: false }, trigger: { type: 'interval', minutes: 720 }, onlyIfEmpty: true, onlyIfOnline: true, icon: 'sleep' },
];

export default async function schedulesTab(ctx) {
  const { sid } = ctx;
  const can = (ctx.server().perms || []).includes('schedules');
  const el = h('div.col.gap-16');
  const listEl = h('div.list');
  let items = [];

  async function load() {
    items = await api.get(`/servers/${sid}/schedules`).catch(() => []);
    mount(listEl, items.length ? items.map(row) : empty('calendar', 'Keine Zeitpläne', 'Automatisiere Neustarts, Backups und Nachrichten – mit Countdown-Warnungen für Spieler.'));
  }
  function row(s) {
    const [label, ico, col] = ACTIONS[s.action.type] || ['?', 'info', '--gray'];
    const next = h('span');
    const upd = () => { next.textContent = t(s.enabled && s.nextRun ? `nächste: ${dateTime(s.nextRun)} (${ago(s.nextRun)})` : 'pausiert'); };
    upd();
    return h('div.list-item', { style: { opacity: s.enabled ? 1 : 0.6 } },
      h('div.card-title-icon', { style: { background: `var(${col})` } }, ic(ico)),
      h('div.grow', { style: { minWidth: 0 } },
        h('div.li-title.row', {}, s.name || label, h('span.badge', {}, label), s.onlyIfEmpty ? h('span.badge', {}, 'nur wenn leer') : null, s.onlyIfOnline ? h('span.badge', {}, 'nur online') : null),
        h('div.li-sub', {}, describe(s.trigger), ' · ', next, s.lastRun ? ` · zuletzt ${ago(s.lastRun)}: ${s.lastResult || ''}` : '')),
      can ? toggle(s.enabled, async (on) => { await api.patch(`/servers/${sid}/schedules/${s.id}`, { enabled: on }).catch(toastError); load(); }) : null,
      can ? h('button.icon-btn', { onclick: (e) => menu(e.currentTarget, [
        { label: 'Jetzt ausführen', icon: 'play', onClick: async () => { await api.post(`/servers/${sid}/schedules/${s.id}/run`).catch(toastError); toast('Wird ausgeführt', s.name || label, 'success', 2000); setTimeout(load, 1500); } },
        { label: 'Bearbeiten', icon: 'edit', onClick: () => edit(s) },
        '-',
        { label: 'Löschen', icon: 'trash', danger: true, onClick: async () => { if (await confirm({ title: 'Zeitplan löschen?', text: s.name || label, ok: 'Löschen', danger: true })) { await api.del(`/servers/${sid}/schedules/${s.id}`).catch(toastError); load(); } } },
      ]) }, ic('more')) : null);
  }

  function edit(existing, template) {
    const d = structuredClone(existing || template || { name: '', action: { type: 'restart', warn: true, warnSeconds: 300 }, trigger: { type: 'daily', times: ['04:00'], days: [] } });
    d.trigger.times = d.trigger.times || ['04:00']; d.trigger.days = d.trigger.days || []; d.trigger.minutes = d.trigger.minutes || 60; d.trigger.expr = d.trigger.expr || '0 4 * * *';
    const body = h('div.col.gap-16');
    const render = () => {
      const a = d.action, t = d.trigger;
      const valueField = a.type === 'command'
        ? h('div.field', {}, h('label', {}, 'Befehl(e)'), h('textarea.input.mono', { rows: 3, value: a.value || '', placeholder: 'say Hallo\ntime set day', oninput: (e) => (a.value = e.target.value) }), h('div.hint', {}, 'Ein Befehl pro Zeile, ohne /'))
        : a.type === 'broadcast' ? h('div.field', {}, h('label', {}, 'Nachricht an alle Spieler'), h('input.input', { value: a.value || '', placeholder: '§aWillkommen!', oninput: (e) => (a.value = e.target.value) }), h('div.hint', {}, '§-Farbcodes möglich'))
        : null;
      const warn = ['restart', 'stop'].includes(a.type) ? h('div.settings-group', {},
        h('div.setting', {}, h('div.s-text', {}, h('div.s-title', {}, 'Spieler vorher warnen'), h('div.s-desc', {}, 'Countdown im Chat, nur wenn jemand online ist')), h('div.s-ctrl', {}, toggle(a.warn !== false, (v) => { a.warn = v; render(); }))),
        a.warn !== false ? h('div.setting', {}, h('div.s-text', {}, h('div.s-title', {}, 'Vorlaufzeit')), h('div.s-ctrl', {}, select([{ value: 60, label: '1 Minute' }, { value: 300, label: '5 Minuten' }, { value: 600, label: '10 Minuten' }], a.warnSeconds || 300, (v) => (a.warnSeconds = Number(v))))) : null) : null;
      let trig;
      if (t.type === 'daily') trig = h('div.col.gap-12', {},
        h('div.field', {}, h('label', {}, 'Uhrzeiten'), h('div.row.wrap', {}, t.times.map((x, i) => h('div.row.gap-4', {}, h('input.input', { type: 'time', value: x, style: { width: '120px' }, oninput: (e) => (t.times[i] = e.target.value) }), t.times.length > 1 ? h('button.btn.sm.plain.icon', { onclick: () => { t.times.splice(i, 1); render(); } }, ic('x')) : null)), h('button.btn.sm', { onclick: () => { t.times.push('12:00'); render(); } }, ic('plus'), 'Uhrzeit'))),
        h('div.field', {}, h('label', {}, 'Wochentage'), h('div.row.wrap', {}, DAYS.map(([n, l]) => { const on = !t.days.length || t.days.includes(n); return h('button.btn.sm' + (on ? '.primary' : ''), { onclick: () => { let days = t.days.length ? t.days : DAYS.map(([x]) => x); days = on ? days.filter((x) => x !== n) : [...days, n]; t.days = days.length === 7 ? [] : days; render(); } }, l); }), h('span.hint', {}, t.days.length ? '' : 'jeden Tag'))));
      else if (t.type === 'interval') trig = h('div.field', {}, h('label', {}, 'Intervall'), slider({ min: 5, max: 1440, step: 5, value: t.minutes, format: (v) => tr(v >= 60 ? `${Math.floor(v / 60)} Std${v % 60 ? ' ' + (v % 60) + ' Min' : ''}` : v + ' Min'), onInput: (v) => (t.minutes = v) }));
      else trig = h('div.field', {}, h('label', {}, 'Cron-Ausdruck'), h('input.input.mono', { value: t.expr, oninput: (e) => (t.expr = e.target.value) }), h('div.hint', {}, 'Minute Stunde Tag Monat Wochentag · z. B. „*/30 * * * *" = alle 30 Minuten, „0 4 * * 1-5" = werktags 4 Uhr'));
      mount(body,
        h('div.field', {}, h('label', {}, 'Name'), h('input.input', { value: d.name, placeholder: 'z. B. Nächtlicher Neustart', oninput: (e) => (d.name = e.target.value) })),
        h('div.field', {}, h('label', {}, 'Aktion'), segmented(Object.entries(ACTIONS).map(([v, [l, i]]) => ({ value: v, label: l, icon: i })), a.type, (v) => { a.type = v; render(); })),
        valueField, warn,
        h('div.field', {}, h('label', {}, 'Wann?'), segmented([{ value: 'daily', label: 'Uhrzeit' }, { value: 'interval', label: 'Intervall' }, { value: 'cron', label: 'Cron' }], t.type, (v) => { t.type = v; render(); })),
        trig,
        h('div.row.wrap.gap-16', {}, checkbox('Nur wenn Server online', !!d.onlyIfOnline, (v) => (d.onlyIfOnline = v)), checkbox('Nur wenn niemand online', !!d.onlyIfEmpty, (v) => (d.onlyIfEmpty = v))));
    };
    render();
    sheet({
      title: existing ? 'Zeitplan bearbeiten' : 'Neuer Zeitplan', icon: 'calendar', size: 'wide', body,
      foot: (s) => [h('button.btn', { onclick: () => s.close() }, 'Abbrechen'), h('button.btn.primary', {
        onclick: (e) => busy(e.currentTarget, async () => {
          try {
            if (existing) await api.patch(`/servers/${sid}/schedules/${existing.id}`, d);
            else await api.post(`/servers/${sid}/schedules`, { ...d, enabled: true });
            toast('Zeitplan gespeichert', describe(d.trigger), 'success');
            s.close(); load();
          } catch (err) { toastError(err); }
        }),
      }, 'Speichern')],
    });
  }

  el.append(
    h('div.row', {}, h('h2.grow', {}, 'Zeitpläne'), can ? h('button.btn.primary', { onclick: () => edit() }, ic('plus'), 'Neuer Zeitplan') : null),
    h('div.card.pad-0', {}, listEl),
    can ? h('div', {}, h('div.group-title', {}, 'Vorlagen'), h('div.grid.auto-sm', {}, TEMPLATES.map((t) => h('div.choice', { onclick: () => edit(null, t) }, h('div.ch-title', {}, ic(t.icon), t.name), h('div.ch-desc', {}, describe(t.trigger)))))) : null);
  await load();
  const offs = [live.on('schedules', ({ sid: id }) => id === sid && load())];
  const timer = setInterval(load, 60000);
  return { el, cleanup: () => { offs.forEach((f) => f()); clearInterval(timer); } };
}
