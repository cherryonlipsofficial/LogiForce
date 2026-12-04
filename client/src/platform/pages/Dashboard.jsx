import PageHeader from '../../components/ui/PageHeader';
import { useBreakpoint } from '../../hooks/useBreakpoint';
import { usePlatformAuth } from '../auth/platformAuthContext';
import { usePlatformCan } from '../hooks/usePlatformPermission';
import { DASHBOARD_SECTIONS } from '../components/dashboardSections';

// Everyone's landing page. Shows the sections the user's platform role allows;
// each loads, fails and retries on its own.
export default function Dashboard() {
  const can = usePlatformCan();
  const { user } = usePlatformAuth();
  const { isDesktop } = useBreakpoint();
  const sections = DASHBOARD_SECTIONS.filter((s) => can(s.permission));

  if (sections.length === 0) {
    return (
      <div style={{ fontSize: 13, color: 'var(--text2)' }}>
        Your platform role gives you no access to any page yet. Ask a Platform Owner.
      </div>
    );
  }
  return (
    <div>
      <PageHeader title="Dashboard" subtitle={`Signed in as ${user?.roleName || user?.roleKey || 'platform user'}`} />
      <div style={{ display: 'grid', gridTemplateColumns: isDesktop ? 'repeat(2, minmax(0, 1fr))' : 'minmax(0, 1fr)', gap: 16 }}>
        {sections.map((section) => {
          const Section = section.component;
          return (
            <div key={section.key} style={{ gridColumn: section.wide ? '1 / -1' : 'auto', minWidth: 0 }}>
              <Section title={section.title} />
            </div>
          );
        })}
      </div>
    </div>
  );
}
