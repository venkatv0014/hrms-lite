import { lastMonths, monthLabel, todayIso } from '../../lib/dates.js';

/**
 * Dashboard aggregates (PRD §4.2). Every query is parameterised and reads only
 * attendance/employee data — no salary is selected, so every role can view this page.
 */
export function getTodayCounts(db, date = todayIso()) {
  const activeEmployees = db
    .prepare("SELECT COUNT(*) AS count FROM employees WHERE status = 'active' AND (left_on IS NULL OR left_on >= ?)")
    .get(date).count;

  const today = db
    .prepare(
      `SELECT
         SUM(CASE WHEN a.status = 'present' THEN 1 ELSE 0 END) AS present,
         SUM(CASE WHEN a.status = 'leave' THEN 1 ELSE 0 END) AS on_leave,
         SUM(CASE WHEN a.status = 'half_day' THEN 1 ELSE 0 END) AS half_day,
         SUM(CASE WHEN a.status = 'holiday' THEN 1 ELSE 0 END) AS holiday,
         SUM(CASE WHEN a.ot_half_units > 0 THEN 1 ELSE 0 END) AS overtime,
         COUNT(*) AS marked
       FROM attendance a
       JOIN employees e ON e.id = a.employee_id AND e.status = 'active'
       WHERE a.work_date = ?`,
    )
    .get(date);

  const marked = today.marked ?? 0;
  return {
    activeEmployees,
    presentToday: today.present ?? 0,
    leaveToday: today.on_leave ?? 0,
    halfToday: today.half_day ?? 0,
    holidayToday: today.holiday ?? 0,
    overtimeToday: today.overtime ?? 0,
    markedToday: marked,
    notMarkedToday: Math.max(0, activeEmployees - marked),
  };
}

/** Who is on leave today: name, employee ID, designation (PRD §4.2 item 3). */
export function getOnLeaveToday(db, date = todayIso()) {
  return db
    .prepare(
      `SELECT e.id, e.emp_code, e.name, e.designation
       FROM attendance a
       JOIN employees e ON e.id = a.employee_id
       WHERE a.work_date = ? AND a.status = 'leave' AND e.status = 'active'
       ORDER BY e.emp_code`,
    )
    .all(date)
    .map((row) => ({
      id: row.id,
      empCode: row.emp_code,
      name: row.name,
      designation: row.designation,
    }));
}

/** Present days and leave days per month for the last `count` months (oldest first). */
export function getMonthlyTrend(db, count = 12, now = new Date()) {
  const months = lastMonths(count, now);
  const from = `${months[0]}-01`;
  const to = `${months[months.length - 1]}-31`;

  const rows = db
    .prepare(
      `SELECT substr(work_date, 1, 7) AS month,
              SUM(CASE WHEN status = 'present' THEN 1 ELSE 0 END) AS present_days,
              SUM(CASE WHEN status = 'leave' THEN 1 ELSE 0 END) AS leave_days
       FROM attendance
       WHERE work_date BETWEEN ? AND ?
       GROUP BY month`,
    )
    .all(from, to);

  const byMonth = new Map(rows.map((row) => [row.month, row]));

  return months.map((month) => {
    const row = byMonth.get(month);
    return {
      month,
      label: monthLabel(month).slice(0, 3),
      presentDays: row?.present_days ?? 0,
      leaveDays: row?.leave_days ?? 0,
    };
  });
}
