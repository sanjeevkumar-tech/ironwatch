'use client';

import Link from 'next/link';
import { AlertTriangle } from 'lucide-react';
import { cn } from '@/lib/utils';
import type { RackAsset } from './locations-shared';

export interface Elevation {
  rack: { id: string; name: string; room: string | null; heightU: number; powerCapacityKw: number | null; notes: string | null; location: { id: string; name: string } };
  usedU: number;
  devices: number;
  up: number;
  down: number;
  powerW: number;
  powerA: number;
  placed: Array<{ bottom: number; units: number; conflict: boolean; asset: RackAsset }>;
  unplaced: RackAsset[];
}

const U_PX = 22;

const TONE: Record<string, string> = {
  ONLINE: 'border-emerald-500/50 bg-emerald-500/10 hover:bg-emerald-500/20',
  DEGRADED: 'border-amber-500/60 bg-amber-500/10 hover:bg-amber-500/20',
  CRITICAL: 'border-red-500/70 bg-red-500/15 hover:bg-red-500/25',
  OFFLINE: 'border-slate-500/60 bg-slate-500/10 hover:bg-slate-500/20',
  MAINTENANCE: 'border-indigo-500/60 bg-indigo-500/10 hover:bg-indigo-500/20',
};
const DOT: Record<string, string> = { ONLINE: 'bg-emerald-500', DEGRADED: 'bg-amber-500', CRITICAL: 'bg-red-500', OFFLINE: 'bg-slate-500', MAINTENANCE: 'bg-indigo-500' };

/**
 * The rack drawn the way it stands: U1 at the bottom, numbered on both rails, each server as a block as tall as
 * the units it takes. Overlapping or out-of-rack positions are outlined in red so they get fixed.
 */
export function RackElevation({ data }: { data: Elevation }) {
  const h = data.rack.heightU;
  // A server spilling past the top is drawn clipped at the top
  const blocks = data.placed.map((p) => {
    const top = Math.max(1, h - (p.bottom + p.units - 1) + 1);
    const units = Math.max(1, Math.min(p.units, h - p.bottom + 1));
    return { ...p, top, unitsShown: p.bottom > h ? 1 : units, outside: p.bottom > h };
  });

  return (
    <div className="flex flex-col gap-4 lg:flex-row">
      <div className="mx-auto w-full max-w-md shrink-0 overflow-x-auto">
        <div className="rounded-xl border-2 border-slate-600/60 bg-slate-950/60 p-2 shadow-inner">
          <div className="mb-1 text-center text-[10px] font-semibold uppercase tracking-[0.2em] text-muted-foreground">
            {data.rack.name} · {h}U
          </div>
          <div className="grid" style={{ gridTemplateColumns: '28px 1fr 28px' }}>
            <Rail heightU={h} />
            <div className="relative border-x border-slate-700/80 bg-[repeating-linear-gradient(to_bottom,transparent_0,transparent_21px,rgba(148,163,184,0.12)_21px,rgba(148,163,184,0.12)_22px)]" style={{ height: h * U_PX }}>
              {blocks.map((b) =>
                b.asset.nodes?.length ? (
                  <ChassisBlock key={b.asset.id} b={b} />
                ) : (
                <Link
                  key={b.asset.id}
                  href={`/assets/${b.asset.id}`}
                  className={cn(
                    'absolute inset-x-1 flex items-center gap-2 overflow-hidden rounded-md border px-2 text-xs transition-colors',
                    TONE[b.asset.status] ?? TONE.OFFLINE,
                    (b.conflict || b.outside) && 'ring-2 ring-red-500',
                  )}
                  style={{ top: (b.outside ? 0 : b.top - 1) * U_PX + 1, height: b.unitsShown * U_PX - 2 }}
                  title={`${b.asset.hostname ?? b.asset.ipAddress ?? 'Server'} · U${b.bottom}${b.units > 1 ? `-${b.bottom + b.units - 1}` : ''}${b.conflict ? ' · overlaps or does not fit' : ''}`}
                >
                  <span className={cn('h-2 w-2 shrink-0 rounded-full', DOT[b.asset.status] ?? DOT.OFFLINE)} />
                  <span className="min-w-0 flex-1 truncate font-medium text-foreground">{b.asset.hostname ?? b.asset.ipAddress}</span>
                  {b.unitsShown >= 2 && <span className="hidden truncate text-[10px] text-muted-foreground sm:inline">{[b.asset.vendor, b.asset.model].filter(Boolean).join(' ')}</span>}
                  {b.asset.powerW != null && <span className="shrink-0 tabular-nums text-[10px] text-amber-300">{Math.round(b.asset.powerW)} W</span>}
                  {(b.conflict || b.outside) && <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-red-400" />}
                </Link>
                ),
              )}
            </div>
            <Rail heightU={h} />
          </div>
        </div>
      </div>

      <div className="min-w-0 flex-1 space-y-4">
        <dl className="grid grid-cols-2 gap-3 text-sm">
          <Stat label="Space used" value={`${data.usedU} / ${h} U`} sub={`${Math.round((data.usedU / h) * 100)}% · ${h - data.usedU} U free`} />
          <Stat label="Power" value={`${data.powerA} A`} sub={`${data.powerW} W${data.rack.powerCapacityKw ? ` of ${data.rack.powerCapacityKw} kW` : ''}`} />
          <Stat label="Devices" value={String(data.devices)} sub={`${data.up} up · ${data.down} down`} />
          <Stat label="Room" value={data.rack.room ?? '—'} sub={data.rack.location.name} />
        </dl>
        {blocks.some((b) => b.conflict || b.outside) && (
          <p className="flex items-start gap-2 rounded-lg border border-red-500/40 bg-red-500/10 px-3 py-2 text-xs text-red-200">
            <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" /> Some servers overlap or do not fit in the rack. Fix their U position or height on the server page.
          </p>
        )}
        {data.unplaced.length > 0 && (
          <div>
            <h3 className="mb-2 text-xs font-semibold uppercase tracking-wider text-muted-foreground">In this rack, position not set ({data.unplaced.length})</h3>
            <ul className="space-y-1">
              {data.unplaced.map((a) => (
                <li key={a.id}>
                  <Link href={`/assets/${a.id}`} className="flex items-center gap-2 rounded-lg border border-dashed border-border px-3 py-1.5 text-sm hover:border-primary/50">
                    <span className={cn('h-2 w-2 rounded-full', DOT[a.status] ?? DOT.OFFLINE)} />
                    <span className="flex-1 truncate">{a.hostname ?? a.ipAddress}</span>
                    <span className="text-xs text-muted-foreground">set the U on the server page →</span>
                  </Link>
                </li>
              ))}
            </ul>
          </div>
        )}
        {data.rack.notes && <p className="whitespace-pre-wrap text-sm text-muted-foreground">{data.rack.notes}</p>}
      </div>
    </div>
  );
}

/**
 * A multi-node or blade chassis: the enclosure as one block, its nodes as small bays inside it (by slot), each
 * coloured by its own status and opening its own page.
 */
function ChassisBlock({ b }: { b: { asset: RackAsset; bottom: number; units: number; conflict: boolean; top: number; unitsShown: number; outside: boolean } }) {
  const nodes = b.asset.nodes ?? [];
  const rows = b.unitsShown >= 2 ? 2 : 1;
  const cols = Math.max(1, Math.ceil(Math.max(nodes.length, ...nodes.map((n) => Number(n.slot) || 0)) / rows));
  return (
    <div
      className={cn('absolute inset-x-1 flex flex-col overflow-hidden rounded-md border px-1.5 py-1 text-xs', TONE[b.asset.status] ?? TONE.OFFLINE, (b.conflict || b.outside) && 'ring-2 ring-red-500')}
      style={{ top: (b.outside ? 0 : b.top - 1) * U_PX + 1, height: b.unitsShown * U_PX - 2 }}
    >
      <Link href={`/assets/${b.asset.id}`} className="flex min-w-0 items-center gap-1.5 hover:underline" title={`${b.asset.hostname ?? 'Chassis'} · U${b.bottom}${b.units > 1 ? `-${b.bottom + b.units - 1}` : ''} · ${nodes.length} nodes`}>
        <span className={cn('h-2 w-2 shrink-0 rounded-full', DOT[b.asset.status] ?? DOT.OFFLINE)} />
        <span className="min-w-0 flex-1 truncate font-medium text-foreground">{b.asset.hostname ?? 'Chassis'}</span>
        <span className="shrink-0 text-[10px] text-muted-foreground">{nodes.length} nodes</span>
      </Link>
      {b.unitsShown >= 2 && (
        <div className="mt-0.5 grid min-h-0 flex-1 gap-0.5" style={{ gridTemplateColumns: `repeat(${cols}, minmax(0, 1fr))`, gridTemplateRows: `repeat(${rows}, minmax(0, 1fr))` }}>
          {nodes.map((n, i) => {
            // Each node in its own slot (slot 5 stays in place when 3 and 4 are empty)
            const k = (Number(n.slot) || 0) > 0 ? Number(n.slot) : i + 1;
            return (
            <Link
              key={n.id}
              href={`/assets/${n.id}`}
              style={{ gridColumn: ((k - 1) % cols) + 1, gridRow: Math.min(rows, Math.floor((k - 1) / cols) + 1) }}
              title={`Slot ${n.slot ?? '?'} · ${n.hostname ?? 'node'} · ${n.status.toLowerCase()}${n.powerW != null ? ` · ${Math.round(n.powerW)} W` : ''}`}
              className={cn('flex min-w-0 items-center justify-center gap-1 rounded border text-[9px] font-semibold tabular-nums text-foreground', TONE[n.status] ?? TONE.OFFLINE)}
            >
              <span className={cn('h-1.5 w-1.5 shrink-0 rounded-full', DOT[n.status] ?? DOT.OFFLINE)} />
              {n.slot ?? '?'}
            </Link>
            );
          })}
        </div>
      )}
    </div>
  );
}

function Rail({ heightU }: { heightU: number }) {
  return (
    <div className="flex flex-col" aria-hidden>
      {Array.from({ length: heightU }, (_, i) => heightU - i).map((u) => (
        <span key={u} className="flex items-center justify-center text-[9px] tabular-nums text-slate-500" style={{ height: U_PX }}>
          {u}
        </span>
      ))}
    </div>
  );
}

function Stat({ label, value, sub }: { label: string; value: string; sub: string }) {
  return (
    <div className="rounded-lg border border-border bg-background/40 p-3">
      <dt className="text-[11px] uppercase tracking-wider text-muted-foreground">{label}</dt>
      <dd className="mt-1 font-semibold tabular-nums text-foreground">{value}</dd>
      <dd className="text-xs text-muted-foreground">{sub}</dd>
    </div>
  );
}
