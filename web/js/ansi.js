// ANSI-Escape-Codes und Minecraft-§-Farbcodes -> HTML
import { esc } from './ui.js';

const MC = { 0: '30', 1: '34', 2: '32', 3: '36', 4: '31', 5: '35', 6: '33', 7: '37', 8: '90', 9: '94', a: '92', b: '96', c: '91', d: '95', e: '93', f: '97' };
const RGB256 = (n) => {
  if (n < 16) return null;
  if (n >= 232) { const g = 8 + (n - 232) * 10; return `rgb(${g},${g},${g})`; }
  n -= 16; const r = Math.floor(n / 36), g = Math.floor((n % 36) / 6), b = n % 6;
  const c = (x) => (x ? x * 40 + 55 : 0);
  return `rgb(${c(r)},${c(g)},${c(b)})`;
};

export function ansiToHtml(text) {
  let fg = null, rgb = null, bold = false, italic = false, under = false, strike = false;
  let out = '';
  let open = false;
  const openSpan = () => {
    const cls = [];
    if (fg) cls.push('a-' + fg);
    if (bold) cls.push('a-b');
    if (italic) cls.push('a-i');
    if (under) cls.push('a-u');
    if (strike) cls.push('a-s');
    if (!cls.length && !rgb) return '';
    open = true;
    return `<span class="${cls.join(' ')}"${rgb ? ` style="color:${rgb}"` : ''}>`;
  };
  const closeSpan = () => { const s = open ? '</span>' : ''; open = false; return s; };
  // Tokenisieren: ANSI-Sequenzen, §-Codes, Text
  const re = /\x1b\[([0-9;]*)m|§([0-9a-fk-orx])|([^\x1b§]+|[\x1b§])/gi;
  let m;
  while ((m = re.exec(text))) {
    if (m[1] !== undefined) {
      const codes = m[1].split(';').filter((x) => x !== '').map(Number);
      if (!codes.length) codes.push(0);
      for (let i = 0; i < codes.length; i++) {
        const c = codes[i];
        if (c === 0) { fg = null; rgb = null; bold = italic = under = strike = false; }
        else if (c === 1) bold = true;
        else if (c === 3) italic = true;
        else if (c === 4) under = true;
        else if (c === 9) strike = true;
        else if (c === 22) bold = false;
        else if (c === 39) { fg = null; rgb = null; }
        else if ((c >= 30 && c <= 37) || (c >= 90 && c <= 97)) { fg = String(c); rgb = null; }
        else if (c === 38 && codes[i + 1] === 5) { rgb = RGB256(codes[i + 2]); fg = rgb ? null : String(30 + (codes[i + 2] % 8)); i += 2; }
        else if (c === 38 && codes[i + 1] === 2) { rgb = `rgb(${codes[i + 2]},${codes[i + 3]},${codes[i + 4]})`; fg = null; i += 4; }
      }
      out += closeSpan() + openSpan();
    } else if (m[2] !== undefined) {
      const c = m[2].toLowerCase();
      if (MC[c]) { fg = MC[c]; rgb = null; bold = italic = under = strike = false; }
      else if (c === 'l') bold = true;
      else if (c === 'o') italic = true;
      else if (c === 'n') under = true;
      else if (c === 'm') strike = true;
      else if (c === 'r') { fg = null; rgb = null; bold = italic = under = strike = false; }
      out += closeSpan() + openSpan();
    } else {
      out += esc(m[3]).replace(/\x1b/g, '');
    }
  }
  return out + closeSpan();
}

export const stripAnsi = (s) => String(s).replace(/\x1b\[[0-9;]*[A-Za-z]/g, '').replace(/§[0-9a-fk-orx]/gi, '');

// Minecraft-MOTD (Text oder Chat-Komponente) -> HTML
export function motdToHtml(motd) {
  if (!motd) return '';
  if (typeof motd === 'string') return ansiToHtml(motd);
  const walk = (c) => {
    if (typeof c === 'string') return ansiToHtml(c);
    let s = c.text ? ansiToHtml(c.text) : '';
    if (c.extra) s += c.extra.map(walk).join('');
    const colors = { black: '#000', dark_blue: '#00a', dark_green: '#0a0', dark_aqua: '#0aa', dark_red: '#a00', dark_purple: '#a0a', gold: '#fa0', gray: '#aaa', dark_gray: '#555', blue: '#55f', green: '#5f5', aqua: '#5ff', red: '#f55', light_purple: '#f5f', yellow: '#ff5', white: '#fff' };
    // Nur bekannte Farbnamen oder #rrggbb – sonst könnte die Farbangabe aus dem style-Attribut ausbrechen (1.8.0)
    const col = c.color ? colors[c.color] || (/^#[0-9a-f]{6}$/i.test(String(c.color)) ? c.color : null) : null;
    const st = [col ? `color:${col}` : '', c.bold ? 'font-weight:700' : '', c.italic ? 'font-style:italic' : ''].filter(Boolean).join(';');
    return st ? `<span style="${st}">${s}</span>` : s;
  };
  return walk(motd);
}
