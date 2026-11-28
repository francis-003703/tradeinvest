import Database from 'better-sqlite3';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  ACCOUNT_STATUSES,
  WITHDRAWAL_STATUSES,
  calculateRefundBreakdown,
  calculateWithdrawalBreakdown,
  computeDeliveryDeadline,
  computeWithdrawalDeadlines,
  formatKES,
  kesToCents,
  normalizeKenyanPhone,
} from '../src/shared/finance.ts';
import { createApp } from '../server/app.ts';
import { runMigrations } from '../server/db.ts';
import {
  creditConfirmedDeposit,
  distributeInvestmentReturn,
  ensureUserFinancialAccounts,
  executeInvestment,
  requestRefund,
  requestWithdrawal,
  runFinancialReconciliation,
  transitionRefundStatus,
  transitionWithdrawalStatus,
} from '../server/finance.ts';
import {
  buildSandboxStkCallback,
  getMpesaStkPushEndpoint,
  initiateMpesaStkPush,
  verifyMpesaCallbackSignature,
} from '../server/mpesa.ts';
import { createUuid } from '../server/db.ts';
import { hashPassword } from '../server/crypto.ts';

// Helper to initialize an isolated in-memory SQLite DB with full Trade Invest schema & seed data
function createTestDb(): Database.Database {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  runMigrations(db);
  // Seed minimal core accounts & settings using db.ts seed logic via getDb or direct inserts
  const now = new Date().toISOString();
  const settings = [
    ['withdrawal_fee_bps', '1000', '10% withdrawal fee'],
    ['refund_fee_bps', '1000', '10% refund fee'],
    ['withdrawal_processing_hours', '24', '24h Stage 1'],
    ['withdrawal_delivery_hours', '12', '12h Stage 2'],
    ['primary_currency', 'KES', 'KES'],
    ['mpesa_till_number', '3290355', 'Buy Goods Till 3290355'],
    ['mpesa_transaction_type', 'CustomerBuyGoodsOnline', 'Buy Goods STK Push'],
  ];
  for (const [k, v, d] of settings) {
    db.prepare(
      'INSERT INTO system_settings (key, value, description, updated_at) VALUES (?, ?, ?, ?)'
    ).run(k, v, d, now);
  }
  const accts = [
    ['MPESA_CLEARING_ASSET', 'M-Pesa Clearing', 'ASSET'],
    ['PLATFORM_INVESTMENT_POOL', 'Investment Pool', 'ASSET'],
    ['PLATFORM_WITHDRAWAL_FEE_REVENUE', 'Withdrawal Fee Revenue', 'REVENUE'],
    ['PLATFORM_REFUND_FEE_REVENUE', 'Refund Fee Revenue', 'REVENUE'],
    ['PLATFORM_YIELD_RESERVE', 'Yield Reserve', 'EXPENSE'],
  ];
  for (const [code, name, type] of accts) {
    db.prepare(
      'INSERT INTO ledger_accounts (id, code, name, account_type, balance_cents, created_at) VALUES (?, ?, ?, ?, 0, ?)'
    ).run(`acct_${code}`, code, name, type, now);
  }
  db.prepare(`
    INSERT INTO investment_products (
      id, slug, name, category, description, min_amount_cents, max_amount_cents,
      duration_days, expected_return_bps, return_type, risk_level, payment_frequency,
      maturity_date, management_fee_bps, status, terms_text, risk_disclosure,
      regulatory_note, created_at, updated_at
    ) VALUES (
      'prod_test_tbill', 'test-tbill', 'Kenya 91-Day T-Bill', 'Fixed Income',
      'Test treasury pool', 100000, 100000000, 91, 1480, 'GUARANTEED', 'LOW',
      'At Maturity', '2027-03-01', 50, 'OPEN', 'Terms', 'Risks', 'CMA', ?, ?
    )
  `).run(now, now);
  return db;
}

describe('Trade Invest — KES Financial Calculations & Policies', () => {
  it('formats Kenyan Shillings (KES / KSh) accurately', () => {
    expect(formatKES(1_000_000)).toBe('KSh 10,000.00');
    expect(formatKES(900_000)).toBe('KSh 9,000.00');
    expect(kesToCents(10000)).toBe(1_000_000);
  });

  it('calculates mandatory 10% withdrawal fee accurately (KSh 10,000 -> KSh 1,000 fee + KSh 9,000 net)', () => {
    const breakdown = calculateWithdrawalBreakdown(kesToCents(10000), 1000);
    expect(breakdown.requestedCents).toBe(1_000_000);
    expect(breakdown.feePercent).toBe(10);
    expect(breakdown.feeCents).toBe(100_000);
    expect(breakdown.netCents).toBe(900_000);
  });

  it('calculates mandatory 10% refund processing fee accurately (KSh 10,000 -> KSh 1,000 fee + KSh 9,000 net)', () => {
    const breakdown = calculateRefundBreakdown(kesToCents(10000), 1000);
    expect(breakdown.requestedCents).toBe(1_000_000);
    expect(breakdown.feePercent).toBe(10);
    expect(breakdown.feeCents).toBe(100_000);
    expect(breakdown.netCents).toBe(900_000);
  });

  it('enforces 24h processing + 12h M-Pesa delivery deadlines (36h total)', () => {
    const start = '2026-11-26T10:00:00.000Z';
    const d = computeWithdrawalDeadlines(start, 24, 12);
    expect(d.processingDeadlineAt).toBe('2026-11-27T10:00:00.000Z');
    expect(d.projectedTotalDeadlineAt).toBe('2026-11-27T22:00:00.000Z');
    expect(computeDeliveryDeadline('2026-11-27T08:00:00.000Z', 12)).toBe(
      '2026-11-27T20:00:00.000Z'
    );
  });

  it('validates and normalizes Kenyan Safaricom phone numbers', () => {
    expect(normalizeKenyanPhone('0712345678')).toBe('254712345678');
    expect(normalizeKenyanPhone('+254712345678')).toBe('254712345678');
    expect(normalizeKenyanPhone('0112345678')).toBe('254112345678');
    expect(normalizeKenyanPhone('12345')).toBeNull();
  });
});

describe('Trade Invest — End-to-End Double-Entry Ledger, M-Pesa, Investments, Withdrawals & Refunds', () => {
  let db: Database.Database;
  let investorId: string;
  let adminId: string;
  let serverUrl: string;
  let httpServer: ReturnType<ReturnType<typeof createApp>['listen']>;

  beforeAll(async () => {
    db = createTestDb();
    const now = new Date().toISOString();
    investorId = createUuid();
    adminId = createUuid();

    db.prepare(`
      INSERT INTO users (id, email, phone, password_hash, role, status, email_verified, phone_verified, created_at, updated_at)
      VALUES (?, 'wanjiku@tradeinvest.co.ke', '254712345678', ?, 'INVESTOR', 'PENDING_VERIFICATION', 1, 1, ?, ?)
    `).run(investorId, hashPassword('InvestorPass123!'), now, now);
    ensureUserFinancialAccounts(db, investorId);

    db.prepare(`
      INSERT INTO users (id, email, phone, password_hash, role, status, email_verified, phone_verified, created_at, updated_at)
      VALUES (?, 'admin@tradeinvest.co.ke', '254700000001', ?, 'SUPER_ADMINISTRATOR', 'VERIFIED', 1, 1, ?, ?)
    `).run(adminId, hashPassword('AdminPass123!'), now, now);
    ensureUserFinancialAccounts(db, adminId);

    const app = createApp(db);
    await new Promise<void>((resolve) => {
      httpServer = app.listen(0, '127.0.0.1', () => {
        const addr = httpServer.address() as { port: number };
        serverUrl = `http://127.0.0.1:${addr.port}`;
        resolve();
      });
    });
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    db.close();
  });

  it('processes M-Pesa deposit callback idempotently and handles failed STK callbacks', () => {
    const depId1 = createUuid();
    const depId2 = createUuid();
    const now = new Date().toISOString();

    db.prepare(`
      INSERT INTO deposits (id, reference, user_id, phone_number, amount_cents, checkout_request_id, merchant_request_id, status, idempotency_key, created_at)
      VALUES (?, 'DEP-001', ?, '254712345678', 2500000, 'ws_CO_OK_1', 'MR_1', 'PENDING', 'idem_dep_1', ?)
    `).run(depId1, investorId, now);

    db.prepare(`
      INSERT INTO deposits (id, reference, user_id, phone_number, amount_cents, checkout_request_id, merchant_request_id, status, idempotency_key, created_at)
      VALUES (?, 'DEP-002', ?, '254712345678', 1000000, 'ws_CO_FAIL_2', 'MR_2', 'PENDING', 'idem_dep_2', ?)
    `).run(depId2, investorId, now);

    const okBuilt = buildSandboxStkCallback({
      merchantRequestId: 'MR_1',
      checkoutRequestId: 'ws_CO_OK_1',
      outcome: 'SUCCESS',
      amountKes: 25000,
      phone: '254712345678',
    });
    expect(verifyMpesaCallbackSignature(okBuilt.raw, okBuilt.signature)).toBe(true);

    const res1 = creditConfirmedDeposit(db, {
      checkoutRequestId: 'ws_CO_OK_1',
      mpesaReceiptNumber: okBuilt.mpesaReceipt,
      resultCode: 0,
      resultDesc: 'Success',
      rawPayload: okBuilt.raw,
      signatureValid: true,
    });
    expect(res1.status).toBe('COMPLETED');

    // Duplicate callback must not double-credit
    const resDup = creditConfirmedDeposit(db, {
      checkoutRequestId: 'ws_CO_OK_1',
      mpesaReceiptNumber: okBuilt.mpesaReceipt,
      resultCode: 0,
      resultDesc: 'Success',
      rawPayload: okBuilt.raw,
      signatureValid: true,
    });
    expect(resDup.status).toBe('ALREADY_PROCESSED');

    // Failed callback
    const failRes = creditConfirmedDeposit(db, {
      checkoutRequestId: 'ws_CO_FAIL_2',
      mpesaReceiptNumber: '',
      resultCode: 1032,
      resultDesc: 'Request cancelled by user',
      rawPayload: '{}',
      signatureValid: true,
    });
    expect(failRes.status).toBe('FAILED');

    const wallet = db
      .prepare('SELECT available_cents FROM wallets WHERE user_id = ?')
      .get(investorId) as { available_cents: number };
    expect(wallet.available_cents).toBe(2_500_000); // KSh 25,000.00
    expect(runFinancialReconciliation(db).balanced).toBe(true);
  });

  it('prevents duplicate investments with same idempotencyKey and distributes returns cleanly', () => {
    const inv1 = executeInvestment(db, {
      userId: investorId,
      productId: 'prod_test_tbill',
      amountCents: 1_000_000, // KSh 10,000
      idempotencyKey: 'idem_inv_unique_1',
    });
    expect(inv1.duplicate).toBe(false);

    const invDup = executeInvestment(db, {
      userId: investorId,
      productId: 'prod_test_tbill',
      amountCents: 1_000_000,
      idempotencyKey: 'idem_inv_unique_1',
    });
    expect(invDup.duplicate).toBe(true);
    expect(invDup.investmentId).toBe(inv1.investmentId);

    // Distribute return & mature principal
    distributeInvestmentReturn(db, {
      investmentId: inv1.investmentId,
      grossReturnCents: 36_900, // KSh 369.00
      returnPeriod: '91-Day Maturity',
      maturePrincipal: true,
      actorUserId: adminId,
      actorRole: 'SUPER_ADMINISTRATOR',
    });

    const wallet = db
      .prepare('SELECT available_cents, invested_cents FROM wallets WHERE user_id = ?')
      .get(investorId) as { available_cents: number; invested_cents: number };
    expect(wallet.invested_cents).toBe(0);
    expect(wallet.available_cents).toBe(2_536_900); // KSh 25,369.00
    expect(runFinancialReconciliation(db).balanced).toBe(true);
  });

  it('blocks unverified withdrawal, approves verified withdrawal with single 10% fee, and reverses failed payouts', () => {
    // Unverified investor must be blocked
    expect(() =>
      requestWithdrawal(db, {
        userId: investorId,
        requestedCents: 1_000_000,
        mpesaNumber: '254712345678',
        idempotencyKey: 'idem_wdl_unverified',
      })
    ).toThrow(/Only verified investors/);

    // Verify investor KYC
    db.prepare('UPDATE users SET status = ? WHERE id = ?').run(ACCOUNT_STATUSES.VERIFIED, investorId);

    // 1. Successful withdrawal of KSh 10,000 -> KSh 1,000 fee + KSh 9,000 net
    const w1 = requestWithdrawal(db, {
      userId: investorId,
      requestedCents: 1_000_000,
      mpesaNumber: '254712345678',
      idempotencyKey: 'idem_wdl_1',
    });
    expect(w1.withdrawal.fee_cents).toBe(100_000);
    expect(w1.withdrawal.net_cents).toBe(900_000);

    transitionWithdrawalStatus(db, {
      withdrawalId: String(w1.withdrawal.id),
      nextStatus: WITHDRAWAL_STATUSES.APPROVED,
      actorUserId: adminId,
      actorRole: 'SUPER_ADMINISTRATOR',
    });

    // Cannot approve twice or deduct fee twice
    expect(() =>
      transitionWithdrawalStatus(db, {
        withdrawalId: String(w1.withdrawal.id),
        nextStatus: WITHDRAWAL_STATUSES.APPROVED,
        actorUserId: adminId,
        actorRole: 'SUPER_ADMINISTRATOR',
      })
    ).toThrow(/Invalid withdrawal status transition/);

    transitionWithdrawalStatus(db, {
      withdrawalId: String(w1.withdrawal.id),
      nextStatus: WITHDRAWAL_STATUSES.PAID_SUCCESSFULLY,
      actorUserId: adminId,
      actorRole: 'SUPER_ADMINISTRATOR',
      mpesaTransactionRef: 'MPESA_B2C_001',
    });

    // 2. Approved withdrawal that fails during M-Pesa delivery -> must reverse net AND 10% fee
    const w2 = requestWithdrawal(db, {
      userId: investorId,
      requestedCents: 500_000, // KSh 5,000
      mpesaNumber: '254712345678',
      idempotencyKey: 'idem_wdl_2',
    });
    transitionWithdrawalStatus(db, {
      withdrawalId: String(w2.withdrawal.id),
      nextStatus: WITHDRAWAL_STATUSES.APPROVED,
      actorUserId: adminId,
      actorRole: 'SUPER_ADMINISTRATOR',
    });
    transitionWithdrawalStatus(db, {
      withdrawalId: String(w2.withdrawal.id),
      nextStatus: WITHDRAWAL_STATUSES.FAILED,
      actorUserId: adminId,
      actorRole: 'SUPER_ADMINISTRATOR',
      reason: 'Safaricom B2C subscriber unreachable',
    });

    const walletAfterFail = db
      .prepare('SELECT available_cents, pending_cents FROM wallets WHERE user_id = ?')
      .get(investorId) as { available_cents: number; pending_cents: number };
    expect(walletAfterFail.pending_cents).toBe(0);
    // 2,536,900 - 1,000,000 (w1 paid) = 1,536,900 (w2 fully restored!)
    expect(walletAfterFail.available_cents).toBe(1_536_900);
    expect(runFinancialReconciliation(db).balanced).toBe(true);
  });

  it('processes deposit refund with 10% processing fee, prevents duplicate refunds, and reconciles ledger', () => {
    const depId3 = createUuid();
    const now = new Date().toISOString();
    db.prepare(`
      INSERT INTO deposits (id, reference, user_id, phone_number, amount_cents, checkout_request_id, merchant_request_id, status, idempotency_key, created_at)
      VALUES (?, 'DEP-003', ?, '254712345678', 1000000, 'ws_CO_OK_3', 'MR_3', 'COMPLETED', 'idem_dep_3', ?)
    `).run(depId3, investorId, now);
    // Use credit function on a fresh PENDING deposit so ledger stays balanced
    const depId4 = createUuid();
    db.prepare(`
      INSERT INTO deposits (id, reference, user_id, phone_number, amount_cents, checkout_request_id, merchant_request_id, status, idempotency_key, created_at)
      VALUES (?, 'DEP-004', ?, '254712345678', 1000000, 'ws_CO_OK_4', 'MR_4', 'PENDING', 'idem_dep_4', ?)
    `).run(depId4, investorId, now);

    creditConfirmedDeposit(db, {
      checkoutRequestId: 'ws_CO_OK_4',
      mpesaReceiptNumber: 'MPESA_RFD_SRC',
      resultCode: 0,
      resultDesc: 'Success',
      rawPayload: '{}',
      signatureValid: true,
    });

    const r1 = requestRefund(db, {
      userId: investorId,
      depositId: depId4,
      reason: 'Accidental duplicate payment',
      idempotencyKey: 'idem_rfd_1',
    });
    expect(r1.refund.fee_cents).toBe(100_000); // 10% of 10,000
    expect(r1.refund.net_refund_cents).toBe(900_000); // 9,000 net

    // Prevent duplicate refund for same deposit
    expect(() =>
      requestRefund(db, {
        userId: investorId,
        depositId: depId4,
        reason: 'Second attempt',
        idempotencyKey: 'idem_rfd_2',
      })
    ).toThrow(/already exists/);

    transitionRefundStatus(db, {
      refundId: String(r1.refund.id),
      nextStatus: 'APPROVED',
      actorUserId: adminId,
      actorRole: 'SUPER_ADMINISTRATOR',
    });
    transitionRefundStatus(db, {
      refundId: String(r1.refund.id),
      nextStatus: 'COMPLETED',
      actorUserId: adminId,
      actorRole: 'SUPER_ADMINISTRATOR',
    });

    const rec = runFinancialReconciliation(db);
    expect(rec.balanced).toBe(true);
    expect(rec.walletMismatches).toHaveLength(0);
  });

  it('enforces RBAC security on admin routes via HTTP', async () => {
    const loginRes = await fetch(`${serverUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: 'wanjiku@tradeinvest.co.ke',
        password: 'InvestorPass123!',
      }),
    });
    expect(loginRes.status).toBe(200);
    const { token } = (await loginRes.json()) as { token: string };

    // Investor blocked from admin overview
    const adminBlocked = await fetch(`${serverUrl}/api/admin/overview`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(adminBlocked.status).toBe(403);

    // Unauthenticated blocked from dashboard
    const unauth = await fetch(`${serverUrl}/api/investor/dashboard`);
    expect(unauth.status).toBe(401);
  });

  it('routes M-Pesa deposits to Till 3290355 (CustomerBuyGoodsOnline) and verifies manual Till submissions', async () => {
    const pubRes = await fetch(`${serverUrl}/api/config/public`);
    expect(pubRes.status).toBe(200);
    const pubCfg = (await pubRes.json()) as {
      mpesaTillNumber: string;
      mpesaTransactionType: string;
    };
    expect(pubCfg.mpesaTillNumber).toBe('3290355');
    expect(pubCfg.mpesaTransactionType).toBe('CustomerBuyGoodsOnline');

    const stk = await initiateMpesaStkPush({
      phone: '0712345678',
      amountCents: kesToCents(2000),
      accountReference: 'DEP-TILL',
      callbackUrl: 'http://127.0.0.1:3000/api/mpesa/callback',
    });
    expect(stk.tillNumber).toBe('3290355');
    expect(stk.transactionType).toBe('CustomerBuyGoodsOnline');
    expect(stk.customerMessage).toContain('Till 3290355');

    // Investor submits manual Till 3290355 confirmation code -> stays PENDING until admin confirms
    const invLogin = await fetch(`${serverUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: 'wanjiku@tradeinvest.co.ke',
        password: 'InvestorPass123!',
      }),
    });
    const { token: invToken } = (await invLogin.json()) as { token: string };

    const manualRes = await fetch(`${serverUrl}/api/deposits/till-manual`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${invToken}`,
      },
      body: JSON.stringify({
        amountKes: 5000,
        phone: '0712345678',
        mpesaCode: 'UBK7TILL329',
        idempotencyKey: 'idem_manual_till_1',
      }),
    });
    expect(manualRes.status).toBe(201);
    const manualBody = (await manualRes.json()) as {
      tillNumber: string;
      deposit: { id: string; status: string; till_number: string };
    };
    expect(manualBody.tillNumber).toBe('3290355');
    expect(manualBody.deposit.till_number).toBe('3290355');
    expect(manualBody.deposit.status).toBe('PENDING');

    // Investor must NOT be able to self-confirm manual Till deposit via sandbox-simulate
    const selfSimRes = await fetch(
      `${serverUrl}/api/deposits/${manualBody.deposit.id}/sandbox-simulate`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${invToken}`,
        },
        body: JSON.stringify({ outcome: 'SUCCESS' }),
      }
    );
    expect(selfSimRes.status).toBe(403);

    // Duplicate M-Pesa confirmation code must be blocked with 409
    const dupCodeRes = await fetch(`${serverUrl}/api/deposits/till-manual`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${invToken}`,
      },
      body: JSON.stringify({
        amountKes: 5000,
        phone: '0712345678',
        mpesaCode: 'UBK7TILL329',
        idempotencyKey: 'idem_manual_till_dup',
      }),
    });
    expect(dupCodeRes.status).toBe(409);

    // Admin verifies Till deposit and credits wallet
    const adminLogin = await fetch(`${serverUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: 'admin@tradeinvest.co.ke',
        password: 'AdminPass123!',
      }),
    });
    const { token: adminToken } = (await adminLogin.json()) as { token: string };

    const confirmRes = await fetch(
      `${serverUrl}/api/admin/deposits/${manualBody.deposit.id}/confirm-till`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${adminToken}`,
        },
        body: JSON.stringify({ decision: 'CONFIRMED' }),
      }
    );
    expect(confirmRes.status).toBe(200);
    const confirmBody = (await confirmRes.json()) as { deposit: { status: string } };
    expect(confirmBody.deposit.status).toBe('COMPLETED');
    expect(runFinancialReconciliation(db).balanced).toBe(true);
  });

  it('handles First-Run Admin Setup passcode verification without proxy-intercepted 403', async () => {
    const prevPass = process.env.ADMIN_BOOTSTRAP_PASSCODE;
    process.env.ADMIN_BOOTSTRAP_PASSCODE = 'SecretBootstrap2026';
    try {
      const badRes = await fetch(`${serverUrl}/api/auth/first-run-setup`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          fullName: 'Another Admin',
          email: 'otheradmin@tradeinvest.co.ke',
          phone: '0799888777',
          password: 'AdminPassword123!',
          passcode: 'wrong-passcode',
        }),
      });
      expect(badRes.status).toBe(401);
      const badBody = (await badRes.json()) as { error: string };
      expect(badBody.error).toContain('Invalid Server Bootstrap Passcode');

      // With valid passcode, already-claimed admin returns 409 lock
      const lockedRes = await fetch(`${serverUrl}/api/auth/first-run-setup`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          fullName: 'Another Admin',
          email: 'otheradmin@tradeinvest.co.ke',
          phone: '0799888777',
          password: 'AdminPassword123!',
          passcode: ' SecretBootstrap2026 ',
        }),
      });
      expect(lockedRes.status).toBe(409);
    } finally {
      if (prevPass === undefined) {
        delete process.env.ADMIN_BOOTSTRAP_PASSCODE;
      } else {
        process.env.ADMIN_BOOTSTRAP_PASSCODE = prevPass;
      }
    }
  });

  it('calls https://sandbox.safaricom.co.ke/mpesa/stkpush/v1/processrequest in Daraja sandbox mode and validates signed callback URLs', async () => {
    const prevEnv = {
      MPESA_ENV: process.env.MPESA_ENV,
      MPESA_CONSUMER_KEY: process.env.MPESA_CONSUMER_KEY,
      MPESA_CONSUMER_SECRET: process.env.MPESA_CONSUMER_SECRET,
      MPESA_PASSKEY: process.env.MPESA_PASSKEY,
      MPESA_SHORTCODE: process.env.MPESA_SHORTCODE,
    };
    const origFetch = globalThis.fetch;

    process.env.MPESA_ENV = 'sandbox';
    process.env.MPESA_CONSUMER_KEY = 'sandbox_key_123';
    process.env.MPESA_CONSUMER_SECRET = 'sandbox_secret_456';
    process.env.MPESA_PASSKEY = 'sandbox_passkey_789';
    process.env.MPESA_SHORTCODE = '174379';

    expect(getMpesaStkPushEndpoint()).toBe(
      'https://sandbox.safaricom.co.ke/mpesa/stkpush/v1/processrequest'
    );

    let capturedCallbackUrl = '';
    let calledStkEndpoint = '';
    let stkBodyParsed: Record<string, unknown> = {};

    try {
      const invLogin = await origFetch(`${serverUrl}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email: 'wanjiku@tradeinvest.co.ke',
          password: 'InvestorPass123!',
        }),
      });
      const { token: invToken } = (await invLogin.json()) as { token: string };

      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url === 'https://sandbox.safaricom.co.ke/oauth/v1/generate?grant_type=client_credentials') {
          return new Response(JSON.stringify({ access_token: 'daraja_test_token' }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        if (url === 'https://sandbox.safaricom.co.ke/mpesa/stkpush/v1/processrequest') {
          calledStkEndpoint = url;
          stkBodyParsed = JSON.parse(String(init?.body || '{}')) as Record<string, unknown>;
          capturedCallbackUrl = String(stkBodyParsed.CallBackURL || '');
          return new Response(
            JSON.stringify({
              MerchantRequestID: 'MR-DARAJA-SBX-1',
              CheckoutRequestID: 'ws_CO_DARAJA_SBX_001',
              ResponseCode: '0',
              ResponseDescription: 'Success. Request accepted for processing',
              CustomerMessage: 'Success. Request accepted for processing',
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        return origFetch(input, init);
      }) as typeof fetch;

      const stkRes = await origFetch(`${serverUrl}/api/deposits/stk-push`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${invToken}`,
        },
        body: JSON.stringify({
          amountKes: 2500,
          phone: '0712345678',
          idempotencyKey: 'idem_daraja_sbx_1',
        }),
      });

      expect(stkRes.status).toBe(201);
      const stkData = (await stkRes.json()) as {
        mode: string;
        darajaConnected: boolean;
        stkEndpoint: string;
        deposit: { id: string; reference: string };
      };
      expect(stkData.mode).toBe('SANDBOX');
      expect(stkData.darajaConnected).toBe(true);
      expect(stkData.stkEndpoint).toBe(
        'https://sandbox.safaricom.co.ke/mpesa/stkpush/v1/processrequest'
      );
      expect(calledStkEndpoint).toBe(
        'https://sandbox.safaricom.co.ke/mpesa/stkpush/v1/processrequest'
      );
      expect(stkBodyParsed.TransactionType).toBe('CustomerBuyGoodsOnline');
      expect(stkBodyParsed.BusinessShortCode).toBe('174379');
      expect(stkBodyParsed.PartyB).toBe('3290355');
      expect(capturedCallbackUrl).toContain('/api/mpesa/callback?ref=');
      expect(capturedCallbackUrl).toContain('&token=');

      // Local sandbox-simulate must be blocked while real Daraja credentials are active
      const blockedSim = await origFetch(
        `${serverUrl}/api/deposits/${stkData.deposit.id}/sandbox-simulate`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${invToken}`,
          },
          body: JSON.stringify({ outcome: 'SUCCESS' }),
        }
      );
      expect(blockedSim.status).toBe(403);

      // Forged callback without valid signature or token must be rejected with 401
      const forgedCb = await origFetch(`${serverUrl}/api/mpesa/callback`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          Body: {
            stkCallback: {
              MerchantRequestID: 'MR-DARAJA-SBX-1',
              CheckoutRequestID: 'ws_CO_DARAJA_SBX_001',
              ResultCode: 0,
              ResultDesc: 'Success',
            },
          },
        }),
      });
      expect(forgedCb.status).toBe(401);

      // Authentic callback hitting the exact signed CallBackURL path succeeds
      const cbPath = new URL(capturedCallbackUrl);
      const validCb = await origFetch(`${serverUrl}${cbPath.pathname}${cbPath.search}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          Body: {
            stkCallback: {
              MerchantRequestID: 'MR-DARAJA-SBX-1',
              CheckoutRequestID: 'ws_CO_DARAJA_SBX_001',
              ResultCode: 0,
              ResultDesc: 'The service request is processed successfully.',
              CallbackMetadata: {
                Item: [
                  { Name: 'Amount', Value: 2500 },
                  { Name: 'MpesaReceiptNumber', Value: 'SBX3290355OK' },
                  { Name: 'PhoneNumber', Value: '254712345678' },
                ],
              },
            },
          },
        }),
      });
      expect(validCb.status).toBe(200);
      const cbResult = (await validCb.json()) as { status: string };
      expect(cbResult.status).toBe('COMPLETED');
      expect(runFinancialReconciliation(db).balanced).toBe(true);
    } finally {
      globalThis.fetch = origFetch;
      for (const [k, v] of Object.entries(prevEnv)) {
        if (v === undefined) {
          delete process.env[k];
        } else {
          process.env[k] = v;
        }
      }
    }
  });

  it('reflects wallet balances immediately on investor dashboard after admin approval or denial', async () => {
    const invLogin = await fetch(`${serverUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: 'wanjiku@tradeinvest.co.ke',
        password: 'InvestorPass123!',
      }),
    });
    const { token: invToken } = (await invLogin.json()) as { token: string };

    const adminLogin = await fetch(`${serverUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: 'admin@tradeinvest.co.ke',
        password: 'AdminPass123!',
      }),
    });
    const { token: adminToken } = (await adminLogin.json()) as { token: string };

    const getDash = async () => {
      const res = await fetch(`${serverUrl}/api/investor/dashboard`, {
        headers: { Authorization: `Bearer ${invToken}` },
      });
      return (await res.json()) as {
        summary: {
          availableBalanceCents: number;
          pendingBalanceCents: number;
          pendingDepositsCents: number;
        };
      };
    };

    const startDash = await getDash();
    const startAvail = startDash.summary.availableBalanceCents;

    // 1. Submit deposit -> shows in pendingDepositsCents, NOT availableBalanceCents
    const dep1Res = await fetch(`${serverUrl}/api/deposits/till-manual`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${invToken}`,
      },
      body: JSON.stringify({
        amountKes: 4000,
        phone: '0712345678',
        mpesaCode: 'UBK8APPR400',
        idempotencyKey: 'idem_reflect_dep_1',
      }),
    });
    const dep1 = (await dep1Res.json()) as { deposit: { id: string } };
    const afterSubDash = await getDash();
    expect(afterSubDash.summary.pendingDepositsCents).toBe(400_000);
    expect(afterSubDash.summary.availableBalanceCents).toBe(startAvail);

    // Approve deposit -> immediately reflected in availableBalanceCents and userWallet
    const approveDepRes = await fetch(
      `${serverUrl}/api/admin/deposits/${dep1.deposit.id}/confirm-till`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${adminToken}`,
        },
        body: JSON.stringify({ decision: 'CONFIRMED' }),
      }
    );
    const approveDepBody = (await approveDepRes.json()) as {
      userWallet: { available_cents: number };
    };
    expect(approveDepBody.userWallet.available_cents).toBe(startAvail + 400_000);
    const afterAppDash = await getDash();
    expect(afterAppDash.summary.availableBalanceCents).toBe(startAvail + 400_000);
    expect(afterAppDash.summary.pendingDepositsCents).toBe(0);

    // 2. Submit another deposit and DENY it -> pendingDepositsCents clears, availableBalanceCents unchanged
    const dep2Res = await fetch(`${serverUrl}/api/deposits/till-manual`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${invToken}`,
      },
      body: JSON.stringify({
        amountKes: 3000,
        phone: '0712345678',
        mpesaCode: 'UBK8DENY300',
        idempotencyKey: 'idem_reflect_dep_2',
      }),
    });
    const dep2 = (await dep2Res.json()) as { deposit: { id: string } };
    await fetch(`${serverUrl}/api/admin/deposits/${dep2.deposit.id}/confirm-till`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${adminToken}`,
      },
      body: JSON.stringify({ decision: 'REJECTED', reason: 'Code not found' }),
    });
    const afterDenyDepDash = await getDash();
    expect(afterDenyDepDash.summary.availableBalanceCents).toBe(startAvail + 400_000);
    expect(afterDenyDepDash.summary.pendingDepositsCents).toBe(0);

    // 3. Submit withdrawal -> reserves KSh 2,000 -> DENY withdrawal -> restores KSh 2,000 immediately
    const wdlRes = await fetch(`${serverUrl}/api/withdrawals`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${invToken}`,
      },
      body: JSON.stringify({
        amountKes: 2000,
        mpesaNumber: '0712345678',
        idempotencyKey: 'idem_reflect_wdl_1',
      }),
    });
    const wdl = (await wdlRes.json()) as { withdrawal: { id: string } };
    const afterWdlReqDash = await getDash();
    expect(afterWdlReqDash.summary.availableBalanceCents).toBe(startAvail + 200_000);
    expect(afterWdlReqDash.summary.pendingBalanceCents).toBe(200_000);

    const denyWdlRes = await fetch(
      `${serverUrl}/api/admin/withdrawals/${wdl.withdrawal.id}/transition`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${adminToken}`,
        },
        body: JSON.stringify({ nextStatus: 'REJECTED', reason: 'Verification mismatch' }),
      }
    );
    const denyWdlBody = (await denyWdlRes.json()) as {
      userWallet: { available_cents: number; pending_cents: number };
    };
    expect(denyWdlBody.userWallet.available_cents).toBe(startAvail + 400_000);
    expect(denyWdlBody.userWallet.pending_cents).toBe(0);

    const afterDenyWdlDash = await getDash();
    expect(afterDenyWdlDash.summary.availableBalanceCents).toBe(startAvail + 400_000);
    expect(afterDenyWdlDash.summary.pendingBalanceCents).toBe(0);
    expect(runFinancialReconciliation(db).balanced).toBe(true);
  });
});
