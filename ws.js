import crypto from 'node:crypto';

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const MAX = 64 * 1024;

class Conn {
  constructor(socket) {
    this.socket = socket; this.buf = Buffer.alloc(0); this.frag = []; this.alive = true; this.last = Date.now();
    this.onmessage = () => {}; this.onclose = () => {};
    socket.on('data', (c) => this.#data(c));
    socket.on('close', () => this.#closed());
    socket.on('error', () => this.#closed());
  }
  #closed() { if (!this.alive) return; this.alive = false; this.onclose(); }
  #frame(op, payload) {
    const len = payload.length;
    const head = len < 126 ? Buffer.from([0x80 | op, len]) : len < 65536 ? Buffer.from([0x80 | op, 126, len >> 8, len & 255]) : null;
    if (!head) return;
    this.socket.write(Buffer.concat([head, payload]));
  }
  send(obj) { if (this.alive && !this.socket.destroyed) this.#frame(1, Buffer.from(typeof obj === 'string' ? obj : JSON.stringify(obj))); }
  ping() { if (this.alive) this.#frame(9, Buffer.alloc(0)); }
  close() { if (this.alive) { try { this.#frame(8, Buffer.alloc(0)); } catch {} this.socket.end(); this.socket.destroy(); this.#closed(); } }
  #data(chunk) {
    this.buf = Buffer.concat([this.buf, chunk]);
    for (;;) {
      const b = this.buf;
      if (b.length < 2) return;
      const fin = !!(b[0] & 0x80), op = b[0] & 15, masked = !!(b[1] & 0x80);
      let len = b[1] & 127, off = 2;
      if (len === 126) { if (b.length < 4) return; len = b.readUInt16BE(2); off = 4; }
      else if (len === 127) { if (b.length < 10) return; len = Number(b.readBigUInt64BE(2)); off = 10; }
      if (!masked || len > MAX) return this.close();           // клиент обязан маскировать
      if (b.length < off + 4 + len) return;
      const mask = b.subarray(off, off + 4);
      const payload = Buffer.from(b.subarray(off + 4, off + 4 + len));
      for (let i = 0; i < len; i++) payload[i] ^= mask[i & 3];
      this.buf = b.subarray(off + 4 + len);
      this.last = Date.now();
      if (op === 8) return this.close();
      if (op === 9) { this.#frame(10, payload); continue; }
      if (op === 10) continue;
      if (op === 0 || op === 1) {
        this.frag.push(payload);
        if (this.frag.reduce((s, x) => s + x.length, 0) > MAX) return this.close();
        if (fin) { const text = Buffer.concat(this.frag).toString('utf8'); this.frag = []; this.onmessage(text); }
      }
    }
  }
}

export function attachWs(server, path, onConnection) {
  const conns = new Set();
  server.on('upgrade', (req, socket) => {
    if (new URL(req.url, 'http://x').pathname !== path || !req.headers['sec-websocket-key']) { socket.destroy(); return; }
    const accept = crypto.createHash('sha1').update(req.headers['sec-websocket-key'] + GUID).digest('base64');
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    socket.setNoDelay(true);
    const c = new Conn(socket);
    conns.add(c); c.onclose = ((old) => () => { conns.delete(c); old(); })(c.onclose);
    onConnection(c);
  });
  const timer = setInterval(() => {
    for (const c of conns) { if (Date.now() - c.last > 70000) c.close(); else c.ping(); }
  }, 25000);
  timer.unref();
  return { conns, stop: () => { clearInterval(timer); for (const c of conns) c.close(); } };
}
