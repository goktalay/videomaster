'use strict';
// Köprü (src/bridge.js): iki bilgisayar arasındaki kanal bellekte taklit edilir; TCP, UDP ve dron bağlantısı gerçek soketlerle sınanır.
const test = require('node:test');
const assert = require('node:assert');
const net = require('net');
const dgram = require('dgram');
const { EventEmitter } = require('events');
const { world } = require('./bridge-world');
const { freeUdpPort } = require('../src/stream/relay');

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 4000) => { const t = Date.now(); for (;;) { const v = await fn(); if (v) return v; if (Date.now() - t > ms) throw new Error('süre doldu'); await wait(20); } };

test('köprü: TCP bağlantısı kaynak bilgisayardan açılır, veri iki yönde eksiksiz gider', async () => {
  const srv = net.createServer((s) => s.on('data', (d) => s.write(d))); await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const w = world(); const a = w.add('a'); const seen = []; const b = w.add('b', { allow: (from, m) => { seen.push([from, m.op, m.host, m.port, m.rec.id]); return { ok: true }; } });
  const s = a.tcp('b', { rec: { kind: 'cam', id: 'k1' }, host: '127.0.0.1', port: srv.address().port });
  await new Promise((ok, no) => { s.once('connect', ok); s.once('error', no); });
  const big = Buffer.alloc(300000); for (let i = 0; i < big.length; i++) big[i] = i % 251;
  const got = []; s.on('data', (d) => got.push(d)); s.write(big);
  await until(() => Buffer.concat(got).length === big.length);
  assert.ok(Buffer.concat(got).equals(big));
  assert.deepStrictEqual(seen, [['a', 'tcp', '127.0.0.1', srv.address().port, 'k1']]);
  assert.deepStrictEqual(a.view(), [{ role: 'client', peer: 'b', streams: 1 }]); assert.deepStrictEqual(b.view(), [{ role: 'host', peer: 'a', streams: 1 }]);
  const closed = new Promise((r) => s.once('close', r)); s.destroy(); await closed;
  await until(() => b.view()[0].streams === 0);
  a.close(); b.close(); srv.close();
});

test('köprü: sunucu kapatınca bağlantı biter; kimse dinlemiyorsa hata kodu gelir', async () => {
  const srv = net.createServer((s) => { s.end('selam'); }); await new Promise((r) => srv.listen(0, '127.0.0.1', r)); const port = srv.address().port;
  const w = world(); const a = w.add('a'); const b = w.add('b');
  const s = a.tcp('b', { rec: { kind: 'cam', id: 'k' }, host: '127.0.0.1', port }); const got = []; s.on('data', (d) => got.push(d));
  await new Promise((r) => s.once('close', r)); assert.strictEqual(Buffer.concat(got).toString(), 'selam');
  await new Promise((r) => srv.close(r));
  const s2 = a.tcp('b', { rec: { kind: 'cam', id: 'k' }, host: '127.0.0.1', port }); const e = await new Promise((r) => s2.once('error', r));
  assert.strictEqual(e.code, 'ECONNREFUSED');
  a.close(); b.close();
});

test('köprü: izin verilmeyen akış açılmaz, kapalı bilgisayara hiç gidilmez, kanal koparsa akış hata verir', async () => {
  const w = world(); const a = w.add('a', { online: (id) => id !== 'kapali' }); const b = w.add('b', { allow: (_f, m) => (m.host === 'iyi' ? { ok: true } : { ok: false, code: 'bridge_denied' }) });
  const e1 = await new Promise((r) => a.tcp('b', { rec: { kind: 'cam', id: 'k' }, host: 'kotu', port: 1 }).once('error', r)); assert.strictEqual(e1.code, 'bridge_denied');
  const n = w.sent.length; const e2 = await new Promise((r) => a.tcp('kapali', { rec: { kind: 'cam', id: 'k' }, host: 'iyi', port: 1 }).once('error', r)); assert.strictEqual(e2.code, 'bridge_offline'); assert.strictEqual(w.sent.length, n);
  const e3 = await new Promise((r) => a.tcp('a', { rec: { kind: 'cam', id: 'k' }, host: 'iyi', port: 1 }).once('error', r)); assert.strictEqual(e3.code, 'bridge_offline');
  const srv = net.createServer(() => {}); await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const w2 = world(); const a2 = w2.add('a'); const b2 = w2.add('b'); const s = a2.tcp('b', { rec: { kind: 'cam', id: 'k' }, host: '127.0.0.1', port: srv.address().port }); await new Promise((r) => s.once('connect', r));
  const lost = new Promise((r) => s.once('error', r)); b2.close(); assert.strictEqual((await lost).code, 'bridge_lost'); assert.deepStrictEqual(a2.view(), []);
  a.close(); b.close(); a2.close(); srv.close();
});

test('köprü: UDP dinleme kaynak bilgisayarda açılır, paketler sınırlarıyla gelir; UDP gönderme iki yönlüdür', async () => {
  const w = world(); const a = w.add('a'); const b = w.add('b'); const port = await freeUdpPort();
  const u = a.udpListen('b', { rec: { kind: 'cam', id: 'k' }, port, host: '127.0.0.1' }); assert.strictEqual(await u.ready, port);
  const got = []; u.on('message', (m) => got.push(m.toString())); const tx = dgram.createSocket('udp4');
  for (const t of ['bir', 'iki', 'üç']) tx.send(t, port, '127.0.0.1'); await until(() => got.length === 3); assert.deepStrictEqual(got.sort(), ['bir', 'iki', 'üç'].sort());
  u.close(); await until(() => b.view()[0].streams === 0);
  const echo = dgram.createSocket('udp4'); echo.on('message', (m, r) => echo.send(Buffer.concat([Buffer.from('>'), m]), r.port, r.address)); await new Promise((r) => echo.bind(0, '127.0.0.1', r));
  const c = a.udpSocket('b', { rec: { kind: 'cam', id: 'k' }, host: '127.0.0.1', port: echo.address().port, bind: 0 }); assert.ok(await c.ready > 0); assert.strictEqual(c.address().port, await c.ready);
  const back = new Promise((r) => c.once('message', (m, from) => r([m.toString(), from.port]))); c.send(Buffer.from('ping'), echo.address().port, '127.0.0.1', () => {});
  assert.deepStrictEqual(await back, ['>ping', echo.address().port]);
  c.close(); a.close(); b.close(); tx.close(); echo.close();
});

test('köprü: dron bağlantısını kaynak bilgisayar kendi kaydıyla açar; kopunca yeniden dener', async () => {
  const made = []; const mk = (cfg) => { const l = new EventEmitter(); Object.assign(l, { cfg, wrote: [], open: async () => { if (cfg.type === 'bozuk') throw Object.assign(new Error('port dolu'), { code: 'port_in_use' }); l.isOpen = true; }, write: (b) => { l.wrote.push(b.toString()); return true; }, close: () => { l.closed = true; l.emit('close'); } }); made.push(l); return l; };
  const w = world(); const a = w.add('a'); const b = w.add('b', { createLink: mk, allow: (_f, m) => ({ ok: true, cfg: { type: m.rec.id === 'kotu' ? 'bozuk' : 'serial', serialPort: 'COM7' } }) });
  const l = a.link('b', { rec: { kind: 'drone', id: 'd1' }, retryInitial: false }, 'Şirket · COM7'); assert.strictEqual(l.describe(), 'Şirket · COM7');
  const ev = []; l.on('open', () => ev.push('open')); l.on('close', () => ev.push('close')); const rx = []; l.on('data', (d) => rx.push(d.toString()));
  assert.strictEqual(l.write(Buffer.from('erken')), false); await l.open(); assert.strictEqual(l.isOpen, true); assert.deepStrictEqual(made[0].cfg, { type: 'serial', serialPort: 'COM7', retryInitial: false });
  l.write(Buffer.from('git')); made[0].emit('data', Buffer.from('gel')); await until(() => rx.length && made[0].wrote.length); assert.deepStrictEqual([rx, made[0].wrote], [['gel'], ['git']]);
  made[0].emit('close'); await until(() => ev.includes('close')); assert.strictEqual(l.isOpen, false);   // karşıda koptu: bildirilir, sonra yeniden açılır
  await until(() => made.length === 2 && l.isOpen, 6000); assert.deepStrictEqual(ev, ['open', 'close', 'open']);
  l.close(); await until(() => made[1].closed); assert.strictEqual(l.isOpen, false);
  const bad = a.link('b', { rec: { kind: 'drone', id: 'kotu' }, retryInitial: false }); await assert.rejects(bad.open(), (e) => e.code === 'port_in_use');
  a.close(); b.close();
});

test('köprü: boşta kalan kanal kapanır, karşıya haber verilir', async () => {
  const srv = net.createServer(() => {}); await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const w = world(); const a = w.add('a'); const b = w.add('b'); const s = a.tcp('b', { rec: { kind: 'cam', id: 'k' }, host: '127.0.0.1', port: srv.address().port }); await new Promise((r) => s.once('connect', r));
  assert.strictEqual(a.busy(), true); s.destroy(); a.close(); await until(() => !b.busy()); assert.ok(w.sent.some((x) => x[2] === 'bye')); assert.strictEqual(a.busy(), false);
  srv.close();
});

test('kayıt: kaynak bilgisayar alanı saklanır, eşitlenir, temizlenir; yönlendirme yalnız başka bilgisayar için', () => {
  const SCHEMA = require('../src/schema'); const DRONE = require('../src/drone/schema'); const BRIDGE = require('../src/bridge');
  const c = SCHEMA.normalize({ protocol: 'rtsp', host: '10.0.0.5', via: 'pc-1 <x>', viaName: '  Şirket  ' }); assert.deepStrictEqual([c.via, c.viaName], ['pc-1x', 'Şirket']);
  assert.deepStrictEqual([SCHEMA.normalize({ protocol: 'rtsp', viaName: 'Adı var' }).via, SCHEMA.normalize({ protocol: 'rtsp', viaName: 'Adı var' }).viaName], ['', ''], 'kaynak yoksa ad da yoktur');
  const d = DRONE.normalize({ name: 'x', via: 'pc-2', viaName: 'Ev' }); assert.deepStrictEqual([d.via, d.viaName], ['pc-2', 'Ev']);
  for (const k of ['via', 'viaName']) { assert.ok(SCHEMA.CONNECTION_KEYS.includes(k)); assert.ok(DRONE.KEYS.includes(k)); }
  assert.strictEqual(DRONE.linkConfig(d).bridge, undefined, 'bağlantı ayarı kaynaktan bağımsızdır (izin karşılaştırması)');
  assert.strictEqual(BRIDGE.route('pc-1', { kind: 'cam', id: 'k' }), null, 'köprü kurulmamışsa doğrudan');
  BRIDGE.set({ me: () => 'pc-1' });
  try { assert.strictEqual(BRIDGE.route('pc-1', {}), null); assert.strictEqual(BRIDGE.route('', {}), null); assert.deepStrictEqual(BRIDGE.route('pc-2', { kind: 'cam', id: 'k' }), { to: 'pc-2', rec: { kind: 'cam', id: 'k' } }); } finally { BRIDGE.set(null); }
  assert.throws(() => require('../src/drone/link').createLink({ type: 'tcp', host: 'x', port: 1, bridge: { to: 'pc-2', rec: {} } }), (e) => e.code === 'bridge_offline');
});
