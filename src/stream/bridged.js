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

// c: normalleştirilmiş bağlantı, c.bridge = { to, rec }. Dönen: { conn (yerel uçlara çevrilmiş), over, close() }
async function localize(c, hub, { onError } = {}) {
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

module.exports = { localize, TcpProxy, UdpPull, UdpProxy };
