import { LANGS, getLang, t, langFlag } from '../i18n.js';
import { api, live } from '../api.js';
import { S } from '../state.js';
import { h, ic, mount, toggle, select, segmented, slider, toastError, toast, busy, confirm, askPassword, ask, sheet, bytes, num, ago, dateTime, dateStr, duration, spinner, setting, group, copyField, empty, successCheck, progress, checkbox, avatar } from '../ui.js';
import { guard } from '../guard.js';
import { go, getPrefs, applyPrefs, ACCENTS } from '../app.js';
import { waitForRestart } from './auth.js';
import { editKey, keyRow } from './apikeys.js';
import { logoMark } from '../brand.js';
import { LineChart } from '../chart.js';
import { zoneCard, zoneName } from '../timezone.js';
import { setZone, offsetOf, deviceZone } from '../zone.js';

// Öffnet bei Cloudflare das Token-Formular fertig ausgefüllt (1.10.0, wie in Trupp – dort im echten Dashboard bestätigt).
// „argotunnel“ steht nicht in der Anleitung von Cloudflare; Unbekanntes lässt die Seite stillschweigend weg, darum zusätzlich
// die zweite Schreibweise als Reserve.
const CF_TOKEN_URL = 'https://dash.cloudflare.com/profile/api-tokens?permissionGroupKeys=' + encodeURIComponent(JSON.stringify([
  { key: 'argotunnel', type: 'edit' }, { key: 'cloudflare_tunnel', type: 'edit' }, { key: 'zone', type: 'read' }, { key: 'dns', type: 'edit' },
])) + '&accountId=*&zoneId=all&name=CraftDock';

const SECTIONS = [
  { id: 'account', label: 'Mein Konto', icon: 'user', color: '--accent' },
  { id: 'appearance', label: 'Darstellung', icon: 'paint', color: '--purple' },
  { id: 'general', label: 'Allgemein', icon: 'gear', color: '--gray', perm: 'panel.settings' },
  { id: 'storage', label: 'Speicher & Backups', icon: 'disk', color: '--orange', perm: 'system.view' },
  { id: 'java', label: 'Java', icon: 'java', color: '--red', perm: 'java.manage' },
  { id: 'public', label: 'Öffentlich machen', icon: 'cloud', color: '--teal', admin: true },
  { id: 'deploy', label: 'Umzug & Installation', icon: 'rocket', color: '--pink', admin: true },
  { id: 'webhooks', label: 'Discord & Webhooks', icon: 'message', color: '--indigo', perm: 'panel.settings' },
  { id: 'system', label: 'System', icon: 'wrench', color: '--gray', adminOr: 'host.power' },
  { id: 'about', label: 'Info', icon: 'info', color: '--accent' },
];
export const key = () => 'settings';

export default async function settingsView(ctx) {
  const sections = SECTIONS.filter((s) => (!s.perm || S.has(s.perm)) && (!s.admin || S.isAdmin) && (!s.adminOr || S.isAdmin || S.has(s.adminOr)));
  let current = sections.find((s) => s.id === ctx.params[0]) ? ctx.params[0] : 'account';
  const nav = h('div.col.gap-4', { style: { width: '220px', flexShrink: 0, position: 'sticky', top: '0' } });
  const body = h('div.grow', { style: { minWidth: 0, maxWidth: '820px' } });
  ctx.toolbar(h('h1', {}, 'Einstellungen'));
  ctx.content.append(h('div.page', {}, h('div.row.top.gap-20', {}, h('div.hide-mobile', {}, nav), body)));
  let cleanup = null;

  function renderNav() {
    mount(nav, sections.map((s) => h('a.nav-item' + (s.id === current ? '.active' : ''), { href: `#/settings/${s.id}` }, h('div.card-title-icon', { style: { background: `var(${s.color})`, width: '24px', height: '24px', borderRadius: '6px' } }, ic(s.icon)), s.label)));
  }
  async function show(id) {
    if (cleanup) { try { cleanup(); } catch {} cleanup = null; }
    current = id;
    renderNav();
    const sec = sections.find((s) => s.id === id);
    const mobileSel = select(sections.map((s) => ({ value: s.id, label: s.label })), id, (v) => go('/settings/' + v));
    mobileSel.classList.add('hide-desktop');
    mount(body, h('div.row', { style: { marginBottom: '18px' } }, h('div.card-title-icon', { style: { background: `var(${sec.color})`, width: '34px', height: '34px', borderRadius: '9px' } }, ic(sec.icon)), h('h1.grow', { style: { fontSize: '22px' } }, sec.label)), h('div', { style: { display: 'none' } }, mobileSel), h('div.row', { style: { padding: '30px' } }, spinner()));
    const content = await VIEWS[id]();
    if (current !== id) return;
    body.lastChild.replaceWith(h('div.fade-in', {}, content.el || content));
    cleanup = content.cleanup || null;
  }
  const offStay = S.on('stay', () => { const m = body.querySelector('select.hide-desktop'); if (m) m.value = current; });
  await show(current);
  return {
    update: (params) => { const id = sections.find((s) => s.id === params[0]) ? params[0] : 'account'; if (id !== current) { const sc = ctx.content.closest('.content'); if (sc) sc.scrollTop = 0; show(id); } return true; },
    cleanup: () => { offStay(); if (cleanup) cleanup(); },
  };
}

const VIEWS = {
  // ---------- Konto ----------
  async account() {
    const me = S.me;
    const el = h('div');
    const name = h('input.input', { value: me.displayName });
    name.addEventListener('change', async () => { const r = await api.patch('/auth/me', { displayName: name.value }).catch(toastError); if (r) { S.me = r.user; toast('Gespeichert', '', 'success', 1500); } });
    const cur = h('input.input', { type: 'password', autocomplete: 'current-password' });
    const nw = h('input.input', { type: 'password', autocomplete: 'new-password' });
    const sessionsEl = h('div.list');
    const keysEl = h('div.list');
    const twofa = h('div');
    // Aktive Sitzungen: diese zuerst, dann die zuletzt benutzten – nur die ersten SESS_MAX, der Rest aufklappbar
    // (am Handy wurde die Liste sonst mit jedem Gerät länger); „Abmelden“ bleibt in der Zeile, am Handy nur als Symbol
    const SESS_MAX = 4;
    let sessAll = false;
    const loadSessions = async () => {
      const list = (await api.get('/auth/me/sessions')).slice().sort((a, b) => (!!b.current - !!a.current) || ((b.lastSeen || 0) - (a.lastSeen || 0)));
      const shown = sessAll ? list : list.slice(0, SESS_MAX);
      mount(sessionsEl, [
        ...shown.map((s) => h('div.list-item.sess', {}, ic(/Mobile|Android|iPhone/.test(s.ua) ? 'gamepad' : 'server'), h('div.grow', {}, h('div.li-title.row', {}, uaName(s.ua), s.current ? h('span.badge.green', {}, 'Diese Sitzung') : null), h('div.li-sub', {}, `${s.ip || ''} · aktiv ${ago(s.lastSeen)} · seit ${dateTime(s.created)}`)),
          !s.current ? h('button.btn.sm.plain', { title: 'Abmelden', onclick: async () => { await api.del('/auth/me/sessions/' + s.id); loadSessions(); } }, ic('logout'), h('span.btn-label', {}, 'Abmelden')) : null)),
        list.length > SESS_MAX ? h('div.list-item.clickable.sess-more', { onclick: () => { sessAll = !sessAll; loadSessions(); } }, sessAll ? 'Weniger anzeigen' : `Alle ${list.length} Sitzungen anzeigen`) : null,
      ]);
    };
    const loadKeys = async () => {
      const list = await api.get('/auth/me/keys');
      mount(keysEl, list.length ? list.map((k) => keyRow(k, loadKeys)) : h('div.small.muted', { style: { padding: '12px 16px' } }, 'Für Automatisierung, z. B. einen Discord-Bot. Du legst fest, welche Server ein Schlüssel steuern darf.'));
    };
    const render2fa = () => mount(twofa, S.me.totp
      ? setting('Zwei-Faktor-Authentifizierung', 'Aktiv – beim Login wird ein Code abgefragt', h('button.btn.sm.tinted.red', { onclick: async () => { const pw = await askPassword('2FA deaktivieren?'); if (!pw) return; try { await api.post('/auth/me/2fa/disable', { password: pw }); S.me.totp = false; render2fa(); toast('2FA deaktiviert', '', 'success'); } catch (e) { toastError(e); } } }, 'Deaktivieren'), { icon: 'shield', color: 'var(--green)' })
      : setting('Zwei-Faktor-Authentifizierung', 'Schützt dein Konto zusätzlich mit einer Authenticator-App', h('button.btn.sm.primary', { onclick: setup2fa }, 'Einrichten'), { icon: 'shield', color: 'var(--gray)' }));
    async function setup2fa() {
      const r = await api.post('/auth/me/2fa/setup');
      const code = h('input.input.lg.mono', { placeholder: '123456', style: { textAlign: 'center', letterSpacing: '.3em', width: '200px' }, inputmode: 'numeric' });
      sheet({
        title: '2FA einrichten', icon: 'shield', size: 'wide',
        body: h('div.row.top.gap-20', {}, h('div', { rawHtml: r.svg, style: { width: '190px', background: '#fff', padding: '8px', borderRadius: '12px', flexShrink: 0 } }),
          h('div.col.gap-12', {}, h('p', {}, '1. Scanne den QR-Code mit einer Authenticator-App (z. B. Google Authenticator, Aegis, 1Password).'), h('p.small.muted', {}, 'Oder gib den Schlüssel manuell ein:'), h('code', { style: { wordBreak: 'break-all' } }, r.secret), h('p', {}, '2. Gib den angezeigten Code ein:'), code)),
        foot: (s) => [h('button.btn', { onclick: () => s.close() }, 'Abbrechen'), h('button.btn.primary', { onclick: (e) => busy(e.currentTarget, async () => {
          try {
            const pw = await askPassword('2FA aktivieren', 'Zur Sicherheit: Bitte bestätige mit deinem Passwort.'); if (!pw) return;
            const res = await api.post('/auth/me/2fa/enable', { code: code.value, password: pw });
            s.close(); S.me.totp = true; render2fa();
            sheet({ title: 'Wiederherstellungscodes', icon: 'key', body: h('div.col.gap-12', {}, h('p.muted', {}, 'Bewahre diese Codes sicher auf. Jeder funktioniert einmal, falls du dein Handy verlierst.'), h('pre', { style: { background: 'var(--card-2)', padding: '12px', borderRadius: '10px', fontFamily: 'var(--mono)', columns: 2 } }, res.recovery.join('\n')), copyField(res.recovery.join(' '))) });
          } catch (err) { toastError(err); }
        }) }, 'Aktivieren')],
      });
    }
    mount(el,
      group(h('div.setting', {}, avatar(me, 'lg'), h('div.s-text', {}, h('div.s-title', {}, me.username), h('div.s-desc', {}, { owner: 'Besitzer', admin: 'Administrator', member: 'Mitglied' }[me.role]))),
        setting('Anzeigename', null, name),
        setting('Profilfarbe', null, h('div.accent-dots', {}, ['#3E8E7E', '#4A7FBF', '#B9853C', '#B8564A', '#7B6BC4', '#3C8FA6', '#7F8F3A', '#B5607F', '#6F7F7D'].map((c) => h('button' + (me.color === c ? '.on' : ''), { style: { background: c }, onclick: async (e) => { const r = await api.patch('/auth/me', { color: c }); S.me = r.user; e.target.parentNode.querySelectorAll('button').forEach((b) => b.classList.toggle('on', b === e.target)); } }))))),
      h('div.group-title', {}, 'Sicherheit'),
      group(twofa,
        h('div.setting.stack', {}, h('div.s-text', {}, h('div.s-title', {}, 'Passwort ändern'), h('div.s-desc', {}, 'Andere Sitzungen werden dabei abgemeldet.')),
          h('div.row.wrap.pw-row', {}, h('div.field.grow', {}, h('label', {}, 'Aktuelles Passwort'), cur), h('div.field.grow', {}, h('label', {}, 'Neues Passwort'), nw),
            h('button.btn.primary', { style: { alignSelf: 'flex-end' }, onclick: (e) => busy(e.currentTarget, async () => { try { await api.post('/auth/me/password', { current: cur.value, next: nw.value }); cur.value = nw.value = ''; toast('Passwort geändert', 'Andere Geräte sind abgemeldet, API-Schlüssel wurden gelöscht', 'success'); loadSessions(); loadKeys(); } catch (err) { toastError(err); } }) }, 'Ändern')))),
      h('div.group-title', {}, 'Aktive Sitzungen'),
      h('div.settings-group', {}, sessionsEl),
      h('div.row', { style: { margin: '22px 4px 8px' } }, h('div.group-title.grow', { style: { margin: 0 } }, 'API-Schlüssel'), h('button.btn.sm', { onclick: () => editKey(null, loadKeys) }, ic('plus'), 'Erstellen')),
      h('div.settings-group', {}, keysEl),
      apiHelp());
    render2fa(); loadSessions(); loadKeys();
    return el;
  },

  // ---------- Darstellung ----------
  async appearance() {
    const el = h('div');
    const render = () => {
      const p = getPrefs();
      const set = (patch) => { applyPrefs({ ...getPrefs(), ...patch }, true); render(); };
      const themes = [['auto', 'Automatisch', 'linear-gradient(135deg,#f5f5f7 50%,#1c1c1e 50%)'], ['light', 'Hell', '#f5f5f7'], ['dark', 'Dunkel', '#1c1c1e']];
      mount(el, group(
        h('div.setting.stack', {}, h('div.s-title', {}, 'Erscheinungsbild'), h('div.theme-picks', {}, themes.map(([id, l, bg]) => h('div.theme-pick' + ((p.theme || 'auto') === id ? '.on' : ''), { onclick: () => set({ theme: id }) }, h('div.tp-img', { style: { background: bg } }), l)))),
        setting('Akzentfarbe', 'Wird für Knöpfe, Auswahl und Diagramme verwendet', h('div.accent-dots', {}, ACCENTS.map((a) => h('button' + ((p.accent || ACCENTS[0].c) === a.c ? '.on' : ''), { title: a.name, style: { background: a.c }, onclick: () => set({ accent: a.c }) }))))),
        setting('Sprache', 'Sprache der Oberfläche für dein Konto', select(LANGS, getLang(), async (v) => {
          try { await api.patch('/auth/me', { prefs: { lang: v } }); try { localStorage.setItem('cd-lang', v); } catch {} location.reload(); } catch (e) { toastError(e); }
        })),
        h('p.tiny.faint.mt-12', {}, 'Die Darstellung wird in deinem Konto gespeichert und gilt auf allen Geräten.'));
    };
    render();
    return el;
  },

  // ---------- Allgemein ----------
  async general() {
    const s = await api.get('/panel/settings');
    const save = async (patch) => { try { await api.patch('/panel/settings', patch); toast('Gespeichert', '', 'success', 1500); if (patch.panelName) { document.title = patch.panelName; const n = document.getElementById('panel-name'); if (n) n.textContent = patch.panelName; } } catch (e) { toastError(e); } };
    const url = h('input.input', { value: s.publicUrl, placeholder: 'https://panel.example.de', disabled: false, name: 'cd-public-url', autocomplete: 'off', 'data-lpignore': 'true', 'data-1p-ignore': 'true', 'data-form-type': 'other' });
    url.addEventListener('change', () => save({ publicUrl: url.value }));
    // Browser-Passwortmanager füllten hier den Benutzernamen ein (1.7.8) – Feld ausdrücklich ausnehmen
    const bind = h('input.input', { value: s.defaultBindIp, placeholder: 'alle Netzwerkkarten', name: 'cd-bind-ip', inputmode: 'decimal', autocomplete: 'off', 'data-lpignore': 'true', 'data-1p-ignore': 'true', 'data-form-type': 'other' });
    bind.addEventListener('change', async () => { const v = bind.value.trim(); try { await api.patch('/panel/settings', { defaultBindIp: v }); toast('Gespeichert', '', 'success', 1500); } catch (e) { toastError(e); bind.value = s.defaultBindIp || ''; } });
    const zoneBox = h('div');
    const renderZone = () => {
      const dev = deviceZone(), real = s.timezone || s.systemTimezone, now = Date.now();
      const diff = offsetOf(now, dev) - offsetOf(now, real), drift = s.drift;
      const pick = async (tz) => {
        try { Object.assign(s, await api.patch('/panel/settings', { timezone: tz })); setZone(s.timezone); renderZone(); toast('Zeitzone gespeichert', 'Laufende Server übernehmen sie beim nächsten Neustart', 'success'); } catch (e) { toastError(e); }
      };
      mount(zoneBox, zoneCard({ tz: s.timezone, system: s.systemTimezone, canDefault: true, onPick: pick }),
        !s.timezone && diff ? h('div.banner.orange.mt-8.tz-hint', {}, ic('clock'), h('div.grow', {}, h('div.b-title', {}, 'Dein Server hat eine andere Uhrzeit als dein Gerät'), h('div.b-text', {}, h('span', {}, `Unterschied: ${duration(Math.abs(diff))}.`), ' ', h('span', {}, 'Erkannter Ort:'), document.createTextNode(` ${zoneName(dev).title}`))), h('button.btn.sm.primary', { onclick: (e) => busy(e.currentTarget, () => pick(dev)) }, 'Übernehmen')) : null,
        Math.abs(drift) > 120e3 ? h('div.banner.orange.mt-8', {}, ic('warn'), h('div.grow', {}, h('div.b-title', {}, `Die Uhr des Servers geht ${duration(Math.abs(drift))} ${drift > 0 ? 'vor' : 'nach'}`), h('div.b-text', {}, 'Das liegt nicht an der Zeitzone. Stell die Uhr auf dem Server richtig – bei einem Container auf dem Host.'))) : null);
    };
    s.drift = Math.round((s.now - Date.now()) / 60e3) * 60e3;
    renderZone();
    return h('div', {},
      h('div.group-title', {}, 'Zeitzone'), zoneBox,
      h('p.small.muted', { style: { margin: '9px 4px 20px' } }, 'Gilt für Zeitpläne, Backups, Server-Logs und alle Uhrzeiten im Panel. Sommer- und Winterzeit stellen sich von selbst um.'),
      group(setting('Standardsprache', 'Für die Anmeldeseite, neue Benutzer und Discord-Nachrichten. Jeder kann seine eigene Sprache unter Darstellung wählen.', select(LANGS, s.lang || 'de', (v) => save({ lang: v }))),
        setting('Öffentliche Adresse', 'Für Einladungslinks. Wird bei Cloudflare automatisch gesetzt.', url),
        setting('Standard-Bind-IP für neue Server', null, bind)),
      await panelUpdate(),
      h('div.group-title', {}, 'Versionen & Updates'),
      group(setting('Nach neuen Versionen suchen', 'Alle Hersteller-APIs werden regelmäßig abgefragt', select([{ value: 15, label: 'alle 15 Minuten' }, { value: 30, label: 'alle 30 Minuten' }, { value: 60, label: 'stündlich' }, { value: 360, label: 'alle 6 Stunden' }, { value: 1440, label: 'täglich' }], s.versionRefreshMinutes, (v) => save({ versionRefreshMinutes: Number(v) }))),
        setting('Updates vorab herunterladen', 'Neue Builds landen sofort im Cache – Updates gehen dann in Sekunden', toggle(s.autoPrefetch, (v) => save({ autoPrefetch: v }))),
        setting('Jetzt nach Updates suchen', null, h('button.btn.sm', { onclick: (e) => busy(e.currentTarget, async () => { const r = await api.post('/panel/versions/refresh'); toast('Suche abgeschlossen', r.found.length ? r.found.map((f) => `${f.loader} ${f.version}`).join(', ') : 'Alles aktuell', 'success'); S.loadServers(); }) }, ic('refresh'), 'Prüfen'))),
      S.isAdmin ? await apiSettings() : null,
      h('div.group-title', {}, 'Sicherheitsnetz'),
      group(setting('Sicherheits-Backups', 'Vor Software-Wechsel, Updates und Wiederherstellungen automatisch sichern (dringend empfohlen)', toggle(s.safetyBackups, (v) => save({ safetyBackups: v })))));
  },

  // ---------- Speicher ----------
  async storage() {
    const el = h('div');
    let chart = null;
    // 1.6.1: Prognose „Reicht noch ca. X Tage" + Verlauf + was wächst
    const day = dateStr;
    const forecastCard = (f, d) => {
      if (!f) return null;
      if (chart) { chart.destroy(); chart = null; }
      let big, sub, color = null;
      if (f.state === 'learning') {
        big = 'Prognose wird gelernt';
        sub = f.since ? `CraftDock misst seit dem ${day(f.since)} alle 6 Stunden. Erste Prognose ab ca. ${day(f.readyAt)}.` : `CraftDock misst ab jetzt alle 6 Stunden. Erste Prognose ab ca. ${day(f.readyAt)}.`;
      } else if (f.state === 'stable') {
        big = 'Platz reicht auf absehbare Zeit';
        sub = 'In den letzten 30 Tagen ist kaum etwas dazugekommen (weniger als 50 MB pro Tag).';
      } else {
        const days = Math.max(1, Math.round(f.days));
        big = days > 730 ? 'Reicht noch über 2 Jahre' : `Reicht noch ca. ${days} ${days === 1 ? 'Tag' : 'Tage'}`;
        sub = `Bei gleichem Wachstum (ca. ${bytes(f.perDay)} pro Tag) ist die Platte etwa am ${day(f.fullAt)} voll.`;
        color = days < 7 ? 'var(--red)' : days < 30 ? 'var(--orange)' : null;
      }
      const box = h('div.mt-12', { style: { height: '150px' } });
      if (f.chart && f.chart.length >= 2) {
        chart = new LineChart(box, [{ key: 'used', label: 'Belegt', color: '--accent', format: (v) => bytes(v) }], { max: d.total, yFormat: (v) => bytes(v, 0) });
        chart.setData(f.chart, ['used'], false);
      }
      const growth = (f.growth || []).filter((g) => g.delta > 0);
      return h('div.card.mt-16', {},
        h('div.card-head', {}, h('div.card-title-icon', {}, ic('chart')), h('h3.grow', {}, 'Prognose')),
        h('div', { style: { fontSize: '20px', fontWeight: 650, color } }, big),
        h('div.small.muted', { style: { marginTop: '4px' } }, sub),
        f.chart && f.chart.length >= 2 ? box : null,
        growth.length ? [h('div.small.mt-16', { style: { fontWeight: 600 } }, `Was gewachsen ist (seit ${day(f.from)})`),
          h('div.col.mt-8', { style: { gap: '6px' } }, growth.map((g) => h('div.row.small', { style: { gap: '8px', minWidth: 0 } },
            h('span.grow.ellipsis', { title: g.label, style: { minWidth: 0 } }, g.kind === 'server' ? h('a', { href: `#/server/${g.id}` }, g.label) : g.label),
            h('b', { style: { flex: 'none' } }, '+' + bytes(g.delta)))))] : null,
        f.backupsAtBudget ? h('div.small.muted.mt-12', {}, 'Backups sind schon fast an ihrer Grenze und wachsen deshalb kaum weiter – alte werden automatisch gelöscht.') : null);
    };
    el.cleanup = () => { if (chart) chart.destroy(); };
    const load = async () => {
      const o = await api.get('/panel/storage');
      const st = o.settings;
      const d = o.disk;
      const parts = [['servers', 'Server & Welten', '--accent'], ['backups', 'Backups', '--orange'], ['java', 'Java', '--red'], ['cache', 'Cache', '--purple'], ['trash', 'Papierkorb', '--gray'], ['metrics', 'Statistiken', '--teal']];
      const craft = parts.reduce((a, [k]) => a + (o.parts[k] || 0), 0);
      const other = Math.max(0, d.total - d.free - craft);
      const seg = (w, c, t) => h('div', { title: t, style: { width: (w / d.total) * 100 + '%', background: `var(${c})`, height: '100%', transition: 'width .6s' } });
      const canEdit = S.has('panel.settings');
      const num2 = (k, label, hint, min = 0, max = 1000, unit = '') => {
        const i = h('input.input', { type: 'number', min, max, value: st[k], style: { width: '90px' }, disabled: !canEdit });
        i.addEventListener('change', async () => { await api.patch('/panel/settings', { storage: { [k]: Number(i.value) } }).catch(toastError); toast('Gespeichert', '', 'success', 1200); load(); });
        return setting(label, hint, h('div.row', {}, i, h('span.muted.small', { style: { width: '54px' } }, unit || '')));
      };
      const plan = st.lastPlan;
      mount(el,
        h('div.card', {},
          h('div.row', {}, h('b.grow', {}, `${bytes(d.total)} Festplatte`), h('span.muted', {}, `${bytes(d.free)} frei`)),
          h('div.row.mt-12', { style: { height: '14px', borderRadius: '7px', overflow: 'hidden', background: 'var(--active)', gap: 0 } }, parts.map(([k, l, c]) => seg(o.parts[k] || 0, c, `${t(l)}: ${bytes(o.parts[k])}`)), seg(other, '--text-3', `Andere Programme: ${bytes(other)}`)),
          h('div.chart-legend.mt-12', {}, parts.map(([k, l, c]) => h('span', {}, h('i', { style: { background: `var(${c})` } }), `${t(l)} ${bytes(o.parts[k])}`)), h('span', {}, h('i', { style: { background: 'var(--text-3)' } }), `Andere ${bytes(other)}`)),
          plan ? h('div.small.muted.mt-12', {}, t('Zuletzt geplant {0}', ago(plan.t)) + (plan.changes && plan.changes.length ? ': ' + plan.changes.map((c) => t(c)).join(', ') : ' ' + t('– keine Anpassung nötig')), plan.warning ? h('div', { style: { color: 'var(--orange)' } }, plan.warning) : null) : null),
        forecastCard(o.forecast, d),
        h('div.group-title', {}, 'Profil'),
        h('div.grid.c3', {}, Object.entries(o.profiles).map(([id, p]) => h('div.choice' + (st.profile === id ? '.on' : ''), { onclick: async () => { if (!canEdit) return; await api.patch('/panel/settings', { storage: { profile: id } }).catch(toastError); load(); } }, h('div.ch-check', {}, ic('check')), h('div.ch-title', {}, p.label), h('div.ch-desc', {}, p.hint)))),
        h('div.group-title', {}, 'Feineinstellungen'),
        group(
          setting('Automatisch umplanen', 'Bei jedem Start und alle 6 Stunden wird die Platte neu vermessen und das Budget angepasst', toggle(st.auto !== false, async (v) => { await api.patch('/panel/settings', { storage: { auto: v } }).catch(toastError); }, { disabled: !canEdit })),
          num2('backupBudgetGB', 'Maximaler Platz für Backups', 'Älteste Backups werden automatisch gelöscht, wenn überschritten. Gesperrte & das neueste pro Server bleiben immer.', 1, 100000, 'GB'),
          num2('minFreeGB', 'Mindestens frei halten', 'Reserve, bevor Backups verweigert werden', 1, 1000, 'GB'),
          num2('keepLast', 'Letzte Backups behalten', null, 1, 200),
          num2('daily', 'Tägliche Backups behalten', 'je eines pro Tag', 0, 365, 'Tage'),
          num2('weekly', 'Wöchentliche Backups behalten', 'je eines pro Woche', 0, 104, 'Wochen'),
          num2('monthly', 'Monatliche Backups behalten', 'je eines pro Monat', 0, 120, 'Monate'),
          setting('Kompression', 'Höher = kleinere Backups, aber langsamer', select([1, 3, 6, 9].map((v) => ({ value: v, label: { 1: 'Schnell', 3: 'Leicht', 6: 'Ausgewogen', 9: 'Maximal' }[v] })), st.compression, async (v) => { await api.patch('/panel/settings', { storage: { compression: Number(v) } }).catch(toastError); })),
          setting('Karten-Kacheln nicht sichern', 'BlueMap/Dynmap/squaremap-Kacheln sind groß und lassen sich neu rendern', toggle(st.excludeMaps !== false, async (v) => { await api.patch('/panel/settings', { storage: { excludeMaps: v } }).catch(toastError); }, { disabled: !canEdit })),
          num2('jarCacheMaxGB', 'Download-Cache', 'Server-JARs für schnelle Installationen', 0, 100, 'GB'),
          num2('logDays', 'Alte Logs aufbewahren', null, 1, 3650, 'Tage'),
          num2('trashDays', 'Papierkorb leeren nach', null, 1, 365, 'Tage'),
          num2('chatDays', 'Chat, Tode & Fortschritte aufbewahren', 'Spielerbezogene Verläufe werden danach automatisch gelöscht (Datenschutz). Andere Ereignisse max. 90 Tage.', 1, 3650, 'Tage')),
        oldBackupList(o.oldBackups || [], day, load),
        o.unusedJava.length ? [h('div.group-title', {}, 'Ungenutzte Java-Versionen'), group(o.unusedJava.map((j) => setting(`Java ${j.major}`, `${bytes(j.size)} – von keinem Server benötigt`, h('button.btn.sm', { onclick: async () => { await api.del('/panel/java/' + j.major).catch(toastError); load(); } }, 'Entfernen'))))] : null,
        canEdit ? h('div.row.mt-16', {}, h('button.btn', { onclick: (e) => busy(e.currentTarget, async () => { const r = await api.post('/panel/storage/replan'); toast('Neu geplant', r && r.changes && r.changes.length ? r.changes.join(', ') : 'Keine Änderung nötig', 'success'); load(); }) }, ic('refresh'), 'Jetzt neu planen'),
          h('button.btn.primary', { onclick: (e) => busy(e.currentTarget, async () => { const r = await api.post('/panel/storage/cleanup', {}); const f = Object.values(r.freed).reduce((a, b) => a + b, 0); toast('Aufgeräumt', `${bytes(f)} frei geworden · ${r.removedBackups} Backups entfernt`, 'success'); load(); }) }, ic('sparkles'), 'Jetzt aufräumen')) : null);
    };
    await load();
    return el;
  },

  // ---------- Java ----------
  async java() {
    const el = h('div');
    const logEl = h('div.small.muted');
    const avail = await api.get('/panel/java/available').catch(() => null);
    // LTS-Versionen + die neueste Version (z. B. 26, 27 …) – live von Adoptium
    const javaChoices = [...new Set([8, 11, 17, 21, 25, ...((avail && avail.releases) || []).filter((m) => m >= 25 || m === avail.lts)])].sort((a, b) => a - b);
    const load = async () => {
      const r = await api.get('/panel/java');
      mount(el,
        h('p.muted', { style: { marginBottom: '14px' } }, 'CraftDock lädt automatisch die passende Java-Version (Eclipse Temurin) pro Minecraft-Version in den eigenen Ordner. Hier siehst du alle gefundenen Laufzeiten.'),
        group(r.runtimes.length ? r.runtimes.map((j) => setting(`Java ${j.major}`, `${j.version} · ${t(j.managed ? 'von CraftDock verwaltet' : 'System')} · ${j.path}`, j.managed ? h('button.btn.sm.plain', { onclick: async () => { try { await api.del('/panel/java/' + j.major); load(); } catch (e) { if (e.status === 409 && (await confirm({ title: 'Wird noch verwendet', text: t(e.message) + '<br>' + t('Trotzdem entfernen? Es wird beim nächsten Start neu geladen.'), ok: 'Entfernen', danger: true }))) { await api.del(`/panel/java/${j.major}?force=1`); load(); } else if (e.status !== 409) toastError(e); } } }, ic('trash')) : h('span.badge', {}, 'System'), { icon: 'java', color: j.managed ? 'var(--red)' : 'var(--gray)' })) : h('div.empty', {}, 'Noch keine Java-Laufzeit')),
        h('div.group-title', {}, 'Manuell installieren'),
        group(setting('Java-Version herunterladen', 'Normalerweise nicht nötig – passiert automatisch. Neue Versionen erscheinen hier von selbst, sobald Adoptium sie anbietet.', h('div.row.wrap', {}, javaChoices.map((m) => h('button.btn.sm', { disabled: r.installing.includes(m), onclick: async () => { await api.post('/panel/java/' + m).catch(toastError); toast(`Java ${m} wird geladen`, '', 'info'); } }, m))))),
        logEl);
    };
    const off = live.on('javaLog', ({ data }) => { logEl.textContent = data; if (/bereit|Fehler/.test(data)) load(); });
    await load();
    return { el, cleanup: off };
  },

  // ---------- Cloudflare ----------
  async public() {
    const el = h('div');
    let st = await api.get('/panel/cloudflare');
    const logBox = h('pre.console-out', { style: { background: 'var(--console-bg)', color: 'var(--console-text)', borderRadius: '10px', maxHeight: '220px', margin: 0 } });
    const render = () => {
      const stateLabel = { connected: ['Verbunden', 'green'], starting: ['Startet', 'orange'], reconnecting: ['Verbindet neu', 'orange'], error: ['Fehler', 'red'], off: ['Aus', ''] }[st.state] || [st.state, ''];
      if (st.configured) {
        mount(el,
          h('div.card', {}, h('div.row', {}, h('div.card-title-icon', { style: { background: st.state === 'connected' ? 'var(--green)' : 'var(--gray)', width: '40px', height: '40px', borderRadius: '11px' } }, ic('cloud')),
            h('div.grow', {}, h('h3', {}, st.hostname), h('div.small.muted', {}, `${st.connections} Verbindung(en) · eingerichtet ${ago(st.since)}`)), h('span.badge' + (stateLabel[1] ? '.' + stateLabel[1] : ''), {}, stateLabel[0])),
            st.enabled ? h('div.mt-12', {}, copyField('https://' + st.hostname)) : null,
            h('div.row.mt-12', {}, st.enabled ? h('a.btn', { href: 'https://' + st.hostname, target: '_blank' }, ic('external'), 'Öffnen') : h('button.btn.primary', { onclick: (e) => busy(e.currentTarget, async () => { st = await api.post('/panel/cloudflare/enable').catch((err) => { toastError(err); return st; }); render(); }) }, 'Wieder aktivieren'),
              h('span.spacer'), h('button.btn', { onclick: () => form(true) }, 'Erneut einrichten'),
              st.enabled ? h('button.btn.tinted.red', { onclick: disable }, 'Deaktivieren') : null)),
          h('div.group-title', {}, 'Tunnel-Protokoll'), logBox,
          h('p.tiny.faint.mt-12', {}, 'Hinweis: Der Tunnel macht das Panel (und Webkarten) per HTTPS erreichbar. Minecraft selbst (TCP/UDP) läuft weiterhin über die Ports deines Servers.'));
        logBox.textContent = (st.log || []).map((l) => l.line).join('\n');
      } else form(false);
    };
    function form(again) {
      const token = h('input.input.mono', { type: 'password', placeholder: 'Cloudflare API-Token' });
      const domain = h('input.input', { placeholder: t('beispiel.de') });
      const sub = h('input.input', { placeholder: 'panel', value: 'panel' });
      const preview = h('code', {}, 'panel.' + t('beispiel.de'));
      const upd = () => { preview.textContent = (sub.value ? sub.value + '.' : '') + (domain.value || t('beispiel.de')); };
      domain.addEventListener('input', upd); sub.addEventListener('input', upd);
      const steps = h('div');
      const btn = h('button.btn.primary.lg', {}, ic('cloud'), 'Öffentlich machen');
      btn.onclick = async () => {
        const bar = progress(0);
        const label = h('div.small.muted', {}, 'Starte …');
        mount(steps, h('div.card.mt-16', {}, label, h('div.mt-8', {}, bar)));
        const off = live.on('cloudflareSetup', ({ data }) => { label.textContent = t(data.msg); if (data.pct != null) bar.set(data.pct); });
        try {
          let r;
          try { r = await busy(btn, () => api.post('/panel/cloudflare/setup', { apiToken: token.value.trim(), domain: domain.value, subdomain: sub.value })); }
          catch (e) {
            if (e.status === 409 && (await confirm({ title: 'DNS-Eintrag existiert bereits', text: e.message, ok: 'Überschreiben', danger: true }))) r = await busy(btn, () => api.post('/panel/cloudflare/setup', { apiToken: token.value.trim(), domain: domain.value, subdomain: sub.value, overwrite: true }));
            else throw e;
          }
          mount(steps, h('div.card.mt-16.center', {}, successCheck(), h('h2', {}, 'Dein Panel ist online!'), h('p.muted.mt-8', {}, 'Erreichbar unter'), h('div.mt-8', {}, copyField(r.url)), h('a.btn.primary.mt-16', { href: r.url, target: '_blank' }, ic('external'), 'Jetzt öffnen')));
          st = await api.get('/panel/cloudflare');
          setTimeout(render, 6000);
        } catch (e) { mount(steps, h('div.banner.red.mt-16', {}, ic('error'), h('div', {}, h('div.b-title', {}, 'Einrichtung fehlgeschlagen'), h('div.b-text', {}, e.message)))); }
        finally { off(); }
      };
      mount(el,
        h('div.banner', {}, ic('cloud'), h('div', {}, h('div.b-title', {}, 'Panel sicher im Internet erreichbar machen'), h('div.b-text', {}, 'Über einen Cloudflare Tunnel – ohne Portfreigabe am Router, mit automatischem HTTPS. Du brauchst nur eine Domain bei Cloudflare.'))),
        h('details.card', { open: true, style: { marginBottom: '16px' } }, h('summary', { style: { cursor: 'pointer', fontWeight: 600 } }, 'So erstellst du den API-Token (1 Minute)'),
          h('ol.small', { style: { lineHeight: 1.8, margin: '10px 0 14px' } },
            h('li', {}, 'Klicke auf den Knopf und melde dich bei Cloudflare an. Dort ist schon alles ausgefüllt – nur den Namen kannst du noch ändern.'),
            h('li', {}, 'Unten auf „Weiter zur Zusammenfassung“, dann auf „Token erstellen“.'),
            h('li', {}, 'Token kopieren, hier einfügen und Domain und Subdomain eintragen.')),
          h('a.btn.primary', { href: CF_TOKEN_URL, target: '_blank', rel: 'noopener noreferrer' }, ic('external'), 'Token bei Cloudflare erstellen'),
          // Reserve, falls Cloudflare den Link oben einmal ändert
          h('details.cf-manual', {}, h('summary', {}, 'Knopf geht nicht? So erstellst du den Token von Hand'),
            h('ol.small', {},
              h('li', {}, 'Öffne ', h('a', { href: 'https://dash.cloudflare.com/profile/api-tokens', target: '_blank', rel: 'noopener noreferrer' }, 'dash.cloudflare.com → Mein Profil → API-Token'), '.'),
              h('li', {}, '„Token erstellen“ wählen, dann „Benutzerdefiniertes Token“. Der Name ist egal, zum Beispiel CraftDock.'),
              h('li', {}, 'Diese drei Berechtigungen hinzufügen:', h('ul', {},
                h('li', {}, h('b', {}, 'Konto · Cloudflare Tunnel · Bearbeiten')),
                h('li', {}, h('b', {}, 'Zone · DNS · Bearbeiten')),
                h('li', {}, h('b', {}, 'Zone · Zone · Lesen')))),
              h('li', {}, 'Bei den Kontoressourcen dein Konto und bei den Zonenressourcen deine Domain auswählen.'),
              h('li', {}, 'Token erstellen, kopieren und unten einfügen. Cloudflare zeigt ihn nur einmal an.')))),
        group(setting('API-Token', null, token), setting('Domain', 'Muss in deinem Cloudflare-Konto liegen', domain), setting('Subdomain', 'Leer = Hauptdomain', sub), setting('Adresse', null, preview)),
        h('div.row.mt-16', {}, again ? h('button.btn', { onclick: render }, 'Abbrechen') : null, h('span.spacer'), btn), steps);
    }
    async function disable() {
      const r = await confirm({ title: 'Öffentlichen Zugang deaktivieren?', text: 'Das Panel ist danach nur noch lokal erreichbar.', ok: 'Deaktivieren', danger: true, check: { label: 'Tunnel & DNS-Eintrag bei Cloudflare löschen', value: false } });
      if (!r) return;
      try { st = await api.post('/panel/cloudflare/disable', { removeRemote: !!r.checked }); } catch (e) {
        const force = e.status === 409 && (await confirm({ title: 'Bei Cloudflare nicht gelöscht', text: `${t(e.message)} ${t('Du kannst es später noch einmal versuchen oder die Zugangsdaten hier trotzdem entfernen. Tunnel und DNS-Eintrag löschst du dann selbst bei Cloudflare.')}`, ok: 'Trotzdem entfernen', danger: true }));
        if (force) st = await api.post('/panel/cloudflare/disable', { removeRemote: true, force: true }).catch((err) => { toastError(err); return st; });
        else { if (e.status !== 409) toastError(e); st = await api.get('/panel/cloudflare').catch(() => st); }
      }
      render();
    }
    render();
    const off = live.on('cloudflare', ({ data }) => { st = { ...st, ...data }; if (el.contains(logBox)) { logBox.textContent = (data.log || []).map((l) => l.line).join('\n'); logBox.scrollTop = logBox.scrollHeight; } });
    return { el, cleanup: off };
  },

  // ---------- Umzug / Installation ----------
  async deploy() {
    const el = h('div');
    const jobs = await api.get('/panel/deploy').catch(() => []);
    const running = jobs.find((j) => j.state === 'running');
    let off = null;
    function form() {
      const host = h('input.input', { placeholder: '192.168.1.50 oder server.example.de' });
      const port = h('input.input', { type: 'number', value: 22, style: { width: '90px' } });
      const user = h('input.input', { value: 'root', autocomplete: 'off' });
      const pass = h('input.input', { type: 'password', autocomplete: 'new-password', placeholder: 'SSH-Passwort' });
      const panelPort = h('input.input', { type: 'number', value: 8080, style: { width: '110px' } });
      let mode = 'fresh';
      let overwrite = false, handover = true;
      const testRes = h('div');
      const modeSeg = h('div.grid.c2', {});
      const drawMode = () => mount(modeSeg,
        h('div.choice' + (mode === 'fresh' ? '.on' : ''), { onclick: () => { mode = 'fresh'; drawMode(); } }, h('div.ch-check', {}, ic('check')), h('div.ch-title', {}, ic('sparkles'), 'Leeres System'), h('div.ch-desc', {}, 'Frische Installation – beim ersten Öffnen erscheint der Einrichtungsassistent.')),
        h('div.choice' + (mode === 'data' ? '.on' : ''), { onclick: () => { mode = 'data'; drawMode(); } }, h('div.ch-check', {}, ic('check')), h('div.ch-title', {}, ic('box'), 'Mit allen Daten'), h('div.ch-desc', {}, 'Server, Welten, Backups, Benutzer & Einstellungen umziehen. Java wird auf dem Ziel neu geladen.')));
      drawMode();
      const creds = () => ({ host: host.value.trim(), port: Number(port.value) || 22, username: user.value.trim(), password: pass.value });
      mount(el,
        h('div.banner', {}, ic('rocket'), h('div', {}, h('div.b-title', {}, 'CraftDock auf einem anderen Server installieren'), h('div.b-text', {}, 'Ziel: Debian 12 (Ubuntu geht auch). Alles wird automatisch eingerichtet: Node.js, CraftDock, Systemdienst (startet mit dem Server), Firewall. Die Zugangsdaten werden nur für diese Installation verwendet und danach sofort vergessen.'))),
        group(setting('IP-Adresse / Hostname', null, host), setting('SSH-Port', null, port), setting('Benutzername', 'root oder ein Benutzer mit sudo-Rechten', user), setting('Passwort', null, pass),
          h('div.setting', {}, h('div.s-text', {}, h('div.s-title', {}, 'Verbindung testen'), h('div.s-desc', {}, 'Prüft Zugang, System und ob CraftDock dort schon installiert ist')), h('div.s-ctrl', {}, h('button.btn.sm', { onclick: (e) => busy(e.currentTarget, async () => {
            try { const r = await api.post('/panel/deploy/test', creds()); mount(testRes, h('div.banner.green', {}, ic('success'), h('div', {}, h('div.b-title', {}, `Verbunden: ${r.os}`), h('div.b-text', {}, `${t(r.root ? 'root-Zugang' : 'sudo-Benutzer')} · Fingerprint ${r.fingerprint || '–'}${r.existing ? ' · ' + t('⚠ CraftDock ist dort bereits installiert') : ''}`)))); }
            catch (err) { mount(testRes, h('div.banner.red', {}, ic('error'), h('div', {}, h('div.b-title', {}, 'Verbindung fehlgeschlagen'), h('div.b-text', {}, err.message)))); }
          }) }, ic('wifi'), 'Testen')))),
        testRes,
        h('div.group-title', {}, 'Was soll installiert werden?'), modeSeg,
        h('div.group-title', {}, 'Optionen'),
        group(setting('Panel-Port auf dem Ziel', null, panelPort),
          setting('Vorhandene Installation', 'Ist CraftDock dort schon installiert, wird es komplett nach /opt/craftdock/previous-… gesichert – nichts geht verloren, bei Fehlern wird automatisch zurückgerollt.', h('span.badge.green', {}, ic('shield'), 'Automatisch gesichert')),
          setting('Cloudflare-Tunnel übergeben', 'Die öffentliche Adresse zeigt danach auf den neuen Server', toggle(true, (v) => (handover = v)))),
        h('div.row.mt-16', {}, h('span.spacer'), h('button.btn.primary.lg', { onclick: async (e) => {
          const btn = e.currentTarget; // nach "await" ist currentTarget null
          const c = creds();
          if (!c.host || !c.password) return toast('Bitte IP und Passwort angeben', '', 'warn');
          const ok = await confirm({ title: `Auf ${c.host} installieren?`, text: mode === 'data' ? 'Alle Daten werden übertragen. Laufende Server werden vorher gespeichert.' : 'Es wird ein leeres CraftDock installiert.', ok: 'Installation starten', icon: 'rocket' });
          if (!ok) return;
          await busy(btn, async () => {
            try { const j = await api.post('/panel/deploy', { ...c, mode, panelPort: Number(panelPort.value) || 8080, overwrite, handoverTunnel: handover }); pass.value = ''; progressView(j); } catch (err) { toastError(err); }
          });
        } }, ic('rocket'), 'Installation starten')),
        h('div.group-title.mt-24', {}, 'Alternative: Installationspaket herunterladen'),
        h('div.card', {},
          h('p.small.muted', {}, 'Für Server, auf die du lieber selbst Dateien kopierst (z. B. per WinSCP/SFTP mit SSH-Schlüssel). Das Paket enthält ein Installationsskript für Debian 12.'),
          h('div.row.wrap.mt-12', {},
            h('a.btn', { href: '/api/panel/deploy/package' }, ic('download'), 'Leeres System'),
            h('a.btn', { href: '/api/panel/deploy/package?data=1' }, ic('download'), 'Mit allen Daten')),
          h('div.small.mt-12', { style: { lineHeight: 1.7 } }, 'Auf dem Server:', h('br'),
            h('code', {}, 'tar xf craftdock-installer*.tar && sudo bash install.sh'), h('br'),
            h('span.muted', {}, 'Anderen Panel-Port: '), h('code', {}, 'sudo bash install.sh --port 8443'))));
    }
    function progressView(job) {
      const bar = progress(job.progress);
      bar.classList.add('lg');
      const stepsEl = h('div.steps');
      const logEl = h('pre.console-out', { style: { background: 'var(--console-bg)', color: 'var(--console-text)', borderRadius: '10px', maxHeight: '260px', margin: 0 } });
      const head = h('div.col.gap-8', { style: { alignItems: 'center', textAlign: 'center' } });
      const pct = h('b.tnum', { style: { fontSize: '28px' } });
      mount(el, h('div.card', {}, head, h('div.row.mt-16', {}, h('div.grow', {}, bar), pct), h('div.mt-16', {}, stepsEl)), h('details.mt-16', {}, h('summary', { style: { cursor: 'pointer', fontWeight: 600 } }, 'Protokoll anzeigen'), h('div.mt-8', {}, logEl)));
      const draw = (j) => {
        bar.set(j.progress); pct.textContent = j.progress + '%';
        mount(stepsEl, j.steps.map((s, i) => h('div.step.' + s.state, {}, h('div.step-ic', {}, s.state === 'done' ? ic('check') : s.state === 'error' ? ic('x') : s.state === 'running' ? h('span.spinner', {}, Array.from({ length: 8 }, (_, k) => h('i', { style: { transform: `rotate(${k * 45}deg)`, animationDelay: `${-1 + k / 8}s` } }))) : i + 1),
          h('div.grow', {}, h('div.step-label', {}, s.label), s.detail ? h('div.step-detail', {}, s.detail) : null), s.state === 'running' && s.frac ? h('span.small.muted.tnum', {}, Math.round(s.frac * 100) + '%') : null)));
        logEl.textContent = (j.log || []).map((l) => l.line).join('\n');
        logEl.scrollTop = logEl.scrollHeight;
        if (j.state === 'done') {
          mount(head, successCheck(), h('h2', {}, 'Installation erfolgreich!'), h('p.muted', {}, `CraftDock läuft jetzt auf ${j.target.host} als Systemdienst. Die Verbindung wurde getrennt.`),
            j.result && j.result.url ? h('div', { style: { width: '100%', maxWidth: '420px' } }, copyField(j.result.url)) : null,
            h('div.row.mt-8', {}, j.result && j.result.url ? h('a.btn.primary', { href: j.result.url, target: '_blank' }, ic('external'), 'Neues Panel öffnen') : null, h('button.btn', { onclick: form }, 'Fertig')));
        } else if (j.state === 'error') {
          mount(head, successCheck(true), h('h2', {}, 'Installation fehlgeschlagen'), h('p.muted', {}, j.error), j.result && j.result.previous ? h('p.small.muted', {}, 'Die vorherige Installation wurde wiederhergestellt.') : null, h('button.btn.mt-8', { onclick: form }, 'Zurück'));
        } else {
          const cur = j.steps.find((s) => s.state === 'running');
          mount(head, h('h2', {}, `Installation auf ${j.target ? j.target.host : ''}`), h('p.muted', {}, cur ? t(cur.label) + ' …' : 'Läuft …'));
        }
      };
      draw(job);
      off = live.on('deploy', ({ data }) => data && data.id === job.id && draw(data));
    }
    if (running) progressView(running); else form();
    return { el, cleanup: () => off && off() };
  },

  // ---------- Webhooks ----------
  async webhooks() {
    const s = await api.get('/panel/settings');
    let hooks = structuredClone(s.webhooks || []);
    const el = h('div');
    // Vergleich ohne Reihenfolge der Ereignisse (an- und wieder abhaken ist keine Änderung)
    const state = () => JSON.stringify(hooks.map((w) => [w.name, w.url, w.enabled !== false, [...(w.events || [])].sort(), w.servers]));
    let saved = state();
    guard({ el, dirty: () => state() !== saved, save: () => save() });
    const save = async () => {
      if (hooks.some((w) => !String(w.url || '').trim())) { toast('Bitte bei jedem Webhook eine URL eintragen', '', 'warn'); return false; } // sonst fiele er beim Speichern still weg
      try { const r = await api.patch('/panel/settings', { webhooks: hooks }); hooks = r.webhooks; saved = state(); toast('Gespeichert', '', 'success', 1500); render(); return true; } catch (e) { toastError(e); }
    };
    const render = () => mount(el,
      h('p.muted', { style: { marginBottom: '14px' } }, 'Schicke Ereignisse in einen Discord-Kanal (Kanal → Integrationen → Webhooks → URL kopieren) oder an eine beliebige URL.'),
      hooks.length ? hooks.map((w, i) => h('div.settings-group', {},
        setting('Name', null, h('input.input', { value: w.name, oninput: (e) => (w.name = e.target.value) })),
        setting('URL', null, h('input.input.mono', { value: w.url, placeholder: 'https://discord.com/api/webhooks/…', oninput: (e) => (w.url = e.target.value) })),
        h('div.setting.stack', {}, h('div.s-title', {}, 'Ereignisse'), h('div.row.wrap', { style: { gap: '8px 16px' } }, Object.entries(s.webhookEvents).map(([k, l]) => checkbox(l, (w.events || []).includes(k), (on) => { w.events = on ? [...(w.events || []), k] : w.events.filter((x) => x !== k); })))),
        h('div.setting', {}, toggle(w.enabled !== false, (v) => (w.enabled = v)), h('span.grow', {}, 'Aktiv'),
          h('button.btn.sm', { onclick: (e) => busy(e.currentTarget, () => api.post('/panel/webhooks/test', { url: w.url }).then(() => toast('Test gesendet', '', 'success')).catch(toastError)) }, 'Testen'),
          h('button.btn.sm.tinted.red', { onclick: () => { hooks.splice(i, 1); render(); save(); } }, 'Entfernen')))) : h('div.card', {}, empty('message', 'Keine Webhooks', 'Z. B. Absturz-Warnungen oder „Server online" direkt in Discord.')),
      h('div.row.mt-16', {}, h('button.btn', { onclick: () => { hooks.push({ name: 'Discord', url: '', enabled: true, events: ['online', 'crash', 'backup'], servers: '*' }); render(); } }, ic('plus'), 'Webhook hinzufügen'), h('span.spacer'), h('button.btn.primary', { onclick: save }, 'Speichern')));
    render();
    return el;
  },

  // ---------- System ----------
  async system() {
    const el = h('div');
    const power = S.isAdmin || S.has('host.power') ? await hostPower() : null;
    // Nicht-Admins mit Recht „host.power" sehen nur das Herunterfahren
    if (!S.isAdmin) return h('div', {}, power);
    const old = await api.get('/panel/old-states').catch(() => []);
    const withBackups = { v: false };
    const restartPanel = async (msg) => {
      const s = sheet({ dismissable: false, foot: null, body: h('div.col.gap-12', { style: { alignItems: 'center', padding: '20px' } }, spinner('lg'), h('h3', {}, msg || 'Panel startet neu …'), h('p.small.muted', {}, 'Laufende Server werden sauber gestoppt. Das kann bis zu einer Minute dauern.')) });
      await waitForRestart();
      location.reload();
    };
    mount(el,
      h('div.group-title', {}, 'Sicherung des gesamten Systems'),
      group(
        setting('System exportieren', 'Alle Server, Welten, Benutzer & Einstellungen als eine Datei. Damit lässt sich CraftDock überall wiederherstellen.', h('div.row', {}, checkbox('inkl. Backups', false, (v) => (withBackups.v = v)), h('button.btn.sm.primary', { onclick: () => { location.href = '/api/panel/export' + (withBackups.v ? '?backups=1' : ''); } }, ic('download'), 'Exportieren'))),
        setting('System importieren', 'Ersetzt das aktuelle System. Der aktuelle Stand wird aufgehoben und kann rückgängig gemacht werden.', h('button.btn.sm', { onclick: importSys }, ic('upload'), 'Importieren …'))),
      old.length ? [h('div.group-title', {}, 'Frühere Stände (Rückgängig)'), group(old.map((o) => setting({ reset: 'Vor Werkseinstellungen', 'before-import': 'Vor Import', undone: 'Rückgängig gemachter Stand' }[o.type] || o.type, o.stamp.replace('T', ' '), h('div.row', {},
        h('button.btn.sm', { onclick: async () => { const pw = await askPassword('Diesen Stand wiederherstellen?', 'Das Panel startet dafür neu. Der aktuelle Stand wird ebenfalls aufgehoben.'); if (!pw) return; try { await api.post('/panel/old-states/restore', { name: o.name, password: pw }); restartPanel('Stand wird wiederhergestellt …'); } catch (e) { toastError(e); } } }, 'Wiederherstellen'),
        h('button.btn.sm.plain', { onclick: async () => { const pw = await askPassword('Endgültig löschen?', 'Dieser Stand kann danach nicht mehr wiederhergestellt werden.'); if (!pw) return; try { await api.del('/panel/old-states/' + encodeURIComponent(o.name), { password: pw }); toast('Gelöscht', '', 'success'); VIEWS.system().then((n) => el.replaceWith(n)); } catch (e) { toastError(e); } } }, ic('trash'))))))] : null,
      h('div.group-title', {}, 'Wartung'),
      group(setting('Panel neu starten', 'Laufende Server werden sauber gestoppt und (bei Autostart) wieder gestartet', h('button.btn.sm', { onclick: async () => { if (await confirm({ title: 'Panel neu starten?', ok: 'Neu starten' })) { await api.post('/panel/restart').catch(toastError); restartPanel(); } } }, ic('restart'), 'Neu starten')),
        setting('Notfall-Zugang', 'Passwort vergessen? Auf dem Server im Terminal:', h('code', {}, 'sudo craftdock reset-password <name>'))),
      power,
      S.me.role === 'owner' ? [h('div.group-title', { style: { color: 'var(--red)' } }, 'Werkseinstellungen'),
        group(setting('Auf Werkseinstellungen zurücksetzen', 'Löscht ALLE Server, Welten, Backups, Benutzer und Einstellungen. Danach startet der Einrichtungsassistent.', h('button.btn.sm.red', { onclick: factoryReset }, ic('warn'), 'Zurücksetzen …')))] : null);

    async function importSys() {
      const inp = h('input', { type: 'file', accept: '.gz,.tgz', style: { display: 'none' } });
      inp.onchange = async () => {
        const f = inp.files[0];
        if (!f) return;
        const pw = await askPassword('System importieren?', `„${f.name}" ersetzt das aktuelle System. Der jetzige Stand wird aufgehoben.`);
        if (!pw) return;
        const bar = progress(0);
        const s = sheet({ dismissable: false, foot: null, title: 'Import', body: h('div.col.gap-8', {}, h('div.small.muted', {}, 'Lade hoch …'), bar) });
        try { await api.upload('/panel/import', f, (p) => bar.set(p * 100), { 'X-Password': pw }); s.close(); restartPanel('System wird importiert …'); } catch (e) { s.close(); toastError(e); }
      };
      document.body.append(inp); inp.click();
    }
    async function factoryReset() {
      const pw = h('input.input', { type: 'password', placeholder: 'Dein Passwort' });
      const word = h('input.input', { placeholder: 'ZURÜCKSETZEN' });
      let keepOld = false;
      sheet({
        title: 'Werkseinstellungen', icon: 'warn', size: '',
        body: h('div.col.gap-12', {},
          h('div.banner.red', {}, ic('warn'), h('div', {}, h('div.b-title', {}, 'Alles wird gelöscht'), h('div.b-text', {}, 'Alle Server und Welten, Backups, Benutzer, Einstellungen, Java-Laufzeiten und Caches. Laufende Server werden gestoppt.'))),
          h('p.small.muted', {}, 'Tipp: Vorher unter „System exportieren" eine Sicherung herunterladen.'),
          checkbox('Sicherheitskopie auf dem Server behalten (kann rückgängig gemacht werden, belegt aber weiter Speicher)', false, (v) => (keepOld = v)),
          h('div.field', {}, h('label', {}, 'Passwort'), pw),
          h('div.field', {}, h('label', {}, 'Zur Bestätigung „ZURÜCKSETZEN" eintippen'), word)),
        foot: (s) => [h('button.btn', { onclick: () => s.close() }, 'Abbrechen'), h('button.btn.red', { onclick: (e) => busy(e.currentTarget, async () => {
          try { await api.post('/panel/factory-reset', { password: pw.value, confirm: word.value.trim(), keepOld }); s.close(); await restartPanel('Wird auf Werkseinstellungen zurückgesetzt …'); } catch (err) { toastError(err); }
        }) }, 'Endgültig zurücksetzen')],
      });
    }
    return el;
  },

  // ---------- Info ----------
  async about() {
    const v = await api.get('/version');
    const sys = S.has('system.view') ? await api.get('/panel/system').catch(() => null) : null;
    return h('div', {},
      h('div.card.center', {}, h('div', { style: { margin: '10px auto 14px', width: '72px' } }, logoMark(72, { dock: true })), h('h2', {}, 'CraftDock'), h('p.muted', {}, `Version ${v.version}`), h('p.small.muted.mt-8', {}, 'Modernes Minecraft-Hosting-Panel · Alle Versionen live von Mojang, PaperMC, Fabric, Forge, NeoForge, Quilt, Modrinth u. a.'),
        h('div.mt-16', { style: { paddingTop: '14px', borderTop: '0.5px solid var(--sep)' } },
          h('div.tiny.muted', { style: { textTransform: 'uppercase', letterSpacing: '0.08em', fontWeight: 600 } }, 'Ein System von'),
          h('div', { style: { fontSize: '20px', fontWeight: 750, letterSpacing: '-0.02em', marginTop: '4px', background: 'linear-gradient(135deg, var(--accent), var(--purple))', WebkitBackgroundClip: 'text', backgroundClip: 'text', color: 'transparent' } }, 'Luca-Hoster'),
          h('div.small.muted.mt-8', {}, `© ${new Date().getFullYear()} Luca-Hoster · Lizenz: AGPL-3.0`))),
      h('div.group-title', {}, 'System'),
      group(setting('Node.js', null, h('code', {}, v.node)), setting('Plattform', null, h('code', {}, v.platform)),
        sys ? setting('Host', null, h('span', {}, `${sys.info.hostname} · ${sys.info.cores} Kerne · ${bytes(sys.info.memTotal)}`)) : null),
      h('div.group-title', {}, 'Rückstandslos entfernen'),
      group(h('div.setting.stack', {}, h('div.s-desc', { html: 'CraftDock speichert <b>alles</b> in seinem eigenen Ordner (bzw. <code>/opt/craftdock</code> auf Linux) – inklusive Java, Servern und Backups. Nichts wird systemweit installiert.<br><br><b>Windows:</b> Panel beenden und den Ordner löschen.<br><b>Linux:</b> <code>bash /opt/craftdock/app/scripts/setup-power.sh --remove; bash /opt/craftdock/app/scripts/setup-smart.sh --remove; bash /opt/craftdock/app/scripts/setup-update.sh --remove; systemctl disable --now craftdock && rm -rf /opt/craftdock /etc/systemd/system/craftdock.service /usr/local/bin/craftdock && userdel craftdock</code>' }))));
  },
};

// ---------- Hersteller-APIs (Allgemein → Versionen & Updates, nur Admins) ----------
// Ändert ein Hersteller seine API-Adresse, lässt sie sich hier anpassen – ohne Panel-Update.
async function apiSettings() {
  let list = await api.get('/panel/apis').catch(() => null);
  if (!list) return null;
  // Eingeklappt, damit „Allgemein" übersichtlich bleibt; Inhalt wird innen neu gezeichnet
  const el = h('div');
  const summary = h('summary', { style: { cursor: 'pointer', fontWeight: 600 } });
  const wrap = h('details.card', { style: { marginTop: '22px' } }, summary, h('div.mt-12', {}, el));
  const edits = {};
  const results = {};
  const dot = (k) => {
    const r = results[k];
    if (!r) return h('span.badge', { title: 'Noch nicht geprüft' }, '–');
    if (r === 'busy') return h('span.badge', {}, spinner(), 'Prüfe …');
    return r.ok ? h('span.badge.green', { title: r.url }, ic('check'), `${r.ms} ms`) : h('span.badge.red', { title: r.url }, ic('x'), r.status ? `HTTP ${r.status}` : (r.error || 'nicht erreichbar'));
  };
  async function test(k) {
    results[k] = 'busy'; render();
    results[k] = await api.post('/panel/apis/test', { key: k, url: edits[k] !== undefined ? edits[k] : undefined }).catch((e) => ({ ok: false, error: e.message }));
    render();
  }
  const isDirty = () => Object.entries(edits).some(([k, v]) => v !== list.find((x) => x.key === k).url);
  guard({ el, dirty: isDirty, save: () => save() });
  async function save() {
    const changes = Object.fromEntries(Object.entries(edits).filter(([k, v]) => v !== list.find((x) => x.key === k).url));
    if (!Object.keys(changes).length) return toast('Keine Änderungen', '', 'info', 1500);
    const pw = await askPassword('API-Adressen speichern?', 'Über diese Adressen lädt CraftDock Server-Software und Java. Nur offizielle Hersteller-Adressen eintragen! Bestätige mit deinem Passwort.');
    if (!pw) return;
    try {
      list = await api.patch('/panel/apis', { apis: changes, password: pw });
      for (const k of Object.keys(changes)) delete edits[k];
      toast('Gespeichert', 'Neue Adressen gelten ab sofort', 'success');
      render();
      return true;
    } catch (e) { toastError(e); }
  }
  function render() {
    const dirty = isDirty();
    const custom = list.filter((a) => a.custom).length;
    const failed = Object.values(results).filter((r) => r && r !== 'busy' && !r.ok).length;
    mount(summary, 'Hersteller-APIs ', h('span.small.muted', {}, `(${list.length} Adressen${custom ? `, ${custom} angepasst` : ''})`), failed ? h('span.badge.red', { style: { marginLeft: '8px' } }, `${failed} nicht erreichbar`) : null);
    mount(el,
      h('div.row', { style: { margin: '0 4px 8px' } }, h('p.small.muted.grow', { style: { margin: 0 } }, 'Von hier kommen Versionen, Server-Software, Mods und Java. Ändert ein Hersteller seine Adresse, kannst du sie hier anpassen. Leer lassen bzw. „Standard" = offizielle Adresse.'),
        h('button.btn.sm', { onclick: () => list.forEach((a) => test(a.key)) }, ic('wifi'), 'Alle testen')),
      group(list.map((a) => {
        const inp = h('input.input.mono', { value: edits[a.key] !== undefined ? edits[a.key] : a.url, placeholder: a.default, style: { width: '100%', fontSize: '12px' } });
        inp.addEventListener('input', () => { edits[a.key] = inp.value.trim() || a.default; delete results[a.key]; });
        inp.addEventListener('change', render);
        const changed = (edits[a.key] !== undefined ? edits[a.key] : a.url) !== a.default;
        return h('div.setting.stack', {},
          h('div.row', {}, h('div.grow', {}, h('div.s-title.row', {}, a.label, changed ? h('span.badge.orange', {}, 'Angepasst') : null), h('div.s-desc', {}, a.used)), dot(a.key)),
          h('div.row', {}, inp,
            h('button.btn.sm', { title: 'Erreichbarkeit prüfen', onclick: () => test(a.key) }, 'Testen'),
            changed ? h('button.btn.sm.plain', { title: 'Offizielle Adresse wiederherstellen: ' + a.default, onclick: () => { edits[a.key] = a.default; delete results[a.key]; render(); } }, ic('history'), 'Standard') : null));
      })),
      h('div.row.mt-12', {}, h('span.spacer'), dirty ? h('button.btn', { onclick: () => { for (const k of Object.keys(edits)) delete edits[k]; render(); } }, 'Verwerfen') : null, h('button.btn.primary', { disabled: !dirty, onclick: save }, 'Speichern')));
  }
  render();
  return wrap;
}

// ---------- CraftDock selbst aktualisieren (1.7.6) ----------
// Prüft (abschaltbar) bei GitHub auf eine neue Version. Das Update selbst macht ein root-Helfer auf dem Server:
// Daten und Port bleiben, laufende Server werden gestoppt und danach wieder gestartet.
async function panelUpdate() {
  const box = h('div');
  const draw = (st) => {
    const l = st.latest || {};
    const info = !st.enabled ? t('Automatische Prüfung ist aus') : l.error ? t('Prüfung fehlgeschlagen: {0}', l.error) : st.available ? t('Version {0} ist verfügbar', l.version) : l.version ? t('CraftDock ist auf dem neuesten Stand') : t('Wird geprüft …');
    let action;
    if (st.available && st.helper.installed) action = h('button.btn.sm.tinted', { onclick: () => run(st) }, ic('download'), t('Jetzt aktualisieren'));
    else action = h('button.btn.sm', { onclick: (e) => busy(e.currentTarget, async () => { draw(await api.post('/panel/update/check')); }) }, ic('refresh'), 'Prüfen');
    box.replaceChildren(h('div.group-title', { style: { marginTop: '26px' } }, 'CraftDock-Update'),
      group(setting(t('Installiert: CraftDock {0}', st.current), info, action, { icon: 'download', color: st.available ? 'var(--accent)' : 'var(--gray)' }),
        setting('Automatisch nach Updates suchen', 'Fragt alle 6 Stunden bei GitHub nach einer neuen CraftDock-Version. Es werden keine Daten mitgeschickt.', toggle(st.enabled, async (v) => { try { draw(await api.post('/panel/update/auto', { enabled: v })); } catch (e) { toastError(e); } })),
        st.available && !st.helper.installed ? h('div.setting.stack', {}, h('div.s-title', {}, 'Update über das Panel'), h('div.s-desc', {}, st.helper.reason),
          st.helper.setupCommand ? h('div.s-desc', {}, 'Einmalig auf dem Server als root ausführen:', h('div.mt-8', {}, copyField(st.helper.setupCommand + langFlag()))) : null) : null));
  };
  async function run(st) {
    const running = [...S.servers.values()].filter((s) => ['online', 'starting', 'sleeping'].includes(s.state));
    const pw = await askPassword(t('Auf CraftDock {0} aktualisieren?', st.latest.version), `${running.length ? t('<b>{0} laufende(r) Server</b> ({1}) werden vorher sauber gestoppt und danach wieder gestartet.', running.length, running.map((s) => s.name).join(', ')) + ' ' : ''}${t('Deine Daten und Einstellungen bleiben erhalten. Das Panel ist für etwa eine Minute nicht erreichbar.')}<br><br>${t('Bestätige mit deinem Passwort.')}`);
    if (!pw) return;
    try { await api.post('/panel/update', { password: pw }); } catch (e) { return toastError(e); }
    const msg = h('p.small.muted', {}, 'Server werden gestoppt …');
    const s = sheet({ dismissable: false, foot: null, body: h('div.col.gap-12', { style: { alignItems: 'center', padding: '20px', textAlign: 'center' } }, spinner('lg'), h('h3', {}, t('CraftDock wird auf {0} aktualisiert …', st.latest.version)), msg) });
    const t0 = Date.now();
    while (Date.now() - t0 < 20 * 60e3) {
      await new Promise((r) => setTimeout(r, 2500));
      let now = null;
      try { now = await api.get('/panel/update'); } catch (e) {
        // Abgemeldet (z. B. Sitzung abgelaufen) → nicht 20 Minuten weiter warten
        if (e && (e.status === 401 || e.status === 403)) { s.close(); return location.reload(); }
        msg.textContent = t('Neue Version wird installiert – das Panel startet neu …'); continue;
      }
      const p = now.progress || {};
      if (now.current === st.latest.version) { msg.textContent = t('Fertig – die Seite lädt neu …'); await new Promise((r) => setTimeout(r, 1500)); return location.reload(); }
      if (p.stage === 'fail' && p.at > t0 - 5000) { s.close(); toast('Update fehlgeschlagen', p.detail === 'download' ? t('Die neue Version konnte nicht heruntergeladen werden.') : t('Details: /var/log/craftdock-update.log auf dem Server'), 'error', 15000); return draw(now); }
      if (!now.pending && !(p.at > t0 - 5000)) { s.close(); return draw(now); }
      if (p.stage === 'start' || p.stage === 'version') msg.textContent = t('Neue Version wird heruntergeladen …');
    }
    s.close();
  }
  try { draw(await api.get('/panel/update')); } catch { return null; }
  return box;
}

// ---------- Host herunterfahren / neu starten (System, Recht „host.power") ----------
async function hostPower() {
  const st = await api.get('/panel/power').catch(() => null);
  if (!st) return null;
  async function run(action) {
    const running = [...S.servers.values()].filter((s) => ['online', 'starting', 'sleeping'].includes(s.state));
    const pw = await askPassword(action === 'reboot' ? 'Host neu starten?' : 'Host herunterfahren?', `${running.length ? t('<b>{0} laufende(r) Server</b> ({1}) werden vorher sauber gestoppt und gespeichert.', running.length, running.map((s) => s.name).join(', ')) + ' ' : ''}${t(action === 'reboot' ? 'Danach startet der Rechner neu; Server mit „Automatisch starten" fahren wieder hoch.' : 'Danach schaltet sich der Rechner aus. Einschalten geht nur direkt am Gerät (oder per Wake-on-LAN).')}<br><br>${t('Bestätige mit deinem Passwort.')}`);
    if (!pw) return;
    try {
      await api.post('/panel/power', { action, password: pw });
      sheet({ dismissable: false, foot: null, body: h('div.col.gap-12', { style: { alignItems: 'center', padding: '20px', textAlign: 'center' } }, spinner('lg'), h('h3', {}, action === 'reboot' ? 'Host startet neu …' : 'Host wird heruntergefahren …'), h('p.small.muted', {}, action === 'reboot' ? 'Alle Server werden gespeichert und gestoppt. Die Seite lädt neu, sobald das Panel wieder da ist.' : 'Alle Server werden gespeichert und gestoppt. Danach ist das Panel nicht mehr erreichbar – du kannst dieses Fenster schließen.')) });
      if (action === 'reboot') { await new Promise((r) => setTimeout(r, 15000)); await waitForRestart(); location.reload(); }
    } catch (e) { toastError(e); }
  }
  return [h('div.group-title', {}, 'Host-Rechner'),
    st.available
      ? group(
        setting('Herunterfahren', 'Stoppt alle Minecraft-Server sauber (Welten werden gespeichert) und schaltet den Rechner aus.', h('button.btn.sm.tinted.red', { onclick: () => run('poweroff') }, ic('power'), 'Herunterfahren …'), { icon: 'power', color: 'var(--red)' }),
        setting('Neu starten', 'Wie oben, danach startet der Rechner neu. Server mit „Automatisch starten" fahren wieder hoch.', h('button.btn.sm', { onclick: () => run('reboot') }, ic('restart'), 'Neu starten …'), { icon: 'restart', color: 'var(--orange)' }))
      : group(h('div.setting.stack', {}, h('div.s-title', {}, 'Herunterfahren / Neu starten'), h('div.s-desc', {}, st.reason),
        st.setupCommand ? h('div.s-desc', {}, 'Einmalig auf dem Server als root ausführen:', h('div.mt-8', {}, copyField(st.setupCommand + langFlag()))) : null))];
}


// Backups von Servern, die es nicht mehr gibt (1.11.0): ankreuzen und auf einmal löschen, nicht jedes einzeln
function oldBackupList(items, day, reload) {
  if (!items.length) return null;
  const can = S.has('trash.purge');
  const name = (b) => (b.name ? document.createTextNode(b.name) : 'Unbekannter Server');
  const picked = new Set();
  const boxes = items.map((b) => checkbox(null, false, (on) => { on ? picked.add(b.id) : picked.delete(b.id); draw(); }));
  const all = checkbox('Alle auswählen', false, (on) => { items.forEach((b, i) => { boxes[i].input.checked = on; on ? picked.add(b.id) : picked.delete(b.id); }); draw(); });
  const btn = h('button.btn.sm.tinted.red', { onclick: async () => {
    const sel = items.filter((b) => picked.has(b.id)), size = sel.reduce((a, b) => a + b.size, 0);
    if (!await confirm({ title: 'Backups endgültig löschen?', text: `${sel.length === 1 ? sel[0].name || t('Unbekannter Server') : t(`Backups von ${sel.length} gelöschten Servern`)} · ${bytes(size)}. ${t('Das lässt sich nicht rückgängig machen.')}`, ok: 'Endgültig löschen', danger: true })) return;
    try { const r = await busy(btn, () => api.post('/panel/storage/old-backups/delete', { ids: [...picked] })); toast('Backups gelöscht', `${bytes(r.freed)} frei geworden`, 'success'); } catch (e) { toastError(e); }
    reload();
  } });
  function draw() {
    const size = items.reduce((a, b) => a + (picked.has(b.id) ? b.size : 0), 0);
    all.input.checked = picked.size === items.length;
    all.input.indeterminate = picked.size > 0 && picked.size < items.length;
    btn.disabled = !picked.size;
    mount(btn, ic('trash'), picked.size ? `Löschen (${bytes(size)})` : 'Löschen');
  }
  draw();
  return [h('div.group-title', {}, 'Backups gelöschter Server'), group(
    h('div.small.muted', { style: { padding: '12px 18px' } }, 'Diese Server gibt es nicht mehr, ihre Backups liegen aber noch auf der Festplatte. Sie werden nie von selbst gelöscht.'),
    can ? h('div.setting.ob-head', {}, h('div.s-text', {}, items.length > 1 ? all : null), btn) : null,
    h('div.ob-list', {}, items.map((b, i) => {
      const text = h('div.s-text', {}, h('div.s-title.ellipsis', {}, name(b)), h('div.s-desc', {}, `${bytes(b.size)} · ${b.count === 1 ? t('1 Backup') : t(`${b.count} Backups`)} · ${t('zuletzt am {0}', day(b.last))}`));
      if (!can) return h('div.setting', {}, text);
      boxes[i].classList.add('setting', 'clickable'); boxes[i].append(text);
      return boxes[i];
    })))];
}

// API-Hilfe unter den API-Schlüsseln (1.6.0): wie man die API aufruft, mit kopierbaren Beispielen.
// Ein Schlüssel hat höchstens die Rechte seines Kontos, begrenzte (1.11.0) nur die gewählten Server.
function apiHelp() {
  const base = `${location.origin}/api`;
  const SID = t('<SERVER-ID>');
  const KEY = 'cdk_' + t('DEIN_SCHLÜSSEL'); // Beispielwerte im Code-Feld werden nicht automatisch übersetzt
  const ex = (title, desc, cmd) => h('div.api-ex', {}, h('div.api-ex-title', {}, title), desc ? h('div.tiny.muted', {}, desc) : null, h('div.mt-8', {}, copyField(cmd)));
  const auth = `-H "Authorization: Bearer ${KEY}"`;
  const json = '-H "Content-Type: application/json"';
  return h('details.card.api-help.mt-12', {},
    h('summary', {}, ic('terminal'), h('span.grow', {}, 'So benutzt du die API'), h('span.tiny.muted', {}, 'Beispiele aufklappen')),
    h('div.col.gap-12.mt-12', {},
      h('p.small', {}, 'Mit einem API-Schlüssel können Programme (z. B. ein Discord-Bot oder ein Skript) CraftDock steuern – ohne Anmeldung im Browser. ',
        'Der Schlüssel wird bei jeder Anfrage als Kopfzeile mitgeschickt und erreicht ', h('b', {}, 'nur die Server, die du ihm gibst'), '. Gib ihn nie weiter; wird er nicht mehr gebraucht, lösche ihn oben. Was damit passiert, siehst du live unter ', h('a', { href: '#/api' }, 'API live'), '.'),
      h('div.api-facts', {},
        h('div', {}, h('span.tiny.muted', {}, 'Adresse'), h('code', {}, base)),
        h('div', {}, h('span.tiny.muted', {}, 'Kopfzeile'), h('code', {}, `Authorization: Bearer ${KEY}`)),
        h('div', {}, h('span.tiny.muted', {}, 'Antworten'), h('code', {}, 'JSON – bei Fehlern { "error": "…" } mit HTTP-Status'))),
      h('p.tiny.muted', {}, `Die Server-ID (${SID}) steht in der Adresszeile, wenn du einen Server öffnest (…/#/server/`, h('b', {}, 'ID'), '), oder in der Liste aus dem ersten Beispiel unter „id“.'),
      ex('Alle Server auflisten', 'Name, ID, Zustand, Spieler, TPS …', `curl ${auth} ${base}/servers`),
      ex('Einen Server abfragen', null, `curl ${auth} ${base}/servers/${SID}`),
      ex('Starten, stoppen, neu starten', 'action: start, stop, restart oder kill', `curl -X POST ${auth} ${json} -d "{\\"action\\":\\"start\\"}" ${base}/servers/${SID}/power`),
      ex('Befehl in die Konsole schicken', 'Wie in der Konsole, ohne „/“ davor', `curl -X POST ${auth} ${json} -d "{\\"command\\":\\"say ${t('Hallo')}\\"}" ${base}/servers/${SID}/command`),
      ex('Konsole lesen', 'Die letzten Zeilen; mit ?after=<seq> nur neue', `curl ${auth} ${base}/servers/${SID}/console`),
      ex('Spieler abfragen', null, `curl ${auth} ${base}/servers/${SID}/players`),
      ex('Backup erstellen', 'Fehler (z. B. zu wenig Platz) kommen sofort zurück', `curl -X POST ${auth} ${json} -d "{\\"note\\":\\"${t('per API')}\\"}" ${base}/servers/${SID}/backups`),
      h('p.tiny.muted', {}, 'Die Beispiele funktionieren so in der Eingabeaufforderung (cmd), in PowerShell (dort curl.exe schreiben) und unter Linux/macOS. ',
        'Jede Funktion des Panels läuft über diese API – was im Browser geht, geht auch mit einem Schlüssel für „Alles“ (soweit dein Konto es darf).')));
}

function uaName(ua = '') {
  const b = /Edg\//.test(ua) ? 'Edge' : /Chrome\//.test(ua) ? 'Chrome' : /Firefox\//.test(ua) ? 'Firefox' : /Safari\//.test(ua) ? 'Safari' : 'Browser';
  const o = /Windows/.test(ua) ? 'Windows' : /Mac OS/.test(ua) ? 'macOS' : /Android/.test(ua) ? 'Android' : /iPhone|iPad/.test(ua) ? 'iOS' : /Linux/.test(ua) ? 'Linux' : '';
  return `${b}${o ? ' · ' + o : ''}`;
}
