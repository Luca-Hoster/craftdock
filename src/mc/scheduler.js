'use strict';
// Zeitpläne: Neustart (mit Countdown), Start, Stopp, Backup, Befehl, Broadcast.
// Auslöser: Intervall, tägliche Uhrzeiten an Wochentagen oder Cron-Ausdruck.
const db = require('../core/db');
const bus = require('../core/bus');
const { id, sleep } = require('../core/util');

// ---------- Cron (5 Felder: min h dom mon dow) ----------
function parseField(f, min, max) {
  const out = new Set();
  for (const part of f.split(',')) {
    let [range, step] = part.split('/');
    step = step ? Number(step) : 1;
    let lo = min, hi = max;
    if (range !== '*') {
      const [a, b] = range.split('-').map(Number);
      lo = a; hi = b !== undefined ? b : (part.includes('/') ? max : a);
    }
    if ([lo, hi, step].some((x) => Number.isNaN(x))) throw new Error('Ungültiger Cron-Ausdruck');
    for (let i = lo; i <= hi; i += step) out.add(i);
  }
  return out;
}
function parseCron(expr) {
  const f = String(expr).trim().split(/\s+/);
  if (f.length !== 5) throw new Error('Cron braucht 5 Felder: Minute Stunde Tag Monat Wochentag');
  return { m: parseField(f[0], 0, 59), h: parseField(f[1], 0, 23), dom: parseField(f[2], 1, 31), mon: parseField(f[3], 1, 12), dow: parseField(f[4], 0, 7), domStar: f[2] === '*', dowStar: f[4] === '*' };
}
function cronMatch(c, d) {
  const dow = d.getDay();
  const domOk = c.dom.has(d.getDate()), dowOk = c.dow.has(dow) || (dow === 0 && c.dow.has(7));
  const dayOk = c.domStar || c.dowStar ? domOk && dowOk : domOk || dowOk;
  return c.m.has(d.getMinutes()) && c.h.has(d.getHours()) && c.mon.has(d.getMonth() + 1) && dayOk;
}
function toCron(trigger) {
  if (trigger.type === 'cron') return trigger.expr;
  if (trigger.type === 'daily') {
    const days = trigger.days && trigger.days.length && trigger.days.length < 7 ? trigger.days.join(',') : '*';
    const times = (trigger.times || ['04:00']).map((t) => t.split(':').map(Number));
    const mins = [...new Set(times.map((t) => t[1]))];
    // Mehrere Zeiten mit unterschiedlichen Minuten -> mehrere Ausdrücke
    return times.map(([h, m]) => `${m} ${h} * * ${days}`).join('|');
  }
  return null;
}
function nextRun(s, from = Date.now()) {
  if (s.trigger.type === 'interval') {
    const iv = Math.max(1, Number(s.trigger.minutes) || 60) * 60e3;
    return (s.lastRun || s.createdAt || from) + iv;
  }
  const exprs = toCron(s.trigger).split('|').map(parseCron);
  const d = new Date(from);
  d.setSeconds(0, 0);
  d.setMinutes(d.getMinutes() + 1);
  for (let i = 0; i < 60 * 24 * 370; i++) {
    if (exprs.some((c) => cronMatch(c, d))) return d.getTime();
    d.setMinutes(d.getMinutes() + 1);
  }
  return null;
}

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
    s.nextRun = nextRun(s);
    db.save();
    bus.emit('schedules', s.serverId);
  }
}

function validate(body) {
  const t = body.trigger || {};
  if (!['interval', 'daily', 'cron'].includes(t.type)) throw new Error('Ungültiger Auslöser');
  if (t.type === 'cron') parseCron(t.expr);
  if (t.type === 'daily') for (const x of t.times || []) if (!/^\d{1,2}:\d{2}$/.test(x)) throw new Error('Uhrzeit im Format HH:MM');
  const a = body.action || {};
  if (!['restart', 'start', 'stop', 'backup', 'command', 'broadcast'].includes(a.type)) throw new Error('Ungültige Aktion');
}

function upsert(serverId, body, existing) {
  validate(body);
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
    if (!s.nextRun) s.nextRun = nextRun(s);
    if (s.nextRun && s.nextRun <= now) {
      runningNow.add(s.id);
      run(s).finally(() => runningNow.delete(s.id));
    }
  }
}
function start() { setInterval(tick, 15e3).unref(); }

module.exports = { start, run, upsert, nextRun, parseCron };
