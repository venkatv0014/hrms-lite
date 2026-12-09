import test from 'node:test';
import assert from 'node:assert/strict';

import {
  TEST_PASSWORD,
  cookieFor,
  cookieWithCsrf,
  createTestUser,
  getCookie,
  hiddenValue,
  login,
  makeTestApp,
  post,
  sessionFor,
} from './helpers.js';

function auditActions(db) {
  return db.prepare('SELECT action FROM audit_log ORDER BY id').all().map((row) => row.action);
}

test('first-run setup works once, then returns 404', async (t) => {
  const { app, db } = makeTestApp(t);

  const loginPage = await app.inject({ method: 'GET', url: '/login' });
  assert.equal(loginPage.statusCode, 302);
  assert.equal(loginPage.headers.location, '/setup');

  const page = await app.inject({ method: 'GET', url: '/setup' });
  assert.equal(page.statusCode, 200);
  assert.match(page.body, /Create the first Director/);
  const csrf = getCookie(page, 'csrf');
  assert.ok(csrf);
  assert.equal(hiddenValue(page.body, '_csrf'), csrf);

  const created = await post(app, {
    url: '/setup',
    cookie: `csrf=${csrf}`,
    csrf,
    payload: {
      username: 'owner',
      full_name: 'Owner One',
      password: TEST_PASSWORD,
      password_confirm: TEST_PASSWORD,
    },
  });

  assert.equal(created.statusCode, 302);
  assert.equal(created.headers.location, '/');
  const sid = getCookie(created, 'sid');
  assert.ok(sid);

  const setCookie = String(created.headers['set-cookie']);
  assert.match(setCookie, /HttpOnly/i);
  assert.match(setCookie, /SameSite=Strict/i);

  const owner = db.prepare("SELECT * FROM users WHERE username = 'owner'").get();
  assert.equal(owner.role, 'owner');
  assert.equal(owner.must_change_password, 0);
  assert.match(owner.password_hash, /^scrypt\$16384\$8\$1\$/);
  assert.ok(!owner.password_hash.includes(TEST_PASSWORD));
  assert.deepEqual(auditActions(db), ['user.create']);

  const dashboard = await app.inject({ method: 'GET', url: '/', headers: { cookie: `sid=${sid}` } });
  assert.equal(dashboard.statusCode, 200);
  assert.match(dashboard.body, /Dashboard/);

  const againGet = await app.inject({ method: 'GET', url: '/setup' });
  assert.equal(againGet.statusCode, 404);

  const session = db.prepare('SELECT csrf_token FROM sessions WHERE token_hash IS NOT NULL').get();
  const againPost = await post(app, {
    url: '/setup',
    cookie: `sid=${sid}`,
    csrf: session.csrf_token,
    payload: { username: 'second', full_name: 'Second Owner', password: TEST_PASSWORD, password_confirm: TEST_PASSWORD },
  });
  assert.equal(againPost.statusCode, 404);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM users').get().n, 1);
});

test('setup rejects weak or mismatched passwords without echoing them', async (t) => {
  const { app, db } = makeTestApp(t);

  const page = await app.inject({ method: 'GET', url: '/setup' });
  const csrf = getCookie(page, 'csrf');

  const weak = await post(app, {
    url: '/setup',
    cookie: `csrf=${csrf}`,
    csrf,
    payload: { username: 'owner', full_name: 'Owner One', password: 'short', password_confirm: 'short' },
  });
  assert.equal(weak.statusCode, 400);
  assert.match(weak.body, /at least 10 characters/i);
  assert.doesNotMatch(weak.body, /short/);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM users').get().n, 0);

  const mismatch = await post(app, {
    url: '/setup',
    cookie: `csrf=${csrf}`,
    csrf,
    payload: { username: 'owner', full_name: 'Owner One', password: TEST_PASSWORD, password_confirm: 'something else' },
  });
  assert.equal(mismatch.statusCode, 400);
  assert.match(mismatch.body, /do not match/i);
  assert.doesNotMatch(mismatch.body, new RegExp(TEST_PASSWORD));
});

test('wrong password five times locks the account; lockout is audited', async (t) => {
  const { app, db } = makeTestApp(t);
  await createTestUser(db);

  const page = await app.inject({ method: 'GET', url: '/login' });
  const csrf = getCookie(page, 'csrf');

  let last;
  for (let attempt = 1; attempt <= 5; attempt += 1) {
    last = await post(app, {
      url: '/login',
      cookie: `csrf=${csrf}`,
      csrf,
      payload: { username: 'owner', password: 'definitely-wrong' },
    });
    assert.equal(last.statusCode, 401);
    if (attempt < 5) assert.match(last.body, /Invalid username or password/);
    assert.doesNotMatch(last.body, /definitely-wrong/);
  }

  assert.match(last.body, /Too many failed attempts/);
  const user = db.prepare("SELECT * FROM users WHERE username = 'owner'").get();
  assert.equal(user.failed_logins, 5);
  assert.ok(user.locked_until, 'locked_until is set');

  const actions = auditActions(db);
  assert.equal(actions.filter((action) => action === 'auth.login_fail').length, 5);
  assert.equal(actions.filter((action) => action === 'auth.lockout').length, 1);

  // The correct password does not bypass an active lock.
  const correctDuringLock = await post(app, {
    url: '/login',
    cookie: `csrf=${csrf}`,
    csrf,
    payload: { username: 'owner', password: TEST_PASSWORD },
  });
  assert.equal(correctDuringLock.statusCode, 401);
  assert.equal(getCookie(correctDuringLock, 'sid'), null);

  // Owner (or time) clears the lock; login then works.
  db.prepare("UPDATE users SET locked_until = NULL, failed_logins = 0 WHERE username = 'owner'").run();
  const ok = await login(app, db, 'owner');
  assert.equal(ok.response.statusCode, 302);
  assert.ok(ok.token);
  assert.equal(ok.response.headers.location, '/');
});

test('login failure does not reveal whether a username exists', async (t) => {
  const { app, db } = makeTestApp(t);
  await createTestUser(db, { username: 'owner' });

  const page = await app.inject({ method: 'GET', url: '/login' });
  const csrf = getCookie(page, 'csrf');

  const unknown = await post(app, { url: '/login', cookie: `csrf=${csrf}`, csrf, payload: { username: 'nobody', password: 'wrong-password' } });
  const wrong = await post(app, { url: '/login', cookie: `csrf=${csrf}`, csrf, payload: { username: 'owner', password: 'wrong-password' } });

  assert.equal(unknown.statusCode, wrong.statusCode);
  assert.match(unknown.body, /Invalid username or password/);
  assert.match(wrong.body, /Invalid username or password/);
});

test('CSRF token and Origin are required on every POST', async (t) => {
  const { app, db } = makeTestApp(t);
  const user = await createTestUser(db);
  const session = sessionFor(db, user.id);
  const cookie = cookieFor(session);

  const missing = await app.inject({
    method: 'POST',
    url: '/logout',
    headers: { cookie, origin: 'http://localhost', 'content-type': 'application/x-www-form-urlencoded' },
    payload: '',
  });
  assert.equal(missing.statusCode, 403);

  const wrongToken = await post(app, { url: '/logout', cookie, csrf: 'f'.repeat(64) });
  assert.equal(wrongToken.statusCode, 403);

  const wrongOrigin = await post(app, {
    url: '/logout',
    cookie: cookieWithCsrf(session),
    csrf: session.csrfToken,
    origin: 'http://evil.example',
  });
  assert.equal(wrongOrigin.statusCode, 403);

  const accepted = await post(app, { url: '/logout', cookie: cookieWithCsrf(session), csrf: session.csrfToken });
  assert.equal(accepted.statusCode, 302);
  assert.equal(accepted.headers.location, '/login');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM sessions').get().n, 0);
});

test('idle timeout and absolute timeout invalidate the session', async (t) => {
  const { app, db } = makeTestApp(t);
  const user = await createTestUser(db);

  const idleSession = sessionFor(db, user.id);
  let response = await app.inject({ method: 'GET', url: '/', headers: { cookie: cookieFor(idleSession) } });
  assert.equal(response.statusCode, 200);

  db.prepare("UPDATE sessions SET last_seen_at = strftime('%Y-%m-%dT%H:%M:%SZ','now','-31 minutes')").run();
  response = await app.inject({ method: 'GET', url: '/', headers: { cookie: cookieFor(idleSession) } });
  assert.equal(response.statusCode, 302);
  assert.equal(response.headers.location, '/login');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM sessions').get().n, 0);

  const absoluteSession = sessionFor(db, user.id);
  db.prepare("UPDATE sessions SET expires_at = strftime('%Y-%m-%dT%H:%M:%SZ','now','-1 minute')").run();
  response = await app.inject({ method: 'GET', url: '/', headers: { cookie: cookieFor(absoluteSession) } });
  assert.equal(response.statusCode, 302);
  assert.equal(response.headers.location, '/login');
});

test('a disabled user is signed out on the next request', async (t) => {
  const { app, db } = makeTestApp(t);
  const user = await createTestUser(db, { username: 'accounts', role: 'accounts' });
  const session = sessionFor(db, user.id);

  let response = await app.inject({ method: 'GET', url: '/', headers: { cookie: cookieFor(session) } });
  assert.equal(response.statusCode, 200);

  db.prepare('UPDATE users SET is_active = 0 WHERE id = ?').run(user.id);

  response = await app.inject({ method: 'GET', url: '/', headers: { cookie: cookieFor(session) } });
  assert.equal(response.statusCode, 302);
  assert.equal(response.headers.location, '/login');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM sessions').get().n, 0);
});

test('login is rate limited per IP', async (t) => {
  const { app, db } = makeTestApp(t);
  await createTestUser(db, { username: 'owner' });

  const page = await app.inject({ method: 'GET', url: '/login' });
  const csrf = getCookie(page, 'csrf');

  const statuses = [];
  for (let attempt = 0; attempt < 22; attempt += 1) {
    const response = await post(app, {
      url: '/login',
      cookie: `csrf=${csrf}`,
      csrf,
      payload: { username: 'owner', password: `wrong-password-${attempt}` },
    });
    statuses.push(response.statusCode);
  }

  assert.ok(statuses.includes(429), `expected a 429 in ${statuses.join(',')}`);
});

test('passwords never appear in responses or logs', async (t) => {
  const { lines, stream } = captureLogStream();
  const { app, db } = makeTestApp(t, { logger: { level: 'info', stream } });
  await createTestUser(db, { username: 'owner' });

  const page = await app.inject({ method: 'GET', url: '/login' });
  const csrf = getCookie(page, 'csrf');

  const failed = await post(app, {
    url: '/login',
    cookie: `csrf=${csrf}`,
    csrf,
    payload: { username: 'owner', password: 'super-secret-wrong-password' },
  });
  assert.equal(failed.statusCode, 401);
  assert.doesNotMatch(failed.body, /super-secret-wrong-password/);

  const ok = await post(app, {
    url: '/login',
    cookie: `csrf=${csrf}`,
    csrf,
    payload: { username: 'owner', password: TEST_PASSWORD },
  });
  assert.equal(ok.statusCode, 302);

  const dump = lines.join('\n');
  assert.ok(!dump.includes(TEST_PASSWORD), 'password is absent from logs');
  assert.ok(!dump.includes('super-secret-wrong-password'), 'failed password is absent from logs');
  assert.ok(!dump.toLowerCase().includes('password_hash'), 'hash is absent from logs');
});

test('HTTPS mode uses __Host- cookies, Secure and HSTS', async (t) => {
  const { app, db } = makeTestApp(t, { config: { https: true, secureCookies: true } });

  const page = await app.inject({ method: 'GET', url: '/setup' });
  const csrf = getCookie(page, 'csrf');
  assert.ok(csrf);

  const created = await post(app, {
    url: '/setup',
    cookie: `csrf=${csrf}`,
    csrf,
    origin: 'https://localhost',
    payload: {
      username: 'owner',
      full_name: 'Owner One',
      password: TEST_PASSWORD,
      password_confirm: TEST_PASSWORD,
    },
  });

  assert.equal(created.statusCode, 302);
  const sid = getCookie(created, '__Host-sid');
  assert.ok(sid, 'session cookie uses the __Host- prefix');

  const setCookie = String(created.headers['set-cookie']);
  assert.match(setCookie, /Secure/);
  assert.match(setCookie, /HttpOnly/);
  assert.doesNotMatch(setCookie, /Domain=/);
  assert.match(created.headers['strict-transport-security'], /max-age=/);

  const dashboard = await app.inject({ method: 'GET', url: '/', headers: { cookie: `__Host-sid=${sid}` } });
  assert.equal(dashboard.statusCode, 200);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM users').get().n, 1);
});

function captureLogStream() {
  const lines = [];
  const stream = {
    write(chunk) {
      lines.push(String(chunk));
    },
  };
  return { lines, stream };
}

test('must_change_password blocks every page until the password is changed', async (t) => {
  const { app, db } = makeTestApp(t);
  await createTestUser(db, { username: 'newbie', mustChangePassword: true });

  const signedIn = await login(app, db, 'newbie');
  assert.equal(signedIn.response.statusCode, 302);
  assert.equal(signedIn.response.headers.location, '/change-password');
  const cookie = `sid=${signedIn.token}`;

  for (const url of ['/', '/users', '/audit']) {
    const blocked = await app.inject({ method: 'GET', url, headers: { cookie } });
    assert.equal(blocked.statusCode, 302, `${url} is blocked`);
    assert.equal(blocked.headers.location, '/change-password');
  }

  const wrongCurrent = await post(app, {
    url: '/change-password',
    cookie,
    csrf: signedIn.csrfToken,
    payload: { current_password: 'not-my-password', new_password: 'another good passphrase', new_password_confirm: 'another good passphrase' },
  });
  assert.equal(wrongCurrent.statusCode, 400);
  assert.match(wrongCurrent.body, /current password is not correct/i);

  const changed = await post(app, {
    url: '/change-password',
    cookie,
    csrf: signedIn.csrfToken,
    payload: { current_password: TEST_PASSWORD, new_password: 'another good passphrase', new_password_confirm: 'another good passphrase' },
  });
  assert.equal(changed.statusCode, 302);
  assert.equal(changed.headers.location, '/');
  const newToken = getCookie(changed, 'sid');
  assert.ok(newToken);
  assert.notEqual(newToken, signedIn.token);

  const row = db.prepare("SELECT * FROM users WHERE username = 'newbie'").get();
  assert.equal(row.must_change_password, 0);

  const allowed = await app.inject({ method: 'GET', url: '/', headers: { cookie: `sid=${newToken}` } });
  assert.equal(allowed.statusCode, 200);
});
