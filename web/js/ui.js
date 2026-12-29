import { icon } from './icons.js';
import { t, getLang, locale } from './i18n.js';
import { fmt } from './zone.js';
export { t };
// Texte in diesen Attributen werden übersetzt (1.7.0)
const T_ATTRS = new Set(['title', 'placeholder', 'aria-label', 'label', 'alt']);

// ---------- DOM ----------
// h('div.card#id', {onclick, style, ...}, ...kinder)
export function h(sel, attrs, ...children) {
  if (attrs == null || typeof attrs !== 'object' || attrs instanceof Node || Array.isArray(attrs)) { children.unshift(attrs); attrs = {}; }
  const m = sel.match(/^([a-z0-9-]+)?((?:[.#][\w-]+)*)$/i);
  const el = document.createElement((m && m[1]) || 'div');
  if (m && m[2]) for (const part of m[2].match(/[.#][\w-]+/g)) part[0] === '.' ? el.classList.add(part.slice(1)) : (el.id = part.slice(1));
  for (const [k, v] of Object.entries(attrs)) {
    if (v == null || v === false) continue;
    if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2).toLowerCase(), v);
    else if (k === 'style' && typeof v === 'object') Object.assign(el.style, v);
    else if (k === 'html') el.innerHTML = typeof v === 'string' ? t(v) : v;
    else if (k === 'rawHtml') el.innerHTML = v; // ohne Übersetzung (Konsole, Mod-Beschreibungen, Grafiken)
    else if (k === 'class') el.className += ' ' + v;
    else if (k === 'dataset') Object.assign(el.dataset, v);
    else if (k === 'value' && el.localName === 'textarea') el.value = v; // als Attribut hätte es keine Wirkung (1.10.0)
    else if (k in el && typeof v !== 'string' && k !== 'list') el[k] = v;
    else if (v === true) el.setAttribute(k, '');
    else el.setAttribute(k, T_ATTRS.has(k) && typeof v === 'string' ? t(v) : v);
  }
  append(el, children);
  return el;
}
function append(el, children) {
  for (const c of children.flat(Infinity)) {
    if (c == null || c === false || c === true) continue;
    el.appendChild(c instanceof Node ? c : document.createTextNode(typeof c === 'string' ? t(c) : String(c)));
  }
}
export const frag = (...c) => { const f = document.createDocumentFragment(); append(f, c); return f; };
export const ic = (name, cls) => { const s = document.createElement('span'); s.style.display = 'contents'; s.innerHTML = icon(name, cls); return s.firstChild; };
export const $ = (s, root = document) => root.querySelector(s);
export const $$ = (s, root = document) => [...root.querySelectorAll(s)];
export const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
export function clear(el) { while (el.firstChild) el.removeChild(el.firstChild); return el; }
export function mount(el, ...c) { clear(el); append(el, c); return el; }

// ---------- Formatierung ----------
export function bytes(n, d = 1) {
  if (n == null || isNaN(n)) return '–';
  const u = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0;
  while (Math.abs(n) >= 1024 && i < u.length - 1) { n /= 1024; i++; }
  const v = n.toFixed(i === 0 ? 0 : n < 10 ? d + 1 : d);
  return `${getLang() === 'en' ? v : v.replace('.', ',')} ${u[i]}`;
}
export const num = (n, d = 0) => (n == null || isNaN(n) ? '–' : Number(n).toLocaleString(locale(), { minimumFractionDigits: d, maximumFractionDigits: d }));
export function duration(ms, short = false) {
  if (ms == null) return '–';
  const s = Math.floor(ms / 1000);
  const d = Math.floor(s / 86400), hr = Math.floor((s % 86400) / 3600), m = Math.floor((s % 3600) / 60), sec = s % 60;
  const en = getLang() === 'en';
  if (d) return short ? `${d}${en ? 'd' : 'T'} ${hr}h` : en ? `${d} d ${hr} h` : `${d} T ${hr} Std`;
  if (hr) return short ? `${hr}h ${m}m` : `${hr} ${en ? 'h' : 'Std'}${m ? ` ${m} ${en ? 'min' : 'Min'}` : ''}`;
  if (m) return short ? `${m}m ${sec}s` : `${m} ${en ? 'min' : 'Min'} ${sec ? sec + ' s' : ''}`.trim();
  return `${sec} s`;
}
export function ago(t) {
  const en = getLang() === 'en';
  if (!t) return en ? 'never' : 'nie';
  const s = Math.round((Date.now() - t) / 1000);
  if (s < 0) return 'in ' + duration(-s * 1000, true);
  if (s < 10) return en ? 'just now' : 'gerade eben';
  const v = s < 60 ? [s, 's', 's'] : s < 3600 ? [Math.floor(s / 60), 'Min', 'min'] : s < 86400 ? [Math.floor(s / 3600), 'Std', 'h'] : s < 7 * 86400 ? [Math.floor(s / 86400), 'T', 'd'] : null;
  if (v) return en ? `${v[0]} ${v[2]} ago` : `vor ${v[0]} ${v[1]}`;
  return dateStr(t);
}
export const dateStr = (t) => fmt(t, { day: '2-digit', month: '2-digit', year: 'numeric' });
export const dateTime = (t) => fmt(t, { day: '2-digit', month: '2-digit', year: '2-digit', hour: '2-digit', minute: '2-digit' });
export const timeStr = (t, sec = false) => fmt(t, { hour: '2-digit', minute: '2-digit', second: sec ? '2-digit' : undefined });
export function debounce(fn, ms = 250) { let t; return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); }; }

// ---------- Toasts ----------
let toastBox;
const TOAST_KIND = { success: ['success', 'var(--green)'], error: ['error', 'var(--red)'], warn: ['warn', 'var(--orange)'], info: ['info', 'var(--accent)'] };
export function toast(title, body = '', kind = 'info', ms = 4200) {
  if (!toastBox) { toastBox = h('div.toasts'); document.body.append(toastBox); }
  const [ico, color] = TOAST_KIND[kind] || TOAST_KIND.info;
  const t = h('div.toast', {}, h('div.t-icon', { style: { background: color } }, ic(ico)), h('div.grow', {}, h('div.t-title', {}, title), body ? h('div.t-body', {}, body) : null));
  const close = () => { t.classList.add('out'); setTimeout(() => t.remove(), 300); };
  t.onclick = close;
  toastBox.prepend(t);
  if (toastBox.children.length > 5) toastBox.lastChild.remove();
  setTimeout(close, ms);
  return close;
}
export const toastError = (e, title = 'Fehler') => toast(title, e && e.message ? e.message : String(e), 'error', 6500);

// ---------- Sheets (Dialoge) ----------
const openSheets = [];
export function sheet({ title, subtitle, body, foot, size = '', onClose, dismissable = true, icon: ico, dirty } = {}) {
  const overlay = h('div.overlay');
  const el = h('div.sheet' + (size ? '.' + size : ''));
  const close = (v) => {
    if (overlay.classList.contains('closing')) return;
    overlay.classList.add('closing');
    openSheets.splice(openSheets.indexOf(api), 1);
    setTimeout(() => overlay.remove(), 220);
    onClose && onClose(v);
  };
  // dirty(): Eingaben im Fenster nicht durch einen Klick daneben oder Escape verlieren (1.12.2)
  const tryClose = async () => {
    if (dirty && dirty() && !(await confirm({ title: 'Änderungen verwerfen?', text: 'Du hast etwas geändert und noch nicht gespeichert.', ok: 'Verwerfen', cancel: 'Weiter bearbeiten', danger: true }))) return;
    close();
  };
  const api = { el, overlay, close, tryClose, body: null, foot: null, setBusy: (b) => el.classList.toggle('busy', b) };
  if (title) el.append(h('div.sheet-head', {}, ico ? h('div.card-title-icon', { style: { background: 'var(--accent)', width: '34px', height: '34px', borderRadius: '9px' } }, ic(ico)) : null, h('div.grow', {}, h('h2', {}, title), subtitle ? h('p', {}, subtitle) : null)));
  api.body = h('div.sheet-body', {}, typeof body === 'function' ? body(api) : body);
  el.append(api.body);
  if (foot !== null) {
    api.foot = h('div.sheet-foot', {}, typeof foot === 'function' ? foot(api) : foot || h('button.btn', { onclick: () => close() }, 'Schließen'));
    el.append(api.foot);
  }
  overlay.append(el);
  overlay.addEventListener('mousedown', (e) => { if (e.target === overlay && dismissable) tryClose(); });
  document.body.append(overlay);
  openSheets.push(api);
  setTimeout(() => { const f = el.querySelector('[autofocus], input:not([type=hidden]):not([disabled]), textarea'); if (f) f.focus(); else if (!el.contains(document.activeElement)) { el.tabIndex = -1; el.focus({ preventScroll: true }); } }, 60); // ohne Eingabefeld: Fenster selbst, damit Tab/Enter nicht dahinter landen
  return api;
}
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && openSheets.length && !document.querySelector('.menu, .spotlight-overlay')) openSheets[openSheets.length - 1].tryClose();
});

// Dialog-/Beschreibungstexte: nur <b>, <i>, <br> und <code> erlaubt – alles andere wird als Text angezeigt.
// Schützt vor eingeschleustem HTML über Namen (Server, Dateien, Spieler, Benutzer).
export function safeHtml(str) {
  const e = String(str).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  return e.replace(/&lt;(\/?)(b|i|code)&gt;/g, '<$1$2>').replace(/&lt;br\s*\/?&gt;/g, '<br>');
}

// macOS-Warndialog
export function confirm({ title, text = '', ok = 'OK', cancel = 'Abbrechen', danger = false, icon: ico = danger ? 'warn' : 'info', input, inputLabel, inputPlaceholder, inputType = 'text', check } = {}) {
  return new Promise((resolve) => {
    let field, checkbox;
    const s = sheet({
      size: 'alert-sheet', dismissable: true, foot: null,
      onClose: (v) => resolve(v === undefined ? false : v),
      body: (api) => {
        const btnOk = h('button.btn' + (danger ? '.red' : '.primary'), {
          onclick: () => {
            if (input && input.required && !field.value) { field.focus(); return; }
            if (input && input.match && field.value !== input.match) { field.classList.add('shake'); field.focus(); return; }
            api.close(input ? { value: field.value, checked: checkbox ? checkbox.checked : undefined } : checkbox ? { checked: checkbox.checked } : true);
          },
        }, ok);
        if (input) {
          field = h('input.input', { type: inputType, placeholder: inputPlaceholder || '', autofocus: true, value: input.value || '', autocomplete: inputType === 'password' ? 'current-password' : 'off' });
          field.addEventListener('keydown', (e) => e.key === 'Enter' && btnOk.click());
        }
        if (check) checkbox = h('input', { type: 'checkbox', checked: !!check.value });
        return frag(
          h('div.alert-icon', { style: { background: danger ? 'var(--red)' : 'var(--accent)' } }, ic(ico)),
          h('h2', {}, title),
          text ? h('p', { html: safeHtml(t(text)) }) : null,
          input ? h('div.field.mt-12', { style: { textAlign: 'left' } }, inputLabel ? h('label', {}, inputLabel) : null, field) : null,
          check ? h('label.check.mt-12', { style: { textAlign: 'left', fontSize: '12px' } }, checkbox, check.label) : null,
          h('div.btns', {}, btnOk, cancel ? h('button.btn', { onclick: () => api.close(false) }, cancel) : null),
        );
      },
    });
    s.el.classList.add('alert-sheet');
  });
}
export const ask = (title, opts = {}) => confirm({ title, input: { value: opts.value || '', required: opts.required !== false }, inputLabel: opts.label, inputPlaceholder: opts.placeholder, ok: opts.ok || 'OK', text: opts.text, icon: opts.icon || 'edit' }).then((r) => (r ? r.value : null));
export const askPassword = (title, text) => confirm({ title, text, input: { required: true }, inputType: 'password', inputPlaceholder: 'Dein Passwort', ok: 'Bestätigen', icon: 'lock', danger: true }).then((r) => (r ? r.value : null));

// ---------- Kontextmenü ----------
let openMenu = null;
export function menu(anchorOrEvent, items) {
  closeMenu();
  const m = h('div.menu');
  for (const it of items) {
    if (!it) continue;
    if (it === '-') { m.append(h('div.menu-sep')); continue; }
    if (it.label && !it.onClick && it.header) { m.append(h('div.menu-label', {}, it.label)); continue; }
    m.append(h('div.menu-item' + (it.danger ? '.danger' : '') + (it.disabled ? '.disabled' : ''), {
      onclick: (e) => { e.stopPropagation(); closeMenu(); it.onClick && it.onClick(); },
    }, it.icon ? ic(it.icon) : null, it.label, it.kbd ? h('kbd', {}, it.kbd) : null));
  }
  document.body.append(m);
  let x, y;
  if (anchorOrEvent instanceof Event && anchorOrEvent.clientX != null && anchorOrEvent.type === 'contextmenu') { x = anchorOrEvent.clientX; y = anchorOrEvent.clientY; anchorOrEvent.preventDefault(); }
  else {
    const el = anchorOrEvent instanceof Event ? anchorOrEvent.currentTarget : anchorOrEvent;
    const r = el.getBoundingClientRect();
    x = r.left; y = r.bottom + 4;
    if (x + m.offsetWidth > innerWidth - 8) x = r.right - m.offsetWidth;
  }
  if (y + m.offsetHeight > innerHeight - 8) y = Math.max(8, y - m.offsetHeight - 30);
  if (x + m.offsetWidth > innerWidth - 8) x = innerWidth - m.offsetWidth - 8;
  m.style.left = Math.max(8, x) + 'px';
  m.style.top = y + 'px';
  openMenu = m;
  setTimeout(() => document.addEventListener('mousedown', outside), 0);
  return m;
}
function outside(e) { if (openMenu && !openMenu.contains(e.target)) closeMenu(); }
export function closeMenu() { if (openMenu) { openMenu.remove(); openMenu = null; document.removeEventListener('mousedown', outside); } }
document.addEventListener('keydown', (e) => e.key === 'Escape' && closeMenu());

// ---------- Steuerelemente ----------
export function toggle(checked, onChange, { disabled = false, cls = '' } = {}) {
  const input = h('input', { type: 'checkbox', checked, disabled });
  const el = h('label.switch' + (cls ? '.' + cls : ''), {}, input, h('span.track'), h('span.knob'));
  input.addEventListener('change', () => onChange && onChange(input.checked, input));
  el.input = input;
  Object.defineProperty(el, 'checked', { get: () => input.checked, set: (v) => { input.checked = v; } });
  return el;
}
export function checkbox(label, checked, onChange, disabled) {
  const input = h('input', { type: 'checkbox', checked, disabled });
  input.addEventListener('change', () => onChange && onChange(input.checked));
  const el = h('label.check', {}, input, label);
  el.input = input;
  return el;
}

// Segmentierte Steuerung mit gleitendem Indikator
export function segmented(options, value, onChange, { small = false } = {}) {
  const ind = h('span.indicator');
  const el = h('div.segmented' + (small ? '.sm' : ''), {}, ind);
  const btns = options.map((o) => {
    const b = h('button', { type: 'button', onclick: () => set(o.value, true) }, o.icon ? ic(o.icon) : null, o.label);
    b.dataset.value = o.value;
    el.append(b);
    return b;
  });
  const place = () => {
    const b = btns.find((x) => x.dataset.value === String(el.value));
    if (!b) { ind.style.width = '0'; return; }
    ind.style.left = b.offsetLeft + 'px';
    ind.style.width = b.offsetWidth + 'px';
    // 1.7.6: auf dem Handy können die Knöpfe umbrechen → Indikator folgt auch in die zweite Zeile
    ind.style.top = b.offsetTop + 'px';
    ind.style.height = b.offsetHeight + 'px';
    ind.style.bottom = 'auto';
    btns.forEach((x) => x.classList.toggle('on', x === b));
  };
  function set(v, fire) {
    el.value = String(v);
    place();
    if (fire && onChange) onChange(v);
  }
  el.value = String(value);
  el.set = set;
  requestAnimationFrame(() => { ind.style.transition = 'none'; place(); requestAnimationFrame(() => (ind.style.transition = '')); });
  new ResizeObserver(place).observe(el);
  return el;
}

// Schieberegler mit Wertanzeige
export function slider({ min, max, step = 1, value, format = (v) => v, onInput, onChange, ticks }) {
  const input = h('input', { type: 'range', min, max, step, value });
  const val = h('span.val', {}, format(Number(value)));
  const paint = () => { input.style.setProperty('--p', ((input.value - min) / (max - min)) * 100 + '%'); val.textContent = format(Number(input.value)); };
  input.addEventListener('input', () => { paint(); onInput && onInput(Number(input.value)); });
  input.addEventListener('change', () => onChange && onChange(Number(input.value)));
  paint();
  const el = h('div', {}, h('div.slider', {}, input, val), ticks ? h('div.slider-ticks', {}, ticks.map((t) => h('span', {}, t))) : null);
  el.input = input;
  el.set = (v) => { input.value = v; paint(); };
  Object.defineProperty(el, 'value', { get: () => Number(input.value) });
  return el;
}

export function select(options, value, onChange, cls = '') {
  const el = h('select.input' + (cls ? '.' + cls : ''), { onchange: () => onChange && onChange(el.value) },
    options.map((o) => (typeof o === 'string' ? { value: o, label: o } : o)).map((o) => h('option', { value: o.value, selected: String(o.value) === String(value) }, o.label)));
  return el;
}

export function setting(title, desc, ctrl, opts = {}) {
  return h('div.setting' + (opts.stack ? '.stack' : '') + (opts.onclick ? '.clickable' : ''), { onclick: opts.onclick },
    opts.icon ? h('div.card-title-icon', { style: { background: opts.color || 'var(--accent)' } }, ic(opts.icon)) : null,
    h('div.s-text', {}, h('div.s-title', {}, title), desc ? h('div.s-desc', { html: safeHtml(t(desc)) }) : null),
    ctrl ? h('div.s-ctrl', {}, ctrl) : null);
}
export const group = (...items) => h('div.settings-group', {}, ...items);

export function spinner(cls = '') {
  const s = h('span.spinner' + (cls ? '.' + cls : ''));
  for (let i = 0; i < 8; i++) s.append(h('i', { style: { transform: `rotate(${i * 45}deg)`, animationDelay: `${-1 + i / 8}s` } }));
  return s;
}
export function progress(pct, indeterminate = false) {
  const bar = h('i', { style: { width: (pct || 0) + '%' } });
  const el = h('div.progress' + (indeterminate ? '.indeterminate' : ''), {}, bar);
  el.set = (p) => { el.classList.toggle('indeterminate', p == null); bar.style.width = (p || 0) + '%'; };
  return el;
}
export function empty(iconName, title, text, action) {
  return h('div.empty', {}, h('div.empty-icon', {}, ic(iconName)), h('h3', {}, title), text ? h('p', { style: { maxWidth: '380px' } }, text) : null, action || null);
}
export function successCheck(error = false) {
  const el = h('div', { rawHtml: `<svg class="success-check pop ${error ? 'error-x' : ''}" viewBox="0 0 100 100"><circle cx="50" cy="50" r="45"/>${error ? '<path d="M35 35l30 30M65 35l-30 30"/>' : '<path d="M30 52l13 13 27-29"/>'}</svg>` });
  return el.firstChild;
}

// Knopf mit Ladezustand
export async function busy(btn, fn) {
  btn.classList.add('loading');
  try { return await fn(); } finally { btn.classList.remove('loading'); }
}

export function copyText(t) {
  const done = () => toast('Kopiert', t.length > 60 ? t.slice(0, 60) + '…' : t, 'success', 2000);
  if (navigator.clipboard && window.isSecureContext) return navigator.clipboard.writeText(t).then(done);
  const ta = h('textarea', { style: { position: 'fixed', opacity: '0' } }, t);
  document.body.append(ta); ta.select(); document.execCommand('copy'); ta.remove(); done();
}
export function copyField(value) {
  const inp = h('input.input', { readOnly: true, value });
  inp.addEventListener('focus', () => inp.select());
  return h('div.copy-field', {}, inp, h('button.btn', { onclick: () => copyText(value) }, ic('copy'), 'Kopieren'));
}

// Animierte Zahl
export function countTo(el, to, fmt = (v) => num(v), dur = 600) {
  const from = Number(el.dataset.v || 0);
  el.dataset.v = to;
  if (from === to || to == null || isNaN(to)) { el.textContent = fmt(to); return; }
  const t0 = performance.now();
  const step = (t) => {
    const p = Math.min(1, (t - t0) / dur), e = 1 - Math.pow(1 - p, 3);
    el.textContent = fmt(from + (to - from) * e);
    if (p < 1) requestAnimationFrame(step);
  };
  requestAnimationFrame(step);
}

export function avatar(u, cls = '') {
  const name = (u && (u.displayName || u.username)) || '?';
  return h('div.avatar' + (cls ? '.' + cls : ''), { style: { background: (u && u.color) || '#8e8e93' }, title: name }, name.slice(0, 1));
}
export function playerHead(name, cls = '') {
  return h('img.player-head' + (cls ? '.' + cls : ''), { src: extImg(`https://mc-heads.net/avatar/${encodeURIComponent(name)}/64`), alt: name, loading: 'lazy', onerror: (e) => { e.target.style.visibility = 'hidden'; } });
}
// Bilder fremder Dienste (Minecraft-Köpfe, Modrinth) immer über das Panel laden (/api/img) – kein Fremdabruf im Browser.
// Alles andere wird verworfen – nur eingebettete Rasterbilder (data:) bleiben erlaubt.
// Imgur, GitHub, GitLab, CurseForge … seit 1.9.0 (Bilder in Mod-Beschreibungen); SVG liefert das Panel nicht aus -> gleich das Ersatz-Symbol zeigen.
// Muss zu HOSTS in src/web/imgproxy.js passen.
const IMG_HOSTS = /^https:\/\/(mc-heads\.net|cdn\.modrinth\.com|i\.imgur\.com|github\.com|(raw|user-images)\.githubusercontent\.com|gitlab\.com|cdn\.jsdelivr\.net|media\.forgecdn\.net|i\.postimg\.cc|i\.ibb\.co|[a-z0-9-]+\.github\.io)\//;
export function extImg(u) {
  if (typeof u !== 'string') return null;
  if (IMG_HOSTS.test(u) && !/\.svg([?#]|$)/i.test(u)) return '/api/img?u=' + encodeURIComponent(u);
  if (/^data:image\/(png|jpeg|webp|gif);base64,[A-Za-z0-9+/=]+$/.test(u)) return u;
  return null;
}
export function statusBadge(state) {
  const labels = { online: 'Online', offline: 'Offline', starting: 'Startet', stopping: 'Stoppt', crashed: 'Abgestürzt', installing: 'Installiert', sleeping: 'Schläft' };
  return h('span.status.' + (state || 'offline'), {}, h('span.led'), labels[state] || state);
}
