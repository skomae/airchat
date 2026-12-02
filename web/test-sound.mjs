// web/test-sound.mjs — Node self-test for the ggwave integration used by sound.js.
//
// Proves the ggwave encode/decode round-trip works WITHOUT a browser, so the
// Web Audio TX/RX path in sound.js can be verified on-device later.
//
// Run:  node web/test-sound.mjs
//
// ggwave.js is written as CommonJS (it ends with `module.exports =
// ggwave_factory`), but this repo's package.json declares "type": "module", so
// Node treats ggwave.js as ESM and `require('./ggwave.js')` returns an empty
// namespace. We therefore detect that case and evaluate the source in a
// CommonJS-like scope instead.

import { createRequire } from "module";
import { readFileSync } from "fs";
import { fileURLToPath } from "url";
import path from "path";
import assert from "assert";

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));

let factory = require("./ggwave.js");
if (typeof factory !== "function") {
  // Fallback: evaluate ggwave.js as CommonJS.
  const src = readFileSync(path.join(__dirname, "ggwave.js"), "utf8");
  const moduleObj = { exports: {} };
  const run = new Function("require", "module", "exports", "__filename", "__dirname", src);
  run(require, moduleObj, moduleObj.exports, path.join(__dirname, "ggwave.js"), __dirname);
  factory = moduleObj.exports;
}
assert.strictEqual(typeof factory, "function", "ggwave factory is not a function");

const mod = await factory();
assert.strictEqual(typeof mod.init, "function", "mod.init missing");
assert.strictEqual(typeof mod.encode, "function", "mod.encode missing");
assert.strictEqual(typeof mod.decode, "function", "mod.decode missing");

const params = mod.getDefaultParameters();
const sampleRate = params.sampleRate;
console.log(`sample rate (getDefaultParameters().sampleRate): ${sampleRate}`);

const payload = "hello js";
const instance = mod.init(params);

// encode() returns an Int8Array view over WASM heap memory holding raw
// little-endian Float32 PCM samples (4 bytes per sample).
const waveform = mod.encode(instance, payload, mod.ProtocolId.GGWAVE_PROTOCOL_AUDIBLE_FAST, 10);
assert.ok(waveform && waveform.byteLength > 0, "encode() returned an empty waveform");

// Copy out of WASM heap before decode (decode may reuse heap memory).
const waveformCopy = waveform.slice();

const bytes = mod.decode(instance, waveformCopy);
assert.ok(bytes && bytes.length > 0, "decode() returned no bytes");

const decoded = new TextDecoder("utf-8").decode(bytes);

console.log(`encoded ${JSON.stringify(payload)} -> ${waveform.byteLength} waveform bytes`);
console.log(`decoded ${bytes.length} bytes -> ${JSON.stringify(decoded)}`);

assert.strictEqual(decoded, payload, `round-trip mismatch: ${JSON.stringify(decoded)} !== ${JSON.stringify(payload)}`);
console.log("PASS: ggwave encode/decode round-trip");
