// Company usage section (GET /dashboard/usage, platform.tenants.usage). Counts only, no money.
// The server reads every active company's database and keeps the result for 5 minutes;
// Refresh asks it to read again (?refresh=1).
import { useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import toast from 'react-hot-toast';
import Badge from '../../../components/ui/Badge';
import Btn from '../../../components/ui/Btn';
import { getDashboardSection } from '../../api/platformApi';
import { platformErrorMessage } from '../../api/platformAxios';
import { useDashboardSection, dashboardQueryKey } from '../../hooks/useDashboardSection';
import { usePlatformCan } from '../../hooks/usePlatformPermission';
import {
  tableStyle, thStyle, tdStyle, formatDateTime,
} from '../styles';
import {
  SectionCard, CompanyLink,
} from './DashboardUi';
import { ago, plural, muted, monoKey } from './dashboardFormat';

const FLAGS = {
  unreadable: ['danger', 'Couldn\'t read'],
  near_user_limit: ['warning', 'Near user limit'],
  no_recent_sign_in: ['warning', 'No sign-in for 30 days'],
  admin_never_signed_in: ['info', 'Admin never signed in'],
};
const num = { ...tdStyle, textAlign: 'right', whiteSpace: 'nowrap' };
const numTh = { ...thStyle, textAlign: 'right' };

export default function UsageSection({ title }) {
  const can = usePlatformCan();
  const canOpen = can('platform.tenants.view');
  const query = useDashboardSection('usage');
  const queryClient = useQueryClient();
  const [onlyFlagged, setOnlyFlagged] = useState(false);
  const [refreshing, setRefreshing] = useState(false);

  const refresh = async () => {
    setRefreshing(true);
    try {
      await queryClient.fetchQuery({
        queryKey: dashboardQueryKey('usage'),
        queryFn: () => getDashboardSection('usage', { refresh: 1 }),
        staleTime: 0,
      });
    } catch (err) {
      toast.error(platformErrorMessage(err, 'Could not refresh usage'));
    } finally {
      setRefreshing(false);
    }
  };

  const action = query.data && (
    <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
      <span style={muted}>As of {formatDateTime(query.data.generatedAt)}</span>
      <Btn small disabled={refreshing} onClick={refresh}>{refreshing ? 'Reading…' : 'Refresh'}</Btn>
    </div>
  );

  return (
    <SectionCard
      title={title}
      subtitle="Each active company's users, drivers, clients and suppliers, and when its users last signed in"
      action={action}
      query={query}
    >
      {(d) => {
        const flagged = d.rows.filter((r) => r.flags.length);
        const rows = onlyFlagged ? flagged : d.rows;
        if (d.rows.length === 0) return <div style={muted}>No active company yet.</div>;
        return (
          <>
            <div style={{ display: 'flex', gap: 12, alignItems: 'center', flexWrap: 'wrap', marginBottom: 10 }}>
              <label style={{ ...muted, display: 'inline-flex', gap: 6, alignItems: 'center', cursor: 'pointer', whiteSpace: 'nowrap' }}>
                <input type="checkbox" style={{ width: 'auto', margin: 0 }} checked={onlyFlagged} onChange={(e) => setOnlyFlagged(e.target.checked)} />
                Only flagged ({flagged.length})
              </label>
              {d.totals.unreadable > 0 && (
                <span style={{ fontSize: 12, color: '#f87171' }}>
                  {plural(d.totals.unreadable, 'company', 'companies')} couldn&apos;t be read; totals leave them out.
                </span>
              )}
            </div>
            <div style={{ overflowX: 'auto' }}>
              <table style={{ ...tableStyle, minWidth: 760 }}>
                <thead>
                  <tr>
                    <th style={thStyle}>Company</th>
                    <th style={numTh}>Users</th>
                    <th style={numTh}>Drivers</th>
                    <th style={numTh}>Clients</th>
                    <th style={numTh}>Suppliers</th>
                    <th style={thStyle}>Last sign-in</th>
                    <th style={thStyle}>Flags</th>
                  </tr>
                </thead>
                <tbody>
                  {rows.length === 0 && (
                    <tr><td style={{ ...tdStyle, ...muted }} colSpan={7}>No company is flagged.</td></tr>
                  )}
                  {rows.map((r) => (
                    <tr key={r.key}>
                      <td style={tdStyle}>
                        <CompanyLink tenantKey={r.key} label={r.name} canOpen={canOpen} />
                        <div style={monoKey}>{r.key}</div>
                      </td>
                      {r.readable ? (
                        <>
                          <td style={num}>
                            {r.users.active}
                            <span style={{ color: 'var(--text3)' }}> / {r.users.limit ?? '∞'}</span>
                          </td>
                          <td style={num}>{r.drivers}</td>
                          <td style={num}>{r.clients}</td>
                          <td style={num}>{r.suppliers}</td>
                          <td style={{ ...tdStyle, whiteSpace: 'nowrap' }}>
                            {ago(r.lastSignInAt)}
                            <div style={muted}>
                              {r.admins?.everSignedIn ? 'An admin has signed in' : 'No admin has signed in'}
                            </div>
                          </td>
                        </>
                      ) : (
                        <td style={{ ...tdStyle, color: '#f87171' }} colSpan={5}>Couldn&apos;t read this company&apos;s database. Try Refresh.</td>
                      )}
                      <td style={tdStyle}>
                        <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap' }}>
                          {r.flags.map((f) => <Badge key={f} variant={FLAGS[f]?.[0] || 'default'}>{FLAGS[f]?.[1] || f}</Badge>)}
                        </div>
                      </td>
                    </tr>
                  ))}
                  <tr>
                    <td style={{ ...tdStyle, fontWeight: 600 }}>Total ({plural(d.totals.companies - d.totals.unreadable, 'company', 'companies')})</td>
                    <td style={{ ...num, fontWeight: 600 }}>{d.totals.users}</td>
                    <td style={{ ...num, fontWeight: 600 }}>{d.totals.drivers}</td>
                    <td style={{ ...num, fontWeight: 600 }}>{d.totals.clients}</td>
                    <td style={{ ...num, fontWeight: 600 }}>{d.totals.suppliers}</td>
                    <td style={tdStyle} colSpan={2} />
                  </tr>
                </tbody>
              </table>
            </div>
          </>
        );
      }}
    </SectionCard>
  );
}
