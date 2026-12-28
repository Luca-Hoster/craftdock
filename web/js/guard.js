// Ungespeicherte Änderungen schützen (1.10.0). Formulare mit Speichern-Knopf melden sich hier an; app.js fragt vor jedem
// Seitenwechsel nach, der Browser beim Schließen oder Neuladen des Tabs.
//   guard({ el, dirty, save, discard })
//   el      = Element des Formulars – ist es nicht mehr auf der Seite, zählt es nicht mehr mit (kein Abmelden nötig)
//   dirty() = gibt es ungespeicherte Änderungen?
//   save()  = speichern; muss true liefern, wenn es geklappt hat – sonst bleibt man auf der Seite
//   discard() = optional: Änderungen vergessen
import { h, ic, sheet, busy } from './ui.js';

const guards = new Set();
export function guard(g) {
  for (const x of guards) if (x.seen && !x.el.isConnected) guards.delete(x);
  guards.add(g);
}
function open() {
  return [...guards].filter((g) => {
    if (!g.el.isConnected) { if (g.seen) guards.delete(g); return false; }
    g.seen = true;
    try { return g.dirty(); } catch { return false; }
  });
}
export const hasUnsaved = () => open().length > 0;

// true = weitergehen (gespeichert, verworfen oder nichts offen), false = hier bleiben, null = Frage hat sich erledigt
let asking = null, question = null;
// Abgemeldet: nichts mehr schützen, sonst fragt der Browser beim Neuladen noch einmal
export const dropGuards = () => guards.clear();
// Ziel gibt es nicht mehr (Server gelöscht): offene Frage schließen, confirmLeave() liefert dann null
export const dropQuestion = () => { if (question) question.close(null); };
export function confirmLeave() {
  if (asking) return asking;
  const list = open();
  if (!list.length) return Promise.resolve(true);
  asking = new Promise((resolve) => {
    question = sheet({
      size: 'alert-sheet', foot: null, onClose: (v) => { question = null; resolve(v === null ? null : v === true); },
      body: (a) => [
        h('div.alert-icon', { style: { background: 'var(--orange)' } }, ic('warn')),
        h('h2', {}, 'Ungespeicherte Änderungen'),
        h('p', {}, 'Wenn du jetzt weitergehst, gehen deine Änderungen verloren.'),
        h('div.btns', {},
          h('button.btn.primary', { autofocus: true, onclick: (e) => busy(e.currentTarget, async () => {
            for (const g of list) if ((await g.save()) !== true) return a.close(false);
            a.close(true);
          }) }, 'Speichern'),
          h('button.btn.tinted.red', { onclick: () => { for (const g of list) if (g.discard) g.discard(); a.close(true); } }, 'Verwerfen'),
          h('button.btn', { onclick: () => a.close(false) }, 'Hier bleiben')),
      ],
    });
  }).finally(() => { asking = null; });
  return asking;
}
window.addEventListener('beforeunload', (e) => { if (hasUnsaved()) { e.preventDefault(); e.returnValue = ''; } });
