// Recent activity section (GET /dashboard/activity, platform.audit.view). The server
// leaves out billing entries unless the caller also holds platform.billing.view, and
// never sends an entry's before / after.
import { Link } from 'react-router-dom';
import { useDashboardSection } from '../../hooks/useDashboardSection';
import { formatDateTime } from '../styles';
import {
  SectionCard, Block, Rows,
} from './DashboardUi';
import { plural, muted, linkStyle } from './dashboardFormat';

const AUDIT = '/platform/audit';
const LOCKOUTS = `${AUDIT}?action=platformUser.otp_locked`;

export default function ActivitySection({ title }) {
  const query = useDashboardSection('activity');
  return (
    <SectionCard
      title={title}
      subtitle="The latest changes on the platform"
      action={<Link to={AUDIT} style={{ ...linkStyle, fontSize: 12 }}>Audit log</Link>}
      query={query}
    >
      {(d) => (
        <>
          <div style={{
            padding: '10px 12px', borderRadius: 8, marginBottom: 14, fontSize: 12,
            background: d.lockouts.count ? 'rgba(245,158,11,0.08)' : 'var(--surface2)',
            border: `1px solid ${d.lockouts.count ? 'rgba(245,158,11,0.25)' : 'var(--border)'}`,
          }}
          >
            {d.lockouts.count === 0 ? <span style={{ color: 'var(--text2)' }}>No sign-in lockouts in the last 7 days.</span> : (
              <>
                <Link to={LOCKOUTS} style={{ ...linkStyle, fontWeight: 600 }}>
                  {plural(d.lockouts.count, 'sign-in lockout')}
                </Link>
                <span style={{ color: 'var(--text2)' }}> in the last 7 days (too many wrong codes): </span>
                <span style={{ color: 'var(--text3)' }}>{d.lockouts.rows.map((r) => r.email).join(', ')}</span>
              </>
            )}
          </div>
          <Block title="Latest entries">
            <Rows
              rows={d.entries}
              empty="Nothing has happened yet."
              render={(e) => (
                <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
                  <span style={{ minWidth: 0, wordBreak: 'break-word' }}>
                    <span style={{ fontFamily: 'var(--mono)', fontSize: 12 }}>{e.action}</span>
                    <span style={muted}> · {e.targetType}{e.targetKey ? ` ${e.targetKey}` : ''}</span>
                    <div style={muted}>{e.actorEmail}</div>
                  </span>
                  <span style={{ ...muted, whiteSpace: 'nowrap' }}>{formatDateTime(e.createdAt)}</span>
                </div>
              )}
            />
          </Block>
          {d.billingHidden && <div style={{ ...muted, marginTop: 10 }}>Billing entries are left out: your role doesn&apos;t include billing.</div>}
        </>
      )}
    </SectionCard>
  );
}
