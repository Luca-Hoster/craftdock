'use strict';
// Discord-/Generic-Webhooks für Ereignisse (Start, Absturz, Beitritt, Backups, Updates …).
const db = require('./db');
const bus = require('./bus');
const { tr } = require('./i18n');

const EVENTS = {
  online: { label: 'Server online', color: 0x34c759, text: (s) => `🟢 **${s.name}** ist online` },
  stop: { label: 'Server gestoppt', color: 0x8e8e93, text: (s) => `⚪ **${s.name}** wurde gestoppt` },
  crash: { label: 'Absturz', color: 0xff3b30, text: (s, e) => `🔴 **${s.name}** ist abgestürzt${e.title ? ': ' + e.title : ''}` },
  join: { label: 'Spieler beigetreten', color: 0x0a84ff, text: (s, e) => `➡️ **${e.player}** hat **${s.name}** betreten` },
  leave: { label: 'Spieler verlassen', color: 0x5e5ce6, text: (s, e) => `⬅️ **${e.player}** hat **${s.name}** verlassen` },
  backup: { label: 'Backup erstellt', color: 0xff9f0a, text: (s, e) => `💾 Backup für **${s.name}** erstellt (${(e.size / 1048576).toFixed(1)} MB)` },
  sleep: { label: 'Schlafmodus', color: 0x64d2ff, text: (s) => `💤 **${s.name}** schläft (niemand online)` },
  wake: { label: 'Aufgeweckt', color: 0xffd60a, text: (s, e) => `☀️ **${e.player || 'Jemand'}** weckt **${s.name}** auf` },
};

async function send(hook, content, color) {
  content = tr(content); // Panel-Standardsprache (1.7.0)
  const isDiscord = /discord(app)?\.com\/api\/webhooks/.test(hook.url);
  const body = isDiscord
    ? { username: db.data.settings.panelName || 'CraftDock', embeds: [{ description: content, color, timestamp: new Date().toISOString() }] }
    : { text: content, content, time: Date.now() };
  try {
    await fetch(hook.url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), redirect: 'manual', signal: AbortSignal.timeout(8000) });
  } catch {}
}

function start() {
  bus.on('serverEvent', (sid, e) => {
    const def = EVENTS[e.type];
    if (!def) return;
    const s = db.data.servers.find((x) => x.id === sid);
    if (!s) return;
    for (const h of db.data.settings.webhooks || []) {
      if (!h.enabled || !(h.events || []).includes(e.type)) continue;
      if (h.servers && h.servers !== '*' && !h.servers.includes(sid)) continue;
      send(h, def.text(s, e), def.color);
    }
  });
}

module.exports = { start, send, EVENTS };
