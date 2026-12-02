// signaling.js — room-based WebSocket signaling client (SDP relay) with auto-reconnect.
// Remembers the last room and re-joins on reconnect, so a backgrounded/killed socket
// recovers without user action.
export function initSignaling({ url, onPeerJoined, onJoined, onSignal, onPeerLeft, onStatus }) {
  let ws = null;
  let selfId = null;
  let room = null;
  let reconnectTimer = null;

  function connect() {
    if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) return;
    try { ws = new WebSocket(url); } catch (e) { scheduleReconnect(); return; }
    ws.onopen = () => {
      if (onStatus) onStatus('connected');
      if (room) {
        try { ws.send(JSON.stringify({ t: 'join', room })); } catch (e) { /* ignore */ }
      }
    };
    ws.onmessage = (e) => {
      let m;
      try { m = JSON.parse(e.data); } catch (err) { return; }
      if (m.t === 'joined') { selfId = m.id; if (onStatus) onStatus('joined'); if (onJoined) onJoined(m.peers || []); }
      else if (m.t === 'peer-joined') { if (onPeerJoined) onPeerJoined(m.id); }
      else if (m.t === 'peer-left') { if (onPeerLeft) onPeerLeft(m.id); }
      else if (m.t === 'signal') { if (onSignal) onSignal(m.from, m.data); }
    };
    ws.onclose = () => { if (onStatus) onStatus('disconnected'); scheduleReconnect(); };
    ws.onerror = () => { /* onclose follows */ };
  }

  function scheduleReconnect() {
    if (reconnectTimer) return;
    reconnectTimer = setTimeout(() => { reconnectTimer = null; connect(); }, 2500);
  }

  function send(to, data) {
    if (ws && ws.readyState === WebSocket.OPEN) {
      try { ws.send(JSON.stringify({ t: 'signal', to, data })); } catch (e) { /* drop */ }
    }
  }

  function join(code) {
    room = code;
    if (ws && ws.readyState === WebSocket.OPEN) {
      try { ws.send(JSON.stringify({ t: 'join', room: code })); } catch (e) { /* ignore */ }
    } else {
      connect();
    }
  }

  connect();
  return { join, send, id: () => selfId };
}
