import test from 'node:test';
import assert from 'node:assert/strict';

import { PERMISSIONS, ROLES, hasPermission, rolePermissions } from '../src/permissions.js';
import { cookieFor, cookieWithCsrf, createTestUser, makeTestApp, post, sessionFor } from './helpers.js';

// ROLES.md §3, transcribed (not derived from the code under test).
const EXPECTED_MATRIX = {
  owner: [
    'dashboard:view',
    'employee:list',
    'employee:view_salary',
    'employee:create',
    'employee:update',
    'employee:archive',
    'employee:restore',
    'employee:reveal_aadhaar',
    'attendance:view',
    'attendance:mark',
    'payroll:view',
    'payroll:adjust',
    'payroll:finalize',
    'payroll:unlock',
    'payslip:generate',
    'payslip:download',
    'user:manage',
    'settings:manage',
    'audit:view',
    'backup:run',
    'report:view',
  ],
  // Owner decision 2026-11-17: Admin has every tab except Payroll and never sees pay.
  admin: [
    'dashboard:view',
    'employee:list',
    'employee:create',
    'employee:update',
    'attendance:view',
    'attendance:mark',
    'report:view',
    'user:manage',
    'settings:manage',
    'audit:view',
  ],
  accounts: [
    'dashboard:view',
    'employee:list',
    'employee:view_salary',
    'attendance:view',
    'attendance:mark',
    'payroll:view',
    'payroll:adjust',
    'payroll:finalize',
    'payslip:generate',
    'payslip:download',
    'report:view',
  ],
  // Owner decision 2026-11-17: Manager works in attendance only.
  manager: ['attendance:view', 'attendance:mark'],
};

// ROLES.md §4, as implemented in Phase 3.
const EXPECTED_ROUTE_PERMISSIONS = {
  'GET /': 'dashboard:view',
  'GET /users': 'user:manage',
  'POST /users/:id/approve': 'user:manage',
  'POST /users/:id/reject': 'user:manage',
  'POST /users': 'user:manage',
  'POST /users/:id/role': 'user:manage',
  'POST /users/:id/password': 'user:manage',
  'POST /users/:id/disable': 'user:manage',
  'POST /users/:id/enable': 'user:manage',
  'GET /audit': 'audit:view',
  'GET /reports': 'report:view',
  'POST /reports/email': 'report:view',
  'POST /settings/test-email': 'settings:manage',
  'GET /employees': 'employee:list',
  'GET /employees/new': 'employee:create',
  'POST /employees': 'employee:create',
  'GET /employees/:id/edit': 'employee:update',
  'POST /employees/:id': 'employee:update',
  'POST /employees/:id/archive': 'employee:archive',
  'GET /employees/archived': 'employee:restore',
  'POST /employees/:id/restore': 'employee:restore',
  'POST /employees/:id/not-working': 'employee:archive',
  'POST /employees/:id/return-to-work': 'employee:archive',
  'POST /employees/:id/reveal-aadhaar': 'employee:reveal_aadhaar',
  'GET /attendance': 'attendance:view',
  'GET /attendance/month': 'attendance:view',
  'GET /attendance/day': 'attendance:view',
  'POST /attendance': 'attendance:mark',
  'POST /attendance/month': 'attendance:mark',
  'GET /attendance/employee/:id': 'attendance:view',
  'POST /attendance/employee/:id': 'attendance:mark',
  'GET /payroll': 'payroll:view',
  'GET /payroll/:month': 'payroll:view',
  'GET /payroll/:month/employee/:employeeId': 'payroll:view',
  'GET /payroll/:month/review': 'payroll:view',
  'POST /payroll/:month/review/verify': 'payroll:adjust',
  'POST /payroll/:month/review/clear': 'payroll:adjust',
  'POST /payroll/:month/items/:employeeId': 'payroll:adjust',
  'POST /payroll/:month/finalize': 'payroll:finalize',
  'POST /payroll/:month/items': 'payroll:adjust',
  'POST /payroll/:month/select': 'payroll:view',
  'POST /payroll/:month/unlock': 'payroll:unlock',
  'POST /payroll/:month/items/:employeeId/payslip': 'payslip:generate',
  'GET /payslips/:id/pdf': 'payslip:download',
  'GET /settings': 'settings:manage',
  'POST /settings': 'settings:manage',
};

const PUBLIC_ROUTES = ['GET /login', 'POST /login', 'GET /register', 'POST /register', 'GET /setup', 'POST /setup', 'GET /health'];
const AUTHENTICATED_ROUTES = ['POST /logout', 'GET /change-password', 'POST /change-password'];

function routesOf(app) {
  return app.routeManifest.filter(
    (route) => ['GET', 'POST'].includes(route.method) && !String(route.url).includes('*'),
  );
}

test('role → permission matrix matches ROLES.md §3', () => {
  assert.deepEqual([...ROLES], ['owner', 'admin', 'accounts', 'manager']);

  for (const role of ROLES) {
    assert.deepEqual(
      [...rolePermissions(role)].sort(),
      [...EXPECTED_MATRIX[role]].sort(),
      `matrix for ${role}`,
    );
  }

  // Every documented permission is known, and nobody can exceed the list.
  for (const role of ROLES) {
    for (const permission of rolePermissions(role)) {
      assert.ok(PERMISSIONS.includes(permission));
    }
  }

  assert.equal(hasPermission('owner', 'audit:view'), true);
  assert.equal(hasPermission('accounts', 'audit:view'), false);
  assert.equal(hasPermission('manager', 'employee:view_salary'), false);
  assert.equal(hasPermission('manager', 'dashboard:view'), false);
  assert.equal(hasPermission('manager', 'employee:list'), false);
  assert.equal(hasPermission('manager', 'attendance:mark'), true);
  assert.equal(hasPermission('supervisor', 'dashboard:view'), false);
});

test('every registered route is public, authenticated, or permission-guarded', async (t) => {
  const { app } = makeTestApp(t);
  await app.ready();

  const routes = routesOf(app);
  const expectedKeys = new Set([
    ...Object.keys(EXPECTED_ROUTE_PERMISSIONS),
    ...PUBLIC_ROUTES,
    ...AUTHENTICATED_ROUTES,
  ]);

  for (const route of routes) {
    const key = `${route.method} ${route.url}`;
    const { permission, public: isPublic, authenticated } = route.config;
    const guarded = Boolean(permission) || authenticated === true || isPublic === true;
    assert.ok(guarded, `${key} has no permission, authentication, or public marker`);
    assert.ok(expectedKeys.has(key), `${key} is not listed in the ROLES.md route map`);

    if (EXPECTED_ROUTE_PERMISSIONS[key]) {
      assert.equal(permission, EXPECTED_ROUTE_PERMISSIONS[key], `${key} permission`);
    }
    if (PUBLIC_ROUTES.includes(key)) {
      assert.equal(isPublic, true, `${key} should be public`);
    }
    if (AUTHENTICATED_ROUTES.includes(key)) {
      assert.equal(authenticated, true, `${key} should require authentication`);
    }
  }

  for (const key of expectedKeys) {
    assert.ok(routes.some((route) => `${route.method} ${route.url}` === key), `${key} is registered`);
  }
});

test('role matrix is enforced on every permission-guarded route', async (t) => {
  const { app, db } = makeTestApp(t);
  await app.ready();

  const users = {
    owner: await createTestUser(db, { username: 'owner', role: 'owner' }),
    admin: await createTestUser(db, { username: 'admin', role: 'admin' }),
    accounts: await createTestUser(db, { username: 'accounts', role: 'accounts' }),
    manager: await createTestUser(db, { username: 'manager', role: 'manager' }),
  };

  const cases = [
    { method: 'GET', url: '/', route: '/' },
    { method: 'GET', url: '/users', route: '/users' },
    { method: 'POST', url: '/users', route: '/users', payload: {} },
    { method: 'POST', url: '/users/9999/role', route: '/users/:id/role', payload: { role: 'manager' } },
    { method: 'POST', url: '/users/9999/password', route: '/users/:id/password', payload: { password: 'a long password 1' } },
    { method: 'POST', url: '/users/9999/disable', route: '/users/:id/disable', payload: {} },
    { method: 'POST', url: '/users/9999/enable', route: '/users/:id/enable', payload: {} },
    { method: 'POST', url: '/users/9999/approve', route: '/users/:id/approve', payload: { role: 'manager' } },
    { method: 'POST', url: '/users/9999/reject', route: '/users/:id/reject', payload: {} },
    { method: 'GET', url: '/audit', route: '/audit' },
    { method: 'GET', url: '/reports', route: '/reports' },
    { method: 'GET', url: '/employees', route: '/employees' },
    { method: 'GET', url: '/employees/new', route: '/employees/new' },
    { method: 'POST', url: '/employees', route: '/employees', payload: {} },
    { method: 'GET', url: '/employees/9999/edit', route: '/employees/:id/edit' },
    { method: 'POST', url: '/employees/9999', route: '/employees/:id', payload: {} },
    { method: 'POST', url: '/employees/9999/archive', route: '/employees/:id/archive', payload: {} },
    { method: 'GET', url: '/employees/archived', route: '/employees/archived' },
    { method: 'POST', url: '/employees/9999/restore', route: '/employees/:id/restore', payload: {} },
    { method: 'POST', url: '/employees/9999/not-working', route: '/employees/:id/not-working', payload: { left_on: '2026-11-10' } },
    { method: 'POST', url: '/employees/9999/return-to-work', route: '/employees/:id/return-to-work', payload: {} },
    { method: 'POST', url: '/employees/9999/reveal-aadhaar', route: '/employees/:id/reveal-aadhaar', payload: {} },
    { method: 'GET', url: '/attendance', route: '/attendance' },
    { method: 'POST', url: '/attendance', route: '/attendance', payload: { date: '2026-11-12' } },
    { method: 'GET', url: '/attendance/month', route: '/attendance/month' },
    { method: 'GET', url: '/attendance/day', route: '/attendance/day' },
    { method: 'GET', url: '/attendance/employee/9999', route: '/attendance/employee/:id' },
    { method: 'POST', url: '/attendance/employee/9999', route: '/attendance/employee/:id', payload: { month: '2026-11' } },
    { method: 'GET', url: '/payroll', route: '/payroll' },
    { method: 'GET', url: '/payroll/2026-11', route: '/payroll/:month' },
    { method: 'GET', url: '/payroll/2026-11/employee/9999', route: '/payroll/:month/employee/:employeeId' },
    { method: 'GET', url: '/payroll/2026-11/review', route: '/payroll/:month/review' },
    { method: 'POST', url: '/payroll/2026-11/review/verify', route: '/payroll/:month/review/verify', payload: {} },
    { method: 'POST', url: '/payroll/2026-11/review/clear', route: '/payroll/:month/review/clear', payload: { employee_id: '9999' } },
    { method: 'POST', url: '/payroll/2026-11/items/9999', route: '/payroll/:month/items/:employeeId', payload: {} },
    { method: 'POST', url: '/attendance/month', route: '/attendance/month', payload: { month: '2026-11' } },
    { method: 'POST', url: '/payroll/2026-11/items', route: '/payroll/:month/items', payload: { bonus_9999: '1' } },
    { method: 'POST', url: '/payroll/2026-11/select', route: '/payroll/:month/select', payload: { action: 'edit', ids: '9999' } },
    { method: 'POST', url: '/payroll/2026-11/finalize', route: '/payroll/:month/finalize', payload: {} },
    { method: 'POST', url: '/payroll/2026-11/unlock', route: '/payroll/:month/unlock', payload: { reason: 'test' } },
    { method: 'POST', url: '/payroll/2026-11/items/9999/payslip', route: '/payroll/:month/items/:employeeId/payslip', payload: {} },
    { method: 'GET', url: '/payslips/9999/pdf', route: '/payslips/:id/pdf' },
    { method: 'GET', url: '/settings', route: '/settings' },
    { method: 'POST', url: '/settings', route: '/settings', payload: {} },
  ];

  for (const testCase of cases) {
    const route = routesOf(app).find(
      (item) => item.method === testCase.method && item.url === testCase.route,
    );
    assert.ok(route, `${testCase.method} ${testCase.url} is registered`);
    const permission = route.config.permission;

    for (const role of ROLES) {
      const session = sessionFor(db, users[role].id);
      let response;

      if (testCase.method === 'GET') {
        response = await app.inject({
          method: 'GET',
          url: testCase.url,
          headers: { cookie: cookieFor(session) },
        });
      } else {
        response = await post(app, {
          url: testCase.url,
          cookie: cookieWithCsrf(session),
          csrf: session.csrfToken,
          payload: testCase.payload,
        });
      }

      const allowed = hasPermission(role, permission);
      if (allowed) {
        assert.notEqual(response.statusCode, 403, `${role} should reach ${testCase.method} ${testCase.url}`);
      } else {
        assert.equal(response.statusCode, 403, `${role} must be denied ${testCase.method} ${testCase.url}`);
      }
    }
  }
});

test('authenticated-only routes accept all roles but not anonymous users', async (t) => {
  const { app, db } = makeTestApp(t);

  for (const [username, role] of [
    ['owner', 'owner'],
    ['accounts', 'accounts'],
    ['manager', 'manager'],
  ]) {
    const user = await createTestUser(db, { username, role });
    const session = sessionFor(db, user.id);

    const page = await app.inject({ method: 'GET', url: '/change-password', headers: { cookie: cookieFor(session) } });
    assert.equal(page.statusCode, 200, `${role} can open change-password`);

    const logout = await post(app, {
      url: '/logout',
      cookie: cookieWithCsrf(session),
      csrf: session.csrfToken,
    });
    assert.equal(logout.statusCode, 302, `${role} can log out`);
  }

  for (const url of [
    '/change-password',
    '/users',
    '/audit',
    '/',
    '/attendance',
    '/attendance/month',
    '/payroll',
    '/payroll/2026-11',
    '/settings',
  ]) {
    const anonymous = await app.inject({ method: 'GET', url });
    assert.equal(anonymous.statusCode, 302, `anonymous ${url}`);
    assert.equal(anonymous.headers.location, '/login');
  }

  const anonymousPost = await post(app, { url: '/users', payload: {} });
  assert.ok([401, 403].includes(anonymousPost.statusCode), 'anonymous POST is refused');

  const anonymousLogout = await post(app, { url: '/logout' });
  assert.ok([401, 403].includes(anonymousLogout.statusCode), 'anonymous logout is refused');
});

test('disabled and expired sessions fail the matrix checks', async (t) => {
  const { app, db } = makeTestApp(t);

  const disabled = await createTestUser(db, { username: 'disabled', role: 'manager', isActive: false });
  const disabledSession = sessionFor(db, disabled.id);
  let response = await app.inject({ method: 'GET', url: '/', headers: { cookie: cookieFor(disabledSession) } });
  assert.equal(response.statusCode, 302);
  assert.equal(response.headers.location, '/login');

  const expired = await createTestUser(db, { username: 'expired', role: 'manager' });
  const expiredSession = sessionFor(db, expired.id);
  db.prepare("UPDATE sessions SET expires_at = strftime('%Y-%m-%dT%H:%M:%SZ','now','-1 minute')").run();
  response = await app.inject({ method: 'GET', url: '/', headers: { cookie: cookieFor(expiredSession) } });
  assert.equal(response.statusCode, 302);
  assert.equal(response.headers.location, '/login');
});
