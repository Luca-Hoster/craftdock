import { locale, t } from '../../i18n.js';
import { api, live } from '../../api.js';
import { S } from '../../state.js';
import { h, ic, mount, toastError, sheet, bytes, dateTime, menu, copyText, debounce, busy } from '../../ui.js';
import { ansiToHtml, stripAnsi } from '../../ansi.js';

const COMMANDS = [
  ['help', 'Hilfe anzeigen'], ['list', 'Online-Spieler'], ['say ', 'Nachricht an alle'], ['tell ', 'Private Nachricht'], ['me ', 'Aktion'],
  ['op ', 'Operator-Rechte geben'], ['deop ', 'Operator-Rechte entziehen'], ['kick ', 'Spieler kicken'], ['ban ', 'Spieler bannen'], ['pardon ', 'Bann aufheben'], ['ban-ip ', 'IP bannen'],
  ['whitelist add ', 'Zur Whitelist'], ['whitelist remove ', 'Von Whitelist'], ['whitelist on', 'Whitelist an'], ['whitelist off', 'Whitelist aus'], ['whitelist list', 'Whitelist zeigen'], ['whitelist reload', 'Whitelist neu laden'],
  ['gamemode survival ', 'Überleben'], ['gamemode creative ', 'Kreativ'], ['gamemode spectator ', 'Zuschauer'], ['gamemode adventure ', 'Abenteuer'],
  ['tp ', 'Teleportieren'], ['give ', 'Item geben'], ['clear ', 'Inventar leeren'], ['kill ', 'Töten'], ['effect give ', 'Effekt geben'], ['xp add ', 'Erfahrung geben'],
  ['time set day', 'Tag'], ['time set night', 'Nacht'], ['time set noon', 'Mittag'], ['weather clear', 'Sonne'], ['weather rain', 'Regen'], ['weather thunder', 'Gewitter'],
  ['difficulty peaceful', 'Friedlich'], ['difficulty easy', 'Einfach'], ['difficulty normal', 'Normal'], ['difficulty hard', 'Schwer'],
  ['gamerule keepInventory true', 'Inventar behalten'], ['gamerule doDaylightCycle false', 'Zeit anhalten'], ['gamerule playersSleepingPercentage ', 'Schlaf-Prozent'], ['gamerule doMobSpawning ', 'Mob-Spawning'],
  ['save-all', 'Welt speichern'], ['save-all flush', 'Welt sofort speichern'], ['save-off', 'Autosave aus'], ['save-on', 'Autosave an'],
  ['seed', 'Seed anzeigen'], ['worldborder set ', 'Weltgrenze'], ['setworldspawn', 'Weltspawn setzen'], ['spawnpoint ', 'Spawnpunkt setzen'],
  ['tps', 'TPS (Paper/Spigot)'], ['mspt', 'Tick-Zeiten (Paper)'], ['tick query', 'Tick-Info (Vanilla 1.20.3+)'], ['plugins', 'Plugins auflisten'], ['version', 'Server-Version'],
  ['spark profiler start', 'spark: Profiler starten'], ['spark profiler stop', 'spark: Profiler stoppen'], ['spark tps', 'spark: TPS'], ['spark health', 'spark: Zustand'],
  ['chunky start', 'Chunky: Vorgenerierung starten'], ['chunky radius ', 'Chunky: Radius'], ['chunky pause', 'Chunky: pausieren'], ['chunky continue', 'Chunky: fortsetzen'], ['chunky progress', 'Chunky: Fortschritt'],
  ['lp editor', 'LuckPerms Web-Editor'], ['bluemap reload', 'BlueMap neu laden'], ['forge tps', 'Forge TPS'], ['neoforge tps', 'NeoForge TPS'], ['reload confirm', 'Neu laden (riskant)'], ['stop', 'Server stoppen'],
];
const QUICK = [['save-all', 'Speichern'], ['list', 'Spielerliste'], ['time set day', 'Tag'], ['weather clear', 'Sonne'], ['tps', 'TPS']];

export default async function consoleTab(ctx) {
  const { sid } = ctx;
  const srv = ctx.server();
  const canWrite = (srv.perms || []).includes('console.write');
  const prefKey = 'cd-console';
  const prefs = (() => { try { return JSON.parse(localStorage.getItem(prefKey) || '{}'); } catch { return {}; } })();
  const opt = { ts: prefs.ts ?? false, wrap: prefs.wrap ?? true, auto: true, filter: '' };
  const savePrefs = () => { try { localStorage.setItem(prefKey, JSON.stringify({ ts: opt.ts, wrap: opt.wrap, max: MAX })); } catch {} };
  const histKey = 'cd-hist-' + sid;
  let history = []; try { history = JSON.parse(localStorage.getItem(histKey) || '[]'); } catch {}
  let hIdx = history.length;

  const out = h('div.console-out');
  out.style.whiteSpace = opt.wrap ? 'pre-wrap' : 'pre';
  const small = matchMedia('(max-width: 640px)').matches; // Handy: kürzere Texte, Leiste zweizeilig (CSS)
  const filter = h('input.input.con-filter', { placeholder: 'Filtern …', style: { width: '180px' } });
  const maxSel = h('select.input.con-max', { title: 'Angezeigte Zeilen', style: { width: '112px', height: '26px', fontSize: '12px', background: 'rgba(255,255,255,.06)', color: '#fff', borderColor: 'rgba(255,255,255,.1)' }, onchange: () => { MAX = Number(maxSel.value); savePrefs(); if (lines.length > MAX) lines.splice(0, lines.length - MAX); rerender(); } },
    [500, 1000, 2500, 5000].map((n) => h('option', { value: n, selected: n === (Number(prefs.max) || 1000) }, `${n} Zeilen`)));
  const input = h('input', { placeholder: canWrite ? (small ? 'Befehl eingeben …' : 'Befehl eingeben … (Tab = vervollständigen, ↑↓ = Verlauf)') : 'Keine Berechtigung zum Senden', disabled: !canWrite, spellcheck: false, autocomplete: 'off' });
  const suggest = h('div.suggest.hidden');
  const jump = h('button.btn.sm.primary.jump-bottom.hidden', { onclick: () => { opt.auto = true; out.scrollTop = out.scrollHeight; jump.classList.add('hidden'); } }, ic('arrowDown'), 'Neue Ausgabe');
  const tglBtn = (label, key, fn) => {
    const b = h('button.btn.sm.plain', { style: { color: opt[key] ? '#fff' : 'rgba(255,255,255,.5)' }, onclick: () => { opt[key] = !opt[key]; b.style.color = opt[key] ? '#fff' : 'rgba(255,255,255,.5)'; savePrefs(); fn && fn(); } }, label);
    return b;
  };
  const wrapEl = h('div.console-wrap', { style: { position: 'relative' } },
    h('div.console-bar', {}, h('div.traffic', {}, h('i'), h('i'), h('i')), h('span.small.con-title', { style: { color: 'rgba(255,255,255,.6)', fontWeight: 600 } }, srv.name + ' — Konsole'), h('span.spacer'),
      filter, maxSel, tglBtn('Zeit', 'ts', rerender), tglBtn('Umbruch', 'wrap', () => { out.style.whiteSpace = opt.wrap ? 'pre-wrap' : 'pre'; }),
      h('button.icon-btn', { title: 'Mehr', onclick: (e) => moreMenu(e.currentTarget) }, ic('more'))),
    out, jump,
    h('div.console-in', {}, h('span.prompt', {}, '›'), input, suggest,
      canWrite ? h('div.row.hide-mobile', { style: { gap: '4px' } }, QUICK.map(([c, l]) => h('button.btn.sm.plain', { style: { color: 'rgba(255,255,255,.55)' }, title: c, onclick: () => send(c) }, l))) : null));

  let lines = [];
  let lastSeq = 0;
  let MAX = Number(prefs.max) || 1000;
  const classify = (e) => {
    let c = e.kind;
    if (c === 'out' || c === 'history') {
      const s = e.line;
      if (/\b(ERROR|SEVERE|FATAL)\b|Exception/.test(s)) c += ' error';
      else if (/\bWARN(ING)?\b/.test(s)) c += ' warn';
    }
    return c;
  };
  const lineEl = (e) => {
    let html = ansiToHtml(e.kind === 'panel' ? t(e.line) : e.line);
    if (opt.filter) {
      const re = new RegExp('(' + opt.filter.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + ')(?![^<]*>)', 'gi');
      html = html.replace(re, '<mark>$1</mark>');
    }
    const d = h('div.ln.' + classify(e).split(' ').join('.'), { rawHtml: (opt.ts && e.t ? `<span class="ts">${new Date(e.t).toLocaleTimeString(locale())}</span>` : '') + html });
    return d;
  };
  const visible = (e) => !opt.filter || stripAnsi(e.line).toLowerCase().includes(opt.filter.toLowerCase());
  function rerender() {
    const frag = document.createDocumentFragment();
    for (const e of lines) if (visible(e)) frag.append(lineEl(e));
    mount(out, frag);
    out.scrollTop = out.scrollHeight;
  }
  function add(e) {
    if (e.seq && e.seq <= lastSeq) return;
    lastSeq = Math.max(lastSeq, e.seq || 0);
    lines.push(e);
    if (lines.length > MAX) lines.splice(0, lines.length - MAX);
    if (!visible(e)) return;
    const atBottom = out.scrollHeight - out.scrollTop - out.clientHeight < 40;
    out.append(lineEl(e));
    while (out.children.length > MAX) out.firstChild.remove();
    if (atBottom || opt.auto) { out.scrollTop = out.scrollHeight; opt.auto = true; } else jump.classList.remove('hidden');
  }
  out.addEventListener('scroll', () => {
    const atBottom = out.scrollHeight - out.scrollTop - out.clientHeight < 40;
    opt.auto = atBottom;
    if (atBottom) jump.classList.add('hidden');
  });
  filter.addEventListener('input', debounce(() => { opt.filter = filter.value.trim(); rerender(); }, 150));

  // Verlauf laden, dann live
  const initial = await api.get(`/servers/${sid}/console`).catch(() => []);
  lines = initial;
  lastSeq = initial.length ? initial[initial.length - 1].seq : 0;
  rerender();
  live.sub('console:' + sid);
  const offs = [
    live.on('console', ({ sid: id, entry }) => id === sid && add(entry)),
    live.on('open', async () => { const miss = await api.get(`/servers/${sid}/console?after=${lastSeq}`).catch(() => []); miss.forEach(add); }),
    S.on('server', (id) => { if (id === sid) input.placeholder = t(inputPlaceholder()); }),
  ];
  const inputPlaceholder = () => !canWrite ? 'Keine Berechtigung zum Senden' : ctx.server().state === 'online' || ctx.server().state === 'starting' ? 'Befehl eingeben … (Tab = vervollständigen, ↑↓ = Verlauf)' : 'Server ist offline – Befehle gehen erst nach dem Start';
  input.placeholder = t(inputPlaceholder());

  // ---------- Senden ----------
  async function send(cmd) {
    cmd = cmd.trim().replace(/^\//, '');
    if (!cmd) return;
    if (history[history.length - 1] !== cmd) history.push(cmd);
    history = history.slice(-100);
    try { localStorage.setItem(histKey, JSON.stringify(history)); } catch {}
    hIdx = history.length;
    try { await api.post(`/servers/${sid}/command`, { command: cmd }); opt.auto = true; } catch (e) { toastError(e); }
  }

  // ---------- Autovervollständigung ----------
  let sugg = [], sIdx = 0;
  function updateSuggest() {
    const v = input.value.replace(/^\//, '');
    if (!v) { suggest.classList.add('hidden'); sugg = []; return; }
    const players = ctx.server().players || [];
    const last = v.split(' ').pop();
    const pool = COMMANDS.map(([c, d]) => ({ c, d }));
    // Spielernamen am Ende vorschlagen
    if (v.includes(' ') && players.length) for (const p of players) if (p.toLowerCase().startsWith(last.toLowerCase())) pool.unshift({ c: v.slice(0, v.length - last.length) + p, d: 'Spieler' });
    for (const hcmd of [...history].reverse()) pool.push({ c: hcmd, d: 'Verlauf' });
    const seen = new Set();
    sugg = pool.filter((x) => x.c.toLowerCase().startsWith(v.toLowerCase()) && x.c !== v && !seen.has(x.c) && seen.add(x.c)).slice(0, 8);
    sIdx = 0;
    if (!sugg.length) { suggest.classList.add('hidden'); return; }
    mount(suggest, sugg.map((x, i) => h('div' + (i === 0 ? '.on' : ''), { onmousedown: (e) => { e.preventDefault(); input.value = x.c; updateSuggest(); input.focus(); } }, x.c, h('span', {}, x.d))));
    suggest.classList.remove('hidden');
  }
  const markS = () => [...suggest.children].forEach((c, i) => c.classList.toggle('on', i === sIdx));
  input.addEventListener('input', updateSuggest);
  input.addEventListener('blur', () => setTimeout(() => suggest.classList.add('hidden'), 100));
  input.addEventListener('keydown', (e) => {
    const open = !suggest.classList.contains('hidden') && sugg.length;
    if (e.key === 'Tab') { e.preventDefault(); if (open) { input.value = sugg[sIdx].c; updateSuggest(); } }
    else if (e.key === 'Enter') { e.preventDefault(); const v = input.value; input.value = ''; suggest.classList.add('hidden'); send(v); }
    else if (e.key === 'ArrowUp') {
      e.preventDefault();
      if (open && sIdx > 0) { sIdx--; markS(); return; }
      if (hIdx > 0) { hIdx--; input.value = history[hIdx]; suggest.classList.add('hidden'); }
    } else if (e.key === 'ArrowDown') {
      e.preventDefault();
      if (open && sIdx < sugg.length - 1) { sIdx++; markS(); return; }
      if (hIdx < history.length) { hIdx++; input.value = history[hIdx] || ''; }
    } else if (e.key === 'Escape') suggest.classList.add('hidden');
  });

  // ---------- Menü: Logs, Kopieren ----------
  function moreMenu(anchor) {
    menu(anchor, [
      { label: 'Ausgabe leeren (nur Ansicht)', icon: 'x', onClick: () => { lines = []; mount(out); } },
      { label: 'Alles kopieren', icon: 'copy', onClick: () => copyText(lines.map((l) => stripAnsi(l.line)).join('\n')) },
      { label: 'Als Datei speichern', icon: 'download', onClick: () => { const b = new Blob([lines.map((l) => stripAnsi(l.line)).join('\n')], { type: 'text/plain' }); const a = h('a', { href: URL.createObjectURL(b), download: `${srv.name}-${t('konsole')}.log` }); a.click(); } },
      '-',
      { label: 'Log-Archiv …', icon: 'archive', onClick: logArchive },
      { label: 'Log teilen', icon: 'link', onClick: async () => (await import('./logshare.js')).shareLogSheet(sid) },
    ]);
  }
  async function logArchive() {
    const list = await api.get(`/servers/${sid}/logs`).catch((e) => { toastError(e); return null; });
    if (!list) return;
    const viewer = h('pre.console-out', { style: { background: 'var(--console-bg)', color: 'var(--console-text)', borderRadius: '10px', height: '55vh', margin: 0 } }, 'Datei links auswählen …');
    let current = null;
    sheet({
      title: 'Log-Archiv', subtitle: 'Alle gespeicherten Server-Logs (komprimierte werden automatisch entpackt)', size: 'full', icon: 'archive',
      body: h('div.row.top.gap-12', { style: { height: '100%' } },
        h('div.card.flat.pad-0', { style: { width: '260px', flexShrink: 0, maxHeight: '60vh', overflowY: 'auto' } }, list.length ? list.map((f) => h('div.list-item.clickable', {
          onclick: async (e) => {
            [...e.currentTarget.parentNode.children].forEach((c) => (c.style.background = ''));
            e.currentTarget.style.background = 'rgba(var(--accent-rgb),.12)';
            current = f.name; viewer.textContent = t('Lade …');
            try { const r = await api.get(`/servers/${sid}/logs/read?file=${encodeURIComponent(f.name)}`); viewer.innerHTML = r.content.split('\n').map((l) => ansiToHtml(l)).join('\n'); viewer.scrollTop = viewer.scrollHeight; } catch (err) { viewer.textContent = err.message; }
          },
        }, ic('fileText'), h('div.grow', {}, h('div.li-title.ellipsis', {}, f.name), h('div.li-sub', {}, `${dateTime(f.mtime)} · ${bytes(f.size)}`)))) : h('div.empty', {}, 'Keine Logs')),
        h('div.grow', {}, viewer)),
      foot: (a) => [h('button.btn', { onclick: async (e) => { if (!current) return; await busy(e.currentTarget, async () => { try { const r = await api.post(`/servers/${sid}/logs/share`, { file: current }); copyText(r.url); window.open(r.url, '_blank'); } catch (err) { toastError(err); } }); } }, ic('link'), 'Teilen'), h('button.btn.primary', { onclick: () => a.close() }, 'Fertig')],
    });
  }

  return {
    el: wrapEl, fill: true,
    mounted: () => { const bottom = () => { out.scrollTop = out.scrollHeight; }; bottom(); requestAnimationFrame(bottom); setTimeout(bottom, 120); if (canWrite) input.focus(); },
    cleanup: () => { offs.forEach((f) => f()); live.unsub('console:' + sid); },
  };
}
