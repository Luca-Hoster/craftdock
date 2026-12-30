import { api, live } from '../api.js';
import { S } from '../state.js';
import { h, ic, mount, bytes, num, duration, statusBadge, empty, segmented, countTo, copyField, ago, t } from '../ui.js';
import { langFlag } from '../i18n.js';
import { LineChart, ring, color, tpsColor } from '../chart.js';
import { go, openCreate } from '../app.js';
import { groupHead, openOrder } from './order.js';
import { serverIcon, powerButtons, statTile, tpsText, showUpdate } from './common.js';

export default async function dashboard(ctx) {
  const canSys = S.has('system.view');
  ctx.toolbar(h('h1', {}, 'Übersicht'), S.has('servers.create') ? h('button.btn.primary', { onclick: () => openCreate() }, ic('plus'), 'Neuer Server') : null);
  const page = h('div.page');
  ctx.content.append(page);
  const cleanups = [];
  const charts = [];

  // ---------- Hinweise ----------
  const banners = h('div');
  page.append(banners);
  const renderBanners = () => {
    const list = [...S.servers.values()];
    const crashed = list.filter((s) => s.state === 'crashed');
    const updates = list.filter(showUpdate);
    const restart = list.filter((s) => s.needsRestart && s.state === 'online');
    mount(banners,
      crashed.map((s) => h('div.banner.red', {}, ic('error'), h('div.grow', {}, h('div.b-title', {}, `${s.name} ist abgestürzt`), h('div.b-text', {}, (s.lastCrash && s.lastCrash.findings && s.lastCrash.findings[0] ? s.lastCrash.findings[0].title + ' – ' : '') + 'Der Crash-Doktor hat eine Analyse.')), h('button.btn.sm', { onclick: () => go(`/server/${s.id}`) }, 'Ansehen'))),
      updates.length ? h('div.banner', {}, ic('arrowUp'), h('div.grow', {}, h('div.b-title', {}, `${updates.length} Software-Update${updates.length > 1 ? 's' : ''} verfügbar`), h('div.b-text', {}, updates.map((s) => s.name).join(', ') + ' – neue Builds sind bereits vorgeladen.')), h('button.btn.sm', { onclick: () => go(`/server/${updates[0].id}/settings`) }, 'Anzeigen')) : null,
      restart.map((s) => h('div.banner.orange', {}, ic('restart'), h('div.grow', {}, h('div.b-title', {}, `${s.name}: Neustart empfohlen`), h('div.b-text', {}, s.needsRestart)), h('button.btn.sm', { onclick: () => api.post(`/servers/${s.id}/power`, { action: 'restart' }) }, 'Jetzt neu starten'))));
  };

  // ---------- Kennzahlen ----------
  const tServers = statTile('Server online', 'server', '--green');
  const tPlayers = statTile('Spieler online', 'users', '--accent');
  const tRam = statTile('RAM der Server', 'memory', '--purple');
  const tCpu = statTile(canSys ? 'Host-CPU' : 'Ø TPS', canSys ? 'cpu' : 'activity', '--orange');
  page.append(h('div.grid.c4.stagger', {}, tServers.el, tPlayers.el, tRam.el, tCpu.el));
  const sparkPlayers = new LineChart(tPlayers.spark, [{ key: 'p', label: 'Spieler', color: '--accent' }], { spark: true });
  const sparkCpu = new LineChart(tCpu.spark, [{ key: 'v', label: 'CPU', color: '--orange' }], { spark: true, max: 100 });
  const sparkRam = new LineChart(tRam.spark, [{ key: 'v', label: 'RAM', color: '--purple' }], { spark: true });
  const sparkSrv = new LineChart(tServers.spark, [{ key: 'v', label: 'Online', color: '--green' }], { spark: true });
  charts.push(sparkPlayers, sparkCpu, sparkRam, sparkSrv);

  const updateTiles = () => {
    const list = [...S.servers.values()];
    const on = list.filter((s) => s.state === 'online');
    const players = on.reduce((a, s) => a + ((s.stats && s.stats.players) || 0), 0);
    const ram = on.reduce((a, s) => a + ((s.stats && s.stats.mem) || 0), 0);
    countTo(tServers.value, on.length, (v) => Math.round(v));
    tServers.sub.textContent = t(`von ${list.length} Servern`);
    countTo(tPlayers.value, players, (v) => Math.round(v));
    tPlayers.sub.textContent = t(on.length ? `auf ${on.filter((s) => s.stats && s.stats.players).length} Servern` : 'keine Server online');
    tRam.value.textContent = bytes(ram);
    tRam.sub.textContent = t(`${bytes(on.reduce((a, s) => a + s.memoryMax * 1048576, 0))} zugewiesen`);
    const now = Date.now();
    sparkPlayers.push(now, { p: players });
    sparkRam.push(now, { v: ram });
    sparkSrv.push(now, { v: on.length });
    if (!canSys) {
      const tpsList = on.map((s) => s.stats && s.stats.tps).filter((x) => x != null);
      const avg = tpsList.length ? tpsList.reduce((a, b) => a + b, 0) / tpsList.length : null;
      tCpu.value.textContent = tpsText(avg);
      tCpu.sub.textContent = t('Ticks pro Sekunde');
      sparkCpu.push(now, { v: avg });
    }
  };

  // ---------- Host ----------
  let hostCharts = null;
  if (canSys) {
    const range = { v: '15m' };
    const cpuBox = h('div.chart-box'), memBox = h('div.chart-box'), netBox = h('div.chart-box.sm');
    const cores = h('div.cores');
    const diskRing = ring({ value: 0, size: 84, stroke: 9 });
    const memRing = ring({ value: 0, size: 84, stroke: 9, color: '--purple' });
    const cpuRing = ring({ value: 0, size: 84, stroke: 9, color: '--orange' });
    const tempRing = ring({ value: 0, size: 84, stroke: 9, color: '--green' });
    const info = h('div.col.gap-4.small');
    // Live-Zeilen der Host-Karte (werden bei jedem System-Update gesetzt)
    const lv = {}; const lrow = (k, label) => { lv[k] = h('b.tnum', {}, '–'); return h('div.row', {}, h('span.muted.grow', {}, label), lv[k]); };
    const liveInfo = h('div.col.gap-4.small', { style: { marginTop: '6px', paddingTop: '8px', borderTop: '0.5px solid var(--sep)' } },
      lrow('cpu', 'CPU-Auslastung'), lrow('mhz', 'Takt'), lrow('temp', 'CPU-Temperatur'), lrow('ram', 'Arbeitsspeicher'), lrow('swap', 'Auslagerung (Swap)'), lrow('disk', 'Speicher (Daten)'), lrow('load', 'Last (1/5/15 Min)'));
    const ringBox = (r, label) => h('div.col', { style: { alignItems: 'center', gap: '2px' } }, r, h('span.tiny.muted', {}, label));
    const netLegend = h('div.chart-legend', {}, h('span', {}, h('i', { style: { background: 'var(--teal)' } }), 'Empfangen'), h('span', {}, h('i', { style: { background: 'var(--pink)' } }), 'Gesendet'));
    const netNow = h('div.small.muted.tnum');
    const cpuNow = h('b.tnum'), memNow = h('b.tnum');
    const ioBox = h('div.chart-box'), ioNow = h('div.small.muted.tnum');
    const diskBody = h('div.col.gap-12', {}, h('div.small.muted', {}, 'Lade …'));
    const seg = segmented([{ value: '15m', label: '15 Min' }, { value: '1h', label: '1 Std' }, { value: '6h', label: '6 Std' }, { value: '24h', label: '24 Std' }, { value: '7d', label: '7 Tage' }], range.v, (v) => { range.v = v; loadHist(); }, { small: true });
    page.append(
      h('div.row.mt-24', { style: { marginBottom: '12px' } }, h('h2.grow', {}, 'System'), seg),
      h('div.grid.c3.stagger', {},
        h('div.card.span-2', {}, h('div.card-head', {}, h('div.card-title-icon', { style: { background: 'var(--orange)' } }, ic('cpu')), h('h3.grow', {}, 'Prozessor'), cpuNow), cpuBox, h('div.mt-12', {}, h('div.tiny.muted', { style: { marginBottom: '6px' } }, 'Auslastung pro Kern'), cores)),
        h('div.card', {}, h('div.card-head', {}, h('div.card-title-icon', { style: { background: 'var(--gray)' } }, ic('info')), h('h3', {}, 'Host')), h('div', { style: { display: 'grid', gridTemplateColumns: 'repeat(2, 1fr)', gap: '10px 6px', justifyItems: 'center', marginBottom: '12px' } }, ringBox(cpuRing, 'CPU'), ringBox(tempRing, 'CPU-Temperatur'), ringBox(memRing, 'Arbeitsspeicher'), ringBox(diskRing, 'Speicher')), info, liveInfo),
        h('div.card.span-2', {}, h('div.card-head', {}, h('div.card-title-icon', { style: { background: 'var(--purple)' } }, ic('memory')), h('h3.grow', {}, 'Arbeitsspeicher'), memNow), memBox),
        h('div.card', {}, h('div.card-head', {}, h('div.card-title-icon', { style: { background: 'var(--teal)' } }, ic('network')), h('h3.grow', {}, 'Netzwerk'), netNow), netBox, h('div.mt-8', {}, netLegend)),
        h('div.card.span-2', {}, h('div.card-head', {}, h('div.card-title-icon', { style: { background: 'var(--indigo)' } }, ic('disk')), h('h3.grow', {}, 'Datenträger-I/O'), ioNow), ioBox, h('div.mt-8.chart-legend', {}, h('span', {}, h('i', { style: { background: 'var(--teal)' } }), 'Lesen'), h('span', {}, h('i', { style: { background: 'var(--pink)' } }), 'Schreiben'))),
        h('div.card', {}, h('div.card-head', {}, h('div.card-title-icon', { style: { background: 'var(--green)' } }, ic('disk')), h('h3.grow', {}, 'Datenträger')), diskBody)));
    // Auslastung (%) und Temperatur (°C) teilen sich die Skala 0–100
    const cpuChart = new LineChart(cpuBox, [{ key: 'cpu', label: 'CPU', color: '--orange', format: (v) => num(v, 1) + ' %' }, { key: 'temp', label: 'Temperatur', color: '--red', format: (v) => num(v, 1) + ' °C' }], { max: 100, hardMax: true, yFormat: (v) => Math.round(v) });
    const memChart = new LineChart(memBox, [{ key: 'memUsed', label: 'Belegt', color: '--purple', format: (v) => bytes(v) }], { yFormat: (v) => bytes(v, 0) });
    const netChart = new LineChart(netBox, [{ key: 'rx', label: 'Empfangen', color: '--teal', format: (v) => bytes(v) + '/s' }, { key: 'tx', label: 'Gesendet', color: '--pink', format: (v) => bytes(v) + '/s' }], { yFormat: (v) => bytes(v, 0) });
    const ioChart = new LineChart(ioBox, [{ key: 'ioR', label: 'Lesen', color: '--teal', format: (v) => bytes(v) + '/s' }, { key: 'ioW', label: 'Schreiben', color: '--pink', format: (v) => bytes(v) + '/s' }], { yFormat: (v) => bytes(v, 0), emptyText: 'Datenträger-Werte gibt es nur auf dem Linux-Server' });
    charts.push(cpuChart, memChart, netChart, ioChart);
    hostCharts = { cpuChart, memChart, netChart, range };
    const sys = await api.get('/panel/system').catch(() => null);
    const setInfo = (i) => mount(info,
      h('div.row', {}, h('span.muted.grow', {}, 'Name'), h('b.ellipsis', {}, i.hostname)),
      h('div.row', {}, h('span.muted.grow', {}, 'System'), h('span', {}, `${i.platform === 'linux' ? 'Linux' : i.platform === 'win32' ? 'Windows' : i.platform} · ${i.arch}`)),
      h('div.row', {}, h('span.muted', {}, 'CPU'), h('span.grow.ellipsis', { style: { textAlign: 'right' }, title: i.cpuModel }, i.cpuModel)),
      h('div.row', {}, h('span.muted.grow', {}, 'Kerne'), h('span', {}, i.physicalCores && i.physicalCores !== i.cores ? `${i.physicalCores} Kerne / ${i.cores} Threads` : `${i.cores}`)),
      i.virt ? h('div.row', {}, h('span.muted.grow', {}, 'Virtualisierung'), h('span', {}, i.virt)) : null,
      h('div.row', {}, h('span.muted.grow', {}, 'Laufzeit'), h('span', {}, duration(i.uptime * 1000))));
    if (sys) setInfo(sys.info);
    async function loadHist() {
      const m = await api.get('/panel/system/metrics?range=' + range.v).catch(() => null);
      if (!m) return;
      cpuChart.setData(m.rows, m.fields); memChart.setData(m.rows, m.fields); netChart.setData(m.rows, m.fields); ioChart.setData(m.rows, m.fields);
      sparkCpu.setData(m.rows.slice(-120), m.fields.map((f) => (f === 'cpu' ? 'v' : f)), false);
      memChart.opts.max = sys ? sys.info.memTotal : undefined;
    }
    await loadHist();
    // SSD-/Festplatten-Gesundheit (ändert sich langsam – jede Minute nachsehen)
    const loadDisks = async () => { const dk = await api.get('/panel/system/disks').catch(() => null); if (dk) renderDisks(diskBody, dk); };
    loadDisks();
    const diskT = setInterval(loadDisks, 60e3);
    cleanups.push(() => clearInterval(diskT));
    live.sub('system');
    cleanups.push(() => live.unsub('system'));
    cleanups.push(live.on('system', ({ data: d }) => {
      if (range.v === '15m') {
        cpuChart.push(d.t, d); memChart.push(d.t, d); netChart.push(d.t, d); ioChart.push(d.t, d);
        cpuChart.opts.window = memChart.opts.window = netChart.opts.window = ioChart.opts.window = 15 * 60e3;
      }
      sparkCpu.opts.window = 4 * 60e3;
      sparkCpu.push(d.t, { v: d.cpu });
      tCpu.value.innerHTML = `${num(d.cpu, 0)}<small>%</small>`;
      tCpu.sub.textContent = t(`Load ${num(d.load, 2)} · ${d.perCore ? d.perCore.length : ''} Kerne`);
      const ti = d.tempInfo;
      cpuNow.textContent = num(d.cpu, 1) + ' %' + (ti ? ` · ${num(ti.temp, 0)} °C` : '');
      // Temperatur-Farbe: bis 60 °C grün, bis 75 °C orange, darüber (oder nahe der Herstellergrenze) rot
      const hot = ti && (ti.temp >= 80 || (ti.crit && ti.temp >= ti.crit - 10));
      const tcol = !ti ? '--gray' : hot ? '--red' : ti.temp >= 65 ? '--orange' : '--green';
      cpuRing.set(d.cpu, num(d.cpu, 0) + '%', d.mhz ? (d.mhz / 1000).toFixed(1).replace('.', ',') + ' GHz' : '');
      tempRing.set(ti ? ti.temp : 0, ti ? num(ti.temp, 0) + '°' : '–', ti ? (ti.crit ? `Grenze ${num(ti.crit, 0)}°` : 'Celsius') : (sys && sys.info.platform !== 'linux' ? 'nur Linux' : sys && sys.info.virt ? 'VM' : 'kein Fühler'), tcol);
      lv.cpu.textContent = num(d.cpu, 1) + ' %';
      lv.mhz.textContent = d.mhz ? num(d.mhz / 1000, 2) + ' GHz' : '–';
      lv.temp.textContent = ti ? `${num(ti.temp, 1)} °C${ti.coreMax != null && ti.coreMax > ti.temp ? t(` (heißester Kern ${num(ti.coreMax, 0)} °C)`) : ''}` : t(sys && sys.info.platform !== 'linux' ? 'nur auf Linux' : sys && sys.info.virt ? 'in der VM nicht sichtbar' : 'kein Fühler gefunden');
      lv.temp.style.color = ti ? `var(${tcol})` : '';
      lv.ram.textContent = `${bytes(d.memUsed)} / ${bytes(d.memTotal)}`;
      lv.swap.textContent = d.swapTotal ? `${bytes(d.swapUsed)} / ${bytes(d.swapTotal)}` : t('keine');
      lv.disk.textContent = d.diskTotal ? t(`${bytes(d.diskUsed)} / ${bytes(d.diskTotal)} (${bytes(d.diskTotal - d.diskUsed)} frei)`) : '–';
      lv.load.textContent = sys && sys.info.platform === 'win32' ? t('nur auf Linux') : [d.load, d.load5, d.load15].map((x) => (x == null ? '–' : num(x, 2))).join(' / ');
      memNow.textContent = `${bytes(d.memUsed)} / ${bytes(d.memTotal)}`;
      netNow.textContent = `↓ ${bytes(d.rx)}/s  ↑ ${bytes(d.tx)}/s`;
      ioNow.textContent = d.ioR != null ? t(`Lesen ${bytes(d.ioR)}/s · Schreiben ${bytes(d.ioW)}/s`) : '';
      memRing.set(d.mem, null, bytes(d.memUsed, 0));
      if (d.diskTotal) diskRing.set((d.diskUsed / d.diskTotal) * 100, null, `${bytes(d.diskTotal - d.diskUsed, 0)} frei`);
      if (d.perCore) {
        if (cores.children.length !== d.perCore.length) mount(cores, d.perCore.map(() => h('i', { title: '' }, h('b'))));
        d.perCore.forEach((v, i) => { const b = cores.children[i].firstChild; b.style.height = v + '%'; b.style.background = color(v > 90 ? '--red' : v > 70 ? '--orange' : '--accent'); cores.children[i].title = t(`Kern ${i + 1}: ${v}%`); });
      }
    }));
  }

  // ---------- Server ----------
  const grid = h('div.grid.auto.stagger');
  page.append(h('div.row.mt-24', { style: { marginBottom: '12px' } }, h('h2.grow', {}, 'Server'), S.servers.size > 1 ? h('button.btn.sm', { onclick: openOrder }, ic('list'), 'Ordnen') : null), grid);
  const cards = new Map();

  function card(s) {
    const st = s.stats || {};
    const stats = {
      players: h('b', {}, '–'), tps: h('b', {}, '–'), cpu: h('b', {}, '–'), ram: h('b', {}, '–'),
    };
    const sparkBox = h('div.sc-spark');
    const status = h('span');
    const foot = h('div.sc-foot');
    const meta = h('div.sc-meta.ellipsis');
    const el = h('div.card.server-card', { onclick: () => go(`/server/${s.id}`) },
      h('div.sc-top', {}, serverIcon(s), h('div.grow', { style: { minWidth: 0 } }, h('div.sc-name.ellipsis', {}, s.name), meta), status),
      h('div.sc-stats', {},
        h('div.sc-stat', {}, stats.players, h('span', {}, 'SPIELER')),
        h('div.sc-stat', {}, stats.tps, h('span', {}, 'TPS')),
        h('div.sc-stat', {}, stats.cpu, h('span', {}, 'CPU')),
        h('div.sc-stat', {}, stats.ram, h('span', {}, 'RAM'))),
      sparkBox, foot);
    const chart = new LineChart(sparkBox, [{ key: 'cpu', label: 'CPU', color: s.color || '--accent' }], { spark: true, window: 5 * 60e3 });
    charts.push(chart);
    const c = { el, s, stats, status, foot, meta, chart, key: '' };
    api.get(`/servers/${s.id}/metrics?range=5m`).then((m) => chart.setData(m.rows, m.fields)).catch(() => {});
    return c;
  }
  function updateCard(c) {
    const s = S.servers.get(c.s.id) || c.s;
    const st = s.stats || {};
    const on = s.state === 'online';
    c.stats.players.textContent = on ? `${st.players || 0}${st.maxPlayers ? '/' + st.maxPlayers : ''}` : '–';
    c.stats.tps.textContent = on ? tpsText(st.tps) : '–';
    c.stats.tps.style.color = on && st.tps != null ? `var(${tpsColor(st.tps)})` : '';
    c.stats.cpu.textContent = on || s.state === 'starting' ? num(st.cpu, 0) + '%' : '–';
    c.stats.ram.textContent = on || s.state === 'starting' ? bytes(st.mem, 0) : '–';
    c.meta.textContent = `${s.loader ? t(s.loader.name) : s.type} ${s.mcVersion || ''} · Port ${s.port}`;
    const key = s.state + '|' + (s.perms || []).join() + '|' + s.installed + '|' + !!s.updateAvailable;
    if (key !== c.key) {
      c.key = key;
      mount(c.status, statusBadge(s.state));
      mount(c.foot, powerButtons(s, { size: 'sm' }), h('span.spacer'),
        s.updateAvailable ? h('span.badge.accent', { title: 'Update verfügbar' }, ic('arrowUp'), 'Update') : null,
        (s.perms || []).includes('console.read') ? h('button.btn.sm.plain', { onclick: (e) => { e.stopPropagation(); go(`/server/${s.id}/console`); } }, ic('terminal'), 'Konsole') : null);
    }
  }
  function renderGrid() {
    const groups = S.serverGroups();
    const list = groups.flatMap((g) => g.servers);
    if (!list.length) {
      cards.clear();
      mount(grid, h('div.card.span-all', {}, empty('server', 'Noch keine Server', 'Erstelle deinen ersten Minecraft-Server – Paper, Fabric, Forge, NeoForge, Folia und viele mehr. Java wird automatisch eingerichtet.', S.has('servers.create') ? h('button.btn.primary.lg.mt-8', { onclick: () => openCreate() }, ic('plus'), 'Server erstellen') : null)));
      return;
    }
    const ids = new Set(list.map((s) => s.id));
    for (const [id, c] of cards) if (!ids.has(id)) { c.chart.destroy(); c.el.remove(); cards.delete(id); }
    if (grid.querySelector('.empty')) grid.innerHTML = '';
    // Gruppen-Überschriften (1.9.0) stehen als ganze Zeile zwischen den Kacheln; zugeklappt sind die Kacheln nur versteckt
    for (const el of grid.querySelectorAll('.grid-group')) el.remove();
    let i = 0;
    const place = (el) => { if (grid.children[i] !== el) grid.insertBefore(el, grid.children[i] || null); i++; };
    for (const g of groups) {
      if (g.head) place(groupHead(g, 'grid-group'));
      for (const s of g.servers) {
        let c = cards.get(s.id);
        if (!c) { c = card(s); cards.set(s.id, c); }
        place(c.el);
        c.el.classList.toggle('hidden', g.closed);
        updateCard(c);
      }
    }
  }
  renderGrid();
  renderBanners();
  updateTiles();
  cleanups.push(S.on('layout', renderGrid));
  cleanups.push(S.on('servers', () => { renderGrid(); renderBanners(); updateTiles(); }));
  cleanups.push(S.on('stats', ({ sid, stats, t }) => {
    const c = cards.get(sid);
    if (c) { updateCard(c); c.chart.push(t, stats); }
  }));
  const tileTimer = setInterval(updateTiles, 4000);
  cleanups.push(() => clearInterval(tileTimer));
  return { cleanup: () => { cleanups.forEach((f) => f()); charts.forEach((c) => c.destroy()); } };
}

// ---------- Datenträger-Karte (SMART) ----------
function renderDisks(el, d) {
  const kv = (k, v) => h('div.row', {}, h('span.muted.grow', {}, k), h('b.tnum', {}, v));
  const parts = [];
  const devs = (d.smart && d.smart.devices) || [];
  for (const x of devs) {
    const wear = x.wearUsed;
    const wcol = wear == null ? '--gray' : wear >= 90 ? '--red' : wear >= 70 ? '--orange' : '--green';
    parts.push(h('div.col.gap-4.small', { style: { padding: '10px 12px', borderRadius: '10px', background: 'var(--card-2)' } },
      h('div.row', {}, h('b.grow.ellipsis', { title: x.model }, x.model || x.name), h('span.badge', {}, x.ssd ? 'SSD' : 'HDD'),
        x.healthy === false ? h('span.badge.red', {}, 'Fehler!') : x.healthy ? h('span.badge.green', {}, 'Gesund') : null),
      h('div.tiny.muted', {}, [x.name, x.capacity ? bytes(x.capacity, 0) : null, x.serial].filter(Boolean).join(' · ')),
      wear != null ? h('div.mt-8', {}, h('div.row.tiny', {}, h('span.muted.grow', {}, 'Lebensdauer verbraucht'), h('b', {}, wear + ' %')), h('div.meter', { style: { marginTop: '4px' } }, h('i', { style: { width: Math.min(100, wear) + '%', background: `var(${wcol})` } }))) : null,
      x.written != null ? kv('Insgesamt geschrieben', bytes(x.written)) : null,
      x.read != null ? kv('Insgesamt gelesen', bytes(x.read)) : null,
      x.hours != null ? kv('Betriebsstunden', num(x.hours) + ' h') : null,
      x.temp != null ? kv('Temperatur', x.temp + ' °C') : null));
  }
  if (devs.length && d.smart.t) parts.push(h('div.tiny.faint', {}, t('SMART-Werte, Stand') + ' ' + ago(d.smart.t) + ' ' + t('(alle 10 Minuten)')));
  if (d.sinceBoot && (d.sinceBoot.read || d.sinceBoot.written)) parts.push(h('div.col.gap-4.small', {}, h('div.tiny.muted', {}, 'Seit dem letzten Systemstart (' + duration(d.sinceBoot.uptime * 1000) + ')'), kv('Gelesen', bytes(d.sinceBoot.read)), kv('Geschrieben', bytes(d.sinceBoot.written))));
  if (!devs.length) {
    if (d.platform !== 'linux') parts.push(h('p.small.muted', {}, 'SSD-Werte gibt es nur auf dem Linux-Server.'));
    else if (d.virt) parts.push(h('p.small.muted', {}, `CraftDock läuft in einer virtuellen Maschine (${d.virt}). Die echte SSD ist hier nicht sichtbar – Lebensdauer und Verschleiß findest du auf dem Host (z. B. bei Proxmox unter Node → Disks).`));
    else if (!d.helper) parts.push(h('div.col.gap-8', {}, h('p.small.muted', {}, 'Für „insgesamt geschrieben", Verschleiß und Temperatur einmalig auf dem Server als root ausführen:'), d.setupCommand ? copyField(d.setupCommand + langFlag()) : null));
    else parts.push(h('p.small.muted', {}, d.smart ? 'Keine SSD/Festplatte mit SMART-Werten gefunden.' : 'Noch keine Werte – erscheinen innerhalb von 10 Minuten.'));
  }
  mount(el, parts);
}
