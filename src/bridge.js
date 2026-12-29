'use strict';

// Köprü: bir kameraya ya da drona, kaydın "kaynak" bilgisayarının ağından bağlanma (Master UI içinde çalışırken).
// Kaydı açan bilgisayar istemci, kaynak bilgisayar sunucudur. İkisi arasında tek bir veri kanalı (WebRTC, uçtan uca şifreli)
// açılır; üzerinden birçok akış geçer: TCP bağlantısı, UDP dinleme, UDP gönderme ve dron bağlantısı (seri port dahil).
//   Kanaldaki iletiler: metin = JSON denetim iletisi, ikili = [1][akış no u32 LE][veri]
//   istemci → sunucu: { t:'open', s, op:'tcp'|'udp'|'udpc'|'link', rec:{ kind, id }, ... } · { t:'end', s }
//   sunucu → istemci: { t:'ok', s, port? } · { t:'err', s, code, detail } · { t:'end', s }
// Kanalı taşıyan pencere ve imleşme dışarıdan verilir (d.open, d.signal): bu dosya Electron'a bağlı değildir.

const net = require('net');
const dgram = require('dgram');
const { Duplex } = require('stream');
const { EventEmitter } = require('events');

const LINK_MS = 30000;      // kanal bu sürede açılmazsa kaynak bilgisayara ulaşılamadı sayılır
const IDLE_MS = 20000;      // akışı kalmayan kanal bu kadar bekleyip kapanır
const OPEN_MS = 15000;      // sunucudaki bağlantı denemesi
const CHUNK = 65536;         // bir UDP paketi (en çok 65507 bayt) tek iletide gider: paket sınırı korunur
const HIGH = 4 * 1024 * 1024;   // gitmemiş veri bunu aşınca TCP kaynakları durdurulur
const LOW = 1024 * 1024;
const DROP = 8 * 1024 * 1024;   // gitmemiş veri bunu aşınca UDP paketleri atılır (canlı görüntü gecikmesin)

// Köprünün kendi hataları (bridge_…) arayüze olduğu gibi gider; kaynak bilgisayardaki ağ hataları (ECONNREFUSED…) yereldeki gibi yorumlanır
const bridgeError = (code, detail) => Object.assign(new Error(detail || code), { code }, /^bridge_/.test(code) ? { vmCode: code } : {});
// allocUnsafeSlow: havuzdan pay almayan tampon; pencereye yollanırken yalnız kendi baytları kopyalanır
const frame = (sid, buf) => { const b = Buffer.allocUnsafeSlow(5 + buf.length); b[0] = 1; b.writeUInt32LE(sid, 1); buf.copy(b, 5); return b; };

// d: {
//   me() → bu bilgisayarın kimliği, online(id) → false ise hiç denenmez,
//   signal(to, m)            imleşme iletisini öteki bilgisayara yollar
//   open({ role, peer, lid, onSignal(m), onOpen(), onMessage(veri), onAck(n), onClose(neden) }) → { signal(m), send(veri), close() }
//   allow(from, m) → { ok:true, cfg? } | { ok:false, code }   sunucu: bu akış açılabilir mi (async olabilir)
//   createLink(cfg), UdpRelay  sunucu tarafındaki taşıyıcılar
//   log(metin)
// }
function createBridge(d) {
  const links = new Map();   // 'c:<kimlik>' | 'h:<kimlik>' → kanal
  let seq = 0;
  const log = (s) => { try { (d.log || (() => {}))(`köprü: ${s}`); } catch { /* yok */ } };

  function drop(L, why) {
    if (L.over) return;
    L.over = true;
    clearTimeout(L.timer);
    if (links.get(L.key) === L) links.delete(L.key);
    try { if (L.pipe) L.pipe.close(); } catch { /* kapalı */ }
    const code = L.st === 'on' ? 'bridge_lost' : 'bridge_offline';
    for (const w of L.wait.splice(0)) w.no(bridgeError(code));
    for (const S of [...L.streams.values()]) S.fail(code);
    L.streams.clear();
    log(`${L.role === 'c' ? 'istemci' : 'sunucu'} kanalı kapandı (${why})`);
    if (d.onChange) d.onChange();
  }

  function make(role, peer, lid) {
    const key = `${role}:${peer}`;
    const L = { key, role, peer, lid, st: 'link', streams: new Map(), next: 1, left: 0, held: false, wait: [], over: false, timer: null, pipe: null };
    links.set(key, L);
    L.timer = setTimeout(() => drop(L, 'link'), LINK_MS);
    if (L.timer.unref) L.timer.unref();
    L.pipe = d.open({
      role: role === 'c' ? 'client' : 'host', peer, lid,
      onSignal: (m) => { if (!L.over) Promise.resolve(d.signal(peer, { ...m, lid })).catch(() => {}); },
      onOpen: () => { if (L.over || L.st === 'on') return; L.st = 'on'; clearTimeout(L.timer); log(`${role === 'c' ? 'istemci' : 'sunucu'} kanalı açıldı`); for (const w of L.wait.splice(0)) w.ok(L); idle(L); if (d.onChange) d.onChange(); },
      onMessage: (data) => { if (!L.over) take(L, data); },
      onAck: (n) => { L.left = Math.max(0, L.left - n); if (L.held && L.left < LOW) { L.held = false; for (const S of L.streams.values()) if (S.flow) S.flow(true); } },
      onClose: (why) => drop(L, why || 'closed'),
    });
    return L;
  }

  // Akışı kalmayan istemci kanalı bir süre sonra kapanır (gizli pencere açık kalmasın)
  function idle(L) {
    clearTimeout(L.timer);
    if (L.role !== 'c' || L.st !== 'on' || L.streams.size) return;
    L.timer = setTimeout(() => { if (!L.streams.size) { Promise.resolve(d.signal(L.peer, { t: 'bye', lid: L.lid })).catch(() => {}); drop(L, 'idle'); } }, IDLE_MS);
    if (L.timer.unref) L.timer.unref();
  }

  function push(L, data, n, droppable) {
    if (L.over || L.st !== 'on') return false;
    if (droppable && L.left > DROP) return false;
    L.left += n;
    try { L.pipe.send(data); } catch { return false; }
    if (!L.held && L.left > HIGH) { L.held = true; for (const S of L.streams.values()) if (S.flow) S.flow(false); }
    return true;
  }
  const ctl = (L, m) => { const s = JSON.stringify(m); push(L, s, s.length, false); };
  const bytes = (L, sid, buf, droppable) => { let ok = true; for (let i = 0; i < buf.length || i === 0; i += CHUNK) { ok = push(L, frame(sid, buf.subarray(i, i + CHUNK)), Math.min(CHUNK, buf.length - i) + 5, droppable) && ok; if (!buf.length) break; } return ok; };

  function take(L, data) {
    if (typeof data !== 'string') {
      const b = Buffer.isBuffer(data) ? data : Buffer.from(data);
      if (b.length < 5 || b[0] !== 1) return;
      const S = L.streams.get(b.readUInt32LE(1));
      if (S && S.data) { try { S.data(b.subarray(5)); } catch (e) { log(`veri işlenemedi: ${e.message}`); } }
      return;
    }
    let m; try { m = JSON.parse(data); } catch { return; }
    if (!m || typeof m.s !== 'number') return;
    if (L.role === 'h') {
      if (m.t === 'open') serve(L, m);
      else if (m.t === 'end') { const S = L.streams.get(m.s); if (S) { L.streams.delete(m.s); S.stop(); } }
      return;
    }
    const S = L.streams.get(m.s);
    if (!S) return;
    if (m.t === 'ok') S.ok(m);
    else if (m.t === 'err') { L.streams.delete(m.s); S.fail(String(m.code || 'io').slice(0, 40), String(m.detail || '').slice(0, 300)); idle(L); }
    else if (m.t === 'end') { L.streams.delete(m.s); S.end(); idle(L); }
  }

  // ---- istemci --------------------------------------------------------------------------------
  function channel(to) {
    const cur = links.get(`c:${to}`);
    if (cur && !cur.over) return cur.st === 'on' ? Promise.resolve(cur) : new Promise((ok, no) => cur.wait.push({ ok, no }));
    if (!to || to === d.me()) return Promise.reject(bridgeError('bridge_offline'));
    if (d.online && d.online(to) === false) return Promise.reject(bridgeError('bridge_offline'));
    const L = make('c', to, `${Date.now().toString(36)}${(++seq).toString(36)}${Math.random().toString(36).slice(2, 8)}`);
    return new Promise((ok, no) => L.wait.push({ ok, no }));
  }

  // h: { ok(m), fail(kod, ayrıntı), data(buf), end(), flow(açık) } → { write(buf, atılabilir) → gitti mi, close() }
  function stream(to, req, h) {
    let L = null; let sid = 0; let closed = false; let opened = false;
    const S = {
      ok: (m) => { opened = true; if (h.ok) h.ok(m); },
      fail: (code, detail) => { if (closed) return; closed = true; if (h.fail) h.fail(code, detail); },
      data: (b) => { if (!closed && h.data) h.data(b); },
      end: () => { if (closed) return; closed = true; if (h.end) h.end(); },
      flow: (on) => { if (!closed && h.flow) h.flow(on); },
    };
    channel(to).then((l) => {
      if (closed) { idle(l); return; }
      L = l; sid = L.next++; L.streams.set(sid, S); clearTimeout(L.timer);
      ctl(L, { ...req, t: 'open', s: sid });
    }, (e) => S.fail(e.code || 'bridge_offline', e.message));
    return {
      write: (buf, droppable) => !!L && opened && !closed && bytes(L, sid, buf, droppable),
      close: () => { if (closed) return; closed = true; if (L && !L.over) { L.streams.delete(sid); ctl(L, { t: 'end', s: sid }); idle(L); } },
    };
  }

  // net.Socket gibi kullanılan TCP bağlantısı: 'connect', 'data', 'error', 'close'
  class BridgeSocket extends Duplex {
    constructor(to, req) {
      super();
      this.connecting = true; this._on = true; this._cb = null; this._first = null;
      this._s = stream(to, { ...req, op: 'tcp' }, {
        ok: () => { this.connecting = false; this.emit('connect'); const f = this._first; this._first = null; if (f) this._send(f[0], f[1]); },
        fail: (code, detail) => this.destroy(bridgeError(code, detail)),
        data: (b) => this.push(b),
        end: () => { this.once('end', () => this.destroy()); this.push(null); this.resume(); },
        flow: (on) => { this._on = on; if (on && this._cb) { const cb = this._cb; this._cb = null; cb(); } },
      });
    }

    _send(chunk, cb) { if (!this._s.write(chunk, false)) return cb(bridgeError('bridge_lost')); if (this._on) cb(); else this._cb = cb; }
    _write(chunk, _enc, cb) { if (this.connecting) this._first = [chunk, cb]; else this._send(chunk, cb); }
    _read() {}
    _destroy(err, cb) { this._s.close(); const w = this._cb || (this._first && this._first[1]); this._cb = null; this._first = null; if (w) w(err || bridgeError('bridge_lost')); cb(err); }
    setNoDelay() { return this; }
    setKeepAlive() { return this; }
    setTimeout() { return this; }
  }

  // UDP dinleme: kaynak bilgisayar portu (çok noktaya yayın dahil) dinler, gelen paketler buraya akar. Olaylar: 'message', 'error', 'close'
  function udpListen(to, req) {
    const e = new EventEmitter(); e.on('error', () => {});
    e.ready = new Promise((ok, no) => {
      const s = stream(to, { ...req, op: 'udp' }, { ok: (m) => ok(m.port), fail: (code, detail) => { const err = bridgeError(code, detail); no(err); e.emit('error', err); e.emit('close'); }, data: (b) => e.emit('message', b), end: () => e.emit('close') });
      e.close = () => s.close();
    });
    e.ready.catch(() => {});
    return e;
  }

  // UDP gönderme: kaynak bilgisayardaki soket verilen adresle konuşur. dgram soketi gibi: send(buf), 'message', close(), address()
  function udpSocket(to, req) {
    const e = new EventEmitter(); e.on('error', () => {}); let port = 0;
    e.ready = new Promise((ok, no) => {
      const s = stream(to, { ...req, op: 'udpc' }, { ok: (m) => { port = m.port || 0; e.fallbackPort = !!m.fallback; ok(port); }, fail: (code, detail) => { const err = bridgeError(code, detail); no(err); e.emit('error', err); e.emit('close'); }, data: (b) => e.emit('message', b, { address: req.host, port: req.port }), end: () => e.emit('close') });
      e.send = (buf, ...rest) => { const ok2 = s.write(Buffer.isBuffer(buf) ? buf : Buffer.from(buf), true); const cb = rest.find((x) => typeof x === 'function'); if (cb) cb(ok2 ? null : bridgeError('bridge_lost')); };
      e.close = () => s.close();
    });
    e.ready.catch(() => {});
    e.address = () => ({ address: '0.0.0.0', port });
    return e;
  }

  // Dron bağlantısı (src/drone/link.js ile aynı arayüz): kaynak bilgisayar kendi kaydındaki bağlantıyı açar
  class BridgeLink extends EventEmitter {
    constructor(to, req, text) { super(); this.to = to; this.req = req; this.text = text || ''; this.isOpen = false; this.wanted = false; this._s = null; this._timer = null; this.on('error', () => {}); }

    describe() { return this.text; }

    open() {
      if (this.wanted) return this.isOpen ? Promise.resolve() : (this.opening || Promise.resolve());
      this.wanted = true;
      this.opening = new Promise((ok, no) => this._dial(ok, no));
      return this.opening;
    }

    _dial(ok, no) {
      if (!this.wanted) return;
      let up = false;
      const again = () => { if (this.wanted) { this._timer = setTimeout(() => { this._timer = null; this._dial(up ? null : ok, up ? null : no); }, 3000); } };
      const lost = (err) => {
        this._s = null; this.isOpen && this.emit('close'); this.isOpen = false;
        if (err) this.emit('error', err);
        if (!up && no && !this.req.retryInitial) { this.wanted = false; no(err || bridgeError('connect_failed')); return; }
        again();
      };
      this._s = stream(this.to, { ...this.req, op: 'link' }, {
        ok: () => { up = true; this.isOpen = true; this.emit('open'); if (ok) ok(); },
        fail: (code, detail) => lost(bridgeError(code, detail)),
        data: (b) => this.emit('data', b),
        end: () => lost(null),
      });
    }

    write(buf) { return !!this._s && this.isOpen && this._s.write(Buffer.isBuffer(buf) ? buf : Buffer.from(buf), false); }

    close() {
      this.wanted = false; this.opening = null;
      clearTimeout(this._timer); this._timer = null;
      const s = this._s; this._s = null;
      if (s) s.close();
      if (this.isOpen) { this.isOpen = false; this.emit('close'); }
    }
  }

  // ---- sunucu ---------------------------------------------------------------------------------
  async function serve(L, m) {
    const sid = m.s;
    const out = (buf, droppable) => bytes(L, sid, buf, droppable);
    const S = { stop() {}, data: null, flow: null, fail() { this.stop(); }, alive: true };
    const done = (t, extra) => { if (!S.alive) return; if (t !== 'ok') { S.alive = false; L.streams.delete(sid); try { S.stop(); } catch { /* kapalı */ } } ctl(L, { t, s: sid, ...extra }); };
    const fail = (e) => done('err', { code: (e && (e.vmCode || e.code)) || 'io', detail: String((e && e.message) || '').slice(0, 200) });
    L.streams.set(sid, S);
    let v;
    try { v = await d.allow(L.peer, m); } catch (e) { v = { ok: false, code: 'bridge_denied', detail: e.message }; }
    if (!S.alive || L.over) return;
    if (!v || !v.ok) return done('err', { code: (v && v.code) || 'bridge_denied', detail: (v && v.detail) || '' });
    try {
      if (m.op === 'tcp') {
        const sock = net.connect({ host: String(m.host), port: Number(m.port) });
        sock.setNoDelay(true);
        const guard = setTimeout(() => sock.destroy(Object.assign(new Error('connect timeout'), { code: 'ETIMEDOUT' })), OPEN_MS);
        let up = false;
        S.stop = () => { clearTimeout(guard); sock.destroy(); };
        S.data = (b) => { if (!sock.write(b) && sock.writableLength > 32 * 1024 * 1024) sock.destroy(); };
        S.flow = (on) => { if (on) sock.resume(); else sock.pause(); };
        sock.on('connect', () => { up = true; clearTimeout(guard); done('ok'); });
        sock.on('data', (b) => out(b, false));
        sock.on('error', (e) => { if (!up) fail(e); });
        sock.on('close', () => { clearTimeout(guard); if (up) done('end'); else fail(Object.assign(new Error('connection closed'), { code: 'ECONNREFUSED' })); });
      } else if (m.op === 'udp') {
        const relay = new d.UdpRelay({ port: Number(m.port) || 0, host: String(m.host || ''), localAddr: String(m.localAddr || ''), sources: String(m.sources || ''), bufferKB: Number(m.bufferKB) || 0, onPacket: (buf) => out(buf, true) });
        S.stop = () => relay.close();
        const port = await relay.start();
        if (!S.alive) return relay.close();
        done('ok', { port });
      } else if (m.op === 'udpc') {
        const host = String(m.host); const port = Number(m.port);
        const bind = (p) => new Promise((ok, no) => { const s = dgram.createSocket({ type: net.isIPv6(host) ? 'udp6' : 'udp4', reuseAddr: false }); s.once('error', (e) => { try { s.close(); } catch { /* kapalı */ } no(e); }); s.bind(p, () => { s.removeAllListeners('error'); ok(s); }); });
        let sock; let fallback = false;
        try { sock = await bind(Number(m.bind) || 0); } catch (e) { if (!Number(m.bind) || !['EADDRINUSE', 'EACCES'].includes(e.code)) throw e; sock = await bind(0); fallback = true; }
        if (!S.alive) return sock.close();
        S.stop = () => { try { sock.close(); } catch { /* kapalı */ } };
        S.data = (b) => sock.send(b, port, host, () => {});
        sock.on('message', (b) => out(b, true));
        sock.on('error', () => {});
        done('ok', { port: sock.address().port, fallback });
      } else if (m.op === 'link') {
        const link = d.createLink({ ...v.cfg, retryInitial: false });
        S.stop = () => { link.removeAllListeners('close'); link.close(); };
        S.data = (b) => link.write(b);
        link.on('data', (b) => out(b, false));
        await link.open();
        if (!S.alive) return link.close();
        link.on('close', () => done('end'));
        done('ok');
      } else done('err', { code: 'unsupported' });
    } catch (e) { fail(e); }
  }

  return {
    me: () => d.me(),
    // Öteki bilgisayardan gelen imleşme iletisi
    onSignal(from, m) {
      if (!m || typeof m.lid !== 'string' || !from || from === d.me()) return;
      const mine = [...links.values()].find((L) => L.peer === from && L.lid === m.lid);
      if (m.t === 'bye') { if (mine) drop(mine, 'bye'); return; }
      if (mine) { try { mine.pipe.signal(m); } catch { /* kapalı */ } return; }
      if (m.t !== 'offer') return;
      const old = links.get(`h:${from}`); if (old) drop(old, 'again');
      const L = make('h', from, m.lid);
      try { L.pipe.signal(m); } catch { drop(L, 'fail'); }
    },
    tcp: (to, req) => new BridgeSocket(to, req),
    udpListen, udpSocket,
    link: (to, req, text) => new BridgeLink(to, req, text),
    // Açık kanallar: [{ role, peer, streams }]
    view: () => [...links.values()].filter((L) => L.st === 'on').map((L) => ({ role: L.role === 'c' ? 'client' : 'host', peer: L.peer, streams: L.streams.size })),
    busy: () => links.size > 0,
    close() { for (const L of [...links.values()]) { if (L.role === 'c') Promise.resolve(d.signal(L.peer, { t: 'bye', lid: L.lid })).catch(() => {}); drop(L, 'quit'); } },
  };
}

// Süreç genelindeki köprü (ana süreç kurar); kurulmamışsa köprülü kayıt açılamaz
let hub = null;
// Kayıt bu bilgisayardan mı açılacak, başka bilgisayar üzerinden mi: { to, rec } ya da null
function route(via, rec) { return hub && via && hub.me && via !== hub.me() ? { to: via, rec } : null; }

module.exports = { createBridge, bridgeError, route, set: (h) => { hub = h; }, get: () => hub };
