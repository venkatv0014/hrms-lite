// All date logic lives here (DESIGN.md §5). Dates are "YYYY-MM-DD" local calendar
// dates, months are "YYYY-MM"; UTC helpers avoid timezone shifts.

export const MONTH_NAMES = Object.freeze([
  'January',
  'February',
  'March',
  'April',
  'May',
  'June',
  'July',
  'August',
  'September',
  'October',
  'November',
  'December',
]);

export const WEEKDAY_SHORT = Object.freeze(['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']);

const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const MONTH_PATTERN = /^\d{4}-(0[1-9]|1[0-2])$/;

export function isValidIsoDate(value) {
  if (typeof value !== 'string' || !DATE_PATTERN.test(value)) return false;
  const [year, month, day] = value.split('-').map(Number);
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  const date = new Date(Date.UTC(year, month - 1, day));
  return (
    date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day
  );
}

export function isValidMonth(value) {
  return typeof value === 'string' && MONTH_PATTERN.test(value);
}

/** Today on the server's local clock, e.g. "2026-11-12". */
export function todayIso(now = new Date()) {
  const month = String(now.getMonth() + 1).padStart(2, '0');
  const day = String(now.getDate()).padStart(2, '0');
  return `${now.getFullYear()}-${month}-${day}`;
}

export function currentMonth(now = new Date()) {
  return todayIso(now).slice(0, 7);
}

export function monthOf(date) {
  return String(date).slice(0, 7);
}

export function daysInMonth(month) {
  if (!isValidMonth(month)) return 0;
  const [year, monthNumber] = month.split('-').map(Number);
  return new Date(Date.UTC(year, monthNumber, 0)).getUTCDate();
}

export function monthDates(month) {
  const count = daysInMonth(month);
  return Array.from({ length: count }, (_, index) => `${month}-${String(index + 1).padStart(2, '0')}`);
}

/** 0 = Sunday … 6 = Saturday. Returns -1 for an invalid date. */
export function dayOfWeek(date) {
  if (!isValidIsoDate(date)) return -1;
  const [year, month, day] = date.split('-').map(Number);
  return new Date(Date.UTC(year, month - 1, day)).getUTCDay();
}

export function isWeeklyOff(date, weeklyOffDay) {
  return dayOfWeek(date) === Number(weeklyOffDay);
}

export function weekdayShort(date) {
  return WEEKDAY_SHORT[dayOfWeek(date)] ?? '';
}

/** "2026-11" -> "November 2026". */
export function monthLabel(month) {
  if (!isValidMonth(month)) return '';
  const [year, monthNumber] = month.split('-').map(Number);
  return `${MONTH_NAMES[monthNumber - 1]} ${year}`;
}

/** "2026-01" + 1 -> "2026-02"; handles year rollover and negative deltas. */
export function addMonths(month, delta) {
  if (!isValidMonth(month)) return '';
  const [year, monthNumber] = month.split('-').map(Number);
  const total = year * 12 + (monthNumber - 1) + delta;
  const nextYear = Math.floor(total / 12);
  const nextMonth = total % 12;
  return `${nextYear}-${String(nextMonth + 1).padStart(2, '0')}`;
}

/** The last `count` months ending with the current one, oldest first. */
export function lastMonths(count, now = new Date()) {
  const current = currentMonth(now);
  return Array.from({ length: count }, (_, index) => addMonths(current, index - (count - 1)));
}

/** "2026-11-12" -> "Thu, 12 November 2026". */
export function dateLabel(date) {
  if (!isValidIsoDate(date)) return '';
  const [year, monthNumber, day] = date.split('-').map(Number);
  return `${weekdayShort(date)}, ${day} ${MONTH_NAMES[monthNumber - 1]} ${year}`;
}

/** "2026-11-12" -> "12-Nov-2026" (payslip header). Accepts an ISO timestamp too. */
export function shortDateLabel(value) {
  const date = String(value ?? '').slice(0, 10);
  if (!isValidIsoDate(date)) return '';
  const [year, monthNumber, day] = date.split('-').map(Number);
  return `${String(day).padStart(2, '0')}-${MONTH_NAMES[monthNumber - 1].slice(0, 3)}-${year}`;
}

/** UTC ISO timestamp (what the DB stores) -> the same style, for audit/UI headers. */
export function timestampLabel(value) {
  return shortDateLabel(value);
}
