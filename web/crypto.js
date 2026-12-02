// crypto.js — identity, signing, verification, identity codes.
// Browser-standard WebCrypto (crypto.subtle) only. No Node/bundler deps.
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

function b64urlToBytes(b64url) {
  const b64 = b64url.replace(/-/g, '+').replace(/_/g, '/');
  const padded = b64 + '='.repeat((4 - (b64.length % 4)) % 4);
  const bin = atob(padded);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function jwkToPublicKeyHex(jwk) {
  // Reconstruct the uncompressed public point from the JWK x/y coordinates.
  const x = b64urlToBytes(jwk.x);
  const y = b64urlToBytes(jwk.y);
  const raw = new Uint8Array(65);
  raw[0] = 0x04;
  raw.set(x, 1);
  raw.set(y, 33);
  return bytesToHex(raw);
}

export async function generateIdentity() {
  const keyPair = await crypto.subtle.generateKey(
    { name: 'ECDSA', namedCurve: 'P-256' },
    true,
    ['sign', 'verify']
  );
  const raw = new Uint8Array(await crypto.subtle.exportKey('raw', keyPair.publicKey));
  const publicKeyHex = bytesToHex(raw);
  const privateKeyJwk = await crypto.subtle.exportKey('jwk', keyPair.privateKey);
  return { publicKeyHex, privateKeyJwk, privateKey: keyPair.privateKey };
}

export async function loadIdentity() {
  try {
    const stored = localStorage.getItem('ac_identity');
    if (stored) {
      const jwk = JSON.parse(stored);
      const privateKey = await crypto.subtle.importKey(
        'jwk', jwk,
        { name: 'ECDSA', namedCurve: 'P-256' },
        true,
        ['sign']
      );
      const publicKeyHex = jwkToPublicKeyHex(jwk);
      return { publicKeyHex, privateKeyJwk: jwk, privateKey };
    }
  } catch (e) {
    // corrupted or absent — regenerate below
  }
  const ident = await generateIdentity();
  try {
    localStorage.setItem('ac_identity', JSON.stringify(ident.privateKeyJwk));
  } catch (e) {
    // storage unavailable; identity is still usable in-memory
  }
  return ident;
}

export async function sign(privateKey, bytes) {
  const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  const sig = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, privateKey, u8);
  return bytesToHex(new Uint8Array(sig)); // raw r||s (IEEE P1363), 64 bytes -> 128 hex chars
}

export async function verify(publicKeyHex, bytes, sigHex) {
  const raw = hexToBytes(publicKeyHex);
  const publicKey = await crypto.subtle.importKey(
    'raw', raw,
    { name: 'ECDSA', namedCurve: 'P-256' },
    false,
    ['verify']
  );
  const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  const sig = hexToBytes(sigHex);
  return await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, publicKey, sig, u8);
}

// The short id carried in every message: first 8 bytes of the pubkey hash.
export async function authorId(publicKeyHex) {
  return (await sha256Hex(hexToBytes(publicKeyHex))).slice(0, 16);
}

export async function shortCode(publicKeyHex) {
  const d = await sha256Bytes(hexToBytes(publicKeyHex));
  const u32 = ((d[0] << 24) | (d[1] << 16) | (d[2] << 8) | d[3]) >>> 0;
  return String(u32 % 10000000).padStart(7, '0');
}

export async function wordCode(publicKeyHex) {
  const d = await sha256Bytes(hexToBytes(publicKeyHex));
  let bits = 0;
  for (let i = 0; i < 5; i++) bits = bits * 256 + d[i]; // 40 bits
  bits = Math.floor(bits / 128); // top 33 bits of the first 40 bits
  const i0 = (bits >>> 22) & 0x7ff;
  const i1 = (bits >>> 11) & 0x7ff;
  const i2 = bits & 0x7ff;
  return `${WORDS[i0]}-${WORDS[i1]}-${WORDS[i2]}`;
}

export async function fullFingerprint(publicKeyHex) {
  return await sha256Hex(hexToBytes(publicKeyHex));
}
