// Zeitzone des Panels (1.12.0): Alle Uhrzeiten in der Oberfläche gelten in der eingestellten Zone, damit sie zu
// Zeitplänen und Server-Logs passen. Nichts eingestellt = Zone des Geräts, wie bisher.
import { locale } from './i18n.js';

let zone = '';
const works = (tz) => { try { new Intl.DateTimeFormat('en', { timeZone: tz }); return true; } catch { return false; } };
export function setZone(tz) { zone = tz && works(tz) ? tz : ''; }
export const getZone = () => zone;
// Neue Browser melden umbenannte Zonen – die Liste und Java kennen die älteren Namen
const OLD = { 'Asia/Kolkata': 'Asia/Calcutta', 'Asia/Yangon': 'Asia/Rangoon', 'Asia/Kathmandu': 'Asia/Katmandu', 'Asia/Ho_Chi_Minh': 'Asia/Saigon', 'Europe/Kyiv': 'Europe/Kiev', 'America/Nuuk': 'America/Godthab', 'Atlantic/Faroe': 'Atlantic/Faeroe', 'Africa/Asmara': 'Africa/Asmera', 'Pacific/Chuuk': 'Pacific/Truk', 'Pacific/Pohnpei': 'Pacific/Ponape', 'Pacific/Kanton': 'Pacific/Enderbury', 'America/Atikokan': 'America/Coral_Harbour', 'America/Argentina/Buenos_Aires': 'America/Buenos_Aires', 'America/Argentina/Cordoba': 'America/Cordoba', 'America/Argentina/Mendoza': 'America/Mendoza', 'America/Argentina/Jujuy': 'America/Jujuy', 'America/Argentina/Catamarca': 'America/Catamarca', 'America/Indiana/Indianapolis': 'America/Indianapolis', 'America/Kentucky/Louisville': 'America/Louisville', 'Etc/UTC': 'UTC', 'Etc/GMT': 'UTC', GMT: 'UTC' };
export const listed = (tz) => OLD[tz] || tz;
export const deviceZone = () => { try { const tz = new Intl.DateTimeFormat().resolvedOptions().timeZone; return tz && works(tz) ? listed(tz) : 'UTC'; } catch { return 'UTC'; } };

const HMS = { hour: 'numeric', minute: '2-digit', second: '2-digit' };
// Formatierer merken: Eine Konsole mit 5000 Zeilen baut sich sonst spürbar langsamer auf
const made = new Map();
export function fmt(ts, opts = HMS, tz = zone) {
  const key = `${locale()}|${tz}|${JSON.stringify(opts)}`;
  let f = made.get(key);
  if (!f) {
    if (made.size > 1500) made.clear();
    made.set(key, f = new Intl.DateTimeFormat(locale(), tz ? { ...opts, timeZone: tz } : opts));
  }
  const d = new Date(ts);
  return isNaN(d) ? '–' : f.format(d);
}

// Abstand zur Weltzeit in Millisekunden zu einem Zeitpunkt
const formats = new Map();
export function offsetOf(ts, tz = zone) {
  if (!tz) return -new Date(ts).getTimezoneOffset() * 60e3;
  let f = formats.get(tz);
  if (!f) formats.set(tz, f = new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric' }));
  const p = {};
  for (const x of f.formatToParts(ts)) p[x.type] = +x.value;
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - Math.floor(ts / 1000) * 1000;
}
// Für viele Zeitpunkte: Umstellungen passieren nur zur vollen Viertelstunde
let cacheZone = null;
const cache = new Map();
function offset(ts) {
  if (cacheZone !== zone || cache.size > 20000) { cache.clear(); cacheZone = zone; }
  const k = Math.floor(ts / 900e3);
  let o = cache.get(k);
  if (o === undefined) cache.set(k, o = offsetOf(ts));
  return o;
}
const DAY = 864e5;
// Datum, dessen UTC-Felder die Ortszeit enthalten
export const local = (ts) => new Date(ts + offset(ts));
// Laufende Nummer des Kalendertags und Beginn eines Tages – auch an Zeitumstellungen richtig
export const dayNo = (ts) => Math.floor((ts + offset(ts)) / DAY);
export const dayTs = (no) => {
  const l = no * DAY, ts = l - offset(l - offset(l));
  return dayNo(ts) < no ? l - offset(ts) : ts; // Umstellung genau um Mitternacht (z. B. Kuba): Der Tag beginnt um 1 Uhr
};
export const fmtDay = (no, opts) => new Date(no * DAY).toLocaleDateString(locale(), { ...opts, timeZone: 'UTC' });
