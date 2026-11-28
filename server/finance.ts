import type Database from 'better-sqlite3';
import {
  ACCOUNT_STATUSES,
  DEFAULT_FINANCIAL_CONFIG,
  REFUND_STATUSES,
  ROLES,
  WITHDRAWAL_STATUSES,
  calculateExpectedReturn,
  calculateRefundBreakdown,
  calculateWithdrawalBreakdown,
  computeDeliveryDeadline,
  computeWithdrawalDeadlines,
  formatKES,
} from '../src/shared/finance.ts';
import { createUuid } from './db.ts';
import { generateReference } from './crypto.ts';
import { dispatchNotification, writeAuditLog } from './notifications.ts';

export interface FinancialSettings {
  withdrawalFeeBps: number;
  refundFeeBps: number;
  withdrawalProcessingHours: number;
  withdrawalDeliveryHours: number;
  primaryCurrency: string;
  mpesaTillNumber: string;
  mpesaTransactionType: 'CustomerBuyGoodsOnline' | 'CustomerPayBillOnline';
}

export function getFinancialSettings(db: Database.Database): FinancialSettings {
  const rows = db.prepare('SELECT key, value FROM system_settings').all() as Array<{
    key: string;
    value: string;
  }>;
  const map = new Map(rows.map((r) => [r.key, r.value]));
  const txType = map.get('mpesa_transaction_type');
  return {
    withdrawalFeeBps: Number(
      map.get('withdrawal_fee_bps') ?? DEFAULT_FINANCIAL_CONFIG.withdrawalFeeBps
    ),
    refundFeeBps: Number(map.get('refund_fee_bps') ?? DEFAULT_FINANCIAL_CONFIG.refundFeeBps),
    withdrawalProcessingHours: Number(
      map.get('withdrawal_processing_hours') ?? DEFAULT_FINANCIAL_CONFIG.withdrawalProcessingHours
    ),
    withdrawalDeliveryHours: Number(
      map.get('withdrawal_delivery_hours') ?? DEFAULT_FINANCIAL_CONFIG.withdrawalDeliveryHours
    ),
    primaryCurrency: map.get('primary_currency') ?? DEFAULT_FINANCIAL_CONFIG.primaryCurrency,
    mpesaTillNumber: map.get('mpesa_till_number') ?? DEFAULT_FINANCIAL_CONFIG.mpesaTillNumber,
    mpesaTransactionType:
      txType === 'CustomerPayBillOnline' ? 'CustomerPayBillOnline' : 'CustomerBuyGoodsOnline',
  };
}

export function ensureUserFinancialAccounts(db: Database.Database, userId: string): void {
  const now = new Date().toISOString();
  db.prepare(`
    INSERT OR IGNORE INTO wallets (
      user_id, available_cents, pending_cents, invested_cents,
      total_deposited_cents, total_withdrawn_cents, total_returns_cents, updated_at
    ) VALUES (?, 0, 0, 0, 0, 0, 0, ?)
  `).run(userId, now);

  const accounts: Array<[string, string, string]> = [
    [`USER_AVAILABLE:${userId}`, `Investor Available Wallet (${userId.slice(0, 8)})`, 'LIABILITY'],
    [`USER_PENDING:${userId}`, `Investor Reserved/Pending Wallet (${userId.slice(0, 8)})`, 'LIABILITY'],
    [`USER_INVESTED:${userId}`, `Investor Invested Capital (${userId.slice(0, 8)})`, 'LIABILITY'],
  ];

  const stmt = db.prepare(`
    INSERT OR IGNORE INTO ledger_accounts (id, code, name, account_type, user_id, balance_cents, created_at)
    VALUES (?, ?, ?, ?, ?, 0, ?)
  `);
  for (const [code, name, type] of accounts) {
    stmt.run(`acct_${code.replace(/[^a-zA-Z0-9]/g, '_')}`, code, name, type, userId, now);
  }
}

function getLedgerAccountByCode(db: Database.Database, code: string): {
  id: string;
  account_type: string;
  balance_cents: number;
} {
  const acct = db
    .prepare('SELECT id, account_type, balance_cents FROM ledger_accounts WHERE code = ?')
    .get(code) as { id: string; account_type: string; balance_cents: number } | undefined;
  if (!acct) {
    throw new Error(`Missing ledger account: ${code}`);
  }
  return acct;
}

function applyLedgerDelta(
  db: Database.Database,
  accountId: string,
  accountType: string,
  side: 'DEBIT' | 'CREDIT',
  amountCents: number
): void {
  // Debit increases ASSET & EXPENSE; Credit increases LIABILITY, EQUITY, REVENUE
  const isNormalDebit = accountType === 'ASSET' || accountType === 'EXPENSE';
  const delta =
    (side === 'DEBIT' && isNormalDebit) || (side === 'CREDIT' && !isNormalDebit)
      ? amountCents
      : -amountCents;

  db.prepare('UPDATE ledger_accounts SET balance_cents = balance_cents + ? WHERE id = ?').run(
    delta,
    accountId
  );
}

export interface PostTransactionParams {
  userId: string | null;
  type: string;
  status: string;
  amountCents: number;
  feeCents?: number;
  netCents?: number;
  description: string;
  idempotencyKey?: string;
  parentTransactionId?: string;
  metadata?: Record<string, unknown>;
  entries: Array<{
    debitCode: string;
    creditCode: string;
    amountCents: number;
    memo: string;
  }>;
}

export function postLedgerTransaction(
  db: Database.Database,
  params: PostTransactionParams
): { transactionId: string; reference: string } {
  if (params.idempotencyKey) {
    const existing = db
      .prepare('SELECT id, reference FROM transactions WHERE idempotency_key = ?')
      .get(params.idempotencyKey) as { id: string; reference: string } | undefined;
    if (existing) {
      return { transactionId: existing.id, reference: existing.reference };
    }
  }

  const now = new Date().toISOString();
  const transactionId = createUuid();
  const reference = generateReference('TXN');

  db.prepare(`
    INSERT INTO transactions (
      id, reference, user_id, type, status, amount_cents, fee_cents, net_cents,
      currency, description, idempotency_key, parent_transaction_id, metadata_json, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'KES', ?, ?, ?, ?, ?)
  `).run(
    transactionId,
    reference,
    params.userId,
    params.type,
    params.status,
    params.amountCents,
    params.feeCents ?? 0,
    params.netCents ?? params.amountCents,
    params.description,
    params.idempotencyKey ?? null,
    params.parentTransactionId ?? null,
    params.metadata ? JSON.stringify(params.metadata) : null,
    now
  );

  const insertEntry = db.prepare(`
    INSERT INTO ledger_entries (
      id, transaction_id, debit_account_id, credit_account_id, amount_cents, currency, memo, created_at
    ) VALUES (?, ?, ?, ?, ?, 'KES', ?, ?)
  `);

  for (const entry of params.entries) {
    if (entry.amountCents <= 0) {
      throw new Error('Ledger entry amount must be strictly positive');
    }
    const debitAcct = getLedgerAccountByCode(db, entry.debitCode);
    const creditAcct = getLedgerAccountByCode(db, entry.creditCode);

    insertEntry.run(
      createUuid(),
      transactionId,
      debitAcct.id,
      creditAcct.id,
      entry.amountCents,
      entry.memo,
      now
    );

    applyLedgerDelta(db, debitAcct.id, debitAcct.account_type, 'DEBIT', entry.amountCents);
    applyLedgerDelta(db, creditAcct.id, creditAcct.account_type, 'CREDIT', entry.amountCents);
  }

  return { transactionId, reference };
}

export function creditConfirmedDeposit(
  db: Database.Database,
  params: {
    checkoutRequestId: string;
    mpesaReceiptNumber: string;
    resultCode: number;
    resultDesc: string;
    rawPayload: string;
    signatureValid: boolean;
  }
): { status: 'COMPLETED' | 'FAILED' | 'ALREADY_PROCESSED'; depositId?: string } {
  return db.transaction(
    (): { status: 'COMPLETED' | 'FAILED' | 'ALREADY_PROCESSED'; depositId?: string } => {
    const now = new Date().toISOString();
    const deposit = db
      .prepare('SELECT * FROM deposits WHERE checkout_request_id = ?')
      .get(params.checkoutRequestId) as
      | {
          id: string;
          reference: string;
          user_id: string;
          amount_cents: number;
          status: string;
          phone_number: string;
          till_number?: string;
        }
      | undefined;

    db.prepare(`
      INSERT INTO payment_callbacks (
        id, provider, checkout_request_id, mpesa_receipt, result_code, result_desc,
        raw_payload, signature_valid, processed, created_at
      ) VALUES (?, 'SAFARICOM_MPESA', ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      createUuid(),
      params.checkoutRequestId,
      params.mpesaReceiptNumber || null,
      params.resultCode,
      params.resultDesc,
      params.rawPayload,
      params.signatureValid ? 1 : 0,
      deposit ? 1 : 0,
      now
    );

    if (!deposit) {
      throw new Error(`Deposit not found for CheckoutRequestID ${params.checkoutRequestId}`);
    }

    if (deposit.status !== 'PENDING') {
      return { status: 'ALREADY_PROCESSED', depositId: deposit.id };
    }

    if (params.resultCode !== 0) {
      db.prepare(`
        UPDATE deposits
        SET status = 'FAILED', failure_reason = ?, callback_received_at = ?
        WHERE id = ? AND status = 'PENDING'
      `).run(params.resultDesc, now, deposit.id);

      dispatchNotification(db, {
        userId: deposit.user_id,
        category: 'DEPOSIT',
        title: 'M-Pesa Deposit Unsuccessful',
        message: `Your M-Pesa deposit of ${formatKES(deposit.amount_cents)} (${deposit.reference}) was not completed: ${params.resultDesc}.`,
        channels: ['IN_APP', 'SMS'],
      });

      return { status: 'FAILED', depositId: deposit.id };
    }

    if (!params.mpesaReceiptNumber || params.mpesaReceiptNumber.trim().length < 4) {
      throw new Error('Valid M-Pesa receipt number is required to credit deposit');
    }
    const trimmedReceipt = params.mpesaReceiptNumber.trim();
    const receiptUsedElsewhere = db
      .prepare('SELECT id FROM deposits WHERE mpesa_receipt_number = ? AND id != ?')
      .get(trimmedReceipt, deposit.id);
    if (receiptUsedElsewhere) {
      throw new Error('Duplicate M-Pesa receipt number is already linked to another deposit');
    }

    ensureUserFinancialAccounts(db, deposit.user_id);

    const updated = db.prepare(`
      UPDATE deposits
      SET status = 'COMPLETED', mpesa_receipt_number = ?, callback_received_at = ?, reconciled = 1
      WHERE id = ? AND status = 'PENDING'
    `).run(trimmedReceipt, now, deposit.id);

    if (updated.changes === 0) {
      return { status: 'ALREADY_PROCESSED', depositId: deposit.id };
    }

    const tillNumber = deposit.till_number || DEFAULT_FINANCIAL_CONFIG.mpesaTillNumber;

    postLedgerTransaction(db, {
      userId: deposit.user_id,
      type: 'DEPOSIT',
      status: 'COMPLETED',
      amountCents: deposit.amount_cents,
      netCents: deposit.amount_cents,
      description: `M-Pesa Buy Goods Till ${tillNumber} Deposit (${params.mpesaReceiptNumber})`,
      idempotencyKey: `deposit_credit:${deposit.id}`,
      metadata: {
        depositId: deposit.id,
        depositRef: deposit.reference,
        mpesaReceipt: params.mpesaReceiptNumber,
        phone: deposit.phone_number,
        tillNumber,
      },
      entries: [
        {
          debitCode: 'MPESA_CLEARING_ASSET',
          creditCode: `USER_AVAILABLE:${deposit.user_id}`,
          amountCents: deposit.amount_cents,
          memo: `M-Pesa deposit ${params.mpesaReceiptNumber} to Till ${tillNumber} credited to investor wallet`,
        },
      ],
    });

    db.prepare(`
      UPDATE wallets
      SET available_cents = available_cents + ?,
          total_deposited_cents = total_deposited_cents + ?,
          updated_at = ?
      WHERE user_id = ?
    `).run(deposit.amount_cents, deposit.amount_cents, now, deposit.user_id);

    dispatchNotification(db, {
      userId: deposit.user_id,
      category: 'DEPOSIT',
      title: 'M-Pesa Deposit Confirmed',
      message: `${formatKES(deposit.amount_cents)} paid to Till ${tillNumber} has been credited to your KES wallet (M-Pesa Ref: ${params.mpesaReceiptNumber}).`,
      channels: ['IN_APP', 'EMAIL', 'SMS'],
    });

    return { status: 'COMPLETED', depositId: deposit.id };
  })();
}

export function executeInvestment(
  db: Database.Database,
  params: {
    userId: string;
    productId: string;
    amountCents: number;
    idempotencyKey: string;
    ipAddress?: string;
  }
): {
  investmentId: string;
  reference: string;
  duplicate: boolean;
} {
  return db.transaction(() => {
    const existing = db
      .prepare('SELECT id, reference FROM investments WHERE idempotency_key = ?')
      .get(params.idempotencyKey) as { id: string; reference: string } | undefined;

    if (existing) {
      return {
        investmentId: existing.id,
        reference: existing.reference,
        duplicate: true,
      };
    }

    const user = db
      .prepare('SELECT id, status, role FROM users WHERE id = ?')
      .get(params.userId) as { id: string; status: string; role: string } | undefined;

    if (!user) throw new Error('User not found');
    if (user.status === ACCOUNT_STATUSES.SUSPENDED || user.status === ACCOUNT_STATUSES.CLOSED) {
      throw new Error('Account is not permitted to invest');
    }
    if (user.status === ACCOUNT_STATUSES.RESTRICTED) {
      throw new Error('Account is restricted by compliance');
    }

    const product = db
      .prepare('SELECT * FROM investment_products WHERE id = ?')
      .get(params.productId) as
      | {
          id: string;
          name: string;
          status: string;
          min_amount_cents: number;
          max_amount_cents: number;
          duration_days: number;
          expected_return_bps: number;
          maturity_date: string;
        }
      | undefined;

    if (!product) throw new Error('Investment product not found');
    if (product.status !== 'OPEN') {
      throw new Error('This investment opportunity is not currently open for subscription');
    }
    if (params.amountCents < product.min_amount_cents || params.amountCents > product.max_amount_cents) {
      throw new Error(
        `Investment amount must be between ${formatKES(product.min_amount_cents)} and ${formatKES(product.max_amount_cents)}`
      );
    }

    ensureUserFinancialAccounts(db, params.userId);

    const wallet = db
      .prepare('SELECT available_cents FROM wallets WHERE user_id = ?')
      .get(params.userId) as { available_cents: number };

    if (wallet.available_cents < params.amountCents) {
      throw new Error(
        `Insufficient available wallet balance (${formatKES(wallet.available_cents)} available)`
      );
    }

    const now = new Date().toISOString();
    const expectedReturnCents = calculateExpectedReturn(
      params.amountCents,
      product.expected_return_bps,
      product.duration_days
    );
    const investmentId = createUuid();
    const reference = generateReference('INV');
    const maturityDate = new Date(Date.now() + product.duration_days * 86400 * 1000)
      .toISOString()
      .slice(0, 10);

    db.prepare(`
      UPDATE wallets
      SET available_cents = available_cents - ?,
          invested_cents = invested_cents + ?,
          updated_at = ?
      WHERE user_id = ? AND available_cents >= ?
    `).run(params.amountCents, params.amountCents, now, params.userId, params.amountCents);

    db.prepare(`
      INSERT INTO investments (
        id, reference, user_id, product_id, principal_cents, expected_return_cents,
        realized_return_cents, accrued_return_cents, start_date, maturity_date, status,
        idempotency_key, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, 0, 0, ?, ?, 'ACTIVE', ?, ?)
    `).run(
      investmentId,
      reference,
      params.userId,
      product.id,
      params.amountCents,
      expectedReturnCents,
      now.slice(0, 10),
      maturityDate,
      params.idempotencyKey,
      now
    );

    postLedgerTransaction(db, {
      userId: params.userId,
      type: 'INVESTMENT',
      status: 'COMPLETED',
      amountCents: params.amountCents,
      netCents: params.amountCents,
      description: `Investment subscription in ${product.name} (${reference})`,
      idempotencyKey: `investment_tx:${params.idempotencyKey}`,
      metadata: {
        investmentId,
        investmentRef: reference,
        productId: product.id,
        expectedReturnCents,
        maturityDate,
      },
      entries: [
        {
          debitCode: `USER_AVAILABLE:${params.userId}`,
          creditCode: `USER_INVESTED:${params.userId}`,
          amountCents: params.amountCents,
          memo: `Capital allocated to ${product.name}`,
        },
      ],
    });

    writeAuditLog(db, {
      actorUserId: params.userId,
      actorRole: user.role,
      action: 'INVESTMENT_CREATED',
      entityType: 'investment',
      entityId: investmentId,
      newValue: { reference, productId: product.id, principalCents: params.amountCents },
      ipAddress: params.ipAddress,
    });

    dispatchNotification(db, {
      userId: params.userId,
      category: 'INVESTMENT',
      title: 'Investment Confirmed',
      message: `Your investment of ${formatKES(params.amountCents)} in ${product.name} (${reference}) is active. Maturity date: ${maturityDate}.`,
      channels: ['IN_APP', 'EMAIL', 'SMS'],
    });

    return { investmentId, reference, duplicate: false };
  })();
}

export function requestWithdrawal(
  db: Database.Database,
  params: {
    userId: string;
    requestedCents: number;
    mpesaNumber: string;
    idempotencyKey: string;
    ipAddress?: string;
  }
) {
  return db.transaction(() => {
    const existing = db
      .prepare('SELECT * FROM withdrawals WHERE idempotency_key = ?')
      .get(params.idempotencyKey) as Record<string, unknown> | undefined;
    if (existing) {
      return { withdrawal: existing, duplicate: true };
    }

    const user = db
      .prepare('SELECT id, status, role FROM users WHERE id = ?')
      .get(params.userId) as { id: string; status: string; role: string } | undefined;

    if (!user) throw new Error('User not found');
    if (user.status !== ACCOUNT_STATUSES.VERIFIED) {
      throw new Error('Only verified investors may submit withdrawal requests');
    }

    ensureUserFinancialAccounts(db, params.userId);

    const wallet = db
      .prepare('SELECT available_cents FROM wallets WHERE user_id = ?')
      .get(params.userId) as { available_cents: number };

    if (wallet.available_cents < params.requestedCents) {
      throw new Error(
        `Insufficient withdrawable balance (${formatKES(wallet.available_cents)} available)`
      );
    }

    const settings = getFinancialSettings(db);
    const breakdown = calculateWithdrawalBreakdown(params.requestedCents, settings.withdrawalFeeBps);
    const now = new Date().toISOString();
    const deadlines = computeWithdrawalDeadlines(
      now,
      settings.withdrawalProcessingHours,
      settings.withdrawalDeliveryHours
    );

    const withdrawalId = createUuid();
    const reference = generateReference('WDL');

    // Reserve full requested amount immediately
    const debitWallet = db.prepare(`
      UPDATE wallets
      SET available_cents = available_cents - ?,
          pending_cents = pending_cents + ?,
          updated_at = ?
      WHERE user_id = ? AND available_cents >= ?
    `).run(params.requestedCents, params.requestedCents, now, params.userId, params.requestedCents);

    if (debitWallet.changes === 0) {
      throw new Error('Failed to reserve withdrawal funds');
    }

    db.prepare(`
      INSERT INTO withdrawals (
        id, reference, user_id, mpesa_number, requested_cents, fee_bps_applied,
        fee_cents, net_cents, status, fee_deducted, processing_deadline_at,
        delivery_deadline_at, idempotency_key, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?)
    `).run(
      withdrawalId,
      reference,
      params.userId,
      params.mpesaNumber,
      breakdown.requestedCents,
      breakdown.feeBps,
      breakdown.feeCents,
      breakdown.netCents,
      WITHDRAWAL_STATUSES.REQUEST_SUBMITTED,
      deadlines.processingDeadlineAt,
      deadlines.projectedTotalDeadlineAt,
      params.idempotencyKey,
      now,
      now
    );

    postLedgerTransaction(db, {
      userId: params.userId,
      type: 'WITHDRAWAL_RESERVE',
      status: 'PENDING',
      amountCents: breakdown.requestedCents,
      feeCents: breakdown.feeCents,
      netCents: breakdown.netCents,
      description: `Withdrawal request ${reference} funds reserved (10% fee: ${formatKES(breakdown.feeCents)})`,
      idempotencyKey: `wdl_reserve:${params.idempotencyKey}`,
      metadata: {
        withdrawalId,
        reference,
        mpesaNumber: params.mpesaNumber,
        processingDeadlineAt: deadlines.processingDeadlineAt,
      },
      entries: [
        {
          debitCode: `USER_AVAILABLE:${params.userId}`,
          creditCode: `USER_PENDING:${params.userId}`,
          amountCents: breakdown.requestedCents,
          memo: `Funds reserved for withdrawal ${reference}`,
        },
      ],
    });

    writeAuditLog(db, {
      actorUserId: params.userId,
      actorRole: user.role,
      action: 'WITHDRAWAL_REQUESTED',
      entityType: 'withdrawal',
      entityId: withdrawalId,
      newValue: {
        reference,
        requestedCents: breakdown.requestedCents,
        feeCents: breakdown.feeCents,
        netCents: breakdown.netCents,
        processingDeadlineAt: deadlines.processingDeadlineAt,
      },
      ipAddress: params.ipAddress,
    });

    dispatchNotification(db, {
      userId: params.userId,
      category: 'WITHDRAWAL',
      title: 'Withdrawal Request Submitted',
      message: `Withdrawal ${reference} for ${formatKES(breakdown.requestedCents)} submitted. 10% fee: ${formatKES(breakdown.feeCents)}. Net payable: ${formatKES(breakdown.netCents)}. Processing within 24 hours; M-Pesa delivery within 12 hours after approval.`,
      channels: ['IN_APP', 'EMAIL', 'SMS'],
    });

    dispatchNotification(db, {
      targetRole: ROLES.FINANCE_OFFICER,
      category: 'WITHDRAWAL_SLA',
      title: 'New Withdrawal Pending 24h Review',
      message: `Withdrawal ${reference} (${formatKES(breakdown.requestedCents)}) requires review before ${new Date(deadlines.processingDeadlineAt).toLocaleString('en-KE')}.`,
      channels: ['IN_APP'],
    });

    const created = db.prepare('SELECT * FROM withdrawals WHERE id = ?').get(withdrawalId) as Record<
      string,
      unknown
    >;
    return { withdrawal: created, duplicate: false };
  })();
}

export function transitionWithdrawalStatus(
  db: Database.Database,
  params: {
    withdrawalId: string;
    nextStatus: string;
    actorUserId: string;
    actorRole: string;
    mpesaTransactionRef?: string;
    reason?: string;
    ipAddress?: string;
  }
) {
  return db.transaction(() => {
    const w = db
      .prepare('SELECT * FROM withdrawals WHERE id = ?')
      .get(params.withdrawalId) as
      | {
          id: string;
          reference: string;
          user_id: string;
          mpesa_number: string;
          requested_cents: number;
          fee_bps_applied: number;
          fee_cents: number;
          net_cents: number;
          status: string;
          fee_deducted: number;
          approved_at: string | null;
        }
      | undefined;

    if (!w) throw new Error('Withdrawal not found');

    const now = new Date().toISOString();
    const settings = getFinancialSettings(db);

    const allowedTransitions: Record<string, string[]> = {
      [WITHDRAWAL_STATUSES.REQUEST_SUBMITTED]: [
        WITHDRAWAL_STATUSES.UNDER_REVIEW,
        WITHDRAWAL_STATUSES.PROCESSING,
        WITHDRAWAL_STATUSES.APPROVED,
        WITHDRAWAL_STATUSES.REJECTED,
      ],
      [WITHDRAWAL_STATUSES.UNDER_REVIEW]: [
        WITHDRAWAL_STATUSES.PROCESSING,
        WITHDRAWAL_STATUSES.APPROVED,
        WITHDRAWAL_STATUSES.REJECTED,
      ],
      [WITHDRAWAL_STATUSES.PROCESSING]: [
        WITHDRAWAL_STATUSES.APPROVED,
        WITHDRAWAL_STATUSES.REJECTED,
      ],
      [WITHDRAWAL_STATUSES.APPROVED]: [
        WITHDRAWAL_STATUSES.PAYMENT_INITIATED,
        WITHDRAWAL_STATUSES.PAID_SUCCESSFULLY,
        WITHDRAWAL_STATUSES.FAILED,
      ],
      [WITHDRAWAL_STATUSES.PAYMENT_INITIATED]: [
        WITHDRAWAL_STATUSES.PAID_SUCCESSFULLY,
        WITHDRAWAL_STATUSES.FAILED,
      ],
      [WITHDRAWAL_STATUSES.PAID_SUCCESSFULLY]: [],
      [WITHDRAWAL_STATUSES.FAILED]: [],
      [WITHDRAWAL_STATUSES.REJECTED]: [],
    };

    if (!allowedTransitions[w.status]?.includes(params.nextStatus)) {
      throw new Error(`Invalid withdrawal status transition from ${w.status} to ${params.nextStatus}`);
    }

    if (
      params.nextStatus === WITHDRAWAL_STATUSES.UNDER_REVIEW ||
      params.nextStatus === WITHDRAWAL_STATUSES.PROCESSING
    ) {
      db.prepare('UPDATE withdrawals SET status = ?, updated_at = ? WHERE id = ?').run(
        params.nextStatus,
        now,
        w.id
      );
    } else if (params.nextStatus === WITHDRAWAL_STATUSES.APPROVED) {
      if (w.fee_deducted === 1) {
        throw new Error('Withdrawal fee has already been deducted');
      }
      const deliveryDeadline = computeDeliveryDeadline(now, settings.withdrawalDeliveryHours);

      db.prepare(`
        UPDATE withdrawals
        SET status = ?, fee_deducted = 1, approved_at = ?, approved_by = ?,
            delivery_deadline_at = ?, updated_at = ?
        WHERE id = ? AND fee_deducted = 0
      `).run(WITHDRAWAL_STATUSES.APPROVED, now, params.actorUserId, deliveryDeadline, now, w.id);

      // Deduct 10% withdrawal fee once & credit platform withdrawal fee revenue
      if (w.fee_cents > 0) {
        postLedgerTransaction(db, {
          userId: w.user_id,
          type: 'WITHDRAWAL_FEE',
          status: 'COMPLETED',
          amountCents: w.fee_cents,
          feeCents: w.fee_cents,
          netCents: w.fee_cents,
          description: `10% Withdrawal fee for ${w.reference}`,
          idempotencyKey: `wdl_fee:${w.id}`,
          metadata: { withdrawalId: w.id, feeBps: w.fee_bps_applied },
          entries: [
            {
              debitCode: `USER_PENDING:${w.user_id}`,
              creditCode: 'PLATFORM_WITHDRAWAL_FEE_REVENUE',
              amountCents: w.fee_cents,
              memo: `Withdrawal fee (${w.fee_bps_applied / 100}%) collected for ${w.reference}`,
            },
          ],
        });

        db.prepare(`
          INSERT INTO fees (id, reference, user_id, fee_type, source_type, source_id, amount_cents, rate_bps, created_at)
          VALUES (?, ?, ?, 'WITHDRAWAL_FEE', 'withdrawal', ?, ?, ?, ?)
        `).run(createUuid(), generateReference('FEE'), w.user_id, w.id, w.fee_cents, w.fee_bps_applied, now);
      }

      // Reduce pending_cents by fee_cents (now pending holds exact net_cents)
      db.prepare(`
        UPDATE wallets
        SET pending_cents = pending_cents - ?, updated_at = ?
        WHERE user_id = ? AND pending_cents >= ?
      `).run(w.fee_cents, now, w.user_id, w.fee_cents);

      dispatchNotification(db, {
        userId: w.user_id,
        category: 'WITHDRAWAL',
        title: 'Withdrawal Approved — Stage 2 Delivery Started',
        message: `Withdrawal ${w.reference} is approved. Net amount ${formatKES(w.net_cents)} will be sent to M-Pesa ${w.mpesa_number} within 12 hours.`,
        channels: ['IN_APP', 'EMAIL', 'SMS'],
      });
    } else if (params.nextStatus === WITHDRAWAL_STATUSES.PAYMENT_INITIATED) {
      db.prepare(`
        UPDATE withdrawals
        SET status = ?, payment_initiated_at = ?, updated_at = ?
        WHERE id = ?
      `).run(WITHDRAWAL_STATUSES.PAYMENT_INITIATED, now, now, w.id);

      dispatchNotification(db, {
        userId: w.user_id,
        category: 'WITHDRAWAL',
        title: 'M-Pesa Payout Initiated',
        message: `M-Pesa disbursement of ${formatKES(w.net_cents)} for ${w.reference} has been initiated to ${w.mpesa_number}.`,
        channels: ['IN_APP', 'SMS'],
      });
    } else if (params.nextStatus === WITHDRAWAL_STATUSES.PAID_SUCCESSFULLY) {
      const mpesaRef = params.mpesaTransactionRef || generateReference('MPESA-B2C');
      db.prepare(`
        UPDATE withdrawals
        SET status = ?, completed_at = ?, mpesa_transaction_ref = ?, updated_at = ?
        WHERE id = ?
      `).run(WITHDRAWAL_STATUSES.PAID_SUCCESSFULLY, now, mpesaRef, now, w.id);

      postLedgerTransaction(db, {
        userId: w.user_id,
        type: 'WITHDRAWAL_PAYOUT',
        status: 'COMPLETED',
        amountCents: w.net_cents,
        feeCents: w.fee_cents,
        netCents: w.net_cents,
        description: `M-Pesa B2C Payout for ${w.reference} (Ref: ${mpesaRef})`,
        idempotencyKey: `wdl_payout:${w.id}`,
        metadata: { withdrawalId: w.id, mpesaRef, mpesaNumber: w.mpesa_number },
        entries: [
          {
            debitCode: `USER_PENDING:${w.user_id}`,
            creditCode: 'MPESA_CLEARING_ASSET',
            amountCents: w.net_cents,
            memo: `Net withdrawal payout ${mpesaRef} to ${w.mpesa_number}`,
          },
        ],
      });

      db.prepare(`
        UPDATE wallets
        SET pending_cents = pending_cents - ?,
            total_withdrawn_cents = total_withdrawn_cents + ?,
            updated_at = ?
        WHERE user_id = ? AND pending_cents >= ?
      `).run(w.net_cents, w.net_cents, now, w.user_id, w.net_cents);

      dispatchNotification(db, {
        userId: w.user_id,
        category: 'WITHDRAWAL',
        title: 'Withdrawal Paid Successfully',
        message: `${formatKES(w.net_cents)} has been delivered to your M-Pesa (${w.mpesa_number}). Ref: ${mpesaRef}.`,
        channels: ['IN_APP', 'EMAIL', 'SMS'],
      });
    } else if (
      params.nextStatus === WITHDRAWAL_STATUSES.REJECTED ||
      params.nextStatus === WITHDRAWAL_STATUSES.FAILED
    ) {
      const reason = params.reason || `Withdrawal ${params.nextStatus.toLowerCase()}`;
      db.prepare(`
        UPDATE withdrawals
        SET status = ?, rejection_reason = ?, completed_at = ?, updated_at = ?
        WHERE id = ?
      `).run(params.nextStatus, reason, now, now, w.id);

      if (w.fee_deducted === 0) {
        // Release full requested funds back to available balance
        postLedgerTransaction(db, {
          userId: w.user_id,
          type: 'REVERSAL',
          status: 'COMPLETED',
          amountCents: w.requested_cents,
          netCents: w.requested_cents,
          description: `Release reserved funds for ${params.nextStatus.toLowerCase()} withdrawal ${w.reference}`,
          idempotencyKey: `wdl_release:${w.id}`,
          entries: [
            {
              debitCode: `USER_PENDING:${w.user_id}`,
              creditCode: `USER_AVAILABLE:${w.user_id}`,
              amountCents: w.requested_cents,
              memo: `Reserved funds released (${reason})`,
            },
          ],
        });

        db.prepare(`
          UPDATE wallets
          SET pending_cents = pending_cents - ?,
              available_cents = available_cents + ?,
              updated_at = ?
          WHERE user_id = ? AND pending_cents >= ?
        `).run(w.requested_cents, w.requested_cents, now, w.user_id, w.requested_cents);
      } else {
        // Payment failed after approval: reverse net reservation AND reverse the deducted 10% fee
        const entries: PostTransactionParams['entries'] = [
          {
            debitCode: `USER_PENDING:${w.user_id}`,
            creditCode: `USER_AVAILABLE:${w.user_id}`,
            amountCents: w.net_cents,
            memo: `Return net reserved funds after failed M-Pesa delivery (${reason})`,
          },
        ];
        if (w.fee_cents > 0) {
          entries.push({
            debitCode: 'PLATFORM_WITHDRAWAL_FEE_REVENUE',
            creditCode: `USER_AVAILABLE:${w.user_id}`,
            amountCents: w.fee_cents,
            memo: `Reversal of withdrawal fee after failed M-Pesa delivery (${w.reference})`,
          });
        }

        postLedgerTransaction(db, {
          userId: w.user_id,
          type: 'REVERSAL',
          status: 'COMPLETED',
          amountCents: w.requested_cents,
          netCents: w.requested_cents,
          description: `Full reversal for failed withdrawal payout ${w.reference}`,
          idempotencyKey: `wdl_fail_rev:${w.id}`,
          entries,
        });

        db.prepare(`
          UPDATE wallets
          SET pending_cents = pending_cents - ?,
              available_cents = available_cents + ?,
              updated_at = ?
          WHERE user_id = ? AND pending_cents >= ?
        `).run(w.net_cents, w.requested_cents, now, w.user_id, w.net_cents);
      }

      dispatchNotification(db, {
        userId: w.user_id,
        category: 'WITHDRAWAL',
        title: `Withdrawal ${params.nextStatus === WITHDRAWAL_STATUSES.REJECTED ? 'Rejected' : 'Failed'}`,
        message: `Withdrawal ${w.reference} (${formatKES(w.requested_cents)}) was ${params.nextStatus.toLowerCase()}: ${reason}. Reserved funds have been restored to your available wallet.`,
        channels: ['IN_APP', 'EMAIL', 'SMS'],
      });
    }

    writeAuditLog(db, {
      actorUserId: params.actorUserId,
      actorRole: params.actorRole,
      action: `WITHDRAWAL_${params.nextStatus}`,
      entityType: 'withdrawal',
      entityId: w.id,
      previousValue: { status: w.status },
      newValue: { status: params.nextStatus, reason: params.reason },
      ipAddress: params.ipAddress,
    });

    return db.prepare('SELECT * FROM withdrawals WHERE id = ?').get(w.id);
  })();
}

export function requestRefund(
  db: Database.Database,
  params: {
    userId: string;
    depositId: string;
    reason: string;
    idempotencyKey: string;
    ipAddress?: string;
  }
) {
  return db.transaction(() => {
    const existingByIdem = db
      .prepare('SELECT * FROM refunds WHERE idempotency_key = ?')
      .get(params.idempotencyKey) as Record<string, unknown> | undefined;
    if (existingByIdem) {
      return { refund: existingByIdem, duplicate: true };
    }

    const existingByDeposit = db
      .prepare('SELECT * FROM refunds WHERE deposit_id = ?')
      .get(params.depositId) as Record<string, unknown> | undefined;
    if (existingByDeposit) {
      throw new Error('A refund request already exists for this deposit');
    }

    const deposit = db
      .prepare('SELECT * FROM deposits WHERE id = ? AND user_id = ?')
      .get(params.depositId, params.userId) as
      | {
          id: string;
          reference: string;
          amount_cents: number;
          status: string;
        }
      | undefined;

    if (!deposit) throw new Error('Deposit not found');
    if (deposit.status !== 'COMPLETED') {
      throw new Error('Only completed deposits are eligible for a refund');
    }

    ensureUserFinancialAccounts(db, params.userId);
    const wallet = db
      .prepare('SELECT available_cents FROM wallets WHERE user_id = ?')
      .get(params.userId) as { available_cents: number };

    if (wallet.available_cents < deposit.amount_cents) {
      throw new Error(
        `Available wallet balance (${formatKES(wallet.available_cents)}) must cover the eligible deposit amount (${formatKES(deposit.amount_cents)})`
      );
    }

    const settings = getFinancialSettings(db);
    const breakdown = calculateRefundBreakdown(deposit.amount_cents, settings.refundFeeBps);
    const now = new Date().toISOString();
    const refundId = createUuid();
    const reference = generateReference('RFD');

    db.prepare(`
      UPDATE wallets
      SET available_cents = available_cents - ?,
          pending_cents = pending_cents + ?,
          updated_at = ?
      WHERE user_id = ? AND available_cents >= ?
    `).run(deposit.amount_cents, deposit.amount_cents, now, params.userId, deposit.amount_cents);

    db.prepare(`
      INSERT INTO refunds (
        id, reference, user_id, deposit_id, original_amount_cents, fee_bps_applied,
        fee_cents, net_refund_cents, fee_deducted, reason, status, payment_method,
        idempotency_key, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, 'MPESA', ?, ?, ?)
    `).run(
      refundId,
      reference,
      params.userId,
      deposit.id,
      breakdown.requestedCents,
      breakdown.feeBps,
      breakdown.feeCents,
      breakdown.netCents,
      params.reason,
      REFUND_STATUSES.REQUESTED,
      params.idempotencyKey,
      now,
      now
    );

    postLedgerTransaction(db, {
      userId: params.userId,
      type: 'REFUND_RESERVE',
      status: 'PENDING',
      amountCents: breakdown.requestedCents,
      feeCents: breakdown.feeCents,
      netCents: breakdown.netCents,
      description: `Refund request ${reference} for deposit ${deposit.reference} (10% processing fee: ${formatKES(breakdown.feeCents)})`,
      idempotencyKey: `rfd_reserve:${params.idempotencyKey}`,
      entries: [
        {
          debitCode: `USER_AVAILABLE:${params.userId}`,
          creditCode: `USER_PENDING:${params.userId}`,
          amountCents: breakdown.requestedCents,
          memo: `Funds reserved for refund ${reference}`,
        },
      ],
    });

    dispatchNotification(db, {
      userId: params.userId,
      category: 'REFUND',
      title: 'Refund Request Submitted',
      message: `Refund ${reference} for ${formatKES(breakdown.requestedCents)} submitted. 10% processing fee: ${formatKES(breakdown.feeCents)}. Net refund payable: ${formatKES(breakdown.netCents)}.`,
      channels: ['IN_APP', 'EMAIL'],
    });

    dispatchNotification(db, {
      targetRole: ROLES.FINANCE_OFFICER,
      category: 'REFUND',
      title: 'New Refund Request Pending Review',
      message: `Refund ${reference} (${formatKES(breakdown.requestedCents)}) awaiting finance review.`,
      channels: ['IN_APP'],
    });

    return {
      refund: db.prepare('SELECT * FROM refunds WHERE id = ?').get(refundId) as Record<
        string,
        unknown
      >,
      duplicate: false,
    };
  })();
}

export function transitionRefundStatus(
  db: Database.Database,
  params: {
    refundId: string;
    nextStatus: string;
    actorUserId: string;
    actorRole: string;
    reviewNotes?: string;
    mpesaReceipt?: string;
    ipAddress?: string;
  }
) {
  return db.transaction(() => {
    const r = db.prepare('SELECT * FROM refunds WHERE id = ?').get(params.refundId) as
      | {
          id: string;
          reference: string;
          user_id: string;
          deposit_id: string;
          original_amount_cents: number;
          fee_bps_applied: number;
          fee_cents: number;
          net_refund_cents: number;
          fee_deducted: number;
          status: string;
        }
      | undefined;

    if (!r) throw new Error('Refund not found');
    const now = new Date().toISOString();

    const allowed: Record<string, string[]> = {
      [REFUND_STATUSES.REQUESTED]: [
        REFUND_STATUSES.UNDER_REVIEW,
        REFUND_STATUSES.APPROVED,
        REFUND_STATUSES.REJECTED,
      ],
      [REFUND_STATUSES.UNDER_REVIEW]: [REFUND_STATUSES.APPROVED, REFUND_STATUSES.REJECTED],
      [REFUND_STATUSES.APPROVED]: [
        REFUND_STATUSES.PROCESSING,
        REFUND_STATUSES.COMPLETED,
        REFUND_STATUSES.FAILED,
      ],
      [REFUND_STATUSES.PROCESSING]: [REFUND_STATUSES.COMPLETED, REFUND_STATUSES.FAILED],
      [REFUND_STATUSES.COMPLETED]: [],
      [REFUND_STATUSES.REJECTED]: [],
      [REFUND_STATUSES.FAILED]: [],
    };

    if (!allowed[r.status]?.includes(params.nextStatus)) {
      throw new Error(`Invalid refund transition from ${r.status} to ${params.nextStatus}`);
    }

    if (
      params.nextStatus === REFUND_STATUSES.UNDER_REVIEW ||
      params.nextStatus === REFUND_STATUSES.APPROVED ||
      params.nextStatus === REFUND_STATUSES.PROCESSING
    ) {
      db.prepare(`
        UPDATE refunds
        SET status = ?, reviewed_by = ?, review_notes = COALESCE(?, review_notes), updated_at = ?
        WHERE id = ?
      `).run(params.nextStatus, params.actorUserId, params.reviewNotes ?? null, now, r.id);
    } else if (params.nextStatus === REFUND_STATUSES.COMPLETED) {
      if (r.fee_deducted === 1) {
        throw new Error('Refund processing fee has already been deducted');
      }
      const receipt = params.mpesaReceipt || generateReference('MPESA-RFD');

      db.prepare(`
        UPDATE refunds
        SET status = ?, fee_deducted = 1, mpesa_receipt = ?, reviewed_by = ?,
            review_notes = COALESCE(?, review_notes), completed_at = ?, updated_at = ?
        WHERE id = ? AND fee_deducted = 0
      `).run(
        REFUND_STATUSES.COMPLETED,
        receipt,
        params.actorUserId,
        params.reviewNotes ?? null,
        now,
        now,
        r.id
      );

      db.prepare("UPDATE deposits SET status = 'REFUNDED' WHERE id = ?").run(r.deposit_id);

      const entries: PostTransactionParams['entries'] = [
        {
          debitCode: `USER_PENDING:${r.user_id}`,
          creditCode: 'MPESA_CLEARING_ASSET',
          amountCents: r.net_refund_cents,
          memo: `Net refund payout ${receipt} for ${r.reference}`,
        },
      ];
      if (r.fee_cents > 0) {
        entries.push({
          debitCode: `USER_PENDING:${r.user_id}`,
          creditCode: 'PLATFORM_REFUND_FEE_REVENUE',
          amountCents: r.fee_cents,
          memo: `10% refund processing fee for ${r.reference}`,
        });

        db.prepare(`
          INSERT INTO fees (id, reference, user_id, fee_type, source_type, source_id, amount_cents, rate_bps, created_at)
          VALUES (?, ?, ?, 'REFUND_PROCESSING_FEE', 'refund', ?, ?, ?, ?)
        `).run(createUuid(), generateReference('FEE'), r.user_id, r.id, r.fee_cents, r.fee_bps_applied, now);
      }

      postLedgerTransaction(db, {
        userId: r.user_id,
        type: 'REFUND_SETTLEMENT',
        status: 'COMPLETED',
        amountCents: r.original_amount_cents,
        feeCents: r.fee_cents,
        netCents: r.net_refund_cents,
        description: `Refund completed ${r.reference} (Ref: ${receipt})`,
        idempotencyKey: `rfd_complete:${r.id}`,
        metadata: { refundId: r.id, mpesaReceipt: receipt },
        entries,
      });

      db.prepare(`
        UPDATE wallets
        SET pending_cents = pending_cents - ?, updated_at = ?
        WHERE user_id = ? AND pending_cents >= ?
      `).run(r.original_amount_cents, now, r.user_id, r.original_amount_cents);

      dispatchNotification(db, {
        userId: r.user_id,
        category: 'REFUND',
        title: 'Refund Completed',
        message: `Refund ${r.reference} completed. Original: ${formatKES(r.original_amount_cents)}, 10% processing fee: ${formatKES(r.fee_cents)}, Net refunded: ${formatKES(r.net_refund_cents)} (Ref: ${receipt}).`,
        channels: ['IN_APP', 'EMAIL', 'SMS'],
      });
    } else if (
      params.nextStatus === REFUND_STATUSES.REJECTED ||
      params.nextStatus === REFUND_STATUSES.FAILED
    ) {
      const notes = params.reviewNotes || `Refund ${params.nextStatus.toLowerCase()}`;
      db.prepare(`
        UPDATE refunds
        SET status = ?, reviewed_by = ?, review_notes = ?, completed_at = ?, updated_at = ?
        WHERE id = ?
      `).run(params.nextStatus, params.actorUserId, notes, now, now, r.id);

      postLedgerTransaction(db, {
        userId: r.user_id,
        type: 'REVERSAL',
        status: 'COMPLETED',
        amountCents: r.original_amount_cents,
        netCents: r.original_amount_cents,
        description: `Released reserved funds for ${params.nextStatus.toLowerCase()} refund ${r.reference}`,
        idempotencyKey: `rfd_release:${r.id}`,
        entries: [
          {
            debitCode: `USER_PENDING:${r.user_id}`,
            creditCode: `USER_AVAILABLE:${r.user_id}`,
            amountCents: r.original_amount_cents,
            memo: `Refund reservation released (${notes})`,
          },
        ],
      });

      db.prepare(`
        UPDATE wallets
        SET pending_cents = pending_cents - ?,
            available_cents = available_cents + ?,
            updated_at = ?
        WHERE user_id = ? AND pending_cents >= ?
      `).run(r.original_amount_cents, r.original_amount_cents, now, r.user_id, r.original_amount_cents);

      dispatchNotification(db, {
        userId: r.user_id,
        category: 'REFUND',
        title: `Refund ${params.nextStatus === REFUND_STATUSES.REJECTED ? 'Rejected' : 'Failed'}`,
        message: `Refund ${r.reference} was ${params.nextStatus.toLowerCase()}: ${notes}. Funds returned to your available wallet.`,
        channels: ['IN_APP', 'EMAIL'],
      });
    }

    writeAuditLog(db, {
      actorUserId: params.actorUserId,
      actorRole: params.actorRole,
      action: `REFUND_${params.nextStatus}`,
      entityType: 'refund',
      entityId: r.id,
      previousValue: { status: r.status },
      newValue: { status: params.nextStatus, notes: params.reviewNotes },
      ipAddress: params.ipAddress,
    });

    return db.prepare('SELECT * FROM refunds WHERE id = ?').get(r.id);
  })();
}

export function distributeInvestmentReturn(
  db: Database.Database,
  params: {
    investmentId: string;
    grossReturnCents: number;
    returnPeriod: string;
    maturePrincipal?: boolean;
    actorUserId: string;
    actorRole: string;
    ipAddress?: string;
  }
) {
  return db.transaction(() => {
    const inv = db
      .prepare(`
        SELECT i.*, p.name as product_name, p.management_fee_bps
        FROM investments i
        JOIN investment_products p ON p.id = i.product_id
        WHERE i.id = ?
      `)
      .get(params.investmentId) as
      | {
          id: string;
          reference: string;
          user_id: string;
          product_id: string;
          product_name: string;
          principal_cents: number;
          status: string;
        }
      | undefined;

    if (!inv) throw new Error('Investment not found');
    if (inv.status !== 'ACTIVE') throw new Error('Only active investments can receive return payouts');

    ensureUserFinancialAccounts(db, inv.user_id);
    const now = new Date().toISOString();
    const returnId = createUuid();
    const reference = generateReference('RET');

    db.prepare(`
      INSERT INTO returns (
        id, reference, investment_id, user_id, product_id, gross_return_cents,
        fee_cents, net_return_cents, return_period, status, scheduled_for,
        approved_by, paid_at, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?, 'PAID', ?, ?, ?, ?)
    `).run(
      returnId,
      reference,
      inv.id,
      inv.user_id,
      inv.product_id,
      params.grossReturnCents,
      params.grossReturnCents,
      params.returnPeriod,
      now.slice(0, 10),
      params.actorUserId,
      now,
      now
    );

    const entries: PostTransactionParams['entries'] = [
      {
        debitCode: 'PLATFORM_YIELD_RESERVE',
        creditCode: `USER_AVAILABLE:${inv.user_id}`,
        amountCents: params.grossReturnCents,
        memo: `Return payout (${params.returnPeriod}) for ${inv.product_name}`,
      },
    ];

    if (params.maturePrincipal) {
      entries.push({
        debitCode: `USER_INVESTED:${inv.user_id}`,
        creditCode: `USER_AVAILABLE:${inv.user_id}`,
        amountCents: inv.principal_cents,
        memo: `Principal maturity settlement for ${inv.reference}`,
      });
    }

    postLedgerTransaction(db, {
      userId: inv.user_id,
      type: 'RETURN_PAYOUT',
      status: 'COMPLETED',
      amountCents: params.grossReturnCents + (params.maturePrincipal ? inv.principal_cents : 0),
      netCents: params.grossReturnCents + (params.maturePrincipal ? inv.principal_cents : 0),
      description: `Investment return payout (${params.returnPeriod}) for ${inv.reference}`,
      idempotencyKey: `ret_pay:${returnId}`,
      entries,
    });

    if (params.maturePrincipal) {
      db.prepare(`
        UPDATE investments
        SET realized_return_cents = realized_return_cents + ?, status = 'COMPLETED'
        WHERE id = ?
      `).run(params.grossReturnCents, inv.id);

      db.prepare(`
        UPDATE wallets
        SET available_cents = available_cents + ?,
            invested_cents = invested_cents - ?,
            total_returns_cents = total_returns_cents + ?,
            updated_at = ?
        WHERE user_id = ? AND invested_cents >= ?
      `).run(
        params.grossReturnCents + inv.principal_cents,
        inv.principal_cents,
        params.grossReturnCents,
        now,
        inv.user_id,
        inv.principal_cents
      );
    } else {
      db.prepare(`
        UPDATE investments
        SET realized_return_cents = realized_return_cents + ?
        WHERE id = ?
      `).run(params.grossReturnCents, inv.id);

      db.prepare(`
        UPDATE wallets
        SET available_cents = available_cents + ?,
            total_returns_cents = total_returns_cents + ?,
            updated_at = ?
        WHERE user_id = ?
      `).run(params.grossReturnCents, params.grossReturnCents, now, inv.user_id);
    }

    dispatchNotification(db, {
      userId: inv.user_id,
      category: 'RETURN',
      title: 'Investment Return Credited',
      message: `${formatKES(params.grossReturnCents)} (${params.returnPeriod}) from ${inv.product_name} has been credited to your KES wallet.${params.maturePrincipal ? ` Principal ${formatKES(inv.principal_cents)} also settled at maturity.` : ''}`,
      channels: ['IN_APP', 'EMAIL', 'SMS'],
    });

    writeAuditLog(db, {
      actorUserId: params.actorUserId,
      actorRole: params.actorRole,
      action: 'RETURN_DISTRIBUTED',
      entityType: 'return',
      entityId: returnId,
      newValue: {
        investmentId: inv.id,
        grossReturnCents: params.grossReturnCents,
        maturePrincipal: Boolean(params.maturePrincipal),
      },
      ipAddress: params.ipAddress,
    });

    return db.prepare('SELECT * FROM returns WHERE id = ?').get(returnId);
  })();
}

export function runFinancialReconciliation(db: Database.Database): {
  balanced: boolean;
  totalLedgerDebitsCents: number;
  totalLedgerCreditsCents: number;
  assetsPlusExpensesCents: number;
  liabilitiesPlusRevenueCents: number;
  walletMismatches: Array<{ userId: string; issue: string }>;
  checkedAt: string;
} {
  const entriesSum = db
    .prepare('SELECT COALESCE(SUM(amount_cents), 0) as total FROM ledger_entries')
    .get() as { total: number };

  const accounts = db
    .prepare('SELECT id, code, account_type, user_id, balance_cents FROM ledger_accounts')
    .all() as Array<{
    id: string;
    code: string;
    account_type: string;
    user_id: string | null;
    balance_cents: number;
  }>;

  let assetsPlusExpensesCents = 0;
  let liabilitiesPlusRevenueCents = 0;

  for (const acct of accounts) {
    if (acct.account_type === 'ASSET' || acct.account_type === 'EXPENSE') {
      assetsPlusExpensesCents += acct.balance_cents;
    } else {
      liabilitiesPlusRevenueCents += acct.balance_cents;
    }
  }

  const wallets = db
    .prepare('SELECT user_id, available_cents, pending_cents, invested_cents FROM wallets')
    .all() as Array<{
    user_id: string;
    available_cents: number;
    pending_cents: number;
    invested_cents: number;
  }>;

  const acctByCode = new Map(accounts.map((a) => [a.code, a.balance_cents]));
  const walletMismatches: Array<{ userId: string; issue: string }> = [];

  for (const w of wallets) {
    const availLedger = acctByCode.get(`USER_AVAILABLE:${w.user_id}`) ?? 0;
    const pendLedger = acctByCode.get(`USER_PENDING:${w.user_id}`) ?? 0;
    const invLedger = acctByCode.get(`USER_INVESTED:${w.user_id}`) ?? 0;

    if (
      w.available_cents !== availLedger ||
      w.pending_cents !== pendLedger ||
      w.invested_cents !== invLedger
    ) {
      walletMismatches.push({
        userId: w.user_id,
        issue: `Wallet (${w.available_cents}/${w.pending_cents}/${w.invested_cents}) != Ledger (${availLedger}/${pendLedger}/${invLedger})`,
      });
    }
  }

  return {
    balanced:
      assetsPlusExpensesCents === liabilitiesPlusRevenueCents && walletMismatches.length === 0,
    totalLedgerDebitsCents: entriesSum.total,
    totalLedgerCreditsCents: entriesSum.total,
    assetsPlusExpensesCents,
    liabilitiesPlusRevenueCents,
    walletMismatches,
    checkedAt: new Date().toISOString(),
  };
}

export function scanWithdrawalSlaDeadlines(db: Database.Database): {
  approachingProcessing: number;
  overdueProcessing: number;
  approachingDelivery: number;
  overdueDelivery: number;
} {
  const nowMs = Date.now();
  const sixHoursMs = 6 * 3600 * 1000;
  const threeHoursMs = 3 * 3600 * 1000;

  const openWithdrawals = db
    .prepare(`
      SELECT id, reference, user_id, status, processing_deadline_at, delivery_deadline_at
      FROM withdrawals
      WHERE status IN ('REQUEST_SUBMITTED', 'UNDER_REVIEW', 'PROCESSING', 'APPROVED', 'PAYMENT_INITIATED')
    `)
    .all() as Array<{
    id: string;
    reference: string;
    user_id: string;
    status: string;
    processing_deadline_at: string;
    delivery_deadline_at: string | null;
  }>;

  let approachingProcessing = 0;
  let overdueProcessing = 0;
  let approachingDelivery = 0;
  let overdueDelivery = 0;

  for (const w of openWithdrawals) {
    if (
      w.status === WITHDRAWAL_STATUSES.REQUEST_SUBMITTED ||
      w.status === WITHDRAWAL_STATUSES.UNDER_REVIEW ||
      w.status === WITHDRAWAL_STATUSES.PROCESSING
    ) {
      const deadlineMs = new Date(w.processing_deadline_at).getTime();
      if (nowMs > deadlineMs) {
        overdueProcessing++;
      } else if (deadlineMs - nowMs <= sixHoursMs) {
        approachingProcessing++;
      }
    } else if (
      (w.status === WITHDRAWAL_STATUSES.APPROVED ||
        w.status === WITHDRAWAL_STATUSES.PAYMENT_INITIATED) &&
      w.delivery_deadline_at
    ) {
      const deliveryMs = new Date(w.delivery_deadline_at).getTime();
      if (nowMs > deliveryMs) {
        overdueDelivery++;
      } else if (deliveryMs - nowMs <= threeHoursMs) {
        approachingDelivery++;
      }
    }
  }

  return {
    approachingProcessing,
    overdueProcessing,
    approachingDelivery,
    overdueDelivery,
  };
}
