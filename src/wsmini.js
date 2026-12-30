'use strict';

// Küçük WebSocket istemcisi (RFC 6455) — ana süreçte ek paket gerektirmeden ws:// ve wss:// konuşur.
// Yalnız gerekeni yapar: metin iletisi gönderir/alır, parçalı iletiyi birleştirir, ping'e pong döner, kapanışı bildirir.
//   const ws = connect('wss://sunucu/yol', { headers, timeout });
//   ws.on('open' | 'message' (metin) | 'close' (kod, neden) | 'error' (hata));  ws.send(metin);  ws.close();
// Çerçeve kodlayıcı ve ayrıştırıcı dışa açıktır; sınamadaki sahte sunucu aynı kodu kullanır.

const { EventEmitter } = require('events');
const crypto = require('crypto');
const http = require('http');
const https = require('https');

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const MAX_MESSAGE = 64 * 1024 * 1024;

// Tek çerçeve: FIN=1. İstemci çerçeveleri maskelenmek zorundadır (mask=true); sunucununkiler maskelenmez.
function encode(opcode, payload, mask) {
  const len = payload.length;
  const head = len < 126 ? 2 : len < 65536 ? 4 : 10;
  const out = Buffer.allocUnsafe(head + (mask ? 4 : 0) + len);
  out[0] = 0x80 | opcode;
  if (len < 126) out[1] = len;
  else if (len < 65536) { out[1] = 126; out.writeUInt16BE(len, 2); }
  else { out[1] = 127; out.writeUInt32BE(Math.floor(len / 4294967296), 2); out.writeUInt32BE(len >>> 0, 6); }
  if (!mask) { payload.copy(out, head); return out; }
  out[1] |= 0x80;
  const key = crypto.randomBytes(4);
  key.copy(out, head);
  const at = head + 4;
  for (let i = 0; i < len; i++) out[at + i] = payload[i] ^ key[i & 3];
  return out;
}

// Gelen baytları çerçevelere ayırır. Parçalar ancak gereken bayt sayısı dolunca birleştirilir:
// yüzlerce KB'lik bir kare 16 KB'lik parçalarla gelirken her parçada baştan kopyalanmaz.
class Parser {
  constructor(onFrame, onError) {
    this.onFrame = onFrame; this.onError = onError;
    this.chunks = []; this.have = 0;
    this.parts = []; this.partsLen = 0; this.partsOp = 0;
    this.dead = false;
  }

  _take(n) {
    let buf = this.chunks.length === 1 ? this.chunks[0] : Buffer.concat(this.chunks, this.have);
    const out = buf.subarray(0, n);
    buf = buf.subarray(n);
    this.chunks = buf.length ? [buf] : [];
    this.have = buf.length;
    return out;
  }

  _peek(n) {
    if (this.chunks[0].length < n) { const all = Buffer.concat(this.chunks, this.have); this.chunks = [all]; }
    return this.chunks[0];
  }

  push(chunk) {
    if (this.dead || !chunk.length) return;
    this.chunks.push(chunk); this.have += chunk.length;
    for (;;) {
      if (this.have < 2) return;
      let h = this._peek(2);
      const fin = !!(h[0] & 0x80); const opcode = h[0] & 0x0f; const masked = !!(h[1] & 0x80);
      let len = h[1] & 0x7f;
      let head = 2 + (len === 126 ? 2 : len === 127 ? 8 : 0);
      if (this.have < head) return;
      h = this._peek(head);
      if (len === 126) len = h.readUInt16BE(2);
      else if (len === 127) len = h.readUInt32BE(2) * 4294967296 + h.readUInt32BE(6);
      if (len > MAX_MESSAGE) return this._fail('frame too large');
      if (masked) head += 4;
      if (this.have < head + len) return;
      const frame = this._take(head + len);
      let payload = frame.subarray(head);
      if (masked) { const key = frame.subarray(head - 4, head); payload = Buffer.from(payload); for (let i = 0; i < len; i++) payload[i] ^= key[i & 3]; }
      if (opcode >= 8) { this.onFrame(opcode, payload); continue; }
      // Veri çerçevesi: 0 = devam, 1 = metin, 2 = ikili
      if (opcode) { this.parts = []; this.partsLen = 0; this.partsOp = opcode; }
      this.parts.push(payload); this.partsLen += len;
      if (this.partsLen > MAX_MESSAGE) return this._fail('message too large');
      if (!fin) continue;
      const whole = this.parts.length === 1 ? this.parts[0] : Buffer.concat(this.parts, this.partsLen);
      const op = this.partsOp;
      this.parts = []; this.partsLen = 0;
      this.onFrame(op, whole);
    }
  }

  _fail(why) { this.dead = true; this.chunks = []; this.have = 0; this.onError(new Error(`websocket: ${why}`)); }
}

class Client extends EventEmitter {
  constructor() { super(); this.sock = null; this.isOpen = false; this.closed = false; this.on('error', () => {}); }

  // Gönderilemeyen ileti (bağlantı kapalı) false döner
  send(text) {
    if (!this.isOpen || !this.sock) return false;
    try { this.sock.write(encode(1, Buffer.from(String(text), 'utf8'), true)); return true; } catch { return false; }
  }

  // Yazma tamponunda bekleyen bayt: yavaş bağlantıda gönderen kendini buna göre kısar
  get buffered() { return this.sock ? this.sock.writableLength : 0; }

  close(code = 1000) {
    if (this.closed) return;
    const s = this.sock;
    if (s && this.isOpen) { try { const b = Buffer.alloc(2); b.writeUInt16BE(code); s.write(encode(8, b, true)); } catch { /* kapalı */ } }
    this._end(code, '');
    if (s) { try { s.end(); } catch { /* kapalı */ } setTimeout(() => { try { s.destroy(); } catch { /* kapalı */ } }, 500).unref(); }
    if (this.req) { try { this.req.destroy(); } catch { /* kapalı */ } }
  }

  _end(code, reason) {
    if (this.closed) return;
    this.closed = true; this.isOpen = false;
    this.emit('close', code, reason);
  }
}

function connect(url, opts = {}) {
  const c = new Client();
  let u;
  try { u = new URL(url); } catch (e) { setImmediate(() => { c.emit('error', e); c._end(1006, 'bad url'); }); return c; }
  const secure = u.protocol === 'wss:' || u.protocol === 'https:';
  const key = crypto.randomBytes(16).toString('base64');
  const req = c.req = (secure ? https : http).request({
    host: u.hostname, port: u.port || (secure ? 443 : 80), path: (u.pathname || '/') + (u.search || ''), method: 'GET',
    headers: { ...(opts.headers || {}), Host: u.host, Upgrade: 'websocket', Connection: 'Upgrade', 'Sec-WebSocket-Key': key, 'Sec-WebSocket-Version': '13' },
    timeout: opts.timeout || 15000,
  });
  const fail = (e) => { if (c.closed) return; c.emit('error', e); c._end(1006, e.message); try { req.destroy(); } catch { /* kapalı */ } };
  req.on('timeout', () => fail(Object.assign(new Error('websocket: connect timeout'), { code: 'ETIMEDOUT' })));
  req.on('error', fail);
  req.on('response', (res) => { res.resume(); fail(Object.assign(new Error(`websocket: http ${res.statusCode}`), { status: res.statusCode })); });
  req.on('upgrade', (res, sock, head) => {
    const want = crypto.createHash('sha1').update(key + GUID).digest('base64');
    if (res.headers['sec-websocket-accept'] !== want) { sock.destroy(); fail(new Error('websocket: bad accept')); return; }
    if (c.closed) { sock.destroy(); return; }
    c.sock = sock; c.isOpen = true;
    sock.setTimeout(0); sock.setNoDelay(true);
    const parser = new Parser((op, payload) => {
      if (op === 1) c.emit('message', payload.toString('utf8'));
      else if (op === 9) { try { sock.write(encode(10, payload, true)); } catch { /* kapalı */ } }
      else if (op === 8) { const code = payload.length >= 2 ? payload.readUInt16BE(0) : 1005; c._end(code, payload.subarray(2).toString('utf8')); try { sock.end(); } catch { /* kapalı */ } }
    }, (e) => { c.emit('error', e); c._end(1009, e.message); sock.destroy(); });
    sock.on('data', (d) => parser.push(d));
    sock.on('error', (e) => { if (!c.closed) c.emit('error', e); });
    sock.on('close', () => c._end(1006, 'closed'));
    c.emit('open');
    if (head && head.length) parser.push(head);
  });
  req.end();
  return c;
}

module.exports = { connect, encode, Parser, GUID };
