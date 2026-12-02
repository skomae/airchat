// offer-codec.js
//
// Convert a WebRTC data-channel-only SDP to/from a minimal string for transport
// over a very low-bandwidth channel (data-over-sound). A full datachannel SDP is
// ~600-900 bytes; only ~135 bytes of it are actually required. Everything else
// (session boilerplate, the m-line, a=mid, BUNDLE, foundation/priority on the
// host candidate) is reconstructable on the receiving side.
//
// Compact format — a '|'-delimited ASCII string, NO base64 (ggwave sends bytes
// directly, so base64 would add 33% for nothing):
//
//   {t}|{iceUfrag}|{icePwd}|{fingerprintHex}|{candAddr}|{candPort}|{sctpPort}
//
//   t            'o' (offer) | 'a' (answer)
//   iceUfrag     value after 'a=ice-ufrag:'
//   icePwd       value after 'a=ice-pwd:'
//   fingerprintHex  sha-256 fingerprint, colons stripped (64 hex chars)
//   candAddr     first UDP host candidate address (mDNS .local name or raw IP)
//   candPort     that candidate's port
//   sctpPort     value after 'a=sctp-port:' (default '5000')
//
// '|' never appears in any field (ufrag/pwd are base64url-ish, fingerprint is
// hex, hostname is a-z0-9-.), so it is a safe delimiter.

const DL = '|';

function stripFingerprint(fpr) {
  return String(fpr).replace(/[^0-9a-fA-F]/g, '');
}

function colonizeFingerprint(hex) {
  const clean = String(hex).replace(/[^0-9a-fA-F]/g, '').toUpperCase();
  let out = '';
  for (let i = 0; i < clean.length; i += 2) {
    if (i > 0) out += ':';
    out += clean.slice(i, i + 2);
  }
  return out;
}

// Extract { address, port } from the first UDP host candidate.
function extractCandidate(sdp) {
  for (const line of String(sdp).split(/\r?\n/)) {
    if (!line.startsWith('a=candidate:')) continue;
    const parts = line.slice('a=candidate:'.length).split(' ');
    // [foundation, component, protocol, priority, address, port, typ, ...]
    const protocol = parts[2];
    const address = parts[4];
    const port = parts[5];
    if (protocol === 'udp' && address && port) return { address, port };
  }
  return null;
}

function parseSdp(sdp, type) {
  const lines = String(sdp).split(/\r?\n/);
  const f = { t: type, u: '', p: '', f: '', a: '', port: '', c: '5000' };
  for (const line of lines) {
    if (line.startsWith('a=ice-ufrag:')) {
      f.u = line.slice('a=ice-ufrag:'.length);
    } else if (line.startsWith('a=ice-pwd:')) {
      f.p = line.slice('a=ice-pwd:'.length);
    } else if (line.startsWith('a=fingerprint:sha-256 ')) {
      f.f = stripFingerprint(line.slice('a=fingerprint:sha-256 '.length));
    } else if (line.startsWith('a=sctp-port:')) {
      f.c = line.slice('a=sctp-port:'.length);
    }
  }
  if (!f.c) f.c = '5000';
  const cand = extractCandidate(sdp);
  if (cand) { f.a = cand.address; f.port = cand.port; }
  return f;
}

function encode(f) {
  return [f.t, f.u, f.p, f.f, f.a, f.port, f.c].join(DL);
}

function decode(compact) {
  const parts = String(compact).split(DL);
  return {
    t: parts[0] === 'a' ? 'a' : 'o',
    u: parts[1] || '',
    p: parts[2] || '',
    f: parts[3] || '',
    a: parts[4] || '',
    port: parts[5] || '',
    c: parts[6] || '5000',
  };
}

function buildSdp(f) {
  const setup = f.t === 'a' ? 'active' : 'actpass';
  const lines = [
    'v=0',
    'o=- 0 0 IN IP4 0.0.0.0',
    's=-',
    't=0 0',
    'a=ice-ufrag:' + f.u,
    'a=ice-pwd:' + f.p,
    'a=fingerprint:sha-256 ' + colonizeFingerprint(f.f),
    'a=setup:' + setup,
    'm=application ' + f.c + ' UDP/DTLS/SCTP webrtc-datachannel',
    'c=IN IP4 0.0.0.0',
    'a=mid:0',
    'a=sctp-port:' + f.c,
  ];
  if (f.a && f.port) {
    lines.push('a=candidate:1 1 udp 2130706431 ' + f.a + ' ' + f.port + ' typ host generation 0');
  }
  return lines.join('\r\n') + '\r\n';
}

export function offerToCompact(sdp) {
  return encode(parseSdp(sdp, 'o'));
}

export function compactToOffer(compact) {
  const f = decode(compact);
  f.t = 'o';
  return buildSdp(f);
}

export function answerToCompact(sdp) {
  return encode(parseSdp(sdp, 'a'));
}

export function compactToAnswer(compact) {
  const f = decode(compact);
  f.t = 'a';
  return buildSdp(f);
}
