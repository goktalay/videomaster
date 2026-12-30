'use strict';

// Köprülü kamera: kayıt başka bir bilgisayarın ağından açılacaksa (src/bridge.js) bu bilgisayarda yerel uçlar kurulur ve
// bağlantı ayarı onlara çevrilir; oturumun geri kalanı (aktarıcılar, yakalayıcı, ffmpeg) kaynağı yerelde sanır.
//   rtsp / rtmp / http / tcp → 127.0.0.1'de dinleyen TCP ucu; her bağlantı kaynak bilgisayardan kameraya açılır
//   udp / rtp / sdp          → kaynak bilgisayar portu (çok noktaya yayın dahil) dinler, paketler yerel porta düşer
//   srt (arayan)             → yerel UDP ucu ↔ kaynak bilgisayardaki UDP soketi
// TCP dinleme, SRT dinleme ve özel adres köprüyle açılamaz.

const net = require('net');
const dgram = require('dgram');
const A = require('./args');
const { freeUdpPort } = require('./relay');

const unsupported = () => Object.assign(new Error('bridge: unsupported'), { vmCode: 'bridge_unsupported' });
const lost = () => Object.assign(new Error('bridge: lost'), { vmCode: 'bridge_lost' });

class TcpProxy {
  constructor(hub, b, target, onError) { this.hub = hub; this.b = b; this.target = target; this.onError = onError; this.server = null; this.conns = new Set(); }

  listen() {
    return new Promise((resolve, reject) => {
      const server = this.server = net.createServer((client) => {
        const up = this.hub.tcp(this.b.to, { rec: this.b.rec, host: this.target.host, port: this.target.port });
        const pair = { client, up }; this.conns.add(pair);
        let done = false;
        const finish = (e) => { if (done) return; done = true; this.conns.delete(pair); client.destroy(); up.destroy(); if (e && this.onError) this.onError(e); };
        client.setNoDelay(true);
        up.on('error', finish); client.on('error', () => finish()); up.on('close', () => finish()); client.on('close', () => finish());
        client.pipe(up); up.pipe(client);
      });
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => resolve(server.address().port));
    });
  }

  close() { for (const p of this.conns) { p.client.destroy(); p.up.destroy(); } this.conns.clear(); if (this.server) { try { this.server.close(); } catch { /* kapalı */ } this.server = null; } }
}

// Kaynak bilgisayardaki UDP portundan gelen paketleri yerel porta düşürür; kanal koparsa kendiliğinden yeniden açar
class UdpPull {
  constructor(hub, b, req, onError) { this.hub = hub; this.b = b; this.req = req; this.onError = onError; this.out = dgram.createSocket('udp4'); this.out.on('error', () => {}); this.closed = false; this.cur = null; this.timer = null; }

  async start(localPort) { this.localPort = localPort; await new Promise((ok) => this.out.bind({ port: 0, address: '127.0.0.1', exclusive: true }, ok)); await this._open(true); }

  _open(first) {
    const u = this.cur = this.hub.udpListen(this.b.to, { rec: this.b.rec, ...this.req });
    u.on('message', (m) => { if (!this.closed) this.out.send(m, this.localPort, '127.0.0.1'); });
    const retry = () => { if (this.closed || this.cur !== u) return; this.cur = null; this.timer = setTimeout(() => this._open(false).catch(() => {}), 3000); };
    return u.ready.then(() => { u.on('close', () => { if (this.onError && !this.closed) this.onError(lost()); retry(); }); }, (e) => { if (this.onError) this.onError(e); if (first) throw e; retry(); });
  }

  close() { this.closed = true; clearTimeout(this.timer); if (this.cur) this.cur.close(); try { this.out.close(); } catch { /* kapalı */ } }
}

// Yerel UDP ucu ↔ kaynak bilgisayardaki soket (SRT arayan kipinde ffmpeg bu uca bağlanır)
class UdpProxy {
  constructor(hub, b, target, onError) { this.hub = hub; this.b = b; this.target = target; this.onError = onError; this.sock = dgram.createSocket('udp4'); this.sock.on('error', () => {}); this.peer = null; this.far = null; this.closed = false; this.timer = null; }

  async listen() {
    const port = await freeUdpPort();
    await new Promise((ok, no) => { this.sock.once('error', no); this.sock.bind({ port, address: '127.0.0.1', exclusive: true }, ok); });
    this.sock.on('message', (m, r) => { this.peer = r; if (this.far) this.far.send(m); });
    await this._open(true);
    return port;
  }

  _open(first) {
    const u = this.hub.udpSocket(this.b.to, { rec: this.b.rec, host: this.target.host, port: this.target.port, bind: 0 });
    u.on('message', (m) => { if (this.peer && !this.closed) this.sock.send(m, this.peer.port, this.peer.address); });
    const retry = () => { if (this.closed || (this.far && this.far !== u)) return; this.far = null; this.timer = setTimeout(() => this._open(false).catch(() => {}), 3000); };
    return u.ready.then(() => { if (this.closed) return u.close(); this.far = u; u.on('close', () => { if (this.onError && !this.closed) this.onError(lost()); retry(); }); }, (e) => { if (this.onError) this.onError(e); if (first) throw e; retry(); });
  }

  close() { this.closed = true; clearTimeout(this.timer); if (this.far) this.far.close(); try { this.sock.close(); } catch { /* kapalı */ } }
}

// ---- Göktungu köprüsü üzerinden kamera (src/goktungu.js) ----
// Kamerayı köprü bilgisayarı açar ve JPEG kareleri gönderir; burada 127.0.0.1'de bir MJPEG ucu kurulur ve oturum onu okur.
// Kaynak tektir: ffmpeg yeniden bağlansa da köprüdeki yayın yeniden açılmaz; son izleyici ayrıldıktan 15 sn sonra kapanır.
const GK_FPS = 15; const GK_WIDTH = 1280; const GK_IDLE_MS = 15000; const GK_BOUNDARY = 'gkkare';

// Kayıt → köprünün kamera tanımı { isim, protokol, url, fps, genislik }
function gkCamera(c) {
  let protokol = c.protocol; let url = '';
  switch (c.protocol) {
    case 'rtsp': url = A.directUrl(c); break;
    case 'http': protokol = ['mjpeg', 'mpjpeg'].includes(c.inputFormat) || /mjpe?g/i.test(c.path || '') ? 'mjpeg' : 'http'; url = A.directUrl(c); break;
    case 'rtmp': url = A.directUrl(c); break;
    case 'tcp': case 'srt': case 'udp': if (c.tcpListen || c.srtMode === 'listener') throw unsupported(); url = A.directUrl(c); break;
    case 'custom': {
      // "donanim:0" → köprü bilgisayarına takılı kamera (sıra numarası); başka her adres köprüdeki ffmpeg'e olduğu gibi verilir
      const dev = /^\s*(?:donanim|donanım|device|cam)\s*:\s*(\d+)\s*$/i.exec(c.url || '');
      if (dev) { protokol = 'donanim'; url = dev[1]; } else { url = String(c.url || '').trim(); protokol = /^rtsps?:/i.test(url) ? 'rtsp' : 'akis'; }
      break;
    }
    default: throw unsupported();   // rtp / sdp: köprü yalnız adresle açılan kaynakları okur
  }
  if (!url) throw unsupported();
  return { isim: String(c.name || '').slice(0, 120), protokol, url, fps: GK_FPS, genislik: GK_WIDTH };
}

class GkCam {
  constructor(gk, id, kamera, onError) { this.gk = gk; this.id = id; this.kamera = kamera; this.onError = onError; this.server = null; this.clients = new Set(); this.src = null; this.idle = null; this.closed = false; }

  listen() {
    return new Promise((resolve, reject) => {
      const server = this.server = require('http').createServer((req, res) => this._serve(res));
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => resolve(server.address().port));
    });
  }

  _serve(res) {
    if (this.closed) { res.destroy(); return; }
    clearTimeout(this.idle); this.idle = null;
    res.writeHead(200, { 'Content-Type': `multipart/x-mixed-replace; boundary=${GK_BOUNDARY}`, 'Cache-Control': 'no-store', Connection: 'close' });
    res.flushHeaders();   // başlık hemen gider: okuyan taraf ilk kareyi beklerken bağlantıyı kurulmuş görür
    this.clients.add(res);
    res.on('error', () => {});
    res.on('close', () => { this.clients.delete(res); if (!this.clients.size && !this.closed) this.idle = setTimeout(() => this._stop(), GK_IDLE_MS); });
    this._start();
  }

  _start() {
    if (this.src) return;
    const src = this.src = { h: null, dead: false };
    const fail = (e) => { if (this.src === src) this.src = null; if (src.dead) return; src.dead = true; for (const r of [...this.clients]) r.destroy(); if (this.onError && !this.closed) this.onError(e); };
    this.gk.video(this.id, this.kamera, {
      frame: (jpeg) => {
        if (src.dead) return;
        for (const r of this.clients) {
          if (r.writableLength > 4 * 1024 * 1024) continue;   // okumayan izleyicide kare biriktirilmez
          r.write(`--${GK_BOUNDARY}\r\nContent-Type: image/jpeg\r\nContent-Length: ${jpeg.length}\r\n\r\n`); r.write(jpeg); r.write('\r\n');
        }
      },
      end: fail,
    }).then((h) => { if (src.dead) h.close(); else src.h = h; }, fail);
  }

  _stop() { const s = this.src; this.src = null; if (s) { s.dead = true; if (s.h) s.h.close(); } }

  close() { this.closed = true; clearTimeout(this.idle); this._stop(); for (const r of [...this.clients]) r.destroy(); this.clients.clear(); if (this.server) { try { this.server.close(); } catch { /* kapalı */ } this.server = null; } }
}

async function localizeGk(c, { onError } = {}) {
  const gk = require('../goktungu').get();
  if (!gk) throw Object.assign(new Error('göktungu: not available'), { vmCode: 'gk_no_account' });
  const cam = new GkCam(gk, c.bridge.gk, gkCamera(c), onError);
  const port = await cam.listen();
  const n = { ...c, bridge: null, protocol: 'http', secure: false, host: '127.0.0.1', port, path: '/kamera.mjpg', username: '', password: '', httpHeaders: '', inputFormat: 'mpjpeg' };
  const over = {};
  for (const k of Object.keys(n)) if (k !== 'bridge' && n[k] !== c[k]) over[k] = n[k];
  return { conn: n, over, close: () => cam.close() };
}

// c: normalleştirilmiş bağlantı, c.bridge = { to, rec } ya da { gk: köprü no }. Dönen: { conn (yerel uçlara çevrilmiş), over, close() }
async function localize(c, hub, { onError } = {}) {
  if (c.bridge && c.bridge.gk) return localizeGk(c, { onError });
  const b = c.bridge; const parts = []; const n = { ...c, bridge: null };
  const close = () => { for (const p of parts.splice(0)) { try { p.close(); } catch { /* kapalı */ } } };
  if (!hub) throw Object.assign(new Error('bridge: not available'), { vmCode: 'bridge_offline' });
  try {
    switch (c.protocol) {
      case 'rtsp': case 'rtmp': case 'http': case 'tcp': {
        if (c.protocol === 'tcp' && c.tcpListen) throw unsupported();
        const p = new TcpProxy(hub, b, { host: c.host, port: c.port }, onError); parts.push(p);
        n.port = await p.listen(); n.host = '127.0.0.1';
        // RTP'nin UDP ile gelmesi köprüden geçmez: görüntü RTSP bağlantısının içinden alınır
        if (c.protocol === 'rtsp' && ['udp', 'udp_multicast'].includes(c.rtspTransport)) n.rtspTransport = 'tcp';
        // Sunucu adına göre yanıt veren (sanal sunuculu) kaynaklar için asıl ad bildirilir
        if (c.protocol === 'http' && !/^\s*host\s*:/im.test(c.httpHeaders || '')) n.httpHeaders = `Host: ${c.host}${[80, 443].includes(c.port) ? '' : ':' + c.port}\n${c.httpHeaders || ''}`;
        break;
      }
      case 'srt': {
        if (c.srtMode === 'listener' || !c.host) throw unsupported();
        const p = new UdpProxy(hub, b, { host: c.host, port: c.port }, onError); parts.push(p);
        n.port = await p.listen(); n.host = '127.0.0.1';
        break;
      }
      case 'udp': {
        const port = await freeUdpPort();
        const p = new UdpPull(hub, b, { port: c.port, host: c.host, localAddr: c.localAddr, sources: c.sources, bufferKB: c.bufferSize }, onError); parts.push(p);
        await p.start(port);
        Object.assign(n, { host: '127.0.0.1', port, localAddr: '', sources: '' });
        break;
      }
      case 'rtp': case 'sdp': {
        const text = c.protocol === 'sdp' ? c.sdpText : (String(c.rtpSdpOverride || '').trim() || A.sdpFromFields(c));
        const medias = A.planSdp(text);
        if (!medias.length) throw Object.assign(new Error('SDP: m= satırı yok'), { vmCode: 'bad_sdp' });
        const ports = [];
        for (const m of medias) {
          const port = await freeUdpPort({ pair: true });
          const p = new UdpPull(hub, b, { port: m.port, host: m.host || c.host, localAddr: c.localAddr, sources: c.sources, bufferKB: c.bufferSize }, onError); parts.push(p);
          await p.start(port); ports.push(port);
        }
        const local = A.rewriteSdp(text, ports);
        if (c.protocol === 'sdp') n.sdpText = local; else n.rtpSdpOverride = local;
        Object.assign(n, { host: '127.0.0.1', localAddr: '', sources: '' });
        break;
      }
      default: throw unsupported();
    }
  } catch (e) { close(); throw e; }
  const over = {};   // yerel uçlara çevrilen alanlar: ayar değişse de korunur (StreamSession.update)
  for (const k of Object.keys(n)) if (k !== 'bridge' && n[k] !== c[k]) over[k] = n[k];
  return { conn: n, over, close };
}

module.exports = { localize, gkCamera, GkCam, TcpProxy, UdpPull, UdpProxy };
