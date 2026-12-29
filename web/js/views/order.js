// Server ordnen (1.9.0): eigene Gruppen und Reihenfolge für Seitenleiste und Übersicht.
// Jeder Benutzer hat seine eigene Anordnung (prefs.srvLayout, Aufbau siehe state.js) – andere merken davon nichts.
import { api } from '../api.js';
import { S } from '../state.js';
import { h, ic, mount, sheet, menu, ask, segmented, toast, toastError, busy, t } from '../ui.js';
import { serverIcon } from './common.js';

// Namen vom Benutzer nie übersetzen (h() übersetzt nur Text, keine fertigen Textknoten)
const raw = (s) => document.createTextNode(s);
const groupName = (g) => raw(g.id ? g.name : t('Weitere Server'));

// Nach dem Neuzeichnen dort weitermachen, wo man war (Tastatur) – nur wenn der Fokus dabei verloren ging
function refocus(sel) {
  setTimeout(() => {
    const el = document.activeElement === document.body || !document.activeElement ? document.querySelector(sel) : null;
    if (el) el.focus({ preventScroll: true });
  }, 120);
}

// Überschrift zum Auf- und Zuklappen (Seitenleiste und Übersicht)
export function groupHead(g, cls) {
  const on = g.servers.filter((s) => s.state === 'online').length;
  return h('button.group-head.' + cls + (g.closed ? '.closed' : ''), { type: 'button', 'aria-expanded': String(!g.closed), dataset: { gid: g.id }, onclick: () => { S.toggleGroup(g.id); refocus(`.group-head.${cls}[data-gid="${g.id}"]`); } },
    ic('chevronDown'), h('span.ellipsis', {}, groupName(g)), h('span.group-count', { title: 'Online / gesamt' }, `${on}/${g.servers.length}`));
}

export function openOrder() {
  let sort = S.layout.sort;
  let groups = S.serverGroups({ all: true }).map((g) => ({ id: g.id, name: g.name, servers: g.servers.map((s) => s.id) }));
  const current = () => ({ sort, groups: groups.filter((g) => g.id).map((g) => ({ id: g.id, name: g.name, servers: g.servers })), rest: groups.find((g) => !g.id).servers });
  const listEl = h('div.order-list');

  // Automatik/Name: Reihenfolge in den Gruppen neu berechnen
  const resort = () => { if (sort !== 'own') groups = S.serverGroups({ all: true, layout: current() }).map((g) => ({ id: g.id, name: g.name, servers: g.servers.map((s) => s.id) })); };
  const seg = segmented([{ value: 'auto', label: 'Status' }, { value: 'name', label: 'Name' }, { value: 'own', label: 'Eigene' }], sort, (v) => { sort = v; hint(); resort(); draw(); });
  const hintEl = h('p.small.muted');
  const hint = () => mount(hintEl, { auto: 'Laufende Server stehen oben, danach nach Name.', name: 'Immer alphabetisch, egal ob ein Server läuft.', own: 'Deine Reihenfolge: Server am Griff verschieben.' }[sort]);

  // Server an eine Stelle setzen. Wer innerhalb einer Gruppe verschiebt, will die eigene Reihenfolge.
  function place(id, gid, index) {
    const from = groups.find((g) => g.servers.includes(id));
    const to = groups.find((g) => g.id === gid);
    if (!from || !to) return;
    const old = from.servers.indexOf(id);
    from.servers.splice(old, 1);
    if (from === to && old === index) { from.servers.splice(old, 0, id); return draw(); }
    to.servers.splice(Math.max(0, Math.min(index, to.servers.length)), 0, id);
    if (from === to && sort !== 'own') { sort = 'own'; seg.set('own'); hint(); }
    resort();
    draw();
    refocus(`.order-row[data-id="${id}"] .icon-btn`);
  }
  function moveGroup(g, d) {
    const i = groups.indexOf(g);
    const j = i + d;
    if (j < 0 || j > groups.length - 2) return; // „Weitere Server“ bleibt unten
    groups.splice(i, 1);
    groups.splice(j, 0, g);
    draw();
    refocus(`.order-group[data-id="${g.id}"] .icon-btn`);
  }
  const newId = () => 'g' + Date.now().toString(36) + Math.floor(Math.random() * 1296).toString(36);
  async function addGroup(serverId) {
    const name = await ask('Neue Gruppe', { label: 'Name der Gruppe', placeholder: 'z. B. Freunde', ok: 'Erstellen' });
    if (!name || !String(name).trim()) return;
    const g = { id: newId(), name: String(name).trim().slice(0, 40), servers: [] };
    groups.splice(groups.length - 1, 0, g);
    if (serverId) place(serverId, g.id, 0); else draw();
  }
  async function rename(g) {
    const name = await ask('Gruppe umbenennen', { label: 'Name der Gruppe', value: g.name, ok: 'Umbenennen' });
    if (!name || !String(name).trim()) return;
    g.name = String(name).trim().slice(0, 40);
    draw();
  }
  function removeGroup(g) {
    groups.at(-1).servers.push(...g.servers);
    groups.splice(groups.indexOf(g), 1);
    resort();
    draw();
  }

  // Ziehen mit Maus und Finger (Pointer-Ereignisse; der Griff scrollt am Handy nicht mit)
  function drag(e, row) {
    if (e.button) return;
    e.preventDefault();
    const box = listEl.closest('.sheet-body');
    const startY = e.clientY;
    let y = startY, moved = false, raf = 0;
    const grab = row.getBoundingClientRect().top - startY;
    const gap = h('div.order-gap', { style: { height: row.offsetHeight + 'px' } });
    const step = () => {
      raf = requestAnimationFrame(step);
      if (!moved) return;
      const b = box.getBoundingClientRect();
      // Am Rand der Liste mitscrollen
      if (y < b.top + 40) box.scrollTop -= 8; else if (y > b.bottom - 40) box.scrollTop += 8;
      row.style.top = y + grab + 'px';
      const items = [...listEl.querySelectorAll('.order-group, .order-row')].filter((x) => x !== row);
      let after = null;
      for (const x of items) { const r = x.getBoundingClientRect(); if (y > r.top + r.height / 2) after = x; }
      if (!after) after = items[0]; // nie vor die erste Überschrift
      if (after && after.nextSibling !== gap) after.after(gap);
    };
    const move = (ev) => {
      if (ev.pointerId !== e.pointerId) return;
      y = ev.clientY;
      if (moved || Math.abs(y - startY) < 4) return;
      moved = true;
      const r = row.getBoundingClientRect();
      Object.assign(row.style, { width: r.width + 'px', left: r.left + 'px', top: r.top + 'px' });
      row.after(gap);
      row.classList.add('dragging');
      document.body.append(row); // außerhalb des Fensters, damit nichts abgeschnitten wird
    };
    const end = (ev) => {
      if (ev.pointerId !== e.pointerId) return;
      cancelAnimationFrame(raf);
      removeEventListener('pointermove', move);
      removeEventListener('pointerup', end);
      removeEventListener('pointercancel', end);
      if (!moved) return;
      row.remove();
      if (ev.type === 'pointercancel' || !gap.isConnected) return draw();
      let gid = '', index = 0;
      for (const x of listEl.children) {
        if (x === gap) break;
        if (x.classList.contains('order-group')) { gid = x.dataset.id; index = 0; } else if (x.classList.contains('order-row')) index++;
      }
      place(row.dataset.id, gid, index);
    };
    addEventListener('pointermove', move);
    addEventListener('pointerup', end);
    addEventListener('pointercancel', end);
    raf = requestAnimationFrame(step);
  }

  function draw() {
    const own = groups.length > 1;
    mount(listEl, groups.map((g, gi) => [
      h('div.order-group', { dataset: { id: g.id }, class: own ? '' : 'hidden' },
        h('b.ellipsis.grow', {}, groupName(g)),
        g.id ? h('button.icon-btn', { title: 'Gruppe bearbeiten', onclick: (e) => menu(e.currentTarget, [
          { label: 'Umbenennen', icon: 'edit', onClick: () => rename(g) },
          gi > 0 ? { label: 'Nach oben', icon: 'arrowUp', onClick: () => moveGroup(g, -1) } : null,
          gi < groups.length - 2 ? { label: 'Nach unten', icon: 'arrowDown', onClick: () => moveGroup(g, 1) } : null,
          '-',
          { label: 'Gruppe auflösen', icon: 'x', onClick: () => removeGroup(g) },
        ]) }, ic('more')) : null),
      g.servers.map((id, i) => {
        const s = S.servers.get(id);
        if (!s) return null;
        const row = h('div.order-row', { dataset: { id } },
          h('span.order-grip', { title: 'Ziehen zum Verschieben', onpointerdown: (e) => drag(e, row) }, ic('list')),
          serverIcon(s), h('span.ellipsis.grow', {}, raw(s.name)),
          h('button.icon-btn', { title: 'Verschieben', onclick: (e) => menu(e.currentTarget, [
            i > 0 ? { label: 'Nach oben', icon: 'arrowUp', onClick: () => place(id, g.id, i - 1) } : null,
            i < g.servers.length - 1 ? { label: 'Nach unten', icon: 'arrowDown', onClick: () => place(id, g.id, i + 1) } : null,
            own ? { header: true, label: 'In Gruppe' } : null,
            ...groups.filter((x) => x !== g).map((x) => ({ label: groupName(x), icon: 'folder', onClick: () => place(id, x.id, x.servers.length) })),
            { label: 'Neue Gruppe', icon: 'plus', onClick: () => addGroup(id) },
          ]) }, ic('more')));
        return row;
      }),
      own && !g.servers.length ? h('div.order-empty.small.faint', {}, 'Leer – Server hierher ziehen') : null,
    ]));
  }

  const save = async (btn, close) => busy(btn, async () => {
    try {
      const r = await api.patch('/auth/me', { prefs: { srvLayout: current() } });
      S.me = r.user;
      S.emit('layout');
      close();
      toast('Gespeichert', 'Die Anordnung gilt nur für dein Konto.', 'success', 3000);
    } catch (e) { toastError(e); }
  });

  hint();
  draw();
  const first = JSON.stringify(current());
  sheet({
    dirty: () => JSON.stringify(current()) !== first,
    title: 'Server ordnen', subtitle: 'Gruppen und Reihenfolge in Seitenleiste und Übersicht', icon: 'list',
    body: h('div.col.gap-12', {}, h('div.row.wrap', {}, h('span.small.muted', {}, 'Sortieren nach'), seg, h('span.spacer'), h('button.btn.sm', { onclick: () => addGroup() }, ic('plus'), 'Neue Gruppe')), hintEl, listEl),
    foot: (a) => [h('button.btn', { onclick: () => a.tryClose() }, 'Abbrechen'), h('button.btn.primary', { onclick: (e) => save(e.currentTarget, a.close) }, 'Speichern')],
  });
}
