# Trade Invest — Platform, API & Deployment Guide

## 1. Financial Policy & Currency Configuration

- **Primary Currency**: Kenyan Shilling (`KES` / `KSh`) across all wallets, deposits, investments, fees, returns, withdrawals, refunds, and PDF/Excel reports.
- **Withdrawal Fee**: `10%` deducted automatically from the requested withdrawal amount and booked to `PLATFORM_WITHDRAWAL_FEE_REVENUE`. Example: `KSh 10,000.00` requested -> `KSh 1,000.00` fee -> `KSh 9,000.00` net payable.
- **Withdrawal Processing Timeline**:
  - **Stage 1**: Processing & approval within **24 hours**.
  - **Stage 2**: M-Pesa payment delivery within **12 additional hours** after approval (**36 hours total max**).
- **Refund Processing Fee**: `10%` deducted automatically from eligible deposit refunds and booked to `PLATFORM_REFUND_FEE_REVENUE`. Example: `KSh 10,000.00` deposit -> `KSh 1,000.00` fee -> `KSh 9,000.00` net refund.

## 2. REST API Reference

### Public & Configuration
- `GET /api/health` — Service health check.
- `GET /api/config/public` — Active fee percentages, processing/delivery SLA hours, M-Pesa mode, and admin claim status.
- `GET /api/products?category=&risk=&returnType=` — List approved investment products in KES.

### Authentication, Verification & Security
- `POST /api/auth/register` — Register an investor account and issue email/phone OTPs.
- `POST /api/auth/admin-bootstrap` — One-time first-run Super Administrator claim (locks permanently once claimed).
- `POST /api/auth/login` — Email/password login with optional TOTP 2FA verification.
- `POST /api/auth/logout` — Revoke active session token.
- `POST /api/auth/request-otp` / `POST /api/auth/verify-otp` — Email & SMS verification codes.
- `POST /api/auth/reset-password` — OTP-verified password reset.
- `GET /api/auth/me` — Current user profile, KYC status, active devices, and login history.
- `POST /api/auth/2fa/setup` / `enable` / `disable` — TOTP authenticator management.
- `DELETE /api/auth/devices/:sessionId` — Revoke remote session device.

### Investor Operations (`Authorization: Bearer <token>`)
- `PUT /api/investor/profile` — Update investor profile and M-Pesa number.
- `POST /api/investor/kyc` — Submit National ID / Passport & KRA PIN (encrypted at rest with AES-256-GCM).
- `GET /api/investor/dashboard` — Portfolio valuation, asset allocation, performance series, maturities, and transactions.
- `GET /api/investor/transactions` — Double-entry ledger history with debit/credit lines.
- `POST /api/deposits/stk-push` — Initiate Safaricom M-Pesa STK Push deposit in KES (no PIN collected or stored).
- `POST /api/mpesa/callback` — Signature-verified Daraja STK Push callback handler.
- `POST /api/investments` — Idempotent investment subscription (`idempotencyKey` required).
- `GET /api/withdrawals/quote?amountKes=` — Calculate 10% withdrawal fee and net KES payable.
- `POST /api/withdrawals` — Submit verified investor withdrawal request (reserves funds, starts 24h SLA).
- `GET /api/refunds/quote?depositId=` — Calculate 10% refund processing fee.
- `POST /api/refunds` — Submit deposit refund request (prevents duplicate refunds).

### Administration & Operations (Role-Gated RBAC)
- `GET /api/admin/overview` — Platform totals in KES, SLA deadline counters, and double-entry reconciliation status.
- `GET /api/admin/users` / `POST /api/admin/users/staff` / `PATCH /api/admin/users/:id/status` — User & role lifecycle management.
- `GET /api/admin/kyc` / `POST /api/admin/kyc/:id/review` — Compliance KYC approval/rejection.
- `GET /api/admin/withdrawals` / `POST /api/admin/withdrawals/:id/transition` — Stage 1 approval (10% fee) and Stage 2 M-Pesa settlement or reversal.
- `GET /api/admin/refunds` / `POST /api/admin/refunds/:id/transition` — Refund approval & settlement (10% fee).
- `POST /api/admin/reconcile` — Run ledger-to-wallet reconciliation check.
- `POST /api/admin/products` / `PATCH /api/admin/products/:id` — Product creation & lifecycle.
- `POST /api/admin/returns/distribute` — Credit KES investment returns and settle maturities.
- `GET /api/admin/settings` / `PUT /api/admin/settings` — Update fee & SLA timeline settings with audit history.
- `GET /api/admin/reports?period=daily|weekly|monthly|annual` — KES financial reporting for PDF/Excel export.
- `GET /api/admin/audit-logs` — Immutable audit log feed.

## 3. Deployment & Production Checklist

1. Configure server environment variables (never expose to client):
   - `SESSION_SECRET` (32+ random bytes)
   - `APP_ENCRYPTION_KEY` (32+ random bytes for National ID / KRA PIN / 2FA encryption)
   - `ADMIN_BOOTSTRAP_PASSCODE` (optional extra gate for initial Super Admin claim)
   - `MPESA_ENV=production`, `MPESA_CONSUMER_KEY`, `MPESA_CONSUMER_SECRET`, `MPESA_SHORTCODE`, `MPESA_PASSKEY`, `MPESA_CALLBACK_SECRET`
2. Build & start:
   ```bash
   npm install
   npm test
   npm run build
   npm start
   ```
3. Regulatory Note: Before enabling public investment collection in Kenya, obtain applicable Capital Markets Authority (CMA) / Central Bank of Kenya (CBK) authorizations, Safaricom Daraja Paybill/B2C production go-live sign-off, and Kenya Office of the Data Protection Commissioner (ODPC) registration.
