'use strict';
// Köprü sınamaları için bellekte iki bilgisayar: imleşme iletileri karşı köprüye gider, kanal "offer" / "answer" görülünce açılır
const { createBridge } = require('../src/bridge');
const { UdpRelay } = require('../src/stream/relay');

function world() {
  const hubs = new Map(); const pipes = new Map(); const sent = [];
  const add = (id, extra = {}) => {
    const hub = createBridge({
      me: () => id, UdpRelay,
      signal: async (to, m) => { sent.push([id, to, m.t]); const h = hubs.get(to); if (h) setImmediate(() => h.onSignal(id, m)); },
      open: (o) => {
        const key = `${o.lid}:${o.role}`; const other = () => pipes.get(`${o.lid}:${o.role === 'client' ? 'host' : 'client'}`);
        const p = { o, up: false, closed: false };
        pipes.set(key, p);
        if (o.role === 'client') setImmediate(() => o.onSignal({ t: 'offer', sdp: 'x' }));
        return {
          signal: (m) => {
            if (m.t === 'offer' && o.role === 'host') { o.onSignal({ t: 'answer', sdp: 'y' }); }
            if (m.t === 'answer' && o.role === 'client') { for (const x of [p, other()]) { x.up = true; setImmediate(() => x.o.onOpen()); } }
          },
          send: (data) => { const n = typeof data === 'string' ? data.length : data.length; const x = other(); setImmediate(() => { if (x && !x.closed) x.o.onMessage(typeof data === 'string' ? data : Buffer.from(data)); o.onAck(n); }); },
          close: () => { if (p.closed) return; p.closed = true; pipes.delete(key); const x = other(); if (x && !x.closed) setImmediate(() => x.o.onClose('peer')); },
        };
      },
      allow: () => ({ ok: true }), createLink: () => { throw new Error('yok'); }, ...extra,
    });
    hubs.set(id, hub); return hub;
  };
  return { add, sent, pipes };
}

module.exports = { world };
