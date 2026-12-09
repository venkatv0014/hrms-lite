# DESIGN — HRMS Lite

## 1. Approach in one paragraph
A single Node.js process serves server-rendered HTML pages and generates PDFs. Data lives in one SQLite
file. There is no separate frontend build, no API/SPA split, no queue, no cache server. Every page is a
normal HTTP GET/POST; this keeps the code small, makes authorization easy to audit (one place per route),
and keeps the app fast on old hardware.

## 2. Stack decision

| Layer | Choice | Why | Rejected |
|---|---|---|---|
| Runtime | Node.js 24 LTS | LLM-friendly, runs natively on Windows, one installer | Python (WeasyPrint needs GTK on Windows) |
| Web | Fastify | small, fast, good plugin ecosystem for headers/cookies/rate-limit | Express (fewer built-in safeguards), Next.js (heavy) |
| Views | EJS (auto-escaping) | simplest; no build step | React/Vue SPA (needs build + API layer) |
| DB | SQLite (`better-sqlite3`, WAL) | zero admin, one file, trivial backup, plenty for ≤200 staff | MariaDB/Postgres (a server to run and secure) |
| PDF | `pdfkit` | pure JS, no headless browser, tiny | Puppeteer (≈300 MB Chromium) |
| Charts | inline SVG rendered on server | zero JS dependency, CSP-friendly | Chart.js (extra dependency) |
| CSS | one hand-written `app.css` (~6 KB) | no framework, no CDN | Tailwind (build step), Bootstrap |
| Auth | built-in `crypto.scrypt` + server-side sessions | no auth library to audit | JWT (revocation is harder), argon2 (native build) |
| Tests | `node:test` | built in | Jest |

Alternatives worth knowing: **Go + SQLite** gives a single `.exe` (best deployment) but is slower to
iterate; **Frappe/ERPNext** is rejected (see PRD §2).

## 3. Architecture

```
Browser (LAN/localhost)
   │  HTTP(S)
   ▼
Fastify app ──► hooks: security headers → session load → CSRF check → requirePermission()
   │
   ├─ modules/auth        login, logout, first-run setup, sessions
   ├─ modules/users       owner-only user admin, enable/disable
   ├─ modules/employees   directory, add/edit/archive/restore
   ├─ modules/attendance  daily entry, monthly matrix
   ├─ modules/dashboard   counts, who-is-on-leave, monthly charts
   ├─ modules/payroll     list, adjust, finalize/unlock, calc.js (pure)
   ├─ modules/payslips    generate (snapshot), PDF render, download
   ├─ modules/settings    owner-only settings
   └─ modules/audit       append-only log, owner view
   │
   ▼
SQLite file  data/hrms.db   +   data/secret.key (Aadhaar encryption key, not in git)
```

Request rule: **routes.js** parses/validates HTTP and calls **service.js**; **service.js** contains all
business logic and SQL; templates never touch the DB.

## 4. Folder layout (fixed)

```
hrms-lite/
├─ package.json  package-lock.json  .gitignore  .env.example
├─ docs/                      (documentation)
├─ scripts/                   backup.js  create-owner.js  audit-deps.js
├─ data/                      (gitignored) hrms.db  secret.key  backups/
├─ src/
│  ├─ server.js               start, listen, graceful shutdown
│  ├─ app.js                  build Fastify instance, register plugins/hooks/routes
│  ├─ config.js               env + defaults (host, port, paths, cookie flags)
│  ├─ permissions.js          ROLE → permission set + requirePermission()
│  ├─ db/
│  │  ├─ connection.js        open DB, pragmas (WAL, foreign_keys, busy_timeout)
│  │  ├─ migrate.js           apply migrations in order, record in schema_migrations
│  │  └─ migrations/001_init.sql
│  ├─ lib/
│  │  ├─ money.js             paise helpers, divRound, formatINR, amountInWords
│  │  ├─ dates.js             month/day helpers (no timezone surprises)
│  │  ├─ crypto.js            scrypt hash/verify, AES-256-GCM encrypt/decrypt, HMAC
│  │  ├─ aadhaar.js           validate (12 digits + Verhoeff), mask
│  │  └─ svg-charts.js        bar chart → SVG string
│  ├─ modules/<feature>/      routes.js  service.js  (schema.js if needed)
│  │  └─ payroll/calc.js      THE ONLY place pay is computed
│  ├─ pdf/payslip.js          render payslip snapshot → Buffer
│  ├─ views/                  layout.ejs, login.ejs, dashboard.ejs, employees/*.ejs, …
│  └─ public/                 css/app.css, js/app.js, vendor/ (only if ever needed; checksums in README)
└─ test/                      *.test.js (permissions, payroll, attendance, auth, bypass)
```

## 5. Key technical decisions
- **Sessions:** random 32-byte token in an `HttpOnly; SameSite=Strict` cookie; only the SHA-256 of the
  token is stored. Idle timeout 30 min, absolute 12 h (configurable). Disabling a user deletes their sessions.
- **CSRF:** per-session token embedded in every form + `Origin`/`Host` check on all non-GET requests.
- **Money:** integer paise everywhere; `divRound(n, d)` integer half-up rounding. Display only at the edge.
- **Payslips are snapshots:** generating a payslip stores a JSON snapshot; PDFs are rendered from the
  snapshot, so later changes to salary/attendance never alter an issued payslip.
- **Aadhaar:** AES-256-GCM encrypted column, last-4 stored separately for masking, HMAC hash for duplicate
  detection. Key in `data/secret.key` (created on first run, mode 0600 where supported).
- **Month lock:** `payroll_runs.status = finalized` blocks attendance writes and payroll edits for that month.
- **Time:** all "today" logic uses the server's local date via `lib/dates.js` (one place).
- **Scale:** designed for ≤200 employees; SQLite WAL handles this with large headroom.

## 6. UI design rules
Minimal, calm, fast. Think "clean admin tool", not "dashboard template".

- **Layout:** left sidebar (Dashboard, Employees, Attendance, Payroll, Users*, Settings*, Audit*) —
  items shown only if the role has the permission (`*` = Owner). Collapses to a top bar on narrow screens.
- **Visual tokens:** background `#f7f8fa`, surface `#ffffff`, text `#1f2937`, muted `#6b7280`,
  accent `#2563eb`, success `#16a34a`, warning `#d97706`, danger `#dc2626`; radius 8px; 1px `#e5e7eb`
  borders; system font stack (no web fonts); base size 15px; spacing scale 4/8/12/16/24/32.
- **Tables:** compact rows, sticky header, right-aligned numbers, zebra off, hover highlight.
- **Forms:** labels above inputs, inline validation messages, primary button right-aligned.
- **Destructive actions:** modal confirmation, red button, plain-language consequence.
- **Attendance grid:** one row per employee, a single `<select>` (5 options) or segmented buttons;
  "Mark all Present" first, then change exceptions; keyboard friendly; unsaved-changes warning.
- **Dashboard:** three stat cards (Active employees / Present today / On leave today), "On leave today"
  list, then two bar charts side by side (stack on mobile).
- **Accessibility:** semantic HTML, visible focus, contrast ≥ 4.5:1, never rely on colour alone
  (attendance codes use letters as well as colour).
- **Empty/error states:** every list has a friendly empty message; errors say what to do next.

### Screen → route map
| Screen | Route | Permission |
|---|---|---|
| Login / logout | `GET/POST /login`, `POST /logout` | public / any |
| First-run setup | `GET/POST /setup` (only when 0 users) | public until used |
| Dashboard | `GET /` | `dashboard:view` |
| Employees list/add/edit/archive | `/employees…` | see ROLES.md |
| Attendance daily / monthly | `/attendance`, `/attendance/month` | see ROLES.md |
| Payroll month list, adjust, finalize | `/payroll…` | see ROLES.md |
| Payslip PDF | `GET /payslips/:id/pdf` | `payslip:download` |
| Users / Settings / Audit | `/users`, `/settings`, `/audit` | owner only |

## 7. Performance budget
Cold start < 2 s · idle RAM < 200 MB · install < 60 MB (incl. `node_modules`) · every page < 500 ms ·
payslip PDF < 1 s · no page loads more than ~30 KB of CSS+JS.

## 8. Deployment (Windows PC or small server)
1. Install Node 24 LTS. Clone repo to e.g. `D:\HRMS\app`. Data in `D:\HRMS\data`.
2. `npm ci --ignore-scripts` (if `better-sqlite3` needs its install step, run `npm rebuild better-sqlite3`
   after reviewing it), `npm run migrate`, `npm start`.
3. Default bind `127.0.0.1:3000` (this PC only). For LAN use set `HOST=0.0.0.0` **and** enable HTTPS
   (Caddy or `mkcert` certificate in front) and add a Windows Firewall rule limited to the office subnet.
4. Auto-start: Windows Task Scheduler ("at startup", run whether user logged on or not) or NSSM service.
5. Backups: Task Scheduler runs `npm run backup` nightly → `data/backups/` (30 kept) → copy to an
   external drive. Enable BitLocker on the disk holding `data/`.
6. Document the restore drill in `docs/OPERATIONS.md` (created in Phase 9).

## 9. Testing strategy
- **Unit:** `calc.js` (table-driven vectors from PAYROLL.md), `money.js`, `aadhaar.js`, `dates.js`.
- **Service/integration:** in-memory SQLite per test file; employees, attendance, payroll lifecycle.
- **Permission matrix test:** generated from ROLES.md — for every route and role, assert allowed/denied.
- **Bypass regression:** manager/accounts try forbidden routes, forged employee ids, tampered form
  fields, missing CSRF token, expired/disabled sessions → all must fail.
- **Manual acceptance:** run through the main flows by hand after install.
