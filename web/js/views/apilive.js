// API live (1.11.0): links die API-Schlüssel, rechts die Server, die sie steuern dürfen. Tut ein Programm etwas,
// läuft ein Licht über die Leitung zum Server und dort steht, was passiert ist. Nur zum Zuschauen.
// Reine Abfragen (Status holen) laufen als schwacher Puls, damit echte Aktionen auffallen; Fehler sind rot.
import { api, live } from '../api.js';
import { S } from '../state.js';
import { h, ic, mount, ago, dateTime, empty, toastError, debounce, num } from '../ui.js';
import { t } from '../i18n.js';
import { LABELS } from './activity.js';
import { serverIcon } from './common.js';
import { editKey, scopeText } from './apikeys.js';

const NS = 'http://www.w3.org/2000/svg';
const raw = (s) => document.createTextNode(s);
const STATE = { online: 'var(--green)', starting: 'var(--orange)', stopping: 'var(--orange)', installing: 'var(--blue)', crashed: 'var(--red)' };
const READ = {
  'api.list': 'Serverliste abgefragt', 'api.status': 'Status abgefragt', 'api.console': 'Konsole gelesen', 'api.players': 'Spieler abgefragt', 'api.files': 'Dateien gelesen',
  'api.backups': 'Backups abgefragt', 'api.stats': 'Statistik abgefragt', 'api.addons': 'Add-ons abgefragt', 'api.logs': 'Logs gelesen', 'api.read': 'Abfrage', 'api.write': 'Änderung', 'api.importing': 'Import gestartet',
};
// Ging etwas schief, ist „Gestartet“ falsch – dann steht da, was versucht wurde
const TRIED = {
  'server.start': 'Starten', 'server.stop': 'Stoppen', 'server.restart': 'Neu starten', 'server.kill': 'Hart beenden', 'server.command': 'Befehl', 'server.create': 'Server erstellen', 'server.import': 'Server importieren', 'server.delete': 'Server löschen',
  'server.clone': 'Server duplizieren', 'server.settings': 'Einstellungen ändern', 'server.properties': 'server.properties ändern', 'backup.create': 'Backup erstellen', 'backup.restore': 'Backup wiederherstellen',
  'addons.install': 'Add-on installieren', 'addons.update': 'Add-on aktualisieren', 'addons.remove': 'Add-on entfernen', 'files.write': 'Dateien ändern',
  'api.list': 'Serverliste', 'api.status': 'Status', 'api.console': 'Konsole', 'api.players': 'Spieler', 'api.files': 'Dateien', 'api.backups': 'Backups', 'api.stats': 'Statistik', 'api.addons': 'Add-ons', 'api.logs': 'Logs',
};
const ON_CARD = { 'server.create': ['Erstellt', 'Erstellen'], 'server.delete': ['Gelöscht', 'Löschen'], 'server.import': ['Importiert', 'Importieren'], 'server.clone': ['Dupliziert', 'Duplizieren'] };
const label = (act) => t(READ[act] || (LABELS[act] || ['Änderung'])[0]);
const icon = (act) => (LABELS[act] || [0, act === 'api.importing' ? 'upload' : READ[act] && act !== 'api.write' ? 'eye' : 'activity'])[1];
const MAX_RUNS = 24; // so viele Lichter gleichzeitig, mehr sieht ohnehin niemand

export default async function apiLive(ctx) {
  ctx.toolbar(h('h1', {}, 'API live'), h('button.btn.sm', { title: 'Neuer Schlüssel', onclick: () => editKey(null, reload) }, ic('plus'), h('span.btn-label', {}, 'Neuer Schlüssel')));
  const calm = matchMedia('(prefers-reduced-motion: reduce)');
  let data = await api.get('/panel/api-live');
  let recent = data.recent;       // Aktionen, alt -> neu
  let sel = null;                 // { kind: 'key'|'srv', id }
  let runs = 0, lastEv = 0, gone = false;
  const keyEls = new Map(), srvEls = new Map(), wires = new Map(); // Leitung: "Schlüssel>Server"

  const svg = document.createElementNS(NS, 'svg');
  svg.setAttribute('class', 'al-wires'); svg.setAttribute('aria-hidden', 'true');
  const colK = h('div.al-col'), colS = h('div.al-col');
  const board = h('div.al-board', {}, svg, h('div.al-side', {}, h('div.al-cap', {}, 'API-Schlüssel'), colK), h('div.al-side', {}, h('div.al-cap', {}, 'Verbundene Server'), colS));
  const side = h('div.card.pad-0.al-log');
  const page = h('div.page.al', {}, h('div.page-head', {}, h('div.title', {}, h('h1', {}, 'API live'), h('p', {}, 'Sieh zu, was Programme gerade über deine API-Schlüssel machen.')),
    h('div.al-legend.small.muted', {}, h('span', {}, h('i.act'), 'Aktion'), h('span', {}, h('i.read'), 'Abfrage'), h('span', {}, h('i.err'), 'Fehler'))));
  const main = h('div.al-grid', {}, h('div.card.al-canvas', { onclick: (e) => { if (!e.target.closest('.al-node')) pick(null); } }, board), side);
  ctx.content.append(page);

  const srvName = (sid) => { const s = S.servers.get(sid); return s ? s.name : null; };
  // Unterzeile in zwei Teilen: am PC in einer Zeile, am Handy untereinander – immer gleich hoch, damit nichts springt
  const setSub = (el, a, b = '', sep = ' ') => { mount(el.sub, h('span', {}, raw(a)), b ? [h('i', {}, raw(sep)), h('span', {}, raw(b))] : null); };
  const keyParts = (k) => (k.off ? [t('Benutzer gesperrt')] : k.pm ? [t(k.pm === 1 ? '1 Anfrage' : `${num(k.pm)} Anfragen`), t('pro Minute')] : k.lastUsed ? [t('benutzt'), ago(k.lastUsed)] : [t('nie benutzt')]);
  const keyText = (k) => { const el = keyEls.get(k.id); if (el) k.mine ? setSub(el, ...keyParts(k)) : setSub(el, k.owner, keyParts(k).join(' '), ' · '); };
  const say = (e) => [e.ok ? label(e.act) : t(TRIED[e.act] || (READ[e.act] ? READ[e.act] : 'Änderung')), e.n > 1 ? `${num(e.n)}×` : ''].filter(Boolean).join(' ');

  function node(kind, id, ico, name) {
    const text = h('div.al-sub');
    const el = h('button.al-node.' + kind, { type: 'button', onclick: () => pick(sel && sel.id === id ? null : { kind, id }) }, ico, h('span.al-txt', {}, h('span.al-name', {}, raw(name)), text));
    el.sub = text;
    return el;
  }

  const setName = (el, name) => { el.querySelector('.al-name').textContent = name; el.title = name; };

  // Alles neu zeichnen: vorhandene Karten bleiben stehen, neue blenden ein, gelöschte verschwinden
  function build() {
    if (!data.keys.length) {
      mount(page, page.firstChild, h('div.card', {}, empty('key', 'Noch kein API-Schlüssel', 'Mit einem Schlüssel können Programme wie ein Discord-Bot deine Server steuern – hier siehst du ihnen dabei zu.', h('button.btn.primary', { onclick: () => editKey(null, reload) }, 'Schlüssel erstellen'))));
      return;
    }
    if (!main.isConnected) mount(page, page.firstChild, main);
    const reach = new Set(data.keys.flatMap((k) => k.servers));
    const servers = [...S.servers.values()].filter((s) => reach.has(s.id)); // feste Reihenfolge, Neue unten – sonst springen die Karten
    const first = !keyEls.size;
    sync(colK, keyEls, data.keys, (k) => node('key', k.id, h('span.al-ico', {}, ic('key')), k.name), first);
    sync(colS, srvEls, servers, (s) => node('srv', s.id, serverIcon(s, 'sm'), s.name), first);
    for (const k of data.keys) {
      const el = keyEls.get(k.id);
      setName(el, k.name); keyText(k);
      el.classList.toggle('off', k.off);
    }
    for (const s of servers) { setName(srvEls.get(s.id), s.name); srvState(s.id); }
    let none = colS.querySelector('.al-none');
    if (!servers.length && !none) colS.append(h('p.small.muted.al-none', {}, 'Kein Server verbunden'));
    if (servers.length && none) none.remove();
    const want = new Set(data.keys.flatMap((k) => k.servers.filter((sid) => srvEls.has(sid)).map((sid) => k.id + '>' + sid)));
    for (const [id, p] of wires) if (!want.has(id)) { p.remove(); wires.delete(id); }
    for (const id of want) if (!wires.has(id)) { const p = document.createElementNS(NS, 'path'); p.setAttribute('class', 'al-wire'); svg.prepend(p); wires.set(id, p); }
    for (const s of servers) srvText(s.id);
    if (sel && !(sel.kind === 'key' ? keyEls : srvEls).has(sel.id)) sel = null;
    place(); mark(); drawLog();
  }
  function sync(col, map, items, make, first) {
    const ids = new Set(items.map((x) => x.id));
    for (const [id, el] of map) if (!ids.has(id)) { map.delete(id); el.remove(); }
    items.forEach((x, i) => {
      let el = map.get(x.id);
      if (!el) { map.set(x.id, el = make(x)); if (!first) el.classList.add('fresh'); }
      if (col.children[i] !== el) col.insertBefore(el, col.children[i] || null);
    });
  }
  function srvState(sid) {
    const el = srvEls.get(sid), s = S.servers.get(sid);
    if (el && s) el.style.setProperty('--st', STATE[s.state] || 'var(--text-3)');
  }
  function srvText(sid) {
    const el = srvEls.get(sid), e = recent.findLast((x) => x.sid === sid && (x.ok || wires.has(x.key + '>' + sid)));
    if (!el) return;
    // Auf der Karte des Servers reicht „Erstellt“ statt „Server erstellt“
    const word = e && (ON_CARD[e.act] ? t(ON_CARD[e.act][e.ok ? 0 : 1]) + (e.n > 1 ? ` ${num(e.n)}×` : '') : say(e));
    if (e) e.ok ? setSub(el, word, ago(e.t), ' · ') : setSub(el, word, t(e.status === 403 ? 'abgelehnt' : 'fehlgeschlagen') + ' · ' + ago(e.t)); else setSub(el, t('Noch nichts passiert'));
    el.classList.toggle('bad', !!e && !e.ok);
  }

  // Leitungen nach den echten Positionen der Karten legen
  function place() {
    const w = board.offsetWidth;
    if (!w) return;
    // offset… statt getBoundingClientRect: unabhängig von der Einblend-Bewegung neuer Karten
    const box = (el) => { let x = 0, y = 0, n = el; while (n && n !== board) { x += n.offsetLeft; y += n.offsetTop; n = n.offsetParent; } return { l: x, r: x + el.offsetWidth, y: y + el.offsetHeight / 2 }; };
    svg.setAttribute('viewBox', `0 0 ${w} ${board.offsetHeight}`);
    for (const [id, p] of wires) {
      const [kid, sid] = id.split('>'), a = box(keyEls.get(kid)), z = box(srvEls.get(sid));
      const x1 = a.r, y1 = a.y, x2 = z.l, y2 = z.y, c = (x2 - x1) * 0.5;
      p.setAttribute('d', `M${x1} ${y1}C${x1 + c} ${y1} ${x2 - c} ${y2} ${x2} ${y2}`);
    }
  }
  const ro = new ResizeObserver(place);
  ro.observe(board);

  function mark() {
    board.classList.toggle('picked', !!sel);
    const on = (kind, id) => !sel || (sel.kind === kind ? sel.id === id : wires.has(kind === 'key' ? id + '>' + sel.id : sel.id + '>' + id));
    for (const [kind, map] of [['key', keyEls], ['srv', srvEls]]) for (const [id, el] of map) {
      const me = !!sel && sel.id === id;
      el.classList.toggle('dim', !on(kind, id)); el.classList.toggle('sel', me); el.setAttribute('aria-pressed', me);
    }
    for (const [id, p] of wires) p.classList.toggle('on', !!sel && id.split('>').includes(sel.id));
  }
  function pick(next) {
    sel = next; mark(); drawLog();
    // Schmale Fenster: Liste unter der Karte so weit hochholen, dass man beides sieht
    const sc = page.closest('.content');
    if (!next || innerWidth > 1100 || !sc) return;
    const top = side.getBoundingClientRect().top - sc.getBoundingClientRect().top;
    if (top > sc.clientHeight * 0.55) sc.scrollBy({ top: top - sc.clientHeight * 0.45, behavior: calm.matches ? 'auto' : 'smooth' });
  }

  // Kopf und Liste getrennt: der Kopf (mit Knöpfen) bleibt stehen, solange sich die Auswahl nicht ändert – sonst ginge
  // bei jeder Aktion der Tastatur-Fokus verloren
  const head = h('div.al-loghead'), items = h('div.al-items');
  side.append(head, items);
  let headFor = null;
  function drawLog() {
    const k = sel && sel.kind === 'key' ? data.keys.find((x) => x.id === sel.id) : null;
    const s = sel && sel.kind === 'srv' ? S.servers.get(sel.id) : null;
    const sub = k ? [k.mine ? scopeText(k) : k.owner, k.prefix + '…'].join(' · ') : '';
    const state = JSON.stringify([sel, k && k.name, s && s.name, sub]);
    if (state !== headFor) {
      headFor = state;
      mount(head, h('div.grow', { style: { minWidth: 0 } }, h('h3.ellipsis', {}, k ? raw(k.name) : s ? raw(s.name) : 'Letzte Aktionen'),
        h('p.small.muted', {}, k ? raw(sub) : s ? 'Letzte Aktionen' : 'Tippe auf einen Schlüssel oder Server, um nur dessen Aktionen zu sehen.')),
      k && k.mine ? h('button.btn.sm', { onclick: () => editKey(data.keys.find((x) => x.id === k.id) || k, reload) }, 'Bearbeiten') : null,
      s ? h('a.btn.sm', { href: `#/server/${s.id}` }, 'Öffnen') : null,
      sel ? h('button.icon-btn', { title: 'Auswahl aufheben', onclick: () => pick(null) }, ic('x')) : null);
    }
    const list = recent.filter((e) => !sel || (k ? e.key : e.sid) === sel.id).slice(-40).reverse();
    const at = items.scrollTop, high = items.scrollHeight;
    mount(items, list.length ? list.map((e) => {
      const key = data.keys.find((x) => x.id === e.key), name = e.sid ? srvName(e.sid) || t(e.status === 403 ? 'Server ohne Zugriff' : 'Gelöschter Server') : null;
      return h('div.al-item' + (e.ok ? '' : '.bad'), {}, h('span.al-ii', {}, ic(e.ok ? icon(e.act) : 'warn')),
        h('div.grow', { style: { minWidth: 0 } }, h('div.al-it', {}, raw(say(e)), e.ok ? null : h('span.badge.red', {}, e.status === 403 ? 'Abgelehnt' : 'Fehlgeschlagen')),
          e.info ? h('div.al-info', {}, e.ok ? raw(e.info) : e.info) : null,
          h('div.tiny.muted.al-way', {}, raw([k ? null : key && key.name, s ? null : name].filter(Boolean).join(' → ')))),
        h('span.tiny.muted.nowrap', { title: dateTime(e.t) }, ago(e.t)));
    }) : h('p.small.muted.al-empty', {}, 'Sobald ein Programm etwas macht, steht es hier.'));
    if (at > 8) items.scrollTop = at + items.scrollHeight - high; // beim Zurücklesen nicht wegrutschen
  }

  // Ein Licht läuft über die Leitung; danach leuchtet der Server auf
  function run(wire, kind, then) {
    if (document.hidden || calm.matches || runs >= MAX_RUNS || !wire) return then();
    runs++;
    const p = document.createElementNS(NS, 'path');
    p.setAttribute('class', 'al-run ' + kind); p.setAttribute('d', wire.getAttribute('d')); p.setAttribute('pathLength', '100');
    svg.append(p);
    const a = p.animate([{ strokeDashoffset: 14 }, { strokeDashoffset: -100 }], { duration: kind === 'read' ? 700 : 950, easing: 'cubic-bezier(.45,.05,.4,1)' });
    let done = false;
    const end = () => { if (done) return; done = true; runs--; p.remove(); if (!gone) then(); };
    a.onfinish = end; a.oncancel = end; setTimeout(end, 1600);
  }
  function flash(el, cls) {
    if (!el) return;
    el.classList.remove('hit', 'hit-read', 'hit-err'); void el.offsetWidth; el.classList.add(cls);
    clearTimeout(el.ht); el.ht = setTimeout(() => el.classList.remove(cls), 1500);
  }

  function show(e) {
    const kind = !e.ok ? 'err' : e.read ? 'read' : 'act', cls = kind === 'act' ? 'hit' : 'hit-' + kind;
    const ends = e.sid ? [e.sid] : e.act === 'api.list' ? [...srvEls.keys()].filter((sid) => wires.has(e.key + '>' + sid)) : [];
    flash(keyEls.get(e.key), cls);
    for (const sid of ends) {
      const wire = wires.get(e.key + '>' + sid);
      if (wire) run(wire, kind, () => { if (kind !== 'read') srvText(sid); flash(srvEls.get(sid), cls); });
    }
  }
  const paintLog = debounce(drawLog, 120);
  const offApi = live.on('api', ({ ev }) => {
    lastEv = Date.now();
    const k = data.keys.find((x) => x.id === ev.key);
    if (k) { k.pm = ev.pm; k.lastUsed = ev.t; keyText(k); }
    if (!ev.read) {
      const i = ev.n > 1 ? recent.findIndex((e) => e.id === ev.id) : -1; // gleicher Fehler noch einmal: Zähler statt neuer Zeile
      if (i >= 0) recent.splice(i, 1);
      recent.push(ev);
      if (recent.length > 150) recent.shift();
      paintLog();
    }
    // Neuer Server oder neuer Schlüssel: erst die Karte holen, dann das Licht losschicken
    if (!k || (ev.ok && ev.sid && !ev.read && ev.act !== 'server.delete' && !wires.has(ev.key + '>' + ev.sid))) reload().then(() => show(ev));
    else show(ev);
  });

  let loading = null;
  function reload() {
    return (loading = loading || (async () => {
      try {
        const next = await api.get('/panel/api-live');
        if (next.keys.some((k) => k.servers.some((sid) => !S.servers.has(sid)))) await S.loadServers();
        if (gone) return;
        data = next; recent = next.recent; build();
      } catch (e) { if (!gone) toastError(e); } finally { loading = null; }
    })());
  }
  const soon = debounce(reload, 700); // etwas warten: das letzte Licht soll einen gelöschten Server noch erreichen
  const offs = [offApi, S.on('apiKeys', soon), S.on('servers', soon), S.on('server', srvState), S.on('liveOpen', soon)];
  live.sub('api');
  const tick = setInterval(() => {
    if (document.hidden) return;
    if (Date.now() - lastEv < 130e3) reload(); else { data.keys.forEach((k) => { k.pm = 0; keyText(k); }); for (const sid of srvEls.keys()) srvText(sid); }
  }, 20e3);
  build();
  return { cleanup() { gone = true; clearInterval(tick); ro.disconnect(); live.unsub('api'); offs.forEach((f) => f && f()); } };
}
