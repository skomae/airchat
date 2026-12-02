// test.mjs — Node self-test for the compact identity + envelope layer.
import { generateAuthorId, shortCode, wordCode, fullFingerprint } from './crypto.js';
import { buildMessage, messageId, verifyMessage } from './envelope.js';

let failures = 0;
function check(name, cond) {
  console.log((cond ? 'PASS' : 'FAIL') + ' ' + name);
  if (!cond) failures += 1;
}

const authorId = generateAuthorId();
check('authorId is 16 lowercase hex chars', authorId.length === 16 && /^[0-9a-f]+$/.test(authorId));

const msg = await buildMessage({ author: authorId, seq: 1, content: 'hello' });
check('message has no sig field', msg.sig === undefined);
check('verifyMessage accepts a well-formed unsigned message', (await verifyMessage(msg)) === true);
check('verifyMessage rejects a bodyless message', (await verifyMessage({ author: authorId })) === false);

const id1 = await messageId(msg);
const id2 = await messageId(msg);
check('messageId is stable for same message', id1 === id2);
check('messageId is 64 hex chars', /^[0-9a-f]{64}$/.test(id1));

const sc = await shortCode(authorId);
check('shortCode is 7 digits', /^\d{7}$/.test(sc));

const wc = await wordCode(authorId);
const words = wc.split('-');
check('wordCode is 3 lowercase words', words.length === 3 && words.every((w) => /^[a-z]+$/.test(w)));

const fp = await fullFingerprint(authorId);
check('fullFingerprint is 64 hex chars', /^[0-9a-f]{64}$/.test(fp));

console.log('---');
console.log(failures === 0 ? 'ALL TESTS PASSED' : failures + ' TEST(S) FAILED');
if (failures > 0) process.exitCode = 1;
