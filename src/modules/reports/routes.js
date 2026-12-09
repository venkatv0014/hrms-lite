import { hasPermission, viewLocals, withPermission } from '../../permissions.js';
import { writeAudit } from '../audit/service.js';
import { isMailConfigured, readMailConfig, sendMail } from './mailer.js';
import { REPORT_TYPES, ReportError, buildReport, toCsv } from './service.js';

const REPORT_NOTICES = { emailed: 'Report e-mailed to the address saved in Settings.' };
const REPORT_ERRORS = {
  'no-mail': 'E-mail is not set up yet. The Director can set it up in Settings.',
  'mail-failed': 'The e-mail could not be sent. The Director can check the details in Settings.',
  'bad-period': 'Enter a valid date or month.',
};

export function registerReportRoutes(app) {
  const { db } = app;

  /** Sends the report on screen to the one recipient saved in Settings (never to a typed address). */
  app.post('/reports/email', withPermission('report:view'), async (request, reply) => {
    const body = request.body ?? {};
    const type = String(body.type ?? '');
    const definition = REPORT_TYPES.find((item) => item.key === type);
    if (!definition || !hasPermission(request.user.role, definition.needs)) {
      reply.code(403);
      return reply.view(
        'layout.ejs',
        viewLocals(request, { view: 'error.ejs', title: 'Not allowed', status: 403, message: 'You do not have permission to do that.' }),
      );
    }

    let built;
    try {
      built = buildReport(db, type, body.period);
    } catch (err) {
      if (!(err instanceof ReportError)) throw err;
      return reply.redirect('/reports?type=' + type + '&notice=bad-period');
    }

    const config = readMailConfig(db, app.getAadhaarCipher());
    if (!isMailConfigured(config)) return reply.redirect('/reports?type=' + type + '&period=' + built.period + '&notice=no-mail');

    try {
      await sendMail(
        config,
        {
          subject: built.report.title,
          text: built.report.title + '\n' + (built.report.summary ?? '') + '\n\nThe full report is attached (CSV).',
          attachments: [{ filename: 'report-' + type + '-' + built.period + '.csv', content: toCsv(built.report), contentType: 'text/csv; charset=utf-8' }],
        },
        { transportFactory: app.mailTransportFactory ?? undefined },
      );
    } catch (error) {
      request.log.warn({ code: error.code }, 'report mail failed');
      return reply.redirect('/reports?type=' + type + '&period=' + built.period + '&notice=mail-failed');
    }
    writeAudit(db, {
      actor: request.user,
      action: 'report.email',
      entity: 'report',
      entityId: type + ':' + built.period,
      detail: 'e-mailed ' + built.definition.label + ' ' + built.period,
      ip: request.ip,
    });
    return reply.redirect('/reports?type=' + type + '&period=' + built.period + '&notice=emailed');
  });

  app.get('/reports', withPermission('report:view'), (request, reply) => {
    // Only the report types whose data this role may see are offered.
    const allowed = REPORT_TYPES.filter((item) => hasPermission(request.user.role, item.needs));
    const type = String(request.query?.type ?? allowed[0]?.key ?? '');
    const wantsCsv = String(request.query?.format ?? '') === 'csv';

    if (!allowed.some((item) => item.key === type)) {
      reply.code(403);
      return reply.view(
        'layout.ejs',
        viewLocals(request, { view: 'error.ejs', title: 'Not allowed', status: 403, message: 'You do not have permission to do that.' }),
      );
    }

    let built;
    let error = '';
    try {
      built = buildReport(db, type, request.query?.period);
    } catch (err) {
      if (!(err instanceof ReportError)) throw err;
      error = err.message;
      built = buildReport(db, type, '');
    }

    if (wantsCsv && !error) {
      writeAudit(db, {
        actor: request.user,
        action: 'report.export',
        entity: 'report',
        entityId: `${type}:${built.period}`,
        detail: `exported ${built.definition.label} ${built.period}`,
        ip: request.ip,
      });
      reply.header('Cache-Control', 'no-store');
      reply.header('Content-Type', 'text/csv; charset=utf-8');
      reply.header('Content-Disposition', `attachment; filename="report-${type}-${built.period}.csv"`);
      return reply.send(toCsv(built.report));
    }

    reply.code(error ? 400 : 200);
    return reply.view(
      'layout.ejs',
      viewLocals(request, {
        title: 'Reports',
        active: 'reports',
        view: 'reports/index.ejs',
        types: allowed,
        type,
        current: built.definition,
        period: built.period,
        report: built.report,
        notice: REPORT_NOTICES[String(request.query?.notice ?? '')] ?? '',
        error: error || REPORT_ERRORS[String(request.query?.notice ?? '')] || '',
      }),
    );
  });
}
