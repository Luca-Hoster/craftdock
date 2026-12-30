// Prozessor-Kachel: Auslastung und Temperatur je mit eigenem Diagramm, darunter jeder Kern mit Name, Balken und Prozent.
// Das Layout richtet sich nach der Breite der Kachel (Container-Abfrage in app.css), nicht nach der des Fensters.
import { h, ic, mount, num, t } from '../ui.js';
import { LineChart } from '../chart.js';

const MANY = 16, TOP = 6; // ab 17 Kernen erst einmal nur die 6 am stärksten ausgelasteten

export function cpuCard() {
  const plot = (label) => { const now = h('b.tnum', {}, '–'), box = h('div.cpu-plot'); return { now, box, el: h('div.cpu-one', {}, h('div.cpu-now', {}, h('span', {}, label), now), box) }; };
  const load = plot('Auslastung'), temp = plot('Temperatur');
  temp.el.hidden = true; // ohne Fühler (VM, Windows) gehört der ganze Platz der Auslastung
  const title = h('b.grow'), more = h('button.btn.sm.plain', { type: 'button', onclick: () => { open = !open; build(); fill(); } });
  const list = h('div.cpu-cores'), coreBox = h('div.cpu-corebox', { hidden: true }, h('div.row', {}, title, more), list);
  const el = h('div.card.span-2.cpu-card', {}, h('div.card-head', {}, h('div.card-title-icon', { style: { background: 'var(--orange)' } }, ic('cpu')), h('h3.grow', {}, 'Prozessor')), h('div.cpu-two', {}, load.el, temp.el), coreBox);
  const loadChart = new LineChart(load.box, [{ key: 'cpu', label: 'Auslastung', color: '--orange', format: (v) => num(v, 1) + ' %' }], { max: 100, hardMax: true, yFormat: (v) => Math.round(v) + ' %' });
  const tempChart = new LineChart(temp.box, [{ key: 'temp', label: 'Temperatur', color: '--red', format: (v) => num(v, 1) + ' °C' }], { max: 100, hardMax: true, yFormat: (v) => Math.round(v) + ' °C' });
  let cores = [], rows = [], open = false;

  function build() {
    const many = cores.length > MANY, n = many && !open ? TOP : cores.length;
    coreBox.hidden = !cores.length;
    mount(title, !many ? 'Auslastung pro Kern' : open ? 'Kerne' : 'Höchste Auslastung');
    more.hidden = !many;
    more.setAttribute('aria-expanded', String(open));
    mount(more, open ? 'Weniger anzeigen' : `Alle ${cores.length} anzeigen`);
    rows = Array.from({ length: n }, () => { const name = h('span'), bar = h('b'), val = h('em.tnum'); return { name, bar, val, el: h('div', {}, name, h('i', {}, bar), val) }; });
    list.style.setProperty('--rows', Math.ceil(n / 2));
    list.dataset.count = cores.length;
    mount(list, rows.map((r) => r.el));
  }
  function fill() {
    const o = cores.map((v, i) => [v, i]);
    if (rows.length < cores.length) o.sort((a, b) => b[0] - a[0]);
    rows.forEach((r, j) => {
      const v = Math.max(0, Math.min(100, o[j][0] || 0));
      r.name.textContent = t(`Kern ${o[j][1] + 1}`);
      r.bar.style.transform = `scaleX(${v / 100})`;
      r.val.textContent = Math.round(v) + ' %';
    });
  }
  return {
    el,
    charts: [loadChart, tempChart],
    history(data, fields) {
      const k = fields.indexOf('temp') + 1;
      if (k && data.some((r) => r[k] != null)) temp.el.hidden = false;
      loadChart.setData(data, fields); tempChart.setData(data, fields);
    },
    set(d) {
      load.now.textContent = num(d.cpu, 0) + ' %';
      if (d.tempInfo) temp.el.hidden = false;
      temp.now.textContent = d.tempInfo ? num(d.tempInfo.temp, 0) + ' °C' : '–';
      if (!d.perCore) return;
      const neu = d.perCore.length !== cores.length;
      cores = d.perCore;
      if (neu) build();
      fill();
    },
  };
}
