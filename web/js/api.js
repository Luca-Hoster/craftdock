// REST-Client + Live-WebSocket
export class ApiError extends Error {
  constructor(status, message, data) { super(message); this.status = status; this.data = data; }
}

async function request(method, url, body, opts = {}) {
  const headers = { 'X-CraftDock': '1', ...(opts.headers || {}) };
  let payload = body;
  if (body !== undefined && !(body instanceof Blob) && !(body instanceof File) && !(body instanceof ArrayBuffer) && typeof body !== 'string') {
    headers['Content-Type'] = 'application/json';
    payload = JSON.stringify(body);
  }
  let res;
  try {
    res = await fetch('/api' + url, { method, headers, body: payload, credentials: 'same-origin', signal: opts.signal });
  } catch (e) {
    if (e.name === 'AbortError') throw e;
    throw new ApiError(0, 'Keine Verbindung zum Panel');
  }
  const ct = res.headers.get('content-type') || '';
  const data = ct.includes('application/json') ? await res.json().catch(() => null) : null;
  if (!res.ok) {
    if (res.status === 401 && !url.startsWith('/auth/')) window.dispatchEvent(new CustomEvent('cd:unauthorized'));
    throw new ApiError(res.status, (data && data.error) || `Fehler ${res.status}`, data);
  }
  return data;
}

export const api = {
  get: (u, o) => request('GET', u, undefined, o),
  post: (u, b, o) => request('POST', u, b ?? {}, o),
  put: (u, b, o) => request('PUT', u, b ?? {}, o),
  patch: (u, b, o) => request('PATCH', u, b ?? {}, o),
  del: (u, b, o) => request('DELETE', u, b, o),
  // Upload mit Fortschritt (XHR, da fetch keinen Upload-Fortschritt kennt)
  // stallMs: fließt so lange nichts (weder Daten hoch noch Antwort zurück), wird abgebrochen statt ewig zu warten
  upload(url, file, onProgress, headers = {}, { stallMs = 0 } = {}) {
    return new Promise((resolve, reject) => {
      const x = new XMLHttpRequest();
      let last = Date.now(), watch = null;
      const stop = () => watch && clearInterval(watch);
      x.open('PUT', '/api' + url);
      x.setRequestHeader('X-CraftDock', '1');
      // Immer als rohe Bytes senden – sonst würde z. B. eine .json-Datei vom JSON-Parser verschluckt
      x.setRequestHeader('Content-Type', 'application/octet-stream');
      for (const [k, v] of Object.entries(headers)) x.setRequestHeader(k, v);
      x.upload.onprogress = (e) => { last = Date.now(); e.lengthComputable && onProgress && onProgress(e.loaded / e.total, e.loaded, e.total); };
      x.onload = () => {
        stop();
        let d = null;
        try { d = JSON.parse(x.responseText); } catch {}
        x.status < 300 ? resolve(d) : reject(new ApiError(x.status, (d && d.error) || 'Upload fehlgeschlagen'));
      };
      x.onerror = () => { stop(); reject(new ApiError(0, 'Verbindung abgebrochen')); };
      if (stallMs) watch = setInterval(() => { if (Date.now() - last > stallMs) { stop(); x.abort(); reject(new ApiError(0, 'Verbindung hängt')); } }, 2000);
      x.send(file);
    });
  },
  // Große Dateien in Stücken hochladen (Cloudflare lässt nur ~100 MB pro Anfrage durch).
  // urlFor(offset, total, id) liefert die Adresse für ein Stück. Bricht ein Stück ab, wird nur dieses wiederholt.
  async uploadChunked(urlFor, file, onProgress) {
    const CHUNK = 32 * 1048576;
    const id = Array.from(crypto.getRandomValues(new Uint8Array(12)), (b) => b.toString(36).padStart(2, '0')).join('').slice(0, 20);
    const total = file.size;
    let offset = 0, res = null;
    do {
      const end = Math.min(total, offset + CHUNK);
      for (let attempt = 0; ; attempt++) {
        try {
          res = await this.upload(urlFor(offset, total, id), file.slice(offset, end), (_p, l) => onProgress && onProgress((offset + l) / (total || 1), offset + l, total), {}, { stallMs: 90000 });
          break;
        } catch (e) {
          // Nur Netzprobleme und Server-Schluckauf wiederholen – echte Fehler (Speicher voll, keine Rechte …) sofort melden
          const retry = e.status === 0 || e.status === 408 || e.status === 429 || e.status >= 500 && e.status !== 507;
          if (!retry || attempt >= 6) throw e;
          await new Promise((r) => setTimeout(r, Math.min(30000, 1500 * 2 ** attempt)));
        }
      }
      offset = end;
    } while (offset < total);
    return { ...(res || {}), uploadId: id };
  },
};

// ---------- WebSocket ----------
class Live extends EventTarget {
  constructor() { super(); this.topics = new Set(); this.ws = null; this.retry = 0; this.connected = false; }
  connect() {
    if (this.ws && this.ws.readyState <= 1) return;
    const proto = location.protocol === 'https:' ? 'wss' : 'ws';
    const ws = new WebSocket(`${proto}://${location.host}/ws`);
    this.ws = ws;
    ws.onopen = () => {
      this.retry = 0; this.connected = true;
      if (this.topics.size) ws.send(JSON.stringify({ type: 'sub', topics: [...this.topics] }));
      this.dispatchEvent(new CustomEvent('open'));
    };
    ws.onmessage = (e) => {
      let m; try { m = JSON.parse(e.data); } catch { return; }
      this.dispatchEvent(new CustomEvent(m.type, { detail: m }));
      this.dispatchEvent(new CustomEvent('*', { detail: m }));
    };
    ws.onclose = () => {
      this.connected = false;
      this.dispatchEvent(new CustomEvent('close'));
      if (this.stopped) return;
      const delay = Math.min(10000, 500 * 2 ** this.retry++);
      setTimeout(() => this.connect(), delay);
    };
    ws.onerror = () => {};
  }
  stop() { this.stopped = true; this.ws && this.ws.close(); }
  sub(...t) {
    const add = t.filter((x) => !this.topics.has(x));
    add.forEach((x) => this.topics.add(x));
    if (add.length && this.ws && this.ws.readyState === 1) this.ws.send(JSON.stringify({ type: 'sub', topics: add }));
  }
  unsub(...t) {
    t.forEach((x) => this.topics.delete(x));
    if (this.ws && this.ws.readyState === 1) this.ws.send(JSON.stringify({ type: 'unsub', topics: t }));
  }
  on(type, fn) {
    const h = (e) => fn(e.detail);
    this.addEventListener(type, h);
    return () => this.removeEventListener(type, h);
  }
}
export const live = new Live();
