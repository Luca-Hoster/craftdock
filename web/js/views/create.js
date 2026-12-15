import { api, live } from '../api.js';
import { S } from '../state.js';
import { h, ic, mount, sheet, toast, toastError, slider, toggle, select, segmented, bytes, num, spinner, progress, successCheck, busy, debounce, ago, checkbox, dateStr, extImg, t } from '../ui.js';
import { ansiToHtml } from '../ansi.js';
import { go } from '../app.js';
import { loaderLogo } from './common.js';

const CATS = [
  { value: 'all', label: 'Alle' }, { value: 'plugins', label: 'Plugins' }, { value: 'mods', label: 'Mods' },
  { value: 'hybrid', label: 'Hybrid' }, { value: 'proxy', label: 'Proxy' }, { value: 'vanilla', label: 'Vanilla' }, { value: 'modpack', label: 'Modpacks' },
];
const RAM_DEFAULT = { mods: 6144, hybrid: 6144, proxy: 768, plugins: 4096, vanilla: 3072, other: 3072 };

export async function openCreate() {
  if (!S.loaders.length) S.loaders = await api.get('/panel/loaders');
  const sysInfo = await api.get('/panel/system').catch(() => null);
  const hostRam = sysInfo ? Math.floor(sysInfo.info.memTotal / 1048576) : 16384;
  const st = {
    step: 0, cat: 'all', loader: null, version: null, build: null, showUnstable: false, modpack: null, modpackVersion: null,
    name: '', memoryMax: 4096, port: '', props: { gamemode: 'survival', difficulty: 'normal', 'max-players': 20, 'online-mode': true, 'white-list': false, pvp: true, 'level-seed': '', motd: '' },
    autoStart: false, autoRestart: true, sleep: false, autoUpdate: 'notify', addons: new Set(), eula: false, javaMajor: null,
    world: { levelType: '', preset: '' },
  };
  const STEPS = ['Software', 'Version', 'Einstellungen', 'Extras', 'Fertig'];
  let body, footEl, s;

  s = sheet({
    title: 'Neuer Server', subtitle: 'In wenigen Schritten zum eigenen Minecraft-Server', size: 'xwide', icon: 'plusCircle',
    body: () => (body = h('div', { style: { minHeight: '420px' } })),
    foot: () => (footEl = h('div.row.grow')),
  });
  s.el.style.height = 'min(760px, calc(100vh - 8vh - 32px))';

  const stepper = () => h('div.row', { style: { marginBottom: '16px', gap: '10px' } }, STEPS.map((n, i) => h('div.row.gap-4', { style: { opacity: i <= st.step ? 1 : 0.4, fontWeight: i === st.step ? 650 : 500, fontSize: '12.5px' } },
    h('span', { style: { width: '20px', height: '20px', borderRadius: '50%', display: 'grid', placeItems: 'center', fontSize: '11px', fontWeight: 700, background: i < st.step ? 'var(--green)' : i === st.step ? 'var(--accent)' : 'var(--active)', color: i <= st.step ? '#fff' : 'var(--text-2)' } }, i < st.step ? ic('check') : i + 1), n,
    i < STEPS.length - 1 ? h('span', { style: { width: '22px', height: '1px', background: 'var(--sep-strong)', marginLeft: '6px' } }) : null)));

  function render() {
    const views = [stepSoftware, stepVersion, stepSettings, stepExtras, stepSummary];
    mount(body, stepper(), h('div.fade-in', {}, views[st.step]()));
    renderFoot();
  }
  function renderFoot() {
    const can = [() => !!(st.loader || st.modpack), () => (st.modpack ? !!st.modpack : !!st.version), () => true, () => true, () => st.eula || (st.loader && st.loader.proxy)][st.step]();
    mount(footEl,
      st.step > 0 ? h('button.btn', { onclick: () => { st.step--; render(); } }, ic('chevronLeft'), 'Zurück') : h('button.btn', { onclick: () => s.close() }, 'Abbrechen'),
      h('span.spacer'),
      st.step < 4 ? h('button.btn.primary', { disabled: !can, onclick: () => { st.step++; if (st.step === 2 && !st.name) st.name = defaultName(); render(); } }, 'Weiter', ic('chevronRight'))
        : h('button.btn.primary', { disabled: !can, onclick: (e) => create(e.currentTarget) }, ic('rocket'), 'Server erstellen'));
  }
  const defaultName = () => st.modpack ? st.modpack.title : `${st.loader.name} ${st.version || ''}`.trim();

  // ---------- 1: Software ----------
  function stepSoftware() {
    const grid = h('div.choice-grid');
    const draw = () => {
      if (st.cat === 'modpack') return mount(grid, modpackPicker());
      const list = S.loaders.filter((l) => st.cat === 'all' || l.category === st.cat);
      mount(grid, list.map((l) => h('div.choice' + (st.loader && st.loader.id === l.id && !st.modpack ? '.on' : ''), {
        onclick: () => {
          st.loader = l; st.modpack = null; st.version = null; st.build = null;
          st.memoryMax = Math.min(RAM_DEFAULT[l.category] || 4096, Math.max(1024, Math.floor(hostRam * 0.6 / 256) * 256));
          if (l.id === 'custom') return importSheet();
          st.step = 1; render();
        },
      }, h('div.ch-check', {}, ic('check')), h('div.ch-title', {}, loaderLogo(l), h('span', {}, l.name)), h('div.ch-desc', {}, l.description))));
    };
    draw();
    return h('div.col.gap-12', {},
      h('div.row.sw-head', {}, h('h3.grow', {}, 'Welche Server-Software?'), segmented(CATS, st.cat, (v) => { st.cat = v; draw(); }, { small: true })),
      h('p.small.muted', {}, 'Unsicher? ', h('b', {}, 'Paper'), ' für Plugins (Survival, Minigames), ', h('b', {}, 'Fabric'), ' oder ', h('b', {}, 'NeoForge'), ' für Mods. Alle Versionen werden live von den Herstellern geladen.'),
      grid);
  }

  function modpackPicker() {
    const input = h('input.input', { placeholder: 'Modpacks auf Modrinth suchen …', value: st.mpQuery || '' });
    const list = h('div.grid.auto', { style: { gridColumn: '1 / -1' } });
    const load = async () => {
      mount(list, h('div.row', { style: { padding: '20px' } }, spinner(), 'Suche …'));
      try {
        const r = await api.get('/panel/modpacks/search?q=' + encodeURIComponent(input.value));
        mount(list, r.hits.map((p) => h('div.card.flat.addon-card' + (st.modpack && st.modpack.id === p.id ? '.on' : ''), {
          style: { cursor: 'pointer', borderColor: st.modpack && st.modpack.id === p.id ? 'var(--accent)' : '' },
          onclick: () => { st.modpack = p; st.loader = null; st.modpackVersion = null; st.memoryMax = Math.min(8192, Math.max(4096, Math.floor(hostRam * 0.6 / 256) * 256)); st.step = 1; render(); },
        }, h('div.addon-icon', {}, extImg(p.icon) ? h('img', { src: extImg(p.icon), loading: 'lazy' }) : ic('box')),
          h('div.grow', { style: { minWidth: 0 } }, h('div.a-title.ellipsis', {}, p.title), h('div.a-desc', {}, p.description), h('div.tiny.faint.mt-8', {}, `${num(p.downloads)} Downloads · ${(p.versions || []).slice(-1)[0] || ''}`)))));
      } catch (e) { mount(list, h('div.muted', {}, e.message)); }
    };
    input.addEventListener('input', debounce(() => { st.mpQuery = input.value; load(); }, 350));
    load();
    return [h('div', { style: { gridColumn: '1 / -1' } }, input), list];
  }

  // ---------- 2: Version ----------
  function stepVersion() {
    if (st.modpack) return modpackVersionStep();
    const l = st.loader;
    const listEl = h('div.version-list', {}, h('div.row', { style: { padding: '20px' } }, spinner(), 'Lade Versionen live …'));
    const search = h('input.input', { placeholder: 'Version suchen, z. B. 1.21', value: st.vq || '' });
    const buildBox = h('div.col.gap-8');
    const javaInfo = h('div');
    let versions = [];
    const drawList = () => {
      const q = search.value.trim();
      const vs = versions.filter((v) => (st.showUnstable || v.stable) && (!q || v.id.includes(q)));
      mount(listEl, vs.length ? vs.slice(0, 400).map((v, i) => h('div.version-item' + (st.version === v.id ? '.on' : ''), { onclick: () => { st.version = v.id; st.build = null; drawList(); loadBuilds(); renderFoot(); } },
        h('b.grow', {}, v.id), i === 0 && !q ? h('span.badge.green', {}, 'Neueste') : null, !v.stable ? h('span.badge.orange', {}, 'Vorabversion') : null)) : h('div.empty', {}, 'Keine Versionen gefunden'));
    };
    search.addEventListener('input', () => { st.vq = search.value; drawList(); });
    api.get(`/panel/loaders/${l.id}/versions`).then((v) => {
      versions = v;
      if (!st.version) { const first = v.find((x) => x.stable) || v[0]; if (first) { st.version = first.id; loadBuilds(); } }
      drawList(); renderFoot();
    }).catch((e) => mount(listEl, h('div.empty', {}, t('Versionen konnten nicht geladen werden:') + ' ' + e.message)));

    async function loadBuilds() {
      mount(buildBox, h('div.row.small.muted', {}, spinner(), 'Lade Builds …'));
      mount(javaInfo);
      api.get(`/panel/java/required?loader=${l.id}&version=${encodeURIComponent(st.version)}`).then((j) => {
        st.javaMajor = j.major;
        mount(javaInfo, h('div.banner', { style: { marginBottom: 0 } }, ic('java'), h('div', {}, h('div.b-title', {}, `Benötigt Java ${j.major}`), h('div.b-text', {}, 'Wird automatisch heruntergeladen und eingerichtet – du musst nichts tun.'))));
      }).catch(() => {});
      try {
        const builds = await api.get(`/panel/loaders/${l.id}/builds?version=${encodeURIComponent(st.version)}`);
        if (!builds.length) { mount(buildBox, h('div.banner.orange', {}, ic('warn'), h('div', {}, h('div.b-title', {}, 'Keine Builds für diese Version'), h('div.b-text', {}, 'Bitte eine andere Version wählen.')))); st.version = null; renderFoot(); return; }
        const rec = builds.find((b) => b.recommended) || builds.find((b) => b.stable) || builds[0];
        const opts = builds.map((b) => ({ value: b.id, label: `${b.label || b.id}${b.recommended ? ' ★ ' + t('empfohlen') : ''}${b.stable === false ? ' (' + t('experimentell') + ')' : ''}${b.time ? ' · ' + dateStr(b.time) : ''}` }));
        opts.unshift({ value: '', label: `Automatisch (${rec.label || rec.id})` });
        mount(buildBox, h('div.field', {}, h('label', {}, l.id === 'fabric' || l.id === 'quilt' ? 'Loader-Version' : 'Build'), select(opts, st.build || '', (v) => (st.build = v || null)),
          h('div.hint', {}, 'Automatisch wählt den neuesten stabilen Build. Neue Builds erkennt CraftDock später von selbst.')),
          rec.changes && rec.changes.length ? h('div.small.muted', {}, h('b', {}, 'Letzte Änderungen: '), rec.changes.slice(0, 3).join(' · ')) : null);
      } catch (e) { mount(buildBox, h('div.small', { style: { color: 'var(--red)' } }, e.message)); }
    }
    if (st.version) loadBuilds();
    return h('div.grid.c2', { style: { alignItems: 'start' } },
      h('div.col.gap-8', {}, h('div.row', {}, loaderLogo(l, 28), h('h3.grow', {}, `${l.name} – Version wählen`)), h('div.row', {}, search, checkbox('Vorabversionen', st.showUnstable, (v) => { st.showUnstable = v; drawList(); })), listEl),
      h('div.col.gap-12', {}, javaInfo, buildBox));
  }

  function modpackVersionStep() {
    const p = st.modpack;
    const box = h('div.version-list', {}, h('div.row', { style: { padding: '20px' } }, spinner(), 'Lade Versionen …'));
    api.get(`/panel/modpacks/${p.id}/versions`).then((vs) => {
      if (!st.modpackVersion && vs[0]) st.modpackVersion = (vs.find((v) => v.type === 'release') || vs[0]).id;
      const draw = () => mount(box, vs.map((v) => h('div.version-item' + (st.modpackVersion === v.id ? '.on' : ''), { onclick: () => { st.modpackVersion = v.id; draw(); } },
        h('div.grow', {}, h('b', {}, v.name), h('div.tiny', { style: { opacity: 0.7 } }, `${v.loaders.join(', ')} · MC ${v.gameVersions.join(', ')}`)), v.type !== 'release' ? h('span.badge.orange', {}, v.type) : null)));
      draw(); renderFoot();
    }).catch((e) => mount(box, h('div.empty', {}, e.message)));
    return h('div.col.gap-12', {},
      h('div.row', {}, h('div.addon-icon', {}, extImg(p.icon) ? h('img', { src: extImg(p.icon) }) : ic('box')), h('div.grow', {}, h('h3', {}, p.title), h('div.small.muted', {}, p.description))),
      h('div.banner', {}, ic('info'), h('div', {}, h('div.b-title', {}, 'Alles automatisch'), h('div.b-text', {}, 'Loader, Minecraft-Version, Java und alle Server-Mods werden aus dem Modpack erkannt und installiert. Reine Client-Mods werden übersprungen.'))),
      box);
  }

  // ---------- 3: Einstellungen ----------
  function stepSettings() {
    const proxy = st.loader && st.loader.proxy;
    const maxRam = Math.max(1024, Math.floor(hostRam / 256) * 256);
    const ramHint = h('div.hint');
    const updRamHint = (v) => {
      const pct = v / hostRam;
      ramHint.textContent = t(pct > 0.85 ? '⚠ Fast der gesamte Arbeitsspeicher des Hosts – das System könnte knapp werden.' : `${Math.round(pct * 100)} % des Host-RAM (${bytes(hostRam * 1048576, 0)}). Empfehlung: ${proxy ? '512 MB–1 GB' : st.loader && ['mods', 'hybrid'].includes(st.loader.category) || st.modpack ? '6–10 GB' : '3–6 GB'}.`);
      ramHint.style.color = pct > 0.85 ? 'var(--orange)' : '';
    };
    updRamHint(st.memoryMax);
    const prop = (k) => st.props[k];
    const setP = (k) => (v) => { st.props[k] = v; };
    return h('div.grid.c2', { style: { alignItems: 'start' } },
      h('div.col.gap-16', {},
        h('div.field', {}, h('label', {}, 'Name'), h('input.input', { value: st.name, oninput: (e) => (st.name = e.target.value), placeholder: 'Mein Server' })),
        h('div.field', {}, h('label', {}, 'Arbeitsspeicher (RAM)'),
          slider({ min: 512, max: maxRam, step: 256, value: Math.min(st.memoryMax, maxRam), format: (v) => (v >= 1024 ? num(v / 1024, v % 1024 ? 2 : 0) + ' GB' : v + ' MB'), onInput: (v) => { st.memoryMax = v; updRamHint(v); } }), ramHint),
        h('div.field', {}, h('label', {}, 'Port'), h('input.input', { type: 'number', placeholder: 'Automatisch (freier Port wird gewählt)', value: st.port, oninput: (e) => (st.port = e.target.value) }), h('div.hint', {}, 'Leer lassen – CraftDock wählt einen freien Port und vermeidet Konflikte.')),
        !proxy ? h('div.field', {}, h('label', {}, 'Server-Beschreibung (MOTD)'), h('input.input', { value: prop('motd'), placeholder: 'Ein Minecraft-Server', oninput: (e) => setP('motd')(e.target.value) })) : null),
      h('div.col.gap-16', {},
        !proxy ? h('div.form-grid', {},
          h('div.field', {}, h('label', {}, 'Spielmodus'), select([{ value: 'survival', label: 'Überleben' }, { value: 'creative', label: 'Kreativ' }, { value: 'adventure', label: 'Abenteuer' }, { value: 'spectator', label: 'Zuschauer' }], prop('gamemode'), setP('gamemode'))),
          h('div.field', {}, h('label', {}, 'Schwierigkeit'), select([{ value: 'peaceful', label: 'Friedlich' }, { value: 'easy', label: 'Einfach' }, { value: 'normal', label: 'Normal' }, { value: 'hard', label: 'Schwer' }], prop('difficulty'), setP('difficulty'))),
          h('div.field.full', {}, h('label', {}, 'Maximale Spieler'), slider({ min: 1, max: 200, value: prop('max-players'), format: (v) => t('{0} Spieler', v), onInput: setP('max-players') })),
          !st.modpack ? h('div.field.full', {}, h('label', {}, 'Welt-Art'), worldPicker()) : null,
          h('div.field.full', {}, h('label', {}, 'Welt-Seed'), h('input.input', { value: prop('level-seed'), placeholder: 'Leer = zufällig', oninput: (e) => setP('level-seed')(e.target.value) }))) : null,
        h('div.settings-group', {},
          !proxy ? setting2('Online-Modus', 'Nur echte Minecraft-Accounts', toggle(prop('online-mode'), setP('online-mode'))) : null,
          !proxy ? setting2('Whitelist', 'Nur freigegebene Spieler', toggle(prop('white-list'), setP('white-list'))) : null,
          !proxy ? setting2('PvP', 'Spieler können sich angreifen', toggle(prop('pvp'), setP('pvp'))) : null,
          setting2('Automatisch starten', 'Beim Hochfahren des Panels', toggle(st.autoStart, (v) => (st.autoStart = v))),
          setting2('Neustart bei Absturz', 'Max. 3 Versuche in 10 Minuten', toggle(st.autoRestart, (v) => (st.autoRestart = v))),
          !proxy ? setting2('Schlafmodus', 'Stoppt nach 15 Min ohne Spieler, startet automatisch beim Beitreten', toggle(st.sleep, (v) => (st.sleep = v))) : null,
          setting2('Software-Updates', 'Neue Builds derselben Version', select([{ value: 'notify', label: 'Benachrichtigen' }, { value: 'auto', label: 'Automatisch' }, { value: 'off', label: 'Aus' }], st.autoUpdate, (v) => (st.autoUpdate = v))))));
  }
  // Welt-Art (1.6.0): Auswahl kommt aus dem Spiel selbst (je Version), siehe src/mc/worldgen.js
  function worldPicker() {
    const box = h('div.col.gap-8', {}, h('div.row.small.muted', {}, spinner(), 'Lade Welt-Arten dieser Version …'));
    api.get(`/panel/worldgen?version=${encodeURIComponent(st.version)}`).then((o) => {
      const draw = () => {
        const isFlat = /flat$/.test(st.world.levelType);
        const lt = select(o.levelTypes.map((x) => ({ value: x.id && x.label === 'Normal' ? '' : x.id, label: x.label })), st.world.levelType, (v) => { st.world.levelType = v; st.world.preset = ''; st.world.label = v ? (o.levelTypes.find((x) => x.id === v) || {}).label : ''; draw(); });
        const pre = isFlat && o.flatPresets.length ? select([{ value: '', label: 'Klassisch flach (Standard)' }, ...o.flatPresets.filter((p) => p.id !== 'classic_flat').map((p) => ({ value: p.id, label: p.label }))], st.world.preset, (v) => { st.world.preset = v; const lt = (o.levelTypes.find((x) => x.id === st.world.levelType) || {}).label; const p = o.flatPresets.find((x) => x.id === v); st.world.label = p ? `${lt} – ${p.label}` : lt; }) : null;
        mount(box, h('div.row.wrap', { style: { gap: '8px' } }, lt, pre),
          h('div.hint', {}, o.source === 'rückfall' ? 'Für diese Version konnte die Liste nicht geladen werden – es wird eine normale Welt erzeugt.' : 'Gilt nur für die neue Welt beim ersten Start. Bestehende oder hochgeladene Welten bleiben unverändert.'));
      };
      draw();
    }).catch(() => mount(box, h('div.hint', {}, 'Welt-Arten nicht verfügbar – es wird eine normale Welt erzeugt.')));
    return box;
  }
  const setting2 = (t, d, c) => h('div.setting', {}, h('div.s-text', {}, h('div.s-title', {}, t), h('div.s-desc', {}, d)), h('div.s-ctrl', {}, c));

  // ---------- 4: Extras ----------
  function stepExtras() {
    if (st.modpack) return h('div', {}, h('div.empty', {}, h('div.empty-icon', {}, ic('box')), h('h3', {}, 'Modpack bringt alles mit'), h('p', {}, 'Zusätzliche Mods kannst du nach der Installation im Bereich Add-ons hinzufügen.')));
    const grid = h('div.grid.auto-sm', {}, h('div.row', { style: { padding: '20px' } }, spinner(), 'Lade Empfehlungen …'));
    api.get(`/panel/featured?loader=${st.loader.id}&version=${encodeURIComponent(st.version)}`).then((list) => {
      const ok = list.filter((a) => a.compatible);
      if (!ok.length) return mount(grid, h('div.empty.span-all', {}, st.loader.id === 'vanilla' ? 'Vanilla unterstützt keine Mods/Plugins – nur Datapacks (später über Add-ons).' : 'Keine passenden Empfehlungen für diese Version.'));
      const cats = [...new Set(ok.map((a) => a.cat))];
      mount(grid, cats.map((c) => [h('div.label.span-all', { style: { marginTop: '6px' } }, c), ok.filter((a) => a.cat === c).map((a) => {
        const on = st.addons.has(a.slug);
        const el = h('div.choice' + (on ? '.on' : ''), { onclick: () => { st.addons.has(a.slug) ? st.addons.delete(a.slug) : st.addons.add(a.slug); el.classList.toggle('on'); } },
          h('div.ch-check', {}, ic('check')), h('div.ch-title', {}, h('div.addon-icon.sm', {}, extImg(a.icon) ? h('img', { src: extImg(a.icon), loading: 'lazy' }) : ic('puzzle')), h('span.ellipsis', {}, a.title)), h('div.ch-desc', {}, a.blurb));
        return el;
      })]));
    }).catch((e) => mount(grid, h('div.muted', {}, e.message)));
    return h('div.col.gap-12', {}, h('div', {}, h('h3', {}, 'Beliebte Erweiterungen (optional)'), h('p.small.muted.mt-8', {}, 'Werden direkt von Modrinth installiert – inklusive Abhängigkeiten. Ports für Voice Chat, Karten & Bedrock werden automatisch eingerichtet.')), grid);
  }

  // ---------- 5: Zusammenfassung ----------
  function stepSummary() {
    const row = (k, v) => h('div.setting', {}, h('div.s-text.muted', {}, k), h('div.s-ctrl', {}, h('b', {}, v)));
    const proxy = st.loader && st.loader.proxy;
    const eula = checkbox(h('span', {}, 'Ich akzeptiere die ', h('a', { href: 'https://aka.ms/MinecraftEULA', target: '_blank', rel: 'noopener' }, 'Minecraft-EULA'), ' von Mojang.'), st.eula, (v) => { st.eula = v; renderFoot(); });
    return h('div.grid.c2', { style: { alignItems: 'start' } },
      h('div.settings-group', {},
        row('Name', st.name || defaultName()),
        row('Software', st.modpack ? `Modpack: ${st.modpack.title}` : `${st.loader.name} ${st.version}`),
        !st.modpack ? row('Build', st.build || 'Automatisch (neuester stabiler)') : null,
        row('Arbeitsspeicher', st.memoryMax >= 1024 ? num(st.memoryMax / 1024, 1) + ' GB' : st.memoryMax + ' MB'),
        row('Port', st.port || 'Automatisch'),
        !st.modpack && !(st.loader && st.loader.proxy) ? row('Welt-Art', st.world.label || 'Normal') : null,
        st.javaMajor && !st.modpack ? row('Java', `${st.javaMajor} (automatisch)`) : null,
        st.addons.size ? row('Add-ons', [...st.addons].join(', ')) : null),
      h('div.col.gap-12', {},
        h('div.banner.green', {}, ic('shield'), h('div', {}, h('div.b-title', {}, 'Sicher & rückgängig machbar'), h('div.b-text', {}, 'Alles liegt in einem eigenen Ordner. Gelöschte Server landen im Papierkorb, vor Updates wird automatisch gesichert.'))),
        !proxy ? h('div.card.flat', {}, eula) : null));
  }

  // ---------- Erstellen + Live-Installation ----------
  async function create(btn) {
    const payload = {
      type: st.modpack ? 'vanilla' : st.loader.id, version: st.version, build: st.build || undefined, name: (st.name || defaultName()).trim(),
      memoryMax: st.memoryMax, port: st.port || undefined, eula: st.eula || (st.loader && st.loader.proxy), autoStart: st.autoStart, autoRestart: st.autoRestart,
      sleep: st.sleep, autoUpdate: st.autoUpdate, addons: [...st.addons],
      worldGen: !st.modpack && st.world.levelType ? { levelType: st.world.levelType, preset: st.world.preset || undefined } : undefined,
      modpack: st.modpack ? { projectId: st.modpack.id, versionId: st.modpackVersion } : undefined,
      properties: st.loader && st.loader.proxy ? undefined : Object.fromEntries(Object.entries(st.props).filter(([, v]) => v !== '' && v != null).map(([k, v]) => [k, String(v)])),
    };
    let srv;
    await busy(btn, async () => {
      try { srv = await api.post('/servers', payload); } catch (e) { toastError(e); }
    });
    if (!srv) return;
    await S.loadServers().catch(() => {});
    installView(srv);
  }

  function installView(srv) {
    const bar = progress(null);
    const label = h('div.small.muted', {}, 'Installation startet …');
    const log = h('div.console-out', { style: { maxHeight: '220px', minHeight: '160px', background: 'var(--console-bg)', color: 'var(--console-text)', borderRadius: '10px' } });
    const top = h('div.col.gap-8', { style: { alignItems: 'center', textAlign: 'center' } }, spinner('lg'), h('h2', {}, `${srv.name} wird eingerichtet`), label);
    mount(body, h('div.col.gap-16', { style: { maxWidth: '680px', margin: '20px auto' } }, top, bar, log));
    mount(footEl, h('span.small.muted.grow', {}, 'Du kannst dieses Fenster schließen – die Installation läuft im Hintergrund weiter.'), h('button.btn', { onclick: () => { s.close(); go(`/server/${srv.id}`); } }, 'Zum Server'));
    live.sub('console:' + srv.id);
    const offs = [];
    const done = (ok, msg) => {
      offs.forEach((f) => f());
      live.unsub('console:' + srv.id);
      bar.set(100);
      mount(top, successCheck(!ok), h('h2', {}, ok ? 'Server ist bereit!' : 'Installation fehlgeschlagen'), h('div.small.muted', {}, msg));
      mount(footEl, h('span.spacer'),
        h('button.btn', { onclick: () => { s.close(); go(`/server/${srv.id}${ok ? '' : '/console'}`); } }, ok ? 'Server öffnen' : 'Konsole ansehen'),
        ok ? h('button.btn.green', { onclick: async (e) => { await busy(e.currentTarget, () => api.post(`/servers/${srv.id}/power`, { action: 'start' }).catch(toastError)); s.close(); go(`/server/${srv.id}/console`); } }, ic('play'), 'Jetzt starten') : null);
    };
    offs.push(live.on('console', ({ sid, entry }) => {
      if (sid !== srv.id) return;
      log.append(h('div.ln.' + entry.kind, { rawHtml: ansiToHtml(entry.kind === 'panel' ? t(entry.line) : entry.line) }));
      while (log.children.length > 300) log.firstChild.remove();
      log.scrollTop = log.scrollHeight;
      if (entry.kind === 'panel') label.textContent = t(entry.line).replace(/\x1b\[[0-9;]*m/g, '');
    }));
    offs.push(S.on('task', ({ sid, task }) => { if (sid === srv.id && task) { bar.set(task.progress); if (task.detail) label.textContent = t(task.detail); } }));
    offs.push(S.on('serverEvent', ({ sid, e }) => {
      if (sid !== srv.id) return;
      if (e.type === 'installed') done(true, 'Alles installiert – inklusive Java. Viel Spaß!');
      if (e.type === 'installFailed') done(false, e.error);
    }));
    // Falls die Installation schon fertig war, bevor wir abonniert haben
    setTimeout(async () => {
      const cur = await api.get(`/servers/${srv.id}`).catch(() => null);
      if (cur && cur.installed && cur.state !== 'installing') done(true, 'Alles installiert.');
    }, 1500);
  }

  // ---------- Import ----------
  function importSheet() {
    s.close();
    const name = h('input.input', { value: 'Importierter Server' });
    const fileIn = h('input.input', { type: 'file', accept: '.zip,.jar' });
    const mem = slider({ min: 512, max: Math.max(1024, Math.floor(hostRam / 256) * 256), step: 256, value: 4096, format: (v) => num(v / 1024, 1) + ' GB' });
    let eula = false;
    const bar = progress(0);
    bar.classList.add('hidden');
    const stage = h('div.small.muted');
    const imp = sheet({
      title: 'Server importieren', subtitle: 'Bestehenden Server als ZIP hochladen – oder eine eigene Server-JAR', icon: 'upload',
      body: h('div.col.gap-16', {},
        h('div.field', {}, h('label', {}, 'Name'), name),
        h('div.field', {}, h('label', {}, 'Datei (.zip mit Serverordner oder .jar)'), fileIn, h('div.hint', {}, 'Start-JAR, Forge/NeoForge-Startskripte und Mods werden automatisch erkannt.')),
        h('div.field', {}, h('label', {}, 'Arbeitsspeicher'), mem),
        checkbox('Minecraft-EULA akzeptieren', false, (v) => (eula = v)), h('div.col.gap-8', {}, bar, stage)),
      foot: (api2) => [h('button.btn', { onclick: () => api2.close() }, 'Abbrechen'), h('button.btn.primary', {
        onclick: async (e) => {
          const f = fileIn.files[0];
          if (!f) return toast('Keine Datei gewählt', '', 'warn');
          bar.classList.remove('hidden');
          await busy(e.currentTarget, async () => {
            try {
              // 1) Datei in Stücken ins Zwischenlager (geht auch über Cloudflare), 2) Import starten, 3) warten, bis er fertig ist
              stage.textContent = t(`Lade hoch … 0 % von ${bytes(f.size)}`);
              const up = await api.uploadChunked((offset, size, id) => `/uploads/${id}?offset=${offset}&total=${size}`, f, (p) => { bar.set(p * 100); stage.textContent = t(`Lade hoch … ${Math.floor(p * 100)} % von ${bytes(f.size)}`); });
              stage.textContent = t('Wird eingerichtet … (entpacken, Start-Dateien erkennen – bei großen Dateien ein paar Minuten)');
              bar.set(null);
              const job = await api.put(`/servers/import?name=${encodeURIComponent(name.value)}&file=${encodeURIComponent(f.name)}&eula=${eula ? 1 : 0}&memory=${mem.value}&upload=${up.uploadId}`);
              let r = null;
              for (;;) {
                await new Promise((res) => setTimeout(res, 2500));
                const st = await api.get(`/servers/import/${job.id}`).catch((e) => (e.status === 0 || e.status >= 500 ? { state: 'running' } : Promise.reject(e)));
                if (st.state === 'error') throw new Error(st.error || 'Import fehlgeschlagen');
                if (st.state === 'done') { r = st.server; break; }
              }
              toast('Import abgeschlossen', r.name, 'success');
              api2.close();
              await S.loadServers();
              go(`/server/${r.id}`);
            } catch (err) { toastError(err); }
          });
        },
      }, ic('upload'), 'Importieren')],
    });
  }

  render();
}
