'use strict';

// Göktungu köprüleri: kullanıcının Göktungu hesabına kayıtlı köprü bilgisayarları (BRDTLM / BRDIMG) bağlantı kaynağı olarak kullanılır.
// Bağlantı Göktungu merkezinin dış istemci kapısına açılır (wss://<sunucu>/istemci); köprüye ulaşan yol merkezin içinden geçer,
// köprü bilgisayarında Master UI kurulu olması gerekmez.
//   dron   → hub.link(köprü, bağlantı ayarı)  : ham MAVLink baytı iki yönde (seri port, TCP, UDP dinleme)
//   kamera → hub.video(köprü, kamera, …)      : köprünün kameradan okuduğu JPEG kareleri
// Tek bağlantı bütün kanalları taşır; kullanılmadığında kapanır, gerektiğinde yeniden açılır.

const { EventEmitter } = require('events');
const wsmini = require('./wsmini');

const DEFAULT_SERVER = 'https://goktungu.com';
const REQUEST_MS = 20000;
const VIDEO_OPEN_MS = 50000;   // köprüde RTSP el sıkışması ve ilk kare 12 sn'yi bulabilir; merkez 30 sn bekler
const PING_MS = 25000;
const SILENT_MS = 70000;
const IDLE_MS = 90000;
const RETRY_MS = 3000;

const gkError = (code, message) => Object.assign(new Error(message || code), { code, vmCode: code });

// Kaynak alanındaki değer: 'gk:<köprü no>'
const VIA = /^gk:(\d{1,12})$/;
const viaId = (via) => { const m = VIA.exec(String(via || '')); return m ? Number(m[1]) : 0; };
const viaOf = (id) => `gk:${Number(id)}`;

function serverUrl(raw) {
  let s = String(raw || '').trim() || DEFAULT_SERVER;
  if (!/^https?:\/\//i.test(s)) s = `https://${s}`;
  const u = new URL(s);
  // Parola ve oturum anahtarı gider: şifresiz bağlantıya yalnız bu bilgisayarın kendisinde (sınama, yerel kurulum) izin verilir
  if (u.protocol !== 'https:' && !['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname)) throw gkError('gk_insecure', 'https required');
  return `${u.protocol}//${u.host}`;
}

// Dron bağlantı ayarı → köprünün akış tanımı. Köprü UDP'de yalnız dinler (portu açar, ilk paketi gönderene yanıt verir).
function streamSpec(cfg) {
  const c = cfg || {};
  if (c.type === 'serial') return { tur: 'seri', port: String(c.serialPort || ''), baud: Number(c.baud) || 57600 };
  if (c.type === 'tcp') return { tur: 'tcp', host: String(c.host || ''), port: Number(c.port) || 5760 };
  if (c.type === 'udpin') return { tur: 'udp', port: Number(c.localPort) || 14550 };
  throw gkError('gk_unsupported', `link type not available through a Göktungu bridge: ${c.type}`);
}

function createHub(deps = {}) {
  const hub = new EventEmitter();
  const connect = deps.connect || wsmini.connect;
  const doFetch = deps.fetch || ((...a) => fetch(...a));
  const config = () => { const c = (deps.config && deps.config()) || {}; return { server: c.server || '', email: String(c.email || '').trim(), password: String(c.password || '') }; };

  let ws = null;
  let state = 'idle';            // idle | connecting | on
  let connecting = null;
  let token = '';
  let tokenFor = '';
  let authError = null;          // oturum açılamadıysa: ayar değişene dek yeniden denenmez (hesap kilitlenmesin)
  let authFor = '';
  let lastError = null;
  let firm = '';
  let reqNo = 0;
  let lastSeen = 0;
  let lastUsed = 0;
  let pingTimer = null;
  let list = [];
  let listAt = 0;
  const pending = new Map();
  const streams = new Map();     // kanal no → { data, end }
  const cams = new Map();        // kamera no → { frame, end }

  const sig = (c) => `${c.server}\n${c.email}\n${c.password}`;
  const changed = () => hub.emit('change');

  async function login(c, base) {
    let res;
    try { res = await doFetch(`${base}/api/firma/giris`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ eposta: c.email, sifre: c.password }) }); }
    catch (e) { throw gkError('gk_offline', e.message); }
    let body = null;
    try { body = await res.json(); } catch { /* gövde yok */ }
    if (res.status === 200 && body && body.kullanici && body.kullanici.jeton) return String(body.kullanici.jeton);
    if (res.status === 401) throw gkError('gk_login', 'wrong e-mail or password');
    if (res.status === 403) throw gkError('gk_unverified', (body && body.hata) || 'account not usable');
    if (res.status === 429) throw gkError('gk_rate', 'too many attempts');
    throw gkError('gk_offline', `http ${res.status}`);
  }

  function dial(base, jeton) {
    return new Promise((resolve, reject) => {
      const w = connect(`${base.replace(/^http/, 'ws')}/istemci`, { timeout: 15000 });
      let done = false;
      const settle = (err) => { if (done) return; done = true; clearTimeout(guard); if (err) { w.close(); reject(err); } else resolve(w); };
      const guard = setTimeout(() => settle(gkError('gk_offline', 'timeout')), 20000);
      w.on('open', () => w.send(JSON.stringify({ tur: 'merhaba', jeton, istemci: 'Master UI' })));
      w.on('message', (text) => {
        if (done) { onMessage(w, text); return; }
        let m = null;
        try { m = JSON.parse(text); } catch { return; }
        if (m.tur === 'merhaba_tamam') { firm = String(m.firma || ''); settle(null); }
        else if (m.tur === 'hata') settle(gkError(m.kod === 'oturum' ? 'gk_session' : m.kod === 'sinir' ? 'gk_busy' : 'gk_offline', m.mesaj));
      });
      // Merkez bu kapıyı henüz tanımıyorsa (eski sürüm) el sıkışma 404 döner
      w.on('error', (e) => settle(gkError(e.status === 404 ? 'gk_old_server' : 'gk_offline', e.message)));
      w.on('close', () => { if (!done) settle(gkError('gk_offline', 'closed')); else dropped(w); });
    });
  }

  function ensure() {
    lastUsed = Date.now();
    if (state === 'on' && ws) return Promise.resolve();
    if (connecting) return connecting;
    const c = config();
    if (!c.email || !c.password) return Promise.reject(gkError('gk_no_account', 'Göktungu account is not set'));
    if (authError && authFor === sig(c)) return Promise.reject(authError);
    state = 'connecting'; changed();
    connecting = (async () => {
      const base = serverUrl(c.server);
      if (tokenFor !== sig(c)) token = '';
      for (let turn = 0; ; turn++) {
        if (!token) { token = await login(c, base); tokenFor = sig(c); }
        try { ws = await dial(base, token); break; }
        catch (e) { if (e.code !== 'gk_session' || turn) throw e; token = ''; }   // süresi dolmuş anahtar: bir kez yeniden oturum açılır
      }
      state = 'on'; lastError = null; authError = null; lastSeen = Date.now();
      pingTimer = setInterval(tick, PING_MS);
      if (pingTimer.unref) pingTimer.unref();
    })().then(() => { connecting = null; changed(); }, (e) => {
      connecting = null; state = 'idle'; lastError = e;
      if (['gk_login', 'gk_unverified', 'gk_rate', 'gk_insecure'].includes(e.code)) { authError = e; authFor = sig(c); }
      changed();
      throw e;
    });
    return connecting;
  }

  function tick() {
    if (!ws) return;
    if (Date.now() - lastSeen > SILENT_MS) { ws.close(); return; }
    if (!streams.size && !cams.size && !pending.size && Date.now() - lastUsed > IDLE_MS) { ws.close(); return; }
    ws.send('{"tur":"nabiz"}');
  }

  function dropped(w) {
    if (w !== ws) return;
    ws = null; state = 'idle';
    if (pingTimer) { clearInterval(pingTimer); pingTimer = null; }
    const err = gkError('gk_lost', 'connection to Göktungu lost');
    for (const p of [...pending.values()]) { clearTimeout(p.timer); p.reject(err); }
    pending.clear();
    for (const s of [...streams.values()]) s.end(err);
    streams.clear();
    for (const s of [...cams.values()]) s.end(err);
    cams.clear();
    changed();
  }

  function onMessage(w, text) {
    if (w !== ws && ws) return;
    lastSeen = Date.now();
    let m = null;
    try { m = JSON.parse(text); } catch { return; }
    if (!m || typeof m !== 'object') return;
    switch (m.tur) {
      case 'akis': { const s = streams.get(m.kanal_id); if (s && typeof m.veri === 'string') s.data(Buffer.from(m.veri, 'base64')); break; }
      case 'video_kare': { const s = cams.get(m.kamera_id); if (s && typeof m.veri === 'string') s.frame(Buffer.from(m.veri, 'base64')); break; }
      case 'yanit': {
        const p = pending.get(String(m.istek_id));
        if (!p) break;
        pending.delete(String(m.istek_id)); clearTimeout(p.timer);
        if (m.hata) p.reject(gkError('gk_bridge', String(m.hata))); else p.resolve(m.veri || {});
        break;
      }
      case 'kapandi': {
        const map = m.ne === 'video' ? cams : streams;
        const s = map.get(m.kimlik);
        if (s) { map.delete(m.kimlik); s.end(gkError('gk_bridge_lost', String(m.neden || ''))); }
        break;
      }
      case 'hata': if (m.kod === 'oturum') token = ''; break;
      default:
    }
  }

  async function request(tur, body, ms = REQUEST_MS) {
    await ensure();
    const id = String(++reqNo);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { pending.delete(id); reject(gkError('gk_timeout', `${tur}: no answer`)); }, ms);
      pending.set(id, { resolve, reject, timer });
      if (!ws || !ws.send(JSON.stringify({ ...body, tur, istek_id: id }))) { pending.delete(id); clearTimeout(timer); reject(gkError('gk_lost', 'not connected')); }
    });
  }

  // Köprü listesi: [{ id, via, name, online, host, platform, version }]
  async function bridges({ fresh = false } = {}) {
    if (!fresh && Date.now() - listAt < 5000) return list;
    const r = await request('kopruler', {});
    list = (Array.isArray(r.kopruler) ? r.kopruler : []).map((k) => ({
      id: Number(k.ornek_id), via: viaOf(k.ornek_id), name: String(k.ad || `#${k.ornek_id}`), online: !!k.cevrimici,
      host: String(k.makine_adi || ''), platform: String(k.platform || ''), version: String(k.surum || ''),
    })).filter((k) => k.id > 0);
    listAt = Date.now();
    changed();
    return list;
  }

  const ask = (id, eylem, veri) => request('istek', { ornek_id: Number(id), eylem, veri: veri || {} }, 30000);

  // Köprü bilgisayarının seri portları (dron formundaki port listesi için)
  async function ports(id) {
    const r = await ask(id, 'seri_portlar', {});
    return (Array.isArray(r.portlar) ? r.portlar : []).map((p) => {
      const path = String(p.port || ''); const label = String(p.aciklama || '');
      return { path, manufacturer: '', vendorId: '', productId: '', friendly: label && !label.includes(path) ? `${path} — ${label}` : (label || path) };
    }).filter((p) => p.path);
  }

  async function openStream(id, spec, handlers) {
    const r = await request('akis_ac', { ornek_id: Number(id), tanim: spec });
    const kid = Number(r.kanal_id);
    if (!kid) throw gkError('gk_bridge', 'no channel');
    streams.set(kid, handlers);
    return kid;
  }
  function closeStream(kid) {
    if (!streams.delete(kid) || !ws) return;
    ws.send(JSON.stringify({ tur: 'akis_kapat', kanal_id: kid }));
  }

  // Dron bağlantısı: drone/link.js'teki bağlantılarla aynı arayüz (open / write / close, 'open' 'close' 'data' 'error')
  class GkLink extends EventEmitter {
    constructor(id, cfg, text) {
      super();
      this.id = Number(id); this.cfg = cfg || {}; this.text = text || '';
      this.isOpen = false; this.wanted = false; this.kid = 0; this._timer = null;
      this.on('error', () => {});
    }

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
      const lost = (err) => {
        this.kid = 0;
        if (this.isOpen) { this.isOpen = false; this.emit('close'); }
        if (err) this.emit('error', err);
        if (!up && no && !this.cfg.retryInitial) { this.wanted = false; no(err || gkError('gk_lost')); return; }
        if (this.wanted) this._timer = setTimeout(() => { this._timer = null; this._dial(up ? null : ok, up ? null : no); }, RETRY_MS);
      };
      let spec;
      try { spec = streamSpec(this.cfg); } catch (e) { this.wanted = false; this.emit('error', e); if (no) no(e); return; }
      openStream(this.id, spec, { data: (b) => this.emit('data', b), end: (e) => lost(e) }).then((kid) => {
        if (!this.wanted) { closeStream(kid); return; }
        up = true; this.kid = kid; this.isOpen = true; this.emit('open');
        if (ok) ok();
      }, lost);
    }

    write(buf) {
      if (!this.isOpen || !this.kid || !ws) return false;
      return ws.send(JSON.stringify({ tur: 'akis', kanal_id: this.kid, veri: Buffer.from(buf).toString('base64') }));
    }

    close() {
      this.wanted = false; this.opening = null;
      if (this._timer) { clearTimeout(this._timer); this._timer = null; }
      const kid = this.kid; this.kid = 0;
      if (kid) closeStream(kid);
      if (this.isOpen) { this.isOpen = false; this.emit('close'); }
    }
  }

  // Kamera: köprü kaynağı açıp JPEG kareleri iter. handlers: { frame(Buffer), end(hata) }. Dönen: { close() }
  async function video(id, kamera, handlers) {
    const r = await request('video_ac', { ornek_id: Number(id), kamera }, VIDEO_OPEN_MS);
    const kid = Number(r.kamera_id);
    if (!kid) throw gkError('gk_bridge', 'no camera channel');
    cams.set(kid, handlers);
    return { fps: Number(r.fps) || 0, close: () => { if (cams.delete(kid) && ws) ws.send(JSON.stringify({ tur: 'video_kapat', kamera_id: kid })); } };
  }

  function reset() {
    firm = ''; token = ''; tokenFor = ''; authError = null; lastError = null; list = []; listAt = 0;
    if (ws) ws.close();
    changed();
  }

  Object.assign(hub, {
    ensure, bridges, ask, ports, video, reset,
    link: (id, cfg, text) => new GkLink(id, cfg, text),
    cached: () => list,
    name: (id) => { const k = list.find((x) => x.id === Number(id)); return k ? k.name : ''; },
    status: () => { const c = config(); return { state, configured: !!(c.email && c.password), email: c.email, firm, error: lastError ? lastError.code : (authError ? authError.code : ''), detail: lastError ? lastError.message : '', streams: streams.size, cams: cams.size }; },
    close: () => { if (ws) ws.close(); },
  });
  return hub;
}

// Uygulamanın tek merkez bağlantısı: ana süreç başlarken kurar (set), bağlantı ve kamera katmanı buradan alır (get)
let current = null;

module.exports = { createHub, streamSpec, serverUrl, viaId, viaOf, gkError, DEFAULT_SERVER, set: (h) => { current = h; }, get: () => current };
