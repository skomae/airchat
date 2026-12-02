// envelope.js — deterministic canonical byte encoding for signing and message IDs.
import { sign, verify, sha256Hex, hexToBytes } from './crypto.js';

const encoder = new TextEncoder();

// Fixed field order: version | author(65) | seq(4) | timestampMs(8) | parent(32) | content.
export function encodeCanonical({ author, seq, timestampMs, parent, content }) {
  const authorBytes = hexToBytes(author);
  if (authorBytes.length !== 65) throw new Error('author must be 65 bytes');
  const parentBytes = parent ? hexToBytes(parent) : new Uint8Array(32);
  if (parentBytes.length !== 32) throw new Error('parent must be 32 bytes');
  const contentBytes = encoder.encode(content);
  if (contentBytes.length > 0xffff) throw new Error('content too long');

  const ts = BigInt(Math.floor(timestampMs));
  const hi = Number((ts >> 32n) & 0xffffffffn);
  const lo = Number(ts & 0xffffffffn);

  const out = new Uint8Array(1 + 65 + 4 + 8 + 32 + 2 + contentBytes.length);
  let o = 0;
  out[o++] = 0x01;                     // version
  out.set(authorBytes, o); o += 65;    // author public key (raw 65 bytes)
  out[o++] = (seq >>> 24) & 0xff;      // seq, 4 bytes big-endian
  out[o++] = (seq >>> 16) & 0xff;
  out[o++] = (seq >>> 8) & 0xff;
  out[o++] = seq & 0xff;
  out[o++] = (hi >>> 24) & 0xff;       // timestampMs, 8 bytes big-endian (hi32 then lo32)
  out[o++] = (hi >>> 16) & 0xff;
  out[o++] = (hi >>> 8) & 0xff;
  out[o++] = hi & 0xff;
  out[o++] = (lo >>> 24) & 0xff;
  out[o++] = (lo >>> 16) & 0xff;
  out[o++] = (lo >>> 8) & 0xff;
  out[o++] = lo & 0xff;
  out.set(parentBytes, o); o += 32;    // parent sha256 (or 32 zero bytes)
  out[o++] = (contentBytes.length >>> 8) & 0xff; // content length, 2 bytes big-endian
  out[o++] = contentBytes.length & 0xff;
  out.set(contentBytes, o); o += contentBytes.length;
  return out;
}

export async function buildMessage({ publicKeyHex, privateKey, seq, content, parent = null }) {
  const timestampMs = Date.now();
  const msg = { author: publicKeyHex, seq, timestampMs, parent, content };
  const canonical = encodeCanonical(msg);
  const sig = await sign(privateKey, canonical);
  return { ...msg, sig };
}

export async function messageId(msg) {
  return await sha256Hex(encodeCanonical(msg));
}

export async function verifyMessage(msg) {
  return await verify(msg.author, encodeCanonical(msg), msg.sig);
}
