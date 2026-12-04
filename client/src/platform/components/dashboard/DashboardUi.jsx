// Building blocks shared by the dashboard sections (components/dashboardSections.js).
import { Link } from 'react-router-dom';
import Card from '../../../components/ui/Card';
import Btn from '../../../components/ui/Btn';
import Badge from '../../../components/ui/Badge';
import LoadingSpinner from '../../../components/ui/LoadingSpinner';
import { platformErrorMessage } from '../../api/platformAxios';
import { isForbidden } from '../../hooks/useDashboardSection';
import { errorBox, sectionTitle } from '../styles';
import { SubscriptionStatusBadge } from '../billingBadges';
import { muted, linkStyle } from './dashboardFormat';


/**
 * A section's card with its own loading, "no access" and error states.
 * `children(data)` draws the section once its data is in.
 */
export function SectionCard({
  title, subtitle, action, query, children,
}) {
  const { data, isLoading, error, refetch, isFetching } = query;
  let body;
  if (isLoading) body = <LoadingSpinner />;
  else if (isForbidden(error)) {
    body = <div style={muted}>No access: your platform role doesn&apos;t include this section. Ask a Platform Owner.</div>;
  } else if (error) {
    body = (
      <div style={{ ...errorBox, display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, flexWrap: 'wrap' }}>
        <span>{platformErrorMessage(error, `Could not load ${title.toLowerCase()}`)}</span>
        <Btn small disabled={isFetching} onClick={() => refetch()}>{isFetching ? 'Retrying…' : 'Retry'}</Btn>
      </div>
    );
  } else body = children(data);
  return (
    <Card style={{ minWidth: 0 }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: 12, flexWrap: 'wrap', marginBottom: 14 }}>
        <div>
          <div style={{ fontSize: 15, fontWeight: 600 }}>{title}</div>
          {subtitle && <div style={{ ...muted, marginTop: 2 }}>{subtitle}</div>}
        </div>
        {!error && !isLoading && action}
      </div>
      {body}
    </Card>
  );
}

/** A figure with a label; a link when `to` is set. */
export function Tile({
  label, value, sub, to, color,
}) {
  const inner = (
    <>
      <div style={{ fontSize: 11, color: 'var(--text3)', textTransform: 'uppercase', letterSpacing: '0.06em', marginBottom: 6 }}>{label}</div>
      <div style={{ fontSize: 18, fontWeight: 600, letterSpacing: '-0.3px', color: color || 'var(--text)', wordBreak: 'break-word' }}>{value}</div>
      {sub && <div style={{ fontSize: 11, color: 'var(--text3)', marginTop: 4 }}>{sub}</div>}
    </>
  );
  const box = {
    display: 'block', background: 'var(--surface2)', border: '1px solid var(--border)', borderRadius: 'var(--radius-lg)',
    padding: '12px 14px', color: 'var(--text)', textDecoration: 'none', minWidth: 0,
  };
  return to ? <Link to={to} style={box}>{inner}</Link> : <div style={box}>{inner}</div>;
}

export function TileGrid({ children, min = 150 }) {
  return (
    <div style={{ display: 'grid', gridTemplateColumns: `repeat(auto-fill, minmax(${min}px, 1fr))`, gap: 10, marginBottom: 16 }}>
      {children}
    </div>
  );
}

/** A titled block inside a section; `count` goes next to the title. */
export function Block({
  title, count, action, children, style,
}) {
  return (
    <div style={{ minWidth: 0, ...style }}>
      <div style={{ ...sectionTitle, display: 'flex', justifyContent: 'space-between', gap: 8, marginBottom: 8 }}>
        <span>{title}{count !== undefined && <span style={{ color: 'var(--text3)', fontWeight: 400 }}> · {count}</span>}</span>
        {action}
      </div>
      {children}
    </div>
  );
}

/** Two or more blocks side by side, stacking on narrow screens. */
export function Columns({ children, min = 280 }) {
  return (
    <div style={{ display: 'grid', gridTemplateColumns: `repeat(auto-fit, minmax(${min}px, 1fr))`, gap: 18, marginBottom: 16 }}>
      {children}
    </div>
  );
}

/** Rows of a short list; `empty` when there are none. */
export function Rows({ rows, empty, render }) {
  if (!rows?.length) return empty ? <div style={muted}>{empty}</div> : null;
  return (
    <div style={{ display: 'flex', flexDirection: 'column' }}>
      {rows.map((row, i) => (
        <div key={row._id || row.key || row.tenantKey || i} style={{ padding: '8px 0', borderTop: i ? '1px solid var(--border)' : 'none', fontSize: 13, minWidth: 0 }}>
          {render(row)}
        </div>
      ))}
    </div>
  );
}

/** A company key as a link to its page, for callers who may open companies; else plain text. */
export function CompanyLink({ tenantKey, label, canOpen }) {
  const text = label || tenantKey;
  if (!canOpen) return <span>{text}</span>;
  return <Link to={`/platform/companies/${encodeURIComponent(tenantKey)}`} style={linkStyle}>{text}</Link>;
}

/** A subscription's standing, as a label only. */
export function StandingBadge({ subscription }) {
  if (!subscription) return null;
  return (
    <span style={{ display: 'inline-flex', gap: 4, flexWrap: 'wrap' }}>
      {subscription.standing === 'none' ? <Badge>No subscription</Badge> : <SubscriptionStatusBadge status={subscription.standing} />}
      {subscription.suspendedForNonPayment && <Badge variant="danger">Suspended by billing</Badge>}
    </span>
  );
}

/** Recharts tooltip in the console's colours. */
export function ChartTip({
  active, payload, label, format = (v) => v,
}) {
  if (!active || !payload?.length) return null;
  return (
    <div style={{ background: 'var(--surface2)', border: '1px solid var(--border2)', borderRadius: 8, padding: '10px 14px', fontSize: 12 }}>
      <div style={{ color: 'var(--text3)', marginBottom: 6 }}>{label}</div>
      {payload.map((p) => (
        <div key={p.dataKey} style={{ color: p.color, marginBottom: 2 }}>{p.name}: {format(p.value)}</div>
      ))}
    </div>
  );
}
