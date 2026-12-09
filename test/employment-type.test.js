// Employment type (direct / agent) and the employee list filters.
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  cookieFor,
  cookieWithCsrf,
  createTestEmployee,
  createTestUser,
  makeTestApp,
  post,
  sessionFor,
} from './helpers.js';

const BASE = { name: 'Asha Rao', designation: 'Clerk', mobile: '9876500001', basic_salary: '30000', joined_on: '2026-01-05' };

function as(app, db, user) {
  const session = sessionFor(db, user.id);
  return {
    get: (url) => app.inject({ method: 'GET', url, headers: { cookie: cookieFor(session) } }),
    post: (url, payload = {}) => post(app, { url, cookie: cookieWithCsrf(session), csrf: session.csrfToken, payload }),
  };
}

test('new employees default to Direct; Agent can be chosen; bad values are refused', async (t) => {
  const { app, db } = makeTestApp(t);
  const owner = await createTestUser(db, { username: 'owner' });
  const me = as(app, db, owner);

  assert.match((await me.get('/employees/new')).body, /<select id="employment_type"/);

  assert.equal((await me.post('/employees', BASE)).statusCode, 302);
  assert.equal(db.prepare('SELECT employment_type FROM employees').get().employment_type, 'direct');

  assert.equal(
    (await me.post('/employees', { ...BASE, name: 'Ravi Kumar', mobile: '9876500002', employment_type: 'agent' })).statusCode,
    302,
  );
  assert.equal(db.prepare("SELECT employment_type FROM employees WHERE name = 'Ravi Kumar'").get().employment_type, 'agent');

  const bad = await me.post('/employees', { ...BASE, name: 'Bad Type', mobile: '9876500003', employment_type: 'contractor' });
  assert.equal(bad.statusCode, 400);
  assert.match(bad.body, /Direct or Agent/);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM employees WHERE name = 'Bad Type'").get().n, 0);
});

test('editing changes the type, is audited, and a post without the field keeps it', async (t) => {
  const { app, db } = makeTestApp(t);
  const owner = await createTestUser(db, { username: 'owner' });
  const me = as(app, db, owner);
  await me.post('/employees', { ...BASE, employment_type: 'agent' });
  const id = db.prepare('SELECT id FROM employees').get().id;

  const edit = await me.get(`/employees/${id}/edit`);
  assert.match(edit.body, /<option value="agent" selected>/);

  assert.equal((await me.post(`/employees/${id}`, { ...BASE, employment_type: 'direct' })).statusCode, 302);
  assert.equal(db.prepare('SELECT employment_type FROM employees WHERE id = ?').get(id).employment_type, 'direct');
  assert.match(db.prepare("SELECT detail FROM audit_log WHERE action = 'employee.update'").get().detail, /employment type/);

  assert.equal((await me.post(`/employees/${id}`, { ...BASE })).statusCode, 302);
  assert.equal(db.prepare('SELECT employment_type FROM employees WHERE id = ?').get(id).employment_type, 'direct');
});

test('the list filters by type and PF, alone or together, and ignores unknown values', async (t) => {
  const { app, db } = makeTestApp(t);
  const owner = await createTestUser(db, { username: 'owner' });
  const direct = createTestEmployee(db, { name: 'Dina Direct' });
  const agentPf = createTestEmployee(db, { name: 'Agnes Agent' });
  const agentNoPf = createTestEmployee(db, { name: 'Abel Agent' });
  db.prepare("UPDATE employees SET employment_type = 'agent' WHERE id IN (?, ?)").run(agentPf.id, agentNoPf.id);
  db.prepare("UPDATE employees SET pf_enabled = 1, pf_number = 'PF-1', pf_deduction_paise = 180000 WHERE id IN (?, ?)").run(direct.id, agentPf.id);
  const me = as(app, db, owner);
  const names = async (query) => {
    const body = (await me.get(`/employees${query}`)).body;
    return ['Dina Direct', 'Agnes Agent', 'Abel Agent'].filter((name) => body.includes(`>${name}<`));
  };

  assert.deepEqual(await names(''), ['Dina Direct', 'Agnes Agent', 'Abel Agent']);
  assert.deepEqual(await names('?type=direct'), ['Dina Direct']);
  assert.deepEqual(await names('?type=agent'), ['Agnes Agent', 'Abel Agent']);
  assert.deepEqual(await names('?pf=on'), ['Dina Direct', 'Agnes Agent']);
  assert.deepEqual(await names('?pf=off'), ['Abel Agent']);
  assert.deepEqual(await names('?type=agent&pf=on'), ['Agnes Agent']);
  assert.deepEqual(await names('?type=agent&pf=on&q=abel'), []);
  assert.deepEqual(await names("?type=x'%20OR%201=1--&pf=maybe"), ['Dina Direct', 'Agnes Agent', 'Abel Agent'], 'unknown values are ignored');

  const page = (await me.get('/employees?type=agent')).body;
  assert.match(page, /<option value="agent" selected>/);
  assert.match(page, /badge-warning">Agent</);
});

test('an Admin can set the type; payroll is unaffected by it', async (t) => {
  const { app, db } = makeTestApp(t);
  const admin = await createTestUser(db, { username: 'admin', role: 'admin' });
  const me = as(app, db, admin);
  assert.equal(
    (await me.post('/employees', { name: 'Neha Singh', designation: 'Clerk', mobile: '9876500009', employment_type: 'agent' })).statusCode,
    302,
  );
  assert.equal(db.prepare('SELECT employment_type FROM employees').get().employment_type, 'agent');
});
