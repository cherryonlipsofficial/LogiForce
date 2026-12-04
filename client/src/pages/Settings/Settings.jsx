import PermissionGate from '../../components/ui/PermissionGate';
import CompanyPanel from '../../components/settings/CompanyPanel';
import SubscriptionPanel from '../../components/settings/SubscriptionPanel';

const Settings = () => {
  return (
    <PermissionGate permission="settings.manage">
      <CompanyPanel />
      <SubscriptionPanel />
    </PermissionGate>
  );
};

export default Settings;
