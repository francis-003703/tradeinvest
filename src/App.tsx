import { useCallback, useEffect, useState } from 'react';
import {
  BarChart3,
  Bell,
  Briefcase,
  Building2,
  LogOut,
  Menu,
  Moon,
  Shield,
  ShieldCheck,
  Sun,
  Wallet,
  X,
} from 'lucide-react';
import { AdminPortal } from './components/AdminPortal.tsx';
import { AuthPortal } from './components/AuthPortal.tsx';
import { InvestorViews, type InvestorTab } from './components/InvestorViews.tsx';
import { TradeInvestLogo } from './components/TradeInvestLogo.tsx';
import { apiFetch, setAuthToken } from './lib/api.ts';
import type {
  AuthUser,
  DepositRecord,
  InvestmentProduct,
  InvestorDashboardData,
  NotificationItem,
  PublicConfig,
  RefundRecord,
  WithdrawalRecord,
} from './lib/types.ts';
import { STAFF_ROLES } from './shared/finance.ts';

export default function App() {
  const [darkMode, setDarkMode] = useState(false);
  const [publicConfig, setPublicConfig] = useState<PublicConfig | null>(null);
  const [products, setProducts] = useState<InvestmentProduct[]>([]);
  const [user, setUser] = useState<AuthUser | null>(null);
  const [sandboxCodes, setSandboxCodes] = useState<{ emailOtp?: string; phoneOtp?: string }>({});

  const [workspaceMode, setWorkspaceMode] = useState<'investor' | 'admin'>('investor');
  const [investorTab, setInvestorTab] = useState<InvestorTab>('overview');
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);

  // Investor workspace data
  const [dashboard, setDashboard] = useState<InvestorDashboardData | null>(null);
  const [deposits, setDeposits] = useState<DepositRecord[]>([]);
  const [withdrawals, setWithdrawals] = useState<WithdrawalRecord[]>([]);
  const [refunds, setRefunds] = useState<RefundRecord[]>([]);
  const [transactions, setTransactions] = useState<
    Array<{
      id: string;
      reference: string;
      type: string;
      status: string;
      amount_cents: number;
      fee_cents: number;
      net_cents: number;
      description: string;
      created_at: string;
    }>
  >([]);
  const [notifications, setNotifications] = useState<NotificationItem[]>([]);
  const [unreadCount, setUnreadCount] = useState(0);
  const [securityBundle, setSecurityBundle] = useState<Parameters<
    typeof InvestorViews
  >[0]['security']>(null);

  useEffect(() => {
    document.documentElement.classList.toggle('dark', darkMode);
  }, [darkMode]);

  const loadPublic = useCallback(async () => {
    const [cfg, prod] = await Promise.all([
      apiFetch<PublicConfig>('/api/config/public'),
      apiFetch<{ products: InvestmentProduct[] }>('/api/products'),
    ]);
    setPublicConfig(cfg);
    setProducts(prod.products);
  }, []);

  useEffect(() => {
    loadPublic().catch(() => {});
  }, [loadPublic]);

  const loadInvestorData = useCallback(async () => {
    if (!user) return;
    const [dash, dep, wdl, rfd, tx, notif, me] = await Promise.all([
      apiFetch<InvestorDashboardData>('/api/investor/dashboard'),
      apiFetch<{ deposits: DepositRecord[] }>('/api/deposits'),
      apiFetch<{ withdrawals: WithdrawalRecord[] }>('/api/withdrawals'),
      apiFetch<{ refunds: RefundRecord[] }>('/api/refunds'),
      apiFetch<{ transactions: typeof transactions }>('/api/investor/transactions'),
      apiFetch<{ notifications: NotificationItem[]; unreadCount: number }>(
        '/api/investor/notifications'
      ),
      apiFetch<{
        user: {
          id: string;
          email: string;
          phone: string;
          role: AuthUser['role'];
          status: AuthUser['status'];
          email_verified: number;
          phone_verified: number;
          two_factor_enabled: number;
        };
        profile: NonNullable<typeof securityBundle>['profile'];
        kycSubmissions: NonNullable<typeof securityBundle>['kycSubmissions'];
        devices: NonNullable<typeof securityBundle>['devices'];
        loginHistory: NonNullable<typeof securityBundle>['loginHistory'];
        currentSessionId: string;
      }>('/api/auth/me'),
    ]);

    setDashboard(dash);
    setDeposits(dep.deposits);
    setWithdrawals(wdl.withdrawals);
    setRefunds(rfd.refunds);
    setTransactions(tx.transactions);
    setNotifications(notif.notifications);
    setUnreadCount(notif.unreadCount);
    setSecurityBundle({
      profile: me.profile,
      kycSubmissions: me.kycSubmissions,
      devices: me.devices,
      loginHistory: me.loginHistory,
      currentSessionId: me.currentSessionId,
    });
    setUser((prev) =>
      prev
        ? {
            ...prev,
            role: me.user.role,
            status: me.user.status,
            emailVerified: Boolean(me.user.email_verified),
            phoneVerified: Boolean(me.user.phone_verified),
            twoFactorEnabled: Boolean(me.user.two_factor_enabled),
            fullName: me.profile?.full_name || prev.fullName,
          }
        : null
    );
  }, [user?.id]);

  useEffect(() => {
    if (user) {
      loadInvestorData().catch(() => {});
    }
  }, [user?.id, workspaceMode, investorTab, loadInvestorData]);

  useEffect(() => {
    if (!user) return;
    const refreshIfVisible = () => {
      if (document.visibilityState === 'visible') {
        loadInvestorData().catch(() => {});
      }
    };
    const interval = window.setInterval(refreshIfVisible, 10_000);
    window.addEventListener('focus', refreshIfVisible);
    document.addEventListener('visibilitychange', refreshIfVisible);
    return () => {
      window.clearInterval(interval);
      window.removeEventListener('focus', refreshIfVisible);
      document.removeEventListener('visibilitychange', refreshIfVisible);
    };
  }, [user?.id, loadInvestorData]);

  async function handleLogout() {
    try {
      await apiFetch('/api/auth/logout', { method: 'POST' });
    } catch {
      // Ignore network error on logout
    }
    setAuthToken(null);
    setUser(null);
    setDashboard(null);
    setWorkspaceMode('investor');
    setInvestorTab('overview');
    await loadPublic();
  }

  if (!publicConfig) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-slate-50 dark:bg-slate-950 text-sm text-slate-500">
        Loading Trade Invest...
      </div>
    );
  }

  if (!user) {
    return (
      <AuthPortal
        publicConfig={publicConfig}
        products={products}
        darkMode={darkMode}
        onToggleDarkMode={() => setDarkMode((d) => !d)}
        onAuthenticated={(authUser, codes) => {
          setUser(authUser);
          setSandboxCodes(codes || {});
          setWorkspaceMode(STAFF_ROLES.includes(authUser.role) ? 'admin' : 'investor');
          loadPublic().catch(() => {});
        }}
      />
    );
  }

  const isStaff = STAFF_ROLES.includes(user.role);

  const investorNavItems: Array<{
    id: InvestorTab;
    label: string;
    icon: typeof BarChart3;
  }> = [
    { id: 'overview', label: 'Overview', icon: BarChart3 },
    { id: 'marketplace', label: 'Marketplace', icon: Building2 },
    { id: 'portfolio', label: 'My Portfolio', icon: Briefcase },
    { id: 'wallet', label: 'Wallet & M-Pesa', icon: Wallet },
    { id: 'security', label: 'Account & KYC', icon: ShieldCheck },
  ];

  const currentBreadcrumb =
    workspaceMode === 'admin'
      ? 'Trade Invest / Administration Portal'
      : `Trade Invest / ${investorNavItems.find((i) => i.id === investorTab)?.label || 'Overview'}`;

  return (
    <div className="min-h-screen bg-slate-50 text-slate-900 dark:bg-slate-950 dark:text-slate-100 flex">
      {/* Desktop Sidebar */}
      <aside className="hidden lg:flex w-64 shrink-0 flex-col justify-between border-r border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-5">
        <div>
          <div className="pb-6">
            <TradeInvestLogo />
          </div>

          {isStaff && (
            <div className="mb-5 flex rounded-lg bg-slate-100 dark:bg-slate-950 p-1 text-xs font-medium">
              <button
                type="button"
                onClick={() => setWorkspaceMode('investor')}
                className={`flex-1 rounded-md py-1.5 transition-colors cursor-pointer ${
                  workspaceMode === 'investor'
                    ? 'bg-white dark:bg-slate-800 text-slate-900 dark:text-white shadow-xs'
                    : 'text-slate-600 dark:text-slate-400'
                }`}
              >
                Investor
              </button>
              <button
                type="button"
                onClick={() => setWorkspaceMode('admin')}
                className={`flex-1 rounded-md py-1.5 transition-colors cursor-pointer ${
                  workspaceMode === 'admin'
                    ? 'bg-white dark:bg-slate-800 text-slate-900 dark:text-white shadow-xs'
                    : 'text-slate-600 dark:text-slate-400'
                }`}
              >
                Admin
              </button>
            </div>
          )}

          {workspaceMode === 'investor' ? (
            <nav className="space-y-1">
              {investorNavItems.map((item) => {
                const Icon = item.icon;
                const active = investorTab === item.id;
                return (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => setInvestorTab(item.id)}
                    className={`flex w-full items-center gap-3 rounded-lg px-3 py-2.5 text-sm font-medium transition-colors cursor-pointer ${
                      active
                        ? 'bg-slate-900 text-white dark:bg-emerald-600'
                        : 'text-slate-600 hover:bg-slate-100 hover:text-slate-900 dark:text-slate-300 dark:hover:bg-slate-800'
                    }`}
                  >
                    <Icon className="h-4 w-4 shrink-0" />
                    <span className="whitespace-nowrap">{item.label}</span>
                  </button>
                );
              })}
            </nav>
          ) : (
            <div className="rounded-lg border border-slate-200 dark:border-slate-800 p-3 text-xs text-slate-600 dark:text-slate-300">
              <div className="flex items-center gap-2 font-semibold text-slate-900 dark:text-white">
                <Shield className="h-4 w-4 text-emerald-600" />
                Operations Console
              </div>
              <p className="mt-1 text-[11px] text-slate-500">
                Role: {user.role.replace(/_/g, ' ')}
              </p>
            </div>
          )}
        </div>

        <div className="space-y-3 border-t border-slate-200 dark:border-slate-800 pt-4 text-xs">
          <div className="truncate">
            <p className="font-semibold text-slate-900 dark:text-white truncate">{user.fullName}</p>
            <p className="text-slate-500 truncate">{user.email}</p>
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => setDarkMode((d) => !d)}
              className="flex-1 inline-flex items-center justify-center gap-1.5 rounded-lg border border-slate-200 dark:border-slate-700 py-1.5 font-medium hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
            >
              {darkMode ? <Sun className="h-3.5 w-3.5" /> : <Moon className="h-3.5 w-3.5" />}
              {darkMode ? 'Light' : 'Dark'}
            </button>
            <button
              type="button"
              onClick={handleLogout}
              className="flex-1 inline-flex items-center justify-center gap-1.5 rounded-lg border border-slate-200 dark:border-slate-700 py-1.5 font-medium text-red-600 dark:text-red-400 hover:bg-red-50 dark:hover:bg-red-950/30 cursor-pointer"
            >
              <LogOut className="h-3.5 w-3.5" />
              Sign Out
            </button>
          </div>
        </div>
      </aside>

      {/* Main Content Area */}
      <div className="flex-1 min-w-0 flex flex-col">
        {/* Workspace Top Header */}
        <header className="border-b border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 px-5 py-3.5">
          <div className="flex items-center justify-between gap-4">
            <div className="flex items-center gap-3 min-w-0">
              <button
                type="button"
                onClick={() => setMobileMenuOpen(true)}
                className="lg:hidden rounded-lg border border-slate-200 dark:border-slate-700 p-2 cursor-pointer"
                aria-label="Open navigation menu"
              >
                <Menu className="h-4 w-4" />
              </button>
              <p className="truncate text-sm font-medium text-slate-600 dark:text-slate-300">
                {currentBreadcrumb}
              </p>
            </div>

            <div className="flex items-center gap-2.5 shrink-0">
              <button
                type="button"
                onClick={() => {
                  setWorkspaceMode('investor');
                  setInvestorTab('security');
                }}
                className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 dark:border-slate-700 px-3 py-1.5 text-xs font-medium hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer whitespace-nowrap shrink-0"
              >
                <Bell className="h-3.5 w-3.5" />
                Alerts ({unreadCount})
              </button>
              <button
                type="button"
                onClick={() => {
                  setWorkspaceMode('investor');
                  setInvestorTab('wallet');
                }}
                className="rounded-lg bg-emerald-600 px-3.5 py-1.5 text-xs font-semibold text-white hover:bg-emerald-700 cursor-pointer whitespace-nowrap shrink-0"
              >
                Deposit KES
              </button>
            </div>
          </div>
        </header>

        <main className="flex-1 p-5 sm:p-7 max-w-7xl w-full mx-auto">
          {workspaceMode === 'admin' && isStaff ? (
            <AdminPortal
              user={user}
              products={products}
              onProductsChanged={loadPublic}
              onAccountDataChanged={loadInvestorData}
            />
          ) : (
            <InvestorViews
              tab={investorTab}
              onChangeTab={setInvestorTab}
              user={user}
              publicConfig={publicConfig}
              dashboard={dashboard}
              products={products}
              deposits={deposits}
              withdrawals={withdrawals}
              refunds={refunds}
              transactions={transactions}
              notifications={notifications}
              security={securityBundle}
              sandboxCodes={sandboxCodes}
              onRefresh={loadInvestorData}
              onUserUpdated={loadInvestorData}
            />
          )}
        </main>
      </div>

      {/* Mobile Navigation Drawer */}
      {mobileMenuOpen && (
        <div className="fixed inset-0 z-50 flex lg:hidden">
          <div
            className="fixed inset-0 bg-slate-950/60"
            onClick={() => setMobileMenuOpen(false)}
          />
          <div className="relative z-10 flex w-72 flex-col justify-between bg-white dark:bg-slate-900 p-5">
            <div>
              <div className="flex items-center justify-between pb-5">
                <TradeInvestLogo />
                <button
                  type="button"
                  onClick={() => setMobileMenuOpen(false)}
                  className="p-1 text-slate-500 cursor-pointer"
                >
                  <X className="h-5 w-5" />
                </button>
              </div>
              {isStaff && (
                <div className="mb-4 flex rounded-lg bg-slate-100 dark:bg-slate-950 p-1 text-xs font-medium">
                  <button
                    type="button"
                    onClick={() => {
                      setWorkspaceMode('investor');
                      setMobileMenuOpen(false);
                    }}
                    className={`flex-1 rounded-md py-1.5 ${
                      workspaceMode === 'investor'
                        ? 'bg-white dark:bg-slate-800 font-semibold'
                        : ''
                    }`}
                  >
                    Investor
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setWorkspaceMode('admin');
                      setMobileMenuOpen(false);
                    }}
                    className={`flex-1 rounded-md py-1.5 ${
                      workspaceMode === 'admin' ? 'bg-white dark:bg-slate-800 font-semibold' : ''
                    }`}
                  >
                    Admin
                  </button>
                </div>
              )}
              <nav className="space-y-1">
                {investorNavItems.map((item) => {
                  const Icon = item.icon;
                  return (
                    <button
                      key={item.id}
                      type="button"
                      onClick={() => {
                        setWorkspaceMode('investor');
                        setInvestorTab(item.id);
                        setMobileMenuOpen(false);
                      }}
                      className="flex w-full items-center gap-3 rounded-lg px-3 py-2.5 text-sm font-medium text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800"
                    >
                      <Icon className="h-4 w-4" />
                      {item.label}
                    </button>
                  );
                })}
              </nav>
            </div>
            <div className="space-y-2 border-t border-slate-200 dark:border-slate-800 pt-4 text-xs">
              <button
                type="button"
                onClick={() => setDarkMode((d) => !d)}
                className="w-full rounded-lg border border-slate-200 dark:border-slate-700 py-2 font-medium"
              >
                {darkMode ? 'Switch to Light Mode' : 'Switch to Dark Mode'}
              </button>
              <button
                type="button"
                onClick={handleLogout}
                className="w-full rounded-lg bg-red-600 py-2 font-semibold text-white"
              >
                Sign Out
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
