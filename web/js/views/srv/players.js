import { api } from '../../api.js';
import { S } from '../../state.js';
import { h, ic, mount, segmented, toastError, toast, menu, ask, confirm, duration, ago, dateTime, playerHead, empty, toggle, sheet, busy, timeStr, extImg, t } from '../../ui.js';

export default async function playersTab(ctx) {
  const { sid } = ctx;
  const can = (ctx.server().perms || []).includes('players');
  const el = h('div.col.gap-16');
  let data = null;
  let view = 'online';
  const list = h('div.card.pad-0');
  const addBox = h('div.row');
  const wlToggle = h('div.row');
  const chatBox = h('div.col', { style: { maxHeight: '380px', overflowY: 'auto' } });
  const seg = segmented([{ value: 'online', label: 'Online' }, { value: 'known', label: 'Alle Spieler' }, { value: 'ops', label: 'Operatoren' }, { value: 'whitelist', label: 'Whitelist' }, { value: 'banned', label: 'Gebannt' }], view, (v) => { view = v; render(); });

  async function load() {
    data = await api.get(`/servers/${sid}/players`).catch((e) => { toastError(e); return null; });
    render();
  }
  async function act(action, name, extra = {}) {
    try {
      await api.post(`/servers/${sid}/players/action`, { action, name, ...extra });
      toast('Erledigt', `${name}: ${t(LABEL[action] || action)}`, 'success', 2500);
      setTimeout(load, 800);
    } catch (e) { toastError(e); }
  }
  const LABEL = { kick: 'gekickt', ban: 'gebannt', pardon: 'entbannt', op: 'ist jetzt Operator', deop: 'kein Operator mehr', 'whitelist-add': 'zur Whitelist hinzugefügt', 'whitelist-remove': 'von der Whitelist entfernt', message: 'Nachricht gesendet', gamemode: 'Spielmodus geändert', kill: 'getötet' };

  function playerMenu(anchor, name) {
    const isOp = data.ops.some((o) => o.name.toLowerCase() === name.toLowerCase());
    const isWl = data.whitelist.some((o) => o.name.toLowerCase() === name.toLowerCase());
    const isBan = data.banned.some((o) => o.name.toLowerCase() === name.toLowerCase());
    const online = data.online.some((o) => o.name === name);
    menu(anchor, [
      { label: 'Profil', icon: 'user', onClick: () => profile(name) },
      '-',
      online ? { label: 'Nachricht senden …', icon: 'message', onClick: async () => { const m = await ask(`Nachricht an ${name}`, { placeholder: 'Hallo!' }); if (m) act('message', name, { reason: m }); } } : null,
      online ? { label: 'Spielmodus', header: true } : null,
      ...(online ? [['survival', 'Überleben'], ['creative', 'Kreativ'], ['spectator', 'Zuschauer'], ['adventure', 'Abenteuer']].map(([m, l]) => ({ label: l, icon: 'gamepad', onClick: () => act('gamemode', name, { value: m }) })) : []),
      '-',
      isOp ? { label: 'Operator entziehen', icon: 'crown', onClick: () => act('deop', name) } : { label: 'Zum Operator machen', icon: 'crown', onClick: () => act('op', name) },
      isWl ? { label: 'Von Whitelist entfernen', icon: 'shield', onClick: () => act('whitelist-remove', name) } : { label: 'Zur Whitelist hinzufügen', icon: 'shield', onClick: () => act('whitelist-add', name) },
      '-',
      online ? { label: 'Kicken …', icon: 'door', danger: true, onClick: async () => { const r = await ask(`${name} kicken`, { placeholder: 'Grund (optional)', required: false, ok: 'Kicken' }); if (r !== null) act('kick', name, { reason: r }); } } : null,
      isBan ? { label: 'Bann aufheben', icon: 'unlock', onClick: () => act('pardon', name) } : { label: 'Bannen …', icon: 'ban', danger: true, onClick: async () => { const r = await ask(`${name} bannen`, { placeholder: 'Grund (optional)', required: false, ok: 'Bannen' }); if (r !== null) act('ban', name, { reason: r }); } },
    ]);
  }

  function row(name, sub, badges = []) {
    return h('div.list-item.clickable', { onclick: () => profile(name) },
      playerHead(name), h('div.grow', { style: { minWidth: 0 } }, h('div.li-title.row', {}, name, ...badges), h('div.li-sub', {}, sub)),
      can ? h('button.icon-btn', { onclick: (e) => { e.stopPropagation(); playerMenu(e.currentTarget, name); } }, ic('more')) : null);
  }

  function render() {
    if (!data) return mount(list, h('div.empty', {}, 'Lade …'));
    const opSet = new Set(data.ops.map((o) => o.name.toLowerCase()));
    const badges = (n) => [opSet.has(n.toLowerCase()) ? h('span.badge.yellow', {}, ic('crown'), 'OP') : null, data.banned.some((b) => b.name.toLowerCase() === n.toLowerCase()) ? h('span.badge.red', {}, 'Gebannt') : null];
    let items = [];
    mount(addBox); mount(wlToggle);
    if (view === 'online') {
      items = data.online.map((p) => row(p.name, `online seit ${duration(Date.now() - p.since, true)}`, badges(p.name)));
      if (!items.length) items = [empty('users', 'Niemand online', ctx.server().state === 'online' ? 'Sobald jemand beitritt, erscheint er hier – live.' : 'Der Server ist offline.')];
    } else if (view === 'known') {
      items = data.known.map((p) => row(p.name, `${p.online ? '🟢 online · ' : 'zuletzt ' + ago(p.last) + ' · '}Spielzeit ${duration(p.playtime || 0, true)} · ${p.sessions || 0} Sitzungen`, badges(p.name)));
      if (!items.length) items = [empty('users', 'Noch keine Spieler', 'Spieler werden automatisch erfasst, sobald sie beitreten.')];
    } else {
      const src = { ops: data.ops, whitelist: data.whitelist, banned: data.banned }[view];
      items = src.map((p) => row(p.name, view === 'ops' ? `Stufe ${p.level || 4}` : view === 'banned' ? `${p.reason || 'Kein Grund'} · von ${p.source || '?'}` : p.uuid || '', badges(p.name)));
      if (!items.length) items = [empty(view === 'banned' ? 'ban' : view === 'ops' ? 'crown' : 'shield', 'Liste ist leer', '')];
      if (can) {
        const input = h('input.input', { placeholder: 'Spielername', style: { width: '220px' } });
        const action = { ops: 'op', whitelist: 'whitelist-add', banned: 'ban' }[view];
        const btn = h('button.btn.primary', { onclick: () => input.value.trim() && busy(btn, () => act(action, input.value.trim()).then(() => (input.value = ''))) }, ic('plus'), { ops: 'Operator hinzufügen', whitelist: 'Hinzufügen', banned: 'Bannen' }[view]);
        input.addEventListener('keydown', (e) => e.key === 'Enter' && btn.click());
        mount(addBox, input, btn);
      }
      if (view === 'whitelist' && can) mount(wlToggle, h('span.small.muted', {}, 'Whitelist aktiv'), toggle(data.whitelistEnabled, (on) => act('whitelist-toggle', 'x', { value: on })));
    }
    mount(list, h('div.list', {}, items));
  }

  async function profile(name) {
    const known = (data && data.known.find((p) => p.name === name)) || {};
    const an = await api.get(`/servers/${sid}/analytics`).catch(() => null);
    const deaths = an ? an.deaths.filter((d) => d.player === name).slice(0, 8) : [];
    const adv = an ? an.advancements.filter((d) => d.player === name).slice(0, 8) : [];
    const chat = an ? an.chat.filter((d) => d.player === name).slice(0, 15) : [];
    const stat = (l, v) => h('div.col', { style: { gap: 0 } }, h('span.tiny.muted', {}, l), h('b', {}, v));
    sheet({
      size: 'wide',
      body: h('div.row.top.gap-20', {},
        h('img', { src: extImg(`https://mc-heads.net/body/${encodeURIComponent(name)}/140`), style: { height: '220px', imageRendering: 'pixelated', flexShrink: 0 }, onerror: (e) => (e.target.style.display = 'none') }),
        h('div.grow.col.gap-16', {},
          h('div', {}, h('h2', {}, name), h('div.small.muted', {}, known.online ? '🟢 gerade online' : known.last ? t('zuletzt online {0}', ago(known.last)) : 'noch nie auf diesem Server gesehen')),
          h('div.grid.c3', {}, stat('Spielzeit', duration(known.playtime || 0)), stat('Sitzungen', known.sessions || 0), stat('Zuerst gesehen', known.first ? dateTime(known.first) : '–')),
          deaths.length ? h('div', {}, h('div.label', {}, 'Letzte Tode'), h('div.small.muted.mt-8', {}, deaths.map((d) => h('div', {}, `☠ ${d.msg} · ${ago(d.t)}`)))) : null,
          adv.length ? h('div', {}, h('div.label', {}, 'Fortschritte'), h('div.row.wrap.mt-8', {}, adv.map((d) => h('span.badge.yellow', {}, '★ ' + d.name)))) : null,
          chat.length ? h('div', {}, h('div.label', {}, 'Chat'), h('div.small.mt-8', {}, chat.map((c) => h('div', {}, h('span.faint', {}, timeStr(c.t) + ' '), c.msg)))) : null)),
      foot: (a) => [can ? h('button.btn.left', { onclick: (e) => playerMenu(e.currentTarget, name) }, ic('more'), 'Aktionen') : null, h('button.btn.primary', { onclick: () => a.close() }, 'Fertig')],
    });
  }

  async function loadChat() {
    const an = await api.get(`/servers/${sid}/analytics`).catch(() => null);
    if (!an) return;
    mount(chatBox, an.chat.length ? an.chat.slice(0, 80).map((c) => h('div.row.top', { style: { padding: '4px 0' } }, playerHead(c.player), h('div.grow', {}, h('div.small', {}, h('b', {}, c.player), h('span.faint', {}, '  ' + timeStr(c.t))), h('div', {}, c.msg)))) : h('div.small.muted', {}, 'Noch keine Chatnachrichten erfasst.'));
  }

  el.append(
    h('div.row.wrap', {}, seg, h('span.spacer'), wlToggle, addBox),
    h('div.grid.c3', { style: { alignItems: 'start' } }, h('div.span-2', {}, list),
      h('div.card', {}, h('div.card-head', {}, h('div.card-title-icon', { style: { background: 'var(--accent)' } }, ic('message')), h('h3', {}, 'Chat-Verlauf')), chatBox)));
  await load();
  loadChat();
  const offs = [S.on('serverEvent', ({ sid: id, e }) => { if (id === sid && ['join', 'leave'].includes(e.type)) load(); if (id === sid && e.type === 'chat') loadChat(); })];
  const timer = setInterval(() => view === 'online' && render(), 30000);
  return { el, cleanup: () => { offs.forEach((f) => f()); clearInterval(timer); } };
}
