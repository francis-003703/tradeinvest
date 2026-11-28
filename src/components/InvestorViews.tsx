import { useState, type FormEvent } from 'react';
import {
  Check,
  CheckCircle2,
  Clock,
  Copy,
  CreditCard,
  FileText,
  KeyRound,
  Receipt,
  ShieldAlert,
  ShieldCheck,
  Smartphone,
  Wallet,
  X,
} from 'lucide-react';
import { apiFetch, makeIdempotencyKey } from '../lib/api.ts';
import type {
  AuthUser,
  DepositRecord,
  InvestmentProduct,
  InvestorDashboardData,
  NotificationItem,
  PublicConfig,
  RefundRecord,
  WithdrawalRecord,
} from '../lib/types.ts';
import {
  ACCOUNT_STATUSES,
  INVESTMENT_CATEGORIES,
  calculateExpectedReturn,
  calculateRefundBreakdown,
  calculateWithdrawalBreakdown,
  formatKES,
  kesToCents,
} from '../shared/finance.ts';
import { AllocationChart, PortfolioPerformanceChart } from './Charts.tsx';

export type InvestorTab =
  | 'overview'
  | 'marketplace'
  | 'portfolio'
  | 'wallet'
  | 'security';

interface LedgerTx {
  id: string;
  reference: string;
  type: string;
  status: string;
  amount_cents: number;
  fee_cents: number;
  net_cents: number;
  description: string;
  created_at: string;
  ledgerEntries?: Array<{
    id: string;
    debit_account: string;
    credit_account: string;
    amount_cents: number;
    memo: string;
  }>;
}

interface SecurityBundle {
  profile: {
    full_name: string;
    national_id_masked: string | null;
    kra_pin_masked: string | null;
    mpesa_number: string;
    county: string | null;
    occupation: string | null;
    source_of_funds: string | null;
  } | null;
  kycSubmissions: Array<{
    id: string;
    document_type: string;
    document_number_masked: string;
    kra_pin_masked: string;
    status: string;
    review_notes: string | null;
    submitted_at: string;
  }>;
  devices: Array<{
    id: string;
    device_name: string;
    ip_address: string;
    last_active_at: string;
  }>;
  loginHistory: Array<{
    id: string;
    ip_address: string;
    user_agent: string;
    success: number;
    failure_reason: string | null;
    created_at: string;
  }>;
  currentSessionId: string;
}

const WITHDRAWAL_STAGE_STEPS = [
  'REQUEST_SUBMITTED',
  'UNDER_REVIEW',
  'PROCESSING',
  'APPROVED',
  'PAYMENT_INITIATED',
  'PAID_SUCCESSFULLY',
] as const;

function formatStatusLabel(s: string): string {
  return s
    .toLowerCase()
    .split('_')
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join(' ');
}

function StatusText({ status }: { status: string }) {
  const isGood =
    status === 'COMPLETED' ||
    status === 'PAID_SUCCESSFULLY' ||
    status === 'VERIFIED' ||
    status === 'APPROVED' ||
    status === 'ACTIVE' ||
    status === 'PAID';
  const isBad = status === 'FAILED' || status === 'REJECTED' || status === 'SUSPENDED' || status === 'CLOSED';
  const cls = isGood
    ? 'text-emerald-700 dark:text-emerald-400'
    : isBad
    ? 'text-red-600 dark:text-red-400'
    : 'text-amber-700 dark:text-amber-400';
  return <span className={`font-medium ${cls}`}>{formatStatusLabel(status)}</span>;
}

export function InvestorViews({
  tab,
  onChangeTab,
  user,
  publicConfig,
  dashboard,
  products,
  deposits,
  withdrawals,
  refunds,
  transactions,
  notifications,
  security,
  sandboxCodes,
  onRefresh,
  onUserUpdated,
}: {
  tab: InvestorTab;
  onChangeTab: (t: InvestorTab) => void;
  user: AuthUser;
  publicConfig: PublicConfig;
  dashboard: InvestorDashboardData | null;
  products: InvestmentProduct[];
  deposits: DepositRecord[];
  withdrawals: WithdrawalRecord[];
  refunds: RefundRecord[];
  transactions: LedgerTx[];
  notifications: NotificationItem[];
  security: SecurityBundle | null;
  sandboxCodes: { emailOtp?: string; phoneOtp?: string };
  onRefresh: () => Promise<void>;
  onUserUpdated: () => Promise<void>;
}) {
  const [bannerMsg, setBannerMsg] = useState('');
  const [bannerErr, setBannerErr] = useState('');

  // Marketplace filters & modal
  const [catFilter, setCatFilter] = useState<string>('ALL');
  const [riskFilter, setRiskFilter] = useState<string>('ALL');
  const [selectedProduct, setSelectedProduct] = useState<InvestmentProduct | null>(null);
  const [investAmountKes, setInvestAmountKes] = useState('');
  const [acceptedTerms, setAcceptedTerms] = useState(false);
  const [investing, setInvesting] = useState(false);

  // M-Pesa deposit state
  const [depMode, setDepMode] = useState<'stk' | 'manual'>('stk');
  const [depAmountKes, setDepAmountKes] = useState('10000');
  const [depPhone, setDepPhone] = useState(user.phone);
  const [manualMpesaCode, setManualMpesaCode] = useState('');
  const [tillCopied, setTillCopied] = useState(false);
  const [depLoading, setDepLoading] = useState(false);

  // Withdrawal state
  const [wdlAmountKes, setWdlAmountKes] = useState('10000');
  const [wdlPhone, setWdlPhone] = useState(security?.profile?.mpesa_number || user.phone);
  const [wdlConfirmOpen, setWdlConfirmOpen] = useState(false);
  const [wdlLoading, setWdlLoading] = useState(false);

  // Refund state
  const [rfdDepositId, setRfdDepositId] = useState('');
  const [rfdReason, setRfdReason] = useState('');
  const [rfdConfirmOpen, setRfdConfirmOpen] = useState(false);
  const [rfdLoading, setRfdLoading] = useState(false);

  // Receipt modal
  const [receiptData, setReceiptData] = useState<{
    title: string;
    reference: string;
    date: string;
    rows: Array<[string, string]>;
  } | null>(null);

  // Security & KYC forms
  const [emailOtpInput, setEmailOtpInput] = useState('');
  const [phoneOtpInput, setPhoneOtpInput] = useState('');
  const [otpHints, setOtpHints] = useState<{ emailOtp?: string; phoneOtp?: string }>(sandboxCodes);
  const [profileFullName, setProfileFullName] = useState(security?.profile?.full_name || user.fullName);
  const [profileMpesa, setProfileMpesa] = useState(security?.profile?.mpesa_number || user.phone);
  const [profileCounty, setProfileCounty] = useState(security?.profile?.county || 'Nairobi');
  const [profileOcc, setProfileOcc] = useState(security?.profile?.occupation || '');
  const [profileSource, setProfileSource] = useState(security?.profile?.source_of_funds || '');
  const [kycDocType, setKycDocType] = useState<'NATIONAL_ID' | 'PASSPORT'>('NATIONAL_ID');
  const [kycDocNumber, setKycDocNumber] = useState('');
  const [kycKraPin, setKycKraPin] = useState('');
  const [kycDocRef, setKycDocRef] = useState('');
  const [totpSetup, setTotpSetup] = useState<{ secret: string; otpauthUrl: string } | null>(null);
  const [totpVerifyCode, setTotpVerifyCode] = useState('');

  const clearAlerts = () => {
    setBannerErr('');
    setBannerMsg('');
  };

  async function handleInvest(e: FormEvent) {
    e.preventDefault();
    if (!selectedProduct) return;
    clearAlerts();
    setInvesting(true);
    try {
      const res = await apiFetch<{ reference: string }>('/api/investments', {
        method: 'POST',
        body: JSON.stringify({
          productId: selectedProduct.id,
          amountKes: Number(investAmountKes),
          acceptedTerms,
          idempotencyKey: makeIdempotencyKey(`inv_${selectedProduct.id}`),
        }),
      });
      setSelectedProduct(null);
      setInvestAmountKes('');
      setAcceptedTerms(false);
      setBannerMsg(`Investment confirmed (${res.reference}). Added to your KES portfolio.`);
      await onRefresh();
      onChangeTab('portfolio');
    } catch (err) {
      setBannerErr(err instanceof Error ? err.message : 'Investment failed');
    } finally {
      setInvesting(false);
    }
  }

  async function handleStkPush(e: FormEvent) {
    e.preventDefault();
    clearAlerts();
    setDepLoading(true);
    try {
      const res = await apiFetch<{ customerMessage: string }>('/api/deposits/stk-push', {
        method: 'POST',
        body: JSON.stringify({
          amountKes: Number(depAmountKes),
          phone: depPhone,
          idempotencyKey: makeIdempotencyKey('dep'),
        }),
      });
      setBannerMsg(res.customerMessage);
      await onRefresh();
    } catch (err) {
      setBannerErr(err instanceof Error ? err.message : 'STK Push failed');
    } finally {
      setDepLoading(false);
    }
  }

  async function handleManualTillSubmit(e: FormEvent) {
    e.preventDefault();
    clearAlerts();
    setDepLoading(true);
    try {
      const res = await apiFetch<{ message: string }>('/api/deposits/till-manual', {
        method: 'POST',
        body: JSON.stringify({
          amountKes: Number(depAmountKes),
          phone: depPhone,
          mpesaCode: manualMpesaCode.trim().toUpperCase(),
          idempotencyKey: makeIdempotencyKey('till'),
        }),
      });
      setManualMpesaCode('');
      setBannerMsg(res.message);
      await onRefresh();
    } catch (err) {
      setBannerErr(err instanceof Error ? err.message : 'Till submission failed');
    } finally {
      setDepLoading(false);
    }
  }

  function handleCopyTill() {
    navigator.clipboard?.writeText(publicConfig.mpesaTillNumber).catch(() => {});
    setTillCopied(true);
    setTimeout(() => setTillCopied(false), 2000);
  }

  async function handleSandboxDepositOutcome(
    depositId: string,
    outcome: 'SUCCESS' | 'CANCELLED' | 'INSUFFICIENT_FUNDS' | 'TIMEOUT'
  ) {
    clearAlerts();
    try {
      await apiFetch(`/api/deposits/${depositId}/sandbox-simulate`, {
        method: 'POST',
        body: JSON.stringify({ outcome }),
      });
      setBannerMsg(
        outcome === 'SUCCESS'
          ? 'M-Pesa callback confirmed and wallet credited in KES.'
          : `Simulated M-Pesa failure (${outcome}) recorded cleanly.`
      );
      await onRefresh();
    } catch (err) {
      setBannerErr(err instanceof Error ? err.message : 'Simulation failed');
    }
  }

  async function handleQueryDarajaStatus(depositId: string) {
    clearAlerts();
    try {
      const res = await apiFetch<{
        pending: boolean;
        message?: string;
        deposit?: { status: string };
      }>(`/api/deposits/${depositId}/query-status`, {
        method: 'POST',
      });
      if (res.pending) {
        setBannerMsg(res.message || 'M-Pesa prompt is still awaiting PIN confirmation.');
      } else if (res.deposit?.status === 'COMPLETED') {
        setBannerMsg('M-Pesa Daraja payment confirmed and KES wallet credited.');
      } else {
        setBannerMsg('M-Pesa transaction status updated.');
      }
      await onRefresh();
    } catch (err) {
      setBannerErr(err instanceof Error ? err.message : 'Unable to check M-Pesa status');
    }
  }

  async function handleConfirmWithdrawal() {
    clearAlerts();
    setWdlLoading(true);
    try {
      await apiFetch('/api/withdrawals', {
        method: 'POST',
        body: JSON.stringify({
          amountKes: Number(wdlAmountKes),
          mpesaNumber: wdlPhone,
          idempotencyKey: makeIdempotencyKey('wdl'),
        }),
      });
      setWdlConfirmOpen(false);
      setBannerMsg(
        'Withdrawal request submitted. Funds reserved; Stage 1 processing within 24h, Stage 2 M-Pesa delivery within 12h after approval.'
      );
      await onRefresh();
    } catch (err) {
      setBannerErr(err instanceof Error ? err.message : 'Withdrawal failed');
    } finally {
      setWdlLoading(false);
    }
  }

  async function handleConfirmRefund() {
    clearAlerts();
    setRfdLoading(true);
    try {
      await apiFetch('/api/refunds', {
        method: 'POST',
        body: JSON.stringify({
          depositId: rfdDepositId,
          reason: rfdReason,
          idempotencyKey: makeIdempotencyKey('rfd'),
        }),
      });
      setRfdConfirmOpen(false);
      setRfdDepositId('');
      setRfdReason('');
      setBannerMsg('Refund request submitted with 10% processing fee disclosure.');
      await onRefresh();
    } catch (err) {
      setBannerErr(err instanceof Error ? err.message : 'Refund failed');
    } finally {
      setRfdLoading(false);
    }
  }

  async function handleVerifyOtp(purpose: 'EMAIL_VERIFY' | 'PHONE_VERIFY', code: string) {
    clearAlerts();
    try {
      await apiFetch('/api/auth/verify-otp', {
        method: 'POST',
        body: JSON.stringify({ purpose, code }),
      });
      setBannerMsg(
        purpose === 'EMAIL_VERIFY' ? 'Email verified successfully.' : 'Mobile number verified successfully.'
      );
      await onUserUpdated();
    } catch (err) {
      setBannerErr(err instanceof Error ? err.message : 'Verification failed');
    }
  }

  async function handleResendOtp(purpose: 'EMAIL_VERIFY' | 'PHONE_VERIFY') {
    clearAlerts();
    try {
      const res = await apiFetch<{ sandboxOtp?: string }>('/api/auth/request-otp', {
        method: 'POST',
        body: JSON.stringify({ email: user.email, purpose }),
      });
      if (res.sandboxOtp) {
        setOtpHints((prev) => ({
          ...prev,
          ...(purpose === 'EMAIL_VERIFY' ? { emailOtp: res.sandboxOtp } : { phoneOtp: res.sandboxOtp }),
        }));
      }
      setBannerMsg('Verification code sent.');
    } catch (err) {
      setBannerErr(err instanceof Error ? err.message : 'Failed to send code');
    }
  }

  async function handleSaveProfile(e: FormEvent) {
    e.preventDefault();
    clearAlerts();
    try {
      await apiFetch('/api/investor/profile', {
        method: 'PUT',
        body: JSON.stringify({
          fullName: profileFullName,
          mpesaNumber: profileMpesa,
          county: profileCounty,
          occupation: profileOcc,
          sourceOfFunds: profileSource,
        }),
      });
      setBannerMsg('Investor profile updated.');
      await onUserUpdated();
    } catch (err) {
      setBannerErr(err instanceof Error ? err.message : 'Failed to save profile');
    }
  }

  async function handleSubmitKyc(e: FormEvent) {
    e.preventDefault();
    clearAlerts();
    try {
      await apiFetch('/api/investor/kyc', {
        method: 'POST',
        body: JSON.stringify({
          documentType: kycDocType,
          documentNumber: kycDocNumber,
          kraPin: kycKraPin,
          documentRef: kycDocRef,
        }),
      });
      setKycDocNumber('');
      setKycKraPin('');
      setKycDocRef('');
      setBannerMsg('KYC identity documents submitted for Compliance Officer review.');
      await onUserUpdated();
    } catch (err) {
      setBannerErr(err instanceof Error ? err.message : 'KYC submission failed');
    }
  }

  const withdrawalQuote = (() => {
    const val = Number(wdlAmountKes);
    if (!Number.isFinite(val) || val <= 0) return null;
    try {
      return calculateWithdrawalBreakdown(
        kesToCents(val),
        Math.round(publicConfig.withdrawalFeePercent * 100)
      );
    } catch {
      return null;
    }
  })();

  const eligibleRefundDeposits = deposits.filter(
    (d) => d.status === 'COMPLETED' && !d.refund_status
  );

  const selectedRefundDeposit = eligibleRefundDeposits.find((d) => d.id === rfdDepositId);
  const refundQuote = selectedRefundDeposit
    ? calculateRefundBreakdown(
        selectedRefundDeposit.amount_cents,
        Math.round(publicConfig.refundFeePercent * 100)
      )
    : null;

  return (
    <div className="space-y-6">
      {bannerErr && (
        <div className="flex items-center justify-between rounded-lg border border-red-200 bg-red-50 dark:border-red-900/60 dark:bg-red-950/40 px-4 py-3 text-sm text-red-700 dark:text-red-300">
          <span>{bannerErr}</span>
          <button type="button" onClick={() => setBannerErr('')} className="cursor-pointer">
            <X className="h-4 w-4" />
          </button>
        </div>
      )}
      {bannerMsg && (
        <div className="flex items-center justify-between rounded-lg border border-emerald-200 bg-emerald-50 dark:border-emerald-900/60 dark:bg-emerald-950/40 px-4 py-3 text-sm text-emerald-800 dark:text-emerald-300">
          <span>{bannerMsg}</span>
          <button type="button" onClick={() => setBannerMsg('')} className="cursor-pointer">
            <X className="h-4 w-4" />
          </button>
        </div>
      )}

      {user.status !== ACCOUNT_STATUSES.VERIFIED && (
        <div className="flex flex-wrap items-center justify-between gap-4 rounded-xl border border-amber-200 bg-amber-50/70 dark:border-amber-900/60 dark:bg-amber-950/30 px-5 py-3.5 text-sm">
          <div className="flex items-center gap-3 text-amber-900 dark:text-amber-200">
            <ShieldAlert className="h-5 w-5 shrink-0" />
            <span>
              Account status: <strong>{formatStatusLabel(user.status)}</strong>. Complete email,
              phone, and KYC identity verification to unlock M-Pesa withdrawals.
            </span>
          </div>
          <button
            type="button"
            onClick={() => onChangeTab('security')}
            className="rounded-lg bg-amber-900 px-3.5 py-1.5 text-xs font-semibold text-white hover:bg-amber-800 dark:bg-amber-600 cursor-pointer whitespace-nowrap shrink-0"
          >
            Complete Verification
          </button>
        </div>
      )}

      {/* OVERVIEW TAB */}
      {tab === 'overview' && dashboard && (
        <div className="space-y-6">
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
            <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-5">
              <p className="text-xs font-medium text-slate-500 dark:text-slate-400">
                Total Portfolio Value (KES)
              </p>
              <p className="mt-2 font-mono text-2xl font-bold text-slate-900 dark:text-white tabular-nums">
                {formatKES(dashboard.summary.totalPortfolioValueCents)}
              </p>
              <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
                {dashboard.summary.activeInvestmentsCount} active ·{' '}
                {dashboard.summary.completedInvestmentsCount} completed
              </p>
            </div>

            <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-5">
              <p className="text-xs font-medium text-slate-500 dark:text-slate-400">
                Available Wallet Balance
              </p>
              <p className="mt-2 font-mono text-2xl font-bold text-emerald-700 dark:text-emerald-400 tabular-nums">
                {formatKES(dashboard.summary.availableBalanceCents)}
              </p>
              <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
                Pending reserved: {formatKES(dashboard.summary.pendingBalanceCents)}
                {(dashboard.summary.pendingDepositsCents || 0) > 0
                  ? ` · Pending deposits: ${formatKES(dashboard.summary.pendingDepositsCents || 0)}`
                  : ''}
              </p>
            </div>

            <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-5">
              <p className="text-xs font-medium text-slate-500 dark:text-slate-400">
                Total Invested Capital
              </p>
              <p className="mt-2 font-mono text-2xl font-bold text-slate-900 dark:text-white tabular-nums">
                {formatKES(dashboard.summary.investedBalanceCents)}
              </p>
              <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
                Realized returns: {formatKES(dashboard.summary.totalRealizedReturnsCents)} · Accrued:{' '}
                {formatKES(dashboard.summary.unrealizedGainsCents)}
              </p>
            </div>
          </div>

          <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
            <div className="lg:col-span-7 rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-5">
              <div className="flex items-center justify-between mb-4">
                <div>
                  <h3 className="font-display text-base font-semibold text-slate-900 dark:text-white">
                    Portfolio Performance (KES)
                  </h3>
                  <p className="text-xs text-slate-500 dark:text-slate-400">
                    Computed from verified ledger deposits, returns, and payouts
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => onChangeTab('wallet')}
                  className="text-xs font-semibold text-emerald-700 dark:text-emerald-400 hover:underline cursor-pointer"
                >
                  Deposit via M-Pesa →
                </button>
              </div>
              <PortfolioPerformanceChart data={dashboard.performanceSeries} />
            </div>

            <div className="lg:col-span-5 rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-5">
              <div className="mb-4">
                <h3 className="font-display text-base font-semibold text-slate-900 dark:text-white">
                  Asset Allocation
                </h3>
                <p className="text-xs text-slate-500 dark:text-slate-400">
                  Active capital distribution across Kenyan asset classes
                </p>
              </div>
              <AllocationChart items={dashboard.allocationByCategory} />
            </div>
          </div>

          <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
            {/* Upcoming Maturities */}
            <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-5">
              <div className="flex items-center justify-between mb-3">
                <h3 className="font-display text-base font-semibold text-slate-900 dark:text-white">
                  Upcoming Maturity Dates
                </h3>
                <button
                  type="button"
                  onClick={() => onChangeTab('marketplace')}
                  className="text-xs font-medium text-emerald-700 dark:text-emerald-400 hover:underline cursor-pointer"
                >
                  Browse Products
                </button>
              </div>
              {dashboard.upcomingMaturities.length === 0 ? (
                <p className="py-8 text-center text-sm text-slate-500 dark:text-slate-400">
                  No active investments yet. Explore the marketplace to deploy KES capital.
                </p>
              ) : (
                <div className="divide-y divide-slate-100 dark:divide-slate-800">
                  {dashboard.upcomingMaturities.map((m) => (
                    <div key={m.id} className="flex items-center justify-between py-3 text-sm">
                      <div className="min-w-0 pr-3">
                        <p className="truncate font-medium text-slate-900 dark:text-white">
                          {m.product_name}
                        </p>
                        <p className="text-xs text-slate-500 dark:text-slate-400 font-mono">
                          {m.reference} · Matures {m.maturity_date}
                        </p>
                      </div>
                      <div className="text-right font-mono tabular-nums shrink-0">
                        <p className="font-semibold text-slate-900 dark:text-white">
                          {formatKES(m.principal_cents)}
                        </p>
                        <p className="text-xs text-emerald-700 dark:text-emerald-400">
                          +{formatKES(m.expected_return_cents)} est.
                        </p>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>

            {/* Recent Transactions */}
            <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-5">
              <div className="flex items-center justify-between mb-3">
                <h3 className="font-display text-base font-semibold text-slate-900 dark:text-white">
                  Recent Ledger Activity
                </h3>
                <button
                  type="button"
                  onClick={() => onChangeTab('wallet')}
                  className="text-xs font-medium text-emerald-700 dark:text-emerald-400 hover:underline cursor-pointer"
                >
                  Full Ledger
                </button>
              </div>
              {dashboard.recentTransactions.length === 0 ? (
                <p className="py-8 text-center text-sm text-slate-500 dark:text-slate-400">
                  No transactions recorded yet.
                </p>
              ) : (
                <div className="divide-y divide-slate-100 dark:divide-slate-800">
                  {dashboard.recentTransactions.slice(0, 5).map((tx) => (
                    <div key={tx.id} className="flex items-center justify-between py-3 text-sm">
                      <div className="min-w-0 pr-3">
                        <p className="truncate font-medium text-slate-900 dark:text-white">
                          {tx.description}
                        </p>
                        <p className="text-xs text-slate-500 dark:text-slate-400 font-mono">
                          {tx.reference} · {new Date(tx.created_at).toLocaleDateString('en-KE')}
                        </p>
                      </div>
                      <div className="text-right font-mono tabular-nums shrink-0">
                        <p className="font-semibold text-slate-900 dark:text-white">
                          {formatKES(tx.amount_cents)}
                        </p>
                        <p className="text-xs">
                          <StatusText status={tx.status} />
                        </p>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      {/* MARKETPLACE TAB */}
      {tab === 'marketplace' && (
        <div className="space-y-6">
          <div className="flex flex-wrap items-center justify-between gap-4">
            <div>
              <h2 className="font-display text-xl font-bold text-slate-900 dark:text-white">
                Investment Marketplace (KES)
              </h2>
              <p className="text-xs text-slate-500 dark:text-slate-400">
                Available Balance: <strong className="font-mono">{formatKES(dashboard?.summary.availableBalanceCents || 0)}</strong>
              </p>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <select
                value={catFilter}
                onChange={(e) => setCatFilter(e.target.value)}
                className="rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 px-3 py-1.5 text-xs font-medium text-slate-800 dark:text-slate-200"
              >
                <option value="ALL">All Categories</option>
                {INVESTMENT_CATEGORIES.map((c) => (
                  <option key={c} value={c}>
                    {c}
                  </option>
                ))}
              </select>

              <select
                value={riskFilter}
                onChange={(e) => setRiskFilter(e.target.value)}
                className="rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 px-3 py-1.5 text-xs font-medium text-slate-800 dark:text-slate-200"
              >
                <option value="ALL">All Risk Levels</option>
                <option value="LOW">Low Risk</option>
                <option value="MEDIUM">Medium Risk</option>
                <option value="HIGH">High Risk</option>
              </select>
            </div>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-6">
            {products
              .filter((p) => (catFilter === 'ALL' ? true : p.category === catFilter))
              .filter((p) => (riskFilter === 'ALL' ? true : p.risk_level === riskFilter))
              .map((p) => (
                <article
                  key={p.id}
                  className="flex flex-col justify-between overflow-hidden rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900"
                >
                  <div>
                    <div className="h-40 w-full bg-slate-100 dark:bg-slate-800 overflow-hidden">
                      {p.image_url && (
                        <img
                          src={p.image_url}
                          alt={p.name}
                          referrerPolicy="no-referrer"
                          className="h-full w-full object-cover"
                        />
                      )}
                    </div>
                    <div className="p-5">
                      <p className="text-xs text-slate-500 dark:text-slate-400">
                        {p.category} · {p.return_type === 'GUARANTEED' ? 'Guaranteed Return' : 'Projected Return'} · {p.risk_level} Risk
                      </p>
                      <h3 className="mt-1.5 font-display text-lg font-semibold text-slate-900 dark:text-white">
                        {p.name}
                      </h3>
                      <p className="mt-2 text-xs leading-relaxed text-slate-600 dark:text-slate-300">
                        {p.description}
                      </p>

                      <dl className="mt-4 grid grid-cols-2 gap-y-2 gap-x-4 border-t border-slate-100 dark:border-slate-800 pt-3 text-xs">
                        <div>
                          <dt className="text-slate-500 dark:text-slate-400">Yield</dt>
                          <dd className="font-mono font-bold text-emerald-700 dark:text-emerald-400 tabular-nums">
                            {(p.expected_return_bps / 100).toFixed(2)}% p.a.
                          </dd>
                        </div>
                        <div>
                          <dt className="text-slate-500 dark:text-slate-400">Duration</dt>
                          <dd className="font-mono font-semibold text-slate-900 dark:text-white tabular-nums">
                            {p.duration_days} days
                          </dd>
                        </div>
                        <div>
                          <dt className="text-slate-500 dark:text-slate-400">Minimum</dt>
                          <dd className="font-mono font-semibold text-slate-900 dark:text-white tabular-nums">
                            {formatKES(p.min_amount_cents, { includeDecimals: false })}
                          </dd>
                        </div>
                        <div>
                          <dt className="text-slate-500 dark:text-slate-400">Payouts</dt>
                          <dd className="font-medium text-slate-800 dark:text-slate-200 truncate">
                            {p.payment_frequency}
                          </dd>
                        </div>
                      </dl>
                    </div>
                  </div>

                  <div className="border-t border-slate-100 dark:border-slate-800 p-4">
                    <button
                      type="button"
                      disabled={p.status !== 'OPEN'}
                      onClick={() => {
                        setSelectedProduct(p);
                        setInvestAmountKes(String(p.min_amount_cents / 100));
                        setAcceptedTerms(false);
                      }}
                      className="w-full rounded-lg bg-slate-900 dark:bg-emerald-600 py-2.5 text-xs font-semibold text-white hover:bg-slate-800 dark:hover:bg-emerald-500 disabled:opacity-40 cursor-pointer"
                    >
                      {p.status === 'OPEN' ? 'Review Terms & Invest' : `Status: ${p.status}`}
                    </button>
                  </div>
                </article>
              ))}
          </div>
        </div>
      )}

      {/* PORTFOLIO TAB */}
      {tab === 'portfolio' && dashboard && (
        <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 overflow-hidden">
          <div className="border-b border-slate-200 dark:border-slate-800 px-5 py-4 flex items-center justify-between">
            <h2 className="font-display text-lg font-bold text-slate-900 dark:text-white">
              My Investments Portfolio (KES)
            </h2>
            <button
              type="button"
              onClick={() => onChangeTab('marketplace')}
              className="rounded-lg bg-emerald-600 px-3.5 py-1.5 text-xs font-semibold text-white hover:bg-emerald-700 cursor-pointer"
            >
              New Investment
            </button>
          </div>
          {dashboard.investments.length === 0 ? (
            <div className="p-10 text-center text-sm text-slate-500 dark:text-slate-400">
              You have no investments yet. Visit the Marketplace to allocate KES funds.
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead className="border-b border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950/50 text-slate-500 dark:text-slate-400">
                  <tr>
                    <th className="px-4 py-3 font-medium">Reference / Product</th>
                    <th className="px-4 py-3 font-medium">Return Type</th>
                    <th className="px-4 py-3 font-medium text-right">Principal (KES)</th>
                    <th className="px-4 py-3 font-medium text-right">Expected Yield</th>
                    <th className="px-4 py-3 font-medium text-right">Realized / Accrued</th>
                    <th className="px-4 py-3 font-medium">Maturity</th>
                    <th className="px-4 py-3 font-medium">Status</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                  {dashboard.investments.map((inv) => (
                    <tr key={inv.id} className="hover:bg-slate-50/70 dark:hover:bg-slate-800/40">
                      <td className="px-4 py-3">
                        <p className="font-semibold text-slate-900 dark:text-white">
                          {inv.product_name}
                        </p>
                        <p className="font-mono text-[11px] text-slate-500">{inv.reference}</p>
                      </td>
                      <td className="px-4 py-3 text-slate-600 dark:text-slate-300">
                        {inv.return_type} · {(inv.expected_return_bps / 100).toFixed(2)}%
                      </td>
                      <td className="px-4 py-3 text-right font-mono font-semibold text-slate-900 dark:text-white tabular-nums">
                        {formatKES(inv.principal_cents)}
                      </td>
                      <td className="px-4 py-3 text-right font-mono text-emerald-700 dark:text-emerald-400 tabular-nums">
                        {formatKES(inv.expected_return_cents)}
                      </td>
                      <td className="px-4 py-3 text-right font-mono tabular-nums">
                        <span className="text-slate-900 dark:text-white">
                          {formatKES(inv.realized_return_cents)}
                        </span>
                        <span className="block text-[11px] text-slate-500">
                          +{formatKES(inv.accrued_return_cents)} accrued
                        </span>
                      </td>
                      <td className="px-4 py-3 font-mono text-slate-600 dark:text-slate-300">
                        {inv.maturity_date}
                      </td>
                      <td className="px-4 py-3">
                        <StatusText status={inv.status} />
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      {/* WALLET, M-PESA, WITHDRAWALS & REFUNDS TAB */}
      {tab === 'wallet' && dashboard && (
        <div className="space-y-6">
          {/* 4 Wallet Balances */}
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
            <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-4">
              <p className="text-xs text-slate-500 dark:text-slate-400">Available Wallet (KES)</p>
              <p className="mt-1 font-mono text-xl font-bold text-emerald-700 dark:text-emerald-400 tabular-nums">
                {formatKES(dashboard.summary.availableBalanceCents)}
              </p>
              {(dashboard.summary.pendingDepositsCents || 0) > 0 && (
                <p className="mt-1 text-[11px] text-amber-700 dark:text-amber-400">
                  +{formatKES(dashboard.summary.pendingDepositsCents || 0)} awaiting approval
                </p>
              )}
            </div>
            <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-4">
              <p className="text-xs text-slate-500 dark:text-slate-400">Pending / Reserved</p>
              <p className="mt-1 font-mono text-xl font-bold text-amber-700 dark:text-amber-400 tabular-nums">
                {formatKES(dashboard.summary.pendingBalanceCents)}
              </p>
            </div>
            <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-4">
              <p className="text-xs text-slate-500 dark:text-slate-400">Invested Capital</p>
              <p className="mt-1 font-mono text-xl font-bold text-slate-900 dark:text-white tabular-nums">
                {formatKES(dashboard.summary.investedBalanceCents)}
              </p>
            </div>
            <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-4">
              <p className="text-xs text-slate-500 dark:text-slate-400">Withdrawable Balance</p>
              <p className="mt-1 font-mono text-xl font-bold text-slate-900 dark:text-white tabular-nums">
                {formatKES(dashboard.summary.withdrawableBalanceCents)}
              </p>
            </div>
          </div>

          <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
            {/* M-Pesa Buy Goods Till Deposit */}
            <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-5">
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-2.5">
                  <Smartphone className="h-5 w-5 text-emerald-600 dark:text-emerald-400" />
                  <h3 className="font-display text-base font-bold text-slate-900 dark:text-white">
                    Deposit via M-Pesa Till {publicConfig.mpesaTillNumber}
                  </h3>
                </div>
                <span className="font-mono text-[11px] font-semibold text-emerald-700 dark:text-emerald-400">
                  {publicConfig.mpesaDarajaConnected
                    ? `DARAJA ${publicConfig.mpesaMode}`
                    : `${publicConfig.mpesaMode} SIMULATOR`}
                </span>
              </div>

              {/* Buy Goods Till Number Callout */}
              <div className="mt-3 flex flex-wrap items-center justify-between gap-3 rounded-lg border border-emerald-200 bg-emerald-50/70 dark:border-emerald-900/60 dark:bg-emerald-950/30 px-3.5 py-2.5">
                <div>
                  <p className="text-[11px] font-medium text-emerald-900 dark:text-emerald-200">
                    Lipa na M-Pesa → Buy Goods and Services → Till Number
                  </p>
                  <p className="font-mono text-lg font-bold tracking-wider text-slate-900 dark:text-white tabular-nums">
                    {publicConfig.mpesaTillNumber}
                  </p>
                </div>
                <button
                  type="button"
                  onClick={handleCopyTill}
                  className="inline-flex items-center gap-1.5 rounded-md border border-emerald-300 bg-white px-2.5 py-1.5 text-xs font-semibold text-emerald-800 hover:bg-emerald-50 dark:border-emerald-800 dark:bg-slate-900 dark:text-emerald-300 cursor-pointer"
                >
                  {tillCopied ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
                  {tillCopied ? 'Copied' : 'Copy Till'}
                </button>
              </div>

              <div className="mt-3 flex gap-1 rounded-lg bg-slate-100 dark:bg-slate-800 p-1 text-xs font-medium">
                <button
                  type="button"
                  onClick={() => setDepMode('stk')}
                  className={`flex-1 rounded-md py-1.5 transition-colors cursor-pointer ${
                    depMode === 'stk'
                      ? 'bg-white dark:bg-slate-900 text-slate-900 dark:text-white shadow-xs'
                      : 'text-slate-600 dark:text-slate-400'
                  }`}
                >
                  STK Push to Till {publicConfig.mpesaTillNumber}
                </button>
                <button
                  type="button"
                  onClick={() => setDepMode('manual')}
                  className={`flex-1 rounded-md py-1.5 transition-colors cursor-pointer ${
                    depMode === 'manual'
                      ? 'bg-white dark:bg-slate-900 text-slate-900 dark:text-white shadow-xs'
                      : 'text-slate-600 dark:text-slate-400'
                  }`}
                >
                  Paid to Till? Submit Code
                </button>
              </div>

              {depMode === 'stk' ? (
                <form onSubmit={handleStkPush} className="mt-4 space-y-3">
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <div>
                      <label className="block text-xs font-medium text-slate-700 dark:text-slate-300">
                        Amount (KSh)
                      </label>
                      <input
                        type="number"
                        min={10}
                        step="1"
                        required
                        value={depAmountKes}
                        onChange={(e) => setDepAmountKes(e.target.value)}
                        className="mt-1 w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2 font-mono text-sm"
                      />
                    </div>
                    <div>
                      <label className="block text-xs font-medium text-slate-700 dark:text-slate-300">
                        Safaricom M-Pesa Number
                      </label>
                      <input
                        type="tel"
                        required
                        value={depPhone}
                        onChange={(e) => setDepPhone(e.target.value)}
                        className="mt-1 w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2 font-mono text-sm"
                      />
                    </div>
                  </div>
                  <p className="text-[11px] text-slate-500 dark:text-slate-400">
                    Sends an automatic Buy Goods prompt to Till{' '}
                    <span className="font-mono font-semibold">{publicConfig.mpesaTillNumber}</span>.
                    We never request or store your M-Pesa PIN.
                  </p>
                  <button
                    type="submit"
                    disabled={depLoading}
                    className="w-full rounded-lg bg-emerald-600 py-2.5 text-xs font-semibold text-white hover:bg-emerald-700 disabled:opacity-50 cursor-pointer"
                  >
                    {depLoading
                      ? 'Initiating STK Push...'
                      : `Send M-Pesa Prompt to Till ${publicConfig.mpesaTillNumber}`}
                  </button>
                </form>
              ) : (
                <form onSubmit={handleManualTillSubmit} className="mt-4 space-y-3">
                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                    <div>
                      <label className="block text-xs font-medium text-slate-700 dark:text-slate-300">
                        Amount Sent (KSh)
                      </label>
                      <input
                        type="number"
                        min={10}
                        step="1"
                        required
                        value={depAmountKes}
                        onChange={(e) => setDepAmountKes(e.target.value)}
                        className="mt-1 w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2 font-mono text-sm"
                      />
                    </div>
                    <div>
                      <label className="block text-xs font-medium text-slate-700 dark:text-slate-300">
                        Sender M-Pesa No.
                      </label>
                      <input
                        type="tel"
                        required
                        value={depPhone}
                        onChange={(e) => setDepPhone(e.target.value)}
                        className="mt-1 w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2 font-mono text-sm"
                      />
                    </div>
                    <div>
                      <label className="block text-xs font-medium text-slate-700 dark:text-slate-300">
                        M-Pesa Code
                      </label>
                      <input
                        type="text"
                        required
                        minLength={8}
                        maxLength={14}
                        placeholder="e.g. UBK7XYZ123"
                        value={manualMpesaCode}
                        onChange={(e) => setManualMpesaCode(e.target.value.toUpperCase())}
                        className="mt-1 w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2 font-mono text-sm uppercase"
                      />
                    </div>
                  </div>
                  <p className="text-[11px] text-slate-500 dark:text-slate-400">
                    Pay via Lipa na M-Pesa → Buy Goods → Till{' '}
                    <span className="font-mono font-semibold">{publicConfig.mpesaTillNumber}</span>,
                    then enter your SMS confirmation code for verification.
                  </p>
                  <button
                    type="submit"
                    disabled={depLoading}
                    className="w-full rounded-lg bg-slate-900 dark:bg-emerald-600 py-2.5 text-xs font-semibold text-white hover:bg-slate-800 dark:hover:bg-emerald-500 disabled:opacity-50 cursor-pointer"
                  >
                    {depLoading
                      ? 'Submitting...'
                      : `Submit Till ${publicConfig.mpesaTillNumber} Confirmation Code`}
                  </button>
                </form>
              )}

              {/* Deposit History & Sandbox Callback Controls */}
              <div className="mt-5 border-t border-slate-100 dark:border-slate-800 pt-4">
                <h4 className="text-xs font-semibold text-slate-700 dark:text-slate-300">
                  Recent M-Pesa Deposits
                </h4>
                <div className="mt-2 space-y-2.5 max-h-60 overflow-y-auto">
                  {deposits.length === 0 ? (
                    <p className="text-xs text-slate-500">No deposits initiated yet.</p>
                  ) : (
                    deposits.map((d) => (
                      <div
                        key={d.id}
                        className="rounded-lg border border-slate-200 dark:border-slate-800 p-3 text-xs"
                      >
                        <div className="flex items-center justify-between">
                          <span className="font-mono font-semibold text-slate-900 dark:text-white tabular-nums">
                            {formatKES(d.amount_cents)} · {d.reference}
                          </span>
                          <StatusText status={d.status} />
                        </div>
                        <p className="mt-1 text-[11px] text-slate-500 font-mono">
                          {d.phone_number} → Till {d.till_number || publicConfig.mpesaTillNumber}
                          {d.mpesa_receipt_number ? ` · Code: ${d.mpesa_receipt_number}` : ''}
                          {d.failure_reason ? ` · ${d.failure_reason}` : ''}
                        </p>
                        <p
                          className={`mt-1 text-[11px] ${
                            d.status === 'COMPLETED'
                              ? 'text-emerald-700 dark:text-emerald-400'
                              : d.status === 'FAILED'
                              ? 'text-red-600 dark:text-red-400'
                              : 'text-amber-700 dark:text-amber-400'
                          }`}
                        >
                          {d.status === 'COMPLETED'
                            ? `Approved — ${formatKES(d.amount_cents)} credited to your available wallet.`
                            : d.status === 'FAILED'
                            ? `Denied / Failed — ${formatKES(d.amount_cents)} was not credited to your wallet.`
                            : d.status === 'REFUNDED'
                            ? 'Refunded from wallet.'
                            : 'Pending verification — credits to your available wallet once approved.'}
                        </p>
                        {d.status === 'PENDING' &&
                          !d.checkout_request_id.startsWith('TILL_MANUAL_') &&
                          (publicConfig.mpesaDarajaConnected ? (
                            <div className="mt-2.5 flex flex-wrap gap-1.5">
                              <button
                                type="button"
                                onClick={() => handleQueryDarajaStatus(d.id)}
                                className="rounded bg-emerald-600 px-2.5 py-1 text-[11px] font-semibold text-white hover:bg-emerald-700 cursor-pointer"
                              >
                                Check M-Pesa Status
                              </button>
                            </div>
                          ) : (
                            publicConfig.mpesaMode === 'SANDBOX' && (
                              <div className="mt-2.5 flex flex-wrap gap-1.5">
                                <button
                                  type="button"
                                  onClick={() => handleSandboxDepositOutcome(d.id, 'SUCCESS')}
                                  className="rounded bg-emerald-600 px-2.5 py-1 text-[11px] font-semibold text-white hover:bg-emerald-700 cursor-pointer"
                                >
                                  Simulate PIN Confirm
                                </button>
                                <button
                                  type="button"
                                  onClick={() => handleSandboxDepositOutcome(d.id, 'CANCELLED')}
                                  className="rounded border border-slate-300 dark:border-slate-700 px-2 py-1 text-[11px] text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
                                >
                                  Cancel (1032)
                                </button>
                                <button
                                  type="button"
                                  onClick={() =>
                                    handleSandboxDepositOutcome(d.id, 'INSUFFICIENT_FUNDS')
                                  }
                                  className="rounded border border-slate-300 dark:border-slate-700 px-2 py-1 text-[11px] text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
                                >
                                  Insufficient Funds
                                </button>
                              </div>
                            )
                          ))}
                      </div>
                    ))
                  )}
                </div>
              </div>
            </div>

            {/* Withdrawal Request (10% Fee + 24h Processing + 12h M-Pesa Delivery) */}
            <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-5">
              <div className="flex items-center gap-2.5">
                <Wallet className="h-5 w-5 text-slate-900 dark:text-amber-400" />
                <h3 className="font-display text-base font-bold text-slate-900 dark:text-white">
                  Request M-Pesa Withdrawal
                </h3>
              </div>
              <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
                Mandatory {publicConfig.withdrawalFeePercent}% withdrawal fee ·{' '}
                {publicConfig.withdrawalProcessingHours}h processing +{' '}
                {publicConfig.withdrawalDeliveryHours}h M-Pesa delivery ({publicConfig.totalWithdrawalTimelineHours}h max).
              </p>

              <div className="mt-4 space-y-3">
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div>
                    <label className="block text-xs font-medium text-slate-700 dark:text-slate-300">
                      Requested Amount (KSh)
                    </label>
                    <input
                      type="number"
                      min={100}
                      step="1"
                      value={wdlAmountKes}
                      onChange={(e) => setWdlAmountKes(e.target.value)}
                      className="mt-1 w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2 font-mono text-sm"
                    />
                  </div>
                  <div>
                    <label className="block text-xs font-medium text-slate-700 dark:text-slate-300">
                      Registered M-Pesa Number
                    </label>
                    <input
                      type="tel"
                      value={wdlPhone}
                      onChange={(e) => setWdlPhone(e.target.value)}
                      className="mt-1 w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2 font-mono text-sm"
                    />
                  </div>
                </div>

                {withdrawalQuote && (
                  <div className="rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950 p-3.5 text-xs space-y-1.5">
                    <div className="flex justify-between">
                      <span className="text-slate-600 dark:text-slate-400">Requested Withdrawal</span>
                      <span className="font-mono font-semibold tabular-nums">
                        {formatKES(withdrawalQuote.requestedCents)}
                      </span>
                    </div>
                    <div className="flex justify-between">
                      <span className="text-slate-600 dark:text-slate-400">
                        Withdrawal Fee ({withdrawalQuote.feePercent}%)
                      </span>
                      <span className="font-mono font-semibold text-amber-700 dark:text-amber-400 tabular-nums">
                        -{formatKES(withdrawalQuote.feeCents)}
                      </span>
                    </div>
                    <div className="flex justify-between border-t border-slate-200 dark:border-slate-800 pt-1.5 text-sm">
                      <span className="font-semibold text-slate-900 dark:text-white">
                        Net Amount Payable
                      </span>
                      <span className="font-mono font-bold text-emerald-700 dark:text-emerald-400 tabular-nums">
                        {formatKES(withdrawalQuote.netCents)}
                      </span>
                    </div>
                    <p className="pt-1 text-[11px] text-slate-500 dark:text-slate-400">
                      Timeline: Up to {publicConfig.withdrawalProcessingHours}h processing +{' '}
                      {publicConfig.withdrawalDeliveryHours}h M-Pesa delivery after approval.
                    </p>
                  </div>
                )}

                <button
                  type="button"
                  disabled={
                    user.status !== ACCOUNT_STATUSES.VERIFIED ||
                    !withdrawalQuote ||
                    withdrawalQuote.requestedCents > dashboard.summary.availableBalanceCents
                  }
                  onClick={() => setWdlConfirmOpen(true)}
                  className="w-full rounded-lg bg-slate-900 dark:bg-emerald-600 py-2.5 text-xs font-semibold text-white hover:bg-slate-800 dark:hover:bg-emerald-500 disabled:opacity-40 cursor-pointer"
                >
                  {user.status !== ACCOUNT_STATUSES.VERIFIED
                    ? 'Verify KYC to Unlock Withdrawals'
                    : 'Review & Submit Withdrawal'}
                </button>
              </div>
            </div>
          </div>

          {/* Withdrawal Progress Tracker */}
          <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-5">
            <h3 className="font-display text-base font-bold text-slate-900 dark:text-white">
              Withdrawal Progress Tracker
            </h3>
            <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
              Independent Stage 1 (24h review) and Stage 2 (12h M-Pesa delivery) tracking
            </p>

            {withdrawals.length === 0 ? (
              <p className="py-6 text-center text-xs text-slate-500">
                No withdrawal requests submitted yet.
              </p>
            ) : (
              <div className="mt-4 space-y-4">
                {withdrawals.map((w) => {
                  const stageIdx = WITHDRAWAL_STAGE_STEPS.indexOf(
                    w.status as (typeof WITHDRAWAL_STAGE_STEPS)[number]
                  );
                  const isTerminalError = w.status === 'FAILED' || w.status === 'REJECTED';
                  return (
                    <div
                      key={w.id}
                      className="rounded-lg border border-slate-200 dark:border-slate-800 p-4 text-xs"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div>
                          <span className="font-mono font-bold text-sm text-slate-900 dark:text-white">
                            {w.reference}
                          </span>
                          <span className="ml-2 text-slate-500">
                            Requested {new Date(w.created_at).toLocaleString('en-KE')} · To{' '}
                            {w.mpesa_number}
                          </span>
                        </div>
                        <StatusText status={w.status} />
                      </div>

                      <div className="mt-3 grid grid-cols-2 sm:grid-cols-4 gap-3 rounded-md bg-slate-50 dark:bg-slate-950 p-3 font-mono tabular-nums">
                        <div>
                          <span className="block font-sans text-[11px] text-slate-500">
                            Requested
                          </span>
                          <span className="font-semibold text-slate-900 dark:text-white">
                            {formatKES(w.requested_cents)}
                          </span>
                        </div>
                        <div>
                          <span className="block font-sans text-[11px] text-slate-500">
                            Fee ({w.fee_bps_applied / 100}%)
                          </span>
                          <span className="font-semibold text-amber-700 dark:text-amber-400">
                            {formatKES(w.fee_cents)}
                          </span>
                        </div>
                        <div>
                          <span className="block font-sans text-[11px] text-slate-500">
                            Net Payable
                          </span>
                          <span className="font-bold text-emerald-700 dark:text-emerald-400">
                            {formatKES(w.net_cents)}
                          </span>
                        </div>
                        <div>
                          <span className="block font-sans text-[11px] text-slate-500">
                            {w.approved_at ? 'Stage 2 Delivery Deadline' : 'Stage 1 Review Deadline'}
                          </span>
                          <span className="text-slate-800 dark:text-slate-200">
                            {new Date(
                              w.approved_at && w.delivery_deadline_at
                                ? w.delivery_deadline_at
                                : w.processing_deadline_at
                            ).toLocaleString('en-KE')}
                          </span>
                        </div>
                      </div>

                      {!isTerminalError ? (
                        <div className="mt-3 grid grid-cols-3 sm:grid-cols-6 gap-1.5">
                          {WITHDRAWAL_STAGE_STEPS.map((step, i) => {
                            const done = stageIdx >= i;
                            return (
                              <div
                                key={step}
                                className={`rounded px-2 py-1.5 text-center text-[10px] font-medium ${
                                  done
                                    ? 'bg-emerald-600 text-white'
                                    : 'bg-slate-100 dark:bg-slate-800 text-slate-500 dark:text-slate-400'
                                }`}
                              >
                                {formatStatusLabel(step)}
                              </div>
                            );
                          })}
                        </div>
                      ) : (
                        <p className="mt-2 text-red-600 dark:text-red-400">
                          {w.rejection_reason || 'Funds were released back to your available wallet.'}
                        </p>
                      )}

                      {w.mpesa_transaction_ref && (
                        <p className="mt-2 font-mono text-[11px] text-emerald-700 dark:text-emerald-400">
                          M-Pesa Payout Reference: {w.mpesa_transaction_ref} · Completed{' '}
                          {w.completed_at ? new Date(w.completed_at).toLocaleString('en-KE') : ''}
                        </p>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </div>

          {/* Refund System (10% Processing Fee) */}
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
            <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-5">
              <div className="flex items-center gap-2.5">
                <CreditCard className="h-5 w-5 text-slate-900 dark:text-slate-200" />
                <h3 className="font-display text-base font-bold text-slate-900 dark:text-white">
                  Request Deposit Refund ({publicConfig.refundFeePercent}% Fee)
                </h3>
              </div>
              <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
                Eligible completed deposits can be refunded to the original M-Pesa method subject to
                a {publicConfig.refundFeePercent}% refund processing fee.
              </p>

              <div className="mt-4 space-y-3">
                <div>
                  <label className="block text-xs font-medium text-slate-700 dark:text-slate-300">
                    Select Completed Deposit
                  </label>
                  <select
                    value={rfdDepositId}
                    onChange={(e) => setRfdDepositId(e.target.value)}
                    className="mt-1 w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2 text-xs"
                  >
                    <option value="">-- Choose eligible deposit --</option>
                    {eligibleRefundDeposits.map((d) => (
                      <option key={d.id} value={d.id}>
                        {d.reference} · {formatKES(d.amount_cents)} ({d.mpesa_receipt_number || d.phone_number})
                      </option>
                    ))}
                  </select>
                </div>

                <div>
                  <label className="block text-xs font-medium text-slate-700 dark:text-slate-300">
                    Refund Reason
                  </label>
                  <input
                    type="text"
                    value={rfdReason}
                    onChange={(e) => setRfdReason(e.target.value)}
                    placeholder="e.g. Accidental duplicate deposit"
                    className="mt-1 w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2 text-xs"
                  />
                </div>

                {refundQuote && (
                  <div className="rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950 p-3.5 text-xs space-y-1">
                    <div className="flex justify-between">
                      <span className="text-slate-500">Original Deposit Amount</span>
                      <span className="font-mono font-semibold tabular-nums">
                        {formatKES(refundQuote.requestedCents)}
                      </span>
                    </div>
                    <div className="flex justify-between">
                      <span className="text-slate-500">
                        Refund Processing Fee ({refundQuote.feePercent}%)
                      </span>
                      <span className="font-mono font-semibold text-amber-700 dark:text-amber-400 tabular-nums">
                        -{formatKES(refundQuote.feeCents)}
                      </span>
                    </div>
                    <div className="flex justify-between border-t border-slate-200 dark:border-slate-800 pt-1 text-sm">
                      <span className="font-semibold">Net Refund Payable</span>
                      <span className="font-mono font-bold text-emerald-700 dark:text-emerald-400 tabular-nums">
                        {formatKES(refundQuote.netCents)}
                      </span>
                    </div>
                  </div>
                )}

                <button
                  type="button"
                  disabled={!rfdDepositId || rfdReason.trim().length < 5}
                  onClick={() => setRfdConfirmOpen(true)}
                  className="w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 py-2 text-xs font-semibold text-slate-900 dark:text-white hover:bg-slate-50 disabled:opacity-40 cursor-pointer"
                >
                  Review Fee & Request Refund
                </button>
              </div>
            </div>

            <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-5">
              <h3 className="font-display text-base font-bold text-slate-900 dark:text-white">
                Refund Requests & Receipts
              </h3>
              <div className="mt-3 space-y-2.5 max-h-72 overflow-y-auto">
                {refunds.length === 0 ? (
                  <p className="py-6 text-center text-xs text-slate-500">No refund requests yet.</p>
                ) : (
                  refunds.map((r) => (
                    <div
                      key={r.id}
                      className="rounded-lg border border-slate-200 dark:border-slate-800 p-3 text-xs"
                    >
                      <div className="flex items-center justify-between">
                        <span className="font-mono font-semibold">{r.reference}</span>
                        <StatusText status={r.status} />
                      </div>
                      <p className="mt-1 font-mono text-[11px] text-slate-600 dark:text-slate-300 tabular-nums">
                        Original: {formatKES(r.original_amount_cents)} · Fee ({r.fee_bps_applied / 100}%):{' '}
                        {formatKES(r.fee_cents)} · Net: {formatKES(r.net_refund_cents)}
                      </p>
                      {(r.status === 'REJECTED' || r.status === 'FAILED') && (
                        <p className="mt-1 text-[11px] text-red-600 dark:text-red-400">
                          {r.review_notes || 'Refund denied'} — {formatKES(r.original_amount_cents)} restored to your available wallet.
                        </p>
                      )}
                      <div className="mt-2 flex items-center justify-between">
                        <span className="text-[11px] text-slate-500 truncate pr-2">{r.reason}</span>
                        <button
                          type="button"
                          onClick={() =>
                            setReceiptData({
                              title: 'Refund Receipt (KES)',
                              reference: r.reference,
                              date: r.completed_at || r.created_at,
                              rows: [
                                ['Deposit Reference', r.deposit_reference || r.deposit_id],
                                ['Status', formatStatusLabel(r.status)],
                                ['Original Deposit Amount', formatKES(r.original_amount_cents)],
                                [`Refund Processing Fee (${r.fee_bps_applied / 100}%)`, formatKES(r.fee_cents)],
                                ['Net Refund Payable', formatKES(r.net_refund_cents)],
                                ['M-Pesa Receipt', r.mpesa_receipt || 'Pending Settlement'],
                              ],
                            })
                          }
                          className="inline-flex items-center gap-1 text-[11px] font-semibold text-emerald-700 dark:text-emerald-400 hover:underline cursor-pointer shrink-0"
                        >
                          <Receipt className="h-3.5 w-3.5" />
                          Receipt
                        </button>
                      </div>
                    </div>
                  ))
                )}
              </div>
            </div>
          </div>

          {/* Double-Entry Transaction Ledger */}
          <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 overflow-hidden">
            <div className="border-b border-slate-200 dark:border-slate-800 px-5 py-4">
              <h3 className="font-display text-base font-bold text-slate-900 dark:text-white">
                Double-Entry Financial Ledger (KES)
              </h3>
              <p className="text-xs text-slate-500 dark:text-slate-400">
                Immutable debit/credit audit trail for every wallet movement
              </p>
            </div>
            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead className="border-b border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950/50 text-slate-500">
                  <tr>
                    <th className="px-4 py-3 font-medium">Reference</th>
                    <th className="px-4 py-3 font-medium">Type & Description</th>
                    <th className="px-4 py-3 font-medium">Double-Entry Accounts (Dr / Cr)</th>
                    <th className="px-4 py-3 font-medium text-right">Amount (KES)</th>
                    <th className="px-4 py-3 font-medium text-right">Receipt</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                  {transactions.map((t) => (
                    <tr key={t.id}>
                      <td className="px-4 py-3 font-mono text-[11px] text-slate-600 dark:text-slate-400">
                        <span className="block font-semibold text-slate-900 dark:text-white">
                          {t.reference}
                        </span>
                        {new Date(t.created_at).toLocaleString('en-KE')}
                      </td>
                      <td className="px-4 py-3">
                        <p className="font-medium text-slate-900 dark:text-white">{t.type}</p>
                        <p className="text-slate-500 dark:text-slate-400">{t.description}</p>
                      </td>
                      <td className="px-4 py-3 font-mono text-[11px] text-slate-600 dark:text-slate-300">
                        {t.ledgerEntries?.map((le) => (
                          <div key={le.id}>
                            Dr {le.debit_account.split(':')[0]} → Cr {le.credit_account.split(':')[0]} (
                            {formatKES(le.amount_cents)})
                          </div>
                        ))}
                      </td>
                      <td className="px-4 py-3 text-right font-mono font-semibold text-slate-900 dark:text-white tabular-nums">
                        {formatKES(t.amount_cents)}
                      </td>
                      <td className="px-4 py-3 text-right">
                        <button
                          type="button"
                          onClick={() =>
                            setReceiptData({
                              title: 'Transaction Receipt (KES)',
                              reference: t.reference,
                              date: t.created_at,
                              rows: [
                                ['Transaction Type', t.type],
                                ['Status', t.status],
                                ['Description', t.description],
                                ['Gross Amount', formatKES(t.amount_cents)],
                                ['Fee', formatKES(t.fee_cents)],
                                ['Net Amount', formatKES(t.net_cents)],
                              ],
                            })
                          }
                          className="text-emerald-700 dark:text-emerald-400 hover:underline font-medium cursor-pointer"
                        >
                          View
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}

      {/* ACCOUNT, KYC & SECURITY TAB */}
      {tab === 'security' && (
        <div className="space-y-6">
          {/* Email & Phone Verification */}
          <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
            <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-5">
              <div className="flex items-center justify-between">
                <h3 className="font-display text-base font-bold text-slate-900 dark:text-white">
                  Email Verification
                </h3>
                {user.emailVerified ? (
                  <span className="inline-flex items-center gap-1 text-xs font-semibold text-emerald-700 dark:text-emerald-400">
                    <CheckCircle2 className="h-4 w-4" /> Verified
                  </span>
                ) : (
                  <span className="text-xs font-medium text-amber-700 dark:text-amber-400">
                    Pending
                  </span>
                )}
              </div>
              <p className="mt-1 text-xs text-slate-500">{user.email}</p>
              {!user.emailVerified && (
                <div className="mt-3 space-y-2">
                  {otpHints.emailOtp && (
                    <p className="text-[11px] font-mono text-emerald-700 dark:text-emerald-400">
                      Sandbox Email Code: {otpHints.emailOtp}
                    </p>
                  )}
                  <div className="flex gap-2">
                    <input
                      type="text"
                      maxLength={6}
                      value={emailOtpInput}
                      onChange={(e) => setEmailOtpInput(e.target.value)}
                      placeholder="6-digit code"
                      className="flex-1 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-1.5 font-mono text-xs"
                    />
                    <button
                      type="button"
                      onClick={() => handleVerifyOtp('EMAIL_VERIFY', emailOtpInput)}
                      className="rounded-lg bg-slate-900 dark:bg-emerald-600 px-3 py-1.5 text-xs font-semibold text-white cursor-pointer"
                    >
                      Verify
                    </button>
                    <button
                      type="button"
                      onClick={() => handleResendOtp('EMAIL_VERIFY')}
                      className="rounded-lg border border-slate-300 dark:border-slate-700 px-3 py-1.5 text-xs cursor-pointer"
                    >
                      Send Code
                    </button>
                  </div>
                </div>
              )}
            </div>

            <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-5">
              <div className="flex items-center justify-between">
                <h3 className="font-display text-base font-bold text-slate-900 dark:text-white">
                  Phone Verification
                </h3>
                {user.phoneVerified ? (
                  <span className="inline-flex items-center gap-1 text-xs font-semibold text-emerald-700 dark:text-emerald-400">
                    <CheckCircle2 className="h-4 w-4" /> Verified
                  </span>
                ) : (
                  <span className="text-xs font-medium text-amber-700 dark:text-amber-400">
                    Pending
                  </span>
                )}
              </div>
              <p className="mt-1 text-xs font-mono text-slate-500">{user.phone}</p>
              {!user.phoneVerified && (
                <div className="mt-3 space-y-2">
                  {otpHints.phoneOtp && (
                    <p className="text-[11px] font-mono text-emerald-700 dark:text-emerald-400">
                      Sandbox SMS Code: {otpHints.phoneOtp}
                    </p>
                  )}
                  <div className="flex gap-2">
                    <input
                      type="text"
                      maxLength={6}
                      value={phoneOtpInput}
                      onChange={(e) => setPhoneOtpInput(e.target.value)}
                      placeholder="6-digit SMS code"
                      className="flex-1 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-1.5 font-mono text-xs"
                    />
                    <button
                      type="button"
                      onClick={() => handleVerifyOtp('PHONE_VERIFY', phoneOtpInput)}
                      className="rounded-lg bg-slate-900 dark:bg-emerald-600 px-3 py-1.5 text-xs font-semibold text-white cursor-pointer"
                    >
                      Verify
                    </button>
                    <button
                      type="button"
                      onClick={() => handleResendOtp('PHONE_VERIFY')}
                      className="rounded-lg border border-slate-300 dark:border-slate-700 px-3 py-1.5 text-xs cursor-pointer"
                    >
                      Send SMS
                    </button>
                  </div>
                </div>
              )}
            </div>
          </div>

          {/* Profile & KYC Submission */}
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
            <form
              onSubmit={handleSaveProfile}
              className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-5 space-y-3"
            >
              <h3 className="font-display text-base font-bold text-slate-900 dark:text-white">
                Investor Profile
              </h3>
              <div className="grid grid-cols-2 gap-3 text-xs">
                <div>
                  <label className="block font-medium text-slate-600 dark:text-slate-400">
                    Full Name
                  </label>
                  <input
                    type="text"
                    required
                    value={profileFullName}
                    onChange={(e) => setProfileFullName(e.target.value)}
                    className="mt-1 w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2"
                  />
                </div>
                <div>
                  <label className="block font-medium text-slate-600 dark:text-slate-400">
                    M-Pesa Number
                  </label>
                  <input
                    type="tel"
                    required
                    value={profileMpesa}
                    onChange={(e) => setProfileMpesa(e.target.value)}
                    className="mt-1 w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2 font-mono"
                  />
                </div>
                <div>
                  <label className="block font-medium text-slate-600 dark:text-slate-400">
                    County
                  </label>
                  <input
                    type="text"
                    value={profileCounty}
                    onChange={(e) => setProfileCounty(e.target.value)}
                    className="mt-1 w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2"
                  />
                </div>
                <div>
                  <label className="block font-medium text-slate-600 dark:text-slate-400">
                    Occupation
                  </label>
                  <input
                    type="text"
                    value={profileOcc}
                    onChange={(e) => setProfileOcc(e.target.value)}
                    className="mt-1 w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2"
                  />
                </div>
              </div>
              <div className="text-xs">
                <label className="block font-medium text-slate-600 dark:text-slate-400">
                  Source of Funds (AML Declaration)
                </label>
                <input
                  type="text"
                  value={profileSource}
                  onChange={(e) => setProfileSource(e.target.value)}
                  placeholder="e.g. Employment Salary / Business Income"
                  className="mt-1 w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2"
                />
              </div>
              <button
                type="submit"
                className="rounded-lg bg-slate-900 dark:bg-emerald-600 px-4 py-2 text-xs font-semibold text-white cursor-pointer"
              >
                Save Profile
              </button>
            </form>

            <form
              onSubmit={handleSubmitKyc}
              className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-5 space-y-3"
            >
              <div className="flex items-center justify-between">
                <h3 className="font-display text-base font-bold text-slate-900 dark:text-white">
                  Identity Verification (KYC / AML)
                </h3>
                <StatusText status={user.status} />
              </div>
              <p className="text-xs text-slate-500 dark:text-slate-400">
                Sensitive IDs and KRA PINs are encrypted at rest with AES-256-GCM.
              </p>

              <div className="grid grid-cols-2 gap-3 text-xs">
                <div>
                  <label className="block font-medium text-slate-600 dark:text-slate-400">
                    Document Type
                  </label>
                  <select
                    value={kycDocType}
                    onChange={(e) => setKycDocType(e.target.value as 'NATIONAL_ID' | 'PASSPORT')}
                    className="mt-1 w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2"
                  >
                    <option value="NATIONAL_ID">Kenyan National ID</option>
                    <option value="PASSPORT">Passport</option>
                  </select>
                </div>
                <div>
                  <label className="block font-medium text-slate-600 dark:text-slate-400">
                    ID / Passport Number
                  </label>
                  <input
                    type="text"
                    required
                    value={kycDocNumber}
                    onChange={(e) => setKycDocNumber(e.target.value)}
                    placeholder="e.g. 28901234"
                    className="mt-1 w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2 font-mono"
                  />
                </div>
                <div>
                  <label className="block font-medium text-slate-600 dark:text-slate-400">
                    KRA PIN
                  </label>
                  <input
                    type="text"
                    required
                    value={kycKraPin}
                    onChange={(e) => setKycKraPin(e.target.value)}
                    placeholder="A001234567Z"
                    className="mt-1 w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2 font-mono"
                  />
                </div>
                <div>
                  <label className="block font-medium text-slate-600 dark:text-slate-400">
                    Document Reference / Scan ID
                  </label>
                  <input
                    type="text"
                    required
                    value={kycDocRef}
                    onChange={(e) => setKycDocRef(e.target.value)}
                    placeholder="KYC-ID-FRONT-BACK"
                    className="mt-1 w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2"
                  />
                </div>
              </div>
              <button
                type="submit"
                className="rounded-lg bg-emerald-600 px-4 py-2 text-xs font-semibold text-white hover:bg-emerald-700 cursor-pointer"
              >
                Submit KYC for Compliance Review
              </button>

              {security?.kycSubmissions && security.kycSubmissions.length > 0 && (
                <div className="pt-2 text-xs text-slate-600 dark:text-slate-400">
                  Latest submission: {security.kycSubmissions[0].document_type} (
                  {security.kycSubmissions[0].document_number_masked}) —{' '}
                  <StatusText status={security.kycSubmissions[0].status} />
                </div>
              )}
            </form>
          </div>

          {/* 2FA, Active Devices, Login History, Notifications */}
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
            <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-5 space-y-3">
              <div className="flex items-center justify-between">
                <div className="flex items-center gap-2">
                  <KeyRound className="h-4 w-4 text-emerald-600" />
                  <h3 className="font-display text-base font-bold text-slate-900 dark:text-white">
                    Two-Factor Authentication (TOTP)
                  </h3>
                </div>
                <span className="text-xs font-semibold">
                  {user.twoFactorEnabled ? 'Enabled' : 'Disabled'}
                </span>
              </div>

              {!user.twoFactorEnabled && !totpSetup && (
                <button
                  type="button"
                  onClick={async () => {
                    const res = await apiFetch<{ secret: string; otpauthUrl: string }>(
                      '/api/auth/2fa/setup',
                      { method: 'POST' }
                    );
                    setTotpSetup(res);
                  }}
                  className="rounded-lg bg-slate-900 dark:bg-emerald-600 px-4 py-2 text-xs font-semibold text-white cursor-pointer"
                >
                  Configure Authenticator App
                </button>
              )}

              {totpSetup && !user.twoFactorEnabled && (
                <div className="space-y-2 text-xs">
                  <p className="text-slate-600 dark:text-slate-300">
                    Add this secret key in Google Authenticator / Authy:
                  </p>
                  <p className="rounded bg-slate-100 dark:bg-slate-950 p-2 font-mono text-xs select-all">
                    {totpSetup.secret}
                  </p>
                  <div className="flex gap-2">
                    <input
                      type="text"
                      maxLength={6}
                      value={totpVerifyCode}
                      onChange={(e) => setTotpVerifyCode(e.target.value)}
                      placeholder="Enter 6-digit code"
                      className="flex-1 rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-1.5 font-mono"
                    />
                    <button
                      type="button"
                      onClick={async () => {
                        try {
                          await apiFetch('/api/auth/2fa/enable', {
                            method: 'POST',
                            body: JSON.stringify({ code: totpVerifyCode }),
                          });
                          setTotpSetup(null);
                          setTotpVerifyCode('');
                          setBannerMsg('2FA enabled on your account.');
                          await onUserUpdated();
                        } catch (err) {
                          setBannerErr(err instanceof Error ? err.message : '2FA enable failed');
                        }
                      }}
                      className="rounded-lg bg-emerald-600 px-4 py-1.5 font-semibold text-white cursor-pointer"
                    >
                      Enable 2FA
                    </button>
                  </div>
                </div>
              )}

              <div className="border-t border-slate-100 dark:border-slate-800 pt-3">
                <h4 className="text-xs font-semibold text-slate-700 dark:text-slate-300">
                  Active Devices & Sessions
                </h4>
                <div className="mt-2 space-y-2 text-xs">
                  {security?.devices.map((d) => (
                    <div key={d.id} className="flex items-center justify-between">
                      <div>
                        <p className="font-medium text-slate-900 dark:text-white">
                          {d.device_name}{' '}
                          {d.id === security.currentSessionId ? '(Current)' : ''}
                        </p>
                        <p className="text-[11px] text-slate-500 font-mono">
                          {d.ip_address} · Active {new Date(d.last_active_at).toLocaleString('en-KE')}
                        </p>
                      </div>
                      {d.id !== security.currentSessionId && (
                        <button
                          type="button"
                          onClick={async () => {
                            await apiFetch(`/api/auth/devices/${d.id}`, { method: 'DELETE' });
                            await onUserUpdated();
                          }}
                          className="text-red-600 hover:underline font-medium cursor-pointer"
                        >
                          Revoke
                        </button>
                      )}
                    </div>
                  ))}
                </div>
              </div>
            </div>

            {/* Notifications & Login History */}
            <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-5 space-y-4">
              <div className="flex items-center justify-between">
                <h3 className="font-display text-base font-bold text-slate-900 dark:text-white">
                  Notifications & Login History
                </h3>
                <button
                  type="button"
                  onClick={async () => {
                    await apiFetch('/api/investor/notifications/read-all', { method: 'POST' });
                    await onRefresh();
                  }}
                  className="text-xs font-medium text-emerald-700 dark:text-emerald-400 hover:underline cursor-pointer"
                >
                  Mark All Read
                </button>
              </div>
              <div className="space-y-2 max-h-44 overflow-y-auto text-xs">
                {notifications.map((n) => (
                  <div
                    key={n.id}
                    className={`rounded-lg border p-2.5 ${
                      n.is_read === 0
                        ? 'border-emerald-200 bg-emerald-50/50 dark:border-emerald-900/50 dark:bg-emerald-950/20'
                        : 'border-slate-200 dark:border-slate-800'
                    }`}
                  >
                    <p className="font-semibold text-slate-900 dark:text-white">{n.title}</p>
                    <p className="mt-0.5 text-slate-600 dark:text-slate-300">{n.message}</p>
                  </div>
                ))}
              </div>
              <div className="border-t border-slate-100 dark:border-slate-800 pt-3">
                <h4 className="text-xs font-semibold text-slate-700 dark:text-slate-300">
                  Recent Sign-Ins
                </h4>
                <div className="mt-2 space-y-1.5 max-h-32 overflow-y-auto text-[11px] font-mono">
                  {security?.loginHistory.map((lh) => (
                    <div key={lh.id} className="flex justify-between text-slate-600 dark:text-slate-400">
                      <span>
                        {lh.success ? 'Success' : `Failed (${lh.failure_reason})`} · {lh.ip_address}
                      </span>
                      <span>{new Date(lh.created_at).toLocaleString('en-KE')}</span>
                    </div>
                  ))}
                </div>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* PRODUCT DETAIL & INVESTMENT CHECKOUT MODAL */}
      {selectedProduct && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/60 p-4 backdrop-blur-xs">
          <div className="max-h-[90vh] w-full max-w-2xl overflow-y-auto rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-6">
            <div className="flex items-start justify-between gap-4 border-b border-slate-200 dark:border-slate-800 pb-4">
              <div>
                <p className="text-xs text-slate-500">
                  {selectedProduct.category} ·{' '}
                  {selectedProduct.return_type === 'GUARANTEED'
                    ? 'Guaranteed Coupon'
                    : 'Projected Yield'}{' '}
                  · {selectedProduct.risk_level} Risk
                </p>
                <h3 className="mt-1 font-display text-xl font-bold text-slate-900 dark:text-white">
                  {selectedProduct.name}
                </h3>
              </div>
              <button
                type="button"
                onClick={() => setSelectedProduct(null)}
                className="rounded p-1 text-slate-500 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
              >
                <X className="h-5 w-5" />
              </button>
            </div>

            <form onSubmit={handleInvest} className="mt-4 space-y-4 text-xs">
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 rounded-lg bg-slate-50 dark:bg-slate-950 p-3 font-mono tabular-nums">
                <div>
                  <span className="block font-sans text-slate-500">Annual Rate</span>
                  <span className="font-bold text-emerald-700 dark:text-emerald-400">
                    {(selectedProduct.expected_return_bps / 100).toFixed(2)}% p.a.
                  </span>
                </div>
                <div>
                  <span className="block font-sans text-slate-500">Duration</span>
                  <span className="font-semibold">{selectedProduct.duration_days} days</span>
                </div>
                <div>
                  <span className="block font-sans text-slate-500">Mgmt Fee</span>
                  <span className="font-semibold">
                    {(selectedProduct.management_fee_bps / 100).toFixed(2)}%
                  </span>
                </div>
                <div>
                  <span className="block font-sans text-slate-500">Maturity</span>
                  <span className="font-semibold">{selectedProduct.maturity_date}</span>
                </div>
              </div>

              <div className="space-y-2 rounded-lg border border-slate-200 dark:border-slate-800 p-3.5 leading-relaxed text-slate-600 dark:text-slate-300">
                <p>
                  <strong className="text-slate-900 dark:text-white">Terms & Conditions:</strong>{' '}
                  {selectedProduct.terms_text}
                </p>
                <p>
                  <strong className="text-slate-900 dark:text-white">Risk Disclosure:</strong>{' '}
                  {selectedProduct.risk_disclosure}
                </p>
                <p>
                  <strong className="text-slate-900 dark:text-white">Regulatory Note:</strong>{' '}
                  {selectedProduct.regulatory_note}
                </p>
              </div>

              <div>
                <div className="flex justify-between">
                  <label className="font-medium text-slate-700 dark:text-slate-300">
                    Investment Amount (KES)
                  </label>
                  <span className="font-mono text-slate-500">
                    Range: {formatKES(selectedProduct.min_amount_cents, { includeDecimals: false })} –{' '}
                    {formatKES(selectedProduct.max_amount_cents, { includeDecimals: false })}
                  </span>
                </div>
                <input
                  type="number"
                  required
                  min={selectedProduct.min_amount_cents / 100}
                  max={selectedProduct.max_amount_cents / 100}
                  step="1"
                  value={investAmountKes}
                  onChange={(e) => setInvestAmountKes(e.target.value)}
                  className="mt-1 w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2 font-mono text-sm"
                />
                {Number(investAmountKes) > 0 && (
                  <p className="mt-1.5 font-mono text-emerald-700 dark:text-emerald-400">
                    Estimated {selectedProduct.return_type.toLowerCase()} return over{' '}
                    {selectedProduct.duration_days} days:{' '}
                    {formatKES(
                      calculateExpectedReturn(
                        kesToCents(Number(investAmountKes)),
                        selectedProduct.expected_return_bps,
                        selectedProduct.duration_days
                      )
                    )}
                  </p>
                )}
              </div>

              <label className="flex items-start gap-2 cursor-pointer">
                <input
                  type="checkbox"
                  checked={acceptedTerms}
                  onChange={(e) => setAcceptedTerms(e.target.checked)}
                  className="mt-0.5"
                />
                <span className="text-slate-600 dark:text-slate-300">
                  I have read and accept the investment terms, risk disclosures, and understand
                  invested capital is locked until maturity per product terms.
                </span>
              </label>

              <div className="flex justify-end gap-3 pt-2">
                <button
                  type="button"
                  onClick={() => setSelectedProduct(null)}
                  className="rounded-lg border border-slate-300 dark:border-slate-700 px-4 py-2 font-medium cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={!acceptedTerms || investing}
                  className="rounded-lg bg-emerald-600 px-5 py-2 font-semibold text-white hover:bg-emerald-700 disabled:opacity-40 cursor-pointer"
                >
                  {investing ? 'Processing...' : 'Confirm & Deduct from Wallet'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* WITHDRAWAL CONFIRMATION MODAL */}
      {wdlConfirmOpen && withdrawalQuote && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/60 p-4 backdrop-blur-xs">
          <div className="w-full max-w-md rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-6 text-xs space-y-4">
            <h3 className="font-display text-lg font-bold text-slate-900 dark:text-white">
              Confirm M-Pesa Withdrawal
            </h3>
            <div className="space-y-2 rounded-lg bg-slate-50 dark:bg-slate-950 p-4 font-mono tabular-nums">
              <div className="flex justify-between">
                <span className="font-sans text-slate-500">Destination M-Pesa</span>
                <span>{wdlPhone}</span>
              </div>
              <div className="flex justify-between">
                <span className="font-sans text-slate-500">Requested Withdrawal</span>
                <span>{formatKES(withdrawalQuote.requestedCents)}</span>
              </div>
              <div className="flex justify-between text-amber-700 dark:text-amber-400">
                <span className="font-sans">Withdrawal Fee ({withdrawalQuote.feePercent}%)</span>
                <span>-{formatKES(withdrawalQuote.feeCents)}</span>
              </div>
              <div className="flex justify-between border-t border-slate-200 dark:border-slate-800 pt-2 text-sm font-bold text-emerald-700 dark:text-emerald-400">
                <span className="font-sans">Net Amount Payable</span>
                <span>{formatKES(withdrawalQuote.netCents)}</span>
              </div>
            </div>
            <p className="text-slate-600 dark:text-slate-300 leading-relaxed">
              <strong>Processing Timeline:</strong> Stage 1 processing & approval takes up to{' '}
              <strong>{publicConfig.withdrawalProcessingHours} hours</strong>. Stage 2 M-Pesa
              delivery takes up to <strong>{publicConfig.withdrawalDeliveryHours} additional hours</strong>{' '}
              after approval ({publicConfig.totalWithdrawalTimelineHours} hours maximum).
            </p>
            <div className="flex justify-end gap-3">
              <button
                type="button"
                onClick={() => setWdlConfirmOpen(false)}
                className="rounded-lg border border-slate-300 dark:border-slate-700 px-4 py-2 font-medium cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={wdlLoading}
                onClick={handleConfirmWithdrawal}
                className="rounded-lg bg-slate-900 dark:bg-emerald-600 px-4 py-2 font-semibold text-white cursor-pointer"
              >
                {wdlLoading ? 'Submitting...' : 'Confirm Withdrawal'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* REFUND CONFIRMATION MODAL */}
      {rfdConfirmOpen && refundQuote && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/60 p-4 backdrop-blur-xs">
          <div className="w-full max-w-md rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-6 text-xs space-y-4">
            <h3 className="font-display text-lg font-bold text-slate-900 dark:text-white">
              Confirm Deposit Refund Request
            </h3>
            <div className="space-y-2 rounded-lg bg-slate-50 dark:bg-slate-950 p-4 font-mono tabular-nums">
              <div className="flex justify-between">
                <span className="font-sans text-slate-500">Original Deposit Amount</span>
                <span>{formatKES(refundQuote.requestedCents)}</span>
              </div>
              <div className="flex justify-between text-amber-700 dark:text-amber-400">
                <span className="font-sans">Refund Processing Fee ({refundQuote.feePercent}%)</span>
                <span>-{formatKES(refundQuote.feeCents)}</span>
              </div>
              <div className="flex justify-between border-t border-slate-200 dark:border-slate-800 pt-2 text-sm font-bold text-emerald-700 dark:text-emerald-400">
                <span className="font-sans">Net Refund Payable</span>
                <span>{formatKES(refundQuote.netCents)}</span>
              </div>
            </div>
            <p className="text-slate-600 dark:text-slate-300">
              Refunds are processed back to the original M-Pesa payment source once approved by
              Finance Operations.
            </p>
            <div className="flex justify-end gap-3">
              <button
                type="button"
                onClick={() => setRfdConfirmOpen(false)}
                className="rounded-lg border border-slate-300 dark:border-slate-700 px-4 py-2 font-medium cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={rfdLoading}
                onClick={handleConfirmRefund}
                className="rounded-lg bg-emerald-600 px-4 py-2 font-semibold text-white cursor-pointer"
              >
                {rfdLoading ? 'Submitting...' : 'Submit Refund Request'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* RECEIPT MODAL */}
      {receiptData && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/60 p-4 backdrop-blur-xs">
          <div className="w-full max-w-md rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-6 text-xs">
            <div className="flex items-center justify-between border-b border-slate-200 dark:border-slate-800 pb-3">
              <div>
                <p className="font-display text-base font-bold text-slate-900 dark:text-white">
                  Trade Invest — {receiptData.title}
                </p>
                <p className="font-mono text-[11px] text-slate-500">{receiptData.reference}</p>
              </div>
              <button
                type="button"
                onClick={() => setReceiptData(null)}
                className="p-1 text-slate-500 cursor-pointer"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <div className="mt-4 space-y-2.5">
              <div className="flex justify-between">
                <span className="text-slate-500">Timestamp</span>
                <span className="font-mono">{new Date(receiptData.date).toLocaleString('en-KE')}</span>
              </div>
              {receiptData.rows.map(([k, v]) => (
                <div key={k} className="flex justify-between gap-4 border-t border-slate-100 dark:border-slate-800 pt-2">
                  <span className="text-slate-500">{k}</span>
                  <span className="font-mono font-semibold text-right text-slate-900 dark:text-white">
                    {v}
                  </span>
                </div>
              ))}
            </div>
            <div className="mt-5 flex justify-end gap-2">
              <button
                type="button"
                onClick={() => window.print()}
                className="inline-flex items-center gap-1.5 rounded-lg border border-slate-300 dark:border-slate-700 px-3.5 py-2 font-semibold cursor-pointer"
              >
                <FileText className="h-3.5 w-3.5" />
                Print Receipt
              </button>
              <button
                type="button"
                onClick={() => setReceiptData(null)}
                className="rounded-lg bg-slate-900 dark:bg-emerald-600 px-4 py-2 font-semibold text-white cursor-pointer"
              >
                Close
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
