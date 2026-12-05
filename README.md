# Campus Passbook website

This is a server-backed website. Student, activity, verification, award, and audit records are stored in SQLite on the server rather than in each visitor's browser.

## Run it on your computer

Requirements: Node.js 24 or newer. The app uses Node's built-in SQLite support and has no package downloads.

1. On Windows, double-click `start.bat`, or open a terminal in this folder and run `node server.mjs`.
2. Open <http://127.0.0.1:8787>.
3. On first launch, create the initial administrator account. Setup closes after that account is saved.
4. Sign in as administrator and create the college's HOD, faculty, and student accounts. Give each person their own account and a temporary password of at least 12 characters.

The database is created at `data/campus.sqlite`. To choose another location, set `CAMPUS_DB` before starting the server. The default listener is local to this computer. To allow devices on the same trusted network, set `HOST=0.0.0.0` and open the server computer's address on port 8787. Do not expose that development listener directly to the public internet.

For a container host, use the included `Dockerfile` and `compose.yaml`; the database is kept in a named volume. The web port is bound to localhost so a host-level HTTPS reverse proxy can be placed in front of it.

## Activity workflow

- Faculty see activities they published and activities assigned to them as verifiers. They issue attendance codes and review completion requests only for activities assigned to them.
- Every HOD can create activities for any department and map one activity to multiple departments. The activity date and local time appear on every selected department mapping. Select one active faculty verifier from each mapped department.
- Departments available in account setup and activity mapping: CSE, ECE, MECH, IT, AIDS (AI & Data Science), Mechatronics, EEE, Agri, EIE, and Biotech.
- The assigned faculty member issues a six-digit attendance code that expires after ten minutes. Students in the activity's department enter it in the website. The server awards points once per student and activity.
- A student who cannot check in can submit a completion explanation. Only the faculty member assigned to that activity can approve or reject the request. Rejections require a reason.
- HODs see activities mapped to their own department and cross-department activities they created, plus their department’s student records, leaderboard, and exception status. They can publish to any department. Administrators see all activities, students, exceptions, reports, and audit events. Administrators do not approve routine participation.

## Moving it online

This code runs as a real web application, but it is not yet hosted publicly. For an online college deployment, provide a college-managed server and domain, run Node behind an HTTPS reverse proxy, restrict database-file access to the service account, configure a protected backup/restore schedule, and set `CAMPUS_DB` to durable storage. Set `NODE_ENV=production` so session cookies require HTTPS. Keep the app bound to localhost behind the proxy. Review the college's SSO, password reset, retention, and privacy requirements before importing real student records.

The built-in first administrator setup is suitable for a controlled initial installation. College single sign-on and automated roster synchronization are not connected in this release. Account activation and password reset workflows also need to be connected to the college's identity process before broad rollout.

## Data and security notes

- Passwords use Node's scrypt password hashing with a per-account random salt. Passwords are never stored in plain text.
- Session cookies are HttpOnly and SameSite=Strict; state-changing requests require a CSRF token.
- Authorization is enforced in the server routes. Faculty activity lists include only their own publications and assigned verification work. HOD activity and student views are department-scoped, while creation can map activities across departments and validates each assigned active faculty verifier. Administrators have institution-wide access. Students can access only activities and records in their own department.
- SQLite uses foreign keys, write-ahead logging, transactions, unique award constraints, and indexes for common department and student queries.
- This is a single-server SQLite deployment. For multiple application servers or large concurrent imports, migrate to a managed PostgreSQL service and shared session storage before scaling horizontally.
- The attendance code is a practical short-lived online check-in for a first release. For higher assurance, add a signed rotating QR token or a college identity challenge and a documented accessibility fallback.
