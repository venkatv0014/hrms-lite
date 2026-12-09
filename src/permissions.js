// The stored role key stays 'owner' (it is part of the database); people see it as "Director".
export const ROLES = Object.freeze(['owner', 'admin', 'accounts', 'manager']);

export const ROLE_LABELS = Object.freeze({
  owner: 'Director',
  admin: 'Admin',
  accounts: 'Accounts',
  manager: 'Manager',
});

export function roleLabel(role) {
  return ROLE_LABELS[role] ?? String(role ?? '');
}

export const PERMISSIONS = Object.freeze([
  'dashboard:view',
  'employee:list',
  'employee:view_salary',
  'employee:create',
  'employee:update',
  'employee:archive',
  'employee:restore',
  'employee:reveal_aadhaar',
  'attendance:view',
  'attendance:mark',
  'payroll:view',
  'payroll:adjust',
  'payroll:finalize',
  'payroll:unlock',
  'payslip:generate',
  'payslip:download',
  'user:manage',
  'settings:manage',
  'audit:view',
  'backup:run',
  'report:view',
]);

// ROLES.md §3 — the single source of truth for access control.
export const ROLE_PERMISSIONS = Object.freeze({
  owner: Object.freeze([...PERMISSIONS]),
  // Owner decision 2026-11-17: Admin has every tab except Payroll, and never sees pay (no salary, PF
  // amount, payroll or payslips). Archive, restore and Aadhaar reveal stay with the Director.
  admin: Object.freeze([
    'dashboard:view',
    'employee:list',
    'employee:create',
    'employee:update',
    'attendance:view',
    'attendance:mark',
    'report:view',
    'user:manage',
    'settings:manage',
    'audit:view',
  ]),
  accounts: Object.freeze([
    'dashboard:view',
    'employee:list',
    'employee:view_salary',
    'attendance:view',
    'attendance:mark',
    'payroll:view',
    'payroll:adjust',
    'payroll:finalize',
    'payslip:generate',
    'payslip:download',
    'report:view',
  ]),
  // Owner decision 2026-11-17: the manager works in attendance only (no dashboard, directory or pay).
  manager: Object.freeze(['attendance:view', 'attendance:mark']),
});

export const NAV_ITEMS = Object.freeze([
  { key: 'dashboard', label: 'Dashboard', href: '/', permission: 'dashboard:view' },
  { key: 'employees', label: 'Employees', href: '/employees', permission: 'employee:list' },
  { key: 'attendance', label: 'Attendance', href: '/attendance', permission: 'attendance:view' },
  { key: 'payroll', label: 'Payroll', href: '/payroll', permission: 'payroll:view' },
  { key: 'reports', label: 'Reports', href: '/reports', permission: 'report:view' },
  { key: 'users', label: 'Users', href: '/users', permission: 'user:manage' },
  { key: 'settings', label: 'Settings', href: '/settings', permission: 'settings:manage' },
  { key: 'audit', label: 'Audit', href: '/audit', permission: 'audit:view' },
]);

/** Where a signed-in user lands: the first page their role can open. */
export function homePathFor(user) {
  const first = navItemsFor(user)[0];
  return first ? first.href : '/login';
}

export function hasPermission(role, permission) {
  const granted = ROLE_PERMISSIONS[role];
  return Boolean(granted && granted.includes(permission));
}

export function rolePermissions(role) {
  return [...(ROLE_PERMISSIONS[role] ?? [])];
}

export function navItemsFor(user) {
  if (!user) return [];
  return NAV_ITEMS.filter((item) => hasPermission(user.role, item.permission));
}

function missingAuth(request, reply) {
  if (request.method === 'GET' || request.method === 'HEAD') {
    reply.redirect('/login');
    return true;
  }
  const error = new Error('authentication required');
  error.statusCode = 401;
  throw error;
}

/** preHandler: session required, but no particular permission (e.g. /logout). */
export async function requireAuth(request, reply) {
  if (!request.user) return missingAuth(request, reply);
  return undefined;
}

/** preHandler factory: denies by default and re-checks on the server. */
export function requirePermission(permission) {
  if (!PERMISSIONS.includes(permission)) {
    throw new Error(`unknown permission: ${permission}`);
  }
  return async function authorize(request, reply) {
    if (!request.user) return missingAuth(request, reply);
    if (!hasPermission(request.user.role, permission)) {
      const error = new Error('forbidden');
      error.statusCode = 403;
      throw error;
    }
    return undefined;
  };
}

/**
 * Builds route options that are both enforced at runtime and discoverable by the
 * route-permission test (SECURITY.md §4) through routeOptions.config.
 */
export function withPermission(permission, options = {}) {
  return guardedRoute({ ...options, permission });
}

export function withAuth(options = {}) {
  return guardedRoute({ ...options, authenticated: true, handlerPreHandler: requireAuth });
}

export function withPublic(options = {}) {
  const { config = {}, ...rest } = options;
  return { ...rest, config: { ...config, public: true } };
}

function guardedRoute({ config = {}, preHandler = [], permission = null, authenticated = false, handlerPreHandler = null, ...rest }) {
  const preHandlers = Array.isArray(preHandler) ? [...preHandler] : [preHandler];
  if (permission) preHandlers.push(requirePermission(permission));
  if (handlerPreHandler) preHandlers.push(handlerPreHandler);
  return {
    ...rest,
    config: { ...config, permission, authenticated },
    preHandler: preHandlers,
  };
}

function csrfTokenFor(request) {
  return request.authSession?.csrfToken ?? '';
}

/** Locals every layout render needs: filtered navigation, current user, CSRF token. */
export function viewLocals(request, { title, view, active = '', csrf, ...data }) {
  return {
    ...data,
    title,
    view,
    active,
    navItems: navItemsFor(request.user ?? null),
    roleLabels: ROLE_LABELS,
    user: request.user ?? null,
    csrf: csrf ?? csrfTokenFor(request),
  };
}
