# ROLES — Access control for HRMS Lite

Four roles: **owner** (shown on screen as **Director**), **admin**, **accounts**, **manager**. The stored key stays `owner`; only the label changed (2026-11-17). A user has exactly one role and an `is_active` flag.
Roles and permissions are defined in **one file: `src/permissions.js`**. Adding a role later (e.g.
`supervisor`) means adding one entry there plus a test.

## 1. Principles
1. **Deny by default.** A route without `requirePermission('x')` must fail the permission-matrix test.
2. **Server-side only.** Menus hide what you cannot use, but every route re-checks.
3. **Never trust the client** for employee ids, month values, roles, or filters. Validate against the
   database and the caller's permissions.
4. **Field-level filtering in services/serializers**, not in templates: a role that may not see basic pay
   never receives it from the service layer.
5. **Disabling a user = instant lockout:** `is_active=0`, delete all their sessions, reject login.
6. Sensitive actions are audited (see §6).

## 2. Permission list

| Permission | Meaning |
|---|---|
| `dashboard:view` | see dashboard |
| `employee:list` | see directory (name, id, designation) |
| `employee:view_salary` | see basic pay |
| `employee:create` / `employee:update` / `employee:archive` / `employee:restore` | manage employees |
| `employee:reveal_aadhaar` | show full Aadhaar (each reveal is audited) |
| `attendance:view` | see daily and monthly attendance |
| `attendance:mark` | create/edit attendance (unlocked months only) |
| `payroll:view` | see monthly payroll list |
| `payroll:adjust` | enter bonus / incentive / deduction |
| `payroll:finalize` | finalize a month |
| `payroll:unlock` | unlock a finalized month |
| `payslip:generate` | generate a new payslip version |
| `payslip:download` | download payslip PDF |
| `user:manage` | create users, change role, reset password, enable/disable |
| `settings:manage` | edit settings |
| `audit:view` | view audit log |
| `backup:run` | trigger backup (optional UI button) |
| `report:view` | open the Reports tab (attendance reports also need `attendance:view`, payroll and PF reports `payroll:view`) |

## 3. Role → permission matrix

| Permission | Director | Admin | Accounts | Manager |
|---|:-:|:-:|:-:|:-:|
| dashboard:view | ✅ | ✅ | ✅ | ❌ |
| employee:list | ✅ | ✅ | ✅ | ❌ |
| employee:view_salary | ✅ | ❌ | ✅ | ❌ |
| employee:create / update / archive / restore | ✅ | ✅ create/update only | ❌ | ❌ |
| employee:reveal_aadhaar | ✅ | ❌ | ❌ | ❌ |
| attendance:view | ✅ | ✅ | ✅ | ✅ |
| attendance:mark | ✅ | ✅ | ✅ | ✅ |
| payroll:view | ✅ | ❌ | ✅ | ❌ |
| payroll:adjust | ✅ | ❌ | ✅ | ❌ |
| payroll:finalize | ✅ | ❌ | ✅ | ❌ |
| payroll:unlock | ✅ | ❌ | ❌ | ❌ |
| payslip:generate | ✅ | ❌ | ✅ | ❌ |
| payslip:download | ✅ | ❌ | ✅ | ❌ |
| user:manage | ✅ | ✅ (never a Director) | ❌ | ❌ |
| settings:manage | ✅ | ✅ (not pay rules or e-mail) | ❌ | ❌ |
| audit:view | ✅ | ✅ | ❌ | ❌ |
| backup:run | ✅ | ❌ | ❌ | ❌ |
| report:view | ✅ | ✅ attendance reports only | ✅ | ❌ |

> **Director decision 2026-11-17 (Admin):** Admin has every tab except Payroll and never sees pay: no salary or PF
> amount, payroll, payslips or payroll/PF reports. Admin may add and edit employees (pay fields are Director-only and ignored
> if posted), manage users except Director accounts, and open Settings, but pay rules (weekly off, paid leaves, overtime) and
> the e-mail setup are Director-only. Archive, restore and Aadhaar reveal stay with the Director.
>
> **Director decision 2026-11-17:** the Manager works in **attendance only** (no dashboard, no employee
> directory, no pay). After sign-in a Manager lands on `/attendance`.
>
> Assumptions (PRD §7 Q2/Q3): Manager has no payroll or pay visibility; only the Owner adds/edits/archives
> employees. If the Owner wants different rules, change only this table and `permissions.js`, then update
> the tests.

## 4. Route → permission map (the permission-matrix test is generated from this)

| Method & path | Permission |
|---|---|
| `GET /login`, `POST /login`, `GET /register`, `POST /register`, `GET /setup`, `POST /setup` | public (`/setup` only while 0 users exist; `/register` creates an inactive account) |
| `POST /logout` | any authenticated user |
| `GET /` | `dashboard:view` |
| `GET /employees` | `employee:list` |
| `GET /employees/new`, `POST /employees` | `employee:create` |
| `GET /employees/:id/edit`, `POST /employees/:id` | `employee:update` |
| `POST /employees/:id/archive`, `POST /employees/:id/not-working`, `POST /employees/:id/return-to-work` | `employee:archive` |
| `GET /employees/archived`, `POST /employees/:id/restore` | `employee:restore` |
| `POST /employees/:id/reveal-aadhaar` | `employee:reveal_aadhaar` |
| `GET /attendance` (month calendar), `GET /attendance/month` (redirect), `GET /attendance/day`, `GET /attendance/employee/:id` | `attendance:view` |
| `POST /attendance` (day sheet), `POST /attendance/employee/:id` (employee month), `POST /attendance/month` (month grid edit) | `attendance:mark` |
| `GET /payroll`, `GET /payroll/:month`, `GET /payroll/:month/employee/:employeeId` (full-page editor), `GET /payroll/:month/review` | `payroll:view` |
| `POST /payroll/:month/items/:employeeId` (adjust), `POST /payroll/:month/items` (save of the selected rows), `POST /payroll/:month/select` (Edit selected / Generate payslips for the ticked rows; also needs `payroll:adjust` or `payslip:generate` per action), `POST /payroll/:month/review/verify`, `POST /payroll/:month/review/clear` (tick / untick a row) | `payroll:adjust` |
| `POST /payroll/:month/items/:employeeId/payslip` | `payslip:generate` |
| `POST /payroll/:month/finalize` | `payroll:finalize` |
| `POST /payroll/:month/unlock` | `payroll:unlock` |
| `GET /payslips/:id/pdf` | `payslip:download` |
| `GET /users`, `POST /users…` (create, role, reset, enable/disable, approve, reject) | `user:manage` |
| `GET/POST /settings` | `settings:manage` |
| `GET /audit` | `audit:view` |
| `GET /reports` (on screen, `?format=csv` download) | `report:view` |

## 5. User-management rules (Owner)
- Create users with a temporary password (`must_change_password=1`); the user must change it on first login.
- **Enable/disable** toggle on Accounts and Manager users (Owner may also manage other Owners).
- Owner cannot disable or demote **themselves**; the system must always keep **≥ 1 active Owner**.
- Disable → set `is_active=0`, delete the user's sessions, write audit entry.
- Password reset by Owner sets a new temporary password and revokes sessions.

## 6. Audited actions
`auth.login_ok`, `auth.login_fail`, `auth.lockout`, `auth.logout`, `user.create`, `user.role_change`,
`user.disable`, `user.enable`, `user.password_reset`, `user.register`, `user.approve`, `user.reject`, `employee.create`, `employee.update`,
`employee.archive`, `employee.restore`, `employee.reveal_aadhaar`, `attendance.save` (date + counts),
`payroll.adjust`, `payroll.finalize`, `payroll.unlock`, `payslip.generate`, `payslip.download`,
`settings.update`, `backup.run`, `report.export`, `payroll.verify`, `report.email`, `employee.not_working`, `employee.return_to_work`.

## 7. Required tests (Phase 2 onward)
- Matrix test: for each route × role (+ anonymous + disabled user + expired session) assert 200/302 vs 403/401.
- Manager `GET /employees` response body contains **no** basic-pay values (assert on raw HTML/JSON).
- Accounts/Manager cannot reach `/users`, `/settings`, `/audit`, unlock, or Aadhaar reveal.
- Forged `employeeId` in `POST /payroll/...` for an archived/non-existent employee is rejected.
- Disabled user's existing session fails on the next request.
- Cannot disable the last active Owner; cannot disable self.
