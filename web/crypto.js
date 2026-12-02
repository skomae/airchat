// crypto.js — identity codes + hashing. No signing: identity is a claim, not a
// proof. For crowd comms we care that a poster is recognizable (same short id
// over time), not cryptographically authenticated — spoofing is just copying a
// code, and the attack surface is small for a short-range local mesh.
import { WORDS } from './words.js';

export function hexToBytes(hex) {
  if (typeof hex !== 'string') throw new Error('hexToBytes: expected string');
  const s = hex.replace(/[^0-9a-fA-F]/g, '');
  if (s.length % 2 !== 0) throw new Error('hexToBytes: odd length');
  const out = new Uint8Array(s.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(s.substr(i * 2, 2), 16);
  return out;
}

export function bytesToHex(bytes) {
  const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let s = '';
  for (let i = 0; i < u8.length; i++) s += u8[i].toString(16).padStart(2, '0');
  return s;
}

async function sha256Bytes(bytes) {
  const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  return new Uint8Array(await crypto.subtle.digest('SHA-256', u8));
}

export async function sha256Hex(bytes) {
  return bytesToHex(await sha256Bytes(bytes));
}

export function generateAuthorId() {
  const bytes = new Uint8Array(8);
  crypto.getRandomValues(bytes);
  return bytesToHex(bytes); // 16 hex chars = 64 bits, collision-free for any crowd
}

export function loadAuthorId() {
  try {
    const stored = localStorage.getItem('ac_author');
    if (stored && /^[0-9a-f]{16}$/i.test(stored)) return { authorId: stored };
  } catch (e) { /* absent/corrupt or storage unavailable */ }
  const authorId = generateAuthorId();
  try { localStorage.setItem('ac_author', authorId); } catch (e) { /* storage unavailable; usable in-memory */ }
  return { authorId };
}

export async function shortCode(authorHex) {
  const d = await sha256Bytes(hexToBytes(authorHex));
  const u32 = ((d[0] << 24) | (d[1] << 16) | (d[2] << 8) | d[3]) >>> 0;
  return String(u32 % 10000000).padStart(7, '0');
}

export async function wordCode(authorHex) {
  const d = await sha256Bytes(hexToBytes(authorHex));
  let bits = 0;
  for (let i = 0; i < 5; i++) bits = bits * 256 + d[i]; // 40 bits
  bits = Math.floor(bits / 128); // top 33 bits
  const i0 = (bits >>> 22) & 0x7ff;
  const i1 = (bits >>> 11) & 0x7ff;
  const i2 = bits & 0x7ff;
  return `${WORDS[i0]}-${WORDS[i1]}-${WORDS[i2]}`;
}

export async function fullFingerprint(authorHex) {
  return await sha256Hex(hexToBytes(authorHex));
}
