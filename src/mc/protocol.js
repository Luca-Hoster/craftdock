'use strict';
// Minecraft-Netzwerkprotokoll: RCON-Client, Server-List-Ping und ein kleiner
// "Schlafmodus"-Listener, der Spieler beim Verbinden den Server aufwecken lässt.
const net = require('net');

// ---------- VarInt ----------
function writeVarInt(v) {
  const out = [];
  do {
    let b = v & 0x7f;
    v >>>= 7;
    if (v !== 0) b |= 0x80;
    out.push(b);
  } while (v !== 0);
  return Buffer.from(out);
}
function readVarInt(buf, off = 0) {
  let val = 0, shift = 0, b;
  do {
    if (off >= buf.length) return null;
    b = buf[off++];
    val |= (b & 0x7f) << shift;
    shift += 7;
    if (shift > 35) throw new Error('VarInt zu groß');
  } while (b & 0x80);
  return { value: val, size: off };
}
const mcString = (s) => { const b = Buffer.from(s, 'utf8'); return Buffer.concat([writeVarInt(b.length), b]); };
const packet = (id, ...parts) => { const body = Buffer.concat([writeVarInt(id), ...parts]); return Buffer.concat([writeVarInt(body.length), body]); };

// ---------- Server List Ping ----------
function ping(host, port, timeout = 4000) {
  return new Promise((resolve, reject) => {
    const start = Date.now();
    const sock = net.connect({ host, port });
    let buf = Buffer.alloc(0);
    const done = (err, val) => { sock.destroy(); clearTimeout(t); err ? reject(err) : resolve(val); };
    const t = setTimeout(() => done(new Error('Timeout')), timeout);
    sock.on('error', (e) => done(e));
    sock.on('connect', () => {
      const port16 = Buffer.alloc(2); port16.writeUInt16BE(port);
      sock.write(packet(0x00, writeVarInt(767), mcString(host), port16, writeVarInt(1)));
      sock.write(packet(0x00));
    });
    sock.on('data', (d) => {
      buf = Buffer.concat([buf, d]);
      const len = readVarInt(buf);
      if (!len || buf.length < len.size + len.value) return;
      const id = readVarInt(buf, len.size);
      const sl = readVarInt(buf, id.size);
      const json = buf.slice(sl.size, sl.size + sl.value).toString('utf8');
      try {
        const j = JSON.parse(json);
        done(null, { latency: Date.now() - start, version: j.version, players: j.players, motd: j.description, favicon: j.favicon });
      } catch (e) { done(e); }
    });
  });
}

// ---------- RCON ----------
class Rcon {
  constructor(host, port, password) {
    Object.assign(this, { host, port, password });
    this.sock = null; this.reqId = 1; this.pending = new Map(); this.buf = Buffer.alloc(0); this.authed = false;
  }
  connect(timeout = 5000) {
    return new Promise((resolve, reject) => {
      const sock = net.connect({ host: this.host, port: this.port });
      this.sock = sock;
      const t = setTimeout(() => { sock.destroy(); reject(new Error('RCON Timeout')); }, timeout);
      sock.on('error', (e) => { clearTimeout(t); this.close(); reject(e); });
      sock.on('close', () => this.close());
      sock.on('data', (d) => this.onData(d));
      sock.on('connect', async () => {
        try {
          const r = await this.send(this.password, 3);
          clearTimeout(t);
          if (r.id === -1) throw new Error('RCON-Passwort falsch');
          this.authed = true;
          resolve(this);
        } catch (e) { clearTimeout(t); reject(e); }
      });
    });
  }
  onData(d) {
    this.buf = Buffer.concat([this.buf, d]);
    while (this.buf.length >= 4) {
      const len = this.buf.readInt32LE(0);
      if (this.buf.length < 4 + len) break;
      const id = this.buf.readInt32LE(4);
      const body = this.buf.slice(12, 4 + len - 2).toString('utf8');
      this.buf = this.buf.slice(4 + len);
      // Bei Auth-Fehler kommt id -1 – dann die Anmelde-Anfrage auflösen. Andere unbekannte IDs sind
      // verspätete Antworten auf bereits abgelaufene Anfragen und werden verworfen (sonst landen alte
      // Werte – z. B. TPS von vor dem Lag – bei der falschen, neuen Anfrage).
      let key = id;
      if (!this.pending.has(id)) {
        key = id === -1 ? [...this.pending.entries()].find(([, v]) => v.type === 3)?.[0] : undefined;
      }
      const p = key !== undefined ? this.pending.get(key) : null;
      if (p) {
        if (p.type === 3) { this.pending.delete(key); p.resolve({ id, body }); }
        else {
          p.body += body;
          clearTimeout(p.flush);
          // Große Antworten kommen in mehreren Paketen – kurz sammeln
          p.flush = setTimeout(() => { this.pending.delete(key); p.resolve({ id, body: p.body }); }, 40);
        }
      }
    }
  }
  send(body, type = 2, timeoutMs = 8000) {
    return new Promise((resolve, reject) => {
      if (!this.sock || this.sock.destroyed) return reject(new Error('RCON nicht verbunden'));
      const id = this.reqId++;
      const b = Buffer.from(body, 'utf8');
      const pkt = Buffer.alloc(14 + b.length);
      pkt.writeInt32LE(10 + b.length, 0);
      pkt.writeInt32LE(id, 4);
      pkt.writeInt32LE(type, 8);
      b.copy(pkt, 12);
      const t = setTimeout(() => { this.pending.delete(id); reject(new Error('RCON Antwort-Timeout')); }, timeoutMs);
      this.pending.set(id, { type, body: '', resolve: (v) => { clearTimeout(t); resolve(v); } });
      this.sock.write(pkt);
    });
  }
  async command(cmd, timeoutMs) { return (await this.send(cmd, 2, timeoutMs)).body; }
  close() {
    this.authed = false;
    if (this.sock) this.sock.destroy();
    this.sock = null;
    for (const p of this.pending.values()) p.resolve({ id: -2, body: '' });
    this.pending.clear();
  }
}

// ---------- Schlafmodus-Listener (Wake on Join) ----------
// Beantwortet Pings mit einer "schläft"-MOTD. Versucht jemand beizutreten, wird onWake()
// ausgelöst und der Spieler bekommt eine freundliche Nachricht.
function sleepListener({ port, host, motd, kickMessage, version = 'Schläft 💤', onWake, onPing }) {
  const server = net.createServer((sock) => {
    let buf = Buffer.alloc(0);
    let state = 0;
    sock.setTimeout(5000, () => sock.destroy());
    sock.on('error', () => {});
    sock.on('data', (d) => {
      buf = Buffer.concat([buf, d]);
      for (;;) {
        let len;
        try { len = readVarInt(buf); } catch { return sock.destroy(); }
        if (!len || buf.length < len.size + len.value) return;
        const pkt = buf.slice(len.size, len.size + len.value);
        buf = buf.slice(len.size + len.value);
        const pid = readVarInt(pkt);
        if (!pid) return sock.destroy();
        if (state === 0 && pid.value === 0x00) {
          // Handshake: protocol, host, port, nextState
          const proto = readVarInt(pkt, pid.size);
          const hl = readVarInt(pkt, proto.size);
          const next = readVarInt(pkt, hl.size + hl.value + 2);
          state = next ? next.value : 1;
          sock.protocol = proto.value;
        } else if (state === 1 && pid.value === 0x00) {
          onPing && onPing();
          const status = { version: { name: version, protocol: -1 }, players: { max: 0, online: 0 }, description: { text: motd } };
          sock.write(packet(0x00, mcString(JSON.stringify(status))));
        } else if (state === 1 && pid.value === 0x01) {
          sock.write(packet(0x01, pkt.slice(pid.size)));
          sock.end();
        } else if (state === 2 || state === 3) {
          // Login-Start -> Disconnect mit Nachricht, Server starten
          let name = '';
          try { const nl = readVarInt(pkt, pid.size); name = pkt.slice(nl.size, nl.size + nl.value).toString('utf8'); } catch {}
          sock.write(packet(0x00, mcString(JSON.stringify({ text: kickMessage }))));
          sock.end();
          onWake && onWake(name);
          return;
        }
      }
    });
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host || '0.0.0.0', () => resolve(server));
  });
}

module.exports = { ping, Rcon, sleepListener };
