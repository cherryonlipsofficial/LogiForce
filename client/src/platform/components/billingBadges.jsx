// Status badges of the billing pages.
import Badge from '../../components/ui/Badge';

const SUB_VARIANTS = { trialing: 'info', active: 'success', past_due: 'warning', cancelled: 'default' };
const SUB_LABELS = { trialing: 'Trial', active: 'Active', past_due: 'Past due', cancelled: 'Cancelled' };
export function SubscriptionStatusBadge({ status }) {
  return <Badge variant={SUB_VARIANTS[status] || 'default'}>{SUB_LABELS[status] || status}</Badge>;
}

export function InvoiceStatusBadge({ invoice }) {
  if (invoice.status === 'open' && invoice.overdue) return <Badge variant="danger">Overdue</Badge>;
  const variant = { open: 'warning', paid: 'success', void: 'default' }[invoice.status] || 'default';
  return <Badge variant={variant}>{invoice.status[0].toUpperCase() + invoice.status.slice(1)}</Badge>;
}

const SIGNUP_VARIANTS = { pending: 'warning', approving: 'info', approved: 'success', rejected: 'default' };
export function SignupStatusBadge({ status }) {
  return <Badge variant={SIGNUP_VARIANTS[status] || 'default'}>{status[0].toUpperCase() + status.slice(1)}</Badge>;
}
