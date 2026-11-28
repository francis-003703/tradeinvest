import Decimal from 'decimal.js';

Decimal.set({
  precision: 28,
  rounding: Decimal.ROUND_HALF_UP,
});

export const ROLES = {
  INVESTOR: 'INVESTOR',
  CUSTOMER_SUPPORT: 'CUSTOMER_SUPPORT',
  FINANCE_OFFICER: 'FINANCE_OFFICER',
  INVESTMENT_MANAGER: 'INVESTMENT_MANAGER',
  COMPLIANCE_OFFICER: 'COMPLIANCE_OFFICER',
  ADMINISTRATOR: 'ADMINISTRATOR',
  SUPER_ADMINISTRATOR: 'SUPER_ADMINISTRATOR',
} as const;

export type UserRole = (typeof ROLES)[keyof typeof ROLES];

export const STAFF_ROLES: readonly UserRole[] = [
  ROLES.CUSTOMER_SUPPORT,
  ROLES.FINANCE_OFFICER,
  ROLES.INVESTMENT_MANAGER,
  ROLES.COMPLIANCE_OFFICER,
  ROLES.ADMINISTRATOR,
  ROLES.SUPER_ADMINISTRATOR,
];

export const ACCOUNT_STATUSES = {
  PENDING_VERIFICATION: 'PENDING_VERIFICATION',
  VERIFIED: 'VERIFIED',
  RESTRICTED: 'RESTRICTED',
  SUSPENDED: 'SUSPENDED',
  CLOSED: 'CLOSED',
} as const;

export type AccountStatus = (typeof ACCOUNT_STATUSES)[keyof typeof ACCOUNT_STATUSES];

export const WITHDRAWAL_STATUSES = {
  REQUEST_SUBMITTED: 'REQUEST_SUBMITTED',
  UNDER_REVIEW: 'UNDER_REVIEW',
  PROCESSING: 'PROCESSING',
  APPROVED: 'APPROVED',
  PAYMENT_INITIATED: 'PAYMENT_INITIATED',
  PAID_SUCCESSFULLY: 'PAID_SUCCESSFULLY',
  FAILED: 'FAILED',
  REJECTED: 'REJECTED',
} as const;

export type WithdrawalStatus = (typeof WITHDRAWAL_STATUSES)[keyof typeof WITHDRAWAL_STATUSES];

export const REFUND_STATUSES = {
  REQUESTED: 'REQUESTED',
  UNDER_REVIEW: 'UNDER_REVIEW',
  APPROVED: 'APPROVED',
  PROCESSING: 'PROCESSING',
  COMPLETED: 'COMPLETED',
  REJECTED: 'REJECTED',
  FAILED: 'FAILED',
} as const;

export type RefundStatus = (typeof REFUND_STATUSES)[keyof typeof REFUND_STATUSES];

export const INVESTMENT_CATEGORIES = [
  'Fixed Income',
  'Real Estate',
  'Business Investments',
  'Agribusiness',
  'Oil & Energy',
  'Collective Investment Schemes',
] as const;

export type InvestmentCategory = (typeof INVESTMENT_CATEGORIES)[number];

export const DEFAULT_FINANCIAL_CONFIG = {
  withdrawalFeeBps: 1000, // 10.00%
  refundFeeBps: 1000, // 10.00%
  withdrawalProcessingHours: 24,
  withdrawalDeliveryHours: 12,
  primaryCurrency: 'KES',
  mpesaTillNumber: '3290355',
  mpesaTransactionType: 'CustomerBuyGoodsOnline',
} as const;

export function isValidMpesaTillNumber(raw: string): boolean {
  return /^\d{5,8}$/.test(raw.trim());
}

export function kesToCents(amountKes: number | string): number {
  const d = new Decimal(amountKes);
  if (!d.isFinite() || d.isNaN()) {
    throw new Error('Invalid KES amount');
  }
  return d.mul(100).toDecimalPlaces(0, Decimal.ROUND_HALF_UP).toNumber();
}

export function centsToKes(cents: number): number {
  return new Decimal(cents).div(100).toDecimalPlaces(2, Decimal.ROUND_HALF_UP).toNumber();
}

export function formatKES(cents: number, opts?: { compact?: boolean; includeDecimals?: boolean }): string {
  const amount = new Decimal(cents || 0).div(100).toDecimalPlaces(2, Decimal.ROUND_HALF_UP).toNumber();
  const abs = Math.abs(amount);
  const sign = amount < 0 ? '-' : '';

  if (opts?.compact && abs >= 1_000_000) {
    return `${sign}KSh ${(abs / 1_000_000).toFixed(2)}M`;
  }

  const includeDecimals = opts?.includeDecimals !== false;
  const formatted = abs.toLocaleString('en-KE', {
    minimumFractionDigits: includeDecimals ? 2 : 0,
    maximumFractionDigits: includeDecimals ? 2 : 0,
  });

  return `${sign}KSh ${formatted}`;
}

export interface FeeBreakdown {
  requestedCents: number;
  feeBps: number;
  feePercent: number;
  feeCents: number;
  netCents: number;
}

export function calculateWithdrawalBreakdown(
  requestedCents: number,
  feeBps: number = DEFAULT_FINANCIAL_CONFIG.withdrawalFeeBps
): FeeBreakdown {
  if (!Number.isInteger(requestedCents) || requestedCents <= 0) {
    throw new Error('Withdrawal amount must be a positive integer in cents');
  }
  if (!Number.isInteger(feeBps) || feeBps < 0 || feeBps > 5000) {
    throw new Error('Fee basis points out of valid range');
  }

  const req = new Decimal(requestedCents);
  const feeCents = req
    .mul(feeBps)
    .div(10000)
    .toDecimalPlaces(0, Decimal.ROUND_HALF_UP)
    .toNumber();
  const netCents = req.minus(feeCents).toNumber();

  return {
    requestedCents,
    feeBps,
    feePercent: new Decimal(feeBps).div(100).toNumber(),
    feeCents,
    netCents,
  };
}

export function calculateRefundBreakdown(
  eligibleCents: number,
  feeBps: number = DEFAULT_FINANCIAL_CONFIG.refundFeeBps
): FeeBreakdown {
  if (!Number.isInteger(eligibleCents) || eligibleCents <= 0) {
    throw new Error('Refund amount must be a positive integer in cents');
  }
  if (!Number.isInteger(feeBps) || feeBps < 0 || feeBps > 5000) {
    throw new Error('Fee basis points out of valid range');
  }

  const orig = new Decimal(eligibleCents);
  const feeCents = orig
    .mul(feeBps)
    .div(10000)
    .toDecimalPlaces(0, Decimal.ROUND_HALF_UP)
    .toNumber();
  const netCents = orig.minus(feeCents).toNumber();

  return {
    requestedCents: eligibleCents,
    feeBps,
    feePercent: new Decimal(feeBps).div(100).toNumber(),
    feeCents,
    netCents,
  };
}

export function calculateExpectedReturn(
  principalCents: number,
  annualRateBps: number,
  durationDays: number
): number {
  const principal = new Decimal(principalCents);
  const annualRate = new Decimal(annualRateBps).div(10000);
  const yearFraction = new Decimal(durationDays).div(365);
  return principal
    .mul(annualRate)
    .mul(yearFraction)
    .toDecimalPlaces(0, Decimal.ROUND_HALF_UP)
    .toNumber();
}

export function normalizeKenyanPhone(raw: string): string | null {
  const cleaned = raw.replace(/[\s\-()]/g, '');
  if (/^\+254(7|1)\d{8}$/.test(cleaned)) {
    return cleaned.slice(1);
  }
  if (/^254(7|1)\d{8}$/.test(cleaned)) {
    return cleaned;
  }
  if (/^0(7|1)\d{8}$/.test(cleaned)) {
    return `254${cleaned.slice(1)}`;
  }
  return null;
}

export function computeWithdrawalDeadlines(
  requestedAtIso: string,
  processingHours: number = DEFAULT_FINANCIAL_CONFIG.withdrawalProcessingHours,
  deliveryHours: number = DEFAULT_FINANCIAL_CONFIG.withdrawalDeliveryHours
): {
  processingDeadlineAt: string;
  projectedTotalDeadlineAt: string;
} {
  const startMs = new Date(requestedAtIso).getTime();
  const processingDeadlineAt = new Date(startMs + processingHours * 3600 * 1000).toISOString();
  const projectedTotalDeadlineAt = new Date(
    startMs + (processingHours + deliveryHours) * 3600 * 1000
  ).toISOString();
  return {
    processingDeadlineAt,
    projectedTotalDeadlineAt,
  };
}

export function computeDeliveryDeadline(
  approvedAtIso: string,
  deliveryHours: number = DEFAULT_FINANCIAL_CONFIG.withdrawalDeliveryHours
): string {
  const approvedMs = new Date(approvedAtIso).getTime();
  return new Date(approvedMs + deliveryHours * 3600 * 1000).toISOString();
}
