'use client';

import { useState } from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import { formatDistanceToNow, format } from 'date-fns';
import { toast } from 'sonner';
import { BarChart, Bar, XAxis, YAxis, Tooltip, ResponsiveContainer, CartesianGrid, Legend } from 'recharts';
import {
  ShieldAlert,
  ShieldCheck,
  Ban,
  Globe2,
  RefreshCw,
  X,
  Loader2,
  Server,
  KeyRound,
  Radar,
  Unlock,
} from 'lucide-react';
import {
  useSecuritySummary,
  useSecurityEvents,
  useIpDetail,
  useBlockedIps,
  useBlockIp,
  useUnblockIp,
  type SecurityEventType,
  type SecuritySource,
  type SourceRow,
  type SecurityEvent,
  type Severity,
} from '@/hooks/use-security';
import { PageLoader } from '@/components/ui/loading-spinner';
import { TrustedIpsSection } from '@/components/security/trusted-ips';
import { PasswordVault } from '@/components/security/password-vault';
import { SecurityChecklist } from '@/components/security/security-checklist';
import { AdminMfaPolicy } from '@/components/security/admin-mfa-policy';
import { useAuthStore } from '@/stores/auth.store';

const TYPE_LABEL: Record<SecurityEventType, string> = {
  LOGIN_FAILED: 'Failed login',
  LOGIN_LOCKED: 'Locked account',
  BRUTE_FORCE: 'Brute force',
  PASSWORD_SPRAY: 'Password spraying',
  DISTRIBUTED_ATTACK: 'Distributed attack',
  API_SCAN: 'Scanning',
  BLOCKED_REQUEST: 'Blocked request',
  BMC_LOGIN_FAILED: 'BMC failed login',
  BMC_LOGIN_SUCCESS: 'BMC login',
  BMC_BRUTE_FORCE: 'BMC brute force',
  BMC_SUSPICIOUS_LOGIN: 'Login after failures',
  IP_BLOCKED: 'IP blocked',
  IP_UNBLOCKED: 'IP unblocked',
};

const SEVERITY_STRIPE: Record<Severity, string> = {
  CRITICAL: 'bg-red-500',
  ERROR: 'bg-red-500',
  WARNING: 'bg-amber-500',
  INFO: 'bg-sky-500',
};

const PERIODS = [
  { hours: 24, label: '24 h' },
  { hours: 168, label: '7 days' },
  { hours: 720, label: '30 days' },
];

/** Two-letter country codes show as a code chip; longer names (ARIN) as text. */
function Country({ value }: { value: string | null | undefined }) {
  if (!value) return null;
  return (
    <span className="inline-flex items-center rounded border border-border px-1 font-mono text-[10px] font-semibold text-muted-foreground">
      {value.length <= 3 ? value.toUpperCase() : value}
    </span>
  );
}

function OriginBadges({ row }: { row: { isPrivate: boolean; intel: { reverseDns: string | null } | null } }) {
  const rdns = row.intel?.reverseDns ?? '';
  return (
    <>
      {row.isPrivate && <span className="rounded bg-sky-500/10 px-1.5 py-0.5 text-[10px] font-medium text-sky-600 dark:text-sky-400">Your network</span>}
      {/tor-?exit|\.tor\./i.test(rdns) && <span className="rounded bg-purple-500/10 px-1.5 py-0.5 text-[10px] font-medium text-purple-600 dark:text-purple-400">Tor exit node</span>}
    </>
  );
}

export default function SecurityPage() {
  const [hours, setHours] = useState(24);
  const [sourceFilter, setSourceFilter] = useState<SecuritySource | ''>('');
  const [detailIp, setDetailIp] = useState<string | null>(null);

  const { data, isLoading, refetch, isFetching } = useSecuritySummary(hours);
  const { data: events } = useSecurityEvents({ ...(sourceFilter && { source: sourceFilter }) });
  const { data: blocked } = useBlockedIps();
  // The block and trust lists cover every organization: only super administrators manage them
  const canBlock = useAuthStore((st) => !!st.user?.isSuperAdmin);
  const blockIp = useBlockIp();
  const unblockIp = useUnblockIp();

  const doBlock = (ip: string, reason: string, minutes?: number) =>
    blockIp.mutate(
      { ip, reason, minutes },
      { onSuccess: () => toast.success(`${ip} blocked${minutes ? ` for ${minutes >= 1440 ? `${minutes / 1440} day(s)` : `${minutes} min`}` : ' until you unblock it'}`) },
    );
  const doUnblock = (ip: string) => unblockIp.mutate(ip, { onSuccess: () => toast.success(`${ip} unblocked`) });

  if (isLoading || !data) return <PageLoader label="Loading security overview..." />;
  const t = data.totals;
  const chartData = data.timeline.map((b) => ({
    ...b,
    label: hours <= 48 ? format(new Date(b.at), 'HH:mm') : format(new Date(b.at), 'dd MMM HH:mm'),
  }));

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold text-foreground">Security</h1>
          <p className="text-sm text-muted-foreground">
            Login attacks on IronWatch and on your servers&apos; BMCs, and where they come from.
          </p>
        </div>
        <div className="flex items-center gap-2">
          <div className="flex rounded-lg border border-border p-0.5" role="group" aria-label="Period">
            {PERIODS.map((p) => (
              <button
                key={p.hours}
                onClick={() => setHours(p.hours)}
                className={`rounded-md px-3 py-1.5 text-xs font-medium transition-colors ${
                  hours === p.hours ? 'bg-primary text-primary-foreground' : 'text-muted-foreground hover:text-foreground'
                }`}
              >
                {p.label}
              </button>
            ))}
          </div>
          <button
            onClick={() => void refetch()}
            className="rounded-lg border border-border p-2 text-muted-foreground hover:bg-accent hover:text-foreground"
            aria-label="Refresh"
          >
            <RefreshCw className={`h-4 w-4 ${isFetching ? 'animate-spin' : ''}`} />
          </button>
        </div>
      </div>

      <SecurityChecklist />
      <AdminMfaPolicy />

      {/* Totals */}
      <div className="grid grid-cols-2 gap-4 lg:grid-cols-4">
        <Stat icon={ShieldAlert} tone={t.attempts > 0 ? 'text-red-500 bg-red-500/10' : 'text-green-500 bg-green-500/10'} label="Attack attempts" value={t.attempts}
          sub={`${t.failedLogins} on IronWatch · ${t.bmcFailures} on BMCs`} />
        <Stat icon={Globe2} tone="text-sky-500 bg-sky-500/10" label="Source IPs" value={t.uniqueSources} sub="addresses behind the attempts" />
        <Stat icon={Radar} tone={t.incidents > 0 ? 'text-orange-500 bg-orange-500/10' : 'text-muted-foreground bg-muted'} label="Incidents" value={t.incidents}
          sub="brute force, spraying, scanning" />
        <Stat icon={Ban} tone="text-purple-500 bg-purple-500/10" label="Blocked IPs" value={t.blockedIps} sub="refused by IronWatch right now" />
      </div>

      {/* Timeline */}
      <section className="rounded-xl border border-border bg-card p-5">
        <h2 className="mb-4 text-sm font-semibold text-foreground">Attempts over time</h2>
        {t.attempts === 0 ? (
          <div className="flex h-40 flex-col items-center justify-center gap-2 text-sm text-muted-foreground">
            <ShieldCheck className="h-6 w-6 text-green-500" />
            No attack attempts in this period.
          </div>
        ) : (
          <ResponsiveContainer width="100%" height={200}>
            <BarChart data={chartData} margin={{ top: 4, right: 8, left: -16, bottom: 0 }}>
              <CartesianGrid strokeDasharray="3 3" stroke="hsl(var(--border))" vertical={false} />
              <XAxis dataKey="label" tick={{ fontSize: 11, fill: 'hsl(var(--muted-foreground))' }} interval="preserveStartEnd" minTickGap={24} />
              <YAxis allowDecimals={false} tick={{ fontSize: 11, fill: 'hsl(var(--muted-foreground))' }} />
              <Tooltip contentStyle={{ background: 'hsl(var(--popover))', border: '1px solid hsl(var(--border))', borderRadius: 8, fontSize: 12 }} />
              <Legend wrapperStyle={{ fontSize: 12 }} />
              <Bar dataKey="ironwatch" name="IronWatch logins" stackId="a" fill="#ef4444" radius={[0, 0, 0, 0]} />
              <Bar dataKey="bmc" name="BMC logins" stackId="a" fill="#f59e0b" radius={[3, 3, 0, 0]} />
            </BarChart>
          </ResponsiveContainer>
        )}
      </section>

      <div className="grid gap-6 xl:grid-cols-3">
        {/* Sources */}
        <section className="rounded-xl border border-border bg-card xl:col-span-2">
          <div className="border-b border-border px-5 py-3.5">
            <h2 className="text-sm font-semibold text-foreground">Where the attacks come from</h2>
            <p className="text-xs text-muted-foreground">Owner and country from the internet registries (RDAP). Click an address for its full history.</p>
          </div>
          {data.topSources.length === 0 ? (
            <p className="px-5 py-10 text-center text-sm text-muted-foreground">No source addresses in this period.</p>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead>
                  <tr className="border-b border-border text-left text-xs text-muted-foreground">
                    <th className="px-5 py-2.5 font-medium">Source</th>
                    <th className="min-w-[11rem] px-3 py-2.5 font-medium">What it did</th>
                    <th className="px-3 py-2.5 text-right font-medium">Attempts</th>
                    <th className="px-3 py-2.5 font-medium">Last seen</th>
                    <th className="px-5 py-2.5 text-right font-medium">Action</th>
                  </tr>
                </thead>
                <tbody>
                  {data.topSources.map((s) => (
                    <SourceTableRow key={s.ip} row={s} onOpen={() => setDetailIp(s.ip)} onBlock={canBlock ? doBlock : undefined} onUnblock={canBlock ? doUnblock : undefined} busy={blockIp.isPending || unblockIp.isPending} />
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>

        {/* Incidents + targets */}
        <div className="space-y-6">
          <section className="rounded-xl border border-border bg-card">
            <h2 className="border-b border-border px-5 py-3.5 text-sm font-semibold text-foreground">Incidents</h2>
            {data.incidents.length === 0 ? (
              <p className="px-5 py-8 text-center text-sm text-muted-foreground">None. Repeated failures from one address or against one account show up here.</p>
            ) : (
              <ul className="max-h-80 divide-y divide-border overflow-y-auto">
                {data.incidents.map((i) => (
                  <li key={i.id} className="flex gap-3 px-5 py-3">
                    <span className={`mt-1 w-1 shrink-0 self-stretch rounded-full ${SEVERITY_STRIPE[i.severity]}`} />
                    <div className="min-w-0">
                      <p className="text-xs font-semibold text-foreground">{TYPE_LABEL[i.type]}</p>
                      <p className="mt-0.5 text-xs text-muted-foreground">{i.message}</p>
                      <p className="mt-1 text-[11px] text-muted-foreground">
                        {formatDistanceToNow(new Date(i.occurredAt), { addSuffix: true })}
                        {i.sourceIp && (
                          <>
                            {' · '}
                            <button onClick={() => setDetailIp(i.sourceIp)} className="font-mono text-primary hover:underline">{i.sourceIp}</button>
                          </>
                        )}
                      </p>
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </section>

          <section className="rounded-xl border border-border bg-card">
            <h2 className="border-b border-border px-5 py-3.5 text-sm font-semibold text-foreground">Most targeted accounts</h2>
            {data.topTargets.length === 0 ? (
              <p className="px-5 py-6 text-center text-sm text-muted-foreground">No failed logins.</p>
            ) : (
              <ul className="divide-y divide-border">
                {data.topTargets.map((tg) => (
                  <li key={tg.target} className="flex items-center justify-between gap-3 px-5 py-2.5 text-sm">
                    <span className="flex min-w-0 items-center gap-2">
                      <KeyRound className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                      <span className="truncate font-mono text-xs text-foreground">{tg.target}</span>
                    </span>
                    <span className="tabular-nums text-xs text-muted-foreground">{tg.attempts}</span>
                  </li>
                ))}
              </ul>
            )}
          </section>
        </div>
      </div>

      {/* Blocked */}
      {canBlock && (
        <>
          <BlockedSection blocked={blocked ?? []} onBlock={doBlock} onUnblock={doUnblock} pending={blockIp.isPending} onOpen={setDetailIp} />
          <TrustedIpsSection />
        </>
      )}
      <PasswordVault />

      {/* Events */}
      <section className="rounded-xl border border-border bg-card">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border px-5 py-3.5">
          <h2 className="text-sm font-semibold text-foreground">Recent events</h2>
          <div className="flex rounded-lg border border-border p-0.5 text-xs" role="group" aria-label="Filter events">
            {([['', 'All'], ['IRONWATCH', 'IronWatch'], ['BMC', 'BMC logs']] as const).map(([v, label]) => (
              <button
                key={label}
                onClick={() => setSourceFilter(v)}
                className={`rounded-md px-3 py-1 font-medium ${sourceFilter === v ? 'bg-muted text-foreground' : 'text-muted-foreground hover:text-foreground'}`}
              >
                {label}
              </button>
            ))}
          </div>
        </div>
        <EventsTable events={events?.items ?? []} onOpen={setDetailIp} />
      </section>

      <IpDetailDialog ip={detailIp} onClose={() => setDetailIp(null)} onBlock={canBlock ? doBlock : undefined} onUnblock={canBlock ? doUnblock : undefined} />
    </div>
  );
}

function Stat({ icon: Icon, tone, label, value, sub }: { icon: typeof ShieldAlert; tone: string; label: string; value: number; sub: string }) {
  return (
    <div className="rounded-xl border border-border bg-card p-4">
      <div className="flex items-center justify-between">
        <p className="text-xs font-medium text-muted-foreground">{label}</p>
        <span className={`rounded-lg p-1.5 ${tone}`}>
          <Icon className="h-4 w-4" />
        </span>
      </div>
      <p className="mt-2 text-2xl font-bold tabular-nums text-foreground">{value}</p>
      <p className="mt-0.5 text-[11px] text-muted-foreground">{sub}</p>
    </div>
  );
}

function SourceTableRow({
  row,
  onOpen,
  onBlock,
  onUnblock,
  busy,
}: {
  row: SourceRow;
  onOpen: () => void;
  /** Not given to organization admins: blocking applies to the whole platform */
  onBlock?: (ip: string, reason: string, minutes?: number) => void;
  onUnblock?: (ip: string) => void;
  busy: boolean;
}) {
  const owner =
    row.intel?.org ?? row.intel?.networkName ?? (row.isPrivate ? 'Private address' : row.intel ? 'Owner not published' : 'Looking up owner…');
  return (
    <tr className="border-b border-border last:border-0 hover:bg-accent/40">
      <td className="px-5 py-3">
        <button onClick={onOpen} className="font-mono text-xs font-semibold text-primary hover:underline">{row.ip}</button>
        <div className="mt-0.5 flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
          <Country value={row.intel?.country} />
          <span className="max-w-[16rem] truncate" title={owner}>{owner}</span>
          <OriginBadges row={row} />
        </div>
        {row.intel?.reverseDns && <p className="mt-0.5 max-w-[20rem] truncate font-mono text-[10px] text-muted-foreground">{row.intel.reverseDns}</p>}
      </td>
      <td className="px-3 py-3">
        <div className="flex flex-wrap gap-1">
          {row.types.map((ty) => (
            <span key={ty.type} className="whitespace-nowrap rounded bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground">
              {TYPE_LABEL[ty.type]} ×{ty.count}
            </span>
          ))}
        </div>
      </td>
      <td className="px-3 py-3 text-right font-semibold tabular-nums text-foreground">{row.attempts}</td>
      <td className="whitespace-nowrap px-3 py-3 text-xs text-muted-foreground">{formatDistanceToNow(new Date(row.lastSeen), { addSuffix: true })}</td>
      <td className="px-5 py-3 text-right">
        {!onBlock || !onUnblock ? (
          row.blocked ? <span className="text-[11px] text-muted-foreground">blocked</span> : null
        ) : row.blocked ? (
          <button
            onClick={() => onUnblock(row.ip)}
            disabled={busy}
            className="inline-flex items-center gap-1 rounded-md border border-border px-2 py-1 text-xs text-foreground hover:bg-accent disabled:opacity-50"
            title={row.blocked.until ? `Blocked until ${format(new Date(row.blocked.until), 'dd MMM HH:mm')}` : 'Blocked until unblocked'}
          >
            <Unlock className="h-3 w-3" /> Unblock
          </button>
        ) : row.isPrivate ? (
          <span className="text-[11px] text-muted-foreground">internal</span>
        ) : (
          <button
            onClick={() => onBlock(row.ip, `Blocked from Security page after ${row.attempts} attempts`, 24 * 60)}
            disabled={busy}
            className="inline-flex items-center gap-1 rounded-md bg-red-500/10 px-2 py-1 text-xs font-medium text-red-600 hover:bg-red-500/20 disabled:opacity-50 dark:text-red-400"
          >
            <Ban className="h-3 w-3" /> Block 24 h
          </button>
        )}
      </td>
    </tr>
  );
}

function BlockedSection({
  blocked,
  onBlock,
  onUnblock,
  pending,
  onOpen,
}: {
  blocked: { ip: string; reason: string; origin: string; expiresAt: string | null; hits: number; createdAt: string }[];
  onBlock: (ip: string, reason: string, minutes?: number) => void;
  onUnblock: (ip: string) => void;
  pending: boolean;
  onOpen: (ip: string) => void;
}) {
  const [ip, setIp] = useState('');
  const [reason, setReason] = useState('');
  const [minutes, setMinutes] = useState('1440');
  const valid = /^(\d{1,3}\.){3}\d{1,3}$/.test(ip.trim()) || /^[0-9a-f:]+$/i.test(ip.trim());

  return (
    <section className="rounded-xl border border-border bg-card">
      <div className="border-b border-border px-5 py-3.5">
        <h2 className="text-sm font-semibold text-foreground">Blocked IPs</h2>
        <p className="text-xs text-muted-foreground">
          Blocked addresses cannot open IronWatch or its API. BMC attackers must be blocked on the firewall in front of the BMC.
        </p>
      </div>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (!valid) return;
          onBlock(ip.trim(), reason.trim() || 'Blocked by hand', minutes === 'forever' ? undefined : Number(minutes));
          setIp('');
          setReason('');
        }}
        className="flex flex-wrap items-end gap-3 border-b border-border px-5 py-4"
      >
        <label className="space-y-1">
          <span className="text-xs font-medium text-muted-foreground">IP address</span>
          <input id="block-ip" value={ip} onChange={(e) => setIp(e.target.value)} placeholder="203.0.113.7"
            className="w-44 rounded-lg border border-border bg-background px-3 py-2 font-mono text-sm focus:border-primary focus:outline-none" />
        </label>
        <label className="min-w-[12rem] flex-1 space-y-1">
          <span className="text-xs font-medium text-muted-foreground">Reason</span>
          <input id="block-reason" value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Seen scanning our BMCs"
            className="w-full rounded-lg border border-border bg-background px-3 py-2 text-sm focus:border-primary focus:outline-none" />
        </label>
        <label className="space-y-1">
          <span className="text-xs font-medium text-muted-foreground">For</span>
          <select id="block-duration" value={minutes} onChange={(e) => setMinutes(e.target.value)}
            className="rounded-lg border border-border bg-background px-3 py-2 text-sm focus:outline-none">
            <option value="60">1 hour</option>
            <option value="1440">1 day</option>
            <option value="10080">7 days</option>
            <option value="forever">Until unblocked</option>
          </select>
        </label>
        <button type="submit" disabled={!valid || pending}
          className="flex items-center gap-2 rounded-lg bg-red-600 px-4 py-2 text-sm font-medium text-white hover:bg-red-700 disabled:opacity-50">
          {pending ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Ban className="h-3.5 w-3.5" />}
          Block
        </button>
      </form>
      {blocked.length === 0 ? (
        <p className="px-5 py-6 text-center text-sm text-muted-foreground">No addresses are blocked.</p>
      ) : (
        <ul className="divide-y divide-border">
          {blocked.map((b) => (
            <li key={b.ip} className="flex flex-wrap items-center justify-between gap-3 px-5 py-3">
              <div className="min-w-0">
                <div className="flex items-center gap-2">
                  <button onClick={() => onOpen(b.ip)} className="font-mono text-sm font-semibold text-primary hover:underline">{b.ip}</button>
                  <span className={`rounded px-1.5 py-0.5 text-[10px] font-medium ${b.origin === 'auto' ? 'bg-orange-500/10 text-orange-600 dark:text-orange-400' : 'bg-muted text-muted-foreground'}`}>
                    {b.origin === 'auto' ? 'automatic' : 'by hand'}
                  </span>
                </div>
                <p className="mt-0.5 text-xs text-muted-foreground">{b.reason}</p>
              </div>
              <div className="flex items-center gap-4 text-xs text-muted-foreground">
                <span>{b.expiresAt ? `until ${format(new Date(b.expiresAt), 'dd MMM HH:mm')}` : 'until unblocked'}</span>
                <span className="tabular-nums">{b.hits} refused</span>
                <button onClick={() => onUnblock(b.ip)} className="inline-flex items-center gap-1 rounded-md border border-border px-2 py-1 text-foreground hover:bg-accent">
                  <Unlock className="h-3 w-3" /> Unblock
                </button>
              </div>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

function EventsTable({ events, onOpen }: { events: SecurityEvent[]; onOpen: (ip: string) => void }) {
  if (events.length === 0) return <p className="px-5 py-8 text-center text-sm text-muted-foreground">No events yet.</p>;
  return (
    <div className="overflow-x-auto">
      <table className="w-full text-sm">
        <thead>
          <tr className="border-b border-border text-left text-xs text-muted-foreground">
            <th className="px-5 py-2.5 font-medium">When</th>
            <th className="px-3 py-2.5 font-medium">Event</th>
            <th className="px-3 py-2.5 font-medium">Source IP</th>
            <th className="px-3 py-2.5 font-medium">Target</th>
            <th className="px-5 py-2.5 font-medium">Details</th>
          </tr>
        </thead>
        <tbody>
          {events.map((e) => (
            <tr key={e.id} className="border-b border-border last:border-0">
              <td className="whitespace-nowrap px-5 py-2.5 text-xs text-muted-foreground" title={format(new Date(e.occurredAt), 'dd MMM yyyy HH:mm:ss')}>
                {formatDistanceToNow(new Date(e.occurredAt), { addSuffix: true })}
              </td>
              <td className="whitespace-nowrap px-3 py-2.5">
                <span className="inline-flex items-center gap-1.5 text-xs text-foreground">
                  <span className={`h-2 w-2 rounded-full ${SEVERITY_STRIPE[e.severity]}`} />
                  {e.source === 'BMC' && <Server className="h-3 w-3 text-muted-foreground" />}
                  {TYPE_LABEL[e.type]}
                </span>
              </td>
              <td className="px-3 py-2.5">
                {e.sourceIp ? (
                  <button onClick={() => onOpen(e.sourceIp!)} className="font-mono text-xs text-primary hover:underline">{e.sourceIp}</button>
                ) : (
                  <span className="text-xs text-muted-foreground">—</span>
                )}
              </td>
              <td className="max-w-[12rem] truncate px-3 py-2.5 font-mono text-xs text-muted-foreground" title={e.target ?? ''}>{e.target ?? '—'}</td>
              <td className="max-w-[28rem] truncate px-5 py-2.5 text-xs text-muted-foreground" title={e.message}>{e.message}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function IpDetailDialog({
  ip,
  onClose,
  onBlock,
  onUnblock,
}: {
  ip: string | null;
  onClose: () => void;
  onBlock?: (ip: string, reason: string, minutes?: number) => void;
  onUnblock?: (ip: string) => void;
}) {
  const [refresh, setRefresh] = useState(false);
  const { data, isLoading, isFetching } = useIpDetail(ip, refresh);

  return (
    <Dialog.Root open={!!ip} onOpenChange={(o) => { if (!o) { setRefresh(false); onClose(); } }}>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-40 bg-background/60 backdrop-blur-sm" />
        <Dialog.Content className="fixed left-1/2 top-1/2 z-50 max-h-[90vh] w-[calc(100%-2rem)] max-w-2xl -translate-x-1/2 -translate-y-1/2 overflow-y-auto rounded-xl border border-border bg-card p-6 shadow-xl">
          <div className="mb-4 flex items-start justify-between gap-4">
            <div>
              <Dialog.Title className="font-mono text-lg font-semibold text-foreground">{ip}</Dialog.Title>
              <Dialog.Description className="text-xs text-muted-foreground">Who owns this address and everything it did here</Dialog.Description>
            </div>
            <Dialog.Close asChild>
              <button className="rounded-md p-1 text-muted-foreground hover:bg-accent" aria-label="Close"><X className="h-4 w-4" /></button>
            </Dialog.Close>
          </div>

          {isLoading || !data ? (
            <div className="flex h-40 items-center justify-center"><Loader2 className="h-5 w-5 animate-spin text-muted-foreground" /></div>
          ) : (
            <div className="space-y-5">
              <dl className="grid grid-cols-1 gap-x-6 gap-y-3 rounded-lg bg-muted/40 p-4 text-sm sm:grid-cols-2">
                <Info label="Owner" value={data.intel?.org ?? (data.isPrivate ? 'Inside your own network' : 'Unknown')} />
                <Info label="Network" value={[data.intel?.networkName, data.intel?.cidr].filter(Boolean).join(' · ') || '—'} />
                <Info label="Country" value={data.intel?.country ?? '—'} />
                <Info label="Reverse DNS" value={data.intel?.reverseDns ?? '—'} mono />
                <Info label="First seen" value={data.firstSeen ? format(new Date(data.firstSeen), 'dd MMM yyyy HH:mm') : '—'} />
                <Info label="Status" value={data.blocked ? `Blocked${data.blocked.expiresAt ? ` until ${format(new Date(data.blocked.expiresAt), 'dd MMM HH:mm')}` : ' until unblocked'}` : 'Not blocked'} />
              </dl>

              <div className="flex flex-wrap gap-1.5">
                {data.byType.map((b) => (
                  <span key={b.type} className="rounded bg-muted px-2 py-1 text-xs text-muted-foreground">{TYPE_LABEL[b.type]} ×{b.count}</span>
                ))}
                <OriginBadges row={{ isPrivate: data.isPrivate, intel: data.intel }} />
              </div>

              <div className="flex flex-wrap gap-2">
                {!onBlock || !onUnblock ? null : data.blocked ? (
                  <button onClick={() => onUnblock(data.ip)} className="inline-flex items-center gap-1.5 rounded-lg border border-border px-3 py-2 text-sm text-foreground hover:bg-accent">
                    <Unlock className="h-3.5 w-3.5" /> Unblock
                  </button>
                ) : !data.isPrivate ? (
                  <>
                    <button onClick={() => onBlock(data.ip, 'Blocked from IP details', 24 * 60)} className="inline-flex items-center gap-1.5 rounded-lg bg-red-600 px-3 py-2 text-sm font-medium text-white hover:bg-red-700">
                      <Ban className="h-3.5 w-3.5" /> Block 24 h
                    </button>
                    <button onClick={() => onBlock(data.ip, 'Blocked from IP details')} className="inline-flex items-center gap-1.5 rounded-lg border border-red-500/40 px-3 py-2 text-sm text-red-600 hover:bg-red-500/10 dark:text-red-400">
                      Block until unblocked
                    </button>
                  </>
                ) : null}
                <button onClick={() => setRefresh(true)} disabled={isFetching}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-border px-3 py-2 text-sm text-foreground hover:bg-accent disabled:opacity-50">
                  <RefreshCw className={`h-3.5 w-3.5 ${isFetching ? 'animate-spin' : ''}`} /> Look up owner again
                </button>
              </div>

              <div>
                <h3 className="mb-2 text-xs font-semibold uppercase tracking-wide text-muted-foreground">Activity</h3>
                <ul className="max-h-72 divide-y divide-border overflow-y-auto rounded-lg border border-border">
                  {data.events.map((e) => (
                    <li key={e.id} className="flex gap-3 px-3 py-2 text-xs">
                      <span className="w-28 shrink-0 text-muted-foreground">{format(new Date(e.occurredAt), 'dd MMM HH:mm:ss')}</span>
                      <span className="w-32 shrink-0 font-medium text-foreground">{TYPE_LABEL[e.type]}</span>
                      <span className="min-w-0 text-muted-foreground">
                        {[...new Set([e.asset?.hostname, e.target].filter(Boolean))].join(' · ')}
                        {e.userAgent ? ` · ${e.userAgent}` : ''}
                      </span>
                    </li>
                  ))}
                  {data.events.length === 0 && <li className="px-3 py-4 text-center text-xs text-muted-foreground">Nothing recorded from this address.</li>}
                </ul>
              </div>
            </div>
          )}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

function Info({ label, value, mono }: { label: string; value: string; mono?: boolean }) {
  return (
    <div className="min-w-0">
      <dt className="text-[11px] uppercase tracking-wide text-muted-foreground">{label}</dt>
      <dd className={`mt-0.5 break-words text-foreground ${mono ? 'font-mono text-xs' : ''}`}>{value}</dd>
    </div>
  );
}
