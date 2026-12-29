// API-Schlüssel anlegen und ändern (1.11.0) – benutzt von Einstellungen → Konto und von „API live“
import { api } from '../api.js';
import { S } from '../state.js';
import { h, ic, mount, segmented, checkbox, sheet, busy, toast, toastError, copyField, confirm, ago } from '../ui.js';
import { t } from '../i18n.js';
import { serverIcon } from './common.js';

const raw = (s) => document.createTextNode(s); // Namen, die Benutzer vergeben haben, nie übersetzen

// Was darf der Schlüssel? Kurzer Text für Listen und Karten
export function scopeText(k) {
  if (!k.scope) return t('Alles, was dein Konto darf');
  const n = k.scope.servers.filter((sid) => S.servers.has(sid)).length;
  if (!n) return t(k.scope.create ? 'darf nur neue Server anlegen' : 'kein Server ausgewählt');
  return [n === 1 ? t('auf 1 Server begrenzt') : t(`auf ${n} Server begrenzt`), k.scope.create ? t('darf neue anlegen') : ''].filter(Boolean).join(' · ');
}

// Fenster zum Anlegen (key = null) oder Ändern. done() läuft nach dem Speichern.
export function editKey(key, done) {
  const servers = S.sortedServers();
  const picked = new Set(key && key.scope ? key.scope.servers : []);
  let limited = key ? !!key.scope : servers.length > 0 || S.has('servers.create'); // nie die weiteste Stufe vorwählen, wenn es anders geht
  let create = !!(key && key.scope && key.scope.create);
  const name = h('input.input', { value: key ? key.name : '', maxlength: 40, placeholder: 'z. B. Discord-Bot' });
  const pw = h('input.input', { type: 'password', autocomplete: 'current-password' });
  const area = h('div.col.gap-12');
  const draw = () => mount(area, limited ? [
    servers.length ? h('div.ak-list', {}, servers.map((s) => {
      const c = checkbox(null, picked.has(s.id), (on) => (on ? picked.add(s.id) : picked.delete(s.id)));
      c.classList.add('ak-row');
      c.append(serverIcon(s, 'sm'), h('span.ellipsis.grow', {}, raw(s.name)));
      return c;
    })) : h('p.small.muted', {}, 'Noch keine Server'),
    S.has('servers.create') ? h('div', {}, checkbox('Darf neue Server anlegen', create, (on) => (create = on)), h('p.tiny.muted', { style: { margin: '3px 0 0 26px' } }, 'Was er anlegt, darf er danach auch bedienen.')) : null,
    h('p.small.muted', {}, 'Auf diesen Servern darf er alles, was dein Konto dort darf, auch Dateien und Mods ändern. Gib ihn nur Programmen, denen du vertraust. Andere Server, Benutzer und Einstellungen sind für ihn gesperrt.'),
  ] : h('p.small.muted', {}, 'Der Schlüssel darf alles, was dein Konto darf – auch bei Servern, die später dazukommen. Nur für Programme, denen du voll vertraust.'));
  draw();
  // Enter zweimal schnell gedrückt: nur einmal speichern (busy sperrt nur den Knopf)
  let saving = false;
  const save = (btn) => { if (saving) return; saving = true; return busy(btn, send).finally(() => (saving = false)); };
  const send = async () => {
    const scope = limited ? { servers: [...picked], create } : null;
    if (!name.value.trim()) { name.focus(); return toast('Bitte einen Namen eingeben', '', 'warn'); }
    if (limited && !picked.size && !create) return toast('Bitte mindestens einen Server auswählen', '', 'warn');
    if (!pw.value) { pw.focus(); return toast('Bitte dein Passwort eingeben', '', 'warn'); }
    try {
      const body = { name: name.value.trim(), password: pw.value, scope };
      const r = key ? await api.patch('/auth/me/keys/' + key.id, body) : await api.post('/auth/me/keys', body);
      sh.close();
      if (key) toast('Gespeichert', '', 'success', 1500);
      else sheet({ title: 'API-Schlüssel', icon: 'key', body: h('div.col.gap-12', {}, h('p.muted', {}, 'Wird nur einmal angezeigt:'), copyField(r.key)) });
      if (done) done();
    } catch (e) { toastError(e); }
  };
  const field = (label, el) => h('label.col.gap-6', {}, h('span.small', { style: { fontWeight: 570 } }, label), el);
  const state = () => JSON.stringify([name.value.trim(), limited, [...picked].sort(), pw.value, create]);
  const first = state();
  const sh = sheet({
    dirty: () => state() !== first,
    title: key ? 'API-Schlüssel bearbeiten' : 'Neuer API-Schlüssel', icon: 'key',
    subtitle: key ? 'Der Schlüssel selbst bleibt gleich.' : null,
    body: h('form.ak-form.col.gap-16', { onsubmit: (e) => { e.preventDefault(); save(ok); } },
      field('Name', name),
      h('div.col.gap-12', {}, h('span.small', { style: { fontWeight: 570 } }, 'Was darf er steuern?'),
        segmented([{ value: 'some', label: 'Nur bestimmte Server' }, { value: 'all', label: 'Alles' }], limited ? 'some' : 'all', (v) => { limited = v === 'some'; draw(); }), area),
      field('Dein Passwort zur Bestätigung', pw), h('button.hidden', { type: 'submit' })),
    foot: (a) => [h('button.btn', { onclick: () => a.tryClose() }, 'Abbrechen'), h('button.btn.primary', { onclick: (e) => save(e.currentTarget) }, key ? 'Speichern' : 'Erstellen')],
  });
  const ok = sh.foot.querySelector('.btn.primary');
}

export async function revokeKey(k) {
  if (!await confirm({ title: 'Schlüssel widerrufen?', text: k.name, ok: 'Widerrufen', danger: true })) return false;
  try { await api.del('/auth/me/keys/' + k.id); return true; } catch (e) { toastError(e); return false; }
}

export const keyRow = (k, reload) => h('div.list-item.ak-key', {}, ic('key'),
  h('div.grow', { style: { minWidth: 0 } }, h('div.li-title.ellipsis', {}, raw(k.name)),
    h('div.li-sub', {}, raw([scopeText(k), k.lastUsed ? t('benutzt ' + ago(k.lastUsed)) : t('nie benutzt')].join(' · '))),
    h('div.li-sub', {}, `${k.prefix}… · erstellt ${ago(k.created)}`)),
  h('button.btn.sm.plain', { title: 'Bearbeiten', onclick: () => editKey(k, reload) }, ic('edit')),
  h('button.btn.sm.plain', { title: 'Widerrufen', onclick: async () => { if (await revokeKey(k)) reload(); } }, ic('trash')));
