'use strict';
// Update über das Panel (1.7.6)
// - Prüfung: fragt (abschaltbar, höchstens alle 6 h) bei GitHub nach dem neuesten Release von Luca-Hoster/craftdock.
//   Das ist der einzige Kontakt des Panels nach außen für Updates; es werden keine Daten mitgeschickt.
// - Ausführen: wie beim Herunterfahren schreibt das Panel nur die Datei data/update-request. Ein root-Helfer
//   (scripts/setup-update.sh → systemd-Path-Unit "craftdock-update.path") holt dann die offizielle Version und
//   spielt sie mit install-debian.sh ein. Daten und Port bleiben, die alte Programmversion wird danach entfernt.
// - Laufende Minecraft-Server werden vorher sauber gestoppt und nach dem Update wieder gestartet.
const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const P = require('./paths');
const db = require('./db');
const { HttpError, cmpVersion } = require('./util');

const REPO = 'Luca-Hoster/craftdock';
const REQ = path.join(P.data, 'update-request');
const RESUME = path.join(P.data, 'resume-after-update.json');
const UNIT = '/etc/systemd/system/craftdock-update.path';
const LOG = '/var/log/craftdock-update.log';
const CURRENT = require('../../package.json').version;
const EVERY = 6 * 3600e3;

let latest = null; // { version, tag, url, checkedAt } | { error, checkedAt }
let checking = null;
let pending = null;

// Liegengebliebener Auftrag darf nie später noch auslösen
try { fs.rmSync(REQ, { force: true }); } catch {}

const enabled = () => db.data.settings.updateCheck !== false;

async function check(force = false) {
  if (!enabled() && !force) return latest;
  if (!force && latest && Date.now() - latest.checkedAt < EVERY) return latest;
  if (checking) return checking;
  checking = (async () => {
    try {
      const r = await fetch(`https://api.github.com/repos/${REPO}/releases/latest`, { headers: { 'User-Agent': 'CraftDock', Accept: 'application/vnd.github+json' }, signal: AbortSignal.timeout(15e3) });
      if (!r.ok) throw new Error(`GitHub antwortet mit ${r.status}`);
      const j = await r.json();
      const tag = String(j.tag_name || '');
      if (!/^v?\d+(\.\d+)*$/.test(tag)) throw new Error('Keine gültige Version gefunden');
      latest = { version: tag.replace(/^v/, ''), tag, url: String(j.html_url || `https://github.com/${REPO}/releases`), checkedAt: Date.now() };
    } catch (e) {
      latest = { error: e.message || String(e), checkedAt: Date.now() };
    } finally { checking = null; }
    return latest;
  })();
  return checking;
}

function helper() {
  const linux = process.platform === 'linux';
  const installed = linux && fs.existsSync(UNIT);
  return {
    installed,
    reason: !linux ? 'Nur auf dem Linux-Server verfügbar (nicht bei lokalem Betrieb unter Windows).' : installed ? null : 'Der Update-Helfer ist auf diesem Server noch nicht eingerichtet.',
    setupCommand: linux ? `sudo bash ${path.join(P.root, 'scripts', 'setup-update.sh')}` : null,
  };
}

// Fortschritt aus dem Log des Helfers (nur Markierungszeilen, keine Details nach außen)
function progress() {
  try {
    const st = fs.statSync(LOG);
    if (Date.now() - st.mtimeMs > 3600e3) return null;
    const lines = fs.readFileSync(LOG, 'utf8').split('\n').filter((l) => l.startsWith('CD-UPDATE '));
    const last = lines[lines.length - 1] || '';
    const [, kind, arg] = last.split(' ');
    return { stage: kind || null, detail: arg || null, at: st.mtimeMs };
  } catch { return null; }
}

function status() {
  // Helfer meldet einen Fehler, das alte Panel läuft weiter → Auftrag beenden, gestoppte Server wieder starten
  const pr = progress();
  const fresh = pending && pr && pr.at >= pending.t - 1000;
  // Fehler gemeldet – oder Helfer hat den Auftrag abgeholt, aber nie etwas geschrieben (stiller Abbruch)
  const silent = pending && pending.sent && !fresh && !fs.existsSync(REQ) && Date.now() - pending.sent > 90e3;
  if (pending && ((fresh && pr.stage === 'fail') || silent)) {
    pending = null;
    resume(true).catch(() => {});
    require('../mc/manager').notifyAll('panel', 'Update fehlgeschlagen', 'Die bisherige Version läuft weiter. Details: /var/log/craftdock-update.log auf dem Server', {});
  }
  const avail = latest && latest.version && cmpVersion(latest.version, CURRENT) > 0;
  return {
    current: CURRENT, enabled: enabled(), latest, available: !!avail,
    helper: helper(), pending, progress: progress(),
  };
}

async function start(user) {
  const h = helper();
  if (!h.installed) throw new HttpError(409, h.reason);
  if (pending) throw new HttpError(409, 'Ein Update läuft bereits');
  // Sofort sperren (auch während der GitHub-Abfrage), damit ein Doppelklick nicht zweimal startet
  pending = { by: user.username, t: Date.now() };
  try { await check(true); } catch {}
  const abort = (code, msg) => { pending = null; return new HttpError(code, msg); };
  if (!latest || !latest.version) throw abort(502, 'Die neueste Version konnte nicht ermittelt werden: ' + ((latest && latest.error) || 'unbekannt'));
  if (cmpVersion(latest.version, CURRENT) <= 0) throw abort(409, 'CraftDock ist bereits auf dem neuesten Stand');
  pending.version = latest.version;
  const manager = require('../mc/manager');
  const running = manager.all().filter((i) => i.proc).map((i) => i.cfg.id);
  manager.notifyAll('panel', `CraftDock wird auf ${latest.version} aktualisiert`, running.length ? `Ausgelöst von ${user.username}. ${running.length} Server werden vorher sauber gestoppt und danach wieder gestartet.` : `Ausgelöst von ${user.username}. Es läuft gerade kein Server.`, {});
  (async () => {
    try {
      // Laufende Server merken → nach dem Update wieder starten
      await fsp.writeFile(RESUME, JSON.stringify({ t: Date.now(), ids: running }));
      await manager.shutdown();
      try { require('./metrics').persistAll(); } catch {}
      db.flushNow();
      const lang = db.data.settings.lang === 'en' ? 'en' : 'de';
      await fsp.writeFile(REQ + '.tmp', `update ${Math.floor(Date.now() / 1000)} ${lang}\n`);
      await fsp.rename(REQ + '.tmp', REQ);
      if (pending) pending.sent = Date.now();
      // Reagiert der Helfer nicht, Auftrag zurücknehmen, Server wieder starten und Bescheid geben
      // Auch ohne offenes Browserfenster einen Fehler des Helfers bemerken
      const watch = setInterval(() => { if (!pending) clearInterval(watch); else status(); }, 5e3);
      watch.unref();
      setTimeout(() => {
        if (!fs.existsSync(REQ)) return;
        fs.rmSync(REQ, { force: true });
        pending = null;
        resume(true).catch(() => {});
        manager.notifyAll('panel', 'Update fehlgeschlagen', 'Der Update-Helfer hat nicht reagiert. Die Server werden wieder gestartet. Bitte den Helfer neu einrichten.', {});
      }, 45e3).unref();
    } catch (e) {
      pending = null;
      resume(true).catch(() => {});
      manager.notifyAll('panel', 'Update abgebrochen', e.message, {});
    }
  })();
  return status();
}

// Nach dem Neustart (oder bei Abbruch): Server, die vor dem Update liefen, wieder starten.
// all = true: Panel lief weiter (Abbruch/Fehler) → auch Autostart-Server, die fährt sonst niemand hoch.
async function resume(all = false) {
  let j;
  try { j = JSON.parse(await fsp.readFile(RESUME, 'utf8')); } catch { return; }
  await fsp.rm(RESUME, { force: true });
  if (!j || !Array.isArray(j.ids) || Date.now() - j.t > 3600e3) return;
  const manager = require('../mc/manager');
  for (const sid of j.ids) {
    const inst = manager.get(sid);
    // Nach einem Neustart fährt der normale Start Server mit „Automatisch starten“ ohnehin hoch
    if (inst && !inst.proc && inst.cfg.installed && (all || !inst.cfg.autoStart) && !['starting', 'online', 'stopping', 'installing'].includes(inst.state)) inst.start('update').catch(() => {});
  }
}

function setEnabled(on) {
  db.data.settings.updateCheck = !!on;
  db.save();
  if (on) check(true).catch(() => {});
}

// Hintergrund: kurz nach dem Start und dann alle 6 h prüfen; neue Version einmal melden
function boot() {
  resume().catch(() => {});
  const tick = async () => {
    if (!enabled()) return;
    const before = db.data.settings.updateNotified;
    const l = await check().catch(() => null);
    if (l && l.version && cmpVersion(l.version, CURRENT) > 0 && before !== l.version) {
      db.data.settings.updateNotified = l.version;
      db.save();
      require('../mc/manager').notifyAll('panel', `CraftDock ${l.version} ist verfügbar`, 'Unter Einstellungen → Allgemein mit einem Klick aktualisieren.', {});
    }
  };
  setTimeout(tick, 60e3).unref();
  setInterval(tick, EVERY).unref();
}

module.exports = { status, check, start, setEnabled, boot, CURRENT };
