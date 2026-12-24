import { locale, t } from '../../i18n.js';
import { api } from '../../api.js';
import { S } from '../../state.js';
import { h, ic, mount, bytes, dateTime, ago, toastError, toast, menu, ask, confirm, sheet, progress, busy, debounce, empty, spinner } from '../../ui.js';
import { createEditor } from '../../editor.js';
import { go } from '../../app.js';

const TEXT = /\.(txt|properties|json|json5|ya?ml|toml|cfg|conf|ini|log|md|sh|bat|cmd|js|mcmeta|mcfunction|sk|csv|xml|html|css|lang|secret|snbt|env|list)$/i;
const ARCH = /\.(zip|tar\.gz|tgz|tar|gz|mrpack)$/i;
const IMG = /\.(png|jpe?g|gif|webp|svg)$/i;
function fileIcon(e) {
  if (e.dir) return ['folderFill', 'var(--accent)'];
  if (/\.jar$/i.test(e.name)) return ['cube', 'var(--orange)'];
  if (ARCH.test(e.name)) return ['archive', 'var(--purple)'];
  if (IMG.test(e.name)) return ['image', 'var(--pink)'];
  if (/\.(ya?ml|json|toml|properties|conf|cfg)$/i.test(e.name)) return ['fileCode', 'var(--green)'];
  if (TEXT.test(e.name)) return ['fileText', 'var(--text-2)'];
  return ['file', 'var(--text-3)'];
}
const join = (a, b) => (a ? a + '/' + b : b);
const parent = (p) => p.split('/').slice(0, -1).join('/');

export default async function filesTab(ctx) {
  const { sid } = ctx;
  const perms = ctx.server().perms || [];
  const canWrite = perms.includes('files.write');
  const el = h('div.col', { style: { flex: 1, minHeight: 0, gap: '12px' } });
  let path = '';
  let entries = [];
  const selected = new Set();
  // Suche direkt in der Liste: Treffer im Ordner sofort, Treffer aus Unterordnern kurz danach
  let query = '';
  let found = null; // Treffer aus Unterordnern (null = wird gesucht)
  let searchSeq = 0;
  let editor = null;
  let editorPath = null;

  const crumbs = h('div.breadcrumbs.grow');
  const actions = h('div.row');
  const searchInput = h('input.input', { type: 'search', placeholder: 'Dateien suchen …', style: { width: '220px', paddingLeft: '30px' }, autocomplete: 'off', spellcheck: false });
  const searchBox = h('div', { style: { position: 'relative', display: 'flex', alignItems: 'center' } }, h('span', { style: { position: 'absolute', left: '9px', color: 'var(--text-3)', display: 'flex', pointerEvents: 'none' } }, ic('search')), searchInput);
  const tableBody = h('tbody');
  const table = h('table.table', {}, h('thead', {}, h('tr', {}, h('th', { style: { width: '32px' } }, selAll()), h('th', {}, 'Name'), h('th.num.hide-mobile', {}, 'Größe'), h('th.hide-mobile', {}, 'Geändert'), h('th', { style: { width: '40px' } }))), tableBody);
  const listCard = h('div.card.pad-0', { style: { position: 'relative', flex: 1, minHeight: '300px', overflow: 'auto' } }, table);
  const listView = h('div.col', { style: { flex: 1, minHeight: 0, gap: '12px' } }, h('div.row.wrap', {}, crumbs, searchBox, actions), listCard);
  const editorView = h('div.col.hidden', { style: { flex: 1, minHeight: 0, gap: '0' } });
  el.append(listView, editorView);

  function selAll() {
    const c = h('input', { type: 'checkbox' });
    c.addEventListener('change', () => { selected.clear(); if (c.checked) shown().forEach((e) => selected.add(e.name)); renderRows(); renderActions(); });
    return h('label.check', {}, c);
  }

  // ---------- Navigation ----------
  async function open(p, { push = true } = {}) {
    p = (p || '').replace(/^\/+|\/+$/g, '');
    // Ist das Ziel eine Datei? -> Editor öffnen
    if (p) {
      const par = await api.get(`/servers/${sid}/files?path=${encodeURIComponent(parent(p))}`).catch(() => null);
      const ent = par && par.entries.find((e) => e.name === p.split('/').pop());
      if (ent && !ent.dir) { path = parent(p); await list(); return openFile(p, ent); }
    }
    if (!(await confirmLeaveEditor())) return;
    path = p;
    clearSearch(false);
    if (push) history.replaceState(null, '', `#/server/${sid}/files${path ? '/' + path : ''}`);
    closeEditor(true);
    await list();
  }
  let listed = null;
  async function list() {
    // Gleicher Ordner (nach Löschen, Umbenennen …): Liste stehen lassen, damit die Ansicht nicht nach oben springt (1.8.1)
    if (listed !== path) mount(tableBody, h('tr', {}, h('td', { colSpan: 5 }, h('div.row', { style: { padding: '20px', justifyContent: 'center' } }, spinner(), 'Lade …'))));
    listed = path;
    try {
      const r = await api.get(`/servers/${sid}/files?path=${encodeURIComponent(path)}`);
      entries = r.entries;
    } catch (e) {
      entries = [];
      toastError(e);
    }
    selected.clear();
    // Läuft eine Suche, Treffer nach Änderungen (Löschen, Umbenennen …) neu holen
    if (query) { found = null; deepSearch(query, ++searchSeq); }
    renderCrumbs(); renderRows(); renderActions();
  }
  function renderCrumbs() {
    const parts = path ? path.split('/') : [];
    mount(crumbs, h('button', { onclick: () => open(''), title: ctx.server().name }, ic('home'), h('span.ellipsis', {}, ctx.server().name)),
      parts.map((p, i) => [h('span.sep', {}, '›'), h('button', { onclick: () => open(parts.slice(0, i + 1).join('/')) }, p)]));
  }
  // Was gerade angezeigt wird: der Ordner – oder bei einer Suche die Treffer
  function shown() {
    if (!query) return entries;
    const q = query.toLowerCase();
    const here = entries.filter((e) => e.name.toLowerCase().includes(q));
    const deeper = (found || []).filter((r) => r.path.includes('/')).map((r) => ({ name: r.path, dir: r.dir, size: r.size, mtime: r.mtime, sub: parent(r.path) }));
    return [...here, ...deeper];
  }
  function renderRows() {
    const list = shown();
    if (query && !list.length) return mount(tableBody, h('tr', {}, h('td', { colSpan: 5 }, found === null ? h('div.row', { style: { padding: '20px', justifyContent: 'center' } }, spinner(), 'Suche in Unterordnern …') : empty('search', 'Nichts gefunden', `Kein Datei- oder Ordnername enthält „${query}".`))));
    if (!list.length) return mount(tableBody, h('tr', {}, h('td', { colSpan: 5 }, empty('folder', 'Ordner ist leer', canWrite ? 'Dateien hierher ziehen oder „Hochladen" verwenden.' : ''))));
    const rows = [];
    if (path && !query) rows.push(h('tr.file-row', { ondblclick: () => open(parent(path)) }, h('td'), h('td', { colSpan: 4 }, h('span.file-name.row', { onclick: () => open(parent(path)) }, h('span.file-icon', { style: { color: 'var(--text-3)' } }, ic('chevronLeft')), '..'))));
    for (const e of list) {
      const [ico, col] = fileIcon({ ...e, name: e.name.split('/').pop() });
      const cb = h('input', { type: 'checkbox', checked: selected.has(e.name) });
      cb.addEventListener('change', () => { cb.checked ? selected.add(e.name) : selected.delete(e.name); tr.classList.toggle('sel', cb.checked); renderActions(); });
      const tr = h('tr.file-row' + (selected.has(e.name) ? '.sel' : ''), { oncontextmenu: (ev) => rowMenu(ev, e), ondblclick: () => activate(e) },
        h('td', {}, h('label.check', { onclick: (ev) => ev.stopPropagation() }, cb)),
        h('td', {}, h('span.row', {}, h('span.file-icon', { style: { color: col } }, ic(ico)), h('span.file-name.ellipsis', { onclick: () => activate(e) }, e.sub ? e.name.split('/').pop() : e.name), e.sub ? h('span.tiny.muted.ellipsis', { title: e.name }, 'in ' + e.sub) : null)),
        h('td.num.muted.small.hide-mobile', {}, e.dir ? '–' : bytes(e.size)),
        h('td.muted.small.hide-mobile', { title: dateTime(e.mtime) }, ago(e.mtime)),
        h('td', {}, h('button.icon-btn', { onclick: (ev) => rowMenu(ev, e) }, ic('more'))));
      rows.push(tr);
    }
    if (query && found === null) rows.push(h('tr', {}, h('td'), h('td', { colSpan: 4 }, h('div.row.small.muted', { style: { padding: '6px 0' } }, spinner(), 'Suche in Unterordnern …'))));
    if (query && found && found.truncated) rows.push(h('tr', {}, h('td'), h('td.small.muted', { colSpan: 4 }, 'Sehr viele Treffer – bitte genauer suchen.')));
    mount(tableBody, rows);
  }
  function runSearch() {
    const q = searchInput.value.trim();
    if (q === query) return;
    query = q;
    selected.clear();
    found = q ? null : [];
    renderRows(); renderActions();
    if (!q) return;
    const my = ++searchSeq;
    deepSearch(q, my);
  }
  const deepSearch = debounce(async (q, my) => {
    const r = await api.get(`/servers/${sid}/files/search?path=${encodeURIComponent(path)}&q=${encodeURIComponent(q)}`).catch(() => ({ results: [] }));
    if (my !== searchSeq) return;
    found = r.results || [];
    found.truncated = !!r.truncated;
    renderRows();
  }, 250);
  function clearSearch(render = true) {
    searchSeq++;
    searchInput.value = '';
    query = '';
    found = [];
    if (render) { selected.clear(); renderRows(); renderActions(); }
  }
  searchInput.addEventListener('input', runSearch);
  searchInput.addEventListener('keydown', (e) => { if (e.key === 'Escape') { clearSearch(); searchInput.blur(); } });
  function renderActions() {
    const n = selected.size;
    mount(actions,
      n ? h('span.small.muted', {}, `${n} ausgewählt`) : null,
      n ? h('button.btn.sm', { title: 'Auswahl als ZIP herunterladen', onclick: (e) => downloadZip([...selected], e.currentTarget) }, ic('download'), 'Herunterladen') : null,
      n && canWrite ? h('button.btn.sm.tinted.red', { onclick: () => del([...selected]) }, ic('trash'), 'Löschen') : null,
      canWrite ? h('button.btn.sm', { onclick: (e) => menu(e.currentTarget, [
        { label: 'Neue Datei', icon: 'file', onClick: newFile }, { label: 'Neuer Ordner', icon: 'folder', onClick: newFolder },
      ]) }, ic('plus'), 'Neu') : null,
      canWrite ? h('button.btn.sm', { onclick: pickUpload }, ic('upload'), 'Hochladen') : null,
      h('button.btn.sm.icon', { title: 'Neu laden', onclick: list }, ic('refresh')));
  }

  function activate(e) {
    const p = join(path, e.name);
    if (e.dir) return open(p);
    if (TEXT.test(e.name) || e.size < 512 * 1024 && !/\.(jar|zip|gz|png|jpg|dat|mca|nbt|db|lock|exe|so|dll)$/i.test(e.name)) return openFile(p, e);
    if (IMG.test(e.name)) return previewImage(p);
    if (ARCH.test(e.name) && canWrite) return extract(p);
    download(p);
  }
  const fetchLink = (href) => { const a = h('a', { href }); document.body.append(a); a.click(); a.remove(); };
  const download = (p) => fetchLink(`/api/servers/${sid}/files/download?path=${encodeURIComponent(p)}`);
  // Mehrere Einträge als ein ZIP. Ist der ganze Ordner markiert, wird einfach der Ordner gepackt.
  async function downloadZip(names, btn) {
    if (!names.length) return;
    if (names.length === 1) { const e = shown().find((x) => x.name === names[0]); if (e && !e.dir) return download(join(path, e.name)); }
    if (!query && names.length === entries.length) return download(path);
    const run = async () => {
      try {
        const r = await api.post(`/servers/${sid}/files/zip-ticket`, { dir: path, paths: names.map((x) => join(path, x)) });
        fetchLink(`/api/servers/${sid}/files/zip?ticket=${encodeURIComponent(r.ticket)}`);
        toast('Download startet', `${names.length} Elemente werden als ZIP gepackt`, 'info', 2500);
      } catch (e) { toastError(e); }
    };
    return btn ? busy(btn, run) : run();
  }

  function rowMenu(ev, e) {
    ev.preventDefault(); ev.stopPropagation();
    const p = join(path, e.name);
    // Rechtsklick auf einen von mehreren markierten Einträgen: Aktionen für die ganze Auswahl
    if (selected.size > 1 && selected.has(e.name)) {
      const names = [...selected];
      return menu(ev, [
        { label: `${names.length} Elemente als ZIP herunterladen`, icon: 'download', onClick: () => downloadZip(names) },
        '-',
        canWrite ? { label: `${names.length} Elemente in den Papierkorb`, icon: 'trash', danger: true, onClick: () => del(names) } : null,
      ]);
    }
    menu(ev, [
      { label: e.dir ? 'Öffnen' : 'Bearbeiten', icon: e.dir ? 'folder' : 'edit', onClick: () => (e.dir ? open(p) : openFile(p, e)) },
      { label: e.dir ? 'Als ZIP herunterladen' : 'Herunterladen', icon: 'download', onClick: () => download(p) },
      ARCH.test(e.name) && canWrite ? { label: 'Hier entpacken', icon: 'archive', onClick: () => extract(p) } : null,
      '-',
      canWrite ? { label: 'Umbenennen / Verschieben …', icon: 'edit', onClick: () => rename(e) } : null,
      canWrite ? { label: 'Duplizieren', icon: 'copy', onClick: () => api.post(`/servers/${sid}/files/copy`, { from: p, to: p }).then(list).catch(toastError) } : null,
      '-',
      canWrite ? { label: 'In den Papierkorb', icon: 'trash', danger: true, onClick: () => del([e.name]) } : null,
    ]);
  }

  // ---------- Aktionen ----------
  async function newFile() {
    const n = await ask('Neue Datei', { placeholder: 'z. B. config.yml', label: 'Dateiname' });
    if (!n) return;
    try { await api.post(`/servers/${sid}/files/create`, { path: join(path, n) }); await list(); openFile(join(path, n), { name: n, size: 0 }); } catch (e) { toastError(e); }
  }
  async function newFolder() {
    const n = await ask('Neuer Ordner', { placeholder: 'Ordnername', label: 'Name' });
    if (!n) return;
    try { await api.post(`/servers/${sid}/files/mkdir`, { path: join(path, n) }); list(); } catch (e) { toastError(e); }
  }
  async function rename(e) {
    const n = await ask('Umbenennen', { value: join(path, e.name), label: 'Neuer Pfad (für Verschieben einfach Ordner ändern)' });
    if (!n || n === join(path, e.name)) return;
    try { await api.post(`/servers/${sid}/files/rename`, { from: join(path, e.name), to: n }); list(); } catch (err) { toastError(err); }
  }
  async function del(names) {
    const ok = await confirm({ title: names.length > 1 ? `${names.length} Elemente löschen?` : `„${names[0]}" löschen?`, text: 'Gelöschte Dateien landen im <b>Papierkorb</b> und können wiederhergestellt werden.', ok: 'In den Papierkorb', danger: true, icon: 'trash' });
    if (!ok) return;
    try { await api.post(`/servers/${sid}/files/delete`, { paths: names.map((n) => join(path, n)) }); toast('Im Papierkorb', `${names.length} Element(e)`, 'success', 2500); list(); } catch (e) { toastError(e); }
  }
  async function extract(p) {
    const max = ctx.server().extractMaxGB || 10;
    const ok = await confirm({ title: 'Archiv entpacken?', text: `<b>${p.split('/').pop()}</b> wird in den aktuellen Ordner entpackt. Vorhandene Dateien werden überschrieben.<br><br>Erlaubt bis ${max} GB entpackt (Einstellungen → Dateien).`, ok: 'Entpacken', icon: 'archive' });
    if (!ok) return;
    // Läuft im Hintergrund – Fortschritt in der Leiste oben, am Ende kommt das Ereignis „extract"
    try { await api.post(`/servers/${sid}/files/extract`, { path: p, dest: path }); toast('Entpacken läuft', 'Den Fortschritt siehst du oben in der Leiste.', 'info', 3000); } catch (e) { toastError(e); }
  }
  const offExtract = S.on('serverEvent', ({ sid: id, e }) => {
    if (id !== sid || e.type !== 'extract') return;
    if (e.ok) toast('Entpackt', `${e.file} · ${e.files} Datei(en), ${bytes(e.size)}`, 'success', 4000);
    else toast('Entpacken fehlgeschlagen', e.error || e.file, 'error', 9000);
    if (!editor) list();
  });
  function previewImage(p) {
    sheet({ title: p.split('/').pop(), size: 'wide', body: h('div.center', {}, h('img', { src: `/api/servers/${sid}/files/download?inline=1&path=${encodeURIComponent(p)}`, style: { maxWidth: '100%', maxHeight: '60vh', imageRendering: 'pixelated', borderRadius: '8px' } })) });
  }

  // ---------- Upload (Knopf + Drag & Drop) ----------
  function pickUpload() {
    const inp = h('input', { type: 'file', multiple: true, style: { display: 'none' } });
    inp.onchange = () => upload([...inp.files].map((f) => ({ file: f, rel: f.name })));
    document.body.append(inp);
    inp.click();
    setTimeout(() => inp.remove(), 60000);
  }
  async function upload(items) {
    if (!items.length) return;
    const bar = progress(0);
    const label = h('div.small.muted');
    const s = sheet({ title: 'Hochladen', subtitle: `${items.length} Datei(en)`, icon: 'upload', dismissable: false, body: h('div.col.gap-8', {}, label, bar), foot: null });
    const total = items.reduce((a, b) => a + b.file.size, 0) || 1;
    let done = 0;
    try {
      for (const it of items) {
        label.textContent = `${it.rel} (${bytes(it.file.size)})`;
        // In Stücken (32 MB): geht auch über Cloudflare, das nur ~100 MB pro Anfrage durchlässt
        const target = encodeURIComponent(join(path, it.rel));
        await api.uploadChunked((offset, size, id) => `/servers/${sid}/files/upload-chunk?path=${target}&id=${id}&offset=${offset}&total=${size}`, it.file, (p, l) => bar.set(((done + l) / total) * 100));
        done += it.file.size;
      }
      toast('Hochgeladen', `${items.length} Datei(en)`, 'success', 2500);
    } catch (e) { toastError(e); }
    s.close();
    list();
  }
  if (canWrite) {
    let overlay = null, depth = 0;
    listCard.addEventListener('dragenter', (e) => { e.preventDefault(); if (depth++ === 0) { overlay = h('div.dropzone-overlay', {}, 'Zum Hochladen loslassen'); listCard.append(overlay); } });
    listCard.addEventListener('dragleave', () => { if (--depth === 0 && overlay) { overlay.remove(); overlay = null; } });
    listCard.addEventListener('dragover', (e) => e.preventDefault());
    listCard.addEventListener('drop', async (e) => {
      e.preventDefault(); depth = 0; overlay && overlay.remove(); overlay = null;
      const items = [];
      const walk = (entry, prefix) => new Promise((res) => {
        if (entry.isFile) entry.file((f) => { items.push({ file: f, rel: prefix + f.name }); res(); }, res);
        else if (entry.isDirectory) {
          const r = entry.createReader();
          const all = [];
          const read = () => r.readEntries(async (ents) => { if (!ents.length) { for (const x of all) await walk(x, prefix + entry.name + '/'); res(); } else { all.push(...ents); read(); } }, res);
          read();
        } else res();
      });
      const dt = [...e.dataTransfer.items].map((i) => i.webkitGetAsEntry && i.webkitGetAsEntry()).filter(Boolean);
      if (dt.length) for (const en of dt) await walk(en, '');
      else for (const f of e.dataTransfer.files) items.push({ file: f, rel: f.name });
      upload(items);
    });
  }

  // ---------- Editor ----------
  async function openFile(p, meta = {}) {
    if (!(await confirmLeaveEditor())) return;
    let data;
    try { data = await api.get(`/servers/${sid}/files/read?path=${encodeURIComponent(p)}`); }
    catch (e) {
      if (e.status === 415 || e.status === 413) {
        const ok = await confirm({ title: 'Kann nicht im Editor geöffnet werden', text: esc2(e.message), ok: 'Herunterladen', icon: 'file' });
        if (ok) download(p);
        return;
      }
      return toastError(e);
    }
    editorPath = p;
    let mtime = data.mtime;
    const dirty = h('span.nav-server-dot.hidden', { style: { background: 'var(--orange)', margin: 0 }, title: 'Ungespeicherte Änderungen' });
    const saveBtn = h('button.btn.sm.primary', { disabled: !canWrite, onclick: () => save() }, ic('check'), 'Speichern');
    const info = h('span.tiny.muted');
    editor = createEditor({ value: data.content, name: p, readOnly: !canWrite, onSave: () => save(), onChange: (d) => { dirty.classList.toggle('hidden', !d); } });
    async function save(force = false) {
      if (!canWrite) return;
      const err = editor.validate();
      if (err && !force) {
        const ok = await confirm({ title: 'Mögliches Problem gefunden', text: t(err) + '<br><br>' + t('Trotzdem speichern?'), ok: 'Trotzdem speichern', danger: true });
        if (!ok) return;
      }
      await busy(saveBtn, async () => {
        try {
          const r = await api.put(`/servers/${sid}/files/write?path=${encodeURIComponent(p)}${force ? '&force=1' : ''}`, { content: editor.value, mtime: force ? undefined : mtime });
          mtime = r.mtime;
          editor.markSaved();
          info.textContent = t('Gespeichert') + ' ' + new Date().toLocaleTimeString(locale());
          toast('Gespeichert', p.split('/').pop() + (ctx.server().state === 'online' ? ' – ggf. Neustart/Reload nötig' : ''), 'success', 2200);
        } catch (e) {
          if (e.status === 409) {
            const ok = await confirm({ title: 'Datei wurde geändert', text: 'Jemand (oder der Server) hat die Datei inzwischen verändert. Deine Version trotzdem speichern? Die andere Version bleibt im Versionsverlauf erhalten.', ok: 'Überschreiben', danger: true });
            if (ok) return save(true);
          } else toastError(e);
        }
      });
    }
    mount(editorView,
      h('div.row', { style: { padding: '10px 14px', background: 'var(--card)', borderRadius: 'var(--radius-lg) var(--radius-lg) 0 0', borderBottom: '0.5px solid var(--sep)', flexWrap: 'wrap' } },
        h('button.btn.sm.plain', { onclick: () => closeEditor() }, ic('chevronLeft'), 'Zurück'),
        h('span.file-icon', { style: { color: fileIcon({ name: p })[1] } }, ic(fileIcon({ name: p })[0])),
        h('b.ellipsis', {}, p), dirty, h('span.badge', {}, editor.lang.toUpperCase()), !canWrite ? h('span.badge.orange', {}, 'Nur lesen') : null,
        h('span.spacer'), info,
        h('button.btn.sm.plain', { title: 'Suchen & Ersetzen (Strg+F)', onclick: () => editor.textarea.dispatchEvent(new KeyboardEvent('keydown', { key: 'f', ctrlKey: true })) }, ic('search')),
        h('button.btn.sm.plain', { title: 'Versionsverlauf', onclick: () => versions(p) }, ic('history'), 'Versionen'),
        h('button.btn.sm.plain', { title: 'Herunterladen', onclick: () => download(p) }, ic('download')),
        saveBtn),
      h('div.card.pad-0', { style: { flex: 1, minHeight: '300px', display: 'flex', flexDirection: 'column', borderRadius: '0 0 var(--radius-lg) var(--radius-lg)' } }, editor.el),
      h('div.tiny.faint', { style: { padding: '6px 4px' } }, 'Strg+S speichern · Strg+F suchen · Tab/Shift+Tab einrücken · jede gespeicherte Version bleibt 15× im Verlauf'));
    listView.classList.add('hidden');
    editorView.classList.remove('hidden');
    history.replaceState(null, '', `#/server/${sid}/files/${p}`);
    setTimeout(() => editor.focus(), 50);
  }
  async function versions(p) {
    const list = await api.get(`/servers/${sid}/files/history?path=${encodeURIComponent(p)}`).catch(() => []);
    const view = h('pre.console-out', { style: { background: 'var(--card-2)', color: 'var(--text)', borderRadius: '8px', height: '45vh', margin: 0 } }, list.length ? 'Version links wählen' : '');
    let chosen = null;
    sheet({
      title: 'Versionsverlauf', subtitle: 'Vor jedem Speichern wird die vorherige Fassung aufgehoben', size: 'xwide', icon: 'history',
      body: list.length ? h('div.row.top.gap-12', {}, h('div.card.flat.pad-0', { style: { width: '220px', flexShrink: 0, maxHeight: '45vh', overflowY: 'auto' } }, list.map((v) => h('div.list-item.clickable', {
        onclick: async (e) => { [...e.currentTarget.parentNode.children].forEach((c) => (c.style.background = '')); e.currentTarget.style.background = 'rgba(var(--accent-rgb),.12)'; chosen = v; const r = await api.get(`/servers/${sid}/files/history?path=${encodeURIComponent(p)}&version=${v.id}`); view.textContent = r.content; view.dataset.content = r.content; },
      }, ic('clock'), h('div', {}, h('div.li-title', {}, dateTime(v.t)), h('div.li-sub', {}, ago(v.t)))))), h('div.grow', {}, view)) : empty('history', 'Noch keine älteren Versionen', 'Sobald du die Datei speicherst, wird der vorherige Stand hier aufgehoben.'),
      foot: (a) => [h('button.btn', { onclick: () => a.close() }, 'Schließen'), canWrite && list.length ? h('button.btn.primary', { onclick: () => { if (!chosen) return; editor.value = view.dataset.content; editor.textarea.dispatchEvent(new Event('input')); a.close(); toast('Version geladen', 'Zum Übernehmen jetzt speichern', 'info'); } }, 'In Editor laden') : null],
    });
  }
  async function confirmLeaveEditor() {
    if (!editor || !editor.isDirty()) return true;
    return confirm({ title: 'Ungespeicherte Änderungen', text: 'Deine Änderungen gehen verloren, wenn du die Datei schließt.', ok: 'Verwerfen', danger: true });
  }
  async function closeEditor(silent = false) {
    if (!silent && !(await confirmLeaveEditor())) return;
    editor = null; editorPath = null;
    editorView.classList.add('hidden');
    listView.classList.remove('hidden');
    if (!silent) { history.replaceState(null, '', `#/server/${sid}/files${path ? '/' + path : ''}`); list(); }
  }
  const esc2 = (s) => String(s).replace(/</g, '&lt;');
  const beforeUnload = (e) => { if (editor && editor.isDirty()) { e.preventDefault(); e.returnValue = ''; } };
  window.addEventListener('beforeunload', beforeUnload);

  await open(ctx.rest || '', { push: false });
  return {
    el, fill: true,
    navigate: (rest) => open(rest || ''),
    cleanup: () => { window.removeEventListener('beforeunload', beforeUnload); offExtract(); },
  };
}
