import { randomToken, safeEqual, sha256Hex, verifyPassword } from '../../lib/crypto.js';
import { writeAudit } from '../audit/service.js';

export const LOCK_THRESHOLD = 5;
export const LOCK_MINUTES = 15;
export const SESSION_COOKIE = 'sid';
export const CSRF_COOKIE = 'csrf';

const TOKEN_PATTERN = /^[a-f0-9]{64}$/;
const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);
const NOW = "strftime('%Y-%m-%dT%H:%M:%SZ','now')";
const DEFAULT_IDLE_MINUTES = 30;
const DEFAULT_MAX_HOURS = 12;

/* ------------------------------------------------------------------ */
/* cookies                                                             */
/* ------------------------------------------------------------------ */

export function sessionCookieName(config) {
  return config.https ? '__Host-sid' : SESSION_COOKIE;
}

export function sessionCookieOptions(config) {
  return { httpOnly: true, sameSite: 'strict', path: '/', secure: config.secureCookies };
}

export function csrfCookieOptions(config) {
  return { ...sessionCookieOptions(config), maxAge: 3600 };
}

export function ensureCsrfToken(request, reply, config) {
  if (request.authSession) return request.authSession.csrfToken;
  const existing = request.cookies?.[CSRF_COOKIE];
  if (existing && TOKEN_PATTERN.test(existing)) return existing;
  const token = randomToken(32);
  reply.setCookie(CSRF_COOKIE, token, csrfCookieOptions(config));
  return token;
}

export function clearAuthCookies(reply, config) {
  reply.clearCookie(sessionCookieName(config), { path: '/' });
  reply.clearCookie(CSRF_COOKIE, { path: '/' });
}

/* ------------------------------------------------------------------ */
/* session timeouts (settings table, validated)                        */
/* ------------------------------------------------------------------ */

function clampInt(value, min, max, fallback) {
  const number = Number.parseInt(value, 10);
  if (!Number.isInteger(number)) return fallback;
  return Math.min(max, Math.max(min, number));
}

export function loadTimeouts(db) {
  const rows = db
    .prepare("SELECT key, value FROM settings WHERE key IN ('session_idle_minutes','session_max_hours')")
    .all();
  const values = new Map(rows.map((row) => [row.key, row.value]));
  return {
    idleMinutes: clampInt(values.get('session_idle_minutes'), 1, 1440, DEFAULT_IDLE_MINUTES),
    maxHours: clampInt(values.get('session_max_hours'), 1, 168, DEFAULT_MAX_HOURS),
  };
}

/* ------------------------------------------------------------------ */
/* sessions                                                            */
/* ------------------------------------------------------------------ */

export function createSession(db, userId, { ip = null, userAgent = null } = {}) {
  const token = randomToken(32);
  const csrfToken = randomToken(32);
  const { maxHours } = loadTimeouts(db);

  db.prepare(
    `INSERT INTO sessions (token_hash, user_id, csrf_token, created_at, last_seen_at, expires_at, ip, user_agent)
     VALUES (?, ?, ?, ${NOW}, ${NOW}, strftime('%Y-%m-%dT%H:%M:%SZ','now', ?), ?, ?)`,
  ).run(
    sha256Hex(token),
    userId,
    csrfToken,
    `+${maxHours} hours`,
    ip ? String(ip).slice(0, 64) : null,
    userAgent ? String(userAgent).slice(0, 255) : null,
  );

  return { token, csrfToken };
}

export function loadSession(db, token) {
  if (!TOKEN_PATTERN.test(String(token ?? ''))) return null;
  const tokenHash = sha256Hex(token);
  const { idleMinutes } = loadTimeouts(db);

  const row = db
    .prepare(
      `SELECT s.token_hash, s.csrf_token, s.user_id,
              u.username, u.full_name, u.role, u.is_active, u.must_change_password
       FROM sessions s JOIN users u ON u.id = s.user_id
       WHERE s.token_hash = ?
         AND s.expires_at > ${NOW}
         AND s.last_seen_at >= strftime('%Y-%m-%dT%H:%M:%SZ','now', ?)`,
    )
    .get(tokenHash, `-${idleMinutes} minutes`);

  if (!row) {
    deleteSession(db, tokenHash);
    return null;
  }
  if (!row.is_active) {
    deleteUserSessions(db, row.user_id);
    return null;
  }
  return row;
}

export function touchSession(db, tokenHash) {
  db.prepare(`UPDATE sessions SET last_seen_at = ${NOW} WHERE token_hash = ?`).run(tokenHash);
}

export function deleteSession(db, tokenHash) {
  db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(tokenHash);
}

export function deleteSessionByToken(db, token) {
  if (TOKEN_PATTERN.test(String(token ?? ''))) deleteSession(db, sha256Hex(token));
}

export function deleteUserSessions(db, userId) {
  db.prepare('DELETE FROM sessions WHERE user_id = ?').run(userId);
}

/* ------------------------------------------------------------------ */
/* credentials and lockout                                             */
/* ------------------------------------------------------------------ */

export function findUserByUsername(db, username) {
  return db.prepare('SELECT * FROM users WHERE username = ?').get(username) ?? null;
}

function isLocked(db, userId) {
  return Boolean(
    db
      .prepare(
        `SELECT 1 FROM users
         WHERE id = ? AND locked_until IS NOT NULL AND locked_until > ${NOW}`,
      )
      .get(userId),
  );
}

let dummyHash = null;
function dummyHashValue() {
  // A syntactically valid scrypt hash; only used to burn the same CPU time.
  dummyHash ??= `scrypt$16384$8$1$${Buffer.alloc(16).toString('base64')}$${Buffer.alloc(64).toString('base64')}`;
  return dummyHash;
}

async function burnPasswordTime(password) {
  await verifyPassword(password, dummyHashValue());
}

/** Returns { status: 'ok' | 'invalid' | 'locked', user? } and updates the lockout counters. */
export async function attemptLogin(db, { username, password, ip = null }) {
  const user = findUserByUsername(db, username);

  if (!user) {
    await burnPasswordTime(password);
    writeAudit(db, { username, action: 'auth.login_fail', detail: 'unknown username', ip });
    return { status: 'invalid' };
  }

  if (isLocked(db, user.id)) {
    writeAudit(db, { actor: user, action: 'auth.login_fail', detail: 'account locked', ip });
    return { status: 'locked' };
  }

  const passwordOk = await verifyPassword(password, user.password_hash);

  // A registration the Owner has not approved yet: say so (only after the right password, so
  // this reveals nothing to someone guessing) and do not count it as a failed attempt.
  if (passwordOk && user.approval_status === 'pending') {
    writeAudit(db, { actor: user, action: 'auth.login_fail', detail: 'registration pending approval', ip });
    return { status: 'pending' };
  }

  if (!passwordOk || !user.is_active) {
    const failedLogins = user.failed_logins + 1;

    if (failedLogins >= LOCK_THRESHOLD) {
      db.prepare(
        `UPDATE users SET failed_logins = ?, locked_until = strftime('%Y-%m-%dT%H:%M:%SZ','now', ?), updated_at = ${NOW}
         WHERE id = ?`,
      ).run(failedLogins, `+${LOCK_MINUTES} minutes`, user.id);
      writeAudit(db, { actor: user, action: 'auth.login_fail', detail: 'invalid credentials', ip });
      writeAudit(db, { actor: user, action: 'auth.lockout', detail: `locked for ${LOCK_MINUTES} minutes`, ip });
      return { status: 'locked' };
    }

    db.prepare(`UPDATE users SET failed_logins = ?, updated_at = ${NOW} WHERE id = ?`).run(failedLogins, user.id);
    writeAudit(db, {
      actor: user,
      action: 'auth.login_fail',
      detail: user.is_active ? 'invalid credentials' : 'disabled account',
      ip,
    });
    return { status: 'invalid' };
  }

  db.prepare(
    `UPDATE users SET failed_logins = 0, locked_until = NULL, last_login_at = ${NOW}, updated_at = ${NOW}
     WHERE id = ?`,
  ).run(user.id);
  writeAudit(db, { actor: user, action: 'auth.login_ok', detail: 'signed in', ip });

  return { status: 'ok', user };
}

/* ------------------------------------------------------------------ */
/* input validation                                                    */
/* ------------------------------------------------------------------ */

const USERNAME_PATTERN = /^[A-Za-z0-9._-]{3,32}$/;

export function validateUsername(username) {
  if (typeof username !== 'string' || !USERNAME_PATTERN.test(username)) {
    return 'Username must be 3–32 characters: letters, numbers, dot, underscore or hyphen.';
  }
  return null;
}

export function validatePassword(password, username) {
  if (typeof password !== 'string' || password.trim().length === 0) {
    return 'Password must not be blank.';
  }
  if (password.length < 10) return 'Password must be at least 10 characters.';
  if (password.length > 200) return 'Password must be at most 200 characters.';
  if (String(username ?? '').toLowerCase() === password.toLowerCase()) {
    return 'Password must not be the same as the username.';
  }
  return null;
}

/* ------------------------------------------------------------------ */
/* global hooks                                                        */
/* ------------------------------------------------------------------ */

function sameOrigin(request, config) {
  const origin = request.headers.origin;
  if (!origin) return false;
  let url;
  try {
    url = new URL(origin);
  } catch {
    return false;
  }
  if (url.protocol !== (config.https ? 'https:' : 'http:')) return false;
  return normaliseHost(url.host) === normaliseHost(request.headers.host ?? '');
}

function normaliseHost(host) {
  return String(host).toLowerCase().replace(/:80$/, '').replace(/:443$/, '');
}

function httpError(status) {
  const error = new Error(`http ${status}`);
  error.statusCode = status;
  return error;
}

/** Attaches request.user / request.authSession, then enforces CSRF and forced password change. */
export function registerAuthHooks(app) {
  const { db, config } = app;

  app.addHook('onRequest', async (request, reply) => {
    request.user = null;
    request.authSession = null;

    const cookieName = sessionCookieName(config);
    const token = request.cookies?.[cookieName];
    if (!token) return;

    const session = loadSession(db, token);
    if (!session) {
      reply.clearCookie(cookieName, { path: '/' });
      return;
    }

    request.user = {
      id: session.user_id,
      username: session.username,
      fullName: session.full_name,
      role: session.role,
      mustChangePassword: session.must_change_password === 1,
    };
    request.authSession = { tokenHash: session.token_hash, csrfToken: session.csrf_token };
    touchSession(db, session.token_hash);
    reply.header('Cache-Control', 'no-store');
  });

  app.addHook('preHandler', async (request) => {
    if (SAFE_METHODS.has(request.method)) return;
    if (!sameOrigin(request, config)) throw httpError(403);

    const expected = request.authSession?.csrfToken ?? request.cookies?.[CSRF_COOKIE];
    const provided = request.body?._csrf ?? request.headers['x-csrf-token'];
    if (!expected || !provided || !safeEqual(String(expected), String(provided))) {
      throw httpError(403);
    }
  });

  app.addHook('preHandler', async (request, reply) => {
    if (!request.user?.mustChangePassword) return;
    const path = request.url.split('?')[0];
    if (path === '/change-password' || path === '/logout') return;
    if (path.startsWith('/css/') || path.startsWith('/vendor/')) return;
    return reply.redirect('/change-password');
  });
}
