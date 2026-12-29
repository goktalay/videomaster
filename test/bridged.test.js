'use strict';
// Köprülü kamera: kayıt "kaynak" bilgisayarın ağından açılır. İki bilgisayar bellekte taklit edilir, kaynak ve ffmpeg gerçektir.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const SCHEMA = require('../src/schema');
const { tmp, source, H264, session, waitFor, udpPort } = require('./helpers');
const { createRtspServer } = require('./rtsp-server');
const { world } = require('./bridge-world');

// a: kaydı açan bilgisayar, b: kaynak bilgisayar
function pair(extraB = {}) { const w = world(); const a = w.add('a', { online: (id) => id !== 'kapali' }); const asked = []; const b = w.add('b', { allow: (_f, m) => { asked.push(`${m.op} ${m.host || ''}:${m.port || ''}`); return { ok: true }; }, ...extraB }); return { a, b, asked, close: () => { a.close(); b.close(); } }; }
const bridged = (hub, conn, to = 'b') => { const c = { ...SCHEMA.normalize({ name: 'Test', reconnectDelay: 1, ...conn }), bridge: { to, rec: { kind: 'cam', id: 'k1' } } }; return session(conn, { getConnection: () => c, bridge: () => hub }); };

test('köprülü UDP (MPEG-TS): port kaynak bilgisayarda dinlenir, görüntü ve yakalama burada', async () => {
  const port = await udpPort(); const p = pair();
  const src = source([...H264, '-c:a', 'aac', '-b:a', '64k', '-f', 'mpegts', `udp://127.0.0.1:${port}?pkt_size=1316`]);
  const s = bridged(p.a, { protocol: 'udp', host: '', port }); let frames = 0; s.on('frame', () => frames++);
  try {
    await s.start('card'); await waitFor(() => frames >= 5, 30000, 'köprülü UDP kareleri');
    assert.strictEqual(s.state, 'playing'); assert.strictEqual(s.info.streams.find((x) => x.type === 'video').codec, 'h264');
    assert.deepStrictEqual(p.asked, [`udp :${port}`]); assert.notStrictEqual(s.conn.port, port); assert.strictEqual(s.conn.host, '127.0.0.1');
    assert.ok(s.tap.stats().ts.packets > 50, 'yakalayıcı paketleri görür'); assert.strictEqual(p.b.view()[0].streams, 1);
  } finally { await s.stop(); src.stop(); }
  await waitFor(() => !p.b.view()[0] || p.b.view()[0].streams === 0, 5000, 'kaynak bilgisayardaki port kapanır'); p.close();
});

test('köprülü RTSP: bağlantı kaynak bilgisayardan açılır, UDP taşıma TCP içine alınır, kayıt da köprüden geçer', async () => {
  const vp = await udpPort(true); const sdpFile = path.join(tmp, 'kopru.sdp');
  const src = source(['-map', '0:v', ...H264, '-f', 'rtp', `rtp://127.0.0.1:${vp}`, '-sdp_file', sdpFile]);
  await waitFor(() => fs.existsSync(sdpFile) && fs.statSync(sdpFile).size > 50, 10000, 'kaynak SDP'); src.stop(); await new Promise((r) => setTimeout(r, 300));
  const srv = createRtspServer({ sdp: fs.readFileSync(sdpFile, 'utf8').replace(/^SDP:\s*/m, ''), ports: [vp], auth: 'admin:1234' }); const port = await srv.listen();
  const src2 = source(['-map', '0:v', ...H264, '-f', 'rtp', `rtp://127.0.0.1:${vp}`]); const p = pair();
  const s = bridged(p.a, { protocol: 'rtsp', host: 'localhost', port, path: '/live', username: 'admin', password: '1234', rtspTransport: 'udp', recFormat: 'mkv' }); let frames = 0; s.on('frame', () => frames++);
  try {
    await s.start('card'); await waitFor(() => frames >= 5, 30000, 'köprülü RTSP kareleri');
    assert.strictEqual(s.conn.rtspTransport, 'tcp'); assert.ok(p.asked.every((x) => x === `tcp localhost:${port}`), p.asked.join());
    assert.ok(s.tap.messages.some((m) => /^DESCRIBE/.test(m.text)), 'sinyalleşme günlüğü dolu');
    await s.startRecording(); await waitFor(() => s.recState().size > 20000, 20000, 'köprülü kayıt'); await s.stopRecording();
    assert.ok(p.asked.length >= 2, 'kayıt ikinci bağlantıyı da köprüden açar');
  } finally { await s.stop(); src2.stop(); srv.close(); }
  p.close();
});

test('köprülü kayıt: kamera yanıt vermiyorsa, kaynak bilgisayar kapalıysa, protokol uygun değilse nedeni söylenir', async () => {
  const p = pair();
  const s1 = bridged(p.a, { protocol: 'rtsp', host: '127.0.0.1', port: 1, path: '/x', reconnect: false, timeout: 3 }); await s1.start('card'); await waitFor(() => s1.state === 'error', 20000, 'hata'); assert.strictEqual(s1.error.code, 'refused'); await s1.stop();
  const s2 = bridged(p.a, { protocol: 'rtsp', host: '127.0.0.1', port: 554, path: '/x', reconnect: false, timeout: 3 }, 'kapali'); await s2.start('card'); await waitFor(() => s2.state === 'error', 20000, 'hata'); assert.strictEqual(s2.error.code, 'bridge_offline'); await s2.stop();
  const s3 = bridged(p.a, { protocol: 'udp', host: '', port: 5000, reconnect: false }, 'kapali'); await s3.start('card'); assert.strictEqual(s3.state, 'error'); assert.strictEqual(s3.error.code, 'bridge_offline'); await s3.stop();
  for (const c of [{ protocol: 'custom', url: 'rtsp://x/y' }, { protocol: 'tcp', host: '', port: 9000, tcpListen: true }, { protocol: 'srt', host: '', port: 9000, srtMode: 'listener' }]) { const s = bridged(p.a, { ...c, reconnect: false }); await s.start('card'); assert.strictEqual(s.error && s.error.code, 'bridge_unsupported', c.protocol); await s.stop(); }
  const q = pair({ allow: () => ({ ok: false, code: 'bridge_denied' }) }); const s4 = bridged(q.a, { protocol: 'udp', host: '', port: 5000, reconnect: false }); await s4.start('card'); assert.strictEqual(s4.error.code, 'bridge_denied'); await s4.stop();
  p.close(); q.close();
});

// Kamera kontrolü (gimbal, yakınlaştırma) da kaynak bilgisayardan gider: UDP ve TCP sürücüleri
test('köprülü kamera kontrolü: UDP ve TCP sürücüleri komutları kaynak bilgisayardan yollar, yanıtlar geri gelir', async () => {
  const dgram = require('dgram'); const net = require('net'); const CAMERAS = require('../src/models'); const BRIDGE = require('../src/bridge');
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const p = pair(); BRIDGE.set(p.a);
  const camera = dgram.createSocket('udp4'); await new Promise((r) => camera.bind(0, '127.0.0.1', r)); const got = []; let from = 0;
  camera.on('message', (m, r) => { const text = m.toString('latin1').trim(); got.push(text); from = r.port; if (text.startsWith('#TPUG2wGAA')) camera.send('#tpGU6rGAC04D2FE0C000A00', r.port, r.address); });
  const route = { to: 'b', rec: { kind: 'cam', id: 'k1' } };
  const udp = CAMERAS.createDriver({ ...SCHEMA.normalize({ protocol: 'rtsp', name: 'x', host: '127.0.0.1', model: 'skydroidc13', camCtrlHost: '127.0.0.1', camCtrlPort: camera.address().port, camLocalPort: 0 }), bridge: route });
  const statuses = []; udp.on('status', (s) => statuses.push(s));
  const gimbalGot = []; const gimbal = net.createServer((s) => s.on('data', (d) => gimbalGot.push(d.toString('latin1')))); const camSrv = net.createServer(() => {});
  await new Promise((r) => gimbal.listen(0, '127.0.0.1', r)); await new Promise((r) => camSrv.listen(0, '127.0.0.1', r));
  const tcp = CAMERAS.createDriver({ ...SCHEMA.normalize({ protocol: 'rtsp', name: 'x', host: '127.0.0.1', model: 'skydroidc20', camCtrlHost: '127.0.0.1', camCtrlPort: gimbal.address().port, camCamPort: camSrv.address().port }), bridge: route });
  try {
    await udp.connect(); await waitFor(() => statuses.length && udp.snapshot().linked, 8000, 'köprülü UDP kamera');
    assert.ok(got.includes('#TPUG2wGAA0A46'), 'komut kameraya ulaşır'); assert.strictEqual(statuses[statuses.length - 1].yaw, 12.34);
    assert.strictEqual(udp.snapshot().local, from, 'gösterilen yerel port kaynak bilgisayardaki porttur');
    await tcp.connect(); await waitFor(() => tcp.snapshot().linked && tcp.snapshot().status.camLink, 8000, 'köprülü TCP kamera');
    assert.deepStrictEqual(await tcp.exec('center'), { ok: true }); await waitFor(() => gimbalGot.length > 0, 4000, 'gimbal komutu');
    assert.ok(p.asked.includes(`udpc 127.0.0.1:${camera.address().port}`) && p.asked.includes(`tcp 127.0.0.1:${gimbal.address().port}`) && p.asked.includes(`tcp 127.0.0.1:${camSrv.address().port}`), p.asked.join());
    udp.disconnect(); tcp.disconnect(); await waitFor(() => p.b.view()[0].streams === 0, 5000, 'bağlantılar kapanır');
    // Kaynak bilgisayar kapalıyken neden söylenir
    const off = CAMERAS.createDriver({ ...SCHEMA.normalize({ protocol: 'rtsp', name: 'x', host: '127.0.0.1', model: 'skydroidc13', camCtrlHost: '127.0.0.1', camCtrlPort: 9, camLocalPort: 0 }), bridge: { ...route, to: 'kapali' } });
    assert.strictEqual((await off.connect()).error, 'bridge_offline'); off.disconnect(); await wait(50);
  } finally { udp.disconnect(); tcp.disconnect(); camera.close(); gimbal.close(); camSrv.close(); BRIDGE.set(null); p.close(); }
});
