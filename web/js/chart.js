// Leichte Canvas-Diagramme: glatte Kurven, Verläufe, Tooltip, Live-Updates, Dark/Light-bewusst.
import { h } from './ui.js';
import { t, locale } from './i18n.js';

const css = (name) => getComputedStyle(document.documentElement).getPropertyValue(name).trim();
export function color(c) { return c && c.startsWith('--') ? css(c) : c; }
function withAlpha(c, a) {
  c = color(c);
  if (c.startsWith('#')) {
    let x = c.slice(1);
    if (x.length === 3) x = x.split('').map((y) => y + y).join('');
    const n = parseInt(x, 16);
    return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${a})`;
  }
  const m = c.match(/rgba?\(([^)]+)\)/);
  if (m) { const p = m[1].split(',').slice(0, 3).join(','); return `rgba(${p},${a})`; }
  return c;
}

const all = new Set();
// Theme-Wechsel -> alle neu zeichnen
new MutationObserver(() => all.forEach((c) => c.draw())).observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme', 'class', 'style'] });

export class LineChart {
  /**
   * series: [{ key, label, color, fill=true, format, axis }]
   * opts: { min, max, yFormat, xFormat, spark, height, stacked, grid=true, points=false }
   */
  constructor(container, series, opts = {}) {
    this.series = series;
    this.opts = { grid: true, min: 0, ...opts };
    this.data = [];
    this.el = h('div.chart');
    this.canvas = h('canvas');
    this.tip = h('div.chart-tip', { style: { opacity: 0 } });
    this.el.append(this.canvas);
    if (!opts.spark) this.el.append(this.tip);
    container.append(this.el);
    this.ctx = this.canvas.getContext('2d');
    this.hover = null;
    this.anim = 1;
    this.ro = new ResizeObserver(() => this.resize());
    this.ro.observe(this.el);
    if (!opts.spark) {
      this.canvas.addEventListener('mousemove', (e) => this.onMove(e));
      this.canvas.addEventListener('mouseleave', () => { this.hover = null; this.tip.style.opacity = 0; this.draw(); });
    }
    all.add(this);
  }
  destroy() { this.ro.disconnect(); all.delete(this); }
  resize() {
    const r = this.el.getBoundingClientRect();
    if (!r.width || !r.height) return;
    const dpr = window.devicePixelRatio || 1;
    this.w = r.width; this.hgt = r.height;
    this.canvas.width = Math.round(r.width * dpr);
    this.canvas.height = Math.round(r.height * dpr);
    this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    this.draw();
  }
  // rows: [[t, v1, v2, ...]] in Reihenfolge der fields; fields: Namen
  setData(rows, fields, animate = true) {
    const idx = this.series.map((s) => fields.indexOf(s.key) + 1);
    this.data = rows.map((r) => ({ t: r[0], v: idx.map((i) => (i > 0 ? r[i] : null)) }));
    if (animate) this.animate();
    else this.draw();
  }
  push(t, values) {
    this.data.push({ t, v: this.series.map((s) => values[s.key] ?? null) });
    if (this.opts.window) {
      const since = t - this.opts.window;
      while (this.data.length > 2 && this.data[0].t < since) this.data.shift();
    }
    if (this.data.length > 1200) this.data.shift();
    this.draw();
  }
  animate() {
    const t0 = performance.now();
    const step = (t) => {
      this.anim = Math.min(1, (t - t0) / 700);
      this.draw();
      if (this.anim < 1) requestAnimationFrame(step);
    };
    requestAnimationFrame(step);
  }
  bounds() {
    let max = -Infinity, min = Infinity;
    for (const d of this.data) for (const v of d.v) if (v != null) { if (v > max) max = v; if (v < min) min = v; }
    if (max === -Infinity) { max = 1; min = 0; }
    let lo = this.opts.min != null ? Math.min(this.opts.min, min) : min;
    let hi = this.opts.max != null ? Math.max(this.opts.max, this.opts.hardMax ? 0 : max) : max;
    if (this.opts.hardMax) hi = this.opts.max;
    if (hi === lo) hi = lo + 1;
    if (this.opts.max == null) hi = niceMax(hi);
    return { lo, hi };
  }
  draw() {
    const { ctx, w, hgt: H } = this;
    if (!w) return;
    ctx.clearRect(0, 0, w, H);
    const spark = this.opts.spark;
    const pad = spark ? { l: 0, r: 0, t: 4, b: 0 } : { l: 44, r: 10, t: 10, b: 22 };
    const cw = w - pad.l - pad.r, ch = H - pad.t - pad.b;
    const textColor = css('--text-3');
    const sep = css('--sep');
    const { lo, hi } = this.bounds();
    const n = this.data.length;
    const t0 = n ? this.data[0].t : 0, t1 = n ? this.data[n - 1].t : 1;
    const tspan = Math.max(1, t1 - t0);
    const X = (t) => pad.l + ((t - t0) / tspan) * cw;
    const Y = (v) => pad.t + ch - ((v - lo) / (hi - lo)) * ch * (this.anim < 1 ? easeOut(this.anim) : 1);
    this.geo = { pad, cw, ch, X, Y, t0, tspan };

    // Raster & Achsen
    if (!spark && this.opts.grid) {
      ctx.font = '10.5px ' + css('--font');
      ctx.fillStyle = textColor;
      ctx.strokeStyle = sep;
      ctx.lineWidth = 1;
      ctx.textAlign = 'right';
      ctx.textBaseline = 'middle';
      const steps = 4;
      for (let i = 0; i <= steps; i++) {
        const v = lo + ((hi - lo) * i) / steps;
        const y = Math.round(pad.t + ch - (ch * i) / steps) + 0.5;
        ctx.beginPath(); ctx.setLineDash(i === 0 ? [] : [2, 4]); ctx.moveTo(pad.l, y); ctx.lineTo(w - pad.r, y); ctx.stroke();
        ctx.fillText((this.opts.yFormat || shortNum)(v), pad.l - 7, y);
      }
      ctx.setLineDash([]);
      if (n > 1) {
        ctx.textAlign = 'center'; ctx.textBaseline = 'top';
        const labels = Math.max(2, Math.floor(cw / 90));
        for (let i = 0; i <= labels; i++) {
          const t = t0 + (tspan * i) / labels;
          const x = X(t);
          ctx.fillText((this.opts.xFormat || timeLabel(tspan))(t), Math.min(Math.max(x, pad.l + 18), w - pad.r - 18), H - pad.b + 7);
        }
      }
    }
    if (n < 2) {
      if (!spark) {
        ctx.fillStyle = textColor; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
        ctx.font = '12px ' + css('--font');
        // Hinweis umbrechen, damit er auf schmalen Handys nicht am Rand abgeschnitten wird (1.6.0)
        const words = t(String(this.opts.emptyText || 'Noch keine Daten')).split(' ');
        const lines = [];
        for (const w of words) {
          const cur = lines.length ? lines[lines.length - 1] : null;
          if (cur !== null && ctx.measureText(cur + ' ' + w).width <= cw - 16) lines[lines.length - 1] = cur + ' ' + w;
          else lines.push(w);
        }
        lines.forEach((l, i) => ctx.fillText(l, pad.l + cw / 2, pad.t + ch / 2 + (i - (lines.length - 1) / 2) * 16));
      }
      return;
    }
    // Serien
    this.series.forEach((s, si) => {
      const col = color(s.color || '--accent');
      const pts = [];
      let segs = [];
      for (const d of this.data) {
        const v = d.v[si];
        if (v == null) { if (pts.length) { segs.push(pts.splice(0)); } continue; }
        pts.push([X(d.t), Y(v)]);
      }
      if (pts.length) segs.push(pts);
      for (const seg of segs) {
        if (seg.length < 2) continue;
        if (s.fill !== false) {
          const g = ctx.createLinearGradient(0, pad.t, 0, pad.t + ch);
          g.addColorStop(0, withAlpha(col, spark ? 0.28 : 0.24));
          g.addColorStop(1, withAlpha(col, 0));
          ctx.beginPath();
          curve(ctx, seg);
          ctx.lineTo(seg[seg.length - 1][0], pad.t + ch);
          ctx.lineTo(seg[0][0], pad.t + ch);
          ctx.closePath();
          ctx.fillStyle = g;
          ctx.fill();
        }
        ctx.beginPath();
        curve(ctx, seg);
        ctx.strokeStyle = col;
        ctx.lineWidth = spark ? 1.6 : 2;
        ctx.lineJoin = 'round';
        ctx.stroke();
      }
    });
    // Hover-Linie + Punkte
    if (this.hover != null && !spark) {
      const d = this.data[this.hover];
      const x = X(d.t);
      ctx.strokeStyle = css('--sep-strong'); ctx.lineWidth = 1;
      ctx.beginPath(); ctx.moveTo(x + 0.5, pad.t); ctx.lineTo(x + 0.5, pad.t + ch); ctx.stroke();
      this.series.forEach((s, si) => {
        const v = d.v[si];
        if (v == null) return;
        ctx.beginPath(); ctx.arc(x, Y(v), 4.2, 0, Math.PI * 2);
        ctx.fillStyle = css('--card'); ctx.fill();
        ctx.lineWidth = 2.2; ctx.strokeStyle = color(s.color || '--accent'); ctx.stroke();
      });
    }
  }
  onMove(e) {
    if (!this.geo || this.data.length < 2) return;
    const r = this.canvas.getBoundingClientRect();
    const mx = e.clientX - r.left;
    const { X } = this.geo;
    let best = 0, bd = Infinity;
    for (let i = 0; i < this.data.length; i++) { const dx = Math.abs(X(this.data[i].t) - mx); if (dx < bd) { bd = dx; best = i; } }
    this.hover = best;
    this.draw();
    const d = this.data[best];
    this.tip.innerHTML = `<div class="tt-time">${new Date(d.t).toLocaleString(locale(), { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit', second: this.geo.tspan < 3600e3 ? '2-digit' : undefined })}</div>` +
      this.series.map((s, si) => `<div class="tt-row"><i style="background:${color(s.color || '--accent')}"></i>${t(s.label)}: <b>${d.v[si] == null ? '–' : (s.format || this.opts.yFormat || shortNum)(d.v[si])}</b></div>`).join('');
    this.tip.style.opacity = 1;
    const tx = X(d.t);
    const tw = this.tip.offsetWidth;
    this.tip.style.left = (tx + 14 + tw > this.w ? tx - tw - 14 : tx + 14) + 'px';
    this.tip.style.top = '8px';
  }
}

function easeOut(p) { return 1 - Math.pow(1 - p, 3); }
// Monotone kubische Interpolation – glatt, ohne Überschwinger
function curve(ctx, p) {
  ctx.moveTo(p[0][0], p[0][1]);
  if (p.length === 2) { ctx.lineTo(p[1][0], p[1][1]); return; }
  const n = p.length, m = new Array(n), dx = [], dy = [], s = [];
  for (let i = 0; i < n - 1; i++) { dx[i] = p[i + 1][0] - p[i][0]; dy[i] = p[i + 1][1] - p[i][1]; s[i] = dx[i] ? dy[i] / dx[i] : 0; }
  m[0] = s[0]; m[n - 1] = s[n - 2];
  for (let i = 1; i < n - 1; i++) m[i] = s[i - 1] * s[i] <= 0 ? 0 : (3 * (dx[i - 1] + dx[i])) / ((2 * dx[i] + dx[i - 1]) / s[i - 1] + (dx[i] + 2 * dx[i - 1]) / s[i]);
  for (let i = 0; i < n - 1; i++) {
    const h3 = dx[i] / 3;
    ctx.bezierCurveTo(p[i][0] + h3, p[i][1] + m[i] * h3, p[i + 1][0] - h3, p[i + 1][1] - m[i + 1] * h3, p[i + 1][0], p[i + 1][1]);
  }
}
function niceMax(v) {
  if (v <= 0) return 1;
  const e = Math.pow(10, Math.floor(Math.log10(v)));
  const f = v / e;
  return (f <= 1 ? 1 : f <= 2 ? 2 : f <= 2.5 ? 2.5 : f <= 5 ? 5 : 10) * e;
}
export function shortNum(v) {
  if (v == null) return '–';
  const a = Math.abs(v);
  if (a >= 1e9) return (v / 1e9).toFixed(1).replace('.0', '') + 'G';
  if (a >= 1e6) return (v / 1e6).toFixed(1).replace('.0', '') + 'M';
  if (a >= 1e3) return (v / 1e3).toFixed(1).replace('.0', '') + 'k';
  if (a < 10 && a % 1) return v.toFixed(1).replace('.', ',');
  return String(Math.round(v));
}
function timeLabel(span) {
  return (t) => {
    const d = new Date(t);
    if (span > 2 * 86400e3) return d.toLocaleDateString(locale(), { weekday: 'short', day: '2-digit' });
    if (span > 3600e3) return d.toLocaleTimeString(locale(), { hour: '2-digit', minute: '2-digit' });
    return d.toLocaleTimeString(locale(), { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  };
}

// Ring-Anzeige (z. B. RAM, Festplatte)
export function ring({ value = 0, label = '', sub = '', size = 92, stroke = 9, color: c = '--accent' }) {
  const r = (size - stroke) / 2, circ = 2 * Math.PI * r;
  const el = h('div.ring', { style: { width: size + 'px', height: size + 'px' } });
  el.innerHTML = `<svg width="${size}" height="${size}"><circle class="ring-bg" cx="${size / 2}" cy="${size / 2}" r="${r}" stroke-width="${stroke}"/><circle class="ring-fg" cx="${size / 2}" cy="${size / 2}" r="${r}" stroke-width="${stroke}" stroke-dasharray="${circ}" stroke-dashoffset="${circ}"/></svg><div class="ring-label"><div><b></b><span></span></div></div>`;
  const fg = el.querySelector('.ring-fg'), b = el.querySelector('b'), s = el.querySelector('span');
  el.set = (v, l, subl, col) => {
    const p = Math.max(0, Math.min(100, v || 0));
    fg.style.strokeDashoffset = circ * (1 - p / 100);
    const cc = col || (p > 90 ? '--red' : p > 75 ? '--orange' : c);
    fg.style.stroke = color(cc);
    b.textContent = l != null ? t(String(l)) : Math.round(p) + '%';
    s.textContent = subl != null ? t(String(subl)) : '';
  };
  requestAnimationFrame(() => el.set(value, label || null, sub));
  return el;
}

// Farbskala für Auslastung
export function loadColor(p) { return p > 90 ? '--red' : p > 75 ? '--orange' : p > 50 ? '--yellow' : '--green'; }
export function tpsColor(t) { return t == null ? '--gray' : t >= 19 ? '--green' : t >= 15 ? '--yellow' : t >= 10 ? '--orange' : '--red'; }
