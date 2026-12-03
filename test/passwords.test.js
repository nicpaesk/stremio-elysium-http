import test from 'node:test';
import assert from 'node:assert/strict';
import { hashPassword, verifyPassword, validatePassword, isPasswordHash } from '../src/passwords.js';

test('password hashes have independent salts and verify the exact password without trimming', async () => {
  const password = '  Long example password  ';
  const first = await hashPassword(password), second = await hashPassword(password);
  assert.notEqual(first, second);
  assert.equal(isPasswordHash(first), true);
  assert.ok(!first.includes(password));
  assert.equal(await verifyPassword(password, first), true);
  assert.equal(await verifyPassword(password.trim(), first), false);
  assert.equal(await verifyPassword('wrong example password', first), false);
  assert.equal(await verifyPassword(password, null), false);
  assert.equal(await verifyPassword(password, 'malformed hash'), false);
  assert.equal(await verifyPassword({}, first), false);
});

test('password validation bounds memory, accepts unicode and never echoes the value', async () => {
  const unicode = 'é漢🌍'.repeat(4);
  assert.equal(validatePassword(unicode), unicode);
  const hash = await hashPassword(unicode);
  assert.equal(await verifyPassword(unicode, hash), true);
  for (const password of ['', 'short', 'x'.repeat(129), null, {}, '\ud800'.repeat(12)]) {
    assert.throws(() => validatePassword(password), { code: 'INVALID_PASSWORD', status: 400 });
  }
  await assert.rejects(hashPassword('short'), { code: 'INVALID_PASSWORD' });
});

test('password work has bounded concurrency and recovers after saturation', async () => {
  const pending = Array.from({ length: 5 }, () => hashPassword('concurrent long password'));
  const results = await Promise.allSettled(pending);
  assert.equal(results.filter(result => result.status === 'fulfilled').length, 4);
  const failed = results.filter(result => result.status === 'rejected');
  assert.equal(failed.length, 1);
  assert.equal(failed[0].reason.code, 'AUTH_BUSY');
  const hash = await hashPassword('after overload password');
  assert.equal(await verifyPassword('after overload password', hash), true);
});
