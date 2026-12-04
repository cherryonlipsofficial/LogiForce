// The platform dashboard's sections, in page order. A user sees a section only when
// their platform role holds its `permission`; its server route
// (GET /api/platform/dashboard/:key) checks the same permission and refuses
// everyone else (403). Hiding it here only keeps the page honest.
//
// To add a section: one entry here (with its component) plus its server route
// in server/src/platform/routes/dashboard.routes.js. To change who sees one,
// change `permission` here and in that route.
import CompaniesSection from './dashboard/CompaniesSection';
import UsageSection from './dashboard/UsageSection';
import FinanceSection from './dashboard/FinanceSection';
import SignupsSection from './dashboard/SignupsSection';
import ActivitySection from './dashboard/ActivitySection';
import TeamSection from './dashboard/TeamSection';

/** `wide`: spans the page; the others share a row on wide screens. */
export const DASHBOARD_SECTIONS = [
  { key: 'companies', title: 'Companies', permission: 'platform.tenants.view', component: CompaniesSection, wide: true },
  { key: 'usage', title: 'Company usage', permission: 'platform.tenants.usage', component: UsageSection, wide: true },
  { key: 'finance', title: 'Revenue & billing', permission: 'platform.billing.view', component: FinanceSection, wide: true },
  { key: 'signups', title: 'Sign-ups waiting', permission: 'platform.signups.review', component: SignupsSection },
  { key: 'activity', title: 'Recent activity', permission: 'platform.audit.view', component: ActivitySection },
  { key: 'team', title: 'Platform team', permission: 'platform.users.view', component: TeamSection },
];

/** Every permission that opens at least one section (the Dashboard menu item's `any`). */
export const DASHBOARD_PERMISSIONS = [...new Set(DASHBOARD_SECTIONS.map((s) => s.permission))];
