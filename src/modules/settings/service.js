import { writeAudit } from '../audit/service.js';
import { ALLOWED_SMTP_PORTS, isValidEmail } from '../reports/mailer.js';

export class SettingsError extends Error {
  constructor(message, statusCode = 400) {
    super(message);
    this.name = 'SettingsError';
    this.statusCode = statusCode;
  }
}

/** Keys the Settings screen owns, in display order (DATABASE.md settings table). */
export const SETTING_KEYS = Object.freeze([
  'company_name',
  'company_address',
  'emp_id_prefix',
  'emp_id_digits',
  'weekly_off_day',
  'paid_leaves_per_month',
  'ot_multiplier_bp',
  'session_idle_minutes',
  'session_max_hours',
  'report_email_to',
  'smtp_host',
  'smtp_port',
  'smtp_secure',
  'smtp_user',
  'smtp_pass_enc',
  'smtp_from',
  'report_morning_time',
  'report_evening_time',
  'report_daily_enabled',
  'report_monthly_enabled',
  'mail_last_error',
]);

// Money rules and the e-mail setup belong to the Director only (an Admin can open Settings but
// cannot change what affects pay or where reports are sent).
const DIRECTOR_ONLY_KEYS = Object.freeze(['weekly_off_day', 'paid_leaves_per_month', 'ot_multiplier_bp']);

export function readSettings(db) {
  const rows = db
    .prepare(`SELECT key, value FROM settings WHERE key IN (${SETTING_KEYS.map(() => '?').join(',')})`)
    .all(...SETTING_KEYS);
  const values = Object.fromEntries(rows.map((row) => [row.key, row.value]));

  return {
    companyName: values.company_name ?? '',
    companyAddress: values.company_address ?? '',
    empIdPrefix: values.emp_id_prefix ?? 'EMP00',
    empIdDigits: Number.parseInt(values.emp_id_digits ?? '4', 10),
    weeklyOffDay: Number.parseInt(values.weekly_off_day ?? '0', 10),
    paidLeavesPerMonth: Number.parseInt(values.paid_leaves_per_month ?? '0', 10),
    otMultiplierBp: Number.parseInt(values.ot_multiplier_bp ?? '10000', 10),
    sessionIdleMinutes: Number.parseInt(values.session_idle_minutes ?? '30', 10),
    sessionMaxHours: Number.parseInt(values.session_max_hours ?? '12', 10),
    reportEmailTo: values.report_email_to ?? '',
    smtpHost: values.smtp_host ?? '',
    smtpPort: Number.parseInt(values.smtp_port ?? '587', 10),
    smtpSecure: values.smtp_secure === '1',
    smtpUser: values.smtp_user ?? '',
    smtpPasswordSet: Boolean(values.smtp_pass_enc),
    smtpFrom: values.smtp_from ?? '',
    reportMorningTime: values.report_morning_time ?? '11:00',
    reportEveningTime: values.report_evening_time ?? '21:00',
    reportDailyEnabled: values.report_daily_enabled === '1',
    reportMonthlyEnabled: values.report_monthly_enabled === '1',
    mailLastError: values.mail_last_error ?? '',
    nextEmployeeNumber: Number.parseInt(
      db.prepare("SELECT value FROM settings WHERE key = 'emp_id_next'").get()?.value ?? '1',
      10,
    ),
  };
}

function text(value, label, maxLength, { allowNewlines = false } = {}) {
  const raw = String(value ?? '').trim();
  if (raw.length > maxLength) {
    throw new SettingsError(`${label} must be ${maxLength} characters or fewer.`);
  }
  // Control characters would break payslips and logs; allow plain newlines only where intended.
  const forbidden = allowNewlines ? /[\u0000-\u0009\u000B-\u001F\u007F]/ : /[\u0000-\u001F\u007F]/;
  if (forbidden.test(raw)) throw new SettingsError(`${label} contains characters that are not allowed.`);
  return raw;
}

function integer(value, label, min, max) {
  const raw = String(value ?? '').trim();
  if (!/^\d+$/.test(raw)) throw new SettingsError(`${label} must be a whole number.`);
  const number = Number(raw);
  if (number < min || number > max) {
    throw new SettingsError(`${label} must be between ${min} and ${max}.`);
  }
  return number;
}

/** Validates and saves every field at once; values are allow-listed, never trusted. */
export function updateSettings(db, actor, rawInput = {}, ip = null, { cipher = null } = {}) {
  const isDirector = actor?.role === 'owner';
  const current = readSettings(db);

  // An Admin's form cannot carry pay rules (the fields are disabled), so they are filled from what is
  // stored; and whatever an Admin posts for those fields is ignored.
  const input = { ...rawInput };
  if (!isDirector) {
    input.weekly_off_day = String(current.weeklyOffDay);
    input.paid_leaves_per_month = String(current.paidLeavesPerMonth);
    input.ot_multiplier_bp = String(current.otMultiplierBp);
  }

  const companyName = text(input.company_name, 'Company name', 120);
  const companyAddress = text(input.company_address, 'Company address', 300, { allowNewlines: true });

  const empIdPrefix = String(input.emp_id_prefix ?? '').trim();
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,9}$/.test(empIdPrefix)) {
    throw new SettingsError(
      'Employee ID prefix must be 1–10 letters, digits, dashes or underscores, starting with a letter or digit.',
    );
  }

  const empIdDigits = integer(input.emp_id_digits, 'Employee ID digits', 1, 8);
  const weeklyOffDay = integer(input.weekly_off_day, 'Weekly off day', 0, 6);
  const paidLeavesPerMonth = integer(input.paid_leaves_per_month, 'Paid leaves per month', 0, 31);
  const otMultiplierBp = integer(input.ot_multiplier_bp, 'Overtime multiplier (basis points)', 0, 50_000);
  const sessionIdleMinutes = integer(input.session_idle_minutes, 'Idle timeout (minutes)', 5, 240);
  const sessionMaxHours = integer(input.session_max_hours, 'Maximum session (hours)', 1, 72);

  if (sessionMaxHours * 60 <= sessionIdleMinutes) {
    throw new SettingsError('The maximum session must be longer than the idle timeout.');
  }

  // The e-mail card always posts its time fields; a post without them (an older client) leaves the
  // e-mail settings untouched instead of switching reports off.
  const hasEmailForm = 'report_morning_time' in input && 'report_evening_time' in input;
  const email = isDirector && hasEmailForm ? validateEmailSettings(input, current, cipher) : {};

  const next = {
    ...email,
    company_name: companyName,
    company_address: companyAddress,
    emp_id_prefix: empIdPrefix,
    emp_id_digits: String(empIdDigits),
    weekly_off_day: String(weeklyOffDay),
    paid_leaves_per_month: String(paidLeavesPerMonth),
    ot_multiplier_bp: String(otMultiplierBp),
    session_idle_minutes: String(sessionIdleMinutes),
    session_max_hours: String(sessionMaxHours),
  };

  db.transaction(() => {
    const statement = db.prepare(
      `INSERT INTO settings (key, value) VALUES (?, ?)
       ON CONFLICT (key) DO UPDATE SET value = excluded.value`,
    );
    for (const [key, value] of Object.entries(next)) statement.run(key, value);

    writeAudit(db, {
      actor,
      action: 'settings.update',
      entity: 'settings',
      entityId: 'all',
      detail: `updated ${Object.keys(next).join(', ')}`,
      ip,
    });
  })();

  return readSettings(db);
}

/** Preview of the next generated employee ID (used by the help text and tests). */
export function previewEmployeeId(settings) {
  const digits = String(settings.nextEmployeeNumber).padStart(settings.empIdDigits, '0');
  return `${settings.empIdPrefix}${digits}`;
}

const TIME_PATTERN = /^([01]\d|2[0-3]):[0-5]\d$/;

/** Report e-mail settings: host, port, sender, recipient, schedule. The password is stored encrypted. */
function validateEmailSettings(input, current, cipher) {
  const to = text(input.report_email_to, 'Report e-mail address', 254);
  const from = text(input.smtp_from, 'Sender address', 254);
  const host = text(input.smtp_host, 'SMTP server', 253);
  const user = text(input.smtp_user, 'SMTP username', 254);
  if (to && !isValidEmail(to)) throw new SettingsError('Enter a valid report e-mail address.');
  if (from && !isValidEmail(from)) throw new SettingsError('Enter a valid sender address.');
  if (host && !/^[A-Za-z0-9]([A-Za-z0-9.-]*[A-Za-z0-9])?$/.test(host)) {
    throw new SettingsError('The SMTP server must be a host name such as smtp.gmail.com.');
  }

  const port = integer(input.smtp_port || '587', 'SMTP port', 1, 65535);
  if (!ALLOWED_SMTP_PORTS.includes(port)) {
    throw new SettingsError('Use SMTP port 587 (or 465 with SSL, 25 or 2525).');
  }
  const secure = ['1', 'on', 'true'].includes(String(input.smtp_secure ?? '').toLowerCase());

  const morning = String(input.report_morning_time ?? '').trim();
  const evening = String(input.report_evening_time ?? '').trim();
  if (!TIME_PATTERN.test(morning) || !TIME_PATTERN.test(evening)) {
    throw new SettingsError('Enter the report times as HH:MM, for example 11:00 and 21:00.');
  }

  const daily = ['1', 'on', 'true'].includes(String(input.report_daily_enabled ?? '').toLowerCase());
  const monthly = ['1', 'on', 'true'].includes(String(input.report_monthly_enabled ?? '').toLowerCase());

  // A blank password keeps the saved one; the box "remove" clears it.
  let passwordEnc = null;
  const newPassword = String(input.smtp_pass ?? '');
  if (newPassword) {
    if (!cipher) throw new SettingsError('The password could not be stored securely.');
    if (newPassword.length > 200 || /[\u0000-\u001F]/.test(newPassword)) throw new SettingsError('The SMTP password is not valid.');
    passwordEnc = cipher.encrypt(newPassword).toString('base64');
  } else if (['1', 'on', 'true'].includes(String(input.smtp_pass_clear ?? '').toLowerCase())) {
    passwordEnc = '';
  }
  const passwordWillBeSet = passwordEnc === null ? current.smtpPasswordSet : passwordEnc !== '';

  if ((daily || monthly) && !(host && to && from)) {
    throw new SettingsError('To send reports, fill in the SMTP server, the sender address and the report e-mail address.');
  }
  if ((daily || monthly) && user && !passwordWillBeSet) {
    throw new SettingsError('Enter the SMTP password (a Gmail app password) because a username is set.');
  }

  const out = {
    report_email_to: to,
    smtp_host: host,
    smtp_port: String(port),
    smtp_secure: secure ? '1' : '0',
    smtp_user: user,
    smtp_from: from,
    report_morning_time: morning,
    report_evening_time: evening,
    report_daily_enabled: daily ? '1' : '0',
    report_monthly_enabled: monthly ? '1' : '0',
  };
  if (passwordEnc !== null) out.smtp_pass_enc = passwordEnc;
  return out;
}
