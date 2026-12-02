// test.mjs — Node self-test for the crypto + envelope layer.
import { generateIdentity, authorId, shortCode, wordCode, fullFingerprint } from './crypto.js';
import { buildMessage, messageId, verifyMessage } from './envelope.js';

let failures = 0;
function check(name, cond) {
  console.log((cond ? 'PASS' : 'FAIL') + ' ' + name);
  if (!cond) failures += 1;
}

const identity = await generateIdentity();
check(
  'publicKeyHex is 130 lowercase hex chars',
  identity.publicKeyHex.length === 130 && /^[0-9a-f]+$/.test(identity.publicKeyHex)
);

const id = await authorId(identity.publicKeyHex);
check('authorId is 16 lowercase hex chars', id.length === 16 && /^[0-9a-f]+$/.test(id));

const msg = await buildMessage({ author: id, privateKey: identity.privateKey, seq: 1, content: 'hello' });
check('sig is 128 hex chars (r||s)', /^[0-9a-f]{128}$/.test(msg.sig));
check('verifyMessage returns true with the right key', (await verifyMessage(msg, identity.publicKeyHex)) === true);

const id1 = await messageId(msg);
const id2 = await messageId(msg);
check('messageId is stable for same message', id1 === id2);
check('messageId is 64 hex chars', /^[0-9a-f]{64}$/.test(id1));

const sc = await shortCode(identity.publicKeyHex);
check('shortCode is 7 digits', /^\d{7}$/.test(sc));

const wc = await wordCode(identity.publicKeyHex);
const words = wc.split('-');
check('wordCode is 3 lowercase words', words.length === 3 && words.every((w) => /^[a-z]+$/.test(w)));

const fp = await fullFingerprint(identity.publicKeyHex);
check('fullFingerprint is 64 hex chars', /^[0-9a-f]{64}$/.test(fp));

const other = await generateIdentity();
const tampered = { ...msg, content: 'HELLO' };
check('tampering content flips verifyMessage to false', (await verifyMessage(tampered, identity.publicKeyHex)) === false);
check('wrong key flips verifyMessage to false', (await verifyMessage(msg, other.publicKeyHex)) === false);

console.log('---');
console.log(failures === 0 ? 'ALL TESTS PASSED' : failures + ' TEST(S) FAILED');
if (failures > 0) process.exitCode = 1;
