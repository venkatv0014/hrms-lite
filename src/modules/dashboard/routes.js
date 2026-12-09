import { dateLabel, isWeeklyOff, todayIso } from '../../lib/dates.js';
import { barChart } from '../../lib/svg-charts.js';
import { viewLocals, withPermission } from '../../permissions.js';
import { readWeeklyOffDay } from '../attendance/service.js';
import { getMonthlyTrend, getOnLeaveToday, getTodayCounts } from './service.js';

export function registerDashboardRoutes(app) {
  const { db } = app;

  // The dashboard is a read-only glance at today's attendance (Director decision 2026-11-17): no
  // to-do lists and no shortcut buttons; the tabs are for doing things.
  app.get('/', withPermission('dashboard:view'), (request, reply) => {
    const today = todayIso();
    const counts = getTodayCounts(db, today);
    const trend = getMonthlyTrend(db, 12);
    const presentTotal = trend.reduce((sum, row) => sum + row.presentDays, 0);
    const leaveTotal = trend.reduce((sum, row) => sum + row.leaveDays, 0);

    return reply.view(
      'layout.ejs',
      viewLocals(request, {
        title: 'Dashboard',
        active: 'dashboard',
        view: 'dashboard.ejs',
        today,
        todayText: dateLabel(today),
        weeklyOffToday: isWeeklyOff(today, readWeeklyOffDay(db)),
        counts,
        onLeave: getOnLeaveToday(db, today),
        presentTotal,
        leaveTotal,
        presentChart: barChart({
          title: 'Present days by month, last 12 months',
          series: trend.map((row) => ({ label: row.label, value: row.presentDays })),
          kind: 'present',
        }),
        leaveChart: barChart({
          title: 'Leave days by month, last 12 months',
          series: trend.map((row) => ({ label: row.label, value: row.leaveDays })),
          kind: 'leave',
        }),
      }),
    );
  });
}
