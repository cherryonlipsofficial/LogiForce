import axiosInstance from './axiosInstance';

// The company's own LogiForce subscription (read-only; settings.manage).
export const getMySubscription = () =>
  axiosInstance.get('/billing/subscription').then((r) => r.data.data);

export const getMyInvoicePdf = (id) =>
  axiosInstance.get(`/billing/invoices/${encodeURIComponent(id)}/pdf`, { responseType: 'blob' }).then((r) => r.data);
