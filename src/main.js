'use strict';

const { app, BrowserWindow, ipcMain, safeStorage, shell, dialog, nativeTheme, protocol, Tray, Menu, nativeImage, clipboard, session } = require('electron');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { execFile } = require('child_process');
const I18N = require('./i18n');
const SCHEMA = require('./schema');
const { createAccount, apiBase, APP_CODE } = require('./account');
const { createSso } = require('./sso');
const { StreamSession } = require('./stream/session');
const CAMERAS = require('./models');
const VISION = require('./vision/catalog');
const DRONE = require('./drone/schema');
const { createModels } = require('./vision/models');

// Arayüz dili: ayarlarda seçilen ya da sistem dili (desteklenmiyorsa İngilizce)
let t = I18N.createT('en');
const currentLang = () => (EMBED && EMBED.lang) || (store && store.settings.language) || I18N.resolveLanguage(app.getLocale());
function applyLanguage() { t = I18N.createT(currentLang()); }

const APP_NAME = 'Video Master';
// Master UI içinde çalışırken (bkz. embed.js) onun verdiği bağlantı; tek başına çalışırken null.
// Bu durumda giriş penceresi, tepsi ve kendi güncellemesi yoktur; pencereler Master UI'nin widget'larından açılır.
const EMBED = global.VDM_EMBED || null;
const APP_VERSION = EMBED ? EMBED.version : app.getVersion();
// Ses, kullanıcı tıklaması beklenmeden başlayabilsin (akış penceresi açılınca oynatılır)
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');
// Yapay görü (WASM) birden çok iş parçacığı kullanabilsin
app.commandLine.appendSwitch('enable-features', 'SharedArrayBuffer');
const ICON = EMBED ? EMBED.icon : path.join(__dirname, '..', 'build', 'icon.png');
const userDir = (...p) => path.join(app.getPath('userData'), ...p);

// Kart küçük resimleri: vdm://thumb/<bağlantıId>
protocol.registerSchemesAsPrivileged([{ scheme: 'vdm', privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true } }]);

// ffmpeg: kurulumla gelen (asar dışına açılmış) ikili; VDM_FFMPEG ile başka bir derleme kullanılabilir
function ffmpegPath() {
  if (process.env.VDM_FFMPEG) return process.env.VDM_FFMPEG;
  if (EMBED) return EMBED.ffmpegFile;
  try { return String(require('ffmpeg-static') || '').replace('app.asar', 'app.asar.unpacked'); } catch { return 'ffmpeg'; }
}
const caps = { version: '', hwaccels: [], protocols: [] };
function detectCaps() {
  const run = (args) => new Promise((resolve) => execFile(ffmpegPath(), ['-hide_banner', ...args], { windowsHide: true, timeout: 15000 }, (_e, out, err) => resolve(String(out || '') + String(err || ''))));
  return Promise.all([run(['-version']), run(['-hwaccels']), run(['-protocols'])]).then(([v, h, p]) => {
    caps.version = (/ffmpeg version (\S+)/.exec(v) || [])[1] || '';
    caps.hwaccels = h.split(/\r?\n/).map((x) => x.trim()).filter((x) => x && !/:$/.test(x) && /^[a-z0-9_]+$/.test(x));
    const input = (p.split(/Output:/)[0] || '').split(/\r?\n/).map((x) => x.trim()).filter((x) => /^[a-z0-9]+$/.test(x));
    caps.protocols = input;
  }).catch(() => {});
}

// ---------------------------------------------------------------------------
// Kalıcı depo (userData/store.json)
// ---------------------------------------------------------------------------
const storePath = () => userDir('store.json');

const defaultStore = () => ({
  folders: [],      // { id, name, parentId }
  drones: [],       // { id, name, firmware, linkType, ... } (src/drone/schema.js)
  flights: [],      // { id, name, droneId, cameraId, layout }
  missions: [],     // görev planları (src/drone/mission.js)
  connections: [],  // bağlantı tanımları (senkronlanır); şifreler DPAPI ile şifreli tutulur
  local: {},        // cihaza özgü: bağlantıId -> { info }
  syncMeta: {},     // senkron: öğe id -> { kind, hash, updated_at, rev, device, deleted }
  settings: {
    appTheme: 'system',      // 'dark' | 'light' | 'system'
    language: null,          // null = sistem dili
    openAtLogin: false,      // Windows oturumu açılınca başlat (cihaza özgü)
    minimizeToTray: false,
    closeToTray: false,
    recordDir: '',           // boşsa Videolar\Video Master (cihaza özgü)
    hexMode: 'hex',          // hex | ascii | bin | dec | b64
    hexBytesPerRow: 16,
    chartUnit: 'bit',        // bit | byte
    recordFormat: 'mp4',     // yeni bağlantılarda kayıt biçimi
    // akış penceresi düzeni (cihaza özgü, sessiz kaydedilir)
    panelTab: '', panelOpen: true, panelWidth: 380, bottomOpen: true, bottomHeight: 290, infoWidth: 380, chartRange: 60, cardSize: 'm',
  },
});

let store = null;
const uid = () => crypto.randomBytes(8).toString('hex');

function loadStore() {
  applyLanguage();
  try {
    store = { ...defaultStore(), ...JSON.parse(fs.readFileSync(storePath(), 'utf8')) };
    store.settings = { ...defaultStore().settings, ...(store.settings || {}) };
    if (!store.syncMeta) store.syncMeta = {};
    if (!store.local) store.local = {};
    if (!Array.isArray(store.connections)) store.connections = [];
  } catch {
    store = defaultStore();
  }
  applyAppTheme();
  applyLanguage();
}

function applyAppTheme() {
  const v = store.settings.appTheme;
  nativeTheme.themeSource = v === 'dark' || v === 'light' ? v : 'system';
}
const windowBg = () => (nativeTheme.shouldUseDarkColors ? '#0b0f17' : '#eef2f7');

let saveTimer = null;
// Kütüphane değişikliği kaydedilir ve (3 sn sonra) senkron tetiklenir; cihaza özgü kayıtlar için { sync: false }
function saveStore({ sync = true } = {}) {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(writeStore, 150);
  if (sync && account) account.onLocalChange();
}
function writeStore() {
  saveTimer = null;
  fs.mkdirSync(path.dirname(storePath()), { recursive: true });
  fs.writeFileSync(storePath(), JSON.stringify(store, null, 2), 'utf8');
}

function encrypt(text) {
  if (!text) return '';
  if (safeStorage.isEncryptionAvailable()) return 'enc:' + safeStorage.encryptString(text).toString('base64');
  return 'b64:' + Buffer.from(text, 'utf8').toString('base64');
}
function decrypt(value) {
  if (!value) return '';
  try {
    if (value.startsWith('enc:')) return safeStorage.decryptString(Buffer.from(value.slice(4), 'base64'));
    if (value.startsWith('b64:')) return Buffer.from(value.slice(4), 'base64').toString('utf8');
  } catch { return ''; }
  return value;
}

// Bağlantıdaki gizli alanlar depoda şifreli durur
const SECRETS = ['password', 'srtPassphrase'];
// (özel adres de kullanıcı adı / şifre içerebildiği için şifrelenir)
const lockConn = (c) => { const o = { ...c }; for (const k of SECRETS) o[k] = encrypt(o[k] || ''); if (o.protocol === 'custom') o.url = encrypt(o.url || ''); return o; };
const plainConn = (c) => { const o = { ...c }; for (const k of SECRETS) o[k] = decrypt(o[k] || ''); if (o.protocol === 'custom') o.url = decrypt(o.url || ''); return o; };
const getConn = (id) => store.connections.find((x) => x.id === id);
const getLocal = (id) => store.local[id] || (store.local[id] = {});

function publicConn(c) {
  const o = plainConn(c);
  o.display = SCHEMA.displayUrl(o);
  o.viaLabel = viaLabel(c);   // "<bilgisayar> üzerinden": kayıt başka bilgisayarın ağından açılır
  for (const k of SECRETS) { o[`has_${k}`] = !!o[k]; o[k] = ''; }
  if (o.protocol === 'custom') o.url = o.display; // özel adresteki şifre pencerelere gitmez
  const loc = store.local[c.id];
  o.lastInfo = loc && loc.info ? summarize(loc.info) : null;
  return o;
}

// Kartta gösterilen kısa akış özeti
function summarize(info) {
  const v = (info.streams || []).find((s) => s.type === 'video');
  const a = (info.streams || []).find((s) => s.type === 'audio');
  return { video: v ? { codec: v.codec, width: v.width, height: v.height, fps: v.fps } : null, audio: a ? { codec: a.codec, sampleRate: a.sampleRate } : null };
}

function publicStore() {
  return { folders: store.folders, settings: store.settings, connections: store.connections.map(publicConn), drones: store.drones.map((d) => ({ ...d, viaLabel: viaLabel(d) })), flights: store.flights, missions: (store.missions || []).map(missionBrief) };
}

function broadcast(channel, data) {
  if (EMBED) embedTouch();
  for (const w of BrowserWindow.getAllWindows()) if (!w.isDestroyed()) w.webContents.send(channel, data);
}
function broadcastStore() {
  if (tray) tray.setContextMenu(buildTrayMenu());
  broadcast('store:changed', publicStore());
}

// ---------------------------------------------------------------------------
// Mastertool hesabı (mastertool.download) ve uçtan uca şifreli senkron
// ---------------------------------------------------------------------------
let account = null;
let loginWindow = null;
let loginNotice = null;

function initAccount() {
  // Mastertool ortak oturumu: kimlik Windows Kimlik Bilgisi Yöneticisi'nde, durum işareti %APPDATA%\Mastertool altında
  let sso = null;
  try { sso = createSso({ stateDir: path.join(app.getPath('appData'), 'Mastertool') }); } catch { sso = null; }
  account = createAccount({
    sso,
    onSharedLogin: (r) => enterApp(r.backupFile),
    onSharedLogout: () => sharedLogout(),
    userDataDir: app.getPath('userData'),
    appVersion: APP_VERSION,
    encrypt,
    decrypt,
    // Senkron katmanı bağlantıları şifreleri çözülmüş görür (blob uçtan uca şifrelenir)
    getStore: () => ({ folders: store.folders, settings: store.settings, syncMeta: store.syncMeta, connections: store.connections.map(plainConn), drones: store.drones, flights: store.flights, missions: store.missions || [] }),
    replaceLibrary: ({ folders, connections, drones, flights, missions, settings, syncMeta }) => {
      store.drones = drones || [];
      store.missions = missions || [];
      store.flights = flights || [];
      const prevLang = currentLang();
      const before = new Map(store.connections.map((c) => [c.id, JSON.stringify(plainConn(c))]));
      store.folders = folders;
      store.connections = connections.map(lockConn);
      store.syncMeta = syncMeta;
      Object.assign(store.settings, settings);
      writeStore();
      applyAppTheme();
      applyLanguage();
      broadcastStore();
      for (const [id, s] of sessions) {
        const c = getConn(id);
        if (!c) { closeViewer(id); dropSession(id); } // başka cihazda silindi
        else if (s.running && before.get(id) !== JSON.stringify(plainConn(c))) s.reload().catch(() => {});
      }
      for (const [id, w] of viewers) {
        const c = getConn(id);
        if (!c) { w.forceClose = true; w.destroy(); } else w.webContents.send('connection:changed', publicConn(c));
      }
      if (currentLang() !== prevLang && mainWindow) mainWindow.webContents.reload();
    },
    persistStore: writeStore,
    backupAndClearLibrary: () => {
      const hasData = store.connections.length || store.folders.length;
      let file = null;
      if (hasData) {
        file = userDir(`store-backup-${new Date().toISOString().replace(/[:.]/g, '-')}.json`);
        fs.writeFileSync(file, JSON.stringify(store, null, 2), 'utf8');
      }
      Object.assign(store, { folders: [], connections: [], drones: [], flights: [], missions: [], local: {}, syncMeta: {} });
      writeStore();
      return file;
    },
    onStatus: (st) => broadcast('account:status', st),
    onSessionExpired: (code) => EMBED ? embedTouch() : showLogin(t(code === 'app_disabled' ? 'auth.errAppDisabled' : code === 'wrong_app' ? 'auth.errWrongApp' : 'auth.errSessionExpired')),
    onUpdate: (info) => !EMBED && mainWindow && mainWindow.webContents.send('app:update', info),
  });
}

// Giriş tamam (şifreyle ya da ortak oturumla): ana pencereyi aç, giriş penceresini kapat
function enterApp(backupFile) {
  if (EMBED) { broadcastStore(); account.start(); return; }
  loginNotice = null;
  pendingLogout = false;
  const fresh = !mainWindow;
  if (fresh) createMainWindow();
  if (loginWindow) loginWindow.destroy();
  if (backupFile) {
    const send = () => mainWindow && mainWindow.webContents.send('account:backup', backupFile);
    if (fresh) mainWindow.webContents.once('did-finish-load', send); else send();
  }
  if (!fresh) broadcastStore();
  account.start();
}

const anyBusy = () => [...sessions.values()].some((s) => s.rec.wanted);

// Başka bir Mastertool uygulamasında çıkış yapıldı. Bağlantılar ve kayıt dosyaları silinmez.
// Süren kayıt varsa kullanıcıya sorulur: şimdi kapat ya da kayıt bitince kapat.
let pendingLogout = false;
function sharedLogout() {
  if (pendingLogout) return;
  account.endLocal('signed_out_elsewhere');
  if (EMBED) return;   // kameralar ve dronlar bu bilgisayarda kullanılmaya devam eder
  const notice = t('auth.signedOutElsewhere');
  if (!anyBusy()) return showLogin(notice);
  pendingLogout = true;
  const parent = BrowserWindow.getFocusedWindow() || mainWindow || undefined;
  const choice = dialog.showMessageBoxSync(parent, {
    type: 'question', buttons: [t('auth.logoutNow'), t('auth.logoutWhenDone')], defaultId: 1, cancelId: 1,
    title: APP_NAME, message: notice, detail: t('auth.logoutBusy'),
  });
  if (choice === 0) { pendingLogout = false; return showLogin(notice); }
  const timer = setInterval(() => {
    if (!pendingLogout) return clearInterval(timer); // bu arada yeniden giriş yapıldı
    if (anyBusy()) return;
    clearInterval(timer);
    pendingLogout = false;
    showLogin(notice);
  }, 2000);
}

// ---------------------------------------------------------------------------
// Pencereler
// ---------------------------------------------------------------------------
let mainWindow = null;
const viewers = new Map(); // bağlantıId -> BrowserWindow
const webPreferences = { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false, backgroundThrottling: false };

function createLoginWindow() {
  loginWindow = new BrowserWindow({
    width: 440, height: 640, resizable: false, maximizable: false, backgroundColor: windowBg(),
    title: APP_NAME, icon: ICON, autoHideMenuBar: true, webPreferences,
  });
  loginWindow.setMenuBarVisibility(false);
  loginWindow.loadFile(path.join(__dirname, 'renderer', 'login.html'));
  loginWindow.on('closed', () => (loginWindow = null));
}

// Oturum yoksa ya da düştüyse: giriş ekranını aç, diğer tüm pencereleri kapat (akışlar ve kayıtlar durur)
function showLogin(notice) {
  loginNotice = notice || null;
  if (!loginWindow) createLoginWindow();
  else loginWindow.focus();
  destroyTray();
  stopAllSessions();
  for (const w of BrowserWindow.getAllWindows()) if (w !== loginWindow) { w.forceClose = true; w.destroy(); }
  viewers.clear();
  mainWindow = null;
}

function createMainWindow() {
  mainWindow = new BrowserWindow({
    width: 1240, height: 800, minWidth: 780, minHeight: 520, backgroundColor: windowBg(),
    title: APP_NAME, icon: ICON, autoHideMenuBar: true, webPreferences,
  });
  mainWindow.setMenuBarVisibility(false);
  mainWindow.loadFile(path.join(__dirname, 'renderer', 'index.html'));
  mainWindow.on('minimize', (e) => {
    if (EMBED || !store.settings.minimizeToTray) return;
    e.preventDefault();
    hideToTray();
  });
  mainWindow.on('close', (e) => {
    if (!EMBED && store.settings.closeToTray && !isQuitting) {
      e.preventDefault();
      return hideToTray();
    }
    if (EMBED) return;   // kayıt pencereden bağımsız sürer
    if (anyBusy() && !isQuitting && !mainWindow.forceClose) {
      const choice = dialog.showMessageBoxSync(mainWindow, {
        type: 'question', buttons: [t('main.closeAnyway'), t('common.cancel')], defaultId: 1, cancelId: 1, title: APP_NAME, message: t('main.closeRecording'),
      });
      if (choice !== 0) e.preventDefault();
    }
  });
  mainWindow.on('show', destroyTray);
  mainWindow.on('closed', () => {
    mainWindow = null;
    if (EMBED) { for (const [id, s] of sessions) if (s.running && s.origin === 'card' && !s.rec.wanted && !fullWindows(id).length) s.stop().catch(() => {}); return; }
    // Ana pencere kapanınca akış pencereleri de kapanır (uygulama biter)
    for (const w of viewers.values()) { w.forceClose = true; w.destroy(); }
  });
  autoPlay();
}

// "Uygulama açılınca oynat" işaretli bağlantılar (oturum başına bir kez)
let autoPlayed = false;
function autoPlay() {
  if (autoPlayed) return;
  autoPlayed = true;
  for (const c of store.connections) if (c.autoPlay) playSession(c.id, 'card').catch(() => {});
}

// ---------------------------------------------------------------------------
// Sistem tepsisi
// ---------------------------------------------------------------------------
let tray = null;
let isQuitting = false;

function hideToTray() {
  ensureTray();
  mainWindow.hide();
  if (!store.settings.trayHintShown) {
    store.settings.trayHintShown = true;
    saveStore({ sync: false });
    tray.displayBalloon({ iconType: 'info', title: t('main.balloonTitle'), content: t('main.balloonBody') });
  }
}

function buildTrayMenu() {
  const list = store.connections.slice().sort((a, b) => a.name.localeCompare(b.name, currentLang()))
    .map((c) => ({ label: c.name, click: () => openViewer(c.id) }));
  return Menu.buildFromTemplate([
    { label: t('main.trayShow'), click: showMainWindow },
    { type: 'separator' },
    { label: t('main.trayConnections'), submenu: list.length ? list : [{ label: t('main.trayNone'), enabled: false }] },
    { type: 'separator' },
    { label: t('main.trayQuit'), click: () => { isQuitting = true; app.quit(); } },
  ]);
}

function ensureTray() {
  if (tray) { tray.setContextMenu(buildTrayMenu()); return; }
  tray = new Tray(nativeImage.createFromPath(ICON).resize({ width: 16, height: 16, quality: 'best' }));
  tray.setToolTip(APP_NAME);
  tray.setContextMenu(buildTrayMenu());
  tray.on('click', showMainWindow);
  tray.on('double-click', showMainWindow);
}

function destroyTray() {
  if (tray) { tray.destroy(); tray = null; }
}

// Tepsiden, Master Tool tepsi uygulamasından ya da ikinci kez çalıştırılınca: gizli/simge durumundaki pencereyi göster
function showMainWindow() {
  if (!EMBED && (!account || (!account.isLoggedIn() && !pendingLogout))) {
    if (!loginWindow) return showLogin(loginNotice);
    if (loginWindow.isMinimized()) loginWindow.restore();
    loginWindow.show();
    loginWindow.focus();
    return;
  }
  if (!mainWindow) createMainWindow();
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
}

// Tek başına çalışırken oturum gerekir; Master UI içinde kayıtlar bu bilgisayarda girişsiz de kullanılır
const mayOpen = () => !!EMBED || !!(account && account.isLoggedIn());

function openViewer(id) {
  if (!mayOpen()) return;
  const c = getConn(id);
  if (!c) return;
  const existing = viewers.get(id);
  if (existing && !existing.isDestroyed()) {
    if (existing.isMinimized()) existing.restore();
    existing.focus();
    return;
  }
  const win = new BrowserWindow({
    width: 1440, height: 900, minWidth: 940, minHeight: 600, backgroundColor: windowBg(),
    title: `${c.name} — ${APP_NAME}`, icon: ICON, autoHideMenuBar: true, webPreferences,
  });
  win.setMenuBarVisibility(false);
  win.loadURL(`vdm://app/renderer/viewer.html?id=${encodeURIComponent(id)}`);
  viewers.set(id, win);
  win.on('closed', () => {
    viewers.delete(id);
    camClose(id);
    const s = sessions.get(id);
    if (!s) return;
    dropSubscriber(id);
    // Karttan başlatıldıysa ya da kayıt sürüyorsa akış kartta devam eder; yoksa durur
    if (s.running && (s.origin === 'card' || s.rec.wanted)) { s.origin = 'card'; s.setProfile('card').catch(() => {}); }
    else if (s.running) s.stop().catch(() => {});
  });
}

function closeViewer(id) {
  const w = viewers.get(id);
  if (w && !w.isDestroyed()) { w.forceClose = true; w.destroy(); }
  viewers.delete(id);
}

// ---------------------------------------------------------------------------
// Akış oturumları
// ---------------------------------------------------------------------------
const sessions = new Map();   // bağlantıId -> StreamSession
const cameras = new Map();    // bağlantıId -> kamera sürücüsü (src/models)
const subscribers = new Map(); // bağlantıId -> Map(webContentsId -> { wc, busy, pending, minGap, last, sentAt })
const lastFrames = new Map();  // bağlantıId -> JPEG (anlık görüntü ve kart küçük resmi için)

const recordRoot = () => store.settings.recordDir || path.join(app.getPath('videos'), APP_NAME);
const safeName = (s) => String(s || '').replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').replace(/[. ]+$/, '').trim().slice(0, 80) || 'stream';
const thumbPath = (id) => userDir('thumbs', `${id}.jpg`);

function getSession(id) {
  let s = sessions.get(id);
  if (s) return s;
  s = new StreamSession(id, {
    getConnection: () => { const c = getConn(id); return c ? connFor(c) : null; },
    ffmpegPath: ffmpegPath(),
    tmpDir: userDir('tmp'),
    hwaccels: caps.hwaccels,
    getInfo: () => (store.local[id] || {}).info || null,
    setInfo: (info) => {
      const loc = getLocal(id);
      const changed = JSON.stringify(summarize(info)) !== JSON.stringify(loc.info ? summarize(loc.info) : null);
      loc.info = info;
      saveStore({ sync: false });
      if (changed) broadcastStore();
    },
    recordDir: (c) => path.join(recordRoot(), safeName(c.name)),
  });
  s.origin = 'card';
  s.on('state', (st) => {
    broadcast('stream:state', st);
    if (st.state === 'idle' || st.state === 'error') saveThumb(id);
    if (EMBED && st.state === 'playing') setTimeout(() => saveThumb(id), 3000);   // widget'taki küçük resim izlerken de gelir
  });
  s.on('stats', (st) => broadcast('stream:stats', st));
  s.on('frame', (frame) => deliverFrame(id, frame));
  s.on('audio', (pcm) => { for (const w of fullWindows(id)) w.webContents.send('stream:audio', { id, data: pcm }); });
  s.on('error', () => {});
  sessions.set(id, s);
  return s;
}

function dropSession(id) {
  const s = sessions.get(id);
  sessions.delete(id);
  subscribers.delete(id);
  lastFrames.delete(id);
  if (s) { s.removeAllListeners('frame'); s.stop().catch(() => {}); }
}

function stopAllSessions() {
  if (droneSessions) droneSessions.closeAll();
  droneWindows.clear();
  flightWindows.clear();
  for (const id of [...cameras.keys()]) camClose(id);
  for (const s of sessions.values()) s.stop().catch(() => {});
  sessions.clear();
  subscribers.clear();
}

// Bir kamerayı tam çözünürlükte gösteren pencereler: akış penceresi ve o kamerayı kullanan açık uçuş pencereleri
function fullWindows(id) {
  const out = [];
  const v = viewers.get(id);
  if (v && !v.isDestroyed()) out.push(v);
  for (const f of store.flights) { if (f.cameraId !== id) continue; const w = flightWindows.get(f.id); if (w && !w.isDestroyed()) out.push(w); }
  return out;
}

async function playSession(id, origin) {
  if (!getConn(id)) return null;
  await needFfmpeg(id);
  const s = getSession(id);
  if (origin === 'card') s.origin = 'card';
  else if (!s.running) s.origin = 'viewer';
  await s.start(fullWindows(id).length ? 'full' : 'card');
  return s.snapshot();
}

// Kareler pencerelere onaylı gönderilir: pencere önceki kareyi çizmeden yenisi yollanmaz, aradakiler atlanır
function deliverFrame(id, frame) {
  lastFrames.set(id, frame);
  const subs = subscribers.get(id);
  if (!subs) return;
  const now = Date.now();
  for (const [wid, sub] of subs) {
    if (sub.wc.isDestroyed()) { subs.delete(wid); continue; }
    if (sub.busy && now - sub.sentAt < 1500) { sub.pending = frame; continue; }
    if (sub.minGap && now - sub.last < sub.minGap) { sub.pending = null; continue; }
    sendFrame(id, sub, frame, now);
  }
}
function sendFrame(id, sub, frame, now) {
  sub.busy = true; sub.pending = null; sub.sentAt = now; sub.last = now;
  sub.wc.send('stream:frame', { id, data: frame });
}
function dropSubscriber(id, wc) {
  const subs = subscribers.get(id);
  if (!subs) return;
  if (wc) subs.delete(wc.id);
  for (const [wid, sub] of subs) if (sub.wc.isDestroyed()) subs.delete(wid);
}

async function saveThumb(id) {
  const frame = lastFrames.get(id);
  if (!frame) return;
  try {
    await fs.promises.mkdir(userDir('thumbs'), { recursive: true });
    await fs.promises.writeFile(thumbPath(id), frame);
    broadcast('thumb:changed', { id, v: Date.now() });
    if (EMBED) embedTouch();
  } catch { /* küçük resim isteğe bağlı */ }
}

let tiles = null;
function tileCache() {
  if (!tiles) tiles = require('./tiles').createTileCache({ dir: () => userDir('tiles'), fetch: (url) => require('electron').net.fetch(url), custom: () => store.settings.flightTiles });
  return tiles;
}
// Çevrimdışı harita: plan (kaç karo), indirme (ilerleme olayıyla), iptal, önbellek bilgisi ve temizleme
ipcMain.handle('tiles:estimate', (_e, q) => tileCache().estimate(q || {}));
ipcMain.handle('tiles:list', () => tileCache().list());
ipcMain.handle('tiles:download', (e, q) => tileCache().download(q || {}, (p) => { try { e.sender.send('tiles:progress', p); } catch { /* pencere kapandı */ } }));
ipcMain.handle('tiles:cancel', () => tileCache().cancel());
ipcMain.handle('tiles:stats', () => tileCache().stats());
ipcMain.handle('tiles:clear', (_e, source) => tileCache().clear(source));

function registerThumbProtocol() {
  allowWindowCapture();
  protocol.handle('vdm', async (req) => {
    const u = new URL(req.url);
    // vdm://app/<src altındaki yol>: akış penceresi buradan yüklenir. COOP/COEP başlıkları sayfayı "cross-origin isolated"
    // yapar; yapay görü (WASM) ancak böyle birden çok iş parçacığı kullanabilir.
    if (u.host === 'app') {
      const file = path.normalize(path.join(__dirname, decodeURIComponent(u.pathname)));
      if (!file.startsWith(__dirname + path.sep)) return new Response('forbidden', { status: 403 });
      const types = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.wasm': 'application/wasm', '.json': 'application/json', '.png': 'image/png', '.svg': 'image/svg+xml' };
      try {
        return new Response(await fs.promises.readFile(file), { status: 200, headers: {
          'Content-Type': types[path.extname(file).toLowerCase()] || 'application/octet-stream', 'Cache-Control': 'no-cache',
          'Cross-Origin-Opener-Policy': 'same-origin', 'Cross-Origin-Embedder-Policy': 'require-corp', 'Cross-Origin-Resource-Policy': 'same-origin',
        } });
      } catch { return new Response('not found', { status: 404 }); }
    }
    // Harita karoları: disk önbelleğinden, yoksa ağdan (src/tiles.js)
    if (u.host === 'tiles') {
      const m = /^\/([a-z_]+)\/(\d+)\/(\d+)\/(\d+)/.exec(u.pathname);
      const data = m ? await tileCache().get(m[1], Number(m[2]), Number(m[3]), Number(m[4])).catch(() => null) : null;
      const headers = { 'Access-Control-Allow-Origin': '*', 'Cross-Origin-Resource-Policy': 'cross-origin' };
      if (!data) return new Response(null, { status: 404, headers });
      const jpg = data[0] === 0xff && data[1] === 0xd8;
      return new Response(data, { status: 200, headers: { ...headers, 'Content-Type': jpg ? 'image/jpeg' : 'image/png', 'Cache-Control': 'max-age=86400' } });
    }
    const id = u.pathname.replace(/^\//, '').replace(/[^a-z0-9]/gi, '');
    if (u.host !== 'thumb' || !id) return new Response('not found', { status: 404 });
    try {
      const data = await fs.promises.readFile(thumbPath(id));
      return new Response(data, { status: 200, headers: { 'Content-Type': 'image/jpeg', 'Cache-Control': 'no-cache' } });
    } catch { return new Response(null, { status: 204 }); } // küçük resim henüz yok: konsolu hatayla doldurma
  });
}

// ---------------------------------------------------------------------------
// IPC — hesap
// ---------------------------------------------------------------------------
ipcMain.handle('account:state', () => ({ ...account.state(), notice: loginNotice, appVersion: APP_VERSION }));

ipcMain.handle('account:login', async (_e, { email, password, remember }) => {
  try {
    const { backupFile } = await account.login(email, password, remember);
    enterApp(backupFile);
    return { ok: true };
  } catch (e) {
    return { ok: false, code: e.code || 'error', message: e.message };
  }
});

ipcMain.handle('account:logout', async (event) => {
  if (anyBusy()) {
    const choice = dialog.showMessageBoxSync(BrowserWindow.fromWebContents(event.sender) || undefined, {
      type: 'question', buttons: [t('acct.logout'), t('common.cancel')], defaultId: 1, cancelId: 1,
      title: APP_NAME, message: t('auth.logoutBusy'),
    });
    if (choice !== 0) return;
  }
  pendingLogout = false;
  await Promise.all([...sessions.values()].map((s) => s.stopRecording().catch(() => {})));
  await account.logout(); // ortak kimliği siler: diğer Mastertool uygulamalarında da çıkış yapılır
  showLogin();
});
ipcMain.handle('account:syncNow', () => account.syncNow());
ipcMain.handle('account:setSync', async (_e, on) => {
  try { await account.setSyncEnabled(on); return { ok: true }; } catch (e) { return { ok: false, code: e.code }; }
});
ipcMain.handle('account:deleteRemote', async () => {
  try { await account.deleteRemote(); return { ok: true }; } catch (e) { return { ok: false, code: e.code }; }
});

// Mastertool düğmesi: portal, uygulamanın dili ve o anki gece/gündüz temasıyla tarayıcıda açılır
ipcMain.handle('app:openMastertool', () => {
  const theme = nativeTheme.shouldUseDarkColors ? 'dark' : 'light';
  shell.openExternal(`https://mastertool.download/?lang=${encodeURIComponent(currentLang())}&theme=${theme}`);
});

// Hesap sayfaları varsayılan tarayıcıda açılır (yalnız bu adresler)
ipcMain.handle('account:openWeb', (_e, page) => {
  const allowed = { forgot: '/sifremi-unuttum', register: '/kayit', account: '/hesabim' };
  if (!allowed[page]) return;
  const q = new URLSearchParams({ lang: currentLang(), theme: nativeTheme.shouldUseDarkColors ? 'dark' : 'light', app: APP_CODE });
  shell.openExternal(`${apiBase()}${allowed[page]}?${q}`);
});

// Windows oturumu açılınca başlat (yalnız paketlenmiş uygulamada; geliştirmede electron.exe kaydedilmesin)
function applyOpenAtLogin() {
  if (!app.isPackaged || EMBED) return;
  app.setLoginItemSettings({ openAtLogin: !!store.settings.openAtLogin, args: ['--hidden'] });
}

ipcMain.handle('app:about', () => ({
  version: APP_VERSION,
  electron: process.versions.electron,
  chrome: process.versions.chrome,
  ffmpeg: caps.version,
  hwaccels: caps.hwaccels,
  protocols: caps.protocols,
  recordDir: recordRoot(),
  dataDir: app.getPath('userData'),
  openAtLogin: app.isPackaged ? app.getLoginItemSettings({ args: ['--hidden'] }).openAtLogin : !!store.settings.openAtLogin,
}));

ipcMain.handle('app:checkUpdate', async () => {
  try {
    return { ok: true, ...(await account.checkUpdate({ manual: true })) };
  } catch (e) {
    return { ok: false, code: e.code || 'error', message: e.message };
  }
});

// Chromium/Electron lisans dosyaları kurulum klasöründe durur
ipcMain.handle('app:openLicenses', () => {
  const file = path.join(path.dirname(process.execPath), 'LICENSES.chromium.html');
  if (fs.existsSync(file)) return shell.openPath(file);
  return shell.openExternal('https://www.electronjs.org/docs/latest#license');
});
ipcMain.on('app:lang', (e) => { e.returnValue = currentLang(); });
ipcMain.on('app:version', (e) => { e.returnValue = APP_VERSION; });
ipcMain.on('app:embedded', (e) => { e.returnValue = !!EMBED; });
ipcMain.handle('app:showMain', () => showMainWindow());
ipcMain.handle('app:copy', (_e, text) => clipboard.writeText(String(text || '')));

// ---------------------------------------------------------------------------
// IPC — depo, bağlantılar, klasörler
// ---------------------------------------------------------------------------
ipcMain.handle('store:get', () => publicStore());

// Yeniden bağlanma gerektirmeyen alanlar (görünüm, kayıt tercihleri, notlar)
const isCamKey = (k) => k === 'model' || /^cam[A-Z]/.test(k);
const SOFT_KEYS = new Set(['name', 'notes', 'folderId', 'color', 'autoPlay', 'fit', 'volume', 'startMuted', 'recFormat', 'recAudio', 'recAudioCodec', 'recSegmentMin', 'recName', 'createdAt', 'id']);

function saveConnection(form) {
  let prev = form.id ? getConn(form.id) : null;
  const before = prev ? plainConn(prev) : null;
  const input = { ...form };
  // Boş bırakılan gizli alan "değiştirme" demektir (pencerelere şifre gönderilmez)
  if (before) for (const k of SECRETS) if (input[k] === '' && input[`keep_${k}`]) input[k] = before[k];
  if (before && before.protocol === 'custom' && input.protocol === 'custom' && input.url === SCHEMA.displayUrl(before)) input.url = before.url;
  const c = Object.assign(SCHEMA.normalize(input), viaOf(form, prev));
  if (!c.name) c.name = t('main.untitled');
  const bad = SCHEMA.validate(c);
  if (bad.length) return { ok: false, invalid: bad };
  const id = prev ? prev.id : uid();
  c.vision = prev ? prev.vision : VISION.normalizeVision(form.vision);
  const next = lockConn({ ...c, id, createdAt: prev ? prev.createdAt : Date.now(), folderId: form.folderId ?? (prev ? prev.folderId : null) ?? null });
  if (prev) store.connections[store.connections.indexOf(prev)] = next; else store.connections.push(next);
  saveStore();
  broadcastStore();
  const w = viewers.get(id);
  if (w && !w.isDestroyed()) w.setTitle(`${c.name} — ${APP_NAME}`);
  for (const fw of fullWindows(id)) fw.webContents.send('connection:changed', publicConn(next));
  // Çalışan oturum: ağ ya da çözme ayarı değiştiyse yeni ayarlarla yeniden bağlan
  const s = sessions.get(id);
  if (s && before) {
    const hard = Object.keys(c).some((k) => !SOFT_KEYS.has(k) && !isCamKey(k) && JSON.stringify(c[k]) !== JSON.stringify(before[k]));
    if (hard && s.running) s.reload().catch(() => {});
    else s.update(connFor(next));
  }
  // Kamera kontrolü: model, adres ya da kontrol ayarı değiştiyse bağlantı yeni ayarlarla yeniden kurulur
  if (before && cameras.has(id) && ['host', ...Object.keys(c).filter(isCamKey)].some((k) => JSON.stringify(c[k]) !== JSON.stringify(before[k]))) {
    const was = cameras.get(id).connected;
    camClose(id);
    if (was && SCHEMA.modelOf(c)) camOpen(id);
  }
  return { ok: true, id };
}

ipcMain.handle('connection:save', (_e, form) => saveConnection(form || {}));
// Düzenleme formu için: gizli alanlar dışında tüm alanlar (şifre yerine "kayıtlı" bilgisi)
ipcMain.handle('connection:get', (_e, id) => { const c = getConn(id); return c ? publicConn(c) : null; });

function deleteConnection(id) {
  closeViewer(id);
  dropSession(id);
  store.connections = store.connections.filter((c) => c.id !== id);
  delete store.local[id];
  saveStore();
  broadcastStore();
  fs.promises.rm(thumbPath(id), { force: true }).catch(() => {});
}
ipcMain.handle('connection:delete', (_e, id) => deleteConnection(id));

ipcMain.handle('connection:duplicate', (_e, id) => {
  const c = getConn(id);
  if (!c) return;
  store.connections.push({ ...JSON.parse(JSON.stringify(c)), id: uid(), name: c.name + t('main.copySuffix'), createdAt: Date.now(), autoPlay: false });
  saveStore();
  broadcastStore();
});

ipcMain.handle('connection:move', (_e, { id, folderId }) => {
  const c = getConn(id);
  if (c) c.folderId = folderId || null;
  saveStore();
  broadcastStore();
});

ipcMain.handle('connection:open', (_e, id) => openViewer(id));

// "Bağlantıyı sına": kaydetmeden geçici bir oturumla bağlanır; akış bilgisi ve bir kare döner
ipcMain.handle('connection:test', async (_e, form) => {
  const input = { ...form };
  const prev = form.id ? getConn(form.id) : null;
  if (prev) { const before = plainConn(prev); for (const k of SECRETS) if (input[k] === '' && input[`keep_${k}`]) input[k] = before[k]; if (input.protocol === 'custom' && input.url === SCHEMA.displayUrl(before)) input.url = before.url; }
  const c = SCHEMA.normalize({ ...input, name: input.name || 'test', reconnect: false, capture: 'off' });
  const bad = SCHEMA.validate(c);
  if (bad.length) return { ok: false, invalid: bad };
  c.bridge = viaRoute('cam', { id: form.id || '', via: form.via === undefined ? (prev && prev.via) || '' : c.via });   // sınama da seçilen bilgisayardan yapılır
  let info = null;
  const s = new StreamSession(`test-${uid()}`, {
    getConnection: () => c, ffmpegPath: ffmpegPath(), tmpDir: userDir('tmp'), hwaccels: caps.hwaccels,
    getInfo: () => info, setInfo: (i) => { info = i; }, recordDir: () => userDir('tmp'),
  });
  s.on('error', () => {});
  let frame = null;
  s.on('frame', (f) => { frame = f; });
  await needFfmpeg();
  s.deps.hwaccels = caps.hwaccels;
  const limit = (c.timeout + 15) * 1000;
  try {
    await s.start('card');
    const t0 = Date.now();
    // kare gelene, hata oluşana ya da (yalnız sesli akışta) bilgi alınana dek bekle
    await new Promise((resolve) => {
      const tick = setInterval(() => {
        const audioOnly = info && !info.streams.some((x) => x.type === 'video');
        if (frame || s.state === 'error' || audioOnly || Date.now() - t0 > limit) { clearInterval(tick); resolve(); }
      }, 100);
    });
    const ok = !!frame || !!(info && info.streams.length && s.state !== 'error');
    return { ok, info, error: ok ? null : (s.error || { code: 'timeout', detail: '' }), frame: frame ? `data:image/jpeg;base64,${frame.toString('base64')}` : null, command: s.command };
  } finally {
    s.stop().catch(() => {});
  }
});

function saveFolder({ id, name, parentId, section }) {
  let f = id ? store.folders.find((x) => x.id === id) : null;
  if (!f) {
    f = { id: uid(), parentId: parentId || null, ...(section === 'drones' ? { section } : {}) };
    store.folders.push(f);
  }
  f.name = String(name).trim();
  saveStore();
  broadcastStore();
  return f.id;
}
ipcMain.handle('folder:save', (_e, f) => saveFolder(f || {}));

ipcMain.handle('folder:move', (_e, { id, parentId }) => {
  let p = parentId;
  while (p) {
    if (p === id) return false;
    p = (store.folders.find((x) => x.id === p) || {}).parentId;
  }
  const f = store.folders.find((x) => x.id === id);
  if (f) f.parentId = parentId || null;
  saveStore();
  broadcastStore();
  return true;
});

function deleteFolder(id) {
  const f = store.folders.find((x) => x.id === id);
  if (!f) return;
  for (const c of store.connections) if (c.folderId === id) c.folderId = f.parentId || null;
  for (const d of store.drones) if (d.folderId === id) d.folderId = f.parentId || null;
  for (const sub of store.folders) if (sub.parentId === id) sub.parentId = f.parentId || null;
  store.folders = store.folders.filter((x) => x.id !== id);
  saveStore();
  broadcastStore();
}
ipcMain.handle('folder:delete', (_e, id) => deleteFolder(id));

// Görünüm ayarları (panel boyutları vb.) sessizce kaydedilir, yayınlanmaz ve senkronlanmaz
const QUIET_SETTINGS = ['mapSource', 'mapTerrain', 'mapScene', 'cesiumToken', 'flightGlobe', 'flightHudStyle', 'flightTm', 'missionView', 'missionDrone', 'msDefaultsOpen', 'flightTakeoffAlt', 'flightTilt', 'flightFlat', 'flightOpsFolded', 'flightHud', 'flightFollow', 'flightStyle', 'flightTerrain', 'droneLogOpen', 'droneSideOpen', 'droneLogHeight', 'droneSideWidth', 'droneModule', 'section', 'visionModels', 'panelTab', 'panelOpen', 'panelWidth', 'bottomOpen', 'bottomHeight', 'infoWidth', 'chartRange', 'cardSize', 'openAtLogin', 'minimizeToTray', 'closeToTray', 'trayHintShown', 'recordDir'];

ipcMain.handle('settings:set', (_e, patch) => {
  Object.assign(store.settings, patch);
  const loud = Object.keys(patch).some((k) => !QUIET_SETTINGS.includes(k));
  saveStore({ sync: loud });
  if ('appTheme' in patch) applyAppTheme();
  if ('openAtLogin' in patch) applyOpenAtLogin();
  if ('language' in patch) {
    applyLanguage();
    if (tray) tray.setContextMenu(buildTrayMenu());
    if (mainWindow) mainWindow.webContents.reload();
    if (loginWindow) loginWindow.webContents.reload();
    return;
  }
  if (loud || ['minimizeToTray', 'closeToTray', 'recordDir', 'cardSize'].some((k) => k in patch)) broadcastStore();
});

ipcMain.handle('dialog:pickDir', async (event, defaultPath) => {
  const win = BrowserWindow.fromWebContents(event.sender);
  const r = await dialog.showOpenDialog(win, { title: t('main.pickRecordDir'), defaultPath: defaultPath || recordRoot(), properties: ['openDirectory', 'createDirectory'] });
  return r.canceled ? null : r.filePaths[0];
});

ipcMain.handle('dialog:pickSdp', async (event) => {
  const win = BrowserWindow.fromWebContents(event.sender);
  const r = await dialog.showOpenDialog(win, { title: t('main.pickSdp'), properties: ['openFile'], filters: [{ name: 'SDP', extensions: ['sdp', 'txt'] }, { name: '*', extensions: ['*'] }] });
  if (r.canceled) return null;
  try { return (await fs.promises.readFile(r.filePaths[0], 'utf8')).slice(0, 8000); } catch { return null; }
});

// ---------------------------------------------------------------------------
// IPC — akış
// ---------------------------------------------------------------------------
ipcMain.handle('stream:states', () => [...sessions.values()].map((s) => s.snapshot()));
ipcMain.handle('stream:state', (_e, id) => (sessions.has(id) ? sessions.get(id).snapshot() : null));
ipcMain.handle('stream:play', (event, { id, origin }) => playSession(id, origin || 'card'));
ipcMain.handle('stream:stop', async (_e, id) => {
  const s = sessions.get(id);
  if (!s) return null;
  const rec = s.rec.wanted ? s.recState() : null;
  await s.stop();
  return { rec };
});
ipcMain.handle('stream:restart', async (_e, id) => {
  const s = sessions.get(id);
  if (!s) return;
  if (s.running) await s.reload(); else await playSession(id, s.origin);
});
ipcMain.handle('stream:history', (_e, id) => (sessions.has(id) ? sessions.get(id).history : []));

ipcMain.handle('stream:subscribe', (event, { id, on }) => {
  const wc = event.sender;
  if (!on) return dropSubscriber(id, wc);
  let subs = subscribers.get(id);
  if (!subs) { subs = new Map(); subscribers.set(id, subs); }
  // Ana pencere (kartlar) saniyede en çok ~10 kare alır; akış penceresi sınırsız
  const isViewer = fullWindows(id).some((w) => w.webContents === wc);
  subs.set(wc.id, { wc, busy: false, pending: null, minGap: isViewer ? 0 : 90, last: 0, sentAt: 0 });
  const frame = lastFrames.get(id);
  const s = sessions.get(id);
  if (frame && s && s.running) sendFrame(id, subs.get(wc.id), frame, Date.now());
});
ipcMain.on('stream:ack', (event, id) => {
  const subs = subscribers.get(id);
  const sub = subs && subs.get(event.sender.id);
  if (!sub) return;
  sub.busy = false;
  if (sub.pending) sendFrame(id, sub, sub.pending, Date.now());
});

// Anlık görüntü: son kareyi kayıt klasörüne JPEG olarak yazar
ipcMain.handle('stream:saveFrame', async (_e, id) => {
  const frame = lastFrames.get(id);
  const c = getConn(id);
  if (!frame || !c) return null;
  const dir = path.join(recordRoot(), safeName(c.name));
  await fs.promises.mkdir(dir, { recursive: true });
  const d = new Date();
  const p2 = (n) => String(n).padStart(2, '0');
  const file = path.join(dir, `${safeName(c.name)}_${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())}_${p2(d.getHours())}-${p2(d.getMinutes())}-${p2(d.getSeconds())}.jpg`);
  await fs.promises.writeFile(file, frame);
  return file;
});

// Kayıt
// Görüntü çözücü (FFmpeg) Master UI'de ilk kullanımda indirilir; inene dek akış "bağlanıyor" görünür
let ffmpegWait = null;
async function needFfmpeg(id) {
  if (!EMBED || process.env.VDM_FFMPEG || fs.existsSync(EMBED.ffmpegFile)) return;
  if (id) broadcast('stream:state', { ...getSession(id).snapshot(), state: 'connecting', running: true });
  if (!ffmpegWait) ffmpegWait = EMBED.ffmpeg().then(() => detectCaps()).finally(() => { ffmpegWait = null; });
  try { await ffmpegWait; } catch { /* inmedi: oturum kendi hatasını gösterir */ }
  const s = id && sessions.get(id); if (s) s.deps.hwaccels = caps.hwaccels;
}
async function recordStart(id) {
  if (!getConn(id)) return null;
  await needFfmpeg(id);
  return getSession(id).startRecording();
}
ipcMain.handle('rec:start', async (_e, id) => {
  return recordStart(id);
});
ipcMain.handle('rec:stop', async (_e, id) => {
  const s = sessions.get(id);
  return s ? s.stopRecording() : null;
});
ipcMain.handle('rec:reveal', (_e, file) => {
  if (!file) return shell.openPath(recordRoot());
  if (/%/.test(file) || !fs.existsSync(file)) return shell.openPath(path.dirname(file));
  shell.showItemInFolder(file);
});
ipcMain.handle('rec:openFile', (_e, file) => (file && fs.existsSync(file) ? shell.openPath(file) : null));
ipcMain.handle('rec:openDir', async (_e, id) => {
  const c = id ? getConn(id) : null;
  const dir = c ? path.join(recordRoot(), safeName(c.name)) : recordRoot();
  await fs.promises.mkdir(dir, { recursive: true });
  shell.openPath(dir);
});

// Akış verisi (HEX / paketler)
const tapOf = (id) => { const s = sessions.get(id); return s ? s.tap : null; };
ipcMain.handle('tap:tail', (_e, { id, bytes }) => {
  const tap = tapOf(id);
  if (!tap) return null;
  const n = Math.min(65536, Math.max(64, Number(bytes) || 2048));
  const { base, data } = tap.tail(n);
  return { base, data, total: tap.total, ...tap.drain(120) };
});
ipcMain.handle('tap:snapshot', (_e, id) => { const tap = tapOf(id); return tap ? tap.snapshot() : null; });
ipcMain.handle('tap:clear', (_e, id) => { const tap = tapOf(id); if (tap) tap.clear(); });
ipcMain.handle('tap:save', async (event, { id, base, length }) => {
  const tap = tapOf(id);
  const c = getConn(id);
  if (!tap || !c) return null;
  const win = BrowserWindow.fromWebContents(event.sender);
  const res = await dialog.showSaveDialog(win, {
    title: t('main.saveDump'), defaultPath: path.join(app.getPath('documents'), `${safeName(c.name)}-dump.bin`),
    filters: [{ name: 'BIN', extensions: ['bin'] }],
  });
  if (res.canceled || !res.filePath) return null;
  const { data } = length ? tap.read(base, base + length) : tap.snapshot();
  await fs.promises.writeFile(res.filePath, data);
  return res.filePath;
});

// ---------------------------------------------------------------------------
// Dronlar ve uçuşlar: kayıtlar, pencereler, araç oturumları (src/drone)
// ---------------------------------------------------------------------------
const droneWindows = new Map();  // dronId → pencere
const missionWindows = new Map(); // görevId → pencere
const flightWindows = new Map(); // uçuşId → pencere
// Kayıt oynatma: geçici (saklanmayan) dron + uçuş çifti; kimlik "replay-…"
const replays = new Map(); // kimlik → { drone, flight, log }
const getDrone = (id) => store.drones.find((d) => d.id === id) || (replays.has(id) ? replays.get(id).drone : null);
const getFlight = (id) => store.flights.find((f) => f.id === id) || (replays.has(id) ? replays.get(id).flight : null);
let flightLogs = null;
function droneLogs() {
  if (!flightLogs) flightLogs = require('./drone/flightlog').createFlightLog({ dir: () => userDir('logs') });
  return flightLogs;
}

// Bir dronun olaylarını ilgili pencerelere dağıtır: dron penceresi + o dronu kullanan uçuş pencereleri
function droneEmit(channel, payload) {
  // Araç türü araçtan öğrenilince kayda yazılır: bağlı değilken de doğru simge ve yerleşim gösterilsin
  if (channel === 'drone:state' && payload.state && payload.state.linked && payload.state.vehicle && payload.state.vehicle !== 'other' && !replays.has(payload.id)) {
    const d = store.drones.find((x) => x.id === payload.id);
    const frame = (payload.state.frame && payload.state.frame.name) || '';
    if (d && (!d.detected || d.detected.vehicle !== payload.state.vehicle || d.detected.mavType !== payload.state.mavType || (frame && d.detected.frame !== frame))) {
      d.detected = { vehicle: payload.state.vehicle, mavType: payload.state.mavType || 0, frame: frame || (d.detected && d.detected.frame) || '' };
      saveStore();
      broadcastStore();
    }
  }
  const targets = [droneWindows.get(payload.id), ...store.flights.filter((f) => f.droneId === payload.id).map((f) => flightWindows.get(f.id)), replays.has(payload.id) ? flightWindows.get(payload.id) : null];
  for (const w of targets) if (w && !w.isDestroyed()) w.webContents.send(channel, payload);
  if (EMBED && channel === 'drone:state') embedTouch();
  if (channel === 'drone:state' && !replays.has(payload.id) && mainWindow && !mainWindow.isDestroyed()) {
    const st = payload.state || {};
    mainWindow.webContents.send('drone:brief', { id: payload.id, connected: !!st.connected, linked: !!st.linked, armed: !!st.armed, mode: st.mode || '', error: st.error || null });
  }
}

let droneSessions = null;
function drones() {
  if (droneSessions) return droneSessions;
  const { createDroneSessions } = require('./drone/sessions');
  const paramCache = new Map();
  droneSessions = createDroneSessions({
    getDrone,
    emit: droneEmit,
    recorder: droneLogs(),
    createVehicle: (d) => {
      if (replays.has(d.id)) { const { ReplayVehicle } = require('./drone/flightlog'); return new ReplayVehicle(replays.get(d.id).log); }
      if (d.firmware === 'betaflight') { const { BfVehicle } = require('./drone/betaflight'); return new BfVehicle(droneLink(d), { streamRate: d.streamRate }); } // MSP + CLI
      const { MavVehicle } = require('./drone/vehicle');
      return new MavVehicle(droneLink(d), { gcsSysid: d.gcsSysid, streamRate: d.streamRate, firmwareHint: d.firmware === 'px4' ? 'px4' : 'ardupilot' });
    },
    paramDefs: (firmware, vehicle) => {
      const key = `${firmware}/${vehicle}`;
      if (!paramCache.has(key)) { try { paramCache.set(key, require('./drone/paramdefs').load(firmware, vehicle)); } catch { paramCache.set(key, null); } }
      const defs = paramCache.get(key);
      return defs ? { lookup: defs.lookup, groupOf: require('./drone/paramdefs').groupOf } : null;
    },
  });
  return droneSessions;
}

function saveDrone(form) {
  const prev = form.id ? getDrone(form.id) : null;
  const d = Object.assign(DRONE.normalize(form), viaOf(form, prev));
  const bad = DRONE.validate(d);
  if (bad.length) return { ok: false, invalid: bad };
  const id = prev ? prev.id : uid();
  const next = { ...d, id, folderId: form.folderId !== undefined ? form.folderId || null : (prev && prev.folderId) || null, createdAt: prev ? prev.createdAt : Date.now() };
  if (prev) store.drones[store.drones.indexOf(prev)] = next; else store.drones.push(next);
  saveStore();
  broadcastStore();
  const w = droneWindows.get(id);
  if (w && !w.isDestroyed()) { w.setTitle(`${d.name} — ${APP_NAME}`); w.webContents.send('drone:changed', next); }
  // Bağlantı ayarı değiştiyse açık oturum yeni ayarla yeniden kurulur
  if (prev && droneSessions && droneSessions.get(id) && JSON.stringify(DRONE.linkConfig(prev)) + prev.firmware + (prev.via || '') !== JSON.stringify(DRONE.linkConfig(next)) + next.firmware + (next.via || '')) {
    droneSessions.close(id);
    droneSessions.connect(id);
  }
  return { ok: true, id };
}

function openSubWindow(map, id, page, title, size) {
  if (!mayOpen()) return;
  const existing = map.get(id);
  if (existing && !existing.isDestroyed()) { if (existing.isMinimized()) existing.restore(); existing.focus(); return existing; }
  const win = new BrowserWindow({ width: size[0], height: size[1], minWidth: 1000, minHeight: 640, backgroundColor: windowBg(), title: `${title} — ${APP_NAME}`, icon: ICON, autoHideMenuBar: true, webPreferences });
  win.setMenuBarVisibility(false);
  win.loadURL(`vdm://app/renderer/${page}${page.includes('?') ? '' : '?'}id=${encodeURIComponent(id)}`);
  map.set(id, win);
  return win;
}

// Dron penceresi kapanınca, o dronu kullanan açık uçuş yoksa bağlantı kesilir
function releaseDrone(droneId) {
  const usedByFlight = store.flights.some((f) => f.droneId === droneId && flightWindows.has(f.id));
  if (!droneWindows.has(droneId) && !usedByFlight && droneSessions) droneSessions.close(droneId);
}

function openDrone(id) {
  const d = getDrone(id);
  if (!d) return;
  const win = openSubWindow(droneWindows, id, 'drone.html', d.name, [1500, 920]);
  if (win && !win.droneBound) { win.droneBound = true; win.on('closed', () => { droneWindows.delete(id); releaseDrone(id); }); }
}

function openFlight(id) {
  const f = getFlight(id);
  if (!f) return;
  const win = openSubWindow(flightWindows, id, `flight.html?cam=${f.cameraId && getConn(f.cameraId) ? encodeURIComponent(f.cameraId) : ''}&`, f.name, [1600, 960]);
  if (win && !win.flightBound) {
    win.flightBound = true;
    win.on('closed', () => {
      flightWindows.delete(id);
      if (EMBED) embedTouch();
      if (f.droneId) releaseDrone(f.droneId);
      replays.delete(id);
      // Kamera akışı yalnızca bu uçuş için açıldıysa durdurulur
      const s = f.cameraId && sessions.get(f.cameraId);
      if (s && !viewers.has(f.cameraId)) { dropSubscriber(f.cameraId); if (s.running && s.origin !== 'card' && !s.rec.wanted) s.stop().catch(() => {}); else if (s.running) s.setProfile('card').catch(() => {}); }
      camClose(f.cameraId);
    });
  }
}

ipcMain.handle('drone:save', (_e, form) => saveDrone(form || {}));
ipcMain.handle('drone:get', (_e, id) => getDrone(id));
ipcMain.handle('drone:move', (_e, { id, folderId }) => { const d = store.drones.find((x) => x.id === id); if (d) d.folderId = folderId || null; saveStore(); broadcastStore(); });
function deleteDrone(id) {
  const d = getDrone(id);
  if (!d) return;
  const w = droneWindows.get(id);
  if (w && !w.isDestroyed()) w.destroy();
  if (droneSessions) droneSessions.close(id);
  store.drones = store.drones.filter((x) => x.id !== id);
  for (const f of store.flights) if (f.droneId === id) f.droneId = null;
  saveStore();
  broadcastStore();
}
ipcMain.handle('drone:delete', (_e, id) => deleteDrone(id));
ipcMain.handle('drone:duplicate', (_e, id) => {
  const d = getDrone(id);
  if (!d) return;
  store.drones.push({ ...d, id: uid(), name: d.name + t('main.copySuffix'), createdAt: Date.now() });
  saveStore();
  broadcastStore();
});
ipcMain.handle('drone:open', (_e, id) => openDrone(id));
ipcMain.handle('drone:ports', async (_e, via) => { try { const g = GK.viaId(via); return g ? await gk.ports(g) : await require('./drone/link').listSerialPorts(); } catch { return []; } });
ipcMain.handle('drone:connect', (_e, id) => drones().connect(id));
ipcMain.handle('drone:disconnect', (_e, id) => { drones().close(id); return null; });
ipcMain.handle('drone:state', (_e, id) => drones().state(id));
ipcMain.handle('drone:recent', (_e, id) => drones().recent(id));
ipcMain.handle('drone:call', (_e, { id, method, args }) => drones().call(id, String(method), args));
ipcMain.handle('drone:params', (_e, id) => drones().params(id, currentLang()));
ipcMain.handle('drone:briefs', () => (droneSessions ? store.drones.map((d) => { const st = droneSessions.state(d.id); return st ? { id: d.id, connected: !!st.connected, linked: !!st.linked, armed: !!st.armed, mode: st.mode || '' } : null; }).filter(Boolean) : []));
// Parametre dosyası (Mission Planner biçimi: AD,DEĞER satırları)
ipcMain.handle('drone:paramsExport', async (event, { id, text }) => {
  const d = getDrone(id);
  const res = await dialog.showSaveDialog(BrowserWindow.fromWebContents(event.sender), { title: t('dr.paramSave'), defaultPath: path.join(app.getPath('documents'), `${safeName(d ? d.name : 'drone')}.param`), filters: [{ name: 'Parameters', extensions: ['param', 'parm', 'txt'] }] });
  if (res.canceled || !res.filePath) return null;
  await fs.promises.writeFile(res.filePath, String(text || ''));
  return res.filePath;
});
ipcMain.handle('drone:paramsImport', async (event) => {
  const res = await dialog.showOpenDialog(BrowserWindow.fromWebContents(event.sender), { title: t('dr.paramLoad'), properties: ['openFile'], filters: [{ name: 'Parameters', extensions: ['param', 'parm', 'params', 'txt'] }] });
  if (res.canceled || !res.filePaths.length) return null;
  try { return { file: res.filePaths[0], text: (await fs.promises.readFile(res.filePaths[0], 'utf8')).slice(0, 2000000) }; } catch { return null; }
});

function saveFlight(form) {
  if (form.id && replays.has(form.id)) { if (form.layout) replays.get(form.id).flight.layout = form.layout; return { ok: true, id: form.id }; }
  const prev = form.id ? getFlight(form.id) : null;
  const f = DRONE.normalizeFlight({ ...(prev || {}), ...form });
  if (!f.name) return { ok: false, invalid: ['name'] };
  if (!f.droneId || !getDrone(f.droneId)) return { ok: false, invalid: ['droneId'] };
  if (f.cameraId && !getConn(f.cameraId)) f.cameraId = null;
  const id = prev ? prev.id : uid();
  const next = { ...f, id, createdAt: prev ? prev.createdAt : Date.now() };
  if (prev) store.flights[store.flights.indexOf(prev)] = next; else store.flights.push(next);
  saveStore();
  broadcastStore();
  const w = flightWindows.get(id);
  if (w && !w.isDestroyed()) {
    // Dron ya da kamera değiştiyse pencere yeni seçimle yeniden yüklenir
    if (prev && (prev.droneId !== next.droneId || prev.cameraId !== next.cameraId)) w.loadURL(`vdm://app/renderer/flight.html?cam=${next.cameraId ? encodeURIComponent(next.cameraId) : ''}&id=${encodeURIComponent(id)}`);
    else w.webContents.send('flight:changed', next);
  }
  return { ok: true, id };
}
ipcMain.handle('flight:save', (_e, form) => saveFlight(form || {}));
ipcMain.handle('flight:get', (_e, id) => getFlight(id));
function deleteFlight(id) {
  const w = flightWindows.get(id);
  if (w && !w.isDestroyed()) w.destroy();
  store.flights = store.flights.filter((x) => x.id !== id);
  saveStore();
  broadcastStore();
}
ipcMain.handle('flight:delete', (_e, id) => deleteFlight(id));
ipcMain.handle('flight:open', (_e, id) => openFlight(id));

// ---- Görevler: plan kayıtları, düzenleyici penceresi, dosya içe/dışa aktarma, araca yükleme / araçtan okuma ----
const MISSION = require('./drone/mission');
const getMission = (id) => (store.missions || []).find((m) => m.id === id) || null;
// Kartlar için özet (liste yayınında öğelerin tamamı gönderilmez)
function missionBrief(m) {
  let st = { count: 0, distance: 0, time: 0 };
  try { st = MISSION.stats(m); } catch { /* bozuk kayıt */ }
  const pts = [];
  try { for (const q of MISSION.path(m)) pts.push([q.lat, q.lon]); } catch { /* yok */ }
  return { id: m.id, name: m.name, vehicle: m.vehicle, createdAt: m.createdAt, updatedAt: m.updatedAt || m.createdAt, count: st.count, distance: st.distance, time: st.time, fence: m.fence.polygons.length + m.fence.circles.length, rally: m.rally.length, preview: pts.length > 200 ? pts.filter((_, i) => i % Math.ceil(pts.length / 200) === 0) : pts };
}
function saveMission(form, sender) {
  if (!store.missions) store.missions = [];
  const prev = form.id ? getMission(form.id) : null;
  const m = MISSION.normalize({ ...(prev || {}), ...form });
  if (!m.name) return { ok: false, invalid: ['name'] };
  const id = prev ? prev.id : uid();
  const next = { ...m, id, createdAt: prev ? prev.createdAt : Date.now(), updatedAt: Date.now() };
  if (prev) store.missions[store.missions.indexOf(prev)] = next; else store.missions.push(next);
  saveStore();
  broadcastStore();
  // Düzenleyici penceresi kendi kaydettiğini yeniden yüklemez
  const w = missionWindows.get(id);
  if (w && !w.isDestroyed() && w.webContents !== sender) w.webContents.send('mission:changed', next);
  return { ok: true, id };
}
function openMission(id) {
  const m = getMission(id);
  if (!m) return;
  const win = openSubWindow(missionWindows, id, 'mission.html', m.name, [1600, 960]);
  if (win && !win.missionBound) { win.missionBound = true; win.on('closed', () => missionWindows.delete(id)); }
}
ipcMain.handle('mission:save', (e, form) => saveMission(form || {}, e.sender));
ipcMain.handle('mission:get', (_e, id) => getMission(id));
ipcMain.handle('mission:open', (_e, id) => openMission(id));
ipcMain.handle('mission:duplicate', (_e, id) => { const m = getMission(id); return m ? saveMission({ ...m, id: undefined, name: `${m.name} (2)` }) : null; });
ipcMain.handle('mission:delete', (_e, id) => {
  const w = missionWindows.get(id);
  if (w && !w.isDestroyed()) w.destroy();
  store.missions = (store.missions || []).filter((x) => x.id !== id);
  saveStore();
  broadcastStore();
});
// Dosyaya aktar: QGroundControl .plan ya da Mission Planner .waypoints
ipcMain.handle('mission:export', async (event, { doc, format, firmware } = {}) => {
  const m = MISSION.normalize(doc || {});
  const wpl = format === 'waypoints';
  const res = await dialog.showSaveDialog(BrowserWindow.fromWebContents(event.sender), { defaultPath: path.join(app.getPath('documents'), `${safeName(m.name || 'mission')}.${wpl ? 'waypoints' : 'plan'}`),
    filters: wpl ? [{ name: 'Mission Planner', extensions: ['waypoints', 'txt'] }] : [{ name: 'QGroundControl', extensions: ['plan'] }] });
  if (res.canceled || !res.filePath) return null;
  await fs.promises.writeFile(res.filePath, wpl ? MISSION.toWpl(m) : JSON.stringify(MISSION.toPlan(m, { firmware }), null, 2), 'utf8');
  return res.filePath;
});
// Dosyadan al: biçim içerikten anlaşılır
ipcMain.handle('mission:import', async (event) => {
  const res = await dialog.showOpenDialog(BrowserWindow.fromWebContents(event.sender), { properties: ['openFile'], filters: [{ name: 'Mission', extensions: ['plan', 'waypoints', 'txt', 'mission', 'json'] }, { name: '*', extensions: ['*'] }] });
  if (res.canceled || !res.filePaths.length) return null;
  try {
    const text = (await fs.promises.readFile(res.filePaths[0], 'utf8')).slice(0, 8000000);
    const doc = /^\s*QGC WPL/.test(text) ? MISSION.fromWpl(text) : MISSION.fromPlan(text);
    return { ok: true, file: res.filePaths[0], name: path.basename(res.filePaths[0]).replace(/\.[^.]+$/, ''), doc, skipped: doc.skipped || 0 };
  } catch (e) { return { ok: false, error: String((e && e.message) || e) }; }
});
// Araçla görev alışverişi: gerekirse bağlanır; yalnız bu iş için bağlandıysa iş bitince bağlantıyı bırakır.
//   op: 'upload' (doc gerekir) | 'download' | 'clear'
ipcMain.handle('mission:vehicle', async (_e, { droneId, op, doc } = {}) => {
  if (!getDrone(droneId)) return { ok: false, error: 'not_found' };
  const ds = drones();
  const before = ds.state(droneId);
  const wasOpen = !!(before && before.connected);
  try {
    if (!wasOpen) await ds.connect(droneId);
    const until = Date.now() + 10000;
    while (Date.now() < until) { const st = ds.state(droneId); if (st && st.linked) break; if (st && st.error) return { ok: false, error: st.error }; await new Promise((r) => setTimeout(r, 150)); }
    const st = ds.state(droneId);
    if (!st || !st.linked) return { ok: false, error: 'timeout' };
    if (op === 'upload') return await ds.call(droneId, 'uploadMission', [MISSION.normalize(doc || {})]);
    if (op === 'download') return await ds.call(droneId, 'downloadMission', []);
    if (op === 'clear') return await ds.call(droneId, 'clearMission', []);
    return { ok: false, error: 'unsupported' };
  } finally { if (!wasOpen) releaseDrone(droneId); }
});

// ---- Telemetri kayıtları: listeleme, silme, klasör, oynatma ----
ipcMain.handle('dronelog:list', (_e, droneId) => (getDrone(droneId) ? droneLogs().list(droneId) : []));
ipcMain.handle('dronelog:delete', (_e, { droneId, file } = {}) => { try { return droneLogs().remove(droneId, file); } catch { return false; } });
ipcMain.handle('dronelog:openDir', (_e, droneId) => { const dir = droneLogs().dirOf(droneId); fs.mkdirSync(dir, { recursive: true }); return shell.openPath(dir); });
ipcMain.handle('dronelog:replay', (_e, { droneId, file } = {}) => {
  const d = getDrone(droneId);
  if (!d) return { ok: false, error: 'not_found' };
  let log = null;
  try { log = droneLogs().read(droneId, file); } catch { log = null; }
  if (!log || !log.records.length) return { ok: false, error: 'empty' };
  const id = `replay-${uid()}`;
  const when = new Date(log.header.startedAt);
  const name = `${d.name} — ${when.toLocaleDateString()} ${when.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`;
  replays.set(id, { log, drone: { ...d, id, name: d.name, replay: true }, flight: { id, name, droneId: id, cameraId: null, layout: 'map', replay: true } });
  drones(); // oturum yöneticisi hazır olsun
  openFlight(id);
  return { ok: true, id };
});

// ---- Uçuş penceresinin tamamını videoya kaydetme (harita + kamera + HUD + paneller) ----
// Pencere kendi görüntüsünü getDisplayMedia ile alır (yalnız uçuş penceresine izin verilir), MediaRecorder parçalarını
// buraya yollar; kayıt bitince ffmpeg ile yeniden paketlenir (süre ve ileri-geri sarma bilgisi için).
const screenRecs = new Map(); // webContents kimliği → { raw, out, stream, bytes }
function allowWindowCapture() {
  session.defaultSession.setDisplayMediaRequestHandler((request, callback) => {
    const ok = request.frame && String(request.frame.url || '').startsWith('vdm://app/renderer/flight.html');
    try { callback(ok ? { video: request.frame } : {}); } catch { /* reddedildi */ }
  });
}
function finishScreenRec(wcId) {
  const r = screenRecs.get(wcId);
  if (!r) return Promise.resolve({ ok: false, error: 'not_recording' });
  screenRecs.delete(wcId);
  return new Promise((resolve) => {
    r.stream.end(() => {
      if (!r.bytes) { fs.rm(r.raw, { force: true }, () => {}); resolve({ ok: false, error: 'empty' }); return; }
      execFile(ffmpegPath(), ['-hide_banner', '-loglevel', 'error', '-y', '-i', r.raw, '-c', 'copy', r.out], { windowsHide: true, timeout: 300000 }, (err) => {
        if (err || !fs.existsSync(r.out) || !fs.statSync(r.out).size) { fs.rm(r.out, { force: true }, () => {}); resolve({ ok: true, file: r.raw, bytes: r.bytes }); return; }
        fs.rm(r.raw, { force: true }, () => {});
        resolve({ ok: true, file: r.out, bytes: fs.statSync(r.out).size });
      });
    });
  });
}
ipcMain.handle('screenrec:start', (e, { name, mime } = {}) => {
  const wc = e.sender;
  if (screenRecs.has(wc.id)) return { ok: false, error: 'busy' };
  try {
    const dir = path.join(recordRoot(), safeName(name || 'Uçuş'));
    fs.mkdirSync(dir, { recursive: true });
    const d = new Date(); const p2 = (n) => String(n).padStart(2, '0');
    const base = path.join(dir, `ekran-${d.getFullYear()}${p2(d.getMonth() + 1)}${p2(d.getDate())}-${p2(d.getHours())}${p2(d.getMinutes())}${p2(d.getSeconds())}`);
    const h264 = /h264|avc1/i.test(String(mime || ''));
    const rec = { raw: `${base}.kayit.webm`, out: h264 ? `${base}.mp4` : `${base}.webm`, stream: null, bytes: 0 };
    rec.stream = fs.createWriteStream(rec.raw);
    rec.stream.on('error', () => {});
    screenRecs.set(wc.id, rec);
    wc.once('destroyed', () => { finishScreenRec(wc.id); });
    return { ok: true, file: rec.out };
  } catch (err) { return { ok: false, error: 'io', detail: String(err && err.message) }; }
});
ipcMain.on('screenrec:chunk', (e, chunk) => {
  const r = screenRecs.get(e.sender.id);
  if (!r || !chunk) return;
  const buf = Buffer.from(chunk.buffer || chunk, chunk.byteOffset || 0, chunk.byteLength);
  r.bytes += buf.length;
  r.stream.write(buf);
});
ipcMain.handle('screenrec:stop', (e) => finishScreenRec(e.sender.id));

// ---------------------------------------------------------------------------
// Yapay görü: modeller (indirme, kullanıcı modelleri), kameraya özel ayarlar, ayar dosyası
// ---------------------------------------------------------------------------
// Modeller klasörü: taşınabilir sürümde exe'nin yanı; kurulu sürümde program klasörü yazılabiliyorsa orası, değilse veri klasörü
let modelsDirCache = null;
function modelsDir() {
  if (process.env.VDM_MODELS) return process.env.VDM_MODELS;
  if (modelsDirCache) return modelsDirCache;
  const candidates = [];
  if (process.env.PORTABLE_EXECUTABLE_DIR && !EMBED) candidates.push(path.join(process.env.PORTABLE_EXECUTABLE_DIR, 'VideoMaster-models'));
  if (app.isPackaged && !EMBED) candidates.push(path.join(path.dirname(process.execPath), 'models'));
  candidates.push(userDir('models'));
  for (const d of candidates) {
    try { fs.mkdirSync(d, { recursive: true }); fs.accessSync(d, fs.constants.W_OK); const probe = path.join(d, '.w'); fs.writeFileSync(probe, ''); fs.rmSync(probe); modelsDirCache = d; return d; } catch { /* yazılamıyor: sıradaki */ }
  }
  modelsDirCache = userDir('models');
  return modelsDirCache;
}
const visionModels = createModels({
  dir: modelsDir,
  fetch: (url, opts) => require('electron').net.fetch(url, opts),
  getUserModels: () => store.settings.visionModels || [],
  setUserModels: (list) => { store.settings.visionModels = list; saveStore({ sync: false }); broadcast('vision:models', null); },
  emit: (event, data) => { broadcast(`vision:${event}`, data); if (data.state === 'done' || data.state === 'error') broadcast('vision:models', null); },
});

function setVision(id, vision) {
  const prev = getConn(id);
  if (!prev) return null;
  const v = VISION.normalizeVision(vision);
  store.connections[store.connections.indexOf(prev)] = { ...prev, vision: v };
  saveStore();
  return v;
}

ipcMain.handle('vision:models', () => ({ dir: modelsDir(), models: visionModels.list() }));
ipcMain.handle('vision:download', (_e, id) => visionModels.download(String(id)));
ipcMain.handle('vision:cancel', (_e, id) => visionModels.cancel(String(id)));
ipcMain.handle('vision:remove', async (_e, id) => { const r = await visionModels.remove(String(id)); broadcast('vision:models', null); return r; });
ipcMain.handle('vision:read', (_e, id) => visionModels.read(String(id)));
ipcMain.handle('vision:addModel', (_e, input) => visionModels.addUser(input || {}));
ipcMain.handle('vision:removeModel', (_e, id) => visionModels.removeUser(String(id)));
ipcMain.handle('vision:openDir', () => shell.openPath(modelsDir()));
ipcMain.handle('vision:pickModel', async (event) => {
  const res = await dialog.showOpenDialog(BrowserWindow.fromWebContents(event.sender), { title: t('vis.pickModel'), properties: ['openFile'], filters: [{ name: 'ONNX', extensions: ['onnx'] }] });
  return res.canceled || !res.filePaths.length ? null : res.filePaths[0];
});
ipcMain.handle('vision:runtime', async () => {
  const b = await fs.promises.readFile(path.join(__dirname, 'vendor', 'ort', 'ort-wasm-simd-threaded.wasm'));
  return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength);
});
ipcMain.handle('vision:set', (_e, { id, vision }) => setVision(id, vision));
// Ayar dosyası: yapay görü ayarları (ve kullanılan kullanıcı modellerinin tanımları) başka kameralara uygulanabilsin
ipcMain.handle('vision:export', async (event, id) => {
  const c = getConn(id);
  if (!c) return null;
  const vision = VISION.normalizeVision(c.vision);
  const used = (store.settings.visionModels || []).filter((m) => vision.modules[m.id]);
  const res = await dialog.showSaveDialog(BrowserWindow.fromWebContents(event.sender), {
    title: t('vis.exportTitle'), defaultPath: path.join(app.getPath('documents'), `${safeName(c.name)}.vmvision.json`), filters: [{ name: 'Video Master', extensions: ['json'] }],
  });
  if (res.canceled || !res.filePath) return null;
  await fs.promises.writeFile(res.filePath, JSON.stringify({ type: 'videomaster-vision', version: 1, app: app.getVersion(), vision, models: used }, null, 2));
  return res.filePath;
});
ipcMain.handle('vision:import', async (event, id) => {
  const res = await dialog.showOpenDialog(BrowserWindow.fromWebContents(event.sender), { title: t('vis.importTitle'), properties: ['openFile'], filters: [{ name: 'Video Master', extensions: ['json'] }] });
  if (res.canceled || !res.filePaths.length) return null;
  try {
    const data = JSON.parse(await fs.promises.readFile(res.filePaths[0], 'utf8'));
    if (!data || data.type !== 'videomaster-vision' || !data.vision) return { ok: false, error: 'bad_file' };
    // Dosyadaki kullanıcı modelleri bu bilgisayarda yoksa tanımları eklenir (adresi olanlar indirilebilir)
    const have = store.settings.visionModels || [];
    const add = (Array.isArray(data.models) ? data.models : []).map(VISION.normalizeUserModel).filter((m) => m && !have.some((x) => x.id === m.id))
      .map((m) => ({ id: m.id, name: m.name, url: m.files[0].url || '', labels: m.labels, inputSize: m.inputSize, decoder: m.decoder }));
    if (add.length) { store.settings.visionModels = [...have, ...add]; broadcast('vision:models', null); }
    return { ok: true, vision: setVision(id, data.vision), file: res.filePaths[0] };
  } catch { return { ok: false, error: 'bad_file' }; }
});

// ---------------------------------------------------------------------------
// Kamera kontrolü (modele özel sürücüler: src/models). Sürücü akış penceresiyle yaşar.
// ---------------------------------------------------------------------------
function camSend(id, channel, data) {
  for (const w of fullWindows(id)) w.webContents.send(channel, { id, ...data });
}

async function camOpen(id) {
  const c = getConn(id);
  if (!c) return null;
  const conn = connFor(c);
  if (!SCHEMA.modelOf(conn)) return null;
  let drv = cameras.get(id);
  if (!drv) {
    drv = CAMERAS.createDriver(conn);
    if (!drv) return null;
    cameras.set(id, drv);
    drv.on('state', (st) => camSend(id, 'cam:state', { state: st }));
    drv.on('status', (status) => camSend(id, 'cam:status', { status }));
    drv.on('reply', (r) => camSend(id, 'cam:reply', r));
    drv.on('log', (l) => camSend(id, 'cam:log', l));
  }
  return drv.connect();
}

function camClose(id) {
  const drv = cameras.get(id);
  if (!drv) return;
  cameras.delete(id);
  drv.disconnect();
  drv.removeAllListeners();
  camSend(id, 'cam:state', { state: drv.snapshot() });
}

ipcMain.handle('cam:connect', (_e, id) => camOpen(id));
ipcMain.handle('cam:disconnect', (_e, id) => { camClose(id); return null; });
ipcMain.handle('cam:state', (_e, id) => (cameras.has(id) ? cameras.get(id).snapshot() : null));
ipcMain.handle('cam:exec', async (_e, { id, cmd, args }) => {
  const c = getConn(id);
  if (!c) return { ok: false, error: 'not_found' };
  // Aygıtın web/FTP arayüzü gibi yerel işlemler (ağa komut gönderilmez)
  const url = CAMERAS.external(SCHEMA.normalize(plainConn(c)), String(cmd));
  if (url) {
    if (!/^(ftp|https?):\/\//i.test(url)) return { ok: false, error: 'unsupported' };
    await shell.openExternal(url).catch(() => {});
    return { ok: true, opened: url.replace(/\/\/[^@/]*@/, '//') };
  }
  const drv = cameras.get(id);
  if (!drv || !drv.connected) return { ok: false, error: 'not_connected' };
  try { return await drv.exec(String(cmd), args || {}); } catch (e) { return { ok: false, error: 'error', detail: e.message }; }
});
ipcMain.on('cam:hold', (_e, { id, cmd, args }) => {
  const drv = cameras.get(id);
  if (drv && drv.connected) { try { drv.hold(String(cmd), args || null); } catch { /* yok */ } }
});

// ---------------------------------------------------------------------------
app.setAppUserModelId(EMBED ? EMBED.appId : 'com.videomaster.app');

app.on('web-contents-created', (_e, wc) => {
  wc.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  wc.on('will-navigate', (e) => e.preventDefault());
});

// ---------------------------------------------------------------------------
// Bağlantı kaynağı ve köprü (yalnız Master UI içinde): kaydın "via" alanı kaynak bilgisayarı söyler.
// Kayıt o bilgisayarda açılırsa doğrudan bağlanılır; başka bilgisayarda açılırsa kaynak bilgisayar köprü olur (src/bridge.js).
// Bilgisayar listesi ve bu bilgisayarın kimliği Master UI'den gelir.
// ---------------------------------------------------------------------------
const BRIDGE = require('./bridge');
let netInfo = { me: '', name: '', list: [], ice: [] };
let hub = null;
function setNet(v) {
  const src = v || {};
  const text = (x, n) => String(x || '').slice(0, n);
  netInfo = {
    me: text(src.me, 80), name: text(src.name, 80),
    list: (Array.isArray(src.list) ? src.list : []).slice(0, 200).map((d) => ({ id: text(d && d.id, 80), name: text(d && d.name, 80), online: !!(d && d.online) })).filter((d) => d.id),
    ice: Array.isArray(src.ice) ? src.ice : [],
  };
}
// Göktungu köprüleri (src/goktungu.js): hesap bu bilgisayarda durur (store.local), eşitlemeye girmez; parola şifreli saklanır
const GK = require('./goktungu');
const gkConf = () => { const g = (store && store.local && store.local.goktungu) || {}; return { server: g.server || '', email: g.email || '', password: decrypt(g.pass || '') }; };
const gk = GK.createHub({ config: gkConf });
GK.set(gk);
if (process.env.MUI_TRACE) global.__vdmGk = gk;   // yalnız sınamada: hesap durumu okunur
const gkPublic = () => ({ ...gk.status(), server: gkConf().server || GK.DEFAULT_SERVER, list: gk.cached() });
gk.on('change', () => { try { broadcast('gk:changed', gkPublic()); } catch { /* pencere yok */ } });
const gkList = () => (gk.status().configured ? gk.cached().map((k) => ({ id: k.via, name: k.name, online: k.online })) : []);
const publicNet = () => { const own = EMBED && netInfo.me; const g = gkList(); return own || gk.status().configured ? { me: own ? netInfo.me : '', name: own ? netInfo.name : '', list: own ? netInfo.list : [], gk: g } : null; };
const netName = (id, fallback) => { const g = GK.viaId(id); if (g) return gk.name(g) || fallback || t('via.gkUnknown'); const d = netInfo.list.find((x) => x.id === id); return (d && d.name) || fallback || t('via.unknown'); };
const viaRoute = (kind, r) => { const g = r && GK.viaId(r.via); if (g) return { gk: g }; return hub && r && r.via && netInfo.me && r.via !== netInfo.me ? { to: r.via, rec: { kind, id: r.id } } : null; };
const viaLabel = (r) => (r && GK.viaId(r.via) ? t('via.through', { name: netName(r.via, r.viaName) }) : EMBED && r && r.via && netInfo.me && r.via !== netInfo.me ? t('via.through', { name: netName(r.via, r.viaName) }) : '');
const connFor = (c) => ({ ...SCHEMA.normalize(plainConn(c)), bridge: viaRoute('cam', c) });
const droneLink = (d) => { const b = viaRoute('drone', d); const text = b && `${netName(d.via, d.viaName)} · ${DRONE.display(d)}`; return { ...DRONE.linkConfig(d), bridge: b && b.to ? { ...b, text } : null, gk: b && b.gk ? { id: b.gk, text } : null }; };
// Form "kaynak" göndermediyse: yeni kayıt bu bilgisayarın olur, var olan kayıt olduğu gibi kalır
function viaOf(form, prev) {
  if (form.via !== undefined) return {};
  if (prev) return { via: prev.via || '', viaName: prev.viaName || '' };
  return EMBED && netInfo.me ? { via: netInfo.me, viaName: netInfo.name } : {};
}
// Köprü: hesabın bilgisayarları birbirine koşulsuz köprü olur (bilgisayarlar aynı kişinin). Tek denetim, isteyenin hesabın bilgisayarı olmasıdır;
// iletiler zaten hesap anahtarıyla şifreli gelir. Dron bağlantısını kaynak bilgisayar kendi kaydından kurar (seri port adı orada geçerlidir).
let bridgeSynced = 0;
async function bridgeAllow(from, m) {
  const no = { ok: false, code: 'bridge_denied' };
  if (!netInfo.me || !netInfo.list.some((d) => d.id === from)) return no;
  if (m.op !== 'link') return { ok: true };
  const rec = m.rec || {};
  if (rec.kind !== 'drone') return no;
  let r = getDrone(rec.id);
  // Kayıt öteki bilgisayarda yeni eklenmiş ya da değişmiş olabilir: bir kez eşitleyip yeniden bakılır
  if ((!r || r.via !== netInfo.me) && account && account.isLoggedIn() && Date.now() - bridgeSynced > 10000) { bridgeSynced = Date.now(); await account.syncNow().catch(() => {}); r = getDrone(rec.id); }
  return r ? { ok: true, cfg: DRONE.linkConfig(r) } : no;
}
// Köprü kanalını taşıyan gizli pencere (src/renderer/bridge.html)
const bridgePipes = new Map();   // webContents kimliği → { o, info, q, ready, end }
function bridgeOpen(o) {
  const w = new BrowserWindow({ show: false, width: 240, height: 120, skipTaskbar: true, webPreferences: { preload: path.join(__dirname, 'bridgepre.js'), contextIsolation: true, nodeIntegration: false, backgroundThrottling: false } });
  const wc = w.webContents; const id = wc.id; let closed = false;
  const shut = () => { closed = true; bridgePipes.delete(id); if (!w.isDestroyed()) w.destroy(); };
  const p = { o, info: { role: o.role, ice: netInfo.ice }, q: [], ready: false, end: (why) => { if (closed) return; shut(); o.onClose(why); } };
  bridgePipes.set(id, p);
  w.on('closed', () => p.end('closed'));
  wc.on('render-process-gone', () => p.end('crashed'));
  w.loadFile(path.join(__dirname, 'renderer', 'bridge.html')).catch(() => p.end('load'));
  return {
    signal: (m) => { if (closed) return; if (p.ready) wc.send('bridge:signal', m); else p.q.push(m); },
    send: (data) => { if (closed || wc.isDestroyed()) throw new Error('closed'); wc.send('bridge:send', data); },
    close: () => { if (!closed) shut(); },
  };
}
ipcMain.handle('bridge:ready', (e) => {
  const p = bridgePipes.get(e.sender.id);
  if (!p) return null;
  setImmediate(() => { p.ready = true; for (const m of p.q.splice(0)) if (!e.sender.isDestroyed()) e.sender.send('bridge:signal', m); });   // yanıt gittikten sonra
  return p.info;
});
const onPipe = (channel, fn) => ipcMain.on(channel, (e, v) => { const p = bridgePipes.get(e.sender.id); if (p) fn(p, v); });
onPipe('bridge:signal', (p, m) => { if (m && typeof m === 'object') p.o.onSignal({ t: String(m.t || ''), sdp: m.sdp, c: m.c }); });
onPipe('bridge:open', (p) => p.o.onOpen());
onPipe('bridge:data', (p, d) => { if (typeof d === 'string') p.o.onMessage(d); else if (d) p.o.onMessage(Buffer.from(d)); });
onPipe('bridge:ack', (p, n) => p.o.onAck(Number(n) || 0));
onPipe('bridge:end', (p, why) => p.end(String(why || 'ended')));
// Kaynak listesi açılırken köprü listesi tazelenir (en çok 4 sn beklenir; merkez yanıt vermezse eldeki liste gösterilir)
ipcMain.handle('net:get', async () => { if (gk.status().configured) await Promise.race([gk.bridges().catch(() => null), new Promise((r) => setTimeout(r, 4000))]); return publicNet(); });
ipcMain.handle('gk:get', () => gkPublic());
ipcMain.handle('gk:set', async (_e, form) => {
  const f = form || {}; const prev = (store.local && store.local.goktungu) || {};
  const server = String(f.server || '').trim().slice(0, 200); const email = String(f.email || '').trim().slice(0, 200);
  try { GK.serverUrl(server); } catch (e) { return { ok: false, code: e.code || 'gk_offline', state: gkPublic() }; }
  // Parola alanı boş bırakıldıysa kayıtlı parola korunur
  const pass = f.password ? encrypt(String(f.password).slice(0, 400)) : (f.clear || !email ? '' : prev.pass || '');
  store.local = { ...(store.local || {}), goktungu: { server, email, pass } };
  saveStore({ sync: false });
  gk.reset();
  if (!email || !pass) { broadcastStore(); return { ok: true, state: gkPublic() }; }
  try { await gk.bridges({ fresh: true }); } catch (e) { return { ok: false, code: e.code || 'gk_offline', detail: e.message, state: gkPublic() }; }
  broadcastStore();
  return { ok: true, state: gkPublic() };
});
ipcMain.handle('gk:refresh', async () => { try { await gk.bridges({ fresh: true }); return { ok: true, state: gkPublic() }; } catch (e) { return { ok: false, code: e.code || 'gk_offline', detail: e.message, state: gkPublic() }; } });
function startBridge() {
  setNet(EMBED.net);
  hub = BRIDGE.createBridge({
    me: () => netInfo.me,
    online: (id) => { const d = netInfo.list.find((x) => x.id === id); return !!d && d.online; },
    signal: (to, m) => EMBED.post('net', { to, m }),
    open: bridgeOpen, allow: bridgeAllow, onChange: () => embedTouch(),
    createLink: (cfg) => require('./drone/link').createLink(cfg), UdpRelay: require('./stream/relay').UdpRelay,
  });
  BRIDGE.set(hub);
  if (process.env.MUI_TRACE) global.__vdmBridge = hub;   // yalnız sınamada: açık kanallar okunur
}

// ---------------------------------------------------------------------------
// Master UI içinde çalışma: widget'lara özet verir, onlardan gelen istekleri yapar, boşta kalınca kapanır
// ---------------------------------------------------------------------------
let embedTimer = null; let embedLast = ''; let embedActive = Date.now(); let formWindow = null;
function embedTouch() { if (!embedTimer) embedTimer = setTimeout(() => { embedTimer = null; embedBrief(); }, 120); }
function embedBrief() {
  if (!store || !account) return;
  const acc = account.state();
  const folders = (kind) => SCHEMA.foldersFor(kind, store).map((f) => ({ id: f.id, name: f.name, parentId: f.parentId || null }));
  const thumb = (id) => { try { return Math.round(fs.statSync(thumbPath(id)).mtimeMs); } catch { return 0; } };
  const v = {
    account: { loggedIn: acc.loggedIn, state: acc.state, error: acc.error, sync: acc.syncEnabled },
    cams: { folders: folders('cameras'), list: store.connections.map((c) => { const p = SCHEMA.normalize(plainConn(c)); const s = sessions.get(c.id); return { id: c.id, name: c.name, folderId: c.folderId || null, sub: viaLabel(c) || SCHEMA.displayUrl(p), color: c.color || (SCHEMA.PROTOCOLS[c.protocol] || SCHEMA.PROTOCOLS.rtsp).color, state: s && s.running ? s.state : 'idle', rec: !!(s && s.rec.wanted), recOn: !!(s && s.rec.wanted && s.rec.size > 0), open: viewers.has(c.id), thumb: thumb(c.id) }; }) },
    drones: { folders: folders('drones'), list: store.drones.map((d) => { const st = droneSessions && droneSessions.state(d.id); return { id: d.id, name: d.name, folderId: d.folderId || null, sub: viaLabel(d) || DRONE.display(d), kind: DRONE.vehicleOf(d), color: DRONE.FW_COLOR[d.firmware] || '', connected: !!(st && st.connected), linked: !!(st && st.linked), armed: !!(st && st.armed), mode: (st && st.linked && st.mode) || '', open: droneWindows.has(d.id) }; }) },
    // Uçuşlar: dron + kamera; dronu silinmiş uçuş açılamaz, düzenlenip yeni dron seçilir
    flights: { folders: [], list: store.flights.map((f) => { const d = getDrone(f.droneId); const c = f.cameraId && getConn(f.cameraId); const st = d && droneSessions && droneSessions.state(d.id); return { id: f.id, name: f.name, folderId: null, sub: [d && d.name, c && c.name].filter(Boolean).join(' · '), color: '', gone: !d, connected: !!(st && st.connected), linked: !!(st && st.linked), armed: !!(st && st.armed), mode: (st && st.linked && st.mode) || '', open: flightWindows.has(f.id) }; }) },
  };
  const text = JSON.stringify(v);
  if (text !== embedLast) { embedLast = text; EMBED.post('brief', v); }
}
const embedBusy = () => BrowserWindow.getAllWindows().length > 0 || anyBusy() || !!ffmpegWait || !!formWindow || account.state().state === 'syncing';
// Ekleme / düzenleme / taşıma: kütüphane sayfasının yalnız o penceresi gösterilir
function openForm({ kind, what, id, folderId }) {
  if (formWindow && !formWindow.isDestroyed()) formWindow.destroy();
  const size = what === 'move' ? [520, 300] : kind === 'drone' ? [800, 720] : kind === 'flight' ? [660, 420] : [860, 800];
  const area = require('electron').screen.getDisplayNearestPoint(require('electron').screen.getCursorScreenPoint()).workArea;
  const width = Math.min(size[0], area.width - 20); const height = Math.min(size[1], area.height - 20);
  const w = formWindow = new BrowserWindow({ width, height, x: Math.round(area.x + (area.width - width) / 2), y: Math.round(area.y + (area.height - height) / 2), minWidth: 420, minHeight: 260, backgroundColor: windowBg(), title: APP_NAME, icon: ICON, autoHideMenuBar: true, webPreferences });
  w.setMenuBarVisibility(false);
  w.loadFile(path.join(__dirname, 'renderer', 'index.html'), { query: { form: kind, what: what || 'edit', id: id || '', folder: folderId || '' } });
  w.on('closed', () => { if (formWindow === w) formWindow = null; });
}
const embedCalls = {
  open: ({ kind, id }) => (kind === 'drone' ? openDrone(id) : kind === 'flight' ? openFlight(id) : openViewer(id)),
  form: openForm,
  library: ({ section }) => { store.settings.section = section; saveStore({ sync: false }); const fresh = !mainWindow; showMainWindow(); if (!fresh) mainWindow.webContents.send('app:section', section); },
  remove: ({ kind, id }) => (kind === 'drone' ? deleteDrone(id) : kind === 'flight' ? deleteFlight(id) : deleteConnection(id)),
  folder: ({ kind, id, name, parentId }) => saveFolder({ id, name, parentId, section: kind === 'drone' ? 'drones' : '' }),
  unfolder: ({ id }) => deleteFolder(id),
  rec: ({ id, on }) => (on ? recordStart(id) : sessions.has(id) ? sessions.get(id).stopRecording() : null),
  stop: ({ id }) => (sessions.has(id) ? sessions.get(id).stop() : null),
  sync: async () => { if (!account.isLoggedIn()) { await account.loginWithShared(); if (account.isLoggedIn()) await account.start(); } else await account.syncNow(); },
  // Bilgisayar listesi ya da uzaktan erişim tercihi değişti; köprünün öteki ucundan imleşme iletisi geldi
  net: (v) => { const before = JSON.stringify(publicNet()); setNet(v); if (JSON.stringify(publicNet()) !== before) { broadcast('net:changed', publicNet()); broadcastStore(); } },
  bridge: ({ from, m }) => { if (hub) hub.onSignal(String(from || ''), m); },
  lang: ({ lang }) => { if (EMBED.lang === lang) return; EMBED.lang = lang; applyLanguage(); if (mainWindow) mainWindow.webContents.reload(); },
};
async function startEmbedded() {
  registerThumbProtocol();
  loadStore();
  initAccount();
  startBridge();
  EMBED.onCall(async (name, args) => { embedActive = Date.now(); if (!Object.prototype.hasOwnProperty.call(embedCalls, name)) throw new Error('unknown'); const r = await embedCalls[name](args || {}); embedTouch(); return typeof r === 'object' ? null : r; });
  embedBrief();
  if (fs.existsSync(ffmpegPath())) detectCaps();
  fs.promises.rm(userDir('tmp'), { recursive: true, force: true }).catch(() => {});
  account.sharedEndedWhileClosed();
  if (!account.isLoggedIn()) await account.loginWithShared().catch(() => {});
  account.watchShared();
  if (account.isLoggedIn()) await account.start();
  embedTouch();
  setInterval(() => { if (embedBusy()) embedActive = Date.now(); else if (Date.now() - embedActive > EMBED.idleMs) app.quit(); }, 1000);
}

const gotLock = !!EMBED || app.requestSingleInstanceLock();
if (EMBED) {
  app.on('before-quit', () => { isQuitting = true; });
  app.on('window-all-closed', () => {});   // widget'lar için açık kalır, boşta kalınca kendiliğinden kapanır
  let ended = false;
  app.on('will-quit', (e) => {
    if (ended) return;
    ended = true;
    if (account) account.stopShared();
    if (hub) hub.close();
    if (saveTimer) { clearTimeout(saveTimer); writeStore(); }
    if (droneSessions) droneSessions.closeAll();
    if (!sessions.size) return;
    e.preventDefault();
    Promise.all([...sessions.values()].map((s) => s.stop().catch(() => {}))).finally(() => app.exit(0));   // ikinci quit() burada kapanmıyor; kayıtlar yukarıda yazıldı
  });
  app.whenReady().then(startEmbedded);
} else if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', showMainWindow);
  app.on('before-quit', () => (isQuitting = true));

  app.whenReady().then(async () => {
    registerThumbProtocol();
    loadStore();
    initAccount();
    detectCaps();
    fs.promises.rm(userDir('tmp'), { recursive: true, force: true }).catch(() => {});
    // Uygulama girişsiz açılmaz. "Beni hatırla" ile saklı oturum varsa doğrudan açılır
    // (çevrimdışıyken yerel kütüphaneyle), oturum sunucuda düşmüşse giriş ekranına dönülür.
    // Uygulama kapalıyken başka bir Mastertool uygulamasında çıkış yapıldıysa bu oturum da kapanır
    if (account.sharedEndedWhileClosed()) loginNotice = t('auth.signedOutElsewhere');
    // Kendi oturumu yoksa ortak oturumla (başka bir Mastertool uygulamasında giriş yapılmış) şifresiz gir
    let backupFile = null;
    if (!account.isLoggedIn()) {
      const r = await account.loginWithShared();
      if (r.ok) backupFile = r.backupFile;
      else if (r.code === 'app_disabled') loginNotice = t('auth.errAppDisabled');
    }
    account.watchShared();
    if (account.isLoggedIn()) {
      createMainWindow();
      // Windows oturumuyla başlatıldıysa ve tepsiye küçültme açıksa doğrudan tepside başla
      if (process.argv.includes('--hidden') && store.settings.minimizeToTray) mainWindow.once('ready-to-show', () => hideToTray());
      if (backupFile) mainWindow.webContents.once('did-finish-load', () => mainWindow && mainWindow.webContents.send('account:backup', backupFile));
      account.start();
    } else {
      createLoginWindow();
    }
    app.on('activate', () => BrowserWindow.getAllWindows().length === 0 && showMainWindow());
  });

  // Çıkarken süren kayıtlar düzgün kapatılır (dosyalar sonlandırılır)
  let finishing = false;
  app.on('will-quit', (e) => {
    if (finishing || !sessions.size) return;
    finishing = true;
    e.preventDefault();
    Promise.all([...sessions.values()].map((s) => s.stop().catch(() => {}))).finally(() => { if (saveTimer) { clearTimeout(saveTimer); writeStore(); } app.exit(0); });   // burada yeniden quit() süreci açık bırakıyordu
  });

  app.on('window-all-closed', () => {
    destroyTray();
    if (account) account.stopShared();
    if (saveTimer) { clearTimeout(saveTimer); writeStore(); }
    app.quit();
  });
}
