# SECURITY — HRMS Lite

This app stores salaries and Aadhaar numbers. Treat it accordingly. This document is mandatory reading for
any task touching auth, input handling, files, dependencies, or deployment.
(Not legal advice: Aadhaar and personal data in India are subject to the Aadhaar Act and the DPDP Act 2023.
Collect Aadhaar only if the firm truly needs it, restrict who can see it, and keep it encrypted.)

## 1. Threat model (what we defend against)
| Threat | Example | Main controls |
|---|---|---|
| Curious insider | Manager tries to see salaries | server-side RBAC, field filtering, audit log |
| Other PC/phone on the LAN | someone browses to the server | bind localhost by default, HTTPS + firewall for LAN, login lockout |
| Stolen/lost disk or backup | laptop theft | BitLocker, Aadhaar encrypted at rest, key separate from DB |
| Shared PC / unattended session | Owner leaves screen open | idle timeout, absolute timeout, logout |
| Web attacks | XSS, CSRF, SQL injection, IDOR | auto-escaping, CSP, CSRF tokens, prepared statements, ownership checks |
| Supply chain | malicious npm package | minimal dependency allow-list, lockfile, `--ignore-scripts`, audits |
| Data loss / ransomware | disk failure, malware | nightly backups, offline copy, restore drill |
| Our own mistakes | wrong payroll, silent edits | pure calc + tests, immutable payslips, audit log, month lock |

Out of scope: nation-state attackers, a fully compromised Windows host (an attacker with admin rights on the
server PC can read everything — protect the PC itself).

## 2. Lessons carried over from the Frappe HR audit
| Finding there | Rule here |
|---|---|
| B-01/B-04: caller-supplied `employee`/`filters` read other people's data | Never accept filters or employee ids that bypass the role check; scope every query in the service layer |
| B-02: any user could forge another employee's check-in | Every write route checks `requirePermission` **and** validates the target row |
| B-03: PDF endpoint rendered any document without a permission check | `/payslips/:id/pdf` checks `payslip:download`, loads by id, 404 if absent; no generic "render any doctype" endpoint |
| B-05/B-07: schema/workflow disclosure | No introspection endpoints |
| F-01: guest endpoint called a third-party IP-geolocation host | **No outbound network calls at all**; only `/login` and `/setup` are public |
| F-02: `eval()` denylist for user-authored salary formulas | **No eval, no user-authored formulas.** Pay rules are code in `calc.js` |
| F-05–F-08: usage telemetry | **No telemetry/analytics of any kind** |
| F-26: default `Administrator/admin` credentials in docker init | **No default credentials**; first-run creates the Owner |
| F-13/F-14: unpinned images and CI deps | Exact versions + lockfile + `npm ci`; no `latest` tags |
| Workspace visibility ≠ access | Menus are cosmetic; routes enforce |

## 3. Authentication & sessions
- Passwords: min 10 chars, must not equal username; hashed with `crypto.scrypt` (N≥16384, r=8, p=1, random
  16-byte salt per user); compare with `timingSafeEqual`. Never log or echo passwords.
- Login throttling: 5 failed attempts → 15-min lock for that username; plus global per-IP rate limit
  (e.g. 20 login POSTs / 10 min). Same generic error for unknown user and wrong password.
- Sessions: 32 random bytes (`crypto.randomBytes`), cookie `__Host-`style where HTTPS is on:
  `HttpOnly; SameSite=Strict; Path=/; Secure (when HTTPS)`. Store only SHA-256 of token. Idle 30 min,
  absolute 12 h. Rotate token on login. Logout and disable delete the session rows.
- `must_change_password` forces a password change before any other page.
- First-run `/setup`: available only when `users` is empty; creates the first Owner; disabled afterwards
  (returns 404). `npm run create-owner` is the console fallback.

## 4. Authorization
- Central `requirePermission(perm)` preHandler on every non-public route (see ROLES.md).
- A test enumerates all registered routes and fails if any non-public route lacks a permission.
- Service functions receive `actor` (user + role) and re-check where data is role-filtered (e.g. basic pay).

## 5. Input, output, and web-layer protections
- Validate every field (type, length, range, allow-list). Reject unknown enum values. Month `^\d{4}-(0[1-9]|1[0-2])$`,
  date `YYYY-MM-DD` and real calendar date, amounts as decimal strings → paise with max ₹99,99,999.99.
- SQL: prepared statements only. No string-built SQL. `LIKE` search escapes `%` and `_`.
- XSS: EJS `<%= %>` escaping; `<%- %>` only for server-built SVG/partials. No inline event handlers.
- Headers (via `@fastify/helmet` + custom): `Content-Security-Policy: default-src 'self'; img-src 'self' data:;
  style-src 'self'; script-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'`,
  `X-Content-Type-Options: nosniff`, `Referrer-Policy: same-origin` (not `no-referrer`: browsers then send `Origin: null` on form POSTs and the CSRF origin check fails), `Cache-Control: no-store` on all
  authenticated pages, HSTS when HTTPS.
- CSRF: token in every POST form, checked against session; also verify `Origin`/`Host`.
- Body size limit 100 KB (no file uploads in v1). No directory listing; static files only from `src/public`.
- Errors: generic message to the user; details to the server log (no secrets). No stack traces in responses.
- Output encoding for PDFs: sanitize text, never pass user text as PDF commands.

## 6. Data protection
- **Aadhaar:** validate 12 digits + Verhoeff checksum; encrypt with AES-256-GCM (random 12-byte IV per
  value) using the key in `data/secret.key` (32 random bytes, created on first run, never in git, file
  permissions restricted). Store `aadhaar_last4` for masking and an HMAC hash (separate derived key) for
  duplicate detection. Show masked everywhere; full reveal is Owner-only, one record at a time, audited,
  and never written to logs.
- **Back up `secret.key` separately from the database** — without it encrypted Aadhaar values are unrecoverable.
- Logs: request method/path/status/user id/duration only. No bodies, no cookies, no query strings with PII.
- Payslip PDFs are generated on demand with `Cache-Control: no-store`; do not write PDFs to disk.
- Retention: archived employees and payslips are kept; document the firm's retention period in OPERATIONS.md.

## 7. Dependencies (allow-list)
Runtime (nothing else without user approval):
`fastify`, `@fastify/cookie`, `@fastify/formbody`, `@fastify/helmet`, `@fastify/rate-limit`,
`@fastify/static`, `@fastify/view`, `ejs`, `better-sqlite3`, `pdfkit`, and (approved by the Director 2026-11-17)
`nodemailer` 10.3.1 for the optional report e-mails.

**Outbound network exception (opt-in):** the app makes no outbound connection except SMTP to the single host saved in
Settings by the Director, and only after the Director turns a report on. Ports are limited to 25/465/587/2525, TLS 1.2+
is required (STARTTLS on 587), the SMTP password is stored AES-256-GCM encrypted with `data/secret.key`, the recipient
comes only from Settings (never from a request), and failures store the reason without secrets. Leave the SMTP host
blank to keep the app fully offline.
No dev dependencies required (tests use `node:test`). Optional: `eslint` as a dev dependency.

Policy:
- Install exact versions (`npm install --save-exact`), commit `package-lock.json`.
- Prefer releases at least 14 days old (check with `npm view <pkg> time`).
- Use `npm ci --ignore-scripts`; run `npm rebuild better-sqlite3` only after inspecting its install script.
- Before go-live and monthly: `npm audit`, `npm ls --all > docs/deps-YYYY-MM.txt`, and (optional)
  `osv-scanner` and `gitleaks` on the repo.
- Lockfile review: every `resolved` URL must be `https://registry.npmjs.org/…` with an `integrity` hash.
- Vendored front-end files (if ever added) must be listed in `src/public/vendor/README.md` with source URL
  and SHA-256; no CDN references anywhere (`grep -R "https\?://" src/views src/public` must show only
  `localhost`/documentation text).

## 8. Deployment & operations hardening (Windows)
- Run the service as a **dedicated low-privilege Windows user**, not Administrator; give it write access
  only to `data/`.
- Default `HOST=127.0.0.1`. For LAN: HTTPS in front (Caddy or mkcert cert), Windows Firewall inbound rule for
  the app port limited to the office subnet, no router port-forwarding, never expose to the internet.
- BitLocker on the drive containing `data/` and backups.
- Verify no outbound traffic: while using every screen, check Resource Monitor → Network (or
  `Get-NetTCPConnection -OwningProcess <pid>`); only the listening socket and LAN clients may appear.
  Optionally add a Windows Firewall **outbound block** rule for `node.exe`.
- Backups: `npm run backup` (SQLite online backup API, integrity check, 30 kept) nightly + weekly offline copy.
  Run a restore drill quarterly.
- Update routine: review `npm audit`, update one dependency at a time, run tests, deploy.

## 9. Pre-go-live checklist (all must be ticked)
- [ ] No default credentials; first Owner created through `/setup`; strong password
- [ ] Permission-matrix test passes; every route has a permission (test enforces it)
- [ ] Manager cannot see basic pay in HTML/JSON; Accounts/Manager cannot reach users/settings/audit/unlock
- [ ] Disabled user is logged out on next request; last Owner cannot be disabled
- [ ] CSRF token required on every POST; wrong/missing token → 403
- [ ] CSP header present; no inline scripts; no external hosts referenced
- [ ] Login lockout and rate limit verified
- [ ] Aadhaar encrypted in DB (inspect the file with a SQLite viewer: no plain 12-digit values); masked in UI
- [ ] `secret.key` backed up separately; restore drill done once successfully
- [ ] `npm audit` clean or each finding triaged; lockfile hosts verified; no unknown packages
- [ ] No outbound connections observed from `node.exe` during a full-feature session
- [ ] Payslip PDF endpoint checks permission; unknown id → 404
- [ ] Finalized month cannot be edited; unlock is Owner-only and audited
- [ ] BitLocker on; service runs as non-admin user; LAN mode (if used) is HTTPS + firewall-scoped
- [ ] Audit log records the actions listed in ROLES.md §6 and cannot be edited/deleted
