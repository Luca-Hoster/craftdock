import { locale, t } from '../../i18n.js';
import { api } from '../../api.js';
import { h, ic, mount, segmented, toastError, toast, menu, confirm, sheet, busy, debounce, empty, spinner, num, bytes, ago, toggle, select, esc, dateStr, checkbox, extImg } from '../../ui.js';

function md(src = '') {
  // Kleiner, sicherer Markdown-Renderer (HTML wird entfernt). Bilder und Links werden ZUERST als Platzhalter
  // herausgelöst und erst ganz am Ende als fertig maskiertes HTML eingesetzt – keine Regel läuft je über erzeugtes
  // HTML (sonst ließen sich über verschachtelte Klammern Attribute einschleusen). Bilder nur von cdn.modrinth.com
  // (über das Panel, /api/img), alle anderen werden als Link gezeigt – der Browser lädt nichts Fremdes.
  // Aus CraftDock Cloud 1.4.14/1.4.18 übernommen (1.5.2).
  const toks = [];
  const put = (html) => `\u0000${toks.push(html) - 1}\u0000`;
  const link = (u, inner) => `<a href="${esc(u)}" target="_blank" rel="noopener noreferrer">${inner}</a>`;
  let s = String(src).replace(/\u0000/g, '');
  s = s.replace(/<img[^>]*src=["']([^"']+)["'][^>]*>/gi, '![]($1)').replace(/<br\s*\/?>/gi, '\n').replace(/<[^>]+>/g, '');
  s = s.replace(/!\[([^\]]*)\]\((https?:[^)\s]+)[^)]*\)/g, (_, alt, u) => {
    const p = extImg(u);
    return put(p ? `<img src="${esc(p)}" alt="${esc(alt)}" loading="lazy">` : link(u, esc(alt || 'Bild')));
  });
  // Adressen dürfen keinen Platzhalter enthalten (\u0000) – sonst ließ sich über ein Bild in der Link-Adresse
  // fertiges HTML in ein href-Attribut schieben und Attribute einschleusen
  s = s.replace(/\[([^\]]+)\]\((https?:[^)\s\u0000]+)[^)]*\)/g, (_, t, u) => put(link(u, esc(t))));
  s = esc(s);
  s = s.replace(/```([\s\S]*?)```/g, (_, c) => `<pre><code>${c}</code></pre>`);
  s = s.replace(/^###### (.*)$/gm, '<h4>$1</h4>').replace(/^#{3,5} (.*)$/gm, '<h3>$1</h3>').replace(/^## (.*)$/gm, '<h2>$1</h2>').replace(/^# (.*)$/gm, '<h2>$1</h2>');
  s = s.replace(/\*\*([^*]+)\*\*/g, '<b>$1</b>').replace(/(^|\s)\*([^*\n]+)\*/g, '$1<i>$2</i>').replace(/`([^`]+)`/g, '<code>$1</code>');
  s = s.replace(/^\s*[-*] (.*)$/gm, '<li>$1</li>').replace(/(<li>.*<\/li>\n?)+/g, (m) => `<ul>${m}</ul>`);
  s = s.split(/\n{2,}/).map((p) => (/^<(h\d|ul|pre)/.test(p.trim()) ? p : `<p>${p.replace(/\n/g, '<br>')}</p>`)).join('');
  // Platzhalter einsetzen (Link-Texte können Bild-Platzhalter enthalten → zwei Durchgänge)
  for (let i = 0; i < 2; i++) s = s.replace(/\u0000(\d+)\u0000/g, (_, n) => toks[Number(n)] ?? '');
  return s;
}

// Such-/Filterleiste, die beim Scrollen oben stehen bleibt (1.7.8). Sobald sie „klebt“, bekommt sie einen
// Hintergrund mit Schatten, damit die Karten darunter sauber verschwinden.
function stickyBar(...children) {
  const bar = h('div.sticky-bar', {}, ...children);
  const onScroll = () => {
    if (!bar.isConnected) return scroller && scroller.removeEventListener('scroll', onScroll);
    bar.classList.toggle('stuck', bar.getBoundingClientRect().top - scroller.getBoundingClientRect().top < 2 && scroller.scrollTop > 0);
  };
  let scroller = null;
  requestAnimationFrame(() => { scroller = bar.closest('.content'); if (scroller) { scroller.addEventListener('scroll', onScroll, { passive: true }); onScroll(); } });
  return bar;
}

export default async function addonsTab(ctx) {
  const { sid } = ctx;
  const srv = ctx.server();
  const can = (srv.perms || []).includes('addons');
  const kindName = srv.loader ? { mods: 'Mods', plugins: 'Plugins', both: 'Mods & Plugins', datapacks: 'Datapacks' }[srv.loader.addonKind] || 'Add-ons' : 'Add-ons';
  let view = 'installed';
  let show = 'all'; // Filter der installierten Add-ons (1.9.0)
  const el = h('div.col.gap-16');
  const body = h('div');
  const restartBanner = h('div');
  const seg = segmented([{ value: 'installed', label: 'Installiert', icon: 'box' }, { value: 'featured', label: 'Empfohlen', icon: 'star' }, { value: 'discover', label: 'Entdecken', icon: 'search' }, { value: 'datapacks', label: 'Datapacks', icon: 'globe' }], view, (v) => { view = v; render(); });
  el.append(h('div.row.wrap', {}, seg, h('span.spacer'), h('span.small.muted', {}, `${srv.loader ? srv.loader.name : ''} ${srv.mcVersion || ''} · Quelle: Modrinth`)), restartBanner, body);

  const needRestart = () => {
    if (ctx.server().state !== 'online') return;
    mount(restartBanner, h('div.banner.orange', {}, ic('restart'), h('div.grow', {}, h('div.b-title', {}, 'Neustart erforderlich'), h('div.b-text', {}, 'Neue oder geänderte Add-ons werden erst nach einem Neustart aktiv.')),
      (srv.perms || []).includes('power') ? h('button.btn.sm', { onclick: (e) => busy(e.currentTarget, () => api.post(`/servers/${sid}/power`, { action: 'restart' }).then(() => mount(restartBanner))) }, 'Jetzt neu starten') : null));
  };

  async function install(project, versionId, btn) {
    const run = async () => {
      try {
        const r = await api.post(`/servers/${sid}/addons/install`, { project, versionId });
        toast('Installiert', (r.log || []).filter((l) => l.includes('✓')).join(' · ') || 'Fertig', 'success');
        if (r.restartRequired) needRestart();
        return true;
      } catch (e) { toastError(e, 'Installation fehlgeschlagen'); return false; }
    };
    return btn ? busy(btn, run) : run();
  }

  // ---------- Client-Mods prüfen (nur Mod-Server) ----------
  const isModServer = srv.loader && ['mods', 'both'].includes(srv.loader.addonKind);
  async function clientCheck() {
    const content = h('div.col.gap-12', {}, h('div.row', { style: { padding: '24px', justifyContent: 'center' } }, spinner(), 'Prüfe alle Mods im Ordner „mods" …'));
    const s = sheet({ title: 'Client-Mods prüfen', subtitle: 'Mods, die nur im Spiel (Client) laufen, bringen Server oft zum Absturz', icon: 'wand', size: 'wide', body: content, foot: (a) => h('button.btn', { onclick: () => a.close() }, 'Abbrechen') });
    let r;
    try { r = await api.get(`/servers/${sid}/addons/client-scan`); } catch (e) { s.close(); return toastError(e); }
    const running = !['offline', 'crashed'].includes(ctx.server().state);
    const chosen = new Map();
    const btn = h('button.btn.primary');
    const updBtn = () => { btn.textContent = t(chosen.size ? `${chosen.size} Mod(s) deaktivieren` : 'Nichts ausgewählt'); btn.disabled = !chosen.size || running; };
    const row = (m, on) => {
      if (on) chosen.set(m.file, m);
      const cb = checkbox('', on, (v) => { v ? chosen.set(m.file, m) : chosen.delete(m.file); updBtn(); });
      return h('div.list-item', {}, cb, h('div.addon-icon.sm', {}, extImg(m.icon) ? h('img', { src: extImg(m.icon), loading: 'lazy' }) : ic('puzzle')),
        h('div.grow', { style: { minWidth: 0 } }, h('div.li-title.row', {}, h('span.ellipsis', {}, m.title), m.version ? h('span.badge', {}, m.version) : null), h('div.li-sub.ellipsis', {}, `${m.file} · ${m.reason}`)));
    };
    // Gruppen: sicher erkannt (vorausgewählt) · Hinweise (wahrscheinlich Client / wird benötigt) · ohne Angabe (bleiben aktiv)
    const hinted = r.unclear.filter((m) => m.hint === 'client' || m.requiredBy);
    const rest = r.unclear.filter((m) => !(m.hint === 'client' || m.requiredBy));
    const rows = [];
    const mk = (m, on) => { const el = row(m, on); el.dataset.q = (m.title + ' ' + m.file).toLowerCase(); rows.push(el); return el; };
    const listCard = (items, on) => h('div.card.pad-0', { style: { maxHeight: '42vh', overflowY: 'auto' } }, h('div.list', {}, items.map((m) => mk(m, on))));
    const search = h('input.input', { type: 'search', placeholder: 'Mods in der Liste suchen …', style: { width: '100%' } });
    search.addEventListener('input', () => { const q = search.value.trim().toLowerCase(); rows.forEach((el) => { el.style.display = !q || el.dataset.q.includes(q) ? '' : 'none'; }); if (q) restBox.open = true; });
    const restBox = h('details', {}, h('summary', { style: { cursor: 'pointer', fontWeight: 600, padding: '4px' } }, `Ohne eindeutige Angabe (${rest.length}) – bleiben aktiv`, h('span.small.muted', { style: { fontWeight: 400 } }, ' · nur aufklappen, wenn du selbst einen Mod deaktivieren willst')), h('div.mt-8', {}, listCard(rest, false)));
    mount(content,
      !r.modrinthOk ? h('div.banner.orange', {}, ic('warn'), h('div', {}, h('div.b-title', {}, 'Modrinth gerade nicht erreichbar'), h('div.b-text', {}, 'Es wurden nur die Angaben in den Mod-Dateien geprüft. Später erneut versuchen für ein vollständiges Ergebnis.'))) : null,
      running ? h('div.banner.orange', {}, ic('stop'), h('div', {}, h('div.b-title', {}, 'Server läuft'), h('div.b-text', {}, 'Zum Deaktivieren bitte den Server zuerst stoppen. Ansehen geht trotzdem.'))) : null,
      h('div.small.muted', {}, `${r.total} aktive Mods geprüft · ${r.serverCount} laufen sicher auf dem Server · ${r.client.length} nur Client · ${r.unclear.length} ohne eindeutige Angabe`),
      r.total > 30 ? search : null,
      h('div.group-title', { style: { margin: '6px 4px 0' } }, `Nur für den Client (${r.client.length}) – vorausgewählt`),
      r.client.length ? listCard(r.client, true) : h('div.small.muted', { style: { padding: '0 4px' } }, '✓ Keine Client-Mods gefunden.'),
      hinted.length ? [h('div.group-title', { style: { margin: '6px 4px 0' } }, `Bitte selbst prüfen (${hinted.length}) – nicht vorausgewählt`), listCard(hinted, false)] : null,
      rest.length ? restBox : null,
      h('p.tiny.faint', {}, 'Erkannt wird nur über sichere Quellen: Modrinth („läuft nicht auf Servern“, per Datei-Fingerabdruck oder Mod-ID) und die Angaben in der Mod-Datei selbst (Fabric/Quilt „environment“, Forge „clientSideOnly“). Mods, die ein anderer, aktiver Mod braucht, werden nie vorausgewählt. Deaktivierte Mods werden in „.jar.disabled“ umbenannt – nichts wird gelöscht.'));
    updBtn();
    btn.onclick = () => busy(btn, async () => {
      try {
        const res = await api.post(`/servers/${sid}/addons/client-disable`, { files: [...chosen.values()].map((m) => ({ file: m.file, title: m.title, reason: m.reason })) });
        s.close();
        toast('Client-Mods deaktiviert', `${res.disabled.length} Mod(s) · rückgängig über „Alle wiederherstellen"`, 'success', 5000);
        installed();
      } catch (e) { toastError(e); }
    });
    // Ergebnis als Textdatei – z. B. zum Nachschauen der unklaren Mods oder zum Weitergeben
    const downloadTxt = () => {
      const srv = ctx.server();
      const line = (m) => `  - ${m.title}${m.version ? ' (' + m.version + ')' : ''}\n      ${t('Datei')}: ${m.file}\n      ${t('Grund')}: ${t(m.reason)}${m.requiredBy ? '\n      ' + t('Benötigt von:') + ' ' + m.requiredBy : ''}`;
      const part = (title, items) => `${title} (${items.length})\n${'='.repeat(title.length + String(items.length).length + 3)}\n${items.length ? items.map(line).join('\n') : '  (keine)'}\n`;
      const txt = [
        `CraftDock – Client-Mods prüfen`,
        `Server: ${srv.name} · ${srv.loader ? srv.loader.name : srv.type} ${srv.mcVersion || ''}`,
        `Erstellt: ${new Date().toLocaleString(locale())}`,
        `${r.total} aktive Mods geprüft · ${r.serverCount} laufen sicher auf dem Server · ${r.client.length} nur Client · ${r.unclear.length} ohne eindeutige Angabe`,
        !r.modrinthOk ? 'Hinweis: Modrinth war nicht erreichbar – nur die Angaben in den Mod-Dateien wurden geprüft.' : null,
        '',
        part('Nur für den Client (vorausgewählt)', r.client),
        part('Bitte selbst prüfen (nicht vorausgewählt)', hinted),
        part('Ohne eindeutige Angabe (bleiben aktiv)', rest),
        (r.disabled || []).length ? part('Bereits von CraftDock deaktiviert (.jar.disabled)', r.disabled.map((m) => ({ title: m.title || m.file, file: m.file + '.disabled', reason: m.reason || '–' }))) : null,
      ].filter((x) => x != null).join('\n').replace(/\n/g, '\r\n');
      const a = h('a', { href: URL.createObjectURL(new Blob(['﻿' + txt], { type: 'text/plain;charset=utf-8' })), download: `client-mods-${String(srv.name).replace(/[^\w\-äöüÄÖÜß ]+/g, '').trim().replace(/\s+/g, '-') || 'server'}.txt` });
      document.body.appendChild(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(a.href), 5000);
    };
    mount(s.foot, h('div.grow', {}, h('button.btn', { onclick: downloadTxt, title: 'Alle Ergebnisse als Textdatei herunterladen' }, ic('download'), 'Liste als TXT')), h('button.btn', { onclick: () => s.close() }, 'Abbrechen'), btn);
  }
  async function restoreClientMods(n) {
    if (!(await confirm({ title: 'Client-Mods wiederherstellen?', text: `${n} von CraftDock deaktivierte Mod(s) werden wieder aktiviert.`, ok: 'Wiederherstellen', icon: 'history' }))) return;
    try { const r = await api.post(`/servers/${sid}/addons/client-restore`); toast('Wiederhergestellt', t('{0} Mod(s) wieder aktiv', r.restored.length) + (r.skipped.length ? ' · ' + t('{0} übersprungen (aktive Datei gleichen Namens vorhanden)', r.skipped.length) : ''), 'success', 5000); installed(); } catch (e) { toastError(e); }
  }

  // ---------- Installiert ----------
  async function installed() {
    // Neu laden (Umschalten, Aktualisieren, Entfernen): Liste stehen lassen, damit Scroll-Position und Filter bleiben (1.8.1)
    const old = body.querySelector('.addon-filter input');
    if (!old) mount(body, h('div.row', { style: { padding: '30px', justifyContent: 'center' } }, spinner(), 'Lade installierte Add-ons …'));
    const [list, updates, cstate] = await Promise.all([api.get(`/servers/${sid}/addons`).catch(() => []), api.get(`/servers/${sid}/addons/updates`).catch(() => ({})), isModServer ? api.get(`/servers/${sid}/addons/client-state`).catch(() => ({ disabled: [] })) : { disabled: [] }]);
    if (view !== 'installed') return; // inzwischen anderer Bereich gewählt
    const cDisabled = cstate.disabled || [];
    const nUpd = Object.keys(updates).length;
    const filter = h('input.input', { type: 'search', placeholder: 'Filtern …', autocomplete: 'off' });
    const listEl = h('div.list');
    // Nur bestimmte Add-ons zeigen (1.9.0) – Auswahl bleibt beim Neuladen der Liste stehen
    const SHOW = { all: () => true, update: (a) => !!(a.projectId && updates[a.projectId]), off: (a) => !a.enabled, unknown: (a) => !a.projectId };
    const count = (k) => list.filter(SHOW[k]).length;
    const showSel = select([{ value: 'all', label: `Alle (${list.length})` }, { value: 'update', label: `Update verfügbar (${count('update')})` }, { value: 'off', label: `Deaktiviert (${count('off')})` }, { value: 'unknown', label: `Unbekannt (${count('unknown')})` }], show, (v) => { show = v; draw(); }, 'addon-show');
    showSel.setAttribute('aria-label', t('Add-ons filtern'));
    const draw = () => {
      const q = filter.value.toLowerCase();
      const items = list.filter(SHOW[show]).filter((a) => !q || a.title.toLowerCase().includes(q) || a.file.toLowerCase().includes(q));
      mount(listEl, items.length ? items.map((a) => {
        const upd = a.projectId && updates[a.projectId];
        return h('div.list-item' + (upd && can ? '.addon-upd' : ''), { style: { opacity: a.enabled ? 1 : 0.55 } },
          h('div.addon-icon.sm', {}, extImg(a.icon) ? h('img', { src: extImg(a.icon), loading: 'lazy' }) : ic('puzzle')),
          h('div.grow', { style: { minWidth: 0 } },
            h('div.li-title.row', {}, h('span.ellipsis', {}, a.title), a.version ? h('span.badge', {}, a.version) : null, a.dependency ? h('span.badge', {}, 'Abhängigkeit') : null, !a.projectId ? h('span.badge.orange', { title: 'Nicht auf Modrinth gefunden – manuell installiert' }, 'Unbekannt') : null, upd ? h('span.badge.accent', {}, ic('arrowUp'), upd.version) : null),
            h('div.li-sub.ellipsis', {}, `${a.folder}/${a.file} · ${bytes(a.size)}`)),
          upd && can ? h('button.btn.sm.tinted', { onclick: (e) => busy(e.currentTarget, async () => { try { await api.post(`/servers/${sid}/addons/update`, { projectId: a.projectId, versionId: upd.versionId }); toast('Aktualisiert', a.title, 'success'); needRestart(); installed(); } catch (err) { toastError(err); } }) }, 'Update') : null,
          can ? toggle(a.enabled, async () => { try { await api.post(`/servers/${sid}/addons/toggle`, { folder: a.folder, file: a.file }); needRestart(); installed(); } catch (e) { toastError(e); } }) : null,
          h('button.icon-btn', { onclick: (e) => menu(e.currentTarget, [
            a.projectId ? { label: 'Details & Versionen', icon: 'info', onClick: () => details(a.projectId) } : null,
            a.slug ? { label: 'Auf Modrinth öffnen', icon: 'external', onClick: () => window.open(`https://modrinth.com/project/${a.slug}`, '_blank') } : null,
            can ? '-' : null,
            can ? { label: 'Entfernen', icon: 'trash', danger: true, onClick: async () => { if (await confirm({ title: `${a.title} entfernen?`, text: 'Die Datei landet im Papierkorb.', ok: 'Entfernen', danger: true })) { try { await api.post(`/servers/${sid}/addons/remove`, { folder: a.folder, file: a.file }); toast('Entfernt', a.title, 'success'); needRestart(); installed(); } catch (err) { toastError(err); } } } } : null,
          ]) }, ic('more')));
      }) : empty('puzzle', list.length ? (show === 'update' && !q ? 'Alles aktuell' : 'Keine Treffer') : `Noch keine ${kindName}`, list.length ? '' : 'Unter „Empfohlen" oder „Entdecken" findest du tausende Erweiterungen – passend zu deiner Version.', !list.length ? h('button.btn.primary.mt-8', { onclick: () => { view = 'featured'; seg.set('featured'); render(); } }, ic('star'), 'Empfehlungen ansehen') : null));
    };
    filter.addEventListener('input', draw);
    const hadFocus = old && document.activeElement === old;
    if (old) filter.value = old.value;
    mount(body, h('div.col.gap-12', {},
      stickyBar(h('div.row.wrap', {}, h('div.input-wrap.addon-filter', {}, ic('search'), filter), showSel, h('span.spacer'),
        nUpd && can ? h('button.btn.sm.primary', { onclick: (e) => busy(e.currentTarget, async () => { for (const [pid, u] of Object.entries(updates)) { try { await api.post(`/servers/${sid}/addons/update`, { projectId: pid, versionId: u.versionId }); } catch (err) { toastError(err, 'Update fehlgeschlagen'); } } toast('Updates installiert', `${nUpd} Add-ons`, 'success'); needRestart(); installed(); }) }, ic('arrowUp'), `Alle ${nUpd} aktualisieren`) : h('span.small.muted', {}, '✓ Alles aktuell'),
        isModServer && can ? h('button.btn.sm', { title: 'Mods finden, die nur im Spiel (Client) laufen und den Server abstürzen lassen', onclick: clientCheck }, ic('wand'), 'Client-Mods prüfen') : null,
        h('button.btn.sm.icon', { title: 'Neu laden', onclick: installed }, ic('refresh')))),
      cDisabled.length ? h('div.banner', {}, ic('info'), h('div.grow', {}, h('div.b-title', {}, `${cDisabled.length} Client-Mod(s) von CraftDock deaktiviert`), h('div.b-text', {}, cDisabled.map((f) => f.title).join(', '))), can ? h('button.btn.sm', { onclick: () => restoreClientMods(cDisabled.length) }, ic('history'), 'Alle wiederherstellen') : null) : null,
      h('div.card.pad-0', {}, listEl)));
    draw();
    if (hadFocus) filter.focus({ preventScroll: true });
  }

  // ---------- Empfohlen ----------
  async function featured() {
    mount(body, h('div.row', { style: { padding: '30px', justifyContent: 'center' } }, spinner(), 'Lade Empfehlungen …'));
    const list = await api.get(`/servers/${sid}/addons/featured`).catch((e) => { toastError(e); return []; });
    const ok = list.filter((a) => a.compatible);
    const cats = [...new Set(ok.map((a) => a.cat))];
    if (!ok.length) return mount(body, empty('star', 'Keine passenden Empfehlungen', srv.type === 'vanilla' ? 'Vanilla unterstützt keine Mods oder Plugins – aber Datapacks!' : 'Für diese Software/Version gibt es keine passenden Empfehlungen.'));
    mount(body, h('div.col.gap-16', {}, cats.map((c) => h('div', {}, h('div.group-title', {}, c), h('div.grid.auto', {}, ok.filter((a) => a.cat === c).map((a) => {
      const btn = a.installed ? h('button.btn.sm', { disabled: true }, ic('check'), 'Installiert') : h('button.btn.sm.primary', { disabled: !can, onclick: async (e) => { if (await install(a.id, null, e.currentTarget)) { btn.replaceWith(h('button.btn.sm', { disabled: true }, ic('check'), 'Installiert')); } } }, 'Installieren');
      return h('div.card.addon-card', {}, h('div.addon-icon', { style: { cursor: 'pointer' }, onclick: () => details(a.id) }, extImg(a.icon) ? h('img', { src: extImg(a.icon), loading: 'lazy' }) : ic('puzzle')),
        h('div.grow', { style: { minWidth: 0 } }, h('div.a-title', { title: a.title }, a.title), h('div.a-desc', {}, a.blurb), h('div.a-meta.mt-8', {}, h('span.tiny.faint', {}, ic('download'), `${num(a.downloads)}`), btn)));
    }))))));
  }

  // ---------- Entdecken / Datapacks ----------
  async function discover(kind) {
    const input = h('input.input', { type: 'search', placeholder: kind === 'datapack' ? 'Datapacks suchen …' : `${kindName} suchen …`, autofocus: true, autocomplete: 'off' });
    const sort = select([{ value: 'relevance', label: 'Relevanz' }, { value: 'downloads', label: 'Downloads' }, { value: 'follows', label: 'Beliebtheit' }, { value: 'newest', label: 'Neueste' }, { value: 'updated', label: 'Aktualisiert' }], 'relevance', () => search(true));
    sort.style.width = '150px';
    const grid = h('div.grid.auto');
    const more = h('div.center.mt-16');
    let offset = 0, total = 0;
    const installedIds = new Set((await api.get(`/servers/${sid}/addons`).catch(() => [])).map((a) => a.projectId).filter(Boolean));
    async function search(reset) {
      if (reset) { offset = 0; mount(grid, h('div.row.span-all', { style: { padding: '30px', justifyContent: 'center' } }, spinner(), 'Suche auf Modrinth …')); }
      try {
        const r = await api.get(`/servers/${sid}/addons/search?q=${encodeURIComponent(input.value)}&kind=${kind}&offset=${offset}&sort=${sort.value}`);
        total = r.total;
        if (reset) mount(grid);
        grid.append(...r.hits.map((p) => {
          const btn = installedIds.has(p.id) ? h('span.badge.green', {}, ic('check'), 'Installiert')
            : h('button.btn.sm.primary', { disabled: !can, onclick: async (e) => { e.stopPropagation(); if (await install(p.id, null, e.currentTarget)) { installedIds.add(p.id); btn.replaceWith(h('span.badge.green', {}, ic('check'), 'Installiert')); } } }, 'Installieren');
          return h('div.card.addon-card', { style: { cursor: 'pointer' }, onclick: () => details(p.id) },
            h('div.addon-icon', {}, extImg(p.icon) ? h('img', { src: extImg(p.icon), loading: 'lazy' }) : ic('puzzle')),
            h('div.grow', { style: { minWidth: 0 } }, h('div.a-title', { title: p.title }, p.title), h('div.tiny.muted.ellipsis', {}, t('von {0}', p.author)), h('div.a-desc', {}, p.description),
              h('div.a-meta.mt-8', {}, h('span.tiny.faint', { title: 'Downloads' }, ic('download'), num(p.downloads)), h('span.tiny.faint', {}, ago(new Date(p.updated).getTime())), btn)));
        }));
        if (!grid.children.length) mount(grid, h('div.span-all', {}, empty('search', 'Nichts gefunden', 'Andere Suchbegriffe probieren. Es werden nur Projekte angezeigt, die zu deiner Software und Version passen.')));
        offset += r.hits.length;
        mount(more, offset < total ? h('button.btn', { onclick: (e) => busy(e.currentTarget, () => search(false)) }, `Mehr laden (${num(total - offset)} weitere)`) : null);
      } catch (e) { mount(grid, h('div.span-all', {}, empty('warn', 'Suche fehlgeschlagen', e.message))); }
    }
    input.addEventListener('input', debounce(() => search(true), 350));
    mount(body, h('div.col.gap-12', {}, stickyBar(h('div.row', {}, h('div.input-wrap.grow', {}, ic('search'), input), sort)),
      kind === 'datapack' ? h('p.small.muted', {}, 'Datapacks landen im Weltordner (world/datapacks) und funktionieren auf jedem Server-Typ.') : null, grid, more));
    search(true);
  }

  // ---------- Projekt-Details ----------
  async function details(pid) {
    const s = sheet({ size: 'xwide', body: h('div.row', { style: { padding: '40px', justifyContent: 'center' } }, spinner(), 'Lade …'), foot: (a) => h('button.btn', { onclick: () => a.close() }, 'Schließen') });
    try {
      const [p, versions] = await Promise.all([api.get(`/servers/${sid}/addons/project/${pid}`), api.get(`/servers/${sid}/addons/project/${pid}/versions`)]);
      const verList = h('div.list');
      mount(verList, versions.length ? versions.slice(0, 25).map((v, i) => h('div.list-item', {},
        h('div.grow', {}, h('div.li-title.row', {}, v.name, i === 0 ? h('span.badge.green', {}, 'Neueste') : null, v.type !== 'release' ? h('span.badge.orange', {}, v.type) : null), h('div.li-sub', {}, `${v.loaders.join(', ')} · ${v.gameVersions.slice(-4).join(', ')} · ${dateStr(v.date)}`)),
        can ? h('button.btn.sm', { onclick: (e) => install(p.id, v.id, e.currentTarget) }, 'Installieren') : null)) : h('div.banner.orange', {}, ic('warn'), h('div', {}, h('div.b-title', {}, 'Keine passende Version'), h('div.b-text', {}, `Für ${srv.loader ? srv.loader.name : ''} ${srv.mcVersion} gibt es keine Version dieses Projekts.`))));
      mount(s.body,
        h('div.row.top.gap-16', {}, h('div.addon-icon', { style: { width: '72px', height: '72px', borderRadius: '16px' } }, extImg(p.icon) ? h('img', { src: extImg(p.icon) }) : ic('puzzle')),
          h('div.grow', {}, h('h2', {}, p.title), h('p.muted.mt-8', {}, p.description), h('div.row.wrap.mt-8', {}, h('span.badge', { title: 'Downloads' }, ic('download'), num(p.downloads)), h('span.badge', { title: 'Folgen' }, ic('heart'), num(p.followers)), p.license ? h('span.badge', {}, p.license) : null, (p.categories || []).slice(0, 5).map((c) => h('span.badge.accent', {}, c)))),
          h('div.col', {}, can && versions.length ? h('button.btn.primary', { onclick: (e) => install(p.id, versions[0].id, e.currentTarget) }, ic('download'), 'Neueste installieren') : null, h('a.btn', { href: `https://modrinth.com/project/${p.slug}`, target: '_blank', rel: 'noopener' }, ic('external'), 'Modrinth'))),
        h('div.grid.c3.mt-16', { style: { alignItems: 'start' } },
          h('div.span-2.markdown', { rawHtml: md(p.body).slice(0, 60000) }),
          h('div', {}, h('div.group-title', {}, 'Passende Versionen'), h('div.card.pad-0', {}, verList))));
    } catch (e) { mount(s.body, empty('warn', 'Konnte nicht geladen werden', e.message)); }
  }

  function render() {
    if (view === 'installed') installed();
    else if (view === 'featured') featured();
    else if (view === 'discover') discover('addon');
    else discover('datapack');
  }
  render();
  // Vom Crash-Doktor aus geöffnet (…/addons/clientcheck): Prüfung direkt starten
  // (nur, wenn die Add-ons-Seite dann noch offen ist – sonst öffnete sich das Fenster z. B. auf den Einstellungen)
  if (ctx.rest === 'clientcheck' && isModServer && can) setTimeout(() => { if (el.isConnected && /\/addons\/clientcheck/.test(location.hash + location.pathname)) clientCheck(); }, 300);
  return { el, navigate: (rest) => { if (rest === 'clientcheck' && isModServer && can) clientCheck(); } };
}
