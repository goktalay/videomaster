'use strict';
// Köprü kanalı: iki bilgisayar arasında doğrudan, şifreli WebRTC veri kanalı. İstemci teklif eder, kaynak bilgisayar yanıtlar.
// Veri ana süreçten gelir ve ona gider (src/bridge.js); burada yalnız taşınır. Gitmemiş veri birikince ana sürece onay gecikir, o da kaynakları yavaşlatır.
(async () => {
  const B = window.bridge;
  const info = await B.ready();
  if (!info) return;
  const pc = new RTCPeerConnection({ iceServers: info.ice || [] });
  let ch = null; let remote = false; let lost = null; const q = []; const ices = [];
  const pump = () => {
    while (q.length && ch && ch.readyState === 'open' && ch.bufferedAmount < 1048576) {
      const d = q.shift();
      try { ch.send(d); } catch { B.end('send'); return; }
      B.ack(typeof d === 'string' ? d.length : d.byteLength);
    }
  };
  const wire = (c) => {
    ch = c; c.binaryType = 'arraybuffer'; c.bufferedAmountLowThreshold = 262144; c.onbufferedamountlow = pump;
    const up = () => { B.open(); pump(); };
    c.onopen = up; c.onclose = () => B.end('channel'); c.onmessage = (e) => B.data(e.data);
    if (c.readyState === 'open') up();
  };
  pc.onicecandidate = (e) => { if (e.candidate) B.signal({ t: 'ice', c: e.candidate.toJSON() }); };
  pc.onconnectionstatechange = () => {
    clearTimeout(lost);
    if (['failed', 'closed'].includes(pc.connectionState)) B.end(pc.connectionState);
    else if (pc.connectionState === 'disconnected') lost = setTimeout(() => B.end('disconnected'), 8000);
  };
  const flush = async () => { remote = true; for (const c of ices.splice(0)) await pc.addIceCandidate(c).catch(() => {}); };
  B.onSignal(async (m) => {
    try {
      if (m.t === 'offer' && info.role === 'host') {
        await pc.setRemoteDescription({ type: 'offer', sdp: m.sdp }); await flush();
        const a = await pc.createAnswer(); await pc.setLocalDescription(a); B.signal({ t: 'answer', sdp: a.sdp });
      } else if (m.t === 'answer' && info.role === 'client') { await pc.setRemoteDescription({ type: 'answer', sdp: m.sdp }); await flush(); }
      else if (m.t === 'ice' && m.c) { if (remote) await pc.addIceCandidate(m.c).catch(() => {}); else ices.push(m.c); }
    } catch { B.end('signal'); }
  });
  B.onSend((d) => { q.push(d); pump(); });
  if (info.role === 'client') {
    wire(pc.createDataChannel('vmb', { ordered: true }));
    const o = await pc.createOffer(); await pc.setLocalDescription(o); B.signal({ t: 'offer', sdp: o.sdp });
  } else pc.ondatachannel = (e) => wire(e.channel);
})();
