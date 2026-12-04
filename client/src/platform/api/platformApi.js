import platformAxios from './platformAxios';

const data = (r) => r.data;

// ── Auth ──
export const platformLogin = (email, password) =>
  platformAxios.post('/auth/login', { email, password }).then(data);
export const platformVerifyOtp = (challengeToken, code) =>
  platformAxios.post('/auth/verify-otp', { challengeToken, code }).then(data);
export const platformResendOtp = (challengeToken) =>
  platformAxios.post('/auth/resend-otp', { challengeToken }).then(data);
export const platformMe = () => platformAxios.get('/auth/me').then(data);
export const checkSetPasswordToken = (token) =>
  platformAxios.get(`/auth/set-password/${encodeURIComponent(token)}`).then(data);
export const setPlatformPassword = (token, password) =>
  platformAxios.post('/auth/set-password', { token, password }).then(data);

// ── Reference data ──
export const getPlatformMeta = () => platformAxios.get('/meta').then(data);

// ── Companies ──
export const listTenants = (params) => platformAxios.get('/tenants', { params }).then(data);
export const getTenant = (key) => platformAxios.get(`/tenants/${encodeURIComponent(key)}`).then(data);
export const createTenant = (body) => platformAxios.post('/tenants', body).then(data);
export const updateTenant = (key, body) =>
  platformAxios.patch(`/tenants/${encodeURIComponent(key)}`, body).then(data);
export const suspendTenant = (key, reason) =>
  platformAxios.post(`/tenants/${encodeURIComponent(key)}/suspend`, { reason }).then(data);
export const reactivateTenant = (key, reason) =>
  platformAxios.post(`/tenants/${encodeURIComponent(key)}/reactivate`, { reason }).then(data);
export const resyncTenantRoles = (key) =>
  platformAxios.post(`/tenants/${encodeURIComponent(key)}/sync-roles`).then(data);
export const archiveTenant = (key, reason) =>
  platformAxios.post(`/tenants/${encodeURIComponent(key)}/archive`, { reason }).then(data);
export const resendTenantInvite = (key, email) =>
  platformAxios.post(`/tenants/${encodeURIComponent(key)}/resend-invite`, email ? { email } : {}).then(data);
export const inviteTenantAdmin = (key, body) =>
  platformAxios.post(`/tenants/${encodeURIComponent(key)}/admins`, body).then(data);
export const resetTenantAdminPassword = (key, email) =>
  platformAxios.post(`/tenants/${encodeURIComponent(key)}/admins/reset-password`, { email }).then(data);

// ── Role templates ──
export const listRoleTemplates = () => platformAxios.get('/role-templates').then(data);
export const updateRoleTemplate = (key, body) =>
  platformAxios.patch(`/role-templates/${encodeURIComponent(key)}`, body).then(data);

// One company's role templates: its own versions of the platform ones, and roles only it has.
const companyTemplatesPath = (key, templateKey) =>
  `/tenants/${encodeURIComponent(key)}/role-templates${templateKey ? `/${encodeURIComponent(templateKey)}` : ''}`;
export const listCompanyRoleTemplates = (key) => platformAxios.get(companyTemplatesPath(key)).then(data);
export const createCompanyRoleTemplate = (key, body) => platformAxios.post(companyTemplatesPath(key), body).then(data);
export const saveCompanyRoleTemplate = (key, templateKey, body) =>
  platformAxios.put(companyTemplatesPath(key, templateKey), body).then(data);
export const removeCompanyRoleTemplate = (key, templateKey) =>
  platformAxios.delete(companyTemplatesPath(key, templateKey)).then(data);

// ── Platform users and platform roles ──
export const listPlatformUsers = () => platformAxios.get('/users').then(data);
export const invitePlatformUser = (body) => platformAxios.post('/users', body).then(data);
export const changePlatformUserRole = (id, roleKey) =>
  platformAxios.patch(`/users/${encodeURIComponent(id)}/role`, { roleKey }).then(data);
export const deactivatePlatformUser = (id) => platformAxios.post(`/users/${encodeURIComponent(id)}/deactivate`).then(data);
export const reactivatePlatformUser = (id) => platformAxios.post(`/users/${encodeURIComponent(id)}/reactivate`).then(data);
export const resendPlatformInvite = (id) => platformAxios.post(`/users/${encodeURIComponent(id)}/resend-invite`).then(data);
export const listPlatformRoles = () => platformAxios.get('/roles').then(data);
export const createPlatformRole = (body) => platformAxios.post('/roles', body).then(data);
export const updatePlatformRole = (key, body) =>
  platformAxios.patch(`/roles/${encodeURIComponent(key)}`, body).then(data);
export const deletePlatformRole = (key) => platformAxios.delete(`/roles/${encodeURIComponent(key)}`).then(data);

// ── Audit log ──
export const listAuditLogs = (params) => platformAxios.get('/audit-logs', { params }).then(data);
export const listAuditActions = () => platformAxios.get('/audit-logs/actions').then(data);

// ── Billing (docs/SUBSCRIPTION_BILLING.md §7.1) ──
const enc = encodeURIComponent;
export const getBillingSummary = () => platformAxios.get('/billing/summary').then(data);
export const runBillingJob = () => platformAxios.post('/billing/run').then(data);

export const listBillingPlans = () => platformAxios.get('/billing/plans').then(data);
export const createBillingPlan = (body) => platformAxios.post('/billing/plans', body).then(data);
export const updateBillingPlan = (key, body) => platformAxios.patch(`/billing/plans/${enc(key)}`, body).then(data);
export const setBillingPlanActive = (key, active) =>
  platformAxios.post(`/billing/plans/${enc(key)}/${active ? 'activate' : 'deactivate'}`).then(data);

export const listSubscriptions = (params) => platformAxios.get('/billing/subscriptions', { params }).then(data);
export const getSubscription = (tenantKey) => platformAxios.get(`/billing/subscriptions/${enc(tenantKey)}`).then(data);
export const startSubscription = (body) => platformAxios.post('/billing/subscriptions', body).then(data);
export const updateSubscription = (tenantKey, body) =>
  platformAxios.patch(`/billing/subscriptions/${enc(tenantKey)}`, body).then(data);
export const changeSubscriptionPlan = (tenantKey, body) =>
  platformAxios.post(`/billing/subscriptions/${enc(tenantKey)}/change-plan`, body).then(data);
export const clearPendingPlanChange = (tenantKey) =>
  platformAxios.delete(`/billing/subscriptions/${enc(tenantKey)}/pending-change`).then(data);
export const cancelSubscription = (tenantKey, body) =>
  platformAxios.post(`/billing/subscriptions/${enc(tenantKey)}/cancel`, body).then(data);
export const undoCancelSubscription = (tenantKey) =>
  platformAxios.post(`/billing/subscriptions/${enc(tenantKey)}/undo-cancel`).then(data);
export const issueCurrentInvoice = (tenantKey) =>
  platformAxios.post(`/billing/subscriptions/${enc(tenantKey)}/issue-invoice`).then(data);

export const listBillingInvoices = (params) => platformAxios.get('/billing/invoices', { params }).then(data);
export const getBillingInvoice = (id) => platformAxios.get(`/billing/invoices/${enc(id)}`).then(data);
export const getBillingInvoicePdf = (id) =>
  platformAxios.get(`/billing/invoices/${enc(id)}/pdf`, { responseType: 'blob' }).then(data);
export const voidBillingInvoice = (id, reason) => platformAxios.post(`/billing/invoices/${enc(id)}/void`, { reason }).then(data);
export const emailBillingInvoice = (id) => platformAxios.post(`/billing/invoices/${enc(id)}/email`).then(data);
export const recordBillingPayment = (id, body) => platformAxios.post(`/billing/invoices/${enc(id)}/payments`, body).then(data);
export const reverseBillingPayment = (id, paymentId, reason) =>
  platformAxios.post(`/billing/invoices/${enc(id)}/payments/${enc(paymentId)}/reverse`, { reason }).then(data);

// Website sign-ups, from the Billing pages (§4.8): list with platform.billing.view;
// approve needs platform.signups.review + platform.tenants.create; reject platform.signups.review.
export const listBillingSignups = (params) => platformAxios.get('/billing/signups', { params }).then(data);
export const approveBillingSignup = (id, overrides) =>
  platformAxios.post(`/billing/signups/${enc(id)}/approve`, overrides).then(data);
export const rejectBillingSignup = (id, reason) =>
  platformAxios.post(`/billing/signups/${enc(id)}/reject`, { reason }).then(data);

export const getBillingSettings = () => platformAxios.get('/billing/settings').then(data);
export const updateBillingSettings = (body) => platformAxios.patch('/billing/settings', body).then(data);

// ── Website sign-ups (/signup-requests, platform.signups.review) ──
export const listSignupRequests = (params) => platformAxios.get('/signup-requests', { params }).then(data);
export const getSignupRequest = (id) => platformAxios.get(`/signup-requests/${enc(id)}`).then(data);
export const approveSignupRequest = (id, form) => platformAxios.post(`/signup-requests/${enc(id)}/approve`, form).then(data);
export const rejectSignupRequest = (id, reason) => platformAxios.post(`/signup-requests/${enc(id)}/reject`, { reason }).then(data);

// ── Dashboard (/dashboard/:section, one platform permission each) ──
// Sections: companies, usage (?refresh=1 skips the server's 5-minute cache), finance, signups, activity, team.
export const getDashboardSection = (section, params) =>
  platformAxios.get(`/dashboard/${enc(section)}`, { params }).then(data);
