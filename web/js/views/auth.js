import { api } from '../api.js';
import { h, ic, mount, toast, toastError, bytes, busy, successCheck, progress, spinner, select } from '../ui.js';
import { LANGS, getLang, setLang, t } from '../i18n.js';
import { startApp, ACCENTS, applyPrefs, getPrefs } from '../app.js';
import { logoMark } from '../brand.js';
import { zoneCard } from '../timezone.js';
import { deviceZone } from '../zone.js';

function bg() {
  return h('div.auth-bg', {},
    h('div.blob', { style: { width: '520px', height: '520px', left: '-120px', top: '-160px', background: 'var(--accent)' } }),
    h('div.blob', { style: { width: '460px', height: '460px', right: '-140px', bottom: '-120px', background: 'var(--purple)', animationDelay: '-6s' } }),
    h('div.blob', { style: { width: '300px', height: '300px', left: '45%', top: '55%', background: 'var(--teal)', opacity: 0.3, animationDelay: '-11s' } }));
}
function logo() { return logoMark(56, { dock: true, cls: 'auth-logo' }); }
function pwStrength(pw) {
  let s = 0;
  if (pw.length >= 8) s++; if (pw.length >= 12) s++;
  if (/[A-Z]/.test(pw) && /[a-z]/.test(pw)) s++;
  if (/\d/.test(pw)) s++; if (/[^\w]/.test(pw)) s++;
  return Math.min(4, s);
}
function strengthMeter(input) {
  const bar = h('i', { style: { width: '0%' } });
  const label = h('span.tiny.muted');
  const el = h('div.col.gap-4', {}, h('div.meter', {}, bar), label);
  input.addEventListener('input', () => {
    const s = pwStrength(input.value);
    bar.style.width = (input.value ? (s + 1) * 20 : 0) + '%';
    bar.style.background = ['var(--red)', 'var(--red)', 'var(--orange)', 'var(--yellow)', 'var(--green)'][s];
    label.textContent = input.value ? t(['Sehr schwach', 'Schwach', 'Okay', 'Gut', 'Stark'][s]) + (input.value.length < 8 ? ' – ' + t('mindestens 8 Zeichen') : '') : '';
  });
  return el;
}

// ---------- Login ----------
export function login(root) {
  const user = h('input.input.lg', { placeholder: 'Benutzername', autocomplete: 'username', autofocus: true });
  const pass = h('input.input.lg', { type: 'password', placeholder: 'Passwort', autocomplete: 'current-password' });
  const totp = h('input.input.lg.mono', { placeholder: '6-stelliger Code', inputmode: 'numeric', autocomplete: 'one-time-code', style: { textAlign: 'center', letterSpacing: '0.3em' } });
  const totpBox = h('div.field.hidden', {}, h('label', {}, 'Zwei-Faktor-Code'), totp, h('div.hint', {}, 'Aus deiner Authenticator-App – oder ein Wiederherstellungscode.'));
  const err = h('div.small.hidden', { style: { color: 'var(--red)', textAlign: 'center' } });
  const btn = h('button.btn.primary.lg.block', { type: 'submit' }, 'Anmelden');
  const form = h('form.col.gap-12', {
    onsubmit: (e) => {
      e.preventDefault();
      busy(btn, async () => {
        err.classList.add('hidden');
        try {
          const r = await api.post('/auth/login', { username: user.value.trim(), password: pass.value, totp: totp.value || undefined });
          if (r.needTotp) { totpBox.classList.remove('hidden'); totp.focus(); return; }
          await startApp(r.user);
        } catch (e2) {
          err.textContent = e2.message; err.classList.remove('hidden');
          form.animate([{ transform: 'translateX(0)' }, { transform: 'translateX(-8px)' }, { transform: 'translateX(8px)' }, { transform: 'translateX(-4px)' }, { transform: 'translateX(0)' }], { duration: 350 });
        }
      });
    },
  }, user, pass, totpBox, err, btn);
  mount(root, bg(), h('div.auth-screen', {}, h('div.auth-card', {},
    logo(), h('h1', {}, document.title || 'CraftDock'), h('p.lead', {}, 'Melde dich an, um deine Server zu verwalten.'), form,
    h('p.tiny.faint.center.mt-16', {}, 'Passwort vergessen? Auf dem Server: ', h('code', {}, 'sudo craftdock reset-password <name>')))));
}

// ---------- Einladung ----------
export async function invite(root, token) {
  let info;
  try { info = await api.get('/auth/invite/' + encodeURIComponent(token)); }
  catch (e) {
    mount(root, bg(), h('div.auth-screen', {}, h('div.auth-card', {}, logo(), h('h1', {}, 'Einladung ungültig'), h('p.lead', {}, e.message), h('a.btn.primary.lg.block', { href: '#/' }, 'Zur Anmeldung'))));
    return;
  }
  const user = h('input.input.lg', { placeholder: 'Benutzername wählen', autocomplete: 'username', autofocus: true });
  const pass = h('input.input.lg', { type: 'password', placeholder: 'Passwort wählen', autocomplete: 'new-password' });
  const btn = h('button.btn.primary.lg.block', { type: 'submit' }, 'Konto erstellen');
  mount(root, bg(), h('div.auth-screen', {}, h('div.auth-card', {},
    logo(), h('h1', {}, `Willkommen bei ${info.panelName}`),
    h('p.lead', {}, `${info.invitedBy} hat dich eingeladen${info.role === 'admin' ? ' – als Administrator' : ''}.`),
    info.servers.length ? h('div.banner', {}, ic('server'), h('div', {}, h('div.b-title', {}, 'Zugriff auf'), h('div.b-text', {}, info.servers.join(', ')))) : null,
    info.note ? h('p.small.muted.center', { style: { marginBottom: '14px' } }, '„' + info.note + '"') : null,
    h('form.col.gap-12', {
      onsubmit: (e) => {
        e.preventDefault();
        busy(btn, async () => {
          try {
            const r = await api.post('/auth/invite/' + encodeURIComponent(token), { username: user.value.trim(), password: pass.value });
            location.hash = '/';
            await startApp(r.user);
          } catch (e2) { toastError(e2); }
        });
      },
    }, user, pass, strengthMeter(pass), btn))));
}

// ---------- Ersteinrichtung ----------
export async function setup(root, status = {}) {
  // Einrichtungscode (nur nach Installation auf einem Server) kommt aus dem Link #/setup/<code>
  const codeFromUrl = (location.hash.match(/^#\/setup\/([\w-]+)/) || [])[1] || '';
  const st = { step: 0, panelName: 'CraftDock', username: '', password: '', profile: null, rec: null, prefs: getPrefs(), tz: deviceZone(), code: codeFromUrl, needsCode: !!status.setupNeedsCode };
  const card = h('div.auth-card.wide');
  mount(root, bg(), h('div.auth-screen', {}, card));
  api.get('/setup/recommend').then((r) => { st.rec = r; st.profile = st.profile || r.profile; if (st.step === 3) render(); }).catch(() => {});
  const STEPS = 6;
  const dots = () => h('div.wizard-steps', {}, Array.from({ length: STEPS }, (_, i) => h('div.ws' + (i <= st.step ? '.on' : ''))));
  const next = () => { st.step++; render(); };
  const back = () => { st.step--; render(); };

  function render() {
    const views = [welcome, account, place, storage, look, finish];
    mount(card, dots(), h('div.fade-in', {}, views[st.step]()));
  }

  // Sprache wählen (1.7.0) – der Assistent startet englisch, die Wahl wird Panel-Standard
  const langPick = () => h('div.row', { style: { justifyContent: 'flex-end', gap: '8px' } }, ic('globe'),
    select(LANGS, getLang(), async (v) => { try { localStorage.setItem('cd-lang', v); } catch {} await setLang(v); render(); }, 'sm'));
  function welcome() {
    return h('div.col.gap-16', {},
      langPick(),
      logo(), h('h1', {}, 'Willkommen bei CraftDock'),
      h('p.lead', { style: { margin: 0 } }, 'Dein eigenes Minecraft-Hosting-Panel. In wenigen Schritten eingerichtet – danach fragt dich das System nie wieder.'),
      h('div.grid.c2.mt-8', {},
        h('div.choice.on', { onclick: next }, h('div.ch-title', {}, ic('sparkles'), 'Neu einrichten'), h('div.ch-desc', {}, 'Admin-Konto anlegen und mit einem frischen System starten.')),
        h('div.choice', { onclick: restore }, h('div.ch-title', {}, ic('upload'), 'Aus Backup wiederherstellen'), h('div.ch-desc', {}, 'Ein exportiertes CraftDock-System (.tar.gz) mit allen Servern und Benutzern einspielen.'))),
      h('button.btn.primary.lg.block', { onclick: next }, 'Los geht\'s', ic('chevronRight')));
  }

  function restore() {
    const fileIn = h('input', { type: 'file', accept: '.gz,.tgz,.tar.gz', style: { display: 'none' } });
    fileIn.onchange = async () => {
      const f = fileIn.files[0];
      if (!f) return;
      const bar = progress(0);
      const label = h('div.small.muted', {}, 'Lade hoch …');
      mount(card, h('div.col.gap-16', {}, logo(), h('h1', {}, 'System wird wiederhergestellt'), label, bar));
      try {
        await api.upload('/setup/import', f, (p) => { bar.set(p * 100); label.textContent = t(`Lade hoch … ${Math.round(p * 100)}%`); }, { 'X-Setup-Code': st.code });
        bar.set(null);
        label.textContent = t('Panel startet mit den importierten Daten neu …');
        await waitForRestart();
        location.reload();
      } catch (e) { toastError(e); render(); }
    };
    document.body.append(fileIn);
    fileIn.click();
  }

  function account() {
    const user = h('input.input.lg', { value: st.username, placeholder: 'admin', autocomplete: 'username', autofocus: true });
    const pass = h('input.input.lg', { type: 'password', value: st.password, autocomplete: 'new-password' });
    const pass2 = h('input.input.lg', { type: 'password', value: st.password, autocomplete: 'new-password' });
    const codeIn = h('input.input.lg.mono', { value: st.code, placeholder: 'Code aus dem Installationslink', autocomplete: 'off' });
    const go = () => {
      if (st.needsCode && !codeFromUrl) { st.code = codeIn.value.trim(); if (!st.code) return toast('Einrichtungscode fehlt', 'Steht im Link nach der Installation', 'warn'); }
      if (!/^[a-zA-Z0-9_.-]{3,24}$/.test(user.value)) return toast('Benutzername ungültig', '3–24 Zeichen, nur Buchstaben, Zahlen, _ . -', 'warn');
      if (pass.value.length < 8) return toast('Passwort zu kurz', 'Mindestens 8 Zeichen', 'warn');
      if (pass.value !== pass2.value) return toast('Passwörter stimmen nicht überein', '', 'warn');
      Object.assign(st, { username: user.value.trim(), password: pass.value });
      next();
    };
    return h('div.col.gap-16', {},
      h('div', {}, h('h2', {}, 'Administrator-Konto'), h('p.muted.mt-8', {}, 'Mit diesem Konto verwaltest du alles. Weitere Personen lädst du später per Link ein.')),
      h('div.form-grid', {},
        st.needsCode && !codeFromUrl ? h('div.field.full', {}, h('label', {}, 'Einrichtungscode'), codeIn, h('div.hint', {}, 'Steht im Link, den du nach der Installation bekommen hast (…/#/setup/CODE) bzw. in der Ausgabe von install.sh.')) : null,
        h('div.field.full', {}, h('label', {}, 'Benutzername'), user),
        h('div.field', {}, h('label', {}, 'Passwort'), pass, strengthMeter(pass)),
        h('div.field', {}, h('label', {}, 'Passwort wiederholen'), pass2)),
      h('div.row', {}, h('button.btn.lg', { onclick: back }, 'Zurück'), h('span.spacer'), h('button.btn.primary.lg', { onclick: go }, 'Weiter', ic('chevronRight'))));
  }

  // Wohnort statt Zeitzone (1.12.0): vom Gerät erkannt, meistens reicht „Weiter“
  function place() {
    return h('div.col.gap-16', {},
      h('div', {}, h('h2', {}, 'Wo wohnst du?'), h('p.muted.mt-8', {}, 'Danach richten sich Zeitpläne, Backups und die Logs deiner Server. Sommer- und Winterzeit stellen sich von selbst um.')),
      zoneCard({ tz: st.tz, onPick: (tz) => { st.tz = tz; render(); } }),
      h('p.small.muted', {}, st.tz === deviceZone() ? h('span', {}, 'Von deinem Gerät erkannt. ') : null, h('span', {}, 'Lässt sich später unter Einstellungen → Allgemein ändern.')),
      h('div.row', {}, h('button.btn.lg', { onclick: back }, 'Zurück'), h('span.spacer'), h('button.btn.primary.lg', { onclick: next }, 'Weiter', ic('chevronRight'))));
  }

  function storage() {
    const r = st.rec;
    if (!r) return h('div.col.gap-16', { style: { alignItems: 'center', padding: '40px' } }, spinner('lg'), h('div.muted', {}, 'Festplatte wird analysiert …'));
    const used = r.disk.total - r.disk.free;
    const cards = Object.entries(r.profiles).map(([id, p]) => h('div.choice' + (st.profile === id ? '.on' : ''), { onclick: () => { st.profile = id; render(); } },
      h('div.ch-check', {}, ic('check')),
      h('div.ch-title', {}, p.label, id === r.profile ? h('span.badge.green', {}, 'Empfohlen') : null),
      h('div.ch-desc', {}, p.hint),
      h('div.tiny.muted', { style: { lineHeight: 1.6 } },
        `Backups max. ${id === r.profile ? r.settings.backupBudgetGB : p.backupBudgetGB} GB`, h('br'),
        `Letzte ${p.keepLast} + ${p.daily} tägl. + ${p.weekly} wöch.${p.monthly ? ' + ' + p.monthly + ' monatl.' : ''}`, h('br'),
        `Logs ${p.logDays} Tage · Papierkorb ${p.trashDays} Tage`)));
    return h('div.col.gap-16', {},
      h('div', {}, h('h2', {}, 'Speicher optimal nutzen'), h('p.muted.mt-8', {}, 'CraftDock hat deine Festplatte erkannt und ein passendes Profil gewählt. Backups werden automatisch ausgedünnt (wie Time Machine), damit die Platte nie vollläuft. Bei jedem Start wird neu gemessen und bei Bedarf umgeplant.')),
      h('div.card.flat', {}, h('div.row', {}, ic('disk'), h('b.grow', {}, `${bytes(r.disk.total)} Festplatte`), h('span.muted', {}, `${bytes(r.disk.free)} frei`)),
        h('div.meter.mt-8', {}, h('i', { style: { width: (used / r.disk.total) * 100 + '%', background: used / r.disk.total > 0.85 ? 'var(--orange)' : 'var(--accent)' } }))),
      h('div.grid.c3', {}, cards),
      h('p.tiny.faint', {}, 'Alles lässt sich später unter Einstellungen → Speicher feinjustieren.'),
      h('div.row', {}, h('button.btn.lg', { onclick: back }, 'Zurück'), h('span.spacer'), h('button.btn.primary.lg', { onclick: next }, 'Weiter', ic('chevronRight'))));
  }

  function look() {
    const set = (patch) => { st.prefs = { ...st.prefs, ...patch }; applyPrefs(st.prefs, false); render(); };
    const themes = [['auto', 'Automatisch', 'linear-gradient(135deg,#f5f5f7 50%,#1c1c1e 50%)'], ['light', 'Hell', '#f5f5f7'], ['dark', 'Dunkel', '#1c1c1e']];
    return h('div.col.gap-16', {},
      h('div', {}, h('h2', {}, 'Darstellung'), h('p.muted.mt-8', {}, 'Wähle dein Design – jederzeit änderbar.')),
      h('div.theme-picks', {}, themes.map(([id, label, bgc]) => h('div.theme-pick' + ((st.prefs.theme || 'auto') === id ? '.on' : ''), { onclick: () => set({ theme: id }) }, h('div.tp-img', { style: { background: bgc } }), label))),
      h('div.field', {}, h('label', {}, 'Akzentfarbe'), h('div.accent-dots', {}, ACCENTS.map((a) => h('button' + ((st.prefs.accent || ACCENTS[0].c) === a.c ? '.on' : ''), { title: a.name, style: { background: a.c }, onclick: () => set({ accent: a.c }) })))),
      h('div.row.mt-8', {}, h('button.btn.lg', { onclick: back }, 'Zurück'), h('span.spacer'), h('button.btn.primary.lg', { onclick: create }, 'Einrichtung abschließen', ic('check'))));
  }

  let created = null;
  async function create() {
    mount(card, dots(), h('div.col.gap-16', { style: { alignItems: 'center', padding: '40px' } }, spinner('lg'), h('div.muted', {}, 'Panel wird eingerichtet …')));
    try {
      const r = await api.post('/auth/setup', { lang: getLang(), timezone: st.tz, setupCode: st.code, username: st.username, password: st.password, panelName: st.panelName, storage: st.profile ? { profile: st.profile, ...(st.profile === st.rec?.profile ? { backupBudgetGB: st.rec.settings.backupBudgetGB } : {}) } : undefined });
      created = r.user;
      applyPrefs(st.prefs, false);
      try { localStorage.setItem('cd-prefs', JSON.stringify(st.prefs)); } catch {}
      await api.patch('/auth/me', { prefs: { theme: st.prefs.theme, accent: st.prefs.accent } }).catch(() => {});
      next();
    } catch (e) { toastError(e); st.step = 1; render(); }
  }

  function finish() {
    return h('div.col.gap-12', { style: { alignItems: 'center', textAlign: 'center', padding: '10px 0' } },
      successCheck(),
      h('h1', {}, 'Alles bereit!'),
      h('p.lead', { style: { margin: 0 } }, `${st.panelName} ist eingerichtet. Erstelle jetzt deinen ersten Minecraft-Server.`),
      h('button.btn.primary.lg.mt-16', { style: { minWidth: '220px' }, onclick: async () => { document.title = st.panelName; await startApp(created); } }, 'Zum Panel', ic('chevronRight')));
  }
  render();
}

export async function waitForRestart(maxMs = 120000) {
  const t0 = Date.now();
  await new Promise((r) => setTimeout(r, 2500));
  while (Date.now() - t0 < maxMs) {
    try { await api.get('/auth/status'); return true; } catch {}
    await new Promise((r) => setTimeout(r, 1500));
  }
  return false;
}
