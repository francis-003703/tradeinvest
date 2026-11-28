import Database from 'better-sqlite3';
import crypto from 'node:crypto';
import path from 'node:path';
import { DEFAULT_FINANCIAL_CONFIG, ROLES } from '../src/shared/finance.ts';

let dbInstance: Database.Database | null = null;

export function getDb(customPath?: string): Database.Database {
  if (dbInstance && !customPath) {
    return dbInstance;
  }

  const dbPath =
    customPath ||
    process.env.TRADE_INVEST_DB_PATH ||
    path.resolve(process.cwd(), 'trade_invest.db');

  const db = new Database(dbPath);
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  db.pragma('busy_timeout = 5000');

  runMigrations(db);
  seedCoreData(db);

  if (!customPath) {
    dbInstance = db;
  }
  return db;
}

export function closeDb(): void {
  if (dbInstance) {
    dbInstance.close();
    dbInstance = null;
  }
}

export function runMigrations(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY,
      email TEXT NOT NULL UNIQUE,
      phone TEXT NOT NULL UNIQUE,
      password_hash TEXT NOT NULL,
      role TEXT NOT NULL DEFAULT 'INVESTOR',
      status TEXT NOT NULL DEFAULT 'PENDING_VERIFICATION',
      email_verified INTEGER NOT NULL DEFAULT 0,
      phone_verified INTEGER NOT NULL DEFAULT 0,
      two_factor_enabled INTEGER NOT NULL DEFAULT 0,
      two_factor_secret_enc TEXT,
      failed_login_attempts INTEGER NOT NULL DEFAULT 0,
      locked_until TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS verification_codes (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      purpose TEXT NOT NULL, -- EMAIL_VERIFY, PHONE_VERIFY, PASSWORD_RESET
      code_hash TEXT NOT NULL,
      target TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      consumed_at TEXT,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS user_profiles (
      user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
      full_name TEXT NOT NULL,
      national_id_enc TEXT,
      national_id_masked TEXT,
      kra_pin_enc TEXT,
      kra_pin_masked TEXT,
      mpesa_number TEXT NOT NULL,
      date_of_birth TEXT,
      county TEXT,
      address TEXT,
      occupation TEXT,
      source_of_funds TEXT,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS identity_verifications (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      document_type TEXT NOT NULL, -- NATIONAL_ID, PASSPORT
      document_number_masked TEXT NOT NULL,
      kra_pin_masked TEXT NOT NULL,
      document_ref TEXT NOT NULL,
      selfie_ref TEXT,
      status TEXT NOT NULL DEFAULT 'PENDING', -- PENDING, APPROVED, REJECTED
      reviewed_by TEXT REFERENCES users(id),
      review_notes TEXT,
      submitted_at TEXT NOT NULL,
      reviewed_at TEXT
    );

    CREATE TABLE IF NOT EXISTS user_sessions_devices (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      token_hash TEXT NOT NULL UNIQUE,
      device_name TEXT NOT NULL,
      ip_address TEXT NOT NULL,
      user_agent TEXT NOT NULL,
      is_active INTEGER NOT NULL DEFAULT 1,
      last_active_at TEXT NOT NULL,
      created_at TEXT NOT NULL,
      expires_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS login_history (
      id TEXT PRIMARY KEY,
      user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
      email_attempted TEXT NOT NULL,
      ip_address TEXT NOT NULL,
      user_agent TEXT NOT NULL,
      success INTEGER NOT NULL,
      failure_reason TEXT,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS investment_products (
      id TEXT PRIMARY KEY,
      slug TEXT NOT NULL UNIQUE,
      name TEXT NOT NULL,
      category TEXT NOT NULL,
      description TEXT NOT NULL,
      min_amount_cents INTEGER NOT NULL CHECK (min_amount_cents > 0),
      max_amount_cents INTEGER NOT NULL CHECK (max_amount_cents >= min_amount_cents),
      duration_days INTEGER NOT NULL CHECK (duration_days > 0),
      expected_return_bps INTEGER NOT NULL CHECK (expected_return_bps >= 0),
      return_type TEXT NOT NULL CHECK (return_type IN ('GUARANTEED', 'PROJECTED')),
      risk_level TEXT NOT NULL CHECK (risk_level IN ('LOW', 'MEDIUM', 'HIGH')),
      payment_frequency TEXT NOT NULL,
      maturity_date TEXT NOT NULL,
      management_fee_bps INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN', 'PAUSED', 'CLOSED', 'MATURED')),
      terms_text TEXT NOT NULL,
      risk_disclosure TEXT NOT NULL,
      regulatory_note TEXT NOT NULL,
      image_url TEXT,
      created_by TEXT REFERENCES users(id),
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS investments (
      id TEXT PRIMARY KEY,
      reference TEXT NOT NULL UNIQUE,
      user_id TEXT NOT NULL REFERENCES users(id),
      product_id TEXT NOT NULL REFERENCES investment_products(id),
      principal_cents INTEGER NOT NULL CHECK (principal_cents > 0),
      expected_return_cents INTEGER NOT NULL CHECK (expected_return_cents >= 0),
      realized_return_cents INTEGER NOT NULL DEFAULT 0,
      accrued_return_cents INTEGER NOT NULL DEFAULT 0,
      start_date TEXT NOT NULL,
      maturity_date TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'COMPLETED', 'REDEEMED', 'CANCELLED')),
      idempotency_key TEXT NOT NULL UNIQUE,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS wallets (
      user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
      available_cents INTEGER NOT NULL DEFAULT 0 CHECK (available_cents >= 0),
      pending_cents INTEGER NOT NULL DEFAULT 0 CHECK (pending_cents >= 0),
      invested_cents INTEGER NOT NULL DEFAULT 0 CHECK (invested_cents >= 0),
      total_deposited_cents INTEGER NOT NULL DEFAULT 0,
      total_withdrawn_cents INTEGER NOT NULL DEFAULT 0,
      total_returns_cents INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS ledger_accounts (
      id TEXT PRIMARY KEY,
      code TEXT NOT NULL UNIQUE,
      name TEXT NOT NULL,
      account_type TEXT NOT NULL CHECK (account_type IN ('ASSET', 'LIABILITY', 'REVENUE', 'EXPENSE', 'EQUITY')),
      user_id TEXT REFERENCES users(id),
      balance_cents INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS transactions (
      id TEXT PRIMARY KEY,
      reference TEXT NOT NULL UNIQUE,
      user_id TEXT REFERENCES users(id),
      type TEXT NOT NULL,
      status TEXT NOT NULL,
      amount_cents INTEGER NOT NULL CHECK (amount_cents >= 0),
      fee_cents INTEGER NOT NULL DEFAULT 0,
      net_cents INTEGER NOT NULL DEFAULT 0,
      currency TEXT NOT NULL DEFAULT 'KES',
      description TEXT NOT NULL,
      idempotency_key TEXT UNIQUE,
      parent_transaction_id TEXT REFERENCES transactions(id),
      metadata_json TEXT,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS ledger_entries (
      id TEXT PRIMARY KEY,
      transaction_id TEXT NOT NULL REFERENCES transactions(id),
      debit_account_id TEXT NOT NULL REFERENCES ledger_accounts(id),
      credit_account_id TEXT NOT NULL REFERENCES ledger_accounts(id),
      amount_cents INTEGER NOT NULL CHECK (amount_cents > 0),
      currency TEXT NOT NULL DEFAULT 'KES',
      memo TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS deposits (
      id TEXT PRIMARY KEY,
      reference TEXT NOT NULL UNIQUE,
      user_id TEXT NOT NULL REFERENCES users(id),
      phone_number TEXT NOT NULL,
      till_number TEXT NOT NULL DEFAULT '3290355',
      amount_cents INTEGER NOT NULL CHECK (amount_cents > 0),
      checkout_request_id TEXT NOT NULL UNIQUE,
      merchant_request_id TEXT NOT NULL,
      mpesa_receipt_number TEXT UNIQUE,
      status TEXT NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'COMPLETED', 'FAILED', 'REFUNDED')),
      failure_reason TEXT,
      callback_received_at TEXT,
      reconciled INTEGER NOT NULL DEFAULT 0,
      idempotency_key TEXT NOT NULL UNIQUE,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS withdrawals (
      id TEXT PRIMARY KEY,
      reference TEXT NOT NULL UNIQUE,
      user_id TEXT NOT NULL REFERENCES users(id),
      mpesa_number TEXT NOT NULL,
      requested_cents INTEGER NOT NULL CHECK (requested_cents > 0),
      fee_bps_applied INTEGER NOT NULL,
      fee_cents INTEGER NOT NULL CHECK (fee_cents >= 0),
      net_cents INTEGER NOT NULL CHECK (net_cents > 0),
      status TEXT NOT NULL DEFAULT 'REQUEST_SUBMITTED',
      fee_deducted INTEGER NOT NULL DEFAULT 0,
      processing_deadline_at TEXT NOT NULL,
      approved_at TEXT,
      approved_by TEXT REFERENCES users(id),
      payment_initiated_at TEXT,
      delivery_deadline_at TEXT,
      completed_at TEXT,
      mpesa_transaction_ref TEXT,
      rejection_reason TEXT,
      idempotency_key TEXT NOT NULL UNIQUE,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS refunds (
      id TEXT PRIMARY KEY,
      reference TEXT NOT NULL UNIQUE,
      user_id TEXT NOT NULL REFERENCES users(id),
      deposit_id TEXT NOT NULL UNIQUE REFERENCES deposits(id),
      original_amount_cents INTEGER NOT NULL CHECK (original_amount_cents > 0),
      fee_bps_applied INTEGER NOT NULL,
      fee_cents INTEGER NOT NULL CHECK (fee_cents >= 0),
      net_refund_cents INTEGER NOT NULL CHECK (net_refund_cents > 0),
      fee_deducted INTEGER NOT NULL DEFAULT 0,
      reason TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'REQUESTED',
      payment_method TEXT NOT NULL DEFAULT 'MPESA',
      mpesa_receipt TEXT,
      reviewed_by TEXT REFERENCES users(id),
      review_notes TEXT,
      idempotency_key TEXT NOT NULL UNIQUE,
      created_at TEXT NOT NULL,
      completed_at TEXT,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS returns (
      id TEXT PRIMARY KEY,
      reference TEXT NOT NULL UNIQUE,
      investment_id TEXT NOT NULL REFERENCES investments(id),
      user_id TEXT NOT NULL REFERENCES users(id),
      product_id TEXT NOT NULL REFERENCES investment_products(id),
      gross_return_cents INTEGER NOT NULL CHECK (gross_return_cents > 0),
      fee_cents INTEGER NOT NULL DEFAULT 0,
      net_return_cents INTEGER NOT NULL CHECK (net_return_cents > 0),
      return_period TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'SCHEDULED' CHECK (status IN ('SCHEDULED', 'APPROVED', 'PAID')),
      scheduled_for TEXT NOT NULL,
      approved_by TEXT REFERENCES users(id),
      paid_at TEXT,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS fees (
      id TEXT PRIMARY KEY,
      reference TEXT NOT NULL UNIQUE,
      user_id TEXT NOT NULL REFERENCES users(id),
      fee_type TEXT NOT NULL,
      source_type TEXT NOT NULL,
      source_id TEXT NOT NULL,
      amount_cents INTEGER NOT NULL CHECK (amount_cents >= 0),
      rate_bps INTEGER NOT NULL,
      created_at TEXT NOT NULL,
      UNIQUE(source_type, source_id, fee_type)
    );

    CREATE TABLE IF NOT EXISTS payment_callbacks (
      id TEXT PRIMARY KEY,
      provider TEXT NOT NULL,
      checkout_request_id TEXT,
      mpesa_receipt TEXT,
      result_code INTEGER,
      result_desc TEXT,
      raw_payload TEXT NOT NULL,
      signature_valid INTEGER NOT NULL DEFAULT 0,
      processed INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS notifications (
      id TEXT PRIMARY KEY,
      user_id TEXT REFERENCES users(id) ON DELETE CASCADE,
      target_role TEXT,
      channel TEXT NOT NULL, -- IN_APP, EMAIL, SMS
      category TEXT NOT NULL,
      title TEXT NOT NULL,
      message TEXT NOT NULL,
      is_read INTEGER NOT NULL DEFAULT 0,
      metadata_json TEXT,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS audit_logs (
      id TEXT PRIMARY KEY,
      actor_user_id TEXT REFERENCES users(id),
      actor_role TEXT NOT NULL,
      action TEXT NOT NULL,
      entity_type TEXT NOT NULL,
      entity_id TEXT NOT NULL,
      previous_value_json TEXT,
      new_value_json TEXT,
      ip_address TEXT,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS system_settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      description TEXT NOT NULL,
      updated_by TEXT REFERENCES users(id),
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS system_settings_history (
      id TEXT PRIMARY KEY,
      setting_key TEXT NOT NULL REFERENCES system_settings(key),
      previous_value TEXT NOT NULL,
      new_value TEXT NOT NULL,
      changed_by TEXT REFERENCES users(id),
      changed_at TEXT NOT NULL,
      reason TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_tx_user ON transactions(user_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_ledger_tx ON ledger_entries(transaction_id);
    CREATE INDEX IF NOT EXISTS idx_withdrawals_status ON withdrawals(status, processing_deadline_at);
    CREATE INDEX IF NOT EXISTS idx_withdrawals_user ON withdrawals(user_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_deposits_user ON deposits(user_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_investments_user ON investments(user_id, status);
    CREATE INDEX IF NOT EXISTS idx_notifications_user ON notifications(user_id, is_read, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_audit_logs_created ON audit_logs(created_at DESC);
  `);

  const depositCols = db.prepare('PRAGMA table_info(deposits)').all() as Array<{ name: string }>;
  if (!depositCols.some((c) => c.name === 'till_number')) {
    db.exec("ALTER TABLE deposits ADD COLUMN till_number TEXT NOT NULL DEFAULT '3290355'");
  }
}

function seedCoreData(db: Database.Database): void {
  const now = new Date().toISOString();

  // 1. Seed default financial policy settings
  const defaultSettings: Array<[string, string, string]> = [
    [
      'withdrawal_fee_bps',
      String(DEFAULT_FINANCIAL_CONFIG.withdrawalFeeBps),
      'Mandatory default withdrawal fee in basis points (1000 bps = 10%)',
    ],
    [
      'refund_fee_bps',
      String(DEFAULT_FINANCIAL_CONFIG.refundFeeBps),
      'Mandatory default refund processing fee in basis points (1000 bps = 10%)',
    ],
    [
      'withdrawal_processing_hours',
      String(DEFAULT_FINANCIAL_CONFIG.withdrawalProcessingHours),
      'Stage 1 maximum withdrawal review & processing window in hours (24 hours)',
    ],
    [
      'withdrawal_delivery_hours',
      String(DEFAULT_FINANCIAL_CONFIG.withdrawalDeliveryHours),
      'Stage 2 maximum M-Pesa payout delivery window after approval in hours (12 hours)',
    ],
    [
      'primary_currency',
      DEFAULT_FINANCIAL_CONFIG.primaryCurrency,
      'Primary platform accounting and settlement currency (KES)',
    ],
    [
      'mpesa_till_number',
      DEFAULT_FINANCIAL_CONFIG.mpesaTillNumber,
      'Safaricom M-Pesa Buy Goods Till Number receiving investor deposits',
    ],
    [
      'mpesa_transaction_type',
      DEFAULT_FINANCIAL_CONFIG.mpesaTransactionType,
      'Safaricom Daraja STK Push transaction type (CustomerBuyGoodsOnline for Till)',
    ],
  ];

  const insertSetting = db.prepare(`
    INSERT OR IGNORE INTO system_settings (key, value, description, updated_at)
    VALUES (?, ?, ?, ?)
  `);
  for (const [key, value, desc] of defaultSettings) {
    insertSetting.run(key, value, desc, now);
  }

  // 2. Seed platform-level double-entry ledger accounts
  const systemAccounts: Array<[string, string, string]> = [
    ['MPESA_CLEARING_ASSET', 'Safaricom M-Pesa Clearing Account (KES)', 'ASSET'],
    ['PLATFORM_INVESTMENT_POOL', 'Platform Custodial Investment Pool (KES)', 'ASSET'],
    ['PLATFORM_WITHDRAWAL_FEE_REVENUE', 'Withdrawal Fee Revenue Account (10%)', 'REVENUE'],
    ['PLATFORM_REFUND_FEE_REVENUE', 'Refund Processing Fee Revenue Account (10%)', 'REVENUE'],
    ['PLATFORM_YIELD_RESERVE', 'Platform Yield & Returns Reserve (KES)', 'EXPENSE'],
  ];

  const insertAcct = db.prepare(`
    INSERT OR IGNORE INTO ledger_accounts (id, code, name, account_type, user_id, balance_cents, created_at)
    VALUES (?, ?, ?, ?, NULL, 0, ?)
  `);
  for (const [code, name, type] of systemAccounts) {
    insertAcct.run(`acct_${code.toLowerCase()}`, code, name, type, now);
  }

  // 3. Seed approved Kenyan investment products (idempotent across existing DBs)
  const addDays = (days: number) =>
    new Date(Date.now() + days * 86400 * 1000).toISOString().slice(0, 10);

  const products = [
    {
      id: 'prod_cbk_tbill_91',
      slug: 'kenya-treasury-91-day-note',
      name: 'Kenya Sovereign 91-Day Treasury Note Pool',
      category: 'Fixed Income',
      description:
        'Short-term sovereign-backed Kenyan shilling treasury instrument structured for predictable quarterly liquidity and capital preservation.',
      min_amount_cents: 100_000, // KSh 1,000
      max_amount_cents: 500_000_000, // KSh 5,000,000
      duration_days: 91,
      expected_return_bps: 1480, // 14.80% p.a.
      return_type: 'GUARANTEED',
      risk_level: 'LOW',
      payment_frequency: 'At Maturity (91 Days)',
      maturity_date: addDays(91),
      management_fee_bps: 50, // 0.50%
      status: 'OPEN',
      terms_text:
        'Capital is allocated exclusively into Central Bank of Kenya 91-day Treasury Bills via custodial nominee accounts. Principal and fixed coupon are settled in KES at maturity. Early exit prior to maturity is subject to secondary market discount.',
      risk_disclosure:
        'Sovereign credit risk is low; inflation or unexpected monetary policy shifts may affect real purchasing power over the 91-day holding window.',
      regulatory_note:
        'Structured for CMA-licensed custodial administration in accordance with Kenyan Capital Markets fixed-income guidelines.',
      image_url: '/src/assets/images/asset_fixed_income_1795715392458.jpg',
    },
    {
      id: 'prod_nairobi_mmf',
      slug: 'trade-invest-kes-money-market',
      name: 'Nairobi Prime KES Money Market Fund',
      category: 'Collective Investment Schemes',
      description:
        'Diversified collective investment scheme allocating across Kenyan commercial paper, call deposits, and short-dated treasury instruments.',
      min_amount_cents: 50_000, // KSh 500
      max_amount_cents: 1_000_000_000, // KSh 10,000,000
      duration_days: 180,
      expected_return_bps: 1325, // 13.25% p.a.
      return_type: 'PROJECTED',
      risk_level: 'LOW',
      payment_frequency: 'Monthly Distributions',
      maturity_date: addDays(180),
      management_fee_bps: 150, // 1.50%
      status: 'OPEN',
      terms_text:
        'Yield accrues daily and is credited monthly to your KES wallet. Projected annual yield reflects trailing 30-day Kenyan money market rates net of fund expenses.',
      risk_disclosure:
        'Returns are projected, not guaranteed, and fluctuate with CBK base rates and short-term interbank liquidity.',
      regulatory_note:
        'Collective Investment Scheme structure subject to CMA Kenya trustee oversight and withholding tax regulations.',
      image_url: '/src/assets/images/asset_fixed_income_1795715392458.jpg',
    },
    {
      id: 'prod_kilimani_yield',
      slug: 'kilimani-commercial-rental-reit',
      name: 'Kilimani Commercial & Mixed-Use Rental Note',
      category: 'Real Estate',
      description:
        'Income-producing commercial and executive residential property portfolio in Kilimani, Nairobi, backed by long-term corporate leases.',
      min_amount_cents: 500_000, // KSh 5,000
      max_amount_cents: 2_000_000_000, // KSh 20,000,000
      duration_days: 365,
      expected_return_bps: 1650, // 16.50% p.a.
      return_type: 'PROJECTED',
      risk_level: 'MEDIUM',
      payment_frequency: 'Quarterly Distributions',
      maturity_date: addDays(365),
      management_fee_bps: 175,
      status: 'OPEN',
      terms_text:
        'Capital funds income-generating commercial floors in Kilimani. Quarterly rental distributions are paid in KES. Principal is locked for the 12-month term.',
      risk_disclosure:
        'Real estate occupancy rates, tenant lease renewals, and property maintenance costs may cause actual distributions to vary from projected yields.',
      regulatory_note:
        'Asset-backed private real estate participation aligned with Kenyan Real Estate Investment Trust disclosure standards.',
      image_url: '/src/assets/images/asset_real_estate_1795715392603.jpg',
    },
    {
      id: 'prod_highland_agri',
      slug: 'rift-valley-export-agribusiness-bond',
      name: 'Kenya Highland Tea & Avocado Export Note',
      category: 'Agribusiness',
      description:
        'Working-capital trade finance supporting audited Kenyan export cooperatives supplying European and Middle Eastern produce buyers.',
      min_amount_cents: 250_000, // KSh 2,500
      max_amount_cents: 750_000_000, // KSh 7,500,000
      duration_days: 270,
      expected_return_bps: 1840, // 18.40% p.a.
      return_type: 'PROJECTED',
      risk_level: 'MEDIUM',
      payment_frequency: 'Semi-Annual & Maturity',
      maturity_date: addDays(270),
      management_fee_bps: 200,
      status: 'OPEN',
      terms_text:
        'Secured against confirmed export letters of credit and cold-chain warehouse receipts. Principal and returns settle in KES upon buyer invoice settlement.',
      risk_disclosure:
        'Agricultural yield cycles, export logistics delays, and FX fluctuations may impact return timing and net payout.',
      regulatory_note:
        'Audited trade receivables pool operating under Kenyan AML/KYC and export credit insurance requirements.',
      image_url: '/src/assets/images/asset_agribusiness_1795715392729.jpg',
    },
    {
      id: 'prod_sme_trade_credit',
      slug: 'east-africa-sme-supply-chain-facility',
      name: 'East Africa Corporate Supply-Chain Credit',
      category: 'Business Investments',
      description:
        'Invoice-backed corporate credit facility financing vetted Kenyan tier-1 retail and manufacturing suppliers.',
      min_amount_cents: 500_000, // KSh 5,000
      max_amount_cents: 1_000_000_000, // KSh 10,000,000
      duration_days: 120,
      expected_return_bps: 1720, // 17.20% p.a.
      return_type: 'GUARANTEED',
      risk_level: 'MEDIUM',
      payment_frequency: 'At Maturity (120 Days)',
      maturity_date: addDays(120),
      management_fee_bps: 125,
      status: 'OPEN',
      terms_text:
        'Fixed coupon credit facility backed by corporate buyer payment undertakings and a 15% first-loss reserve buffer. Locked for 120 days.',
      risk_disclosure:
        'Corporate counterparty default beyond the first-loss reserve could delay principal recovery despite contractual guarantees.',
      regulatory_note:
        'Restricted to verified Trade Invest investors under Kenyan investor suitability disclosures.',
      image_url: '/src/assets/images/trade_invest_hero_1795715392111.jpg',
    },
    {
      id: 'prod_mombasa_oil_import',
      slug: 'mombasa-marine-fuel-jet-a1-facility',
      name: 'Mombasa Marine Fuel & Jet-A1 Oil Import Facility',
      category: 'Oil & Energy',
      description:
        'Short-term petroleum cargo financing for EPRA-licensed Kenyan oil marketing companies importing refined diesel, PMS, and Jet-A1 via Kipevu Terminal.',
      min_amount_cents: 250_000, // KSh 2,500
      max_amount_cents: 1_000_000_000, // KSh 10,000,000
      duration_days: 90,
      expected_return_bps: 1890, // 18.90% p.a.
      return_type: 'PROJECTED',
      risk_level: 'MEDIUM',
      payment_frequency: 'At Maturity (90 Days)',
      maturity_date: addDays(90),
      management_fee_bps: 150,
      status: 'OPEN',
      terms_text:
        'Capital participates in collateralized petroleum throughput agreements held in bonded Kipevu storage tanks with off-take settled in KES under EPRA monthly pricing cycles.',
      risk_disclosure:
        'Global crude benchmarks, maritime discharge delays, and KES/USD import clearing spreads can affect realized net returns.',
      regulatory_note:
        'Structured exclusively with EPRA-licensed oil marketing counterparties and collateral management oversight.',
      image_url: '/src/assets/images/asset_oil_energy_1795808898552.jpg',
    },
    {
      id: 'prod_lokichar_oil_logistics',
      slug: 'turkana-kpc-midstream-oil-logistics-bond',
      name: 'Lokichar & Pipeline Midstream Oil Logistics Bond',
      category: 'Oil & Energy',
      description:
        'Fixed-coupon midstream energy infrastructure note financing regional petroleum tanker fleets, depot storage expansion, and pipeline custody transfer.',
      min_amount_cents: 500_000, // KSh 5,000
      max_amount_cents: 1_500_000_000, // KSh 15,000,000
      duration_days: 180,
      expected_return_bps: 1760, // 17.60% p.a.
      return_type: 'GUARANTEED',
      risk_level: 'MEDIUM',
      payment_frequency: 'Quarterly Distributions',
      maturity_date: addDays(180),
      management_fee_bps: 125,
      status: 'OPEN',
      terms_text:
        'Senior secured logistics bond backed by contracted haulage receivables and depot throughput tariffs across Mombasa, Nairobi, Eldoret, and Kisumu corridors.',
      risk_disclosure:
        'Fleet utilization, regulatory tariff revisions, and counterparty concentration may impact cash-flow buffers.',
      regulatory_note:
        'Subject to Kenyan corporate debt disclosure standards and independent security trustee monitoring.',
      image_url: '/src/assets/images/asset_oil_energy_1795808898552.jpg',
    },
    {
      id: 'prod_ea_lpg_oil_pool',
      slug: 'east-africa-lpg-downstream-petroleum-pool',
      name: 'East Africa LPG & Downstream Oil Retail Pool',
      category: 'Oil & Energy',
      description:
        'Growth-yield downstream energy package funding bulk LPG cylinder bottling terminals and multi-station forecourt petroleum inventory across Kenya.',
      min_amount_cents: 150_000, // KSh 1,500
      max_amount_cents: 800_000_000, // KSh 8,000,000
      duration_days: 240,
      expected_return_bps: 1925, // 19.25% p.a.
      return_type: 'PROJECTED',
      risk_level: 'HIGH',
      payment_frequency: 'Monthly Distributions',
      maturity_date: addDays(240),
      management_fee_bps: 200,
      status: 'OPEN',
      terms_text:
        'Capital finances high-turnover LPG wholesale distribution and regional service-station working capital with monthly KES yield distributions.',
      risk_disclosure:
        'Higher yield reflects downstream retail price competition, working-capital turnover risk, and energy sector regulatory shifts.',
      regulatory_note:
        'Requires verified investor status and acknowledgement of sector risk disclosures prior to KES allocation.',
      image_url: '/src/assets/images/asset_oil_energy_1795808898552.jpg',
    },
  ];

  const stmt = db.prepare(`
    INSERT OR IGNORE INTO investment_products (
      id, slug, name, category, description, min_amount_cents, max_amount_cents,
      duration_days, expected_return_bps, return_type, risk_level, payment_frequency,
      maturity_date, management_fee_bps, status, terms_text, risk_disclosure,
      regulatory_note, image_url, created_at, updated_at
    ) VALUES (
      @id, @slug, @name, @category, @description, @min_amount_cents, @max_amount_cents,
      @duration_days, @expected_return_bps, @return_type, @risk_level, @payment_frequency,
      @maturity_date, @management_fee_bps, @status, @terms_text, @risk_disclosure,
      @regulatory_note, @image_url, @created_at, @updated_at
    )
  `);

  for (const p of products) {
    stmt.run({ ...p, created_at: now, updated_at: now });
  }
}

export function createUuid(): string {
  return crypto.randomUUID();
}
