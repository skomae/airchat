// signaling.js — room-based WebSocket signaling client (SDP relay).
// Connects lazily on first join/send; queues messages until the socket opens.
export function initSignaling({ url, onPeerJoined, onSignal, onPeerLeft, onStatus }) {
  let ws = null;
  let selfId = null;
  const pending = [];

  function ensureConnected() {
    if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) return;
    ws = new WebSocket(url);
    ws.onopen = () => {
      for (const m of pending) ws.send(JSON.stringify(m));
      pending.length = 0;
      if (onStatus) onStatus('connected');
    };
    ws.onmessage = (e) => {
      let m;
      try { m = JSON.parse(e.data); } catch (err) { return; }
      if (m.t === 'joined') { selfId = m.id; if (onStatus) onStatus('joined'); }
      else if (m.t === 'peer-joined') { if (onPeerJoined) onPeerJoined(m.id); }
      else if (m.t === 'peer-left') { if (onPeerLeft) onPeerLeft(m.id); }
      else if (m.t === 'signal') { if (onSignal) onSignal(m.from, m.data); }
    };
    ws.onclose = () => { if (onStatus) onStatus('disconnected'); };
    ws.onerror = () => { if (onStatus) onStatus('error'); };
  }

  function send(to, data) {
    ensureConnected();
    const m = { t: 'signal', to, data };
    if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(m));
    else pending.push(m);
  }

  function join(code) {
    ensureConnected();
    const m = { t: 'join', room: code };
    if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(m));
    else pending.push(m);
  }

  return { join, send, id: () => selfId };
}
