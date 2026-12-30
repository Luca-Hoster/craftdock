import { api } from '../../api.js';
import { S } from '../../state.js';
import { h, ic, mount, toggle, slider, select, segmented, toastError, toast, busy, confirm, askPassword, sheet, num, bytes, spinner, setting, group, dateStr, t } from '../../ui.js';
import { go } from '../../app.js';
import { loaderLogo, askBackup } from '../common.js';

const COLORS = ['#0a84ff', '#30d158', '#ff9f0a', '#ff375f', '#bf5af2', '#64d2ff', '#ffd60a', '#ff453a', '#5e5ce6', '#8e8e93', '#a2845e'];

export default async function settingsTab(ctx) {
  const { sid } = ctx;
  const el = h('div.col', { style: { maxWidth: '900px' } });
  const sys = await api.get('/panel/system').catch(() => null);
  // Verfügbare Java-Versionen live (neue wie Java 26, 27 … erscheinen automatisch)
  const javaAvail = await api.get('/panel/java/available').catch(() => null);
  const hostRam = sys ? Math.floor(sys.info.memTotal / 1048576) : 16384;
  const s = () => ctx.server();
  let jumpTo = ['danger', 'network'].includes(ctx.rest) ? ctx.rest : null;
  const patch = async (body, msg = 'Gespeichert', restartHint = true) => {
    try { const r = await api.patch(`/servers/${sid}`, body); Object.assign(s(), r); S.emit('server', sid); toast(msg, restartHint && s().state === 'online' ? 'Wird beim nächsten Neustart aktiv' : '', 'success', 2200); return r; } catch (e) { toastError(e); }
  };

  // Eigene Ports (1.6.0, aus CraftDock Cloud): z. B. Voice-Chat-Plugins, Votifier – mehrere Server mit Voice parallel
  function customPortsCard(v) {
    const list = v.customPorts || [];
    const PROTO = { tcp: 'TCP', udp: 'UDP', both: 'TCP + UDP' };
    const remove = (p) => async () => {
      if (!(await confirm({ title: `Port „${p.name}“ entfernen?`, text: `Port <b>${p.port}</b> ist danach wieder frei.`, ok: 'Entfernen', danger: true }))) return;
      try { const r = await api.del(`/servers/${sid}/ports/${p.id}`); s().customPorts = r.ports; toast('Port entfernt', p.name, 'success', 2000); render(); } catch (e) { toastError(e); }
    };
    const add = () => {
      const name = h('input.input', { placeholder: 'z. B. Voice-Chat oder Votifier', maxlength: 32, autofocus: true });
      const proto = h('select.input', {}, Object.entries(PROTO).map(([k, l]) => h('option', { value: k }, l)));
      const nr = h('input.input', { type: 'number', min: 1024, max: 65535, placeholder: 'automatisch' });
      sheet({
        title: 'Port hinzufügen', icon: 'network',
        subtitle: 'Für Plugins und Mods, die einen eigenen Port brauchen (z. B. Simple Voice Chat, Votifier). Den Port trägst du danach in die Konfiguration des Plugins ein.',
        body: h('div.col.gap-12', {},
          h('div.field', {}, h('label', {}, 'Wofür?'), name),
          h('div.field', {}, h('label', {}, 'Protokoll'), proto, h('div.hint', {}, 'Steht in der Anleitung des Plugins – Voice-Chat meist UDP, sonst meist TCP.')),
          h('div.field', {}, h('label', {}, 'Port-Nummer (optional)'), nr, h('div.hint', {}, 'Leer lassen = CraftDock sucht einen freien Port. Selbst gewählte Ports werden geprüft (kein anderer Server, nicht belegt).'))),
        foot: (api2) => [h('button.btn', { onclick: () => api2.close() }, 'Abbrechen'), h('button.btn.primary', { onclick: (e) => busy(e.currentTarget, async () => {
          try {
            const r = await api.post(`/servers/${sid}/ports`, { name: name.value, proto: proto.value, port: nr.value || undefined });
            s().customPorts = r.ports; api2.close();
            const np = r.ports[r.ports.length - 1];
            toast('Port vergeben', `${np.name}: ${np.port} – jetzt in der Plugin-Konfiguration eintragen`, 'success', 6000);
            render();
          } catch (err) { toastError(err); }
        }) }, ic('plus'), 'Port vergeben')],
      });
    };
    return group(h('div.setting.stack', {},
      h('div.s-text', {}, h('div.s-desc', {}, 'Braucht ein Plugin oder Mod einen eigenen Port, holst du ihn hier. CraftDock merkt sich ihn, damit kein anderer Server ihn bekommt. Für Spieler aus dem Internet den Port zusätzlich im Router freigeben.')),
      h('div.s-ctrl', { style: { width: '100%' } },
        list.length ? h('div.col.gap-8', { style: { width: '100%' } }, list.map((p) => h('div.cp-row', {},
          h('div.grow', { style: { minWidth: 0 } }, h('b.ellipsis', {}, p.name), h('div.tiny.muted', {}, PROTO[p.proto] || 'TCP')),
          h('code.cp-port', {}, String(p.port)),
          h('button.btn.sm.plain', { title: 'Entfernen', onclick: remove(p) }, ic('trash'), h('span.btn-label', {}, 'Entfernen'))))) : h('p.small.faint', { style: { margin: 0 } }, 'Noch keine eigenen Ports.'),
        h('div.row.mt-12', {}, h('button.btn.primary', { onclick: add }, ic('plus'), 'Port hinzufügen')))));
  }

  function render() {
    const v = s();
    const proxy = v.loader && v.loader.proxy;
    // ---------- Allgemein ----------
    const nameIn = h('input.input', { value: v.name });
    nameIn.addEventListener('change', () => patch({ name: nameIn.value }));
    const notes = h('textarea.input', { rows: 3, value: v.notes || '', placeholder: 'Notizen für dein Team – z. B. Regeln, Wartungsinfos, Seeds …' });
    notes.addEventListener('change', () => patch({ notes: notes.value }, 'Notiz gespeichert'));
    const colorDots = h('div.accent-dots', {}, COLORS.map((c) => h('button' + (v.color === c ? '.on' : ''), { style: { background: c }, onclick: () => patch({ color: c }).then(render) })));

    // ---------- Software ----------
    const buildSel = h('div', {}, spinner());
    api.get(`/servers/${sid}/builds`).then((builds) => {
      if (!builds.length || ['vanilla', 'custom', 'spigot'].includes(v.type)) return mount(buildSel, h('span.muted.small', {}, '–'));
      const sel = select(builds.map((b) => ({ value: b.id, label: `${b.label || b.id}${String(b.id) === String(v.build) ? ' (' + t('installiert') + ')' : ''}${b.recommended ? ' · ' + t('empfohlen') : ''}${b.stable === false ? ' (exp.)' : ''}${b.time ? ' · ' + dateStr(b.time) : ''}` })), v.build, null);
      sel.style.width = '260px';
      mount(buildSel, h('div.row', {}, sel, h('button.btn.sm', { onclick: async (e) => { if (sel.value === String(v.build)) return; await changeSoftware({ build: sel.value }, e.currentTarget); } }, 'Wechseln')));
    }).catch(() => mount(buildSel, '–'));

    const flags = segmented([{ value: 'aikar', label: 'Aikar (empfohlen)' }, { value: 'zgc', label: 'ZGC (viel RAM)' }, { value: 'velocity', label: 'Proxy' }, { value: 'none', label: 'Keine' }], v.flags || 'aikar', (x) => patch({ flags: x }), { small: true });
    const jvm = h('input.input.mono', { value: v.jvmArgs || '', placeholder: '-Dfoo=bar', style: { width: '100%' } });
    jvm.addEventListener('change', () => patch({ jvmArgs: jvm.value }));
    const sargs = h('input.input.mono', { value: v.serverArgs || '', placeholder: '--forceUpgrade', style: { width: '100%' } });
    sargs.addEventListener('change', () => patch({ serverArgs: sargs.value }));
    const ramHint = h('span.tiny.muted');
    const setRamHint = (x) => { ramHint.textContent = t(`${Math.round((x / hostRam) * 100)} % von ${bytes(hostRam * 1048576, 0)}`); };
    setRamHint(v.memoryMax);
    const ram = slider({ min: 512, max: Math.max(1024, Math.floor(hostRam / 256) * 256), step: 256, value: v.memoryMax, format: (x) => (x >= 1024 ? num(x / 1024, x % 1024 ? 2 : 0) + ' GB' : x + ' MB'), onInput: setRamHint, onChange: (x) => patch({ memoryMax: x }, 'RAM geändert') });
    ram.style.width = 'min(320px, 52vw)';
    // CPU-Kerne (1.7.5): ganz rechts = alle Kerne (unbegrenzt); wirkt auf Linux sofort, auch im laufenden Betrieb
    const cl = v.cpuLimit || { supported: false, total: 1 };
    const cpuTotal = Math.max(1, cl.total || 1);
    const cpu = slider({ min: 1, max: cpuTotal, step: 1, value: v.cpuCores > 0 ? Math.min(v.cpuCores, cpuTotal) : cpuTotal, format: (x) => (x >= cpuTotal ? t('Alle ({0})', cpuTotal) : x === 1 ? t('1 Kern') : t('{0} Kerne', x)), onChange: (x) => patch({ cpuCores: x >= cpuTotal ? 0 : x }, x >= cpuTotal ? 'Alle CPU-Kerne erlaubt' : 'CPU-Kerne geändert', false) });
    cpu.style.width = 'min(320px, 52vw)';
    const cpuDesc = !cl.supported ? 'Wirkt nur, wenn CraftDock auf Linux läuft (Debian/Ubuntu)' : v.state === 'offline' || v.state === 'crashed' ? 'Gilt ab dem nächsten Start' : 'Wird sofort übernommen – auch im laufenden Betrieb';

    const javaSel = select([{ value: '', label: 'Automatisch (empfohlen)' }, ...[...new Set([8, 11, 16, 17, 21, 25, ...((javaAvail && javaAvail.releases) || []), ...(v.javaMajor ? [Number(v.javaMajor)] : [])])].sort((a, b) => a - b).map((m) => ({ value: m, label: `Java ${m}${javaAvail && m === javaAvail.lts ? ' (LTS)' : ''}` }))], v.javaMajor || '', (x) => patch({ javaMajor: x || null, javaPath: null }, 'Java-Version geändert'));
    javaSel.style.width = '220px';

    // ---------- Netzwerk ----------
    const port = h('input.input', { type: 'number', value: v.port, style: { width: '110px' } });
    port.addEventListener('change', () => patch({ port: Number(port.value) }, 'Port geändert').then((r) => { if (!r) port.value = v.port; }));
    const addr = h('input.input', { value: v.address || '', placeholder: 'automatisch', style: { width: '240px' }, name: 'cd-address', autocomplete: 'off', 'data-lpignore': 'true', 'data-1p-ignore': 'true', 'data-form-type': 'other' });
    addr.addEventListener('change', () => patch({ address: addr.value.trim() }, addr.value.trim() ? 'Adresse gespeichert' : 'Automatische Adresse', false).then((r) => { if (!r) addr.value = v.address || ''; }));
    const bind = h('input.input', { value: v.bindIp || '', placeholder: 'alle (0.0.0.0)', style: { width: '160px' }, name: 'cd-bind-ip', inputmode: 'decimal', autocomplete: 'off', 'data-lpignore': 'true', 'data-1p-ignore': 'true', 'data-form-type': 'other' });
    bind.addEventListener('change', () => patch({ bindIp: bind.value.trim() }).then((r) => { if (!r) bind.value = v.bindIp || ''; }));
    const extra = Object.entries(v.extraPorts || {});

    // ---------- Dateien ----------
    const extractMax = slider({ min: 2, max: 10, step: 1, value: v.extractMaxGB || 10, format: (x) => x + ' GB', onChange: (x) => patch({ extractMaxGB: x }, `Entpacken bis ${x} GB erlaubt`, false) });
    extractMax.style.width = '240px';

    // ---------- Schlafmodus ----------
    const sl = v.sleep || { enabled: false, idleMinutes: 15 };
    const sleepMin = slider({ min: 1, max: 120, value: sl.idleMinutes || 15, format: (x) => t('{0} Min', x), onChange: (x) => patch({ sleep: { ...sl, idleMinutes: x } }) });
    sleepMin.style.width = '240px';

    mount(el,
      h('div.group-title', {}, 'Allgemein'),
      group(
        setting('Name', null, nameIn),
        setting('Farbe', 'Für Kacheln und Icon', colorDots),
        setting('Notizen', null, notes, { stack: true })),

      h('div.group-title', {}, 'Software'),
      group(
        h('div.setting', {}, v.loader ? loaderLogo(v.loader, 36) : null, h('div.s-text', {}, h('div.s-title', {}, `${v.loader ? t(v.loader.name) : v.type} ${v.mcVersion || ''}`), h('div.s-desc', {}, `Build ${v.build || '–'}${v.installedAt ? ' · ' + t('installiert {0}', dateStr(v.installedAt)) : ''}${v.modpack ? ' · Modpack ' + v.modpack.name : ''}${v.buildPinned && String(v.buildPinned.build) === String(v.build) ? ' · ' + t('festgehalten – vom Modpack verlangt, daher keine Updates') : ''}`)),
          h('div.s-ctrl', {}, v.previousSoftware ? h('button.btn.sm', { onclick: rollback }, ic('history'), 'Zurück zur vorherigen') : null, h('button.btn.sm.primary', { onclick: switchSoftware }, ic('swap'), 'Version / Software wechseln'))),
        v.updateAvailable ? setting('Update verfügbar', `Build ${v.updateAvailable.label} – wird vorab geladen. Du kannst wählen, ob vorher ein Backup erstellt wird.`, h('button.btn.sm.primary', { onclick: async (e) => { const btn = e.currentTarget; const c = await askBackup(`Update auf Build ${v.updateAvailable.label}?`, v.state === 'offline' || v.state === 'crashed' ? 'Die neue Server-Software wird jetzt installiert.' : 'Der Server läuft – das Update wird beim nächsten Neustart installiert.'); if (!c) return; await busy(btn, async () => { try { const r = await api.post(`/servers/${sid}/update`, c); toast(r.pending ? 'Vorgemerkt' : 'Update läuft', r.pending ? 'Wird beim nächsten Neustart angewendet' : '', 'success'); } catch (err) { toastError(err); } }); } }, ic('arrowUp'), 'Aktualisieren')) : null,
        setting('Build', 'Anderen Build derselben Minecraft-Version', buildSel),
        setting('Automatische Updates', 'Neue Builds werden live erkannt und vorgeladen', select([{ value: 'notify', label: 'Nur benachrichtigen' }, { value: 'auto', label: 'Automatisch installieren' }, { value: 'off', label: 'Aus' }], v.autoUpdate || 'notify', (x) => patch({ autoUpdate: x })))),

      h('div.group-title', {}, 'Leistung'),
      group(
        setting('Arbeitsspeicher (max.)', null, h('div.col', { style: { alignItems: 'flex-end', gap: '2px' } }, ram, ramHint)),
        cpuTotal > 1 ? setting('CPU-Kerne', cpuDesc, cpu) : null,
        setting('Speicher vorab reservieren', 'Setzt -Xms = -Xmx. Stabilere Leistung, belegt RAM sofort.', toggle(!!v.memoryMin, (on) => patch({ memoryMin: on ? v.memoryMax : 0 }))),
        setting('JVM-Optimierung', 'Garbage-Collector-Profil', flags),
        setting('Zusätzliche JVM-Argumente', 'Für Profis', jvm, { stack: true }),
        setting('Server-Argumente', 'Werden nach nogui angehängt', sargs, { stack: true }),
        setting('Java-Version', 'Automatisch passend zur Minecraft-Version – wird bei Bedarf heruntergeladen', javaSel)),

      h('div.group-title', { id: 'network' }, 'Netzwerk'),
      group(
        setting('Eigene Adresse (Alias)', 'Wird in der Übersicht unter „Verbinden" angezeigt, z. B. mc.deine-domain.de oder play.deine-domain.de:25570. Leer = automatisch.', addr),
        setting('Port', 'Muss eindeutig sein – Konflikte werden verhindert. Wirkt beim nächsten Start; Router-Freigabe ggf. anpassen.', port),
        setting('Bind-IP', 'Nur ändern, wenn der Server mehrere Netzwerkkarten hat', bind),
        setting('RCON-Port', 'Intern für TPS & Spielerliste – automatisch verwaltet', h('code', {}, v.rconPort)),
        extra.length ? setting('Zusätzliche Ports', 'Automatisch für Add-ons vergeben', h('div.row.wrap', {}, extra.map(([k, p]) => h('span.badge', {}, `${t({ voice: 'Voice Chat (UDP)', map: 'Webkarte', bedrock: 'Bedrock (UDP)' }[k] || k)}: ${p}`)))) : null),
      h('div.group-title', {}, 'Eigene Ports'),
      customPortsCard(v),

      h('div.group-title', {}, 'Dateien'),
      group(
        setting('Archive entpacken bis', 'Größte erlaubte Gesamtgröße beim Entpacken von ZIP-, JAR-, MRPACK- und TAR-Archiven im Dateimanager (entpackt gemessen). Große Archive werden in Stücken entpackt und brauchen kaum Arbeitsspeicher.', extractMax)),

      h('div.group-title', {}, 'Verhalten'),
      group(
        setting('Automatisch starten', 'Wenn das Panel (bzw. der Host) hochfährt', toggle(!!v.autoStart, (on) => patch({ autoStart: on }))),
        setting('Neustart bei Absturz', 'Bis zu 3 Versuche in 10 Minuten, danach Pause', toggle(v.autoRestart !== false, (on) => patch({ autoRestart: on }))),
        !proxy ? setting('Schlafmodus', 'Stoppt den Server, wenn niemand online ist. Beim Verbindungsversuch wacht er automatisch auf – spart RAM & Strom.', toggle(!!sl.enabled, (on) => patch({ sleep: { ...sl, enabled: on } }).then(render))) : null,
        !proxy && sl.enabled ? setting('Einschlafen nach', null, sleepMin) : null),

      h('div.group-title', { id: 'danger' }, 'Gefahrenzone'),
      group(
        setting('Software neu installieren', 'Lädt die Server-Software erneut herunter. Welten und Add-ons bleiben erhalten.', h('button.btn.sm', { onclick: reinstall }, ic('refresh'), 'Neu installieren')),
        (v.perms || []).includes('delete') ? setting('Server löschen', 'Der Server wandert in den Papierkorb und kann von dort zurückgeholt werden, bis der Papierkorb automatisch geleert wird. Backups bleiben erhalten.', h('button.btn.sm.red', { onclick: del }, ic('trash'), 'Löschen …')) : null));
    // Direkt zu einem Abschnitt springen (z. B. aus der Konfiguration: …/settings/network → Port-Feld)
    // Nur beim Öffnen – nicht bei jedem Neuzeichnen, sonst springt die Seite nach jeder Änderung dorthin zurück (1.8.1)
    if (jumpTo) {
      const to = jumpTo;
      jumpTo = null;
      setTimeout(() => { document.getElementById(to)?.scrollIntoView({ behavior: 'smooth', block: 'start' }); if (to === 'network') port.focus({ preventScroll: true }); }, 150);
    }
  }

  async function changeSoftware(body, btn) {
    if (s().state !== 'offline' && s().state !== 'crashed') return toast('Bitte zuerst stoppen', 'Software kann nur bei gestopptem Server gewechselt werden', 'warn');
    // Backup-Wahl: aus dem Wechsel-Fenster (Häkchen) oder per Rückfrage
    if (body.backup === undefined) {
      const c = await askBackup('Build wechseln?', `Auf Build <b>${String(body.build).replace(/</g, '&lt;')}</b> wechseln.`, 'Wechseln');
      if (!c) return;
      body = { ...body, backup: c.backup };
    }
    const go2 = () => api.post(`/servers/${sid}/software`, body).then(() => toast('Wechsel läuft', body.backup ? 'Sicherheits-Backup wird erstellt, danach Installation' : 'Installation läuft (ohne Backup)', 'info')).catch(toastError);
    return btn ? busy(btn, go2) : go2();
  }
  async function rollback() {
    const p = s().previousSoftware;
    const r = await confirm({ title: 'Zur vorherigen Software zurück?', text: `${p.type} ${p.mcVersion} (Build ${p.build}). Die Welt wird dabei nicht zurückgesetzt – dafür ggf. ein Backup wiederherstellen.`, ok: 'Zurückwechseln', check: { label: 'Vorher Backup erstellen (empfohlen)', value: true } });
    if (!r) return;
    try { await api.post(`/servers/${sid}/rollback`, { backup: !!r.checked }); toast('Rollback läuft', '', 'info'); } catch (e) { toastError(e); }
  }
  async function reinstall() {
    if (!(await confirm({ title: 'Software neu installieren?', text: 'Welten, Konfiguration und Add-ons bleiben erhalten.', ok: 'Neu installieren' }))) return;
    try { await api.post(`/servers/${sid}/fix`, { type: 'reinstall' }); toast('Installation läuft', '', 'info'); } catch (e) { toastError(e); }
  }
  async function del() {
    const pw = await askPassword(`„${s().name}" löschen?`, 'Der Server wird gestoppt und in den Papierkorb verschoben. Bestätige mit deinem Passwort.');
    if (!pw) return;
    try { await api.del(`/servers/${sid}`, { password: pw }); toast('Server im Papierkorb', 'Kann unter „Papierkorb" wiederhergestellt werden', 'success', 6000); await S.loadServers(); go('/'); } catch (e) { toastError(e); }
  }

  // Version / Software wechseln
  function switchSoftware() {
    const v = s();
    const st = { type: v.type, version: v.mcVersion, build: null };
    const body = h('div.col.gap-16');
    const verList = h('div.version-list', { style: { maxHeight: '260px' } });
    let showUnstable = false;
    const loadVersions = async () => {
      mount(verList, h('div.row', { style: { padding: '14px' } }, spinner(), 'Lade …'));
      const vs = await api.get(`/panel/loaders/${st.type}/versions`).catch(() => []);
      const draw = () => mount(verList, vs.filter((x) => showUnstable || x.stable).slice(0, 300).map((x) => h('div.version-item' + (st.version === x.id ? '.on' : ''), { onclick: () => { st.version = x.id; draw(); } }, h('b.grow', {}, x.id), x.id === v.mcVersion && st.type === v.type ? h('span.badge', {}, 'aktuell') : null, !x.stable ? h('span.badge.orange', {}, 'Vorab') : null)));
      draw();
    };
    const warn = h('div');
    const renderWarn = () => {
      const down = st.version && v.mcVersion && st.version.localeCompare(v.mcVersion, undefined, { numeric: true }) < 0;
      mount(warn, h('div.banner.orange', {}, ic('warn'), h('div', {}, h('div.b-title', {}, down ? 'Achtung: Downgrade' : 'Welten werden beim Start aktualisiert'), h('div.b-text', {}, down ? 'Ältere Versionen können neuere Welten oft nicht öffnen und sie beschädigen. ' : 'Ein Upgrade lässt sich nicht rückgängig machen – außer über ein Backup (Häkchen unten). ', 'Mods/Plugins müssen zur neuen Version passen.'))));
    };
    const loaderSel = select(S.loaders.filter((l) => l.id !== 'custom').map((l) => ({ value: l.id, label: l.name })), st.type, (x) => { st.type = x; st.version = null; loadVersions(); renderWarn(); });
    const bk = h('input', { type: 'checkbox', checked: true });
    mount(body, h('div.field', {}, h('label', {}, 'Software'), loaderSel), h('div.row', {}, h('label.label.grow', {}, 'Minecraft-Version'), h('label.check.small', {}, h('input', { type: 'checkbox', onchange: (e) => { showUnstable = e.target.checked; loadVersions(); } }), 'Vorabversionen')), verList, warn, h('label.check.small', {}, bk, 'Vorher Backup erstellen (empfohlen – damit kannst du jederzeit zurück)'));
    verList.addEventListener('click', renderWarn);
    loadVersions(); renderWarn();
    sheet({
      title: 'Version / Software wechseln', subtitle: 'Auf Wunsch wird vorher ein Sicherheits-Backup erstellt', icon: 'swap', size: 'wide', body,
      foot: (sh) => [h('button.btn', { onclick: () => sh.close() }, 'Abbrechen'), h('button.btn.primary', { onclick: async (e) => { if (!st.version) return toast('Bitte eine Version wählen', '', 'warn'); await changeSoftware({ type: st.type, version: st.version, backup: bk.checked }, e.currentTarget); sh.close(); } }, 'Wechseln')],
    });
  }

  render();
  // Nach einem Software-Wechsel kommen die neuen Daten (Loader, Build) über die Serverliste – dann Karte neu zeichnen
  const softSig = () => { const v = s() || {}; return [v.type, v.mcVersion, v.build, v.installedAt, v.previousSoftware && v.previousSoftware.build].join('|'); };
  let lastSig = softSig();
  const offs = [
    S.on('server', (id) => { if (id === sid && !el.contains(document.activeElement)) { lastSig = softSig(); render(); } }),
    S.on('servers', () => { const sig = softSig(); if (sig !== lastSig) { lastSig = sig; render(); } }),
  ];
  return { el, cleanup: () => offs.forEach((f) => f()), navigate: (rest) => { if (['danger', 'network'].includes(rest)) document.getElementById(rest)?.scrollIntoView({ behavior: 'smooth' }); } };
}
