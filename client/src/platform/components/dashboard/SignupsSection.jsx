// Sign-ups waiting section (GET /dashboard/signups, platform.signups.review).
import { Link } from 'react-router-dom';
import { useDashboardSection } from '../../hooks/useDashboardSection';
import { formatDateTime } from '../styles';
import { CYCLE_LABELS } from '../billingFormat';
import {
  SectionCard, Tile, TileGrid, Block, Rows,
} from './DashboardUi';
import { plural, muted, monoKey, linkStyle } from './dashboardFormat';

const SIGNUPS = '/platform/signups';

export default function SignupsSection({ title }) {
  const query = useDashboardSection('signups');
  return (
    <SectionCard
      title={title}
      subtitle="Website sign-ups waiting for a decision"
      action={<Link to={SIGNUPS} style={{ ...linkStyle, fontSize: 12 }}>Review sign-ups</Link>}
      query={query}
    >
      {(d) => (
        <>
          <TileGrid min={120}>
            <Tile label="Pending" value={d.counts.pending} to={SIGNUPS} color={d.counts.pending ? '#fbbf24' : undefined} />
            <Tile label="Being approved" value={d.counts.approving} to={SIGNUPS} />
            <Tile label="Approval failed" value={d.failed.length} to={SIGNUPS} color={d.failed.length ? '#f87171' : undefined} />
          </TileGrid>
          <Block title="Waiting longest" style={{ marginBottom: 14 }}>
            <Rows
              rows={d.oldestPending}
              empty="No sign-up is waiting."
              render={(s) => (
                <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
                  <span>
                    {s.companyName} <span style={monoKey}>{s.desiredKey}</span>
                    <div style={muted}>{s.planKey} · {CYCLE_LABELS[s.billingCycle] || s.billingCycle}</div>
                  </span>
                  <span style={{ ...muted, whiteSpace: 'nowrap', color: s.ageDays > 2 ? '#fbbf24' : undefined }}>
                    {s.ageDays === 0 ? 'today' : plural(s.ageDays, 'day')}
                  </span>
                </div>
              )}
            />
          </Block>
          {d.failed.length > 0 && (
            <Block title="Approval failed">
              <Rows
                rows={d.failed}
                render={(s) => (
                  <>
                    {s.companyName} <span style={monoKey}>{s.desiredKey}</span>
                    <div style={{ fontSize: 12, color: '#f87171' }}>
                      Step {s.approvalError.step || '—'}: {s.approvalError.message}
                    </div>
                    <div style={muted}>{formatDateTime(s.approvalError.at)} · approve again to resume</div>
                  </>
                )}
              />
            </Block>
          )}
        </>
      )}
    </SectionCard>
  );
}
