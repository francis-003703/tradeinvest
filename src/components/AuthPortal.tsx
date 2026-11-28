import { useState, type FormEvent } from 'react';
import { ArrowRight, ShieldCheck, Smartphone, Sun, Moon, X } from 'lucide-react';
import { apiFetch, setAuthToken } from '../lib/api.ts';
import type { AuthUser, InvestmentProduct, PublicConfig } from '../lib/types.ts';
import { formatKES, INVESTMENT_CATEGORIES } from '../shared/finance.ts';
import { TradeInvestLogo } from './TradeInvestLogo.tsx';

type AuthMode = 'login' | 'register' | 'reset' | 'admin_claim';

export function AuthPortal({
  publicConfig,
  products,
  darkMode,
  onToggleDarkMode,
  onAuthenticated,
}: {
  publicConfig: PublicConfig;
  products: InvestmentProduct[];
  darkMode: boolean;
  onToggleDarkMode: () => void;
  onAuthenticated: (user: AuthUser, sandboxCodes?: { emailOtp: string; phoneOtp: string }) => void;
}) {
  const [authModalOpen, setAuthModalOpen] = useState(false);
  const [mode, setMode] = useState<AuthMode>('login');
  const [selectedCategory, setSelectedCategory] = useState<string>('ALL');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [info, setInfo] = useState('');

  // Login fields
  const [loginEmail, setLoginEmail] = useState('');
  const [loginPassword, setLoginPassword] = useState('');
  const [requires2fa, setRequires2fa] = useState(false);
  const [totpCode, setTotpCode] = useState('');

  // Register fields
  const [regName, setRegName] = useState('');
  const [regEmail, setRegEmail] = useState('');
  const [regPhone, setRegPhone] = useState('');
  const [regCounty, setRegCounty] = useState('Nairobi');
  const [regPassword, setRegPassword] = useState('');

  // Reset fields
  const [resetEmail, setResetEmail] = useState('');
  const [resetCode, setResetCode] = useState('');
  const [resetNewPass, setResetNewPass] = useState('');
  const [resetRequested, setResetRequested] = useState(false);

  // Admin Claim fields
  const [adminName, setAdminName] = useState('');
  const [adminEmail, setAdminEmail] = useState('');
  const [adminPhone, setAdminPhone] = useState('');
  const [adminPassword, setAdminPassword] = useState('');
  const [adminPasscode, setAdminPasscode] = useState('');

  const openModal = (nextMode: AuthMode) => {
    setMode(nextMode);
    setError('');
    setInfo('');
    setRequires2fa(false);
    setAuthModalOpen(true);
  };

  async function handleLogin(e: FormEvent) {
    e.preventDefault();
    setError('');
    setLoading(true);
    try {
      const res = await apiFetch<{
        requiresTwoFactor?: boolean;
        token?: string;
        user?: AuthUser;
      }>('/api/auth/login', {
        method: 'POST',
        body: JSON.stringify({
          email: loginEmail,
          password: loginPassword,
          totpCode: requires2fa ? totpCode : undefined,
        }),
      });
      if (res.requiresTwoFactor) {
        setRequires2fa(true);
        setInfo('Enter the 6-digit code from your authenticator app.');
        return;
      }
      if (res.token && res.user) {
        setAuthToken(res.token);
        onAuthenticated(res.user);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Sign-in failed');
    } finally {
      setLoading(false);
    }
  }

  async function handleRegister(e: FormEvent) {
    e.preventDefault();
    setError('');
    setLoading(true);
    try {
      const res = await apiFetch<{
        token: string;
        user: AuthUser;
        sandboxVerificationCodes?: { emailOtp: string; phoneOtp: string };
      }>('/api/auth/register', {
        method: 'POST',
        body: JSON.stringify({
          fullName: regName,
          email: regEmail,
          phone: regPhone,
          county: regCounty,
          password: regPassword,
        }),
      });
      setAuthToken(res.token);
      onAuthenticated(res.user, res.sandboxVerificationCodes);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Registration failed');
    } finally {
      setLoading(false);
    }
  }

  async function handleResetRequest(e: FormEvent) {
    e.preventDefault();
    setError('');
    setLoading(true);
    try {
      const res = await apiFetch<{ message: string; sandboxOtp?: string }>('/api/auth/request-otp', {
        method: 'POST',
        body: JSON.stringify({ email: resetEmail, purpose: 'PASSWORD_RESET' }),
      });
      setResetRequested(true);
      setInfo(
        res.sandboxOtp
          ? `${res.message} Sandbox code: ${res.sandboxOtp}`
          : res.message
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to request reset code');
    } finally {
      setLoading(false);
    }
  }

  async function handleResetConfirm(e: FormEvent) {
    e.preventDefault();
    setError('');
    setLoading(true);
    try {
      await apiFetch('/api/auth/reset-password', {
        method: 'POST',
        body: JSON.stringify({
          email: resetEmail,
          code: resetCode,
          newPassword: resetNewPass,
        }),
      });
      setMode('login');
      setLoginEmail(resetEmail);
      setResetRequested(false);
      setInfo('Password updated. Sign in with your new password.');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Password reset failed');
    } finally {
      setLoading(false);
    }
  }

  async function handleAdminClaim(e: FormEvent) {
    e.preventDefault();
    setError('');
    setLoading(true);
    const payload = JSON.stringify({
      fullName: adminName,
      email: adminEmail,
      phone: adminPhone,
      password: adminPassword,
      passcode: adminPasscode.trim() || undefined,
    });
    try {
      let res: { token: string; user: AuthUser };
      try {
        res = await apiFetch<{ token: string; user: AuthUser }>('/api/auth/first-run-setup', {
          method: 'POST',
          body: payload,
        });
      } catch (primaryErr) {
        const status =
          primaryErr && typeof primaryErr === 'object' && 'status' in primaryErr
            ? Number((primaryErr as { status: number }).status)
            : 0;
        if (status === 404 || status === 403) {
          res = await apiFetch<{ token: string; user: AuthUser }>('/api/auth/admin-bootstrap', {
            method: 'POST',
            body: payload,
          });
        } else {
          throw primaryErr;
        }
      }
      setAuthToken(res.token);
      onAuthenticated(res.user);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Admin setup failed');
    } finally {
      setLoading(false);
    }
  }

  return (
    <div className="min-h-screen bg-slate-50 text-slate-900 dark:bg-slate-950 dark:text-slate-100">
      {/* Top Bar Contract: 3 zones separated by gap-8 */}
      <header className="border-b border-slate-200 bg-white/95 backdrop-blur dark:border-slate-800 dark:bg-slate-950/95">
        <div className="mx-auto flex max-w-7xl items-center justify-between gap-8 px-6 py-4">
          <a href="#top" className="whitespace-nowrap shrink-0">
            <TradeInvestLogo />
          </a>

          <nav className="hidden md:flex items-center gap-7 text-sm font-medium text-slate-600 dark:text-slate-300">
            <a
              href="#opportunities"
              className="hover:text-slate-900 dark:hover:text-white transition-colors whitespace-nowrap shrink-0"
            >
              Opportunities
            </a>
            <a
              href="#policies"
              className="hover:text-slate-900 dark:hover:text-white transition-colors whitespace-nowrap shrink-0"
            >
              Fees & Timelines
            </a>
            <a
              href="#mpesa"
              className="hover:text-slate-900 dark:hover:text-white transition-colors whitespace-nowrap shrink-0"
            >
              M-Pesa Funding
            </a>
            <a
              href="#governance"
              className="hover:text-slate-900 dark:hover:text-white transition-colors whitespace-nowrap shrink-0"
            >
              Governance
            </a>
          </nav>

          <div className="shrink-0">
            <button
              type="button"
              onClick={() => openModal('login')}
              className="rounded-lg bg-slate-900 px-4 py-2 text-sm font-medium text-white hover:bg-slate-800 dark:bg-emerald-600 dark:hover:bg-emerald-500 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
            >
              Investor Sign In
            </button>
          </div>
        </div>
      </header>

      <main id="top">
        {/* Hero Split */}
        <section className="mx-auto max-w-7xl px-6 pt-12 pb-10">
          <div className="grid grid-cols-1 lg:grid-cols-12 gap-10 items-stretch">
            <div className="lg:col-span-6 flex flex-col justify-between py-2">
              <div>
                <p className="text-xs font-medium tracking-wide text-emerald-700 dark:text-emerald-400">
                  Kenyan Capital Markets · Denominated in KES (KSh)
                </p>
                <h1 className="mt-4 font-display text-4xl sm:text-5xl font-bold tracking-tight text-slate-900 dark:text-white [text-wrap:balance] leading-[1.12]">
                  Structured Kenyan investments with transparent KES ledger accounting.
                </h1>
                <p className="mt-5 max-w-xl text-base leading-relaxed text-slate-600 dark:text-slate-300">
                  Allocate capital into Kenyan fixed-income notes, money market funds, commercial
                  real estate, and verified agribusiness facilities. Fund seamlessly via Safaricom
                  M-Pesa STK Push and monitor every shilling on an auditable double-entry ledger.
                </p>
              </div>

              <div className="mt-8 flex flex-wrap items-center gap-4">
                <button
                  type="button"
                  onClick={() => openModal('register')}
                  className="inline-flex items-center gap-2 rounded-lg bg-emerald-600 px-5 py-3 text-sm font-semibold text-white hover:bg-emerald-700 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
                >
                  Open Investor Account
                  <ArrowRight className="h-4 w-4" />
                </button>
                <button
                  type="button"
                  onClick={() => openModal('login')}
                  className="rounded-lg border border-slate-300 bg-white px-5 py-3 text-sm font-medium text-slate-800 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100 dark:hover:bg-slate-800 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
                >
                  Sign In to Portal
                </button>
                {!publicConfig.adminClaimed && (
                  <button
                    type="button"
                    onClick={() => openModal('admin_claim')}
                    className="rounded-lg border border-amber-300 bg-amber-50 px-4 py-3 text-sm font-medium text-amber-900 hover:bg-amber-100 dark:border-amber-800 dark:bg-amber-950/50 dark:text-amber-200 dark:hover:bg-amber-900/50 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
                  >
                    First-Run Admin Setup
                  </button>
                )}
              </div>
            </div>

            <div className="lg:col-span-6">
              <div className="relative h-72 sm:h-96 lg:h-full min-h-[340px] w-full overflow-hidden rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-900">
                <img
                  src="/src/assets/images/trade_invest_hero_1795715392111.jpg"
                  alt="Nairobi financial district skyline at golden hour"
                  referrerPolicy="no-referrer"
                  className="h-full w-full object-cover"
                />
                <div className="absolute inset-0 bg-gradient-to-t from-slate-950/85 via-slate-950/25 to-transparent" />
                <div className="absolute bottom-5 left-5 right-5 flex flex-wrap items-end justify-between gap-4 text-white">
                  <div>
                    <p className="text-xs text-slate-300">Primary Settlement Currency</p>
                    <p className="font-mono text-xl font-semibold tabular-nums">
                      Kenyan Shilling (KES / KSh)
                    </p>
                  </div>
                  <div className="text-right">
                    <p className="text-xs text-slate-300">
                      M-Pesa Buy Goods Till: <span className="font-mono font-bold text-white">{publicConfig.mpesaTillNumber}</span>
                    </p>
                    <p className="font-mono text-sm font-medium text-emerald-300">
                      {publicConfig.mpesaMode === 'PRODUCTION'
                        ? 'Daraja Production Active'
                        : 'Daraja STK Sandbox Ready'}
                    </p>
                  </div>
                </div>
              </div>
            </div>
          </div>

          {/* 4-column Policy Strip below Hero */}
          <div
            id="policies"
            className="mt-10 grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 divide-y sm:divide-y-0 sm:divide-x divide-slate-200 dark:divide-slate-800 rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900"
          >
            <div className="p-5">
              <p className="text-xs font-medium text-slate-500 dark:text-slate-400">
                Default Currency
              </p>
              <p className="mt-1 font-mono text-2xl font-bold text-slate-900 dark:text-white tabular-nums">
                KES (KSh)
              </p>
              <p className="mt-1 text-xs text-slate-600 dark:text-slate-400">
                All deposits, returns, and reports in Kenyan Shillings
              </p>
            </div>
            <div className="p-5">
              <p className="text-xs font-medium text-slate-500 dark:text-slate-400">
                Withdrawal Fee
              </p>
              <p className="mt-1 font-mono text-2xl font-bold text-slate-900 dark:text-white tabular-nums">
                {publicConfig.withdrawalFeePercent}%
              </p>
              <p className="mt-1 text-xs text-slate-600 dark:text-slate-400">
                Disclosed upfront; e.g. KSh 10,000 yields KSh 9,000 net
              </p>
            </div>
            <div className="p-5">
              <p className="text-xs font-medium text-slate-500 dark:text-slate-400">
                Withdrawal SLA Window
              </p>
              <p className="mt-1 font-mono text-2xl font-bold text-slate-900 dark:text-white tabular-nums">
                {publicConfig.withdrawalProcessingHours}h + {publicConfig.withdrawalDeliveryHours}h
              </p>
              <p className="mt-1 text-xs text-slate-600 dark:text-slate-400">
                24h review & approval, plus 12h M-Pesa delivery (36h max)
              </p>
            </div>
            <div className="p-5">
              <p className="text-xs font-medium text-slate-500 dark:text-slate-400">
                Refund Processing Fee
              </p>
              <p className="mt-1 font-mono text-2xl font-bold text-slate-900 dark:text-white tabular-nums">
                {publicConfig.refundFeePercent}%
              </p>
              <p className="mt-1 text-xs text-slate-600 dark:text-slate-400">
                Calculated automatically with immutable receipting
              </p>
            </div>
          </div>
        </section>

        {/* Approved Marketplace Preview */}
        <section id="opportunities" className="mx-auto max-w-7xl px-6 py-12">
          <div className="flex flex-wrap items-end justify-between gap-4 border-b border-slate-200 dark:border-slate-800 pb-5">
            <div>
              <h2 className="font-display text-2xl font-bold text-slate-900 dark:text-white">
                Approved Investment Opportunities
              </h2>
              <p className="mt-1 text-sm text-slate-600 dark:text-slate-400">
                Fixed-coupon guaranteed notes are clearly distinguished from projected-yield portfolios.
              </p>
            </div>
            <button
              type="button"
              onClick={() => openModal('register')}
              className="text-sm font-medium text-emerald-700 hover:text-emerald-800 dark:text-emerald-400 cursor-pointer whitespace-nowrap shrink-0"
            >
              Register to Invest →
            </button>
          </div>

          <div className="mt-5 flex flex-wrap gap-1.5 rounded-lg bg-slate-100 dark:bg-slate-900 p-1 w-fit">
            <button
              type="button"
              onClick={() => setSelectedCategory('ALL')}
              className={`rounded-md px-3 py-1.5 text-xs font-medium whitespace-nowrap shrink-0 transition-colors cursor-pointer ${
                selectedCategory === 'ALL'
                  ? 'bg-white dark:bg-slate-800 text-slate-900 dark:text-white shadow-xs'
                  : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white'
              }`}
            >
              All Packages ({products.length})
            </button>
            {INVESTMENT_CATEGORIES.map((category) => (
              <button
                key={category}
                type="button"
                onClick={() => setSelectedCategory(category)}
                className={`rounded-md px-3 py-1.5 text-xs font-medium whitespace-nowrap shrink-0 transition-colors cursor-pointer ${
                  selectedCategory === category
                    ? 'bg-white dark:bg-slate-800 text-slate-900 dark:text-white shadow-xs'
                    : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white'
                }`}
              >
                {category}
              </button>
            ))}
          </div>

          <div className="mt-6 grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-6">
            {products
              .filter((p) => (selectedCategory === 'ALL' ? true : p.category === selectedCategory))
              .map((p) => (
              <article
                key={p.id}
                className="flex flex-col justify-between overflow-hidden rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900"
              >
                <div>
                  <div className="h-44 w-full overflow-hidden bg-slate-100 dark:bg-slate-800">
                    {p.image_url ? (
                      <img
                        src={p.image_url}
                        alt={p.name}
                        referrerPolicy="no-referrer"
                        className="h-full w-full object-cover"
                      />
                    ) : (
                      <div className="flex h-full w-full items-center justify-center text-xs text-slate-500">
                        {p.category}
                      </div>
                    )}
                  </div>
                  <div className="p-5">
                    <p className="text-xs text-slate-500 dark:text-slate-400">
                      {p.category} · {p.return_type === 'GUARANTEED' ? 'Guaranteed Coupon' : 'Projected Yield'} · Risk: {p.risk_level}
                    </p>
                    <h3 className="mt-2 font-display text-lg font-semibold text-slate-900 dark:text-white">
                      {p.name}
                    </h3>
                    <p className="mt-2 text-sm text-slate-600 dark:text-slate-300 line-clamp-2">
                      {p.description}
                    </p>
                  </div>
                </div>

                <div className="border-t border-slate-100 dark:border-slate-800 px-5 py-4">
                  <div className="grid grid-cols-2 gap-4 text-xs">
                    <div>
                      <span className="text-slate-500 dark:text-slate-400">Annual Yield</span>
                      <p className="mt-0.5 font-mono text-base font-bold text-emerald-700 dark:text-emerald-400 tabular-nums">
                        {(p.expected_return_bps / 100).toFixed(2)}% p.a.
                      </p>
                    </div>
                    <div className="text-right">
                      <span className="text-slate-500 dark:text-slate-400">Minimum</span>
                      <p className="mt-0.5 font-mono text-base font-semibold text-slate-900 dark:text-white tabular-nums">
                        {formatKES(p.min_amount_cents, { includeDecimals: false })}
                      </p>
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={() => openModal('login')}
                    className="mt-4 w-full rounded-lg border border-slate-300 dark:border-slate-700 py-2 text-xs font-semibold text-slate-800 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 transition-colors cursor-pointer"
                  >
                    Sign In to Review Terms & Invest
                  </button>
                </div>
              </article>
            ))}
          </div>
        </section>

        {/* M-Pesa & Governance */}
        <section id="mpesa" className="mx-auto max-w-7xl px-6 py-10">
          <div className="grid grid-cols-1 md:grid-cols-2 gap-8">
            <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-7">
              <Smartphone className="h-6 w-6 text-emerald-600 dark:text-emerald-400" />
              <h3 className="mt-4 font-display text-xl font-bold text-slate-900 dark:text-white">
                Safaricom M-Pesa Till {publicConfig.mpesaTillNumber} & STK Push
              </h3>
              <p className="mt-2 text-sm leading-relaxed text-slate-600 dark:text-slate-300">
                Fund your wallet in Kenyan Shillings directly to M-Pesa Buy Goods Till{' '}
                <strong className="font-mono text-slate-900 dark:text-white">
                  {publicConfig.mpesaTillNumber}
                </strong>{' '}
                via STK Push or Lipa na M-Pesa Buy Goods. Trade Invest never requests or stores your
                M-Pesa PIN. All callbacks are cryptographically verified and reconciled against an
                immutable double-entry ledger.
              </p>
            </div>

            <div
              id="governance"
              className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-7"
            >
              <ShieldCheck className="h-6 w-6 text-slate-900 dark:text-amber-400" />
              <h3 className="mt-4 font-display text-xl font-bold text-slate-900 dark:text-white">
                Kenyan Regulatory & AML Compliance Framework
              </h3>
              <p className="mt-2 text-sm leading-relaxed text-slate-600 dark:text-slate-300">
                Designed to support KYC verification (National ID & KRA PIN), Kenya Data Protection
                Act safeguards, role-based least-privilege administration, and full audit trails.
                Public capital collection requires valid CMA/CBK authorization before production launch.
              </p>
            </div>
          </div>
        </section>
      </main>

      <footer className="mt-12 border-t border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-950">
        <div className="mx-auto flex max-w-7xl flex-wrap items-center justify-between gap-4 px-6 py-6 text-xs text-slate-500 dark:text-slate-400">
          <p>
            Trade Invest Kenya · Primary Currency: KES (KSh) · 10% Withdrawal & Refund Fee Policy
          </p>
          <div className="flex items-center gap-4">
            <button
              type="button"
              onClick={onToggleDarkMode}
              className="inline-flex items-center gap-1.5 rounded-md border border-slate-200 dark:border-slate-800 px-3 py-1.5 font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-900 cursor-pointer"
            >
              {darkMode ? <Sun className="h-3.5 w-3.5" /> : <Moon className="h-3.5 w-3.5" />}
              {darkMode ? 'Light Mode' : 'Dark Mode'}
            </button>
          </div>
        </div>
      </footer>

      {/* Auth Modal */}
      {authModalOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/60 p-4 backdrop-blur-xs">
          <div className="w-full max-w-md rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-6 shadow-xl">
            <div className="flex items-center justify-between border-b border-slate-200 dark:border-slate-800 pb-4">
              <h2 className="font-display text-lg font-bold text-slate-900 dark:text-white">
                {mode === 'login' && 'Sign In to Trade Invest'}
                {mode === 'register' && 'Create Investor Account'}
                {mode === 'reset' && 'Reset Password'}
                {mode === 'admin_claim' && 'Claim Super Administrator'}
              </h2>
              <button
                type="button"
                onClick={() => setAuthModalOpen(false)}
                className="rounded-md p-1 text-slate-500 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
                aria-label="Close modal"
              >
                <X className="h-5 w-5" />
              </button>
            </div>

            {/* Mode switcher tabs */}
            <div className="mt-4 flex gap-1 rounded-lg bg-slate-100 dark:bg-slate-800 p-1 text-xs font-medium">
              <button
                type="button"
                onClick={() => {
                  setMode('login');
                  setError('');
                }}
                className={`flex-1 rounded-md py-1.5 transition-colors cursor-pointer ${
                  mode === 'login'
                    ? 'bg-white dark:bg-slate-900 text-slate-900 dark:text-white shadow-xs'
                    : 'text-slate-600 dark:text-slate-400'
                }`}
              >
                Sign In
              </button>
              <button
                type="button"
                onClick={() => {
                  setMode('register');
                  setError('');
                }}
                className={`flex-1 rounded-md py-1.5 transition-colors cursor-pointer ${
                  mode === 'register'
                    ? 'bg-white dark:bg-slate-900 text-slate-900 dark:text-white shadow-xs'
                    : 'text-slate-600 dark:text-slate-400'
                }`}
              >
                Register
              </button>
              {!publicConfig.adminClaimed && (
                <button
                  type="button"
                  onClick={() => {
                    setMode('admin_claim');
                    setError('');
                  }}
                  className={`flex-1 rounded-md py-1.5 transition-colors cursor-pointer ${
                    mode === 'admin_claim'
                      ? 'bg-white dark:bg-slate-900 text-slate-900 dark:text-white shadow-xs'
                      : 'text-slate-600 dark:text-slate-400'
                  }`}
                >
                  Admin Setup
                </button>
              )}
            </div>

            {error && (
              <div className="mt-4 rounded-lg border border-red-200 bg-red-50 dark:border-red-900/60 dark:bg-red-950/40 px-3 py-2.5 text-xs text-red-700 dark:text-red-300">
                {error}
              </div>
            )}
            {info && (
              <div className="mt-4 rounded-lg border border-emerald-200 bg-emerald-50 dark:border-emerald-900/60 dark:bg-emerald-950/40 px-3 py-2.5 text-xs text-emerald-800 dark:text-emerald-300">
                {info}
              </div>
            )}

            {mode === 'login' && (
              <form onSubmit={handleLogin} className="mt-4 space-y-4">
                <div>
                  <label className="block text-xs font-medium text-slate-700 dark:text-slate-300">
                    Email Address
                  </label>
                  <input
                    type="email"
                    required
                    value={loginEmail}
                    onChange={(e) => setLoginEmail(e.target.value)}
                    className="mt-1 w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2 text-sm text-slate-900 dark:text-white focus:border-emerald-600 focus:outline-none"
                    placeholder="investor@example.co.ke"
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium text-slate-700 dark:text-slate-300">
                    Password
                  </label>
                  <input
                    type="password"
                    required
                    value={loginPassword}
                    onChange={(e) => setLoginPassword(e.target.value)}
                    className="mt-1 w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2 text-sm text-slate-900 dark:text-white focus:border-emerald-600 focus:outline-none"
                  />
                </div>
                {requires2fa && (
                  <div>
                    <label className="block text-xs font-medium text-slate-700 dark:text-slate-300">
                      Authenticator 2FA Code
                    </label>
                    <input
                      type="text"
                      required
                      maxLength={6}
                      value={totpCode}
                      onChange={(e) => setTotpCode(e.target.value)}
                      className="mt-1 w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2 font-mono text-sm text-slate-900 dark:text-white focus:border-emerald-600 focus:outline-none"
                      placeholder="123456"
                    />
                  </div>
                )}
                <button
                  type="submit"
                  disabled={loading}
                  className="w-full rounded-lg bg-slate-900 dark:bg-emerald-600 py-2.5 text-sm font-semibold text-white hover:bg-slate-800 dark:hover:bg-emerald-500 disabled:opacity-50 cursor-pointer"
                >
                  {loading ? 'Signing in...' : requires2fa ? 'Verify 2FA & Sign In' : 'Sign In'}
                </button>
                <div className="text-right">
                  <button
                    type="button"
                    onClick={() => {
                      setMode('reset');
                      setError('');
                    }}
                    className="text-xs font-medium text-slate-600 hover:text-slate-900 dark:text-slate-400 dark:hover:text-white cursor-pointer"
                  >
                    Forgot password?
                  </button>
                </div>
              </form>
            )}

            {mode === 'register' && (
              <form onSubmit={handleRegister} className="mt-4 space-y-3.5">
                <div>
                  <label className="block text-xs font-medium text-slate-700 dark:text-slate-300">
                    Full Legal Name
                  </label>
                  <input
                    type="text"
                    required
                    value={regName}
                    onChange={(e) => setRegName(e.target.value)}
                    className="mt-1 w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2 text-sm text-slate-900 dark:text-white"
                    placeholder="Wanjiku Kamau"
                  />
                </div>
                <div className="grid grid-cols-2 gap-3">
                  <div>
                    <label className="block text-xs font-medium text-slate-700 dark:text-slate-300">
                      Email
                    </label>
                    <input
                      type="email"
                      required
                      value={regEmail}
                      onChange={(e) => setRegEmail(e.target.value)}
                      className="mt-1 w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2 text-sm text-slate-900 dark:text-white"
                    />
                  </div>
                  <div>
                    <label className="block text-xs font-medium text-slate-700 dark:text-slate-300">
                      M-Pesa Mobile
                    </label>
                    <input
                      type="tel"
                      required
                      value={regPhone}
                      onChange={(e) => setRegPhone(e.target.value)}
                      className="mt-1 w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2 text-sm text-slate-900 dark:text-white"
                      placeholder="0712345678"
                    />
                  </div>
                </div>
                <div className="grid grid-cols-2 gap-3">
                  <div>
                    <label className="block text-xs font-medium text-slate-700 dark:text-slate-300">
                      County
                    </label>
                    <input
                      type="text"
                      value={regCounty}
                      onChange={(e) => setRegCounty(e.target.value)}
                      className="mt-1 w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2 text-sm text-slate-900 dark:text-white"
                    />
                  </div>
                  <div>
                    <label className="block text-xs font-medium text-slate-700 dark:text-slate-300">
                      Password (8+ chars)
                    </label>
                    <input
                      type="password"
                      required
                      minLength={8}
                      value={regPassword}
                      onChange={(e) => setRegPassword(e.target.value)}
                      className="mt-1 w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2 text-sm text-slate-900 dark:text-white"
                    />
                  </div>
                </div>
                <p className="text-[11px] text-slate-500 dark:text-slate-400">
                  Withdrawals incur a {publicConfig.withdrawalFeePercent}% fee (24h review + 12h
                  M-Pesa payout). Eligible refunds incur a {publicConfig.refundFeePercent}%
                  processing fee.
                </p>
                <button
                  type="submit"
                  disabled={loading}
                  className="w-full rounded-lg bg-emerald-600 py-2.5 text-sm font-semibold text-white hover:bg-emerald-700 disabled:opacity-50 cursor-pointer"
                >
                  {loading ? 'Creating account...' : 'Create KES Investor Account'}
                </button>
              </form>
            )}

            {mode === 'reset' && (
              <form
                onSubmit={resetRequested ? handleResetConfirm : handleResetRequest}
                className="mt-4 space-y-4"
              >
                <div>
                  <label className="block text-xs font-medium text-slate-700 dark:text-slate-300">
                    Registered Email
                  </label>
                  <input
                    type="email"
                    required
                    value={resetEmail}
                    onChange={(e) => setResetEmail(e.target.value)}
                    className="mt-1 w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2 text-sm"
                  />
                </div>
                {resetRequested && (
                  <>
                    <div>
                      <label className="block text-xs font-medium text-slate-700 dark:text-slate-300">
                        6-Digit Reset Code
                      </label>
                      <input
                        type="text"
                        required
                        maxLength={6}
                        value={resetCode}
                        onChange={(e) => setResetCode(e.target.value)}
                        className="mt-1 w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2 font-mono text-sm"
                      />
                    </div>
                    <div>
                      <label className="block text-xs font-medium text-slate-700 dark:text-slate-300">
                        New Password
                      </label>
                      <input
                        type="password"
                        required
                        minLength={8}
                        value={resetNewPass}
                        onChange={(e) => setResetNewPass(e.target.value)}
                        className="mt-1 w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2 text-sm"
                      />
                    </div>
                  </>
                )}
                <button
                  type="submit"
                  disabled={loading}
                  className="w-full rounded-lg bg-slate-900 dark:bg-emerald-600 py-2.5 text-sm font-semibold text-white cursor-pointer"
                >
                  {resetRequested ? 'Confirm Password Reset' : 'Send Reset Code'}
                </button>
              </form>
            )}

            {mode === 'admin_claim' && (
              <form onSubmit={handleAdminClaim} className="mt-4 space-y-3.5">
                <p className="text-xs text-slate-600 dark:text-slate-300">
                  Initialize the platform&apos;s first Super Administrator account. This one-time
                  setup locks permanently once claimed.
                </p>
                <div>
                  <label className="block text-xs font-medium text-slate-700 dark:text-slate-300">
                    Administrator Full Name
                  </label>
                  <input
                    type="text"
                    required
                    value={adminName}
                    onChange={(e) => setAdminName(e.target.value)}
                    className="mt-1 w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2 text-sm"
                  />
                </div>
                <div className="grid grid-cols-2 gap-3">
                  <div>
                    <label className="block text-xs font-medium text-slate-700 dark:text-slate-300">
                      Admin Email
                    </label>
                    <input
                      type="email"
                      required
                      value={adminEmail}
                      onChange={(e) => setAdminEmail(e.target.value)}
                      className="mt-1 w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2 text-sm"
                    />
                  </div>
                  <div>
                    <label className="block text-xs font-medium text-slate-700 dark:text-slate-300">
                      Phone
                    </label>
                    <input
                      type="tel"
                      required
                      value={adminPhone}
                      onChange={(e) => setAdminPhone(e.target.value)}
                      placeholder="0712345678"
                      className="mt-1 w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2 text-sm"
                    />
                  </div>
                </div>
                <div>
                  <label className="block text-xs font-medium text-slate-700 dark:text-slate-300">
                    Password (8+ chars)
                  </label>
                  <input
                    type="password"
                    required
                    minLength={8}
                    value={adminPassword}
                    onChange={(e) => setAdminPassword(e.target.value)}
                    className="mt-1 w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2 text-sm"
                  />
                </div>
                {publicConfig.requiresBootstrapPasscode && (
                  <div>
                    <label className="block text-xs font-medium text-slate-700 dark:text-slate-300">
                      Server Bootstrap Passcode
                    </label>
                    <input
                      type="password"
                      required
                      value={adminPasscode}
                      onChange={(e) => setAdminPasscode(e.target.value)}
                      className="mt-1 w-full rounded-lg border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 px-3 py-2 text-sm"
                    />
                    <p className="mt-1 text-[11px] text-slate-500 dark:text-slate-400">
                      Matches ADMIN_BOOTSTRAP_PASSCODE configured in Settings → Secrets.
                    </p>
                  </div>
                )}
                <button
                  type="submit"
                  disabled={loading}
                  className="w-full rounded-lg bg-slate-900 dark:bg-emerald-600 py-2.5 text-sm font-semibold text-white cursor-pointer"
                >
                  {loading ? 'Provisioning Admin...' : 'Claim Super Administrator'}
                </button>
              </form>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
