// envelope.js — signed message format.
// The author field is a short id (hash of the public key); the full public key is
// announced separately (piggybacked on messages) and cached, so a message only
// carries the short id + a 64-byte signature — not the 65-byte key every time.
import { sign, verify, sha256Hex } from './crypto.js';

const encoder = new TextEncoder();

// Canonical, field-order-fixed serialization for signing and message ids.
// The signature and the piggybacked `key` are excluded — they are metadata.
// `gps` (optional {lat, lon}) is part of the signed form, so coords cannot be
// altered without breaking the signature; it serializes to null when absent.
export function canonicalOf(msg) {
  return encoder.encode(JSON.stringify([
    msg.author,
    msg.seq,
    msg.timestampMs,
    msg.parent ?? null,
    msg.content,
    msg.gps ? [msg.gps.lat, msg.gps.lon] : null,
  ]));
}

export async function buildMessage({ author, privateKey, seq, content, parent = null, gps = null }) {
  const msg = { author, seq, timestampMs: Date.now(), parent, content };
  if (gps) msg.gps = { lat: gps.lat, lon: gps.lon };
  const sig = await sign(privateKey, canonicalOf(msg));
  return { ...msg, sig };
}

export async function messageId(msg) {
  return await sha256Hex(canonicalOf(msg));
}

export async function verifyMessage(msg, publicKeyHex) {
  return await verify(publicKeyHex, canonicalOf(msg), msg.sig);
}
