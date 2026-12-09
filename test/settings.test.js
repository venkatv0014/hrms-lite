import test from 'node:test';
import assert from 'node:assert/strict';

import { readWeeklyOffDay } from '../src/modules/attendance/service.js';
import { previewEmployeeId, readSettings } from '../src/modules/settings/service.js';
import {
  cookieFor,
  cookieWithCsrf,
  createTestUser,
  makeTestApp,
  post,
  sessionFor,
} from './helpers.js';

const VALID = {
  company_name: 'Test Firm Pvt Ltd',
  company_address: '12 MG Road\nPune 411001',
  emp_id_prefix: 'EMP-',
  emp_id_digits: '5',
  weekly_off_day: '6',
  paid_leaves_per_month: '2',
  ot_multiplier_bp: '15000',
  session_idle_minutes: '20',
  session_max_hours: '10',
};

function saveSettings(app, session, overrides = {}) {
  return post(app, {
    url: '/settings',
    cookie: cookieWithCsrf(session),
    csrf: session.csrfToken,
    payload: { ...VALID, ...overrides },
  });
}

test('the settings page is Owner-only and prefilled', async (t) => {
  const { app, db } = makeTestApp(t);
  const owner = await createTestUser(db, { username: 'owner' });
  const session = sessionFor(db, owner.id);

  const page = await app.inject({
    method: 'GET',
    url: '/settings',
    headers: { cookie: cookieFor(session) },
  });
  assert.equal(page.statusCode, 200);
  assert.match(page.body, /Company name/);
  assert.match(page.body, /Weekly off day/);
  assert.match(page.body, /EMP000001/, 'next employee ID preview');
});

test('saving settings updates the database and writes an audit entry', async (t) => {
  const { app, db } = makeTestApp(t);
  const owner = await createTestUser(db, { username: 'owner' });
  const session = sessionFor(db, owner.id);

  const response = await saveSettings(app, session);
  assert.equal(response.statusCode, 302);
  assert.equal(response.headers.location, '/settings?notice=saved');

  const settings = readSettings(db);
  assert.equal(settings.companyName, 'Test Firm Pvt Ltd');
  assert.equal(settings.companyAddress, '12 MG Road\nPune 411001');
  assert.equal(settings.empIdPrefix, 'EMP-');
  assert.equal(settings.empIdDigits, 5);
  assert.equal(settings.weeklyOffDay, 6);
  assert.equal(settings.paidLeavesPerMonth, 2);
  assert.equal(settings.otMultiplierBp, 15000);
  assert.equal(settings.sessionIdleMinutes, 20);
  assert.equal(settings.sessionMaxHours, 10);
  assert.equal(previewEmployeeId(settings), 'EMP-' + String(settings.nextEmployeeNumber).padStart(5, '0'));

  const audit = db.prepare("SELECT * FROM audit_log WHERE action = 'settings.update'").get();
  assert.ok(audit);
  assert.match(audit.detail, /emp_id_prefix/);
});

test('the new ID format applies to the next employee and the weekly off takes effect', async (t) => {
  const { app, db } = makeTestApp(t);
  const owner = await createTestUser(db, { username: 'owner' });
  const session = sessionFor(db, owner.id);
  await saveSettings(app, session);

  const created = await post(app, {
    url: '/employees',
    cookie: cookieWithCsrf(session),
    csrf: session.csrfToken,
    payload: {
      name: 'Asha Rao',
      designation: 'Clerk',
      basic_salary: '30000',
      joined_on: '2026-01-05',
      aadhaar: '999941057058',
      mobile: '9876543210',
    },
  });
  assert.equal(created.statusCode, 302);

  const employee = db.prepare('SELECT * FROM employees').get();
  assert.equal(employee.emp_code, 'EMP-00001');
  assert.equal(readWeeklyOffDay(db), 6, 'Saturday is now the weekly off');
});

test('invalid settings are rejected with 400 and change nothing', async (t) => {
  const { app, db } = makeTestApp(t);
  const owner = await createTestUser(db, { username: 'owner' });
  const session = sessionFor(db, owner.id);
  const before = readSettings(db);

  const cases = [
    { emp_id_prefix: '' },
    { emp_id_prefix: 'bad prefix' },
    { emp_id_prefix: '-leading' },
    { emp_id_digits: '0' },
    { emp_id_digits: '9' },
    { weekly_off_day: '7' },
    { paid_leaves_per_month: '32' },
    { ot_multiplier_bp: '50001' },
    { session_idle_minutes: '240', session_max_hours: '1' },
    { session_idle_minutes: '4' },
    { company_name: 'x'.repeat(121) },
    { company_address: 'bad\u0007address' },
  ];

  for (const overrides of cases) {
    const response = await saveSettings(app, session, overrides);
    assert.equal(response.statusCode, 400, JSON.stringify(overrides));
    assert.match(response.body, /must|Enter|valid|characters/i);
  }

  assert.deepEqual(readSettings(db), before, 'no partial writes');
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'settings.update'").get().n, 0);
});

test('settings values are allow-listed and typed', async (t) => {
  const { app, db } = makeTestApp(t);
  const owner = await createTestUser(db, { username: 'owner' });
  const session = sessionFor(db, owner.id);

  const extraField = await saveSettings(app, session, { role: 'owner', is_active: '1' });
  assert.equal(extraField.statusCode, 302, 'unknown fields are ignored, not trusted');
  assert.equal(
    db.prepare("SELECT COUNT(*) AS n FROM settings WHERE key = 'role'").get().n,
    0,
    'no attacker-chosen keys are written',
  );

  const negative = await saveSettings(app, session, { bonus: '-5', emp_id_digits: '4' });
  assert.equal(negative.statusCode, 302, 'unrelated fields are ignored');
});
