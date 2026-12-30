import { api } from '../../api.js';
import { h, ic, mount, toggle, slider, select, toastError, toast, busy, confirm, askPassword, bytes, ago, empty, ask } from '../../ui.js';
import { ansiToHtml } from '../../ansi.js';
import { go } from '../../app.js';
import { guard } from '../../guard.js';

export default async function configTab(ctx) {
  const { sid } = ctx;
  const srv = ctx.server();
  const el = h('div.col.gap-16', { style: { overflowAnchor: 'none' } }); // Ausgleich macht showBar() – einheitlich in allen Browsern
  if (srv.loader && srv.loader.proxy) {
    el.append(empty('sliders', 'Proxy-Konfiguration', 'Proxies (Velocity, BungeeCord, Waterfall) haben keine server.properties. Bearbeite velocity.toml bzw. config.yml direkt im Dateimanager.', h('button.btn.primary.mt-8', { onclick: () => go(`/server/${sid}/files/${srv.type === 'velocity' ? 'velocity.toml' : 'config.yml'}`) }, ic('edit'), 'Konfiguration öffnen')));
    return { el };
  }
  let data = await api.get(`/servers/${sid}/properties`).catch((e) => { toastError(e); return null; });
  if (!data) return { el };
  const values = { ...data.values };
  const changes = {};
  const saveBar = h('div.banner.hidden', { style: { position: 'sticky', top: '0', zIndex: 5, boxShadow: 'var(--shadow)', background: 'var(--elevated)', backdropFilter: 'blur(20px)' } });
  // Leiste ein-/ausblenden, ohne dass die Einstellungen darunter wegrutschen (1.8.1)
  const showBar = (on) => {
    if (saveBar.classList.contains('hidden') === !on) return;
    const before = form.getBoundingClientRect().top;
    saveBar.classList.toggle('hidden', !on);
    const sc = el.closest('.content');
    if (sc) sc.scrollTop += form.getBoundingClientRect().top - before;
  };
  const set = (k, v) => {
    v = String(v);
    if (v === String(data.values[k] ?? '')) delete changes[k]; else changes[k] = v;
    values[k] = v;
    const n = Object.keys(changes).length;
    mount(saveBar, ic('info'), h('div.grow', {}, h('div.b-title', {}, `${n} ungespeicherte Änderung${n > 1 ? 'en' : ''}`), h('div.b-text', {}, srv.state === 'online' ? 'Wird nach dem Speichern beim nächsten Neustart aktiv.' : 'Wird beim nächsten Start aktiv.')),
      h('button.btn.sm', { onclick: () => { Object.keys(changes).forEach((k) => delete changes[k]); Object.assign(values, data.values); render(); showBar(false); } }, 'Verwerfen'),
      h('button.btn.sm.primary', { onclick: (e) => save(e.currentTarget) }, 'Speichern'));
    showBar(n > 0);
    if (k === 'motd') renderMotd();
  };
  guard({ el, dirty: () => Object.keys(changes).length > 0, save: () => saveNow() });
  const save = (btn) => busy(btn, saveNow);
  async function saveNow() {
    try {
      const r = await api.put(`/servers/${sid}/properties`, { changes });
      data.values = { ...data.values, ...changes };
      Object.keys(changes).forEach((k) => delete changes[k]);
      showBar(false);
      toast('Gespeichert', r.restartRequired ? 'Neustart nötig, damit die Änderungen aktiv werden' : 'Wird beim nächsten Start übernommen', 'success');
      if (r.restartRequired) ctx.server().needsRestart = 'server.properties wurde geändert.';
      return true;
    } catch (e) { toastError(e); }
  }

  // MOTD-Vorschau
  const motdPrev = h('div', { style: { fontFamily: 'var(--mono)', background: '#1e1e1e', color: '#aaa', padding: '10px 12px', borderRadius: '8px', fontSize: '12.5px', minHeight: '40px', whiteSpace: 'pre-wrap' } });
  const renderMotd = () => { motdPrev.innerHTML = ansiToHtml(String(values.motd || 'A Minecraft Server').replace(/\\n/g, '\n').replace(/\\u00A7/gi, '§')); };
  const codes = h('div.row.wrap.gap-4.motd-codes', {}, '0123456789abcdef'.split('').map((c) => h('button', { title: '§' + c, style: { width: '18px', height: '18px', borderRadius: '4px', border: 0, cursor: 'pointer', background: { 0: '#000', 1: '#00a', 2: '#0a0', 3: '#0aa', 4: '#a00', 5: '#a0a', 6: '#fa0', 7: '#aaa', 8: '#555', 9: '#55f', a: '#5f5', b: '#5ff', c: '#f55', d: '#f5f', e: '#ff5', f: '#fff' }[c] }, onclick: () => insertCode('§' + c) })),
    ['l', 'o', 'n', 'm', 'r'].map((c) => h('button.btn.sm', { style: { height: '18px', padding: '0 5px', fontSize: '10px' }, onclick: () => insertCode('§' + c) }, { l: 'Fett', o: 'Kursiv', n: 'Unterstr.', m: 'Durchgestr.', r: 'Reset' }[c])));
  let motdInput;
  const insertCode = (c) => { const i = motdInput.selectionStart; motdInput.value = motdInput.value.slice(0, i) + c + motdInput.value.slice(i); set('motd', motdInput.value); motdInput.focus(); motdInput.setSelectionRange(i + 2, i + 2); };

  const form = h('div.col');
  function control(k, type, meta = {}) {
    const v = values[k];
    if (type === 'bool') return toggle(v === 'true', (on) => set(k, on));
    if (type === 'select') return select(meta.options.map((o) => ({ value: o, label: ({ survival: 'Überleben', creative: 'Kreativ', adventure: 'Abenteuer', spectator: 'Zuschauer', peaceful: 'Friedlich', easy: 'Einfach', normal: 'Normal', hard: 'Schwer', 'minecraft:normal': 'Normal', 'minecraft:flat': 'Flachland', 'minecraft:large_biomes': 'Große Biome', 'minecraft:amplified': 'Zerklüftet', 'minecraft:single_biome_surface': 'Einzelnes Biom' })[o] || o })).concat(v && !meta.options.includes(v) ? [{ value: v, label: v }] : []), v, (x) => set(k, x));
    if (type === 'range') { const s = slider({ min: meta.min, max: meta.max, value: Number(v) || meta.min, onInput: (x) => set(k, x) }); s.style.width = '260px'; return s; }
    // Port verwaltet CraftDock (Einstellungen → Netzwerk) – statt gesperrtem Feld ein Knopf dorthin
    if (k === 'server-port') return h('div.row', {}, h('b', {}, ctx.server().port), h('button.btn.sm', { onclick: () => go(`/server/${sid}/settings/network`) }, ic('edit'), 'Ändern'));
    if (type === 'number') return h('input.input', { type: 'number', value: v ?? '', min: meta.min, max: meta.max, disabled: meta.locked, style: { width: '140px' }, oninput: (e) => set(k, e.target.value) });
    if (k === 'motd') { motdInput = h('input.input', { value: v ?? '', oninput: (e) => set(k, e.target.value) }); return motdInput; }
    return h('input.input', { value: v ?? '', oninput: (e) => set(k, e.target.value) });
  }
  function render() {
    const known = new Set();
    const groups = data.schema.map((g) => {
      const items = g.items.filter(([k]) => k in values || data.exists === false).map(([k, type, label, hint, meta = {}]) => {
        known.add(k);
        const ctrl = control(k, type, meta);
        const row = h('div.setting' + (k === 'motd' ? '.stack' : ''), {}, h('div.s-text', {}, h('div.s-title', {}, label), h('div.s-desc', {}, hint ? hint + ' ' : '', h('code.faint', {}, k))), h('div.s-ctrl', {}, ctrl));
        if (k === 'motd') row.append(h('div.col.gap-8', {}, codes, motdPrev));
        return row;
      });
      return items.length ? [h('div.group-title', {}, g.group), h('div.settings-group', {}, items)] : null;
    });
    ['rcon.port', 'rcon.password', 'enable-rcon', 'query.port', 'broadcast-rcon-to-ops'].forEach((k) => known.add(k));
    const rest = Object.keys(values).filter((k) => !known.has(k)).sort();
    mount(form, groups,
      rest.length ? [h('div.group-title', {}, 'Weitere Einstellungen'), h('div.settings-group', {}, rest.map((k) => h('div.setting', {}, h('div.s-text', {}, h('code', {}, k)), h('div.s-ctrl', {}, values[k] === 'true' || values[k] === 'false' ? toggle(values[k] === 'true', (on) => set(k, on)) : h('input.input', { value: values[k], oninput: (e) => set(k, e.target.value) })))))] : null,
      h('p.tiny.faint.mt-12', {}, 'Port, RCON und Query werden von CraftDock verwaltet (Ports in den Server-Einstellungen). ', h('a', { href: `#/server/${sid}/files/server.properties` }, 'server.properties als Text bearbeiten')));
    renderMotd();
  }
  render();

  // ---------- Icon ----------
  const iconImg = h('img', { src: `/api/servers/${sid}/icon?t=${Date.now()}`, style: { width: '64px', height: '64px', imageRendering: 'pixelated', borderRadius: '10px', background: 'var(--active)' }, onerror: (e) => (e.target.style.visibility = 'hidden') });
  const iconCard = h('div.card', {}, h('div.card-head', {}, h('div.card-title-icon', { style: { background: 'var(--pink)' } }, ic('image')), h('h3', {}, 'Server-Icon')),
    h('div.row.gap-16', {}, iconImg, h('div.col', {}, h('p.small.muted', {}, 'PNG, wird automatisch auf 64×64 skaliert. Erscheint in der Serverliste.'),
      h('button.btn.sm', { onclick: pickIcon }, ic('upload'), 'Bild wählen'))));
  function pickIcon() {
    const inp = h('input', { type: 'file', accept: 'image/*', style: { display: 'none' } });
    inp.onchange = async () => {
      const f = inp.files[0];
      if (!f) return;
      const img = new Image();
      img.src = URL.createObjectURL(f);
      await img.decode();
      const c = document.createElement('canvas');
      c.width = c.height = 64;
      const g = c.getContext('2d');
      const s = Math.min(img.width, img.height);
      g.imageSmoothingQuality = 'high';
      g.drawImage(img, (img.width - s) / 2, (img.height - s) / 2, s, s, 0, 0, 64, 64);
      const blob = await new Promise((r) => c.toBlob(r, 'image/png'));
      try { await api.upload(`/servers/${sid}/icon`, blob); iconImg.style.visibility = ''; iconImg.src = `/api/servers/${sid}/icon?t=${Date.now()}`; ctx.server().iconV = Date.now(); toast('Icon gespeichert', 'Wird nach einem Neustart in der Serverliste angezeigt', 'success'); } catch (e) { toastError(e); }
    };
    document.body.append(inp); inp.click();
  }

  // ---------- Welten ----------
  const worldsBox = h('div.list');
  const worldsCard = h('div.card', {}, h('div.card-head', {}, h('div.card-title-icon', { style: { background: 'var(--green)' } }, ic('globe')), h('h3.grow', {}, 'Welten')), worldsBox);
  async function loadWorlds() {
    const w = await api.get(`/servers/${sid}/worlds`).catch(() => null);
    if (!w) return;
    const canW = (srv.perms || []).includes('files.write');
    mount(worldsBox, w.worlds.length ? w.worlds.map((x) => h('div.list-item', { style: { padding: '8px 0' } }, ic(x.name.includes('nether') ? 'flame' : x.name.includes('end') ? 'moon' : 'globe'),
      h('div.grow', {}, h('div.li-title.row', {}, x.name, x.main ? h('span.badge.green', {}, 'Aktiv') : null), h('div.li-sub', {}, `${bytes(x.size)} · geändert ${ago(x.mtime)}`)),
      h('button.btn.sm.plain', { title: 'Herunterladen', onclick: () => { location.href = `/api/servers/${sid}/files/download?path=${encodeURIComponent(x.name)}`; } }, ic('download')),
      !x.main && !/_(nether|the_end)$/.test(x.name) ? h('button.btn.sm', { onclick: async () => { await api.post(`/servers/${sid}/worlds/activate`, { name: x.name }).catch(toastError); toast('Aktive Welt geändert', 'Wird beim nächsten Start geladen', 'success'); loadWorlds(); } }, 'Aktivieren') : null))
      : h('div.small.muted', {}, 'Noch keine Welt – wird beim ersten Start erzeugt.'),
      canW ? h('div.row.wrap.mt-12', {}, h('button.btn.sm.tinted.red', { onclick: resetWorld }, ic('refresh'), 'Welt neu generieren …'), h('button.btn.sm', { onclick: () => go(`/server/${sid}/files`) }, ic('upload'), 'Welt hochladen (als ZIP)')) : null,
      h('div.tiny.faint.mt-8', {}, `Seed: ${w.seed || 'zufällig'}`));
  }
  async function resetWorld() {
    const seed = await ask('Welt neu generieren', { label: 'Neuer Seed (leer = zufällig)', required: false, ok: 'Weiter', text: 'Die aktuelle Welt (inkl. Nether & End) wandert in den Papierkorb und kann von dort zurückgeholt werden, bis er automatisch geleert wird.' });
    if (seed === null) return;
    const pw = await askPassword('Zur Bestätigung Passwort eingeben', 'Der Server wird dafür kurz gestoppt.');
    if (!pw) return;
    try { await api.post(`/servers/${sid}/worlds/reset`, { seed, password: pw }); toast('Welt wird neu generiert', 'Alte Welt liegt im Papierkorb', 'success'); setTimeout(loadWorlds, 3000); } catch (e) { toastError(e); }
  }
  loadWorlds();

  el.append(saveBar, h('div.grid.c3', { style: { alignItems: 'start' } }, h('div.span-2', {}, form), h('div.col.gap-16', { style: { position: 'sticky', top: '0' } }, iconCard, worldsCard)));
  return { el, cleanup: () => {} };
}
