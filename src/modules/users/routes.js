import { ROLES, viewLocals, withPermission } from '../../permissions.js';

/** The roles an actor may hand out: an Admin cannot hand out Director. */
function assignableRoles(user) {
  return user.role === 'owner' ? ROLES : ROLES.filter((role) => role !== 'owner');
}
import { clearAuthCookies, validatePassword, validateUsername } from '../auth/service.js';
import {
  UserRuleError,
  approveUser,
  changeRole,
  createUser,
  getUser,
  listPendingUsers,
  listUsers,
  rejectUser,
  resetPassword,
  setActive,
} from './service.js';

const NOTICES = {
  'user-created': 'User created. They must choose a new password at first sign-in.',
  'role-changed': 'Role updated.',
  'password-reset': 'Password reset. The user must choose a new password at next sign-in.',
  'user-disabled': 'User disabled and signed out.',
  'user-enabled': 'User enabled.',
  'user-approved': 'Request approved. The person can sign in now.',
  'user-rejected': 'Request rejected and removed.',
};

function parseId(raw) {
  if (!/^\d+$/.test(String(raw))) return null;
  const id = Number(raw);
  return Number.isSafeInteger(id) && id > 0 ? id : null;
}

function validateFullName(value) {
  if (typeof value !== 'string' || value.length < 2 || value.length > 100) {
    return 'Enter the full name (2–100 characters).';
  }
  return null;
}

export function registerUserRoutes(app) {
  const { db, config } = app;

  function renderUsers(request, reply, { error = '', status = 200, values = {} } = {}) {
    reply.code(status);
    return reply.view(
      'layout.ejs',
      viewLocals(request, {
        title: 'Users',
        active: 'users',
        view: 'users/list.ejs',
        users: listUsers(db),
        pending: listPendingUsers(db),
        roles: assignableRoles(request.user),
        error,
        values,
      }),
    );
  }

  app.get(
    '/users',
    withPermission('user:manage'),
    (request, reply) => {
      const notice = NOTICES[request.query?.notice] ?? '';
      return reply.view(
        'layout.ejs',
        viewLocals(request, {
          title: 'Users',
          active: 'users',
          view: 'users/list.ejs',
          users: listUsers(db),
          pending: listPendingUsers(db),
          roles: assignableRoles(request.user),
          notice,
          values: {},
        }),
      );
    },
  );

  app.post(
    '/users',
    withPermission('user:manage'),
    async (request, reply) => {
      const body = request.body ?? {};
      const username = String(body.username ?? '').trim();
      const fullName = String(body.full_name ?? '').trim();
      const role = String(body.role ?? '');
      const password = typeof body.password === 'string' ? body.password : '';

      const error =
        validateUsername(username) ??
        validateFullName(fullName) ??
        (ROLES.includes(role) ? null : 'Choose a valid role.') ??
        validatePassword(password, username);

      if (error) {
        return renderUsers(request, reply, { error, status: 400, values: { username, full_name: fullName, role } });
      }

      try {
        await createUser(db, request.user, { username, fullName, role, password }, request.ip);
      } catch (err) {
        if (err instanceof UserRuleError) return renderUsers(request, reply, { error: err.message, status: 400, values: { username, full_name: fullName, role } });
        throw err;
      }

      return reply.redirect('/users?notice=user-created');
    },
  );

  app.post(
    '/users/:id/approve',
    withPermission('user:manage'),
    (request, reply) => {
      const id = parseId(request.params.id);
      if (!id) return reply.callNotFound();
      try {
        approveUser(db, request.user, { targetId: id, role: String(request.body?.role ?? '') }, request.ip);
      } catch (err) {
        if (err instanceof UserRuleError) return renderUsers(request, reply, { error: err.message, status: 400 });
        throw err;
      }
      return reply.redirect('/users?notice=user-approved');
    },
  );

  app.post(
    '/users/:id/reject',
    withPermission('user:manage'),
    (request, reply) => {
      const id = parseId(request.params.id);
      if (!id) return reply.callNotFound();
      try {
        rejectUser(db, request.user, { targetId: id }, request.ip);
      } catch (err) {
        if (err instanceof UserRuleError) return renderUsers(request, reply, { error: err.message, status: 400 });
        throw err;
      }
      return reply.redirect('/users?notice=user-rejected');
    },
  );

  app.post(
    '/users/:id/role',
    withPermission('user:manage'),
    (request, reply) => {
      const id = parseId(request.params.id);
      if (!id) return reply.callNotFound();

      try {
        changeRole(db, request.user, { targetId: id, role: String(request.body?.role ?? '') }, request.ip);
      } catch (err) {
        if (err instanceof UserRuleError) return renderUsers(request, reply, { error: err.message, status: 400 });
        throw err;
      }
      return reply.redirect('/users?notice=role-changed');
    },
  );

  app.post(
    '/users/:id/password',
    withPermission('user:manage'),
    async (request, reply) => {
      const id = parseId(request.params.id);
      if (!id) return reply.callNotFound();

      const target = getUser(db, id);
      if (!target) return reply.callNotFound();

      const password = typeof request.body?.password === 'string' ? request.body.password : '';
      const error = validatePassword(password, target.username);
      if (error) return renderUsers(request, reply, { error, status: 400 });

      try {
        await resetPassword(db, request.user, { targetId: id, password }, request.ip);
      } catch (err) {
        if (err instanceof UserRuleError) return renderUsers(request, reply, { error: err.message, status: 400 });
        throw err;
      }

      if (id === request.user.id) {
        clearAuthCookies(reply, config);
        return reply.redirect('/login');
      }
      return reply.redirect('/users?notice=password-reset');
    },
  );

  for (const [action, active] of [
    ['disable', false],
    ['enable', true],
  ]) {
    app.post(
      `/users/:id/${action}`,
      withPermission('user:manage'),
      (request, reply) => {
        const id = parseId(request.params.id);
        if (!id) return reply.callNotFound();

        try {
          setActive(db, request.user, { targetId: id, active }, request.ip);
        } catch (err) {
          if (err instanceof UserRuleError) return renderUsers(request, reply, { error: err.message, status: 400 });
          throw err;
        }
        return reply.redirect(`/users?notice=${active ? 'user-enabled' : 'user-disabled'}`);
      },
    );
  }
}
