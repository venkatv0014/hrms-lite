# HRMS Lite

A small, self-hosted **attendance, payroll and payslip** web app for a small firm (up to ~200 employees).
One Node.js process, one SQLite file. No cloud, no telemetry, works offline.

**Features:** owner / accounts / manager roles · daily attendance grid · monthly payroll sheet with PF ·
PDF payslips · reports (optional e-mail) · audit log · backups.

---

## Setup (about 5 minutes)

### 1. Install Node.js
Download **Node.js 22 LTS or newer** from <https://nodejs.org> and install it. Check with `node -v`.

### 2. Get the code
```powershell
git clone https://github.com/venkatv0014/hrms-lite.git hrms-lite
cd hrms-lite
```
(or download the ZIP from GitHub and unzip it).

### 3. Install and run

**Windows – easiest:** double-click **`setup.bat`** once, then **`start.bat`** whenever you want to run the app.

**Any OS – manual:**
```powershell
npm ci --ignore-scripts
npm rebuild better-sqlite3     # only if the app later complains about better-sqlite3
npm run migrate                # creates the database in ./data
npm start
```

### 4. First login
Open <http://127.0.0.1:3000>. The first visit shows a **one-time setup page** — create the **Owner**
account there (there are no default passwords). Alternatively run `npm run create-owner` in the terminal.

Then:
1. **Settings** → enter your company name, employee-ID prefix and payroll rules.
2. **Users** → add Accounts / Manager users.
3. **Employees** → add staff, then use **Attendance** and **Payroll**.

---

## Configuration (optional)
Copy `.env.example` to `.env` (setup.bat does this for you):

| Variable | Default | Meaning |
|---|---|---|
| `HOST` | `127.0.0.1` | Use `0.0.0.0` only behind HTTPS on a trusted LAN (see `docs/OPERATIONS.md`) |
| `PORT` | `3000` | Web port |
| `DATA_DIR` | `./data` | Where the database, encryption key and backups live |
| `HTTPS` | `0` | Set `1` only when served over HTTPS |

## Everyday commands
| Command | Purpose |
|---|---|
| `npm start` | run the server |
| `npm run dev` | run with auto-reload |
| `npm test` | run the test suite |
| `npm run backup` | safe online backup into `data/backups/` |
| `npm run restore -- <file>` | restore a backup (to a temp folder, or `--in-place`) |
| `npm run create-owner` | create the first owner from the terminal |
| `npm run migrate` | apply database updates after pulling new code |

## Your data
Everything is in the `data/` folder (`hrms.db`, `secret.key`, `backups/`). It is git-ignored.
**Back it up regularly and never publish it** — losing `secret.key` makes encrypted Aadhaar numbers unreadable.

## Troubleshooting
- **"Database is not initialised"** → run `npm run migrate`.
- **better-sqlite3 / "invalid ELF/Win32 application"** → run `npm rebuild better-sqlite3`.
- **Port already in use** → change `PORT` in `.env`.
- **Forgot the owner password** → no default exists; restore from backup or see `docs/SECURITY.md`.

## Documentation
`docs/` — `PRD.md` (scope), `DESIGN.md` (stack and layout), `DATABASE.md`, `ROLES.md`, `PAYROLL.md`,
`SECURITY.md`, `OPERATIONS.md` (Windows service, scheduled backups, HTTPS on a LAN).

## Notes
Currency is Indian Rupees (money stored as integer paise); PF and Aadhaar fields follow Indian practice.
The app makes no outbound calls unless you configure an SMTP host in Settings to e-mail reports.

## License
[MIT](LICENSE) — free to use, modify and share.
