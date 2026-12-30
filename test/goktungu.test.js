'use strict';
// Göktungu köprüleri (src/vm/src/goktungu.js): sahte merkezle oturum, köprü listesi, dron akışı, kamera kareleri ve kopma davranışı.
// Sahte merkez gerçek merkezin dış istemci kapısıyla aynı iletileri konuşur (goktungu deposu: mk_istemci.py, ISTEMCI_API.md).
const test = require('node:test');
const assert = require('node:assert');
const http = require('http');
const crypto = require('crypto');
const { encode, Parser, GUID, connect } = require('../src/wsmini');
const GK = require('../src/goktungu');

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, ms = 4000) { const t = Date.now(); for (;;) { const v = await fn(); if (v) return v; if (Date.now() - t > ms) return null; await wait(15); } }

// Sahte merkez: /api/firma/giris ve /istemci
function fakeCentre() {
  const S = { logins: 0, tokens: new Set(), clients: new Set(), calls: [], toBridge: [], password: 'dogru', next: 1500000000, frames: null, failOpen: '', upgrade404: false };
  const server = http.createServer((req, res) => {
    if (req.method === 'POST' && req.url === '/api/firma/giris') {
      let body = ''; req.on('data', (d) => { body += d; }); req.on('end', () => {
        S.logins++;
        const b = JSON.parse(body || '{}');
        if (b.sifre !== S.password) { res.writeHead(401, { 'Content-Type': 'application/json' }); res.end('{"hata":"x"}'); return; }
        const jeton = crypto.randomBytes(8).toString('hex'); S.tokens.add(jeton);
        res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ tamam: true, kullanici: { jeton } }));
      });
      return;
    }
    res.writeHead(404); res.end();
  });
  server.on('upgrade', (req, sock) => {
    if (req.url !== '/istemci' || S.upgrade404) { sock.end('HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\n\r\n'); return; }
    const accept = crypto.createHash('sha1').update(req.headers['sec-websocket-key'] + GUID).digest('base64');
    sock.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    const c = { sock, ok: false, send: (m) => sock.write(encode(1, Buffer.from(JSON.stringify(m)), false)), big: (m, n) => { const b = Buffer.from(JSON.stringify(m)); for (let i = 0; i < b.length; i += n) sock.write(Buffer.concat([Buffer.from([(i + n >= b.length ? 0x80 : 0) | (i ? 0 : 1), 126, (Math.min(n, b.length - i) >> 8) & 255, Math.min(n, b.length - i) & 255]), b.subarray(i, i + n)])); } };
    S.clients.add(c);
    sock.on('close', () => S.clients.delete(c)); sock.on('error', () => {});
    const parser = new Parser((op, payload) => {
      if (op !== 1) return;
      const m = JSON.parse(payload.toString('utf8'));
      if (!c.ok) {
        if (m.tur === 'merhaba' && S.tokens.has(m.jeton)) { c.ok = true; c.send({ tur: 'merhaba_tamam', firma: 'F1' }); } else { c.send({ tur: 'hata', kod: 'oturum', mesaj: 'x' }); sock.end(); }
        return;
      }
      S.calls.push(m);
      const yanit = (veri, hata) => c.send(hata ? { tur: 'yanit', istek_id: m.istek_id, hata } : { tur: 'yanit', istek_id: m.istek_id, veri });
      if (m.tur === 'nabiz') c.send({ tur: 'nabiz_tamam' });
      else if (m.tur === 'kopruler') yanit({ kopruler: [{ ornek_id: 7, ad: 'Saha-1', cevrimici: true, makine_adi: 'PC7' }, { ornek_id: 8, ad: 'Depo', cevrimici: false }] });
      else if (m.tur === 'istek') yanit(m.eylem === 'seri_portlar' ? { portlar: [{ port: 'COM5', aciklama: 'Pixhawk' }, { port: '/dev/ttyACM0', aciklama: '/dev/ttyACM0' }] } : {});
      else if (m.tur === 'akis_ac') { if (S.failOpen) yanit(null, S.failOpen); else yanit({ kanal_id: ++S.next }); }
      else if (m.tur === 'akis') S.toBridge.push([m.kanal_id, Buffer.from(m.veri, 'base64').toString()]);
      else if (m.tur === 'video_ac') yanit({ kamera_id: ++S.next, fps: 12 });
    }, () => {});
    sock.on('data', (d) => parser.push(d));
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(Object.assign(S, {
    url: `http://127.0.0.1:${server.address().port}`,
    client: () => [...S.clients][0],
    stop: () => new Promise((r) => { for (const c of S.clients) c.sock.destroy(); server.close(() => r()); }),
  }))));
}

test('wsmini: parçalı ve büyük iletiler birleşir, kapanış bildirilir', async () => {
  const S = await fakeCentre();
  S.tokens.add('t');
  const got = []; let closed = null;
  const ws = connect(`${S.url.replace('http', 'ws')}/istemci`);
  ws.on('message', (m) => got.push(JSON.parse(m))); ws.on('close', (code) => { closed = code; });
  await until(() => ws.isOpen);
  ws.send(JSON.stringify({ tur: 'merhaba', jeton: 't' }));
  await until(() => got.length === 1);
  const big = 'k'.repeat(300000);
  S.client().send({ tur: 'x', veri: big });               // 64 bit uzunluklu tek çerçeve
  S.client().big({ tur: 'y', veri: big }, 4000);          // 4 KB'lik devam çerçeveleri
  await until(() => got.length === 3);
  assert.deepEqual(got.slice(1).map((m) => [m.tur, m.veri.length]), [['x', 300000], ['y', 300000]]);
  ws.send(JSON.stringify({ tur: 'akis', kanal_id: 1, veri: Buffer.from('ü'.repeat(70000)).toString('base64') }));   // istemciden büyük, maskeli ileti
  assert.ok(await until(() => S.toBridge.length === 1)); assert.equal(S.toBridge[0][1], 'ü'.repeat(70000));
  S.client().sock.destroy();
  assert.equal(await until(() => closed), 1006);
  assert.equal(ws.send('x'), false);
  await S.stop();
});

test('göktungu: yardımcılar', () => {
  assert.equal(GK.viaId('gk:7'), 7); assert.equal(GK.viaId('abc'), 0); assert.equal(GK.viaId('gk:7x'), 0); assert.equal(GK.viaOf(12), 'gk:12');
  assert.deepEqual(GK.streamSpec({ type: 'serial', serialPort: 'COM5', baud: 115200 }), { tur: 'seri', port: 'COM5', baud: 115200 });
  assert.deepEqual(GK.streamSpec({ type: 'tcp', host: '10.0.0.2', port: 5760 }), { tur: 'tcp', host: '10.0.0.2', port: 5760 });
  assert.deepEqual(GK.streamSpec({ type: 'udpin', localPort: 14550 }), { tur: 'udp', port: 14550 });
  assert.throws(() => GK.streamSpec({ type: 'udp', host: '1.2.3.4', port: 14550 }), (e) => e.code === 'gk_unsupported');
  assert.equal(GK.serverUrl(''), 'https://goktungu.com'); assert.equal(GK.serverUrl('goktungu.com/app/'), 'https://goktungu.com');
  assert.equal(GK.serverUrl('http://127.0.0.1:8080'), 'http://127.0.0.1:8080');
  assert.throws(() => GK.serverUrl('http://ornek.com'), (e) => e.code === 'gk_insecure');   // parola şifresiz gitmez
});

test('göktungu: oturum, köprü listesi, portlar ve dron akışı', async () => {
  const S = await fakeCentre();
  const cfg = { server: S.url, email: 'a@b.c', password: 'dogru' };
  const hub = GK.createHub({ config: () => cfg });
  assert.equal(hub.status().state, 'idle');

  const list = await hub.bridges();
  assert.deepEqual(list.map((k) => [k.id, k.via, k.name, k.online]), [[7, 'gk:7', 'Saha-1', true], [8, 'gk:8', 'Depo', false]]);
  assert.equal(hub.name(7), 'Saha-1'); assert.equal(hub.status().state, 'on'); assert.equal(hub.status().firm, 'F1');
  assert.deepEqual((await hub.ports(7)).map((p) => [p.path, p.friendly]), [['COM5', 'COM5 — Pixhawk'], ['/dev/ttyACM0', '/dev/ttyACM0']]);
  assert.equal(S.logins, 1);

  // Dron bağlantısı: iki yönde bayt
  const link = hub.link(7, { type: 'serial', serialPort: 'COM5', baud: 57600, retryInitial: true }, 'Saha-1 · COM5');
  const got = []; const ev = [];
  link.on('data', (b) => got.push(b.toString())); link.on('open', () => ev.push('open')); link.on('close', () => ev.push('close'));
  await link.open();
  assert.equal(link.isOpen, true); assert.equal(link.describe(), 'Saha-1 · COM5');
  const ac = S.calls.find((m) => m.tur === 'akis_ac');
  assert.deepEqual([ac.ornek_id, ac.tanim], [7, { tur: 'seri', port: 'COM5', baud: 57600 }]);
  const kid = link.kid;
  S.client().send({ tur: 'akis', kanal_id: kid, veri: Buffer.from('telemetri').toString('base64') });
  S.client().send({ tur: 'akis', kanal_id: kid + 99, veri: Buffer.from('baskasi').toString('base64') });
  assert.ok(await until(() => got.length)); await wait(30);
  assert.deepEqual(got, ['telemetri']);
  assert.equal(link.write(Buffer.from('komut')), true);
  assert.ok(await until(() => S.toBridge.length)); assert.deepEqual(S.toBridge, [[kid, 'komut']]);

  // Köprü ayrılırsa bağlantı kapanır ve kendiliğinden yeniden açılır
  S.client().send({ tur: 'kapandi', ne: 'akis', kimlik: kid, neden: 'x' });
  assert.ok(await until(() => ev.includes('close')));
  assert.equal(link.write(Buffer.from('x')), false);
  assert.ok(await until(() => link.isOpen && link.kid !== kid, 6000), 'yeniden açılmalı');

  // Merkez bağlantısı koparsa da öyle; oturum anahtarı yeniden kullanılır (yeniden parola gönderilmez)
  const before = link.kid;
  S.client().sock.destroy();
  assert.ok(await until(() => !link.isOpen));
  assert.ok(await until(() => link.isOpen && link.kid !== before, 8000), 'kopunca yeniden bağlanmalı');
  assert.equal(S.logins, 1);

  link.close();
  assert.ok(await until(() => S.calls.some((m) => m.tur === 'akis_kapat' && m.kanal_id === link.kid || m.tur === 'akis_kapat')));
  assert.equal(link.isOpen, false);

  // İlk açılış başarısızsa ve yeniden deneme istenmediyse hata çağırana döner
  S.failOpen = 'COM9 açılamadı';
  const bad = hub.link(7, { type: 'serial', serialPort: 'COM9', baud: 57600 }, '');
  await assert.rejects(bad.open(), (e) => e.code === 'gk_bridge' && /COM9/.test(e.message));
  assert.equal(bad.wanted, false);
  await assert.rejects(hub.link(7, { type: 'udp', host: '1.1.1.1', port: 1 }, '').open(), (e) => e.code === 'gk_unsupported');
  S.failOpen = '';

  hub.close();
  await S.stop();
});

test('göktungu: kamera kareleri ve hesap hataları', async () => {
  const S = await fakeCentre();
  const cfg = { server: S.url, email: 'a@b.c', password: 'yanlis' };
  const hub = GK.createHub({ config: () => cfg });

  // Yanlış parola: bir kez denenir, ayar değişene dek yeniden gönderilmez (hesap kilitlenmesin)
  await assert.rejects(hub.bridges(), (e) => e.code === 'gk_login');
  await assert.rejects(hub.bridges(), (e) => e.code === 'gk_login');
  assert.equal(S.logins, 1); assert.equal(hub.status().error, 'gk_login');
  cfg.password = 'dogru';
  assert.equal((await hub.bridges()).length, 2); assert.equal(S.logins, 2);

  const frames = []; let ended = null;
  const v = await hub.video(7, { isim: 'Kule', protokol: 'rtsp', url: 'rtsp://10.0.0.5/1', fps: 15, genislik: 960 }, { frame: (b) => frames.push(b), end: (e) => { ended = e; } });
  assert.equal(v.fps, 12);
  const ac = S.calls.find((m) => m.tur === 'video_ac');
  assert.deepEqual([ac.ornek_id, ac.kamera.url], [7, 'rtsp://10.0.0.5/1']);
  const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), crypto.randomBytes(200000)]);
  S.client().send({ tur: 'video_kare', kamera_id: S.next, veri: jpeg.toString('base64') });
  assert.ok(await until(() => frames.length)); assert.ok(frames[0].equals(jpeg));
  v.close();
  assert.ok(await until(() => S.calls.some((m) => m.tur === 'video_kapat' && m.kamera_id === S.next)));
  S.client().send({ tur: 'video_kare', kamera_id: S.next, veri: jpeg.toString('base64') });
  await wait(40); assert.equal(frames.length, 1);

  const v2 = await hub.video(7, { protokol: 'rtsp', url: 'rtsp://x' }, { frame: () => {}, end: (e) => { ended = e; } });
  S.client().sock.destroy();
  assert.ok(await until(() => ended)); assert.equal(ended.code, 'gk_lost');
  v2.close();

  // Hesap yoksa ve merkez bu kapıyı tanımıyorsa anlaşılır kod döner
  const none = GK.createHub({ config: () => ({ server: S.url, email: '', password: '' }) });
  await assert.rejects(none.bridges(), (e) => e.code === 'gk_no_account');
  S.upgrade404 = true;
  hub.reset(); await wait(30);
  await assert.rejects(hub.bridges({ fresh: true }), (e) => e.code === 'gk_old_server');
  hub.close();
  await S.stop();
});

test('göktungu: kamera kaydı köprü tanımına çevrilir', () => {
  const { gkCamera } = require('../src/stream/bridged');
  const SCHEMA = require('../src/schema');
  const n = (o) => SCHEMA.normalize({ ...SCHEMA.defaults(o.protocol), ...o });
  const rtsp = gkCamera(n({ protocol: 'rtsp', name: 'Kule', host: '10.0.0.5', port: 554, path: '/1', username: 'admin', password: 'p@ss' }));
  assert.deepEqual([rtsp.isim, rtsp.protokol, rtsp.url], ['Kule', 'rtsp', 'rtsp://admin:p%40ss@10.0.0.5:554/1']);
  assert.equal(gkCamera(n({ protocol: 'http', host: '10.0.0.6', port: 8080, path: '/video', inputFormat: 'mjpeg' })).protokol, 'mjpeg');
  assert.equal(gkCamera(n({ protocol: 'http', host: '10.0.0.6', port: 8080, path: '/a.m3u8' })).protokol, 'http');
  assert.deepEqual(((k) => [k.protokol, k.url])(gkCamera(n({ protocol: 'custom', url: 'donanim:1' }))), ['donanim', '1']);
  assert.equal(gkCamera(n({ protocol: 'custom', url: 'rtsp://10.0.0.9/x' })).protokol, 'rtsp');
  assert.throws(() => gkCamera(n({ protocol: 'rtp', port: 5004 })), (e) => e.vmCode === 'bridge_unsupported');
  assert.throws(() => gkCamera(n({ protocol: 'custom', url: '' })), (e) => e.vmCode === 'bridge_unsupported');
});

test('göktungu: kamera yerel MJPEG ucu — kareler izleyiciye ulaşır, kaynak tek kalır, boşta kapanır', async () => {
  const { localize } = require('../src/stream/bridged');
  const SCHEMA = require('../src/schema');
  const opened = []; let closed = 0; let fail = null;
  const fake = { video: async (id, kamera, cb) => { opened.push([id, kamera.url, cb]); if (fail) throw fail; return { fps: 12, close: () => { closed++; } }; } };
  GK.set(fake);
  const errs = [];
  const c = { ...SCHEMA.normalize({ ...SCHEMA.defaults('rtsp'), protocol: 'rtsp', name: 'Kule', host: '10.0.0.5', port: 554, path: '/1', username: 'u', password: 'p' }), bridge: { gk: 7 } };
  const local = await localize(c, null, { onError: (e) => errs.push(e.vmCode || e.code) });
  assert.deepEqual([local.conn.protocol, local.conn.host, local.conn.inputFormat, local.conn.username, local.conn.bridge], ['http', '127.0.0.1', 'mpjpeg', '', null]);
  assert.equal(opened.length, 0, 'izleyici yokken köprüde yayın açılmaz');

  const read = () => new Promise((resolve, reject) => { const req = http.get({ host: '127.0.0.1', port: local.conn.port, path: local.conn.path }, (res) => { const r = { res, req, type: res.headers['content-type'], buf: Buffer.alloc(0) }; res.on('data', (d) => { r.buf = Buffer.concat([r.buf, d]); }); res.on('error', () => {}); resolve(r); }); req.on('error', reject); });
  const a = await read(); const b = await read();
  assert.match(a.type, /multipart\/x-mixed-replace; boundary=gkkare/);
  assert.ok(await until(() => opened.length === 1)); await wait(40);
  assert.deepEqual([opened.length, opened[0][0], opened[0][1]], [1, 7, 'rtsp://u:p@10.0.0.5:554/1']);
  const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8]), crypto.randomBytes(5000), Buffer.from([0xff, 0xd9])]);
  opened[0][2].frame(jpeg);
  assert.ok(await until(() => a.buf.includes(jpeg) && b.buf.includes(jpeg)));
  assert.ok(a.buf.toString('latin1').startsWith(`--gkkare\r\nContent-Type: image/jpeg\r\nContent-Length: ${jpeg.length}\r\n\r\n`));

  // Köprü yayını kaparsa izleyiciler düşer, hata oturuma bildirilir; yeni izleyici yayını yeniden açar
  opened[0][2].end(Object.assign(new Error('x'), { code: 'gk_bridge_lost', vmCode: 'gk_bridge_lost' }));
  assert.ok(await until(() => a.res.destroyed || a.res.complete || a.res.closed));
  assert.deepEqual(errs, ['gk_bridge_lost']);
  const d = await read();
  assert.ok(await until(() => opened.length === 2));
  d.req.destroy();
  local.close();
  assert.ok(await until(() => closed === 1), 'kapanınca köprüdeki yayın da kapanır');
  await assert.rejects(read());
  GK.set(null);
  await assert.rejects(localize(c, null, {}), (e) => e.vmCode === 'gk_no_account');
});

test('göktungu: dron bağlantısı kaynağa göre seçilir', () => {
  const { createLink } = require('../src/drone/link');
  const made = [];
  GK.set({ link: (id, cfg, text) => { made.push([id, cfg.type, text]); return { gk: true }; } });
  assert.deepEqual(createLink({ type: 'serial', serialPort: 'COM5', baud: 57600, gk: { id: 7, text: 'Saha-1 · COM5' } }), { gk: true });
  assert.deepEqual(made, [[7, 'serial', 'Saha-1 · COM5']]);
  GK.set(null);
  assert.throws(() => createLink({ type: 'tcp', host: 'x', port: 1, gk: { id: 7 } }), (e) => e.code === 'gk_no_account');
  assert.equal(createLink({ type: 'tcp', host: '127.0.0.1', port: 5760 }).constructor.name, 'TcpLink');
});
