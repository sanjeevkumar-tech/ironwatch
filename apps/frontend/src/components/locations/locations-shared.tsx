'use client';

import * as Dialog from '@radix-ui/react-dialog';
import { AxiosError } from 'axios';
import { X } from 'lucide-react';
import { cn } from '@/lib/utils';
import { useAuthStore, useCurrentOrg } from '@/stores/auth.store';

export interface Summary {
  devices: number;
  up: number;
  down: number;
  powerW: number;
  powerA: number;
  measured: number;
}

export interface LocationRow extends Summary {
  id: string;
  name: string;
  code: string | null;
  city: string | null;
  country: string | null;
  address: string | null;
  provider: string | null;
  powerCapacityKw: number | null;
  notes: string | null;
  racks: number;
  rackSpace: { usedU: number; totalU: number; percent: number | null };
  notInARack: number;
}

export interface RackRow extends Summary {
  id: string;
  name: string;
  room: string | null;
  heightU: number;
  powerCapacityKw: number | null;
  notes: string | null;
  usedU: number;
  percent: number;
  conflicts: number;
}

export interface RackAsset {
  id: string;
  hostname: string | null;
  ipAddress: string | null;
  status: string;
  assetType: string;
  vendor: string | null;
  model: string | null;
  rackUnit: string | null;
  heightU: number | null;
  customer: string | null;
  powerW: number | null;
  /** A multi-node or blade chassis: its nodes by slot */
  nodes?: ChassisNode[];
}

export interface ChassisNode {
  id: string;
  hostname: string | null;
  status: string;
  slot: string | null;
  powerW: number | null;
}

export const errText = (e: unknown) => {
  const m = e instanceof AxiosError ? (e.response?.data as { message?: string | string[] } | undefined)?.message ?? e.message : String(e);
  return Array.isArray(m) ? m.join(', ') : m;
};

export const inputCls = 'w-full rounded-lg border border-border bg-background px-3 py-2 text-sm focus:border-primary focus:outline-none';

/** Fill colour for a usage share: calm until 70 %, warning until 90 %, then red. */
export function usageTone(p: number | null) {
  if (p === null) return 'bg-muted-foreground/30';
  if (p >= 90) return 'bg-red-500';
  if (p >= 70) return 'bg-amber-500';
  return 'bg-primary';
}

export function UsageBar({ percent, className }: { percent: number | null; className?: string }) {
  return (
    <span className={cn('block h-1.5 w-full overflow-hidden rounded-full bg-muted', className)}>
      <span className={cn('block h-full rounded-full', usageTone(percent))} style={{ width: `${Math.min(100, percent ?? 0)}%` }} />
    </span>
  );
}

export function UpDown({ up, down }: { up: number; down: number }) {
  return (
    <span className="inline-flex items-center gap-2 text-xs tabular-nums">
      <span className="text-emerald-400" title="Up">
        ↑ {up}
      </span>
      <span className={down ? 'text-red-400' : 'text-muted-foreground'} title="Down">
        ↓ {down}
      </span>
    </span>
  );
}

export const kw = (w: number) => (w >= 1000 ? `${(w / 1000).toFixed(1)} kW` : `${w} W`);

export function Modal({ open, onOpenChange, title, children }: { open: boolean; onOpenChange: (o: boolean) => void; title: string; children: React.ReactNode }) {
  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-50 bg-background/70 backdrop-blur-sm" />
        <Dialog.Content className="fixed left-1/2 top-1/2 z-50 max-h-[88vh] w-[calc(100%-2rem)] max-w-lg -translate-x-1/2 -translate-y-1/2 overflow-y-auto rounded-2xl border border-border bg-popover p-6 shadow-2xl">
          <div className="mb-4 flex items-center justify-between">
            <Dialog.Title className="text-lg font-semibold">{title}</Dialog.Title>
            <Dialog.Close className="rounded-md p-1 text-muted-foreground hover:bg-accent" aria-label="Close">
              <X className="h-4 w-4" />
            </Dialog.Close>
          </div>
          {children}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

export function Field({ id, label, hint, children }: { id: string; label: string; hint?: string; children: React.ReactNode }) {
  return (
    <label htmlFor={id} className="block space-y-1 text-sm">
      <span className="text-muted-foreground">{label}</span>
      {children}
      {hint && <span className="block text-xs text-muted-foreground">{hint}</span>}
    </label>
  );
}

/** Owners, admins and super admins may change locations and racks. */
export function useIsAdmin() {
  const org = useCurrentOrg();
  const user = useAuthStore((s) => s.user);
  return !!user?.isSuperAdmin || ['OWNER', 'ADMIN'].includes(String(org?.role ?? '').toUpperCase());
}
