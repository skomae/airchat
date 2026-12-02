// app.js — UI wiring: identity header, feed, compose, room status, peers, panic.
import { loadIdentity, authorId, shortCode, wordCode, fullFingerprint } from './crypto.js';
import * as store from './store.js';
import { initMesh, setIdentity } from './mesh.js';

const SIGNAL_URL = 'wss://signal.fr1.x0t.cc';
const ROOM = 'airchat';
const PEERS_KEY = 'ac_peers';

const $ = (sel) => document.querySelector(sel);

const codeCache = new Map();
async function authorCode(author) {
  if (!codeCache.has(author)) {
    codeCache.set(author, { short: await shortCode(author), word: await wordCode(author) });
  }
  return codeCache.get(author);
}

function truncateFp(fp) {
  return fp.slice(0, 8) + '…' + fp.slice(-8);
}

let identity = null;
let replyTo = null;

const mesh = initMesh({
  onMessage: () => renderFeed(),
  onPeerChange: () => renderPeers(),
});

async function renderHeader() {
  const sc = await shortCode(identity.publicKeyHex);
  const wc = await wordCode(identity.publicKeyHex);
  const fp = await fullFingerprint(identity.publicKeyHex);
  $('#shortCode').textContent = sc;
  $('#wordCode').textContent = wc;
  const fpEl = $('#fingerprint');
  fpEl.textContent = truncateFp(fp);
  fpEl.dataset.full = fp;
}

async function renderFeed() {
  const msgs = store.all();
  const feed = $('#feed');
  const rows = [];
  for (const m of msgs) {
    rows.push({ m, c: await authorCode(m.author) });
  }
  feed.textContent = '';
  const frag = document.createDocumentFragment();
  for (const { m, c } of rows) frag.appendChild(buildRow(m, c));
  feed.appendChild(frag);
  feed.scrollTop = feed.scrollHeight;
}

function fmtTime(ts) {
  const d = new Date(ts);
  return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

function buildRow(m, c) {
  const el = document.createElement('article');
  el.className = 'msg' + (m.parent ? ' msg-reply' : '') + (m.own ? ' msg-own' : '');
  if (m.clockSuspect) el.classList.add('msg-suspect');

  const head = document.createElement('div');
  head.className = 'msg-head';

  const word = document.createElement('span');
  word.className = 'msg-author';
  word.textContent = c.word;
  const short = document.createElement('span');
  short.className = 'msg-short';
  short.textContent = '#' + c.short;
  const time = document.createElement('span');
  time.className = 'msg-time';
  time.textContent = fmtTime(m.timestampMs);
  head.append(word, short, time);
  el.appendChild(head);

  if (m.clockSuspect) {
    const badge = document.createElement('span');
    badge.className = 'badge';
    badge.textContent = 'clock-suspect';
    el.appendChild(badge);
  }

  if (m.parent) {
    const pl = document.createElement('div');
    pl.className = 'msg-parent';
    pl.textContent = '↩ in reply to ' + m.parent.slice(0, 10) + '…';
    el.appendChild(pl);
  }

  const body = document.createElement('div');
  body.className = 'msg-body';
  body.textContent = m.content;
  el.appendChild(body);

  const actions = document.createElement('div');
  actions.className = 'msg-actions';
  const replyBtn = document.createElement('button');
  replyBtn.className = 'btn-link';
  replyBtn.textContent = 'reply';
  replyBtn.addEventListener('click', () => setReply(m));
  actions.appendChild(replyBtn);
  el.appendChild(actions);

  return el;
}

function setReply(m) {
  replyTo = m.id;
  renderReplyChip();
}

function cancelReply() {
  replyTo = null;
  renderReplyChip();
}

function renderReplyChip() {
  const chip = $('#replyChip');
  const text = $('#replyChipText');
  if (replyTo) {
    text.textContent = 'replying to ' + replyTo.slice(0, 10) + '…';
    chip.style.display = 'flex';
  } else {
    chip.style.display = 'none';
    text.textContent = '';
  }
}

async function handleSend() {
  const input = $('#compose');
  const content = input.value.trim();
  if (!content) return;
  const parent = replyTo;
  input.value = '';
  cancelReply();
  try {
    await mesh.send(content, parent);
  } catch (e) {
    console.error('send failed', e);
  }
}

async function copyText(text, btn) {
  try {
    await navigator.clipboard.writeText(text);
  } catch (e) {
    try {
      const ta = document.createElement('textarea');
      ta.value = text;
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      ta.remove();
    } catch (e2) { alert('Copy failed'); return; }
  }
  const old = btn.textContent;
  btn.textContent = 'copied';
  setTimeout(() => { btn.textContent = old; }, 1200);
}

// --- room / signaling status ---
function updateStatus(state) {
  const el = $('#roomStatus');
  const map = {
    connected: 'connected',
    joined: 'connected',
    disconnected: 'reconnecting…',
    error: 'reconnecting…',
  };
  el.textContent = map[state] || state;
}

function connect() {
  mesh.connectSignaling(SIGNAL_URL, { onStatus: updateStatus });
  mesh.joinRoom(ROOM);
  // BLE signaling (Android WebView native bridge; safe no-op in a browser).
  if (mesh.bleAvailable()) {
    mesh.startBle({ onStatus: (s) => console.log('[ble]', s) });
  }
}

// --- wake lock (keep the node alive while visible) ---
let wakeLock = null;
async function requestWakeLock() {
  try {
    if ('wakeLock' in navigator) wakeLock = await navigator.wakeLock.request('screen');
  } catch (e) { /* not available (file:// WebView, etc.) */ }
}
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') requestWakeLock();
});

// --- peers ---
function knownPeers() {
  try { return new Set(JSON.parse(localStorage.getItem(PEERS_KEY) || '[]')); } catch (e) { return new Set(); }
}
function saveKnownPeers(set) {
  try { localStorage.setItem(PEERS_KEY, JSON.stringify([...set])); } catch (e) { /* ignore */ }
}

let peersRenderToken = 0;
async function renderPeers() {
  const token = ++peersRenderToken;
  const list = mesh.peerList();
  $('#peerCount').textContent = list.length + ' connected';
  const known = knownPeers();
  const el = $('#peerList');
  el.textContent = '';
  const frag = document.createDocumentFragment();
  for (const p of list) {
    if (token !== peersRenderToken) return; // a newer render superseded this one
    const row = document.createElement('div');
    row.className = 'peer-row';
    if (p.pub) {
      const c = await authorCode(p.pub);
      if (token !== peersRenderToken) return;
      const tag = known.has(p.pub) ? 'known' : 'new';
      if (!known.has(p.pub)) { known.add(p.pub); saveKnownPeers(known); }
      const w = document.createElement('span');
      w.className = 'peer-word';
      w.textContent = c.word;
      const s = document.createElement('span');
      s.className = 'peer-short';
      s.textContent = '#' + c.short;
      const t = document.createElement('span');
      t.className = 'peer-tag';
      t.textContent = tag;
      row.append(w, s, t);
    } else {
      row.textContent = 'connecting…';
    }
    frag.appendChild(row);
  }
  if (token !== peersRenderToken) return;
  el.appendChild(frag);
}

// --- manual fallback ---
async function handleCreateInvite() {
  try {
    const b64 = await mesh.createInvite();
    const ta = $('#inviteOut');
    ta.value = b64;
    ta.style.display = 'block';
    $('#copyInviteBtn').style.display = 'inline-block';
  } catch (e) { alert('Failed: ' + e.message); }
}

async function handleAcceptInvite() {
  const offerB64 = $('#inviteIn').value.trim();
  if (!offerB64) { alert('Paste an invite first'); return; }
  try {
    const answerB64 = await mesh.acceptInvite(offerB64);
    const ta = $('#answerOut');
    ta.value = answerB64;
    ta.style.display = 'block';
    $('#copyAnswerBtn').style.display = 'inline-block';
  } catch (e) { alert('Failed: ' + e.message); }
}

async function handleCompleteHandshake() {
  const answerB64 = $('#answerIn').value.trim();
  if (!answerB64) { alert('Paste the answer first'); return; }
  try {
    await mesh.completeHandshake(answerB64);
    $('#answerIn').value = '';
    alert('Handshake complete');
  } catch (e) { alert('Failed: ' + e.message); }
}

async function handleSoundPair() {
  $('#soundPairBtn').disabled = true;
  $('#soundStopBtn').style.display = 'inline-block';
  const status = (s) => {
    $('#soundStatus').textContent = s;
    if (s === 'connected' || s === 'timeout') {
      $('#soundPairBtn').disabled = false;
      $('#soundStopBtn').style.display = 'none';
    }
  };
  try {
    await mesh.startSoundPair({ onStatus: status });
  } catch (e) {
    alert('Sound pairing failed: ' + e.message);
    $('#soundPairBtn').disabled = false;
    $('#soundStopBtn').style.display = 'none';
    $('#soundStatus').textContent = '';
  }
}

function handleSoundStop() {
  mesh.stopSoundPair();
  $('#soundPairBtn').disabled = false;
  $('#soundStopBtn').style.display = 'none';
  $('#soundStatus').textContent = '';
}

function handlePanic() {
  if (!confirm('Erase your identity and all messages? This cannot be undone.')) return;
  store.panic();
}

function wireEvents() {
  $('#sendBtn').addEventListener('click', handleSend);
  $('#compose').addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); handleSend(); }
  });
  $('#replyCancel').addEventListener('click', cancelReply);
  $('#fingerprintCopy').addEventListener('click', () => {
    copyText($('#fingerprint').dataset.full, $('#fingerprintCopy'));
  });
  $('#createInviteBtn').addEventListener('click', handleCreateInvite);
  $('#copyInviteBtn').addEventListener('click', () => copyText($('#inviteOut').value, $('#copyInviteBtn')));
  $('#acceptInviteBtn').addEventListener('click', handleAcceptInvite);
  $('#copyAnswerBtn').addEventListener('click', () => copyText($('#answerOut').value, $('#copyAnswerBtn')));
  $('#completeBtn').addEventListener('click', handleCompleteHandshake);
  $('#panicBtn').addEventListener('click', handlePanic);
  $('#soundPairBtn').addEventListener('click', handleSoundPair);
  $('#soundStopBtn').addEventListener('click', handleSoundStop);
}

async function init() {
  if ('serviceWorker' in navigator) {
    try { navigator.serviceWorker.register('./sw.js').catch(() => {}); } catch (e) { /* ignore */ }
  }
  identity = await loadIdentity();
  identity.authorId = await authorId(identity.publicKeyHex);
  setIdentity(identity);
  wireEvents();
  await renderHeader();
  await renderFeed();
  connect();
  requestWakeLock();
  $('#compose').focus();
}

init();
