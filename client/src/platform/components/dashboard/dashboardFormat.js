// Small formatters and styles for the dashboard sections.
export const muted = { fontSize: 12, color: 'var(--text3)' };
export const linkStyle = { color: 'var(--accent)', textDecoration: 'none' };
export const monoKey = { fontSize: 11, color: 'var(--text3)', fontFamily: 'var(--mono)' };

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** '2026-12' → 'Dec 26'. */
export const monthLabel = (ym) => {
  const [y, m] = String(ym).split('-');
  return `${MONTHS[Number(m) - 1]} ${y.slice(2)}`;
};

/** "3 days ago", "today", or "—". */
export const ago = (value, now = Date.now()) => {
  if (!value) return '—';
  const days = Math.floor((now - new Date(value).getTime()) / 86400000);
  if (days <= 0) return 'today';
  return days === 1 ? 'yesterday' : `${days} days ago`;
};

export const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** First day of this month and today, YYYY-MM-DD in UTC (the invoice page's from / to filter). */
export const thisMonthRange = () => {
  const today = new Date().toISOString().slice(0, 10);
  return { from: `${today.slice(0, 8)}01`, to: today };
};
