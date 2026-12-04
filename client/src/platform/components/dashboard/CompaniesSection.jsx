// Companies section (GET /dashboard/companies, platform.tenants.view). No money anywhere.
import { Link } from 'react-router-dom';
import {
  BarChart, Bar, XAxis, YAxis, Tooltip, ResponsiveContainer,
} from 'recharts';
import Badge from '../../../components/ui/Badge';
import TenantStatusBadge from '../TenantStatusBadge';
import { useDashboardSection } from '../../hooks/useDashboardSection';
import { formatDate, formatDateTime } from '../styles';
import {
  SectionCard, Tile, TileGrid, Block, Columns, Rows, CompanyLink, StandingBadge, ChartTip,
} from './DashboardUi';
import { monthLabel, ago, plural, muted, monoKey, linkStyle } from './dashboardFormat';

const STATUS_TILES = [
  ['active', 'Active'], ['provisioning', 'Provisioning'], ['suspended', 'Suspended'], ['archived', 'Archived'],
];
const STANDING_LABELS = {
  none: 'No subscription', trialing: 'Trial', active: 'Active', past_due: 'Past due', cancelled: 'Cancelled',
};

export default function CompaniesSection({ title }) {
  const query = useDashboardSection('companies');
  return (
    <SectionCard title={title} subtitle="Every company on LogiForce, and the ones that need a look" query={query}>
      {(d) => {
        const attention = d.attention.provisioningFailed.length + d.attention.provisioningStuck.length + d.attention.suspended.length;
        const diff = d.newThisMonth - d.newLastMonth;
        return (
          <>
            <TileGrid>
              {STATUS_TILES.map(([key, label]) => (
                <Tile
                  key={key}
                  label={label}
                  value={d.counts[key] || 0}
                  to={`/platform/companies?status=${key}`}
                  color={key === 'suspended' && d.counts.suspended ? '#fbbf24' : undefined}
                />
              ))}
              <Tile
                label="New this month"
                value={d.newThisMonth}
                sub={`Last month ${d.newLastMonth}${diff ? ` (${diff > 0 ? '+' : ''}${diff})` : ''}`}
              />
            </TileGrid>

            {d.standing && (
              <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center', marginBottom: 16 }}>
                <span style={muted}>Subscriptions:</span>
                {Object.entries(STANDING_LABELS).map(([key, label]) => (
                  <Badge key={key} variant={key === 'past_due' && d.standing[key] ? 'warning' : 'default'}>{label} {d.standing[key] || 0}</Badge>
                ))}
                {d.standing.suspendedForNonPayment > 0 && (
                  <Badge variant="danger">Suspended by billing {d.standing.suspendedForNonPayment}</Badge>
                )}
              </div>
            )}

            <Columns>
              <Block title="New companies per month">
                <div style={{ overflowX: 'auto' }}>
                  <div style={{ minWidth: 360 }}>
                    <ResponsiveContainer width="100%" height={180}>
                      <BarChart data={d.newPerMonth.map((m) => ({ ...m, label: monthLabel(m.month) }))} margin={{ top: 4, right: 0, bottom: 0, left: -20 }}>
                        <XAxis dataKey="label" tick={{ fill: '#555c70', fontSize: 11 }} axisLine={false} tickLine={false} />
                        <YAxis allowDecimals={false} tick={{ fill: '#555c70', fontSize: 10 }} axisLine={false} tickLine={false} />
                        <Tooltip content={<ChartTip />} cursor={{ fill: 'rgba(79,142,247,0.06)' }} />
                        <Bar dataKey="count" name="New companies" fill="#4f8ef7" radius={[4, 4, 0, 0]} />
                      </BarChart>
                    </ResponsiveContainer>
                  </div>
                </div>
              </Block>
              <Block title="Needs attention" count={attention}>
                {attention === 0 ? <div style={muted}>Nothing needs attention.</div> : (
                  <>
                    <Rows
                      rows={d.attention.provisioningFailed}
                      render={(t) => (
                        <>
                          <div style={{ display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' }}>
                            <Badge variant="danger">Set-up failed</Badge>
                            <CompanyLink tenantKey={t.key} label={t.name} canOpen />
                            <span style={monoKey}>{t.key}</span>
                          </div>
                          <div style={{ ...muted, marginTop: 4 }}>
                            Step <b>{t.error.step || '—'}</b>: {t.error.message} · {formatDateTime(t.error.at)}
                          </div>
                        </>
                      )}
                    />
                    <Rows
                      rows={d.attention.provisioningStuck}
                      render={(t) => (
                        <div style={{ display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' }}>
                          <Badge variant="warning">Set-up stalled</Badge>
                          <CompanyLink tenantKey={t.key} label={t.name} canOpen />
                          <span style={muted}>started {formatDateTime(t.startedAt)}</span>
                        </div>
                      )}
                    />
                    <Rows
                      rows={d.attention.suspended}
                      render={(t) => (
                        <div style={{ display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' }}>
                          <TenantStatusBadge status="suspended" />
                          <CompanyLink tenantKey={t.key} label={t.name} canOpen />
                          <StandingBadge subscription={t.subscription} />
                          <span style={muted}>since {ago(t.updatedAt)}</span>
                        </div>
                      )}
                    />
                  </>
                )}
              </Block>
            </Columns>

            <Columns>
              <Block title="Module adoption" count={`${plural(d.activeCompanies, 'active company', 'active companies')}`}>
                {d.activeCompanies === 0 ? <div style={muted}>No active company yet.</div> : (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                    {d.moduleAdoption.filter((m) => m.companies > 0).map((m) => {
                      const pct = Math.round((m.companies / d.activeCompanies) * 100);
                      return (
                        <div key={m.module}>
                          <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 12, marginBottom: 4 }}>
                            <span style={{ color: 'var(--text2)' }}>{m.module}</span>
                            <span style={{ color: 'var(--text3)' }}>{m.companies} · {pct}%</span>
                          </div>
                          <div style={{ height: 5, borderRadius: 3, background: 'var(--surface3)' }}>
                            <div style={{ height: 5, borderRadius: 3, width: `${pct}%`, background: '#4f8ef7' }} />
                          </div>
                        </div>
                      );
                    })}
                    {d.moduleAdoption.some((m) => m.companies === 0) && (
                      <div style={muted}>
                        No active company uses: {d.moduleAdoption.filter((m) => m.companies === 0).map((m) => m.module).join(', ')}
                      </div>
                    )}
                  </div>
                )}
              </Block>
              <Block title="Newest companies" action={<Link to="/platform/companies" style={{ ...linkStyle, textTransform: 'none', letterSpacing: 0 }}>All companies</Link>}>
                <Rows
                  rows={d.newest}
                  empty="No company has been created yet."
                  render={(t) => (
                    <>
                      <div style={{ display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' }}>
                        <CompanyLink tenantKey={t.key} label={t.name} canOpen />
                        <TenantStatusBadge status={t.status} />
                        <StandingBadge subscription={t.subscription} />
                      </div>
                      <div style={{ ...muted, marginTop: 2 }}>
                        <span style={{ fontFamily: 'var(--mono)' }}>{t.key}</span> · created {formatDate(t.createdAt)}
                        {t.status === 'active' && <> · <a href={t.url} target="_blank" rel="noreferrer" style={linkStyle}>open</a></>}
                      </div>
                    </>
                  )}
                />
              </Block>
            </Columns>
          </>
        );
      }}
    </SectionCard>
  );
}
