// Aktivität der Benutzer (1.10.0): wer war wann aktiv, was wurde am meisten genutzt. Grundlage ist das Aktivitätsprotokoll.
// Der Server schickt nur kompakte Zeilen [Zeit, Benutzer, Bereich, Server]; gezählt wird hier – in der Zeitzone des Betrachters,
// und Zeitraum/Benutzer lassen sich ohne neue Abfrage weich umschalten. Namen sind immer reine Textknoten (nie übersetzen).
import { api } from '../api.js';
import { S } from '../state.js';
import { h, ic, mount, avatar, ago, segmented, select, countTo, num } from '../ui.js';
import { t, locale } from '../i18n.js';

// Reihenfolge = src/web/routes-panel.js (ACTIVITY_AREAS)
const AREAS = [
  ['Anmeldungen', 'door'], ['Server steuern', 'power'], ['Konsole', 'terminal'], ['Dateien', 'folder'], ['Add-ons', 'puzzle'],
  ['Spieler', 'users'], ['Backups & Welten', 'backup'], ['Einstellungen & Verwaltung', 'gear'],
];
const LOGIN = 0;
const DAY = 864e5;
const text = (s) => document.createTextNode(String(s));
const actions = (n) => (n === 1 ? t('1 Aktion') : t(`${num(n)} Aktionen`));
const dayStart = (ts) => { const d = new Date(ts); d.setHours(0, 0, 0, 0); return d.getTime(); };
// Tage per Kalender statt per 24 Stunden: an Zeitumstellungen hat ein Tag 23 oder 25 Stunden
const daysBack = (n) => { const d = new Date(); d.setHours(0, 0, 0, 0); d.setDate(d.getDate() - n); return d.getTime(); };
const niceMax = (v) => { if (v <= 4) return 4; const p = 10 ** Math.floor(Math.log10(v)); return [1, 2, 4, 6, 8, 10].map((x) => x * p).find((x) => x >= v); };

export async function userActivity(users) {
  let data = await api.get('/panel/users/activity');
  let days = 30, who = '';
  const el = h('section.ua');
  const tip = h('div.chart-tip.ua-tip', { style: { opacity: 0 } });
  // Ein Hinweis für alle Diagramme, funktioniert mit Maus und Finger
  function hover(box, pickCell, content) {
    let on = null;
    const hide = () => { if (on) on.classList.remove('hot'); on = null; tip.style.opacity = 0; };
    const show = (e) => {
      const c = pickCell(e);
      if (!c) return hide();
      if (c !== on) { if (on) on.classList.remove('hot'); on = c; c.classList.add('hot'); mount(tip, content(c)); }
      const r = el.getBoundingClientRect(), b = c.getBoundingClientRect();
      const x = b.left + b.width / 2 - r.left - tip.offsetWidth / 2;
      tip.style.left = Math.max(0, Math.min(r.width - tip.offsetWidth, x)) + 'px';
      tip.style.top = b.top - r.top - tip.offsetHeight - 8 + 'px';
      tip.style.opacity = 1;
    };
    box.addEventListener('pointermove', show);
    box.addEventListener('pointerdown', show);
    box.addEventListener('pointerleave', hide);
    box.addEventListener('pointercancel', hide);
  }
  const tipBody = (head, value) => [h('div.tt-time', {}, text(head)), h('b', {}, text(value))];

  // ---------- Kopf ----------
  const userSel = select([], '', (v) => { who = v; draw(); });
  userSel.classList.add('ua-user');
  userSel.setAttribute('aria-label', t('Benutzer'));
  const fillUsers = () => {
    mount(userSel, h('option', { value: '' }, 'Alle Benutzer'), users.map((u) => h('option', { value: u.username }, text(u.displayName))));
    if (!users.some((u) => u.username === who)) who = '';
    userSel.value = who;
  };
  const range = segmented([{ value: 7, label: '7 Tage' }, { value: 30, label: '30 Tage' }, { value: 90, label: '90 Tage' }], days, (v) => { days = Number(v); draw(); });

  // ---------- Kennzahlen ----------
  const tile = (icon) => {
    const label = h('span'), value = h('div.stat-value', {}, '–'), sub = h('div.stat-sub');
    return { el: h('div.card.ua-tile', {}, h('div.stat-label', {}, ic(icon), label), value, sub), label, value, sub };
  };
  const T = { total: tile('activity'), active: tile('users'), logins: tile('door'), top: tile('sparkles') };
  T.top.value.classList.add('ua-word');

  // ---------- Diagramme ----------
  const bars = h('div.ua-bars'), yAxis = h('div.ua-y'), xAxis = h('div.ua-x');
  const areaBox = h('div.ua-list'), sideBox = h('div.ua-list');
  const sideTitle = h('h3.grow'), sideIcon = h('div.card-title-icon', { style: { background: 'var(--gray)' } });
  const heat = h('div.ua-heat');
  const note = h('div.small.muted.ua-note');
  const card = (icon, title, body, cls = '') => h('div.card.ua-card' + cls, {}, h('div.card-head', {}, h('div.card-title-icon', { style: { background: 'var(--gray)' } }, ic(icon)), h('h3.grow', {}, title)), body);
  el.append(
    h('div.ua-head', {}, h('h2.grow', {}, 'Aktivität'), userSel, range),
    h('div.grid.c4', {}, T.total.el, T.active.el, T.logins.el, T.top.el),
    h('div.grid.c3.mt-16', {},
      card('activity', 'Aktionen pro Tag', h('div.ua-chart', {}, yAxis, h('div.ua-plot', {}, bars, xAxis)), '.span-2'),
      card('sparkles', 'Am meisten genutzt', areaBox)),
    h('div.grid.c3.mt-16', {},
      card('clock', 'Beliebte Zeiten', heat, '.span-2'),
      h('div.card', {}, h('div.card-head', {}, sideIcon, sideTitle), sideBox)),
    note, tip);

  // Heatmap: Wochentag × Stunde, Montag zuerst
  const cells = [];
  const wd = (i) => new Date(2024, 0, 1 + i).toLocaleDateString(locale(), { weekday: 'short' }); // 1.1.2024 war ein Montag
  for (let d = 0; d < 7; d++) {
    heat.append(h('span.ua-wd', {}, text(wd(d))));
    for (let x = 0; x < 24; x++) {
      const c = h('i', { style: { transitionDelay: (d + x) * 12 + 'ms' } });
      c.info = { d, x, n: 0 };
      cells.push(c); heat.append(c);
    }
  }
  heat.append(h('span'), ...[0, 6, 12, 18].map((x) => h('span.ua-hr', {}, text(String(x).padStart(2, '0') + ':00'))));
  hover(heat, (e) => { const c = document.elementFromPoint(e.clientX, e.clientY); return c && c.info ? c : null; },
    (c) => tipBody(`${wd(c.info.d)}, ${String(c.info.x).padStart(2, '0')}:00–${String((c.info.x + 1) % 24).padStart(2, '0')}:00`, actions(c.info.n)));
  hover(bars, (e) => { const r = bars.getBoundingClientRect(); return bars.children[Math.max(0, Math.min(bars.children.length - 1, Math.floor(((e.clientX - r.left) / r.width) * bars.children.length)))]; },
    (c) => tipBody(new Date(c.info.t).toLocaleDateString(locale(), { weekday: 'short', day: 'numeric', month: 'long' }), actions(c.info.n)));

  // Balkenliste: Zeilen bleiben erhalten, damit Balken und Zahlen beim Umschalten weich wandern
  function barList(box, rows, emptyText) {
    const old = new Map([...box.children].filter((r) => r.dataset.k).map((r) => [r.dataset.k, r]));
    const max = Math.max(1, ...rows.map((r) => r.n));
    if (!rows.length) return mount(box, h('div.small.muted', {}, emptyText));
    mount(box, rows.map((r) => {
      let row = old.get(r.k);
      if (!row) {
        row = h(r.onclick ? 'button.ua-row' : 'div.ua-row', { type: r.onclick ? 'button' : null }, r.icon, h('div.ua-main', {}, h('div.ua-line', {}, h('span.ellipsis', {}, r.label), h('b.tnum', {}, '0')), h('div.meter', {}, h('i', { style: { width: '0%' } }))));
        row.dataset.k = r.k;
      }
      row.onclick = r.onclick || null;
      row.next = () => { countTo(row.querySelector('b'), r.n); row.querySelector('.meter > i').style.width = (r.n / max) * 100 + '%'; };
      return row;
    }));
  }
  const play = (box) => [...box.children].forEach((r) => r.next && r.next());

  // Jede Reihe fährt erst los, wenn sie zu sehen ist – sonst wäre die Animation beim Herunterscrollen schon vorbei
  const parts = [{ el: T.total.el }, { el: bars }, { el: heat }];
  const io = new IntersectionObserver((es) => es.forEach((e) => {
    if (!e.isIntersecting) return;
    const p = parts.find((x) => x.el === e.target);
    io.unobserve(e.target); p.shown = true; if (p.run) p.run();
  }), { threshold: 0.6 });
  const start = (p, run) => {
    p.run = run;
    if (p.shown) requestAnimationFrame(() => requestAnimationFrame(() => p.run === run && run()));
  };

  function draw() {
    const from = daysBack(days - 1);
    const rows = data.rows.filter((r) => r[0] >= from && (!who || data.users[r[1]] === who));
    const acts = rows.filter((r) => r[2] !== LOGIN);
    // je Tag
    const list = Array.from({ length: days }, (_, i) => ({ t: daysBack(days - 1 - i), n: 0 }));
    const at = new Map(list.map((d) => [d.t, d]));
    const hours = new Array(168).fill(0);
    for (const [ts] of acts) {
      const d = at.get(dayStart(ts)); if (d) d.n++;
      const x = new Date(ts); hours[((x.getDay() + 6) % 7) * 24 + x.getHours()]++;
    }
    const max = niceMax(Math.max(...list.map((d) => d.n)));
    if (bars.children.length !== days) mount(bars, list.map((_, i) => h('div.ua-bar', {}, h('i', { style: { height: '0%', transitionDelay: (i / days) * 420 + 'ms' } }))));
    bars.className = 'ua-bars d' + days;
    bars.setAttribute('role', 'img');
    bars.setAttribute('aria-label', `${t('Aktionen pro Tag')}: ${actions(acts.length)}`);
    mount(yAxis, [max, max / 2, 0].map((v) => h('span', {}, text(num(v)))));
    const ticks = days === 7 ? [0, 1, 2, 3, 4, 5, 6] : [0, Math.round((days - 1) / 3), Math.round(((days - 1) * 2) / 3), days - 1];
    mount(xAxis, ticks.map((i) => h('span', { style: { left: ((i + 0.5) / days) * 100 + '%' }, class: days > 7 && !i ? 'first' : days > 7 && i === days - 1 ? 'last' : '' },
      text(new Date(list[i].t).toLocaleDateString(locale(), days === 7 ? { weekday: 'short' } : { day: 'numeric', month: 'short' })))));
    // Bereiche
    const per = AREAS.map(() => 0);
    for (const r of acts) per[r[2]]++;
    const areas = AREAS.map(([label, icon], k) => ({ k: 'a' + k, label, icon: h('span.ua-ico', {}, ic(icon)), n: per[k] })).filter((a) => a.n).sort((a, b) => b.n - a.n);
    barList(areaBox, areas, 'In diesem Zeitraum ist noch nichts passiert.');
    // Vergleich der Benutzer bzw. Server des gewählten Benutzers
    if (who) {
      const c = new Map();
      for (const r of acts) if (r[3] && S.servers.has(r[3])) c.set(r[3], (c.get(r[3]) || 0) + 1);
      mount(sideTitle, t('Meistgenutzte Server')); mount(sideIcon, ic('server'));
      barList(sideBox, [...c].sort((a, b) => b[1] - a[1]).slice(0, 7).map(([id, n]) => ({ k: 's' + id, label: text(S.servers.get(id).name), icon: h('span.ua-ico', {}, ic('server')), n })), 'In diesem Zeitraum ist noch nichts passiert.');
    } else {
      const c = new Map();
      for (const r of acts) c.set(data.users[r[1]], (c.get(data.users[r[1]]) || 0) + 1);
      mount(sideTitle, t('Aktivste Benutzer')); mount(sideIcon, ic('crown'));
      barList(sideBox, users.filter((u) => c.has(u.username)).map((u) => ({ k: 'u' + u.id, label: text(u.displayName), icon: avatar(u), n: c.get(u.username), onclick: () => pick(u.username) })).sort((a, b) => b.n - a.n).slice(0, 7), 'In diesem Zeitraum ist noch nichts passiert.');
    }
    // Kennzahlen
    mount(T.total.label, t('Aktionen')); mount(T.logins.label, t('Anmeldungen')); mount(T.top.label, t('Am meisten genutzt'));
    const kept = Math.max(1, Math.min(days, Math.round((dayStart(Date.now()) - dayStart(data.since)) / 864e5) + 1)); // nur Tage, für die es Daten gibt
    mount(T.total.sub, t(`Ø ${(acts.length / kept).toLocaleString(locale(), { maximumFractionDigits: 1 })} pro Tag`));
    const activeDays = list.filter((d) => d.n).length;
    const activeUsers = new Set(rows.map((r) => r[1])).size;
    mount(T.active.label, t(who ? 'Aktive Tage' : 'Aktive Benutzer'));
    mount(T.active.sub, who ? t(`von ${days} Tagen`) : t(`von insgesamt ${users.length}`));
    const last = rows.filter((r) => r[2] === LOGIN).reduce((m, r) => Math.max(m, r[0]), 0);
    mount(T.logins.sub, last ? t(`zuletzt ${ago(last)}`) : t('keine im Zeitraum'));
    mount(T.top.value, areas.length ? t(areas[0].label) : '–');
    mount(T.top.sub, areas.length ? t(`${Math.round((areas[0].n / acts.length) * 100)} % der Aktionen`) : '');
    // Reicht das Protokoll nicht so weit zurück, steht das dabei – leere Tage wären sonst irreführend
    mount(note, data.since > from ? t(`Aufgezeichnet seit ${new Date(data.since).toLocaleDateString(locale(), { day: 'numeric', month: 'long', year: 'numeric' })} – davor liegen keine Daten vor.`) : '');

    start(parts[0], () => {
      countTo(T.total.value, acts.length); countTo(T.active.value, who ? activeDays : activeUsers); countTo(T.logins.value, rows.length - acts.length);
    });
    start(parts[1], () => {
      list.forEach((d, i) => { const b = bars.children[i]; b.info = d; b.firstChild.style.height = d.n ? Math.max(2.5, (d.n / max) * 100) + '%' : '0%'; });
      play(areaBox);
    });
    start(parts[2], () => {
      const hm = Math.max(1, ...hours);
      cells.forEach((c, i) => { c.info.n = hours[i]; c.style.setProperty('--v', hours[i] ? Math.round(22 + (hours[i] / hm) * 78) + '%' : '0%'); });
      play(sideBox);
    });
  }
  function pick(username) { who = username; userSel.value = who; draw(); }
  fillUsers(); draw();
  parts.forEach((p) => io.observe(p.el));

  return {
    el,
    show(username) { pick(username); el.scrollIntoView({ behavior: 'smooth', block: 'start' }); },
    async refresh(list) { users = list; data = await api.get('/panel/users/activity'); fillUsers(); draw(); },
    destroy() { io.disconnect(); },
  };
}
