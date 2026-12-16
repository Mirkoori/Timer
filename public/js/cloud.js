// cloud.js — modalità "cloud": Supabase Realtime (Broadcast) come ponte tra dispositivi su reti diverse.
//
// Come la modalità "host" dell'app: il controller tiene lo stato e lo trasmette; schermo relatore e
// moderatore lo ricevono, e le loro azioni tornano al controller. La stanza è un canale che si chiama come
// il codice. Non serve nessuna tabella: i messaggi passano e basta.
//
// Messaggi sul canale:
//   hello   {id}                       chi non è controller chiede lo stato
//   state   {state, serverNow, epoch}  il controller (autorità) manda lo stato completo
//   time    {serverNow}                battito per tenere gli orologi allineati
//   action  {role, action}             un dispositivo chiede un'azione al controller
//   claim   {id, epoch}                un nuovo controller prende il comando; il vecchio si ferma
import { reduce, tick, defaultState, canSend, proRequired } from './core.js';
import { inApp, isPro } from './pro.js';

const HELLO_WAIT = 1500; // quanto aspetta un nuovo controller una risposta da un controller già attivo
const HANDSHAKE_MAX = 4000; // oltre, il controller parte comunque (es. senza internet) e riprova da solo
const BEAT = 10000;
const PUSH_GAP = 80; // al massimo un invio di stato ogni 80 ms (l'ultimo vince)

const rid = () => Math.random().toString(36).slice(2, 10);
const validState = (s) => !!s && typeof s === 'object' && Array.isArray(s.rundown) && !!s.timer && !!s.message;

// ---------- canale Supabase ----------

let libPromise = null;
function loadLib() {
  if (!libPromise) {
    libPromise = new Promise((resolve, reject) => {
      if (globalThis.supabase && globalThis.supabase.createClient) return resolve(globalThis.supabase);
      const s = document.createElement('script');
      s.src = new URL('../vendor/supabase.js', import.meta.url).href;
      s.onload = () => (globalThis.supabase && globalThis.supabase.createClient ? resolve(globalThis.supabase) : reject(new Error('libreria non valida')));
      s.onerror = () => reject(new Error('libreria non caricata'));
      document.head.append(s);
    });
  }
  return libPromise;
}

/**
 * Canale con un'interfaccia minima, così la logica sotto si prova nei test con un canale finto.
 * @returns {Promise<{on:(ev:string,fn:(p:any)=>void)=>void, send:(ev:string,p:any)=>void, subscribe:(cb:(s:'online'|'offline')=>void)=>void, close:()=>void}>}
 */
export async function openSupabaseChannel(room, { url, key }) {
  const lib = await loadLib();
  const client = lib.createClient(url, key, {
    auth: { persistSession: false, autoRefreshToken: false },
    realtime: { params: { eventsPerSecond: 20 } },
  });
  const ch = client.channel(`palco:${room}`, { config: { broadcast: { self: false, ack: false } } });
  return {
    on(ev, fn) { ch.on('broadcast', { event: ev }, ({ payload }) => fn(payload)); },
    send(ev, payload) { ch.send({ type: 'broadcast', event: ev, payload }); },
    subscribe(cb) {
      ch.subscribe((status) => {
        if (status === 'SUBSCRIBED') cb('online');
        else if (status === 'CLOSED' || status === 'CHANNEL_ERROR' || status === 'TIMED_OUT') cb('offline');
      });
    },
    close() { try { client.removeChannel(ch); client.realtime.disconnect(); } catch { /* già chiuso */ } },
  };
}

// ---------- logica ----------

/**
 * @param {{room:string, role:string, onState:(s:object)=>void, onStatus:(s:string)=>void}} p
 * @param {{channel?:object, storage?:{getItem:Function,setItem:Function}, now?:()=>number, helloWait?:number, handshakeMax?:number, beat?:number}} [deps]
 */
export async function connectCloud({ room, role, onState, onStatus }, deps = {}) {
  const channel = deps.channel;
  const storage = deps.storage ?? (typeof localStorage !== 'undefined' ? localStorage : null);
  const nowFn = deps.now || Date.now;
  const helloWait = deps.helloWait ?? HELLO_WAIT;
  const handshakeMax = deps.handshakeMax ?? HANDSHAKE_MAX;
  const beat = deps.beat ?? BEAT;

  const id = rid();
  const key = `palco:state:${room}`;
  let closed = false;
  let online = false;
  let isAuthority = false;
  let epoch = 0;
  let state = null;
  let offsets = []; // ultimi scarti di orologio: vale il più grande (quello con meno ritardo di rete)
  let pushTimer = null;
  let tickTimer = null;
  let beatTimer = null;
  let helloTimer = null;
  let firstState = null; // risposta al primo "hello" di un nuovo controller

  const link = {
    mode: 'cloud',
    state: null,
    now: () => nowFn() + (isAuthority ? 0 : (offsets.length ? Math.max(...offsets) : 0)),
    send(action) {
      if (isAuthority) apply(action, 'controller');
      else channel.send('action', { role, action });
    },
    close() {
      closed = true;
      clearTimeout(pushTimer); clearInterval(tickTimer); clearInterval(beatTimer); clearInterval(helloTimer);
      try { channel.close(); } catch { /* già chiuso */ }
    },
  };

  const save = () => { try { storage && storage.setItem(key, JSON.stringify(state)); } catch { /* spazio finito: si continua */ } };
  const push = () => { channel.send('state', { state, serverNow: nowFn(), epoch, id }); };
  function schedulePush() {
    if (pushTimer) return;
    pushTimer = setTimeout(() => { pushTimer = null; if (isAuthority && online) push(); }, PUSH_GAP);
  }
  function commit(next) {
    state = next;
    link.state = next;
    save();
    schedulePush();
    onState(next);
  }
  function apply(action, fromRole) {
    if (!action || typeof action.type !== 'string' || !canSend(fromRole, action.type)) return;
    if (inApp && !isPro() && proRequired(state, action, fromRole)) return;
    let next;
    try { next = reduce(state, action, nowFn()); } catch { return; }
    if (next !== state) commit(next);
  }

  function noteTime(serverNow) {
    if (typeof serverNow !== 'number') return;
    offsets.push(serverNow - nowFn());
    if (offsets.length > 6) offsets.shift();
  }

  function becomeAuthority(initial) {
    isAuthority = true;
    state = initial;
    link.state = state;
    epoch += 1;
    save();
    clearInterval(helloTimer);
    if (online) { channel.send('claim', { id, epoch }); push(); }
    tickTimer = setInterval(() => {
      const next = tick(state, nowFn());
      if (next !== state) commit(next);
    }, 250);
    beatTimer = setInterval(() => { if (online) channel.send('time', { serverNow: nowFn() }); }, beat);
    // Come nelle altre modalità, lo stato iniziale arriva dopo che la pagina ha finito di prepararsi:
    // se la pagina non è pronta, un errore qui farebbe ripiegare sulla modalità locale lasciando un controller fantasma.
    setTimeout(() => { if (!closed) { onStatus(online ? 'online' : 'connecting'); onState(state); } }, 0);
  }

  function stepDown() {
    isAuthority = false;
    clearInterval(tickTimer); clearInterval(beatTimer); clearTimeout(pushTimer); pushTimer = null;
    closed = true;
    onStatus('replaced');
    try { channel.close(); } catch { /* già chiuso */ }
  }

  // ---- messaggi in arrivo ----
  channel.on('hello', () => { if (isAuthority && online) push(); });
  channel.on('state', (m) => {
    if (!m || !validState(m.state)) return;
    if (isAuthority) {
      // Un altro controller con "priorità" più alta (riconnessione dopo una caduta): si cede il comando.
      if (m.id !== id && typeof m.epoch === 'number' && (m.epoch > epoch || (m.epoch === epoch && m.id > id))) stepDown();
      return;
    }
    if (typeof m.epoch === 'number') epoch = Math.max(epoch, m.epoch);
    noteTime(m.serverNow);
    if (role === 'controller') { firstState = m.state; return; } // risposta alla richiesta iniziale
    state = m.state;
    link.state = state;
    onStatus('online');
    onState(state);
  });
  channel.on('time', (m) => { if (m && !isAuthority) noteTime(m.serverNow); });
  channel.on('action', (m) => { if (isAuthority && m) apply(m.action, m.role === 'moderator' ? 'moderator' : 'viewer'); });
  channel.on('claim', (m) => {
    if (!m || m.id === id) return;
    if (isAuthority) {
      if (m.epoch > epoch || (m.epoch === epoch && m.id > id)) stepDown();
      else push(); // il vincitore è questo: lo si ribadisce a tutti
    } else if (typeof m.epoch === 'number') epoch = Math.max(epoch, m.epoch);
  });

  // ---- collegamento ----
  let firstOnline;
  const connected = new Promise((res) => { firstOnline = res; });
  channel.subscribe((s) => {
    if (closed) return;
    const was = online;
    online = s === 'online';
    if (online) {
      firstOnline();
      if (isAuthority) { channel.send('claim', { id, epoch }); push(); onStatus('online'); }
      else if (role !== 'controller') { channel.send('hello', { id }); onStatus(link.state ? 'online' : 'waiting'); }
    } else if (was || !isAuthority) {
      onStatus(link.state || isAuthority ? 'offline' : 'connecting');
    }
  });

  if (role === 'controller') {
    onStatus('connecting');
    // Prima si chiede se c'è già un controller attivo (su un altro dispositivo): se c'è, se ne prende lo stato.
    const start = await Promise.race([connected.then(() => 'on'), new Promise((r) => setTimeout(() => r('late'), handshakeMax))]);
    if (start === 'on') {
      channel.send('hello', { id });
      await new Promise((r) => setTimeout(r, helloWait));
    }
    let initial = firstState;
    if (!initial) { try { initial = JSON.parse(storage && storage.getItem(key)); } catch { initial = null; } }
    if (!validState(initial)) initial = defaultState();
    becomeAuthority(initial);
    return link;
  }

  // schermo relatore e moderatore: chiedono lo stato finché non arriva
  onStatus('connecting');
  helloTimer = setInterval(() => { if (online && !link.state) channel.send('hello', { id }); }, 3000);
  return link;
}
