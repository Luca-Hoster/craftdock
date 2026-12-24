'use strict';
// Bilder fremder Dienste über das Panel ausliefern (1.5.2, aus CraftDock Cloud 1.4.13/1.4.14): Minecraft-Köpfe (mc-heads.net) und
// Add-on-Bilder (cdn.modrinth.com). So ruft der Browser der Besucher keinen fremden Dienst mehr auf.
// Schutz:
// - nur angemeldete, freigeschaltete Konten (Route in app.js); begrenzt werden nur echte Abrufe bei fremden Diensten
//   (600 pro Minute und Konto) – Bilder aus dem Zwischenspeicher zählen nicht (1.7.0: große Modpacks liefen sonst ins Limit)
// - nur feste Adressen über https (ohne ?/#), Weiterleitungen nur auf dieselben Adressen, Ziel-IP darf nicht intern sein
// - nur PNG/JPEG/WebP/GIF (kein SVG), höchstens 8 MB (1.9.0, vorher 1 MB: jedes achte Bild in Mod-Beschreibungen ist größer)
// - nur bekannte große Bild-Anbieter (1.9.0: auch Imgur, GitHub, GitLab, CurseForge … für Mod-Beschreibungen). Eigene Seiten
//   einzelner Mod-Autoren bleiben mit Absicht draußen: sie sähen sonst die Adresse des Panels
// - höchstens 6 Abrufe gleichzeitig, gleiche Bilder werden gebündelt, Fehlschläge 5 Min. gemerkt
// - Zwischenspeicher nur im Arbeitsspeicher (max. 40 MB, 24 h) – nichts auf der Platte
const dns = require('dns').promises;
const net = require('net');
const https = require('https');
const auth = require('../core/auth');
const { UA } = require('../core/util');

// Muss zu IMG_HOSTS in web/js/ui.js passen
const HOSTS = new Set(['mc-heads.net', 'cdn.modrinth.com', 'i.imgur.com', 'github.com', 'raw.githubusercontent.com', 'user-images.githubusercontent.com',
  'gitlab.com', 'cdn.jsdelivr.net', 'media.forgecdn.net', 'i.postimg.cc', 'i.ibb.co']);
const PAGES = /^[a-z0-9-]+\.github\.io$/;
// Hierhin leitet github.com hochgeladene Bilder weiter – nur als Weiterleitung erlaubt, mit der Signatur in der Adresse
const REDIRECT_ONLY = /^(github-production-user-asset-[a-z0-9]+\.s3\.amazonaws\.com|(objects|private-user-images)\.githubusercontent\.com)$/;
const TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);
const MAX = 8 * 1048576;
const CACHE_BYTES = 40 * 1048576;
const TTL = 24 * 3600e3;
// Fehlschläge: Netz-Schluckauf nur 1,5 s merken – der Browser versucht es nach 2, 8 und 23 s erneut und lief sonst jedes Mal
// in den gemerkten Fehler (1.9.0). Endgültige Fehler (Bild gibt es nicht, falsche Art, zu groß) 10 Min.
const FAIL_TTL = 1500;
const GONE_TTL = 10 * 60e3;
const GONE = { gone: true };
const PARALLEL = 10;
const cache = new Map();    // url -> { t, type, buf }
const failed = new Map();   // url -> gesperrt bis
const inflight = new Map(); // url -> Promise
let cacheSize = 0;
let running = 0;
const queue = [];

// Normale Form: nur https, feste Hosts, Port 443, ohne Zugangsdaten, ohne ?/# (brauchen beide Dienste nicht)
function allowed(u) {
  try {
    const x = new URL(u);
    if (x.protocol !== 'https:' || !(HOSTS.has(x.hostname) || PAGES.test(x.hostname)) || x.username || x.password || (x.port && x.port !== '443')) return null;
    x.search = ''; x.hash = ''; x.port = '';
    if (x.hostname === 'github.com') x.pathname = x.pathname.replace(/^(\/[^/]+\/[^/]+)\/blob\//, '$1/raw/'); // Ansichtsseite -> Datei
    return x;
  } catch { return null; }
}
function allowedRedirect(u, from) {
  try {
    const x = new URL(u, from);
    if (from.hostname === 'github.com' && x.protocol === 'https:' && !x.port && !x.username && !x.password && REDIRECT_ONLY.test(x.hostname)) return x;
    return allowed(x.href);
  } catch { return null; }
}
// Interne Ziele ablehnen (z. B. falls eine der Domains einmal auf ein privates Netz zeigen sollte)
function privateIp(ip) {
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split('.').map(Number);
    return a === 10 || a === 127 || a === 0 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || a >= 224;
  }
  const v = ip.toLowerCase();
  if (v.startsWith('::ffff:')) return privateIp(v.slice(7));
  return v === '::1' || v === '::' || v.startsWith('fc') || v.startsWith('fd') || v.startsWith('fe8') || v.startsWith('fe9') || v.startsWith('fea') || v.startsWith('feb') || v.startsWith('ff');
}
// Ergebnis je Host 10 Min. merken (1.7.2): vorher eine DNS-Abfrage pro Bild – ein langsamer DNS-Server im Heimnetz
// (Pi-hole, AdGuard …) ließ die Icons so minutenlang warten. Gleichzeitige Prüfungen desselben Hosts werden gebündelt.
const HOST_TTL = 10 * 60e3;
// Die geprüften Adressen werden beim Abruf direkt verwendet (eigenes lookup) – so fragt auch der Verbindungsaufbau
// nicht erneut den DNS-Server, und es wird garantiert genau die geprüfte Adresse angesprochen.
const hostOk = new Map(); // host -> { t, addrs } | { p }
async function publicAddrs(host) {
  const c = hostOk.get(host);
  if (c && c.p) return c.p;
  if (c && Date.now() - c.t < HOST_TTL) return c.addrs;
  const p = dns.lookup(host, { all: true }).catch(() => []).then((addrs) => {
    const ok = addrs.length > 0 && addrs.every((x) => !privateIp(x.address));
    if (ok) hostOk.set(host, { t: Date.now(), addrs }); else hostOk.delete(host); // Fehlschläge nicht merken
    return ok ? addrs : null;
  });
  hostOk.set(host, { p });
  return p;
}
const agent = new https.Agent({ keepAlive: true, maxSockets: PARALLEL, timeout: 30e3 });
// Ein Abruf über https mit festen Adressen; liefert { status, headers, res }
function get(target, addrs, signal) {
  return new Promise((resolve, reject) => {
    const lookup = (hostname, opts, cb) => {
      if (typeof opts === 'function') { cb = opts; opts = {}; }
      const list = opts && opts.family ? addrs.filter((a) => a.family === opts.family) : addrs;
      if (!list.length) return cb(Object.assign(new Error('keine Adresse'), { code: 'ENOTFOUND' }));
      if (opts && opts.all) return cb(null, list);
      cb(null, list[0].address, list[0].family);
    };
    const req = https.get(target.href, { agent, lookup, signal, headers: { 'User-Agent': UA, Accept: 'image/png,image/webp,image/jpeg,image/gif' } }, (res) => resolve(res));
    req.on('error', reject);
  });
}
function put(url, entry) {
  const old = cache.get(url);
  if (old) { cacheSize -= old.buf.length; cache.delete(url); }
  cache.set(url, entry); cacheSize += entry.buf.length;
  for (const [k, v] of cache) { if (cacheSize <= CACHE_BYTES) break; cache.delete(k); cacheSize -= v.buf.length; }
}
setInterval(() => {
  const now = Date.now();
  for (const [k, v] of cache) if (now - v.t > TTL) { cache.delete(k); cacheSize -= v.buf.length; }
  for (const [k, until] of failed) if (now > until) failed.delete(k);
}, 10 * 60e3).unref();

// Begrenzte Zahl gleichzeitiger Abrufe
function slot() { return running < PARALLEL ? (running++, Promise.resolve()) : new Promise((r) => queue.push(r)); }
function release() { const next = queue.shift(); if (next) next(); else running--; }

async function fetchImage(start) {
  const ctl = new AbortController();
  let timer = setTimeout(() => ctl.abort(), 8000); // kurz halten: ein hängender Abruf blockiert sonst einen Platz
  try {
    let target = start;
    for (let hop = 0; target && hop < 3; hop++) {
      const addrs = await publicAddrs(target.hostname);
      if (!addrs) return null;
      const res = await get(target, addrs, ctl.signal);
      const drop = () => { try { res.resume(); res.destroy(); } catch {} };
      if (res.statusCode >= 300 && res.statusCode < 400) { drop(); target = allowedRedirect(res.headers.location || '', target); continue; }
      const type = String(res.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
      if (res.statusCode === 429 || res.statusCode >= 500) { drop(); return null; } // vorübergehend
      if (res.statusCode !== 200 || !TYPES.has(type) || Number(res.headers['content-length'] || 0) > MAX) { drop(); return GONE; }
      // Antwort ist da: großen Bildern bei langsamer Leitung mehr Zeit lassen (1.9.0)
      clearTimeout(timer); timer = setTimeout(() => ctl.abort(), 25000);
      const chunks = []; let n = 0;
      for await (const c of res) { n += c.length; if (n > MAX) { drop(); return GONE; } chunks.push(c); }
      return { type, buf: Buffer.concat(chunks, n) };
    }
    return null;
  } finally { clearTimeout(timer); }
}
// Ein Abruf je Bild, auch wenn viele gleichzeitig danach fragen
function load(key, target) {
  if (inflight.has(key)) return inflight.get(key);
  const p = (async () => {
    await slot();
    try {
      // Ein zweiter Versuch bei Netz-Schluckauf, bevor das Bild als fehlend gilt
      return (await fetchImage(target).catch(() => null)) || (await new Promise((r) => setTimeout(r, 400)).then(() => fetchImage(target)).catch(() => null));
    } finally { release(); }
  })().then((got) => {
    inflight.delete(key);
    if (got && !got.gone) { put(key, { t: Date.now(), ...got }); return got; }
    failed.set(key, Date.now() + (got ? GONE_TTL : FAIL_TTL));
    return null;
  });
  inflight.set(key, p);
  return p;
}

async function handler(req, res) {
  if (req.user.pending) return res.status(403).end();
  const target = allowed(String(req.query.u || ''));
  if (!target) return res.status(400).end();
  const key = target.href;
  let e = cache.get(key);
  if (!e || Date.now() - e.t > TTL) {
    if (Date.now() < (failed.get(key) || 0)) return res.status(404).end();
    if (!inflight.has(key)) { try { auth.rateLimit('img:' + req.user.id, 600, 60e3); } catch { return res.status(429).end(); } }
    const got = await load(key, target);
    if (!got) return res.status(404).end();
    e = cache.get(key) || { t: Date.now(), ...got };
  }
  res.setHeader('Content-Type', e.type);
  res.setHeader('Cache-Control', 'private, max-age=86400');
  res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
  res.end(e.buf);
}

module.exports = { handler, allowed, privateIp };
