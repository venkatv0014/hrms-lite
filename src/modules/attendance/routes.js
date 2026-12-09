import {
  addMonths,
  currentMonth,
  dateLabel,
  isValidIsoDate,
  isValidMonth,
  monthLabel,
  todayIso,
  weekdayShort,
} from '../../lib/dates.js';
import { hasPermission, viewLocals, withPermission } from '../../permissions.js';
import {
  AttendanceError,
  composeOption,
  getDaySheet,
  getEmployeeCalendar,
  getMonthOverview,
  isMonthFinalized,
  saveAttendance,
  saveEmployeeMonth,
  saveMonthGrid,
} from './service.js';

const NOTICES = {
  saved: 'Attendance saved.',
};

const STATUS_FIELD = /^status_(\d+)$/;
const PLUS_FIELD = /^plus_(\d+)$/;
const DAY_FIELD = /^day_(\d{4}-\d{2}-\d{2})$/;
const SUBDAY_FIELD = /^sub_(\d{4}-\d{2}-\d{2})$/;
const CELL_FIELD = /^cell_(\d+)_(\d{4}-\d{2}-\d{2})$/;

function can(request, permission) {
  return hasPermission(request.user.role, permission);
}

function parseId(raw) {
  if (!/^\d+$/.test(String(raw))) return null;
  const id = Number(raw);
  return Number.isSafeInteger(id) && id > 0 ? id : null;
}

/**
 * Reads `status_<employeeId>` fields into a Map. Unknown fields are ignored; the service
 * re-validates every id against the active employees (SECURITY.md §2 B-01/B-02).
 */
function parseEntries(body = {}) {
  const mains = new Map();
  const plus = new Map();
  for (const [field, raw] of Object.entries(body)) {
    const main = STATUS_FIELD.exec(field);
    const addon = PLUS_FIELD.exec(field);
    const match = main ?? addon;
    if (!match) continue;
    const employeeId = Number(match[1]);
    if (!Number.isSafeInteger(employeeId) || employeeId < 1) continue;
    (main ? mains : plus).set(employeeId, String(raw ?? ''));
  }

  // The day sheet posts a main entry (status_<id>: P / L / D / blank) and an optional "+" add-on
  // (plus_<id>: H / OH / OF). An add-on only makes sense on Present; anything else is rejected
  // by the service as an invalid option rather than silently dropped.
  const entries = new Map();
  for (const [employeeId, mainValue] of mains) {
    const addon = plus.get(employeeId) ?? '';
    if (!addon) entries.set(employeeId, mainValue);
    else entries.set(employeeId, composeOption(mainValue, addon) ?? '__invalid_addon__');
  }
  return entries;
}

/** Reads `day_<YYYY-MM-DD>` fields (the employee calendar) into a Map date -> option. */
function parseDayEntries(body = {}) {
  const mains = new Map();
  const subs = new Map();
  for (const [field, raw] of Object.entries(body)) {
    const main = DAY_FIELD.exec(field);
    const addon = SUBDAY_FIELD.exec(field);
    if (main) mains.set(main[1], String(raw ?? ''));
    else if (addon) subs.set(addon[1], String(raw ?? ''));
  }
  // day_<date> is the main entry and sub_<date> the optional sub-entry added to it.
  const entries = new Map();
  for (const [date, mainValue] of mains) {
    const addon = subs.get(date) ?? '';
    entries.set(date, addon ? (composeOption(mainValue, addon) ?? '__invalid_addon__') : mainValue);
  }
  return entries;
}

/** Reads `cell_<employeeId>_<date>` fields posted by the month grid's edit mode. */
function parseCellEntries(body = {}) {
  const entries = [];
  for (const [field, raw] of Object.entries(body)) {
    const match = CELL_FIELD.exec(field);
    if (match) entries.push({ employeeId: Number(match[1]), date: match[2], option: String(raw ?? '') });
  }
  return entries;
}

// [value, short text] pairs for the main and sub-entry dropdowns.
const MAIN_CHOICES = [['', '—'], ['present', 'P'], ['leave', 'L'], ['holiday', 'D'], ['weekly_off', 'W']];
const SUB_CHOICES = [['', '+'], ['half_day', 'H'], ['ot_half', 'OH'], ['ot_full', 'OF']];

function monthFromQuery(raw) {
  const month = String(raw ?? '').trim();
  return isValidMonth(month) ? month : null;
}

export function registerAttendanceRoutes(app) {
  const { db } = app;

  function renderOverview(request, reply, { month, search = '', error = '', status = 200, noticeKey = '' }) {
    const overview = getMonthOverview(db, month, { search });
    reply.code(status);
    return reply.view(
      'layout.ejs',
      viewLocals(request, {
        title: `Attendance · ${monthLabel(month)}`,
        active: 'attendance',
        view: 'attendance/month.ejs',
        tab: 'month',
        month,
        monthText: monthLabel(month),
        previousMonth: addMonths(month, -1),
        nextMonth: addMonths(month, 1),
        thisMonth: currentMonth(),
        today: todayIso(),
        columns: overview.columns,
        rows: overview.rows,
        summary: overview.summary,
        search: overview.search,
        finalized: overview.finalized,
        canMark: can(request, 'attendance:mark') && !overview.finalized,
        mainChoices: MAIN_CHOICES,
        subChoices: SUB_CHOICES,
        notice: NOTICES[noticeKey] ?? '',
        error,
      }),
    );
  }

  function renderDay(
    request,
    reply,
    { date, preselectAll = '', overrides = null, error = '', status = 200, noticeKey = '' },
  ) {
    const sheet = getDaySheet(db, date, { preselectAll, overrides });
    const finalized = isMonthFinalized(db, date.slice(0, 7));

    reply.code(status);
    return reply.view(
      'layout.ejs',
      viewLocals(request, {
        title: `Attendance · ${dateLabel(date)}`,
        active: 'attendance',
        view: 'attendance/day.ejs',
        tab: 'day',
        date,
        month: date.slice(0, 7),
        dateText: dateLabel(date),
        weekday: weekdayShort(date),
        previousDate: addDays(date, -1),
        nextDate: addDays(date, 1),
        today: todayIso(),
        rows: sheet.rows,
        weeklyOff: sheet.weeklyOff,
        finalized,
        canMark: can(request, 'attendance:mark') && !finalized,
        notice: NOTICES[noticeKey] ?? '',
        error,
      }),
    );
  }

  function renderEmployee(
    request,
    reply,
    { employeeId, month, overrides = null, error = '', status = 200, noticeKey = '' },
  ) {
    const calendar = getEmployeeCalendar(db, month, employeeId, { overrides, today: todayIso() });
    if (!calendar) return reply.callNotFound();

    reply.code(status);
    return reply.view(
      'layout.ejs',
      viewLocals(request, {
        title: `${calendar.employee.name} · ${monthLabel(month)}`,
        active: 'attendance',
        view: 'attendance/employee.ejs',
        tab: 'employee',
        month,
        monthText: monthLabel(month),
        previousMonth: addMonths(month, -1),
        nextMonth: addMonths(month, 1),
        thisMonth: currentMonth(),
        calendar,
        mainChoices: MAIN_CHOICES,
        subChoices: SUB_CHOICES,
        weekdayHeads: ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'],
        canMark: can(request, 'attendance:mark') && !calendar.finalized,
        notice: NOTICES[noticeKey] ?? '',
        error,
      }),
    );
  }

  /** The month overview is the landing page: a calendar of the whole team. */
  app.get('/attendance', withPermission('attendance:view'), (request, reply) => {
    const rawMonth = String(request.query?.month ?? '').trim();
    const month = monthFromQuery(rawMonth);
    if (rawMonth && !month) {
      return renderOverview(request, reply, {
        month: currentMonth(),
        error: 'Enter a valid month (YYYY-MM).',
        status: 400,
      });
    }
    return renderOverview(request, reply, {
      month: month ?? currentMonth(),
      search: String(request.query?.q ?? ''),
      noticeKey: String(request.query?.notice ?? ''),
    });
  });

  app.post('/attendance/month', withPermission('attendance:mark'), (request, reply) => {
    const body = request.body ?? {};
    const month = monthFromQuery(body.month);
    if (!month) return reply.callNotFound();

    try {
      saveMonthGrid(db, request.user, { month, entries: parseCellEntries(body) }, request.ip);
    } catch (error) {
      if (!(error instanceof AttendanceError)) throw error;
      return renderOverview(request, reply, { month, error: error.message, status: error.statusCode });
    }
    return reply.redirect(`/attendance?month=${month}&notice=saved`);
  });

  // Old bookmark / link: the matrix now lives at /attendance.
  app.get('/attendance/month', withPermission('attendance:view'), (request, reply) => {
    const month = monthFromQuery(request.query?.month);
    return reply.redirect(month ? `/attendance?month=${month}` : '/attendance');
  });

  app.get('/attendance/day', withPermission('attendance:view'), (request, reply) => {
    const rawDate = String(request.query?.date ?? '').trim();

    if (rawDate && !isValidIsoDate(rawDate)) {
      return renderDay(request, reply, {
        date: todayIso(),
        error: 'Enter a valid date (YYYY-MM-DD).',
        status: 400,
      });
    }

    return renderDay(request, reply, {
      date: rawDate || todayIso(),
      preselectAll: ['present', 'holiday'].includes(String(request.query?.all ?? ''))
        ? String(request.query.all)
        : '',
      noticeKey: String(request.query?.notice ?? ''),
    });
  });

  app.post('/attendance', withPermission('attendance:mark'), (request, reply) => {
    const body = request.body ?? {};
    const date = String(body.date ?? '').trim();
    const entries = parseEntries(body);

    try {
      saveAttendance(db, request.user, { date, entries }, request.ip);
    } catch (error) {
      if (!(error instanceof AttendanceError)) throw error;
      return renderDay(request, reply, {
        date: isValidIsoDate(date) ? date : todayIso(),
        overrides: entries,
        error: error.message,
        status: error.statusCode,
      });
    }

    return reply.redirect(`/attendance/day?date=${date}&notice=saved`);
  });

  app.get('/attendance/employee/:id', withPermission('attendance:view'), (request, reply) => {
    const employeeId = parseId(request.params.id);
    if (!employeeId) return reply.callNotFound();

    const rawMonth = String(request.query?.month ?? '').trim();
    const month = monthFromQuery(rawMonth);
    if (rawMonth && !month) return reply.callNotFound();

    return renderEmployee(request, reply, {
      employeeId,
      month: month ?? currentMonth(),
      noticeKey: String(request.query?.notice ?? ''),
    });
  });

  app.post('/attendance/employee/:id', withPermission('attendance:mark'), (request, reply) => {
    const employeeId = parseId(request.params.id);
    if (!employeeId) return reply.callNotFound();

    const body = request.body ?? {};
    const month = monthFromQuery(body.month);
    if (!month) return reply.callNotFound();
    const entries = parseDayEntries(body);

    try {
      saveEmployeeMonth(db, request.user, { employeeId, month, entries }, request.ip);
    } catch (error) {
      if (!(error instanceof AttendanceError)) throw error;
      return renderEmployee(request, reply, {
        employeeId,
        month,
        overrides: entries,
        error: error.message,
        status: error.statusCode,
      });
    }

    // "Save & next" keeps a bulk review moving without going back to the overview.
    if (String(body.after ?? '') === 'next') {
      const calendar = getEmployeeCalendar(db, month, employeeId);
      if (calendar?.next) return reply.redirect(`/attendance/employee/${calendar.next.id}?month=${month}&notice=saved`);
    }
    return reply.redirect(`/attendance/employee/${employeeId}?month=${month}&notice=saved`);
  });
}

/** "2026-11-30" + 1 -> "2026-12-01" using UTC arithmetic (no timezone drift). */
function addDays(date, delta) {
  const [year, month, day] = date.split('-').map(Number);
  const moved = new Date(Date.UTC(year, month - 1, day + delta));
  return moved.toISOString().slice(0, 10);
}
