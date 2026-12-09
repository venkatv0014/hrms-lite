import test from 'node:test';
import assert from 'node:assert/strict';

import {
  formatAadhaar,
  isValidAadhaar,
  maskAadhaar,
  normaliseAadhaar,
} from '../src/lib/aadhaar.js';

test('accepts only 12-digit Verhoeff-valid Aadhaar numbers', () => {
  for (const valid of ['999941057058', '234123412346', '555123456781', '9999 4105 7058', '9999-4105-7058']) {
    assert.equal(isValidAadhaar(valid), true, valid);
  }
});

test('rejects wrong length, wrong characters, leading 0/1 and a wrong checksum', () => {
  const invalid = [
    '',
    '123',
    '99994105705', // 11 digits
    '9999410570580', // 13 digits
    '999941057059', // last digit changed
    '099941057058', // Aadhaar never starts with 0
    '199941057058',
    '888888888888', // checksum fails
    '99994105705a',
    '9999 4105 705a',
    null,
    undefined,
    123456789012,
    { number: '999941057058' },
  ];
  for (const value of invalid) {
    assert.equal(isValidAadhaar(value), false, String(value));
  }
});

test('normalises spaces and hyphens before validating', () => {
  assert.equal(normaliseAadhaar(' 9999 4105 7058 '), '999941057058');
  assert.equal(normaliseAadhaar('9999-4105-7058'), '999941057058');
  assert.equal(normaliseAadhaar(null), '');
  assert.equal(normaliseAadhaar(12345), '');
});

test('masks everything but the last four digits', () => {
  assert.equal(maskAadhaar('999941057058'), 'XXXX XXXX 7058');
  assert.equal(maskAadhaar('9999 4105 7058'), 'XXXX XXXX 7058');
  assert.equal(maskAadhaar('1234'), 'XXXX XXXX XXXX');
  assert.equal(maskAadhaar(null), 'XXXX XXXX XXXX');
});

test('formats a full number only for the audited reveal', () => {
  assert.equal(formatAadhaar('999941057058'), '9999 4105 7058');
  assert.equal(formatAadhaar('9999-4105-7058'), '9999 4105 7058');
  assert.equal(formatAadhaar('1234'), '');
});
