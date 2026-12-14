'use client';

import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { format, formatDistanceToNow } from 'date-fns';
import { toast } from 'sonner';
import { AlertTriangle, CheckCircle2, ChevronDown, Loader2, RotateCcw, Trash2, Wrench } from 'lucide-react';
import { apiDelete, apiGet, apiPost } from '@/lib/api';
import { cn } from '@/lib/utils';
import { errText, inputCls } from '@/components/locations/locations-shared';
import { useAuthStore } from '@/stores/auth.store';

interface JobsResponse {
  scheduled: Array<{ name: string; schedule: string; runs: number; failures: number; running: boolean; lastStart?: string; lastEnd?: string; lastMs?: number; lastError?: string; ok: boolean }>;
  queues: Array<{
    name: string;
    label: string;
    counts: { waiting: number; active: number; completed: number; failed: number; delayed: number };
    failed: Array<{ id: string; name: string; target: string | null; reason: string | null; attempts: number; at: string | null }>;
  }>;
}
interface ErrorsResponse {
  items: Array<{ id: string; level: string; context: string | null; message: string; stack: string | null; count: number; firstAt: string; lastAt: string }>;
  total: number;
  last24h: number;
  contexts: Array<{ context: string | null; count: number }>;
}

export default function ToolsPage() {
  const superAdmin = !!useAuthStore((s) => s.user?.isSuperAdmin);
  const [tab, setTab] = useState<'jobs' | 'errors'>('jobs');
  return (
    <div className="space-y-6">
      <div>
        <h1 className="flex items-center gap-2 text-2xl font-bold tracking-tight">
          <Wrench className="h-6 w-6 text-primary" /> Tools
        </h1>
        <p className="mt-1 text-sm text-muted-foreground">What IronWatch does in the background, and the errors it ran into. The security checklist is on the Security page.</p>
      </div>
      <Health />
      <div className="flex gap-1 rounded-lg border border-border bg-card p-1" role="tablist" aria-label="Tools">
        {(
          [
            ['jobs', 'System jobs'],
            ['errors', 'Error logs'],
          ] as const
        ).map(([k, label]) => (
          <button key={k} role="tab" aria-selected={tab === k} onClick={() => setTab(k)} className={cn('rounded-md px-3 py-1.5 text-sm', tab === k ? 'bg-primary/15 font-medium text-foreground' : 'text-muted-foreground hover:text-foreground')}>
            {label}
          </button>
        ))}
      </div>
      {/* Both cover the whole server (every organization's servers and errors), so super administrators only (IW-AUD-064) */}
      {!superAdmin ? (
        <p className="rounded-xl border border-border bg-card p-5 text-sm text-muted-foreground">
          {tab === 'jobs' ? 'The job queues' : 'The error log'} cover the whole server, so only super administrators can see them.
        </p>
      ) : tab === 'jobs' ? (
        <Jobs />
      ) : (
        <Errors />
      )}
    </div>
  );
}

interface HealthResponse {
  checkedAt: string;
  lines: Array<{ key: string; label: string; ok: boolean | null; detail: string }>;
  problems: Array<{ id: string; severity: 'WARNING' | 'CRITICAL'; title: string; detail: string }>;
}

/** IronWatch watching itself every 5 minutes; problems also go to the alert channels and the notification center. */
function Health() {
  const { data } = useQuery({ queryKey: ['system-health'], queryFn: () => apiGet<HealthResponse>('/system/health'), refetchInterval: 60_000 });
  if (!data) return null;
  const bad = data.problems.length;
  return (
    <section className="overflow-hidden rounded-xl border border-border bg-card">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border px-5 py-3">
        <h2 className="flex items-center gap-2 text-sm font-semibold">
          {bad ? <AlertTriangle className="h-4 w-4 text-yellow-500" /> : <CheckCircle2 className="h-4 w-4 text-emerald-500" />}
          IronWatch health: {bad ? `${bad} problem${bad === 1 ? '' : 's'}` : 'all good'}
        </h2>
        <span className="text-xs text-muted-foreground">Checked {formatDistanceToNow(new Date(data.checkedAt), { addSuffix: true })} · every 5 minutes</span>
      </div>
      <ul className="grid gap-px bg-border sm:grid-cols-2 sm:[&>li:last-child:nth-child(odd)]:col-span-2">
        {data.lines.map((l) => (
          <li key={l.key} className="flex items-start gap-2.5 bg-card px-5 py-3">
            <span className={cn('mt-1.5 h-2 w-2 shrink-0 rounded-full', l.ok === null ? 'bg-muted-foreground/40' : l.ok ? 'bg-emerald-500' : 'bg-red-500')} />
            <div className="min-w-0">
              <div className="text-sm font-medium">{l.label}</div>
              <div className="break-words text-xs text-muted-foreground">{l.detail}</div>
            </div>
          </li>
        ))}
      </ul>
      <p className="border-t border-border px-5 py-2.5 text-xs text-muted-foreground">
        Problems are sent to your alert channels and phones when they start and when they are fixed. If IronWatch itself is down it cannot warn you: a monitor on another server is needed for that.
      </p>
    </section>
  );
}

function Jobs() {
  const qc = useQueryClient();
  const { data, isLoading, isError } = useQuery({ queryKey: ['system-jobs'], queryFn: () => apiGet<JobsResponse>('/system/jobs'), refetchInterval: 15_000 });
  const retry = useMutation({
    mutationFn: ({ queue, id }: { queue: string; id: string }) => apiPost(`/system/jobs/${queue}/${id}/retry`),
    onSuccess: () => {
      toast.success('Queued again');
      qc.invalidateQueries({ queryKey: ['system-jobs'] });
    },
    onError: (e) => toast.error(errText(e)),
  });
  const clear = useMutation({
    mutationFn: (queue: string) => apiDelete<{ removed: number }>(`/system/jobs/${queue}/failed`),
    onSuccess: (r) => {
      toast.success(`Removed ${r.removed} failed job${r.removed === 1 ? '' : 's'}`);
      qc.invalidateQueries({ queryKey: ['system-jobs'] });
    },
    onError: (e) => toast.error(errText(e)),
  });
  if (isLoading) return <p className="flex items-center gap-2 text-sm text-muted-foreground"><Loader2 className="h-4 w-4 animate-spin" /> Loading…</p>;
  if (isError || !data) return <p className="text-sm text-muted-foreground">System jobs are for administrators.</p>;
  return (
    <div className="space-y-6">
      <section className="overflow-hidden rounded-xl border border-border bg-card">
        <h2 className="border-b border-border px-5 py-3 text-sm font-semibold">Scheduled jobs</h2>
        <div className="overflow-x-auto">
          <table className="w-full min-w-[720px] text-sm">
            <thead>
              <tr className="text-left text-[11px] uppercase tracking-wider text-muted-foreground">
                <th className="px-5 py-2 font-medium">Job</th>
                <th className="px-3 py-2 font-medium">When</th>
                <th className="px-3 py-2 font-medium">Last run</th>
                <th className="px-3 py-2 text-right font-medium">Took</th>
                <th className="px-3 py-2 text-right font-medium">Runs / failed</th>
              </tr>
            </thead>
            <tbody>
              {data.scheduled.map((j) => (
                <tr key={j.name} className="border-t border-border/60">
                  <td className="px-5 py-2.5">
                    <span className="flex items-center gap-2 font-medium">
                      {j.running ? <Loader2 className="h-3.5 w-3.5 animate-spin text-primary" /> : j.ok ? <CheckCircle2 className="h-3.5 w-3.5 text-emerald-400" /> : <AlertTriangle className="h-3.5 w-3.5 text-red-400" />} {j.name}
                    </span>
                    {j.lastError && <span className="mt-0.5 block text-xs text-red-300">{j.lastError}</span>}
                  </td>
                  <td className="px-3 py-2.5 text-muted-foreground">{j.schedule}</td>
                  <td className="px-3 py-2.5 text-muted-foreground">{j.lastStart ? formatDistanceToNow(new Date(j.lastStart), { addSuffix: true }) : 'not since the last restart'}</td>
                  <td className="px-3 py-2.5 text-right tabular-nums text-muted-foreground">{j.lastMs != null ? (j.lastMs < 1000 ? `${j.lastMs} ms` : `${(j.lastMs / 1000).toFixed(1)} s`) : '—'}</td>
                  <td className="px-3 py-2.5 text-right tabular-nums">
                    {j.runs} / <span className={j.failures ? 'text-red-400' : 'text-muted-foreground'}>{j.failures}</span>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <p className="border-t border-border px-5 py-2 text-xs text-muted-foreground">Counts start again when IronWatch restarts (each update restarts it).</p>
      </section>

      {data.queues.map((q) => (
        <section key={q.name} className="rounded-xl border border-border bg-card">
          <div className="flex flex-wrap items-center gap-3 border-b border-border px-5 py-3">
            <h2 className="text-sm font-semibold">{q.label}</h2>
            <span className="flex flex-wrap gap-2 text-xs">
              <Count label="waiting" n={q.counts.waiting} />
              <Count label="running" n={q.counts.active} />
              <Count label="delayed" n={q.counts.delayed} />
              <Count label="done" n={q.counts.completed} />
              <Count label="failed" n={q.counts.failed} bad />
            </span>
            {q.counts.failed > 0 && (
              <button onClick={() => confirm('Remove the failed jobs from the list? They do not run again.') && clear.mutate(q.name)} className="ml-auto inline-flex items-center gap-1 rounded-lg border border-border px-2.5 py-1 text-xs text-muted-foreground hover:text-red-400">
                <Trash2 className="h-3.5 w-3.5" /> Clear failed
              </button>
            )}
          </div>
          {q.failed.length > 0 ? (
            <ul className="divide-y divide-border/60">
              {q.failed.map((f) => (
                <li key={f.id} className="flex flex-wrap items-start gap-3 px-5 py-2.5 text-sm">
                  <span className="min-w-0 flex-1">
                    <span className="font-medium">{f.target ?? f.name}</span>
                    <span className="block break-words text-xs text-red-300">{f.reason}</span>
                  </span>
                  <span className="text-xs text-muted-foreground">
                    {f.at ? formatDistanceToNow(new Date(f.at), { addSuffix: true }) : ''} · {f.attempts} tr{f.attempts === 1 ? 'y' : 'ies'}
                  </span>
                  <button onClick={() => retry.mutate({ queue: q.name, id: f.id })} className="inline-flex items-center gap-1 rounded-lg border border-border px-2.5 py-1 text-xs hover:bg-muted">
                    <RotateCcw className="h-3.5 w-3.5" /> Retry
                  </button>
                </li>
              ))}
            </ul>
          ) : (
            <p className="px-5 py-3 text-sm text-muted-foreground">No failed jobs.</p>
          )}
        </section>
      ))}
    </div>
  );
}

function Count({ label, n, bad }: { label: string; n: number; bad?: boolean }) {
  return (
    <span className={cn('rounded-md border px-1.5 py-0.5 tabular-nums', bad && n ? 'border-red-500/40 text-red-300' : 'border-border text-muted-foreground')}>
      {n} {label}
    </span>
  );
}

function Errors() {
  const qc = useQueryClient();
  const [search, setSearch] = useState('');
  const [context, setContext] = useState('');
  const [open, setOpen] = useState<string | null>(null);
  const { data, isLoading } = useQuery({ queryKey: ['system-errors', search, context], queryFn: () => apiGet<ErrorsResponse>('/system/errors', { search: search || undefined, context: context || undefined }), refetchInterval: 30_000 });
  const clear = useMutation({
    mutationFn: () => apiDelete('/system/errors'),
    onSuccess: () => {
      toast.success('Error log cleared');
      qc.invalidateQueries({ queryKey: ['system-errors'] });
    },
    onError: (e) => toast.error(errText(e)),
  });
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-3">
        <input id="err-search" aria-label="Search errors" value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Search messages" className={cn(inputCls, 'max-w-xs')} />
        <select id="err-context" aria-label="Where" value={context} onChange={(e) => setContext(e.target.value)} className={cn(inputCls, 'w-auto')}>
          <option value="">Everywhere</option>
          {(data?.contexts ?? []).map((c) => (
            <option key={c.context ?? 'none'} value={c.context ?? ''}>
              {c.context ?? 'unknown'} ({c.count})
            </option>
          ))}
        </select>
        <span className="text-sm text-muted-foreground">{data ? `${data.last24h} in the last 24 hours` : ''}</span>
        {!!data?.total && (
          <button onClick={() => confirm('Clear the whole error log?') && clear.mutate()} className="ml-auto inline-flex items-center gap-1 rounded-lg border border-border px-3 py-1.5 text-xs text-muted-foreground hover:text-red-400">
            <Trash2 className="h-3.5 w-3.5" /> Clear
          </button>
        )}
      </div>
      <section className="rounded-xl border border-border bg-card">
        {isLoading ? (
          <p className="p-5 text-sm text-muted-foreground">Loading…</p>
        ) : !data?.items.length ? (
          <p className="p-5 text-sm text-muted-foreground">No errors recorded.</p>
        ) : (
          <ul className="divide-y divide-border/60">
            {data.items.map((e) => (
              <li key={e.id}>
                <button type="button" onClick={() => setOpen(open === e.id ? null : e.id)} className="flex w-full items-start gap-3 px-5 py-2.5 text-left text-sm hover:bg-muted/30">
                  <span className="w-40 shrink-0 text-xs text-muted-foreground">{format(new Date(e.lastAt), 'd MMM, HH:mm:ss')}</span>
                  <span className="w-44 shrink-0 truncate font-mono text-xs text-primary">{e.context ?? '—'}</span>
                  <span className="min-w-0 flex-1 break-words">{e.message}</span>
                  {e.count > 1 && <span className="shrink-0 rounded-md bg-red-500/15 px-1.5 text-xs tabular-nums text-red-300">×{e.count}</span>}
                  {e.stack && <ChevronDown className={cn('h-4 w-4 shrink-0 text-muted-foreground', open === e.id && 'rotate-180')} />}
                </button>
                {open === e.id && e.stack && <pre className="overflow-x-auto bg-background/60 px-5 py-3 text-[11px] leading-relaxed text-muted-foreground">{e.stack}</pre>}
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}
