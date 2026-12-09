# PAYROLL — Calculation rules and payslip spec

All pay is computed in **one pure function**: `calcPayroll(input) → result` in
`src/modules/payroll/calc.js`. No DB access, no dates from the clock, no floats for money.

**Confirmed defaults (Owner, 2026-11-12 — PRD §7):** employee ID `EMP00` + 4 digits · weekly off
Sunday (paid, no attendance needed) · **paid leaves per month = 0** (every leave day is loss of pay) ·
overtime 1.0× the per-day rate · half day = half a day of pay deduction. The first three are Settings
values; the rest are code rules below.

**Pay-basis rules (Owner, 2026-11-13 — supersede "÷ calendar days"):**
- Basic = pay for a 30-day month. Every month is priced as **30 days**, except **February = 28**.
  The per-day rate is `basic ÷ basisDays` (30, or 28 in February).
- A **31-day month** (and the 29th day of a **leap February**) has **one extra day that is paid in full**
  on top of the basic (`extraDayPay = basic ÷ basisDays`).
- Working days Monday–Saturday; the weekly off (Sunday) is paid.
- **Sunday pay cut:** unpaid leave days beyond 2 cost one weekly-off day each: 3 leaves → 1 Sunday, 4 → 2,
  and so on, capped at the number of weekly-off days in that month. Half days never count toward this.
- Overtime is by half/full day, never by hours: `per-day rate × half-units ÷ 2` is added to pay.

## 1. Units
- Money: integer paise. Half-day quantities: integer "half-units" (1 day = 2 half-units).
- `divRound(n, d)` = integer division rounded half-up: `Math.floor((2*n + d) / (2*d))` (for n ≥ 0, d > 0).

## 2. Inputs to `calcPayroll`
```
{
  basicPaise,               // from employee at calculation time
  daysInMonth,              // 28..31 (calendar); pay basis is derived from it (30, or 28 for February)
  weeklyOffDays,            // count of weekly-off days (Sundays) in the month, computed by payroll/service.js
  presentHalfUnits,         // 2 per Present day (incl. OT days), 1 per Half-day
  leaveDays,                // count of 'leave' days
  halfDayCount,             // count of 'half_day' days
  otHalfUnits,              // sum of ot_half_units (1 = half day OT, 2 = full day OT)
  notCoveredDays,           // days before joining / after archive date inside the month (treated unpaid)
  unmarkedDays,             // working days with no attendance row (warning; blocks finalize)
  settings: { paidLeavesPerMonth, otMultiplierBp },   // bp: 10000 = 1.0×
  bonusPaise, incentivePaise, otherDeductionPaise,
  pfDeductionPaise          // fixed monthly PF from the employee; 0 when PF is switched off
}
```

## 3. Rules
1. `paidLeaveDays   = min(leaveDays, paidLeavesPerMonth)`
2. `unpaidLeaveDays = leaveDays − paidLeaveDays`
3. `lopHalfUnits    = 2*(unpaidLeaveDays + notCoveredDays) + halfDayCount`   (half day = 0.5 day unpaid)
   `basisDays = daysInMonth <= 29 ? 28 : 30`
4. `leaveDeductionPaise = divRound(basicPaise * lopHalfUnits, 2 * basisDays)`
5. `otPayPaise = divRound(basicPaise * otHalfUnits * otMultiplierBp, 2 * basisDays * 10000)`
6. `totalEarningsPaise = basicPaise + extraDayPayPaise + bonusPaise + incentivePaise + otPayPaise`
7. `totalDeductionsPaise = leaveDeductionPaise + sundayDeductionPaise + pfDeductionPaise + otherDeductionPaise`
8. `netPaise = totalEarningsPaise − totalDeductionsPaise`   (if negative → still return it, set `warnings: ['NEGATIVE_NET']`; UI blocks payslip generation until fixed)
9. Weekly-off days (default Sunday) need no attendance entry, are neither worked nor leave, and are paid
   (they are inside the monthly basic).
11. `extraPaidDays = daysInMonth − basisDays` (1 for a 31-day month or leap February, else 0);
    `extraDayPayPaise = divRound(basicPaise * extraPaidDays, basisDays)`.
12. `sundayCutDays = min(max(0, unpaidLeaveDays − 2), weeklyOffDays)`;
    `sundayDeductionPaise = divRound(basicPaise * sundayCutDays, basisDays)`.
10. Overtime exists only with status Present (DB check). "Overtime half" = Present + 1 OT half-unit,
    "Overtime full" = Present + 2 OT half-units.

Result also returns the attendance summary for the payslip:
`workedDays = presentHalfUnits / 2` (display as e.g. `22.5`), `leaveDays`, `paidLeaveDays`,
`unpaidLeaveDays`, `halfDays`, `otDays = otHalfUnits / 2`, `unmarkedDays`.

14. **Paid public holiday ("D", Owner request 2026-11-17):** attendance status `holiday` is paid inside the monthly
    basic, is not worked, is not leave (no deduction, never counts toward the Sunday cut) and is never "unmarked".
    Overtime cannot be recorded on it (use Present + OT instead). `calcPayroll` is unchanged: the service simply
    adds nothing for these days.
18. **Main entries and sub-entries (Director, 2026-11-17):** a day has a MAIN entry marked in the morning (P present,
    L leave, D paid holiday, W weekly off) and an optional SUB-entry added later without replacing it (H half-day leave,
    OH / OF overtime half / full day). Allowed pairs: P + H / OH / OF; D + OH / OF; W + OH / OF; L takes none. Work on a
    paid day (D or W) is therefore overtime and is paid as such (D + OF = +1 day). The sub-entry author and time are stored
    separately from the main entry's. A stored W outside the standard weekly off is paid and is flagged in the review.
16. **Work on a weekly off (Director, 2026-11-17):** the weekly off is already paid inside the basic, so work on it is
    overtime. The only entries allowed on a weekly-off date are blank (W), Present + OH and Present + OF; plain Present,
    Half day, Leave and Paid holiday are refused (records that already exist and are unchanged never block a save). Work on a
    paid holiday is recorded the same way (change D to Present + OH/OF). The payroll review flags any older plain-Present
    work on those days as unpaid.
17. **Pay date and approval:** finalizing needs every employee verified in the payroll review and records the pay date
    (default today; between the payroll month and three months after). It is printed on new payslips and e-mailed with the
    monthly reports.
15. **Opening a month writes nothing.** A `payroll_runs` row is created only by an adjustment, a payslip or
    finalize. `Clear draft` removes a draft's adjustments (rows with payslips are reset to zero).
13. **Provident Fund (Owner request 2026-11-17):** each employee has a PF switch. When on, the employee has a PF
    number and a fixed monthly deduction (`pf_deduction_paise`, never more than basic). `payroll/service.js` passes
    that amount as `pfDeductionPaise` (0 when off); `calcPayroll` only adds it to deductions. PF is **not** pro-rated
    for leave or part months. Finalized months use the frozen value; payslip snapshots store the amount and the PF number.

## 4. Test vectors (must be in `test/payroll-calc.test.js`)

**V1 — worked example (30-day month).** basic ₹30,000 (3,000,000 paise); 3 leaves; 1 half-day;
OT: one full + one half (otHalfUnits = 3); paidLeaves=1; ot×1.0; bonus ₹2,000; incentive ₹500; other deduction ₹300.
- paidLeaveDays 1, unpaidLeaveDays 2, lopHalfUnits = 2·2 + 1 = 5
- leaveDeduction = 3,000,000·5 / 60 = **250,000** paise (₹2,500)
- otPay = 3,000,000·3·10000 / (2·30·10000) = **150,000** (₹1,500)
- totalEarnings = 3,000,000 + 200,000 + 50,000 + 150,000 = **3,400,000** (₹34,000)
- totalDeductions = 250,000 + 30,000 = **280,000** (₹2,800)
- net = **3,120,000** (₹31,200)

**V2 — perfect attendance:** no leaves, no OT, no adjustments → net = basic.
**V3 — rounding:** basic ₹10,001 in a 31-day month, 1 unpaid leave → `divRound(1000100·2, 62)` — assert exact paise.
**V4 — February (28 days) vs 31 days:** same inputs produce different per-day values; assert both.
**V5 — mid-month joiner:** joined on 11th of a 30-day month → notCoveredDays = 10 → deduction for 10 days.
**V6 — negative net:** large other deduction → `NEGATIVE_NET` warning present.
**V7 — paid leaves = 0 and = 2:** assert unpaid counts change accordingly.
**V8 — OT multiplier 2.0 (20000 bp):** otPay doubles.
**V9 — all inputs zero salary:** returns zeros, no NaN.
**V11 — pay basis:** basic ₹30,000: 30-day month net ₹30,000; 31-day month ₹31,000 (extra day ÷ 30);
February 28 days ₹30,000; leap February 29 days basic + 1 day at ÷ 28 (extra 107,143 paise).
**V12 — Sunday cut (4 Sundays, 0 paid leaves):** 2 leaves → 0, 3 → 1, 4 → 2, 5 → 3, 6 → 4, 9 → 4 (capped).
4 leaves, basic ₹30,000, 30-day month: 4 × ₹1,000 = ₹4,000 + 2 Sundays ₹2,000 = ₹6,000 deducted.
**V13 — half days never trigger a Sunday cut;** paid leaves reduce unpaid leave before the cut is counted.
**V14 — overtime:** ₹30,000 in a 31-day month: full OT day = ₹1,000 (÷ 30), half = ₹500; February ÷ 28.

**V15 — PF:** basic ₹30,000, full attendance, PF ₹1,800, other deduction ₹300 → deductions ₹2,100, net ₹27,900.
PF is unchanged by leave; PF larger than pay still gives the negative-net warning (`test/pf.test.js`).

**V10 — the confirmed default (paidLeaves = 0):** same inputs as V1 → paidLeaveDays 0, unpaidLeaveDays 3,
lopHalfUnits = 2·3 + 1 = 7 → leaveDeduction = 3,000,000·7 / 60 = **350,000** (₹3,500), net = **3,020,000**
(₹30,200).

## 5. Monthly payroll list (draft run)
- Opening `/payroll/YYYY-MM` creates the `payroll_runs` row if missing (draft) and shows one row per
  eligible employee: **active** employees, plus employees archived **during or after** that month.
  Employees whose `joined_on` is after the month end are excluded.
- Attendance → inputs is done by `payroll/service.js` (counts via SQL, bound parameters), then
  `calcPayroll`. Values are recomputed on every view while the run is a draft.
- Warning banner when `unmarkedDays > 0` for any employee (links to the monthly attendance matrix).
- Columns: Employee, ID, Basic, Worked days, Leaves, Half days, OT days, Leave deduction, OT pay,
  Bonus, Incentive, Other deduction, **Gross**, **Net**, Actions (`Adjust & Payslip`).

## 6. Lifecycle and immutability
1. **Draft:** attendance editable; adjustments editable; payslips can be generated (each generation = new version).
2. **Finalize** (needs `payroll:finalize`): refused if any `unmarkedDays > 0` or any `NEGATIVE_NET`.
   Freezes each `payroll_items.frozen_json` with the calculated result and sets status `finalized`.
   After finalize: attendance for that month is read-only; adjustments rejected; payslips can still be
   *downloaded*; new payslip versions can only be generated from the frozen data.
3. **Unlock** (Owner only): status back to `draft`, clears `frozen_json`, audit entry with reason.
   Previously issued payslips remain (they are snapshots) and stay downloadable.
4. **Payslip generation:** compute with the current inputs → build snapshot → insert `payslips` row with
   `version = max+1`. The snapshot includes company header, employee name/id/designation, month, all
   amounts, attendance summary, adjustment note, generated-by name and `generatedAt`. Nothing is read from
   live tables when rendering the PDF.

## 7. Payslip layout (A4, portrait) — `src/pdf/payslip.js`
```
[Company name]                              PAYSLIP
[Company address]                           Month: April 2026
                                            Payslip no: PS-202604-EMP000001-v2
                                            Date generated: 30-Apr-2026
-------------------------------------------------------------------
Employee name: …        Employee ID: …        Designation: …
-------------------------------------------------------------------
ATTENDANCE SUMMARY
Days in month | Worked days | Leaves (paid / unpaid) | Half days | Overtime days
-------------------------------------------------------------------
EARNINGS                         Amount (₹)   DEDUCTIONS               Amount (₹)
Basic salary                     30,000.00    Leave deduction            2,500.00
Bonus                             2,000.00    Other deduction (note)       300.00
Incentive                           500.00
Overtime pay                      1,500.00
Total earnings                   34,000.00    Total deductions           2,800.00
-------------------------------------------------------------------
NET PAY (Total earnings − Total deductions)                  ₹ 31,200.00
Rupees thirty-one thousand two hundred only
-------------------------------------------------------------------
This is a computer-generated payslip.
```
Rules: Indian digit grouping, two decimals, right-aligned numbers, built-in PDF fonts (Helvetica) so no
font files are needed; the ₹ glyph is not in Helvetica — print `Rs.` unless a vendored font with ₹ is added
(requires user approval and a checksum entry). Filename: `Payslip_<emp_code>_<YYYY-MM>_v<version>.pdf`.
Response headers: `Content-Type: application/pdf`, `Content-Disposition: attachment`, `Cache-Control: no-store`.

## 8. Not included in v1
ESI, professional tax, TDS, arrears, loans/advances schedule, leave encashment, holiday calendar.
Use "Other deduction" with a note until the Owner asks for these. (PF is now supported — rule 13.)
