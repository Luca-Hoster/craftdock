import { api } from '../api.js';
import { S } from '../state.js';
import { h, ic, mount, avatar, ago, dateTime, toastError, toast, sheet, busy, confirm, askPassword, menu, copyField, select, checkbox, toggle, segmented } from '../ui.js';
import { go } from '../app.js';
import { t, tParts } from '../i18n.js';
import { userActivity } from './useractivity.js';

const raw = (s) => document.createTextNode(String(s)); // eigene Namen nie übersetzen

const ROLE = { owner: ['Besitzer', 'yellow'], admin: ['Administrator', 'accent'], member: ['Mitglied', ''] };

// Rechte-Editor (global + pro Server), wiederverwendet für Benutzer & Einladungen
function permEditor(P, init) {
  const st = { role: init.role || 'member', perms: new Set(init.perms || []), servers: structuredClone(init.servers || {}), allServers: init.allServers ? [...init.allServers] : null };
  const el = h('div.col.gap-16');
  const presetOf = (list) => {
    if (!list || !list.length) return 'none';
    for (const [k, p] of Object.entries(P.presets)) if (p.server.length === list.length && p.server.every((x) => list.includes(x))) return k;
    return 'custom';
  };
  // Aktualisiert sich selbst, ohne den Editor neu aufzubauen (1.8.1): vorher sprang die Ansicht bei jedem Häkchen,
  // und die Liste klappte zu, sobald die Auswahl zufällig einer Vorlage entsprach.
  function serverRow(label, list, onChange, sub) {
    let cur = new Set(list || []);
    const boxes = {};
    const sync = () => {
      for (const [k, b] of Object.entries(boxes)) b.input.checked = cur.has(k);
      onChange([...cur]);
    };
    for (const [k, l] of Object.entries(P.server)) boxes[k] = checkbox(l, cur.has(k), (on) => {
      on ? cur.add(k) : cur.delete(k);
      if (cur.size && !cur.has('view')) cur.add('view');
      sync();
      sel.value = presetOf([...cur]);
    });
    const details = h('div.row.wrap', { style: { gap: '6px 14px', padding: '6px 0 4px' } }, Object.values(boxes));
    const sel = select([{ value: 'none', label: 'Kein Zugriff' }, ...Object.entries(P.presets).map(([k, p]) => ({ value: k, label: p.label })), { value: 'custom', label: 'Benutzerdefiniert …' }], presetOf(list), (v) => {
      details.classList.toggle('hidden', v !== 'custom');
      if (v === 'custom') return;
      cur = new Set(v === 'none' ? [] : P.presets[v].server);
      sync();
    });
    sel.style.width = '200px';
    details.classList.toggle('hidden', sel.value !== 'custom');
    return h('div.setting.stack', {}, h('div.row', {}, h('div.s-text', {}, h('div.s-title', {}, label), sub ? h('div.s-desc', {}, sub) : null), sel), details);
  }
  function render() {
    const admin = st.role === 'admin';
    mount(el,
      S.isAdmin ? h('div.field', {}, h('label', {}, 'Rolle'), segmented([{ value: 'member', label: 'Mitglied' }, { value: 'admin', label: 'Administrator' }], st.role, (v) => { st.role = v; render(); })) : null,
      admin ? h('div.banner', {}, ic('shield'), h('div', {}, h('div.b-title', {}, 'Administratoren dürfen alles'), h('div.b-text', {}, 'Voller Zugriff auf alle Server, Benutzer und Einstellungen.'))) : [
        h('div', {}, h('div.group-title', {}, 'Panel-Rechte'), h('div.settings-group', {}, Object.entries(P.global).map(([k, l]) => h('div.setting', {}, h('div.s-text', {}, h('div.s-title', {}, l)), h('div.s-ctrl', {}, toggle(st.perms.has(k), (on) => (on ? st.perms.add(k) : st.perms.delete(k)))))))),
        h('div', {}, h('div.group-title', {}, 'Server-Zugriff'), h('div.settings-group', {},
          serverRow('Alle Server', st.allServers, (l) => (st.allServers = l.length ? l : null), 'Gilt auch für zukünftige Server'),
          [...S.servers.values()].map((s) => serverRow(raw(s.name), st.servers[s.id], (l) => { if (l.length) st.servers[s.id] = l; else delete st.servers[s.id]; }, `${s.loader ? t(s.loader.name) : s.type} ${s.mcVersion || ''}`)))),
      ]);
  }
  render();
  return { el, value: () => ({ role: st.role, perms: [...st.perms], servers: st.servers, allServers: st.allServers }) };
}

export default async function usersView(ctx) {
  const P = await api.get('/panel/perms');
  ctx.toolbar(h('h1', {}, 'Benutzer'), h('button.btn.primary', { onclick: () => createInvite() }, ic('mail'), 'Einladen'));
  const page = h('div.page');
  const usersEl = h('div.list');
  const invitesEl = h('div.list');
  const actEl = h('div');
  let gone = false;
  let act = null; // Aktivität (1.10.0) – nur mit dem Recht, das Protokoll zu sehen
  // Reihenfolge (Wunsch von Luca, 1.10.0): Einladungen, Benutzer & Rechte, Aktivität ganz unten
  page.append(
    h('div.page-head', {}, h('div.title', {}, h('h1', {}, 'Einladungen'), h('p', {}, 'Lade Freunde oder dein Team per Link ein und lege genau fest, was sie sehen und tun dürfen.')), h('button.btn', { onclick: () => createInvite() }, ic('plus'), 'Neue Einladung')),
    h('div.card.pad-0', {}, invitesEl),
    h('h2.mt-24', { style: { marginBottom: '10px' } }, 'Benutzer & Rechte'),
    h('div.card.pad-0', {}, usersEl),
    actEl);
  ctx.content.append(page);

  async function load() {
    const [users, invites] = await Promise.all([api.get('/panel/users'), api.get('/panel/invites')]);
    if (act) act.refresh(users).catch(() => {});
    else if (S.has('audit.view')) userActivity(users).then((a) => { if (gone) return a.destroy(); act = a; mount(actEl, a.el); }).catch(() => {});
    mount(usersEl, users.map((u) => {
      const [rl, rc] = ROLE[u.role];
      const nServers = t(u.allServers ? 'alle Server' : `${Object.keys(u.servers || {}).length} Server`);
      return h('div.list-item.user-row', { style: { opacity: u.disabled ? 0.5 : 1 } }, avatar(u, 'lg'),
        h('div.grow', {}, h('div.li-title.row', {}, raw(u.displayName), h('span.muted.small', {}, '@' + u.username), h('span.badge' + (rc ? '.' + rc : ''), {}, rl), u.totp ? h('span.badge.green', {}, ic('shield'), '2FA') : null, u.disabled ? h('span.badge.red', {}, 'Gesperrt') : null, u.id === S.me.id ? h('span.badge', {}, 'Du') : null),
          h('div.li-sub', {}, raw((u.role === 'member' ? nServers + ' · ' : '') + t(`zuletzt aktiv ${ago(u.lastActive)} · ${u.sessions} Sitzung(en) · seit ${dateTime(u.createdAt)}`)))),
        u.role !== 'owner' ? h('button.btn.sm.hide-mobile', { onclick: () => editUser(u) }, 'Rechte') : null, // Besitzer hat immer alle Rechte
        h('button.icon-btn', { onclick: (e) => userMenu(e.currentTarget, u) }, ic('more')));
    }));
    mount(invitesEl, invites.length ? invites.slice().reverse().map((i) => h('div.list-item', { style: { opacity: i.expired ? 0.5 : 1 } },
      h('div.card-title-icon', { style: { background: i.expired ? 'var(--gray)' : 'var(--accent)' } }, ic('mail')),
      h('div.grow', {}, h('div.li-title.row', {}, i.note ? raw(i.note) : 'Einladung', h('span.badge' + (i.role === 'admin' ? '.accent' : ''), {}, i.role === 'admin' ? 'Administrator' : 'Mitglied'), i.expired ? h('span.badge', {}, 'Abgelaufen') : h('span.badge.green', {}, 'Aktiv')),
        h('div.li-sub', {}, tParts(`${i.uses}/${i.maxUses || '∞'} verwendet · ${i.expires ? (i.expires > Date.now() ? 'läuft ab ' + ago(i.expires) : 'abgelaufen') : 'kein Ablauf'} · erstellt ${ago(i.created)}`))),
      h('button.btn.sm.plain', { onclick: async () => { await api.del('/panel/invites/' + i.id).catch(toastError); load(); } }, ic('trash')))) : h('div.list-item', {}, h('div.li-icon', {}, ic('mail')), h('div.grow', {}, h('div.li-title', {}, 'Keine Einladungen'), h('div.li-sub', {}, 'Erstelle einen Link und schicke ihn per Discord, WhatsApp & Co.'))));
  }

  function userMenu(anchor, u) {
    const self = u.id === S.me.id;
    menu(anchor, [
      act ? { label: 'Aktivität ansehen', icon: 'activity', onClick: () => act.show(u.username) } : null,
      // Eigenes Konto bzw. Besitzer: dort gibt es nichts zu verwalten – vorher öffnete sich ein leeres Menü
      self ? { label: 'Mein Konto (Passwort, 2FA, Sitzungen)', icon: 'user', onClick: () => go('/settings/account') } : null,
      u.role === 'owner' && !self ? { label: 'Besitzer – Rechte gelten immer vollständig', header: true } : null,
      u.role !== 'owner' ? { label: 'Rechte bearbeiten', icon: 'shield', onClick: () => editUser(u) } : null,
      !self && u.role !== 'owner' ? { label: 'Passwort zurücksetzen', icon: 'key', onClick: () => resetPw(u) } : null,
      !self && u.role !== 'owner' ? { label: u.disabled ? 'Entsperren' : 'Sperren', icon: u.disabled ? 'unlock' : 'lock', onClick: async () => { await api.patch('/panel/users/' + u.id, { disabled: !u.disabled }).catch(toastError); load(); } } : null,
      S.me.role === 'owner' && !self ? { label: 'Zum Besitzer machen …', icon: 'crown', onClick: () => transfer(u) } : null,
      !self && u.role !== 'owner' ? '-' : null,
      !self && u.role !== 'owner' ? { label: 'Löschen', icon: 'trash', danger: true, onClick: async () => { if (await confirm({ title: `${u.username} löschen?`, text: 'Server dieses Benutzers gehen an dich über.', ok: 'Löschen', danger: true })) { await api.del('/panel/users/' + u.id).catch(toastError); load(); } } } : null,
    ]);
  }
  async function resetPw(u) {
    const pw = await askPassword(`Passwort von ${u.username} zurücksetzen`, 'Bestätige mit deinem eigenen Passwort. Alle Sitzungen des Benutzers werden beendet.');
    if (!pw) return;
    try {
      const r = await api.patch('/panel/users/' + u.id, { resetPassword: true, adminPassword: pw });
      sheet({ title: 'Neues Passwort', icon: 'key', body: h('div.col.gap-12', {}, h('p.muted', {}, `Gib ${u.username} dieses Einmal-Passwort. Es sollte nach dem Login geändert werden.`), copyField(r.tempPassword)) });
    } catch (e) { toastError(e); }
  }
  async function transfer(u) {
    const pw = await askPassword(`${u.username} zum Besitzer machen?`, 'Du wirst dadurch Administrator. Das kann nur der neue Besitzer rückgängig machen.');
    if (!pw) return;
    try { await api.post(`/panel/users/${u.id}/transfer-owner`, { password: pw }); toast('Besitz übertragen', '', 'success'); setTimeout(() => location.reload(), 800); } catch (e) { toastError(e); }
  }
  function editUser(u) {
    const ed = permEditor(P, u);
    sheet({
      title: t('Rechte: {0}', u.displayName), icon: 'shield', size: 'wide', body: ed.el,
      foot: (s) => [h('button.btn', { onclick: () => s.close() }, 'Abbrechen'), h('button.btn.primary', { onclick: (e) => busy(e.currentTarget, async () => { try { await api.patch('/panel/users/' + u.id, ed.value()); toast('Rechte gespeichert', u.username, 'success'); s.close(); load(); } catch (err) { toastError(err); } }) }, 'Speichern')],
    });
  }
  function createInvite() {
    const ed = permEditor(P, { role: 'member', servers: {} });
    const note = h('input.input', { placeholder: 'z. B. Für Max' });
    const exp = select([{ value: 24, label: '24 Stunden' }, { value: 168, label: '7 Tage' }, { value: 720, label: '30 Tage' }, { value: 0, label: 'Nie' }], 168);
    const uses = select([{ value: 1, label: 'Einmalig' }, { value: 5, label: '5 Personen' }, { value: 25, label: '25 Personen' }, { value: 0, label: 'Unbegrenzt' }], 1);
    sheet({
      title: 'Einladung erstellen', subtitle: 'Wer den Link öffnet, kann sich ein Konto mit diesen Rechten anlegen', icon: 'mail', size: 'wide',
      body: h('div.col.gap-16', {}, h('div.form-grid', {}, h('div.field.full', {}, h('label', {}, 'Notiz'), note), h('div.field', {}, h('label', {}, 'Gültig für'), exp), h('div.field', {}, h('label', {}, 'Verwendungen'), uses)), ed.el),
      foot: (s) => [h('button.btn', { onclick: () => s.close() }, 'Abbrechen'), h('button.btn.primary', {
        onclick: (e) => busy(e.currentTarget, async () => {
          try {
            const v = ed.value();
            const r = await api.post('/panel/invites', { ...v, note: note.value, expiresHours: Number(exp.value), maxUses: Number(uses.value) });
            s.close(); load();
            sheet({ title: 'Einladungslink', icon: 'link', body: h('div.col.gap-12', {}, h('p.muted', {}, 'Teile diesen Link. Er wird nur jetzt angezeigt.'), copyField(r.url), location.hostname === 'localhost' || location.hostname === '127.0.0.1' ? h('div.banner.orange', {}, ic('warn'), h('div', {}, h('div.b-title', {}, 'Lokale Adresse'), h('div.b-text', {}, 'Der Link zeigt auf localhost – andere erreichen ihn nur, wenn das Panel öffentlich ist (Einstellungen → Öffentlich machen).'))) : null) });
          } catch (err) { toastError(err); }
        }),
      }, ic('link'), 'Link erstellen')],
    });
  }
  await load();
  // Live: neue Konten, angenommene Einladungen, geänderte Rechte erscheinen sofort
  let timer = null;
  const off = S.on('users', () => { clearTimeout(timer); timer = setTimeout(() => load().catch(() => {}), 300); });
  return { cleanup: () => { gone = true; off(); clearTimeout(timer); if (act) act.destroy(); } };
}
