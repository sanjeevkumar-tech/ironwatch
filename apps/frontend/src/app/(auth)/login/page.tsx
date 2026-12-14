'use client';

import { useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import { useForm } from 'react-hook-form';
import { zodResolver } from '@hookform/resolvers/zod';
import { z } from 'zod';
import { toast } from 'sonner';
import { api, refreshSession } from '@/lib/api';
import { useAuthStore } from '@/stores/auth.store';
import type { User, Organization } from '@/stores/auth.store';
import { Eye, EyeOff, Loader2, Server, Shield } from 'lucide-react';
import { safeCallbackPath } from '@/lib/utils';

const loginSchema = z.object({
  login: z.string().min(1, 'Email or username is required'),
  password: z.string().min(1, 'Password is required'),
  mfaCode: z.string().optional(),
});

const ldapLoginSchema = z.object({
  username: z.string().min(1, 'Username is required'),
  password: z.string().min(1, 'Password is required'),
  mfaCode: z.string().optional(),
});

type LoginFormData = z.infer<typeof loginSchema>;
type LdapLoginData = z.infer<typeof ldapLoginSchema>;

interface LoginResponse {
  user: User;
  /** The web UI gets only the lifetime: the session is in httpOnly cookies (IW-AUD-008) */
  tokens: { expiresIn?: number } | null;
  organizations: Organization[];
  requiresMfa?: boolean;
}

export default function LoginPage() {
  const router = useRouter();
  const { setAuth } = useAuthStore();
  const [showPassword, setShowPassword] = useState(false);
  const [isLdap, setIsLdap] = useState(false);
  // The LDAP tab shows only when directory sign-in is switched on for this IronWatch
  const [ldapEnabled, setLdapEnabled] = useState(false);
  const [ldapNeedsMfa, setLdapNeedsMfa] = useState(false);
  useEffect(() => {
    api
      .get<{ data: { enabled: boolean } }>('/auth/ldap/enabled')
      .then((r) => setLdapEnabled(!!r.data.data?.enabled))
      .catch(() => setLdapEnabled(false));
  }, []);
  const [requiresMfa, setRequiresMfa] = useState(false);

  const form = useForm<LoginFormData>({
    resolver: zodResolver(loginSchema),
    defaultValues: { login: '', password: '', mfaCode: '' },
  });

  const ldapForm = useForm<LdapLoginData>({
    resolver: zodResolver(ldapLoginSchema),
    defaultValues: { username: '', password: '' },
  });

  const { isSubmitting, errors } = form.formState;

  // Signed in before (the phone app, or a browser after the 15-minute cookie ran out): pick the session up again
  const hydrated = useAuthStore((st) => st.hasHydrated);
  const authed = useAuthStore((st) => st.isAuthenticated);
  const [resuming, setResuming] = useState(false);
  useEffect(() => {
    if (!hydrated || !authed) return;
    setResuming(true);
    // The httpOnly refresh cookie (7 days, 30 in the phone app) gives a new access cookie
    void refreshSession().then((ok) => {
      if (ok) {
        const back = new URLSearchParams(window.location.search).get('callbackUrl');
        router.replace(safeCallbackPath(back, window.location.origin));
      } else {
        void useAuthStore.getState().clearAuth();
        setResuming(false);
      }
    });
  }, [hydrated, authed, router]);

  const handleLogin = async (data: LoginFormData) => {
    try {
      const payload: Record<string, string> = {
        password: data.password,
      };

      if (data.login.includes('@')) {
        payload.email = data.login;
      } else {
        payload.username = data.login;
      }

      if (requiresMfa && data.mfaCode) {
        payload.mfaCode = data.mfaCode;
      }

      const response = await api.post<{ data: LoginResponse }>('/auth/login', payload);
      const res = response.data.data;

      if (res.requiresMfa) {
        setRequiresMfa(true);
        toast.info('Please enter your MFA code');
        return;
      }

      if (!res.tokens) {
        toast.error('Login succeeded but no session token was returned');
        return;
      }
      setAuth(res.user, res.organizations ?? []);
      toast.success(`Welcome back, ${res.user.firstName || res.user.username}!`);
      // Customer portal users land in their portal
      router.push(res.organizations?.[0]?.role === 'CUSTOMER' ? '/portal' : '/dashboard');
    } catch (err: unknown) {
      const message =
        loginErrorMessage(err, 'Invalid credentials');
      toast.error(message);
    }
  };

  const handleLdapLogin = async (data: LdapLoginData) => {
    try {
      const response = await api.post<{ data: LoginResponse }>('/auth/ldap/login', data);
      const res = response.data.data;
      if (res.requiresMfa) {
        setLdapNeedsMfa(true);
        toast.info('Enter the 6-digit code from your authenticator app');
        return;
      }
      if (!res.tokens) {
        toast.error('Login succeeded but no session token was returned');
        return;
      }
      setAuth(res.user, res.organizations ?? []);
      toast.success(`Welcome, ${res.user.firstName || res.user.username}!`);
      // Customer portal users land in their portal
      router.push(res.organizations?.[0]?.role === 'CUSTOMER' ? '/portal' : '/dashboard');
    } catch (err: unknown) {
      const message =
        loginErrorMessage(err, 'LDAP authentication failed');
      toast.error(message);
    }
  };

  if (resuming) {
    return (
      <div className="flex min-h-screen items-center justify-center gap-3 bg-background text-sm text-muted-foreground">
        <span className="h-5 w-5 animate-spin rounded-full border-2 border-primary border-t-transparent" /> Signing you back in…
      </div>
    );
  }

  return (
    <div className="w-full">
      <div className="w-full">
        {/* Card (branding + backdrop live in the auth layout) */}
        <div className="rounded-2xl border border-white/10 bg-slate-900/70 p-6 shadow-2xl shadow-black/50 backdrop-blur-md">
          {/* LDAP toggle (only when LDAP is switched on) */}
          {ldapEnabled && (
          <div className="mb-5 flex rounded-lg bg-muted p-1">
            <button
              type="button"
              onClick={() => setIsLdap(false)}
              className={`flex-1 rounded-md py-1.5 text-sm font-medium transition-colors ${
                !isLdap ? 'bg-background text-foreground shadow-sm' : 'text-muted-foreground hover:text-foreground'
              }`}
            >
              <span className="flex items-center justify-center gap-1.5">
                <Server className="h-3.5 w-3.5" />
                Local
              </span>
            </button>
            <button
              type="button"
              onClick={() => setIsLdap(true)}
              className={`flex-1 rounded-md py-1.5 text-sm font-medium transition-colors ${
                isLdap ? 'bg-background text-foreground shadow-sm' : 'text-muted-foreground hover:text-foreground'
              }`}
            >
              <span className="flex items-center justify-center gap-1.5">
                <Shield className="h-3.5 w-3.5" />
                LDAP
              </span>
            </button>
          </div>
          )}

          {!isLdap || !ldapEnabled ? (
            <form onSubmit={form.handleSubmit(handleLogin)} className="space-y-4">
              <div className="space-y-1.5">
                <label className="text-sm font-medium text-foreground">Email or Username</label>
                <input
                  {...form.register('login')}
                  type="text"
                  placeholder="you@company.com"
                  autoComplete="username"
                  className="w-full rounded-lg border border-input bg-background px-3 py-2 text-sm placeholder:text-muted-foreground focus:border-primary focus:outline-none focus:ring-1 focus:ring-primary"
                />
                {errors.login && (
                  <p className="text-xs text-red-500">{errors.login.message}</p>
                )}
              </div>

              <div className="space-y-1.5">
                <label className="text-sm font-medium text-foreground">Password</label>
                <div className="relative">
                  <input
                    {...form.register('password')}
                    type={showPassword ? 'text' : 'password'}
                    placeholder="••••••••"
                    autoComplete="current-password"
                    className="w-full rounded-lg border border-input bg-background px-3 py-2 pr-10 text-sm placeholder:text-muted-foreground focus:border-primary focus:outline-none focus:ring-1 focus:ring-primary"
                  />
                  <button
                    type="button"
                    onClick={() => setShowPassword(!showPassword)}
                    className="absolute right-3 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground"
                  >
                    {showPassword ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
                  </button>
                </div>
                {errors.password && (
                  <p className="text-xs text-red-500">{errors.password.message}</p>
                )}
              </div>

              {requiresMfa && (
                <div className="space-y-1.5">
                  <label className="text-sm font-medium text-foreground">MFA Code</label>
                  <input
                    {...form.register('mfaCode')}
                    type="text"
                    placeholder="000000"
                    maxLength={11}
                    autoComplete="one-time-code"
                    className="w-full rounded-lg border border-primary bg-primary/5 px-3 py-2 text-sm tracking-widest placeholder:text-muted-foreground focus:outline-none focus:ring-1 focus:ring-primary"
                  />
                  <p className="text-xs text-muted-foreground">
                    Enter the 6-digit code from your authenticator app, or one of your backup codes
                  </p>
                </div>
              )}

              <button
                type="submit"
                disabled={isSubmitting}
                className="flex w-full items-center justify-center gap-2 rounded-lg bg-primary px-4 py-2.5 text-sm font-medium text-primary-foreground shadow-sm transition-opacity hover:opacity-90 disabled:opacity-60"
              >
                {isSubmitting && <Loader2 className="h-4 w-4 animate-spin" />}
                {requiresMfa ? 'Verify & Sign in' : 'Sign in'}
              </button>
            </form>
          ) : (
            <form onSubmit={ldapForm.handleSubmit(handleLdapLogin)} className="space-y-4">
              <div className="rounded-lg border border-blue-500/20 bg-blue-500/5 p-3">
                <p className="text-xs text-blue-600 dark:text-blue-400">
                  Sign in with your corporate LDAP/Active Directory credentials.
                </p>
              </div>

              <div className="space-y-1.5">
                <label className="text-sm font-medium text-foreground">Username</label>
                <input
                  {...ldapForm.register('username')}
                  type="text"
                  placeholder={'DOMAIN\\username or username'}
                  autoComplete="username"
                  className="w-full rounded-lg border border-input bg-background px-3 py-2 text-sm placeholder:text-muted-foreground focus:border-primary focus:outline-none focus:ring-1 focus:ring-primary"
                />
                {ldapForm.formState.errors.username && (
                  <p className="text-xs text-red-500">{ldapForm.formState.errors.username.message}</p>
                )}
              </div>

              <div className="space-y-1.5">
                <label className="text-sm font-medium text-foreground">Password</label>
                <div className="relative">
                  <input
                    {...ldapForm.register('password')}
                    type={showPassword ? 'text' : 'password'}
                    placeholder="••••••••"
                    autoComplete="current-password"
                    className="w-full rounded-lg border border-input bg-background px-3 py-2 pr-10 text-sm placeholder:text-muted-foreground focus:border-primary focus:outline-none focus:ring-1 focus:ring-primary"
                  />
                  <button
                    type="button"
                    onClick={() => setShowPassword(!showPassword)}
                    className="absolute right-3 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground"
                  >
                    {showPassword ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
                  </button>
                </div>
                {ldapForm.formState.errors.password && (
                  <p className="text-xs text-red-500">{ldapForm.formState.errors.password.message}</p>
                )}
              </div>

              {ldapNeedsMfa && (
                <div className="space-y-1.5">
                  <label htmlFor="ldap-mfa" className="text-sm font-medium text-foreground">2-step code</label>
                  <input
                    id="ldap-mfa"
                    {...ldapForm.register('mfaCode')}
                    inputMode="numeric"
                    autoComplete="one-time-code"
                    maxLength={8}
                    autoFocus
                    placeholder="123456"
                    className="w-full rounded-lg border border-input bg-background px-3 py-2 text-sm tracking-widest placeholder:text-muted-foreground focus:border-primary focus:outline-none focus:ring-1 focus:ring-primary"
                  />
                </div>
              )}

              <button
                type="submit"
                disabled={ldapForm.formState.isSubmitting}
                className="flex w-full items-center justify-center gap-2 rounded-lg bg-primary px-4 py-2.5 text-sm font-medium text-primary-foreground shadow-sm transition-opacity hover:opacity-90 disabled:opacity-60"
              >
                {ldapForm.formState.isSubmitting && <Loader2 className="h-4 w-4 animate-spin" />}
                Sign in with LDAP
              </button>
            </form>
          )}
        </div>
      </div>
    </div>
  );
}

/** No HTTP response means the API was unreachable, which is not a wrong password. */
function loginErrorMessage(err: unknown, fallback: string): string {
  const e = err as { response?: { data?: { message?: string | string[] } } };
  if (!e?.response) return 'Cannot reach the Webyne IronWatch server. Check that the backend is running, then try again.';
  const msg = e.response.data?.message;
  return (Array.isArray(msg) ? msg[0] : msg) ?? fallback;
}
