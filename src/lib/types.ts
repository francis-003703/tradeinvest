import type { AccountStatus, UserRole } from '../shared/finance.ts';

export interface PublicConfig {
  currency: string;
  currencySymbol: string;
  withdrawalFeePercent: number;
  refundFeePercent: number;
  withdrawalProcessingHours: number;
  withdrawalDeliveryHours: number;
  totalWithdrawalTimelineHours: number;
  mpesaMode: 'SANDBOX' | 'PRODUCTION';
  mpesaDarajaConnected?: boolean;
  mpesaStkEndpoint?: string;
  mpesaTillNumber: string;
  mpesaTransactionType: string;
  adminClaimed: boolean;
  requiresBootstrapPasscode: boolean;
}

export interface AuthUser {
  id: string;
  email: string;
  phone: string;
  fullName: string;
  role: UserRole;
  status: AccountStatus;
  emailVerified: boolean;
  phoneVerified: boolean;
  twoFactorEnabled: boolean;
}

export interface InvestmentProduct {
  id: string;
  slug: string;
  name: string;
  category: string;
  description: string;
  min_amount_cents: number;
  max_amount_cents: number;
  duration_days: number;
  expected_return_bps: number;
  return_type: 'GUARANTEED' | 'PROJECTED';
  risk_level: 'LOW' | 'MEDIUM' | 'HIGH';
  payment_frequency: string;
  maturity_date: string;
  management_fee_bps: number;
  status: 'OPEN' | 'PAUSED' | 'CLOSED' | 'MATURED';
  terms_text: string;
  risk_disclosure: string;
  regulatory_note: string;
  image_url: string | null;
}

export interface InvestorDashboardData {
  currency: string;
  summary: {
    totalPortfolioValueCents: number;
    availableBalanceCents: number;
    pendingBalanceCents: number;
    pendingDepositsCents?: number;
    investedBalanceCents: number;
    withdrawableBalanceCents: number;
    totalDepositedCents: number;
    totalWithdrawnCents: number;
    totalRealizedReturnsCents: number;
    unrealizedGainsCents: number;
    activeInvestmentsCount: number;
    completedInvestmentsCount: number;
  };
  investments: Array<{
    id: string;
    reference: string;
    product_id: string;
    product_name: string;
    category: string;
    return_type: string;
    risk_level: string;
    expected_return_bps: number;
    payment_frequency: string;
    duration_days: number;
    principal_cents: number;
    expected_return_cents: number;
    realized_return_cents: number;
    accrued_return_cents: number;
    start_date: string;
    maturity_date: string;
    status: string;
    created_at: string;
  }>;
  upcomingMaturities: Array<{
    id: string;
    reference: string;
    product_name: string;
    principal_cents: number;
    expected_return_cents: number;
    maturity_date: string;
  }>;
  recentTransactions: Array<{
    id: string;
    reference: string;
    type: string;
    status: string;
    amount_cents: number;
    fee_cents: number;
    net_cents: number;
    description: string;
    created_at: string;
  }>;
  allocationByCategory: Array<{ category: string; amountCents: number }>;
  performanceSeries: Array<{ label: string; valueCents: number }>;
}

export interface WithdrawalRecord {
  id: string;
  reference: string;
  user_id: string;
  email?: string;
  full_name?: string;
  mpesa_number: string;
  requested_cents: number;
  fee_bps_applied: number;
  fee_cents: number;
  net_cents: number;
  status: string;
  fee_deducted: number;
  processing_deadline_at: string;
  approved_at: string | null;
  payment_initiated_at: string | null;
  delivery_deadline_at: string | null;
  completed_at: string | null;
  mpesa_transaction_ref: string | null;
  rejection_reason: string | null;
  user_available_cents?: number;
  user_pending_cents?: number;
  created_at: string;
}

export interface DepositRecord {
  id: string;
  reference: string;
  user_id: string;
  email?: string;
  full_name?: string;
  phone_number: string;
  till_number?: string;
  amount_cents: number;
  checkout_request_id: string;
  merchant_request_id: string;
  mpesa_receipt_number: string | null;
  status: 'PENDING' | 'COMPLETED' | 'FAILED' | 'REFUNDED';
  failure_reason: string | null;
  refund_status?: string | null;
  reconciled: number;
  user_available_cents?: number;
  user_pending_cents?: number;
  created_at: string;
}

export interface RefundRecord {
  id: string;
  reference: string;
  user_id: string;
  deposit_id: string;
  deposit_reference?: string;
  original_mpesa_receipt?: string;
  email?: string;
  full_name?: string;
  original_amount_cents: number;
  fee_bps_applied: number;
  fee_cents: number;
  net_refund_cents: number;
  reason: string;
  status: string;
  payment_method: string;
  mpesa_receipt: string | null;
  review_notes: string | null;
  user_available_cents?: number;
  user_pending_cents?: number;
  created_at: string;
  completed_at: string | null;
}

export interface NotificationItem {
  id: string;
  category: string;
  title: string;
  message: string;
  is_read: number;
  created_at: string;
}
