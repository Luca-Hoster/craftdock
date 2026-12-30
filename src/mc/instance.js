'use strict';
const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const { spawn } = require('child_process');
const pidusage = require('pidusage');
const P = require('../core/paths');
const db = require('../core/db');
const bus = require('../core/bus');
const { MetricStore } = require('../core/metrics');
const { token, sleep, cmpVersion, HttpError } = require('../core/util');
const { ping, Rcon, sleepListener } = require('./protocol');
const props = require('./properties');
const java = require('./java');
const loaders = require('./loaders');
const crash = require('./crash');

const CONSOLE_MAX = 3000;
const strip = (s) => String(s).replace(/\x1b\[[0-9;]*[A-Za-z]/g, '').replace(/§[0-9a-fk-orx]/gi, '');

const FLAG_PRESETS = {
  none: [],
  aikar: ['-XX:+UseG1GC', '-XX:+ParallelRefProcEnabled', '-XX:MaxGCPauseMillis=200', '-XX:+UnlockExperimentalVMOptions', '-XX:+DisableExplicitGC', '-XX:+AlwaysPreTouch', '-XX:G1NewSizePercent=30', '-XX:G1MaxNewSizePercent=40', '-XX:G1HeapRegionSize=8M', '-XX:G1ReservePercent=20', '-XX:G1HeapWastePercent=5', '-XX:G1MixedGCCountTarget=4', '-XX:InitiatingHeapOccupancyPercent=15', '-XX:G1MixedGCLiveThresholdPercent=90', '-XX:SurvivorRatio=32', '-XX:+PerfDisableSharedMem', '-XX:MaxTenuringThreshold=1', '-Dusing.aikars.flags=https://mcflags.emc.gs', '-Daikars.new.flags=true'],
  zgc: ['-XX:+UseZGC', '-XX:+ZGenerational', '-XX:+AlwaysPreTouch', '-XX:+DisableExplicitGC', '-XX:+PerfDisableSharedMem'],
  velocity: ['-XX:+UseG1GC', '-XX:G1HeapRegionSize=4M', '-XX:+UnlockExperimentalVMOptions', '-XX:+ParallelRefProcEnabled', '-XX:+AlwaysPreTouch', '-XX:MaxInlineLevel=15'],
};

class Instance {
  constructor(cfg) {
    this.cfg = cfg;
    this.id = cfg.id;
    this.dir = P.server(cfg.id);
    this.state = 'offline';
    this.proc = null;
    this.console = [];
    this.seq = 0;
    this.metrics = new MetricStore('server-' + cfg.id, ['cpu', 'mem', 'tps', 'mspt', 'players', 'ping', 'ioR', 'ioW']);
    this.players = new Map();
    this.stats = { cpu: 0, mem: 0, tps: null, mspt: null, ping: null, players: 0, maxPlayers: 0, motd: '', version: '' };
    this.events = [];
    this.eventsFile = path.join(this.dir, '.craftdock', 'events.json');
    try { this.events = JSON.parse(fs.readFileSync(this.eventsFile, 'utf8')); } catch {}
    this.pruneEvents();
    this.lastCrash = null;
    this.crashTimes = [];
    this.startedAt = null;
    this.onlineAt = null;
    this.stopReason = null;
    this.rcon = null;
    this.timers = [];
    this.task = null;
    this.tpsUnsupported = false;
    this.emptySince = null;
    this.sleeper = null;
    this.waiters = [];
    this.loadConsoleTail();
  }

  get loader() { return loaders.byId[this.cfg.type] || loaders.byId.custom; }

  // ---------- Konsole ----------
  log(line, kind = 'out') {
    const entry = { seq: ++this.seq, t: Date.now(), kind, line: String(line) };
    this.console.push(entry);
    if (this.console.length > CONSOLE_MAX) this.console.splice(0, this.console.length - CONSOLE_MAX);
    bus.emit('console', this.id, entry);
    return entry;
  }
  panel(msg) { return this.log(msg, 'panel'); }
  async loadConsoleTail() {
    try {
      const t = await fsp.readFile(path.join(this.dir, 'logs', 'latest.log'), 'utf8');
      const lines = t.split(/\r?\n/).filter(Boolean).slice(-200);
      for (const l of lines) this.console.push({ seq: ++this.seq, t: 0, kind: 'history', line: l });
    } catch {}
  }

  event(type, data = {}) {
    const e = { t: Date.now(), type, ...data };
    this.events.push(e);
    if (this.events.length > 3000) this.events.splice(0, this.events.length - 3000);
    bus.emit('serverEvent', this.id, e);
    this.saveEventsSoon();
    return e;
  }
  // Aufbewahrung: Chat/Tode/Fortschritte nach X Tagen löschen (Speicherprofil), Rest max. 90 Tage, max. 3000 Einträge
  pruneEvents() {
    const st = (db.data.settings.storage || {});
    const chatMs = (st.chatDays || 30) * 864e5, otherMs = 90 * 864e5, now = Date.now();
    const personal = new Set(['chat', 'death', 'advancement']);
    this.events = this.events.filter((e) => now - e.t < (personal.has(e.type) ? chatMs : otherMs)).slice(-3000);
  }
  saveEventsSoon() {
    if (this.evTimer) return;
    this.evTimer = setTimeout(() => {
      this.evTimer = null;
      this.pruneEvents();
      fs.mkdir(path.dirname(this.eventsFile), { recursive: true }, () => fs.writeFile(this.eventsFile + '.tmp', JSON.stringify(this.events), (err) => { if (!err) fs.rename(this.eventsFile + '.tmp', this.eventsFile, () => {}); }));
    }, 5000);
  }
  flushEvents() {
    if (!this.evTimer) return;
    clearTimeout(this.evTimer); this.evTimer = null;
    try { fs.mkdirSync(path.dirname(this.eventsFile), { recursive: true }); fs.writeFileSync(this.eventsFile, JSON.stringify(this.events)); } catch {}
  }

  setState(s, extra = {}) {
    if (this.state === s) return;
    this.state = s;
    bus.emit('state', this.id, s, extra);
    const w = this.waiters;
    this.waiters = [];
    w.forEach((f) => f(s));
  }
  waitFor(states, timeout = 120e3) {
    return new Promise((resolve) => {
      if (states.includes(this.state)) return resolve(this.state);
      const t = setTimeout(() => resolve(this.state), timeout);
      const f = (s) => {
        if (states.includes(s)) { clearTimeout(t); resolve(s); } else this.waiters.push(f);
      };
      this.waiters.push(f);
    });
  }

  summary() {
    return {
      state: this.state, stats: this.stats, startedAt: this.startedAt, onlineAt: this.onlineAt,
      players: [...this.players.keys()], task: this.task, lastCrash: this.lastCrash,
    };
  }

  // ---------- Vorbereitung ----------
  async prepare() {
    const c = this.cfg;
    await fsp.mkdir(this.dir, { recursive: true });
    if (c.eula) await fsp.writeFile(path.join(this.dir, 'eula.txt'), '# Akzeptiert über CraftDock\neula=true\n');
    if (!c.rconPassword) { c.rconPassword = token(18); db.save(); }
    if (!this.loader.proxy) {
      // Welt-Art einer neuen Welt (nur beim allerersten Start, siehe worldgen.js)
      await require('./worldgen').applyBeforeStart(this).catch((e) => this.panel('Welt-Art konnte nicht gesetzt werden: ' + e.message));
      const changes = {
        'server-port': c.port, 'query.port': c.port,
        'enable-rcon': 'true', 'rcon.port': c.rconPort, 'rcon.password': c.rconPassword,
        'broadcast-rcon-to-ops': 'false',
      };
      if (c.bindIp !== undefined) {
        const ip = require('../core/util').cleanBindIp(c.bindIp);
        if (ip !== c.bindIp) { this.panel(`Ungültige Bind-IP „${c.bindIp}“ entfernt – der Server lauscht auf allen Netzwerkkarten.`); c.bindIp = ip; db.save(); }
        changes['server-ip'] = ip;
      } else {
        // importierte Server ohne eigene Einstellung: nur eine kaputte Zeile leeren, eine echte IP bleibt
        const cur = await props.read(path.join(this.dir, 'server.properties')).catch(() => ({}));
        if (cur && cur['server-ip'] && !require('../core/util').isBindIp(cur['server-ip'])) changes['server-ip'] = '';
      }
      await props.update(path.join(this.dir, 'server.properties'), changes);
    } else {
      await this.patchProxyConfig();
    }
    await require('./addonhooks').beforeStart(this).catch(() => {});
  }
  async patchProxyConfig() {
    const c = this.cfg;
    const host = `${c.bindIp || '0.0.0.0'}:${c.port}`;
    const vt = path.join(this.dir, 'velocity.toml');
    if (fs.existsSync(vt)) {
      const t = await fsp.readFile(vt, 'utf8');
      await fsp.writeFile(vt, t.replace(/^bind\s*=.*$/m, `bind = "${host}"`));
    }
    const bc = path.join(this.dir, 'config.yml');
    if (fs.existsSync(bc) && ['bungeecord', 'waterfall'].includes(c.type)) {
      const t = await fsp.readFile(bc, 'utf8');
      await fsp.writeFile(bc, t.replace(/^(\s*host:\s*).*$/m, `$1${host}`));
    }
  }

  buildArgs() {
    const c = this.cfg;
    const args = [];
    if (c.memoryMin) args.push(`-Xms${c.memoryMin}M`);
    args.push(`-Xmx${c.memoryMax || 2048}M`);
    // Unbekannte -XX-Optionen ignorieren: schützt vor Abbrüchen bei neuen/alten Java-Versionen
    args.push('-XX:+IgnoreUnrecognizedVMOptions');
    args.push(...(FLAG_PRESETS[c.flags || (this.loader.proxy ? 'velocity' : 'aikar')] || []));
    // Feste Zahlen-/Sprachformatierung, damit TPS/MSPT auf jedem System gleich auswertbar sind
    args.push('-Dterminal.jline=false', '-Dterminal.ansi=true', '-Dfile.encoding=UTF-8', '-Duser.language=en', '-Duser.country=US');
    // Zeitzone des Panels für die Uhrzeiten im Server-Log; eigene Java-Optionen stehen dahinter und gewinnen
    const tz = require('../core/timezone').current();
    if (tz) args.push(`-Duser.timezone=${tz}`);
    if (c.jvmArgs) args.push(...c.jvmArgs.split(/\s+/).filter(Boolean));
    const l = c.launch || { jar: 'server.jar' };
    const osArgs = process.platform === 'win32' ? 'win_args.txt' : 'unix_args.txt';
    if (l.args) args.push(...l.args.map((a) => a.replace(/(win|unix)_args.txt$/, osArgs)));
    else args.push('-jar', l.jar);
    if (!this.loader.proxy) args.push('nogui');
    if (c.type === 'velocity') args.push('--port', String(c.port));
    if (c.serverArgs) args.push(...c.serverArgs.split(/\s+/).filter(Boolean));
    return args;
  }

  // ---------- Start / Stop ----------
  async start(by = 'panel') {
    if (this.launching || ['starting', 'online', 'stopping', 'installing'].includes(this.state)) throw new Error('Server läuft bereits oder ist beschäftigt');
    if (this.restoring) throw Object.assign(new Error('Gerade wird ein Backup wiederhergestellt – bitte warten'), { status: 409 });
    if (this.changing) throw Object.assign(new Error('Die Server-Software wird gerade gewechselt – bitte warten'), { status: 409 });
    if (this.removing) throw Object.assign(new Error('Der Server wird gerade gelöscht'), { status: 409 });
    if (!this.cfg.launch) throw new Error('Server-Software ist noch nicht installiert');
    clearTimeout(this.restartT); this.restartT = null;
    // Bis der Prozess läuft, gibt es nichts zu stoppen: stop() setzt dann abortStart, und der Start hört an der nächsten Stelle auf (1.12.3)
    this.launching = true;
    this.abortStart = false;
    let launched;
    this.launchDone = new Promise((r) => { launched = r; });
    const halt = () => { if (this.abortStart) throw Object.assign(new Error('Start abgebrochen'), { aborted: true }); };
    await this.stopSleeper().catch(() => {});
    this.setState('starting');
    this.stopReason = null;
    this.tpsUnsupported = false;
    this.tpsEverOk = false;
    this.lastCrash = null; // alter Crash-Bericht gehört nicht zum neuen Start
    this.failKillT = null;
    this.tpsFails = 0;
    this.players.clear();
    // Schlafmodus: Leerlauf-Zähler bei jedem Start neu beginnen (sonst schläft ein gerade
    // geweckter Server sofort wieder ein, weil noch die alte "leer seit"-Zeit gilt)
    this.emptySince = null;
    this.prevIo = null;
    Object.assign(this.stats, { tps: null, mspt: null, players: 0, ping: null, ioR: null, ioW: null });
    try {
      await this.prepare();
      halt();
      if (this.cfg.pendingUpdate) await require('./manager').applyPendingUpdate(this);
      halt();
      if (this.cfg.javaPath && !fs.existsSync(this.cfg.javaPath) && this.cfg.javaPath !== 'java') { this.panel('Gespeicherter Java-Pfad existiert nicht mehr – nutze automatische Java-Verwaltung.'); this.cfg.javaPath = null; db.save(); }
      const javaBin = await java.resolveFor(this.cfg, (m) => this.panel(m));
      halt();
      const args = this.buildArgs();
      // CPU-Kerne begrenzen (1.7.5): auf Linux per taskset, sonst unverändert
      const run = require('./cpulimit').wrap(this, javaBin, args);
      this.panel(`Starte ${this.loader.name} ${this.cfg.mcVersion || ''} mit ${this.cfg.memoryMax} MB RAM …`);
      if (this.cpuSet) this.panel(`CPU begrenzt auf ${this.cpuSet.length} Kerne (Nr. ${this.cpuSet.join(', ')})`);
      this.startedAt = Date.now();
      this.onlineAt = null;
      const proc = spawn(run.bin, run.args, { cwd: this.dir, windowsHide: true, env: { ...process.env, TERM: 'xterm-256color' } });
      this.proc = proc;
      this.zone = require('../core/timezone').effective(); // Zeitzone, mit der dieser Server läuft
      if (this.cfg.needsRestart) { this.cfg.needsRestart = null; db.save(); } // jeder Start erledigt den Hinweis, auch per Zeitplan
      this.event('start', { by });
      let partial = { out: '', err: '' };
      const handle = (kind) => (d) => {
        const text = partial[kind] + String(d);
        const lines = text.split(/\r?\n/);
        partial[kind] = lines.pop();
        for (const l of lines) if (l.length) this.onLine(l, kind === 'err' ? 'err' : 'out');
      };
      proc.stdout.on('data', handle('out'));
      proc.stderr.on('data', handle('err'));
      proc.on('error', (e) => { this.panel('Prozessfehler: ' + e.message); });
      proc.on('close', (code) => this.onExit(code));
      proc.stdin.on('error', () => {});
      this.startMonitors();
      // Fallback: falls "Done" nie erkannt wird, nach 5 min trotzdem als online werten, wenn Port antwortet
      this.timers.push(setTimeout(() => this.state === 'starting' && this.checkOnlineByPing(), 30e3));
    } catch (e) {
      this.panel(e.aborted ? 'Start abgebrochen' : 'Start fehlgeschlagen: ' + e.message);
      this.setState('offline');
      if (!e.aborted) throw e;
    } finally {
      this.launching = false;
      launched();
    }
  }

  async checkOnlineByPing() {
    try {
      await ping('127.0.0.1', this.cfg.port, 3000);
      if (this.state === 'starting') this.markOnline();
    } catch {
      if (this.state === 'starting') this.timers.push(setTimeout(() => this.checkOnlineByPing(), 15e3));
    }
  }

  markOnline(secs) {
    this.onlineAt = Date.now();
    this.emptySince = null;
    this.setState('online');
    const took = secs || ((this.onlineAt - this.startedAt) / 1000).toFixed(1);
    this.event('online', { took: Number(took) });
    this.stats.startupTime = Number(took);
    this.panel(`Server ist online ✓ (Startzeit ${took}s)`);
    this.connectRcon();
    // Bungee/Waterfall erzeugen ihre Config erst beim ersten Start -> Port anpassen und einmal neu starten
    if (['bungeecord', 'waterfall', 'velocity'].includes(this.cfg.type) && !this.cfg.proxyPatched) {
      this.cfg.proxyPatched = true; db.save();
      this.patchProxyConfig().then(() => { this.panel('Proxy-Port wurde eingerichtet – starte einmal neu.'); this.restart('system'); });
    }
    require('./manager').afterOnline(this).catch(() => {});
  }

  onLine(line, kind) {
    this.log(line, kind);
    const s = strip(line);
    let m;
    if (this.state === 'starting') {
      if ((m = s.match(/Done \(([\d.,]+)s\)!/))) this.markOnline(Number(m[1].replace(',', '.')));
      else if (/Listening on \/|Listening on 0\.0\.0\.0|Enabled plugin/.test(s) && this.loader.proxy) setTimeout(() => this.state === 'starting' && this.markOnline(), 800);
    }
    if ((m = s.match(/:\s(?:\[[^\]]*\]\s)?([A-Za-z0-9_.]{2,16}) joined the game/))) this.playerJoin(m[1]);
    else if ((m = s.match(/:\s(?:\[[^\]]*\]\s)?([A-Za-z0-9_.]{2,16}) left the game/))) this.playerLeave(m[1]);
    else if ((m = s.match(/Can't keep up!.*?Running (\d+)ms or (\d+) ticks behind/))) this.event('lag', { ms: Number(m[1]), ticks: Number(m[2]) });
    else if ((m = s.match(/<([A-Za-z0-9_.]{2,16})> (.*)$/))) this.event('chat', { player: m[1], msg: m[2].slice(0, 300) });
    else if ((m = s.match(/:\s([A-Za-z0-9_.]{2,16}) (was slain|was shot|drowned|fell|burned|blew up|died|was killed|hit the ground|tried to swim|went up in flames|starved|suffocated|was blown up|was squashed|withered away|froze)(.*)$/))) this.event('death', { player: m[1], msg: (m[2] + m[3]).slice(0, 200) });
    else if ((m = s.match(/([A-Za-z0-9_.]{2,16}) has (made the advancement|completed the challenge|reached the goal) \[(.+)\]/))) this.event('advancement', { player: m[1], name: m[3] });
    if (/Saved the game|Saved the world|ThreadedAnvilChunkStorage.*All.*saved/i.test(s)) bus.emit('saved:' + this.id);
    // Forge 1.20.1 meldet beim Laden "Failed to start the minecraft server", beendet sich aber manchmal nicht
    // (Prozess hängt). Dann nach 15 s selbst beenden – ohne Stopp-Grund, damit der Crash-Doktor analysiert.
    if (this.state === 'starting' && !this.failKillT && /Failed to start the minecraft server|Preparing crash report with UUID/i.test(s)) {
      this.failKillT = setTimeout(() => {
        if (this.proc && this.state === 'starting') {
          this.panel('Start ist fehlgeschlagen und der Prozess hängt – CraftDock beendet ihn, der Crash-Doktor sieht sich die Ursache an …');
          try { this.proc.kill('SIGKILL'); } catch {}
        }
      }, 15000);
      this.timers.push(this.failKillT);
    }
  }

  playerJoin(name) {
    if (this.players.has(name)) return;
    this.players.set(name, { since: Date.now() });
    this.stats.players = this.players.size;
    this.emptySince = null;
    this.event('join', { player: name });
    const rec = this.playerRecord(name);
    rec.last = Date.now(); rec.sessions = (rec.sessions || 0) + 1; rec.online = true;
    db.save();
  }
  playerLeave(name) {
    const p = this.players.get(name);
    if (!p) return;
    this.players.delete(name);
    this.stats.players = this.players.size;
    if (!this.players.size) this.emptySince = Date.now();
    const dur = Date.now() - p.since;
    this.event('leave', { player: name, duration: dur });
    const rec = this.playerRecord(name);
    rec.playtime = (rec.playtime || 0) + dur; rec.last = Date.now(); rec.online = false;
    db.save();
  }
  playerRecord(name) {
    const all = (db.data.players[this.id] = db.data.players[this.id] || {});
    return (all[name] = all[name] || { first: Date.now(), playtime: 0, sessions: 0 });
  }

  async onExit(code) {
    this.clearMonitors();
    const wasStopping = this.state === 'stopping' || this.stopReason;
    for (const n of [...this.players.keys()]) this.playerLeave(n);
    this.proc = null;
    if (this.rcon) { this.rcon.close(); this.rcon = null; }
    Object.assign(this.stats, { cpu: 0, mem: 0, tps: null, mspt: null, players: 0 });
    // Ordentliches Ende nur, wenn gewollt gestoppt oder nach erfolgreichem Start mit Code 0 beendet (z. B. /stop).
    // Endet der Prozess VOR dem Online-Gehen ohne Stopp-Auftrag, ist der Start fehlgeschlagen – auch bei Code 0
    // (NeoForge/Forge beenden sich bei "Mod failed to load" ordentlich) → wie ein Absturz analysieren.
    if (wasStopping || (code === 0 && this.onlineAt)) {
      this.panel(`Server gestoppt${code ? ' (Code ' + code + ')' : ''}.`);
      this.event('stop', { code, reason: this.stopReason });
      this.setState('offline');
      if (this.stopReason === 'sleep') this.startSleeper();
      if (this.stopReason === 'restart') { this.stopReason = null; this.restartT = setTimeout(() => { this.restartT = null; this.start('restart').catch(() => {}); }, 1500); }
      return;
    }
    // Absturz
    this.panel(this.onlineAt ? `Server ist abgestürzt (Exit-Code ${code}).` : `Start fehlgeschlagen (Exit-Code ${code}) – der Crash-Doktor sieht sich die Ursache an.`);
    const recent = this.console.slice(-250).map((e) => strip(e.line));
    this.lastCrash = await crash.analyze(recent, this.dir, this.startedAt, { modServer: ['mods', 'both'].includes(this.loader.addonKind) });
    this.lastCrash.code = code;
    this.event('crash', { code, title: this.lastCrash.findings[0] && this.lastCrash.findings[0].title });
    this.setState('crashed');
    const now = Date.now();
    this.crashTimes = this.crashTimes.filter((t) => now - t < 10 * 60e3).concat(now);
    const upFor = now - (this.startedAt || now);
    if (this.cfg.autoRestart !== false && this.onlineAt && upFor > 60e3 && this.crashTimes.length <= 3) {
      const delay = 5000 * this.crashTimes.length;
      this.panel(`Automatischer Neustart in ${delay / 1000}s (Versuch ${this.crashTimes.length}/3) …`);
      setTimeout(() => this.state === 'crashed' && this.start('auto-restart').catch(() => {}), delay);
    } else if (this.crashTimes.length > 3) {
      this.panel('Zu viele Abstürze in kurzer Zeit – automatischer Neustart pausiert.');
    }
  }

  sendRaw(cmd) {
    if (!this.proc || !this.proc.stdin.writable) throw new HttpError(409, 'Server läuft nicht');
    this.proc.stdin.write(cmd + '\n');
  }
  command(cmd, user) {
    cmd = String(cmd).replace(/^\//, '').replace(/[\r\n]/g, '');
    if (!cmd) return;
    this.sendRaw(cmd);
    this.log(`${user ? user + ' ' : ''}> ${cmd}`, 'cmd');
  }

  stopCommand() {
    if (this.cfg.type === 'velocity') return 'shutdown';
    if (['bungeecord', 'waterfall'].includes(this.cfg.type)) return 'end';
    return 'stop';
  }
  // Läuft der Server oder ist er gerade auf dem Weg dahin (Start läuft an, Neustart steht an)?
  get active() { return !!(this.proc || this.launching || this.restartT); }
  async stop(reason = 'manual', timeoutMs = 90e3) {
    clearTimeout(this.restartT); this.restartT = null; // Neustart zwischen „aus“ und „an“
    if (this.launching && !this.proc) {
      if (!this.abortStart) this.panel('Start wird abgebrochen …');
      this.abortStart = true;
      return this.launchDone;
    }
    if (this.state === 'sleeping') { await this.stopSleeper(); this.setState('offline'); return; }
    if (!this.proc) { if (this.state === 'crashed') this.setState('offline'); return; }
    if (this.state === 'stopping') {
      // Der letzte Wunsch zählt: „Stopp“ nach „Neustart“ lässt den Server aus (1.12.3) und umgekehrt
      if (reason !== 'restart' && ['restart', 'sleep'].includes(this.stopReason)) {
        if (this.stopReason === 'restart') this.panel('Neustart abgebrochen – der Server bleibt aus');
        this.stopReason = reason;
      } else if (reason === 'restart' && ['manual', 'schedule'].includes(this.stopReason)) this.stopReason = reason;
      return this.waitFor(['offline', 'crashed']);
    }
    this.stopReason = reason;
    this.setState('stopping');
    this.panel('Stoppe Server …');
    try { this.sendRaw(this.stopCommand()); } catch {}
    const proc = this.proc;
    const t = setTimeout(() => {
      if (this.proc === proc) { this.panel('Server reagiert nicht – Prozess wird beendet.'); proc.kill('SIGKILL'); }
    }, timeoutMs);
    await this.waitFor(['offline', 'crashed'], timeoutMs + 10e3);
    clearTimeout(t);
  }
  kill() {
    if (!this.proc) { if (this.launching || this.restartT) this.stop('kill').catch(() => {}); return; }
    this.stopReason = 'kill';
    this.panel('Prozess wird hart beendet (Kill).');
    this.proc.kill('SIGKILL');
  }
  async restart(by = 'panel') {
    if (!this.proc) return this.start(by);
    await this.stop('restart');
  }

  // ---------- Überwachung ----------
  startMonitors() {
    this.clearMonitors();
    const every = (ms, fn) => { const t = setInterval(() => fn().catch(() => {}), ms); t.unref(); this.timers.push(t); };
    every(2000, async () => {
      if (!this.proc) return;
      const u = await pidusage(this.proc.pid);
      this.stats.cpu = +(u.cpu / require('os').cpus().length).toFixed(1);
      this.stats.cpuRaw = u.cpu;
      this.stats.mem = u.memory;
      await this.pollIo();
      this.metrics.push({ cpu: this.stats.cpu, mem: u.memory / 1048576, tps: this.stats.tps, mspt: this.stats.mspt, players: this.stats.players, ping: this.stats.ping, ioR: this.stats.ioR, ioW: this.stats.ioW });
      bus.emit('stats', this.id, this.stats);
    });
    // TPS: jede Sekunde, solange jemand die Server-Seite offen hat, sonst alle 5 Sekunden.
    // Live-Werte bleiben im Arbeitsspeicher – auf die Platte kommen nur Minutenwerte.
    let tick = 0;
    every(1000, async () => {
      const watched = require('../web/ws').watching(this.id);
      if (!watched && tick++ % 5) return;
      await this.pollTps();
      if (watched && this.state === 'online') bus.emit('stats', this.id, this.stats);
    });
    every(10000, () => this.pollPing());
    every(15000, () => this.pollPlayers());
    every(30000, () => this.checkSleep());
  }
  clearMonitors() {
    for (const t of this.timers) { clearInterval(t); clearTimeout(t); }
    this.timers = [];
    pidusage.clear && pidusage.clear();
  }

  async connectRcon() {
    if (this.loader.proxy || this.rconConnecting) return;
    this.rconConnecting = true;
    try {
      for (let i = 0; i < 6 && this.state === 'online'; i++) {
        try {
          const rcon = await new Rcon('127.0.0.1', this.cfg.rconPort, this.cfg.rconPassword).connect();
          this.rcon = rcon;
          rcon.sock.on('close', () => { if (this.rcon === rcon) this.rcon = null; });
          this.rconConnecting = false;
          this.pollTps(); this.pollPlayers();
          return;
        } catch { await sleep(3000); }
      }
    } finally { this.rconConnecting = false; }
  }
  async rconCmd(cmd, timeout) {
    if (!this.rcon) return null;
    // Dezimalkommas (z. B. "0,1") in Punkte umwandeln – unabhängig von der Server-Sprache
    try { return strip(await this.rcon.command(cmd, timeout)).replace(/(\d),(\d)/g, '$1.$2'); } catch { return null; }
  }

  tpsMode() {
    let m = this.loader.tps;
    if (m === 'tick' && this.cfg.mcVersion && /^1\./.test(this.cfg.mcVersion) && cmpVersion(this.cfg.mcVersion, '1.20.3') < 0) m = 'none';
    if (this.cfg.type === 'arclight') m = /neoforge/.test(this.cfg.build || '') ? 'neoforge' : /forge/.test(this.cfg.build || '') ? 'forge' : 'paper';
    return m;
  }
  // Datenträger-I/O des Server-Prozesses (Linux: /proc/<pid>/io, gehört demselben Benutzer)
  async pollIo() {
    if (process.platform !== 'linux' || !this.proc) return;
    try {
      const t = await fsp.readFile(`/proc/${this.proc.pid}/io`, 'utf8');
      const r = Number((t.match(/^read_bytes:\s*(\d+)/m) || [])[1] || 0);
      const w = Number((t.match(/^write_bytes:\s*(\d+)/m) || [])[1] || 0);
      const now = Date.now();
      if (this.prevIo) {
        const dt = (now - this.prevIo.t) / 1000;
        this.stats.ioR = Math.max(0, (r - this.prevIo.r) / dt);
        this.stats.ioW = Math.max(0, (w - this.prevIo.w) / dt);
      }
      this.stats.ioReadTotal = r;
      this.stats.ioWriteTotal = w;
      this.prevIo = { r, w, t: now };
    } catch {}
  }

  async pollTps() {
    if (this.state !== 'online' || this.tpsUnsupported || this.tpsBusy) return;
    // RCON-Verbindung verloren? Neu verbinden statt die TPS einzufrieren
    if (!this.rcon) { if (!this.rconConnecting) this.connectRcon(); return; }
    this.tpsBusy = true;
    try { await this.pollTpsNow(); } finally { this.tpsBusy = false; }
  }
  async pollTpsNow() {
    const mode = this.tpsMode();
    let tps = null, mspt = null;
    if (mode === 'paper' || mode === 'folia' || mode === 'auto') {
      const r = await this.rconCmd('tps', 4000);
      if (r) {
        let m = r.match(/Median Region TPS:\s*([\d.]+)/i) || r.match(/TPS from last[^:]*:\s*\*?([\d.]+)/i) || r.match(/TPS[^\d]*([\d.]+)/i);
        if (m) tps = Number(m[1]);
        const um = r.match(/(?:Median|Lowest) Region MSPT:\s*([\d.]+)/i);
        if (um) mspt = Number(um[1]);
      }
      if (mode !== 'folia') {
        const r2 = await this.rconCmd('mspt', 4000);
        const m2 = r2 && r2.match(/([\d.]+)\/([\d.]+)\/([\d.]+)/);
        if (m2) {
          mspt = Number(m2[1]);
          // Paper meldet TPS nur als 1-Minuten-Schnitt – für eine Live-Anzeige aus dem 5-Sekunden-MSPT rechnen
          // (bis 50 ms pro Tick schafft der Server volle 20 TPS)
          if (mspt > 0) tps = Math.min(20, 1000 / mspt);
        }
      }
      if (tps == null && mode === 'auto') {
        const r3 = await this.rconCmd('tick query', 4000);
        const a = r3 && r3.match(/Average time per tick:\s*([\d.]+)\s*ms/i);
        if (a) { mspt = Number(a[1]); tps = Math.min(20, 1000 / Math.max(mspt, 50 / 1000 * 1000 / 20)); }
      }
    } else if (mode === 'forge' || mode === 'neoforge') {
      const r = await this.rconCmd(mode + ' tps', 4000);
      if (r) {
        const m = r.match(/Overall:?\s*(?:Mean tick time:\s*([\d.]+)\s*ms\.?\s*Mean TPS:\s*([\d.]+)|([\d.]+)\s*TPS\s*\(([\d.]+)\s*ms)/i);
        if (m) {
          if (m[1]) { mspt = Number(m[1]); tps = Number(m[2]); } else { tps = Number(m[3]); mspt = Number(m[4]); }
        }
      }
    } else if (mode === 'tick') {
      const r = await this.rconCmd('tick query', 4000);
      if (r) {
        const a = r.match(/Average time per tick:\s*([\d.]+)\s*ms/i);
        const t = r.match(/Target tick rate:\s*([\d.]+)/i);
        if (a) {
          mspt = Number(a[1]);
          const target = t ? Number(t[1]) : 20;
          tps = Math.min(target, mspt > 0 ? 1000 / mspt : target);
        }
      }
    }
    if (tps == null && mspt == null) {
      this.tpsFails = (this.tpsFails || 0) + 1;
      // Abschalten nur, wenn der Server noch NIE TPS geliefert hat (Befehl gibt es nicht).
      // Hat er schon geantwortet, ist eine fehlende Antwort meist starker Lag → weiter abfragen.
      if (!this.tpsEverOk && this.tpsFails > 5) this.tpsUnsupported = true;
      // Keinen alten Wert stehen lassen: nach ~3 s ohne Antwort „unbekannt“ anzeigen statt z. B. 20
      if (this.tpsEverOk && this.tpsFails >= 3) { this.stats.tps = null; this.stats.mspt = null; this.stats.tpsNoAnswer = true; }
      return;
    }
    this.tpsFails = 0;
    this.tpsEverOk = true;
    this.stats.tpsNoAnswer = false;
    this.stats.tps = tps != null ? +tps.toFixed(2) : null;
    this.stats.mspt = mspt != null ? +mspt.toFixed(2) : null;
  }

  async pollPing() {
    if (this.state !== 'online') return;
    try {
      const r = await ping('127.0.0.1', this.cfg.port, 4000);
      this.stats.ping = r.latency;
      this.stats.maxPlayers = r.players ? r.players.max : 0;
      this.stats.version = r.version ? r.version.name : '';
      this.stats.motd = r.motd;
      this.stats.favicon = r.favicon;
      if (this.loader.proxy && r.players) this.stats.players = r.players.online;
    } catch { this.stats.ping = null; }
  }

  async pollPlayers() {
    if (this.state !== 'online' || !this.rcon) return;
    const r = await this.rconCmd('list');
    if (!r) return;
    const m = r.match(/There are (\d+)(?: of a max of |\/)(\d+) players online:?\s*([\s\S]*)$/i);
    if (!m) return;
    this.stats.maxPlayers = Number(m[2]);
    const names = m[3].split(/[,\n]/).map((x) => x.replace(/\[[^\]]*\]/g, '').replace(/.*:\s*/, '').trim()).filter((x) => /^[A-Za-z0-9_.]{2,16}$/.test(x));
    const set = new Set(names);
    for (const n of names) if (!this.players.has(n)) this.playerJoin(n);
    for (const n of [...this.players.keys()]) if (!set.has(n)) this.playerLeave(n);
    this.stats.players = this.players.size;
  }

  // ---------- Schlafmodus ----------
  async checkSleep() {
    const s = this.cfg.sleep;
    if (!s || !s.enabled || this.state !== 'online' || this.loader.proxy) return;
    if (this.players.size) { this.emptySince = null; return; }
    if (!this.emptySince) this.emptySince = Date.now();
    // Schonfrist nach dem Hochfahren: mindestens die eingestellte Zeit, aber nie unter 5 Minuten –
    // damit man nach dem Aufwecken in Ruhe beitreten kann
    const idleMs = (s.idleMinutes || 10) * 60e3;
    if (this.onlineAt && Date.now() - this.onlineAt < Math.max(idleMs, 5 * 60e3)) return;
    if (Date.now() - this.emptySince >= idleMs) {
      this.panel(`Niemand online seit ${s.idleMinutes || 10} Minuten – Server geht schlafen 💤`);
      this.event('sleep');
      await this.stop('sleep');
    }
  }
  async startSleeper() {
    try {
      const motd = (this.cfg.sleep && this.cfg.sleep.motd) || '§7💤 Server schläft – §abetreten zum Aufwecken!';
      this.sleeper = await sleepListener({
        port: this.cfg.port, host: this.cfg.bindIp || '0.0.0.0', motd,
        kickMessage: '§a' + require('../core/i18n').tr('Server wird gestartet!') + '\n§7' + require('../core/i18n').tr('Bitte in ca. 30–60 Sekunden erneut verbinden.'),
        onWake: (name) => {
          this.panel(`${name || 'Ein Spieler'} weckt den Server auf ☀️`);
          this.event('wake', { player: name });
          this.start('wake-on-join').catch(() => {});
        },
      });
      this.cfg.sleepOnBoot = true; // nach einem Neustart des Panels weiterschlafen (und per Beitritt aufwachen)
      db.save();
      this.setState('sleeping');
    } catch (e) {
      this.panel('Schlafmodus-Listener konnte nicht starten: ' + e.message);
    }
  }
  async stopSleeper(keep = false) {
    if (!keep && this.cfg.sleepOnBoot) { this.cfg.sleepOnBoot = false; db.save(); }
    if (!this.sleeper) return;
    await new Promise((r) => this.sleeper.close(() => r()));
    this.sleeper = null;
  }
}

module.exports = { Instance, FLAG_PRESETS, strip };
