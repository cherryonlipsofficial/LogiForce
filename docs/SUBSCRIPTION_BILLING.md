# Subscription billing — design and implementation plan

Status: **design, not implemented**. Branch: `claude/subscription-billing`.

LogiForce sells itself to companies (tenants) on subscription plans. Clients will pick a plan on the future
website (Logiforce.com); platform staff approve them in the platform console, and the platform invoices each
company according to its subscription.

## 0. The one hard rule: nothing existing changes

A company with no subscription behaves exactly as today. Concretely:

- No existing collection, field, status or route changes meaning. Billing adds **new** platform collections,
  **new** routes and **new** platform permissions only.
- The only existing-code touches are additive: a list entry, a mount, a cron line, one nullable field on
  `Tenant` (§5.8), and one extra `$set` in the staff status change (§5.8).
- The billing job only ever looks at `billing_subscriptions`. With no subscriptions it does one empty query
  and stops. It never opens a company database unless that company has a subscription **and** is `active`.
- Auto-suspend is **off** by default. Even when on, it only touches companies that have a subscription.
- Company users see nothing new unless their company has a subscription (then a read-only *Subscription*
  section appears in Settings, for users who already hold `settings.manage`).
- No company permission is added, so `config/permissions.js`, role templates and role sync are untouched.
- The Client Support role keeps exactly its current permissions. The locked Platform Owner role gets the new
  keys automatically, because its list is `PLATFORM_PERMISSION_KEYS`.

## 1. Decisions (given)

| Topic | Decision |
|---|---|
| Pricing | Fixed price per billing cycle (`monthly` / `quarterly` / `yearly`; a cycle may be absent from a plan) **plus** an optional price per active driver per month above `includedDrivers`. |
| Driver count | `Driver.countDocuments({ status: 'active' })` in the company's own DB **at the moment the invoice is issued**. |
| Payments | Recorded manually by staff: `bank_transfer`, `cheque`, `cash`, `card`, `other`. No gateway yet; structured so one plugs in later (§8). |
| Website sign-ups | The website posts a sign-up request. Staff approve (provision with the existing provisioning code, start the subscription, issue the first invoice) or reject. |
| Currency / tax | AED by default; UAE VAT 5% (configurable); tax-invoice PDF. |
| Billing timing | In advance: a period's invoice is issued on its first day. A trial issues no invoice; the first invoice comes when the trial ends. |
| Dates | Whole UTC days. A period is `[start, end)` with an anchor day: started 31 Jan → renews 28 Feb → 31 Mar. |
| No backfill | If a whole period has gone by (company suspended, job didn't run), the next period starts **today** (and the anchor day becomes today's day). |
| Price snapshot | The subscription stores a copy of the plan's prices. Editing a plan doesn't affect existing subscribers until their plan is changed or re-applied. |
| Plan change | At next renewal, or now (re-bill the current period: void its unpaid invoice, issue a new one; refuse if it already has a payment). |
| Cancel | At period end (undoable until then) or immediately. |
| Void | Only an invoice with no payments. Issued invoices never change. |
| Double billing | Never: `periodKey = <subscriptionId>:<periodStart YYYY-MM-DD>`, unique only while the invoice isn't void (partial index on `periodKey` with `$type: 'string'`; `$unset` on void). |
| Numbering | `PREFIX-YYYY-00001` from an atomic counter. |
| Overdue | Subscription → `past_due`. Optional auto-suspend after N grace days (OFF by default). Reactivate automatically on payment **only** if billing did the suspending. |

## 2. Recommendations for points the decisions leave open

These are my defaults; each is cheap to change before code is written. **Please confirm or correct.**

1. **Payment terms**: due date = issue date + `paymentTermsDays`, a billing setting, default **14**.
2. **Renewals only for `active` companies.** A suspended / archived / provisioning company is skipped by the
   renewal step (its DB is never opened), which is exactly the situation the "never backfill" rule describes.
   On reactivation, the next run bills the in-progress period, or starts a fresh period today if a whole one
   has passed. Archiving does **not** cancel the subscription; staff cancel it explicitly.
3. **Immediate cancel** leaves invoices alone (no refunds or credit notes in v1). The cancel dialog offers a
   checkbox "also void the current period's invoice" (only possible when it has no payments).
4. **One VAT rate for everyone** (settings, default 5%), stored on each invoice at issue. Zero-rating /
   reverse charge for foreign customers is out of scope for v1 (a per-subscription tax override can be added
   later without a migration).
5. **Website endpoint auth**: server-to-server. The website's backend calls
   `/api/platform/public/*` with `X-Signup-Key: <SIGNUP_API_KEY>`. With `SIGNUP_API_KEY` unset the public
   routes answer 404 (feature off). No browser CORS change. A browser-direct form (captcha + CORS for
   logiforce.com) can be added later.
6. **Company-side view** is read-only and gated by the existing `settings.manage` (company admins) — no new
   company permission.
7. **Emails**: v1 sends no billing emails. Staff download the PDF and send it. (Invoice emails are an easy
   follow-up: the mailer and Resend are already there.)
8. **Plans carry optional provisioning defaults** (`enabledModules`, `roleTemplateKeys`, `maxUsers`) used only
   to pre-fill the approval form. A plan never changes a company's modules by itself.
9. **Start date** is always "today" (UTC) when staff start a subscription or approve a sign-up. No back-dated
   or future-dated starts in v1.
10. **Compliance note for your accountant**: under UAE VAT rules a tax invoice that was issued is normally
    corrected with a tax credit note rather than cancelled. v1 implements "void" as decided (unpaid invoices
    only, kept on record with reason, never deleted, its number never reused). Credit notes can be added later.

## 3. Concepts and state

### 3.1 Money

All amounts are **integers in minor units** (fils; 1 AED = 100 fils). The API and UI accept/display decimals
(`"1250.00"`), converted at the edge. VAT = `round_half_up(subtotal × rateBasisPoints / 10000)` once per invoice.
`vatRate` is stored as basis points (500 = 5%).

### 3.2 Periods (pure functions, `billingPeriods.js`)

- `utcDay(date)` → midnight UTC of that day.
- `CYCLE_MONTHS = { monthly: 1, quarterly: 3, yearly: 12 }`.
- `addCycle(start, cycle, anchorDay)` → same day-of-month as `anchorDay`, clamped to the month length, `n`
  months later. `31 Jan 2027 → 28 Feb 2027 → 31 Mar 2027`; `31 Jan 2028 → 29 Feb 2028`.
- `nextPeriod({ currentPeriodEnd, cycle, anchorDay }, today)`:
  - candidate = `[currentPeriodEnd, addCycle(currentPeriodEnd, cycle, anchorDay))`
  - if `candidate.end <= today` (a whole period went by) → `[today, addCycle(today, cycle, today.day))`,
    and the anchor day becomes `today.day`
  - else → candidate.
- `periodKey(subscriptionId, periodStart)` → `"<id>:YYYY-MM-DD"`.

### 3.3 Subscription lifecycle

```
                start (no trial)                       payment clears all overdue
   (none) ───────────────────────────▶ active ◀───────────────────────┐
     │                                   │  invoice past due date      │
     │ start (trial)                     ▼                             │
     └────────▶ trialing ──trial end──▶ active ─────────────────▶ past_due
                    │                    │                             │
                    └──── cancel ────────┴────────── cancel ───────────┴──▶ canceled (final)
```

- `cancelAtPeriodEnd: true` is a flag on a live subscription, not a status; the renewal step turns it into
  `canceled` instead of renewing. Undo = clear the flag.
- One **live** (`trialing | active | past_due`) subscription per company, enforced by `liveKey = <tenantId>`
  (string) with a partial unique index (`$type: 'string'`), `$unset` on cancel — the same pattern as
  `periodKey`. Old, canceled subscriptions stay as history.

### 3.4 Invoice lifecycle

`issuing → open → paid`, or `open → void`. `overdue` is derived (`status: 'open'` and `today > dueDate`),
not stored.

- `issuing`: the row exists only to claim the period (holds `periodKey`, no `number`). It becomes `open` once
  a number is allocated. A row stuck in `issuing` (crash) is finished by the next job run. This ordering means
  a race loser never consumes an invoice number, so numbers have no gaps from races.
- Content fields (lines, totals, seller, buyer, dates, number once set) are immutable: query updates that touch
  them are rejected in the schema (same technique as `RoleTemplate.permissions`). Only `status`, `amountPaid`,
  `paidAt`, void fields and the `$unset` of `periodKey` may change.

### 3.5 Payment lifecycle ("record, then apply")

1. Insert the payment with `applied: false`.
2. `applyPayment(paymentId)`: optimistic update of the invoice
   `{ _id, status: 'open', amountPaid: <read> } → { amountPaid: read + amount, status: paid-if-full, paidAt }`,
   retried a few times on a concurrent change; refused (payment marked `rejected`) if it would overpay or the
   invoice is no longer open.
3. Mark the payment `applied: true`, then run dunning for its subscription (§4.4).

A crash between steps is repaired by the job (unapplied payments older than 2 minutes are applied). The same
`applyPayment` is what a gateway webhook will call (§8). No MongoDB transactions are needed, so a standalone
`mongod` (docker-compose) keeps working.

Reversing a payment (`status: 'reversed'`, reason required) subtracts it from the invoice and reopens it if it
was paid. A reversed payment doesn't count as "has a payment" for void.

## 4. Flows

### 4.1 Start a subscription (staff, from the company page)

Input: plan, cycle, trial days (default = plan's `trialDays`), billing profile (legal name, address, TRN,
billing email). Refused if the company already has a live subscription, isn't `active`, or the plan is
archived / doesn't offer that cycle.

- Trial: `status: 'trialing'`, period `[today, today + trialDays)`, no invoice.
- No trial: `status: 'active'`, period `[today, addCycle(today))`, anchor day = today's day, first invoice
  issued immediately (driver count read now).

### 4.2 The billing job (`runBillingCycle`, hourly at :15 UTC, every server)

Every step is idempotent and per-subscription `try/catch` (a failure is logged, the next one carries on),
like `forEachActiveTenant`.

1. **Recover**: finish `issuing` invoices older than 2 min; apply unapplied payments older than 2 min; finish
   subscriptions with `rebillPending` (§4.3).
2. **Renew**: live subscriptions with `currentPeriodEnd <= today`, whose company is `active`:
   - `cancelAtPeriodEnd` → `canceled` (unset `liveKey`), audit, stop.
   - apply `pendingChange` (fresh price snapshot from the current plan; new cycle).
   - period = `nextPeriod(...)` (never backfill).
   - `issueInvoice(sub, period)` — claim via `periodKey`; on duplicate-key, use the existing invoice.
   - advance the subscription with a conditional update on `{ _id, currentPeriodStart: <old> }`
     (`trialing` → `active`). The loser of a two-server race matches nothing and moves on.
3. **Dunning**: see 4.4.

Two servers running at once: both may count drivers and try to claim the same `periodKey`; exactly one insert
succeeds, so exactly one invoice and one number. Kill switch: `BILLING_JOB_DISABLED=true`.

### 4.3 Change plan

- **At next renewal**: store `pendingChange { planId, cycle, requestedAt, requestedBy }`. Replacing or clearing
  it is allowed until the renewal. "Re-apply" = change to the same plan and cycle (refreshes the price snapshot).
- **Now**:
  - Trialing: update the snapshot (and cycle); no invoice.
  - Otherwise: refuse `409 INVOICE_HAS_PAYMENT` if the current period's live invoice has any non-reversed
    payment. Else, in this order: (1) update the snapshot and set `rebillPending: true`; (2) void the current
    period's invoice (reason `plan_change`, `$unset periodKey`); (3) issue a new invoice for the **same**
    period with the new prices (driver count read now, `supersedes: <old invoice id>`); (4) clear
    `rebillPending`. A crash anywhere is finished by job step 1. The period dates don't change.

### 4.4 Overdue, auto-suspend, reactivation

Run by the job and after every applied payment / reversal:

- A live subscription with any open invoice where `today > dueDate` → `past_due`; with none → back to `active`
  (if it was `past_due`).
- If `autoSuspend.enabled` (default **false**) and some open invoice has `today > dueDate + graceDays` and the
  company is `active`: set the company `suspended` **and** `suspendedByBilling: { at, invoiceId }` in one
  conditional update, invalidate the tenant cache, audit `tenant.suspend` with actor
  `{ email: 'system:billing' }`.
- After a payment leaves the subscription with nothing past grace: reactivate **only** through
  `findOneAndUpdate({ _id, status: 'suspended', suspendedByBilling: { $ne: null } }, { status: 'active', suspendedByBilling: null })`.
  Any staff status change (suspend / reactivate / archive) clears `suspendedByBilling`, so a company that
  staff suspended — or staff touched after billing suspended it — is never reactivated by billing.

### 4.5 Cancel

- At period end: `cancelAtPeriodEnd: true` (undo: `false`, while still live).
- Immediately: `status: 'canceled'`, `canceledAt`, `$unset liveKey`, optional "void current invoice" if it
  has no payments. The company itself is not suspended; that stays a staff decision.

### 4.6 Website sign-up

Public, server-to-server, header `X-Signup-Key` (compared with `crypto.timingSafeEqual`), rate-limited,
404 when `SIGNUP_API_KEY` isn't set:

- `GET  /api/platform/public/plans` — active, public plans with their offered cycles and prices.
- `GET  /api/platform/public/key-availability?key=` — `{ available, reason }` (key rule, reserved, taken,
  or held by a pending request).
- `POST /api/platform/public/signup-requests` —
  `{ requestId, company: { name, desiredKey }, admin: { name, email }, contact: { phone? }, planCode, cycle, billing: { legalName?, address?, trn?, email? } }`.
  `requestId` (from the website) is unique: re-posting it returns the same request (idempotent). Response is
  `{ id, status: 'pending' }` and nothing else.

Staff (`/platform/signups`): list / view; **Reject** (`reason`); **Approve** with an editable form pre-filled
from the request and the plan's defaults (key, name, modules, allowed roles, max users, plan, cycle, trial
days, billing profile). Approve is resumable, like provisioning:

1. Claim: `pending → approving` with a 5-minute lock (`approval.startedAt`), store the final form.
2. Provision: `provisionTenant({ body, actor, req })` — unchanged existing code. Skipped on retry if the
   request already records `provisionedAt`, or if the tenant with that key is `active`, has the request's admin
   email and was created after the approval started (crash between steps).
3. Start the subscription (§4.1) with `signupRequestId` (unique partial index, so a retry finds it).
4. First invoice (unless trial) — idempotent via `periodKey`.
5. `status: 'approved'`, `tenantKey`, `decidedBy/At`; audit `signup.approve`.

A failure at any step releases the lock, stores `{ step, message }` in `approvalError`, keeps `pending`, and is
shown in the console; Approve again resumes. A provisioning failure keeps provisioning's own messages
(e.g. `TENANT_KEY_TAKEN`: staff edit the key and approve again).

## 5. Data model (platform DB only, via `platform/models/index.js`)

Collection names are pinned, like every platform model. Never registered with `mongoose.model()` and never in
the tenant registry.

### 5.1 `Plan` → `billing_plans`

| Field | Notes |
|---|---|
| `code` | unique, `/^[a-z][a-z0-9_-]{1,40}$/`, used by the website |
| `name`, `description` | |
| `currency` | default from settings (`AED`) |
| `prices.monthly / .quarterly / .yearly` | fils or `null` (cycle not offered); at least one required |
| `perDriver.pricePerMonth` | fils, default 0 (no driver charge) |
| `perDriver.includedDrivers` | integer ≥ 0, default 0 |
| `trialDays` | integer ≥ 0, default 0 |
| `isPublic` | shown to the website |
| `status` | `active` / `archived` (archived: no new subscriptions; existing ones keep their snapshot) |
| `defaults.enabledModules / .roleTemplateKeys / .maxUsers` | pre-fill only (§2.8) |
| `version` | +1 when any price field changes (console shows "plan changed since subscribed") |
| `createdBy`, timestamps | |

### 5.2 `Subscription` → `billing_subscriptions`

| Field | Notes |
|---|---|
| `tenantId`, `tenantKey` | |
| `liveKey` | `String(tenantId)` while live, `$unset` when canceled; **partial unique** (`$type: 'string'`) |
| `planId`, `planCode`, `planVersion`, `cycle` | |
| `pricing` | snapshot: `{ currency, basePrice, perDriverPricePerMonth, includedDrivers, cycleMonths }` |
| `status` | `trialing` / `active` / `past_due` / `canceled` (indexed with `currentPeriodEnd`) |
| `trialEndsAt` | |
| `anchorDay` | 1–31 |
| `currentPeriodStart`, `currentPeriodEnd` | UTC midnights, `[start, end)` |
| `cancelAtPeriodEnd`, `canceledAt`, `cancelReason`, `canceledBy` | |
| `pendingChange` | `{ planId, cycle, requestedAt, requestedBy }` or `null` |
| `rebillPending` | `{ invoiceId, requestedAt }` or `null` |
| `billingProfile` | `{ legalName, addressLines[], trn, email }` — buyer details for the tax invoice |
| `signupRequestId` | partial unique (`$type: 'objectId'`) |
| `createdBy`, timestamps | |

### 5.3 `BillingInvoice` → `billing_invoices`

| Field | Notes |
|---|---|
| `number` | `PREFIX-YYYY-00001`; **partial unique** (`$type: 'string'`); absent while `issuing` |
| `status` | `issuing` / `open` / `paid` / `void` |
| `periodKey` | **partial unique** (`$type: 'string'`); `$unset` on void |
| `tenantId`, `tenantKey`, `subscriptionId` | |
| `reason` | `start` / `renewal` / `trial_end` / `plan_change` |
| `supersedes` | invoice it replaces (plan change now) |
| `periodStart`, `periodEnd`, `issueDate`, `dueDate` | |
| `currency`, `vatRateBp` | |
| `seller` | snapshot of billing settings: name, address, TRN, email, phone, bank details |
| `buyer` | snapshot of `billingProfile` (falls back to company name / contact) |
| `driverCount` | active drivers counted at issue |
| `lines[]` | `{ description, quantity, unitPrice, amount }` — base plan line; driver line if any |
| `subtotal`, `vatAmount`, `total`, `amountPaid` | fils |
| `paidAt`, `voidedAt`, `voidedBy`, `voidReason` | |
| timestamps | |

Indexes: `{ tenantId, issueDate: -1 }`, `{ subscriptionId, periodStart }`, `{ status, dueDate }`.

### 5.4 `BillingPayment` → `billing_payments`

| Field | Notes |
|---|---|
| `invoiceId`, `tenantId`, `tenantKey`, `subscriptionId` | |
| `amount`, `currency` | fils, > 0 |
| `method` | `bank_transfer` / `cheque` / `cash` / `card` / `other` |
| `reference`, `note`, `receivedAt` | |
| `provider` | `manual` (later e.g. `stripe`) |
| `providerPaymentId` | partial unique (`$type: 'string'`) — gateway idempotency |
| `status` | `succeeded` / `rejected` / `reversed` |
| `applied` | false until applied to the invoice |
| `reversedAt`, `reversedBy`, `reverseReason`, `recordedBy` | |

### 5.5 `BillingCounter` → `billing_counters`

`{ _id: 'invoice:<PREFIX>:<YYYY>', seq }`; `findOneAndUpdate({ _id }, { $inc: { seq: 1 } }, { upsert: true, new: true })`.
YYYY = issue year (UTC). Number = `${PREFIX}-${YYYY}-${String(seq).padStart(5, '0')}`.

### 5.6 `BillingSettings` → `billing_settings` (one document, `_id: 'default'`)

Seller legal name, address lines, TRN, email, phone, bank (account name, bank, account no, IBAN, SWIFT),
`invoicePrefix` (default `LF`), `currency` (default `AED`), `vatRateBp` (default 500), `paymentTermsDays`
(default 14), `autoSuspend: { enabled: false, graceDays: 14 }`. Read with defaults when the document doesn't
exist yet; issuing an invoice is refused (`BILLING_NOT_CONFIGURED`) until the seller name and TRN are set,
so no tax invoice is ever produced without them.

### 5.7 `SignupRequest` → `signup_requests`

`requestId` (unique), `status` (`pending` / `approving` / `approved` / `rejected`), the submitted `company`,
`admin`, `contact`, `planCode`, `cycle`, `billing`, `source: { ip, userAgent }`, `approval: { startedAt, form }`,
`approvalError: { step, message, at }`, `provisionedAt`, `tenantKey`, `subscriptionId`, `decidedBy`, `decidedAt`,
`rejectReason`, timestamps. Index `{ status, createdAt: -1 }`.

### 5.8 `Tenant` — one additive field

`suspendedByBilling: { at, invoiceId } | null` (default `null`). Not read by `mapTenantRecord`, the tenant cache
or `resolveTenant`. `tenantAdmin.setTenantStatus` additionally sets it to `null` on every staff status change.

### 5.9 Audit

`PlatformAuditLog.TARGET_TYPES` gains `Plan`, `Subscription`, `BillingInvoice`, `BillingPayment`,
`BillingSettings`, `SignupRequest`. Every billing entry sets `tenantKey`, so a company's history in the audit
log includes its billing. Actions: `plan.create|update|archive|unarchive`, `subscription.start|changePlan|
schedulePlanChange|cancel|scheduleCancel|undoCancel|renew|pastDue`, `invoice.issue|void`,
`payment.record|reverse`, `billingSettings.update`, `signup.create|approve|approveFailed|reject`,
`tenant.suspend` (by billing).

## 6. Permissions (platform only)

New keys in `config/platformPermissions.js`, groups *Billing* and *Sign-ups*:

| Key | Allows |
|---|---|
| `platform.billing.view` | See plans, subscriptions, invoices, payments; download invoice PDFs |
| `platform.billing.manage_plans` | Create, edit, archive plans |
| `platform.billing.manage_subscriptions` | Start, change plan, cancel / undo; void invoices |
| `platform.billing.record_payments` | Record and reverse payments |
| `platform.billing.manage_settings` | Seller details, VAT, terms, numbering prefix, auto-suspend |
| `platform.signups.view` | See website sign-up requests |
| `platform.signups.manage` | Approve / reject (approve also requires `platform.tenants.create` and `platform.billing.manage_subscriptions`) |

Platform Owner gets them all automatically. Client Support's defaults are unchanged; an Owner can add
`platform.billing.view` / `platform.signups.view` to it in the console.

## 7. API

### 7.1 Platform console (`/api/platform`, platform token)

| Method | Endpoint | Permission |
|---|---|---|
| GET | `/billing/plans` | `billing.view` |
| POST, PATCH | `/billing/plans`, `/billing/plans/:id` | `billing.manage_plans` |
| POST | `/billing/plans/:id/archive`, `/unarchive` | `billing.manage_plans` |
| GET | `/billing/subscriptions?tenantKey=&status=` | `billing.view` |
| GET | `/billing/subscriptions/:id` (with invoices and payments) | `billing.view` |
| POST | `/billing/subscriptions` `{ tenantKey, planId, cycle, trialDays?, billingProfile }` | `billing.manage_subscriptions` |
| PATCH | `/billing/subscriptions/:id/billing-profile` | `billing.manage_subscriptions` |
| POST | `/billing/subscriptions/:id/change-plan` `{ planId, cycle, when: 'renewal'\|'now' }` | `billing.manage_subscriptions` |
| DELETE | `/billing/subscriptions/:id/pending-change` | `billing.manage_subscriptions` |
| POST | `/billing/subscriptions/:id/cancel` `{ when: 'period_end'\|'now', reason?, voidCurrentInvoice? }` | `billing.manage_subscriptions` |
| POST | `/billing/subscriptions/:id/undo-cancel` | `billing.manage_subscriptions` |
| GET | `/billing/invoices?tenantKey=&status=&overdue=&page=` | `billing.view` |
| GET | `/billing/invoices/:id`, `/billing/invoices/:id/pdf` | `billing.view` |
| POST | `/billing/invoices/:id/void` `{ reason }` | `billing.manage_subscriptions` |
| POST | `/billing/invoices/:id/payments` `{ amount, method, reference?, receivedAt, note? }` | `billing.record_payments` |
| POST | `/billing/payments/:id/reverse` `{ reason }` | `billing.record_payments` |
| GET, PATCH | `/billing/settings` | `billing.view` / `billing.manage_settings` |
| GET | `/signup-requests?status=`, `/signup-requests/:id` | `signups.view` |
| POST | `/signup-requests/:id/approve` `{ ...form }` | `signups.manage` (+ see §6) |
| POST | `/signup-requests/:id/reject` `{ reason }` | `signups.manage` |

Errors use the existing `{ success: false, message, code }` shape via `PlatformRequestError`
(`409 INVOICE_HAS_PAYMENT`, `409 SUBSCRIPTION_EXISTS`, `409 PLAN_CYCLE_NOT_OFFERED`, `409 INVOICE_NOT_OPEN`,
`409 OVERPAYMENT`, `503 BILLING_NOT_CONFIGURED`, …).

### 7.2 Website (`/api/platform/public`, `X-Signup-Key`) — see §4.6

Mounted in `platform.routes.js` **before** `router.use(protectPlatform)`.

### 7.3 Company app (`/api/billing`, tenant token, `settings.manage`)

| Method | Endpoint | Returns |
|---|---|---|
| GET | `/api/billing/subscription` | `{ subscription: null }` for a company without one; else plan, cycle, status, period, pending change / cancellation, and its invoices (no payment internals) |
| GET | `/api/billing/invoices/:id/pdf` | the PDF, only if the invoice belongs to `req.tenant` (else 404) |

## 8. Adding a payment gateway later

No gateway code now, but the seams are in place:

- `BillingPayment.provider` / `providerPaymentId` (partial unique) make webhook retries idempotent.
- `applyPayment(paymentId)` is the only way money reaches an invoice; manual recording and a future webhook
  both insert a payment and call it.
- A later `services/billingGateways/<name>.js` would implement `createCheckout(invoice)` (hosted pay link shown
  on the invoice / company Settings) and `handleWebhook(req)` (verify signature → upsert payment by
  `providerPaymentId` → `applyPayment`), mounted as a public route with its own signature check.

## 9. Invoice PDF

`pdfkit` (already a dependency), rendered on demand from the invoice's own snapshot, so a re-download is
always identical. A4, title **TAX INVOICE**, seller block with TRN, buyer block with TRN (if any), invoice
number, issue and due dates, billing period, lines (description, qty, unit price, amount), subtotal,
`VAT 5%`, total in AED and in words (`utils/numberToWords.amountToWords`), bank details, payment terms. A
`PAID` or `VOID` stamp when applicable. New file; `utils/pdfGenerator.js` is not touched.

## 10. Configuration

| Variable | Meaning | Default |
|---|---|---|
| `SIGNUP_API_KEY` | Shared secret for the website's server-to-server calls; unset = public sign-up routes 404 | (unset) |
| `BILLING_JOB_DISABLED` | `true` stops the hourly billing job on this server (e.g. run it on one worker only) | false |

Everything else (seller details, VAT, terms, prefix, auto-suspend) is a billing setting edited in the console
and audited. After deploying, run `npm run platform:seed` once so the new collections' indexes — above all the
partial unique indexes — are created by `syncIndexes()` (Mongoose's autoIndex also creates them on first use).

## 11. File-by-file plan

Implementation in five phases; each phase ends green (`cd server && npm test`) and is committed separately.

### Phase 1 — Pure core (no DB, no routes)

| File | Change |
|---|---|
| `server/src/platform/services/billingPeriods.js` | **new.** `utcDay`, `CYCLE_MONTHS`, `addCycle`, `firstPeriod`, `nextPeriod` (never backfill), `periodKey`, `isOverdue`, `isPastGrace`. |
| `server/src/platform/services/billingPricing.js` | **new.** `toFils` / `fromFils` (string ↔ integer), `snapshotPricing(plan, cycle)`, `buildInvoiceLines(pricing, driverCount)`, `computeTotals(lines, vatRateBp)` (round half up), `formatInvoiceNumber(prefix, year, seq)`. |
| `server/test/billingPeriods.test.js` | **new.** 31 Jan → 28 Feb → 31 Mar; leap year; quarterly / yearly; non-UTC input normalised; whole period skipped → starts today with new anchor; partial period not skipped. |
| `server/test/billingPricing.test.js` | **new.** Base only; drivers below / at / above included; quarterly multiplies the monthly driver price by 3; VAT rounding; fils conversion edge cases. |

### Phase 2 — Models

| File | Change |
|---|---|
| `server/src/platform/models/Plan.js` | **new** schema (§5.1); `version` bump on price change via `save()`, query updates touching prices rejected (RoleTemplate pattern). |
| `server/src/platform/models/Subscription.js` | **new** (§5.2); partial unique `liveKey`, `signupRequestId`; index `{ status, currentPeriodEnd }`. |
| `server/src/platform/models/BillingInvoice.js` | **new** (§5.3); partial unique `periodKey`, `number`; immutability guard on content fields. |
| `server/src/platform/models/BillingPayment.js` | **new** (§5.4); partial unique `providerPaymentId`. |
| `server/src/platform/models/BillingCounter.js` | **new** (§5.5). |
| `server/src/platform/models/BillingSettings.js` | **new** (§5.6); exports `DEFAULT_BILLING_SETTINGS`. |
| `server/src/platform/models/SignupRequest.js` | **new** (§5.7). |
| `server/src/platform/models/index.js` | Add the seven entries to `PLATFORM_MODELS` (so `platform:seed` syncs their indexes); JSDoc type list. |
| `server/src/platform/models/Tenant.js` | Add `suspendedByBilling` (default `null`). |
| `server/src/platform/models/PlatformAuditLog.js` | Extend `TARGET_TYPES` (§5.9). |
| `server/test/helpers/fakeDb.js` | Extend, backwards compatible: `$unset`, `$exists`, `$type: 'string'`, `findOneAndUpdate` with `upsert` / `new`, unique fields with a partial filter (`unique: [{ field: 'periodKey', when: (d) => typeof d.periodKey === 'string' }]`), unique checks on update. |
| `server/test/billingModels.test.js` | **new.** Index specs (partial filters exactly as decided), validation, immutability guard, `Tenant.suspendedByBilling` default. |

### Phase 3 — Services, job, PDF

| File | Change |
|---|---|
| `server/src/config/platformPermissions.js` | Add the seven keys (§6). Support role unchanged. |
| `server/src/platform/services/billingSettings.service.js` | **new.** `getBillingSettings()` (defaults merged), `updateBillingSettings()` (validated, audited), `assertCanIssue()`. |
| `server/src/platform/services/billingPlans.service.js` | **new.** List / create / update / archive / unarchive; public listing for the website. |
| `server/src/platform/services/billingInvoices.service.js` | **new.** `countActiveDrivers(tenant)` (opens the company DB via `connectionManager.getConnectionForTenant(mapTenantRecord(t))`, active tenants only), `allocateInvoiceNumber`, `issueInvoice(sub, period, reason)` (claim → number → open), `finishIssuing`, `voidInvoice`, list / get, `invoicePdf`. |
| `server/src/platform/services/billingPayments.service.js` | **new.** `recordPayment`, `applyPayment`, `reversePayment`, `applyPendingPayments`. |
| `server/src/platform/services/billingSubscriptions.service.js` | **new.** `startSubscription`, `changePlan` (renewal / now + `rebillPending`), `clearPendingChange`, `cancelSubscription`, `undoCancel`, `updateBillingProfile`, `renewSubscription`, `refreshDunning(sub)` (past_due ↔ active, auto-suspend, billing-only reactivation), list / get. |
| `server/src/platform/services/signupRequests.service.js` | **new.** `createFromWebsite` (idempotent on `requestId`), `keyAvailability`, list / get, `rejectRequest`, `approveRequest` (claim/lock → `provisionTenant` → `startSubscription` → approved; resumable; `approvalError`). |
| `server/src/platform/services/billingInvoicePdf.js` | **new.** pdfkit tax invoice (§9). |
| `server/src/platform/services/tenantAdmin.service.js` | `setTenantStatus`: add `suspendedByBilling: null` to its `$set`. Nothing else. |
| `server/src/platform/billingJobs.js` | **new.** `runBillingCycle(now = new Date())`: recover → renew → dunning; never throws; returns a summary; honours `BILLING_JOB_DISABLED`. |
| `server/test/billingSubscriptions.test.js` | **new.** Start with / without trial; one live subscription per company; change now (void + reissue, same period, supersedes); change now refused with a payment; change at renewal; re-apply; plan edit leaves snapshot alone; cancel at period end / undo / immediate (+ optional void). |
| `server/test/billingCycle.test.js` | **new.** Issued on day one; trial end → first invoice; two concurrent runs → one invoice, one number; suspended company skipped, then never backfilled; pending change and scheduled cancel applied at renewal; crash recovery (`issuing`, unapplied payment, `rebillPending`); no subscriptions → no tenant DB opened. |
| `server/test/billingPayments.test.js` | **new.** Partial / full / overpay refused; void refused with payment, allowed after reversal; numbering sequential per year; past_due ↔ active; auto-suspend off by default; on → suspends after grace; reactivates only when billing suspended; staff suspend or staff reactivation clears the marker. |
| `server/test/billingInvoicePdf.test.js` | **new.** Buffer starts `%PDF`; deterministic for the same invoice. |

### Phase 4 — Routes and wiring

| File | Change |
|---|---|
| `server/src/platform/routes/billing.routes.js` | **new.** §7.1 billing routes, each with `requirePlatformPermission`. |
| `server/src/platform/routes/signupRequests.routes.js` | **new.** §7.1 sign-up routes; approve checks the extra permissions. |
| `server/src/platform/routes/public.routes.js` | **new.** §4.6: `X-Signup-Key` check (404 when unset, 401 when wrong), its own rate limiter, website endpoints. |
| `server/src/platform/middleware/rateLimits.js` | Add `publicSignupLimiter`. |
| `server/src/platform/platform.routes.js` | Mount `/public` before `protectPlatform`; mount `/billing` and `/signup-requests` after it. |
| `server/src/modules/shared/billing.routes.js` | **new.** §7.3 company routes (`protect`, `requirePermission('settings.manage')`, reads platform DB for `req.tenant` only). |
| `server/src/app.js` | `app.use('/api/billing', require('./modules/shared/billing.routes'))`. |
| `server/server.js` | `cron.schedule('15 * * * *', runBillingCycle, { timezone: 'Etc/UTC' })`. |
| `server/.env.example` | Document `SIGNUP_API_KEY`, `BILLING_JOB_DISABLED`. |
| `server/test/billingAccess.test.js` | **new.** Every route: 401 without token, 403 without its permission (Support), 200 with; public routes 404 / 401 / 200; company route needs `settings.manage`, returns `{ subscription: null }` without one, never another company's invoice. |
| `server/test/signupRequests.test.js` | **new.** Website create is idempotent; key availability; approve calls `provisionTenant` (stubbed), starts the subscription and issues the first invoice; failure → `approvalError`, retry resumes; reject. |

### Phase 5 — Console and company UI

| File | Change |
|---|---|
| `client/src/platform/api/platformApi.js` | Billing and sign-up calls. |
| `client/src/platform/components/nav.js` | Add *Sign-ups* (`platform.signups.view`), *Plans*, *Invoices* (`platform.billing.view`), *Billing settings* (`platform.billing.manage_settings`). |
| `client/src/platform/PlatformApp.jsx` | Routes for the new pages. |
| `client/src/platform/components/money.js` | **new.** fils ↔ display, AED formatting. |
| `client/src/platform/components/InvoiceStatusBadge.jsx`, `SubscriptionStatusBadge.jsx` | **new.** (`overdue` derived for display). |
| `client/src/platform/pages/Plans.jsx`, `PlanModal.jsx` | **new.** List, create / edit (shows "existing subscribers keep their prices"), archive. |
| `client/src/platform/pages/Invoices.jsx` | **new.** All invoices; filters status / overdue / company; PDF; opens `InvoiceModal`. |
| `client/src/platform/pages/InvoiceModal.jsx`, `RecordPaymentModal.jsx` | **new.** Lines, totals, payments, record / reverse payment, void. |
| `client/src/platform/pages/SignupRequests.jsx`, `ApproveSignupModal.jsx` | **new.** Queue; approve form pre-filled from request + plan defaults (reuses the module / role pickers' logic from `NewCompanyModal.jsx`); reject. |
| `client/src/platform/pages/BillingSettings.jsx` | **new.** Seller details, VAT, terms, prefix, auto-suspend (clearly marked OFF by default). |
| `client/src/platform/pages/SubscriptionCard.jsx` | **new.** On the company page: plan, status, period, next invoice date, pending change / cancellation, invoices; actions behind permissions: start, change plan, cancel / undo, billing profile. Includes `StartSubscriptionModal`, `ChangePlanModal`, `CancelSubscriptionModal`. |
| `client/src/platform/pages/CompanyDetail.jsx` | Render `<SubscriptionCard>` for users with `platform.billing.view`. Nothing else changes. |
| `client/src/api/billingApi.js` | **new.** Company-side calls. |
| `client/src/components/settings/SubscriptionPanel.jsx` | **new.** Read-only plan / status / period and invoice list with PDF download. Renders nothing when `subscription` is `null`. |
| `client/src/pages/Settings/Settings.jsx` | Render `<SubscriptionPanel />` under `<CompanyPanel />`. |
| `README.md` | Billing section, permissions table rows, API tables, env vars, `platform:seed` note. |

### Explicitly not touched

`config/permissions.js`, `config/defaultRoles.js`, role sync, `middleware/tenant.js`, `config/tenants.js`,
`tenantJobs.js` (billing has its own job file; it reuses `connectionManager` and `redactUris`),
`tenantProvisioning.service.js` (called as is), `utils/pdfGenerator.js`, every company module.

## 12. Verification before merge

- `cd server && npm test` — the whole existing suite passes unchanged (only `fakeDb.js` gains features), plus
  the new billing tests.
- `cd client && npm run build` and lint.
- A manual run against a local MongoDB: create a plan, start a subscription on an existing company (first
  invoice + PDF), record a payment, run `runBillingCycle` with a faked clock across a renewal, approve a
  sign-up posted with `curl` and `X-Signup-Key`; confirm a company **without** a subscription behaves exactly as
  before (no Settings panel, no job activity, no DB opened).
