'use strict';

// Ana ekranın "Dronlar" ve "Uçuşlar" bölümleri: kartlar, dron ekleme/düzenleme formu, yeni uçuş penceresi.
// Dron bağlantısı Mission Planner'daki gibi tanımlanır: seri port, TCP, UDP (karşıya gönder), UDP dinle.

const FW_ICON = { ardupilot: 'upload', px4: 'upload', betaflight: 'bolt', sitl: 'monitor' };
const droneBriefs = new Map(); // dronId → { connected, linked, armed, mode }

// --- Dron formu ---------------------------------------------------------------------------------
async function editDrone(drone, folderId) {
  let d = { ...DRONE.defaults(), ...(drone || {}) };
  const cols = 3;
  const body = h(`<div class="cf"><div class="field"><label>${esc(t('dr.name'))}</label><input class="input" data-k="name" maxlength="120" placeholder="${esc(t('dr.namePh'))}"></div>
    <div class="cf-via-slot"></div>
    <div class="cf-grid" style="--cols:${cols}"></div><small class="hint" data-note></small></div>`);
  const grid = body.querySelector('.cf-grid');
  const via = await viaField(drone);   // bağlantı kaynağı (connform.js)
  if (via) body.querySelector('.cf-via-slot').replaceWith(via.el);
  if (via) via.onChange(() => { const l = body.querySelector('#drPorts'); if (l) l.innerHTML = ''; });   // kaynak değişince eski port listesi geçersiz
  const input = (k) => body.querySelector(`[data-k="${k}"]`);
  for (const f of DRONE.FIELDS) {
    const span = Math.min(f.span || 1, cols);
    let node;
    if (f.type === 'bool') node = h(`<label class="check cf-f" data-f="${f.key}" style="grid-column:span ${span}"><input type="checkbox" data-k="${f.key}"><span><span class="lbl">${esc(t(`dr.f.${f.key}`))}</span><small class="hnt">${esc(tOpt(`dr.h.${f.key}`, ''))}</small></span></label>`);
    else {
      let ctl;
      if (f.type === 'select') ctl = `<select class="input" data-k="${f.key}">${f.opts.map((v) => `<option value="${esc(v)}">${esc(f.raw ? v : t(`dr.o.${f.key}.${v}`))}</option>`).join('')}</select>`;
      else if (f.type === 'textarea') ctl = `<textarea class="input" data-k="${f.key}" rows="${f.rows || 2}"></textarea>`;
      else if (f.type === 'number') ctl = f.unit ? `<div class="unit-wrap"><input class="input" type="number" data-k="${f.key}" min="${f.min}" max="${f.max}"><span>${esc(f.unit)}</span></div>` : `<input class="input" type="number" data-k="${f.key}" min="${f.min}" max="${f.max}">`;
      else if (f.key === 'serialPort') ctl = `<div class="src-pick"><input class="input mono" data-k="serialPort" list="drPorts" spellcheck="false" placeholder="COM5"><datalist id="drPorts"></datalist><button class="btn" type="button" data-scan>${icon('refresh')}${esc(t('dr.scan'))}</button></div>`;
      else ctl = `<input class="input ${f.mono ? 'mono' : ''}" data-k="${f.key}" spellcheck="false">`;
      node = h(`<div class="field cf-f" data-f="${f.key}" style="grid-column:span ${f.type === 'textarea' ? cols : span}"><label>${esc(t(`dr.f.${f.key}`))}</label>${ctl}<small class="hint hnt">${esc(tOpt(`dr.h.${f.key}`, ''))}</small></div>`);
    }
    enhanceNumbers(node);
    grid.appendChild(node);
  }
  const scan = async () => {
    const ports = await window.api.dronePorts(via ? via.value().via : '');   // kaynak bir Göktungu köprüsüyse portlar o bilgisayardan sorulur
    body.querySelector('#drPorts').innerHTML = ports.map((p) => `<option value="${esc(p.path)}">${esc(p.friendly || p.manufacturer || '')}</option>`).join('');
    if (ports.length && !input('serialPort').value) { input('serialPort').value = ports[0].path; read(); }
    return ports;
  };
  body.querySelector('[data-scan]').onclick = async () => { const p = await scan(); toast(p.length ? t('dr.portsFound', { n: p.length }) : t('dr.noPorts'), { type: p.length ? 'ok' : 'err', sub: p.map((x) => x.path).join(', ') }); };
  const write = () => {
    input('name').value = d.name || '';
    for (const f of DRONE.FIELDS) { const i = input(f.key); if (f.type === 'bool') i.checked = !!d[f.key]; else i.value = d[f.key] ?? ''; }
  };
  const paint = () => {
    for (const f of DRONE.FIELDS) body.querySelector(`[data-f="${f.key}"]`).classList.toggle('hidden', !!f.when && !f.when(d));
    for (const n of body.querySelectorAll('.hnt')) n.classList.toggle('hidden', !n.textContent);
    body.querySelector('[data-note]').textContent = tOpt(`dr.note.${d.firmware}`, '');
  };
  function read() {
    d.name = input('name').value;
    for (const f of DRONE.FIELDS) { const i = input(f.key); d[f.key] = f.type === 'bool' ? i.checked : f.type === 'number' ? (i.value === '' ? f.def : Number(i.value)) : i.value; }
  }
  body.addEventListener('change', (e) => {
    const k = e.target.dataset && e.target.dataset.k;
    const before = { ...d };
    read();
    // Yazılım ya da bağlantı türü değişince önerilen değerler (port vb.) uygulanır
    if (k === 'firmware' && DRONE.PRESETS[d.firmware]) Object.assign(d, DRONE.PRESETS[d.firmware], DRONE.PRESETS[DRONE.PRESETS[d.firmware].linkType] && d.firmware !== 'sitl' ? {} : {});
    if (k === 'linkType' && before.linkType !== d.linkType && DRONE.PRESETS[d.linkType]) Object.assign(d, DRONE.PRESETS[d.linkType]);
    if (k === 'firmware' || k === 'linkType') write();
    paint();
    e.target.classList.remove('invalid');
  });
  write(); paint();
  if (d.linkType === 'serial') scan();
  return openModal({
    title: drone ? t('dr.editTitle') : t('dr.newTitle'), iconName: drone ? 'gear' : 'plus', width: 760, body,
    buttons: [{ label: t('common.cancel'), value: null }, {
      label: t('common.save'), cls: 'primary',
      onClick: async () => {
        read();
        const r = await window.api.saveDrone({ ...d, ...(via ? via.value() : { via: undefined, viaName: undefined }), id: drone ? drone.id : undefined, folderId: drone ? drone.folderId || null : folderId || null });
        if (!r.ok) { body.querySelectorAll('.invalid').forEach((x) => x.classList.remove('invalid')); for (const k of r.invalid || []) { const i = input(k); if (i) i.classList.add('invalid'); } toast(t('cf.invalid'), { type: 'err' }); return false; }
        return r.id;
      },
    }],
  });
}

// --- Uçuş formu: kayıtlı dron + kayıtlı kamera ---------------------------------------------------
async function editFlight(flight, data) {
  if (!data.drones.length) { toast(t('fl.needDrone'), { type: 'err' }); return null; }
  const f = { name: '', droneId: data.drones[0].id, cameraId: data.connections[0] ? data.connections[0].id : '', layout: 'mapPip', ...(flight || {}) };
  const body = h(`<div class="cf-grid" style="--cols:2">
    <div class="field" style="grid-column:span 2"><label>${esc(t('fl.name'))}</label><input class="input" data-k="name" maxlength="120" placeholder="${esc(t('fl.namePh'))}"></div>
    <div class="field"><label>${esc(t('fl.drone'))}</label><select class="input" data-k="droneId">${data.drones.map((d) => `<option value="${esc(d.id)}">${esc(d.name)}</option>`).join('')}</select></div>
    <div class="field"><label>${esc(t('fl.camera'))}</label><select class="input" data-k="cameraId"><option value="">${esc(t('fl.noCamera'))}</option>${data.connections.map((c) => `<option value="${esc(c.id)}">${esc(c.name)}</option>`).join('')}</select></div>
    <div class="field" style="grid-column:span 2"><label>${esc(t('fl.layout'))}</label><select class="input" data-k="layout">${DRONE.LAYOUTS.map((l) => `<option value="${l}">${esc(t(`fl.l.${l}`))}</option>`).join('')}</select></div>
  </div>`);
  const input = (k) => body.querySelector(`[data-k="${k}"]`);
  for (const k of ['name', 'droneId', 'cameraId', 'layout']) input(k).value = f[k] || '';
  return openModal({
    title: flight ? t('fl.editTitle') : t('fl.newTitle'), iconName: flight ? 'gear' : 'plus', width: 600, body,
    buttons: [{ label: t('common.cancel'), value: null }, {
      label: t('common.save'), cls: 'primary',
      onClick: async () => {
        const name = input('name').value.trim() || `${(data.drones.find((d) => d.id === input('droneId').value) || {}).name || ''} — ${formatDate(Date.now())}`;
        const r = await window.api.saveFlight({ id: flight ? flight.id : undefined, name, droneId: input('droneId').value, cameraId: input('cameraId').value || null, layout: input('layout').value });
        if (!r.ok) { toast(t('cf.invalid'), { type: 'err' }); return false; }
        return r.id;
      },
    }],
  });
}

// --- Telemetri kayıtları: liste, oynatma, silme -------------------------------------------------
const fmtDur = (ms) => { const s = Math.max(0, Math.round(ms / 1000)); const hh = Math.floor(s / 3600); const mm = Math.floor((s % 3600) / 60); return `${hh ? `${hh}:` : ''}${String(mm).padStart(hh ? 2 : 1, '0')}:${String(s % 60).padStart(2, '0')}`; };
const fmtSize = (n) => (n >= 1048576 ? `${(n / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`);
function showDroneLogs(d) {
  const body = h('<div class="dl-list"></div>');
  async function load() {
    const logs = await window.api.droneLogs(d.id);
    if (!logs.length) { body.innerHTML = `<div class="empty-note">${esc(t('dl.empty'))}</div>`; return; }
    body.innerHTML = logs.map((l, i) => {
      const when = new Date(l.startedAt);
      const facts = l.recording ? `<span class="tag err">${esc(t('dl.recording'))}</span>` : l.broken ? `<span class="tag warn">${esc(t('dl.broken'))}</span>`
        : `<span>${esc(t('dl.flown', { time: fmtDur(l.armedMs || 0) }))}</span><span>${esc(t('dl.maxAlt', { alt: l.maxAlt || 0 }))}</span><span>${esc(l.distance >= 1000 ? `${(l.distance / 1000).toFixed(2)} km` : `${l.distance || 0} m`)}</span><span>${fmtSize(l.size)}</span>`;
      return `<div class="dl-row" data-i="${i}"><div class="dl-when"><b>${esc(when.toLocaleDateString())}</b><span>${esc(when.toLocaleTimeString())}</span></div>
        <div class="dl-main"><div class="dl-dur">${icon('clock')}${fmtDur(l.durationMs)}</div><div class="dl-facts">${facts}</div></div>
        <button class="btn sm primary" data-play ${l.recording || l.broken ? 'disabled' : ''}>${icon('play')}${esc(t('dl.play'))}</button>
        <button class="icon-btn" data-del title="${esc(t('common.delete'))}" ${l.recording ? 'disabled' : ''}>${icon('trash')}</button></div>`;
    }).join('');
    body.querySelectorAll('.dl-row').forEach((row) => {
      const l = logs[Number(row.dataset.i)];
      row.querySelector('[data-play]').onclick = async () => { const r = await window.api.droneLogReplay(d.id, l.file); if (!r || !r.ok) toast(t('dl.playFailed'), { type: 'err' }); };
      row.ondblclick = () => row.querySelector('[data-play]').click();
      row.querySelector('[data-del]').onclick = async () => { await window.api.droneLogDelete(d.id, l.file); load(); };
    });
  }
  load();
  openModal({
    title: `${t('dl.title')} — ${d.name}`, iconName: 'history', width: 640, body,
    buttons: [{ label: t('dl.openDir'), icon: 'folder', left: true, onClick: () => { window.api.droneLogOpenDir(d.id); return false; } }, { label: t('common.close'), value: null }],
  });
}

// --- Kartlar ----------------------------------------------------------------------------------
function droneChip(id) {
  const b = droneBriefs.get(id);
  if (!b || !b.connected) return `<span class="tag">${esc(t('dr.st.off'))}</span>`;
  if (!b.linked) return `<span class="tag warn">${esc(t('dr.st.waiting'))}</span>`;
  return `<span class="tag ok">${esc(t('dr.st.linked'))}</span>${b.mode ? `<span class="tag">${esc(b.mode)}</span>` : ''}${b.armed ? `<span class="tag err">${esc(t('dr.armed'))}</span>` : ''}`;
}

function droneCard(d, data) {
  const where = query && d.folderId ? folderPath(d.folderId).map((f) => f.name).join(' / ') : '';
  const el = h(`<div class="card drone-card" data-id="${esc(d.id)}" draggable="true" style="--c:${DRONE.FW_COLOR[d.firmware] || '#22d3ee'}">
    <div class="drone-art">${droneGlyph(DRONE.vehicleOf(d))}<div class="quick"><button class="icon-btn" data-a="logs" title="${esc(t('dl.title'))}">${icon('history')}</button><button class="icon-btn" data-a="edit" title="${esc(t('dr.editTitle'))}">${icon('gear')}</button><button class="icon-btn" data-a="open" title="${esc(t('common.open'))}">${icon('expand')}</button></div></div>
    <div class="conn-body"><div class="card-title">${esc(d.name)}</div><div class="card-sub">${esc(DRONE.display(d))}${d.viaLabel ? ` · ${esc(d.viaLabel)}` : ''}</div>
      <div class="card-foot"><span class="tag proto-tag">${icon(FW_ICON[d.firmware] || 'upload')}${esc(t(`dr.o.firmware.${d.firmware}`))}</span><span class="tag">${esc(t(`dr.o.vehicleType.${DRONE.vehicleOf(d)}`))}</span><span data-chip>${droneChip(d.id)}</span>${where ? `<span class="tag">${icon('folder')}${esc(where)}</span>` : ''}</div></div></div>`);
  el.addEventListener('dragstart', (e) => { e.dataTransfer.setData('application/x-vdm', JSON.stringify({ type: 'drone', id: d.id })); el.classList.add('dragging'); });
  el.addEventListener('dragend', () => el.classList.remove('dragging'));
  el.ondblclick = () => window.api.openDrone(d.id);
  el.querySelector('[data-a="open"]').onclick = (e) => { e.stopPropagation(); window.api.openDrone(d.id); };
  el.querySelector('[data-a="edit"]').onclick = (e) => { e.stopPropagation(); editDrone(d); };
  el.querySelector('[data-a="logs"]').onclick = (e) => { e.stopPropagation(); showDroneLogs(d); };
  el.oncontextmenu = (e) => {
    e.preventDefault();
    contextMenu(e.clientX, e.clientY, [
      { label: t('common.open'), icon: 'expand', action: () => window.api.openDrone(d.id) },
      { label: t('dr.editTitle'), icon: 'gear', action: () => editDrone(d) },
      { label: t('dl.title'), icon: 'history', action: () => showDroneLogs(d) },
      { label: t('fl.newFor'), icon: 'plus', action: async () => { const id = await editFlight({ droneId: d.id }, data); if (id) window.api.openFlight(id); } },
      { label: t('app.duplicate'), icon: 'copy', action: () => window.api.duplicateDrone(d.id) },
      { label: t('app.moveToFolder'), icon: 'move', action: () => moveDialog({ type: 'drone', item: d }) },
      '-',
      { label: t('common.delete'), icon: 'trash', danger: true, action: async () => { if (await confirmBox(t('common.delete'), t('dr.deleteConfirm', { name: esc(d.name) }))) window.api.deleteDrone(d.id); } },
    ]);
  };
  return el;
}

function flightCard(f, data) {
  const drone = data.drones.find((d) => d.id === f.droneId);
  const cam = data.connections.find((c) => c.id === f.cameraId);
  const el = h(`<div class="card drone-card flight-card" data-id="${esc(f.id)}" style="--c:#34d399">
    <div class="drone-art map">${icon('globe')}<div class="quick"><button class="icon-btn" data-a="edit">${icon('gear')}</button><button class="icon-btn" data-a="open">${icon('expand')}</button></div></div>
    <div class="conn-body"><div class="card-title">${esc(f.name)}</div><div class="card-sub">${esc(formatDate(f.createdAt))}</div>
      <div class="card-foot"><span class="tag proto-tag ${drone ? '' : 'err'}">${icon('upload')}${esc(drone ? drone.name : t('fl.droneGone'))}</span>${cam ? `<span class="tag">${icon('video')}${esc(cam.name)}</span>` : ''}</div></div></div>`);
  const open = () => (drone ? window.api.openFlight(f.id) : toast(t('fl.droneGone'), { type: 'err' }));
  el.ondblclick = open;
  el.querySelector('[data-a="open"]').onclick = (e) => { e.stopPropagation(); open(); };
  el.querySelector('[data-a="edit"]').onclick = (e) => { e.stopPropagation(); editFlight(f, data); };
  el.oncontextmenu = (e) => {
    e.preventDefault();
    contextMenu(e.clientX, e.clientY, [
      { label: t('common.open'), icon: 'expand', action: open },
      { label: t('fl.editTitle'), icon: 'gear', action: () => editFlight(f, data) },
      '-',
      { label: t('common.delete'), icon: 'trash', danger: true, action: async () => { if (await confirmBox(t('common.delete'), t('fl.deleteConfirm', { name: esc(f.name) }))) window.api.deleteFlight(f.id); } },
    ]);
  };
  return el;
}

// Dört pervaneli dron simgesi (kartlarda ve motor testinde kullanılan çizimle aynı dil)
// Kart resmi: araç türüne göre simge
function droneGlyph(kind = 'copter') {
  const svg = (inner) => `<svg viewBox="0 0 120 80" class="drone-glyph" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round">${inner}</svg>`;
  const body = (d) => `<path d="${d}" fill="currentColor" stroke="none" opacity=".9"/>`;
  switch (kind) {
    case 'plane': // sabit kanat: üstten görünüş
      return svg(`${body('M60 6 C64 6 66 12 66 20 L66 32 L112 44 L112 52 L66 46 L65 62 L78 70 L78 75 L60 72 L42 75 L42 70 L55 62 L54 46 L8 52 L8 44 L54 32 L54 20 C54 12 56 6 60 6 Z')}`);
    case 'vtol': // sabit kanat + dört kaldırma motoru
      return svg(`${body('M60 8 C63 8 65 13 65 20 L65 34 L104 42 L104 48 L65 45 L64 60 L74 66 L74 70 L60 68 L46 70 L46 66 L56 60 L55 45 L16 48 L16 42 L55 34 L55 20 C55 13 57 8 60 8 Z')}<path d="M30 22 V62 M90 22 V62"/><circle cx="30" cy="20" r="9"/><circle cx="90" cy="20" r="9"/><circle cx="30" cy="62" r="9"/><circle cx="90" cy="62" r="9"/>`);
    case 'heli':
      return svg(`<circle cx="52" cy="38" r="30" opacity=".55"/><path d="M22 38 H82 M52 8 V68" opacity=".55"/>${body('M40 30 C40 24 46 22 54 22 C64 22 70 28 72 34 L104 36 L104 42 L72 44 C68 52 62 56 54 56 C46 56 40 52 40 46 Z')}<path d="M104 30 V48"/>`);
    case 'rover':
      return svg(`<rect x="34" y="18" width="52" height="44" rx="8" fill="currentColor" stroke="none" opacity=".9"/><rect x="22" y="16" width="12" height="18" rx="4"/><rect x="86" y="16" width="12" height="18" rx="4"/><rect x="22" y="46" width="12" height="18" rx="4"/><rect x="86" y="46" width="12" height="18" rx="4"/>`);
    case 'boat':
      return svg(`${body('M60 6 C74 20 80 34 80 52 L78 72 L42 72 L40 52 C40 34 46 20 60 6 Z')}<path d="M52 44 H68 M52 54 H68" stroke="var(--bg-2)" stroke-width="3"/>`);
    case 'sub':
      return svg(`${body('M14 40 C14 28 30 24 60 24 C90 24 106 30 106 40 C106 50 90 56 60 56 C30 56 14 52 14 40 Z')}<rect x="50" y="12" width="18" height="14" rx="4" fill="currentColor" stroke="none" opacity=".9"/><path d="M106 30 L114 24 V56 L106 50"/>`);
    default:
      return svg(`<path d="M38 26 L82 54 M82 26 L38 54"/><rect x="50" y="32" width="20" height="16" rx="5" fill="currentColor" stroke="none" opacity=".9"/>
        <circle cx="34" cy="23" r="13"/><circle cx="86" cy="23" r="13"/><circle cx="34" cy="57" r="13"/><circle cx="86" cy="57" r="13"/>`);
  }
}

// --- Görevler -----------------------------------------------------------------------------------
const fmtDist = (m) => (m >= 1000 ? `${(m / 1000).toFixed(2)} km` : `${Math.round(m || 0)} m`);
// Kart resmi: görev yolunun küçük çizimi
function missionArt(pts) {
  if (!pts || pts.length < 2) return `<svg viewBox="0 0 120 80" class="ms-art">${''}<path d="M20 60 L45 25 L75 50 L100 20" fill="none" stroke="currentColor" stroke-width="2" stroke-dasharray="4 4" opacity=".35"/></svg>`;
  let a = Infinity; let b = -Infinity; let c = Infinity; let d = -Infinity;
  for (const [la, lo] of pts) { a = Math.min(a, la); b = Math.max(b, la); c = Math.min(c, lo); d = Math.max(d, lo); }
  const k = Math.cos(((a + b) / 2) * Math.PI / 180);
  const w = Math.max((d - c) * k, 1e-9); const hh = Math.max(b - a, 1e-9);
  const sc = Math.min(100 / w, 60 / hh);
  const xy = pts.map(([la, lo]) => [60 + ((lo - (c + d) / 2) * k) * sc, 40 - (la - (a + b) / 2) * sc]);
  return `<svg viewBox="0 0 120 80" class="ms-art"><path d="${xy.map((q, i) => `${i ? 'L' : 'M'}${q[0].toFixed(1)} ${q[1].toFixed(1)}`).join(' ')}" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"/>${xy.map((q, i) => `<circle cx="${q[0].toFixed(1)}" cy="${q[1].toFixed(1)}" r="${i === 0 ? 3.4 : 2.2}" fill="${i === 0 ? '#34d399' : 'currentColor'}"/>`).join('')}</svg>`;
}
async function newMission() {
  const name = await prompt(t('ms.newTitle'), { label: t('ms.name'), value: t('ms.defaultName'), okText: t('common.create'), iconName: 'route' });
  if (!name) return;
  const r = await window.api.saveMission({ name });
  if (r && r.ok) window.api.openMission(r.id);
}
function missionCard(m) {
  const el = h(`<div class="card drone-card mission-card" data-id="${esc(m.id)}" style="--c:#a78bfa">
    <div class="drone-art">${missionArt(m.preview)}<div class="quick"><button class="icon-btn" data-a="open" title="${esc(t('common.open'))}">${icon('expand')}</button></div></div>
    <div class="conn-body"><div class="card-title">${esc(m.name)}</div><div class="card-sub">${esc(t('ms.cardSub', { n: m.count, dist: fmtDist(m.distance), time: fmtDur((m.time || 0) * 1000) }))}</div>
      <div class="card-foot"><span class="tag proto-tag">${icon('route')}${esc(t(`ms.v.${m.vehicle}`))}</span>${m.fence ? `<span class="tag">${esc(t('ms.fence'))}</span>` : ''}${m.rally ? `<span class="tag">${esc(t('ms.rally'))}</span>` : ''}</div></div></div>`);
  el.ondblclick = () => window.api.openMission(m.id);
  el.querySelector('[data-a="open"]').onclick = (e) => { e.stopPropagation(); window.api.openMission(m.id); };
  el.oncontextmenu = (e) => {
    e.preventDefault();
    contextMenu(e.clientX, e.clientY, [
      { label: t('common.open'), icon: 'expand', action: () => window.api.openMission(m.id) },
      { label: t('app.duplicate'), icon: 'copy', action: () => window.api.duplicateMission(m.id) },
      '-',
      { label: t('common.delete'), icon: 'trash', danger: true, action: async () => { if (await confirmBox(t('common.delete'), t('ms.deleteConfirm', { name: esc(m.name) }))) window.api.deleteMission(m.id); } },
    ]);
  };
  return el;
}

// Bölüm ızgarası: grid öğesine dron ya da uçuş kartlarını çizer
function renderSection(grid, section, data, query) {
  grid.innerHTML = '';
  const match = (...v) => !query || v.some((x) => String(x || '').toLowerCase().includes(query));
  const add = (label, onNew) => { const n = h(`<div class="new-card conn-new"><div class="plus">${icon('plus')}</div><div class="lbl">${esc(label)}</div></div>`); n.onclick = onNew; grid.appendChild(n); };
  if (section === 'drones') {
    const list = data.drones.filter((d) => (query ? match(d.name, DRONE.display(d), d.firmware, d.notes) : (d.folderId || null) === currentFolder)).sort((a, b) => a.name.localeCompare(b.name));
    const folders = foldersHere().filter((f) => (query ? match(f.name) : (f.parentId || null) === currentFolder)).sort(sortByName);
    if (folders.length) { grid.appendChild(h(`<div class="section-title">${esc(t('app.folders'))}</div>`)); for (const f of folders) grid.appendChild(folderCard(f)); }
    grid.appendChild(h(`<div class="section-title">${esc(t('sec.drones'))}${list.length ? `<span class="hint">${esc(t('dr.dblHint'))}</span>` : data.drones.length ? '' : `<span class="hint">${esc(t('dr.emptyHint'))}</span>`}</div>`));
    for (const d of list) grid.appendChild(droneCard(d, data));
    if (!query) add(t('dr.newTitle'), () => editDrone(null, currentFolder));
  } else if (section === 'missions') {
    const list = (data.missions || []).filter((m) => match(m.name, m.vehicle)).sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
    grid.appendChild(h(`<div class="section-title">${esc(t('sec.missions'))}${list.length ? `<span class="hint">${esc(t('ms.dblHint'))}</span>` : `<span class="hint">${esc(t('ms.emptyHint'))}</span>`}</div>`));
    for (const m of list) grid.appendChild(missionCard(m));
    if (!query) add(t('ms.newTitle'), () => newMission());
  } else {
    const list = data.flights.filter((f) => match(f.name, (data.drones.find((d) => d.id === f.droneId) || {}).name)).sort((a, b) => b.createdAt - a.createdAt);
    grid.appendChild(h(`<div class="section-title">${esc(t('sec.flights'))}${list.length ? `<span class="hint">${esc(t('fl.dblHint'))}</span>` : `<span class="hint">${esc(t('fl.emptyHint'))}</span>`}</div>`));
    for (const f of list) grid.appendChild(flightCard(f, data));
    if (!query) add(t('fl.newTitle'), async () => { const id = await editFlight(null, data); if (id) window.api.openFlight(id); });
  }
}
