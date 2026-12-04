# Subscription billing — design and implementation plan

Status: **steps 1–9 done** (maths, models, permissions; billing engine: services, job, PDF, email; sign-ups,
routes and wiring; console and company UI; billing operations: summary, manual issue, plan access, invoice filters;
the scheduled billing job: invoice first, start-up run, one run per process, suspension through `setTenantStatus`;
the public website API `/api/public` and sign-up approval from the Billing routes;
what a company admin sees: `/api/subscription` and the *Subscription & billing* settings tab;
the final review: README, permission, audit, race and date fixes).

LogiForce sells itself to companies (tenants) on subscription plans. Clients will pick a plan on the future
website (Logiforce.com); platform staff approve them in the platform console, and the platform invoices each
company according to its subscription.

## 0. The one hard rule: nothing existing changes

A company with no subscription behaves exactly as today. Concretely:

- No existing collection, field, status or route changes meaning. Billing adds **new** platform collections,
  **new** routes and **new** platform permissions only.
- The only touches to existing code are additive:
  - a list entry per new model in `PLATFORM_MODELS` and new `TARGET_TYPES` in `PlatformAuditLog` (step 1);
  - new keys in `config/platformPermissions.js` (step 1);
  - an optional `attachments` argument to `utils/email.js#sendMail` (step 2; ignored when absent);
  - one extra `updateOne` in `tenantAdmin.setTenantStatus` that clears the subscription's
    `suspendedForNonPayment` flag on every status change (step 2, §4.5); billing suspends and reactivates through
    that same function, with its own actor (step 6);
  - router mounts, one rate limiter (`publicSignupLimiter`), one cron line and two `.env.example` entries
    (step 3); a Settings panel and console pages (step 4); a start-up run of the billing job (step 6);
  - the `/api/public` mount in `app.js` above `resolveTenant`, its rate limiters, `SignupRequest.message` and one
    `.env.example` entry (step 7). The CORS code is unchanged.
- The `Tenant` model is **not** changed.
- The billing job only ever looks at `tenant_subscriptions` and `subscription_invoices`. With no subscriptions it
  does a couple of empty queries and stops. It opens a company database only to count drivers when it issues an
  invoice, and only for a company that has a subscription **and** is `active`.
- Auto-suspend is **off** by default. Even when on, it only touches companies with a live subscription.
- Company users see nothing new except, for users who already hold `settings.manage`, a *Subscription & billing*
  tab in Settings (step 8). Without a subscription it only says *No subscription yet*; with one it is read-only.
- No company permission is added, so `config/permissions.js`, role templates and role sync are untouched.
- The Client Support role keeps exactly its current permissions (`test/platformAccess.test.js` pins them). The
  locked Platform Owner role gets the new keys automatically, because its list is `PLATFORM_PERMISSION_KEYS`.

## 1. Decisions

| Topic | Decision |
|---|---|
| Pricing | Fixed price per billing cycle (`monthly` / `quarterly` / `yearly`; `null` = the plan doesn't offer that cycle, at least one is required) **plus** an optional price per active driver per month above `perDriver.included`. |
| Discount | `discountPercent` (0–100) per subscription, applied to the invoice subtotal before VAT. |
| Driver count | `Driver.countDocuments({ status: 'active' })` in the company's own DB **at the moment the invoice is issued**. |
| Money | Decimal amounts in the currency's major unit (AED 1250.50), rounded half up to 2 decimals at **every** step, so stored figures add up exactly as printed. |
| Payments | Recorded manually by staff (`bank_transfer`, `cheque`, `cash`, `card`, `other`), embedded in the invoice (`payments[]`). A wrong entry is reversed (kept, with reason), never deleted. No gateway yet (§8). |
| Website sign-ups | The website posts a sign-up request. Staff approve (provision with the existing provisioning code, start the subscription, issue the first invoice) or reject. |
| Currency / tax | AED by default; UAE VAT 5% (a setting, stored on each invoice); tax-invoice PDF. |
| Billing timing | In advance: a period's invoice is issued on its first day. A trial issues no invoice; the first invoice comes when the trial ends. |
| Payment terms | Due date = issue date + `paymentTermsDays` (setting, default **7**). |
| Dates | Whole UTC days. A period is `[start, end)` with an anchor day: started 31 Jan → renews 28 Feb → 31 Mar. |
| No backfill | If a whole period has gone by (company suspended, job didn't run), the next period starts **today** and the anchor day becomes today's day. |
| Price snapshot | The subscription stores a copy of the plan's prices. Editing a plan doesn't affect existing subscribers until their plan is changed or re-applied. |
| One subscription per company | `tenant_subscriptions.tenantKey` is unique. A cancelled subscription can be started again (the same document is reused); its history lives in its invoices and the audit log. |
| Plan change | At next renewal, or now (re-bill the current period: void its unpaid invoice, issue a new one; refused if it already has a payment). |
| Cancel | At period end (undoable until then) or immediately. |
| Void | Only an open invoice with nothing paid. Issued invoices never change otherwise. |
| Double billing | Never: `periodKey = <subscriptionId>:<periodStart YYYY-MM-DD>` has a unique index that only covers invoices where it is a string; voiding `$unset`s it. Plus a per-subscription lock (§3.6). |
| Numbering | `PREFIX-YYYY-00001` (prefix `LF` by default) from an atomic counter in `platform_counters`. |
| Overdue | Open invoice past its due date → subscription `past_due`. Optional auto-suspend after `graceDays` (14) past due — **OFF by default**. Billing reactivates a company on payment **only** if billing did the suspending. |
| Emails | `emailInvoices` (default **on**): each issued invoice is emailed with its PDF to the billing contact; a failure is stored on the invoice (`emailError`), never blocks issuing. `notifyEmail` gets staff notices (auto-suspend, new sign-ups). |

## 2. Defaults for points the decisions leave open

1. **Renewals only for `active` companies.** A suspended / archived / provisioning company is skipped by the
   renewal step (its DB is never opened), which is exactly the situation the "never backfill" rule describes.
   On reactivation, the next run bills the in-progress period, or starts a fresh period today if a whole one
   has passed. Archiving does **not** cancel the subscription; staff cancel it explicitly. A scheduled
   cancellation still takes effect at period end whatever the company's status.
2. **Immediate cancel** leaves invoices alone (no refunds or credit notes in v1). It can optionally void the
   current period's invoice (only when nothing has been paid on it). Open invoices of a cancelled subscription are
   still owed and can still be paid.
3. **One VAT rate for everyone** (settings, default 5%), stored on each invoice at issue. Zero-rating / reverse
   charge for foreign customers is out of scope for v1.
4. **Website endpoint auth**: server-to-server. The website's backend calls `/api/platform/public/*` with
   `X-Signup-Key: <SIGNUP_API_KEY>`. With `SIGNUP_API_KEY` unset the public routes answer 404 (feature off). No
   browser CORS change. Step 7 adds the browser-facing alternative, `/api/public` (§4.8): no secret (an optional
   `x-website-key`), rate limits per visitor IP and a honeypot instead.
5. **Company-side view** is read-only and gated by the existing `settings.manage` (company admins).
6. **Start date** is always "today" (UTC) when staff start a subscription or approve a sign-up.
7. **Voiding** an invoice waives that period: the job does not re-issue it (except for a plan change "now",
   which issues the replacement itself).
8. **Zero-total invoices** (e.g. 100% discount) are issued as `paid` at once, so they never become overdue.
9. **Compliance note for your accountant**: under UAE VAT rules an issued tax invoice is normally corrected with
   a tax credit note rather than cancelled. v1 implements "void" as decided (unpaid invoices only, kept on record
   with reason, never deleted, number never reused). Credit notes can be added later.
10. **Seller details first**: no invoice is issued (`409 BILLING_NOT_CONFIGURED`) until the seller name and TRN
    are set in billing settings. Starting a subscription without a trial is refused for the same reason, before
    anything is written.

## 3. Concepts and state

### 3.1 Money

Plain numbers, 2 decimals. `billingMath.round2` rounds half up as written (1.005 → 1.01; 5% of 100.10 → 5.01),
cleaning binary floating-point noise first. Schemas refuse amounts with more than 2 decimals or below 0.

### 3.2 Periods (`server/src/platform/billing/billingMath.js`, pure, no clock)

- `CYCLES = { monthly: 1, quarterly: 3, yearly: 12 }`; `startOfUtcDay`, `addDays`.
- `addMonths(date, n, anchorDay)` → `anchorDay` clamped to the target month's length.
  `periodEndFor(start, cycle, anchorDay)` → end (exclusive) of the period starting on `start`.
  `31 Jan 2027 → 28 Feb 2027 → 31 Mar 2027`; `31 Jan 2028 → 29 Feb 2028`.
- `periodLabel(start, end)` → `"04 Dec 2026 – 03 Jan 2027"` (shows the last day included).
- `nextPeriod({ currentPeriodEnd, billingCycle, anchorDay }, now)`:
  - candidate = `[currentPeriodEnd, periodEndFor(currentPeriodEnd, cycle, anchorDay))`
  - if `candidate.end <= today` (a whole period went by) → `[today, periodEndFor(today, cycle, today.day))`,
    the anchor day becomes `today.day`, `skipped: true`
  - else → candidate.
- `periodKeyFor(subscriptionId, periodStart)` → `"<id>:YYYY-MM-DD"`.
- `pricingSnapshot(plan, cycle)` → `{ planKey, planName, billingCycle, pricing: { currency, basePrice, perDriverPrice, includedDrivers } }`.
- `computeInvoice({ planName, billingCycle, pricing, activeDrivers, discountPercent, vatRate, periodStart, periodEnd })`:
  base line (the cycle price) + "Additional active drivers" line
  (`max(0, active − included) × perDriverPrice × months`, only when non-zero) → `subtotal` → `discountAmount` →
  `taxableAmount` → `vatAmount` (VAT on the amount after discount) → `total`, each rounded.
- `formatInvoiceNo(prefix, year, seq)`; `monthlyValue(subscription, activeDrivers)` (per month, after discount,
  before VAT; for MRR figures); `formatDay` ("04 Dec 2026") and `formatAmount` ("12,345.60", locale-independent)
  for the PDF and emails.

### 3.3 Subscription lifecycle

```
                start (no trial)                       payment clears all overdue
   (none) ───────────────────────────▶ active ◀───────────────────────┐
     │                                   │  invoice past due date      │
     │ start (trial)                     ▼                             │
     └────────▶ trialing ──trial end──▶ active ─────────────────▶ past_due
                    │                    │                             │
                    └──── cancel ────────┴────────── cancel ───────────┴──▶ cancelled
                                                                              │
                                                    start again (same doc) ◀──┘
```

- `cancelAtPeriodEnd: true` is a flag on a live subscription (`trialing | active | past_due`), not a status;
  the job turns it into `cancelled` at period end instead of renewing. Undo = clear the flag.
- `nextBillingAt` is when the job next has to act: the period end (renewal / trial end / scheduled cancel), or
  "now" while the current period's invoice is still to be issued. `null` when cancelled.

### 3.4 Invoice lifecycle

`open → paid`, or `open → void`. `overdue` is derived (`status: 'open'` and today > `dueDate`), never stored.
Content (lines, totals, seller, bill-to, dates, number) is never changed after issue; only `status`, `amountPaid`,
`paidAt`, `payments`, the void fields, `emailedAt` / `emailError` and the `$unset` of `periodKey` change.

### 3.5 Payments

Recording is one conditional update of the invoice:
`{ _id, status: 'open', amountPaid: <read> } → $push payment, $set { amountPaid: read + amount, status: paid-if-full, paidAt }`,
retried a few times on a concurrent change; refused with `409 OVERPAYMENT` if it would pay more than the total,
`409 INVOICE_NOT_OPEN` if the invoice is paid or void. Being one document, no transaction is needed (a standalone
`mongod` keeps working).

Reversing a payment marks it `reversedAt / reversedBy / reverseReason`, recomputes `amountPaid` from the payments
that aren't reversed and reopens the invoice if it was paid. After every payment or reversal the overdue check
(§4.5) runs for the subscription.

### 3.6 Concurrency: lock + periodKey

Every server runs the job. Each piece of work on a subscription (the job's renewal, and staff actions that issue or
void invoices) first takes a short lock on it:
`findOneAndUpdate({ _id, $or: [{ lock: null }, { 'lock.until': { $lt: now } }] }, { $set: { lock: { token, until: now + 5 min } } })`,
released by token in `finally`. A staff action that finds it locked gets `409 SUBSCRIPTION_BUSY`; the job skips it
until its next run. The lock keeps two servers from both allocating an invoice number; the `periodKey` unique
index is the last word, so even an expired lock can never produce two live invoices for one period.

## 4. Flows (step 2 implements them as services; step 3 exposes them)

### 4.1 Start a subscription (staff)

Input: `tenantKey`, `planKey`, `billingCycle`, `trialDays` (default = plan's), `discountPercent` (default 0),
`billingContact` (defaults from the company: name, contact email or admin email, phone), `notes`. Refused if the
company already has a live subscription (`409 SUBSCRIPTION_EXISTS`), isn't `active` (`409 TENANT_NOT_ACTIVE`), the
plan is inactive (`409 PLAN_INACTIVE`) or doesn't offer the cycle (`409 PLAN_CYCLE_NOT_OFFERED`).

- Trial: `status: 'trialing'`, period `[today, today + trialDays)`, `trialEndsAt` = its end, anchor day = that
  day, no invoice.
- No trial: `status: 'active'`, period `[today, periodEndFor(today))`, anchor day = today's day, first invoice
  issued immediately (driver count read now). If issuing fails after the subscription was saved, `nextBillingAt`
  is already "now", so the next job run issues it.

### 4.2 Issue an invoice (`issueInvoice(subscription, { reason, now })`)

1. `periodKey` for the current period; if a live invoice already holds it, return that one (idempotent).
2. Billing settings (seller name + TRN required), the company (must be `active`), active-driver count.
3. `computeInvoice(...)`; number from the counter `invoice:<PREFIX>:<YYYY>` (issue year, UTC).
4. Insert with seller / bill-to / plan snapshots, `reason` (`start` / `renewal` / `trial_end` / `plan_change`),
   `issueDate` = today, `dueDate` = today + `paymentTermsDays`. A duplicate `periodKey` (lost race) returns the
   winner's invoice. A zero total is stored as `paid`.
5. Audit `invoice.issue`; then, if `emailInvoices`, email it with the PDF (failure → `emailError`).

### 4.3 The billing job (`billingJob.js#runBillingCycle({ now })`)

Run once when a server starts (Render instances sleep, so an hourly schedule alone can miss renewals for days), then
hourly at :15 UTC (`node-cron`, `'15 * * * *'`), on every server, and on demand with `POST /api/platform/billing/run`.
One run at a time per process: a call while one is running returns at once with `alreadyRunning: true` (the route
answers `409 BILLING_JOB_RUNNING`). Never throws; one subscription's failure is logged and the next one carries on;
returns a summary (`due`, `renewed`, `trialsEnded`, `cancelled`, `invoiced`, `skipped`, `busy`, `failed`, `dunning`).
`BILLING_JOB_DISABLED=true` turns it off on a server (start-up, hourly and the route).

1. **Due subscriptions**: `trialing | active | past_due` with `nextBillingAt <= now`. For each, under the lock
   (`billingSubscriptions.syncSubscription`):
   - Period over and `cancelAtPeriodEnd` → `cancelled`, `nextBillingAt: null`; audit `subscription.ended`; done.
     This happens whatever the company's status (§2.1).
   - Company not `active` → skipped (its database is never opened; billed on reactivation, never backfilled).
   - A `rebillInvoiceId` left by a crashed plan change → void that invoice if still unpaid and issue its
     replacement for the same period.
   - Period over → renew, **invoice first**:
     1. apply `pendingChange` (fresh snapshot from the plan's current prices; dropped with an audit entry if that
        plan is now inactive or no longer offers the cycle);
     2. `nextPeriod(...)`; if an earlier run already issued an invoice beyond the current period and failed before
        advancing, that invoice's period is kept (so a retry the next day can't restart "today" a second time);
     3. issue that period's invoice (`reason`: `trial_end` for a trial, else `renewal`). If this fails, nothing has
        moved and the next run tries again;
     4. advance with a conditional update on `{ _id, status, nextBillingAt }`: the new period, `nextBillingAt` = its
        end, pending change cleared, `trialing` → `active`. Audit `subscription.renew`, or `subscription.trialEnded`
        for a trial (with the invoice number).
   - Otherwise, the running period's invoice if it is still to be issued (`nextBillingAt <= now`, not trialing —
     e.g. the first invoice failed at start) → `issueInvoice(...)`, then `nextBillingAt = currentPeriodEnd`.
2. **Standing** (§4.5) — `refreshStanding(subscription, { allowSuspend: true })` for every subscription that has an
   open invoice past due, is `past_due`, or has `suspendedForNonPayment`.

### 4.4 Change plan / update / cancel (staff)

- **At next renewal**: `pendingChange { planKey, billingCycle, requestedAt }`; replace or clear until renewal.
  "Re-apply" = change to the same plan and cycle (refreshes the price snapshot). Scheduling and clearing it take the
  subscription's lock (§3.6), like cancel at period end and its undo, so a renewal running at that moment never
  applies a cleared change, wipes a new one or ends a subscription whose cancellation was just undone
  (`409 SUBSCRIPTION_BUSY` while the job holds the lock; the job's own end-of-period update also requires
  `cancelAtPeriodEnd: true`).
- **Now**:
  - Trialing: new snapshot (and cycle); no invoice.
  - Otherwise refused with `409 CHANGE_AT_RENEWAL` once the current period is over (the job renews it first) and
    with `409 INVOICE_HAS_PAYMENT` if the current period's invoice has anything paid. A cycle
    change recomputes the period end from `currentPeriodStart`; if that end is already past, refused with
    `409 CHANGE_AT_RENEWAL`. Under the lock: (1) new snapshot, `rebillInvoiceId` = current invoice,
    `nextBillingAt` = now; (2) void the old invoice (reason `plan_change`, `$unset periodKey`); (3) issue the new
    one (`reason: 'plan_change'`, `supersedes`: old id); (4) clear `rebillInvoiceId`. A crash is finished by the job.
- **Update**: `billingContact`, `discountPercent` (applies from the next invoice), `notes`.
- **Cancel at period end**: `cancelAtPeriodEnd: true` (+ reason); **undo**: `false`, while still live.
- **Cancel now**: `status: 'cancelled'`, `cancelledAt`, `cancelReason`, `nextBillingAt: null`, pending change
  cleared; optionally voids the current period's invoice if nothing is paid on it — first, so a void that fails
  leaves the subscription as it was. The company isn't suspended.

### 4.5 Overdue, auto-suspend, reactivation (`refreshStanding(subscription, { now, allowSuspend })`)

Run by the job (`allowSuspend: true`) and after every payment, reversal or void (`allowSuspend: false`: these can
reactivate but never suspend; the next job run does that):

- Live subscription with an open invoice where today > `dueDate` → `past_due`; with none → back to `active`.
- If `allowSuspend`, `autoSuspend` (default **false**), some open invoice has today > `dueDate + graceDays`, the
  subscription is live and the company is `active`: `tenantAdmin.setTenantStatus({ to: 'suspended', actor:
  system:billing, reason: 'Billing: unpaid invoice(s) more than N days past due: LF-…, LF-…' })` — the normal
  suspend, audited `tenant.suspend`, cache invalidated — then `suspendedForNonPayment: true` (set after, because
  `setTenantStatus` clears it); email `notifyEmail` if set. A company that isn't `active` (suspended by hand,
  archived) is never touched.
- When nothing is past grace any more and `suspendedForNonPayment` is set: if the company is `suspended`,
  `setTenantStatus({ to: 'active', actor: system:billing })` (audited `tenant.reactivate`; clears the flag);
  otherwise just clear the flag. This works even if auto-suspend was turned off meanwhile.
- Every staff status change (`setTenantStatus`: suspend / reactivate / archive) clears `suspendedForNonPayment`, so
  a company that staff suspended — or touched after billing suspended it — is never reactivated by billing.

### 4.6 Website sign-up (step 3)

Public, server-to-server, header `X-Signup-Key` (both sides hashed with SHA-256, then compared with
`crypto.timingSafeEqual`), rate-limited (`publicSignupLimiter`, 300 per 15 min per IP), 404 when `SIGNUP_API_KEY`
isn't set, 401 `SIGNUP_KEY_INVALID` for a missing or wrong key (a platform token doesn't replace it):

- `GET  /api/platform/public/plans` — active, public plans with their offered cycles and prices.
- `GET  /api/platform/public/key-availability?key=` — `{ key, available, reason, message }`; `reason` is
  `invalid` (key rule), `reserved`, `taken`, `requested` (held by a pending or approving request) or `null`.
- `POST /api/platform/public/signup-requests` —
  `{ requestId, company: { name, desiredKey? }, admin: { name, email }, contact: { phone? }, planKey, billingCycle, billingContact: { name?, email?, phone?, address?, trn? } }`.
  `requestId` is unique: re-posting it returns the stored request (200) whatever else the body holds; a new one
  is 201. Response `{ id, status }` only (`approving` shows as `pending`). The plan must be active, public and
  offer the cycle (400); a `desiredKey` that isn't available is `409 KEY_UNAVAILABLE` with `reason`.
  `notifyEmail` is told about a new request (a failed send is logged, never loses the request).

Staff: list / view; **Reject** (`reason`); **Approve** with an editable form pre-filled from the request and the
plan (key, name, modules from `plan.modules`, allowed roles, `maxUsers` from `plan.limits`, plan, cycle, trial days,
discount, billing contact). Approve is resumable, like provisioning:

0. The form is validated first (`validateProvisionInput`, plan / cycle usable, trial days, discount, and billing
   configured when there is no trial): a bad form changes nothing.
1. Claim: `pending → approving` with a 5-minute lock (`approval.startedAt`; `approval.firstStartedAt` keeps the
   first attempt), store the final form. A live lock is `409 SIGNUP_APPROVAL_IN_PROGRESS`.
2. Provision: `provisionTenant(...)` — unchanged existing code — then `provisionedAt` and `tenantKey` are saved at
   once. Skipped on retry if the request's `tenantKey` is set and that company exists (step 7; before it,
   `provisionedAt` alone), or if the tenant with that key is `active`, has the form's admin email (pre-filled from
   the request) and was created after the first attempt started. Once provisioned, the key can't change
   (`409 SIGNUP_KEY_FIXED`).
3. Start the subscription (§4.1) — a retry finds the existing live subscription for the key and goes on.
4. `status: 'approved'`, `tenantKey`, `subscriptionId`, `decidedBy/At`; audit `signup.approve`.

A failure releases the lock, stores `{ step, message }` in `approvalError` (`provision`, `subscribe` or
`finish`), keeps `pending`, audits `signup.approveFailed`; Approve again resumes. A client error (e.g.
`409 TENANT_KEY_TAKEN`) is returned as is; anything else is `500 SIGNUP_APPROVAL_FAILED` with `{ step, retryable }`.
Reject (`signup.reject`) is refused once the request is decided (`409 SIGNUP_DECIDED`) or a company was already set
up for it (`409 SIGNUP_PROVISIONED`). `GET /signup-requests/:id` returns `{ request, form }`: the form of the last
attempt, or the pre-filled one (roles: every non-retired role template).

### 4.7 Billing operations (step 5)

- **Driver count only when it changes the price.** `issueInvoice` opens the company database (through
  `module.exports.countActiveDrivers`, so tests can stub it) only when the subscription's `perDriverPrice > 0`.
  Otherwise the invoice stores `activeDrivers: null` and its PDF prints no driver count. The company must still be
  `active` to be invoiced.
- **Plan access on start** (`applyPlanAccess: true`, off by default): once every check has passed and before the
  subscription is written, the company gets the plan's `modules` and `limits.maxUsers` through
  `tenantAdmin.updateTenant` (audited `tenant.update`, roles re-synced as for any module change). A refusal there
  writes nothing. The route also asks for `platform.tenants.manage_modules` and `platform.tenants.edit`.
- **Issue the current invoice now** (`issueCurrentInvoice`), under the lock: returns the period's live invoice if
  there is one (`created: false`, no number taken); otherwise issues it (audited `invoice.issue` with the staff
  actor) and sets `nextBillingAt` to the period end. For a first invoice that failed, or a period voided by
  mistake (§2.7 otherwise waives it). Refused while trialing (`SUBSCRIPTION_TRIALING`), once cancelled, for a
  company that isn't active, or once the period is over (`PERIOD_ENDED`: the job renews first).
- **Summary** (`billingSummary`), platform collections only (no company database): subscriptions per status and
  `live`; `monthlyRecurring` per currency `{ amount, count }` over `active` + `past_due` (`monthlyValue`, with the
  driver count of each one's latest invoice); `outstanding` and `overdue` balances of open invoices per currency;
  `pendingSignups` (`pending` + `approving`).
- **Invoice filters**: `status` also takes `overdue` (open, past due) and `unpaid` (open, nothing paid yet);
  `search` (invoice number, company key, bill-to company / name / email; literal text); `from` / `to` on the issue
  date, whole UTC days, both inclusive.

### 4.8 Public website API and approval from Billing (step 7)

`server/src/platform/public.routes.js`, mounted at `/api/public` in `app.js` **above** `resolveTenant` (like
`/api/platform`). It ends with its own 404 (`NOT_FOUND`) and error handler (`500 SERVER_ERROR`, details only in the
log), so nothing under `/api/public` reaches the tenant middleware. Logiforce.com's pages call it from the browser.

| Method | Endpoint | Limit (per IP, `express-rate-limit`, in memory) |
|---|---|---|
| GET | `/plans` — `listPublicPlans()` | 60 / min |
| GET | `/signups/key-available?key=` — `keyAvailability()`: `{ key, available, reason, message }`, `reason` `invalid` (pattern), `reserved`, `taken` (a `Tenant`), `requested` (a pending / approving sign-up) or `null` | 30 / min |
| POST | `/signups` — `signups.service.submitSignup` | 5 / hour |

`POST /signups` body: `{ companyName, subdomain, contactName, email, phone, planKey, billingCycle, address?, trn?,
message?, website }` (unknown fields 400). It is stored as a `SignupRequest` like the server-to-server route's
(`requestId: web-<uuid>`; `company { name, desiredKey: subdomain }`, `admin { name: contactName, email }`,
`contact.phone`, `billingContact { name: companyName, email, phone, address, trn }`, `message`), so it shows in
both review lists and is approved by the same code. Answer `201 { id, status: 'pending' }`.

- **Honeypot**: `website` is a field people never see. Filled → the same `201` with a made-up id; nothing is
  validated, stored, audited or emailed.
- **Validation** (400): required text, lengths, email, the plan active + public + offering the cycle.
- **One open sign-up per email**: a pending / approving request with the same (normalised) email → `409
  SIGNUP_PENDING`. Allowed again once that one is approved or rejected.
- **Subdomain**: must be available (`409 KEY_UNAVAILABLE` with `reason`).
- **`WEBSITE_API_KEY`**: when set, the header `x-website-key` must match (both SHA-256 hashed, then
  `crypto.timingSafeEqual`), else `401 WEBSITE_KEY_INVALID`. Checked after the rate limit. A key a browser sends is
  public, so it only stops bots that never load the page; it is a real secret only when a server makes the call.
- `notifyEmail` gets the notice (with the message) when set; a failed send is logged, the sign-up is kept.
- **Never auto-provisioned**: a sign-up is only a pending request until staff approve it.
- **CORS**: unchanged (`config/appDomain.isAllowedOrigin`): the website's origin must be `https://<APP_DOMAIN>`, a
  subdomain of it (e.g. `https://www.<APP_DOMAIN>`), or listed in `CLIENT_URL`. `x-website-key` is a custom header,
  so browsers send a preflight, which `cors()` answers.

Console (`billing/signups.service.js`, routes in `billing.routes.js`):

- `GET /billing/signups?status=` (`platform.signups.review`: the sign-ups' contact details are for reviewers, as on
  `/signup-requests`).
- `POST /billing/signups/:id/approve` (`platform.signups.review`, `platform.tenants.create` **and**
  `platform.billing.manage_subscriptions`, as on `/signup-requests/:id/approve`) with overrides
  `{ key, companyName, adminName, adminEmail, planKey, billingCycle, trialDays, discountPercent, enabledModules,
  roleTemplateKeys }` (any other field 400). The rest comes from the last attempt's form, else from the sign-up and
  the chosen plan: modules = the plan's `modules`, or every optional module (`MODULES` − `CORE_MODULES`) when it has
  none; roles = every role template that isn't retired; `maxUsers` and trial days = the plan's; billing contact =
  the sign-up's; the sign-up's message goes to the subscription's notes. Then the resumable approval of §4.6:
  `provisionTenant`, `tenantKey` saved straight away, subscribe. Retrying skips provisioning when `tenantKey` is set
  and the company exists, and subscribing when the company has a live subscription; a failure keeps the request
  `pending` with `approvalError { step, message }`.
- `POST /billing/signups/:id/reject { reason }` (`platform.signups.review`).

## 5. Data model (platform DB only, via `platform/models/index.js`)

Collection names are pinned. Never registered with `mongoose.model()` and never in the tenant registry. Shared
pieces (billing contact, actor, money validator, status lists) are in `models/billingShared.js`.

### 5.1 `SubscriptionPlan` → `subscription_plans`

`key` (unique, `/^[a-z][a-z0-9_-]{1,40}$/`), `name`, `description`, `features[]`, `currency` (AED),
`prices.monthly / .quarterly / .yearly` (amount or `null`; at least one), `perDriver.price` (per month, default 0),
`perDriver.included` (default 0), `limits.maxUsers` (null = unlimited), `modules[]` (validated against `MODULES`),
`trialDays` (0–365), `isPublic` (false), `isActive` (true; inactive = no new subscriptions), `sortOrder`, timestamps.

### 5.2 `TenantSubscription` → `tenant_subscriptions`

| Field | Notes |
|---|---|
| `tenantKey` | unique |
| `planKey`, `planName`, `billingCycle`, `pricing { currency, basePrice, perDriverPrice, includedDrivers }` | snapshot |
| `discountPercent` | 0–100 |
| `status` | `trialing` / `active` / `past_due` / `cancelled`; index `{ status, nextBillingAt }` |
| `startedAt`, `trialEndsAt`, `anchorDay` (1–31) | |
| `currentPeriodStart`, `currentPeriodEnd` | UTC midnights, `[start, end)` |
| `nextBillingAt` | §3.3 |
| `cancelAtPeriodEnd`, `cancelledAt`, `cancelReason` | |
| `pendingChange` | `{ planKey, billingCycle, requestedAt }` or `null` |
| `billingContact` | `{ name, email, phone, address, trn }` — the tax invoice's buyer |
| `suspendedForNonPayment` | billing suspended the company (§4.5) |
| `notes` | |
| `lock` | `{ token, until }` or `null` (§3.6) — *step 2* |
| `rebillInvoiceId` | invoice being replaced by a plan change "now" — *step 2* |

### 5.3 `SubscriptionInvoice` → `subscription_invoices`

| Field | Notes |
|---|---|
| `invoiceNo` | unique, `LF-2026-00001` |
| `tenantKey`, `subscriptionId` | |
| `periodKey` | partial unique (`$type: 'string'`); `$unset` on void |
| `period { start, end, label }`, `plan { key, name, billingCycle }`, `currency` | |
| `reason`, `supersedes` | `start` / `renewal` / `trial_end` / `plan_change`; replaced invoice — *step 2* |
| `seller` | snapshot of settings: name, address, TRN, email, phone, bank details |
| `billTo` | `{ companyName, name, email, phone, address, trn }` |
| `footer` | snapshot of settings' `invoiceFooter` — *step 2* |
| `lines[]` | `{ description, quantity, unitPrice, amount }` |
| `activeDrivers`, `subtotal`, `discountPercent`, `discountAmount`, `vatRate`, `vatAmount`, `total`, `amountPaid` | |
| `status` | `open` / `paid` / `void` |
| `issueDate`, `dueDate`, `paidAt` | |
| `payments[]` | `{ _id, amount, method, reference, note, receivedAt, recordedBy, recordedAt }` + *step 2*: `reversedAt, reversedBy, reverseReason` |
| `voidedAt`, `voidedBy`, `voidReason` | |
| `emailedAt`, `emailError` | |

Indexes: `{ tenantKey, issueDate: -1 }`, `{ subscriptionId, 'period.start' }`, `{ status, dueDate }`.

### 5.4 `SignupRequest` → `signup_requests`

`requestId` (unique), `status` (`pending` / `approving` / `approved` / `rejected`), `company { name, desiredKey }`,
`admin { name, email }`, `contact { phone }`, `planKey`, `billingCycle`, `billingContact`, `message` (step 7; the
form's free text), `source { ip, userAgent }`,
`approval { startedAt, firstStartedAt, form }`, `approvalError { step, message, at }`, `provisionedAt`, `tenantKey`,
`subscriptionId`, `decidedBy`, `decidedAt`, `rejectReason`, timestamps. Index `{ status, createdAt: -1 }`.

### 5.5 `BillingSettings` → `platform_billing_settings`

One document, `key: 'default'` (unique; it keeps an ObjectId `_id` so audit entries can target it). `seller
{ name, address, trn, email, phone }`, `bank { accountName, bankName, accountNo, iban, swift }`, `invoicePrefix`
(`LF`), `currency` (`AED`), `vatRate` (5), `paymentTermsDays` (7), `graceDays` (14), `autoSuspend` (false),
`emailInvoices` (true), `notifyEmail`, `invoiceFooter`. Read with `DEFAULT_BILLING_SETTINGS` merged in when the
document doesn't exist yet.

### 5.6 `PlatformCounter` → `platform_counters`

`{ _id: 'invoice:<PREFIX>:<YYYY>', seq }`; `findOneAndUpdate({ _id }, { $inc: { seq: 1 } }, { upsert: true, new: true })`.

### 5.7 Audit

`PlatformAuditLog.TARGET_TYPES` gains `SubscriptionPlan`, `Subscription`, `SubscriptionInvoice`, `SignupRequest`,
`BillingSettings` (payments are entries on their invoice). Every billing entry sets `tenantKey` when it concerns a
company, so a company's history includes its billing. Actions: `plan.create|update|activate|deactivate`,
`subscription.start|update|changePlan|schedulePlanChange|clearPendingChange|dropPendingChange|cancel|scheduleCancel|undoCancel|renew|trialEnded|ended|status`
(`renew`, `trialEnded` and `ended` — a scheduled cancellation taking effect — are the job's),
`invoice.issue|void|email` (`email`: sent again by staff, with the address and outcome), `payment.record|reverse`, `billingSettings.update`, `signup.approve|reject`,
`tenant.suspend|reactivate` (by billing, actor `system:billing`).

## 6. Permissions (platform only, group *Billing*)

| Key | Allows |
|---|---|
| `platform.billing.view` | See plans, subscriptions, invoices, payments; download invoice PDFs |
| `platform.billing.manage_plans` | Create, edit, activate / deactivate plans |
| `platform.billing.manage_subscriptions` | Start, change, cancel / undo subscriptions; void invoices; resend invoice emails |
| `platform.billing.record_payments` | Record and reverse payments |
| `platform.billing.settings` | Seller details, VAT, terms, numbering prefix, emails, auto-suspend |
| `platform.signups.review` | See website sign-up requests; approve (also needs `platform.tenants.create` and `platform.billing.manage_subscriptions`) / reject |

Platform Owner gets them all automatically. Client Support's defaults hold no billing key; an Owner can add
`platform.billing.view` to it in the console. The editable **Finance** role (`platform_finance`, added with the
platform dashboard) starts with `platform.billing.view` and `platform.billing.record_payments`.

MRR is computed in one place, `billing/billingMrr.js`, used by `billingSummary` and by the dashboard's
Revenue & billing section (`billing/billingDashboard.service.js`, `GET /api/platform/dashboard/finance`).

## 7. API (step 3)

### 7.1 Platform console (`/api/platform`, platform token)

| Method | Endpoint | Permission |
|---|---|---|
| GET | `/billing/summary` (§4.7) | `billing.view` |
| POST | `/billing/run` — run the billing job now (§4.3; `{ summary }`, `409 BILLING_JOB_RUNNING` while one runs on that server) | `billing.manage_subscriptions` |
| GET | `/billing/plans` (each with `subscriberCount`: trialing, active or past-due companies on it) | `billing.view` |
| POST, PATCH | `/billing/plans`, `/billing/plans/:key` | `billing.manage_plans` |
| POST | `/billing/plans/:key/activate`, `/deactivate` | `billing.manage_plans` |
| GET | `/billing/subscriptions?status=&search=` (each with `tenant { key, name, status }`) | `billing.view` |
| GET | `/billing/subscriptions/:tenantKey` (with `tenant`, `invoices`, `balance`) | `billing.view` |
| POST | `/billing/subscriptions` `{ tenantKey, planKey, billingCycle, trialDays?, discountPercent?, billingContact?, notes?, applyPlanAccess? }` | `billing.manage_subscriptions` (`applyPlanAccess: true` also `platform.tenants.manage_modules` + `platform.tenants.edit`) |
| PATCH | `/billing/subscriptions/:tenantKey` `{ billingContact?, discountPercent?, notes? }` | `billing.manage_subscriptions` |
| POST | `/billing/subscriptions/:tenantKey/change-plan` `{ planKey, billingCycle, when: 'renewal'\|'now' }` | `billing.manage_subscriptions` |
| DELETE | `/billing/subscriptions/:tenantKey/pending-change` | `billing.manage_subscriptions` |
| POST | `/billing/subscriptions/:tenantKey/cancel` `{ when: 'period_end'\|'now', reason?, voidCurrentInvoice? }` | `billing.manage_subscriptions` |
| POST | `/billing/subscriptions/:tenantKey/undo-cancel` | `billing.manage_subscriptions` |
| POST | `/billing/subscriptions/:tenantKey/issue-invoice` (§4.7; `{ invoice, created }`, 201 when issued) | `billing.manage_subscriptions` |
| GET | `/billing/invoices?tenantKey=&status=&overdue=&search=&from=&to=&page=` (§4.7; 50 a page: `{ invoices, page, pageSize, total }`) | `billing.view` |
| GET | `/billing/invoices/:id`, `/billing/invoices/:id/pdf` | `billing.view` |
| POST | `/billing/invoices/:id/void` `{ reason }` | `billing.manage_subscriptions` |
| POST | `/billing/invoices/:id/email` | `billing.manage_subscriptions` |
| POST | `/billing/invoices/:id/payments` `{ amount, method, reference?, receivedAt, note? }` | `billing.record_payments` |
| POST | `/billing/invoices/:id/payments/:paymentId/reverse` `{ reason }` | `billing.record_payments` |
| GET, PATCH | `/billing/settings` | `billing.view` / `billing.settings` |
| GET | `/signup-requests?status=`, `/signup-requests/:id` | `signups.review` |
| POST | `/signup-requests/:id/approve` `{ ...form }`, `/signup-requests/:id/reject` `{ reason }` | `signups.review` (+ §6) |
| GET | `/billing/signups?status=` (§4.8) | `signups.review` |
| POST | `/billing/signups/:id/approve` `{ ...overrides }` (§4.8) | `signups.review` + `tenants.create` + `billing.manage_subscriptions` |
| POST | `/billing/signups/:id/reject` `{ reason }` | `signups.review` |

Errors use the existing `{ success: false, message, code }` shape via `PlatformRequestError`
(`409 SUBSCRIPTION_EXISTS`, `409 TENANT_NOT_ACTIVE`, `409 PLAN_INACTIVE`, `409 PLAN_CYCLE_NOT_OFFERED`,
`409 INVOICE_HAS_PAYMENT`, `409 INVOICE_NOT_OPEN`, `409 OVERPAYMENT`, `409 CHANGE_AT_RENEWAL`,
`409 SUBSCRIPTION_BUSY`, `409 BILLING_NOT_CONFIGURED`, `409 SIGNUP_DECIDED`, `409 SIGNUP_APPROVAL_IN_PROGRESS`,
`409 SIGNUP_KEY_FIXED`, `409 SIGNUP_PROVISIONED`, `409 SUBSCRIPTION_TRIALING`, `409 PERIOD_ENDED`, …). A subscription in a response never shows the job's `lock`.

### 7.2 Website (`/api/platform/public`, `X-Signup-Key`) — see §4.6

Mounted in `platform.routes.js` **before** `router.use(protectPlatform)`.

### 7.2b Website, from the browser (`/api/public`) — see §4.8

Mounted in `app.js` above `resolveTenant`, with its own 404 and error handler.

### 7.3 Company app (`/api/subscription`, tenant token, `settings.manage`)

Mounted in `app.js` after `resolveTenant`. Reads the platform database for `req.tenant.key` only; never writes.

| Method | Endpoint | Returns |
|---|---|---|
| GET | `/api/subscription` | `data: { subscription: null }` for a company without one; else `data: { subscription, invoices, bank }`: plan, cycle, pricing, discount, status, dates (current period, trial end, `nextInvoiceDate` — trial end or period end; `null` once cancelled or set to end), pending change / cancellation, billing contact; each invoice's number, period, total, paid, balance, status, overdue, dates — voided invoices left out (no payments, notes or internals); `bank` is the seller's `{ accountName, bankName, accountNo, iban, swift }` from billing settings |
| GET | `/api/subscription/invoices/:id/pdf` | the PDF, only if the invoice belongs to `req.tenantKey` and isn't void (else 404) |

## 8. Adding a payment gateway later

The seams: `recordPayment` is the one way money reaches an invoice; a gateway webhook would verify its signature
and call it with `method: 'card'` and the gateway's id in `reference`. For webhook idempotency a
`payments.providerPaymentId` field with a unique index can be added without touching existing documents. A later
`billing/gateways/<name>.js` would implement `createCheckout(invoice)` and `handleWebhook(req)`.

## 9. Invoice PDF and email

`pdfkit` (already a dependency), rendered on demand from the invoice's own snapshot with a fixed creation date, so
a re-download is byte-identical. A4, title **TAX INVOICE**, seller block with TRN, bill-to block with TRN (if any),
invoice number, issue and due dates, billing period, lines (description, qty, unit price, amount), subtotal,
discount, `VAT 5%`, total in the invoice currency and in words (`utils/numberToWords.amountToWords`), bank details,
payment terms, `invoiceFooter`. A `PAID` or `VOID` stamp when applicable. New file; `utils/pdfGenerator.js` is
not touched.

The invoice email goes through `utils/email.js#sendMail` (Resend, or `EMAIL_DEV_LOG`), with the PDF attached, to
`billTo.email`, else the company's contact email, else its admin email.

## 10. Configuration

| Variable | Meaning | Default |
|---|---|---|
| `SIGNUP_API_KEY` | Shared secret for the website's server-to-server calls; unset = public sign-up routes 404 | (unset) |
| `WEBSITE_API_KEY` | When set, `POST /api/public/signups` needs it in `x-website-key` (§4.8) | (unset) |
| `BILLING_JOB_DISABLED` | `true` stops the billing job on this server (start-up, hourly and `POST /billing/run`) | false |

Everything else (seller details, VAT, terms, prefix, emails, auto-suspend) is a billing setting edited in the
console and audited. After deploying, run `npm run platform:seed` once so the new collections' indexes — above all
the partial unique `periodKey` index — are created by `syncIndexes()`.

## 11. Steps

Each step ends green (`cd server && npm test`) and is committed separately.

### Step 1 — Maths, models, permissions ✅

| File | Change |
|---|---|
| `server/src/platform/billing/billingMath.js` | **new.** §3.2. |
| `server/src/platform/models/{SubscriptionPlan,TenantSubscription,SubscriptionInvoice,SignupRequest,BillingSettings,PlatformCounter,billingShared}.js` | **new.** §5. |
| `server/src/platform/models/index.js` | The six models in `PLATFORM_MODELS`. |
| `server/src/platform/models/PlatformAuditLog.js` | `TARGET_TYPES` (§5.7). |
| `server/src/config/platformPermissions.js` | The six keys (§6). Support role unchanged. |
| `server/test/billingMath.test.js`, `billingModels.test.js` | **new.** |

### Step 2 — Billing engine (services, job, PDF, email; no routes) ✅

All new code in `server/src/platform/billing/`.

| File | Change |
|---|---|
| `schemaCheck.js` | **new.** Validates and casts input with the real schemas on a never-opened connection, so services and their fake-DB tests share one set of rules. |
| `billingSettings.service.js` | **new.** `getBillingSettings()` (defaults merged), `updateBillingSettings()` (validated, audited), `assertCanIssue()`, `nextInvoiceNumber(prefix, year)` (§5.6; `billingInvoices.allocateInvoiceNo` is the same function). |
| `billingPlans.service.js` | **new.** `listPlans` (+ `subscriberCount`), `getPlan`, `createPlan`, `updatePlan`, `setPlanActive`, `listPublicPlans`, `findSubscribablePlan(key, cycle)` (active and offering the cycle; `billingSubscriptions.usablePlan` is the same function). |
| `billingInvoices.service.js` | **new.** `countActiveDrivers`, `allocateInvoiceNo`, `issueInvoice`, `voidInvoice`, `emailInvoice`, `invoicePdf`, `currentPeriodInvoice`. |
| `billingPayments.service.js` | **new.** `recordPayment`, `reversePayment`. |
| `billingDunning.js` | **new.** `refreshStanding(subscription, now)` (§4.5), `isOverdue`, `isPastGrace`, `BILLING_ACTOR` (`system:billing`). |
| `billingSubscriptions.service.js` | **new.** Lock helpers, `startSubscription`, `updateSubscription`, `changePlan`, `clearPendingChange`, `cancelSubscription`, `undoCancel`, `syncSubscription` (the job's per-subscription step). |
| `billingInvoicePdf.js` | **new.** §9. |
| `billingEmails.js` | **new.** Invoice email (PDF attached), auto-suspend notice to `notifyEmail`. |
| `billingJob.js` | **new.** `runBillingCycle(now)` (§4.3). |
| `models/TenantSubscription.js` | `lock`, `rebillInvoiceId`. |
| `models/SubscriptionInvoice.js` | `reason`, `supersedes`, `footer`; payment `reversedAt`, `reversedBy`, `reverseReason`. |
| `billingMath.js` | `formatDay`, `formatAmount`. |
| `server/src/utils/email.js` | `sendMail` passes optional `attachments` to Resend (dev-log prints their names). |
| `server/src/platform/services/tenantAdmin.service.js` | `setTenantStatus` clears `suspendedForNonPayment`. Nothing else. |
| `server/test/helpers/fakeDb.js` | Backwards-compatible: `$unset`, `$push`, `$exists`, `$and`, `findOneAndUpdate` upsert, partial unique fields, unique checks on update. |
| `server/test/helpers/billingFixture.js` | **new.** Fake platform models, company databases holding drivers, stubbed mailer, helpers. |
| `server/test/billingSubscriptions.test.js` | **new.** Settings and plans; start with / without trial; refusals; change at renewal / now (void + reissue, same period, supersedes); refused with a payment; cancel / undo / immediate (+ void). |
| `server/test/billingCycle.test.js` | **new.** Issued on day one; trial end → first invoice; month-end renewals; two concurrent runs → one invoice, one number; suspended company skipped, then not backfilled; pending change and scheduled cancel at renewal; crash recovery; no subscriptions → no company DB opened; disabled flag. |
| `server/test/billingPayments.test.js` | **new.** Partial / full / overpay; reversal reopens; void refused with payment; numbering per year; past_due ↔ active; auto-suspend off by default; on → suspends after grace; reactivates only when billing suspended; staff status change clears the flag. |
| `server/test/billingInvoicePdf.test.js` | **new.** The PDF's text (seller, buyer, lines, totals, words, bank), deterministic, stamps; email attaches it; failure recorded, resend. |

### Step 3 — Sign-ups, routes and wiring ✅

| File | Change |
|---|---|
| `server/src/platform/billing/signupRequests.service.js` | **new.** `createFromWebsite`, `keyAvailability`, `listRequests`, `getRequest` (+ pre-filled form), `rejectRequest`, `approveRequest` (§4.6). |
| `server/src/platform/billing/billingSubscriptions.service.js` | Reads: `listSubscriptions`, `getSubscriptionDetail`, `companySubscription` (§7.3); exports `usablePlan`. |
| `server/src/platform/billing/billingInvoices.service.js` | Reads: `listInvoices`, `getInvoice`, `companyInvoicePdf`; a malformed id is 404. |
| `server/src/platform/billing/billingEmails.js` | `sendSignupNotice` to `notifyEmail`. |
| `server/src/platform/models/SignupRequest.js` | `approval.firstStartedAt`. |
| `server/src/platform/routes/billing.routes.js`, `signupRequests.routes.js`, `public.routes.js` | **new.** §7.1, §7.2. |
| `server/src/platform/middleware/rateLimits.js` | `publicSignupLimiter`. |
| `server/src/platform/platform.routes.js` | Mount `/public` before `protectPlatform`; `/billing` and `/signup-requests` after. |
| `server/src/modules/shared/billing.routes.js`, `server/src/app.js` | **new** company routes (§7.3) and their mount. |
| `server/server.js` | `cron.schedule('15 * * * *', () => runBillingCycle(), { timezone: 'Etc/UTC' })`. |
| `server/.env.example` | `SIGNUP_API_KEY`, `BILLING_JOB_DISABLED`. |
| `server/test/billingAccess.test.js` | **new.** Every console route: 401; 403 for Support; 403 for a role missing any one of its permissions; allowed with exactly them. Errors keep status and code; invoice and subscription filters. Public: 404 without `SIGNUP_API_KEY`, 401 for a missing / wrong key or a staff token, 200 / 201 with it. Company: needs `settings.manage` and its own company's token, `{ subscription: null }` without one, no payment internals or notes, never another company's invoice PDF. |
| `server/test/signupRequests.test.js` | **new.** Stored and notified; idempotent on `requestId`; validation; key availability; pre-filled form; reject; approve (with / without trial); bad form changes nothing; resumes after a provisioning, subscription or finish failure without repeating work; a crash after provisioning adopts its own company, never a stranger's; concurrent approvals. |

### Step 4 — Console and company UI ✅

| File | Change |
|---|---|
| `server/src/platform/routes/billing.routes.js` | `GET /billing/plans` also returns `modules` and `coreModules`, for the plan form's module list. |
| `client/src/platform/api/platformApi.js` | Billing and sign-up calls (§7.1); the invoice PDF as a blob. |
| `client/src/platform/components/nav.js` | Sign-ups (`platform.signups.review`), Subscriptions, Invoices, Plans (`platform.billing.view`), Billing settings (`platform.billing.settings`). |
| `client/src/platform/components/billingFormat.js`, `billingBadges.jsx` | **new.** Money, UTC days, a period's last day (`end − 1 day`, as invoices print it), PDF open / download; status badges (an open invoice past due shows *Overdue*). |
| `client/src/platform/components/InvoiceModal.jsx` | **new.** Lines, totals, payments; record (pre-filled with the balance) / reverse a payment, void (nothing paid), email again, PDF. |
| `client/src/platform/components/SubscriptionCard.jsx` | **new.** On the company page: start (trial, discount, billing contact), change plan (renewal / now), don't switch, cancel (period end / now, void the current invoice) / undo, edit; its invoices. |
| `client/src/platform/pages/BillingPlans.jsx`, `BillingSubscriptions.jsx`, `BillingInvoices.jsx`, `BillingSettings.jsx`, `SignupRequests.jsx` | **new.** Plans (create / edit, activate / deactivate); subscriptions (search, status); invoices (filters in the URL, paging); settings (only changed fields sent; auto-suspend shown OFF by default); sign-ups (queue by status, the pre-filled approve form, reject with a reason). |
| `client/src/platform/PlatformApp.jsx`, `pages/CompanyDetail.jsx` | Routes; the Subscription card (with `platform.billing.view`, not while provisioning). |
| `client/src/api/billingApi.js`, `client/src/components/settings/SubscriptionPanel.jsx`, `client/src/pages/Settings/Settings.jsx` | **new** read-only company panel under Settings (`settings.manage`): plan, price, period, balance, notices, invoices as PDFs. Renders nothing when `subscription` is `null`. |
| `README.md` | Billing section, permission rows, API tables, env vars, `platform:seed` note. |

### Step 5 — Billing operations ✅

| File | Change |
|---|---|
| `server/src/platform/billing/billingInvoices.service.js` | Drivers counted only for per-driver pricing, via `module.exports`; `issueInvoice` takes `actor` / `req`; `listInvoices` `status: overdue \| unpaid`, `search`, `from` / `to` (§4.7). |
| `server/src/platform/billing/billingSubscriptions.service.js` | `startSubscription({ applyPlanAccess })`, `issueCurrentInvoice`, `billingSummary` (§4.7). |
| `server/src/platform/billing/billingInvoicePdf.js` | No "Active drivers" line when they weren't counted. |
| `server/src/platform/routes/billing.routes.js` | Real `/summary`; `POST /subscriptions/:tenantKey/issue-invoice`; `applyPlanAccess` with its extra permissions; the new invoice filters. |
| `server/test/billingOperations.test.js`, `helpers/pdfText.js` | **new.** Stubbed / skipped driver count; plan access (applied, off, refused writes nothing); manual issue (existing, after void, after a failed start, refusals); summary; invoice filters. `billingAccess.test.js` covers the new routes and permissions. |
| `README.md` | API rows. |

### Step 6 — The scheduled billing job ✅

| File | Change |
|---|---|
| `server/src/platform/billing/billingJob.js` | Renamed from `billingJobs.js`. `runBillingCycle({ now })` (a bare `Date` still works): one run at a time per process (`alreadyRunning`), `isBillingCycleRunning()`, summary gains `trialsEnded`, `startedAt`, `finishedAt`; standing check with `allowSuspend: true` (§4.3). |
| `server/src/platform/billing/billingSubscriptions.service.js` | `syncSubscription` renews invoice first, then advances with a conditional update on `{ _id, status, nextBillingAt }`; keeps the period of an invoice a crashed run left; finishes an interrupted plan change before renewing; audits `subscription.renew` / `trialEnded` / `ended`; returns the invoices it created. |
| `server/src/platform/billing/billingDunning.js` | `refreshDunning` → `refreshStanding(sub, { now, settings, allowSuspend })`; suspends and reactivates through `tenantAdmin.setTenantStatus` (actor `system:billing`, reason listing the invoices) (§4.5). |
| `server/src/platform/routes/billing.routes.js` | `POST /billing/run`. |
| `server/server.js` | One run at start-up before the hourly schedule. |
| `server/test/billingJob.test.js` | **new.** Month-end renewal; invoice first (nothing moves when issuing fails); a crash after issuing, retried the next day; trial end; cancel at period end; pending change at current prices; two runs → one invoice; one run per process; never throws; suspended company skipped; auto-suspend through `setTenantStatus` after the grace days and reactivation on payment; payments never suspend; a company suspended by hand is never touched. `billingCycle.test.js` and `billingAccess.test.js` updated (`POST /billing/run`, `409 BILLING_JOB_RUNNING`). |
| `README.md` | Job timing, auto-suspend, API row. |

### Step 7 — Public website API and sign-up approval from Billing ✅

| File | Change |
|---|---|
| `server/src/platform/public.routes.js` | **new.** `/api/public`: plans, subdomain check, sign-up form; rate limits; optional `x-website-key`; own 404 and error handler (§4.8). |
| `server/src/app.js` | Mount `/api/public` above `resolveTenant`. |
| `server/src/platform/middleware/rateLimits.js` | `createPublicApiLimiters()`: 60 / min, 30 / min, 5 / hour per IP, fresh counters per router. |
| `server/src/platform/billing/signups.service.js` | **new.** `submitSignup` (honeypot, validation, one open sign-up per email), `listSignups`, `approveSignup` (overrides over the sign-up's and plan's defaults), `rejectSignup`. |
| `server/src/platform/billing/signupRequests.service.js` | `checkPlanOffered` and `storeRequest` shared by both website routes; provisioning skipped on retry when `tenantKey` is set and the company exists. |
| `server/src/platform/routes/billing.routes.js` | `GET /signups`, `POST /signups/:id/approve`, `POST /signups/:id/reject`. |
| `server/src/platform/models/SignupRequest.js`, `billing/billingEmails.js` | `message`; shown in the staff notice. |
| `server/.env.example`, `README.md` | `WEBSITE_API_KEY`, the CORS note, API rows. |
| `server/test/publicSignups.test.js` | **new.** Plans; key check; stored + notified; validation; honeypot; duplicate email; rate limits; API key; own 404 / 500; approve defaults and overrides (provisionTenant stubbed); refusals change nothing; retry after a provisioning / subscription failure, live subscription reused, company gone → provisioned again. `billingAccess.test.js` covers the routes' permissions. |

### Step 8 — What a company admin sees ✅

| File | Change |
|---|---|
| `server/src/modules/shared/subscription.routes.js`, `server/src/app.js` | **new** `/api/subscription` (§7.3), mounted after `resolveTenant`; replaces the step 3 `/api/billing` company router (`billing.routes.js`, removed). |
| `server/src/platform/billing/billingSubscriptions.service.js` | `companySubscription`: no void invoices, `nextInvoiceDate`, the seller's `bank` details. |
| `server/src/platform/billing/billingInvoices.service.js` | `companyInvoicePdf`: a void invoice is 404; ownership checked before rendering. |
| `client/src/api/subscriptionApi.js` | **new**, replaces `billingApi.js`. |
| `client/src/pages/Settings/Settings.jsx` | Two tabs (`?tab=subscription` in the URL): *Company* (the `CompanyPanel`, unchanged) and *Subscription & billing*. |
| `client/src/components/settings/SubscriptionPanel.jsx` | Plan card (status badge, price, period or trial end, next invoice date, balance due), trial / overdue / cancellation / plan-change notices, invoice table with PDF download (`utils/downloadBlob.js`), bank details. *No subscription yet* when there is none. Billing dates formatted with `timeZone: 'UTC'`. |
| `server/test/billingAccess.test.js` | Company routes moved to `/api/subscription`; next invoice date, bank details, void invoices hidden and not downloadable, reads change nothing. |
| `README.md` | API table. |

### Console UI for billing operations and sign-ups ✅

The console catches up with steps 5–7. Client only; no server change.

| File | Change |
|---|---|
| `client/src/platform/api/platformApi.js` | `getBillingSummary`, `runBillingJob`, `issueCurrentInvoice`, `listBillingSignups`, `approveBillingSignup`, `rejectBillingSignup` (every `/billing` route now has a function). |
| `client/src/platform/components/nav.js`, `PlatformApp.jsx` | Plans, Subscriptions, Invoices and Billing settings show with `platform.billing.view` (settings stay read-only without `platform.billing.settings`); Sign-ups with `platform.signups.review` (step 9); the routes show a plain message without it. |
| `client/src/platform/components/billingFormat.js` | `downloadInvoicePdf` (blob → `<invoiceNo>.pdf`), `formatByCurrency`. |
| `client/src/platform/pages/BillingPlans.jsx` | Columns: prices per cycle, per-driver price, drivers included, users, trial, public, active, subscribers. Modules from `/meta` when readable, else from the plans response. |
| `client/src/platform/pages/BillingSubscriptions.jsx` | Summary tiles from `/billing/summary` (active, trialing, past due — click to filter — MRR, outstanding, overdue); *Run billing now* (`manage_subscriptions`). |
| `client/src/platform/pages/BillingInvoices.jsx` | Filters in the URL: status (incl. overdue and unpaid), search, issued from / to, company. |
| `client/src/platform/components/InvoiceModal.jsx` | View / Download PDF, Email; void and reverse ask for a reason in the modal (void only while open with nothing paid). |
| `client/src/platform/pages/SignupRequests.jsx` | On `/billing/signups`: Pending (incl. approving) / Approved / Rejected tabs with counts; Approve modal pre-filled from the server's form (subdomain — fixed once provisioned — company, admin, plan, cycle, trial, discount, modules, roles) sent as §4.8 overrides; Reject modal with a reason. |
| `client/src/platform/pages/BillingSettings.jsx` | A red warning while auto-suspend is on: it suspends companies. |
| `client/src/platform/components/SubscriptionCard.jsx` | *Put on plan* shows the start date (always today, UTC) and, for users with `tenants.manage_modules` + `tenants.edit`, *Apply the plan's modules and user limit* (`applyPlanAccess`); *Issue current invoice*; *Resume* for a scheduled cancellation; invoice list with a link to the filtered Invoices page. |

### Step 9 — Final review ✅

| File | Change |
|---|---|
| `README.md` | *Subscription billing* section (plans, billing in advance, per-driver charges, trials, plan changes, invoices, payments, the job, overdue, auto-suspend, sign-ups, audit), permission rows, `/api/platform/billing/*` and `/api/public` tables with request / response examples, env vars. |
| `server/src/platform/billing/billingSubscriptions.service.js` | Scheduling / clearing a plan change and scheduling / undoing a cancel take the lock; the job ends a subscription only while `cancelAtPeriodEnd` is still set; plan change "now" refused once the period is over; cancel "now" voids before cancelling. |
| `server/src/platform/billing/billingInvoices.service.js`, `routes/billing.routes.js` | `invoice.email` audit with the staff actor; `GET /billing/signups` needs `signups.review`; `POST /billing/signups/:id/approve` also needs `billing.manage_subscriptions`. |
| `server/src/platform/services/tenantAdmin.service.js` | Clearing `suspendedForNonPayment` can't fail a staff status change or skip its audit entry (logged instead). |
| `client/src/platform/components/billingFormat.js` | `todayIso()` is the user's local date (it was the UTC date: the payment form defaulted to, and capped at, yesterday before 04:00 in Dubai). |
| `server/test/billingRaces.test.js` | **new.** The above. `billingAccess.test.js` updated for the two permission changes. |
| `client/src/platform/components/nav.js`, `PlatformApp.jsx`, `pages/SignupRequests.jsx` | Sign-ups page and menu entry need `platform.signups.review` (the page also loads `/signup-requests/:id`); *Approve* also needs `platform.billing.manage_subscriptions`. |

### Explicitly not touched

`config/permissions.js`, `config/defaultRoles.js`, role sync, `models/Tenant.js`, `middleware/tenant.js`,
`config/tenants.js`, `tenantJobs.js` (billing has its own job file), `tenantProvisioning.service.js` (called as is),
`utils/pdfGenerator.js`, every company module.

## 12. Verification before merge

- `cd server && npm test` — the existing suite passes unchanged (only `fakeDb.js` gains features), plus the billing
  tests.
- `cd client && npx vite build` and eslint on the changed client files.
- A manual run against a local MongoDB: create a plan, start a subscription on an existing company (first invoice
  + PDF + email in `EMAIL_DEV_LOG` mode), record a payment, run `runBillingCycle` with a faked clock across a
  renewal, approve a sign-up posted with `curl` and `X-Signup-Key`; confirm a company **without** a subscription
  behaves exactly as before (its *Subscription & billing* tab says *No subscription yet*; no job activity, no DB
  opened).
