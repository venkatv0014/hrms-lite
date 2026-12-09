# OPERATIONS — Running HRMS Lite on Windows

This is the operator's manual: install, start, back up, restore, update, and lock down the app.
Nothing here needs internet access except the one-time `npm ci`.

## 1. Install (one time)

1. Install **Node.js 24 LTS** (22 LTS is also fine) from the official installer.
2. Copy the project to e.g. `D:\HRMS\app`; data lives in `D:\HRMS\app\data` by default.
3. Open PowerShell in the project folder:
   ```powershell
   npm ci --ignore-scripts
   npm run migrate        # creates data\hrms.db (running it twice is a no-op)
   ```
   If `better-sqlite3` fails to load, run `npm rebuild better-sqlite3` once (its shipped prebuilts are
   normally enough).
4. Create the first Owner **either** by starting the app and opening `/setup` **or** with the console
   fallback:
   ```powershell
   npm run create-owner
   ```
   No default credentials exist; `/setup` returns 404 once a user exists.
5. Sign in and open **Settings** to set the company name/address, ID prefix, weekly off, paid leaves,
   overtime multiplier and session timeouts.

## 2. Start and stop

```powershell
npm start                # http://127.0.0.1:3000
npm run dev              # same, restarts on file changes (only for development)
```

Environment variables (all optional, see `.env.example`): `HOST`, `PORT`, `DATA_DIR`, `HTTPS`,
`NODE_ENV`. `HOST` defaults to `127.0.0.1`, which means **this PC only**.

To stop the foreground process use `Ctrl+C` (it shuts down gracefully and closes SQLite).

### Auto-start with Task Scheduler

1. Task Scheduler → **Create Task** (not Basic).
2. General: run as the dedicated service user, "Run whether user is logged on or not".
3. Triggers: **At startup** (add a 1-minute delay).
4. Actions: Start a program
   - Program: `C:\Program Files\nodejs\node.exe`
   - Arguments: `src\server.js`
   - Start in: `D:\HRMS\app`
5. Settings: "Restart the task if it fails", 3 attempts, 1 minute apart.

### Auto-start with NSSM (alternative)

```powershell
nssm install HRMS "C:\Program Files\nodejs\node.exe" "src\server.js"
nssm set HRMS AppDirectory D:\HRMS\app
nssm set HRMS AppStdout D:\HRMS\logs\app.log
nssm set HRMS Start SERVICE_AUTO_START
nssm start HRMS
```

Run the service as a dedicated low-privilege user with write access only to `data\` and `logs\`.

## 3. Backups (nightly, automatic)

`npm run backup` uses SQLite's online backup API, verifies the copy with `PRAGMA integrity_check`,
stores it in `data\backups\hrms-<timestamp>.db`, and keeps the newest 30 files. Each run also writes a
`backup.run` row to the audit log (visible on the Audit page), so backup failures are easy to spot.

**Schedule it nightly** (Task Scheduler, as the service user):

```powershell
Program:   C:\Program Files\nodejs\npm.cmd
Arguments: run backup
Start in:  D:\HRMS\app
```

Then copy `data\backups\` to an external drive or network share at least weekly:
one copy onsite, one offline (ransomware protection).

### `secret.key` — back it up separately

`data\secret.key` encrypts Aadhaar numbers. **Without it those values cannot be decrypted**, and it
must not sit in the same folder as the database backups.
Copy it once to a password manager or an encrypted USB drive, and update that copy only if the file is
ever regenerated (it never is during normal operation).

### Restore drill (quarterly — write the date and result below)

1. Stop the app (`Ctrl+C` or `nssm stop HRMS`).
2. Copy the current `data\hrms.db` to `data\hrms.before-restore.db` as a safety net.
3. Copy the chosen backup over `data\hrms.db` (keep the same `secret.key`).
   Or let the script do it: `npm run restore -- data\backups\<file>.db --in-place`
   (the script keeps the current file as `hrms.db.before-restore.db` first).
4. Start the app, sign in, open Dashboard/Attendance/Payroll, and download one payslip PDF.
5. Check the copy once more:
   ```powershell
   node -e "const D=require('better-sqlite3');const d=new D('data/hrms.db',{readonly:true});console.log(d.pragma('integrity_check'))"
   ```
   Or restore into a scratch folder and look at it without touching the live database:
   ```powershell
   npm run restore -- data\backups\<file>.db
   ```
6. Delete the safety copy once you are satisfied.

## 4. Updates and dependency hygiene

1. Read release notes; prefer releases older than 14 days.
2. Update **one** package at a time with exact versions:
   ```powershell
   npm install --save-exact <package>@<version>
   npm test
   ```
3. Monthly (needs network):
   ```powershell
   npm audit
   npm ls --all
   npm run audit:deps     # offline report → docs\deps-YYYY-MM.txt
   ```
4. Back up, then deploy during a quiet hour. If a payroll month is finalized, nothing changes for it.
5. Never edit an applied migration; add `src/db/migrations/002_….sql` and run `npm run migrate`.

## 5. LAN access (optional, HTTPS required)

The app has no login lockout bypass, but plain HTTP on a LAN exposes passwords. For office-wide use:

1. Put **Caddy** (or another TLS terminator) in front, bound to the LAN address, forwarding to
   `http://127.0.0.1:3000`. Use an internal certificate (Caddy internal CA or `mkcert`) and install
   that root certificate on the office PCs.
2. Set `HTTPS=1` for the app if it sees TLS directly; the `Secure` cookie flag follows `HTTPS`.
3. Windows Firewall **inbound** rule: allow the HTTPS port only from the office subnet.
   ```powershell
   New-NetFirewallRule -DisplayName "HRMS HTTPS" -Direction Inbound -Protocol TCP `
     -LocalPort 443 -RemoteAddress 192.168.1.0/24 -Action Allow
   New-NetFirewallRule -DisplayName "HRMS block app port from LAN" -Direction Inbound `
     -Protocol TCP -LocalPort 3000 -RemoteAddress 192.168.1.0/24 -Action Block
   ```
4. **Never** forward a port on the router; never expose the app to the internet.

## 6. Verify there is no outbound traffic

While clicking through every screen (login, dashboard, employees, attendance, payroll, payslip PDF):

```powershell
Get-NetTCPConnection -OwningProcess (Get-Process node).Id |
  Where-Object State -ne 'Listen' |
  Format-Table LocalAddress,LocalPort,RemoteAddress,RemotePort,State
```

Only LAN client connections (when `HOST=0.0.0.0`) may appear; no internet addresses.
Optionally add a Windows Firewall **outbound block** rule for `node.exe`.

## 7. Security housekeeping

- BitLocker on the disk holding `data\` (database and `secret.key`).
- The service runs as a non-Administrator user.
- Change the Owner password if it was ever shared; passwords are hashed with scrypt.
- Disable a user immediately when someone leaves (Sessions are deleted at once).
- Keep the PC's clock correct: session expiry and audit timestamps depend on it.
- Review **Audit** monthly for unexpected `payroll.unlock`, `employee.reveal_aadhaar` or
  `settings.update` entries.
- Retention: archived employees, attendance, payroll and payslips are kept (never deleted by the app).
  Decide the firm's retention period with the Owner and record it here: ______________________.

## 8. Troubleshooting

| Symptom | Likely cause | Fix |
|---|---|---|
| `SQLITE_BUSY` errors | second app instance or antivirus lock | ensure one instance; add `data\` to antivirus exclusions |
| Everyone logged out | session timeout settings changed or PC restarted | expected; set idle/max in Settings |
| "Cannot finalize: N working day(s)…" | attendance missing | open the month matrix, mark the days |
| Payslip download 404 | wrong id or database restored from before the payslip | check the payroll month list |
| Aadhaar reveal fails after a restore | `secret.key` missing/mismatched | restore the matching `secret.key` from its separate backup |
| PDF does not open | interrupted download | re-download; the PDF is generated on demand and never stored |
