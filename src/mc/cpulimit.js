'use strict';
// CPU-Kerne pro Server begrenzen (1.7.5) – über die CPU-Affinität (taskset, util-linux).
// Braucht keine root-Rechte und lässt sich bei laufendem Server ändern ("taskset -a -p" setzt alle Threads um).
// Kerne werden verteilt: jeder Server bekommt die Kerne, die gerade am wenigsten von anderen begrenzten
// Servern belegt sind (bei Gleichstand die vorderen – bei Intel-Hybrid-CPUs sind das die Performance-Kerne).
// Unter Windows/macOS wird der Wert gespeichert, wirkt aber nicht (Hinweis in der Oberfläche).
const os = require('os');
const { execFile, execFileSync } = require('child_process');

let ok = null;
function supported() {
  if (ok !== null) return ok;
  if (process.platform !== 'linux') return (ok = false);
  try { execFileSync('taskset', ['--version'], { stdio: 'ignore', timeout: 3000 }); ok = true; } catch { ok = false; }
  return ok;
}

const total = () => os.cpus().length || 1;

// gewünschte Kernzahl (0/leer/>= alle = unbegrenzt)
function wanted(cfg) {
  const n = Math.floor(Number(cfg.cpuCores) || 0);
  return n > 0 && n < total() ? n : 0;
}

// n Kerne wählen, die andere laufende Server am wenigsten nutzen
function pick(n, selfId) {
  const use = new Array(total()).fill(0);
  const { instances } = require('./manager');
  for (const inst of instances.values()) {
    if (inst.cfg.id === selfId || !inst.proc || !inst.cpuSet) continue;
    for (const c of inst.cpuSet) if (c < use.length) use[c]++;
  }
  return use.map((u, i) => [u, i]).sort((a, b) => a[0] - b[0] || a[1] - b[1]).slice(0, n).map((x) => x[1]).sort((a, b) => a - b);
}

// Für den Start: Befehl ggf. in "taskset -c <liste>" einpacken (taskset ersetzt sich selbst durch java → gleiche PID)
function wrap(inst, bin, args) {
  inst.cpuSet = null;
  const n = wanted(inst.cfg);
  if (!n || !supported()) return { bin, args };
  inst.cpuSet = pick(n, inst.cfg.id);
  // Java soll seine Thread-Anzahl (GC, Compiler) an die erlaubten Kerne anpassen
  return { bin: 'taskset', args: ['-c', inst.cpuSet.join(','), bin, `-XX:ActiveProcessorCount=${n}`, ...args] };
}

// Bei laufendem Server sofort umsetzen (alle Threads); ohne Grenze wieder alle Kerne erlauben
function applyLive(inst) {
  return new Promise((resolve) => {
    if (!inst.proc || !inst.proc.pid || !supported()) return resolve(false);
    const n = wanted(inst.cfg);
    const set = n ? pick(n, inst.cfg.id) : null;
    const list = set ? set.join(',') : `0-${total() - 1}`;
    execFile('taskset', ['-a', '-p', '-c', list, String(inst.proc.pid)], { timeout: 5000 }, (err) => {
      if (err) { inst.panel('CPU-Kerne konnten nicht umgestellt werden: ' + (err.message || err)); return resolve(false); }
      inst.cpuSet = set;
      resolve(true);
    });
  });
}

module.exports = { supported, total, wanted, wrap, applyLive };
