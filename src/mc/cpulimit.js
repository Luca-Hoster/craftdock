'use strict';
// CPU-Kerne pro Server begrenzen (1.7.5) – über die CPU-Affinität (taskset, util-linux).
// Braucht keine root-Rechte und lässt sich bei laufendem Server ändern ("taskset -a -p" setzt alle Threads um).
// Kerne werden verteilt: jeder Server bekommt die Kerne, die gerade am wenigsten von anderen begrenzten
// Servern belegt sind (bei Gleichstand die vorderen – bei Intel-Hybrid-CPUs sind das die Performance-Kerne).
// Unter Windows/macOS wird der Wert gespeichert, wirkt aber nicht (Hinweis in der Oberfläche).
// 1.7.7: Es zählen nur die Kerne, die CraftDock selbst benutzen DARF (/proc/self/status → Cpus_allowed_list).
// In Proxmox-Containern sind das oft verstreute Nummern (z. B. 3-4,14-15,18) statt 0, 1, 2 … – vorher brach der
// Start dort mit "taskset: Invalid argument" ab.
const os = require('os');
const fs = require('fs');
const { execFile, execFileSync } = require('child_process');

let ok = null;
function supported() {
  if (ok !== null) return ok;
  if (process.platform !== 'linux') return (ok = false);
  try { execFileSync('taskset', ['--version'], { stdio: 'ignore', timeout: 3000 }); ok = true; } catch { ok = false; }
  return ok;
}

// Erlaubte Kern-Nummern dieses Prozesses (frisch gelesen – Proxmox kann sie im Betrieb umverteilen)
function allowed() {
  if (process.platform === 'linux') {
    try {
      const m = fs.readFileSync('/proc/self/status', 'utf8').match(/^Cpus_allowed_list:\s*(.+)$/m);
      const out = [];
      for (const part of (m ? m[1] : '').trim().split(',')) {
        const [a, b] = part.split('-').map((x) => parseInt(x, 10));
        if (Number.isInteger(a)) for (let c = a; c <= (Number.isInteger(b) ? b : a) && out.length < 4096; c++) out.push(c);
      }
      if (out.length) return out;
    } catch {}
  }
  return Array.from({ length: os.cpus().length || 1 }, (_, i) => i);
}

const total = () => allowed().length;

// gewünschte Kernzahl (0/leer/>= alle = unbegrenzt)
function wanted(cfg) {
  const n = Math.floor(Number(cfg.cpuCores) || 0);
  return n > 0 && n < total() ? n : 0;
}

// n Kerne wählen, die andere laufende Server am wenigsten nutzen
function pick(n, selfId) {
  const ids = allowed();
  const use = new Map(ids.map((c) => [c, 0]));
  const { instances } = require('./manager');
  for (const inst of instances.values()) {
    if (inst.cfg.id === selfId || !inst.proc || !inst.cpuSet) continue;
    for (const c of inst.cpuSet) if (use.has(c)) use.set(c, use.get(c) + 1);
  }
  return ids.map((c) => [use.get(c), c]).sort((a, b) => a[0] - b[0] || a[1] - b[1]).slice(0, n).map((x) => x[1]).sort((a, b) => a - b);
}

// Für den Start: Befehl ggf. in "taskset -c <liste>" einpacken (taskset ersetzt sich selbst durch java → gleiche PID)
function wrap(inst, bin, args) {
  inst.cpuSet = null;
  const n = wanted(inst.cfg);
  if (!n || !supported()) return { bin, args };
  const set = pick(n, inst.cfg.id);
  // Vorab prüfen, ob das System diese Kerne wirklich erlaubt – sonst lieber ohne Grenze starten als gar nicht
  try { execFileSync('taskset', ['-c', set.join(','), 'true'], { stdio: 'ignore', timeout: 3000 }); }
  catch { inst.panel('CPU-Begrenzung nicht möglich – Server startet ohne Grenze'); return { bin, args }; }
  inst.cpuSet = set;
  // Java soll seine Thread-Anzahl (GC, Compiler) an die erlaubten Kerne anpassen
  return { bin: 'taskset', args: ['-c', inst.cpuSet.join(','), bin, `-XX:ActiveProcessorCount=${n}`, ...args] };
}

// Bei laufendem Server sofort umsetzen (alle Threads); ohne Grenze wieder alle Kerne erlauben
function applyLive(inst) {
  return new Promise((resolve) => {
    if (!inst.proc || !inst.proc.pid || !supported()) return resolve(false);
    const n = wanted(inst.cfg);
    const set = n ? pick(n, inst.cfg.id) : null;
    const list = (set || allowed()).join(',');
    execFile('taskset', ['-a', '-p', '-c', list, String(inst.proc.pid)], { timeout: 5000 }, (err) => {
      if (err) { inst.panel('CPU-Kerne konnten nicht umgestellt werden: ' + (err.message || err)); return resolve(false); }
      inst.cpuSet = set;
      resolve(true);
    });
  });
}

module.exports = { supported, total, wanted, wrap, applyLive };
