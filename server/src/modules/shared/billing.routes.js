/**
 * /api/billing — the company's own LogiForce subscription, read-only
 * (docs/SUBSCRIPTION_BILLING.md §7.3). Tenant token; settings.manage.
 *
 * Reads the platform database through the billing services, always for
 * req.tenant.key: a company only ever sees its own subscription and invoices.
 */
const express = require('express');
const { protect, requirePermission } = require('../../middleware/auth');
const { sendSuccess, sendError } = require('../../utils/responseHelper');
const { companySubscription } = require('../../platform/billing/billingSubscriptions.service');
const { companyInvoicePdf } = require('../../platform/billing/billingInvoices.service');
const { PlatformRequestError } = require('../../platform/errors');

const router = express.Router();

router.use(protect, requirePermission('settings.manage'));

// GET /api/billing/subscription — { subscription: null } without one; else the
// plan, cycle, status, period, pending change / cancellation and invoices.
router.get('/subscription', async (req, res) => {
  sendSuccess(res, await companySubscription(req.tenant.key));
});

// GET /api/billing/invoices/:id/pdf — only an invoice of this company; any other is 404
router.get('/invoices/:id/pdf', async (req, res) => {
  try {
    const { pdf, filename } = await companyInvoicePdf(req.tenant.key, req.params.id);
    res.set('Content-Type', 'application/pdf');
    res.set('Content-Disposition', `attachment; filename="${filename}"`);
    return res.send(pdf);
  } catch (err) {
    if (err instanceof PlatformRequestError && err.status === 404) return sendError(res, 'Invoice not found', 404);
    throw err;
  }
});

module.exports = router;
