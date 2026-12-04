import { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useForm } from 'react-hook-form';
import toast from 'react-hot-toast';
import PermissionGate from '../../components/ui/PermissionGate';
import SidePanel from '../../components/ui/SidePanel';
import Avatar from '../../components/ui/Avatar';
import StatusBadge from '../../components/ui/StatusBadge';
import Badge from '../../components/ui/Badge';
import SectionHeader from '../../components/ui/SectionHeader';
import Btn from '../../components/ui/Btn';
import Modal from '../../components/ui/Modal';
import LoadingSpinner from '../../components/ui/LoadingSpinner';
import { useNavigate } from 'react-router-dom';
import { getDriver, getDriverLedger, exportDriverLedger, updateDriver, getDriverDocuments, uploadDriverDocument, fetchDocumentFile, getDocumentDirectUrl, getStatusSummary, getDriverHistory, activateDriver, deleteDriver, getActiveGuarantee, getDriverFinancialSummary } from '../../api/driversApi';
import PassportSubmissionField from '../../components/drivers/PassportSubmissionField';
import GuaranteePassportCard from '../../components/drivers/GuaranteePassportCard';
import { getProjects } from '../../api/projectsApi';
import { getVehicle, getCurrentDriverVehicle, getDriverVehicleHistory } from '../../api/vehiclesApi';
import { getSimCard, getDriverSimHistory } from '../../api/simcardsApi';
import DriverStatusBanner from '../../components/drivers/DriverStatusBanner';
import ChangeStatusModalNew from '../../components/drivers/ChangeStatusModal';
import DriverHistoryTab from '../../components/drivers/DriverHistoryTab';
import { useAuth } from '../../context/AuthContext';
import { usePermission } from '../../hooks/usePermission';
import { useBreakpoint } from '../../hooks/useBreakpoint';
import { useFormatters } from '../../hooks/useFormatters';
import { downloadBlob } from '../../utils/downloadBlob';

const DOC_TYPES = [
  { value: 'emirates_id', label: 'Emirates ID' },
  { value: 'passport', label: 'Passport' },
  { value: 'visa', label: 'UAE Residence Visa' },
  { value: 'labour_card', label: 'Labour Card' },
  { value: 'driving_licence', label: 'UAE Driving Licence' },
  { value: 'mulkiya', label: 'Mulkiya (Vehicle Reg.)' },
];

const tabs = ['profile', 'financial', 'documents', 'history'];

const formatDate = (val) => {
  if (!val) return '—';
  const d = new Date(val);
  if (isNaN(d)) return '—';
  return d.toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' });
};

const getExpiryStatus = (dateVal) => {
  if (!dateVal) return 'default';
  const now = new Date();
  const exp = new Date(dateVal);
  if (exp < now) return 'danger';
  const sixtyDays = new Date();
  sixtyDays.setDate(sixtyDays.getDate() + 60);
  if (exp < sixtyDays) return 'warning';
  return 'success';
};

const EyeIcon = () => (
  <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
    <path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z" />
    <circle cx="12" cy="12" r="3" />
  </svg>
);

const DriverDetail = ({ driver, onClose }) => {
  const { isMobile, isTablet } = useBreakpoint();
  const { n } = useFormatters();
  const { hasPermission } = useAuth();
  const canForceStatus = hasPermission('drivers.force_status');
  const canEditActive = usePermission('drivers.edit_active');
  const [tab, setTab] = useState('profile');
  const [showEdit, setShowEdit] = useState(false);
  const [showStatusChange, setShowStatusChange] = useState(false);
  const [changeStatusOpen, setChangeStatusOpen] = useState(false);
  const [changeStatusPreset, setChangeStatusPreset] = useState(null);
  const [viewingFile, setViewingFile] = useState(null); // { blobUrl, contentType, fileName }
  const [activating, setActivating] = useState(false);
  const [showActivateConfirm, setShowActivateConfirm] = useState(false);
  const [showDeleteConfirm, setShowDeleteConfirm] = useState(false);
  const [deleting, setDeleting] = useState(false);

  const handleViewFile = async (fileKey, fileUrl) => {
    const extFromName = (name) => {
      if (!name) return '';
      const m = name.split(/[?#]/)[0].match(/\.([a-z0-9]+)$/i);
      return m ? m[1].toLowerCase() : '';
    };
    const typeFromExt = (ext) => {
      if (!ext) return 'application/octet-stream';
      if (ext === 'pdf') return 'application/pdf';
      if (ext === 'jpg' || ext === 'jpeg') return 'image/jpeg';
      if (ext === 'png') return 'image/png';
      if (ext === 'webp') return 'image/webp';
      if (ext === 'gif') return 'image/gif';
      return `image/${ext}`;
    };
    try {
      setViewingFile({ loading: true, fileName: fileKey });
      if (fileUrl) {
        const ext = extFromName(fileUrl) || extFromName(fileKey);
        setViewingFile({
          blobUrl: fileUrl,
          openUrl: fileUrl,
          contentType: typeFromExt(ext),
          fileName: fileKey,
          isDirect: true,
        });
        return;
      }
      const res = await fetchDocumentFile(fileKey);
      const ext = extFromName(fileKey);
      // Trust the file extension over response headers — the server sometimes
      // stores docs without a contentType and returns application/octet-stream,
      // which with nosniff makes browsers refuse to render the image.
      const contentType = typeFromExt(ext);
      // res.data is an ArrayBuffer; reject empty bodies (e.g. mishandled 304)
      // up front so the user sees a real error instead of a blank preview.
      if (!res.data || !res.data.byteLength) {
        throw new Error('Empty document body');
      }
      const typedBlob = new Blob([res.data], { type: contentType });
      const blobUrl = URL.createObjectURL(typedBlob);
      setViewingFile({
        blobUrl,
        openUrl: blobUrl,
        contentType,
        fileName: fileKey,
        isDirect: false,
      });
    } catch {
      setViewingFile(null);
      toast.error('Failed to load document');
    }
  };

  const handleDownloadFile = () => {
    if (!viewingFile) return;
    const a = document.createElement('a');
    a.href = viewingFile.blobUrl;
    a.download = viewingFile.fileName;
    a.click();
  };
  const queryClient = useQueryClient();
  const navigate = useNavigate();

  const driverId = driver._id || driver.id;

  // Fetch fresh driver data so the view updates after actions (activate, status change, etc.)
  const { data: freshDriverData } = useQuery({
    queryKey: ['driver', driverId],
    queryFn: () => getDriver(driverId),
    initialData: { data: driver },
  });
  const d = freshDriverData?.data || driver;
  const driverName = d.fullName || d.name || '';
  const driverClient = d.clientId?.name || d.client || '';
  const driverSupplier = d.supplierId?.name || d.supplier || '';
  const driverProject = d.projectId?.name || d.project || '';
  const initials = driverName
    ? driverName.split(' ').map((n) => n[0]).join('').toUpperCase()
    : '??';

  const { data: ledgerData, isLoading: ledgerLoading } = useQuery({
    queryKey: ['driverLedger', driverId],
    queryFn: () => getDriverLedger(driverId),
    enabled: tab === 'financial',
  });

  const { data: financialSummaryData } = useQuery({
    queryKey: ['driverFinancialSummary', driverId],
    queryFn: () => getDriverFinancialSummary(driverId),
    enabled: tab === 'financial',
  });
  const financialSummary = financialSummaryData?.data || null;

  const { data: docsData, isLoading: docsLoading } = useQuery({
    queryKey: ['driverDocuments', driverId],
    queryFn: () => getDriverDocuments(driverId),
    enabled: tab === 'documents',
  });

  const { data: vehicleData } = useQuery({
    queryKey: ['driver-current-vehicle', driverId],
    queryFn: () => getCurrentDriverVehicle(driverId).then((r) => r.data),
    enabled: !!driverId,
  });
  const currentVehicle = vehicleData?.vehicle || null;
  const currentVehicleAssignment = vehicleData?.assignment || null;

  const { data: currentSimData } = useQuery({
    queryKey: ['driver-current-sim', driverId],
    queryFn: () => getSimCard(d.telecomSimId),
    enabled: !!d?.telecomSimId,
  });
  const currentSim = currentSimData?.data || null;

const { data: statusSummaryData } = useQuery({
    queryKey: ['driver-status-summary', driverId],
    queryFn: () => getStatusSummary(driverId),
  });
  const statusSummary = statusSummaryData?.data || null;

  const { data: guaranteeData } = useQuery({
    queryKey: ['driver-guarantee', driverId],
    queryFn: () => getActiveGuarantee(driverId).then(r => r.data),
    enabled: d.passportSubmissionType === 'guarantee',
  });

  const { data: historyCountData } = useQuery({
    queryKey: ['driver-history', driverId, 1],
    queryFn: () => getDriverHistory(driverId, 1).then((r) => r.data),
  });
  const historyTotal = historyCountData?.total || 0;

  const ledger = ledgerData?.data || [];

const grossSalary = financialSummary?.grossSalary || d.baseSalary || 0;
  const deductionsAmt = financialSummary?.totalDeductions || 0;
  const netSalary = financialSummary?.netSalary || grossSalary - deductionsAmt;
  const workingDays = d.workingDays ?? 0;
  const advanceBalance = d.advanceBalance || 0;

  // Build documents list from real data + driver fields
  const uploadedDocs = docsData?.data || [];
  const docMap = {};
  uploadedDocs.forEach((doc) => { docMap[doc.docType] = doc; });

  // Merge model fields with uploaded docs for display
  const documentsList = DOC_TYPES.map((dt) => {
    const uploaded = docMap[dt.value];
    let expiry = null;
    if (dt.value === 'emirates_id') expiry = d.emiratesIdExpiry || uploaded?.expiryDate;
    if (dt.value === 'passport') expiry = d.passportExpiry || uploaded?.expiryDate;
    if (dt.value === 'visa') expiry = d.visaExpiry || uploaded?.expiryDate;
    if (dt.value === 'labour_card') expiry = d.labourCardExpiry || uploaded?.expiryDate;
    if (dt.value === 'driving_licence') expiry = d.drivingLicenceExpiry || uploaded?.expiryDate;
    if (dt.value === 'mulkiya') expiry = d.mulkiyaExpiry || uploaded?.expiryDate;
    return {
      ...dt,
      expiry,
      fileKey: uploaded?.fileKey || null,
      fileUrl: uploaded?.fileUrl || null,
      uploadStatus: uploaded?.status || null,
      hasFile: !!uploaded?.fileKey,
      uploadedByName: uploaded?.uploadedByName || null,
      uploadedByRole: uploaded?.uploadedByRole || null,
      uploadedAt: uploaded?.uploadedAt || uploaded?.updatedAt || uploaded?.createdAt || null,
    };
  });

  return (
    <SidePanel onClose={onClose} width={480}>
      {/* Header */}
      <div style={{ padding: '18px 20px', borderBottom: '1px solid var(--border)' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 12, marginBottom: 12 }}>
          <Avatar initials={initials} size={44} />
          <div style={{ flex: 1 }}>
            <div style={{ fontSize: 15, fontWeight: 500 }}>{driverName}</div>
            <div style={{ fontSize: 11, color: 'var(--text3)', marginTop: 2 }}>
              {d.employeeCode || d.id} · {driverProject}
            </div>
          </div>
          <StatusBadge status={d.status || 'active'} />
          <PermissionGate anyOf={['drivers.change_status', 'drivers.force_status']}>
            {(() => {
              const earlyStage = ['draft', 'pending_kyc', 'pending_verification'].includes(d.status);
              const disabled = earlyStage && !canForceStatus;
              return (
                <button
                  onClick={() => !disabled && setChangeStatusOpen(true)}
                  disabled={disabled}
                  title={disabled ? 'Status change not available at this stage' : 'Change driver status'}
                  style={{
                    background: 'var(--surface3)',
                    border: '1px solid var(--border2)',
                    color: disabled ? 'var(--text4)' : 'var(--text2)',
                    borderRadius: 8,
                    padding: '5px 10px',
                    cursor: disabled ? 'not-allowed' : 'pointer',
                    fontSize: 11,
                    whiteSpace: 'nowrap',
                    opacity: disabled ? 0.5 : 1,
                  }}
                >
                  Change status
                </button>
              );
            })()}
          </PermissionGate>
          <button
            onClick={onClose}
            style={{
              background: 'var(--surface3)',
              border: '1px solid var(--border2)',
              color: 'var(--text2)',
              borderRadius: 8,
              padding: '6px 10px',
              cursor: 'pointer',
              fontSize: 16,
            }}
          >
            &times;
          </button>
        </div>
        <div
          style={{
            background: 'linear-gradient(135deg,rgba(29,179,136,0.1),rgba(79,142,247,0.08))',
            border: '1px solid rgba(29,179,136,0.2)',
            borderRadius: 10,
            padding: '10px 14px',
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'center',
          }}
        >
          <div>
            <div style={{ fontSize: 10, color: 'var(--text3)', textTransform: 'uppercase', letterSpacing: '0.06em', marginBottom: 4 }}>
              {new Date().toLocaleDateString('en-US', { month: 'long', year: 'numeric' })} net pay
            </div>
            <div style={{ fontSize: 22, fontWeight: 600, color: '#4ade80', letterSpacing: '-0.5px' }}>
              AED {n(netSalary.toLocaleString())}
            </div>
          </div>
          <div style={{ textAlign: 'right' }}>
            <div style={{ fontSize: 10, color: 'var(--text3)', marginBottom: 4 }}>Working days</div>
            <div style={{ fontSize: 18, fontWeight: 500 }}>{workingDays}</div>
          </div>
        </div>
      </div>

      {/* Status Banner */}
      <div style={{ padding: '12px 20px 0' }}>
        <DriverStatusBanner
          driver={d}
          statusSummary={statusSummary}
          onActionComplete={(action) => {
            if (action === 'return_active') {
              setChangeStatusPreset('active');
              setChangeStatusOpen(true);
            } else if (action === 'reinstate') {
              setChangeStatusPreset('active');
              setChangeStatusOpen(true);
            } else {
              queryClient.invalidateQueries({ queryKey: ['driver', driverId] });
              queryClient.invalidateQueries({ queryKey: ['driver-status-summary', driverId] });
              queryClient.invalidateQueries({ queryKey: ['drivers'] });
              queryClient.invalidateQueries({ queryKey: ['driverStatusCounts'] });
            }
          }}
        />
      </div>

      {/* Tabs */}
      <div style={{ display: 'flex', borderBottom: '1px solid var(--border)', padding: '0 20px' }}>
        {tabs.map((t) => (
          <button
            key={t}
            onClick={() => setTab(t)}
            style={{
              padding: '10px 14px',
              fontSize: 12,
              background: 'transparent',
              border: 'none',
              borderBottom: tab === t ? '2px solid var(--accent)' : '2px solid transparent',
              color: tab === t ? 'var(--accent)' : 'var(--text3)',
              fontWeight: tab === t ? 500 : 400,
              cursor: 'pointer',
              transition: 'all .15s',
              textTransform: 'capitalize',
              marginBottom: -1,
            }}
          >
            {t}{t === 'history' && historyTotal > 0 ? ` (${historyTotal})` : ''}
          </button>
        ))}
      </div>

      {/* Tab content */}
      <div style={{ flex: 1, overflowY: 'auto', padding: '16px 20px' }}>
        {tab === 'profile' && (
          <div>
            {[
              ['Nationality', d.nationality || '—'],
              ['Emirates ID', d.emiratesId || '—'],
              ['Phone (UAE)', d.phoneUae || d.phone || '—'],
              ['Project', driverProject || '—'],
              ['Assigned vehicle', currentVehicle
                ? `${currentVehicle.plateNumber || currentVehicle.plate} — ${currentVehicle.make || ''} ${currentVehicle.model || ''}`
                : d.ownVehicle ? 'Own vehicle' : 'No vehicle assigned'],
              ['Pay structure', d.payStructure || '—'],
              ['Base salary', `AED ${n((d.baseSalary || 0).toLocaleString())}`],
              ['Join date', formatDate(d.joinDate)],
              ['Passport number', d.passportNumber || '—'],
              ['Passport expiry', formatDate(d.passportExpiry)],
              ['Visa number', d.visaNumber || '—'],
              ['Visa type', d.visaType || '—'],
              ['Visa expiry', formatDate(d.visaExpiry)],
              ['Labour card no.', d.labourCardNo || '—'],
              ['Labour card expiry', formatDate(d.labourCardExpiry)],
              ['Vehicle plate', d.vehiclePlate || d.vehicle || '—'],
              ['Personal verification', d.personalVerificationDone ? 'Done' : 'Not done'],
            ].map(([l, v]) => (
              <div
                key={l}
                style={{
                  display: 'flex',
                  justifyContent: 'space-between',
                  padding: '9px 0',
                  borderBottom: '1px solid var(--border)',
                  fontSize: 13,
                }}
              >
                <span style={{ color: 'var(--text3)' }}>{l}</span>
                <span>{v}</span>
              </div>
            ))}

            <PassportSubmissionField
              driverId={driverId}
              value={{
                isPassportSubmitted: d.isPassportSubmitted,
                passportSubmissionType: d.passportSubmissionType,
              }}
              readOnly={false}
              showSaveButton={true}
              onActionComplete={() => {
                queryClient.invalidateQueries({ queryKey: ['driver', driverId] });
                queryClient.invalidateQueries({ queryKey: ['driver-status-summary', driverId] });
                queryClient.invalidateQueries({ queryKey: ['driver-guarantee', driverId] });
              }}
            />

            {d.passportSubmissionType === 'guarantee' && (
              <GuaranteePassportCard
                driverId={driverId}
                guarantee={guaranteeData}
                onActionComplete={() => {
                  queryClient.invalidateQueries({ queryKey: ['driver', driverId] });
                  queryClient.invalidateQueries({ queryKey: ['driver-guarantee', driverId] });
                }}
              />
            )}
          </div>
        )}

        {tab === 'financial' && (
          <div>
            {/* Current vehicle sub-section */}
            {d.currentVehicleId && currentVehicle ? (
              <div style={{
                background: 'var(--surface2)',
                border: '1px solid var(--border)',
                borderRadius: 10,
                padding: '12px 14px',
                marginBottom: 14,
              }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 6 }}>
                  <span style={{ fontSize: 13, fontWeight: 500 }}>{currentVehicle.make} {currentVehicle.model}</span>
                  <span style={{ fontFamily: '"DM Mono", var(--mono)', fontSize: 12 }}>{currentVehicle.plateNumber}</span>
                </div>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 6 }}>
                  <span style={{ fontSize: 11, color: 'var(--text3)' }}>{currentVehicle.supplierName || currentVehicle.supplierId?.name || '—'}</span>
                  <StatusBadge status={currentVehicle.status} />
                </div>
                <div style={{ fontSize: 11, color: 'var(--text3)', marginBottom: 4 }}>
                  Assigned since: {formatDate(currentVehicle.assignedDate || currentVehicle.currentAssignment?.assignedDate)}
                </div>
                {currentVehicle.monthlyDeductionAmount != null && (
                  <div style={{ fontSize: 11, color: '#f87171' }}>
                    Monthly deduction: AED {n(currentVehicle.monthlyDeductionAmount?.toLocaleString())}
                  </div>
                )}
                <div style={{ marginTop: 8 }}>
                  <button
                    onClick={() => { navigate('/vehicles'); }}
                    style={{ background: 'none', border: 'none', color: 'var(--accent)', fontSize: 11, cursor: 'pointer', padding: 0 }}
                  >
                    View vehicle →
                  </button>
                </div>
              </div>
            ) : d.ownVehicle ? (
              <div style={{ fontSize: 12, color: 'var(--text3)', marginBottom: 14, padding: '10px 0' }}>
                Own vehicle — no rental deduction
              </div>
            ) : !d.currentVehicleId ? (
              <div style={{ fontSize: 12, color: 'var(--text3)', marginBottom: 14, padding: '10px 0' }}>
                No company vehicle assigned
              </div>
            ) : null}

            {/* SIM card sub-section */}
            {d.telecomSimId && currentSim ? (
              <div style={{
                background: 'var(--surface2)',
                border: '1px solid var(--border)',
                borderRadius: 10,
                padding: '12px 14px',
                marginBottom: 14,
              }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 6 }}>
                  <span style={{ fontSize: 13, fontWeight: 500 }}>SIM: {currentSim.simNumber}</span>
                  <StatusBadge status={currentSim.status} />
                </div>
                <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 11, color: 'var(--text3)', marginBottom: 4 }}>
                  <span>{currentSim.operator} · {currentSim.planName || 'No plan'}</span>
                  <span>AED {n(currentSim.monthlyPlanCost || 0)}/mo</span>
                </div>
                <div style={{ fontSize: 11, color: 'var(--text3)', marginBottom: 4 }}>
                  Assigned since: {currentSim.assignedSince ? formatDate(currentSim.assignedSince) : '—'}
                </div>
                <div style={{ fontSize: 11, color: d.deductSimCharges === false ? '#fbbf24' : '#4ade80' }}>
                  SIM charges: {d.deductSimCharges === false ? 'Not deducted from salary' : 'Deducted from salary'}
                </div>
                <div style={{ marginTop: 8 }}>
                  <button
                    onClick={() => { navigate('/simcards'); }}
                    style={{ background: 'none', border: 'none', color: 'var(--accent)', fontSize: 11, cursor: 'pointer', padding: 0 }}
                  >
                    View SIM details →
                  </button>
                </div>
              </div>
            ) : !d.telecomSimId ? (
              <div style={{ fontSize: 12, color: 'var(--text3)', marginBottom: 14, padding: '10px 0', display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                <span>No SIM assigned</span>
                <button
                  onClick={() => { navigate('/simcards'); }}
                  style={{ background: 'none', border: 'none', color: 'var(--accent)', fontSize: 11, cursor: 'pointer', padding: 0 }}
                >
                  Assign SIM →
                </button>
              </div>
            ) : null}

            {financialSummary?.period && (
              <div style={{ fontSize: 11, color: 'var(--text3)', marginBottom: 8 }}>
                Latest salary run: {['', 'Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][financialSummary.period.month]} {financialSummary.period.year}
              </div>
            )}
            <div style={{ display: 'grid', gridTemplateColumns: isMobile ? '1fr' : '1fr 1fr', gap: 10, marginBottom: 16 }}>
              <div style={{ background: 'var(--surface2)', borderRadius: 10, padding: '12px 14px' }}>
                <div style={{ fontSize: 10, color: 'var(--text3)', textTransform: 'uppercase', letterSpacing: '0.06em', marginBottom: 6 }}>Gross salary</div>
                <div style={{ fontSize: 18, fontWeight: 600, color: '#4ade80' }}>AED {n(grossSalary.toLocaleString())}</div>
              </div>
              <div style={{ background: 'var(--surface2)', borderRadius: 10, padding: '12px 14px' }}>
                <div style={{ fontSize: 10, color: 'var(--text3)', textTransform: 'uppercase', letterSpacing: '0.06em', marginBottom: 6 }}>Deductions</div>
                <div style={{ fontSize: 18, fontWeight: 600, color: '#f87171' }}>AED {n(deductionsAmt.toLocaleString())}</div>
                {financialSummary?.deductions?.length > 0 && (
                  <div style={{ marginTop: 6 }}>
                    {financialSummary.deductions.filter(dd => dd.amount > 0).map((dd, idx) => (
                      <div key={idx} style={{ display: 'flex', justifyContent: 'space-between', fontSize: 10, color: 'var(--text3)', marginTop: 2 }}>
                        <span>{dd.description || dd.type}</span>
                        <span style={{ fontFamily: 'var(--mono)' }}>{n(dd.amount.toLocaleString())}</span>
                      </div>
                    ))}
                  </div>
                )}
              </div>
              <div style={{ background: 'var(--surface2)', borderRadius: 10, padding: '12px 14px' }}>
                <div style={{ fontSize: 10, color: 'var(--text3)', textTransform: 'uppercase', letterSpacing: '0.06em', marginBottom: 6 }}>Net salary</div>
                <div style={{ fontSize: 18, fontWeight: 600 }}>AED {n(netSalary.toLocaleString())}</div>
              </div>
              {advanceBalance > 0 && (
                <div
                  style={{
                    background: 'rgba(245,158,11,0.08)',
                    border: '1px solid rgba(245,158,11,0.2)',
                    borderRadius: 10,
                    padding: '12px 14px',
                  }}
                >
                  <div style={{ fontSize: 10, color: '#fbbf24', textTransform: 'uppercase', letterSpacing: '0.06em', marginBottom: 6 }}>Advance outstanding</div>
                  <div style={{ fontSize: 18, fontWeight: 600, color: '#fbbf24' }}>AED {n(advanceBalance.toLocaleString())}</div>
                </div>
              )}
            </div>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
              <SectionHeader title="Ledger — recent entries" />
              <Btn
                size="xs"
                variant="ghost"
                onClick={async () => {
                  try {
                    const response = await exportDriverLedger(driverId);
                    const blob = new Blob([response.data]);
                    downloadBlob(blob, `ledger-${d?.employeeCode || driverId}.csv`);
                  } catch {
                    toast.error('Failed to export ledger');
                  }
                }}
              >
                Export CSV
              </Btn>
            </div>
            {ledgerLoading ? (
              <LoadingSpinner />
            ) : (
              ledger.length === 0 ? (
                <div style={{ color: 'var(--text3)', fontSize: 12, padding: '16px 0', textAlign: 'center' }}>
                  No ledger entries yet
                </div>
              ) : ledger.map((e, i) => {
                const amount = (e.credit || 0) - (e.debit || 0);
                const isVehicleRental = e.description?.toLowerCase().includes('vehicle rental') || e.entryType === 'vehicle_rental';
                const vehiclePlate = isVehicleRental ? (d.vehiclePlate || d.vehicle) : null;
                return (
                  <div
                    key={e._id || i}
                    style={{
                      display: 'flex',
                      justifyContent: 'space-between',
                      alignItems: 'flex-start',
                      padding: '9px 0',
                      borderBottom: '1px solid var(--border)',
                      fontSize: 12,
                    }}
                  >
                    <div style={{ flex: 1, minWidth: 0 }}>
                      <div style={{ color: 'var(--text)', marginBottom: 2 }}>{e.description}</div>
                      <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
                        <span style={{ fontSize: 10, color: 'var(--text3)' }}>{formatDate(e.createdAt)}</span>
                        {e.referenceId && (
                          <span style={{ fontSize: 10, color: 'var(--text3)', fontFamily: 'var(--mono)' }}>{e.referenceId}</span>
                        )}
                      </div>
                      {vehiclePlate && (
                        <div
                          onClick={() => navigate(`/vehicles?plate=${encodeURIComponent(vehiclePlate)}`)}
                          style={{
                            fontSize: 10,
                            fontFamily: 'var(--mono)',
                            color: 'var(--text3)',
                            marginTop: 3,
                            cursor: 'pointer',
                            display: 'inline-flex',
                            alignItems: 'center',
                            gap: 3,
                          }}
                        >
                          {vehiclePlate} <span style={{ fontSize: 9 }}>↗</span>
                        </div>
                      )}
                    </div>
                    <div style={{ textAlign: 'right', flexShrink: 0 }}>
                      <div
                        style={{
                          fontFamily: 'var(--mono)',
                          fontSize: 12,
                          color: amount < 0 ? '#f87171' : '#4ade80',
                          fontWeight: 500,
                        }}
                      >
                        {amount < 0 ? '−' : '+'} AED {n(Math.abs(amount).toLocaleString())}
                      </div>
                      {e.runningBalance != null && (
                        <div style={{ fontSize: 10, color: 'var(--text3)', fontFamily: 'var(--mono)', marginTop: 2 }}>
                          Bal: AED {n(e.runningBalance.toLocaleString())}
                        </div>
                      )}
                    </div>
                  </div>
                );
              })
            )}
          </div>
        )}

        {tab === 'documents' && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
            {docsLoading ? (
              <LoadingSpinner />
            ) : (
              documentsList.map((doc) => {
                const status = getExpiryStatus(doc.expiry);
                const statusLabel = status === 'danger' ? 'Expired' : status === 'warning' ? 'Expiring soon' : doc.hasFile ? 'Uploaded' : 'Not uploaded';
                const badgeVariant = !doc.hasFile ? 'default' : status;
                return (
                  <div
                    key={doc.value}
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      padding: '10px 12px',
                      background: 'var(--surface2)',
                      borderRadius: 10,
                      border: status === 'warning' ? '1px solid rgba(245,158,11,0.2)' : status === 'danger' ? '1px solid rgba(248,113,113,0.2)' : '1px solid var(--border)',
                    }}
                  >
                    <div style={{ flex: 1 }}>
                      <div style={{ fontSize: 13, marginBottom: 2 }}>{doc.label}</div>
                      <div style={{ fontSize: 11, color: 'var(--text3)' }}>
                        {doc.expiry ? `Expires ${formatDate(doc.expiry)}` : 'No expiry set'}
                      </div>
                      {doc.hasFile && doc.uploadedByName && (
                        <div style={{ fontSize: 11, color: 'var(--text3)', marginTop: 4 }}>
                          Uploaded by <span style={{ color: 'var(--text2)', fontWeight: 500 }}>{doc.uploadedByName}</span>
                          {doc.uploadedByRole ? ` (${doc.uploadedByRole})` : ''}
                          {doc.uploadedAt ? ` on ${formatDate(doc.uploadedAt)}` : ''}
                        </div>
                      )}
                    </div>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                      <Badge variant={badgeVariant}>{statusLabel}</Badge>
                      {doc.hasFile && (
                        <button
                          onClick={() => handleViewFile(doc.fileKey, doc.fileUrl)}
                          title="View document"
                          style={{
                            background: 'var(--surface3)',
                            border: '1px solid var(--border2)',
                            color: 'var(--accent)',
                            borderRadius: 6,
                            padding: '5px 7px',
                            cursor: 'pointer',
                            display: 'flex',
                            alignItems: 'center',
                          }}
                        >
                          <EyeIcon />
                        </button>
                      )}
                    </div>
                  </div>
                );
              })
            )}
          </div>
        )}

        {tab === 'history' && (
          <DriverHistoryTab driverId={driverId} />
        )}
      </div>

      {/* Footer */}
      <div style={{ padding: '12px 20px', borderTop: '1px solid var(--border)', display: 'flex', gap: 8 }}>
        {(d.status !== 'active' || canEditActive) && (
          <PermissionGate permission="drivers.edit">
            <Btn variant="ghost" style={{ flex: 1, justifyContent: 'center' }} onClick={() => setShowEdit(true)}>Edit profile</Btn>
          </PermissionGate>
        )}
        {d.status === 'pending_verification' && (
          <PermissionGate permission="drivers.activate">
            <Btn
              variant="success"
              style={{ flex: 1, justifyContent: 'center' }}
              disabled={activating}
              onClick={() => setShowActivateConfirm(true)}
            >
              {activating ? 'Activating...' : 'Activate'}
            </Btn>
          </PermissionGate>
        )}
        <PermissionGate anyOf={['drivers.change_status', 'drivers.force_status']}>
          {(() => {
            const earlyStage = ['draft', 'pending_kyc', 'pending_verification'].includes(d.status);
            const disabled = earlyStage && !canForceStatus;
            return (
              <Btn
                variant="ghost"
                style={{ flex: 1, justifyContent: 'center', opacity: disabled ? 0.5 : 1, cursor: disabled ? 'not-allowed' : 'pointer' }}
                onClick={() => !disabled && setShowStatusChange(true)}
                disabled={disabled}
                title={disabled ? 'Status change not available at this stage' : 'Change driver status'}
              >
                Change status
              </Btn>
            );
          })()}
        </PermissionGate>
        <PermissionGate permission="drivers.delete">
          <Btn variant="danger" style={{ flex: 1, justifyContent: 'center' }} onClick={() => setShowDeleteConfirm(true)}>Delete</Btn>
        </PermissionGate>
      </div>

      {showEdit && (
        <EditDriverModal
          driver={d}
          onClose={() => setShowEdit(false)}
          onSaved={() => {
            queryClient.invalidateQueries({ queryKey: ['driver', driverId] });
            queryClient.invalidateQueries({ queryKey: ['driver-status-summary', driverId] });
            queryClient.invalidateQueries({ queryKey: ['drivers'] });
            queryClient.invalidateQueries({ queryKey: ['driverDocuments', driverId] });
            setShowEdit(false);
          }}
        />
      )}

      {showStatusChange && (
        <ChangeStatusModalNew
          driver={d}
          onClose={() => setShowStatusChange(false)}
          onSuccess={() => {
            queryClient.invalidateQueries({ queryKey: ['driver', driverId] });
            queryClient.invalidateQueries({ queryKey: ['driver-status-summary', driverId] });
            queryClient.invalidateQueries({ queryKey: ['drivers'] });
            setShowStatusChange(false);
          }}
        />
      )}

      {showActivateConfirm && (
        <Modal title="Confirm Personal Verification" onClose={() => setShowActivateConfirm(false)} width={420}>
          <div style={{ padding: '16px 20px' }}>
            <div style={{ fontSize: 13, color: 'var(--text2)', marginBottom: 16, lineHeight: 1.5 }}>
              Before activating this driver, please confirm that you have completed the
              <strong> personal verification</strong> of the driver (e.g. in-person identity check,
              document authenticity, and physical appearance match).
            </div>
            <div style={{
              background: 'rgba(245,158,11,0.08)',
              border: '1px solid rgba(245,158,11,0.25)',
              borderRadius: 8,
              padding: '10px 12px',
              fontSize: 12,
              color: '#b45309',
              marginBottom: 20,
            }}>
              This confirmation is mandatory. By proceeding, you certify that the driver's personal
              verification has been done.
            </div>
            <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end' }}>
              <Btn
                variant="ghost"
                small
                onClick={() => setShowActivateConfirm(false)}
                disabled={activating}
              >
                Cancel
              </Btn>
              <Btn
                variant="success"
                small
                disabled={activating}
                onClick={async () => {
                  setActivating(true);
                  try {
                    await activateDriver(driverId, { personalVerificationConfirmed: true });
                    toast.success('Driver activated successfully');
                    queryClient.invalidateQueries({ queryKey: ['driver', driverId] });
                    queryClient.invalidateQueries({ queryKey: ['driver-status-summary', driverId] });
                    queryClient.invalidateQueries({ queryKey: ['drivers'] });
                    setShowActivateConfirm(false);
                  } catch (err) {
                    toast.error(err?.response?.data?.message || 'Failed to activate driver');
                  } finally {
                    setActivating(false);
                  }
                }}
              >
                {activating ? 'Activating...' : 'Yes, verification done — Activate'}
              </Btn>
            </div>
          </div>
        </Modal>
      )}

      {changeStatusOpen && (
        <ChangeStatusModalNew
          driver={d}
          presetStatus={changeStatusPreset}
          onClose={() => { setChangeStatusOpen(false); setChangeStatusPreset(null); }}
          onSuccess={() => {
            setChangeStatusOpen(false);
            setChangeStatusPreset(null);
            queryClient.invalidateQueries({ queryKey: ['driver', driverId] });
            queryClient.invalidateQueries({ queryKey: ['driver-status-summary', driverId] });
            queryClient.invalidateQueries({ queryKey: ['drivers'] });
          }}
        />
      )}

      {showDeleteConfirm && (
        <Modal title="Delete driver" onClose={() => setShowDeleteConfirm(false)} width={420}>
          <div style={{ padding: '8px 0' }}>
            <p style={{ marginBottom: 16 }}>Are you sure you want to permanently delete <strong>{driverName}</strong>? This action cannot be undone.</p>
            <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end' }}>
              <Btn variant="ghost" onClick={() => setShowDeleteConfirm(false)} disabled={deleting}>Cancel</Btn>
              <Btn
                variant="danger"
                disabled={deleting}
                onClick={async () => {
                  setDeleting(true);
                  try {
                    await deleteDriver(driverId);
                    toast.success('Driver deleted successfully');
                    queryClient.invalidateQueries({ queryKey: ['drivers'] });
                    setShowDeleteConfirm(false);
                    onClose();
                  } catch (err) {
                    toast.error(err?.response?.data?.message || 'Failed to delete driver');
                  } finally {
                    setDeleting(false);
                  }
                }}
              >
                {deleting ? 'Deleting...' : 'Delete'}
              </Btn>
            </div>
          </div>
        </Modal>
      )}

      {viewingFile && (
        <Modal
          title="Document viewer"
          onClose={() => {
            if (viewingFile.blobUrl && !viewingFile.isDirect) URL.revokeObjectURL(viewingFile.blobUrl);
            setViewingFile(null);
          }}
          width={700}
        >
          <div style={{ textAlign: 'center' }}>
            {viewingFile.loading || !viewingFile.blobUrl ? (
              <div style={{ padding: 40 }}>
                <LoadingSpinner />
              </div>
            ) : viewingFile.renderError ? (
              <div style={{ padding: 24, color: 'var(--text2)', fontSize: 13 }}>
                Preview unavailable. Use the links below to open or download the file.
              </div>
            ) : (viewingFile.contentType || '').includes('pdf') ? (
              <iframe
                src={viewingFile.blobUrl}
                title="Document"
                onError={() => setViewingFile((v) => v && { ...v, renderError: true })}
                style={{ width: '100%', height: '70vh', border: 'none', borderRadius: 8 }}
              />
            ) : (
              <img
                src={viewingFile.blobUrl}
                alt="Document"
                onError={() => setViewingFile((v) => v && { ...v, renderError: true })}
                style={{ maxWidth: '100%', maxHeight: '70vh', borderRadius: 8 }}
              />
            )}
            {!viewingFile.loading && viewingFile.blobUrl && (
              <div style={{ marginTop: 12, display: 'flex', gap: 16, justifyContent: 'center' }}>
                {viewingFile.openUrl && (
                  <a
                    href={viewingFile.openUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    style={{ color: 'var(--accent)', fontSize: 13, textDecoration: 'underline' }}
                  >
                    Open in new tab
                  </a>
                )}
                <button
                  onClick={handleDownloadFile}
                  style={{ background: 'none', border: 'none', color: 'var(--accent)', fontSize: 13, cursor: 'pointer', textDecoration: 'underline' }}
                >
                  Download file
                </button>
              </div>
            )}
          </div>
        </Modal>
      )}
    </SidePanel>
  );
};

const toDateInput = (val) => {
  if (!val) return '';
  const d = new Date(val);
  if (isNaN(d)) return '';
  return d.toISOString().split('T')[0];
};

const editTabs = ['profile', 'employment', 'documents'];

const EditDriverModal = ({ driver, onClose, onSaved }) => {
  const { isMobile } = useBreakpoint();
  const [editTab, setEditTab] = useState('profile');
  const { register, handleSubmit, getValues, setValue, setError, watch, formState: { errors } } = useForm({
    defaultValues: {
      fullName: driver.fullName || driver.name || '',
      nationality: driver.nationality || '',
      phoneUae: driver.phoneUae || driver.phone || '',
      baseSalary: driver.baseSalary || '',
      payStructure: driver.payStructure || '',
      emiratesId: driver.emiratesId || '',
      projectId: driver.projectId?._id || driver.projectId || '',
      joinDate: toDateInput(driver.joinDate),
      passportNumber: driver.passportNumber || '',
      passportExpiry: toDateInput(driver.passportExpiry),
      visaNumber: driver.visaNumber || '',
      visaType: driver.visaType || '',
      visaExpiry: toDateInput(driver.visaExpiry),
      labourCardNo: driver.labourCardNo || '',
      labourCardExpiry: toDateInput(driver.labourCardExpiry),
      emiratesIdExpiry: toDateInput(driver.emiratesIdExpiry),
      drivingLicenceExpiry: toDateInput(driver.drivingLicenceExpiry),
      mulkiyaExpiry: toDateInput(driver.mulkiyaExpiry),
      deductSimCharges: driver.deductSimCharges ?? true,
      passportData: {
        isPassportSubmitted: driver.isPassportSubmitted || false,
        passportSubmissionType: driver.passportSubmissionType || null,
      },
    },
  });
  const passportData = watch('passportData');
  const [submitting, setSubmitting] = useState(false);
  const [docUploads, setDocUploads] = useState({});
  const [uploadingDoc, setUploadingDoc] = useState(null);
  const queryClient = useQueryClient();

  const driverId = driver._id || driver.id;

  const { data: projectsData } = useQuery({
    queryKey: ['projects-list'],
    queryFn: () => getProjects({ limit: 1000 }),
  });
  const projects = projectsData?.data || [];

  const { data: existingDocs } = useQuery({
    queryKey: ['driverDocuments', driverId],
    queryFn: () => getDriverDocuments(driverId),
  });
  const uploadedDocMap = {};
  (existingDocs?.data || []).forEach((doc) => { uploadedDocMap[doc.docType] = doc; });

  const onSubmit = async (formData) => {
    setSubmitting(true);
    try {
      await updateDriver(driverId, {
        fullName: formData.fullName,
        nationality: formData.nationality,
        phoneUae: formData.phoneUae,
        baseSalary: Number(formData.baseSalary),
        payStructure: formData.payStructure,
        projectId: formData.projectId,
        emiratesId: formData.emiratesId || undefined,
        joinDate: formData.joinDate || undefined,
        passportNumber: formData.passportNumber || undefined,
        passportExpiry: formData.passportExpiry || undefined,
        visaNumber: formData.visaNumber || undefined,
        visaType: formData.visaType || undefined,
        visaExpiry: formData.visaExpiry || undefined,
        labourCardNo: formData.labourCardNo || undefined,
        labourCardExpiry: formData.labourCardExpiry || undefined,
        emiratesIdExpiry: formData.emiratesIdExpiry || undefined,
        drivingLicenceExpiry: formData.drivingLicenceExpiry || undefined,
        mulkiyaExpiry: formData.mulkiyaExpiry || undefined,
        deductSimCharges: formData.deductSimCharges,
        isPassportSubmitted: formData.passportData?.isPassportSubmitted || false,
        passportSubmissionType: formData.passportData?.passportSubmissionType || null,
      });
      toast.success('Driver updated successfully');
      onSaved();
    } catch (err) {
      const apiErrors = err?.response?.data?.errors;
      if (Array.isArray(apiErrors) && apiErrors.length > 0) {
        apiErrors.forEach(({ field, message }) => {
          if (field) setError(field, { type: 'server', message });
        });
        toast.error(apiErrors.map(({ message }) => message).join('; '));
      } else {
        toast.error(err?.response?.data?.message || 'Failed to update driver');
      }
    } finally {
      setSubmitting(false);
    }
  };

  const handleDocUpload = async (docType, file, expiryField) => {
    if (!file) return;
    setUploadingDoc(docType);
    try {
      const formData = new FormData();
      formData.append('file', file);
      formData.append('docType', docType);
      if (expiryField) formData.append('expiryDate', expiryField);
      await uploadDriverDocument(driverId, formData);
      setDocUploads((prev) => ({ ...prev, [docType]: file.name }));
      queryClient.invalidateQueries({ queryKey: ['driverDocuments', driverId] });
      queryClient.invalidateQueries({ queryKey: ['driver-status-summary', driverId] });
      queryClient.invalidateQueries({ queryKey: ['driver', driverId] });
      queryClient.invalidateQueries({ queryKey: ['drivers'] });
      toast.success('Document uploaded');
    } catch {
      toast.error('Failed to upload document');
    } finally {
      setUploadingDoc(null);
    }
  };

  const fieldStyle = { marginBottom: 14 };
  const labelStyle = { display: 'block', fontSize: 12, color: 'var(--text3)', marginBottom: 4 };
  const errorStyle = { color: '#f87171', fontSize: 11, marginTop: 2, display: 'block' };
  const tabBtnStyle = (active) => ({
    padding: '8px 16px',
    fontSize: 12,
    background: 'transparent',
    border: 'none',
    borderBottom: active ? '2px solid var(--accent)' : '2px solid transparent',
    color: active ? 'var(--accent)' : 'var(--text3)',
    fontWeight: active ? 500 : 400,
    cursor: 'pointer',
    textTransform: 'capitalize',
  });

  const docRowFields = [
    { type: 'passport', label: 'Passport', numField: 'passportNumber', numPlaceholder: 'AB1234567', expiryField: 'passportExpiry' },
    { type: 'visa', label: 'Visa', numField: 'visaNumber', numPlaceholder: 'Visa number', expiryField: 'visaExpiry', extra: 'visaType' },
    { type: 'emirates_id', label: 'Emirates ID', numField: 'emiratesId', numPlaceholder: '784-XXXX-XXXXXXX-X', expiryField: 'emiratesIdExpiry' },
    { type: 'labour_card', label: 'Labour Card', numField: 'labourCardNo', numPlaceholder: 'Labour card number', expiryField: 'labourCardExpiry' },
    { type: 'driving_licence', label: 'Driving Licence', numField: null, expiryField: 'drivingLicenceExpiry' },
    { type: 'mulkiya', label: 'Mulkiya', numField: null, expiryField: 'mulkiyaExpiry' },
  ];

  return (
    <Modal title="Edit driver" onClose={onClose} width={580}>
      <div style={{ display: 'flex', borderBottom: '1px solid var(--border)', marginBottom: 16, marginTop: -4 }}>
        {editTabs.map((t) => (
          <button key={t} onClick={() => setEditTab(t)} style={tabBtnStyle(editTab === t)}>{t}</button>
        ))}
      </div>

      <form onSubmit={handleSubmit(onSubmit)}>
        {/* Profile tab */}
        {editTab === 'profile' && (
          <div style={{ display: 'grid', gridTemplateColumns: isMobile ? '1fr' : '1fr 1fr', gap: 14 }}>
            <div style={fieldStyle}>
              <label style={labelStyle}>Full name *</label>
              <input
                {...register('fullName', {
                  required: 'Full name is required',
                  minLength: { value: 2, message: 'Must be at least 2 characters' },
                })}
              />
              {errors.fullName && <span style={errorStyle}>{errors.fullName.message}</span>}
            </div>
            <div style={fieldStyle}>
              <label style={labelStyle}>Nationality *</label>
              <input {...register('nationality', { required: 'Nationality is required' })} />
              {errors.nationality && <span style={errorStyle}>{errors.nationality.message}</span>}
            </div>
            <div style={fieldStyle}>
              <label style={labelStyle}>UAE Phone *</label>
              <input
                {...register('phoneUae', {
                  required: 'UAE phone number is required',
                  pattern: { value: /^\+971\d{9}$/, message: 'Must match format +971XXXXXXXXX' },
                })}
              />
              {errors.phoneUae && <span style={errorStyle}>{errors.phoneUae.message}</span>}
            </div>
            <div style={fieldStyle}>
              <label style={labelStyle}>Emirates ID</label>
              <input
                {...register('emiratesId', {
                  pattern: { value: /^784-\d{4}-\d{7}-\d{1}$/, message: 'Must match format 784-XXXX-XXXXXXX-X' },
                })}
                placeholder="784-XXXX-XXXXXXX-X"
              />
              {errors.emiratesId && <span style={errorStyle}>{errors.emiratesId.message}</span>}
            </div>
            <PassportSubmissionField
              driverId={driver._id || driver.id}
              value={passportData || { isPassportSubmitted: false, passportSubmissionType: null }}
              onChange={(val) => setValue('passportData', val)}
              readOnly={false}
              showSaveButton={false}
            />
          </div>
        )}

        {/* Employment tab */}
        {editTab === 'employment' && (
          <div style={{ display: 'grid', gridTemplateColumns: isMobile ? '1fr' : '1fr 1fr', gap: 14 }}>
            <div style={fieldStyle}>
              <label style={labelStyle}>Project *</label>
              <select {...register('projectId', { required: 'Project is required' })}>
                <option value="">Select project</option>
                {projects.map((c) => (
                  <option key={c._id} value={c._id}>{c.name}</option>
                ))}
              </select>
              {errors.projectId && <span style={errorStyle}>{errors.projectId.message}</span>}
            </div>
            <div style={fieldStyle}>
              <label style={labelStyle}>Pay structure *</label>
              <select {...register('payStructure', { required: 'Pay structure is required' })}>
                <option value="">Select pay structure</option>
                <option value="MONTHLY_FIXED">Monthly fixed</option>
                <option value="DAILY_RATE">Daily rate</option>
                <option value="PER_ORDER">Per order</option>
              </select>
              {errors.payStructure && <span style={errorStyle}>{errors.payStructure.message}</span>}
            </div>
            <div style={fieldStyle}>
              <label style={labelStyle}>Base salary *</label>
              <input
                type="number"
                step="any"
                {...register('baseSalary', {
                  required: 'Base salary is required',
                  min: { value: 0.01, message: 'Must be a positive number' },
                })}
              />
              {errors.baseSalary && <span style={errorStyle}>{errors.baseSalary.message}</span>}
            </div>
            <div style={fieldStyle}>
              <label style={labelStyle}>Joining date</label>
              <input type="date" {...register('joinDate')} />
            </div>
            {driver.telecomSimId && (
              <div style={{ ...fieldStyle, gridColumn: '1 / -1', marginTop: 4 }}>
                <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 13, color: 'var(--text2)', cursor: 'pointer', margin: 0 }}>
                  <input
                    type="checkbox"
                    {...register('deductSimCharges')}
                    style={{ width: 16, height: 16, margin: 0, cursor: 'pointer', flexShrink: 0 }}
                  />
                  <span>Deduct SIM charges from salary</span>
                </label>
              </div>
            )}
          </div>
        )}

        {/* Documents tab */}
        {editTab === 'documents' && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
            {docRowFields.map((doc) => {
              const existing = uploadedDocMap[doc.type];
              const justUploaded = docUploads[doc.type];
              const isUploading = uploadingDoc === doc.type;
              return (
                <div
                  key={doc.type}
                  style={{
                    background: 'var(--surface2)',
                    border: '1px solid var(--border)',
                    borderRadius: 10,
                    padding: '12px 14px',
                  }}
                >
                  <div style={{ fontSize: 13, fontWeight: 500, marginBottom: 10 }}>{doc.label}</div>
                  <div style={{ display: 'grid', gridTemplateColumns: isMobile ? '1fr' : '1fr 1fr', gap: 10 }}>
                    {doc.numField && (
                      <div>
                        <label style={labelStyle}>{doc.label === 'Emirates ID' ? 'ID Number' : 'Number'}</label>
                        <input {...register(doc.numField)} placeholder={doc.numPlaceholder} />
                      </div>
                    )}
                    {doc.expiryField && (
                      <div>
                        <label style={labelStyle}>Expiry date</label>
                        <input type="date" {...register(doc.expiryField)} />
                      </div>
                    )}
                    {doc.extra === 'visaType' && (
                      <div>
                        <label style={labelStyle}>Visa type</label>
                        <select {...register('visaType')}>
                          <option value="">Select type</option>
                          <option value="employment">Employment</option>
                          <option value="investor">Investor</option>
                          <option value="family">Family</option>
                          <option value="visit">Visit</option>
                        </select>
                      </div>
                    )}
                    <div style={{ gridColumn: doc.numField && doc.expiryField ? '1/-1' : undefined }}>
                      <label style={labelStyle}>Upload scan</label>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                        <input
                          type="file"
                          accept="image/*,.pdf"
                          onChange={(e) => {
                            const file = e.target.files[0];
                            if (file) handleDocUpload(doc.type, file, doc.expiryField ? getValues(doc.expiryField) : undefined);
                          }}
                          disabled={isUploading}
                          style={{ fontSize: 12, flex: 1 }}
                        />
                        {isUploading && <LoadingSpinner />}
                      </div>
                      {(justUploaded || existing?.fileKey) && (
                        <div style={{ fontSize: 11, color: '#4ade80', marginTop: 4 }}>
                          {justUploaded ? `Uploaded: ${justUploaded}` : 'File on record'}
                        </div>
                      )}
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        )}

        <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end', marginTop: 16 }}>
          <Btn variant="ghost" onClick={onClose}>Cancel</Btn>
          <Btn variant="primary" type="submit" disabled={submitting}>
            {submitting ? 'Saving...' : 'Save changes'}
          </Btn>
        </div>
      </form>
    </Modal>
  );
};

export default DriverDetail;
