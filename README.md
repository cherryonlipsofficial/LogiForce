# LogiForce — Workforce Management Platform

Driver payroll, attendance, invoicing, and fleet operations for UAE/GCC logistics companies.

## Architecture

```
                    https://<company>.<APP_DOMAIN>     https://admin.<APP_DOMAIN>
                                 │                               │
┌──────────────────────────────────────────────┐                 │
│ React SPA (Vite) — one build for every company │◀────────────────┘  (platform console at /platform)
└──────────────────────────────────────────────┘
                     │  REST + JWT
┌──────────────────────────────────────────────┐     ┌─────────────────────────────────┐
│ Express API (Node 20) — one server             │────▶│ Platform DB (PLATFORM_MONGODB_URI) │
│   /api/platform/*  platform console API        │     │ companies, platform users/roles, │
│   /api/*           company API (by tenant key) │     │ role templates, audit log         │
└──────────────────────────────────────────────┘     └─────────────────────────────────┘
                     │
                     ▼
        One database per company, on MONGODB_BASE_URI's cluster
        (MONGODB_BASE_URI/<dbName>)
```

- **Client**: React 19, Vite, React Query, React Router 6, Recharts
- **Server**: Express 4, Mongoose 8, JWT auth, express-validator, Morgan, Winston
- **Databases**: the platform database, plus one MongoDB database per company (Users, Drivers, Clients, Suppliers, Attendance, Salary, Invoices, Advances, Ledger, Documents, AuditLog, and more — see `server/src/config/modelRegistry.js`)

In this README a **company** (or tenant) is a business that subscribes to LogiForce. It is not the *Clients* module (Amazon, Noon, …), which is business data inside a company.

### No built-in companies

There is no list of companies anywhere in the code, env vars or deploy config. A fresh install starts with **zero** companies. A company exists when the Platform Owner (or a platform user given `platform.tenants.create`) creates it in the platform console; it is served at once, without a restart or redeploy. Nothing that runs on startup or deploy creates companies, users, roles or business data.

### Multi-tenancy

Every `/api` request except `/api/health` and `/api/platform/*` is routed to one company's database, resolved by `server/src/middleware/tenant.js`:

- **Tenant key** — from the `x-tenant-id` header, or else the subdomain of the `Origin`/`Referer` when it is `<key>.<APP_DOMAIN>`.
- **Lookup** — in the platform database (`tenants`), cached per server for `TENANT_CACHE_TTL_MS` (default 60 s; unknown keys 10 s). A change made through the console clears the cache on the server that made it.
- **Responses before any route** — `400` no tenant key · `404` unknown company · `503 TENANT_PROVISIONING` while it is being set up · `403 TENANT_SUSPENDED` / `403 TENANT_ARCHIVED` · `503` if the platform database can't be read. A company that isn't active never has its database opened, and the scheduled jobs skip it.
- **The client sets the header itself** — `client/src/api/axiosInstance.js` sends the subdomain under `VITE_APP_DOMAIN`, or `VITE_DEV_TENANT` on localhost. There is no default company: with neither, no header is sent and the server answers 400.
- **Calling the API directly**:
  ```bash
  curl http://localhost:5000/api/drivers \
    -H "x-tenant-id: acme" \
    -H "Authorization: Bearer <token>"
  ```
- **Tokens are bound to one company** — a company token has `aud: 'tenant'` and `tid: <key>`; sent to another company it gets `401 Token is not valid for this company`.

### Platform level

Above the companies sits the platform: LogiForce's own staff, with their own users, roles, login (password + emailed code) and tokens (`PLATFORM_JWT_SECRET`, `aud: 'platform'`). Platform and company tokens are refused on each other's routes.

Platform permissions (`server/src/config/platformPermissions.js`) are separate from company permissions (`server/src/config/permissions.js`): a platform permission can never be granted inside a company, and a company permission can never be put in a platform role. The server checks a platform permission on every `/api/platform` route; the console only hides what the server already refuses.

| Permission | Allows |
|---|---|
| `platform.tenants.view` | See companies, their details and admins |
| `platform.tenants.create` | Create a company |
| `platform.tenants.edit` | Change a company's name, contact, user limit, self sign-up |
| `platform.tenants.manage_modules` | Change a company's modules and allowed roles; re-run its role sync |
| `platform.tenants.suspend` | Suspend, reactivate, archive |
| `platform.tenants.usage` | See each active company's counts of users, drivers, clients and suppliers, and when its users last signed in (counts only, never records) |
| `platform.tenant_admins.invite` | Add a company admin (emailed a set-password link) |
| `platform.tenant_admins.resend_invite` | Resend a company admin's invite |
| `platform.tenant_admins.reset_password` | Email a company admin a reset link (nobody sees a password) |
| `platform.role_templates.view` / `.manage` | See / edit the role templates offered to companies, and each company's own versions of them |
| `platform.users.view` / `.manage` | See / invite, re-role, deactivate platform users |
| `platform.roles.manage` | Create, edit, delete platform roles |
| `platform.audit.view` | Read the platform audit log |
| `platform.billing.view` | See plans, subscriptions, invoices, payments; download invoice PDFs |
| `platform.billing.manage_plans` | Create, edit, activate / deactivate plans |
| `platform.billing.manage_subscriptions` | Start, change, cancel / undo subscriptions; void invoices; resend invoice emails |
| `platform.billing.record_payments` | Record and reverse payments |
| `platform.billing.settings` | Seller details, VAT, terms, numbering prefix, emails, auto-suspend |
| `platform.signups.review` | See website sign-ups (with their contact details); reject; approve (also needs `platform.tenants.create` and `platform.billing.manage_subscriptions`) |

Platform roles:

- **Platform Owner** (`platform_owner`) — every permission. Locked: it can't be edited or deleted, and its list always follows the code. There is no hidden "if owner then allow"; the Owner's access is this list.
- **Client Support** (`platform_support`) — by default `tenants.view`, `tenants.usage`, `tenant_admins.resend_invite`, `tenant_admins.reset_password`, `role_templates.view`, `audit.view`. Support can't create, suspend or archive companies, change modules or allowed roles, edit role templates, or manage platform users, and sees no money. An Owner can edit this role or create others.
- **Finance** (`platform_finance`) — by default `billing.view` and `billing.record_payments`: revenue, subscriptions, invoices and payments, and no company operations data. An Owner can edit it (for example add `billing.manage_subscriptions` to let Finance void invoices, resend invoice emails and change plans).

`npm run platform:seed` (and `platform:create-owner`) create a default role that is missing but never change one that exists. On an installation set up before the platform dashboard, a seed adds the Finance role, but an existing Client Support role does **not** gain `platform.tenants.usage`: an Owner turns it on under **Platform roles** (Client Support → *View company usage*).

Rules, enforced by the server: you can only give a role (or put permissions in a role) that you hold yourself; nobody can change their own role or permissions or deactivate themselves; only an Owner can make someone an Owner; there is always at least one active Owner.

Inside a company the rules are unchanged: a company admin manages their own users and grants access only within their own access, but can't create or edit roles (roles come from the platform's role templates).

#### Role templates per company

The platform role templates are the defaults every company starts from. A platform user with `platform.role_templates.manage` can fit them to one company's requirements from that company's page (Allowed roles → Edit / Add role), without touching any other company:

- **Customize a platform template for one company.** The first save makes the company its own copy (`tenant_role_templates`, keyed by company + template key). From then on that copy is what the company's role is synced from, and edits to the platform template no longer reach it: the platform edit reports the company under `sync.customized`, and the company's copy shows as *platform changed* (`outdated`). **Reset to platform default** deletes the copy and syncs the company back to the platform template.
- **Add a role only that company has.** Its key can't be a platform template's. It is switched on for the company (added to `roleTemplateKeys`) and synced at once. Deleting it switches it off there; users on it keep it but it grants nothing until they get another role.

Each company's copy follows the same rules as a platform template: no platform permissions, `tenant_admin` can never be assignable by the company, permissions of modules the company has switched off are kept but not given, and `version` goes up when its permissions change (send it back as `version` to be refused with `TEMPLATE_STALE` if someone else saved first). Every change is audited (`tenantRoleTemplate.customize`, `.update`, `.reset`, `.create`, `.delete`, with the company's key) and synced into the company when the role is switched on there.

### Platform dashboard

Every platform user lands on **Dashboard** (`/platform/dashboard`). It shows only the sections the user's platform role allows; each section has its own API route behind its own permission, so the server refuses the rest (`403 PLATFORM_FORBIDDEN`) and a section only ever returns the fields its permission allows. Editing a role under **Platform roles** changes both what its users see and what the API returns them; nothing is decided by role name.

| Section | Route `GET /api/platform/dashboard/…` | Permission | Owner | Finance | Client Support |
|---|---|---|---|---|---|
| Companies — counts by status, new per month, set-ups that failed or stalled, suspended companies, module adoption, newest; each company's subscription standing as a label only | `/companies` | `platform.tenants.view` | ✓ | – | ✓ |
| Company usage — per active company: active users against the limit, drivers, clients, suppliers, last sign-in, whether an admin ever signed in; flags | `/usage` | `platform.tenants.usage` | ✓ | – | ✓ |
| Revenue & billing — MRR, ARR, outstanding, overdue, invoiced and collected (each against last month), subscriptions, receivables aging, most overdue invoices, plan mix, invoices due, failed invoice emails, VAT per quarter | `/finance` | `platform.billing.view` | ✓ | ✓ | – |
| Sign-ups waiting | `/signups` | `platform.signups.review` | ✓ | – | – |
| Recent activity — the last 20 audit entries (never their before/after; billing entries only with `platform.billing.view`) and sign-in lockouts | `/activity` | `platform.audit.view` | ✓ | – | ✓ |
| Platform team | `/team` | `platform.users.view` | ✓ | – | – |

- **No money outside Revenue & billing.** The Companies and Usage responses carry no amount, price, currency, discount or VAT field.
- **Money** follows billing: per currency (never added across currencies), void invoices and reversed payments left out, overdue and aging in whole UTC days, MRR computed by the same helper as `/billing/summary`. "Last month" MRR/ARR is an estimate (today's prices; the platform keeps no price history).
- **Usage** reads only active companies' databases (counts and the latest sign-in date, never a record), 5 at a time with a 5-second limit each; a company that can't be read shows as such and the others still load. The result is kept for 5 minutes per server; *Refresh* (`?refresh=1`) reads again.
- **Adding a section**: one entry in `client/src/platform/components/dashboardSections.js` (key, title, permission, component) and its route in `server/src/platform/routes/dashboard.routes.js`.

### Subscription billing

LogiForce bills the companies that use it on subscription plans. Full design: [`docs/SUBSCRIPTION_BILLING.md`](docs/SUBSCRIPTION_BILLING.md).

**A company with no subscription behaves exactly as before.** Nothing is billed, its database is never opened by billing, and its users only see an extra *Subscription & billing* tab under Settings (admins with `settings.manage`) that says *No subscription yet*. Billing has its own platform collections, routes and permissions and doesn't change any existing collection, route or company permission.

Before the first invoice, fill in *Billing settings* in the console: the seller's legal name and TRN are required. VAT (default 5%), payment terms (default 7 days), the invoice number prefix (`LF`), bank details, the invoice footer, emails and auto-suspend are set there too.

- **Plans** (console → *Plans*). Each plan has a fixed price per billing cycle: monthly, quarterly and/or yearly. A cycle without a price isn't offered. A plan can also have a price per active driver per month above a number of included drivers, a user limit, its modules, trial days, and whether the website lists it (`isPublic`). A deactivated plan takes no new subscribers. A subscription keeps a copy of the prices it started on, so editing a plan only affects new subscriptions and plan changes.
- **Billing in advance.** A company is billed at the start of each period. Periods are whole UTC days that start on the day billing started: the start date, or the end of the trial (the *anchor day*). If that day doesn't exist in a month it moves to the month's last day (31 Jan → 28 Feb → 31 Mar). Each period's invoice is issued on its first day, with a due date `paymentTermsDays` later. Missed periods are never back-billed: if a whole period went by without billing (the company was suspended, or no server ran), the next period starts on the day billing resumes.
- **Per-driver charges.** When the plan has a per-driver price, the invoice counts the company's drivers with status `active` at the moment it is issued. It charges `(active − included) × price per month × months in the cycle` as a second line. With no per-driver price the company database isn't opened at all.
- **Invoice maths.** Plan line + drivers line = subtotal, minus the subscription's discount (0–100%) = taxable amount, plus VAT = total. Every step is rounded half up to 2 decimals, so the figures on the invoice always add up. A zero-total invoice (e.g. 100% discount) is issued as paid.
- **Trials.** A subscription can start with a trial (the plan's trial days by default, 0–365). No invoice is issued during the trial. When it ends, the first period starts and its invoice is issued. Without a trial the first invoice is issued as soon as staff start the subscription.
- **Plan changes** (company page → *Subscription*). *At renewal*: stored as a pending change and applied, at the plan's prices on that day, when the next period starts. It can be replaced or dropped until then. *Now*: during a trial only the prices change. Otherwise the current period's unpaid invoice is voided and a new one issued at the new prices. This is refused if anything has been paid on that invoice or the period is already over (change at renewal instead).
- **Cancelling.** *At period end* can be undone until then. *Now* cancels at once and can void the current period's invoice if nothing was paid on it. Open invoices of a cancelled subscription are still owed. Cancelling doesn't suspend the company. A cancelled subscription can be started again.
- **Invoices.** Each invoice is a UAE tax invoice snapshot: seller and buyer with TRN, period, lines, discount, VAT, total, amount in words, bank details. It is numbered `<prefix>-<year>-<seq>` (`LF-2026-00001`) from an atomic counter. Its content never changes after it is issued; the PDF is rendered from it on demand. When *Email invoices* is on (the default), each invoice is emailed as a PDF to the billing contact; a failed email is shown on the invoice and can be sent again. Only an invoice with nothing paid on it can be voided, with a reason. It stays on record and its number is never reused.
- **Payments** are recorded by hand against an invoice: bank transfer, cheque, cash, card or other, with the date received and a reference. Partial payments are fine; more than the balance is refused. A payment recorded by mistake (or a bounced cheque) is reversed with a reason, never deleted, and the invoice reopens. There is no payment gateway yet.
- **The billing job** issues the invoices and moves subscriptions on. It runs once when a server starts (Render instances sleep), then hourly at :15 UTC on every server, and on demand with `POST /api/platform/billing/run`. Only one run happens at a time per server, and each subscription is worked under its own lock. A period's invoice is issued before the subscription moves on, and a unique index allows only one invoice per period, so two servers can never bill twice. `BILLING_JOB_DISABLED=true` turns it off on a server.
- **Overdue.** An open invoice after its due date shows as *Overdue*, and the subscription becomes *past due* until it is paid, then *active* again.
- **Auto-suspend** is **off** by default. When it's on, the billing job suspends a company whose invoice is more than `graceDays` (default 14) past due. This is the normal suspend: audited as `tenant.suspend` by `system:billing`, with the invoice numbers in the reason, and *Notify email* is told. Once nothing is past grace any more (paid, or voided), billing reactivates the company, but only if billing did the suspending and staff haven't changed its status since. A company suspended or archived by hand is never touched.
- **Website sign-ups.** Logiforce.com's sign-up form posts to `/api/public/signups` straight from the browser (see [Public website API](#public-website-api-apipublic-no-token)). Alternatively the website's server calls `/api/platform/public/*` with `X-Signup-Key` (`SIGNUP_API_KEY`). A sign-up is only a request: it waits under *Sign-ups* until staff approve it. Approving sets the company up and starts its subscription in one step that is safe to retry. Nothing is provisioned automatically.
- **Companies** see their plan, period, next invoice date, balance, invoices (as PDFs) and the bank details to pay into under Settings → *Subscription & billing*, read-only.
- **Audit.** Every change is in the platform audit log with the company's key: plans, subscriptions (including the job's renewals, trial ends and scheduled cancellations), invoices issued, voided and re-emailed, payments recorded and reversed, settings, sign-ups, and billing's suspensions and reactivations.

## Prerequisites

- Node.js 20+
- MongoDB 7+
- Docker & Docker Compose (for the containerized setup)

## Setting up a new installation

1. **DNS** — a wildcard record `*.<APP_DOMAIN>` (e.g. `*.logiforce.app`) pointing at the frontend, plus the API host. Every company is `https://<key>.<APP_DOMAIN>`; the console is `https://admin.<APP_DOMAIN>`.
2. **Environment** — on the server: `PLATFORM_MONGODB_URI`, `MONGODB_BASE_URI`, `APP_DOMAIN`, `JWT_SECRET`, `PLATFORM_JWT_SECRET` (and email, see below). On the frontend build: `VITE_API_URL`, `VITE_APP_DOMAIN`. The server refuses to start without the required ones and says which is missing. See `server/.env.example`.
3. **Create the Platform Owner** (once):
   ```bash
   cd server
   npm run platform:create-owner -- --email you@example.com --name "Your Name"
   ```
   It refuses if an active Owner already exists. It first creates the platform roles and default role templates. The password is never an argument: on a terminal you are asked for it twice without echo; with `--link` (or without a terminal) it prints a one-time set-password link valid for 24 hours instead. If the only Owner is ever locked out: `npm run platform:create-owner -- --email you@example.com --reset-password [--link]`.
4. **Sign in** at `https://admin.<APP_DOMAIN>` (or `/platform` on any host) and create companies with **New company**. Each one gets its database, indexes, roles, default settings and an admin who is emailed a set-password link to `https://<key>.<APP_DOMAIN>`. If a step fails the company stays in `provisioning` with the error shown; fix the cause and create it again with the same key to resume. Companies are never deleted through the API: **Archive** blocks access and keeps the data.
5. **Add platform staff** under **Platform users** (e.g. Client Support).
6. **Billing** (optional): fill in *Billing settings* (the seller's legal name and TRN are needed before any invoice is issued), create *Plans*, then start subscriptions from a company's page. After deploying billing, run `npm run platform:seed` once so the billing collections' indexes (above all the one that allows a single invoice per period) are created.

### Registering companies that already have a database

For companies created before the platform console. Nothing is hardcoded; every value comes from the command line:

```bash
cd server
npm run platform:register-tenant -- --key acme --db acme_db --name "Acme Ltd"
npm run migrate:platform -- --source acme              # dry run: links its roles to the role templates
npm run migrate:platform -- --source acme --apply
npm run platform:sync-roles -- --tenant acme           # dry run, then add --apply
```

`register-tenant` only reads the company database (it must exist on `MONGODB_BASE_URI`'s cluster and hold data), refuses a key or database that is already registered, and records it `active` with every module on. `migrate:platform` needs `--source` (the company whose custom roles become shared templates) and only touches registered companies.

### Removing companies created by an old `platform:seed`

`npm run platform:seed` creates no companies: it only syncs indexes, role templates and platform roles. Older versions of it registered a hardcoded list (`logi-force`, `clienta`, `clientb`, `clientc`). To remove those records from a platform database that ran the old seed:

```bash
cd server
npm run platform:remove-seeded-tenants                   # dry run: lists them
npm run platform:remove-seeded-tenants -- --apply        # removes the ones whose database is missing or empty
npm run platform:remove-seeded-tenants -- --apply --key logi-force   # also removes a named one that holds data
```

It only touches companies the audit log shows were created by the seed (never one created in the console or with `register-tenant`), removes only the platform record (the company database is never written or dropped), and audits each removal as `tenant.delete`. If one of them is a real company you want to keep, leave it out of `--key`, or remove it and register it again with `register-tenant`.

If you had platform users from before platform roles existed, run `npm run platform:migrate-users` (dry run; add `--apply`) once, after `npm run platform:seed`.

## Quick start (Docker)

```bash
git clone https://github.com/cherryonlipsofficial/LogiForce.git
cd LogiForce
cp .env.example .env        # set JWT_SECRET and PLATFORM_JWT_SECRET (openssl rand -hex 32)
docker-compose up --build
docker-compose exec server node src/platform/scripts/createPlatformOwner.js --email you@example.com --name "You" --link
```

`APP_DOMAIN` defaults to `localhost`, so the console is at `http://admin.localhost` and a company `acme` at `http://acme.localhost` (browsers resolve `*.localhost` to your machine). The API is at `http://localhost:5000/api`.

## Development setup (without Docker)

```bash
npm install
cd server && npm install && cd ..
cd client && npm install && cd ..

cp server/.env.example server/.env
# Set PLATFORM_MONGODB_URI, MONGODB_BASE_URI (e.g. mongodb://localhost:27017),
# APP_DOMAIN, JWT_SECRET, PLATFORM_JWT_SECRET.
# EMAIL_DEV_LOG=true logs sign-in codes and links to the console instead of sending email.

cd server && npm run platform:create-owner -- --email you@example.com --name "You" && cd ..
npm run dev            # server on :5000, client on :5173
```

Open `http://localhost:5173/platform`, create a company (say `acme`), then point the client at it for local work:

```bash
echo "VITE_DEV_TENANT=acme" >> client/.env.local
```

### Demo data

```bash
cd server
npm run seed:demo -- --tenant=acme
```

Fills one **existing, active** company with sample clients, suppliers, projects with contracts, drivers, and Feb–Apr 2026 attendance and salary data at different workflow stages, plus five demo users (one per business role) whose random passwords are printed once. It refuses to run with `NODE_ENV=production`, never creates the company or its roles (they come from provisioning), never deletes anything, and refuses a company that already has clients, suppliers, projects or drivers.

### Tests

```bash
cd server && npm test     # node:test, no database needed
```

## API documentation

All company endpoints are prefixed with `/api` and need a tenant key (see [Multi-tenancy](#multi-tenancy)); without one they return `400` before any auth or route logic runs. Protected routes also need `Authorization: Bearer <token>`.

### Auth (company)

| Method | Endpoint                | Description              | Auth     |
|--------|-------------------------|--------------------------|----------|
| POST   | /api/auth/register      | Register user            | Admin*   |
| POST   | /api/auth/login         | Login (rate limited)     | Public   |
| GET    | /api/auth/me            | Current user profile     | Required |
| PUT    | /api/auth/change-password | Change password        | Required |

### Platform (`/api/platform`, no tenant key)

Every route below the auth routes needs a platform token and the permission shown.

| Method | Endpoint | Description | Permission |
|--------|----------|-------------|------------|
| POST | /auth/login | Email + password → `challengeToken`; emails a 6-digit code | Public (rate limited) |
| POST | /auth/verify-otp | `challengeToken` + `code` → platform token and the user's permissions | Public (rate limited) |
| POST | /auth/resend-otp | New code (60 s apart, max 3) | Public (rate limited) |
| GET, POST | /auth/set-password[/:token] | Check / use a set-password link (works once, 24 h) | Public (rate limited) |
| GET | /auth/me | Current platform user, role and permissions | Platform token |
| GET | /tenants, /tenants/:key | Companies (`?status=&search=`), detail with admins | `platform.tenants.view` |
| POST | /tenants | Create: `{ key, name, contact?, adminName, adminEmail, enabledModules, roleTemplateKeys, limits? }` | `platform.tenants.create` |
| PATCH | /tenants/:key | `{ name?, contact?, limits?, allowSelfSignup? }` | `platform.tenants.edit` |
| PATCH | /tenants/:key | `{ enabledModules?, roleTemplateKeys? }` (then the role sync runs) | `platform.tenants.manage_modules` |
| POST | /tenants/:key/sync-roles | Re-run the role sync | `platform.tenants.manage_modules` |
| POST | /tenants/:key/suspend, /reactivate, /archive | `{ reason? }` | `platform.tenants.suspend` |
| POST | /tenants/:key/admins | `{ name, email }`: add a company admin, email a link | `platform.tenant_admins.invite` |
| POST | /tenants/:key/resend-invite | `{ email? }` | `platform.tenant_admins.resend_invite` |
| POST | /tenants/:key/admins/reset-password | `{ email }`: email a reset link | `platform.tenant_admins.reset_password` |
| GET | /role-templates | Templates and the companies using them | `platform.role_templates.view` |
| PATCH | /role-templates/:key | Edit the platform default; synced into every company using it that has no version of its own | `platform.role_templates.manage` |
| GET | /tenants/:key/role-templates | Every template as this company sees it: `source` `platform` / `customized` / `company`, `enabled`, `outdated`, the platform default | `platform.tenants.view` + `platform.role_templates.view` |
| PUT | /tenants/:key/role-templates/:templateKey | `{ displayName?, description?, permissions?, assignableByTenant?, version? }`: the company's own version (copied from the platform template on first save); synced into the company | `platform.tenants.view` + `platform.role_templates.manage` |
| POST | /tenants/:key/role-templates | `{ key, displayName, description?, permissions?, assignableByTenant? }`: a role only this company has; switched on and synced | `platform.tenants.view` + `platform.role_templates.manage` |
| DELETE | /tenants/:key/role-templates/:templateKey | Customized: back to the platform default. Company only: deleted and switched off | `platform.tenants.view` + `platform.role_templates.manage` |
| GET | /users | Platform users | `platform.users.view` |
| POST | /users | `{ email, name, roleKey }`: invite | `platform.users.manage` |
| PATCH | /users/:id/role | `{ roleKey }` | `platform.users.manage` |
| POST | /users/:id/deactivate, /reactivate, /resend-invite | | `platform.users.manage` |
| GET | /roles | Platform roles and the permission catalogue | `platform.users.view` or `platform.roles.manage` |
| POST, PATCH, DELETE | /roles[/:key] | Create, edit, delete a platform role | `platform.roles.manage` |
| GET | /audit-logs, /audit-logs/actions | Paged; filters `action`, `targetType`, `targetKey`, `tenantKey`, `actor`, `from`, `to` | `platform.audit.view` |
| GET | /meta | Modules and the company permission catalogue | `platform.tenants.view` or `platform.role_templates.view` |
| GET | /dashboard/companies, /usage, /finance, /signups, /activity, /team | Dashboard sections (see [Platform dashboard](#platform-dashboard)); `/usage?refresh=1` skips the 5-minute cache | `platform.tenants.view`, `.tenants.usage`, `.billing.view`, `.signups.review`, `.audit.view`, `.users.view` respectively |
| GET | /billing/summary | Subscriptions by status; MRR, outstanding and overdue balances by currency; sign-ups waiting | `platform.billing.view` |
| POST | /billing/run | Run the billing job now; `{ summary }`, `409 BILLING_JOB_RUNNING` while a run is in progress on that server | `platform.billing.manage_subscriptions` |
| GET | /billing/plans | Every plan with its `subscriberCount`, and the modules a plan can include | `platform.billing.view` |
| POST, PATCH | /billing/plans, /billing/plans/:key | Create / edit a plan | `platform.billing.manage_plans` |
| POST | /billing/plans/:key/activate, /deactivate | | `platform.billing.manage_plans` |
| GET | /billing/subscriptions, /billing/subscriptions/:tenantKey | List (`?status=&search=`); one with its invoices and balance | `platform.billing.view` |
| POST | /billing/subscriptions | `{ tenantKey, planKey, billingCycle, trialDays?, discountPercent?, billingContact?, notes?, applyPlanAccess? }` | `platform.billing.manage_subscriptions` (`applyPlanAccess: true` also needs `platform.tenants.manage_modules` and `platform.tenants.edit`) |
| PATCH | /billing/subscriptions/:tenantKey | `{ billingContact?, discountPercent?, notes? }` | `platform.billing.manage_subscriptions` |
| POST | /billing/subscriptions/:tenantKey/change-plan | `{ planKey, billingCycle, when: 'renewal' \| 'now' }` | `platform.billing.manage_subscriptions` |
| DELETE | /billing/subscriptions/:tenantKey/pending-change | Drop a scheduled plan change | `platform.billing.manage_subscriptions` |
| POST | /billing/subscriptions/:tenantKey/cancel, /undo-cancel | `{ when: 'period_end' \| 'now', reason?, voidCurrentInvoice? }` | `platform.billing.manage_subscriptions` |
| POST | /billing/subscriptions/:tenantKey/issue-invoice | Issue the current period's invoice now (or return the live one): `{ invoice, created }` | `platform.billing.manage_subscriptions` |
| GET | /billing/invoices, /billing/invoices/:id, /billing/invoices/:id/pdf | List (`?tenantKey=&status=open\|paid\|void\|overdue\|unpaid&overdue=&search=&from=&to=&page=`, 50 a page), detail, PDF | `platform.billing.view` |
| POST | /billing/invoices/:id/void, /billing/invoices/:id/email | `{ reason }`; send it again (`{ emailed, error }`, audited `invoice.email`) | `platform.billing.manage_subscriptions` |
| POST | /billing/invoices/:id/payments, /payments/:paymentId/reverse | `{ amount, method, receivedAt, reference?, note? }`; `{ reason }` | `platform.billing.record_payments` |
| GET, PATCH | /billing/settings | Seller, bank, VAT, terms, prefix, emails, auto-suspend | `platform.billing.view` / `platform.billing.settings` |
| GET | /billing/signups | Website sign-ups (`?status=`), newest first | `platform.signups.review` |
| POST | /billing/signups/:id/approve | Overrides `{ key?, companyName?, adminName?, adminEmail?, planKey?, billingCycle?, trialDays?, discountPercent?, enabledModules?, roleTemplateKeys? }`; the rest from the sign-up and its plan. Provisions, then subscribes with the sign-up's billing details; safe to retry | `platform.signups.review` + `platform.tenants.create` + `platform.billing.manage_subscriptions` |
| POST | /billing/signups/:id/reject | `{ reason }` | `platform.signups.review` |
| GET | /signup-requests, /signup-requests/:id | Website sign-ups (`?status=`); one with its pre-filled approve form | `platform.signups.review` |
| POST | /signup-requests/:id/approve, /reject | The approve form (provisions + subscribes; resumable); `{ reason }` | `platform.signups.review` (+ `platform.tenants.create`, `platform.billing.manage_subscriptions` to approve) |
| GET | /public/plans, /public/key-availability?key= | For the website: public plans; whether a key is free | `X-Signup-Key` (404 when `SIGNUP_API_KEY` is unset; rate limited) |
| POST | /public/signup-requests | `{ requestId, company, admin, contact?, planKey, billingCycle, billingContact? }`; idempotent on `requestId` | `X-Signup-Key` |

### Public website API (`/api/public`, no token)

Mounted above the tenant middleware, with its own 404. Called from Logiforce.com visitors' browsers: the website's origin must be `https://<APP_DOMAIN>`, a subdomain of it, or listed in `CLIENT_URL` (CORS).

| Method | Endpoint | Description | Limit (per IP) |
|---|---|---|---|
| GET | /public/plans | Active, public plans with the cycles they're offered in | 60 / min |
| GET | /public/signups/key-available?key= | `{ key, available, reason }`; `reason`: `invalid`, `reserved`, `taken`, `requested` (a pending sign-up holds it) or `null` | 30 / min |
| POST | /public/signups | `{ companyName, subdomain, contactName, email, phone, planKey, billingCycle, address?, trn?, message?, website }` → `201 { id, status: 'pending' }`. `website` is a honeypot (filled = success, nothing stored). `409 SIGNUP_PENDING` for a second open sign-up with the same email, `409 KEY_UNAVAILABLE` for a subdomain that isn't free. Needs `x-website-key` when `WEBSITE_API_KEY` is set | 5 / hour |

Errors use `{ success: false, message, code }`: `400 VALIDATION_ERROR` (with `errors` per field), `401 WEBSITE_KEY_INVALID`, `409 SIGNUP_PENDING`, `409 KEY_UNAVAILABLE`, `429` when over the limit.

**`GET /api/public/plans`** — the active plans marked public, in their sort order. `prices` only holds the cycles the plan is offered in. `perDriver.price` is per active driver per month above `perDriver.included`. `maxUsers: null` means unlimited. Prices exclude VAT.

```http
GET /api/public/plans
Origin: https://www.logiforce.com
```

```json
{
  "success": true,
  "plans": [
    {
      "key": "growth",
      "name": "Growth",
      "description": "For fleets up to 50 drivers",
      "features": ["Attendance & salary", "Client invoicing"],
      "currency": "AED",
      "prices": { "monthly": 500, "quarterly": 1350 },
      "perDriver": { "price": 10, "included": 20 },
      "maxUsers": 15,
      "modules": ["attendance", "salary"],
      "trialDays": 14
    }
  ]
}
```

**`POST /api/public/signups`** — the sign-up form. Required: `companyName` (≤ 200), `subdomain` (the company key, see below), `contactName` (≤ 200), `email`, `phone` (≤ 50), `planKey`, `billingCycle` (one the plan offers). Optional: `address` (≤ 500), `trn` (≤ 50), `message` (≤ 2000). `website` is the honeypot: render it hidden and send it empty. Any other field is a 400. The contact becomes the company's first admin when staff approve; the company name, email, phone, address and TRN become the billing contact on its invoices.

```http
POST /api/public/signups
Origin: https://www.logiforce.com
Content-Type: application/json
x-website-key: <WEBSITE_API_KEY, only if set>

{
  "companyName": "Falcon Couriers LLC",
  "subdomain": "falcon",
  "contactName": "Sara Khan",
  "email": "sara@falcon.ae",
  "phone": "+971 50 123 4567",
  "planKey": "growth",
  "billingCycle": "monthly",
  "address": "Al Quoz, Dubai",
  "trn": "100987654300003",
  "message": "About 35 riders",
  "website": ""
}
```

```text
201 Created
{ "success": true, "id": "6b12818e9d9d6e567851452d", "status": "pending" }
```

Refusals:

```text
400 Bad Request
{
  "success": false,
  "message": "Invalid sign-up: phone is required; Plan \"growth\" is not offered yearly",
  "code": "VALIDATION_ERROR",
  "errors": { "phone": "phone is required", "billingCycle": "Plan \"growth\" is not offered yearly" }
}

409 Conflict — the subdomain is a company already, reserved, invalid, or held by another sign-up
{ "success": false, "message": "\"acme\" is already taken", "code": "KEY_UNAVAILABLE", "reason": "taken", "key": "acme" }

409 Conflict — this email already has a sign-up waiting for review
{ "success": false, "message": "A sign-up for this email is already waiting for review. We will be in touch soon.", "code": "SIGNUP_PENDING" }
```

**`GET /api/public/signups/key-available?key=falcon`** → `{ "success": true, "key": "falcon", "available": false, "reason": "requested", "message": "\"falcon\" is held by a sign-up request" }`. Use it to check the subdomain as the visitor types.

Tenant keys: a lowercase letter, then 2–30 lowercase letters, digits or hyphens (`/^[a-z][a-z0-9-]{2,30}$/`), and not reserved (`www`, `api`, `admin`, `app`, `platform`, `mail`, `static`, …). The database is `logiforce_<key>` (hyphens become underscores).

### Subscription (company, `/api/subscription`)

Read-only; shown under Settings → *Subscription & billing*.

| Method | Endpoint | Description | Permission |
|--------|----------|-------------|------------|
| GET | /api/subscription | The company's own subscription, next invoice date, invoices (not voided ones) and the bank details to pay into; `{ subscription: null }` without one | settings.manage |
| GET | /api/subscription/invoices/:id/pdf | One of the company's own invoices as a PDF (any other, or a voided one, is 404) | settings.manage |

### Users and roles (company)

| Method | Endpoint                          | Description                                        | Permission |
|--------|-----------------------------------|----------------------------------------------------|------------|
| GET    | /api/roles, /api/roles/:id        | Roles, read-only (managed by LogiForce)            | roles.view |
| GET    | /api/roles/assignable             | Roles the caller may give someone: active, offered to the company (`Tenant.roleTemplateKeys`), and no permission the caller lacks | users.manage_access or users.create |
| GET    | /api/users/grantable-permissions  | Permissions the caller may grant through an override: within the company's enabled modules and held by the caller. Grants outside this list are refused | users.manage_access |
| PUT    | /api/users/:id/role, POST/DELETE /api/users/:id/permissions/override | Change a user's access | users.manage_access |

### Drivers

| Method | Endpoint                          | Description                  | Roles      |
|--------|-----------------------------------|------------------------------|------------|
| GET    | /api/drivers                      | List (paginated, searchable) | All        |
| POST   | /api/drivers                      | Create driver                | ops, admin |
| GET    | /api/drivers/:id                  | Get driver details           | All        |
| PUT    | /api/drivers/:id                  | Update driver                | ops, admin |
| DELETE | /api/drivers/:id                  | Soft delete (resign)         | admin      |
| GET    | /api/drivers/:id/ledger           | Financial ledger             | All        |
| GET    | /api/drivers/:id/salary-runs      | Salary run history           | All        |
| POST   | /api/drivers/:id/documents        | Upload document              | ops, admin |
| PUT    | /api/drivers/:id/status           | Change status                | ops, admin |
| GET    | /api/drivers/expiring-documents   | Expiring documents           | All        |

### Clients

| Method | Endpoint                   | Description           | Roles          |
|--------|----------------------------|-----------------------|----------------|
| GET    | /api/clients               | List all clients      | All            |
| POST   | /api/clients               | Create client         | admin          |
| GET    | /api/clients/:id           | Get with driver count | All            |
| PUT    | /api/clients/:id           | Update client         | admin          |
| GET    | /api/clients/:id/drivers   | Client's drivers      | All            |

### Suppliers

| Method | Endpoint              | Description          | Roles |
|--------|-----------------------|----------------------|-------|
| GET    | /api/suppliers        | List all suppliers   | admin |
| POST   | /api/suppliers        | Create supplier      | admin |
| GET    | /api/suppliers/:id    | Get supplier         | admin |
| PUT    | /api/suppliers/:id    | Update supplier      | admin |
| DELETE | /api/suppliers/:id    | Deactivate supplier  | admin |

### Attendance

| Method | Endpoint                                   | Description              | Roles             |
|--------|--------------------------------------------|--------------------------|--------------------|
| GET    | /api/attendance/batches                    | List batches             | All                |
| POST   | /api/attendance/upload                     | Upload attendance file   | ops, admin         |
| GET    | /api/attendance/batches/:id                | Batch details            | All                |
| PUT    | /api/attendance/batches/:id/approve        | Approve batch            | admin, accountant  |
| PUT    | /api/attendance/batches/:id/reject         | Reject batch             | admin, accountant  |
| GET    | /api/attendance/:driverId/:year/:month     | Driver attendance record | All                |
| PUT    | /api/attendance/records/:id/override       | Override record          | admin, accountant  |

### Salary

| Method | Endpoint                          | Description               | Roles             |
|--------|-----------------------------------|---------------------------|--------------------|
| POST   | /api/salary/run                   | Run payroll               | admin              |
| GET    | /api/salary/runs                  | List salary runs          | All                |
| GET    | /api/salary/runs/:id              | Run breakdown             | All                |
| PUT    | /api/salary/runs/:id/approve      | Approve run               | admin, accountant  |
| PUT    | /api/salary/runs/:id/adjust       | Manual adjustment         | admin, accountant  |
| POST   | /api/salary/runs/:id/dispute      | Raise dispute             | All                |
| GET    | /api/salary/wps-file              | Download WPS CSV          | admin, accountant  |

### Invoices

| Method | Endpoint                         | Description           | Roles             |
|--------|----------------------------------|-----------------------|--------------------|
| POST   | /api/invoices/generate           | Generate invoice      | admin, accountant  |
| GET    | /api/invoices                    | List invoices         | All                |
| GET    | /api/invoices/:id                | Invoice details       | All                |
| PUT    | /api/invoices/:id/status         | Update status         | admin, accountant  |
| POST   | /api/invoices/:id/credit-note    | Add credit note       | admin, accountant  |
| GET    | /api/invoices/:id/pdf            | Download PDF          | All                |

### Advances

| Method | Endpoint                     | Description           | Roles             |
|--------|------------------------------|-----------------------|--------------------|
| POST   | /api/advances                | Issue advance         | admin, accountant  |
| GET    | /api/advances                | List advances         | All                |
| PUT    | /api/advances/:id/recover    | Record recovery       | admin, accountant  |

### Reports

| Method | Endpoint                          | Description                    | Roles |
|--------|-----------------------------------|--------------------------------|-------|
| GET    | /api/reports/payroll-summary      | Payroll totals by client       | All   |
| GET    | /api/reports/invoice-aging        | Outstanding invoices by age    | All   |
| GET    | /api/reports/cost-per-driver      | Avg cost per driver per month  | All   |
| GET    | /api/reports/advance-outstanding  | Active advances outstanding    | All   |
| GET    | /api/reports/document-expiry      | Documents expiring in N days   | All   |

## Environment variables

| Variable | Description | Default |
|---|---|---|
| PLATFORM_MONGODB_URI | Platform database: companies, platform users and roles, role templates (and each company's own versions), audit log. May be the same cluster as the companies | (required) |
| PLATFORM_DB_NAME | Platform database name (never taken from the URI path) | logiforce_platform |
| MONGODB_BASE_URI | Cluster holding every company database (`MONGODB_BASE_URI/<dbName>`), without a database name | (required) |
| APP_DOMAIN | Companies are served at `https://<key>.<APP_DOMAIN>`, the console at `https://admin.<APP_DOMAIN>`; used for CORS and every invite/reset link | (required) |
| PLATFORM_CONSOLE_URL | Overrides where platform set-password links point | `https://admin.<APP_DOMAIN>` |
| TENANT_CACHE_TTL_MS | How long a server caches a company record | 60000 |
| JWT_SECRET / JWT_EXPIRES_IN | Company-user tokens | (required) / 7d |
| PLATFORM_JWT_SECRET / PLATFORM_JWT_EXPIRES_IN | Platform-staff tokens; 32+ characters, different from `JWT_SECRET` | (required) / 8h |
| PORT / NODE_ENV | | 5000 / development |
| CLIENT_URL | Extra allowed CORS origins, comma-separated (`*.<APP_DOMAIN>` and localhost are always allowed) | (empty) |
| RESEND_API_KEY / EMAIL_FROM | Transactional email (sign-in codes, invites, reset links) | (required unless `EMAIL_DEV_LOG=true`) |
| EMAIL_DEV_LOG | Log emails to the console instead of sending — local dev only | false |
| SIGNUP_API_KEY | Shared secret the website's server sends in `X-Signup-Key`; unset = the public sign-up routes answer 404 | (unset) |
| WEBSITE_API_KEY | When set, `POST /api/public/signups` needs it in `x-website-key` | (unset) |
| BILLING_JOB_DISABLED | `true` stops the billing job on this server (start-up, hourly and `POST /billing/run`) | false |
| VITE_API_URL | API base URL (client build) | https://logiforce.onrender.com/api |
| VITE_APP_DOMAIN | Same as `APP_DOMAIN`, for the client build | (required in production) |
| VITE_DEV_TENANT | Company key the client sends on localhost or any host outside `VITE_APP_DOMAIN` | (none) |

There are no per-company variables.

Billing needs no variable to work: the three billing ones above are optional. Everything else about billing (seller and bank details, VAT, payment terms, invoice prefix, emails, auto-suspend, grace days) is a setting in the console's *Billing settings*, audited. After deploying billing, run `npm run platform:seed` once so its collections' indexes are created.
