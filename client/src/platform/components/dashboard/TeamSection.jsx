// Platform team section (GET /dashboard/team, platform.users.view).
import { Link } from 'react-router-dom';
import { useDashboardSection } from '../../hooks/useDashboardSection';
import { formatDate } from '../styles';
import {
  SectionCard, Tile, TileGrid, Block, Rows,
} from './DashboardUi';
import { muted, linkStyle } from './dashboardFormat';

const USERS = '/platform/users';

export default function TeamSection({ title }) {
  const query = useDashboardSection('team');
  return (
    <SectionCard
      title={title}
      subtitle="LogiForce staff with access to this console"
      action={<Link to={USERS} style={{ ...linkStyle, fontSize: 12 }}>Platform users</Link>}
      query={query}
    >
      {(d) => (
        <>
          <TileGrid min={120}>
            <Tile label="Active" value={d.active} to={USERS} />
            <Tile label="Invites open" value={d.pendingInvites.count} to={USERS} color={d.pendingInvites.count ? '#fbbf24' : undefined} />
            <Tile label="Deactivated" value={d.deactivated} to={USERS} />
          </TileGrid>
          <Block title="Active users by role" style={{ marginBottom: 14 }}>
            <Rows
              rows={d.byRole}
              empty="No platform role yet."
              render={(r) => (
                <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8 }}>
                  <span>{r.roleName}</span>
                  <span style={{ color: r.active ? 'var(--text)' : 'var(--text3)' }}>{r.active}</span>
                </div>
              )}
            />
          </Block>
          {d.pendingInvites.count > 0 && (
            <Block title="Invites not accepted yet">
              <Rows
                rows={d.pendingInvites.rows}
                render={(u) => (
                  <>
                    {u.name} <span style={muted}>· {u.email}</span>
                    <div style={muted}>{u.roleName} · invited {formatDate(u.invitedAt)}</div>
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
