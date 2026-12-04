import axiosInstance from './axiosInstance';

// The company's own LogiForce subscription (read-only; settings.manage).

/** { subscription: null } without one; else { subscription, invoices, bank }. */
export const getSubscription = () =>
  axiosInstance.get('/subscription').then((r) => r.data.data);

/** One of the company's own invoices as a PDF Blob. */
export const getSubscriptionInvoicePdf = (id) =>
  axiosInstance
    .get(`/subscription/invoices/${encodeURIComponent(id)}/pdf`, { responseType: 'blob' })
    .then((r) => r.data);
