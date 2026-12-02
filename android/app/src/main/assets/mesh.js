// mesh.js — WebRTC DataChannel peer-to-peer mesh (LAN, host candidates only).
import { buildMessage, messageId, verifyMessage } from './envelope.js';
import * as store from './store.js';

const TTL_DEFAULT = 8;
const FUTURE_WINDOW_MS = 3600_000;   // 1 hour
const DECAY_WINDOW_MS = 86_400_000;  // 24 hours

const peers = new Map();   // id -> { pc, channel, ready }
let pendingPeer = null;    // initiator peer awaiting a remote answer
let onMessage = () => {};
let identity = null;
let seq = 0;

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function b64encode(str) {
  const bytes = encoder.encode(str);
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
}

function b64decode(b64) {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return decoder.decode(bytes);
}

function encodeSdp(desc) {
  return b64encode(JSON.stringify({ type: desc.type, sdp: desc.sdp }));
}

function decodeSdp(b64, defaultType) {
  let s;
  try { s = b64decode(b64); } catch (e) { throw new Error('invalid base64 SDP'); }
  try {
    const obj = JSON.parse(s);
    if (obj && typeof obj.sdp === 'string') return { type: obj.type || defaultType, sdp: obj.sdp };
  } catch (e) { /* fall through to raw SDP */ }
  return { type: defaultType, sdp: s };
}

function waitIceComplete(pc) {
  return new Promise((resolve) => {
    if (pc.iceGatheringState === 'complete') return resolve();
    const timer = setTimeout(done, 5000);
    function onChange() { if (pc.iceGatheringState === 'complete') done(); }
    function done() {
      clearTimeout(timer);
      pc.removeEventListener('icegatheringstatechange', onChange);
      resolve();
    }
    pc.addEventListener('icegatheringstatechange', onChange);
  });
}

function newId() {
  try {
    if (typeof crypto.randomUUID === 'function') return crypto.randomUUID();
  } catch (e) { /* non-secure context */ }
  return Math.random().toString(36).slice(2) + Date.now().toString(36);
}

function attachChannel(peer, channel) {
  peer.channel = channel;
  channel.onopen = () => { peer.ready = true; };
  channel.onclose = () => { removePeer(peer); };
  channel.onerror = () => { removePeer(peer); };
  channel.onmessage = (e) => {
    let data;
    try { data = JSON.parse(e.data); } catch (err) { return; }
    handleIncoming(data, peer);
  };
}

function removePeer(peer) {
  for (const [id, p] of peers) {
    if (p === peer) { peers.delete(id); break; }
  }
  if (pendingPeer === peer) pendingPeer = null;
  try { peer.channel && peer.channel.close(); } catch (e) {}
  try { peer.pc && peer.pc.close(); } catch (e) {}
}

async function handleIncoming(data, fromPeer) {
  if (!data || typeof data !== 'object') return;

  let ok;
  try { ok = await verifyMessage(data); } catch (e) { return; }
  if (!ok) return; // invalid signature — ignore

  let id;
  try { id = await messageId(data); } catch (e) { return; }
  if (store.has(id)) return; // dedup

  const now = Date.now();
  const ts = data.timestampMs;

  // 2. quarantine: future > 1h -> store+display flagged, do NOT forward
  if (ts - now > FUTURE_WINDOW_MS) {
    store.markSeen(id);
    const stored = { ...data, id, clockSuspect: true };
    store.add(stored);
    onMessage(stored, { clockSuspect: true });
    return;
  }

  // 3. decay: older than 24h -> drop entirely
  if (now - ts > DECAY_WINDOW_MS) return;

  // 4. accept: mark seen, store, display, forward (decrement TTL)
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
    if (p.ready && p.channel && p.channel.readyState === 'open') {
      try { p.channel.send(text); } catch (e) { /* peer gone */ }
    }
  }
}

export function setIdentity(ident) {
  identity = ident;
  seq = 0;
}

export async function send(content, parent = null) {
  if (!identity) throw new Error('no identity');
  seq += 1;
  const msg = await buildMessage({
    publicKeyHex: identity.publicKeyHex,
    privateKey: identity.privateKey,
    seq,
    content,
    parent,
  });
  const id = await messageId(msg);
  const stored = { ...msg, id, ttl: TTL_DEFAULT, own: true };
  store.markSeen(id);
  store.add(stored);
  onMessage(stored, { own: true });

  const text = JSON.stringify({ ...msg, ttl: TTL_DEFAULT });
  for (const p of peers.values()) {
    if (p.ready && p.channel && p.channel.readyState === 'open') {
      try { p.channel.send(text); } catch (e) { /* peer gone */ }
    }
  }
  return stored;
}

async function createInvite() {
  const pc = new RTCPeerConnection({ iceServers: [] });
  const channel = pc.createDataChannel('chat');
  const peer = { pc, channel: null, ready: false };
  attachChannel(peer, channel);
  peers.set(newId(), peer);
  pendingPeer = peer;

  const offer = await pc.createOffer();
  await pc.setLocalDescription(offer);
  await waitIceComplete(pc);
  return encodeSdp(pc.localDescription);
}

async function acceptInvite(offerB64) {
  const offer = decodeSdp(offerB64, 'offer');
  const pc = new RTCPeerConnection({ iceServers: [] });
  const peer = { pc, channel: null, ready: false };
  pc.addEventListener('datachannel', (e) => attachChannel(peer, e.channel));
  peers.set(newId(), peer);

  await pc.setRemoteDescription(offer);
  const answer = await pc.createAnswer();
  await pc.setLocalDescription(answer);
  await waitIceComplete(pc);
  return encodeSdp(pc.localDescription);
}

async function completeHandshake(answerB64) {
  const answer = decodeSdp(answerB64, 'answer');
  if (!pendingPeer) throw new Error('no pending invite to complete');
  await pendingPeer.pc.setRemoteDescription(answer);
  pendingPeer = null;
}

function peersCount() { return peers.size; }

export function initMesh({ onMessage: cb } = {}) {
  if (cb) onMessage = cb;
  return {
    createInvite,
    acceptInvite,
    completeHandshake,
    peers: peersCount,
    send,
  };
}
