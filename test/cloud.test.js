import test from 'node:test';
import assert from 'node:assert/strict';
import { connectCloud } from '../public/js/cloud.js';

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

/** Un "Supabase" finto in memoria: stesso comportamento di un canale Broadcast con self:false. */
function makeHub() {
  const peers = new Set();
  return {
    peer({ connected = true } = {}) {
      const handlers = {};
      let statusCb = null;
      const p = {
        connected,
        on(ev, fn) { handlers[ev] = fn; },
        send(ev, payload) {
          if (!p.connected) return;
          const copy = JSON.parse(JSON.stringify(payload));
          for (const o of peers) if (o !== p && o.connected) setTimeout(() => o.deliver(ev, copy), 2);
        },
        subscribe(cb) { statusCb = cb; peers.add(p); if (p.connected) setTimeout(() => cb('online'), 1); },
        close() { peers.delete(p); },
        deliver(ev, payload) { if (handlers[ev]) handlers[ev](payload); },
        goOnline() { p.connected = true; statusCb('online'); },
        goOffline() { p.connected = false; statusCb('offline'); },
      };
      return p;
    },
  };
}

const fast = { helloWait: 60, handshakeMax: 400, beat: 50 };
const mem = () => { const m = new Map(); return { getItem: (k) => m.get(k) ?? null, setItem: (k, v) => m.set(k, v) }; };

function open(hub, room, role, extra = {}) {
  const log = { states: [], statuses: [] };
  const channel = extra.channel || hub.peer();
  const p = connectCloud(
    { room, role, onState: (s) => log.states.push(s), onStatus: (s) => log.statuses.push(s) },
    { channel, storage: mem(), ...fast, ...extra.deps },
  );
  return { log, channel, link: p };
}

test('il controller comanda e lo schermo riceve lo stato', async () => {
  const hub = makeHub();
  const ctl = open(hub, 'CLD1', 'controller');
  const c = await ctl.link;
  const view = open(hub, 'CLD1', 'viewer');
  const v = await view.link;
  await wait(120);
  assert.equal(v.state.timer.status, 'idle');
  c.send({ type: 'start' });
  await wait(150);
  assert.equal(v.state.timer.status, 'running');
  assert.ok(view.log.statuses.includes('online'));
  c.close(); v.close();
});

test('permessi: lo schermo non comanda, il moderatore solo i messaggi', async () => {
  const hub = makeHub();
  const c = await open(hub, 'CLD2', 'controller').link;
  const v = await open(hub, 'CLD2', 'viewer').link;
  const m = await open(hub, 'CLD2', 'moderator').link;
  await wait(120);
  v.send({ type: 'start' });
  m.send({ type: 'start' });
  await wait(150);
  assert.equal(c.state.timer.status, 'idle');
  m.send({ type: 'message_show', text: 'Chiudi in 2 minuti', color: 'warn' });
  await wait(200);
  assert.equal(v.state.message.text, 'Chiudi in 2 minuti');
  assert.equal(v.state.message.visible, true);
  c.close(); v.close(); m.close();
});

test('lo schermo che arriva dopo riceve subito lo stato; senza controller resta in attesa', async () => {
  const hub = makeHub();
  const lonely = open(hub, 'CLD3', 'viewer');
  await lonely.link;
  await wait(60);
  assert.ok(lonely.log.statuses.includes('waiting'));
  assert.equal(lonely.log.states.length, 0);
  const c = await open(hub, 'CLD3', 'controller').link;
  await wait(80);
  assert.ok(lonely.log.states.length > 0); // riceve lo stato appena il controller si presenta
  lonely.link.then((l) => l.close()); c.close();
});

test('un secondo controller prende lo stato del primo e gli toglie il comando', async () => {
  const hub = makeHub();
  const a = open(hub, 'CLD4', 'controller');
  const ca = await a.link;
  ca.send({ type: 'start' });
  await wait(120);
  const b = open(hub, 'CLD4', 'controller');
  const cb = await b.link;
  await wait(120);
  assert.equal(cb.state.timer.status, 'running'); // ha ereditato lo stato, non è ripartito da zero
  assert.ok(a.log.statuses.includes('replaced'));
  cb.send({ type: 'pause' });
  await wait(100);
  assert.notEqual(cb.state.timer.status, 'running');
  cb.close();
});

test('due controller che partono insieme: ne resta uno solo', async () => {
  const hub = makeHub();
  const a = open(hub, 'CLD5', 'controller');
  const b = open(hub, 'CLD5', 'controller');
  await Promise.all([a.link, b.link]);
  await wait(200);
  const replaced = [a, b].filter((x) => x.log.statuses.includes('replaced')).length;
  assert.equal(replaced, 1);
  (await a.link).close(); (await b.link).close();
});

test('senza rete il controller parte comunque, poi si collega e si presenta', async () => {
  const hub = makeHub();
  const offline = hub.peer({ connected: false });
  const c = open(hub, 'CLD6', 'controller', { channel: offline });
  const link = await c.link; // handshakeMax scaduto
  assert.ok(link.state);
  const v = await open(hub, 'CLD6', 'viewer').link;
  await wait(100);
  assert.equal(v.state, null);
  offline.goOnline();
  await wait(150);
  assert.ok(v.state);
  link.close(); v.close();
});

test('lo scarto di orologio tra dispositivi viene compensato', async () => {
  const hub = makeHub();
  const c = await open(hub, 'CLD7', 'controller').link;
  const clock = Date.now() - 60_000; // lo schermo ha l'orologio indietro di un minuto
  const view = open(hub, 'CLD7', 'viewer', { deps: { now: () => Date.now() - 60_000 } });
  const v = await view.link;
  await wait(150);
  assert.ok(Math.abs(v.now() - Date.now()) < 200, `scarto ${v.now() - Date.now()} ms`);
  void clock;
  c.close(); v.close();
});

test('lo stato iniziale del controller arriva dopo che connectCloud ha risposto (la pagina non è ancora pronta)', async () => {
  const hub = makeHub();
  let resolved = false;
  let calledBeforeResolve = false;
  const p = connectCloud(
    { room: 'CLD8', role: 'controller', onState: () => { if (!resolved) calledBeforeResolve = true; }, onStatus: () => {} },
    { channel: hub.peer(), storage: mem(), ...fast },
  );
  const link = await p;
  resolved = true;
  assert.equal(calledBeforeResolve, false);
  await wait(20);
  link.close();
});
