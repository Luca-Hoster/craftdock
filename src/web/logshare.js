'use strict';
// Logs teilen – auf dem eigenen Panel statt bei einem fremden Dienst (1.5.2, ersetzt mclo.gs; übernommen aus
// CraftDock Cloud 1.4.13/1.4.14).
// - Link /log/<id> mit langer Zufalls-ID (128 Bit), ohne Anmeldung lesbar (zum Weitergeben an Helfer)
// - vor dem Speichern: Steuerzeichen raus, IP-Adressen und Passwörter/Schlüssel ausgeblendet (Muster hier, dazu ersetzt
//   routes-servers.js das RCON-Passwort des Servers wörtlich)
// - Ablauf 1 h / 24 h / 7 Tage, Ersteller, Server-Besitzer und Admins können vorher löschen
// - Grenzen: 2 MB pro Log, je 5 aktive pro Konto und pro Server (ältester macht Platz), 500 MB insgesamt (dann wird
//   nichts Fremdes verdrängt, sondern abgelehnt), 10 neue Links je Konto in 10 Min., eins gleichzeitig
// - die Seite wird beim Teilen EINMAL erzeugt (höchstens 20 000 Zeilen, Rest über „Herunterladen“) und danach nur noch
//   ausgeliefert – kein Neuaufbau pro Aufruf; Aufrufe je IP begrenzt
// - kein Datengrab: Aufräumen alle 10 Min. – abgelaufen, Server/Konto weg oder Recht entzogen, Reste ohne Gegenstück
// Ablage: data/logshare/<id>.json (Angaben) + <id>.log (Text) + <id>.html (fertige Zeilen). Nichts davon in db.json.
const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const crypto = require('crypto');
const P = require('../core/paths');
const db = require('../core/db');
const auth = require('../core/auth');
const { HttpError } = require('../core/util');
const { tr } = require('../core/i18n');
const isEn = () => db.data.settings.lang === 'en'; // öffentliche Seite in der Panel-Standardsprache
const num = (n) => n.toLocaleString(isEn() ? 'en-US' : 'de-DE');

const DIR = path.join(P.data, 'logshare');
const MAX_BYTES = 2 * 1048576;
const MAX_LINES = 20000;
const PER_USER = 5;
const PER_SERVER = 5;
const TOTAL_BYTES = 500 * 1048576;
const DURATIONS = { 1: 3600e3, 24: 24 * 3600e3, 168: 7 * 24 * 3600e3 };
const ID_RE = /^[A-Za-z0-9_-]{22}$/;
const busy = new Set(); // Konten, die gerade teilen (eins gleichzeitig)

fs.mkdirSync(DIR, { recursive: true });
const metaFile = (id) => path.join(DIR, id + '.json');
const logFile = (id) => path.join(DIR, id + '.log');
const htmlFile = (id) => path.join(DIR, id + '.html');

// ---------- Ausblenden ----------
// IPv4 (nicht nach „v“/„Version“ – Versionsnummern), IPv4 in IPv6 (::ffff:1.2.3.4) zuerst, IPv6 ab 3 Gruppen (Uhrzeiten
// wie 12:34:56 haben nur zwei). Schlüssel/Werte: password, pass, pwd, secret, token, key … auch mit Vorsilbe
// (access_token, client_secret), in JSON-Schreibweise ("password": "…") und mit '…'/"…" (auch mit Leerzeichen).
const OCT = '(?:25[0-5]|2[0-4]\\d|1\\d\\d|[1-9]?\\d)';
const V4 = `${OCT}\\.${OCT}\\.${OCT}\\.${OCT}`;
const IPV4 = new RegExp(`(?<![\\w.])(?<!(?:v|V|ersion |ersion: ))${V4}(?![\\w.]*\\d)`, 'g');
const MAPPED = new RegExp(`(?<![\\w:])(?:0{0,4}:){0,5}:?ffff:${V4}(?![\\w.]*\\d)`, 'gi');
const IPV6 = /(?<![\w:])(?:(?:[0-9a-fA-F]{1,4}:){3,7}[0-9a-fA-F]{1,4}|(?:[0-9a-fA-F]{1,4}:){1,6}:(?:[0-9a-fA-F]{1,4}(?::[0-9a-fA-F]{1,4}){0,5})?|::(?:[0-9a-fA-F]{1,4}:){1,6}[0-9a-fA-F]{1,4})(?![\w:])/g;
const KEY = '(?:[A-Za-z0-9]+[._-])*(?:rcon[._-]?password|password|passwort|passwd|pass|pwd|secret|token|api[._-]?key|auth[._-]?key|authkey|private[._-]?key|access[._-]?key|webhook)';
const SECRET_Q = new RegExp(`(?<![A-Za-z0-9])(["']?)(${KEY})\\1(\\s*[=:]\\s*)(["'])([^"'\\n]{1,200})\\4`, 'gi');
const SECRET = new RegExp(`(?<![A-Za-z0-9])(["']?)(${KEY})\\1(\\s*[=:]\\s*)(?!["'])([^\\s"',]{3,})`, 'gi');
const BEARER = /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/g;
const URL_CRED = /(\b[a-z][a-z0-9+.-]*:\/\/)([^\s:/@]+):([^\s@/]+)@/gi;
const WEBHOOK = /(https?:\/\/(?:[a-z]+\.)?discord(?:app)?\.com\/api\/webhooks\/\d+\/)[A-Za-z0-9_-]+/gi;
const LOGIN_CMD = /(\/(?:login|l|register|reg|changepassword|changepw|cp|passwort|password)\b)[^\n]*/gi;
const KEY_UUID = /\b((?:auth)?key\b[^\n]{0,20}?)[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
function redact(text) {
  return String(text)
    // eslint-disable-next-line no-control-regex
    .replace(/\r/g, '').replace(/[\x00-\x08\x0b-\x1f\x7f]/g, '')
    .replace(WEBHOOK, '$1***')
    .replace(URL_CRED, '$1$2:***@')
    .replace(BEARER, '$1 ***')
    .replace(SECRET_Q, (_m, q, k, sep, vq) => `${q}${k}${q}${sep}${vq}***${vq}`)
    .replace(SECRET, (_m, q, k, sep) => `${q}${k}${q}${sep}***`)
    .replace(KEY_UUID, '$1***')
    .replace(LOGIN_CMD, '$1 ***')
    .replace(MAPPED, '[IP ausgeblendet]')
    .replace(IPV6, (m) => (/[a-fA-F]/.test(m) || m.split(':').length > 3 ? '[IP ausgeblendet]' : m))
    .replace(IPV4, '[IP ausgeblendet]');
}

// ---------- Ablage ----------
async function readMeta(id) {
  try { return JSON.parse(await fsp.readFile(metaFile(id), 'utf8')); } catch { return null; }
}
async function all() {
  const out = [];
  for (const f of await fsp.readdir(DIR).catch(() => [])) {
    const m = /^(.+)\.json$/.exec(f);
    if (!m || !ID_RE.test(m[1])) continue;
    const meta = await readMeta(m[1]);
    if (meta) out.push(meta);
  }
  return out;
}
async function remove(id) {
  await fsp.rm(htmlFile(id), { force: true });
  await fsp.rm(logFile(id), { force: true });
  await fsp.rm(metaFile(id), { force: true });
}
const esc = (t) => String(t).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

// Darf dieser Link (noch) gezeigt werden? Server und Ersteller gibt es noch, Ersteller darf die Konsole noch lesen
function stillAllowed(m) {
  if (!m || m.expires <= Date.now()) return false;
  const u = db.data.users.find((x) => x.id === m.userId);
  return !!(u && db.data.servers.some((s) => s.id === m.sid) && auth.has(u, 'console.read', m.sid));
}

// Neues geteiltes Log anlegen – content = Log-Datei bzw. Konsole, user = Ersteller
async function create({ sid, serverName, user, content, source, hours }) {
  auth.rateLimit('logshare:' + user.id, 10, 10 * 60e3);
  if (busy.has(user.id)) throw new HttpError(429, 'Es wird gerade schon ein Log geteilt – bitte kurz warten');
  busy.add(user.id);
  try {
    const dur = DURATIONS[Number(hours)] || DURATIONS[24];
    let text = redact(content || '');
    if (!text.trim()) throw new HttpError(400, 'Das Log ist leer – es gibt noch nichts zu teilen');
    let buf = Buffer.from(text, 'utf8');
    if (buf.length > MAX_BYTES) {
      buf = buf.subarray(buf.length - MAX_BYTES);
      const nl = buf.indexOf(10);
      buf = nl >= 0 ? buf.subarray(nl + 1) : buf;
      text = tr('[… gekürzt – nur die letzten 2 MB …]') + '\n' + buf.toString('utf8');
      buf = Buffer.from(text, 'utf8');
    }
    // Platz VOR dem Schreiben schaffen: je Konto und je Server höchstens 5 (ältester des Kontos bzw. Servers geht)
    const metas = (await all()).sort((a, b) => a.created - b.created);
    const mine = metas.filter((m) => m.userId === user.id);
    const over = mine.slice(0, Math.max(0, mine.length - PER_USER + 1));
    // Begrenzter API-Schlüssel: nie Links von Servern verdrängen, die er nicht steuern darf (1.11.0)
    if (user.key && over.some((m) => !auth.has(user, 'view', m.sid))) throw new HttpError(409, 'Zu viele geteilte Logs – bitte erst alte Links löschen');
    for (const m of over) await remove(m.id);
    const onServer = (await all()).filter((m) => m.sid === sid).sort((a, b) => a.created - b.created);
    for (const m of onServer.slice(0, Math.max(0, onServer.length - PER_SERVER + 1))) await remove(m.id);
    const total = (await all()).reduce((a, m) => a + (m.size || 0), 0);
    if (total + buf.length > TOTAL_BYTES) throw new HttpError(507, 'Der Speicher für geteilte Logs ist gerade voll – bitte später erneut versuchen');
    // Seite einmal vorbereiten (höchstens 20 000 Zeilen anzeigen – der Rest über „Herunterladen“)
    const lines = text.split('\n');
    if (lines.length && lines[lines.length - 1] === '') lines.pop();
    const shown = lines.length > MAX_LINES ? lines.slice(lines.length - MAX_LINES) : lines;
    const body = (lines.length > MAX_LINES ? `<span class="cut">${esc(tr(`[… ${num(lines.length - MAX_LINES)} ältere Zeilen nur im Download …]`))}</span>` : '')
      + shown.map((l) => `<span>${esc(l) || ' '}</span>`).join('');
    const id = crypto.randomBytes(16).toString('base64url');
    const meta = { id, sid, serverName: String(serverName || '').slice(0, 64), userId: user.id, created: Date.now(), expires: Date.now() + dur, size: buf.length, lines: lines.length, source: source === 'console' ? 'console' : 'file' };
    await fsp.writeFile(logFile(id), buf, { mode: 0o600 });
    await fsp.writeFile(htmlFile(id), body, { mode: 0o600 });
    await fsp.writeFile(metaFile(id), JSON.stringify(meta), { mode: 0o600 });
    return meta;
  } finally { busy.delete(user.id); }
}

async function listFor(sid) {
  return (await all()).filter((m) => m.sid === sid && m.expires > Date.now()).sort((a, b) => b.created - a.created);
}

// Aufräumen: abgelaufen, Server/Konto weg bzw. Recht entzogen, Reste ohne Gegenstück, dann Gesamtgrenze
async function sweep() {
  const now = Date.now();
  const keep = [];
  for (const m of await all()) {
    if (!stillAllowed(m) || !fs.existsSync(logFile(m.id)) || !fs.existsSync(htmlFile(m.id))) await remove(m.id).catch(() => {});
    else keep.push(m);
  }
  const ids = new Set(keep.map((m) => m.id));
  for (const f of await fsp.readdir(DIR).catch(() => [])) {
    const id = f.replace(/\.(json|log|html)$/, '');
    if (!ids.has(id)) {
      const st = await fsp.stat(path.join(DIR, f)).catch(() => null);
      // Halb geschriebene Sätze erst nach einer Minute anfassen
      if (st && now - st.mtimeMs > 60e3) await fsp.rm(path.join(DIR, f), { recursive: true, force: true }).catch(() => {});
    }
  }
  let total = keep.reduce((a, m) => a + (m.size || 0), 0);
  for (const m of keep.sort((a, b) => a.created - b.created)) {
    if (total <= TOTAL_BYTES) break;
    await remove(m.id).catch(() => {});
    total -= m.size || 0;
  }
}
// Sofort aufräumen, z. B. nach Server- oder Kontolöschung
const sweepSoon = () => setTimeout(() => sweep().catch(() => {}), 500).unref();
function start() {
  setTimeout(() => sweep().catch(() => {}), 20e3).unref();
  setInterval(() => sweep().catch(() => {}), 10 * 60e3).unref();
}

// ---------- Öffentliche Seite /log/<id> ----------
function left(ms) {
  const m = Math.max(1, Math.round(ms / 60e3));
  const en = isEn();
  if (m < 60) return en ? `${m} minute${m === 1 ? '' : 's'}` : `${m} Minute${m === 1 ? '' : 'n'}`;
  const h = Math.round(m / 60);
  if (h < 48) return en ? `${h} hour${h === 1 ? '' : 's'}` : `${h} Stunde${h === 1 ? '' : 'n'}`;
  return en ? `${Math.round(h / 24)} days` : `${Math.round(h / 24)} Tagen`;
}
// Kleine Hinweis-Seite (abgelaufen, zu viele Aufrufe) – ohne Skripte, strenge CSP
function notice(res, status, title, text, name) {
  title = tr(title); text = tr(text);
  res.setHeader('X-Robots-Tag', 'noindex, nofollow');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'");
  return res.status(status).type('html').send(`<!doctype html><html lang="${isEn() ? 'en' : 'de'}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)} – ${esc(name)}</title><meta name="robots" content="noindex,nofollow">
<style>*{box-sizing:border-box}html,body{margin:0;height:100%}body{display:grid;place-items:center;padding:20px;font-family:system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;color:#f5f5f7;background:#1c1c1e;-webkit-font-smoothing:antialiased}
.card{max-width:440px;text-align:center;padding:32px 28px;border-radius:20px;background:#2c2c2e;box-shadow:0 0 0 1px rgba(255,255,255,.06)}
.card img{width:44px;height:44px;margin-bottom:10px}h1{font-size:20px;margin:0 0 8px;letter-spacing:-.02em}p{margin:0;color:#a1a1a6;line-height:1.5;font-size:14.5px}
.foot{margin-top:18px;font-size:12px;color:#6e6e73}</style></head><body><div class="card">${logoTag()}<h1>${esc(title)}</h1><p>${esc(text)}</p><div class="foot">${esc(tr('Geteilte Logs von {0}').replace('{0}', name))}</div></div></body></html>`);
}
async function serve(req, res) {
  const name = db.data.settings.panelName || 'CraftDock';
  const gone = (status = 404) => notice(res, status, 'Log nicht mehr verfügbar', 'Geteilte Logs werden nach Ablauf automatisch gelöscht – oder der Link wurde schon entfernt. Bitte um einen neuen Link.', name);
  try { auth.rateLimit('logview:' + req.ip, 60, 60e3); } catch { return notice(res, 429, 'Zu viele Aufrufe', 'Bitte einen Moment warten und dann erneut laden.', name); }
  const id = String(req.params.id || '');
  const raw = req.params.raw === 'raw';
  const meta = ID_RE.test(id) ? await readMeta(id) : null;
  if (!stillAllowed(meta)) { if (meta) remove(id).catch(() => {}); return gone(); }
  res.setHeader('X-Robots-Tag', 'noindex, nofollow');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Cache-Control', 'no-store');
  if (raw) {
    res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    if (req.query.download) res.setHeader('Content-Disposition', `attachment; filename="log-${id.slice(0, 8)}.txt"`);
    const st = fs.createReadStream(logFile(id));
    st.on('error', () => { if (!res.headersSent) gone(); else res.destroy(); });
    return st.pipe(res);
  }
  let body;
  try { body = await fsp.readFile(htmlFile(id), 'utf8'); } catch { return gone(); }
  const nonce = crypto.randomBytes(12).toString('base64');
  const lines = Number(meta.lines) || 0;
  const html = `<!doctype html><html lang="${isEn() ? 'en' : 'de'}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(tr('Geteiltes Log'))} – ${esc(name)}</title><meta name="robots" content="noindex,nofollow">
<style>
*{box-sizing:border-box}html,body{margin:0}
body{font-family:system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;color:#f5f5f7;background:#1c1c1e;-webkit-font-smoothing:antialiased}
header{position:sticky;top:0;z-index:2;display:flex;flex-wrap:wrap;align-items:center;gap:10px 16px;padding:14px 20px;background:rgba(28,28,30,.94);backdrop-filter:blur(8px);border-bottom:1px solid rgba(255,255,255,.08)}
.brand{display:flex;align-items:center;gap:9px;font-weight:680;font-size:15px;letter-spacing:-.02em}
.brand img{width:24px;height:24px}
.info{flex:1 1 240px;min-width:0;font-size:13px;color:#a1a1a6;line-height:1.45}
.info b{color:#f5f5f7;font-weight:620}
.acts{display:flex;gap:8px;flex-wrap:wrap}
.btn{display:inline-flex;align-items:center;height:36px;padding:0 14px;border-radius:10px;font:inherit;font-weight:620;font-size:13.5px;color:#f5f5f7;text-decoration:none;background:#2c2c2e;border:0;box-shadow:inset 0 0 0 1px rgba(255,255,255,.1);cursor:pointer}
.btn:hover{background:#3a3a3c}.btn.primary{background:#0a84ff;color:#fff;box-shadow:none}.btn.primary:hover{background:#409cff}
main{padding:12px 0 40px}
pre{margin:0;font:12.5px/1.6 ui-monospace,"Cascadia Mono",Consolas,monospace;color:#d1d1d6;counter-reset:l;white-space:pre-wrap;word-break:break-word}
pre span{display:block;padding:0 20px 0 68px;position:relative;min-height:1.6em}
pre span::before{counter-increment:l;content:counter(l);position:absolute;left:0;width:52px;text-align:right;color:#6e6e73;user-select:none}
pre span.cut{color:#a1a1a6;font-style:italic}pre span.cut::before{content:"";counter-increment:none}
pre span:hover{background:rgba(10,132,255,.08)}
@media (max-width:640px){header{padding:12px 14px}pre{font-size:11.5px}pre span{padding:0 12px 0 50px}pre span::before{width:38px}}
</style></head><body>
<header><div class="brand">${logoTag()}<span>${esc(name)}</span></div>
<div class="info"><b>${esc(tr('Geteiltes Log'))}</b>${meta.serverName ? ` · ${esc(meta.serverName)}` : ''} · ${esc(tr(`${num(lines)} Zeilen`))}<br>${esc(tr(`Wird in ${left(meta.expires - Date.now())} automatisch gelöscht`))} · ${esc(tr('IP-Adressen und Passwörter wurden ausgeblendet'))}</div>
<div class="acts"><button class="btn primary" id="cp" type="button">${esc(tr('Kopieren'))}</button><a class="btn" href="/log/${id}/raw?download=1">${esc(tr('Herunterladen'))}</a></div></header>
<main><pre id="log">${body}</pre></main>
<script nonce="${nonce}">(function(){var T=${JSON.stringify({ copy: tr('Kopieren'), done: tr('Kopiert'), sel: tr('Bitte markieren und kopieren') }).replace(/</g, '\\u003c')};var b=document.getElementById('cp'),pre=document.getElementById('log');
function lines(){return Array.prototype.filter.call(pre.children,function(s){return s.className!=='cut'}).map(function(s){return s.textContent}).join('\\n')}
function show(t){b.textContent=t;setTimeout(function(){b.textContent=T.copy},2200)}
function fallback(t){var ta=document.createElement('textarea');ta.value=t;ta.setAttribute('readonly','');ta.style.cssText='position:fixed;top:0;left:0;opacity:0';document.body.appendChild(ta);ta.select();var ok=false;try{ok=document.execCommand('copy')}catch(e){}ta.remove();show(ok?T.done:T.sel)}
b.addEventListener('click',function(){var t=lines();if(navigator.clipboard&&window.isSecureContext){navigator.clipboard.writeText(t).then(function(){show(T.done)},function(){fallback(t)})}else fallback(t)})})();</script>
</body></html>`;
  res.setHeader('Content-Security-Policy', `default-src 'none'; style-src 'unsafe-inline'; img-src data:; script-src 'nonce-${nonce}'; connect-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`);
  return res.status(200).type('html').send(html);
}
let logoCache = null;
function logoTag() {
  if (logoCache === null) {
    try { logoCache = `<img src="data:image/svg+xml;base64,${fs.readFileSync(path.join(P.web, 'img', 'logo.svg')).toString('base64')}" alt="">`; } catch { logoCache = ''; }
  }
  return logoCache;
}

// Ersteller, Besitzer des Servers und Admins dürfen löschen – Team-Mitglieder nur ihre eigenen Links
function mayDelete(user, m, reg) {
  return m.userId === user.id || auth.isAdmin(user) || (reg && reg.ownerId === user.id);
}

module.exports = { create, listFor, remove, readMeta, sweep, sweepSoon, start, serve, redact, mayDelete, DURATIONS };
