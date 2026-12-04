/**
 * /api/platform/dashboard — the console's landing page, one route per section.
 * Mounted behind protectPlatform. Each section checks its own platform
 * permission and returns only the fields that permission allows; the console
 * shows a section only to holders of that permission, but this is where it is
 * enforced (403 PLATFORM_FORBIDDEN otherwise).
 *
 *   GET /companies  platform.tenants.view    counts, attention list, adoption, newest (no money)
 *   GET /usage      platform.tenants.usage   per active company counts (no money); ?refresh=1
 *   GET /finance    platform.billing.view    revenue, receivables, subscriptions, VAT
 *   GET /signups    platform.signups.review  sign-ups waiting
 *   GET /activity   platform.audit.view      latest audit entries (billing ones need platform.billing.view)
 *   GET /team       platform.users.view      platform users by role, deactivated, invites
 *
 * Reads only: nothing here is audited (no read in the console is).
 */
const express = require('express');
const dashboard = require('../services/platformDashboard.service');
const { financeDashboard } = require('../billing/billingDashboard.service');
const { requirePlatformPermission } = require('../middleware/protectPlatform');

const router = express.Router();

const holds = (req, key) => req.platformUser.permissions.includes(key);
const send = (res, result) => res.json({ success: true, ...result });

router.get('/companies', requirePlatformPermission('platform.tenants.view'), async (req, res) =>
  send(res, await dashboard.companiesDashboard()));

router.get('/usage', requirePlatformPermission('platform.tenants.usage'), async (req, res) =>
  send(res, await dashboard.usageDashboard({ refresh: ['1', 'true'].includes(String(req.query.refresh)) })));

router.get('/finance', requirePlatformPermission('platform.billing.view'), async (req, res) =>
  send(res, await financeDashboard()));

router.get('/signups', requirePlatformPermission('platform.signups.review'), async (req, res) =>
  send(res, await dashboard.signupsDashboard()));

router.get('/activity', requirePlatformPermission('platform.audit.view'), async (req, res) =>
  send(res, await dashboard.activityDashboard({ includeBilling: holds(req, 'platform.billing.view') })));

router.get('/team', requirePlatformPermission('platform.users.view'), async (req, res) =>
  send(res, await dashboard.teamDashboard()));

module.exports = router;
