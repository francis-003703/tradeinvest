import crypto from 'node:crypto';
import express, { type Express } from 'express';
import type Database from 'better-sqlite3';
import { z } from 'zod';
import {
  ACCOUNT_STATUSES,
  INVESTMENT_CATEGORIES,
  REFUND_STATUSES,
  ROLES,
  STAFF_ROLES,
  WITHDRAWAL_STATUSES,
  calculateExpectedReturn,
  calculateRefundBreakdown,
  calculateWithdrawalBreakdown,
  centsToKes,
  formatKES,
  isValidMpesaTillNumber,
  kesToCents,
  normalizeKenyanPhone,
  type UserRole,
} from '../src/shared/finance.ts';
import { createAuthMiddleware, createRateLimiter, requireRoles, requireStaff } from './auth.ts';
import {
  decryptSensitive,
  encryptSensitive,
  generateReference,
  generateTotpSecret,
  hashPassword,
  maskIdentifier,
  sha256Hex,
  signSessionToken,
  verifyPassword,
  verifyTotpCode,
} from './crypto.ts';
import { createUuid } from './db.ts';
import {
  creditConfirmedDeposit,
  distributeInvestmentReturn,
  ensureUserFinancialAccounts,
  executeInvestment,
  getFinancialSettings,
  requestRefund,
  requestWithdrawal,
  runFinancialReconciliation,
  scanWithdrawalSlaDeadlines,
  transitionRefundStatus,
  transitionWithdrawalStatus,
} from './finance.ts';
import {
  buildSandboxStkCallback,
  getMpesaStkPushEndpoint,
  initiateMpesaStkPush,
  isMpesaDarajaConfigured,
  isMpesaLiveConfigured,
  queryMpesaStkPushStatus,
  signCallbackReferenceToken,
  verifyCallbackReferenceToken,
  verifyMpesaCallbackSignature,
} from './mpesa.ts';
import { dispatchNotification, writeAuditLog } from './notifications.ts';

function getClientIp(req: express.Request): string {
  const fwd = req.headers['x-forwarded-for'];
  if (typeof fwd === 'string' && fwd.length > 0) {
    return fwd.split(',')[0].trim();
  }
  return req.ip || '127.0.0.1';
}

function getDeviceName(ua: string): string {
  if (/Mobile|Android|iPhone/i.test(ua)) return 'Mobile Browser';
  if (/Chrome/i.test(ua)) return 'Desktop (Chrome)';
  if (/Firefox/i.test(ua)) return 'Desktop (Firefox)';
  if (/Safari/i.test(ua)) return 'Desktop (Safari)';
  return 'Web Client';
}

function getConfiguredBootstrapPasscode(): string | null {
  const raw = process.env.ADMIN_BOOTSTRAP_PASSCODE?.trim();
  if (!raw) return null;
  if (/^(MY_|YOUR_|CHANGE_ME|PLACEHOLDER)/i.test(raw)) return null;
  return raw;
}

function resolvePublicBaseUrl(req: express.Request): string {
  const envUrl = process.env.APP_URL?.trim();
  if (envUrl && /^https?:\/\//i.test(envUrl) && !/MY_APP_URL/i.test(envUrl)) {
    return envUrl.replace(/\/+$/, '');
  }
  const forwardedProto = req.headers['x-forwarded-proto'];
  const proto =
    typeof forwardedProto === 'string' && forwardedProto.length > 0
      ? forwardedProto.split(',')[0].trim()
      : req.protocol || 'http';
  const host = req.get('host') || 'localhost:3000';
  return `${proto}://${host}`;
}

export function createApp(db: Database.Database): Express {
  const app = express();
  app.set('trust proxy', 1);

  // Capture raw body for M-Pesa callback signature verification
  app.use(
    express.json({
      limit: '1mb',
      verify: (req, _res, buf) => {
        (req as express.Request & { rawBody?: string }).rawBody = buf.toString('utf8');
      },
    })
  );

  const authRequired = createAuthMiddleware(db);
  const authLimiter = createRateLimiter(30, 60_000);
  const financialMutationLimiter = createRateLimiter(30, 60_000);

  // ---------------------------------------------------------------------------
  // Public Endpoints
  // ---------------------------------------------------------------------------
  app.get('/api/health', (_req, res) => {
    res.json({ ok: true, currency: 'KES', service: 'Trade Invest' });
  });

  app.get('/api/config/public', (_req, res) => {
    const settings = getFinancialSettings(db);
    const adminExists =
      (
        db
          .prepare("SELECT COUNT(*) as c FROM users WHERE role = 'SUPER_ADMINISTRATOR'")
          .get() as { c: number }
      ).c > 0;
    const envPasscodeSet = Boolean(getConfiguredBootstrapPasscode());

    res.json({
      currency: settings.primaryCurrency,
      currencySymbol: 'KSh',
      withdrawalFeePercent: settings.withdrawalFeeBps / 100,
      refundFeePercent: settings.refundFeeBps / 100,
      withdrawalProcessingHours: settings.withdrawalProcessingHours,
      withdrawalDeliveryHours: settings.withdrawalDeliveryHours,
      totalWithdrawalTimelineHours:
        settings.withdrawalProcessingHours + settings.withdrawalDeliveryHours,
      mpesaMode: isMpesaLiveConfigured() ? 'PRODUCTION' : 'SANDBOX',
      mpesaDarajaConnected: isMpesaDarajaConfigured(),
      mpesaStkEndpoint: getMpesaStkPushEndpoint(),
      mpesaTillNumber: settings.mpesaTillNumber,
      mpesaTransactionType: settings.mpesaTransactionType,
      adminClaimed: adminExists,
      requiresBootstrapPasscode: envPasscodeSet,
    });
  });

  app.get('/api/products', (req, res) => {
    const category = typeof req.query.category === 'string' ? req.query.category : '';
    const risk = typeof req.query.risk === 'string' ? req.query.risk : '';
    const returnType = typeof req.query.returnType === 'string' ? req.query.returnType : '';

    let sql = 'SELECT * FROM investment_products WHERE 1=1';
    const params: unknown[] = [];
    if (category && category !== 'ALL') {
      sql += ' AND category = ?';
      params.push(category);
    }
    if (risk && risk !== 'ALL') {
      sql += ' AND risk_level = ?';
      params.push(risk);
    }
    if (returnType && returnType !== 'ALL') {
      sql += ' AND return_type = ?';
      params.push(returnType);
    }
    sql += ' ORDER BY created_at ASC';

    const products = db.prepare(sql).all(...params);
    res.json({ products });
  });

  // ---------------------------------------------------------------------------
  // Authentication, Registration, First-Run Admin Claim, Verification, 2FA
  // ---------------------------------------------------------------------------
  const registerSchema = z.object({
    fullName: z.string().trim().min(2).max(120),
    email: z.string().trim().email().toLowerCase(),
    phone: z.string().trim().min(9).max(20),
    password: z.string().min(8).max(128),
    county: z.string().trim().min(2).max(60).optional(),
  });

  app.post('/api/auth/register', authLimiter, (req, res) => {
    const parsed = registerSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid registration input' });
      return;
    }

    const { fullName, email, phone, password, county } = parsed.data;
    const normalizedPhone = normalizeKenyanPhone(phone);
    if (!normalizedPhone) {
      res.status(400).json({
        error: 'Please enter a valid Kenyan mobile number (e.g. 0712345678 or 254712345678).',
      });
      return;
    }

    const existing = db
      .prepare('SELECT id FROM users WHERE email = ? OR phone = ?')
      .get(email, normalizedPhone);
    if (existing) {
      res.status(409).json({ error: 'An account with this email or mobile number already exists' });
      return;
    }

    const userId = createUuid();
    const now = new Date().toISOString();
    const emailOtp = String(crypto.randomInt(100000, 999999));
    const phoneOtp = String(crypto.randomInt(100000, 999999));
    const expiresAt = new Date(Date.now() + 15 * 60_000).toISOString();

    const sessionId = createUuid();
    const token = signSessionToken({
      sid: sessionId,
      uid: userId,
      role: ROLES.INVESTOR,
      exp: Date.now() + 7 * 86400 * 1000,
    });

    const ua = String(req.headers['user-agent'] || 'Unknown');
    const ip = getClientIp(req);

    db.transaction(() => {
      db.prepare(`
        INSERT INTO users (
          id, email, phone, password_hash, role, status, email_verified, phone_verified,
          two_factor_enabled, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, 0, 0, 0, ?, ?)
      `).run(
        userId,
        email,
        normalizedPhone,
        hashPassword(password),
        ROLES.INVESTOR,
        ACCOUNT_STATUSES.PENDING_VERIFICATION,
        now,
        now
      );

      db.prepare(`
        INSERT INTO user_profiles (user_id, full_name, mpesa_number, county, updated_at)
        VALUES (?, ?, ?, ?, ?)
      `).run(userId, fullName, normalizedPhone, county || 'Nairobi', now);

      ensureUserFinancialAccounts(db, userId);

      const insertOtp = db.prepare(`
        INSERT INTO verification_codes (id, user_id, purpose, code_hash, target, expires_at, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `);
      insertOtp.run(createUuid(), userId, 'EMAIL_VERIFY', sha256Hex(emailOtp), email, expiresAt, now);
      insertOtp.run(
        createUuid(),
        userId,
        'PHONE_VERIFY',
        sha256Hex(phoneOtp),
        normalizedPhone,
        expiresAt,
        now
      );

      db.prepare(`
        INSERT INTO user_sessions_devices (
          id, user_id, token_hash, device_name, ip_address, user_agent, is_active,
          last_active_at, created_at, expires_at
        ) VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, ?)
      `).run(
        sessionId,
        userId,
        sha256Hex(token),
        getDeviceName(ua),
        ip,
        ua,
        now,
        now,
        new Date(Date.now() + 7 * 86400 * 1000).toISOString()
      );

      dispatchNotification(db, {
        userId,
        category: 'SECURITY',
        title: 'Welcome to Trade Invest',
        message: `Your account is registered. Email verification code: ${emailOtp}. SMS verification code: ${phoneOtp}. Complete KYC verification to unlock M-Pesa withdrawals.`,
        channels: ['IN_APP', 'EMAIL', 'SMS'],
      });

      writeAuditLog(db, {
        actorUserId: userId,
        actorRole: ROLES.INVESTOR,
        action: 'USER_REGISTERED',
        entityType: 'user',
        entityId: userId,
        newValue: { email, phone: normalizedPhone },
        ipAddress: ip,
      });
    })();

    res.status(201).json({
      token,
      user: {
        id: userId,
        email,
        phone: normalizedPhone,
        fullName,
        role: ROLES.INVESTOR,
        status: ACCOUNT_STATUSES.PENDING_VERIFICATION,
        emailVerified: false,
        phoneVerified: false,
        twoFactorEnabled: false,
      },
      sandboxVerificationCodes:
        process.env.NODE_ENV !== 'production' ? { emailOtp, phoneOtp } : undefined,
    });
  });

  // One-time First-Run Super Administrator Claim (locks once claimed)
  const adminBootstrapSchema = z.object({
    fullName: z.string().trim().min(2).max(120),
    email: z.string().trim().email().toLowerCase(),
    phone: z.string().trim().min(9).max(20),
    password: z.string().min(8).max(128),
    passcode: z.string().optional(),
  });

  const handleAdminBootstrap: express.RequestHandler = (req, res) => {
    const parsed = adminBootstrapSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid input' });
      return;
    }

    const envPasscode = getConfiguredBootstrapPasscode();
    if (envPasscode) {
      const supplied = (parsed.data.passcode || '').trim();
      const expectedDigest = crypto.createHash('sha256').update(envPasscode).digest();
      const suppliedDigest = crypto.createHash('sha256').update(supplied).digest();
      if (!supplied || !crypto.timingSafeEqual(expectedDigest, suppliedDigest)) {
        res.status(401).json({
          error:
            'Invalid Server Bootstrap Passcode. Verify ADMIN_BOOTSTRAP_PASSCODE in AI Studio Settings → Secrets.',
        });
        return;
      }
    }

    const existingAdmin = db
      .prepare("SELECT id FROM users WHERE role = 'SUPER_ADMINISTRATOR'")
      .get();
    if (existingAdmin) {
      res.status(409).json({
        error: 'Super Administrator account has already been claimed. Please sign in normally.',
      });
      return;
    }

    const normalizedPhone = normalizeKenyanPhone(parsed.data.phone);
    if (!normalizedPhone) {
      res.status(400).json({ error: 'Invalid Kenyan mobile number' });
      return;
    }

    const emailConflict = db
      .prepare('SELECT id FROM users WHERE email = ? OR phone = ?')
      .get(parsed.data.email, normalizedPhone);
    if (emailConflict) {
      res.status(409).json({ error: 'Email or phone already in use' });
      return;
    }

    const userId = createUuid();
    const now = new Date().toISOString();
    const sessionId = createUuid();
    const token = signSessionToken({
      sid: sessionId,
      uid: userId,
      role: ROLES.SUPER_ADMINISTRATOR,
      exp: Date.now() + 7 * 86400 * 1000,
    });

    const ua = String(req.headers['user-agent'] || 'Unknown');
    const ip = getClientIp(req);

    db.transaction(() => {
      db.prepare(`
        INSERT INTO users (
          id, email, phone, password_hash, role, status, email_verified, phone_verified,
          two_factor_enabled, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, 1, 1, 0, ?, ?)
      `).run(
        userId,
        parsed.data.email,
        normalizedPhone,
        hashPassword(parsed.data.password),
        ROLES.SUPER_ADMINISTRATOR,
        ACCOUNT_STATUSES.VERIFIED,
        now,
        now
      );

      db.prepare(`
        INSERT INTO user_profiles (user_id, full_name, mpesa_number, county, updated_at)
        VALUES (?, ?, ?, 'Nairobi', ?)
      `).run(userId, parsed.data.fullName, normalizedPhone, now);

      ensureUserFinancialAccounts(db, userId);

      db.prepare(`
        INSERT INTO user_sessions_devices (
          id, user_id, token_hash, device_name, ip_address, user_agent, is_active,
          last_active_at, created_at, expires_at
        ) VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, ?)
      `).run(
        sessionId,
        userId,
        sha256Hex(token),
        getDeviceName(ua),
        ip,
        ua,
        now,
        now,
        new Date(Date.now() + 7 * 86400 * 1000).toISOString()
      );

      writeAuditLog(db, {
        actorUserId: userId,
        actorRole: ROLES.SUPER_ADMINISTRATOR,
        action: 'SUPER_ADMIN_CLAIMED',
        entityType: 'user',
        entityId: userId,
        newValue: { email: parsed.data.email },
        ipAddress: ip,
      });
    })();

    res.status(201).json({
      token,
      user: {
        id: userId,
        email: parsed.data.email,
        phone: normalizedPhone,
        fullName: parsed.data.fullName,
        role: ROLES.SUPER_ADMINISTRATOR,
        status: ACCOUNT_STATUSES.VERIFIED,
        emailVerified: true,
        phoneVerified: true,
        twoFactorEnabled: false,
      },
    });
  };

  app.post('/api/auth/admin-bootstrap', authLimiter, handleAdminBootstrap);
  app.post('/api/auth/first-run-setup', authLimiter, handleAdminBootstrap);

  const loginSchema = z.object({
    email: z.string().trim().email().toLowerCase(),
    password: z.string().min(1),
    totpCode: z.string().optional(),
  });

  app.post('/api/auth/login', authLimiter, (req, res) => {
    const parsed = loginSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Valid email and password are required' });
      return;
    }

    const { email, password, totpCode } = parsed.data;
    const ip = getClientIp(req);
    const ua = String(req.headers['user-agent'] || 'Unknown');
    const now = new Date().toISOString();

    const user = db
      .prepare(`
        SELECT u.*, p.full_name
        FROM users u
        LEFT JOIN user_profiles p ON p.user_id = u.id
        WHERE u.email = ?
      `)
      .get(email) as
      | {
          id: string;
          email: string;
          phone: string;
          password_hash: string;
          role: UserRole;
          status: string;
          email_verified: number;
          phone_verified: number;
          two_factor_enabled: number;
          two_factor_secret_enc: string | null;
          failed_login_attempts: number;
          locked_until: string | null;
          full_name: string | null;
        }
      | undefined;

    if (!user) {
      db.prepare(`
        INSERT INTO login_history (id, user_id, email_attempted, ip_address, user_agent, success, failure_reason, created_at)
        VALUES (?, NULL, ?, ?, ?, 0, 'Unknown email', ?)
      `).run(createUuid(), email, ip, ua, now);
      res.status(401).json({ error: 'Invalid email or password' });
      return;
    }

    if (user.locked_until && new Date(user.locked_until).getTime() > Date.now()) {
      res.status(423).json({
        error: 'Account temporarily locked due to repeated failed attempts. Please try again later.',
      });
      return;
    }

    if (user.status === ACCOUNT_STATUSES.CLOSED || user.status === ACCOUNT_STATUSES.SUSPENDED) {
      res.status(403).json({ error: `Account is ${user.status.toLowerCase()}. Contact support.` });
      return;
    }

    if (!verifyPassword(password, user.password_hash)) {
      const attempts = user.failed_login_attempts + 1;
      const lockedUntil = attempts >= 5 ? new Date(Date.now() + 15 * 60_000).toISOString() : null;
      db.prepare('UPDATE users SET failed_login_attempts = ?, locked_until = ? WHERE id = ?').run(
        attempts,
        lockedUntil,
        user.id
      );
      db.prepare(`
        INSERT INTO login_history (id, user_id, email_attempted, ip_address, user_agent, success, failure_reason, created_at)
        VALUES (?, ?, ?, ?, ?, 0, 'Incorrect password', ?)
      `).run(createUuid(), user.id, email, ip, ua, now);
      res.status(401).json({ error: 'Invalid email or password' });
      return;
    }

    if (user.two_factor_enabled === 1 && user.two_factor_secret_enc) {
      if (!totpCode) {
        res.status(200).json({ requiresTwoFactor: true });
        return;
      }
      const secret = decryptSensitive(user.two_factor_secret_enc);
      if (!verifyTotpCode(secret, totpCode)) {
        db.prepare(`
          INSERT INTO login_history (id, user_id, email_attempted, ip_address, user_agent, success, failure_reason, created_at)
          VALUES (?, ?, ?, ?, ?, 0, 'Invalid 2FA code', ?)
        `).run(createUuid(), user.id, email, ip, ua, now);
        res.status(401).json({ error: 'Invalid two-factor authentication code' });
        return;
      }
    }

    const sessionId = createUuid();
    const token = signSessionToken({
      sid: sessionId,
      uid: user.id,
      role: user.role,
      exp: Date.now() + 7 * 86400 * 1000,
    });

    db.transaction(() => {
      db.prepare('UPDATE users SET failed_login_attempts = 0, locked_until = NULL WHERE id = ?').run(
        user.id
      );
      db.prepare(`
        INSERT INTO user_sessions_devices (
          id, user_id, token_hash, device_name, ip_address, user_agent, is_active,
          last_active_at, created_at, expires_at
        ) VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, ?)
      `).run(
        sessionId,
        user.id,
        sha256Hex(token),
        getDeviceName(ua),
        ip,
        ua,
        now,
        now,
        new Date(Date.now() + 7 * 86400 * 1000).toISOString()
      );
      db.prepare(`
        INSERT INTO login_history (id, user_id, email_attempted, ip_address, user_agent, success, created_at)
        VALUES (?, ?, ?, ?, ?, 1, ?)
      `).run(createUuid(), user.id, email, ip, ua, now);

      dispatchNotification(db, {
        userId: user.id,
        category: 'SECURITY',
        title: 'New Sign-In Detected',
        message: `Signed in from ${getDeviceName(ua)} (${ip}).`,
        channels: ['IN_APP'],
      });
    })();

    res.json({
      token,
      user: {
        id: user.id,
        email: user.email,
        phone: user.phone,
        fullName: user.full_name || user.email,
        role: user.role,
        status: user.status,
        emailVerified: Boolean(user.email_verified),
        phoneVerified: Boolean(user.phone_verified),
        twoFactorEnabled: Boolean(user.two_factor_enabled),
      },
    });
  });

  app.post('/api/auth/logout', authRequired, (req, res) => {
    db.prepare('UPDATE user_sessions_devices SET is_active = 0 WHERE id = ?').run(
      req.authUser!.sessionId
    );
    res.json({ ok: true });
  });

  app.post('/api/auth/request-otp', authLimiter, (req, res) => {
    const schema = z.object({
      email: z.string().trim().email().toLowerCase(),
      purpose: z.enum(['EMAIL_VERIFY', 'PHONE_VERIFY', 'PASSWORD_RESET']),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Valid email and purpose required' });
      return;
    }

    const user = db
      .prepare('SELECT id, email, phone FROM users WHERE email = ?')
      .get(parsed.data.email) as { id: string; email: string; phone: string } | undefined;

    if (!user) {
      // Do not leak user existence on password reset
      res.json({ ok: true, message: 'If an account exists, a verification code has been sent.' });
      return;
    }

    const otp = String(crypto.randomInt(100000, 999999));
    const now = new Date().toISOString();
    const expiresAt = new Date(Date.now() + 15 * 60_000).toISOString();
    const target = parsed.data.purpose === 'PHONE_VERIFY' ? user.phone : user.email;

    db.prepare(`
      INSERT INTO verification_codes (id, user_id, purpose, code_hash, target, expires_at, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(createUuid(), user.id, parsed.data.purpose, sha256Hex(otp), target, expiresAt, now);

    dispatchNotification(db, {
      userId: user.id,
      category: 'SECURITY',
      title: `Verification Code (${parsed.data.purpose})`,
      message: `Your Trade Invest verification code is ${otp}. Valid for 15 minutes.`,
      channels: [parsed.data.purpose === 'PHONE_VERIFY' ? 'SMS' : 'EMAIL', 'IN_APP'],
    });

    res.json({
      ok: true,
      message: 'Verification code dispatched.',
      sandboxOtp: process.env.NODE_ENV !== 'production' ? otp : undefined,
    });
  });

  app.post('/api/auth/verify-otp', authRequired, (req, res) => {
    const schema = z.object({
      purpose: z.enum(['EMAIL_VERIFY', 'PHONE_VERIFY']),
      code: z.string().trim().length(6),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Enter a valid 6-digit verification code' });
      return;
    }

    const record = db
      .prepare(`
        SELECT * FROM verification_codes
        WHERE user_id = ? AND purpose = ? AND consumed_at IS NULL
        ORDER BY created_at DESC LIMIT 1
      `)
      .get(req.authUser!.id, parsed.data.purpose) as
      | { id: string; code_hash: string; expires_at: string }
      | undefined;

    if (!record || new Date(record.expires_at).getTime() < Date.now()) {
      res.status(400).json({ error: 'Verification code expired or not found' });
      return;
    }

    if (sha256Hex(parsed.data.code) !== record.code_hash) {
      res.status(400).json({ error: 'Incorrect verification code' });
      return;
    }

    const now = new Date().toISOString();
    db.transaction(() => {
      db.prepare('UPDATE verification_codes SET consumed_at = ? WHERE id = ?').run(now, record.id);
      if (parsed.data.purpose === 'EMAIL_VERIFY') {
        db.prepare('UPDATE users SET email_verified = 1, updated_at = ? WHERE id = ?').run(
          now,
          req.authUser!.id
        );
      } else {
        db.prepare('UPDATE users SET phone_verified = 1, updated_at = ? WHERE id = ?').run(
          now,
          req.authUser!.id
        );
      }
    })();

    res.json({ ok: true, purpose: parsed.data.purpose });
  });

  app.post('/api/auth/reset-password', authLimiter, (req, res) => {
    const schema = z.object({
      email: z.string().trim().email().toLowerCase(),
      code: z.string().trim().length(6),
      newPassword: z.string().min(8).max(128),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Valid email, 6-digit code, and new password (8+ chars) required' });
      return;
    }

    const user = db
      .prepare('SELECT id FROM users WHERE email = ?')
      .get(parsed.data.email) as { id: string } | undefined;
    if (!user) {
      res.status(400).json({ error: 'Invalid reset code' });
      return;
    }

    const record = db
      .prepare(`
        SELECT * FROM verification_codes
        WHERE user_id = ? AND purpose = 'PASSWORD_RESET' AND consumed_at IS NULL
        ORDER BY created_at DESC LIMIT 1
      `)
      .get(user.id) as { id: string; code_hash: string; expires_at: string } | undefined;

    if (!record || new Date(record.expires_at).getTime() < Date.now()) {
      res.status(400).json({ error: 'Reset code expired or not found' });
      return;
    }
    if (sha256Hex(parsed.data.code) !== record.code_hash) {
      res.status(400).json({ error: 'Incorrect reset code' });
      return;
    }

    const now = new Date().toISOString();
    db.transaction(() => {
      db.prepare('UPDATE verification_codes SET consumed_at = ? WHERE id = ?').run(now, record.id);
      db.prepare(
        'UPDATE users SET password_hash = ?, failed_login_attempts = 0, locked_until = NULL, updated_at = ? WHERE id = ?'
      ).run(hashPassword(parsed.data.newPassword), now, user.id);
      db.prepare('UPDATE user_sessions_devices SET is_active = 0 WHERE user_id = ?').run(user.id);
      dispatchNotification(db, {
        userId: user.id,
        category: 'SECURITY',
        title: 'Password Reset Completed',
        message: 'Your Trade Invest password was reset and active sessions were signed out.',
        channels: ['IN_APP', 'EMAIL', 'SMS'],
      });
    })();

    res.json({ ok: true });
  });

  app.get('/api/auth/me', authRequired, (req, res) => {
    const uid = req.authUser!.id;
    const user = db
      .prepare(
        'SELECT id, email, phone, role, status, email_verified, phone_verified, two_factor_enabled, created_at FROM users WHERE id = ?'
      )
      .get(uid);
    const profile = db
      .prepare(
        'SELECT user_id, full_name, national_id_masked, kra_pin_masked, mpesa_number, date_of_birth, county, address, occupation, source_of_funds, updated_at FROM user_profiles WHERE user_id = ?'
      )
      .get(uid);
    const kycSubmissions = db
      .prepare('SELECT * FROM identity_verifications WHERE user_id = ? ORDER BY submitted_at DESC')
      .all(uid);
    const devices = db
      .prepare(
        'SELECT id, device_name, ip_address, is_active, last_active_at, created_at FROM user_sessions_devices WHERE user_id = ? AND is_active = 1 ORDER BY last_active_at DESC'
      )
      .all(uid);
    const loginHistory = db
      .prepare(
        'SELECT id, ip_address, user_agent, success, failure_reason, created_at FROM login_history WHERE user_id = ? ORDER BY created_at DESC LIMIT 15'
      )
      .all(uid);

    res.json({
      user,
      profile,
      kycSubmissions,
      devices,
      loginHistory,
      currentSessionId: req.authUser!.sessionId,
    });
  });

  app.post('/api/auth/2fa/setup', authRequired, (req, res) => {
    const secret = generateTotpSecret();
    const enc = encryptSensitive(secret);
    db.prepare('UPDATE users SET two_factor_secret_enc = ?, updated_at = ? WHERE id = ?').run(
      enc,
      new Date().toISOString(),
      req.authUser!.id
    );
    const label = encodeURIComponent(`Trade Invest:${req.authUser!.email}`);
    const otpauthUrl = `otpauth://totp/${label}?secret=${secret}&issuer=${encodeURIComponent('Trade Invest')}`;
    res.json({ secret, otpauthUrl });
  });

  app.post('/api/auth/2fa/enable', authRequired, (req, res) => {
    const code = String(req.body?.code || '');
    const row = db
      .prepare('SELECT two_factor_secret_enc FROM users WHERE id = ?')
      .get(req.authUser!.id) as { two_factor_secret_enc: string | null } | undefined;

    if (!row?.two_factor_secret_enc) {
      res.status(400).json({ error: 'Initialize 2FA setup first' });
      return;
    }
    const secret = decryptSensitive(row.two_factor_secret_enc);
    if (!verifyTotpCode(secret, code)) {
      res.status(400).json({ error: 'Invalid 6-digit authenticator code' });
      return;
    }

    db.prepare('UPDATE users SET two_factor_enabled = 1, updated_at = ? WHERE id = ?').run(
      new Date().toISOString(),
      req.authUser!.id
    );
    dispatchNotification(db, {
      userId: req.authUser!.id,
      category: 'SECURITY',
      title: 'Two-Factor Authentication Enabled',
      message: 'TOTP two-factor authentication is now active on your account.',
      channels: ['IN_APP', 'EMAIL'],
    });
    res.json({ ok: true });
  });

  app.post('/api/auth/2fa/disable', authRequired, (req, res) => {
    const { password, code } = req.body || {};
    const row = db
      .prepare('SELECT password_hash, two_factor_secret_enc FROM users WHERE id = ?')
      .get(req.authUser!.id) as
      | { password_hash: string; two_factor_secret_enc: string | null }
      | undefined;

    if (!row || !verifyPassword(String(password || ''), row.password_hash)) {
      res.status(401).json({ error: 'Incorrect password' });
      return;
    }
    if (row.two_factor_secret_enc) {
      const secret = decryptSensitive(row.two_factor_secret_enc);
      if (!verifyTotpCode(secret, String(code || ''))) {
        res.status(400).json({ error: 'Invalid 2FA code' });
        return;
      }
    }

    db.prepare(
      'UPDATE users SET two_factor_enabled = 0, two_factor_secret_enc = NULL, updated_at = ? WHERE id = ?'
    ).run(new Date().toISOString(), req.authUser!.id);
    res.json({ ok: true });
  });

  app.delete('/api/auth/devices/:sessionId', authRequired, (req, res) => {
    db.prepare('UPDATE user_sessions_devices SET is_active = 0 WHERE id = ? AND user_id = ?').run(
      req.params.sessionId,
      req.authUser!.id
    );
    res.json({ ok: true });
  });

  // ---------------------------------------------------------------------------
  // Investor Profile & KYC Identity Verification
  // ---------------------------------------------------------------------------
  app.put('/api/investor/profile', authRequired, (req, res) => {
    const schema = z.object({
      fullName: z.string().trim().min(2).max(120),
      mpesaNumber: z.string().trim().min(9).max(20),
      dateOfBirth: z.string().trim().optional(),
      county: z.string().trim().max(60).optional(),
      address: z.string().trim().max(200).optional(),
      occupation: z.string().trim().max(100).optional(),
      sourceOfFunds: z.string().trim().max(120).optional(),
      nationalId: z.string().trim().max(30).optional(),
      kraPin: z.string().trim().max(20).optional(),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid profile data' });
      return;
    }

    const mpesa = normalizeKenyanPhone(parsed.data.mpesaNumber);
    if (!mpesa) {
      res.status(400).json({ error: 'Invalid Kenyan M-Pesa number' });
      return;
    }

    const now = new Date().toISOString();
    const d = parsed.data;
    db.prepare(`
      UPDATE user_profiles
      SET full_name = ?,
          mpesa_number = ?,
          date_of_birth = COALESCE(?, date_of_birth),
          county = COALESCE(?, county),
          address = COALESCE(?, address),
          occupation = COALESCE(?, occupation),
          source_of_funds = COALESCE(?, source_of_funds),
          national_id_enc = COALESCE(?, national_id_enc),
          national_id_masked = COALESCE(?, national_id_masked),
          kra_pin_enc = COALESCE(?, kra_pin_enc),
          kra_pin_masked = COALESCE(?, kra_pin_masked),
          updated_at = ?
      WHERE user_id = ?
    `).run(
      d.fullName,
      mpesa,
      d.dateOfBirth || null,
      d.county || null,
      d.address || null,
      d.occupation || null,
      d.sourceOfFunds || null,
      d.nationalId ? encryptSensitive(d.nationalId) : null,
      d.nationalId ? maskIdentifier(d.nationalId) : null,
      d.kraPin ? encryptSensitive(d.kraPin.toUpperCase()) : null,
      d.kraPin ? maskIdentifier(d.kraPin.toUpperCase()) : null,
      now,
      req.authUser!.id
    );

    res.json({ ok: true });
  });

  app.post('/api/investor/kyc', authRequired, (req, res) => {
    const schema = z.object({
      documentType: z.enum(['NATIONAL_ID', 'PASSPORT']),
      documentNumber: z.string().trim().min(5).max(30),
      kraPin: z.string().trim().min(8).max(15),
      documentRef: z.string().trim().min(3).max(200),
      selfieRef: z.string().trim().max(200).optional(),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid KYC details' });
      return;
    }

    const now = new Date().toISOString();
    const kycId = createUuid();
    const maskedDoc = maskIdentifier(parsed.data.documentNumber);
    const maskedKra = maskIdentifier(parsed.data.kraPin.toUpperCase());

    db.transaction(() => {
      db.prepare(`
        UPDATE user_profiles
        SET national_id_enc = ?, national_id_masked = ?,
            kra_pin_enc = ?, kra_pin_masked = ?, updated_at = ?
        WHERE user_id = ?
      `).run(
        encryptSensitive(parsed.data.documentNumber),
        maskedDoc,
        encryptSensitive(parsed.data.kraPin.toUpperCase()),
        maskedKra,
        now,
        req.authUser!.id
      );

      db.prepare(`
        INSERT INTO identity_verifications (
          id, user_id, document_type, document_number_masked, kra_pin_masked,
          document_ref, selfie_ref, status, submitted_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, 'PENDING', ?)
      `).run(
        kycId,
        req.authUser!.id,
        parsed.data.documentType,
        maskedDoc,
        maskedKra,
        parsed.data.documentRef,
        parsed.data.selfieRef || null,
        now
      );

      dispatchNotification(db, {
        targetRole: ROLES.COMPLIANCE_OFFICER,
        category: 'KYC',
        title: 'New KYC Verification Submitted',
        message: `Investor ${req.authUser!.email} submitted ${parsed.data.documentType} (${maskedDoc}) for review.`,
        channels: ['IN_APP'],
      });
    })();

    res.status(201).json({ ok: true, kycId, status: 'PENDING' });
  });

  // ---------------------------------------------------------------------------
  // Investor Dashboard, Transactions, Notifications
  // ---------------------------------------------------------------------------
  app.get('/api/investor/dashboard', authRequired, (req, res) => {
    const uid = req.authUser!.id;
    ensureUserFinancialAccounts(db, uid);

    const wallet = db.prepare('SELECT * FROM wallets WHERE user_id = ?').get(uid) as {
      available_cents: number;
      pending_cents: number;
      invested_cents: number;
      total_deposited_cents: number;
      total_withdrawn_cents: number;
      total_returns_cents: number;
    };

    const investments = db
      .prepare(`
        SELECT i.*, p.name as product_name, p.category, p.return_type, p.risk_level,
               p.expected_return_bps, p.payment_frequency, p.duration_days
        FROM investments i
        JOIN investment_products p ON p.id = i.product_id
        WHERE i.user_id = ?
        ORDER BY i.created_at DESC
      `)
      .all(uid) as Array<{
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
      start_date: string;
      maturity_date: string;
      status: string;
      created_at: string;
    }>;

    // Compute time-accrued unrealized gains from actual investment dates and rates
    const nowMs = Date.now();
    let unrealizedGainsCents = 0;
    const enrichedInvestments = investments.map((inv) => {
      let accruedCents = 0;
      if (inv.status === 'ACTIVE') {
        const startMs = new Date(inv.created_at).getTime();
        const elapsedDays = Math.max(0, Math.min(inv.duration_days, (nowMs - startMs) / 86400_000));
        const prorata = Math.round(
          calculateExpectedReturn(inv.principal_cents, inv.expected_return_bps, Math.max(1, elapsedDays))
        );
        accruedCents = Math.max(0, Math.min(inv.expected_return_cents, prorata) - inv.realized_return_cents);
        unrealizedGainsCents += accruedCents;
      }
      return {
        ...inv,
        accrued_return_cents: accruedCents,
      };
    });

    const activeInvestments = enrichedInvestments.filter((i) => i.status === 'ACTIVE');
    const completedInvestments = enrichedInvestments.filter((i) => i.status !== 'ACTIVE');

    const allocationMap = new Map<string, number>();
    for (const inv of activeInvestments) {
      allocationMap.set(inv.category, (allocationMap.get(inv.category) || 0) + inv.principal_cents);
    }
    const allocationByCategory = Array.from(allocationMap.entries()).map(([category, cents]) => ({
      category,
      amountCents: cents,
    }));

    const recentTransactions = db
      .prepare('SELECT * FROM transactions WHERE user_id = ? ORDER BY created_at DESC LIMIT 12')
      .all(uid);

    // Build chronological portfolio value series from real transactions
    const allTx = db
      .prepare('SELECT type, amount_cents, net_cents, created_at FROM transactions WHERE user_id = ? ORDER BY created_at ASC')
      .all(uid) as Array<{ type: string; amount_cents: number; net_cents: number; created_at: string }>;

    let runningNetWorth = 0;
    const performanceSeries: Array<{ label: string; valueCents: number }> = [];
    for (const tx of allTx) {
      if (tx.type === 'DEPOSIT') runningNetWorth += tx.amount_cents;
      else if (tx.type === 'RETURN_PAYOUT') runningNetWorth += tx.net_cents;
      else if (tx.type === 'WITHDRAWAL_FEE') runningNetWorth -= tx.amount_cents;
      else if (tx.type === 'WITHDRAWAL_PAYOUT') runningNetWorth -= tx.amount_cents;
      else if (tx.type === 'REFUND_SETTLEMENT') runningNetWorth -= tx.amount_cents;
      performanceSeries.push({
        label: new Date(tx.created_at).toLocaleDateString('en-KE', { month: 'short', day: 'numeric' }),
        valueCents: Math.max(0, runningNetWorth),
      });
    }

    const pendingDepositsRow = db
      .prepare(
        "SELECT COALESCE(SUM(amount_cents), 0) as total FROM deposits WHERE user_id = ? AND status = 'PENDING'"
      )
      .get(uid) as { total: number };

    const totalPortfolioValueCents =
      wallet.available_cents + wallet.pending_cents + wallet.invested_cents + unrealizedGainsCents;

    res.json({
      currency: 'KES',
      summary: {
        totalPortfolioValueCents,
        availableBalanceCents: wallet.available_cents,
        pendingBalanceCents: wallet.pending_cents,
        pendingDepositsCents: pendingDepositsRow.total,
        investedBalanceCents: wallet.invested_cents,
        withdrawableBalanceCents:
          req.authUser!.status === ACCOUNT_STATUSES.VERIFIED ? wallet.available_cents : 0,
        totalDepositedCents: wallet.total_deposited_cents,
        totalWithdrawnCents: wallet.total_withdrawn_cents,
        totalRealizedReturnsCents: wallet.total_returns_cents,
        unrealizedGainsCents,
        activeInvestmentsCount: activeInvestments.length,
        completedInvestmentsCount: completedInvestments.length,
      },
      investments: enrichedInvestments,
      upcomingMaturities: [...activeInvestments]
        .sort((a, b) => a.maturity_date.localeCompare(b.maturity_date))
        .slice(0, 5),
      recentTransactions,
      allocationByCategory,
      performanceSeries,
    });
  });

  app.get('/api/investor/transactions', authRequired, (req, res) => {
    const uid = req.authUser!.id;
    const txs = db
      .prepare('SELECT * FROM transactions WHERE user_id = ? ORDER BY created_at DESC LIMIT 100')
      .all(uid) as Array<{ id: string }>;

    const entriesStmt = db.prepare(`
      SELECT le.*, da.code as debit_account, ca.code as credit_account
      FROM ledger_entries le
      JOIN ledger_accounts da ON da.id = le.debit_account_id
      JOIN ledger_accounts ca ON ca.id = le.credit_account_id
      WHERE le.transaction_id = ?
    `);

    const enriched = txs.map((t) => ({
      ...t,
      ledgerEntries: entriesStmt.all(t.id),
    }));

    res.json({ transactions: enriched });
  });

  app.get('/api/investor/notifications', authRequired, (req, res) => {
    const uid = req.authUser!.id;
    const role = req.authUser!.role;
    const items = db
      .prepare(`
        SELECT * FROM notifications
        WHERE (user_id = ? OR target_role = ?) AND channel = 'IN_APP'
        ORDER BY created_at DESC LIMIT 50
      `)
      .all(uid, role);
    const unreadCount = (
      db
        .prepare(`
          SELECT COUNT(*) as c FROM notifications
          WHERE (user_id = ? OR target_role = ?) AND channel = 'IN_APP' AND is_read = 0
        `)
        .get(uid, role) as { c: number }
    ).c;

    res.json({ notifications: items, unreadCount });
  });

  app.patch('/api/investor/notifications/:id/read', authRequired, (req, res) => {
    db.prepare(
      'UPDATE notifications SET is_read = 1 WHERE id = ? AND (user_id = ? OR target_role = ?)'
    ).run(req.params.id, req.authUser!.id, req.authUser!.role);
    res.json({ ok: true });
  });

  app.post('/api/investor/notifications/read-all', authRequired, (req, res) => {
    db.prepare(
      'UPDATE notifications SET is_read = 1 WHERE (user_id = ? OR target_role = ?) AND is_read = 0'
    ).run(req.authUser!.id, req.authUser!.role);
    res.json({ ok: true });
  });

  // ---------------------------------------------------------------------------
  // M-Pesa STK Push Deposits & Callbacks
  // ---------------------------------------------------------------------------
  app.get('/api/deposits', authRequired, (req, res) => {
    const deposits = db
      .prepare(`
        SELECT d.*,
          (SELECT r.status FROM refunds r WHERE r.deposit_id = d.id LIMIT 1) as refund_status
        FROM deposits d
        WHERE d.user_id = ?
        ORDER BY d.created_at DESC
      `)
      .all(req.authUser!.id);
    res.json({ deposits });
  });

  app.post('/api/deposits/stk-push', authRequired, financialMutationLimiter, async (req, res) => {
    const schema = z.object({
      amountKes: z.number().finite().min(10).max(5_000_000),
      phone: z.string().trim().min(9).max(20),
      idempotencyKey: z.string().trim().min(8).max(120),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid deposit input' });
      return;
    }

    const existing = db
      .prepare('SELECT * FROM deposits WHERE idempotency_key = ? AND user_id = ?')
      .get(parsed.data.idempotencyKey, req.authUser!.id) as Record<string, unknown> | undefined;
    if (existing) {
      res.json({ deposit: existing, duplicate: true });
      return;
    }

    const amountCents = kesToCents(parsed.data.amountKes);
    const reference = generateReference('DEP');
    const settings = getFinancialSettings(db);
    const callbackToken = signCallbackReferenceToken(reference);
    const callbackUrl = `${resolvePublicBaseUrl(req)}/api/mpesa/callback?ref=${encodeURIComponent(reference)}&token=${encodeURIComponent(callbackToken)}`;

    try {
      const stk = await initiateMpesaStkPush({
        phone: parsed.data.phone,
        amountCents,
        accountReference: reference,
        callbackUrl,
        tillNumber: settings.mpesaTillNumber,
        transactionType: settings.mpesaTransactionType,
      });

      const depositId = createUuid();
      const now = new Date().toISOString();

      db.prepare(`
        INSERT INTO deposits (
          id, reference, user_id, phone_number, till_number, amount_cents, checkout_request_id,
          merchant_request_id, status, idempotency_key, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'PENDING', ?, ?)
      `).run(
        depositId,
        reference,
        req.authUser!.id,
        stk.normalizedPhone,
        stk.tillNumber,
        amountCents,
        stk.checkoutRequestId,
        stk.merchantRequestId,
        parsed.data.idempotencyKey,
        now
      );

      const deposit = db.prepare('SELECT * FROM deposits WHERE id = ?').get(depositId);
      res.status(201).json({
        deposit,
        mode: stk.mode,
        darajaConnected: stk.darajaConnected,
        stkEndpoint: stk.endpoint,
        tillNumber: stk.tillNumber,
        transactionType: stk.transactionType,
        customerMessage: stk.customerMessage,
      });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'STK Push failed' });
    }
  });

  // Manual Lipa na M-Pesa Buy Goods Till Submission (Pending Finance Officer Verification)
  app.post('/api/deposits/till-manual', authRequired, financialMutationLimiter, (req, res) => {
    const schema = z.object({
      amountKes: z.number().finite().min(10).max(5_000_000),
      phone: z.string().trim().min(9).max(20),
      mpesaCode: z
        .string()
        .trim()
        .toUpperCase()
        .regex(/^[A-Z0-9]{8,14}$/, 'Enter a valid 8–14 character M-Pesa confirmation code'),
      idempotencyKey: z.string().trim().min(8).max(120),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid Till deposit details' });
      return;
    }

    const normalizedPhone = normalizeKenyanPhone(parsed.data.phone);
    if (!normalizedPhone) {
      res.status(400).json({
        error: 'Please enter a valid Kenyan M-Pesa number (e.g. 0712345678 or 254712345678).',
      });
      return;
    }

    const existing = db
      .prepare('SELECT * FROM deposits WHERE idempotency_key = ? AND user_id = ?')
      .get(parsed.data.idempotencyKey, req.authUser!.id) as Record<string, unknown> | undefined;
    if (existing) {
      res.json({ deposit: existing, duplicate: true });
      return;
    }

    const duplicateReceipt = db
      .prepare('SELECT id FROM deposits WHERE mpesa_receipt_number = ?')
      .get(parsed.data.mpesaCode);
    if (duplicateReceipt) {
      res.status(409).json({ error: 'This M-Pesa confirmation code has already been submitted.' });
      return;
    }

    const settings = getFinancialSettings(db);
    const amountCents = kesToCents(parsed.data.amountKes);
    const depositId = createUuid();
    const reference = generateReference('DEP');
    const now = new Date().toISOString();
    const checkoutRequestId = `TILL_MANUAL_${createUuid().slice(0, 12).toUpperCase()}`;

    try {
      db.transaction(() => {
        db.prepare(`
          INSERT INTO deposits (
            id, reference, user_id, phone_number, till_number, amount_cents, checkout_request_id,
            merchant_request_id, mpesa_receipt_number, status, idempotency_key, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'PENDING', ?, ?)
        `).run(
          depositId,
          reference,
          req.authUser!.id,
          normalizedPhone,
          settings.mpesaTillNumber,
          amountCents,
          checkoutRequestId,
          `TILL_${settings.mpesaTillNumber}`,
          parsed.data.mpesaCode,
          parsed.data.idempotencyKey,
          now
        );

        dispatchNotification(db, {
          targetRole: ROLES.FINANCE_OFFICER,
          category: 'DEPOSIT',
          title: `Manual M-Pesa Till ${settings.mpesaTillNumber} Deposit Submitted`,
          message: `${req.authUser!.email} submitted M-Pesa code ${parsed.data.mpesaCode} for ${formatKES(amountCents)} sent to Till ${settings.mpesaTillNumber}. Verify and reconcile before crediting.`,
          channels: ['IN_APP'],
        });
      })();
    } catch (err) {
      const msg = err instanceof Error ? err.message : '';
      if (msg.includes('UNIQUE')) {
        res.status(409).json({ error: 'This M-Pesa confirmation code or request has already been submitted.' });
        return;
      }
      throw err;
    }

    const deposit = db.prepare('SELECT * FROM deposits WHERE id = ?').get(depositId);
    res.status(201).json({
      deposit,
      tillNumber: settings.mpesaTillNumber,
      message: `M-Pesa confirmation ${parsed.data.mpesaCode} to Till ${settings.mpesaTillNumber} submitted for Finance Officer verification.`,
    });
  });

  // Official M-Pesa Callback Endpoint (Signature or Signed Callback Token Verified)
  app.post('/api/mpesa/callback', (req, res) => {
    const rawBody =
      (req as express.Request & { rawBody?: string }).rawBody || JSON.stringify(req.body);
    const sig = req.headers['x-mpesa-signature'];
    const headerSignatureValid = verifyMpesaCallbackSignature(
      rawBody,
      typeof sig === 'string' ? sig : undefined
    );

    const queryRef = typeof req.query.ref === 'string' ? req.query.ref.trim() : '';
    const queryToken = typeof req.query.token === 'string' ? req.query.token.trim() : '';
    const queryTokenValid =
      Boolean(queryRef && queryToken) && verifyCallbackReferenceToken(queryRef, queryToken);

    const stkCallback = req.body?.Body?.stkCallback;
    if (!stkCallback?.CheckoutRequestID) {
      if (!headerSignatureValid && !queryTokenValid && !isMpesaLiveConfigured()) {
        res.status(401).json({ error: 'Invalid M-Pesa callback signature' });
        return;
      }
      res.status(400).json({ error: 'Malformed Safaricom STK callback payload' });
      return;
    }

    const checkoutRequestId = String(stkCallback.CheckoutRequestID);

    // If authenticating via query token, verify it belongs to the matching deposit reference
    let scopedTokenValid = false;
    if (queryTokenValid) {
      const matched = db
        .prepare('SELECT reference FROM deposits WHERE checkout_request_id = ?')
        .get(checkoutRequestId) as { reference: string } | undefined;
      scopedTokenValid = Boolean(matched && matched.reference === queryRef);
    }

    const signatureValid = headerSignatureValid || scopedTokenValid;
    if (!signatureValid && !isMpesaLiveConfigured()) {
      res.status(401).json({ error: 'Invalid M-Pesa callback signature' });
      return;
    }

    const items: Array<{ Name: string; Value: unknown }> =
      stkCallback?.CallbackMetadata?.Item || [];
    const receiptItem = items.find((i) => i.Name === 'MpesaReceiptNumber');
    const receipt = receiptItem ? String(receiptItem.Value) : '';

    try {
      const result = creditConfirmedDeposit(db, {
        checkoutRequestId,
        mpesaReceiptNumber: receipt,
        resultCode: Number(stkCallback.ResultCode),
        resultDesc: String(stkCallback.ResultDesc || ''),
        rawPayload: rawBody,
        signatureValid,
      });
      res.json({ ResultCode: 0, ResultDesc: 'Accepted', status: result.status });
    } catch (err) {
      res.status(404).json({ error: err instanceof Error ? err.message : 'Callback error' });
    }
  });

  // Query Safaricom Daraja STK Push status for a pending deposit
  app.post('/api/deposits/:id/query-status', authRequired, async (req, res) => {
    if (!isMpesaDarajaConfigured()) {
      res.status(400).json({
        error: 'Safaricom Daraja API credentials are not configured on the server.',
      });
      return;
    }

    const isStaff = STAFF_ROLES.includes(req.authUser!.role);
    const deposit = isStaff
      ? (db.prepare('SELECT * FROM deposits WHERE id = ?').get(req.params.id) as
          | {
              id: string;
              reference: string;
              till_number: string | null;
              checkout_request_id: string;
              status: string;
            }
          | undefined)
      : (db
          .prepare('SELECT * FROM deposits WHERE id = ? AND user_id = ?')
          .get(req.params.id, req.authUser!.id) as
          | {
              id: string;
              reference: string;
              till_number: string | null;
              checkout_request_id: string;
              status: string;
            }
          | undefined);

    if (!deposit) {
      res.status(404).json({ error: 'Deposit not found' });
      return;
    }

    if (deposit.checkout_request_id.startsWith('TILL_MANUAL_')) {
      res.status(400).json({
        error: 'Manual Till submissions are verified by a Finance Officer rather than STK Query.',
      });
      return;
    }

    if (deposit.status !== 'PENDING') {
      res.json({ deposit, status: deposit.status, pending: false });
      return;
    }

    try {
      const statusRes = await queryMpesaStkPushStatus({
        checkoutRequestId: deposit.checkout_request_id,
        tillNumber: deposit.till_number || undefined,
      });

      if (statusRes.pending || statusRes.resultCode === undefined) {
        res.json({
          deposit,
          pending: true,
          message: statusRes.resultDesc,
        });
        return;
      }

      if (statusRes.resultCode === 0) {
        const result = creditConfirmedDeposit(db, {
          checkoutRequestId: deposit.checkout_request_id,
          mpesaReceiptNumber: `DAR-${deposit.reference.replace(/[^A-Z0-9]/g, '').slice(-8)}`,
          resultCode: 0,
          resultDesc: statusRes.resultDesc,
          rawPayload: statusRes.rawPayload,
          signatureValid: true,
        });
        const updated = db.prepare('SELECT * FROM deposits WHERE id = ?').get(deposit.id);
        res.json({ deposit: updated, pending: false, result });
        return;
      }

      const result = creditConfirmedDeposit(db, {
        checkoutRequestId: deposit.checkout_request_id,
        mpesaReceiptNumber: '',
        resultCode: statusRes.resultCode,
        resultDesc: statusRes.resultDesc,
        rawPayload: statusRes.rawPayload,
        signatureValid: true,
      });
      const updated = db.prepare('SELECT * FROM deposits WHERE id = ?').get(deposit.id);
      res.json({ deposit: updated, pending: false, result });
    } catch (err) {
      res.status(502).json({
        error: err instanceof Error ? err.message : 'Unable to query Safaricom STK status',
      });
    }
  });

  // Sandbox Simulation Helper (ONLY enabled when Daraja API credentials are not configured)
  app.post('/api/deposits/:id/sandbox-simulate', authRequired, (req, res) => {
    if (isMpesaLiveConfigured() || isMpesaDarajaConfigured()) {
      res.status(403).json({
        error:
          'Local sandbox simulation is disabled while Safaricom Daraja API is active. Confirm the M-Pesa prompt or check status.',
      });
      return;
    }

    const schema = z.object({
      outcome: z.enum(['SUCCESS', 'CANCELLED', 'INSUFFICIENT_FUNDS', 'TIMEOUT']),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid simulation outcome' });
      return;
    }

    const deposit = db
      .prepare('SELECT * FROM deposits WHERE id = ? AND user_id = ?')
      .get(req.params.id, req.authUser!.id) as
      | {
          id: string;
          amount_cents: number;
          phone_number: string;
          merchant_request_id: string;
          checkout_request_id: string;
          status: string;
        }
      | undefined;

    if (!deposit) {
      res.status(404).json({ error: 'Deposit not found' });
      return;
    }
    if (deposit.checkout_request_id.startsWith('TILL_MANUAL_')) {
      res.status(403).json({
        error: 'Manual Till deposits remain pending until verified by a Finance Officer or Administrator',
      });
      return;
    }

    const built = buildSandboxStkCallback({
      merchantRequestId: deposit.merchant_request_id,
      checkoutRequestId: deposit.checkout_request_id,
      outcome: parsed.data.outcome,
      amountKes: centsToKes(deposit.amount_cents),
      phone: deposit.phone_number,
    });

    const sigValid = verifyMpesaCallbackSignature(built.raw, built.signature);
    const result = creditConfirmedDeposit(db, {
      checkoutRequestId: deposit.checkout_request_id,
      mpesaReceiptNumber: built.mpesaReceipt,
      resultCode: built.payload.Body.stkCallback.ResultCode,
      resultDesc: built.payload.Body.stkCallback.ResultDesc,
      rawPayload: built.raw,
      signatureValid: sigValid,
    });

    const updatedDeposit = db.prepare('SELECT * FROM deposits WHERE id = ?').get(deposit.id);
    res.json({ result, deposit: updatedDeposit });
  });

  // ---------------------------------------------------------------------------
  // Investments
  // ---------------------------------------------------------------------------
  app.get('/api/investments', authRequired, (req, res) => {
    const investments = db
      .prepare(`
        SELECT i.*, p.name as product_name, p.category, p.return_type, p.risk_level,
               p.expected_return_bps, p.payment_frequency, p.duration_days
        FROM investments i
        JOIN investment_products p ON p.id = i.product_id
        WHERE i.user_id = ?
        ORDER BY i.created_at DESC
      `)
      .all(req.authUser!.id);
    res.json({ investments });
  });

  app.post('/api/investments', authRequired, financialMutationLimiter, (req, res) => {
    const schema = z.object({
      productId: z.string().min(1),
      amountKes: z.number().finite().positive(),
      acceptedTerms: z.literal(true),
      idempotencyKey: z.string().trim().min(8).max(120),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({
        error: parsed.error.issues[0]?.message || 'Valid investment details and terms acceptance required',
      });
      return;
    }

    try {
      const result = executeInvestment(db, {
        userId: req.authUser!.id,
        productId: parsed.data.productId,
        amountCents: kesToCents(parsed.data.amountKes),
        idempotencyKey: parsed.data.idempotencyKey,
        ipAddress: getClientIp(req),
      });
      res.status(result.duplicate ? 200 : 201).json(result);
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Investment failed' });
    }
  });

  // ---------------------------------------------------------------------------
  // Withdrawals (10% Fee + 24h Processing + 12h M-Pesa Delivery)
  // ---------------------------------------------------------------------------
  app.get('/api/withdrawals/quote', authRequired, (req, res) => {
    const amountKes = Number(req.query.amountKes);
    if (!Number.isFinite(amountKes) || amountKes <= 0) {
      res.status(400).json({ error: 'Valid positive KES amount required' });
      return;
    }
    const settings = getFinancialSettings(db);
    const breakdown = calculateWithdrawalBreakdown(kesToCents(amountKes), settings.withdrawalFeeBps);
    res.json({
      currency: 'KES',
      ...breakdown,
      processingHours: settings.withdrawalProcessingHours,
      deliveryHours: settings.withdrawalDeliveryHours,
      totalMaxHours: settings.withdrawalProcessingHours + settings.withdrawalDeliveryHours,
    });
  });

  app.get('/api/withdrawals', authRequired, (req, res) => {
    const withdrawals = db
      .prepare('SELECT * FROM withdrawals WHERE user_id = ? ORDER BY created_at DESC')
      .all(req.authUser!.id);
    res.json({ withdrawals });
  });

  app.post('/api/withdrawals', authRequired, financialMutationLimiter, (req, res) => {
    const schema = z.object({
      amountKes: z.number().finite().min(100).max(5_000_000),
      mpesaNumber: z.string().trim().min(9).max(20),
      idempotencyKey: z.string().trim().min(8).max(120),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message || 'Minimum withdrawal is KSh 100.00' });
      return;
    }

    const normalized = normalizeKenyanPhone(parsed.data.mpesaNumber);
    if (!normalized) {
      res.status(400).json({ error: 'Invalid Kenyan M-Pesa phone number' });
      return;
    }

    try {
      const result = requestWithdrawal(db, {
        userId: req.authUser!.id,
        requestedCents: kesToCents(parsed.data.amountKes),
        mpesaNumber: normalized,
        idempotencyKey: parsed.data.idempotencyKey,
        ipAddress: getClientIp(req),
      });
      res.status(result.duplicate ? 200 : 201).json(result);
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Withdrawal failed' });
    }
  });

  // ---------------------------------------------------------------------------
  // Refunds (10% Processing Fee)
  // ---------------------------------------------------------------------------
  app.get('/api/refunds/quote', authRequired, (req, res) => {
    const depositId = String(req.query.depositId || '');
    const deposit = db
      .prepare('SELECT * FROM deposits WHERE id = ? AND user_id = ?')
      .get(depositId, req.authUser!.id) as { amount_cents: number; status: string } | undefined;

    if (!deposit) {
      res.status(404).json({ error: 'Deposit not found' });
      return;
    }
    const settings = getFinancialSettings(db);
    const breakdown = calculateRefundBreakdown(deposit.amount_cents, settings.refundFeeBps);
    res.json({ currency: 'KES', depositStatus: deposit.status, ...breakdown });
  });

  app.get('/api/refunds', authRequired, (req, res) => {
    const refunds = db
      .prepare(`
        SELECT r.*, d.reference as deposit_reference, d.mpesa_receipt_number as original_mpesa_receipt
        FROM refunds r
        JOIN deposits d ON d.id = r.deposit_id
        WHERE r.user_id = ?
        ORDER BY r.created_at DESC
      `)
      .all(req.authUser!.id);
    res.json({ refunds });
  });

  app.post('/api/refunds', authRequired, financialMutationLimiter, (req, res) => {
    const schema = z.object({
      depositId: z.string().min(1),
      reason: z.string().trim().min(5).max(400),
      idempotencyKey: z.string().trim().min(8).max(120),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message || 'Valid deposit and reason required' });
      return;
    }

    try {
      const result = requestRefund(db, {
        userId: req.authUser!.id,
        depositId: parsed.data.depositId,
        reason: parsed.data.reason,
        idempotencyKey: parsed.data.idempotencyKey,
        ipAddress: getClientIp(req),
      });
      res.status(result.duplicate ? 200 : 201).json(result);
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Refund request failed' });
    }
  });

  // ---------------------------------------------------------------------------
  // Administration & Operations Portal (Role-Gated RBAC)
  // ---------------------------------------------------------------------------
  app.get('/api/admin/overview', authRequired, requireStaff, (_req, res) => {
    const totalUsers = (db.prepare('SELECT COUNT(*) as c FROM users').get() as { c: number }).c;
    const verifiedInvestors = (
      db
        .prepare("SELECT COUNT(*) as c FROM users WHERE role = 'INVESTOR' AND status = 'VERIFIED'")
        .get() as { c: number }
    ).c;

    const totalDepositsCents = (
      db
        .prepare("SELECT COALESCE(SUM(amount_cents), 0) as s FROM deposits WHERE status = 'COMPLETED'")
        .get() as { s: number }
    ).s;

    const totalWithdrawalsCents = (
      db
        .prepare(
          "SELECT COALESCE(SUM(net_cents), 0) as s FROM withdrawals WHERE status = 'PAID_SUCCESSFULLY'"
        )
        .get() as { s: number }
    ).s;

    const totalInvestmentCapitalCents = (
      db
        .prepare(
          "SELECT COALESCE(SUM(principal_cents), 0) as s FROM investments WHERE status = 'ACTIVE'"
        )
        .get() as { s: number }
    ).s;

    const activeInvestmentsCount = (
      db.prepare("SELECT COUNT(*) as c FROM investments WHERE status = 'ACTIVE'").get() as {
        c: number;
      }
    ).c;

    const returnsPaidCents = (
      db
        .prepare("SELECT COALESCE(SUM(net_return_cents), 0) as s FROM returns WHERE status = 'PAID'")
        .get() as { s: number }
    ).s;

    const pendingTransactionsCount = (
      db
        .prepare(
          `SELECT
            (SELECT COUNT(*) FROM deposits WHERE status = 'PENDING') +
            (SELECT COUNT(*) FROM withdrawals WHERE status IN ('REQUEST_SUBMITTED','UNDER_REVIEW','PROCESSING','APPROVED','PAYMENT_INITIATED')) +
            (SELECT COUNT(*) FROM refunds WHERE status IN ('REQUESTED','UNDER_REVIEW','APPROVED','PROCESSING')) as c`
        )
        .get() as { c: number }
    ).c;

    const withdrawalFeesCents = (
      db
        .prepare(
          "SELECT COALESCE(SUM(amount_cents), 0) as s FROM fees WHERE fee_type = 'WITHDRAWAL_FEE'"
        )
        .get() as { s: number }
    ).s;

    const refundFeesCents = (
      db
        .prepare(
          "SELECT COALESCE(SUM(amount_cents), 0) as s FROM fees WHERE fee_type = 'REFUND_PROCESSING_FEE'"
        )
        .get() as { s: number }
    ).s;

    const pendingRefundsCount = (
      db
        .prepare(
          "SELECT COUNT(*) as c FROM refunds WHERE status IN ('REQUESTED','UNDER_REVIEW','APPROVED','PROCESSING')"
        )
        .get() as { c: number }
    ).c;

    const sla = scanWithdrawalSlaDeadlines(db);
    const reconciliation = runFinancialReconciliation(db);

    res.json({
      currency: 'KES',
      metrics: {
        totalUsers,
        verifiedInvestors,
        totalDepositsCents,
        totalWithdrawalsCents,
        totalInvestmentCapitalCents,
        activeInvestmentsCount,
        returnsPaidCents,
        pendingTransactionsCount,
        withdrawalFeesCents,
        refundFeesCents,
        platformRevenueCents: withdrawalFeesCents + refundFeesCents,
        pendingRefundsCount,
        withdrawalsApproachingDeadline: sla.approachingProcessing + sla.approachingDelivery,
        withdrawalsExceedingDeadline: sla.overdueProcessing + sla.overdueDelivery,
      },
      sla,
      reconciliation,
    });
  });

  app.get('/api/admin/users', authRequired, requireStaff, (_req, res) => {
    const users = db
      .prepare(`
        SELECT u.id, u.email, u.phone, u.role, u.status, u.email_verified, u.phone_verified,
               u.two_factor_enabled, u.created_at,
               p.full_name, p.county, p.national_id_masked, p.kra_pin_masked,
               w.available_cents, w.pending_cents, w.invested_cents
        FROM users u
        LEFT JOIN user_profiles p ON p.user_id = u.id
        LEFT JOIN wallets w ON w.user_id = u.id
        ORDER BY u.created_at DESC
      `)
      .all();
    res.json({ users });
  });

  app.post(
    '/api/admin/users/staff',
    authRequired,
    requireRoles([ROLES.ADMINISTRATOR, ROLES.SUPER_ADMINISTRATOR]),
    (req, res) => {
      const schema = z.object({
        fullName: z.string().trim().min(2).max(120),
        email: z.string().trim().email().toLowerCase(),
        phone: z.string().trim().min(9).max(20),
        password: z.string().min(8).max(128),
        role: z.enum([
          ROLES.CUSTOMER_SUPPORT,
          ROLES.FINANCE_OFFICER,
          ROLES.INVESTMENT_MANAGER,
          ROLES.COMPLIANCE_OFFICER,
          ROLES.ADMINISTRATOR,
        ]),
      });
      const parsed = schema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid staff user data' });
        return;
      }

      const normalizedPhone = normalizeKenyanPhone(parsed.data.phone);
      if (!normalizedPhone) {
        res.status(400).json({ error: 'Invalid Kenyan phone number' });
        return;
      }

      const exists = db
        .prepare('SELECT id FROM users WHERE email = ? OR phone = ?')
        .get(parsed.data.email, normalizedPhone);
      if (exists) {
        res.status(409).json({ error: 'Email or phone already registered' });
        return;
      }

      const userId = createUuid();
      const now = new Date().toISOString();
      db.transaction(() => {
        db.prepare(`
          INSERT INTO users (
            id, email, phone, password_hash, role, status, email_verified, phone_verified,
            two_factor_enabled, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, 'VERIFIED', 1, 1, 0, ?, ?)
        `).run(
          userId,
          parsed.data.email,
          normalizedPhone,
          hashPassword(parsed.data.password),
          parsed.data.role,
          now,
          now
        );
        db.prepare(`
          INSERT INTO user_profiles (user_id, full_name, mpesa_number, county, updated_at)
          VALUES (?, ?, ?, 'Nairobi', ?)
        `).run(userId, parsed.data.fullName, normalizedPhone, now);
        ensureUserFinancialAccounts(db, userId);

        writeAuditLog(db, {
          actorUserId: req.authUser!.id,
          actorRole: req.authUser!.role,
          action: 'STAFF_USER_CREATED',
          entityType: 'user',
          entityId: userId,
          newValue: { email: parsed.data.email, role: parsed.data.role },
          ipAddress: getClientIp(req),
        });
      })();

      res.status(201).json({ ok: true, userId });
    }
  );

  app.patch(
    '/api/admin/users/:id/status',
    authRequired,
    requireRoles([ROLES.COMPLIANCE_OFFICER, ROLES.ADMINISTRATOR, ROLES.SUPER_ADMINISTRATOR]),
    (req, res) => {
      const schema = z.object({
        status: z.enum([
          ACCOUNT_STATUSES.PENDING_VERIFICATION,
          ACCOUNT_STATUSES.VERIFIED,
          ACCOUNT_STATUSES.RESTRICTED,
          ACCOUNT_STATUSES.SUSPENDED,
          ACCOUNT_STATUSES.CLOSED,
        ]),
        reason: z.string().trim().max(300).optional(),
      });
      const parsed = schema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: 'Invalid account status' });
        return;
      }

      const target = db.prepare('SELECT id, status FROM users WHERE id = ?').get(req.params.id) as
        | { id: string; status: string }
        | undefined;
      if (!target) {
        res.status(404).json({ error: 'User not found' });
        return;
      }

      db.transaction(() => {
        db.prepare('UPDATE users SET status = ?, updated_at = ? WHERE id = ?').run(
          parsed.data.status,
          new Date().toISOString(),
          target.id
        );
        writeAuditLog(db, {
          actorUserId: req.authUser!.id,
          actorRole: req.authUser!.role,
          action: 'USER_STATUS_UPDATED',
          entityType: 'user',
          entityId: target.id,
          previousValue: { status: target.status },
          newValue: { status: parsed.data.status, reason: parsed.data.reason },
          ipAddress: getClientIp(req),
        });
        dispatchNotification(db, {
          userId: target.id,
          category: 'SECURITY',
          title: `Account Status Updated: ${parsed.data.status}`,
          message: `Your Trade Invest account status is now ${parsed.data.status}.${parsed.data.reason ? ` Note: ${parsed.data.reason}` : ''}`,
          channels: ['IN_APP', 'EMAIL'],
        });
      })();

      res.json({ ok: true });
    }
  );

  app.get(
    '/api/admin/kyc',
    authRequired,
    requireRoles([
      ROLES.COMPLIANCE_OFFICER,
      ROLES.CUSTOMER_SUPPORT,
      ROLES.ADMINISTRATOR,
      ROLES.SUPER_ADMINISTRATOR,
    ]),
    (_req, res) => {
      const submissions = db
        .prepare(`
          SELECT k.*, u.email, u.phone, u.status as user_status, p.full_name
          FROM identity_verifications k
          JOIN users u ON u.id = k.user_id
          LEFT JOIN user_profiles p ON p.user_id = u.id
          ORDER BY k.submitted_at DESC
        `)
        .all();
      res.json({ submissions });
    }
  );

  app.post(
    '/api/admin/kyc/:id/review',
    authRequired,
    requireRoles([ROLES.COMPLIANCE_OFFICER, ROLES.ADMINISTRATOR, ROLES.SUPER_ADMINISTRATOR]),
    (req, res) => {
      const schema = z.object({
        decision: z.enum(['APPROVED', 'REJECTED']),
        notes: z.string().trim().max(300).optional(),
      });
      const parsed = schema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: 'Valid decision required' });
        return;
      }

      const kyc = db
        .prepare('SELECT * FROM identity_verifications WHERE id = ?')
        .get(req.params.id) as { id: string; user_id: string; status: string } | undefined;

      if (!kyc) {
        res.status(404).json({ error: 'KYC submission not found' });
        return;
      }

      const now = new Date().toISOString();
      db.transaction(() => {
        db.prepare(`
          UPDATE identity_verifications
          SET status = ?, reviewed_by = ?, review_notes = ?, reviewed_at = ?
          WHERE id = ?
        `).run(parsed.data.decision, req.authUser!.id, parsed.data.notes || null, now, kyc.id);

        if (parsed.data.decision === 'APPROVED') {
          db.prepare("UPDATE users SET status = 'VERIFIED', updated_at = ? WHERE id = ?").run(
            now,
            kyc.user_id
          );
        }

        dispatchNotification(db, {
          userId: kyc.user_id,
          category: 'KYC',
          title:
            parsed.data.decision === 'APPROVED'
              ? 'Identity Verification Approved'
              : 'Identity Verification Requires Attention',
          message:
            parsed.data.decision === 'APPROVED'
              ? 'Your KYC identity verification is approved. Your account is now Verified and eligible for M-Pesa withdrawals.'
              : `Your KYC verification was rejected: ${parsed.data.notes || 'Please resubmit clear identification details.'}`,
          channels: ['IN_APP', 'EMAIL', 'SMS'],
        });

        writeAuditLog(db, {
          actorUserId: req.authUser!.id,
          actorRole: req.authUser!.role,
          action: `KYC_${parsed.data.decision}`,
          entityType: 'identity_verification',
          entityId: kyc.id,
          previousValue: { status: kyc.status },
          newValue: { status: parsed.data.decision, notes: parsed.data.notes },
          ipAddress: getClientIp(req),
        });
      })();

      res.json({ ok: true });
    }
  );

  // Withdrawal Management
  app.get('/api/admin/withdrawals', authRequired, requireStaff, (_req, res) => {
    const withdrawals = db
      .prepare(`
        SELECT w.*, u.email, p.full_name,
               wl.available_cents as user_available_cents, wl.pending_cents as user_pending_cents
        FROM withdrawals w
        JOIN users u ON u.id = w.user_id
        LEFT JOIN user_profiles p ON p.user_id = u.id
        LEFT JOIN wallets wl ON wl.user_id = w.user_id
        ORDER BY w.created_at DESC
      `)
      .all();
    res.json({ withdrawals });
  });

  app.post(
    '/api/admin/withdrawals/:id/transition',
    authRequired,
    requireRoles([ROLES.FINANCE_OFFICER, ROLES.ADMINISTRATOR, ROLES.SUPER_ADMINISTRATOR]),
    (req, res) => {
      const schema = z.object({
        nextStatus: z.enum([
          WITHDRAWAL_STATUSES.UNDER_REVIEW,
          WITHDRAWAL_STATUSES.PROCESSING,
          WITHDRAWAL_STATUSES.APPROVED,
          WITHDRAWAL_STATUSES.PAYMENT_INITIATED,
          WITHDRAWAL_STATUSES.PAID_SUCCESSFULLY,
          WITHDRAWAL_STATUSES.FAILED,
          WITHDRAWAL_STATUSES.REJECTED,
        ]),
        mpesaTransactionRef: z.string().trim().max(80).optional(),
        reason: z.string().trim().max(300).optional(),
      });
      const parsed = schema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: 'Invalid transition payload' });
        return;
      }

      try {
        const updated = transitionWithdrawalStatus(db, {
          withdrawalId: req.params.id,
          nextStatus: parsed.data.nextStatus,
          actorUserId: req.authUser!.id,
          actorRole: req.authUser!.role,
          mpesaTransactionRef: parsed.data.mpesaTransactionRef,
          reason: parsed.data.reason,
          ipAddress: getClientIp(req),
        }) as { user_id: string };
        const userWallet = db
          .prepare('SELECT available_cents, pending_cents, invested_cents FROM wallets WHERE user_id = ?')
          .get(updated.user_id);
        res.json({ withdrawal: updated, userWallet });
      } catch (err) {
        res.status(400).json({ error: err instanceof Error ? err.message : 'Transition failed' });
      }
    }
  );

  // Refund Management
  app.get('/api/admin/refunds', authRequired, requireStaff, (_req, res) => {
    const refunds = db
      .prepare(`
        SELECT r.*, u.email, p.full_name, d.reference as deposit_reference, d.mpesa_receipt_number,
               wl.available_cents as user_available_cents, wl.pending_cents as user_pending_cents
        FROM refunds r
        JOIN users u ON u.id = r.user_id
        LEFT JOIN user_profiles p ON p.user_id = u.id
        LEFT JOIN wallets wl ON wl.user_id = r.user_id
        JOIN deposits d ON d.id = r.deposit_id
        ORDER BY r.created_at DESC
      `)
      .all();
    res.json({ refunds });
  });

  app.post(
    '/api/admin/refunds/:id/transition',
    authRequired,
    requireRoles([ROLES.FINANCE_OFFICER, ROLES.ADMINISTRATOR, ROLES.SUPER_ADMINISTRATOR]),
    (req, res) => {
      const schema = z.object({
        nextStatus: z.enum([
          REFUND_STATUSES.UNDER_REVIEW,
          REFUND_STATUSES.APPROVED,
          REFUND_STATUSES.PROCESSING,
          REFUND_STATUSES.COMPLETED,
          REFUND_STATUSES.REJECTED,
          REFUND_STATUSES.FAILED,
        ]),
        reviewNotes: z.string().trim().max(300).optional(),
        mpesaReceipt: z.string().trim().max(80).optional(),
      });
      const parsed = schema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: 'Invalid refund transition payload' });
        return;
      }

      try {
        const updated = transitionRefundStatus(db, {
          refundId: req.params.id,
          nextStatus: parsed.data.nextStatus,
          actorUserId: req.authUser!.id,
          actorRole: req.authUser!.role,
          reviewNotes: parsed.data.reviewNotes,
          mpesaReceipt: parsed.data.mpesaReceipt,
          ipAddress: getClientIp(req),
        }) as { user_id: string };
        const userWallet = db
          .prepare('SELECT available_cents, pending_cents, invested_cents FROM wallets WHERE user_id = ?')
          .get(updated.user_id);
        res.json({ refund: updated, userWallet });
      } catch (err) {
        res.status(400).json({ error: err instanceof Error ? err.message : 'Refund transition failed' });
      }
    }
  );

  // Deposits & Financial Reconciliation
  app.get('/api/admin/deposits', authRequired, requireStaff, (_req, res) => {
    const deposits = db
      .prepare(`
        SELECT d.*, u.email, p.full_name,
               wl.available_cents as user_available_cents, wl.pending_cents as user_pending_cents
        FROM deposits d
        JOIN users u ON u.id = d.user_id
        LEFT JOIN user_profiles p ON p.user_id = u.id
        LEFT JOIN wallets wl ON wl.user_id = d.user_id
        ORDER BY d.created_at DESC
      `)
      .all();
    const callbacks = db
      .prepare('SELECT * FROM payment_callbacks ORDER BY created_at DESC LIMIT 30')
      .all();
    res.json({ deposits, callbacks });
  });

  app.post(
    '/api/admin/deposits/:id/confirm-till',
    authRequired,
    requireRoles([ROLES.FINANCE_OFFICER, ROLES.ADMINISTRATOR, ROLES.SUPER_ADMINISTRATOR]),
    (req, res) => {
      const schema = z.object({
        decision: z.enum(['CONFIRMED', 'REJECTED']),
        reason: z.string().trim().max(240).optional(),
      });
      const parsed = schema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: 'Valid decision (CONFIRMED or REJECTED) required' });
        return;
      }

      const deposit = db
        .prepare('SELECT * FROM deposits WHERE id = ?')
        .get(req.params.id) as
        | {
            id: string;
            user_id: string;
            reference: string;
            checkout_request_id: string;
            mpesa_receipt_number: string | null;
            till_number: string;
            amount_cents: number;
            status: string;
          }
        | undefined;

      if (!deposit) {
        res.status(404).json({ error: 'Deposit not found' });
        return;
      }
      if (deposit.status !== 'PENDING') {
        res.status(400).json({ error: `Deposit is already ${deposit.status}` });
        return;
      }

      const receipt = deposit.mpesa_receipt_number || generateReference('TILL');
      const isConfirmed = parsed.data.decision === 'CONFIRMED';
      const payloadJson = JSON.stringify({
        source: 'ADMIN_TILL_VERIFICATION',
        tillNumber: deposit.till_number,
        verifiedBy: req.authUser!.email,
        decision: parsed.data.decision,
      });

      try {
        const result = creditConfirmedDeposit(db, {
          checkoutRequestId: deposit.checkout_request_id,
          mpesaReceiptNumber: receipt,
          resultCode: isConfirmed ? 0 : 1,
          resultDesc: isConfirmed
            ? `Till ${deposit.till_number} payment verified by ${req.authUser!.email}`
            : parsed.data.reason || 'M-Pesa Till confirmation code could not be matched',
          rawPayload: payloadJson,
          signatureValid: true,
        });

        writeAuditLog(db, {
          actorUserId: req.authUser!.id,
          actorRole: req.authUser!.role,
          action: isConfirmed ? 'TILL_DEPOSIT_CONFIRMED' : 'TILL_DEPOSIT_REJECTED',
          entityType: 'deposit',
          entityId: deposit.id,
          newValue: {
            reference: deposit.reference,
            tillNumber: deposit.till_number,
            mpesaReceipt: receipt,
            result: result.status,
          },
          ipAddress: getClientIp(req),
        });

        const userWallet = db
          .prepare('SELECT available_cents, pending_cents, invested_cents FROM wallets WHERE user_id = ?')
          .get(deposit.user_id);

        res.json({
          result,
          deposit: db.prepare('SELECT * FROM deposits WHERE id = ?').get(deposit.id),
          userWallet,
        });
      } catch (err) {
        res.status(409).json({
          error: err instanceof Error ? err.message : 'Unable to confirm Till deposit',
        });
      }
    }
  );

  app.post(
    '/api/admin/reconcile',
    authRequired,
    requireRoles([ROLES.FINANCE_OFFICER, ROLES.ADMINISTRATOR, ROLES.SUPER_ADMINISTRATOR]),
    (req, res) => {
      const reconciliation = runFinancialReconciliation(db);
      writeAuditLog(db, {
        actorUserId: req.authUser!.id,
        actorRole: req.authUser!.role,
        action: 'FINANCIAL_RECONCILIATION_RUN',
        entityType: 'ledger',
        entityId: 'global',
        newValue: reconciliation,
        ipAddress: getClientIp(req),
      });
      res.json({ reconciliation });
    }
  );

  // Investment Products & Returns Distribution
  app.post(
    '/api/admin/products',
    authRequired,
    requireRoles([ROLES.INVESTMENT_MANAGER, ROLES.ADMINISTRATOR, ROLES.SUPER_ADMINISTRATOR]),
    (req, res) => {
      const schema = z.object({
        name: z.string().trim().min(3).max(160),
        category: z.enum(INVESTMENT_CATEGORIES),
        description: z.string().trim().min(10).max(800),
        minAmountKes: z.number().finite().positive(),
        maxAmountKes: z.number().finite().positive(),
        durationDays: z.number().int().positive().max(3650),
        expectedReturnPercent: z.number().finite().min(0).max(100),
        returnType: z.enum(['GUARANTEED', 'PROJECTED']),
        riskLevel: z.enum(['LOW', 'MEDIUM', 'HIGH']),
        paymentFrequency: z.string().trim().min(3).max(80),
        managementFeePercent: z.number().finite().min(0).max(15).default(1),
        termsText: z.string().trim().min(10).max(2000),
        riskDisclosure: z.string().trim().min(10).max(2000),
        regulatoryNote: z.string().trim().min(5).max(1000),
      });
      const parsed = schema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid product data' });
        return;
      }

      const d = parsed.data;
      if (d.maxAmountKes < d.minAmountKes) {
        res.status(400).json({ error: 'Maximum amount must exceed minimum amount' });
        return;
      }

      const id = createUuid();
      const slug = `${d.name
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/(^-|-$)/g, '')}-${Date.now().toString(36)}`;
      const now = new Date().toISOString();
      const maturityDate = new Date(Date.now() + d.durationDays * 86400 * 1000)
        .toISOString()
        .slice(0, 10);

      const imageByCategory: Record<string, string> = {
        'Fixed Income': '/src/assets/images/asset_fixed_income_1795715392458.jpg',
        'Collective Investment Schemes': '/src/assets/images/asset_fixed_income_1795715392458.jpg',
        'Real Estate': '/src/assets/images/asset_real_estate_1795715392603.jpg',
        Agribusiness: '/src/assets/images/asset_agribusiness_1795715392729.jpg',
        'Oil & Energy': '/src/assets/images/asset_oil_energy_1795808898552.jpg',
        'Business Investments': '/src/assets/images/trade_invest_hero_1795715392111.jpg',
      };

      db.prepare(`
        INSERT INTO investment_products (
          id, slug, name, category, description, min_amount_cents, max_amount_cents,
          duration_days, expected_return_bps, return_type, risk_level, payment_frequency,
          maturity_date, management_fee_bps, status, terms_text, risk_disclosure,
          regulatory_note, image_url, created_by, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'OPEN', ?, ?, ?, ?, ?, ?, ?)
      `).run(
        id,
        slug,
        d.name,
        d.category,
        d.description,
        kesToCents(d.minAmountKes),
        kesToCents(d.maxAmountKes),
        d.durationDays,
        Math.round(d.expectedReturnPercent * 100),
        d.returnType,
        d.riskLevel,
        d.paymentFrequency,
        maturityDate,
        Math.round(d.managementFeePercent * 100),
        d.termsText,
        d.riskDisclosure,
        d.regulatoryNote,
        imageByCategory[d.category] || '/src/assets/images/trade_invest_hero_1795715392111.jpg',
        req.authUser!.id,
        now,
        now
      );

      writeAuditLog(db, {
        actorUserId: req.authUser!.id,
        actorRole: req.authUser!.role,
        action: 'PRODUCT_CREATED',
        entityType: 'investment_product',
        entityId: id,
        newValue: { name: d.name, category: d.category, expectedReturnPercent: d.expectedReturnPercent },
        ipAddress: getClientIp(req),
      });

      res.status(201).json({ product: db.prepare('SELECT * FROM investment_products WHERE id = ?').get(id) });
    }
  );

  app.patch(
    '/api/admin/products/:id',
    authRequired,
    requireRoles([ROLES.INVESTMENT_MANAGER, ROLES.ADMINISTRATOR, ROLES.SUPER_ADMINISTRATOR]),
    (req, res) => {
      const schema = z.object({
        status: z.enum(['OPEN', 'PAUSED', 'CLOSED', 'MATURED']),
      });
      const parsed = schema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: 'Invalid product status' });
        return;
      }

      db.prepare('UPDATE investment_products SET status = ?, updated_at = ? WHERE id = ?').run(
        parsed.data.status,
        new Date().toISOString(),
        req.params.id
      );
      res.json({ ok: true });
    }
  );

  app.get('/api/admin/investments', authRequired, requireStaff, (_req, res) => {
    const investments = db
      .prepare(`
        SELECT i.*, p.name as product_name, p.category, u.email, prof.full_name
        FROM investments i
        JOIN investment_products p ON p.id = i.product_id
        JOIN users u ON u.id = i.user_id
        LEFT JOIN user_profiles prof ON prof.user_id = u.id
        ORDER BY i.created_at DESC
      `)
      .all();
    const returns = db
      .prepare(`
        SELECT r.*, p.name as product_name, u.email
        FROM returns r
        JOIN investment_products p ON p.id = r.product_id
        JOIN users u ON u.id = r.user_id
        ORDER BY r.created_at DESC LIMIT 50
      `)
      .all();
    res.json({ investments, returns });
  });

  app.post(
    '/api/admin/returns/distribute',
    authRequired,
    requireRoles([
      ROLES.FINANCE_OFFICER,
      ROLES.INVESTMENT_MANAGER,
      ROLES.ADMINISTRATOR,
      ROLES.SUPER_ADMINISTRATOR,
    ]),
    (req, res) => {
      const schema = z.object({
        investmentId: z.string().min(1),
        returnKes: z.number().finite().positive(),
        returnPeriod: z.string().trim().min(2).max(60),
        maturePrincipal: z.boolean().optional(),
      });
      const parsed = schema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: 'Valid investment return parameters required' });
        return;
      }

      try {
        const ret = distributeInvestmentReturn(db, {
          investmentId: parsed.data.investmentId,
          grossReturnCents: kesToCents(parsed.data.returnKes),
          returnPeriod: parsed.data.returnPeriod,
          maturePrincipal: parsed.data.maturePrincipal,
          actorUserId: req.authUser!.id,
          actorRole: req.authUser!.role,
          ipAddress: getClientIp(req),
        });
        res.status(201).json({ returnRecord: ret });
      } catch (err) {
        res.status(400).json({ error: err instanceof Error ? err.message : 'Return distribution failed' });
      }
    }
  );

  // Fee & Timeline Configuration (with audit history)
  app.get('/api/admin/settings', authRequired, requireStaff, (_req, res) => {
    const settings = getFinancialSettings(db);
    const history = db
      .prepare(`
        SELECT h.*, u.email as changed_by_email
        FROM system_settings_history h
        LEFT JOIN users u ON u.id = h.changed_by
        ORDER BY h.changed_at DESC LIMIT 50
      `)
      .all();
    res.json({ settings, history });
  });

  app.put(
    '/api/admin/settings',
    authRequired,
    requireRoles([ROLES.ADMINISTRATOR, ROLES.SUPER_ADMINISTRATOR]),
    (req, res) => {
      const schema = z.object({
        withdrawalFeePercent: z.number().finite().min(0).max(50),
        refundFeePercent: z.number().finite().min(0).max(50),
        withdrawalProcessingHours: z.number().int().min(1).max(168),
        withdrawalDeliveryHours: z.number().int().min(1).max(168),
        mpesaTillNumber: z
          .string()
          .trim()
          .refine((v) => isValidMpesaTillNumber(v), 'M-Pesa Till number must be 5 to 8 digits')
          .optional(),
        reason: z.string().trim().min(3).max(250),
        totpCode: z.string().optional(),
      });
      const parsed = schema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid settings payload' });
        return;
      }

      // Enforce MFA verification if admin has 2FA enabled
      const adminUser = db
        .prepare('SELECT two_factor_enabled, two_factor_secret_enc FROM users WHERE id = ?')
        .get(req.authUser!.id) as
        | { two_factor_enabled: number; two_factor_secret_enc: string | null }
        | undefined;

      if (adminUser?.two_factor_enabled === 1 && adminUser.two_factor_secret_enc) {
        const secret = decryptSensitive(adminUser.two_factor_secret_enc);
        if (!parsed.data.totpCode || !verifyTotpCode(secret, parsed.data.totpCode)) {
          res.status(403).json({
            error: 'Two-factor authentication code required to update financial fee settings',
          });
          return;
        }
      }

      const now = new Date().toISOString();
      const updates: Array<[string, string]> = [
        ['withdrawal_fee_bps', String(Math.round(parsed.data.withdrawalFeePercent * 100))],
        ['refund_fee_bps', String(Math.round(parsed.data.refundFeePercent * 100))],
        ['withdrawal_processing_hours', String(parsed.data.withdrawalProcessingHours)],
        ['withdrawal_delivery_hours', String(parsed.data.withdrawalDeliveryHours)],
      ];
      if (parsed.data.mpesaTillNumber) {
        updates.push(['mpesa_till_number', parsed.data.mpesaTillNumber]);
      }

      db.transaction(() => {
        for (const [key, newValue] of updates) {
          const prev = db
            .prepare('SELECT value FROM system_settings WHERE key = ?')
            .get(key) as { value: string };
          if (prev && prev.value !== newValue) {
            db.prepare(
              'UPDATE system_settings SET value = ?, updated_by = ?, updated_at = ? WHERE key = ?'
            ).run(newValue, req.authUser!.id, now, key);
            db.prepare(`
              INSERT INTO system_settings_history (
                id, setting_key, previous_value, new_value, changed_by, changed_at, reason
              ) VALUES (?, ?, ?, ?, ?, ?, ?)
            `).run(createUuid(), key, prev.value, newValue, req.authUser!.id, now, parsed.data.reason);
          }
        }
        writeAuditLog(db, {
          actorUserId: req.authUser!.id,
          actorRole: req.authUser!.role,
          action: 'FINANCIAL_SETTINGS_UPDATED',
          entityType: 'system_settings',
          entityId: 'global',
          newValue: parsed.data,
          ipAddress: getClientIp(req),
        });
      })();

      res.json({ settings: getFinancialSettings(db) });
    }
  );

  // Reports & Audit Logs
  app.get('/api/admin/reports', authRequired, requireStaff, (req, res) => {
    const period = String(req.query.period || 'monthly');
    const daysMap: Record<string, number> = {
      daily: 1,
      weekly: 7,
      monthly: 30,
      annual: 365,
    };
    const days = daysMap[period] ?? 30;
    const sinceIso = new Date(Date.now() - days * 86400 * 1000).toISOString();

    const deposits = db
      .prepare(
        "SELECT COUNT(*) as count, COALESCE(SUM(amount_cents), 0) as total_cents FROM deposits WHERE status = 'COMPLETED' AND created_at >= ?"
      )
      .get(sinceIso) as { count: number; total_cents: number };

    const withdrawals = db
      .prepare(
        "SELECT COUNT(*) as count, COALESCE(SUM(requested_cents), 0) as requested_cents, COALESCE(SUM(fee_cents), 0) as fee_cents, COALESCE(SUM(net_cents), 0) as net_cents FROM withdrawals WHERE status = 'PAID_SUCCESSFULLY' AND created_at >= ?"
      )
      .get(sinceIso) as {
      count: number;
      requested_cents: number;
      fee_cents: number;
      net_cents: number;
    };

    const refunds = db
      .prepare(
        "SELECT COUNT(*) as count, COALESCE(SUM(original_amount_cents), 0) as original_cents, COALESCE(SUM(fee_cents), 0) as fee_cents, COALESCE(SUM(net_refund_cents), 0) as net_cents FROM refunds WHERE status = 'COMPLETED' AND created_at >= ?"
      )
      .get(sinceIso) as {
      count: number;
      original_cents: number;
      fee_cents: number;
      net_cents: number;
    };

    const investments = db
      .prepare(
        'SELECT COUNT(*) as count, COALESCE(SUM(principal_cents), 0) as total_cents FROM investments WHERE created_at >= ?'
      )
      .get(sinceIso) as { count: number; total_cents: number };

    const returns = db
      .prepare(
        "SELECT COUNT(*) as count, COALESCE(SUM(net_return_cents), 0) as total_cents FROM returns WHERE status = 'PAID' AND created_at >= ?"
      )
      .get(sinceIso) as { count: number; total_cents: number };

    const recentTransactions = db
      .prepare(`
        SELECT t.*, u.email
        FROM transactions t
        LEFT JOIN users u ON u.id = t.user_id
        WHERE t.created_at >= ?
        ORDER BY t.created_at DESC LIMIT 200
      `)
      .all(sinceIso);

    res.json({
      currency: 'KES',
      period,
      sinceIso,
      generatedAt: new Date().toISOString(),
      summary: {
        deposits,
        withdrawals,
        refunds,
        investments,
        returns,
        totalFeesCollectedCents: withdrawals.fee_cents + refunds.fee_cents,
      },
      transactions: recentTransactions,
    });
  });

  app.get('/api/admin/audit-logs', authRequired, requireStaff, (_req, res) => {
    const logs = db
      .prepare(`
        SELECT a.*, u.email as actor_email
        FROM audit_logs a
        LEFT JOIN users u ON u.id = a.actor_user_id
        ORDER BY a.created_at DESC LIMIT 100
      `)
      .all();
    res.json({ logs });
  });

  app.post('/api/admin/sla-scan', authRequired, requireStaff, (_req, res) => {
    const sla = scanWithdrawalSlaDeadlines(db);
    if (
      sla.approachingProcessing > 0 ||
      sla.overdueProcessing > 0 ||
      sla.approachingDelivery > 0 ||
      sla.overdueDelivery > 0
    ) {
      dispatchNotification(db, {
        targetRole: ROLES.FINANCE_OFFICER,
        category: 'WITHDRAWAL_SLA',
        title: 'Withdrawal Deadline Alert',
        message: `SLA Scan: ${sla.approachingProcessing} approaching 24h review, ${sla.overdueProcessing} overdue 24h review, ${sla.approachingDelivery} approaching 12h M-Pesa delivery, ${sla.overdueDelivery} overdue delivery.`,
        channels: ['IN_APP'],
      });
    }
    res.json({ sla });
  });

  return app;
}
