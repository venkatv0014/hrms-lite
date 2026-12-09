import test from 'node:test';
import assert from 'node:assert/strict';

import { todayIso } from '../src/lib/dates.js';
import { listEmployees } from '../src/modules/employees/service.js';
import {
  cookieFor,
  cookieWithCsrf,
  createTestUser,
  makeTestApp,
  post,
  sessionFor,
} from './helpers.js';

const AADHAAR_ASHA = '999941057058'; // Verhoeff-valid test numbers, not real people
const AADHAAR_RAVI = '234123412346';
const AADHAAR_MEERA = '555123456781';
const AADHAAR_VIKRAM = '777654321096';

const NEW_EMPLOYEE = {
  name: 'Asha Rao',
  designation: 'Clerk',
  basic_salary: '45000.00',
  joined_on: '2026-01-05',
  aadhaar: AADHAAR_ASHA,
  mobile: '9876543210',
};

function addEmployee(app, session, overrides = {}) {
  return post(app, {
    url: '/employees',
    cookie: cookieWithCsrf(session),
    csrf: session.csrfToken,
    payload: { ...NEW_EMPLOYEE, ...overrides },
  });
}

function employees(db) {
  return db.prepare('SELECT * FROM employees ORDER BY id').all();
}

function auditActions(db) {
  return db.prepare('SELECT action FROM audit_log ORDER BY id').all().map((row) => row.action);
}

test('first employee gets EMP000001; IDs increment and are never reused', async (t) => {
  const { app, db } = makeTestApp(t);
  const owner = await createTestUser(db, { username: 'owner' });
  const session = sessionFor(db, owner.id);

  const first = await addEmployee(app, session);
  assert.equal(first.statusCode, 302);
  assert.equal(first.headers.location, '/employees?notice=employee-created');
  assert.equal(employees(db)[0].emp_code, 'EMP000001');

  await addEmployee(app, session, { name: 'Ravi Kumar', aadhaar: AADHAAR_RAVI });
  const second = employees(db)[1];
  assert.equal(second.emp_code, 'EMP000002');

  const archived = await post(app, {
    url: `/employees/${second.id}/archive`,
    cookie: cookieWithCsrf(session),
    csrf: session.csrfToken,
  });
  assert.equal(archived.statusCode, 302);

  await addEmployee(app, session, { name: 'Meera Shah', aadhaar: AADHAAR_MEERA });
  const third = employees(db)[2];
  assert.equal(third.emp_code, 'EMP000003', 'the archived ID is not reused');

  db.prepare("UPDATE settings SET value = ? WHERE key = 'emp_id_prefix'").run('EMP-');
  db.prepare("UPDATE settings SET value = ? WHERE key = 'emp_id_digits'").run('5');
  db.prepare("UPDATE settings SET value = ? WHERE key = 'emp_id_next'").run('42');

  await addEmployee(app, session, { name: 'Vikram Joshi', aadhaar: AADHAAR_VIKRAM });
  assert.equal(employees(db)[3].emp_code, 'EMP-00042', 'ID settings drive the next code');
  assert.equal(db.prepare("SELECT value FROM settings WHERE key = 'emp_id_next'").get().value, '43');
});

test('Aadhaar is encrypted at rest, masked in the list and never stored in plain text', async (t) => {
  const { app, db } = makeTestApp(t);
  const owner = await createTestUser(db, { username: 'owner' });
  const session = sessionFor(db, owner.id);

  await addEmployee(app, session);
  const row = employees(db)[0];

  assert.ok(Buffer.isBuffer(row.aadhaar_enc));
  assert.ok(row.aadhaar_enc.length > 28, 'iv + tag + ciphertext');
  assert.equal(row.aadhaar_last4, '7058');
  assert.match(row.aadhaar_hash, /^[a-f0-9]{64}$/);
  assert.notEqual(row.aadhaar_hash, AADHAAR_ASHA);
  assert.ok(!JSON.stringify(row).includes(AADHAAR_ASHA), 'no plain Aadhaar in the row');
  assert.ok(!row.aadhaar_enc.toString('latin1').includes(AADHAAR_ASHA), 'no plain Aadhaar in the blob');

  const list = await app.inject({
    method: 'GET',
    url: '/employees',
    headers: { cookie: cookieFor(session) },
  });
  assert.equal(list.statusCode, 200);
  assert.doesNotMatch(list.body, new RegExp(AADHAAR_ASHA));
  assert.match(list.body, /₹45,000\.00/);

  const edit = await app.inject({
    method: 'GET',
    url: `/employees/${row.id}/edit`,
    headers: { cookie: cookieFor(session) },
  });
  assert.equal(edit.statusCode, 200);
  assert.match(edit.body, /XXXX XXXX 7058/);
  assert.doesNotMatch(edit.body, new RegExp(AADHAAR_ASHA));
});

test('Manager sees the directory but no salary values; Accounts does see them', async (t) => {
  const { app, db } = makeTestApp(t);
  const owner = await createTestUser(db, { username: 'owner' });
  const manager = await createTestUser(db, { username: 'manager', role: 'manager' });
  const accounts = await createTestUser(db, { username: 'accounts', role: 'accounts' });

  await addEmployee(app, sessionFor(db, owner.id));

  const managerPage = await app.inject({
    method: 'GET',
    url: '/employees',
    headers: { cookie: cookieFor(sessionFor(db, manager.id)) },
  });
  // Owner decision 2026-11-17: the Manager has no access to the directory at all.
  assert.equal(managerPage.statusCode, 403);
  assert.doesNotMatch(managerPage.body, /Asha Rao/);
  assert.doesNotMatch(managerPage.body, /45,000/);

  // Field-level filtering still lives in the service: no salary or PF amount without the flag.
  const plain = listEmployees(db, { status: 'active' })[0];
  assert.equal(plain.basicSalaryPaise, undefined);
  assert.equal(plain.pfDeductionPaise, undefined);

  const accountsPage = await app.inject({
    method: 'GET',
    url: '/employees',
    headers: { cookie: cookieFor(sessionFor(db, accounts.id)) },
  });
  assert.equal(accountsPage.statusCode, 200);
  assert.match(accountsPage.body, /Basic pay/i);
  assert.match(accountsPage.body, /₹45,000\.00/);

  for (const url of ['/employees/new', '/employees/1/edit', '/employees/archived']) {
    for (const user of [manager, accounts]) {
      const denied = await app.inject({
        method: 'GET',
        url,
        headers: { cookie: cookieFor(sessionFor(db, user.id)) },
      });
      assert.equal(denied.statusCode, 403, `${user.role} must not reach ${url}`);
    }
  }
});

test('invalid and duplicate Aadhaar numbers are rejected', async (t) => {
  const { app, db } = makeTestApp(t);
  const owner = await createTestUser(db, { username: 'owner' });
  const session = sessionFor(db, owner.id);

  const invalid = await addEmployee(app, session, { aadhaar: '999941057059' });
  assert.equal(invalid.statusCode, 400);
  assert.match(invalid.body, /valid 12-digit Aadhaar/i);
  assert.equal(employees(db).length, 0);

  // Aadhaar is optional: blank is accepted and stores no Aadhaar data.
  const optional = await addEmployee(app, session, { name: 'No Aadhaar', aadhaar: '' });
  assert.equal(optional.statusCode, 302);
  const [stored] = employees(db);
  assert.equal(stored.aadhaar_enc, null);
  assert.equal(stored.aadhaar_hash, null);
  assert.equal(stored.aadhaar_last4, null);
  const second = await addEmployee(app, session, { name: 'No Aadhaar 2', aadhaar: '' });
  assert.equal(second.statusCode, 302, 'several employees may have no Aadhaar');
  db.prepare('DELETE FROM employees').run();

  const first = await addEmployee(app, session);
  assert.equal(first.statusCode, 302);

  const duplicate = await addEmployee(app, session, {
    name: 'Someone Else',
    aadhaar: '9999 4105 7058',
  });
  assert.equal(duplicate.statusCode, 400);
  assert.match(duplicate.body, /already registered/i);
  assert.equal(employees(db).length, 1);
});

test('mobile is required and validated; address is optional', async (t) => {
  const { app, db } = makeTestApp(t);
  const owner = await createTestUser(db, { username: 'owner' });
  const session = sessionFor(db, owner.id);

  for (const mobile of ['', '12345', '5876543210', '98765abcde', '98765432100']) {
    const bad = await addEmployee(app, session, { mobile });
    assert.equal(bad.statusCode, 400, `mobile ${JSON.stringify(mobile)} must be rejected`);
    assert.match(bad.body, /10-digit mobile/i);
  }
  assert.equal(employees(db).length, 0);

  const ok = await addEmployee(app, session, { mobile: '+91 98765-43210', address: 'Flat 4,\n  MG Road' });
  assert.equal(ok.statusCode, 302);
  const [row] = employees(db);
  assert.equal(row.mobile, '9876543210');
  assert.equal(row.address, 'Flat 4, MG Road');

  const noAddress = await addEmployee(app, session, { name: 'Plain Person', aadhaar: '', address: '' });
  assert.equal(noAddress.statusCode, 302);
  assert.equal(employees(db)[1].address, null);

  const long = await addEmployee(app, session, { name: 'Long Addr', aadhaar: '', address: 'x'.repeat(301) });
  assert.equal(long.statusCode, 400);
});

test('other employee fields are validated', async (t) => {
  const { app, db } = makeTestApp(t);
  const owner = await createTestUser(db, { username: 'owner' });
  const session = sessionFor(db, owner.id);

  const badSalary = await addEmployee(app, session, { basic_salary: '12.345' });
  assert.equal(badSalary.statusCode, 400);
  assert.match(badSalary.body, /amount/i);

  const tooBig = await addEmployee(app, session, { basic_salary: '10000000' });
  assert.equal(tooBig.statusCode, 400);
  assert.match(tooBig.body, /99,99,999\.99/);

  const badDate = await addEmployee(app, session, { joined_on: '2026-02-30' });
  assert.equal(badDate.statusCode, 400);
  assert.match(badDate.body, /joining date/i);

  const badName = await addEmployee(app, session, { name: 'A' });
  assert.equal(badName.statusCode, 400);
  assert.match(badName.body, /full name/i);

  assert.equal(employees(db).length, 0);

  const valid = await addEmployee(app, session, { joined_on: '' });
  assert.equal(valid.statusCode, 302);
  assert.equal(employees(db)[0].joined_on, todayIso(), 'blank joining date defaults to today');
});

test('a rejected form never echoes the entered Aadhaar back', async (t) => {
  const { app, db } = makeTestApp(t);
  const owner = await createTestUser(db, { username: 'owner' });
  const session = sessionFor(db, owner.id);

  const response = await addEmployee(app, session, { basic_salary: 'not-money' });

  assert.equal(response.statusCode, 400);
  assert.match(response.body, /Asha Rao/);
  assert.doesNotMatch(response.body, new RegExp(AADHAAR_ASHA));
});

test('archive removes from the active list but keeps the row; restore brings it back', async (t) => {
  const { app, db } = makeTestApp(t);
  const owner = await createTestUser(db, { username: 'owner' });
  const session = sessionFor(db, owner.id);

  await addEmployee(app, session);
  const [employee] = employees(db);

  const archived = await post(app, {
    url: `/employees/${employee.id}/archive`,
    cookie: cookieWithCsrf(session),
    csrf: session.csrfToken,
  });
  assert.equal(archived.statusCode, 302);
  assert.equal(archived.headers.location, '/employees?notice=employee-archived');

  const afterArchive = employees(db)[0];
  assert.equal(afterArchive.status, 'archived');
  assert.ok(afterArchive.archived_at);
  assert.equal(afterArchive.archived_by, owner.id);

  const activeList = await app.inject({
    method: 'GET',
    url: '/employees',
    headers: { cookie: cookieFor(session) },
  });
  assert.doesNotMatch(activeList.body, /Asha Rao/);

  const archivedList = await app.inject({
    method: 'GET',
    url: '/employees/archived',
    headers: { cookie: cookieFor(session) },
  });
  assert.equal(archivedList.statusCode, 200);
  assert.match(archivedList.body, /Asha Rao/);
  assert.match(archivedList.body, /Restore/);

  const restored = await post(app, {
    url: `/employees/${employee.id}/restore`,
    cookie: cookieWithCsrf(session),
    csrf: session.csrfToken,
  });
  assert.equal(restored.statusCode, 302);
  assert.equal(restored.headers.location, '/employees/archived?notice=employee-restored');
  assert.equal(employees(db)[0].status, 'active');
  assert.equal(employees(db)[0].archived_at, null);

  const actions = auditActions(db);
  assert.deepEqual(actions, ['employee.create', 'employee.archive', 'employee.restore']);
});

test('search matches name and employee ID, and escapes LIKE wildcards', async (t) => {
  const { app, db } = makeTestApp(t);
  const owner = await createTestUser(db, { username: 'owner' });
  const session = sessionFor(db, owner.id);

  await addEmployee(app, session, { name: 'Asha Rao' });
  await addEmployee(app, session, { name: 'Percent % Person', aadhaar: AADHAAR_RAVI });
  await addEmployee(app, session, { name: 'Under_score Name', aadhaar: AADHAAR_MEERA });

  async function search(term) {
    const response = await app.inject({
      method: 'GET',
      url: `/employees?q=${encodeURIComponent(term)}`,
      headers: { cookie: cookieFor(session) },
    });
    assert.equal(response.statusCode, 200);
    return response.body;
  }

  assert.match(await search('asha'), /Asha Rao/);
  assert.doesNotMatch(await search('asha'), /Percent/);
  assert.match(await search('EMP000002'), /Percent % Person/);
  assert.doesNotMatch(await search('EMP000002'), /Asha Rao/);

  const percent = await search('%');
  assert.match(percent, /Percent % Person/);
  assert.doesNotMatch(percent, /Asha Rao/, '% is treated as a literal, not a wildcard');

  const underscore = await search('_');
  assert.match(underscore, /Under_score Name/);
  assert.doesNotMatch(underscore, /Asha Rao/);
});

test('editing updates fields and optionally replaces the Aadhaar', async (t) => {
  const { app, db } = makeTestApp(t);
  const owner = await createTestUser(db, { username: 'owner' });
  const session = sessionFor(db, owner.id);
  await addEmployee(app, session);
  const before = employees(db)[0];

  const updated = await post(app, {
    url: `/employees/${before.id}`,
    cookie: cookieWithCsrf(session),
    csrf: session.csrfToken,
    payload: {
      name: 'Asha R. Rao',
      designation: 'Senior Clerk',
      basic_salary: '52000.50',
      joined_on: '2026-01-06',
      aadhaar: '',
      mobile: '9123456780',
      address: 'Flat 4, MG Road',
    },
  });
  assert.equal(updated.statusCode, 302);
  assert.equal(employees(db)[0].mobile, '9123456780');
  assert.equal(employees(db)[0].address, 'Flat 4, MG Road');

  let row = employees(db)[0];
  assert.equal(row.name, 'Asha R. Rao');
  assert.equal(row.designation, 'Senior Clerk');
  assert.equal(row.basic_salary_paise, 5_200_050);
  assert.equal(row.joined_on, '2026-01-06');
  assert.equal(row.aadhaar_hash, before.aadhaar_hash, 'blank Aadhaar keeps the existing number');
  assert.equal(row.aadhaar_last4, '7058');

  const replaced = await post(app, {
    url: `/employees/${before.id}`,
    cookie: cookieWithCsrf(session),
    csrf: session.csrfToken,
    payload: {
      name: 'Asha R. Rao',
      designation: 'Senior Clerk',
      basic_salary: '52000.50',
      joined_on: '2026-01-06',
      aadhaar: AADHAAR_MEERA,
      mobile: '9123456780',
      address: 'Flat 4, MG Road',
    },
  });
  assert.equal(replaced.statusCode, 302);

  row = employees(db)[0];
  assert.notEqual(row.aadhaar_hash, before.aadhaar_hash);
  assert.equal(row.aadhaar_last4, '6781');

  const audit = db.prepare("SELECT detail FROM audit_log WHERE action = 'employee.update' ORDER BY id").all();
  assert.equal(audit.length, 2);
  assert.ok(audit.every((entry) => !entry.detail.includes(AADHAAR_MEERA)));
  assert.match(audit[1].detail, /Aadhaar/);

  const missing = await post(app, {
    url: '/employees/9999',
    cookie: cookieWithCsrf(session),
    csrf: session.csrfToken,
    payload: NEW_EMPLOYEE,
  });
  assert.equal(missing.statusCode, 404);
});

test('Aadhaar reveal is Owner-only, audited, and shows the full number once', async (t) => {
  const { app, db } = makeTestApp(t);
  const owner = await createTestUser(db, { username: 'owner' });
  const accounts = await createTestUser(db, { username: 'accounts', role: 'accounts' });
  const manager = await createTestUser(db, { username: 'manager', role: 'manager' });

  await addEmployee(app, sessionFor(db, owner.id));
  const [employee] = employees(db);

  for (const user of [accounts, manager]) {
    const session = sessionFor(db, user.id);
    const denied = await post(app, {
      url: `/employees/${employee.id}/reveal-aadhaar`,
      cookie: cookieWithCsrf(session),
      csrf: session.csrfToken,
    });
    assert.equal(denied.statusCode, 403, `${user.role} must not reveal Aadhaar`);
  }

  const ownerSession = sessionFor(db, owner.id);
  const revealed = await post(app, {
    url: `/employees/${employee.id}/reveal-aadhaar`,
    cookie: cookieWithCsrf(ownerSession),
    csrf: ownerSession.csrfToken,
  });
  assert.equal(revealed.statusCode, 200);
  assert.match(revealed.body, /9999 4105 7058/);
  assert.equal(revealed.headers['cache-control'], 'no-store');

  const audit = db
    .prepare("SELECT * FROM audit_log WHERE action = 'employee.reveal_aadhaar'")
    .all();
  assert.equal(audit.length, 1);
  assert.match(audit[0].detail, /EMP000001/);
  assert.ok(!audit[0].detail.includes(AADHAAR_ASHA));

  const missing = await post(app, {
    url: '/employees/9999/reveal-aadhaar',
    cookie: cookieWithCsrf(ownerSession),
    csrf: ownerSession.csrfToken,
  });
  assert.equal(missing.statusCode, 404);
});

/* ------------------------------------------------------------------ */
/* Provident Fund (Owner request 2026-11-17)                           */
/* ------------------------------------------------------------------ */

test('PF is off by default and stores nothing when switched off', async (t) => {
  const { app, db } = makeTestApp(t);
  const owner = await createTestUser(db, { username: 'owner' });
  const session = sessionFor(db, owner.id);

  const response = await addEmployee(app, session, { pf_number: 'IGNORED/123', pf_amount: '999' });
  assert.equal(response.statusCode, 302);

  const row = employees(db)[0];
  assert.equal(row.pf_enabled, 0);
  assert.equal(row.pf_number, null, 'PF fields are ignored while PF is off');
  assert.equal(row.pf_deduction_paise, 0);
});

test('PF on needs a PF number and a deduction amount, and both are stored', async (t) => {
  const { app, db } = makeTestApp(t);
  const owner = await createTestUser(db, { username: 'owner' });
  const session = sessionFor(db, owner.id);

  const noNumber = await addEmployee(app, session, { pf_enabled: '1', pf_amount: '1800' });
  assert.equal(noNumber.statusCode, 400);
  assert.match(noNumber.body, /PF number/);

  const noAmount = await addEmployee(app, session, { pf_enabled: '1', pf_number: 'MH/BAN/001' });
  assert.equal(noAmount.statusCode, 400);

  const zeroAmount = await addEmployee(app, session, { pf_enabled: '1', pf_number: 'MH/BAN/001', pf_amount: '0' });
  assert.equal(zeroAmount.statusCode, 400);
  assert.match(zeroAmount.body, /more than zero/);

  const tooMuch = await addEmployee(app, session, { pf_enabled: '1', pf_number: 'MH/BAN/001', pf_amount: '50000' });
  assert.equal(tooMuch.statusCode, 400);
  assert.match(tooMuch.body, /cannot be more than the basic/);

  const badNumber = await addEmployee(app, session, { pf_enabled: '1', pf_number: '<b>', pf_amount: '1800' });
  assert.equal(badNumber.statusCode, 400);
  assert.equal(employees(db).length, 0, 'nothing was created by the rejected forms');

  const ok = await addEmployee(app, session, { pf_enabled: '1', pf_number: 'mh/ban/0012345', pf_amount: '1800.50' });
  assert.equal(ok.statusCode, 302);
  const row = employees(db)[0];
  assert.equal(row.pf_enabled, 1);
  assert.equal(row.pf_number, 'MH/BAN/0012345');
  assert.equal(row.pf_deduction_paise, 180_050);
});

test('a PF number cannot be shared; switching PF off keeps the saved details', async (t) => {
  const { app, db } = makeTestApp(t);
  const owner = await createTestUser(db, { username: 'owner' });
  const session = sessionFor(db, owner.id);

  await addEmployee(app, session, { pf_enabled: '1', pf_number: 'PF-1001', pf_amount: '1800' });
  const duplicate = await addEmployee(app, session, {
    name: 'Ravi Kumar',
    aadhaar: AADHAAR_RAVI,
    pf_enabled: '1',
    pf_number: 'pf-1001',
    pf_amount: '1800',
  });
  assert.equal(duplicate.statusCode, 400);
  assert.match(duplicate.body, /already used/);

  const employee = employees(db)[0];
  const off = await post(app, {
    url: `/employees/${employee.id}`,
    cookie: cookieWithCsrf(session),
    csrf: session.csrfToken,
    payload: { ...NEW_EMPLOYEE, aadhaar: '' },
  });
  assert.equal(off.statusCode, 302);
  const after = employees(db)[0];
  assert.equal(after.pf_enabled, 0);
  assert.equal(after.pf_number, 'PF-1001', 'details kept for when PF is switched on again');
  assert.equal(after.pf_deduction_paise, 180_000);
  assert.ok(auditActions(db).includes('employee.update'));
  const detail = db.prepare("SELECT detail FROM audit_log WHERE action = 'employee.update'").get().detail;
  assert.match(detail, /PF switched off/);
});

test('the employee list and edit form show PF; the amount needs the salary permission', async (t) => {
  const { app, db } = makeTestApp(t);
  const owner = await createTestUser(db, { username: 'owner' });
  const accounts = await createTestUser(db, { username: 'accounts', role: 'accounts' });
  await addEmployee(app, sessionFor(db, owner.id), { pf_enabled: '1', pf_number: 'PF-77', pf_amount: '1800' });

  const list = await app.inject({
    method: 'GET',
    url: '/employees',
    headers: { cookie: cookieFor(sessionFor(db, accounts.id)) },
  });
  assert.match(list.body, /₹1,800\.00/);

  const edit = await app.inject({
    method: 'GET',
    url: `/employees/${employees(db)[0].id}/edit`,
    headers: { cookie: cookieFor(sessionFor(db, owner.id)) },
  });
  assert.match(edit.body, /name="pf_enabled" value="1" checked/);
  assert.match(edit.body, /value="PF-77"/);
  assert.match(edit.body, /value="1800\.00"/);
});
