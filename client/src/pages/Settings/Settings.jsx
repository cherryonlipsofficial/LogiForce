import { useSearchParams } from 'react-router-dom';
import PermissionGate from '../../components/ui/PermissionGate';
import CompanyPanel from '../../components/settings/CompanyPanel';
import SubscriptionPanel from '../../components/settings/SubscriptionPanel';

const TABS = [
  { key: 'company', label: 'Company' },
  { key: 'subscription', label: 'Subscription & billing' },
];

const Settings = () => {
  // The tab lives in the URL (?tab=subscription) so a reload or a link keeps it.
  const [searchParams, setSearchParams] = useSearchParams();
  const tab = TABS.some((t) => t.key === searchParams.get('tab')) ? searchParams.get('tab') : 'company';

  const selectTab = (key) => {
    const next = new URLSearchParams(searchParams);
    if (key === 'company') next.delete('tab');
    else next.set('tab', key);
    setSearchParams(next, { replace: true });
  };

  return (
    <PermissionGate permission="settings.manage">
      <div
        role="tablist"
        aria-label="Settings"
        style={{
          display: 'flex', borderBottom: '1px solid var(--border)', marginBottom: 16, overflowX: 'auto',
        }}
      >
        {TABS.map((t) => {
          const active = tab === t.key;
          return (
            <button
              key={t.key}
              type="button"
              role="tab"
              aria-selected={active}
              onClick={() => selectTab(t.key)}
              style={{
                padding: '12px 20px',
                fontSize: 13,
                fontWeight: active ? 600 : 400,
                color: active ? 'var(--accent)' : 'var(--text3)',
                background: 'transparent',
                border: 'none',
                borderBottom: active ? '2px solid var(--accent)' : '2px solid transparent',
                cursor: 'pointer',
                whiteSpace: 'nowrap',
                transition: 'all .15s',
              }}
            >
              {t.label}
            </button>
          );
        })}
      </div>
      {tab === 'company' ? <CompanyPanel /> : <SubscriptionPanel />}
    </PermissionGate>
  );
};

export default Settings;
