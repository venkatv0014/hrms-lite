// Console fallback for first-run setup (SECURITY.md §3). Usage: npm run create-owner
// Works only while no user exists; afterwards the web app owns user management.

import { createInterface } from 'node:readline/promises';

import { config } from '../src/config.js';
import { openDatabase } from '../src/db/connection.js';
import { migrate } from '../src/db/migrate.js';
import { hashPassword } from '../src/lib/crypto.js';
import { validatePassword, validateUsername } from '../src/modules/auth/service.js';
import { writeAudit } from '../src/modules/audit/service.js';

function askHidden(prompt) {
  return new Promise((resolve) => {
    process.stdout.write(prompt);
    const input = process.stdin;
    input.resume();
    input.setRawMode(true);
    input.setEncoding('utf8');
    let value = '';

    const finish = () => {
      input.setRawMode(false);
      input.pause();
      input.off('data', onData);
      process.stdout.write('\n');
    };

    const onData = (chunk) => {
      for (const char of chunk) {
        if (char === '\r' || char === '\n' || char === '\u0004') {
          finish();
          resolve(value);
          return;
        }
        if (char === '\u0003') {
          finish();
          process.exit(130);
        }
        if (char === '\u007f' || char === '\b') value = value.slice(0, -1);
        else value += char;
      }
    };

    input.on('data', onData);
  });
}

async function main() {
  const db = openDatabase({ dbPath: config.dbPath });
  migrate(db);

  const existing = db.prepare('SELECT COUNT(*) AS count FROM users').get().count;
  if (existing > 0) {
    console.error('This database already has users. Sign in to the app instead.');
    db.close();
    process.exitCode = 1;
    return;
  }

  const rl = createInterface({ input: process.stdin, output: process.stdout });
  let username = '';
  let fullName = '';
  try {
    username = (await rl.question('Owner username: ')).trim();
    fullName = (await rl.question('Owner full name: ')).trim();
  } finally {
    rl.close();
  }

  const usernameError = validateUsername(username);
  if (usernameError) {
    console.error(usernameError);
    db.close();
    process.exitCode = 1;
    return;
  }
  if (fullName.length < 2 || fullName.length > 80) {
    console.error('Full name must be 2–80 characters.');
    db.close();
    process.exitCode = 1;
    return;
  }

  const password = await askHidden('Password (not shown): ');
  const passwordError = validatePassword(password, username);
  if (passwordError) {
    console.error(passwordError);
    db.close();
    process.exitCode = 1;
    return;
  }
  const confirm = await askHidden('Repeat password: ');
  if (confirm !== password) {
    console.error('The passwords do not match.');
    db.close();
    process.exitCode = 1;
    return;
  }

  const passwordHash = await hashPassword(password);
  db.transaction(() => {
    db.prepare(
      `INSERT INTO users (username, full_name, role, password_hash, is_active, must_change_password)
       VALUES (?, ?, 'owner', ?, 1, 0)`,
    ).run(username, fullName, passwordHash);

    writeAudit(db, {
      username: 'console',
      action: 'user.create',
      entity: 'user',
      entityId: username,
      detail: 'first Owner created from the console',
    });
  })();

  db.close();
  console.log(`Owner "${username}" created. Start the app with npm start and sign in.`);
}

await main();
