// The revamped Payroll tab: one sheet for the month, tick-and-edit, three cards, one payslip link.
import test from 'node:test';
import assert from 'node:assert/strict';

import { dayOfWeek, monthDates } from '../src/lib/dates.js';
import {
  cookieFor,
  cookieWithCsrf,
  createTestEmployee,
  createTestUser,
  makeTestApp,
  post,
  sessionFor,
} from './helpers.js';

function as(app, db, user) {
  const session = sessionFor(db, user.id);
  return {
    get: (url) => app.inject({ method: 'GET', url, headers: { cookie: cookieFor(session) } }),
    post: (url, payload = {}) => {
      // Array values are sent as repeated keys, like several ticked checkboxes.
      const form = new URLSearchParams({ _csrf: session.csrfToken });
      for (const [key, value] of Object.entries(payload)) {
        for (const item of Array.isArray(value) ? value : [value]) form.append(key, String(item));
      }
      return app.inject({
        method: 'POST',
        url,
        headers: { 'content-type': 'application/x-www-form-urlencoded', origin: 'http://localhost', cookie: cookieWithCsrf(session) },
        payload: form.toString(),
      });
    },
  };
}

function fillMonth(db, employeeId, month) {
  for (const date of monthDates(month)) {
    if (dayOfWeek(date) === 0) continue;
    db.prepare("INSERT INTO attendance (employee_id, work_date, status) VALUES (?, ?, 'present') ON CONFLICT (employee_id, work_date) DO NOTHING").run(employeeId, date);
  }
}

async function setup(t) {
  const { app, db } = makeTestApp(t);
  const owner = await createTestUser(db, { username: 'owner' });
  const asha = createTestEmployee(db, { name: 'Asha Rao', empCode: 'EMP000001', basicSalaryPaise: 2_000_000 });
  const ravi = createTestEmployee(db, { name: 'Ravi Kumar', empCode: 'EMP000002', basicSalaryPaise: 3_000_000 });
  db.prepare("UPDATE employees SET pf_enabled = 1, pf_number = 'PF-1', pf_deduction_paise = 180000 WHERE id = ?").run(asha.id);
  for (const employee of [asha, ravi]) fillMonth(db, employee.id, '2026-11');
  return { app, db, owner, asha, ravi, me: as(app, db, owner) };
}

test('the sheet shows only three cards and a neat column per figure, with no clutter', async (t) => {
  const { me, db, asha } = await setup(t);
  db.prepare("DELETE FROM attendance WHERE employee_id = ? AND work_date = '2026-11-12'").run(asha.id); // an unmarked day

  const page = (await me.get('/payroll/2026-11')).body;
  assert.match(page, /Payroll · November 2026/);
  for (const card of ['Employees', 'Salary pending', 'Processed']) assert.match(page, new RegExp('stat-label">' + card));
  assert.equal((page.match(/class="stat /g) ?? []).length, 3, 'exactly three cards');
  for (const gone of ['Gross earnings', 'Net payable', 'Payroll checklist', 'Clear draft', 'Possible duplicates']) {
    assert.doesNotMatch(page, new RegExp(gone), gone);
  }
  for (const column of ['Employee', 'Basic', 'Days worked', 'Overtime', 'Bonus', 'Incentive', 'Leave cut', 'PF', 'Other deduction', 'Net pay', 'Payslip']) {
    assert.match(page, new RegExp('<th[^>]*>' + column + '</th>'), column);
  }
  // Basic pay is its own column, not squeezed under the name; no "PF" / "unmarked" badges either.
  assert.doesNotMatch(page, /EMP000001 · Basic/);
  assert.doesNotMatch(page, /badge[^>]*>\d+ unmarked</);
  assert.doesNotMatch(page, /badge[^>]*>PF</);
  assert.match(page, /₹20,000\.00/);
  assert.match(page, /₹1,800\.00/);
  // No per-row Review button; the month bar (picker, This month, Last month) is there.
  assert.doesNotMatch(page, />Review</);
  assert.match(page, /This month/);
  assert.match(page, /Last month/);
});

test('Edit selected: tick employees, edit just those, one save, net pay recalculated', async (t) => {
  const { me, db, asha, ravi } = await setup(t);

  const view = (await me.get('/payroll/2026-11')).body;
  assert.doesNotMatch(view, /name="bonus_/);
  // A checkbox column with select-all, and the Edit button sits right above the table.
  assert.match(view, /data-select-all/);
  assert.equal((view.match(/data-select-row/g) ?? []).length, 2);
  assert.match(view, new RegExp(`name="ids" value="${asha.id}" form="select-form"`));
  assert.match(view, /<form id="select-form" method="post" action="\/payroll\/2026-11\/select"/);
  assert.match(view, /name="action" value="edit"/);
  assert.match(view, /name="action" value="payslips"/);
  assert.match(view, /Edit selected/);
  assert.match(view, /Generate payslips/);
  assert.doesNotMatch(view, />Update</, 'no per-row payslip button any more');
  assert.doesNotMatch(view, />Generate</, 'no per-row payslip button any more');

  // Posting "Edit selected" redirects to the edit view of just the ticked employees.
  const picked = await me.post('/payroll/2026-11/select', { action: 'edit', ids: String(asha.id) });
  assert.equal(picked.statusCode, 302);
  assert.equal(picked.headers.location, `/payroll/2026-11?edit=1&ids=${asha.id}`);
  const nothing = await me.post('/payroll/2026-11/select', { action: 'edit' });
  assert.equal(nothing.statusCode, 400);
  assert.match(nothing.body, /Tick at least one employee first/);
  assert.equal((await me.post('/payroll/2026-11/select', { action: 'delete', ids: String(asha.id) })).statusCode, 404);

  // Nothing ticked: no edit mode.
  const none = await me.get('/payroll/2026-11?edit=1');
  assert.equal(none.statusCode, 400);
  assert.match(none.body, /Tick at least one employee/);

  // Only Asha ticked: inputs for Asha only; Ravi stays read-only.
  const one = (await me.get(`/payroll/2026-11?edit=1&ids=${asha.id}`)).body;
  for (const field of ['bonus', 'incentive', 'other', 'note']) {
    assert.match(one, new RegExp(`name="${field}_${asha.id}"`));
    assert.doesNotMatch(one, new RegExp(`name="${field}_${ravi.id}"`));
  }
  assert.doesNotMatch(one, /data-select-all/, 'no tick boxes while editing');

  // Both ticked.
  const edit = (await me.get(`/payroll/2026-11?edit=1&ids=${asha.id}&ids=${ravi.id}`)).body;
  for (const employee of [asha, ravi]) {
    for (const field of ['bonus', 'incentive', 'other', 'note']) assert.match(edit, new RegExp(`name="${field}_${employee.id}"`));
  }
  assert.match(edit, /Save &amp; calculate/);
  assert.match(edit, /action="\/payroll\/2026-11\/items"/);

  const saved = await me.post('/payroll/2026-11/items', {
    [`bonus_${asha.id}`]: '1000', [`incentive_${asha.id}`]: '500', [`other_${asha.id}`]: '200', [`note_${asha.id}`]: 'Festival',
    [`bonus_${ravi.id}`]: '0', [`incentive_${ravi.id}`]: '', [`other_${ravi.id}`]: '', [`note_${ravi.id}`]: '',
  });
  assert.equal(saved.statusCode, 302);
  assert.equal(saved.headers.location, '/payroll/2026-11?notice=adjusted');

  const items = db.prepare('SELECT * FROM payroll_items').all();
  assert.equal(items.length, 1, 'an untouched employee is not stored');
  assert.equal(items[0].bonus_paise, 100_000);
  assert.equal(items[0].adjustment_note, 'Festival');

  // Asha: 20,000 + 1,000 + 500 − 1,800 PF − 200 = 19,500; Ravi unchanged 30,000.
  const after = (await me.get('/payroll/2026-11')).body;
  assert.match(after, /₹19,500\.00/);
  assert.match(after, /₹30,000\.00/);
  assert.match(after, /₹49,500\.00/, 'total net pay');
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'payroll.adjust'").get().n, 1, 'one audit entry for the whole save');

  // Saving the same values again changes nothing.
  await me.post('/payroll/2026-11/items', { [`bonus_${asha.id}`]: '1000', [`incentive_${asha.id}`]: '500', [`other_${asha.id}`]: '200', [`note_${asha.id}`]: 'Festival' });
  assert.match(db.prepare("SELECT detail FROM audit_log WHERE action = 'payroll.adjust' ORDER BY id DESC").get().detail, /no changes/);
});

test('Edit-all rejects a bad amount for everyone, keeps what was typed, and respects the lock and roles', async (t) => {
  const { app, me, db, asha, ravi } = await setup(t);

  const bad = await me.post('/payroll/2026-11/items', {
    [`bonus_${asha.id}`]: '1000', [`other_${ravi.id}`]: 'abc', [`bonus_${ravi.id}`]: '', [`incentive_${ravi.id}`]: '', [`note_${ravi.id}`]: '',
    [`incentive_${asha.id}`]: '', [`other_${asha.id}`]: '', [`note_${asha.id}`]: '',
  });
  assert.equal(bad.statusCode, 400);
  assert.match(bad.body, /Ravi Kumar · Other deduction/);
  assert.match(bad.body, /value="1000"/, 'the typed value is kept');
  assert.match(bad.body, /name="bonus_/, 'still in edit mode');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM payroll_items').get().n, 0, 'nothing was saved');

  const unknown = await me.post('/payroll/2026-11/items', { bonus_99999: '5' });
  assert.equal(unknown.statusCode, 404);
  assert.equal((await me.post('/payroll/2026-11/items', {})).statusCode, 400);

  const manager = await createTestUser(db, { username: 'manager', role: 'manager' });
  assert.equal((await as(app, db, manager).post('/payroll/2026-11/items', { [`bonus_${asha.id}`]: '1' })).statusCode, 403);

  const accounts = await createTestUser(db, { username: 'accounts', role: 'accounts' });
  assert.equal((await as(app, db, accounts).post('/payroll/2026-11/items', { [`bonus_${asha.id}`]: '1' })).statusCode, 302);

  db.prepare("UPDATE payroll_runs SET status = 'finalized'").run();
  assert.equal((await me.post('/payroll/2026-11/items', { [`bonus_${asha.id}`]: '2' })).statusCode, 409);
  const locked = (await me.get(`/payroll/2026-11?edit=1&ids=${asha.id}`)).body;
  assert.doesNotMatch(locked, /name="bonus_/, 'a finalized month cannot be edited');
  assert.doesNotMatch(locked, /Edit selected/);
  assert.match(locked, /Generate payslips/, 'payslips can still be generated after finalizing');
  assert.equal((await me.post('/payroll/2026-11/select', { action: 'edit', ids: String(asha.id) })).statusCode, 302);
  assert.equal((await as(app, db, manager).post('/payroll/2026-11/select', { action: 'edit', ids: String(asha.id) })).statusCode, 403);
});

test('Salary pending and Processed count issued payslips; each employee has one PDF link that is replaced', async (t) => {
  const { me, db, asha } = await setup(t);
  const cards = async () => {
    const page = (await me.get('/payroll/2026-11')).body;
    const value = (label) => Number(page.match(new RegExp(`stat-label">${label}</p><p class="stat-value">(\\d+)`))[1]);
    return { page, pending: value('Salary pending'), processed: value('Processed') };
  };
  const links = (page) => [...page.matchAll(/href="\/payslips\/(\d+)\/pdf"/g)].map((m) => Number(m[1]));

  let state = await cards();
  assert.deepEqual([state.pending, state.processed], [2, 0]);
  assert.deepEqual(links(state.page), []);

  const bulk = (...ids) => me.post('/payroll/2026-11/select', { action: 'payslips', ids: ids.length === 1 ? String(ids[0]) : ids });
  const first = await bulk(asha.id);
  assert.equal(first.statusCode, 302);
  assert.match(first.headers.location, /notice=payslips&made=1&same=0&failed=0/);
  assert.match((await me.get(first.headers.location)).body, /1 payslip\(s\) generated or updated/);
  state = await cards();
  assert.deepEqual([state.pending, state.processed], [1, 1]);
  assert.equal(links(state.page).length, 1);

  // Generating again with nothing changed adds no link and no version.
  const again = await bulk(asha.id);
  assert.match(again.headers.location, /made=0&same=1/);
  state = await cards();
  assert.equal(links(state.page).length, 1);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM payslips').get().n, 1);

  // After a change the new version replaces the old link: still exactly one, now the newest.
  await me.post('/payroll/2026-11/items', { [`bonus_${asha.id}`]: '700' });
  await bulk(asha.id);
  state = await cards();
  const shown = links(state.page);
  assert.equal(shown.length, 1, 'one link per employee');
  const newest = db.prepare('SELECT id FROM payslips ORDER BY version DESC LIMIT 1').get().id;
  assert.equal(shown[0], newest);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM payslips').get().n, 2, 'the older version is kept in the database');
});

test('Generate payslips for several ticked employees at once, and only with the right to generate', async (t) => {
  const { app, me, db, asha, ravi } = await setup(t);
  const both = await me.post('/payroll/2026-11/select', { action: 'payslips', ids: [asha.id, ravi.id] });
  assert.equal(both.statusCode, 302);
  assert.match(both.headers.location, /made=2&same=0&failed=0/);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM payslips').get().n, 2);
  const page = (await me.get(both.headers.location)).body;
  assert.match(page, /2 payslip\(s\) generated or updated/);

  const unknown = await me.post('/payroll/2026-11/select', { action: 'payslips', ids: ['99999'] });
  assert.match(unknown.headers.location, /made=0&same=0&failed=1/);

  const manager = await createTestUser(db, { username: 'mgr', role: 'manager' });
  assert.equal((await as(app, db, manager).post('/payroll/2026-11/select', { action: 'payslips', ids: String(asha.id) })).statusCode, 403);
});
