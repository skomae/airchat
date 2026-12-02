// envelope.js — compact unsigned message format.
// No signatures: identity is a short random author id (a claim, not a proof).
// Dedup and ordering come from the message-id hash of a canonical serialization.
import { sha256Hex } from './crypto.js';

const encoder = new TextEncoder();

export async function buildMessage({ author, seq, content, parent = null }) {
  return { author, seq, timestampMs: Date.now(), parent, content };
}

export async function messageId(msg) {
  // Canonical, field-order-fixed serialization for a stable dedup hash.
  const canonical = JSON.stringify([msg.author, msg.seq, msg.timestampMs, msg.parent ?? null, msg.content]);
  return await sha256Hex(encoder.encode(canonical));
}

export async function verifyMessage(msg) {
  // Structural check only — an unsigned message needs an author and text.
  return typeof msg === 'object' && msg !== null
    && typeof msg.author === 'string' && msg.author.length > 0
    && typeof msg.content === 'string';
}
