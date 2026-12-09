// Builds and sends the report mails: the 11:00 / 21:00 daily attendance report and the monthly
// attendance + payroll reports sent when the Director approves a month.
import { dateLabel, monthLabel, todayIso } from '../../lib/dates.js';
import { formatINR } from '../../lib/money.js';
import { writeAudit } from '../audit/service.js';
import { readCompany } from '../payslips/service.js';
import { buildPayrollMonth, getRun } from '../payroll/service.js';
import { isMailConfigured, readMailConfig, sendMail, writeSetting } from './mailer.js';
import { buildReport, toCsv } from './service.js';

const WINDOW_MINUTES = 60; // a missed slot is still sent if the app starts within this window
const RETRY_MINUTES = 10;

function attachment(type, period, report) {
  return { filename: 'report-' + type + '-' + period + '.csv', content: toCsv(report), contentType: 'text/csv; charset=utf-8' };
}

/** The daily attendance mail: counts, who is on leave, who is still not marked, plus the CSV. */
export function buildDailyMail(db, date, slotLabel) {
  const { report } = buildReport(db, 'daily', date);
  const byStatus = (label) => report.rows.filter((row) => row[3] === label).map((row) => row[1] + ' (' + row[0] + ')');
  const notMarked = byStatus('Not marked');
  const onLeave = byStatus('Leave');
  const lines = [
    report.title,
    report.summary,
    '',
    'On leave: ' + (onLeave.length ? onLeave.join(', ') : 'none'),
    'Not marked yet: ' + (notMarked.length ? notMarked.join(', ') : 'none'),
    '',
    'The full list is attached as a spreadsheet (CSV).',
  ];
  return {
    subject: 'Attendance report ' + slotLabel + ' · ' + dateLabel(date) + ' · ' + readCompany(db).name,
    text: lines.join('\n'),
    attachments: [attachment('daily', date, report)],
  };
}

/** Monthly attendance + payroll register, with the pay date the Director approved. */
export function buildMonthlyMail(db, month) {
  const attendance = buildReport(db, 'monthly', month).report;
  const payroll = buildReport(db, 'payroll', month).report;
  const run = getRun(db, month);
  const totals = 'Net payable: ' + formatINR(buildPayrollMonth(db, month).totals.netPaise);
  const lines = [
    'Payroll for ' + monthLabel(month) + ' was approved.',
    run?.pay_date ? 'Pay date: ' + run.pay_date : '',
    totals,
    '',
    'Attached: monthly attendance report and payroll register (CSV).',
    'This message contains salary information. Keep it confidential.',
  ].filter((line, index, all) => line !== '' || (index > 0 && all[index - 1] !== ''));
  return {
    subject: 'Payroll approved · ' + monthLabel(month) + ' · ' + readCompany(db).name,
    text: lines.join('\n'),
    attachments: [attachment('monthly', month, attendance), attachment('payroll', month, payroll)],
  };
}

function minutesOf(time) {
  const [hours, minutes] = String(time).split(':').map(Number);
  return hours * 60 + minutes;
}

/**
 * Sends whichever daily slots are due. Safe to call every minute: each slot is sent at most once a
 * day, only inside its window, and a failure is retried at most every RETRY_MINUTES.
 */
export async function runScheduledReports(db, cipher, now = new Date(), deps = {}) {
  const config = readMailConfig(db, cipher);
  if (!config.dailyEnabled || !isMailConfigured(config)) return [];

  const today = todayIso(now);
  const nowMinutes = now.getHours() * 60 + now.getMinutes();
  const sent = [];

  for (const [slot, time, label] of [
    ['morning', config.morningTime, config.morningTime],
    ['evening', config.eveningTime, config.eveningTime],
  ]) {
    const due = minutesOf(time);
    if (nowMinutes < due || nowMinutes >= due + WINDOW_MINUTES) continue;
    const lastKey = 'report_last_' + slot;
    if (db.prepare('SELECT value FROM settings WHERE key = ?').get(lastKey)?.value === today) continue;

    const attemptKey = 'report_attempt_' + slot;
    const attempt = db.prepare('SELECT value FROM settings WHERE key = ?').get(attemptKey)?.value ?? '';
    if (attempt && now.getTime() - Date.parse(attempt) < RETRY_MINUTES * 60_000) continue;
    writeSetting(db, attemptKey, now.toISOString());

    try {
      await sendMail(config, buildDailyMail(db, today, label), deps);
      writeSetting(db, lastKey, today);
      writeSetting(db, 'mail_last_error', '');
      writeAudit(db, { action: 'report.email', entity: 'report', entityId: 'daily:' + today, detail: 'sent ' + slot + ' attendance report' });
      sent.push(slot);
    } catch (error) {
      // Only the reason is stored: never the password or the message body.
      writeSetting(db, 'mail_last_error', today + ' ' + slot + ': ' + String(error.message).slice(0, 200));
    }
  }
  return sent;
}

/** Sends the monthly mails after approval. Returns false (and does nothing) when it is switched off. */
export async function sendMonthlyReports(db, cipher, month, deps = {}) {
  const config = readMailConfig(db, cipher);
  if (!config.monthlyEnabled || !isMailConfigured(config)) return false;
  try {
    await sendMail(config, buildMonthlyMail(db, month), deps);
    writeSetting(db, 'mail_last_error', '');
    writeAudit(db, { action: 'report.email', entity: 'report', entityId: 'monthly:' + month, detail: 'sent monthly attendance and payroll reports' });
    return true;
  } catch (error) {
    writeSetting(db, 'mail_last_error', month + ' monthly: ' + String(error.message).slice(0, 200));
    return false;
  }
}

/** Checks once a minute while the app runs; does nothing unless daily reports are on and configured. */
export function startReportScheduler(app, { intervalMs = 60_000 } = {}) {
  const timer = setInterval(() => {
    runScheduledReports(app.db, app.getAadhaarCipher(), new Date(), { transportFactory: app.mailTransportFactory ?? undefined }).catch(
      (error) => app.log.error({ err: error }, 'scheduled report failed'),
    );
  }, intervalMs);
  timer.unref();
  app.addHook('onClose', async () => clearInterval(timer));
  return timer;
}
