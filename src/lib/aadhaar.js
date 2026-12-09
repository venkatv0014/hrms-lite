// SECURITY.md §6: Aadhaar is 12 digits with a Verhoeff check digit.
// The number is shown masked everywhere except an audited, Owner-only reveal.

// Verhoeff tables (d = multiplication, p = permutation, inv = inverse).
const D = [
  [0, 1, 2, 3, 4, 5, 6, 7, 8, 9],
  [1, 2, 3, 4, 0, 6, 7, 8, 9, 5],
  [2, 3, 4, 0, 1, 7, 8, 9, 5, 6],
  [3, 4, 0, 1, 2, 8, 9, 5, 6, 7],
  [4, 0, 1, 2, 3, 9, 5, 6, 7, 8],
  [5, 9, 8, 7, 6, 0, 4, 3, 2, 1],
  [6, 5, 9, 8, 7, 1, 0, 4, 3, 2],
  [7, 6, 5, 9, 8, 2, 1, 0, 4, 3],
  [8, 7, 6, 5, 9, 3, 2, 1, 0, 4],
  [9, 8, 7, 6, 5, 4, 3, 2, 1, 0],
];

const P = [
  [0, 1, 2, 3, 4, 5, 6, 7, 8, 9],
  [1, 5, 7, 6, 2, 8, 3, 0, 9, 4],
  [5, 8, 0, 3, 7, 9, 6, 1, 4, 2],
  [8, 9, 1, 6, 0, 4, 3, 5, 2, 7],
  [9, 4, 5, 3, 1, 2, 6, 8, 7, 0],
  [4, 2, 8, 6, 5, 7, 3, 9, 0, 1],
  [2, 7, 9, 3, 8, 0, 6, 4, 1, 5],
  [7, 0, 4, 6, 9, 1, 3, 2, 5, 8],
];

/** Strips the spaces and hyphens people paste from a document. Returns digits only. */
export function normaliseAadhaar(input) {
  if (typeof input !== 'string') return '';
  return input.replace(/[\s-]/g, '');
}

/**
 * True only for a 12-digit number whose Verhoeff checksum is valid.
 * The first digit is never 0 or 1 in a real Aadhaar number.
 */
export function isValidAadhaar(input) {
  const digits = normaliseAadhaar(input);
  if (!/^[2-9]\d{11}$/.test(digits)) return false;

  let checksum = 0;
  for (let index = 0; index < digits.length; index += 1) {
    const digit = Number(digits[digits.length - 1 - index]);
    checksum = D[checksum][P[index % 8][digit]];
  }
  return checksum === 0;
}

/** "123456789012" -> "XXXX XXXX 9012". */
export function maskAadhaar(input) {
  const digits = normaliseAadhaar(input);
  if (!/^\d{12}$/.test(digits)) return 'XXXX XXXX XXXX';
  return `XXXX XXXX ${digits.slice(-4)}`;
}

/** Groups a full number for display after an audited reveal: "1234 5678 9012". */
export function formatAadhaar(input) {
  const digits = normaliseAadhaar(input);
  if (!/^\d{12}$/.test(digits)) return '';
  return digits.replace(/(\d{4})(?=\d)/g, '$1 ');
}
