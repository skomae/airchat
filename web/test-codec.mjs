// test-codec.mjs — Node self-test for offer-codec.js (SDP <-> compact round-trip).
import {
  offerToCompact,
  compactToOffer,
  answerToCompact,
  compactToAnswer,
} from './offer-codec.js';

let failures = 0;
function check(name, cond) {
  console.log((cond ? 'PASS' : 'FAIL') + ' ' + name);
  if (!cond) failures += 1;
}
const byteLen = (s) => new TextEncoder().encode(s).length;

// --- hardcoded realistic datachannel offer/answer (mDNS host candidates) -----

const OFFER_ICE_UFRAG = '7aKq';
const OFFER_ICE_PWD = '7aKqQe3Z9yN1p8xR5vW2uT6sB4dF0gH';
const OFFER_FP = '1A:2B:3C:4D:5E:6F:70:81:92:A3:B4:C5:D6:E7:F8:09:1A:2B:3C:4D:5E:6F:70:81:92:A3:B4:C5:D6:E7:F8:09';
const OFFER_CAND1 = 'a=candidate:1 1 udp 2113937151 7a9b8c7d-6e5f-4d3c-2b1a-0f1e2d3c4b5a.local 54321 typ host generation 0 network-cost 999';
const OFFER_CAND2 = 'a=candidate:2 1 udp 2113937150 7a9b8c7d-6e5f-4d3c-2b1a-0f1e2d3c4b5a.local 54322 typ host generation 0 network-cost 999';

const OFFER = [
  'v=0',
  'o=- 4611731400430051336 2 IN IP4 127.0.0.1',
  's=-',
  't=0 0',
  'a=group:BUNDLE 0',
  'a=msid-semantic: WMS',
  'm=application 9 UDP/DTLS/SCTP webrtc-datachannel',
  'c=IN IP4 0.0.0.0',
  'a=ice-ufrag:' + OFFER_ICE_UFRAG,
  'a=ice-pwd:' + OFFER_ICE_PWD,
  'a=ice-options:trickle',
  'a=fingerprint:sha-256 ' + OFFER_FP,
  'a=setup:actpass',
  'a=mid:0',
  'a=sctp-port:5000',
  'a=max-message-size:262144',
  OFFER_CAND1,
  OFFER_CAND2,
].join('\r\n') + '\r\n';

const ANSWER_ICE_UFRAG = '9bZr';
const ANSWER_ICE_PWD = '9bZrT8yU6iK4oL1pQ9wS3vE5cG7hJ2mN';
const ANSWER_FP = 'AB:CD:EF:01:23:45:67:89:0A:BC:DE:F0:12:34:56:78:9A:BC:DE:F0:12:34:56:78:9A:BC:DE:F0:12:34:56:78';
const ANSWER_CAND1 = 'a=candidate:1 1 udp 2113937151 3c4d5e6f-7a8b-4c5d-2e3f-0a1b2c3d4e5f.local 64321 typ host generation 0 network-cost 999';
const ANSWER_CAND2 = 'a=candidate:2 1 udp 2113937150 3c4d5e6f-7a8b-4c5d-2e3f-0a1b2c3d4e5f.local 64322 typ host generation 0 network-cost 999';

const ANSWER = [
  'v=0',
  'o=- 4611731400430051337 2 IN IP4 127.0.0.1',
  's=-',
  't=0 0',
  'a=group:BUNDLE 0',
  'a=msid-semantic: WMS',
  'm=application 9 UDP/DTLS/SCTP webrtc-datachannel',
  'c=IN IP4 0.0.0.0',
  'a=ice-ufrag:' + ANSWER_ICE_UFRAG,
  'a=ice-pwd:' + ANSWER_ICE_PWD,
  'a=ice-options:trickle',
  'a=fingerprint:sha-256 ' + ANSWER_FP,
  'a=setup:active',
  'a=mid:0',
  'a=sctp-port:5000',
  'a=max-message-size:262144',
  ANSWER_CAND1,
  ANSWER_CAND2,
].join('\r\n') + '\r\n';

// --- helpers -------------------------------------------------------------------

function getAttr(sdp, prefix) {
  for (const line of sdp.split(/\r?\n/)) {
    if (line.startsWith(prefix)) return line.slice(prefix.length);
  }
  return null;
}

function getCandidates(sdp) {
  return sdp.split(/\r?\n/).filter((l) => l.startsWith('a=candidate:'));
}

function arraysEqual(a, b) {
  return a.length === b.length && a.every((v, i) => v === b[i]);
}

// --- round-trip: offer ---------------------------------------------------------

const offerCompact = offerToCompact(OFFER);
const offerRebuilt = compactToOffer(offerCompact);

check('offer: compactToOffer preserves ice-ufrag', getAttr(offerRebuilt, 'a=ice-ufrag:') === OFFER_ICE_UFRAG);
check('offer: compactToOffer preserves ice-pwd', getAttr(offerRebuilt, 'a=ice-pwd:') === OFFER_ICE_PWD);
check('offer: compactToOffer preserves fingerprint', getAttr(offerRebuilt, 'a=fingerprint:sha-256 ') === OFFER_FP);
check('offer: compactToOffer preserves setup', getAttr(offerRebuilt, 'a=setup:') === 'actpass');
check('offer: compactToOffer preserves sctp-port', getAttr(offerRebuilt, 'a=sctp-port:') === '5000');
check('offer: compactToOffer preserves all candidate lines', arraysEqual(getCandidates(offerRebuilt), getCandidates(OFFER)));
check('offer: rebuilt SDP has essential m-line', offerRebuilt.includes('m=application 5000 UDP/DTLS/SCTP webrtc-datachannel'));
check('offer: rebuilt SDP has c-line', offerRebuilt.includes('c=IN IP4 0.0.0.0'));
check('offer: rebuilt SDP has fingerprint line', offerRebuilt.includes('a=fingerprint:sha-256 ' + OFFER_FP));
check('offer: rebuilt SDP uses \\r\\n line endings', offerRebuilt.includes('\r\n') && !offerRebuilt.replace(/\r\n/g, '').includes('\n'));

// --- round-trip: answer --------------------------------------------------------

const answerCompact = answerToCompact(ANSWER);
const answerRebuilt = compactToAnswer(answerCompact);

check('answer: compactToAnswer preserves ice-ufrag', getAttr(answerRebuilt, 'a=ice-ufrag:') === ANSWER_ICE_UFRAG);
check('answer: compactToAnswer preserves ice-pwd', getAttr(answerRebuilt, 'a=ice-pwd:') === ANSWER_ICE_PWD);
check('answer: compactToAnswer preserves fingerprint', getAttr(answerRebuilt, 'a=fingerprint:sha-256 ') === ANSWER_FP);
check('answer: compactToAnswer preserves setup', getAttr(answerRebuilt, 'a=setup:') === 'active');
check('answer: compactToAnswer preserves sctp-port', getAttr(answerRebuilt, 'a=sctp-port:') === '5000');
check('answer: compactToAnswer preserves all candidate lines', arraysEqual(getCandidates(answerRebuilt), getCandidates(ANSWER)));
check('answer: rebuilt SDP has essential m-line', answerRebuilt.includes('m=application 5000 UDP/DTLS/SCTP webrtc-datachannel'));
check('answer: rebuilt SDP has c-line', answerRebuilt.includes('c=IN IP4 0.0.0.0'));
check('answer: rebuilt SDP has fingerprint line', answerRebuilt.includes('a=fingerprint:sha-256 ' + ANSWER_FP));

// --- size comparison -----------------------------------------------------------

const offerFull = byteLen(OFFER);
const answerFull = byteLen(ANSWER);
const offerCompactLen = byteLen(offerCompact);
const answerCompactLen = byteLen(answerCompact);

const offerPct = ((offerCompactLen / offerFull) * 100).toFixed(1);
const answerPct = ((answerCompactLen / answerFull) * 100).toFixed(1);

console.log('---');
console.log('byte sizes:');
console.log('  offer  full=' + offerFull + ' bytes, compact=' + offerCompactLen + ' bytes (' + offerPct + '% of full)');
console.log('  answer full=' + answerFull + ' bytes, compact=' + answerCompactLen + ' bytes (' + answerPct + '% of full)');

check('offer compact is substantially smaller (>=10% saving)', offerCompactLen <= offerFull * 0.9);
check('answer compact is substantially smaller (>=10% saving)', answerCompactLen <= answerFull * 0.9);

console.log('---');
console.log(failures === 0 ? 'ALL TESTS PASSED' : failures + ' TEST(S) FAILED');
if (failures > 0) process.exitCode = 1;
