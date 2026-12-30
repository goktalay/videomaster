'use strict';

// Uygulama ayarları penceresi, Gece/Gündüz düğmesi ve hesap durumu (ana pencere ve akış penceresi ortak)

// --- Mastertool hesabı ve senkron durumu -------------------------------------------
let acct = { loggedIn: false };
const acctListeners = [];

function syncText(st) {
  if (!st.syncEnabled || st.state === 'off') return t('sync.off');
  if (st.state === 'syncing') return t('sync.syncing');
  if (st.state === 'offline') return t('sync.offline');
  if (st.state === 'error') {
    if (st.error === 'decrypt_failed') return t('sync.errDecrypt');
    if (st.error === 'too_large') return t('sync.errTooLarge');
    return t('sync.error', { msg: st.errorMessage || st.error });
  }
  return st.lastSyncAt ? t('acct.lastSync', { time: formatDate(st.lastSyncAt) }) : t('acct.never');
}

function onAcct(fn) { acctListeners.push(fn); fn(acct); }
function setAcct(st) {
  acct = st;
  const live = document.querySelector('#acct-status');
  if (live) live.textContent = syncText(acct);
  acctListeners.forEach((fn) => fn(acct));
}
window.api.onAccountStatus(setAcct);
window.api.accountState().then(setAcct);

async function logout() {
  const ok = await confirmBox(t('acct.logout'), esc(t('acct.logoutMsg')), { okText: t('acct.logout') });
  if (ok) window.api.logout();
}

// Hızlı tema düğmesi: Gece ↔ Gündüz
function themeButton(btn, getSettings) {
  const paint = () => {
    const s = getSettings();
    const dark = (s.appTheme || 'system') !== 'light' && !(s.appTheme === 'system' && matchMedia('(prefers-color-scheme: light)').matches);
    btn.innerHTML = icon(dark ? 'sun' : 'moon');
    btn.title = dark ? t('set.toLight') : t('set.toDark');
  };
  btn.onclick = async () => {
    const dark = !matchMedia('(prefers-color-scheme: light)').matches;
    await window.api.setSettings({ appTheme: dark ? 'light' : 'dark' });
  };
  matchMedia('(prefers-color-scheme: light)').addEventListener('change', paint);
  paint();
  return paint;
}

const options = (list, v) => list.map(([k, l]) => `<option value="${k}" ${String(k) === String(v) ? 'selected' : ''}>${esc(l)}</option>`).join('');

// Hakkında › açık kaynak bileşenleri
const OSS = [
  ['Video Master', 'MIT'], ['Electron', 'MIT'], ['Chromium', 'BSD-3-Clause +'], ['Node.js', 'MIT'],
  ['FFmpeg (ffmpeg-static)', 'GPL-3.0'], ['@napi-rs/keyring', 'MIT'],
];

// Bölümlü ayarlar penceresi (Mastertool standardı): Genel · Hesap · Akış ve kayıt · Hakkında
async function openSettings(s, startTab = 'general') {
  let appTheme = s.appTheme || 'system';
  const about = await window.api.about();
  let recordDir = s.recordDir || '';
  const langOptions = Object.entries(I18N.LANGUAGES)
    .map(([code, l]) => `<option value="${code}" ${code === LANG ? 'selected' : ''}>${esc(l.name)}</option>`).join('');
  const tabs = [
    ['general', 'gear', t('set.general')],
    ...(window.api.embedded && !acct.loggedIn ? [] : [['account', 'user', t('set.account')]]),
    ['streams', 'video', t('set.streams')],
    ['goktungu', 'link', t('gk.tab')],
    ['about', 'bolt', t('set.about')],
  ];
  const gk0 = window.api.gk ? await window.api.gk().catch(() => null) : null;
  const email = (acct.user && acct.user.email) || acct.email || '';
  const protoList = ['rtsp', 'rtp', 'udp', 'srt', 'rtmp', 'http', 'https', 'hls', 'tcp', 'tls'].filter((p) => p === 'rtsp' || about.protocols.includes(p));
  const body = h(`<div class="set-wrap">
    <nav class="set-nav">${tabs.map(([k, ic, label]) => `<button type="button" data-tab="${k}">${icon(ic)}<span>${esc(label)}</span></button>`).join('')}</nav>
    <div class="set-pages">
      <section data-page="general">
        <div class="field solo"><label>${esc(t('set.language'))}</label><select class="input" id="s-lang">${langOptions}</select>
          <small class="set-hint">${esc(t('set.languageHint'))}</small></div>
        <div class="field"><label>${esc(t('set.theme'))}</label>
          <div class="seg" id="s-theme">
            <button type="button" data-v="dark">${icon('moon')}${esc(t('set.themeDark'))}</button>
            <button type="button" data-v="light">${icon('sun')}${esc(t('set.themeLight'))}</button>
            <button type="button" data-v="system">${icon('monitor')}${esc(t('set.themeSystem'))}</button>
          </div></div>
        <div class="section-title solo">${esc(t('set.startup'))}</div>
        <label class="check solo"><input type="checkbox" id="s-login" ${about.openAtLogin ? 'checked' : ''}>
          <span>${esc(t('set.openAtLogin'))}<small>${esc(t('set.openAtLoginHint'))}</small></span></label>
        <label class="check solo"><input type="checkbox" id="s-min" ${s.minimizeToTray ? 'checked' : ''}>
          <span>${esc(t('set.minTray'))}<small>${esc(t('set.minTrayHint'))}</small></span></label>
        <label class="check solo"><input type="checkbox" id="s-close" ${s.closeToTray ? 'checked' : ''}>
          <span>${esc(t('set.closeTray'))}<small>${esc(t('set.closeTrayHint'))}</small></span></label>
      </section>

      <section data-page="account">
        <div class="acct-box">
          <div class="acct-who">${icon('user')}<span>${esc(t('acct.signedInAs', { email }))}</span></div>
          <label class="check"><input type="checkbox" id="s-sync" ${acct.syncEnabled ? 'checked' : ''}>
            <span>${esc(t('acct.syncToggle'))}<small>${esc(t('acct.syncHint'))}</small></span></label>
          <div class="acct-status">${icon('cloud')}<span id="acct-status">${esc(syncText(acct))}</span></div>
          <div class="acct-actions">
            <button class="btn sm" type="button" id="s-syncnow">${icon('refresh')}${esc(t('acct.syncNow'))}</button>
            <button class="btn sm" type="button" id="s-delremote">${icon('trash')}${esc(t('acct.deleteRemote'))}</button>
          </div>
          <div class="acct-actions">
            <button class="btn sm" type="button" id="s-web">${icon('open')}${esc(t('acct.myAccount'))}</button>
            <span style="flex:1"></span>
            <button class="btn sm danger solo" type="button" id="s-logout">${icon('logout')}${esc(t('acct.logout'))}</button>
          </div>
        </div>
      </section>

      <section data-page="streams">
        <div class="field"><label>${esc(t('set.recordDir'))}</label>
          <div class="src-pick"><input class="input" id="s-recdir" readonly spellcheck="false" value="${esc(recordDir || about.recordDir)}">
            <button class="btn" type="button" id="s-recpick">${icon('folder')}${esc(t('common.choose'))}</button>
            <button class="btn ghost" type="button" id="s-recopen" title="${esc(t('common.open'))}">${icon('open')}</button></div>
          <small class="set-hint">${esc(t('set.recordDirHint'))}</small></div>
        <div class="row c-1-1">
          <div class="field"><label>${esc(t('set.recordFormat'))}</label>
            <select class="input" id="s-recfmt">${options(['mp4', 'mkv', 'ts', 'mov'].map((k) => [k, t(`o.recFormat.${k}`)]), s.recordFormat || 'mp4')}</select></div>
          <div class="field"><label>${esc(t('set.chartUnit'))}</label>
            <select class="input" id="s-unit">${options([['bit', 'bit/s'], ['byte', 'B/s']], s.chartUnit || 'bit')}</select></div>
        </div>
        <div class="row c-1-1">
          <div class="field"><label>${esc(t('set.hexMode'))}</label>
            <select class="input" id="s-hexmode">${options(['hex', 'ascii', 'bin', 'dec', 'b64'].map((k) => [k, t(`hex.mode.${k}`)]), s.hexMode || 'hex')}</select></div>
          <div class="field"><label>${esc(t('set.hexBytes'))}</label>
            <select class="input" id="s-hexbpr">${options([8, 16, 24, 32].map((k) => [k, String(k)]), s.hexBytesPerRow || 16)}</select></div>
        </div>
        <div class="section-title">${esc(t('set.engine'))}</div>
        <div class="set-hint">FFmpeg ${esc(about.ffmpeg || '?')} — ${esc(t('set.protocols'))}: ${esc(protoList.join(', ') || '—')}<br>
          ${esc(t('set.hwaccels'))}: ${esc(about.hwaccels.join(', ') || t('set.none'))}</div>
      </section>

      <section data-page="goktungu">
        <div class="section-title solo">${esc(t('gk.title'))}</div>
        <small class="hint">${esc(t('gk.intro'))}</small>
        <div class="acct-box">
          <div class="field"><label>${esc(t('gk.server'))}</label><input class="input mono" id="gk-server" spellcheck="false" placeholder="https://goktungu.com"></div>
          <div class="field"><label>${esc(t('gk.email'))}</label><input class="input" id="gk-email" type="email" spellcheck="false" autocomplete="off"></div>
          <div class="field"><label>${esc(t('gk.password'))}</label><input class="input" id="gk-pass" type="password" autocomplete="new-password"></div>
          <div class="acct-status">${icon('link')}<span id="gk-status"></span></div>
          <div class="acct-actions">
            <button class="btn sm primary" type="button" id="gk-save">${icon('check')}${esc(t('gk.connect'))}</button>
            <button class="btn sm" type="button" id="gk-refresh">${icon('refresh')}${esc(t('gk.refresh'))}</button>
            <span style="flex:1"></span>
            <button class="btn sm danger solo" type="button" id="gk-clear">${icon('trash')}${esc(t('gk.remove'))}</button>
          </div>
        </div>
        <div id="gk-list"></div>
      </section>

      <section data-page="about">
        <div class="about-head">
          <img src="../../build/icon.png" alt="">
          <div><div class="about-name">Video Master</div>
            <div class="about-ver">${esc(t('about.version', { version: about.version }))}</div></div>
        </div>
        <div class="set-hint">${esc(t('about.family'))}</div>
        <div class="acct-actions">
          <button class="btn sm solo" type="button" id="s-update">${icon('refresh')}${esc(t('about.checkUpdate'))}</button>
          <span class="about-update" id="s-update-result"></span>
        </div>
        <div class="section-title">${esc(t('about.licenses'))}</div>
        <div class="set-hint">${esc(t('about.licensesIntro'))}</div>
        <ul class="oss">${OSS.map(([n, l]) => `<li><span>${esc(n)}</span><span>${esc(l)}</span></li>`).join('')}</ul>
        <div class="acct-actions">
          <button class="btn sm" type="button" id="s-licenses">${icon('file')}${esc(t('about.chromium'))}</button>
          <span class="set-hint">Electron ${esc(about.electron)} · Chromium ${esc(about.chrome)}${about.ffmpeg ? ` · FFmpeg ${esc(about.ffmpeg)}` : ''}</span>
        </div>
        <div class="hint st-path">${esc(about.dataDir)}</div>
      </section>
    </div>
  </div>`);

  const q = (sel) => body.querySelector(sel);
  const showTab = (k) => {
    body.querySelectorAll('.set-nav button').forEach((b) => b.classList.toggle('on', b.dataset.tab === k));
    body.querySelectorAll('.set-pages section').forEach((p) => p.classList.toggle('hidden', p.dataset.page !== k));
  };
  body.querySelectorAll('.set-nav button').forEach((b) => (b.onclick = () => showTab(b.dataset.tab)));
  showTab(startTab);

  q('#s-recpick').onclick = async () => {
    const dir = await window.api.pickDir(recordDir || about.recordDir);
    if (dir) { recordDir = dir; q('#s-recdir').value = dir; }
  };
  q('#s-recopen').onclick = () => window.api.recOpenDir(null);

  // Tema seçimi anında uygulanır (önizleme); İptal edilirse eski temaya döner
  const originalTheme = appTheme;
  const setTheme = (v) => {
    appTheme = v;
    body.querySelectorAll('#s-theme button').forEach((b) => b.classList.toggle('on', b.dataset.v === v));
    window.api.setSettings({ appTheme: v });
  };
  body.querySelectorAll('#s-theme button').forEach((b) => (b.onclick = () => setTheme(b.dataset.v)));
  body.querySelectorAll('#s-theme button').forEach((b) => b.classList.toggle('on', b.dataset.v === appTheme));

  // Göktungu köprüleri: hesap bu bilgisayarda saklanır, işlemler anında uygulanır
  const gkPaint = (g) => {
    if (!g) { q('#gk-status').textContent = t('gk.st.none'); q('#gk-list').innerHTML = ''; return; }
    const err = g.error ? tOpt(`gk.err.${g.error}`, g.detail || g.error) : '';
    q('#gk-status').textContent = !g.configured ? t('gk.st.none') : err || (g.state === 'on' ? t('gk.st.on', { firm: g.firm || g.email }) : g.list.length ? t('gk.st.ready', { email: g.email }) : t('gk.st.saved', { email: g.email }));
    q('#gk-status').parentElement.classList.toggle('err', !!err);
    q('#gk-pass').placeholder = g.configured ? t('gk.passKept') : '';
    q('#gk-clear').classList.toggle('hidden', !g.configured && !g.email);
    q('#gk-refresh').classList.toggle('hidden', !g.configured);
    q('#gk-list').innerHTML = !g.configured ? '' : g.list.length
      ? `<div class="section-title">${esc(t('gk.bridges'))}</div><div class="gk-rows">${g.list.map((k) => `<div class="gk-row ${k.online ? 'on' : ''}"><i></i><b>${esc(k.name)}</b><span>${esc(k.host || '')}</span><em>${esc(t(k.online ? 'gk.online' : 'gk.offline'))}</em></div>`).join('')}</div><small class="hint">${esc(t('gk.use'))}</small>`
      : (err ? '' : `<small class="hint">${esc(t('gk.noBridges'))}</small>`);
  };
  if (gk0) { q('#gk-server').value = gk0.server === 'https://goktungu.com' ? '' : gk0.server; q('#gk-email').value = gk0.email || ''; }
  gkPaint(gk0);
  const gkBusy = async (btn, fn) => { btn.disabled = true; q('#gk-status').textContent = t('gk.st.trying'); try { const r = await fn(); gkPaint(r.state); return r; } finally { btn.disabled = false; } };
  q('#gk-save').onclick = async (e) => {
    const r = await gkBusy(e.currentTarget, () => window.api.gkSet({ server: q('#gk-server').value, email: q('#gk-email').value, password: q('#gk-pass').value }));
    q('#gk-pass').value = '';
    if (r.ok && r.state.configured) toast(t('gk.done', { n: r.state.list.length }), { type: 'ok' });
    else if (!r.ok) toast(tOpt(`gk.err.${r.code}`, r.detail || r.code), { type: 'err', timeout: 6000 });
  };
  q('#gk-refresh').onclick = (e) => gkBusy(e.currentTarget, () => window.api.gkRefresh());
  q('#gk-clear').onclick = async (e) => { q('#gk-email').value = ''; q('#gk-pass').value = ''; await gkBusy(e.currentTarget, () => window.api.gkSet({ server: q('#gk-server').value, email: '', password: '', clear: true })); };

  // Hesap bölümündeki işlemler anında uygulanır (Kaydet beklemez)
  q('#s-sync').onchange = async (e) => {
    const on = e.target.checked;
    const r = await window.api.setSyncEnabled(on);
    if (!r.ok) { e.target.checked = !on; toast(t('sync.error', { msg: r.code }), { type: 'err' }); }
  };
  q('#s-syncnow').onclick = () => window.api.syncNow();
  q('#s-delremote').onclick = async () => {
    const ok = await confirmBox(t('acct.deleteRemote'), esc(t('acct.deleteRemoteMsg')));
    if (!ok) return;
    const r = await window.api.deleteRemoteLibrary();
    if (r.ok) { q('#s-sync').checked = false; toast(t('acct.deleteRemoteDone'), { type: 'ok' }); }
    else toast(t('sync.error', { msg: r.code }), { type: 'err' });
  };
  q('#s-web').onclick = () => window.api.openWeb('account');
  q('#s-logout').onclick = logout;

  // Hakkında: yeni sürüm denetimi ve lisanslar
  q('#s-update').onclick = async () => {
    const out = q('#s-update-result');
    out.className = 'about-update';
    out.textContent = t('about.checking');
    const r = await window.api.checkUpdate();
    if (!r.ok) { out.classList.add('err'); out.textContent = t('about.checkFailed', { msg: r.message || r.code }); return; }
    if (r.newer) { out.classList.add('new'); out.textContent = `${t('update.available', { version: r.latest })} — ${t('update.hint')}`; }
    else { out.classList.add('ok'); out.textContent = t('about.upToDate'); }
  };
  q('#s-licenses').onclick = () => window.api.openLicenses();

  const res = await openModal({
    title: t('set.title'), iconName: 'gear', width: 760, body,
    buttons: [
      { label: t('common.cancel'), value: null },
      {
        label: t('common.save'), cls: 'primary',
        onClick: () => ({
          appTheme,
          language: q('#s-lang').value,
          openAtLogin: q('#s-login').checked,
          minimizeToTray: q('#s-min').checked,
          closeToTray: q('#s-close').checked,
          recordDir,
          recordFormat: q('#s-recfmt').value,
          chartUnit: q('#s-unit').value,
          hexMode: q('#s-hexmode').value,
          hexBytesPerRow: Number(q('#s-hexbpr').value),
        }),
      },
    ],
  });
  if (!res) {
    if (appTheme !== originalTheme) window.api.setSettings({ appTheme: originalTheme });
    return null;
  }
  const langChanged = res.language !== LANG;
  if (!langChanged) delete res.language; // dil değişmediyse pencereyi yeniden yükleme
  await window.api.setSettings(res);
  if (!langChanged) toast(t('set.saved'), { type: 'ok' });
  return res;
}
