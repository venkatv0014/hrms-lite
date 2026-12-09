import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

// SECURITY.md §3: scrypt N>=16384, r=8, p=1, random 16-byte salt per user.
const SCRYPT_N = 16384;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const KEY_LENGTH = 64;
const SALT_BYTES = 16;
const MAX_MEMORY = 128 * 1024 * 1024;

const scryptAsync = (password, salt, keylen, options) =>
  new Promise((resolve, reject) => {
    crypto.scrypt(password, salt, keylen, options, (error, derived) => {
      if (error) reject(error);
      else resolve(derived);
    });
  });

/** Returns "scrypt$N$r$p$saltB64$hashB64". */
export async function hashPassword(password) {
  const salt = crypto.randomBytes(SALT_BYTES);
  const hash = await scryptAsync(password, salt, KEY_LENGTH, {
    N: SCRYPT_N,
    r: SCRYPT_R,
    p: SCRYPT_P,
    maxmem: MAX_MEMORY,
  });
  return ['scrypt', SCRYPT_N, SCRYPT_R, SCRYPT_P, salt.toString('base64'), hash.toString('base64')].join('$');
}

/** Constant-time check against a stored hash. Any malformed input simply fails. */
export async function verifyPassword(password, stored) {
  try {
    if (typeof password !== 'string' || typeof stored !== 'string') return false;
    const parts = stored.split('$');
    if (parts.length !== 6 || parts[0] !== 'scrypt') return false;

    const n = Number(parts[1]);
    const r = Number(parts[2]);
    const p = Number(parts[3]);
    const salt = Buffer.from(parts[4], 'base64');
    const expected = Buffer.from(parts[5], 'base64');

    if (!Number.isInteger(n) || n < 16384 || n > 65536) return false;
    if (!Number.isInteger(r) || r < 8 || r > 32) return false;
    if (!Number.isInteger(p) || p < 1 || p > 4) return false;
    if (salt.length === 0 || expected.length === 0) return false;

    const actual = await scryptAsync(password, salt, expected.length, { N: n, r, p, maxmem: MAX_MEMORY });
    return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
  } catch {
    return false;
  }
}

export function sha256Hex(value) {
  return crypto.createHash('sha256').update(String(value), 'utf8').digest('hex');
}

export function randomToken(bytes = 32) {
  return crypto.randomBytes(bytes).toString('hex');
}

/** Timing-safe comparison for two strings of any length. */
export function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const left = Buffer.from(a, 'utf8');
  const right = Buffer.from(b, 'utf8');
  if (left.length !== right.length) return false;
  return crypto.timingSafeEqual(left, right);
}

/* ------------------------------------------------------------------ */
/* Aadhaar encryption (SECURITY.md §6)                                 */
/* ------------------------------------------------------------------ */

const SECRET_KEY_BYTES = 32;
const GCM_IV_BYTES = 12;
const GCM_TAG_BYTES = 16;
const HKDF_SALT = Buffer.from('hrms-lite/v1', 'utf8');

/**
 * Reads data/secret.key, creating it with 32 random bytes on first run.
 * An existing key is never regenerated: that would make stored Aadhaar values
 * unrecoverable, so a wrong-sized file is a hard error instead.
 */
export function loadOrCreateSecretKey(filePath) {
  try {
    const existing = fs.readFileSync(filePath);
    if (existing.length !== SECRET_KEY_BYTES) {
      throw new Error(
        `secret.key must be ${SECRET_KEY_BYTES} bytes (found ${existing.length}); restore it from backup`,
      );
    }
    return existing;
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }

  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const key = crypto.randomBytes(SECRET_KEY_BYTES);
  try {
    fs.writeFileSync(filePath, key, { mode: 0o600, flag: 'wx' });
    return key;
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    return loadOrCreateSecretKey(filePath);
  }
}

/**
 * Builds the Aadhaar encrypt/decrypt/hash helpers from the master key.
 * Encryption and HMAC use separately derived keys, as SECURITY.md §6 requires.
 */
export function createAadhaarCipher(secretKey) {
  if (!Buffer.isBuffer(secretKey) || secretKey.length !== SECRET_KEY_BYTES) {
    throw new Error('the Aadhaar cipher needs a 32-byte secret key');
  }

  const encryptionKey = Buffer.from(
    crypto.hkdfSync('sha256', secretKey, HKDF_SALT, 'aadhaar-encryption', 32),
  );
  const hmacKey = Buffer.from(crypto.hkdfSync('sha256', secretKey, HKDF_SALT, 'aadhaar-hmac', 32));

  return {
    /** Returns iv(12) | tag(16) | ciphertext, ready to store as a BLOB. */
    encrypt(plaintext) {
      const iv = crypto.randomBytes(GCM_IV_BYTES);
      const cipher = crypto.createCipheriv('aes-256-gcm', encryptionKey, iv);
      const body = Buffer.concat([cipher.update(String(plaintext), 'utf8'), cipher.final()]);
      return Buffer.concat([iv, cipher.getAuthTag(), body]);
    },

    /** Throws if the value was tampered with or the key is wrong. */
    decrypt(blob) {
      const buffer = Buffer.isBuffer(blob) ? blob : Buffer.from(blob ?? []);
      if (buffer.length <= GCM_IV_BYTES + GCM_TAG_BYTES) {
        throw new Error('the stored Aadhaar value is malformed');
      }
      const decipher = crypto.createDecipheriv(
        'aes-256-gcm',
        encryptionKey,
        buffer.subarray(0, GCM_IV_BYTES),
      );
      decipher.setAuthTag(buffer.subarray(GCM_IV_BYTES, GCM_IV_BYTES + GCM_TAG_BYTES));
      return Buffer.concat([decipher.update(buffer.subarray(GCM_IV_BYTES + GCM_TAG_BYTES)), decipher.final()]).toString(
        'utf8',
      );
    },

    /** Stable HMAC used only for duplicate detection; it is not reversible. */
    hash(plaintext) {
      return crypto.createHmac('sha256', hmacKey).update(String(plaintext), 'utf8').digest('hex');
    },
  };
}

