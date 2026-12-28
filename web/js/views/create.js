import { api, live } from '../api.js';
import { S } from '../state.js';
import { h, ic, mount, sheet, toast, toastError, slider, toggle, select, segmented, bytes, num, spinner, progress, successCheck, busy, debounce, ago, checkbox, dateStr, extImg, t } from '../ui.js';
import { ansiToHtml } from '../ansi.js';
import { go } from '../app.js';
import { fmt } from '../zone.js';
import { loaderLogo } from './common.js';

const CATS = [
  { value: 'all', label: 'Alle' }, { value: 'plugins', label: 'Plugins' }, { value: 'mods', label: 'Mods' },
  { value: 'hybrid', label: 'Hybrid' }, { value: 'proxy', label: 'Proxy' }, { value: 'vanilla', label: 'Vanilla' }, { value: 'modpack', label: 'Modpacks' },
];
const RAM_DEFAULT = { mods: 6144, hybrid: 6144, proxy: 768, plugins: 4096, vanilla: 3072, other: 3072 };
// Schnellauswahl (1.10.0): erst das Ziel, die Software ergibt sich daraus – wer sich auskennt, wählt darunter selbst
const GOALS = [
  { id: 'paper', title: 'Mit Plugins', text: 'Survival, Minispiele, eigene Regeln. Alle spielen mit dem normalen Minecraft mit.' },
  { id: 'fabric', title: 'Mit Mods', text: 'Neue Blöcke, Technik und Monster. Jeder Spieler braucht dieselben Mods.' },
  { id: 'modpack', title: 'Fertiges Modpack', text: 'Such dir eins aus – CraftDock richtet alles ein.' },
  { id: 'vanilla', title: 'Ganz normal', text: 'Das originale Minecraft, ohne jede Änderung.' },
];
const raw = (s) => document.createTextNode(String(s)); // eigene Namen nie übersetzen
const calm = () => matchMedia('(prefers-reduced-motion: reduce)').matches;

export async function openCreate() {
  if (!S.loaders.length) S.loaders = await api.get('/panel/loaders');
  const sysInfo = await api.get('/panel/system').catch(() => null);
  const hostRam = sysInfo ? Math.floor(sysInfo.info.memTotal / 1048576) : 16384;
  const st = {
    step: 0, cat: 'all', loader: null, version: null, build: null, showUnstable: false, modpack: null, modpackVersion: null,
    name: '', memoryMax: 4096, port: '', props: { gamemode: 'survival', difficulty: 'normal', 'max-players': 20, 'online-mode': true, 'white-list': false, pvp: true, 'level-seed': '', motd: '' },
    autoStart: false, autoRestart: true, sleep: false, autoUpdate: 'notify', addons: new Set(), eula: false, javaMajor: null, more: false,
    world: { levelType: '', preset: '' },
  };
  const STEPS = ['Software', 'Version', 'Einstellungen', 'Extras', 'Fertig'];
  const addonNames = new Map(); // Kürzel -> Name für die Zusammenfassung
  let footEl;
  const main = h('div.wz-main'), side = h('div.wz-side');
  const s = sheet({
    size: 'wz-sheet',
    body: () => h('div.wz', {}, side, main),
    foot: () => (footEl = h('div.row.grow')),
  });
  s.el.setAttribute('role', 'dialog');
  s.el.setAttribute('aria-label', t('Neuer Server'));

  // ---------- Seitenleiste: Schritte + „Dein Server“, der mit jeder Auswahl wächst ----------
  const steps = STEPS.map((n, i) => h('button.wz-st', { type: 'button', onclick: () => { if (i < st.step) goTo(i); } }, h('span.wz-dot', {}, h('i', {}, i + 1), ic('check')), h('span', {}, n)));
  const count = h('span.wz-count');
  const slot = h('div.wz-slot'), tName = h('b.ellipsis'), tSoft = h('span.ellipsis'), tFacts = h('div.wz-facts');
  mount(side,
    h('div.wz-top', {}, h('h2', {}, 'Neuer Server'), count, h('button.icon-btn', { type: 'button', title: 'Schließen', onclick: () => s.close() }, ic('x'))),
    h('div.wz-steps', {}, steps),
    h('div.wz-ticket', {}, h('div.wz-ticket-head', {}, slot, h('div.wz-ticket-t', {}, tName, tSoft)), tFacts));
  const mpLogo = (size) => h('div.loader-logo.fill', { style: { width: size + 'px', height: size + 'px' } }, extImg(st.modpack.icon) ? h('img', { src: extImg(st.modpack.icon), alt: '' }) : ic('box'));
  const curLogo = (size) => (st.modpack ? mpLogo(size) : loaderLogo(st.loader, size));
  const ramText = (v) => (v >= 1024 ? num(v / 1024, v % 1024 ? 2 : 0) + ' GB' : v + ' MB');
  let slotKey = null;
  function preview() {
    const picked = !!(st.loader || st.modpack);
    const k = st.modpack ? 'mp' + st.modpack.id : st.loader ? st.loader.id : '';
    if (k !== slotKey) { slotKey = k; mount(slot, picked ? curLogo(44) : ic('box')); slot.classList.toggle('set', picked); }
    mount(tName, st.name ? raw(st.name) : t('Dein Server'));
    const same = st.loader && st.name.trim() === defaultName(); // Name = „Paper 26.4.1“: nicht doppelt schreiben
    mount(tSoft, st.modpack ? t('Modpack') : same ? t({ plugins: 'Plugins', mods: 'Mods', hybrid: 'Hybrid', proxy: 'Proxy', vanilla: 'Vanilla' }[st.loader.category] || 'Eigene JAR') : st.loader ? raw(`${st.loader.name}${st.version && st.version !== 'latest' ? ' ' + st.version : ''}`) : t('noch leer'));
    const proxy = st.loader && st.loader.proxy;
    const fact = (icon, text) => h('span', {}, ic(icon), h('span', {}, text));
    mount(tFacts, picked && st.step >= 2 ? [
      fact('memory', raw(ramText(st.memoryMax))),
      proxy ? null : fact('users', t('{0} Spieler', st.props['max-players'])),
      st.addons.size ? fact('puzzle', st.addons.size === 1 ? t('1 Erweiterung') : t(`${st.addons.size} Erweiterungen`)) : null,
    ] : null);
  }
  // Das gewählte Logo fliegt in „Dein Server“
  function fly(from) {
    if (calm() || !from || !slot.offsetParent) return;
    const a = from.getBoundingClientRect(), b = slot.getBoundingClientRect();
    const c = from.cloneNode(true);
    Object.assign(c.style, { position: 'fixed', left: a.left + 'px', top: a.top + 'px', margin: 0, zIndex: 9999, pointerEvents: 'none' });
    document.body.append(c);
    slot.classList.add('wait');
    c.animate([
      { transform: 'none' },
      { transform: `translate(${(b.left - a.left) * 0.5}px, ${(b.top - a.top) * 0.5 - 46}px) scale(1.25)`, offset: 0.45 },
      { transform: `translate(${b.left - a.left + (b.width - a.width) / 2}px, ${b.top - a.top + (b.height - a.height) / 2}px) scale(${44 / a.width})` },
    ], { duration: 520, easing: 'cubic-bezier(0.4, 0, 0.2, 1)' }).finished.catch(() => {}).then(() => { c.remove(); slot.classList.remove('wait'); slot.classList.add('pop'); setTimeout(() => slot.classList.remove('pop'), 400); });
  }

  // Nach jedem Schritt kurz sperren – sonst überspringt ein Doppelklick den nächsten Schritt oder erstellt sofort
  let movedAt = 0;
  const step = (fn) => (e) => { if (performance.now() - movedAt > 400) fn(e); };
  // Andere Version: Welt-Art zurücksetzen und gewählte Erweiterungen neu prüfen lassen (im Schritt „Extras“)
  function setVersion(v) {
    if (v !== st.version) { st.world = { levelType: '', preset: '' }; st.recheck = st.addons.size > 0; }
    st.version = v;
  }
  function goTo(i) {
    movedAt = performance.now();
    const back = i < st.step;
    st.step = i;
    // Vorgeschlagener Name wandert mit, bis man ihn selbst ändert
    if (i === 2 && (!st.name || st.name === st.autoName)) st.name = st.autoName = defaultName();
    render(back);
  }
  function render(back = false) {
    const views = [stepSoftware, stepVersion, stepSettings, stepExtras, stepSummary];
    mount(main, h('div.wz-view' + (back ? '.back' : ''), {}, views[st.step]()));
    main.scrollTop = 0;
    steps.forEach((b, k) => { b.className = 'wz-st' + (k < st.step ? ' done' : k === st.step ? ' on' : ''); b.disabled = k > st.step; if (k === st.step) b.setAttribute('aria-current', 'step'); else b.removeAttribute('aria-current'); });
    mount(count, t(`Schritt ${st.step + 1} von ${STEPS.length}`));
    preview();
    renderFoot();
  }
  function renderFoot() {
    const can = [() => !!(st.loader || st.modpack), () => (st.modpack ? !!st.modpackVersion : !!st.version && st.buildsOk), () => true, () => !st.recheck, () => st.eula || (st.loader && st.loader.proxy)][st.step]();
    mount(footEl,
      st.step > 0 ? h('button.btn', { onclick: step(() => goTo(st.step - 1)) }, ic('chevronLeft'), 'Zurück') : h('button.btn', { onclick: step(() => s.close()) }, 'Abbrechen'),
      h('span.spacer'),
      st.step === 4 && !can ? h('span.small.muted.wz-need', {}, 'Es fehlt nur noch die EULA') : null,
      st.step < 4 ? h('button.btn.primary', { disabled: !can, onclick: step(() => goTo(st.step + 1)) }, st.step === 3 && !st.addons.size && !st.modpack ? 'Überspringen' : 'Weiter', ic('chevronRight'))
        : h('button.btn.primary', { disabled: !can, onclick: step((e) => create(e.currentTarget)) }, ic('rocket'), 'Server erstellen'));
  }
  const defaultName = () => st.modpack ? st.modpack.title : `${st.loader.name} ${st.version && st.version !== 'latest' ? st.version : ''}`.trim();
  const head = (title, text) => h('div.wz-h', {}, h('h2', {}, title), text ? h('p', {}, text) : null);

  // ---------- 1: Software ----------
  function choose(l, from) {
    if (l.id === 'custom') return importSheet();
    if (!st.loader || st.loader.id !== l.id || st.modpack) {
      st.loader = l; st.modpack = null; st.version = null; st.build = null; st.vq = ''; st.javaMajor = null; st.addons.clear(); st.world = { levelType: '', preset: '' };
      st.memoryMax = Math.min(RAM_DEFAULT[l.category] || 4096, Math.max(1024, Math.floor(hostRam * 0.6 / 256) * 256));
    }
    fly(from);
    goTo(1);
  }
  function stepSoftware() {
    const grid = h('div.wz-softs');
    const goals = h('div.wz-goals', {}, GOALS.map((g) => {
      const l = S.loaders.find((x) => x.id === g.id);
      if (!l && g.id !== 'modpack') return null;
      const logo = l ? loaderLogo(l, 52) : h('div.loader-logo.solid', { style: { '--lc': 'var(--accent)', width: '52px', height: '52px' } }, ic('box'));
      if (!l) logo.style.setProperty('--lc', '#B9853C');
      return h('button.wz-goal' + (l && st.loader === l && !st.modpack ? '.on' : ''), { type: 'button', onclick: () => { if (l) return choose(l, logo); st.cat = 'modpack'; seg.set('modpack'); draw(); } },
        logo, h('span.wz-goal-t', {}, h('b', {}, g.title), h('span', {}, g.text)), h('span.wz-goal-s', {}, l ? raw(l.name) : raw('Modrinth'), ic('chevronRight')));
    }));
    const intro = h('div', {}, head('Was für ein Server soll es werden?', 'Such dir aus, was du vorhast. Alles andere lässt sich später noch ändern.'), goals);
    const title = h('h3.grow');
    const draw = () => {
      const mp = st.cat === 'modpack';
      intro.classList.toggle('hidden', mp);
      mount(title, t(mp ? 'Modpack aussuchen' : 'Oder Software selbst wählen'));
      if (mp) return mount(grid, modpackPicker());
      mount(grid, S.loaders.filter((l) => st.cat === 'all' || l.category === st.cat).map((l) => {
        const logo = loaderLogo(l, 40);
        return h('button.wz-soft' + (st.loader && st.loader.id === l.id && !st.modpack ? '.on' : ''), { type: 'button', onclick: () => choose(l, logo) },
          logo, h('span', {}, h('b', {}, l.id === 'custom' ? l.name : raw(l.name)), h('span', {}, l.description)));
      }));
    };
    const seg = segmented(CATS, st.cat, (v) => { st.cat = v; draw(); }, { small: true });
    draw();
    return [intro, h('div.row.sw-head', {}, title, seg), grid];
  }

  function modpackPicker() {
    const input = h('input.input', { placeholder: 'Modpacks auf Modrinth suchen …', value: st.mpQuery || '' });
    const list = h('div.wz-softs.span-all');
    let no = 0;
    const load = async () => {
      const my = ++no; // schnell getippt: ältere Antwort verwerfen
      mount(list, h('div.row', { style: { padding: '20px' } }, spinner(), 'Suche …'));
      try {
        const r = await api.get('/panel/modpacks/search?q=' + encodeURIComponent(input.value));
        if (my !== no) return;
        mount(list, r.hits.length ? r.hits.map((p) => {
          const logo = h('div.loader-logo.fill', { style: { width: '48px', height: '48px' } }, extImg(p.icon) ? h('img', { src: extImg(p.icon), loading: 'lazy', alt: '' }) : ic('box'));
          return h('button.wz-soft' + (st.modpack && st.modpack.id === p.id ? '.on' : ''), {
            type: 'button',
            onclick: () => {
              if (!st.modpack || st.modpack.id !== p.id) {
                st.modpack = p; st.loader = null; st.version = null; st.modpackVersion = null; st.addons.clear();
                st.memoryMax = Math.min(8192, Math.max(4096, Math.floor(hostRam * 0.6 / 256) * 256));
              }
              fly(logo); goTo(1);
            },
          }, logo, h('span', {}, h('b', {}, raw(p.title)), h('span.wz-clamp', {}, raw(p.description)), h('small', {}, `${num(p.downloads)} Downloads · ${(p.versions || []).slice(-1)[0] || ''}`)));
        }) : h('div.empty', {}, 'Keine Modpacks gefunden'));
      } catch (e) { if (my === no) mount(list, h('div.muted', {}, e.message)); }
    };
    input.addEventListener('input', debounce(() => { st.mpQuery = input.value; load(); }, 350));
    load();
    return [h('div.span-all', {}, input), list];
  }

  // ---------- 2: Version ----------
  function stepVersion() {
    if (st.modpack) return modpackVersionStep();
    const l = st.loader;
    const listEl = h('div.wz-vers', {}, h('div.row', { style: { padding: '20px' } }, spinner(), 'Lade Versionen live …'));
    const search = h('input.input', { placeholder: 'Version suchen, z. B. 1.21', value: st.vq || '' });
    const buildBox = h('div.col.gap-8');
    const javaInfo = h('div');
    let versions = [];
    const mark = () => listEl.querySelectorAll('.wz-ver').forEach((b) => b.classList.toggle('on', b.dataset.v === st.version));
    // Nach Hauptversion gruppiert – so findet man auch ältere Versionen, ohne endlos zu scrollen
    const drawList = () => {
      const q = search.value.trim();
      const vs = versions.filter((v) => (st.showUnstable || v.stable) && (!q || v.id.includes(q))).slice(0, 400);
      if (!vs.length) return mount(listEl, h('div.empty', {}, 'Keine Versionen gefunden'));
      const newest = versions.find((v) => v.stable) || versions[0];
      const groups = new Map();
      for (const v of vs) { const k = (v.id.match(/^\d+\.\d+/) || [''])[0]; if (!groups.has(k)) groups.set(k, []); groups.get(k).push(v); }
      mount(listEl, [...groups].map(([k, items], gi) => h('div.wz-vg', { style: { animationDelay: Math.min(gi, 8) * 45 + 'ms' } }, groups.size > 1 ? h('div.wz-vg-t', {}, k ? raw(k) : 'Weitere') : null,
        h('div.wz-vg-l', {}, items.map((v) => {
          const b = h('button.wz-ver' + (v.stable ? '' : '.pre'), { type: 'button', title: v.stable ? null : 'Vorabversion', onclick: () => { setVersion(v.id); st.build = null; mark(); loadBuilds(); renderFoot(); preview(); } },
            v.id === 'latest' ? t('Neueste Version') : raw(v.id), v === newest && v.id !== 'latest' ? h('small', {}, 'Neueste') : null);
          b.dataset.v = v.id;
          return b;
        })))));
      mark();
    };
    search.addEventListener('input', () => { st.vq = search.value; drawList(); });
    api.get(`/panel/loaders/${l.id}/versions`).then((v) => {
      if (st.loader !== l || st.modpack) return; // inzwischen andere Software gewählt
      versions = v;
      if (!st.version) { const first = v.find((x) => x.stable) || v[0]; if (first) { setVersion(first.id); loadBuilds(); } }
      drawList(); renderFoot(); preview();
    }).catch((e) => mount(listEl, h('div.empty', {}, t('Versionen konnten nicht geladen werden:') + ' ' + t(e.message))));

    async function loadBuilds() {
      const want = st.version; // schnell weitergeklickt: ältere Antwort verwerfen
      st.buildsOk = false; // „Weiter“ erst, wenn feststeht, dass es Builds gibt
      renderFoot();
      mount(buildBox, h('div.row.small.muted', {}, spinner(), 'Lade Builds …'));
      mount(javaInfo);
      api.get(`/panel/java/required?loader=${l.id}&version=${encodeURIComponent(want)}`).then((j) => {
        if (want !== st.version || st.loader !== l) return;
        st.javaMajor = j.major;
        mount(javaInfo, h('div.wz-note', {}, ic('java'), h('div', {}, h('b', {}, `Benötigt Java ${j.major}`), h('span', {}, 'Wird automatisch heruntergeladen und eingerichtet – du musst nichts tun.'))));
      }).catch(() => {});
      try {
        const builds = await api.get(`/panel/loaders/${l.id}/builds?version=${encodeURIComponent(want)}`);
        if (want !== st.version || st.loader !== l) return;
        if (!builds.length) { mount(buildBox, h('div.banner.orange', {}, ic('warn'), h('div', {}, h('div.b-title', {}, 'Keine Builds für diese Version'), h('div.b-text', {}, 'Bitte eine andere Version wählen.')))); buildBox.scrollIntoView({ block: 'nearest', behavior: 'smooth' }); st.version = null; mark(); renderFoot(); preview(); return; }
        st.buildsOk = true; renderFoot();
        const rec = builds.find((b) => b.recommended) || builds.find((b) => b.stable) || builds[0];
        const opts = builds.map((b) => ({ value: b.id, label: `${b.label || b.id}${b.recommended ? ' · ' + t('empfohlen') : ''}${b.stable === false ? ' (' + t('experimentell') + ')' : ''}${b.time ? ' · ' + dateStr(b.time) : ''}` }));
        opts.unshift({ value: '', label: `Automatisch (${rec.label || rec.id})` });
        mount(buildBox, h('div.field', {}, h('label', {}, l.id === 'fabric' || l.id === 'quilt' ? 'Loader-Version' : 'Build'), select(opts, st.build || '', (v) => (st.build = v || null)),
          h('div.hint', {}, rec.stable === false ? 'Für diese Version gibt es bisher nur experimentelle Builds. Automatisch wählt den neuesten.' : 'Automatisch wählt den neuesten stabilen Build. Neue Builds erkennt CraftDock später von selbst.')),
          rec.changes && rec.changes.length ? h('div.small.muted', {}, h('b', {}, 'Letzte Änderungen: '), rec.changes.slice(0, 3).join(' · ')) : null);
      } catch (e) { if (want === st.version) mount(buildBox, h('div.small', { style: { color: 'var(--red)' } }, e.message)); }
    }
    if (st.version) setTimeout(loadBuilds); // erst nach dem Aufbau der Fußleiste
    return [head('Welche Version?', l.proxy ? 'Die neueste ist schon ausgewählt.' : 'Die neueste ist schon ausgewählt. Deine Spieler brauchen dieselbe Minecraft-Version.'),
      h('div.wz-cols', {},
        h('div.col.gap-12', {}, h('div.row.wrap', {}, h('div.grow', { style: { minWidth: '150px' } }, search), checkbox('Vorabversionen', st.showUnstable, (v) => { st.showUnstable = v; drawList(); })), listEl),
        h('div.col.gap-12', {}, javaInfo, buildBox))];
  }

  function modpackVersionStep() {
    const p = st.modpack;
    const box = h('div.version-list', {}, h('div.row', { style: { padding: '20px' } }, spinner(), 'Lade Versionen …'));
    api.get(`/panel/modpacks/${p.id}/versions`).then((vs) => {
      if (st.modpack !== p) return;
      if (!st.modpackVersion && vs[0]) st.modpackVersion = (vs.find((v) => v.type === 'release') || vs[0]).id;
      const rows = vs.map((v) => { const b = h('button.version-item', { type: 'button', onclick: () => { st.modpackVersion = v.id; mark(); renderFoot(); } },
        h('div.grow', {}, h('b', {}, raw(v.name)), h('div.tiny', { style: { opacity: 0.7 } }, raw(`${v.loaders.join(', ')} · MC ${v.gameVersions.join(', ')}`))), v.type !== 'release' ? h('span.badge.orange', {}, v.type) : null); b.vid = v.id; return b; });
      const mark = () => rows.forEach((b) => b.classList.toggle('on', b.vid === st.modpackVersion));
      mount(box, rows.length ? rows : h('div.empty', {}, 'Keine Versionen gefunden')); mark(); renderFoot();
    }).catch((e) => mount(box, h('div.empty', {}, e.message)));
    return [head('Welche Version?', 'Die neueste fertige Version ist schon ausgewählt.'),
      h('div.wz-cols', {}, box,
        h('div.col.gap-12', {}, h('div.wz-note', {}, ic('sparkles'), h('div', {}, h('b', {}, 'Alles automatisch'), h('span', {}, 'Loader, Minecraft-Version, Java und alle Server-Mods werden aus dem Modpack erkannt und installiert. Reine Client-Mods werden übersprungen.'))),
          h('p.small.muted', {}, raw(p.description))))];
  }

  // ---------- 3: Einstellungen ----------
  function stepSettings() {
    const proxy = st.loader && st.loader.proxy;
    const maxRam = Math.max(1024, Math.floor(hostRam / 256) * 256);
    const ramHint = h('div.hint');
    const updRamHint = (v) => {
      const pct = v / hostRam;
      ramHint.textContent = t(pct > 0.85 ? 'Das ist fast der gesamte Arbeitsspeicher des Hosts – das System könnte knapp werden.' : `${Math.round(pct * 100)} % des Host-RAM (${bytes(hostRam * 1048576, 0)}). Empfehlung: ${proxy ? '512 MB–1 GB' : st.loader && ['mods', 'hybrid'].includes(st.loader.category) || st.modpack ? '6–10 GB' : '3–6 GB'}.`);
      ramHint.style.color = pct > 0.85 ? 'var(--orange)' : '';
    };
    updRamHint(st.memoryMax);
    const prop = (k) => st.props[k];
    const setP = (k) => (v) => { st.props[k] = v; preview(); };
    const more = h('details.wz-more', { open: st.more, ontoggle: (e) => { st.more = e.currentTarget.open; } },
      h('summary', {}, ic('sliders'), h('span', {}, h('b', {}, 'Weitere Einstellungen'), h('span', {}, proxy ? 'Port, Autostart, Updates – passt meistens schon so' : 'Welt, Port, Whitelist, Autostart – passt meistens schon so')), ic('chevronDown')),
      h('div.wz-cols.even', {},
        h('div.col.gap-16', {},
          !proxy && !st.modpack ? h('div.field', {}, h('label', {}, 'Welt-Art'), worldPicker()) : null,
          !proxy ? h('div.field', {}, h('label', {}, 'Welt-Seed'), h('input.input', { value: prop('level-seed'), placeholder: 'Leer = zufällig', oninput: (e) => setP('level-seed')(e.target.value) })) : null,
          !proxy ? h('div.field', {}, h('label', {}, 'Server-Beschreibung (MOTD)'), h('input.input', { value: prop('motd'), placeholder: 'Ein Minecraft-Server', oninput: (e) => setP('motd')(e.target.value) })) : null,
          h('div.field', {}, h('label', {}, 'Port'), h('input.input', { type: 'number', placeholder: 'Automatisch (freier Port wird gewählt)', value: st.port, oninput: (e) => (st.port = e.target.value) }), h('div.hint', {}, 'Leer lassen – CraftDock wählt einen freien Port und vermeidet Konflikte.'))),
        h('div.settings-group', {},
          !proxy ? setting2('Online-Modus', 'Nur echte Minecraft-Accounts', toggle(prop('online-mode'), setP('online-mode'))) : null,
          !proxy ? setting2('Whitelist', 'Nur freigegebene Spieler', toggle(prop('white-list'), setP('white-list'))) : null,
          !proxy ? setting2('PvP', 'Spieler können sich angreifen', toggle(prop('pvp'), setP('pvp'))) : null,
          setting2('Automatisch starten', 'Beim Hochfahren des Panels', toggle(st.autoStart, (v) => (st.autoStart = v))),
          setting2('Neustart bei Absturz', 'Max. 3 Versuche in 10 Minuten', toggle(st.autoRestart, (v) => (st.autoRestart = v))),
          !proxy ? setting2('Schlafmodus', 'Stoppt nach 15 Min ohne Spieler, startet automatisch beim Beitreten', toggle(st.sleep, (v) => (st.sleep = v))) : null,
          setting2('Software-Updates', 'Neue Builds derselben Version', select([{ value: 'notify', label: 'Benachrichtigen' }, { value: 'auto', label: 'Automatisch' }, { value: 'off', label: 'Aus' }], st.autoUpdate, (v) => (st.autoUpdate = v))))));
    return [head('Wie soll dein Server sein?', 'Nur das Wichtigste. Alles lässt sich später noch ändern.'),
      h('div.wz-box', {},
        h('div.field', {}, h('label', {}, 'Name'), h('input.input.lg', { value: st.name, maxLength: 48, oninput: (e) => { st.name = e.target.value; preview(); }, placeholder: 'Mein Server' })),
        h('div.field', {}, h('label', {}, 'Arbeitsspeicher (RAM)'),
          slider({ min: 512, max: maxRam, step: 256, value: Math.min(st.memoryMax, maxRam), format: ramText, onInput: (v) => { st.memoryMax = v; updRamHint(v); preview(); } }), ramHint),
        !proxy ? [
          h('div.field', {}, h('label', {}, 'Spielmodus'), segmented([{ value: 'survival', label: 'Überleben' }, { value: 'creative', label: 'Kreativ' }, { value: 'adventure', label: 'Abenteuer' }, { value: 'spectator', label: 'Zuschauer' }], prop('gamemode'), setP('gamemode'))),
          h('div.field', {}, h('label', {}, 'Schwierigkeit'), segmented([{ value: 'peaceful', label: 'Friedlich' }, { value: 'easy', label: 'Einfach' }, { value: 'normal', label: 'Normal' }, { value: 'hard', label: 'Schwer' }], prop('difficulty'), setP('difficulty'))),
          h('div.field.full', {}, h('label', {}, 'Maximale Spieler'), slider({ min: 1, max: 200, value: prop('max-players'), format: (v) => t('{0} Spieler', v), onInput: setP('max-players') })),
        ] : null),
      more];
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
    if (st.modpack) return h('div.wz-empty', {}, mpLogo(72), h('h2', {}, 'Modpack bringt alles mit'), h('p.muted', {}, 'Zusätzliche Mods kannst du nach der Installation im Bereich Add-ons hinzufügen.'));
    const grid = h('div.wz-softs', {}, h('div.row', { style: { padding: '20px' } }, spinner(), 'Lade Empfehlungen …'));
    const recheckDone = () => { st.recheck = false; preview(); renderFoot(); };
    api.get(`/panel/featured?loader=${st.loader.id}&version=${encodeURIComponent(st.version)}`).then((list) => {
      const ok = list.filter((a) => a.compatible);
      ok.forEach((a) => addonNames.set(a.slug, a.title));
      if (st.recheck) { for (const a of st.addons) if (!ok.some((x) => x.slug === a)) st.addons.delete(a); recheckDone(); }
      if (!ok.length) return mount(grid, h('div.empty.span-all', {}, st.loader.id === 'vanilla' ? 'Vanilla unterstützt keine Mods/Plugins – nur Datapacks (später über Add-ons).' : 'Keine passenden Empfehlungen für diese Version.'));
      const cats = [...new Set(ok.map((a) => a.cat))];
      mount(grid, cats.map((c) => [h('div.label.span-all', { style: { marginTop: '6px' } }, c), ok.filter((a) => a.cat === c).map((a) => {
        const el = h('button.wz-soft.pick' + (st.addons.has(a.slug) ? '.on' : ''), { type: 'button', 'aria-pressed': String(st.addons.has(a.slug)), onclick: () => {
          const on = !st.addons.has(a.slug);
          on ? st.addons.add(a.slug) : st.addons.delete(a.slug);
          el.classList.toggle('on', on); el.setAttribute('aria-pressed', String(on));
          preview(); renderFoot();
        } }, h('div.loader-logo.fill', { style: { width: '40px', height: '40px' } }, extImg(a.icon) ? h('img', { src: extImg(a.icon), loading: 'lazy', alt: '' }) : ic('puzzle')),
          h('span', {}, h('b', {}, raw(a.title)), h('span', {}, a.blurb)), h('i.wz-tick', {}, ic('check')));
        return el;
      })]));
    }).catch((e) => { if (st.recheck) { st.addons.clear(); recheckDone(); } mount(grid, h('div.muted', {}, e.message)); });
    return [head('Noch etwas dazu?', 'Beliebte Erweiterungen, direkt von Modrinth und mit allem, was sie brauchen. Du kannst das auch überspringen.'), grid];
  }

  // ---------- 5: Zusammenfassung ----------
  function stepSummary() {
    const row = (icon, k, v) => h('div.wz-row', {}, ic(icon), h('span', {}, k), h('b', {}, v));
    const proxy = st.loader && st.loader.proxy;
    const eula = checkbox(h('span', {}, 'Ich akzeptiere die ', h('a', { href: 'https://aka.ms/MinecraftEULA', target: '_blank', rel: 'noopener' }, 'Minecraft-EULA'), ' von Mojang.'), st.eula, (v) => { st.eula = v; box.classList.toggle('ok', v); renderFoot(); });
    const box = h('div.wz-eula' + (st.eula ? '.ok' : ''), {}, eula);
    return [head('Alles bereit!', 'Schau noch einmal drüber, dann legt CraftDock los.'),
      h('div.wz-final', {},
        h('div.wz-final-head', {}, curLogo(64), h('div', {}, h('h2.ellipsis', {}, raw(st.name.trim() || defaultName())), (st.name.trim() || defaultName()) === defaultName() ? h('p.muted', {}, st.modpack ? 'Modpack' : st.loader.description) : h('p.muted.ellipsis', {}, raw(defaultName())))),
        h('div.wz-rows', {},
          !st.modpack ? row('box', 'Build', st.build ? raw(st.build) : 'Automatisch (neuester stabiler)') : null,
          row('memory', 'Arbeitsspeicher', raw(ramText(st.memoryMax))),
          row('network', 'Port', st.port ? raw(st.port) : 'Automatisch'),
          !proxy ? row('users', 'Maximale Spieler', raw(st.props['max-players'])) : null,
          !st.modpack && !proxy ? row('globe', 'Welt-Art', st.world.label || 'Normal') : null,
          st.javaMajor && !st.modpack ? row('java', 'Java', `${st.javaMajor} (automatisch)`) : null,
          st.addons.size ? row('puzzle', 'Add-ons', raw([...st.addons].map((a) => addonNames.get(a) || a).join(', '))) : null)),
      !proxy ? box : null,
      h('div.wz-note.green', {}, ic('shield'), h('div', {}, h('b', {}, 'Sicher & rückgängig machbar'), h('span', {}, 'Alles liegt in einem eigenen Ordner. Gelöschte Server landen im Papierkorb, vor Updates wird automatisch gesichert.')))];
  }

  // ---------- Erstellen + Live-Installation ----------
  async function create(btn) {
    const payload = {
      type: st.modpack ? 'vanilla' : st.loader.id, version: st.version, build: st.build || undefined, name: st.name.trim() || defaultName(),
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
    const label = h('div.small.muted.wz-live', {}, 'Installation startet …');
    const log = h('div.console-out', { style: { maxHeight: '220px', minHeight: '160px', background: 'var(--console-bg)', color: 'var(--console-text)', borderRadius: '10px' } });
    const badge = h('div.wz-launch', {}, h('i'), h('i'), curLogo(76));
    const title = h('h2', {}, raw(srv.name));
    const top = h('div.wz-launch-t', {}, badge, title, h('p.muted', {}, 'wird gerade eingerichtet'), label);
    // Seitenleiste ist jetzt ohne Funktion – das Fenster gehört ganz der Installation
    s.el.classList.add('installing');
    mount(main, h('div.wz-view.wz-install', {}, h('button.icon-btn.wz-x', { type: 'button', title: 'Schließen', onclick: () => s.close() }, ic('x')), top, bar, h('details', {}, h('summary', {}, 'Protokoll anzeigen'), h('div.mt-8', {}, log))));
    mount(footEl, h('span.small.muted.grow', {}, 'Du kannst dieses Fenster schließen – die Installation läuft im Hintergrund weiter.'), h('button.btn', { onclick: () => { s.close(); go(`/server/${srv.id}`); } }, 'Zum Server'));
    live.sub('console:' + srv.id);
    const offs = [];
    let finished = false;
    const stop = () => { finished = true; offs.forEach((f) => f()); };
    // Fenster zu: nicht mehr mithören. Die Konsole des Servers abonniert selbst – ihr Abo darf hier nicht enden.
    const gone = () => { if (!finished && !log.isConnected) stop(); return finished; };
    const done = (ok, msg) => {
      if (gone()) return;
      stop();
      live.unsub('console:' + srv.id);
      prog.remove();
      if (ok) bar.set(100); else bar.remove();
      mount(top, successCheck(!ok), h('h2', {}, ok ? 'Server ist bereit!' : 'Installation fehlgeschlagen'), h('p.muted', {}, raw(srv.name)), h('div.small.muted', {}, msg));
      if (!ok) main.querySelector('details').open = true;
      history(); // falls unterwegs Zeilen fehlten
      mount(footEl, h('span.spacer'),
        ok ? null : h('button.btn', { onclick: () => s.close() }, 'Schließen'),
        h('button.btn', { onclick: () => { s.close(); go(`/server/${srv.id}${ok ? '' : '/console'}`); } }, ok ? 'Server öffnen' : 'Konsole ansehen'),
        ok ? h('button.btn.green', { onclick: async (e) => { await busy(e.currentTarget, () => api.post(`/servers/${srv.id}/power`, { action: 'start' }).catch(toastError)); s.close(); go(`/server/${srv.id}/console`); } }, ic('play'), 'Jetzt starten') : null);
    };
    // Protokoll: Die Installation beginnt schon beim Anlegen. Deshalb erst nachladen, was bisher geschah, dann live weiter.
    const prog = h('div.ln.wz-prog'); // letzte Zeile: laufender Download
    log.append(prog);
    let last = 0, queue = [];
    const seen = new Set();
    const line = (e) => {
      if (seen.has(e.seq)) return;
      seen.add(e.seq);
      const late = e.seq < last; // nachgeladene Zeile nach einer Unterbrechung: an die richtige Stelle setzen
      last = Math.max(last, e.seq);
      const el = h('div.ln.' + e.kind, { rawHtml: ansiToHtml(e.kind === 'panel' ? t(e.line) : e.line) });
      if (e.t) el.prepend(h('span.ts', {}, raw(fmt(e.t))));
      const down = log.scrollHeight - log.scrollTop - log.clientHeight < 40; // wer hochscrollt, wird nicht weggerissen
      el.seq = e.seq;
      const next = late ? [...log.children].find((x) => x.seq > e.seq) : null;
      log.insertBefore(el, next || (prog.parentNode ? prog : null));
      while (log.children.length > 300) log.firstChild.remove();
      if (down) log.scrollTop = log.scrollHeight;
      if (e.kind === 'panel' && !late && !finished) { label.textContent = t(e.line).replace(/\x1b\[[0-9;]*m/g, ''); prog.textContent = ''; }
    };
    offs.push(live.on('console', ({ sid, entry }) => { if (sid === srv.id && !gone()) queue ? queue.push(entry) : line(entry); }));
    const history = () => api.get(`/servers/${srv.id}/console`).catch(() => []).then((list) => { list.forEach(line); (queue || []).forEach(line); queue = null; });
    history();
    offs.push(S.on('liveOpen', () => { if (!gone()) { queue = queue || []; history(); } }));
    offs.push(S.on('task', ({ sid, task }) => {
      if (sid !== srv.id || !task || gone()) return;
      bar.set(task.progress);
      if (!task.detail) return;
      label.textContent = t(task.detail);
      // Java meldet seinen Fortschritt schon als eigene Zeilen – nicht doppelt zeigen
      prog.textContent = /%/.test(task.detail) ? '' : t(task.detail) + (task.progress ? ` · ${task.progress} %` : '');
    }));
    offs.push(S.on('serverEvent', ({ sid, e }) => {
      if (sid !== srv.id) return;
      if (e.type === 'installed') done(true, 'Alles installiert – inklusive Java. Viel Spaß!');
      if (e.type === 'installFailed') done(false, e.error);
    }));
    // Sicherheitsnetz: schon fertig, bevor wir zugehört haben, oder die Live-Verbindung war kurz weg
    (async () => {
      for (;;) {
        await new Promise((r) => setTimeout(r, 2000));
        if (gone()) return;
        const cur = await api.get(`/servers/${srv.id}`).catch((e) => (e.status === 404 ? { gone: true } : null));
        if (cur && cur.gone) return done(false, 'Der Server wurde inzwischen gelöscht.');
        if (!cur || cur.state === 'installing') continue;
        await history();
        if (cur.installed) done(true, 'Alles installiert – inklusive Java. Viel Spaß!');
        else done(false, 'Der Grund steht im Protokoll.');
        return;
      }
    })();
  }

  // ---------- Import ----------
  function importSheet() {
    s.close();
    const name = h('input.input', { value: t('Importierter Server') });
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
