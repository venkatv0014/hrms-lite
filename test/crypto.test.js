import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  createAadhaarCipher,
  hashPassword,
  loadOrCreateSecretKey,
  randomToken,
  safeEqual,
  sha256Hex,
  verifyPassword,
} from '../src/lib/crypto.js';

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hrms-key-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('hashPassword uses scrypt with the documented parameters', async () => {
  const hash = await hashPassword('a long password');

  assert.match(hash, /^scrypt\$16384\$8\$1\$[A-Za-z0-9+/=]+\$[A-Za-z0-9+/=]+$/);
  assert.equal(await verifyPassword('a long password', hash), true);
  assert.equal(await verifyPassword('a long passwore', hash), false);
});

test('each hash uses a fresh salt', async () => {
  const first = await hashPassword('a long password');
  const second = await hashPassword('a long password');
  assert.notEqual(first, second);
  assert.equal(await verifyPassword('a long password', second), true);
});

test('verifyPassword fails closed on malformed input', async () => {
  for (const stored of ['', 'garbage', 'scrypt$1$2$3$x$y', 'scrypt$16384$8$1$not-base64$not-base64', null, 42]) {
    assert.equal(await verifyPassword('a long password', stored), false);
  }
  assert.equal(await verifyPassword(undefined, await hashPassword('a long password')), false);
});

test('sha256Hex, randomToken and safeEqual behave as documented', () => {
  assert.equal(sha256Hex('abc'), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  assert.equal(randomToken(32).length, 64);
  assert.match(randomToken(16), /^[a-f0-9]{32}$/);
  assert.notEqual(randomToken(32), randomToken(32));

  assert.equal(safeEqual('same-value', 'same-value'), true);
  assert.equal(safeEqual('same-value', 'other-value'), false);
  assert.equal(safeEqual('short', 'much longer value'), false);
  assert.equal(safeEqual(null, null), false);
});

test('loadOrCreateSecretKey creates one 32-byte key and reuses it', (t) => {
  const file = path.join(tempDir(t), 'nested', 'secret.key');

  const first = loadOrCreateSecretKey(file);
  assert.equal(first.length, 32);
  assert.deepEqual(fs.readFileSync(file), first);

  const second = loadOrCreateSecretKey(file);
  assert.deepEqual(second, first);
});

test('loadOrCreateSecretKey refuses a corrupted key instead of replacing it', (t) => {
  const file = path.join(tempDir(t), 'secret.key');
  fs.writeFileSync(file, Buffer.alloc(16));

  assert.throws(() => loadOrCreateSecretKey(file), /32 bytes/);
  assert.equal(fs.readFileSync(file).length, 16);
});

test('Aadhaar cipher round-trips, never reuses an IV and rejects tampering', (t) => {
  const cipher = createAadhaarCipher(crypto.randomBytes(32));
  const number = '999941057058';

  const first = cipher.encrypt(number);
  const second = cipher.encrypt(number);

  assert.ok(Buffer.isBuffer(first));
  assert.equal(cipher.decrypt(first), number);
  assert.notDeepEqual(first, second, 'a fresh IV makes each ciphertext different');
  assert.ok(!first.toString('utf8').includes(number));
  assert.ok(!first.toString('latin1').includes(number));

  const tampered = Buffer.from(first);
  tampered[tampered.length - 1] ^= 0xff;
  assert.throws(() => cipher.decrypt(tampered));

  const wrongKey = createAadhaarCipher(crypto.randomBytes(32));
  assert.throws(() => wrongKey.decrypt(first));
});

test('Aadhaar HMAC is stable, derived from the key and not reversible', () => {
  const key = crypto.randomBytes(32);
  const cipher = createAadhaarCipher(key);
  const other = createAadhaarCipher(crypto.randomBytes(32));

  assert.match(cipher.hash('999941057058'), /^[a-f0-9]{64}$/);
  assert.equal(cipher.hash('999941057058'), cipher.hash('999941057058'));
  assert.notEqual(cipher.hash('999941057058'), cipher.hash('999941057059'));
  assert.notEqual(cipher.hash('999941057058'), other.hash('999941057058'));
  assert.ok(!cipher.hash('999941057058').includes('999941057058'));

  assert.throws(() => createAadhaarCipher(Buffer.alloc(16)), /32-byte/);
});
