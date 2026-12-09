# PRD — HRMS Lite

## 1. Purpose
Replace spreadsheets for a small firm: record daily attendance, calculate monthly pay automatically,
generate payslips as PDF. Runs on the firm's own PC/server. Simple, fast, no cloud.

## 2. Why not Frappe HR / ERPNext (decision record)
The earlier audit of `frappe/hrms` showed it needs Frappe + ERPNext + MariaDB + Redis,
ships 157 DocTypes and 10 modules, has 13 documented permission-bypass endpoints (B-01…B-13), bundled
telemetry, and cannot run natively on Windows. For "attendance + payroll + payslip" it is the wrong size.
**Decision:** build a purpose-made app (~25 files). Keep the audit docs as reference only; do not modify
the cloned repo.

## 3. Users and roles (summary — full matrix in ROLES.md)
| Role | One-line description |
|---|---|
| Owner | Full access. Manages users, settings, unlocks months, sees audit log. |
| Accounts | Attendance + payroll + payslips. Can see basic pay. Cannot manage users or settings. |
| Manager | Dashboard, employee directory (no pay data), attendance. No payroll. |

The Owner can **enable/disable** any Accounts or Manager account at any time; disabled users are
signed out immediately.

## 4. Screens and functional requirements

### 4.1 Login
Username + password. Lockout after repeated failures. First run shows a one-time "Create Owner" page.

### 4.2 Dashboard (home) — all roles
1. **Total active employees** (and how many are present today).
2. **Number of leaves today.**
3. **List: who is on leave today** (name, id, designation).
4. Below: **bar chart — attendance by month** (total present days, last 12 months).
5. **Bar chart — leaves by month** (total leave days, last 12 months).
No salary figures on the dashboard.

### 4.3 Employee directory
- Table: **Employee Name, Employee ID, Designation, Basic Pay, Actions (Edit / Delete)**.
  Basic Pay column is shown only to Owner and Accounts.
- **Add employee:** name, designation, basic salary, Aadhaar number. Employee ID is auto-generated:
  prefix `EMP00` + zero-padded sequence (default `EMP000001`; format configurable, see §7 Q1).
- **Delete = archive:** confirmation dialog ("Archive <name>? Attendance and payslip history is kept.") →
  employee becomes `archived`, disappears from the active list and from attendance entry. Never hard-deleted.
- Owner-only "Archived" tab with **Restore**.
- Search by name/ID. Aadhaar is stored encrypted and shown masked (`XXXX XXXX 1234`).

### 4.4 Attendance
- **Daily entry:** pick a date (default today). One row per active employee. Options per employee:
  `Present`, `Leave`, `Half day`, `Overtime half`, `Overtime full`. Buttons: "Mark all Present", "Save".
  Re-saving a date overwrites that date (audited).
- **Monthly attendance:** matrix of employees × days for a chosen month with a code per cell
  (`P`, `L`, `H`, `OH`, `OF`, `—` unmarked, `W` weekly off) plus per-employee totals.
- Editing is blocked for finalized payroll months (Owner can unlock).

### 4.5 Payroll (Owner, Accounts)
- **Monthly payroll list** auto-generated from basic pay + attendance for the chosen month:
  employee, basic, worked days, leaves, half days, overtime days, leave deduction, overtime pay,
  gross, net. Recalculates live until the month is finalized.
- **Row action "Adjust & Generate Payslip":** enter **Bonus, Incentive, Other deduction (+ note)** →
  system recalculates → generates a **new payslip version** (older versions kept).
- **Finalize month** (locks attendance + payroll for that month). Owner can **Unlock** (audited).

### 4.6 Payslip
Contents: **date generated**, company name, **employee name, ID, designation**, month,
**attendance summary** (worked days, leaves, overtime), **earnings** (basic salary, bonus, incentive,
overtime pay, total earnings), **deductions** (leave deduction, other deduction, total deductions),
**net pay = total earnings − deductions** (also in words). **Save as PDF** (A4) via download button.

### 4.7 Users (Owner)
Create user, set role, reset password, **enable/disable**. Cannot disable/demote yourself; at least one
active Owner must always exist.

### 4.8 Settings (Owner)
Company name/address (payslip header), employee-id prefix/padding, weekly-off day, paid leaves per month,
overtime multiplier, session timeout.

### 4.9 Audit log (Owner)
Read-only list: who did what, when (logins, user changes, employee changes, attendance edits, payroll
adjustments, finalize/unlock, payslip generation/download, Aadhaar reveal).

## 5. Non-functional requirements
- Works offline on a LAN/localhost. One command to start. Cold start < 2 s. RAM < 200 MB.
- 200 employees × 12 months of data loads each screen in < 500 ms on an ordinary office PC.
- Zero outbound network traffic at runtime (verifiable).
- Daily automatic backup; restore procedure documented.
- Modern, minimal, responsive UI (usable on a tablet/phone browser on the LAN).
- Currency INR; amounts shown in Indian grouping (₹1,23,456.00).

## 6. Out of scope for v1 (do not build)
Leave balances/approvals workflow, holidays calendar, shifts, biometric/geo check-in, PF/ESI/TDS
calculation, recruitment, appraisal, email/SMS, multi-company, employee self-service login, mobile app.
(All are possible later; the permission table and schema are built so they can be added.)

## 7. Assumptions and open questions — confirmed with the Owner on 2026-11-12
| # | Question | Default used |
|---|---|---|
| Q1 | Exact ID format? "EMP00----" read as `EMP00` + 4 digits | `EMP000001`, `EMP000002`… configurable |
| Q2 | Manager = dashboard + directory (no pay) + attendance | as stated; no payroll |
| Q3 | Can Managers/Accounts add/edit/archive employees? | No — Owner only |
| Q4 | Paid leaves allowed per month | **0 — every leave day is unpaid** |
| Q5 | Salary basis for per-day rate | basic ÷ calendar days in month |
| Q6 | Overtime pay rate | 1.0× per-day rate (full OT = 1 day, half = 0.5 day) |
| Q7 | Half day | counts as half a day of pay deduction |
| Q8 | Weekly off | Sunday; no attendance needed, paid |
| Q9 | Supervisor role from the earlier brief | dropped; can be added as a 4th role later |
| Q10 | Statutory deductions (PF/ESI/TDS) | not calculated; use "Other deduction" manually |

Q1, Q4, Q6 and Q8 are Settings values the Owner can change at runtime. Q2, Q3, Q5, Q7 and Q9 are
code rules (`src/permissions.js`, `src/modules/payroll/calc.js`) — changing them means editing that
file **and** its tests. Q4 was confirmed as 0 and is applied by migration
`002_paid_leaves_default.sql`.

## 8. Definition of done (v1)
All automated tests pass (`npm test`); security checklist in `docs/SECURITY.md` §9 is fully ticked;
the Owner can run a complete month (enter attendance → payroll → payslip PDFs → finalize) on the
target PC without developer help.
