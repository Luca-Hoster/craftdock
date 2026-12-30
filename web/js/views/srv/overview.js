import { api, live } from '../../api.js';
import { S } from '../../state.js';
import { h, ic, mount, bytes, num, duration, ago, timeStr, segmented, toastError, toast, copyText, copyField, busy, playerHead, empty, toggle, esc, extImg, t } from '../../ui.js';
import { LineChart, ring, tpsColor, color } from '../../chart.js';
import { motdToHtml } from '../../ansi.js';
import { go } from '../../app.js';
import { tpsText, serverAddress, askBackup, showUpdate } from '../common.js';

const EV = {
  start: ['play', '--accent', (e) => `Start ausgelöst${e.by ? ' von ' + e.by : ''}`],
  online: ['success', '--green', (e) => `Online nach ${num(e.took, 1)} s`],
  stop: ['stop', '--gray', (e) => `Gestoppt${e.reason && e.reason !== 'manual' ? ' (' + t({ sleep: 'Schlafmodus', restart: 'Neustart', schedule: 'Zeitplan', 'panel-shutdown': 'Panel beendet', restore: 'Wiederherstellung' }[e.reason] || e.reason) + ')' : ''}`],
  crash: ['error', '--red', (e) => `Absturz${e.title ? ': ' + e.title : ''} (Code ${e.code})`],
  join: ['door', '--accent', (e) => `${e.player} ist beigetreten`],
  leave: ['logout', '--indigo', (e) => `${e.player} hat verlassen (${duration(e.duration, true)})`],
  backup: ['backup', '--orange', (e) => `Backup erstellt (${bytes(e.size)})`],
  backupFailed: ['error', '--red', (e) => `Backup fehlgeschlagen: ${e.error}`],
  restore: ['history', '--orange', () => 'Backup wiederhergestellt'],
  lag: ['warn', '--yellow', (e) => `Lag: ${e.ms} ms (${e.ticks} Ticks) hinterher`],
  sleep: ['moon', '--teal', () => 'Schlafmodus aktiviert'],
  wake: ['sun', '--yellow', (e) => `${e.player || 'Jemand'} hat den Server geweckt`],
  installed: ['box', '--green', (e) => `Software installiert (${e.build || ''})`],
  installFailed: ['error', '--red', (e) => `Installation fehlgeschlagen: ${e.error}`],
  death: ['skull', '--gray', (e) => `${e.player} ${e.msg}`],
  advancement: ['star', '--yellow', (e) => `${e.player}: ${e.name}`],
  extract: ['archive', '--purple', (e) => (e.ok ? `Archiv ${e.file} entpackt (${e.files} Dateien)` : `Entpacken von ${e.file} fehlgeschlagen`)],
};

export default async function overview(ctx) {
  const { sid } = ctx;
  const s = () => ctx.server();
  const perms = s().perms || [];
  const el = h('div.col.gap-16');
  const offs = [];
  const charts = [];

  // ---------- Hinweise (Crash-Doktor, Updates, Neustart) ----------
  const notices = h('div.col.gap-12');
  el.append(notices);
  function renderNotices() {
    const v = s();
    const parts = [];
    if (!v.installed && v.state !== 'installing') parts.push(h('div.banner.orange', {}, ic('warn'), h('div.grow', {}, h('div.b-title', {}, 'Software nicht installiert'), h('div.b-text', {}, 'Die Installation ist fehlgeschlagen oder wurde unterbrochen.')), perms.includes('settings') ? h('button.btn.sm', { onclick: (e) => busy(e.currentTarget, () => api.post(`/servers/${sid}/fix`, { type: 'reinstall' }).catch(toastError)) }, 'Erneut installieren') : null));
    if (v.lastCrash && (v.state === 'crashed' || v.state === 'offline')) parts.push(crashDoctor(v));
    if (v.needsRestart) parts.push(h('div.banner.orange', {}, ic('restart'), h('div.grow', {}, h('div.b-title', {}, 'Neustart empfohlen'), h('div.b-text', {}, v.needsRestart)), perms.includes('power') && v.state === 'online' ? h('button.btn.sm', { onclick: () => api.post(`/servers/${sid}/power`, { action: 'restart' }) }, 'Neu starten') : null));
    if (showUpdate(v)) parts.push(h('div.banner', {}, ic('arrowUp'), h('div.grow', {}, h('div.b-title', {}, `Update verfügbar: Build ${v.updateAvailable.label}`), h('div.b-text', {}, `Installiert: ${v.build}. Vor dem Update kannst du wählen, ob ein Backup erstellt wird.`)),
      h('button.btn.sm.primary', { onclick: (e) => { const btn = e.currentTarget; installUpdate(v, btn); } }, 'Aktualisieren'),
      h('button.icon-btn', { title: 'Hinweis ausblenden (für alle) – erscheint wieder beim nächsten neuen Build', onclick: async () => { try { await api.post(`/servers/${sid}/update/dismiss`); v.updateDismissed = String(v.updateAvailable.build); renderNotices(); } catch (e2) { toastError(e2); } } }, ic('x'))));
    mount(notices, parts);
  }
  async function installUpdate(v, btn) {
    const c = await askBackup(`Update auf Build ${v.updateAvailable.label}?`, v.state === 'offline' || v.state === 'crashed' ? 'Die neue Server-Software wird jetzt installiert.' : 'Der Server läuft – das Update wird beim nächsten Neustart installiert.');
    if (!c) return;
    await busy(btn, async () => { try { const r = await api.post(`/servers/${sid}/update`, c); toast(r.pending ? 'Update vorgemerkt' : 'Update läuft', r.pending ? 'Wird beim nächsten Neustart angewendet.' : c.backup ? 'Sicherheits-Backup wird erstellt …' : 'Installation läuft (ohne Backup) …', 'success'); } catch (e2) { toastError(e2); } });
  }
  function crashDoctor(v) {
    const c = v.lastCrash;
    const f = c.findings || [];
    return h('div.card', { style: { boxShadow: '0 0 0 1.5px color-mix(in srgb, var(--red) 45%, transparent), var(--shadow-sm)' } },
      h('div.card-head', {}, h('div.card-title-icon', { style: { background: 'var(--red)' } }, ic('wrench')), h('div.grow', {}, h('h3', {}, 'Crash-Doktor'), h('div.small.muted', {}, `Absturz ${ago(c.at)} · Exit-Code ${c.code}`)),
        h('button.btn.sm.plain', { onclick: async () => { await api.post(`/servers/${sid}/fix`, { type: 'none' }).catch(() => {}); v.lastCrash = null; renderNotices(); } }, 'Ausblenden')),
      f.length ? h('div.col.gap-8', {}, f.map((x) => h('div.row.top', { style: { padding: '10px 12px', borderRadius: '10px', background: 'var(--card-2)' } },
        h('div', { style: { color: 'var(--red)', marginTop: '1px' } }, ic('warn')), h('div.grow', {}, h('b', {}, x.title), h('div.small.muted', {}, x.hint)),
        // Client-Mod-Lösungen brauchen das Add-on-Recht; „Client-Mods prüfen" öffnet die Prüfung im Add-ons-Tab
        x.fix && x.fix.type === 'clientScan' ? (perms.includes('addons') ? h('button.btn.sm', { onclick: () => go(`/server/${sid}/addons/clientcheck`) }, ic('wand'), x.fix.label) : null)
          : x.fix && perms.includes('settings') && (x.fix.type !== 'disableMod' || perms.includes('addons')) ? h('button.btn.sm.primary', { onclick: (e) => busy(e.currentTarget, async () => { try { await api.post(`/servers/${sid}/fix`, x.fix); toast('Lösung angewendet', x.fix.label, 'success'); await ctx.refresh(); renderNotices(); } catch (e2) { toastError(e2); } }) }, ic('wand'), x.fix.label) : null)))
        : h('p.small.muted', {}, 'Keine bekannte Ursache erkannt. Die markierten Zeilen unten helfen bei der Suche.'),
      c.errLines && c.errLines.length ? h('details.mt-12', {}, h('summary.small', { style: { cursor: 'pointer', fontWeight: 600 } }, `Fehlerzeilen (${c.errLines.length})`), h('pre.console-out', { style: { background: 'var(--console-bg)', color: 'var(--console-text)', borderRadius: '8px', maxHeight: '240px', marginTop: '8px' } }, c.errLines.join('\n'))) : null,
      c.report && c.report.file ? h('div.row.mt-12', {}, h('span.small.muted.grow', {}, c.report.description || 'Crash-Report vorhanden'), perms.includes('files.read') ? h('button.btn.sm', { onclick: () => go(`/server/${sid}/files/${c.report.file}`) }, ic('fileText'), 'Crash-Report öffnen') : null) : null);
  }
  renderNotices();
  offs.push(S.on('server', (id) => id === sid && renderNotices()), S.on('servers', renderNotices));

  // ---------- Verbindung ----------
  const addrEl = h('code.grow', { style: { fontSize: '14px', fontWeight: 600, wordBreak: 'break-all' } });
  const addrHint = h('div.tiny.faint.mt-8');
  const renderAddr = () => {
    const v = s();
    addrEl.textContent = serverAddress(v);
    // Bei eigener Adresse zusätzlich die direkte Adresse zeigen (z. B. fürs Heimnetz)
    if (v.address) {
      const direct = serverAddress({ ...v, address: '' });
      addrHint.textContent = direct !== v.address ? t(`Direkt: ${direct}`) : '';
    } else addrHint.textContent = perms.includes('settings') ? t('Eigene Adresse (z. B. mc.deine-domain.de) unter Einstellungen → Netzwerk festlegen.') : '';
  };
  renderAddr();
  const motdEl = h('div.small', { style: { fontFamily: 'var(--mono)', background: '#2b2b2b', color: '#aaa', padding: '8px 10px', borderRadius: '8px', minHeight: '38px', lineHeight: 1.4 } });
  const favicon = h('img', { style: { width: '38px', height: '38px', imageRendering: 'pixelated', borderRadius: '4px', background: '#3a3a3a', flexShrink: 0 } });
  const links = h('div.col.gap-8');
  // Adresse und Serverlisten-Vorschau als zwei Blöcke: schmal untereinander, bei mittlerer Breite (Panel auf halbem
  // Bildschirm) liegt die Karte flach über die ganze Breite mit beiden Blöcken nebeneinander – keine Lücke daneben
  const connCard = h('div.card.conn-card', {},
    h('div.card-head', {}, h('div.card-title-icon', { style: { background: 'var(--green)' } }, ic('gamepad')), h('h3.grow', {}, 'Verbinden')),
    h('div.conn-body', {},
      h('div.conn-addr', {},
        h('div.row', { style: { background: 'var(--card-2)', borderRadius: '10px', padding: '10px 12px' } }, addrEl, h('button.btn.sm', { onclick: () => copyText(serverAddress(s())) }, ic('copy'), 'Kopieren')),
        addrHint),
      h('div.conn-prev', {},
        h('div.row.top', {}, favicon, motdEl),
        h('p.tiny.faint.mt-8', {}, 'So sieht dein Server in der Serverliste aus.'))),
    links);
  let linkSig = '';
  const renderConn = async () => {
    const v = s();
    const st = v.stats || {};
    motdEl.innerHTML = motdToHtml(st.motd) || esc('A Minecraft Server');
    if (st.favicon) favicon.src = st.favicon; else favicon.removeAttribute('src');
    const full = await api.get(`/servers/${sid}`).catch(() => null);
    if (!full) return;
    const wl = full.webLinks || [], open = !!full.mapPublic;
    // Öffentliche Adresse des Panels, sonst die aus der Adresszeile (die gilt evtl. nur im Heimnetz)
    const pub = `${full.publicBase || location.origin}/pub/map/${sid}/`;
    const home = /^https?:\/\/(localhost|127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|\[|[^/.:]+(:\d+)?\/|[^/]+\.(local|lan|home|localhost|fritz\.box)[:/])/i.test(pub);
    // Nur bei Änderungen neu aufbauen – sonst ginge alle 30 s eine Markierung im Link verloren
    const sig = JSON.stringify([wl, open, pub]);
    if (sig === linkSig) return;
    linkSig = sig;
    // Name links (wird nie überdeckt), Schalter + „Öffnen“ rechts – am Handy rutschen sie zusammen darunter
    mount(links, wl.map((w) => h('div.row.mt-8.map-row', { style: { padding: '10px 12px', borderRadius: '10px', background: 'var(--card-2)' } },
      h('div.addon-icon.sm', {}, extImg(w.icon) ? h('img', { src: extImg(w.icon) }) : ic('map')), h('div.map-name', {}, h('b', {}, w.title), h('div.tiny.muted', {}, `Webkarte · Port ${w.port}`)),
      h('div.row.map-ctrl', {},
        perms.includes('settings') ? h('label.row.tiny.muted', { title: 'Karte ohne Anmeldung ansehen lassen' }, 'Öffentlich', toggle(open, async (on, input) => {
          input.disabled = true;
          try { await api.patch(`/servers/${sid}`, { mapPublic: on }); await renderConn(); } catch (e) { input.checked = !on; toastError(e); }
          input.disabled = false;
        })) : null,
        h('a.btn.sm', { href: open ? pub : `/map/${sid}/`, target: '_blank', rel: 'noopener' }, ic('external'), 'Öffnen')),
      open ? h('div.map-link', {}, h('div.tiny.muted', {}, 'Öffentlicher Link – ohne Anmeldung'), copyField(pub),
        home ? h('div.tiny.faint', {}, 'Dieser Link geht nur in deinem Netzwerk. Für alle erreichbar wird er unter Einstellungen → Öffentlich machen.') : null) : null)));
  };

  // ---------- Kennzahlen ----------
  const tpsRing = ring({ value: 0, size: 96, stroke: 9 });
  const cpuRing = ring({ value: 0, size: 96, stroke: 9, color: '--orange' });
  const ramRing = ring({ value: 0, size: 96, stroke: 9, color: '--purple' });
  const kv = (label) => { const b = h('b.tnum', {}, '–'); return { b, el: h('div.row', {}, h('span.muted.grow', {}, label), b) }; };
  const k = { mspt: kv('MSPT (ms/Tick)'), players: kv('Spieler'), ping: kv('Ping (lokal)'), uptime: kv('Laufzeit'), start: kv('Startzeit'), version: kv('Version') };
  const statsCard = h('div.card.span-2', {},
    h('div.card-head', {}, h('div.card-title-icon', { style: { background: 'var(--accent)' } }, ic('activity')), h('h3.grow', {}, 'Live-Leistung')),
    h('div.row.wrap', { style: { justifyContent: 'space-around', gap: '20px' } },
      h('div.col', { style: { alignItems: 'center' } }, tpsRing, h('span.tiny.muted', {}, 'TPS')),
      h('div.col', { style: { alignItems: 'center' } }, cpuRing, h('span.tiny.muted', {}, 'CPU')),
      h('div.col', { style: { alignItems: 'center' } }, ramRing, h('span.tiny.muted', {}, 'RAM')),
      h('div.col.gap-4.small', { style: { minWidth: '220px', flex: '1', maxWidth: '320px' } }, Object.values(k).map((x) => x.el))));
  const renderStats = () => {
    const v = s(), st = v.stats || {};
    const on = v.state === 'online';
    const proxy = v.loader && v.loader.proxy;
    if (proxy) tpsRing.set(0, '–', 'Proxy');
    else tpsRing.set(on && st.tps != null ? (st.tps / 20) * 100 : 0, on ? tpsText(st.tps) : '–', on ? (st.tpsNoAnswer ? 'keine Antwort – starker Lag?' : st.tps == null ? 'wird ermittelt' : st.tps >= 19.5 ? 'perfekt' : st.tps >= 17 ? 'gut' : 'Lag') : 'offline', on && st.tpsNoAnswer ? '--red' : on && st.tps != null ? tpsColor(st.tps) : '--gray');
    cpuRing.set(on ? st.cpu : 0, on ? num(st.cpu, 0) + '%' : '–', on && st.cpuRaw ? `${num(st.cpuRaw / 100, 1)} Kerne` : '');
    const memPct = st.mem ? (st.mem / (v.memoryMax * 1048576)) * 100 : 0;
    ramRing.set(on ? memPct : 0, on ? bytes(st.mem, 1) : '–', `von ${num(v.memoryMax / 1024, 1)} GB`);
    k.mspt.b.textContent = on && st.mspt != null ? num(st.mspt, 1) : '–';
    k.mspt.b.style.color = on && st.mspt != null ? `var(${st.mspt < 35 ? '--green' : st.mspt < 50 ? '--orange' : '--red'})` : '';
    k.players.b.textContent = on ? `${st.players || 0} / ${st.maxPlayers || '–'}` : '–';
    k.ping.b.textContent = on && st.ping != null ? st.ping + ' ms' : '–';
    k.uptime.b.textContent = on && v.onlineAt ? duration(Date.now() - v.onlineAt) : '–';
    k.start.b.textContent = st.startupTime ? num(st.startupTime, 1) + ' s' : '–';
    k.version.b.textContent = st.version || v.mcVersion || '–';
  };

  // ---------- Online-Spieler ----------
  const playersBox = h('div.col');
  const playersCard = h('div.card', {}, h('div.card-head', {}, h('div.card-title-icon', { style: { background: 'var(--indigo)' } }, ic('users')), h('h3.grow', {}, 'Online'), h('button.btn.sm.plain', { onclick: () => go(`/server/${sid}/players`) }, 'Alle', ic('chevronRight'))), playersBox);
  const renderPlayers = () => {
    const list = s().players || [];
    mount(playersBox, list.length ? list.slice(0, 12).map((p) => h('div.row', { style: { padding: '5px 0' } }, playerHead(p), h('b.grow', {}, p))) : h('div.small.muted', { style: { padding: '10px 0' } }, s().state === 'online' ? 'Gerade ist niemand online.' : 'Server ist offline.'));
  };

  el.append(h('div.grid.c3.ov-top', {}, statsCard, connCard));
  renderStats(); renderConn(); renderPlayers();

  // ---------- Diagramme ----------
  const range = { v: '15m' };
  const mk = (series, opts) => { const box = h('div.chart-box'); const c = new LineChart(box, series, opts); charts.push(c); return { box, c }; };
  const cTps = mk([{ key: 'tps', label: 'TPS', color: '--green', format: (v) => num(v, 2) }, { key: 'mspt', label: 'MSPT', color: '--orange', format: (v) => num(v, 1) + ' ms' }], { yFormat: (v) => num(v, 0), emptyText: 'Keine Tick-Daten (Server offline oder Proxy)' });
  const cCpu = mk([{ key: 'cpu', label: 'CPU', color: '--accent', format: (v) => num(v, 1) + ' %' }], { yFormat: (v) => Math.round(v) + '%' });
  const cRam = mk([{ key: 'mem', label: 'RAM', color: '--purple', format: (v) => num(v, 0) + ' MB' }], { max: s().memoryMax, yFormat: (v) => (v >= 1024 ? num(v / 1024, 1) + 'G' : Math.round(v) + 'M') });
  const cPl = mk([{ key: 'players', label: 'Spieler', color: '--indigo', format: (v) => num(v, 0) }], { yFormat: (v) => num(v, 0), max: 4 });
  // Datenträger: wie viel liest/schreibt dieser Server gerade (Linux: /proc/<pid>/io)
  const cIo = mk([{ key: 'ioR', label: 'Lesen', color: '--teal', format: (v) => bytes(v) + '/s' }, { key: 'ioW', label: 'Schreiben', color: '--pink', format: (v) => bytes(v) + '/s' }], { yFormat: (v) => bytes(v, 0), emptyText: 'Keine Datenträger-Werte (Server offline oder Windows)' });
  const ioNow = h('span.small.muted.tnum');
  const renderIoNow = () => { const st = s().stats || {}; ioNow.textContent = s().state === 'online' && st.ioR != null ? `↓ ${bytes(st.ioR)}/s  ↑ ${bytes(st.ioW)}/s` + (st.ioWriteTotal != null ? t(` · seit Start ${bytes(st.ioReadTotal)} gelesen, ${bytes(st.ioWriteTotal)} geschrieben`) : '') : ''; };
  const chartCard = (t, ico, col, c, extra) => h('div.card', {}, h('div.card-head', {}, h('div.card-title-icon', { style: { background: `var(${col})` } }, ic(ico)), h('h3.grow', {}, t), extra || null), c.box);
  el.append(
    h('div.row.range-row', {}, h('h2.grow', {}, 'Verlauf'), segmented([{ value: '15m', label: '15 Min' }, { value: '1h', label: '1 Std' }, { value: '6h', label: '6 Std' }, { value: '24h', label: '24 Std' }, { value: '7d', label: '7 Tage' }], range.v, (v) => { range.v = v; load(); }, { small: true })),
    h('div.grid.c2', {},
      chartCard('Tickrate', 'activity', '--green', cTps, h('div.chart-legend', {}, h('span', {}, h('i', { style: { background: 'var(--green)' } }), 'TPS'), h('span', {}, h('i', { style: { background: 'var(--orange)' } }), 'MSPT'))),
      chartCard('Prozessor', 'cpu', '--accent', cCpu), chartCard('Arbeitsspeicher', 'memory', '--purple', cRam), chartCard('Spieler', 'users', '--indigo', cPl)),
    h('div.mt-16', {}, chartCard('Datenträger (I/O)', 'disk', '--teal', cIo, h('div.row.gap-12', {}, ioNow, h('div.chart-legend', {}, h('span', {}, h('i', { style: { background: 'var(--teal)' } }), 'Lesen'), h('span', {}, h('i', { style: { background: 'var(--pink)' } }), 'Schreiben'))))));
  async function load() {
    const m = await api.get(`/servers/${sid}/metrics?range=${range.v}`).catch(() => null);
    if (!m) return;
    for (const { c } of [cTps, cCpu, cRam, cPl, cIo]) { c.opts.window = range.v === '15m' ? 15 * 60e3 : null; c.setData(m.rows, m.fields); }
  }
  await load();
  offs.push(S.on('stats', ({ sid: id, stats, t }) => {
    if (id !== sid) return;
    renderStats(); renderIoNow();
    if (range.v === '15m') {
      const row = { ...stats, mem: stats.mem / 1048576 };
      for (const { c } of [cTps, cCpu, cRam, cPl, cIo]) c.push(t, row);
    }
  }));
  offs.push(S.on('server', (id) => { if (id === sid) { renderStats(); renderPlayers(); renderAddr(); } }));
  const tick = setInterval(renderStats, 1000);
  offs.push(() => clearInterval(tick));
  const connT = setInterval(renderConn, 30000);
  offs.push(() => clearInterval(connT));

  // ---------- Aktivität & Statistik ----------
  const timeline = h('div.timeline');
  const renderEvents = (list) => mount(timeline, list.length ? list.slice(-40).reverse().map((e) => {
    const [ico, col, txt] = EV[e.type] || ['info', '--gray', () => e.type];
    return h('div.tl-item', {}, h('div.tl-dot', { style: { background: `var(${col})` } }, ic(ico)), h('div.grow', {}, h('div.tl-text', {}, txt(e)), h('div.tl-time', {}, `${timeStr(e.t, true)} · ${ago(e.t)}`)));
  }) : h('div.small.muted', {}, 'Noch keine Ereignisse.'));
  let events = await api.get(`/servers/${sid}/events?types=start,online,stop,crash,join,leave,backup,backupFailed,restore,lag,sleep,wake,installed,installFailed,extract`).catch(() => []);
  renderEvents(events);
  offs.push(S.on('serverEvent', ({ sid: id, e }) => { if (id === sid && EV[e.type] && !['chat', 'death', 'advancement'].includes(e.type)) { events.push(e); renderEvents(events); } }));

  const an = await api.get(`/servers/${sid}/analytics`).catch(() => null);
  const topBox = h('div.col.gap-8');
  const heat = h('div.heat');
  if (an) {
    const max = Math.max(1, ...an.top.map((p) => p.playtime));
    mount(topBox, an.top.length ? an.top.slice(0, 8).map((p) => h('div.row', {}, playerHead(p.name), h('div.grow', {}, h('div.row', {}, h('b.grow', {}, p.name), h('span.small.muted.tnum', {}, duration(p.playtime, true))), h('div.meter.mt-8', {}, h('i', { style: { width: (p.playtime / max) * 100 + '%', background: 'var(--indigo)' } }))))) : h('div.small.muted', {}, 'Noch keine Spielzeit erfasst.'));
    const hm = Math.max(1, ...an.hours);
    mount(heat, an.hours.map((c, i) => h('i', { title: `${i}–${i + 1} Uhr: ${c} Beitritte`, style: { opacity: 0.12 + (c / hm) * 0.88 } })));
  }
  el.append(h('div.grid.c3', {},
    h('div.card', {}, h('div.card-head', {}, h('div.card-title-icon', { style: { background: 'var(--gray)' } }, ic('history')), h('h3', {}, 'Aktivität')), h('div', { style: { maxHeight: '420px', overflowY: 'auto' } }, timeline)),
    playersCard,
    h('div.card', {}, h('div.card-head', {}, h('div.card-title-icon', { style: { background: 'var(--yellow)' } }, ic('crown')), h('h3.grow', {}, 'Top-Spieler'), an ? h('span.small.muted', {}, `${an.total} bekannt`) : null), topBox,
      h('div.mt-16', {}, h('div.tiny.muted', { style: { marginBottom: '6px' } }, 'Beliebte Uhrzeiten (Beitritte)'), heat, h('div.slider-ticks.mt-8', {}, h('span', {}, '0 Uhr'), h('span', {}, '12'), h('span', {}, '23'))))));

  return { el, cleanup: () => { offs.forEach((f) => f()); charts.forEach((c) => c.destroy()); } };
}
