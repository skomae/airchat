// ble.js — BLE signaling transport (Android WebView native bridge).
//
// In the Android shell, MainActivity registers `window.BleSignal` (a
// @JavascriptInterface). In a plain browser this global is absent, so every
// function here is a safe no-op and bleAvailable() returns false.
//
// The native module emits three events by calling these globals (it builds the
// JS expressions itself and runs them via evaluateJavascript):
//   window._bleOnPeerFound('TOKEN')
//   window._bleOnData('TOKEN', 'DATA')
//   window._bleOnStatus('STATUS')

let started = false;
let myToken = null;

export function bleAvailable() {
  return typeof window !== 'undefined' && typeof window.BleSignal !== 'undefined';
}

export function bleStart({ onPeerFound, onPeerLeft, onSignal, onStatus } = {}) {
  if (!bleAvailable()) return false;
  if (started) return true;
  started = true;

  window._bleOnPeerFound = (token) => { if (onPeerFound) onPeerFound(String(token)); };
  window._bleOnPeerLeft = (token) => { if (onPeerLeft) onPeerLeft(String(token)); };
  window._bleOnData = (token, data) => { if (onSignal) onSignal(String(token), String(data)); };
  window._bleOnStatus = (status) => { if (onStatus) onStatus(String(status)); };

  try {
    window.BleSignal.start();
    myToken = String(window.BleSignal.myId());
  } catch (e) {
    started = false;
    return false;
  }
  return true;
}

export function bleSend(deviceId, data) {
  if (!bleAvailable() || !started) return;
  try { window.BleSignal.send(String(deviceId), String(data)); } catch (e) { /* ignore */ }
}

export function bleStop() {
  if (!bleAvailable() || !started) return;
  started = false;
  try { window.BleSignal.stop(); } catch (e) { /* ignore */ }
}

export function bleMyId() { return myToken; }
