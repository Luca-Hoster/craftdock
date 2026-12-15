// Logo (aus CraftDock Cloud übernommen, 1.6.0): „C“ als Liegeplatz, ein Block (Leuchtfeuer) dockt an – siehe DESIGN.md.
// Inline-SVG, damit das „C“ die Textfarbe übernimmt (funktioniert auf Hell und Dunkel).
import { h } from './ui.js';

const MARK = `<svg viewBox="0 0 64 64" aria-hidden="true" class="mark-svg">
  <path class="mark-c" d="M46 11H21.5A10.5 10.5 0 0 0 11 21.5v21A10.5 10.5 0 0 0 21.5 53H46" fill="none" stroke="currentColor" stroke-width="10" stroke-linecap="square"/>
  <g class="mark-block"><rect x="31" y="23" width="18" height="18" rx="3.5" fill="#EDB458"/><rect class="mark-wake" x="52" y="29" width="7" height="6" rx="2" fill="#EDB458" opacity=".45"/></g>
</svg>`;

// size in px; dock = Block fährt beim Erscheinen in den Liegeplatz ein (einmalige Animation)
export function logoMark(size = 30, { dock = false, cls = '' } = {}) {
  return h('span.brand-mark' + (dock ? '.docking' : '') + (cls ? '.' + cls : ''), { style: { width: size + 'px', height: size + 'px' }, rawHtml: MARK, role: 'img', 'aria-label': 'CraftDock' });
}

// Wortmarke: „CraftDock“ kräftig, „Cloud“ leiser (Panel-Name kann abweichen – dann nur der Name)
export function wordmark(name = 'CraftDock') {
  const m = String(name).match(/^(.*?)(\s+Cloud)$/i);
  return m ? h('span.wordmark', {}, m[1], h('span.wm-soft', {}, m[2])) : h('span.wordmark', {}, name);
}
