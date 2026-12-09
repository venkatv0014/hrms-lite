import { isValidMonth } from '../../lib/dates.js';
import { viewLocals, withPermission } from '../../permissions.js';
import { renderPayslipPdf } from '../../pdf/payslip.js';
import { PayrollError } from '../payroll/service.js';
import {
  PayslipError,
  generatePayslip,
  getPayslip,
  logPayslipDownload,
  payslipFilename,
} from './service.js';

function parseId(raw) {
  if (!/^\d+$/.test(String(raw))) return null;
  const id = Number(raw);
  return Number.isSafeInteger(id) && id > 0 ? id : null;
}

export function registerPayslipRoutes(app) {
  const { db } = app;

  app.post(
    '/payroll/:month/items/:employeeId/payslip',
    withPermission('payslip:generate'),
    (request, reply) => {
      const { month } = request.params;
      if (!isValidMonth(month)) return reply.callNotFound();
      const employeeId = parseId(request.params.employeeId);
      if (!employeeId) return reply.callNotFound();

      let result;
      try {
        result = generatePayslip(db, request.user, month, employeeId, request.ip);
      } catch (error) {
        if (!(error instanceof PayslipError) && !(error instanceof PayrollError)) throw error;
        const status = error.statusCode ?? 400;
        reply.code(status);
        return reply.view(
          'layout.ejs',
          viewLocals(request, {
            title: 'Payslip not generated',
            active: 'payroll',
            view: 'error.ejs',
            status,
            message: error.message,
          }),
        );
      }

      const notice = result.unchanged ? 'payslip-same' : 'payslip';
      if (request.body?.after === 'editor') {
        return reply.redirect(`/payroll/${month}/employee/${employeeId}?notice=${notice}`);
      }
      return reply.redirect(`/payroll/${month}?notice=${notice}`);
    },
  );

  app.get('/payslips/:id/pdf', withPermission('payslip:download'), async (request, reply) => {
    const id = parseId(request.params.id);
    if (!id) return reply.callNotFound();

    const payslip = getPayslip(db, id);
    if (!payslip) return reply.callNotFound();

    const pdf = await renderPayslipPdf(payslip.snapshot);
    logPayslipDownload(db, request.user, payslip, request.ip);

    reply.header('Cache-Control', 'no-store');
    reply.header('Content-Type', 'application/pdf');
    reply.header('Content-Disposition', `attachment; filename="${payslipFilename(payslip.snapshot)}"`);
    return reply.send(pdf);
  });
}
