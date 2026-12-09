// E-mail delivery for reports. This is the app's ONLY outbound network use, and it is opt-in
// (Owner decision 2026-11-17): nothing is sent until the Director fills in the SMTP settings and turns
// a report on, and the app only ever talks to the SMTP host saved in Settings.
import nodemailer from 'nodemailer';

const EMAIL_PATTERN = /^[^\s@<>"',;]+@[^\s@<>"',;]+\.[^\s@<>"',;]+$/;
export const ALLOWED_SMTP_PORTS = Object.freeze([25, 465, 587, 2525]);

export function isValidEmail(value) {
  const text = String(value ?? '');
  return text.length <= 254 && EMAIL_PATTERN.test(text);
}

function setting(db, key, fallback = '') {
  return db.prepare('SELECT value FROM settings WHERE key = ?').get(key)?.value ?? fallback;
}

export function writeSetting(db, key, value) {
  db.prepare(
    'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value',
  ).run(key, String(value));
}

/** SMTP and report settings. The password is decrypted only here, only when a mail is about to go. */
export function readMailConfig(db, cipher) {
  let pass = '';
  const stored = setting(db, 'smtp_pass_enc');
  if (stored && cipher) {
    try {
      pass = cipher.decrypt(Buffer.from(stored, 'base64'));
    } catch {
      pass = ''; // wrong key or damaged value: treated as "not set"
    }
  }
  return {
    to: setting(db, 'report_email_to'),
    host: setting(db, 'smtp_host'),
    port: Number.parseInt(setting(db, 'smtp_port', '587'), 10),
    secure: setting(db, 'smtp_secure') === '1',
    user: setting(db, 'smtp_user'),
    pass,
    from: setting(db, 'smtp_from'),
    dailyEnabled: setting(db, 'report_daily_enabled') === '1',
    monthlyEnabled: setting(db, 'report_monthly_enabled') === '1',
    morningTime: setting(db, 'report_morning_time', '11:00'),
    eveningTime: setting(db, 'report_evening_time', '21:00'),
  };
}

export function isMailConfigured(config) {
  return Boolean(config.host && config.to && config.from && ALLOWED_SMTP_PORTS.includes(config.port));
}

function defaultTransportFactory(config) {
  return nodemailer.createTransport({
    host: config.host,
    port: config.port,
    secure: config.secure, // true = TLS from the first byte (port 465)
    requireTLS: !config.secure && config.port !== 25, // port 587: upgrade with STARTTLS or fail
    auth: config.user ? { user: config.user, pass: config.pass } : undefined,
    connectionTimeout: 15_000,
    greetingTimeout: 15_000,
    socketTimeout: 30_000,
    tls: { minVersion: 'TLSv1.2' },
  });
}

/**
 * Sends one mail to the configured recipient. \`transportFactory\` lets tests supply a fake
 * transport; production uses nodemailer's SMTP transport.
 */
export async function sendMail(config, message, { transportFactory = defaultTransportFactory } = {}) {
  if (!isMailConfigured(config)) throw new Error('E-mail is not set up in Settings.');
  const transport = transportFactory(config);
  try {
    await transport.sendMail({
      from: config.from,
      to: config.to,
      subject: message.subject,
      text: message.text,
      attachments: message.attachments ?? [],
    });
  } finally {
    transport.close?.();
  }
}
