'use strict';
// Zeitpläne: Neustart (mit Countdown), Start, Stopp, Backup, Befehl, Broadcast.
// Auslöser: Intervall, tägliche Uhrzeiten an Wochentagen oder Cron-Ausdruck.
const db = require('../core/db');
const bus = require('../core/bus');
const { id, sleep } = require('../core/util');

// ---------- Cron (5 Felder: min h dom mon dow) ----------
const BAD = 'Ungültiger Cron-Ausdruck';
function parseField(f, min, max) {
  const out = new Set();
  for (const part of f.split(',')) {
    // Streng prüfen: Eine Schrittweite 0 wäre eine Endlosschleife (1.12.0)
    const m = /^(?:\*|(\d{1,2})(?:-(\d{1,2}))?)(?:\/(\d{1,3}))?$/.exec(part);
    if (!m) throw new Error(BAD);
    const step = m[3] ? Number(m[3]) : 1;
    const lo = m[1] ? Number(m[1]) : min;
    const hi = m[2] ? Number(m[2]) : m[1] && !m[3] ? lo : max;
    if (step < 1 || lo < min || hi > max || lo > hi) throw new Error(BAD);
    for (let i = lo; i <= hi; i += step) out.add(i);
  }
  return out;
}
function parseCron(expr) {
  const f = String(expr).slice(0, 500).trim().split(/\s+/);
  if (f.length !== 5) throw new Error('Cron braucht 5 Felder: Minute Stunde Tag Monat Wochentag');
  return { m: parseField(f[0], 0, 59), h: parseField(f[1], 0, 23), dom: parseField(f[2], 1, 31), mon: parseField(f[3], 1, 12), dow: parseField(f[4], 0, 7), domStar: f[2] === '*', dowStar: f[4] === '*' };
}
// w = Ortszeit in den UTC-Feldern eines Datums (siehe wall)
function dayMatch(c, w) {
  const dow = w.getUTCDay();
  const domOk = c.dom.has(w.getUTCDate()), dowOk = c.dow.has(dow) || (dow === 0 && c.dow.has(7));
  return c.mon.has(w.getUTCMonth() + 1) && (c.domStar || c.dowStar ? domOk && dowOk : domOk || dowOk);
}
const timeMatch = (c, w) => c.h.has(w.getUTCHours()) && c.m.has(w.getUTCMinutes());
const wall = (t) => { const d = new Date(t); return Date.UTC(d.getFullYear(), d.getMonth(), d.getDate(), d.getHours(), d.getMinutes()); };
function toCron(trigger) {
  if (trigger.type === 'cron') return trigger.expr;
  if (trigger.type === 'daily') {
    const days = trigger.days && trigger.days.length && trigger.days.length < 7 ? trigger.days.join(',') : '*';
    const times = (trigger.times || ['04:00']).map((t) => t.split(':').map(Number));
    // Mehrere Zeiten mit unterschiedlichen Minuten -> mehrere Ausdrücke
    return times.map(([h, m]) => `${m} ${h} * * ${days}`).join('|');
  }
  return null;
}
function nextRun(s, from = Date.now()) {
  if (s.trigger.type === 'interval') {
    const iv = Math.min(525600, Math.max(1, Number(s.trigger.minutes) || 60)) * 60e3;
    return (s.lastRun || s.createdAt || from) + iv;
  }
  const exprs = toCron(s.trigger).split('|').map(parseCron);
  // In echter Zeit vorwärts gehen: Das Ergebnis liegt immer nach „from“, auch in der doppelten Stunde im Herbst
  const MIN = 60e3, end = from + 366 * 8 * 864e5; // 8 Jahre: auch der 29. Februar findet sich
  let t = Math.floor(from / MIN) * MIN + MIN;
  while (t < end) {
    const w = wall(t), wd = new Date(w);
    // Frühjahr: Eine Uhrzeit, die es heute nicht gibt (02:30), wird direkt nach der Umstellung nachgeholt
    for (let x = wall(t - MIN) + MIN; x < w; x += MIN) {
      const xd = new Date(x);
      if (exprs.some((c) => c.h.size < 24 && dayMatch(c, xd) && timeMatch(c, xd))) return t;
    }
    const today = exprs.filter((c) => dayMatch(c, wd));
    if (!today.length) {
      const next = new Date(wd.getUTCFullYear(), wd.getUTCMonth(), wd.getUTCDate() + 1).getTime();
      t = next > t ? next : t + MIN;
      continue;
    }
    if (!today.some((c) => c.h.has(wd.getUTCHours()))) { t += (60 - wd.getUTCMinutes()) * MIN; continue; }
    // Herbst: Eine feste Uhrzeit, die es zweimal gibt, zählt nur beim ersten Mal
    const again = new Date(wd.getUTCFullYear(), wd.getUTCMonth(), wd.getUTCDate(), wd.getUTCHours(), wd.getUTCMinutes()).getTime() !== t;
    if (today.some((c) => timeMatch(c, wd) && !(again && c.h.size < 24))) return t;
    t += MIN;
  }
  return null;
}
// Alte, inzwischen ungültige Ausdrücke dürfen den Takt nicht stören
function plan(s) { try { return nextRun(s); } catch { return null; } }

// ---------- Aktionen ----------
const COUNTDOWN = [[300, '5 Minuten'], [60, '1 Minute'], [30, '30 Sekunden'], [10, '10 Sekunden'], [5, '5'], [4, '4'], [3, '3'], [2, '2'], [1, '1']];
async function countdown(inst, what, total = 300) {
  const steps = COUNTDOWN.filter(([s]) => s <= total);
  let remaining = total;
  for (const [s, label] of steps) {
    await sleep((remaining - s) * 1000);
    remaining = s;
    if (inst.state !== 'online') return false;
    try { { const { tr } = require('../core/i18n'); inst.command(`say §e[Server] ${tr(what)} ${tr('in')} ${tr(label)}${s > 5 ? '!' : ' …'}`, 'Zeitplan'); } } catch {}
  }
  await sleep(remaining * 1000);
  return true;
}

async function run(s, manual = false) {
  const manager = require('./manager');
  let inst;
  try { inst = manager.get(s.serverId); } catch { return; }
  const a = s.action;
  s.lastRun = Date.now();
  s.lastResult = 'läuft';
  db.save();
  try {
    if (s.onlyIfEmpty && inst.players.size) { s.lastResult = 'übersprungen (Spieler online)'; return; }
    if (s.onlyIfOnline && inst.state !== 'online') { s.lastResult = 'übersprungen (offline)'; return; }
    switch (a.type) {
      case 'restart':
        if (inst.state === 'online' && a.warn !== false && inst.players.size) {
          if (!(await countdown(inst, 'Neustart', Number(a.warnSeconds) || 300))) break;
        }
        await inst.restart('schedule');
        break;
      case 'stop':
        if (inst.state === 'online' && a.warn !== false && inst.players.size) await countdown(inst, 'Server stoppt', Number(a.warnSeconds) || 60);
        await inst.stop('schedule');
        break;
      case 'start':
        if (!inst.proc) await inst.start('schedule');
        break;
      case 'backup':
        await require('./backups').create(inst, { note: s.name || 'Geplantes Backup', auto: true, by: 'Zeitplan' });
        break;
      case 'command':
        for (const c of String(a.value || '').split('\n').map((x) => x.trim()).filter(Boolean)) { inst.command(c, 'Zeitplan'); await sleep(300); }
        break;
      case 'broadcast':
        inst.command(`say ${a.value}`, 'Zeitplan');
        break;
    }
    s.lastResult = 'ok';
  } catch (e) {
    s.lastResult = 'Fehler: ' + e.message;
  } finally {
    s.nextRun = plan(s);
    db.save();
    bus.emit('schedules', s.serverId);
  }
}

function validate(body) {
  const t = body.trigger || {};
  if (!['interval', 'daily', 'cron'].includes(t.type)) throw new Error('Ungültiger Auslöser');
  if (t.type === 'cron') parseCron(t.expr);
  if (t.type === 'daily') {
    const times = t.times ?? ['04:00'], days = t.days ?? [];
    if (!Array.isArray(times) || !times.length || times.length > 100 || !times.every((x) => /^([01]?\d|2[0-3]):[0-5]\d$/.test(x))) throw new Error('Uhrzeit im Format HH:MM');
    if (!Array.isArray(days) || !days.every((x) => /^[0-7]$/.test(x))) throw new Error('Ungültiger Auslöser');
  }
  const a = body.action || {};
  if (!['restart', 'start', 'stop', 'backup', 'command', 'broadcast'].includes(a.type)) throw new Error('Ungültige Aktion');
}

const MAX = 100;
function upsert(serverId, body, existing) {
  validate(body);
  if (!existing && db.data.schedules.filter((x) => x.serverId === serverId).length >= MAX) throw new Error(`Höchstens ${MAX} Zeitpläne je Server`);
  if (body.enabled !== false && !nextRun({ trigger: body.trigger })) throw new Error('Dieser Zeitplan würde nie ausgeführt');
  const s = existing || { id: id(4), serverId, createdAt: Date.now() };
  Object.assign(s, {
    name: String(body.name || '').slice(0, 60), enabled: body.enabled !== false, trigger: body.trigger, action: body.action,
    onlyIfOnline: !!body.onlyIfOnline, onlyIfEmpty: !!body.onlyIfEmpty,
  });
  s.nextRun = nextRun(s);
  if (!existing) db.data.schedules.push(s);
  db.save();
  return s;
}

const runningNow = new Set();
function tick() {
  const now = Date.now();
  for (const s of db.data.schedules) {
    if (!s.enabled || runningNow.has(s.id)) continue;
    if (!s.nextRun) s.nextRun = plan(s);
    if (s.nextRun && s.nextRun <= now) {
      runningNow.add(s.id);
      run(s).finally(() => runningNow.delete(s.id));
    }
  }
}
// Zeitzone geändert: Uhrzeiten neu ausrechnen. Intervalle hängen nicht daran, gerade fällige Läufe bleiben stehen
function replan() {
  const now = Date.now();
  for (const s of db.data.schedules) if (s.trigger && s.trigger.type !== 'interval' && !(s.enabled && s.nextRun && s.nextRun <= now)) s.nextRun = plan(s);
  db.save();
  for (const sid of new Set(db.data.schedules.map((s) => s.serverId))) bus.emit('schedules', sid);
}
function start() { setInterval(tick, 15e3).unref(); }

module.exports = { start, run, plan, replan, upsert, nextRun, parseCron };
