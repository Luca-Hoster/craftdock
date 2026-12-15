'use strict';
// Host-Überwachung: CPU (gesamt + pro Kern), RAM, Swap, Festplatte, Netzwerk, Load.
const os = require('os');
const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const { execFile } = require('child_process');
const P = require('./paths');
const bus = require('./bus');
const { MetricStore } = require('./metrics');

const store = new MetricStore('system', ['cpu', 'mem', 'memUsed', 'disk', 'rx', 'tx', 'load', 'ioR', 'ioW', 'temp']);
const isLinux = process.platform === 'linux';
const isWin = process.platform === 'win32';

let prevCpu = os.cpus();
let perCore = [];
function cpuUsage() {
  const cur = os.cpus();
  let idle = 0, total = 0;
  perCore = cur.map((c, i) => {
    const p = prevCpu[i] || c;
    const t = Object.values(c.times).reduce((a, b) => a + b, 0) - Object.values(p.times).reduce((a, b) => a + b, 0);
    const id = c.times.idle - p.times.idle;
    idle += id; total += t;
    return t ? Math.round((1 - id / t) * 1000) / 10 : 0;
  });
  prevCpu = cur;
  return total ? (1 - idle / total) * 100 : 0;
}

async function memInfo() {
  const total = os.totalmem();
  let avail = os.freemem();
  let swapTotal = 0, swapFree = 0;
  if (isLinux) {
    try {
      const t = await fsp.readFile('/proc/meminfo', 'utf8');
      const g = (k) => Number((t.match(new RegExp(`^${k}:\\s+(\\d+)`, 'm')) || [])[1] || 0) * 1024;
      avail = g('MemAvailable') || avail;
      swapTotal = g('SwapTotal'); swapFree = g('SwapFree');
    } catch {}
  }
  return { total, used: total - avail, swapTotal, swapUsed: swapTotal - swapFree };
}

async function diskInfo() {
  try {
    const s = await fsp.statfs(P.data);
    const total = s.blocks * s.bsize, free = s.bavail * s.bsize;
    return { total, used: total - free, free };
  } catch { return { total: 0, used: 0, free: 0 }; }
}

// Netzwerk: Linux über /proc/net/dev, Windows über "netstat -e"
let prevNet = null;
function readNetCounters() {
  return new Promise((resolve) => {
    if (isLinux) {
      fs.readFile('/proc/net/dev', 'utf8', (err, t) => {
        if (err) return resolve(null);
        let rx = 0, tx = 0;
        for (const l of t.split('\n').slice(2)) {
          const [name, rest] = l.split(':');
          if (!rest || /^\s*(lo|docker|veth|br-)/.test(name)) continue;
          const f = rest.trim().split(/\s+/).map(Number);
          rx += f[0]; tx += f[8];
        }
        resolve({ rx, tx });
      });
    } else if (isWin) {
      execFile('netstat', ['-e'], { windowsHide: true, timeout: 5000 }, (err, out) => {
        if (err) return resolve(null);
        const line = String(out).split(/\r?\n/).find((l) => /^(Bytes|Byte)/i.test(l.trim()));
        if (!line) return resolve(null);
        const nums = line.match(/\d+/g).map(Number);
        resolve({ rx: nums[0], tx: nums[1] });
      });
    } else resolve(null);
  });
}

// Datenträger-I/O (Linux): /proc/diskstats, nur ganze Laufwerke (keine Partitionen, LVM, Loop, RAM-Disks).
// Sektoren sind dort immer 512 Byte. Funktioniert auch in VMs (virtuelle Platte vda/sda).
let diskDevs = null;
function physicalDisks() {
  if (diskDevs) return diskDevs;
  try { diskDevs = fs.readdirSync('/sys/block').filter((d) => !/^(loop|ram|zram|sr|fd|dm-|md|nbd)/.test(d)); } catch { diskDevs = []; }
  return diskDevs;
}
let prevIo = null;
let ioTotals = { read: 0, written: 0 };
async function readIo() {
  if (!isLinux) return null;
  try {
    const t = await fsp.readFile('/proc/diskstats', 'utf8');
    const devs = new Set(physicalDisks());
    let r = 0, w = 0;
    for (const l of t.split('\n')) {
      const f = l.trim().split(/\s+/);
      if (f.length < 10 || !devs.has(f[2])) continue;
      r += Number(f[5]) * 512; w += Number(f[9]) * 512;
    }
    ioTotals = { read: r, written: w };
    return { r, w };
  } catch { return null; }
}

// Läuft CraftDock in einer virtuellen Maschine? (Dann sind SSD-Lebensdauerwerte nicht sichtbar.)
let virtCache;
function virtualization() {
  if (virtCache !== undefined) return virtCache;
  virtCache = null;
  if (!isLinux) return virtCache;
  try {
    const vendor = `${fs.readFileSync('/sys/class/dmi/id/sys_vendor', 'utf8')} ${fs.readFileSync('/sys/class/dmi/id/product_name', 'utf8')}`.trim();
    const known = [[/qemu|kvm|proxmox/i, 'KVM/Proxmox'], [/vmware/i, 'VMware'], [/virtualbox|innotek/i, 'VirtualBox'], [/microsoft.*virtual|hyper-v/i, 'Hyper-V'], [/xen/i, 'Xen'], [/parallels/i, 'Parallels']];
    for (const [re, name] of known) if (re.test(vendor)) { virtCache = name; return virtCache; }
  } catch {}
  try { if (/^flags.*\bhypervisor\b/m.test(fs.readFileSync('/proc/cpuinfo', 'utf8'))) virtCache = 'Virtuelle Maschine'; } catch {}
  return virtCache;
}

// SSD-/Festplatten-Gesundheit (SMART). Darf nur root lesen – ein kleiner Helfer (scripts/setup-smart.sh)
// schreibt die Werte alle 10 Minuten nach data/smart.json. Hier werden sie nur ausgewertet.
const SMART_FILE = path.join(P.data, 'smart.json');
let smartCache = { mtime: 0, data: null };
function attr(list, ids) {
  for (const id of ids) { const a = (list || []).find((x) => x.id === id); if (a) return a; }
  return null;
}
function parseSmartDevice(d) {
  const nv = d.nvme_smart_health_information_log;
  const ata = d.ata_smart_attributes && d.ata_smart_attributes.table;
  const out = {
    name: (d.device && (d.device.info_name || d.device.name)) || '?',
    model: d.model_name || d.model_family || '',
    serial: d.serial_number ? '…' + String(d.serial_number).slice(-4) : '',
    capacity: d.user_capacity && d.user_capacity.bytes || (d.nvme_total_capacity || null),
    ssd: !!nv || d.rotation_rate === 0,
    healthy: d.smart_status ? d.smart_status.passed !== false : null,
    temp: d.temperature && d.temperature.current != null ? d.temperature.current : null,
    hours: d.power_on_time && d.power_on_time.hours != null ? d.power_on_time.hours : null,
    written: null, read: null, wearUsed: null,
  };
  if (nv) {
    // NVMe: "Data Units" à 1000 × 512 Byte
    out.written = nv.data_units_written != null ? nv.data_units_written * 512000 : null;
    out.read = nv.data_units_read != null ? nv.data_units_read * 512000 : null;
    out.wearUsed = nv.percentage_used != null ? nv.percentage_used : null;
  } else if (ata) {
    const w = attr(ata, [241]), r = attr(ata, [242]);
    if (w && w.raw) out.written = Number(w.raw.value) * 512;
    if (r && r.raw) out.read = Number(r.raw.value) * 512;
    // Verbleibende Lebensdauer (normierter Wert 100 = neu): je nach Hersteller andere Attribute
    const life = attr(ata, [231, 233, 177, 202, 169]);
    if (life && out.ssd && life.value != null && life.value <= 100) out.wearUsed = 100 - life.value;
  }
  return out;
}
function disks() {
  const virt = virtualization();
  let smart = null;
  try {
    const st = fs.statSync(SMART_FILE);
    if (st.mtimeMs !== smartCache.mtime) {
      const j = JSON.parse(fs.readFileSync(SMART_FILE, 'utf8'));
      smartCache = { mtime: st.mtimeMs, data: { t: (j.t || 0) * 1000, devices: (j.devices || []).filter((d) => d && (d.model_name || d.nvme_smart_health_information_log || d.ata_smart_attributes)).map(parseSmartDevice) } };
    }
    smart = smartCache.data;
  } catch {}
  return {
    platform: process.platform, virt,
    helper: isLinux && fs.existsSync('/etc/systemd/system/craftdock-smart.timer'),
    setupCommand: isLinux ? `sudo bash ${path.join(P.root, 'scripts', 'setup-smart.sh')}` : null,
    sinceBoot: isLinux ? { ...ioTotals, uptime: os.uptime() } : null,
    smart,
  };
}

// ---------- CPU-Temperatur (Linux) ----------
// Liest aus /sys (Kernel-Werte im Arbeitsspeicher – kein Festplattenzugriff, kein Verschleiß).
// Der passende Fühler wird einmal gesucht: Intel "coretemp" (Package), AMD "k10temp"/"zenpower" (Tctl/Tdie),
// Raspberry/ARM "cpu_thermal", sonst thermal_zone (x86_pkg_temp, acpitz). In VMs gibt es meist keinen Fühler.
let tempSensor;
function readNum(f) { try { return Number(fs.readFileSync(f, 'utf8').trim()); } catch { return null; } }
function readStr(f) { try { return fs.readFileSync(f, 'utf8').trim(); } catch { return ''; } }
function findTempSensor() {
  if (tempSensor !== undefined) return tempSensor;
  tempSensor = null;
  if (!isLinux) return tempSensor;
  const cands = [];
  try {
    for (const hw of fs.readdirSync('/sys/class/hwmon')) {
      const dir = path.join('/sys/class/hwmon', hw);
      const name = readStr(path.join(dir, 'name'));
      const rank = { coretemp: 1, k10temp: 1, zenpower: 1, cpu_thermal: 2, soc_thermal: 2, 'cpu-thermal': 2, acpitz: 5 }[name];
      if (!rank) continue;
      const inputs = fs.readdirSync(dir).filter((f) => /^temp\d+_input$/.test(f));
      if (!inputs.length) continue;
      // Bevorzugt den Gesamtwert (Package / Tctl / Tdie), sonst den ersten
      const labelled = inputs.map((f) => ({ f, label: readStr(path.join(dir, f.replace('_input', '_label'))) }));
      const main = labelled.find((x) => /package|tctl|tdie/i.test(x.label)) || labelled[0];
      const crit = readNum(path.join(dir, main.f.replace('_input', '_crit'))) || readNum(path.join(dir, main.f.replace('_input', '_max')));
      cands.push({ rank, name, file: path.join(dir, main.f), cores: labelled.filter((x) => /core/i.test(x.label)).map((x) => path.join(dir, x.f)), crit: crit ? crit / 1000 : null });
    }
  } catch {}
  try {
    for (const tz of fs.readdirSync('/sys/class/thermal').filter((d) => d.startsWith('thermal_zone'))) {
      const dir = path.join('/sys/class/thermal', tz);
      const type = readStr(path.join(dir, 'type'));
      const rank = { x86_pkg_temp: 3, 'cpu-thermal': 3, cpu_thermal: 3, acpitz: 6 }[type];
      if (rank) cands.push({ rank, name: type, file: path.join(dir, 'temp'), cores: [], crit: null });
    }
  } catch {}
  cands.sort((a, b) => a.rank - b.rank);
  // Nur Fühler mit plausiblem Wert (0–125 °C)
  tempSensor = cands.find((c) => { const v = readNum(c.file); return v != null && v > 0 && v < 125000; }) || null;
  return tempSensor;
}
function cpuTemp() {
  const s = findTempSensor();
  if (!s) return null;
  const v = readNum(s.file);
  if (v == null || v <= 0) return null;
  const cores = s.cores.map(readNum).filter((x) => x != null && x > 0);
  return { temp: +(v / 1000).toFixed(1), coreMax: cores.length ? +(Math.max(...cores) / 1000).toFixed(1) : null, crit: s.crit, sensor: s.name };
}

// Physische Kerne (ohne Hyper-Threading) – einmal aus /sys gelesen
let physCores;
function physicalCores() {
  if (physCores !== undefined) return physCores;
  physCores = null;
  if (!isLinux) return physCores;
  try {
    const seen = new Set();
    for (const c of fs.readdirSync('/sys/devices/system/cpu').filter((d) => /^cpu\d+$/.test(d))) {
      const t = `/sys/devices/system/cpu/${c}/topology`;
      seen.add(`${readStr(t + '/physical_package_id')}:${readStr(t + '/core_id')}`);
    }
    physCores = seen.size || null;
  } catch {}
  return physCores;
}

let lastDisk = { total: 0, used: 0 };
let diskTick = 0;
let latest = {};

async function sample() {
  const cpu = cpuUsage();
  const mem = await memInfo();
  if (diskTick++ % 15 === 0) lastDisk = await diskInfo();
  const n = await readNetCounters();
  let rx = 0, tx = 0;
  const now = Date.now();
  if (n && prevNet) {
    const dt = (now - prevNet.t) / 1000;
    rx = Math.max(0, (n.rx - prevNet.rx) / dt);
    tx = Math.max(0, (n.tx - prevNet.tx) / dt);
  }
  if (n) prevNet = { ...n, t: now };
  const io = await readIo();
  let ioR = null, ioW = null;
  if (io && prevIo) {
    const dt = (now - prevIo.t) / 1000;
    ioR = Math.max(0, (io.r - prevIo.r) / dt);
    ioW = Math.max(0, (io.w - prevIo.w) / dt);
  }
  if (io) prevIo = { ...io, t: now };
  const load = os.loadavg()[0];
  const row = {
    cpu: +cpu.toFixed(1), mem: +(mem.used / mem.total * 100).toFixed(1), memUsed: mem.used,
    disk: lastDisk.total ? +(lastDisk.used / lastDisk.total * 100).toFixed(1) : 0, rx, tx, load, ioR, ioW,
    temp: null,
  };
  const ct = cpuTemp();
  if (ct) row.temp = ct.temp;
  // Aktueller Takt (Durchschnitt aller Kerne, MHz)
  const speeds = os.cpus().map((c) => c.speed).filter(Boolean);
  const mhz = speeds.length ? Math.round(speeds.reduce((a, b) => a + b, 0) / speeds.length) : null;
  store.push(row, now);
  latest = { ...row, t: now, perCore, memTotal: mem.total, swapTotal: mem.swapTotal, swapUsed: mem.swapUsed, diskTotal: lastDisk.total, diskUsed: lastDisk.used, diskFree: lastDisk.free, tempInfo: ct, mhz, load5: os.loadavg()[1], load15: os.loadavg()[2] };
  bus.emit('system', latest);
}

function info() {
  const c = os.cpus()[0] || {};
  return {
    hostname: os.hostname(), platform: process.platform, release: os.release(), arch: os.arch(),
    cpuModel: (c.model || '').trim(), cores: os.cpus().length, physicalCores: physicalCores(), memTotal: os.totalmem(),
    tempSensor: findTempSensor() ? findTempSensor().name : null, virt: virtualization(),
    uptime: os.uptime(), node: process.version, panelUptime: process.uptime(),
  };
}

let timer;
function start() { sample(); timer = setInterval(sample, 2000); timer.unref(); }

module.exports = { start, store, info, disks, virtualization, cpuTemp, latest: () => latest };
