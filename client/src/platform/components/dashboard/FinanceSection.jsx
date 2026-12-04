// Revenue & billing section (GET /dashboard/finance, platform.billing.view).
// Every amount is per currency; different currencies are never added together.
// Company names come from invoices and subscriptions; a company links to its
// page only for callers who may also see companies (platform.tenants.view).
import { useState } from 'react';
import { Link } from 'react-router-dom';
import {
  BarChart, Bar, XAxis, YAxis, Tooltip, Legend, ResponsiveContainer,
} from 'recharts';
import Badge from '../../../components/ui/Badge';
import { useDashboardSection } from '../../hooks/useDashboardSection';
import { usePlatformCan } from '../../hooks/usePlatformPermission';
import { tableStyle, thStyle, tdStyle, inputStyle } from '../styles';
import {
  formatMoney, formatByCurrency, formatDay, CYCLE_LABELS,
} from '../billingFormat';
import {
  SectionCard, Tile, TileGrid, Block, Columns, Rows, CompanyLink, ChartTip,
} from './DashboardUi';
import { monthLabel, thisMonthRange, plural, muted, monoKey, linkStyle } from './dashboardFormat';

const DEFAULT_CURRENCY = 'AED';
const INVOICES = '/platform/billing/invoices';
const SUBSCRIPTIONS = '/platform/billing/subscriptions';
const STATUS_TILES = [['active', 'Active'], ['trialing', 'Trial'], ['past_due', 'Past due'], ['cancelled', 'Cancelled']];

const hasMoney = (map) => Object.values(map || {}).some((v) => v?.amount);
const countOf = (map) => Object.values(map || {}).reduce((n, v) => n + (v?.count || 0), 0);
const invoiceLink = (invoiceNo) => `${INVOICES}?q=${encodeURIComponent(invoiceNo)}`;
const num = { ...tdStyle, textAlign: 'right', whiteSpace: 'nowrap' };
const numTh = { ...thStyle, textAlign: 'right' };

export default function FinanceSection({ title }) {
  const can = usePlatformCan();
  const canOpen = can('platform.tenants.view');
  const query = useDashboardSection('finance');
  const [picked, setPicked] = useState(null);
  const currencies = query.data?.currencies || [];
  const currency = picked || (currencies.includes(DEFAULT_CURRENCY) || !currencies.length ? DEFAULT_CURRENCY : currencies[0]);

  const action = currencies.length > 1 && (
    <label style={{ ...muted, display: 'inline-flex', gap: 6, alignItems: 'center' }}>
      Charts in
      <select value={currency} onChange={(e) => setPicked(e.target.value)} style={{ ...inputStyle, width: 90, height: 30 }}>
        {currencies.map((c) => <option key={c} value={c}>{c}</option>)}
      </select>
    </label>
  );

  return (
    <SectionCard title={title} subtitle="Revenue, receivables and subscriptions. Amounts per currency; MRR is after discount, before VAT" action={action} query={query}>
      {(d) => {
        const k = d.kpis;
        const month = thisMonthRange();
        const company = (row) => <CompanyLink tenantKey={row.tenantKey} label={row.companyName} canOpen={canOpen} />;
        const chart = d.monthly.map((m) => ({
          label: monthLabel(m.month),
          invoiced: m.invoiced[currency]?.amount || 0,
          collected: m.collected[currency]?.amount || 0,
        }));
        const s = d.subscriptions;
        return (
          <>
            <TileGrid min={170}>
              <Tile label="MRR" value={formatByCurrency(k.mrr.thisMonth)} sub={`Last month (est.) ${formatByCurrency(k.mrr.lastMonth)}`} to={`${SUBSCRIPTIONS}?status=active`} />
              <Tile label="ARR" value={formatByCurrency(k.arr.thisMonth)} sub={`Last month (est.) ${formatByCurrency(k.arr.lastMonth)}`} />
              <Tile
                label="Outstanding"
                value={formatByCurrency(k.outstanding.thisMonth)}
                sub={`${plural(countOf(k.outstanding.thisMonth), 'invoice')} · end of last month ${formatByCurrency(k.outstanding.lastMonth)}`}
                to={`${INVOICES}?filter=open`}
              />
              <Tile
                label="Overdue"
                value={formatByCurrency(k.overdue.thisMonth)}
                sub={`${plural(countOf(k.overdue.thisMonth), 'invoice')} · end of last month ${formatByCurrency(k.overdue.lastMonth)}`}
                color={hasMoney(k.overdue.thisMonth) ? '#f87171' : undefined}
                to={`${INVOICES}?filter=overdue`}
              />
              <Tile
                label="Invoiced this month"
                value={formatByCurrency(k.invoiced.thisMonth)}
                sub={`Last month ${formatByCurrency(k.invoiced.lastMonth)}`}
                to={`${INVOICES}?from=${month.from}&to=${month.to}`}
              />
              <Tile label="Collected this month" value={formatByCurrency(k.collected.thisMonth)} sub={`Last month ${formatByCurrency(k.collected.lastMonth)}`} />
            </TileGrid>

            <TileGrid min={120}>
              {STATUS_TILES.map(([key, label]) => (
                <Tile
                  key={key}
                  label={label}
                  value={s.byStatus[key] || 0}
                  to={`${SUBSCRIPTIONS}?status=${key}`}
                  color={key === 'past_due' && s.byStatus.past_due ? '#fbbf24' : undefined}
                />
              ))}
              <Tile label="Suspended by billing" value={s.suspendedForNonPayment.length} color={s.suspendedForNonPayment.length ? '#f87171' : undefined} />
            </TileGrid>

            <Columns min={320}>
              <Block title={`Invoiced and collected per month (${currency})`}>
                <div style={{ overflowX: 'auto' }}>
                  <div style={{ minWidth: 420 }}>
                    <ResponsiveContainer width="100%" height={200}>
                      <BarChart data={chart} margin={{ top: 4, right: 0, bottom: 0, left: 0 }}>
                        <XAxis dataKey="label" tick={{ fill: '#555c70', fontSize: 11 }} axisLine={false} tickLine={false} />
                        <YAxis tickFormatter={(v) => (v >= 1000 ? `${Math.round(v / 1000)}k` : v)} tick={{ fill: '#555c70', fontSize: 10 }} axisLine={false} tickLine={false} />
                        <Tooltip content={<ChartTip format={(v) => formatMoney(v, currency)} />} cursor={{ fill: 'rgba(79,142,247,0.06)' }} />
                        <Legend wrapperStyle={{ fontSize: 11 }} />
                        <Bar dataKey="invoiced" name="Invoiced" fill="#4f8ef7" radius={[4, 4, 0, 0]} />
                        <Bar dataKey="collected" name="Collected" fill="#1DB388" radius={[4, 4, 0, 0]} />
                      </BarChart>
                    </ResponsiveContainer>
                  </div>
                </div>
              </Block>
              <Block title="Receivables aging" action={<Link to={`${INVOICES}?filter=open`} style={{ ...linkStyle, textTransform: 'none', letterSpacing: 0 }}>Open invoices</Link>}>
                <table style={tableStyle}>
                  <tbody>
                    {d.agingBuckets.map((b) => (
                      <tr key={b.key}>
                        <td style={{ ...tdStyle, color: 'var(--text2)' }}>{b.label}{b.key !== 'notDue' && ' past due'}</td>
                        <td style={{ ...num, color: b.key !== 'notDue' && hasMoney(d.aging[b.key]) ? '#f87171' : undefined }}>
                          {formatByCurrency(d.aging[b.key])}
                          <div style={muted}>{plural(countOf(d.aging[b.key]), 'invoice')}</div>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </Block>
            </Columns>

            <Block title="Most overdue invoices" count={d.mostOverdue.length} action={<Link to={`${INVOICES}?filter=overdue`} style={{ ...linkStyle, textTransform: 'none', letterSpacing: 0 }}>All overdue</Link>} style={{ marginBottom: 16 }}>
              {d.mostOverdue.length === 0 ? <div style={muted}>No invoice is overdue.</div> : (
                <div style={{ overflowX: 'auto' }}>
                  <table style={{ ...tableStyle, minWidth: 560 }}>
                    <thead>
                      <tr>
                        <th style={thStyle}>Invoice</th>
                        <th style={thStyle}>Company</th>
                        <th style={numTh}>Balance</th>
                        <th style={thStyle}>Due</th>
                        <th style={numTh}>Days overdue</th>
                      </tr>
                    </thead>
                    <tbody>
                      {d.mostOverdue.map((inv) => (
                        <tr key={inv._id}>
                          <td style={tdStyle}><Link to={invoiceLink(inv.invoiceNo)} style={{ ...linkStyle, fontFamily: 'var(--mono)', fontSize: 12 }}>{inv.invoiceNo}</Link></td>
                          <td style={tdStyle}>{company(inv)}<div style={monoKey}>{inv.tenantKey}</div></td>
                          <td style={num}>{formatMoney(inv.balance, inv.currency)}</td>
                          <td style={{ ...tdStyle, whiteSpace: 'nowrap' }}>{formatDay(inv.dueDate)}</td>
                          <td style={{ ...num, color: inv.daysOverdue > 30 ? '#f87171' : '#fbbf24' }}>{inv.daysOverdue}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </Block>

            <Columns>
              <Block title="Trials ending in 14 days" count={s.trialsEnding.length}>
                <Rows rows={s.trialsEnding} empty="None." render={(r) => <>{company(r)} <span style={muted}>· {r.planName} · ends {formatDay(r.trialEndsAt)}</span></>} />
              </Block>
              <Block title="Cancelling at period end" count={s.cancellingAtPeriodEnd.length}>
                <Rows rows={s.cancellingAtPeriodEnd} empty="None." render={(r) => <>{company(r)} <span style={muted}>· {r.planName} · ends {formatDay(r.currentPeriodEnd)}</span></>} />
              </Block>
              <Block title="Plan changes at renewal" count={s.pendingChanges.length}>
                <Rows
                  rows={s.pendingChanges}
                  empty="None."
                  render={(r) => (
                    <>
                      {company(r)}
                      <div style={muted}>
                        {r.from.planName} ({CYCLE_LABELS[r.from.billingCycle]}) → {r.to.planKey} ({CYCLE_LABELS[r.to.billingCycle]}) on {formatDay(r.at)}
                      </div>
                    </>
                  )}
                />
              </Block>
              <Block title="Suspended for non-payment" count={s.suspendedForNonPayment.length}>
                <Rows rows={s.suspendedForNonPayment} empty="None." render={(r) => <>{company(r)} <span style={monoKey}>{r.tenantKey}</span></>} />
              </Block>
            </Columns>

            <Columns min={320}>
              <Block title="Invoices due in the next 30 days" count={d.upcomingInvoices.length}>
                <Rows
                  rows={d.upcomingInvoices.slice(0, 15)}
                  empty="None due."
                  render={(r) => (
                    <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
                      <span>{company(r)} <span style={muted}>· {r.planName} · {CYCLE_LABELS[r.billingCycle]}</span>{r.trialEnd && <> <Badge variant="info">Trial ends</Badge></>}</span>
                      <span style={{ ...muted, whiteSpace: 'nowrap' }}>{formatDay(r.date)}</span>
                    </div>
                  )}
                />
                {d.upcomingInvoices.length > 15 && <div style={{ ...muted, marginTop: 6 }}>and {d.upcomingInvoices.length - 15} more</div>}
              </Block>
              <Block title="Plan mix">
                {d.planMix.length === 0 ? <div style={muted}>No live subscription.</div> : (
                  <table style={tableStyle}>
                    <thead>
                      <tr>
                        <th style={thStyle}>Plan</th>
                        <th style={numTh}>Live</th>
                        <th style={numTh}>MRR</th>
                      </tr>
                    </thead>
                    <tbody>
                      {d.planMix.map((p) => (
                        <tr key={p.planKey}>
                          <td style={tdStyle}>{p.planName}<div style={monoKey}>{p.planKey}</div></td>
                          <td style={num}>{p.live}</td>
                          <td style={num}>{formatByCurrency(p.mrr)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                )}
              </Block>
            </Columns>

            <Columns min={320}>
              <Block title="Invoice emails that failed" count={d.emailFailures.count}>
                <Rows
                  rows={d.emailFailures.rows}
                  empty="Every invoice email went out."
                  render={(r) => (
                    <>
                      <Link to={invoiceLink(r.invoiceNo)} style={{ ...linkStyle, fontFamily: 'var(--mono)', fontSize: 12 }}>{r.invoiceNo}</Link>
                      {' '}{company(r)} <span style={muted}>· issued {formatDay(r.issueDate)}</span>
                      <div style={{ fontSize: 12, color: '#f87171' }}>{r.emailError}</div>
                    </>
                  )}
                />
                {d.emailFailures.count > d.emailFailures.rows.length && (
                  <div style={{ ...muted, marginTop: 6 }}>Showing the newest {d.emailFailures.rows.length}.</div>
                )}
              </Block>
              <Block title="VAT invoiced per quarter">
                <table style={tableStyle}>
                  <thead>
                    <tr>
                      <th style={thStyle}>Quarter</th>
                      <th style={numTh}>VAT</th>
                    </tr>
                  </thead>
                  <tbody>
                    {[...d.vatByQuarter].reverse().map((q, i) => (
                      <tr key={q.quarter}>
                        <td style={tdStyle}>{q.quarter.replace('-', ' ')}{i === 0 && <span style={muted}> (to date)</span>}</td>
                        <td style={num}>{formatByCurrency(q.vat)}<div style={muted}>{plural(countOf(q.vat), 'invoice')}</div></td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </Block>
            </Columns>
          </>
        );
      }}
    </SectionCard>
  );
}
