import { hashPassword } from '../../lib/crypto.js';
import { ROLES } from '../../permissions.js';
import { writeAudit } from '../audit/service.js';

export class UserRuleError extends Error {
  constructor(message) {
    super(message);
    this.name = 'UserRuleError';
  }
}

const USER_FIELDS =
  'id, username, full_name, role, is_active, must_change_password, last_login_at, created_at, approval_status';

// Roles a person may ask for when registering. Owner is never self-service.
export const REQUESTABLE_ROLES = Object.freeze([
  { value: 'manager', label: 'Manager (attendance)' },
  { value: 'accounts', label: 'Accounts (attendance, payroll, payslips)' },
]);
const MAX_PENDING = 20;

export function listUsers(db) {
  return db
    .prepare(
      `SELECT ${USER_FIELDS} FROM users
       WHERE approval_status = 'approved'
       ORDER BY CASE role WHEN 'owner' THEN 0 WHEN 'admin' THEN 1 WHEN 'accounts' THEN 2 ELSE 3 END, username`,
    )
    .all();
}

/**
 * Only the Director manages Director accounts. An Admin (who also holds user:manage) may create and
 * manage Admin, Accounts and Manager users, but can never create, promote to, change, disable or
 * reset a Director.
 */
function assertMayManage(actor, target, newRole = null) {
  if (actor?.role === 'owner') return;
  if (newRole === 'owner' || target?.role === 'owner') {
    throw new UserRuleError('Only a Director can manage Director accounts.');
  }
}

export function listPendingUsers(db) {
  return db
    .prepare(`SELECT ${USER_FIELDS} FROM users WHERE approval_status = 'pending' ORDER BY created_at`)
    .all();
}

/** Public self-registration: creates an inactive, pending account. Never an Owner. */
export async function registerUser(db, { username, fullName, role, password }, ip = null) {
  if (!REQUESTABLE_ROLES.some((item) => item.value === role)) {
    throw new UserRuleError('Choose the access you need.');
  }
  const pending = db.prepare("SELECT COUNT(*) AS n FROM users WHERE approval_status = 'pending'").get().n;
  if (pending >= MAX_PENDING) {
    throw new UserRuleError('Too many requests are waiting. Please ask the Director to clear them first.');
  }

  const passwordHash = await hashPassword(password);
  try {
    return db.transaction(() => {
      const info = db
        .prepare(
          `INSERT INTO users (username, full_name, role, password_hash, is_active, must_change_password, approval_status)
           VALUES (?, ?, ?, ?, 0, 0, 'pending')`,
        )
        .run(username, fullName, role, passwordHash);
      writeAudit(db, {
        username,
        action: 'user.register',
        entity: 'user',
        entityId: info.lastInsertRowid,
        detail: `registration requested for ${role} access by ${username}`,
        ip,
      });
      return getUser(db, info.lastInsertRowid);
    })();
  } catch (error) {
    if (String(error.code ?? '').startsWith('SQLITE_CONSTRAINT')) {
      throw new UserRuleError('That username is not available.');
    }
    throw error;
  }
}

/** Owner approves a pending request, optionally changing the role they get. */
export function approveUser(db, actor, { targetId, role }, ip = null) {
  if (!ROLES.includes(role)) throw new UserRuleError('Choose a valid role.');
  assertMayManage(actor, null, role);
  const target = getUser(db, targetId);
  if (!target || target.approval_status !== 'pending') throw new UserRuleError('That request no longer exists.');

  return db.transaction(() => {
    db.prepare(
      `UPDATE users SET approval_status = 'approved', is_active = 1, role = ?, updated_at = ${nowSql()} WHERE id = ?`,
    ).run(role, target.id);
    writeAudit(db, {
      actor,
      action: 'user.approve',
      entity: 'user',
      entityId: target.id,
      detail: `approved ${target.username} as ${role}`,
      ip,
    });
    return getUser(db, target.id);
  })();
}

/** Rejecting removes the pending row; the audit entry keeps the record. */
export function rejectUser(db, actor, { targetId }, ip = null) {
  const target = getUser(db, targetId);
  if (!target || target.approval_status !== 'pending') throw new UserRuleError('That request no longer exists.');

  db.transaction(() => {
    db.prepare("DELETE FROM users WHERE id = ? AND approval_status = 'pending'").run(target.id);
    writeAudit(db, {
      actor,
      action: 'user.reject',
      entity: 'user',
      entityId: target.id,
      detail: `rejected registration of ${target.username}`,
      ip,
    });
  })();
  return true;
}

export function getUser(db, id) {
  return db.prepare(`SELECT ${USER_FIELDS} FROM users WHERE id = ?`).get(id) ?? null;
}

export function countActiveOwners(db) {
  return db.prepare("SELECT COUNT(*) AS n FROM users WHERE role = 'owner' AND is_active = 1").get().n;
}

function nowSql() {
  return "strftime('%Y-%m-%dT%H:%M:%SZ','now')";
}

export async function createUser(db, actor, { username, fullName, role, password }, ip = null) {
  if (!ROLES.includes(role)) throw new UserRuleError('Choose a valid role.');
  assertMayManage(actor, null, role);

  const passwordHash = await hashPassword(password);

  try {
    return db.transaction(() => {
      const info = db
        .prepare(
          `INSERT INTO users (username, full_name, role, password_hash, is_active, must_change_password)
           VALUES (?, ?, ?, ?, 1, 1)`,
        )
        .run(username, fullName, role, passwordHash);

      const user = getUser(db, info.lastInsertRowid);
      writeAudit(db, {
        actor,
        action: 'user.create',
        entity: 'user',
        entityId: user.id,
        detail: `created ${user.role} user ${user.username}`,
        ip,
      });
      return user;
    })();
  } catch (error) {
    if (String(error.code ?? '').startsWith('SQLITE_CONSTRAINT')) {
      throw new UserRuleError('That username is already taken.');
    }
    throw error;
  }
}

export function changeRole(db, actor, { targetId, role }, ip = null) {
  if (!ROLES.includes(role)) throw new UserRuleError('Choose a valid role.');

  const target = getUser(db, targetId);
  if (!target) throw new UserRuleError('User not found.');
  assertMayManage(actor, target, role);
  if (target.role === role) return target;

  if (target.id === actor.id) {
    throw new UserRuleError('You cannot change your own Director role.');
  }
  if (target.role === 'owner' && target.is_active && role !== 'owner' && countActiveOwners(db) <= 1) {
    throw new UserRuleError('At least one active Director must remain.');
  }

  return db.transaction(() => {
    db.prepare(`UPDATE users SET role = ?, updated_at = ${nowSql()} WHERE id = ?`).run(role, target.id);
    writeAudit(db, {
      actor,
      action: 'user.role_change',
      entity: 'user',
      entityId: target.id,
      detail: `changed role of ${target.username} from ${target.role} to ${role}`,
      ip,
    });
    return getUser(db, target.id);
  })();
}

export function setActive(db, actor, { targetId, active }, ip = null) {
  const target = getUser(db, targetId);
  if (!target) throw new UserRuleError('User not found.');
  assertMayManage(actor, target);
  if (target.approval_status === 'pending') {
    throw new UserRuleError('Approve or reject this registration instead.');
  }
  if (target.is_active === (active ? 1 : 0)) return target;

  if (!active) {
    if (target.id === actor.id) throw new UserRuleError('You cannot disable your own account.');
    if (target.role === 'owner' && target.is_active && countActiveOwners(db) <= 1) {
      throw new UserRuleError('At least one active Director must remain.');
    }
  }

  return db.transaction(() => {
    db.prepare(`UPDATE users SET is_active = ?, updated_at = ${nowSql()} WHERE id = ?`).run(active ? 1 : 0, target.id);
    if (!active) db.prepare('DELETE FROM sessions WHERE user_id = ?').run(target.id);
    writeAudit(db, {
      actor,
      action: active ? 'user.enable' : 'user.disable',
      entity: 'user',
      entityId: target.id,
      detail: `${active ? 'enabled' : 'disabled'} user ${target.username}`,
      ip,
    });
    return getUser(db, target.id);
  })();
}

export async function resetPassword(db, actor, { targetId, password }, ip = null) {
  const target = getUser(db, targetId);
  if (!target) throw new UserRuleError('User not found.');
  assertMayManage(actor, target);

  const passwordHash = await hashPassword(password);

  return db.transaction(() => {
    db.prepare(
      `UPDATE users SET password_hash = ?, must_change_password = 1,
         failed_logins = 0, locked_until = NULL, updated_at = ${nowSql()}
       WHERE id = ?`,
    ).run(passwordHash, target.id);
    db.prepare('DELETE FROM sessions WHERE user_id = ?').run(target.id);
    writeAudit(db, {
      actor,
      action: 'user.password_reset',
      entity: 'user',
      entityId: target.id,
      detail: `reset password for ${target.username}`,
      ip,
    });
    return getUser(db, target.id);
  })();
}
