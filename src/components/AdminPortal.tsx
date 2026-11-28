import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { jsPDF } from 'jspdf';
import autoTable from 'jspdf-autotable';
import * as XLSX from 'xlsx';
import {
  AlertTriangle,
  CheckCircle2,
  Download,
  FileSpreadsheet,
  RefreshCw,
  ShieldCheck,
  X,
} from 'lucide-react';
import { apiFetch } from '../lib/api.ts';
import type {
  AuthUser,
  DepositRecord,
  InvestmentProduct,
  RefundRecord,
  WithdrawalRecord,
} from '../lib/types.ts';
import {
  ACCOUNT_STATUSES,
  INVESTMENT_CATEGORIES,
  ROLES,
  formatKES,
} from '../shared/finance.ts';

export type AdminTab =
  | 'overview'
  | 'withdrawals'
  | 'refunds'
  | 'deposits'
  | 'investments'
  | 'users'
  | 'settings'
  | 'reports';

interface AdminOverview {
  metrics: {
    totalUsers: number;
    verifiedInvestors: number;
    totalDepositsCents: number;
    totalWithdrawalsCents: number;
    totalInvestmentCapitalCents: number;
    activeInvestmentsCount: number;
    returnsPaidCents: number;
    pendingTransactionsCount: number;
    withdrawalFeesCents: number;
    refundFeesCents: number;
    platformRevenueCents: number;
    pendingRefundsCount: number;
    withdrawalsApproachingDeadline: number;
    withdrawalsExceedingDeadline: number;
  };
  sla: {
    approachingProcessing: number;
    overdueProcessing: number;
    approachingDelivery: number;
    overdueDelivery: number;
  };
  reconciliation: {
    balanced: boolean;
    totalLedgerDebitsCents: number;
    totalLedgerCreditsCents: number;
    assetsPlusExpensesCents: number;
    liabilitiesPlusRevenueCents: number;
    walletMismatches: Array<{ userId: string; issue: string }>;
    checkedAt: string;
  };
}

interface AdminUserRow {
  id: string;
  email: string;
  phone: string;
  role: string;
  status: string;
  full_name: string | null;
  county: string | null;
  available_cents: number;
  pending_cents: number;
  invested_cents: number;
  created_at: string;
}

interface KycRow {
  id: string;
  user_id: string;
  email: string;
  full_name: string | null;
  document_type: string;
  document_number_masked: string;
  kra_pin_masked: string;
  document_ref: string;
  status: string;
  submitted_at: string;
}

interface ReportResponse {
  currency: string;
  period: string;
  sinceIso: string;
  generatedAt: string;
  summary: {
    deposits: { count: number; total_cents: number };
    withdrawals: { count: number; requested_cents: number; fee_cents: number; net_cents: number };
    refunds: { count: number; original_cents: number; fee_cents: number; net_cents: number };
    investments: { count: number; total_cents: number };
    returns: { count: number; total_cents: number };
    totalFeesCollectedCents: number;
  };
  transactions: Array<{
    reference: string;
    email: string | null;
    type: string;
    status: string;
    amount_cents: number;
    fee_cents: number;
    net_cents: number;
    description: string;
    created_at: string;
  }>;
}

export function AdminPortal({
  user,
  products,
  onProductsChanged,
  onAccountDataChanged,
}: {
  user: AuthUser;
  products: InvestmentProduct[];
  onProductsChanged: () => Promise<void>;
  onAccountDataChanged?: () => Promise<void>;
}) {
  const [tab, setTab] = useState<AdminTab>('overview');
  const [msg, setMsg] = useState('');
  const [err, setErr] = useState('');

  const [overview, setOverview] = useState<AdminOverview | null>(null);
  const [withdrawals, setWithdrawals] = useState<WithdrawalRecord[]>([]);
  const [refunds, setRefunds] = useState<RefundRecord[]>([]);
  const [deposits, setDeposits] = useState<DepositRecord[]>([]);
  const [callbacks, setCallbacks] = useState<
    Array<{
      id: string;
      checkout_request_id: string;
      mpesa_receipt: string | null;
      result_code: number;
      result_desc: string;
      signature_valid: number;
      created_at: string;
    }>
  >([]);
  const [users, setUsers] = useState<AdminUserRow[]>([]);
  const [kycRows, setKycRows] = useState<KycRow[]>([]);
  const [adminInvestments, setAdminInvestments] = useState<
    Array<{
      id: string;
      reference: string;
      product_name: string;
      email: string;
      principal_cents: number;
      expected_return_cents: number;
      realized_return_cents: number;
      maturity_date: string;
      status: string;
    }>
  >([]);
  const [auditLogs, setAuditLogs] = useState<
    Array<{
      id: string;
      actor_email: string | null;
      actor_role: string;
      action: string;
      entity_type: string;
      entity_id: string;
      created_at: string;
    }>
  >([]);
  const [settingsHistory, setSettingsHistory] = useState<
    Array<{
      id: string;
      setting_key: string;
      previous_value: string;
      new_value: string;
      changed_by_email: string | null;
      changed_at: string;
      reason: string | null;
    }>
  >([]);

  // Settings form
  const [wdlFeePct, setWdlFeePct] = useState('10');
  const [rfdFeePct, setRfdFeePct] = useState('10');
  const [procHours, setProcHours] = useState('24');
  const [delivHours, setDelivHours] = useState('12');
  const [tillNumber, setTillNumber] = useState('3290355');
  const [settingsReason, setSettingsReason] = useState('');
  const [settingsTotp, setSettingsTotp] = useState('');

  // Report state
  const [reportPeriod, setReportPeriod] = useState<'daily' | 'weekly' | 'monthly' | 'annual'>('monthly');
  const [reportData, setReportData] = useState<ReportResponse | null>(null);

  // Create Staff form
  const [staffName, setStaffName] = useState('');
  const [staffEmail, setStaffEmail] = useState('');
  const [staffPhone, setStaffPhone] = useState('');
  const [staffPass, setStaffPass] = useState('');
  const [staffRole, setStaffRole] = useState<string>(ROLES.FINANCE_OFFICER);

  // Create Product form
  const [prodName, setProdName] = useState('');
  const [prodCategory, setProdCategory] = useState<string>(INVESTMENT_CATEGORIES[0]);
  const [prodDesc, setProdDesc] = useState('');
  const [prodMinKes, setProdMinKes] = useState('1000');
  const [prodMaxKes, setProdMaxKes] = useState('5000000');
  const [prodDays, setProdDays] = useState('180');
  const [prodRatePct, setProdRatePct] = useState('15.5');
  const [prodReturnType, setProdReturnType] = useState<'GUARANTEED' | 'PROJECTED'>('PROJECTED');
  const [prodRisk, setProdRisk] = useState<'LOW' | 'MEDIUM' | 'HIGH'>('MEDIUM');

  // Return distribution state
  const [retInvId, setRetInvId] = useState('');
  const [retAmountKes, setRetAmountKes] = useState('');
  const [retPeriod, setRetPeriod] = useState('Q4 2026 Distribution');
  const [retMature, setRetMature] = useState(false);

  const loadAdminData = useCallback(async () => {
    try {
      const [ov, wdl, rfd, dep, usr, inv, setRes, logs, rep] = await Promise.all([
        apiFetch<AdminOverview>('/api/admin/overview'),
        apiFetch<{ withdrawals: WithdrawalRecord[] }>('/api/admin/withdrawals'),
        apiFetch<{ refunds: RefundRecord[] }>('/api/admin/refunds'),
        apiFetch<{ deposits: DepositRecord[]; callbacks: typeof callbacks }>('/api/admin/deposits'),
        apiFetch<{ users: AdminUserRow[] }>('/api/admin/users'),
        apiFetch<{ investments: typeof adminInvestments }>('/api/admin/investments'),
        apiFetch<{
          settings: {
            withdrawalFeeBps: number;
            refundFeeBps: number;
            withdrawalProcessingHours: number;
            withdrawalDeliveryHours: number;
            mpesaTillNumber?: string;
          };
          history: typeof settingsHistory;
        }>('/api/admin/settings'),
        apiFetch<{ logs: typeof auditLogs }>('/api/admin/audit-logs'),
        apiFetch<ReportResponse>(`/api/admin/reports?period=${reportPeriod}`),
      ]);
      setOverview(ov);
      setWithdrawals(wdl.withdrawals);
      setRefunds(rfd.refunds);
      setDeposits(dep.deposits);
      setCallbacks(dep.callbacks);
      setUsers(usr.users);
      setAdminInvestments(inv.investments);
      setAuditLogs(logs.logs);
      setSettingsHistory(setRes.history);
      setWdlFeePct(String(setRes.settings.withdrawalFeeBps / 100));
      setRfdFeePct(String(setRes.settings.refundFeeBps / 100));
      setProcHours(String(setRes.settings.withdrawalProcessingHours));
      setDelivHours(String(setRes.settings.withdrawalDeliveryHours));
      if (setRes.settings.mpesaTillNumber) {
        setTillNumber(setRes.settings.mpesaTillNumber);
      }
      setReportData(rep);

      try {
        const kyc = await apiFetch<{ submissions: KycRow[] }>('/api/admin/kyc');
        setKycRows(kyc.submissions);
      } catch {
        setKycRows([]);
      }
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'Failed to load admin console');
    }
  }, [reportPeriod]);

  useEffect(() => {
    loadAdminData();
  }, [loadAdminData]);

  async function handleWithdrawalAction(id: string, nextStatus: string) {
    setErr('');
    setMsg('');
    try {
      const res = await apiFetch<{
        userWallet?: { available_cents: number; pending_cents: number };
      }>(`/api/admin/withdrawals/${id}/transition`, {
        method: 'POST',
        body: JSON.stringify({ nextStatus }),
      });
      const walletNote = res.userWallet
        ? ` User wallet: ${formatKES(res.userWallet.available_cents)} available · ${formatKES(res.userWallet.pending_cents)} pending.`
        : '';
      if (nextStatus === 'REJECTED' || nextStatus === 'FAILED') {
        setMsg(`Withdrawal ${nextStatus.toLowerCase()} — reserved funds restored to user's available wallet.${walletNote}`);
      } else if (nextStatus === 'APPROVED') {
        setMsg(`Withdrawal approved — 10% fee deducted and net payout queued.${walletNote}`);
      } else if (nextStatus === 'PAID_SUCCESSFULLY') {
        setMsg(`Withdrawal marked paid — net payout settled.${walletNote}`);
      } else {
        setMsg(`Withdrawal updated to ${nextStatus}.${walletNote}`);
      }
      await Promise.all([loadAdminData(), onAccountDataChanged?.()]);
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'Failed to update withdrawal');
    }
  }

  async function handleRefundAction(id: string, nextStatus: string) {
    setErr('');
    setMsg('');
    try {
      const res = await apiFetch<{
        userWallet?: { available_cents: number; pending_cents: number };
      }>(`/api/admin/refunds/${id}/transition`, {
        method: 'POST',
        body: JSON.stringify({ nextStatus }),
      });
      const walletNote = res.userWallet
        ? ` User wallet: ${formatKES(res.userWallet.available_cents)} available · ${formatKES(res.userWallet.pending_cents)} pending.`
        : '';
      if (nextStatus === 'REJECTED' || nextStatus === 'FAILED') {
        setMsg(`Refund ${nextStatus.toLowerCase()} — reserved funds restored to user's available wallet.${walletNote}`);
      } else if (nextStatus === 'COMPLETED') {
        setMsg(`Refund completed — 10% processing fee deducted and net refund settled.${walletNote}`);
      } else {
        setMsg(`Refund updated to ${nextStatus}.${walletNote}`);
      }
      await Promise.all([loadAdminData(), onAccountDataChanged?.()]);
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'Failed to update refund');
    }
  }

  function exportReportExcel() {
    if (!reportData) return;
    const summarySheet = XLSX.utils.json_to_sheet([
      { Metric: 'Period', Value: reportData.period.toUpperCase() },
      { Metric: 'Primary Currency', Value: 'KES (KSh)' },
      { Metric: 'Total Deposits', Value: formatKES(reportData.summary.deposits.total_cents) },
      { Metric: 'Total Net Withdrawals Paid', Value: formatKES(reportData.summary.withdrawals.net_cents) },
      { Metric: 'Withdrawal Fees Collected (10%)', Value: formatKES(reportData.summary.withdrawals.fee_cents) },
      { Metric: 'Refund Processing Fees (10%)', Value: formatKES(reportData.summary.refunds.fee_cents) },
      { Metric: 'Total Investments Deployed', Value: formatKES(reportData.summary.investments.total_cents) },
      { Metric: 'Returns Paid', Value: formatKES(reportData.summary.returns.total_cents) },
      { Metric: 'Total Platform Fee Revenue', Value: formatKES(reportData.summary.totalFeesCollectedCents) },
    ]);
    const txSheet = XLSX.utils.json_to_sheet(
      reportData.transactions.map((t) => ({
        Reference: t.reference,
        Investor: t.email || 'System',
        Type: t.type,
        Status: t.status,
        Amount_KES: formatKES(t.amount_cents),
        Fee_KES: formatKES(t.fee_cents),
        Net_KES: formatKES(t.net_cents),
        Description: t.description,
        Timestamp: t.created_at,
      }))
    );
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, summarySheet, 'KES Summary');
    XLSX.utils.book_append_sheet(wb, txSheet, 'Ledger Transactions');
    XLSX.writeFile(wb, `trade-invest-${reportData.period}-report-kes.xlsx`);
  }

  function exportReportPdf() {
    if (!reportData) return;
    const doc = new jsPDF();
    doc.setFontSize(16);
    doc.text('Trade Invest — Financial Report (KES)', 14, 18);
    doc.setFontSize(10);
    doc.text(
      `Period: ${reportData.period.toUpperCase()} | Generated: ${new Date(reportData.generatedAt).toLocaleString('en-KE')}`,
      14,
      25
    );

    autoTable(doc, {
      startY: 32,
      head: [['Financial Metric', 'Count', 'Amount (KES)']],
      body: [
        ['Completed M-Pesa Deposits', String(reportData.summary.deposits.count), formatKES(reportData.summary.deposits.total_cents)],
        ['Paid Withdrawals (Net)', String(reportData.summary.withdrawals.count), formatKES(reportData.summary.withdrawals.net_cents)],
        ['Withdrawal Fees Collected (10%)', String(reportData.summary.withdrawals.count), formatKES(reportData.summary.withdrawals.fee_cents)],
        ['Refunds Completed (Net)', String(reportData.summary.refunds.count), formatKES(reportData.summary.refunds.net_cents)],
        ['Refund Processing Fees (10%)', String(reportData.summary.refunds.count), formatKES(reportData.summary.refunds.fee_cents)],
        ['Investments Allocated', String(reportData.summary.investments.count), formatKES(reportData.summary.investments.total_cents)],
        ['Investment Returns Paid', String(reportData.summary.returns.count), formatKES(reportData.summary.returns.total_cents)],
      ],
    });

    doc.save(`trade-invest-${reportData.period}-report-kes.pdf`);
  }

  async function handleSaveSettings(e: FormEvent) {
    e.preventDefault();
    setErr('');
    setMsg('');
    try {
      await apiFetch('/api/admin/settings', {
        method: 'PUT',
        body: JSON.stringify({
          withdrawalFeePercent: Number(wdlFeePct),
          refundFeePercent: Number(rfdFeePct),
          withdrawalProcessingHours: Number(procHours),
          withdrawalDeliveryHours: Number(delivHours),
          mpesaTillNumber: tillNumber.trim(),
          reason: settingsReason,
          totpCode: settingsTotp || undefined,
        }),
      });
      setSettingsReason('');
      setSettingsTotp('');
      setMsg('Financial settings updated and recorded in audit history.');
      await loadAdminData();
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'Failed to update settings');
    }
  }

  const tabs: Array<{ id: AdminTab; label: string }> = [
    { id: 'overview', label: 'Overview' },
    { id: 'withdrawals', label: `Withdrawals (${withdrawals.filter((w) => !['PAID_SUCCESSFULLY', 'REJECTED', 'FAILED'].includes(w.status)).length})` },
    { id: 'refunds', label: `Refunds (${refunds.filter((r) => !['COMPLETED', 'REJECTED', 'FAILED'].includes(r.status)).length})` },
    { id: 'deposits', label: 'Deposits & Ledger' },
    { id: 'investments', label: 'Products & Returns' },
    { id: 'users', label: 'Users & KYC' },
    { id: 'settings', label: 'Fee Settings' },
    { id: 'reports', label: 'Reports & Audit' },
  ];

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-4 border-b border-slate-200 dark:border-slate-800 pb-4">
        <div>
          <h2 className="font-display text-xl font-bold text-slate-900 dark:text-white">
            Administration & Financial Operations
          </h2>
          <p className="text-xs text-slate-500 dark:text-slate-400">
            Signed in as {user.role.replace(/_/g, ' ')} · Primary Currency: KES (KSh)
          </p>
        </div>

        <div className="flex flex-wrap gap-1 rounded-lg bg-slate-100 dark:bg-slate-900 p-1 text-xs font-medium">
          {tabs.map((t) => (
            <button
              key={t.id}
              type="button"
              onClick={() => setTab(t.id)}
              className={`rounded-md px-3 py-1.5 whitespace-nowrap shrink-0 transition-colors cursor-pointer ${
                tab === t.id
                  ? 'bg-white dark:bg-slate-800 text-slate-900 dark:text-white shadow-xs'
                  : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white'
              }`}
            >
              {t.label}
            </button>
          ))}
        </div>
      </div>

      {err && (
        <div className="flex items-center justify-between rounded-lg border border-red-200 bg-red-50 dark:border-red-900/60 dark:bg-red-950/40 px-4 py-3 text-xs text-red-700 dark:text-red-300">
          <span>{err}</span>
          <button type="button" onClick={() => setErr('')} className="cursor-pointer">
            <X className="h-4 w-4" />
          </button>
        </div>
      )}
      {msg && (
        <div className="flex items-center justify-between rounded-lg border border-emerald-200 bg-emerald-50 dark:border-emerald-900/60 dark:bg-emerald-950/40 px-4 py-3 text-xs text-emerald-800 dark:text-emerald-300">
          <span>{msg}</span>
          <button type="button" onClick={() => setMsg('')} className="cursor-pointer">
            <X className="h-4 w-4" />
          </button>
        </div>
      )}

      {/* ADMIN OVERVIEW */}
      {tab === 'overview' && overview && (
        <div className="space-y-6">
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
            <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-4">
              <p className="text-xs text-slate-500">Registered / Verified Investors</p>
              <p className="mt-1 font-mono text-2xl font-bold tabular-nums">
                {overview.metrics.totalUsers} / {overview.metrics.verifiedInvestors}
              </p>
            </div>
            <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-4">
              <p className="text-xs text-slate-500">Total M-Pesa Deposits</p>
              <p className="mt-1 font-mono text-2xl font-bold text-emerald-700 dark:text-emerald-400 tabular-nums">
                {formatKES(overview.metrics.totalDepositsCents)}
              </p>
            </div>
            <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-4">
              <p className="text-xs text-slate-500">Active Investment Capital</p>
              <p className="mt-1 font-mono text-2xl font-bold tabular-nums">
                {formatKES(overview.metrics.totalInvestmentCapitalCents)}
              </p>
              <p className="text-[11px] text-slate-500">
                {overview.metrics.activeInvestmentsCount} active · Returns paid:{' '}
                {formatKES(overview.metrics.returnsPaidCents)}
              </p>
            </div>
            <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-4">
              <p className="text-xs text-slate-500">Platform Fee Revenue (10% Fees)</p>
              <p className="mt-1 font-mono text-2xl font-bold text-amber-700 dark:text-amber-400 tabular-nums">
                {formatKES(overview.metrics.platformRevenueCents)}
              </p>
              <p className="text-[11px] text-slate-500">
                Withdrawal: {formatKES(overview.metrics.withdrawalFeesCents)} · Refund:{' '}
                {formatKES(overview.metrics.refundFeesCents)}
              </p>
            </div>
          </div>

          <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
            <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-5 space-y-3">
              <div className="flex items-center justify-between">
                <h3 className="font-display text-base font-bold">Financial Reconciliation Status</h3>
                {overview.reconciliation.balanced ? (
                  <span className="inline-flex items-center gap-1 text-xs font-semibold text-emerald-700 dark:text-emerald-400">
                    <CheckCircle2 className="h-4 w-4" /> Balanced
                  </span>
                ) : (
                  <span className="inline-flex items-center gap-1 text-xs font-semibold text-red-600">
                    <AlertTriangle className="h-4 w-4" /> Discrepancy Detected
                  </span>
                )}
              </div>
              <div className="grid grid-cols-2 gap-3 rounded-lg bg-slate-50 dark:bg-slate-950 p-3 text-xs font-mono tabular-nums">
                <div>
                  <span className="block font-sans text-slate-500">Assets + Expenses</span>
                  <span className="font-bold">
                    {formatKES(overview.reconciliation.assetsPlusExpensesCents)}
                  </span>
                </div>
                <div>
                  <span className="block font-sans text-slate-500">Liabilities + Revenue</span>
                  <span className="font-bold">
                    {formatKES(overview.reconciliation.liabilitiesPlusRevenueCents)}
                  </span>
                </div>
              </div>
              <button
                type="button"
                onClick={async () => {
                  await apiFetch('/api/admin/reconcile', { method: 'POST' });
                  setMsg('Ledger reconciliation verified.');
                  await loadAdminData();
                }}
                className="inline-flex items-center gap-1.5 rounded-lg border border-slate-300 dark:border-slate-700 px-3.5 py-2 text-xs font-semibold cursor-pointer"
              >
                <RefreshCw className="h-3.5 w-3.5" /> Run Ledger Reconciliation
              </button>
            </div>

            <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-5 space-y-3">
              <div className="flex items-center justify-between">
                <h3 className="font-display text-base font-bold">
                  Withdrawal SLA Deadlines (24h + 12h)
                </h3>
                <button
                  type="button"
                  onClick={async () => {
                    await apiFetch('/api/admin/sla-scan', { method: 'POST' });
                    setMsg('Withdrawal deadline alerts scanned and dispatched.');
                    await loadAdminData();
                  }}
                  className="text-xs font-semibold text-emerald-700 dark:text-emerald-400 hover:underline cursor-pointer"
                >
                  Scan Deadlines
                </button>
              </div>
              <div className="grid grid-cols-2 gap-3 text-xs">
                <div className="rounded-lg border border-slate-200 dark:border-slate-800 p-3">
                  <p className="text-slate-500">Approaching Deadlines</p>
                  <p className="mt-1 font-mono text-xl font-bold text-amber-700 dark:text-amber-400 tabular-nums">
                    {overview.metrics.withdrawalsApproachingDeadline}
                  </p>
                </div>
                <div className="rounded-lg border border-slate-200 dark:border-slate-800 p-3">
                  <p className="text-slate-500">Exceeding Deadlines</p>
                  <p className="mt-1 font-mono text-xl font-bold text-red-600 dark:text-red-400 tabular-nums">
                    {overview.metrics.withdrawalsExceedingDeadline}
                  </p>
                </div>
              </div>
              <p className="text-xs text-slate-500">
                Pending transactions across deposits, withdrawals & refunds:{' '}
                <strong className="font-mono">{overview.metrics.pendingTransactionsCount}</strong> ·
                Total Net Withdrawals Paid:{' '}
                <strong className="font-mono">
                  {formatKES(overview.metrics.totalWithdrawalsCents)}
                </strong>
              </p>
            </div>
          </div>
        </div>
      )}

      {/* WITHDRAWALS MANAGEMENT */}
      {tab === 'withdrawals' && (
        <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 overflow-hidden">
          <div className="border-b border-slate-200 dark:border-slate-800 px-5 py-4">
            <h3 className="font-display text-base font-bold">
              Withdrawal Operations Queue (10% Fee · 24h Processing · 12h Delivery)
            </h3>
          </div>
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead className="border-b border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950/50 text-slate-500">
                <tr>
                  <th className="px-4 py-3">Ref / Investor</th>
                  <th className="px-4 py-3 text-right">Requested</th>
                  <th className="px-4 py-3 text-right">10% Fee</th>
                  <th className="px-4 py-3 text-right">Net Payable</th>
                  <th className="px-4 py-3">Deadlines</th>
                  <th className="px-4 py-3">Status</th>
                  <th className="px-4 py-3">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                {withdrawals.map((w) => (
                  <tr key={w.id}>
                    <td className="px-4 py-3">
                      <p className="font-mono font-semibold">{w.reference}</p>
                      <p className="text-slate-500">
                        {w.full_name || w.email} · {w.mpesa_number}
                      </p>
                      {w.user_available_cents !== undefined && (
                        <p className="font-mono text-[11px] text-slate-500">
                          Wallet: {formatKES(w.user_available_cents)} avail ·{' '}
                          {formatKES(w.user_pending_cents || 0)} pending
                        </p>
                      )}
                    </td>
                    <td className="px-4 py-3 text-right font-mono tabular-nums">
                      {formatKES(w.requested_cents)}
                    </td>
                    <td className="px-4 py-3 text-right font-mono text-amber-700 dark:text-amber-400 tabular-nums">
                      {formatKES(w.fee_cents)}
                    </td>
                    <td className="px-4 py-3 text-right font-mono font-bold text-emerald-700 dark:text-emerald-400 tabular-nums">
                      {formatKES(w.net_cents)}
                    </td>
                    <td className="px-4 py-3 font-mono text-[11px] text-slate-500">
                      <div>24h: {new Date(w.processing_deadline_at).toLocaleString('en-KE')}</div>
                      {w.delivery_deadline_at && (
                        <div>12h: {new Date(w.delivery_deadline_at).toLocaleString('en-KE')}</div>
                      )}
                    </td>
                    <td className="px-4 py-3 font-medium">{w.status.replace(/_/g, ' ')}</td>
                    <td className="px-4 py-3">
                      <div className="flex flex-wrap gap-1.5">
                        {w.status === 'REQUEST_SUBMITTED' && (
                          <button
                            type="button"
                            onClick={() => handleWithdrawalAction(w.id, 'UNDER_REVIEW')}
                            className="rounded border border-slate-300 dark:border-slate-700 px-2 py-1 text-[11px] cursor-pointer"
                          >
                            Review
                          </button>
                        )}
                        {(w.status === 'REQUEST_SUBMITTED' ||
                          w.status === 'UNDER_REVIEW' ||
                          w.status === 'PROCESSING') && (
                          <>
                            <button
                              type="button"
                              onClick={() => handleWithdrawalAction(w.id, 'APPROVED')}
                              className="rounded bg-emerald-600 px-2 py-1 text-[11px] font-semibold text-white cursor-pointer"
                            >
                              Approve (Deduct 10%)
                            </button>
                            <button
                              type="button"
                              onClick={() => handleWithdrawalAction(w.id, 'REJECTED')}
                              className="rounded bg-red-600 px-2 py-1 text-[11px] font-semibold text-white cursor-pointer"
                            >
                              Reject
                            </button>
                          </>
                        )}
                        {w.status === 'APPROVED' && (
                          <button
                            type="button"
                            onClick={() => handleWithdrawalAction(w.id, 'PAYMENT_INITIATED')}
                            className="rounded bg-slate-900 dark:bg-emerald-600 px-2 py-1 text-[11px] font-semibold text-white cursor-pointer"
                          >
                            Initiate M-Pesa
                          </button>
                        )}
                        {(w.status === 'APPROVED' || w.status === 'PAYMENT_INITIATED') && (
                          <>
                            <button
                              type="button"
                              onClick={() => handleWithdrawalAction(w.id, 'PAID_SUCCESSFULLY')}
                              className="rounded bg-emerald-600 px-2 py-1 text-[11px] font-semibold text-white cursor-pointer"
                            >
                              Mark Paid
                            </button>
                            <button
                              type="button"
                              onClick={() => handleWithdrawalAction(w.id, 'FAILED')}
                              className="rounded bg-red-600 px-2 py-1 text-[11px] font-semibold text-white cursor-pointer"
                            >
                              Fail & Reverse
                            </button>
                          </>
                        )}
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* REFUNDS MANAGEMENT */}
      {tab === 'refunds' && (
        <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 overflow-hidden">
          <div className="border-b border-slate-200 dark:border-slate-800 px-5 py-4">
            <h3 className="font-display text-base font-bold">
              Refund Management Queue (10% Processing Fee)
            </h3>
          </div>
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead className="border-b border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950/50 text-slate-500">
                <tr>
                  <th className="px-4 py-3">Ref / Investor</th>
                  <th className="px-4 py-3 text-right">Original</th>
                  <th className="px-4 py-3 text-right">10% Fee</th>
                  <th className="px-4 py-3 text-right">Net Refund</th>
                  <th className="px-4 py-3">Reason</th>
                  <th className="px-4 py-3">Status</th>
                  <th className="px-4 py-3">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                {refunds.map((r) => (
                  <tr key={r.id}>
                    <td className="px-4 py-3">
                      <p className="font-mono font-semibold">{r.reference}</p>
                      <p className="text-slate-500">
                        {r.email} · {r.deposit_reference}
                      </p>
                      {r.user_available_cents !== undefined && (
                        <p className="font-mono text-[11px] text-slate-500">
                          Wallet: {formatKES(r.user_available_cents)} avail ·{' '}
                          {formatKES(r.user_pending_cents || 0)} pending
                        </p>
                      )}
                    </td>
                    <td className="px-4 py-3 text-right font-mono tabular-nums">
                      {formatKES(r.original_amount_cents)}
                    </td>
                    <td className="px-4 py-3 text-right font-mono text-amber-700 dark:text-amber-400 tabular-nums">
                      {formatKES(r.fee_cents)}
                    </td>
                    <td className="px-4 py-3 text-right font-mono font-bold text-emerald-700 dark:text-emerald-400 tabular-nums">
                      {formatKES(r.net_refund_cents)}
                    </td>
                    <td className="px-4 py-3 max-w-xs truncate">{r.reason}</td>
                    <td className="px-4 py-3 font-medium">{r.status}</td>
                    <td className="px-4 py-3">
                      <div className="flex flex-wrap gap-1.5">
                        {(r.status === 'REQUESTED' || r.status === 'UNDER_REVIEW') && (
                          <>
                            <button
                              type="button"
                              onClick={() => handleRefundAction(r.id, 'APPROVED')}
                              className="rounded bg-slate-900 dark:bg-emerald-600 px-2 py-1 text-[11px] font-semibold text-white cursor-pointer"
                            >
                              Approve
                            </button>
                            <button
                              type="button"
                              onClick={() => handleRefundAction(r.id, 'REJECTED')}
                              className="rounded bg-red-600 px-2 py-1 text-[11px] font-semibold text-white cursor-pointer"
                            >
                              Reject
                            </button>
                          </>
                        )}
                        {(r.status === 'APPROVED' || r.status === 'PROCESSING') && (
                          <button
                            type="button"
                            onClick={() => handleRefundAction(r.id, 'COMPLETED')}
                            className="rounded bg-emerald-600 px-2 py-1 text-[11px] font-semibold text-white cursor-pointer"
                          >
                            Complete & Deduct 10%
                          </button>
                        )}
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* DEPOSITS & CALLBACKS */}
      {tab === 'deposits' && (
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
          <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-5">
            <h3 className="font-display text-base font-bold mb-3">
              M-Pesa Till {tillNumber} Deposits
            </h3>
            <div className="space-y-2 max-h-96 overflow-y-auto text-xs">
              {deposits.map((d) => (
                <div key={d.id} className="rounded-lg border border-slate-200 dark:border-slate-800 p-3">
                  <div className="flex justify-between font-mono">
                    <span className="font-semibold">{d.reference}</span>
                    <span className="font-bold">{formatKES(d.amount_cents)}</span>
                  </div>
                  <p className="mt-1 text-slate-500">
                    {d.email} · {d.phone_number} → Till {d.till_number || tillNumber} · {d.status}{' '}
                    {d.mpesa_receipt_number ? `· ${d.mpesa_receipt_number}` : ''}
                  </p>
                  {d.user_available_cents !== undefined && (
                    <p className="mt-0.5 font-mono text-[11px] text-slate-500">
                      User Available Wallet: {formatKES(d.user_available_cents)}
                      {d.status === 'COMPLETED'
                        ? ' (Credited)'
                        : d.status === 'FAILED'
                        ? ' (Denied / Failed — Not Credited)'
                        : ' (Pending Approval)'}
                    </p>
                  )}
                  {d.status === 'PENDING' && (
                    <div className="mt-2 flex flex-wrap gap-2">
                      <button
                        type="button"
                        onClick={async () => {
                          setErr('');
                          setMsg('');
                          try {
                            const res = await apiFetch<{
                              userWallet?: { available_cents: number };
                            }>(`/api/admin/deposits/${d.id}/confirm-till`, {
                              method: 'POST',
                              body: JSON.stringify({ decision: 'CONFIRMED' }),
                            });
                            const balNote = res.userWallet
                              ? ` User wallet balance is now ${formatKES(res.userWallet.available_cents)}.`
                              : '';
                            setMsg(
                              `Till ${d.till_number || tillNumber} deposit ${d.reference} approved & ${formatKES(d.amount_cents)} credited.${balNote}`
                            );
                            await Promise.all([loadAdminData(), onAccountDataChanged?.()]);
                          } catch (e) {
                            setErr(e instanceof Error ? e.message : 'Verification failed');
                          }
                        }}
                        className="rounded bg-emerald-600 px-2.5 py-1 text-[11px] font-semibold text-white cursor-pointer"
                      >
                        Approve & Credit Wallet
                      </button>
                      <button
                        type="button"
                        onClick={async () => {
                          setErr('');
                          setMsg('');
                          try {
                            const res = await apiFetch<{
                              userWallet?: { available_cents: number };
                            }>(`/api/admin/deposits/${d.id}/confirm-till`, {
                              method: 'POST',
                              body: JSON.stringify({
                                decision: 'REJECTED',
                                reason: 'M-Pesa confirmation code not matched on Till statement',
                              }),
                            });
                            const balNote = res.userWallet
                              ? ` User wallet remains ${formatKES(res.userWallet.available_cents)}.`
                              : '';
                            setMsg(`Deposit ${d.reference} denied (not credited).${balNote}`);
                            await Promise.all([loadAdminData(), onAccountDataChanged?.()]);
                          } catch (e) {
                            setErr(e instanceof Error ? e.message : 'Rejection failed');
                          }
                        }}
                        className="rounded bg-red-600 px-2.5 py-1 text-[11px] font-semibold text-white cursor-pointer"
                      >
                        Deny / Reject
                      </button>
                    </div>
                  )}
                </div>
              ))}
            </div>
          </div>

          <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-5">
            <h3 className="font-display text-base font-bold mb-3">Safaricom Callback Verification Log</h3>
            <div className="space-y-2 max-h-96 overflow-y-auto text-xs font-mono">
              {callbacks.map((c) => (
                <div key={c.id} className="rounded-lg border border-slate-200 dark:border-slate-800 p-3">
                  <div className="flex justify-between">
                    <span>{c.checkout_request_id}</span>
                    <span className={c.signature_valid ? 'text-emerald-600' : 'text-amber-600'}>
                      {c.signature_valid ? 'HMAC Verified' : 'Unverified'}
                    </span>
                  </div>
                  <p className="mt-1 text-[11px] text-slate-500">
                    Code: {c.result_code} · {c.result_desc}
                  </p>
                </div>
              ))}
            </div>
          </div>
        </div>
      )}

      {/* PRODUCTS & RETURNS */}
      {tab === 'investments' && (
        <div className="space-y-6">
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
            {/* Create Product */}
            <form
              onSubmit={async (e) => {
                e.preventDefault();
                setErr('');
                setMsg('');
                try {
                  await apiFetch('/api/admin/products', {
                    method: 'POST',
                    body: JSON.stringify({
                      name: prodName,
                      category: prodCategory,
                      description: prodDesc,
                      minAmountKes: Number(prodMinKes),
                      maxAmountKes: Number(prodMaxKes),
                      durationDays: Number(prodDays),
                      expectedReturnPercent: Number(prodRatePct),
                      returnType: prodReturnType,
                      riskLevel: prodRisk,
                      paymentFrequency: 'At Maturity',
                      managementFeePercent: 1,
                      termsText:
                        'Capital is allocated per Kenyan custodial investment agreement and settled in KES.',
                      riskDisclosure:
                        'Returns depend on underlying asset performance and prevailing CBK/market conditions.',
                      regulatoryNote:
                        'Subject to Kenyan CMA disclosure standards and AML verification.',
                    }),
                  });
                  setProdName('');
                  setProdDesc('');
                  setMsg('New investment product published to Marketplace.');
                  await onProductsChanged();
                  await loadAdminData();
                } catch (e) {
                  setErr(e instanceof Error ? e.message : 'Failed to create product');
                }
              }}
              className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-5 space-y-3 text-xs"
            >
              <h3 className="font-display text-base font-bold">Create Investment Product</h3>
              <input
                type="text"
                required
                placeholder="Product Name"
                value={prodName}
                onChange={(e) => setProdName(e.target.value)}
                className="w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2"
              />
              <div className="grid grid-cols-3 gap-2">
                <select
                  value={prodCategory}
                  onChange={(e) => setProdCategory(e.target.value)}
                  className="rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 px-2 py-2"
                >
                  {INVESTMENT_CATEGORIES.map((c) => (
                    <option key={c} value={c}>
                      {c}
                    </option>
                  ))}
                </select>
                <select
                  value={prodReturnType}
                  onChange={(e) => setProdReturnType(e.target.value as 'GUARANTEED' | 'PROJECTED')}
                  className="rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 px-2 py-2"
                >
                  <option value="PROJECTED">Projected</option>
                  <option value="GUARANTEED">Guaranteed</option>
                </select>
                <select
                  value={prodRisk}
                  onChange={(e) => setProdRisk(e.target.value as 'LOW' | 'MEDIUM' | 'HIGH')}
                  className="rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 px-2 py-2"
                >
                  <option value="LOW">Low Risk</option>
                  <option value="MEDIUM">Medium Risk</option>
                  <option value="HIGH">High Risk</option>
                </select>
              </div>
              <textarea
                required
                rows={2}
                placeholder="Investment thesis & asset backing description..."
                value={prodDesc}
                onChange={(e) => setProdDesc(e.target.value)}
                className="w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2"
              />
              <div className="grid grid-cols-4 gap-2 font-mono">
                <input
                  type="number"
                  required
                  value={prodMinKes}
                  onChange={(e) => setProdMinKes(e.target.value)}
                  placeholder="Min KES"
                  className="rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 px-2 py-2"
                />
                <input
                  type="number"
                  required
                  value={prodMaxKes}
                  onChange={(e) => setProdMaxKes(e.target.value)}
                  placeholder="Max KES"
                  className="rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 px-2 py-2"
                />
                <input
                  type="number"
                  required
                  value={prodDays}
                  onChange={(e) => setProdDays(e.target.value)}
                  placeholder="Days"
                  className="rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 px-2 py-2"
                />
                <input
                  type="number"
                  step="0.1"
                  required
                  value={prodRatePct}
                  onChange={(e) => setProdRatePct(e.target.value)}
                  placeholder="% p.a."
                  className="rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 px-2 py-2"
                />
              </div>
              <button
                type="submit"
                className="rounded-lg bg-slate-900 dark:bg-emerald-600 px-4 py-2 font-semibold text-white cursor-pointer"
              >
                Publish Investment Product
              </button>
            </form>

            {/* Distribute Return */}
            <form
              onSubmit={async (e) => {
                e.preventDefault();
                setErr('');
                setMsg('');
                try {
                  await apiFetch('/api/admin/returns/distribute', {
                    method: 'POST',
                    body: JSON.stringify({
                      investmentId: retInvId,
                      returnKes: Number(retAmountKes),
                      returnPeriod: retPeriod,
                      maturePrincipal: retMature,
                    }),
                  });
                  setRetAmountKes('');
                  setMsg('Investment return credited to investor KES wallet.');
                  await Promise.all([loadAdminData(), onAccountDataChanged?.()]);
                } catch (e) {
                  setErr(e instanceof Error ? e.message : 'Return distribution failed');
                }
              }}
              className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-5 space-y-3 text-xs"
            >
              <h3 className="font-display text-base font-bold">Distribute Investment Returns (KES)</h3>
              <select
                required
                value={retInvId}
                onChange={(e) => setRetInvId(e.target.value)}
                className="w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2"
              >
                <option value="">-- Select Active Investment --</option>
                {adminInvestments
                  .filter((i) => i.status === 'ACTIVE')
                  .map((i) => (
                    <option key={i.id} value={i.id}>
                      {i.reference} · {i.email} · {i.product_name} ({formatKES(i.principal_cents)})
                    </option>
                  ))}
              </select>
              <div className="grid grid-cols-2 gap-3">
                <input
                  type="number"
                  step="0.01"
                  required
                  placeholder="Return Amount (KES)"
                  value={retAmountKes}
                  onChange={(e) => setRetAmountKes(e.target.value)}
                  className="rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2 font-mono"
                />
                <input
                  type="text"
                  required
                  placeholder="Period Label"
                  value={retPeriod}
                  onChange={(e) => setRetPeriod(e.target.value)}
                  className="rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2"
                />
              </div>
              <label className="flex items-center gap-2 cursor-pointer">
                <input
                  type="checkbox"
                  checked={retMature}
                  onChange={(e) => setRetMature(e.target.checked)}
                />
                <span>Also settle & return principal to available wallet (Maturity)</span>
              </label>
              <button
                type="submit"
                className="rounded-lg bg-emerald-600 px-4 py-2 font-semibold text-white hover:bg-emerald-700 cursor-pointer"
              >
                Approve & Credit Return
              </button>
            </form>
          </div>

          <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-5">
            <h3 className="font-display text-base font-bold mb-3">Product Catalog Management</h3>
            <div className="space-y-2 text-xs">
              {products.map((p) => (
                <div
                  key={p.id}
                  className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-slate-200 dark:border-slate-800 p-3"
                >
                  <div>
                    <span className="font-semibold">{p.name}</span>
                    <span className="ml-2 text-slate-500">
                      {p.category} · {(p.expected_return_bps / 100).toFixed(2)}% p.a. ({p.return_type})
                    </span>
                  </div>
                  <div className="flex items-center gap-2">
                    <span className="font-mono">{p.status}</span>
                    <button
                      type="button"
                      onClick={async () => {
                        await apiFetch(`/api/admin/products/${p.id}`, {
                          method: 'PATCH',
                          body: JSON.stringify({ status: p.status === 'OPEN' ? 'PAUSED' : 'OPEN' }),
                        });
                        await onProductsChanged();
                      }}
                      className="rounded border border-slate-300 dark:border-slate-700 px-2.5 py-1 cursor-pointer"
                    >
                      {p.status === 'OPEN' ? 'Pause' : 'Reopen'}
                    </button>
                  </div>
                </div>
              ))}
            </div>
          </div>
        </div>
      )}

      {/* USERS & KYC */}
      {tab === 'users' && (
        <div className="space-y-6">
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
            <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-5">
              <h3 className="font-display text-base font-bold mb-3">KYC Verification Queue</h3>
              <div className="space-y-2.5 max-h-72 overflow-y-auto text-xs">
                {kycRows.length === 0 ? (
                  <p className="text-slate-500">No KYC submissions queued.</p>
                ) : (
                  kycRows.map((k) => (
                    <div key={k.id} className="rounded-lg border border-slate-200 dark:border-slate-800 p-3">
                      <div className="flex justify-between">
                        <span className="font-semibold">{k.full_name || k.email}</span>
                        <span className="font-mono">{k.status}</span>
                      </div>
                      <p className="mt-1 font-mono text-slate-500">
                        {k.document_type}: {k.document_number_masked} · KRA: {k.kra_pin_masked} · Ref:{' '}
                        {k.document_ref}
                      </p>
                      {k.status === 'PENDING' && (
                        <div className="mt-2 flex gap-2">
                          <button
                            type="button"
                            onClick={async () => {
                              await apiFetch(`/api/admin/kyc/${k.id}/review`, {
                                method: 'POST',
                                body: JSON.stringify({ decision: 'APPROVED' }),
                              });
                              setMsg('KYC Approved and investor marked VERIFIED.');
                              await Promise.all([loadAdminData(), onAccountDataChanged?.()]);
                            }}
                            className="rounded bg-emerald-600 px-2.5 py-1 font-semibold text-white cursor-pointer"
                          >
                            Approve KYC
                          </button>
                          <button
                            type="button"
                            onClick={async () => {
                              await apiFetch(`/api/admin/kyc/${k.id}/review`, {
                                method: 'POST',
                                body: JSON.stringify({
                                  decision: 'REJECTED',
                                  notes: 'Document reference could not be verified.',
                                }),
                              });
                              await Promise.all([loadAdminData(), onAccountDataChanged?.()]);
                            }}
                            className="rounded bg-red-600 px-2.5 py-1 font-semibold text-white cursor-pointer"
                          >
                            Reject
                          </button>
                        </div>
                      )}
                    </div>
                  ))
                )}
              </div>
            </div>

            <form
              onSubmit={async (e) => {
                e.preventDefault();
                setErr('');
                setMsg('');
                try {
                  await apiFetch('/api/admin/users/staff', {
                    method: 'POST',
                    body: JSON.stringify({
                      fullName: staffName,
                      email: staffEmail,
                      phone: staffPhone,
                      password: staffPass,
                      role: staffRole,
                    }),
                  });
                  setStaffName('');
                  setStaffEmail('');
                  setStaffPhone('');
                  setStaffPass('');
                  setMsg('Staff account created with least-privilege RBAC role.');
                  await loadAdminData();
                } catch (e) {
                  setErr(e instanceof Error ? e.message : 'Failed to create staff');
                }
              }}
              className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-5 space-y-3 text-xs"
            >
              <h3 className="font-display text-base font-bold">Provision Staff Role Account</h3>
              <div className="grid grid-cols-2 gap-2.5">
                <input
                  type="text"
                  required
                  placeholder="Full Name"
                  value={staffName}
                  onChange={(e) => setStaffName(e.target.value)}
                  className="rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2"
                />
                <input
                  type="email"
                  required
                  placeholder="Staff Email"
                  value={staffEmail}
                  onChange={(e) => setStaffEmail(e.target.value)}
                  className="rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2"
                />
                <input
                  type="tel"
                  required
                  placeholder="0712345678"
                  value={staffPhone}
                  onChange={(e) => setStaffPhone(e.target.value)}
                  className="rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2"
                />
                <input
                  type="password"
                  required
                  minLength={8}
                  placeholder="Password (8+ chars)"
                  value={staffPass}
                  onChange={(e) => setStaffPass(e.target.value)}
                  className="rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2"
                />
              </div>
              <select
                value={staffRole}
                onChange={(e) => setStaffRole(e.target.value)}
                className="w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2"
              >
                <option value={ROLES.FINANCE_OFFICER}>Finance Officer</option>
                <option value={ROLES.COMPLIANCE_OFFICER}>Compliance Officer</option>
                <option value={ROLES.INVESTMENT_MANAGER}>Investment Manager</option>
                <option value={ROLES.CUSTOMER_SUPPORT}>Customer Support</option>
                <option value={ROLES.ADMINISTRATOR}>Administrator</option>
              </select>
              <button
                type="submit"
                className="rounded-lg bg-slate-900 dark:bg-emerald-600 px-4 py-2 font-semibold text-white cursor-pointer"
              >
                Create Staff Account
              </button>
            </form>
          </div>

          <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 overflow-hidden">
            <table className="w-full text-left text-xs">
              <thead className="border-b border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950/50 text-slate-500">
                <tr>
                  <th className="px-4 py-3">User</th>
                  <th className="px-4 py-3">Role</th>
                  <th className="px-4 py-3">Status</th>
                  <th className="px-4 py-3 text-right">Available (KES)</th>
                  <th className="px-4 py-3 text-right">Pending (KES)</th>
                  <th className="px-4 py-3 text-right">Invested (KES)</th>
                  <th className="px-4 py-3">Account Control</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                {users.map((u) => (
                  <tr key={u.id}>
                    <td className="px-4 py-3">
                      <p className="font-semibold">{u.full_name || u.email}</p>
                      <p className="text-slate-500 font-mono">
                        {u.email} · {u.phone}
                      </p>
                    </td>
                    <td className="px-4 py-3">{u.role}</td>
                    <td className="px-4 py-3 font-medium">{u.status}</td>
                    <td className="px-4 py-3 text-right font-mono tabular-nums text-emerald-700 dark:text-emerald-400">
                      {formatKES(u.available_cents || 0)}
                    </td>
                    <td className="px-4 py-3 text-right font-mono tabular-nums text-amber-700 dark:text-amber-400">
                      {formatKES(u.pending_cents || 0)}
                    </td>
                    <td className="px-4 py-3 text-right font-mono tabular-nums">
                      {formatKES(u.invested_cents || 0)}
                    </td>
                    <td className="px-4 py-3">
                      <select
                        value={u.status}
                        onChange={async (e) => {
                          await apiFetch(`/api/admin/users/${u.id}/status`, {
                            method: 'PATCH',
                            body: JSON.stringify({ status: e.target.value }),
                          });
                          await loadAdminData();
                        }}
                        className="rounded border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 px-2 py-1"
                      >
                        {Object.values(ACCOUNT_STATUSES).map((s) => (
                          <option key={s} value={s}>
                            {s}
                          </option>
                        ))}
                      </select>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* FEE & TIMELINE CONFIGURATION */}
      {tab === 'settings' && (
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
          <form
            onSubmit={handleSaveSettings}
            className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-5 space-y-4 text-xs"
          >
            <div className="flex items-center gap-2">
              <ShieldCheck className="h-5 w-5 text-emerald-600" />
              <h3 className="font-display text-base font-bold">
                Financial Fee & Timeline Configuration
              </h3>
            </div>
            <p className="text-slate-500">
              Defaults: 10% withdrawal fee, 10% refund processing fee, 24h withdrawal review, 12h
              M-Pesa delivery. Changes apply only to new transactions.
            </p>
            <div className="grid grid-cols-2 gap-3 font-mono">
              <div>
                <label className="block font-sans font-medium text-slate-600 dark:text-slate-400">
                  Withdrawal Fee (%)
                </label>
                <input
                  type="number"
                  step="0.1"
                  required
                  value={wdlFeePct}
                  onChange={(e) => setWdlFeePct(e.target.value)}
                  className="mt-1 w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2"
                />
              </div>
              <div>
                <label className="block font-sans font-medium text-slate-600 dark:text-slate-400">
                  Refund Processing Fee (%)
                </label>
                <input
                  type="number"
                  step="0.1"
                  required
                  value={rfdFeePct}
                  onChange={(e) => setRfdFeePct(e.target.value)}
                  className="mt-1 w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2"
                />
              </div>
              <div>
                <label className="block font-sans font-medium text-slate-600 dark:text-slate-400">
                  Stage 1 Processing (Hours)
                </label>
                <input
                  type="number"
                  required
                  value={procHours}
                  onChange={(e) => setProcHours(e.target.value)}
                  className="mt-1 w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2"
                />
              </div>
              <div>
                <label className="block font-sans font-medium text-slate-600 dark:text-slate-400">
                  Stage 2 M-Pesa Delivery (Hours)
                </label>
                <input
                  type="number"
                  required
                  value={delivHours}
                  onChange={(e) => setDelivHours(e.target.value)}
                  className="mt-1 w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2"
                />
              </div>
              <div className="col-span-2">
                <label className="block font-sans font-medium text-slate-600 dark:text-slate-400">
                  M-Pesa Buy Goods Till Number (Destination for Investor Deposits)
                </label>
                <input
                  type="text"
                  required
                  pattern="\d{5,8}"
                  value={tillNumber}
                  onChange={(e) => setTillNumber(e.target.value)}
                  className="mt-1 w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2"
                />
              </div>
            </div>
            <div>
              <label className="block font-medium text-slate-600 dark:text-slate-400">
                Audit Reason for Change
              </label>
              <input
                type="text"
                required
                placeholder="e.g. Quarterly tariff alignment"
                value={settingsReason}
                onChange={(e) => setSettingsReason(e.target.value)}
                className="mt-1 w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2"
              />
            </div>
            {user.twoFactorEnabled && (
              <div>
                <label className="block font-medium text-slate-600 dark:text-slate-400">
                  Admin 2FA Verification Code
                </label>
                <input
                  type="text"
                  required
                  maxLength={6}
                  value={settingsTotp}
                  onChange={(e) => setSettingsTotp(e.target.value)}
                  className="mt-1 w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2 font-mono"
                />
              </div>
            )}
            <button
              type="submit"
              className="rounded-lg bg-slate-900 dark:bg-emerald-600 px-4 py-2 font-semibold text-white cursor-pointer"
            >
              Save Financial Settings
            </button>
          </form>

          <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-5">
            <h3 className="font-display text-base font-bold mb-3">Configuration Change History</h3>
            <div className="space-y-2 max-h-80 overflow-y-auto text-xs">
              {settingsHistory.length === 0 ? (
                <p className="text-slate-500">Default policy settings unchanged.</p>
              ) : (
                settingsHistory.map((h) => (
                  <div key={h.id} className="rounded-lg border border-slate-200 dark:border-slate-800 p-3">
                    <p className="font-mono font-semibold">
                      {h.setting_key}: {h.previous_value} → {h.new_value}
                    </p>
                    <p className="mt-1 text-slate-500">
                      By {h.changed_by_email} · {new Date(h.changed_at).toLocaleString('en-KE')} ·{' '}
                      {h.reason}
                    </p>
                  </div>
                ))
              )}
            </div>
          </div>
        </div>
      )}

      {/* REPORTS & AUDIT */}
      {tab === 'reports' && reportData && (
        <div className="space-y-6">
          <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-5">
            <div className="flex flex-wrap items-center justify-between gap-4">
              <div>
                <h3 className="font-display text-base font-bold">
                  KES Financial Statements & Exports
                </h3>
                <p className="text-xs text-slate-500">
                  Primary Currency: Kenyan Shillings (KES)
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <select
                  value={reportPeriod}
                  onChange={(e) =>
                    setReportPeriod(e.target.value as 'daily' | 'weekly' | 'monthly' | 'annual')
                  }
                  className="rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-1.5 text-xs"
                >
                  <option value="daily">Daily</option>
                  <option value="weekly">Weekly</option>
                  <option value="monthly">Monthly</option>
                  <option value="annual">Annual</option>
                </select>
                <button
                  type="button"
                  onClick={exportReportPdf}
                  className="inline-flex items-center gap-1.5 rounded-lg bg-slate-900 dark:bg-emerald-600 px-3.5 py-1.5 text-xs font-semibold text-white cursor-pointer"
                >
                  <Download className="h-3.5 w-3.5" /> Export PDF
                </button>
                <button
                  type="button"
                  onClick={exportReportExcel}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-slate-300 dark:border-slate-700 px-3.5 py-1.5 text-xs font-semibold cursor-pointer"
                >
                  <FileSpreadsheet className="h-3.5 w-3.5" /> Export Excel (.xlsx)
                </button>
              </div>
            </div>

            <div className="mt-4 grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-3 text-xs font-mono tabular-nums">
              <div className="rounded-lg bg-slate-50 dark:bg-slate-950 p-3">
                <span className="block font-sans text-slate-500">Deposits</span>
                <span className="font-bold">{formatKES(reportData.summary.deposits.total_cents)}</span>
              </div>
              <div className="rounded-lg bg-slate-50 dark:bg-slate-950 p-3">
                <span className="block font-sans text-slate-500">Withdrawals (Net)</span>
                <span className="font-bold">{formatKES(reportData.summary.withdrawals.net_cents)}</span>
              </div>
              <div className="rounded-lg bg-slate-50 dark:bg-slate-950 p-3">
                <span className="block font-sans text-slate-500">Withdrawal Fees</span>
                <span className="font-bold text-amber-700 dark:text-amber-400">
                  {formatKES(reportData.summary.withdrawals.fee_cents)}
                </span>
              </div>
              <div className="rounded-lg bg-slate-50 dark:bg-slate-950 p-3">
                <span className="block font-sans text-slate-500">Refund Fees</span>
                <span className="font-bold text-amber-700 dark:text-amber-400">
                  {formatKES(reportData.summary.refunds.fee_cents)}
                </span>
              </div>
              <div className="rounded-lg bg-slate-50 dark:bg-slate-950 p-3">
                <span className="block font-sans text-slate-500">Invested</span>
                <span className="font-bold">{formatKES(reportData.summary.investments.total_cents)}</span>
              </div>
              <div className="rounded-lg bg-slate-50 dark:bg-slate-950 p-3">
                <span className="block font-sans text-slate-500">Returns Paid</span>
                <span className="font-bold text-emerald-700 dark:text-emerald-400">
                  {formatKES(reportData.summary.returns.total_cents)}
                </span>
              </div>
            </div>
          </div>

          <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-5">
            <h3 className="font-display text-base font-bold mb-3">Immutable System Audit Logs</h3>
            <div className="space-y-1.5 max-h-80 overflow-y-auto text-xs font-mono">
              {auditLogs.map((l) => (
                <div
                  key={l.id}
                  className="flex flex-wrap justify-between gap-2 border-b border-slate-100 dark:border-slate-800 py-2"
                >
                  <span>
                    <strong>{l.action}</strong> · {l.entity_type}:{l.entity_id.slice(0, 8)} · by{' '}
                    {l.actor_email || 'System'} ({l.actor_role})
                  </span>
                  <span className="text-slate-500">
                    {new Date(l.created_at).toLocaleString('en-KE')}
                  </span>
                </div>
              ))}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
