import Fastify from 'fastify';
import cookie from '@fastify/cookie';
import formbody from '@fastify/formbody';
import helmet from '@fastify/helmet';
import rateLimit from '@fastify/rate-limit';
import fastifyStatic from '@fastify/static';
import fastifyView from '@fastify/view';
import ejs from 'ejs';

import { config as defaultConfig } from './config.js';
import { createAadhaarCipher, loadOrCreateSecretKey } from './lib/crypto.js';
import { registerAuthHooks } from './modules/auth/service.js';
import { registerAuthRoutes } from './modules/auth/routes.js';
import { registerUserRoutes } from './modules/users/routes.js';
import { registerAuditRoutes } from './modules/audit/routes.js';
import { registerEmployeeRoutes } from './modules/employees/routes.js';
import { registerAttendanceRoutes } from './modules/attendance/routes.js';
import { registerDashboardRoutes } from './modules/dashboard/routes.js';
import { registerPayrollRoutes } from './modules/payroll/routes.js';
import { registerPayslipRoutes } from './modules/payslips/routes.js';
import { registerReportRoutes } from './modules/reports/routes.js';
import { registerSettingsRoutes } from './modules/settings/routes.js';
import { viewLocals, withPermission, withPublic } from './permissions.js';

const STATUS_MESSAGES = {
  400: 'Please check the information you entered and try again.',
  401: 'Please sign in to continue.',
  403: 'You do not have permission to do that.',
  404: 'The page you are looking for does not exist.',
  429: 'Too many attempts. Please wait a few minutes and try again.',
};

function registerSecurity(app, config) {
  app.register(helmet, {
    contentSecurityPolicy: {
      useDefaults: false,
      directives: {
        defaultSrc: ["'self'"],
        baseUri: ["'none'"],
        formAction: ["'self'"],
        frameAncestors: ["'none'"],
        imgSrc: ["'self'", 'data:'],
        styleSrc: ["'self'"],
        scriptSrc: ["'self'"],
        scriptSrcAttr: ["'none'"],
        objectSrc: ["'none'"],
      },
    },
    crossOriginEmbedderPolicy: false,
    // 'no-referrer' makes browsers send "Origin: null" on form POSTs, which our same-origin CSRF
    // check (auth/service.js) rejects. 'same-origin' still leaks nothing to other sites.
    referrerPolicy: { policy: 'same-origin' },
    xFrameOptions: { action: 'deny' },
    hsts: config.https ? { maxAge: 15552000, includeSubDomains: true } : false,
  });
}

function registerViews(app, config) {
  app.register(fastifyStatic, {
    root: config.publicDir,
    prefix: '/',
    index: false,
    list: false,
  });

  app.register(fastifyView, {
    engine: { ejs },
    root: config.viewsDir,
  });
}

function registerRoutes(app) {
  // SECURITY.md §4: the route-permission test enumerates this manifest.
  app.addHook('onRoute', (route) => {
    app.routeManifest.push({ method: route.method, url: route.url, config: route.config ?? {} });
  });

  // The only route that is public and data-free. It stays outside authentication on purpose:
  // it lets the operator check that the process is alive without exposing any private data.
  app.get('/health', withPublic(), async (_request, reply) => {
    reply.header('Cache-Control', 'no-store');
    return reply.type('text/plain; charset=utf-8').send('ok');
  });

  if (app.db) {
    registerAuthRoutes(app);
    registerUserRoutes(app);
    registerAuditRoutes(app);
    registerEmployeeRoutes(app);
    registerAttendanceRoutes(app);
    registerDashboardRoutes(app); // owns GET /
    registerPayrollRoutes(app);
    registerPayslipRoutes(app);
    registerReportRoutes(app);
    registerSettingsRoutes(app);
  }
}

function registerErrorHandlers(app) {
  app.setNotFoundHandler((request, reply) => {
    reply.code(404);
    return reply.view('layout.ejs', viewLocals(request, { view: '404.ejs', title: 'Page not found' }));
  });

  app.setErrorHandler((error, request, reply) => {
    const status = error.statusCode >= 400 && error.statusCode < 500 ? error.statusCode : 500;
    const message = STATUS_MESSAGES[status] || 'Something went wrong. Please try again.';

    if (status >= 500) {
      request.log.error({ err: error }, 'request failed');
    } else {
      request.log.warn({ status, code: error.code }, 'request rejected');
    }

    if (reply.sent) return;
    reply.code(status);
    if (request.headers.accept && !request.headers.accept.includes('text/html')) {
      return reply.type('text/plain; charset=utf-8').send(message);
    }
    return reply.view(
      'layout.ejs',
      viewLocals(request, { view: 'error.ejs', title: 'Something went wrong', status, message }),
    );
  });
}

export function buildApp({ db = null, config = defaultConfig, logger = false } = {}) {
  const app = Fastify({
    bodyLimit: config.bodyLimitBytes,
    trustProxy: false,
    logger:
      logger === true
        ? {
            level: 'info',
            // SECURITY.md §5: never log query strings that may contain personal data.
            serializers: { req: (request) => ({ method: request.method, url: request.url.split('?')[0] }) },
          }
        : logger,
  });

  app.decorate('config', config);
  app.decorate('routeManifest', []);
  // Tests replace this with a fake mail transport; null means the real SMTP transport.
  app.decorate('mailTransportFactory', null);

  // data/secret.key is created on first use, not at import time, so read-only commands
  // (tests, migrations) never create secrets.
  let aadhaarCipher = null;
  app.decorate('getAadhaarCipher', () => {
    aadhaarCipher ??= createAadhaarCipher(loadOrCreateSecretKey(config.secretKeyPath));
    return aadhaarCipher;
  });

  if (db) {
    app.decorate('db', db);
    app.addHook('onClose', async () => {
      if (db.open) db.close();
    });
  }

  app.register(cookie);
  app.register(formbody);
  app.register(rateLimit, { global: false });

  registerSecurity(app, config);
  registerViews(app, config);

  if (db) registerAuthHooks(app);
  registerErrorHandlers(app);

  // Routes live in a plugin so that @fastify/rate-limit has loaded (and installed its
  // onRoute hook) before the routes are registered.
  app.register(async (instance) => {
    registerRoutes(instance);
  });

  return app;
}
