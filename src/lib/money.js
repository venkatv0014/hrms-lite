// Money is always integer paise (₹1 = 100 paise). No floating point is used for balances.

/** ₹99,99,999.99 — SECURITY.md §5 upper bound for a single amount. */
export const MAX_PAISE = 999_999_999;

const AMOUNT_PATTERN = /^\d{1,7}(?:\.\d{1,2})?$/;

export class MoneyError extends Error {
  constructor(message) {
    super(message);
    this.name = 'MoneyError';
  }
}

/**
 * Parses a user-entered rupee amount ("45000", "1,23,456.78", "₹45000.5") into paise.
 * Rejects anything that is not a plain non-negative amount with at most two decimals.
 */
export function parseRupeesToPaise(input) {
  if (typeof input !== 'string') throw new MoneyError('Enter an amount in rupees.');

  const cleaned = input.trim().replace(/^₹\s*/, '').replace(/,/g, '');
  if (!AMOUNT_PATTERN.test(cleaned)) {
    throw new MoneyError('Enter an amount like 45000 or 45000.50 (up to two decimals).');
  }

  const [rupees, fraction = ''] = cleaned.split('.');
  const paise = Number(rupees) * 100 + Number(fraction.padEnd(2, '0'));

  if (!Number.isSafeInteger(paise) || paise > MAX_PAISE) {
    throw new MoneyError('The amount must be ₹99,99,999.99 or less.');
  }
  return paise;
}

/** 4500050 -> "45000.50" — a plain value for form inputs, never for display. */
export function paiseToRupees(paise) {
  const value = Math.trunc(Number(paise));
  const sign = value < 0 ? '-' : '';
  const absolute = Math.abs(value);
  return `${sign}${Math.trunc(absolute / 100)}.${String(absolute % 100).padStart(2, '0')}`;
}

/** 12345678 -> "₹1,23,456.78" (Indian grouping). */
export function formatINR(paise) {
  const value = Math.trunc(Number(paise));
  const sign = value < 0 ? '-' : '';
  const absolute = Math.abs(value);
  const rupees = groupIndian(String(Math.trunc(absolute / 100)));
  const fraction = String(absolute % 100).padStart(2, '0');
  return `${sign}₹${rupees}.${fraction}`;
}

function groupIndian(digits) {
  if (digits.length <= 3) return digits;
  const lastThree = digits.slice(-3);
  const rest = digits.slice(0, -3);
  return `${rest.replace(/\B(?=(\d{2})+(?!\d))/g, ',')},${lastThree}`;
}

/* ------------------------------------------------------------------ */
/* amount in words (Indian numbering: crore / lakh / thousand)         */
/* ------------------------------------------------------------------ */

const ONES = Object.freeze([
  '',
  'one',
  'two',
  'three',
  'four',
  'five',
  'six',
  'seven',
  'eight',
  'nine',
  'ten',
  'eleven',
  'twelve',
  'thirteen',
  'fourteen',
  'fifteen',
  'sixteen',
  'seventeen',
  'eighteen',
  'nineteen',
]);

const TENS = Object.freeze(['', '', 'twenty', 'thirty', 'forty', 'fifty', 'sixty', 'seventy', 'eighty', 'ninety']);

function twoDigits(value) {
  if (value < 20) return ONES[value];
  const tens = TENS[Math.floor(value / 10)];
  const unit = ONES[value % 10];
  return unit ? `${tens}-${unit}` : tens;
}

function threeDigits(value) {
  const hundreds = Math.floor(value / 100);
  const rest = value % 100;
  const parts = [];
  if (hundreds > 0) parts.push(`${ONES[hundreds]} hundred`);
  if (rest > 0) parts.push(twoDigits(rest));
  return parts.join(' ');
}

function indianWords(value) {
  if (value === 0) return 'zero';

  const parts = [];
  let rest = value;

  const crore = Math.floor(rest / 10_000_000);
  rest %= 10_000_000;
  const lakh = Math.floor(rest / 100_000);
  rest %= 100_000;
  const thousand = Math.floor(rest / 1000);
  rest %= 1000;

  if (crore > 0) parts.push(`${indianWords(crore)} crore`);
  if (lakh > 0) parts.push(`${twoDigits(lakh)} lakh`);
  if (thousand > 0) parts.push(`${twoDigits(thousand)} thousand`);
  if (rest > 0) parts.push(threeDigits(rest));

  return parts.join(' ');
}

/** 3_120_000 -> "Rupees thirty-one thousand two hundred only" (PAYROLL.md §7). */
export function amountInWords(paise) {
  const value = Math.trunc(Math.abs(Number(paise)));
  const rupees = Math.trunc(value / 100);
  const fraction = value % 100;

  const rupeeWords = indianWords(rupees);
  const fractionWords = fraction > 0 ? ` and ${twoDigits(fraction)} paise` : '';
  return `Rupees ${rupeeWords}${fractionWords} only`;
}
