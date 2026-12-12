'use client';

import Link from 'next/link';
import { useQuery } from '@tanstack/react-query';
import { ArrowRight, ShieldCheck } from 'lucide-react';
import { apiGet } from '@/lib/api';
import { TwoStepLogin } from '@/components/settings/two-step-login';

/**
 * Shown when this account must use 2-step sign-in and has not set it up: an owner or admin of an organization
 * that requires it, or a super administrator (always, in production). Nothing else in IronWatch opens until it is on.
 */
export default function SetupTwoStepPage() {
  const { data: me } = useQuery({ queryKey: ['auth-me'], queryFn: () => apiGet<{ email: string; mfaEnabled: boolean; isSuperAdmin?: boolean }>('/auth/me') });
  return (
    <div className="dark flex min-h-screen items-center justify-center bg-background px-4 py-10 text-foreground">
      <div className="w-full max-w-xl space-y-5">
        <div className="text-center">
          <ShieldCheck className="mx-auto h-10 w-10 text-primary" />
          <h1 className="mt-3 text-2xl font-bold tracking-tight">Set up 2-step sign-in</h1>
          <p className="mt-2 text-sm text-muted-foreground">
            {me?.isSuperAdmin
              ? 'A super administrator can open every organization, so IronWatch requires a code from an authenticator app as well as the password for this account.'
              : 'Your organization requires owners and admins to sign in with a code from an authenticator app as well as their password.'}{' '}
            It takes about a minute.
          </p>
        </div>
        <div className="rounded-2xl border border-border bg-card p-5">
          <TwoStepLogin />
        </div>
        {me?.mfaEnabled && (
          <Link href="/dashboard" className="flex w-full items-center justify-center gap-2 rounded-xl bg-primary px-4 py-3 text-sm font-semibold text-primary-foreground">
            Continue to IronWatch <ArrowRight className="h-4 w-4" />
          </Link>
        )}
      </div>
    </div>
  );
}
