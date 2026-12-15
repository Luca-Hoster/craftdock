'use strict';
// "Öffentlich machen" per Cloudflare Tunnel: Tunnel + DNS werden über die Cloudflare-API
// angelegt, cloudflared wird in data/bin geladen und vom Panel überwacht.
// Kein offener Port am Router nötig, HTTPS automatisch.
const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const os = require('os');
const { spawn } = require('child_process');
const P = require('./paths');
const db = require('./db');
const bus = require('./bus');
const { download, sleep } = require('./util');

const API = 'https://api.cloudflare.com/client/v4';
const BIN_DIR = path.join(P.data, 'bin');
const isWin = process.platform === 'win32';
const BIN = path.join(BIN_DIR, isWin ? 'cloudflared.exe' : 'cloudflared');

let proc = null;
let status = { state: 'off', connections: 0, log: [], error: null };
let restarts = 0;
let stopping = false;

function cf() { return db.data.settings.cloudflare || null; }
function log(line) {
  status.log.push({ t: Date.now(), line: String(line).slice(0, 400) });
  if (status.log.length > 200) status.log.shift();
  bus.emit('cloudflare', publicStatus());
}
function setState(s, extra = {}) { Object.assign(status, { state: s }, extra); bus.emit('cloudflare', publicStatus()); }

async function api(token, method, url, body) {
  const r = await fetch(API + url, {
    method, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(20000),
  });
  const j = await r.json().catch(() => ({}));
  if (!j.success) {
    const msg = (j.errors || []).map((e) => `${e.message} (${e.code})`).join(', ') || `HTTP ${r.status}`;
    throw Object.assign(new Error('Cloudflare: ' + msg), { status: 400 });
  }
  return j.result;
}

async function ensureBinary(onStep = () => {}) {
  if (fs.existsSync(BIN)) return BIN;
  const arch = os.arch() === 'arm64' ? 'arm64' : os.arch() === 'arm' ? 'arm' : 'amd64';
  const file = isWin ? 'cloudflared-windows-amd64.exe' : process.platform === 'darwin' ? null : `cloudflared-linux-${arch}`;
  if (!file) throw new Error('Auf diesem System bitte cloudflared manuell installieren');
  onStep('cloudflared wird heruntergeladen …');
  await download(`https://github.com/cloudflare/cloudflared/releases/latest/download/${file}`, BIN);
  if (!isWin) await fsp.chmod(BIN, 0o755);
  return BIN;
}

// Schritt-für-Schritt-Einrichtung; onStep meldet Fortschritt an die Oberfläche
async function setup({ apiToken, domain, subdomain, port, overwrite = false }, onStep = () => {}) {
  domain = String(domain || '').trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, '');
  subdomain = String(subdomain || '').trim().toLowerCase().replace(/\.$/, '');
  if (!apiToken || !domain) throw Object.assign(new Error('API-Token und Domain sind erforderlich'), { status: 400 });
  if (subdomain && !/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$/.test(subdomain)) throw Object.assign(new Error('Ungültige Subdomain'), { status: 400 });
  const hostname = subdomain ? `${subdomain}.${domain}` : domain;

  onStep('Token wird geprüft …', 10);
  const v = await api(apiToken, 'GET', '/user/tokens/verify').catch(async (e) => {
    // Account-Tokens verifizieren sich anders – Zonenzugriff reicht als Nachweis
    return null;
  });
  if (v && v.status !== 'active') throw Object.assign(new Error('Token ist nicht aktiv'), { status: 400 });

  onStep(`Domain ${domain} wird gesucht …`, 20);
  const zones = await api(apiToken, 'GET', `/zones?name=${encodeURIComponent(domain)}`);
  const zone = zones[0];
  if (!zone) throw Object.assign(new Error(`Domain "${domain}" wurde in diesem Cloudflare-Konto nicht gefunden (Token braucht Zone:Read + DNS:Edit)`), { status: 400 });
  const accountId = zone.account.id;

  onStep('DNS-Einträge werden geprüft …', 30);
  const existing = await api(apiToken, 'GET', `/zones/${zone.id}/dns_records?name=${encodeURIComponent(hostname)}`);
  const conflict = existing.find((r) => !(r.type === 'CNAME' && /cfargotunnel\.com$/.test(r.content)));
  if (conflict && !overwrite) {
    throw Object.assign(new Error(`Für ${hostname} existiert bereits ein ${conflict.type}-Eintrag (${conflict.content}). Mit „Überschreiben" ersetzen.`), { status: 409, conflict: true });
  }

  // Alten Tunnel wiederverwenden, wenn möglich
  const prev = cf();
  let tunnelId = prev && prev.accountId === accountId ? prev.tunnelId : null;
  if (tunnelId) {
    const t = await api(apiToken, 'GET', `/accounts/${accountId}/cfd_tunnel/${tunnelId}`).catch(() => null);
    if (!t || t.deleted_at) tunnelId = null;
  }
  if (!tunnelId) {
    onStep('Tunnel wird erstellt …', 45);
    const name = `craftdock-${os.hostname().toLowerCase().replace(/[^a-z0-9-]/g, '')}-${Date.now().toString(36)}`;
    const t = await api(apiToken, 'POST', `/accounts/${accountId}/cfd_tunnel`, { name, config_src: 'cloudflare' });
    tunnelId = t.id;
  } else onStep('Vorhandener Tunnel wird wiederverwendet …', 45);

  onStep('Tunnel-Routing wird konfiguriert …', 60);
  await api(apiToken, 'PUT', `/accounts/${accountId}/cfd_tunnel/${tunnelId}/configurations`, {
    config: { ingress: [{ hostname, service: `http://127.0.0.1:${port}`, originRequest: { noTLSVerify: true } }, { service: 'http_status:404' }] },
  });

  onStep(`DNS-Eintrag ${hostname} wird gesetzt …`, 70);
  const record = { type: 'CNAME', name: hostname, content: `${tunnelId}.cfargotunnel.com`, proxied: true, comment: 'CraftDock Panel' };
  for (const r of existing) {
    if (r.type === 'CNAME') continue;
    await api(apiToken, 'DELETE', `/zones/${zone.id}/dns_records/${r.id}`);
  }
  const cname = existing.find((r) => r.type === 'CNAME');
  if (cname) await api(apiToken, 'PUT', `/zones/${zone.id}/dns_records/${cname.id}`, record);
  else await api(apiToken, 'POST', `/zones/${zone.id}/dns_records`, record);

  const tunnelToken = await api(apiToken, 'GET', `/accounts/${accountId}/cfd_tunnel/${tunnelId}/token`);

  db.data.settings.cloudflare = { enabled: true, apiToken, accountId, zoneId: zone.id, tunnelId, tunnelToken, hostname, domain, subdomain, since: Date.now() };
  db.data.settings.publicUrl = `https://${hostname}`;
  db.save(true);

  await ensureBinary((m) => onStep(m, 80));
  onStep('Tunnel wird gestartet …', 90);
  await start();
  // Auf erste Verbindung warten
  for (let i = 0; i < 30 && status.connections === 0; i++) await sleep(1000);
  if (!status.connections) throw new Error('Tunnel wurde angelegt, konnte aber noch keine Verbindung aufbauen. Details im Tunnel-Log.');
  onStep('Fertig', 100);
  return { hostname, url: `https://${hostname}` };
}

async function start() {
  const c = cf();
  if (!c || !c.enabled || !c.tunnelToken) return;
  if (proc) return;
  await ensureBinary();
  stopping = false;
  setState('starting', { error: null, connections: 0 });
  proc = spawn(BIN, ['tunnel', '--no-autoupdate', '--metrics', '127.0.0.1:0', 'run', '--token', c.tunnelToken], { windowsHide: true });
  const onData = (d) => {
    for (const l of String(d).split(/\r?\n/).filter(Boolean)) {
      log(l.replace(c.tunnelToken, '***'));
      if (/Registered tunnel connection/i.test(l)) { status.connections++; restarts = 0; setState('connected'); }
      if (/Unregistered tunnel connection|Connection terminated/i.test(l)) { status.connections = Math.max(0, status.connections - 1); if (!status.connections) setState('reconnecting'); }
    }
  };
  proc.stdout.on('data', onData);
  proc.stderr.on('data', onData);
  proc.on('close', async (code) => {
    proc = null;
    status.connections = 0;
    if (stopping) return setState('off');
    setState('error', { error: `cloudflared beendet (Code ${code})` });
    restarts++;
    await sleep(Math.min(60e3, 2000 * restarts));
    if (!stopping && cf() && cf().enabled) start().catch(() => {});
  });
}

async function stop() {
  stopping = true;
  if (proc) { proc.kill(); await sleep(500); }
  proc = null;
  setState('off', { connections: 0 });
}

async function disable({ removeRemote = false } = {}) {
  await stop();
  const c = cf();
  if (!c) return;
  if (removeRemote && c.apiToken) {
    try {
      const recs = await api(c.apiToken, 'GET', `/zones/${c.zoneId}/dns_records?name=${encodeURIComponent(c.hostname)}`);
      for (const r of recs) if (r.type === 'CNAME' && r.content.includes(c.tunnelId)) await api(c.apiToken, 'DELETE', `/zones/${c.zoneId}/dns_records/${r.id}`);
      await api(c.apiToken, 'DELETE', `/accounts/${c.accountId}/cfd_tunnel/${c.tunnelId}`).catch(() => {});
    } catch {}
    db.data.settings.cloudflare = null;
  } else {
    c.enabled = false;
  }
  db.data.settings.publicUrl = '';
  db.save();
}

async function enable() {
  const c = cf();
  if (!c) throw new Error('Noch nicht eingerichtet');
  c.enabled = true;
  db.data.settings.publicUrl = `https://${c.hostname}`;
  db.save();
  await start();
}

function publicStatus() {
  const c = cf();
  return {
    configured: !!c, enabled: !!(c && c.enabled), hostname: c && c.hostname, domain: c && c.domain, subdomain: c && c.subdomain,
    since: c && c.since, state: status.state, connections: status.connections, error: status.error, log: status.log.slice(-60),
  };
}

module.exports = { setup, start, stop, disable, enable, publicStatus };
