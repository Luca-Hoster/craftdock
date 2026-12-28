'use strict';
// Zeitreihen: Live-Puffer (hohe Auflösung, 30 min) + Minuten-Aggregate (7 Tage, persistent).
const fs = require('fs');
const path = require('path');
const P = require('./paths');

const LIVE_MAX = 900;       // ~30 min bei 2 s
const HIST_MAX = 7 * 1440;  // 7 Tage Minutenwerte
const stores = new Map();

class MetricStore {
  constructor(name, fields) {
    this.name = name;
    this.fields = fields;
    this.live = [];
    this.hist = [];
    this.bucket = null;
    this.file = path.join(P.metrics, name.replace(/[^\w.-]/g, '_') + '.json');
    try {
      const j = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      if (JSON.stringify(j.fields) === JSON.stringify(fields)) this.hist = j.hist || [];
      else if (Array.isArray(j.fields)) {
        // Neue Messwerte hinzugekommen: alten Verlauf übernehmen (fehlende Werte = leer)
        const idx = fields.map((f) => j.fields.indexOf(f));
        this.hist = (j.hist || []).map((r) => [r[0], ...idx.map((i) => (i >= 0 ? r[i + 1] : null))]);
      }
    } catch {}
    stores.set(name, this);
  }
  push(values, t = Date.now()) {
    const row = [t, ...this.fields.map((f) => (values[f] == null || Number.isNaN(values[f]) ? null : +(+values[f]).toFixed(3)))];
    this.live.push(row);
    if (this.live.length > LIVE_MAX) this.live.shift();
    const minute = Math.floor(t / 60e3) * 60e3;
    if (!this.bucket || this.bucket.t !== minute) {
      this.closeBucket();
      this.bucket = { t: minute, sums: this.fields.map(() => 0), counts: this.fields.map(() => 0), max: this.fields.map(() => null) };
    }
    row.slice(1).forEach((v, i) => {
      if (v == null) return;
      this.bucket.sums[i] += v;
      this.bucket.counts[i]++;
      if (this.bucket.max[i] == null || v > this.bucket.max[i]) this.bucket.max[i] = v;
    });
    return row;
  }
  closeBucket() {
    if (!this.bucket) return;
    const b = this.bucket;
    this.hist.push([b.t, ...b.sums.map((s, i) => (b.counts[i] ? +(s / b.counts[i]).toFixed(3) : null))]);
    if (this.hist.length > HIST_MAX) this.hist.splice(0, this.hist.length - HIST_MAX);
    this.bucket = null;
  }
  latest() {
    const r = this.live[this.live.length - 1];
    if (!r) return null;
    return Object.fromEntries(this.fields.map((f, i) => [f, r[i + 1]]));
  }
  query(range = '15m') {
    const ms = { '5m': 5 * 60e3, '15m': 15 * 60e3, '30m': 30 * 60e3, '1h': 3600e3, '6h': 6 * 3600e3, '24h': 864e5, '7d': 7 * 864e5 }[range] || 15 * 60e3;
    const since = Date.now() - ms;
    let rows;
    if (ms <= 30 * 60e3) rows = this.live.filter((r) => r[0] >= since);
    else rows = this.hist.filter((r) => r[0] >= since).concat(this.live.filter((r) => r[0] >= Date.now() - 60e3).slice(-1));
    // Auf max. ~500 Punkte ausdünnen (Mittelwerte)
    const maxPts = 500;
    if (rows.length > maxPts) {
      const step = Math.ceil(rows.length / maxPts);
      const out = [];
      for (let i = 0; i < rows.length; i += step) {
        const chunk = rows.slice(i, i + step);
        out.push([chunk[0][0], ...this.fields.map((_, fi) => {
          const vals = chunk.map((c) => c[fi + 1]).filter((v) => v != null);
          return vals.length ? +(vals.reduce((a, b) => a + b, 0) / vals.length).toFixed(3) : null;
        })]);
      }
      rows = out;
    }
    return { fields: this.fields, rows };
  }
  persist() {
    try {
      fs.writeFileSync(this.file + '.tmp', JSON.stringify({ fields: this.fields, hist: this.hist }));
      fs.renameSync(this.file + '.tmp', this.file);
    } catch {}
  }
  // Server gelöscht: nicht weiter mitschreiben. Die Datei bleibt, solange er im Papierkorb liegt (danach leftovers.js)
  close() {
    this.persist();
    if (stores.get(this.name) === this) stores.delete(this.name);
  }
}

function persistAll() { for (const s of stores.values()) s.persist(); }
// Live-Werte bleiben nur im Arbeitsspeicher; auf die Platte kommen nur Minutenwerte, und das
// nur alle 15 Minuten (schont SSDs). Beim Beenden wird zusätzlich gespeichert (app.js).
setInterval(persistAll, 15 * 60e3).unref();

module.exports = { MetricStore, persistAll, stores };
