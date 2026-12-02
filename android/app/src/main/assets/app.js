// app.js — UI wiring: identity header, feed, compose, room status, peers, panic.
import { loadIdentity, authorId, shortCode, wordCode, fullFingerprint } from './crypto.js';
import * as store from './store.js';
import { initMesh, setIdentity } from './mesh.js';
import { soundBurstInit } from './soundburst.js';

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

// --- location (Leaflet map) ---
const L = window.L;        // Leaflet global from the vendored script; undefined if it failed to load
let pendingGps = null;     // {lat, lon} to attach to the NEXT message (pending until send)
let map = null;            // Leaflet map instance (lazily created on first open)
let mapMode = 'pick';      // 'pick' (choose coords) | 'view' (show a received coords)
let pickLatLng = null;     // the point chosen in pick mode
let pickLayer = null;      // pick-mode marker
let viewLayer = null;      // view-mode marker

const mesh = initMesh({
  onMessage: () => renderFeed(),
  onPeerChange: () => renderPeers(),
});

async function renderHeader() {
  const sc = await shortCode(identity.authorId);
  const wc = await wordCode(identity.authorId);
  const fp = await fullFingerprint(identity.authorId);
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

  if (m.gps && typeof m.gps.lat === 'number' && typeof m.gps.lon === 'number') {
    const mapBtn = document.createElement('button');
    mapBtn.className = 'btn-link';
    mapBtn.textContent = '📍 map';
    mapBtn.addEventListener('click', () => openMap('view', [m.gps.lat, m.gps.lon]));
    actions.appendChild(mapBtn);
  }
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

// --- location map (Leaflet + OpenStreetMap) ---
// The coordinates themselves are part of the message and work offline; only the
// OSM tile images need network access at render time.
function fmtLatLon(lat, lon) {
  return lat.toFixed(6) + ', ' + lon.toFixed(6);
}

function renderLocChip() {
  const chip = $('#locChip');
  const text = $('#locChipText');
  if (pendingGps) {
    text.textContent = fmtLatLon(pendingGps.lat, pendingGps.lon);
    chip.style.display = 'flex';
  } else {
    chip.style.display = 'none';
    text.textContent = '';
  }
}

function clearLocation() {
  pendingGps = null;
  renderLocChip();
}

function openMap(mode, center) {
  if (!L) return; // Leaflet failed to load; nothing to show
  mapMode = mode;
  const isPick = mode === 'pick';
  $('#mapModal').hidden = false;
  $('#mapModalTitle').textContent = isPick ? 'Pick a location' : 'Location';
  $('#mapAttach').style.display = isPick ? 'inline-block' : 'none';
  $('#mapCoords').style.display = 'none';

  // Default center/zoom: world view for picking; re-center on the pending pick
  // or the received coords when given.
  let lat = 20, lon = 0, zoom = 2;
  if (center) { lat = center[0]; lon = center[1]; zoom = isPick ? 13 : 14; }
  else if (isPick && pendingGps) { lat = pendingGps.lat; lon = pendingGps.lon; zoom = 13; }

  if (!map) {
    map = L.map('map').setView([lat, lon], zoom);
    L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
      maxZoom: 19,
      attribution: '&copy; OpenStreetMap contributors',
    }).addTo(map);
    map.on('click', (e) => { if (mapMode === 'pick') setPick(e.latlng); });
  } else {
    map.setView([lat, lon], zoom);
  }

  // Clear any marker left over from a previous open.
  if (pickLayer) { map.removeLayer(pickLayer); pickLayer = null; }
  if (viewLayer) { map.removeLayer(viewLayer); viewLayer = null; }
  pickLatLng = null;

  if (!isPick && center) {
    viewLayer = L.marker([lat, lon]).addTo(map);
    $('#mapCoords').style.display = 'block';
    $('#mapCoords').textContent = fmtLatLon(lat, lon);
  }

  // The modal was display:none; let Leaflet recompute its size once visible.
  setTimeout(() => map.invalidateSize(), 0);
}

function closeMap() {
  $('#mapModal').hidden = true;
  pickLatLng = null;
  if (pickLayer && map) { map.removeLayer(pickLayer); pickLayer = null; }
  if (viewLayer && map) { map.removeLayer(viewLayer); viewLayer = null; }
}

function setPick(latlng) {
  pickLatLng = latlng;
  if (pickLayer) map.removeLayer(pickLayer);
  pickLayer = L.marker(latlng).addTo(map);
  $('#mapCoords').style.display = 'block';
  $('#mapCoords').textContent = fmtLatLon(latlng.lat, latlng.lng);
}

function handleAttach() {
  if (mapMode !== 'pick' || !pickLatLng) return;
  pendingGps = { lat: pickLatLng.lat, lon: pickLatLng.lng };
  renderLocChip();
  closeMap();
}

async function handleSend() {
  const input = $('#compose');
  const content = input.value.trim();
  if (!content) return;
  const parent = replyTo;
  const gps = pendingGps; // attach the pending location to THIS message, if any
  input.value = '';
  cancelReply();
  clearLocation();
  try {
    await mesh.send(content, parent, gps);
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

// --- sound burst (CSS chirp modem: noise-robust short messages over audio) ---
let soundBurst = null;
let burstListening = false;

async function handleSoundBurst() {
  const status = (s) => { const el = $('#burstStatus'); if (el) el.textContent = s; };
  if (!soundBurst) {
    soundBurst = await soundBurstInit();
    if (!soundBurst.available) { alert('Sound burst unavailable (no mic)'); soundBurst = null; return; }
  }
  if (!burstListening) {
    burstListening = true;
    soundBurst.listen(handleBurstReceived);
    status('listening');
  }
  const content = $('#compose').value.trim() || '📡';
  const gps = pendingGps ? [pendingGps.lat, pendingGps.lon] : null;
  const burst = JSON.stringify({ a: identity.authorId, m: content, g: gps });
  status('bursting…');
  await soundBurst.broadcast(burst);
  status('listening');
}

async function handleBurstReceived(text) {
  let b;
  try { b = JSON.parse(text); } catch (e) { return; }
  if (!b || typeof b.m !== 'string' || !b.a) return;
  const c = await authorCode(b.a);
  const feed = $('#feed');
  const row = document.createElement('article');
  row.className = 'msg';
  const head = document.createElement('div');
  head.className = 'msg-head';
  const w = document.createElement('span');
  w.className = 'msg-author';
  w.textContent = c.word;
  const s = document.createElement('span');
  s.className = 'msg-short';
  s.textContent = '#' + c.short;
  head.append(w, s);
  const body = document.createElement('div');
  body.className = 'msg-body';
  body.textContent = b.m;
  row.append(head, body);
  if (b.g && Array.isArray(b.g) && b.g.length === 2) {
    const g = document.createElement('div');
    g.className = 'msg-parent';
    g.textContent = '📍 ' + Number(b.g[0]).toFixed(5) + ', ' + Number(b.g[1]).toFixed(5);
    row.append(g);
  }
  feed.appendChild(row);
  feed.scrollTop = feed.scrollHeight;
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
  $('#locBtn').addEventListener('click', () => openMap('pick', null));
  $('#locClear').addEventListener('click', clearLocation);
  $('#mapClose').addEventListener('click', closeMap);
  $('#mapAttach').addEventListener('click', handleAttach);
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !$('#mapModal').hidden) closeMap();
  });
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
  $('#burstBtn').addEventListener('click', handleSoundBurst);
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
