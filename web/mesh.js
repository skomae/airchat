// mesh.js — WebRTC DataChannel peer-to-peer mesh over LAN.
// Two transports: automatic room-based signaling (WebSocket relay) and a manual
// copy-paste fallback. Non-trickle ICE (candidates baked into the SDP), so the
// wire only ever carries an offer or an answer.
import { buildMessage, messageId, verifyMessage } from './envelope.js';
import { authorId } from './crypto.js';
import * as store from './store.js';
import { initSignaling } from './signaling.js';
import { offerToCompact, compactToOffer, answerToCompact, compactToAnswer } from './offer-codec.js';
import { soundInit } from './sound.js';
import { bleStart, bleSend, bleStop, bleAvailable } from './ble.js';

const TTL_DEFAULT = 8;
const FUTURE_WINDOW_MS = 3600_000;   // 1 hour
const DECAY_WINDOW_MS = 86_400_000;  // 24 hours

const peers = new Map();   // key -> { pc, channel, ready, pub }
const peerTransport = new Map(); // key -> 'relay' | 'ble' | 'sound' | 'manual'
const keyCache = new Map(); // authorId -> publicKeyHex (learned from announcements)
const MAX_MSG_BYTES = 480;  // keep a message+key under BLE's 512-byte MTU
let pendingPeer = null;    // manual initiator awaiting a remote answer
let bleActive = false;
let signaling = null;
let myId = null;           // this node's signaling id (set on 'joined')
let room = null;           // room currently joined (for periodic re-sync)
let resyncTimer = null;
let onMessage = () => {};
let onPeerChange = () => {};
let identity = null;
let seq = 0;

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function b64encode(str) {
  const b = encoder.encode(str);
  let s = '';
  for (const x of b) s += String.fromCharCode(x);
  return btoa(s);
}
function b64decode(b64) {
  const bin = atob(b64);
  const a = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) a[i] = bin.charCodeAt(i);
  return decoder.decode(a);
}
function encodeSdp(desc) { return b64encode(JSON.stringify({ type: desc.type, sdp: desc.sdp })); }
function decodeSdp(b64, def) {
  try {
    const o = JSON.parse(b64decode(b64));
    if (o && typeof o.sdp === 'string') return { type: o.type || def, sdp: o.sdp };
  } catch (e) { /* fall through to raw SDP */ }
  return { type: def, sdp: b64decode(b64) };
}

function waitIceComplete(pc) {
  return new Promise((resolve) => {
    if (pc.iceGatheringState === 'complete') return resolve();
    const t = setTimeout(done, 4000);
    function onChange() { if (pc.iceGatheringState === 'complete') done(); }
    function done() {
      clearTimeout(t);
      pc.removeEventListener('icegatheringstatechange', onChange);
      resolve();
    }
    pc.addEventListener('icegatheringstatechange', onChange);
  });
}

function makePeer(key) {
  const pc = new RTCPeerConnection({ iceServers: [] });
  const peer = { key, pc, channel: null, ready: false, pub: null, transport: 'webrtc' };
  peers.set(key, peer);
  pc.onconnectionstatechange = () => {
    console.log('[ac]', key.slice(0, 6), 'conn', pc.connectionState);
    // Definitively dead: drop the peer so the re-sync can re-offer. ('disconnected'
    // is transient and left alone — ICE can recover from it.)
    if (pc.connectionState === 'failed' || pc.connectionState === 'closed') removePeer(key);
  };
  pc.oniceconnectionstatechange = () => console.log('[ac]', key.slice(0, 6), 'ice', pc.iceConnectionState);
  return peer;
}

// A BLE data peer: no WebRTC, no SDP. Messages flow straight over the BLE link.
function makeBlePeer(key) {
  const peer = { key, transport: 'ble', ready: true, pub: null, pc: null, channel: null };
  peers.set(key, peer);
  onPeerChange();
  return peer;
}

function attachChannel(peer, channel) {
  peer.channel = channel;

  const sendHello = () => {
    if (channel.readyState === 'open' && identity) {
      try { channel.send(JSON.stringify({ t: 'hello', pub: identity.authorId, key: identity.publicKeyHex })); } catch (e) { /* channel gone */ }
    }
  };

  // Re-send hello until the remote's identity is known: the one-shot hello sent
  // on open can be dropped or missed on one side, which shows up as one-way
  // visibility (A sees B, B does not see A).
  let helloRetries = 0;
  const helloTimer = setInterval(() => {
    helloRetries += 1;
    if (peer.pub || channel.readyState !== 'open' || helloRetries > 8) {
      clearInterval(helloTimer);
      return;
    }
    sendHello();
  }, 1000);

  channel.onopen = () => {
    peer.ready = true;
    sendHello();
    onPeerChange();
  };
  channel.onclose = () => { clearInterval(helloTimer); removePeer(peer.key); };
  channel.onerror = () => { clearInterval(helloTimer); removePeer(peer.key); };
  channel.onmessage = (e) => {
    let data;
    try { data = JSON.parse(e.data); } catch (err) { return; }
    if (data && data.t === 'hello') {
      if (data.key) keyCache.set(data.pub, data.key);
      // Reconnect can leave a stale duplicate connection to the same identity:
      // drop any older peer that already claims this pubkey.
      for (const [k, p] of peers) {
        if (p !== peer && p.pub === data.pub) { removePeer(k); break; }
      }
      peer.pub = data.pub;
      clearInterval(helloTimer);
      onPeerChange();
      return;
    }
    handleIncoming(data, peer);
  };

  // Safety net: a channel that is already open when attached never fires onopen.
  if (channel.readyState === 'open') {
    peer.ready = true;
    sendHello();
    onPeerChange();
  }
}

function removePeer(key) {
  const p = peers.get(key);
  if (!p) return;
  peers.delete(key);
  try { p.channel && p.channel.close(); } catch (e) { /* already closed */ }
  try { p.pc && p.pc.close(); } catch (e) { /* already closed */ }
  onPeerChange();
}

// Policy order: verify -> dedup -> quarantine -> decay -> accept + forward (TTL).
async function handleIncoming(data, fromPeer) {
  if (!data || typeof data !== 'object') return;
  const author = data.author;
  if (!author) return;
  // Learn the author's public key from their own message (piggybacked announcement).
  if (typeof data.key === 'string') {
    try {
      if (await authorId(data.key) === author) keyCache.set(author, data.key);
    } catch (e) { /* malformed key — ignore */ }
  }
  const pubkey = keyCache.get(author);
  if (!pubkey) return; // no key for this author yet — can't attest, drop.
  let ok;
  try { ok = await verifyMessage(data, pubkey); } catch (e) { return; }
  if (!ok) return;
  // Derive the peer identity from any valid signed message — a fallback for when
  // the hello was dropped on one side of the connection.
  if (fromPeer && !fromPeer.pub) { fromPeer.pub = author; onPeerChange(); }

  let id;
  try { id = await messageId(data); } catch (e) { return; }
  if (store.has(id)) return;

  const now = Date.now();
  const ts = data.timestampMs;

  if (ts - now > FUTURE_WINDOW_MS) {
    store.markSeen(id);
    const stored = { ...data, id, clockSuspect: true };
    store.add(stored);
    onMessage(stored, { clockSuspect: true });
    return;
  }

  if (now - ts > DECAY_WINDOW_MS) return;

  store.markSeen(id);
  const stored = { ...data, id };
  store.add(stored);
  onMessage(stored, { clockSuspect: false });

  const ttl = (data.ttl != null) ? data.ttl : TTL_DEFAULT;
  if (ttl > 0) forward(data, fromPeer, ttl - 1);
}

function forward(data, fromPeer, ttl) {
  const text = JSON.stringify({ ...data, ttl });
  for (const p of peers.values()) {
    if (p === fromPeer) continue;
    if (p.transport === 'ble') {
      bleSend(p.key, text);
    } else if (p.ready && p.channel && p.channel.readyState === 'open') {
      try { p.channel.send(text); } catch (e) { /* peer gone */ }
    }
  }
}

// --- signaling-driven connections ---
function isPeerAlive(p) {
  const s = p && p.pc ? p.pc.connectionState : null;
  return !!p && (p.ready || s === 'connecting' || s === 'connected' || s === 'new');
}

async function offerTo(remoteId) {
  const existing = peers.get(remoteId);
  if (existing && isPeerAlive(existing)) return;
  if (existing) removePeer(remoteId); // dead peer — clean up and re-offer
  const peer = makePeer(remoteId);
  const send = (data) => routeSignal(remoteId, data);
  const ch = peer.pc.createDataChannel('chat');
  attachChannel(peer, ch);
  const offer = await peer.pc.createOffer();
  await peer.pc.setLocalDescription(offer);
  await waitIceComplete(peer.pc);
  console.log('[ac] offer ->', remoteId.slice(0, 6));
  send({ t: 'offer', sdp: peer.pc.localDescription.sdp });
  // Timeout: a stale signaling id or a throttled remote never answers. Drop the
  // stuck peer; the periodic re-sync re-offers on the next tick.
  setTimeout(() => {
    const p = peers.get(remoteId);
    if (p && !p.ready) { console.log('[ac] offer timeout', remoteId.slice(0, 6)); removePeer(remoteId); }
  }, 10000);
}

async function handleOffer(remoteId, sdp) {
  if (peers.has(remoteId)) return;
  console.log('[ac] offer <-', remoteId.slice(0, 6));
  const peer = makePeer(remoteId);
  const send = (data) => routeSignal(remoteId, data);
  peer.pc.ondatachannel = (e) => attachChannel(peer, e.channel);
  await peer.pc.setRemoteDescription({ type: 'offer', sdp });
  const answer = await peer.pc.createAnswer();
  await peer.pc.setLocalDescription(answer);
  await waitIceComplete(peer.pc);
  console.log('[ac] answer ->', remoteId.slice(0, 6));
  send({ t: 'answer', sdp: peer.pc.localDescription.sdp });
}

async function handleAnswer(remoteId, sdp) {
  const p = peers.get(remoteId);
  if (!p) return;
  console.log('[ac] answer <-', remoteId.slice(0, 6));
  await p.pc.setRemoteDescription({ type: 'answer', sdp });
}

function shouldOffer(remoteId) {
  // Deterministic, glare-free: exactly one side offers. The lexicographically
  // smaller signaling id is the initiator; the larger answers. Relay only —
  // BLE peers carry data directly and never WebRTC-offer.
  return myId && myId < remoteId;
}

function routeSignal(remoteId, data) {
  signaling.send(remoteId, data);
}

function connectSignaling(url, opts = {}) {
  if (signaling) return;
  signaling = initSignaling({
    url,
    onStatus: opts.onStatus,
    onPeerJoined: (id) => { peerTransport.set(id, 'relay'); if (shouldOffer(id)) offerTo(id); },
    onJoined: (peerIds) => {
      myId = signaling.id();
      for (const id of peerIds) {
        peerTransport.set(id, 'relay');
        if (!isPeerAlive(peers.get(id)) && shouldOffer(id)) offerTo(id);
      }
    },
    onSignal: (from, data) => {
      if (!data) return;
      if (data.t === 'offer') handleOffer(from, data.sdp);
      else if (data.t === 'answer') handleAnswer(from, data.sdp);
    },
    onPeerLeft: (id) => removePeer(id),
  });
  // Periodic re-sync: re-join the room so any peer we lost (stale offer, missed
  // event) is re-offered. This is what makes the mesh self-heal without a restart.
  resyncTimer = setInterval(() => {
    if (signaling && room) signaling.join(room);
  }, 10000);
}

function joinRoom(code) {
  room = code;
  if (signaling) signaling.join(code);
}

// --- BLE signaling (Android native bridge, noise-immune serverless) ---
function startBle(opts = {}) {
  if (bleActive) return true;
  const started = bleStart({
    onPeerFound: (id) => {
      peerTransport.set(id, 'ble');
      if (!peers.has(id)) makeBlePeer(id);
    },
    onSignal: (id, raw) => {
      // BLE is the zero-infrastructure data plane: messages arrive directly.
      let data;
      try { data = JSON.parse(raw); } catch (e) { return; }
      const peer = peers.get(id);
      if (peer) handleIncoming(data, peer);
    },
    onPeerLeft: (id) => removePeer(id),
    onStatus: (s) => opts.onStatus && opts.onStatus(s),
  });
  bleActive = started;
  return started;
}

function stopBle() {
  bleStop();
  bleActive = false;
}

// --- manual copy-paste fallback ---
async function createInvite() {
  const key = 'm' + Math.random().toString(36).slice(2);
  const peer = makePeer(key);
  const ch = peer.pc.createDataChannel('chat');
  attachChannel(peer, ch);
  pendingPeer = peer;
  const offer = await peer.pc.createOffer();
  await peer.pc.setLocalDescription(offer);
  await waitIceComplete(peer.pc);
  return encodeSdp(peer.pc.localDescription);
}

async function acceptInvite(offerB64) {
  const key = 'm' + Math.random().toString(36).slice(2);
  const peer = makePeer(key);
  peer.pc.ondatachannel = (e) => attachChannel(peer, e.channel);
  await peer.pc.setRemoteDescription(decodeSdp(offerB64, 'offer'));
  const answer = await peer.pc.createAnswer();
  await peer.pc.setLocalDescription(answer);
  await waitIceComplete(peer.pc);
  return encodeSdp(peer.pc.localDescription);
}

async function completeHandshake(answerB64) {
  if (!pendingPeer) throw new Error('no pending invite to complete');
  await pendingPeer.pc.setRemoteDescription(decodeSdp(answerB64, 'answer'));
  pendingPeer = null;
}

// --- sound pairing (serverless signaling over the speaker/mic) ---
let soundState = null;

async function startSoundPair(opts = {}) {
  if (soundState) return soundState;
  const snd = await soundInit();
  if (!snd.available) throw new Error('sound unavailable (no ggwave or mic)');

  const state = {
    token: Math.random().toString(36).slice(2),
    snd,
    stopListen: null,
    myPeer: null,
    responded: false,
    connected: false,
    onStatus: opts.onStatus || (() => {}),
    timeout: null,
    txDone: Promise.resolve(), // resolves when the in-flight broadcast finishes
  };
  soundState = state;

  // Pre-build my offer (used if I become the initiator after the backoff).
  const peer = makePeer('s' + Math.random().toString(36).slice(2));
  state.myPeer = peer;
  const ch = peer.pc.createDataChannel('chat');
  attachChannel(peer, ch);
  const offer = await peer.pc.createOffer();
  await peer.pc.setLocalDescription(offer);
  await waitIceComplete(peer.pc);
  const myOfferCompact = offerToCompact(peer.pc.localDescription.sdp);

  state.stopListen = snd.listen((text) => handleSoundText(state, text));
  state.onStatus('listening');

  // Listen-first: wait a random window. If an offer is heard we become the
  // responder (handled in handleSoundText); if the window elapses we initiate.
  // The window must be at least as long as one broadcast so a peer that started
  // first can be heard before we also transmit.
  const backoff = 6000 + Math.random() * 16000; // 6-22 s
  setTimeout(() => {
    if (soundState !== state || state.responded || state.connected) return;
    state.onStatus('broadcasting');
    broadcastWithGaps(state, state.token + '~offer~' + myOfferCompact, peer, () => state.responded || state.connected || (peer && peer.ready));
  }, backoff);

  state.timeout = setTimeout(() => {
    if (soundState === state && !state.connected) {
      state.onStatus('timeout');
      stopSoundPair();
    }
  }, 180000); // 3 min

  return state;
}

function stopSoundPair() {
  if (!soundState) return;
  if (soundState.stopListen) { try { soundState.stopListen(); } catch (e) {} }
  if (soundState.timeout) clearTimeout(soundState.timeout);
  soundState = null;
}

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

// Half-duplex: broadcast ONCE, then a long silent gap so the peer's reply can be
// heard. Never loop continuously — two phones transmitting at once jam each other
// and their own echo (echoCancellation is off), which is the "yelling back and
// forth" failure mode.
async function broadcastWithGaps(state, payload, peer, shouldStop, attempts = 3) {
  for (let i = 0; i < attempts && soundState === state && !shouldStop(); i++) {
    state.txDone = state.snd.broadcast(payload);
    await state.txDone;
    if (soundState !== state || shouldStop()) break;
    if (i < attempts - 1) await sleep(20000); // silent listening gap for the reply
  }
  if (soundState === state && peer && peer.ready) {
    state.connected = true;
    state.onStatus('connected');
    try { state.stopListen && state.stopListen(); } catch (e) {}
  }
}

function handleSoundText(state, text) {
  if (soundState !== state || state.connected) return;
  const parts = String(text).split('~');
  if (parts.length !== 3) return;
  const [tag, kind, compact] = parts;
  if (!tag || !kind || !compact || tag === state.token) return;
  if (kind === 'offer') {
    if (!state.responded) { state.responded = true; answerSound(state, compact); }
  } else if (kind === 'answer') {
    completeSound(state, compact);
  }
}

async function answerSound(state, offerCompact) {
  // I'm the responder: abandon my own offer and answer theirs.
  if (state.myPeer) { removePeer(state.myPeer.key); state.myPeer = null; }
  const peer = makePeer('s' + Math.random().toString(36).slice(2));
  peer.pc.ondatachannel = (e) => attachChannel(peer, e.channel);
  try {
    await peer.pc.setRemoteDescription({ type: 'offer', sdp: compactToOffer(offerCompact) });
  } catch (e) {
    removePeer(peer.key);
    state.responded = false;
    return;
  }
  const answer = await peer.pc.createAnswer();
  await peer.pc.setLocalDescription(answer);
  await waitIceComplete(peer.pc);
  const answerCompact = answerToCompact(peer.pc.localDescription.sdp);
  state.onStatus('answering');
  // Wait for any in-flight offer TX to finish before answering — never overlap.
  await state.txDone;
  broadcastWithGaps(state, state.token + '~answer~' + answerCompact, peer, () => state.connected || (peer && peer.ready));
}

async function completeSound(state, answerCompact) {
  if (!state.myPeer || state.connected) return;
  try {
    await state.myPeer.pc.setRemoteDescription({ type: 'answer', sdp: compactToAnswer(answerCompact) });
  } catch (e) { /* ignore duplicate/early answer */ }
}

// --- send / query ---
export function setIdentity(ident) { identity = ident; seq = 0; }

export async function send(content, parent = null, gps = null) {
  if (!identity) throw new Error('no identity');
  seq += 1;
  const msg = await buildMessage({
    author: identity.authorId,
    privateKey: identity.privateKey,
    seq,
    content,
    parent,
    gps,
  });
  // Opportunistically announce our public key so peers can attest us: piggyback
  // it on this message when it still fits the transport budget.
  const withKey = { ...msg, key: identity.publicKeyHex };
  const wireMsg = JSON.stringify(withKey).length <= MAX_MSG_BYTES ? withKey : msg;
  const id = await messageId(msg);
  const stored = { ...msg, id, ttl: TTL_DEFAULT, own: true };
  store.markSeen(id);
  store.add(stored);
  onMessage(stored, { own: true });

  const text = JSON.stringify({ ...wireMsg, ttl: TTL_DEFAULT });
  for (const p of peers.values()) {
    if (p.transport === 'ble') {
      bleSend(p.key, text);
    } else if (p.ready && p.channel && p.channel.readyState === 'open') {
      try { p.channel.send(text); } catch (e) { /* peer gone */ }
    }
  }
  return stored;
}

export function initMesh({ onMessage: cb, onPeerChange: pc } = {}) {
  if (cb) onMessage = cb;
  if (pc) onPeerChange = pc;
  return {
    connectSignaling,
    joinRoom,
    createInvite,
    acceptInvite,
    completeHandshake,
    startSoundPair,
    stopSoundPair,
    startBle,
    stopBle,
    bleAvailable,
    peers: () => peers.size,
    peerList: () => [...peers.values()].filter((p) => p.ready).map((p) => ({ key: p.key, pub: p.pub })),
    send,
  };
}
