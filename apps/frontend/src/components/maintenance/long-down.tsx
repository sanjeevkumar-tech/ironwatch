'use client';

import { useQuery } from '@tanstack/react-query';
import { format, formatDistanceToNowStrict, isToday } from 'date-fns';
import { AlertTriangle, Wrench } from 'lucide-react';
import { apiGet } from '@/lib/api';

/** Matches LONG_DOWN_HOURS in the API */
export const LONG_DOWN_HOURS = 2;

export interface LongDownServer {
  id: string;
  hostname: string;
  ipAddress: string | null;
  lastSeenAt: string | null;
  downSince: string;
  /** End of the active maintenance window that already covers the server */
  maintenanceUntil: string | null;
}

/** Servers offline for 2+ hours. Org-wide, so users limited to some servers get none (the API refuses them). */
export function useLongDown() {
  return useQuery({
    queryKey: ['maintenance', 'long-down'],
    queryFn: () => apiGet<LongDownServer[]>('/maintenance/long-down'),
    refetchInterval: 60_000,
    retry: false,
  });
}

const until = (d: string) => (isToday(new Date(d)) ? format(new Date(d), 'HH:mm') : format(new Date(d), 'd MMM, HH:mm'));

/** In a server row: "Maintenance" for a server down 2+ hours, or until when it is already in maintenance. */
export function LongDownAction({ server, onPlan, compact = false }: { server?: LongDownServer; onPlan: (server: LongDownServer) => void; compact?: boolean }) {
  if (!server) return null;
  if (server.maintenanceUntil) {
    return (
      <span title="Alerts for this server are paused" className="inline-flex items-center gap-1 whitespace-nowrap rounded-full border border-sky-500/40 bg-sky-500/10 px-2 py-0.5 text-xs font-medium text-sky-700 dark:text-sky-300">
        <Wrench className="h-3 w-3" /> {compact ? 'Maintenance' : `Maintenance until ${until(server.maintenanceUntil)}`}
      </span>
    );
  }
  return (
    <button
      type="button"
      onClick={(e) => {
        e.stopPropagation();
        onPlan(server);
      }}
      title={`Down for ${formatDistanceToNowStrict(new Date(server.downSince))}: pause its alerts while it is being fixed`}
      className="inline-flex items-center gap-1 whitespace-nowrap rounded-md border border-amber-500/50 bg-amber-500/10 px-2 py-1 text-xs font-medium text-amber-700 transition-colors hover:bg-amber-500/20 dark:text-amber-300"
    >
      <Wrench className="h-3.5 w-3.5" /> Maintenance
    </button>
  );
}

/** Above the server list: how many servers have been down 2+ hours without maintenance. */
export function LongDownBanner({ servers, onShow, onPlanAll }: { servers: LongDownServer[]; onShow: () => void; onPlanAll: () => void }) {
  const open = servers.filter((s) => !s.maintenanceUntil);
  if (!open.length) return null;
  const names = open.slice(0, 4).map((s) => s.ipAddress || s.hostname).join(', ');
  return (
    <div role="status" className="flex flex-wrap items-center gap-3 rounded-lg border border-amber-500/40 bg-amber-500/10 px-4 py-2.5 text-sm">
      <AlertTriangle className="h-4 w-4 shrink-0 text-amber-600 dark:text-amber-400" />
      <p className="min-w-0 flex-1 text-foreground">
        <span className="font-medium">
          {open.length} server{open.length === 1 ? ' has' : 's have'} been down for more than {LONG_DOWN_HOURS} hours
        </span>
        <span className="text-muted-foreground"> · {names}{open.length > 4 ? ` and ${open.length - 4} more` : ''}</span>
      </p>
      <button type="button" onClick={onShow} className="rounded-md border border-border bg-background px-3 py-1.5 text-xs font-medium text-foreground hover:bg-accent">
        Show offline
      </button>
      <button type="button" onClick={onPlanAll} className="inline-flex items-center gap-1.5 rounded-md bg-amber-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-amber-700">
        <Wrench className="h-3.5 w-3.5" /> Maintenance for {open.length === 1 ? 'it' : `all ${open.length}`}
      </button>
    </div>
  );
}
