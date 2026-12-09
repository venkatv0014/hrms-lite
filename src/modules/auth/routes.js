import { hashPassword, verifyPassword } from '../../lib/crypto.js';
import { homePathFor, viewLocals, withAuth, withPublic } from '../../permissions.js';
import { writeAudit } from '../audit/service.js';
import { REQUESTABLE_ROLES, UserRuleError, registerUser } from '../users/service.js';
import {
  CSRF_COOKIE,
  attemptLogin,
  clearAuthCookies,
  createSession,
  deleteSession,
  deleteSessionByToken,
  deleteUserSessions,
  ensureCsrfToken,
  sessionCookieName,
  sessionCookieOptions,
  validatePassword,
  validateUsername,
} from './service.js';

const LOGIN_RATE_LIMIT = { max: 20, timeWindow: '10 minutes' };
const INVALID_CREDENTIALS = 'Invalid username or password.';
const PENDING_MESSAGE = 'Your request is waiting for the Director to approve it. Please check back later.';
const LOCKED_MESSAGE = 'Too many failed attempts. Please wait 15 minutes and try again.';

function countUsers(db) {
  return db.prepare('SELECT COUNT(*) AS n FROM users').get().n;
}

function safeNext(value) {
  if (typeof value !== 'string') return '/';
  if (!value.startsWith('/') || value.startsWith('//') || value.includes('\\')) return '/';
  if (value.startsWith('/login') || value.startsWith('/setup')) return '/';
  return value;
}

/** After sign-in the default landing page is the first page the role may open (Manager → Attendance). */
function landing(user, target) {
  return target === '/' ? homePathFor(user) : target;
}

function setSessionCookie(reply, config, token) {
  reply.setCookie(sessionCookieName(config), token, sessionCookieOptions(config));
}

export function registerAuthRoutes(app) {
  const { db, config } = app;

  function renderLogin(request, reply, { error = '', username = '', next = '/', status = 200, notice = '' } = {}) {
    reply.code(status);
    reply.header('Cache-Control', 'no-store');
    return reply.view(
      'layout.ejs',
      viewLocals(request, {
        title: 'Sign in',
        view: 'auth/login.ejs',
        csrf: ensureCsrfToken(request, reply, config),
        error,
        notice,
        username,
        next,
      }),
    );
  }

  function renderRegister(request, reply, { error = '', values = {}, status = 200 } = {}) {
    reply.code(status);
    reply.header('Cache-Control', 'no-store');
    return reply.view(
      'layout.ejs',
      viewLocals(request, {
        title: 'Request an account',
        view: 'auth/register.ejs',
        csrf: ensureCsrfToken(request, reply, config),
        error,
        values,
        requestableRoles: REQUESTABLE_ROLES,
      }),
    );
  }

  function renderSetup(request, reply, { error = '', status = 200 } = {}) {
    reply.code(status);
    reply.header('Cache-Control', 'no-store');
    return reply.view(
      'layout.ejs',
      viewLocals(request, {
        title: 'Create the first Director',
        view: 'auth/setup.ejs',
        csrf: ensureCsrfToken(request, reply, config),
        error,
      }),
    );
  }

  function renderChangePassword(request, reply, { error = '', status = 200 } = {}) {
    reply.code(status);
    return reply.view(
      'layout.ejs',
      viewLocals(request, {
        title: 'Change password',
        view: 'auth/change-password.ejs',
        error,
      }),
    );
  }

  app.get(
    '/login',
    withPublic(),
    (request, reply) => {
      if (countUsers(db) === 0) return reply.redirect('/setup');
      if (request.user) {
        return reply.redirect(
          request.user.mustChangePassword ? '/change-password' : landing(request.user, safeNext(request.query?.next)),
        );
      }
      return renderLogin(request, reply, {
        next: safeNext(request.query?.next),
        notice: request.query?.registered ? 'Request sent. You can sign in once the Director approves it.' : '',
      });
    },
  );

  app.get('/register', withPublic(), (request, reply) => {
    if (countUsers(db) === 0) return reply.redirect('/setup');
    if (request.user) return reply.redirect(landing(request.user, '/'));
    return renderRegister(request, reply);
  });

  app.post(
    '/register',
    withPublic({ config: { rateLimit: { max: 10, timeWindow: '10 minutes' } } }),
    async (request, reply) => {
      const body = request.body ?? {};
      const values = {
        full_name: String(body.full_name ?? '').trim(),
        username: String(body.username ?? '').trim(),
        role: String(body.role ?? ''),
      };
      const password = typeof body.password === 'string' ? body.password : '';
      const confirm = typeof body.password_confirm === 'string' ? body.password_confirm : '';

      const error =
        (values.full_name.length < 2 || values.full_name.length > 100
          ? 'Enter your full name (2–100 characters).'
          : null) ??
        validateUsername(values.username) ??
        validatePassword(password, values.username) ??
        (password !== confirm ? 'The two passwords do not match.' : null);
      if (error) return renderRegister(request, reply, { error, values, status: 400 });

      try {
        await registerUser(
          db,
          { username: values.username, fullName: values.full_name, role: values.role, password },
          request.ip,
        );
      } catch (err) {
        if (err instanceof UserRuleError) {
          return renderRegister(request, reply, { error: err.message, values, status: 400 });
        }
        throw err;
      }
      return reply.redirect('/login?registered=1');
    },
  );

  app.post(
    '/login',
    withPublic({ config: { rateLimit: LOGIN_RATE_LIMIT } }),
    async (request, reply) => {
      const body = request.body ?? {};
      const username = String(body.username ?? '').trim();
      const password = typeof body.password === 'string' ? body.password : '';

      if (!username || !password) {
        return renderLogin(request, reply, {
          error: 'Enter your username and password.',
          username,
          next: safeNext(body.next),
          status: 400,
        });
      }

      const result = await attemptLogin(db, { username, password, ip: request.ip });

      if (result.status !== 'ok') {
        return renderLogin(request, reply, {
          error:
            result.status === 'locked'
              ? LOCKED_MESSAGE
              : result.status === 'pending'
                ? PENDING_MESSAGE
                : INVALID_CREDENTIALS,
          username,
          next: safeNext(body.next),
          status: 401,
        });
      }

      if (request.authSession) deleteSession(db, request.authSession.tokenHash);
      const session = createSession(db, result.user.id, {
        ip: request.ip,
        userAgent: request.headers['user-agent'],
      });

      reply.clearCookie(CSRF_COOKIE, { path: '/' });
      setSessionCookie(reply, config, session.token);

      const target = result.user.must_change_password
        ? '/change-password'
        : landing(result.user, safeNext(body.next));
      return reply.redirect(target);
    },
  );

  app.get(
    '/setup',
    withPublic(),
    (request, reply) => {
      if (countUsers(db) > 0) return reply.callNotFound();
      return renderSetup(request, reply);
    },
  );

  app.post(
    '/setup',
    withPublic({ config: { rateLimit: LOGIN_RATE_LIMIT } }),
    async (request, reply) => {
      if (countUsers(db) > 0) return reply.callNotFound();

      const body = request.body ?? {};
      const username = String(body.username ?? '').trim();
      const fullName = String(body.full_name ?? '').trim();
      const password = typeof body.password === 'string' ? body.password : '';
      const confirm = typeof body.password_confirm === 'string' ? body.password_confirm : '';

      const error =
        validateUsername(username) ??
        (!fullName || fullName.length > 100 ? 'Enter the Director’s full name (max 100 characters).' : null) ??
        validatePassword(password, username) ??
        (password !== confirm ? 'The two passwords do not match.' : null);

      if (error) return renderSetup(request, reply, { error, status: 400 });

      const passwordHash = await hashPassword(password);

      let owner;
      try {
        owner = db.transaction(() => {
          if (countUsers(db) > 0) {
            const closed = new Error('setup already completed');
            closed.code = 'SETUP_CLOSED';
            throw closed;
          }
          const info = db
            .prepare(
              `INSERT INTO users (username, full_name, role, password_hash, is_active, must_change_password)
               VALUES (?, ?, 'owner', ?, 1, 0)`,
            )
            .run(username, fullName, passwordHash);
          const created = db.prepare('SELECT * FROM users WHERE id = ?').get(info.lastInsertRowid);
          writeAudit(db, {
            actor: created,
            action: 'user.create',
            entity: 'user',
            entityId: created.id,
            detail: `first-run Owner ${created.username} created`,
            ip: request.ip,
          });
          return created;
        })();
      } catch (error2) {
        if (error2.code === 'SETUP_CLOSED') return reply.callNotFound();
        throw error2;
      }

      const session = createSession(db, owner.id, { ip: request.ip, userAgent: request.headers['user-agent'] });
      reply.clearCookie(CSRF_COOKIE, { path: '/' });
      setSessionCookie(reply, config, session.token);
      return reply.redirect('/');
    },
  );

  app.post(
    '/logout',
    withAuth(),
    (request, reply) => {
      const token = request.cookies?.[sessionCookieName(config)];
      deleteSessionByToken(db, token);
      if (request.user) {
        writeAudit(db, { actor: request.user, action: 'auth.logout', detail: 'signed out', ip: request.ip });
      }
      clearAuthCookies(reply, config);
      return reply.redirect('/login');
    },
  );

  app.get(
    '/change-password',
    withAuth(),
    (request, reply) => renderChangePassword(request, reply),
  );

  app.post(
    '/change-password',
    withAuth(),
    async (request, reply) => {
      const body = request.body ?? {};
      const current = typeof body.current_password === 'string' ? body.current_password : '';
      const next = typeof body.new_password === 'string' ? body.new_password : '';
      const confirm = typeof body.new_password_confirm === 'string' ? body.new_password_confirm : '';

      const user = db.prepare('SELECT * FROM users WHERE id = ?').get(request.user.id);
      if (!user) return reply.redirect('/login');

      if (!(await verifyPassword(current, user.password_hash))) {
        return renderChangePassword(request, reply, { error: 'Your current password is not correct.', status: 400 });
      }

      const error =
        validatePassword(next, user.username) ??
        (next === current ? 'Choose a password different from the current one.' : null) ??
        (next !== confirm ? 'The two passwords do not match.' : null);

      if (error) return renderChangePassword(request, reply, { error, status: 400 });

      const passwordHash = await hashPassword(next);
      db.transaction(() => {
        db.prepare(
          `UPDATE users SET password_hash = ?, must_change_password = 0,
             failed_logins = 0, locked_until = NULL,
             updated_at = strftime('%Y-%m-%dT%H:%M:%SZ','now')
           WHERE id = ?`,
        ).run(passwordHash, user.id);
        deleteUserSessions(db, user.id);
      })();

      const session = createSession(db, user.id, { ip: request.ip, userAgent: request.headers['user-agent'] });
      setSessionCookie(reply, config, session.token);
      return reply.redirect(landing(request.user, '/'));
    },
  );
}
