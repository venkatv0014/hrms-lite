import { viewLocals, withPermission } from '../../permissions.js';
import { writeAudit } from '../audit/service.js';
import { isMailConfigured, readMailConfig, sendMail } from '../reports/mailer.js';
import { SettingsError, previewEmployeeId, readSettings, updateSettings } from './service.js';

const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

export function registerSettingsRoutes(app) {
  const { db } = app;

  function render(request, reply, { error = '', status = 200, notice = '' } = {}) {
    const settings = readSettings(db);
    reply.code(status);
    return reply.view(
      'layout.ejs',
      viewLocals(request, {
        title: 'Settings',
        active: 'settings',
        view: 'settings/index.ejs',
        settings,
        weekdays: WEEKDAYS,
        nextEmployeeId: previewEmployeeId(settings),
        isDirector: request.user.role === 'owner',
        error,
        notice,
      }),
    );
  }

  const NOTICES = {
    saved: 'Settings saved.',
    'test-sent': 'Test e-mail sent. Check the inbox of the report e-mail address.',
  };

  app.get('/settings', withPermission('settings:manage'), (request, reply) => {
    const key = String(request.query?.notice ?? '');
    return render(request, reply, {
      notice: NOTICES[key] ?? '',
      error: key === 'test-failed' ? 'The test e-mail could not be sent. Check the server, port, username and password.' : '',
    });
  });

  // Director only: sends a short test message to the saved report address.
  app.post('/settings/test-email', withPermission('settings:manage'), async (request, reply) => {
    if (request.user.role !== 'owner') {
      const error = new Error('forbidden');
      error.statusCode = 403;
      throw error;
    }
    const config = readMailConfig(db, app.getAadhaarCipher());
    if (!isMailConfigured(config)) {
      return render(request, reply, { error: 'Save the e-mail settings first (server, sender and report address).', status: 400 });
    }
    try {
      await sendMail(
        config,
        { subject: 'Test e-mail from HRMS', text: 'This is a test. E-mail reports are set up correctly.' },
        { transportFactory: app.mailTransportFactory ?? undefined },
      );
    } catch (error) {
      request.log.warn({ code: error.code }, 'test e-mail failed');
      writeAudit(db, { actor: request.user, action: 'report.email', entity: 'report', entityId: 'test', detail: 'test e-mail failed', ip: request.ip });
      return reply.redirect('/settings?notice=test-failed');
    }
    writeAudit(db, { actor: request.user, action: 'report.email', entity: 'report', entityId: 'test', detail: 'test e-mail sent', ip: request.ip });
    return reply.redirect('/settings?notice=test-sent');
  });

  app.post('/settings', withPermission('settings:manage'), (request, reply) => {
    try {
      updateSettings(db, request.user, request.body ?? {}, request.ip, { cipher: app.getAadhaarCipher() });
    } catch (error) {
      if (!(error instanceof SettingsError)) throw error;
      return render(request, reply, { error: error.message, status: error.statusCode });
    }
    return reply.redirect('/settings?notice=saved');
  });
}
