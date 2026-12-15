// Leichter Code-Editor: Textarea über hervorgehobenem <pre>. Keine Abhängigkeiten.
import { h, ic, esc, toast, t } from './ui.js';

function langOf(name = '') {
  const n = name.toLowerCase();
  if (/\.(ya?ml)$/.test(n)) return 'yaml';
  if (/\.(json5?|mcmeta)$/.test(n)) return 'json';
  if (/\.(properties|lang)$/.test(n) || n === 'eula.txt') return 'props';
  if (/\.(toml|ini|cfg)$/.test(n)) return 'toml';
  if (/\.conf$/.test(n)) return 'hocon';
  if (/\.(sh|bash)$/.test(n)) return 'sh';
  if (/\.(bat|cmd)$/.test(n)) return 'bat';
  if (/\.(log|txt)$/.test(n)) return 'log';
  if (/\.(js|mjs)$/.test(n)) return 'js';
  return 'plain';
}

const T = (cls, s) => `<span class="tk-${cls}">${esc(s)}</span>`;
function value(v) {
  if (/^\s*$/.test(v)) return esc(v);
  const lead = v.match(/^\s*/)[0], rest = v.slice(lead.length);
  const trail = rest.match(/\s*$/)[0], core = rest.slice(0, rest.length - trail.length);
  let out;
  if (/^(true|false|yes|no|on|off|null|~)$/i.test(core)) out = T('bool', core);
  else if (/^-?\d+(\.\d+)?([eE][+-]?\d+)?[a-zA-Z%]*$/.test(core)) out = T('num', core);
  else if (/^(".*"|'.*')$/.test(core)) out = T('str', core);
  else out = inline(core);
  return esc(lead) + out + esc(trail);
}
function inline(s) {
  // Strings und Zahlen in Fließtext
  return s.split(/("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|\b-?\d+(?:\.\d+)?\b)/).map((p, i) => {
    if (i % 2 === 0) return esc(p);
    return /^["']/.test(p) ? T('str', p) : T('num', p);
  }).join('');
}
function splitComment(line, markers) {
  let q = null;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (q) { if (c === '\\') i++; else if (c === q) q = null; continue; }
    if (c === '"' || c === "'") { q = c; continue; }
    for (const m of markers) if (line.startsWith(m, i) && (i === 0 || /\s/.test(line[i - 1]))) return [line.slice(0, i), line.slice(i)];
  }
  return [line, ''];
}

const LANG = {
  props(line) {
    if (/^\s*[#!]/.test(line)) return T('com', line);
    const i = line.search(/[=:]/);
    if (i < 0) return esc(line);
    return T('key', line.slice(0, i)) + T('punc', line[i]) + value(line.slice(i + 1));
  },
  yaml(line) {
    const [code, com] = splitComment(line, ['#']);
    let m = code.match(/^(\s*(?:-\s+)?)([^:#'"\s][^:#]*?|"[^"]*"|'[^']*')(\s*:)(\s.*|$)/);
    let out;
    if (m) out = esc(m[1]).replace('-', T('punc', '-')) + T('key', m[2]) + T('punc', m[3]) + value(m[4]);
    else if ((m = code.match(/^(\s*-\s+)(.*)$/))) out = esc(m[1]).replace('-', T('punc', '-')) + value(m[2]);
    else out = value(code);
    return out + (com ? T('com', com) : '');
  },
  json(line) {
    return line.split(/("(?:[^"\\]|\\.)*"(?:\s*:)?|\b-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?\b|\btrue\b|\bfalse\b|\bnull\b|[{}\[\],])/).map((p, i) => {
      if (i % 2 === 0) return esc(p);
      if (/^"/.test(p)) return /:\s*$/.test(p) ? T('key', p.replace(/\s*:\s*$/, '')) + T('punc', ':') : T('str', p);
      if (/^(true|false|null)$/.test(p)) return T('bool', p);
      if (/^[{}\[\],]$/.test(p)) return T('punc', p);
      return T('num', p);
    }).join('');
  },
  toml(line) {
    if (/^\s*[#;]/.test(line)) return T('com', line);
    if (/^\s*\[.*\]\s*$/.test(line)) return T('sec', line);
    const [code, com] = splitComment(line, ['#', ';']);
    const i = code.indexOf('=');
    const out = i < 0 ? esc(code) : T('key', code.slice(0, i)) + T('punc', '=') + value(code.slice(i + 1));
    return out + (com ? T('com', com) : '');
  },
  hocon(line) {
    if (/^\s*(#|\/\/)/.test(line)) return T('com', line);
    const [code, com] = splitComment(line, ['#', '//']);
    const m = code.match(/^(\s*)([\w."-]+)(\s*[:=]\s*|\s*(?=\{))(.*)$/);
    const out = m ? esc(m[1]) + T('key', m[2]) + T('punc', m[3]) + value(m[4]) : inline(code);
    return out + (com ? T('com', com) : '');
  },
  sh(line) { const [c, com] = splitComment(line, ['#']); return inline(c) + (com ? T('com', com) : ''); },
  bat(line) { return /^\s*(rem\s|::)/i.test(line) ? T('com', line) : inline(line); },
  js(line) { const [c, com] = splitComment(line, ['//']); return inline(c) + (com ? T('com', com) : ''); },
  log(line) {
    if (/\b(ERROR|FATAL|SEVERE|Exception)\b/.test(line)) return `<span style="color:var(--red)">${esc(line)}</span>`;
    if (/\bWARN(ING)?\b/.test(line)) return `<span style="color:var(--orange)">${esc(line)}</span>`;
    return esc(line).replace(/^(\[[^\]]+\])/, (x) => T('com', x));
  },
  plain: (line) => esc(line),
};

export function createEditor({ value = '', name = '', readOnly = false, onSave, onChange } = {}) {
  const lang = langOf(name);
  const indentUnit = ['yaml', 'json'].includes(lang) ? '  ' : '    ';
  const gutter = h('div.gutter');
  const pre = h('pre');
  const ta = h('textarea', { spellcheck: false, autocapitalize: 'off', autocomplete: 'off', readOnly, wrap: 'off' });
  const inner = h('div.ed-inner', {}, pre, ta);
  const scroller = h('div.ed-scroll', {}, inner);
  const findInput = h('input.input', { placeholder: 'Suchen …' });
  const replInput = h('input.input', { placeholder: 'Ersetzen durch …' });
  const findInfo = h('span.small.muted');
  const findBar = h('div.find-bar.hidden', {},
    findInput, h('button.btn.sm.icon', { title: 'Vorheriger', onclick: () => findNext(-1) }, ic('chevronLeft')), h('button.btn.sm.icon', { title: 'Nächster', onclick: () => findNext(1) }, ic('chevronRight')),
    replInput, h('button.btn.sm', { onclick: () => replace(false) }, 'Ersetzen'), h('button.btn.sm', { onclick: () => replace(true) }, 'Alle'),
    findInfo, h('span.spacer'), h('button.btn.sm.plain.icon', { onclick: () => toggleFind(false) }, ic('x')));
  const box = h('div.editor', {}, gutter, scroller);
  const el = h('div.col', { style: { flex: '1', minHeight: '0', gap: '0' } }, findBar, box);
  ta.value = value;
  let original = value;
  let lines = 0;
  const big = value.length > 400000;

  function render() {
    const text = ta.value;
    const arr = text.split('\n');
    const fn = LANG[lang] || LANG.plain;
    pre.innerHTML = big ? esc(text) + '\n' : arr.map(fn).join('\n') + '\n';
    if (arr.length !== lines) {
      lines = arr.length;
      gutter.innerHTML = arr.map((_, i) => `<div>${i + 1}</div>`).join('') + '<div></div>';
    }
    markLine();
  }
  function markLine() {
    const ln = ta.value.slice(0, ta.selectionStart).split('\n').length;
    const prev = gutter.querySelector('.cur');
    if (prev) prev.classList.remove('cur');
    const cur = gutter.children[ln - 1];
    if (cur) cur.classList.add('cur');
  }
  scroller.addEventListener('scroll', () => { gutter.scrollTop = scroller.scrollTop; });
  ta.addEventListener('input', () => { render(); onChange && onChange(isDirty()); });
  ta.addEventListener('click', markLine);
  ta.addEventListener('keyup', markLine);

  function insert(text) {
    // execCommand erhält den Undo-Verlauf
    if (!document.execCommand('insertText', false, text)) {
      const s = ta.selectionStart, e = ta.selectionEnd;
      ta.value = ta.value.slice(0, s) + text + ta.value.slice(e);
      ta.selectionStart = ta.selectionEnd = s + text.length;
      render();
    }
  }
  ta.addEventListener('keydown', (e) => {
    const mod = e.ctrlKey || e.metaKey;
    if (mod && e.key.toLowerCase() === 's') { e.preventDefault(); onSave && onSave(); return; }
    if (mod && e.key.toLowerCase() === 'f') { e.preventDefault(); toggleFind(true); return; }
    if (readOnly) return;
    if (e.key === 'Tab') {
      e.preventDefault();
      const s = ta.selectionStart, en = ta.selectionEnd, v = ta.value;
      if (s === en && !e.shiftKey) return insert(indentUnit);
      const ls = v.lastIndexOf('\n', s - 1) + 1;
      const block = v.slice(ls, en);
      const nb = e.shiftKey ? block.replace(new RegExp('^(' + indentUnit + '|\\t| {1,' + indentUnit.length + '})', 'gm'), '') : block.replace(/^/gm, indentUnit);
      ta.selectionStart = ls; ta.selectionEnd = en;
      insert(nb);
      ta.selectionStart = ls; ta.selectionEnd = ls + nb.length;
    } else if (e.key === 'Enter') {
      const s = ta.selectionStart, v = ta.value;
      const ls = v.lastIndexOf('\n', s - 1) + 1;
      const cur = v.slice(ls, s);
      let ind = cur.match(/^[ \t]*/)[0];
      if (/[:{\[]\s*$/.test(cur) && lang !== 'props') ind += indentUnit;
      e.preventDefault();
      insert('\n' + ind);
    }
  });

  // ---------- Suchen & Ersetzen ----------
  function toggleFind(show) {
    findBar.classList.toggle('hidden', !show);
    if (show) { const sel = ta.value.slice(ta.selectionStart, ta.selectionEnd); if (sel && !sel.includes('\n')) findInput.value = sel; findInput.focus(); findInput.select(); count(); }
    else ta.focus();
  }
  function count() {
    const q = findInput.value;
    if (!q) { findInfo.textContent = ''; return 0; }
    const n = ta.value.toLowerCase().split(q.toLowerCase()).length - 1;
    findInfo.textContent = n ? t(`${n} Treffer`) : t('Keine Treffer');
    return n;
  }
  function findNext(dir = 1) {
    const q = findInput.value.toLowerCase();
    if (!q) return;
    const v = ta.value.toLowerCase();
    let i = dir > 0 ? v.indexOf(q, ta.selectionEnd) : v.lastIndexOf(q, ta.selectionStart - 1);
    if (i < 0) i = dir > 0 ? v.indexOf(q) : v.lastIndexOf(q);
    if (i < 0) return;
    ta.focus();
    ta.setSelectionRange(i, i + q.length);
    const line = ta.value.slice(0, i).split('\n').length;
    scroller.scrollTop = Math.max(0, (line - 6) * parseFloat(getComputedStyle(pre).lineHeight));
    markLine();
  }
  function replace(all) {
    const q = findInput.value;
    if (!q || readOnly) return;
    if (all) {
      const re = new RegExp(q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi');
      const n = count();
      ta.focus(); ta.select();
      insert(ta.value.replace(re, replInput.value));
      toast('Ersetzt', `${n} Vorkommen`, 'success', 2000);
    } else {
      const sel = ta.value.slice(ta.selectionStart, ta.selectionEnd);
      if (sel.toLowerCase() === q.toLowerCase()) insert(replInput.value);
      findNext(1);
    }
    count();
  }
  findInput.addEventListener('input', count);
  findInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); findNext(e.shiftKey ? -1 : 1); } if (e.key === 'Escape') { e.stopPropagation(); toggleFind(false); } });

  function isDirty() { return ta.value !== original; }
  render();
  return {
    el, textarea: ta, lang,
    get value() { return ta.value; },
    set value(v) { ta.value = v; render(); },
    isDirty, markSaved() { original = ta.value; onChange && onChange(false); },
    focus() { ta.focus(); },
    validate() {
      if (lang === 'json') { try { JSON.parse(ta.value || 'null'); } catch (e) { return t('JSON-Fehler:') + ' ' + e.message; } }
      if (lang === 'yaml' && /^\t/m.test(ta.value)) return 'YAML darf keine Tabs zur Einrückung enthalten';
      return null;
    },
  };
}
export { langOf };
