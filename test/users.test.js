import test from 'node:test';
import assert from 'node:assert/strict';

import { TEST_PASSWORD, cookieFor, cookieWithCsrf, createTestUser, login, makeTestApp, post, sessionFor } from './helpers.js';
import { setActive } from '../src/modules/users/service.js';

const NEW_PASSWORD = 'temporary pass 123';

function ownerSession(db, owner) {
  return sessionFor(db, owner.id);
}

test('owners see the user list without password material', async (t) => {
  const { app, db } = makeTestApp(t);
  const owner = await createTestUser(db, { username: 'owner' });
  await createTestUser(db, { username: 'asha', fullName: 'Asha Rao', role: 'accounts' });
  const session = ownerSession(db, owner);

  const response = await app.inject({ method: 'GET', url: '/users', headers: { cookie: cookieFor(session) } });

  assert.equal(response.statusCode, 200);
  assert.match(response.body, /asha/);
  assert.match(response.body, /Asha Rao/);
  assert.doesNotMatch(response.body, /scrypt\$/);
  assert.doesNotMatch(response.body, new RegExp(TEST_PASSWORD));
  assert.equal(response.headers['cache-control'], 'no-store');
});

test('owner creates a user who must change the temporary password', async (t) => {
  const { app, db } = makeTestApp(t);
  const owner = await createTestUser(db, { username: 'owner' });
  const session = ownerSession(db, owner);

  const created = await post(app, {
    url: '/users',
    cookie: cookieWithCsrf(session),
    csrf: session.csrfToken,
    payload: { username: 'asha', full_name: 'Asha Rao', role: 'accounts', password: NEW_PASSWORD },
  });

  assert.equal(created.statusCode, 302);
  assert.equal(created.headers.location, '/users?notice=user-created');

  const asha = db.prepare("SELECT * FROM users WHERE username = 'asha'").get();
  assert.equal(asha.role, 'accounts');
  assert.equal(asha.must_change_password, 1);
  assert.ok(!asha.password_hash.includes(NEW_PASSWORD));

  const audit = db.prepare("SELECT * FROM audit_log WHERE action = 'user.create'").get();
  assert.match(audit.detail, /asha/);
  assert.ok(!String(audit.detail).includes(NEW_PASSWORD));

  const list = await app.inject({
    method: 'GET',
    url: '/users?notice=user-created',
    headers: { cookie: cookieFor(session) },
  });
  assert.match(list.body, /User created/);
});

test('user creation rejects duplicates, bad roles, weak passwords and bad usernames', async (t) => {
  const { app, db } = makeTestApp(t);
  const owner = await createTestUser(db, { username: 'owner' });
  await createTestUser(db, { username: 'asha', role: 'accounts' });
  const session = ownerSession(db, owner);

  const duplicate = await post(app, {
    url: '/users',
    cookie: cookieWithCsrf(session),
    csrf: session.csrfToken,
    payload: { username: 'ASHA', full_name: 'Another Asha', role: 'manager', password: NEW_PASSWORD },
  });
  assert.equal(duplicate.statusCode, 400);
  assert.match(duplicate.body, /already taken/i);

  const badRole = await post(app, {
    url: '/users',
    cookie: cookieWithCsrf(session),
    csrf: session.csrfToken,
    payload: { username: 'ravi', full_name: 'Ravi Kumar', role: 'supervisor', password: NEW_PASSWORD },
  });
  assert.equal(badRole.statusCode, 400);
  assert.match(badRole.body, /valid role/i);

  const weak = await post(app, {
    url: '/users',
    cookie: cookieWithCsrf(session),
    csrf: session.csrfToken,
    payload: { username: 'ravi', full_name: 'Ravi Kumar', role: 'manager', password: 'short' },
  });
  assert.equal(weak.statusCode, 400);
  assert.match(weak.body, /at least 10 characters/i);
  assert.doesNotMatch(weak.body, /short/);

  const badName = await post(app, {
    url: '/users',
    cookie: cookieWithCsrf(session),
    csrf: session.csrfToken,
    payload: { username: 'bad name', full_name: 'Bad Name', role: 'manager', password: NEW_PASSWORD },
  });
  assert.equal(badName.statusCode, 400);

  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM users').get().n, 2);
});

test('role changes are audited and self-demotion is refused', async (t) => {
  const { app, db } = makeTestApp(t);
  const owner = await createTestUser(db, { username: 'owner' });
  const target = await createTestUser(db, { username: 'asha', role: 'accounts' });
  const session = ownerSession(db, owner);

  const changed = await post(app, {
    url: `/users/${target.id}/role`,
    cookie: cookieWithCsrf(session),
    csrf: session.csrfToken,
    payload: { role: 'manager' },
  });
  assert.equal(changed.statusCode, 302);

  const row = db.prepare('SELECT role FROM users WHERE id = ?').get(target.id);
  assert.equal(row.role, 'manager');

  const audit = db.prepare("SELECT * FROM audit_log WHERE action = 'user.role_change'").get();
  assert.match(audit.detail, /accounts to manager/);

  const self = await post(app, {
    url: `/users/${owner.id}/role`,
    cookie: cookieWithCsrf(session),
    csrf: session.csrfToken,
    payload: { role: 'accounts' },
  });
  assert.equal(self.statusCode, 400);
  assert.match(self.body, /cannot change your own/i);
  assert.equal(db.prepare('SELECT role FROM users WHERE id = ?').get(owner.id).role, 'owner');
});

test('disable kills sessions, enable restores access, self-disable is refused', async (t) => {
  const { app, db } = makeTestApp(t);
  const owner = await createTestUser(db, { username: 'owner' });
  const target = await createTestUser(db, { username: 'asha', role: 'accounts' });
  const targetSession = sessionFor(db, target.id);
  const session = ownerSession(db, owner);

  const disabled = await post(app, {
    url: `/users/${target.id}/disable`,
    cookie: cookieWithCsrf(session),
    csrf: session.csrfToken,
  });
  assert.equal(disabled.statusCode, 302);

  assert.equal(db.prepare('SELECT is_active FROM users WHERE id = ?').get(target.id).is_active, 0);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM sessions WHERE user_id = ?').get(target.id).n, 0);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'user.disable'").get().n, 1);

  const kicked = await app.inject({ method: 'GET', url: '/', headers: { cookie: cookieFor(targetSession) } });
  assert.equal(kicked.statusCode, 302);
  assert.equal(kicked.headers.location, '/login');

  const enabled = await post(app, {
    url: `/users/${target.id}/enable`,
    cookie: cookieWithCsrf(session),
    csrf: session.csrfToken,
  });
  assert.equal(enabled.statusCode, 302);
  assert.equal(db.prepare('SELECT is_active FROM users WHERE id = ?').get(target.id).is_active, 1);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'user.enable'").get().n, 1);

  const self = await post(app, {
    url: `/users/${owner.id}/disable`,
    cookie: cookieWithCsrf(session),
    csrf: session.csrfToken,
  });
  assert.equal(self.statusCode, 400);
  assert.match(self.body, /cannot disable your own/i);
  assert.equal(db.prepare('SELECT is_active FROM users WHERE id = ?').get(owner.id).is_active, 1);
});

test('the service refuses to remove the last active Owner', async (t) => {
  const { db } = makeTestApp(t);
  const owner = await createTestUser(db, { username: 'owner' });

  assert.throws(
    () => setActive(db, { id: 999, username: 'not-a-real-user', role: 'owner' }, { targetId: owner.id, active: false }),
    /At least one active Director/,
  );
});

test('password reset revokes sessions and forces a change at next sign-in', async (t) => {
  const { app, db } = makeTestApp(t);
  const owner = await createTestUser(db, { username: 'owner' });
  const target = await createTestUser(db, { username: 'asha', role: 'accounts' });
  sessionFor(db, target.id);
  const session = ownerSession(db, owner);

  const reset = await post(app, {
    url: `/users/${target.id}/password`,
    cookie: cookieWithCsrf(session),
    csrf: session.csrfToken,
    payload: { password: NEW_PASSWORD },
  });
  assert.equal(reset.statusCode, 302);
  assert.equal(reset.headers.location, '/users?notice=password-reset');

  const row = db.prepare('SELECT * FROM users WHERE id = ?').get(target.id);
  assert.equal(row.must_change_password, 1);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM sessions WHERE user_id = ?').get(target.id).n, 0);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'user.password_reset'").get().n, 1);

  const oldLogin = await login(app, db, 'asha', TEST_PASSWORD);
  assert.equal(oldLogin.response.statusCode, 401);

  const newLogin = await login(app, db, 'asha', NEW_PASSWORD);
  assert.equal(newLogin.response.statusCode, 302);
  assert.equal(newLogin.response.headers.location, '/change-password');
  const forced = await app.inject({
    method: 'GET',
    url: '/',
    headers: { cookie: `sid=${newLogin.token}` },
  });
  assert.equal(forced.statusCode, 302);
  assert.equal(forced.headers.location, '/change-password');
});

test('resetting your own password signs you out', async (t) => {
  const { app, db } = makeTestApp(t);
  const owner = await createTestUser(db, { username: 'owner' });
  const session = ownerSession(db, owner);

  const reset = await post(app, {
    url: `/users/${owner.id}/password`,
    cookie: cookieWithCsrf(session),
    csrf: session.csrfToken,
    payload: { password: NEW_PASSWORD },
  });

  assert.equal(reset.statusCode, 302);
  assert.equal(reset.headers.location, '/login');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM sessions WHERE user_id = ?').get(owner.id).n, 0);
  assert.equal(db.prepare('SELECT must_change_password FROM users WHERE id = ?').get(owner.id).must_change_password, 1);
});
