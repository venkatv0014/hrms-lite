import { viewLocals, withPermission } from '../../permissions.js';
import { listAudit } from './service.js';

export function registerAuditRoutes(app) {
  const { db } = app;

  app.get('/audit', withPermission('audit:view'), (request, reply) => {
    return reply.view(
      'layout.ejs',
      viewLocals(request, {
        title: 'Audit log',
        active: 'audit',
        view: 'audit/list.ejs',
        entries: listAudit(db, 200),
      }),
    );
  });
}
