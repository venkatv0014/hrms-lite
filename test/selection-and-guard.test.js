// Row selection on the day sheet, and the "database is behind the code" guard.
import test from 'node:test';
import assert from 'node:assert/strict';

import { openDatabase } from '../src/db/connection.js';
import { migrate, pendingMigrations } from '../src/db/migrate.js';
import { cookieFor, createTestEmployee, createTestUser, makeTestApp, sessionFor } from './helpers.js';

test('the day sheet has a select-all box, one box per employee and the bulk buttons', async (t) => {
  const { app, db } = makeTestApp(t);
  const owner = await createTestUser(db, { username: 'owner' });
  createTestEmployee(db, { name: 'Asha Rao' });
  createTestEmployee(db, { name: 'Ravi Kumar' });

  const page = await app.inject({ method: 'GET', url: '/attendance/day?date=2026-11-04', headers: { cookie: cookieFor(sessionFor(db, owner.id)) } });
  assert.equal(page.statusCode, 200);
  assert.match(page.body, /data-select-all/);
  assert.equal((page.body.match(/data-select-row/g) ?? []).length, 2);
  for (const attr of ['data-bulk-main="present"', 'data-bulk-main="leave"', 'data-bulk-main="holiday"', 'data-bulk-main="weekly_off"', 'data-bulk-sub="ot_half"', 'data-bulk-sub="half_day"', 'data-bulk-sub=""']) {
    assert.ok(page.body.includes(attr), attr);
  }

  // A finalized month is read-only: no tick boxes, no bulk bar.
  db.prepare("INSERT INTO payroll_runs (month, status) VALUES ('2026-11', 'finalized')").run();
  const locked = await app.inject({ method: 'GET', url: '/attendance/day?date=2026-11-04', headers: { cookie: cookieFor(sessionFor(db, owner.id)) } });
  assert.doesNotMatch(locked.body, /data-select-all/);
  assert.doesNotMatch(locked.body, /data-bulk-bar/);
});

test('pendingMigrations lists what a database is missing, and is empty once migrated', () => {
  const db = openDatabase({ dbPath: ':memory:' });
  assert.ok(pendingMigrations(db).length >= 10);
  migrate(db);
  assert.deepEqual(pendingMigrations(db), []);

  // An older database (everything except the newest file) is reported as behind.
  db.prepare("DELETE FROM schema_migrations WHERE name = '010_employee_left_on.sql'").run();
  assert.deepEqual(pendingMigrations(db), ['010_employee_left_on.sql']);
  db.close();
});
