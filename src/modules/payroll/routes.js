import { addMonths, isValidMonth, monthLabel, todayIso } from '../../lib/dates.js';
import { formatINR, paiseToRupees } from '../../lib/money.js';
import { hasPermission, viewLocals, withPermission } from '../../permissions.js';
import { listPayslipsForMonth } from '../payslips/service.js';
import { sendMonthlyReports } from '../reports/delivery.js';
import { PayslipError, generatePayslip } from '../payslips/service.js';
import {
  PayrollError,
  buildPayrollEmployee,
  buildPayrollMonth,
  buildPayrollReview,
  clearVerification,
  verifyEmployees,
  currentPayrollMonth,
  finalizeMonth,
  unlockMonth,
  updateAdjustment,
  updateAdjustmentsBulk,
} from './service.js';

const NOTICES = {
  adjusted: 'Adjustment saved. The month was recalculated.',
  finalized: 'Month finalized. Attendance and pay are now locked.',
  unlocked: 'Month unlocked. Attendance and adjustments are editable again.',
  payslip: 'Payslip generated. Download it from the row.',
  'payslip-same': 'The payslip is already up to date. Nothing changed since it was generated.',
  verified: 'Verified. The tick is remembered until that employee’s pay changes.',
  unverified: 'Verification removed.',
};

/** "2 payslips generated or updated, 1 already up to date" for the bulk Generate payslips action. */
function payslipSummary(query = {}) {
  if (String(query.notice ?? '') !== 'payslips') return '';
  const n = (value) => (/^\d{1,4}$/.test(String(value ?? '')) ? Number(value) : 0);
  const made = n(query.made);
  const same = n(query.same);
  const failed = n(query.failed);
  const parts = [];
  if (made) parts.push(made + ' payslip(s) generated or updated');
  if (same) parts.push(same + ' already up to date');
  if (failed) parts.push(failed + ' could not be generated');
  return parts.join(', ') + '.';
}

function can(request, permission) {
  return hasPermission(request.user.role, permission);
}

function parseEmployeeId(raw) {
  if (!/^\d+$/.test(String(raw))) return null;
  const id = Number(raw);
  return Number.isSafeInteger(id) && id > 0 ? id : null;
}

export function registerPayrollRoutes(app) {
  const { db } = app;

  function renderList(request, reply, { month, error = '', status = 200, noticeKey = '', noticeText = '', editIds = null, formValues = null }) {
    const payroll = buildPayrollMonth(db, month);
    const canAdjust = can(request, 'payroll:adjust') && !payroll.finalized;
    const payslips = listPayslipsForMonth(db, month);
    // "Processed" = a payslip has been issued for the employee this month; the rest are pending.
    const processed = payroll.rows.filter((row) => payslips.has(row.employee.id)).length;

    reply.code(status);
    return reply.view(
      'layout.ejs',
      viewLocals(request, {
        title: `Payroll · ${monthLabel(month)}`,
        active: 'payroll',
        view: 'payroll/list.ejs',
        month,
        monthText: monthLabel(month),
        payroll,
        rows: payroll.rows,
        payslips,
        processed,
        pending: payroll.rows.length - processed,
        editing: Boolean(editIds && editIds.size > 0 && canAdjust),
        editSet: editIds ?? new Set(),
        formValues,
        current: currentPayrollMonth(),
        previous: addMonths(currentPayrollMonth(), -1),
        canAdjust,
        canFinalize: can(request, 'payroll:finalize') && !payroll.finalized,
        canUnlock: can(request, 'payroll:unlock') && payroll.finalized,
        canGenerate: can(request, 'payslip:generate'),
        hasBlockingIssues: payroll.unmarkedTotal > 0 || payroll.negativeTotal > 0,
        previousMonth: addMonths(month, -1),
        nextMonth: addMonths(month, 1),
        todayIso: todayIso(),
        formatINR,
        paiseToRupees,
        notice: noticeText || NOTICES[noticeKey] || '',
        error,
      }),
    );
  }

  /** Full-page editor for one employee (replaces the old pop-up form). */
  function renderEditor(request, reply, { month, employeeId, values = null, error = '', status = 200, noticeKey = '' }) {
    const detail = buildPayrollEmployee(db, month, employeeId);
    if (!detail) return reply.callNotFound();
    const { row, payroll } = detail;
    const formValues = values ?? {
      bonus: paiseToRupees(row.input.bonusPaise),
      incentive: paiseToRupees(row.input.incentivePaise),
      other_deduction: paiseToRupees(row.input.otherDeductionPaise),
      note: row.note,
    };

    reply.code(status);
    return reply.view(
      'layout.ejs',
      viewLocals(request, {
        title: `${row.employee.name} · ${monthLabel(month)}`,
        active: 'payroll',
        view: 'payroll/employee.ejs',
        month,
        monthText: monthLabel(month),
        detail,
        row,
        payroll,
        values: formValues,
        payslips: (listPayslipsForMonth(db, month).get(employeeId) ?? []).slice().reverse(),
        canAdjust: can(request, 'payroll:adjust') && !payroll.finalized,
        canGenerate: can(request, 'payslip:generate'),
        formatINR,
        notice: NOTICES[noticeKey] ?? '',
        error,
      }),
    );
  }

  app.get('/payroll/:month/employee/:employeeId', withPermission('payroll:view'), (request, reply) => {
    const { month } = request.params;
    if (!isValidMonth(month)) return reply.callNotFound();
    const employeeId = parseEmployeeId(request.params.employeeId);
    if (!employeeId) return reply.callNotFound();

    return renderEditor(request, reply, {
      month,
      employeeId,
      noticeKey: String(request.query?.notice ?? ''),
    });
  });

  app.get('/payroll', withPermission('payroll:view'), (request, reply) => {
    const rawMonth = String(request.query?.month ?? '').trim();
    if (rawMonth && isValidMonth(rawMonth)) return reply.redirect(`/payroll/${rawMonth}`);

    // The Payroll tab opens the current month straight away.
    return reply.redirect(`/payroll/${currentPayrollMonth()}`);
  });

  app.get('/payroll/:month', withPermission('payroll:view'), (request, reply) => {
    const { month } = request.params;
    if (!isValidMonth(month)) return reply.callNotFound();

    // Edit selected: ?edit=1&ids=3&ids=5 opens just those employees for editing.
    let editIds = null;
    if (String(request.query?.edit ?? '') === '1') {
      const raw = request.query?.ids;
      const list = Array.isArray(raw) ? raw : raw === undefined ? [] : [raw];
      editIds = new Set(list.map(parseEmployeeId).filter(Boolean));
      if (editIds.size === 0) {
        return renderList(request, reply, { month, error: 'Tick at least one employee to edit.', status: 400 });
      }
    }
    return renderList(request, reply, {
      month,
      noticeKey: String(request.query?.notice ?? ''),
      editIds,
      noticeText: payslipSummary(request.query),
    });
  });

  app.post(
    '/payroll/:month/items/:employeeId',
    withPermission('payroll:adjust'),
    (request, reply) => {
      const { month } = request.params;
      if (!isValidMonth(month)) return reply.callNotFound();
      const employeeId = parseEmployeeId(request.params.employeeId);
      if (!employeeId) return reply.callNotFound();

      const body = request.body ?? {};
      // The full-page editor sends `after`; the plain list form (no field) keeps the old redirect.
      const after = ['stay', 'next', 'list'].includes(body.after) ? body.after : '';

      try {
        updateAdjustment(db, request.user, month, employeeId, body, request.ip);
      } catch (error) {
        if (!(error instanceof PayrollError)) throw error;
        if (after) {
          return renderEditor(request, reply, {
            month,
            employeeId,
            values: {
              bonus: String(body.bonus ?? ''),
              incentive: String(body.incentive ?? ''),
              other_deduction: String(body.other_deduction ?? ''),
              note: String(body.note ?? ''),
            },
            error: error.message,
            status: error.statusCode,
          });
        }
        return renderList(request, reply, {
          month,
          error: error.message,
          status: error.statusCode,
        });
      }

      if (after === 'stay') return reply.redirect(`/payroll/${month}/employee/${employeeId}?notice=adjusted`);
      if (after === 'next') {
        const next = buildPayrollEmployee(db, month, employeeId)?.next;
        if (next) return reply.redirect(`/payroll/${month}/employee/${next.id}?notice=adjusted`);
      }
      return reply.redirect(`/payroll/${month}?notice=adjusted`);
    },
  );

  function renderReview(request, reply, { month, error = '', status = 200, noticeKey = '' }) {
    const review = buildPayrollReview(db, month);
    reply.code(status);
    return reply.view(
      'layout.ejs',
      viewLocals(request, {
        title: `Payroll review · ${monthLabel(month)}`,
        active: 'payroll',
        view: 'payroll/review.ejs',
        month,
        monthText: monthLabel(month),
        review,
        payroll: review.payroll,
        canVerify: can(request, 'payroll:adjust') && !review.payroll.finalized,
        formatINR,
        notice: NOTICES[noticeKey] ?? '',
        error,
      }),
    );
  }

  app.get('/payroll/:month/review', withPermission('payroll:view'), (request, reply) => {
    const { month } = request.params;
    if (!isValidMonth(month)) return reply.callNotFound();
    return renderReview(request, reply, { month, noticeKey: String(request.query?.notice ?? '') });
  });

  app.post('/payroll/:month/review/verify', withPermission('payroll:adjust'), (request, reply) => {
    const { month } = request.params;
    if (!isValidMonth(month)) return reply.callNotFound();
    const body = request.body ?? {};

    // verify_<id>=1 for ticked rows, or verify_clean=1 for every row with no warning or error.
    let ids = [];
    if (String(body.verify_clean ?? '') === '1') {
      ids = buildPayrollReview(db, month)
        .rows.filter((row) => row.status !== 'verified' && !row.hasError && !row.hasWarn)
        .map((row) => row.employee.id);
    } else {
      for (const field of Object.keys(body)) {
        const match = /^verify_(\d+)$/.exec(field);
        if (match && String(body[field]) === '1') ids.push(Number(match[1]));
      }
    }

    try {
      verifyEmployees(db, request.user, month, { employeeIds: ids, note: body.note }, request.ip);
    } catch (error) {
      if (!(error instanceof PayrollError)) throw error;
      return renderReview(request, reply, { month, error: error.message, status: error.statusCode });
    }
    return reply.redirect(`/payroll/${month}/review?notice=verified`);
  });

  app.post('/payroll/:month/review/clear', withPermission('payroll:adjust'), (request, reply) => {
    const { month } = request.params;
    if (!isValidMonth(month)) return reply.callNotFound();
    const employeeId = parseEmployeeId(request.body?.employee_id);
    if (!employeeId) return reply.callNotFound();

    try {
      clearVerification(db, request.user, month, employeeId, request.ip);
    } catch (error) {
      if (!(error instanceof PayrollError)) throw error;
      return renderReview(request, reply, { month, error: error.message, status: error.statusCode });
    }
    return reply.redirect(`/payroll/${month}/review?notice=unverified`);
  });

  // Edit-all: bonus / incentive / other deduction / note for every employee in one save.
  // The tick boxes above the table post here: Edit selected, or Generate payslips for the selected.
  app.post('/payroll/:month/select', withPermission('payroll:view'), (request, reply) => {
    const { month } = request.params;
    if (!isValidMonth(month)) return reply.callNotFound();
    const body = request.body ?? {};
    const raw = body.ids;
    const ids = [...new Set((Array.isArray(raw) ? raw : raw === undefined ? [] : [raw]).map(parseEmployeeId).filter(Boolean))];
    const action = String(body.action ?? '');

    const refuse = () => {
      const error = new Error('forbidden');
      error.statusCode = 403;
      throw error;
    };
    if (action === 'edit' && !can(request, 'payroll:adjust')) refuse();
    if (action === 'payslips' && !can(request, 'payslip:generate')) refuse();
    if (action !== 'edit' && action !== 'payslips') return reply.callNotFound();
    if (ids.length === 0) {
      return renderList(request, reply, { month, error: 'Tick at least one employee first.', status: 400 });
    }

    if (action === 'edit') {
      return reply.redirect('/payroll/' + month + '?edit=1&' + ids.map((id) => 'ids=' + id).join('&'));
    }

    let made = 0;
    let same = 0;
    let failed = 0;
    for (const employeeId of ids) {
      try {
        const result = generatePayslip(db, request.user, month, employeeId, request.ip);
        if (result.unchanged) same += 1;
        else made += 1;
      } catch (error) {
        if (!(error instanceof PayslipError) && !(error instanceof PayrollError)) throw error;
        failed += 1;
      }
    }
    return reply.redirect('/payroll/' + month + '?notice=payslips&made=' + made + '&same=' + same + '&failed=' + failed);
  });

  app.post('/payroll/:month/items', withPermission('payroll:adjust'), (request, reply) => {
    const { month } = request.params;
    if (!isValidMonth(month)) return reply.callNotFound();

    const body = request.body ?? {};
    const ids = new Set();
    for (const field of Object.keys(body)) {
      const match = /^(bonus|incentive|other|note)_(\d+)$/.exec(field);
      if (match) ids.add(Number(match[2]));
    }
    const rows = [...ids].map((employeeId) => ({
      employeeId,
      bonus: body['bonus_' + employeeId],
      incentive: body['incentive_' + employeeId],
      other: body['other_' + employeeId],
      note: body['note_' + employeeId],
    }));

    try {
      updateAdjustmentsBulk(db, request.user, month, rows, request.ip);
    } catch (error) {
      if (!(error instanceof PayrollError)) throw error;
      const formValues = {};
      for (const row of rows) {
        formValues[row.employeeId] = {
          bonus: String(row.bonus ?? ''),
          incentive: String(row.incentive ?? ''),
          other: String(row.other ?? ''),
          note: String(row.note ?? ''),
        };
      }
      return renderList(request, reply, {
        month,
        error: error.message,
        status: error.statusCode,
        editIds: new Set(rows.map((row) => row.employeeId)),
        formValues,
      });
    }
    return reply.redirect('/payroll/' + month + '?notice=adjusted');
  });

  app.post('/payroll/:month/finalize', withPermission('payroll:finalize'), (request, reply) => {
    const { month } = request.params;
    if (!isValidMonth(month)) return reply.callNotFound();

    try {
      finalizeMonth(db, request.user, month, request.ip, { payDate: request.body?.pay_date });
    } catch (error) {
      if (!(error instanceof PayrollError)) throw error;
      return renderList(request, reply, {
        month,
        error: error.message,
        status: error.statusCode,
      });
    }
    // The approval is already saved; the mail is best-effort and reports its own errors in Settings.
    sendMonthlyReports(db, app.getAadhaarCipher(), month, { transportFactory: app.mailTransportFactory ?? undefined }).catch(
      (error) => request.log.error({ err: error }, 'monthly report mail failed'),
    );
    return reply.redirect(`/payroll/${month}?notice=finalized`);
  });

  app.post('/payroll/:month/unlock', withPermission('payroll:unlock'), (request, reply) => {
    const { month } = request.params;
    if (!isValidMonth(month)) return reply.callNotFound();

    try {
      unlockMonth(db, request.user, month, request.body?.reason ?? '', request.ip);
    } catch (error) {
      if (!(error instanceof PayrollError)) throw error;
      return renderList(request, reply, {
        month,
        error: error.message,
        status: error.statusCode,
      });
    }
    return reply.redirect(`/payroll/${month}?notice=unlocked`);
  });
}
