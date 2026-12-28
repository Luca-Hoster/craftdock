'use strict';
// API live (1.11.0): Was machen die API-Schlüssel gerade? Grundlage der Seite „API live“ (web/js/views/apilive.js).
// Alles nur im Arbeitsspeicher und fest begrenzt – auf die Platte kommt nichts Zusätzliches. Nach einem Neustart
// werden die letzten Aktionen aus dem Aktivitätsprotokoll geholt (Einträge mit „k“ = Schlüssel).
const { AsyncLocalStorage } = require('async_hooks');
const db = require('./db');
const bus = require('./bus');

const als = new AsyncLocalStorage(); // laufende Anfrage -> Schlüssel, damit audit() ihn mitschreiben kann
const RECENT = 150;        // so viele Aktionen merken
const READ_GAP = 1000;     // gleiche Abfrage höchstens einmal je Sekunde melden
const ACT_PER_SEC = 15;    // Aktionen je Schlüssel und Sekunde, der Rest steht nur in der Liste
const ERR_PER_SEC = 5;     // Fehler zählen getrennt, damit sie keine echten Aktionen verdrängen
const stat = new Map();    // Schlüssel-ID -> Zähler
let recent = null, evNo = 0;

const READS = [
  [/^\/api\/servers\/?$/, 'api.list'], [/^\/api\/servers\/\w+\/?$/, 'api.status'], [/\/console\/?$/, 'api.console'], [/\/players\/?$/, 'api.players'],
  [/\/files(\/|$)/, 'api.files'], [/\/backups(\/|$)/, 'api.backups'], [/\/(metrics|analytics|events)\/?$/, 'api.stats'], [/\/addons(\/|$)/, 'api.addons'], [/\/logs(\/|$)/, 'api.logs'],
];
const POWER = ['start', 'stop', 'restart', 'kill'];
// Name der Aktion, wenn nichts im Protokoll steht (abgelehnt, fehlgeschlagen oder absichtlich nicht protokolliert)
const READ_POST = /\/files\/zip-ticket\/?$/; // liest nur, braucht aber einen Inhalt
const reads = (req, path) => ['GET', 'HEAD', 'OPTIONS'].includes(req.method) || READ_POST.test(path);
function actOf(req, path) {
  if (reads(req, path)) return (READS.find(([re]) => re.test(path)) || [0, 'api.read'])[1];
  const m = /^\/api\/servers(?:\/(\w+)(\/.*)?)?$/.exec(path.replace(/\/+$/, ''));
  if (!m) return 'api.write';
  const rest = m[2] || '';
  if (!m[1]) return 'server.create';
  if (m[1] === 'import') return req.query && req.query.upload ? 'api.importing' : 'server.import'; // in Stücken: Ergebnis kommt später
  if (!rest) return req.method === 'DELETE' ? 'server.delete' : 'server.settings';
  if (rest === '/power') { const a = req.body && req.body.action; return POWER.includes(a) ? 'server.' + a : 'api.write'; }
  if (rest === '/command') return 'server.command';
  if (rest === '/clone') return 'server.clone';
  if (rest === '/properties') return 'server.properties';
  if (rest === '/backups') return 'backup.create';
  if (/^\/backups\/\w+\/restore$/.test(rest)) return 'backup.restore';
  if (/^\/addons\/(install|update|remove)$/.test(rest)) return 'addons.' + rest.split('/')[2];
  if (rest.startsWith('/files/')) return 'files.write';
  return 'api.write';
}

// Einzelheiten kurz halten: nur einfache Werte, höchstens 160 Zeichen
function brief(d) {
  if (!d || typeof d !== 'object') return '';
  const one = (v) => (Array.isArray(v) ? v.filter((x) => typeof x !== 'object').join(', ') : typeof v === 'object' ? '' : String(v));
  return (Array.isArray(d) ? one(d) : Object.values(d).filter((v) => v != null && v !== '' && v !== false).map(one).filter(Boolean).join(' · ')).slice(0, 160);
}
const fromAudit = (a, uid) => ({ t: a.t, key: a.k, uid, sid: a.serverId || null, act: a.action, info: brief(a.detail), ok: true });

function history() {
  if (!recent) {
    const ids = new Map(db.data.users.flatMap((u) => (u.apiKeys || []).map((k) => [k.id, u.id])));
    recent = db.data.audit.filter((a) => a.k && ids.has(a.k)).slice(-RECENT).map((a) => fromAudit(a, ids.get(a.k)));
  }
  return recent;
}

function statOf(id) {
  let s = stat.get(id);
  if (!s) {
    if (stat.size > 500) stat.clear();
    stat.set(id, s = { slot: 0, cur: 0, prev: 0, sec: 0, n: 0, bad: 0, reads: new Map() });
  }
  return s;
}
// Anfragen in der letzten Minute (gleitend geschätzt aus zwei Minuten-Zählern)
function roll(s) {
  const slot = Math.floor(Date.now() / 60e3);
  if (s.slot !== slot) { s.prev = s.slot === slot - 1 ? s.cur : 0; s.cur = 0; s.slot = slot; }
}
function perMinute(s) {
  if (!s) return 0;
  roll(s);
  return Math.round(s.cur + s.prev * (1 - (Date.now() % 60e3) / 60e3));
}

// Aktion oder Fehler merken und melden
function action(s, ev) {
  const list = history();
  // Derselbe Fehler immer wieder (z. B. Bot ohne Recht): eine Zeile mit Zähler statt vieler
  const i = ev.ok ? -1 : list.findLastIndex((x) => x.key === ev.key);
  const same = i >= 0 && !list[i].ok && list[i].act === ev.act && list[i].sid === ev.sid && list[i].status === ev.status ? list[i] : null;
  ev.id = same ? same.id : ++evNo;
  if (same) { ev.n = (same.n || 1) + 1; list.splice(i, 1); }
  list.push(ev);
  if (list.length > RECENT) list.splice(0, list.length - RECENT);
  // Gemerkt wird alles, an den Browser geht nur, was man noch sehen kann
  const sec = Math.floor(Date.now() / 1000);
  if (s.sec !== sec) { s.sec = sec; s.n = 0; s.bad = 0; }
  if (ev.ok ? ++s.n > ACT_PER_SEC : ++s.bad > ERR_PER_SEC) return;
  ev.pm = perMinute(s);
  bus.emit('api', ev);
}
// Fehler, der erst nach der Antwort feststeht (Import in Stücken)
const failLate = (store, act, info) => { if (store) action(statOf(store.id), { t: Date.now(), key: store.id, uid: store.uid, sid: null, act, info: String(info || '').slice(0, 160), ok: false }); };

// Von mw.attach für jede Anfrage mit API-Schlüssel aufgerufen
function track(req, res, user, key) {
  history(); // vor dieser Anfrage füllen, sonst käme ihr eigener Protokolleintrag doppelt
  const store = { id: key.id, name: key.name, uid: user.id, acts: [], late: (a) => action(statOf(key.id), fromAudit(a, user.id)) };
  const path = req.originalUrl.split('?')[0];
  const m = /^\/api\/servers\/(\w+)/.exec(path);
  const sid = m && db.data.servers.some((s) => s.id === m[1]) ? m[1] : null; // vorher merken – beim Löschen ist er danach weg
  req.apiStore = store;
  res.once('close', () => { try { done(); } catch (e) { console.error('[API live]', e.message); } });
  const done = () => {
    const acts = store.acts;
    store.acts = null;
    const s = statOf(key.id);
    roll(s); s.cur++;
    const ok = res.statusCode < 400;
    // Programm hat nicht auf die Antwort gewartet: kein Fehler. Klappt es noch, meldet sich der Protokolleintrag (late)
    if (!acts.length && !res.writableFinished) return;
    const hit = acts.find((a) => a.serverId) || acts[0];
    const read = !hit && ok && reads(req, path);
    const ev = hit ? fromAudit(hit, user.id) : { t: Date.now(), key: key.id, uid: user.id, sid, act: actOf(req, path), info: '', ok };
    // say/tell stehen absichtlich nicht im Protokoll; hier reicht der Text bei „say“, private Nachrichten nur als Befehlsname
    if (!hit && ev.act === 'server.command') { const c = req.body && typeof req.body.command === 'string' ? req.body.command.replace(/^\//, '') : ''; ev.info = (/^(say|me)\b/i.test(c) ? c : c.split(' ')[0]).slice(0, 160); }
    if (!ok) { ev.ok = false; ev.status = res.statusCode; ev.info = String(req.apiError || '').slice(0, 160); }
    if (!read) return action(s, ev);
    const now = Date.now(), id = ev.sid + ev.act, r = s.reads.get(id);
    if (r && now - r < READ_GAP) return;
    if (s.reads.size > 400) s.reads.clear();
    s.reads.set(id, now);
    ev.read = true; ev.pm = perMinute(s);
    bus.emit('api', ev);
  };
}
// Erst nach dem Einlesen des Inhalts in den Kontext wechseln – davor ginge er beim Lesen des Datenstroms verloren
const context = (req, _res, next) => (req.apiStore ? als.run(req.apiStore, next) : next());

// Was darf „viewer“ sehen? Eigene Schlüssel; Admins alle.
function snapshot(viewer) {
  const auth = require('./auth');
  const keys = [];
  for (const u of auth.isAdmin(viewer) ? db.data.users : db.data.users.filter((x) => x.id === viewer.id)) {
    for (const k of u.apiKeys || []) {
      const as = auth.keyUser(u, k);
      keys.push({
        ...publicKey(k), mine: u.id === viewer.id, owner: u.displayName || u.username, off: !!u.disabled, pm: perMinute(stat.get(k.id)),
        servers: auth.visibleServers(as).map((s) => s.id), create: auth.has(as, 'servers.create'),
      });
    }
  }
  const ids = new Set(keys.map((k) => k.id));
  return { keys, recent: history().filter((e) => ids.has(e.key)) };
}
const publicKey = ({ id, name, prefix, created, lastUsed, scope }) => ({ id, name, prefix, created, lastUsed, scope: scope || null });
const anyKeys = (viewer, admin) => (admin ? db.data.users : [viewer]).some((u) => (u.apiKeys || []).length > 0);
function forget(id) { stat.delete(id); if (recent) recent = recent.filter((e) => e.key !== id); }

module.exports = { als, track, context, snapshot, publicKey, anyKeys, forget, failLate };
