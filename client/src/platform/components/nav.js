import { DASHBOARD_PERMISSIONS } from './dashboardSections';

// Each entry shows only for a user who holds one of `any`. The server refuses
// the pages' requests anyway; this only keeps the menu honest. Home (/platform)
// opens the first entry the user can, so Dashboard is everyone's landing page.
export const NAV = [
  { to: '/platform/dashboard', label: 'Dashboard', icon: '◧', any: DASHBOARD_PERMISSIONS },
  { to: '/platform/companies', label: 'Companies', icon: '▦', any: ['platform.tenants.view'] },
  { to: '/platform/signups', label: 'Sign-ups', icon: '✉', any: ['platform.signups.review'] },
  { to: '/platform/billing/plans', label: 'Plans', icon: '☰', any: ['platform.billing.view'] },
  { to: '/platform/billing/subscriptions', label: 'Subscriptions', icon: '↻', any: ['platform.billing.view'] },
  { to: '/platform/billing/invoices', label: 'Invoices', icon: '▤', any: ['platform.billing.view'] },
  { to: '/platform/billing/settings', label: 'Billing settings', icon: '⚙', any: ['platform.billing.view'] },
  { to: '/platform/role-templates', label: 'Role templates', icon: '◈', any: ['platform.role_templates.view'] },
  { to: '/platform/users', label: 'Platform users', icon: '◍', any: ['platform.users.view'] },
  { to: '/platform/access-roles', label: 'Platform roles', icon: '◇', any: ['platform.users.view', 'platform.roles.manage'] },
  { to: '/platform/audit', label: 'Audit log', icon: '◉', any: ['platform.audit.view'] },
];
