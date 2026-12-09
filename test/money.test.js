import test from 'node:test';
import assert from 'node:assert/strict';

import { MAX_PAISE, amountInWords, formatINR, paiseToRupees, parseRupeesToPaise } from '../src/lib/money.js';

test('parses rupee input into integer paise', () => {
  assert.equal(parseRupeesToPaise('45000'), 4_500_000);
  assert.equal(parseRupeesToPaise('45000.5'), 4_500_050);
  assert.equal(parseRupeesToPaise('45000.50'), 4_500_050);
  assert.equal(parseRupeesToPaise('0'), 0);
  assert.equal(parseRupeesToPaise('0.01'), 1);
  assert.equal(parseRupeesToPaise('1,23,456.78'), 12_345_678);
  assert.equal(parseRupeesToPaise('₹45000'), 4_500_000);
  assert.equal(parseRupeesToPaise(' ₹ 45,000.25 '), 4_500_025);
  assert.equal(parseRupeesToPaise('9999999.99'), MAX_PAISE);
});

test('rejects malformed, negative and out-of-range amounts', () => {
  for (const value of ['', '  ', 'abc', '-5', '45000.', '.50', '1.234', '1e5', '45 000', '10000000']) {
    assert.throws(() => parseRupeesToPaise(value), /amount|₹/i, value);
  }
  assert.throws(() => parseRupeesToPaise(45000), /amount/i);
  assert.throws(() => parseRupeesToPaise(null), /amount/i);
});

test('formats paise with Indian digit grouping', () => {
  assert.equal(formatINR(0), '₹0.00');
  assert.equal(formatINR(5), '₹0.05');
  assert.equal(formatINR(100), '₹1.00');
  assert.equal(formatINR(4_500_000), '₹45,000.00');
  assert.equal(formatINR(3_120_000), '₹31,200.00');
  assert.equal(formatINR(12_345_678), '₹1,23,456.78');
  assert.equal(formatINR(MAX_PAISE), '₹99,99,999.99');
  assert.equal(formatINR(-12_345_678), '-₹1,23,456.78');
});

test('paiseToRupees returns a plain value for form inputs', () => {
  assert.equal(paiseToRupees(4_500_050), '45000.50');
  assert.equal(paiseToRupees(0), '0.00');
  assert.equal(paiseToRupees(5), '0.05');
  assert.equal(paiseToRupees(-100), '-1.00');
});

test('amountInWords uses the Indian system (crore, lakh, thousand)', () => {
  assert.equal(amountInWords(0), 'Rupees zero only');
  assert.equal(amountInWords(100), 'Rupees one only');
  assert.equal(amountInWords(3_120_000), 'Rupees thirty-one thousand two hundred only');
  assert.equal(amountInWords(100_050), 'Rupees one thousand and fifty paise only');
  assert.equal(amountInWords(12_345_678), 'Rupees one lakh twenty-three thousand four hundred fifty-six and seventy-eight paise only');
  assert.equal(amountInWords(1_000_000_00), 'Rupees ten lakh only');
  assert.equal(amountInWords(MAX_PAISE), 'Rupees ninety-nine lakh ninety-nine thousand nine hundred ninety-nine and ninety-nine paise only');
  assert.doesNotMatch(amountInWords(3_120_000), /NaN|undefined/);
});
