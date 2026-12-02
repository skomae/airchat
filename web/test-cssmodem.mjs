// test-cssmodem.mjs — Node self-test for the CSS acoustic modem.
import {
  encode, decode, encodeToSymbols, decodeSymbols, demodulate,
  Fs, N, Ns, PREAMBLE_LEN, FEC_REP,
} from './cssmodem.js';

let failures = 0;
function check(name, cond) {
  console.log((cond ? 'PASS' : 'FAIL') + ' ' + name);
  if (!cond) failures += 1;
}

// Deterministic PRNG (mulberry32) + Gaussian noise via Box-Muller.
function mulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
function gaussian(rand) {
  let u = 0, v = 0;
  while (u === 0) u = rand();
  while (v === 0) v = rand();
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
}
// AWGN at a given SNR, relative to the average power of a unit-amplitude real
// chirp (cos^2 mean = 0.5).
function addNoise(samples, snrDb, rand) {
  const sigPow = 0.5;
  const noisePow = sigPow / Math.pow(10, snrDb / 10);
  const std = Math.sqrt(noisePow);
  const out = new Float32Array(samples.length);
  for (let i = 0; i < samples.length; i++) out[i] = samples[i] + gaussian(rand) * std;
  return out;
}

const payload = 'AirChat CSS modem OK!'; // 21 bytes

// --- 1. clean round-trip -----------------------------------------------------
const encoded = encode(payload);
const decodedClean = decode(encoded);
check('clean round-trip returns exact payload', decodedClean === payload);

// --- 2. FEC recovery from a corrupted symbol ---------------------------------
const syms = encodeToSymbols(payload);
const corrupted = syms.slice();
const payloadStart = PREAMBLE_LEN + 2 * FEC_REP + FEC_REP; // preamble + sync + length
corrupted[payloadStart] = (corrupted[payloadStart] + 1) % 256; // corrupt 1 copy
const recovered = decodeSymbols(corrupted);
check('(3,1) repetition FEC recovers a corrupted payload symbol', recovered === payload);

// --- 3. noise robustness + processing gain -----------------------------------
const expectedSymbols = encodeToSymbols(payload);
const snrList = [0, -5, -10, -15, -20, -25];
const trials = 5;
let lowestAllOk = null;

console.log('---');
console.log('AWGN sweep (' + trials + ' trials per SNR):');
for (const snr of snrList) {
  let okCount = 0;
  let symErrors = 0, symTotal = 0;
  for (let t = 0; t < trials; t++) {
    const noisy = addNoise(encoded, snr, mulberry32(1000 + snr * 100 + t));
    const d = demodulate(noisy);
    const ok = !!d && decodeSymbols(d.symbols) === payload;
    if (ok) okCount++;
    if (d) {
      const n = Math.min(expectedSymbols.length, d.symbols.length);
      symTotal += n;
      for (let i = 0; i < n; i++) if (d.symbols[i] !== expectedSymbols[i]) symErrors++;
    }
  }
  const ser = symTotal > 0 ? symErrors / symTotal : 1;
  console.log(
    '  SNR ' + String(snr).padStart(3) + ' dB: decoded ' + okCount + '/' + trials +
    '   raw symbol error rate ' + (ser * 100).toFixed(3) + '%'
  );
  if (okCount === trials) lowestAllOk = snr;
}

// --- 4. effective data rate ---------------------------------------------------
const duration = encoded.length / Fs;
const dataRate = payload.length / duration;
console.log('---');
console.log(
  'Data rate: ' + dataRate.toFixed(3) + ' bytes/s ' +
  '(payload ' + payload.length + ' bytes, audio ' + duration.toFixed(3) + ' s, ' +
  'symbols ' + expectedSymbols.length + ', N=' + N + ', Ns=' + Ns + ')'
);
console.log(
  'Framing: 8 preamble + (2 sync + 1 length + L payload + 1 checksum) x3 repetition, ' +
  'SF=8, symbol rate ' + (4000 / Ns).toFixed(3) + ' sym/s'
);

console.log('---');
console.log(
  lowestAllOk === null
    ? 'No SNR in sweep decoded in all trials'
    : 'Lowest SNR with clean round-trip in all trials: ' + lowestAllOk + ' dB'
);
console.log(failures === 0 ? 'ALL TESTS PASSED' : failures + ' TEST(S) FAILED');
if (failures > 0) process.exitCode = 1;
