// store.js — in-memory message store (ephemeral; history is never persisted).
const messages = [];
const seen = new Set();

export function add(msg) {
  messages.push(msg);
}

export function all() {
  return messages.slice();
}

export function has(id) {
  return seen.has(id);
}

export function markSeen(id) {
  seen.add(id);
}

export function clear() {
  messages.length = 0;
  seen.clear();
}

export function panic() {
  clear();
  try { localStorage.removeItem('ac_identity'); } catch (e) {}
  try { location.reload(); } catch (e) {}
}
